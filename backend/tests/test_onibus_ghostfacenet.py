"""Testes do pipeline GhostFaceNet 512D (ONNX), endpoints por imagem e cadastro offline."""

from __future__ import annotations

import base64
import io
import math
from datetime import UTC, datetime, timedelta
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

import numpy as np
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.v1.dependencies import get_current_auth_context
from app.core.config import Settings
from app.core.database import get_db
from app.core.exceptions import register_exception_handlers
from app.core.orm import Base
from app.core.security import create_csrf_token
from app.model_registry import CORE_OPERATIONAL_TABLES
from app.modules.access_control.service import AuthorizationContext, EffectiveGrant
from app.modules.auth.models import Usuario
from app.modules.auth.schemas import AuthenticatedUser
from app.modules.auth.service import AuthenticatedSession
from app.modules.catalogs.models import Setor
from app.modules.onibus import face_extractor, terminal_service
from app.modules.onibus.crypto import (
    FACE_VECTOR_DIMENSIONS,
    MIN_CIPHERTEXT_BYTES,
    decrypt_evidence_jpeg,
    decrypt_face_vector,
    encrypt_face_vector,
)
from app.modules.onibus.face_matching import (
    FaceCandidate,
    cosine_distance,
    match_two_readings,
    validate_enrollment_self_consistency,
)
from app.modules.onibus.models import (
    OnibusEmbarque,
    OnibusEvento,
    OnibusEvidencia,
    OnibusPessoa,
    OnibusTemplateFacial,
    OnibusTentativa,
)
from app.modules.onibus.router import router as onibus_router

MODEL_512D = "ghostfacenet-512d-v1"
EXPECTED_ENCRYPTED_512D_BYTES = MIN_CIPHERTEXT_BYTES + FACE_VECTOR_DIMENSIONS * 4
_REGISTERED_TABLES = CORE_OPERATIONAL_TABLES


def _unit_vec_512(angle_rad: float, plane_offset: int = 0) -> tuple[float, ...]:
    """Cria vetor unitário 512D controlando o ângulo exato para testes de cosseno."""
    values = [0.0] * 512
    values[plane_offset] = math.cos(angle_rad)
    values[plane_offset + 1] = math.sin(angle_rad)
    return tuple(values)


def _make_jpeg_b64(color: tuple[int, int, int], size: tuple[int, int] = (128, 128)) -> str:
    """Gera uma imagem JPEG válida em base64 (em memória, sem tocar no disco)."""
    img = Image.new("RGB", size, color=color)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=85)
    img.close()
    return base64.b64encode(buf.getvalue()).decode("ascii")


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
    now = datetime(2026, 12, 9, 8, 0, 0)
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


