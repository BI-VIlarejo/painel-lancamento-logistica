# Guia Técnico do Módulo Controle do Ônibus

Este documento descreve a arquitetura completa, a segurança (incluindo LGPD), a integração de rastreamento **Cobli**, o fluxo de **Links Mágicos para Gestores**, o modelo de dados, os 63 endpoints HTTP, os arquivos do backend/frontend/PWA e a operação em produção do módulo **Controle do Ônibus** do Portal de Logística.

---

## 1. Visão Geral e Arquitetura

O módulo **Controle do Ônibus** atende **três frentes complementares** sobre o mesmo backend FastAPI (`/api/v1/onibus`) e o mesmo banco MySQL operacional (`op_logistica_onibus_*`):

1. **Portal Web do RH e Supervisão (`/rh/onibus/*`):** acompanhamento ao vivo (*Agora* com painel consolidado *Quem está no ônibus agora* e mapa real ao vivo da **Cobli**), fila de pendências com foto de evidência (prazo de 24 h), histórico de viagens com mapa rua a rua e paradas, indicadores gerenciais com drill-down nominal, métricas técnicas de reconhecimento, gestão de colaboradores/motoristas/biometria, geração de links para gestores, cadastros de ônibus/rotas/terminais (com vínculo Cobli por placa) e PIN universal.
2. **Terminal Embarcado PWA (`/onibus/terminal` e `/onibus/terminal/parear`):** aplicativo web instalável para o celular fixo do ônibus (ou aparelho reserva), montado **fora do `AuthProvider`** (zero 401 de sessão humana), com **abertura direta de viagem sem rota e sem GPS do celular (Decisão 1A)**, embarque contínuo *hands-free* (`Face-Exit Guard` + retorno automático em 1,8 s), feedback por **voz `pt-BR` offline + beeps** (com botão Voz/Mudo), fila offline `IndexedDB`, Service Worker (`/onibus-sw.js`) para reabertura sem internet e WakeLock.
3. **Link de Cadastro para Gestores (`/onibus/cadastro#t=<token>` ou `?t=<token>`):** página pública ultra-simples (sem login no portal) enviada pelo RH a cada gestor para que ele cadastre nome, setor e as 3 poses faciais dos seus colaboradores direto no banco, com detecção de rosto duplicado e rate limit por convite.

```text
Portal RH (/rh/onibus/*)       Terminal PWA (/onibus/terminal/*)     Link Gestor (/onibus/cadastro)
Cookie + CSRF + RBAC           X-Terminal-Token + IndexedDB          X-Convite-Token (SHA-256)
        │                                    │                                    │
        └────────────────────────────────────┼────────────────────────────────────┘
                                             ▼
                             FastAPI Router (/api/v1/onibus)
                           backend/app/modules/onibus/router.py
                                             │
   ┌───────────────────┬─────────────────────┼─────────────────────┬────────────────────┐
   ▼                   ▼                     ▼                     ▼                    ▼
service.py     terminal_service.py   management_service.py  analytics_service.py  convite_gestor_service.py
(Cadastros,    (Pareamento, 1A,      (Painel Agora,         (Indicadores, drill-  (Links mágicos
 PIN, CSV,      embarques, offline)   pendências, evidência) down, métricas, CSV)  por gestor/setor)
 Biometria)            │                     │                     │                    │
   │                   └──────────┬──────────┘                     │                    │
   ▼                              ▼                                │                    │
face_extractor.py          cobli_service.py                        │                    │
face_matching.py           (Pool httpx, single-flight,             │                    │
(ONNX 512D + 1:N)           Haversine, telemetria,                 │                    │
   │                        BackgroundTasks pós-close)             │                    │
   ▼                              │                                ▼                    ▼
crypto.py (AES-256-GCM / HMAC)    ▼                          repository.py (SQLAlchemy 2)
   │                    API Cobli (HTTPS 443)                      │
   └──────────────────────────────┴────────────────────────────────┘
                                  ▼
                 MySQL RDS (13 tabelas op_logistica_onibus_*)
                 + Cron scripts/onibus_manutencao.py (5 em 5 min)
```

