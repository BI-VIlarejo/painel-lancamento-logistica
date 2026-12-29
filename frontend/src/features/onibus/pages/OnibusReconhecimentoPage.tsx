/**
 * Página de Métricas Técnicas de Reconhecimento Facial (`/rh/onibus/reconhecimento`).
 *
 * Apresenta taxas de acerto em 1ª/3ª tentativa, tempo médio, distribuição de recusas e
 * registros manuais, candidatos a recadastro facial e log pesquisável de tentativas.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import styles from "./OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { messageFromApiError } from "../../../shared/api/apiError";
import { LoadingState } from "../../../shared/components/LoadingState";
import {
  formatApiDateTime,
  formatIsoDateBr,
  formatMotivoManual,
  formatMotivoRecusa,
  monthStartIsoBr,
  onibusApi,
  shiftIsoDate,
  todayIsoBr,
} from "../api";
import { EvidenciaModal, type EvidenciaPreviewTarget } from "../components/EvidenciaViewer";
import { OnibusKpiGrid, type OnibusKpiItem, type OnibusKpiTone } from "../components/OnibusKpiGrid";
import type {
  OnibusMetricasReconhecimentoResponse,
  OnibusPendenciaItem,
  OnibusTentativaSituacao,
  OnibusVeiculo,
} from "../types";

type Props = {
  onNavigate: (path: string) => void;
};

type BreakdownTab = "veiculo" | "horario" | "dia";

const ATTEMPTS_LIMIT = 25;

function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms >= 1000) return `${(ms / 1000).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} s`;
  return `${ms} ms`;
}

function formatSpanSeconds(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return "—";
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${String(rem).padStart(2, "0")}s`;
}

export function OnibusReconhecimentoPage({ onNavigate }: Props) {
  const today = todayIsoBr();
  const [de, setDe] = useState(() => shiftIsoDate(today, -6));
  const [ate, setAte] = useState(today);
  const [idVeiculo, setIdVeiculo] = useState("");
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>("horario");

  const [veiculos, setVeiculos] = useState<OnibusVeiculo[]>([]);
  const [metrics, setMetrics] = useState<OnibusMetricasReconhecimentoResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Lista filtrável de recusas / tentativas
  const [motivoFiltro, setMotivoFiltro] = useState("");
  const [situacaoFiltro, setSituacaoFiltro] = useState<"" | OnibusTentativaSituacao>("");
  const [attemptsOffset, setAttemptsOffset] = useState(0);
  const [attempts, setAttempts] = useState<OnibusPendenciaItem[]>([]);
  const [attemptsTotal, setAttemptsTotal] = useState(0);
  const [attemptsLoading, setAttemptsLoading] = useState(true);
  const [attemptsError, setAttemptsError] = useState("");
  const [photoTarget, setPhotoTarget] = useState<EvidenciaPreviewTarget | null>(null);
  const metricsSeqRef = useRef(0);
  const metricsAbortRef = useRef<AbortController | null>(null);
  const attemptsSeqRef = useRef(0);
  const attemptsAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    void onibusApi
      .listVeiculos()
      .then(setVeiculos)
      .catch(() => {
        // Filtro de ônibus opcional.
      });
  }, []);

  const loadMetrics = useCallback(async () => {
    const seq = ++metricsSeqRef.current;
    metricsAbortRef.current?.abort();
    const controller = new AbortController();
    metricsAbortRef.current = controller;
    setLoading(true);
    setError("");
    try {
      const res = await onibusApi.getMetricasReconhecimento(
        {
          de: de || undefined,
          ate: ate || undefined,
          id_veiculo: idVeiculo ? Number(idVeiculo) : undefined,
        },
        controller.signal,
      );
      if (seq !== metricsSeqRef.current || controller.signal.aborted) return;
      setMetrics(res);
    } catch (err: unknown) {
      if (seq !== metricsSeqRef.current || controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      setError(messageFromApiError(err));
    } finally {
      if (seq === metricsSeqRef.current) {
        setLoading(false);
      }
    }
  }, [de, ate, idVeiculo]);

  const loadAttempts = useCallback(async () => {
    const seq = ++attemptsSeqRef.current;
    attemptsAbortRef.current?.abort();
    const controller = new AbortController();
    attemptsAbortRef.current = controller;
    setAttemptsLoading(true);
    setAttemptsError("");
    try {
      const page = await onibusApi.listTentativas(
        {
          de: de || undefined,
          ate: ate || undefined,
          id_veiculo: idVeiculo ? Number(idVeiculo) : undefined,
          motivo: motivoFiltro || undefined,
          situacao: situacaoFiltro || undefined,
          limit: ATTEMPTS_LIMIT,
          offset: attemptsOffset,
        },
        controller.signal,
      );
      if (seq !== attemptsSeqRef.current || controller.signal.aborted) return;
      if (page.items.length === 0 && attemptsOffset > 0 && page.total > 0) {
        const lastValidOffset = Math.floor((page.total - 1) / ATTEMPTS_LIMIT) * ATTEMPTS_LIMIT;
        setAttemptsOffset(lastValidOffset);
        return;
      }
      setAttempts(page.items);
      setAttemptsTotal(page.total);
    } catch (err: unknown) {
      if (seq !== attemptsSeqRef.current || controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      setAttemptsError(messageFromApiError(err));
    } finally {
      if (seq === attemptsSeqRef.current) {
        setAttemptsLoading(false);
      }
    }
  }, [de, ate, idVeiculo, motivoFiltro, situacaoFiltro, attemptsOffset]);

  useEffect(() => {
    void loadMetrics();
    return () => {
      metricsAbortRef.current?.abort();
    };
  }, [loadMetrics]);

  useEffect(() => {
    void loadAttempts();
    return () => {
      attemptsAbortRef.current?.abort();
    };
  }, [loadAttempts]);

  const applyRange = (nextDe: string, nextAte: string) => {
    setDe(nextDe);
    setAte(nextAte);
    setAttemptsOffset(0);
  };

  const resumo = metrics?.resumo;
  const hasMultipleBuses = veiculos.length > 1;
  const showBusBreakdown = hasMultipleBuses || (metrics?.por_veiculo.length ?? 0) > 1;

  const kpiItems = useMemo<OnibusKpiItem[]>(() => {
    if (!metrics || !resumo) return [];
    const totalAttemptsBase = resumo.total_embarques + resumo.total_recusas;
    const taxaRecusaPct =
      totalAttemptsBase > 0 ? Math.round((resumo.total_recusas / totalAttemptsBase) * 1000) / 10 : 0;

    const firstTryTone: OnibusKpiTone =
      totalAttemptsBase === 0
        ? "neutral"
        : resumo.taxa_primeira_tentativa_pct >= 90
          ? "ok"
          : resumo.taxa_primeira_tentativa_pct >= 75
            ? "warn"
            : "danger";

    const facialTone: OnibusKpiTone =
      resumo.total_embarques === 0
        ? "neutral"
        : resumo.taxa_reconhecimento_facial_pct >= 90
          ? "ok"
          : resumo.taxa_reconhecimento_facial_pct >= 75
            ? "warn"
            : "danger";

    const tempoTone: OnibusKpiTone =
      resumo.tempo_medio_ms === null
        ? "neutral"
        : resumo.tempo_medio_ms <= 2500
          ? "ok"
          : resumo.tempo_medio_ms <= 3500
            ? "warn"
            : "danger";

    const tempoBadge =
      resumo.tempo_medio_ms === null
        ? "Sem leituras"
        : resumo.tempo_medio_ms <= 2500
          ? "Rápido"
          : resumo.tempo_medio_ms <= 3500
            ? "No limite"
            : "Lento";

    const recusaTone: OnibusKpiTone =
      resumo.total_recusas === 0 ? "ok" : taxaRecusaPct <= 10 ? "warn" : "danger";

    const recadastroCount = metrics.falhas_repetidas.length;
    const recadastroTone: OnibusKpiTone =
      recadastroCount === 0 ? "ok" : recadastroCount <= 3 ? "warn" : "danger";

    const terminalsOk = resumo.terminais_sem_contato === 0;

    return [
      {
        id: "primeira-tentativa",
        label: "Acerto na 1ª tentativa",
        value: `${resumo.taxa_primeira_tentativa_pct}%`,
        badge: `Até 3ª: ${resumo.taxa_ate_terceira_tentativa_pct}%`,
        tone: firstTryTone,
        progressPct: totalAttemptsBase > 0 ? resumo.taxa_primeira_tentativa_pct : 0,
        hint: "Meta operacional: ≥ 90% de reconhecimento já na primeira leitura",
      },
      {
        id: "taxa-facial",
        label: "Taxa de embarque facial",
        value: `${resumo.taxa_reconhecimento_facial_pct}%`,
        badge: `${resumo.embarques_faciais}/${resumo.total_embarques}`,
        tone: facialTone,
        progressPct: resumo.total_embarques > 0 ? resumo.taxa_reconhecimento_facial_pct : 0,
        hint: `${resumo.embarques_faciais} faciais · ${resumo.embarques_manuais} manuais no período`,
      },
      {
        id: "tempo-medio",
        label: "Tempo médio / pessoa",
        value: formatDurationMs(resumo.tempo_medio_ms),
        badge: tempoBadge,
        tone: tempoTone,
        hint: "Referência operacional: até 3,00 s por leitura facial",
      },
      {
        id: "recusas",
        label: "Recusas no período",
        value: resumo.total_recusas.toLocaleString("pt-BR"),
        badge: totalAttemptsBase > 0 ? `${taxaRecusaPct.toLocaleString("pt-BR")}% das leituras` : "Sem recusas",
        tone: recusaTone,
        hint: `${resumo.recusas_nao_reconhecido} não rec. · ${resumo.recusas_ambiguo} ambíguos · ${resumo.recusas_leituras_divergentes} diverg.`,
      },
      {
        id: "candidatos-recadastro",
        label: "Candidatos a recadastro",
        value: recadastroCount.toLocaleString("pt-BR"),
        badge: recadastroCount === 0 ? "Base saudável" : recadastroCount <= 3 ? "Acompanhar" : "Recadastrar",
        tone: recadastroTone,
        hint: "Colaboradores com 2 ou mais falhas/ambiguidades no período",
      },
      {
        id: "saude-terminais",
        label: "Terminais e fila offline",
        value: terminalsOk ? "Online" : `${resumo.terminais_sem_contato} sem sinal`,
        badge: terminalsOk ? "Todos ativos" : "Verificar aparelho",
        tone: terminalsOk ? "ok" : "danger",
        hint: `${resumo.registros_offline} embarque(s) sincronizado(s) da fila offline`,
      },
    ];
  }, [metrics, resumo]);

  return (
    <div className={cx(styles, commonStyles, "onibus-page")}>
      <div className={cx(styles, commonStyles, "page-header")}>
        <div>
          <h1 className={cx(styles, commonStyles, "page-title")}>Métricas de reconhecimento facial</h1>
          <p className={cx(styles, commonStyles, "page-subtitle")}>
            Desempenho técnico do reconhecimento por ônibus, horário e dia, candidatos a recadastro e auditoria de recusas.
          </p>
        </div>
        <div className={cx(styles, commonStyles, "header-actions")}>
          <button
            className={cx(styles, commonStyles, "button button-secondary")}
            type="button"
            onClick={() => {
              void loadMetrics();
              void loadAttempts();
            }}
          >
            Atualizar
          </button>
          <button
            className={cx(styles, commonStyles, "button button-secondary")}
            type="button"
            onClick={() => onNavigate("/rh/onibus/pessoas")}
          >
            Recadastrar rostos
          </button>
        </div>
      </div>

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
          {metrics && (
            <span className={cx(styles, commonStyles, "subtext")}>
              Período: {formatIsoDateBr(metrics.periodo_de)} a {formatIsoDateBr(metrics.periodo_ate)}
            </span>
          )}
        </div>

        <div className={cx(styles, commonStyles, "filter-bar")}>
          <div className={cx(styles, commonStyles, "filter-group")}>
            <label className={cx(styles, commonStyles, "date-field")}>
              <span>De</span>
              <input
                type="date"
                value={de}
                onChange={(e) => {
                  setDe(e.target.value);
                  setAttemptsOffset(0);
                }}
              />
            </label>
            <label className={cx(styles, commonStyles, "date-field")}>
              <span>Até</span>
              <input
                type="date"
                value={ate}
                onChange={(e) => {
                  setAte(e.target.value);
                  setAttemptsOffset(0);
                }}
              />
            </label>
            {hasMultipleBuses && (
              <label className={cx(styles, commonStyles, "select-field")}>
                <span>Ônibus</span>
                <select
                  value={idVeiculo}
                  onChange={(e) => {
                    setIdVeiculo(e.target.value);
                    setAttemptsOffset(0);
                  }}
                >
                  <option value="">Todos</option>
                  {veiculos.map((v) => (
                    <option key={v.id_veiculo} value={v.id_veiculo}>
                      {v.nome}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        </div>
      </section>

      {loading && !metrics ? (
        <LoadingState label="Calculando métricas técnicas de reconhecimento..." />
      ) : resumo ? (
        <>
          <OnibusKpiGrid items={kpiItems} ariaLabel="Resumo técnico de reconhecimento facial" />

          {/* Pessoas com falhas repetidas (candidatas a recadastro facial) */}
          <section className={cx(styles, commonStyles, "panel")}>
            <div className={cx(styles, commonStyles, "panel-toolbar")}>
              <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
                <h2>Candidatos a recadastro facial ({metrics.falhas_repetidas.length})</h2>
                <p>Colaboradores com 2 ou mais falhas de reconhecimento ou ambiguidades no período selecionado.</p>
              </div>
              <button
                className={cx(styles, commonStyles, "table-action")}
                type="button"
                onClick={() => onNavigate("/rh/onibus/pessoas")}
              >
                Abrir cadastros de pessoas →
              </button>
            </div>
            {metrics.falhas_repetidas.length === 0 ? (
              <div className={cx(styles, commonStyles, "empty-state")}>
                <h3>Nenhum colaborador com falhas repetidas neste período</h3>
                <p>Quando alguém tiver dificuldades recorrentes de leitura, aparecerá destacado aqui para recadastro com 3 poses guiadas.</p>
              </div>
            ) : (
              <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
                <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                  <thead>
                    <tr>
                      <th>Colaborador</th>
                      <th>Biometria</th>
                      <th>Ocorrências</th>
                      <th>Viagens afetadas</th>
                      <th>Última ocorrência</th>
                    </tr>
                  </thead>
                  <tbody>
                    {metrics.falhas_repetidas.map((item) => (
                      <tr key={item.id_pessoa}>
                        <td data-label="Colaborador">
                          <strong>{item.nome_completo}</strong>
                          <span className={cx(styles, commonStyles, "subtext")}>
                            <span className={cx(styles, commonStyles, "mono")}>{item.matricula}</span>
                            {item.setor_trabalho ? ` · ${item.setor_trabalho}` : ""}
                          </span>
                        </td>
                        <td data-label="Biometria">
                          <span className={cx(styles, commonStyles, "tag tag-warning")}>{item.biometria_situacao}</span>
                        </td>
                        <td data-label="Ocorrências"><strong>{item.ocorrencias_falha}</strong></td>
                        <td data-label="Viagens afetadas"><span>{item.viagens_com_falha}</span></td>
                        <td data-label="Última ocorrência"><span>{formatApiDateTime(item.ultima_ocorrencia_em)}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Distribuição de manuais e recusas por motivo */}
          <div className={cx(styles, commonStyles, "analytics-two-col")}>
            <section className={cx(styles, commonStyles, "panel")}>
              <div className={cx(styles, commonStyles, "panel-toolbar")}>
                <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
                  <h2>Registros manuais por motivo ({resumo.embarques_manuais})</h2>
                  <p>Entenda quanto vem de falha de leitura vs. falta de biometria ou terminal.</p>
                </div>
              </div>
              {metrics.manuais_por_motivo.length === 0 ? (
                <div className={cx(styles, commonStyles, "empty-state")}>
                  <p>Nenhum registro manual no período.</p>
                </div>
              ) : (
                <div className={cx(styles, commonStyles, "metric-bars-list")}>
                  {metrics.manuais_por_motivo.map((row) => (
                    <div className={cx(styles, commonStyles, "metric-bar-row")} key={row.motivo}>
                      <div className={cx(styles, commonStyles, "metric-bar-head")}>
                        <strong>{formatMotivoManual(row.motivo)}</strong>
                        <span>{row.quantidade} ({row.percentual}%)</span>
                      </div>
                      <div className={cx(styles, commonStyles, "bar-track")}>
                        <div className={cx(styles, commonStyles, "bar-fill bar-fill-amber")} style={{ width: `${Math.min(100, row.percentual)}%` }} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className={cx(styles, commonStyles, "panel")}>
              <div className={cx(styles, commonStyles, "panel-toolbar")}>
                <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
                  <h2>Recusas por motivo ({resumo.total_recusas})</h2>
                  <p>Ajuda a calibrar limiar (0,55) e margem (0,08) com dados reais.</p>
                </div>
              </div>
              {metrics.recusas_por_motivo.length === 0 ? (
                <div className={cx(styles, commonStyles, "empty-state")}>
                  <p>Nenhuma recusa registrada no período.</p>
                </div>
              ) : (
                <div className={cx(styles, commonStyles, "metric-bars-list")}>
                  {metrics.recusas_por_motivo.map((row) => (
                    <div className={cx(styles, commonStyles, "metric-bar-row")} key={row.motivo}>
                      <div className={cx(styles, commonStyles, "metric-bar-head")}>
                        <strong>{formatMotivoRecusa(row.motivo)}</strong>
                        <span>{row.quantidade} ({row.percentual}%)</span>
                      </div>
                      <div className={cx(styles, commonStyles, "bar-track")}>
                        <div className={cx(styles, commonStyles, "bar-fill")} style={{ width: `${Math.min(100, row.percentual)}%` }} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* Detalhamento técnico: Por ônibus / Por horário / Por dia */}
          <section className={cx(styles, commonStyles, "panel")}>
            <div className={cx(styles, commonStyles, "panel-toolbar")}>
              <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
                <h2>Detalhamento técnico</h2>
                <p>Compare desempenho por ônibus, faixa de horário (incluindo duração total da fila de embarque) e dia.</p>
              </div>
              <div className={cx(styles, commonStyles, "status-switch")} role="tablist">
                {showBusBreakdown && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={breakdownTab === "veiculo"}
                    className={breakdownTab === "veiculo" ? cx(styles, commonStyles, "status-switch-active") : undefined}
                    onClick={() => setBreakdownTab("veiculo")}
                  >
                    Por ônibus
                  </button>
                )}
                <button
                  type="button"
                  role="tab"
                  aria-selected={breakdownTab === "horario"}
                  className={breakdownTab === "horario" ? cx(styles, commonStyles, "status-switch-active") : undefined}
                  onClick={() => setBreakdownTab("horario")}
                >
                  Por horário / rota
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={breakdownTab === "dia"}
                  className={breakdownTab === "dia" ? cx(styles, commonStyles, "status-switch-active") : undefined}
                  onClick={() => setBreakdownTab("dia")}
                >
                  Por dia
                </button>
              </div>
            </div>

            {breakdownTab === "veiculo" && (
              metrics.por_veiculo.length === 0 ? (
                <div className={cx(styles, commonStyles, "empty-state")}><p>Sem dados por ônibus no período.</p></div>
              ) : (
                <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
                  <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                    <thead>
                      <tr>
                        <th>Ônibus</th>
                        <th>Viagens</th>
                        <th>Faciais</th>
                        <th>Manuais</th>
                        <th>Recusas</th>
                        <th>Tempo médio</th>
                      </tr>
                    </thead>
                    <tbody>
                      {metrics.por_veiculo.map((v) => (
                        <tr key={`${v.id_veiculo ?? "none"}-${v.nome_veiculo}`}>
                          <td data-label="Ônibus"><strong>{v.nome_veiculo}</strong></td>
                          <td data-label="Viagens"><span>{v.viagens}</span></td>
                          <td data-label="Faciais"><span>{v.embarques_faciais}</span></td>
                          <td data-label="Manuais"><span>{v.embarques_manuais}</span></td>
                          <td data-label="Recusas"><span>{v.recusas}</span></td>
                          <td data-label="Tempo médio"><span className={cx(styles, commonStyles, "mono")}>{formatDurationMs(v.tempo_medio_ms)}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            )}

            {breakdownTab === "horario" && (
              metrics.por_horario.length === 0 ? (
                <div className={cx(styles, commonStyles, "empty-state")}><p>Sem dados por horário no período.</p></div>
              ) : (
                <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
                  <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                    <thead>
                      <tr>
                        <th>Horário / Rota</th>
                        <th>Viagens</th>
                        <th>Faciais</th>
                        <th>Manuais</th>
                        <th>Tempo médio / pessoa</th>
                        <th>Duração média do embarque</th>
                      </tr>
                    </thead>
                    <tbody>
                      {metrics.por_horario.map((h) => (
                        <tr key={h.horario_label}>
                          <td data-label="Horário / Rota"><strong>{h.horario_label}</strong></td>
                          <td data-label="Viagens"><span>{h.viagens}</span></td>
                          <td data-label="Faciais"><span>{h.embarques_faciais}</span></td>
                          <td data-label="Manuais"><span>{h.embarques_manuais}</span></td>
                          <td data-label="Tempo / pessoa"><span className={cx(styles, commonStyles, "mono")}>{formatDurationMs(h.tempo_medio_ms)}</span></td>
                          <td data-label="Duração embarque"><span className={cx(styles, commonStyles, "mono")}>{formatSpanSeconds(h.tempo_total_embarque_medio_seg)}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            )}

            {breakdownTab === "dia" && (
              metrics.por_dia.length === 0 ? (
                <div className={cx(styles, commonStyles, "empty-state")}><p>Sem dados diários no período.</p></div>
              ) : (
                <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
                  <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                    <thead>
                      <tr>
                        <th>Data</th>
                        <th>Faciais</th>
                        <th>Manuais</th>
                        <th>Recusas</th>
                        <th>Ambíguos</th>
                        <th>Tempo médio</th>
                        <th>Offline</th>
                      </tr>
                    </thead>
                    <tbody>
                      {metrics.por_dia.map((d) => (
                        <tr key={d.data}>
                          <td data-label="Data"><strong>{formatIsoDateBr(d.data)}</strong></td>
                          <td data-label="Faciais"><span>{d.embarques_faciais}</span></td>
                          <td data-label="Manuais"><span>{d.embarques_manuais}</span></td>
                          <td data-label="Recusas"><span>{d.recusas}</span></td>
                          <td data-label="Ambíguos"><span>{d.ambiguos}</span></td>
                          <td data-label="Tempo médio"><span className={cx(styles, commonStyles, "mono")}>{formatDurationMs(d.tempo_medio_ms)}</span></td>
                          <td data-label="Offline"><span>{d.registros_offline}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            )}
          </section>
        </>
      ) : null}

      {/* Lista filtrável de recusas e fotos de evidência (Decisão 1A: foto sob demanda) */}
      <section className={cx(styles, commonStyles, "panel")}>
        <div className={cx(styles, commonStyles, "panel-toolbar")}>
          <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
            <h2>Log de recusas e fotos de evidência ({attemptsTotal})</h2>
            <p>As fotos de evidência são descriptografadas somente quando você clica em "Ver foto" (com auditoria).</p>
          </div>
        </div>
        <div className={cx(styles, commonStyles, "filter-bar")}>
          <div className={cx(styles, commonStyles, "filter-group")}>
            <label className={cx(styles, commonStyles, "select-field")}>
              <span>Motivo</span>
              <select
                value={motivoFiltro}
                onChange={(e) => {
                  setMotivoFiltro(e.target.value);
                  setAttemptsOffset(0);
                }}
              >
                <option value="">Todos</option>
                <option value="NAO_RECONHECIDO">Não reconhecido</option>
                <option value="AMBIGUO">Ambíguo</option>
                <option value="LEITURAS_DIVERGENTES">Leituras divergentes</option>
                <option value="SEM_VIAGEM_ABERTA">Sem viagem aberta</option>
                <option value="PESSOA_INATIVA">Pessoa inativa</option>
                <option value="SEM_LOCALIZACAO">Sem localização</option>
              </select>
            </label>
            <label className={cx(styles, commonStyles, "select-field")}>
              <span>Situação</span>
              <select
                value={situacaoFiltro}
                onChange={(e) => {
                  setSituacaoFiltro(e.target.value as "" | OnibusTentativaSituacao);
                  setAttemptsOffset(0);
                }}
              >
                <option value="">Todas</option>
                <option value="PENDENTE">Pendentes</option>
                <option value="REGISTRADA">Registradas</option>
                <option value="DESCARTADA">Descartadas</option>
                <option value="VENCIDA">Vencidas</option>
              </select>
            </label>
          </div>
        </div>

        {attemptsLoading ? (
          <LoadingState label="Carregando recusas..." />
        ) : attemptsError ? (
          <div className={cx(styles, commonStyles, "alert alert-error")} role="alert">
            <span>Não foi possível carregar o log de recusas: {attemptsError}</span>
            <button
              className={cx(styles, commonStyles, "button button-secondary")}
              type="button"
              style={{ marginLeft: 12 }}
              onClick={() => void loadAttempts()}
            >
              Tentar novamente
            </button>
          </div>
        ) : attempts.length === 0 ? (
          <div className={cx(styles, commonStyles, "empty-state")}>
            <h3>Nenhuma recusa encontrada neste filtro</h3>
          </div>
        ) : (
          <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
            <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
              <thead>
                <tr>
                  <th>Data / Hora</th>
                  <th>Ônibus e Rota</th>
                  <th>Motivo / Métricas</th>
                  <th>Situação</th>
                  <th style={{ textAlign: "right" }}>Evidência / Viagem</th>
                </tr>
              </thead>
              <tbody>
                {attempts.map((t) => (
                  <tr key={t.id_tentativa}>
                    <td data-label="Data / Hora">
                      <strong>{formatApiDateTime(t.ocorrida_em)}</strong>
                      {t.terminal_apelido && <span className={cx(styles, commonStyles, "subtext")}>{t.terminal_apelido}</span>}
                    </td>
                    <td data-label="Ônibus e Rota">
                      <strong>{t.nome_veiculo ?? "—"}</strong>
                      <span className={cx(styles, commonStyles, "subtext")}>{t.nome_rota ?? "Sem rota"}</span>
                    </td>
                    <td data-label="Motivo / Métricas" data-card-stack="true">
                      <strong>{formatMotivoRecusa(t.motivo)}</strong>
                      <span className={cx(styles, commonStyles, "subtext mono")}>
                        {t.distancia_melhor !== null ? `1ª: ${Number(t.distancia_melhor).toFixed(4)}` : "sem dist."}
                        {t.distancia_segunda !== null ? ` · 2ª: ${Number(t.distancia_segunda).toFixed(4)}` : ""}
                        {t.duracao_ms !== null ? ` · ${formatDurationMs(t.duracao_ms)}` : ""}
                      </span>
                    </td>
                    <td data-label="Situação">
                      <span
                        className={cx(
                          styles,
                          commonStyles,
                          `tag ${t.situacao === "PENDENTE" ? "tag-warning" : t.situacao === "REGISTRADA" ? "tag-active" : "tag-inactive"}`,
                        )}
                      >
                        {t.situacao}
                      </span>
                      {t.resolvida_por_nome && (
                        <span className={cx(styles, commonStyles, "subtext")}>{t.resolvida_por_nome}</span>
                      )}
                    </td>
                    <td data-card-actions="true" className={cx(styles, commonStyles, "table-cell-right")}>
                      <div className={cx(styles, commonStyles, "row-actions")}>
                        {t.id_evidencia && t.evidencia_disponivel ? (
                          <button
                            className={cx(styles, commonStyles, "table-action")}
                            type="button"
                            onClick={() =>
                              setPhotoTarget({
                                idEvidencia: t.id_evidencia!,
                                titulo: `Recusa #${t.id_tentativa} · ${formatMotivoRecusa(t.motivo)}`,
                                subtitulo: `${formatApiDateTime(t.ocorrida_em)} · ${t.nome_veiculo ?? "Ônibus"}`,
                              })
                            }
                          >
                            Ver foto
                          </button>
                        ) : (
                          <span className={cx(styles, commonStyles, "subtext")}>Sem foto</span>
                        )}
                        {t.codigo_viagem && (
                          <button
                            className={cx(styles, commonStyles, "table-action")}
                            type="button"
                            onClick={() => onNavigate(`/rh/onibus/viagens/${t.codigo_viagem}`)}
                          >
                            Viagem →
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {(attemptsTotal > ATTEMPTS_LIMIT || attemptsOffset > 0) && (
          <div className={cx(styles, commonStyles, "pagination-bar")}>
            <span>
              Exibindo {attempts.length === 0 ? 0 : attemptsOffset + 1}–{Math.min(attemptsOffset + attempts.length, attemptsTotal)} de {attemptsTotal}
            </span>
            <div className={cx(styles, commonStyles, "pagination-buttons")}>
              <button
                className={cx(styles, commonStyles, "button button-secondary")}
                type="button"
                disabled={attemptsOffset === 0}
                onClick={() => setAttemptsOffset((prev) => Math.max(0, prev - ATTEMPTS_LIMIT))}
              >
                Anterior
              </button>
              <button
                className={cx(styles, commonStyles, "button button-secondary")}
                type="button"
                disabled={attemptsOffset + ATTEMPTS_LIMIT >= attemptsTotal}
                onClick={() => setAttemptsOffset((prev) => prev + ATTEMPTS_LIMIT)}
              >
                Próxima
              </button>
            </div>
          </div>
        )}
      </section>

      <EvidenciaModal target={photoTarget} onClose={() => setPhotoTarget(null)} />
    </div>
  );
}
