"""Testes ponta a ponta dos links mágicos por gestor (RH + autocadastro facial)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest import TestCase
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.v1.dependencies import get_current_auth_context
from app.core.config import Settings
from app.core.database import get_db
from app.core.exceptions import PermissionDeniedError, register_exception_handlers
from app.core.orm import Base
from app.core.security import create_csrf_token
from app.model_registry import CORE_OPERATIONAL_TABLES  # noqa: F401
from app.modules.access_control.service import AuthorizationContext, EffectiveGrant
from app.modules.auth.models import Usuario
from app.modules.auth.schemas import AuthenticatedUser
from app.modules.auth.service import AuthenticatedSession
from app.modules.catalogs.models import Setor
from app.modules.onibus import convite_gestor_service
from app.modules.onibus.crypto import hash_secret_sha256
from app.modules.onibus.models import (
    OnibusConviteGestor,
    OnibusEvento,
    OnibusPessoa,
    OnibusTemplateFacial,
)
from app.modules.onibus.router import router as onibus_router

MODEL_VERSION = "ghostfacenet-512d-v1"


def _vec(axis: int, delta: float = 0.0) -> list[float]:
    values = [0.0] * 512
    values[axis] = 1.0
    values[(axis + 1) % 512] = delta
    return values


def _build_db():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )

    @event.listens_for(engine, "connect")
    def _enable_fk(dbapi_connection, _record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine, autoflush=False, autocommit=False)()
    now = datetime(2026, 12, 22, 9, 0, 0)
    db.add(
        Setor(
            id_setor=10,
            codigo="RH",
            nome="Recursos Humanos",
            ativo=True,
            criado_em=now,
            atualizado_em=now,
        )
    )
    db.add(
        Usuario(
            id_usuario=1,
            username="rh.teste",
            nome_completo="Analista RH",
            ativo=True,
            criado_em=now,
            atualizado_em=now,
        )
    )
    db.commit()
    return engine, db


class OnibusConvitesGestorTests(TestCase):
    def setUp(self):
        convite_gestor_service.reset_rate_limiters()
        self.engine, self.db = _build_db()
        self.settings = Settings(
            _env_file=None,
            app_env="test",
            session_secret="s" * 40,
            onibus_biometria_key="b" * 64,
            onibus_versao_modelo_facial=MODEL_VERSION,
            login_rate_limit_attempts=2,
            login_rate_limit_window_seconds=300,
        )
        self.allowed = {
            "ONIBUS:VER",
            "ONIBUS:ADMINISTRAR",
        }

        app = FastAPI()
        register_exception_handlers(app)
        app.include_router(onibus_router)
        app.dependency_overrides[get_db] = lambda: self.db
        self.auth = AuthenticatedSession(
            user=AuthenticatedUser(id_usuario=1, username="rh.teste", nome_completo="Analista RH"),
            session_id=1,
        )
        app.dependency_overrides[get_current_auth_context] = lambda: self.auth
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

        self.client.cookies.set(self.settings.session_cookie_name, "session-gestor")
        self.rh_headers = {
            "Origin": "http://localhost:5173",
            "X-CSRF-Token": create_csrf_token("session-gestor", self.settings.session_signing_key),
        }

        def authorize(_db, *, id_usuario, permission_code):
            if permission_code not in self.allowed:
                raise PermissionDeniedError("Sem permissão neste teste.")
            resource, action = permission_code.split(":", 1)
            return AuthorizationContext(
                id_usuario=id_usuario,
                permission_code=permission_code,
                grants=(
                    EffectiveGrant(
                        permission_code=permission_code,
                        resource_code=resource,
                        action=action,
                        resource_id_setor=10,
                        id_perfil=1,
                        codigo_perfil="RH",
                        id_escopo=1,
                        codigo_escopo="RH",
                        tipo_escopo="SETOR",
                        id_setor=10,
                        id_localidade=None,
                    ),
                ),
            )

        for target in (
            patch(
                "app.api.v1.dependencies.access_control_service.require_permission",
                side_effect=authorize,
            ),
            patch("app.api.v1.dependencies.get_settings", return_value=self.settings),
            patch("app.modules.onibus.service.get_settings", return_value=self.settings),
            patch(
                "app.modules.onibus.convite_gestor_service.get_settings",
                return_value=self.settings,
            ),
        ):
            target.start()
            self.addCleanup(target.stop)

        self.rota_ativa = self.client.post(
            "/onibus/rotas",
            json={
                "nome": "Loja Macaé · 07:30",
                "sentido_padrao": "ENTRADA",
                "horario_previsto": "07:30",
                "distancia_km": "14.2",
            },
            headers=self.rh_headers,
        ).json()
        self.rota_inativa = self.client.post(
            "/onibus/rotas",
            json={
                "nome": "Rota Antiga",
                "sentido_padrao": "SAIDA",
                "distancia_km": "9.0",
            },
            headers=self.rh_headers,
        ).json()
        self.client.patch(
            f"/onibus/rotas/{self.rota_inativa['id_rota']}",
            json={"ativo": False},
            headers=self.rh_headers,
        )

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def test_create_list_enroll_locked_sector_and_block_duplicate_face(self):
        # Cria link para gestor de setor específico e rota padrão sugerida
        created = self.client.post(
            "/onibus/convites-gestor",
            json={
                "nome_gestor": "João Gerente",
                "setor_trabalho": "Loja Macaé",
                "id_rota_padrao": self.rota_ativa["id_rota"],
            },
            headers=self.rh_headers,
        )
        self.assertEqual(created.status_code, 201, created.text)
        body = created.json()
        raw_token = body["token_acesso"]
        self.assertTrue(len(raw_token) >= 20)
        self.assertEqual(body["caminho_relativo"], f"/onibus/cadastro?t={raw_token}")
        convite_meta = body["convite"]
        self.assertEqual(convite_meta["nome_gestor"], "João Gerente")
        self.assertEqual(convite_meta["setor_trabalho"], "Loja Macaé")
        self.assertEqual(convite_meta["criado_por_nome"], "Analista RH")
        self.assertEqual(convite_meta["total_cadastros"], 0)

        # Banco guarda apenas SHA-256 do token; listagem não expõe hash nem token
        row = self.db.get(OnibusConviteGestor, convite_meta["id_convite"])
        assert row is not None
        self.assertEqual(row.hash_token, hash_secret_sha256(raw_token))
        listed = self.client.get("/onibus/convites-gestor").json()
        self.assertEqual(len(listed), 1)
        self.assertNotIn("token_acesso", listed[0])
        self.assertNotIn("hash_token", listed[0])

        # Gestor abre o link: contexto traz setor travado e apenas rotas ativas
        gestor_headers = {"X-Convite-Token": raw_token}
        ctx_resp = self.client.get("/onibus/cadastro-gestor/contexto", headers=gestor_headers)
        self.assertEqual(ctx_resp.status_code, 200, ctx_resp.text)
        ctx = ctx_resp.json()
        self.assertTrue(ctx["setor_travado"])
        self.assertEqual(ctx["setor_trabalho"], "Loja Macaé")
        self.assertEqual([r["id_rota"] for r in ctx["rotas"]], [self.rota_ativa["id_rota"]])

        # Cadastra colaborador via link (tenta mudar setor -> servidor impõe "Loja Macaé")
        enroll = self.client.post(
            "/onibus/cadastro-gestor/pessoas",
            json={
                "nome_completo": "Fernanda Costa",
                "setor_trabalho": "Outro Setor Adulterado",
                "id_rota_habitual": self.rota_ativa["id_rota"],
                "vetores": [_vec(0, 0.00), _vec(0, 0.02), _vec(0, -0.02)],
                "qualidade": ["0.92", "0.94", "0.93"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=gestor_headers,
        )
        self.assertEqual(enroll.status_code, 201, enroll.text)
        enrolled = enroll.json()
        self.assertEqual(enrolled["nome_completo"], "Fernanda Costa")
        self.assertEqual(enrolled["matricula"], "ONB-0001")
        self.assertEqual(enrolled["setor_trabalho"], "Loja Macaé")
        self.assertEqual(enrolled["nome_rota_habitual"], "Loja Macaé · 07:30")
        self.assertEqual(enrolled["quantidade_templates"], 3)

        # Confirma pessoa + 3 templates + contador do convite + trilha de auditoria
        pessoa_row = self.db.get(OnibusPessoa, enrolled["id_pessoa"])
        assert pessoa_row is not None
        self.assertEqual(pessoa_row.criado_por, 1)
        self.assertTrue(pessoa_row.eh_passageiro)
        self.assertFalse(pessoa_row.eh_motorista)
        self.assertEqual(pessoa_row.biometria_situacao, "CADASTRADA")
        templates = self.db.scalars(
            select(OnibusTemplateFacial).where(
                OnibusTemplateFacial.id_pessoa == pessoa_row.id_pessoa
            )
        ).all()
        self.assertEqual(len(templates), 3)

        self.db.refresh(row)
        self.assertEqual(row.total_cadastros, 1)
        self.assertIsNotNone(row.ultimo_uso_em)

        evt = self.db.scalars(
            select(OnibusEvento).where(
                OnibusEvento.entidade_id == pessoa_row.id_pessoa,
                OnibusEvento.tipo_evento == "PESSOA_CADASTRADA_GESTOR",
            )
        ).one()
        self.assertEqual(evt.detalhes["origem"], "LINK_GESTOR")
        self.assertEqual(evt.detalhes["nome_gestor"], "João Gerente")

        # Bloqueio de rosto duplicado (409) não cria pessoa fantasma nem incrementa contador
        dup_face = self.client.post(
            "/onibus/cadastro-gestor/pessoas",
            json={
                "nome_completo": "Pessoa Duplicada",
                "vetores": [_vec(0, 0.01), _vec(0, 0.015), _vec(0, -0.015)],
                "qualidade": ["0.91", "0.92", "0.93"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=gestor_headers,
        )
        self.assertEqual(dup_face.status_code, 409)
        self.assertEqual(dup_face.json()["error"]["code"], "biometria_duplicada")
        self.assertEqual(len(self.db.scalars(select(OnibusPessoa)).all()), 1)
        self.db.refresh(row)
        self.assertEqual(row.total_cadastros, 1)

    def test_open_sector_link_manual_matricula_conflicts_and_atomic_rollback(self):
        created = self.client.post(
            "/onibus/convites-gestor",
            json={"nome_gestor": "Maria Supervisora"},
            headers=self.rh_headers,
        )
        self.assertEqual(created.status_code, 201, created.text)
        gestor_headers = {"X-Convite-Token": created.json()["token_acesso"]}

        ctx = self.client.get("/onibus/cadastro-gestor/contexto", headers=gestor_headers).json()
        self.assertFalse(ctx["setor_travado"])
        self.assertIsNone(ctx["setor_trabalho"])

        # Cadastro válido com matrícula e setor informados manualmente
        r1 = self.client.post(
            "/onibus/cadastro-gestor/pessoas",
            json={
                "nome_completo": "Carlos Eduardo",
                "matricula": "loj-401",
                "setor_trabalho": "Expedição",
                "vetores": [_vec(2, 0.00), _vec(2, 0.02), _vec(2, -0.02)],
                "qualidade": ["0.90", "0.91", "0.92"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=gestor_headers,
        )
        self.assertEqual(r1.status_code, 201, r1.text)
        self.assertEqual(r1.json()["matricula"], "LOJ-401")
        self.assertEqual(r1.json()["setor_trabalho"], "Expedição")

        # Matrícula repetida é bloqueada com 409 sem sobrescrever o registro existente
        dup_mat = self.client.post(
            "/onibus/cadastro-gestor/pessoas",
            json={
                "nome_completo": "Outro Nome",
                "matricula": "LOJ-401",
                "vetores": [_vec(4, 0.00), _vec(4, 0.02), _vec(4, -0.02)],
                "qualidade": ["0.90", "0.91", "0.92"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=gestor_headers,
        )
        self.assertEqual(dup_mat.status_code, 409)

        # Rota inativa também é recusada com 409
        bad_route = self.client.post(
            "/onibus/cadastro-gestor/pessoas",
            json={
                "nome_completo": "Sem Rota Valida",
                "id_rota_habitual": self.rota_inativa["id_rota"],
                "vetores": [_vec(6, 0.00), _vec(6, 0.02), _vec(6, -0.02)],
                "qualidade": ["0.90", "0.91", "0.92"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=gestor_headers,
        )
        self.assertEqual(bad_route.status_code, 409)

        # Erro na extração biométrica (amostras divergentes) não cria pessoa parcial
        divergent = self.client.post(
            "/onibus/cadastro-gestor/pessoas",
            json={
                "nome_completo": "Falha Biometria",
                "vetores": [_vec(8, 0.00), _vec(8, 0.02), _vec(20, 0.00)],
                "qualidade": ["0.90", "0.91", "0.92"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=gestor_headers,
        )
        self.assertEqual(divergent.status_code, 422)
        self.assertEqual(divergent.json()["error"]["code"], "amostras_faciais_divergentes")
        self.assertEqual(len(self.db.scalars(select(OnibusPessoa)).all()), 1)

    def test_revoke_regenerate_expiry_permissions_and_rate_limit(self):
        created = self.client.post(
            "/onibus/convites-gestor",
            json={"nome_gestor": "Pedro Loja Sul", "expira_em_dias": 7},
            headers=self.rh_headers,
        ).json()
        cid = created["convite"]["id_convite"]
        token_1 = created["token_acesso"]

        # Cadastra 1 pessoa antes da revogação
        p1 = self.client.post(
            "/onibus/cadastro-gestor/pessoas",
            json={
                "nome_completo": "Lucas Almeida",
                "vetores": [_vec(10, 0.00), _vec(10, 0.02), _vec(10, -0.02)],
                "qualidade": ["0.91", "0.92", "0.93"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers={"X-Convite-Token": token_1},
        )
        self.assertEqual(p1.status_code, 201, p1.text)

        # Sem ONIBUS:ADMINISTRAR não pode criar, revogar nem regenerar
        self.allowed = {"ONIBUS:VER"}
        self.assertEqual(
            self.client.post(
                "/onibus/convites-gestor",
                json={"nome_gestor": "Bloqueado"},
                headers=self.rh_headers,
            ).status_code,
            403,
        )
        self.assertEqual(
            self.client.post(
                f"/onibus/convites-gestor/{cid}/revogar",
                headers=self.rh_headers,
            ).status_code,
            403,
        )

        # Revogar bloqueia imediatamente token_1 e preserva o cadastro de Lucas
        self.allowed = {"ONIBUS:VER", "ONIBUS:ADMINISTRAR"}
        revoked = self.client.post(
            f"/onibus/convites-gestor/{cid}/revogar",
            headers=self.rh_headers,
        )
        self.assertEqual(revoked.status_code, 200, revoked.text)
        self.assertFalse(revoked.json()["ativo"])
        self.assertIsNotNone(revoked.json()["revogado_em"])

        blocked = self.client.get(
            "/onibus/cadastro-gestor/contexto",
            headers={"X-Convite-Token": token_1},
        )
        self.assertEqual(blocked.status_code, 401)
        self.assertEqual(blocked.json()["error"]["code"], "convite_gestor_invalido")

        # Regenerar emite token_2 mantendo contagem = 1 e deixando token_1 morto
        regen = self.client.post(
            f"/onibus/convites-gestor/{cid}/regenerar",
            headers=self.rh_headers,
        )
        self.assertEqual(regen.status_code, 200, regen.text)
        token_2 = regen.json()["token_acesso"]
        self.assertNotEqual(token_2, token_1)
        self.assertEqual(regen.json()["convite"]["total_cadastros"], 1)
        self.assertTrue(regen.json()["convite"]["ativo"])

        self.assertEqual(
            self.client.get(
                "/onibus/cadastro-gestor/contexto",
                headers={"X-Convite-Token": token_1},
            ).status_code,
            401,
        )
        self.assertEqual(
            self.client.get(
                "/onibus/cadastro-gestor/contexto",
                headers={"X-Convite-Token": token_2},
            ).status_code,
            200,
        )

        # Convite expirado -> 401
        row = self.db.get(OnibusConviteGestor, cid)
        assert row is not None
        row.expira_em = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=1)
        self.db.commit()
        self.assertEqual(
            self.client.get(
                "/onibus/cadastro-gestor/contexto",
                headers={"X-Convite-Token": token_2},
            ).status_code,
            401,
        )

        # Limpa limiter para isolar validação do teto 429 (login_rate_limit_attempts * 3 = 6)
        convite_gestor_service.reset_rate_limiters()
        for _ in range(6):
            r_bad = self.client.get(
                "/onibus/cadastro-gestor/contexto",
                headers={"X-Convite-Token": "token-invalido-com-mais-de-vinte-chars"},
            )
            self.assertEqual(r_bad.status_code, 401)
        r_limited = self.client.get(
            "/onibus/cadastro-gestor/contexto",
            headers={"X-Convite-Token": "token-invalido-com-mais-de-vinte-chars"},
        )
        self.assertEqual(r_limited.status_code, 429)
        self.assertEqual(r_limited.json()["error"]["code"], "too_many_requests")

    def test_auto_matricula_retries_on_collision_and_portal_rh_blocks_duplicate_face(self):
        created = self.client.post(
            "/onibus/convites-gestor",
            json={"nome_gestor": "Gestor Concorrência", "setor_trabalho": "CD"},
            headers=self.rh_headers,
        ).json()
        gestor_headers = {"X-Convite-Token": created["token_acesso"]}

        # Primeiro colaborador ocupa ONB-0001
        first = self.client.post(
            "/onibus/cadastro-gestor/pessoas",
            json={
                "nome_completo": "Primeiro Cadastro",
                "vetores": [_vec(12, 0.00), _vec(12, 0.02), _vec(12, -0.02)],
                "qualidade": ["0.92", "0.93", "0.94"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=gestor_headers,
        )
        self.assertEqual(first.status_code, 201, first.text)
        self.assertEqual(first.json()["matricula"], "ONB-0001")

        # Simula colisão de corrida: 1ª tentativa devolve ONB-0001 (ocupada) e 2ª devolve ONB-0002
        with patch(
            "app.modules.onibus.repository.generate_next_auto_matricula",
            side_effect=["ONB-0001", "ONB-0002"],
        ) as mock_gen:
            second = self.client.post(
                "/onibus/cadastro-gestor/pessoas",
                json={
                    "nome_completo": "Segundo Cadastro",
                    "vetores": [_vec(14, 0.00), _vec(14, 0.02), _vec(14, -0.02)],
                    "qualidade": ["0.92", "0.93", "0.94"],
                    "versao_modelo": MODEL_VERSION,
                    "termo_lgpd_versao": "v1.0",
                },
                headers=gestor_headers,
            )
        self.assertEqual(second.status_code, 201, second.text)
        self.assertEqual(second.json()["matricula"], "ONB-0002")
        self.assertEqual(mock_gen.call_count, 2)

        # No Portal RH: recadastrar a própria pessoa funciona (200),
        # mas usar o rosto dela em outra bloqueia (409)
        first_id = first.json()["id_pessoa"]
        self_update = self.client.put(
            f"/onibus/pessoas/{first_id}/biometria",
            json={
                "vetores": [_vec(12, 0.01), _vec(12, 0.02), _vec(12, -0.01)],
                "qualidade": ["0.95", "0.95", "0.95"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.rh_headers,
        )
        self.assertEqual(self_update.status_code, 200, self_update.text)

        other_person = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Terceira Pessoa RH",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.rh_headers,
        ).json()
        rh_dup = self.client.put(
            f"/onibus/pessoas/{other_person['id_pessoa']}/biometria",
            json={
                "vetores": [_vec(12, 0.00), _vec(12, 0.015), _vec(12, -0.015)],
                "qualidade": ["0.94", "0.94", "0.94"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.rh_headers,
        )
        self.assertEqual(rh_dup.status_code, 409)
        self.assertEqual(rh_dup.json()["error"]["code"], "biometria_duplicada")

    def test_convite_gestor_hides_third_party_name_on_matricula_409_and_rate_limits_conflicts(self):
        created = self.client.post(
            "/onibus/convites-gestor",
            json={"nome_gestor": "Gestor LGPD", "setor_trabalho": "Expedição"},
            headers=self.rh_headers,
        ).json()
        gestor_headers = {"X-Convite-Token": created["token_acesso"]}

        # Pré-cadastra pessoa com matrícula e rosto conhecidos
        seeded = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Segredo Privado RH",
                "matricula": "MAT-900",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.rh_headers,
        )
        self.assertEqual(seeded.status_code, 201, seeded.text)
        seeded_id = seeded.json()["id_pessoa"]
        bio = self.client.put(
            f"/onibus/pessoas/{seeded_id}/biometria",
            json={
                "vetores": [_vec(20, 0.00), _vec(20, 0.02), _vec(20, -0.02)],
                "qualidade": ["0.95", "0.95", "0.95"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.rh_headers,
        )
        self.assertEqual(bio.status_code, 200, bio.text)

        # Decisão 2 = Opção 2: colisão de matrícula NÃO revela nome de terceiro
        mat_dup = self.client.post(
            "/onibus/cadastro-gestor/pessoas",
            json={
                "nome_completo": "Outro Colaborador",
                "matricula": "MAT-900",
                "vetores": [_vec(25, 0.00), _vec(25, 0.02), _vec(25, -0.02)],
                "qualidade": ["0.92", "0.92", "0.92"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=gestor_headers,
        )
        self.assertEqual(mat_dup.status_code, 409)
        self.assertNotIn("Segredo Privado RH", mat_dup.json()["error"]["message"])

        # Decisão 2 = Opção 2: rosto duplicado mantém o nome para orientação operacional
        face_dup = self.client.post(
            "/onibus/cadastro-gestor/pessoas",
            json={
                "nome_completo": "Tentativa Duplicada",
                "vetores": [_vec(20, 0.01), _vec(20, 0.02), _vec(20, -0.01)],
                "qualidade": ["0.94", "0.94", "0.94"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=gestor_headers,
        )
        self.assertEqual(face_dup.status_code, 409)
        self.assertEqual(face_dup.json()["error"]["code"], "biometria_duplicada")
        self.assertIn("Segredo Privado RH", face_dup.json()["error"]["message"])

        # Rate limit de conflitos por convite (login_rate_limit_attempts * 3 = 6 permitidos)
        # Já consumimos 2 conflitos acima; mais 4 chegam a 6 e o próximo estoura 429
        for _ in range(4):
            r = self.client.post(
                "/onibus/cadastro-gestor/pessoas",
                json={
                    "nome_completo": "Sonda Matricula",
                    "matricula": "MAT-900",
                    "vetores": [_vec(26, 0.00), _vec(26, 0.02), _vec(26, -0.02)],
                    "qualidade": ["0.92", "0.92", "0.92"],
                    "versao_modelo": MODEL_VERSION,
                    "termo_lgpd_versao": "v1.0",
                },
                headers=gestor_headers,
            )
            self.assertEqual(r.status_code, 409)

        blocked = self.client.post(
            "/onibus/cadastro-gestor/pessoas",
            json={
                "nome_completo": "Sonda Bloqueada",
                "matricula": "MAT-900",
                "vetores": [_vec(27, 0.00), _vec(27, 0.02), _vec(27, -0.02)],
                "qualidade": ["0.92", "0.92", "0.92"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=gestor_headers,
        )
        self.assertEqual(blocked.status_code, 429)
        self.assertEqual(blocked.json()["error"]["code"], "too_many_requests")
