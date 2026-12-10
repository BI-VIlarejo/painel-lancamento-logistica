/**
 * Motor de captura, Quality Gate e guia de poses no navegador via MediaPipe Face Landmarker.
 *
 * Executa 100% localmente a partir de `/models/mediapipe` (WASM + `face_landmarker.task`
 * empacotados sem CDN externo). No navegador, o motor apenas valida enquadramento real
 * (`object-fit: cover`), distância, iluminação, nitidez e ângulo da cabeça (yaw/pitch)
 * antes de capturar frames JPEG limpos para extração `GhostFaceNet 512D` no servidor.
 */

import type { FaceLandmarker, NormalizedLandmark } from "@mediapipe/tasks-vision";

export const FACE_MODEL_VERSION = "ghostfacenet-512d-v1";
export const MEDIAPIPE_WASM_URL = "/models/mediapipe/wasm";
export const MEDIAPIPE_MODEL_URL = "/models/mediapipe/face_landmarker.task";

export type GuidedPoseId = "FRONTAL" | "ESQUERDA" | "DIREITA";
export type PoseTarget = GuidedPoseId | "ANY_FRONTAL";
export type PoseDirectionHint = "FRONT" | "LEFT" | "RIGHT";

export type GuidedPoseSpec = {
  id: GuidedPoseId;
  label: string;
  shortLabel: string;
  instruction: string;
  direction: PoseDirectionHint;
};

export const GUIDED_ENROLLMENT_POSES: readonly GuidedPoseSpec[] = [
  {
    id: "FRONTAL",
    label: "1. Olhe de frente",
    shortLabel: "Olhe de frente",
    instruction: "Olhe diretamente para a câmera",
    direction: "FRONT",
  },
  {
    id: "ESQUERDA",
    label: "2. Vire levemente à esquerda",
    shortLabel: "Vire à esquerda",
    instruction: "Vire o rosto levemente para a esquerda",
    direction: "LEFT",
  },
  {
    id: "DIREITA",
    label: "3. Vire levemente à direita",
    shortLabel: "Vire à direita",
    instruction: "Vire o rosto levemente para a direita",
    direction: "RIGHT",
  },
] as const;

export type FaceQualityStatus =
  | "SEM_ROSTO"
  | "MULTIPLOS_ROSTOS"
  | "ROSTO_LONGE"
  | "ROSTO_PERTO"
  | "FORA_DO_CENTRO"
  | "POUCA_LUZ"
  | "MUITA_LUZ"
  | "IMAGEM_BORRADA"
  | "POSE_INCORRETA"
  | "OK";

export type NoseAnchor = {
  x: number;
  y: number;
  faceWidth: number;
};

export type FaceFrameAnalysis = {
  status: FaceQualityStatus;
  message: string;
  score: number | null;
  yawDeg: number | null;
  pitchDeg: number | null;
  noseAnchor: NoseAnchor | null;
  faceBox: NormalizedBox | null;
  faceCount: number;
};

export type GuidedEnrollmentSample = {
  pose: GuidedPoseSpec;
  imageBase64: string;
  score: number;
};

export type TwoFramesCaptureResult = {
  imagensBase64: [string, string];
  duracaoMs: number;
};

let landmarkerPromise: Promise<FaceLandmarker> | null = null;
let activeLandmarkerDelegate: "GPU" | "CPU" | null = null;
let forceCpuDelegate = false;
let lastVideoTimestampMs = 0;

// Canvas reutilizáveis fora da tela (evita vazamento de memória de canvas no iOS Safari)
let qualityCanvas: HTMLCanvasElement | null = null;
let qualityCtx: CanvasRenderingContext2D | null = null;
const QUALITY_CROP_SIZE = 96;

let captureCanvas: HTMLCanvasElement | null = null;
let captureCtx: CanvasRenderingContext2D | null = null;

function getQualityCanvasContext(): CanvasRenderingContext2D | null {
  if (qualityCtx) return qualityCtx;
  if (typeof document === "undefined") return null;
  qualityCanvas = document.createElement("canvas");
  qualityCanvas.width = QUALITY_CROP_SIZE;
  qualityCanvas.height = QUALITY_CROP_SIZE;
  qualityCtx = qualityCanvas.getContext("2d", { willReadFrequently: true });
  return qualityCtx;
}

function getCaptureCanvas(
  width: number,
  height: number,
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === "undefined") return null;
  if (!captureCanvas) {
    captureCanvas = document.createElement("canvas");
  }
  if (captureCanvas.width !== width || captureCanvas.height !== height) {
    captureCanvas.width = width;
    captureCanvas.height = height;
    captureCtx = null;
  }
  if (!captureCtx) {
    captureCtx = captureCanvas.getContext("2d");
  }
  if (!captureCtx) return null;
  return { canvas: captureCanvas, ctx: captureCtx };
}