> **Arquitetura biométrica ativa (`ghostfacenet-512d-v1`):** o navegador executa exclusivamente detecção de landmarks e **Quality Gate** local via **MediaPipe Face Landmarker** (WASM + `.task` empacotados em `/models/mediapipe`, sem CDN externo) com guia de **3 poses estilo Gov.br** (`FRONTAL`, `ESQUERDA`, `DIREITA`), anel radial SVG (`FaceOvalOverlay`) e embarque contínuo **hands-free** com trava `Face-Exit Guard`. O servidor recebe apenas os frames JPEG limpos (`imagens_base64`), extrai embeddings **512D** em RAM via `YuNet` + `GhostFaceNet` (`face_extractor.py`), bloqueia duplicidade facial entre pessoas ativas e descarta imediatamente as fotos de cadastro.

---

## 2. Segurança, Permissões e Conformidade LGPD

### 2.1 Permissões no Portal Web (`access_control/catalog.py`)

Todas as rotas do portal exigem sessão por cookie + `Origin`/CSRF em mutações e escopo `GLOBAL` ou `SETOR = RH`, além de uma das permissões abaixo:

| Permissão | Código | Escopo de uso |
| :--- | :--- | :--- |
| Visualização | `ONIBUS:VER` | Painel *Agora*, histórico de viagens, mapa/sync Cobli (`POST /trajeto/sincronizar` com CSRF), indicadores + drill-down nominal, métricas de reconhecimento e consulta de pessoas |
| Registro Manual | `ONIBUS:REGISTRAR_MANUAL` | Fila de pendências, visualização de evidências (`GET /evidencias/{id}` aceita `VER` ou `REGISTRAR_MANUAL`), confirmação/descarte de pendências e registro manual avulso |
| Exportação | `ONIBUS:EXPORTAR` | Exportações CSV auditadas (viagens, uso por colaborador e indicadores) |
| Administração | `ONIBUS:ADMINISTRAR` | CRUD de veículos (+ vínculo Cobli), rotas, terminais, código de pareamento, PIN universal, convites de gestores, cadastro/edição/importação de pessoas (`GET`s administrativos aceitam `VER` ou `ADMINISTRAR`), PIN de motorista, biometria e abertura/encerramento gerencial de viagens |

### 2.2 Autenticação do Terminal e dos Links de Gestores

- **Terminal Embarcado (`X-Terminal-Token`):** pareamento por código de 8 caracteres (sem `0/O/1/I`). Por padrão (`ONIBUS_PAIRING_TTL_MINUTES=0`, `ONIBUS_PAIRING_REUSABLE=true`), o código não expira e pode ser reutilizado pelo mesmo terminal até o RH gerar um novo código ou desativar o aparelho. O banco guarda apenas o hash **SHA-256** do código e do token.
- **Tokens HMAC com separação de domínio (`crypto.py`):**
  - `onibus:driver-confirm:v1:` — autoriza o motorista identificado (rosto ou PIN pessoal) a abrir ou encerrar viagem (`ONIBUS_DRIVER_TOKEN_TTL_SECONDS`, padrão `300 s`).
  - `onibus:universal-driver-reg:v1:` — autoriza exclusivamente cadastrar **novo motorista** após validar o PIN universal.
- **Links Mágicos de Gestores (`X-Convite-Token`):** o token é exibido uma única vez ao RH e armazenado apenas como hash **SHA-256**. Pode ser revogado ou regenerado a qualquer momento. A página aceita `#t=` (preferido) ou `?t=` e o `vercel.json` + `<meta name="referrer" content="no-referrer">` impedem vazamento do token em referrers externos.
- **Proteção contra força bruta e IP real atrás de proxy:** pareamento, PIN pessoal de motorista (com bucket global por terminal e teto de 10 verificações por lote offline), PIN universal, tokens de convite e conflitos 409 por convite possuem rate limiting em memória (`HTTP 429`). O `deploy/ec2/nginx.conf` (`client_max_body_size 25m` + `set_real_ip_from` RFC1918) e o `backend/Dockerfile` (`--proxy-headers --forwarded-allow-ips`) garantem que o rate limit leia o IP real do cliente sem aceitar spoofing externo. Todos os PINs usam **Argon2id**.

