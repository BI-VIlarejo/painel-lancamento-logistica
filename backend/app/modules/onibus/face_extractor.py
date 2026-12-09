"""Extrator facial server-side em ONNX (YuNet MIT + GhostFaceNet 512D Apache 2.0/MIT).

Fluxo completo executado exclusivamente em memória RAM (compatível com container
``read_only: true`` e conformidade LGPD de zero retenção de fotos de cadastro):

1. Decodifica base64/bytes com limites rígidos contra *decompression bombs*;
2. Detecta rostos e 5 pontos faciais (*landmarks*) via ``YuNet`` (640×640 BGR);
3. Seleciona o rosto principal em primeiro plano, ignorando passantes distantes
   no corredor do ônibus e rejeitando dois rostos disputando o enquadramento;
4. Alinha o rosto para ``112×112`` RGB por transformação de similaridade 2D
   (Umeyama SVD, preservando orientação sem espelhamento);
5. Executa ``GhostFaceNet`` FP32 (``[1, 112, 112, 3]`` RGB) e devolve o embedding
   de 512 dimensões L2-normalizado, fechando todas as imagens antes de retornar.
"""

from __future__ import annotations

import base64
import binascii
import io
import math
import threading
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps, UnidentifiedImageError

GHOSTFACENET_MODEL_VERSION = "ghostfacenet-512d-v1"
GHOSTFACENET_VECTOR_DIM = 512

MAX_IMAGE_BYTES = 1_500_000
MAX_BASE64_CHARS = 2_100_000
MAX_IMAGE_SIDE_PX = 2048
MIN_IMAGE_SIDE_PX = 64
MAX_IMAGE_PIXELS = MAX_IMAGE_SIDE_PX * MAX_IMAGE_SIDE_PX

_YUNET_INPUT_SIZE = 640
_YUNET_SCORE_THRESHOLD = 0.60
_YUNET_NMS_THRESHOLD = 0.30
_MIN_FACE_SIDE_PX = 36.0
_SECONDARY_FACE_AREA_RATIO = 0.35

_MODELS_DIR = Path(__file__).resolve().parent / "models_onnx"
_YUNET_MODEL_PATH = _MODELS_DIR / "face_detection_yunet_2023mar.onnx"
_GHOSTFACE_MODEL_PATH = _MODELS_DIR / "ghostfacenet_fp32.onnx"

# Referência padrão ArcFace/GhostFaceNet de 5 pontos para recorte alinhado 112x112:
# [olho direito, olho esquerdo, ponta do nariz, canto direito boca, canto esquerdo boca]
_ARCFACE_DST_112 = np.array(
    [
        [38.2946, 51.6963],
        [73.5318, 51.5014],
        [56.0252, 71.7366],
        [41.5493, 92.3655],
        [70.7299, 92.2041],
    ],
    dtype=np.float64,
)

_session_lock = threading.Lock()
_yunet_session: ort.InferenceSession | None = None
_ghostface_session: ort.InferenceSession | None = None


class FaceExtractionError(ValueError):
    """Falha de qualidade, enquadramento ou formato ao extrair embedding de uma imagem."""


@dataclass(frozen=True)
class DetectedFace:
    """Caixa delimitadora e 5 pontos faciais detectados pelo YuNet na imagem original.

    Attributes:
        x1: Coordenada horizontal esquerda do rosto em pixels.
        y1: Coordenada vertical superior do rosto em pixels.
        x2: Coordenada horizontal direita do rosto em pixels.
        y2: Coordenada vertical inferior do rosto em pixels.
        score: Confiança combinada ``sqrt(cls * obj)`` no intervalo ``[0, 1]``.
        landmarks: Matriz ``(5, 2)`` (olho dir., olho esq., nariz, boca dir., boca esq.).
    """

    x1: float
    y1: float
    x2: float
    y2: float
    score: float
    landmarks: np.ndarray

    @property
    def width(self) -> float:
        """Largura da caixa facial em pixels (limitada a >= 0)."""
        return max(0.0, self.x2 - self.x1)

    @property
    def height(self) -> float:
        """Altura da caixa facial em pixels (limitada a >= 0)."""
        return max(0.0, self.y2 - self.y1)

    @property
    def area(self) -> float:
        """Área aproximada da caixa facial em pixels quadrados."""
        return self.width * self.height