export async function ensureFaceModelsLoaded(
  onProgress?: (stage: string) => void,
): Promise<FaceLandmarker> {
  if (!landmarkerPromise) {
    onProgress?.("Preparando câmera inteligente (MediaPipe)...");
    landmarkerPromise = (async () => {
      const vision = await import("@mediapipe/tasks-vision");
      onProgress?.("Carregando runtime local de detecção facial...");
      const fileset = await vision.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);

      const buildOptions = (delegate: "GPU" | "CPU") => ({
        baseOptions: {
          modelAssetPath: MEDIAPIPE_MODEL_URL,
          delegate,
        },
        runningMode: "VIDEO" as const,
        numFaces: 2,
        minFaceDetectionConfidence: 0.55,
        minFacePresenceConfidence: 0.55,
        minTrackingConfidence: 0.55,
        outputFaceBlendshapes: false,
        outputFacialTransformationMatrixes: false,
      });

      onProgress?.("Inicializando detector facial local...");
      const tryCreate = async (delegate: "GPU" | "CPU"): Promise<FaceLandmarker> => {
        const instance = await vision.FaceLandmarker.createFromOptions(fileset, buildOptions(delegate));
        activeLandmarkerDelegate = delegate;
        return instance;
      };
      if (forceCpuDelegate) {
        return await tryCreate("CPU");
      }
      try {
        return await tryCreate("GPU");
      } catch {
        // Fallback automático para CPU caso WebGL esteja indisponível no aparelho
        forceCpuDelegate = true;
        return await tryCreate("CPU");
      }
    })().catch((error: unknown) => {
      landmarkerPromise = null;
      activeLandmarkerDelegate = null;
      throw error;
    });
  }
  return landmarkerPromise;
}

export async function attachStreamAndWaitReady(
  video: HTMLVideoElement,
  stream: MediaStream,
): Promise<void> {
  if (video.srcObject !== stream) {
    video.srcObject = stream;
  }
  video.muted = true;
  video.playsInline = true;
  await video.play();

  await new Promise<void>((resolve, reject) => {
    if (video.videoWidth > 0 && video.videoHeight > 0 && video.readyState >= 2) {
      resolve();
      return;
    }
    const timer = window.setTimeout(
      () => reject(new Error("A câmera demorou para iniciar o vídeo.")),
      8000,
    );
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener("loadeddata", onReady);
      video.removeEventListener("loadedmetadata", onReady);
      video.removeEventListener("playing", onReady);
    };
    const onReady = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        cleanup();
        resolve();
      }
    };
    video.addEventListener("loadeddata", onReady);
    video.addEventListener("loadedmetadata", onReady);
    video.addEventListener("playing", onReady);
  });
}

export async function startFrontCamera(video: HTMLVideoElement): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Este navegador não oferece acesso à câmera. Use Chrome ou Safari em HTTPS.");
  }
  const isPortraitViewport =
    typeof window !== "undefined" && window.innerHeight > window.innerWidth;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: "user" },
        width: { ideal: isPortraitViewport ? 480 : 640 },
        height: { ideal: isPortraitViewport ? 640 : 480 },
      },
      audio: false,
    });
  } catch (error: unknown) {
    const name = error instanceof DOMException ? error.name : "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      throw new Error(
        "Permissão da câmera negada. Libere o acesso à câmera nas configurações do navegador.",
      );
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      throw new Error("Nenhuma câmera frontal encontrada neste dispositivo.");
    }
    throw new Error(
      "Não foi possível iniciar a câmera. Verifique se outro aplicativo está usando a câmera.",
    );
  }

  try {
    await attachStreamAndWaitReady(video, stream);
  } catch (err) {
    stopCameraStream(stream, video);
    throw err;
  }

  return stream;
}

export function stopCameraStream(
  stream: MediaStream | null | undefined,
  video?: HTMLVideoElement | null,
): void {
  if (stream) {
    stream.getTracks().forEach((track) => track.stop());
  }
  if (video) {
    video.srcObject = null;
  }
}

export type NormalizedBox = {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
  area: number;
};

