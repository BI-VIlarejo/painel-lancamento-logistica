/**
 * Utilitários de hardware do celular embarcado: áudio WebAudio, síntese de voz
 * nativa (`window.speechSynthesis` em `pt-BR`, 100% offline priorizando vozes locais)
 * e Screen Wake Lock (mantém a tela acesa durante os embarques).
 */

const VOICE_PREF_STORAGE_KEY = "onibus_terminal_voice_enabled_v1";
const SPEECH_AFTER_BEEP_DELAY_MS = 220;
const SPEECH_CANCEL_YIELD_MS = 70;

export type TerminalAudioKind = "success" | "already" | "error";

let sharedAudioCtx: AudioContext | null = null;
let silentWavUrl: string | null = null;
let unlockAudioEl: HTMLAudioElement | null = null;
let wavUnlocked = false;
let speechUnlocked = false;
let speechUnlockInFlight = false;
let activeUtterance: SpeechSynthesisUtterance | null = null;
let cachedPtVoice: SpeechSynthesisVoice | null = null;
let voicesListenerBound = false;
let pendingSpeechTimer: number | null = null;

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

export function isTerminalSpeechSupported(): boolean {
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
  if (!isTerminalSpeechSupported()) return null;
  try {
    const voices = window.speechSynthesis.getVoices();
    if (!voices || voices.length === 0) return cachedPtVoice;
    const preferredName = /Google|Luciana|Felipe|Maria|Daniel|Francisca|Antonio/i;
    // Prioriza estritamente vozes locais (`localService === true`) para funcionar 100% offline.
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
  if (voicesListenerBound || !isTerminalSpeechSupported()) return;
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

/** Pré-carrega vozes locais pt-BR na inicialização do aplicativo do motorista. */
export function initTerminalAudioVoices(): void {
  configurePlaybackAudioSession();
  bindVoicesChanged();
}

export function cancelTerminalSpeech(): boolean {
  let hadActive = false;
  if (pendingSpeechTimer !== null) {
    window.clearTimeout(pendingSpeechTimer);
    pendingSpeechTimer = null;
  }
  activeUtterance = null;
  if (!isTerminalSpeechSupported()) return false;
  try {
    const synth = window.speechSynthesis;
    hadActive = Boolean(synth.speaking || synth.pending);
    if (hadActive) {
      synth.cancel();
    }
  } catch {
    // Ignora falha ao cancelar fala
  }
  return hadActive;
}

function ensureAudioContext(): AudioContext | null {
  try {
    const AudioCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return null;
    if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
      sharedAudioCtx = new AudioCtor();
    }
    return sharedAudioCtx;
  } catch {
    return null;
  }
}

/**
 * Desbloqueia WebAudio, sessão de mídia e síntese de voz a partir de um gesto real do usuário.
 * Nunca deve ser chamado fora de interação (evita travar `speechUnlocked` com `not-allowed`).
 */
export function unlockTerminalAudio(options?: { skipSpeechWarmup?: boolean }): void {
  configurePlaybackAudioSession();
  const ctx = ensureAudioContext();
  if (ctx && ctx.state !== "running") {
    void ctx.resume().catch(() => undefined);
  }

  // Libera sessão de mídia em iOS/Android apenas uma vez (não disputa foco a cada beep)
  if (!wavUnlocked) {
    try {
      const url = buildSilentWavUrl();
      if (url) {
        if (!unlockAudioEl) {
          unlockAudioEl = new Audio();
          unlockAudioEl.setAttribute("playsinline", "");
          unlockAudioEl.src = url;
        }
        if (unlockAudioEl.paused) {
          unlockAudioEl.currentTime = 0;
          void unlockAudioEl
            .play()
            .then(() => {
              wavUnlocked = true;
            })
            .catch(() => undefined);
        }
      }
    } catch {
      // Ignora restrição de autoplay
    }
  }

  // Libera síntese de voz apenas quando não há fala imediata prestes a rodar no mesmo clique
  if (
    !options?.skipSpeechWarmup &&
    !speechUnlocked &&
    !speechUnlockInFlight &&
    isTerminalSpeechSupported()
  ) {
    try {
      bindVoicesChanged();
      const synth = window.speechSynthesis;
      if (synth.speaking || synth.pending) {
        return;
      }
      speechUnlockInFlight = true;
      // WebKit/iOS descarta strings só de espaço (" ") após trim(); usa caractere mínimo
      // silencioso com velocidade máxima para realmente destravar o motor de voz no gesto.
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
  bindVoicesChanged();
  const handleGesture = () => {
    unlockTerminalAudio();
    onGesture?.();
    const audioReady = sharedAudioCtx !== null && sharedAudioCtx.state === "running";
    const speechReady = !isTerminalSpeechSupported() || speechUnlocked;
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
  // iOS Safari exige `touchend` ou `click` (não aceita `pointerdown` isolado) para destravar voz.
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

export function playTerminalBeep(kind: TerminalAudioKind): void {
  try {
    configurePlaybackAudioSession();
    const ctx = ensureAudioContext();
    if (!ctx) return;
    // Trata tanto `suspended` quanto `interrupted` (iOS Safari após ligação/Siri/lock).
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
  if (!cleaned || !isTerminalSpeechSupported()) return;
  if (!options?.force && !isTerminalVoiceEnabled()) return;

  configurePlaybackAudioSession();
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
      // Mantém referência de módulo até `onend`/`onerror` para impedir GC em 2 GB RAM.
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
        // Fallback iOS/Safari: se a voz específica falhar, tenta uma vez com a voz padrão pt-BR.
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
      // Workaround para bug do Chrome Android/Desktop onde speechSynthesis fica pausado
      synth.resume();
      synth.speak(utterance);
    } catch {
      activeUtterance = null;
    }
  };

  const requestedDelay = options?.delayMs ?? 0;
  // No iOS, dispara sem atraso para não perder a janela de ativação; no Android mantém yield
  // após `cancel()` para evitar que `cancel()` + `speak()` no mesmo tick engula a nova fala.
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

/**
 * Emite feedback completo do terminal: beep imediato + voz em `pt-BR`.
 * No iOS Safari, dispara a fala imediatamente (sem `setTimeout`) para preservar a ativação.
 */
export function playTerminalFeedback(kind: TerminalAudioKind, spokenText?: string): void {
  playTerminalBeep(kind);
  if (spokenText) {
    speakTerminalText(spokenText, { delayMs: isIosDevice() ? 0 : SPEECH_AFTER_BEEP_DELAY_MS });
  }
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
