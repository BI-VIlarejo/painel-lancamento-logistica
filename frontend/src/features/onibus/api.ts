import { apiRequest, isDemoMode } from "../../shared/api/apiClient";
import { onibusDemoApi } from "./demoApi";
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
  OnibusPessoaCsvRowInput,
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

  listPessoas(filters: OnibusPessoaListFilters = {}): Promise<OnibusPessoaPage> {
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

  const rows: OnibusPessoaCsvRowInput[] = dataLines.map(({ text, lineNumber }) => {
    const [nome = "", matricula = "", setor = "", passageiro, motorista] = splitCsvLine(text, delimiter);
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
  const hasTz = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value);
  const date = new Date(hasTz ? value : `${value}Z`);
  if (Number.isNaN(date.getTime())) return fallback;
  return new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
