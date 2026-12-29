"""Testes de regressão das correções de auditoria (Pacote C) do Controle do Ônibus.

Cobre:
- Regra 5.6 (NOVO_EMBARQUE fechando embarque anterior em outra viagem);
- Bucket global de PIN por terminal (429) e detecção de PIN ambíguo (409);
- Sync offline: 2 viagens consecutivas > 90 min, ENCERRAR_VIAGEM tardio/isolado,
  clock-skew clamping em saida_em >= embarque_em + BackgroundTasks Cobli, isolamento de
  IntegrityError por item e teto de 10 verificações de PIN por lote;
- Abertura 1A via Gestão (sem rota/sentido), filtros sem_rota/id_pessoa e exclusão de
  motoristas não-passageiros em GET /pessoas/busca.
"""

from __future__ import annotations

import base64
from datetime import UTC, datetime, timedelta
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.v1.dependencies import get_current_auth_context
from app.core.config import Settings
from app.core.database import get_db
from app.core.exceptions import PermissionDeniedError, register_exception_handlers
from app.core.orm import Base
from app.core.security import create_csrf_token, hash_password
from app.model_registry import CORE_OPERATIONAL_TABLES  # noqa: F401
from app.modules.access_control.service import AuthorizationContext, EffectiveGrant
from app.modules.auth.models import Usuario
from app.modules.auth.schemas import AuthenticatedUser
from app.modules.auth.service import AuthenticatedSession
from app.modules.catalogs.models import Setor
from app.modules.onibus import cobli_service, repository, terminal_service
from app.modules.onibus.models import OnibusEmbarque, OnibusPessoa, OnibusViagem
from app.modules.onibus.router import router as onibus_router

MODEL_VERSION = "face-api-1.7.13/faceRecognitionNet"
SAMPLE_JPEG_BYTES = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"
SAMPLE_JPEG_B64 = base64.b64encode(SAMPLE_JPEG_BYTES).decode("ascii")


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
    session_factory = sessionmaker(bind=engine, autoflush=False, autocommit=False)
    db = session_factory()
    now = datetime.now(UTC).replace(tzinfo=None)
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
            username="rh.hardening",
            nome_completo="Analista RH",
            ativo=True,
            criado_em=now,
            atualizado_em=now,
        )
    )
    db.commit()
    return engine, session_factory, db