@dataclass(frozen=True)
class ExtractedFace:
    """Resultado imutável da extração biométrica de uma única captura facial.

    Attributes:
        vector: Embedding de 512 floats L2-normalizado (norma euclidiana = 1.0).
        score: Confiança do detector YuNet arredondada em 3 casas decimais.
        face_width_ratio: Razão ``largura_rosto / largura_imagem`` para telemetria.
    """

    vector: tuple[float, ...]
    score: float
    face_width_ratio: float


def _build_session(model_path: Path) -> ort.InferenceSession:
    """Cria uma sessão ONNX Runtime em CPU com limite conservador de threads.

    Limita ``intra_op_num_threads=2`` e ``inter_op_num_threads=1`` para evitar que
    inferências concorrentes saturem a CPU da EC2 ou degradem healthchecks da API.
    """
    if not model_path.is_file():
        raise RuntimeError(f"Modelo ONNX obrigatório não encontrado: {model_path.name}")
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.inter_op_num_threads = 1
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(
        str(model_path),
        sess_options=opts,
        providers=["CPUExecutionProvider"],
    )


def _get_sessions() -> tuple[ort.InferenceSession, ort.InferenceSession]:
    """Inicializa sob demanda (lazy singleton thread-safe) as sessões YuNet e GhostFaceNet.

    Evita carregar os pesos ONNX durante imports de testes unitários que não executam
    extração de imagem, mantendo o boot rápido e thread-safe em requisições simultâneas.
    """
    global _yunet_session, _ghostface_session
    if _yunet_session is not None and _ghostface_session is not None:
        return _yunet_session, _ghostface_session
    with _session_lock:
        if _yunet_session is None:
            _yunet_session = _build_session(_YUNET_MODEL_PATH)
        if _ghostface_session is None:
            _ghostface_session = _build_session(_GHOSTFACE_MODEL_PATH)
        return _yunet_session, _ghostface_session


def decode_base64_image_bytes(raw_b64: str) -> bytes:
    """Decodifica uma imagem em base64 (ou Data URI) aplicando limites contra abuso.

    Args:
        raw_b64: String base64 pura ou prefixada com ``data:image/...;base64,``.

    Returns:
        Bytes brutos validados dentro do teto ``MAX_IMAGE_BYTES``.

    Raises:
        FaceExtractionError: Se o payload estiver vazio, malformado ou exceder o limite.
    """
    cleaned = raw_b64.strip()
    if "," in cleaned and cleaned.lower().startswith("data:image/"):
        cleaned = cleaned.split(",", 1)[1].strip()
    if not cleaned:
        raise FaceExtractionError("Imagem facial vazia.")
    if len(cleaned) > MAX_BASE64_CHARS:
        raise FaceExtractionError("Imagem facial excede o tamanho máximo permitido.")
    try:
        decoded = base64.b64decode(cleaned, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise FaceExtractionError("Imagem facial em base64 inválido.") from exc
    if not decoded or len(decoded) > MAX_IMAGE_BYTES:
        raise FaceExtractionError("Imagem facial fora do limite de tamanho permitido.")
    return decoded


def _open_rgb_image_safe(image_bytes: bytes) -> Image.Image:
    """Abre e normaliza a imagem para RGB validando resolução antes de decodificar pixels.

    Restringe ``Image.MAX_IMAGE_PIXELS`` e rejeita imagens abaixo de 64 px ou acima de
    2048 px por lado para bloquear *decompression bombs* antes da alocação de memória.
    Também aplica ``exif_transpose`` para corrigir orientação de câmeras móveis.
    """
    previous_limit = Image.MAX_IMAGE_PIXELS
    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    try:
        with Image.open(io.BytesIO(image_bytes)) as img:
            width, height = img.size
            if (
                width < MIN_IMAGE_SIDE_PX
                or height < MIN_IMAGE_SIDE_PX
                or width > MAX_IMAGE_SIDE_PX
                or height > MAX_IMAGE_SIDE_PX
            ):
                raise FaceExtractionError(
                    "Resolução da imagem facial inválida. Capture novamente pela câmera."
                )
            transposed = ImageOps.exif_transpose(img)
            return transposed.convert("RGB")
    except FaceExtractionError:
        raise
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError) as exc:
        raise FaceExtractionError("Não foi possível ler a imagem facial enviada.") from exc
    finally:
        Image.MAX_IMAGE_PIXELS = previous_limit


