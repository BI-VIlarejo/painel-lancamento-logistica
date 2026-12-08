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
  onProgress?.("Preparando motor de reconhecimento facial...");
  const faceapi = await loadFaceApi();
  if (!modelsLoadedPromise) {
    modelsLoadedPromise = (async () => {
      onProgress?.("Carregando modelos faciais em paralelo...");
      await Promise.all([
        faceapi.nets.ssdMobilenetv1.loadFromUri(FACE_MODEL_BASE_URL),
        faceapi.nets.faceLandmark68Net.loadFromUri(FACE_MODEL_BASE_URL),
        faceapi.nets.faceRecognitionNet.loadFromUri(FACE_MODEL_BASE_URL),
      ]);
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
    const timer = window.setTimeout(() => reject(new Error("A câmera demorou para iniciar o vídeo.")), 8000);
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
  options?: {
    minConfidence?: number;
    minScoreForOk?: number;
    minWidthRatio?: number;
    computeDescriptor?: boolean;
  },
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
  const minScoreForOk = options?.minScoreForOk ?? 0.6;
  const minWidthRatio = options?.minWidthRatio ?? 0.2;
  const computeDescriptor = options?.computeDescriptor ?? true;

  const detectorOptions = new faceapi.SsdMobilenetv1Options({ minConfidence });
  const rawDetections = computeDescriptor
    ? await faceapi
        .detectAllFaces(video, detectorOptions)
        .withFaceLandmarks()
        .withFaceDescriptors()
    : await faceapi.detectAllFaces(video, detectorOptions);

  if (rawDetections.length === 0) {
    return {
      status: "SEM_ROSTO",
      message: "Posicione o rosto dentro da moldura oval.",
      score: null,
      descriptor: null,
    };
  }

  if (rawDetections.length > 1) {
    return {
      status: "MULTIPLOS_ROSTOS",
      message: "Apenas uma pessoa por vez na frente da câmera.",
      score: null,
      descriptor: null,
    };
  }

  const first = rawDetections[0];
  const detection = "detection" in first ? first.detection : first;
  const descriptor = "descriptor" in first ? Array.from(first.descriptor) : null;
  const { box, score } = detection;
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
    descriptor,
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

export async function captureTwoConsecutiveReadings(
  video: HTMLVideoElement,
  options?: {
    timeoutMs?: number;
    initialDelayMs?: number;
    minScoreForOk?: number;
    onProgress?: (info: { message: string; capturedCount: number; secondsLeft: number }) => void;
    signal?: AbortSignal;
  },
): Promise<TwoReadingsCaptureResult> {
  const timeoutMs = options?.timeoutMs ?? 8000;
  const initialDelayMs = options?.initialDelayMs ?? 0;
  const readings: number[][] = [];
  let evidenceJpeg: string | null = null;

  await ensureFaceModelsLoaded();

  if (initialDelayMs > 0) {
    options?.onProgress?.({
      message: "Posicione o rosto no oval ou escolha PIN...",
      capturedCount: 0,
      secondsLeft: Math.ceil(timeoutMs / 1000),
    });
    await waitAbortable(initialDelayMs, options?.signal);
  }

  const startedAt = performance.now();

  while (performance.now() - startedAt < timeoutMs) {
    if (options?.signal?.aborted) {
      throw new DOMException("Leitura cancelada.", "AbortError");
    }

    const remainingMs = Math.max(0, timeoutMs - (performance.now() - startedAt));
    const secondsLeft = Math.ceil(remainingMs / 1000);
    const analysis = await analyzeVideoFrame(video, {
      minScoreForOk: options?.minScoreForOk ?? 0.56,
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

export type AutoCaptureSample = {
  descriptor: number[];
  score: number;
};

/**
 * Executa captura automática cadenciada de até `targetCount` amostras faciais.
 * Usa detector leve entre frames e só extrai descritor completo quando o rosto está OK
 * e após o intervalo mínimo para variação natural de ângulo.
 */
export async function runAutoEnrollmentLoop(
  video: HTMLVideoElement,
  options: {
    targetCount?: number;
    initialCount?: number;
    captureIntervalMs?: number;
    signal: AbortSignal;
    onQuality?: (analysis: FaceFrameAnalysis) => void;
    onExtracting?: (extracting: boolean) => void;
    onSampleCaptured: (sample: AutoCaptureSample, totalCount: number) => void;
  },
): Promise<number> {
  const targetCount = options.targetCount ?? 5;
  const captureIntervalMs = options.captureIntervalMs ?? 850;
  let captured = options.initialCount ?? 0;
  let lastCaptureAt = captured > 0 ? performance.now() : 0;
  let readySince = 0;

  try {
    await ensureFaceModelsLoaded();
    while (!options.signal.aborted && captured < targetCount) {
      const preview = await analyzeVideoFrame(video, { computeDescriptor: false });
      if (options.signal.aborted) break;
      options.onQuality?.(preview);

      if (preview.status !== "OK") {
        readySince = 0;
        await waitAbortable(160, options.signal);
        continue;
      }

      const now = performance.now();
      if (readySince === 0) {
        readySince = now;
      }

      const readyToExtract =
        lastCaptureAt === 0 ? now - readySince >= 250 : now - lastCaptureAt >= captureIntervalMs;
      if (!readyToExtract) {
        await waitAbortable(120, options.signal);
        continue;
      }

      options.onExtracting?.(true);
      let full: FaceFrameAnalysis;
      try {
        full = await analyzeVideoFrame(video, { computeDescriptor: true });
      } finally {
        options.onExtracting?.(false);
      }
      if (options.signal.aborted) break;
      options.onQuality?.(full);

      if (full.status === "OK" && full.descriptor && full.score !== null) {
        captured += 1;
        lastCaptureAt = performance.now();
        options.onSampleCaptured(
          {
            descriptor: full.descriptor,
            score: Number(full.score.toFixed(3)),
          },
          captured,
        );
        if (captured >= targetCount) break;
        await waitAbortable(220, options.signal);
      } else {
        await waitAbortable(140, options.signal);
      }
    }
  } catch (err: unknown) {
    if (!(err instanceof DOMException && err.name === "AbortError")) {
      throw err;
    }
  }
  return captured;
}
