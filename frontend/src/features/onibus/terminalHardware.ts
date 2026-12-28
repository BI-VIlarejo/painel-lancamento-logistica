/**
 * Utilitários de hardware do celular embarcado: áudio WebAudio (compatível com iOS)
 * e Screen Wake Lock (mantém a tela acesa durante os embarques).
 */

let sharedAudioCtx: AudioContext | null = null;

export function unlockTerminalAudio(): void {
  try {
    const AudioCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return;
    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtor();
    }
    if (sharedAudioCtx.state === "suspended") {
      void sharedAudioCtx.resume();
    }
  } catch {
    // Dispositivo sem WebAudio
  }
}

export function playTerminalBeep(kind: "success" | "already" | "error"): void {
  try {
    unlockTerminalAudio();
    if (!sharedAudioCtx) return;
    const ctx = sharedAudioCtx;
    const now = ctx.currentTime;

    const scheduleTone = (freq: number, startOffset: number, duration: number, type: OscillatorType, gainPeak: number) => {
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
      scheduleTone(1046.5, 0.11, 0.18, "sine", 0.24);
    } else if (kind === "already") {
      scheduleTone(587.3, 0, 0.12, "triangle", 0.2);
      scheduleTone(587.3, 0.16, 0.14, "triangle", 0.2);
    } else {
      scheduleTone(220, 0, 0.26, "sawtooth", 0.16);
    }
  } catch {
    // Ignora falha de reprodução de áudio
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

  private async request(): Promise<void> {
    try {
      const nav = navigator as unknown as {
        wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
      };
      if (!nav.wakeLock?.request) return;
      this.sentinel = await nav.wakeLock.request("screen");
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
