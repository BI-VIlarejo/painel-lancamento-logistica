/**
 * Implementação de demonstração (em `sessionStorage`) do módulo Controle do Ônibus.
 *
 * Utilizada exclusivamente quando `VITE_DEMO_MODE=true` para permitir navegação,
 * cadastros, PIN universal, pareamento e métricas sem depender da API real.
 */

import { generateUuid } from "../../shared/uuid";
import type {
  OnibusBiometriaRecusaRequest,
  OnibusBiometriaTesteRequest,
  OnibusBiometriaTesteResponse,
  OnibusBiometriaUpsertRequest,
  OnibusConviteGestor,
  OnibusConviteGestorCreate,
  OnibusConviteGestorEmitido,
  OnibusGestaoCloseTripRequest,
  OnibusGestaoOpenTripRequest,
  OnibusIndicadorEmbarqueFilters,
  OnibusIndicadorEmbarquePage,
  OnibusIndicadoresFilters,
  OnibusIndicadoresResponse,
  OnibusMetricasFilters,
  OnibusMetricasReconhecimentoResponse,
  OnibusPainelResponse,
  OnibusPairingCodeResponse,
  OnibusPendenciaDescartarRequest,
  OnibusPendenciaItem,
  OnibusPendenciaListFilters,
  OnibusPendenciaPage,
  OnibusPendenciaRegistrarRequest,
  OnibusPessoa,
  OnibusPessoaCreate,
  OnibusPessoaCsvImportRequest,
  OnibusPessoaCsvImportResponse,
  OnibusPessoaCsvRowResult,
  OnibusPessoaEmbarquePage,
  OnibusPessoaListFilters,
  OnibusPessoaPage,
  OnibusPessoaPinInput,
  OnibusPessoaSearchItem,
  OnibusPessoaUpdate,
  OnibusPessoaUsoFilters,
  OnibusPessoaUsoPage,
  OnibusRegistroManualAvulsoRequest,
  OnibusRegistroManualResponse,
  OnibusRota,
  OnibusRotaCreate,
  OnibusRotaUpdate,
  OnibusTentativaListFilters,
  OnibusTerminal,
  OnibusTerminalCreate,
  OnibusTerminalRegisterDriverRequest,
  OnibusTerminalRegisterDriverResponse,
  OnibusTerminalUniversalPinAuthResponse,
  OnibusTerminalUpdate,
  OnibusUniversalCadastroPinStatus,
  OnibusVeiculo,
  OnibusVeiculoCreate,
  OnibusVeiculoUpdate,
  OnibusViagemDetailResponse,
  OnibusViagemListFilters,
  OnibusViagemPage,
  OnibusViagemSummaryItem,
  OnibusViagemTrajetoResponse,
} from "./types";

const DEMO_ONIBUS_KEY = "lancamento-logistica:demo-onibus-v1";
const PAIRING_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

type DemoOnibusState = {
  veiculos: OnibusVeiculo[];
  rotas: OnibusRota[];
  terminais: OnibusTerminal[];
  pessoas: OnibusPessoa[];
  templates?: Record<number, number[][]>;
  universalCadastroPin?: string | null;
  universalCadastroPinAtualizadoEm?: string | null;
  universalCadastroPinAtualizadoPor?: string | null;
  convitesGestor?: OnibusConviteGestor[];
  conviteSeq?: number;
};

const pause = () => new Promise<void>((resolve) => window.setTimeout(resolve, 120));
const uuid = () => generateUuid();
const nowIso = () => new Date().toISOString();