### 2.3 Privacidade Biométrica e LGPD

- **Criptografia em repouso (`crypto.py`):** vetores faciais (512D = 2.077 bytes; 128D legado = 541 bytes) e fotos de evidência JPEG são criptografados com **AES-256-GCM versionado** (`[1B versão][12B nonce][ciphertext + 16B tag]`), chave `ONIBUS_BIOMETRIA_KEY` e **isolamento por AAD** (`onibus:template-facial:v1` vs `onibus:evidencia-jpeg:v1`).
- **Zero retenção de fotos de cadastro:** nenhuma fotografia de cadastro é salva em banco ou disco — apenas vetores matemáticos criptografados + versão/data do termo LGPD.
- **Retenção limitada de evidências:** fotos JPEG de embarque/tentativa têm `expira_em` obrigatório (`15 dias`) e são excluídas fisicamente pelo cron mantendo os embarques via `ON DELETE SET NULL`.
- **Unicidade biométrica e exclusão física:** o backend impede cadastrar o mesmo rosto em duas pessoas ativas distintas; inativar pessoa, excluir biometria ou registrar recusa LGPD remove fisicamente todos os vetores da pessoa e audita o evento.

---

## 3. Integração Cobli e Abertura Direta (Decisão 1A)

- **Abertura direta sem rota e sem GPS do celular (Decisão 1A):** no App do Motorista, após reconhecer o rosto/PIN, a viagem abre imediatamente (`id_rota = NULL`, `sentido = NULL`, sem `watchPosition` nem pedido de permissão GPS no celular). Rotas fixas permanecem opcionais para uso gerencial.
- **Live Proxy + Snapshot (`cobli_service.py`):**
  - **Vínculo automático por placa:** cruza `op_logistica_onibus_veiculo.placa` normalizada contra `GET /public/v1/vehicles` e grava `cobli_vehicle_id` / `cobli_device_id` no veículo (também acionável manualmente via `POST /veiculos/{id}/vincular-cobli`). Ao alterar a placa do veículo, o vínculo antigo e o cache ao vivo são invalidados.
  - **Viagem aberta (ao vivo):** consulta `GET /herbie-1.1/dash/device-trip` + telemetria `GET /public/v1/devices/{deviceId}/telemetry`, com **cache LRU de 25 s** (máx. 200 viagens, sem cachear erros), **single-flight lock** por `id_viagem` e **cache negativo de 120 s** para placas não encontradas.
  - **Viagem encerrada (snapshot permanente):** encerramentos (terminal, gestão ou lote offline) agendam `sync_viagem_trajeto_in_background` via FastAPI **`BackgroundTasks`** (nunca bloqueia o celular do motorista na rede 4G). Todas as chamadas HTTP à Cobli liberam a conexão RDS antes de aguardar rede (`db.rollback()`) e `/telemetry` limita timeout em 4 s sem retry. O snapshot só é marcado `finalizado = True` quando há pontos **e** já passou a janela de estabilização de **3 minutos** pós-encerramento (ou automaticamente após **24 h** se a Cobli continuar sem pontos; também acionável via `POST /viagens/{codigo}/trajeto/sincronizar` com CSRF + cooldown de 20 s). Um snapshot já populado nunca é sobrescrito por resposta vazia da Cobli.
  - **Cálculo de KM real (Haversine):** ordena timestamps, descarta 1º ponto outlier, coordenadas `(0, 0)`, micro-ruído parado (`< 3 m`) e saltos impossíveis (`> 160 km/h` ou `dt <= 0` com salto `> 150 m`) **sem ancorar no ponto descartado**, alimentando `viagem.distancia_km` e os KPIs gerenciais.
  - **Mapa Leaflet (`OnibusTrajetoMap.tsx`):** estilos `Mapa` (Carto Voyager), `Ruas` (OpenStreetMap com `referrerPolicy: "strict-origin-when-cross-origin"` para evitar HTTP 403 e fallback automático) e `Satélite` (Esri), com polilinha dupla, pinos A/B, paradas com geocercas, embarques e marcador pulsante ao vivo.

