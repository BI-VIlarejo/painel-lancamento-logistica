/**
 * Cliente HTTP do Portal RH/Supervisão para o módulo Controle do Ônibus (`/api/v1/onibus`).
 *
 * Encaminha automaticamente para `onibusDemoApi` quando `VITE_DEMO_MODE=true`,
 * além de reunir o parser de importação CSV e formatadores BRT/domínio usados pelas telas.
 */

import { apiBlob, apiRequest, isDemoMode } from "../../shared/api/apiClient";
import { parseUtcTimestamp } from "../../shared/dateTime";
import { generateUuid } from "../../shared/uuid";
import { onibusDemoApi } from "./demoApi";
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
  OnibusPendenciaListFilters,
  OnibusPendenciaPage,
  OnibusPendenciaRegistrarRequest,
  OnibusPessoa,
  OnibusPessoaCreate,
  OnibusPessoaCsvImportRequest,
  OnibusPessoaCsvImportResponse,
  OnibusPessoaCsvRowInput,
  OnibusPessoaEmbarquePage,
  OnibusPessoaListFilters,
  OnibusPessoaPage,
  OnibusPessoaPinInput,
  OnibusPessoaSearchItem,
  OnibusPessoaUpdate,
  OnibusPessoaUsoFilters,
  OnibusRegistroManualAvulsoRequest,
  OnibusRegistroManualResponse,
  OnibusRota,
  OnibusRotaCreate,
  OnibusRotaUpdate,
  OnibusSentido,
  OnibusTentativaListFilters,
  OnibusTerminal,
  OnibusTerminalCreate,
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

function withQuery(path: string, params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== "") {
      search.set(key, String(value));
    }
  });
  const query = search.toString();
  return query ? `${path}?${query}` : path;
}

