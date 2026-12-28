/**
 * Simulação local em navegador para o fluxo completo de Entregas no modo demonstração.
 */

import type { AuthenticatedUser, MeResponse } from "../auth/types";
import type {
  CatalogPage,
  DeliveryDraftRequest,
  DeliveryDraftUpdateRequest,
  DeliveryEvent,
  DeliveryHistoryFilters,
  DeliveryItemResponse,
  DeliveryLaunchDetail,
  DeliveryLaunchPage,
  DeliveryLaunchSummary,
  DeliveryStatus,
  LocalityCatalogItem,
  NonDeliveryReasonCatalogItem,
  PersonCatalogItem,
  SectorCatalogItem,
} from "./types";

const DEMO_SESSION_KEY = "lancamento-logistica:demo-session";
const DEMO_HISTORY_KEY = "lancamento-logistica:demo-history";
const DEMO_EVENTS_KEY = "lancamento-logistica:demo-events";
const DEMO_FEEDBACK_KEY = "lancamento-logistica:demo-feedbacks";

export const demoUser: AuthenticatedUser = {
  id_usuario: 7,
  username: "demonstracao",
  nome_completo: "Camila Oliveira",
  troca_senha_obrigatoria: false,
};

const sectors: SectorCatalogItem[] = [
  { id_setor: 1, codigo: "SUPORTE", nome: "Suporte" },
  { id_setor: 2, codigo: "TRANSPORTE", nome: "Transporte" },
  { id_setor: 3, codigo: "RH", nome: "RH" },
];
const localities: LocalityCatalogItem[] = [
  { id_localidade: 11, codigo_localidade: "MAC", nome_localidade: "Macaé", tipo_localidade: "LOJA", cidade: "Macaé", uf: "RJ" },
  { id_localidade: 12, codigo_localidade: "CBF", nome_localidade: "Cabo Frio", tipo_localidade: "LOJA", cidade: "Cabo Frio", uf: "RJ" },
  { id_localidade: 13, codigo_localidade: "CPS", nome_localidade: "Campos dos Goytacazes", tipo_localidade: "LOJA", cidade: "Campos dos Goytacazes", uf: "RJ" },
  { id_localidade: 14, codigo_localidade: "CD", nome_localidade: "Centro de Distribuição", tipo_localidade: "CD", cidade: "Macaé", uf: "RJ" },
];
const people: PersonCatalogItem[] = [
  { id_pessoa: 21, nome_exibicao: "Rafael Martins", tipo_funcao: "MOTORISTA", tipo_transporte_entrega: "PROPRIA", modalidade_terceirizada: null, codigo_transportadora_independente: null },
  { id_pessoa: 22, nome_exibicao: "Joana Costa", tipo_funcao: "MOTORISTA", tipo_transporte_entrega: "TERCEIRIZADA", modalidade_terceirizada: "AGREGADO", codigo_transportadora_independente: null },
  { id_pessoa: 23, nome_exibicao: "Bruno Souza", tipo_funcao: "MOTORISTA", tipo_transporte_entrega: "PROPRIA", modalidade_terceirizada: null, codigo_transportadora_independente: null },
  { id_pessoa: 31, nome_exibicao: "Marina Alves", tipo_funcao: "AJUDANTE", tipo_transporte_entrega: "PROPRIA" },
  { id_pessoa: 32, nome_exibicao: "Pedro Lima", tipo_funcao: "AJUDANTE", tipo_transporte_entrega: "TERCEIRIZADA" },
  { id_pessoa: 33, nome_exibicao: "Luiz Fernando", tipo_funcao: "AJUDANTE", tipo_transporte_entrega: "PROPRIA" },
];
const reasons: NonDeliveryReasonCatalogItem[] = [
  { id_motivo_nao_entrega: 41, codigo_motivo: "CLIENTE_AUSENTE", descricao_motivo: "Cliente ausente", grupo_motivo: "LOJA" },
  { id_motivo_nao_entrega: 42, codigo_motivo: "ENDERECO_INCORRETO", descricao_motivo: "Endereço incorreto", grupo_motivo: "LOJA" },
  { id_motivo_nao_entrega: 43, codigo_motivo: "AVARIA", descricao_motivo: "Produto avariado", grupo_motivo: "TRANSPORTE_PROPRIO" },
  { id_motivo_nao_entrega: 44, codigo_motivo: "VEICULO", descricao_motivo: "Imprevisto com veículo", grupo_motivo: "TRANSPORTE_PROPRIO" },
];

