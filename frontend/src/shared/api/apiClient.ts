/**
 * Cliente HTTP compartilhado do Portal autenticado (`/api/v1/*`).
 *
 * Garante envio de cookies `HttpOnly` (`credentials: "include"`), injeção de
 * `X-CSRF-Token` e `Idempotency-Key`, renovação automática de CSRF em `403`
 * (ex.: após suspensão de aba no iOS Safari), timeout de 30 s e suporte a `AbortSignal`.
 */

import { errorFromResponse } from "./apiError";
import { clearRequestCache } from "./requestCache";

const configuredBaseUrl = import.meta.env.VITE_API_BASE_URL?.trim();
// This is a build-time switch for isolated demo deployments (including Vercel Preview).
// When enabled, all feature APIs use browser-local demo data and never use the configured API URL.
export const isDemoMode = import.meta.env.VITE_DEMO_MODE === "true";
const apiBaseUrl = isDemoMode ? "" : configuredBaseUrl || (import.meta.env.DEV ? "/api/v1" : "");

let csrfToken = "";

export function setCsrfToken(token: string): void {
  csrfToken = token;
}

export function clearCsrfToken(): void {
  csrfToken = "";
}

type ApiRequestOptions = Omit<RequestInit, "body"> & {
  body?: unknown;
  idempotencyKey?: string;
};

const writeMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);

async function tryRefreshCsrfToken(): Promise<boolean> {
  if (!apiBaseUrl || isDemoMode) return false;
  try {
    const res = await fetch(`${apiBaseUrl.replace(/\/$/, "")}/auth/csrf`, {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { csrf_token?: string };
    if (typeof data?.csrf_token === "string" && data.csrf_token.length > 0) {
      csrfToken = data.csrf_token;
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isCsrfFailurePayload(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const body = payload as { detail?: unknown; message?: unknown; error?: { message?: unknown } };
  const raw =
    typeof body.error?.message === "string"
      ? body.error.message
      : typeof body.detail === "string"
        ? body.detail
        : typeof body.message === "string"
          ? body.message
          : "";
  return raw.toLowerCase().includes("csrf");
}

async function executeApiRequest<T>(
  path: string,
  options: ApiRequestOptions,
  allowCsrfRetry: boolean,
): Promise<T> {
  if (!apiBaseUrl) {
    throw new Error("Configure VITE_API_BASE_URL para conectar o Portal à API.");
  }

  const { body, idempotencyKey, ...requestOptions } = options;
  const method = (requestOptions.method ?? "GET").toUpperCase();
  const isAuthBypassPath = path.endsWith("/auth/login") || path.endsWith("/auth/logout");
  const headers = new Headers(requestOptions.headers);
  headers.set("Accept", "application/json");
  if (body !== undefined) headers.set("Content-Type", "application/json");
  if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
  if (writeMethods.has(method) && csrfToken && !path.endsWith("/auth/login")) {
    headers.set("X-CSRF-Token", csrfToken);
  }

  const controller = new AbortController();
  let timedOut = false;
  const externalSignal = requestOptions.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new DOMException("Operação cancelada.", "AbortError");
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timeout = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 30_000);
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl.replace(/\/$/, "")}${path}`, {
      ...requestOptions,
      method,
      headers,
      credentials: "include",
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (externalSignal?.aborted) throw error;
    if (timedOut || (error instanceof DOMException && error.name === "AbortError")) {
      throw new Error("A solicitação demorou demais. Verifique a conexão e tente novamente.");
    }
    throw new Error("Não foi possível conectar à API. Confira se o backend está disponível.");
  } finally {
    window.clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }

  if (!response.ok) {
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    // Se a aba ficou suspensa (ex.: iOS Safari) e o token CSRF dessincronizou, renova 1x e repete
    if (
      response.status === 403 &&
      allowCsrfRetry &&
      writeMethods.has(method) &&
      !isAuthBypassPath &&
      !requestOptions.signal?.aborted &&
      isCsrfFailurePayload(payload)
    ) {
      const refreshed = await tryRefreshCsrfToken();
      if (refreshed) {
        return executeApiRequest<T>(path, options, false);
      }
    }
    if (response.status === 401) {
      clearCsrfToken();
      clearRequestCache();
    }
    throw errorFromResponse(response.status, payload);
  }

  if (writeMethods.has(method) && (path.startsWith("/cadastros/") || path.startsWith("/access/"))) {
    clearRequestCache();
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

/** Executa requisição JSON autenticada com proteção CSRF e retry único em falha de CSRF. */
export async function apiRequest<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  return executeApiRequest<T>(path, options, true);
}

/** Baixa arquivo binário protegido (CSV, XLSX ou evidência JPEG) mantendo sessão por cookie. */
export async function apiBlob(
  path: string,
  accept = "text/csv",
  signal?: AbortSignal,
): Promise<Blob> {
  if (!apiBaseUrl) {
    throw new Error("Configure VITE_API_BASE_URL para conectar o Portal à API.");
  }

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      throw new DOMException("Operação cancelada.", "AbortError");
    }
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timeout = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 30_000);

  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl.replace(/\/$/, "")}${path}`, {
      method: "GET",
      credentials: "include",
      headers: { Accept: accept },
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (timedOut || (error instanceof DOMException && error.name === "AbortError")) {
      throw new Error("O download demorou demais. Verifique a conexão e tente novamente.");
    }
    throw new Error("Não foi possível conectar à API. Confira se o backend está disponível.");
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener("abort", onExternalAbort);
  }

  if (!response.ok) {
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (response.status === 401) {
      clearCsrfToken();
      clearRequestCache();
    }
    throw errorFromResponse(response.status, payload);
  }
  return response.blob();
}
