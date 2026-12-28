# Guia Técnico do Backend (`LancamentoLogistica/backend`)

Este documento apresenta a arquitetura, o modelo de segurança, o catálogo de permissões, todos os módulos de domínio, os scripts CLI operacionais e as variáveis de ambiente da API FastAPI do **Portal de Logística**.

> Para o detalhamento aprofundado de biometria facial, LGPD, integração Cobli, links de gestores e PWA embarcado, consulte também o [Guia Técnico do Módulo Controle do Ônibus](GUIA_MODULO_ONIBUS.md).

---

## 1. Arquitetura em Camadas

O backend segue o padrão **Monólito Modular** com separação estrita de responsabilidades por domínio dentro de `backend/app/modules/<modulo>/`:

```text
Cliente (Portal React / Terminal PWA / Link Gestor)
        │ HTTPS (/api/v1/...)
        ▼
  router.py           → Contrato HTTP, status codes, headers (no-store), Depends() de Auth/CSRF/RBAC
        │
        ▼
  schemas.py          → Validação estrita Pydantic v2 (extra="forbid"), normalização e contratos JSON
        │
        ▼
  service.py          → Regras de negócio, idempotência, transações (commit/rollback), auditoria
        │
        ▼
  repository.py       → Consultas SQLAlchemy 2 parametrizadas (zero SQL concatenado)
        │
        ▼
  models.py           → Mapeamento ORM (op_logistica_*), FKs, UniqueConstraints e CheckConstraints
        │
        ▼
  MySQL 8 RDS (staging/prod)  |  SQLite em memória (testes unitários)
```

### Camada Central (`backend/app/core/` e `backend/app/api/v1/`)

| Arquivo | Responsabilidade |
| :--- | :--- |
| `app/main.py` | Instancia o `FastAPI`, configura CORS restritivo, registra exception handlers e monta `api_router` em `/api/v1` + `GET /health`. |
| `app/model_registry.py` | Importa todos os modelos ORM para `Base.metadata` e declara `CORE_OPERATIONAL_TABLES` e `OPTIONAL_OPERATIONAL_TABLES` (degradação segura quando uma tabela opcional ainda não foi migrada). |
| `app/core/config.py` | `Settings` (Pydantic Settings): carrega e valida variáveis de ambiente, exige segredos/HTTPS fora de `local/dev/test` e decodifica `ONIBUS_BIOMETRIA_KEY`. |
| `app/core/database.py` | Gerencia `Engine`, `SessionLocal`, healthcheck do pool e dependência `get_db` com encerramento garantido. |
| `app/core/db_tunnel.py` | Túnel SSH opcional (`USE_DB_TUNNEL=true`) para conectar o host local ao MySQL privado na RDS via bastion EC2/Tailscale (desativado na EC2). |
| `app/core/orm.py` | Base declarativa `Base` do SQLAlchemy 2 compartilhada por todos os módulos. |
| `app/core/security.py` | Hash/verificação de senhas e PINs (**Argon2id**), geração de tokens de sessão/CSRF (HMAC-SHA256 com comparação constante) e rate limiter em memória (`SlidingWindowRateLimiter`). |
| `app/core/exceptions.py` | Hierarquia `APIError` (`AuthenticationError`, `PermissionDeniedError`, `NotFoundError`, `ConflictError`, `ServiceUnavailableError`) e handlers globais que devolvem JSON padronizado sem vazar stack traces. |
| `app/core/logging.py` | Configuração de logs estruturados sem expor senhas, tokens, vetores biométricos ou chaves de API. |
| `app/api/v1/dependencies.py` | Dependências FastAPI reutilizáveis: `DatabaseSession`, `CurrentAuth`, `CsrfProtectedAuth`, `require_permission(PermissionCode.*)` e validação de `Origin`/`X-CSRF-Token`. |
| `app/api/v1/router.py` | Compõe os 9 routers de domínio sob `/api/v1`. |

---

## 2. Modelos de Autenticação e Autorização

A API opera **três superfícies de autenticação isoladas** para reduzir a superfície de ataque:

