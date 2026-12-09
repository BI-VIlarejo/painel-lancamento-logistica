# Guia Técnico do Módulo Controle do Ônibus

Este documento descreve de forma completa a arquitetura, a segurança (incluindo LGPD), o modelo de dados, os endpoints HTTP, a organização dos arquivos (backend, frontend, PWA e testes) e a operação em produção do módulo **Controle do Ônibus** do Portal de Logística.

---

## 1. Visão Geral e Arquitetura

O módulo **Controle do Ônibus** atende duas frentes complementares que compartilham o mesmo backend FastAPI (`/api/v1/onibus`) e o mesmo banco MySQL operacional (`op_logistica_onibus_*`):

1. **Área Web do RH e Supervisão (`/rh/onibus/*`):** gestão em tempo real das viagens (aba *Agora*), tratamento de pendências com foto de evidência (prazo de 24 h), histórico de viagens, indicadores gerenciais, métricas técnicas de reconhecimento, cadastro de colaboradores/motoristas/biometria, cadastro de ônibus/rotas/terminais e gestão do PIN universal de cadastro.
2. **Terminal Embarcado PWA (`/onibus/terminal` e `/onibus/terminal/parear`):** aplicativo web instalável para o celular fixo do ônibus (ou aparelho reserva), projetado para uso em tela cheia sem sessão de usuário humano, com suporte a operação offline (fila `IndexedDB`), áudio/bipe, WakeLock, GPS e reconhecimento facial.

```text
Portal Web (RH / Supervisão)             Terminal PWA (Celular no Ônibus)
  /rh/onibus/*                             /onibus/terminal/*
  Cookie + CSRF + Permissões               X-Terminal-Token (localStorage) + IndexedDB
         │                                           │
         └───────────────────┬───────────────────────┘
                             ▼
               FastAPI Router (/api/v1/onibus)
              backend/app/modules/onibus/router.py
                             │
     ┌───────────────────────┼───────────────────────┬────────────────────────┐
     ▼                       ▼                       ▼                        ▼
 service.py          terminal_service.py    management_service.py    analytics_service.py
 (Cadastros, PIN,    (Pareamento, viagens,  (Painel Agora,           (Indicadores, uso
  CSV, Biometria)     embarques, offline)    pendências, evidência)   e exportação CSV)
     │                       │                       │                        │
     └───────────┬───────────┴───────────┬───────────┘                        │
                 ▼                       ▼                                    ▼
      face_extractor.py          face_matching.py                       repository.py
     (YuNet + GhostFaceNet      (Busca 1:N cosseno/                    (Consultas ORM
      ONNX 512D em RAM)          euclidiana + 2 leituras)               parametrizadas)
                 │                       │                                    │
                 └───────────────────────┴──────────────────┬─────────────────┘
                                                            ▼
                                               crypto.py (AES-256-GCM / HMAC)
                                                            │
                                                            ▼
                                        MySQL RDS (op_logistica_onibus_*)
                                        + Cron scripts/onibus_manutencao.py
```

> **Arquitetura biométrica ativa (`ghostfacenet-512d-v1`):** o navegador executa exclusivamente detecção de landmarks e **Quality Gate** local via **MediaPipe Face Landmarker** (WASM + `.task` empacotados em `/models/mediapipe`, sem CDN externo) com guia de **3 poses estilo Gov.br** (`FRONTAL`, `ESQUERDA`, `DIREITA`), anel de progresso SVG (`FaceOvalOverlay`) e embarque contínuo **hands-free** com trava `Face-Exit Guard`. O servidor recebe apenas os frames JPEG limpos (`imagens_base64`), extrai embeddings **512D** em memória RAM via `YuNet` + `GhostFaceNet` (`face_extractor.py`) e descarta imediatamente os pixels das fotos de cadastro. A fila offline (`IndexedDB`, *Outbox Pattern*) suporta cadastros de motorista/passageiro, abertura/encerramento de viagem e embarques em ordem cronológica.

---

## 2. Segurança, Permissões e Conformidade LGPD

### 2.1 Permissões no Portal Web (`access_control/catalog.py`)

Todas as rotas do portal exigem sessão autenticada por cookie + validação de origem/CSRF em operações de escrita e uma das permissões abaixo (verificadas no backend e espelhadas na interface):