---

## 4. Arquivos do Backend (`LancamentoLogistica/backend`)

### 4.1 Módulo `app/modules/onibus/`

| Arquivo | Responsabilidade principal |
| :--- | :--- |
| `models.py` | Mapeamento ORM SQLAlchemy das **13 tabelas** `op_logistica_onibus_*`, índices, FKs e `CheckConstraint`s. |
| `crypto.py` | AES-256-GCM versionado com AAD, empacotamento float32 (128D/512D), geração/hash SHA-256 de códigos/tokens e tokens HMAC com separação de domínio. |
| `face_extractor.py` | Inferência ONNX server-side (`YuNet` + alinhamento Umeyama 112×112 + `GhostFaceNet 512D`), proteção contra *decompression bomb* e descarte imediato em RAM. |
| `models_onnx/` | Pesos ONNX empacotados na imagem Docker (`read_only: true`): `face_detection_yunet_2023mar.onnx` e `ghostfacenet_fp32.onnx`. |
| `face_matching.py` | Matching 1:N (distância de cosseno 512D / euclidiana 128D), limiar + margem para 2º colocado, 2 leituras consecutivas, checagem de duplicidade facial e auto-consistência das 3 poses. |
| `repository.py` | Consultas ORM parametrizadas, matrícula automática (`ONB-XXXX`), `upsert_viagem_trajeto` seguro contra corrida (`SAVEPOINT`), cache de presença de tabelas opcionais e trilha `op_logistica_onibus_evento`. |
| `schemas.py` | Contratos Pydantic v2 (`extra="forbid"`) para Portal, Terminal, Cobli e Convites de Gestores. |
| `service.py` | CRUD de veículos (limpando vínculo Cobli ao trocar placa), rotas, terminais, código de pareamento, PIN universal, pessoas (`setor_trabalho`), PIN pessoal único, importação CSV atômica e biometria. |
| `terminal_service.py` | Operação do celular embarcado: pareamento, contexto, motorista facial/PIN, cadastro de passageiro/motorista, abertura/encerramento 1A sem GPS, embarque idempotente, sync offline em lote, fechamento automático (90 min) e `run_maintenance` (incluindo sync Cobli pendente). |
| `management_service.py` | Painel *Agora*, pendências (expiração 24 h), registro manual vinculado/avulso, descarte justificado, descriptografia de evidências JPEG e abertura/encerramento gerencial. |
| `analytics_service.py` | Indicadores gerenciais (limite máximo de 366 dias), drill-down paginado de embarques (`list_indicadores_embarques`), uso por colaborador, métricas técnicas de reconhecimento e exportações CSV auditadas. |
| `cobli_service.py` | Cliente HTTP reutilizável (`httpx.Client` sem redirects/proxy, retry em `429/5xx`), vínculo de placa, parser GeoJSON + Haversine, cache LRU/negativo, single-flight, cooldown 20 s, `BackgroundTasks` e manutenção de snapshots. |
| `convite_gestor_service.py` | Emissão, revogação, regeneração e uso autenticado (`X-Convite-Token`) dos links mágicos de cadastro facial por gestor/setor. |
| `router.py` | Definição dos **63 endpoints REST** sob `/onibus`, injeção de Auth/CSRF/RBAC, `BackgroundTasks` pós-encerramento e `Cache-Control: no-store`. |

### 4.2 Arquivos de suporte fora da pasta `onibus/`

- `backend/app/core/config.py` — variáveis `ONIBUS_*` e `COBLI_*` (com validação `https://` em staging/prod).
- `backend/app/model_registry.py` — registra as 13 tabelas e declara `op_logistica_onibus_config`, `op_logistica_onibus_convite_gestor` e `op_logistica_onibus_viagem_trajeto` em `OPTIONAL_OPERATIONAL_TABLES`.
- `backend/scripts/onibus_manutencao.py` — cron idempotente (5 em 5 min) que executa `terminal_service.run_maintenance(db)`.

---

