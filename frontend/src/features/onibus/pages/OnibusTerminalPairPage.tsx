/**
 * Tela de Pareamento Inicial do Terminal (`/onibus/terminal/parear`).
 *
 * Recebe o código temporário de 8 caracteres gerado pelo RH em Cadastros -> Terminais,
 * troca-o pelo `X-Terminal-Token` persistido em `localStorage` e redireciona ao quiosque.
 */

import { useState } from "react";
import type { FormEvent } from "react";
import styles from "./OnibusTerminal.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { BrandMark } from "../../../shared/components/BrandMark";
import { messageFromApiError } from "../../../shared/api/apiError";
import { isDemoMode } from "../../../shared/api/apiClient";
import { terminalApi } from "../terminalApi";
import {
  clearCachedTerminalContext,
  clearOfflineQueue,
  getTerminalToken,
  loadCachedTerminalContext,
  setTerminalToken,
} from "../terminalStorage";
import { unlockTerminalAudio } from "../terminalHardware";

type Props = {
  onNavigate: (path: string) => void;
};

function formatPairingInput(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 8);
  if (clean.length > 4) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean;
}

export function OnibusTerminalPairPage({ onNavigate }: Props) {
  const [codigo, setCodigo] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const alreadyPaired = Boolean(getTerminalToken());

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    unlockTerminalAudio();
    setError("");
    const compact = codigo.replace(/[^A-Za-z0-9]/g, "");
    if (compact.length < 6) {
      setError("Informe o código de pareamento de 8 caracteres gerado no Portal.");
      return;
    }

    setSubmitting(true);
    try {
      const previousContext = loadCachedTerminalContext();
      const response = await terminalApi.pair(codigo);
      setTerminalToken(response.token_terminal);
      // Limpa contexto antigo e, se o aparelho mudou de terminal/ônibus, limpa fila offline
      // para nunca sincronizar registros de um veículo sob a credencial de outro.
      clearCachedTerminalContext();
      if (previousContext && previousContext.id_terminal !== response.id_terminal) {
        await clearOfflineQueue();
      }
      onNavigate("/onibus/terminal");
    } catch (err: unknown) {
      setError(messageFromApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className={cx(styles, commonStyles, "pair-shell")}>
      <form className={cx(styles, commonStyles, "pair-card")} onSubmit={(event) => void handleSubmit(event)}>
        <div className={cx(styles, commonStyles, "pair-brand")}>
          <div style={{ transform: "scale(0.7)", transformOrigin: "left center" }}>
            <BrandMark />
          </div>
          <p className={cx(styles, commonStyles, "pair-kicker")}>TERMINAL DO ÔNIBUS</p>
        </div>

        <div>
          <h1>Parear celular do ônibus</h1>
          <p className={cx(styles, commonStyles, "pair-lead")}>
            Digite o código de pareamento gerado em <strong>RH → Controle do Ônibus → Terminais</strong>. O aparelho ficará vinculado a este ônibus automaticamente.
          </p>
        </div>

        {isDemoMode && (
          <div className={cx(styles, commonStyles, "notice notice-info")}>
            Modo demonstração: digite qualquer código de 8 caracteres (ex.: <strong>DEMO-1234</strong>).
          </div>
        )}

        {error && (
          <div className={cx(styles, commonStyles, "notice notice-error")} role="alert">
            {error}
          </div>
        )}

        <label style={{ display: "flex", flexDirection: "column", gap: "8px", fontSize: "13px", fontWeight: 700 }}>
          Código de pareamento
          <input
            className={cx(styles, commonStyles, "pair-code-input")}
            type="text"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            required
            maxLength={9}
            value={codigo}
            onChange={(event) => setCodigo(formatPairingInput(event.target.value))}
            placeholder="ABCD-2345"
          />
        </label>

        <button
          type="submit"
          className={cx(styles, commonStyles, "pair-submit")}
          disabled={submitting}
        >
          {submitting ? "Pareando aparelho..." : "Parear e abrir terminal"}
        </button>

        {alreadyPaired && (
          <button
            type="button"
            className={cx(styles, commonStyles, "kiosk-btn-secondary")}
            onClick={() => onNavigate("/onibus/terminal")}
          >
            Voltar ao terminal já pareado
          </button>
        )}
      </form>
    </div>
  );
}