| Permissão | Código | Escopo de uso |
| :--- | :--- | :--- |
| Visualização | `ONIBUS:VER` | Painel *Agora*, histórico de viagens, indicadores, métricas de reconhecimento, consulta de pessoas e busca |
| Registro Manual | `ONIBUS:REGISTRAR_MANUAL` | Fila de pendências, visualização de evidências, confirmação/descarte de pendências e registro manual avulso |
| Exportação | `ONIBUS:EXPORTAR` | Exportações CSV auditadas (viagens, uso por colaborador e indicadores) |
| Administração | `ONIBUS:ADMINISTRAR` | CRUD de veículos, rotas, terminais, código de pareamento, PIN universal, cadastro/edição/importação de pessoas, PIN de motorista, biometria e abertura/fechamento gerencial de viagens |

### 2.2 Autenticação do Terminal Embarcado

- **Isolamento de sessão:** o celular do ônibus **não usa** login de funcionário nem cookie do portal. Ele passa por um pareamento único (código de 8 caracteres sem caracteres ambíguos `0/O/1/I`, válido por 15 minutos) e recebe um token de terminal opaco armazenado em `localStorage`, enviado no cabeçalho `X-Terminal-Token`. O banco guarda apenas o hash **SHA-256** desse token.
- **Tokens HMAC temporários com separação de domínio (`crypto.py`):**
  - `onibus:driver-confirm:v1:` — autoriza o motorista identificado (por rosto ou PIN pessoal) a abrir viagem, encerrar viagem ou cadastrar passageiro durante o TTL configurado (`ONIBUS_DRIVER_TOKEN_TTL_SECONDS`, padrão `300 s`).
  - `onibus:universal-driver-reg:v1:` — autoriza exclusivamente o cadastro de um **novo motorista** após validação do PIN universal configurado pelo RH. Um token de motorista comum não pode ser reutilizado nesse fluxo e vice-versa.
- **Proteção contra força bruta:** pareamento, PIN pessoal de motorista e PIN universal possuem rate limiting em memória por terminal (`_pin_limiter`), retornando HTTP `429` após tentativas excedidas. Todos os PINs (pessoais e universal) são armazenados exclusivamente como hash **Argon2id**.

### 2.3 Privacidade Biométrica e LGPD

- **Criptografia em repouso (`crypto.py`):** vetores faciais (128D = 541 bytes; 512D = 2.077 bytes) e fotos de evidência JPEG são criptografados com **AES-256-GCM versionado** (`[1B versão][12B nonce aleatório][ciphertext + 16B tag]`), usando chave dedicada (`ONIBUS_BIOMETRIA_KEY`) e **isolamento por AAD** (`onibus:template-facial:v1` vs `onibus:evidencia-jpeg:v1`), impedindo substituição cruzada entre artefatos.
- **Zero retenção de fotos de cadastro:** no cadastro biométrico, nenhuma fotografia é persistida no banco ou em disco — apenas os vetores matemáticos criptografados e a versão do termo LGPD aceito (`termo_lgpd_versao`, `termo_lgpd_registrado_em`). Em `face_extractor.py`, as imagens são fechadas em bloco `finally` imediatamente após extração em RAM.
- **Retenção limitada de evidências:** fotos de evidência de embarque/tentativa possuem coluna `expira_em` obrigatória (padrão `15 dias`) e são excluídas fisicamente pela rotina de manutenção, preservando o histórico de embarques via `ON DELETE SET NULL`.
- **Exclusão física e recusa formal:** inativar uma pessoa, excluir sua biometria (`DELETE /pessoas/{id}/biometria`) ou registrar recusa (`POST /pessoas/{id}/biometria/recusa`) apaga fisicamente todos os seus registros em `op_logistica_onibus_template_facial` e registra evento auditado.

---

## 3. Arquivos do Backend (`LancamentoLogistica/backend`)

### 3.1 Módulo `app/modules/onibus/`