function computeLandmarkBox(landmarks: NormalizedLandmark[]): NormalizedBox {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (let i = 0; i < landmarks.length; i += 1) {
    const pt = landmarks[i];
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  const width = Math.max(0, maxX - minX);
  const height = Math.max(0, maxY - minY);
  return { minX, minY, maxX, maxY, width, height, area: width * height };
}

/**
 * Calcula a fração efetivamente visível do vídeo quando renderizado com `object-fit: cover`.
 * Evita distorção de enquadramento em celulares em retrato exibindo vídeo 4:3 em paisagem.
 */
function getVisibleVideoRegion(video: HTMLVideoElement): {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
} {
  const vw = video.videoWidth || 640;
  const vh = video.videoHeight || 480;
  const rect = video.getBoundingClientRect();
  const ew = rect.width > 16 ? rect.width : vw;
  const eh = rect.height > 16 ? rect.height : vh;
  const videoRatio = vw / vh;
  const elemRatio = ew / eh;

  if (videoRatio > elemRatio) {
    const visibleFrac = elemRatio / videoRatio;
    const margin = (1 - visibleFrac) / 2;
    return { x0: margin, x1: 1 - margin, y0: 0, y1: 1 };
  }
  if (elemRatio > videoRatio) {
    const visibleFrac = videoRatio / elemRatio;
    const margin = (1 - visibleFrac) / 2;
    return { x0: 0, x1: 1, y0: margin, y1: 1 - margin };
  }
  return { x0: 0, x1: 1, y0: 0, y1: 1 };
}

/**
 * Estima guinada (yaw) e inclinação vertical (pitch) em graus a partir dos landmarks 3D.
 * Convenção de sinal:
 * - `yawDeg > 0`: pessoa virou para a PRÓPRIA esquerda (esquerda na prévia espelhada);
 * - `yawDeg < 0`: pessoa virou para a PRÓPRIA direita (direita na prévia espelhada).
 *
 * Corrige `dy` pela razão `videoHeight / videoWidth` porque o MediaPipe normaliza `x` e `z`
 * pela largura da imagem, enquanto `y` é normalizado pela altura — sem esse fator, celulares
 * em retrato 9:16 distorcem o `pitchDeg` em ~1,78×.
 */
function computeHeadPose(
  landmarks: NormalizedLandmark[],
  videoWidth: number,
  videoHeight: number,
): { yawDeg: number; pitchDeg: number } {
  const nose = landmarks[1];
  const rightCheek = landmarks[234];
  const leftCheek = landmarks[454];
  const forehead = landmarks[10];
  const chin = landmarks[152];
  if (!nose || !rightCheek || !leftCheek || !forehead || !chin) {
    return { yawDeg: 0, pitchDeg: 0 };
  }

  const dx = Math.max(leftCheek.x - rightCheek.x, 1e-4);
  const dz = leftCheek.z - rightCheek.z;
  const yawFromZ = (Math.atan2(dz, dx) * 180) / Math.PI;

  const midX = (rightCheek.x + leftCheek.x) / 2;
  const noseRatio = Math.max(-1, Math.min(1, ((nose.x - midX) / (dx / 2)) * 0.85));
  const yawFromNose = (Math.asin(noseRatio) * 180) / Math.PI;
  const yawDeg = 0.55 * yawFromZ + 0.45 * yawFromNose;

  const aspectY = videoHeight / Math.max(videoWidth, 1);
  const dy = Math.max((chin.y - forehead.y) * aspectY, 1e-4);
  const pitchDz = chin.z - forehead.z;
  const pitchDeg = (Math.atan2(pitchDz, dy) * 180) / Math.PI;

  return { yawDeg, pitchDeg };
}

function evaluateFaceAppearance(
  video: HTMLVideoElement,
  box: NormalizedBox,
): { meanLuma: number; sharpnessVar: number } | null {
  const ctx = getQualityCanvasContext();
  if (!ctx || video.videoWidth === 0 || video.videoHeight === 0) return null;

  const sx = Math.max(0, Math.floor(box.minX * video.videoWidth));
  const sy = Math.max(0, Math.floor(box.minY * video.videoHeight));
  const sw = Math.max(8, Math.min(video.videoWidth - sx, Math.ceil(box.width * video.videoWidth)));
  const sh = Math.max(8, Math.min(video.videoHeight - sy, Math.ceil(box.height * video.videoHeight)));

  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, QUALITY_CROP_SIZE, QUALITY_CROP_SIZE);
  const { data } = ctx.getImageData(0, 0, QUALITY_CROP_SIZE, QUALITY_CROP_SIZE);
  const totalPixels = QUALITY_CROP_SIZE * QUALITY_CROP_SIZE;
  const gray = new Float32Array(totalPixels);

  let lumaSum = 0;
  for (let i = 0; i < totalPixels; i += 1) {
    const base = i * 4;
    const luma = 0.299 * data[base] + 0.587 * data[base + 1] + 0.114 * data[base + 2];
    gray[i] = luma;
    lumaSum += luma;
  }
  const meanLuma = lumaSum / totalPixels;

  // Variância do Laplaciano discreto (4*c - top - bottom - left - right) na região interna
  let lapSum = 0;
  let lapSqSum = 0;
  let count = 0;
  for (let y = 1; y < QUALITY_CROP_SIZE - 1; y += 1) {
    const row = y * QUALITY_CROP_SIZE;
    for (let x = 1; x < QUALITY_CROP_SIZE - 1; x += 1) {
      const idx = row + x;
      const lap =
        4 * gray[idx] -
        gray[idx - 1] -
        gray[idx + 1] -
        gray[idx - QUALITY_CROP_SIZE] -
        gray[idx + QUALITY_CROP_SIZE];
      lapSum += lap;
      lapSqSum += lap * lap;
      count += 1;
    }
  }
  const meanLap = count > 0 ? lapSum / count : 0;
  const sharpnessVar = count > 0 ? Math.max(0, lapSqSum / count - meanLap * meanLap) : 0;
  return { meanLuma, sharpnessVar };
}

function validatePose(
  target: PoseTarget,
  yawDeg: number,
  pitchDeg: number,
): { ok: boolean; message: string } {
  if (Math.abs(pitchDeg) > 30) {
    return {
      ok: false,
      message: pitchDeg > 0 ? "Levante um pouco o queixo." : "Abaixe um pouco o queixo.",
    };
  }

  if (target === "ANY_FRONTAL") {
    if (Math.abs(yawDeg) > 22) {
      return { ok: false, message: "Olhe de frente para a câmera." };
    }
    return { ok: true, message: "Rosto bem enquadrado." };
  }

  if (target === "FRONTAL") {
    if (Math.abs(yawDeg) > 13) {
      return { ok: false, message: "Olhe diretamente para a câmera." };
    }
    return { ok: true, message: "Ótimo! Mantenha o rosto parado." };
  }

  if (target === "ESQUERDA") {
    if (yawDeg < 9) {
      return { ok: false, message: "Vire o rosto levemente para a esquerda." };
    }
    if (yawDeg > 26) {
      return { ok: false, message: "Vire menos — mantenha os dois olhos visíveis." };
    }
    return { ok: true, message: "Ótimo! Mantenha a posição..." };
  }

  // DIREITA (yawDeg negativo)
  if (yawDeg > -9) {
    return { ok: false, message: "Vire o rosto levemente para a direita." };
  }
  if (yawDeg < -26) {
    return { ok: false, message: "Vire menos — mantenha os dois olhos visíveis." };
  }
  return { ok: true, message: "Ótimo! Mantenha a posição..." };
}

