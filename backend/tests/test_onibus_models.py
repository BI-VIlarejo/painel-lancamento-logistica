"""Testes das restrições físicas e integridade dos modelos ORM do Controle do Ônibus."""

from __future__ import annotations

from datetime import datetime, timedelta
from decimal import Decimal
from unittest import TestCase
from uuid import uuid4

from sqlalchemy import create_engine, event
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker

from app.core.orm import Base
from app.model_registry import CORE_OPERATIONAL_TABLES  # noqa: F401
from app.modules.auth.models import Usuario
from app.modules.onibus.crypto import encrypt_evidence_jpeg, encrypt_face_vector
from app.modules.onibus.models import (
    OnibusEmbarque,
    OnibusEvidencia,
    OnibusPessoa,
    OnibusRota,
    OnibusTemplateFacial,
    OnibusTerminal,
    OnibusViagem,
    OnibusVeiculo,
)


def _sqlite_session():
    engine = create_engine("sqlite:///:memory:")

    @event.listens_for(engine, "connect")
    def _enable_fk(dbapi_connection, _record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine, autoflush=False, autocommit=False)()
    now = datetime(2026, 12, 2, 8, 0, 0)
    session.add(
        Usuario(
            id_usuario=1,
            username="dev.onibus",
            nome_completo="Dev Onibus",
            ativo=True,
            criado_em=now,
            atualizado_em=now,
        )
    )
    session.commit()
    return engine, session


