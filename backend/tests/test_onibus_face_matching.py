"""Testes do motor 1:N de reconhecimento facial e dos endpoints de biometria/LGPD."""

from __future__ import annotations

from datetime import datetime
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
from app.core.exceptions import register_exception_handlers
from app.core.orm import Base
from app.core.security import create_csrf_token
from app.model_registry import CORE_OPERATIONAL_TABLES  # noqa: F401
from app.modules.access_control.service import AuthorizationContext, EffectiveGrant
from app.modules.auth.models import Usuario
from app.modules.auth.schemas import AuthenticatedUser
from app.modules.auth.service import AuthenticatedSession
from app.modules.catalogs.models import Setor
from app.modules.onibus.crypto import decrypt_face_vector
from app.modules.onibus.face_matching import (
    FaceCandidate,
    load_active_candidates,
    match_two_readings,
)
from app.modules.onibus.models import OnibusEvento, OnibusTemplateFacial
from app.modules.onibus.router import router as onibus_router

MODEL_VERSION = "face-api-1.7.13/faceRecognitionNet"


def _vec(first: float, second: float = 0.0) -> list[float]:
    values = [0.0] * 128
    values[0] = first
    values[1] = second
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
    now = datetime(2026, 12, 3, 8, 30, 0)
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


class FaceMatchingAlgorithmTests(TestCase):
    def setUp(self):
        self.alice = FaceCandidate(
            id_pessoa=1,
            nome_completo="Alice Souza",
            matricula="COL-01",
            vetores=(tuple(_vec(0.0)), tuple(_vec(0.04))),
        )
        self.bruno = FaceCandidate(
            id_pessoa=2,
            nome_completo="Bruno Lima",
            matricula="COL-02",
            vetores=(tuple(_vec(0.45)),),
        )
        self.candidates = [self.alice, self.bruno]

    def test_recognizes_within_threshold_and_margin(self):
        result = match_two_readings(
            [_vec(0.02), _vec(0.05)],
            self.candidates,
            threshold=0.50,
            margin=0.06,
        )
        self.assertEqual(result.status, "RECONHECIDO")
        assert result.pessoa is not None
        self.assertEqual(result.pessoa.id_pessoa, 1)
        assert result.distancia_melhor is not None and result.distancia_segunda is not None
        self.assertLessEqual(result.distancia_melhor, 0.50)
        self.assertGreaterEqual(result.distancia_segunda - result.distancia_melhor, 0.06)

    def test_rejects_outside_threshold(self):
        result = match_two_readings(
            [_vec(2.0), _vec(2.05)],
            self.candidates,
            threshold=0.50,
            margin=0.06,
        )
        self.assertEqual(result.status, "NAO_RECONHECIDO")
        self.assertIsNone(result.pessoa)
        assert result.distancia_melhor is not None
        self.assertGreater(result.distancia_melhor, 0.50)

    def test_marks_ambiguous_when_margin_is_not_met(self):
        # Probe em x=0.23 fica a 0.19 de Alice (0.04) e 0.22 de Bruno (0.45) -> diff 0.03 < 0.06
        result = match_two_readings(
            [_vec(0.23), _vec(0.23)],
            self.candidates,
            threshold=0.50,
            margin=0.06,
        )
        self.assertEqual(result.status, "AMBIGUO")
        self.assertIsNone(result.pessoa)
        assert result.candidata_1 is not None and result.candidata_2 is not None
        self.assertEqual({result.candidata_1.id_pessoa, result.candidata_2.id_pessoa}, {1, 2})

    def test_marks_divergent_when_two_readings_disagree(self):
        result = match_two_readings(
            [_vec(0.01), _vec(0.46)],
            self.candidates,
            threshold=0.50,
            margin=0.06,
        )
        self.assertEqual(result.status, "LEITURAS_DIVERGENTES")
        self.assertIsNone(result.pessoa)
        assert result.candidata_1 is not None and result.candidata_2 is not None
        self.assertEqual(result.candidata_1.id_pessoa, 1)
        self.assertEqual(result.candidata_2.id_pessoa, 2)


