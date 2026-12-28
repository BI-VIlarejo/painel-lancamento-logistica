# Migrations do Backend (`op_logistica_*`)

Os modelos ORM operacionais vivem em `backend/app/modules/*/models.py` e são registrados por `backend/app/model_registry.py`. A cadeia física de migrations pertence ao Alembic `logistica` (armazenada em `VilarejoBI/alembic/versions/logistica/`), que administra o catálogo MySQL compartilhado (`vilarejo_bi_logistica_staging` / produção).

> **Regras críticas:**
> - **Nunca** crie uma segunda cadeia Alembic ou segunda tabela `alembic_version` dentro do Portal.
> - **Nunca** execute Alembic automaticamente no startup da API nem durante o build Docker.
> - Aplique novas migrations **antes** de subir nova imagem da API em staging/produção, usando a credencial dedicada de migration (separada da credencial de runtime) e somente após tirar snapshot RDS.

---

## Cadeia Linear de Revisões (`logistica`)

| # | Revisão | Resumo |
| :-: | :--- | :--- |
| 1 | `7f2c1a9b4d60` | Bootstrap inicial do histórico Alembic `logistica`. |
| 2 | `f4a7c9d2e1b6` | Schema analítico mensal de logística. |
| 3 | `e2b6d4a1c903` | Tabelas operacionais base do Portal (`op_logistica_*`). |
| 4 | `a92f7c31de04` | Tabela persistente de sessões (`op_logistica_sessao`). |
| 5 | `c41d8e6f2b70` | Alinhamento de auditoria e validação de quantidades de entrega. |
| 6 | `d7c9a4f2b610` | OTIF, autoria e `chave_idempotencia` em feedbacks, CHECKs de auditoria. |
| 7 | `f3c8a1d6b907` | Remoção de tabelas de publicação adiadas e simplificação do tipo de feedback (`ELOGIO`/`RECLAMACAO`). |
| 8 | `b817e6c2a904` | Cidade/UF em `op_logistica_localidade` e evento `LOCALIDADE_ATUALIZADA`. |
| 9 | `c9b61a2f4d80` | Eventos de auditoria para atualização de nome e username de contas. |
| 10 | `d2a8f6c1b904` | Tipos de entrega, grupos de motivo e observação por ocorrência. |
| 11 | `e31f9a7c2b64` | Eventos de auditoria para edição de pessoas e motivos no catálogo. |
| 12 | `a640c9e2f7b1` | Suporte a coletas (`tipo_operacao`) e ocorrências individuais de motivo. |
| 13 | `b17d4e82c906` | Armazenamento conjunto de entregas e coletas por item de rota. |
| 14 | `d4e7c9b2a610` | Coluna nullable `codigo_cliente` em cada ocorrência de entrega/coleta. |
| 15 | `f8a2d6c1e407` | Tabelas operacionais de Fretes e eventos de auditoria de Fretes. |
| 16 | `c7e3a91b5d42` | Vínculo de agregado a `op_logistica_pessoa`, contagem de avarias e hodômetro opcional para independentes. |
| 17 | `e8d4b2a6c901` | Meta geral editável do Painel Gerencial e trilha de alterações. |
| 18 | `f9c2a7d81e64` | Classificação de motoristas terceirizados (`AGREGADO` / `TRANSPORTADORA_INDEPENDENTE`). |
| 19 | `a7c4e2f9d613` | Motorista de transportadora independente nos lançamentos de frete. |
| 20 | `d2a9f6c81b30` | Peso total em kg nas entregas diárias. |
| 21 | `f6b1c9a3d7e2` | Campos opcionais para importação histórica de fretes. |
| 22 | `c8d4e9a1b207` | Índices compostos para o Painel Gerencial de Transportes. |
| 23 | `d9e5f1a2c308` | Controle financeiro de pagamentos de fretes, baixas, NF, ajustes e dados fiscais de pessoas. |
| 24 | `e4b7c2d9a510` | 10 tabelas base do módulo Controle do Ônibus (`op_logistica_onibus_*`). |
| 25 | `f5c8a3e1b720` | Tabela singleton `op_logistica_onibus_config` (PIN universal de cadastro de motoristas). |
| 26 | `a7e9b4c2d831` | Expansão de `op_logistica_onibus_template_facial.vetor` para `VARBINARY(2560)` (GhostFaceNet 512D). |
| 27 | `b9c4e1f2d705` | Tabela `op_logistica_onibus_convite_gestor` (links mágicos de cadastro facial por gestor/setor). |
| 28 | `c4a9e7b1d302` | Vínculo Cobli em `op_logistica_onibus_veiculo`, `sentido` opcional em viagem (Decisão 1A) e tabela `op_logistica_onibus_viagem_trajeto` (`head` atual). |

---

## Procedimento Seguro de Aplicação

1. Faça um **snapshot RDS** antes do upgrade e aguarde o estado `Available`.
2. Confirme que `ENVIRONMENT=staging`, `LOGISTICA_DATABASE_NAME=vilarejo_bi_logistica_staging` e `LOGISTICA_MIGRATION_DATABASE_URL` apontam para o catálogo esperado (MySQL ≥ 8.0.16 para suporte a `CHECK`).
3. Confira a revisão atual, aplique o upgrade e valide o `head`:

```bash
cd /home/vilarejo/projetos/ProjetoLogistica/VilarejoBI
backend/.venv/bin/alembic --name logistica current
backend/.venv/bin/alembic --name logistica upgrade head
backend/.venv/bin/alembic --name logistica current
```

Se `current` divergir do esperado, **pare** e reconcilie o histórico antes de qualquer `stamp` ou `upgrade`.
