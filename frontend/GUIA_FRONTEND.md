# Guia do Frontend (`LancamentoLogistica/frontend`)

Este documento descreve a organização do frontend React + TypeScript do **Portal de Logística**, todas as rotas, módulos de funcionalidade, componentes compartilhados, camadas de API e configuração de deploy na Vercel.

---

## 1. Visão Geral e Arquitetura

O aplicativo vive em `frontend/src/`. Cada funcionalidade reside em `src/features/<modulo>/` contendo páginas (`pages/`), componentes (`components/`), estilos isolados (`.module.css`), cliente HTTP (`api.ts`), contratos (`types.ts`) e fallback demonstrativo opcional (`demoApi.ts`).

```text
index.html (Portal)  |  onibus-terminal.html (PWA Embarcado)
└── src/main.tsx
    └── src/app/App.tsx
        ├── Rota pública dedicada: /onibus/cadastro (Link Gestor, sem AppShell/AuthProvider)
        ├── Rotas PWA dedicadas: /onibus/terminal e /onibus/terminal/parear (sem AppShell/AuthProvider + SW /onibus-sw.js)
        └── AuthProvider (src/app/providers.tsx)
            └── AppShell (navegação lateral filtrada por permissão + cabeçalho)
                └── Página lazy-loaded da funcionalidade
                    └── api.ts da funcionalidade → src/shared/api/apiClient.ts
```

> **Regra de segurança:** esconder itens no menu ou botões na interface é apenas experiência de uso. Toda validação real de autenticação, CSRF, permissão e escopo acontece no backend FastAPI.

---

## 2. Mapa de Rotas (`src/app/App.tsx`)

| Rota | Página | Autenticação / Permissão |
| :--- | :--- | :--- |
| `/login`, `/redefinir-senha` | `LoginPage`, `ResetPasswordPage` | Pública (sem auto-cadastro) |
| `/trocar-senha` | `ChangePasswordPage` | Sessão autenticada |
| `/entregas`, `/entregas/{uuid}` | `DeliveryLaunchPage` | `ENTREGAS_DIARIAS:CRIAR` / `EDITAR_RASCUNHO` |
| `/historico` | `DeliveryHistoryPage` | `ENTREGAS_DIARIAS:VER` |
| `/fretes`, `/fretes/{uuid}` | `FreightLaunchPage` | `FRETES:CRIAR` (+ `FRETES:VER` na edição) |
| `/fretes/historico` | `FreightHistoryPage` | `FRETES:VER` |
| `/fretes/pagamentos` | `AggregatePaymentsPage` | `AGREGADOS:VER` (+ `EXPORTAR`) |
| `/feedback` | `FeedbackPage` | `FEEDBACK_CLIENTES:ACESSAR` (+ `VER`/`CRIAR`/`EXPORTAR`) |
| `/painel` | `ManagementDashboardPage` | `PAINEL_GERENCIAL:ACESSAR` |
| `/indicadores/pessoas` | `PeopleRankingPage` | `PAINEL_GERENCIAL:ACESSAR` |
| `/indicadores/transportes` | `TransportDashboardPage` | `PAINEL_GERENCIAL:ACESSAR` + `FRETES:VER` |
| `/cadastros` | `RegistriesPage` | `CADASTROS:ADMINISTRAR` ou `CONTROLE_ACESSO:ADMINISTRAR` |
| `/auditoria` | `AuditPage` | `AUDITORIA:VER` |
| `/rh/onibus` | `OnibusAgoraPage` | `ONIBUS:VER` |
| `/rh/onibus/pendencias` | `OnibusPendenciasPage` | `ONIBUS:REGISTRAR_MANUAL` |
| `/rh/onibus/viagens`, `/rh/onibus/viagens/{uuid}` | `OnibusViagensPage` | `ONIBUS:VER` (+ `REGISTRAR_MANUAL` / `ADMINISTRAR` / `EXPORTAR`) |
| `/rh/onibus/indicadores` | `OnibusIndicadoresPage` | `ONIBUS:VER` (+ `EXPORTAR`) |
| `/rh/onibus/reconhecimento` | `OnibusReconhecimentoPage` | `ONIBUS:VER` |
| `/rh/onibus/pessoas` | `OnibusPessoasPage` | `ONIBUS:VER` ou `ONIBUS:ADMINISTRAR` |
| `/rh/onibus/cadastros` | `OnibusCadastrosPage` | `ONIBUS:ADMINISTRAR` |
| `/onibus/terminal/parear`, `/onibus/terminal` | `OnibusTerminalPairPage`, `OnibusTerminalPage` | `X-Terminal-Token` (PWA sem login humano) |
| `/onibus/cadastro` | `OnibusGestorCadastroPage` | `X-Convite-Token` via hash `#t=` ou query `?t=` (sem login humano) |

