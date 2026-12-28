"""Testes do script idempotente de recálculo Paulo Cruz (+5% a partir de 01/12/2026)."""

from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from unittest import TestCase
from uuid import uuid4

from freight_support import access, database, payload
from sqlalchemy import select

from app.modules.fretes import service
from app.modules.fretes.models import Frete, FreteEvento, FretePagamento, FretePagamentoItem
from scripts.recalcular_paulo_cruz_dezembro import AUDIT_ORIGIN, recalculate_paulo_cruz_freights


_DEFAULT_BRUTO = Decimal("950.00")
_DEFAULT_AVARIA = Decimal("0.00")
_DEFAULT_NOTA = Decimal("10000.00")


def _legacy_paulo_cruz_freight(
    *,
    data_servico: date,
    tipo_caminhao: str | None = "CAMINHAO_3_4",
    carro_apoio: str | None = None,
    valor_frete_bruto: Decimal | None = _DEFAULT_BRUTO,
    valor_avaria: Decimal = _DEFAULT_AVARIA,
    valor_nota: Decimal | None = _DEFAULT_NOTA,
    manual: bool = False,
    imported: bool = False,
) -> Frete:
    support_val = (
        "300.00" if carro_apoio == "SAVEIRO" else "500.00" if carro_apoio == "KIA_BONGO" else "0.00"
    )
    paid = (valor_frete_bruto - valor_avaria) if valor_frete_bruto is not None else None
    ratio = (
        (valor_frete_bruto / valor_nota).quantize(Decimal("0.000001"))
        if valor_frete_bruto is not None and valor_nota
        else None
    )
    detail: dict[str, object] = {
        "fonte_tarifa": "PAULO_CRUZ",
        "status": "CALCULADO",
        "tipo_caminhao": tipo_caminhao,
        "carro_apoio": carro_apoio,
        "valor_fixo": str(valor_frete_bruto) if valor_frete_bruto is not None else None,
        "valor_carro_apoio": support_val,
        "vigencia_tarifa_desde": None,
        "nome_cliente": "Cliente Niterói",
        "codigo_cliente": "CLI-10",
        "observacao": "Obs preservada",
    }
    if manual:
        detail["valor_frete_bruto_informado_manualmente"] = True
    if imported:
        detail["importacao_planilha"] = {"arquivo": "antigo.xlsx", "aba": "DEZ"}

    return Frete(
        codigo_frete=str(uuid4()),
        chave_idempotencia=str(uuid4()),
        id_setor=10,
        tipo_transporte="TRANSPORTADORA",
        nome_transportador="Paulo Cruz",
        id_motorista_agregado=None,
        id_motorista_transportadora=2,
        nome_motorista_transportadora="Motorista Paulo Cruz Teste",
        codigo_fonte_tarifa="PAULO_CRUZ",
        data_servico=data_servico,
        rota_cidade="Niterói",
        km_inicial=None,
        km_final=None,
        km_rodado=None,
        quantidade_entregas=5,
        peso_kg=Decimal("2000.000"),
        valor_nota=valor_nota,
        tipo_caminhao=tipo_caminhao,
        codigo_zona_jit=None,
        adicionais_jit=[],
        valor_frete_bruto=valor_frete_bruto,
        valor_avaria=valor_avaria,
        quantidade_avarias=1 if valor_avaria > 0 else 0,
        valor_frete_pago=paid,
        percentual_frete=ratio,
        status_calculo="CALCULADO",
        motivo_pendencia=None,
        detalhe_calculo=detail,
        criado_por=1,
        criado_em=datetime(2026, 12, 10, 12, 0, 0),
    )


