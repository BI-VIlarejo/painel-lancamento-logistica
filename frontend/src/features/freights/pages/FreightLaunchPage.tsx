/**
 * Página de Tratativa e Edição de Frete (`/fretes` e `/fretes/{uuid}`).
 *
 * Integra a fila de entregas pendentes (`FreightDeliveryQueue`) ao formulário tarifário
 * (`FreightForm`) e ao modo de edição histórica (`HistoricalFreightForm`).
 */

import { useEffect, useState } from "react";
import { FreightDeliveryQueue, missingFieldsSummary, modalityLabel } from "../components/FreightDeliveryQueue";
import { FreightForm } from "../components/FreightForm";
import { FreightImportDialog } from "../components/FreightImportDialog";
import type { FreightImportCompletion } from "../components/FreightImportDialog";
import { HistoricalFreightForm } from "../components/HistoricalFreightForm";
import { freightsApi } from "../api";
import { formatDate, formatMoney, formatNumber, formatShortDate, numericValue } from "../format";
import type {
  FreightDeliveryQueueItem,
  FreightResponse,
  FreightTariffOptions,
} from "../types";
import { messageFromApiError } from "../../../shared/api/apiError";
import { cx } from "../../../shared/styles/classNames";
import commonStyles from "../../../shared/styles/common.module.css";
import styles from "./FreightLaunchPage.module.css";

type Props = {
  onNavigate: (path: string) => void;
  canViewFreights: boolean;
  editId?: string;
};

type LaunchMode = "queue" | "complete" | "manual";