class GhostFaceNetUnitTests(TestCase):
    """Testes unitários do extrator ONNX, criptografia 512D e matching por cosseno."""

    def test_crypto_512d_roundtrip_and_encrypted_size(self) -> None:
        key = bytes.fromhex("ab" * 32)
        vec = _unit_vec_512(0.35, plane_offset=4)
        blob = encrypt_face_vector(vec, key)
        self.assertEqual(len(blob), EXPECTED_ENCRYPTED_512D_BYTES)
        self.assertEqual(len(blob), 2077)
        restored = decrypt_face_vector(blob, key)
        self.assertEqual(len(restored), 512)
        self.assertAlmostEqual(restored[4], vec[4], places=5)
        self.assertAlmostEqual(restored[5], vec[5], places=5)

    def test_cosine_distance_and_512d_matching(self) -> None:
        alice_v1 = _unit_vec_512(0.0, plane_offset=0)
        alice_v2 = _unit_vec_512(0.15, plane_offset=0)
        bruno_v1 = _unit_vec_512(1.40, plane_offset=0)
        candidates = [
            FaceCandidate(1, "Alice 512D", "A-01", (alice_v1, alice_v2)),
            FaceCandidate(2, "Bruno 512D", "B-02", (bruno_v1,)),
        ]

        self.assertAlmostEqual(cosine_distance(alice_v1, alice_v1), 0.0, places=6)
        self.assertAlmostEqual(cosine_distance(alice_v1, _unit_vec_512(math.pi / 2)), 1.0, places=6)

        ok = match_two_readings(
            [_unit_vec_512(0.08), _unit_vec_512(0.12)],
            candidates,
            threshold=0.55,
            margin=0.08,
        )
        self.assertEqual(ok.status, "RECONHECIDO")
        assert ok.pessoa is not None
        self.assertEqual(ok.pessoa.id_pessoa, 1)

        # Vetor no plano ortogonal (dimensões 10-11) -> distância de cosseno 1.0 > 0.55
        unknown = match_two_readings(
            [_unit_vec_512(0.0, plane_offset=10), _unit_vec_512(0.05, plane_offset=10)],
            candidates,
            threshold=0.55,
            margin=0.08,
        )
        self.assertEqual(unknown.status, "NAO_RECONHECIDO")

        # Ponto intermediário entre Alice (0.15 rad) e Bruno (1.40 rad): ~0.775 rad -> margem ~0
        ambiguous = match_two_readings(
            [_unit_vec_512(0.775), _unit_vec_512(0.775)],
            candidates,
            threshold=0.55,
            margin=0.08,
        )
        self.assertEqual(ambiguous.status, "AMBIGUO")

    def test_enrollment_self_consistency_accepts_close_and_rejects_divergent(self) -> None:
        # 3 poses próximas (mesma pessoa): passa sem erro
        validate_enrollment_self_consistency(
            [_unit_vec_512(0.0), _unit_vec_512(0.25), _unit_vec_512(-0.25)]
        )
        # 3ª pose de outra pessoa (vetor ortogonal, dist=1.0 > 0.68): bloqueia
        with self.assertRaises(ValueError):
            validate_enrollment_self_consistency(
                [_unit_vec_512(0.0), _unit_vec_512(0.1), _unit_vec_512(0.0, plane_offset=20)]
            )

    def test_onnx_real_sessions_and_primary_face_guards(self) -> None:
        # 1) GhostFaceNet real gera embedding 512D L2-normalizado a partir de recorte 112x112
        sample_img = Image.new("RGB", (112, 112), color=(140, 120, 110))
        try:
            embedding = face_extractor.extract_embedding_from_aligned_112(sample_img)
        finally:
            sample_img.close()
        self.assertEqual(len(embedding), 512)
        norm = math.sqrt(sum(v * v for v in embedding))
        self.assertAlmostEqual(norm, 1.0, places=4)

        # 2) YuNet real recusa imagem lisa sem rosto
        blank_b64 = _make_jpeg_b64((200, 200, 200))
        with self.assertRaises(face_extractor.FaceExtractionError):
            face_extractor.extract_face_embedding_from_base64(blank_b64)

        # 3) Proteção contra múltiplos rostos próximos vs. passante distante no corredor
        dummy_kps = np.zeros((5, 2), dtype=np.float64)
        primary = face_extractor.DetectedFace(100, 100, 300, 300, 0.96, dummy_kps)  # area 40.000
        distant_passerby = face_extractor.DetectedFace(10, 10, 60, 60, 0.80, dummy_kps)  # area 2500
        selected = face_extractor._select_primary_face([distant_passerby, primary])
        self.assertEqual(selected, primary)

        competing = face_extractor.DetectedFace(310, 100, 470, 260, 0.90, dummy_kps)  # area 25.600
        with self.assertRaises(face_extractor.FaceExtractionError):
            face_extractor._select_primary_face([primary, competing])


