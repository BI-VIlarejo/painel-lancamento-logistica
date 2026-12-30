/**
 * Utilitários de hardware do celular embarcado (iPhone Safari/PWA, Android Chrome,
 * Samsung Internet e navegadores desktop, online ou 100% offline):
 * - Beeps WebAudio (`AudioContext`) e 21 clipes neurais `pt-BR` (`/audio/onibus/*.mp3`)
 *   agendados no MESMO `AudioContext` (imunes às travas do `speechSynthesis` no iOS);
 * - Camada dupla de fallback: se `decodeAudioData` falhar, toca o mesmo MP3 via `<audio>`;
 *   se o MP3 também falhar ou o texto for dinâmico, cai para `window.speechSynthesis`;
 * - Screen Wake Lock (mantém a tela acesa durante os embarques).
 */

const VOICE_PREF_STORAGE_KEY = "onibus_terminal_voice_enabled_v1";
const SPEECH_AFTER_BEEP_DELAY_MS = 240;
const SPEECH_CANCEL_YIELD_MS = 70;

/** Mapa frase exata → clipe neural pt-BR pré-gerado e pré-cacheado pelo Service Worker. */
const VOICE_CLIP_URLS: Record<string, string> = {
  "Voz ativada": "/audio/onibus/voz_ativada.mp3",
  "Viagem iniciada": "/audio/onibus/viagem_iniciada.mp3",
  "Viagem iniciada offline": "/audio/onibus/viagem_iniciada_offline.mp3",
  "Não foi possível iniciar a viagem": "/audio/onibus/erro_iniciar_viagem.mp3",
  "Viagem encerrada": "/audio/onibus/viagem_encerrada.mp3",
  "Viagem encerrada offline": "/audio/onibus/viagem_encerrada_offline.mp3",
  "Motorista não identificado. Informe seu PIN": "/audio/onibus/motorista_nao_identificado_pin.mp3",
  "Motorista não identificado": "/audio/onibus/motorista_nao_identificado.mp3",
  "PIN inválido": "/audio/onibus/pin_invalido.mp3",
  "Motorista salvo offline": "/audio/onibus/motorista_salvo_offline.mp3",
  "Motorista cadastrado com sucesso": "/audio/onibus/motorista_cadastrado.mp3",
  "Não foi possível cadastrar o motorista": "/audio/onibus/erro_cadastrar_motorista.mp3",
  "Autorização expirada. Informe o PIN novamente": "/audio/onibus/autorizacao_expirada.mp3",
  "Embarque realizado": "/audio/onibus/embarque_realizado.mp3",
  "Não foi possível registrar": "/audio/onibus/erro_registrar.mp3",
  "Passageiro já registrado": "/audio/onibus/passageiro_ja_registrado.mp3",
  "Passageiro identificado": "/audio/onibus/passageiro_identificado.mp3",
  "Nenhuma viagem aberta": "/audio/onibus/nenhuma_viagem_aberta.mp3",
  "Tente novamente": "/audio/onibus/tente_novamente.mp3",
  "Passageiro não identificado": "/audio/onibus/passageiro_nao_identificado.mp3",
  "Não identificado. Tente novamente": "/audio/onibus/nao_identificado_tente_novamente.mp3",
};

const HOT_PRELOAD_CLIPS: readonly string[] = [
  "Voz ativada",
  "Passageiro identificado",
  "Passageiro já registrado",
  "Passageiro não identificado",
  "Não identificado. Tente novamente",
  "Embarque realizado",
  "Viagem iniciada",
  "Viagem encerrada",
];

export type TerminalAudioKind = "success" | "already" | "error";

let sharedAudioCtx: AudioContext | null = null;
let silentWavUrl: string | null = null;
let unlockAudioEl: HTMLAudioElement | null = null;
let wavUnlocked = false;
let speechUnlocked = false;
let speechUnlockInFlight = false;
let activeUtterance: SpeechSynthesisUtterance | null = null;
let activeVoiceSource: AudioBufferSourceNode | null = null;
let cachedPtVoice: SpeechSynthesisVoice | null = null;
let voicesListenerBound = false;
let visibilityResumeBound = false;
let pendingSpeechTimer: number | null = null;
let hotClipsPreloaded = false;
let voicePlaybackSeq = 0;

