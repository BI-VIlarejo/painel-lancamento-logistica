/**
 * Painel reutilizável "Quem está no ônibus agora": consolida em uma única tabela pesquisável
 * todos os colaboradores embarcados nas viagens atualmente abertas, com resumo clicável por
 * setor, filtro por ônibus/setor e exportação rápida em CSV (client-side).
 */

import { useMemo, useState } from "react";
import styles from "../pages/OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import {
  downloadBlob,
  formatApiTime,
  formatMotivoManual,
  formatOrigemEmbarque,
} from "../api";
import { parseUtcTimestamp } from "../../../shared/dateTime";
import type { OnibusPainelViagemItem } from "../types";

type FlatPassengerRow = {
  codigo_embarque: string;
  id_pessoa: number;
  nome_completo: string;
  matricula: string;
  setor_label: string;
  embarque_em: string;
  origem: string;
  motivo_manual: string | null;
  registrado_offline: boolean;
  sem_localizacao: boolean;
  id_viagem: number;
  codigo_viagem: string;
  nome_veiculo: string;
  placa_veiculo: string | null;
  nome_rota: string | null;
  sentido: "ENTRADA" | "SAIDA" | null;
  nome_motorista: string;
};

type Props = {
  trips: OnibusPainelViagemItem[];
  atualizadoEm?: string | null;
  onNavigate: (path: string) => void;
  title?: string;
  subtitle?: string;
  compactEmpty?: boolean;
  loading?: boolean;
  error?: string;
  refreshing?: boolean;
  onRefresh?: () => void;
  showGoToAgoraLink?: boolean;
};

const SEM_SETOR_LABEL = "Sem setor informado";

function brFilenameTimestamp(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "00";
  return `${pick("year")}-${pick("month")}-${pick("day")}-${pick("hour")}-${pick("minute")}`;
}