class OnibusGhostFaceNetIntegrationTests(TestCase):
    """Testes integrados dos fluxos por imagem (Portal RH, Terminal Online e Fila Offline)."""

    def setUp(self) -> None:
        terminal_service.reset_rate_limiters()
        self.engine, self.db = _build_db()
        self.settings = Settings(
            _env_file=None,
            app_env="test",
            session_secret="s" * 40,
            onibus_biometria_key="c" * 64,
            onibus_versao_modelo_facial=MODEL_512D,
            onibus_limiar_facial=0.55,
            onibus_margem_facial=0.08,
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

        self.client.cookies.set(self.settings.session_cookie_name, "session-gfn")
        self.rh_headers = {
            "Origin": "http://localhost:5173",
            "X-CSRF-Token": create_csrf_token("session-gfn", self.settings.session_signing_key),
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

        # Mapa determinístico de imagens JPEG reais -> vetores 512D para testar fluxos HTTP
        self.img_driver_1 = _make_jpeg_b64((20, 40, 200))
        self.img_driver_2 = _make_jpeg_b64((25, 45, 205))
        self.img_driver_3 = _make_jpeg_b64((30, 50, 210))
        self.img_pass_1 = _make_jpeg_b64((200, 40, 30))
        self.img_pass_2 = _make_jpeg_b64((205, 45, 35))
        self.img_pass_3 = _make_jpeg_b64((210, 50, 40))
        self.img_other_1 = _make_jpeg_b64((30, 190, 60))
        self.img_bad_blur = _make_jpeg_b64((10, 10, 10))

        self.fake_embeddings: dict[str, face_extractor.ExtractedFace] = {
            self.img_driver_1: face_extractor.ExtractedFace(_unit_vec_512(0.0, 0), 0.962, 0.42),
            self.img_driver_2: face_extractor.ExtractedFace(_unit_vec_512(0.08, 0), 0.951, 0.41),
            self.img_driver_3: face_extractor.ExtractedFace(_unit_vec_512(-0.07, 0), 0.944, 0.40),
            self.img_pass_1: face_extractor.ExtractedFace(_unit_vec_512(0.0, 4), 0.971, 0.45),
            self.img_pass_2: face_extractor.ExtractedFace(_unit_vec_512(0.10, 4), 0.960, 0.44),
            self.img_pass_3: face_extractor.ExtractedFace(_unit_vec_512(-0.09, 4), 0.955, 0.43),
            self.img_other_1: face_extractor.ExtractedFace(_unit_vec_512(0.0, 12), 0.930, 0.39),
        }

        def fake_extract(raw_b64: str) -> face_extractor.ExtractedFace:
            cleaned = raw_b64.strip()
            if cleaned == self.img_bad_blur:
                raise face_extractor.FaceExtractionError("Nenhum rosto nítido foi encontrado.")
            found = self.fake_embeddings.get(cleaned)
            if found is None:
                raise face_extractor.FaceExtractionError("Imagem não reconhecida no fixture.")
            return found

        patches = [
            patch(
                "app.api.v1.dependencies.access_control_service.require_permission",
                side_effect=authorize,
            ),
            patch("app.api.v1.dependencies.get_settings", return_value=self.settings),
            patch("app.modules.onibus.service.get_settings", return_value=self.settings),
            patch("app.modules.onibus.terminal_service.get_settings", return_value=self.settings),
            patch(
                "app.modules.onibus.face_extractor.extract_face_embedding_from_base64",
                side_effect=fake_extract,
            ),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

        # Semeia infraestrutura básica: 1 ônibus, 1 rota, 1 terminal, 1 terminal reserva e PIN univ.
        self.bus = self.client.post(
            "/onibus/veiculos",
            json={"nome": "Ônibus GFN 01", "placa": "GFN1A23", "capacidade": 44},
            headers=self.rh_headers,
        ).json()
        self.rota = self.client.post(
            "/onibus/rotas",
            json={
                "nome": "Garagem → CD · 06:00",
                "sentido_padrao": "ENTRADA",
                "horario_previsto": "06:00",
                "distancia_km": "22.0",
            },
            headers=self.rh_headers,
        ).json()
        self.terminal = self.client.post(
            "/onibus/terminais",
            json={"apelido": "Celular GFN 01", "id_veiculo": self.bus["id_veiculo"]},
            headers=self.rh_headers,
        ).json()
        self.reserve_terminal = self.client.post(
            "/onibus/terminais",
            json={"apelido": "Celular Reserva RH", "id_veiculo": None},
            headers=self.rh_headers,
        ).json()
        self.client.put(
            "/onibus/config/pin-cadastro-motorista",
            json={"pin": "778899"},
            headers=self.rh_headers,
        )

    def tearDown(self) -> None:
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
            json={"codigo": code, "versao_modelo_facial": MODEL_512D},
        )
        self.assertEqual(paired.status_code, 200, paired.text)
        return {"X-Terminal-Token": paired.json()["token_terminal"]}

    def test_portal_rh_biometry_upsert_and_test_with_imagens_base64(self) -> None:
        person = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Helena Portal",
                "matricula": "RH-512",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.rh_headers,
        ).json()
        pid = person["id_pessoa"]

        # Nem imagens nem vetores -> 422
        empty = self.client.put(
            f"/onibus/pessoas/{pid}/biometria",
            json={"versao_modelo": MODEL_512D, "termo_lgpd_versao": "v1.0"},
            headers=self.rh_headers,
        )
        self.assertEqual(empty.status_code, 422)

        # Poses divergentes (2 de passageiro + 1 de outra pessoa) -> 422 divergentes
        divergent = self.client.put(
            f"/onibus/pessoas/{pid}/biometria",
            json={
                "imagens_base64": [self.img_pass_1, self.img_pass_2, self.img_other_1],
                "versao_modelo": MODEL_512D,
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.rh_headers,
        )
        self.assertEqual(divergent.status_code, 422)
        self.assertEqual(divergent.json()["error"]["code"], "amostras_faciais_divergentes")

        # Imagem sem rosto -> 422 extracao_facial_falhou
        blurry = self.client.put(
            f"/onibus/pessoas/{pid}/biometria",
            json={
                "imagens_base64": [self.img_pass_1, self.img_bad_blur, self.img_pass_3],
                "versao_modelo": MODEL_512D,
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.rh_headers,
        )
        self.assertEqual(blurry.status_code, 422)
        self.assertEqual(blurry.json()["error"]["code"], "extracao_facial_falhou")

        # Cadastro válido via imagens_base64 (sem precisar enviar qualidade manual)
        enrolled = self.client.put(
            f"/onibus/pessoas/{pid}/biometria",
            json={
                "imagens_base64": [self.img_pass_1, self.img_pass_2, self.img_pass_3],
                "versao_modelo": MODEL_512D,
                "termo_lgpd_versao": "v2.0",
            },
            headers=self.rh_headers,
        )
        self.assertEqual(enrolled.status_code, 200, enrolled.text)
        self.assertEqual(enrolled.json()["quantidade_templates"], 3)
        self.assertEqual(enrolled.json()["biometria_situacao"], "CADASTRADA")

        stored = self.db.scalars(
            select(OnibusTemplateFacial).where(OnibusTemplateFacial.id_pessoa == pid)
        ).all()
        self.assertEqual(len(stored), 3)
        self.assertTrue(all(len(row.vetor) == EXPECTED_ENCRYPTED_512D_BYTES for row in stored))
        self.assertEqual(str(stored[0].qualidade), "0.971")

        # Teste imediato 1:N também via imagens_base64
        tested = self.client.post(
            f"/onibus/pessoas/{pid}/biometria/testar",
            json={
                "imagens_base64": [self.img_pass_1, self.img_pass_2],
                "versao_modelo": MODEL_512D,
            },
            headers=self.rh_headers,
        )
        self.assertEqual(tested.status_code, 200, tested.text)
        self.assertTrue(tested.json()["corresponde_a_pessoa"])
        self.assertEqual(tested.json()["status"], "RECONHECIDO")

        event_row = self.db.scalars(
            select(OnibusEvento).where(
                OnibusEvento.entidade_id == pid,
                OnibusEvento.tipo_evento == "BIOMETRIA_CADASTRADA",
            )
        ).first()
        assert event_row is not None
        assert event_row.detalhes is not None
        self.assertEqual(event_row.detalhes["origem_extracao"], "SERVIDOR_ONNX")

    def test_terminal_online_image_flows_and_auto_evidence_reuse(self) -> None:
        term_headers = self._pair()

        # 1) Cadastra motorista online via PIN universal + imagens_base64
        auth_resp = self.client.post(
            "/onibus/terminal/cadastro-motorista/autorizar",
            json={"pin": "778899"},
            headers=term_headers,
        )
        self.assertEqual(auth_resp.status_code, 200, auth_resp.text)
        auth_token = auth_resp.json()["token_autorizacao"]

        reg_driver = self.client.post(
            "/onibus/terminal/motoristas",
            json={
                "token_autorizacao": auth_token,
                "nome_completo": "Marcos Motorista",
                "imagens_base64": [self.img_driver_1, self.img_driver_2, self.img_driver_3],
                "versao_modelo": MODEL_512D,
                "pin": "554433",
                "eh_passageiro": False,
                "termo_lgpd_versao": "v1.0",
            },
            headers=term_headers,
        )
        self.assertEqual(reg_driver.status_code, 201, reg_driver.text)
        self.assertTrue(reg_driver.json()["possui_pin"])

        # 2) Identifica o motorista via imagens_base64
        ident = self.client.post(
            "/onibus/terminal/identificar-motorista",
            json={
                "imagens_base64": [self.img_driver_1, self.img_driver_2],
                "versao_modelo": MODEL_512D,
            },
            headers=term_headers,
        )
        self.assertEqual(ident.status_code, 200, ident.text)
        self.assertTrue(ident.json()["reconhecido"])
        driver_token = ident.json()["token_motorista"]

        # 3) Passageira cadastrada via Portal RH com biometria 512D
        p_resp = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Lucia Passageira",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.rh_headers,
        )
        self.assertEqual(p_resp.status_code, 201, p_resp.text)
        reg_pass = self.client.put(
            f"/onibus/pessoas/{p_resp.json()['id_pessoa']}/biometria",
            json={
                "imagens_base64": [self.img_pass_1, self.img_pass_2, self.img_pass_3],
                "versao_modelo": MODEL_512D,
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.rh_headers,
        )
        self.assertEqual(reg_pass.status_code, 200, reg_pass.text)

        # 4) Abre viagem e embarca passageira enviando APENAS imagens_base64 (sem evidencia_jpeg)
        opened = self.client.post(
            "/onibus/terminal/viagens",
            json={
                "token_motorista": driver_token,
                "id_rota": self.rota["id_rota"],
                "sentido": "ENTRADA",
                "lat": "-22.370000",
                "lng": "-41.780000",
                "chave_idempotencia": str(uuid4()),
            },
            headers=term_headers,
        )
        self.assertEqual(opened.status_code, 201, opened.text)

        boarded = self.client.post(
            "/onibus/terminal/embarques",
            json={
                "imagens_base64": [self.img_pass_1, self.img_pass_2],
                "versao_modelo": MODEL_512D,
                "chave_idempotencia": str(uuid4()),
            },
            headers=term_headers,
        )
        self.assertEqual(boarded.status_code, 201, boarded.text)
        self.assertEqual(boarded.json()["nome_completo"], "Lucia Passageira")

        # Confirma reaproveitamento automático de imagens_base64[0] como evidência criptografada
        evid = self.db.scalars(select(OnibusEvidencia)).first()
        assert evid is not None
        decrypted_jpg = decrypt_evidence_jpeg(evid.imagem, self.settings.onibus_biometria_key_bytes)
        self.assertEqual(decrypted_jpg, base64.b64decode(self.img_pass_1))

    def test_offline_sync_full_garage_chain_idempotency_and_failure_isolation(self) -> None:
        term_headers = self._pair()
        base_time = datetime.now(UTC).replace(tzinfo=None, microsecond=0) - timedelta(minutes=25)

        driver_key = str(uuid4())
        pass_key = str(uuid4())
        trip_key = str(uuid4())
        board_ok_key = str(uuid4())
        board_blur_key = str(uuid4())
        close_key = str(uuid4())

        # Passageira já cadastrada previamente pelo RH (terminal não cadastra passageiros)
        p_resp = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Maria Embarque",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.rh_headers,
        )
        self.assertEqual(p_resp.status_code, 201, p_resp.text)
        pass_id = p_resp.json()["id_pessoa"]
        bio_resp = self.client.put(
            f"/onibus/pessoas/{pass_id}/biometria",
            json={
                "imagens_base64": [self.img_pass_1, self.img_pass_2, self.img_pass_3],
                "versao_modelo": MODEL_512D,
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.rh_headers,
        )
        self.assertEqual(bio_resp.status_code, 200, bio_resp.text)

        # Fluxo completo feito 100% offline na garagem e sincronizado em um único lote cronológico:
        # 1) Cadastra motorista -> 2) Item legado CADASTRAR_PASSAGEIRO (recusado sem travar lote)
        # -> 3) Abre viagem -> 4) Embarca passageira -> 5) Embarque borrado vira pendência
        # -> 6) Encerra viagem
        batch = {
            "itens": [
                {
                    "tipo": "CADASTRAR_MOTORISTA",
                    "chave_idempotencia": driver_key,
                    "capturado_em": base_time.isoformat() + "Z",
                    "nome_completo": "João Garagem",
                    "imagens_base64": [self.img_driver_1, self.img_driver_2, self.img_driver_3],
                    "versao_modelo": MODEL_512D,
                    "pin_universal_cadastro": "778899",
                    "pin_novo_motorista": "612345",
                    "eh_passageiro": False,
                    "termo_lgpd_versao": "v1.0",
                },
                {
                    "tipo": "CADASTRAR_PASSAGEIRO",
                    "chave_idempotencia": pass_key,
                    "capturado_em": (base_time + timedelta(minutes=1)).isoformat() + "Z",
                    "nome_completo": "Bloqueado Terminal",
                    "imagens_base64": [self.img_other_1, self.img_other_1, self.img_other_1],
                    "imagens_motorista_base64": [self.img_driver_1, self.img_driver_2],
                    "versao_modelo": MODEL_512D,
                    "termo_lgpd_versao": "v1.0",
                },
                {
                    "tipo": "ABRIR_VIAGEM",
                    "chave_idempotencia": trip_key,
                    "capturado_em": (base_time + timedelta(minutes=2)).isoformat() + "Z",
                    "imagens_base64": [self.img_driver_1, self.img_driver_2],
                    "versao_modelo": MODEL_512D,
                    "id_rota": self.rota["id_rota"],
                    "sentido": "ENTRADA",
                    "lat": "-22.370000",
                    "lng": "-41.780000",
                },
                {
                    "tipo": "EMBARQUE",
                    "chave_idempotencia": board_ok_key,
                    "capturado_em": (base_time + timedelta(minutes=3)).isoformat() + "Z",
                    "imagens_base64": [self.img_pass_1, self.img_pass_2],
                    "versao_modelo": MODEL_512D,
                },
                {
                    "tipo": "EMBARQUE",
                    "chave_idempotencia": board_blur_key,
                    "capturado_em": (base_time + timedelta(minutes=4)).isoformat() + "Z",
                    "imagens_base64": [self.img_bad_blur, self.img_bad_blur],
                    "versao_modelo": MODEL_512D,
                },
                {
                    "tipo": "ENCERRAR_VIAGEM",
                    "chave_idempotencia": close_key,
                    "capturado_em": (base_time + timedelta(minutes=10)).isoformat() + "Z",
                    "imagens_base64": [self.img_driver_1, self.img_driver_2],
                    "versao_modelo": MODEL_512D,
                    "lat": "-22.360000",
                    "lng": "-41.770000",
                },
            ]
        }

        resp = self.client.post("/onibus/terminal/sincronizar", json=batch, headers=term_headers)
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(body["processados"], 4)
        self.assertEqual(body["ja_processados"], 0)
        self.assertEqual(body["recusados"], 2)

        self.assertEqual(body["itens"][0]["status"], "PROCESSADO")
        self.assertTrue(body["itens"][0]["matricula"].startswith("ONB-"))
        self.assertEqual(body["itens"][1]["status"], "RECUSADO")
        self.assertEqual(
            body["itens"][1]["codigo_erro"],
            "cadastro_passageiro_terminal_desativado",
        )
        self.assertEqual(body["itens"][2]["status"], "PROCESSADO")
        self.assertEqual(body["itens"][3]["status"], "PROCESSADO")
        self.assertEqual(body["itens"][4]["status"], "RECUSADO")
        self.assertEqual(body["itens"][4]["codigo_erro"], "extracao_facial_falhou")
        self.assertEqual(body["itens"][5]["status"], "PROCESSADO")

        # Confirma motorista gravado (codigo_pessoa == chave_idempotencia) e bloqueado não salvo
        driver_row = self.db.scalars(
            select(OnibusPessoa).where(OnibusPessoa.codigo_pessoa == driver_key)
        ).first()
        blocked_row = self.db.scalars(
            select(OnibusPessoa).where(OnibusPessoa.codigo_pessoa == pass_key)
        ).first()
        assert driver_row is not None
        self.assertTrue(driver_row.eh_motorista)
        self.assertIsNone(blocked_row)

        # Confirma embarque gravado + evidência reaproveitada + tentativa PENDENTE para foto borrada
        embs = self.db.scalars(select(OnibusEmbarque)).all()
        self.assertEqual(len(embs), 1)
        self.assertEqual(embs[0].id_pessoa, pass_id)
        self.assertIsNotNone(embs[0].id_evidencia)

        pend = self.db.scalars(
            select(OnibusTentativa).where(OnibusTentativa.situacao == "PENDENTE")
        ).all()
        self.assertEqual(len(pend), 1)
        self.assertEqual(pend[0].motivo, "NAO_RECONHECIDO")
        self.assertIsNotNone(pend[0].id_evidencia)

        # Reenvio idempotente dos itens válidos devolve 3 JA_PROCESSADO sem duplicar nada
        retry = self.client.post(
            "/onibus/terminal/sincronizar",
            json={"itens": [batch["itens"][0], batch["itens"][2], batch["itens"][3]]},
            headers=term_headers,
        )
        self.assertEqual(retry.status_code, 200, retry.text)
        self.assertEqual(retry.json()["ja_processados"], 3)
        self.assertEqual(retry.json()["processados"], 0)

        # Terminal reserva (id_veiculo=None) também consegue sincronizar cadastro offline,
        # e PIN universal inválido sofre rate limit após 3 falhas
        reserve_headers = self._pair(self.reserve_terminal["id_terminal"])
        bad_batch = {
            "itens": [
                {
                    "tipo": "CADASTRAR_MOTORISTA",
                    "chave_idempotencia": str(uuid4()),
                    "capturado_em": base_time.isoformat() + "Z",
                    "nome_completo": "Tentativa Invasao",
                    "imagens_base64": [self.img_other_1, self.img_other_1, self.img_other_1],
                    "versao_modelo": MODEL_512D,
                    "pin_universal_cadastro": "000000",
                }
                for _ in range(4)
            ]
        }
        bad_resp = self.client.post(
            "/onibus/terminal/sincronizar",
            json=bad_batch,
            headers=reserve_headers,
        )
        self.assertEqual(bad_resp.status_code, 200, bad_resp.text)
        codes = [it["codigo_erro"] for it in bad_resp.json()["itens"]]
        self.assertEqual(
            codes,
            [
                "pin_universal_invalido",
                "pin_universal_invalido",
                "pin_universal_invalido",
                "too_many_requests",
            ],
        )

    def test_online_boarding_extraction_failure_creates_pending_without_orphan_evidence(
        self,
    ) -> None:
        term_headers = self._pair()

        # Cadastra motorista e passageiro com biometria 512D
        auth_drv = self.client.post(
            "/onibus/terminal/cadastro-motorista/autorizar",
            json={"pin": "778899"},
            headers=term_headers,
        ).json()
        self.client.post(
            "/onibus/terminal/motoristas",
            json={
                "token_autorizacao": auth_drv["token_autorizacao"],
                "nome_completo": "Motorista Regressao",
                "imagens_base64": [self.img_driver_1, self.img_driver_2, self.img_driver_3],
                "versao_modelo": MODEL_512D,
            },
            headers=term_headers,
        )
        driver_auth = self.client.post(
            "/onibus/terminal/identificar-motorista",
            json={
                "imagens_base64": [self.img_driver_1, self.img_driver_2],
                "versao_modelo": MODEL_512D,
            },
            headers=term_headers,
        ).json()
        p_reg = self.client.post(
            "/onibus/pessoas",
            json={
                "nome_completo": "Passageiro Regressao",
                "eh_passageiro": True,
                "eh_motorista": False,
            },
            headers=self.rh_headers,
        )
        self.assertEqual(p_reg.status_code, 201, p_reg.text)
        self.client.put(
            f"/onibus/pessoas/{p_reg.json()['id_pessoa']}/biometria",
            json={
                "imagens_base64": [self.img_pass_1, self.img_pass_2, self.img_pass_3],
                "versao_modelo": MODEL_512D,
                "termo_lgpd_versao": "v1.0",
            },
            headers=self.rh_headers,
        )

        # Abre viagem com horário UTC fixo (14:30 UTC == 11:30 BRT)
        fixed_utc = datetime(2026, 12, 10, 14, 30, 0)
        with patch("app.modules.onibus.terminal_service._now", return_value=fixed_utc):
            opened = self.client.post(
                "/onibus/terminal/viagens",
                json={
                    "token_motorista": driver_auth["token_motorista"],
                    "id_rota": self.rota["id_rota"],
                    "sentido": "ENTRADA",
                    "lat": "-22.370800",
                    "lng": "-41.786900",
                    "chave_idempotencia": str(uuid4()),
                },
                headers=term_headers,
            )
            self.assertEqual(opened.status_code, 201, opened.text)

            # Tentar abrir outra viagem no mesmo ônibus deve exibir 11:30 (BRT), e não 14:30 (UTC)
            conflict = self.client.post(
                "/onibus/terminal/viagens",
                json={
                    "token_motorista": driver_auth["token_motorista"],
                    "id_rota": self.rota["id_rota"],
                    "sentido": "ENTRADA",
                    "lat": "-22.370800",
                    "lng": "-41.786900",
                    "chave_idempotencia": str(uuid4()),
                },
                headers=term_headers,
            )
            self.assertEqual(conflict.status_code, 409)
            self.assertIn("11:30", conflict.json()["error"]["message"])
            self.assertNotIn("14:30", conflict.json()["error"]["message"])

            # 1) Falha de extração (foto borrada) na 3ª tentativa online (gerar_pendencia=True)
            #    deve devolver 422 E gravar OnibusTentativa PENDENTE com foto de evidência!
            fail_3rd = self.client.post(
                "/onibus/terminal/embarques",
                json={
                    "imagens_base64": [self.img_bad_blur, self.img_bad_blur],
                    "versao_modelo": MODEL_512D,
                    "chave_idempotencia": str(uuid4()),
                    "gerar_pendencia": True,
                },
                headers=term_headers,
            )
            self.assertEqual(fail_3rd.status_code, 422)
            self.assertEqual(fail_3rd.json()["error"]["code"], "extracao_facial_falhou")
            pendentes = self.db.scalars(
                select(OnibusTentativa).where(OnibusTentativa.situacao == "PENDENTE")
            ).all()
            self.assertEqual(len(pendentes), 1)
            self.assertIsNotNone(pendentes[0].id_evidencia)

            # 2) Embarque válido grava 1 evidência; segunda leitura (JA_REGISTRADO) não grava órfã
            first_board = self.client.post(
                "/onibus/terminal/embarques",
                json={
                    "imagens_base64": [self.img_pass_1, self.img_pass_2],
                    "versao_modelo": MODEL_512D,
                    "chave_idempotencia": str(uuid4()),
                    "gerar_pendencia": False,
                },
                headers=term_headers,
            )
            self.assertEqual(first_board.status_code, 201, first_board.text)
            evidencias_after_first = len(self.db.scalars(select(OnibusEvidencia)).all())

            second_board = self.client.post(
                "/onibus/terminal/embarques",
                json={
                    "imagens_base64": [self.img_pass_1, self.img_pass_2],
                    "versao_modelo": MODEL_512D,
                    "chave_idempotencia": str(uuid4()),
                    "gerar_pendencia": False,
                },
                headers=term_headers,
            )
            self.assertEqual(second_board.status_code, 200, second_board.text)
            self.assertEqual(second_board.json()["status"], "JA_REGISTRADO")
            evidencias_after_dup = len(self.db.scalars(select(OnibusEvidencia)).all())
            self.assertEqual(evidencias_after_dup, evidencias_after_first)

            # 3) Sincronização offline de embarque duplicado também não cria evidência órfã
            dup_sync = self.client.post(
                "/onibus/terminal/sincronizar",
                json={
                    "itens": [
                        {
                            "tipo": "EMBARQUE",
                            "chave_idempotencia": str(uuid4()),
                            "capturado_em": (fixed_utc + timedelta(minutes=2)).isoformat() + "Z",
                            "imagens_base64": [self.img_pass_1, self.img_pass_2],
                            "versao_modelo": MODEL_512D,
                        }
                    ]
                },
                headers=term_headers,
            )
            self.assertEqual(dup_sync.status_code, 200, dup_sync.text)
            self.assertEqual(dup_sync.json()["ja_processados"], 1)
            self.assertEqual(
                len(self.db.scalars(select(OnibusEvidencia)).all()),
                evidencias_after_first,
            )