| Arquivo | Responsabilidade principal | Principais símbolos / funções |
| :--- | :--- | :--- |
| `__init__.py` | Declaração do pacote Python do módulo Controle do Ônibus. | — |
| `models.py` | Mapeamento ORM SQLAlchemy das 11 tabelas operacionais `op_logistica_onibus_*`, índices, chaves estrangeiras e `CheckConstraint`s de integridade. | `OnibusVeiculo`, `OnibusTerminal`, `OnibusRota`, `OnibusPessoa`, `OnibusTemplateFacial`, `OnibusEvidencia`, `OnibusViagem`, `OnibusTentativa`, `OnibusEmbarque`, `OnibusEvento`, `OnibusConfig` |
| `crypto.py` | Camada criptográfica e de tokens do módulo: AES-256-GCM versionado com AAD, empacotamento binário float32 (128D e 512D), geração/hash SHA-256 de códigos de pareamento e tokens de terminal, e tokens HMAC assinados com separação de domínio. | `encrypt_face_vector`, `decrypt_face_vector`, `encrypt_evidence_jpeg`, `decrypt_evidence_jpeg`, `generate_pairing_code`, `generate_terminal_token`, `create_driver_confirmation_token`, `verify_driver_confirmation_token`, `create_universal_driver_register_token`, `verify_universal_driver_register_token` |
| `face_extractor.py` | Extrator biométrico server-side sobre `onnxruntime` (CPU, somente leitura): valida limites contra *decompression bomb*, executa detecção facial + 5 landmarks (`YuNet`), seleciona o rosto principal ignorando passantes distantes (`< 35%` da área), aplica alinhamento afim de similaridade **Umeyama 112×112** e extrai embedding unitário 512D (`GhostFaceNet`) descartando a imagem da RAM. | `GHOSTFACENET_MODEL_VERSION`, `FaceExtractionError`, `detect_faces_yunet`, `align_face_112`, `extract_embedding_from_aligned_112`, `extract_face_embedding_from_bytes`, `extract_face_embedding_from_base64` |
| `models_onnx/` | Pesos ONNX empacotados na imagem Docker (compatível com container `read_only: true`) e `README.md` com licenças. | `face_detection_yunet_2023mar.onnx` (MIT, 227 KB), `ghostfacenet_fp32.onnx` (Apache 2.0 / MIT, 15,5 MB) |
| `face_matching.py` | Motor de reconhecimento 1:N sem cache em RAM (descriptografa apenas candidatos ativos do papel e versão esperados na requisição): calcula distância de **cosseno** (512D) ou **euclidiana** (128D legado), exige limiar + margem mínima para o 2º colocado, exige concordância entre **2 leituras consecutivas** e valida auto-consistência entre amostras de cadastro. | `match_single_reading`, `match_two_readings`, `cosine_distance`, `euclidean_distance`, `vector_distance`, `validate_enrollment_self_consistency`, `load_active_candidates` |
| `repository.py` | Camada de acesso a dados (SQLAlchemy ORM): consultas parametrizadas, geração sequencial de matrícula automática (`ONB-XXXX`), consultas de viagens abertas/históricas, checagem graciosa da tabela `op_logistica_onibus_config` e registro na trilha de auditoria `op_logistica_onibus_evento`. | `list_*`, `get_*`, `add_*`, `generate_next_auto_matricula`, `list_active_templates_by_role`, `list_active_drivers_with_pin`, `is_onibus_config_table_available`, `get_or_create_onibus_config`, `add_evento` |
| `schemas.py` | Contratos Pydantic v2 (`extra="forbid"`) de entrada e saída para todos os fluxos, normalização de placas/horários/matrículas/PINs de 6–8 dígitos e validação de dimensões vetoriais (`128` ou `512`). | `OnibusVeiculo*`, `OnibusRota*`, `OnibusTerminal*`, `OnibusPessoa*`, `OnibusBiometria*`, `OnibusUniversalCadastroPinStatusResponse`, `OnibusPainelResponse`, `OnibusPendencia*`, `OnibusViagem*`, `OnibusIndicadoresResponse`, `OnibusMetricasReconhecimentoResponse` |
| `service.py` | Regras administrativas do RH: CRUD de veículos, rotas, terminais e pessoas; geração de código de pareamento; definição/remoção do PIN universal; unicidade de PIN pessoal de motoristas; importação em lote via CSV com prévia atômica; e ciclo de vida da biometria (cadastro, teste 1:N, exclusão e recusa LGPD). | `list_veiculos`, `create_veiculo`, `update_veiculo`, `list_rotas`, `create_rota`, `update_rota`, `list_terminais`, `create_terminal`, `update_terminal`, `generate_terminal_pairing_code`, `get_universal_cadastro_pin_status`, `set_universal_cadastro_pin`, `clear_universal_cadastro_pin`, `ensure_unique_driver_pin`, `import_pessoas_csv`, `upsert_biometria`, `delete_biometria`, `refuse_biometria`, `test_biometria` |
| `terminal_service.py` | Regras operacionais do celular embarcado: autenticação do aparelho, pareamento com rate limit, contexto operacional, identificação de motorista (facial e PIN sem matrícula), cadastro de passageiro (via motorista) e de motorista (via PIN universal) com bloqueio de rosto duplicado, abertura/fechamento de viagens, registro de embarques com idempotência e evidência, encerramento automático após 90 min, manutenção programada e sincronização em lote offline. | `authenticate_terminal`, `pair_terminal`, `get_contexto`, `identify_driver_facial`, `identify_driver_pin`, `register_passenger`, `authorize_universal_driver_register`, `register_driver`, `open_trip`, `list_a_bordo`, `close_current_trip`, `register_boarding`, `sync_offline_batch`, `auto_close_expired_trips`, `run_maintenance` |
| `management_service.py` | Regras do painel operacional e da supervisão: estado em tempo real (*Painel Agora*), expiração de pendências após 24 h do encerramento da viagem, listagem de pendências/tentativas, resolução manual vinculada à pendência ou registro manual avulso, descarte justificado, descriptografia controlada de evidências JPEG e abertura/fechamento gerencial de viagens sem terminal. | `sync_operational_state`, `get_painel`, `list_pendencias`, `list_tentativas`, `resolve_pendencia_registrar`, `discard_pendencia`, `create_manual_boarding`, `get_evidencia_image`, `list_viagens`, `get_viagem_detail`, `open_trip_gestao`, `close_trip_gestao` |
| `analytics_service.py` | Agregações gerenciais, acompanhamento de uso por colaborador, métricas técnicas de reconhecimento (taxa de acerto, 1ª/3ª tentativa, tempo médio, recusas por motivo, candidatos a recadastro) e exportações CSV auditadas (UTF-8 com cabeçalho `no-store`). | `list_pessoas_uso`, `list_pessoa_embarques`, `get_indicadores`, `get_metricas_reconhecimento`, `export_viagens_csv`, `export_pessoas_uso_csv`, `export_indicadores_csv` |
| `router.py` | Definição de todos os endpoints REST sob o prefixo `/onibus`, injeção de permissões/CSRF/autenticação de terminal e cabeçalhos `Cache-Control: no-store`. | `router` (`APIRouter(prefix="/onibus")`) |

