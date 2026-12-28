# LancamentoLogistica · Portal de Logística Vilarejo

Portal web full-stack para operação, controle e auditoria de processos de Logística e RH da **Vilarejo Acabamentos**, separado do `VilarejoBI` e da automação de planilhas.

- **Backend:** Python 3.12+ · FastAPI · SQLAlchemy 2 · Pydantic v2 · MySQL 8 (RDS) · ONNX Runtime (`YuNet` + `GhostFaceNet 512D`) · Integração Cobli (`httpx`).
- **Frontend:** React 19 · TypeScript · Vite · CSS Modules · Leaflet (mapas reais Cobli) · MediaPipe Face Landmarker (WASM local) · PWA embarcado (`IndexedDB`).

---

## Módulos do Portal

| Módulo | Rotas principais | Descrição |
| :--- | :--- | :--- |
| **Autenticação e Acessos (RBAC)** | `/login`, `/trocar-senha`, `/redefinir-senha`, `/cadastros` | Sessão persistente por cookie `HttpOnly`, proteção CSRF, Argon2id, perfis (`DEV`, `GESTOR`, `DIRETORIA`, `OPERADOR`, `CADASTRADOR`, `SUPERVISAO`, `RH`) e escopos por setor/localidade. |
| **Entregas e Coletas** | `/entregas`, `/entregas/{id}`, `/historico` | Lançamento diário com rascunho, confirmação, correção versionada, cancelamento justificado, importação/exportação CSV e cálculo de OTIF. |
| **Fretes e Pagamentos** | `/fretes`, `/fretes/historico`, `/fretes/pagamentos` | Cotação tarifária auditável (Agregados, Paulo Cruz e Just In Time), fila de entregas pendentes, fechamento financeiro, ajustes, NF e planilhas `.xlsx`. |
| **Reclamações e Elogios** | `/feedback` | Registro, importação CSV com prévia, consulta filtrada e exportação de manifestações vinculadas a entregas confirmadas. |
| **Painéis Gerenciais** | `/painel`, `/indicadores/pessoas`, `/indicadores/transportes` | KPIs operacionais, meta editável auditada, ranking misto por equipe/pessoa e painel de transportes com drill-down paginado. |
| **Controle do Ônibus (RH + PWA + Cobli)** | `/rh/onibus/*`, `/onibus/terminal/*`, `/onibus/cadastro` | Reconhecimento facial 512D, abertura direta de viagem sem rota/GPS, rastreamento real rua a rua via **Cobli** em mapa Leaflet, painel *Quem está no ônibus agora*, links mágicos para gestores e app PWA offline-first. |
| **Auditoria Administrativa** | `/auditoria` | Trilha paginada de eventos operacionais e administrativos (somente metadados, sem exposição de dados sensíveis livres). |

---

## Como rodar localmente

### 1. Opção rápida com Docker Compose (MySQL + API + Frontend)

```bash
cd LancamentoLogistica
docker compose up -d db
docker compose run --rm api python -m scripts.local_dev_bootstrap
docker compose up api frontend
```

- Frontend: `http://localhost:5173`
- API / OpenAPI local: `http://localhost:8000/api/v1` (`http://localhost:8000/docs` em ambiente local)

### 2. Executando Backend e Frontend direto no host

#### Backend (Python `.venv`)

```bash
cd LancamentoLogistica/backend
cp .env.example .env   # preencha apenas valores locais/staging aprovados
.venv/bin/uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

#### Frontend (Node 22+)

```bash
cd LancamentoLogistica/frontend
npm ci
npm run dev            # conectado à API configurada em .env.local
# ou, para visualização isolada sem backend (dados fictícios no navegador):
npm run dev:demo
```

> O frontend conecta na API por padrão (`VITE_DEMO_MODE=false`). O modo demonstração só é ativado explicitamente com `VITE_DEMO_MODE=true`. **Nunca** use o bootstrap local contra staging ou produção.

---

## Validação e Testes

```bash
# Backend: compilação + suíte completa (137 testes em SQLite isolado)
cd LancamentoLogistica/backend
.venv/bin/python -m compileall -q app tests scripts
.venv/bin/python -m unittest discover -s tests

