/**
 * Aplicativo PWA do Terminal do Ônibus (`/onibus/terminal`).
 *
 * Opera em modo quiosque tela cheia mantendo stream de câmera persistente, WakeLock,
 * GPS e fila offline em `IndexedDB`. Controla abertura/encerramento de viagens (rosto ou
 * PIN pessoal do motorista), registro facial de embarques, lista a bordo, cadastro de
 * passageiros pelo motorista e cadastro de motoristas via PIN universal.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import styles from "./OnibusTerminal.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { ApiError, messageFromApiError } from "../../../shared/api/apiError";
import { generateUuid } from "../../../shared/uuid";
import {
  attachStreamAndWaitReady,
  captureTwoConsecutiveFrames,
  ensureFaceModelsLoaded,
  FACE_MODEL_VERSION,
  GUIDED_ENROLLMENT_POSES,
  runGuidedEnrollmentLoop,
  runHandsFreeBoardingLoop,
  startFrontCamera,
  stopCameraStream,
} from "../faceEngine";
import type {
  FaceQualityStatus,
  GuidedEnrollmentSample,
  TwoFramesCaptureResult,
} from "../faceEngine";
import { FaceOvalOverlay } from "../components/FaceOvalOverlay";
import type { OvalVisualTone } from "../components/FaceOvalOverlay";
import { PinInput } from "../components/PinInput";
import {
  terminalApi,
  TerminalAuthRevokedError,
  TerminalNetworkError,
} from "../terminalApi";
import {
  playTerminalBeep,
  requestCurrentGps,
  suggestClosestRouteId,
  TerminalWakeLockController,
  unlockTerminalAudio,
} from "../terminalHardware";
import type { GpsSample } from "../terminalHardware";
import {
  clearTerminalToken,
  countOfflineQueue,
  enqueueOfflineItem,
  getTerminalToken,
  listOfflineQueue,
  loadCachedTerminalContext,
  removeOfflineItems,
  saveCachedTerminalContext,
} from "../terminalStorage";
import type {
  OnibusSentido,
  OnibusTerminalABordoItem,
  OnibusTerminalCloseTripResponse,
  OnibusTerminalContext,
  OnibusTerminalSyncItem,
} from "../types";

type Props = {
  onNavigate: (path: string) => void;
};

type TerminalScreen =
  | "CARREGANDO"
  | "ERRO_CAMERA"
  | "SEM_VIAGEM"
  | "IDENTIFICANDO_MOTORISTA"
  | "MOTORISTA_PIN"
  | "CADASTRO_MOTORISTA_PIN"
  | "ESCOLHER_ROTA"
  | "AGUARDANDO_PASSAGEIRO"
  | "RESULTADO"
  | "MENU_MOTORISTA"
  | "RESUMO_ENCERRAMENTO"
  | "CADASTRAR_PASSAGEIRO_FORM"
  | "CADASTRAR_PASSAGEIRO_CAPTURA"
  | "CADASTRAR_PASSAGEIRO_SUCESSO";

type RegisterMode = "PASSAGEIRO" | "MOTORISTA";

type RegisteredPersonSummary = {
  mode: RegisterMode;
  nome_completo: string;
  matricula: string;
  quantidade_templates: number;
  eh_passageiro?: boolean;
  possui_pin?: boolean;
  offline?: boolean;
};

type DriverPurpose = "OPEN" | "CLOSE" | "REGISTER";

const TOTAL_REGISTER_POSES = GUIDED_ENROLLMENT_POSES.length;
const BOARDING_RESULT_WAIT_MS = 1800;
const BOARDING_FINAL_FAIL_WAIT_MS = 2800;
const SYNC_BATCH_SIZE = 10;
const MAX_SYNC_BATCH_JSON_CHARS = 480_000;

type DriverAuthState =
  | {
      mode: "ONLINE";
      token: string;
      nome: string;
      metodo: "FACIAL" | "PIN";
      imagensMotorista?: [string, string];
      pin?: string;
    }
  | {
      mode: "OFFLINE";
      nome: string;
      imagensMotorista?: [string, string];
      matricula?: string;
      pin?: string;
    };

type ResultBanner = {
  tone: "success" | "already" | "offline" | "error";
  title: string;
  subtitle: string;
};

function formatTimeHHMM(isoValue: string): string {
  const hasTz = /(?:Z|[+-]\d{2}:\d{2})$/i.test(isoValue);
  const date = new Date(hasTz ? isoValue : `${isoValue}Z`);
  if (Number.isNaN(date.getTime())) return "--:--";
  return new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" }).format(date);
}

function minutesRemainingUntil(isoValue: string): number {
  const hasTz = /(?:Z|[+-]\d{2}:\d{2})$/i.test(isoValue);
  const target = new Date(hasTz ? isoValue : `${isoValue}Z`).getTime();
  if (Number.isNaN(target)) return 90;
  return Math.max(0, Math.ceil((target - Date.now()) / 60_000));
}

export function OnibusTerminalPage({ onNavigate }: Props) {
  const [screen, setScreen] = useState<TerminalScreen>("CARREGANDO");
  const [context, setContext] = useState<OnibusTerminalContext | null>(() => loadCachedTerminalContext());
  const [isOnline, setIsOnline] = useState<boolean>(() => navigator.onLine);
  const [offlineCount, setOfflineCount] = useState<number>(0);
  const [syncing, setSyncing] = useState(false);
  const [syncWarning, setSyncWarning] = useState("");

  const [cameraError, setCameraError] = useState("");
  const [modelsLoadingMsg, setModelsLoadingMsg] = useState("");
  const [scanMessage, setScanMessage] = useState("Posicione o rosto dentro do oval");
  const [scanSecondsLeft, setScanSecondsLeft] = useState(8);
  const [scanHoldProgress, setScanHoldProgress] = useState(0);
  const [scanQualityStatus, setScanQualityStatus] = useState<FaceQualityStatus>("SEM_ROSTO");
  const [cameraFlashKey, setCameraFlashKey] = useState(0);

  const [driverPurpose, setDriverPurpose] = useState<DriverPurpose>("OPEN");
  const [driverAuth, setDriverAuth] = useState<DriverAuthState | null>(null);
  const [driverFailCount, setDriverFailCount] = useState(0);
  const [driverPin, setDriverPin] = useState("");
  const [flowError, setFlowError] = useState("");
  const [busy, setBusy] = useState(false);

  const [selectedRouteId, setSelectedRouteId] = useState<number | null>(null);
  const [selectedSentido, setSelectedSentido] = useState<OnibusSentido>("ENTRADA");

  const [consecutiveBoardFails, setConsecutiveBoardFails] = useState(0);
  const [resultBanner, setResultBanner] = useState<ResultBanner | null>(null);
  const [handsFreePaused, setHandsFreePaused] = useState(false);
  const [handsFreeSubmitting, setHandsFreeSubmitting] = useState(false);

  const [aBordoList, setABordoList] = useState<OnibusTerminalABordoItem[]>([]);
  const [loadingABordo, setLoadingABordo] = useState(false);
  const [closeSummary, setCloseSummary] = useState<OnibusTerminalCloseTripResponse | null>(null);
  const [minutesLeft, setMinutesLeft] = useState<number | null>(null);

  const [registerReturnScreen, setRegisterReturnScreen] = useState<"SEM_VIAGEM" | "MENU_MOTORISTA">("SEM_VIAGEM");
  const [registerMode, setRegisterMode] = useState<RegisterMode>("PASSAGEIRO");
  const [universalCadastroPin, setUniversalCadastroPin] = useState("");
  const [driverRegisterAuthToken, setDriverRegisterAuthToken] = useState("");
  const [driverRegisterOfflineMode, setDriverRegisterOfflineMode] = useState(false);
  const [driverPersonalPin, setDriverPersonalPin] = useState("");
  const [driverPersonalPinConfirm, setDriverPersonalPinConfirm] = useState("");
  const [driverPersonalPinVisible, setDriverPersonalPinVisible] = useState(false);
  const [driverAlsoPassenger, setDriverAlsoPassenger] = useState(false);
  const [registerName, setRegisterName] = useState("");
  const [registerLgpdAccepted, setRegisterLgpdAccepted] = useState(false);
  const [registerSamples, setRegisterSamples] = useState<GuidedEnrollmentSample[]>([]);
  const [registerDisplayedStatus, setRegisterDisplayedStatus] = useState<FaceQualityStatus>("SEM_ROSTO");
  const [registerDisplayedMessage, setRegisterDisplayedMessage] = useState("Encaixe o rosto dentro do oval.");
  const [registerHoldProgress, setRegisterHoldProgress] = useState(0);
  const [registerInCooldown, setRegisterInCooldown] = useState(false);
  const [registerCaptureKey, setRegisterCaptureKey] = useState(0);
  const [registeredPerson, setRegisteredPerson] = useState<RegisteredPersonSummary | null>(null);

  const resetRegistrationFormFields = () => {
    setRegisterName("");
    setDriverPersonalPin("");
    setDriverPersonalPinConfirm("");
    setDriverPersonalPinVisible(false);
    setDriverAlsoPassenger(false);
    setRegisterLgpdAccepted(false);
    setRegisterSamples([]);
    setRegisterDisplayedStatus("SEM_ROSTO");
    setRegisterDisplayedMessage("Encaixe o rosto dentro do oval.");
    setRegisterHoldProgress(0);
    setRegisterInCooldown(false);
    setRegisteredPerson(null);
    setFlowError("");
  };

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);
  const handsFreeAbortRef = useRef<AbortController | null>(null);
  const lastGpsRef = useRef<GpsSample | null>(null);
  const wakeLockRef = useRef<TerminalWakeLockController | null>(null);
  const resultTimerRef = useRef<number | null>(null);
  const syncingRef = useRef(false);
  const registerSamplesRef = useRef<GuidedEnrollmentSample[]>([]);
  const registerAutoSaveRef = useRef(false);
  const saveRegisteredPersonRef = useRef<
    ((samplesOverride?: GuidedEnrollmentSample[]) => Promise<void>) | null
  >(null);
  const autoExpiredTripRef = useRef<string | null>(null);
  const screenRef = useRef<TerminalScreen>("CARREGANDO");
  const consecutiveBoardFailsRef = useRef(0);
  const openTripIdRef = useRef<number>(0);

  registerSamplesRef.current = registerSamples;
  screenRef.current = screen;
  consecutiveBoardFailsRef.current = consecutiveBoardFails;
  openTripIdRef.current = context?.viagem_aberta?.id_viagem ?? 0;

  const ensureCameraWarm = useCallback(async (): Promise<HTMLVideoElement> => {
    const video = videoRef.current;
    if (!video) throw new Error("Elemento de vídeo indisponível.");
    const currentStream = streamRef.current;
    const hasLiveTrack = Boolean(currentStream?.getVideoTracks().some((t) => t.readyState === "live"));
    if (hasLiveTrack && currentStream) {
      if (video.srcObject === currentStream && video.videoWidth > 0 && !video.paused) {
        return video;
      }
      try {
        await attachStreamAndWaitReady(video, currentStream);
        return video;
      } catch {
        stopCameraStream(currentStream, video);
        streamRef.current = null;
      }
    }
    const stream = await startFrontCamera(video);
    streamRef.current = stream;
    return video;
  }, []);

  const refreshContext = useCallback(async () => {
    if (!getTerminalToken()) {
      onNavigate("/onibus/terminal/parear");
      return;
    }
    try {
      const ctx = await terminalApi.getContexto();
      setContext(ctx);
      saveCachedTerminalContext(ctx);
      setIsOnline(true);
      setScreen((prev) => {
        if (prev === "CARREGANDO") {
          return ctx.viagem_aberta ? "AGUARDANDO_PASSAGEIRO" : "SEM_VIAGEM";
        }
        if (
          !ctx.viagem_aberta &&
          (prev === "AGUARDANDO_PASSAGEIRO" || prev === "MENU_MOTORISTA" || prev === "RESULTADO")
        ) {
          return "SEM_VIAGEM";
        }
        return prev;
      });
      if (
        !ctx.viagem_aberta &&
        (screenRef.current === "AGUARDANDO_PASSAGEIRO" ||
          screenRef.current === "MENU_MOTORISTA" ||
          screenRef.current === "RESULTADO")
      ) {
        if (resultTimerRef.current !== null) {
          window.clearTimeout(resultTimerRef.current);
          resultTimerRef.current = null;
          setResultBanner(null);
        }
        stopCameraStream(streamRef.current, videoRef.current);
        streamRef.current = null;
      }
    } catch (err: unknown) {
      if (err instanceof TerminalAuthRevokedError) {
        clearTerminalToken();
        onNavigate("/onibus/terminal/parear");
        return;
      }
      if (err instanceof TerminalNetworkError) {
        setIsOnline(false);
        const cached = loadCachedTerminalContext();
        if (cached) {
          setContext(cached);
          setScreen((prev) =>
            prev === "CARREGANDO" ? (cached.viagem_aberta ? "AGUARDANDO_PASSAGEIRO" : "SEM_VIAGEM") : prev,
          );
          return;
        }
      }
      setFlowError(messageFromApiError(err));
      setScreen((prev) => (prev === "CARREGANDO" ? "SEM_VIAGEM" : prev));
    }
  }, [onNavigate]);

  const flushOfflineQueue = useCallback(async () => {
    if (syncingRef.current || !navigator.onLine || !getTerminalToken()) return;
    const queued = await listOfflineQueue();
    setOfflineCount(queued.length);
    if (queued.length === 0) return;

    syncingRef.current = true;
    setSyncing(true);
    const refusalMessages: string[] = [];
    try {
      // Envia em lotes FIFO limitados tanto em quantidade quanto em bytes (~480 KB),
      // mantendo margem segura mesmo atrás de proxies com teto padrão de 1 MB.
      let offset = 0;
      while (offset < queued.length) {
        const chunk: OnibusTerminalSyncItem[] = [];
        let approxBytes = 64;
        while (offset + chunk.length < queued.length && chunk.length < SYNC_BATCH_SIZE) {
          const nextItem = queued[offset + chunk.length];
          const itemLen = JSON.stringify(nextItem).length + 2;
          if (chunk.length > 0 && approxBytes + itemLen > MAX_SYNC_BATCH_JSON_CHARS) {
            break;
          }
          chunk.push(nextItem);
          approxBytes += itemLen;
        }
        offset += chunk.length;
        const response = await terminalApi.syncOffline(chunk);
        const acknowledgedKeys = response.itens.map((item) => item.chave_idempotencia);
        const remaining = await removeOfflineItems(acknowledgedKeys);
        setOfflineCount(remaining);
        for (const item of response.itens) {
          if (item.status === "RECUSADO") {
            const label =
              item.tipo === "CADASTRAR_MOTORISTA"
                ? "Cadastro motorista"
                : item.tipo === "CADASTRAR_PASSAGEIRO"
                  ? "Cadastro passageiro"
                  : item.tipo === "EMBARQUE"
                    ? "Embarque"
                    : item.tipo === "ABRIR_VIAGEM"
                      ? "Abertura de viagem"
                      : "Encerramento";
            refusalMessages.push(`${label}: ${item.mensagem || item.codigo_erro || "recusado"}`);
          }
        }
      }
      if (refusalMessages.length > 0) {
        setSyncWarning(
          `Sincronização concluída com ${refusalMessages.length} item(ns) recusado(s): ${refusalMessages.slice(0, 2).join(" · ")}`,
        );
      } else {
        setSyncWarning("");
      }
      setIsOnline(true);
      await refreshContext();
    } catch (err: unknown) {
      if (err instanceof TerminalAuthRevokedError) {
        clearTerminalToken();
        onNavigate("/onibus/terminal/parear");
      } else if (err instanceof TerminalNetworkError) {
        setIsOnline(false);
      }
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  }, [onNavigate, refreshContext]);

  // Bootstrap: WakeLock + modelos locais + contexto + fila IndexedDB + watchPosition
  useEffect(() => {
    if (!getTerminalToken()) {
      onNavigate("/onibus/terminal/parear");
      return;
    }

    const wakeLock = new TerminalWakeLockController();
    wakeLockRef.current = wakeLock;
    void wakeLock.start();

    void countOfflineQueue().then(setOfflineCount);
    void refreshContext();

    setModelsLoadingMsg("Preparando reconhecimento facial...");
    void ensureFaceModelsLoaded((stage) => setModelsLoadingMsg(stage))
      .then(() => setModelsLoadingMsg(""))
      .catch(() => setModelsLoadingMsg(""));

    let geoWatchId: number | null = null;
    if (navigator.geolocation) {
      geoWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          lastGpsRef.current = {
            lat: pos.coords.latitude.toFixed(6),
            lng: pos.coords.longitude.toFixed(6),
            precisao_m: Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy.toFixed(2) : null,
            capturedAtMs: Date.now(),
          };
        },
        () => undefined,
        { enableHighAccuracy: true, maximumAge: 30_000, timeout: 10_000 },
      );
    }

    const handleOnline = () => {
      setIsOnline(true);
      void flushOfflineQueue();
    };
    const handleOffline = () => setIsOnline(false);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    const syncInterval = window.setInterval(() => {
      if (navigator.onLine) {
        void flushOfflineQueue();
      }
    }, 30_000);

    return () => {
      wakeLock.stop();
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      window.clearInterval(syncInterval);
      if (geoWatchId !== null && navigator.geolocation) {
        navigator.geolocation.clearWatch(geoWatchId);
      }
      if (resultTimerRef.current !== null) window.clearTimeout(resultTimerRef.current);
      scanAbortRef.current?.abort();
      handsFreeAbortRef.current?.abort();
      stopCameraStream(streamRef.current, videoRef.current);
      streamRef.current = null;
    };
  }, [flushOfflineQueue, onNavigate, refreshContext]);

  // Captura guiada estilo Gov.br das 3 poses (frontal, esquerda, direita) no cadastro pelo terminal
  useEffect(() => {
    if (screen !== "CADASTRAR_PASSAGEIRO_CAPTURA" || busy || modelsLoadingMsg) {
      return;
    }
    if (registerSamplesRef.current.length >= TOTAL_REGISTER_POSES) {
      return;
    }
    const video = videoRef.current;
    if (!video) return;

    const controller = new AbortController();
    void runGuidedEnrollmentLoop(video, {
      poses: GUIDED_ENROLLMENT_POSES,
      initialCount: registerSamplesRef.current.length,
      holdMs: 500,
      cooldownMs: 850,
      hysteresisMs: 380,
      ovalCenterY: 0.44,
      signal: controller.signal,
      onFrameState: (state) => {
        if (controller.signal.aborted) return;
        setRegisterDisplayedStatus(state.displayedStatus);
        setRegisterDisplayedMessage(state.displayedMessage);
        setRegisterHoldProgress(state.holdProgress);
        setRegisterInCooldown(state.inCooldown);
      },
      onSampleCaptured: (sample) => {
        if (controller.signal.aborted) return;
        playTerminalBeep("success");
        setCameraFlashKey((prev) => prev + 1);
        setFlowError("");
        setRegisterSamples((prev) => (prev.length >= TOTAL_REGISTER_POSES ? prev : [...prev, sample]));
      },
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) {
        setFlowError(err instanceof Error ? err.message : "Não foi possível capturar a pose facial.");
      }
    });

    return () => {
      controller.abort();
      setRegisterHoldProgress(0);
      setRegisterInCooldown(false);
    };
  }, [screen, busy, modelsLoadingMsg, registerCaptureKey]);

  // Monitora os 75 min e encerra a viagem na interface ao bater o limite de 90 min
  useEffect(() => {
    const trip = context?.viagem_aberta;
    if (!trip) {
      setMinutesLeft(null);
      autoExpiredTripRef.current = null;
      return;
    }
    const updateClock = () => {
      const remaining = minutesRemainingUntil(trip.fecha_automatico_em);
      setMinutesLeft(remaining);
      if (remaining > 0 || autoExpiredTripRef.current === trip.codigo_viagem) {
        return;
      }
      autoExpiredTripRef.current = trip.codigo_viagem;

      if (navigator.onLine && trip.id_viagem > 0) {
        void refreshContext();
      } else {
        setContext((prev) => {
          if (!prev?.viagem_aberta || prev.viagem_aberta.codigo_viagem !== trip.codigo_viagem) {
            return prev;
          }
          const next = { ...prev, viagem_aberta: null };
          saveCachedTerminalContext(next);
          return next;
        });
      }

      if (
        screenRef.current === "AGUARDANDO_PASSAGEIRO" ||
        screenRef.current === "MENU_MOTORISTA" ||
        screenRef.current === "RESULTADO"
      ) {
        if (resultTimerRef.current !== null) {
          window.clearTimeout(resultTimerRef.current);
          resultTimerRef.current = null;
          setResultBanner(null);
        }
        stopCameraStream(streamRef.current, videoRef.current);
        streamRef.current = null;
        setFlowError("Viagem encerrada automaticamente após o limite de 90 minutos.");
        setScreen("SEM_VIAGEM");
      }
    };
    updateClock();
    const timer = window.setInterval(updateClock, 20_000);
    return () => window.clearInterval(timer);
  }, [context?.viagem_aberta, refreshContext]);

  const showResultAndReturn = useCallback(
    (banner: ResultBanner, returnScreen: TerminalScreen, durationMs = BOARDING_RESULT_WAIT_MS) => {
      if (resultTimerRef.current !== null) window.clearTimeout(resultTimerRef.current);
      setResultBanner(banner);
      setScreen("RESULTADO");
      resultTimerRef.current = window.setTimeout(() => {
        resultTimerRef.current = null;
        setResultBanner(null);
        if (returnScreen === "AGUARDANDO_PASSAGEIRO") {
          setScanQualityStatus("SEM_ROSTO");
          setScanMessage("Olhe para a câmera para embarcar");
          setScanHoldProgress(0);
        }
        setScreen(returnScreen);
      }, durationMs);
    },
    [],
  );

  const getFreshBoardingGps = useCallback((): GpsSample | null => {
    const sample = lastGpsRef.current;
    if (!sample) return null;
    // Regra 5.10: usa a última posição somente se tiver até 2 minutos
    if (Date.now() - sample.capturedAtMs > 120_000) return null;
    return sample;
  }, []);

  const proceedAfterDriverAuth = async (auth: DriverAuthState, purpose: DriverPurpose) => {
    setDriverAuth(auth);
    setDriverFailCount(0);
    setFlowError("");

    if (purpose === "OPEN") {
      const routes = context?.rotas_ativas ?? [];
      const suggestedId = suggestClosestRouteId(routes);
      const suggestedRoute = routes.find((r) => r.id_rota === suggestedId) ?? routes[0] ?? null;
      setSelectedRouteId(suggestedRoute?.id_rota ?? null);
      setSelectedSentido(suggestedRoute?.sentido_padrao ?? "ENTRADA");
      setScreen("ESCOLHER_ROTA");
      return;
    }

    if (purpose === "REGISTER") {
      setRegisterMode("PASSAGEIRO");
      setDriverRegisterAuthToken("");
      setDriverRegisterOfflineMode(false);
      resetRegistrationFormFields();
      setScreen("CADASTRAR_PASSAGEIRO_FORM");
      return;
    }

    // Encerrar viagem imediatamente após confirmação do motorista
    setBusy(true);
    try {
      const gps = getFreshBoardingGps();
      if (auth.mode === "ONLINE") {
        const summary = await terminalApi.closeTrip({
          token_motorista: auth.token,
          lat: gps?.lat ?? null,
          lng: gps?.lng ?? null,
        });
        setCloseSummary(summary);
        setContext((prev) => {
          if (!prev) return prev;
          const next = { ...prev, viagem_aberta: null };
          saveCachedTerminalContext(next);
          return next;
        });
        stopCameraStream(streamRef.current, videoRef.current);
        streamRef.current = null;
        playTerminalBeep("success");
        setScreen("RESUMO_ENCERRAMENTO");
        return;
      }

      // Encerramento offline
      const item: OnibusTerminalSyncItem = {
        tipo: "ENCERRAR_VIAGEM",
        chave_idempotencia: generateUuid(),
        capturado_em: new Date().toISOString(),
        imagens_base64: auth.imagensMotorista ?? null,
        versao_modelo: auth.imagensMotorista ? FACE_MODEL_VERSION : null,
        matricula_motorista: auth.matricula ?? null,
        pin_motorista: auth.pin ?? null,
        lat: gps?.lat ?? null,
        lng: gps?.lng ?? null,
      };
      const queued = await enqueueOfflineItem(item);
      setOfflineCount(queued);
      setContext((prev) => {
        if (!prev) return prev;
        const next = { ...prev, viagem_aberta: null };
        saveCachedTerminalContext(next);
        return next;
      });
      stopCameraStream(streamRef.current, videoRef.current);
      streamRef.current = null;
      playTerminalBeep("already");
      showResultAndReturn(
        {
          tone: "offline",
          title: "Viagem encerrada offline",
          subtitle: "Sincronização pendente ao restabelecer a internet.",
        },
        "SEM_VIAGEM",
        2500,
      );
    } catch (err: unknown) {
      if (err instanceof TerminalAuthRevokedError) {
        clearTerminalToken();
        onNavigate("/onibus/terminal/parear");
        return;
      }
      setFlowError(messageFromApiError(err));
      setScreen(purpose === "CLOSE" ? "MENU_MOTORISTA" : "SEM_VIAGEM");
    } finally {
      setBusy(false);
    }
  };

  const startDriverFaceScan = async (
    purpose: DriverPurpose,
    fallbackReturn?: "SEM_VIAGEM" | "MENU_MOTORISTA",
  ) => {
    const returnOnAbort =
      fallbackReturn ?? (purpose === "OPEN" ? "SEM_VIAGEM" : purpose === "CLOSE" ? "MENU_MOTORISTA" : registerReturnScreen);
    unlockTerminalAudio();
    setDriverPurpose(purpose);
    setFlowError("");
    setScanSecondsLeft(8);
    setScanHoldProgress(0);
    setScanQualityStatus("SEM_ROSTO");
    setScanMessage("Motorista: olhe para a câmera...");
    setScreen("IDENTIFICANDO_MOTORISTA");

    const controller = new AbortController();
    scanAbortRef.current = controller;

    try {
      const video = await ensureCameraWarm();
      const captured = await captureTwoConsecutiveFrames(video, {
        timeoutMs: 8000,
        initialDelayMs: 900,
        ovalCenterY: 0.48,
        signal: controller.signal,
        onProgress: ({ message, status, holdProgress, secondsLeft }) => {
          setScanMessage(message);
          setScanQualityStatus(status);
          setScanHoldProgress(holdProgress);
          setScanSecondsLeft(secondsLeft);
        },
      });
      setCameraFlashKey((prev) => prev + 1);

      if (!navigator.onLine) {
        setIsOnline(false);
        await proceedAfterDriverAuth(
          {
            mode: "OFFLINE",
            nome: "Motorista (pendente de confirmação)",
            imagensMotorista: captured.imagensBase64,
          },
          purpose,
        );
        return;
      }

      setScanMessage("Validando motorista...");
      try {
        const res = await terminalApi.identifyDriverFacial(captured.imagensBase64, FACE_MODEL_VERSION);
        if (res.reconhecido && res.token_motorista && res.nome_completo) {
          playTerminalBeep("success");
          await proceedAfterDriverAuth(
            {
              mode: "ONLINE",
              token: res.token_motorista,
              nome: res.nome_completo,
              metodo: "FACIAL",
              imagensMotorista: captured.imagensBase64,
            },
            purpose,
          );
          return;
        }
        playTerminalBeep("error");
        const nextFails = driverFailCount + 1;
        setDriverFailCount(nextFails);
        if (nextFails >= 3) {
          setFlowError("Rosto não reconhecido em 3 tentativas. Informe seu PIN de motorista.");
          setDriverPin("");
          setScreen("MOTORISTA_PIN");
        } else {
          setFlowError(`Motorista não reconhecido (tentativa ${nextFails}/3). Tente novamente ou use o PIN.`);
          setScreen(returnOnAbort);
        }
      } catch (err: unknown) {
        if (err instanceof TerminalNetworkError) {
          setIsOnline(false);
          await proceedAfterDriverAuth(
            {
              mode: "OFFLINE",
              nome: "Motorista (pendente de confirmação)",
              imagensMotorista: captured.imagensBase64,
            },
            purpose,
          );
          return;
        }
        throw err;
      }
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (err instanceof TerminalAuthRevokedError) {
        clearTerminalToken();
        onNavigate("/onibus/terminal/parear");
        return;
      }
      playTerminalBeep("error");
      const msg = err instanceof Error ? err.message : "Erro ao identificar motorista.";
      if (msg.toLowerCase().includes("câmera")) {
        setCameraError(msg);
        setScreen("ERRO_CAMERA");
      } else {
        setFlowError(msg);
        setScreen(returnOnAbort);
      }
    } finally {
      scanAbortRef.current = null;
    }
  };

  const startDriverRegisterFlow = (fromScreen: "SEM_VIAGEM" | "MENU_MOTORISTA") => {
    unlockTerminalAudio();
    setRegisterMode("PASSAGEIRO");
    setDriverRegisterAuthToken("");
    setDriverRegisterOfflineMode(false);
    setRegisterReturnScreen(fromScreen);
    setFlowError("");
    void startDriverFaceScan("REGISTER", fromScreen);
  };

  const startDriverRegistrationFlow = () => {
    unlockTerminalAudio();
    setRegisterMode("MOTORISTA");
    setRegisterReturnScreen("SEM_VIAGEM");
    setUniversalCadastroPin("");
    setDriverRegisterAuthToken("");
    setDriverRegisterOfflineMode(false);
    resetRegistrationFormFields();
    setScreen("CADASTRO_MOTORISTA_PIN");
  };

  const submitUniversalCadastroPin = async (event: FormEvent) => {
    event.preventDefault();
    unlockTerminalAudio();
    setFlowError("");
    const cleanedPin = universalCadastroPin.trim();
    if (!/^[0-9]{6,8}$/.test(cleanedPin)) {
      setFlowError("Informe o PIN universal numérico de 6 a 8 dígitos.");
      return;
    }
    if (!navigator.onLine) {
      setIsOnline(false);
      setDriverRegisterAuthToken("");
      setDriverRegisterOfflineMode(true);
      setRegisterMode("MOTORISTA");
      resetRegistrationFormFields();
      playTerminalBeep("already");
      setScreen("CADASTRAR_PASSAGEIRO_FORM");
      return;
    }
    setBusy(true);
    try {
      const auth = await terminalApi.authorizeUniversalDriverRegister(cleanedPin);
      playTerminalBeep("success");
      setDriverRegisterAuthToken(auth.token_autorizacao);
      setDriverRegisterOfflineMode(false);
      setRegisterMode("MOTORISTA");
      resetRegistrationFormFields();
      setScreen("CADASTRAR_PASSAGEIRO_FORM");
    } catch (err: unknown) {
      if (err instanceof TerminalAuthRevokedError) {
        clearTerminalToken();
        onNavigate("/onibus/terminal/parear");
        return;
      }
      if (err instanceof TerminalNetworkError) {
        setIsOnline(false);
        setDriverRegisterAuthToken("");
        setDriverRegisterOfflineMode(true);
        setRegisterMode("MOTORISTA");
        resetRegistrationFormFields();
        playTerminalBeep("already");
        setScreen("CADASTRAR_PASSAGEIRO_FORM");
        return;
      }
      playTerminalBeep("error");
      setFlowError(messageFromApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAdvanceRegisterToCapture = async (event: FormEvent) => {
    event.preventDefault();
    unlockTerminalAudio();
    setFlowError("");
    const cleanedName = registerName.trim();
    if (cleanedName.length < 2) {
      setFlowError(
        registerMode === "MOTORISTA"
          ? "Informe o nome completo do motorista."
          : "Informe o nome completo do passageiro.",
      );
      return;
    }
    if (registerMode === "MOTORISTA") {
      const personalPin = driverPersonalPin.trim();
      const personalConfirm = driverPersonalPinConfirm.trim();
      if (personalPin || personalConfirm) {
        if (!/^[0-9]{6,8}$/.test(personalPin)) {
          setFlowError("O PIN pessoal do motorista deve conter de 6 a 8 dígitos numéricos.");
          return;
        }
        if (personalPin !== personalConfirm) {
          setFlowError("A confirmação do PIN pessoal não confere.");
          return;
        }
      }
    }
    if (!registerLgpdAccepted) {
      setFlowError("Confirme a ciência do termo LGPD antes de capturar o rosto.");
      return;
    }
    try {
      await ensureCameraWarm();
      registerAutoSaveRef.current = false;
      setRegisterSamples([]);
      setRegisterDisplayedStatus("SEM_ROSTO");
      setRegisterDisplayedMessage("Encaixe o rosto dentro do oval.");
      setRegisterHoldProgress(0);
      setRegisterInCooldown(false);
      setRegisterCaptureKey((prev) => prev + 1);
      setScreen("CADASTRAR_PASSAGEIRO_CAPTURA");
    } catch (err: unknown) {
      setCameraError(err instanceof Error ? err.message : "Erro ao abrir a câmera frontal.");
      setScreen("ERRO_CAMERA");
    }
  };

  const handleRestartRegisterCapture = () => {
    registerAutoSaveRef.current = false;
    setRegisterSamples([]);
    setRegisterDisplayedStatus("SEM_ROSTO");
    setRegisterDisplayedMessage("Encaixe o rosto dentro do oval.");
    setRegisterHoldProgress(0);
    setRegisterInCooldown(false);
    setFlowError("");
    setRegisterCaptureKey((prev) => prev + 1);
  };

  const handleSaveRegisteredPerson = async (samplesOverride?: GuidedEnrollmentSample[]) => {
    const samplesToSave = samplesOverride ?? registerSamples;
    if (samplesToSave.length < TOTAL_REGISTER_POSES) {
      setFlowError(`Aguarde concluir as ${TOTAL_REGISTER_POSES} poses guiadas antes de salvar.`);
      return;
    }
    if (registerMode === "PASSAGEIRO" && !driverAuth) {
      setFlowError("Identifique o motorista novamente para salvar o passageiro.");
      setScreen(registerReturnScreen);
      return;
    }
    if (registerMode === "MOTORISTA" && !driverRegisterAuthToken && !universalCadastroPin.trim()) {
      setFlowError("Informe o PIN universal novamente para autorizar o cadastro do motorista.");
      setScreen("CADASTRO_MOTORISTA_PIN");
      return;
    }

    const imagensBase64 = samplesToSave.map((s) => s.imageBase64);
    const qualidade = samplesToSave.map((s) => s.score);
    const cleanedName = registerName.trim();
    const personalPin = driverPersonalPin.trim() || null;

    const enqueueOfflineRegistration = async () => {
      setIsOnline(false);
      const key = generateUuid();
      const capturedIso = new Date().toISOString();
      if (registerMode === "MOTORISTA") {
        const pinUniversal = universalCadastroPin.trim();
        if (!pinUniversal) {
          throw new Error("Sem internet e sem PIN universal em memória. Informe o PIN novamente.");
        }
        const queued = await enqueueOfflineItem({
          tipo: "CADASTRAR_MOTORISTA",
          chave_idempotencia: key,
          capturado_em: capturedIso,
          nome_completo: cleanedName,
          imagens_base64: imagensBase64,
          qualidade,
          versao_modelo: FACE_MODEL_VERSION,
          pin_universal_cadastro: pinUniversal,
          pin_novo_motorista: personalPin,
          eh_passageiro: driverAlsoPassenger,
          termo_lgpd_versao: "v1.0",
        });
        setOfflineCount(queued);
        setRegisteredPerson({
          mode: "MOTORISTA",
          nome_completo: cleanedName,
          matricula: "Pendente (offline)",
          quantidade_templates: imagensBase64.length,
          eh_passageiro: driverAlsoPassenger,
          possui_pin: Boolean(personalPin),
          offline: true,
        });
      } else {
        if (!driverAuth) {
          throw new Error("Autorização do motorista ausente para salvar passageiro offline.");
        }
        if (!driverAuth.imagensMotorista && !driverAuth.pin) {
          throw new Error(
            "A conexão caiu após autenticar o motorista. Identifique o motorista novamente no modo offline.",
          );
        }
        const queued = await enqueueOfflineItem({
          tipo: "CADASTRAR_PASSAGEIRO",
          chave_idempotencia: key,
          capturado_em: capturedIso,
          nome_completo: cleanedName,
          imagens_base64: imagensBase64,
          imagens_motorista_base64: driverAuth.imagensMotorista ?? null,
          pin_motorista: driverAuth.pin ?? null,
          qualidade,
          versao_modelo: FACE_MODEL_VERSION,
          termo_lgpd_versao: "v1.0",
        });
        setOfflineCount(queued);
        setRegisteredPerson({
          mode: "PASSAGEIRO",
          nome_completo: cleanedName,
          matricula: "Pendente (offline)",
          quantidade_templates: imagensBase64.length,
          offline: true,
        });
      }
      playTerminalBeep("already");
      if (!context?.viagem_aberta) {
        stopCameraStream(streamRef.current, videoRef.current);
        streamRef.current = null;
      }
      setScreen("CADASTRAR_PASSAGEIRO_SUCESSO");
    };

    setBusy(true);
    setFlowError("");
    try {
      const shouldQueueOffline =
        !navigator.onLine ||
        (registerMode === "MOTORISTA" && (driverRegisterOfflineMode || !driverRegisterAuthToken)) ||
        (registerMode === "PASSAGEIRO" && driverAuth?.mode !== "ONLINE");

      if (shouldQueueOffline) {
        await enqueueOfflineRegistration();
        return;
      }

      if (registerMode === "MOTORISTA") {
        const created = await terminalApi.registerDriver({
          token_autorizacao: driverRegisterAuthToken,
          nome_completo: cleanedName,
          pin: personalPin,
          eh_passageiro: driverAlsoPassenger,
          imagens_base64: imagensBase64,
          qualidade,
          versao_modelo: FACE_MODEL_VERSION,
          termo_lgpd_versao: "v1.0",
        });
        setRegisteredPerson({
          mode: "MOTORISTA",
          nome_completo: created.nome_completo,
          matricula: created.matricula,
          quantidade_templates: created.quantidade_templates,
          eh_passageiro: created.eh_passageiro,
          possui_pin: created.possui_pin,
          offline: false,
        });
      } else {
        if (!driverAuth || driverAuth.mode !== "ONLINE") return;
        const created = await terminalApi.registerPassenger({
          token_motorista: driverAuth.token,
          nome_completo: cleanedName,
          imagens_base64: imagensBase64,
          qualidade,
          versao_modelo: FACE_MODEL_VERSION,
          termo_lgpd_versao: "v1.0",
        });
        setRegisteredPerson({
          mode: "PASSAGEIRO",
          nome_completo: created.nome_completo,
          matricula: created.matricula,
          quantidade_templates: created.quantidade_templates,
          offline: false,
        });
      }
      playTerminalBeep("success");
      if (!context?.viagem_aberta) {
        stopCameraStream(streamRef.current, videoRef.current);
        streamRef.current = null;
      }
      setScreen("CADASTRAR_PASSAGEIRO_SUCESSO");
    } catch (err: unknown) {
      if (err instanceof TerminalAuthRevokedError) {
        clearTerminalToken();
        onNavigate("/onibus/terminal/parear");
        return;
      }
      if (err instanceof TerminalNetworkError) {
        try {
          await enqueueOfflineRegistration();
          return;
        } catch (queueErr: unknown) {
          playTerminalBeep("error");
          setFlowError(messageFromApiError(queueErr));
          return;
        }
      }
      if (err instanceof ApiError && err.status === 401) {
        playTerminalBeep("error");
        if (!context?.viagem_aberta) {
          stopCameraStream(streamRef.current, videoRef.current);
          streamRef.current = null;
        }
        if (registerMode === "MOTORISTA") {
          setDriverRegisterAuthToken("");
          setFlowError("A autorização do PIN universal expirou. Informe o PIN universal novamente.");
          setScreen("CADASTRO_MOTORISTA_PIN");
        } else {
          setFlowError("A confirmação do motorista expirou. Identifique-se novamente para cadastrar.");
          setScreen(registerReturnScreen);
        }
        return;
      }
      playTerminalBeep("error");
      setFlowError(messageFromApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const submitDriverPin = async (event: FormEvent) => {
    event.preventDefault();
    unlockTerminalAudio();
    setFlowError("");
    const pin = driverPin.trim();
    if (!/^[0-9]{6,8}$/.test(pin)) {
      setFlowError("Informe o PIN numérico de 6 a 8 dígitos.");
      return;
    }

    if (!navigator.onLine) {
      setIsOnline(false);
      await proceedAfterDriverAuth(
        { mode: "OFFLINE", nome: "Motorista (offline)", pin },
        driverPurpose,
      );
      return;
    }

    setBusy(true);
    try {
      const res = await terminalApi.identifyDriverPin(pin);
      if (res.reconhecido && res.token_motorista && res.nome_completo) {
        playTerminalBeep("success");
        await proceedAfterDriverAuth(
          { mode: "ONLINE", token: res.token_motorista, nome: res.nome_completo, metodo: "PIN", pin },
          driverPurpose,
        );
      }
    } catch (err: unknown) {
      if (err instanceof TerminalNetworkError) {
        setIsOnline(false);
        await proceedAfterDriverAuth(
          { mode: "OFFLINE", nome: "Motorista (offline)", pin },
          driverPurpose,
        );
        return;
      }
      if (err instanceof TerminalAuthRevokedError) {
        clearTerminalToken();
        onNavigate("/onibus/terminal/parear");
        return;
      }
      playTerminalBeep("error");
      setFlowError(messageFromApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmOpenTrip = async () => {
    if (!driverAuth || selectedRouteId === null) {
      setFlowError("Selecione uma rota para iniciar a viagem.");
      return;
    }
    setFlowError("");
    setBusy(true);
    try {
      // Regra 5.10: GPS obrigatório para abrir viagem
      let gps: GpsSample;
      try {
        gps = await requestCurrentGps(8000);
        lastGpsRef.current = gps;
      } catch (gpsErr: unknown) {
        const recent = getFreshBoardingGps();
        if (!recent) {
          throw gpsErr;
        }
        gps = recent;
      }

      const key = generateUuid();
      if (driverAuth.mode === "ONLINE" && navigator.onLine) {
        try {
          const trip = await terminalApi.openTrip({
            token_motorista: driverAuth.token,
            id_rota: selectedRouteId,
            sentido: selectedSentido,
            lat: gps.lat,
            lng: gps.lng,
            precisao_m: gps.precisao_m,
            chave_idempotencia: key,
          });
          setContext((prev) => {
            if (!prev) return prev;
            const next = { ...prev, viagem_aberta: trip };
            saveCachedTerminalContext(next);
            return next;
          });
          setConsecutiveBoardFails(0);
          setHandsFreePaused(false);
          playTerminalBeep("success");
          setScreen("AGUARDANDO_PASSAGEIRO");
          return;
        } catch (err: unknown) {
          if (!(err instanceof TerminalNetworkError)) throw err;
          setIsOnline(false);
        }
      }

      // Abertura offline (Regra 5.9)
      if (!driverAuth.imagensMotorista && !driverAuth.pin) {
        throw new Error(
          "A conexão caiu após identificar o motorista. Volte e inicie novamente no modo offline (rosto ou PIN).",
        );
      }
      const routeObj = context?.rotas_ativas.find((r) => r.id_rota === selectedRouteId);
      const nowIso = new Date().toISOString();
      const queued = await enqueueOfflineItem({
        tipo: "ABRIR_VIAGEM",
        chave_idempotencia: key,
        capturado_em: nowIso,
        imagens_base64: driverAuth.imagensMotorista ?? null,
        versao_modelo: driverAuth.imagensMotorista ? FACE_MODEL_VERSION : null,
        matricula_motorista: driverAuth.mode === "OFFLINE" ? (driverAuth.matricula ?? null) : null,
        pin_motorista: driverAuth.pin ?? null,
        id_rota: selectedRouteId,
        sentido: selectedSentido,
        lat: gps.lat,
        lng: gps.lng,
        precisao_m: gps.precisao_m,
      });
      setOfflineCount(queued);
      setContext((prev) => {
        if (!prev) return prev;
        const offlineTrip = {
          id_viagem: -1,
          codigo_viagem: key,
          id_rota: selectedRouteId,
          nome_rota: routeObj?.nome ?? "Rota selecionada",
          sentido: selectedSentido,
          id_pessoa_motorista: -1,
          nome_motorista: driverAuth.nome,
          abertura_por: driverAuth.imagensMotorista ? "FACIAL" : "PIN",
          iniciada_em: nowIso,
          fecha_automatico_em: new Date(Date.now() + 90 * 60_000).toISOString(),
          a_bordo_count: 0,
          pendentes_count: 0,
        };
        const next = { ...prev, viagem_aberta: offlineTrip };
        saveCachedTerminalContext(next);
        return next;
      });
      setConsecutiveBoardFails(0);
      setHandsFreePaused(false);
      playTerminalBeep("already");
      setScreen("AGUARDANDO_PASSAGEIRO");
    } catch (err: unknown) {
      if (err instanceof TerminalAuthRevokedError) {
        clearTerminalToken();
        onNavigate("/onibus/terminal/parear");
        return;
      }
      playTerminalBeep("error");
      setFlowError(messageFromApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const submitPassengerBoardingFrames = useCallback(
    async (captured: TwoFramesCaptureResult) => {
      setHandsFreeSubmitting(true);
      setCameraFlashKey((prev) => prev + 1);
      setScanMessage("Confirmando embarque...");

      const attemptNumber = consecutiveBoardFailsRef.current + 1;
      const isFinalAttempt = attemptNumber >= 3;
      const gps = getFreshBoardingGps();
      const key = generateUuid();
      const capturedIso = new Date().toISOString();

      const enqueueOfflineBoarding = async () => {
        setIsOnline(false);
        const queued = await enqueueOfflineItem({
          tipo: "EMBARQUE",
          chave_idempotencia: key,
          capturado_em: capturedIso,
          imagens_base64: captured.imagensBase64,
          versao_modelo: FACE_MODEL_VERSION,
          lat: gps?.lat ?? null,
          lng: gps?.lng ?? null,
          precisao_m: gps?.precisao_m ?? null,
          duracao_ms: captured.duracaoMs,
        });
        setOfflineCount(queued);
        setConsecutiveBoardFails(0);
        setContext((prev) => {
          if (!prev?.viagem_aberta) return prev;
          return {
            ...prev,
            viagem_aberta: {
              ...prev.viagem_aberta,
              a_bordo_count: prev.viagem_aberta.a_bordo_count + 1,
            },
          };
        });
        playTerminalBeep("already");
        showResultAndReturn(
          {
            tone: "offline",
            title: "Registrado (sem internet)",
            subtitle: "Confirmação pendente — será sincronizado automaticamente.",
          },
          "AGUARDANDO_PASSAGEIRO",
          BOARDING_RESULT_WAIT_MS,
        );
      };

      try {
        if (!navigator.onLine || openTripIdRef.current < 0) {
          await enqueueOfflineBoarding();
          return;
        }

        // O backend reaproveita automaticamente imagens_base64[0] como evidência criptografada
        const res = await terminalApi.board({
          imagens_base64: captured.imagensBase64,
          versao_modelo: FACE_MODEL_VERSION,
          lat: gps?.lat ?? null,
          lng: gps?.lng ?? null,
          precisao_m: gps?.precisao_m ?? null,
          capturado_em: capturedIso,
          duracao_ms: captured.duracaoMs,
          chave_idempotencia: key,
          gerar_pendencia: isFinalAttempt,
        });

        setConsecutiveBoardFails(0);
        setContext((prev) => {
          if (!prev?.viagem_aberta) return prev;
          const next = {
            ...prev,
            viagem_aberta: { ...prev.viagem_aberta, a_bordo_count: res.a_bordo_count },
          };
          saveCachedTerminalContext(next);
          return next;
        });

        if (res.status === "JA_REGISTRADO") {
          playTerminalBeep("already");
          showResultAndReturn(
            {
              tone: "already",
              title: res.nome_completo,
              subtitle: `Você já registrou às ${formatTimeHHMM(res.embarque_em)}.`,
            },
            "AGUARDANDO_PASSAGEIRO",
            BOARDING_RESULT_WAIT_MS,
          );
        } else {
          playTerminalBeep("success");
          showResultAndReturn(
            {
              tone: "success",
              title: res.nome_completo,
              subtitle: `Embarque registrado às ${formatTimeHHMM(res.embarque_em)}.`,
            },
            "AGUARDANDO_PASSAGEIRO",
            BOARDING_RESULT_WAIT_MS,
          );
        }
      } catch (err: unknown) {
        if (err instanceof TerminalNetworkError) {
          await enqueueOfflineBoarding();
          return;
        }
        if (err instanceof TerminalAuthRevokedError) {
          clearTerminalToken();
          onNavigate("/onibus/terminal/parear");
          return;
        }
        if (err instanceof ApiError && err.status === 409) {
          playTerminalBeep("error");
          await refreshContext();
          setFlowError(err.message);
          setScreen("SEM_VIAGEM");
          return;
        }
        if (err instanceof ApiError && err.status === 422) {
          playTerminalBeep("error");
          if (isFinalAttempt) {
            setConsecutiveBoardFails(0);
            showResultAndReturn(
              {
                tone: "error",
                title: "Não foi possível reconhecer",
                subtitle: "Pode embarcar: a supervisão fará o seu registro.",
              },
              "AGUARDANDO_PASSAGEIRO",
              BOARDING_FINAL_FAIL_WAIT_MS,
            );
          } else {
            setConsecutiveBoardFails(attemptNumber);
            showResultAndReturn(
              {
                tone: "error",
                title: "Não reconhecido",
                subtitle: `Tente novamente (tentativa ${attemptNumber} de 3).`,
              },
              "AGUARDANDO_PASSAGEIRO",
              BOARDING_RESULT_WAIT_MS,
            );
          }
          return;
        }
        playTerminalBeep("error");
        showResultAndReturn(
          {
            tone: "error",
            title: "Leitura interrompida",
            subtitle: messageFromApiError(err),
          },
          "AGUARDANDO_PASSAGEIRO",
          BOARDING_RESULT_WAIT_MS,
        );
      } finally {
        setHandsFreeSubmitting(false);
        setScanHoldProgress(0);
      }
    },
    [getFreshBoardingGps, onNavigate, refreshContext, showResultAndReturn],
  );

  const openTripCode = context?.viagem_aberta?.codigo_viagem ?? null;

  // Câmera contínua hands-free enquanto a viagem estiver aberta
  useEffect(() => {
    if (
      screen !== "AGUARDANDO_PASSAGEIRO" ||
      !openTripCode ||
      handsFreePaused ||
      Boolean(modelsLoadingMsg) ||
      handsFreeSubmitting
    ) {
      return;
    }

    const controller = new AbortController();
    handsFreeAbortRef.current = controller;
    let cancelled = false;

    const run = async () => {
      try {
        const video = await ensureCameraWarm();
        if (cancelled || controller.signal.aborted) return;

        const captured = await runHandsFreeBoardingLoop(video, {
          ovalCenterY: 0.47,
          signal: controller.signal,
          onState: (state) => {
            if (cancelled || controller.signal.aborted) return;
            setScanQualityStatus(state.status);
            setScanMessage(state.message);
            setScanHoldProgress(state.holdProgress);
          },
        });

        if (!captured || cancelled || controller.signal.aborted) return;
        await submitPassengerBoardingFrames(captured);
      } catch (err: unknown) {
        if (cancelled || (err instanceof DOMException && err.name === "AbortError")) return;
        playTerminalBeep("error");
        const msg = err instanceof Error ? err.message : "Erro ao acessar a câmera frontal.";
        if (msg.toLowerCase().includes("câmera") || msg.toLowerCase().includes("camera")) {
          setCameraError(msg);
          setScreen("ERRO_CAMERA");
        } else {
          showResultAndReturn(
            {
              tone: "error",
              title: "Leitura interrompida",
              subtitle: msg,
            },
            "AGUARDANDO_PASSAGEIRO",
            2200,
          );
        }
      } finally {
        if (handsFreeAbortRef.current === controller) {
          handsFreeAbortRef.current = null;
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
      controller.abort();
      if (handsFreeAbortRef.current === controller) {
        handsFreeAbortRef.current = null;
      }
    };
  }, [
    screen,
    openTripCode,
    handsFreePaused,
    modelsLoadingMsg,
    handsFreeSubmitting,
    ensureCameraWarm,
    submitPassengerBoardingFrames,
    showResultAndReturn,
  ]);

  const handlePauseHandsFree = () => {
    unlockTerminalAudio();
    if (resultTimerRef.current !== null) {
      window.clearTimeout(resultTimerRef.current);
      resultTimerRef.current = null;
      setResultBanner(null);
    }
    handsFreeAbortRef.current?.abort();
    handsFreeAbortRef.current = null;
    stopCameraStream(streamRef.current, videoRef.current);
    streamRef.current = null;
    setScanHoldProgress(0);
    setHandsFreePaused(true);
  };

  const handleResumeHandsFree = () => {
    unlockTerminalAudio();
    setScanQualityStatus("SEM_ROSTO");
    setScanMessage("Olhe para a câmera para embarcar");
    setScanHoldProgress(0);
    setHandsFreePaused(false);
  };

  const openDriverMenu = async () => {
    unlockTerminalAudio();
    if (resultTimerRef.current !== null) {
      window.clearTimeout(resultTimerRef.current);
      resultTimerRef.current = null;
      setResultBanner(null);
    }
    handsFreeAbortRef.current?.abort();
    handsFreeAbortRef.current = null;
    setFlowError("");
    setScreen("MENU_MOTORISTA");
    if (!navigator.onLine || (context?.viagem_aberta?.id_viagem ?? 0) < 0) {
      setABordoList([]);
      return;
    }
    setLoadingABordo(true);
    try {
      setABordoList(await terminalApi.listABordo());
    } catch {
      setABordoList([]);
    } finally {
      setLoadingABordo(false);
    }
  };

  const cancelActiveScan = () => {
    scanAbortRef.current?.abort();
    scanAbortRef.current = null;
    if (driverPurpose === "CLOSE") {
      setScreen("MENU_MOTORISTA");
    } else if (driverPurpose === "REGISTER") {
      setScreen(registerReturnScreen);
    } else {
      setScreen("SEM_VIAGEM");
    }
  };

  const openTrip = context?.viagem_aberta ?? null;
  const isHandsFreeActive =
    screen === "AGUARDANDO_PASSAGEIRO" && Boolean(openTrip) && !handsFreePaused;
  const showCameraOverlay =
    isHandsFreeActive ||
    screen === "IDENTIFICANDO_MOTORISTA" ||
    screen === "CADASTRAR_PASSAGEIRO_CAPTURA";
  const showAutoCloseWarning =
    Boolean(openTrip) && minutesLeft !== null && minutesLeft <= 15 && minutesLeft > 0;

  const isRegisterCapture = screen === "CADASTRAR_PASSAGEIRO_CAPTURA";
  const registerDone = registerSamples.length >= TOTAL_REGISTER_POSES;
  const activeRegisterPose = GUIDED_ENROLLMENT_POSES[registerSamples.length] ?? null;

  saveRegisteredPersonRef.current = handleSaveRegisteredPerson;

  // Salva automaticamente assim que as 3 poses guiadas forem capturadas sem exigir novo clique
  useEffect(() => {
    if (!isRegisterCapture || !registerDone || busy || registerAutoSaveRef.current) {
      return;
    }
    registerAutoSaveRef.current = true;
    void saveRegisteredPersonRef.current?.(registerSamples);
  }, [isRegisterCapture, registerDone, busy, registerSamples]);

  const registerFaceOk =
    !registerDone && !modelsLoadingMsg && (registerDisplayedStatus === "OK" || registerInCooldown);
  const registerFaceWarn =
    !registerDone &&
    !modelsLoadingMsg &&
    !registerInCooldown &&
    registerDisplayedStatus !== "OK" &&
    registerDisplayedStatus !== "SEM_ROSTO";

  const registerPosePrompt =
    activeRegisterPose?.shortLabel ?? `${TOTAL_REGISTER_POSES}/${TOTAL_REGISTER_POSES} · Salvando`;

  const registerStatusMessage = flowError
    ? flowError
    : modelsLoadingMsg
      ? modelsLoadingMsg
      : busy
        ? registerMode === "MOTORISTA"
          ? "Salvando motorista..."
          : "Salvando passageiro..."
        : registerDone
          ? `${TOTAL_REGISTER_POSES} poses concluídas! Finalizando cadastro...`
          : registerDisplayedMessage;

  const activeOvalTone: OvalVisualTone = isRegisterCapture
    ? flowError
      ? "error"
      : registerFaceOk || registerDone
        ? "ok"
        : registerFaceWarn
          ? "warn"
          : "neutral"
    : scanQualityStatus === "OK"
      ? "ok"
      : scanQualityStatus === "SEM_ROSTO"
        ? "neutral"
        : "warn";

  const activeOvalProgress = isRegisterCapture
    ? registerDone
      ? 1
      : registerHoldProgress
    : scanHoldProgress;

  const activeOvalDirection = isRegisterCapture
    ? registerInCooldown || registerDone
      ? "FRONT"
      : (activeRegisterPose?.direction ?? "FRONT")
    : "FRONT";

  return (
    <div className={cx(styles, commonStyles, "kiosk-root")}>
      <header className={cx(styles, commonStyles, "kiosk-header")}>
        <div className={cx(styles, commonStyles, "kiosk-bus-info")}>
          <strong>{context?.nome_veiculo ?? context?.apelido ?? "Terminal do Ônibus"}</strong>
          <span>
            {openTrip
              ? `${openTrip.nome_rota ?? "Rota ativa"} · ${openTrip.sentido === "ENTRADA" ? "Entrada" : "Saída"}`
              : context?.apelido ?? "Aguardando viagem"}
          </span>
        </div>
        <div className={cx(styles, commonStyles, "kiosk-header-actions")}>
          {openTrip &&
            (screen === "AGUARDANDO_PASSAGEIRO" ? (
              <button
                type="button"
                className={cx(styles, commonStyles, "kiosk-pill kiosk-pill-btn")}
                title="Ver lista de passageiros a bordo"
                onClick={() => void openDriverMenu()}
              >
                {openTrip.a_bordo_count} a bordo ▾
              </button>
            ) : (
              <span className={cx(styles, commonStyles, "kiosk-pill")}>
                {openTrip.a_bordo_count} a bordo
              </span>
            ))}
          {openTrip && screen === "AGUARDANDO_PASSAGEIRO" && (
            <button
              type="button"
              className={cx(styles, commonStyles, "kiosk-menu-btn")}
              onClick={() => void openDriverMenu()}
            >
              Motorista
            </button>
          )}
        </div>
      </header>

      {(!isOnline || offlineCount > 0) && (
        <div className={cx(styles, commonStyles, "kiosk-banner kiosk-banner-offline")} role="status">
          <span>
            {!isOnline
              ? `Sem internet · ${offlineCount} registro(s) pendente(s)`
              : `${offlineCount} registro(s) pendente(s) para sincronizar`}
          </span>
          {isOnline && offlineCount > 0 && (
            <button type="button" disabled={syncing} onClick={() => void flushOfflineQueue()}>
              {syncing ? "Sincronizando..." : "Sincronizar"}
            </button>
          )}
        </div>
      )}

      {syncWarning && (
        <div className={cx(styles, commonStyles, "kiosk-banner kiosk-banner-warn")} role="alert">
          <span>{syncWarning}</span>
          <button type="button" onClick={() => setSyncWarning("")}>
            Entendi
          </button>
        </div>
      )}

      {showAutoCloseWarning && (
        <div className={cx(styles, commonStyles, "kiosk-banner kiosk-banner-warn")} role="status">
          <span>
            Aviso: a viagem será encerrada automaticamente em {minutesLeft} min (limite de 90 min).
          </span>
        </div>
      )}

      <div className={cx(styles, commonStyles, "kiosk-stage")}>
        {/* Vídeo mantido montado para preservar o stream ativo sem reabrir permissão */}
        <div
          className={cx(
            styles,
            commonStyles,
            `persistent-video-layer${showCameraOverlay ? " persistent-video-visible" : ""}`,
          )}
          onClick={() => {
            if (isHandsFreeActive) unlockTerminalAudio();
          }}
        >
          <video ref={videoRef} className={cx(styles, commonStyles, "persistent-video")} autoPlay muted playsInline />
          {showCameraOverlay && (
            <>
              <FaceOvalOverlay
                tone={activeOvalTone}
                progress={activeOvalProgress}
                direction={activeOvalDirection}
                flashKey={cameraFlashKey}
                size={isRegisterCapture ? "compact" : "large"}
              />
              <div className={cx(styles, commonStyles, "camera-hud")}>
                <div className={cx(styles, commonStyles, "camera-hud-top")}>
                  <span className={cx(styles, commonStyles, "camera-badge")}>
                    {isRegisterCapture
                      ? registerDone
                        ? busy
                          ? `${TOTAL_REGISTER_POSES}/${TOTAL_REGISTER_POSES} · Salvando cadastro...`
                          : `${TOTAL_REGISTER_POSES}/${TOTAL_REGISTER_POSES} poses capturadas`
                        : `Pose ${registerSamples.length + 1}/${TOTAL_REGISTER_POSES} · ${registerPosePrompt}`
                      : isHandsFreeActive && openTrip
                        ? handsFreeSubmitting
                          ? "Confirmando embarque..."
                          : consecutiveBoardFails > 0
                            ? `Tentativa ${consecutiveBoardFails + 1}/3 · ${openTrip.nome_rota ?? "Embarque"}`
                            : `Embarque automático · ${openTrip.nome_rota ?? "Viagem ativa"}`
                        : screen === "IDENTIFICANDO_MOTORISTA"
                          ? driverPurpose === "CLOSE"
                            ? "Encerrar viagem · Motorista"
                            : driverPurpose === "REGISTER"
                              ? "Cadastrar passageiro · Motorista"
                              : "Iniciar viagem · Motorista"
                          : "Reconhecimento facial"}
                  </span>
                  {isHandsFreeActive && openTrip ? (
                    <button
                      type="button"
                      className={cx(styles, commonStyles, "camera-aboard-btn")}
                      disabled={handsFreeSubmitting}
                      title="Ver lista de passageiros a bordo"
                      onClick={() => void openDriverMenu()}
                    >
                      <strong>{openTrip.a_bordo_count}</strong>
                      <span>a bordo ▾</span>
                    </button>
                  ) : (
                    <span className={cx(styles, commonStyles, "camera-countdown")}>
                      {isRegisterCapture ? `${registerSamples.length}/${TOTAL_REGISTER_POSES}` : `${scanSecondsLeft}s`}
                    </span>
                  )}
                </div>

                <div className={cx(styles, commonStyles, "camera-hud-bottom")}>
                  <div
                    className={cx(
                      styles,
                      commonStyles,
                      `camera-instruction${
                        isRegisterCapture
                          ? flowError
                            ? " camera-instruction-error"
                            : registerFaceOk || registerDone
                              ? " camera-instruction-ok"
                              : registerFaceWarn
                                ? " camera-instruction-warn"
                                : ""
                          : scanQualityStatus === "OK"
                            ? " camera-instruction-ok"
                            : scanQualityStatus !== "SEM_ROSTO"
                              ? " camera-instruction-warn"
                              : ""
                      }`,
                    )}
                  >
                    {isRegisterCapture ? registerStatusMessage : modelsLoadingMsg || scanMessage}
                  </div>
                  {isRegisterCapture && (
                    <div
                      className={cx(styles, commonStyles, "camera-progress-dots")}
                      aria-label={`${registerSamples.length} de ${TOTAL_REGISTER_POSES} poses capturadas`}
                    >
                      {GUIDED_ENROLLMENT_POSES.map((poseSpec, idx) => (
                        <span
                          key={poseSpec.id}
                          className={cx(
                            styles,
                            commonStyles,
                            `camera-progress-dot${
                              idx < registerSamples.length
                                ? " camera-progress-dot-done"
                                : idx === registerSamples.length && registerFaceOk
                                  ? " camera-progress-dot-active"
                                  : ""
                            }`,
                          )}
                        />
                      ))}
                    </div>
                  )}
                  <div className={cx(styles, commonStyles, "camera-cancel-row")}>
                    {isRegisterCapture ? (
                      <>
                        {registerDone && !busy && Boolean(flowError) && (
                          <button
                            type="button"
                            className={cx(styles, commonStyles, "camera-success-btn")}
                            disabled={busy}
                            onClick={() => {
                              registerAutoSaveRef.current = true;
                              void handleSaveRegisteredPerson();
                            }}
                          >
                            Tentar salvar ({registerSamples.length})
                          </button>
                        )}
                        {registerSamples.length > 0 && (
                          <button
                            type="button"
                            className={cx(styles, commonStyles, "camera-secondary-btn")}
                            disabled={busy}
                            onClick={handleRestartRegisterCapture}
                          >
                            Refazer
                          </button>
                        )}
                        <button
                          type="button"
                          className={cx(styles, commonStyles, "camera-secondary-btn")}
                          disabled={busy}
                          onClick={() => {
                            setFlowError("");
                            setScreen("CADASTRAR_PASSAGEIRO_FORM");
                          }}
                        >
                          Voltar
                        </button>
                      </>
                    ) : isHandsFreeActive ? (
                      <>
                        <button
                          type="button"
                          className={cx(styles, commonStyles, "camera-secondary-btn")}
                          disabled={handsFreeSubmitting}
                          onClick={handlePauseHandsFree}
                        >
                          Pausar câmera
                        </button>
                      </>
                    ) : (
                      <>
                        {screen === "IDENTIFICANDO_MOTORISTA" && (
                          <button
                            type="button"
                            className={cx(styles, commonStyles, "camera-secondary-btn")}
                            onClick={() => {
                              scanAbortRef.current?.abort();
                              setFlowError("");
                              setDriverPin("");
                              setScreen("MOTORISTA_PIN");
                            }}
                          >
                            Usar PIN do motorista
                          </button>
                        )}
                        <button
                          type="button"
                          className={cx(styles, commonStyles, "camera-secondary-btn")}
                          onClick={cancelActiveScan}
                        >
                          Cancelar
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        {screen === "CARREGANDO" && (
          <div className={cx(styles, commonStyles, "flow-panel")}>
            <div className={cx(styles, commonStyles, "flow-card")}>
              <h2>Preparando terminal...</h2>
              <p>{modelsLoadingMsg || "Conectando ao servidor e carregando configurações do ônibus."}</p>
            </div>
          </div>
        )}

        {screen === "ERRO_CAMERA" && (
          <div className={cx(styles, commonStyles, "flow-panel")}>
            <div className={cx(styles, commonStyles, "flow-card")}>
              <h2>Câmera indisponível</h2>
              <p>{cameraError || "Não foi possível abrir a câmera frontal deste celular."}</p>
              <div className={cx(styles, commonStyles, "kiosk-actions-row")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-primary")}
                  onClick={() => {
                    setCameraError("");
                    setScreen(openTrip ? "AGUARDANDO_PASSAGEIRO" : "SEM_VIAGEM");
                  }}
                >
                  Tentar novamente
                </button>
              </div>
            </div>
          </div>
        )}

        {screen === "SEM_VIAGEM" && (
          <div className={cx(styles, commonStyles, "tap-screen")}>
            {flowError && <div className={cx(styles, commonStyles, "notice notice-error")}>{flowError}</div>}
            {!context?.id_veiculo ? (
              <div className={cx(styles, commonStyles, "flow-card")}>
                <h2>Aparelho reserva sem ônibus vinculado</h2>
                <p>
                  Este terminal ({context?.apelido}) ainda não está vinculado a um ônibus. Peça ao RH para associá-lo em <strong>Cadastros → Terminais</strong>.
                </p>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-primary")}
                  onClick={() => void refreshContext()}
                >
                  Verificar novamente
                </button>
              </div>
            ) : (
              <>
                <div className={cx(styles, commonStyles, "trip-status-card")}>
                  <div className={cx(styles, commonStyles, "trip-status-copy")}>
                    <strong>Nenhuma viagem aberta</strong>
                    <span>
                      {modelsLoadingMsg || "Identifique o motorista para iniciar o embarque."}
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  className={cx(styles, commonStyles, "giant-tap-button")}
                  onClick={() => void startDriverFaceScan("OPEN")}
                >
                  <span className={cx(styles, commonStyles, "giant-tap-icon")} aria-hidden="true">
                    <svg viewBox="0 0 24 24">
                      <circle cx="12" cy="8.5" r="3.5" />
                      <path d="M5 19a7 7 0 0 1 14 0" />
                    </svg>
                  </span>
                  <strong>Motorista: toque para iniciar a viagem</strong>
                  <span>Reconhecimento facial do motorista</span>
                </button>

                <div className={cx(styles, commonStyles, "kiosk-btn-stack")}>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "kiosk-btn-secondary")}
                    style={{ flex: "0 0 auto" }}
                    onClick={() => {
                      unlockTerminalAudio();
                      setDriverPurpose("OPEN");
                      setFlowError("");
                      setDriverPin("");
                      setScreen("MOTORISTA_PIN");
                    }}
                  >
                    Entrar com PIN do motorista
                  </button>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "kiosk-btn-secondary")}
                    style={{ flex: "0 0 auto" }}
                    onClick={() => startDriverRegisterFlow("SEM_VIAGEM")}
                  >
                    Cadastrar novo passageiro (motorista)
                  </button>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "kiosk-btn-secondary")}
                    style={{ flex: "0 0 auto" }}
                    onClick={startDriverRegistrationFlow}
                  >
                    Cadastrar motorista
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {screen === "MOTORISTA_PIN" && (
          <div className={cx(styles, commonStyles, "flow-panel")}>
            <form className={cx(styles, commonStyles, "flow-card")} onSubmit={(event) => void submitDriverPin(event)}>
              <h2>
                {driverPurpose === "CLOSE"
                  ? "Confirmar encerramento (PIN)"
                  : driverPurpose === "REGISTER"
                    ? "Autorizar cadastro de passageiro (PIN)"
                    : "Identificação do motorista (PIN)"}
              </h2>
              <p>Informe o PIN numérico de 6 a 8 dígitos cadastrado pelo RH.</p>
              {flowError && <div className={cx(styles, commonStyles, "notice notice-error")}>{flowError}</div>}

              <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontWeight: 700, fontSize: "13px" }}>
                PIN numérico
                <PinInput
                  inputClassName={cx(styles, commonStyles, "kiosk-input")}
                  autoFocus
                  required
                  minLength={6}
                  maxLength={8}
                  value={driverPin}
                  onChange={setDriverPin}
                  placeholder="6 a 8 dígitos"
                />
              </label>

              <div className={cx(styles, commonStyles, "kiosk-actions-row")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-secondary")}
                  onClick={() =>
                    setScreen(
                      driverPurpose === "CLOSE"
                        ? "MENU_MOTORISTA"
                        : driverPurpose === "REGISTER"
                          ? registerReturnScreen
                          : "SEM_VIAGEM",
                    )
                  }
                >
                  Voltar
                </button>
                <button
                  type="submit"
                  className={cx(styles, commonStyles, "kiosk-btn-primary")}
                  disabled={busy}
                >
                  {busy ? "Validando..." : "Confirmar PIN"}
                </button>
              </div>
            </form>
          </div>
        )}

        {screen === "CADASTRO_MOTORISTA_PIN" && (
          <div className={cx(styles, commonStyles, "flow-panel")}>
            <form
              className={cx(styles, commonStyles, "flow-card")}
              onSubmit={(event) => void submitUniversalCadastroPin(event)}
            >
              <h2>Autorizar cadastro de motorista</h2>
              <p>Informe o PIN universal definido pelo RH para liberar o cadastro de um novo motorista.</p>
              {flowError && <div className={cx(styles, commonStyles, "notice notice-error")}>{flowError}</div>}

              <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontWeight: 700, fontSize: "13px" }}>
                PIN universal de cadastro
                <PinInput
                  inputClassName={cx(styles, commonStyles, "kiosk-input")}
                  autoFocus
                  required
                  minLength={6}
                  maxLength={8}
                  value={universalCadastroPin}
                  onChange={setUniversalCadastroPin}
                  placeholder="6 a 8 dígitos"
                />
              </label>

              <div className={cx(styles, commonStyles, "kiosk-actions-row")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-secondary")}
                  onClick={() => {
                    setFlowError("");
                    setUniversalCadastroPin("");
                    setScreen("SEM_VIAGEM");
                  }}
                >
                  Voltar
                </button>
                <button
                  type="submit"
                  className={cx(styles, commonStyles, "kiosk-btn-primary")}
                  disabled={busy}
                >
                  {busy ? "Validando..." : "Autorizar cadastro"}
                </button>
              </div>
            </form>
          </div>
        )}

        {screen === "ESCOLHER_ROTA" && (
          <div className={cx(styles, commonStyles, "flow-panel")}>
            <div className={cx(styles, commonStyles, "flow-card")}>
              <div>
                <h2>Escolher rota da viagem</h2>
                <p>
                  Motorista: <strong>{driverAuth?.nome}</strong> · A rota mais próxima do horário atual vem pré-selecionada.
                </p>
              </div>

              {flowError && <div className={cx(styles, commonStyles, "notice notice-error")}>{flowError}</div>}

              <div className={cx(styles, commonStyles, "route-list")}>
                {(context?.rotas_ativas ?? []).map((rota) => (
                  <button
                    key={rota.id_rota}
                    type="button"
                    className={cx(
                      styles,
                      commonStyles,
                      `route-option${selectedRouteId === rota.id_rota ? " route-option-selected" : ""}`,
                    )}
                    onClick={() => {
                      setSelectedRouteId(rota.id_rota);
                      setSelectedSentido(rota.sentido_padrao);
                    }}
                  >
                    <div>
                      <strong>{rota.nome}</strong>
                      <small>
                        {rota.horario_previsto ? `Horário ${rota.horario_previsto} · ` : ""}
                        {rota.pontos ?? "Rota padrão"}
                      </small>
                    </div>
                    <strong>{rota.sentido_padrao === "ENTRADA" ? "Entrada" : "Saída"}</strong>
                  </button>
                ))}
              </div>

              <div className={cx(styles, commonStyles, "direction-row")}>
                <button
                  type="button"
                  className={cx(
                    styles,
                    commonStyles,
                    `direction-btn${selectedSentido === "ENTRADA" ? " direction-btn-active" : ""}`,
                  )}
                  onClick={() => setSelectedSentido("ENTRADA")}
                >
                  Entrada (ida)
                </button>
                <button
                  type="button"
                  className={cx(
                    styles,
                    commonStyles,
                    `direction-btn${selectedSentido === "SAIDA" ? " direction-btn-active" : ""}`,
                  )}
                  onClick={() => setSelectedSentido("SAIDA")}
                >
                  Saída (volta)
                </button>
              </div>

              <div className={cx(styles, commonStyles, "kiosk-actions-row")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-secondary")}
                  disabled={busy}
                  onClick={() => setScreen("SEM_VIAGEM")}
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-primary")}
                  disabled={busy || selectedRouteId === null}
                  onClick={() => void handleConfirmOpenTrip()}
                >
                  {busy ? "Obtendo GPS e abrindo..." : "Iniciar viagem"}
                </button>
              </div>
            </div>
          </div>
        )}

        {screen === "AGUARDANDO_PASSAGEIRO" && openTrip && handsFreePaused && (
          <div className={cx(styles, commonStyles, "tap-screen")}>
            <div className={cx(styles, commonStyles, "trip-status-card")}>
              <div className={cx(styles, commonStyles, "trip-status-copy")}>
                <strong>{openTrip.nome_rota ?? "Viagem em andamento"}</strong>
                <span>
                  Motorista: {openTrip.nome_motorista} · Câmera pausada (economizando bateria)
                </span>
              </div>
              <div className={cx(styles, commonStyles, "aboard-counter")}>
                <strong>{openTrip.a_bordo_count}</strong>
                <span>A bordo</span>
              </div>
            </div>

            <button
              type="button"
              className={cx(styles, commonStyles, "giant-tap-button")}
              disabled={Boolean(modelsLoadingMsg)}
              onClick={handleResumeHandsFree}
            >
              <span className={cx(styles, commonStyles, "giant-tap-icon")} aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  <path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M4 16v2a2 2 0 0 0 2 2h2M16 20h2a2 2 0 0 0 2-2v-2" />
                  <circle cx="12" cy="10" r="3" />
                  <path d="M8.5 16.5c.9-1.5 2.1-2.2 3.5-2.2s2.6.7 3.5 2.2" />
                </svg>
              </span>
              <strong>Retomar câmera automática</strong>
              <span>
                {modelsLoadingMsg || "Abre a câmera contínua para registrar passageiros sem tocar na tela"}
              </span>
            </button>
          </div>
        )}

        {screen === "RESULTADO" && resultBanner && (
          <div
            className={cx(
              styles,
              commonStyles,
              `result-screen result-${resultBanner.tone}`,
            )}
            role="status"
          >
            <div className={cx(styles, commonStyles, "result-mark")}>
              {resultBanner.tone === "success"
                ? "✓"
                : resultBanner.tone === "error"
                  ? "!"
                  : "•"}
            </div>
            <h2>{resultBanner.title}</h2>
            <p>{resultBanner.subtitle}</p>
            <span className={cx(styles, commonStyles, "result-auto-hint")}>
              {resultBanner.tone === "error" && resultBanner.title !== "Não foi possível reconhecer"
                ? "Retomando leitura automaticamente..."
                : "Liberando próximo passageiro automaticamente..."}
            </span>
          </div>
        )}

        {screen === "MENU_MOTORISTA" && openTrip && (
          <div className={cx(styles, commonStyles, "flow-panel")}>
            <div className={cx(styles, commonStyles, "flow-card")}>
              <div className={cx(styles, commonStyles, "aboard-header-row")}>
                <div>
                  <h2>A bordo agora · {openTrip.a_bordo_count}</h2>
                  <p>
                    {openTrip.nome_rota ?? "Viagem atual"} · iniciada às {formatTimeHHMM(openTrip.iniciada_em)}
                  </p>
                </div>
                {isOnline && (openTrip.id_viagem ?? 0) > 0 && (
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "aboard-refresh-btn")}
                    disabled={loadingABordo}
                    onClick={() => void openDriverMenu()}
                  >
                    {loadingABordo ? "Atualizando..." : "Atualizar"}
                  </button>
                )}
              </div>

              {flowError && <div className={cx(styles, commonStyles, "notice notice-error")}>{flowError}</div>}

              {loadingABordo ? (
                <p>Carregando lista de passageiros...</p>
              ) : aBordoList.length === 0 ? (
                <p>
                  {isOnline
                    ? "Nenhum embarque registrado até o momento."
                    : "Lista completa indisponível no modo offline."}
                </p>
              ) : (
                <ul className={cx(styles, commonStyles, "aboard-list")}>
                  {aBordoList.map((item) => (
                    <li key={item.codigo_embarque} className={cx(styles, commonStyles, "aboard-item")}>
                      <div>
                        <strong>{item.nome_completo}</strong>
                        <small>
                          {item.setor_trabalho ? `${item.setor_trabalho} · ` : ""}
                          {item.matricula} · {formatTimeHHMM(item.embarque_em)}
                        </small>
                      </div>
                      <span>
                        {item.origem === "MANUAL_SUPERVISAO"
                          ? "Manual"
                          : item.registrado_offline
                            ? "Offline"
                            : "Facial"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              <div className={cx(styles, commonStyles, "kiosk-actions-row")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-secondary")}
                  onClick={() => {
                    setScreen("AGUARDANDO_PASSAGEIRO");
                  }}
                >
                  Voltar aos embarques
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-danger")}
                  onClick={() => void startDriverFaceScan("CLOSE")}
                >
                  Encerrar viagem (facial)
                </button>
              </div>

              <div className={cx(styles, commonStyles, "kiosk-btn-stack")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-secondary")}
                  style={{ flex: "0 0 auto" }}
                  onClick={() => startDriverRegisterFlow("MENU_MOTORISTA")}
                >
                  Cadastrar novo passageiro
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-secondary")}
                  style={{ flex: "0 0 auto" }}
                  onClick={() => {
                    unlockTerminalAudio();
                    setDriverPurpose("CLOSE");
                    setFlowError("");
                    setDriverPin("");
                    setScreen("MOTORISTA_PIN");
                  }}
                >
                  Encerrar com PIN do motorista
                </button>
              </div>
            </div>
          </div>
        )}

        {screen === "RESUMO_ENCERRAMENTO" && closeSummary && (
          <div className={cx(styles, commonStyles, "flow-panel")}>
            <div className={cx(styles, commonStyles, "flow-card")}>
              <div>
                <h2>Viagem encerrada</h2>
                <p>Todos os passageiros a bordo receberam a saída automática.</p>
              </div>

              <div className={cx(styles, commonStyles, "summary-grid")}>
                <div className={cx(styles, commonStyles, "summary-tile")}>
                  <span>Duração</span>
                  <strong>{closeSummary.duracao_minutos} min</strong>
                </div>
                <div className={cx(styles, commonStyles, "summary-tile")}>
                  <span>Passageiros</span>
                  <strong>{closeSummary.total_passageiros}</strong>
                </div>
                <div className={cx(styles, commonStyles, "summary-tile")}>
                  <span>Pendências supervisão</span>
                  <strong>{closeSummary.pendentes_count}</strong>
                </div>
                <div className={cx(styles, commonStyles, "summary-tile")}>
                  <span>KM da rota</span>
                  <strong>{closeSummary.distancia_km ? `${closeSummary.distancia_km} km` : "—"}</strong>
                </div>
              </div>

              <button
                type="button"
                className={cx(styles, commonStyles, "kiosk-btn-primary")}
                onClick={() => {
                  setCloseSummary(null);
                  void refreshContext();
                  setScreen("SEM_VIAGEM");
                }}
              >
                Concluir
              </button>
            </div>
          </div>
        )}

        {screen === "CADASTRAR_PASSAGEIRO_FORM" && (
          <div className={cx(styles, commonStyles, "flow-panel")}>
            <form
              className={cx(styles, commonStyles, "flow-card")}
              onSubmit={(event) => void handleAdvanceRegisterToCapture(event)}
            >
              <div>
                <h2>
                  {registerMode === "MOTORISTA" ? "Cadastrar novo motorista" : "Cadastrar novo passageiro"}
                </h2>
                <p>
                  {registerMode === "MOTORISTA" ? (
                    <>
                      {driverRegisterOfflineMode
                        ? "Modo offline · O PIN universal será validado pelo servidor assim que a conexão voltar. Informe o nome completo, um PIN pessoal opcional e capture as 3 poses faciais."
                        : "Autorizado pelo PIN universal · Informe o nome completo, um PIN pessoal opcional e capture as 3 poses faciais (matrícula automática)."}
                    </>
                  ) : (
                    <>
                      Motorista: <strong>{driverAuth?.nome ?? "Autorizado"}</strong>
                      {driverAuth?.mode === "OFFLINE"
                        ? " · Modo offline (será sincronizado automaticamente quando voltar o sinal)."
                        : " · Informe o nome completo e capture as 3 poses faciais (matrícula automática)."}
                    </>
                  )}
                </p>
              </div>

              {flowError && <div className={cx(styles, commonStyles, "notice notice-error")}>{flowError}</div>}

              <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontWeight: 700, fontSize: "13px" }}>
                {registerMode === "MOTORISTA" ? "Nome completo do motorista *" : "Nome completo do passageiro *"}
                <input
                  className={cx(styles, commonStyles, "kiosk-input")}
                  type="text"
                  autoCapitalize="words"
                  required
                  minLength={2}
                  maxLength={160}
                  value={registerName}
                  onChange={(event) => setRegisterName(event.target.value)}
                  placeholder={registerMode === "MOTORISTA" ? "Ex.: João da Silva" : "Ex.: Maria Souza"}
                />
              </label>

              {registerMode === "MOTORISTA" && (
                <>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "10px" }}>
                    <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontWeight: 700, fontSize: "13px" }}>
                      PIN pessoal de acesso (opcional)
                      <PinInput
                        inputClassName={cx(styles, commonStyles, "kiosk-input")}
                        autoComplete="new-password"
                        maxLength={8}
                        visible={driverPersonalPinVisible}
                        onToggleVisible={() => setDriverPersonalPinVisible((prev) => !prev)}
                        value={driverPersonalPin}
                        onChange={setDriverPersonalPin}
                        placeholder="6 a 8 dígitos"
                      />
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontWeight: 700, fontSize: "13px" }}>
                      Confirmar PIN pessoal
                      <PinInput
                        inputClassName={cx(styles, commonStyles, "kiosk-input")}
                        autoComplete="new-password"
                        maxLength={8}
                        visible={driverPersonalPinVisible}
                        onToggleVisible={() => setDriverPersonalPinVisible((prev) => !prev)}
                        value={driverPersonalPinConfirm}
                        onChange={setDriverPersonalPinConfirm}
                        placeholder="Repita se informado"
                      />
                    </label>
                  </div>

                  <label className={cx(styles, commonStyles, "kiosk-checkbox")}>
                    <input
                      type="checkbox"
                      checked={driverAlsoPassenger}
                      onChange={(event) => setDriverAlsoPassenger(event.target.checked)}
                    />
                    <span>Também embarca como passageiro em outras viagens</span>
                  </label>
                </>
              )}

              <label className={cx(styles, commonStyles, "kiosk-checkbox")}>
                <input
                  type="checkbox"
                  checked={registerLgpdAccepted}
                  onChange={(event) => setRegisterLgpdAccepted(event.target.checked)}
                />
                <span>
                  {registerMode === "MOTORISTA"
                    ? "O motorista está ciente do termo LGPD (v1.0): nenhuma foto do cadastro é guardada, apenas os vetores matemáticos criptografados."
                    : "O passageiro está ciente do termo LGPD (v1.0): nenhuma foto do cadastro é guardada, apenas os vetores matemáticos criptografados."}
                </span>
              </label>

              <div className={cx(styles, commonStyles, "kiosk-actions-row")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-secondary")}
                  onClick={() => {
                    setFlowError("");
                    setUniversalCadastroPin("");
                    setDriverRegisterAuthToken("");
                    setDriverRegisterOfflineMode(false);
                    if (!openTrip) {
                      stopCameraStream(streamRef.current, videoRef.current);
                      streamRef.current = null;
                    }
                    setScreen(
                      registerMode === "MOTORISTA"
                        ? "SEM_VIAGEM"
                        : openTrip
                          ? "AGUARDANDO_PASSAGEIRO"
                          : "SEM_VIAGEM",
                    );
                  }}
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className={cx(styles, commonStyles, "kiosk-btn-primary")}
                >
                  Avançar para biometria
                </button>
              </div>
            </form>
          </div>
        )}

        {screen === "CADASTRAR_PASSAGEIRO_SUCESSO" && registeredPerson && (
          <div className={cx(styles, commonStyles, "flow-panel")}>
            <div className={cx(styles, commonStyles, "flow-card register-success-card")}>
              <div
                className={cx(
                  styles,
                  commonStyles,
                  `register-success-badge${registeredPerson.offline ? " register-success-badge-offline" : ""}`,
                )}
                aria-hidden="true"
              >
                {registeredPerson.offline ? "•" : "✓"}
              </div>
              <div>
                <h2>
                  {registeredPerson.offline
                    ? registeredPerson.mode === "MOTORISTA"
                      ? "Motorista salvo offline!"
                      : "Passageiro salvo offline!"
                    : registeredPerson.mode === "MOTORISTA"
                      ? "Motorista cadastrado!"
                      : "Passageiro cadastrado!"}
                </h2>
                <p>
                  {registeredPerson.offline ? (
                    <>
                      <strong>{registeredPerson.nome_completo}</strong> foi gravado na fila offline deste aparelho e será sincronizado automaticamente assim que o sinal voltar.
                    </>
                  ) : registeredPerson.mode === "MOTORISTA" ? (
                    <>
                      <strong>{registeredPerson.nome_completo}</strong> já pode iniciar viagens por reconhecimento facial
                      {registeredPerson.possui_pin ? " ou PIN pessoal." : "."}
                    </>
                  ) : (
                    <>
                      <strong>{registeredPerson.nome_completo}</strong> já está pronto para embarcar por reconhecimento facial.
                    </>
                  )}
                </p>
                <div className={cx(styles, commonStyles, "register-success-meta")}>
                  <span>
                    {registeredPerson.offline
                      ? "Sincronização pendente"
                      : `Matrícula ${registeredPerson.matricula}`}
                  </span>
                  <span>·</span>
                  <span>{registeredPerson.quantidade_templates} poses</span>
                  {registeredPerson.mode === "MOTORISTA" && (
                    <>
                      <span>·</span>
                      <span>{registeredPerson.possui_pin ? "PIN pessoal ativo" : "Somente biometria facial"}</span>
                      {registeredPerson.eh_passageiro && (
                        <>
                          <span>·</span>
                          <span>Também passageiro</span>
                        </>
                      )}
                    </>
                  )}
                </div>
              </div>

              <div className={cx(styles, commonStyles, "kiosk-btn-stack")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-primary")}
                  onClick={() => {
                    resetRegistrationFormFields();
                    setScreen("CADASTRAR_PASSAGEIRO_FORM");
                  }}
                >
                  {registeredPerson.mode === "MOTORISTA"
                    ? "Cadastrar outro motorista"
                    : "Cadastrar outro passageiro"}
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "kiosk-btn-secondary")}
                  style={{ flex: "0 0 auto" }}
                  onClick={() => {
                    setRegisteredPerson(null);
                    setUniversalCadastroPin("");
                    setDriverRegisterAuthToken("");
                    setDriverRegisterOfflineMode(false);
                    setFlowError("");
                    setScreen(
                      registeredPerson.mode === "MOTORISTA"
                        ? "SEM_VIAGEM"
                        : openTrip
                          ? "AGUARDANDO_PASSAGEIRO"
                          : "SEM_VIAGEM",
                    );
                  }}
                >
                  {registeredPerson.mode === "MOTORISTA"
                    ? "Voltar ao início"
                    : openTrip
                      ? "Voltar aos embarques"
                      : "Voltar ao início"}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