### 3.2 Arquivos de suporte fora da pasta `onibus/`

- `backend/app/core/config.py` — concentra todas as configurações `onibus_*` (`onibus_biometria_key`, `onibus_versao_modelo_facial`, `onibus_limiar_facial`, `onibus_margem_facial`, `onibus_fechamento_automatico_min`, `onibus_evidencia_retencao_dias`, `onibus_driver_token_ttl_seconds`, `onibus_pairing_ttl_minutes`).
- `backend/app/model_registry.py` — registra as tabelas `op_logistica_onibus_*` para metadados do SQLAlchemy e declara `op_logistica_onibus_config` em `OPTIONAL_OPERATIONAL_TABLES` para degradação graciosa antes da migration.
- `backend/scripts/onibus_manutencao.py` — script CLI idempotente (para cron a cada 5 min) que executa `run_maintenance(db)`: fecha viagens abertas além de 90 min, exclui evidências vencidas (> 15 dias) e marca como `VENCIDA` pendências com mais de 24 h após o encerramento da viagem.

---

## 4. Banco de Dados e Migrations (`VilarejoBI`)

### 4.1 Tabelas Operacionais

| Tabela | Finalidade |
| :--- | :--- |
| `op_logistica_onibus_veiculo` | Cadastro dos ônibus da frota (nome, placa normalizada, capacidade e situação). |
| `op_logistica_onibus_rota` | Rotas, sentido padrão (`ENTRADA`/`SAIDA`), horário previsto, distância em KM e pontos. |
| `op_logistica_onibus_terminal` | Celulares fixos e reservas vinculados a veículos, hash do código de pareamento, hash SHA-256 do token ativo e telemetria de contato/versão do modelo. |
| `op_logistica_onibus_pessoa` | Colaboradores passageiros e motoristas (matrícula única ou automática `ONB-XXXX`, papéis, hash Argon2 do PIN pessoal de motorista, situação biométrica e aceite LGPD). |
| `op_logistica_onibus_template_facial` | Vetores biométricos criptografados (`VARBINARY(2560)`), versão do modelo e escore de qualidade (`ON DELETE CASCADE` ao excluir pessoa). |
| `op_logistica_onibus_evidencia` | Fotos JPEG criptografadas (`MEDIUMBLOB`) de embarques/tentativas com expiração obrigatória (`expira_em > capturada_em`). |
| `op_logistica_onibus_viagem` | Viagens abertas e encerradas (GPS de início/fim, quilometragem snapshot, modo de abertura/encerramento, flag `aberta_offline` e unicidade gerada impedindo duas viagens abertas simultâneas para o mesmo ônibus ou motorista). |
| `op_logistica_onibus_tentativa` | Log técnico de recusas e pendências de reconhecimento (motivo, distâncias 1ª/2ª candidatas, duração em ms, evidência opcional e situação `PENDENTE`/`REGISTRADA`/`DESCARTADA`/`VENCIDA`). |
| `op_logistica_onibus_embarque` | Registros confirmados de embarque (facial ou manual, idempotência por chave, evidência, coordenadas e horário de saída). |
| `op_logistica_onibus_evento` | Trilha imutável de auditoria do módulo (entidade, ator usuário ou terminal, tipo de evento e detalhes JSON). |
| `op_logistica_onibus_config` | Tabela singleton (`id_config = 1`) com o hash Argon2 do PIN universal de cadastro de motoristas e auditoria da última atualização. |