## 5. Banco de Dados e Migrations (`VilarejoBI`)

### 5.1 Tabelas Operacionais (13 tabelas)

| Tabela | Finalidade |
| :--- | :--- |
| `op_logistica_onibus_veiculo` | Ônibus da frota (nome, placa normalizada, capacidade, `cobli_vehicle_id`, `cobli_device_id`, `ativo`). |
| `op_logistica_onibus_rota` | Rotas opcionais, sentido padrão (`ENTRADA`/`SAIDA`), horário previsto, distância KM e pontos. |
| `op_logistica_onibus_terminal` | Celulares fixos/reserva, hash do código de pareamento, hash SHA-256 do token ativo e telemetria de contato. |
| `op_logistica_onibus_pessoa` | Colaboradores passageiros e motoristas (matrícula ou `ONB-XXXX`, `setor_trabalho`, papéis, hash Argon2 do PIN pessoal, situação biométrica e aceite LGPD). |
| `op_logistica_onibus_template_facial` | Vetores biométricos criptografados (`VARBINARY(2560)`), versão do modelo e qualidade (`ON DELETE CASCADE`). |
| `op_logistica_onibus_evidencia` | Fotos JPEG criptografadas (`MEDIUMBLOB`) com expiração obrigatória (`expira_em > capturada_em`). |
| `op_logistica_onibus_viagem` | Viagens abertas/encerradas (`id_rota` e `sentido` nullable para 1A, `distancia_km` real Cobli ou rota, unicidade de viagem aberta por ônibus e por motorista). |
| `op_logistica_onibus_viagem_trajeto` | Snapshot 1:1 do trajeto real Cobli por viagem (polilinha compacta JSON, paradas JSON, KM real, velocidades média/máx. e flag `finalizado`). |
| `op_logistica_onibus_tentativa` | Log de recusas e pendências de reconhecimento (motivo, distâncias 1ª/2ª candidatas, duração ms, evidência e situação). |
| `op_logistica_onibus_embarque` | Embarques confirmados (facial ou manual, idempotência, evidência e saída automática/manual). |
| `op_logistica_onibus_evento` | Trilha imutável de auditoria do módulo (entidade, ator usuário ou terminal, tipo e detalhes JSON). |
| `op_logistica_onibus_config` | Singleton (`id_config = 1`) com hash Argon2 do PIN universal de cadastro de motoristas. |
| `op_logistica_onibus_convite_gestor` | Links mágicos de cadastro por gestor/setor (hash SHA-256 do token, contador de cadastros, expiração/revogação). |

### 5.2 Cadeia de Migrations do Módulo (`VilarejoBI/alembic/versions/logistica/`)

1. **`e4b7c2d9a510_add_onibus_module_tables.py`** — cria as 10 tabelas base do módulo Controle do Ônibus.
2. **`f5c8a3e1b720_add_onibus_universal_driver_pin_config.py`** — cria `op_logistica_onibus_config` (`id_config = 1`).
3. **`a7e9b4c2d831_expand_onibus_biometria_vector_512d.py`** — expande `vetor` para `VARBINARY(2560)` (GhostFaceNet 512D).
4. **`b9c4e1f2d705_add_onibus_convite_gestor.py`** — cria `op_logistica_onibus_convite_gestor` (links mágicos por gestor/setor).
5. **`c4a9e7b1d302_add_onibus_cobli_trajeto_and_optional_sentido.py`** — adiciona `cobli_vehicle_id`/`cobli_device_id` em `veiculo`, torna `viagem.sentido` nullable (1A) e cria `op_logistica_onibus_viagem_trajeto`.
6. **`e7b2d4f9a108_add_onibus_analytics_indexes.py`** — cria `ix_op_log_onibus_emb_data (embarque_em, origem)` e `ix_op_log_onibus_tent_ocorrida (ocorrida_em)` para acelerar relatórios por período.

---

## 6. Mapa Completo dos 63 Endpoints HTTP (`/api/v1/onibus`)

### 6.1 Cadastros, Cobli e Configuração (Portal RH)

