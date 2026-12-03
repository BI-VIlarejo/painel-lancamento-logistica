/** Motor facial no navegador usando @vladmandic/face-api (modelos locais, sem CDN externo). */

export const FACE_MODEL_VERSION = "face-api-1.7.13/faceRecognitionNet";
export const FACE_MODEL_BASE_URL = "/models/face-api-1.7.13";

type FaceApiModule = typeof import("@vladmandic/face-api");

let faceApiModulePromise: Promise<FaceApiModule> | null = null;
let modelsLoadedPromise: Promise<void> | null = null;

export type FaceQualityStatus =
  | "SEM_ROSTO"
  | "MULTIPLOS_ROSTOS"
  | "ROSTO_LONGE"
  | "FORA_DO_CENTRO"
  | "BAIXA_QUALIDADE"
  | "OK";

export type FaceFrameAnalysis = {
  status: FaceQualityStatus;
  message: string;
  score: number | null;
  descriptor: number[] | null;
};

async function loadFaceApi(): Promise<FaceApiModule> {
  if (!faceApiModulePromise) {
    faceApiModulePromise = import("@vladmandic/face-api");
  }
  return faceApiModulePromise;
}

export async function ensureFaceModelsLoaded(
  onProgress?: (stage: string) => void,
): Promise<FaceApiModule> {
  const faceapi = await loadFaceApi();
  if (!modelsLoadedPromise) {
    modelsLoadedPromise = (async () => {
      onProgress?.("Carregando detector facial (SSD MobileNet)...");
      await faceapi.nets.ssdMobilenetv1.loadFromUri(FACE_MODEL_BASE_URL);
      onProgress?.("Carregando alinhamento facial (68 pontos)...");
      await faceapi.nets.faceLandmark68Net.loadFromUri(FACE_MODEL_BASE_URL);
      onProgress?.("Carregando reconhecedor facial (128D)...");
      await faceapi.nets.faceRecognitionNet.loadFromUri(FACE_MODEL_BASE_URL);
    })().catch((error: unknown) => {
      modelsLoadedPromise = null;
      throw error;
    });
  }
  await modelsLoadedPromise;
  return faceapi;
}

export async function startFrontCamera(video: HTMLVideoElement): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Este navegador não oferece acesso à câmera. Use Chrome ou Safari em HTTPS.");
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: "user" },
        width: { ideal: 640 },
        height: { ideal: 480 },
      },
      audio: false,
    });
  } catch (error: unknown) {
    const name = error instanceof DOMException ? error.name : "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      throw new Error("Permissão da câmera negada. Libere o acesso à câmera nas configurações do navegador.");
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      throw new Error("Nenhuma câmera frontal encontrada neste dispositivo.");
    }
    throw new Error("Não foi possível iniciar a câmera. Verifique se outro aplicativo está usando a câmera.");
  }

  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  await video.play();

  await new Promise<void>((resolve, reject) => {
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      resolve();
      return;
    }
    const timer = window.setTimeout(() => reject(new Error("A câmera demorou para iniciar o vídeo.")), 5000);
    const onLoaded = () => {
      window.clearTimeout(timer);
      video.removeEventListener("loadeddata", onLoaded);
      resolve();
    };
    video.addEventListener("loadeddata", onLoaded);
  });

  return stream;
}

export function stopCameraStream(stream: MediaStream | null | undefined, video?: HTMLVideoElement | null): void {
  if (stream) {
    stream.getTracks().forEach((track) => track.stop());
  }
  if (video) {
    video.srcObject = null;
  }
}