// Separa bytes brutos (sobrevivem a recriação do AudioContext) dos buffers decodificados.
const rawClipCache = new Map<string, ArrayBuffer>();
const rawLoadInFlight = new Map<string, Promise<ArrayBuffer | null>>();
const decodedClipCache = new Map<string, AudioBuffer>();
const clipDecodeInFlight = new Map<string, Promise<AudioBuffer | null>>();

function isIosDevice(): boolean {
  try {
    if (typeof navigator === "undefined") return false;
    const ua = navigator.userAgent || "";
    return (
      /iPad|iPhone|iPod/i.test(ua) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
    );
  } catch {
    return false;
  }
}

/**
 * Configura `AudioSession` para `"playback"` (iOS 16.4+/17+/18+) para evitar que a chave
 * física silenciosa do iPhone ou a sessão de câmera (`getUserMedia`) silencie beeps e voz.
 */
function configurePlaybackAudioSession(): void {
  try {
    const nav = navigator as unknown as { audioSession?: { type: string } };
    if (nav.audioSession && nav.audioSession.type !== "playback") {
      nav.audioSession.type = "playback";
    }
  } catch {
    // Navegador sem suporte a navigator.audioSession
  }
}

function buildSilentWavUrl(): string | null {
  if (silentWavUrl) return silentWavUrl;
  try {
    const sampleRate = 8000;
    const numSamples = Math.floor(sampleRate * 0.12);
    const buffer = new ArrayBuffer(44 + numSamples * 2);
    const view = new DataView(buffer);
    const writeStr = (offset: number, text: string) => {
      for (let i = 0; i < text.length; i += 1) {
        view.setUint8(offset + i, text.charCodeAt(i));
      }
    };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + numSamples * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, numSamples * 2, true);
    silentWavUrl = URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
    return silentWavUrl;
  } catch {
    return null;
  }
}

function isWebAudioSupported(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      Boolean(
        window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext,
      )
    );
  } catch {
    return false;
  }
}

function isNativeSpeechSupported(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      "speechSynthesis" in window &&
      "SpeechSynthesisUtterance" in window
    );
  } catch {
    return false;
  }
}

export function isTerminalSpeechSupported(): boolean {
  return isWebAudioSupported() || isNativeSpeechSupported() || typeof Audio !== "undefined";
}

export function isTerminalVoiceEnabled(): boolean {
  try {
    const raw = window.localStorage.getItem(VOICE_PREF_STORAGE_KEY);
    if (raw === "0" || raw === "false") return false;
    return true;
  } catch {
    return true;
  }
}

export function setTerminalVoiceEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(VOICE_PREF_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignora bloqueio de armazenamento
  }
  if (!enabled) {
    cancelTerminalSpeech();
  }
}

function pickPortugueseVoice(): SpeechSynthesisVoice | null {
  if (!isNativeSpeechSupported()) return null;
  try {
    const voices = window.speechSynthesis.getVoices();
    if (!voices || voices.length === 0) return cachedPtVoice;
    const preferredName = /Google|Luciana|Felipe|Maria|Daniel|Francisca|Antonio/i;
    cachedPtVoice =
      voices.find((v) => v.localService && /pt[-_]BR/i.test(v.lang) && preferredName.test(v.name)) ??
      voices.find((v) => v.localService && /pt[-_]BR/i.test(v.lang)) ??
      voices.find((v) => v.localService && /^pt/i.test(v.lang)) ??
      voices.find((v) => /pt[-_]BR/i.test(v.lang) && preferredName.test(v.name)) ??
      voices.find((v) => /pt[-_]BR/i.test(v.lang)) ??
      voices.find((v) => /^pt/i.test(v.lang)) ??
      null;
    return cachedPtVoice;
  } catch {
    return cachedPtVoice;
  }
}

