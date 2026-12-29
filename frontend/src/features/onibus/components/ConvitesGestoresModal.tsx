/**
 * Modal de geração e gestão dos links mágicos para gestores (`/rh/onibus/pessoas`).
 *
 * Permite ao RH emitir URLs exclusivas por gestor/setor (`/onibus/cadastro?t=<token>`),
 * copiar o endereço pronto em 1 clique, acompanhar quantos colaboradores cada link já
 * cadastrou e revogar ou regenerar convites individualmente.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import styles from "../pages/OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { messageFromApiError } from "../../../shared/api/apiError";
import { parseUtcTimestamp } from "../../../shared/dateTime";
import { formatApiDateTime, onibusApi } from "../api";
import { copyTextSafely } from "./PinInput";
import type {
  OnibusConviteGestor,
  OnibusConviteGestorEmitido,
} from "../types";

type Props = {
  canAdmin: boolean;
  onClose: () => void;
};

function resolveStatusInfo(convite: OnibusConviteGestor): {
  label: string;
  tagClass: string;
  isUsable: boolean;
} {
  if (!convite.ativo || convite.revogado_em) {
    return { label: "Encerrado", tagClass: "tag-danger", isUsable: false };
  }
  if (convite.expira_em && parseUtcTimestamp(convite.expira_em).getTime() <= Date.now()) {
    return { label: "Expirado", tagClass: "tag-warning", isUsable: false };
  }
  return { label: "Ativo", tagClass: "tag-active", isUsable: true };
}

export function ConvitesGestoresModal({ canAdmin, onClose }: Props) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [convites, setConvites] = useState<OnibusConviteGestor[]>([]);

  const [nomeGestor, setNomeGestor] = useState("");
  const [setorTrabalho, setSetorTrabalho] = useState("");
  const [expiraEmDias, setExpiraEmDias] = useState("");

  const [emitido, setEmitido] = useState<OnibusConviteGestorEmitido | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<number | null>(null);
  const [confirmRegenerateId, setConfirmRegenerateId] = useState<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const loadConvites = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setConvites(await onibusApi.listConvitesGestor());
    } catch (err: unknown) {
      setError(messageFromApiError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConvites();
  }, [loadConvites]);

  const fullUrl = emitido ? `${window.location.origin}${emitido.caminho_relativo}` : "";

  const handleCopyUrl = async () => {
    if (!fullUrl) return;
    const ok = await copyTextSafely(fullUrl);
    if (!ok) {
      setCopiedUrl(false);
      setError("Não foi possível copiar automaticamente. Selecione o link no campo verde e copie manualmente.");
      return;
    }
    setError("");
    setCopiedUrl(true);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => {
      setCopiedUrl(false);
      copiedTimerRef.current = null;
    }, 2500);
  };

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    setNotice("");
    const cleanedManager = nomeGestor.trim();
    if (cleanedManager.length < 2) {
      setError("Informe o nome ou identificação do gestor (mínimo 2 caracteres).");
      return;
    }

    const parsedDays = expiraEmDias.trim() ? Number(expiraEmDias.trim()) : null;
    if (parsedDays !== null && (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 365)) {
      setError("A validade deve ficar entre 1 e 365 dias (ou em branco para não expirar).");
      return;
    }

    setSaving(true);
    try {
      const created = await onibusApi.createConviteGestor({
        nome_gestor: cleanedManager,
        setor_trabalho: setorTrabalho.trim() || null,
        expira_em_dias: parsedDays,
      });
      setEmitido(created);
      setCopiedUrl(false);
      setNomeGestor("");
      setSetorTrabalho("");
      setExpiraEmDias("");
      setNotice(`Link gerado para "${created.convite.nome_gestor}".`);
      await loadConvites();
    } catch (err: unknown) {
      setError(messageFromApiError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleRegenerate = async (item: OnibusConviteGestor) => {
    setError("");
    setNotice("");
    setSaving(true);
    try {
      const regenerated = await onibusApi.regenerateConviteGestor(item.id_convite);
      setEmitido(regenerated);
      setCopiedUrl(false);
      setConfirmRevokeId(null);
      setConfirmRegenerateId(null);
      setNotice(
        `Novo link emitido para "${item.nome_gestor}". O endereço anterior foi invalidado imediatamente.`,
      );
      await loadConvites();
    } catch (err: unknown) {
      setError(messageFromApiError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleRevoke = async (item: OnibusConviteGestor) => {
    setError("");
    setNotice("");
    setSaving(true);
    try {
      await onibusApi.revokeConviteGestor(item.id_convite);
      setConfirmRevokeId(null);
      setConfirmRegenerateId(null);
      if (emitido?.convite.id_convite === item.id_convite) {
        setEmitido(null);
      }
      setNotice(
        `Link de "${item.nome_gestor}" encerrado. Quem já foi cadastrado continua ativo no ônibus.`,
      );
      await loadConvites();
    } catch (err: unknown) {
      setError(messageFromApiError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className={cx(styles, commonStyles, "modal-backdrop")}
      role="dialog"
      aria-modal="true"
      aria-labelledby="convites-gestor-title"
    >
      <div className={cx(styles, commonStyles, "modal-card modal-card-wide")}>
        <div className={cx(styles, commonStyles, "modal-header")}>
          <div>
            <p className={cx(styles, commonStyles, "modal-kicker")}>CADASTRO PELOS GESTORES</p>
            <h2 id="convites-gestor-title">Links exclusivos para gestores</h2>
          </div>
          <button
            type="button"
            className={cx(styles, commonStyles, "modal-close")}
            aria-label="Fechar"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className={cx(styles, commonStyles, "modal-body")}>
          <div className={cx(styles, commonStyles, "info-box")}>
            Gere um link simples para enviar por WhatsApp a cada gestor. Ele abre direto no celular
            sem senha do Portal e cadastra o funcionário com a captura facial em 3 poses.
          </div>

          {error && (
            <div className={cx(styles, commonStyles, "notice notice-error")} role="alert">
              <span>{error}</span>
              <button type="button" aria-label="Fechar aviso" onClick={() => setError("")}>×</button>
            </div>
          )}

          {notice && (
            <div className={cx(styles, commonStyles, "notice notice-success")} role="status">
              <span>{notice}</span>
              <button type="button" aria-label="Fechar aviso" onClick={() => setNotice("")}>×</button>
            </div>
          )}

          {emitido && (
            <div className={cx(styles, commonStyles, "info-box")} style={{ borderColor: "#86efac", background: "#f0fdf4" }}>
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                <strong>
                  Link pronto para {emitido.convite.nome_gestor}
                  {emitido.convite.setor_trabalho ? ` · Setor fixo: ${emitido.convite.setor_trabalho}` : ""}
                </strong>
                <input
                  type="text"
                  readOnly
                  value={fullUrl}
                  onFocus={(event) => event.currentTarget.select()}
                  style={{
                    width: "100%",
                    padding: "8px 10px",
                    borderRadius: "8px",
                    border: "1px solid #bbf7d0",
                    background: "#fff",
                    fontFamily: "ui-monospace, monospace",
                    fontSize: "12.5px",
                  }}
                />
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-primary")}
                    onClick={() => void handleCopyUrl()}
                  >
                    {copiedUrl ? "Link copiado!" : "Copiar link"}
                  </button>
                  <small style={{ color: "#166534" }}>
                    Copie e envie agora — o token completo não é exibido novamente depois de fechar.
                  </small>
                </div>
              </div>
            </div>
          )}

          {canAdmin && (
            <form onSubmit={(event) => void handleCreate(event)} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              <div className={cx(styles, commonStyles, "form-grid")}>
                <label className={cx(styles, commonStyles, "form-field")}>
                  Nome do gestor / unidade *
                  <input
                    type="text"
                    required
                    minLength={2}
                    maxLength={120}
                    value={nomeGestor}
                    onChange={(event) => setNomeGestor(event.target.value)}
                    placeholder="Ex.: João Silva - Loja Macaé"
                  />
                </label>

                <label className={cx(styles, commonStyles, "form-field")}>
                  Setor fixo (opcional)
                  <input
                    type="text"
                    maxLength={100}
                    value={setorTrabalho}
                    onChange={(event) => setSetorTrabalho(event.target.value)}
                    placeholder="Ex.: Loja Macaé (trava o setor no link)"
                  />
                </label>

                <label className={cx(styles, commonStyles, "form-field")}>
                  Validade em dias (opcional)
                  <input
                    type="number"
                    min={1}
                    max={365}
                    value={expiraEmDias}
                    onChange={(event) => setExpiraEmDias(event.target.value)}
                    placeholder="Vazio = sem prazo automático"
                  />
                </label>
              </div>

              <div>
                <button
                  type="submit"
                  className={cx(styles, commonStyles, "button button-primary")}
                  disabled={saving}
                >
                  {saving ? "Gerando link..." : "Gerar link para gestor"}
                </button>
              </div>
            </form>
          )}

          <div className={cx(styles, commonStyles, "table-wrap data-table-scroll-cards")} style={{ marginTop: "6px" }}>
            <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
              <thead>
                <tr>
                  <th>Gestor</th>
                  <th>Setor</th>
                  <th>Cadastros</th>
                  <th>Último uso</th>
                  <th>Situação</th>
                  {canAdmin && <th>Ações</th>}
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={canAdmin ? 6 : 5}>Carregando links de gestores...</td>
                  </tr>
                ) : convites.length === 0 ? (
                  <tr>
                    <td colSpan={canAdmin ? 6 : 5}>Nenhum link criado até o momento.</td>
                  </tr>
                ) : (
                  convites.map((item) => {
                    const statusInfo = resolveStatusInfo(item);
                    return (
                      <tr key={item.id_convite}>
                        <td data-label="Gestor">
                          <div className={cx(styles, commonStyles, "cell-stack")}>
                            <strong>{item.nome_gestor}</strong>
                            <span className={cx(styles, commonStyles, "subtext")}>
                              Por {item.criado_por_nome ?? "RH"}
                              {item.expira_em ? ` · Expira ${formatApiDateTime(item.expira_em)}` : ""}
                            </span>
                          </div>
                        </td>
                        <td data-label="Setor">
                          <span>{item.setor_trabalho ?? "Livre (gestor escolhe)"}</span>
                        </td>
                        <td data-label="Cadastros">
                          <strong>{item.total_cadastros}</strong>
                        </td>
                        <td data-label="Último uso">
                          <span>{item.ultimo_uso_em ? formatApiDateTime(item.ultimo_uso_em) : "Nunca usado"}</span>
                        </td>
                        <td data-label="Situação">
                          <span className={cx(styles, commonStyles, `tag ${statusInfo.tagClass}`)}>
                            {statusInfo.label}
                          </span>
                        </td>
                        {canAdmin && (
                          <td data-card-actions="true" data-label="Ações">
                            <div className={cx(styles, commonStyles, "row-actions")}>
                              {statusInfo.isUsable ? (
                                confirmRegenerateId === item.id_convite ? (
                                  <>
                                    <button
                                      type="button"
                                      className={cx(styles, commonStyles, "table-action table-action-danger")}
                                      disabled={saving}
                                      onClick={() => void handleRegenerate(item)}
                                    >
                                      Confirmar novo link
                                    </button>
                                    <button
                                      type="button"
                                      className={cx(styles, commonStyles, "table-action")}
                                      disabled={saving}
                                      onClick={() => setConfirmRegenerateId(null)}
                                    >
                                      Não
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    className={cx(styles, commonStyles, "table-action")}
                                    disabled={saving}
                                    onClick={() => {
                                      setConfirmRevokeId(null);
                                      setConfirmRegenerateId(item.id_convite);
                                    }}
                                  >
                                    Novo link
                                  </button>
                                )
                              ) : (
                                <button
                                  type="button"
                                  className={cx(styles, commonStyles, "table-action")}
                                  disabled={saving}
                                  onClick={() => void handleRegenerate(item)}
                                >
                                  Reativar link
                                </button>
                              )}
                              {statusInfo.isUsable && confirmRevokeId !== item.id_convite && confirmRegenerateId !== item.id_convite && (
                                <button
                                  type="button"
                                  className={cx(styles, commonStyles, "table-action table-action-danger")}
                                  disabled={saving}
                                  onClick={() => {
                                    setConfirmRegenerateId(null);
                                    setConfirmRevokeId(item.id_convite);
                                  }}
                                >
                                  Encerrar
                                </button>
                              )}
                              {statusInfo.isUsable && confirmRevokeId === item.id_convite && (
                                <>
                                  <button
                                    type="button"
                                    className={cx(styles, commonStyles, "table-action table-action-danger")}
                                    disabled={saving}
                                    onClick={() => void handleRevoke(item)}
                                  >
                                    Confirmar
                                  </button>
                                  <button
                                    type="button"
                                    className={cx(styles, commonStyles, "table-action")}
                                    disabled={saving}
                                    onClick={() => setConfirmRevokeId(null)}
                                  >
                                    Não
                                  </button>
                                </>
                              )}
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className={cx(styles, commonStyles, "modal-actions")}>
          <button
            type="button"
            className={cx(styles, commonStyles, "button button-secondary")}
            onClick={onClose}
          >
            Fechar
          </button>
        </div>
      </div>
    </div>
  );
}