export const onibusApi = {
  listVeiculos(ativo?: boolean): Promise<OnibusVeiculo[]> {
    if (isDemoMode) return onibusDemoApi.listVeiculos(ativo);
    return apiRequest<OnibusVeiculo[]>(withQuery("/onibus/veiculos", { ativo }));
  },
  createVeiculo(payload: OnibusVeiculoCreate): Promise<OnibusVeiculo> {
    if (isDemoMode) return onibusDemoApi.createVeiculo(payload);
    return apiRequest<OnibusVeiculo>("/onibus/veiculos", { method: "POST", body: payload });
  },
  updateVeiculo(id: number, payload: OnibusVeiculoUpdate): Promise<OnibusVeiculo> {
    if (isDemoMode) return onibusDemoApi.updateVeiculo(id, payload);
    return apiRequest<OnibusVeiculo>(`/onibus/veiculos/${id}`, { method: "PATCH", body: payload });
  },
  syncVeiculoCobli(id: number): Promise<OnibusVeiculo> {
    if (isDemoMode) return onibusDemoApi.syncVeiculoCobli(id);
    return apiRequest<OnibusVeiculo>(`/onibus/veiculos/${id}/vincular-cobli`, { method: "POST" });
  },

  listRotas(ativo?: boolean): Promise<OnibusRota[]> {
    if (isDemoMode) return onibusDemoApi.listRotas(ativo);
    return apiRequest<OnibusRota[]>(withQuery("/onibus/rotas", { ativo }));
  },
  createRota(payload: OnibusRotaCreate): Promise<OnibusRota> {
    if (isDemoMode) return onibusDemoApi.createRota(payload);
    return apiRequest<OnibusRota>("/onibus/rotas", { method: "POST", body: payload });
  },
  updateRota(id: number, payload: OnibusRotaUpdate): Promise<OnibusRota> {
    if (isDemoMode) return onibusDemoApi.updateRota(id, payload);
    return apiRequest<OnibusRota>(`/onibus/rotas/${id}`, { method: "PATCH", body: payload });
  },

  listTerminais(ativo?: boolean): Promise<OnibusTerminal[]> {
    if (isDemoMode) return onibusDemoApi.listTerminais(ativo);
    return apiRequest<OnibusTerminal[]>(withQuery("/onibus/terminais", { ativo }));
  },
  createTerminal(payload: OnibusTerminalCreate): Promise<OnibusTerminal> {
    if (isDemoMode) return onibusDemoApi.createTerminal(payload);
    return apiRequest<OnibusTerminal>("/onibus/terminais", { method: "POST", body: payload });
  },
  updateTerminal(id: number, payload: OnibusTerminalUpdate): Promise<OnibusTerminal> {
    if (isDemoMode) return onibusDemoApi.updateTerminal(id, payload);
    return apiRequest<OnibusTerminal>(`/onibus/terminais/${id}`, { method: "PATCH", body: payload });
  },
  generatePairingCode(id: number): Promise<OnibusPairingCodeResponse> {
    if (isDemoMode) return onibusDemoApi.generatePairingCode(id);
    return apiRequest<OnibusPairingCodeResponse>(`/onibus/terminais/${id}/codigo-pareamento`, {
      method: "POST",
    });
  },
  getUniversalCadastroPinStatus(): Promise<OnibusUniversalCadastroPinStatus> {
    if (isDemoMode) return onibusDemoApi.getUniversalCadastroPinStatus();
    return apiRequest<OnibusUniversalCadastroPinStatus>("/onibus/config/pin-cadastro-motorista");
  },
  setUniversalCadastroPin(payload: OnibusPessoaPinInput): Promise<OnibusUniversalCadastroPinStatus> {
    if (isDemoMode) return onibusDemoApi.setUniversalCadastroPin(payload);
    return apiRequest<OnibusUniversalCadastroPinStatus>("/onibus/config/pin-cadastro-motorista", {
      method: "PUT",
      body: payload,
    });
  },
  clearUniversalCadastroPin(): Promise<OnibusUniversalCadastroPinStatus> {
    if (isDemoMode) return onibusDemoApi.clearUniversalCadastroPin();
    return apiRequest<OnibusUniversalCadastroPinStatus>("/onibus/config/pin-cadastro-motorista", {
      method: "DELETE",
    });
  },

  listPessoas(
    filters: OnibusPessoaListFilters = {},
    signal?: AbortSignal,
  ): Promise<OnibusPessoaPage> {
    if (isDemoMode) return onibusDemoApi.listPessoas(filters);
    return apiRequest<OnibusPessoaPage>(
      withQuery("/onibus/pessoas", {
        ativo: filters.ativo,
        papel: filters.papel,
        biometria_situacao: filters.biometria_situacao,
        busca: filters.busca?.trim() || undefined,
        limit: filters.limit,
        offset: filters.offset,
      }),
      { signal },
    );
  },
  createPessoa(payload: OnibusPessoaCreate): Promise<OnibusPessoa> {
    if (isDemoMode) return onibusDemoApi.createPessoa(payload);
    return apiRequest<OnibusPessoa>("/onibus/pessoas", { method: "POST", body: payload });
  },
  updatePessoa(id: number, payload: OnibusPessoaUpdate): Promise<OnibusPessoa> {
    if (isDemoMode) return onibusDemoApi.updatePessoa(id, payload);
    return apiRequest<OnibusPessoa>(`/onibus/pessoas/${id}`, { method: "PATCH", body: payload });
  },
  setDriverPin(id: number, payload: OnibusPessoaPinInput): Promise<OnibusPessoa> {
    if (isDemoMode) return onibusDemoApi.setDriverPin(id, payload);
    return apiRequest<OnibusPessoa>(`/onibus/pessoas/${id}/pin`, { method: "PUT", body: payload });
  },
  importPessoasCsv(payload: OnibusPessoaCsvImportRequest): Promise<OnibusPessoaCsvImportResponse> {
    if (isDemoMode) return onibusDemoApi.importPessoasCsv(payload);
    return apiRequest<OnibusPessoaCsvImportResponse>("/onibus/pessoas/importar", {
      method: "POST",
      body: payload,
    });
  },
  upsertBiometria(id: number, payload: OnibusBiometriaUpsertRequest): Promise<OnibusPessoa> {
    if (isDemoMode) return onibusDemoApi.upsertBiometria(id, payload);
    return apiRequest<OnibusPessoa>(`/onibus/pessoas/${id}/biometria`, {
      method: "PUT",
      body: payload,
    });
  },
  deleteBiometria(id: number): Promise<OnibusPessoa> {
    if (isDemoMode) return onibusDemoApi.deleteBiometria(id);
    return apiRequest<OnibusPessoa>(`/onibus/pessoas/${id}/biometria`, {
      method: "DELETE",
    });
  },
  refuseBiometria(id: number, payload: OnibusBiometriaRecusaRequest): Promise<OnibusPessoa> {
    if (isDemoMode) return onibusDemoApi.refuseBiometria(id, payload);
    return apiRequest<OnibusPessoa>(`/onibus/pessoas/${id}/biometria/recusa`, {
      method: "POST",
      body: payload,
    });
  },
  testBiometria(id: number, payload: OnibusBiometriaTesteRequest): Promise<OnibusBiometriaTesteResponse> {
    if (isDemoMode) return onibusDemoApi.testBiometria(id, payload);
    return apiRequest<OnibusBiometriaTesteResponse>(`/onibus/pessoas/${id}/biometria/testar`, {
      method: "POST",
      body: payload,
    });
  },

  searchPessoas(q: string): Promise<OnibusPessoaSearchItem[]> {
    if (isDemoMode) return onibusDemoApi.searchPessoas(q);
    return apiRequest<OnibusPessoaSearchItem[]>(withQuery("/onibus/pessoas/busca", { q: q.trim() }));
  },

  getPainel(): Promise<OnibusPainelResponse> {
    if (isDemoMode) return onibusDemoApi.getPainel();
    return apiRequest<OnibusPainelResponse>("/onibus/painel");
  },

  listPendencias(
    filters: OnibusPendenciaListFilters = {},
    signal?: AbortSignal,
  ): Promise<OnibusPendenciaPage> {
    if (isDemoMode) return onibusDemoApi.listPendencias(filters);
    return apiRequest<OnibusPendenciaPage>(
      withQuery("/onibus/pendencias", {
        situacao: filters.situacao ?? "PENDENTE",
        id_viagem: filters.id_viagem,
        limit: filters.limit,
        offset: filters.offset,
      }),
      { signal },
    );
  },

  resolvePendenciaRegistrar(
    idTentativa: number,
    payload: OnibusPendenciaRegistrarRequest,
  ): Promise<OnibusRegistroManualResponse> {
    if (isDemoMode) return onibusDemoApi.resolvePendenciaRegistrar(idTentativa, payload);
    return apiRequest<OnibusRegistroManualResponse>(`/onibus/pendencias/${idTentativa}/registrar`, {
      method: "POST",
      body: payload,
    });
  },

  discardPendencia(idTentativa: number, payload: OnibusPendenciaDescartarRequest): Promise<void> {
    if (isDemoMode) return onibusDemoApi.discardPendencia(idTentativa, payload);
    return apiRequest<void>(`/onibus/pendencias/${idTentativa}/descartar`, {
      method: "POST",
      body: payload,
    });
  },

  createManualBoarding(
    codigoViagem: string,
    payload: OnibusRegistroManualAvulsoRequest,
    idempotencyKey?: string,
  ): Promise<OnibusRegistroManualResponse> {
    if (isDemoMode) return onibusDemoApi.createManualBoarding(codigoViagem, payload);
    return apiRequest<OnibusRegistroManualResponse>(`/onibus/viagens/${codigoViagem}/registros-manuais`, {
      method: "POST",
      body: payload,
      idempotencyKey: idempotencyKey ?? payload.chave_idempotencia ?? generateUuid(),
    });
  },

  getEvidenciaBlob(idEvidencia: number): Promise<Blob> {
    if (isDemoMode) return onibusDemoApi.getEvidenciaBlob(idEvidencia);
    return apiBlob(`/onibus/evidencias/${idEvidencia}`, "image/jpeg");
  },

  listViagens(
    filters: OnibusViagemListFilters = {},
    signal?: AbortSignal,
  ): Promise<OnibusViagemPage> {
    if (isDemoMode) return onibusDemoApi.listViagens(filters);
    return apiRequest<OnibusViagemPage>(
      withQuery("/onibus/viagens", {
        de: filters.de,
        ate: filters.ate,
        id_veiculo: filters.id_veiculo,
        id_rota: filters.id_rota,
        sem_rota: filters.sem_rota ? true : undefined,
        sentido: filters.sentido,
        status: filters.status ?? "TODAS",
        limit: filters.limit,
        offset: filters.offset,
      }),
      { signal },
    );
  },

  openTripGestao(
    payload: OnibusGestaoOpenTripRequest,
    idempotencyKey?: string,
  ): Promise<OnibusViagemSummaryItem> {
    if (isDemoMode) return onibusDemoApi.openTripGestao(payload);
    return apiRequest<OnibusViagemSummaryItem>("/onibus/viagens", {
      method: "POST",
      body: payload,
      idempotencyKey: idempotencyKey ?? payload.chave_idempotencia ?? generateUuid(),
    });
  },

  getViagemDetail(codigoViagem: string): Promise<OnibusViagemDetailResponse> {
    if (isDemoMode) return onibusDemoApi.getViagemDetail(codigoViagem);
    return apiRequest<OnibusViagemDetailResponse>(`/onibus/viagens/${codigoViagem}`);
  },

  getViagemTrajeto(
    codigoViagem: string,
    signal?: AbortSignal,
  ): Promise<OnibusViagemTrajetoResponse> {
    if (isDemoMode) return onibusDemoApi.getViagemTrajeto(codigoViagem);
    return apiRequest<OnibusViagemTrajetoResponse>(`/onibus/viagens/${codigoViagem}/trajeto`, {
      signal,
    });
  },

  syncViagemTrajeto(
    codigoViagem: string,
    signal?: AbortSignal,
  ): Promise<OnibusViagemTrajetoResponse> {
    if (isDemoMode) return onibusDemoApi.syncViagemTrajeto(codigoViagem);
    return apiRequest<OnibusViagemTrajetoResponse>(
      `/onibus/viagens/${codigoViagem}/trajeto/sincronizar`,
      {
        method: "POST",
        signal,
      },
    );
  },

  closeTripGestao(
    codigoViagem: string,
    payload: OnibusGestaoCloseTripRequest,
  ): Promise<OnibusViagemSummaryItem> {
    if (isDemoMode) return onibusDemoApi.closeTripGestao(codigoViagem, payload);
    return apiRequest<OnibusViagemSummaryItem>(`/onibus/viagens/${codigoViagem}/encerrar`, {
      method: "POST",
      body: payload,
    });
  },

  exportViagensCsv(filters: OnibusViagemListFilters = {}): Promise<Blob> {
    if (isDemoMode) return onibusDemoApi.exportViagensCsv(filters);
    return apiBlob(
      withQuery("/onibus/viagens/export.csv", {
        de: filters.de,
        ate: filters.ate,
        id_veiculo: filters.id_veiculo,
        id_rota: filters.id_rota,
        sem_rota: filters.sem_rota ? true : undefined,
        sentido: filters.sentido,
        status: filters.status ?? "TODAS",
      }),
      "text/csv",
    );
  },

  exportPessoasUsoCsv(filters: OnibusPessoaUsoFilters = {}): Promise<Blob> {
    if (isDemoMode) return onibusDemoApi.exportPessoasUsoCsv(filters);
    return apiBlob(
      withQuery("/onibus/pessoas/uso/export.csv", {
        de: filters.de,
        ate: filters.ate,
        id_rota: filters.id_rota,
        sem_rota: filters.sem_rota ? true : undefined,
        sentido: filters.sentido,
        id_pessoa: filters.id_pessoa,
        busca: filters.busca?.trim() || undefined,
      }),
      "text/csv",
    );
  },

  listPessoaEmbarques(
    idPessoa: number,
    filters: {
      de?: string;
      ate?: string;
      id_rota?: number;
      sem_rota?: boolean;
      sentido?: OnibusSentido;
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<OnibusPessoaEmbarquePage> {
    if (isDemoMode) return onibusDemoApi.listPessoaEmbarques(idPessoa, filters);
    return apiRequest<OnibusPessoaEmbarquePage>(
      withQuery(`/onibus/pessoas/${idPessoa}/embarques`, {
        de: filters.de,
        ate: filters.ate,
        id_rota: filters.id_rota,
        sem_rota: filters.sem_rota ? true : undefined,
        sentido: filters.sentido,
        limit: filters.limit,
        offset: filters.offset,
      }),
    );
  },

  getIndicadores(filters: OnibusIndicadoresFilters = {}): Promise<OnibusIndicadoresResponse> {
    if (isDemoMode) return onibusDemoApi.getIndicadores(filters);
    return apiRequest<OnibusIndicadoresResponse>(
      withQuery("/onibus/indicadores", {
        de: filters.de,
        ate: filters.ate,
        id_rota: filters.id_rota,
        sem_rota: filters.sem_rota ? true : undefined,
        sentido: filters.sentido,
        id_pessoa: filters.id_pessoa,
      }),
    );
  },

  listIndicadoresEmbarques(
    filters: OnibusIndicadorEmbarqueFilters = {},
  ): Promise<OnibusIndicadorEmbarquePage> {
    if (isDemoMode) return onibusDemoApi.listIndicadoresEmbarques(filters);
    return apiRequest<OnibusIndicadorEmbarquePage>(
      withQuery("/onibus/indicadores/embarques", {
        de: filters.de,
        ate: filters.ate,
        id_rota: filters.id_rota,
        sem_rota: filters.sem_rota ? true : undefined,
        sentido: filters.sentido,
        id_pessoa: filters.id_pessoa,
        busca: filters.busca?.trim() || undefined,
        limit: filters.limit,
        offset: filters.offset,
      }),
    );
  },

  exportIndicadoresCsv(filters: OnibusIndicadoresFilters = {}): Promise<Blob> {
    if (isDemoMode) return onibusDemoApi.exportIndicadoresCsv(filters);
    return apiBlob(
      withQuery("/onibus/indicadores/export.csv", {
        de: filters.de,
        ate: filters.ate,
        id_rota: filters.id_rota,
        sem_rota: filters.sem_rota ? true : undefined,
        sentido: filters.sentido,
        id_pessoa: filters.id_pessoa,
      }),
      "text/csv",
    );
  },

  listTentativas(
    filters: OnibusTentativaListFilters = {},
    signal?: AbortSignal,
  ): Promise<OnibusPendenciaPage> {
    if (isDemoMode) return onibusDemoApi.listTentativas(filters);
    return apiRequest<OnibusPendenciaPage>(
      withQuery("/onibus/tentativas", {
        de: filters.de,
        ate: filters.ate,
        motivo: filters.motivo,
        situacao: filters.situacao,
        id_veiculo: filters.id_veiculo,
        limit: filters.limit,
        offset: filters.offset,
      }),
      { signal },
    );
  },

  getMetricasReconhecimento(
    filters: OnibusMetricasFilters = {},
    signal?: AbortSignal,
  ): Promise<OnibusMetricasReconhecimentoResponse> {
    if (isDemoMode) return onibusDemoApi.getMetricasReconhecimento(filters);
    return apiRequest<OnibusMetricasReconhecimentoResponse>(
      withQuery("/onibus/metricas/reconhecimento", {
        de: filters.de,
        ate: filters.ate,
        id_veiculo: filters.id_veiculo,
      }),
      { signal },
    );
  },

  listConvitesGestor(ativo?: boolean): Promise<OnibusConviteGestor[]> {
    if (isDemoMode) return onibusDemoApi.listConvitesGestor(ativo);
    return apiRequest<OnibusConviteGestor[]>(withQuery("/onibus/convites-gestor", { ativo }));
  },

  createConviteGestor(payload: OnibusConviteGestorCreate): Promise<OnibusConviteGestorEmitido> {
    if (isDemoMode) return onibusDemoApi.createConviteGestor(payload);
    return apiRequest<OnibusConviteGestorEmitido>("/onibus/convites-gestor", {
      method: "POST",
      body: payload,
    });
  },

  revokeConviteGestor(idConvite: number): Promise<OnibusConviteGestor> {
    if (isDemoMode) return onibusDemoApi.revokeConviteGestor(idConvite);
    return apiRequest<OnibusConviteGestor>(`/onibus/convites-gestor/${idConvite}/revogar`, {
      method: "POST",
    });
  },

  regenerateConviteGestor(idConvite: number): Promise<OnibusConviteGestorEmitido> {
    if (isDemoMode) return onibusDemoApi.regenerateConviteGestor(idConvite);
    return apiRequest<OnibusConviteGestorEmitido>(`/onibus/convites-gestor/${idConvite}/regenerar`, {
      method: "POST",
    });
  },
};

function parseCsvBool(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined) return defaultValue;
  const normalized = raw.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (!normalized) return defaultValue;
  if (["s", "sim", "true", "1", "x", "yes", "y"].includes(normalized)) return true;
  if (["n", "nao", "false", "0", "no"].includes(normalized)) return false;
  return defaultValue;
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function detectDelimiter(sampleLine: string): string {
  const semicolons = (sampleLine.match(/;/g) ?? []).length;
  const tabs = (sampleLine.match(/\t/g) ?? []).length;
  const commas = (sampleLine.match(/,/g) ?? []).length;
  if (tabs >= semicolons && tabs >= commas && tabs > 0) return "\t";
  if (semicolons >= commas && semicolons > 0) return ";";
  return ",";
}

export function parsePeopleCsv(rawText: string): { rows: OnibusPessoaCsvRowInput[]; error?: string } {
  const cleanedText = rawText.replace(/^\uFEFF/, "");
  const rawLines = cleanedText.split(/\r?\n/);
  const nonEmpty = rawLines
    .map((text, idx) => ({ text: text.trim(), lineNumber: idx + 1 }))
    .filter((entry) => entry.text.length > 0);

  if (nonEmpty.length === 0) {
    return { rows: [], error: "Cole ou selecione um arquivo CSV com pelo menos uma linha." };
  }

  const delimiter = detectDelimiter(nonEmpty[0].text);
  const firstCells = splitCsvLine(nonEmpty[0].text, delimiter).map((c) =>
    c.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""),
  );
  const hasHeader =
    firstCells.some((cell) => cell.includes("nome"))
    && firstCells.some((cell) => cell.includes("matric"));

  const dataLines = hasHeader ? nonEmpty.slice(1) : nonEmpty;
  if (dataLines.length === 0) {
    return { rows: [], error: "O arquivo contém apenas o cabeçalho, sem linhas de colaboradores." };
  }
  if (dataLines.length > 500) {
    return { rows: [], error: "Limite de 500 linhas por importação. Divida o arquivo em lotes menores." };
  }

  // Quando há cabeçalho, mapeia índices pelo nome da coluna para tolerar ordem diferente.
  const idxNome = hasHeader ? firstCells.findIndex((c) => c.includes("nome")) : 0;
  const idxMatricula = hasHeader ? firstCells.findIndex((c) => c.includes("matric")) : 1;
  const idxSetor = hasHeader ? firstCells.findIndex((c) => c.includes("setor") || c.includes("loja")) : 2;
  const idxPassageiro = hasHeader ? firstCells.findIndex((c) => c.includes("passageir")) : 3;
  const idxMotorista = hasHeader ? firstCells.findIndex((c) => c.includes("motorist")) : 4;

  const rows: OnibusPessoaCsvRowInput[] = dataLines.map(({ text, lineNumber }) => {
    const cols = splitCsvLine(text, delimiter);
    const pickCol = (idx: number): string => (idx >= 0 && idx < cols.length ? cols[idx] : "");
    const nome = pickCol(idxNome);
    const matricula = pickCol(idxMatricula);
    const setor = pickCol(idxSetor);
    const passageiro = idxPassageiro >= 0 ? cols[idxPassageiro] : undefined;
    const motorista = idxMotorista >= 0 ? cols[idxMotorista] : undefined;
    return {
      linha: lineNumber,
      nome_completo: nome.slice(0, 160),
      matricula: matricula.slice(0, 30),
      setor_trabalho: setor ? setor.slice(0, 100) : null,
      eh_passageiro: parseCsvBool(passageiro, true),
      eh_motorista: parseCsvBool(motorista, false),
    };
  });

  return { rows };
}

export function formatKm(value: string | number): string {
  const num = typeof value === "number" ? value : Number(String(value).replace(",", "."));
  if (Number.isNaN(num)) return String(value);
  return `${num.toLocaleString("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} km`;
}

export function formatApiDateTime(value: string | null | undefined, fallback = "—"): string {
  if (!value) return fallback;
  const date = parseUtcTimestamp(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function formatApiTime(value: string | null | undefined, fallback = "—"): string {
  if (!value) return fallback;
  const date = parseUtcTimestamp(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function formatIsoDateBr(isoDate: string | null | undefined, fallback = "—"): string {
  if (!isoDate) return fallback;
  const [y, m, d] = isoDate.split("-");
  if (!y || !m || !d) return isoDate;
  return `${d}/${m}/${y}`;
}

export function todayIsoBr(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === "year")?.value ?? "2026";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

export function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

export function monthStartIsoBr(isoDate?: string): string {
  const base = isoDate ?? todayIsoBr();
  return `${base.slice(0, 7)}-01`;
}

export function toBrDatetimeLocalInput(utcIso: string): string {
  const date = parseUtcTimestamp(utcIso);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${pick("year")}-${pick("month")}-${pick("day")}T${pick("hour")}:${pick("minute")}:${pick("second")}`;
}

export function brDatetimeLocalToIsoUtc(localValue: string): string {
  // America/Sao_Paulo não usa horário de verão (-03:00 fixo desde 2019).
  // Preserva segundos quando presentes (YYYY-MM-DDTHH:MM:SS) ou completa com :00.
  const trimmed = localValue.trim();
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2}))?/.exec(trimmed);
  if (!match) {
    throw new Error("Informe uma data e horário válidos no formato BRT.");
  }
  const withSeconds = `${match[1]}:${match[2] ?? "00"}-03:00`;
  const parsed = new Date(withSeconds);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error("Data ou horário inválido. Verifique o valor informado.");
  }
  return parsed.toISOString();
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function formatMotivoManual(code: string | null | undefined): string {
  switch (code) {
    case "NAO_RECONHECIDO":
      return "Rosto não reconhecido";
    case "SEM_BIOMETRIA":
      return "Sem biometria cadastrada";
    case "FALHA_TERMINAL":
      return "Falha no terminal";
    case "OUTRO":
      return "Outro motivo";
    default:
      return code || "—";
  }
}

export function formatMotivoRecusa(code: string | null | undefined): string {
  switch (code) {
    case "NAO_RECONHECIDO":
      return "Não reconhecido";
    case "AMBIGUO":
      return "Ambíguo (rostos parecidos)";
    case "LEITURAS_DIVERGENTES":
      return "Leituras divergentes";
    case "SEM_VIAGEM_ABERTA":
      return "Sem viagem aberta";
    case "PESSOA_INATIVA":
      return "Pessoa inativa";
    case "SEM_LOCALIZACAO":
      return "Sem localização";
    default:
      return code || "—";
  }
}

export function formatOrigemEmbarque(origem: string): string {
  if (origem === "FACIAL") return "Facial";
  if (origem === "MANUAL_SUPERVISAO") return "Manual";
  return origem;
}

export function formatEncerradaPor(code: string | null | undefined): string {
  switch (code) {
    case "MOTORISTA":
      return "Motorista";
    case "GESTAO":
      return "Gestão";
    case "SISTEMA":
      return "Fechada automaticamente";
    default:
      return "Em andamento";
  }
}

export function formatModoSaida(code: string | null | undefined): string {
  switch (code) {
    case "FIM_VIAGEM":
      return "Fim da viagem";
    case "NOVO_EMBARQUE":
      return "Novo embarque";
    case "GESTAO":
      return "Gestão";
    default:
      return "A bordo";
  }
}

export function formatTipoEvento(code: string): string {
  const labels: Record<string, string> = {
    VIAGEM_ABERTA: "Viagem aberta no terminal",
    VIAGEM_ABERTA_GESTAO: "Viagem aberta pela gestão",
    VIAGEM_ENCERRADA: "Viagem encerrada pelo motorista",
    VIAGEM_ENCERRADA_GESTAO: "Viagem encerrada pela gestão",
    VIAGEM_ENCERRADA_SISTEMA: "Fechamento automático (90 min)",
    EMBARQUE_FACIAL: "Embarque facial",
    EMBARQUE_MANUAL_PENDENCIA: "Embarque manual (pendência resolvida)",
    EMBARQUE_MANUAL_AVULSO: "Embarque manual avulso",
    PENDENCIA_DESCARTADA: "Pendência descartada",
    TENTATIVA_DESCARTADA: "Pendência descartada",
    VIAGEM_ENCERRADA_OFFLINE: "Viagem encerrada offline",
    EMBARQUE_FECHADO_NOVO_EMBARQUE: "Saída por novo embarque em outra viagem",
    EVIDENCIA_VISUALIZADA: "Foto de evidência visualizada",
    PESSOA_CADASTRADA_GESTOR: "Colaborador cadastrado via link do gestor",
    CONVITE_GESTOR_CRIADO: "Link exclusivo de gestor gerado",
    CONVITE_GESTOR_REVOGADO: "Link exclusivo de gestor encerrado",
    CONVITE_GESTOR_REGENERADO: "Link exclusivo de gestor renovado",
  };
  return labels[code] ?? code;
}
