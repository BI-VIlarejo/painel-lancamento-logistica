/**
 * Página de Histórico e Detalhe de Viagens (`/rh/onibus/viagens` e `/rh/onibus/viagens/:codigo`).
 *
 * Permite filtrar viagens, exportar CSV, abrir/encerrar viagens gerencialmente sem terminal,
 * lançar registros manuais avulsos e auditar embarques, recusas e eventos da viagem.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import styles from "./OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { messageFromApiError } from "../../../shared/api/apiError";
import { generateUuid } from "../../../shared/uuid";
import { LoadingState } from "../../../shared/components/LoadingState";
import {
  brDatetimeLocalToIsoUtc,
  downloadBlob,
  formatApiDateTime,
  formatApiTime,
  formatEncerradaPor,
  formatKm,
  formatModoSaida,
  formatMotivoManual,
  formatMotivoRecusa,
  formatOrigemEmbarque,
  formatTipoEvento,
  monthStartIsoBr,
  onibusApi,
  shiftIsoDate,
  toBrDatetimeLocalInput,
  todayIsoBr,
} from "../api";
import { EvidenciaModal, type EvidenciaPreviewTarget } from "../components/EvidenciaViewer";
import { OnibusTrajetoMap, type MapBoardingMarker } from "../components/OnibusTrajetoMap";
import type {
  OnibusMotivoManual,
  OnibusPessoa,
  OnibusPessoaSearchItem,
  OnibusRota,
  OnibusSentido,
  OnibusVeiculo,
  OnibusViagemDetailResponse,
  OnibusViagemStatusFiltro,
  OnibusViagemSummaryItem,
} from "../types";

type Props = {
  codigoViagem?: string;
  canAdmin: boolean;
  canManual: boolean;
  canExport: boolean;
  onNavigate: (path: string) => void;
};

const PAGE_LIMIT = 30;

function mapUrl(lat: string | number, lng: string | number): string {
  const latStr = String(lat);
  const lngStr = String(lng);
  return `https://www.openstreetmap.org/?mlat=${encodeURIComponent(latStr)}&mlon=${encodeURIComponent(lngStr)}#map=17/${encodeURIComponent(latStr)}/${encodeURIComponent(lngStr)}`;
}

function TripStatusBadge({ trip }: { trip: OnibusViagemSummaryItem }) {
  if (!trip.encerrada_em) {
    return <span className={cx(styles, commonStyles, "tag tag-blue")}>Aberta</span>;
  }
  if (trip.fechada_automaticamente || trip.encerrada_por === "SISTEMA") {
    return <span className={cx(styles, commonStyles, "tag tag-warning")}>Fechada automaticamente</span>;
  }
  if (trip.encerrada_por === "GESTAO") {
    return <span className={cx(styles, commonStyles, "tag tag-navy")}>Encerrada · Gestão</span>;
  }
  return <span className={cx(styles, commonStyles, "tag tag-active")}>Encerrada · Motorista</span>;
}

function TripDetailView({
  codigoViagem,
  canAdmin,
  canManual,
  onNavigate,
}: {
  codigoViagem: string;
  canAdmin: boolean;
  canManual: boolean;
  onNavigate: (path: string) => void;
}) {
  const [detail, setDetail] = useState<OnibusViagemDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [photoTarget, setPhotoTarget] = useState<EvidenciaPreviewTarget | null>(null);
  const [mapRefreshTick, setMapRefreshTick] = useState(0);

  // Modal Encerrar Viagem (Gestão)
  const [closeModalOpen, setCloseModalOpen] = useState(false);
  const [closeReason, setCloseReason] = useState("");
  const [closeSaving, setCloseSaving] = useState(false);
  const [closeError, setCloseError] = useState("");

  // Modal Registro Manual Avulso (Supervisão)
  const [manualModalOpen, setManualModalOpen] = useState(false);
  const [manualSearch, setManualSearch] = useState("");
  const [manualResults, setManualResults] = useState<OnibusPessoaSearchItem[]>([]);
  const [manualSearching, setManualSearching] = useState(false);
  const [manualPerson, setManualPerson] = useState<OnibusPessoaSearchItem | null>(null);
  const [manualTime, setManualTime] = useState("");
  const [manualMotivo, setManualMotivo] = useState<OnibusMotivoManual>("SEM_BIOMETRIA");
  const [manualMotivoTexto, setManualMotivoTexto] = useState("");
  const [manualSaving, setManualSaving] = useState(false);
  const [manualError, setManualError] = useState("");
  const manualKeyRef = useRef<string>(generateUuid());
  const detailSeqRef = useRef(0);

  const loadDetail = useCallback(async () => {
    const seq = ++detailSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const data = await onibusApi.getViagemDetail(codigoViagem);
      if (seq !== detailSeqRef.current) return;
      setDetail(data);
    } catch (err: unknown) {
      if (seq !== detailSeqRef.current) return;
      setError(messageFromApiError(err));
    } finally {
      if (seq === detailSeqRef.current) {
        setLoading(false);
      }
    }
  }, [codigoViagem]);

  useEffect(() => {
    setDetail(null);
    void loadDetail();
  }, [loadDetail]);

  useEffect(() => {
    if (!manualModalOpen && !closeModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || photoTarget) return;
      if (manualModalOpen && !manualSaving) setManualModalOpen(false);
      else if (closeModalOpen && !closeSaving) setCloseModalOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [manualModalOpen, manualSaving, closeModalOpen, closeSaving, photoTarget]);

  const boardingMarkers = useMemo<MapBoardingMarker[]>(() => {
    if (!detail) return [];
    return detail.embarques
      .filter(
        (emb) =>
          emb.latitude !== null
          && emb.longitude !== null
          && !emb.sem_localizacao
          && Number.isFinite(Number(emb.latitude))
          && Number.isFinite(Number(emb.longitude)),
      )
      .map((emb) => ({
        id: emb.codigo_embarque,
        nome: emb.nome_completo,
        horario: formatApiTime(emb.embarque_em),
        lat: Number(emb.latitude),
        lng: Number(emb.longitude),
      }));
  }, [detail]);

  useEffect(() => {
    const trimmed = manualSearch.trim();
    if (!manualModalOpen || trimmed.length < 3) {
      setManualResults([]);
      setManualSearching(false);
      return;
    }
    let cancelled = false;
    setManualSearching(true);
    const timer = window.setTimeout(() => {
      void onibusApi
        .searchPessoas(trimmed)
        .then((rows) => {
          if (!cancelled) setManualResults(rows);
        })
        .catch(() => {
          if (!cancelled) setManualResults([]);
        })
        .finally(() => {
          if (!cancelled) setManualSearching(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [manualSearch, manualModalOpen]);

  const openManualModal = () => {
    if (!detail) return;
    manualKeyRef.current = generateUuid();
    setManualPerson(null);
    setManualSearch("");
    setManualResults([]);
    setManualTime(toBrDatetimeLocalInput(detail.viagem.iniciada_em));
    setManualMotivo("SEM_BIOMETRIA");
    setManualMotivoTexto("");
    setManualError("");
    setManualModalOpen(true);
  };

  const handleManualSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!detail) return;
    if (!manualPerson) {
      setManualError("Selecione o colaborador passageiro.");
      return;
    }
    if (!manualTime) {
      setManualError("Informe o horário do embarque.");
      return;
    }
    if (manualMotivo === "OUTRO" && manualMotivoTexto.trim().length < 3) {
      setManualError("Descreva o motivo com pelo menos 3 caracteres.");
      return;
    }
    setManualSaving(true);
    setManualError("");
    try {
      const res = await onibusApi.createManualBoarding(
        detail.viagem.codigo_viagem,
        {
          id_pessoa: manualPerson.id_pessoa,
          embarque_em: brDatetimeLocalToIsoUtc(manualTime),
          motivo_manual: manualMotivo,
          motivo_manual_texto: manualMotivo === "OUTRO" ? manualMotivoTexto.trim() : null,
        },
        manualKeyRef.current,
      );
      setManualModalOpen(false);
      setNotice(`Registro manual avulso lançado para ${res.nome_completo} (${res.matricula}).`);
      void loadDetail();
    } catch (err: unknown) {
      setManualError(messageFromApiError(err));
    } finally {
      setManualSaving(false);
    }
  };

  const handleCloseSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!detail) return;
    if (closeReason.trim().length < 3) {
      setCloseError("Informe o motivo do encerramento (mínimo 3 caracteres).");
      return;
    }
    setCloseSaving(true);
    setCloseError("");
    try {
      await onibusApi.closeTripGestao(detail.viagem.codigo_viagem, { motivo: closeReason.trim() });
      setCloseModalOpen(false);
      setCloseReason("");
      setNotice("Viagem encerrada pela gestão e saídas automáticas registradas.");
      void loadDetail();
    } catch (err: unknown) {
      setCloseError(messageFromApiError(err));
    } finally {
      setCloseSaving(false);
    }
  };

  if (loading && !detail) {
    return <LoadingState label="Carregando detalhes da viagem..." />;
  }

  if (error && !detail) {
    return (
      <div className={cx(styles, commonStyles, "onibus-page")}>
        <div className={cx(styles, commonStyles, "alert alert-error")} role="alert">
          {error}
        </div>
        <div>
          <button
            className={cx(styles, commonStyles, "button button-secondary")}
            type="button"
            onClick={() => onNavigate("/rh/onibus/viagens")}
          >
            ← Voltar para viagens
          </button>
        </div>
      </div>
    );
  }

  if (!detail) return null;
  const trip = detail.viagem;

  return (
    <div className={cx(styles, commonStyles, "onibus-page")}>
      <div className={cx(styles, commonStyles, "page-header")}>
        <div>
          <button
            className={cx(styles, commonStyles, "table-action")}
            type="button"
            style={{ marginBottom: 6 }}
            onClick={() => onNavigate("/rh/onibus/viagens")}
          >
            ← Voltar para histórico de viagens
          </button>
          <div className={cx(styles, commonStyles, "trip-card-title")}>
            <h1 className={cx(styles, commonStyles, "page-title")}>
              {trip.nome_veiculo} · {trip.nome_rota ?? "Trajeto livre (Cobli)"}
            </h1>
            <TripStatusBadge trip={trip} />
            {trip.sentido && (
              <span className={cx(styles, commonStyles, `tag ${trip.sentido === "ENTRADA" ? "tag-blue" : "tag-navy"}`)}>
                {trip.sentido === "ENTRADA" ? "Entrada" : "Saída"}
              </span>
            )}
          </div>
          <p className={cx(styles, commonStyles, "page-subtitle")}>
            Motorista: {trip.nome_motorista} · Início em {formatApiDateTime(trip.iniciada_em)}
          </p>
        </div>

        <div className={cx(styles, commonStyles, "header-actions")}>
          <button
            className={cx(styles, commonStyles, "button button-secondary")}
            type="button"
            onClick={() => {
              void loadDetail();
              setMapRefreshTick((n) => n + 1);
            }}
          >
            Atualizar
          </button>
          {canManual && detail.pode_registrar_manual && (
            <button
              className={cx(styles, commonStyles, "button button-primary")}
              type="button"
              onClick={openManualModal}
            >
              + Registro manual avulso
            </button>
          )}
          {canAdmin && !trip.encerrada_em && (
            <button
              className={cx(styles, commonStyles, "button button-danger")}
              type="button"
              onClick={() => {
                setCloseReason("");
                setCloseError("");
                setCloseModalOpen(true);
              }}
            >
              Encerrar viagem (Gestão)
            </button>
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

      <section className={cx(styles, commonStyles, "summary-strip")}>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Total de embarques</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{trip.total_embarques}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>
            {trip.embarques_faciais} faciais · {trip.embarques_manuais} manuais
          </span>
        </div>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>A bordo</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{trip.a_bordo_count}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>
            {trip.encerrada_em ? "Viagem encerrada" : "Em trânsito"}
          </span>
        </div>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Duração / KM</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>
            {trip.duracao_minutos !== null ? `${trip.duracao_minutos} min` : "Em curso"}
          </strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>
            {trip.distancia_km !== null ? formatKm(trip.distancia_km) : "Sem KM cadastrado"}
          </span>
        </div>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Pendências abertas</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{trip.pendentes_count}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>
            {detail.tentativas.length} recusa(s) registrada(s)
          </span>
        </div>
      </section>

      <section className={cx(styles, commonStyles, "panel")}>
        <OnibusTrajetoMap
          codigoViagem={trip.codigo_viagem}
          isLive={!trip.encerrada_em}
          height={560}
          refreshToken={mapRefreshTick}
          boardings={boardingMarkers}
          onSynced={(synced) => {
            if (synced.distancia_km !== null && synced.distancia_km !== undefined) {
              const numKm = Number(synced.distancia_km);
              if (Number.isFinite(numKm) && numKm >= 0.1) {
                const rounded = Math.round(numKm * 10) / 10;
                setDetail((prev) => {
                  if (!prev) return prev;
                  // Preserva KM planejado enquanto viagem de rota fixa está aberta
                  if (prev.viagem.encerrada_em === null && prev.viagem.id_rota !== null) {
                    return prev;
                  }
                  if (Number(prev.viagem.distancia_km) === rounded) {
                    return prev;
                  }
                  return { ...prev, viagem: { ...prev.viagem, distancia_km: rounded } };
                });
              }
            }
          }}
          onNavigate={onNavigate}
        />

        <div className={cx(styles, commonStyles, "detail-section-grid")}>
          <div className={cx(styles, commonStyles, "detail-kv")}>
            <span>Abertura</span>
            <strong>{formatApiDateTime(trip.iniciada_em)}</strong>
            <small className={cx(styles, commonStyles, "subtext")}>
              Modo: {trip.abertura_por}
              {trip.aberta_offline ? " (offline)" : ""}
            </small>
          </div>
          <div className={cx(styles, commonStyles, "detail-kv")}>
            <span>Encerramento</span>
            <strong>{trip.encerrada_em ? formatApiDateTime(trip.encerrada_em) : "Viagem aberta"}</strong>
            <small className={cx(styles, commonStyles, "subtext")}>
              {formatEncerradaPor(trip.encerrada_por)}
              {detail.encerrada_por_usuario_nome ? ` · ${detail.encerrada_por_usuario_nome}` : ""}
              {trip.motivo_encerramento ? ` — ${trip.motivo_encerramento}` : ""}
            </small>
          </div>
          <div className={cx(styles, commonStyles, "detail-kv")}>
            <span>Localização de início</span>
            {detail.inicio_lat !== null && detail.inicio_lng !== null ? (
              <>
                <a
                  className={cx(styles, commonStyles, "map-link")}
                  href={mapUrl(detail.inicio_lat, detail.inicio_lng)}
                  target="_blank"
                  rel="noreferrer"
                >
                  Abrir ponto inicial no mapa ↗
                </a>
                <small className={cx(styles, commonStyles, "mono")}>
                  {Number(detail.inicio_lat).toFixed(5)}, {Number(detail.inicio_lng).toFixed(5)}
                  {detail.inicio_precisao_m !== null ? ` (±${Math.round(Number(detail.inicio_precisao_m))}m)` : ""}
                </small>
              </>
            ) : (
              <span className={cx(styles, commonStyles, "subtext")}>Sem GPS na abertura</span>
            )}
          </div>
          <div className={cx(styles, commonStyles, "detail-kv")}>
            <span>Localização de fim / Prazo manual</span>
            {detail.fim_lat !== null && detail.fim_lng !== null ? (
              <a
                className={cx(styles, commonStyles, "map-link")}
                href={mapUrl(detail.fim_lat, detail.fim_lng)}
                target="_blank"
                rel="noreferrer"
              >
                Abrir ponto final no mapa ↗
              </a>
            ) : (
              <span className={cx(styles, commonStyles, "subtext")}>Sem GPS no encerramento</span>
            )}
            <small className={cx(styles, commonStyles, "subtext")}>
              {detail.pode_registrar_manual
                ? detail.prazo_manual_ate
                  ? `Registro manual permitido até ${formatApiDateTime(detail.prazo_manual_ate)}`
                  : "Registro manual liberado (viagem aberta)"
                : "Prazo de 24h para registro manual encerrado"}
            </small>
          </div>
        </div>

        <div className={cx(styles, commonStyles, "panel-toolbar")}>
          <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
            <h2>Embarques da viagem ({detail.embarques.length})</h2>
            <p>Origem de cada registro, saída automática, coordenadas GPS e foto de evidência sob demanda.</p>
          </div>
        </div>

        {detail.embarques.length === 0 ? (
          <div className={cx(styles, commonStyles, "empty-state")}>
            <h3>Nenhum embarque registrado nesta viagem</h3>
            <p>Os passageiros registrados no terminal ou manualmente pela supervisão aparecem nesta tabela.</p>
          </div>
        ) : (
          <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
            <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
              <thead>
                <tr>
                  <th>Colaborador</th>
                  <th>Entrada / Saída</th>
                  <th>Origem e detalhes</th>
                  <th>Localização</th>
                  <th style={{ textAlign: "right" }}>Evidência</th>
                </tr>
              </thead>
              <tbody>
                {detail.embarques.map((emb) => (
                  <tr key={emb.codigo_embarque}>
                    <td data-label="Colaborador">
                      <strong>{emb.nome_completo}</strong>
                      <span className={cx(styles, commonStyles, "subtext")}>
                        <span className={cx(styles, commonStyles, "mono")}>{emb.matricula}</span>
                        {emb.setor_trabalho ? ` · ${emb.setor_trabalho}` : ""}
                      </span>
                    </td>
                    <td data-label="Entrada / Saída">
                      <strong>{formatApiTime(emb.embarque_em)}</strong>
                      <span className={cx(styles, commonStyles, "subtext")}>
                        {emb.saida_em
                          ? `Saída ${formatApiTime(emb.saida_em)} (${formatModoSaida(emb.modo_saida)})`
                          : "A bordo"}
                      </span>
                    </td>
                    <td data-label="Origem e detalhes" data-card-stack="true">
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
                        {emb.registrado_offline && (
                          <span className={cx(styles, commonStyles, "tag tag-blue")}>Offline</span>
                        )}
                        {emb.sem_localizacao && (
                          <span className={cx(styles, commonStyles, "tag tag-inactive")}>Sem GPS</span>
                        )}
                      </div>
                      {emb.origem !== "FACIAL" && (
                        <span className={cx(styles, commonStyles, "subtext")}>
                          {emb.usuario_registro_nome ? `Por ${emb.usuario_registro_nome}` : "Supervisão"}
                          {emb.motivo_manual ? ` · ${formatMotivoManual(emb.motivo_manual)}` : ""}
                          {emb.motivo_manual_texto ? `: ${emb.motivo_manual_texto}` : ""}
                        </span>
                      )}
                      {emb.origem === "FACIAL" && (emb.distancia_facial !== null || emb.duracao_ms !== null) && (
                        <span className={cx(styles, commonStyles, "subtext mono")}>
                          {emb.distancia_facial !== null ? `dist ${Number(emb.distancia_facial).toFixed(4)}` : ""}
                          {emb.duracao_ms !== null ? ` · ${emb.duracao_ms} ms` : ""}
                        </span>
                      )}
                    </td>
                    <td data-label="Localização">
                      {emb.latitude !== null && emb.longitude !== null && !emb.sem_localizacao ? (
                        <div>
                          <a
                            className={cx(styles, commonStyles, "map-link")}
                            href={mapUrl(emb.latitude, emb.longitude)}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Ver no mapa ↗
                          </a>
                          <span className={cx(styles, commonStyles, "subtext mono")}>
                            {Number(emb.latitude).toFixed(5)}, {Number(emb.longitude).toFixed(5)}
                            {emb.precisao_m !== null ? ` (±${Math.round(Number(emb.precisao_m))}m)` : ""}
                          </span>
                        </div>
                      ) : (
                        <span className={cx(styles, commonStyles, "subtext")}>Sem localização</span>
                      )}
                    </td>
                    <td
                      className={cx(styles, commonStyles, "table-cell-right")}
                      data-card-actions={emb.id_evidencia && emb.evidencia_disponivel ? "true" : undefined}
                      data-label={emb.id_evidencia && emb.evidencia_disponivel ? undefined : "Evidência"}
                    >
                      {emb.id_evidencia && emb.evidencia_disponivel ? (
                        <button
                          className={cx(styles, commonStyles, "table-action")}
                          type="button"
                          onClick={() =>
                            setPhotoTarget({
                              idEvidencia: emb.id_evidencia!,
                              titulo: `${emb.nome_completo} (${emb.matricula})`,
                              subtitulo: `Embarque em ${formatApiDateTime(emb.embarque_em)} · ${formatOrigemEmbarque(emb.origem)}`,
                            })
                          }
                        >
                          Ver foto
                        </button>
                      ) : (
                        <span className={cx(styles, commonStyles, "subtext")}>—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {detail.tentativas.length > 0 && (
        <section className={cx(styles, commonStyles, "panel")}>
          <div className={cx(styles, commonStyles, "panel-toolbar")}>
            <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
              <h2>Recusas e pendências nesta viagem ({detail.tentativas.length})</h2>
              <p>Falhas de leitura capturadas durante esta viagem.</p>
            </div>
            {canManual && detail.tentativas.some((t) => t.situacao === "PENDENTE") && (
              <button
                className={cx(styles, commonStyles, "button button-secondary")}
                type="button"
                onClick={() => onNavigate("/rh/onibus/pendencias")}
              >
                Resolver na fila de pendências →
              </button>
            )}
          </div>
          <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
            <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
              <thead>
                <tr>
                  <th>Horário</th>
                  <th>Motivo</th>
                  <th>Situação</th>
                  <th>Resolução / Sugestões</th>
                  <th style={{ textAlign: "right" }}>Evidência</th>
                </tr>
              </thead>
              <tbody>
                {detail.tentativas.map((t) => (
                  <tr key={t.id_tentativa}>
                    <td data-label="Horário"><span>{formatApiDateTime(t.ocorrida_em)}</span></td>
                    <td data-label="Motivo">
                      <strong>{formatMotivoRecusa(t.motivo)}</strong>
                      {t.distancia_melhor !== null && (
                        <span className={cx(styles, commonStyles, "subtext mono")}>
                          dist {Number(t.distancia_melhor).toFixed(4)}
                          {t.distancia_segunda !== null ? ` / 2ª ${Number(t.distancia_segunda).toFixed(4)}` : ""}
                        </span>
                      )}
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
                    </td>
                    <td data-label="Resolução / Sugestões" data-card-stack="true">
                      {t.resolvida_por_nome ? (
                        <span>
                          {t.resolvida_por_nome}
                          {t.motivo_descarte ? ` — ${t.motivo_descarte}` : ""}
                        </span>
                      ) : t.sugestoes.length > 0 ? (
                        <span className={cx(styles, commonStyles, "subtext")}>
                          Candidatos: {t.sugestoes.slice(0, 2).map((s) => s.nome_completo).join(", ")}
                        </span>
                      ) : (
                        <span className={cx(styles, commonStyles, "subtext")}>—</span>
                      )}
                    </td>
                    <td
                      className={cx(styles, commonStyles, "table-cell-right")}
                      data-card-actions={t.id_evidencia && t.evidencia_disponivel ? "true" : undefined}
                      data-label={t.id_evidencia && t.evidencia_disponivel ? undefined : "Evidência"}
                    >
                      {t.id_evidencia && t.evidencia_disponivel ? (
                        <button
                          className={cx(styles, commonStyles, "table-action")}
                          type="button"
                          onClick={() =>
                            setPhotoTarget({
                              idEvidencia: t.id_evidencia!,
                              titulo: `Tentativa #${t.id_tentativa} · ${formatMotivoRecusa(t.motivo)}`,
                              subtitulo: formatApiDateTime(t.ocorrida_em),
                            })
                          }
                        >
                          Ver foto
                        </button>
                      ) : (
                        <span className={cx(styles, commonStyles, "subtext")}>—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className={cx(styles, commonStyles, "panel")}>
        <div className={cx(styles, commonStyles, "panel-toolbar")}>
          <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
            <h2>Trilha de auditoria da viagem ({detail.eventos.length})</h2>
            <p>Abertura, embarques manuais, encerramento e eventos relevantes registrados.</p>
          </div>
        </div>
        {detail.eventos.length === 0 ? (
          <div className={cx(styles, commonStyles, "empty-state")}>
            <p>Nenhum evento de auditoria registrado.</p>
          </div>
        ) : (
          <ul className={cx(styles, commonStyles, "event-list")}>
            {detail.eventos.map((evt) => (
              <li className={cx(styles, commonStyles, "event-item")} key={evt.id_evento}>
                <div>
                  <strong>{formatTipoEvento(evt.tipo_evento)}</strong>
                  <span className={cx(styles, commonStyles, "subtext")}>
                    Ator: {evt.ator_nome ?? "Sistema"}
                    {typeof evt.detalhes.motivo === "string" ? ` · Motivo: ${evt.detalhes.motivo}` : ""}
                    {typeof evt.detalhes.motivo_descarte === "string"
                      ? ` · Descarte: ${evt.detalhes.motivo_descarte}`
                      : ""}
                    {typeof evt.detalhes.motivo_manual === "string"
                      ? ` · ${formatMotivoManual(evt.detalhes.motivo_manual)}`
                      : ""}
                  </span>
                </div>
                <span className={cx(styles, commonStyles, "mono")}>{formatApiDateTime(evt.ocorrido_em)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Modal Registro Manual Avulso */}
      {manualModalOpen && (
        <div
          className={cx(styles, commonStyles, "modal-backdrop")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="manual-avulso-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !manualSaving) setManualModalOpen(false);
          }}
        >
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>Supervisão · Regra 5.11</p>
                <h2 id="manual-avulso-title">Registro manual avulso</h2>
              </div>
              <button
                className={cx(styles, commonStyles, "modal-close")}
                type="button"
                aria-label="Fechar"
                disabled={manualSaving}
                onClick={() => setManualModalOpen(false)}
              >
                ×
              </button>
            </div>
            <form className={cx(styles, commonStyles, "modal-body")} onSubmit={(e) => void handleManualSubmit(e)}>
              <div className={cx(styles, commonStyles, "info-box")}>
                Use quando o colaborador não tentou no terminal (sem biometria, recusa LGPD ou terminal fora do ar). Fica marcado com selo <strong>Manual</strong> e <strong>Sem GPS</strong>.
              </div>

              {manualPerson ? (
                <div className={cx(styles, commonStyles, "selected-person-pill")}>
                  <div>
                    <strong>{manualPerson.nome_completo}</strong>{" "}
                    <span className={cx(styles, commonStyles, "mono")}>({manualPerson.matricula})</span>
                  </div>
                  <button
                    className={cx(styles, commonStyles, "table-action")}
                    type="button"
                    onClick={() => setManualPerson(null)}
                  >
                    Trocar
                  </button>
                </div>
              ) : (
                <div className={cx(styles, commonStyles, "form-field")}>
                  <label htmlFor="manual-person-search">Colaborador (mínimo 3 caracteres)</label>
                  <input
                    id="manual-person-search"
                    type="search"
                    placeholder="Buscar por nome ou matrícula..."
                    value={manualSearch}
                    onChange={(e) => setManualSearch(e.target.value)}
                  />
                  {manualSearching && <small>Buscando...</small>}
                  {!manualSearching && manualSearch.trim().length >= 3 && manualResults.length === 0 && (
                    <small>Nenhum passageiro ativo encontrado.</small>
                  )}
                  {manualResults.length > 0 && (
                    <div className={cx(styles, commonStyles, "search-results-box")}>
                      {manualResults.map((p) => (
                        <button
                          key={p.id_pessoa}
                          className={cx(styles, commonStyles, "search-result-btn")}
                          type="button"
                          onClick={() => {
                            setManualPerson(p);
                            setManualSearch("");
                            setManualResults([]);
                          }}
                        >
                          <span>
                            <strong>{p.nome_completo}</strong>{" "}
                            <span className={cx(styles, commonStyles, "mono")}>{p.matricula}</span>
                          </span>
                          <span className={cx(styles, commonStyles, "tag tag-inactive")}>{p.biometria_situacao}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className={cx(styles, commonStyles, "field-grid-two")}>
                <label className={cx(styles, commonStyles, "form-field")}>
                  <span>Horário do embarque (BRT)</span>
                  <input
                    type="datetime-local"
                    step={1}
                    required
                    value={manualTime}
                    onChange={(e) => setManualTime(e.target.value)}
                  />
                  <small>
                    Janela: {formatApiTime(trip.iniciada_em)} até{" "}
                    {trip.encerrada_em ? formatApiTime(trip.encerrada_em) : "agora"}
                  </small>
                </label>

                <label className={cx(styles, commonStyles, "form-field")}>
                  <span>Motivo</span>
                  <select
                    value={manualMotivo}
                    onChange={(e) => setManualMotivo(e.target.value as OnibusMotivoManual)}
                  >
                    <option value="SEM_BIOMETRIA">{formatMotivoManual("SEM_BIOMETRIA")}</option>
                    <option value="FALHA_TERMINAL">{formatMotivoManual("FALHA_TERMINAL")}</option>
                    <option value="NAO_RECONHECIDO">{formatMotivoManual("NAO_RECONHECIDO")}</option>
                    <option value="OUTRO">{formatMotivoManual("OUTRO")}</option>
                  </select>
                </label>
              </div>

              {manualMotivo === "OUTRO" && (
                <label className={cx(styles, commonStyles, "form-field")}>
                  <span>Detalhe do motivo (obrigatório)</span>
                  <textarea
                    rows={2}
                    maxLength={300}
                    required
                    value={manualMotivoTexto}
                    onChange={(e) => setManualMotivoTexto(e.target.value)}
                  />
                </label>
              )}

              {manualError && (
                <div className={cx(styles, commonStyles, "alert alert-error")} role="alert">
                  {manualError}
                </div>
              )}

              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  className={cx(styles, commonStyles, "button button-secondary")}
                  type="button"
                  disabled={manualSaving}
                  onClick={() => setManualModalOpen(false)}
                >
                  Cancelar
                </button>
                <button
                  className={cx(styles, commonStyles, "button button-primary")}
                  type="submit"
                  disabled={manualSaving || !manualPerson}
                >
                  {manualSaving ? "Registrando..." : "Confirmar registro manual"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Encerrar Viagem (Gestão) */}
      {closeModalOpen && (
        <div
          className={cx(styles, commonStyles, "modal-backdrop")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="close-trip-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !closeSaving) setCloseModalOpen(false);
          }}
        >
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>Ação corretiva · Gestão</p>
                <h2 id="close-trip-title">Encerrar viagem pela gestão</h2>
              </div>
              <button
                className={cx(styles, commonStyles, "modal-close")}
                type="button"
                aria-label="Fechar"
                disabled={closeSaving}
                onClick={() => setCloseModalOpen(false)}
              >
                ×
              </button>
            </div>
            <form className={cx(styles, commonStyles, "modal-body")} onSubmit={(e) => void handleCloseSubmit(e)}>
              <div className={cx(styles, commonStyles, "warning-box")}>
                <strong>Saída automática imediata</strong>
                Todos os {trip.a_bordo_count} colaborador(es) a bordo receberão saída automática marcada como encerrada pela gestão. Esta ação fica gravada na auditoria.
              </div>
              <label className={cx(styles, commonStyles, "form-field")}>
                <span>Motivo do encerramento (obrigatório)</span>
                <textarea
                  rows={3}
                  maxLength={300}
                  required
                  placeholder="Ex.: Motorista esqueceu de encerrar ao chegar na garagem."
                  value={closeReason}
                  onChange={(e) => setCloseReason(e.target.value)}
                />
              </label>
              {closeError && (
                <div className={cx(styles, commonStyles, "alert alert-error")} role="alert">
                  {closeError}
                </div>
              )}
              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  className={cx(styles, commonStyles, "button button-secondary")}
                  type="button"
                  disabled={closeSaving}
                  onClick={() => setCloseModalOpen(false)}
                >
                  Cancelar
                </button>
                <button
                  className={cx(styles, commonStyles, "button button-danger")}
                  type="submit"
                  disabled={closeSaving}
                >
                  {closeSaving ? "Encerrando..." : "Confirmar encerramento"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <EvidenciaModal target={photoTarget} onClose={() => setPhotoTarget(null)} />
    </div>
  );
}

export function OnibusViagensPage({ codigoViagem, canAdmin, canManual, canExport, onNavigate }: Props) {
  if (codigoViagem) {
    return (
      <TripDetailView
        key={codigoViagem}
        codigoViagem={codigoViagem}
        canAdmin={canAdmin}
        canManual={canManual}
        onNavigate={onNavigate}
      />
    );
  }

  return <TripListView canAdmin={canAdmin} canExport={canExport} onNavigate={onNavigate} />;
}

function TripListView({
  canAdmin,
  canExport,
  onNavigate,
}: {
  canAdmin: boolean;
  canExport: boolean;
  onNavigate: (path: string) => void;
}) {
  const today = todayIsoBr();
  const [de, setDe] = useState(() => shiftIsoDate(today, -6));
  const [ate, setAte] = useState(today);
  const [idVeiculo, setIdVeiculo] = useState<string>("");
  const [idRota, setIdRota] = useState<string>("");
  const [sentido, setSentido] = useState<string>("");
  const [statusFiltro, setStatusFiltro] = useState<OnibusViagemStatusFiltro>("TODAS");
  const [offset, setOffset] = useState(0);

  const [veiculos, setVeiculos] = useState<OnibusVeiculo[]>([]);
  const [rotas, setRotas] = useState<OnibusRota[]>([]);
  const [motoristas, setMotoristas] = useState<OnibusPessoa[]>([]);

  const [items, setItems] = useState<OnibusViagemSummaryItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Modal Abrir Viagem (Gestão)
  const [openModal, setOpenModal] = useState(false);
  const [openVeiculoId, setOpenVeiculoId] = useState("");
  const [openRotaId, setOpenRotaId] = useState("");
  const [openSentido, setOpenSentido] = useState<OnibusSentido>("ENTRADA");
  const [openMotoristaId, setOpenMotoristaId] = useState("");
  const [openMotivo, setOpenMotivo] = useState("");
  const [openSaving, setOpenSaving] = useState(false);
  const [openError, setOpenError] = useState("");
  const openKeyRef = useRef<string>(generateUuid());
  const listSeqRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    void Promise.all([
      onibusApi.listVeiculos(),
      onibusApi.listRotas(),
      canAdmin ? onibusApi.listPessoas({ ativo: true, papel: "MOTORISTA", limit: 100 }) : Promise.resolve(null),
    ])
      .then(([busList, routeList, driverPage]) => {
        setVeiculos(busList);
        setRotas(routeList);
        if (driverPage) setMotoristas(driverPage.items);
      })
      .catch(() => {
        // Os filtros permanecem utilizáveis mesmo sem catálogos auxiliares.
      });
  }, [canAdmin]);

  const isSemRotaFilter = idRota === "__SEM_ROTA__";
  const numericRotaFilter = idRota && !isSemRotaFilter ? Number(idRota) : undefined;

  const loadViagens = useCallback(async () => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    const seq = ++listSeqRef.current;

    setLoading(true);
    setError("");
    try {
      const page = await onibusApi.listViagens(
        {
          de: de || undefined,
          ate: ate || undefined,
          id_veiculo: idVeiculo ? Number(idVeiculo) : undefined,
          id_rota: numericRotaFilter,
          sem_rota: isSemRotaFilter || undefined,
          sentido: (sentido || undefined) as OnibusSentido | undefined,
          status: statusFiltro,
          limit: PAGE_LIMIT,
          offset,
        },
        controller.signal,
      );
      if (controller.signal.aborted || seq !== listSeqRef.current) return;
      setItems(page.items);
      setTotal(page.total);
    } catch (err: unknown) {
      if (controller.signal.aborted || seq !== listSeqRef.current) return;
      setError(messageFromApiError(err));
    } finally {
      if (seq === listSeqRef.current) {
        setLoading(false);
      }
    }
  }, [de, ate, idVeiculo, numericRotaFilter, isSemRotaFilter, sentido, statusFiltro, offset]);

  useEffect(() => {
    void loadViagens();
    return () => {
      listAbortRef.current?.abort();
    };
  }, [loadViagens]);

  const hasMultipleBuses = veiculos.length > 1;
  const activeBuses = veiculos.filter((v) => v.ativo);
  const singleActiveBus = activeBuses.length === 1 ? activeBuses[0] : null;

  const applyRange = (nextDe: string, nextAte: string) => {
    setDe(nextDe);
    setAte(nextAte);
    setOffset(0);
  };

  const handleExportCsv = async () => {
    setExporting(true);
    setError("");
    try {
      const blob = await onibusApi.exportViagensCsv({
        de: de || undefined,
        ate: ate || undefined,
        id_veiculo: idVeiculo ? Number(idVeiculo) : undefined,
        id_rota: numericRotaFilter,
        sem_rota: isSemRotaFilter || undefined,
        sentido: (sentido || undefined) as OnibusSentido | undefined,
        status: statusFiltro,
      });
      downloadBlob(blob, `onibus-viagens-${de || "inicio"}-a-${ate || "hoje"}.csv`);
      setNotice("CSV de viagens exportado com sucesso (ação registrada na auditoria).");
    } catch (err: unknown) {
      setError(messageFromApiError(err));
    } finally {
      setExporting(false);
    }
  };

  const openGestaoModal = () => {
    const activeBuses = veiculos.filter((v) => v.ativo);
    openKeyRef.current = generateUuid();
    setOpenVeiculoId(activeBuses[0] ? String(activeBuses[0].id_veiculo) : "");
    setOpenRotaId("");
    setOpenSentido("ENTRADA");
    setOpenMotoristaId(motoristas[0] ? String(motoristas[0].id_pessoa) : "");
    setOpenMotivo("");
    setOpenError("");
    setOpenModal(true);
  };

  useEffect(() => {
    if (!openModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !openSaving) setOpenModal(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openModal, openSaving]);

  const handleOpenTripSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const resolvedVeiculoId = openVeiculoId || (singleActiveBus ? String(singleActiveBus.id_veiculo) : "");
    if (!resolvedVeiculoId || !openMotoristaId) {
      setOpenError("Selecione ônibus e motorista.");
      return;
    }
    if (openMotivo.trim().length < 3) {
      setOpenError("Informe o motivo da abertura sem terminal (mínimo 3 caracteres).");
      return;
    }
    setOpenSaving(true);
    setOpenError("");
    try {
      const hasRoute = Boolean(openRotaId);
      const created = await onibusApi.openTripGestao(
        {
          id_veiculo: Number(resolvedVeiculoId),
          id_rota: hasRoute ? Number(openRotaId) : null,
          sentido: hasRoute ? openSentido : null,
          id_pessoa_motorista: Number(openMotoristaId),
          motivo: openMotivo.trim(),
        },
        openKeyRef.current,
      );
      setOpenModal(false);
      onNavigate(`/rh/onibus/viagens/${created.codigo_viagem}`);
    } catch (err: unknown) {
      setOpenError(messageFromApiError(err));
    } finally {
      setOpenSaving(false);
    }
  };

  return (
    <div className={cx(styles, commonStyles, "onibus-page")}>
      <div className={cx(styles, commonStyles, "page-header")}>
        <div>
          <h1 className={cx(styles, commonStyles, "page-title")}>Histórico de viagens</h1>
          <p className={cx(styles, commonStyles, "page-subtitle")}>
            Consulte viagens abertas, encerradas e fechadas automaticamente, abra o detalhe com GPS e lance ações corretivas.
          </p>
        </div>
        <div className={cx(styles, commonStyles, "header-actions")}>
          {canExport && (
            <button
              className={cx(styles, commonStyles, "button button-secondary")}
              type="button"
              disabled={exporting}
              onClick={() => void handleExportCsv()}
            >
              {exporting ? "Exportando..." : "Exportar CSV"}
            </button>
          )}
          {canAdmin && (
            <button
              className={cx(styles, commonStyles, "button button-primary")}
              type="button"
              onClick={openGestaoModal}
            >
              + Abrir viagem (Gestão)
            </button>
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
          <div className={cx(styles, commonStyles, "filter-group")}>
            <div className={cx(styles, commonStyles, "quick-range-row")}>
              <button
                className={cx(styles, commonStyles, "preset-chip")}
                type="button"
                onClick={() => applyRange(today, today)}
              >
                Hoje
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
          </div>
          <span className={cx(styles, commonStyles, "subtext")}>
            {total} {total === 1 ? "viagem" : "viagens"}
          </span>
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
                  setOffset(0);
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
                  setOffset(0);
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
                    setOffset(0);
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
            <label className={cx(styles, commonStyles, "select-field")}>
              <span>Rota</span>
              <select
                value={idRota}
                onChange={(e) => {
                  setIdRota(e.target.value);
                  setOffset(0);
                }}
              >
                <option value="">Todas</option>
                <option value="__SEM_ROTA__">Trajeto livre (sem rota)</option>
                {rotas.map((r) => (
                  <option key={r.id_rota} value={r.id_rota}>
                    {r.nome}
                  </option>
                ))}
              </select>
            </label>
            <label className={cx(styles, commonStyles, "select-field")}>
              <span>Sentido</span>
              <select
                value={sentido}
                onChange={(e) => {
                  setSentido(e.target.value);
                  setOffset(0);
                }}
              >
                <option value="">Todos</option>
                <option value="ENTRADA">Entrada</option>
                <option value="SAIDA">Saída</option>
              </select>
            </label>
            <label className={cx(styles, commonStyles, "select-field")}>
              <span>Situação</span>
              <select
                value={statusFiltro}
                onChange={(e) => {
                  setStatusFiltro(e.target.value as OnibusViagemStatusFiltro);
                  setOffset(0);
                }}
              >
                <option value="TODAS">Todas</option>
                <option value="ABERTA">Abertas</option>
                <option value="ENCERRADA">Encerradas</option>
                <option value="FECHADA_AUTOMATICO">Fechadas automaticamente</option>
              </select>
            </label>
          </div>
        </div>

        {loading ? (
          <LoadingState label="Carregando histórico de viagens..." />
        ) : items.length === 0 ? (
          <div className={cx(styles, commonStyles, "empty-state")}>
            <h3>Nenhuma viagem encontrada para os filtros selecionados</h3>
            <p>Ajuste o período ou os filtros acima para consultar outras viagens.</p>
          </div>
        ) : (
          <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
            <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
              <thead>
                <tr>
                  <th>Início / Fim</th>
                  <th>Ônibus e Rota</th>
                  <th>Motorista</th>
                  <th>Situação</th>
                  <th>Embarques</th>
                  <th>KM</th>
                  <th style={{ textAlign: "right" }}>Ações</th>
                </tr>
              </thead>
              <tbody>
                {items.map((trip) => (
                  <tr key={trip.codigo_viagem}>
                    <td data-label="Início / Fim">
                      <strong>{formatApiDateTime(trip.iniciada_em)}</strong>
                      <span className={cx(styles, commonStyles, "subtext")}>
                        {trip.encerrada_em
                          ? `Fim ${formatApiTime(trip.encerrada_em)} (${trip.duracao_minutos ?? 0} min)`
                          : "Em andamento"}
                      </span>
                    </td>
                    <td data-label="Ônibus e Rota">
                      <strong>{trip.nome_veiculo}</strong>
                      <span className={cx(styles, commonStyles, "subtext")}>
                        {trip.nome_rota ?? "Trajeto livre (Cobli)"}
                        {trip.sentido ? ` · ${trip.sentido === "ENTRADA" ? "Entrada" : "Saída"}` : ""}
                      </span>
                    </td>
                    <td data-label="Motorista">
                      <strong>{trip.nome_motorista}</strong>
                      <span className={cx(styles, commonStyles, "subtext")}>
                        Abertura: {trip.abertura_por}
                        {trip.aberta_offline ? " (offline)" : ""}
                      </span>
                    </td>
                    <td data-label="Situação">
                      <div className={cx(styles, commonStyles, "tag-row")}>
                        <TripStatusBadge trip={trip} />
                        {trip.pendentes_count > 0 && (
                          <span className={cx(styles, commonStyles, "tag tag-danger")}>
                            {trip.pendentes_count} pend.
                          </span>
                        )}
                      </div>
                    </td>
                    <td data-label="Embarques">
                      <strong>{trip.total_embarques}</strong>
                      <span className={cx(styles, commonStyles, "subtext")}>
                        {trip.embarques_faciais} facial · {trip.embarques_manuais} manual
                      </span>
                    </td>
                    <td data-label="KM"><span>{trip.distancia_km !== null ? formatKm(trip.distancia_km) : "—"}</span></td>
                    <td data-card-actions="true" className={cx(styles, commonStyles, "table-cell-right")}>
                      <button
                        className={cx(styles, commonStyles, "table-action")}
                        type="button"
                        onClick={() => onNavigate(`/rh/onibus/viagens/${trip.codigo_viagem}`)}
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

        {total > PAGE_LIMIT && (
          <div className={cx(styles, commonStyles, "pagination-bar")}>
            <span>
              Exibindo {offset + 1}–{Math.min(offset + PAGE_LIMIT, total)} de {total}
            </span>
            <div className={cx(styles, commonStyles, "pagination-buttons")}>
              <button
                className={cx(styles, commonStyles, "button button-secondary")}
                type="button"
                disabled={offset === 0}
                onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_LIMIT))}
              >
                Anterior
              </button>
              <button
                className={cx(styles, commonStyles, "button button-secondary")}
                type="button"
                disabled={offset + PAGE_LIMIT >= total}
                onClick={() => setOffset((prev) => prev + PAGE_LIMIT)}
              >
                Próxima
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Modal Abrir Viagem sem Terminal (Gestão) */}
      {openModal && (
        <div
          className={cx(styles, commonStyles, "modal-backdrop")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="open-trip-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !openSaving) setOpenModal(false);
          }}
        >
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>Ação corretiva · Gestão</p>
                <h2 id="open-trip-title">Abrir viagem sem terminal</h2>
              </div>
              <button
                className={cx(styles, commonStyles, "modal-close")}
                type="button"
                aria-label="Fechar"
                disabled={openSaving}
                onClick={() => setOpenModal(false)}
              >
                ×
              </button>
            </div>
            <form className={cx(styles, commonStyles, "modal-body")} onSubmit={(e) => void handleOpenTripSubmit(e)}>
              <div className={cx(styles, commonStyles, "info-box")}>
                Use quando o terminal estiver sem bateria, em manutenção ou ausente. Após abrir, a supervisão poderá lançar os embarques manualmente nesta viagem.
              </div>
              <div className={cx(styles, commonStyles, singleActiveBus ? "" : "field-grid-two")}>
                {singleActiveBus ? (
                  <div className={cx(styles, commonStyles, "selected-person-pill")}>
                    <span>
                      <strong>Ônibus:</strong> {singleActiveBus.nome}
                      {singleActiveBus.placa ? ` (${singleActiveBus.placa})` : ""}
                    </span>
                  </div>
                ) : (
                  <label className={cx(styles, commonStyles, "form-field")}>
                    <span>Ônibus</span>
                    <select
                      required
                      value={openVeiculoId}
                      onChange={(e) => setOpenVeiculoId(e.target.value)}
                    >
                      <option value="">Selecione...</option>
                      {activeBuses.map((v) => (
                        <option key={v.id_veiculo} value={v.id_veiculo}>
                          {v.nome}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <label className={cx(styles, commonStyles, "form-field")}>
                  <span>Motorista</span>
                  <select
                    required
                    value={openMotoristaId}
                    onChange={(e) => setOpenMotoristaId(e.target.value)}
                  >
                    <option value="">Selecione...</option>
                    {motoristas.map((m) => (
                      <option key={m.id_pessoa} value={m.id_pessoa}>
                        {m.nome_completo} ({m.matricula})
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className={cx(styles, commonStyles, "field-grid-two")}>
                <label className={cx(styles, commonStyles, "form-field")}>
                  <span>Rota (opcional — padrão Cobli livre)</span>
                  <select
                    value={openRotaId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setOpenRotaId(nextId);
                      const found = rotas.find((r) => String(r.id_rota) === nextId);
                      if (found) setOpenSentido(found.sentido_padrao);
                    }}
                  >
                    <option value="">Trajeto livre (GPS Cobli)</option>
                    {rotas
                      .filter((r) => r.ativo)
                      .map((r) => (
                        <option key={r.id_rota} value={r.id_rota}>
                          {r.nome}
                        </option>
                      ))}
                  </select>
                </label>

                {openRotaId && (
                  <label className={cx(styles, commonStyles, "form-field")}>
                    <span>Sentido</span>
                    <select
                      value={openSentido}
                      onChange={(e) => setOpenSentido(e.target.value as OnibusSentido)}
                    >
                      <option value="ENTRADA">Entrada</option>
                      <option value="SAIDA">Saída</option>
                    </select>
                  </label>
                )}
              </div>

              <label className={cx(styles, commonStyles, "form-field")}>
                <span>Motivo da abertura sem terminal (obrigatório)</span>
                <textarea
                  rows={3}
                  maxLength={300}
                  required
                  placeholder="Ex.: Celular do ônibus em recarga na garagem."
                  value={openMotivo}
                  onChange={(e) => setOpenMotivo(e.target.value)}
                />
              </label>

              {openError && (
                <div className={cx(styles, commonStyles, "alert alert-error")} role="alert">
                  {openError}
                </div>
              )}

              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  className={cx(styles, commonStyles, "button button-secondary")}
                  type="button"
                  disabled={openSaving}
                  onClick={() => setOpenModal(false)}
                >
                  Cancelar
                </button>
                <button
                  className={cx(styles, commonStyles, "button button-primary")}
                  type="submit"
                  disabled={openSaving}
                >
                  {openSaving ? "Abrindo..." : "Abrir viagem"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
