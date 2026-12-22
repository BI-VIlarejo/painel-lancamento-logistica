/**
 * Grade de cards KPI executivos com semáforo de saúde e barra de progresso opcional.
 *
 * Compartilhada pelas duas abas de Relatórios do Controle do Ônibus
 * (`OnibusIndicadoresPage` e `OnibusReconhecimentoPage`), garantindo leitura rápida
 * de metas operacionais sem duplicar estrutura visual.
 */

import styles from "../pages/OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";

export type OnibusKpiTone = "neutral" | "info" | "ok" | "warn" | "danger";

export type OnibusKpiItem = {
  id: string;
  label: string;
  value: string | number;
  badge?: string;
  hint: string;
  tone?: OnibusKpiTone;
  /** Percentual [0..100] para exibir barra fina de progresso abaixo do valor. */
  progressPct?: number;
};

type Props = {
  items: readonly OnibusKpiItem[];
  ariaLabel: string;
};

export function OnibusKpiGrid({ items, ariaLabel }: Props) {
  return (
    <section className={cx(styles, commonStyles, "kpi-grid")} aria-label={ariaLabel}>
      {items.map((item) => {
        const tone: OnibusKpiTone = item.tone ?? "neutral";
        const clampedPct =
          typeof item.progressPct === "number" && Number.isFinite(item.progressPct)
            ? Math.min(100, Math.max(0, item.progressPct))
            : null;
        return (
          <article
            key={item.id}
            className={cx(styles, commonStyles, `kpi-card kpi-card-${tone}`)}
          >
            <div className={cx(styles, commonStyles, "kpi-card-top")}>
              <span className={cx(styles, commonStyles, "kpi-card-label")}>{item.label}</span>
              {item.badge && (
                <span className={cx(styles, commonStyles, `kpi-badge kpi-badge-${tone}`)}>
                  {item.badge}
                </span>
              )}
            </div>

            <strong className={cx(styles, commonStyles, "kpi-card-value")}>{item.value}</strong>

            {clampedPct !== null && (
              <div className={cx(styles, commonStyles, "kpi-meter")} aria-hidden="true">
                <div
                  className={cx(styles, commonStyles, `kpi-meter-fill kpi-meter-fill-${tone}`)}
                  style={{ width: `${clampedPct}%` }}
                />
              </div>
            )}

            <p className={cx(styles, commonStyles, "kpi-card-hint")}>{item.hint}</p>
          </article>
        );
      })}
    </section>
  );
}