function todayIsoBrDemo(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function cleanPlate(value?: string | null): string | null {
  if (!value) return null;
  const compact = value.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (!compact) return null;
  if (!/^[A-Z0-9]{7}$/.test(compact)) {
    throw new Error("Placa inválida. Informe 7 caracteres alfanuméricos (ex.: ABC1D23).");
  }
  return compact;
}

function initialState(): DemoOnibusState {
  const created = "2026-12-01T11:00:00Z";
  return {
    veiculos: [
      {
        id_veiculo: 1,
        codigo_veiculo: uuid(),
        nome: "Ônibus 01 · Frota Vilarejo",
        placa: "RJV4E12",
        capacidade: 44,
        ativo: true,
        criado_em: created,
        atualizado_em: created,
      },
    ],
    rotas: [
      {
        id_rota: 1,
        codigo_rota: uuid(),
        nome: "Centro → Empresa · 08:00",
        sentido_padrao: "ENTRADA",
        pontos: "Rodoviária, Centro, Trevo, Empresa",
        horario_previsto: "08:00",
        distancia_km: "18.5",
        ativo: true,
        criado_em: created,
        atualizado_em: created,
      },
      {
        id_rota: 2,
        codigo_rota: uuid(),
        nome: "Centro → Empresa · 09:00",
        sentido_padrao: "ENTRADA",
        pontos: "Rodoviária, Centro, Trevo, Empresa",
        horario_previsto: "09:00",
        distancia_km: "18.5",
        ativo: true,
        criado_em: created,
        atualizado_em: created,
      },
      {
        id_rota: 3,
        codigo_rota: uuid(),
        nome: "Empresa → Centro · 18:00",
        sentido_padrao: "SAIDA",
        pontos: "Empresa, Trevo, Centro, Rodoviária",
        horario_previsto: "18:00",
        distancia_km: "18.5",
        ativo: true,
        criado_em: created,
        atualizado_em: created,
      },
    ],
    terminais: [
      {
        id_terminal: 1,
        codigo_terminal: uuid(),
        id_veiculo: 1,
        nome_veiculo: "Ônibus 01 · Frota Vilarejo",
        apelido: "Celular Ônibus 01 (Fixo)",
        pareado: false,
        pareado_em: null,
        possui_codigo_pareamento: false,
        pareamento_expira_em: null,
        ultimo_contato_em: null,
        versao_modelo_facial: null,
        ativo: true,
        criado_em: created,
        atualizado_em: created,
      },
      {
        id_terminal: 2,
        codigo_terminal: uuid(),
        id_veiculo: null,
        nome_veiculo: null,
        apelido: "Celular Reserva (Garagem)",
        pareado: false,
        pareado_em: null,
        possui_codigo_pareamento: false,
        pareamento_expira_em: null,
        ultimo_contato_em: null,
        versao_modelo_facial: null,
        ativo: true,
        criado_em: created,
        atualizado_em: created,
      },
    ],
    universalCadastroPin: "123456",
    universalCadastroPinAtualizadoEm: created,
    universalCadastroPinAtualizadoPor: "RH Demo",
    pessoas: [
      {
        id_pessoa: 1,
        codigo_pessoa: uuid(),
        nome_completo: "Carlos Eduardo Mendes",
        matricula: "MOT-001",
        setor_trabalho: "Transporte",
        eh_passageiro: false,
        eh_motorista: true,
        possui_pin: true,
        id_rota_habitual: 1,
        nome_rota_habitual: "Centro → Empresa · 08:00",
        biometria_situacao: "PENDENTE",
        quantidade_templates: 0,
        termo_lgpd_versao: null,
        termo_lgpd_registrado_em: null,
        ativo: true,
        criado_em: created,
        atualizado_em: created,
      },
      {
        id_pessoa: 2,
        codigo_pessoa: uuid(),
        nome_completo: "Ana Paula Ferreira",
        matricula: "COL-101",
        setor_trabalho: "Expedição",
        eh_passageiro: true,
        eh_motorista: false,
        possui_pin: false,
        id_rota_habitual: 1,
        nome_rota_habitual: "Centro → Empresa · 08:00",
        biometria_situacao: "PENDENTE",
        quantidade_templates: 0,
        termo_lgpd_versao: null,
        termo_lgpd_registrado_em: null,
        ativo: true,
        criado_em: created,
        atualizado_em: created,
      },
      {
        id_pessoa: 3,
        codigo_pessoa: uuid(),
        nome_completo: "Lucas Henrique Rocha",
        matricula: "COL-102",
        setor_trabalho: "Estoque",
        eh_passageiro: true,
        eh_motorista: false,
        possui_pin: false,
        id_rota_habitual: 2,
        nome_rota_habitual: "Centro → Empresa · 09:00",
        biometria_situacao: "PENDENTE",
        quantidade_templates: 0,
        termo_lgpd_versao: null,
        termo_lgpd_registrado_em: null,
        ativo: true,
        criado_em: created,
        atualizado_em: created,
      },
    ],
  };
}

function readState(): DemoOnibusState {
  const raw = window.sessionStorage.getItem(DEMO_ONIBUS_KEY);
  if (!raw) {
    const seed = initialState();
    window.sessionStorage.setItem(DEMO_ONIBUS_KEY, JSON.stringify(seed));
    return seed;
  }
  try {
    return JSON.parse(raw) as DemoOnibusState;
  } catch {
    const seed = initialState();
    window.sessionStorage.setItem(DEMO_ONIBUS_KEY, JSON.stringify(seed));
    return seed;
  }
}

function writeState(state: DemoOnibusState): void {
  window.sessionStorage.setItem(DEMO_ONIBUS_KEY, JSON.stringify(state));
}

function nextId<T extends Record<string, unknown>>(items: T[], key: keyof T): number {
  return items.reduce((max, item) => Math.max(max, Number(item[key] ?? 0)), 0) + 1;
}

export const onibusDemoApi = {
  async listVeiculos(ativo?: boolean): Promise<OnibusVeiculo[]> {
    await pause();
    const state = readState();
    return state.veiculos
      .filter((item) => ativo === undefined || item.ativo === ativo)
      .sort((a, b) => Number(b.ativo) - Number(a.ativo) || a.nome.localeCompare(b.nome, "pt-BR"));
  },

  async createVeiculo(payload: OnibusVeiculoCreate): Promise<OnibusVeiculo> {
    await pause();
    const state = readState();
    const nome = payload.nome.trim().replace(/\s+/g, " ");
    const placa = cleanPlate(payload.placa);
    if (state.veiculos.some((v) => v.nome.toLowerCase() === nome.toLowerCase())) {
      throw new Error("Já existe um ônibus cadastrado com esse nome.");
    }
    if (placa && state.veiculos.some((v) => v.placa === placa)) {
      throw new Error("Já existe um ônibus cadastrado com essa placa.");
    }
    const now = nowIso();
    const item: OnibusVeiculo = {
      id_veiculo: nextId(state.veiculos, "id_veiculo"),
      codigo_veiculo: uuid(),
      nome,
      placa,
      capacidade: payload.capacidade ?? null,
      ativo: true,
      criado_em: now,
      atualizado_em: now,
    };
    state.veiculos.push(item);
    writeState(state);
    return item;
  },

  async updateVeiculo(id: number, payload: OnibusVeiculoUpdate): Promise<OnibusVeiculo> {
    await pause();
    const state = readState();
    const item = state.veiculos.find((v) => v.id_veiculo === id);
    if (!item) throw new Error("Ônibus não encontrado.");
    if (payload.nome !== undefined) {
      const nome = payload.nome.trim().replace(/\s+/g, " ");
      if (state.veiculos.some((v) => v.id_veiculo !== id && v.nome.toLowerCase() === nome.toLowerCase())) {
        throw new Error("Já existe outro ônibus cadastrado com esse nome.");
      }
      item.nome = nome;
      state.terminais.forEach((t) => {
        if (t.id_veiculo === id) t.nome_veiculo = nome;
      });
    }
    if ("placa" in payload) {
      const placa = cleanPlate(payload.placa);
      if (placa && state.veiculos.some((v) => v.id_veiculo !== id && v.placa === placa)) {
        throw new Error("Já existe outro ônibus cadastrado com essa placa.");
      }
      if (placa !== item.placa) {
        item.cobli_vehicle_id = null;
        item.cobli_device_id = null;
      }
      item.placa = placa;
    }
    if ("capacidade" in payload) item.capacidade = payload.capacidade ?? null;
    if (payload.ativo !== undefined) item.ativo = payload.ativo;
    item.atualizado_em = nowIso();
    writeState(state);
    return item;
  },

  async syncVeiculoCobli(id: number): Promise<OnibusVeiculo> {
    await pause();
    const state = readState();
    const item = state.veiculos.find((v) => v.id_veiculo === id);
    if (!item) throw new Error("Ônibus não encontrado.");
    item.cobli_vehicle_id = "demo-cobli-vehicle-01";
    item.cobli_device_id = "350424061493514";
    item.atualizado_em = nowIso();
    writeState(state);
    return item;
  },

  async listRotas(ativo?: boolean): Promise<OnibusRota[]> {
    await pause();
    const state = readState();
    return state.rotas
      .filter((item) => ativo === undefined || item.ativo === ativo)
      .sort((a, b) =>
        Number(b.ativo) - Number(a.ativo)
        || (a.horario_previsto ?? "99:99").localeCompare(b.horario_previsto ?? "99:99")
        || a.nome.localeCompare(b.nome, "pt-BR"),
      );
  },

  async createRota(payload: OnibusRotaCreate): Promise<OnibusRota> {
    await pause();
    const state = readState();
    const nome = payload.nome.trim().replace(/\s+/g, " ");
    if (state.rotas.some((r) => r.nome.toLowerCase() === nome.toLowerCase())) {
      throw new Error("Já existe uma rota cadastrada com esse nome.");
    }
    const now = nowIso();
    const item: OnibusRota = {
      id_rota: nextId(state.rotas, "id_rota"),
      codigo_rota: uuid(),
      nome,
      sentido_padrao: payload.sentido_padrao,
      pontos: payload.pontos?.trim() || null,
      horario_previsto: payload.horario_previsto?.trim() || null,
      distancia_km: Number(payload.distancia_km).toFixed(1),
      ativo: true,
      criado_em: now,
      atualizado_em: now,
    };
    state.rotas.push(item);
    writeState(state);
    return item;
  },

  async updateRota(id: number, payload: OnibusRotaUpdate): Promise<OnibusRota> {
    await pause();
    const state = readState();
    const item = state.rotas.find((r) => r.id_rota === id);
    if (!item) throw new Error("Rota não encontrada.");
    if (payload.nome !== undefined) {
      const nome = payload.nome.trim().replace(/\s+/g, " ");
      if (state.rotas.some((r) => r.id_rota !== id && r.nome.toLowerCase() === nome.toLowerCase())) {
        throw new Error("Já existe outra rota cadastrada com esse nome.");
      }
      item.nome = nome;
      state.pessoas.forEach((p) => {
        if (p.id_rota_habitual === id) p.nome_rota_habitual = nome;
      });
    }
    if (payload.sentido_padrao !== undefined) item.sentido_padrao = payload.sentido_padrao;
    if ("pontos" in payload) item.pontos = payload.pontos?.trim() || null;
    if ("horario_previsto" in payload) item.horario_previsto = payload.horario_previsto?.trim() || null;
    if (payload.distancia_km !== undefined) item.distancia_km = Number(payload.distancia_km).toFixed(1);
    if (payload.ativo !== undefined) item.ativo = payload.ativo;
    item.atualizado_em = nowIso();
    writeState(state);
    return item;
  },

  async listTerminais(ativo?: boolean): Promise<OnibusTerminal[]> {
    await pause();
    const state = readState();
    return state.terminais
      .filter((item) => ativo === undefined || item.ativo === ativo)
      .sort((a, b) => Number(b.ativo) - Number(a.ativo) || a.apelido.localeCompare(b.apelido, "pt-BR"));
  },

  async createTerminal(payload: OnibusTerminalCreate): Promise<OnibusTerminal> {
    await pause();
    const state = readState();
    const apelido = payload.apelido.trim().replace(/\s+/g, " ");
    if (state.terminais.some((t) => t.apelido.toLowerCase() === apelido.toLowerCase())) {
      throw new Error("Já existe um terminal cadastrado com esse apelido.");
    }
    const bus = payload.id_veiculo ? state.veiculos.find((v) => v.id_veiculo === payload.id_veiculo) : null;
    const now = nowIso();
    const item: OnibusTerminal = {
      id_terminal: nextId(state.terminais, "id_terminal"),
      codigo_terminal: uuid(),
      id_veiculo: bus?.id_veiculo ?? null,
      nome_veiculo: bus?.nome ?? null,
      apelido,
      pareado: false,
      pareado_em: null,
      possui_codigo_pareamento: false,
      pareamento_expira_em: null,
      ultimo_contato_em: null,
      versao_modelo_facial: null,
      ativo: true,
      criado_em: now,
      atualizado_em: now,
    };
    state.terminais.push(item);
    writeState(state);
    return item;
  },

  async updateTerminal(id: number, payload: OnibusTerminalUpdate): Promise<OnibusTerminal> {
    await pause();
    const state = readState();
    const item = state.terminais.find((t) => t.id_terminal === id);
    if (!item) throw new Error("Terminal não encontrado.");
    if (payload.apelido !== undefined) {
      const apelido = payload.apelido.trim().replace(/\s+/g, " ");
      if (state.terminais.some((t) => t.id_terminal !== id && t.apelido.toLowerCase() === apelido.toLowerCase())) {
        throw new Error("Já existe outro terminal com esse apelido.");
      }
      item.apelido = apelido;
    }
    if ("id_veiculo" in payload) {
      const bus = payload.id_veiculo ? state.veiculos.find((v) => v.id_veiculo === payload.id_veiculo) : null;
      item.id_veiculo = bus?.id_veiculo ?? null;
      item.nome_veiculo = bus?.nome ?? null;
    }
    if (payload.ativo !== undefined) {
      if (item.ativo && !payload.ativo) {
        item.pareado = false;
        item.possui_codigo_pareamento = false;
        item.pareamento_expira_em = null;
      }
      item.ativo = payload.ativo;
    }
    item.atualizado_em = nowIso();
    writeState(state);
    return item;
  },

  async generatePairingCode(id: number): Promise<OnibusPairingCodeResponse> {
    await pause();
    const state = readState();
    const item = state.terminais.find((t) => t.id_terminal === id);
    if (!item) throw new Error("Terminal não encontrado.");
    if (!item.ativo) throw new Error("Reative o terminal antes de gerar um código de pareamento.");
    const chars = Array.from({ length: 8 }, () => PAIRING_ALPHABET[Math.floor(Math.random() * PAIRING_ALPHABET.length)]).join("");
    const code = `${chars.slice(0, 4)}-${chars.slice(4)}`;
    item.possui_codigo_pareamento = true;
    item.pareamento_expira_em = null;
    item.atualizado_em = nowIso();
    writeState(state);
    return {
      id_terminal: item.id_terminal,
      codigo_terminal: item.codigo_terminal,
      apelido: item.apelido,
      codigo_pareamento: code,
      expira_em: null,
      reutilizavel: true,
    };
  },

  async getUniversalCadastroPinStatus(): Promise<OnibusUniversalCadastroPinStatus> {
    await pause();
    const state = readState();
    const configured = Boolean(state.universalCadastroPin);
    return {
      disponivel: true,
      configurado: configured,
      atualizado_em: state.universalCadastroPinAtualizadoEm ?? null,
      atualizado_por_nome: state.universalCadastroPinAtualizadoPor ?? null,
    };
  },

  async setUniversalCadastroPin(payload: OnibusPessoaPinInput): Promise<OnibusUniversalCadastroPinStatus> {
    await pause();
    const cleaned = payload.pin.trim();
    if (!/^[0-9]{6,8}$/.test(cleaned)) {
      throw new Error("O PIN universal deve conter de 6 a 8 dígitos numéricos.");
    }
    const state = readState();
    const now = nowIso();
    state.universalCadastroPin = cleaned;
    state.universalCadastroPinAtualizadoEm = now;
    state.universalCadastroPinAtualizadoPor = "Usuário Demo (RH)";
    writeState(state);
    return {
      disponivel: true,
      configurado: true,
      atualizado_em: now,
      atualizado_por_nome: "Usuário Demo (RH)",
    };
  },

  async clearUniversalCadastroPin(): Promise<OnibusUniversalCadastroPinStatus> {
    await pause();
    const state = readState();
    const now = nowIso();
    state.universalCadastroPin = null;
    state.universalCadastroPinAtualizadoEm = now;
    state.universalCadastroPinAtualizadoPor = "Usuário Demo (RH)";
    writeState(state);
    return {
      disponivel: true,
      configurado: false,
      atualizado_em: now,
      atualizado_por_nome: "Usuário Demo (RH)",
    };
  },

  async authorizeDemoUniversalDriverPin(pin: string): Promise<OnibusTerminalUniversalPinAuthResponse> {
    await pause();
    const state = readState();
    const configuredPin = state.universalCadastroPin;
    if (!configuredPin) {
      throw new Error("PIN universal de cadastro de motorista ainda não foi configurado pelo RH.");
    }
    if (pin.trim() !== configuredPin) {
      throw new Error("PIN universal de cadastro incorreto.");
    }
    return {
      autorizado: true,
      token_autorizacao: "demo-universal-driver-reg-token",
      expira_em_segundos: 300,
    };
  },

  async registerDemoDriver(
    payload: OnibusTerminalRegisterDriverRequest,
  ): Promise<OnibusTerminalRegisterDriverResponse> {
    await pause();
    const state = readState();
    const nextId = state.pessoas.reduce((max, item) => Math.max(max, item.id_pessoa), 0) + 1;
    const now = nowIso();
    const matricula = `ONB-${String(nextId).padStart(4, "0")}`;
    const hasPin = Boolean(payload.pin && /^[0-9]{6,8}$/.test(payload.pin.trim()));
    const sampleCount = payload.imagens_base64?.length ?? payload.vetores?.length ?? 3;
    const person: OnibusPessoa = {
      id_pessoa: nextId,
      codigo_pessoa: uuid(),
      nome_completo: payload.nome_completo.trim(),
      matricula,
      setor_trabalho: null,
      eh_passageiro: Boolean(payload.eh_passageiro),
      eh_motorista: true,
      possui_pin: hasPin,
      id_rota_habitual: null,
      nome_rota_habitual: null,
      biometria_situacao: "CADASTRADA",
      quantidade_templates: sampleCount,
      termo_lgpd_versao: payload.termo_lgpd_versao ?? "v1.0",
      termo_lgpd_registrado_em: now,
      ativo: true,
      criado_em: now,
      atualizado_em: now,
    };
    state.pessoas = [person, ...state.pessoas];
    if (payload.vetores) {
      state.templates = { ...(state.templates ?? {}), [nextId]: payload.vetores };
    }
    writeState(state);
    return {
      id_pessoa: person.id_pessoa,
      codigo_pessoa: person.codigo_pessoa,
      nome_completo: person.nome_completo,
      matricula: person.matricula,
      eh_passageiro: person.eh_passageiro,
      possui_pin: person.possui_pin,
      quantidade_templates: person.quantidade_templates,
      termo_lgpd_versao: person.termo_lgpd_versao ?? "v1.0",
    };
  },

  async listPessoas(filters: OnibusPessoaListFilters = {}): Promise<OnibusPessoaPage> {
    await pause();
    const state = readState();
    const search = filters.busca?.trim().toLowerCase() ?? "";
    const filtered = state.pessoas
      .filter((p) => filters.ativo === undefined || p.ativo === filters.ativo)
      .filter((p) => {
        if (filters.papel === "PASSAGEIRO") return p.eh_passageiro;
        if (filters.papel === "MOTORISTA") return p.eh_motorista;
        return true;
      })
      .filter((p) => !filters.biometria_situacao || p.biometria_situacao === filters.biometria_situacao)
      .filter((p) =>
        !search
        || p.nome_completo.toLowerCase().includes(search)
        || p.matricula.toLowerCase().includes(search)
        || (p.setor_trabalho ?? "").toLowerCase().includes(search),
      )
      .sort((a, b) => Number(b.ativo) - Number(a.ativo) || a.nome_completo.localeCompare(b.nome_completo, "pt-BR"));
    const offset = filters.offset ?? 0;
    const limit = filters.limit ?? 50;
    return {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
      limit,
      offset,
    };
  },

  async createPessoa(payload: OnibusPessoaCreate): Promise<OnibusPessoa> {
    await pause();
    const state = readState();
    const provided = payload.matricula?.trim().replace(/\s+/g, " ").toUpperCase() ?? "";
    let matricula = provided;
    if (!matricula) {
      let maxNum = 0;
      for (const p of state.pessoas) {
        if (p.matricula.startsWith("ONB-")) {
          const suffix = Number(p.matricula.slice(4));
          if (Number.isInteger(suffix) && suffix > maxNum) maxNum = suffix;
        }
      }
      matricula = `ONB-${String(maxNum + 1).padStart(4, "0")}`;
    }
    if (!payload.eh_passageiro && !payload.eh_motorista) {
      throw new Error("A pessoa deve ser passageiro, motorista ou ambos.");
    }
    if (state.pessoas.some((p) => p.matricula === matricula)) {
      throw new Error("Já existe um colaborador cadastrado com essa matrícula.");
    }
    const rota = payload.id_rota_habitual
      ? state.rotas.find((r) => r.id_rota === payload.id_rota_habitual)
      : null;
    const now = nowIso();
    const item: OnibusPessoa = {
      id_pessoa: nextId(state.pessoas, "id_pessoa"),
      codigo_pessoa: uuid(),
      nome_completo: payload.nome_completo.trim().replace(/\s+/g, " "),
      matricula,
      setor_trabalho: payload.setor_trabalho?.trim() || null,
      eh_passageiro: payload.eh_passageiro,
      eh_motorista: payload.eh_motorista,
      possui_pin: false,
      id_rota_habitual: rota?.id_rota ?? null,
      nome_rota_habitual: rota?.nome ?? null,
      biometria_situacao: "PENDENTE",
      quantidade_templates: 0,
      termo_lgpd_versao: null,
      termo_lgpd_registrado_em: null,
      ativo: true,
      criado_em: now,
      atualizado_em: now,
    };
    state.pessoas.push(item);
    writeState(state);
    return item;
  },

  async updatePessoa(id: number, payload: OnibusPessoaUpdate): Promise<OnibusPessoa> {
    await pause();
    const state = readState();
    const item = state.pessoas.find((p) => p.id_pessoa === id);
    if (!item) throw new Error("Colaborador não encontrado.");

    const nextPassenger = payload.eh_passageiro ?? item.eh_passageiro;
    const nextDriver = payload.eh_motorista ?? item.eh_motorista;
    if (!nextPassenger && !nextDriver) {
      throw new Error("A pessoa deve permanecer como passageiro, motorista ou ambos.");
    }
    if (payload.matricula !== undefined) {
      const matricula = payload.matricula.trim().replace(/\s+/g, " ").toUpperCase();
      if (state.pessoas.some((p) => p.id_pessoa !== id && p.matricula === matricula)) {
        throw new Error("Já existe outro cadastro com essa matrícula.");
      }
      item.matricula = matricula;
    }
    if (payload.nome_completo !== undefined) item.nome_completo = payload.nome_completo.trim().replace(/\s+/g, " ");
    if ("setor_trabalho" in payload) item.setor_trabalho = payload.setor_trabalho?.trim() || null;
    if ("id_rota_habitual" in payload) {
      const rota = payload.id_rota_habitual ? state.rotas.find((r) => r.id_rota === payload.id_rota_habitual) : null;
      item.id_rota_habitual = rota?.id_rota ?? null;
      item.nome_rota_habitual = rota?.nome ?? null;
    }
    item.eh_passageiro = nextPassenger;
    item.eh_motorista = nextDriver;
    if (!nextDriver) item.possui_pin = false;
    if (payload.ativo !== undefined) {
      if (item.ativo && !payload.ativo) {
        item.quantidade_templates = 0;
        item.biometria_situacao = "PENDENTE";
      }
      item.ativo = payload.ativo;
    }
    item.atualizado_em = nowIso();
    writeState(state);
    return item;
  },

  async setDriverPin(id: number, payload: OnibusPessoaPinInput): Promise<OnibusPessoa> {
    await pause();
    if (!/^[0-9]{6,8}$/.test(payload.pin.trim())) {
      throw new Error("O PIN do motorista deve conter de 6 a 8 dígitos numéricos.");
    }
    const state = readState();
    const item = state.pessoas.find((p) => p.id_pessoa === id);
    if (!item) throw new Error("Colaborador não encontrado.");
    if (!item.ativo) throw new Error("Não é possível definir PIN para um motorista inativo.");
    if (!item.eh_motorista) throw new Error("Apenas pessoas marcadas como motorista podem ter PIN.");
    item.possui_pin = true;
    item.atualizado_em = nowIso();
    writeState(state);
    return item;
  },

  async importPessoasCsv(payload: OnibusPessoaCsvImportRequest): Promise<OnibusPessoaCsvImportResponse> {
    await pause();
    const state = readState();
    const seen = new Set<string>();
    const dupes = new Set<string>();
    const normalized = payload.itens.map((row) => {
      const matricula = row.matricula.trim().replace(/\s+/g, " ").toUpperCase();
      if (matricula) {
        if (seen.has(matricula)) dupes.add(matricula);
        seen.add(matricula);
      }
      return {
        linha: row.linha,
        nome: row.nome_completo.trim().replace(/\s+/g, " "),
        matricula,
        setor: row.setor_trabalho?.trim() || null,
        eh_passageiro: row.eh_passageiro,
        eh_motorista: row.eh_motorista,
      };
    });

    const results: OnibusPessoaCsvRowResult[] = [];
    let a_criar = 0;
    let a_atualizar = 0;
    let a_reativar = 0;
    let erros = 0;

    for (const row of normalized) {
      if (row.nome.length < 2) {
        erros += 1;
        results.push({ linha: row.linha, matricula: row.matricula, nome_completo: row.nome, acao: "ERRO", motivo: "Nome completo deve ter pelo menos 2 caracteres." });
        continue;
      }
      if (!row.matricula) {
        erros += 1;
        results.push({ linha: row.linha, matricula: row.matricula, nome_completo: row.nome, acao: "ERRO", motivo: "Matrícula obrigatória." });
        continue;
      }
      if (dupes.has(row.matricula)) {
        erros += 1;
        results.push({ linha: row.linha, matricula: row.matricula, nome_completo: row.nome, acao: "ERRO", motivo: "Matrícula duplicada dentro do próprio arquivo CSV." });
        continue;
      }
      if (!row.eh_passageiro && !row.eh_motorista) {
        erros += 1;
        results.push({ linha: row.linha, matricula: row.matricula, nome_completo: row.nome, acao: "ERRO", motivo: "Informe ao menos um papel (passageiro ou motorista)." });
        continue;
      }
      const existing = state.pessoas.find((p) => p.matricula === row.matricula);
      if (!existing) {
        a_criar += 1;
        results.push({ linha: row.linha, matricula: row.matricula, nome_completo: row.nome, acao: "CRIAR", motivo: null });
      } else if (existing.ativo) {
        a_atualizar += 1;
        results.push({ linha: row.linha, matricula: row.matricula, nome_completo: row.nome, acao: "ATUALIZAR", motivo: null });
      } else if (payload.reativar_inativos) {
        a_reativar += 1;
        results.push({ linha: row.linha, matricula: row.matricula, nome_completo: row.nome, acao: "REATIVAR", motivo: null });
      } else {
        erros += 1;
        results.push({ linha: row.linha, matricula: row.matricula, nome_completo: row.nome, acao: "ERRO", motivo: "Matrícula pertence a cadastro inativo. Habilite reativação se desejar reativar." });
      }
    }

    if (!payload.confirmar) {
      return { confirmado: false, total_linhas: normalized.length, a_criar, a_atualizar, a_reativar, erros, itens: results };
    }
    if (erros > 0) {
      throw new Error(`Importação cancelada: corrija ${erros} linha(s) com erro antes de confirmar.`);
    }

    const now = nowIso();
    for (const row of normalized) {
      const existing = state.pessoas.find((p) => p.matricula === row.matricula);
      if (!existing) {
        state.pessoas.push({
          id_pessoa: nextId(state.pessoas, "id_pessoa"),
          codigo_pessoa: uuid(),
          nome_completo: row.nome,
          matricula: row.matricula,
          setor_trabalho: row.setor,
          eh_passageiro: row.eh_passageiro,
          eh_motorista: row.eh_motorista,
          possui_pin: false,
          id_rota_habitual: null,
          nome_rota_habitual: null,
          biometria_situacao: "PENDENTE",
          quantidade_templates: 0,
          termo_lgpd_versao: null,
          termo_lgpd_registrado_em: null,
          ativo: true,
          criado_em: now,
          atualizado_em: now,
        });
      } else {
        existing.nome_completo = row.nome;
        existing.setor_trabalho = row.setor;
        existing.eh_passageiro = row.eh_passageiro;
        existing.eh_motorista = row.eh_motorista;
        if (!row.eh_motorista) existing.possui_pin = false;
        existing.ativo = true;
        existing.atualizado_em = now;
      }
    }
    writeState(state);
    return { confirmado: true, total_linhas: normalized.length, a_criar, a_atualizar, a_reativar, erros: 0, itens: results };
  },

  async upsertBiometria(id: number, payload: OnibusBiometriaUpsertRequest): Promise<OnibusPessoa> {
    await pause();
    const state = readState();
    const item = state.pessoas.find((p) => p.id_pessoa === id);
    if (!item) throw new Error("Colaborador não encontrado.");
    if (!item.ativo) throw new Error("Não é possível cadastrar biometria para pessoa inativa.");
    const sampleCount = payload.imagens_base64?.length ?? payload.vetores?.length ?? 3;
    if (payload.vetores) {
      const templates = state.templates ?? {};
      templates[id] = payload.vetores;
      state.templates = templates;
    }
    item.biometria_situacao = "CADASTRADA";
    item.quantidade_templates = sampleCount;
    item.termo_lgpd_versao = payload.termo_lgpd_versao;
    item.termo_lgpd_registrado_em = nowIso();
    item.atualizado_em = nowIso();
    writeState(state);
    return item;
  },

  async deleteBiometria(id: number): Promise<OnibusPessoa> {
    await pause();
    const state = readState();
    const item = state.pessoas.find((p) => p.id_pessoa === id);
    if (!item) throw new Error("Colaborador não encontrado.");
    if (state.templates) delete state.templates[id];
    item.biometria_situacao = "PENDENTE";
    item.quantidade_templates = 0;
    item.atualizado_em = nowIso();
    writeState(state);
    return item;
  },

  async refuseBiometria(id: number, payload: OnibusBiometriaRecusaRequest): Promise<OnibusPessoa> {
    await pause();
    const state = readState();
    const item = state.pessoas.find((p) => p.id_pessoa === id);
    if (!item) throw new Error("Colaborador não encontrado.");
    if (state.templates) delete state.templates[id];
    item.biometria_situacao = "RECUSADA";
    item.quantidade_templates = 0;
    item.termo_lgpd_versao = payload.termo_lgpd_versao;
    item.termo_lgpd_registrado_em = nowIso();
    item.atualizado_em = nowIso();
    writeState(state);
    return item;
  },

  async testBiometria(id: number, payload: OnibusBiometriaTesteRequest): Promise<OnibusBiometriaTesteResponse> {
    await pause();
    const state = readState();
    const target = state.pessoas.find((p) => p.id_pessoa === id);
    if (!target) throw new Error("Colaborador não encontrado.");
    if (payload.imagens_base64 && !payload.leituras) {
      return {
        reconhecido: true,
        corresponde_a_pessoa: true,
        status: "RECONHECIDO",
        distancia_melhor: 0.142,
        distancia_segunda: 0.785,
        nome_reconhecido: target.nome_completo,
        mensagem: `Reconhecimento confirmado para ${target.nome_completo} (modo demo).`,
      };
    }
    const templates = state.templates ?? {};
    const leituras = payload.leituras;
    if (!leituras) {
      return {
        reconhecido: false,
        corresponde_a_pessoa: false,
        status: "NAO_RECONHECIDO",
        distancia_melhor: null,
        distancia_segunda: null,
        nome_reconhecido: null,
        mensagem: "Nenhuma leitura facial informada.",
      };
    }
    const dist = (a: number[], b: number[]) => {
      let sum = 0;
      for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
        const diff = a[i] - b[i];
        sum += diff * diff;
      }
      return Math.sqrt(sum);
    };
    const scoreReading = (probe: number[]) => {
      const ranked = state.pessoas
        .filter((p) => p.ativo && p.biometria_situacao === "CADASTRADA" && (templates[p.id_pessoa]?.length ?? 0) > 0)
        .map((p) => ({
          pessoa: p,
          distance: Math.min(...(templates[p.id_pessoa] ?? []).map((t) => dist(probe, t))),
        }))
        .sort((a, b) => a.distance - b.distance);
      return ranked;
    };
    const r1 = scoreReading(leituras[0]);
    const r2 = scoreReading(leituras[1]);
    const best1 = r1[0];
    const best2 = r2[0];
    const DEMO_THRESHOLD = 0.55;
    const DEMO_MARGIN = 0.08;
    if (!best1 || !best2 || best1.distance > DEMO_THRESHOLD || best2.distance > DEMO_THRESHOLD) {
      return {
        reconhecido: false,
        corresponde_a_pessoa: false,
        status: "NAO_RECONHECIDO",
        distancia_melhor: best1 ? Number(best1.distance.toFixed(4)) : null,
        distancia_segunda: r1[1] ? Number(r1[1].distance.toFixed(4)) : null,
        nome_reconhecido: null,
        mensagem: "Rosto não reconhecido dentro do limiar (0,55).",
      };
    }
    const second1 = r1[1];
    const second2 = r2[1];
    if (
      (second1 && second1.distance - best1.distance < DEMO_MARGIN)
      || (second2 && second2.distance - best2.distance < DEMO_MARGIN)
    ) {
      return {
        reconhecido: false,
        corresponde_a_pessoa: false,
        status: "AMBIGUO",
        distancia_melhor: Number(Math.max(best1.distance, best2.distance).toFixed(4)),
        distancia_segunda: second1 ? Number(second1.distance.toFixed(4)) : null,
        nome_reconhecido: null,
        mensagem: "Leitura ambígua: distância muito próxima do segundo candidato (margem mínima 0,08).",
      };
    }
    if (best1.pessoa.id_pessoa !== best2.pessoa.id_pessoa) {
      return {
        reconhecido: false,
        corresponde_a_pessoa: false,
        status: "LEITURAS_DIVERGENTES",
        distancia_melhor: Number(best1.distance.toFixed(4)),
        distancia_segunda: Number(best2.distance.toFixed(4)),
        nome_reconhecido: null,
        mensagem: "As duas leituras divergiram. Tente novamente mantendo o rosto firme.",
      };
    }
    const ok = best1.pessoa.id_pessoa === id;
    return {
      reconhecido: true,
      corresponde_a_pessoa: ok,
      status: "RECONHECIDO",
      distancia_melhor: Number(Math.max(best1.distance, best2.distance).toFixed(4)),
      distancia_segunda: r1[1] ? Number(r1[1].distance.toFixed(4)) : null,
      nome_reconhecido: best1.pessoa.nome_completo,
      mensagem: ok
        ? `Reconhecimento confirmado para ${target.nome_completo}.`
        : `Reconhecido como ${best1.pessoa.nome_completo}.`,
    };
  },

  async searchPessoas(q: string): Promise<OnibusPessoaSearchItem[]> {
    await pause();
    const state = readState();
    const term = q.trim().toLowerCase();
    if (term.length < 3) return [];
    return state.pessoas
      .filter(
        (p) =>
          p.ativo
          && p.eh_passageiro
          && (p.nome_completo.toLowerCase().includes(term) || p.matricula.toLowerCase().includes(term)),
      )
      .slice(0, 15)
      .map((p) => ({
        id_pessoa: p.id_pessoa,
        codigo_pessoa: p.codigo_pessoa,
        nome_completo: p.nome_completo,
        matricula: p.matricula,
        setor_trabalho: p.setor_trabalho,
        biometria_situacao: p.biometria_situacao,
      }));
  },

  async getPainel(): Promise<OnibusPainelResponse> {
    await pause();
    const state = readState();
    const now = nowIso();
    const veiculo = state.veiculos[0];
    const rota = state.rotas[0];
    const motorista = state.pessoas.find((p) => p.eh_motorista) ?? state.pessoas[0];
    const pass = state.pessoas.find((p) => p.eh_passageiro);
    const term = state.terminais[0];
    return {
      atualizado_em: now,
      pendentes_reconhecimento_count: 1,
      kpis_dia: {
        viagens_abertas: veiculo ? 1 : 0,
        viagens_concluidas_hoje: 2,
        colaboradores_a_bordo: pass ? 1 : 0,
        embarques_hoje: 14,
        embarques_faciais_hoje: 13,
        embarques_manuais_hoje: 1,
        pendencias_abertas: 1,
      },
      viagens_abertas: veiculo && motorista
        ? [
            {
              id_viagem: 101,
              codigo_viagem: "11111111-1111-4111-8111-111111111101",
              id_veiculo: veiculo.id_veiculo,
              nome_veiculo: veiculo.nome,
              placa_veiculo: veiculo.placa,
              id_rota: rota?.id_rota ?? null,
              nome_rota: rota?.nome ?? null,
              sentido: "ENTRADA",
              distancia_km: rota?.distancia_km ?? "18.5",
              id_pessoa_motorista: motorista.id_pessoa,
              nome_motorista: motorista.nome_completo,
              abertura_por: "FACIAL",
              iniciada_em: new Date(Date.now() - 18 * 60_000).toISOString(),
              fecha_automatico_em: new Date(Date.now() + 72 * 60_000).toISOString(),
              a_bordo_count: pass ? 1 : 0,
              pendentes_viagem_count: 1,
              terminal_apelido: term?.apelido ?? null,
              terminal_ultimo_contato_em: now,
              terminal_online: true,
              a_bordo: pass
                ? [
                    {
                      codigo_embarque: uuid(),
                      id_pessoa: pass.id_pessoa,
                      nome_completo: pass.nome_completo,
                      matricula: pass.matricula,
                      setor_trabalho: pass.setor_trabalho,
                      embarque_em: new Date(Date.now() - 12 * 60_000).toISOString(),
                      origem: "FACIAL",
                      motivo_manual: null,
                      registrado_offline: false,
                      sem_localizacao: false,
                    },
                  ]
                : [],
            },
          ]
        : [],
      terminais: state.terminais.map((t, idx) => ({
        id_terminal: t.id_terminal,
        codigo_terminal: t.codigo_terminal,
        apelido: t.apelido,
        id_veiculo: t.id_veiculo,
        nome_veiculo: t.nome_veiculo,
        pareado: idx === 0 ? true : t.pareado,
        online: idx === 0,
        ultimo_contato_em: idx === 0 ? now : t.ultimo_contato_em,
        versao_modelo_facial: idx === 0 ? "ghostfacenet-512d-v1" : t.versao_modelo_facial,
        viagem_aberta_codigo: idx === 0 ? "11111111-1111-4111-8111-111111111101" : null,
      })),
    };
  },

  async listPendencias(filters: OnibusPendenciaListFilters = {}): Promise<OnibusPendenciaPage> {
    await pause();
    const state = readState();
    const pass = state.pessoas.filter((p) => p.eh_passageiro);
    const sample: OnibusPendenciaItem = {
      id_tentativa: 501,
      ocorrida_em: new Date(Date.now() - 10 * 60_000).toISOString(),
      motivo: "NAO_RECONHECIDO",
      situacao: "PENDENTE",
      id_viagem: 101,
      codigo_viagem: "11111111-1111-4111-8111-111111111101",
      viagem_iniciada_em: new Date(Date.now() - 18 * 60_000).toISOString(),
      viagem_encerrada_em: null,
      id_veiculo: state.veiculos[0]?.id_veiculo ?? 1,
      nome_veiculo: state.veiculos[0]?.nome ?? "Ônibus 01",
      nome_rota: state.rotas[0]?.nome ?? "Centro → Empresa · 08:00",
      sentido: "ENTRADA",
      nome_motorista: state.pessoas[0]?.nome_completo ?? "Motorista",
      terminal_apelido: state.terminais[0]?.apelido ?? "Terminal 01",
      id_evidencia: 901,
      evidencia_disponivel: true,
      distancia_melhor: "0.5412",
      distancia_segunda: "0.6820",
      duracao_ms: 1420,
      latitude: "-22.906847",
      longitude: "-43.172896",
      precisao_m: "14.0",
      resolvida_em: null,
      resolvida_por_nome: null,
      motivo_descarte: null,
      prazo_expira_em: new Date(Date.now() + 24 * 3600_000).toISOString(),
      fora_do_prazo_24h: false,
      sugestoes: pass.slice(0, 2).map((p, idx) => ({
        id_pessoa: p.id_pessoa,
        nome_completo: p.nome_completo,
        matricula: p.matricula,
        setor_trabalho: p.setor_trabalho,
        distancia: idx === 0 ? "0.5412" : null,
        origem_sugestao: idx === 0 ? "CANDIDATO_1" : "ROTA_HABITUAL",
        ja_embarcou_na_viagem: idx === 0,
      })),
    };
    const items = !filters.situacao || filters.situacao === "TODAS" || filters.situacao === sample.situacao
      ? [sample]
      : [];
    return { items, total: items.length, limit: filters.limit ?? 50, offset: filters.offset ?? 0 };
  },

  async resolvePendenciaRegistrar(
    idTentativa: number,
    payload: OnibusPendenciaRegistrarRequest,
  ): Promise<OnibusRegistroManualResponse> {
    await pause();
    const state = readState();
    const p = state.pessoas.find((item) => item.id_pessoa === payload.id_pessoa) ?? state.pessoas[0];
    return {
      codigo_embarque: uuid(),
      codigo_viagem: "11111111-1111-4111-8111-111111111101",
      id_pessoa: p?.id_pessoa ?? payload.id_pessoa,
      nome_completo: p?.nome_completo ?? "Colaborador Demo",
      matricula: p?.matricula ?? "COL-000",
      origem: "MANUAL_SUPERVISAO",
      motivo_manual: payload.motivo_manual,
      embarque_em: nowIso(),
      fechou_embarque_anterior: false,
      id_tentativa_origem: idTentativa,
    };
  },

  async discardPendencia(_idTentativa: number, _payload: OnibusPendenciaDescartarRequest): Promise<void> {
    await pause();
  },

  async createManualBoarding(
    codigoViagem: string,
    payload: OnibusRegistroManualAvulsoRequest,
  ): Promise<OnibusRegistroManualResponse> {
    await pause();
    const state = readState();
    const p = state.pessoas.find((item) => item.id_pessoa === payload.id_pessoa) ?? state.pessoas[0];
    return {
      codigo_embarque: uuid(),
      codigo_viagem: codigoViagem,
      id_pessoa: p?.id_pessoa ?? payload.id_pessoa,
      nome_completo: p?.nome_completo ?? "Colaborador Demo",
      matricula: p?.matricula ?? "COL-000",
      origem: "MANUAL_SUPERVISAO",
      motivo_manual: payload.motivo_manual,
      embarque_em: payload.embarque_em,
      fechou_embarque_anterior: false,
      id_tentativa_origem: null,
    };
  },

  async getEvidenciaBlob(idEvidencia: number): Promise<Blob> {
    await pause();
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240" viewBox="0 0 320 240"><rect width="320" height="240" fill="#1b2c47"/><circle cx="160" cy="95" r="42" fill="#4f6b8f"/><rect x="92" y="148" width="136" height="62" rx="31" fill="#4f6b8f"/><text x="160" y="228" text-anchor="middle" fill="#cbd7e6" font-family="sans-serif" font-size="12">Evidência demo #${idEvidencia}</text></svg>`;
    return new Blob([svg], { type: "image/svg+xml" });
  },

  async listViagens(filters: OnibusViagemListFilters = {}): Promise<OnibusViagemPage> {
    await pause();
    const state = readState();
    const v = state.veiculos[0];
    const r = state.rotas[0];
    const m = state.pessoas[0];
    const sample: OnibusViagemSummaryItem = {
      id_viagem: 101,
      codigo_viagem: "11111111-1111-4111-8111-111111111101",
      id_veiculo: v?.id_veiculo ?? 1,
      nome_veiculo: v?.nome ?? "Ônibus 01",
      placa_veiculo: v?.placa ?? "RJV4E12",
      id_rota: r?.id_rota ?? 1,
      nome_rota: r?.nome ?? "Centro → Empresa · 08:00",
      horario_previsto_rota: r?.horario_previsto ?? "08:00",
      sentido: "ENTRADA",
      distancia_km: r?.distancia_km ?? "18.5",
      id_pessoa_motorista: m?.id_pessoa ?? 1,
      nome_motorista: m?.nome_completo ?? "Motorista",
      abertura_por: "FACIAL",
      aberta_offline: false,
      iniciada_em: new Date(Date.now() - 18 * 60_000).toISOString(),
      encerrada_em: null,
      encerrada_por: null,
      encerramento_por: null,
      motivo_encerramento: null,
      fechada_automaticamente: false,
      duracao_minutos: null,
      total_embarques: 1,
      embarques_faciais: 1,
      embarques_manuais: 0,
      a_bordo_count: 1,
      pendentes_count: 1,
    };
    const matches =
      (!filters.sem_rota || sample.id_rota === null)
      && (!filters.id_rota || sample.id_rota === filters.id_rota)
      && (!filters.sentido || sample.sentido === filters.sentido);
    const items = matches ? [sample] : [];
    return { items, total: items.length, limit: filters.limit ?? 50, offset: filters.offset ?? 0 };
  },

  async openTripGestao(payload: OnibusGestaoOpenTripRequest): Promise<OnibusViagemSummaryItem> {
    await pause();
    const state = readState();
    const v = state.veiculos.find((item) => item.id_veiculo === payload.id_veiculo);
    const r = state.rotas.find((item) => item.id_rota === payload.id_rota);
    const m = state.pessoas.find((item) => item.id_pessoa === payload.id_pessoa_motorista);
    return {
      id_viagem: 102,
      codigo_viagem: uuid(),
      id_veiculo: payload.id_veiculo,
      nome_veiculo: v?.nome ?? "Ônibus",
      placa_veiculo: v?.placa ?? null,
      id_rota: payload.id_rota ?? null,
      nome_rota: r?.nome ?? null,
      horario_previsto_rota: r?.horario_previsto ?? null,
      sentido: payload.sentido ?? null,
      distancia_km: r?.distancia_km ?? null,
      id_pessoa_motorista: payload.id_pessoa_motorista,
      nome_motorista: m?.nome_completo ?? "Motorista",
      abertura_por: "GESTAO",
      aberta_offline: false,
      iniciada_em: nowIso(),
      encerrada_em: null,
      encerrada_por: null,
      encerramento_por: null,
      motivo_encerramento: null,
      fechada_automaticamente: false,
      duracao_minutos: null,
      total_embarques: 0,
      embarques_faciais: 0,
      embarques_manuais: 0,
      a_bordo_count: 0,
      pendentes_count: 0,
    };
  },

  async getViagemTrajeto(codigoViagem: string): Promise<OnibusViagemTrajetoResponse> {
    await pause();
    const now = new Date();
    const baseMs = now.getTime() - 25 * 60_000;
    const rawCoords: Array<[number, number, number]> = [
      [-22.527399, -41.975269, 0],
      [-22.52561, -41.97214, 28],
      [-22.52345, -41.96901, 42],
      [-22.52081, -41.96588, 48],
      [-22.51794, -41.96215, 51],
      [-22.51422, -41.95874, 44],
      [-22.50965, -41.95512, 38],
      [-22.5051, -41.95198, 22],
      [-22.50192, -41.94985, 0],
    ];
    const isLive = codigoViagem === "11111111-1111-4111-8111-111111111101";
    return {
      codigo_viagem: codigoViagem,
      disponivel: true,
      ao_vivo: isLive,
      status: isLive ? "AO_VIVO" : "SINCRONIZADO",
      mensagem: null,
      fonte: "COBLI",
      cobli_vehicle_id: "demo-cobli-vehicle-01",
      cobli_device_id: "350424061493514",
      janela_inicio_em: new Date(baseMs).toISOString(),
      janela_fim_em: now.toISOString(),
      sincronizado_em: now.toISOString(),
      distancia_km: "3.92",
      velocidade_media_kmh: "39.0",
      velocidade_max_kmh: "51.0",
      pontos_count: rawCoords.length,
      paradas_count: 1,
      pontos: rawCoords.map(([lat, lng, speed], idx) => ({
        lat,
        lng,
        capturado_em: new Date(baseMs + idx * 180_000).toISOString(),
        velocidade_kmh: speed,
      })),
      paradas: [
        {
          lat: -22.527399,
          lng: -41.975269,
          inicio_em: new Date(baseMs).toISOString(),
          duracao_seg: 95,
          cercas: ["CD Vilarejo"],
        },
      ],
      posicao_atual: {
        lat: -22.50192,
        lng: -41.94985,
        velocidade_kmh: 22,
        ignicao_ligada: true,
        direcao: 42,
        atualizado_em: now.toISOString(),
        gps_ativo: true,
      },
    };
  },

  async syncViagemTrajeto(codigoViagem: string): Promise<OnibusViagemTrajetoResponse> {
    return onibusDemoApi.getViagemTrajeto(codigoViagem);
  },

  async getViagemDetail(codigoViagem: string): Promise<OnibusViagemDetailResponse> {
    await pause();
    const page = await onibusDemoApi.listViagens();
    const pend = await onibusDemoApi.listPendencias({ situacao: "TODAS" });
    const state = readState();
    const p = state.pessoas.find((item) => item.eh_passageiro) ?? state.pessoas[0];
    return {
      viagem: { ...page.items[0], codigo_viagem: codigoViagem },
      inicio_lat: "-22.906847",
      inicio_lng: "-43.172896",
      inicio_precisao_m: "12.0",
      fim_lat: null,
      fim_lng: null,
      encerrada_por_usuario_nome: null,
      pode_registrar_manual: true,
      prazo_manual_ate: null,
      embarques: p
        ? [
            {
              id_embarque: 1,
              codigo_embarque: uuid(),
              id_pessoa: p.id_pessoa,
              nome_completo: p.nome_completo,
              matricula: p.matricula,
              setor_trabalho: p.setor_trabalho,
              origem: "FACIAL",
              embarque_em: new Date(Date.now() - 12 * 60_000).toISOString(),
              saida_em: null,
              modo_saida: null,
              registrado_offline: false,
              distancia_facial: "0.2810",
              duracao_ms: 920,
              id_evidencia: 901,
              evidencia_disponivel: true,
              usuario_registro_nome: "Terminal 01",
              motivo_manual: null,
              motivo_manual_texto: null,
              latitude: "-22.906847",
              longitude: "-43.172896",
              precisao_m: "14.0",
              sem_localizacao: false,
            },
          ]
        : [],
      tentativas: pend.items,
      eventos: [
        {
          id_evento: 1,
          entidade_tipo: "VIAGEM",
          tipo_evento: "VIAGEM_ABERTA",
          ator_nome: "Terminal · Celular Ônibus 01",
          ocorrido_em: new Date(Date.now() - 18 * 60_000).toISOString(),
          detalhes: { abertura_por: "FACIAL" },
        },
      ],
    };
  },

  async closeTripGestao(
    codigoViagem: string,
    payload: OnibusGestaoCloseTripRequest,
  ): Promise<OnibusViagemSummaryItem> {
    await pause();
    const page = await onibusDemoApi.listViagens();
    return {
      ...page.items[0],
      codigo_viagem: codigoViagem,
      encerrada_em: nowIso(),
      encerrada_por: "GESTAO",
      motivo_encerramento: payload.motivo,
      duracao_minutos: 25,
      a_bordo_count: 0,
    };
  },

  async exportViagensCsv(_filters: OnibusViagemListFilters = {}): Promise<Blob> {
    await pause();
    return new Blob(["\ufeffcodigo_viagem;onibus;rota\r\ndemo;Onibus 01;Centro -> Empresa\r\n"], {
      type: "text/csv;charset=utf-8",
    });
  },

  async listPessoasUso(filters: OnibusPessoaUsoFilters = {}): Promise<OnibusPessoaUsoPage> {
    await pause();
    const state = readState();
    const term = (filters.busca ?? "").trim().toLowerCase();
    const items = state.pessoas
      .filter((p) => p.eh_passageiro)
      .filter((p) => (filters.id_pessoa ? p.id_pessoa === filters.id_pessoa : true))
      .filter(
        (p) =>
          !term
          || p.nome_completo.toLowerCase().includes(term)
          || p.matricula.toLowerCase().includes(term)
          || (p.setor_trabalho ?? "").toLowerCase().includes(term),
      )
      .map((p, idx) => ({
        id_pessoa: p.id_pessoa,
        nome_completo: p.nome_completo,
        matricula: p.matricula,
        setor_trabalho: p.setor_trabalho,
        biometria_situacao: p.biometria_situacao,
        ativo: p.ativo,
        total_embarques: Math.max(1, 10 - idx * 3),
        embarques_faciais: Math.max(1, 9 - idx * 3),
        embarques_manuais: 1,
        ultima_viagem_em: nowIso(),
      }));
    return {
      items,
      total: items.length,
      media_viagens_por_colaborador: items.length ? 8.5 : 0,
      limit: filters.limit ?? 50,
      offset: filters.offset ?? 0,
    };
  },

  async exportPessoasUsoCsv(_filters: OnibusPessoaUsoFilters = {}): Promise<Blob> {
    await pause();
    return new Blob(["\ufeffmatricula;nome_completo;total_embarques\r\nCOL-101;Ana Paula;10\r\n"], {
      type: "text/csv;charset=utf-8",
    });
  },

  async listPessoaEmbarques(
    idPessoa: number,
    filters: {
      de?: string;
      ate?: string;
      id_rota?: number;
      sem_rota?: boolean;
      sentido?: "ENTRADA" | "SAIDA";
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<OnibusPessoaEmbarquePage> {
    await pause();
    const state = readState();
    const p = state.pessoas.find((item) => item.id_pessoa === idPessoa) ?? state.pessoas[0];
    return {
      id_pessoa: p?.id_pessoa ?? idPessoa,
      nome_completo: p?.nome_completo ?? "Colaborador Demo",
      matricula: p?.matricula ?? "COL-000",
      setor_trabalho: p?.setor_trabalho ?? null,
      biometria_situacao: p?.biometria_situacao ?? "PENDENTE",
      items: [],
      total: 0,
      limit: filters.limit ?? 50,
      offset: filters.offset ?? 0,
    };
  },

  async listIndicadoresEmbarques(
    filters: OnibusIndicadorEmbarqueFilters = {},
  ): Promise<OnibusIndicadorEmbarquePage> {
    await pause();
    const state = readState();
    const limit = filters.limit ?? 50;
    const offset = filters.offset ?? 0;
    const term = (filters.busca ?? "").trim().toLowerCase();
    const route = filters.id_rota ? state.rotas.find((r) => r.id_rota === filters.id_rota) : state.rotas[0];
    const vehicle = state.veiculos[0];
    const driver = state.pessoas.find((p) => p.eh_motorista);
    const items = state.pessoas
      .filter((p) => p.ativo && p.eh_passageiro)
      .filter((p) => (filters.id_pessoa ? p.id_pessoa === filters.id_pessoa : true))
      .filter(
        (p) =>
          !term
          || p.nome_completo.toLowerCase().includes(term)
          || p.matricula.toLowerCase().includes(term)
          || (p.setor_trabalho ?? "").toLowerCase().includes(term),
      )
      .map((p) => ({
        codigo_embarque: generateUuid(),
        codigo_viagem: generateUuid(),
        id_pessoa: p.id_pessoa,
        nome_completo: p.nome_completo,
        matricula: p.matricula,
        setor_trabalho: p.setor_trabalho,
        nome_veiculo: vehicle?.nome ?? "Ônibus 01",
        placa_veiculo: vehicle?.placa ?? null,
        nome_rota: filters.sem_rota ? null : (route?.nome ?? null),
        sentido: filters.sentido ?? "ENTRADA",
        nome_motorista: driver?.nome_completo ?? null,
        embarque_em: new Date().toISOString(),
        saida_em: null,
        modo_saida: null,
        origem: p.biometria_situacao === "CADASTRADA" ? "FACIAL" : "MANUAL_SUPERVISAO",
        motivo_manual: p.biometria_situacao === "CADASTRADA" ? null : "SEM_BIOMETRIA",
        registrado_offline: false,
        sem_localizacao: false,
        id_evidencia: null,
        evidencia_disponivel: false,
      }));
    return {
      items: items.slice(offset, offset + limit),
      total: items.length,
      colaboradores_distintos: items.length,
      limit,
      offset,
    };
  },

  async getIndicadores(filters: OnibusIndicadoresFilters = {}): Promise<OnibusIndicadoresResponse> {
    await pause();
    const state = readState();
    const passengers = state.pessoas.filter(
      (p) => p.ativo && p.eh_passageiro && (!filters.id_pessoa || p.id_pessoa === filters.id_pessoa),
    );
    const today = todayIsoBrDemo();
    return {
      periodo_de: filters.de ?? today,
      periodo_ate: filters.ate ?? today,
      cadastrados: {
        total_ativos: passengers.length,
        com_biometria: passengers.filter((p) => p.biometria_situacao === "CADASTRADA").length,
        sem_biometria_pendente: passengers.filter((p) => p.biometria_situacao === "PENDENTE").length,
        sem_biometria_recusada: passengers.filter((p) => p.biometria_situacao === "RECUSADA").length,
        cobertura_percentual: passengers.length ? 50 : 0,
        sem_biometria_lista: passengers
          .filter((p) => p.biometria_situacao !== "CADASTRADA")
          .map((p) => ({
            id_pessoa: p.id_pessoa,
            nome_completo: p.nome_completo,
            matricula: p.matricula,
            setor_trabalho: p.setor_trabalho,
            biometria_situacao: p.biometria_situacao,
            embarques_manuais_periodo: 1,
          })),
      },
      viagens: {
        total_feitas: 4,
        encerradas_motorista: 3,
        encerradas_gestao: 0,
        fechadas_automaticamente: 1,
        abertas_no_periodo: 1,
      },
      embarques: {
        total: 24,
        faciais: 22,
        manuais: 2,
        taxa_facial_percentual: 91.7,
        ocupacao_media_por_viagem: 6.0,
        colaboradores_distintos_periodo: passengers.length,
        media_colaboradores_por_dia: passengers.length,
        media_viagens_por_colaborador: 6.0,
      },
      km_total: "74.0",
      por_dia: [
        {
          data: today,
          viagens_feitas: 4,
          fechadas_automaticamente: 1,
          colaboradores_distintos: passengers.length,
          embarques: 24,
          embarques_faciais: 22,
          embarques_manuais: 2,
          km_total: "74.0",
        },
      ],
      por_rota: state.rotas.slice(0, 2).map((r) => ({
        id_rota: r.id_rota,
        nome_rota: r.nome,
        horario_previsto: r.horario_previsto,
        sentido_padrao: r.sentido_padrao,
        viagens_feitas: 2,
        embarques: 12,
        colaboradores_distintos: passengers.length,
        ocupacao_media: 6.0,
        km_total: "37.0",
      })),
      por_colaborador: (await onibusDemoApi.listPessoasUso({ id_pessoa: filters.id_pessoa })).items,
      manuais_sem_biometria: [],
    };
  },

  async exportIndicadoresCsv(_filters: OnibusIndicadoresFilters = {}): Promise<Blob> {
    await pause();
    return new Blob(["\ufeffsecao;chave;embarques\r\nRESUMO;demo;24\r\n"], {
      type: "text/csv;charset=utf-8",
    });
  },

  async listTentativas(filters: OnibusTentativaListFilters = {}): Promise<OnibusPendenciaPage> {
    return onibusDemoApi.listPendencias({
      situacao: filters.situacao ?? "TODAS",
      limit: filters.limit,
      offset: filters.offset,
    });
  },

  async getMetricasReconhecimento(
    filters: OnibusMetricasFilters = {},
  ): Promise<OnibusMetricasReconhecimentoResponse> {
    await pause();
    const today = todayIsoBrDemo();
    return {
      periodo_de: filters.de ?? today,
      periodo_ate: filters.ate ?? today,
      resumo: {
        total_embarques: 24,
        embarques_faciais: 22,
        embarques_manuais: 2,
        taxa_reconhecimento_facial_pct: 91.7,
        total_recusas: 3,
        recusas_nao_reconhecido: 2,
        recusas_ambiguo: 1,
        recusas_leituras_divergentes: 0,
        taxa_primeira_tentativa_pct: 88.0,
        taxa_ate_terceira_tentativa_pct: 96.0,
        tempo_medio_ms: 1120,
        registros_offline: 1,
        terminais_sem_contato: 0,
      },
      manuais_por_motivo: [{ motivo: "NAO_RECONHECIDO", quantidade: 2, percentual: 100 }],
      recusas_por_motivo: [
        { motivo: "NAO_RECONHECIDO", quantidade: 2, percentual: 66.7 },
        { motivo: "AMBIGUO", quantidade: 1, percentual: 33.3 },
      ],
      por_dia: [
        {
          data: today,
          embarques_faciais: 22,
          embarques_manuais: 2,
          recusas: 3,
          ambiguos: 1,
          tempo_medio_ms: 1120,
          registros_offline: 1,
        },
      ],
      por_veiculo: [
        {
          id_veiculo: 1,
          nome_veiculo: "Ônibus 01 · Frota Vilarejo",
          viagens: 4,
          embarques_faciais: 22,
          embarques_manuais: 2,
          recusas: 3,
          tempo_medio_ms: 1120,
        },
      ],
      por_horario: [
        {
          horario_label: "08:00 · Centro → Empresa · 08:00",
          viagens: 2,
          embarques_faciais: 12,
          embarques_manuais: 1,
          tempo_medio_ms: 1080,
          tempo_total_embarque_medio_seg: 95,
        },
      ],
      falhas_repetidas: [],
    };
  },

  async listConvitesGestor(ativo?: boolean): Promise<OnibusConviteGestor[]> {
    await pause();
    const state = readState();
    const list = state.convitesGestor ?? [];
    return list.filter((item) => (ativo === undefined ? true : item.ativo === ativo));
  },

  async createConviteGestor(payload: OnibusConviteGestorCreate): Promise<OnibusConviteGestorEmitido> {
    await pause();
    const state = readState();
    const rota = payload.id_rota_padrao
      ? state.rotas.find((item) => item.id_rota === payload.id_rota_padrao)
      : undefined;
    const now = new Date().toISOString();
    const id = state.conviteSeq ?? 1;
    state.conviteSeq = id + 1;
    const rawToken = `demo-gestor-${generateUuid()}`;
    const expiraEm = payload.expira_em_dias
      ? new Date(Date.now() + payload.expira_em_dias * 86_400_000).toISOString()
      : null;
    const convite: OnibusConviteGestor = {
      id_convite: id,
      codigo_convite: generateUuid(),
      nome_gestor: payload.nome_gestor.trim(),
      setor_trabalho: payload.setor_trabalho?.trim() || null,
      id_rota_padrao: payload.id_rota_padrao ?? null,
      nome_rota_padrao: rota?.nome ?? null,
      ativo: true,
      expira_em: expiraEm,
      revogado_em: null,
      ultimo_uso_em: null,
      total_cadastros: 0,
      criado_por_nome: "Analista RH (Demo)",
      criado_em: now,
      atualizado_em: now,
    };
    state.convitesGestor = [convite, ...(state.convitesGestor ?? [])];
    writeState(state);
    return {
      convite,
      token_acesso: rawToken,
      caminho_relativo: `/onibus/cadastro?t=${rawToken}`,
    };
  },

  async revokeConviteGestor(idConvite: number): Promise<OnibusConviteGestor> {
    await pause();
    const state = readState();
    const now = new Date().toISOString();
    const list = state.convitesGestor ?? [];
    const target = list.find((item) => item.id_convite === idConvite);
    if (!target) throw new Error("Link de gestor não encontrado.");
    const updated: OnibusConviteGestor = {
      ...target,
      ativo: false,
      revogado_em: now,
      atualizado_em: now,
    };
    state.convitesGestor = list.map((item) => (item.id_convite === idConvite ? updated : item));
    writeState(state);
    return updated;
  },

  async regenerateConviteGestor(idConvite: number): Promise<OnibusConviteGestorEmitido> {
    await pause();
    const state = readState();
    const now = new Date().toISOString();
    const list = state.convitesGestor ?? [];
    const target = list.find((item) => item.id_convite === idConvite);
    if (!target) throw new Error("Link de gestor não encontrado.");
    const rawToken = `demo-gestor-${generateUuid()}`;
    const expired = target.expira_em !== null && Date.parse(target.expira_em) <= Date.now();
    const updated: OnibusConviteGestor = {
      ...target,
      ativo: true,
      revogado_em: null,
      expira_em: expired ? null : target.expira_em,
      atualizado_em: now,
    };
    state.convitesGestor = list.map((item) => (item.id_convite === idConvite ? updated : item));
    writeState(state);
    return {
      convite: updated,
      token_acesso: rawToken,
      caminho_relativo: `/onibus/cadastro?t=${rawToken}`,
    };
  },
};
