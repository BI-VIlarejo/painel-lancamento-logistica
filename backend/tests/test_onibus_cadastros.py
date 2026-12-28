"""Testes de cadastros, PIN, LGPD, CSV e segurança HTTP do módulo Controle do Ônibus."""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal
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
from app.core.security import create_csrf_token, verify_password
from app.model_registry import CORE_OPERATIONAL_TABLES  # noqa: F401
from app.modules.access_control.service import AuthorizationContext, EffectiveGrant
from app.modules.auth.models import Usuario
from app.modules.auth.schemas import AuthenticatedUser
from app.modules.auth.service import AuthenticatedSession
from app.modules.catalogs.models import Setor
from app.modules.onibus.crypto import (
    encrypt_face_vector,
    hash_secret_sha256,
    normalize_pairing_code,
)
from app.modules.onibus.models import (
    OnibusConfig,
    OnibusEvento,
    OnibusPessoa,
    OnibusTemplateFacial,
    OnibusTerminal,
)
from app.modules.onibus.router import router as onibus_router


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
    now = datetime(2026, 12, 2, 9, 0, 0)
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
            nome_completo="Analista RH Teste",
            ativo=True,
            criado_em=now,
            atualizado_em=now,
        )
    )
    db.commit()
    return engine, db


def _make_access(permission_code: str, *, scope_type: str = "SETOR", sector_id: int | None = 10):
    resource, action = permission_code.split(":", 1)
    return AuthorizationContext(
        id_usuario=1,
        permission_code=permission_code,
        grants=(
            EffectiveGrant(
                permission_code=permission_code,
                resource_code=resource,
                action=action,
                resource_id_setor=sector_id,
                id_perfil=1,
                codigo_perfil="RH",
                id_escopo=1,
                codigo_escopo="RH" if scope_type == "SETOR" else "GLOBAL",
                tipo_escopo=scope_type,
                id_setor=sector_id if scope_type == "SETOR" else None,
                id_localidade=None,
            ),
        ),
    )