def _nms_xyxy(boxes: np.ndarray, scores: np.ndarray, iou_threshold: float) -> list[int]:
    """Executa Non-Maximum Suppression (NMS) em NumPy puro sobre caixas ``[x1, y1, x2, y2]``.

    Elimina detecções duplicadas sobrepostas do mesmo rosto mantendo sempre a caixa de
    maior confiança e descartando vizinhas com IoU superior a ``iou_threshold``.
    """
    if boxes.size == 0:
        return []
    x1 = boxes[:, 0]
    y1 = boxes[:, 1]
    x2 = boxes[:, 2]
    y2 = boxes[:, 3]
    areas = np.maximum(0.0, x2 - x1) * np.maximum(0.0, y2 - y1)
    order = np.argsort(scores)[::-1]
    keep: list[int] = []
    while order.size > 0:
        idx = int(order[0])
        keep.append(idx)
        if order.size == 1:
            break
        rest = order[1:]
        inter_x1 = np.maximum(x1[idx], x1[rest])
        inter_y1 = np.maximum(y1[idx], y1[rest])
        inter_x2 = np.minimum(x2[idx], x2[rest])
        inter_y2 = np.minimum(y2[idx], y2[rest])
        inter_area = np.maximum(0.0, inter_x2 - inter_x1) * np.maximum(0.0, inter_y2 - inter_y1)
        denom = np.maximum(areas[idx] + areas[rest] - inter_area, 1e-6)
        iou = inter_area / denom
        order = rest[iou <= iou_threshold]
    return keep


def _as_f32_array(tensor: object) -> np.ndarray:
    """Garante que a saída da sessão ONNX é um ndarray float32 antes de indexar."""
    if not isinstance(tensor, np.ndarray):
        raise RuntimeError("Saída inesperada da sessão ONNX (esperado ndarray).")
    return np.asarray(tensor, dtype=np.float32)