1. **Portal Web (usuários humanos):**
   - Sessão persistente em banco (`op_logistica_sessao`) via cookie `HttpOnly` + `SameSite=Lax` + `Secure` (fora de local).
   - Todas as mutações (`POST`, `PUT`, `PATCH`, `DELETE`) exigem validação de `Origin` (lista branca CORS) + cabeçalho `X-CSRF-Token` assinado por HMAC vinculado ao ID da sessão (`CsrfProtectedAuth`).
   - Autorização via **RBAC com Escopos** (`access_control`): toda ação verifica a permissão (`RECURSO:ACAO`) e o escopo concedido ao usuário (`GLOBAL`, `SETOR` ou `LOCALIDADE`).
2. **Terminal Embarcado PWA (`/api/v1/onibus/terminal/*`):**
   - Sem sessão de usuário humano e sem cookie: autentica via cabeçalho `X-Terminal-Token` (armazenado no banco apenas como hash SHA-256).
   - Ações críticas do motorista e cadastro via PIN universal usam tokens HMAC curtos com separação de domínio (`crypto.py`).
3. **Link Mágico de Cadastro para Gestores (`/api/v1/onibus/cadastro-gestor/*`):**
   - Autentica via cabeçalho `X-Convite-Token` (hash SHA-256 em `op_logistica_onibus_convite_gestor`), com escopo restrito **apenas** a ler o contexto do convite e cadastrar colaborador + biometria facial para aquele setor.

### Catálogo de Permissões, Perfis e Setores (`access_control/catalog.py`)

- **Setores operacionais:** `SUPORTE` (Entregas/Coletas), `TRANSPORTE` (Fretes e Pagamentos) e `RH` (Controle do Ônibus).
- **Perfis padrão:**
  - `DEV`, `GESTOR`, `DIRETORIA` — conjunto completo de permissões (contas `DEV` com escopo global herdam automaticamente qualquer nova permissão ativa do catálogo).
  - `OPERADOR` — `CADASTROS:ADMINISTRAR`, `ENTREGAS_DIARIAS:{VER,CRIAR,EDITAR_RASCUNHO}`, `FEEDBACK_CLIENTES:{ACESSAR,VER,CRIAR,EXPORTAR}`.
  - `CADASTRADOR` — `CADASTROS:ADMINISTRAR`, `FEEDBACK_CLIENTES:{ACESSAR,VER,EXPORTAR}`.
  - `SUPERVISAO` — `ONIBUS:{VER,REGISTRAR_MANUAL}`.
  - `RH` — `ONIBUS:{VER,REGISTRAR_MANUAL,EXPORTAR,ADMINISTRAR}`.

| Recurso | Códigos de permissão |
| :--- | :--- |
| `CONTROLE_ACESSO` | `CONTROLE_ACESSO:ADMINISTRAR` |
| `CADASTROS` | `CADASTROS:ADMINISTRAR` |
| `ENTREGAS_DIARIAS` | `ENTREGAS_DIARIAS:VER`, `CRIAR`, `EDITAR_RASCUNHO`, `CORRIGIR`, `CANCELAR` |
| `FEEDBACK_CLIENTES` | `FEEDBACK_CLIENTES:ACESSAR`, `VER`, `CRIAR`, `EXPORTAR` |
| `PAINEL_GERENCIAL` | `PAINEL_GERENCIAL:ACESSAR` |
| `AUDITORIA` | `AUDITORIA:VER` |
| `FRETES` | `FRETES:VER`, `CRIAR` |
| `AGREGADOS` | `AGREGADOS:VER`, `EXPORTAR` |
| `ONIBUS` | `ONIBUS:VER`, `REGISTRAR_MANUAL`, `EXPORTAR`, `ADMINISTRAR` |

---

## 3. Mapa de Módulos de Domínio (`backend/app/modules/`)

