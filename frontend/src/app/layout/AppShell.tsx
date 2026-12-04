import styles from "./AppShell.module.css";
import commonStyles from "../../shared/styles/common.module.css";
import { cx } from "../../shared/styles/classNames";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { isDemoMode } from "../../shared/api/apiClient";
import { BrandMark } from "../../shared/components/BrandMark";
import { catalogsApi } from "../../features/catalogs/api";
import type { AccessScope, AuthenticatedUser } from "../../features/auth/types";
import type { SectorCatalogItem } from "../../features/deliveries/types";

type AppShellProps = {
  user: AuthenticatedUser;
  permissions: string[];
  scopes: AccessScope[];
  path: string;
  onNavigate: (path: string) => void;
  onSignOut: () => void;
  children: ReactNode;
};

type AppNavItem = {
  id: string;
  label: string;
  visible: boolean;
  path?: string;
  icon?: ReactNode;
  children?: AppNavItem[];
  sectorCode?: string;
};

const sectorCatalogPermissionCodes = [
  "ENTREGAS_DIARIAS:VER",
  "FEEDBACK_CLIENTES:ACESSAR",
  "PAINEL_GERENCIAL:ACESSAR",
  "FRETES:VER",
  "FRETES:CRIAR",
  "AGREGADOS:VER",
  "ONIBUS:VER",
  "ONIBUS:ADMINISTRAR",
  "ONIBUS:REGISTRAR_MANUAL",
];
const supportSectorPermissionCodes = [
  "ENTREGAS_DIARIAS:VER",
  "ENTREGAS_DIARIAS:CRIAR",
  "FEEDBACK_CLIENTES:ACESSAR",
];
const transportSectorPermissionCodes = ["FRETES:VER", "FRETES:CRIAR", "AGREGADOS:VER"];
const rhSectorPermissionCodes = ["ONIBUS:VER", "ONIBUS:ADMINISTRAR", "ONIBUS:REGISTRAR_MANUAL"];

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
}

function visibleNavigationItems(items: AppNavItem[]): AppNavItem[] {
  return items.flatMap((item) => {
    if (!item.visible) return [];
    const children = item.children ? visibleNavigationItems(item.children) : undefined;
    if (item.children && children?.length === 0) return [];
    return [{ ...item, ...(children ? { children } : {}) }];
  });
}

function filterNavigationBySector(items: AppNavItem[], selectedCodes: string[], enabled: boolean): AppNavItem[] {
  return items.flatMap((item) => {
    if (enabled && item.sectorCode && !selectedCodes.includes(item.sectorCode)) return [];
    const children = item.children ? filterNavigationBySector(item.children, selectedCodes, enabled) : undefined;
    if (item.children && children?.length === 0) return [];
    return [{ ...item, ...(children ? { children } : {}) }];
  });
}

function isNavigationItemActive(item: AppNavItem, path: string): boolean {
  return item.path === path || Boolean(item.children?.some((child) => isNavigationItemActive(child, path)));
}

