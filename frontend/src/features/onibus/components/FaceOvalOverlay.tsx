/**
 * Sobreposição biométrica estilo Gov.br / bancos digitais (SVG com recorte oval + anel radial).
 *
 * Exibe máscara escurecida ao redor do oval (compatível com qualquer proporção de tela),
 * anel de progresso animado (0% -> 100%) sincronizado com a trava de estabilidade
 * (`holdProgress`), setas direcionais sutis para poses laterais e flash suave de obturador.
 */

import { useEffect, useId, useState } from "react";
import type { PoseDirectionHint } from "../faceEngine";
import styles from "./FaceOvalOverlay.module.css";

export type OvalVisualTone = "neutral" | "ok" | "warn" | "error";

export type OvalVisualSize = "compact" | "default" | "large";

type Props = {
  tone: OvalVisualTone;
  /** Progresso da trava de estabilidade no intervalo [0, 1]. */
  progress: number;
  /** Direção da pose atual para exibir guia visual sutil (`LEFT` / `RIGHT`). */
  direction?: PoseDirectionHint;
  /** Incrementar este número dispara o flash suave de obturador. */
  flashKey?: number;
  /** Modo compacto reduz levemente o oval e desloca o centro para cima (telas com HUD inferior alto). */
  compact?: boolean;
  /** Controla o porte do oval (`large` amplia a área útil no reconhecimento facial). */
  size?: OvalVisualSize;
};

export function FaceOvalOverlay({
  tone,
  progress,
  direction = "FRONT",
  flashKey = 0,
  compact = false,
  size,
}: Props) {
  const maskId = useId();
  const [flashing, setFlashing] = useState(false);

  useEffect(() => {
    if (flashKey <= 0) return;
    setFlashing(true);
    const timer = window.setTimeout(() => setFlashing(false), 260);
    return () => window.clearTimeout(timer);
  }, [flashKey]);

  const resolvedSize: OvalVisualSize = size ?? (compact ? "compact" : "default");
  const clampedProgress = Math.max(0, Math.min(1, progress));
  const cx = 200;
  const cy = resolvedSize === "compact" ? 224 : resolvedSize === "large" ? 242 : 246;
  const rx = resolvedSize === "compact" ? 132 : resolvedSize === "large" ? 166 : 142;
  const ry = resolvedSize === "compact" ? 172 : resolvedSize === "large" ? 212 : 190;

  // Caminho elíptico começando às 12h no sentido horário (permite pathLength=100 exato sem rotacionar)
  const ovalPath = [
    `M ${cx} ${cy - ry}`,
    `A ${rx} ${ry} 0 1 1 ${cx} ${cy + ry}`,
    `A ${rx} ${ry} 0 1 1 ${cx} ${cy - ry}`,
    "Z",
  ].join(" ");

  const ringClass =
    tone === "ok"
      ? styles.ringOk
      : tone === "warn"
        ? styles.ringWarn
        : tone === "error"
          ? styles.ringError
          : styles.ringNeutral;

  return (
    <div className={styles.overlayRoot} aria-hidden="true">
      <svg
        className={styles.overlaySvg}
        viewBox="0 0 400 500"
        preserveAspectRatio="xMidYMid meet"
      >
        <defs>
          <mask id={maskId} maskUnits="userSpaceOnUse" x="-2000" y="-2000" width="4400" height="4500">
            <rect x="-2000" y="-2000" width="4400" height="4500" fill="white" />
            <ellipse cx={cx} cy={cy} rx={rx} ry={ry} fill="black" />
          </mask>
        </defs>

        {/* Máscara escurecida externa cobrindo qualquer aspect ratio com recorte oval limpo */}
        <rect
          x="-2000"
          y="-2000"
          width="4400"
          height="4500"
          fill="rgba(10, 20, 36, 0.54)"
          mask={`url(#${maskId})`}
        />

        {/* Trilha base do oval */}
        <path d={ovalPath} fill="none" className={`${styles.trackBase} ${ringClass}`} />

        {/* Anel de progresso radial (0% -> 100% começando no topo às 12h) */}
        {clampedProgress > 0.01 && (
          <path
            d={ovalPath}
            fill="none"
            pathLength={100}
            className={styles.progressArc}
            strokeDasharray="100"
            strokeDashoffset={100 - clampedProgress * 100}
          />
        )}

        {/* Guias direcionais sutis estilo Gov.br para poses laterais */}
        {direction === "LEFT" && (
          <g className={styles.directionArrow}>
            <path d={`M ${cx - rx - 12} ${cy} L ${cx - rx - 32} ${cy}`} />
            <path d={`M ${cx - rx - 24} ${cy - 9} L ${cx - rx - 33} ${cy} L ${cx - rx - 24} ${cy + 9}`} />
          </g>
        )}
        {direction === "RIGHT" && (
          <g className={styles.directionArrow}>
            <path d={`M ${cx + rx + 12} ${cy} L ${cx + rx + 32} ${cy}`} />
            <path d={`M ${cx + rx + 24} ${cy - 9} L ${cx + rx + 33} ${cy} L ${cx + rx + 24} ${cy + 9}`} />
          </g>
        )}
      </svg>

      {flashing && <div className={styles.shutterFlash} />}
    </div>
  );
}