function csvCell(raw: string | null | undefined): string {
  const value = (raw ?? "").replace(/\r?\n/g, " ").trim();
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function PessoasABordoPanel({
  trips,
  atualizadoEm,
  onNavigate,
  title = "Quem está no ônibus agora",
  subtitle = "Lista nominal em tempo real de todos os colaboradores embarcados nas viagens ativas.",
  compactEmpty = false,
  loading = false,
  error = "",
  refreshing = false,
  onRefresh,
  showGoToAgoraLink = false,
}: Props) {
  const [search, setSearch] = useState("");
  const [tripFilter, setTripFilter] = useState("");
  const [sectorFilter, setSectorFilter] = useState("");

  // Client-side projection: achata trip.a_bordo de todas as viagens abertas numa lista única.
  const allRows = useMemo<FlatPassengerRow[]>(() => {
    const rows: FlatPassengerRow[] = [];
    for (const trip of trips) {
      for (const person of trip.a_bordo) {
        const setorTrimmed = (person.setor_trabalho ?? "").trim();
        rows.push({
          codigo_embarque: person.codigo_embarque,
          id_pessoa: person.id_pessoa,
          nome_completo: person.nome_completo,
          matricula: person.matricula,
          setor_label: setorTrimmed || SEM_SETOR_LABEL,
          embarque_em: person.embarque_em,
          origem: person.origem,
          motivo_manual: person.motivo_manual,
          registrado_offline: person.registrado_offline,
          sem_localizacao: person.sem_localizacao,
          id_viagem: trip.id_viagem,
          codigo_viagem: trip.codigo_viagem,
          nome_veiculo: trip.nome_veiculo,
          placa_veiculo: trip.placa_veiculo,
          nome_rota: trip.nome_rota,
          sentido: trip.sentido,
          nome_motorista: trip.nome_motorista,
        });
      }
    }
    rows.sort((a, b) => {
      const tb = parseUtcTimestamp(b.embarque_em).getTime();
      const ta = parseUtcTimestamp(a.embarque_em).getTime();
      const diff = (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
      return diff || a.nome_completo.localeCompare(b.nome_completo, "pt-BR");
    });
    return rows;
  }, [trips]);

  // Se o polling atualizar e a viagem/setor filtrado não estiver mais ativo, normaliza o filtro.
  const effectiveTripFilter = useMemo(() => {
    if (!tripFilter) return "";
    return trips.some((t) => String(t.id_viagem) === tripFilter) ? tripFilter : "";
  }, [trips, tripFilter]);

  // Resumo por setor (respeitando o filtro de ônibus se estiver ativo)
  const rowsInSelectedTrip = useMemo(() => {
    if (!effectiveTripFilter) return allRows;
    const idViagem = Number(effectiveTripFilter);
    return allRows.filter((row) => row.id_viagem === idViagem);
  }, [allRows, effectiveTripFilter]);

  const sectorCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of rowsInSelectedTrip) {
      map.set(row.setor_label, (map.get(row.setor_label) ?? 0) + 1);
    }
    return Array.from(map.entries()).sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "pt-BR"),
    );
  }, [rowsInSelectedTrip]);

  const effectiveSectorFilter = useMemo(() => {
    if (!sectorFilter) return "";
    return sectorCounts.some(([sector]) => sector === sectorFilter) ? sectorFilter : "";
  }, [sectorCounts, sectorFilter]);

  const visibleRows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return rowsInSelectedTrip.filter((row) => {
      if (effectiveSectorFilter && row.setor_label !== effectiveSectorFilter) {
        return false;
      }
      if (!term) return true;
      return (
        row.nome_completo.toLowerCase().includes(term)
        || row.matricula.toLowerCase().includes(term)
        || row.setor_label.toLowerCase().includes(term)
        || row.nome_veiculo.toLowerCase().includes(term)
        || (row.placa_veiculo ?? "").toLowerCase().includes(term)
        || (row.nome_rota ?? "").toLowerCase().includes(term)
        || row.nome_motorista.toLowerCase().includes(term)
      );
    });
  }, [rowsInSelectedTrip, effectiveSectorFilter, search]);

  const handleExportCsv = () => {
    if (visibleRows.length === 0) return;
    const header = [
      "Colaborador",
      "Matricula",
      "Setor",
      "Onibus",
      "Placa",
      "Rota",
      "Sentido",
      "Motorista",
      "Horario embarque",
      "Origem",
      "Offline",
    ];
    const lines = [
      header.map(csvCell).join(";"),
      ...visibleRows.map((row) =>
        [
          row.nome_completo,
          row.matricula,
          row.setor_label,
          row.nome_veiculo,
          row.placa_veiculo ?? "",
          row.nome_rota ?? "Trajeto livre",
          row.sentido === "ENTRADA" ? "Entrada" : row.sentido === "SAIDA" ? "Saída" : "",
          row.nome_motorista,
          formatApiTime(row.embarque_em),
          formatOrigemEmbarque(row.origem),
          row.registrado_offline ? "Sim" : "Não",
        ]
          .map(csvCell)
          .join(";"),
      ),
    ];
    const blob = new Blob([`\uFEFF${lines.join("\r\n")}`], {
      type: "text/csv;charset=utf-8",
    });
    const stamp = brFilenameTimestamp();
    downloadBlob(blob, `onibus-a-bordo-${stamp}.csv`);
  };

  const hasActiveFilters = Boolean(search.trim() || effectiveTripFilter || effectiveSectorFilter);

  if (compactEmpty && !loading && !error && trips.length === 0) {
    return (
      <section className={cx(styles, commonStyles, "panel aboard-live-empty-compact")} aria-label={title}>
        <div className={cx(styles, commonStyles, "aboard-live-empty-copy")}>
          <span className={cx(styles, commonStyles, "tag tag-inactive")}>Ao vivo</span>
          <strong>Nenhum ônibus em rota neste momento.</strong>
          <span className={cx(styles, commonStyles, "subtext")}>
            Assim que uma viagem iniciar, a lista nominal de passageiros a bordo aparecerá aqui.
          </span>
        </div>
        <div className={cx(styles, commonStyles, "toolbar-actions")}>
          {onRefresh && (
            <button
              className={cx(styles, commonStyles, "button button-secondary")}
              type="button"
              disabled={refreshing}
              onClick={onRefresh}
            >
              {refreshing ? "Atualizando..." : "Atualizar"}
            </button>
          )}
          {showGoToAgoraLink && (
            <button
              className={cx(styles, commonStyles, "table-action")}
              type="button"
              onClick={() => onNavigate("/rh/onibus")}
            >
              Abrir aba Agora →
            </button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className={cx(styles, commonStyles, "panel")} aria-label={title}>
      <div className={cx(styles, commonStyles, "panel-toolbar")}>
        <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
          <div className={cx(styles, commonStyles, "aboard-live-heading")}>
            <h2>
              {title} ({allRows.length})
            </h2>
            <span className={cx(styles, commonStyles, "tag tag-active")}>
              {trips.length === 1 ? "1 ônibus em rota" : `${trips.length} ônibus em rota`}
            </span>
            {atualizadoEm && (
              <span className={cx(styles, commonStyles, "subtext")}>
                Atualizado às {formatApiTime(atualizadoEm)}
              </span>
            )}
          </div>
          <p>{subtitle}</p>
        </div>
        <div className={cx(styles, commonStyles, "toolbar-actions")}>
          {visibleRows.length > 0 && (
            <button
              className={cx(styles, commonStyles, "button button-secondary")}
              type="button"
              onClick={handleExportCsv}
            >
              Exportar lista (CSV)
            </button>
          )}
          {onRefresh && (
            <button
              className={cx(styles, commonStyles, "button button-secondary")}
              type="button"
              disabled={refreshing}
              onClick={onRefresh}
            >
              {refreshing ? "Atualizando..." : "Atualizar"}
            </button>
          )}
          {showGoToAgoraLink && (
            <button
              className={cx(styles, commonStyles, "table-action")}
              type="button"
              onClick={() => onNavigate("/rh/onibus")}
            >
              Painel Agora →
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className={cx(styles, commonStyles, "alert alert-error")} role="alert">
          Não foi possível consultar quem está no ônibus agora: {error}
        </div>
      )}

      {loading && trips.length === 0 ? (
        <div className={cx(styles, commonStyles, "empty-state")}>
          <p>Carregando lista de pessoas a bordo...</p>
        </div>
      ) : allRows.length === 0 ? (
        <div className={cx(styles, commonStyles, "empty-state")}>
          <h3>
            {trips.length === 0
              ? "Nenhum ônibus em rota neste momento"
              : "Ônibus em rota sem embarques registrados ainda"}
          </h3>
          <p>
            {trips.length === 0
              ? "Quando uma viagem for iniciada, os nomes, setores e horários dos passageiros aparecerão aqui."
              : "Os colaboradores aparecerão automaticamente assim que passarem pela leitura facial ou embarque manual."}
          </p>
        </div>
      ) : (
        <>
          {sectorCounts.length > 0 && (
            <div className={cx(styles, commonStyles, "aboard-sector-strip")} role="group" aria-label="Filtrar por setor">
              <button
                type="button"
                className={cx(
                  styles,
                  commonStyles,
                  `aboard-sector-chip${effectiveSectorFilter === "" ? " aboard-sector-chip-active" : ""}`,
                )}
                onClick={() => setSectorFilter("")}
              >
                Todos os setores <strong>{rowsInSelectedTrip.length}</strong>
              </button>
              {sectorCounts.map(([sector, count]) => {
                const active = effectiveSectorFilter === sector;
                return (
                  <button
                    key={sector}
                    type="button"
                    className={cx(
                      styles,
                      commonStyles,
                      `aboard-sector-chip${active ? " aboard-sector-chip-active" : ""}`,
                    )}
                    onClick={() => setSectorFilter(active ? "" : sector)}
                  >
                    {sector} <strong>{count}</strong>
                  </button>
                );
              })}
            </div>
          )}

          <div className={cx(styles, commonStyles, "filter-bar")}>
            <div className={cx(styles, commonStyles, "filter-group")}>
              <div className={cx(styles, commonStyles, "search-box")}>
                <input
                  type="search"
                  placeholder="Buscar por nome, matrícula, setor, ônibus ou motorista..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              {trips.length > 1 && (
                <label className={cx(styles, commonStyles, "select-field")}>
                  <span>Ônibus / Viagem</span>
                  <select value={effectiveTripFilter} onChange={(e) => setTripFilter(e.target.value)}>
                    <option value="">Todos ({trips.length})</option>
                    {trips.map((trip) => (
                      <option key={trip.id_viagem} value={trip.id_viagem}>
                        {trip.nome_veiculo}
                        {trip.nome_rota ? ` · ${trip.nome_rota}` : ""} ({trip.a_bordo.length})
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {sectorCounts.length > 1 && (
                <label className={cx(styles, commonStyles, "select-field")}>
                  <span>Setor</span>
                  <select value={effectiveSectorFilter} onChange={(e) => setSectorFilter(e.target.value)}>
                    <option value="">Todos</option>
                    {sectorCounts.map(([sector, count]) => (
                      <option key={sector} value={sector}>
                        {sector} ({count})
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {hasActiveFilters && (
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  onClick={() => {
                    setSearch("");
                    setTripFilter("");
                    setSectorFilter("");
                  }}
                >
                  Limpar filtros
                </button>
              )}
            </div>
            <span className={cx(styles, commonStyles, "subtext")}>
              Exibindo <strong>{visibleRows.length}</strong> de {allRows.length} pessoa(s) a bordo
            </span>
          </div>

          {visibleRows.length === 0 ? (
            <div className={cx(styles, commonStyles, "empty-state")}>
              <h3>Nenhuma pessoa a bordo corresponde a esse filtro</h3>
              <p>Limpe a busca ou troque o filtro de setor/ônibus para ver todos os passageiros.</p>
            </div>
          ) : (
            <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
              <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                <thead>
                  <tr>
                    <th>Colaborador</th>
                    <th>Setor</th>
                    <th>Ônibus / Rota</th>
                    <th>Embarque</th>
                    <th>Registro</th>
                    <th style={{ textAlign: "right" }}>Viagem</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.map((row) => (
                    <tr key={row.codigo_embarque}>
                      <td data-label="Colaborador">
                        <strong>{row.nome_completo}</strong>
                        <span className={cx(styles, commonStyles, "subtext mono")}>{row.matricula}</span>
                      </td>
                      <td data-label="Setor">
                        <span>{row.setor_label}</span>
                      </td>
                      <td data-label="Ônibus / Rota">
                        <strong>
                          {row.nome_veiculo}
                          {row.placa_veiculo ? ` (${row.placa_veiculo})` : ""}
                        </strong>
                        <span className={cx(styles, commonStyles, "subtext")}>
                          {row.nome_rota ?? "Trajeto livre"}
                          {row.sentido ? ` · ${row.sentido === "ENTRADA" ? "Entrada" : "Saída"}` : ""} · Mot.:{" "}
                          {row.nome_motorista}
                        </span>
                      </td>
                      <td data-label="Embarque">
                        <strong>{formatApiTime(row.embarque_em)}</strong>
                      </td>
                      <td data-label="Registro">
                        <div className={cx(styles, commonStyles, "tag-row")}>
                          <span
                            className={cx(
                              styles,
                              commonStyles,
                              `tag ${row.origem === "FACIAL" ? "tag-active" : "tag-warning"}`,
                            )}
                          >
                            {formatOrigemEmbarque(row.origem)}
                          </span>
                          {row.motivo_manual && (
                            <span className={cx(styles, commonStyles, "tag tag-inactive")}>
                              {formatMotivoManual(row.motivo_manual)}
                            </span>
                          )}
                          {row.registrado_offline && (
                            <span className={cx(styles, commonStyles, "tag tag-blue")}>Offline</span>
                          )}
                          {row.sem_localizacao && (
                            <span className={cx(styles, commonStyles, "tag tag-inactive")}>Sem GPS</span>
                          )}
                        </div>
                      </td>
                      <td data-card-actions="true" className={cx(styles, commonStyles, "table-cell-right")}>
                        <button
                          type="button"
                          className={cx(styles, commonStyles, "table-action")}
                          onClick={() => onNavigate(`/rh/onibus/viagens/${row.codigo_viagem}`)}
                        >
                          Detalhar →
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
