/**
 * Página Painel Agora (`/rh/onibus`): acompanhamento ao vivo das viagens em andamento,
 * KPIs operacionais do dia, contagem de pendências e status online/offline dos terminais.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import styles from "./OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { messageFromApiError } from "../../../shared/api/apiError";
import { LoadingState } from "../../../shared/components/LoadingState";
import {
  formatApiDateTime,
  formatApiTime,
  formatKm,
  formatMotivoManual,
  formatOrigemEmbarque,
  onibusApi,
} from "../api";
import { PessoasABordoPanel } from "../components/PessoasABordoPanel";
import { OnibusTrajetoMap } from "../components/OnibusTrajetoMap";
import type { OnibusPainelResponse } from "../types";

type Props = {
  canManual: boolean;
  canAdmin: boolean;
  onNavigate: (path: string) => void;
};

const POLLING_INTERVAL_MS = 30_000;

export function OnibusAgoraPage({ canManual, canAdmin, onNavigate }: Props) {
  const [painel, setPainel] = useState<OnibusPainelResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [expandedTrips, setExpandedTrips] = useState<Record<number, boolean>>({});
  const [mapVisibleTrips, setMapVisibleTrips] = useState<Record<number, boolean>>({});
  const [liveRefreshTick, setLiveRefreshTick] = useState(0);
  const [tabVisible, setTabVisible] = useState(() =>
    typeof document === "undefined" ? true : document.visibilityState === "visible",
  );
  const lastFetchedAtRef = useRef<number>(0);
  const inFlightRef = useRef(false);

  const fetchPainel = useCallback(async (isInitial = false) => {
    if (!isInitial && inFlightRef.current) return;
    inFlightRef.current = true;
    if (isInitial) {
      setLoading(true);
    } else {
      setRefreshing(true);
    }
    setError("");
    try {
      const data = await onibusApi.getPainel();
      setPainel(data);
      if (!isInitial) {
        setLiveRefreshTick((prev) => prev + 1);
      }
      lastFetchedAtRef.current = Date.now();
    } catch (err: unknown) {
      setError(messageFromApiError(err));
    } finally {
      inFlightRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchPainel(true);
  }, [fetchPainel]);

  // Decisão 2A: polling stateless de 30s pausado automaticamente quando a aba fica oculta.
  useEffect(() => {
    const handleVisibility = () => {
      const visible = document.visibilityState === "visible";
      setTabVisible(visible);
      if (visible && Date.now() - lastFetchedAtRef.current >= POLLING_INTERVAL_MS / 2) {
        void fetchPainel(false);
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void fetchPainel(false);
      }
    }, POLLING_INTERVAL_MS);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      window.clearInterval(intervalId);
    };
  }, [fetchPainel]);

  const toggleExpand = (idViagem: number, currentExpanded: boolean) => {
    setExpandedTrips((prev) => ({ ...prev, [idViagem]: !currentExpanded }));
  };

  const toggleMapVisible = (idViagem: number, currentVisible: boolean) => {
    setMapVisibleTrips((prev) => ({ ...prev, [idViagem]: !currentVisible }));
  };

  if (loading && !painel) {
    return <LoadingState label="Carregando situação ao vivo do Controle do Ônibus..." />;
  }

  const kpis = painel?.kpis_dia;
  const openTrips = painel?.viagens_abertas ?? [];
  const terminals = painel?.terminais ?? [];

  return (
    <div className={cx(styles, commonStyles, "onibus-page")}>
      <div className={cx(styles, commonStyles, "page-header")}>
        <div>
          <h1 className={cx(styles, commonStyles, "page-title")}>Controle do Ônibus · Agora</h1>
          <p className={cx(styles, commonStyles, "page-subtitle")}>
            Acompanhamento em tempo real das viagens abertas, colaboradores a bordo e saúde dos terminais.
          </p>
        </div>
        <div className={cx(styles, commonStyles, "header-actions")}>
          <span className={cx(styles, commonStyles, "live-pill")} title="Atualização automática a cada 30 segundos enquanto esta aba está aberta">
            <span className={cx(styles, commonStyles, `live-dot${tabVisible ? "" : " live-dot-paused"}`)} aria-hidden="true" />
            {tabVisible ? "Auto 30s" : "Pausado em 2º plano"}
            {painel?.atualizado_em ? ` · ${formatApiTime(painel.atualizado_em)}` : ""}
          </span>
          <button
            className={cx(styles, commonStyles, "button button-secondary")}
            type="button"
            disabled={refreshing}
            onClick={() => void fetchPainel(false)}
          >
            {refreshing ? "Atualizando..." : "Atualizar agora"}
          </button>
          <button
            className={cx(styles, commonStyles, "button button-secondary")}
            type="button"
            onClick={() => onNavigate("/rh/onibus/viagens")}
          >
            Histórico de viagens
          </button>
        </div>
      </div>

      {error && (
        <div className={cx(styles, commonStyles, "alert alert-error")} role="alert">
          {error}
        </div>
      )}

      {(painel?.pendentes_reconhecimento_count ?? 0) > 0 && (
        <div className={cx(styles, commonStyles, "pending-banner")} role="status">
          <div>
            <strong>
              {painel?.pendentes_reconhecimento_count === 1
                ? "1 pendência de reconhecimento aguardando supervisão"
                : `${painel?.pendentes_reconhecimento_count} pendências de reconhecimento aguardando supervisão`}
            </strong>
            <p>
              Falhas de leitura no terminal precisam ser registradas ou descartadas em até 24h após o encerramento da viagem.
            </p>
          </div>
          {canManual && (
            <button
              className={cx(styles, commonStyles, "button button-primary")}
              type="button"
              onClick={() => onNavigate("/rh/onibus/pendencias")}
            >
              Abrir pendências ({painel?.pendentes_reconhecimento_count})
            </button>
          )}
        </div>
      )}

      <section className={cx(styles, commonStyles, "summary-strip")} aria-label="Resumo operacional de hoje">
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Viagens abertas</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{kpis?.viagens_abertas ?? 0}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>
            {kpis?.viagens_concluidas_hoje ?? 0} concluída(s) hoje
          </span>
        </div>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>A bordo agora</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{kpis?.colaboradores_a_bordo ?? 0}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>
            {openTrips.length === 1 ? "Em 1 ônibus em rota" : `Em ${openTrips.length} ônibus em rota`}
          </span>
        </div>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Embarques hoje</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{kpis?.embarques_hoje ?? 0}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>
            {kpis?.embarques_faciais_hoje ?? 0} faciais · {kpis?.embarques_manuais_hoje ?? 0} manuais
          </span>
        </div>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Pendências abertas</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>
            {kpis?.pendencias_abertas ?? 0}
          </strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>
            {canManual ? (
              <button
                className={cx(styles, commonStyles, "table-action")}
                type="button"
                onClick={() => onNavigate("/rh/onibus/pendencias")}
              >
                Ir para fila de supervisão →
              </button>
            ) : (
              "Fila da supervisão"
            )}
          </span>
        </div>
      </section>

      {openTrips.length > 0 && (
        <PessoasABordoPanel
          trips={openTrips}
          atualizadoEm={painel?.atualizado_em}
          onNavigate={onNavigate}
        />
      )}

      <section className={cx(styles, commonStyles, "panel")} aria-labelledby="agora-viagens-title">
        <div className={cx(styles, commonStyles, "panel-toolbar")}>
          <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
            <h2 id="agora-viagens-title">Viagens em andamento</h2>
            <p>Lista detalhada separada por ônibus ativo, com rota, motorista e status do terminal.</p>
          </div>
          <div className={cx(styles, commonStyles, "toolbar-actions")}>
            {canAdmin && (
              <button
                className={cx(styles, commonStyles, "button button-secondary")}
                type="button"
                onClick={() => onNavigate("/rh/onibus/viagens")}
              >
                Abrir / gerenciar viagens
              </button>
            )}
          </div>
        </div>

        {openTrips.length === 0 ? (
          <div className={cx(styles, commonStyles, "empty-state")}>
            <h3>Nenhuma viagem aberta neste momento</h3>
            <p>
              Assim que um motorista iniciar uma viagem no terminal do ônibus (ou a gestão abrir uma viagem sem terminal), o acompanhamento ao vivo aparecerá aqui automaticamente.
            </p>
          </div>
        ) : (
          <div className={cx(styles, commonStyles, "trip-card-list")}>
            {openTrips.map((trip) => {
              const expanded = expandedTrips[trip.id_viagem] ?? true;
              const mapVisible = mapVisibleTrips[trip.id_viagem] ?? openTrips.length <= 2;
              return (
                <article className={cx(styles, commonStyles, "trip-card")} key={trip.codigo_viagem}>
                  <div className={cx(styles, commonStyles, "trip-card-header")}>
                    <div className={cx(styles, commonStyles, "trip-card-main")}>
                      <div className={cx(styles, commonStyles, "trip-card-title")}>
                        <h3>{trip.nome_veiculo}</h3>
                        {trip.placa_veiculo && (
                          <span className={cx(styles, commonStyles, "tag tag-navy mono")}>
                            {trip.placa_veiculo}
                          </span>
                        )}
                        {trip.sentido && (
                          <span className={cx(styles, commonStyles, `tag ${trip.sentido === "ENTRADA" ? "tag-blue" : "tag-navy"}`)}>
                            {trip.sentido === "ENTRADA" ? "Entrada" : "Saída"}
                          </span>
                        )}
                        {trip.abertura_por === "GESTAO" ? (
                          <span className={cx(styles, commonStyles, "tag tag-warning")}>Aberta pela gestão</span>
                        ) : (
                          <span className={cx(styles, commonStyles, `tag ${trip.terminal_online ? "tag-active" : "tag-danger"}`)}>
                            {trip.terminal_online ? "Terminal online" : "Terminal sem contato"}
                          </span>
                        )}
                        {trip.pendentes_viagem_count > 0 && (
                          <span className={cx(styles, commonStyles, "tag tag-warning")}>
                            {trip.pendentes_viagem_count} pendência(s)
                          </span>
                        )}
                      </div>
                      <div className={cx(styles, commonStyles, "trip-card-meta")}>
                        <span><strong>Rota:</strong> {trip.nome_rota ?? "Trajeto livre (Cobli)"}</span>
                        <span><strong>Motorista:</strong> {trip.nome_motorista}</span>
                        <span><strong>Início:</strong> {formatApiTime(trip.iniciada_em)}</span>
                        <span><strong>Fecha auto:</strong> {formatApiTime(trip.fecha_automatico_em)}</span>
                        {trip.distancia_km !== null && (
                          <span><strong>Distância:</strong> {formatKm(trip.distancia_km)}</span>
                        )}
                        {trip.terminal_apelido && (
                          <span>
                            <strong>Terminal:</strong> {trip.terminal_apelido}
                            {trip.terminal_ultimo_contato_em ? ` (último sinal ${formatApiTime(trip.terminal_ultimo_contato_em)})` : ""}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className={cx(styles, commonStyles, "trip-card-right")}>
                      <div className={cx(styles, commonStyles, "aboard-counter")}>
                        <strong>{trip.a_bordo_count}</strong>
                        <span>a bordo</span>
                      </div>
                      <button
                        className={cx(styles, commonStyles, "button button-secondary")}
                        type="button"
                        aria-expanded={mapVisible}
                        onClick={() => toggleMapVisible(trip.id_viagem, mapVisible)}
                      >
                        {mapVisible ? "Ocultar mapa" : "Ver mapa ao vivo"}
                      </button>
                      <button
                        className={cx(styles, commonStyles, "button button-secondary")}
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => toggleExpand(trip.id_viagem, expanded)}
                      >
                        {expanded ? "Ocultar lista" : "Ver a bordo"}
                      </button>
                      <button
                        className={cx(styles, commonStyles, "table-action")}
                        type="button"
                        onClick={() => onNavigate(`/rh/onibus/viagens/${trip.codigo_viagem}`)}
                      >
                        Detalhar →
                      </button>
                    </div>
                  </div>

                  {mapVisible && (
                    <OnibusTrajetoMap
                      codigoViagem={trip.codigo_viagem}
                      isLive
                      height={460}
                      refreshToken={liveRefreshTick}
                      onNavigate={onNavigate}
                    />
                  )}

                  {expanded && (
                    <div className={cx(styles, commonStyles, "trip-card-body")}>
                      {trip.a_bordo.length === 0 ? (
                        <p className={cx(styles, commonStyles, "subtext")}>
                          Nenhum embarque registrado nesta viagem até o momento.
                        </p>
                      ) : (
                        <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")}>
                          <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                            <thead>
                              <tr>
                                <th>Colaborador</th>
                                <th>Matrícula</th>
                                <th>Setor</th>
                                <th>Embarque</th>
                                <th>Registro</th>
                              </tr>
                            </thead>
                            <tbody>
                              {trip.a_bordo.map((person) => (
                                <tr key={person.codigo_embarque}>
                                  <td data-label="Colaborador"><strong>{person.nome_completo}</strong></td>
                                  <td data-label="Matrícula"><span className={cx(styles, commonStyles, "mono")}>{person.matricula}</span></td>
                                  <td data-label="Setor"><span>{person.setor_trabalho ?? "—"}</span></td>
                                  <td data-label="Embarque"><span>{formatApiTime(person.embarque_em)}</span></td>
                                  <td data-label="Registro">
                                    <div className={cx(styles, commonStyles, "tag-row")}>
                                      <span
                                        className={cx(
                                          styles,
                                          commonStyles,
                                          `tag ${person.origem === "FACIAL" ? "tag-active" : "tag-warning"}`,
                                        )}
                                      >
                                        {formatOrigemEmbarque(person.origem)}
                                      </span>
                                      {person.motivo_manual && (
                                        <span className={cx(styles, commonStyles, "tag tag-inactive")}>
                                          {formatMotivoManual(person.motivo_manual)}
                                        </span>
                                      )}
                                      {person.registrado_offline && (
                                        <span className={cx(styles, commonStyles, "tag tag-blue")}>Offline</span>
                                      )}
                                      {person.sem_localizacao && (
                                        <span className={cx(styles, commonStyles, "tag tag-inactive")}>Sem GPS</span>
                                      )}
                                    </div>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className={cx(styles, commonStyles, "panel")} aria-labelledby="agora-terminais-title">
        <div className={cx(styles, commonStyles, "panel-toolbar")}>
          <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
            <h2 id="agora-terminais-title">Terminais ativos</h2>
            <p>Status de pareamento e comunicação recente dos celulares instalados nos ônibus.</p>
          </div>
          {canAdmin && (
            <button
              className={cx(styles, commonStyles, "button button-secondary")}
              type="button"
              onClick={() => onNavigate("/rh/onibus/cadastros")}
            >
              Gerenciar terminais
            </button>
          )}
        </div>

        {terminals.length === 0 ? (
          <div className={cx(styles, commonStyles, "empty-state")}>
            <h3>Nenhum terminal ativo cadastrado</h3>
            <p>Cadastre e pareie os aparelhos na tela de Ônibus, rotas e terminais.</p>
          </div>
        ) : (
          <div className={cx(styles, commonStyles, "terminal-grid")}>
            {terminals.map((term) => (
              <div className={cx(styles, commonStyles, "terminal-card")} key={term.codigo_terminal}>
                <div className={cx(styles, commonStyles, "terminal-card-top")}>
                  <strong>{term.apelido}</strong>
                  <span
                    className={cx(
                      styles,
                      commonStyles,
                      `tag ${!term.pareado ? "tag-inactive" : term.online ? "tag-active" : "tag-warning"}`,
                    )}
                  >
                    {!term.pareado ? "Não pareado" : term.online ? "Online" : "Sem contato"}
                  </span>
                </div>
                <div className={cx(styles, commonStyles, "terminal-meta")}>
                  <span>Ônibus: <strong>{term.nome_veiculo ?? "Sem vínculo (reserva)"}</strong></span>
                  <span>Último contato: {formatApiDateTime(term.ultimo_contato_em, "Nunca")}</span>
                  {term.versao_modelo_facial && (
                    <span className={cx(styles, commonStyles, "mono")}>{term.versao_modelo_facial}</span>
                  )}
                </div>
                {term.viagem_aberta_codigo && (
                  <button
                    className={cx(styles, commonStyles, "table-action")}
                    type="button"
                    onClick={() => onNavigate(`/rh/onibus/viagens/${term.viagem_aberta_codigo}`)}
                  >
                    Ver viagem aberta →
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