export async function analyzeVideoFrame(
  video: HTMLVideoElement,
  options?: {
    poseTarget?: PoseTarget;
    ovalCenterY?: number;
    checkAppearance?: boolean;
  },
): Promise<FaceFrameAnalysis> {
  if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
    return {
      status: "SEM_ROSTO",
      message: "Aguardando imagem da câmera...",
      score: null,
      yawDeg: null,
      pitchDeg: null,
      noseAnchor: null,
      faceBox: null,
      faceCount: 0,
    };
  }

  let landmarker = await ensureFaceModelsLoaded();
  let timestamp = Math.max(Math.round(performance.now()), lastVideoTimestampMs + 1);
  lastVideoTimestampMs = timestamp;

  let result: ReturnType<FaceLandmarker["detectForVideo"]>;
  try {
    result = landmarker.detectForVideo(video, timestamp);
  } catch (err: unknown) {
    if (activeLandmarkerDelegate === "GPU") {
      // Alguns aparelhos móveis inicializam WebGL mas falham em detectForVideo com vídeo em retrato
      forceCpuDelegate = true;
      landmarkerPromise = null;
      activeLandmarkerDelegate = null;
      try {
        landmarker.close();
      } catch {
        // Ignora erro ao descartar instância WebGL quebrada
      }
      landmarker = await ensureFaceModelsLoaded();
      timestamp = Math.max(Math.round(performance.now()), lastVideoTimestampMs + 1);
      lastVideoTimestampMs = timestamp;
      result = landmarker.detectForVideo(video, timestamp);
    } else {
      throw err;
    }
  }
  const faces = result.faceLandmarks;

  if (!faces || faces.length === 0) {
    return {
      status: "SEM_ROSTO",
      message: "Encaixe seu rosto dentro do oval.",
      score: null,
      yawDeg: null,
      pitchDeg: null,
      noseAnchor: null,
      faceBox: null,
      faceCount: 0,
    };
  }

  const ranked = faces
    .map((landmarks) => ({ landmarks, box: computeLandmarkBox(landmarks) }))
    .sort((a, b) => b.box.area - a.box.area);

  // Alinhado ao backend: ignora passante distante (< 35% da área), mas trava 2 rostos disputando
  if (ranked.length > 1 && ranked[1].box.area >= ranked[0].box.area * 0.35) {
    return {
      status: "MULTIPLOS_ROSTOS",
      message: "Apenas uma pessoa por vez na frente da câmera.",
      score: null,
      yawDeg: null,
      pitchDeg: null,
      noseAnchor: null,
      faceBox: null,
      faceCount: ranked.length,
    };
  }

  const primary = ranked[0];
  const { box, landmarks } = primary;
  const visible = getVisibleVideoRegion(video);
  const visW = Math.max(visible.x1 - visible.x0, 0.1);
  const visH = Math.max(visible.y1 - visible.y0, 0.1);

  const screenHeightRatio = box.height / visH;
  const screenWidthRatio = box.width / visW;
  const rawCenterX = (box.minX + box.maxX) / 2;
  const rawCenterY = (box.minY + box.maxY) / 2;
  const screenCenterX = (rawCenterX - visible.x0) / visW;
  const screenCenterY = (rawCenterY - visible.y0) / visH;
  const ovalCenterY = options?.ovalCenterY ?? 0.47;
  const rawHeightPx = box.height * video.videoHeight;

  const nose = landmarks[1];
  const noseAnchor: NoseAnchor | null = nose
    ? { x: nose.x, y: nose.y, faceWidth: Math.max(box.width, 0.05) }
    : null;
  const { yawDeg, pitchDeg } = computeHeadPose(landmarks, video.videoWidth, video.videoHeight);

  if (screenHeightRatio < 0.22 || rawHeightPx < 86) {
    return {
      status: "ROSTO_LONGE",
      message: "Aproxime o rosto da câmera.",
      score: 0.45,
      yawDeg,
      pitchDeg,
      noseAnchor,
      faceBox: box,
      faceCount: ranked.length,
    };
  }

  const clippedRawFrame =
    box.minX < 0.015 || box.maxX > 0.985 || box.minY < 0.015 || box.maxY > 0.985;
  if (screenHeightRatio > 0.78 || screenWidthRatio > 0.88 || clippedRawFrame) {
    return {
      status: "ROSTO_PERTO",
      message: "Afaste um pouco o rosto da câmera.",
      score: 0.5,
      yawDeg,
      pitchDeg,
      noseAnchor,
      faceBox: box,
      faceCount: ranked.length,
    };
  }

  if (Math.abs(screenCenterX - 0.5) > 0.20 || Math.abs(screenCenterY - ovalCenterY) > 0.22) {
    return {
      status: "FORA_DO_CENTRO",
      message: "Centralize o rosto dentro do oval.",
      score: 0.55,
      yawDeg,
      pitchDeg,
      noseAnchor,
      faceBox: box,
      faceCount: ranked.length,
    };
  }

  let qualityScore = 0.92;
  if (options?.checkAppearance !== false) {
    const appearance = evaluateFaceAppearance(video, box);
    if (appearance) {
      if (appearance.meanLuma < 45) {
        return {
          status: "POUCA_LUZ",
          message: "Pouca luz no rosto — procure um local mais iluminado.",
          score: 0.4,
          yawDeg,
          pitchDeg,
          noseAnchor,
          faceBox: box,
          faceCount: ranked.length,
        };
      }
      if (appearance.meanLuma > 238) {
        return {
          status: "MUITA_LUZ",
          message: "Luz muito forte no rosto — ajuste a posição.",
          score: 0.45,
          yawDeg,
          pitchDeg,
          noseAnchor,
          faceBox: box,
          faceCount: ranked.length,
        };
      }
      if (appearance.sharpnessVar < 26) {
        return {
          status: "IMAGEM_BORRADA",
          message: "Imagem borrada — mantenha o rosto parado.",
          score: 0.42,
          yawDeg,
          pitchDeg,
          noseAnchor,
          faceBox: box,
          faceCount: ranked.length,
        };
      }
      // Score normalizado [0.75 .. 0.99] combinando iluminação equilibrada e nitidez
      const lumaScore = 1 - Math.min(1, Math.abs(appearance.meanLuma - 135) / 130);
      const sharpScore = Math.min(1, appearance.sharpnessVar / 180);
      qualityScore = Number((0.76 + 0.12 * lumaScore + 0.11 * sharpScore).toFixed(3));
    }
  }

  const poseCheck = validatePose(options?.poseTarget ?? "ANY_FRONTAL", yawDeg, pitchDeg);
  if (!poseCheck.ok) {
    return {
      status: "POSE_INCORRETA",
      message: poseCheck.message,
      score: Math.min(qualityScore, 0.72),
      yawDeg,
      pitchDeg,
      noseAnchor,
      faceBox: box,
      faceCount: ranked.length,
    };
  }

  return {
    status: "OK",
    message: poseCheck.message,
    score: qualityScore,
    yawDeg,
    pitchDeg,
    noseAnchor,
    faceBox: box,
    faceCount: ranked.length,
  };
}