class OnibusModelsIntegrityTests(TestCase):
    def test_generated_unique_blocks_second_open_trip_for_vehicle_or_driver(self):
        engine, db = _sqlite_session()
        try:
            now = datetime(2026, 12, 2, 8, 0, 0)
            bus_1 = OnibusVeiculo(
                codigo_veiculo=str(uuid4()),
                nome="Ônibus 01",
                placa="ABC1D23",
                capacidade=44,
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            bus_2 = OnibusVeiculo(
                codigo_veiculo=str(uuid4()),
                nome="Ônibus 02",
                placa="EFG4H56",
                capacidade=44,
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            driver_1 = OnibusPessoa(
                codigo_pessoa=str(uuid4()),
                nome_completo="Carlos Motorista",
                matricula="MOT-001",
                eh_passageiro=False,
                eh_motorista=True,
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            driver_2 = OnibusPessoa(
                codigo_pessoa=str(uuid4()),
                nome_completo="Pedro Motorista",
                matricula="MOT-002",
                eh_passageiro=False,
                eh_motorista=True,
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            db.add_all([bus_1, bus_2, driver_1, driver_2])
            db.commit()

            # Viagem aberta no Ônibus 01 com Motorista 1
            open_trip = OnibusViagem(
                codigo_viagem=str(uuid4()),
                chave_idempotencia=str(uuid4()),
                id_veiculo=bus_1.id_veiculo,
                sentido="ENTRADA",
                distancia_km=Decimal("18.5"),
                id_pessoa_motorista=driver_1.id_pessoa,
                abertura_por="PIN",
                iniciada_em=now,
            )
            db.add(open_trip)
            db.commit()

            # 2ª viagem aberta para o MESMO ônibus com outro motorista -> bloqueada fisicamente
            with self.assertRaises(IntegrityError):
                db.add(
                    OnibusViagem(
                        codigo_viagem=str(uuid4()),
                        chave_idempotencia=str(uuid4()),
                        id_veiculo=bus_1.id_veiculo,
                        sentido="ENTRADA",
                        id_pessoa_motorista=driver_2.id_pessoa,
                        abertura_por="PIN",
                        iniciada_em=now + timedelta(minutes=1),
                    )
                )
                db.commit()
            db.rollback()

            # 2ª viagem aberta para o MESMO motorista em outro ônibus -> bloqueada fisicamente
            with self.assertRaises(IntegrityError):
                db.add(
                    OnibusViagem(
                        codigo_viagem=str(uuid4()),
                        chave_idempotencia=str(uuid4()),
                        id_veiculo=bus_2.id_veiculo,
                        sentido="ENTRADA",
                        id_pessoa_motorista=driver_1.id_pessoa,
                        abertura_por="PIN",
                        iniciada_em=now + timedelta(minutes=1),
                    )
                )
                db.commit()
            db.rollback()

            # Encerra a 1ª viagem -> permite abrir nova viagem normalmente
            open_trip.encerrada_em = now + timedelta(minutes=40)
            open_trip.encerrada_por = "MOTORISTA"
            open_trip.encerramento_por = "PIN"
            db.commit()

            second_trip = OnibusViagem(
                codigo_viagem=str(uuid4()),
                chave_idempotencia=str(uuid4()),
                id_veiculo=bus_1.id_veiculo,
                sentido="SAIDA",
                distancia_km=Decimal("18.5"),
                id_pessoa_motorista=driver_1.id_pessoa,
                abertura_por="PIN",
                iniciada_em=now + timedelta(hours=8),
            )
            db.add(second_trip)
            db.commit()
            self.assertIsNotNone(second_trip.id_viagem)
        finally:
            db.close()
            engine.dispose()

    def test_person_checks_biometry_cascade_and_evidence_set_null(self):
        engine, db = _sqlite_session()
        try:
            now = datetime(2026, 12, 2, 8, 0, 0)
            key = b"k" * 32

            # Pessoa sem nenhum papel -> bloqueada por CHECK
            with self.assertRaises(IntegrityError):
                db.add(
                    OnibusPessoa(
                        codigo_pessoa=str(uuid4()),
                        nome_completo="Sem Papel",
                        matricula="ERR-001",
                        eh_passageiro=False,
                        eh_motorista=False,
                        criado_por=1,
                        criado_em=now,
                        atualizado_em=now,
                    )
                )
                db.commit()
            db.rollback()

            # Biometria CADASTRADA sem termo LGPD -> bloqueada por CHECK
            with self.assertRaises(IntegrityError):
                db.add(
                    OnibusPessoa(
                        codigo_pessoa=str(uuid4()),
                        nome_completo="Sem LGPD",
                        matricula="ERR-002",
                        eh_passageiro=True,
                        eh_motorista=False,
                        biometria_situacao="CADASTRADA",
                        termo_lgpd_versao=None,
                        criado_por=1,
                        criado_em=now,
                        atualizado_em=now,
                    )
                )
                db.commit()
            db.rollback()

            # Rota com distância <= 0 -> bloqueada por CHECK
            with self.assertRaises(IntegrityError):
                db.add(
                    OnibusRota(
                        codigo_rota=str(uuid4()),
                        nome="Rota Inválida",
                        sentido_padrao="ENTRADA",
                        distancia_km=Decimal("0.0"),
                        criado_por=1,
                        criado_em=now,
                        atualizado_em=now,
                    )
                )
                db.commit()
            db.rollback()

            # Fluxo completo: template AES-GCM 541B + evidência com ON DELETE SET NULL
            bus = OnibusVeiculo(
                codigo_veiculo=str(uuid4()),
                nome="Ônibus 01",
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            db.add(bus)
            db.flush()
            term = OnibusTerminal(
                codigo_terminal=str(uuid4()),
                id_veiculo=bus.id_veiculo,
                apelido="Celular Ônibus 01",
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            driver = OnibusPessoa(
                codigo_pessoa=str(uuid4()),
                nome_completo="Motorista Teste",
                matricula="M-1",
                eh_passageiro=False,
                eh_motorista=True,
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            passenger = OnibusPessoa(
                codigo_pessoa=str(uuid4()),
                nome_completo="Colaborador Teste",
                matricula="C-1",
                eh_passageiro=True,
                eh_motorista=False,
                biometria_situacao="CADASTRADA",
                termo_lgpd_versao="v1.0",
                termo_lgpd_registrado_em=now,
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            db.add_all([term, driver, passenger])
            db.flush()

            encrypted_vec = encrypt_face_vector([0.05] * 128, key)
            self.assertEqual(len(encrypted_vec), 541)
            db.add(
                OnibusTemplateFacial(
                    id_pessoa=passenger.id_pessoa,
                    vetor=encrypted_vec,
                    versao_modelo="face-api-1.7.13/faceRecognitionNet",
                    qualidade=Decimal("0.985"),
                    criado_por=1,
                    criado_em=now,
                )
            )
            trip = OnibusViagem(
                codigo_viagem=str(uuid4()),
                chave_idempotencia=str(uuid4()),
                id_veiculo=bus.id_veiculo,
                id_terminal=term.id_terminal,
                sentido="ENTRADA",
                id_pessoa_motorista=driver.id_pessoa,
                abertura_por="PIN",
                iniciada_em=now,
            )
            evid = OnibusEvidencia(
                capturada_em=now,
                expira_em=now + timedelta(days=15),
                id_terminal=term.id_terminal,
                imagem=encrypt_evidence_jpeg(b"\xff\xd8\xff\xe0fake-jpeg", key),
                tamanho_bytes=16,
            )
            db.add_all([trip, evid])
            db.flush()

            boarding = OnibusEmbarque(
                codigo_embarque=str(uuid4()),
                chave_idempotencia=str(uuid4()),
                id_viagem=trip.id_viagem,
                id_pessoa=passenger.id_pessoa,
                origem="FACIAL",
                embarque_em=now + timedelta(minutes=2),
                recebido_em=now + timedelta(minutes=2),
                id_terminal=term.id_terminal,
                distancia_facial=Decimal("0.3120"),
                id_evidencia=evid.id_evidencia,
            )
            db.add(boarding)
            db.commit()

            # Apagar evidência expirada preserva o embarque e zera id_evidencia (ON DELETE SET NULL)
            db.delete(evid)
            db.commit()
            db.refresh(boarding)
            self.assertIsNone(boarding.id_evidencia)
        finally:
            db.close()
            engine.dispose()