### 4.2 Cadeia de Migrations Alembic (`VilarejoBI/alembic/versions/logistica/`)

1. **`e4b7c2d9a510_add_onibus_module_tables.py`** — cria as 10 tabelas base do módulo Controle do Ônibus e seus índices/constraints.
2. **`f5c8a3e1b720_add_onibus_universal_driver_pin_config.py`** — cria a tabela singleton `op_logistica_onibus_config` (`id_config = 1`).
3. **`a7e9b4c2d831_expand_onibus_biometria_vector_512d.py`** — expande `op_logistica_onibus_template_facial.vetor` de `VARBINARY(640)` para `VARBINARY(2560)` para suportar vetores 512D (GhostFaceNet).

---

## 5. Mapa de Endpoints HTTP (`/api/v1/onibus`)

### 5.1 Cadastros e Configuração (Portal RH)

- `GET /veiculos` · `POST /veiculos` · `PATCH /veiculos/{id_veiculo}`
- `GET /rotas` · `POST /rotas` · `PATCH /rotas/{id_rota}`
- `GET /terminais` · `POST /terminais` · `PATCH /terminais/{id_terminal}` · `POST /terminais/{id_terminal}/codigo-pareamento`
- `GET /config/pin-cadastro-motorista` · `PUT /config/pin-cadastro-motorista` · `DELETE /config/pin-cadastro-motorista`

### 5.2 Colaboradores, Motoristas e Biometria (Portal RH)

- `GET /pessoas/busca` · `GET /pessoas` · `GET /pessoas/{id_pessoa}` · `POST /pessoas` · `PATCH /pessoas/{id_pessoa}`
- `PUT /pessoas/{id_pessoa}/pin` · `POST /pessoas/importar`
- `PUT /pessoas/{id_pessoa}/biometria` · `DELETE /pessoas/{id_pessoa}/biometria` · `POST /pessoas/{id_pessoa}/biometria/recusa` · `POST /pessoas/{id_pessoa}/biometria/testar`
- `GET /pessoas/uso` · `GET /pessoas/uso/export.csv` · `GET /pessoas/{id_pessoa}/embarques`

### 5.3 Terminal Embarcado (`X-Terminal-Token`, exceto `/terminal/parear`)

- `POST /terminal/parear` — troca código de pareamento de 8 dígitos por token permanente do aparelho.
- `GET /terminal/contexto` — devolve dados do veículo, viagem aberta, rotas ativas e parâmetros do terminal.
- `POST /terminal/identificar-motorista` · `POST /terminal/motorista-pin` — autentica motorista por rosto ou PIN pessoal e emite token HMAC temporário.
- `POST /terminal/passageiros` — cadastra novo passageiro com biometria sob token do motorista.
- `POST /terminal/cadastro-motorista/autorizar` · `POST /terminal/motoristas` — valida PIN universal e cadastra novo motorista com biometria e PIN pessoal opcional.
- `POST /terminal/viagens` · `POST /terminal/viagens/atual/encerrar` — abre e encerra viagens com GPS.
- `POST /terminal/embarques` · `GET /terminal/a-bordo` — registra embarque facial e lista passageiros a bordo.
- `POST /terminal/sincronizar` — processa em lote e com idempotência itens enfileirados offline.

### 5.4 Gestão, Supervisão e Relatórios (Portal RH)