# Frontend: checagem estrita de tipos + build de produção
cd LancamentoLogistica/frontend
npm run typecheck && npm run build
```

---

## Estrutura do Repositório

```text
LancamentoLogistica/
├── backend/
│   ├── app/
│   │   ├── api/v1/          # Composição de rotas e dependências (auth, CSRF, RBAC, DB)
│   │   ├── core/            # Config (Pydantic Settings), database, túnel SSH, segurança, erros
│   │   └── modules/         # auth, access_control, catalogs, deliveries, feedback, fretes, analytics, audit, onibus, workflow
│   ├── migrations/          # Referência da cadeia Alembic `logistica` (mantida em VilarejoBI)
│   ├── scripts/             # CLI operacionais (bootstrap local, provisionamento staging, cron ônibus, recálculos)
│   └── tests/               # 21 suítes automatizadas (unittest + SQLite isolado)
├── frontend/
│   ├── public/              # Manifestos PWA e modelos locais MediaPipe (/models/mediapipe)
│   ├── src/
│   │   ├── app/             # Roteamento, AuthProvider, AppShell e App.tsx
│   │   ├── features/        # administration, analytics, audit, auth, catalogs, deliveries, feedback, freights, onibus
│   │   └── shared/          # apiClient (CSRF/timeout), apiError, cache, componentes e estilos compartilhados
│   └── vercel.json          # Rewrites de API/PWA e headers de segurança (CSP, X-Frame-Options, Permissions-Policy)
├── deploy/ec2/              # Docker Compose hardened (read_only), Nginx e runbook de deploy staging
└── docs/                    # Especificação, modelo DBML e guias técnicos completos
```

---

## Índice de Documentação

| Documento | Conteúdo |
| :--- | :--- |
| [Guia do Backend e Arquitetura da API](docs/GUIA_BACKEND.md) | Camadas, autenticação, matriz RBAC, todos os módulos, scripts CLI e variáveis de ambiente. |
| [Guia Técnico do Módulo Controle do Ônibus](docs/GUIA_MODULO_ONIBUS.md) | Biometria GhostFaceNet 512D, LGPD/AES-GCM, integração Cobli, link de gestores, PWA offline e todos os endpoints. |
| [Guia do Frontend](frontend/GUIA_FRONTEND.md) | Mapa de rotas, telas, componentes, estado, PWA e onde alterar cada funcionalidade. |
| [Execução e Publicação do Frontend](frontend/README.md) | Configuração `.env.local`, deploy Preview/Production na Vercel e modo demo. |
| [Migrations (cadeia Alembic `logistica`)](backend/migrations/README.md) | Histórico linear das 28 revisões (`7f2c1a9b4d60` → `c4a9e7b1d302`) e procedimento seguro de upgrade. |
| [Suíte de Testes do Backend](backend/tests/README.md) | Mapa das 21 suítes de testes automatizados e comandos de execução. |
| [Deploy de Staging na EC2](deploy/ec2/README.md) | Build Docker, Nginx, variáveis obrigatórias (`COBLI_API_KEY`, `ONIBUS_BIOMETRIA_KEY`) e ordem de deploy com migrations. |
| [Provisionamento da Primeira Conta DEV em Staging](docs/provisionar-staging.md) | Execução controlada de `scripts.provision_staging_dev` no catálogo `vilarejo_bi_logistica_staging`. |
| [Padrões de Commit](docs/padroes-de-commit.md) | Convenções de Conventional Commits e separação de alterações por assunto. |
| [Especificação do Portal](docs/especificacao_portal_lancamento_logistica.md) | Especificação funcional e regras de negócio originais do portal. |
| [Modelo Operacional DBML](docs/modelo_operacional_lancamento_logistica.dbml) | Diagrama relacional do schema `op_logistica_*`. |

---

## Segurança e Publicação

- **Sem cadastro público:** contas de usuários do Portal são provisionadas exclusivamente pela Administração autenticada ou via `scripts/provision_staging_dev.py`.
- **Evolução de schema:** todas as tabelas `op_logistica_*` evoluem pela cadeia única Alembic `logistica` em `VilarejoBI/alembic/versions/logistica/`. Aplique migrations **antes** de subir nova imagem Docker — a API nunca roda Alembic no startup.
- **Segredos:** mantenha `.env` fora do Git, nunca coloque credenciais em variáveis `VITE_*` e garanta `SESSION_SECRET`, `ONIBUS_BIOMETRIA_KEY` e `COBLI_API_KEY` configurados no ambiente EC2.