def detect_faces_yunet(
    rgb_image: Image.Image,
    *,
    score_threshold: float = _YUNET_SCORE_THRESHOLD,
) -> list[DetectedFace]:
    """Detecta rostos e 5 pontos faciais com YuNet ONNX (entrada 640×640 letterbox BGR).

    Os 12 tensores de saída correspondem aos 3 mapas de escala (strides 8, 16 e 32):
    ``cls_*``, ``obj_*``, ``bbox_*`` e ``kps_*``. No grafo oficial ``2023mar``,
    ``cls_*`` e ``obj_*`` já saem após Sigmoid em ``[0, 1]``; por isso a confiança
    final segue a fórmula nativa do OpenCV: ``sqrt(clip(cls, 0, 1) * clip(obj, 0, 1))``.

    Args:
        rgb_image: Imagem já normalizada em modo RGB.
        score_threshold: Confiança mínima para reter uma detecção antes do NMS.

    Returns:
        Lista de ``DetectedFace`` após NMS, com coordenadas devolvidas à escala original.
    """
    yunet_sess, _ = _get_sessions()
    orig_w, orig_h = rgb_image.size
    scale = min(_YUNET_INPUT_SIZE / orig_w, _YUNET_INPUT_SIZE / orig_h)
    resized_w = max(1, round(orig_w * scale))
    resized_h = max(1, round(orig_h * scale))

    resized = rgb_image.resize((resized_w, resized_h), Image.Resampling.BILINEAR)
    padded = np.zeros((_YUNET_INPUT_SIZE, _YUNET_INPUT_SIZE, 3), dtype=np.float32)
    rgb_arr = np.asarray(resized, dtype=np.float32)
    # YuNet (OpenCV Zoo) espera canais em ordem BGR no intervalo [0, 255].
    padded[:resized_h, :resized_w, :] = rgb_arr[:, :, ::-1]
    blob = np.expand_dims(np.transpose(padded, (2, 0, 1)), axis=0)

    input_name = yunet_sess.get_inputs()[0].name
    outputs = [_as_f32_array(out) for out in yunet_sess.run(None, {input_name: blob})]

    strides = (8, 16, 32)
    all_boxes: list[np.ndarray] = []
    all_scores: list[np.ndarray] = []
    all_kps: list[np.ndarray] = []

    for idx, stride in enumerate(strides):
        cls = np.clip(outputs[idx][0, :, 0], 0.0, 1.0)
        obj = np.clip(outputs[idx + 3][0, :, 0], 0.0, 1.0)
        scores = np.sqrt(cls * obj)
        valid = np.where(scores >= score_threshold)[0]
        if valid.size == 0:
            continue

        grid_w = _YUNET_INPUT_SIZE // stride
        cols = (valid % grid_w).astype(np.float32)
        rows = (valid // grid_w).astype(np.float32)

        bbox_raw = outputs[idx + 6][0, valid, :]
        cx = (cols + bbox_raw[:, 0]) * stride
        cy = (rows + bbox_raw[:, 1]) * stride
        bw = np.exp(np.clip(bbox_raw[:, 2], -10.0, 10.0)) * stride
        bh = np.exp(np.clip(bbox_raw[:, 3], -10.0, 10.0)) * stride

        x1 = np.clip((cx - bw * 0.5) / scale, 0.0, float(orig_w))
        y1 = np.clip((cy - bh * 0.5) / scale, 0.0, float(orig_h))
        x2 = np.clip((cx + bw * 0.5) / scale, 0.0, float(orig_w))
        y2 = np.clip((cy + bh * 0.5) / scale, 0.0, float(orig_h))
        boxes = np.stack([x1, y1, x2, y2], axis=1)

        kps_raw = outputs[idx + 9][0, valid, :].reshape(-1, 5, 2)
        kps_x = (cols[:, None] + kps_raw[:, :, 0]) * stride / scale
        kps_y = (rows[:, None] + kps_raw[:, :, 1]) * stride / scale
        kps = np.stack([kps_x, kps_y], axis=2)

        all_boxes.append(boxes)
        all_scores.append(scores[valid])
        all_kps.append(kps)

    if not all_boxes:
        return []

    boxes_cat = np.concatenate(all_boxes, axis=0)
    scores_cat = np.concatenate(all_scores, axis=0)
    kps_cat = np.concatenate(all_kps, axis=0)
    keep = _nms_xyxy(boxes_cat, scores_cat, _YUNET_NMS_THRESHOLD)

    return [
        DetectedFace(
            x1=float(boxes_cat[k, 0]),
            y1=float(boxes_cat[k, 1]),
            x2=float(boxes_cat[k, 2]),
            y2=float(boxes_cat[k, 3]),
            score=float(scores_cat[k]),
            landmarks=kps_cat[k].astype(np.float64),
        )
        for k in keep
    ]


def _select_primary_face(faces: list[DetectedFace]) -> DetectedFace:
    """Seleciona o rosto em primeiro plano e bloqueia disputa entre duas pessoas próximas.

    Ignora rostos muito pequenos (< 36 px) e tolera passantes distantes ao fundo do
    corredor do ônibus (área inferior a 35% do rosto principal), mas recusa a captura
    se houver um segundo rosto relevante disputando o enquadramento.

    Raises:
        FaceExtractionError: Se não houver rosto nítido ou houver múltiplos rostos próximos.
    """
    valid = [f for f in faces if f.width >= _MIN_FACE_SIDE_PX and f.height >= _MIN_FACE_SIDE_PX]
    if not valid:
        raise FaceExtractionError(
            "Nenhum rosto nítido foi encontrado na imagem. "
            "Reposicione o rosto no oval e tente novamente."
        )
    valid.sort(key=lambda item: item.area, reverse=True)
    primary = valid[0]
    if len(valid) > 1:
        second = valid[1]
        if (
            second.area >= primary.area * _SECONDARY_FACE_AREA_RATIO
            and second.score >= 0.65
        ):
            raise FaceExtractionError(
                "Mais de um rosto encontrado na frente da câmera. Apenas uma pessoa por vez."
            )
    return primary


def _estimate_similarity_matrix(src: np.ndarray, dst: np.ndarray) -> np.ndarray:
    """Estima a matriz de similaridade 2D (escala + rotação + translação) via Umeyama SVD.

    Calcula a melhor transformação rígida com escala uniforme ``src -> dst`` minimizando
    o erro quadrático médio entre os 5 landmarks detectados e o gabarito ``112×112``.
    Ajusta o sinal do determinante ``d[1]`` quando necessário para impedir espelhamento.
    """
    src_mean = src.mean(axis=0)
    dst_mean = dst.mean(axis=0)
    src_demean = src - src_mean
    dst_demean = dst - dst_mean
    var_src = float(np.mean(np.sum(src_demean**2, axis=1)))
    if var_src < 1e-8:
        raise FaceExtractionError("Pontos faciais inválidos para alinhamento.")

    cov = (dst_demean.T @ src_demean) / float(src.shape[0])
    u, s, vt = np.linalg.svd(cov)
    d = np.ones(2, dtype=np.float64)
    det_cov = float(np.linalg.det(cov))
    if det_cov < 0.0 or (det_cov == 0.0 and float(np.linalg.det(u) * np.linalg.det(vt)) < 0.0):
        d[1] = -1.0

    rot = u @ np.diag(d) @ vt
    scale = float(np.sum(s * d)) / var_src
    if not math.isfinite(scale) or scale <= 1e-6:
        raise FaceExtractionError("Escala facial inválida para alinhamento.")

    trans = dst_mean - scale * (rot @ src_mean)
    mat = np.zeros((2, 3), dtype=np.float64)
    mat[:, :2] = scale * rot
    mat[:, 2] = trans
    return mat


def align_face_112(rgb_image: Image.Image, landmarks_5: np.ndarray) -> Image.Image:
    """Recorta e alinha o rosto para ``112×112`` RGB usando a matriz inversa no Pillow.

    ``PIL.Image.transform(AFFINE)`` mapeia coordenadas do destino para a origem; por isso
    a matriz de similaridade ``src -> dst`` é invertida antes da reamostragem bilinear.
    """
    mat = _estimate_similarity_matrix(landmarks_5, _ARCFACE_DST_112)
    m3 = np.vstack([mat, np.array([0.0, 0.0, 1.0], dtype=np.float64)])
    try:
        inv_m = np.linalg.inv(m3)[:2, :]
    except np.linalg.LinAlgError as exc:
        raise FaceExtractionError("Matriz de alinhamento facial singular.") from exc
    coeffs = tuple(float(v) for v in inv_m.ravel().tolist())
    return rgb_image.transform(
        (112, 112),
        Image.Transform.AFFINE,
        coeffs,
        resample=Image.Resampling.BILINEAR,
    )


def extract_embedding_from_aligned_112(aligned_rgb: Image.Image) -> tuple[float, ...]:
    """Executa GhostFaceNet FP32 sobre recorte ``112×112`` RGB e retorna vetor 512D unitário.

    Aplica pré-processamento padrão do modelo (``(pixel - 127.5) / 128.0`` em layout NHWC
    ``[1, 112, 112, 3]`` RGB) e normaliza o vetor de saída pela norma L2 para que a
    similaridade de cosseno corresponda diretamente ao produto escalar.
    """
    _, ghost_sess = _get_sessions()
    if aligned_rgb.size != (112, 112):
        aligned_rgb = aligned_rgb.resize((112, 112), Image.Resampling.BILINEAR)
    arr = (np.asarray(aligned_rgb, dtype=np.float32) - 127.5) * 0.0078125
    batch = np.expand_dims(arr, axis=0)  # NHWC [1, 112, 112, 3]

    input_name = ghost_sess.get_inputs()[0].name
    raw = _as_f32_array(ghost_sess.run(None, {input_name: batch})[0])[0]
    if raw.shape != (GHOSTFACENET_VECTOR_DIM,):
        raise RuntimeError(f"Dimensão inesperada do GhostFaceNet: {raw.shape}")

    norm = float(np.linalg.norm(raw))
    if not math.isfinite(norm) or norm < 1e-6:
        raise FaceExtractionError("Vetor facial inválido gerado pela imagem. Tente novamente.")
    normalized = raw / norm
    values = tuple(float(v) for v in normalized.tolist())
    if any(not math.isfinite(v) for v in values):
        raise FaceExtractionError("Vetor facial contém valores inválidos. Tente novamente.")
    return values


def extract_face_embedding_from_bytes(image_bytes: bytes) -> ExtractedFace:
    """Executa o pipeline completo em RAM: decodificação -> YuNet -> Umeyama -> GhostFaceNet.

    Garante liberação explícita das imagens intermediárias em blocos ``finally`` para
    não reter pixels faciais em memória após a geração do vetor matemático.
    """
    rgb = _open_rgb_image_safe(image_bytes)
    try:
        faces = detect_faces_yunet(rgb)
        primary = _select_primary_face(faces)
        aligned = align_face_112(rgb, primary.landmarks)
        try:
            vector = extract_embedding_from_aligned_112(aligned)
        finally:
            aligned.close()
        return ExtractedFace(
            vector=vector,
            score=round(min(max(primary.score, 0.0), 1.0), 3),
            face_width_ratio=round(primary.width / max(rgb.width, 1), 3),
        )
    finally:
        rgb.close()


def extract_face_embedding_from_base64(image_b64: str) -> ExtractedFace:
    """Ponto de entrada para payloads HTTP/offline em base64 sem persistência da foto."""
    image_bytes = decode_base64_image_bytes(image_b64)
    return extract_face_embedding_from_bytes(image_bytes)
