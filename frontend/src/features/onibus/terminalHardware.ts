/**
 * Utilitários de hardware do celular embarcado: áudio WebAudio (compatível com iOS),
 * Screen Wake Lock (mantém a tela acesa durante embarques), leitura de GPS e sugestão
 * automática da rota mais próxima do horário atual.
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

export type GpsSample = {
  lat: string;
  lng: string;
  precisao_m: string | null;
  capturedAtMs: number;
};

export function formatCoord(value: number): string {
  return value.toFixed(6);
}

export function requestCurrentGps(timeoutMs = 8000): Promise<GpsSample> {
  if (!navigator.geolocation) {
    return Promise.reject(new Error("GPS indisponível neste aparelho."));
  }
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (position) => {
        resolve({
          lat: formatCoord(position.coords.latitude),
          lng: formatCoord(position.coords.longitude),
          precisao_m: Number.isFinite(position.coords.accuracy)
            ? position.coords.accuracy.toFixed(2)
            : null,
          capturedAtMs: Date.now(),
        });
      },
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          reject(new Error("Permissão de localização negada. Ative o GPS do celular para abrir a viagem."));
        } else {
          reject(new Error("Não foi possível obter a localização GPS. Verifique se o GPS está ligado."));
        }
      },
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 15_000 },
    );
  });
}

export function suggestClosestRouteId<T extends { id_rota: number; horario_previsto: string | null }>(
  routes: T[],
  now = new Date(),
): number | null {
  if (routes.length === 0) return null;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  let bestId = routes[0].id_rota;
  let bestDiff = Number.POSITIVE_INFINITY;

  for (const route of routes) {
    if (!route.horario_previsto) continue;
    const [hh, mm] = route.horario_previsto.split(":").map(Number);
    if (Number.isNaN(hh) || Number.isNaN(mm)) continue;
    const routeMinutes = hh * 60 + mm;
    const rawDiff = Math.abs(routeMinutes - nowMinutes);
    const circularDiff = Math.min(rawDiff, 1440 - rawDiff);
    if (circularDiff < bestDiff) {
      bestDiff = circularDiff;
      bestId = route.id_rota;
    }
  }
  return bestId;
}
