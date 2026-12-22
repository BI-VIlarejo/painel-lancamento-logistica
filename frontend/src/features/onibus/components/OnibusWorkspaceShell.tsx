/**
 * Shell de navegação do módulo Controle do Ônibus no Portal RH (`/rh/onibus/*`).
 *
 * Organiza as 5 abas primárias (Agora, Pendências, Viagens, Relatórios e Cadastros) e
 * suas sub-abas respeitando as permissões `canView`, `canManual` e `canAdmin`.
 */

import { useEffect } from "react";
import type { ReactNode } from "react";
import styles from "../pages/OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";

type Props = {
  path: string;
  canView: boolean;
  canManual: boolean;
  canAdmin: boolean;
  onNavigate: (path: string) => void;
  children: ReactNode;
};

type PrimaryTab = {
  id: "agora" | "pendencias" | "viagens" | "relatorios" | "cadastros";
  label: string;
  path: string;
  active: boolean;
  visible: boolean;
};

/** Hub unificado do módulo Controle do Ônibus (5 abas no topo + sub-abas em Relatórios e Cadastros). */
export function OnibusWorkspaceShell({
  path,
  canView,
  canManual,
  canAdmin,
  onNavigate,
  children,
}: Props) {
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [path]);

  const isAgora = path === "/rh/onibus";
  const isPendencias = path === "/rh/onibus/pendencias";
  const isViagens = path === "/rh/onibus/viagens" || path.startsWith("/rh/onibus/viagens/");
  const isRelatorios = path === "/rh/onibus/indicadores" || path === "/rh/onibus/reconhecimento";
  const isCadastros = path === "/rh/onibus/pessoas" || path === "/rh/onibus/cadastros";

  const allPrimaryTabs: PrimaryTab[] = [
    {
      id: "agora",
      label: "Agora",
      path: "/rh/onibus",
      active: isAgora,
      visible: canView,
    },
    {
      id: "pendencias",
      label: "Pendências",
      path: "/rh/onibus/pendencias",
      active: isPendencias,
      visible: canManual,
    },
    {
      id: "viagens",
      label: "Viagens",
      path: "/rh/onibus/viagens",
      active: isViagens,
      visible: canView,
    },
    {
      id: "relatorios",
      label: "Relatórios",
      path: "/rh/onibus/indicadores",
      active: isRelatorios,
      visible: canView,
    },
    {
      id: "cadastros",
      label: "Cadastros",
      path: canView || canAdmin ? "/rh/onibus/pessoas" : "/rh/onibus/cadastros",
      active: isCadastros,
      visible: canView || canAdmin,
    },
  ];
  const primaryTabs = allPrimaryTabs.filter((tab) => tab.visible);

  return (
    <div className={cx(styles, commonStyles, "onibus-hub")}>
      <nav className={cx(styles, commonStyles, "hub-nav-bar")} aria-label="Áreas do Controle do Ônibus">
        <div className={cx(styles, commonStyles, "hub-primary-tabs")} role="tablist">
          {primaryTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={tab.active}
              className={cx(
                styles,
                commonStyles,
                `hub-tab${tab.active ? " hub-tab-active" : ""}`,
              )}
              onClick={() => onNavigate(tab.path)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className={cx(styles, commonStyles, "hub-nav-actions")}>
          {isRelatorios && canView && (
            <div className={cx(styles, commonStyles, "hub-subtabs")}>
              <div className={cx(styles, commonStyles, "status-switch")} role="tablist" aria-label="Tipo de relatório">
                <button
                  type="button"
                  role="tab"
                  aria-selected={path === "/rh/onibus/indicadores"}
                  className={path === "/rh/onibus/indicadores" ? cx(styles, commonStyles, "status-switch-active") : undefined}
                  onClick={() => onNavigate("/rh/onibus/indicadores")}
                >
                  Indicadores e uso por colaborador
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={path === "/rh/onibus/reconhecimento"}
                  className={path === "/rh/onibus/reconhecimento" ? cx(styles, commonStyles, "status-switch-active") : undefined}
                  onClick={() => onNavigate("/rh/onibus/reconhecimento")}
                >
                  Reconhecimento e recusas
                </button>
              </div>
            </div>
          )}

          {isCadastros && (canView || canAdmin) && (
            <div className={cx(styles, commonStyles, "hub-subtabs")}>
              <div className={cx(styles, commonStyles, "status-switch")} role="tablist" aria-label="Tipo de cadastro">
                <button
                  type="button"
                  role="tab"
                  aria-selected={path === "/rh/onibus/pessoas"}
                  className={path === "/rh/onibus/pessoas" ? cx(styles, commonStyles, "status-switch-active") : undefined}
                  onClick={() => onNavigate("/rh/onibus/pessoas")}
                >
                  Colaboradores e biometria
                </button>
                {canAdmin && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={path === "/rh/onibus/cadastros"}
                    className={path === "/rh/onibus/cadastros" ? cx(styles, commonStyles, "status-switch-active") : undefined}
                    onClick={() => onNavigate("/rh/onibus/cadastros")}
                  >
                    Ônibus, rotas e terminais
                  </button>
                )}
              </div>
            </div>
          )}

          <a
            href="/onibus/terminal"
            className={cx(styles, commonStyles, "hub-terminal-link")}
            title="Abrir o aplicativo embarcado do motorista (/onibus/terminal)"
          >
            App do motorista ↗
          </a>
        </div>
      </nav>

      {children}
    </div>
  );
}