function bindVoicesChanged(): void {
  if (voicesListenerBound || !isNativeSpeechSupported()) return;
  try {
    voicesListenerBound = true;
    pickPortugueseVoice();
    const synth = window.speechSynthesis;
    const refresh = () => {
      pickPortugueseVoice();
    };
    if (typeof synth.addEventListener === "function") {
      synth.addEventListener("voiceschanged", refresh);
    } else if ("onvoiceschanged" in synth) {
      synth.onvoiceschanged = refresh;
    }
  } catch {
    // Navegador sem suporte a eventos em speechSynthesis
  }
}

function bindVisibilityAudioResume(): void {
  if (visibilityResumeBound || typeof document === "undefined") return;
  visibilityResumeBound = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    configurePlaybackAudioSession();
    if (sharedAudioCtx && sharedAudioCtx.state !== "running" && sharedAudioCtx.state !== "closed") {
      void sharedAudioCtx.resume().catch(() => undefined);
    }
  });
}

function ensureAudioContext(): AudioContext | null {
  try {
    const AudioCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return null;
    if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
      sharedAudioCtx = new AudioCtor();
      // Buffers pertencem ao ciclo de vida do contexto antigo; os bytes brutos permanecem em rawClipCache.
      decodedClipCache.clear();
      clipDecodeInFlight.clear();
    }
    return sharedAudioCtx;
  } catch {
    return null;
  }
}

function ensureMediaAudioElement(): HTMLAudioElement | null {
  try {
    if (typeof Audio === "undefined") return null;
    if (!unlockAudioEl) {
      unlockAudioEl = new Audio();
      unlockAudioEl.setAttribute("playsinline", "");
      unlockAudioEl.preload = "auto";
    }
    return unlockAudioEl;
  } catch {
    return null;
  }
}

