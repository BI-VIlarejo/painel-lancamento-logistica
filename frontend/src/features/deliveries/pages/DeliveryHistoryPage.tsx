/**
 * Página de histórico e conferência de Entregas e Coletas (`/historico`).
 *
 * Oferece filtros por período, loja, motorista, motivo e situação, visualização de
 * detalhes e eventos, início de revisão de correção, cancelamento, importação CSV e XLSX.
 */

import styles from "./DeliveryHistoryPage.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { useEffect, useRef, useState } from "react";
import { deliveriesApi } from "../api";
import { catalogsApi } from "../../catalogs/api";
import { DeliveryCsvImportDialog } from "../components/DeliveryCsvImportDialog";
import { messageFromApiError } from "../../../shared/api/apiError";
import { parseUtcTimestamp } from "../../../shared/dateTime";
import { deliveryTransportLabel, nonDeliveryReasonGroupLabel, nonDeliveryReasonGroups } from "../classifications";
import { feedbackApi } from "../../feedback/api";
import type { FeedbackItem, FeedbackType } from "../../feedback/types";
import type { DeliveryTransportType, NonDeliveryReasonGroup } from "../classifications";
import type { DeliveryEvent, DeliveryHistoryFilters, DeliveryHistorySort, DeliveryItemResponse, DeliveryLaunchDetail, DeliveryLaunchSummary, DeliveryStatus, LocalityCatalogItem, NonDeliveryReasonCatalogItem, PersonCatalogItem } from "../types";

type DeliveryHistoryPageProps = { onNavigate: (path: string) => void; canCreate: boolean; canEditDraft: boolean; canCorrect: boolean; canCancel: boolean; canViewFeedback: boolean; currentUserId: number };
const pageSizeOptions = [10, 25, 50, 100] as const;
const percentageFormat = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });
const weightFormat = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 });

const statusLabels: Record<DeliveryStatus, string> = {
  RASCUNHO: "Rascunho",
  ENVIADA: "Lançada",
  EM_REVISAO: "Em revisão (fluxo anterior)",
  DEVOLVIDA: "Devolvida (fluxo anterior)",
  APROVADA: "Aprovada (fluxo anterior)",
  CANCELADA: "Cancelada",
};

function formatDate(value: string): string {
  if (!value) return "—";
  const date = new Date(`${value.slice(0, 10)}T12:00:00`);
  return new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short", year: "numeric" }).format(date);
}

function formatDateTime(value: string): string {
  return new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(parseUtcTimestamp(value));
}

function operationName(item: DeliveryItemResponse): string {
  return item.tipo_operacao === "COLETA" ? "Coleta" : "Entrega";
}

function otifValue(item: DeliveryItemResponse): number | null {
  const legacyCollection = item.tipo_operacao === "COLETA";
  const deliveryCompleted = legacyCollection ? 0 : item.quantidade_realizada;
  const deliveryNotCompleted = legacyCollection ? 0 : item.quantidade_nao_realizada;
  const collectionCompleted = item.quantidade_coleta_realizada ?? (legacyCollection ? item.quantidade_realizada : 0);
  const collectionNotCompleted = item.quantidade_coleta_nao_realizada ?? (legacyCollection ? item.quantidade_nao_realizada : 0);
  const total = deliveryCompleted + deliveryNotCompleted + collectionCompleted + collectionNotCompleted;
  if (!total) return null;
  return (deliveryNotCompleted + collectionNotCompleted) / total * 100;
}

function itemQuantities(item: DeliveryItemResponse) {
  const legacyCollection = item.tipo_operacao === "COLETA";
  return {
    entregasRealizadas: legacyCollection ? 0 : item.quantidade_realizada,
    entregasNaoRealizadas: legacyCollection ? 0 : item.quantidade_nao_realizada,
    coletasRealizadas: item.quantidade_coleta_realizada ?? (legacyCollection ? item.quantidade_realizada : 0),
    coletasNaoRealizadas: item.quantidade_coleta_nao_realizada ?? (legacyCollection ? item.quantidade_nao_realizada : 0),
  };
}

function rateText(value: number): string {
  return `${percentageFormat.format(value)}%`;
}

function weightText(value: DeliveryItemResponse["peso_total_kg"]): string {
  if (value === null || value === undefined || String(value).trim() === "") return "—";
  const parsed = Number(String(value).replace(",", "."));
  return Number.isFinite(parsed) ? `${weightFormat.format(parsed)} kg` : "—";
}

function statusClass(status: DeliveryStatus): string {
  return `status-pill status-${status.toLowerCase()}`;
}

function teamDescription(item: DeliveryItemResponse): string {
  const driver = item.participantes.find((person) => person.papel_participante === "MOTORISTA");
  const helpers = item.participantes.filter((person) => person.papel_participante === "AJUDANTE");
  return [driver ? `Motorista: ${driver.nome_exibicao}` : "Motorista não informado", helpers.length ? `Ajudantes: ${helpers.map((person) => person.nome_exibicao).join(", ")}` : "Sem ajudantes"].join("; ");
}

function deliveryTypeDescription(item: DeliveryItemResponse): string {
  const types = new Set(item.participantes
    .map((person) => person.tipo_transporte_entrega)
    .filter((type): type is DeliveryTransportType => type !== null));
  if (types.size > 1) return "Equipe mista";
  if (item.participantes.some((person) => person.tipo_transporte_entrega === null)) return "Sem classificação";
  const singleType = [...types][0];
  if (singleType !== "TERCEIRIZADA") return deliveryTransportLabel(singleType);
  const driver = item.participantes.find((person) => person.papel_participante === "MOTORISTA");
  if (driver?.modalidade_terceirizada === "AGREGADO") return "Terceirizada · Agregado";
  if (driver?.modalidade_terceirizada === "TRANSPORTADORA_INDEPENDENTE") {
    if (driver.codigo_transportadora_independente === "PAULO_CRUZ") return "Terceirizada · Paulo Cruz";
    if (driver.codigo_transportadora_independente === "JUST_IN_TIME") return "Terceirizada · JUST IN TIME";
    return "Terceirizada · Transportadora";
  }
  return "Terceirizada · Sem modalidade";
}

function reasonDescription(item: DeliveryItemResponse): string {
  return item.motivos.length
    ? item.motivos.map((reason) => `${reason.tipo_operacao === "COLETA" ? "Coleta" : "Entrega"}: ${reason.descricao_motivo} [${nonDeliveryReasonGroupLabel(reason.grupo_motivo)}]`).join("; ")
    : "Sem ocorrências";
}

