/**
 * Página de Indicadores Gerenciais e Uso por Colaborador (`/rh/onibus/indicadores`).
 *
 * Exibe cobertura biométrica, alertas de embarques manuais sem biometria, série diária,
 * desempenho por rota/horário, ranking de viagens por colaborador e exportações CSV.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import styles from "./OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { messageFromApiError } from "../../../shared/api/apiError";
import { parseUtcTimestamp } from "../../../shared/dateTime";
import { LoadingState } from "../../../shared/components/LoadingState";
import {
  downloadBlob,
  formatApiDateTime,
  formatApiTime,
  formatIsoDateBr,
  formatKm,
  formatModoSaida,
  formatMotivoManual,
  formatOrigemEmbarque,
  monthStartIsoBr,
  onibusApi,
  shiftIsoDate,
  todayIsoBr,
} from "../api";
import { EvidenciaModal, type EvidenciaPreviewTarget } from "../components/EvidenciaViewer";
import { OnibusKpiGrid, type OnibusKpiItem, type OnibusKpiTone } from "../components/OnibusKpiGrid";
import { PessoasABordoPanel } from "../components/PessoasABordoPanel";
import type {
  OnibusIndicadorEmbarquePage,
  OnibusIndicadoresResponse,
  OnibusPainelResponse,
  OnibusPessoa,
  OnibusPessoaEmbarquePage,
  OnibusPessoaUsoSort,
  OnibusRota,
  OnibusSentido,
} from "../types";

type DrilldownTarget = {
  title: string;
  subtitle: string;
  de: string;
  ate: string;
  id_rota?: number;
  sem_rota?: boolean;
};

const DRILLDOWN_PAGE_SIZE = 50;
const HISTORY_PAGE_SIZE = 50;
const SEM_ROTA_OPTION = "__SEM_ROTA__";

type Props = {
  canExport: boolean;
  onNavigate: (path: string) => void;
};

export function OnibusIndicadoresPage({ canExport, onNavigate }: Props) {
  const today = todayIsoBr();
  const [de, setDe] = useState(() => shiftIsoDate(today, -29));
  const [ate, setAte] = useState(today);
  const [idRota, setIdRota] = useState("");
  const [sentido, setSentido] = useState("");
  const [idPessoa, setIdPessoa] = useState("");

  const [rotas, setRotas] = useState<OnibusRota[]>([]);
  const [passageiros, setPassageiros] = useState<OnibusPessoa[]>([]);

  const [data, setData] = useState<OnibusIndicadoresResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [exportingKind, setExportingKind] = useState<"indicadores" | "uso" | null>(null);

  // Situação ao vivo isolada: falha aqui nunca derruba os indicadores históricos.
  const [livePainel, setLivePainel] = useState<OnibusPainelResponse | null>(null);
  const [liveLoading, setLiveLoading] = useState(true);
  const [liveRefreshing, setLiveRefreshing] = useState(false);
  const [liveError, setLiveError] = useState("");

  // Filtro/ordenação local da tabela "Viagens por colaborador"
  const [colabSearch, setColabSearch] = useState("");
  const [colabSort, setColabSort] = useState<OnibusPessoaUsoSort>("viagens_desc");

  // Modal de histórico individual do colaborador
  const [historyTargetId, setHistoryTargetId] = useState<number | null>(null);
  const [historyOffset, setHistoryOffset] = useState(0);
  const [historyData, setHistoryData] = useState<OnibusPessoaEmbarquePage | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [photoTarget, setPhotoTarget] = useState<EvidenciaPreviewTarget | null>(null);

  // Modal de drill-down nominal por dia ou rota
  const [drilldownTarget, setDrilldownTarget] = useState<DrilldownTarget | null>(null);
  const [drilldownSearchInput, setDrilldownSearchInput] = useState("");
  const [drilldownSearchQuery, setDrilldownSearchQuery] = useState("");
  const [drilldownOffset, setDrilldownOffset] = useState(0);
  const [drilldownData, setDrilldownData] = useState<OnibusIndicadorEmbarquePage | null>(null);
  const [drilldownLoading, setDrilldownLoading] = useState(false);
  const [drilldownError, setDrilldownError] = useState("");

  useEffect(() => {
    let cancelled = false;
    const loadFilterOptions = async () => {
      try {
        const [routeList, firstPage] = await Promise.all([
          onibusApi.listRotas(),
          onibusApi.listPessoas({ papel: "PASSAGEIRO", limit: 100, offset: 0 }),
        ]);
        if (cancelled) return;
        setRotas(routeList);
        const allPassengers = [...firstPage.items];
        const maxToLoad = Math.min(firstPage.total, 500);
        for (let nextOffset = allPassengers.length; nextOffset < maxToLoad; nextOffset += 100) {
          const nextPage = await onibusApi.listPessoas({
            papel: "PASSAGEIRO",
            limit: 100,
            offset: nextOffset,
          });
          if (cancelled || nextPage.items.length === 0) break;
          allPassengers.push(...nextPage.items);
        }
        if (!cancelled) {
          setPassageiros(allPassengers);
        }
      } catch {
        // Filtros auxiliares opcionais.
      }
    };
    void loadFilterOptions();
    return () => {
      cancelled = true;
    };
  }, []);

  const selectedRouteId = idRota && idRota !== SEM_ROTA_OPTION ? Number(idRota) : undefined;
  const selectedSemRota = idRota === SEM_ROTA_OPTION ? true : undefined;

  const indicadoresSeqRef = useRef(0);

  const loadIndicadores = useCallback(async () => {
    const seq = ++indicadoresSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const res = await onibusApi.getIndicadores({
        de: de || undefined,
        ate: ate || undefined,
        id_rota: selectedRouteId,
        sem_rota: selectedSemRota,
        sentido: (sentido || undefined) as OnibusSentido | undefined,
        id_pessoa: idPessoa ? Number(idPessoa) : undefined,
      });
      if (seq !== indicadoresSeqRef.current) return;
      setData(res);
    } catch (err: unknown) {
      if (seq !== indicadoresSeqRef.current) return;
      setError(messageFromApiError(err));
    } finally {
      if (seq === indicadoresSeqRef.current) {
        setLoading(false);
      }
    }
  }, [de, ate, selectedRouteId, selectedSemRota, sentido, idPessoa]);

  useEffect(() => {
    void loadIndicadores();
  }, [loadIndicadores]);

  const loadLivePainel = useCallback(async (isInitial = false) => {
    if (isInitial) {
      setLiveLoading(true);
    } else {
      setLiveRefreshing(true);
    }
    setLiveError("");
    try {
      const painel = await onibusApi.getPainel();
      setLivePainel(painel);
    } catch (err: unknown) {
      setLiveError(messageFromApiError(err));
    } finally {
      setLiveLoading(false);
      setLiveRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadLivePainel(true);
  }, [loadLivePainel]);

  // Debounce da busca dentro do modal de drill-down nominal
  useEffect(() => {
    const timerId = window.setTimeout(() => {
      setDrilldownSearchQuery(drilldownSearchInput.trim());
      setDrilldownOffset(0);
    }, 250);
    return () => window.clearTimeout(timerId);
  }, [drilldownSearchInput]);

  useEffect(() => {
    if (!drilldownTarget) {
      setDrilldownData(null);
      setDrilldownError("");
      setDrilldownLoading(false);
      return;
    }
    let cancelled = false;
    setDrilldownLoading(true);
    setDrilldownError("");
    void onibusApi
      .listIndicadoresEmbarques({
        de: drilldownTarget.de,
        ate: drilldownTarget.ate,
        id_rota: drilldownTarget.id_rota,
        sem_rota: drilldownTarget.sem_rota,
        sentido: (sentido || undefined) as OnibusSentido | undefined,
        id_pessoa: idPessoa ? Number(idPessoa) : undefined,
        busca: drilldownSearchQuery || undefined,
        limit: DRILLDOWN_PAGE_SIZE,
        offset: drilldownOffset,
      })
      .then((page) => {
        if (!cancelled) setDrilldownData(page);
      })
      .catch((err: unknown) => {
        if (!cancelled) setDrilldownError(messageFromApiError(err));
      })
      .finally(() => {
        if (!cancelled) setDrilldownLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [drilldownTarget, sentido, idPessoa, drilldownSearchQuery, drilldownOffset]);

  const openDrilldown = (target: DrilldownTarget) => {
    setDrilldownSearchInput("");
    setDrilldownSearchQuery("");
    setDrilldownOffset(0);
    setDrilldownTarget(target);
  };

  useEffect(() => {
    if (!drilldownTarget && historyTargetId === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || photoTarget) return;
      if (drilldownTarget) setDrilldownTarget(null);
      else if (historyTargetId !== null) setHistoryTargetId(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drilldownTarget, historyTargetId, photoTarget]);

  useEffect(() => {
    setHistoryOffset(0);
  }, [historyTargetId, de, ate, selectedRouteId, selectedSemRota, sentido]);

  useEffect(() => {
    if (historyTargetId === null) {
      setHistoryData(null);
      setHistoryError("");
      setHistoryLoading(false);
      return;
    }
    let cancelled = false;
    setHistoryLoading(true);
    setHistoryError("");
    void onibusApi
      .listPessoaEmbarques(historyTargetId, {
        de: de || undefined,
        ate: ate || undefined,
        id_rota: selectedRouteId,
        sem_rota: selectedSemRota,
        sentido: (sentido || undefined) as OnibusSentido | undefined,
        limit: HISTORY_PAGE_SIZE,
        offset: historyOffset,
      })
      .then((page) => {
        if (!cancelled) setHistoryData(page);
      })
      .catch((err: unknown) => {
        if (!cancelled) setHistoryError(messageFromApiError(err));
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [historyTargetId, de, ate, selectedRouteId, selectedSemRota, sentido, historyOffset]);

  const applyRange = (nextDe: string, nextAte: string) => {
    setDe(nextDe);
    setAte(nextAte);
  };

  const handleExportIndicadores = async () => {
    setExportingKind("indicadores");
    setError("");
    try {
      const blob = await onibusApi.exportIndicadoresCsv({
        de: de || undefined,
        ate: ate || undefined,
        id_rota: selectedRouteId,
        sem_rota: selectedSemRota,
        sentido: (sentido || undefined) as OnibusSentido | undefined,
        id_pessoa: idPessoa ? Number(idPessoa) : undefined,
      });
      downloadBlob(blob, `onibus-indicadores-${de}-a-${ate}.csv`);
      setNotice("CSV de indicadores exportado com sucesso (ação registrada na auditoria).");
    } catch (err: unknown) {
      setError(messageFromApiError(err));
    } finally {
      setExportingKind(null);
    }
  };

  const handleExportUso = async () => {
    setExportingKind("uso");
    setError("");
    try {
      const blob = await onibusApi.exportPessoasUsoCsv({
        de: de || undefined,
        ate: ate || undefined,
        id_rota: selectedRouteId,
        sem_rota: selectedSemRota,
        sentido: (sentido || undefined) as OnibusSentido | undefined,
        id_pessoa: idPessoa ? Number(idPessoa) : undefined,
        busca: colabSearch.trim() || undefined,
      });
      downloadBlob(blob, `onibus-uso-por-colaborador-${de}-a-${ate}.csv`);
      setNotice("CSV de uso por colaborador exportado com sucesso (ação registrada na auditoria).");
    } catch (err: unknown) {
      setError(messageFromApiError(err));
    } finally {
      setExportingKind(null);
    }
  };

  const maxDayPeople = useMemo(
    () => Math.max(1, ...(data?.por_dia.map((d) => d.colaboradores_distintos) ?? [1])),
    [data],
  );
  const maxRouteKm = useMemo(
    () => Math.max(1, ...(data?.por_rota.map((r) => Number(r.km_total) || 0) ?? [1])),
    [data],
  );

  const visibleColaboradores = useMemo(() => {
    const base = data?.por_colaborador ?? [];
    const term = colabSearch.trim().toLowerCase();
    const filtered = term
      ? base.filter(
          (c) =>
            c.nome_completo.toLowerCase().includes(term)
            || c.matricula.toLowerCase().includes(term)
            || (c.setor_trabalho ?? "").toLowerCase().includes(term),
        )
      : base;
    const sorted = [...filtered];
    sorted.sort((a, b) => {
      if (colabSort === "viagens_asc") {
        return a.total_embarques - b.total_embarques || a.nome_completo.localeCompare(b.nome_completo, "pt-BR");
      }
      if (colabSort === "nome_asc") {
        return a.nome_completo.localeCompare(b.nome_completo, "pt-BR");
      }
      if (colabSort === "ultima_desc") {
        const tbRaw = b.ultima_viagem_em ? parseUtcTimestamp(b.ultima_viagem_em).getTime() : Number.NEGATIVE_INFINITY;
        const taRaw = a.ultima_viagem_em ? parseUtcTimestamp(a.ultima_viagem_em).getTime() : Number.NEGATIVE_INFINITY;
        const tb = Number.isNaN(tbRaw) ? Number.NEGATIVE_INFINITY : tbRaw;
        const ta = Number.isNaN(taRaw) ? Number.NEGATIVE_INFINITY : taRaw;
        return tb - ta || a.nome_completo.localeCompare(b.nome_completo, "pt-BR");
      }
      return b.total_embarques - a.total_embarques || a.nome_completo.localeCompare(b.nome_completo, "pt-BR");
    });
    return sorted;
  }, [data, colabSearch, colabSort]);

  const kpiItems = useMemo<OnibusKpiItem[]>(() => {
    if (!data) return [];
    const totalEmbarques = data.embarques.total;
    const facialTone: OnibusKpiTone =
      totalEmbarques === 0
        ? "neutral"
        : data.embarques.taxa_facial_percentual >= 85
          ? "ok"
          : data.embarques.taxa_facial_percentual >= 65
            ? "warn"
            : "danger";

    const coverageTone: OnibusKpiTone =
      data.cadastrados.total_ativos === 0
        ? "neutral"
        : data.cadastrados.cobertura_percentual >= 90
          ? "ok"
          : data.cadastrados.cobertura_percentual >= 70
            ? "warn"
            : "danger";

    const adesaoPct =
      data.cadastrados.total_ativos > 0
        ? Math.round((data.embarques.colaboradores_distintos_periodo / data.cadastrados.total_ativos) * 1000) / 10
        : 0;

    const tripsTone: OnibusKpiTone =
      data.viagens.abertas_no_periodo > 0
        ? "info"
        : data.viagens.fechadas_automaticamente > 0
          ? "warn"
          : data.viagens.total_feitas > 0
            ? "ok"
            : "neutral";

    const tripsBadge =
      data.viagens.abertas_no_periodo > 0
        ? `${data.viagens.abertas_no_periodo} em andamento`
        : data.viagens.fechadas_automaticamente > 0
          ? `${data.viagens.fechadas_automaticamente} auto (90 min)`
          : data.viagens.total_feitas > 0
            ? "Encerradas no app"
            : "Sem viagens";

    const kmNum = Number(data.km_total) || 0;
    const avgKmPerTrip = data.viagens.total_feitas > 0 ? kmNum / data.viagens.total_feitas : 0;
    const plannedRoutesCount = data.por_rota.filter((r) => r.id_rota !== null).length;
    const hasFreeTrips = data.por_rota.some((r) => r.id_rota === null);
    const routesBadge =
      plannedRoutesCount === 0
        ? hasFreeTrips
          ? "Trajeto livre (Cobli)"
          : "Sem rotas"
        : `${plannedRoutesCount} ${plannedRoutesCount === 1 ? "rota" : "rotas"}${hasFreeTrips ? " + livre" : ""}`;

    return [
      {
        id: "embarques",
        label: "Total de embarques",
        value: totalEmbarques.toLocaleString("pt-BR"),
        badge: totalEmbarques > 0 ? `${data.embarques.taxa_facial_percentual}% facial` : "Sem registros",
        tone: facialTone,
        progressPct: totalEmbarques > 0 ? data.embarques.taxa_facial_percentual : 0,
        hint: `${data.embarques.faciais} faciais · ${data.embarques.manuais} manuais no período`,
      },
      {
        id: "cobertura",
        label: "Cobertura biométrica",
        value: `${data.cadastrados.cobertura_percentual}%`,
        badge: `${data.cadastrados.com_biometria}/${data.cadastrados.total_ativos} ativos`,
        tone: coverageTone,
        progressPct: data.cadastrados.cobertura_percentual,
        hint: `${data.cadastrados.sem_biometria_pendente} pendentes · ${data.cadastrados.sem_biometria_recusada} recusas LGPD`,
      },
      {
        id: "colaboradores-dia",
        label: "Colaboradores / dia",
        value: data.embarques.media_colaboradores_por_dia.toLocaleString("pt-BR", { maximumFractionDigits: 1 }),
        badge: data.cadastrados.total_ativos > 0 ? `${adesaoPct.toLocaleString("pt-BR")}% da base` : undefined,
        tone: data.embarques.colaboradores_distintos_periodo > 0 ? "info" : "neutral",
        hint: `${data.embarques.colaboradores_distintos_periodo} distintos no período · média ${data.embarques.media_viagens_por_colaborador.toLocaleString("pt-BR", { maximumFractionDigits: 1 })} viagens/pessoa`,
      },
      {
        id: "viagens",
        label: "Viagens realizadas",
        value: data.viagens.total_feitas.toLocaleString("pt-BR"),
        badge: tripsBadge,
        tone: tripsTone,
        hint: `${data.viagens.encerradas_motorista} motorista · ${data.viagens.encerradas_gestao} gestão · ${data.viagens.fechadas_automaticamente} auto`,
      },
      {
        id: "ocupacao",
        label: "Ocupação média / viagem",
        value: data.embarques.ocupacao_media_por_viagem.toLocaleString("pt-BR", { maximumFractionDigits: 1 }),
        badge: routesBadge,
        tone: data.embarques.ocupacao_media_por_viagem > 0 ? "info" : "neutral",
        hint: `${data.por_dia.length} ${data.por_dia.length === 1 ? "dia" : "dias"} com movimentação registrada`,
      },
      {
        id: "km-total",
        label: "KM total rodado",
        value: formatKm(data.km_total),
        badge: data.viagens.total_feitas > 0 ? `~${formatKm(avgKmPerTrip)} / viagem` : "Sem viagens",
        tone: "neutral",
        hint: "Distância real Cobli e rotas nas viagens encerradas do período",
      },
    ];
  }, [data]);

  return (
    <div className={cx(styles, commonStyles, "onibus-page")}>
      <div className={cx(styles, commonStyles, "page-header")}>
        <div>
          <h1 className={cx(styles, commonStyles, "page-title")}>Indicadores do Controle do Ônibus</h1>
          <p className={cx(styles, commonStyles, "page-subtitle")}>
            Acompanhamento de cobertura biométrica, viagens realizadas, uso por colaborador e KM total rodado.
          </p>
        </div>
        <div className={cx(styles, commonStyles, "header-actions")}>
          {canExport && (
            <>
              <button
                className={cx(styles, commonStyles, "button button-secondary")}
                type="button"
                disabled={exportingKind !== null}
                onClick={() => void handleExportUso()}
              >
                {exportingKind === "uso" ? "Exportando..." : "CSV por colaborador"}
              </button>
              <button
                className={cx(styles, commonStyles, "button button-primary")}
                type="button"
                disabled={exportingKind !== null}
                onClick={() => void handleExportIndicadores()}
              >
                {exportingKind === "indicadores" ? "Exportando..." : "Exportar indicadores (CSV)"}
              </button>
            </>
          )}
        </div>
      </div>

      {notice && (
        <div className={cx(styles, commonStyles, "alert alert-success")} role="status">
          {notice}
        </div>
      )}
      {error && (
        <div className={cx(styles, commonStyles, "alert alert-error")} role="alert">
          {error}
        </div>
      )}

      <section className={cx(styles, commonStyles, "panel")}>
        <div className={cx(styles, commonStyles, "filter-bar")}>
          <div className={cx(styles, commonStyles, "quick-range-row")}>
            <button className={cx(styles, commonStyles, "preset-chip")} type="button" onClick={() => applyRange(today, today)}>
              Hoje
            </button>
            <button
              className={cx(styles, commonStyles, "preset-chip")}
              type="button"
              onClick={() => {
                const yesterday = shiftIsoDate(today, -1);
                applyRange(yesterday, yesterday);
              }}
            >
              Ontem
            </button>
            <button
              className={cx(styles, commonStyles, "preset-chip")}
              type="button"
              onClick={() => applyRange(shiftIsoDate(today, -6), today)}
            >
              7 dias
            </button>
            <button
              className={cx(styles, commonStyles, "preset-chip")}
              type="button"
              onClick={() => applyRange(shiftIsoDate(today, -29), today)}
            >
              30 dias
            </button>
            <button
              className={cx(styles, commonStyles, "preset-chip")}
              type="button"
              onClick={() => applyRange(monthStartIsoBr(today), today)}
            >
              Este mês
            </button>
          </div>
          {data && (
            <span className={cx(styles, commonStyles, "subtext")}>
              Período: {formatIsoDateBr(data.periodo_de)} a {formatIsoDateBr(data.periodo_ate)}
            </span>
          )}
        </div>

        <div className={cx(styles, commonStyles, "filter-bar")}>
          <div className={cx(styles, commonStyles, "filter-group")}>
            <label className={cx(styles, commonStyles, "date-field")}>
              <span>De</span>
              <input type="date" value={de} onChange={(e) => setDe(e.target.value)} />
            </label>
            <label className={cx(styles, commonStyles, "date-field")}>
              <span>Até</span>
              <input type="date" value={ate} onChange={(e) => setAte(e.target.value)} />
            </label>
            <label className={cx(styles, commonStyles, "select-field")}>
              <span>Rota / Horário</span>
              <select value={idRota} onChange={(e) => setIdRota(e.target.value)}>
                <option value="">Todas</option>
                <option value={SEM_ROTA_OPTION}>Trajeto livre (sem rota)</option>
                {rotas.map((r) => (
                  <option key={r.id_rota} value={r.id_rota}>
                    {r.horario_previsto ? `${r.horario_previsto} · ` : ""}
                    {r.nome}
                  </option>
                ))}
              </select>
            </label>
            <label className={cx(styles, commonStyles, "select-field")}>
              <span>Sentido</span>
              <select value={sentido} onChange={(e) => setSentido(e.target.value)}>
                <option value="">Todos</option>
                <option value="ENTRADA">Entrada</option>
                <option value="SAIDA">Saída</option>
              </select>
            </label>
            <label className={cx(styles, commonStyles, "select-field")}>
              <span>Colaborador</span>
              <select value={idPessoa} onChange={(e) => setIdPessoa(e.target.value)}>
                <option value="">Todos</option>
                {passageiros.map((p) => (
                  <option key={p.id_pessoa} value={p.id_pessoa}>
                    {p.nome_completo} ({p.matricula})
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      </section>

      {loading && !data ? (
        <LoadingState label="Calculando indicadores do Controle do Ônibus..." />
      ) : data ? (
        <>
          <OnibusKpiGrid items={kpiItems} ariaLabel="Indicadores principais do Controle do Ônibus" />

          <PessoasABordoPanel
            trips={livePainel?.viagens_abertas ?? []}
            atualizadoEm={livePainel?.atualizado_em}
            onNavigate={onNavigate}
            title="No ônibus neste momento"
            subtitle="Passageiros embarcados agora nas viagens em andamento (independente do filtro de período acima)."
            compactEmpty
            loading={liveLoading}
            error={liveError}
            refreshing={liveRefreshing}
            onRefresh={() => void loadLivePainel(false)}
            showGoToAgoraLink
          />

          {/* Cobertura biométrica + Lista de quem ainda está sem biometria */}
          <div className={cx(styles, commonStyles, "analytics-two-col")}>
            <section className={cx(styles, commonStyles, "panel")}>
              <div className={cx(styles, commonStyles, "panel-toolbar")}>
                <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
                  <h2>Cobertura biométrica ({data.cadastrados.cobertura_percentual}%)</h2>
                  <p>Passageiros ativos com rosto cadastrado vs. pendentes e recusas LGPD.</p>
                </div>
                <button
                  className={cx(styles, commonStyles, "table-action")}
                  type="button"
                  onClick={() => onNavigate("/rh/onibus/pessoas")}
                >
                  Gerenciar biometria →
                </button>
              </div>
              <div className={cx(styles, commonStyles, "coverage-header")}>
                <div className={cx(styles, commonStyles, "bar-track")}>
                  <div
                    className={cx(styles, commonStyles, "bar-fill bar-fill-green")}
                    style={{ width: `${Math.min(100, Math.max(0, data.cadastrados.cobertura_percentual))}%` }}
                  />
                </div>
                <div className={cx(styles, commonStyles, "coverage-stats")}>
                  <span><strong>{data.cadastrados.com_biometria}</strong> com biometria</span>
                  <span><strong>{data.cadastrados.sem_biometria_pendente}</strong> pendentes</span>
                  <span><strong>{data.cadastrados.sem_biometria_recusada}</strong> recusas LGPD</span>
                </div>
              </div>
              {data.cadastrados.sem_biometria_lista.length === 0 ? (
                <div className={cx(styles, commonStyles, "empty-state")}>
                  <h3>100% dos passageiros ativos com biometria cadastrada</h3>
                  <p>Nenhum colaborador ativo pendente de cadastro facial.</p>
                </div>
              ) : (
                <div className={cx(styles, commonStyles, "table-wrap table-wrap-scroll-sm data-table-scroll-cards")}>
                  <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                    <thead>
                      <tr>
                        <th>Colaborador sem biometria</th>
                        <th>Situação</th>
                        <th style={{ textAlign: "right" }}>Manuais no período</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.cadastrados.sem_biometria_lista.map((p) => (
                        <tr key={p.id_pessoa}>
                          <td data-label="Colaborador">
                            <strong>{p.nome_completo}</strong>
                            <span className={cx(styles, commonStyles, "subtext")}>
                              <span className={cx(styles, commonStyles, "mono")}>{p.matricula}</span>
                              {p.setor_trabalho ? ` · ${p.setor_trabalho}` : ""}
                            </span>
                          </td>
                          <td data-label="Situação">
                            <span
                              className={cx(
                                styles,
                                commonStyles,
                                `tag ${p.biometria_situacao === "RECUSADA" ? "tag-inactive" : "tag-warning"}`,
                              )}
                            >
                              {p.biometria_situacao}
                            </span>
                          </td>
                          <td data-label="Manuais no período" className={cx(styles, commonStyles, "table-cell-right")}>
                            <strong>{p.embarques_manuais_periodo}</strong>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Registrados manualmente sem biometria no período (Seção 12.3) */}
            <section className={cx(styles, commonStyles, "panel")}>
              <div className={cx(styles, commonStyles, "panel-toolbar")}>
                <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
                  <h2>Manuais sem biometria ({data.manuais_sem_biometria.length})</h2>
                  <p>Colaboradores que precisaram de registro manual no período e ainda estão sem cadastro facial.</p>
                </div>
              </div>
              {data.manuais_sem_biometria.length === 0 ? (
                <div className={cx(styles, commonStyles, "empty-state")}>
                  <h3>Nenhum embarque manual de pessoa sem biometria</h3>
                  <p>Nenhuma pessoa sem biometria foi lançada manualmente no período selecionado.</p>
                </div>
              ) : (
                <div className={cx(styles, commonStyles, "table-wrap table-wrap-scroll-md data-table-scroll-cards")}>
                  <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                    <thead>
                      <tr>
                        <th>Colaborador</th>
                        <th>Biometria</th>
                        <th style={{ textAlign: "right" }}>Embarques manuais</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.manuais_sem_biometria.map((p) => (
                        <tr key={p.id_pessoa}>
                          <td data-label="Colaborador">
                            <strong>{p.nome_completo}</strong>
                            <span className={cx(styles, commonStyles, "subtext")}>
                              <span className={cx(styles, commonStyles, "mono")}>{p.matricula}</span>
                              {p.setor_trabalho ? ` · ${p.setor_trabalho}` : ""}
                            </span>
                          </td>
                          <td data-label="Biometria">
                            <span
                              className={cx(
                                styles,
                                commonStyles,
                                `tag ${p.biometria_situacao === "RECUSADA" ? "tag-inactive" : "tag-warning"}`,
                              )}
                            >
                              {p.biometria_situacao}
                            </span>
                          </td>
                          <td data-label="Embarques manuais" className={cx(styles, commonStyles, "table-cell-right")}>
                            <strong>{p.embarques_manuais_periodo}</strong>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>

          {/* Por dia */}
          <section className={cx(styles, commonStyles, "panel")}>
            <div className={cx(styles, commonStyles, "panel-toolbar")}>
              <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
                <h2>Evolução por dia</h2>
                <p>Viagens concluídas, colaboradores distintos no dia, embarques por origem e KM rodado. Clique em "Ver pessoas" para listar quem embarcou naquele dia.</p>
              </div>
            </div>
            {data.por_dia.length === 0 ? (
              <div className={cx(styles, commonStyles, "empty-state")}>
                <h3>Sem movimentação no período selecionado</h3>
                <p>Amplie o intervalo de datas ou limpe os filtros de rota/colaborador.</p>
              </div>
            ) : (
              <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
                <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                  <thead>
                    <tr>
                      <th>Data</th>
                      <th>Viagens feitas</th>
                      <th>Colaboradores distintos no dia</th>
                      <th>Embarques (facial / manual)</th>
                      <th style={{ textAlign: "right" }}>KM no dia</th>
                      <th style={{ textAlign: "right" }}>Pessoas</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.por_dia.map((row) => {
                      const widthPct = Math.round((row.colaboradores_distintos / maxDayPeople) * 100);
                      return (
                        <tr key={row.data}>
                          <td data-label="Data"><strong>{formatIsoDateBr(row.data)}</strong></td>
                          <td data-label="Viagens feitas">
                            <div className={cx(styles, commonStyles, "tag-row")}>
                              <strong>{row.viagens_feitas}</strong>
                              {row.fechadas_automaticamente > 0 && (
                                <span className={cx(styles, commonStyles, "tag tag-warning")}>
                                  {row.fechadas_automaticamente} auto
                                </span>
                              )}
                            </div>
                          </td>
                          <td data-label="Colab. distintos">
                            <div className={cx(styles, commonStyles, "mini-bar-cell")}>
                              <strong>{row.colaboradores_distintos}</strong>
                              <div className={cx(styles, commonStyles, "bar-track")}>
                                <div className={cx(styles, commonStyles, "bar-fill bar-fill-blue")} style={{ width: `${widthPct}%` }} />
                              </div>
                            </div>
                          </td>
                          <td data-label="Embarques">
                            <strong>{row.embarques}</strong>
                            <span className={cx(styles, commonStyles, "subtext")}>
                              {row.embarques_faciais} facial · {row.embarques_manuais} manual
                            </span>
                          </td>
                          <td data-label="KM no dia" className={cx(styles, commonStyles, "table-cell-right")}>
                            <strong>{formatKm(row.km_total)}</strong>
                          </td>
                          <td data-card-actions="true" className={cx(styles, commonStyles, "table-cell-right")}>
                            <button
                              type="button"
                              className={cx(styles, commonStyles, "table-action")}
                              disabled={row.embarques === 0}
                              onClick={() =>
                                openDrilldown({
                                  title: `Pessoas no ônibus em ${formatIsoDateBr(row.data)}`,
                                  subtitle: `${row.colaboradores_distintos} colaborador(es) distintos · ${row.embarques} embarque(s) no dia`,
                                  de: row.data,
                                  ate: row.data,
                                  id_rota: selectedRouteId,
                                  sem_rota: selectedSemRota,
                                })
                              }
                            >
                              Ver pessoas →
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Por rota / horário */}
          <section className={cx(styles, commonStyles, "panel")}>
            <div className={cx(styles, commonStyles, "panel-toolbar")}>
              <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
                <h2>Desempenho por rota e horário</h2>
                <p>Ocupação média por viagem, pessoas atendidas e KM total (Cobli ou planejado). Clique em "Ver pessoas" para listar quem embarcou.</p>
              </div>
            </div>
            {data.por_rota.length === 0 ? (
              <div className={cx(styles, commonStyles, "empty-state")}>
                <h3>Nenhuma viagem registrada por rota neste período</h3>
              </div>
            ) : (
              <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
                <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                  <thead>
                    <tr>
                      <th>Rota / Horário</th>
                      <th>Viagens</th>
                      <th>Embarques</th>
                      <th>Distintos</th>
                      <th>Ocupação média</th>
                      <th>KM total</th>
                      <th style={{ textAlign: "right" }}>Pessoas</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.por_rota.map((row) => {
                      const kmPct = Math.round(((Number(row.km_total) || 0) / maxRouteKm) * 100);
                      return (
                        <tr key={`${row.id_rota ?? "sem-rota"}-${row.nome_rota}`}>
                          <td data-label="Rota / Horário">
                            <strong>{row.id_rota === null ? "Trajeto livre (Cobli)" : row.nome_rota}</strong>
                            <span className={cx(styles, commonStyles, "subtext")}>
                              {row.id_rota === null
                                ? "Trajeto sob demanda"
                                : row.horario_previsto
                                  ? `Horário ${row.horario_previsto}`
                                  : "Sem horário"}
                              {row.sentido_padrao ? ` · ${row.sentido_padrao === "ENTRADA" ? "Entrada" : "Saída"}` : ""}
                            </span>
                          </td>
                          <td data-label="Viagens"><strong>{row.viagens_feitas}</strong></td>
                          <td data-label="Embarques"><span>{row.embarques}</span></td>
                          <td data-label="Distintos"><span>{row.colaboradores_distintos}</span></td>
                          <td data-label="Ocupação média">
                            <strong>{row.ocupacao_media.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}</strong>
                            <span className={cx(styles, commonStyles, "subtext")}>pessoas/viagem</span>
                          </td>
                          <td data-label="KM total">
                            <div className={cx(styles, commonStyles, "mini-bar-cell")}>
                              <strong>{formatKm(row.km_total)}</strong>
                              <div className={cx(styles, commonStyles, "bar-track")}>
                                <div className={cx(styles, commonStyles, "bar-fill")} style={{ width: `${kmPct}%` }} />
                              </div>
                            </div>
                          </td>
                          <td data-card-actions="true" className={cx(styles, commonStyles, "table-cell-right")}>
                            <button
                              type="button"
                              className={cx(styles, commonStyles, "table-action")}
                              disabled={row.embarques === 0}
                              onClick={() =>
                                openDrilldown({
                                  title:
                                    row.id_rota === null
                                      ? "Pessoas em viagens de trajeto livre (Cobli)"
                                      : `Pessoas na rota ${row.nome_rota}`,
                                  subtitle: `${formatIsoDateBr(data.periodo_de)} a ${formatIsoDateBr(data.periodo_ate)}${row.horario_previsto ? ` · Horário ${row.horario_previsto}` : ""}`,
                                  de: data.periodo_de,
                                  ate: data.periodo_ate,
                                  id_rota: row.id_rota ?? undefined,
                                  sem_rota: row.id_rota === null,
                                })
                              }
                            >
                              Ver pessoas →
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Viagens por colaborador */}
          <section className={cx(styles, commonStyles, "panel")}>
            <div className={cx(styles, commonStyles, "panel-toolbar")}>
              <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
                <h2>Viagens por colaborador ({visibleColaboradores.length})</h2>
                <p>
                  Média no período:{" "}
                  <strong>
                    {data.embarques.media_viagens_por_colaborador.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}
                  </strong>{" "}
                  viagem(ns) por colaborador. Clique em "Ver histórico" para consultar os embarques individuais.
                </p>
              </div>
            </div>
            <div className={cx(styles, commonStyles, "filter-bar")}>
              <div className={cx(styles, commonStyles, "filter-group")}>
                <div className={cx(styles, commonStyles, "search-box")}>
                  <input
                    type="search"
                    placeholder="Filtrar por nome, matrícula ou setor..."
                    value={colabSearch}
                    onChange={(e) => setColabSearch(e.target.value)}
                  />
                </div>
                <label className={cx(styles, commonStyles, "select-field")}>
                  <span>Ordenar por</span>
                  <select
                    value={colabSort}
                    onChange={(e) => setColabSort(e.target.value as OnibusPessoaUsoSort)}
                  >
                    <option value="viagens_desc">Mais viagens</option>
                    <option value="viagens_asc">Menos viagens</option>
                    <option value="nome_asc">Nome (A–Z)</option>
                    <option value="ultima_desc">Última viagem mais recente</option>
                  </select>
                </label>
              </div>
            </div>

            {visibleColaboradores.length === 0 ? (
              <div className={cx(styles, commonStyles, "empty-state")}>
                <h3>Nenhum colaborador encontrado neste filtro</h3>
              </div>
            ) : (
              <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
                <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                  <thead>
                    <tr>
                      <th>Colaborador</th>
                      <th>Setor</th>
                      <th>Biometria</th>
                      <th>Viagens</th>
                      <th>Última viagem</th>
                      <th style={{ textAlign: "right" }}>Histórico</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleColaboradores.map((c) => (
                      <tr key={c.id_pessoa}>
                        <td data-label="Colaborador">
                          <strong>{c.nome_completo}</strong>
                          <span className={cx(styles, commonStyles, "subtext mono")}>{c.matricula}</span>
                        </td>
                        <td data-label="Setor"><span>{c.setor_trabalho ?? "—"}</span></td>
                        <td data-label="Biometria">
                          <span
                            className={cx(
                              styles,
                              commonStyles,
                              `tag ${c.biometria_situacao === "CADASTRADA" ? "tag-active" : c.biometria_situacao === "PENDENTE" ? "tag-warning" : "tag-inactive"}`,
                            )}
                          >
                            {c.biometria_situacao}
                          </span>
                        </td>
                        <td data-label="Viagens">
                          <strong>{c.total_embarques}</strong>
                          <span className={cx(styles, commonStyles, "subtext")}>
                            {c.embarques_faciais} facial · {c.embarques_manuais} manual
                          </span>
                        </td>
                        <td data-label="Última viagem"><span>{formatApiDateTime(c.ultima_viagem_em)}</span></td>
                        <td data-card-actions="true" className={cx(styles, commonStyles, "table-cell-right")}>
                          <button
                            className={cx(styles, commonStyles, "table-action")}
                            type="button"
                            onClick={() => setHistoryTargetId(c.id_pessoa)}
                          >
                            Ver histórico →
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      ) : null}

      {/* Modal Drill-down Nominal por Dia ou Rota */}
      {drilldownTarget && (
        <div
          className={cx(styles, commonStyles, "modal-backdrop")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="drilldown-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDrilldownTarget(null);
          }}
        >
          <div className={cx(styles, commonStyles, "modal-card modal-card-wide")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>Detalhamento nominal</p>
                <h2 id="drilldown-modal-title">{drilldownTarget.title}</h2>
                <span className={cx(styles, commonStyles, "subtext")}>
                  {drilldownData
                    ? `${drilldownData.colaboradores_distintos} colaborador(es) distintos · ${drilldownData.total} embarque(s)`
                    : drilldownTarget.subtitle}
                </span>
              </div>
              <button
                className={cx(styles, commonStyles, "modal-close")}
                type="button"
                aria-label="Fechar"
                onClick={() => setDrilldownTarget(null)}
              >
                ×
              </button>
            </div>
            <div className={cx(styles, commonStyles, "modal-body")}>
              <div className={cx(styles, commonStyles, "filter-bar")}>
                <div className={cx(styles, commonStyles, "filter-group")}>
                  <div className={cx(styles, commonStyles, "search-box")}>
                    <input
                      type="search"
                      placeholder="Buscar por nome, matrícula ou setor..."
                      value={drilldownSearchInput}
                      onChange={(e) => setDrilldownSearchInput(e.target.value)}
                    />
                  </div>
                </div>
                {drilldownData && drilldownData.total > 0 && (
                  <span className={cx(styles, commonStyles, "subtext")}>
                    Mostrando {drilldownOffset + 1}–{Math.min(drilldownOffset + drilldownData.items.length, drilldownData.total)} de{" "}
                    <strong>{drilldownData.total}</strong>
                  </span>
                )}
              </div>

              {drilldownLoading ? (
                <LoadingState label="Carregando lista nominal de embarques..." />
              ) : drilldownError ? (
                <div className={cx(styles, commonStyles, "alert alert-error")} role="alert">
                  {drilldownError}
                </div>
              ) : !drilldownData || drilldownData.items.length === 0 ? (
                <div className={cx(styles, commonStyles, "empty-state")}>
                  <h3>Nenhum embarque encontrado</h3>
                  <p>
                    {drilldownSearchQuery
                      ? "Tente limpar ou alterar o texto de busca."
                      : "Não há embarques registrados para este recorte."}
                  </p>
                </div>
              ) : (
                <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
                  <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                    <thead>
                      <tr>
                        <th>Colaborador</th>
                        <th>Setor</th>
                        <th>Ônibus / Rota</th>
                        <th>Entrada / Saída</th>
                        <th>Registro</th>
                        <th style={{ textAlign: "right" }}>Ações</th>
                      </tr>
                    </thead>
                    <tbody>
                      {drilldownData.items.map((emb) => (
                        <tr key={emb.codigo_embarque}>
                          <td data-label="Colaborador">
                            <strong>{emb.nome_completo}</strong>
                            <span className={cx(styles, commonStyles, "subtext mono")}>{emb.matricula}</span>
                          </td>
                          <td data-label="Setor">
                            <span>{emb.setor_trabalho ?? "—"}</span>
                          </td>
                          <td data-label="Ônibus / Rota">
                            <strong>
                              {emb.nome_veiculo}
                              {emb.placa_veiculo ? ` (${emb.placa_veiculo})` : ""}
                            </strong>
                            <span className={cx(styles, commonStyles, "subtext")}>
                              {emb.nome_rota ?? "Trajeto livre"}
                              {emb.sentido ? ` · ${emb.sentido === "ENTRADA" ? "Entrada" : "Saída"}` : ""}
                              {emb.nome_motorista ? ` · Mot.: ${emb.nome_motorista}` : ""}
                            </span>
                          </td>
                          <td data-label="Entrada / Saída">
                            <strong>{formatApiDateTime(emb.embarque_em)}</strong>
                            <span className={cx(styles, commonStyles, "subtext")}>
                              {emb.saida_em
                                ? `Saída ${formatApiTime(emb.saida_em)} (${formatModoSaida(emb.modo_saida)})`
                                : "A bordo"}
                            </span>
                          </td>
                          <td data-label="Registro">
                            <div className={cx(styles, commonStyles, "tag-row")}>
                              <span
                                className={cx(
                                  styles,
                                  commonStyles,
                                  `tag ${emb.origem === "FACIAL" ? "tag-active" : "tag-warning"}`,
                                )}
                              >
                                {formatOrigemEmbarque(emb.origem)}
                              </span>
                              {emb.motivo_manual && (
                                <span className={cx(styles, commonStyles, "tag tag-inactive")}>
                                  {formatMotivoManual(emb.motivo_manual)}
                                </span>
                              )}
                              {emb.registrado_offline && (
                                <span className={cx(styles, commonStyles, "tag tag-blue")}>Offline</span>
                              )}
                              {emb.sem_localizacao && (
                                <span className={cx(styles, commonStyles, "tag tag-inactive")}>Sem GPS</span>
                              )}
                            </div>
                          </td>
                          <td data-card-actions="true" className={cx(styles, commonStyles, "table-cell-right")}>
                            <div className={cx(styles, commonStyles, "row-actions")}>
                              {emb.id_evidencia && emb.evidencia_disponivel && (
                                <button
                                  className={cx(styles, commonStyles, "table-action")}
                                  type="button"
                                  onClick={() =>
                                    setPhotoTarget({
                                      idEvidencia: emb.id_evidencia!,
                                      titulo: `${emb.nome_completo} (${emb.matricula})`,
                                      subtitulo: `${formatApiDateTime(emb.embarque_em)} · ${emb.nome_veiculo}`,
                                    })
                                  }
                                >
                                  Ver foto
                                </button>
                              )}
                              <button
                                className={cx(styles, commonStyles, "table-action")}
                                type="button"
                                onClick={() => {
                                  setDrilldownTarget(null);
                                  onNavigate(`/rh/onibus/viagens/${emb.codigo_viagem}`);
                                }}
                              >
                                Viagem →
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className={cx(styles, commonStyles, "modal-actions")}>
                {drilldownData && drilldownData.total > DRILLDOWN_PAGE_SIZE && (
                  <div className={cx(styles, commonStyles, "row-actions")}>
                    <button
                      type="button"
                      className={cx(styles, commonStyles, "button button-secondary")}
                      disabled={drilldownOffset === 0 || drilldownLoading}
                      onClick={() => setDrilldownOffset((prev) => Math.max(0, prev - DRILLDOWN_PAGE_SIZE))}
                    >
                      ← Anterior
                    </button>
                    <button
                      type="button"
                      className={cx(styles, commonStyles, "button button-secondary")}
                      disabled={drilldownOffset + DRILLDOWN_PAGE_SIZE >= drilldownData.total || drilldownLoading}
                      onClick={() => setDrilldownOffset((prev) => prev + DRILLDOWN_PAGE_SIZE)}
                    >
                      Próxima →
                    </button>
                  </div>
                )}
                <button
                  className={cx(styles, commonStyles, "button button-secondary")}
                  type="button"
                  onClick={() => setDrilldownTarget(null)}
                >
                  Fechar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal Histórico Individual do Colaborador */}
      {historyTargetId !== null && (
        <div
          className={cx(styles, commonStyles, "modal-backdrop")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="person-history-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setHistoryTargetId(null);
          }}
        >
          <div className={cx(styles, commonStyles, "modal-card modal-card-wide")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>Histórico individual · {formatIsoDateBr(de)} a {formatIsoDateBr(ate)}</p>
                <h2 id="person-history-title">
                  {historyData
                    ? `${historyData.nome_completo} (${historyData.matricula})`
                    : "Histórico de embarques"}
                </h2>
                {historyData && (
                  <span className={cx(styles, commonStyles, "subtext")}>
                    {historyData.setor_trabalho ? `${historyData.setor_trabalho} · ` : ""}
                    {historyData.total} {historyData.total === 1 ? "embarque" : "embarques"}
                    {historyData.total > HISTORY_PAGE_SIZE
                      ? ` (mostrando ${historyOffset + 1}–${Math.min(historyOffset + historyData.items.length, historyData.total)})`
                      : ""}
                  </span>
                )}
              </div>
              <button
                className={cx(styles, commonStyles, "modal-close")}
                type="button"
                aria-label="Fechar"
                onClick={() => setHistoryTargetId(null)}
              >
                ×
              </button>
            </div>
            <div className={cx(styles, commonStyles, "modal-body")}>
              {historyLoading ? (
                <LoadingState label="Carregando embarques do colaborador..." />
              ) : historyError ? (
                <div className={cx(styles, commonStyles, "alert alert-error")} role="alert">
                  {historyError}
                </div>
              ) : !historyData || historyData.items.length === 0 ? (
                <div className={cx(styles, commonStyles, "empty-state")}>
                  <h3>Nenhum embarque no período</h3>
                  <p>Este colaborador não registrou embarques entre {formatIsoDateBr(de)} e {formatIsoDateBr(ate)}.</p>
                </div>
              ) : (
                <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
                  <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                    <thead>
                      <tr>
                        <th>Embarque / Saída</th>
                        <th>Ônibus e Rota</th>
                        <th>Origem</th>
                        <th style={{ textAlign: "right" }}>Ações</th>
                      </tr>
                    </thead>
                    <tbody>
                      {historyData.items.map((emb) => (
                        <tr key={emb.codigo_embarque}>
                          <td data-label="Embarque / Saída">
                            <strong>{formatApiDateTime(emb.embarque_em)}</strong>
                            <span className={cx(styles, commonStyles, "subtext")}>
                              {emb.saida_em
                                ? `Saída ${formatApiTime(emb.saida_em)} (${formatModoSaida(emb.modo_saida)})`
                                : "A bordo"}
                            </span>
                          </td>
                          <td data-label="Ônibus e Rota">
                            <strong>{emb.nome_veiculo}</strong>
                            <span className={cx(styles, commonStyles, "subtext")}>
                              {emb.nome_rota ?? "Trajeto livre"}
                              {emb.sentido ? ` · ${emb.sentido === "ENTRADA" ? "Entrada" : "Saída"}` : ""}
                            </span>
                          </td>
                          <td data-label="Origem">
                            <div className={cx(styles, commonStyles, "tag-row")}>
                              <span
                                className={cx(
                                  styles,
                                  commonStyles,
                                  `tag ${emb.origem === "FACIAL" ? "tag-active" : "tag-warning"}`,
                                )}
                              >
                                {formatOrigemEmbarque(emb.origem)}
                              </span>
                              {emb.motivo_manual && (
                                <span className={cx(styles, commonStyles, "tag tag-inactive")}>
                                  {formatMotivoManual(emb.motivo_manual)}
                                </span>
                              )}
                              {emb.registrado_offline && (
                                <span className={cx(styles, commonStyles, "tag tag-blue")}>Offline</span>
                              )}
                            </div>
                          </td>
                          <td data-card-actions="true" className={cx(styles, commonStyles, "table-cell-right")}>
                            <div className={cx(styles, commonStyles, "row-actions")}>
                              {emb.id_evidencia && emb.evidencia_disponivel && (
                                <button
                                  className={cx(styles, commonStyles, "table-action")}
                                  type="button"
                                  onClick={() =>
                                    setPhotoTarget({
                                      idEvidencia: emb.id_evidencia!,
                                      titulo: `${historyData.nome_completo} (${historyData.matricula})`,
                                      subtitulo: `${formatApiDateTime(emb.embarque_em)} · ${emb.nome_veiculo}`,
                                    })
                                  }
                                >
                                  Ver foto
                                </button>
                              )}
                              <button
                                className={cx(styles, commonStyles, "table-action")}
                                type="button"
                                onClick={() => {
                                  setHistoryTargetId(null);
                                  onNavigate(`/rh/onibus/viagens/${emb.codigo_viagem}`);
                                }}
                              >
                                Viagem →
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className={cx(styles, commonStyles, "modal-actions")}>
                {historyData && (historyData.total > HISTORY_PAGE_SIZE || historyOffset > 0) && (
                  <div className={cx(styles, commonStyles, "row-actions")}>
                    <button
                      type="button"
                      className={cx(styles, commonStyles, "button button-secondary")}
                      disabled={historyOffset === 0 || historyLoading}
                      onClick={() => setHistoryOffset((prev) => Math.max(0, prev - HISTORY_PAGE_SIZE))}
                    >
                      ← Anterior
                    </button>
                    <button
                      type="button"
                      className={cx(styles, commonStyles, "button button-secondary")}
                      disabled={historyOffset + HISTORY_PAGE_SIZE >= historyData.total || historyLoading}
                      onClick={() => setHistoryOffset((prev) => prev + HISTORY_PAGE_SIZE)}
                    >
                      Próxima →
                    </button>
                  </div>
                )}
                <button
                  className={cx(styles, commonStyles, "button button-secondary")}
                  type="button"
                  onClick={() => setHistoryTargetId(null)}
                >
                  Fechar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <EvidenciaModal target={photoTarget} onClose={() => setPhotoTarget(null)} />
    </div>
  );
}
