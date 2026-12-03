import type {
  OnibusBiometriaRecusaRequest,
  OnibusBiometriaTesteRequest,
  OnibusBiometriaTesteResponse,
  OnibusBiometriaUpsertRequest,
  OnibusPairingCodeResponse,
  OnibusPessoa,
  OnibusPessoaCreate,
  OnibusPessoaCsvImportRequest,
  OnibusPessoaCsvImportResponse,
  OnibusPessoaCsvRowResult,
  OnibusPessoaListFilters,
  OnibusPessoaPage,
  OnibusPessoaPinInput,
  OnibusPessoaUpdate,
  OnibusRota,
  OnibusRotaCreate,
  OnibusRotaUpdate,
  OnibusTerminal,
  OnibusTerminalCreate,
  OnibusTerminalUpdate,
  OnibusVeiculo,
  OnibusVeiculoCreate,
  OnibusVeiculoUpdate,
} from "./types";

const DEMO_ONIBUS_KEY = "lancamento-logistica:demo-onibus-v1";
const PAIRING_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

type DemoOnibusState = {
  veiculos: OnibusVeiculo[];
  rotas: OnibusRota[];
  terminais: OnibusTerminal[];
  pessoas: OnibusPessoa[];
  templates?: Record<number, number[][]>;
};

const pause = () => new Promise<void>((resolve) => window.setTimeout(resolve, 120));
const uuid = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();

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
        pareamento_expira_em: null,
        ultimo_contato_em: null,
        versao_modelo_facial: null,
        ativo: true,
        criado_em: created,
        atualizado_em: created,
      },
    ],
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
      item.placa = placa;
    }
    if ("capacidade" in payload) item.capacidade = payload.capacidade ?? null;
    if (payload.ativo !== undefined) item.ativo = payload.ativo;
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
    const expires = new Date(Date.now() + 15 * 60_000).toISOString();
    item.pareamento_expira_em = expires;
    item.atualizado_em = nowIso();
    writeState(state);
    return {
      id_terminal: item.id_terminal,
      codigo_terminal: item.codigo_terminal,
      apelido: item.apelido,
      codigo_pareamento: code,
      expira_em: expires,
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
    const matricula = payload.matricula.trim().replace(/\s+/g, " ").toUpperCase();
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
    const templates = state.templates ?? {};
    templates[id] = payload.vetores;
    state.templates = templates;
    item.biometria_situacao = "CADASTRADA";
    item.quantidade_templates = payload.vetores.length;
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
    const templates = state.templates ?? {};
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
    const r1 = scoreReading(payload.leituras[0]);
    const r2 = scoreReading(payload.leituras[1]);
    const best1 = r1[0];
    const best2 = r2[0];
    if (!best1 || !best2 || best1.distance > 0.5 || best2.distance > 0.5) {
      return {
        reconhecido: false,
        corresponde_a_pessoa: false,
        status: "NAO_RECONHECIDO",
        distancia_melhor: best1 ? Number(best1.distance.toFixed(4)) : null,
        distancia_segunda: r1[1] ? Number(r1[1].distance.toFixed(4)) : null,
        nome_reconhecido: null,
        mensagem: "Rosto não reconhecido dentro do limiar (0,50).",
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
};