function itemMatchesFilters(
  item: DeliveryItemResponse,
  filters: Pick<DeliveryHistoryFilters, "id_localidade" | "id_motorista" | "id_motivo_nao_entrega" | "grupo_motivo" | "tipo_operacao" | "data_de" | "data_ate"> & { codigo_motorista?: string },
): boolean {
  if (filters.id_localidade !== undefined && item.id_localidade !== filters.id_localidade) return false;
  if (filters.data_de && item.data_entrega < filters.data_de) return false;
  if (filters.data_ate && item.data_entrega > filters.data_ate) return false;
  if (filters.id_motorista !== undefined && !item.participantes.some((person) =>
    person.papel_participante === "MOTORISTA"
    && (person.id_pessoa === filters.id_motorista
      || (filters.codigo_motorista !== undefined && person.codigo_pessoa === filters.codigo_motorista)),
  )) return false;
  if ((filters.id_motivo_nao_entrega !== undefined || filters.grupo_motivo) && !item.motivos.some((reason) =>
    (filters.id_motivo_nao_entrega === undefined || reason.id_motivo_nao_entrega === filters.id_motivo_nao_entrega)
    && (!filters.grupo_motivo || reason.grupo_motivo === filters.grupo_motivo)
    && (!filters.tipo_operacao || reason.tipo_operacao === filters.tipo_operacao)
  )) return false;
  const quantities = itemQuantities(item);
  if (filters.tipo_operacao === "ENTREGA" && quantities.entregasRealizadas + quantities.entregasNaoRealizadas === 0) return false;
  if (filters.tipo_operacao === "COLETA" && quantities.coletasRealizadas + quantities.coletasNaoRealizadas === 0) return false;
  return true;
}

function reasonObservationDescription(item: DeliveryItemResponse): string {
  return item.motivos
    .flatMap((reason) => {
      const observation = reason.observacao?.trim();
      return observation ? [`${reason.tipo_operacao === "COLETA" ? "Coleta" : "Entrega"} · ${reason.descricao_motivo}: ${observation}`] : [];
    })
    .join("; ");
}

type DeliveryCountDetail = {
  codigo_item_lancamento: string;
  tipo_operacao: "ENTREGA" | "COLETA";
  estado_quantidade: "REALIZADA" | "NAO_REALIZADA";
};

type FeedbackDetailSelection = {
  codigo_item_lancamento: string;
  tipo: FeedbackType;
};

function CountDetailButton({ quantity, tipo_operacao, estado_quantidade, loading, onSelect }: { quantity: number; tipo_operacao: DeliveryCountDetail["tipo_operacao"]; estado_quantidade: DeliveryCountDetail["estado_quantidade"]; loading: boolean; onSelect: (selection: Omit<DeliveryCountDetail, "codigo_item_lancamento">) => void }) {
  const operationLabel = tipo_operacao === "ENTREGA" ? "entregas" : "coletas";
  const stateLabel = estado_quantidade === "REALIZADA" ? "realizadas" : "não realizadas";
  return <button className={cx(styles, commonStyles, `table-count table-count-button${estado_quantidade === "REALIZADA" ? " count-positive" : quantity > 0 ? " count-muted" : ""}`)} type="button" aria-label={`Abrir detalhe de ${quantity} ${operationLabel} ${stateLabel}`} disabled={loading || quantity === 0} onClick={() => onSelect({ tipo_operacao, estado_quantidade })}>{quantity.toLocaleString("pt-BR")}</button>;
}

function FeedbackCountButton({ quantity, type, loading, onSelect }: { quantity: number; type: FeedbackType; loading: boolean; onSelect: () => void }) {
  const label = type === "RECLAMACAO" ? "reclamações" : "elogios";
  return <button className={cx(styles, commonStyles, `table-count-button ${type === "RECLAMACAO" ? "feedback-count-complaint" : "feedback-count-praise"}`)} type="button" aria-label={`Abrir ${quantity} ${label}`} disabled={loading || quantity === 0} onClick={onSelect}>{quantity.toLocaleString("pt-BR")}</button>;
}