class RecalcularPauloCruzDezembroTests(TestCase):
    def setUp(self):
        self.engine, self.db = database()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def test_dry_run_apply_idempotency_and_safety_guards(self):
        # 1. Novembro (antes de 01/12): nunca entra no escopo.
        nov_freight = _legacy_paulo_cruz_freight(
            data_servico=date(2026, 11, 30),
            tipo_caminhao="CAMINHAO_3_4",
            valor_frete_bruto=Decimal("950.00"),
        )
        # 2. Dezembro (3/4 + Saveiro + avaria R$ 50): 1250 -> 1312.50 (líquido 1200 -> 1262.50).
        dec_support = _legacy_paulo_cruz_freight(
            data_servico=date(2026, 12, 1),
            tipo_caminhao="CAMINHAO_3_4",
            carro_apoio="SAVEIRO",
            valor_frete_bruto=Decimal("1250.00"),
            valor_avaria=Decimal("50.00"),
            valor_nota=Decimal("10000.00"),
        )
        # 3. Dezembro normal (Toco): 1100 -> 1155.00.
        dec_toco = _legacy_paulo_cruz_freight(
            data_servico=date(2026, 12, 15),
            tipo_caminhao="CAMINHAO_TOCO",
            valor_frete_bruto=Decimal("1100.00"),
            valor_nota=Decimal("20000.00"),
        )
        # 4. Dezembro cancelado: deve ser ignorado.
        dec_cancelled = _legacy_paulo_cruz_freight(
            data_servico=date(2026, 12, 3),
            tipo_caminhao="CAMINHAO_3_4",
            valor_frete_bruto=Decimal("950.00"),
        )
        # 5. Dezembro com valor manual: bloqueado por padrão.
        dec_manual = _legacy_paulo_cruz_freight(
            data_servico=date(2026, 12, 4),
            tipo_caminhao="CAMINHAO_3_4",
            valor_frete_bruto=Decimal("880.00"),
            manual=True,
        )
        # 6. Dezembro já vinculado a pagamento PAGO: bloqueado por padrão.
        dec_paid = _legacy_paulo_cruz_freight(
            data_servico=date(2026, 12, 5),
            tipo_caminhao="CAMINHAO_3_4",
            valor_frete_bruto=Decimal("950.00"),
        )
        # 7. Dezembro sem tipo_caminhao: bloqueado.
        dec_no_truck = _legacy_paulo_cruz_freight(
            data_servico=date(2026, 12, 6),
            tipo_caminhao=None,
            valor_frete_bruto=Decimal("950.00"),
        )
        # 8. Outra transportadora em dezembro (JUST IN TIME): nunca entra no escopo.
        service.create_freight(
            self.db,
            payload=payload(
                data_servico=date(2026, 12, 7),
                tipo_transporte="TRANSPORTADORA",
                id_motorista_agregado=None,
                id_motorista_transportadora=3,
                nome_transportador="JUST IN TIME",
                codigo_fonte_tarifa="JUST_IN_TIME",
                codigo_zona_jit="ZONA_OESTE_1",
                km_inicial=None,
                km_final=None,
                peso_kg="60",
            ),
            idempotency_key=uuid4(),
            access=access(),
        )

        self.db.add_all([
            nov_freight,
            dec_support,
            dec_toco,
            dec_cancelled,
            dec_manual,
            dec_paid,
            dec_no_truck,
        ])
        self.db.flush()

        self.db.add(
            FreteEvento(
                id_frete=dec_cancelled.id_frete,
                id_usuario_ator=1,
                tipo_evento="FRETE_CANCELADO",
                ocorrido_em=datetime(2026, 12, 3, 18, 0, 0),
                detalhes={"justificativa": "Lançamento duplicado"},
            )
        )
        settlement = FretePagamento(
            codigo_pagamento=str(uuid4()),
            id_setor=10,
            tipo_transporte="TRANSPORTADORA",
            nome_transportador="Paulo Cruz",
            sem_identificacao=False,
            id_pessoa_responsavel=2,
            data_de=date(2026, 12, 1),
            data_ate=date(2026, 12, 7),
            status_pagamento="PAGO",
            quantidade_fretes=1,
            quantidade_dias=1,
            valor_frete_bruto=Decimal("950.00"),
            valor_avarias=Decimal("0.00"),
            valor_ajustes=Decimal("0.00"),
            valor_liquido_registrado=Decimal("950.00"),
            data_pagamento=date(2026, 12, 8),
            criado_por=1,
            criado_em=datetime(2026, 12, 8, 10, 0, 0),
            pago_por=1,
            pago_em=datetime(2026, 12, 8, 11, 0, 0),
        )
        self.db.add(settlement)
        self.db.flush()
        self.db.add(
            FretePagamentoItem(
                id_frete_pagamento=settlement.id_frete_pagamento,
                id_frete=dec_paid.id_frete,
                id_frete_ativo=dec_paid.id_frete,
                data_servico_snapshot=dec_paid.data_servico,
                valor_frete_bruto_snapshot=Decimal("950.00"),
                valor_avaria_snapshot=Decimal("0.00"),
                valor_frete_pago_snapshot=Decimal("950.00"),
            )
        )
        self.db.commit()

        # Passo 1: DRY-RUN não modifica nada no banco.
        dry = recalculate_paulo_cruz_freights(self.db, apply=False)
        self.assertFalse(dry.applied)
        self.assertEqual(dry.total_encontrados, 6)
        self.assertEqual(dry.elegiveis_atualizacao, 2)
        self.assertEqual(dry.atualizados, 0)
        self.assertEqual(dry.cancelados, 1)
        self.assertEqual(dry.ignorados_valor_manual, 1)
        self.assertEqual(dry.ignorados_pagamento_fechado, 1)
        self.assertEqual(dry.ignorados_sem_tipo_caminhao, 1)
        # Delta: (1312.50 - 1250.00 = 62.50) + (1155.00 - 1100.00 = 55.00) = 117.50
        self.assertEqual(dry.soma_delta_bruto, Decimal("117.50"))
        self.assertEqual(dry.soma_delta_liquido, Decimal("117.50"))

        self.db.refresh(dec_support)
        self.assertEqual(dec_support.valor_frete_bruto, Decimal("1250.00"))

        # Passo 2: APPLY atualiza apenas os 2 elegíveis e grava auditoria.
        applied = recalculate_paulo_cruz_freights(self.db, apply=True, actor_id=1)
        self.assertTrue(applied.applied)
        self.assertEqual(applied.atualizados, 2)
        self.assertEqual(applied.soma_delta_bruto, Decimal("117.50"))

        self.db.refresh(nov_freight)
        self.db.refresh(dec_support)
        self.db.refresh(dec_toco)
        self.db.refresh(dec_manual)
        self.db.refresh(dec_paid)

        self.assertEqual(nov_freight.valor_frete_bruto, Decimal("950.00"))
        self.assertEqual(dec_support.valor_frete_bruto, Decimal("1312.50"))
        self.assertEqual(dec_support.valor_frete_pago, Decimal("1262.50"))
        self.assertEqual(dec_support.percentual_frete, Decimal("0.131250"))
        self.assertEqual(dec_support.detalhe_calculo["vigencia_tarifa_desde"], "2026-12-01")
        self.assertEqual(dec_support.detalhe_calculo["valor_fixo"], "997.50")
        self.assertEqual(dec_support.detalhe_calculo["valor_carro_apoio"], "315.00")
        self.assertEqual(dec_support.detalhe_calculo["codigo_cliente"], "CLI-10")
        self.assertEqual(dec_support.detalhe_calculo["observacao"], "Obs preservada")

        self.assertEqual(dec_toco.valor_frete_bruto, Decimal("1155.00"))
        self.assertEqual(dec_toco.valor_frete_pago, Decimal("1155.00"))
        self.assertEqual(dec_toco.percentual_frete, Decimal("0.057750"))

        self.assertEqual(dec_manual.valor_frete_bruto, Decimal("880.00"))
        self.assertEqual(dec_paid.valor_frete_bruto, Decimal("950.00"))

        audit_events = list(
            self.db.scalars(
                select(FreteEvento).where(FreteEvento.tipo_evento == "FRETE_ATUALIZADO")
            ).all()
        )
        self.assertEqual(len(audit_events), 2)
        self.assertTrue(all(e.detalhes.get("origem") == AUDIT_ORIGIN for e in audit_events))

        # Passo 3: Reexecutar APPLY é 100% idempotente (não aplica +5% novamente!).
        second_run = recalculate_paulo_cruz_freights(self.db, apply=True, actor_id=1)
        self.assertEqual(second_run.elegiveis_atualizacao, 0)
        self.assertEqual(second_run.atualizados, 0)
        self.assertEqual(second_run.ja_atualizados, 2)
        self.assertEqual(second_run.soma_delta_bruto, Decimal("0.00"))

        self.db.refresh(dec_support)
        self.assertEqual(dec_support.valor_frete_bruto, Decimal("1312.50"))
        audit_events_after = list(
            self.db.scalars(
                select(FreteEvento).where(FreteEvento.tipo_evento == "FRETE_ATUALIZADO")
            ).all()
        )
        self.assertEqual(len(audit_events_after), 2)

        # Passo 4: Escala explícita (+5%) em frete manual aprovado também é idempotente.
        manual_scaled = recalculate_paulo_cruz_freights(
            self.db,
            apply=True,
            scale_manual_ids={int(dec_manual.id_frete)},
            actor_id=1,
        )
        self.assertEqual(manual_scaled.atualizados, 1)
        self.db.refresh(dec_manual)
        self.assertEqual(dec_manual.valor_frete_bruto, Decimal("924.00"))
        self.assertEqual(dec_manual.valor_frete_pago, Decimal("924.00"))
        self.assertEqual(
            dec_manual.detalhe_calculo["reajuste_tarifario"]["modo"],
            "ESCALA_MANUAL_5PCT",
        )

        # Reexecutar com o mesmo --scale-manual-ids não aplica +5% pela segunda vez.
        manual_second = recalculate_paulo_cruz_freights(
            self.db,
            apply=True,
            scale_manual_ids={int(dec_manual.id_frete)},
            actor_id=1,
        )
        self.assertEqual(manual_second.atualizados, 0)
        self.assertEqual(manual_second.ja_atualizados, 3)
        self.db.refresh(dec_manual)
        self.assertEqual(dec_manual.valor_frete_bruto, Decimal("924.00"))
