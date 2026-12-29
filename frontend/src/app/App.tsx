/**
 * Componente raiz e roteador de telas do Portal de Logística.
 *
 * Coordena três superfícies isoladas:
 * 1. Link mágico público de cadastro facial para gestores (`/onibus/cadastro`), sem `AppShell`;
 * 2. Aplicativo PWA embarcado do ônibus (`/onibus/terminal*`), sem sessão humana;
 * 3. Portal autenticado dentro de `AppShell`, com lazy loading e checagem visual de permissões.
 */

import styles from "./App.module.css";
import commonStyles from "../shared/styles/common.module.css";
import { cx } from "../shared/styles/classNames";
import { lazy, Suspense, useEffect } from "react";
import { AppShell } from "./layout/AppShell";
import { navigate, usePathname } from "./router";
import { AuthProvider, useAuth } from "./providers";
import { LoadingState } from "../shared/components/LoadingState";
import { OnibusWorkspaceShell } from "../features/onibus/components/OnibusWorkspaceShell";

const LoginPage = lazy(() => import("../features/auth/pages/LoginPage").then((module) => ({ default: module.LoginPage })));
const DeliveryHistoryPage = lazy(() => import("../features/deliveries/pages/DeliveryHistoryPage").then((module) => ({ default: module.DeliveryHistoryPage })));
const DeliveryLaunchPage = lazy(() => import("../features/deliveries/pages/DeliveryLaunchPage").then((module) => ({ default: module.DeliveryLaunchPage })));
const ManagementDashboardPage = lazy(() => import("../features/analytics/pages/ManagementDashboardPage").then((module) => ({ default: module.ManagementDashboardPage })));
const PeopleRankingPage = lazy(() => import("../features/analytics/pages/PeopleRankingPage").then((module) => ({ default: module.PeopleRankingPage })));
const TransportDashboardPage = lazy(() => import("../features/analytics/pages/TransportDashboardPage").then((module) => ({ default: module.TransportDashboardPage })));
const RegistriesPage = lazy(() => import("../features/administration/pages/RegistriesPage").then((module) => ({ default: module.RegistriesPage })));
const ChangePasswordPage = lazy(() => import("../features/auth/pages/ChangePasswordPage").then((module) => ({ default: module.ChangePasswordPage })));
const ResetPasswordPage = lazy(() => import("../features/auth/pages/ResetPasswordPage").then((module) => ({ default: module.ResetPasswordPage })));
const FeedbackPage = lazy(() => import("../features/feedback/pages/FeedbackPage").then((module) => ({ default: module.FeedbackPage })));
const AuditPage = lazy(() => import("../features/audit/pages/AuditPage").then((module) => ({ default: module.AuditPage })));
const FreightLaunchPage = lazy(() => import("../features/freights/pages/FreightLaunchPage").then((module) => ({ default: module.FreightLaunchPage })));
const FreightHistoryPage = lazy(() => import("../features/freights/pages/FreightHistoryPage").then((module) => ({ default: module.FreightHistoryPage })));
const AggregatePaymentsPage = lazy(() => import("../features/freights/pages/AggregatePaymentsPage").then((module) => ({ default: module.AggregatePaymentsPage })));
const OnibusAgoraPage = lazy(() => import("../features/onibus/pages/OnibusAgoraPage").then((module) => ({ default: module.OnibusAgoraPage })));
const OnibusPendenciasPage = lazy(() => import("../features/onibus/pages/OnibusPendenciasPage").then((module) => ({ default: module.OnibusPendenciasPage })));
const OnibusViagensPage = lazy(() => import("../features/onibus/pages/OnibusViagensPage").then((module) => ({ default: module.OnibusViagensPage })));
const OnibusIndicadoresPage = lazy(() => import("../features/onibus/pages/OnibusIndicadoresPage").then((module) => ({ default: module.OnibusIndicadoresPage })));
const OnibusReconhecimentoPage = lazy(() => import("../features/onibus/pages/OnibusReconhecimentoPage").then((module) => ({ default: module.OnibusReconhecimentoPage })));
const OnibusCadastrosPage = lazy(() => import("../features/onibus/pages/OnibusCadastrosPage").then((module) => ({ default: module.OnibusCadastrosPage })));
const OnibusPessoasPage = lazy(() => import("../features/onibus/pages/OnibusPessoasPage").then((module) => ({ default: module.OnibusPessoasPage })));
const OnibusTerminalPairPage = lazy(() => import("../features/onibus/pages/OnibusTerminalPairPage").then((module) => ({ default: module.OnibusTerminalPairPage })));
const OnibusTerminalPage = lazy(() => import("../features/onibus/pages/OnibusTerminalPage").then((module) => ({ default: module.OnibusTerminalPage })));
const OnibusGestorCadastroPage = lazy(() => import("../features/onibus/pages/OnibusGestorCadastroPage").then((module) => ({ default: module.OnibusGestorCadastroPage })));

