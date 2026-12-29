"""Testes do Painel Agora, Supervisão (pendências/registro manual) e Evidências."""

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
from app.core.exceptions import PermissionDeniedError, register_exception_handlers
from app.core.orm import Base
from app.core.security import create_csrf_token
from app.model_registry import CORE_OPERATIONAL_TABLES  # noqa: F401
from app.modules.access_control.service import AuthorizationContext, EffectiveGrant
from app.modules.auth.models import Usuario
from app.modules.auth.schemas import AuthenticatedUser
from app.modules.auth.service import AuthenticatedSession
from app.modules.catalogs.models import Setor
from app.modules.onibus import management_service, terminal_service
from app.modules.onibus.models import OnibusEvento, OnibusEvidencia, OnibusTentativa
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
    db.add(
        Usuario(
            id_usuario=2,
            username="sup.teste",
            nome_completo="Supervisor Logística",
            ativo=True,
            criado_em=now,
            atualizado_em=now,
        )
    )
    db.commit()
    return engine, db


class OnibusManagementAndSupervisionTests(TestCase):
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

        self.client.cookies.set(self.settings.session_cookie_name, "session-mgmt")
        self.csrf_headers = {
            "Origin": "http://localhost:5173",
            "X-CSRF-Token": create_csrf_token("session-mgmt", self.settings.session_signing_key),
        }

        self.allowed_permissions = {
            "ONIBUS:VER",
            "ONIBUS:ADMINISTRAR",
            "ONIBUS:REGISTRAR_MANUAL",
            "ONIBUS:EXPORTAR",
        }
        self.grant_sector_id = 10

        def authorize(_db, *, id_usuario, permission_code):
            if permission_code not in self.allowed_permissions:
                raise PermissionDeniedError("Sem permissão para esta ação.")
            resource, action = permission_code.split(":", 1)
            return AuthorizationContext(
                id_usuario=id_usuario,
                permission_code=permission_code,
                grants=(
                    EffectiveGrant(
                        permission_code=permission_code,
                        resource_code=resource,
                        action=action,
                        resource_id_setor=self.grant_sector_id,
                        id_perfil=1,
                        codigo_perfil="RH",
                        id_escopo=1,
                        codigo_escopo="RH",
                        tipo_escopo="SETOR",
                        id_setor=self.grant_sector_id,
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

    def _seed_operational_scenario(self):
        veic = self.client.post(
            "/onibus/veiculos",
            headers=self.csrf_headers,
            json={"nome": "Ônibus 01", "placa": "ABC1D23", "capacidade": 44},
        )
        self.assertEqual(veic.status_code, 201, veic.text)
        veiculo_id = veic.json()["id_veiculo"]

        rota = self.client.post(
            "/onibus/rotas",
            headers=self.csrf_headers,
            json={
                "nome": "Macaé -> CD · 08:00",
                "sentido_padrao": "ENTRADA",
                "horario_previsto": "08:00",
                "distancia_km": "24.5",
            },
        )
        self.assertEqual(rota.status_code, 201, rota.text)
        rota_id = rota.json()["id_rota"]

        term = self.client.post(
            "/onibus/terminais",
            headers=self.csrf_headers,
            json={"apelido": "Celular Ônibus 01", "id_veiculo": veiculo_id},
        )
        self.assertEqual(term.status_code, 201, term.text)
        term_id = term.json()["id_terminal"]

        pairing = self.client.post(
            f"/onibus/terminais/{term_id}/codigo-pareamento",
            headers=self.csrf_headers,
        )
        paired = self.client.post(
            "/onibus/terminal/parear",
            json={
                "codigo": pairing.json()["codigo_pareamento"],
                "versao_modelo_facial": MODEL_VERSION,
            },
        )
        term_headers = {"X-Terminal-Token": paired.json()["token_terminal"]}

        # Motorista
        drv = self.client.post(
            "/onibus/pessoas",
            headers=self.csrf_headers,
            json={
                "nome_completo": "Carlos Motorista",
                "matricula": "M001",
                "eh_passageiro": False,
                "eh_motorista": True,
            },
        )
        driver_id = drv.json()["id_pessoa"]
        self.client.put(
            f"/onibus/pessoas/{driver_id}/pin",
            headers=self.csrf_headers,
            json={"pin": "123456"},
        )

        # Passageiro 1 (com biometria)
        p1 = self.client.post(
            "/onibus/pessoas",
            headers=self.csrf_headers,
            json={
                "nome_completo": "Ana Passageira",
                "matricula": "P001",
                "setor_trabalho": "Estoque",
                "eh_passageiro": True,
                "eh_motorista": False,
                "id_rota_habitual": rota_id,
            },
        ).json()["id_pessoa"]
        self.client.put(
            f"/onibus/pessoas/{p1}/biometria",
            headers=self.csrf_headers,
            json={
                "vetores": [_vec(0.1), _vec(0.1), _vec(0.1)],
                "versao_modelo": MODEL_VERSION,
                "qualidade": ["0.92", "0.91", "0.93"],
                "termo_lgpd_versao": "v1.0",
            },
        )

        # Passageiro 2 (sem biometria, mesma rota habitual -> deve sugerir em pendências!)
        p2 = self.client.post(
            "/onibus/pessoas",
            headers=self.csrf_headers,
            json={
                "nome_completo": "Bruno Habitual",
                "matricula": "P002",
                "setor_trabalho": "Expedição",
                "eh_passageiro": True,
                "eh_motorista": False,
                "id_rota_habitual": rota_id,
            },
        ).json()["id_pessoa"]

        # Abre viagem via PIN
        drv_tok = self.client.post(
            "/onibus/terminal/motorista-pin",
            headers=term_headers,
            json={"matricula": "M001", "pin": "123456"},
        ).json()["token_motorista"]
        viagem = self.client.post(
            "/onibus/terminal/viagens",
            headers=term_headers,
            json={
                "token_motorista": drv_tok,
                "id_rota": rota_id,
                "sentido": "ENTRADA",
                "lat": "-22.371",
                "lng": "-41.786",
                "precisao_m": "10.0",
                "chave_idempotencia": str(uuid4()),
            },
        ).json()

        return {
            "veiculo_id": veiculo_id,
            "rota_id": rota_id,
            "term_id": term_id,
            "term_headers": term_headers,
            "driver_id": driver_id,
            "p1": p1,
            "p2": p2,
            "codigo_viagem": viagem["codigo_viagem"],
            "id_viagem": viagem["id_viagem"],
        }

    def test_painel_agora_pendencias_evidencia_e_registro_manual(self):
        ctx = self._seed_operational_scenario()

        # 1 embarque facial válido (Ana)
        ok_board = self.client.post(
            "/onibus/terminal/embarques",
            headers=ctx["term_headers"],
            json={
                "leituras": [_vec(0.1), _vec(0.1)],
                "versao_modelo": MODEL_VERSION,
                "lat": "-22.372",
                "lng": "-41.787",
                "duracao_ms": 1450,
                "evidencia_jpeg": SAMPLE_JPEG_B64,
                "chave_idempotencia": str(uuid4()),
            },
        )
        self.assertEqual(ok_board.status_code, 201, ok_board.text)

        # 1 falha que gera pendência na 3ª tentativa
        fail_board = self.client.post(
            "/onibus/terminal/embarques",
            headers=ctx["term_headers"],
            json={
                "leituras": [_vec(9.9), _vec(9.9)],
                "versao_modelo": MODEL_VERSION,
                "lat": "-22.373",
                "lng": "-41.788",
                "precisao_m": "12.5",
                "duracao_ms": 3200,
                "evidencia_jpeg": SAMPLE_JPEG_B64,
                "chave_idempotencia": str(uuid4()),
                "gerar_pendencia": True,
            },
        )
        self.assertEqual(fail_board.status_code, 422, fail_board.text)

        # GET /onibus/painel mostra viagem aberta, Ana a bordo, terminal online e KPIs do dia
        painel = self.client.get("/onibus/painel")
        self.assertEqual(painel.status_code, 200, painel.text)
        body = painel.json()
        self.assertEqual(body["pendentes_reconhecimento_count"], 1)
        self.assertEqual(body["kpis_dia"]["viagens_abertas"], 1)
        self.assertEqual(body["kpis_dia"]["colaboradores_a_bordo"], 1)
        self.assertEqual(body["kpis_dia"]["embarques_faciais_hoje"], 1)
        self.assertEqual(body["kpis_dia"]["embarques_manuais_hoje"], 0)
        self.assertTrue(body["viagens_abertas"][0]["terminal_online"])
        self.assertEqual(
            body["viagens_abertas"][0]["a_bordo"][0]["nome_completo"], "Ana Passageira"
        )
        self.assertTrue(body["terminais"][0]["online"])

        # Supervisão de outro setor (ex.: 20) é bloqueada com 403 (escopo estrito RH/GLOBAL)
        self.auth = AuthenticatedSession(
            user=AuthenticatedUser(
                id_usuario=2,
                username="sup.teste",
                nome_completo="Supervisor Logística",
            ),
            session_id=2,
        )
        self.grant_sector_id = 20
        blocked_pend = self.client.get("/onibus/pendencias?situacao=PENDENTE")
        self.assertEqual(blocked_pend.status_code, 403)

        # Supervisão no setor RH (10) apenas com ONIBUS:REGISTRAR_MANUAL vê pendências e foto
        self.grant_sector_id = 10
        saved_perms = set(self.allowed_permissions)
        self.allowed_permissions = {"ONIBUS:REGISTRAR_MANUAL"}

        pend_page = self.client.get("/onibus/pendencias?situacao=PENDENTE")
        self.assertEqual(pend_page.status_code, 200, pend_page.text)
        items = pend_page.json()["items"]
        self.assertEqual(len(items), 1)
        pend = items[0]
        self.assertTrue(pend["evidencia_disponivel"])
        self.assertIsNotNone(pend["id_evidencia"])
        # Sugere Ana como CANDIDATO_1 (já embarcada) e Bruno pela rota habitual (ainda não foi)
        self.assertEqual([s["id_pessoa"] for s in pend["sugestoes"]], [ctx["p1"], ctx["p2"]])
        self.assertEqual(
            [s["ja_embarcou_na_viagem"] for s in pend["sugestoes"]],
            [True, False],
        )

        # Visualizar evidência retorna JPEG válido mesmo sem ONIBUS:VER e grava auditoria
        ev_resp = self.client.get(f"/onibus/evidencias/{pend['id_evidencia']}")
        self.assertEqual(ev_resp.status_code, 200)
        self.assertEqual(ev_resp.headers["content-type"], "image/jpeg")
        self.assertEqual(ev_resp.content, SAMPLE_JPEG_BYTES)
        self.assertEqual(ev_resp.headers["cache-control"], "no-store")
        view_evt = self.db.scalar(
            select(OnibusEvento).where(
                OnibusEvento.tipo_evento == "EVIDENCIA_VISUALIZADA",
                OnibusEvento.entidade_id == pend["id_evidencia"],
            )
        )
        self.assertIsNotNone(view_evt)
        self.assertEqual(view_evt.id_usuario_ator, 2)

        # Registrar pendência para Bruno Habitual (herda horário + localização da tentativa)
        reg = self.client.post(
            f"/onibus/pendencias/{pend['id_tentativa']}/registrar",
            headers=self.csrf_headers,
            json={"id_pessoa": ctx["p2"], "motivo_manual": "NAO_RECONHECIDO"},
        )
        self.assertEqual(reg.status_code, 200, reg.text)
        reg_json = reg.json()
        self.assertEqual(reg_json["origem"], "MANUAL_SUPERVISAO")
        self.assertEqual(reg_json["id_tentativa_origem"], pend["id_tentativa"])

        # Re-tentar resolver a mesma pendência -> 409 Conflict
        dup_reg = self.client.post(
            f"/onibus/pendencias/{pend['id_tentativa']}/registrar",
            headers=self.csrf_headers,
            json={"id_pessoa": ctx["p2"], "motivo_manual": "NAO_RECONHECIDO"},
        )
        self.assertEqual(dup_reg.status_code, 409)

        # Volta permissões completas RH para painel Agora -> agora 2 a bordo e 1 manual hoje
        self.allowed_permissions = saved_perms
        painel_after = self.client.get("/onibus/painel").json()
        self.assertEqual(painel_after["pendentes_reconhecimento_count"], 0)
        self.assertEqual(painel_after["kpis_dia"]["colaboradores_a_bordo"], 2)
        self.assertEqual(painel_after["kpis_dia"]["embarques_manuais_hoje"], 1)

    def test_prazo_24h_descarte_registro_avulso_e_permissoes(self):
        ctx = self._seed_operational_scenario()

        # Gera 2 tentativas pendentes
        for _ in range(2):
            self.client.post(
                "/onibus/terminal/embarques",
                headers=ctx["term_headers"],
                json={
                    "leituras": [_vec(8.0), _vec(8.0)],
                    "versao_modelo": MODEL_VERSION,
                    "chave_idempotencia": str(uuid4()),
                    "gerar_pendencia": True,
                },
            )
        attempts = list(
            self.db.scalars(select(OnibusTentativa).order_by(OnibusTentativa.id_tentativa)).all()
        )
        self.assertEqual(len(attempts), 2)

        # Descarta a primeira pendência
        disc = self.client.post(
            f"/onibus/pendencias/{attempts[0].id_tentativa}/descartar",
            headers=self.csrf_headers,
            json={"motivo": "Pessoa conseguiu embarcar na tentativa seguinte"},
        )
        self.assertEqual(disc.status_code, 204, disc.text)
        disc_dup = self.client.post(
            f"/onibus/pendencias/{attempts[0].id_tentativa}/descartar",
            headers=self.csrf_headers,
            json={"motivo": "Repetido"},
        )
        self.assertEqual(disc_dup.status_code, 409)

        # Registro manual avulso dentro da janela da viagem (Ana ainda não embarcou)
        now = datetime.now(UTC).replace(tzinfo=None)
        idem = str(uuid4())
        avulso_headers = {**self.csrf_headers, "Idempotency-Key": idem}
        avulso = self.client.post(
            f"/onibus/viagens/{ctx['codigo_viagem']}/registros-manuais",
            headers=avulso_headers,
            json={
                "id_pessoa": ctx["p1"],
                "embarque_em": now.isoformat(),
                "motivo_manual": "OUTRO",
                "motivo_manual_texto": "Celular sem bateria na subida",
            },
        )
        self.assertEqual(avulso.status_code, 201, avulso.text)
        # Replay idempotente
        replay = self.client.post(
            f"/onibus/viagens/{ctx['codigo_viagem']}/registros-manuais",
            headers=avulso_headers,
            json={
                "id_pessoa": ctx["p1"],
                "embarque_em": now.isoformat(),
                "motivo_manual": "OUTRO",
                "motivo_manual_texto": "Celular sem bateria na subida",
            },
        )
        self.assertEqual(replay.status_code, 201)
        self.assertEqual(replay.json()["codigo_embarque"], avulso.json()["codigo_embarque"])

        # Tentar resolver pendência #2 com Ana (já registrada na viagem) -> 409
        dup_person = self.client.post(
            f"/onibus/pendencias/{attempts[1].id_tentativa}/registrar",
            headers=self.csrf_headers,
            json={"id_pessoa": ctx["p1"], "motivo_manual": "NAO_RECONHECIDO"},
        )
        self.assertEqual(dup_person.status_code, 409)

        # Horário anterior ao início da viagem no avulso -> 409
        past = now - timedelta(hours=2)
        invalid_time = self.client.post(
            f"/onibus/viagens/{ctx['codigo_viagem']}/registros-manuais",
            headers={**self.csrf_headers, "Idempotency-Key": str(uuid4())},
            json={
                "id_pessoa": ctx["p2"],
                "embarque_em": past.isoformat(),
                "motivo_manual": "SEM_BIOMETRIA",
            },
        )
        self.assertEqual(invalid_time.status_code, 409)

        # Simula viagem encerrada há 25h -> pendência #2 vence automaticamente e avulso é bloqueado
        from app.modules.onibus.models import OnibusViagem

        viagem_row = self.db.get(OnibusViagem, ctx["id_viagem"])
        assert viagem_row is not None
        viagem_row.iniciada_em = now - timedelta(hours=26)
        viagem_row.encerrada_em = now - timedelta(hours=25)
        viagem_row.encerrada_por = "MOTORISTA"
        self.db.commit()

        expired_reg = self.client.post(
            f"/onibus/pendencias/{attempts[1].id_tentativa}/registrar",
            headers=self.csrf_headers,
            json={"id_pessoa": ctx["p2"], "motivo_manual": "NAO_RECONHECIDO"},
        )
        self.assertEqual(expired_reg.status_code, 409)
        self.db.refresh(attempts[1])
        self.assertEqual(attempts[1].situacao, "VENCIDA")

        expired_manual = self.client.post(
            f"/onibus/viagens/{ctx['codigo_viagem']}/registros-manuais",
            headers={**self.csrf_headers, "Idempotency-Key": str(uuid4())},
            json={
                "id_pessoa": ctx["p2"],
                "embarque_em": (now - timedelta(hours=25, minutes=30)).isoformat(),
                "motivo_manual": "SEM_BIOMETRIA",
            },
        )
        self.assertEqual(expired_manual.status_code, 409)

        # Evidência expirada -> 404
        ev = OnibusEvidencia(
            capturada_em=now - timedelta(days=16),
            expira_em=now - timedelta(days=1),
            id_terminal=ctx["term_id"],
            imagem=b"dummy",
            tamanho_bytes=5,
        )
        self.db.add(ev)
        self.db.commit()
        ev_expired = self.client.get(f"/onibus/evidencias/{ev.id_evidencia}")
        self.assertEqual(ev_expired.status_code, 404)

        # Sem ONIBUS:REGISTRAR_MANUAL -> 403
        self.allowed_permissions = {"ONIBUS:VER"}
        forbidden = self.client.post(
            f"/onibus/pendencias/{attempts[1].id_tentativa}/descartar",
            headers=self.csrf_headers,
            json={"motivo": "Teste sem permissão"},
        )
        self.assertEqual(forbidden.status_code, 403)