/**
 * Captura um frame JPEG limpo (sem espelhamento CSS) em base64 para envio ao GhostFaceNet.
 *
 * Estratégia híbrida de recorte:
 * - Quando `faceBox` é informado (cadastro biométrico guiado): aplica **ROI centrada no rosto**
 *   (quadrado de `2,5×` o lado do rosto com margem ampla para YuNet + alinhamento 112×112),
 *   garantindo que o rosto sempre chegue grande (~200+ px) mesmo em câmeras móveis retrato;
 * - Quando `faceBox` é omitido (embarque, motorista, teste 1:N): recorta exatamente a **região
 *   visível** do visor (`getVisibleVideoRegion`), preservando rosto + ombros para a foto de
 *   evidência da supervisão e eliminando pixels invisíveis cortados pelo `object-fit: cover`.
 *
 * Reutiliza um único `<canvas>` (evita vazamento de memória no iOS Safari) e ajusta a qualidade
 * JPEG em degraus até caber no teto `maxBase64Chars` (~70 KB binário/frame).
 */
export function captureFaceJpegBase64(
  video: HTMLVideoElement,
  maxSide = 512,
  initialQuality = 0.8,
  maxBase64Chars = 95_000,
  faceBox?: NormalizedBox | null,
): string | null {
  if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return null;

  const vw = video.videoWidth;
  const vh = video.videoHeight;

  let sx = 0;
  let sy = 0;
  let sw = vw;
  let sh = vh;

  if (faceBox && faceBox.width > 0.04 && faceBox.height > 0.04) {
    // ROI centrada no rosto com folga de 2,5× para manter contexto completo de cabeça e queixo
    const faceW = faceBox.width * vw;
    const faceH = faceBox.height * vh;
    const desiredSide = Math.max(faceW, faceH) * 2.5;
    const cropSide = Math.max(160, Math.min(desiredSide, vw, vh));
    const cx = ((faceBox.minX + faceBox.maxX) / 2) * vw;
    const cy = ((faceBox.minY + faceBox.maxY) / 2) * vh;
    sx = Math.max(0, Math.min(vw - cropSide, Math.round(cx - cropSide / 2)));
    sy = Math.max(0, Math.min(vh - cropSide, Math.round(cy - cropSide / 2)));
    sw = Math.max(64, Math.min(vw - sx, Math.round(cropSide)));
    sh = Math.max(64, Math.min(vh - sy, Math.round(cropSide)));
  } else {
    // Viewport Crop (WYSIWYG): captura exatamente o recorte visível na tela
    const visible = getVisibleVideoRegion(video);
    const visSw = Math.round((visible.x1 - visible.x0) * vw);
    const visSh = Math.round((visible.y1 - visible.y0) * vh);
    if (visSw >= 160 && visSh >= 160) {
      sx = Math.max(0, Math.round(visible.x0 * vw));
      sy = Math.max(0, Math.round(visible.y0 * vh));
      sw = Math.min(vw - sx, visSw);
      sh = Math.min(vh - sy, visSh);
    }
  }

  const encodeAtMaxSide = (targetMaxSide: number): string | null => {
    const longestSide = Math.max(sw, sh);
    const scale = Math.min(1, targetMaxSide / longestSide);
    const width = Math.max(64, Math.round(sw * scale));
    const height = Math.max(64, Math.round(sh * scale));
    const surface = getCaptureCanvas(width, height);
    if (!surface) return null;
    surface.ctx.drawImage(video, sx, sy, sw, sh, 0, 0, width, height);

    const qualities = [initialQuality, Math.min(initialQuality, 0.68), 0.56, 0.45];
    let best = "";
    for (const q of qualities) {
      const dataUrl = surface.canvas.toDataURL("image/jpeg", q);
      const comma = dataUrl.indexOf(",");
      const raw = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
      best = raw;
      if (raw.length <= maxBase64Chars) {
        return raw;
      }
    }
    return best || null;
  };

  const firstAttempt = encodeAtMaxSide(maxSide);
  if (firstAttempt && firstAttempt.length <= maxBase64Chars) {
    return firstAttempt;
  }
  const fallbackAttempt = maxSide > 384 ? encodeAtMaxSide(384) : null;
  return fallbackAttempt || firstAttempt;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Leitura cancelada.", "AbortError"));
      return;
    }
    const onAbort = () => {
      window.clearTimeout(timerId);
      reject(new DOMException("Leitura cancelada.", "AbortError"));
    };
    const timerId = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isAnchorStable(prev: NoseAnchor | null, next: NoseAnchor | null): boolean {
  if (!prev || !next) return false;
  const dist = Math.hypot(next.x - prev.x, next.y - prev.y);
  return dist <= Math.max(prev.faceWidth * 0.085, 0.014);
}

