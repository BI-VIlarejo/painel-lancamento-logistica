/**
 * Página de Colaboradores e Motoristas (`/rh/onibus/pessoas`).
 *
 * Centraliza o cadastro individual e em lote (CSV com prévia atômica), definição do PIN
 * pessoal exclusivo para motoristas e acionamento do `BiometriaModal` (LGPD + captura).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import styles from "./OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { messageFromApiError } from "../../../shared/api/apiError";
import { downloadBlob, onibusApi, parsePeopleCsv } from "../api";
import { BiometriaModal } from "../components/BiometriaModal";
import { ConvitesGestoresModal } from "../components/ConvitesGestoresModal";
import { PinInput, copyTextSafely, generateSecureNumericPin } from "../components/PinInput";
import type {
  OnibusBiometriaSituacao,
  OnibusPessoa,
  OnibusPessoaCsvImportResponse,
  OnibusPessoaCsvRowInput,
  OnibusPessoaPapelFiltro,
  OnibusRota,
} from "../types";

type Props = {
  canAdmin: boolean;
};

type StatusFilter = "ACTIVE" | "INACTIVE" | "ALL";
type BiometryFilter = "ALL" | OnibusBiometriaSituacao;

type PersonForm = {
  nome_completo: string;
  matricula: string;
  setor_trabalho: string;
  eh_passageiro: boolean;
  eh_motorista: boolean;
  id_rota_habitual: string;
};

const PAGE_LIMIT = 50;

const emptyPersonForm = (): PersonForm => ({
  nome_completo: "",
  matricula: "",
  setor_trabalho: "",
  eh_passageiro: true,
  eh_motorista: false,
  id_rota_habitual: "",
});

const CSV_TEMPLATE = [
  "nome;matricula;setor;passageiro;motorista",
  "Maria Silva;COL-201;Expedição;S;N",
  "João Carlos;MOT-002;Transporte;N;S",
].join("\n");

export function OnibusPessoasPage({ canAdmin }: Props) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("ACTIVE");
  const [roleFilter, setRoleFilter] = useState<OnibusPessoaPapelFiltro>("TODOS");
  const [biometryFilter, setBiometryFilter] = useState<BiometryFilter>("ALL");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [offset, setOffset] = useState(0);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);

  const [items, setItems] = useState<OnibusPessoa[]>([]);
  const [total, setTotal] = useState(0);
  const [rotas, setRotas] = useState<OnibusRota[]>([]);

  const [personModal, setPersonModal] = useState<{ open: boolean; editing: OnibusPessoa | null }>({
    open: false,
    editing: null,
  });
  const [personForm, setPersonForm] = useState<PersonForm>(emptyPersonForm);
  const [formError, setFormError] = useState("");

  const [pinTarget, setPinTarget] = useState<OnibusPessoa | null>(null);
  const [pinValue, setPinValue] = useState("");
  const [pinConfirm, setPinConfirm] = useState("");
  const [pinVisible, setPinVisible] = useState(false);
  const [savedPinReveal, setSavedPinReveal] = useState<{
    nome: string;
    matricula: string;
    pin: string;
  } | null>(null);
  const [copiedPin, setCopiedPin] = useState(false);
  const [pinError, setPinError] = useState("");

  const [toggleTarget, setToggleTarget] = useState<{ pessoa: OnibusPessoa; nextActive: boolean } | null>(null);
  const [biometryTarget, setBiometryTarget] = useState<OnibusPessoa | null>(null);
  const [convitesOpen, setConvitesOpen] = useState(false);

  const [csvOpen, setCsvOpen] = useState(false);
  const [csvRawText, setCsvRawText] = useState("");
  const [csvReactivate, setCsvReactivate] = useState(false);
  const [csvParsedRows, setCsvParsedRows] = useState<OnibusPessoaCsvRowInput[]>([]);
  const [csvPreview, setCsvPreview] = useState<OnibusPessoaCsvImportResponse | null>(null);
  const [csvError, setCsvError] = useState("");
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const copiedPinTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copiedPinTimerRef.current !== null) {
        window.clearTimeout(copiedPinTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setOffset(0);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const loadRoutes = useCallback(async () => {
    try {
      setRotas(await onibusApi.listRotas());
    } catch {
      setRotas([]);
    }
  }, []);

  const loadPeople = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setLoadError("");
    try {
      const ativo = statusFilter === "ACTIVE" ? true : statusFilter === "INACTIVE" ? false : undefined;
      const page = await onibusApi.listPessoas(
        {
          ativo,
          papel: roleFilter,
          biometria_situacao: biometryFilter === "ALL" ? undefined : biometryFilter,
          busca: debouncedSearch || undefined,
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
    } catch (error: unknown) {
      if (seq !== loadSeqRef.current || controller.signal.aborted) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      setLoadError(messageFromApiError(error));
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [statusFilter, roleFilter, biometryFilter, debouncedSearch, offset]);

  useEffect(() => {
    void loadRoutes();
  }, [loadRoutes]);

  useEffect(() => {
    void loadPeople();
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [loadPeople]);

  const pageStats = useMemo(() => {
    const passengers = items.filter((p) => p.eh_passageiro).length;
    const drivers = items.filter((p) => p.eh_motorista).length;
    const withBiometry = items.filter((p) => p.biometria_situacao === "CADASTRADA").length;
    return { passengers, drivers, withBiometry };
  }, [items]);

  const openCreateModal = () => {
    setFormError("");
    setPersonForm(emptyPersonForm());
    setPersonModal({ open: true, editing: null });
  };

  const openEditModal = (pessoa: OnibusPessoa) => {
    setFormError("");
    setPersonForm({
      nome_completo: pessoa.nome_completo,
      matricula: pessoa.matricula,
      setor_trabalho: pessoa.setor_trabalho ?? "",
      eh_passageiro: pessoa.eh_passageiro,
      eh_motorista: pessoa.eh_motorista,
      id_rota_habitual: pessoa.id_rota_habitual !== null ? String(pessoa.id_rota_habitual) : "",
    });
    setPersonModal({ open: true, editing: pessoa });
  };

  const submitPerson = async (event: FormEvent) => {
    event.preventDefault();
    setFormError("");
    if (!personForm.eh_passageiro && !personForm.eh_motorista) {
      setFormError("Marque pelo menos um papel: passageiro, motorista ou ambos.");
      return;
    }

    setSaving(true);
    try {
      const cleanMatricula = personForm.matricula.trim().toUpperCase();
      if (personModal.editing) {
        await onibusApi.updatePessoa(personModal.editing.id_pessoa, {
          nome_completo: personForm.nome_completo.trim(),
          matricula: cleanMatricula,
          setor_trabalho: personForm.setor_trabalho.trim() || null,
          eh_passageiro: personForm.eh_passageiro,
          eh_motorista: personForm.eh_motorista,
          id_rota_habitual: personForm.id_rota_habitual ? Number(personForm.id_rota_habitual) : null,
        });
        setNotice(`Cadastro de "${personForm.nome_completo.trim()}" atualizado.`);
      } else {
        const created = await onibusApi.createPessoa({
          nome_completo: personForm.nome_completo.trim(),
          matricula: cleanMatricula || null,
          setor_trabalho: personForm.setor_trabalho.trim() || null,
          eh_passageiro: personForm.eh_passageiro,
          eh_motorista: personForm.eh_motorista,
          id_rota_habitual: personForm.id_rota_habitual ? Number(personForm.id_rota_habitual) : null,
        });
        setNotice(`"${created.nome_completo}" cadastrado(a) com matrícula ${created.matricula}.`);
      }
      setPersonModal({ open: false, editing: null });
      await loadPeople();
    } catch (error: unknown) {
      setFormError(messageFromApiError(error));
    } finally {
      setSaving(false);
    }
  };

  const closePinModal = () => {
    setPinTarget(null);
    setPinValue("");
    setPinConfirm("");
    setPinVisible(false);
    setSavedPinReveal(null);
    setCopiedPin(false);
    setPinError("");
  };

  const openPinModal = (pessoa: OnibusPessoa) => {
    setPinError("");
    setPinValue("");
    setPinConfirm("");
    setPinVisible(false);
    setSavedPinReveal(null);
    setCopiedPin(false);
    setPinTarget(pessoa);
  };

  const handleGenerateDriverPin = () => {
    const generated = generateSecureNumericPin(6);
    setPinValue(generated);
    setPinConfirm(generated);
    setPinVisible(true);
    setPinError("");
  };

  const handleCopySavedDriverPin = async () => {
    if (!savedPinReveal) return;
    const copied = await copyTextSafely(savedPinReveal.pin);
    if (!copied) {
      setCopiedPin(false);
      setPinError("Não foi possível copiar automaticamente. Anote ou selecione o PIN manualmente acima.");
      return;
    }
    setPinError("");
    setCopiedPin(true);
    if (copiedPinTimerRef.current !== null) {
      window.clearTimeout(copiedPinTimerRef.current);
    }
    copiedPinTimerRef.current = window.setTimeout(() => {
      setCopiedPin(false);
      copiedPinTimerRef.current = null;
    }, 2500);
  };

  const submitPin = async (event: FormEvent) => {
    event.preventDefault();
    if (!pinTarget) return;
    setPinError("");
    const cleaned = pinValue.trim();
    if (!/^[0-9]{6,8}$/.test(cleaned)) {
      setPinError("O PIN deve conter de 6 a 8 dígitos numéricos (apenas números).");
      return;
    }
    if (cleaned !== pinConfirm.trim()) {
      setPinError("A confirmação do PIN não confere.");
      return;
    }

    setSaving(true);
    try {
      await onibusApi.setDriverPin(pinTarget.id_pessoa, { pin: cleaned });
      setNotice(`PIN do motorista "${pinTarget.nome_completo}" atualizado com sucesso.`);
      setPinValue("");
      setPinConfirm("");
      setPinVisible(false);
      setCopiedPin(false);
      setSavedPinReveal({
        nome: pinTarget.nome_completo,
        matricula: pinTarget.matricula,
        pin: cleaned,
      });
      await loadPeople();
    } catch (error: unknown) {
      setPinError(messageFromApiError(error));
    } finally {
      setSaving(false);
    }
  };

  const confirmToggle = async () => {
    if (!toggleTarget) return;
    setSaving(true);
    setLoadError("");
    try {
      const updated = await onibusApi.updatePessoa(toggleTarget.pessoa.id_pessoa, {
        ativo: toggleTarget.nextActive,
      });
      setNotice(
        toggleTarget.nextActive
          ? `Cadastro de "${updated.nome_completo}" reativado.`
          : `Cadastro de "${updated.nome_completo}" inativado e eventuais vetores biométricos excluídos.`,
      );
      setToggleTarget(null);
      await loadPeople();
    } catch (error: unknown) {
      setLoadError(messageFromApiError(error));
    } finally {
      setSaving(false);
    }
  };

  const openCsvModal = () => {
    setCsvError("");
    setCsvRawText("");
    setCsvReactivate(false);
    setCsvParsedRows([]);
    setCsvPreview(null);
    setCsvOpen(true);
  };

  const handleCsvFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setCsvRawText(typeof reader.result === "string" ? reader.result : "");
      setCsvPreview(null);
      setCsvError("");
    };
    reader.readAsText(file, "UTF-8");
    event.target.value = "";
  };

  const downloadCsvTemplate = () => {
    const blob = new Blob([`\uFEFF${CSV_TEMPLATE}`], { type: "text/csv;charset=utf-8;" });
    downloadBlob(blob, "modelo-colaboradores-onibus.csv");
  };

  const runCsvPreview = async () => {
    setCsvError("");
    setCsvPreview(null);
    const parsed = parsePeopleCsv(csvRawText);
    if (parsed.error) {
      setCsvError(parsed.error);
      return;
    }
    setSaving(true);
    try {
      const preview = await onibusApi.importPessoasCsv({
        confirmar: false,
        reativar_inativos: csvReactivate,
        itens: parsed.rows,
      });
      setCsvParsedRows(parsed.rows);
      setCsvPreview(preview);
    } catch (error: unknown) {
      setCsvError(messageFromApiError(error));
    } finally {
      setSaving(false);
    }
  };

  const confirmCsvImport = async () => {
    if (!csvPreview || csvPreview.erros > 0 || csvParsedRows.length === 0) return;
    setSaving(true);
    setCsvError("");
    try {
      const result = await onibusApi.importPessoasCsv({
        confirmar: true,
        reativar_inativos: csvReactivate,
        itens: csvParsedRows,
      });
      setNotice(
        `Importação concluída: ${result.a_criar} criado(s), ${result.a_atualizar} atualizado(s), ${result.a_reativar} reativado(s).`,
      );
      setCsvOpen(false);
      await loadPeople();
    } catch (error: unknown) {
      setCsvError(messageFromApiError(error));
    } finally {
      setSaving(false);
    }
  };

  const handleBiometryUpdated = useCallback(
    (updated: OnibusPessoa, message: string) => {
      setBiometryTarget(updated);
      setNotice(message);
      void loadPeople();
    },
    [loadPeople],
  );

  const showingStart = items.length === 0 ? 0 : offset + 1;
  const showingEnd = Math.min(offset + items.length, total);

  return (
    <div className={cx(styles, commonStyles, "portal-page page-stack onibus-page")}>
      <header className={cx(styles, commonStyles, "page-heading-row page-header")}>
        <div>
          <h1>Colaboradores e motoristas</h1>
          <p className={cx(styles, commonStyles, "page-lead")}>
            Mantenha a lista de passageiros e motoristas autorizados, cadastre biometria facial (LGPD), defina o PIN reserva dos motoristas e importe planilhas do RH.
          </p>
        </div>
      </header>

      <section className={cx(styles, commonStyles, "summary-strip")} aria-label="Resumo da lista atual">
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Encontrados</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{total}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>Conforme filtros ativos</span>
        </div>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Passageiros</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{pageStats.passengers}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>Nesta página</span>
        </div>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Motoristas</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{pageStats.drivers}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>Nesta página</span>
        </div>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Biometria pronta</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{pageStats.withBiometry}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>Nesta página</span>
        </div>
      </section>

      {notice && (
        <div className={cx(styles, commonStyles, "notice notice-success")} role="status">
          <span>{notice}</span>
          <button type="button" aria-label="Fechar aviso" onClick={() => setNotice("")}>×</button>
        </div>
      )}
      {loadError && (
        <div className={cx(styles, commonStyles, "notice notice-error")} role="alert">
          <span>{loadError}</span>
          <button
            type="button"
            className={cx(styles, commonStyles, "button button-secondary")}
            onClick={() => void loadPeople()}
          >
            Tentar novamente
          </button>
        </div>
      )}

      <section className={cx(styles, commonStyles, "panel")}>
        <div className={cx(styles, commonStyles, "panel-toolbar")}>
          <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
            <h2>Base de pessoas do ônibus</h2>
            <p>
              Ao inativar um cadastro, os templates biométricos vinculados são excluídos fisicamente no banco (LGPD).
            </p>
          </div>
          <div className={cx(styles, commonStyles, "toolbar-actions")}>
            <button
              type="button"
              className={cx(styles, commonStyles, "button button-secondary")}
              onClick={() => setConvitesOpen(true)}
            >
              Links para Gestores
            </button>
            {canAdmin && (
              <>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  onClick={openCsvModal}
                >
                  Importar CSV
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-primary")}
                  onClick={openCreateModal}
                >
                  Nova pessoa
                </button>
              </>
            )}
          </div>
        </div>

        <div className={cx(styles, commonStyles, "filter-bar")}>
          <div className={cx(styles, commonStyles, "filter-group")}>
            <label className={cx(styles, commonStyles, "search-box")}>
              <span className={cx(styles, commonStyles, "visually-hidden")}>Buscar pessoa</span>
              <input
                type="search"
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder="Buscar por nome, matrícula ou setor..."
              />
            </label>

            <label className={cx(styles, commonStyles, "select-field")}>
              Papel
              <select
                value={roleFilter}
                onChange={(event) => {
                  setRoleFilter(event.target.value as OnibusPessoaPapelFiltro);
                  setOffset(0);
                }}
              >
                <option value="TODOS">Todos os papéis</option>
                <option value="PASSAGEIRO">Passageiros</option>
                <option value="MOTORISTA">Motoristas</option>
              </select>
            </label>

            <label className={cx(styles, commonStyles, "select-field")}>
              Biometria
              <select
                value={biometryFilter}
                onChange={(event) => {
                  setBiometryFilter(event.target.value as BiometryFilter);
                  setOffset(0);
                }}
              >
                <option value="ALL">Todas</option>
                <option value="PENDENTE">Pendente</option>
                <option value="CADASTRADA">Cadastrada</option>
                <option value="RECUSADA">Recusada</option>
              </select>
            </label>
          </div>

          <div className={cx(styles, commonStyles, "status-switch")} role="group" aria-label="Filtrar por situação">
            <button
              type="button"
              className={cx(styles, commonStyles, statusFilter === "ACTIVE" ? "status-switch-active" : "")}
              onClick={() => { setStatusFilter("ACTIVE"); setOffset(0); }}
            >
              Ativos
            </button>
            <button
              type="button"
              className={cx(styles, commonStyles, statusFilter === "INACTIVE" ? "status-switch-active" : "")}
              onClick={() => { setStatusFilter("INACTIVE"); setOffset(0); }}
            >
              Inativos
            </button>
            <button
              type="button"
              className={cx(styles, commonStyles, statusFilter === "ALL" ? "status-switch-active" : "")}
              onClick={() => { setStatusFilter("ALL"); setOffset(0); }}
            >
              Todos
            </button>
          </div>
        </div>

        {loading ? (
          <div className={cx(styles, commonStyles, "loading-card")}>
            <span className={cx(styles, commonStyles, "spinner spinner-green")} />
            <span>Carregando colaboradores e motoristas...</span>
          </div>
        ) : items.length === 0 ? (
          <div className={cx(styles, commonStyles, "empty-state")}>
            <h3>Nenhuma pessoa encontrada</h3>
            <p>
              {canAdmin
                ? "Cadastre manualmente os colaboradores e motoristas ou importe uma planilha CSV."
                : "Ajuste os filtros acima para localizar outros cadastros."}
            </p>
          </div>
        ) : (
          <div className={cx(styles, commonStyles, "data-table-scroll data-table-scroll-cards")}>
            <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
              <thead>
                <tr>
                  <th>Colaborador</th>
                  <th>Matrícula</th>
                  <th>Papéis e PIN</th>
                  <th>Rota habitual</th>
                  <th>Biometria</th>
                  <th>Situação</th>
                  {canAdmin && <th style={{ textAlign: "right" }}>Ações</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((pessoa) => (
                  <tr key={pessoa.id_pessoa}>
                    <td data-label="Colaborador">
                      <strong>{pessoa.nome_completo}</strong>
                      <span className={cx(styles, commonStyles, "subtext")}>
                        {pessoa.setor_trabalho ?? "Setor não informado"}
                      </span>
                    </td>
                    <td data-label="Matrícula">
                      <span className={cx(styles, commonStyles, "mono")}>{pessoa.matricula}</span>
                    </td>
                    <td data-label="Papéis e PIN">
                      <div className={cx(styles, commonStyles, "tag-row")}>
                        {pessoa.eh_passageiro && (
                          <span className={cx(styles, commonStyles, "tag tag-navy")}>Passageiro</span>
                        )}
                        {pessoa.eh_motorista && (
                          <span className={cx(styles, commonStyles, "tag tag-blue")}>Motorista</span>
                        )}
                        {pessoa.eh_motorista && (
                          <span className={cx(styles, commonStyles, `tag ${pessoa.possui_pin ? "tag-active" : "tag-warning"}`)}>
                            {pessoa.possui_pin ? "PIN ativo" : "Sem PIN"}
                          </span>
                        )}
                      </div>
                    </td>
                    <td data-label="Rota habitual"><span>{pessoa.nome_rota_habitual ?? "—"}</span></td>
                    <td data-label="Biometria">
                      {pessoa.biometria_situacao === "CADASTRADA" ? (
                        <span className={cx(styles, commonStyles, "tag tag-active")}>
                          Cadastrada ({pessoa.quantidade_templates})
                        </span>
                      ) : pessoa.biometria_situacao === "RECUSADA" ? (
                        <span className={cx(styles, commonStyles, "tag tag-danger")}>Recusada</span>
                      ) : (
                        <span className={cx(styles, commonStyles, "tag tag-warning")}>Pendente</span>
                      )}
                    </td>
                    <td data-label="Situação">
                      <span className={cx(styles, commonStyles, `tag ${pessoa.ativo ? "tag-active" : "tag-inactive"}`)}>
                        {pessoa.ativo ? "Ativo" : "Inativo"}
                      </span>
                    </td>
                    {canAdmin && (
                      <td data-card-actions="true">
                        <div className={cx(styles, commonStyles, "row-actions")}>
                          <button
                            type="button"
                            className={cx(styles, commonStyles, "table-action")}
                            onClick={() => openEditModal(pessoa)}
                          >
                            Editar
                          </button>
                          {pessoa.ativo && (
                            <button
                              type="button"
                              className={cx(styles, commonStyles, "table-action")}
                              onClick={() => setBiometryTarget(pessoa)}
                            >
                              {pessoa.biometria_situacao === "CADASTRADA" ? "Biometria" : "Cadastrar rosto"}
                            </button>
                          )}
                          {pessoa.eh_motorista && pessoa.ativo && (
                            <button
                              type="button"
                              className={cx(styles, commonStyles, "table-action")}
                              onClick={() => openPinModal(pessoa)}
                            >
                              {pessoa.possui_pin ? "Alterar PIN" : "Definir PIN"}
                            </button>
                          )}
                          <button
                            type="button"
                            className={cx(styles, commonStyles, `table-action${pessoa.ativo ? " table-action-danger" : ""}`)}
                            onClick={() => setToggleTarget({ pessoa, nextActive: !pessoa.ativo })}
                          >
                            {pessoa.ativo ? "Inativar" : "Reativar"}
                          </button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className={cx(styles, commonStyles, "pagination-bar")}>
          <span>
            {total === 0 ? "Nenhum registro" : `Exibindo ${showingStart}–${showingEnd} de ${total}`}
          </span>
          {(total > PAGE_LIMIT || offset > 0) && (
            <div className={cx(styles, commonStyles, "pagination-buttons")}>
              <button
                type="button"
                className={cx(styles, commonStyles, "button button-secondary")}
                disabled={offset === 0}
                onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_LIMIT))}
              >
                Anterior
              </button>
              <button
                type="button"
                className={cx(styles, commonStyles, "button button-secondary")}
                disabled={offset + PAGE_LIMIT >= total}
                onClick={() => setOffset((prev) => prev + PAGE_LIMIT)}
              >
                Próxima
              </button>
            </div>
          )}
        </div>
      </section>

      {/* Modal Criar / Editar Pessoa */}
      {personModal.open && (
        <div className={cx(styles, commonStyles, "modal-backdrop")} role="dialog" aria-modal="true" aria-labelledby="person-modal-title">
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>CADASTRO DE PESSOA</p>
                <h2 id="person-modal-title">
                  {personModal.editing ? "Editar colaborador" : "Nova pessoa"}
                </h2>
              </div>
              <button
                type="button"
                className={cx(styles, commonStyles, "modal-close")}
                aria-label="Fechar"
                onClick={() => setPersonModal({ open: false, editing: null })}
              >
                ×
              </button>
            </div>
            <form className={cx(styles, commonStyles, "modal-body")} onSubmit={(event) => void submitPerson(event)}>
              {formError && <div className={cx(styles, commonStyles, "notice notice-error")}>{formError}</div>}

              <label className={cx(styles, commonStyles, "form-field")}>
                Nome completo *
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={160}
                  value={personForm.nome_completo}
                  onChange={(event) => setPersonForm((prev) => ({ ...prev, nome_completo: event.target.value }))}
                  placeholder="Ex.: Maria Aparecida Silva"
                />
              </label>

              <div className={cx(styles, commonStyles, "field-grid-two")}>
                <label className={cx(styles, commonStyles, "form-field")}>
                  {personModal.editing ? "Matrícula *" : "Matrícula (opcional)"}
                  <input
                    type="text"
                    required={Boolean(personModal.editing)}
                    minLength={personModal.editing ? 1 : undefined}
                    maxLength={30}
                    value={personForm.matricula}
                    onChange={(event) =>
                      setPersonForm((prev) => ({ ...prev, matricula: event.target.value.toUpperCase() }))
                    }
                    placeholder={personModal.editing ? "Ex.: ONB-0001" : "Deixe vazio para gerar (ex.: ONB-0001)"}
                  />
                  {!personModal.editing && (
                    <small>Se deixar em branco, o sistema gera automaticamente.</small>
                  )}
                </label>

                <label className={cx(styles, commonStyles, "form-field")}>
                  Setor de trabalho (opcional)
                  <input
                    type="text"
                    maxLength={100}
                    value={personForm.setor_trabalho}
                    onChange={(event) => setPersonForm((prev) => ({ ...prev, setor_trabalho: event.target.value }))}
                    placeholder="Ex.: Expedição, Loja Macaé"
                  />
                </label>
              </div>

              <div>
                <span className={cx(styles, commonStyles, "form-field")} style={{ marginBottom: "6px" }}>
                  Papéis no ônibus *
                </span>
                <div className={cx(styles, commonStyles, "checkbox-row")}>
                  <label className={cx(styles, commonStyles, "checkbox-option")}>
                    <input
                      type="checkbox"
                      checked={personForm.eh_passageiro}
                      onChange={(event) =>
                        setPersonForm((prev) => ({ ...prev, eh_passageiro: event.target.checked }))
                      }
                    />
                    Passageiro
                  </label>
                  <label className={cx(styles, commonStyles, "checkbox-option")}>
                    <input
                      type="checkbox"
                      checked={personForm.eh_motorista}
                      onChange={(event) =>
                        setPersonForm((prev) => ({ ...prev, eh_motorista: event.target.checked }))
                      }
                    />
                    Motorista
                  </label>
                </div>
              </div>

              <label className={cx(styles, commonStyles, "form-field")}>
                Horário principal de embarque (opcional)
                <select
                  value={personForm.id_rota_habitual}
                  onChange={(event) => setPersonForm((prev) => ({ ...prev, id_rota_habitual: event.target.value }))}
                >
                  <option value="">Sem horário principal definido</option>
                  {rotas.map((rota) => (
                    <option key={rota.id_rota} value={String(rota.id_rota)}>
                      {rota.horario_previsto ? `${rota.horario_previsto} · ` : ""}
                      {rota.nome}{rota.ativo ? "" : " (inativa)"}
                    </option>
                  ))}
                </select>
                <small>
                  Serve apenas como dica nas sugestões de Pendências. O colaborador embarca normalmente em qualquer horário (ida e volta).
                </small>
              </label>

              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  onClick={() => setPersonModal({ open: false, editing: null })}
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className={cx(styles, commonStyles, "button button-primary")}
                  disabled={saving}
                >
                  {saving ? "Salvando..." : personModal.editing ? "Salvar alterações" : "Cadastrar pessoa"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Definir PIN do Motorista */}
      {pinTarget && (
        <div className={cx(styles, commonStyles, "modal-backdrop")} role="dialog" aria-modal="true" aria-labelledby="pin-modal-title">
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>PIN DO MOTORISTA</p>
                <h2 id="pin-modal-title">{pinTarget.nome_completo}</h2>
              </div>
              <button
                type="button"
                className={cx(styles, commonStyles, "modal-close")}
                aria-label="Fechar"
                onClick={closePinModal}
              >
                ×
              </button>
            </div>
            {savedPinReveal ? (
              <div className={cx(styles, commonStyles, "modal-body")}>
                {pinError && (
                  <div className={cx(styles, commonStyles, "notice notice-error")} role="alert">
                    {pinError}
                  </div>
                )}
                <div className={cx(styles, commonStyles, "pairing-code-box")}>
                  <span className={cx(styles, commonStyles, "pairing-meta")}>PIN salvo (exibição única)</span>
                  <div className={cx(styles, commonStyles, "pairing-code-value")}>{savedPinReveal.pin}</div>
                  <span className={cx(styles, commonStyles, "pairing-meta")}>
                    Motorista: {savedPinReveal.nome} · Matrícula {savedPinReveal.matricula}
                  </span>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-secondary")}
                    onClick={() => void handleCopySavedDriverPin()}
                  >
                    {copiedPin ? "PIN copiado" : "Copiar PIN"}
                  </button>
                </div>
                <div className={cx(styles, commonStyles, "info-box")}>
                  Este PIN é exibido apenas agora e fica salvo somente como hash Argon2 no servidor. Repasse ao motorista com segurança; se esquecer depois, basta definir um novo PIN.
                </div>
                <div className={cx(styles, commonStyles, "modal-actions")}>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-primary")}
                    onClick={closePinModal}
                  >
                    Concluir
                  </button>
                </div>
              </div>
            ) : (
              <form className={cx(styles, commonStyles, "modal-body")} onSubmit={(event) => void submitPin(event)}>
                {pinError && <div className={cx(styles, commonStyles, "notice notice-error")}>{pinError}</div>}
                <div className={cx(styles, commonStyles, "info-box")}>
                  Matrícula <strong>{pinTarget.matricula}</strong>. O PIN é usado como alternativa à leitura facial para o motorista abrir ou encerrar a viagem no celular do ônibus e é salvo apenas como hash Argon2.
                </div>
                <div className={cx(styles, commonStyles, "field-grid-two")}>
                  <label className={cx(styles, commonStyles, "form-field")}>
                    Novo PIN (6 a 8 dígitos) *
                    <PinInput
                      autoComplete="new-password"
                      required
                      minLength={6}
                      maxLength={8}
                      visible={pinVisible}
                      onToggleVisible={() => setPinVisible((prev) => !prev)}
                      value={pinValue}
                      onChange={setPinValue}
                      placeholder="Somente números"
                    />
                  </label>
                  <label className={cx(styles, commonStyles, "form-field")}>
                    Confirmar PIN *
                    <PinInput
                      autoComplete="new-password"
                      required
                      minLength={6}
                      maxLength={8}
                      visible={pinVisible}
                      onToggleVisible={() => setPinVisible((prev) => !prev)}
                      value={pinConfirm}
                      onChange={setPinConfirm}
                      placeholder="Repita o PIN"
                    />
                  </label>
                </div>
                <div className={cx(styles, commonStyles, "modal-actions")}>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-secondary")}
                    style={{ marginRight: "auto" }}
                    disabled={saving}
                    onClick={handleGenerateDriverPin}
                  >
                    Gerar PIN (6 dígitos)
                  </button>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-secondary")}
                    onClick={closePinModal}
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    className={cx(styles, commonStyles, "button button-primary")}
                    disabled={saving}
                  >
                    {saving ? "Salvando..." : "Salvar PIN"}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Modal Inativar / Reativar Pessoa com alerta LGPD */}
      {toggleTarget && (
        <div className={cx(styles, commonStyles, "modal-backdrop")} role="dialog" aria-modal="true" aria-labelledby="person-toggle-title">
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>SITUAÇÃO DO CADASTRO</p>
                <h2 id="person-toggle-title">
                  {toggleTarget.nextActive ? "Reativar colaborador" : "Inativar colaborador"}
                </h2>
              </div>
              <button
                type="button"
                className={cx(styles, commonStyles, "modal-close")}
                aria-label="Fechar"
                onClick={() => setToggleTarget(null)}
              >
                ×
              </button>
            </div>
            <div className={cx(styles, commonStyles, "modal-body")}>
              {!toggleTarget.nextActive ? (
                <div className={cx(styles, commonStyles, "warning-box")}>
                  <strong>Exclusão biométrica imediata (LGPD)</strong>
                  Ao inativar "{toggleTarget.pessoa.nome_completo}" ({toggleTarget.pessoa.matricula}), o histórico de viagens anteriores é preservado, mas todos os vetores faciais cadastrados ({toggleTarget.pessoa.quantidade_templates}) serão apagados definitivamente do banco. Em caso de retorno futuro, será necessário novo cadastro facial.
                </div>
              ) : (
                <p style={{ margin: 0, fontSize: "13px", color: "var(--ink)" }}>
                  Confirmar a reativação de <strong>{toggleTarget.pessoa.nome_completo}</strong> ({toggleTarget.pessoa.matricula})? A situação biométrica iniciará como pendente.
                </p>
              )}
              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  onClick={() => setToggleTarget(null)}
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, `button ${toggleTarget.nextActive ? "button-primary" : "button-danger"}`)}
                  disabled={saving}
                  onClick={() => void confirmToggle()}
                >
                  {saving ? "Processando..." : toggleTarget.nextActive ? "Reativar" : "Confirmar inativação"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal Cadastro Facial e LGPD */}
      {biometryTarget && (
        <BiometriaModal
          pessoa={biometryTarget}
          onClose={() => setBiometryTarget(null)}
          onUpdated={handleBiometryUpdated}
        />
      )}

      {/* Modal Importar CSV (prévia + confirmação atômica) */}
      {csvOpen && (
        <div className={cx(styles, commonStyles, "modal-backdrop")} role="dialog" aria-modal="true" aria-labelledby="csv-modal-title">
          <div className={cx(styles, commonStyles, "modal-card modal-card-wide")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>IMPORTAÇÃO EM LOTE</p>
                <h2 id="csv-modal-title">Importar colaboradores por CSV</h2>
              </div>
              <button
                type="button"
                className={cx(styles, commonStyles, "modal-close")}
                aria-label="Fechar"
                onClick={() => setCsvOpen(false)}
              >
                ×
              </button>
            </div>

            <div className={cx(styles, commonStyles, "modal-body")}>
              {csvError && <div className={cx(styles, commonStyles, "notice notice-error")}>{csvError}</div>}

              <div className={cx(styles, commonStyles, "info-box")}>
                Formato aceito (separado por ponto e vírgula, vírgula ou tabulação):{" "}
                <strong className={cx(styles, commonStyles, "mono")}>
                  nome;matricula;setor;passageiro;motorista
                </strong>
                . A gravação só acontece após validar a prévia sem erros (tudo ou nada).
              </div>

              <div className={cx(styles, commonStyles, "csv-helper-row")}>
                <label className={cx(styles, commonStyles, "csv-file-label")}>
                  Selecionar arquivo .CSV
                  <input type="file" accept=".csv,.txt,text/csv" onChange={handleCsvFile} />
                </label>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "table-action")}
                  onClick={downloadCsvTemplate}
                >
                  Baixar modelo CSV
                </button>
              </div>

              <label className={cx(styles, commonStyles, "form-field")}>
                Conteúdo do CSV (ou cole direto da planilha)
                <textarea
                  rows={5}
                  value={csvRawText}
                  onChange={(event) => {
                    setCsvRawText(event.target.value);
                    setCsvPreview(null);
                  }}
                  placeholder={CSV_TEMPLATE}
                />
              </label>

              <label className={cx(styles, commonStyles, "checkbox-option")}>
                <input
                  type="checkbox"
                  checked={csvReactivate}
                  onChange={(event) => {
                    setCsvReactivate(event.target.checked);
                    setCsvPreview(null);
                  }}
                />
                Reativar automaticamente matrículas que estejam inativas no cadastro
              </label>

              {csvPreview && (
                <>
                  <div className={cx(styles, commonStyles, "csv-summary-grid")}>
                    <div className={cx(styles, commonStyles, "csv-stat")}>
                      <span>Novos</span>
                      <strong>{csvPreview.a_criar}</strong>
                    </div>
                    <div className={cx(styles, commonStyles, "csv-stat")}>
                      <span>Atualizar</span>
                      <strong>{csvPreview.a_atualizar}</strong>
                    </div>
                    <div className={cx(styles, commonStyles, "csv-stat")}>
                      <span>Reativar</span>
                      <strong>{csvPreview.a_reativar}</strong>
                    </div>
                    <div className={cx(styles, commonStyles, `csv-stat${csvPreview.erros > 0 ? " csv-stat-error" : ""}`)}>
                      <span>Erros</span>
                      <strong>{csvPreview.erros}</strong>
                    </div>
                  </div>

                  <div className={cx(styles, commonStyles, "csv-preview-scroll")}>
                    <table className={cx(styles, commonStyles, "csv-preview-table")}>
                      <thead>
                        <tr>
                          <th>Linha</th>
                          <th>Matrícula</th>
                          <th>Nome</th>
                          <th>Ação</th>
                          <th>Observação</th>
                        </tr>
                      </thead>
                      <tbody>
                        {csvPreview.itens.map((row, index) => (
                          <tr key={`${row.linha}-${row.matricula}-${index}`}>
                            <td className={cx(styles, commonStyles, "mono")}>{row.linha}</td>
                            <td className={cx(styles, commonStyles, "mono")}>{row.matricula || "—"}</td>
                            <td>{row.nome_completo || "—"}</td>
                            <td>
                              <span
                                className={cx(
                                  styles,
                                  commonStyles,
                                  `tag ${
                                    row.acao === "ERRO"
                                      ? "tag-danger"
                                      : row.acao === "CRIAR"
                                        ? "tag-active"
                                        : row.acao === "REATIVAR"
                                          ? "tag-warning"
                                          : "tag-blue"
                                  }`,
                                )}
                              >
                                {row.acao}
                              </span>
                            </td>
                            <td>{row.motivo ?? "Pronto para importar"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}

              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  onClick={() => setCsvOpen(false)}
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  disabled={saving || !csvRawText.trim()}
                  onClick={() => void runCsvPreview()}
                >
                  {saving ? "Validando..." : "Validar prévia"}
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-primary")}
                  disabled={saving || !csvPreview || csvPreview.erros > 0}
                  onClick={() => void confirmCsvImport()}
                >
                  {saving ? "Importando..." : "Confirmar importação"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {convitesOpen && (
        <ConvitesGestoresModal
          canAdmin={canAdmin}
          onClose={() => {
            setConvitesOpen(false);
            void loadPeople();
          }}
        />
      )}
    </div>
  );
}