- `GET /painel` — visão em tempo real (*Painel Agora*).
- `GET /pendencias` · `POST /pendencias/{id_tentativa}/registrar` · `POST /pendencias/{id_tentativa}/descartar`
- `POST /viagens/{codigo_viagem}/registros-manuais` · `GET /evidencias/{id_evidencia}`
- `GET /viagens` · `GET /viagens/export.csv` · `POST /viagens` · `GET /viagens/{codigo_viagem}` · `POST /viagens/{codigo_viagem}/encerrar`
- `GET /indicadores` · `GET /indicadores/export.csv` · `GET /tentativas` · `GET /metricas/reconhecimento`

---

## 6. Arquivos do Frontend e PWA (`LancamentoLogistica/frontend`)

### 6.1 Rotas e Integração no Aplicativo

Registradas em `frontend/src/app/App.tsx`:
- **Portal RH/Supervisão (dentro de `OnibusWorkspaceShell`):** `/rh/onibus` (*Agora*), `/rh/onibus/pendencias` (*Pendências*), `/rh/onibus/viagens` e `/rh/onibus/viagens/{codigo}` (*Viagens*), `/rh/onibus/indicadores` (*Indicadores*), `/rh/onibus/reconhecimento` (*Reconhecimento e recusas*), `/rh/onibus/pessoas` (*Colaboradores e biometria*), `/rh/onibus/cadastros` (*Ônibus, rotas e terminais*).
- **Terminal Embarcado (fora do `AppShell`):** `/onibus/terminal/parear` e `/onibus/terminal`.
- **PWA dedicado do terminal:** `frontend/onibus-terminal.html` e `frontend/public/onibus-terminal.webmanifest` (`start_url: "/onibus/terminal"`, `display: "standalone"`, `scope: "/onibus/"`).

### 6.2 Camada de Dados, Hardware e Motor Facial (`src/features/onibus/`)

| Arquivo | Responsabilidade |
| :--- | :--- |
| `types.ts` | Contratos TypeScript de todas as entidades, filtros, respostas paginadas, payloads do terminal e métricas do módulo. |
| `api.ts` | Cliente HTTP autenticado do Portal RH (`onibusApi`), alternância transparente para modo demo, parser de CSV (`parsePeopleCsv`) e formatadores de data/hora BRT, KM, motivos, origens e eventos. |
| `terminalApi.ts` | Cliente HTTP dedicado do celular do ônibus (`terminalApi`) usando `X-Terminal-Token` sem cookie de usuário, com erros tipados `TerminalNetworkError` e `TerminalAuthRevokedError`. |
| `demoApi.ts` | Simulação completa em `sessionStorage` (`onibusDemoApi`) para navegação, testes visuais, biometria, PIN universal e viagens no modo demonstração (`VITE_DEMO_MODE=true`). |
| `faceEngine.ts` | Motor facial no navegador sobre **MediaPipe Face Landmarker** local (`/models/mediapipe`): Quality Gate (mapeamento real `object-fit: cover`, distância, iluminação, nitidez Laplaciana e ângulo 3D `yaw`/`pitch`), captura JPEG limpa (`captureFaceJpegBase64`), leitura dupla (`captureTwoConsecutiveFrames`), cadastro guiado em 3 poses estilo Gov.br (`runGuidedEnrollmentLoop`) e monitoramento contínuo *hands-free* com `Face-Exit Guard` (`runHandsFreeBoardingLoop`). |
| `terminalHardware.ts` | Integração com recursos físicos do celular: desbloqueio e síntese de bipes de áudio compatíveis com iOS (`unlockTerminalAudio`, `playTerminalBeep`), manutenção de tela ligada (`TerminalWakeLockController`), leitura de GPS (`requestCurrentGps`) e sugestão da rota mais próxima do horário (`suggestClosestRouteId`). |
| `terminalStorage.ts` | Persistência local do terminal: token do aparelho e cache do contexto em `localStorage` + fila offline transacional em `IndexedDB` (`vilarejo-onibus-offline`). |

### 6.3 Componentes Compartilhados (`src/features/onibus/components/`)

| Arquivo | Responsabilidade |
| :--- | :--- |
| `OnibusWorkspaceShell.tsx` | Navegação unificada do módulo no portal com 5 abas principais (*Agora*, *Pendências*, *Viagens*, *Relatórios* e *Cadastros*) e sub-abas filtradas por permissão. |
| `BiometriaModal.tsx` | Fluxo completo de cadastro guiado em 3 poses (Gov.br), substituição, teste imediato 1:N por `imagens_base64`, exclusão e recusa LGPD da biometria facial na tela de colaboradores do RH. |
| `FaceOvalOverlay.tsx` | Sobreposição biométrica SVG estilo Gov.br (máscara oval responsiva, anel radial de progresso 0→100%, setas direcionais laterais e flash de obturador) compartilhada entre o Portal RH e o Terminal. |
| `EvidenciaViewer.tsx` | Componentes `EvidenciaInlineBox` e `EvidenciaModal` para carregar e exibir sob demanda as fotos JPEG descriptografadas com revogação segura de Object URLs. |