function decodeAudioDataCompat(ctx: AudioContext, raw: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise<AudioBuffer>((resolve, reject) => {
    try {
      const maybePromise = ctx.decodeAudioData(
        raw,
        (decoded) => resolve(decoded),
        (err) => reject(err ?? new Error("Falha ao decodificar áudio")),
      );
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(resolve, reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

function fetchRawVoiceClip(url: string): Promise<ArrayBuffer | null> {
  const cached = rawClipCache.get(url);
  if (cached) return Promise.resolve(cached);

  const pending = rawLoadInFlight.get(url);
  if (pending) return pending;

  const task = fetch(url, { cache: "force-cache" })
    .then((response) => {
      if (!response.ok) return null;
      return response.arrayBuffer();
    })
    .then((raw) => {
      if (raw && raw.byteLength > 0) {
        rawClipCache.set(url, raw);
        return raw;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      rawLoadInFlight.delete(url);
    });

  rawLoadInFlight.set(url, task);
  return task;
}

function loadVoiceClipBuffer(ctx: AudioContext, url: string): Promise<AudioBuffer | null> {
  const cached = decodedClipCache.get(url);
  if (cached) return Promise.resolve(cached);

  const pending = clipDecodeInFlight.get(url);
  if (pending) return pending;

  const task = fetchRawVoiceClip(url)
    .then((raw) => {
      if (!raw || ctx.state === "closed") return null;
      return decodeAudioDataCompat(ctx, raw.slice(0));
    })
    .then((decoded) => {
      if (decoded) {
        decodedClipCache.set(url, decoded);
      }
      return decoded;
    })
    .catch(() => null)
    .finally(() => {
      clipDecodeInFlight.delete(url);
    });

  clipDecodeInFlight.set(url, task);
  return task;
}

function preloadHotVoiceClips(): void {
  if (hotClipsPreloaded) return;
  const ctx = ensureAudioContext();
  hotClipsPreloaded = true;
  for (const phrase of HOT_PRELOAD_CLIPS) {
    const url = VOICE_CLIP_URLS[phrase];
    if (!url) continue;
    if (ctx) {
      void loadVoiceClipBuffer(ctx, url);
    } else {
      void fetchRawVoiceClip(url);
    }
  }
}

/** Pré-carrega vozes locais e os clipes neurais mais frequentes no boot do terminal. */
export function initTerminalAudioVoices(): void {
  configurePlaybackAudioSession();
  bindVisibilityAudioResume();
  bindVoicesChanged();
  preloadHotVoiceClips();
}

export function cancelTerminalSpeech(): boolean {
  let hadActive = false;
  voicePlaybackSeq += 1;
  if (pendingSpeechTimer !== null) {
    window.clearTimeout(pendingSpeechTimer);
    pendingSpeechTimer = null;
  }
  if (activeVoiceSource) {
    hadActive = true;
    try {
      activeVoiceSource.onended = null;
      activeVoiceSource.stop();
      activeVoiceSource.disconnect();
    } catch {
      // Nó já finalizado
    }
    activeVoiceSource = null;
  }
  if (unlockAudioEl && !unlockAudioEl.paused && wavUnlocked) {
    hadActive = true;
    try {
      unlockAudioEl.pause();
      unlockAudioEl.currentTime = 0;
    } catch {
      // Ignora pausa do elemento de fallback
    }
  }
  activeUtterance = null;
  if (!isNativeSpeechSupported()) return hadActive;
  try {
    const synth = window.speechSynthesis;
    if (synth.speaking || synth.pending) {
      hadActive = true;
      synth.cancel();
    }
  } catch {
    // Ignora falha ao cancelar fala
  }
  return hadActive;
}

/**
 * Desbloqueia WebAudio (`AudioContext`), sessão de mídia iOS/Android e pré-carrega os clipes
 * a partir de um gesto real do usuário (`click` / `touchend`).
 */
export function unlockTerminalAudio(options?: { skipSpeechWarmup?: boolean }): void {
  configurePlaybackAudioSession();
  bindVisibilityAudioResume();
  const ctx = ensureAudioContext();
  if (ctx && ctx.state !== "running") {
    void ctx.resume().catch(() => undefined);
  }
  preloadHotVoiceClips();

  // Libera sessão de mídia (`<audio>`) uma única vez (Android WebView + iOS Safari)
  if (!wavUnlocked) {
    try {
      const url = buildSilentWavUrl();
      const audioEl = ensureMediaAudioElement();
      if (url && audioEl && audioEl.paused) {
        audioEl.src = url;
        audioEl.currentTime = 0;
        void audioEl
          .play()
          .then(() => {
            wavUnlocked = true;
          })
          .catch(() => undefined);
      }
    } catch {
      // Ignora restrição de autoplay
    }
  }

  // Fallback opcional: só aquece speechSynthesis se WebAudio não estiver disponível.
  if (
    !isWebAudioSupported() &&
    !options?.skipSpeechWarmup &&
    !speechUnlocked &&
    !speechUnlockInFlight &&
    isNativeSpeechSupported()
  ) {
    try {
      bindVoicesChanged();
      const synth = window.speechSynthesis;
      if (synth.speaking || synth.pending) {
        return;
      }
      speechUnlockInFlight = true;
      const silentUtterance = new SpeechSynthesisUtterance("a");
      silentUtterance.lang = "pt-BR";
      silentUtterance.volume = 0;
      silentUtterance.rate = 2;
      const voice = pickPortugueseVoice();
      if (voice) silentUtterance.voice = voice;

      const releaseTimer = window.setTimeout(() => {
        speechUnlockInFlight = false;
      }, 1200);

      silentUtterance.onstart = () => {
        speechUnlocked = true;
      };
      silentUtterance.onend = () => {
        window.clearTimeout(releaseTimer);
        speechUnlocked = true;
        speechUnlockInFlight = false;
        if (activeUtterance === silentUtterance) activeUtterance = null;
      };
      silentUtterance.onerror = (evt) => {
        window.clearTimeout(releaseTimer);
        speechUnlockInFlight = false;
        if (evt.error !== "not-allowed" && evt.error !== "canceled" && evt.error !== "interrupted") {
          speechUnlocked = true;
        }
        if (activeUtterance === silentUtterance) activeUtterance = null;
      };
      activeUtterance = silentUtterance;
      synth.resume();
      synth.speak(silentUtterance);
    } catch {
      speechUnlockInFlight = false;
    }
  }
}

/**
 * Registra listeners globais passivos de gesto para destravar áudio e voz no primeiro toque
 * do motorista (mesmo quando o app abre direto em viagem ativa) e se auto-remove após liberar.
 */
export function bindGestureAudioUnlock(onGesture?: () => void): () => void {
  bindVisibilityAudioResume();
  bindVoicesChanged();
  preloadHotVoiceClips();
  const handleGesture = () => {
    unlockTerminalAudio();
    onGesture?.();
    const audioReady =
      !isWebAudioSupported() || (sharedAudioCtx !== null && sharedAudioCtx.state === "running");
    const speechReady =
      isWebAudioSupported() || !isNativeSpeechSupported() || speechUnlocked;
    if (audioReady && speechReady && wavUnlocked) {
      cleanup();
    }
  };
  const cleanup = () => {
    window.removeEventListener("click", handleGesture);
    window.removeEventListener("touchend", handleGesture);
    window.removeEventListener("pointerdown", handleGesture);
    window.removeEventListener("keydown", handleGesture);
  };
  window.addEventListener("click", handleGesture, { passive: true });
  window.addEventListener("touchend", handleGesture, { passive: true });
  window.addEventListener("pointerdown", handleGesture, { passive: true });
  window.addEventListener("keydown", handleGesture, { passive: true });
  return cleanup;
}

function renderBeepOscillators(ctx: AudioContext, kind: TerminalAudioKind): void {
  const now = ctx.currentTime;
  const scheduleTone = (
    freq: number,
    startOffset: number,
    duration: number,
    type: OscillatorType,
    gainPeak: number,
  ) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now + startOffset);
    gain.gain.setValueAtTime(0.001, now + startOffset);
    gain.gain.exponentialRampToValueAtTime(gainPeak, now + startOffset + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, now + startOffset + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now + startOffset);
    osc.stop(now + startOffset + duration + 0.02);
  };

  if (kind === "success") {
    scheduleTone(784, 0, 0.11, "sine", 0.22);
    scheduleTone(1046.5, 0.11, 0.16, "sine", 0.24);
  } else if (kind === "already") {
    scheduleTone(587.3, 0, 0.11, "triangle", 0.2);
    scheduleTone(587.3, 0.14, 0.13, "triangle", 0.2);
  } else {
    scheduleTone(220, 0, 0.22, "sawtooth", 0.16);
  }
}

function scheduleAudioBuffer(ctx: AudioContext, buffer: AudioBuffer, delayMs: number): void {
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  const gain = ctx.createGain();
  gain.gain.value = 1.0;
  source.connect(gain);
  gain.connect(ctx.destination);
  source.onended = () => {
    if (activeVoiceSource === source) {
      activeVoiceSource = null;
    }
    try {
      source.disconnect();
      gain.disconnect();
    } catch {
      // Ignora limpeza duplicada
    }
  };
  activeVoiceSource = source;
  const startAt = ctx.currentTime + Math.max(0, delayMs) / 1000;
  source.start(startAt);
}

/**
 * Fallback intermediário: reproduz o mesmo MP3 local via `<audio>` caso `decodeAudioData`
 * ou o `AudioContext` falhem em algum Android/WebView mais antigo.
 */
function playClipViaMediaElement(
  url: string,
  seq: number,
  options: { delayMs: number; force?: boolean },
  onFailure: () => void,
): void {
  const audioEl = ensureMediaAudioElement();
  if (!audioEl) {
    onFailure();
    return;
  }

  const startPlay = () => {
    pendingSpeechTimer = null;
    if (seq !== voicePlaybackSeq) return;
    if (!options.force && !isTerminalVoiceEnabled()) return;
    try {
      audioEl.src = url;
      audioEl.currentTime = 0;
      audioEl.volume = 1;
      void audioEl
        .play()
        .then(() => {
          wavUnlocked = true;
        })
        .catch(() => {
          if (seq === voicePlaybackSeq) {
            onFailure();
          }
        });
    } catch {
      if (seq === voicePlaybackSeq) {
        onFailure();
      }
    }
  };

  if (options.delayMs > 0) {
    pendingSpeechTimer = window.setTimeout(startPlay, options.delayMs);
  } else {
    startPlay();
  }
}

function speakViaNativeSynthesis(
  cleaned: string,
  options?: { delayMs?: number; force?: boolean },
): void {
  if (!isNativeSpeechSupported()) return;
  bindVoicesChanged();
  const canceledPrevious = cancelTerminalSpeech();
  const ios = isIosDevice();

  const dispatch = (allowExplicitVoice = true) => {
    pendingSpeechTimer = null;
    if (!options?.force && !isTerminalVoiceEnabled()) return;
    try {
      const synth = window.speechSynthesis;
      const utterance = new SpeechSynthesisUtterance(cleaned);
      utterance.lang = "pt-BR";
      utterance.rate = 1.05;
      utterance.pitch = 1;
      utterance.volume = 1;
      const voice = allowExplicitVoice ? pickPortugueseVoice() : null;
      if (voice) {
        utterance.voice = voice;
      }
      activeUtterance = utterance;
      utterance.onstart = () => {
        speechUnlocked = true;
      };
      utterance.onend = () => {
        speechUnlocked = true;
        if (activeUtterance === utterance) activeUtterance = null;
      };
      utterance.onerror = (evt) => {
        if (activeUtterance === utterance) activeUtterance = null;
        if (
          allowExplicitVoice &&
          voice &&
          evt.error !== "not-allowed" &&
          evt.error !== "canceled" &&
          evt.error !== "interrupted"
        ) {
          dispatch(false);
        }
      };
      synth.resume();
      synth.speak(utterance);
    } catch {
      activeUtterance = null;
    }
  };

  const requestedDelay = options?.delayMs ?? 0;
  const effectiveDelay =
    requestedDelay > 0
      ? requestedDelay
      : canceledPrevious && !ios
        ? SPEECH_CANCEL_YIELD_MS
        : 0;

  if (effectiveDelay > 0) {
    pendingSpeechTimer = window.setTimeout(() => dispatch(true), effectiveDelay);
  } else {
    dispatch(true);
  }
}

export function playTerminalBeep(kind: TerminalAudioKind): void {
  try {
    configurePlaybackAudioSession();
    const ctx = ensureAudioContext();
    if (!ctx) return;
    if (ctx.state !== "running") {
      void ctx
        .resume()
        .then(() => {
          if (ctx.state === "running") {
            renderBeepOscillators(ctx, kind);
          }
        })
        .catch(() => undefined);
      return;
    }
    renderBeepOscillators(ctx, kind);
  } catch {
    // Ignora falha de reprodução de áudio
  }
}

export function speakTerminalText(
  text: string,
  options?: { delayMs?: number; force?: boolean },
): void {
  const cleaned = text.trim();
  if (!cleaned) return;
  if (!options?.force && !isTerminalVoiceEnabled()) return;

  configurePlaybackAudioSession();
  const clipUrl = VOICE_CLIP_URLS[cleaned];
  const ctx = ensureAudioContext();
  const requestedDelay = Math.max(0, options?.delayMs ?? 0);

  if (clipUrl) {
    cancelTerminalSpeech();
    const seq = voicePlaybackSeq;

    const fallbackToMediaOrNative = (remainingDelay: number) => {
      playClipViaMediaElement(
        clipUrl,
        seq,
        { delayMs: remainingDelay, force: options?.force },
        () => speakViaNativeSynthesis(cleaned, { delayMs: 0, force: options?.force }),
      );
    };

    if (!ctx) {
      fallbackToMediaOrNative(requestedDelay);
      return;
    }

    const playLoaded = (activeCtx: AudioContext) => {
      const cached = decodedClipCache.get(clipUrl);
      if (cached) {
        if (seq !== voicePlaybackSeq) return;
        if (!options?.force && !isTerminalVoiceEnabled()) return;
        scheduleAudioBuffer(activeCtx, cached, requestedDelay);
        return;
      }

      const startWait = performance.now();
      void loadVoiceClipBuffer(activeCtx, clipUrl).then((decoded) => {
        if (seq !== voicePlaybackSeq) return;
        if (!options?.force && !isTerminalVoiceEnabled()) return;
        const elapsed = performance.now() - startWait;
        const remainingDelay = Math.max(0, requestedDelay - elapsed);
        if (!decoded) {
          fallbackToMediaOrNative(remainingDelay);
          return;
        }
        scheduleAudioBuffer(activeCtx, decoded, remainingDelay);
      });
    };

    if (ctx.state !== "running") {
      void ctx
        .resume()
        .then(() => {
          if (seq !== voicePlaybackSeq) return;
          if (ctx.state === "running") {
            playLoaded(ctx);
          } else {
            fallbackToMediaOrNative(requestedDelay);
          }
        })
        .catch(() => {
          if (seq === voicePlaybackSeq) {
            fallbackToMediaOrNative(requestedDelay);
          }
        });
      return;
    }
    playLoaded(ctx);
    return;
  }

  speakViaNativeSynthesis(cleaned, options);
}

/**
 * Emite feedback completo do terminal: beep imediato + voz neural `pt-BR` agendada no mesmo
 * `AudioContext` logo após o beep (funciona offline, no iPhone Safari/PWA e no Android).
 */
export function playTerminalFeedback(kind: TerminalAudioKind, spokenText?: string): void {
  const shouldSpeak = Boolean(spokenText?.trim()) && isTerminalVoiceEnabled();
  if (!shouldSpeak) {
    playTerminalBeep(kind);
    return;
  }

  configurePlaybackAudioSession();
  const ctx = ensureAudioContext();
  if (!ctx) {
    speakTerminalText(spokenText!, { delayMs: SPEECH_AFTER_BEEP_DELAY_MS });
    return;
  }

  if (ctx.state !== "running") {
    void ctx
      .resume()
      .then(() => {
        if (ctx.state === "running") {
          renderBeepOscillators(ctx, kind);
        }
        speakTerminalText(spokenText!, { delayMs: SPEECH_AFTER_BEEP_DELAY_MS });
      })
      .catch(() => {
        speakTerminalText(spokenText!, { delayMs: 0 });
      });
    return;
  }

  renderBeepOscillators(ctx, kind);
  speakTerminalText(spokenText!, { delayMs: SPEECH_AFTER_BEEP_DELAY_MS });
}

type WakeLockSentinelLike = {
  released?: boolean;
  release: () => Promise<void>;
};

export class TerminalWakeLockController {
  private sentinel: WakeLockSentinelLike | null = null;
  private active = false;

  private readonly handleVisibility = () => {
    if (this.active && document.visibilityState === "visible") {
      void this.request();
    }
  };

  async start(): Promise<void> {
    this.active = true;
    document.addEventListener("visibilitychange", this.handleVisibility);
    await this.request();
  }

  /** Re-solicita o Wake Lock a partir de gesto caso o boot sem interação tenha falhado. */
  ensureActive(): void {
    if (!this.active) return;
    if (this.sentinel && !this.sentinel.released) return;
    void this.request();
  }

  private async request(): Promise<void> {
    try {
      const nav = navigator as unknown as {
        wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
      };
      if (!nav.wakeLock?.request) return;
      const acquired = await nav.wakeLock.request("screen");
      if (!this.active) {
        void acquired.release().catch(() => undefined);
        return;
      }
      this.sentinel = acquired;
    } catch {
      // Alguns navegadores exigem interação prévia ou não suportam WakeLock
    }
  }

  stop(): void {
    this.active = false;
    document.removeEventListener("visibilitychange", this.handleVisibility);
    if (this.sentinel) {
      void this.sentinel.release().catch(() => undefined);
      this.sentinel = null;
    }
  }
}
