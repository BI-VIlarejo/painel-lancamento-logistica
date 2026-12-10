/**
 * Cliente HTTP dedicado do terminal embarcado no ônibus (`/onibus/terminal/*`).
 *
 * Autentica exclusivamente via cabeçalho `X-Terminal-Token` (sem cookie de usuário humano),
 * diferencia falhas de rede (`TerminalNetworkError`, que acionam fila offline) de
 * revogação do aparelho (`TerminalAuthRevokedError`, que redireciona para pareamento).
 */

import { isDemoMode } from "../../shared/api/apiClient";
import { ApiError, errorFromResponse } from "../../shared/api/apiError";
import { generateUuid } from "../../shared/uuid";
import { FACE_MODEL_VERSION } from "./faceEngine";
import { clearTerminalToken, getTerminalToken } from "./terminalStorage";
import { onibusDemoApi } from "./demoApi";
import type {
  OnibusTerminalABordoItem,
  OnibusTerminalBoardRequest,
  OnibusTerminalBoardResponse,
  OnibusTerminalCloseTripRequest,
  OnibusTerminalCloseTripResponse,
  OnibusTerminalContext,
  OnibusTerminalDriverConfirmResponse,
  OnibusTerminalOpenTripRequest,
  OnibusTerminalPairResponse,
  OnibusTerminalRegisterDriverRequest,
  OnibusTerminalRegisterDriverResponse,
  OnibusTerminalRegisterPassengerRequest,
  OnibusTerminalRegisterPassengerResponse,
  OnibusTerminalSyncItem,
  OnibusTerminalSyncResponse,
  OnibusTerminalUniversalPinAuthResponse,
  OnibusTerminalViagemAberta,
} from "./types";

const configuredBaseUrl = import.meta.env.VITE_API_BASE_URL?.trim();
const apiBaseUrl = isDemoMode ? "" : configuredBaseUrl || (import.meta.env.DEV ? "/api/v1" : "");

export class TerminalNetworkError extends Error {
  constructor(message = "Sem conexão com o servidor.") {
    super(message);
    this.name = "TerminalNetworkError";
  }
}

export class TerminalAuthRevokedError extends Error {
  constructor(message = "Este aparelho foi desconectado ou revogado. Faça o pareamento novamente.") {
    super(message);
    this.name = "TerminalAuthRevokedError";
  }
}

async function terminalFetch<T>(
  path: string,
  options: { method?: string; body?: unknown; requireAuth?: boolean; timeoutMs?: number } = {},
): Promise<T> {
  if (!apiBaseUrl) {
    throw new TerminalNetworkError("URL da API não configurada para o terminal.");
  }

  const requireAuth = options.requireAuth ?? true;
  const token = getTerminalToken();
  if (requireAuth && !token) {
    throw new TerminalAuthRevokedError("Aparelho não pareado.");
  }

  const headers = new Headers();
  headers.set("Accept", "application/json");
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  if (requireAuth && token) headers.set("X-Terminal-Token", token);

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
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
      throw new TerminalNetworkError("Tempo limite de rede excedido.");
    }
    throw new TerminalNetworkError("Sem conexão com a internet no momento.");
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
    if (response.status === 401 && requireAuth) {
      const errCode =
        payload && typeof payload === "object" && "error" in payload
          ? (payload as { error?: { code?: string } }).error?.code
          : undefined;
      if (errCode === "terminal_nao_autorizado") {
        clearTerminalToken();
        throw new TerminalAuthRevokedError();
      }
    }
    throw errorFromResponse(response.status, payload);
  }

  return (await response.json()) as T;
}

// Estado simples em memória/sessionStorage apenas para modo dev:demo
let demoTrip: OnibusTerminalViagemAberta | null = null;
let demoABordo: OnibusTerminalABordoItem[] = [];