---

## 3. Núcleo da Aplicação (`src/app/` e `src/shared/`)

- `src/main.tsx` — ponto de entrada React (`StrictMode` + `global.css`).
- `src/app/App.tsx` — coordena autenticação, lazy loading das páginas, alternância de manifesto PWA (`/onibus-terminal.webmanifest` vs `/manifest.webmanifest`), controle de acesso por rota e tela de acesso negado.
- `src/app/router.tsx` — roteador leve sobre History API (`navigate`, `usePathname`).
- `src/app/providers.tsx` — `AuthProvider` e `useAuth` (carrega `/me`, sincroniza token CSRF, expõe `login`, `logout`, `changePassword` e `resetPassword`).
- `src/app/layout/AppShell.tsx` — estrutura comum autenticada (menu lateral agrupado por setor, cabeçalho e adaptação responsiva).
- `src/shared/api/apiClient.ts` — cliente HTTP compartilhado (`apiRequest`, `apiBlob`): injeta cookies (`credentials: "include"`), `X-CSRF-Token`, `Idempotency-Key`, renovação automática de CSRF em `403`, timeout de 30 s e suporte a `AbortSignal`.
- `src/shared/api/apiError.ts` — normalização de erros HTTP (`ApiError`, `errorFromResponse`, `messageFromApiError`).
- `src/shared/api/requestCache.ts` — cache leve em memória para catálogos e listas de leitura.
- `src/shared/components/LoadingState.tsx` — componente de estado de carregamento acessível (`role="status"`).
- `src/shared/components/BrandMark.tsx` — marca visual Vilarejo Logística.
- `src/shared/components/FeedbackMessage.tsx` — arquivo reservado para futuro componente compartilhado de mensagens (atualmente cada módulo usa classes `.notice` / `.alert` de `common.module.css`).
- `src/shared/dateTime.ts`, `src/shared/uuid.ts`, `src/shared/drafts/sessionDraft.ts`, `src/shared/styles/classNames.ts`, `src/shared/styles/common.module.css` — utilitários de datas UTC/BRT, UUID, rascunhos de sessão e fundação visual do portal.

---

## 4. Módulos de Funcionalidade (`src/features/`)

### 4.1 Autenticação (`features/auth/`)

- `LoginPage.tsx`, `ChangePasswordPage.tsx`, `ResetPasswordPage.tsx`, `api.ts`, `types.ts`.

### 4.2 Entregas e Coletas (`features/deliveries/`)

- `DeliveryLaunchPage.tsx` e `DeliveryForm.tsx` — lançamento diário de entregas/coletas, rascunho em sessão, revisão e confirmação direta.
- `DeliveryHistoryPage.tsx`, `DeliveryCsvImportDialog.tsx`, `historyWorkbook.ts`, `classifications.ts` — filtros, paginação, correção/cancelamento, prévia CSV e exportação.

### 4.3 Fretes e Pagamentos (`features/freights/`)

- `FreightLaunchPage.tsx`, `FreightForm.tsx`, `HistoricalFreightForm.tsx`, `FreightDeliveryQueue.tsx` — lançamento de fretes (Agregados, Paulo Cruz e Just In Time), fila de entregas pendentes de frete, cotação em tempo real e edição histórica.
- `FreightHistoryPage.tsx`, `FreightImportDialog.tsx`, `historyWorkbook.ts`, `importWorkbook.ts` — histórico filtrável, importação em lote `.xlsx`/`.csv` e exportação Excel.
- `AggregatePaymentsPage.tsx`, `PaymentActionDialogs.tsx`, `PaymentReceiptModal.tsx`, `PaymentResponsibleDetailModal.tsx`, `paymentRequestWorkbook.ts`, `format.ts` — consolidação de pagamentos por responsável, baixas/status, número de NF, ajustes manuais e geração de solicitação de pagamento em `.xlsx`.

### 4.4 Reclamações e Elogios (`features/feedback/`)

- `FeedbackPage.tsx`, `FeedbackCsvImportDialog.tsx`, `api.ts`, `demoApi.ts`, `types.ts` — registro e importação CSV com prévia de elogios e reclamações vinculados a entregas confirmadas, consulta filtrada e exportação protegida.

### 4.5 Painéis Gerenciais e Rankings (`features/analytics/`)

- `ManagementDashboardPage.tsx` e `DashboardDetailDialog.tsx` — painel operacional de Entregas/OTIF com meta editável e detalhamento por clique.
- `PeopleRankingPage.tsx` — ranking coletivo/individual de motoristas e ajudantes.
- `TransportDashboardPage.tsx`, `TransportDashboardDetailDialog.tsx`, `transportDashboardUtils.ts` e `PaginatedTable.tsx` — painel gerencial de Transportes e Fretes com drill-down paginado.

