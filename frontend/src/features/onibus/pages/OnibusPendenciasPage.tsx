/**
 * Página de Pendências da Supervisão (`/rh/onibus/pendencias`, exige `ONIBUS:REGISTRAR_MANUAL`).
 *
 * Permite inspecionar fotos de evidência de leituras faciais recusadas (prazo de 24 h
 * após o fechamento da viagem), confirmar embarque manual vinculando colaborador ou
 * descartar a tentativa com justificativa auditada.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import styles from "./OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { messageFromApiError } from "../../../shared/api/apiError";
import { LoadingState } from "../../../shared/components/LoadingState";
import {
  formatApiDateTime,
  formatMotivoManual,
  formatMotivoRecusa,
  onibusApi,
} from "../api";
import {
  EvidenciaInlineBox,
  EvidenciaModal,
  type EvidenciaPreviewTarget,
} from "../components/EvidenciaViewer";
import type {
  OnibusMotivoManual,
  OnibusPendenciaItem,
  OnibusPendenciaSituacaoFiltro,
  OnibusPessoaSearchItem,
} from "../types";

type Props = {
  canView: boolean;
  onNavigate: (path: string) => void;
};

type SelectedPerson = {
  id_pessoa: number;
  nome_completo: string;
  matricula: string;
  setor_trabalho: string | null;
};

const SITUACAO_OPTIONS: Array<{ value: OnibusPendenciaSituacaoFiltro; label: string }> = [
  { value: "PENDENTE", label: "Pendentes" },
  { value: "REGISTRADA", label: "Registradas" },
  { value: "DESCARTADA", label: "Descartadas" },
  { value: "VENCIDA", label: "Vencidas" },
  { value: "TODAS", label: "Todas" },
];

const DISCARD_PRESETS = [
  "Colaborador já reconhecido em outra tentativa nesta viagem.",
  "Não era colaborador / passagem ao fundo da câmera.",
  "Teste ou leitura acidental no terminal.",
];

const PAGE_LIMIT = 30;

function PendencyCard({
  item,
  canView,
  onResolved,
  onExpandPhoto,
  onNavigate,
}: {
  item: OnibusPendenciaItem;
  canView: boolean;
  onResolved: (message: string) => void;
  onExpandPhoto: (target: EvidenciaPreviewTarget) => void;
  onNavigate: (path: string) => void;
}) {
  const [selectedPerson, setSelectedPerson] = useState<SelectedPerson | null>(null);
  const [searchText, setSearchText] = useState("");
  const [searchResults, setSearchResults] = useState<OnibusPessoaSearchItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [motivoManual, setMotivoManual] = useState<OnibusMotivoManual>("NAO_RECONHECIDO");
  const [motivoManualTexto, setMotivoManualTexto] = useState("");

  const [discardOpen, setDiscardOpen] = useState(false);
  const [discardReason, setDiscardReason] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState("");

  const canAct = item.situacao === "PENDENTE" && !item.fora_do_prazo_24h;

  useEffect(() => {
    const trimmed = searchText.trim();
    if (!canAct || trimmed.length < 3) {
      setSearchResults([]);
      setSearchError("");
      setSearching(false);
      return;
    }

    let cancelled = false;
    setSearching(true);
    setSearchError("");
    const timer = window.setTimeout(() => {
      void onibusApi
        .searchPessoas(trimmed)
        .then((rows) => {
          if (!cancelled) setSearchResults(rows);
        })
        .catch((err: unknown) => {
          if (!cancelled) setSearchError(messageFromApiError(err));
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 260);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchText, canAct]);

  const handleRegister = async () => {
    if (!selectedPerson) {
      setActionError("Selecione o colaborador nas sugestões ou pela busca.");
      return;
    }
    if (motivoManual === "OUTRO" && motivoManualTexto.trim().length < 3) {
      setActionError("Descreva o motivo manual com pelo menos 3 caracteres.");
      return;
    }
    setSubmitting(true);
    setActionError("");
    try {
      const result = await onibusApi.resolvePendenciaRegistrar(item.id_tentativa, {
        id_pessoa: selectedPerson.id_pessoa,
        motivo_manual: motivoManual,
        motivo_manual_texto: motivoManual === "OUTRO" ? motivoManualTexto.trim() : null,
      });
      onResolved(
        `Embarque manual registrado para ${result.nome_completo} (${result.matricula}).`,
      );
    } catch (err: unknown) {
      setActionError(messageFromApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDiscard = async () => {
    if (discardReason.trim().length < 3) {
      setActionError("Informe o motivo do descarte (mínimo 3 caracteres).");
      return;
    }
    setSubmitting(true);
    setActionError("");
    try {
      await onibusApi.discardPendencia(item.id_tentativa, { motivo: discardReason.trim() });
      onResolved(`Pendência #${item.id_tentativa} descartada.`);
    } catch (err: unknown) {
      setActionError(messageFromApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const statusTagClass =
    item.situacao === "PENDENTE"
      ? "tag-warning"
      : item.situacao === "REGISTRADA"
        ? "tag-active"
        : "tag-inactive";

  const cardStateClass =
    item.situacao === "REGISTRADA"
      ? "pendency-card-resolved"
      : item.situacao === "DESCARTADA"
        ? "pendency-card-discarded"
        : item.situacao === "VENCIDA"
          ? "pendency-card-expired"
          : "";

  const subtitle = `${formatApiDateTime(item.ocorrida_em)} · ${item.nome_veiculo ?? "Ônibus"} · ${item.nome_rota ?? "Sem rota"}`;

  return (
    <article className={cx(styles, commonStyles, `pendency-card ${cardStateClass}`)}>
      <div className={cx(styles, commonStyles, "pendency-top")}>
        <div className={cx(styles, commonStyles, "trip-card-main")}>
          <div className={cx(styles, commonStyles, "trip-card-title")}>
            <h3>
              Pendência #{item.id_tentativa} · {formatMotivoRecusa(item.motivo)}
            </h3>
            <span className={cx(styles, commonStyles, `tag ${statusTagClass}`)}>{item.situacao}</span>
            {item.sentido && (
              <span className={cx(styles, commonStyles, `tag ${item.sentido === "ENTRADA" ? "tag-blue" : "tag-navy"}`)}>
                {item.sentido === "ENTRADA" ? "Entrada" : "Saída"}
              </span>
            )}
            {item.fora_do_prazo_24h && item.situacao === "PENDENTE" && (
              <span className={cx(styles, commonStyles, "tag tag-danger")}>Prazo de 24h expirado</span>
            )}
          </div>
          <div className={cx(styles, commonStyles, "trip-card-meta")}>
            <span><strong>Horário:</strong> {formatApiDateTime(item.ocorrida_em)}</span>
            <span><strong>Ônibus:</strong> {item.nome_veiculo ?? "—"}</span>
            <span><strong>Rota:</strong> {item.nome_rota ?? "—"}</span>
            <span><strong>Motorista:</strong> {item.nome_motorista ?? "—"}</span>
            {item.terminal_apelido && <span><strong>Terminal:</strong> {item.terminal_apelido}</span>}
            {item.prazo_expira_em && item.situacao === "PENDENTE" && (
              <span><strong>Prazo 24h até:</strong> {formatApiDateTime(item.prazo_expira_em)}</span>
            )}
            {item.distancia_melhor !== null && (
              <span>
                <strong>Distância:</strong>{" "}
                <span className={cx(styles, commonStyles, "mono")}>
                  {Number(item.distancia_melhor).toFixed(4)}
                  {item.distancia_segunda !== null ? ` / 2ª: ${Number(item.distancia_segunda).toFixed(4)}` : ""}
                </span>
              </span>
            )}
          </div>
        </div>

        {canView && item.codigo_viagem && (
          <button
            className={cx(styles, commonStyles, "table-action")}
            type="button"
            onClick={() => onNavigate(`/rh/onibus/viagens/${item.codigo_viagem}`)}
          >
            Abrir viagem →
          </button>
        )}
      </div>

      <div className={cx(styles, commonStyles, "pendency-grid")}>
        <div>
          <EvidenciaInlineBox
            idEvidencia={item.id_evidencia}
            evidenciaDisponivel={item.evidencia_disponivel}
            label={`Pendência #${item.id_tentativa}`}
            onExpand={(idEvidencia, preloadedUrl) =>
              onExpandPhoto({
                idEvidencia,
                titulo: `Pendência #${item.id_tentativa} · ${formatMotivoRecusa(item.motivo)}`,
                subtitulo: subtitle,
                preloadedUrl,
              })
            }
          />
        </div>

        <div className={cx(styles, commonStyles, "pendency-work")}>
          {canAct ? (
            <>
              {item.sugestoes.length > 0 && (
                <div>
                  <span className={cx(styles, commonStyles, "summary-label")}>
                    Sugestões do sistema (toque para selecionar)
                  </span>
                  <div className={cx(styles, commonStyles, "suggestion-list")} style={{ marginTop: 6 }}>
                    {item.sugestoes.map((sug) => {
                      const isSelected = selectedPerson?.id_pessoa === sug.id_pessoa;
                      const originLabel =
                        sug.origem_sugestao === "CANDIDATO_1"
                          ? `Mais parecido${sug.distancia !== null ? ` (${Number(sug.distancia).toFixed(3)})` : ""}`
                          : sug.origem_sugestao === "CANDIDATO_2"
                            ? `2º parecido${sug.distancia !== null ? ` (${Number(sug.distancia).toFixed(3)})` : ""}`
                            : "Rota habitual";

                      if (sug.ja_embarcou_na_viagem) {
                        return (
                          <button
                            key={`${sug.origem_sugestao}-${sug.id_pessoa}`}
                            className={cx(styles, commonStyles, "suggestion-chip suggestion-chip-boarded")}
                            type="button"
                            title="Esta pessoa já possui embarque registrado nesta viagem. Clique para abrir o descarte."
                            onClick={() => {
                              setDiscardOpen(true);
                              setDiscardReason(
                                `${sug.nome_completo} (${sug.matricula}) já foi reconhecido em outra tentativa nesta viagem.`,
                              );
                            }}
                          >
                            <strong>{sug.nome_completo}</strong>
                            <small>
                              {sug.matricula} · {originLabel} · <strong>Já embarcou (descartar?)</strong>
                            </small>
                          </button>
                        );
                      }

                      return (
                        <button
                          key={`${sug.origem_sugestao}-${sug.id_pessoa}`}
                          className={cx(
                            styles,
                            commonStyles,
                            `suggestion-chip${isSelected ? " suggestion-chip-selected" : ""}`,
                          )}
                          type="button"
                          onClick={() => {
                            setSelectedPerson({
                              id_pessoa: sug.id_pessoa,
                              nome_completo: sug.nome_completo,
                              matricula: sug.matricula,
                              setor_trabalho: sug.setor_trabalho,
                            });
                            setActionError("");
                            setDiscardOpen(false);
                          }}
                        >
                          <strong>{sug.nome_completo}</strong>
                          <small>
                            {sug.matricula}
                            {sug.setor_trabalho ? ` · ${sug.setor_trabalho}` : ""} · {originLabel}
                          </small>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {selectedPerson ? (
                <div className={cx(styles, commonStyles, "selected-person-pill")}>
                  <div>
                    <strong>Colaborador selecionado:</strong> {selectedPerson.nome_completo}{" "}
                    <span className={cx(styles, commonStyles, "mono")}>({selectedPerson.matricula})</span>
                    {selectedPerson.setor_trabalho ? ` · ${selectedPerson.setor_trabalho}` : ""}
                  </div>
                  <button
                    className={cx(styles, commonStyles, "table-action")}
                    type="button"
                    onClick={() => setSelectedPerson(null)}
                  >
                    Trocar
                  </button>
                </div>
              ) : (
                <div className={cx(styles, commonStyles, "form-field")}>
                  <label htmlFor={`pendencia-busca-${item.id_tentativa}`}>
                    Buscar outro colaborador por nome ou matrícula (mín. 3 caracteres)
                  </label>
                  <input
                    id={`pendencia-busca-${item.id_tentativa}`}
                    type="search"
                    placeholder="Ex.: Ana Paula ou COL-101"
                    value={searchText}
                    onChange={(e) => setSearchText(e.target.value)}
                  />
                  {searching && <small>Buscando colaboradores ativos...</small>}
                  {searchError && <small style={{ color: "var(--brand-red)" }}>{searchError}</small>}
                  {!searching && searchText.trim().length >= 3 && searchResults.length === 0 && !searchError && (
                    <small>Nenhum passageiro ativo encontrado para "{searchText.trim()}".</small>
                  )}
                  {searchResults.length > 0 && (
                    <div className={cx(styles, commonStyles, "search-results-box")}>
                      {searchResults.map((p) => (
                        <button
                          key={p.id_pessoa}
                          className={cx(styles, commonStyles, "search-result-btn")}
                          type="button"
                          onClick={() => {
                            setSelectedPerson({
                              id_pessoa: p.id_pessoa,
                              nome_completo: p.nome_completo,
                              matricula: p.matricula,
                              setor_trabalho: p.setor_trabalho,
                            });
                            setSearchText("");
                            setSearchResults([]);
                            setActionError("");
                            setDiscardOpen(false);
                          }}
                        >
                          <span>
                            <strong>{p.nome_completo}</strong>{" "}
                            <span className={cx(styles, commonStyles, "mono")}>{p.matricula}</span>
                            {p.setor_trabalho ? ` · ${p.setor_trabalho}` : ""}
                          </span>
                          <span className={cx(styles, commonStyles, "tag tag-inactive")}>
                            {p.biometria_situacao}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className={cx(styles, commonStyles, "field-grid-two")}>
                <label className={cx(styles, commonStyles, "form-field")}>
                  <span>Motivo do registro manual</span>
                  <select
                    value={motivoManual}
                    onChange={(e) => setMotivoManual(e.target.value as OnibusMotivoManual)}
                  >
                    <option value="NAO_RECONHECIDO">{formatMotivoManual("NAO_RECONHECIDO")}</option>
                    <option value="SEM_BIOMETRIA">{formatMotivoManual("SEM_BIOMETRIA")}</option>
                    <option value="FALHA_TERMINAL">{formatMotivoManual("FALHA_TERMINAL")}</option>
                    <option value="OUTRO">{formatMotivoManual("OUTRO")}</option>
                  </select>
                </label>

                {motivoManual === "OUTRO" && (
                  <label className={cx(styles, commonStyles, "form-field")}>
                    <span>Detalhe do motivo (obrigatório)</span>
                    <input
                      type="text"
                      maxLength={300}
                      placeholder="Descreva brevemente o motivo..."
                      value={motivoManualTexto}
                      onChange={(e) => setMotivoManualTexto(e.target.value)}
                    />
                  </label>
                )}
              </div>

              {actionError && (
                <div className={cx(styles, commonStyles, "alert alert-error")} role="alert">
                  {actionError}
                </div>
              )}

              <div className={cx(styles, commonStyles, "toolbar-actions")}>
                <button
                  className={cx(styles, commonStyles, "button button-primary")}
                  type="button"
                  disabled={submitting || !selectedPerson}
                  onClick={() => void handleRegister()}
                >
                  {submitting ? "Salvando..." : "Confirmar embarque manual"}
                </button>
                <button
                  className={cx(styles, commonStyles, "button button-secondary")}
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setDiscardOpen((open) => !open);
                    setActionError("");
                  }}
                >
                  {discardOpen ? "Cancelar descarte" : "Descartar pendência"}
                </button>
              </div>

              {discardOpen && (
                <div className={cx(styles, commonStyles, "discard-panel")}>
                  <span className={cx(styles, commonStyles, "summary-label")}>
                    Motivo do descarte (auditado)
                  </span>
                  <div className={cx(styles, commonStyles, "preset-row")}>
                    {DISCARD_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        className={cx(styles, commonStyles, "preset-chip")}
                        type="button"
                        onClick={() => setDiscardReason(preset)}
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                  <div className={cx(styles, commonStyles, "form-field")}>
                    <textarea
                      rows={2}
                      maxLength={300}
                      placeholder="Explique por que esta tentativa não gerou embarque..."
                      value={discardReason}
                      onChange={(e) => setDiscardReason(e.target.value)}
                    />
                  </div>
                  <div className={cx(styles, commonStyles, "toolbar-actions")}>
                    <button
                      className={cx(styles, commonStyles, "button button-danger")}
                      type="button"
                      disabled={submitting || discardReason.trim().length < 3}
                      onClick={() => void handleDiscard()}
                    >
                      {submitting ? "Descartando..." : "Confirmar descarte"}
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className={cx(styles, commonStyles, "info-box")}>
              {item.situacao === "REGISTRADA" && (
                <>
                  <strong>Resolvida com embarque manual</strong>{" "}
                  {item.resolvida_por_nome ? `por ${item.resolvida_por_nome}` : ""}{" "}
                  {item.resolvida_em ? `em ${formatApiDateTime(item.resolvida_em)}` : ""}.
                </>
              )}
              {item.situacao === "DESCARTADA" && (
                <>
                  <strong>Descartada</strong>{" "}
                  {item.resolvida_por_nome ? `por ${item.resolvida_por_nome}` : ""}{" "}
                  {item.resolvida_em ? `em ${formatApiDateTime(item.resolvida_em)}` : ""}.
                  {item.motivo_descarte ? ` Motivo: ${item.motivo_descarte}` : ""}
                </>
              )}
              {(item.situacao === "VENCIDA" || item.fora_do_prazo_24h) && (
                <>
                  <strong>Prazo de 24 horas após o encerramento da viagem expirado.</strong>{" "}
                  Mantida para análise e auditoria.
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </article>
  );
}

export function OnibusPendenciasPage({ canView, onNavigate }: Props) {
  const [situacao, setSituacao] = useState<OnibusPendenciaSituacaoFiltro>("PENDENTE");
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<OnibusPendenciaItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [photoTarget, setPhotoTarget] = useState<EvidenciaPreviewTarget | null>(null);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);

  const loadPendencias = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setError("");
    try {
      const page = await onibusApi.listPendencias(
        {
          situacao,
          limit: PAGE_LIMIT,
          offset,
        },
        controller.signal,
      );
      if (seq !== loadSeqRef.current || controller.signal.aborted) return;
      if (page.items.length === 0 && offset > 0 && page.total > 0) {
        const lastValidOffset = Math.floor((page.total - 1) / PAGE_LIMIT) * PAGE_LIMIT;
        setOffset(lastValidOffset);
        return;
      }
      setItems(page.items);
      setTotal(page.total);
    } catch (err: unknown) {
      if (seq !== loadSeqRef.current || controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      setError(messageFromApiError(err));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [situacao, offset]);

  useEffect(() => {
    void loadPendencias();
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [loadPendencias]);

  const handleResolved = (message: string) => {
    setNotice(message);
    void loadPendencias();
  };

  const showingStart = items.length === 0 ? 0 : offset + 1;
  const showingEnd = Math.min(offset + items.length, total);

  return (
    <div className={cx(styles, commonStyles, "onibus-page")}>
      <div className={cx(styles, commonStyles, "page-header")}>
        <div>
          <h1 className={cx(styles, commonStyles, "page-title")}>Pendências de reconhecimento</h1>
          <p className={cx(styles, commonStyles, "page-subtitle")}>
            Fila da supervisão para registrar ou descartar falhas do terminal em até 24h após o fim da viagem.
          </p>
        </div>
        <div className={cx(styles, commonStyles, "header-actions")}>
          <button
            className={cx(styles, commonStyles, "button button-secondary")}
            type="button"
            onClick={() => void loadPendencias()}
          >
            Atualizar fila
          </button>
          {canView && (
            <button
              className={cx(styles, commonStyles, "button button-secondary")}
              type="button"
              onClick={() => onNavigate("/rh/onibus/viagens")}
            >
              Registro manual avulso (Viagens)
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
          <div className={cx(styles, commonStyles, "status-switch")} role="tablist" aria-label="Filtrar por situação">
            {SITUACAO_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="tab"
                aria-selected={situacao === opt.value}
                className={situacao === opt.value ? cx(styles, commonStyles, "status-switch-active") : undefined}
                onClick={() => {
                  setSituacao(opt.value);
                  setOffset(0);
                  setNotice("");
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <span className={cx(styles, commonStyles, "subtext")}>
            {total} {total === 1 ? "ocorrência" : "ocorrências"}
          </span>
        </div>

        {loading ? (
          <LoadingState label="Carregando pendências de reconhecimento..." />
        ) : items.length === 0 ? (
          <div className={cx(styles, commonStyles, "empty-state")}>
            <h3>
              {situacao === "PENDENTE"
                ? "Nenhuma pendência aguardando supervisão"
                : "Nenhuma ocorrência encontrada neste filtro"}
            </h3>
            <p>
              {situacao === "PENDENTE"
                ? canView
                  ? "Tudo em dia! Se um colaborador embarcar sem biometria ou o terminal ficar fora do ar, você pode lançar o registro manual avulso na tela de Viagens."
                  : "Tudo em dia! Nenhuma tentativa pendente aguardando conferência no momento."
                : "Altere o filtro acima para consultar outras situações."}
            </p>
          </div>
        ) : (
          <div className={cx(styles, commonStyles, "pendency-list")}>
            {items.map((item) => (
              <PendencyCard
                key={item.id_tentativa}
                item={item}
                canView={canView}
                onResolved={handleResolved}
                onExpandPhoto={setPhotoTarget}
                onNavigate={onNavigate}
              />
            ))}
          </div>
        )}

        {(total > PAGE_LIMIT || offset > 0) && (
          <div className={cx(styles, commonStyles, "pagination-bar")}>
            <span>
              Exibindo {showingStart}–{showingEnd} de {total}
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

      <EvidenciaModal target={photoTarget} onClose={() => setPhotoTarget(null)} />
    </div>
  );
}
