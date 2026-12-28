# Suíte de Testes do Backend (`LancamentoLogistica/backend/tests`)

Os testes automatizados rodam sobre **SQLite isolado em memória** (com `PRAGMA foreign_keys=ON`), sem acessar bancos de staging ou produção e sem chamadas reais de rede (integrações externas como Cobli são mockadas).

## Comandos de Execução

Na pasta `LancamentoLogistica/backend/`:

```bash
# Suíte completa (21 arquivos · 137 testes)
.venv/bin/python -m unittest discover -s tests -v

# Apenas módulo Controle do Ônibus (10 arquivos)
.venv/bin/python -m unittest discover -s tests -p "test_onibus*.py" -v

# Checagem de sintaxe em todo o backend
.venv/bin/python -m compileall -q app tests scripts
```

---

## Mapa das Suítes de Teste

### Núcleo, Autenticação, Entregas, Feedback e Painéis

| Arquivo | O que valida |
| :--- | :--- |
| `test_auth_service.py` | Ciclo de login, troca/redefinição de senha, sessões persistentes e revogação. |
| `test_local_bootstrap_permissions.py` | Matriz de permissões, perfis padrão e herança global do perfil `DEV`. |
| `test_audit_repository.py` | Consulta paginada da trilha de auditoria sem vazar dados sensíveis livres. |
| `test_delivery_rules.py` | Validações de entregas/coletas, rascunhos, correções versionadas, cancelamentos e OTIF. |
| `test_feedback_service.py` | Elogios/reclamações ligados a entregas confirmadas, idempotência, escopo e importação CSV. |
| `test_transport_analytics.py` | Agregações do Painel de Transportes, permissões, drill-down paginado e número constante `O(1)` de queries. |

### Fretes e Pagamentos

| Arquivo | O que valida |
| :--- | :--- |
| `test_freight_calculator.py` | Regras tarifárias de Agregados, Paulo Cruz (com reajuste +5% a partir de 01/12/2026) e Just In Time. |
| `test_freight_service.py` | Persistência, escopo, idempotência e consolidação financeira de fretes. |
| `test_freight_router.py` | Contratos HTTP, permissões por ação e proteção CSRF de `/freights`. |
| `test_freight_payments.py` | Fechamento financeiro, baixas, número de NF, ajustes manuais e endpoints `/freights/payments/*`. |
| `test_recalcular_paulo_cruz.py` | Idempotência e cálculo exato do script `scripts/recalcular_paulo_cruz_dezembro.py`. |

### Controle do Ônibus, Biometria, Gestores e Cobli

| Arquivo | O que valida |
| :--- | :--- |
| `test_onibus_models.py` | Constraints físicas do schema, cascata biométrica, `SET NULL` de evidências e unicidade de viagem aberta. |
| `test_onibus_crypto.py` | Configurações obrigatórias, AES-256-GCM versionado com AAD, hashing SHA-256 e tokens HMAC. |
| `test_onibus_face_matching.py` | Matching 1:N (limiar/margem, ambiguidade, leituras divergentes), biometria e recusa LGPD. |
| `test_onibus_ghostfacenet.py` | Pipeline real `YuNet` + `GhostFaceNet 512D` (ONNX), criptografia 512D, auto-consistência e cadastro offline. |
| `test_onibus_cadastros.py` | CRUD de veículos/rotas/terminais/pessoas, matrícula automática, CSV atômico, PINs, CSRF e RBAC. |
| `test_onibus_terminal.py` | Fluxo completo do terminal PWA: pareamento, rate limit, viagens, embarques, evidências 15 dias e sync offline. |
| `test_onibus_management.py` | Painel *Agora*, fila de pendências (24 h), registro manual vinculado/avulso, descarte e evidências JPEG. |
| `test_onibus_analytics.py` | Histórico e ações de viagens, indicadores, drill-down nominal, métricas de reconhecimento e CSV. |
| `test_onibus_convites_gestor.py` | Links mágicos por gestor (emissão, revogação, regeneração, bloqueio de duplicidade facial e autocadastro). |
| `test_onibus_cobli_trajeto.py` | Abertura direta 1A sem rota/GPS, live proxy Cobli, cache 25 s/negativo 120 s, `BackgroundTasks`, `POST /trajeto/sincronizar` (CSRF + `429`), janela de 3 min, filtro Haversine de outliers e `https://` em staging. |