function DetailDialog({ detail, events, countDetail, feedbackDetail, feedbackItems, onClose, onEdit, onCorrect, onCancel }: { detail: DeliveryLaunchDetail; events: DeliveryEvent[]; countDetail: DeliveryCountDetail | null; feedbackDetail: FeedbackDetailSelection | null; feedbackItems: FeedbackItem[]; onClose: () => void; onEdit?: () => void; onCorrect?: () => void; onCancel?: () => void }) {
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeButton.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <div className={cx(styles, commonStyles, "dialog-backdrop")} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className={cx(styles, commonStyles, "detail-dialog")} role="dialog" aria-modal="true" aria-labelledby="detail-title">
        <div className={cx(styles, commonStyles, "dialog-heading")}>
          <div><p className={cx(styles, commonStyles, "eyebrow")}>{countDetail || feedbackDetail ? "DETALHE ESPECÍFICO DO LANÇAMENTO" : "DETALHES DO LANÇAMENTO"}</p><h2 id="detail-title">{detail.nome_setor} <span>· Versão {detail.numero_revisao}</span></h2></div>
          <button ref={closeButton} className={cx(styles, commonStyles, "icon-button dialog-close")} type="button" aria-label="Fechar detalhes" onClick={onClose}>×</button>
        </div>
        <div className={cx(styles, commonStyles, "dialog-meta")}><span className={cx(styles, commonStyles, statusClass(detail.estado))}><i />{statusLabels[detail.estado]}</span><span className={cx(styles, commonStyles, "detail-launch-code")}>Código · {detail.codigo_lancamento}</span><span>Criado em {formatDateTime(detail.criado_em)}</span></div>
        <section className={cx(styles, commonStyles, "detail-audit")} aria-label="Histórico de alterações">
          <h3>Histórico de alterações</h3>
          {events.length ? <ol>{events.map((event) => <li key={event.id_evento}>
            <strong>Versão {event.numero_revisao} · {event.tipo_evento.replaceAll("_", " ").toLocaleLowerCase("pt-BR")}</strong>
            <time dateTime={event.ocorrido_em}>{formatDateTime(event.ocorrido_em)}</time>
            {event.comentario && <p>{event.comentario}</p>}
          </li>)}</ol> : <p>Nenhum evento disponível.</p>}
        </section>
        <div className={cx(styles, commonStyles, "detail-items")}>
          {detail.itens.filter((item) => (!countDetail || item.codigo_item_lancamento === countDetail.codigo_item_lancamento) && (!feedbackDetail || item.codigo_item_lancamento === feedbackDetail.codigo_item_lancamento)).map((item, index) => (
            <article className={cx(styles, commonStyles, "detail-item")} key={item.codigo_item_lancamento}>
              <div className={cx(styles, commonStyles, "detail-item-heading")}><span className={cx(styles, commonStyles, "delivery-index")}>{String(index + 1).padStart(2, "0")}</span><div><strong>Registro · {item.nome_localidade}</strong><small>{formatDate(item.data_entrega)}</small></div></div>
              {feedbackDetail ? <div className={cx(styles, commonStyles, "detail-feedback-list")}>
                <div className={cx(styles, commonStyles, "detail-count-summary")}><strong>{feedbackDetail.tipo === "RECLAMACAO" ? "Reclamações" : "Elogios"} recebidos · {feedbackItems.filter((feedback) => feedback.tipo === feedbackDetail.tipo).length}</strong><p>Manifestações vinculadas a esta entrega. O código do cliente e o relato ficam disponíveis conforme sua permissão de consulta.</p></div>
                {feedbackItems.filter((feedback) => feedback.tipo === feedbackDetail.tipo).length
                  ? feedbackItems.filter((feedback) => feedback.tipo === feedbackDetail.tipo).map((feedback) => <article className={cx(styles, commonStyles, "detail-feedback-item")} key={feedback.id_feedback}>
                    <div><strong>{feedback.tipo === "RECLAMACAO" ? "Reclamação" : "Elogio"}</strong><time dateTime={feedback.data_feedback}>{formatDate(feedback.data_feedback)}</time></div>
                    <span>Código do cliente: {feedback.identificador_cliente || "Não informado"}</span>
                    <p>{feedback.relato}</p>
                  </article>)
                  : <p className={cx(styles, commonStyles, "detail-feedback-empty")}>Nenhuma manifestação deste tipo foi registrada para esta entrega.</p>}
              </div> : countDetail ? (() => {
                const q = itemQuantities(item);
                const quantity = countDetail.tipo_operacao === "ENTREGA"
                  ? countDetail.estado_quantidade === "REALIZADA" ? q.entregasRealizadas : q.entregasNaoRealizadas
                  : countDetail.estado_quantidade === "REALIZADA" ? q.coletasRealizadas : q.coletasNaoRealizadas;
                const operationReasons = item.motivos.filter((reason) => reason.tipo_operacao === countDetail.tipo_operacao);
                const operationLabel = countDetail.tipo_operacao === "ENTREGA" ? "entregas" : "coletas";
                const stateLabel = countDetail.estado_quantidade === "REALIZADA" ? "realizadas" : "não realizadas";
                return <>
                  <div className={cx(styles, commonStyles, "detail-count-summary")}><strong>{quantity.toLocaleString("pt-BR")} {operationLabel} {stateLabel}</strong><p>{countDetail.estado_quantidade === "REALIZADA" ? "O lançamento registra o total coletivo da equipe; não há uma linha individual por entrega ou coleta realizada." : "As ocorrências são registradas por operação e aparecem abaixo junto com a equipe responsável."}</p></div>
                  {countDetail.estado_quantidade === "NAO_REALIZADA" && <div className={cx(styles, commonStyles, "detail-reasons")}><span>Ocorrências desta operação</span>{operationReasons.length ? operationReasons.map((reason, reasonIndex) => <div className={cx(styles, commonStyles, "detail-reason")} key={`${reason.id_motivo_nao_entrega}-${reasonIndex}`}><span>{reason.descricao_motivo} · {nonDeliveryReasonGroupLabel(reason.grupo_motivo)} · {reason.quantidade.toLocaleString("pt-BR")}</span><small>Código do cliente: {reason.codigo_cliente || "Não informado"}</small>{reason.observacao && <small>Observação: {reason.observacao}</small>}</div>) : <p>Este registro não tem ocorrências detalhadas para a quantidade selecionada.</p>}</div>}
                  <div className={cx(styles, commonStyles, "detail-team")}><span>Equipe responsável · {deliveryTypeDescription(item)}</span><span>{teamDescription(item)}</span></div>
                </>;
              })() : <>
                {(() => { const q = itemQuantities(item); return <div className={cx(styles, commonStyles, "detail-metrics")}><div><strong>{q.entregasRealizadas}</strong><span>entregas realizadas</span></div><div><strong>{q.entregasNaoRealizadas}</strong><span>entregas não realizadas</span></div><div><strong>{q.coletasRealizadas}</strong><span>coletas realizadas</span></div><div><strong>{q.coletasNaoRealizadas}</strong><span>coletas não realizadas</span></div><div><strong>{weightText(item.peso_total_kg)}</strong><span>peso total das entregas</span></div></div>; })()}
                {(() => { const otif = otifValue(item); const q = itemQuantities(item); const notCompleted = q.entregasNaoRealizadas + q.coletasNaoRealizadas; const total = q.entregasRealizadas + q.entregasNaoRealizadas + q.coletasRealizadas + q.coletasNaoRealizadas; return <div className={cx(styles, commonStyles, "detail-otif")}><strong>OTIF combinado</strong>{otif === null ? <span>Sem entregas ou coletas registradas para calcular</span> : <span>{rateText(otif)} · {notCompleted.toLocaleString("pt-BR")} não realizadas de {total.toLocaleString("pt-BR")}</span>}</div>; })()}
                <div className={cx(styles, commonStyles, "detail-team")}><span>Equipe · {deliveryTypeDescription(item)}</span>{item.participantes.map((person) => <span className={cx(styles, commonStyles, "team-chip")} key={`${person.id_pessoa}-${person.papel_participante}`}>{person.nome_exibicao}<small>{person.papel_participante === "MOTORISTA" ? "Motorista" : "Ajudante"} · {deliveryTransportLabel(person.tipo_transporte_entrega)}</small></span>)}</div>
                {item.motivos.length > 0 && <div className={cx(styles, commonStyles, "detail-reasons")}><span>Motivo, código do cliente e observação de cada item não realizado</span>{item.motivos.map((reason, reasonIndex) => <div className={cx(styles, commonStyles, "detail-reason")} key={`${reason.id_motivo_nao_entrega}-${reasonIndex}`}><span>{reason.tipo_operacao === "COLETA" ? "Coleta" : "Entrega"} · {reason.descricao_motivo} · {nonDeliveryReasonGroupLabel(reason.grupo_motivo)}</span><small>Código do cliente: {reason.codigo_cliente || "Não informado"}</small>{reason.observacao && <small>Observação: {reason.observacao}</small>}</div>)}</div>}
                {item.observacao && <p className={cx(styles, commonStyles, "detail-observation")}><strong>Observação geral (registro antigo):</strong> {item.observacao}</p>}
              </>}
            </article>
          ))}
        </div>
        <div className={cx(styles, commonStyles, "dialog-footer")}><span>{onEdit || onCorrect ? "O lançamento pode ser editado pelo histórico." : "Este registro está em modo de consulta."}</span><div className={cx(styles, commonStyles, "dialog-actions")}>{onEdit && <button className={cx(styles, commonStyles, "button button-primary")} type="button" onClick={onEdit}>Editar lançamento</button>}{onCorrect && <button className={cx(styles, commonStyles, "button button-primary")} type="button" onClick={onCorrect}>Editar lançamento</button>}{onCancel && <button className={cx(styles, commonStyles, "button button-secondary table-action-danger")} type="button" onClick={onCancel}>Cancelar lançamento</button>}<button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={onClose}>Fechar</button></div></div>
      </section>
    </div>
  );
}