- `GET /veiculos` · `POST /veiculos` · `PATCH /veiculos/{id_veiculo}` · `POST /veiculos/{id_veiculo}/vincular-cobli`
- `GET /rotas` · `POST /rotas` · `PATCH /rotas/{id_rota}`
- `GET /terminais` · `POST /terminais` · `PATCH /terminais/{id_terminal}` · `POST /terminais/{id_terminal}/codigo-pareamento`
- `GET /config/pin-cadastro-motorista` · `PUT /config/pin-cadastro-motorista` · `DELETE /config/pin-cadastro-motorista`

### 6.2 Colaboradores, Motoristas, Biometria e Convites de Gestores

- `GET /pessoas/busca` · `GET /pessoas` · `GET /pessoas/{id_pessoa}` · `POST /pessoas` · `PATCH /pessoas/{id_pessoa}`
- `PUT /pessoas/{id_pessoa}/pin` · `POST /pessoas/importar`
- `PUT /pessoas/{id_pessoa}/biometria` · `DELETE /pessoas/{id_pessoa}/biometria` · `POST /pessoas/{id_pessoa}/biometria/recusa` · `POST /pessoas/{id_pessoa}/biometria/testar`
- `GET /pessoas/uso` · `GET /pessoas/uso/export.csv` · `GET /pessoas/{id_pessoa}/embarques`
- `GET /convites-gestor` · `POST /convites-gestor` · `POST /convites-gestor/{id_convite}/revogar` · `POST /convites-gestor/{id_convite}/regenerar`
- `GET /cadastro-gestor/contexto` · `POST /cadastro-gestor/pessoas` *(autenticados via `X-Convite-Token`)*

### 6.3 Terminal Embarcado (`X-Terminal-Token`, exceto `/terminal/parear`)

- `POST /terminal/parear` · `GET /terminal/contexto`
- `POST /terminal/identificar-motorista` · `POST /terminal/motorista-pin`
- `POST /terminal/cadastro-motorista/autorizar` · `POST /terminal/motoristas` *(cadastro de passageiros é exclusivo do Portal RH e do link de gestores)*
- `POST /terminal/viagens` · `POST /terminal/viagens/atual/encerrar` *(agenda sync Cobli em `BackgroundTasks`)*
- `POST /terminal/embarques` · `GET /terminal/a-bordo` · `POST /terminal/sincronizar`

### 6.4 Gestão, Supervisão, Trajeto Cobli e Relatórios (Portal RH)

- `GET /painel`
- `GET /pendencias` · `POST /pendencias/{id_tentativa}/registrar` · `POST /pendencias/{id_tentativa}/descartar`
- `POST /viagens/{codigo_viagem}/registros-manuais` · `GET /evidencias/{id_evidencia}`
- `GET /viagens` · `GET /viagens/export.csv` · `POST /viagens` · `GET /viagens/{codigo_viagem}` · `POST /viagens/{codigo_viagem}/encerrar`
- `GET /viagens/{codigo_viagem}/trajeto` *(leitura ao vivo/snapshot)* · `POST /viagens/{codigo_viagem}/trajeto/sincronizar` *(sync manual com CSRF + cooldown 20 s)*
- `GET /indicadores` · `GET /indicadores/embarques` *(drill-down nominal)* · `GET /indicadores/export.csv`
- `GET /tentativas` · `GET /metricas/reconhecimento`

---

## 7. Arquivos do Frontend e PWA (`LancamentoLogistica/frontend/src/features/onibus/`)