/** Fila de entregas do Suporte para completar fretes, além da edição direta. */
export function FreightLaunchPage({
  onNavigate,
  canViewFreights,
  editId,
}: Props) {
  const [options, setOptions] = useState<FreightTariffOptions | null>(null);
  const [initialFreight, setInitialFreight] = useState<FreightResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reloadVersion, setReloadVersion] = useState(0);

  const [mode, setMode] = useState<LaunchMode>("queue");
  const [selectedDelivery, setSelectedDelivery] = useState<FreightDeliveryQueueItem | null>(null);
  const [queueRefreshKey, setQueueRefreshKey] = useState(0);
  const [lastCreated, setLastCreated] = useState<FreightResponse | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importNotice, setImportNotice] = useState("");

  useEffect(() => {
    setMode("queue");
    setSelectedDelivery(null);
  }, [editId]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void Promise.all([
      freightsApi.tariffOptions(),
      editId ? freightsApi.get(editId) : Promise.resolve(null),
    ])
      .then(([tariffOptions, freight]) => {
        if (!active) return;
        if (freight?.cancelado) throw new Error("Um frete cancelado não pode ser editado.");
        setOptions(tariffOptions);
        setInitialFreight(freight);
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
  }, [editId, reloadVersion]);

  function openDeliveryCompletion(item: FreightDeliveryQueueItem) {
    setSelectedDelivery(item);
    setMode("complete");
    setLastCreated(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function openManualLaunch() {
    setSelectedDelivery(null);
    setMode("manual");
    setLastCreated(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function returnToQueue() {
    setMode("queue");
    setSelectedDelivery(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function handleEdited(freight: FreightResponse) {
    if (canViewFreights) {
      window.sessionStorage.setItem(
        "lancamento-logistica:freight-saved",
        "Frete atualizado com sucesso.",
      );
      onNavigate("/fretes/historico");
    } else {
      setLastCreated(freight);
    }
  }

  function handleQueueCreated(freight: FreightResponse) {
    setLastCreated(freight);
    setSelectedDelivery(null);
    setMode("queue");
    setQueueRefreshKey((value) => value + 1);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function handleImported(result: FreightImportCompletion) {
    const message = `${result.importados.toLocaleString("pt-BR")} fretes importados; ${result.vinculados_agregados.toLocaleString("pt-BR")} agregados vinculados; ${result.vinculados_transportadoras.toLocaleString("pt-BR")} motoristas de transportadoras vinculados; ${result.sem_vinculo.toLocaleString("pt-BR")} sem vínculo e pendentes; ${result.atualizados.toLocaleString("pt-BR")} pendências atualizadas; ${result.ja_existentes.toLocaleString("pt-BR")} já registrados.`;
    setImportNotice(
      result.linhasComErro
        ? `${message} ${result.linhasComErro.toLocaleString("pt-BR")} linhas precisam de correção e podem ser reenviadas.`
        : message,
    );
    setQueueRefreshKey((value) => value + 1);
  }

  const historicalEdit = Boolean(
    initialFreight
      && typeof initialFreight.detalhe_calculo.importacao_planilha === "object"
      && initialFreight.detalhe_calculo.importacao_planilha !== null,
  );

  const pageTitle = historicalEdit
    ? "Editar frete histórico"
    : editId
      ? "Editar frete"
      : mode === "complete"
        ? "Completar frete"
        : mode === "manual"
          ? "Novo frete avulso"
          : "Tratativa de frete";

  const pageLead = historicalEdit
    ? initialFreight?.codigo_fonte_tarifa === "AGREGADOS_CD"
      ? "Para calcular um frete bruto ausente de Agregados CD, informe rota, peso, valor da nota e KM rodado. Se o bruto ou líquido histórico já estiver informado, o KM ausente é apenas um aviso e não bloqueia o pagamento."
      : initialFreight?.codigo_fonte_tarifa === "JUST_IN_TIME"
        ? "JUST IN TIME não usa KM. Para calcular um bruto ausente, informe zona e peso; adicional é opcional. Valores históricos existentes são preservados."
        : "Paulo Cruz não usa KM, rota nem peso na tarifa. Para calcular um bruto ausente, informe o tipo de caminhão; carro de apoio é opcional. Valores históricos existentes são preservados."
    : editId
      ? "Atualize os dados do serviço. O frete será recalculado e a alteração ficará registrada na auditoria."
      : mode === "complete"
        ? "Os dados registrados pelo Suporte já estão preenchidos. Informe os campos faltantes para calcular e salvar o frete."
        : mode === "manual"
          ? "Registre um frete manualmente quando não houver entrega correspondente na fila do Suporte."
          : "Selecione uma entrega confirmada pelo Suporte para abrir o formulário pré-preenchido e completar as informações do frete.";

  const selectedWeight = selectedDelivery ? numericValue(selectedDelivery.peso_total_kg) : null;
  const selectedHasWeight = selectedWeight !== null && selectedWeight > 0;

  return (
    <div className={cx(styles, commonStyles, "portal-page", "page-stack", "freight-launch-page")}>
      <div className={cx(styles, commonStyles, "breadcrumb")}>
        <span>Fretes</span>
        <span aria-hidden="true">/</span>
        {editId ? (
          <strong>Editar lançamento</strong>
        ) : mode === "queue" ? (
          <strong>Tratativa de frete</strong>
        ) : (
          <>
            <button type="button" className={cx(styles, "breadcrumb-link")} onClick={returnToQueue}>
              Tratativa de frete
            </button>
            <span aria-hidden="true">/</span>
            <strong>{mode === "complete" ? "Completar entrega" : "Frete avulso"}</strong>
          </>
        )}
      </div>

      <header className={cx(styles, commonStyles, "page-heading-row", "launch-heading")}>
        <div>
          <p className={cx(styles, commonStyles, "eyebrow")}>OPERAÇÃO DE TRANSPORTE</p>
          <h1>{pageTitle}</h1>
          <p className={cx(styles, commonStyles, "page-lead")}>{pageLead}</p>
        </div>
        {!editId && (
          <div className={cx(styles, "heading-actions")}>
            {mode === "queue" ? (
              <>
                <button
                  className={cx(styles, commonStyles, "button button-secondary")}
                  type="button"
                  onClick={openManualLaunch}
                >
                  Novo frete avulso
                </button>
                <button
                  className={cx(styles, commonStyles, "button button-secondary")}
                  type="button"
                  onClick={() => setImportOpen(true)}
                >
                  Importar planilha
                </button>
              </>
            ) : (
              <button
                className={cx(styles, commonStyles, "button button-secondary")}
                type="button"
                onClick={returnToQueue}
              >
                Voltar para a fila
              </button>
            )}
          </div>
        )}
      </header>

      {lastCreated && (
        <div className={cx(styles, commonStyles, "notice notice-success", "created-notice")} role="status">
          <div className={cx(styles, "created-notice-copy")}>
            <strong>Frete registrado.</strong>
            <span>
              {lastCreated.nome_transportador || "Frete"} · {formatShortDate(lastCreated.data_servico)}
              {lastCreated.rota_cidade ? ` · ${lastCreated.rota_cidade}` : ""}
              {lastCreated.valor_frete_pago !== null
                ? ` · Líquido ${formatMoney(lastCreated.valor_frete_pago)}`
                : ""}
            </span>
          </div>
          <div className={cx(styles, "created-notice-actions")}>
            {canViewFreights && (
              <button
                type="button"
                className={cx(styles, "notice-history-btn")}
                onClick={() => onNavigate("/fretes/historico")}
              >
                Ver no histórico
              </button>
            )}
            <button
              type="button"
              className={cx(styles, "notice-close-btn")}
              onClick={() => setLastCreated(null)}
              aria-label="Fechar aviso"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {importNotice && (
        <div className={cx(styles, commonStyles, "notice notice-success")} role="status">
          <span>{importNotice}</span>
          <button type="button" onClick={() => setImportNotice("")} aria-label="Fechar aviso">
            ×
          </button>
        </div>
      )}

      {loading ? (
        <div className={cx(styles, commonStyles, "loading-card")}>
          <span className={cx(styles, commonStyles, "spinner spinner-green")} />
          {editId ? "Carregando lançamento e tabelas de tarifa..." : "Carregando tabelas de tarifa..."}
        </div>
      ) : error ? (
        <div className={cx(styles, commonStyles, "notice notice-error", "load-error")} role="alert">
          <span>{error}</span>
          <button
            className={cx(styles, commonStyles, "button button-secondary")}
            type="button"
            onClick={() => setReloadVersion((value) => value + 1)}
          >
            Tentar novamente
          </button>
        </div>
      ) : editId ? (
        historicalEdit && initialFreight && options ? (
          <HistoricalFreightForm
            freight={initialFreight}
            options={options}
            onUpdated={handleEdited}
            onCancel={() => onNavigate("/fretes/historico")}
          />
        ) : (
          options && initialFreight && (
            <>
              <div className={cx(styles, "tariff-snapshot")}>
                <span className={cx(styles, "snapshot-mark")} aria-hidden="true">↗</span>
                <span>
                  Tabelas de tarifa atualizadas em <strong>{formatDate(options.retrato_tarifas_em)}</strong>
                </span>
                <span className={cx(styles, "snapshot-hash")}>
                  Referência {options.hash_retrato_tarifas.slice(0, 10)}
                </span>
              </div>
              <FreightForm
                options={options}
                initialFreight={initialFreight}
                onCreated={handleEdited}
                onUpdated={handleEdited}
              />
            </>
          )
        )
      ) : (
        <>
          <div hidden={mode !== "queue"}>
            <FreightDeliveryQueue
              refreshKey={queueRefreshKey}
              canViewFreights={canViewFreights}
              onSelectDelivery={openDeliveryCompletion}
              onEditFreight={(codigo) => onNavigate(`/fretes/${codigo}`)}
              onOpenManual={openManualLaunch}
            />
          </div>

          {mode !== "queue" && options && (
            <>
              {mode === "complete" && selectedDelivery && (
                <section className={cx(styles, "completion-summary")} aria-label="Resumo da entrega do Suporte">
                  <div className={cx(styles, "completion-summary-head")}>
                    <div className={cx(styles, "completion-summary-title")}>
                      <h2>{selectedDelivery.nome_motorista}</h2>
                      <span className={cx(styles, "completion-tag")}>
                        {modalityLabel(selectedDelivery)}
                      </span>
                      <span className={cx(styles, "completion-date")}>
                        {formatShortDate(selectedDelivery.data_servico)}
                      </span>
                    </div>
                    <span className={cx(styles, "completion-missing")}>
                      Falta informar: <strong>{missingFieldsSummary(selectedDelivery)}</strong>
                    </span>
                  </div>

                  <dl className={cx(styles, "completion-meta-grid")}>
                    <div>
                      <dt>Rota (Suporte)</dt>
                      <dd>{selectedDelivery.rota_cidade}</dd>
                    </div>
                    <div>
                      <dt>Entregas</dt>
                      <dd>{selectedDelivery.quantidade_entregas.toLocaleString("pt-BR")}</dd>
                    </div>
                    <div>
                      <dt>Peso informado</dt>
                      <dd className={cx(styles, selectedHasWeight ? "" : "meta-warn")}>
                        {selectedHasWeight
                          ? `${formatNumber(selectedDelivery.peso_total_kg)} kg`
                          : "Não informado"}
                      </dd>
                    </div>
                    <div>
                      <dt>Avarias</dt>
                      <dd className={cx(styles, selectedDelivery.quantidade_avarias > 0 ? "meta-danger" : "")}>
                        {selectedDelivery.quantidade_avarias}
                      </dd>
                    </div>
                  </dl>
                </section>
              )}

              <div className={cx(styles, "tariff-snapshot")}>
                <span className={cx(styles, "snapshot-mark")} aria-hidden="true">↗</span>
                <span>
                  Tabelas de tarifa atualizadas em <strong>{formatDate(options.retrato_tarifas_em)}</strong>
                </span>
                <span className={cx(styles, "snapshot-hash")}>
                  Referência {options.hash_retrato_tarifas.slice(0, 10)}
                </span>
              </div>

              <FreightForm
                key={mode === "complete" && selectedDelivery ? `complete:${selectedDelivery.chave_item}` : "manual"}
                options={options}
                prefillDelivery={mode === "complete" && selectedDelivery ? selectedDelivery : undefined}
                onCreated={handleQueueCreated}
                onCancel={returnToQueue}
              />
            </>
          )}
        </>
      )}

      {importOpen && (
        <FreightImportDialog onClose={() => setImportOpen(false)} onImported={handleImported} />
      )}
    </div>
  );
}