function PortalApp() {
  const { user, permissions, scopes, loading, bootstrapMessage, login, changePassword, resetPassword, logout } = useAuth();
  const rawPath = usePathname();
  const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, "") || "/" : rawPath;
  const canView = permissions.includes("ENTREGAS_DIARIAS:VER");
  const canCreate = permissions.includes("ENTREGAS_DIARIAS:CRIAR") && canView;
  const canEditDraft = permissions.includes("ENTREGAS_DIARIAS:EDITAR_RASCUNHO");
  const canCorrect = permissions.includes("ENTREGAS_DIARIAS:CORRIGIR");
  const canCancelDelivery = permissions.includes("ENTREGAS_DIARIAS:CANCELAR");
  const canViewDashboard = permissions.includes("PAINEL_GERENCIAL:ACESSAR");
  const canAccessFeedback = permissions.includes("FEEDBACK_CLIENTES:ACESSAR");
  const canViewFeedback = permissions.includes("FEEDBACK_CLIENTES:VER");
  const canManageCatalogs = permissions.includes("CADASTROS:ADMINISTRAR");
  const canManageAccess = permissions.includes("CONTROLE_ACESSO:ADMINISTRAR");
  const canViewAudit = permissions.includes("AUDITORIA:VER");
  const canViewFreights = permissions.includes("FRETES:VER");
  const canCreateFreights = permissions.includes("FRETES:CRIAR");
  const canViewAggregatePayments = permissions.includes("AGREGADOS:VER");
  const canExportAggregatePayments = permissions.includes("AGREGADOS:EXPORTAR");
  const canViewBus = permissions.includes("ONIBUS:VER");
  const canManualBus = permissions.includes("ONIBUS:REGISTRAR_MANUAL");
  const canExportBus = permissions.includes("ONIBUS:EXPORTAR");
  const canAdminBus = permissions.includes("ONIBUS:ADMINISTRAR");
  const editMatch = path.match(/^\/entregas\/([0-9a-f-]{36})$/i);
  const freightEditMatch = path.match(/^\/fretes\/([0-9a-f-]{36})$/i);
  const busTripMatch = path.match(/^\/rh\/onibus\/viagens\/([0-9a-f-]{36})$/i);
  const knownPath = ["/", "/login", "/entregas", "/historico", "/fretes", "/fretes/historico", "/fretes/pagamentos", "/rh/onibus", "/rh/onibus/pendencias", "/rh/onibus/viagens", "/rh/onibus/indicadores", "/rh/onibus/reconhecimento", "/rh/onibus/pessoas", "/rh/onibus/cadastros", "/feedback", "/painel", "/indicadores/pessoas", "/indicadores/transportes", "/cadastros", "/auditoria", "/trocar-senha", "/redefinir-senha"].includes(path) || Boolean(editMatch) || Boolean(freightEditMatch) || Boolean(busTripMatch);
  const defaultPath = canCreate ? "/entregas" : canView ? "/historico" : canCreateFreights ? "/fretes" : canViewFreights ? "/fretes/historico" : canViewAggregatePayments ? "/fretes/pagamentos" : canViewBus ? "/rh/onibus" : canManualBus ? "/rh/onibus/pendencias" : canAdminBus ? "/rh/onibus/pessoas" : canAccessFeedback ? "/feedback" : canViewDashboard ? "/painel" : canManageAccess || canManageCatalogs ? "/cadastros" : canViewAudit ? "/auditoria" : "/entregas";

  useEffect(() => {
    if (!loading && user && path === "/redefinir-senha") {
      navigate(defaultPath);
    } else if (!loading && user && !knownPath) {
      navigate(defaultPath);
    } else if (!loading && user && (path === "/" || path === "/login")) {
      navigate(defaultPath);
    }
  }, [loading, path, knownPath, defaultPath, user]);

  if (loading) {
    return <div className={cx(styles, commonStyles, "app-loading")}><div className={cx(styles, commonStyles, "loading-brand")}>V</div><span className={cx(styles, commonStyles, "spinner spinner-green")} /><p>Preparando seu espaço de trabalho...</p></div>;
  }

  if (!user && path === "/redefinir-senha") {
    return <Suspense fallback={<LoadingState label="Abrindo recuperação de senha..." />}>
      <ResetPasswordPage onResetPassword={resetPassword} onBack={() => navigate("/login")} />
    </Suspense>;
  }

  if (!user) {
    return <Suspense fallback={<LoadingState label="Abrindo o Portal..." />}>
      <LoginPage onLogin={async (username, password) => {
      await login(username, password);
      navigate("/");
      }} onResetPassword={() => navigate("/redefinir-senha")} bootstrapMessage={bootstrapMessage} />
    </Suspense>;
  }

  const currentPath = freightEditMatch ? "/fretes/historico" : busTripMatch ? "/rh/onibus/viagens" : ["/historico", "/fretes", "/fretes/historico", "/fretes/pagamentos", "/rh/onibus", "/rh/onibus/pendencias", "/rh/onibus/viagens", "/rh/onibus/indicadores", "/rh/onibus/reconhecimento", "/rh/onibus/pessoas", "/rh/onibus/cadastros", "/feedback", "/painel", "/indicadores/pessoas", "/indicadores/transportes", "/cadastros", "/auditoria", "/trocar-senha"].includes(path) ? path : "/entregas";
  return (
    <AppShell
      user={user}
      permissions={permissions}
      scopes={scopes}
      path={currentPath}
      onNavigate={navigate}
      onSignOut={() => { void logout().catch(() => undefined).finally(() => navigate("/login")); }}
    >
      <Suspense fallback={<LoadingState label="Abrindo esta área..." />}>
        {path === "/trocar-senha"
          ? <ChangePasswordPage onChangePassword={changePassword} onCancel={() => navigate(defaultPath)} />
          : path === "/painel" && canViewDashboard
          ? <ManagementDashboardPage />
          : path === "/indicadores/pessoas" && canViewDashboard
          ? <PeopleRankingPage />
          : path === "/indicadores/transportes" && canViewDashboard && canViewFreights
          ? <TransportDashboardPage />
          : path === "/auditoria" && canViewAudit
          ? <AuditPage />
          : path === "/feedback" && canAccessFeedback
          ? <FeedbackPage permissions={permissions} />
          : ((path === "/fretes" && canCreateFreights) || (freightEditMatch && canCreateFreights && canViewFreights))
          ? <FreightLaunchPage onNavigate={navigate} canViewFreights={canViewFreights} editId={freightEditMatch?.[1]} />
          : path === "/fretes/historico" && canViewFreights
          ? <FreightHistoryPage onNavigate={navigate} canCreate={canCreateFreights} canViewPayments={canViewAggregatePayments} />
          : path === "/fretes/pagamentos" && canViewAggregatePayments
          ? <AggregatePaymentsPage canExport={canExportAggregatePayments} canEditFreights={canCreateFreights && canViewFreights} onNavigate={navigate} />
          : path === "/rh/onibus" && canViewBus
          ? <OnibusWorkspaceShell path={path} canView={canViewBus} canManual={canManualBus} canAdmin={canAdminBus} onNavigate={navigate}><OnibusAgoraPage canManual={canManualBus} canAdmin={canAdminBus} onNavigate={navigate} /></OnibusWorkspaceShell>
          : path === "/rh/onibus/pendencias" && canManualBus
          ? <OnibusWorkspaceShell path={path} canView={canViewBus} canManual={canManualBus} canAdmin={canAdminBus} onNavigate={navigate}><OnibusPendenciasPage canView={canViewBus} onNavigate={navigate} /></OnibusWorkspaceShell>
          : (path === "/rh/onibus/viagens" || Boolean(busTripMatch)) && canViewBus
          ? <OnibusWorkspaceShell path={path} canView={canViewBus} canManual={canManualBus} canAdmin={canAdminBus} onNavigate={navigate}><OnibusViagensPage codigoViagem={busTripMatch?.[1]} canAdmin={canAdminBus} canManual={canManualBus} canExport={canExportBus} onNavigate={navigate} /></OnibusWorkspaceShell>
          : path === "/rh/onibus/indicadores" && canViewBus
          ? <OnibusWorkspaceShell path={path} canView={canViewBus} canManual={canManualBus} canAdmin={canAdminBus} onNavigate={navigate}><OnibusIndicadoresPage canExport={canExportBus} onNavigate={navigate} /></OnibusWorkspaceShell>
          : path === "/rh/onibus/reconhecimento" && canViewBus
          ? <OnibusWorkspaceShell path={path} canView={canViewBus} canManual={canManualBus} canAdmin={canAdminBus} onNavigate={navigate}><OnibusReconhecimentoPage onNavigate={navigate} /></OnibusWorkspaceShell>
          : path === "/rh/onibus/cadastros" && canAdminBus
          ? <OnibusWorkspaceShell path={path} canView={canViewBus} canManual={canManualBus} canAdmin={canAdminBus} onNavigate={navigate}><OnibusCadastrosPage /></OnibusWorkspaceShell>
          : path === "/rh/onibus/pessoas" && (canViewBus || canAdminBus)
          ? <OnibusWorkspaceShell path={path} canView={canViewBus} canManual={canManualBus} canAdmin={canAdminBus} onNavigate={navigate}><OnibusPessoasPage canAdmin={canAdminBus} /></OnibusWorkspaceShell>
          : path === "/cadastros" && (canManageCatalogs || canManageAccess)
          ? <RegistriesPage permissions={permissions} currentUserId={user.id_usuario} />
          : path === "/historico" && canView
          ? <DeliveryHistoryPage onNavigate={navigate} canCreate={canCreate} canEditDraft={canEditDraft} canCorrect={canCorrect} canCancel={canCancelDelivery} canViewFeedback={canViewFeedback} currentUserId={user.id_usuario} />
          : (path === "/entregas" && canCreate) || (editMatch && canEditDraft && canView)
            ? <DeliveryLaunchPage onNavigate={navigate} canLaunch={canCreate} canManageCatalogs={canManageCatalogs} editId={editMatch?.[1]} />
            : (
              <div className={cx(styles, commonStyles, "access-denied-card")}>
                <div className={cx(styles, commonStyles, "empty-state-icon")}>⌑</div>
                <h1>Acesso não disponível</h1>
                <p>Seu perfil não tem permissão para abrir esta área. Se precisar, peça à pessoa administradora para revisar seus acessos.</p>
                {canView && currentPath !== "/historico" && (
                  <button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={() => navigate("/historico")}>
                    Ir para o histórico
                  </button>
                )}
                {canCreate && currentPath !== "/entregas" && (
                  <button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={() => navigate("/entregas")}>
                    Novo lançamento
                  </button>
                )}
                {canCreateFreights && currentPath !== "/fretes" && (
                  <button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={() => navigate("/fretes")}>
                    Tratativa de frete
                  </button>
                )}
                {canViewFreights && currentPath !== "/fretes/historico" && (
                  <button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={() => navigate("/fretes/historico")}>
                    Histórico de fretes
                  </button>
                )}
                {canViewAggregatePayments && currentPath !== "/fretes/pagamentos" && (
                  <button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={() => navigate("/fretes/pagamentos")}>
                    Pagamentos de transporte
                  </button>
                )}
                {(canViewBus || canManualBus || canAdminBus) && !currentPath.startsWith("/rh/onibus") && (
                  <button
                    className={cx(styles, commonStyles, "button button-secondary")}
                    type="button"
                    onClick={() => navigate(canViewBus ? "/rh/onibus" : canManualBus ? "/rh/onibus/pendencias" : "/rh/onibus/pessoas")}
                  >
                    Controle do Ônibus
                  </button>
                )}
                {canAccessFeedback && currentPath !== "/feedback" && (
                  <button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={() => navigate("/feedback")}>
                    Reclamações e elogios
                  </button>
                )}
                {canViewDashboard && currentPath !== "/painel" && (
                  <button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={() => navigate("/painel")}>
                    Abrir painel gerencial
                  </button>
                )}
                {canViewAudit && currentPath !== "/auditoria" && (
                  <button className={cx(styles, commonStyles, "button button-secondary")} type="button" onClick={() => navigate("/auditoria")}>
                    Abrir auditoria
                  </button>
                )}
              </div>
            )}
      </Suspense>
    </AppShell>
  );
}