const pause = () => new Promise<void>((resolve) => window.setTimeout(resolve, 140));
const uuid = () => crypto.randomUUID();
const dateOffset = (daysAgo: number) => {
  const date = new Date();
  date.setDate(date.getDate() - daysAgo);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

function asPage<T>(items: T[]): CatalogPage<T> {
  return { items, total: items.length, limit: 100, offset: 0 };
}

function personName(id: number): string {
  return people.find((person) => person.id_pessoa === id)?.nome_exibicao ?? "Pessoa de demonstração";
}

function makeItem(
  idLocalidade: number,
  daysAgo: number,
  completed: number,
  notCompleted: number,
  driverId: number,
  helperId: number,
  reasonId: number,
): DeliveryItemResponse {
  const locality = localities.find((item) => item.id_localidade === idLocalidade) ?? localities[0];
  const reason = reasons.find((item) => item.id_motivo_nao_entrega === reasonId) ?? reasons[0];
  return {
    codigo_item_lancamento: uuid(),
    tipo_operacao: "ENTREGA",
    data_entrega: dateOffset(daysAgo),
    id_localidade: idLocalidade,
    codigo_localidade: locality.codigo_localidade,
    nome_localidade: locality.nome_localidade,
    cidade: locality.cidade ?? locality.nome_localidade,
    uf: locality.uf ?? null,
    quantidade_realizada: completed,
    quantidade_nao_realizada: notCompleted,
    quantidade_coleta_realizada: 0,
    quantidade_coleta_nao_realizada: 0,
    peso_total_kg: Math.max(1, completed + notCompleted) * 125,
    observacao: null,
    participantes: [
      { id_pessoa: driverId, codigo_pessoa: uuid(), nome_exibicao: personName(driverId), papel_participante: "MOTORISTA", ordem: 1, tipo_transporte_entrega: people.find((person) => person.id_pessoa === driverId)?.tipo_transporte_entrega ?? null, modalidade_terceirizada: people.find((person) => person.id_pessoa === driverId)?.modalidade_terceirizada ?? null, codigo_transportadora_independente: people.find((person) => person.id_pessoa === driverId)?.codigo_transportadora_independente ?? null },
      { id_pessoa: helperId, codigo_pessoa: uuid(), nome_exibicao: personName(helperId), papel_participante: "AJUDANTE", ordem: 2, tipo_transporte_entrega: people.find((person) => person.id_pessoa === helperId)?.tipo_transporte_entrega ?? null, modalidade_terceirizada: people.find((person) => person.id_pessoa === helperId)?.modalidade_terceirizada ?? null, codigo_transportadora_independente: people.find((person) => person.id_pessoa === helperId)?.codigo_transportadora_independente ?? null },
    ],
    motivos: Array.from({ length: notCompleted }, (_, index) => ({
      id_motivo_nao_entrega: reasonId,
      tipo_operacao: "ENTREGA",
      quantidade: 1,
      codigo_cliente: `CLI-${String(index + 1).padStart(4, "0")}`,
      observacao: null,
      codigo_motivo: reason.codigo_motivo,
      descricao_motivo: reason.descricao_motivo,
      grupo_motivo: reason.grupo_motivo,
    })),
  };
}

function makeLaunch(status: DeliveryStatus, daysAgo: number, localityId: number, done: number, failed: number, creatorId = demoUser.id_usuario): DeliveryLaunchDetail {
  const now = new Date();
  now.setDate(now.getDate() - daysAgo);
  const created = now.toISOString();
  const item = makeItem(localityId, daysAgo, done, failed, 21, 31, 41);
  return {
    codigo_lancamento: uuid(),
    id_setor: 1,
    codigo_setor: "SUPORTE",
    nome_setor: "Suporte",
    codigo_revisao: uuid(),
    numero_revisao: 1,
    estado: status,
    criado_por: creatorId,
    criado_em: created,
    atualizado_em: created,
    itens: [item],
  };
}

function initialHistory(): DeliveryLaunchDetail[] {
  return [
    makeLaunch("ENVIADA", 0, 11, 48, 3),
    makeLaunch("ENVIADA", 1, 12, 56, 2, 8),
    makeLaunch("ENVIADA", 2, 13, 38, 4),
    makeLaunch("RASCUNHO", 3, 14, 24, 1),
  ];
}

function getHistory(): DeliveryLaunchDetail[] {
  try {
    const stored = window.localStorage.getItem(DEMO_HISTORY_KEY);
    if (stored) return JSON.parse(stored) as DeliveryLaunchDetail[];
  } catch {
    // Dados locais corrompidos só reiniciam a demonstração.
  }
  const seeded = initialHistory();
  window.localStorage.setItem(DEMO_HISTORY_KEY, JSON.stringify(seeded));
  return seeded;
}

function saveHistory(history: DeliveryLaunchDetail[]): void {
  window.localStorage.setItem(DEMO_HISTORY_KEY, JSON.stringify(history));
}

function getEvents(): Record<string, DeliveryEvent[]> {
  try {
    return JSON.parse(window.localStorage.getItem(DEMO_EVENTS_KEY) ?? "{}") as Record<string, DeliveryEvent[]>;
  } catch {
    return {};
  }
}

function feedbackCounts(codigoItem: string, idLocalidade: number): { quantidade_reclamacoes: number; quantidade_elogios: number } {
  try {
    const stored = JSON.parse(window.localStorage.getItem(DEMO_FEEDBACK_KEY) ?? "[]") as Array<{
      codigo_item_lancamento?: unknown;
      id_localidade?: unknown;
      tipo?: unknown;
    }>;
    const matches = stored.filter((item) => item.codigo_item_lancamento === codigoItem && item.id_localidade === idLocalidade);
    return {
      quantidade_reclamacoes: matches.filter((item) => item.tipo === "RECLAMACAO").length,
      quantidade_elogios: matches.filter((item) => item.tipo === "ELOGIO").length,
    };
  } catch {
    return { quantidade_reclamacoes: 0, quantidade_elogios: 0 };
  }
}

function addEvent(
  launch: DeliveryLaunchDetail,
  type: string,
  previous: DeliveryEvent["estado_anterior"],
  next: DeliveryEvent["estado_novo"],
  comment: string | null = null,
): void {
  const all = getEvents();
  const items = all[launch.codigo_lancamento] ?? [];
  items.push({
    id_evento: Date.now(),
    codigo_revisao: launch.codigo_revisao,
    numero_revisao: launch.numero_revisao,
    tipo_evento: type,
    estado_anterior: previous,
    estado_novo: next,
    ator_usuario_id: demoUser.id_usuario,
    ocorrido_em: new Date().toISOString(),
    comentario: comment,
  });
  all[launch.codigo_lancamento] = items;
  window.localStorage.setItem(DEMO_EVENTS_KEY, JSON.stringify(all));
}

function summarize(launch: DeliveryLaunchDetail): DeliveryLaunchSummary {
  const items = launch.itens.map((item) => ({
    ...item,
    ...feedbackCounts(item.codigo_item_lancamento, item.id_localidade),
  }));
  const dates = items.map((item) => item.data_entrega).sort();
  return {
    codigo_lancamento: launch.codigo_lancamento,
    id_setor: launch.id_setor,
    codigo_setor: launch.codigo_setor,
    nome_setor: launch.nome_setor,
    codigo_revisao: launch.codigo_revisao,
    numero_revisao: launch.numero_revisao,
    estado: launch.estado,
    criado_por: launch.criado_por,
    criado_em: launch.criado_em,
    atualizado_em: launch.atualizado_em,
    data_inicial: dates[0] ?? launch.criado_em.slice(0, 10),
    data_final: dates.at(-1) ?? launch.criado_em.slice(0, 10),
    quantidade_itens: items.length,
    quantidade_realizada: items.reduce((sum, item) => sum + item.quantidade_realizada + (item.quantidade_coleta_realizada ?? 0), 0),
    quantidade_nao_realizada: items.reduce((sum, item) => sum + item.quantidade_nao_realizada + (item.quantidade_coleta_nao_realizada ?? 0), 0),
    entregas_realizadas: items.reduce((sum, item) => sum + (item.tipo_operacao === "COLETA" ? 0 : item.quantidade_realizada), 0),
    entregas_nao_realizadas: items.reduce((sum, item) => sum + (item.tipo_operacao === "COLETA" ? 0 : item.quantidade_nao_realizada), 0),
    coletas_realizadas: items.reduce((sum, item) => sum + (item.quantidade_coleta_realizada ?? (item.tipo_operacao === "COLETA" ? item.quantidade_realizada : 0)), 0),
    coletas_nao_realizadas: items.reduce((sum, item) => sum + (item.quantidade_coleta_nao_realizada ?? (item.tipo_operacao === "COLETA" ? item.quantidade_nao_realizada : 0)), 0),
    itens: items,
  };
}

function toResponseItem(item: DeliveryDraftRequest["itens"][number]): DeliveryItemResponse {
  const locality = localities.find((entry) => entry.id_localidade === item.id_localidade) ?? localities[0];
  const legacyCollection = item.tipo_operacao === "COLETA";
  return {
    ...item,
    codigo_item_lancamento: item.codigo_item_lancamento ?? uuid(),
    tipo_operacao: "ENTREGA",
    quantidade_realizada: legacyCollection ? 0 : item.quantidade_realizada,
    quantidade_nao_realizada: legacyCollection ? 0 : item.quantidade_nao_realizada,
    quantidade_coleta_realizada: item.quantidade_coleta_realizada ?? (legacyCollection ? item.quantidade_realizada : 0),
    quantidade_coleta_nao_realizada: item.quantidade_coleta_nao_realizada ?? (legacyCollection ? item.quantidade_nao_realizada : 0),
    peso_total_kg: item.peso_total_kg,
    codigo_localidade: locality.codigo_localidade,
    nome_localidade: locality.nome_localidade,
    cidade: locality.cidade ?? locality.nome_localidade,
    uf: locality.uf ?? null,
    observacao: null,
    participantes: item.participantes.map((participant, index) => ({
      ...participant,
      codigo_pessoa: uuid(),
      nome_exibicao: personName(participant.id_pessoa),
      tipo_transporte_entrega: people.find((person) => person.id_pessoa === participant.id_pessoa)?.tipo_transporte_entrega ?? null,
      modalidade_terceirizada: people.find((person) => person.id_pessoa === participant.id_pessoa)?.modalidade_terceirizada ?? null,
      codigo_transportadora_independente: people.find((person) => person.id_pessoa === participant.id_pessoa)?.codigo_transportadora_independente ?? null,
      ordem: index + 1,
    })),
    motivos: item.motivos.map((entry) => {
      const reason = reasons.find((candidate) => candidate.id_motivo_nao_entrega === entry.id_motivo_nao_entrega) ?? reasons[0];
      return { ...entry, tipo_operacao: entry.tipo_operacao ?? (legacyCollection ? "COLETA" : "ENTREGA"), quantidade: 1, observacao: entry.observacao ?? null, codigo_motivo: reason.codigo_motivo, descricao_motivo: reason.descricao_motivo, grupo_motivo: reason.grupo_motivo };
    }),
  };
}

export const demoApi = {
  async currentUser(): Promise<AuthenticatedUser | null> {
    return window.sessionStorage.getItem(DEMO_SESSION_KEY) === "1" ? demoUser : null;
  },
  async identity(): Promise<MeResponse> {
    return {
      user: demoUser,
      permissions: ["ENTREGAS_DIARIAS:VER", "ENTREGAS_DIARIAS:CRIAR", "ENTREGAS_DIARIAS:EDITAR_RASCUNHO", "ENTREGAS_DIARIAS:CORRIGIR", "ENTREGAS_DIARIAS:CANCELAR", "FEEDBACK_CLIENTES:ACESSAR", "FEEDBACK_CLIENTES:VER", "FEEDBACK_CLIENTES:CRIAR", "FEEDBACK_CLIENTES:EXPORTAR", "PAINEL_GERENCIAL:ACESSAR", "AUDITORIA:VER", "CADASTROS:ADMINISTRAR", "CONTROLE_ACESSO:ADMINISTRAR", "FRETES:VER", "FRETES:CRIAR", "FRETES:ADMINISTRAR_AGREGADOS", "AGREGADOS:VER", "AGREGADOS:EXPORTAR", "ONIBUS:VER", "ONIBUS:REGISTRAR_MANUAL", "ONIBUS:EXPORTAR", "ONIBUS:ADMINISTRAR"],
      scopes: [{
        id_escopo: 1,
        codigo_escopo: "GLOBAL",
        tipo_escopo: "GLOBAL",
        id_setor: null,
        id_localidade: null,
        id_perfil: 1,
        codigo_perfil: "DEV",
        permissions: ["ENTREGAS_DIARIAS:VER", "FRETES:VER", "ONIBUS:VER", "ONIBUS:ADMINISTRAR"],
      }],
    };
  },
  async login(): Promise<AuthenticatedUser> {
    await pause();
    window.sessionStorage.setItem(DEMO_SESSION_KEY, "1");
    return demoUser;
  },
  async logout(): Promise<void> {
    window.sessionStorage.removeItem(DEMO_SESSION_KEY);
  },
  async listSectors(): Promise<CatalogPage<SectorCatalogItem>> {
    await pause();
    return asPage(sectors);
  },
  async listLocalities(): Promise<CatalogPage<LocalityCatalogItem>> {
    await pause();
    return asPage(localities);
  },
  async listPeople(role?: "MOTORISTA" | "AJUDANTE"): Promise<CatalogPage<PersonCatalogItem>> {
    await pause();
    return asPage(role ? people.filter((person) => person.tipo_funcao === role) : people);
  },
  async listReasons(): Promise<CatalogPage<NonDeliveryReasonCatalogItem>> {
    await pause();
    return asPage(reasons);
  },
  async listDeliveries(filters: DeliveryHistoryFilters = {}): Promise<DeliveryLaunchPage> {
    await pause();
    const limit = filters.limit ?? 50;
    const offset = filters.offset ?? 0;
    const all = getHistory()
      .filter((launch) => filters.criado_por === undefined || launch.criado_por === filters.criado_por)
      .filter((launch) => launch.itens.some((item) =>
        (filters.id_localidade === undefined || item.id_localidade === filters.id_localidade) &&
        (filters.id_motorista === undefined || item.participantes.some((participant) => participant.papel_participante === "MOTORISTA" && participant.id_pessoa === filters.id_motorista)) &&
        ((filters.id_motivo_nao_entrega === undefined && !filters.grupo_motivo) || item.motivos.some((reason) => (filters.id_motivo_nao_entrega === undefined || reason.id_motivo_nao_entrega === filters.id_motivo_nao_entrega) && (!filters.grupo_motivo || reason.grupo_motivo === filters.grupo_motivo) && (!filters.tipo_operacao || reason.tipo_operacao === filters.tipo_operacao))) &&
        (!filters.tipo_operacao || (filters.tipo_operacao === "ENTREGA" ? item.quantidade_realizada + item.quantidade_nao_realizada > 0 : (item.quantidade_coleta_realizada ?? 0) + (item.quantidade_coleta_nao_realizada ?? 0) > 0)) &&
        (!filters.data_de || item.data_entrega >= filters.data_de) &&
        (!filters.data_ate || item.data_entrega <= filters.data_ate)
      ))
      .map(summarize)
      .filter((item) => !filters.estado || filters.estado === "TODOS" || (filters.estado === "LANÇADO" ? item.estado === "ENVIADA" || item.estado === "APROVADA" : item.estado === filters.estado))
      .sort((a, b) => {
        if (filters.ordenacao === "data_desc") {
          return b.data_final.localeCompare(a.data_final) || b.criado_em.localeCompare(a.criado_em);
        }
        if (filters.ordenacao === "data_asc") {
          return a.data_inicial.localeCompare(b.data_inicial) || a.criado_em.localeCompare(b.criado_em);
        }
        return b.criado_em.localeCompare(a.criado_em);
      });
    return { items: all.slice(offset, offset + limit), total: all.length, limit, offset };
  },
  async getDelivery(id: string): Promise<DeliveryLaunchDetail | null> {
    await pause();
    return getHistory().find((item) => item.codigo_lancamento === id) ?? null;
  },
  async listDeliveryEvents(id: string): Promise<DeliveryEvent[]> {
    await pause();
    return getEvents()[id] ?? [];
  },
  async createDraft(payload: DeliveryDraftRequest): Promise<DeliveryLaunchDetail> {
    await pause();
    const now = new Date().toISOString();
    const launch: DeliveryLaunchDetail = {
      codigo_lancamento: uuid(),
      id_setor: sectors.find((sector) => sector.codigo === "SUPORTE")?.id_setor ?? 1,
      codigo_setor: "SUPORTE",
      nome_setor: "Suporte",
      codigo_revisao: uuid(),
      numero_revisao: 1,
      estado: "RASCUNHO",
      criado_por: demoUser.id_usuario,
      criado_em: now,
      atualizado_em: now,
      itens: payload.itens.map(toResponseItem),
    };
    saveHistory([launch, ...getHistory()]);
    addEvent(launch, "RASCUNHO_CRIADO", null, "RASCUNHO");
    return launch;
  },
  async updateDraft(id: string, payload: DeliveryDraftUpdateRequest): Promise<DeliveryLaunchDetail> {
    await pause();
    const history = getHistory();
    const index = history.findIndex((item) => item.codigo_lancamento === id);
    if (index < 0) throw new Error("Rascunho não encontrado.");
    const current = history[index];
    if (current.estado !== "RASCUNHO") throw new Error("Somente rascunhos podem ser editados.");
    const updated = { ...current, atualizado_em: new Date().toISOString(), itens: payload.itens.map(toResponseItem) };
    history[index] = updated;
    saveHistory(history);
    addEvent(updated, "RASCUNHO_ATUALIZADO", "RASCUNHO", "RASCUNHO");
    return updated;
  },
  async discardDraft(id: string): Promise<void> {
    await pause();
    const history = getHistory();
    const index = history.findIndex((item) => item.codigo_lancamento === id);
    if (index < 0) throw new Error("Rascunho não encontrado.");
    const current = history[index];
    if (current.estado !== "RASCUNHO") throw new Error("Somente rascunhos podem ser descartados.");
    const discarded = { ...current, estado: "CANCELADA" as const, atualizado_em: new Date().toISOString() };
    history[index] = discarded;
    saveHistory(history);
    addEvent(discarded, "RASCUNHO_DESCARTADO", "RASCUNHO", "CANCELADA");
  },
  async confirmDraft(id: string): Promise<DeliveryLaunchDetail> {
    await pause();
    const history = getHistory();
    const index = history.findIndex((item) => item.codigo_lancamento === id);
    if (index < 0) throw new Error("Rascunho não encontrado.");
    const current = history[index];
    if (current.estado === "ENVIADA") return current;
    if (current.estado !== "RASCUNHO") throw new Error("Somente rascunhos podem ser confirmados como lançamentos.");
    const confirmed = { ...current, estado: "ENVIADA" as const, atualizado_em: new Date().toISOString() };
    history[index] = confirmed;
    saveHistory(history);
    addEvent(confirmed, "RASCUNHO_CONFIRMADO", "RASCUNHO", "ENVIADA");
    return confirmed;
  },
  async startCorrection(id: string, justification = ""): Promise<DeliveryLaunchDetail> {
    await pause();
    const history = getHistory();
    const index = history.findIndex((item) => item.codigo_lancamento === id);
    if (index < 0) throw new Error("Lançamento não encontrado.");
    const current = history[index];
    if (current.estado !== "ENVIADA" && current.estado !== "APROVADA") {
      throw new Error("Só é possível corrigir um lançamento confirmado.");
    }
    const draft = {
      ...current,
      codigo_revisao: uuid(),
      numero_revisao: current.numero_revisao + 1,
      estado: "RASCUNHO" as const,
      atualizado_em: new Date().toISOString(),
      itens: current.itens.map((item) => ({ ...item, participantes: [...item.participantes], motivos: [...item.motivos] })),
    };
    history[index] = draft;
    saveHistory(history);
    addEvent(draft, "CORRECAO_INICIADA", current.estado, "RASCUNHO", justification);
    return draft;
  },
  async cancelDelivery(id: string, justification: string): Promise<void> {
    await pause();
    const history = getHistory();
    const index = history.findIndex((item) => item.codigo_lancamento === id);
    if (index < 0) throw new Error("Lançamento não encontrado.");
    const current = history[index];
    const hadConfirmation = current.estado === "ENVIADA" || current.estado === "APROVADA";
    const hasCorrection = (getEvents()[id] ?? []).some((event) => event.tipo_evento === "CORRECAO_INICIADA");
    if (!hadConfirmation && !(current.estado === "RASCUNHO" && hasCorrection)) {
      throw new Error("Somente lançamentos já confirmados podem ser cancelados.");
    }
    const canceled = { ...current, estado: "CANCELADA" as const, atualizado_em: new Date().toISOString() };
    history[index] = canceled;
    saveHistory(history);
    addEvent(canceled, "LANCAMENTO_CANCELADO", current.estado, "CANCELADA", justification);
  },
};
