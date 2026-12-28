/**
 * Agregação local fictícia dos indicadores gerenciais para uso em `VITE_DEMO_MODE=true`.
 */

import { demoApi } from "../deliveries/demoApi";
import { demoFeedbackApi } from "../feedback/demoApi";
import { demoAdministrationApi } from "../administration/demoApi";
import { freightsDemoApi } from "../freights/demoApi";
import { numericValue } from "../freights/format";
import type { FreightResponse } from "../freights/types";
import type { DeliveryTransportType } from "../deliveries/classifications";
import {
  deliveryCarrier,
  deliveryCityRegionLabel,
  deliveryOccurrenceCount,
  freightCarrier,
  transportKilometers,
  transportPaymentAmount,
} from "./pages/transportDashboardUtils";
import type { TransportDeliveryRecord } from "./pages/transportDashboardUtils";
import type {
  DashboardFilters,
  DashboardGoal,
  DashboardResponse,
  TransportDashboardDetailResponse,
  TransportDashboardFilters,
  TransportDashboardResponse,
  TransportDetailFilters,
} from "./types";

const percentage = (count: number, total: number): number | null =>
  total ? Math.round((count / total) * 10_000) / 100 : null;
type Operation = "ENTREGA" | "COLETA";
const goalStorageKey = "lancamento-logistica:dashboard-goal";

function demoGoal(
  value = 95,
  periodicidade: DashboardGoal["periodicidade"] = "MENSAL",
  escopo_operacao: DashboardGoal["escopo_operacao"] = "TODAS",
): DashboardGoal {
  return {
    indicador: "TAXA_REALIZACAO",
    valor_percentual: value,
    periodicidade,
    escopo_operacao,
    atualizado_em: null,
    atualizado_por: null,
    pode_editar: true,
  };
}

function readDemoGoal(): DashboardGoal {
  if (typeof window === "undefined") return demoGoal();
  try {
    const saved = window.localStorage.getItem(goalStorageKey);
    if (!saved) return demoGoal();
    const parsed: unknown = JSON.parse(saved);
    if (typeof parsed === "number") return demoGoal(parsed >= 0 && parsed <= 100 ? parsed : 95);
    if (typeof parsed !== "object" || parsed === null) return demoGoal();
    const record = parsed as { value?: unknown; periodicidade?: unknown; escopo_operacao?: unknown; updatedAt?: unknown; updatedBy?: unknown };
    const value = Number(record.value);
    const periodicidade = record.periodicidade === "TRIMESTRAL" || record.periodicidade === "ANUAL"
      ? record.periodicidade
      : "MENSAL";
    const escopo_operacao = record.escopo_operacao === "ENTREGAS" || record.escopo_operacao === "COLETAS"
      ? record.escopo_operacao
      : "TODAS";
    return {
      ...demoGoal(Number.isFinite(value) && value >= 0 && value <= 100 ? value : 95, periodicidade, escopo_operacao),
      atualizado_em: typeof record.updatedAt === "string" ? record.updatedAt : null,
      atualizado_por: typeof record.updatedBy === "string" ? record.updatedBy : null,
    };
  } catch {
    return demoGoal();
  }
}

function operationRows(item: {
  tipo_operacao?: Operation;
  quantidade_realizada: number;
  quantidade_nao_realizada: number;
  quantidade_coleta_realizada?: number;
  quantidade_coleta_nao_realizada?: number;
}): Array<{ operation: Operation; completed: number; notCompleted: number }> {
  const legacyCollection = item.tipo_operacao === "COLETA";
  return [
    {
      operation: "ENTREGA" as const,
      completed: legacyCollection ? 0 : item.quantidade_realizada,
      notCompleted: legacyCollection ? 0 : item.quantidade_nao_realizada,
    },
    {
      operation: "COLETA" as const,
      completed: item.quantidade_coleta_realizada ?? (legacyCollection ? item.quantidade_realizada : 0),
      notCompleted: item.quantidade_coleta_nao_realizada ?? (legacyCollection ? item.quantidade_nao_realizada : 0),
    },
  ].filter(({ completed, notCompleted }) => completed + notCompleted > 0);
}

