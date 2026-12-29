"""Testes da abertura direta 1A (sem rota/GPS) e integração de trajeto real via Cobli."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest import TestCase
from unittest.mock import MagicMock, patch
from uuid import uuid4

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import create_engine, event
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
from app.modules.onibus import cobli_service, repository, terminal_service
from app.modules.onibus.router import router as onibus_router

MODEL_VERSION = "ghostfacenet-512d-v1"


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
            username="rh.cobli",
            nome_completo="Analista RH",
            ativo=True,
            criado_em=now,
            atualizado_em=now,
        )
    )
    db.commit()
    return engine, session_factory, db


def _sample_cobli_trip_payload() -> dict:
    # ~1.5 km percorridos em Macaé/Rio das Ostras (GeoJSON usa [lng, lat])
    base_ms = int(datetime(2026, 12, 23, 10, 0, 0, tzinfo=UTC).timestamp() * 1000)
    return {
        "device_id": "350424061493514",
        "path_geojson": {
            "type": "Feature",
            "geometry": {
                "type": "LineString",
                "coordinates": [
                    [-41.975000, -22.527000],
                    [-41.975000, -22.527002],  # micro-ruído parado (<3m)
                    [-41.970000, -22.522000],
                    [-41.965000, -22.517000],
                ],
            },
            "properties": {
                "timestamps": [
                    base_ms,
                    base_ms + 10_000,
                    base_ms + 90_000,
                    base_ms + 180_000,
                ],
                "speeds_in_km": [0.0, 0.2, 32.4, 48.6],
                "stops": [
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [-41.975000, -22.527000]},
                        "properties": {
                            "start_time": "2026-12-23T10:00:00.000Z",
                            "idle_on_duration_in_millis": 120000,
                            "geofences": [{"name": "CD Vilarejo"}],
                        },
                    }
                ],
            },
        },
    }


class OnibusCobliTrajetoTests(TestCase):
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
            cobli_api_key="test-cobli-key",
        )

        app = FastAPI()
        register_exception_handlers(app)
        app.include_router(onibus_router)
        app.dependency_overrides[get_db] = lambda: self.db
        self.auth = AuthenticatedSession(
            user=AuthenticatedUser(id_usuario=1, username="rh.cobli", nome_completo="Analista RH"),
            session_id=1,
        )
        app.dependency_overrides[get_current_auth_context] = lambda: self.auth
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

        self.client.cookies.set(self.settings.session_cookie_name, "session-cobli")
        self.csrf_headers = {
            "Origin": "http://localhost:5173",
            "X-CSRF-Token": create_csrf_token("session-cobli", self.settings.session_signing_key),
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

        self._patches = [
            patch("app.core.config.get_settings", lambda: self.settings),
            patch("app.api.v1.dependencies.get_settings", lambda: self.settings),
            patch("app.modules.onibus.service.get_settings", lambda: self.settings),
            patch("app.modules.onibus.terminal_service.get_settings", lambda: self.settings),
            patch("app.modules.onibus.management_service.get_settings", lambda: self.settings),
            patch("app.modules.onibus.cobli_service.get_settings", lambda: self.settings),
            patch(
                "app.modules.onibus.cobli_service.get_session_factory",
                lambda: self.session_factory,
            ),
            patch(
                "app.api.v1.dependencies.access_control_service.require_permission",
                side_effect=authorize,
            ),
        ]
        for p in self._patches:
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _seed_bus_terminal_driver(self):
        bus = self.client.post(
            "/onibus/veiculos",
            headers=self.csrf_headers,
            json={"nome": "Ônibus Volare", "placa": "KXN-8F65", "capacidade": 32},
        ).json()
        term = self.client.post(
            "/onibus/terminais",
            headers=self.csrf_headers,
            json={"apelido": "Celular Volare", "id_veiculo": bus["id_veiculo"]},
        ).json()
        code = self.client.post(
            f"/onibus/terminais/{term['id_terminal']}/codigo-pareamento",
            headers=self.csrf_headers,
        ).json()["codigo_pareamento"]
        paired = self.client.post(
            "/onibus/terminal/parear",
            json={"codigo": code, "versao_modelo_facial": MODEL_VERSION},
        ).json()
        term_headers = {"X-Terminal-Token": paired["token_terminal"]}

        driver = self.client.post(
            "/onibus/pessoas",
            headers=self.csrf_headers,
            json={
                "nome_completo": "João Motorista",
                "matricula": "MOT-10",
                "eh_passageiro": False,
                "eh_motorista": True,
            },
        ).json()
        self.client.put(
            f"/onibus/pessoas/{driver['id_pessoa']}/pin",
            headers=self.csrf_headers,
            json={"pin": "654321"},
        )
        return {"bus": bus, "term_headers": term_headers, "driver": driver}

    def test_abertura_1a_sem_rota_sem_gps_trajeto_ao_vivo_snapshot_e_km_real(self):
        ctx = self._seed_bus_terminal_driver()

        # 1) Motorista abre viagem direto (Decisão 1A: sem id_rota, sem sentido, sem GPS)
        drv_tok = self.client.post(
            "/onibus/terminal/motorista-pin",
            headers=ctx["term_headers"],
            json={"pin": "654321"},
        ).json()["token_motorista"]

        opened = self.client.post(
            "/onibus/terminal/viagens",
            headers=ctx["term_headers"],
            json={
                "token_motorista": drv_tok,
                "chave_idempotencia": str(uuid4()),
            },
        )
        self.assertEqual(opened.status_code, 201, opened.text)
        trip = opened.json()
        self.assertIsNone(trip["id_rota"])
        self.assertIsNone(trip["nome_rota"])
        self.assertIsNone(trip["sentido"])
        cod_viagem = trip["codigo_viagem"]

        # 2) Consulta trajeto ao vivo com mock da API Cobli
        cobli_calls: list[str] = []

        def fake_cobli_get(endpoint: str, *, params=None):
            cobli_calls.append(endpoint)
            if endpoint == "/public/v1/vehicles":
                return {
                    "data": [
                        {
                            "id": "8d6b8c00-2878-4de9-a3ed-abbab1c7485c",
                            "license_plate": "KXN8F65",
                            "device_id": "350424061493514",
                        }
                    ]
                }
            if endpoint == "/herbie-1.1/dash/device-trip":
                return _sample_cobli_trip_payload()
            if endpoint == "/public/v1/devices/350424061493514/telemetry":
                return {
                    "data": {
                        "latitude": -22.517000,
                        "longitude": -41.965000,
                        "speed": 41.5,
                        "ignition_on": True,
                        "heading": 45,
                        "updated_at": "2026-12-23T10:03:00.000Z",
                        "gps_status": "active",
                    }
                }
            raise AssertionError(f"Endpoint inesperado: {endpoint}")

        with patch("app.modules.onibus.cobli_service._cobli_get_json", side_effect=fake_cobli_get):
            live_resp = self.client.get(f"/onibus/viagens/{cod_viagem}/trajeto")
            self.assertEqual(live_resp.status_code, 200, live_resp.text)
            live = live_resp.json()
            self.assertTrue(live["disponivel"])
            self.assertTrue(live["ao_vivo"])
            self.assertEqual(live["status"], "AO_VIVO")
            self.assertEqual(live["cobli_device_id"], "350424061493514")
            # Micro-ruído (<4m) compactado: 4 pontos brutos -> 3 válidos com [lat, lng] invertidos
            self.assertEqual(live["pontos_count"], 3)
            self.assertAlmostEqual(live["pontos"][0]["lat"], -22.527, places=4)
            self.assertAlmostEqual(live["pontos"][0]["lng"], -41.975, places=4)
            self.assertEqual(live["paradas_count"], 1)
            self.assertEqual(live["paradas"][0]["cercas"], ["CD Vilarejo"])
            self.assertEqual(live["paradas"][0]["duracao_seg"], 120)
            self.assertGreater(float(live["distancia_km"]), 1.2)
            self.assertEqual(float(live["velocidade_max_kmh"]), 48.6)
            self.assertTrue(live["posicao_atual"]["ignicao_ligada"])
            self.assertEqual(live["posicao_atual"]["velocidade_kmh"], 41.5)

            # Segunda chamada dentro de 25s usa cache ao vivo (zero novas chamadas Cobli)
            calls_before = len(cobli_calls)
            live_cached = self.client.get(f"/onibus/viagens/{cod_viagem}/trajeto")
            self.assertEqual(live_cached.status_code, 200)
            self.assertEqual(len(cobli_calls), calls_before)

            # 3) Encerra viagem -> agenda sync Cobli em BackgroundTasks sem travar o motorista
            closed = self.client.post(
                "/onibus/terminal/viagens/atual/encerrar",
                headers=ctx["term_headers"],
                json={"token_motorista": drv_tok},
            )
            self.assertEqual(closed.status_code, 200, closed.text)
            self.assertIsNotNone(closed.json()["distancia_km"])
            self.assertGreater(float(closed.json()["distancia_km"]), 1.2)

            # 4) Leitura imediata pós-encerramento usa snapshot salvo (zero novas chamadas Cobli)
            calls_after_close = len(cobli_calls)
            snap_resp = self.client.get(f"/onibus/viagens/{cod_viagem}/trajeto")
            self.assertEqual(snap_resp.status_code, 200, snap_resp.text)
            self.assertEqual(len(cobli_calls), calls_after_close)
            self.assertEqual(snap_resp.json()["status"], "SINCRONIZADO")
            self.assertFalse(snap_resp.json()["ao_vivo"])

            # 5) POST /trajeto/sincronizar exige CSRF, força sync + finaliza e aplica cooldown 429
            no_csrf = self.client.post(f"/onibus/viagens/{cod_viagem}/trajeto/sincronizar")
            self.assertEqual(no_csrf.status_code, 403)

            forced = self.client.post(
                f"/onibus/viagens/{cod_viagem}/trajeto/sincronizar",
                headers=self.csrf_headers,
            )
            self.assertEqual(forced.status_code, 200, forced.text)
            self.assertEqual(forced.json()["status"], "SINCRONIZADO")
            self.assertGreater(len(cobli_calls), calls_after_close)

            # Reenvio imediato bate no cooldown de 20s -> 429
            too_fast = self.client.post(
                f"/onibus/viagens/{cod_viagem}/trajeto/sincronizar",
                headers=self.csrf_headers,
            )
            self.assertEqual(too_fast.status_code, 429)

            # 6) KM real da Cobli já aparece nos KPIs de indicadores!
            ind = self.client.get("/onibus/indicadores").json()
            self.assertGreater(float(ind["km_total"]), 1.2)

        # Vínculo Cobli foi persistido automaticamente no cadastro do veículo
        veiculos = self.client.get("/onibus/veiculos").json()
        self.assertEqual(veiculos[0]["cobli_device_id"], "350424061493514")

    def test_abertura_offline_1a_e_resiliencia_quando_cobli_falha(self):
        ctx = self._seed_bus_terminal_driver()

        # Sync offline 1A sem id_rota, sem sentido e sem GPS
        sync_resp = self.client.post(
            "/onibus/terminal/sincronizar",
            headers=ctx["term_headers"],
            json={
                "itens": [
                    {
                        "tipo": "ABRIR_VIAGEM",
                        "chave_idempotencia": str(uuid4()),
                        "capturado_em": datetime.now(UTC).replace(tzinfo=None).isoformat(),
                        "pin_motorista": "654321",
                    }
                ]
            },
        )
        self.assertEqual(sync_resp.status_code, 200, sync_resp.text)
        self.assertEqual(sync_resp.json()["processados"], 1)

        painel = self.client.get("/onibus/painel").json()
        self.assertEqual(len(painel["viagens_abertas"]), 1)
        cod_viagem = painel["viagens_abertas"][0]["codigo_viagem"]
        self.assertIsNone(painel["viagens_abertas"][0]["sentido"])

        # Se a Cobli falhar (503), trajeto degrada com elegância e encerramento não trava
        with patch(
            "app.modules.onibus.cobli_service._cobli_get_json",
            side_effect=cobli_service.CobliIntegrationError("Cobli retornou HTTP 503."),
        ):
            err_traj = self.client.get(f"/onibus/viagens/{cod_viagem}/trajeto")
            self.assertEqual(err_traj.status_code, 200)
            self.assertFalse(err_traj.json()["disponivel"])
            self.assertEqual(err_traj.json()["status"], "ERRO_COBLI")

            close_g = self.client.post(
                f"/onibus/viagens/{cod_viagem}/encerrar",
                headers=self.csrf_headers,
                json={"motivo": "Fim do expediente com Cobli offline"},
            )
            self.assertEqual(close_g.status_code, 200, close_g.text)

        # Sem permissão ONIBUS:VER -> 403 no trajeto
        self.allowed_permissions = set()
        forbidden = self.client.get(f"/onibus/viagens/{cod_viagem}/trajeto")
        self.assertEqual(forbidden.status_code, 403)

    def test_vincular_cobli_manual_no_cadastro_de_veiculo(self):
        ctx = self._seed_bus_terminal_driver()
        id_veiculo = ctx["bus"]["id_veiculo"]

        def fake_vehicles(endpoint: str, *, params=None):
            self.assertEqual(endpoint, "/public/v1/vehicles")
            return {
                "data": [
                    {
                        "id": "8d6b8c00-2878-4de9-a3ed-abbab1c7485c",
                        "license_plate": "KXN8F65",
                        "device_id": "350424061493514",
                    }
                ]
            }

        with patch("app.modules.onibus.cobli_service._cobli_get_json", side_effect=fake_vehicles):
            resp = self.client.post(
                f"/onibus/veiculos/{id_veiculo}/vincular-cobli",
                headers=self.csrf_headers,
            )
            self.assertEqual(resp.status_code, 200, resp.text)
            body = resp.json()
            self.assertEqual(body["cobli_vehicle_id"], "8d6b8c00-2878-4de9-a3ed-abbab1c7485c")
            self.assertEqual(body["cobli_device_id"], "350424061493514")

        # Ao trocar a placa do veículo, o vínculo antigo é limpo automaticamente
        upd = self.client.patch(
            f"/onibus/veiculos/{id_veiculo}",
            headers=self.csrf_headers,
            json={"placa": "ZZZ9Z99"},
        )
        self.assertEqual(upd.status_code, 200, upd.text)
        self.assertIsNone(upd.json()["cobli_device_id"])

        # Placa inexistente na Cobli -> 404 amigável (após limpar cooldown nos testes)
        cobli_service.reset_caches()
        with patch("app.modules.onibus.cobli_service._cobli_get_json", side_effect=fake_vehicles):
            not_found = self.client.post(
                f"/onibus/veiculos/{id_veiculo}/vincular-cobli",
                headers=self.csrf_headers,
            )
            self.assertEqual(not_found.status_code, 404)

            # Cooldown de 20s no vínculo manual impede abuso imediato -> 429
            too_fast = self.client.post(
                f"/onibus/veiculos/{id_veiculo}/vincular-cobli",
                headers=self.csrf_headers,
            )
            self.assertEqual(too_fast.status_code, 429)

    def test_haversine_descarta_outlier_sem_ancorar_e_parada_nao_duplica_duracao(self):
        base_ms = int(datetime(2026, 12, 23, 10, 0, 0, tzinfo=UTC).timestamp() * 1000)
        raw = {
            "path_geojson": {
                "type": "Feature",
                "geometry": {
                    "type": "LineString",
                    "coordinates": [
                        [0.0, 0.0],  # coordenada nula descartada
                        [-41.975000, -22.527000],  # ponto A válido
                        [-40.000000, -20.000000],  # teleporte > 300 km em 10s (outlier!)
                        [-41.970000, -22.522000],  # ponto B válido (~0.75 km de A)
                    ],
                },
                "properties": {
                    "timestamps": [
                        base_ms - 5_000,
                        base_ms,
                        base_ms + 10_000,
                        base_ms + 90_000,
                    ],
                    "speeds_in_km": [0.0, 10.0, 999.0, 35.0],
                    "stops": [
                        {
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [-41.975, -22.527]},
                            "properties": {
                                "start_time": "2026-12-23T10:00:00.000Z",
                                "duration_in_millis": 180000,
                                "idle_on_duration_in_millis": 120000,
                                "idle_off_duration_in_millis": 60000,
                                "geofences": [{"name": "CD Vilarejo"}],
                            },
                        }
                    ],
                },
            }
        }
        parsed = cobli_service._parse_cobli_device_trip(raw)
        # Apenas ponto A e ponto B sobreviveram (0,0 e teleporte removidos sem quebrar âncora)
        self.assertEqual(len(parsed.points), 2)
        self.assertGreater(float(parsed.distancia_km), 0.6)
        self.assertLess(float(parsed.distancia_km), 1.0)
        # Velocidade absurda (999 km/h) descartada
        self.assertEqual(float(parsed.velocidade_max_kmh), 35.0)
        # duration_in_millis prevalece sobre idle_on + idle_off (não soma 180+180=360)
        self.assertEqual(len(parsed.stops), 1)
        self.assertEqual(parsed.stops[0].duracao_seg, 180)

    def test_snapshot_nao_finaliza_vazio_nem_sobrescreve_trajeto_e_maintenance_finaliza(self):
        ctx = self._seed_bus_terminal_driver()
        drv_tok = self.client.post(
            "/onibus/terminal/motorista-pin",
            headers=ctx["term_headers"],
            json={"pin": "654321"},
        ).json()["token_motorista"]
        opened = self.client.post(
            "/onibus/terminal/viagens",
            headers=ctx["term_headers"],
            json={"token_motorista": drv_tok, "chave_idempotencia": str(uuid4())},
        ).json()
        cod_viagem = opened["codigo_viagem"]

        return_empty = {"value": True}

        def fake_cobli(endpoint: str, *, params=None):
            if endpoint == "/public/v1/vehicles":
                return {
                    "data": [
                        {
                            "id": "veh-1",
                            "license_plate": "KXN8F65",
                            "device_id": "350424061493514",
                        }
                    ]
                }
            if endpoint == "/herbie-1.1/dash/device-trip":
                if return_empty["value"]:
                    return {"path_geojson": {"geometry": {"coordinates": []}, "properties": {}}}
                return _sample_cobli_trip_payload()
            return {"data": {}}

        with patch("app.modules.onibus.cobli_service._cobli_get_json", side_effect=fake_cobli):
            # Fecha com Cobli retornando 0 pontos -> snapshot NÃO fica finalizado=True
            closed = self.client.post(
                "/onibus/terminal/viagens/atual/encerrar",
                headers=ctx["term_headers"],
                json={"token_motorista": drv_tok},
            )
            self.assertEqual(closed.status_code, 200, closed.text)
            self.db.expire_all()
            viagem = repository.get_viagem_by_codigo(self.db, cod_viagem)
            assert viagem is not None
            snap_empty = repository.get_viagem_trajeto(self.db, viagem.id_viagem)
            assert snap_empty is not None
            self.assertFalse(snap_empty.finalizado)
            self.assertEqual(snap_empty.pontos_count, 0)

            # Cobli ingere os pontos; recua iniciada_em/encerrada_em > 3 min e roda maintenance
            return_empty["value"] = False
            now_utc = datetime.now(UTC).replace(tzinfo=None)
            viagem.iniciada_em = now_utc - timedelta(minutes=25)
            viagem.encerrada_em = now_utc - timedelta(minutes=5)
            self.db.commit()

            synced_count = cobli_service.sync_pending_closed_trips_maintenance(self.db)
            self.assertEqual(synced_count, 1)
            self.db.expire_all()
            snap_full = repository.get_viagem_trajeto(self.db, viagem.id_viagem)
            assert snap_full is not None
            self.assertTrue(snap_full.finalizado)
            self.assertEqual(snap_full.pontos_count, 3)

            # Mesmo se Cobli voltar vazia num sync forçado posterior, NÃO sobrescreve pontos salvos
            return_empty["value"] = True
            forced = self.client.post(
                f"/onibus/viagens/{cod_viagem}/trajeto/sincronizar",
                headers=self.csrf_headers,
            )
            self.assertEqual(forced.status_code, 200, forced.text)
            self.assertEqual(forced.json()["pontos_count"], 3)

    def test_cache_negativo_de_placa_nao_martela_catalogo_cobli(self):
        ctx = self._seed_bus_terminal_driver()
        drv_tok = self.client.post(
            "/onibus/terminal/motorista-pin",
            headers=ctx["term_headers"],
            json={"pin": "654321"},
        ).json()["token_motorista"]
        cod_viagem = self.client.post(
            "/onibus/terminal/viagens",
            headers=ctx["term_headers"],
            json={"token_motorista": drv_tok, "chave_idempotencia": str(uuid4())},
        ).json()["codigo_viagem"]

        calls = 0

        def fake_empty_catalog(endpoint: str, *, params=None):
            nonlocal calls
            calls += 1
            return {"data": []}

        with patch(
            "app.modules.onibus.cobli_service._cobli_get_json",
            side_effect=fake_empty_catalog,
        ):
            r1 = self.client.get(f"/onibus/viagens/{cod_viagem}/trajeto")
            self.assertEqual(r1.status_code, 200)
            self.assertEqual(r1.json()["status"], "VEICULO_NAO_VINCULADO")
            self.assertEqual(calls, 1)

            # Segunda consulta imediata respeita cache negativo de 120s (zero novas chamadas Cobli)
            r2 = self.client.get(f"/onibus/viagens/{cod_viagem}/trajeto")
            self.assertEqual(r2.status_code, 200)
            self.assertEqual(r2.json()["status"], "VEICULO_NAO_VINCULADO")
            self.assertEqual(calls, 1)

    def test_config_exige_https_na_url_cobli_em_staging_e_indicadores_limita_366_dias(self):
        with self.assertRaises(ValidationError):
            Settings(
                _env_file=None,
                app_env="staging",
                session_secret="s" * 40,
                onibus_biometria_key="b" * 64,
                cobli_api_base_url="http://api.cobli.co",
            )

        ok_cfg = Settings(
            _env_file=None,
            app_env="staging",
            session_secret="s" * 40,
            onibus_biometria_key="b" * 64,
            cobli_api_base_url="https://api.cobli.co",
        )
        self.assertEqual(ok_cfg.cobli_api_base_url, "https://api.cobli.co")

        resp = self.client.get("/onibus/indicadores?de=2024-01-01&ate=2026-12-23")
        self.assertEqual(resp.status_code, 409)

    def test_cobli_http_transport_retries_204_pagination_telemetry_timeout_and_no_redirects(self):
        # 1) Pool HTTP nunca segue redirects (evita vazamento da cobli-api-key)
        client = cobli_service._get_http_client()
        self.assertFalse(client.follow_redirects)

        # 2) Retry curto em 429 (com Retry-After) e 503, sucesso na 2ª tentativa
        resp_429 = httpx.Response(429, headers={"Retry-After": "0.1"})
        resp_ok = httpx.Response(200, json={"ok": True})
        fake_client = MagicMock()
        fake_client.get.side_effect = [resp_429, resp_ok]

        with (
            patch("app.modules.onibus.cobli_service._get_http_client", return_value=fake_client),
            patch("app.modules.onibus.cobli_service.time.sleep") as mock_sleep,
        ):
            data = cobli_service._cobli_get_json("/public/v1/vehicles")
            self.assertEqual(data, {"ok": True})
            self.assertEqual(fake_client.get.call_count, 2)
            mock_sleep.assert_called_once()

        # 3) HTTP 204 devolve dicionário vazio sem erro
        fake_client_204 = MagicMock()
        fake_client_204.get.return_value = httpx.Response(204)
        with patch(
            "app.modules.onibus.cobli_service._get_http_client",
            return_value=fake_client_204,
        ):
            self.assertEqual(
                cobli_service._cobli_get_json("/herbie-1.1/dash/device-trip"),
                {},
            )

        # 4) /telemetry limita timeout a 4s e faz apenas 1 tentativa (sem retry em 503)
        fake_client_tel = MagicMock()
        fake_client_tel.get.return_value = httpx.Response(503)
        with (
            patch(
                "app.modules.onibus.cobli_service._get_http_client",
                return_value=fake_client_tel,
            ),
            patch("app.modules.onibus.cobli_service.time.sleep") as mock_sleep_tel,
        ):
            with self.assertRaises(cobli_service.CobliIntegrationError):
                cobli_service._cobli_get_json("/public/v1/devices/dev-1/telemetry")
            self.assertEqual(fake_client_tel.get.call_count, 1)
            self.assertLessEqual(fake_client_tel.get.call_args.kwargs["timeout"], 4.0)
            mock_sleep_tel.assert_not_called()

        # 5) Paginação do catálogo de veículos percorre página 1 (200) -> página 2 (1) e para
        page1_rows = [
            {
                "id": f"v-{idx}",
                "license_plate": f"AAA{idx:04d}",
                "device": {"id": f"d-{idx}"},
            }
            for idx in range(200)
        ]
        page2_rows = [
            {
                "id": "v-200",
                "license_plate": "RJV-4E12",
                "device": {"id": "350424061493514"},
            }
        ]
        with patch(
            "app.modules.onibus.cobli_service._cobli_get_json",
            side_effect=[{"data": page1_rows}, {"data": page2_rows}],
        ) as mock_get:
            cobli_service.reset_caches()
            by_plate = cobli_service._fetch_cobli_vehicles_by_plate(force_refresh=True)
            self.assertEqual(mock_get.call_count, 2)
            self.assertIn("RJV4E12", by_plate)
            self.assertEqual(by_plate["RJV4E12"].device_id, "350424061493514")

    def test_cobli_background_sync_triggers_on_close_without_prior_live_get(self):
        ctx = self._seed_bus_terminal_driver()
        drv_tok = self.client.post(
            "/onibus/terminal/motorista-pin",
            headers=ctx["term_headers"],
            json={"pin": "654321"},
        ).json()["token_motorista"]
        cod_viagem = self.client.post(
            "/onibus/terminal/viagens",
            headers=ctx["term_headers"],
            json={"token_motorista": drv_tok, "chave_idempotencia": str(uuid4())},
        ).json()["codigo_viagem"]

        def fake_cobli(endpoint: str, *, params=None):
            if "vehicles" in endpoint:
                return {
                    "data": [
                        {
                            "id": "cobli-bg-veh",
                            "license_plate": "KXN8F65",
                            "device": {"id": "350424061493514"},
                        }
                    ]
                }
            if "device-trip" in endpoint:
                return _sample_cobli_trip_payload()
            return {}

        # Fecha viagem sem nunca ter chamado GET /trajeto antes: BackgroundTasks deve sincronizar
        with patch("app.modules.onibus.cobli_service._cobli_get_json", side_effect=fake_cobli):
            closed = self.client.post(
                "/onibus/terminal/viagens/atual/encerrar",
                headers=ctx["term_headers"],
                json={"token_motorista": drv_tok},
            )
        self.assertEqual(closed.status_code, 200, closed.text)
        self.db.expire_all()
        viagem = repository.get_viagem_by_codigo(self.db, cod_viagem)
        assert viagem is not None
        snap = repository.get_viagem_trajeto(self.db, viagem.id_viagem)
        assert snap is not None
        self.assertEqual(snap.cobli_device_id, "350424061493514")
        self.assertEqual(snap.pontos_count, 3)

    def test_cobli_first_point_outlier_discarded_and_unordered_timestamps_sorted(self):
        from app.modules.onibus.schemas import OnibusTrajetoPonto

        t0 = datetime(2026, 12, 29, 10, 0, 0)
        # 1º ponto corrompido (salto de >1000 km em 10s), e pontos 2/3 fora de ordem cronológica
        raw = [
            OnibusTrajetoPonto(
                lat=-10.000000,
                lng=-50.000000,
                capturado_em=t0,
                velocidade_kmh=0.0,
            ),
            OnibusTrajetoPonto(
                lat=-22.522000,
                lng=-41.970000,
                capturado_em=t0 + timedelta(seconds=90),
                velocidade_kmh=35.0,
            ),
            OnibusTrajetoPonto(
                lat=-22.527000,
                lng=-41.975000,
                capturado_em=t0 + timedelta(seconds=10),
                velocidade_kmh=10.0,
            ),
        ]
        clean, km = cobli_service._sanitize_points_and_distance(raw)
        self.assertEqual(len(clean), 2)
        self.assertAlmostEqual(clean[0].lat, -22.527000, places=5)
        self.assertAlmostEqual(clean[1].lat, -22.522000, places=5)
        self.assertGreater(float(km), 0.5)
        self.assertLess(float(km), 2.0)