### 6.4 Páginas e Estilos (`src/features/onibus/pages/`)

| Arquivo | Rota / Função |
| :--- | :--- |
| `OnibusAgoraPage.tsx` | `/rh/onibus` — painel operacional ao vivo com ônibus em viagem, KPIs do dia, pendências abertas e status de contato dos terminais. |
| `OnibusPendenciasPage.tsx` | `/rh/onibus/pendencias` — fila da supervisão para conferir foto de evidência, vincular colaborador ao embarque manual ou descartar tentativa com justificativa. |
| `OnibusViagensPage.tsx` | `/rh/onibus/viagens` e `/rh/onibus/viagens/{codigo}` — histórico filtrável, exportação CSV, abertura/encerramento gerencial, registro manual avulso, detalhes de embarques, recusas e trilha de auditoria da viagem. |
| `OnibusIndicadoresPage.tsx` | `/rh/onibus/indicadores` — cobertura biométrica, uso por colaborador, evolução diária, desempenho por rota/horário e exportação CSV. |
| `OnibusReconhecimentoPage.tsx` | `/rh/onibus/reconhecimento` — métricas técnicas de reconhecimento facial, motivos de recusa/manual, candidatos a recadastro e log pesquisável de tentativas com evidência. |
| `OnibusPessoasPage.tsx` | `/rh/onibus/pessoas` — gestão de passageiros e motoristas, definição de PIN pessoal de motorista, importação em lote via CSV e abertura do `BiometriaModal`. |
| `OnibusCadastrosPage.tsx` | `/rh/onibus/cadastros` — gestão de rotas (horários e KM), veículos (ônibus), terminais (pareamento e revogação) e configuração do **PIN universal de cadastro de motoristas**. |
| `OnibusTerminalPairPage.tsx` | `/onibus/terminal/parear` — tela de pareamento inicial do celular do ônibus via código de 8 caracteres. |
| `OnibusTerminalPage.tsx` | `/onibus/terminal` — operação completa do quiosque embarcado: login do motorista (facial/PIN), abertura/fechamento de viagem, embarque contínuo *hands-free* com `Face-Exit Guard` e pausa/retomada de câmera, lista de passageiros a bordo, cadastro guiado (3 poses) de passageiro e motorista (online e fila offline `IndexedDB` sincronizada em lotes). |
| `OnibusPages.module.css` | Estilos compartilhados e responsivos (cards móveis, modais, biometria, tabelas e indicadores) das telas do portal RH. |
| `OnibusTerminal.module.css` | Estilos em tela cheia do terminal PWA (camada de vídeo persistente espelhada, HUD da câmera, moldura oval, botões de toque rápido e banners de resultado). |

---

## 7. Variáveis de Ambiente e Operação

Principais variáveis de ambiente no backend (`backend/app/core/config.py`):

| Variável | Padrão | Descrição |
| :--- | :--- | :--- |
| `ONIBUS_BIOMETRIA_KEY` | *(obrigatória fora de dev)* | Chave AES-256 (64 caracteres hexadecimais) para criptografia dos vetores e evidências. |
| `ONIBUS_VERSAO_MODELO_FACIAL` | `ghostfacenet-512d-v1` | Identificador da versão ativa de templates biométricos aceita pela API. |
| `ONIBUS_LIMIAR_FACIAL` | `0.55` | Distância máxima aceita para reconhecimento (cosseno em 512D; `0.50` euclidiana em 128D). |
| `ONIBUS_MARGEM_FACIAL` | `0.08` | Diferença mínima exigida entre a 1ª e a 2ª pessoa mais próxima para evitar ambiguidade. |
| `ONIBUS_FECHAMENTO_AUTOMATICO_MIN` | `90` | Tempo máximo (em minutos) para encerramento automático de viagens abertas. |
| `ONIBUS_EVIDENCIA_RETENCAO_DIAS` | `15` | Prazo de retenção (em dias) das fotos JPEG de evidência antes da exclusão automática. |
| `ONIBUS_DRIVER_TOKEN_TTL_SECONDS` | `300` | Validade (em segundos) do token HMAC temporário de autorização do motorista/cadastro. |
| `ONIBUS_PAIRING_TTL_MINUTES` | `15` | Validade (em minutos) do código temporário de pareamento de aparelho. |