export function App() {
  const rawPath = usePathname();
  const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, "") || "/" : rawPath;
  const isTerminalRoute = path === "/onibus/terminal/parear" || path === "/onibus/terminal";

  useEffect(() => {
    const manifestLink = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    const appleTitleMeta = document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-title"]');
    if (path === "/onibus/cadastro") {
      document.title = "Cadastro Facial · Vilarejo";
      return;
    }
    if (isTerminalRoute) {
      document.title = "Ônibus Vilarejo";
      if (manifestLink) manifestLink.href = "/onibus-terminal.webmanifest";
      if (appleTitleMeta) appleTitleMeta.content = "Ônibus Vilarejo";
      // Registra Service Worker escopado ao Terminal PWA em produção para reabertura 100% offline.
      if (!import.meta.env.DEV && "serviceWorker" in navigator) {
        void navigator.serviceWorker
          .register("/onibus-sw.js", { scope: "/onibus/" })
          .catch(() => undefined);
      }
    } else {
      document.title = "Portal de Logística | Vilarejo";
      if (manifestLink) manifestLink.href = "/manifest.webmanifest";
      if (appleTitleMeta) appleTitleMeta.content = "Vilarejo Logística";
    }
  }, [path, isTerminalRoute]);

  if (path === "/onibus/cadastro") {
    return (
      <Suspense fallback={<LoadingState label="Abrindo cadastro facial..." />}>
        <OnibusGestorCadastroPage />
      </Suspense>
    );
  }

  if (path === "/onibus/terminal/parear") {
    return (
      <Suspense fallback={<LoadingState label="Abrindo pareamento do terminal..." />}>
        <OnibusTerminalPairPage onNavigate={navigate} />
      </Suspense>
    );
  }

  if (path === "/onibus/terminal") {
    return (
      <Suspense fallback={<LoadingState label="Abrindo terminal do ônibus..." />}>
        <OnibusTerminalPage onNavigate={navigate} />
      </Suspense>
    );
  }

  return <AuthProvider><PortalApp /></AuthProvider>;
}