| Módulo | Prefixo HTTP | Principais arquivos e responsabilidades |
| :--- | :--- | :--- |
| **`auth`** | `/auth/*`, `/me` | Login com rate limit, logout, sessão ativa, emissão de token CSRF, troca de senha e redefinição controlada (`models.py`, `normalization.py`, `repository.py`, `service.py`, `router.py`, `schemas.py`). |
| **`access_control`** | `/access/*` | Gestão de usuários, senha temporária, identidade, perfis, recursos, permissões e concessões de escopo com regras de hierarquia (somente `DEV` global altera perfis/concede `DEV`). |
| **`catalogs`** | `/setores`, `/localidades`, `/pessoas`, `/motivos`, `/cadastros/*` | Leitura operacional e CRUD administrativo versionado de localidades (cidade/UF), pessoas (motoristas/ajudantes, classificação de frete e dados fiscais) e motivos de não entrega. |
| **`deliveries`** | `/deliveries/*` | Lançamentos diários de entregas e coletas: rascunho, confirmação, nova revisão de correção, cancelamento justificado, peso/código de cliente, ocorrências individuais de motivo e trilha de eventos. |
| **`feedback`** | `/feedbacks/*` | Manifestações de clientes (`ELOGIO`/`RECLAMACAO`) ligadas a itens de entregas confirmadas, idempotência obrigatória (`Idempotency-Key`), prévia e importação CSV em lote e exportação. |
| **`fretes`** | `/freights/*` | Motor tarifário (`calculator.py`, `tariff_catalog.py` — Agregados, Paulo Cruz com reajuste +5% a partir de 01/12/2026 e Just In Time), fila de entregas pendentes, lançamentos, edição histórica, cancelamento, exportação `.xlsx` e módulo financeiro de pagamentos/ajustes/baixas/NF (`payment_service.py`). |
| **`analytics`** | `/analytics/*` | Painel Gerencial de Entregas (`service.py`), cálculo de OTIF, meta editável auditada (`GET/PUT /goal`) e Painel Gerencial de Transportes (`transport_service.py`) com detalhamento paginado e consultas em número constante `O(1)`. |
| **`audit`** | `/audit/*` | Consulta paginada da trilha administrativa de eventos (`GET /audit/events`), restrita a metadados. |
| **`onibus`** | `/onibus/*` | Controle do Ônibus completo (63 endpoints): biometria 512D (`face_extractor.py`, `face_matching.py`, `crypto.py`), terminal PWA (`terminal_service.py`), supervisão (`management_service.py`), indicadores (`analytics_service.py`), links de gestores (`convite_gestor_service.py`) e rastreamento real Cobli (`cobli_service.py`). Ver [GUIA_MODULO_ONIBUS.md](GUIA_MODULO_ONIBUS.md). |
| **`workflow`** | *(reservado)* | Pacote reservado para futura extração de máquina de estados de revisões/cancelamentos (hoje tratados em `deliveries`). |

---

## 4. Scripts CLI Operacionais (`backend/scripts/`)

| Script | Uso e precauções |
| :--- | :--- |
| `local_dev_bootstrap.py` | Prepara banco local descartável (`op_logistica_dev`) e a primeira conta `DEV`. **Bloqueado fora de ambiente local.** |
| `provision_staging_dev.py` | Prepara recursos/permissões/perfis padrão e a primeira conta `DEV` global no catálogo `vilarejo_bi_logistica_staging`. Ver [provisionar-staging.md](provisionar-staging.md). |
| `check_staging_db.py` | Valida conectividade e permissões de leitura da credencial de runtime em staging sem alterar dados. |
| `provision_user.py` | Cria conta local interativamente via terminal (sem endpoint público de auto-cadastro). |
| `onibus_manutencao.py` | Rotina idempotente para cron (a cada 5 min): fecha viagens de ônibus vencidas (>90 min), expira pendências >24h, apaga evidências vencidas (>15 dias) e finaliza snapshots Cobli pendentes. |
| `recalcular_paulo_cruz_dezembro.py` | Script idempotente (com `--dry-run` e `--apply`) que aplica o reajuste de +5% nos fretes Paulo Cruz (inclusive carro de apoio) lançados a partir de 01/12/2026. |

---

## 5. Variáveis de Ambiente (`backend/app/core/config.py`)