/**
 * Captura 2 frames nítidos consecutivos para embarque, teste 1:N ou login do motorista.
 * Aplica Quality Gate + estabilidade breve (~240 ms) antes de disparar os dois frames.
 */
export async function captureTwoConsecutiveFrames(
  video: HTMLVideoElement,
  options?: {
    timeoutMs?: number;
    initialDelayMs?: number;
    ovalCenterY?: number;
    onProgress?: (info: {
      message: string;
      status: FaceQualityStatus;
      holdProgress: number;
      capturedCount: number;
      secondsLeft: number;
    }) => void;
    signal?: AbortSignal;
  },
): Promise<TwoFramesCaptureResult> {
  const timeoutMs = options?.timeoutMs ?? 8000;
  const initialDelayMs = options?.initialDelayMs ?? 0;
  const holdDurationMs = 240;
  const frames: string[] = [];

  await ensureFaceModelsLoaded();

  if (initialDelayMs > 0) {
    options?.onProgress?.({
      message: "Posicione o rosto no oval ou escolha PIN...",
      status: "SEM_ROSTO",
      holdProgress: 0,
      capturedCount: 0,
      secondsLeft: Math.ceil(timeoutMs / 1000),
    });
    await waitAbortable(initialDelayMs, options?.signal);
  }

  const startedAt = performance.now();
  let holdSince = 0;
  let lockAnchor: NoseAnchor | null = null;

  while (performance.now() - startedAt < timeoutMs) {
    if (options?.signal?.aborted) {
      throw new DOMException("Leitura cancelada.", "AbortError");
    }

    const now = performance.now();
    const remainingMs = Math.max(0, timeoutMs - (now - startedAt));
    const secondsLeft = Math.ceil(remainingMs / 1000);

    const analysis = await analyzeVideoFrame(video, {
      poseTarget: "ANY_FRONTAL",
      ovalCenterY: options?.ovalCenterY ?? 0.47,
    });

    if (analysis.status === "OK") {
      if (holdSince === 0 || !isAnchorStable(lockAnchor, analysis.noseAnchor)) {
        holdSince = now;
        lockAnchor = analysis.noseAnchor;
      }
      const elapsedHold = now - holdSince;
      const baseProgress = frames.length === 0 ? 0 : 0.5;
      const stepProgress = Math.min(1, elapsedHold / holdDurationMs) * 0.5;
      const totalProgress = Math.min(1, baseProgress + stepProgress);

      options?.onProgress?.({
        message: frames.length === 0 ? "Mantenha o rosto firme..." : "Capturando confirmação...",
        status: "OK",
        holdProgress: totalProgress,
        capturedCount: frames.length,
        secondsLeft,
      });

      if (elapsedHold >= holdDurationMs) {
        const jpeg = captureFaceJpegBase64(video, 512, 0.8);
        if (jpeg) {
          frames.push(jpeg);
          holdSince = 0;
          lockAnchor = null;
          if (frames.length === 2) {
            options?.onProgress?.({
              message: "Leitura concluída!",
              status: "OK",
              holdProgress: 1,
              capturedCount: 2,
              secondsLeft,
            });
            return {
              imagensBase64: [frames[0], frames[1]],
              duracaoMs: Math.round(performance.now() - startedAt),
            };
          }
          await waitAbortable(180, options?.signal);
          continue;
        }
      }
      await waitAbortable(55, options?.signal);
    } else {
      holdSince = 0;
      lockAnchor = null;
      options?.onProgress?.({
        message: analysis.message,
        status: analysis.status,
        holdProgress: frames.length > 0 ? 0.5 : 0,
        capturedCount: frames.length,
        secondsLeft,
      });
      await waitAbortable(75, options?.signal);
    }
  }

  throw new Error(
    "Tempo esgotado (8 s) sem conseguir 2 capturas nítidas do rosto. Tente novamente.",
  );
}

/**
 * Executa o cadastro guiado em 3 poses estilo Gov.br (`FRONTAL` -> `ESQUERDA` -> `DIREITA`).
 *
 * Recursos de UX profissional:
 * - Histerese de mensagem (~380 ms) para evitar texto piscando quadro a quadro;
 * - Trava de estabilidade (`holdMs = 500 ms`) com progresso radial contínuo `0 -> 1`;
 * - Pausa de respiro (`cooldownMs = 850 ms`) após cada captura para a pessoa girar com calma.
 */
