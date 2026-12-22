/**
 * Cliente HTTP isolado da página dedicada dos gestores (`/onibus/cadastro`).
 *
 * Autentica exclusivamente pelo cabeçalho `X-Convite-Token` (sem sessão do Portal nem CSRF)
 * e distingue falhas momentâneas de rede de links revogados/expirados (`ConviteInvalidoError`).
 */

import { isDemoMode } from "../../shared/api/apiClient";
import { ApiError, errorFromResponse } from "../../shared/api/apiError";
import { generateUuid } from "../../shared/uuid";
import { FACE_MODEL_VERSION } from "./faceEngine";
import type {
  OnibusCadastroGestorContext,
  OnibusCadastroGestorPessoaRequest,
  OnibusCadastroGestorPessoaResponse,
} from "./types";

const configuredBaseUrl = import.meta.env.VITE_API_BASE_URL?.trim();
const apiBaseUrl = isDemoMode ? "" : configuredBaseUrl || (import.meta.env.DEV ? "/api/v1" : "");

export class GestorNetworkError extends Error {
  constructor(message = "Sem conexão com o servidor. Confira a internet e tente novamente.") {
    super(message);
    this.name = "GestorNetworkError";
  }
}

export class ConviteInvalidoError extends Error {
  constructor(message = "Este link de cadastro foi encerrado ou expirou. Solicite um novo link ao RH.") {
    super(message);
    this.name = "ConviteInvalidoError";
  }
}

async function gestorFetch<T>(
  path: string,
  token: string,
  options: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  if (!apiBaseUrl) {
    throw new GestorNetworkError("URL da API não configurada para este link.");
  }

  const cleanToken = token.trim();
  if (!cleanToken) {
    throw new ConviteInvalidoError("Link de cadastro incompleto. Abra novamente o link enviado pelo RH.");
  }

  const headers = new Headers();
  headers.set("Accept", "application/json");
  headers.set("X-Convite-Token", cleanToken);
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), options.timeoutMs ?? 35_000);
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl.replace(/\/$/, "")}${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
  } catch (err: unknown) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new GestorNetworkError("A conexão demorou muito para responder. Tente novamente.");
    }
    throw new GestorNetworkError("Sem conexão com a internet no momento.");
  } finally {
    window.clearTimeout(timeout);
  }

  if (!response.ok) {
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const apiErr = errorFromResponse(response.status, payload);
    if (response.status === 401) {
      throw new ConviteInvalidoError(apiErr.message);
    }
    throw apiErr;
  }

  return (await response.json()) as T;
}

let demoAutoSeq = 1;

export const gestorCadastroApi = {
  async getContexto(token: string): Promise<OnibusCadastroGestorContext> {
    if (isDemoMode) {
      if (!token.trim()) {
        throw new ConviteInvalidoError("Link de demonstração inválido.");
      }
      return {
        nome_gestor: "Gestor Demonstração",
        setor_trabalho: "Loja Macaé",
        setor_travado: true,
        id_rota_padrao: 1,
        nome_rota_padrao: "Centro → Empresa · 07:30",
        expira_em: null,
        rotas: [
          {
            id_rota: 1,
            nome: "Centro → Empresa · 07:30",
            sentido_padrao: "ENTRADA",
            horario_previsto: "07:30",
            distancia_km: "14.2",
            pontos: "Centro · Praça",
          },
          {
            id_rota: 2,
            nome: "Empresa → Centro · 18:00",
            sentido_padrao: "SAIDA",
            horario_previsto: "18:00",
            distancia_km: "14.2",
            pontos: "Centro · Praça",
          },
        ],
        versao_modelo_facial: FACE_MODEL_VERSION,
        termo_lgpd_versao_padrao: "v1.0",
      };
    }
    return gestorFetch<OnibusCadastroGestorContext>("/onibus/cadastro-gestor/contexto", token);
  },

  async registerPessoa(
    token: string,
    payload: OnibusCadastroGestorPessoaRequest,
  ): Promise<OnibusCadastroGestorPessoaResponse> {
    if (isDemoMode) {
      if (!payload.nome_completo.trim()) {
        throw new ApiError("Informe o nome completo do colaborador.", 422);
      }
      const nextSeq = String(demoAutoSeq++).padStart(4, "0");
      return {
        id_pessoa: 900 + demoAutoSeq,
        codigo_pessoa: generateUuid(),
        nome_completo: payload.nome_completo.trim(),
        matricula: payload.matricula?.trim().toUpperCase() || `ONB-${nextSeq}`,
        setor_trabalho: payload.setor_trabalho?.trim() || "Loja Macaé",
        id_rota_habitual: payload.id_rota_habitual ?? null,
        nome_rota_habitual: payload.id_rota_habitual === 1 ? "Centro → Empresa · 07:30" : null,
        quantidade_templates: payload.imagens_base64.length,
        termo_lgpd_versao: payload.termo_lgpd_versao,
      };
    }
    return gestorFetch<OnibusCadastroGestorPessoaResponse>(
      "/onibus/cadastro-gestor/pessoas",
      token,
      {
        method: "POST",
        body: payload,
        timeoutMs: 40_000,
      },
    );
  },
};
