"""Testes ponta a ponta do terminal do ônibus, viagens, evidências 15 dias e sync offline."""

from __future__ import annotations

import base64
from datetime import UTC, datetime, timedelta
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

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
from app.modules.onibus import terminal_service
from app.modules.onibus.crypto import (
    create_driver_confirmation_token,
    create_universal_driver_register_token,
    decrypt_evidence_jpeg,
)
from app.modules.onibus.models import (
    OnibusEmbarque,
    OnibusEvento,
    OnibusEvidencia,
    OnibusTentativa,
    OnibusTerminal,
    OnibusViagem,
)
from app.modules.onibus.router import router as onibus_router

MODEL_VERSION = "face-api-1.7.13/faceRecognitionNet"
SAMPLE_JPEG_BYTES = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"
SAMPLE_JPEG_B64 = base64.b64encode(SAMPLE_JPEG_BYTES).decode("ascii")


def _vec(first: float) -> list[float]:
    values = [0.0] * 128
    values[0] = first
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
    now = datetime(2026, 12, 3, 8, 0, 0)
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


class OnibusTerminalFlowTests(TestCase):
    def setUp(self):
        terminal_service.reset_rate_limiters()
        self.engine, self.db = _build_db()
        self.settings = Settings(
            _env_file=None,
            app_env="test",
            session_secret="s" * 40,
            onibus_biometria_key="b" * 64,
            onibus_versao_modelo_facial=MODEL_VERSION,
            login_rate_limit_attempts=3,
            login_rate_limit_window_seconds=300,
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

        self.client.cookies.set(self.settings.session_cookie_name, "session-term")
        self.rh_headers = {
            "Origin": "http://localhost:5173",
            "X-CSRF-Token": create_csrf_token("session-term", self.settings.session_signing_key),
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

        patches = [
            patch("app.api.v1.dependencies.access_control_service.require_permission", side_effect=authorize),
            patch("app.api.v1.dependencies.get_settings", return_value=self.settings),
            patch("app.modules.onibus.service.get_settings", return_value=self.settings),
            patch("app.modules.onibus.terminal_service.get_settings", return_value=self.settings),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

        # Semeia 1 ônibus, 1 rota, 1 terminal, 1 motorista (facial + PIN) e 2 passageiros (facial)
        self.bus = self.client.post(
            "/onibus/veiculos",
            json={"nome": "Ônibus 01", "placa": "ABC1D23", "capacidade": 44},
            headers=self.rh_headers,
        ).json()
        self.rota = self.client.post(
            "/onibus/rotas",
            json={
                "nome": "Centro → Empresa · 08:00",
                "sentido_padrao": "ENTRADA",
                "horario_previsto": "08:00",
                "distancia_km": "18.5",
            },
            headers=self.rh_headers,
        ).json()
        self.terminal = self.client.post(
            "/onibus/terminais",
            json={"apelido": "Celular Ônibus 01", "id_veiculo": self.bus["id_veiculo"]},
            headers=self.rh_headers,
        ).json()
        self.driver = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Carlos Motorista",
                "matricula": "MOT-01",
                "eh_passageiro": False,
                "eh_motorista": True,
            },
            headers=self.rh_headers,
        ).json()
        self.client.put(
            f"/onibus/pessoas/{self.driver['id_pessoa']}/pin",
            json={"pin": "482910"},
            headers=self.rh_headers,
        )
        self.client.put(
            f"/onibus/pessoas/{self.driver['id_pessoa']}/biometria",
            json={
                "vetores": [_vec(5.0), _vec(5.01), _vec(5.02)],
                "versao_modelo": MODEL_VERSION,
                "qualidade": ["0.96", "0.95", "0.97"],
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.rh_headers,
        )
        self.p1 = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Ana Passageira",
                "matricula": "COL-01",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.rh_headers,
        ).json()
        self.client.put(
            f"/onibus/pessoas/{self.p1['id_pessoa']}/biometria",
            json={
                "vetores": [_vec(0.10), _vec(0.11), _vec(0.12)],
                "versao_modelo": MODEL_VERSION,
                "qualidade": ["0.95", "0.96", "0.97"],
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.rh_headers,
        )
        self.p2 = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Bruno Passageiro",
                "matricula": "COL-02",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.rh_headers,
        ).json()
        self.client.put(
            f"/onibus/pessoas/{self.p2['id_pessoa']}/biometria",
            json={
                "vetores": [_vec(0.50), _vec(0.51), _vec(0.52)],
                "versao_modelo": MODEL_VERSION,
                "qualidade": ["0.95", "0.96", "0.97"],
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.rh_headers,
        )

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _pair(self, terminal_id: int | None = None) -> dict[str, str]:
        tid = terminal_id or self.terminal["id_terminal"]
        code = self.client.post(
            f"/onibus/terminais/{tid}/codigo-pareamento",
            headers=self.rh_headers,
        ).json()["codigo_pareamento"]
        paired = self.client.post(
            "/onibus/terminal/parear",
            json={"codigo": code, "versao_modelo_facial": MODEL_VERSION},
        )
        self.assertEqual(paired.status_code, 200, paired.text)
        return {"X-Terminal-Token": paired.json()["token_terminal"]}

    def test_pairing_reusable_without_expiration_rate_limit_and_revocation(self):
        code_resp = self.client.post(
            f"/onibus/terminais/{self.terminal['id_terminal']}/codigo-pareamento",
            headers=self.rh_headers,
        )
        self.assertEqual(code_resp.status_code, 200, code_resp.text)
        code_data = code_resp.json()
        self.assertIsNone(code_data["expira_em"])
        self.assertTrue(code_data["reutilizavel"])
        code = code_data["codigo_pareamento"]

        ok = self.client.post("/onibus/terminal/parear", json={"codigo": code})
        self.assertEqual(ok.status_code, 200, ok.text)
        first_token = ok.json()["token_terminal"]
        term_headers = {"X-Terminal-Token": first_token}

        # Reuso do mesmo código funciona e rotaciona o token para o novo pareamento
        reused = self.client.post("/onibus/terminal/parear", json={"codigo": code})
        self.assertEqual(reused.status_code, 200, reused.text)
        second_token = reused.json()["token_terminal"]
        self.assertNotEqual(first_token, second_token)
        self.assertEqual(
            self.client.get("/onibus/terminal/contexto", headers=term_headers).status_code,
            401,
        )
        term_headers = {"X-Terminal-Token": second_token}

        # Gerar novo código no RH invalida o código anterior imediatamente
        rotated_code = self.client.post(
            f"/onibus/terminais/{self.terminal['id_terminal']}/codigo-pareamento",
            headers=self.rh_headers,
        ).json()["codigo_pareamento"]
        self.assertNotEqual(rotated_code, code)
        self.assertEqual(
            self.client.post("/onibus/terminal/parear", json={"codigo": code}).status_code,
            401,
        )

        # Código com prazo explícito expirado (ex.: gerado com TTL > 0) continua sendo rejeitado
        term_row = self.db.get(OnibusTerminal, self.terminal["id_terminal"])
        assert term_row is not None
        term_row.pareamento_expira_em = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=1)
        self.db.commit()
        self.assertEqual(
            self.client.post("/onibus/terminal/parear", json={"codigo": rotated_code}).status_code,
            401,
        )
        term_row.pareamento_expira_em = None
        self.db.commit()

        # Contexto funciona enquanto ativo e revoga na hora ao desativar terminal (apagando o código também)
        self.assertEqual(self.client.get("/onibus/terminal/contexto", headers=term_headers).status_code, 200)
        self.client.patch(
            f"/onibus/terminais/{self.terminal['id_terminal']}",
            json={"ativo": False},
            headers=self.rh_headers,
        )
        self.assertEqual(self.client.get("/onibus/terminal/contexto", headers=term_headers).status_code, 401)
        self.assertEqual(
            self.client.post("/onibus/terminal/parear", json={"codigo": rotated_code}).status_code,
            401,
        )

        # Rate limit após 3 falhas totais (2 acima + 1 abaixo, configurado em setUp) -> 429
        self.assertEqual(self.client.post("/onibus/terminal/parear", json={"codigo": "ZZZZ-8888"}).status_code, 429)

    def test_full_trip_facial_and_pin_boarding_evidence_and_close(self):
        term_headers = self._pair()

        # Embarque sem viagem aberta -> 409 sem_viagem_aberta
        no_trip = self.client.post(
            "/onibus/terminal/embarques",
            json={
                "leituras": [_vec(0.11), _vec(0.11)],
                "versao_modelo": MODEL_VERSION,
                "chave_idempotencia": str(uuid4()),
            },
            headers=term_headers,
        )
        self.assertEqual(no_trip.status_code, 409)
        self.assertEqual(no_trip.json()["error"]["code"], "sem_viagem_aberta")

        # Identifica motorista por PIN com rate limit em falhas
        bad_pin = self.client.post(
            "/onibus/terminal/motorista-pin",
            json={"matricula": "MOT-01", "pin": "999999"},
            headers=term_headers,
        )
        self.assertEqual(bad_pin.status_code, 401)
        good_pin = self.client.post(
            "/onibus/terminal/motorista-pin",
            json={"matricula": "MOT-01", "pin": "482910"},
            headers=term_headers,
        )
        self.assertEqual(good_pin.status_code, 200, good_pin.text)
        self.assertTrue(good_pin.json()["reconhecido"])
        self.assertEqual(good_pin.json()["metodo"], "PIN")

        # Também identifica motorista por rosto (2 leituras)
        good_face = self.client.post(
            "/onibus/terminal/identificar-motorista",
            json={"leituras": [_vec(5.01), _vec(5.02)], "versao_modelo": MODEL_VERSION},
            headers=term_headers,
        )
        self.assertEqual(good_face.status_code, 200, good_face.text)
        self.assertTrue(good_face.json()["reconhecido"])
        driver_token = good_face.json()["token_motorista"]

        # Token expirado é recusado
        expired_token = create_driver_confirmation_token(
            id_terminal=self.terminal["id_terminal"],
            id_pessoa_motorista=self.driver["id_pessoa"],
            metodo="FACIAL",
            signing_key=self.settings.session_signing_key,
            ttl_seconds=60,
            now_ts=1_000_000,
        )
        exp_resp = self.client.post(
            "/onibus/terminal/viagens",
            json={
                "token_motorista": expired_token,
                "id_rota": self.rota["id_rota"],
                "sentido": "ENTRADA",
                "lat": "-22.371200",
                "lng": "-41.785100",
                "chave_idempotencia": str(uuid4()),
            },
            headers=term_headers,
        )
        self.assertEqual(exp_resp.status_code, 401)

        # Abre viagem válida (copia distancia_km da rota)
        trip_key = str(uuid4())
        opened = self.client.post(
            "/onibus/terminal/viagens",
            json={
                "token_motorista": driver_token,
                "id_rota": self.rota["id_rota"],
                "sentido": "ENTRADA",
                "lat": "-22.371200",
                "lng": "-41.785100",
                "precisao_m": "12.5",
                "chave_idempotencia": trip_key,
            },
            headers=term_headers,
        )
        self.assertEqual(opened.status_code, 201, opened.text)
        self.assertEqual(opened.json()["a_bordo_count"], 0)

        # Segunda viagem no mesmo ônibus bloqueada com 409
        second_trip = self.client.post(
            "/onibus/terminal/viagens",
            json={
                "token_motorista": driver_token,
                "id_rota": self.rota["id_rota"],
                "sentido": "ENTRADA",
                "lat": "-22.371200",
                "lng": "-41.785100",
                "chave_idempotencia": str(uuid4()),
            },
            headers=term_headers,
        )
        self.assertEqual(second_trip.status_code, 409)

        # Embarque 201 de Ana com foto JPEG criptografada e sem GPS (sem_localizacao=True)
        b1 = self.client.post(
            "/onibus/terminal/embarques",
            json={
                "leituras": [_vec(0.105), _vec(0.115)],
                "versao_modelo": MODEL_VERSION,
                "duracao_ms": 1450,
                "evidencia_jpeg": SAMPLE_JPEG_B64,
                "chave_idempotencia": str(uuid4()),
            },
            headers=term_headers,
        )
        self.assertEqual(b1.status_code, 201, b1.text)
        self.assertEqual(b1.json()["status"], "REGISTRADO")
        self.assertEqual(b1.json()["nome_completo"], "Ana Passageira")
        self.assertEqual(b1.json()["a_bordo_count"], 1)

        # Confere evidência criptografada no banco com expiração de 15 dias
        evidencias = self.db.scalars(select(OnibusEvidencia)).all()
        self.assertEqual(len(evidencias), 1)
        self.assertNotEqual(evidencias[0].imagem, SAMPLE_JPEG_BYTES)
        self.assertEqual(
            decrypt_evidence_jpeg(evidencias[0].imagem, self.settings.onibus_biometria_key_bytes),
            SAMPLE_JPEG_BYTES,
        )
        self.assertEqual((evidencias[0].expira_em - evidencias[0].capturada_em).days, 15)

        # Ana tenta de novo na mesma viagem -> 200 JA_REGISTRADO (não duplica)
        b1_again = self.client.post(
            "/onibus/terminal/embarques",
            json={
                "leituras": [_vec(0.105), _vec(0.115)],
                "versao_modelo": MODEL_VERSION,
                "chave_idempotencia": str(uuid4()),
            },
            headers=term_headers,
        )
        self.assertEqual(b1_again.status_code, 200, b1_again.text)
        self.assertEqual(b1_again.json()["status"], "JA_REGISTRADO")

        # Falha de reconhecimento -> 422 + tentativa PENDENTE com evidência
        fail = self.client.post(
            "/onibus/terminal/embarques",
            json={
                "leituras": [_vec(9.9), _vec(9.9)],
                "versao_modelo": MODEL_VERSION,
                "evidencia_jpeg": SAMPLE_JPEG_B64,
                "chave_idempotencia": str(uuid4()),
            },
            headers=term_headers,
        )
        self.assertEqual(fail.status_code, 422)
        self.assertEqual(fail.json()["error"]["code"], "nao_reconhecido")
        pend = self.db.scalars(
            select(OnibusTentativa).where(OnibusTentativa.situacao == "PENDENTE")
        ).all()
        self.assertEqual(len(pend), 1)
        self.assertIsNotNone(pend[0].id_evidencia)

        # Lista a bordo mostra Ana
        aboard = self.client.get("/onibus/terminal/a-bordo", headers=term_headers)
        self.assertEqual(aboard.status_code, 200)
        self.assertEqual([item["matricula"] for item in aboard.json()], ["COL-01"])

        # Encerra viagem -> saída automática para todos a bordo
        closed = self.client.post(
            "/onibus/terminal/viagens/atual/encerrar",
            json={"token_motorista": driver_token, "lat": "-22.360000", "lng": "-41.770000"},
            headers=term_headers,
        )
        self.assertEqual(closed.status_code, 200, closed.text)
        self.assertEqual(closed.json()["total_passageiros"], 1)
        self.assertEqual(closed.json()["pendentes_count"], 1)
        self.assertEqual(str(closed.json()["distancia_km"]), "18.5")

        emb_row = self.db.scalars(select(OnibusEmbarque)).first()
        assert emb_row is not None
        self.assertIsNotNone(emb_row.saida_em)
        self.assertEqual(emb_row.modo_saida, "FIM_VIAGEM")
        self.assertTrue(emb_row.sem_localizacao)

    def test_auto_close_90_min_evidence_expiry_and_offline_sync(self):
        term_headers = self._pair()
        base_time = datetime.now(UTC).replace(tzinfo=None, microsecond=0) - timedelta(minutes=30)

        # 1) Sincronização offline em ordem: abre viagem -> embarca Ana -> falha desconhecido -> reenvio idempotente
        open_key = str(uuid4())
        board_key = str(uuid4())
        fail_key = str(uuid4())
        bad_time_key = str(uuid4())

        sync_payload = {
            "itens": [
                {
                    "tipo": "ABRIR_VIAGEM",
                    "chave_idempotencia": open_key,
                    "capturado_em": base_time.isoformat() + "Z",
                    "matricula_motorista": "MOT-01",
                    "pin_motorista": "482910",
                    "id_rota": self.rota["id_rota"],
                    "sentido": "ENTRADA",
                    "lat": "-22.370000",
                    "lng": "-41.780000",
                },
                {
                    "tipo": "EMBARQUE",
                    "chave_idempotencia": board_key,
                    "capturado_em": (base_time + timedelta(minutes=5)).isoformat() + "Z",
                    "leituras": [_vec(0.11), _vec(0.11)],
                    "versao_modelo": MODEL_VERSION,
                    "evidencia_jpeg": SAMPLE_JPEG_B64,
                },
                {
                    "tipo": "EMBARQUE",
                    "chave_idempotencia": fail_key,
                    "capturado_em": (base_time + timedelta(minutes=6)).isoformat() + "Z",
                    "leituras": [_vec(8.8), _vec(8.8)],
                    "versao_modelo": MODEL_VERSION,
                    "evidencia_jpeg": SAMPLE_JPEG_B64,
                },
                {
                    "tipo": "EMBARQUE",
                    "chave_idempotencia": bad_time_key,
                    "capturado_em": (base_time - timedelta(hours=3)).isoformat() + "Z",
                    "leituras": [_vec(0.51), _vec(0.51)],
                    "versao_modelo": MODEL_VERSION,
                },
            ]
        }
        sync_resp = self.client.post(
            "/onibus/terminal/sincronizar",
            json=sync_payload,
            headers=term_headers,
        )
        self.assertEqual(sync_resp.status_code, 200, sync_resp.text)
        body = sync_resp.json()
        self.assertEqual(body["processados"], 2)
        self.assertEqual(body["recusados"], 2)
        self.assertEqual(body["itens"][3]["codigo_erro"], "fora_da_janela_viagem")

        # Reenvio idempotente do lote devolve JA_PROCESSADO para os já gravados
        retry = self.client.post(
            "/onibus/terminal/sincronizar",
            json={"itens": sync_payload["itens"][:2]},
            headers=term_headers,
        )
        self.assertEqual(retry.status_code, 200)
        self.assertEqual(retry.json()["ja_processados"], 2)

        # 2) Simula passagem de 95 min + 16 dias na manutenção (idempotente)
        future_95m = base_time + timedelta(minutes=95)
        summary_close = terminal_service.run_maintenance(self.db, now=future_95m)
        self.assertEqual(summary_close["viagens_fechadas"], 1)
        # Rodar novamente é idempotente (0 fechadas)
        self.assertEqual(terminal_service.run_maintenance(self.db, now=future_95m)["viagens_fechadas"], 0)

        viagem = self.db.scalars(select(OnibusViagem)).first()
        assert viagem is not None
        self.assertEqual(viagem.encerrada_por, "SISTEMA")
        self.assertEqual(viagem.encerrada_em, base_time + timedelta(minutes=90))

        # Após 16 dias: evidências apagadas, id_evidencia=NULL no embarque, pendências -> VENCIDA
        future_16d = base_time + timedelta(days=16)
        summary_cleanup = terminal_service.run_maintenance(self.db, now=future_16d)
        self.assertEqual(summary_cleanup["evidencias_removidas"], 2)
        self.assertEqual(summary_cleanup["pendencias_vencidas"], 1)

        emb = self.db.scalars(select(OnibusEmbarque)).first()
        assert emb is not None
        self.assertIsNone(emb.id_evidencia)
        self.assertTrue(emb.registrado_offline)

        expired_tent = self.db.scalars(select(OnibusTentativa)).first()
        assert expired_tent is not None
        self.assertEqual(expired_tent.situacao, "VENCIDA")

        sys_events = self.db.scalars(
            select(OnibusEvento).where(OnibusEvento.tipo_evento == "VIAGEM_ENCERRADA_SISTEMA")
        ).all()
        self.assertEqual(len(sys_events), 1)

    def test_driver_register_passenger_with_biometry_and_duplicate_face_block(self):
        term_headers = self._pair()

        # Sem token válido de motorista -> 401
        bad_token = self.client.post(
            "/onibus/terminal/passageiros",
            json={
                "token_motorista": "token-invalido-1234567890",
                "nome_completo": "Carla Nova",
                "vetores": [_vec(9.10), _vec(9.11), _vec(9.12)],
                "qualidade": ["0.91", "0.92", "0.93"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=term_headers,
        )
        self.assertEqual(bad_token.status_code, 401)

        # Motorista se autentica por PIN
        pin_resp = self.client.post(
            "/onibus/terminal/motorista-pin",
            json={"matricula": "MOT-01", "pin": "482910"},
            headers=term_headers,
        )
        self.assertEqual(pin_resp.status_code, 200, pin_resp.text)
        driver_token = pin_resp.json()["token_motorista"]

        # Cadastro válido: somente nome + 3 amostras biométricas -> gera ONB-0001 e só papel passageiro
        created = self.client.post(
            "/onibus/terminal/passageiros",
            json={
                "token_motorista": driver_token,
                "nome_completo": "Carla Nova",
                "vetores": [_vec(9.10), _vec(9.11), _vec(9.12)],
                "qualidade": ["0.91", "0.92", "0.93"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=term_headers,
        )
        self.assertEqual(created.status_code, 201, created.text)
        data = created.json()
        self.assertEqual(data["nome_completo"], "Carla Nova")
        self.assertEqual(data["matricula"], "ONB-0001")
        self.assertEqual(data["quantidade_templates"], 3)

        # Confere no painel RH que foi criada estritamente como passageira (nunca motorista)
        detail = self.client.get(f"/onibus/pessoas/{data['id_pessoa']}", headers=self.rh_headers)
        self.assertEqual(detail.status_code, 200, detail.text)
        person = detail.json()
        self.assertTrue(person["eh_passageiro"])
        self.assertFalse(person["eh_motorista"])
        self.assertEqual(person["biometria_situacao"], "CADASTRADA")

        # Rosto duplicado (da recém-cadastrada Carla) é bloqueado com 409 biometria_duplicada
        dup_passenger = self.client.post(
            "/onibus/terminal/passageiros",
            json={
                "token_motorista": driver_token,
                "nome_completo": "Outra Pessoa Mesmo Rosto",
                "vetores": [_vec(9.105), _vec(9.112), _vec(9.118)],
                "qualidade": ["0.90", "0.91", "0.92"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=term_headers,
        )
        self.assertEqual(dup_passenger.status_code, 409)
        self.assertEqual(dup_passenger.json()["error"]["code"], "biometria_duplicada")

        # Rosto do próprio motorista também é bloqueado como duplicado
        dup_driver = self.client.post(
            "/onibus/terminal/passageiros",
            json={
                "token_motorista": driver_token,
                "nome_completo": "Motorista Duplicado",
                "vetores": [_vec(5.00), _vec(5.01), _vec(5.02)],
                "qualidade": ["0.90", "0.91", "0.92"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=term_headers,
        )
        self.assertEqual(dup_driver.status_code, 409)
        self.assertEqual(dup_driver.json()["error"]["code"], "biometria_duplicada")

        # Passageira recém-cadastrada já consegue embarcar imediatamente em uma viagem aberta
        opened = self.client.post(
            "/onibus/terminal/viagens",
            json={
                "token_motorista": driver_token,
                "id_rota": self.rota["id_rota"],
                "sentido": "ENTRADA",
                "lat": "-22.371200",
                "lng": "-41.785100",
                "chave_idempotencia": str(uuid4()),
            },
            headers=term_headers,
        )
        self.assertEqual(opened.status_code, 201, opened.text)

        board = self.client.post(
            "/onibus/terminal/embarques",
            json={
                "leituras": [_vec(9.105), _vec(9.115)],
                "versao_modelo": MODEL_VERSION,
                "chave_idempotencia": str(uuid4()),
            },
            headers=term_headers,
        )
        self.assertEqual(board.status_code, 201, board.text)
        self.assertEqual(board.json()["nome_completo"], "Carla Nova")

        # Auditoria gravou evento do terminal com origem TERMINAL_MOTORISTA
        reg_events = self.db.scalars(
            select(OnibusEvento).where(OnibusEvento.tipo_evento == "PESSOA_CADASTRADA_TERMINAL")
        ).all()
        self.assertEqual(len(reg_events), 1)
        self.assertEqual(reg_events[0].id_terminal_ator, self.terminal["id_terminal"])
        self.assertEqual(reg_events[0].detalhes["origem"], "TERMINAL_MOTORISTA")

    def test_driver_pin_only_without_matricula(self):
        term_headers = self._pair()

        bad = self.client.post(
            "/onibus/terminal/motorista-pin",
            json={"pin": "000000"},
            headers=term_headers,
        )
        self.assertEqual(bad.status_code, 401)

        ok = self.client.post(
            "/onibus/terminal/motorista-pin",
            json={"pin": "482910"},
            headers=term_headers,
        )
        self.assertEqual(ok.status_code, 200, ok.text)
        body = ok.json()
        self.assertTrue(body["reconhecido"])
        self.assertEqual(body["id_pessoa"], self.driver["id_pessoa"])
        self.assertEqual(body["nome_completo"], self.driver["nome_completo"])
        self.assertEqual(body["metodo"], "PIN")
        self.assertTrue(body["token_motorista"])

        # Sincronização offline enviando apenas pin_motorista (sem matricula_motorista)
        base_time = datetime.now(UTC).replace(tzinfo=None, microsecond=0) - timedelta(minutes=10)
        sync_resp = self.client.post(
            "/onibus/terminal/sincronizar",
            json={
                "itens": [
                    {
                        "tipo": "ABRIR_VIAGEM",
                        "chave_idempotencia": str(uuid4()),
                        "capturado_em": base_time.isoformat() + "Z",
                        "pin_motorista": "482910",
                        "id_rota": self.rota["id_rota"],
                        "sentido": "SAIDA",
                        "lat": "-22.370000",
                        "lng": "-41.780000",
                    }
                ]
            },
            headers=term_headers,
        )
        self.assertEqual(sync_resp.status_code, 200, sync_resp.text)
        self.assertEqual(sync_resp.json()["processados"], 1)
        self.assertEqual(sync_resp.json()["itens"][0]["status"], "PROCESSADO")

    def test_terminal_register_driver_via_universal_pin_and_login(self):
        term_headers = self._pair()

        # Antes de o RH configurar o PIN universal -> 409
        not_configured = self.client.post(
            "/onibus/terminal/cadastro-motorista/autorizar",
            json={"pin": "998877"},
            headers=term_headers,
        )
        self.assertEqual(not_configured.status_code, 409)

        # RH define PIN universal
        cfg_resp = self.client.put(
            "/onibus/config/pin-cadastro-motorista",
            json={"pin": "998877"},
            headers=self.rh_headers,
        )
        self.assertEqual(cfg_resp.status_code, 200, cfg_resp.text)

        # PIN universal errado -> 401
        wrong_pin = self.client.post(
            "/onibus/terminal/cadastro-motorista/autorizar",
            json={"pin": "111222"},
            headers=term_headers,
        )
        self.assertEqual(wrong_pin.status_code, 401)

        # PIN universal correto -> devolve token_autorizacao
        auth_resp = self.client.post(
            "/onibus/terminal/cadastro-motorista/autorizar",
            json={"pin": "998877"},
            headers=term_headers,
        )
        self.assertEqual(auth_resp.status_code, 200, auth_resp.text)
        auth_token = auth_resp.json()["token_autorizacao"]
        self.assertTrue(auth_resp.json()["autorizado"])

        # Token comum de motorista não substitui token de autorização universal (domínio separado)
        driver_token = create_driver_confirmation_token(
            id_terminal=self.terminal["id_terminal"],
            id_pessoa_motorista=self.driver["id_pessoa"],
            metodo="PIN",
            signing_key=self.settings.session_signing_key,
            ttl_seconds=120,
        )
        wrong_token = self.client.post(
            "/onibus/terminal/motoristas",
            json={
                "token_autorizacao": driver_token,
                "nome_completo": "Token Trocado",
                "vetores": [_vec(12.1), _vec(12.11), _vec(12.12)],
                "qualidade": ["0.92", "0.94", "0.91"],
                "versao_modelo": MODEL_VERSION,
            },
            headers=term_headers,
        )
        self.assertEqual(wrong_token.status_code, 401)

        # Rejeita PIN pessoal já usado por outro motorista ativo (482910)
        dup_pin = self.client.post(
            "/onibus/terminal/motoristas",
            json={
                "token_autorizacao": auth_token,
                "nome_completo": "Motorista Novo Teste",
                "pin": "482910",
                "vetores": [_vec(12.1), _vec(12.11), _vec(12.12)],
                "qualidade": ["0.92", "0.94", "0.91"],
                "versao_modelo": MODEL_VERSION,
            },
            headers=term_headers,
        )
        self.assertEqual(dup_pin.status_code, 409)

        # Cadastra motorista novo com PIN pessoal exclusivo + 3 amostras faciais
        created = self.client.post(
            "/onibus/terminal/motoristas",
            json={
                "token_autorizacao": auth_token,
                "nome_completo": "Roberto Novo Motorista",
                "pin": "556677",
                "eh_passageiro": False,
                "vetores": [_vec(12.1), _vec(12.11), _vec(12.12)],
                "qualidade": ["0.92", "0.94", "0.91"],
                "versao_modelo": MODEL_VERSION,
                "termo_lgpd_versao": "v1.0",
            },
            headers=term_headers,
        )
        self.assertEqual(created.status_code, 201, created.text)
        body = created.json()
        self.assertEqual(body["nome_completo"], "Roberto Novo Motorista")
        self.assertTrue(body["matricula"].startswith("ONB-"))
        self.assertTrue(body["possui_pin"])
        self.assertFalse(body["eh_passageiro"])
        self.assertEqual(body["quantidade_templates"], 3)

        # Novo motorista já autentica por rosto e por PIN pessoal e consegue abrir viagem
        face_login = self.client.post(
            "/onibus/terminal/identificar-motorista",
            json={"leituras": [_vec(12.105), _vec(12.115)], "versao_modelo": MODEL_VERSION},
            headers=term_headers,
        )
        self.assertEqual(face_login.status_code, 200, face_login.text)
        self.assertTrue(face_login.json()["reconhecido"])
        self.assertEqual(face_login.json()["id_pessoa"], body["id_pessoa"])

        pin_login = self.client.post(
            "/onibus/terminal/motorista-pin",
            json={"pin": "556677"},
            headers=term_headers,
        )
        self.assertEqual(pin_login.status_code, 200, pin_login.text)
        self.assertTrue(pin_login.json()["reconhecido"])
        self.assertEqual(pin_login.json()["id_pessoa"], body["id_pessoa"])

        # Token expirado é rejeitado
        expired_token = create_universal_driver_register_token(
            id_terminal=self.terminal["id_terminal"],
            signing_key=self.settings.session_signing_key,
            ttl_seconds=-10,
        )
        expired_resp = self.client.post(
            "/onibus/terminal/motoristas",
            json={
                "token_autorizacao": expired_token,
                "nome_completo": "Token Expirado",
                "vetores": [_vec(15.1), _vec(15.11), _vec(15.12)],
                "qualidade": ["0.90", "0.91", "0.92"],
                "versao_modelo": MODEL_VERSION,
            },
            headers=term_headers,
        )
        self.assertEqual(expired_resp.status_code, 401)

        # Auditoria gravou evento do terminal
        evt = self.db.scalar(
            select(OnibusEvento).where(
                OnibusEvento.tipo_evento == "MOTORISTA_CADASTRADO_TERMINAL",
                OnibusEvento.entidade_id == body["id_pessoa"],
            )
        )
        assert evt is not None
        self.assertEqual(evt.detalhes["origem"], "TERMINAL_PIN_UNIVERSAL")
        self.assertEqual(evt.detalhes["possui_pin"], True)