| Variável | Padrão | Obrigatória em staging/prod? | Descrição |
| :--- | :--- | :---: | :--- |
| `APP_ENV` | `local` | Sim (`staging`/`production`) | Ativa travas de segurança (cookies Secure, segredos obrigatórios, Cobli HTTPS). |
| `API_PREFIX` | `/api/v1` | Não | Prefixo versionado da API e `Path` do cookie de sessão. |
| `CORS_ALLOWED_ORIGINS` | `http://localhost:5173` | Sim | Lista de origens autorizadas separadas por vírgula (também usada na validação de `Origin` do CSRF). |
| `OP_LOGISTICA_DATABASE_URL` | `None` | Sim | URL SQLAlchemy (`mysql+pymysql://...`) usando credencial de runtime (nunca credencial de migration). |
| `SESSION_SECRET` | efêmera em local | **Sim** (≥ 32 bytes) | Chave de assinatura HMAC de sessões e tokens CSRF. |
| `SESSION_TTL_MINUTES` | `720` | Não | Duração da sessão autenticada em minutos (5 a 43.200). |
| `SESSION_COOKIE_NAME` | `op_logistica_session` | Não | Nome do cookie `HttpOnly` de sessão. |
| `SESSION_COOKIE_SECURE` | `true` fora de local | Não (`false` bloqueado em prod) | Exige HTTPS para envio do cookie. |
| `SESSION_COOKIE_SAMESITE` | `lax` | Não | Política `SameSite` (`lax`, `strict` ou `none` com `Secure=true`). |
| `LOGIN_RATE_LIMIT_ATTEMPTS` / `WINDOW_SECONDS` | `5` / `900` | Não | Limite de tentativas falhas de login/PIN por janela de tempo. |
| `USE_DB_TUNNEL`, `USE_TAILSCALE`, `EC2_HOST`, `TAILSCALE_EC2_IP`, `RDS_ENDPOINT`, `SSH_KEY_PATH` | `false` / `None` | Não (desativar na EC2) | Parâmetros opcionais do túnel SSH local para acessar RDS privada. |
| `ONIBUS_BIOMETRIA_KEY` | efêmera em local | **Sim** (64 hex / 32B) | Chave AES-256-GCM para criptografia de templates faciais e evidências JPEG. |
| `ONIBUS_VERSAO_MODELO_FACIAL` | `ghostfacenet-512d-v1` | Não | Versão do modelo biométrico aceito pela API. |
| `ONIBUS_LIMIAR_FACIAL` / `ONIBUS_MARGEM_FACIAL` | `0.55` / `0.08` | Não | Limiar máximo de distância cosseno (512D) e margem mínima para o 2º colocado. |
| `ONIBUS_FECHAMENTO_AUTOMATICO_MIN` | `90` | Não | Minutos até o encerramento automático de viagens de ônibus abertas. |
| `ONIBUS_EVIDENCIA_RETENCAO_DIAS` | `15` | Não | Retenção máxima (em dias) das fotos de evidência LGPD. |
| `ONIBUS_DRIVER_TOKEN_TTL_SECONDS` | `300` | Não | Validade (segundos) do token HMAC de autorização do motorista. |
| `ONIBUS_PAIRING_TTL_MINUTES` / `ONIBUS_PAIRING_REUSABLE` | `0` / `true` | Não | `0` = código de pareamento sem expiração; `true` = reutilizável até gerar outro. |
| `COBLI_API_KEY` *(ou alias `TOKEN_API_COBLI`)* | `None` | Recomendada | Chave da API Cobli para trajeto real no mapa e telemetria ao vivo. |
| `COBLI_API_BASE_URL` / `COBLI_TIMEOUT_SECONDS` | `https://api.cobli.co` / `12` | Não (`https://` exigido em prod) | Endpoint base e timeout das chamadas à Cobli. |

---

## 6. Onde alterar cada coisa no Backend

| Quero alterar… | Começo por… |
| :--- | :--- |
| Permissões, perfis padrão ou setores | `backend/app/modules/access_control/catalog.py` |
| Sessão, cookies, CSRF ou rate limit | `backend/app/core/security.py`, `app/api/v1/dependencies.py` e `app/modules/auth/` |
| Regras de Entregas/Coletas ou OTIF | `backend/app/modules/deliveries/service.py` e `app/modules/analytics/service.py` |
| Tabela tarifária ou cálculo de Fretes | `backend/app/modules/fretes/tariff_catalog.py` e `calculator.py` |
| Pagamentos, baixas, NF ou ajustes de Fretes | `backend/app/modules/fretes/payment_service.py` |
| Reclamações e elogios (CSV / idempotência) | `backend/app/modules/feedback/service.py` |
| Controle do Ônibus (biometria, PWA, links gestores, Cobli) | `backend/app/modules/onibus/` e [GUIA_MODULO_ONIBUS.md](GUIA_MODULO_ONIBUS.md) |
| Schema físico das tabelas MySQL | `backend/app/modules/*/models.py` + nova migration em `VilarejoBI/alembic/versions/logistica/` |