class OnibusHardeningTests(TestCase):
    def setUp(self):
        terminal_service.reset_rate_limiters()
        cobli_service.reset_caches()
        self.engine, self.session_factory, self.db = _build_db()
        self.settings = Settings(
            _env_file=None,
            app_env="test",
            session_secret="s" * 40,
            onibus_biometria_key="b" * 64,
            onibus_versao_modelo_facial=MODEL_VERSION,
            login_rate_limit_attempts=2,
            login_rate_limit_window_seconds=300,
        )

        app = FastAPI()
        register_exception_handlers(app)
        app.include_router(onibus_router)
        app.dependency_overrides[get_db] = lambda: self.db
        self.auth = AuthenticatedSession(
            user=AuthenticatedUser(
                id_usuario=1,
                username="rh.hardening",
                nome_completo="Analista RH",
            ),
            session_id=1,
        )
        app.dependency_overrides[get_current_auth_context] = lambda: self.auth
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

        self.client.cookies.set(self.settings.session_cookie_name, "session-hardening")
        self.csrf_headers = {
            "Origin": "http://localhost:5173",
            "X-CSRF-Token": create_csrf_token(
                "session-hardening",
                self.settings.session_signing_key,
            ),
        }
        self.allowed_permissions = {
            "ONIBUS:VER",
            "ONIBUS:ADMINISTRAR",
            "ONIBUS:REGISTRAR_MANUAL",
            "ONIBUS:EXPORTAR",
        }

        def authorize(_db, *, id_usuario, permission_code):
            code = (
                permission_code.value
                if hasattr(permission_code, "value")
                else str(permission_code)
            )
            if code not in self.allowed_permissions:
                raise PermissionDeniedError("Sem permissão.")
            resource, action = code.split(":", 1)
            return AuthorizationContext(
                id_usuario=id_usuario,
                permission_code=code,
                grants=(
                    EffectiveGrant(
                        permission_code=code,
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
            patch("app.modules.onibus.terminal_service.get_settings", return_value=self.settings),
            patch("app.modules.onibus.management_service.get_settings", return_value=self.settings),
            patch("app.modules.onibus.cobli_service.get_settings", return_value=self.settings),
        ):
            target.start()
            self.addCleanup(target.stop)

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _create_bus_and_terminal(self, suffix: str) -> tuple[dict, dict, dict[str, str]]:
        plate = f"ABC{suffix[:4].upper():<4}".replace(" ", "1")
        bus = self.client.post(
            "/onibus/veiculos",
            json={"nome": f"Ônibus {suffix}", "placa": plate},
            headers=self.csrf_headers,
        ).json()
        term = self.client.post(
            "/onibus/terminais",
            json={"apelido": f"Celular {suffix}", "id_veiculo": bus["id_veiculo"]},
            headers=self.csrf_headers,
        ).json()
        code = self.client.post(
            f"/onibus/terminais/{term['id_terminal']}/codigo-pareamento",
            headers=self.csrf_headers,
        ).json()["codigo_pareamento"]
        pair = self.client.post(
            "/onibus/terminal/parear",
            json={"codigo": code, "versao_modelo_facial": MODEL_VERSION},
        )
        self.assertEqual(pair.status_code, 200, pair.text)
        token = pair.json()["token_terminal"]
        return bus, term, {"X-Terminal-Token": token}

    def _create_person(
        self,
        *,
        nome: str,
        matricula: str,
        eh_passageiro: bool = True,
        eh_motorista: bool = False,
        pin: str | None = None,
        face_seed: float | None = None,
    ) -> dict:
        created = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": nome,
                "matricula": matricula,
                "eh_passageiro": eh_passageiro,
                "eh_motorista": eh_motorista,
            },
            headers=self.csrf_headers,
        )
        self.assertEqual(created.status_code, 201, created.text)
        person = created.json()
        if pin is not None:
            r_pin = self.client.put(
                f"/onibus/pessoas/{person['id_pessoa']}/pin",
                json={"pin": pin},
                headers=self.csrf_headers,
            )
            self.assertEqual(r_pin.status_code, 200, r_pin.text)
        if face_seed is not None:
            r_bio = self.client.put(
                f"/onibus/pessoas/{person['id_pessoa']}/biometria",
                json={
                    "vetores": [
                        _vec(face_seed, 0.00),
                        _vec(face_seed, 0.01),
                        _vec(face_seed, -0.01),
                    ],
                    "qualidade": ["0.95", "0.94", "0.96"],
                    "versao_modelo": MODEL_VERSION,
                    "termo_lgpd_versao": "v1.0",
                },
                headers=self.csrf_headers,
            )
            self.assertEqual(r_bio.status_code, 200, r_bio.text)
        return person

    def test_regra_5_6_novo_embarque_fecha_embarque_aberto_em_viagem_anterior(self):
        _, _, h1 = self._create_bus_and_terminal("1001")
        _, _, h2 = self._create_bus_and_terminal("2002")
        self._create_person(
            nome="Motorista Um",
            matricula="MOT-01",
            eh_passageiro=False,
            eh_motorista=True,
            pin="111222",
        )
        self._create_person(
            nome="Motorista Dois",
            matricula="MOT-02",
            eh_passageiro=False,
            eh_motorista=True,
            pin="333444",
        )
        passageiro = self._create_person(
            nome="Passageiro Transbordo",
            matricula="COL-560",
            eh_passageiro=True,
            eh_motorista=False,
            face_seed=2.0,
        )

        # Abre viagens em 2 ônibus diferentes
        t1 = self.client.post(
            "/onibus/terminal/motorista-pin",
            headers=h1,
            json={"pin": "111222"},
        ).json()["token_motorista"]
        t2 = self.client.post(
            "/onibus/terminal/motorista-pin",
            headers=h2,
            json={"pin": "333444"},
        ).json()["token_motorista"]
        open1 = self.client.post(
            "/onibus/terminal/viagens",
            headers=h1,
            json={"token_motorista": t1, "chave_idempotencia": str(uuid4())},
        )
        self.assertEqual(open1.status_code, 201)
        open2 = self.client.post(
            "/onibus/terminal/viagens",
            headers=h2,
            json={"token_motorista": t2, "chave_idempotencia": str(uuid4())},
        )
        self.assertEqual(open2.status_code, 201)

        # Embarca no ônibus 1
        emb1 = self.client.post(
            "/onibus/terminal/embarques",
            headers=h1,
            json={
                "chave_idempotencia": str(uuid4()),
                "leituras": [_vec(2.0), _vec(2.0, 0.005)],
                "versao_modelo": MODEL_VERSION,
                "evidencia_jpeg": SAMPLE_JPEG_B64,
            },
        )
        self.assertEqual(emb1.status_code, 201, emb1.text)
        self.assertEqual(emb1.json()["status"], "REGISTRADO")
        self.assertFalse(emb1.json()["fechou_embarque_anterior"])

        # Embarca no ônibus 2 -> Regra 5.6 fecha embarque 1 com NOVO_EMBARQUE
        emb2 = self.client.post(
            "/onibus/terminal/embarques",
            headers=h2,
            json={
                "chave_idempotencia": str(uuid4()),
                "leituras": [_vec(2.0), _vec(2.0, -0.005)],
                "versao_modelo": MODEL_VERSION,
                "evidencia_jpeg": SAMPLE_JPEG_B64,
            },
        )
        self.assertEqual(emb2.status_code, 201, emb2.text)
        self.assertEqual(emb2.json()["status"], "REGISTRADO")
        self.assertTrue(emb2.json()["fechou_embarque_anterior"])

        rows = list(
            self.db.scalars(
                select(OnibusEmbarque)
                .where(OnibusEmbarque.id_pessoa == passageiro["id_pessoa"])
                .order_by(OnibusEmbarque.id_embarque.asc())
            )
        )
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0].modo_saida, "NOVO_EMBARQUE")
        self.assertIsNotNone(rows[0].saida_em)
        self.assertIsNone(rows[1].saida_em)

    def test_pin_online_rate_limit_terminal_e_pin_ambiguo(self):
        _, _, h1 = self._create_bus_and_terminal("3003")
        d1 = self._create_person(
            nome="Motorista A",
            matricula="MOT-A1",
            eh_passageiro=False,
            eh_motorista=True,
            pin="555666",
        )
        d2 = self._create_person(
            nome="Motorista B",
            matricula="MOT-B2",
            eh_passageiro=False,
            eh_motorista=True,
            pin="777888",
        )

        # Força PIN duplicado no banco (cenário legado) para testar 409 pin_ambiguo
        p2 = self.db.get(OnibusPessoa, d2["id_pessoa"])
        assert p2 is not None
        p2.hash_pin_motorista = hash_password("555666")
        self.db.commit()

        amb = self.client.post("/onibus/terminal/motorista-pin", headers=h1, json={"pin": "555666"})
        self.assertEqual(amb.status_code, 409)
        self.assertEqual(amb.json()["error"]["code"], "conflict")
        self.assertIn("PIN", amb.json()["error"]["message"])

        # Remove duplicidade e valida bucket global por terminal (limit = attempts * 2 = 4)
        p1 = self.db.get(OnibusPessoa, d1["id_pessoa"])
        assert p1 is not None
        p2.hash_pin_motorista = hash_password("777888")
        self.db.commit()
        terminal_service.reset_rate_limiters()

        # Rotacionando matrículas diferentes: nenhuma matrícula individual atinge 2 erros,
        # mas o bucket global por terminal (limit = attempts * 2 = 4) bloqueia no 5º erro.
        for attempt_idx in range(4):
            bad = self.client.post(
                "/onibus/terminal/motorista-pin",
                headers=h1,
                json={"matricula": f"MOT-ROT-{attempt_idx}", "pin": f"90000{attempt_idx}"},
            )
            self.assertEqual(bad.status_code, 401)

        limited = self.client.post(
            "/onibus/terminal/motorista-pin",
            headers=h1,
            json={"matricula": "MOT-ROT-99", "pin": "999999"},
        )
        self.assertEqual(limited.status_code, 429)
        self.assertEqual(limited.json()["error"]["code"], "too_many_requests")

    def test_sync_offline_duas_viagens_consecutivas_e_encerramento_tardio_isolado(self):
        _, _, h1 = self._create_bus_and_terminal("4004")
        self._create_person(
            nome="Motorista Offline",
            matricula="MOT-OF1",
            eh_passageiro=False,
            eh_motorista=True,
            pin="246810",
        )
        self._create_person(
            nome="Passageiro Offline",
            matricula="COL-OF1",
            eh_passageiro=True,
            eh_motorista=False,
            face_seed=3.5,
        )

        now = datetime.now(UTC)
        t_trip1 = now - timedelta(minutes=160)
        t_emb1 = t_trip1 + timedelta(minutes=5)
        t_trip2 = now - timedelta(minutes=20)
        t_late_close_trip1 = t_trip1 + timedelta(minutes=30)

        sync = self.client.post(
            "/onibus/terminal/sincronizar",
            headers=h1,
            json={
                "itens": [
                    {
                        "tipo": "ABRIR_VIAGEM",
                        "chave_idempotencia": str(uuid4()),
                        "capturado_em": t_trip1.isoformat(),
                        "pin_motorista": "246810",
                    },
                    {
                        "tipo": "EMBARQUE",
                        "chave_idempotencia": str(uuid4()),
                        "capturado_em": t_emb1.isoformat(),
                        "leituras": [_vec(3.5), _vec(3.5, 0.004)],
                        "versao_modelo": MODEL_VERSION,
                        "evidencia_jpeg": SAMPLE_JPEG_B64,
                    },
                    {
                        "tipo": "ABRIR_VIAGEM",
                        "chave_idempotencia": str(uuid4()),
                        "capturado_em": t_trip2.isoformat(),
                        "pin_motorista": "246810",
                    },
                    {
                        "tipo": "ENCERRAR_VIAGEM",
                        "chave_idempotencia": str(uuid4()),
                        "capturado_em": t_late_close_trip1.isoformat(),
                        "pin_motorista": "246810",
                    },
                ]
            },
        )
        self.assertEqual(sync.status_code, 200, sync.text)
        body = sync.json()
        self.assertEqual(body["itens"][0]["status"], "PROCESSADO")
        self.assertEqual(body["itens"][1]["status"], "PROCESSADO")
        # Viagem 1 foi fechada automaticamente (>90 min) antes da Viagem 2 abrir
        self.assertEqual(body["itens"][2]["status"], "PROCESSADO")
        # Encerramento tardio da Viagem 1 NÃO fecha a Viagem 2 (já pertence a viagem anterior)
        self.assertEqual(body["itens"][3]["status"], "JA_PROCESSADO")

        trips = list(self.db.scalars(select(OnibusViagem).order_by(OnibusViagem.id_viagem.asc())))
        self.assertEqual(len(trips), 2)
        self.assertIsNotNone(trips[0].encerrada_em)
        self.assertEqual(trips[0].encerrada_por, "SISTEMA")
        self.assertIsNone(trips[1].encerrada_em)

    def test_sync_offline_clock_skew_clamps_saida_e_isola_integrity_error(self):
        _, _, h1 = self._create_bus_and_terminal("5005")
        self._create_person(
            nome="Motorista Skew",
            matricula="MOT-SK1",
            eh_passageiro=False,
            eh_motorista=True,
            pin="135791",
        )
        self._create_person(
            nome="Passageiro Skew 1",
            matricula="COL-SK1",
            eh_passageiro=True,
            eh_motorista=False,
            face_seed=4.5,
        )
        self._create_person(
            nome="Passageiro Skew 2",
            matricula="COL-SK2",
            eh_passageiro=True,
            eh_motorista=False,
            face_seed=6.5,
        )

        now = datetime.now(UTC)
        t_open = now - timedelta(minutes=30)
        t_emb = now - timedelta(minutes=15)
        t_skewed_close = now - timedelta(minutes=20)  # relógio atrasou 5 min em relação ao embarque

        with patch("app.modules.onibus.cobli_service.sync_viagem_trajeto_in_background") as mock_bg:
            sync = self.client.post(
                "/onibus/terminal/sincronizar",
                headers=h1,
                json={
                    "itens": [
                        {
                            "tipo": "ABRIR_VIAGEM",
                            "chave_idempotencia": str(uuid4()),
                            "capturado_em": t_open.isoformat(),
                            "pin_motorista": "135791",
                        },
                        {
                            "tipo": "EMBARQUE",
                            "chave_idempotencia": str(uuid4()),
                            "capturado_em": t_emb.isoformat(),
                            "leituras": [_vec(4.5), _vec(4.5, 0.004)],
                            "versao_modelo": MODEL_VERSION,
                            "evidencia_jpeg": SAMPLE_JPEG_B64,
                        },
                        {
                            "tipo": "ENCERRAR_VIAGEM",
                            "chave_idempotencia": str(uuid4()),
                            "capturado_em": t_skewed_close.isoformat(),
                            "pin_motorista": "135791",
                        },
                    ]
                },
            )
        self.assertEqual(sync.status_code, 200, sync.text)
        self.assertEqual(sync.json()["processados"], 3)
        mock_bg.assert_called_once()

        emb = self.db.scalar(select(OnibusEmbarque))
        assert emb is not None and emb.saida_em is not None
        self.assertGreaterEqual(emb.saida_em, emb.embarque_em)

        # Isolamento de IntegrityError em um item de embarque sem abortar os demais itens do lote
        t_open2 = now - timedelta(minutes=10)
        t_emb_a = now - timedelta(minutes=8)
        t_emb_b = now - timedelta(minutes=7)
        real_add = repository.add_embarque
        state = {"failed_once": False}

        def flaky_add(db, obj):
            if not state["failed_once"]:
                state["failed_once"] = True
                raise IntegrityError("INSERT", {}, Exception("simulated conflict"))
            return real_add(db, obj)

        with patch("app.modules.onibus.repository.add_embarque", side_effect=flaky_add):
            sync2 = self.client.post(
                "/onibus/terminal/sincronizar",
                headers=h1,
                json={
                    "itens": [
                        {
                            "tipo": "ABRIR_VIAGEM",
                            "chave_idempotencia": str(uuid4()),
                            "capturado_em": t_open2.isoformat(),
                            "pin_motorista": "135791",
                        },
                        {
                            "tipo": "EMBARQUE",
                            "chave_idempotencia": str(uuid4()),
                            "capturado_em": t_emb_a.isoformat(),
                            "leituras": [_vec(4.5), _vec(4.5, 0.002)],
                            "versao_modelo": MODEL_VERSION,
                            "evidencia_jpeg": SAMPLE_JPEG_B64,
                        },
                        {
                            "tipo": "EMBARQUE",
                            "chave_idempotencia": str(uuid4()),
                            "capturado_em": t_emb_b.isoformat(),
                            "leituras": [_vec(6.5), _vec(6.5, 0.002)],
                            "versao_modelo": MODEL_VERSION,
                            "evidencia_jpeg": SAMPLE_JPEG_B64,
                        },
                    ]
                },
            )
        self.assertEqual(sync2.status_code, 200, sync2.text)
        res2 = sync2.json()
        self.assertEqual(res2["itens"][0]["status"], "PROCESSADO")
        self.assertEqual(res2["itens"][1]["status"], "RECUSADO")
        self.assertEqual(res2["itens"][1]["codigo_erro"], "conflito_embarque")
        self.assertEqual(res2["itens"][2]["status"], "PROCESSADO")

    def test_sync_offline_limite_de_10_verificacoes_pin_por_lote(self):
        _, _, h1 = self._create_bus_and_terminal("6006")
        self._create_person(
            nome="Motorista Budget",
            matricula="MOT-BG1",
            eh_passageiro=False,
            eh_motorista=True,
            pin="888999",
        )
        now = datetime.now(UTC)

        # 11 aberturas com PIN válido no mesmo lote: até 10 verificam Argon2 (sem disparar
        # rate limiter de erros), e a 11ª é bloqueada pelo orçamento de 10 verificações/lote.
        itens = [
            {
                "tipo": "ABRIR_VIAGEM",
                "chave_idempotencia": str(uuid4()),
                "capturado_em": (now - timedelta(minutes=20 - idx)).isoformat(),
                "pin_motorista": "888999",
            }
            for idx in range(11)
        ]
        with patch(
            "app.modules.onibus.terminal_service._find_driver_by_pin",
            wraps=terminal_service._find_driver_by_pin,
        ) as spy_pin:
            resp = self.client.post(
                "/onibus/terminal/sincronizar",
                headers=h1,
                json={"itens": itens},
            )
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(spy_pin.call_count, 10)
        codes = [item["codigo_erro"] for item in resp.json()["itens"]]
        self.assertEqual(codes[10], "too_many_requests")

    def test_gestao_abre_viagem_1a_sem_rota_e_filtros_sem_rota_e_busca_exclui_motorista(self):
        bus, _, _ = self._create_bus_and_terminal("7007")
        driver_only = self._create_person(
            nome="Carlos Motorista Puro",
            matricula="MOT-PURO",
            eh_passageiro=False,
            eh_motorista=True,
            pin="121212",
        )
        passenger = self._create_person(
            nome="Carlos Passageiro Ativo",
            matricula="COL-PASS",
            eh_passageiro=True,
            eh_motorista=False,
        )

        # GET /pessoas/busca exclui motorista que não é passageiro
        search = self.client.get("/onibus/pessoas/busca?q=Carlos")
        self.assertEqual(search.status_code, 200, search.text)
        found_ids = [item["id_pessoa"] for item in search.json()]
        self.assertIn(passenger["id_pessoa"], found_ids)
        self.assertNotIn(driver_only["id_pessoa"], found_ids)

        # Gestão abre viagem 1A sem rota e sem sentido
        opened = self.client.post(
            "/onibus/viagens",
            json={
                "id_veiculo": bus["id_veiculo"],
                "id_pessoa_motorista": driver_only["id_pessoa"],
                "motivo": "Abertura emergencial sem rota fixa",
            },
            headers=self.csrf_headers,
        )
        self.assertEqual(opened.status_code, 201, opened.text)
        trip = opened.json()
        self.assertIsNone(trip["id_rota"])
        self.assertIsNone(trip["sentido"])

        # Lança embarque manual e testa filtros sem_rota=true e id_pessoa no CSV
        emb_iso = (datetime.now(UTC) + timedelta(seconds=2)).isoformat()
        man = self.client.post(
            f"/onibus/viagens/{trip['codigo_viagem']}/registros-manuais",
            json={
                "id_pessoa": passenger["id_pessoa"],
                "embarque_em": emb_iso,
                "motivo_manual": "SEM_BIOMETRIA",
            },
            headers={**self.csrf_headers, "Idempotency-Key": str(uuid4())},
        )
        self.assertEqual(man.status_code, 201, man.text)

        viagens_livre = self.client.get("/onibus/viagens?sem_rota=true")
        self.assertEqual(viagens_livre.status_code, 200, viagens_livre.text)
        self.assertEqual(viagens_livre.json()["total"], 1)

        ind_livre = self.client.get("/onibus/indicadores?sem_rota=true")
        self.assertEqual(ind_livre.status_code, 200, ind_livre.text)
        self.assertEqual(ind_livre.json()["embarques"]["total"], 1)
        self.assertEqual(ind_livre.json()["por_rota"][0]["nome_rota"], "Trajeto livre (Cobli)")

        csv_uso = self.client.get(
            f"/onibus/pessoas/uso/export.csv?sem_rota=true&id_pessoa={passenger['id_pessoa']}"
        )
        self.assertEqual(csv_uso.status_code, 200)
        self.assertIn("COL-PASS", csv_uso.text)