export async function analyzeVideoFrame(
  video: HTMLVideoElement,
  options?: { minConfidence?: number; minScoreForOk?: number; minWidthRatio?: number },
): Promise<FaceFrameAnalysis> {
  if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
    return {
      status: "SEM_ROSTO",
      message: "Aguardando imagem da câmera...",
      score: null,
      descriptor: null,
    };
  }

  const faceapi = await ensureFaceModelsLoaded();
  const minConfidence = options?.minConfidence ?? 0.5;
  const minScoreForOk = options?.minScoreForOk ?? 0.72;
  const minWidthRatio = options?.minWidthRatio ?? 0.2;

  const detections = await faceapi
    .detectAllFaces(video, new faceapi.SsdMobilenetv1Options({ minConfidence }))
    .withFaceLandmarks()
    .withFaceDescriptors();

  if (detections.length === 0) {
    return {
      status: "SEM_ROSTO",
      message: "Posicione o rosto dentro da moldura oval.",
      score: null,
      descriptor: null,
    };
  }

  if (detections.length > 1) {
    return {
      status: "MULTIPLOS_ROSTOS",
      message: "Apenas uma pessoa por vez na frente da câmera.",
      score: null,
      descriptor: null,
    };
  }

  const best = detections[0];
  const { box, score } = best.detection;
  const widthRatio = box.width / video.videoWidth;
  const centerX = (box.x + box.width / 2) / video.videoWidth;
  const centerY = (box.y + box.height / 2) / video.videoHeight;

  if (widthRatio < minWidthRatio || box.width < 100) {
    return {
      status: "ROSTO_LONGE",
      message: "Aproxime o rosto da câmera.",
      score,
      descriptor: null,
    };
  }

  if (Math.abs(centerX - 0.5) > 0.25 || Math.abs(centerY - 0.5) > 0.25) {
    return {
      status: "FORA_DO_CENTRO",
      message: "Centralize o rosto dentro da moldura.",
      score,
      descriptor: null,
    };
  }

  if (score < minScoreForOk) {
    return {
      status: "BAIXA_QUALIDADE",
      message: "Melhore a iluminação e olhe para a câmera.",
      score,
      descriptor: null,
    };
  }

  return {
    status: "OK",
    message: "Rosto bem enquadrado.",
    score,
    descriptor: Array.from(best.descriptor),
  };
}

export function captureEvidenceJpegBase64(
  video: HTMLVideoElement,
  maxWidth = 320,
  quality = 0.72,
): string | null {
  if (video.videoWidth === 0 || video.videoHeight === 0) return null;
  const scale = Math.min(1, maxWidth / video.videoWidth);
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, width, height);
  const dataUrl = canvas.toDataURL("image/jpeg", quality);
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

export type TwoReadingsCaptureResult = {
  leituras: [number[], number[]];
  evidenciaJpeg: string | null;
  duracaoMs: number;
};

export async function captureTwoConsecutiveReadings(
  video: HTMLVideoElement,
  options?: {
    timeoutMs?: number;
    minScoreForOk?: number;
    onProgress?: (info: { message: string; capturedCount: number; secondsLeft: number }) => void;
    signal?: AbortSignal;
  },
): Promise<TwoReadingsCaptureResult> {
  const timeoutMs = options?.timeoutMs ?? 8000;
  const startedAt = performance.now();
  const readings: number[][] = [];
  let evidenceJpeg: string | null = null;

  await ensureFaceModelsLoaded();

  while (performance.now() - startedAt < timeoutMs) {
    if (options?.signal?.aborted) {
      throw new DOMException("Leitura cancelada.", "AbortError");
    }

    const remainingMs = Math.max(0, timeoutMs - (performance.now() - startedAt));
    const secondsLeft = Math.ceil(remainingMs / 1000);
    const analysis = await analyzeVideoFrame(video, {
      minScoreForOk: options?.minScoreForOk ?? 0.68,
      minWidthRatio: 0.18,
    });

    if (analysis.status === "OK" && analysis.descriptor) {
      readings.push(analysis.descriptor);
      if (!evidenceJpeg) {
        evidenceJpeg = captureEvidenceJpegBase64(video, 320, 0.72);
      }
      options?.onProgress?.({
        message: readings.length === 1 ? "Mantenha o rosto firme..." : "Leitura concluída!",
        capturedCount: readings.length,
        secondsLeft,
      });
      if (readings.length === 2) {
        return {
          leituras: [readings[0], readings[1]],
          evidenciaJpeg: evidenceJpeg,
          duracaoMs: Math.round(performance.now() - startedAt),
        };
      }
      await new Promise((resolve) => window.setTimeout(resolve, 220));
    } else {
      options?.onProgress?.({
        message: analysis.message,
        capturedCount: readings.length,
        secondsLeft,
      });
      await new Promise((resolve) => window.setTimeout(resolve, 140));
    }
  }

  throw new Error("Tempo esgotado (8 s) sem conseguir 2 leituras nítidas do rosto. Tente novamente.");
}