export async function runGuidedEnrollmentLoop(
  video: HTMLVideoElement,
  options: {
    poses?: readonly GuidedPoseSpec[];
    initialCount?: number;
    holdMs?: number;
    cooldownMs?: number;
    hysteresisMs?: number;
    ovalCenterY?: number;
    signal: AbortSignal;
    onFrameState?: (state: {
      poseIndex: number;
      pose: GuidedPoseSpec;
      analysis: FaceFrameAnalysis;
      displayedStatus: FaceQualityStatus;
      displayedMessage: string;
      holdProgress: number;
      inCooldown: boolean;
    }) => void;
    onSampleCaptured: (sample: GuidedEnrollmentSample, totalCount: number) => void;
  },
): Promise<number> {
  const poses = options.poses ?? GUIDED_ENROLLMENT_POSES;
  const holdMs = options.holdMs ?? 500;
  const cooldownMs = options.cooldownMs ?? 850;
  const hysteresisMs = options.hysteresisMs ?? 380;
  let captured = options.initialCount ?? 0;

  let displayedStatus: FaceQualityStatus = "SEM_ROSTO";
  let displayedMessage = poses[captured]?.instruction ?? "Encaixe o rosto dentro do oval.";
  let candidateStatus: FaceQualityStatus | null = null;
  let candidateSince = 0;

  let holdSince = 0;
  let lockAnchor: NoseAnchor | null = null;

  try {
    await ensureFaceModelsLoaded();

    while (!options.signal.aborted && captured < poses.length) {
      const currentPose = poses[captured];
      const now = performance.now();

      const analysis = await analyzeVideoFrame(video, {
        poseTarget: currentPose.id,
        ovalCenterY: options.ovalCenterY ?? 0.45,
      });
      if (options.signal.aborted) break;

      // Histerese: status críticos (OK / MULTIPLOS_ROSTOS) respondem rápido; alertas aguardam ~380 ms
      const instantSwitch =
        analysis.status === "OK" ||
        analysis.status === "MULTIPLOS_ROSTOS" ||
        displayedStatus === "OK";

      if (analysis.status === displayedStatus) {
        candidateStatus = null;
        candidateSince = 0;
        displayedMessage = analysis.message;
      } else if (instantSwitch) {
        displayedStatus = analysis.status;
        displayedMessage = analysis.message;
        candidateStatus = null;
        candidateSince = 0;
      } else {
        if (candidateStatus !== analysis.status) {
          candidateStatus = analysis.status;
          candidateSince = now;
        } else if (now - candidateSince >= hysteresisMs) {
          displayedStatus = analysis.status;
          displayedMessage = analysis.message;
          candidateStatus = null;
          candidateSince = 0;
        }
      }

      if (analysis.status === "OK") {
        if (holdSince === 0 || !isAnchorStable(lockAnchor, analysis.noseAnchor)) {
          holdSince = now;
          lockAnchor = analysis.noseAnchor;
        }
        const progress = Math.min(1, (now - holdSince) / holdMs);
        options.onFrameState?.({
          poseIndex: captured,
          pose: currentPose,
          analysis,
          displayedStatus,
          displayedMessage,
          holdProgress: progress,
          inCooldown: false,
        });

        if (progress >= 1) {
          const jpeg = captureFaceJpegBase64(video, 512, 0.8, 95_000, analysis.faceBox);
          if (jpeg) {
            captured += 1;
            holdSince = 0;
            lockAnchor = null;
            options.onSampleCaptured(
              {
                pose: currentPose,
                imageBase64: jpeg,
                score: analysis.score ?? 0.92,
              },
              captured,
            );

            if (captured >= poses.length) {
              break;
            }

            const nextPose = poses[captured];
            displayedStatus = "SEM_ROSTO";
            displayedMessage = `Pose registrada! Agora: ${nextPose.shortLabel.toLowerCase()}.`;
            options.onFrameState?.({
              poseIndex: captured,
              pose: nextPose,
              analysis,
              displayedStatus: "OK",
              displayedMessage,
              holdProgress: 0,
              inCooldown: true,
            });
            await waitAbortable(cooldownMs, options.signal);
            displayedMessage = nextPose.instruction;
            continue;
          }
        }
      } else {
        holdSince = 0;
        lockAnchor = null;
        options.onFrameState?.({
          poseIndex: captured,
          pose: currentPose,
          analysis,
          displayedStatus,
          displayedMessage,
          holdProgress: 0,
          inCooldown: false,
        });
      }

      await waitAbortable(55, options.signal);
    }
  } catch (err: unknown) {
    if (!(err instanceof DOMException && err.name === "AbortError")) {
      throw err;
    }
  }
  return captured;
}

export type HandsFreePhase = "WAITING_EXIT" | "IDLE" | "SCANNING" | "CONFIRMING";

export type HandsFreeFrameState = {
  phase: HandsFreePhase;
  status: FaceQualityStatus;
  message: string;
  holdProgress: number;
};

/**
 * Monitoramento contínuo *hands-free* para embarque no ônibus com trava `Face-Exit Guard`.
 *
 * - Quando `requireFaceExit` está ativo (logo após um embarque concluído), aguarda o rosto
 *   anterior sair do enquadramento por `exitClearMs` (400 ms) antes de liberar nova leitura,
 *   evitando dupla captura da mesma pessoa parada na catraca;
 * - Alterna dinamicamente a frequência de leitura: ~5,5 fps sem rosto (economiza bateria) e
 *   ~18 fps assim que um rosto entra na moldura (anel SVG fluido);
 * - Captura 2 frames nítidos consecutivos (`180 ms` entre si) assim que o rosto passa no
 *   Quality Gate e permanece firme por `holdMs` (300 ms).
 */