| Categoria | Arquivos e responsabilidades |
| :--- | :--- |
| **Clientes, motor e hardware** | `types.ts`, `api.ts` (Portal RH + formatadores BRT), `terminalApi.ts` (`X-Terminal-Token`), `gestorCadastroApi.ts` (`X-Convite-Token`), `demoApi.ts`, `faceEngine.ts` (MediaPipe local, Quality Gate, 3 poses, *hands-free*), `terminalHardware.ts` (beeps WebAudio, síntese de voz `pt-BR` offline com controle Voz/Mudo e WakeLock), `terminalStorage.ts` (`localStorage` + fila `IndexedDB`). |
| **Componentes** | `OnibusWorkspaceShell.tsx` (navegação RH + atalho para o App do Motorista), `OnibusTrajetoMap.tsx` (mapa Leaflet Cobli com modos Mapa/Ruas/Satélite, expansão vertical e fallback de tiles), `PessoasABordoPanel.tsx` (tabela consolidada ao vivo com filtro por setor/ônibus e CSV), `OnibusKpiGrid.tsx`, `BiometriaModal.tsx`, `ConvitesGestoresModal.tsx`, `FaceOvalOverlay.tsx`, `EvidenciaViewer.tsx`, `PinInput.tsx`. |
| **Páginas RH** | `OnibusAgoraPage.tsx`, `OnibusPendenciasPage.tsx`, `OnibusViagensPage.tsx`, `OnibusIndicadoresPage.tsx`, `OnibusReconhecimentoPage.tsx`, `OnibusPessoasPage.tsx`, `OnibusCadastrosPage.tsx`. |
| **Páginas dedicadas (fora do AppShell)** | `OnibusTerminalPairPage.tsx` (`/onibus/terminal/parear`), `OnibusTerminalPage.tsx` (`/onibus/terminal`), `OnibusGestorCadastroPage.tsx` (`/onibus/cadastro`). |
| **PWA** | `frontend/onibus-terminal.html`, `frontend/public/onibus-terminal.webmanifest` (`start_url: "/onibus/terminal"`, `display: "standalone"`) e `frontend/public/onibus-sw.js` (Service Worker com escopo `/onibus/` para reabertura 100% offline sem cachear `/api/*`). |

---

## 8. Suíte de Testes do Módulo (`backend/tests/test_onibus_*.py`)

| Arquivo | Cobertura |
| :--- | :--- |
| `test_onibus_models.py` | Constraints físicas do banco, cascata biométrica, `SET NULL` de evidências e unicidade de viagem aberta. |
| `test_onibus_crypto.py` | AES-256-GCM versionado, proteção contra adulteração/AAD, hashing e tokens HMAC. |
| `test_onibus_face_matching.py` | Motor 1:N, limiar/margem, ambiguidade, leituras divergentes, exclusão e recusa LGPD. |
| `test_onibus_ghostfacenet.py` | Inferência real `YuNet` + `GhostFaceNet 512D`, criptografia 512D, auto-consistência e cadastro offline. |
| `test_onibus_cadastros.py` | CRUD de veículos/rotas/terminais/pessoas, matrícula automática, CSV atômico, PINs, CSRF e RBAC. |
| `test_onibus_terminal.py` | Fluxo ponta a ponta do terminal: pareamento, rate limit, viagens, embarques, cadastros e sync offline. |
| `test_onibus_management.py` | Painel *Agora*, pendências (24 h), registro manual vinculado/avulso, descarte e evidências. |
| `test_onibus_analytics.py` | Histórico, ações gerenciais, indicadores, drill-down nominal, métricas técnicas e CSV. |
| `test_onibus_convites_gestor.py` | Emissão, revogação, regeneração, validação de token e autocadastro facial via link de gestor. |
| `test_onibus_cobli_trajeto.py` | Abertura direta 1A, live proxy Cobli, transporte HTTP (retry 429/503, 204, paginação, timeout `/telemetry`, `follow_redirects=False`), cache 25 s/negativo 120 s, `BackgroundTasks`, `POST /trajeto/sincronizar` (CSRF + `429`), janela 3 min, filtro Haversine de outliers (incluindo 1º ponto) e `https://` em staging. |
| `test_onibus_hardening.py` | Regra 5.6 (`NOVO_EMBARQUE`), bucket global de PIN (429) e `pin_ambiguo` (409), sync offline (2 viagens > 90 min, encerramento tardio, clock-skew clamping, isolamento de `IntegrityError`, limite de 10 PINs/lote), abertura 1A pela Gestão, filtros `sem_rota`/`id_pessoa` e `pessoas/busca` apenas passageiros. |

```bash
cd LancamentoLogistica/backend && .venv/bin/python -m unittest discover -s tests -p "test_onibus*.py" -v
```