export const demoAnalyticsApi = {
  async goal(): Promise<DashboardGoal> {
    return readDemoGoal();
  },
  async updateGoal(
    value: number,
    periodicidade: DashboardGoal["periodicidade"],
    escopo_operacao: DashboardGoal["escopo_operacao"],
  ): Promise<DashboardGoal> {
    if (!Number.isFinite(value) || value < 0 || value > 100 || Math.round(value * 100) !== value * 100) {
      throw new Error("Informe uma meta entre 0 e 100%, com até duas casas decimais.");
    }
    const updatedAt = new Date().toISOString();
    const updatedBy = "Demonstração";
    if (typeof window !== "undefined") {
      window.localStorage.setItem(goalStorageKey, JSON.stringify({ value, periodicidade, escopo_operacao, updatedAt, updatedBy }));
    }
    return {
      ...demoGoal(value, periodicidade, escopo_operacao),
      atualizado_em: updatedAt,
      atualizado_por: updatedBy,
    };
  },
  async dashboard(filters: DashboardFilters = {}): Promise<DashboardResponse> {
    const page = await demoApi.listDeliveries({ estado: "TODOS", limit: 500, offset: 0 });
    const catalogPeople = await demoAdministrationApi.people();
    const activeByPersonId = new Map(catalogPeople.map((person) => [person.id_pessoa, person.ativo]));
    const registered = page.items
      .filter((launch) => launch.estado === "ENVIADA" || launch.estado === "APROVADA")
      .flatMap((launch) => launch.itens.map((item) => ({ launch, item })))
      .filter(({ item }) => (!filters.data_de || item.data_entrega >= filters.data_de)
        && (!filters.data_ate || item.data_entrega <= filters.data_ate)
        && (!filters.id_localidade || item.id_localidade === filters.id_localidade)
        && (!filters.tipo_transporte_entrega || item.participantes.every((person) => person.tipo_transporte_entrega === filters.tipo_transporte_entrega)));
    const registeredOperations = registered.flatMap(({ launch, item }) =>
      operationRows(item).map((operationRow) => ({ launch, item, ...operationRow })),
    );

    const itemByCode = new Map(registered.map(({ item }) => [item.codigo_item_lancamento, item]));
    const feedbackPage = await demoFeedbackApi.list({ limit: 500, offset: 0 });
    const feedback = feedbackPage.items.filter((entry) => itemByCode.has(entry.codigo_item_lancamento)
      && (!filters.data_de || entry.data_feedback >= filters.data_de)
      && (!filters.data_ate || entry.data_feedback <= filters.data_ate));

    const people = new Map<number, {
      name: string; role: string; teams: Set<string>; planned: number; completed: number;
      notCompleted: number; deliveryCompleted: number; deliveryNotCompleted: number;
      collectionCompleted: number; collectionNotCompleted: number; praise: number; complaint: number;
      reasons: Map<string, { id: number; operation: "ENTREGA" | "COLETA"; name: string; group: string | null; quantity: number }>;
    }>();
    const teams = new Map<string, {
      name: string; members: number[]; idMotorista: number | null; motorista: string | null;
      launches: Set<string>; planned: number;
      completed: number; notCompleted: number; deliveryCompleted: number; deliveryNotCompleted: number;
      collectionCompleted: number; collectionNotCompleted: number; praise: number; complaint: number;
    }>();
    const teamByItem = new Map<string, string>();
    const teamOperations = new Map<string, {
      ENTREGA: { completed: number; notCompleted: number };
      COLETA: { completed: number; notCompleted: number };
    }>();
    const teamReasons = new Map<string, Map<string, {
      id: number; operation: Operation; name: string; group: string | null; quantity: number;
    }>>();
    const localities = new Map<number, {
      name: string; launches: Set<string>; planned: number; completed: number;
      notCompleted: number; deliveryCompleted: number; deliveryNotCompleted: number;
      collectionCompleted: number; collectionNotCompleted: number; praise: number; complaint: number;
    }>();
    const reasons = new Map<string, { id: number; operation: "ENTREGA" | "COLETA"; name: string; group: string | null; quantity: number }>();
    const deliveryTypes = new Map<string | null, {
      records: number; planned: number; completed: number; notCompleted: number;
      deliveryRecords: number; collectionRecords: number; deliveryPlanned: number;
      deliveryCompleted: number; deliveryNotCompleted: number; collectionPlanned: number;
      collectionCompleted: number; collectionNotCompleted: number;
      drivers: Map<number, {
        name: string; planned: number; completed: number; notCompleted: number;
        deliveryPlanned: number; deliveryCompleted: number; deliveryNotCompleted: number;
        collectionPlanned: number; collectionCompleted: number; collectionNotCompleted: number;
        motivos: Map<string, { id: number; operation: Operation; name: string; group: string | null; quantity: number }>;
      }>;
    }>();
    const days = new Map<string, {
      planned: number; completed: number; notCompleted: number;
      deliveryCompleted: number; deliveryNotCompleted: number;
      collectionCompleted: number; collectionNotCompleted: number;
    }>();

    for (const { launch, item, operation, completed, notCompleted } of registeredOperations) {
      const planned = completed + notCompleted;
      const locality = localities.get(item.id_localidade) ?? {
        name: item.nome_localidade, launches: new Set<string>(), planned: 0,
        completed: 0, notCompleted: 0, deliveryCompleted: 0, deliveryNotCompleted: 0,
        collectionCompleted: 0, collectionNotCompleted: 0, praise: 0, complaint: 0,
      };
      locality.launches.add(launch.codigo_lancamento);
      locality.planned += planned;
      locality.completed += completed;
      locality.notCompleted += notCompleted;
      if (operation === "ENTREGA") {
        locality.deliveryCompleted += completed;
        locality.deliveryNotCompleted += notCompleted;
      } else {
        locality.collectionCompleted += completed;
        locality.collectionNotCompleted += notCompleted;
      }
      localities.set(item.id_localidade, locality);

      const day = days.get(item.data_entrega) ?? {
        planned: 0, completed: 0, notCompleted: 0,
        deliveryCompleted: 0, deliveryNotCompleted: 0,
        collectionCompleted: 0, collectionNotCompleted: 0,
      };
      day.planned += planned;
      day.completed += completed;
      day.notCompleted += notCompleted;
      if (operation === "ENTREGA") {
        day.deliveryCompleted += completed;
        day.deliveryNotCompleted += notCompleted;
      } else {
        day.collectionCompleted += completed;
        day.collectionNotCompleted += notCompleted;
      }
      days.set(item.data_entrega, day);

      for (const reason of item.motivos.filter((entry) => (entry.tipo_operacao ?? (item.tipo_operacao === "COLETA" ? "COLETA" : "ENTREGA")) === operation)) {
        const reasonKey = `${operation}:${reason.id_motivo_nao_entrega}`;
        const current = reasons.get(reasonKey) ?? {
          id: reason.id_motivo_nao_entrega, operation, name: reason.descricao_motivo, group: reason.grupo_motivo, quantity: 0,
        };
        current.quantity += reason.quantidade;
        reasons.set(reasonKey, current);
      }

      const knownTypes = new Set(item.participantes
        .map((person) => person.tipo_transporte_entrega)
        .filter((type): type is DeliveryTransportType => type !== null));
      const hasUnclassifiedParticipant = item.participantes.some((person) => !person.tipo_transporte_entrega);
      const deliveryType = knownTypes.size > 1
        ? "MISTO"
        : hasUnclassifiedParticipant
          ? null
          : [...knownTypes][0] ?? null;
      const typeTotals = deliveryTypes.get(deliveryType) ?? {
        records: 0, planned: 0, completed: 0, notCompleted: 0,
        deliveryRecords: 0, collectionRecords: 0, deliveryPlanned: 0,
        deliveryCompleted: 0, deliveryNotCompleted: 0, collectionPlanned: 0,
        collectionCompleted: 0, collectionNotCompleted: 0,
        drivers: new Map(),
      };
      typeTotals.records += 1;
      typeTotals.planned += planned;
      typeTotals.completed += completed;
      typeTotals.notCompleted += notCompleted;
      const driver = item.participantes.find((person) => person.papel_participante === "MOTORISTA");
      if (driver) {
        const driverTotals = typeTotals.drivers.get(driver.id_pessoa) ?? {
          name: driver.nome_exibicao, planned: 0, completed: 0, notCompleted: 0,
          deliveryPlanned: 0, deliveryCompleted: 0, deliveryNotCompleted: 0,
          collectionPlanned: 0, collectionCompleted: 0, collectionNotCompleted: 0,
          motivos: new Map(),
        };
        driverTotals.planned += planned;
        driverTotals.completed += completed;
        driverTotals.notCompleted += notCompleted;
        if (operation === "ENTREGA") {
          driverTotals.deliveryPlanned += planned;
          driverTotals.deliveryCompleted += completed;
          driverTotals.deliveryNotCompleted += notCompleted;
        } else {
          driverTotals.collectionPlanned += planned;
          driverTotals.collectionCompleted += completed;
          driverTotals.collectionNotCompleted += notCompleted;
        }
        for (const reason of item.motivos.filter((entry) => (entry.tipo_operacao ?? (item.tipo_operacao === "COLETA" ? "COLETA" : "ENTREGA")) === operation)) {
          const motiveKey = `${operation}:${reason.id_motivo_nao_entrega}`;
          const motive = driverTotals.motivos.get(motiveKey) ?? {
            id: reason.id_motivo_nao_entrega,
            operation,
            name: reason.descricao_motivo,
            group: reason.grupo_motivo,
            quantity: 0,
          };
          motive.quantity += reason.quantidade;
          driverTotals.motivos.set(motiveKey, motive);
        }
        typeTotals.drivers.set(driver.id_pessoa, driverTotals);
      }
      if (operation === "ENTREGA") {
        typeTotals.deliveryRecords += 1;
        typeTotals.deliveryPlanned += planned;
        typeTotals.deliveryCompleted += completed;
        typeTotals.deliveryNotCompleted += notCompleted;
      } else {
        typeTotals.collectionRecords += 1;
        typeTotals.collectionPlanned += planned;
        typeTotals.collectionCompleted += completed;
        typeTotals.collectionNotCompleted += notCompleted;
      }
      deliveryTypes.set(deliveryType, typeTotals);

      const ordered = [...item.participantes].sort((a, b) =>
        (a.papel_participante === "MOTORISTA" ? 0 : 1) - (b.papel_participante === "MOTORISTA" ? 0 : 1)
        || a.ordem - b.ordem || a.id_pessoa - b.id_pessoa);
      const leadDriver = ordered.find((person) => person.papel_participante === "MOTORISTA");
      const teamKey = ordered.map((person) => person.id_pessoa).join(":");
      teamByItem.set(item.codigo_item_lancamento, teamKey);
      const team = teams.get(teamKey) ?? {
        name: ordered.map((person) => person.nome_exibicao).join(" · "),
        members: ordered.map((person) => person.id_pessoa),
        idMotorista: leadDriver?.id_pessoa ?? null,
        motorista: leadDriver?.nome_exibicao ?? null,
        launches: new Set<string>(),
        planned: 0, completed: 0, notCompleted: 0,
        deliveryCompleted: 0, deliveryNotCompleted: 0, collectionCompleted: 0, collectionNotCompleted: 0,
        praise: 0, complaint: 0,
      };
      team.launches.add(launch.codigo_lancamento);
      team.planned += planned;
      team.completed += completed;
      team.notCompleted += notCompleted;
      if (operation === "ENTREGA") {
        team.deliveryCompleted += completed;
        team.deliveryNotCompleted += notCompleted;
      } else {
        team.collectionCompleted += completed;
        team.collectionNotCompleted += notCompleted;
      }
      teams.set(teamKey, team);

      const operationTotals = teamOperations.get(teamKey) ?? {
        ENTREGA: { completed: 0, notCompleted: 0 },
        COLETA: { completed: 0, notCompleted: 0 },
      };
      operationTotals[operation].completed += completed;
      operationTotals[operation].notCompleted += notCompleted;
      teamOperations.set(teamKey, operationTotals);
      for (const reason of item.motivos.filter((entry) => (entry.tipo_operacao ?? (item.tipo_operacao === "COLETA" ? "COLETA" : "ENTREGA")) === operation)) {
        const reasonKey = `${operation}:${reason.id_motivo_nao_entrega}`;
        const teamReasonMap = teamReasons.get(teamKey) ?? new Map();
        const teamReason = teamReasonMap.get(reasonKey) ?? {
          id: reason.id_motivo_nao_entrega,
          operation,
          name: reason.descricao_motivo,
          group: reason.grupo_motivo,
          quantity: 0,
        };
        teamReason.quantity += reason.quantidade;
        teamReasonMap.set(reasonKey, teamReason);
        teamReasons.set(teamKey, teamReasonMap);
      }

      for (const participant of ordered) {
        const person = people.get(participant.id_pessoa) ?? {
          name: participant.nome_exibicao, role: participant.papel_participante,
          teams: new Set<string>(), planned: 0, completed: 0, notCompleted: 0,
          deliveryCompleted: 0, deliveryNotCompleted: 0, collectionCompleted: 0, collectionNotCompleted: 0,
          praise: 0, complaint: 0, reasons: new Map(),
        };
        person.teams.add(teamKey);
        // O resultado é lançado por equipe. Cada integrante recebe o resultado
        // das equipes em que participou para poder compor o ranking conjunto.
        person.planned += planned;
        person.completed += completed;
        person.notCompleted += notCompleted;
        if (operation === "ENTREGA") {
          person.deliveryCompleted += completed;
          person.deliveryNotCompleted += notCompleted;
        } else {
          person.collectionCompleted += completed;
          person.collectionNotCompleted += notCompleted;
        }
        for (const reason of item.motivos.filter((entry) => (entry.tipo_operacao ?? (item.tipo_operacao === "COLETA" ? "COLETA" : "ENTREGA")) === operation)) {
          const reasonKey = `${operation}:${reason.id_motivo_nao_entrega}`;
          const reasonTotal = person.reasons.get(reasonKey) ?? {
            id: reason.id_motivo_nao_entrega,
            operation,
            name: reason.descricao_motivo,
            group: reason.grupo_motivo,
            quantity: 0,
          };
          reasonTotal.quantity += reason.quantidade;
          person.reasons.set(reasonKey, reasonTotal);
        }
        people.set(participant.id_pessoa, person);
      }
    }

    let praise = 0;
    let complaint = 0;
    for (const entry of feedback) {
      const metric = entry.tipo === "ELOGIO" ? "praise" : "complaint";
      if (metric === "praise") praise += 1;
      else complaint += 1;
      for (const participant of entry.participantes) {
        const person = people.get(participant.id_pessoa);
        if (person) person[metric] += 1;
      }
      const team = teams.get(teamByItem.get(entry.codigo_item_lancamento) ?? "");
      if (team) team[metric] += 1;
      const item = itemByCode.get(entry.codigo_item_lancamento);
      const locality = item ? localities.get(item.id_localidade) : undefined;
      if (locality) locality[metric] += 1;
    }

    const completed = registeredOperations.reduce((sum, item) => sum + item.completed, 0);
    const notCompleted = registeredOperations.reduce((sum, item) => sum + item.notCompleted, 0);
    const planned = completed + notCompleted;
    const operationTotals = {
      ENTREGA: { completed: 0, notCompleted: 0 },
      COLETA: { completed: 0, notCompleted: 0 },
    };
    for (const { operation, completed: operationCompleted, notCompleted: operationNotCompleted } of registeredOperations) {
      operationTotals[operation].completed += operationCompleted;
      operationTotals[operation].notCompleted += operationNotCompleted;
    }
    const reasonGroups = new Map<string, { operation: "ENTREGA" | "COLETA"; group: string | null; quantity: number }>();
    for (const reason of reasons.values()) {
      const groupKey = `${reason.operation}:${reason.group ?? ""}`;
      const group = reasonGroups.get(groupKey) ?? { operation: reason.operation, group: reason.group, quantity: 0 };
      group.quantity += reason.quantity;
      reasonGroups.set(groupKey, group);
    }

    const teamReasonOutput = (teamKey: string) => {
      const operationTotals = teamOperations.get(teamKey);
      return [...(teamReasons.get(teamKey)?.values() ?? [])].map((reason) => {
        const totals = operationTotals?.[reason.operation] ?? { completed: 0, notCompleted: 0 };
        const total = totals.completed + totals.notCompleted;
        return {
          tipo_operacao: reason.operation,
          id_motivo: reason.id,
          motivo: reason.name,
          grupo_motivo: reason.group,
          quantidade: reason.quantity,
          percentual_das_nao_realizadas: percentage(reason.quantity, totals.notCompleted),
          incidencia_sobre_total: percentage(reason.quantity, total),
        };
      }).sort((a, b) => b.quantidade - a.quantidade || a.motivo.localeCompare(b.motivo, "pt-BR"));
    };

    const reasonTeamsOutput = (operation: Operation, reasonId: number) => [...teams.entries()]
      .flatMap(([teamKey, team]) => {
        const reason = teamReasons.get(teamKey)?.get(`${operation}:${reasonId}`);
        return reason ? [{
          chave: teamKey,
          equipe: team.name,
          quantidade: reason.quantity,
          id_motorista: team.idMotorista,
          motorista: team.motorista,
        }] : [];
      })
      .sort((a, b) => b.quantidade - a.quantidade || a.equipe.localeCompare(b.equipe, "pt-BR"));

    const byPeople = [...people.entries()].map(([id, value]) => ({
      id_pessoa: id, nome: value.name, funcao: value.role,
      ativo: activeByPersonId.get(id) ?? true,
      equipes: value.teams.size, itens_planejados: value.planned,
      realizadas: value.completed, nao_realizadas: value.notCompleted,
      taxa_realizacao: percentage(value.completed, value.planned),
      otif_percentual: percentage(value.notCompleted, value.planned),
      entregas_realizadas: value.deliveryCompleted,
      entregas_nao_realizadas: value.deliveryNotCompleted,
      coletas_realizadas: value.collectionCompleted,
      coletas_nao_realizadas: value.collectionNotCompleted,
      elogios: value.praise, reclamacoes: value.complaint,
      score_atendimento: value.praise - value.complaint,
      motivos_da_equipe: [...value.reasons.values()].map((reason) => ({
        tipo_operacao: reason.operation,
        id_motivo: reason.id, motivo: reason.name, grupo_motivo: reason.group,
        quantidade: reason.quantity,
      })).sort((a, b) => b.quantidade - a.quantidade || a.motivo.localeCompare(b.motivo, "pt-BR")),
    })).sort((a, b) => (b.taxa_realizacao ?? -1) - (a.taxa_realizacao ?? -1)
      || b.score_atendimento - a.score_atendimento || b.realizadas - a.realizadas
      || a.nome.localeCompare(b.nome, "pt-BR"));

    return {
      data_de: filters.data_de ?? null,
      data_ate: filters.data_ate ?? null,
      id_localidade: filters.id_localidade ?? null,
      tipo_transporte_entrega: filters.tipo_transporte_entrega ?? null,
      resumo: {
        lancamentos_registrados: new Set(registered.map(({ launch }) => launch.codigo_lancamento)).size,
        itens_planejados: planned,
        entregas_realizadas: operationTotals.ENTREGA.completed,
        entregas_nao_realizadas: operationTotals.ENTREGA.notCompleted,
        coletas_realizadas: operationTotals.COLETA.completed,
        coletas_nao_realizadas: operationTotals.COLETA.notCompleted,
        taxa_realizacao: percentage(completed, planned),
        otif_percentual: percentage(notCompleted, planned),
      },
      feedback: { disponivel: true, elogios: praise, reclamacoes: complaint },
      evolucao: [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, value]) => ({
        data: date, planejadas: value.planned, realizadas: value.completed,
        nao_realizadas: value.notCompleted, taxa_realizacao: percentage(value.completed, value.planned),
        otif_percentual: percentage(value.notCompleted, value.planned),
        entregas_realizadas: value.deliveryCompleted,
        entregas_nao_realizadas: value.deliveryNotCompleted,
        coletas_realizadas: value.collectionCompleted,
        coletas_nao_realizadas: value.collectionNotCompleted,
      })),
      por_localidade: [...localities.entries()].map(([id, value]) => ({
        id_localidade: id, nome: value.name, lancamentos: value.launches.size,
        itens_planejados: value.planned, realizadas: value.completed,
        nao_realizadas: value.notCompleted, taxa_realizacao: percentage(value.completed, value.planned),
        otif_percentual: percentage(value.notCompleted, value.planned),
        entregas_realizadas: value.deliveryCompleted,
        entregas_nao_realizadas: value.deliveryNotCompleted,
        coletas_realizadas: value.collectionCompleted,
        coletas_nao_realizadas: value.collectionNotCompleted,
        elogios: value.praise, reclamacoes: value.complaint,
      })).sort((a, b) => b.itens_planejados - a.itens_planejados || a.nome.localeCompare(b.nome, "pt-BR")),
      por_motivo: [...reasons.values()].map((value) => ({
        tipo_operacao: value.operation,
        id_motivo: value.id,
        motivo: value.name,
        grupo_motivo: value.group,
        quantidade: value.quantity,
        percentual_das_nao_realizadas: percentage(value.quantity, operationTotals[value.operation].notCompleted),
        incidencia_sobre_total: percentage(value.quantity, operationTotals[value.operation].completed + operationTotals[value.operation].notCompleted),
        equipes: reasonTeamsOutput(value.operation, value.id),
      })).sort((a, b) => b.quantidade - a.quantidade || a.motivo.localeCompare(b.motivo, "pt-BR")),
      por_grupo_motivo: [...reasonGroups.values()].map(({ operation, group, quantity }) => ({
        tipo_operacao: operation,
        grupo_motivo: group,
        quantidade: quantity,
        percentual_das_nao_realizadas: percentage(quantity, operationTotals[operation].notCompleted),
        incidencia_sobre_total: percentage(quantity, operationTotals[operation].completed + operationTotals[operation].notCompleted),
      })).sort((a, b) => b.quantidade - a.quantidade),
      por_tipo_entrega: [...deliveryTypes.entries()].map(([type, value]) => ({
        tipo_transporte_entrega: type,
        registros_entrega: value.deliveryRecords,
        registros_coleta: value.collectionRecords,
        itens_planejados: value.planned,
        realizadas: value.completed,
        nao_realizadas: value.notCompleted,
        entregas_planejadas: value.deliveryPlanned,
        entregas_realizadas: value.deliveryCompleted,
        entregas_nao_realizadas: value.deliveryNotCompleted,
        coletas_planejadas: value.collectionPlanned,
        coletas_realizadas: value.collectionCompleted,
        coletas_nao_realizadas: value.collectionNotCompleted,
        taxa_realizacao: percentage(value.completed, value.planned),
        otif_percentual: percentage(value.notCompleted, value.planned),
        motoristas: [...value.drivers.entries()].map(([id_pessoa, driver]) => ({
          id_pessoa,
          nome: driver.name,
          entregas_planejadas: driver.deliveryPlanned,
          entregas_realizadas: driver.deliveryCompleted,
          entregas_nao_realizadas: driver.deliveryNotCompleted,
          coletas_planejadas: driver.collectionPlanned,
          coletas_realizadas: driver.collectionCompleted,
          coletas_nao_realizadas: driver.collectionNotCompleted,
          taxa_realizacao: percentage(driver.completed, driver.planned),
          motivos: [...driver.motivos.values()].map((motive) => ({
            tipo_operacao: motive.operation,
            id_motivo: motive.id,
            motivo: motive.name,
            grupo_motivo: motive.group,
            quantidade: motive.quantity,
          })).sort((a, b) => b.quantidade - a.quantidade || a.motivo.localeCompare(b.motivo, "pt-BR")),
        })).sort((a, b) => b.entregas_nao_realizadas - a.entregas_nao_realizadas
          || b.entregas_realizadas - a.entregas_realizadas || a.nome.localeCompare(b.nome, "pt-BR")),
      })),
      por_pessoa: byPeople,
      por_equipe: [...teams.entries()].map(([key, value]) => ({
        chave: key, equipe: value.name,
        id_motorista: value.idMotorista, motorista: value.motorista,
        itens_planejados: value.planned,
        realizadas: value.completed, nao_realizadas: value.notCompleted,
        taxa_realizacao: percentage(value.completed, value.planned),
        otif_percentual: percentage(value.notCompleted, value.planned),
        entregas_realizadas: value.deliveryCompleted,
        entregas_nao_realizadas: value.deliveryNotCompleted,
        coletas_realizadas: value.collectionCompleted,
        coletas_nao_realizadas: value.collectionNotCompleted,
        lancamentos: value.launches.size, elogios: value.praise, reclamacoes: value.complaint,
        motivos: teamReasonOutput(key),
      })).sort((a, b) => (b.taxa_realizacao ?? -1) - (a.taxa_realizacao ?? -1)
        || b.itens_planejados - a.itens_planejados || a.equipe.localeCompare(b.equipe, "pt-BR")),
    };
  },
  async transport(filters: TransportDashboardFilters = {}): Promise<TransportDashboardResponse> {
    const [freightPage, deliveryPage] = await Promise.all([
      freightsDemoApi.list({ data_de: filters.data_de, data_ate: filters.data_ate, limit: 500, offset: 0 }),
      demoApi.listDeliveries({ estado: "LANÇADO", data_de: filters.data_de, data_ate: filters.data_ate, limit: 500, offset: 0 }),
    ]);
    const freights = freightPage.items.filter((item) => !item.cancelado);
    const deliveryRecords: TransportDeliveryRecord[] = deliveryPage.items.flatMap((launch) => launch.itens
      .filter((item) => (!filters.data_de || item.data_entrega >= filters.data_de)
        && (!filters.data_ate || item.data_entrega <= filters.data_ate))
      .filter((item) => item.quantidade_realizada + item.quantidade_nao_realizada > 0)
      .map((item) => {
        const driver = item.participantes.find((person) => person.papel_participante === "MOTORISTA");
        return {
          launchCode: launch.codigo_lancamento,
          item,
          carrier: deliveryCarrier(driver),
          driver: driver?.nome_exibicao ?? null,
        };
      }));

    const carrierLabels = new Map<string, string>();
    const paymentMap = new Map<string, { total: number; fretes_count: number; known_count: number }>();
    const rateMap = new Map<string, { gross: number; invoice: number; known_count: number }>();
    const kmMap = new Map<string, { total_km: number; known_count: number }>();

    for (const freight of freights) {
      const carrier = freightCarrier(freight);
      carrierLabels.set(carrier.key, carrier.label);

      const pay = paymentMap.get(carrier.key) ?? { total: 0, fretes_count: 0, known_count: 0 };
      pay.fretes_count += 1;
      const amount = transportPaymentAmount(freight);
      if (amount !== null) {
        pay.total += amount;
        pay.known_count += 1;
      }
      paymentMap.set(carrier.key, pay);

      const gross = numericValue(freight.valor_frete_bruto);
      const invoice = numericValue(freight.valor_nota);
      if (gross !== null && invoice !== null && invoice > 0) {
        const rate = rateMap.get(carrier.key) ?? { gross: 0, invoice: 0, known_count: 0 };
        rate.gross += gross;
        rate.invoice += invoice;
        rate.known_count += 1;
        rateMap.set(carrier.key, rate);
      }

      const km = transportKilometers(freight);
      if (km !== null) {
        const kmEntry = kmMap.get(carrier.key) ?? { total_km: 0, known_count: 0 };
        kmEntry.total_km += km;
        kmEntry.known_count += 1;
        kmMap.set(carrier.key, kmEntry);
      }
    }

    const deliveryCarrierMap = new Map<string, { planned: number; realized: number; not_realized: number; occurrences: number }>();
    const cityMap = new Map<string, { planned: number; realized: number; not_realized: number; occurrences: number }>();

    for (const record of deliveryRecords) {
      carrierLabels.set(record.carrier.key, record.carrier.label);
      const realized = record.item.quantidade_realizada;
      const notRealized = record.item.quantidade_nao_realizada;
      const planned = realized + notRealized;
      const occurrences = deliveryOccurrenceCount(record);

      const dc = deliveryCarrierMap.get(record.carrier.key) ?? { planned: 0, realized: 0, not_realized: 0, occurrences: 0 };
      dc.planned += planned;
      dc.realized += realized;
      dc.not_realized += notRealized;
      dc.occurrences += occurrences;
      deliveryCarrierMap.set(record.carrier.key, dc);

      const city = deliveryCityRegionLabel(record.item);
      const ct = cityMap.get(city) ?? { planned: 0, realized: 0, not_realized: 0, occurrences: 0 };
      ct.planned += planned;
      ct.realized += realized;
      ct.not_realized += notRealized;
      ct.occurrences += occurrences;
      cityMap.set(city, ct);
    }

    return {
      data_de: filters.data_de ?? null,
      data_ate: filters.data_ate ?? null,
      total_fretes: freights.length,
      total_registros_entrega: deliveryRecords.length,
      pagamentos: [...paymentMap.entries()].map(([key, entry]) => ({
        key,
        label: carrierLabels.get(key) ?? key,
        total: Math.round(entry.total * 100) / 100,
        fretes_count: entry.fretes_count,
        known_count: entry.known_count,
      })).sort((a, b) => b.total - a.total || a.label.localeCompare(b.label, "pt-BR")),
      percentuais_frete: [...rateMap.entries()]
        .filter(([, entry]) => entry.invoice > 0)
        .map(([key, entry]) => ({
          key,
          label: carrierLabels.get(key) ?? key,
          percentual: (entry.gross / entry.invoice) * 100,
          known_count: entry.known_count,
        })).sort((a, b) => b.percentual - a.percentual || a.label.localeCompare(b.label, "pt-BR")),
      entregas_transportadora: [...deliveryCarrierMap.entries()].map(([key, entry]) => ({
        key,
        label: carrierLabels.get(key) ?? key,
        ...entry,
        accuracy: entry.planned ? (entry.realized / entry.planned) * 100 : null,
      })).sort((a, b) => b.planned - a.planned || a.label.localeCompare(b.label, "pt-BR")),
      km_rodado: [...kmMap.entries()].map(([key, entry]) => ({
        key,
        label: carrierLabels.get(key) ?? key,
        total_km: Math.round(entry.total_km * 1000) / 1000,
        known_count: entry.known_count,
      })).sort((a, b) => b.total_km - a.total_km || a.label.localeCompare(b.label, "pt-BR")),
      entregas_cidade: [...cityMap.entries()].map(([city, entry]) => ({
        city,
        ...entry,
      })).sort((a, b) => b.planned - a.planned || a.city.localeCompare(b.city, "pt-BR")),
    };
  },
  async transportDetails(filters: TransportDetailFilters): Promise<TransportDashboardDetailResponse> {
    const [freightPage, deliveryPage] = await Promise.all([
      filters.kind === "carrier"
        ? freightsDemoApi.list({ data_de: filters.data_de, data_ate: filters.data_ate, limit: 500, offset: 0 })
        : Promise.resolve({ items: [] as FreightResponse[], total: 0, limit: 0, offset: 0 }),
      demoApi.listDeliveries({ estado: "LANÇADO", data_de: filters.data_de, data_ate: filters.data_ate, limit: 500, offset: 0 }),
    ]);

    const matchedFreights = freightPage.items
      .filter((item) => !item.cancelado && filters.kind === "carrier" && freightCarrier(item).key === filters.key)
      .sort((a, b) => b.data_servico.localeCompare(a.data_servico) || b.codigo_frete.localeCompare(a.codigo_frete));

    let paymentTotal = 0;
    let paymentCount = 0;
    let kmTotal = 0;
    let kmCount = 0;
    let rateGross = 0;
    let rateInvoice = 0;
    let rateCount = 0;
    for (const freight of matchedFreights) {
      const amount = transportPaymentAmount(freight);
      if (amount !== null) {
        paymentTotal += amount;
        paymentCount += 1;
      }
      const km = transportKilometers(freight);
      if (km !== null) {
        kmTotal += km;
        kmCount += 1;
      }
      const gross = numericValue(freight.valor_frete_bruto);
      const invoice = numericValue(freight.valor_nota);
      if (gross !== null && invoice !== null && invoice > 0) {
        rateGross += gross;
        rateInvoice += invoice;
        rateCount += 1;
      }
    }

    const matchedDeliveries: TransportDeliveryRecord[] = deliveryPage.items.flatMap((launch) => launch.itens
      .filter((item) => (!filters.data_de || item.data_entrega >= filters.data_de)
        && (!filters.data_ate || item.data_entrega <= filters.data_ate))
      .filter((item) => item.quantidade_realizada + item.quantidade_nao_realizada > 0)
      .map((item) => {
        const driver = item.participantes.find((person) => person.papel_participante === "MOTORISTA");
        return {
          launchCode: launch.codigo_lancamento,
          item,
          carrier: deliveryCarrier(driver),
          driver: driver?.nome_exibicao ?? null,
        };
      }))
      .filter((record) => (filters.kind === "carrier"
        ? record.carrier.key === filters.key
        : deliveryCityRegionLabel(record.item) === filters.key))
      .sort((a, b) => b.item.data_entrega.localeCompare(a.item.data_entrega)
        || a.item.nome_localidade.localeCompare(b.item.nome_localidade, "pt-BR"));

    const realized = matchedDeliveries.reduce((sum, record) => sum + record.item.quantidade_realizada, 0);
    const notRealized = matchedDeliveries.reduce((sum, record) => sum + record.item.quantidade_nao_realizada, 0);
    const planned = realized + notRealized;
    const occurrences = matchedDeliveries.reduce((sum, record) => sum + deliveryOccurrenceCount(record), 0);

    const freightLimit = filters.freight_limit ?? 10;
    const freightOffset = filters.freight_offset ?? 0;
    const deliveryLimit = filters.delivery_limit ?? 10;
    const deliveryOffset = filters.delivery_offset ?? 0;

    return {
      kind: filters.kind,
      key: filters.key,
      data_de: filters.data_de ?? null,
      data_ate: filters.data_ate ?? null,
      totals: {
        fretes_count: matchedFreights.length,
        pagamento_total: Math.round(paymentTotal * 100) / 100,
        pagamento_count: paymentCount,
        percentual_frete: rateInvoice > 0 ? (rateGross / rateInvoice) * 100 : null,
        percentual_count: rateCount,
        km_total: Math.round(kmTotal * 1000) / 1000,
        km_count: kmCount,
        registros_entrega: matchedDeliveries.length,
        entregas_planejadas: planned,
        entregas_realizadas: realized,
        entregas_nao_realizadas: notRealized,
        ocorrencias: occurrences,
        taxa_acerto: planned > 0 ? (realized / planned) * 100 : null,
      },
      fretes: {
        items: matchedFreights.slice(freightOffset, freightOffset + freightLimit),
        total: matchedFreights.length,
        limit: freightLimit,
        offset: freightOffset,
      },
      entregas: {
        items: matchedDeliveries.slice(deliveryOffset, deliveryOffset + deliveryLimit).map((record) => ({
          codigo_lancamento: record.launchCode,
          codigo_item_lancamento: record.item.codigo_item_lancamento,
          data_entrega: record.item.data_entrega,
          id_localidade: record.item.id_localidade,
          codigo_localidade: record.item.codigo_localidade,
          nome_localidade: record.item.nome_localidade,
          cidade: record.item.cidade ?? null,
          uf: record.item.uf ?? null,
          carrier_label: record.carrier.label,
          driver: record.driver,
          quantidade_realizada: record.item.quantidade_realizada,
          quantidade_nao_realizada: record.item.quantidade_nao_realizada,
          ocorrencias: deliveryOccurrenceCount(record),
          quantidade_reclamacoes: record.item.quantidade_reclamacoes ?? 0,
          quantidade_elogios: record.item.quantidade_elogios ?? 0,
          observacao: record.item.observacao ?? null,
          participantes: record.item.participantes.map((person) => ({
            nome_exibicao: person.nome_exibicao,
            papel_participante: person.papel_participante,
          })),
          motivos: record.item.motivos
            .filter((reason) => reason.tipo_operacao === "ENTREGA")
            .map((reason) => ({
              descricao_motivo: reason.descricao_motivo,
              quantidade: reason.quantidade,
            })),
        })),
        total: matchedDeliveries.length,
        limit: deliveryLimit,
        offset: deliveryOffset,
      },
    };
  },
};