export function DeliveryHistoryPage({ onNavigate, canCreate, canEditDraft, canCorrect, canCancel, canViewFeedback, currentUserId }: DeliveryHistoryPageProps) {
  const [items, setItems] = useState<DeliveryLaunchSummary[]>([]);
  const [localities, setLocalities] = useState<LocalityCatalogItem[]>([]);
  const [drivers, setDrivers] = useState<PersonCatalogItem[]>([]);
  const [reasons, setReasons] = useState<NonDeliveryReasonCatalogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState<DeliveryStatus | "TODOS" | "LANÇADO">("TODOS");
  const [localityId, setLocalityId] = useState("");
  const [driverId, setDriverId] = useState("");
  const [reasonGroup, setReasonGroup] = useState<NonDeliveryReasonGroup | "">("");
  const [reasonId, setReasonId] = useState("");
  const [operation, setOperation] = useState<"" | "ENTREGA" | "COLETA">("");
  const [mineOnly, setMineOnly] = useState(false);
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [sortOrder, setSortOrder] = useState<DeliveryHistorySort>("data_desc");
  const [offset, setOffset] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [loading, setLoading] = useState(true);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<DeliveryLaunchDetail | null>(null);
  const [selectedCountDetail, setSelectedCountDetail] = useState<DeliveryCountDetail | null>(null);
  const [selectedFeedbackDetail, setSelectedFeedbackDetail] = useState<FeedbackDetailSelection | null>(null);
  const [selectedFeedbackItems, setSelectedFeedbackItems] = useState<FeedbackItem[]>([]);
  const [selectedEvents, setSelectedEvents] = useState<DeliveryEvent[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [discardingId, setDiscardingId] = useState<string | null>(null);
  const [failedDetail, setFailedDetail] = useState<DeliveryLaunchSummary | null>(null);
  const [notice, setNotice] = useState("");
  const [localitiesLoading, setLocalitiesLoading] = useState(true);
  const [localitiesError, setLocalitiesError] = useState("");
  const [filterCatalogsLoading, setFilterCatalogsLoading] = useState(true);
  const [filterCatalogsError, setFilterCatalogsError] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [advancedFiltersOpen, setAdvancedFiltersOpen] = useState(false);

  useEffect(() => {
    const messageType = window.sessionStorage.getItem("lancamento-logistica:show-saved-message");
    if (messageType) {
      setNotice(messageType === "launched" || messageType === "submitted" ? "Lançamento registrado e já disponível nos indicadores." : messageType === "updated" ? "Rascunho atualizado." : "Rascunho salvo. Você pode consultá-lo nesta lista.");
      window.sessionStorage.removeItem("lancamento-logistica:show-saved-message");
    }
  }, []);

  useEffect(() => {
    let active = true;
    void catalogsApi.localities()
      .then((page) => { if (active) setLocalities(page.items); })
      .catch((loadError: unknown) => { if (active) setLocalitiesError(messageFromApiError(loadError)); })
      .finally(() => { if (active) setLocalitiesLoading(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([catalogsApi.people("MOTORISTA"), catalogsApi.reasons()])
      .then(([driverPage, reasonPage]) => {
        if (!active) return;
        setDrivers(driverPage.items);
        setReasons(reasonPage.items);
        setFilterCatalogsError("");
      })
      .catch((loadError: unknown) => { if (active) setFilterCatalogsError(messageFromApiError(loadError)); })
      .finally(() => { if (active) setFilterCatalogsLoading(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    setFailedDetail(null);
    void deliveriesApi.list({ estado: status, id_localidade: localityId ? Number(localityId) : undefined, id_motorista: driverId ? Number(driverId) : undefined, id_motivo_nao_entrega: reasonId ? Number(reasonId) : undefined, grupo_motivo: reasonGroup || undefined, tipo_operacao: operation || undefined, criado_por: mineOnly ? currentUserId : undefined, data_de: fromDate || undefined, data_ate: toDate || undefined, ordenacao: sortOrder, limit: pageSize, offset })
      .then((page) => {
        if (!active) return;
        setItems(page.items);
        setTotal(page.total);
      })
      .catch((loadError: unknown) => {
        if (active) setError(messageFromApiError(loadError));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [status, localityId, driverId, reasonGroup, reasonId, operation, mineOnly, currentUserId, fromDate, toDate, sortOrder, pageSize, offset, reloadVersion]);

  const activeFilterCount = [localityId, driverId, reasonGroup, reasonId, operation, mineOnly, fromDate, toDate].filter(Boolean).length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const currentPage = Math.floor(offset / pageSize) + 1;
  const selectedDriverCode = driverId
    ? drivers.find((driver) => String(driver.id_pessoa) === driverId)?.codigo_pessoa
    : undefined;
  const selectedItemFilters = {
    id_localidade: localityId ? Number(localityId) : undefined,
    id_motorista: driverId ? Number(driverId) : undefined,
    codigo_motorista: selectedDriverCode,
    id_motivo_nao_entrega: reasonId ? Number(reasonId) : undefined,
    grupo_motivo: reasonGroup || undefined,
    tipo_operacao: operation || undefined,
    data_de: fromDate || undefined,
    data_ate: toDate || undefined,
  } as const;
  const visibleRows = items
    .flatMap((launch) => launch.itens
      .filter((delivery) => itemMatchesFilters(delivery, selectedItemFilters))
      .map((delivery) => ({ launch, delivery })))
    .sort((left, right) => {
      if (sortOrder === "data_desc") {
        return right.delivery.data_entrega.localeCompare(left.delivery.data_entrega)
          || right.launch.criado_em.localeCompare(left.launch.criado_em);
      }
      if (sortOrder === "data_asc") {
        return left.delivery.data_entrega.localeCompare(right.delivery.data_entrega)
          || left.launch.criado_em.localeCompare(right.launch.criado_em);
      }
      return 0;
    });
  const toggleDateSort = () => {
    setSortOrder((current) => (current === "data_desc" ? "data_asc" : "data_desc"));
    setOffset(0);
  };
  const pageDeliveryCount = visibleRows.length;

  async function openDetail(item: DeliveryLaunchSummary, countDetail: DeliveryCountDetail | null = null) {
    setDetailLoading(true);
    setSelected(null);
    setSelectedCountDetail(countDetail);
    setSelectedFeedbackDetail(null);
    setSelectedFeedbackItems([]);
    setSelectedEvents([]);
    setFailedDetail(item);
    setError("");
    try {
      const [detail, events] = await Promise.all([
        deliveriesApi.get(item.codigo_lancamento),
        deliveriesApi.events(item.codigo_lancamento),
      ]);
      setSelected(detail);
      setSelectedEvents(events);
      setFailedDetail(null);
    } catch (detailError) {
      setError(messageFromApiError(detailError));
    } finally {
      setDetailLoading(false);
    }
  }

  async function openFeedbackDetail(item: DeliveryLaunchSummary, selection: FeedbackDetailSelection) {
    setDetailLoading(true);
    setSelected(null);
    setSelectedCountDetail(null);
    setSelectedFeedbackDetail(selection);
    setSelectedFeedbackItems([]);
    setSelectedEvents([]);
    setFailedDetail(item);
    setError("");
    try {
      const [detail, events, feedbackItems] = await Promise.all([
        deliveriesApi.get(item.codigo_lancamento),
        deliveriesApi.events(item.codigo_lancamento),
        feedbackApi.forDelivery(item.codigo_lancamento, item.codigo_revisao, selection.codigo_item_lancamento),
      ]);
      setSelected(detail);
      setSelectedEvents(events);
      setSelectedFeedbackItems(feedbackItems);
      setFailedDetail(null);
    } catch (detailError) {
      setError(messageFromApiError(detailError));
    } finally {
      setDetailLoading(false);
    }
  }

  async function startCorrection(item: DeliveryLaunchSummary | DeliveryLaunchDetail) {
    setDiscardingId(item.codigo_lancamento);
    setError("");
    try {
      await deliveriesApi.startCorrection(item.codigo_lancamento, crypto.randomUUID());
      setNotice("Edição aberta. Ao salvar, a nova revisão substituirá a anterior nos indicadores.");
      onNavigate(`/entregas/${item.codigo_lancamento}`);
    } catch (correctionError) {
      setError(messageFromApiError(correctionError));
      setReloadVersion((value) => value + 1);
    } finally {
      setDiscardingId(null);
    }
  }

  async function cancelConfirmed(item: DeliveryLaunchSummary | DeliveryLaunchDetail) {
    const justification = window.prompt("Informe a justificativa obrigatória para cancelar este lançamento:");
    if (justification === null || justification.trim().length < 5) return;
    if (!window.confirm("Cancelar este lançamento? Ele deixará de compor os indicadores e permanecerá no histórico de auditoria.")) return;
    setDiscardingId(item.codigo_lancamento);
    setError("");
    try {
      await deliveriesApi.cancel(item.codigo_lancamento, justification.trim(), crypto.randomUUID());
      setSelected(null);
      setNotice("Lançamento cancelado e preservado no histórico.");
      setReloadVersion((value) => value + 1);
    } catch (cancelError) {
      setError(messageFromApiError(cancelError));
      setReloadVersion((value) => value + 1);
    } finally {
      setDiscardingId(null);
    }
  }

  async function discardDraft(item: DeliveryLaunchSummary) {
    const confirmed = window.confirm("Excluir este rascunho? Ele será marcado como cancelado e continuará no histórico para auditoria.");
    if (!confirmed) return;
    setDiscardingId(item.codigo_lancamento);
    setError("");
    setFailedDetail(null);
    try {
      await deliveriesApi.discardDraft(item.codigo_lancamento, crypto.randomUUID());
      setNotice("Rascunho descartado e mantido no histórico para auditoria.");
      setFailedDetail(null);
      setReloadVersion((value) => value + 1);
    } catch (discardError) {
      setError(messageFromApiError(discardError));
    } finally {
      setDiscardingId(null);
    }
  }

  async function exportWorkbook() {
    setExporting(true);
    setExportError("");
    try {
      const filters: DeliveryHistoryFilters = {
        estado: status,
        id_localidade: localityId ? Number(localityId) : undefined,
        id_motorista: driverId ? Number(driverId) : undefined,
        id_motivo_nao_entrega: reasonId ? Number(reasonId) : undefined,
        grupo_motivo: reasonGroup || undefined,
        tipo_operacao: operation || undefined,
        criado_por: mineOnly ? currentUserId : undefined,
        data_de: fromDate || undefined,
        data_ate: toDate || undefined,
        ordenacao: sortOrder,
        limit: 100,
        offset: 0,
      };
      const firstPage = await deliveriesApi.list(filters);
      const allItems = [...firstPage.items];
      let nextOffset = allItems.length;
      while (nextOffset < firstPage.total) {
        const nextPage = await deliveriesApi.list({ ...filters, offset: nextOffset });
        if (nextPage.items.length === 0) break;
        allItems.push(...nextPage.items);
        nextOffset += nextPage.items.length;
      }

      type ExportRow = { launch: DeliveryLaunchSummary; delivery: DeliveryItemResponse };
      const exportRows: ExportRow[] = allItems
        .flatMap((launch) => launch.itens
          .filter((delivery) => itemMatchesFilters(delivery, selectedItemFilters))
          .map((delivery) => ({ launch, delivery })))
        .sort((left, right) => {
          if (sortOrder === "data_desc") {
            return right.delivery.data_entrega.localeCompare(left.delivery.data_entrega)
              || right.launch.criado_em.localeCompare(left.launch.criado_em);
          }
          if (sortOrder === "data_asc") {
            return left.delivery.data_entrega.localeCompare(right.delivery.data_entrega)
              || left.launch.criado_em.localeCompare(right.launch.criado_em);
          }
          return 0;
        });
      const columns: Array<[string, (row: ExportRow) => string | number]> = [
        ["Data", (row) => row.delivery.data_entrega],
        ["Loja / localidade", (row) => row.delivery.nome_localidade],
        ["Equipe", (row) => teamDescription(row.delivery)],
        ["Operação", (row) => operationName(row.delivery)],
        ["Tipo de transporte", (row) => deliveryTypeDescription(row.delivery)],
        ["Entregas realizadas", (row) => itemQuantities(row.delivery).entregasRealizadas],
        ["Entregas não realizadas", (row) => itemQuantities(row.delivery).entregasNaoRealizadas],
        ["Coletas realizadas", (row) => itemQuantities(row.delivery).coletasRealizadas],
        ["Coletas não realizadas", (row) => itemQuantities(row.delivery).coletasNaoRealizadas],
        ["Peso total (kg)", (row) => row.delivery.peso_total_kg ?? ""],
        ["Reclamações", (row) => row.delivery.quantidade_reclamacoes ?? 0],
        ["Elogios", (row) => row.delivery.quantidade_elogios ?? 0],
        ["OTIF (%)", (row) => { const value = otifValue(row.delivery); return value === null ? "" : rateText(value); }],
        ["Código do lançamento", (row) => row.launch.codigo_lancamento],
        ["Situação", (row) => statusLabels[row.launch.estado]],
        ["Motivos das ocorrências", (row) => reasonDescription(row.delivery)],
        ["Códigos de clientes das ocorrências", (row) => row.delivery.motivos.map((reason) => `${reason.tipo_operacao === "COLETA" ? "COLETA" : "ENTREGA"}: ${reason.codigo_cliente ?? "Não informado"}`).join("; ")],
        ["Observações dos motivos", (row) => reasonObservationDescription(row.delivery)],
        ["Observação geral", (row) => row.delivery.observacao ?? ""],
      ];
      const period = fromDate && toDate ? `Período: ${fromDate} a ${toDate}` : fromDate ? `A partir de ${fromDate}` : toDate ? `Até ${toDate}` : "Todos os períodos";
      const { createDeliveryHistoryWorkbook } = await import("../historyWorkbook");
      const blob = await createDeliveryHistoryWorkbook(
        columns.map(([name]) => name),
        exportRows.map((row) => columns.map(([, value]) => value(row))),
        period,
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `historico-entregas-${new Date().toISOString().slice(0, 10)}.xlsx`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (exportFailure) {
      setExportError(messageFromApiError(exportFailure));
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className={cx(styles, commonStyles, "portal-page", "page-stack")}>
      <div className={cx(styles, commonStyles, "page-heading-row history-heading-row")}>
        <div><h1>Histórico de entregas</h1><p className={cx(styles, commonStyles, "page-lead")}>Consulte, filtre e exporte os lançamentos.</p></div>
        <div className={cx(styles, commonStyles, "history-heading-actions")}>
          <button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={() => void exportWorkbook()} disabled={exporting || loading}>{exporting ? "Preparando histórico..." : "Exportar histórico de entregas"}</button>
          {canCreate && <><button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={() => setImportOpen(true)}>Importar CSV</button><button className={cx(styles, commonStyles, "button button-primary")} type="button" onClick={() => onNavigate("/entregas")}><span aria-hidden="true">＋</span> Novo lançamento</button></>}
        </div>
      </div>

      {notice && <div className={cx(styles, commonStyles, "notice notice-success")} role="status"><span aria-hidden="true">✓</span>{notice}<button type="button" aria-label="Dispensar mensagem" onClick={() => setNotice("")}>×</button></div>}
      {exportError && <div className={cx(styles, commonStyles, "notice notice-error")} role="alert">Não foi possível exportar o histórico: {exportError}<button type="button" aria-label="Dispensar erro" onClick={() => setExportError("")}>×</button></div>}

      <section className={cx(styles, commonStyles, "history-card")}>
        <div className={cx(styles, commonStyles, "history-toolbar")}>
          <div className={cx(styles, commonStyles, "history-toolbar-heading")}><h2>Lançamentos</h2><span>{total} {total === 1 ? "lançamento" : "lançamentos"}</span></div>
          <div className={cx(styles, commonStyles, "history-filters")}>
            <label className={cx(styles, commonStyles, "filter-control")}><span>Status</span><select value={status} onChange={(event) => { setStatus(event.target.value as DeliveryStatus | "TODOS" | "LANÇADO"); setOffset(0); }}><option value="TODOS">Todos</option><option value="LANÇADO">Lançado</option><option value="CANCELADA">Cancelado</option></select></label>
            <label className={cx(styles, commonStyles, "filter-control")}><span>Ordenar por</span><select aria-label="Ordenar histórico de entregas" value={sortOrder} onChange={(event) => { setSortOrder(event.target.value as DeliveryHistorySort); setOffset(0); }}><option value="data_desc">Data (mais recentes)</option><option value="data_asc">Data (mais antigas)</option><option value="criacao_desc">Lançamento (mais recentes)</option></select></label>
            <button className={cx(styles, commonStyles, "button button-secondary filter-toggle")} type="button" aria-expanded={advancedFiltersOpen} aria-controls="history-advanced-filters" onClick={() => setAdvancedFiltersOpen((open) => !open)}>
              Filtros{activeFilterCount > 0 ? ` (${activeFilterCount})` : ""}<span aria-hidden="true">{advancedFiltersOpen ? "−" : "+"}</span>
            </button>
          </div>
        </div>

        {advancedFiltersOpen && <div className={cx(styles, commonStyles, "advanced-filters")} id="history-advanced-filters">
          <label className={cx(styles, commonStyles, "filter-control")}><span>Loja / localidade</span><select value={localityId} disabled={localitiesLoading || Boolean(localitiesError)} onChange={(event) => { setLocalityId(event.target.value); setOffset(0); }}><option value="">Todas as localidades ativas</option>{localities.map((locality) => <option key={locality.id_localidade} value={locality.id_localidade}>{locality.nome_localidade}</option>)}</select>{localitiesError && <small className={cx(styles, commonStyles, "field-hint")}>Filtro indisponível: {localitiesError}</small>}</label>
          <label className={cx(styles, commonStyles, "filter-control")}><span>Equipe (motorista)</span><select value={driverId} disabled={filterCatalogsLoading || Boolean(filterCatalogsError)} onChange={(event) => { setDriverId(event.target.value); setOffset(0); }}><option value="">Todas</option>{drivers.map((driver) => <option key={driver.id_pessoa} value={driver.id_pessoa}>{driver.nome_exibicao}</option>)}</select>{filterCatalogsError && <small className={cx(styles, commonStyles, "field-hint")}>Filtros de equipe e motivo indisponíveis: {filterCatalogsError}</small>}</label>
          <label className={cx(styles, commonStyles, "filter-control")}><span>Grupo do motivo</span><select value={reasonGroup} disabled={filterCatalogsLoading || Boolean(filterCatalogsError)} onChange={(event) => { setReasonGroup(event.target.value as NonDeliveryReasonGroup | ""); setReasonId(""); setOffset(0); }}><option value="">Todos os grupos</option>{nonDeliveryReasonGroups.map((group) => <option key={group.value} value={group.value}>{group.label}</option>)}</select></label>
          <label className={cx(styles, commonStyles, "filter-control")}><span>Motivo</span><select value={reasonId} disabled={filterCatalogsLoading || Boolean(filterCatalogsError)} onChange={(event) => { setReasonId(event.target.value); setOffset(0); }}><option value="">Todos</option>{reasons.filter((reason) => !reasonGroup || reason.grupo_motivo === reasonGroup).map((reason) => <option key={reason.id_motivo_nao_entrega} value={reason.id_motivo_nao_entrega}>{reason.descricao_motivo}</option>)}</select></label>
          <label className={cx(styles, commonStyles, "filter-control")}><span>Operação</span><select value={operation} onChange={(event) => { setOperation(event.target.value as "" | "ENTREGA" | "COLETA"); setOffset(0); }}><option value="">Todas</option><option value="ENTREGA">Entrega</option><option value="COLETA">Coleta</option></select></label>
          <label className={cx(styles, commonStyles, "filter-control")}><span>Autor</span><select value={mineOnly ? "meus" : "todos"} onChange={(event) => { setMineOnly(event.target.value === "meus"); setOffset(0); }}><option value="todos">Todos</option><option value="meus">Meus lançamentos</option></select></label>
          <label className={cx(styles, commonStyles, "filter-control")}><span>Data inicial</span><input type="date" value={fromDate} max={toDate || undefined} onChange={(event) => { setFromDate(event.target.value); setOffset(0); }} /></label>
          <label className={cx(styles, commonStyles, "filter-control")}><span>Data final</span><input type="date" value={toDate} min={fromDate || undefined} onChange={(event) => { setToDate(event.target.value); setOffset(0); }} /></label>
          {activeFilterCount > 0 && <button className={cx(styles, commonStyles, "clear-filters")} type="button" onClick={() => { setLocalityId(""); setDriverId(""); setReasonGroup(""); setReasonId(""); setOperation(""); setMineOnly(false); setFromDate(""); setToDate(""); setOffset(0); }}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 6.5A6.5 6.5 0 1 1 3.6 11" /><path d="M4 3.8v3.5h3.5" /></svg><span>Limpar filtros</span></button>}
        </div>}

        <div className={cx(styles, commonStyles, "notice notice-info history-otif-note")} role="note">
          <span className={cx(styles, commonStyles, "otif-note-icon")} aria-hidden="true">i</span>
        <div><strong>OTIF:</strong> entregas e coletas não realizadas ÷ total registrado nas duas operações.</div>
        </div>

        {error && <div className={cx(styles, commonStyles, "notice notice-error history-error")} role="alert">{error}<button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={() => failedDetail ? selectedFeedbackDetail ? void openFeedbackDetail(failedDetail, selectedFeedbackDetail) : void openDetail(failedDetail, selectedCountDetail) : setReloadVersion((value) => value + 1)}>Tentar novamente</button></div>}
        {loading ? <div className={cx(styles, commonStyles, "history-loading")}><span className={cx(styles, commonStyles, "spinner spinner-green")} /> Carregando lançamentos...</div> : visibleRows.length === 0 ? (
          <div className={cx(styles, commonStyles, "history-empty")}><div className={cx(styles, commonStyles, "empty-state-icon")}>⌕</div><h3>Nenhum lançamento encontrado</h3><p>{canCreate ? "Ajuste os filtros ou crie um novo lançamento de Entregas." : "Ajuste os filtros para localizar outros lançamentos."}</p><button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={() => { setStatus("TODOS"); setLocalityId(""); setDriverId(""); setReasonGroup(""); setReasonId(""); setOperation(""); setMineOnly(false); setFromDate(""); setToDate(""); setOffset(0); }}>Limpar filtros</button></div>
        ) : (
          <div className={cx(styles, commonStyles, "data-table-scroll data-table-scroll-cards history-table-scroll")} role="region" aria-label="Tabela do histórico de entregas" tabIndex={0}><table className={cx(styles, commonStyles, "data-table responsive-cards-table history-table")}><thead><tr><th aria-sort={sortOrder === "data_desc" ? "descending" : sortOrder === "data_asc" ? "ascending" : "none"}><button className={cx(styles, commonStyles, "history-sort-button")} type="button" title={sortOrder === "data_desc" ? "Ordenar por data mais antiga" : "Ordenar por data mais recente"} onClick={toggleDateSort}><span>Data</span><span className={cx(styles, commonStyles, "history-sort-indicator")} aria-hidden="true">{sortOrder === "data_desc" ? "↓" : sortOrder === "data_asc" ? "↑" : "↕"}</span></button></th><th>Loja / localidade</th><th>Equipe</th><th>Tipo de transporte</th><th>Entregas R/NR</th><th>Coletas R/NR</th><th>Reclamações / elogios</th><th>Peso</th><th><span title="Entregas e coletas não realizadas ÷ total registrado nas duas operações">OTIF</span></th><th>Ações</th></tr></thead><tbody>
          {visibleRows.map(({ launch, delivery }) => {
              const driver = delivery.participantes.find((person) => person.papel_participante === "MOTORISTA");
              const helpers = delivery.participantes.filter((person) => person.papel_participante === "AJUDANTE");
              const canEdit = canEditDraft && launch.estado === "RASCUNHO";
              const canCorrectLaunch = canCorrect && (launch.estado === "ENVIADA" || launch.estado === "APROVADA");
              const canCancelLaunch = canCancel && ((launch.estado === "ENVIADA" || launch.estado === "APROVADA") || (launch.estado === "RASCUNHO" && launch.numero_revisao > 1));
              return <tr key={`${launch.codigo_lancamento}-${delivery.codigo_item_lancamento}`}>
                <td data-label="Data"><strong>{formatDate(delivery.data_entrega)}</strong></td>
                <td data-label="Loja / localidade"><strong>{delivery.nome_localidade}</strong><small>{launch.nome_setor}</small></td>
                <td data-label="Equipe" data-card-stack="true"><div className={cx(styles, commonStyles, "history-team-cell")}>
                  <span><b>Motorista</b>{driver?.nome_exibicao ?? "Não informado"}</span>
                  <span><b>Ajudantes</b>{helpers.length ? helpers.map((person) => person.nome_exibicao).join(", ") : "Nenhum"}</span>
                </div></td>
                <td data-label="Transporte" className={cx(styles, commonStyles, "history-transport-cell")}><span className={cx(styles, commonStyles, "history-transport-badge")}>{deliveryTypeDescription(delivery)}</span></td>
                <td data-label="Entregas R / NR" className={cx(styles, commonStyles, "history-metric-cell")}>{(() => { const q = itemQuantities(delivery); const onSelect = (selection: Omit<DeliveryCountDetail, "codigo_item_lancamento">) => void openDetail(launch, { ...selection, codigo_item_lancamento: delivery.codigo_item_lancamento }); return <span className={cx(styles, commonStyles, "history-dual-counts")}><CountDetailButton quantity={q.entregasRealizadas} tipo_operacao="ENTREGA" estado_quantidade="REALIZADA" loading={detailLoading} onSelect={onSelect} /><span>/</span><CountDetailButton quantity={q.entregasNaoRealizadas} tipo_operacao="ENTREGA" estado_quantidade="NAO_REALIZADA" loading={detailLoading} onSelect={onSelect} /></span>; })()}</td>
                <td data-label="Coletas R / NR" className={cx(styles, commonStyles, "history-metric-cell")}>{(() => { const q = itemQuantities(delivery); const onSelect = (selection: Omit<DeliveryCountDetail, "codigo_item_lancamento">) => void openDetail(launch, { ...selection, codigo_item_lancamento: delivery.codigo_item_lancamento }); return <span className={cx(styles, commonStyles, "history-dual-counts")}><CountDetailButton quantity={q.coletasRealizadas} tipo_operacao="COLETA" estado_quantidade="REALIZADA" loading={detailLoading} onSelect={onSelect} /><span>/</span><CountDetailButton quantity={q.coletasNaoRealizadas} tipo_operacao="COLETA" estado_quantidade="NAO_REALIZADA" loading={detailLoading} onSelect={onSelect} /></span>; })()}</td>
                <td data-label="Reclam. / elogios" className={cx(styles, commonStyles, "history-metric-cell")}>{(() => { const complaintCount = delivery.quantidade_reclamacoes ?? 0; const praiseCount = delivery.quantidade_elogios ?? 0; const complaintDetail = { codigo_item_lancamento: delivery.codigo_item_lancamento, tipo: "RECLAMACAO" as const }; const praiseDetail = { codigo_item_lancamento: delivery.codigo_item_lancamento, tipo: "ELOGIO" as const }; return <span className={cx(styles, commonStyles, "history-dual-counts")}>
                  {canViewFeedback ? <FeedbackCountButton quantity={complaintCount} type="RECLAMACAO" loading={detailLoading} onSelect={() => void openFeedbackDetail(launch, complaintDetail)} /> : <span className={cx(styles, commonStyles, "table-count", "feedback-count-complaint")}>{complaintCount.toLocaleString("pt-BR")}</span>}
                  <span>/</span>
                  {canViewFeedback ? <FeedbackCountButton quantity={praiseCount} type="ELOGIO" loading={detailLoading} onSelect={() => void openFeedbackDetail(launch, praiseDetail)} /> : <span className={cx(styles, commonStyles, "table-count", "feedback-count-praise")}>{praiseCount.toLocaleString("pt-BR")}</span>}
                </span>; })()}</td>
                <td data-label="Peso" className={cx(styles, commonStyles, "history-metric-cell")}>{weightText(delivery.peso_total_kg)}</td>
                <td data-label="OTIF" className={cx(styles, commonStyles, "history-metric-cell")}>{(() => { const otif = otifValue(delivery); return otif === null
                  ? <span className={cx(styles, commonStyles, "history-muted-cell")}>—</span>
                  : <button className={cx(styles, commonStyles, "history-otif-values", "history-otif-button")} type="button" aria-label={`Abrir detalhes do OTIF ${rateText(otif)}`} onClick={() => void openDetail(launch)}>{rateText(otif)}</button>; })()}</td>
                <td data-card-actions="true"><div className={cx(styles, commonStyles, "history-row-actions")}>
                  <span className={cx(styles, commonStyles, "history-main-actions")}>
                  <button className={cx(styles, commonStyles, "table-action")} type="button" onClick={() => void openDetail(launch)} disabled={detailLoading || discardingId === launch.codigo_lancamento}>{detailLoading ? "Abrindo..." : "Detalhes"}</button>
                  {(canEdit || canCorrectLaunch) && <button className={cx(styles, commonStyles, "table-action")} type="button" disabled={discardingId === launch.codigo_lancamento} onClick={() => canEdit ? onNavigate(`/entregas/${launch.codigo_lancamento}`) : void startCorrection(launch)}>Editar</button>}
                  {canCancelLaunch && <button className={cx(styles, commonStyles, "table-action table-action-danger")} type="button" disabled={discardingId === launch.codigo_lancamento} onClick={() => void cancelConfirmed(launch)}>Cancelar</button>}
                  </span>
                  {canEdit && <button className={cx(styles, commonStyles, "table-action table-action-danger history-delete-action")} type="button" disabled={discardingId === launch.codigo_lancamento} onClick={() => void discardDraft(launch)}>{discardingId === launch.codigo_lancamento ? "Excluindo..." : "Excluir rascunho"}</button>}
                </div></td>
              </tr>;
            })}
          </tbody></table></div>
        )}
        <div className={cx(styles, commonStyles, "table-footer")}>
          <span>{pageDeliveryCount} registros com entregas e coletas em {items.length} lançamentos nesta página · {total} lançamentos no histórico</span>
          <label className={cx(styles, commonStyles, "page-size-control")}><span>Lançamentos</span><select aria-label="Lançamentos por página" value={pageSize} onChange={(event) => { setPageSize(Number(event.target.value)); setOffset(0); }}>{pageSizeOptions.map((size) => <option key={size} value={size}>{size}</option>)}</select></label>
          <div className={cx(styles, commonStyles, "pagination-controls")} role="group" aria-label="Paginação do histórico"><button className={cx(styles, commonStyles, "button button-secondary")} type="button" disabled={loading || offset === 0} onClick={() => setOffset((value) => Math.max(0, value - pageSize))}>Anterior</button><span>Página {currentPage} de {pageCount}</span><button className={cx(styles, commonStyles, "button button-secondary")} type="button" disabled={loading || offset + items.length >= total} onClick={() => setOffset((value) => value + pageSize)}>Próxima</button></div>
          <span className={cx(styles, commonStyles, "table-footer-note")}>A lista respeita seu escopo de acesso.</span>
        </div>
      </section>
      {selected && <DetailDialog detail={selected} events={selectedEvents} countDetail={selectedCountDetail} feedbackDetail={selectedFeedbackDetail} feedbackItems={selectedFeedbackItems} onClose={() => { setSelected(null); setSelectedCountDetail(null); setSelectedFeedbackDetail(null); setSelectedFeedbackItems([]); }} onEdit={canEditDraft && selected.estado === "RASCUNHO" ? () => onNavigate(`/entregas/${selected.codigo_lancamento}`) : undefined} onCorrect={canCorrect && (selected.estado === "ENVIADA" || selected.estado === "APROVADA") ? () => void startCorrection(selected) : undefined} onCancel={canCancel && ((selected.estado === "ENVIADA" || selected.estado === "APROVADA") || (selected.estado === "RASCUNHO" && selected.numero_revisao > 1)) ? () => void cancelConfirmed(selected) : undefined} />}
      {importOpen && <DeliveryCsvImportDialog onClose={() => setImportOpen(false)} onImported={() => { setImportOpen(false); setNotice("CSV importado como rascunho. O registro já aparece no histórico."); setOffset(0); setStatus("TODOS"); setLocalityId(""); setDriverId(""); setReasonGroup(""); setReasonId(""); setOperation(""); setMineOnly(false); setFromDate(""); setToDate(""); setReloadVersion((value) => value + 1); }} />}
    </div>
  );
}
