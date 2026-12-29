/**
 * Componentes de visualização sob demanda de fotos de evidência JPEG (`EvidenciaInlineBox`
 * e `EvidenciaModal`), buscando o blob descriptografado via API autenticada e revogando
 * os Object URLs criados ao desmontar para evitar vazamento de memória.
 */

import { useEffect, useState } from "react";
import styles from "../pages/OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { messageFromApiError } from "../../../shared/api/apiError";
import { onibusApi } from "../api";

export type EvidenciaPreviewTarget = {
  idEvidencia: number;
  titulo: string;
  subtitulo?: string;
  /** ObjectURL já carregado na prévia inline (evita duplo GET e dupla auditoria). */
  preloadedUrl?: string;
};

type ModalProps = {
  target: EvidenciaPreviewTarget | null;
  onClose: () => void;
};

/** Modal sob demanda: só busca GET /onibus/evidencias/{id} quando aberto e revoga o blob URL ao fechar. */
export function EvidenciaModal({ target, onClose }: ModalProps) {
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    if (!target) {
      setImageUrl(null);
      setError("");
      setLoading(false);
      return;
    }
    if (target.preloadedUrl && retryTick === 0) {
      setImageUrl(target.preloadedUrl);
      setError("");
      setLoading(false);
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    setLoading(true);
    setError("");
    setImageUrl(null);

    void onibusApi
      .getEvidenciaBlob(target.idEvidencia)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setImageUrl(objectUrl);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(messageFromApiError(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [target, retryTick]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [target, onClose]);

  if (!target) return null;

  return (
    <div
      className={cx(styles, commonStyles, "modal-backdrop")}
      role="dialog"
      aria-modal="true"
      aria-labelledby="evidencia-modal-title"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className={cx(styles, commonStyles, "modal-card")}>
        <div className={cx(styles, commonStyles, "modal-header")}>
          <div>
            <p className={cx(styles, commonStyles, "modal-kicker")}>Foto de evidência · LGPD</p>
            <h2 id="evidencia-modal-title">{target.titulo}</h2>
            {target.subtitulo && (
              <span className={cx(styles, commonStyles, "subtext")}>{target.subtitulo}</span>
            )}
          </div>
          <button
            className={cx(styles, commonStyles, "modal-close")}
            type="button"
            aria-label="Fechar foto de evidência"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className={cx(styles, commonStyles, "modal-body")}>
          <div className={cx(styles, commonStyles, "evidence-frame")}>
            {loading && <p className={cx(styles, commonStyles, "evidence-placeholder")}>Carregando foto criptografada...</p>}
            {!loading && error && (
              <div className={cx(styles, commonStyles, "evidence-error")}>
                <p>{error}</p>
                <button
                  className={cx(styles, commonStyles, "button button-secondary")}
                  type="button"
                  onClick={() => setRetryTick((n) => n + 1)}
                >
                  Tentar novamente
                </button>
              </div>
            )}
            {!loading && !error && imageUrl && (
              <img
                className={cx(styles, commonStyles, "evidence-img")}
                src={imageUrl}
                alt={`Evidência de reconhecimento — ${target.titulo}`}
              />
            )}
          </div>

          <div className={cx(styles, commonStyles, "info-box")}>
            Esta visualização foi registrada na auditoria (<code>EVIDENCIA_VISUALIZADA</code>). Fotos de evidência ficam disponíveis por até 15 dias e não são incluídas em exportações CSV.
          </div>

          <div className={cx(styles, commonStyles, "modal-actions")}>
            <button
              className={cx(styles, commonStyles, "button button-secondary")}
              type="button"
              onClick={onClose}
            >
              Fechar
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

type InlineProps = {
  idEvidencia: number | null;
  evidenciaDisponivel: boolean;
  label: string;
  onExpand?: (idEvidencia: number, preloadedUrl?: string) => void;
};

/** Prévia sob demanda no card de pendência: zero requisições até o supervisor clicar em "Ver foto". */
export function EvidenciaInlineBox({ idEvidencia, evidenciaDisponivel, label, onExpand }: InlineProps) {
  const [revealed, setRevealed] = useState(false);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!revealed || !idEvidencia) {
      setImageUrl(null);
      setError("");
      setLoading(false);
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    setLoading(true);
    setError("");

    void onibusApi
      .getEvidenciaBlob(idEvidencia)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setImageUrl(objectUrl);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(messageFromApiError(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [revealed, idEvidencia]);

  if (!idEvidencia || !evidenciaDisponivel) {
    return (
      <div className={cx(styles, commonStyles, "evidence-inline-empty")}>
        <span>Sem foto de evidência disponível (não capturada ou expirada após 15 dias).</span>
      </div>
    );
  }

  if (!revealed) {
    return (
      <div className={cx(styles, commonStyles, "evidence-inline-gate")}>
        <div className={cx(styles, commonStyles, "evidence-gate-copy")}>
          <strong>Foto de evidência protegida</strong>
          <small>Carregada sob demanda (registra visualização na auditoria).</small>
        </div>
        <button
          className={cx(styles, commonStyles, "button button-secondary")}
          type="button"
          onClick={() => setRevealed(true)}
        >
          Ver foto
        </button>
      </div>
    );
  }

  return (
    <div className={cx(styles, commonStyles, "evidence-inline-loaded")}>
      <div className={cx(styles, commonStyles, "evidence-inline-frame")}>
        {loading && <span className={cx(styles, commonStyles, "evidence-placeholder")}>Carregando foto...</span>}
        {!loading && error && <span className={cx(styles, commonStyles, "evidence-error-text")}>{error}</span>}
        {!loading && !error && imageUrl && (
          <img
            className={cx(styles, commonStyles, "evidence-inline-img")}
            src={imageUrl}
            alt={`Evidência — ${label}`}
            onClick={() => onExpand?.(idEvidencia, imageUrl)}
          />
        )}
      </div>
      <div className={cx(styles, commonStyles, "evidence-inline-actions")}>
        {onExpand && imageUrl && (
          <button
            className={cx(styles, commonStyles, "table-action")}
            type="button"
            onClick={() => onExpand(idEvidencia, imageUrl)}
          >
            Ampliar foto
          </button>
        )}
        <button
          className={cx(styles, commonStyles, "table-action")}
          type="button"
          onClick={() => setRevealed(false)}
        >
          Ocultar foto
        </button>
      </div>
    </div>
  );
}
