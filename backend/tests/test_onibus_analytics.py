"""Testes de histórico/ações de viagens, indicadores (4.9), métricas técnicas (12.2) e CSV."""

from __future__ import annotations

import base64
from datetime import UTC, datetime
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
from app.core.exceptions import PermissionDeniedError, register_exception_handlers
from app.core.orm import Base
from app.core.security import create_csrf_token
from app.model_registry import CORE_OPERATIONAL_TABLES  # noqa: F401
from app.modules.access_control.service import AuthorizationContext, EffectiveGrant
from app.modules.auth.models import Usuario
from app.modules.auth.schemas import AuthenticatedUser
from app.modules.auth.service import AuthenticatedSession
from app.modules.catalogs.models import Setor
from app.modules.onibus import terminal_service
from app.modules.onibus.models import OnibusEvento, OnibusTentativa, OnibusViagem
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
            username="rh.teste",
            nome_completo="Analista RH",
            ativo=True,
            criado_em=now,
            atualizado_em=now,
        )
    )
    db.commit()
    return engine, db


class OnibusAnalyticsAndTripsTests(TestCase):
    def setUp(self):
        terminal_service.reset_rate_limiters()
        self.engine, self.db = _build_db()
        self.settings = Settings(
            _env_file=None,
            app_env="test",
            session_secret="s" * 40,
            onibus_biometria_key="b" * 64,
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

        self.client.cookies.set(self.settings.session_cookie_name, "session-an")
        self.csrf_headers = {
            "Origin": "http://localhost:5173",
            "X-CSRF-Token": create_csrf_token("session-an", self.settings.session_signing_key),
        }
        self.allowed_permissions = {
            "ONIBUS:VER",
            "ONIBUS:ADMINISTRAR",
            "ONIBUS:REGISTRAR_MANUAL",
            "ONIBUS:EXPORTAR",
        }

        def authorize(_db, *, id_usuario, permission_code):
            if permission_code not in self.allowed_permissions:
                raise PermissionDeniedError("Sem permissão.")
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
            patch(
                "app.api.v1.dependencies.access_control_service.require_permission",
                side_effect=authorize,
            ),
            patch("app.api.v1.dependencies.get_settings", return_value=self.settings),
            patch("app.modules.onibus.service.get_settings", return_value=self.settings),
            patch("app.modules.onibus.terminal_service.get_settings", return_value=self.settings),
            patch("app.modules.onibus.management_service.get_settings", return_value=self.settings),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self.engine.dispose)
        self.addCleanup(self.db.close)

    def _seed_catalogs(self):
        bus = self.client.post(
            "/onibus/veiculos",
            headers=self.csrf_headers,
            json={"nome": "Ônibus 01", "placa": "ABC1D23", "capacidade": 44},
        ).json()
        rota = self.client.post(
            "/onibus/rotas",
            headers=self.csrf_headers,
            json={
                "nome": "=Centro -> CD · 08:00",
                "sentido_padrao": "ENTRADA",
                "horario_previsto": "08:00",
                "distancia_km": "22.5",
            },
        ).json()
        term = self.client.post(
            "/onibus/terminais",
            headers=self.csrf_headers,
            json={"apelido": "Celular 01", "id_veiculo": bus["id_veiculo"]},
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
                "nome_completo": "Carlos Motorista",
                "matricula": "M001",
                "eh_passageiro": False,
                "eh_motorista": True,
            },
        ).json()
        self.client.put(
            f"/onibus/pessoas/{driver['id_pessoa']}/pin",
            headers=self.csrf_headers,
            json={"pin": "123456"},
        )

        p1 = self.client.post(
            "/onibus/pessoas",
            headers=self.csrf_headers,
            json={
                "nome_completo": "Ana Biometria",
                "matricula": "P001",
                "setor_trabalho": "Estoque",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
        ).json()
        self.client.put(
            f"/onibus/pessoas/{p1['id_pessoa']}/biometria",
            headers=self.csrf_headers,
            json={
                "vetores": [_vec(0.1), _vec(0.1), _vec(0.1)],
                "versao_modelo": MODEL_VERSION,
                "qualidade": ["0.95", "0.94", "0.96"],
                "termo_lgpd_versao": "v1.0",
            },
        )
        p2 = self.client.post(
            "/onibus/pessoas",
            headers=self.csrf_headers,
            json={
                "nome_completo": "Bruno Sem Bio",
                "matricula": "P002",
                "setor_trabalho": "Expedição",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
        ).json()
        p3 = self.client.post(
            "/onibus/pessoas",
            headers=self.csrf_headers,
            json={
                "nome_completo": "Carla Recusou",
                "matricula": "P003",
                "setor_trabalho": "RH",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
        ).json()
        self.client.post(
            f"/onibus/pessoas/{p3['id_pessoa']}/biometria/recusa",
            headers=self.csrf_headers,
            json={"termo_lgpd_versao": "v1.0"},
        )

        return {
            "bus": bus,
            "rota": rota,
            "term": term,
            "term_headers": term_headers,
            "driver": driver,
            "p1": p1,
            "p2": p2,
            "p3": p3,
        }

    def test_gestao_viagens_indicadores_metricas_uso_e_csv_auditado(self):
        ctx = self._seed_catalogs()

        # 1) Viagem 1: aberta e encerrada pela GESTAO (sem terminal)
        open_g = self.client.post(
            "/onibus/viagens",
            headers={**self.csrf_headers, "Idempotency-Key": str(uuid4())},
            json={
                "id_veiculo": ctx["bus"]["id_veiculo"],
                "id_rota": ctx["rota"]["id_rota"],
                "sentido": "ENTRADA",
                "id_pessoa_motorista": ctx["driver"]["id_pessoa"],
                "motivo": "Celular em manutenção no TI",
            },
        )
        self.assertEqual(open_g.status_code, 201, open_g.text)
        cod_v1 = open_g.json()["codigo_viagem"]

        # Segunda abertura no mesmo ônibus -> 409
        dup_open = self.client.post(
            "/onibus/viagens",
            headers={**self.csrf_headers, "Idempotency-Key": str(uuid4())},
            json={
                "id_veiculo": ctx["bus"]["id_veiculo"],
                "id_rota": ctx["rota"]["id_rota"],
                "sentido": "ENTRADA",
                "id_pessoa_motorista": ctx["driver"]["id_pessoa"],
                "motivo": "Duplicada",
            },
        )
        self.assertEqual(dup_open.status_code, 409)

        # Registro manual avulso para Bruno Sem Bio (motivo NAO_RECONHECIDO 1ª vez)
        now = datetime.now(UTC).replace(tzinfo=None)
        m1 = self.client.post(
            f"/onibus/viagens/{cod_v1}/registros-manuais",
            headers={**self.csrf_headers, "Idempotency-Key": str(uuid4())},
            json={
                "id_pessoa": ctx["p2"]["id_pessoa"],
                "embarque_em": now.isoformat(),
                "motivo_manual": "NAO_RECONHECIDO",
            },
        )
        self.assertEqual(m1.status_code, 201, m1.text)

        # Encerra Viagem 1 pela gestão
        close_g = self.client.post(
            f"/onibus/viagens/{cod_v1}/encerrar",
            headers=self.csrf_headers,
            json={"motivo": "Fim do trajeto confirmado pela portaria"},
        )
        self.assertEqual(close_g.status_code, 200, close_g.text)
        self.assertEqual(close_g.json()["encerrada_por"], "GESTAO")

        # 2) Viagem 2: aberta pelo terminal, 1 facial (Ana), 1 recusa + manual
        # (Bruno -> 2ª falha -> falha repetida!)
        drv_tok = self.client.post(
            "/onibus/terminal/motorista-pin",
            headers=ctx["term_headers"],
            json={"matricula": "M001", "pin": "123456"},
        ).json()["token_motorista"]
        v2 = self.client.post(
            "/onibus/terminal/viagens",
            headers=ctx["term_headers"],
            json={
                "token_motorista": drv_tok,
                "id_rota": ctx["rota"]["id_rota"],
                "sentido": "ENTRADA",
                "lat": "-22.37",
                "lng": "-41.78",
                "chave_idempotencia": str(uuid4()),
            },
        ).json()
        cod_v2 = v2["codigo_viagem"]

        self.client.post(
            "/onibus/terminal/embarques",
            headers=ctx["term_headers"],
            json={
                "leituras": [_vec(0.1), _vec(0.1)],
                "versao_modelo": MODEL_VERSION,
                "duracao_ms": 1800,
                "evidencia_jpeg": SAMPLE_JPEG_B64,
                "chave_idempotencia": str(uuid4()),
            },
        )
        self.client.post(
            "/onibus/terminal/embarques",
            headers=ctx["term_headers"],
            json={
                "leituras": [_vec(7.5), _vec(7.5)],
                "versao_modelo": MODEL_VERSION,
                "duracao_ms": 2900,
                "evidencia_jpeg": SAMPLE_JPEG_B64,
                "chave_idempotencia": str(uuid4()),
                "gerar_pendencia": True,
            },
        )
        tentativa = self.db.scalar(select(OnibusTentativa))
        assert tentativa is not None
        self.client.post(
            f"/onibus/pendencias/{tentativa.id_tentativa}/registrar",
            headers=self.csrf_headers,
            json={"id_pessoa": ctx["p2"]["id_pessoa"], "motivo_manual": "NAO_RECONHECIDO"},
        )
        # Fecha Viagem 2 pelo terminal
        drv_tok2 = self.client.post(
            "/onibus/terminal/motorista-pin",
            headers=ctx["term_headers"],
            json={"matricula": "M001", "pin": "123456"},
        ).json()["token_motorista"]
        self.client.post(
            "/onibus/terminal/viagens/atual/encerrar",
            headers=ctx["term_headers"],
            json={"token_motorista": drv_tok2},
        )

        # GET /onibus/viagens e GET /onibus/viagens/{codigo}
        v_list = self.client.get("/onibus/viagens?status=ENCERRADA")
        self.assertEqual(v_list.status_code, 200, v_list.text)
        self.assertEqual(v_list.json()["total"], 2)

        v2_detail = self.client.get(f"/onibus/viagens/{cod_v2}")
        self.assertEqual(v2_detail.status_code, 200, v2_detail.text)
        det = v2_detail.json()
        self.assertEqual(len(det["embarques"]), 2)
        self.assertEqual(len(det["tentativas"]), 1)
        self.assertTrue(det["pode_registrar_manual"])

        # GET /onibus/pessoas/uso e /onibus/pessoas/{id}/embarques
        uso = self.client.get("/onibus/pessoas/uso?ordenacao=viagens_desc")
        self.assertEqual(uso.status_code, 200, uso.text)
        self.assertEqual(uso.json()["total"], 2)
        self.assertEqual(uso.json()["items"][0]["matricula"], "P002")  # Bruno teve 2 embarques
        self.assertEqual(uso.json()["items"][0]["total_embarques"], 2)
        self.assertEqual(uso.json()["media_viagens_por_colaborador"], 1.5)

        p2_hist = self.client.get(f"/onibus/pessoas/{ctx['p2']['id_pessoa']}/embarques")
        self.assertEqual(p2_hist.status_code, 200, p2_hist.text)
        self.assertEqual(p2_hist.json()["total"], 2)

        # GET /onibus/indicadores
        ind_resp = self.client.get("/onibus/indicadores")
        self.assertEqual(ind_resp.status_code, 200, ind_resp.text)
        ind = ind_resp.json()
        self.assertEqual(ind["cadastrados"]["total_ativos"], 3)
        self.assertEqual(ind["cadastrados"]["com_biometria"], 1)
        self.assertEqual(ind["cadastrados"]["sem_biometria_pendente"], 1)
        self.assertEqual(ind["cadastrados"]["sem_biometria_recusada"], 1)
        self.assertEqual(len(ind["cadastrados"]["sem_biometria_lista"]), 2)
        self.assertEqual(ind["viagens"]["total_feitas"], 2)
        self.assertEqual(ind["viagens"]["encerradas_gestao"], 1)
        self.assertEqual(ind["viagens"]["encerradas_motorista"], 1)
        self.assertEqual(ind["km_total"], "45.0")
        self.assertEqual(ind["embarques"]["total"], 3)
        self.assertEqual(ind["embarques"]["faciais"], 1)
        self.assertEqual(ind["embarques"]["manuais"], 2)
        self.assertEqual(ind["manuais_sem_biometria"][0]["matricula"], "P002")

        # GET /onibus/metricas/reconhecimento e GET /onibus/tentativas
        met_resp = self.client.get("/onibus/metricas/reconhecimento")
        self.assertEqual(met_resp.status_code, 200, met_resp.text)
        met = met_resp.json()
        self.assertEqual(met["resumo"]["embarques_faciais"], 1)
        self.assertEqual(met["resumo"]["embarques_manuais"], 2)
        self.assertEqual(met["resumo"]["total_recusas"], 1)
        self.assertEqual(met["resumo"]["tempo_medio_ms"], 1800)
        # Bruno teve 2 registros manuais NAO_RECONHECIDO em 2 viagens -> entra em falhas_repetidas!
        self.assertEqual(len(met["falhas_repetidas"]), 1)
        self.assertEqual(met["falhas_repetidas"][0]["matricula"], "P002")
        self.assertEqual(met["falhas_repetidas"][0]["viagens_com_falha"], 2)

        tent_resp = self.client.get("/onibus/tentativas?motivo=NAO_RECONHECIDO")
        self.assertEqual(tent_resp.status_code, 200, tent_resp.text)
        self.assertEqual(tent_resp.json()["total"], 1)

        # CSVs: UTF-8 BOM + ';' + saneamento de '=Centro...' + auditoria EXPORTACAO_CSV
        for path in (
            "/onibus/viagens/export.csv",
            "/onibus/pessoas/uso/export.csv",
            "/onibus/indicadores/export.csv",
        ):
            csv_resp = self.client.get(path)
            self.assertEqual(csv_resp.status_code, 200, csv_resp.text)
            self.assertTrue(csv_resp.content.startswith(b"\xef\xbb\xbf"))
            text = csv_resp.content.decode("utf-8-sig")
            self.assertIn(";", text)
            if "viagens" in path or "indicadores" in path:
                # Formula injection protegida: '=Centro -> CD · 08:00' vira "'=Centro -> CD · 08:00"
                self.assertIn("'=Centro -> CD", text)

        export_events = list(
            self.db.scalars(
                select(OnibusEvento).where(OnibusEvento.tipo_evento == "EXPORTACAO_CSV")
            ).all()
        )
        self.assertEqual(len(export_events), 3)

        # Sem ONIBUS:EXPORTAR -> 403 nos CSVs
        self.allowed_permissions = {"ONIBUS:VER"}
        forbidden_csv = self.client.get("/onibus/indicadores/export.csv")
        self.assertEqual(forbidden_csv.status_code, 403)

    def test_indicadores_drilldown_embarques_e_setor_no_terminal(self):
        ctx = self._seed_catalogs()

        # 1) Viagem aberta no terminal com 1 embarque facial (Ana - Estoque)
        drv_tok = self.client.post(
            "/onibus/terminal/motorista-pin",
            headers=ctx["term_headers"],
            json={"matricula": "M001", "pin": "123456"},
        ).json()["token_motorista"]
        v_term = self.client.post(
            "/onibus/terminal/viagens",
            headers=ctx["term_headers"],
            json={
                "token_motorista": drv_tok,
                "id_rota": ctx["rota"]["id_rota"],
                "sentido": "ENTRADA",
                "lat": "-22.37",
                "lng": "-41.78",
                "chave_idempotencia": str(uuid4()),
            },
        )
        self.assertEqual(v_term.status_code, 201, v_term.text)

        board = self.client.post(
            "/onibus/terminal/embarques",
            headers=ctx["term_headers"],
            json={
                "leituras": [_vec(0.1), _vec(0.1)],
                "versao_modelo": MODEL_VERSION,
                "lat": "-22.37",
                "lng": "-41.78",
                "duracao_ms": 950,
                "chave_idempotencia": str(uuid4()),
            },
        )
        self.assertEqual(board.status_code, 201, board.text)

        # Conferência do motorista deve expor setor_trabalho junto do nome e matrícula
        a_bordo = self.client.get("/onibus/terminal/a-bordo", headers=ctx["term_headers"])
        self.assertEqual(a_bordo.status_code, 200, a_bordo.text)
        a_bordo_items = a_bordo.json()
        self.assertEqual(len(a_bordo_items), 1)
        self.assertEqual(a_bordo_items[0]["nome_completo"], "Ana Biometria")
        self.assertEqual(a_bordo_items[0]["setor_trabalho"], "Estoque")

        # Encerra viagem do terminal
        close_term = self.client.post(
            "/onibus/terminal/viagens/atual/encerrar",
            headers=ctx["term_headers"],
            json={"token_motorista": drv_tok, "lat": "-22.37", "lng": "-41.78"},
        )
        self.assertEqual(close_term.status_code, 200, close_term.text)

        # 2) Viagem aberta pela gestão cuja rota ficou sem vínculo (id_rota = None)
        # com embarque manual (Bruno - Expedição)
        open_no_route = self.client.post(
            "/onibus/viagens",
            headers={**self.csrf_headers, "Idempotency-Key": str(uuid4())},
            json={
                "id_veiculo": ctx["bus"]["id_veiculo"],
                "id_rota": ctx["rota"]["id_rota"],
                "sentido": "SAIDA",
                "id_pessoa_motorista": ctx["driver"]["id_pessoa"],
                "motivo": "Rota extra emergencial",
            },
        )
        self.assertEqual(open_no_route.status_code, 201, open_no_route.text)
        cod_no_route = open_no_route.json()["codigo_viagem"]
        viagem_sem_rota = self.db.scalar(
            select(OnibusViagem).where(OnibusViagem.codigo_viagem == cod_no_route)
        )
        assert viagem_sem_rota is not None
        viagem_sem_rota.id_rota = None
        self.db.commit()

        now = datetime.now(UTC).replace(tzinfo=None)
        manual = self.client.post(
            f"/onibus/viagens/{cod_no_route}/registros-manuais",
            headers={**self.csrf_headers, "Idempotency-Key": str(uuid4())},
            json={
                "id_pessoa": ctx["p2"]["id_pessoa"],
                "embarque_em": now.isoformat(),
                "motivo_manual": "SEM_BIOMETRIA",
            },
        )
        self.assertEqual(manual.status_code, 201, manual.text)

        # Drill-down geral do período retorna ambos (2 embarques, 2 colaboradores distintos)
        all_resp = self.client.get("/onibus/indicadores/embarques")
        self.assertEqual(all_resp.status_code, 200, all_resp.text)
        all_data = all_resp.json()
        self.assertEqual(all_data["total"], 2)
        self.assertEqual(all_data["colaboradores_distintos"], 2)
        self.assertEqual(
            {item["setor_trabalho"] for item in all_data["items"]},
            {"Estoque", "Expedição"},
        )
        self.assertEqual(
            {item["nome_motorista"] for item in all_data["items"]},
            {"Carlos Motorista"},
        )

        # Drill-down por rota específica -> apenas Ana
        by_route = self.client.get(
            f"/onibus/indicadores/embarques?id_rota={ctx['rota']['id_rota']}"
        )
        self.assertEqual(by_route.status_code, 200, by_route.text)
        self.assertEqual(by_route.json()["total"], 1)
        self.assertEqual(by_route.json()["items"][0]["matricula"], "P001")

        # Drill-down por sem_rota=true -> apenas Bruno
        no_route_resp = self.client.get("/onibus/indicadores/embarques?sem_rota=true")
        self.assertEqual(no_route_resp.status_code, 200, no_route_resp.text)
        self.assertEqual(no_route_resp.json()["total"], 1)
        self.assertEqual(no_route_resp.json()["items"][0]["matricula"], "P002")
        self.assertIsNone(no_route_resp.json()["items"][0]["nome_rota"])

        # Busca textual por setor + paginação
        by_sector = self.client.get("/onibus/indicadores/embarques?busca=Expedi")
        self.assertEqual(by_sector.status_code, 200, by_sector.text)
        self.assertEqual(by_sector.json()["total"], 1)
        self.assertEqual(by_sector.json()["items"][0]["nome_completo"], "Bruno Sem Bio")

        page_one = self.client.get("/onibus/indicadores/embarques?limit=1&offset=1")
        self.assertEqual(page_one.status_code, 200, page_one.text)
        self.assertEqual(page_one.json()["total"], 2)
        self.assertEqual(len(page_one.json()["items"]), 1)

        # Conflito ao combinar id_rota + sem_rota=true
        conflict = self.client.get(
            f"/onibus/indicadores/embarques?id_rota={ctx['rota']['id_rota']}&sem_rota=true"
        )
        self.assertEqual(conflict.status_code, 409)

        # Permissão: sem ONIBUS:VER -> 403
        self.allowed_permissions = set()
        forbidden = self.client.get("/onibus/indicadores/embarques")
        self.assertEqual(forbidden.status_code, 403)
