/**
 * Campo numérico de PIN com botão acessível de mostrar/ocultar ("olhinho") e
 * utilitários criptográficos para geração e cópia segura em exibição única.
 */

import { useState } from "react";
import styles from "./PinInput.module.css";

type Props = {
  value: string;
  onChange: (digitsOnly: string) => void;
  /** Controle externo opcional (útil quando "PIN" e "Confirmar PIN" compartilham visibilidade). */
  visible?: boolean;
  onToggleVisible?: () => void;
  inputClassName?: string;
  placeholder?: string;
  required?: boolean;
  autoFocus?: boolean;
  autoComplete?: string;
  minLength?: number;
  maxLength?: number;
  disabled?: boolean;
  id?: string;
  name?: string;
};

/**
 * Gera um PIN numérico uniforme usando `crypto.getRandomValues` (sem viés de módulo).
 */
export function generateSecureNumericPin(length = 6): string {
  const digits: string[] = [];
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x1_0000_0000 / 10) * 10;
  while (digits.length < length) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) {
      digits.push(String(buf[0] % 10));
    }
  }
  return digits.join("");
}

/**
 * Copia texto para a área de transferência compatível com HTTPS, HTTP e iOS Safari.
 */
export async function copyTextSafely(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback abaixo caso a permissão da Clipboard API falhe
    }
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "-9999px";
    area.style.fontSize = "16px"; // Evita auto-zoom no iOS Safari
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.focus();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function PinInput({
  value,
  onChange,
  visible,
  onToggleVisible,
  inputClassName,
  placeholder = "6 a 8 dígitos",
  required,
  autoFocus,
  autoComplete,
  minLength,
  maxLength = 8,
  disabled,
  id,
  name,
}: Props) {
  const [internalVisible, setInternalVisible] = useState(false);
  const isControlled = typeof visible === "boolean";
  const isVisible = isControlled ? visible : internalVisible;

  const handleToggle = () => {
    if (onToggleVisible) {
      onToggleVisible();
    } else {
      setInternalVisible((prev) => !prev);
    }
  };

  return (
    <div className={styles.wrapper}>
      <input
        id={id}
        name={name}
        className={inputClassName ? `${inputClassName} ${styles.inputWithToggle}` : styles.inputWithToggle}
        type={isVisible ? "text" : "password"}
        inputMode="numeric"
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        required={required}
        disabled={disabled}
        minLength={minLength}
        maxLength={maxLength}
        value={value}
        onChange={(event) => onChange(event.target.value.replace(/\D/g, ""))}
        placeholder={placeholder}
      />
      <button
        type="button"
        className={styles.toggleBtn}
        aria-label={isVisible ? "Ocultar PIN" : "Mostrar PIN"}
        aria-pressed={isVisible}
        title={isVisible ? "Ocultar PIN" : "Mostrar PIN"}
        disabled={disabled}
        onClick={handleToggle}
      >
        {isVisible ? (
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3 3l18 18" />
            <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" />
            <path d="M9.9 5.1A10.5 10.5 0 0 1 12 5c5 0 9.1 3.1 10.5 7-.6 1.7-1.6 3.2-3 4.4" />
            <path d="M6.6 6.6C4.4 8 2.7 9.9 1.5 12c1.4 3.9 5.5 7 10.5 7 1.5 0 3-.3 4.3-.9" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M1.5 12C2.9 8.1 7 5 12 5s9.1 3.1 10.5 7c-1.4 3.9-5.5 7-10.5 7S2.9 15.9 1.5 12Z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        )}
      </button>
    </div>
  );
}