export async function runHandsFreeBoardingLoop(
  video: HTMLVideoElement,
  options: {
    requireFaceExit?: boolean;
    exitClearMs?: number;
    holdMs?: number;
    hysteresisMs?: number;
    ovalCenterY?: number;
    initialSettleMs?: number;
    signal: AbortSignal;
    onFaceExited?: () => void;
    onState?: (state: HandsFreeFrameState) => void;
  },
): Promise<TwoFramesCaptureResult | null> {
  const exitClearMs = options.exitClearMs ?? 400;
  const holdMs = options.holdMs ?? 300;
  const hysteresisMs = options.hysteresisMs ?? 360;
  const ovalCenterY = options.ovalCenterY ?? 0.47;

  await ensureFaceModelsLoaded();

  if (options.initialSettleMs && options.initialSettleMs > 0) {
    await waitAbortable(options.initialSettleMs, options.signal);
  }

  let waitingExit = Boolean(options.requireFaceExit);
  let emptySince = 0;

  let displayedStatus: FaceQualityStatus = "SEM_ROSTO";
  let displayedMessage = waitingExit
    ? "Aguardando próximo passageiro..."
    : "Olhe para a câmera para embarcar";
  let candidateStatus: FaceQualityStatus | null = null;
  let candidateSince = 0;

  let holdSince = 0;
  let lockAnchor: NoseAnchor | null = null;
  let firstFrame: string | null = null;
  let scanStartedAt = 0;

  try {
    while (!options.signal.aborted) {
      const now = performance.now();
      const analysis = await analyzeVideoFrame(video, {
        poseTarget: "ANY_FRONTAL",
        ovalCenterY,
        // Durante a trava de saída, só precisamos saber se ainda há rosto no quadro
        checkAppearance: !waitingExit,
      });
      if (options.signal.aborted) return null;

      // 1) Face-Exit Guard: aguarda saída contínua do rosto anterior
      if (waitingExit) {
        if (analysis.faceCount === 0) {
          if (emptySince === 0) emptySince = now;
          if (now - emptySince >= exitClearMs) {
            waitingExit = false;
            emptySince = 0;
            displayedStatus = "SEM_ROSTO";
            displayedMessage = "Olhe para a câmera para embarcar";
            options.onFaceExited?.();
            options.onState?.({
              phase: "IDLE",
              status: "SEM_ROSTO",
              message: displayedMessage,
              holdProgress: 0,
            });
            await waitAbortable(80, options.signal);
            continue;
          }
        } else {
          emptySince = 0;
        }
        options.onState?.({
          phase: "WAITING_EXIT",
          status: "SEM_ROSTO",
          message: "Aguardando próximo passageiro...",
          holdProgress: 0,
        });
        await waitAbortable(130, options.signal);
        continue;
      }

      // 2) Modo economia: sem rosto na câmera (~5,5 fps)
      if (analysis.faceCount === 0) {
        holdSince = 0;
        lockAnchor = null;
        firstFrame = null;
        scanStartedAt = 0;
        displayedStatus = "SEM_ROSTO";
        displayedMessage = "Olhe para a câmera para embarcar";
        candidateStatus = null;
        candidateSince = 0;
        options.onState?.({
          phase: "IDLE",
          status: "SEM_ROSTO",
          message: displayedMessage,
          holdProgress: 0,
        });
        await waitAbortable(180, options.signal);
        continue;
      }

      // 3) Histerese das mensagens de orientação quando há rosto presente
      const instantSwitch =
        analysis.status === "OK" ||
        analysis.status === "MULTIPLOS_ROSTOS" ||
        displayedStatus === "OK" ||
        displayedStatus === "SEM_ROSTO";

      if (analysis.status === displayedStatus) {
        candidateStatus = null;
        candidateSince = 0;
        displayedMessage = analysis.message;
      } else if (instantSwitch) {
        displayedStatus = analysis.status;
        displayedMessage = analysis.message;
        candidateStatus = null;
        candidateSince = 0;
      } else {
        if (candidateStatus !== analysis.status) {
          candidateStatus = analysis.status;
          candidateSince = now;
        } else if (now - candidateSince >= hysteresisMs) {
          displayedStatus = analysis.status;
          displayedMessage = analysis.message;
          candidateStatus = null;
          candidateSince = 0;
        }
      }

      if (analysis.status === "OK") {
        if (scanStartedAt === 0) scanStartedAt = now;

        // Se já capturamos o 1º frame, este 2º frame fecha a leitura dupla
        if (firstFrame !== null) {
          const secondFrame = captureFaceJpegBase64(video, 512, 0.8);
          if (secondFrame) {
            options.onState?.({
              phase: "CONFIRMING",
              status: "OK",
              message: "Confirmando embarque...",
              holdProgress: 1,
            });
            return {
              imagensBase64: [firstFrame, secondFrame],
              duracaoMs: Math.max(180, Math.round(performance.now() - scanStartedAt)),
            };
          }
          firstFrame = null;
        }

        if (holdSince === 0 || !isAnchorStable(lockAnchor, analysis.noseAnchor)) {
          holdSince = now;
          lockAnchor = analysis.noseAnchor;
        }
        const elapsed = now - holdSince;
        const progress = Math.min(0.65, (elapsed / holdMs) * 0.65);

        options.onState?.({
          phase: "SCANNING",
          status: "OK",
          message: "Mantenha o rosto firme...",
          holdProgress: progress,
        });

        if (elapsed >= holdMs) {
          const frame1 = captureFaceJpegBase64(video, 512, 0.8);
          if (frame1) {
            firstFrame = frame1;
            holdSince = 0;
            lockAnchor = null;
            options.onState?.({
              phase: "SCANNING",
              status: "OK",
              message: "Capturando confirmação...",
              holdProgress: 0.78,
            });
            await waitAbortable(180, options.signal);
            continue;
          }
        }
        await waitAbortable(55, options.signal);
      } else {
        holdSince = 0;
        lockAnchor = null;
        firstFrame = null;
        scanStartedAt = 0;
        options.onState?.({
          phase: "SCANNING",
          status: displayedStatus,
          message: displayedMessage,
          holdProgress: 0,
        });
        await waitAbortable(65, options.signal);
      }
    }
  } catch (err: unknown) {
    if (!(err instanceof DOMException && err.name === "AbortError")) {
      throw err;
    }
  }
  return null;
}