export function AppShell({ user, permissions, scopes, path, onNavigate, onSignOut, children }: AppShellProps) {
  const [sectorFilterExpanded, setSectorFilterExpanded] = useState(false);
  const [sectorCatalog, setSectorCatalog] = useState<SectorCatalogItem[]>([]);
  const [selectedSectorCodes, setSelectedSectorCodes] = useState<string[] | null>(null);
  const [openNavPath, setOpenNavPath] = useState<string[]>([]);
  const navigationRef = useRef<HTMLDivElement | null>(null);
  const lastDisclosureButtonRef = useRef<HTMLButtonElement | null>(null);
  const scopedSectorIds = [...new Set(scopes.flatMap((scope) => scope.id_setor === null ? [] : [scope.id_setor]))];
  const canView = permissions.includes("ENTREGAS_DIARIAS:VER");
  const canCreate = permissions.includes("ENTREGAS_DIARIAS:CRIAR") && canView;
  const canAccessFeedback = permissions.includes("FEEDBACK_CLIENTES:ACESSAR");
  const canViewDashboard = permissions.includes("PAINEL_GERENCIAL:ACESSAR");
  const canManageCatalogs = permissions.includes("CADASTROS:ADMINISTRAR");
  const canManageAccess = permissions.includes("CONTROLE_ACESSO:ADMINISTRAR");
  const canViewAudit = permissions.includes("AUDITORIA:VER");
  const canViewFreights = permissions.includes("FRETES:VER");
  const canCreateFreights = permissions.includes("FRETES:CRIAR");
  const canViewAggregatePayments = permissions.includes("AGREGADOS:VER");
  const canViewBus = permissions.includes("ONIBUS:VER");
  const canManualBus = permissions.includes("ONIBUS:REGISTRAR_MANUAL");
  const canAdminBus = permissions.includes("ONIBUS:ADMINISTRAR");
  const supportSectorId = sectorCatalog.find((sector) => sector.codigo === "SUPORTE")?.id_setor;
  const transportSectorId = sectorCatalog.find((sector) => sector.codigo === "TRANSPORTE")?.id_setor;
  const rhSectorId = sectorCatalog.find((sector) => sector.codigo === "RH")?.id_setor;

  const hasScopedSectorPermission = (sectorId: number | undefined, requiredPermissions: string[]) => {
    if (isDemoMode) return requiredPermissions.some((permission) => permissions.includes(permission));
    if (sectorId === undefined) return false;
    return scopes.some((scope) => {
      if (!requiredPermissions.some((permission) => scope.permissions.includes(permission))) return false;
      if (scope.tipo_escopo === "GLOBAL") return true;
      if (scope.id_setor !== null) return scope.id_setor === sectorId;
      return scope.tipo_escopo === "LOCALIDADE" && sectorCatalog.length === 1 && sectorCatalog[0].id_setor === sectorId;
    });
  };

  const hasRhPermission = (requiredPermissions: string[]) => {
    if (isDemoMode) return requiredPermissions.some((permission) => permissions.includes(permission));
    return scopes.some((scope) => {
      if (!requiredPermissions.some((permission) => scope.permissions.includes(permission))) return false;
      if (scope.tipo_escopo === "GLOBAL") return true;
      return rhSectorId !== undefined && scope.id_setor === rhSectorId;
    });
  };

  const supportFolderVisible = (canCreate || canView || canAccessFeedback)
    && hasScopedSectorPermission(supportSectorId, supportSectorPermissionCodes);
  const transportFolderVisible = (canCreateFreights || canViewFreights || canViewAggregatePayments)
    && hasScopedSectorPermission(transportSectorId, transportSectorPermissionCodes);
  const rhFolderVisible = (canViewBus || canAdminBus || canManualBus)
    && (hasRhPermission(rhSectorPermissionCodes) || canManualBus);
  const supportIndicatorsVisible = canViewDashboard
    && hasScopedSectorPermission(supportSectorId, ["PAINEL_GERENCIAL:ACESSAR"]);
  const transportIndicatorsVisible = canViewDashboard
    && canViewFreights
    && hasScopedSectorPermission(transportSectorId, ["PAINEL_GERENCIAL:ACESSAR"])
    && hasScopedSectorPermission(transportSectorId, ["FRETES:VER"]);
  const sectorFilterOptions = [
    { code: "SUPORTE", label: "Suporte", visible: supportFolderVisible },
    { code: "TRANSPORTE", label: "Transporte", visible: transportFolderVisible },
    { code: "RH", label: "RH", visible: rhFolderVisible },
  ].filter((option) => option.visible);
  const canFilterSectors = scopes.some((scope) => ["DIRETORIA", "DEV"].includes(scope.codigo_perfil))
    && sectorFilterOptions.length > 1;
  const activeSectorCodes = selectedSectorCodes ?? sectorFilterOptions.map((option) => option.code);

  const toggleSectorFilter = (sectorCode: string) => {
    setOpenNavPath([]);
    setSelectedSectorCodes((current) => {
      const selected = current ?? sectorFilterOptions.map((option) => option.code);
      return selected.includes(sectorCode)
        ? selected.filter((code) => code !== sectorCode)
        : [...selected, sectorCode];
    });
  };
  const showAllSectors = () => {
    setSelectedSectorCodes(sectorFilterOptions.map((option) => option.code));
    setOpenNavPath([]);
  };

  const administrationTitle = canManageCatalogs && canManageAccess
    ? "Cadastros e acessos"
    : canManageCatalogs
      ? "Cadastros operacionais"
      : "Usuários e acessos";
  const visibleSectorLabels = [
    supportFolderVisible ? "Suporte" : null,
    transportFolderVisible ? "Transporte" : null,
    rhFolderVisible ? "RH" : null,
  ].filter((label): label is string => label !== null);
  const sectorLabel = visibleSectorLabels.length > 1
    ? "Vários setores"
    : visibleSectorLabels[0]
      ?? (scopedSectorIds.length > 1
        ? "Vários setores"
        : scopedSectorIds.length === 1
          ? sectorCatalog.find((sector) => sector.id_setor === scopedSectorIds[0])?.nome ?? `Setor ${scopedSectorIds[0]}`
          : sectorCatalog.length === 1
            ? sectorCatalog[0].nome
            : isDemoMode
              ? "Suporte"
              : null);

  const configuredSections: AppNavItem[] = [
    {
      id: "support",
      label: "Suporte",
      visible: supportFolderVisible,
      sectorCode: "SUPORTE",
      children: [
        {
          id: "support-operation",
          label: "Operação",
          visible: true,
          children: [
            {
              id: "delivery-launch",
              path: "/entregas",
              label: "Lançar Entrega",
              visible: canCreate && hasScopedSectorPermission(supportSectorId, ["ENTREGAS_DIARIAS:CRIAR"]),
              icon: <svg viewBox="0 0 24 24"><path d="M4 5.5h16M4 12h16M4 18.5h10" /></svg>,
            },
            {
              id: "delivery-history",
              path: "/historico",
              label: "Histórico de Entregas",
              visible: canView && hasScopedSectorPermission(supportSectorId, ["ENTREGAS_DIARIAS:VER"]),
              icon: <svg viewBox="0 0 24 24"><path d="M4.5 7.5A8 8 0 1 1 4 13M4 4v4h4M12 7v5l3 2" /></svg>,
            },
          ],
        },
        {
          id: "support-relationship",
          label: "Relacionamento",
          visible: canAccessFeedback && hasScopedSectorPermission(supportSectorId, ["FEEDBACK_CLIENTES:ACESSAR"]),
          children: [
            {
              id: "feedback",
              path: "/feedback",
              label: "Reclamações e elogios",
              visible: canAccessFeedback && hasScopedSectorPermission(supportSectorId, ["FEEDBACK_CLIENTES:ACESSAR"]),
              icon: <svg viewBox="0 0 24 24"><path d="M5 5.5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-6l-4.5 3v-3H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z" /><path d="M8 10h8M8 13.5h5" /></svg>,
            },
          ],
        },
      ],
    },
    {
      id: "transport",
      label: "Transporte",
      visible: transportFolderVisible,
      sectorCode: "TRANSPORTE",
      children: [
        {
          id: "transport-freights",
          label: "Fretes",
          visible: canCreateFreights || canViewFreights,
          children: [
            {
              id: "freight-launch",
              path: "/fretes",
              label: "Tratativa de frete",
              visible: canCreateFreights && hasScopedSectorPermission(transportSectorId, ["FRETES:CRIAR"]),
              icon: <svg viewBox="0 0 24 24"><path d="M3 7h11v10H3zM14 10h4l3 3v4h-7z" /><circle cx="7" cy="18" r="1.7" /><circle cx="18" cy="18" r="1.7" /><path d="M7 4v6M4 7h6" /></svg>,
            },
            {
              id: "freight-history",
              path: "/fretes/historico",
              label: "Histórico de fretes",
              visible: canViewFreights && hasScopedSectorPermission(transportSectorId, ["FRETES:VER"]),
              icon: <svg viewBox="0 0 24 24"><path d="M4.5 7.5A8 8 0 1 1 4 13M4 4v4h4M12 7v5l3 2" /></svg>,
            },
          ],
        },
        {
          id: "transport-aggregates",
          label: "Pagamento de frete",
          visible: canViewAggregatePayments && hasScopedSectorPermission(transportSectorId, ["AGREGADOS:VER"]),
          children: [
            {
              id: "aggregate-payments",
              path: "/fretes/pagamentos",
              label: "Pagamentos de transporte",
              visible: canViewAggregatePayments && hasScopedSectorPermission(transportSectorId, ["AGREGADOS:VER"]),
              icon: <svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 10h18M7 15h4" /></svg>,
            },
          ],
        },
      ],
    },
    {
      id: "rh",
      label: "RH",
      visible: rhFolderVisible,
      sectorCode: "RH",
      children: [
        {
          id: "rh-bus",
          label: "Controle do Ônibus",
          visible: canViewBus || canAdminBus || canManualBus,
          children: [
            {
              id: "onibus-agora",
              path: "/rh/onibus",
              label: "Agora",
              visible: canViewBus && hasRhPermission(["ONIBUS:VER", "ONIBUS:ADMINISTRAR"]),
              icon: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" /><path d="M12 7.5v4.5l3 2" /></svg>,
            },
            {
              id: "onibus-pendencias",
              path: "/rh/onibus/pendencias",
              label: "Pendências de reconhecimento",
              visible: canManualBus,
              icon: <svg viewBox="0 0 24 24"><path d="M12 4 3.5 19h17L12 4Z" /><path d="M12 10v4M12 16.8h.01" /></svg>,
            },
            {
              id: "onibus-viagens",
              path: "/rh/onibus/viagens",
              label: "Viagens",
              visible: canViewBus && hasRhPermission(["ONIBUS:VER", "ONIBUS:ADMINISTRAR"]),
              icon: <svg viewBox="0 0 24 24"><path d="M4.5 7.5A8 8 0 1 1 4 13M4 4v4h4M12 7v5l3 2" /></svg>,
            },
            {
              id: "onibus-indicadores",
              path: "/rh/onibus/indicadores",
              label: "Indicadores",
              visible: canViewBus && hasRhPermission(["ONIBUS:VER", "ONIBUS:ADMINISTRAR"]),
              icon: <svg viewBox="0 0 24 24"><path d="M4 19V5m0 14h16M8 15l3-4 3 2 5-7" /><path d="M16 6h3v3" /></svg>,
            },
            {
              id: "onibus-reconhecimento",
              path: "/rh/onibus/reconhecimento",
              label: "Reconhecimento",
              visible: canViewBus && hasRhPermission(["ONIBUS:VER", "ONIBUS:ADMINISTRAR"]),
              icon: <svg viewBox="0 0 24 24"><path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2" /><circle cx="12" cy="10.5" r="2.5" /><path d="M8.5 16.5a3.8 3.8 0 0 1 7 0" /></svg>,
            },
            {
              id: "onibus-pessoas",
              path: "/rh/onibus/pessoas",
              label: "Colaboradores e motoristas",
              visible: (canViewBus || canAdminBus) && hasRhPermission(["ONIBUS:VER", "ONIBUS:ADMINISTRAR"]),
              icon: <svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3" /><path d="M3.5 19v-1.3A4.7 4.7 0 0 1 8.2 13h1.6a4.7 4.7 0 0 1 4.7 4.7V19M16 5.5a3 3 0 0 1 0 5.8M17 13h.5a3.7 3.7 0 0 1 3.7 3.7V19" /></svg>,
            },
            {
              id: "onibus-cadastros",
              path: "/rh/onibus/cadastros",
              label: "Ônibus, rotas e terminais",
              visible: canAdminBus && hasRhPermission(["ONIBUS:ADMINISTRAR"]),
              icon: <svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="12" rx="2" /><path d="M4 11h16M7 17v2M17 17v2M8 14h.01M16 14h.01" /></svg>,
            },
          ],
        },
      ],
    },
    {
      id: "indicators",
      label: "Indicadores",
      visible: supportIndicatorsVisible || transportIndicatorsVisible,
      children: [
        {
          id: "support-indicators",
          label: "Suporte",
          visible: supportIndicatorsVisible,
          sectorCode: "SUPORTE",
          children: [
            {
              id: "management-dashboard",
              path: "/painel",
              label: "Painel Gerencial",
              visible: supportIndicatorsVisible,
              icon: <svg viewBox="0 0 24 24"><path d="M4 19V5m0 14h16M8 15l3-4 3 2 5-7" /><path d="M16 6h3v3" /></svg>,
            },
            {
              id: "people-indicators",
              path: "/indicadores/pessoas",
              label: "Ranking de pessoas",
              visible: supportIndicatorsVisible,
              icon: <svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3" /><path d="M3.5 19v-1.3A4.7 4.7 0 0 1 8.2 13h1.6a4.7 4.7 0 0 1 4.7 4.7V19M16 5.5a3 3 0 0 1 0 5.8M17 13h.5a3.7 3.7 0 0 1 3.7 3.7V19" /></svg>,
            },
          ],
        },
        {
          id: "transport-indicators",
          label: "Transporte",
          visible: transportIndicatorsVisible,
          sectorCode: "TRANSPORTE",
          children: [
            {
              id: "transport-dashboard",
              path: "/indicadores/transportes",
              label: "Painel Gerencial",
              visible: transportIndicatorsVisible,
              icon: <svg viewBox="0 0 24 24"><path d="M4 19V5m0 14h16M8 15l3-4 3 2 5-7" /><path d="M16 6h3v3" /></svg>,
            },
          ],
        },
      ],
    },
    {
      id: "administration",
      label: "Administração",
      visible: canManageCatalogs || canManageAccess || canViewAudit,
      children: [
        {
          id: "registries",
          path: "/cadastros",
          label: administrationTitle,
          visible: canManageCatalogs || canManageAccess,
          icon: <svg viewBox="0 0 24 24"><path d="M4.5 6.5h15M4.5 12h15M4.5 17.5h9" /><circle cx="18" cy="17.5" r="2.5" /></svg>,
        },
        {
          id: "audit",
          path: "/auditoria",
          label: "Auditoria",
          visible: canViewAudit,
          icon: <svg viewBox="0 0 24 24"><circle cx="10.8" cy="10.8" r="6.3" /><path d="m15.5 15.5 4.2 4.2M8.5 10.8h4.6M10.8 8.5v4.6" /></svg>,
        },
      ],
    },
    {
      id: "account",
      label: "Conta",
      visible: true,
      children: [
        {
          id: "change-password",
          path: "/trocar-senha",
          label: "Minha senha",
          visible: true,
          icon: <svg viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="10" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v2" /></svg>,
        },
      ],
    },
  ];
  const sections = filterNavigationBySector(
    visibleNavigationItems(configuredSections),
    activeSectorCodes,
    canFilterSectors,
  );

  useEffect(() => {
    const closeWhenOutside = (event: PointerEvent) => {
      if (!navigationRef.current?.contains(event.target as Node)) {
        setOpenNavPath([]);
        setSectorFilterExpanded(false);
      }
    };
    document.addEventListener("pointerdown", closeWhenOutside);
    return () => document.removeEventListener("pointerdown", closeWhenOutside);
  }, []);

  useEffect(() => {
    setOpenNavPath([]);
  }, [path]);

  useEffect(() => {
    let active = true;
    const canReadSectorCatalog = isDemoMode || scopes.some((scope) =>
      sectorCatalogPermissionCodes.some((permission) => scope.permissions.includes(permission)),
    );
    if (!canReadSectorCatalog) {
      setSectorCatalog([]);
      return () => { active = false; };
    }
    void catalogsApi.sectors()
      .then((page) => { if (active) setSectorCatalog(page.items); })
      .catch(() => { if (active) setSectorCatalog([]); });
    return () => { active = false; };
  }, [scopes]);

  const navigate = (event: MouseEvent<HTMLAnchorElement>, target: string) => {
    event.preventDefault();
    setOpenNavPath([]);
    setSectorFilterExpanded(false);
    onNavigate(target);
  };
  const toggleNavFolder = (event: MouseEvent<HTMLButtonElement>, itemPath: string[]) => {
    lastDisclosureButtonRef.current = event.currentTarget;
    const alreadyOpen = itemPath.every((segment, index) => openNavPath[index] === segment);
    setOpenNavPath(alreadyOpen ? itemPath.slice(0, -1) : itemPath);
    setSectorFilterExpanded(false);
  };
  const handleNavigationKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && (openNavPath.length > 0 || sectorFilterExpanded)) {
      event.preventDefault();
      setOpenNavPath([]);
      setSectorFilterExpanded(false);
      lastDisclosureButtonRef.current?.focus();
    }
  };
  const pageTitle = path === "/indicadores/pessoas"
    ? "Indicadores por pessoa"
    : path === "/indicadores/transportes"
      ? "Painel Gerencial de Transportes"
    : path === "/painel"
      ? "Painel gerencial"
      : path === "/rh/onibus"
        ? "Agora"
        : path === "/rh/onibus/pendencias"
          ? "Pendências de reconhecimento"
          : path === "/rh/onibus/viagens"
            ? "Viagens"
            : path === "/rh/onibus/indicadores"
              ? "Indicadores"
              : path === "/rh/onibus/reconhecimento"
                ? "Reconhecimento"
                : path === "/rh/onibus/pessoas"
              ? "Colaboradores e motoristas"
              : path === "/rh/onibus/cadastros"
                ? "Ônibus, rotas e terminais"
      : path === "/cadastros"
        ? administrationTitle
        : path === "/feedback"
          ? "Reclamações e elogios"
          : path === "/auditoria"
            ? "Auditoria"
            : path === "/trocar-senha"
              ? "Minha senha"
              : path === "/fretes"
                ? "Tratativa de frete"
                : path === "/fretes/historico"
                  ? "Histórico de fretes"
                  : path === "/fretes/pagamentos"
                    ? "Pagamentos de transporte"
                    : path === "/historico"
                      ? "Histórico de entregas"
                      : "Lançar entrega";
  const pageSection = path === "/painel" || path === "/indicadores/pessoas"
    ? "Suporte · Indicadores"
    : path === "/indicadores/transportes"
      ? "Transporte · Indicadores"
    : path.startsWith("/rh/onibus")
      ? "RH · Controle do Ônibus"
    : path === "/cadastros" || path === "/auditoria"
      ? "Administração"
      : path === "/feedback"
        ? "Relacionamento"
        : path === "/trocar-senha"
          ? "Conta"
          : path.startsWith("/fretes")
            ? "Fretes"
            : "Entregas";

  const renderNavigationItems = (items: AppNavItem[], parents: string[] = [], depth = 0): ReactNode => (
    <ul className={cx(styles, commonStyles, `disclosure-list${depth === 0 ? " disclosure-root-list" : ""}`)}>
      {items.map((item) => {
        const itemPath = [...parents, item.id];
        const active = isNavigationItemActive(item, path);
        const hasChildren = Boolean(item.children?.length);
        const expanded = hasChildren && itemPath.every((segment, index) => openNavPath[index] === segment);
        const panelId = `portal-nav-panel-${itemPath.join("-")}`;

        if (hasChildren) {
          return (
            <li className={cx(styles, commonStyles, `disclosure-node${depth === 0 ? " disclosure-root-node" : ""}`)} key={item.id}>
              <button
                className={cx(styles, commonStyles, `${depth === 0 ? "disclosure-root-toggle" : "disclosure-folder-toggle"}${active ? " disclosure-toggle-active" : ""}${expanded ? " disclosure-toggle-expanded" : ""}`)}
                type="button"
                aria-expanded={expanded}
                aria-controls={panelId}
                onClick={(event) => toggleNavFolder(event, itemPath)}
              >
                <span>{item.label}</span>
                <svg className={cx(styles, commonStyles, `disclosure-chevron${depth === 0 ? " disclosure-chevron-down" : " disclosure-chevron-right"}${expanded ? " disclosure-chevron-expanded" : ""}`)} viewBox="0 0 20 20" aria-hidden="true">
                  <path d={depth === 0 ? "m5 7.5 5 5 5-5" : "m7.5 4.5 5 5-5 5"} />
                </svg>
              </button>
              <div className={cx(styles, commonStyles, `disclosure-panel${depth === 0 ? " disclosure-panel-root" : " disclosure-panel-nested"}`)} id={panelId} hidden={!expanded}>
                {renderNavigationItems(item.children ?? [], itemPath, depth + 1)}
              </div>
            </li>
          );
        }

        if (!item.path) return null;
        return (
          <li className={cx(styles, commonStyles, "disclosure-node")} key={item.id}>
            <a
              className={cx(styles, commonStyles, `disclosure-link${active ? " disclosure-link-active" : ""}`)}
              href={item.path}
              aria-current={path === item.path ? "page" : undefined}
              onClick={(event) => navigate(event, item.path!)}
            >
              {item.icon && <span className={cx(styles, commonStyles, "disclosure-link-icon")} aria-hidden="true">{item.icon}</span>}
              <span>{item.label}</span>
              {path === item.path && <span className={cx(styles, commonStyles, "disclosure-current-indicator")} aria-hidden="true" />}
            </a>
          </li>
        );
      })}
    </ul>
  );

  return (
    <div className={cx(styles, commonStyles, "app-layout")}>
      <div className={cx(styles, commonStyles, "workspace")}>
        <header className={cx(styles, commonStyles, "portal-header")}>
          <div className={cx(styles, commonStyles, "topbar")}>
            <div className={cx(styles, commonStyles, "topbar-brand")} role="img" aria-label="Vilarejo Logística">
              <div className={cx(styles, commonStyles, "topbar-brand-scale")}><BrandMark /></div>
            </div>
            <div className={cx(styles, commonStyles, "topbar-context")}>
              <span className={cx(styles, commonStyles, "topbar-context-mark")} />
              <span>{pageSection}</span>
              <span className={cx(styles, commonStyles, "topbar-context-slash")}>/</span>
              <strong>{pageTitle}</strong>
            </div>
            <div className={cx(styles, commonStyles, "topbar-actions")}>
              {isDemoMode && <span className={cx(styles, commonStyles, "environment-badge")}><i /> DEMONSTRAÇÃO</span>}
              <div className={cx(styles, commonStyles, "topbar-user")}>
                <span className={cx(styles, commonStyles, "topbar-avatar")}>{initials(user.nome_completo)}</span>
                <span className={cx(styles, commonStyles, "topbar-user-name")}>{user.nome_completo.split(" ")[0]}</span>
                {sectorLabel && <span className={cx(styles, commonStyles, "topbar-sector")} title={`Setor: ${sectorLabel}`}>{sectorLabel}</span>}
              </div>
              <button className={cx(styles, commonStyles, "sign-out-button")} type="button" aria-label="Sair do portal" title="Sair" onClick={onSignOut}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 5H5v14h5M14 8l4 4-4 4M18 12H9" /></svg>
              </button>
            </div>
          </div>

          <div
            className={cx(styles, commonStyles, "portal-navigation")}
            ref={navigationRef}
            onKeyDown={handleNavigationKeyDown}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setOpenNavPath([]);
                setSectorFilterExpanded(false);
              }
            }}
          >
            <nav className={cx(styles, commonStyles, "disclosure-nav")} aria-label="Navegação principal">
              {renderNavigationItems(sections)}
            </nav>
            {canFilterSectors && <section className={cx(styles, commonStyles, "sector-filter")} aria-labelledby="sector-filter-title">
              <button
                className={cx(styles, commonStyles, `sector-filter-toggle${sectorFilterExpanded ? " sector-filter-toggle-expanded" : ""}`)}
                id="sector-filter-title"
                type="button"
                aria-expanded={sectorFilterExpanded}
                aria-controls="sector-filter-controls"
                onClick={(event) => {
                  lastDisclosureButtonRef.current = event.currentTarget;
                  setOpenNavPath([]);
                  setSectorFilterExpanded((expanded) => !expanded);
                }}
              >
                <span className={cx(styles, commonStyles, "sector-filter-icon")} aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 5h16l-6.5 7.2v5.2l-3 1.6v-6.8L4 5Z" /></svg></span>
                <span className={cx(styles, commonStyles, "sector-filter-toggle-copy")}>
                  <strong>Filtrar por setor</strong>
                  <small>{activeSectorCodes.length === 0 ? "Nenhum selecionado" : sectorFilterOptions.filter((option) => activeSectorCodes.includes(option.code)).map((option) => option.label).join(" · ")}</small>
                </span>
                <span className={cx(styles, commonStyles, "sector-filter-count")}>{activeSectorCodes.length}/{sectorFilterOptions.length}</span>
                <svg className={cx(styles, commonStyles, `sector-filter-chevron${sectorFilterExpanded ? " sector-filter-chevron-open" : ""}`)} viewBox="0 0 20 20" aria-hidden="true"><path d="m5 7.5 5 5 5-5" /></svg>
              </button>
              <div className={cx(styles, commonStyles, "sector-filter-controls")} id="sector-filter-controls" hidden={!sectorFilterExpanded}>
                <div className={cx(styles, commonStyles, "sector-filter-options")} role="group" aria-label="Setores exibidos na navegação">
                  {sectorFilterOptions.map((option) => {
                    const checked = activeSectorCodes.includes(option.code);
                    return <label className={cx(styles, commonStyles, `sector-filter-option${checked ? " sector-filter-option-checked" : ""}`)} key={option.code}>
                      <input className={cx(styles, commonStyles, "sector-filter-checkbox")} type="checkbox" checked={checked} onChange={() => toggleSectorFilter(option.code)} />
                      <span className={cx(styles, commonStyles, `sector-filter-dot sector-filter-dot-${option.code.toLowerCase()}`)} aria-hidden="true" />
                      <span className={cx(styles, commonStyles, "sector-filter-label")}>{option.label}</span>
                      <span className={cx(styles, commonStyles, "sector-filter-state")}>{checked ? "ATIVO" : "OCULTO"}</span>
                    </label>;
                  })}
                </div>
                {activeSectorCodes.length !== sectorFilterOptions.length && <button className={cx(styles, commonStyles, "sector-filter-reset")} type="button" onClick={showAllSectors}>Mostrar todos</button>}
              </div>
            </section>}
          </div>
        </header>

        <main className={cx(styles, commonStyles, `workspace-content${path.startsWith("/fretes") ? " workspace-content-wide" : ""}`)}>{children}</main>
        <footer className={cx(styles, commonStyles, "workspace-footer")}>
          <span>VILAREJO ACABAMENTOS <i /> PORTAL DE LOGÍSTICA</span>
          <span>Dados de operação tratados com responsabilidade.</span>
        </footer>
      </div>
    </div>
  );
}