class OnibusCadastrosRouterTests(TestCase):
    def setUp(self):
        self.engine, self.db = _build_db()
        self.settings = Settings(_env_file=None, app_env="test")
        self.allowed = {
            "ONIBUS:VER",
            "ONIBUS:ADMINISTRAR",
            "ONIBUS:REGISTRAR_MANUAL",
            "ONIBUS:EXPORTAR",
        }
        self.scope_type = "SETOR"
        self.sector_id: int | None = 10

        app = FastAPI()
        register_exception_handlers(app)
        app.include_router(onibus_router)
        app.dependency_overrides[get_db] = lambda: self.db
        self.auth = AuthenticatedSession(
            user=AuthenticatedUser(id_usuario=1, username="rh.teste", nome_completo="Analista RH"),
            session_id=1,
        )
        app.dependency_overrides[get_current_auth_context] = lambda: self.auth
        self.app = app
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

        self.client.cookies.set(self.settings.session_cookie_name, "test-session-onibus")
        self.headers = {
            "Origin": "http://localhost:5173",
            "X-CSRF-Token": create_csrf_token(
                "test-session-onibus", self.settings.session_signing_key
            ),
        }

        def authorize(_db, *, id_usuario, permission_code):
            if permission_code not in self.allowed:
                raise PermissionDeniedError()
            return _make_access(
                permission_code,
                scope_type=self.scope_type,
                sector_id=self.sector_id,
            )

        auth_patch = patch(
            "app.api.v1.dependencies.access_control_service.require_permission",
            side_effect=authorize,
        )
        dep_settings_patch = patch(
            "app.api.v1.dependencies.get_settings", return_value=self.settings
        )
        svc_settings_patch = patch(
            "app.modules.onibus.service.get_settings", return_value=self.settings
        )
        auth_patch.start()
        dep_settings_patch.start()
        svc_settings_patch.start()
        self.addCleanup(auth_patch.stop)
        self.addCleanup(dep_settings_patch.stop)
        self.addCleanup(svc_settings_patch.stop)

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def test_vehicles_routes_and_terminals_lifecycle_with_pairing_and_revocation(self):
        # 1) Ônibus
        created_bus = self.client.post(
            "/onibus/veiculos",
            json={"nome": "  Ônibus 01 ", "placa": "abc-1d23", "capacidade": 44},
            headers=self.headers,
        )
        self.assertEqual(created_bus.status_code, 201, created_bus.text)
        self.assertEqual(created_bus.headers["cache-control"], "no-store")
        bus_data = created_bus.json()
        self.assertEqual(bus_data["nome"], "Ônibus 01")
        self.assertEqual(bus_data["placa"], "ABC1D23")

        dup_bus = self.client.post(
            "/onibus/veiculos",
            json={"nome": "ônibus 01"},
            headers=self.headers,
        )
        self.assertEqual(dup_bus.status_code, 409)

        patched_bus = self.client.patch(
            f"/onibus/veiculos/{bus_data['id_veiculo']}",
            json={"capacidade": 46, "placa": None},
            headers=self.headers,
        )
        self.assertEqual(patched_bus.status_code, 200, patched_bus.text)
        self.assertEqual(patched_bus.json()["capacidade"], 46)
        self.assertIsNone(patched_bus.json()["placa"])

        # 2) Rotas
        bad_route = self.client.post(
            "/onibus/rotas",
            json={
                "nome": "Rota Inválida",
                "sentido_padrao": "ENTRADA",
                "horario_previsto": "25:99",
                "distancia_km": "12.5",
            },
            headers=self.headers,
        )
        self.assertEqual(bad_route.status_code, 422)

        r1 = self.client.post(
            "/onibus/rotas",
            json={
                "nome": "Centro → Empresa · 09:00",
                "sentido_padrao": "ENTRADA",
                "pontos": "Centro, Rodoviária, Empresa",
                "horario_previsto": "09:00",
                "distancia_km": "18.5",
            },
            headers=self.headers,
        )
        r2 = self.client.post(
            "/onibus/rotas",
            json={
                "nome": "Centro → Empresa · 08:00",
                "sentido_padrao": "ENTRADA",
                "horario_previsto": "08:00",
                "distancia_km": "18.5",
            },
            headers=self.headers,
        )
        self.assertEqual(r1.status_code, 201, r1.text)
        self.assertEqual(r2.status_code, 201, r2.text)

        routes_list = self.client.get("/onibus/rotas")
        self.assertEqual(routes_list.status_code, 200)
        self.assertEqual([r["horario_previsto"] for r in routes_list.json()], ["08:00", "09:00"])

        # 3) Terminal + código de pareamento + revogação ao desativar
        term_resp = self.client.post(
            "/onibus/terminais",
            json={"apelido": "Celular Ônibus 01", "id_veiculo": bus_data["id_veiculo"]},
            headers=self.headers,
        )
        self.assertEqual(term_resp.status_code, 201, term_resp.text)
        term_id = term_resp.json()["id_terminal"]
        self.assertEqual(term_resp.json()["nome_veiculo"], "Ônibus 01")
        self.assertFalse(term_resp.json()["pareado"])
        self.assertFalse(term_resp.json()["possui_codigo_pareamento"])

        code_resp = self.client.post(
            f"/onibus/terminais/{term_id}/codigo-pareamento",
            headers=self.headers,
        )
        self.assertEqual(code_resp.status_code, 200, code_resp.text)
        raw_code = code_resp.json()["codigo_pareamento"]
        self.assertIn("-", raw_code)
        self.assertIsNone(code_resp.json()["expira_em"])
        self.assertTrue(code_resp.json()["reutilizavel"])

        listed_after_code = self.client.get("/onibus/terminais").json()
        self.assertTrue(listed_after_code[0]["possui_codigo_pareamento"])

        # Banco guarda apenas SHA-256 do código (nunca o código em claro)
        term_row = self.db.get(OnibusTerminal, term_id)
        assert term_row is not None
        self.assertEqual(
            term_row.hash_codigo_pareamento,
            hash_secret_sha256(normalize_pairing_code(raw_code)),
        )
        # Simula terminal já pareado e verifica revogação imediata ao desativar
        term_row.hash_token_terminal = hash_secret_sha256("token-ativo-teste")
        term_row.pareado_em = datetime(2026, 12, 2, 9, 10, 0)
        self.db.commit()

        deact = self.client.patch(
            f"/onibus/terminais/{term_id}",
            json={"ativo": False},
            headers=self.headers,
        )
        self.assertEqual(deact.status_code, 200, deact.text)
        self.assertFalse(deact.json()["ativo"])
        self.assertFalse(deact.json()["pareado"])
        self.db.refresh(term_row)
        self.assertIsNone(term_row.hash_token_terminal)
        self.assertIsNotNone(term_row.token_revogado_em)
        self.assertIsNone(term_row.hash_codigo_pareamento)

        # Não gera código para terminal desativado
        code_blocked = self.client.post(
            f"/onibus/terminais/{term_id}/codigo-pareamento",
            headers=self.headers,
        )
        self.assertEqual(code_blocked.status_code, 409)

    def test_people_pin_argon2_and_lgpd_biometry_wipe_on_inactivation(self):
        # Cria rota habitual
        rota = self.client.post(
            "/onibus/rotas",
            json={"nome": "Rota 08h", "sentido_padrao": "ENTRADA", "distancia_km": "10.0"},
            headers=self.headers,
        ).json()

        # Rejeita pessoa sem nenhum papel
        no_role = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Sem Papel",
                "matricula": "0001",
                "eh_passageiro": False,
                "eh_motorista": False,
            },
            headers=self.headers,
        )
        self.assertEqual(no_role.status_code, 422)

        # Cria motorista e passageiro
        driver_resp = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Carlos Motorista",
                "matricula": "mot-10",
                "setor_trabalho": "Transporte",
                "eh_passageiro": False,
                "eh_motorista": True,
                "id_rota_habitual": rota["id_rota"],
            },
            headers=self.headers,
        )
        self.assertEqual(driver_resp.status_code, 201, driver_resp.text)
        driver = driver_resp.json()
        self.assertEqual(driver["matricula"], "MOT-10")
        self.assertFalse(driver["possui_pin"])
        self.assertEqual(driver["nome_rota_habitual"], "Rota 08h")

        passenger_resp = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Maria Silva",
                "matricula": "col-22",
                "setor_trabalho": "Expedição",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.headers,
        )
        self.assertEqual(passenger_resp.status_code, 201, passenger_resp.text)
        passenger_id = passenger_resp.json()["id_pessoa"]

        # PIN rejeitado para quem não é motorista
        pin_non_driver = self.client.put(
            f"/onibus/pessoas/{passenger_id}/pin",
            json={"pin": "123456"},
            headers=self.headers,
        )
        self.assertEqual(pin_non_driver.status_code, 409)

        # PIN curto (<6 dígitos) ou alfabético rejeitado na validação
        pin_bad = self.client.put(
            f"/onibus/pessoas/{driver['id_pessoa']}/pin",
            json={"pin": "1234"},
            headers=self.headers,
        )
        self.assertEqual(pin_bad.status_code, 422)

        # PIN válido salvo em Argon2 e jamais exposto na resposta
        pin_ok = self.client.put(
            f"/onibus/pessoas/{driver['id_pessoa']}/pin",
            json={"pin": "482910"},
            headers=self.headers,
        )
        self.assertEqual(pin_ok.status_code, 200, pin_ok.text)
        self.assertTrue(pin_ok.json()["possui_pin"])
        self.assertNotIn("hash_pin_motorista", pin_ok.json())

        driver_row = self.db.get(OnibusPessoa, driver["id_pessoa"])
        assert driver_row is not None and driver_row.hash_pin_motorista is not None
        self.assertNotEqual(driver_row.hash_pin_motorista, "482910")
        self.assertTrue(verify_password("482910", driver_row.hash_pin_motorista))

        # Segundo motorista não pode receber o mesmo PIN de motorista ativo (409)
        driver2_resp = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Carlos Segundo Motorista",
                "matricula": "MOT-902",
                "eh_motorista": True,
                "eh_passageiro": False,
            },
            headers=self.headers,
        )
        self.assertEqual(driver2_resp.status_code, 201, driver2_resp.text)
        dup_pin = self.client.put(
            f"/onibus/pessoas/{driver2_resp.json()['id_pessoa']}/pin",
            json={"pin": "482910"},
            headers=self.headers,
        )
        self.assertEqual(dup_pin.status_code, 409)

        # Simula biometria cadastrada para Maria e testa inativação LGPD (Decisão 2A)
        now = datetime(2026, 12, 2, 10, 0, 0)
        passenger_row = self.db.get(OnibusPessoa, passenger_id)
        assert passenger_row is not None
        passenger_row.biometria_situacao = "CADASTRADA"
        passenger_row.termo_lgpd_versao = "v1.0"
        passenger_row.termo_lgpd_registrado_em = now
        self.db.add(
            OnibusTemplateFacial(
                id_pessoa=passenger_id,
                vetor=encrypt_face_vector([0.1] * 128, b"k" * 32),
                versao_modelo="face-api-1.7.13/faceRecognitionNet",
                qualidade=Decimal("0.980"),
                criado_por=1,
                criado_em=now,
            )
        )
        self.db.commit()

        inact = self.client.patch(
            f"/onibus/pessoas/{passenger_id}",
            json={"ativo": False},
            headers=self.headers,
        )
        self.assertEqual(inact.status_code, 200, inact.text)
        self.assertFalse(inact.json()["ativo"])
        self.assertEqual(inact.json()["biometria_situacao"], "PENDENTE")
        self.assertEqual(inact.json()["quantidade_templates"], 0)

        remaining_templates = self.db.scalars(
            select(OnibusTemplateFacial).where(OnibusTemplateFacial.id_pessoa == passenger_id)
        ).all()
        self.assertEqual(len(remaining_templates), 0)

        wipe_events = self.db.scalars(
            select(OnibusEvento).where(
                OnibusEvento.entidade_id == passenger_id,
                OnibusEvento.tipo_evento == "BIOMETRIA_EXCLUIDA",
            )
        ).all()
        self.assertEqual(len(wipe_events), 1)
        self.assertEqual(wipe_events[0].detalhes["templates_removidos"], 1)

    def test_csv_import_preview_atomic_failure_and_confirmation(self):
        # Cria 1 pessoa ativa e 1 inativa antes da importação
        p1 = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Ana Antiga",
                "matricula": "100",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.headers,
        ).json()
        p2 = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Bruno Inativo",
                "matricula": "200",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.headers,
        ).json()
        self.client.patch(
            f"/onibus/pessoas/{p2['id_pessoa']}",
            json={"ativo": False},
            headers=self.headers,
        )
        self.assertIsNotNone(p1["id_pessoa"])

        # Prévia com 1 erro (inativo sem reativar_inativos=True)
        preview = self.client.post(
            "/onibus/pessoas/importar",
            json={
                "confirmar": False,
                "reativar_inativos": False,
                "itens": [
                    {
                        "linha": 2,
                        "nome_completo": "Ana Atualizada",
                        "matricula": "100",
                        "setor_trabalho": "CD",
                        "eh_passageiro": True,
                        "eh_motorista": False,
                    },
                    {
                        "linha": 3,
                        "nome_completo": "Bruno Voltou",
                        "matricula": "200",
                        "eh_passageiro": True,
                        "eh_motorista": False,
                    },
                    {
                        "linha": 4,
                        "nome_completo": "Carla Nova",
                        "matricula": "300",
                        "eh_passageiro": True,
                        "eh_motorista": False,
                    },
                ],
            },
            headers=self.headers,
        )
        self.assertEqual(preview.status_code, 200, preview.text)
        body = preview.json()
        self.assertFalse(body["confirmado"])
        self.assertEqual(body["a_criar"], 1)
        self.assertEqual(body["a_atualizar"], 1)
        self.assertEqual(body["erros"], 1)

        # Confirmar com erro -> 409 e não cria Carla Nova (atomicidade)
        failed_confirm = self.client.post(
            "/onibus/pessoas/importar",
            json={
                "confirmar": True,
                "reativar_inativos": False,
                "itens": [
                    {
                        "linha": 2,
                        "nome_completo": "Bruno Voltou",
                        "matricula": "200",
                        "eh_passageiro": True,
                        "eh_motorista": False,
                    },
                    {
                        "linha": 3,
                        "nome_completo": "Carla Nova",
                        "matricula": "300",
                        "eh_passageiro": True,
                        "eh_motorista": False,
                    },
                ],
            },
            headers=self.headers,
        )
        self.assertEqual(failed_confirm.status_code, 409)
        list_check = self.client.get("/onibus/pessoas", params={"busca": "Carla"})
        self.assertEqual(list_check.json()["total"], 0)

        # Confirmar com reativar_inativos=True -> grava tudo junto
        confirmed = self.client.post(
            "/onibus/pessoas/importar",
            json={
                "confirmar": True,
                "reativar_inativos": True,
                "itens": [
                    {
                        "linha": 2,
                        "nome_completo": "Ana Atualizada",
                        "matricula": "100",
                        "setor_trabalho": "CD",
                        "eh_passageiro": True,
                        "eh_motorista": False,
                    },
                    {
                        "linha": 3,
                        "nome_completo": "Bruno Voltou",
                        "matricula": "200",
                        "eh_passageiro": True,
                        "eh_motorista": False,
                    },
                    {
                        "linha": 4,
                        "nome_completo": "Carla Nova",
                        "matricula": "300",
                        "eh_passageiro": True,
                        "eh_motorista": False,
                    },
                ],
            },
            headers=self.headers,
        )
        self.assertEqual(confirmed.status_code, 200, confirmed.text)
        self.assertTrue(confirmed.json()["confirmado"])
        self.assertEqual(confirmed.json()["a_criar"], 1)
        self.assertEqual(confirmed.json()["a_atualizar"], 1)
        self.assertEqual(confirmed.json()["a_reativar"], 1)

    def test_permissions_csrf_and_supervisao_search_scope(self):
        # Cria pessoa ativa para busca
        self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Marcos Pereira",
                "matricula": "MP-99",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.headers,
        )

        # CSRF inválido em escrita -> 403
        bad_csrf = self.client.post(
            "/onibus/veiculos",
            json={"nome": "Ônibus CSRF"},
            headers=self.headers | {"X-CSRF-Token": "0" * 64},
        )
        self.assertEqual(bad_csrf.status_code, 403)

        # Simula perfil SUPERVISAO (tem apenas ONIBUS:REGISTRAR_MANUAL)
        self.allowed = {"ONIBUS:REGISTRAR_MANUAL"}
        search_ok = self.client.get("/onibus/pessoas/busca", params={"q": "mar"})
        self.assertEqual(search_ok.status_code, 200, search_ok.text)
        self.assertEqual(len(search_ok.json()), 1)
        self.assertEqual(search_ok.json()[0]["matricula"], "MP-99")

        # SUPERVISAO não pode listar nem administrar cadastros
        self.assertEqual(self.client.get("/onibus/veiculos").status_code, 403)
        self.assertEqual(
            self.client.post(
                "/onibus/veiculos", json={"nome": "Bloqueado"}, headers=self.headers
            ).status_code,
            403,
        )

    def test_auto_matricula_generation_when_omitted(self):
        r1 = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Sem Matricula Um",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.headers,
        )
        self.assertEqual(r1.status_code, 201, r1.text)
        self.assertEqual(r1.json()["matricula"], "ONB-0001")

        r2 = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Sem Matricula Dois",
                "matricula": "   ",
                "eh_passageiro": True,
                "eh_motorista": True,
            },
            headers=self.headers,
        )
        self.assertEqual(r2.status_code, 201, r2.text)
        self.assertEqual(r2.json()["matricula"], "ONB-0002")

    def test_universal_driver_cadastro_pin_lifecycle_and_permissions(self):
        # Inicialmente não configurado
        initial = self.client.get("/onibus/config/pin-cadastro-motorista")
        self.assertEqual(initial.status_code, 200, initial.text)
        self.assertTrue(initial.json()["disponivel"])
        self.assertFalse(initial.json()["configurado"])

        # Define PIN universal válido (salvo apenas como Argon2)
        updated = self.client.put(
            "/onibus/config/pin-cadastro-motorista",
            json={"pin": "778899"},
            headers=self.headers,
        )
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertTrue(updated.json()["configurado"])
        self.assertEqual(updated.json()["atualizado_por_nome"], "Analista RH Teste")

        cfg = self.db.get(OnibusConfig, 1)
        assert cfg is not None and cfg.hash_pin_cadastro_motorista is not None
        self.assertNotEqual(cfg.hash_pin_cadastro_motorista, "778899")
        self.assertTrue(verify_password("778899", cfg.hash_pin_cadastro_motorista))

        # Sem ONIBUS:ADMINISTRAR não pode alterar nem desativar
        self.allowed = {"ONIBUS:VER"}
        self.assertEqual(
            self.client.put(
                "/onibus/config/pin-cadastro-motorista",
                json={"pin": "112233"},
                headers=self.headers,
            ).status_code,
            403,
        )
        self.assertEqual(
            self.client.delete(
                "/onibus/config/pin-cadastro-motorista",
                headers=self.headers,
            ).status_code,
            403,
        )

        # Desativar PIN limpa hash e registra auditoria
        self.allowed = {"ONIBUS:VER", "ONIBUS:ADMINISTRAR"}
        cleared = self.client.delete(
            "/onibus/config/pin-cadastro-motorista",
            headers=self.headers,
        )
        self.assertEqual(cleared.status_code, 200, cleared.text)
        self.assertFalse(cleared.json()["configurado"])
        self.db.refresh(cfg)
        self.assertIsNone(cfg.hash_pin_cadastro_motorista)

        evt_types = list(
            self.db.scalars(
                select(OnibusEvento.tipo_evento).where(
                    OnibusEvento.tipo_evento.in_(
                        ["PIN_UNIVERSAL_CADASTRO_DEFINIDO", "PIN_UNIVERSAL_CADASTRO_DESATIVADO"]
                    )
                )
            ).all()
        )
        self.assertEqual(
            set(evt_types),
            {"PIN_UNIVERSAL_CADASTRO_DEFINIDO", "PIN_UNIVERSAL_CADASTRO_DESATIVADO"},
        )