class OnibusBiometryRouterTests(TestCase):
    def setUp(self):
        self.engine, self.db = _build_db()
        self.settings = Settings(
            _env_file=None,
            app_env="test",
            onibus_biometria_key="a" * 64,
            onibus_versao_modelo_facial=MODEL_VERSION,
        )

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

        self.client.cookies.set(self.settings.session_cookie_name, "session-bio")
        self.headers = {
            "Origin": "http://localhost:5173",
            "X-CSRF-Token": create_csrf_token("session-bio", self.settings.session_signing_key),
        }

        def authorize(_db, *, id_usuario, permission_code):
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

        p1 = patch(
            "app.api.v1.dependencies.access_control_service.require_permission",
            side_effect=authorize,
        )
        p2 = patch("app.api.v1.dependencies.get_settings", return_value=self.settings)
        p3 = patch("app.modules.onibus.service.get_settings", return_value=self.settings)
        p1.start()
        p2.start()
        p3.start()
        self.addCleanup(p1.stop)
        self.addCleanup(p2.stop)
        self.addCleanup(p3.stop)

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _create_person(
        self,
        nome: str,
        matricula: str,
        *,
        passageiro: bool = True,
        motorista: bool = False,
    ) -> int:
        resp = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": nome,
                "matricula": matricula,
                "eh_passageiro": passageiro,
                "eh_motorista": motorista,
            },
            headers=self.headers,
        )
        self.assertEqual(resp.status_code, 201, resp.text)
        return resp.json()["id_pessoa"]

    def test_biometry_encryption_test_role_isolation_model_mismatch_delete_and_refusal(self):
        pass_id = self._create_person("Maria Passageira", "P-100", passageiro=True, motorista=False)
        driver_id = self._create_person(
            "Carlos Motorista", "M-200", passageiro=False, motorista=True
        )

        # Versão de modelo diferente deve ser recusada (422)
        bad_model = self.client.put(
            f"/onibus/pessoas/{pass_id}/biometria",
            json={
                "vetores": [_vec(0.1), _vec(0.11), _vec(0.12)],
                "versao_modelo": "face-api-antigo/v0",
                "qualidade": ["0.95", "0.96", "0.94"],
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.headers,
        )
        self.assertEqual(bad_model.status_code, 422)
        self.assertEqual(bad_model.json()["error"]["code"], "modelo_facial_incompativel")

        # Sem termo_lgpd_versao -> 422
        no_term = self.client.put(
            f"/onibus/pessoas/{pass_id}/biometria",
            json={
                "vetores": [_vec(0.1), _vec(0.11), _vec(0.12)],
                "versao_modelo": MODEL_VERSION,
                "qualidade": ["0.95", "0.96", "0.94"],
            },
            headers=self.headers,
        )
        self.assertEqual(no_term.status_code, 422)

        # Cadastro válido (3 vetores criptografados, jamais devolvidos)
        enrolled = self.client.put(
            f"/onibus/pessoas/{pass_id}/biometria",
            json={
                "vetores": [_vec(0.10), _vec(0.11), _vec(0.12)],
                "versao_modelo": MODEL_VERSION,
                "qualidade": ["0.950", "0.960", "0.940"],
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.headers,
        )
        self.assertEqual(enrolled.status_code, 200, enrolled.text)
        body = enrolled.json()
        self.assertEqual(body["biometria_situacao"], "CADASTRADA")
        self.assertEqual(body["quantidade_templates"], 3)
        self.assertEqual(body["termo_lgpd_versao"], "v1.0")
        self.assertNotIn("vetores", body)

        # Verifica criptografia AES-256-GCM (541 bytes por vetor)
        stored = self.db.scalars(
            select(OnibusTemplateFacial).where(OnibusTemplateFacial.id_pessoa == pass_id)
        ).all()
        self.assertEqual(len(stored), 3)
        self.assertTrue(all(len(row.vetor) == 541 for row in stored))
        restored = decrypt_face_vector(stored[0].vetor, self.settings.onibus_biometria_key_bytes)
        self.assertAlmostEqual(restored[0], 0.10, places=5)

        # Cadastra motorista com vetor distante e confirma isolamento por papel
        enrolled_driver = self.client.put(
            f"/onibus/pessoas/{driver_id}/biometria",
            json={
                "vetores": [_vec(3.0), _vec(3.01), _vec(3.02)],
                "versao_modelo": MODEL_VERSION,
                "qualidade": ["0.970", "0.965", "0.955"],
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.headers,
        )
        self.assertEqual(enrolled_driver.status_code, 200, enrolled_driver.text)

        passenger_candidates = load_active_candidates(
            self.db,
            role="PASSAGEIRO",
            expected_model_version=MODEL_VERSION,
            biometry_key=self.settings.onibus_biometria_key_bytes,
        )
        driver_candidates = load_active_candidates(
            self.db,
            role="MOTORISTA",
            expected_model_version=MODEL_VERSION,
            biometry_key=self.settings.onibus_biometria_key_bytes,
        )
        self.assertEqual([c.id_pessoa for c in passenger_candidates], [pass_id])
        self.assertEqual([c.id_pessoa for c in driver_candidates], [driver_id])

        # Teste imediato reconhece Maria corretamente
        test_ok = self.client.post(
            f"/onibus/pessoas/{pass_id}/biometria/testar",
            json={"leituras": [_vec(0.105), _vec(0.115)], "versao_modelo": MODEL_VERSION},
            headers=self.headers,
        )
        self.assertEqual(test_ok.status_code, 200, test_ok.text)
        self.assertTrue(test_ok.json()["corresponde_a_pessoa"])
        self.assertEqual(test_ok.json()["status"], "RECONHECIDO")

        # Pessoa inativa sai imediatamente da consulta 1:N (Decisão 2B + 2A)
        inact = self.client.patch(
            f"/onibus/pessoas/{driver_id}",
            json={"ativo": False},
            headers=self.headers,
        )
        self.assertEqual(inact.status_code, 200)
        self.assertEqual(
            load_active_candidates(
                self.db,
                role="MOTORISTA",
                expected_model_version=MODEL_VERSION,
                biometry_key=self.settings.onibus_biometria_key_bytes,
            ),
            [],
        )

        # Recusa formal remove vetores e grava termo + evento BIOMETRIA_RECUSADA
        refuse = self.client.post(
            f"/onibus/pessoas/{pass_id}/biometria/recusa",
            json={"termo_lgpd_versao": "v1.0"},
            headers=self.headers,
        )
        self.assertEqual(refuse.status_code, 200, refuse.text)
        self.assertEqual(refuse.json()["biometria_situacao"], "RECUSADA")
        self.assertEqual(refuse.json()["quantidade_templates"], 0)
        self.assertEqual(
            self.db.scalars(
                select(OnibusTemplateFacial).where(OnibusTemplateFacial.id_pessoa == pass_id)
            ).all(),
            [],
        )

        # Recadastra e depois testa DELETE /biometria
        self.client.put(
            f"/onibus/pessoas/{pass_id}/biometria",
            json={
                "vetores": [_vec(0.1), _vec(0.11), _vec(0.12)],
                "versao_modelo": MODEL_VERSION,
                "qualidade": ["0.95", "0.95", "0.95"],
                "termo_lgpd_versao": "v1.1",
            },
            headers=self.headers,
        )
        deleted = self.client.delete(
            f"/onibus/pessoas/{pass_id}/biometria",
            headers=self.headers,
        )
        self.assertEqual(deleted.status_code, 200, deleted.text)
        self.assertEqual(deleted.json()["biometria_situacao"], "PENDENTE")
        self.assertEqual(deleted.json()["quantidade_templates"], 0)

        events = self.db.scalars(
            select(OnibusEvento).where(OnibusEvento.entidade_id == pass_id)
        ).all()
        event_types = {evt.tipo_evento for evt in events}
        self.assertTrue(
            {"BIOMETRIA_CADASTRADA", "BIOMETRIA_RECUSADA", "BIOMETRIA_EXCLUIDA"}.issubset(
                event_types
            )
        )