export const terminalApi = {
  async pair(codigo: string, versaoModelo = FACE_MODEL_VERSION): Promise<OnibusTerminalPairResponse> {
    if (isDemoMode) {
      const normalized = codigo.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
      if (normalized.length < 6) {
        throw new ApiError("Código de pareamento inválido (em modo demo use qualquer código de 8 caracteres, ex.: DEMO-1234).", 401);
      }
      return {
        token_terminal: `demo-terminal-token-${generateUuid()}`,
        id_terminal: 1,
        codigo_terminal: generateUuid(),
        apelido: "Celular Ônibus 01 (Demo)",
        id_veiculo: 1,
        nome_veiculo: "Ônibus 01 · Frota Vilarejo",
      };
    }
    return terminalFetch<OnibusTerminalPairResponse>("/onibus/terminal/parear", {
      method: "POST",
      requireAuth: false,
      body: { codigo, versao_modelo_facial: versaoModelo },
    });
  },

  async getContexto(): Promise<OnibusTerminalContext> {
    if (isDemoMode) {
      return {
        id_terminal: 1,
        codigo_terminal: "00000000-0000-4000-8000-000000000001",
        apelido: "Celular Ônibus 01 (Demo)",
        id_veiculo: 1,
        nome_veiculo: "Ônibus 01 · Frota Vilarejo",
        viagem_aberta: demoTrip,
        rotas_ativas: [
          { id_rota: 1, nome: "Centro → Empresa · 08:00", sentido_padrao: "ENTRADA", horario_previsto: "08:00", distancia_km: "18.5", pontos: "Rodoviária, Centro, Empresa" },
          { id_rota: 2, nome: "Centro → Empresa · 09:00", sentido_padrao: "ENTRADA", horario_previsto: "09:00", distancia_km: "18.5", pontos: "Rodoviária, Centro, Empresa" },
          { id_rota: 3, nome: "Empresa → Centro · 18:00", sentido_padrao: "SAIDA", horario_previsto: "18:00", distancia_km: "18.5", pontos: "Empresa, Centro, Rodoviária" },
        ],
        configuracao: {
          versao_modelo_facial: FACE_MODEL_VERSION,
          limiar_facial: 0.55,
          margem_facial: 0.08,
          fechamento_automatico_min: 90,
          aviso_encerramento_min: 75,
          max_tentativas_embarque: 3,
          max_tentativas_motorista: 3,
          tempo_leitura_segundos: 8,
        },
        servidor_em: new Date().toISOString(),
      };
    }
    return terminalFetch<OnibusTerminalContext>("/onibus/terminal/contexto");
  },

  async identifyDriverFacial(
    imagensBase64: [string, string],
    versaoModelo = FACE_MODEL_VERSION,
  ): Promise<OnibusTerminalDriverConfirmResponse> {
    if (isDemoMode) {
      return {
        reconhecido: true,
        id_pessoa: 1,
        nome_completo: "Carlos Eduardo Mendes (Demo)",
        metodo: "FACIAL",
        token_motorista: "demo-driver-token-60s",
        expira_em_segundos: 60,
        motivo: null,
      };
    }
    return terminalFetch<OnibusTerminalDriverConfirmResponse>("/onibus/terminal/identificar-motorista", {
      method: "POST",
      body: { imagens_base64: imagensBase64, versao_modelo: versaoModelo },
    });
  },

  async identifyDriverPin(pin: string, matricula?: string): Promise<OnibusTerminalDriverConfirmResponse> {
    if (isDemoMode) {
      if (pin.length < 6) throw new ApiError("PIN inválido.", 401);
      return {
        reconhecido: true,
        id_pessoa: 1,
        nome_completo: matricula ? `Motorista ${matricula.toUpperCase()} (Demo)` : "Motorista Demo",
        metodo: "PIN",
        token_motorista: "demo-driver-token-60s",
        expira_em_segundos: 60,
        motivo: null,
      };
    }
    const body = matricula?.trim() ? { matricula: matricula.trim(), pin } : { pin };
    return terminalFetch<OnibusTerminalDriverConfirmResponse>("/onibus/terminal/motorista-pin", {
      method: "POST",
      body,
    });
  },

  async registerPassenger(
    payload: OnibusTerminalRegisterPassengerRequest,
  ): Promise<OnibusTerminalRegisterPassengerResponse> {
    if (isDemoMode) {
      return {
        id_pessoa: Math.floor(200 + Math.random() * 800),
        codigo_pessoa: generateUuid(),
        nome_completo: payload.nome_completo.trim(),
        matricula: "ONB-0099",
        quantidade_templates: payload.imagens_base64?.length ?? payload.vetores?.length ?? 3,
        termo_lgpd_versao: payload.termo_lgpd_versao ?? "v1.0",
      };
    }
    return terminalFetch<OnibusTerminalRegisterPassengerResponse>("/onibus/terminal/passageiros", {
      method: "POST",
      body: payload,
    });
  },

  async authorizeUniversalDriverRegister(pin: string): Promise<OnibusTerminalUniversalPinAuthResponse> {
    if (isDemoMode) {
      try {
        return await onibusDemoApi.authorizeDemoUniversalDriverPin(pin);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Falha na validação do PIN universal.";
        throw new ApiError(msg, msg.includes("configurado") ? 409 : 401);
      }
    }
    return terminalFetch<OnibusTerminalUniversalPinAuthResponse>("/onibus/terminal/cadastro-motorista/autorizar", {
      method: "POST",
      body: { pin },
    });
  },

  async registerDriver(
    payload: OnibusTerminalRegisterDriverRequest,
  ): Promise<OnibusTerminalRegisterDriverResponse> {
    if (isDemoMode) {
      return onibusDemoApi.registerDemoDriver(payload);
    }
    return terminalFetch<OnibusTerminalRegisterDriverResponse>("/onibus/terminal/motoristas", {
      method: "POST",
      body: payload,
    });
  },

  async openTrip(payload: OnibusTerminalOpenTripRequest): Promise<OnibusTerminalViagemAberta> {
    if (isDemoMode) {
      const now = new Date();
      demoABordo = [];
      demoTrip = {
        id_viagem: 1,
        codigo_viagem: generateUuid(),
        id_rota: payload.id_rota,
        nome_rota: payload.id_rota === 3 ? "Empresa → Centro · 18:00" : "Centro → Empresa · 08:00",
        sentido: payload.sentido,
        id_pessoa_motorista: 1,
        nome_motorista: "Carlos Eduardo Mendes",
        abertura_por: "FACIAL",
        iniciada_em: now.toISOString(),
        fecha_automatico_em: new Date(now.getTime() + 90 * 60_000).toISOString(),
        a_bordo_count: 0,
        pendentes_count: 0,
      };
      return demoTrip;
    }
    return terminalFetch<OnibusTerminalViagemAberta>("/onibus/terminal/viagens", {
      method: "POST",
      body: payload,
    });
  },

  async board(payload: OnibusTerminalBoardRequest): Promise<OnibusTerminalBoardResponse> {
    if (isDemoMode) {
      const nowIso = new Date().toISOString();
      const idx = demoABordo.length + 1;
      const item: OnibusTerminalABordoItem = {
        codigo_embarque: generateUuid(),
        id_pessoa: 100 + idx,
        nome_completo: `Colaborador Demo ${idx}`,
        matricula: `COL-${100 + idx}`,
        embarque_em: nowIso,
        origem: "FACIAL",
        registrado_offline: false,
      };
      demoABordo = [item, ...demoABordo];
      if (demoTrip) demoTrip = { ...demoTrip, a_bordo_count: demoABordo.length };
      return {
        status: "REGISTRADO",
        codigo_embarque: item.codigo_embarque,
        id_pessoa: item.id_pessoa,
        nome_completo: item.nome_completo,
        embarque_em: nowIso,
        a_bordo_count: demoABordo.length,
        fechou_embarque_anterior: false,
      };
    }
    return terminalFetch<OnibusTerminalBoardResponse>("/onibus/terminal/embarques", {
      method: "POST",
      body: payload,
    });
  },

  async listABordo(): Promise<OnibusTerminalABordoItem[]> {
    if (isDemoMode) return demoABordo;
    return terminalFetch<OnibusTerminalABordoItem[]>("/onibus/terminal/a-bordo");
  },

  async closeTrip(payload: OnibusTerminalCloseTripRequest): Promise<OnibusTerminalCloseTripResponse> {
    if (isDemoMode) {
      const now = new Date();
      const total = demoABordo.length;
      const started = demoTrip?.iniciada_em ?? now.toISOString();
      demoTrip = null;
      demoABordo = [];
      return {
        codigo_viagem: generateUuid(),
        iniciada_em: started,
        encerrada_em: now.toISOString(),
        duracao_minutos: 25,
        total_passageiros: total,
        pendentes_count: 0,
        distancia_km: "18.5",
      };
    }
    return terminalFetch<OnibusTerminalCloseTripResponse>("/onibus/terminal/viagens/atual/encerrar", {
      method: "POST",
      body: payload,
    });
  },

  async syncOffline(itens: OnibusTerminalSyncItem[]): Promise<OnibusTerminalSyncResponse> {
    if (isDemoMode) {
      return {
        processados: itens.length,
        ja_processados: 0,
        recusados: 0,
        itens: itens.map((item) => ({
          chave_idempotencia: item.chave_idempotencia,
          tipo: item.tipo,
          status: "PROCESSADO",
          codigo_erro: null,
          mensagem: null,
        })),
      };
    }
    return terminalFetch<OnibusTerminalSyncResponse>("/onibus/terminal/sincronizar", {
      method: "POST",
      body: { itens },
      timeoutMs: 35_000,
    });
  },
};