**Operação recorrente:**
- **Manutenção agendada (cron recomendado a cada 5 min):**
  ```bash
  cd LancamentoLogistica/backend && .venv/bin/python -m scripts.onibus_manutencao
  ```
- **Container de produção (`deploy/ec2/compose.yaml`):** executa com `read_only: true` e `/tmp` de `64m`; os modelos em `backend/app/modules/onibus/models_onnx/` são empacotados na imagem Docker no build para leitura sem escrita em disco.

---

## 8. Suíte de Testes Automatizados (`backend/tests/`)

| Arquivo de teste | Cobertura |
| :--- | :--- |
| `test_onibus_models.py` | Restrições físicas do banco, cascata de exclusão biométrica, `SET NULL` de evidências e unicidade de viagem aberta. |
| `test_onibus_crypto.py` | Configurações obrigatórias, AES-256-GCM versionado, detecção de adulteração/AAD, hashing de pareamento/token e tokens HMAC. |
| `test_onibus_face_matching.py` | Algoritmo 1:N (limiar, margem, ambiguidade, leituras divergentes) e endpoints de biometria, teste 1:N, exclusão e recusa LGPD. |
| `test_onibus_ghostfacenet.py` | Inferência real com `YuNet` + `GhostFaceNet 512D`, criptografia 512D (2.077 bytes), distância de cosseno, auto-consistência de poses, reaproveitamento automático de evidência JPEG e cadeia completa de cadastro + viagem + embarque offline na garagem. |
| `test_onibus_cadastros.py` | CRUD de veículos/rotas/terminais/pessoas, matrícula automática, CSV atômico, PIN Argon2, PIN universal, CSRF e permissões. |
| `test_onibus_terminal.py` | Fluxo ponta a ponta do terminal: pareamento, rate limit, abertura/fechamento de viagem, embarque facial/PIN, cadastro de passageiro e motorista, duplicidade facial e sincronização offline. |
| `test_onibus_management.py` | Painel Agora, fila de pendências, expiração de 24 h, registro manual vinculado/avulso, descarte e descriptografia de evidências. |
| `test_onibus_analytics.py` | Histórico/ações gerenciais de viagens, indicadores de uso, métricas técnicas de reconhecimento e exportações CSV auditadas. |

**Comando de validação:**
```bash
cd LancamentoLogistica/backend && .venv/bin/python -m unittest discover -s tests -p "test_onibus*.py" -v
```

---

## 9. Onde alterar cada coisa

| Quero alterar… | Começo por… |
| :--- | :--- |
| Regra de cálculo biométrico (limiar, margem, cosseno ou consistência) | `backend/app/modules/onibus/face_matching.py` e `backend/app/core/config.py` |
| Detecção, alinhamento 112×112 ou extração ONNX no servidor | `backend/app/modules/onibus/face_extractor.py` |
| Criptografia AES-GCM, HMAC ou tokens do terminal | `backend/app/modules/onibus/crypto.py` |
| Endpoints, payloads ou validações de entrada | `backend/app/modules/onibus/router.py` e `schemas.py` |
| Fluxo do celular no ônibus (login, embarque, cadastro, offline) | `backend/app/modules/onibus/terminal_service.py` e `frontend/src/features/onibus/pages/OnibusTerminalPage.tsx` |
| Captura na câmera do navegador, oval e qualidade de frame | `frontend/src/features/onibus/faceEngine.ts` e `OnibusTerminal.module.css` |
| Cadastros do RH, biometria e PIN universal | `backend/app/modules/onibus/service.py`, `OnibusPessoasPage.tsx`, `BiometriaModal.tsx` e `OnibusCadastrosPage.tsx` |
| Painel Agora, pendências, evidências ou viagens gerenciais | `backend/app/modules/onibus/management_service.py`, `OnibusAgoraPage.tsx`, `OnibusPendenciasPage.tsx` e `OnibusViagensPage.tsx` |
| Indicadores, métricas de reconhecimento ou exportação CSV | `backend/app/modules/onibus/analytics_service.py`, `OnibusIndicadoresPage.tsx` e `OnibusReconhecimentoPage.tsx` |
| Estrutura física das tabelas do banco | `backend/app/modules/onibus/models.py` + nova migration em `VilarejoBI/alembic/versions/logistica/` |
