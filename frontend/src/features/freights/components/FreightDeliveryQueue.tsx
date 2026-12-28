/**
 * Fila interativa de entregas confirmadas ainda pendentes de lançamento de frete,
 * permitindo pré-preencher a tratativa de frete com um clique.
 */

import { useEffect, useId, useState } from "react";
import { freightsApi } from "../api";
import {
  addDaysIso,
  currentMonthRange,
  formatMoney,
  formatNumber,
  localDateValue,
  numericValue,
} from "../format";
import type {
  FreightDeliveryQueueFilterStatus,
  FreightDeliveryQueueItem,
  FreightDeliveryQueuePage,
  FreightDeliveryQueueSort,
  FreightTransportType,
} from "../types";
import { messageFromApiError } from "../../../shared/api/apiError";
import { parseUtcTimestamp } from "../../../shared/dateTime";
import { cx } from "../../../shared/styles/classNames";
import commonStyles from "../../../shared/styles/common.module.css";
import styles from "./FreightDeliveryQueue.module.css";

type Props = {
  refreshKey: number;
  canViewFreights: boolean;
  onSelectDelivery: (item: FreightDeliveryQueueItem) => void;
  onEditFreight: (codigoFrete: string) => void;
  onOpenManual: () => void;
};

const PAGE_LIMIT = 30;

const weekdayFormatter = new Intl.DateTimeFormat("pt-BR", { weekday: "short" });
const monthYearFormatter = new Intl.DateTimeFormat("pt-BR", {
  month: "short",
  year: "2-digit",
});
const launchDateTimeFormatter = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

function calendarParts(isoDate: string): { weekday: string; day: string; monthYear: string } {
  const safe = isoDate.slice(0, 10);
  const date = new Date(`${safe}T12:00:00`);
  if (Number.isNaN(date.getTime())) {
    return { weekday: "—", day: "--", monthYear: safe };
  }
  const weekday = weekdayFormatter.format(date).replace(".", "").toUpperCase();
  const day = safe.slice(8, 10);
  const monthYear = monthYearFormatter.format(date).replace(" de ", "/").replace(".", "");
  return { weekday, day, monthYear };
}

function formatLaunchTimestamp(isoValue: string | null): string | null {
  if (!isoValue) return null;
  const date = parseUtcTimestamp(isoValue);
  if (Number.isNaN(date.getTime())) return null;
  return launchDateTimeFormatter.format(date).replace(", ", " às ");
}

export function modalityLabel(item: FreightDeliveryQueueItem): string {
  if (item.tipo_transporte === "AGREGADO") return "Agregado CD";
  if (item.codigo_transportadora === "PAULO_CRUZ") return "Paulo Cruz";
  return item.nome_transportadora || "JUST IN TIME";
}

function modalityTone(item: FreightDeliveryQueueItem): "aggregate" | "paulo-cruz" | "jit" {
  if (item.tipo_transporte === "AGREGADO") return "aggregate";
  if (item.codigo_transportadora === "PAULO_CRUZ") return "paulo-cruz";
  return "jit";
}

export function missingFieldsSummary(item: FreightDeliveryQueueItem): string {
  const parsedWeight = numericValue(item.peso_total_kg);
  const missingWeight = parsedWeight === null || parsedWeight <= 0;

  if (item.tipo_transporte === "AGREGADO") {
    return missingWeight
      ? "KM, peso e valor da nota"
      : "KM inicial/final e valor da nota";
  }
  if (item.codigo_transportadora === "PAULO_CRUZ") {
    return "Tipo de caminhão e carro de apoio";
  }
  return "Zonas e adicionais JUST IN TIME";
}

function defaultPeriod(): { from: string; to: string } {
  const today = localDateValue();
  return { from: addDaysIso(today, -30), to: today };
}