### 4.6 Administração, Catálogos e Auditoria (`features/administration/`, `features/catalogs/`, `features/audit/`)

- `RegistriesPage.tsx` — CRUD de localidades (com cidade/UF), pessoas (incluindo classificação de frete e dados fiscais), motivos de não entrega e contas/perfis/escopos.
- `catalogs/api.ts` — consulta aos catálogos ativos compartilhados.
- `AuditPage.tsx` — consulta paginada e filtrável da trilha de auditoria administrativa.

### 4.7 Controle do Ônibus — RH, Mapa Cobli, Gestores e Terminal PWA (`features/onibus/`)

- **Shell e Paineis:** `OnibusWorkspaceShell.tsx` (abas + botão de atalho para o App do Motorista), `OnibusAgoraPage.tsx`, `PessoasABordoPanel.tsx` (lista nominal consolidada ao vivo com filtros por ônibus/setor e exportação CSV), `OnibusKpiGrid.tsx`.
- **Mapa Real Cobli:** `OnibusTrajetoMap.tsx` — mapa interativo **Leaflet** (Carto Voyager / OpenStreetMap com `referrerPolicy` anti-403 / Satélite Esri), atualização manual via `POST /trajeto/sincronizar`, polilinha rua a rua, paradas com geocercas, embarques e ônibus ao vivo.
- **Gestão e Relatórios:** `OnibusPendenciasPage.tsx`, `OnibusViagensPage.tsx`, `OnibusIndicadoresPage.tsx` (com drill-down nominal paginado), `OnibusReconhecimentoPage.tsx`, `OnibusPessoasPage.tsx`, `OnibusCadastrosPage.tsx` (com vínculo Cobli por placa e PIN universal), `BiometriaModal.tsx`, `ConvitesGestoresModal.tsx`, `EvidenciaViewer.tsx`, `PinInput.tsx`.
- **Terminal PWA e Link de Gestores:** `OnibusTerminalPairPage.tsx`, `OnibusTerminalPage.tsx` (abertura direta 1A sem rota e sem GPS do celular, câmera contínua *hands-free*, avisos por voz em `pt-BR` com botão Voz/Mudo, fila offline `IndexedDB`), `OnibusGestorCadastroPage.tsx`, `FaceOvalOverlay.tsx`, `faceEngine.ts`, `terminalApi.ts`, `gestorCadastroApi.ts`, `terminalHardware.ts` (beeps WebAudio, voz `speechSynthesis` offline + WakeLock), `terminalStorage.ts`.

Para detalhes de backend, segurança, LGPD e Cobli, consulte [`../docs/GUIA_MODULO_ONIBUS.md`](../docs/GUIA_MODULO_ONIBUS.md).

---

## 5. Configuração, Segurança e Build

- `vercel.json` — configura `npm run build`, rewrites de `/api/v1/*` e `/onibus/terminal/*`, headers de segurança globais (`Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Permissions-Policy` e `Content-Security-Policy` compatível com Leaflet, MediaPipe WASM e Google Fonts) e headers `Service-Worker-Allowed: /onibus/` + `Cache-Control: no-cache` para `/onibus-sw.js`.
- `index.html` — define `<meta name="referrer" content="no-referrer" />` para proteger tokens em URLs; o `OnibusTrajetoMap` sobrescreve `referrerPolicy` apenas nas tiles de mapa.
- `onibus-terminal.html`, `public/onibus-terminal.webmanifest` e `public/onibus-sw.js` — entrada, manifesto PWA e Service Worker dedicados ao celular embarcado (permitindo reabertura 100% offline sem nunca cachear `/api/*`).
- `vite.config.ts`, `tsconfig*.json`, `package.json` — build multi-entry (Portal + Terminal) e checagem estrita (`npm run typecheck && npm run build`).

---

## 6. Onde alterar cada coisa no Frontend

| Quero alterar… | Começo por… |
| :--- | :--- |
| Tema, fontes ou tokens globais | `src/styles/global.css` e `src/shared/styles/common.module.css` |
| Menu lateral, rotas ou controle de acesso visual | `src/app/layout/AppShell.tsx` e `src/app/App.tsx` |
| Cliente HTTP, CSRF ou tratamento de erros | `src/shared/api/apiClient.ts` e `src/shared/api/apiError.ts` |
| Entregas e Coletas | `src/features/deliveries/` |
| Fretes e Pagamentos de Transporte | `src/features/freights/` |
| Reclamações e Elogios | `src/features/feedback/` |
| Painéis Gerenciais e Rankings | `src/features/analytics/` |
| Cadastros e Acessos / Auditoria | `src/features/administration/` e `src/features/audit/` |
| Controle do Ônibus, Mapa Cobli, Gestores ou PWA | `src/features/onibus/` |