/** Fila operacional de entregas confirmadas do Suporte prontas para virar frete. */
export function FreightDeliveryQueue({
  refreshKey,
  canViewFreights,
  onSelectDelivery,
  onEditFreight,
  onOpenManual,
}: Props) {
  const initialPeriod = defaultPeriod();
  const [dateFrom, setDateFrom] = useState(initialPeriod.from);
  const [dateTo, setDateTo] = useState(initialPeriod.to);
  const [transportType, setTransportType] = useState<FreightTransportType | "TODOS">("TODOS");
  const [statusFilter, setStatusFilter] = useState<FreightDeliveryQueueFilterStatus>("PENDENTE");
  const [sortOrder, setSortOrder] = useState<FreightDeliveryQueueSort>("lancamento_desc");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [manualReload, setManualReload] = useState(0);

  const [page, setPage] = useState<FreightDeliveryQueuePage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const dateFromId = useId();
  const dateToId = useId();
  const transportId = useId();
  const sortId = useId();
  const searchId = useId();

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setOffset(0);
    }, 240);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void freightsApi
      .pendingDeliveries({
        data_de: dateFrom || undefined,
        data_ate: dateTo || undefined,
        tipo_transporte: transportType,
        status_lancamento: statusFilter,
        ordenacao: sortOrder,
        busca: debouncedSearch || undefined,
        limit: PAGE_LIMIT,
        offset,
      })
      .then((result) => {
        if (active) setPage(result);
      })
      .catch((loadError: unknown) => {
        if (active) setError(messageFromApiError(loadError));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [dateFrom, dateTo, transportType, statusFilter, sortOrder, debouncedSearch, offset, refreshKey, manualReload]);

  const today = localDateValue();
  const last7From = addDaysIso(today, -7);
  const last30From = addDaysIso(today, -30);
  const thisMonth = currentMonthRange();
  const activePreset =
    dateFrom === last7From && dateTo === today
      ? "7d"
      : dateFrom === last30From && dateTo === today
        ? "30d"
        : dateFrom === thisMonth.from && dateTo === thisMonth.to
          ? "month"
          : null;

  function applyPreset(preset: "7d" | "30d" | "month") {
    if (preset === "7d") {
      setDateFrom(last7From);
      setDateTo(today);
    } else if (preset === "30d") {
      setDateFrom(last30From);
      setDateTo(today);
    } else {
      setDateFrom(thisMonth.from);
      setDateTo(thisMonth.to);
    }
    setOffset(0);
  }

  function switchStatus(next: FreightDeliveryQueueFilterStatus) {
    setStatusFilter(next);
    setOffset(0);
  }

  const totalPending = page?.total_pendentes ?? 0;
  const totalLaunched = page?.total_lancados ?? 0;
  const totalAll = totalPending + totalLaunched;
  const items = page?.items ?? [];
  const totalVisible = page?.total ?? 0;
  const rangeStart = totalVisible === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + items.length, totalVisible);

  return (
    <section className={cx(styles, "queue-shell")} aria-label="Fila de entregas confirmadas pelo Suporte">
      <div className={cx(styles, "summary-tabs")} role="tablist" aria-label="Filtrar por situação do frete">
        <button
          type="button"
          role="tab"
          aria-selected={statusFilter === "PENDENTE"}
          className={cx(styles, "summary-tab", "tab-pending", statusFilter === "PENDENTE" ? "tab-active" : "")}
          onClick={() => switchStatus("PENDENTE")}
        >
          <span className={cx(styles, "tab-label")}>Aguardando frete</span>
          <strong className={cx(styles, "tab-value")}>
            {page ? totalPending.toLocaleString("pt-BR") : "—"}
          </strong>
          <small>Entregas confirmadas pelo Suporte prontas para completar</small>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={statusFilter === "LANCADO"}
          className={cx(styles, "summary-tab", "tab-launched", statusFilter === "LANCADO" ? "tab-active" : "")}
          onClick={() => switchStatus("LANCADO")}
        >
          <span className={cx(styles, "tab-label")}>Já lançados</span>
          <strong className={cx(styles, "tab-value")}>
            {page ? totalLaunched.toLocaleString("pt-BR") : "—"}
          </strong>
          <small>Entregas que já possuem frete registrado na data</small>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={statusFilter === "TODOS"}
          className={cx(styles, "summary-tab", "tab-all", statusFilter === "TODOS" ? "tab-active" : "")}
          onClick={() => switchStatus("TODOS")}
        >
          <span className={cx(styles, "tab-label")}>Todos no período</span>
          <strong className={cx(styles, "tab-value")}>
            {page ? totalAll.toLocaleString("pt-BR") : "—"}
          </strong>
          <small>Agregados e transportadoras no intervalo filtrado</small>
        </button>
      </div>

      <div className={cx(styles, "filters-card")}>
        <div className={cx(styles, "filters-top")}>
          <div className={cx(styles, "period-presets")} role="group" aria-label="Atalhos de período">
            <span className={cx(styles, "presets-label")}>Período:</span>
            <button
              type="button"
              className={cx(styles, "preset-btn", activePreset === "7d" ? "preset-btn-active" : "")}
              onClick={() => applyPreset("7d")}
            >
              Últimos 7 dias
            </button>
            <button
              type="button"
              className={cx(styles, "preset-btn", activePreset === "30d" ? "preset-btn-active" : "")}
              onClick={() => applyPreset("30d")}
            >
              Últimos 30 dias
            </button>
            <button
              type="button"
              className={cx(styles, "preset-btn", activePreset === "month" ? "preset-btn-active" : "")}
              onClick={() => applyPreset("month")}
            >
              Este mês
            </button>
          </div>
          <button
            type="button"
            className={cx(styles, "refresh-btn")}
            onClick={() => setManualReload((value) => value + 1)}
            disabled={loading}
          >
            {loading ? "Atualizando..." : "Atualizar fila"}
          </button>
        </div>

        <div className={cx(styles, "filters-grid")}>
          <label className={cx(styles, commonStyles, "filter-control")} htmlFor={dateFromId}>
            Data inicial
            <input
              id={dateFromId}
              type="date"
              value={dateFrom}
              onChange={(event) => {
                setDateFrom(event.target.value);
                setOffset(0);
              }}
            />
          </label>
          <label className={cx(styles, commonStyles, "filter-control")} htmlFor={dateToId}>
            Data final
            <input
              id={dateToId}
              type="date"
              value={dateTo}
              onChange={(event) => {
                setDateTo(event.target.value);
                setOffset(0);
              }}
            />
          </label>
          <label className={cx(styles, commonStyles, "filter-control")} htmlFor={transportId}>
            Modalidade
            <select
              id={transportId}
              value={transportType}
              onChange={(event) => {
                setTransportType(event.target.value as FreightTransportType | "TODOS");
                setOffset(0);
              }}
            >
              <option value="TODOS">Todas as modalidades</option>
              <option value="AGREGADO">Agregados CD</option>
              <option value="TRANSPORTADORA">Transportadoras independentes</option>
            </select>
          </label>
          <label className={cx(styles, commonStyles, "filter-control")} htmlFor={sortId}>
            Ordenar por
            <select
              id={sortId}
              value={sortOrder}
              onChange={(event) => {
                setSortOrder(event.target.value as FreightDeliveryQueueSort);
                setOffset(0);
              }}
            >
              <option value="lancamento_desc">Lançamento (mais recente)</option>
              <option value="lancamento_asc">Lançamento (mais antigo)</option>
              <option value="data_desc">Data do serviço (mais nova)</option>
              <option value="data_asc">Data do serviço (mais antiga)</option>
            </select>
          </label>
          <label className={cx(styles, commonStyles, "filter-control")} htmlFor={searchId}>
            Buscar
            <input
              id={searchId}
              type="search"
              placeholder="Motorista, transportadora ou rota"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
            />
          </label>
        </div>
      </div>

      {error && (
        <div className={cx(styles, commonStyles, "notice notice-error", "queue-error")} role="alert">
          <span>{error}</span>
          <button
            type="button"
            className={cx(styles, commonStyles, "button button-secondary")}
            onClick={() => setManualReload((value) => value + 1)}
          >
            Tentar novamente
          </button>
        </div>
      )}

      {loading && !page ? (
        <div className={cx(styles, commonStyles, "loading-card")}>
          <span className={cx(styles, commonStyles, "spinner spinner-green")} />
          Carregando entregas confirmadas pelo Suporte...
        </div>
      ) : !error && items.length === 0 ? (
        <div className={cx(styles, "empty-card")}>
          <h2>
            {statusFilter === "PENDENTE" && totalLaunched > 0
              ? "Nenhuma entrega aguardando frete neste período"
              : "Nenhuma entrega encontrada com esses filtros"}
          </h2>
          <p>
            {statusFilter === "PENDENTE" && totalLaunched > 0
              ? `As ${totalLaunched.toLocaleString("pt-BR")} entregas terceirizadas confirmadas pelo Suporte no período já possuem frete lançado.`
              : "Ajuste o período ou os filtros acima para consultar outras entregas confirmadas pelo Suporte, ou faça um lançamento avulso."}
          </p>
          <div className={cx(styles, "empty-actions")}>
            {statusFilter === "PENDENTE" && totalLaunched > 0 && (
              <button
                type="button"
                className={cx(styles, commonStyles, "button button-secondary")}
                onClick={() => switchStatus("LANCADO")}
              >
                Ver já lançados ({totalLaunched})
              </button>
            )}
            {activePreset !== "30d" && (
              <button
                type="button"
                className={cx(styles, commonStyles, "button button-secondary")}
                onClick={() => applyPreset("30d")}
              >
                Últimos 30 dias
              </button>
            )}
            <button
              type="button"
              className={cx(styles, commonStyles, "button button-primary")}
              onClick={onOpenManual}
            >
              Novo frete avulso
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className={cx(styles, "list-header")}>
            <span>
              {statusFilter === "PENDENTE"
                ? "Clique em uma entrega abaixo para abrir o formulário pré-preenchido e completar os dados do frete."
                : statusFilter === "LANCADO"
                  ? "Entregas com frete já lançado. Clique para editar ou registrar outro frete na mesma data."
                  : "Todas as entregas terceirizadas confirmadas pelo Suporte no período."}
            </span>
            <strong>
              {totalVisible === 1
                ? "1 serviço"
                : `${totalVisible.toLocaleString("pt-BR")} serviços`}
            </strong>
          </div>

          <div className={cx(styles, "queue-list", loading ? "queue-list-refreshing" : "")}>
            {items.map((item) => {
              const cal = calendarParts(item.data_servico);
              const tone = modalityTone(item);
              const isPending = item.status_lancamento === "PENDENTE";
              const parsedWeight = numericValue(item.peso_total_kg);
              const hasWeight = parsedWeight !== null && parsedWeight > 0;
              const missingHint = missingFieldsSummary(item);
              const launchedAtLabel = formatLaunchTimestamp(item.ultima_atualizacao_em);

              function handleCardClick() {
                if (isPending) {
                  onSelectDelivery(item);
                } else if (canViewFreights && item.codigo_frete_principal) {
                  onEditFreight(item.codigo_frete_principal);
                } else {
                  onSelectDelivery(item);
                }
              }

              return (
                <article
                  key={item.chave_item}
                  className={cx(styles, "queue-row", isPending ? "row-pending" : "row-launched")}
                  onClick={handleCardClick}
                >
                  <div className={cx(styles, "date-box")} aria-label={`Data do serviço ${item.data_servico}`}>
                    <span className={cx(styles, "date-weekday")}>{cal.weekday}</span>
                    <strong className={cx(styles, "date-day")}>{cal.day}</strong>
                    <span className={cx(styles, "date-month")}>{cal.monthYear}</span>
                  </div>

                  <div className={cx(styles, "driver-block")}>
                    <div className={cx(styles, "driver-title-row")}>
                      <h3 className={cx(styles, "driver-name")}>{item.nome_motorista}</h3>
                      <span className={cx(styles, "modality-tag", `tag-${tone}`)}>
                        {modalityLabel(item)}
                      </span>
                    </div>
                    <p className={cx(styles, "driver-meta")}>
                      <span>
                        Suporte · {item.quantidade_registros}{" "}
                        {item.quantidade_registros === 1 ? "lançamento" : "lançamentos"}
                      </span>
                      {launchedAtLabel && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>Lançado em {launchedAtLabel}</span>
                        </>
                      )}
                    </p>
                  </div>

                  <div className={cx(styles, "route-block")}>
                    <div className={cx(styles, "route-headline")}>
                      <strong>{item.rota_cidade}</strong>
                      {item.cidades.length > 1 && (
                        <small>({item.cidades.length} cidades)</small>
                      )}
                    </div>

                    <div className={cx(styles, "metrics-row")}>
                      <span className={cx(styles, "metric-item")}>
                        <strong>{item.quantidade_entregas.toLocaleString("pt-BR")}</strong>{" "}
                        {item.quantidade_entregas === 1 ? "entrega" : "entregas"}
                      </span>

                      <span className={cx(styles, "metric-item", hasWeight ? "" : "metric-warn")}>
                        {hasWeight ? (
                          <>
                            <strong>{formatNumber(item.peso_total_kg)} kg</strong>
                            {!item.peso_completo && " (parcial)"}
                          </>
                        ) : (
                          "Peso não informado"
                        )}
                      </span>

                      {item.quantidade_avarias > 0 && (
                        <span className={cx(styles, "metric-item", "metric-danger")}>
                          <strong>{item.quantidade_avarias}</strong>{" "}
                          {item.quantidade_avarias === 1 ? "avaria" : "avarias"}
                        </span>
                      )}

                      {item.quantidade_nao_realizadas > 0 && (
                        <span className={cx(styles, "metric-item", "metric-muted")}>
                          {item.quantidade_nao_realizadas} não real.
                        </span>
                      )}
                    </div>
                  </div>

                  <div
                    className={cx(styles, "action-block")}
                    onClick={(event) => event.stopPropagation()}
                  >
                    {isPending ? (
                      <>
                        <span className={cx(styles, "missing-note")} title={`Falta informar: ${missingHint}`}>
                          Falta: {missingHint}
                        </span>
                        <button
                          type="button"
                          className={cx(styles, commonStyles, "button button-primary", "row-cta-primary")}
                          onClick={() => onSelectDelivery(item)}
                        >
                          Completar frete
                        </button>
                      </>
                    ) : (
                      <>
                        <div className={cx(styles, "launched-summary")}>
                          <span className={cx(styles, "launched-badge")}>Lançado</span>
                          {item.valor_frete_pago_principal !== null && (
                            <strong>{formatMoney(item.valor_frete_pago_principal)}</strong>
                          )}
                          {item.quantidade_fretes_lancados > 1 && (
                            <small>{item.quantidade_fretes_lancados} fretes</small>
                          )}
                        </div>
                        <div className={cx(styles, "launched-actions")}>
                          {canViewFreights && item.codigo_frete_principal && (
                            <button
                              type="button"
                              className={cx(styles, commonStyles, "button button-secondary", "row-cta-secondary")}
                              onClick={() => onEditFreight(item.codigo_frete_principal!)}
                            >
                              Editar frete
                            </button>
                          )}
                          <button
                            type="button"
                            className={cx(styles, "row-cta-link")}
                            onClick={() => onSelectDelivery(item)}
                            title="Registrar outro frete para este motorista nesta data"
                          >
                            + Outro frete
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>

          {totalVisible > PAGE_LIMIT && (
            <footer className={cx(styles, "pagination-bar")}>
              <span>
                Exibindo <strong>{rangeStart}–{rangeEnd}</strong> de{" "}
                <strong>{totalVisible.toLocaleString("pt-BR")}</strong> serviços
              </span>
              <div className={cx(styles, "pagination-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  disabled={offset === 0 || loading}
                  onClick={() => setOffset((current) => Math.max(0, current - PAGE_LIMIT))}
                >
                  Anterior
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  disabled={offset + PAGE_LIMIT >= totalVisible || loading}
                  onClick={() => setOffset((current) => current + PAGE_LIMIT)}
                >
                  Próxima
                </button>
              </div>
            </footer>
          )}
        </>
      )}
    </section>
  );
}
