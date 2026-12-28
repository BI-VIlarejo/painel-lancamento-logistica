"""Persistência, autorização, idempotência e consolidação financeira isoladas."""

from datetime import date
from decimal import Decimal
from io import BytesIO
from unittest import TestCase
from unittest.mock import patch
from uuid import uuid4

from freight_support import access, database, payload
from openpyxl import load_workbook
from sqlalchemy import func, select

from app.core.exceptions import ConflictError, PermissionDeniedError
from app.modules.catalogs.models import Pessoa
from app.modules.fretes import service
from app.modules.fretes.models import Frete, FreteEvento
from app.modules.fretes.schemas import HistoricalFreightEditInput, HistoricalFreightImportRequest


class FreightServiceTests(TestCase):
    def test_import_links_vitor_and_both_compound_driver_names(self):
        aggregate = self.db.get(Pessoa, 1)
        carrier_driver = self.db.get(Pessoa, 2)
        aggregate.nome_exibicao = "Sebastião/Adão"
        carrier_driver.nome_exibicao = "Victor Transportadora Niterói"
        self.db.flush()
        request = HistoricalFreightImportRequest.model_validate({
            "nome_arquivo": "fretes.xlsx",
            "sha256_arquivo": "a" * 64,
            "aba_origem": "LANÇAMENTO",
            "itens": [
                {
                    "linha_planilha": line,
                    "data_servico": "2026-11-03",
                    "nome_transportador": name,
                    "valor_frete_bruto": "100",
                }
                for line, name in enumerate(("VITOR", "SEBASTIÃO", "ADÃO"), 4)
            ],
        })
        result = service.import_historical_freights(self.db, payload=request, access=access())
        self.assertEqual(result.importados, 3)
        rows = list(self.db.scalars(select(Frete).order_by(Frete.id_frete)))
        self.assertEqual(rows[0].id_motorista_transportadora, 2)
        self.assertEqual(rows[0].codigo_fonte_tarifa, "PAULO_CRUZ")
        self.assertEqual([row.id_motorista_agregado for row in rows[1:]], [1, 1])

    def test_unmatched_historical_route_does_not_create_pending_status(self):
        request = HistoricalFreightImportRequest.model_validate({
            "nome_arquivo": "fretes.xlsx", "sha256_arquivo": "a" * 64, "aba_origem": "LANÇAMENTO",
            "itens": [{"linha_planilha": 4, "data_servico": "2026-11-03",
                       "nome_transportador": "Motorista Agregado Teste",
                       "rota_cidade": "Rota desconhecida",
                       "valor_frete_bruto": "100"}],
        })
        service.import_historical_freights(self.db, payload=request, access=access())
        freight = self.db.scalar(select(Frete))
        self.assertEqual(freight.status_calculo, "CALCULADO")
        self.assertEqual(freight.rota_cidade, "Rota desconhecida")

        freight.status_calculo = "PENDENTE_CONFERENCIA"
        freight.motivo_pendencia = "Rota/cidade não vinculada de forma única ao catálogo do portal."
        self.db.flush()
        self.assertEqual(service._freight_response(freight).status_calculo, "CALCULADO")
        page = service.list_freights(self.db, access=access(), data_de=None, data_ate=None,
                                     tipo_transporte=None, status_calculo="PENDENTE_CONFERENCIA",
                                     limit=50, offset=0)
        self.assertEqual(page.total, 0)
        report = service._payment_report_from_records([freight], data_de=date(2026, 11, 1),
                 data_ate=date(2026, 11, 30), tipo_transporte="AGREGADO",
                 nome_transportador=freight.nome_transportador, sem_identificacao=False)
        self.assertEqual(report.quantidade_pendentes, 0)
        self.assertEqual(report.valor_a_pagar, Decimal("100"))
        freight.motivo_pendencia = "Responsável não encontrado. " + freight.motivo_pendencia
        self.assertEqual(
            service._freight_response(freight).motivo_pendencia,
            "Responsável não encontrado.",
        )
        self.assertEqual(service._freight_response(freight).status_calculo, "PENDENTE_CONFERENCIA")

    def test_historical_aggregate_calculates_missing_gross_when_distance_is_supplied(self):
        request = HistoricalFreightImportRequest.model_validate({
            "nome_arquivo": "fretes.xlsx", "sha256_arquivo": "b" * 64, "aba_origem": "LANÇAMENTO",
            "itens": [{"linha_planilha": 4, "data_servico": "2026-11-03",
                       "nome_transportador": "Motorista Agregado Teste", "rota_cidade": "Macaé",
                       "peso_kg": "2275", "valor_nota": "14727.57"}],
        })
        service.import_historical_freights(self.db, payload=request, access=access())
        freight = self.db.scalar(select(Frete))
        self.assertIn("KM rodado", service._freight_response(freight).motivo_pendencia)
        edit = HistoricalFreightEditInput.model_validate({
            "data_servico": "2026-11-03", "id_motorista_selecionado": 1,
            "nome_transportador": freight.nome_transportador, "rota_cidade": "Macaé",
            "km_inicial": None, "km_final": None, "km_rodado": "134",
            "quantidade_entregas": None, "peso_kg": "2275", "valor_nota": "14727.57",
            "valor_frete_bruto": None, "valor_frete_pago": None,
            "percentual_frete": None, "valor_avaria": "0",
        })
        saved = service.update_historical_freight(
            self.db,
            codigo_frete=service.UUID(freight.codigo_frete),
            payload=edit,
            idempotency_key=uuid4(),
            access=access(),
        )
        self.assertEqual(saved.valor_frete_bruto, Decimal("785.85"))
        self.assertEqual(saved.valor_frete_pago, Decimal("785.85"))
        self.assertEqual(saved.status_calculo, "CALCULADO")
        self.assertEqual(saved.detalhe_calculo["calculo_tarifa_atual"]["aba_tarifa"], "MC")
        self.assertIsNone(saved.km_inicial)

    def test_numbered_historical_routes_are_not_collapsed_to_base_city(self):
        index = {"NITEROI": {"Niterói"}, "NITEROI1": {"Niterói 1"}}
        self.assertEqual(service._route_alias_target(index, "NITEROI 1"), "Niterói 1")
        self.assertIsNone(service._route_alias_target(index, "NITEROI 2"))
        self.assertIsNone(service._route_alias_target({"MARICA": {"Maricá"}}, "MARICA 1"))

    def setUp(self):
        self.engine, self.db = database()
        self.period = dict(data_de=date(2026, 11, 1), data_ate=date(2026, 11, 30))
        delivery_summary_patch = patch(
            "app.modules.fretes.repository.get_driver_delivery_summary",
            return_value=("Rio das Ostras", ["Rio das Ostras"], 10, 2, 1, Decimal("1000.000")),
        )
        delivery_summary_patch.start()
        self.addCleanup(delivery_summary_patch.stop)

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def create(self, **changes):
        return service.create_freight(
            self.db, payload=payload(**changes), idempotency_key=uuid4(), access=access()
        )

    def create_transporter(self, **changes):
        values = {
            "tipo_transporte": "TRANSPORTADORA",
            "nome_transportador": "Paulo Cruz",
            "id_motorista_agregado": None,
            "codigo_fonte_tarifa": "PAULO_CRUZ",
            "km_inicial": None,
            "km_final": None,
            "tipo_caminhao": "CAMINHAO_3_4",
            "peso_kg": "2000",
        }
        return service.create_freight(
            self.db,
            payload=payload(**(values | changes)),
            idempotency_key=uuid4(),
            access=access(),
        )

    def test_create_is_audited_and_retry_does_not_duplicate_freight(self):
        key = uuid4()
        first = service.create_freight(
            self.db, payload=payload(quantidade_avarias=2), idempotency_key=key, access=access()
        )
        second = service.create_freight(
            self.db, payload=payload(quantidade_avarias=2), idempotency_key=key, access=access()
        )
        self.assertEqual(first.id_frete, second.id_frete)
        self.assertEqual(first.km_rodado, Decimal("50.000"))
        self.assertEqual(first.nome_transportador, "Motorista Agregado Teste")
        self.assertEqual(first.rota_cidade, "Rio das Ostras")
        self.assertEqual(first.quantidade_entregas, 10)
        self.assertEqual(first.quantidade_avarias, 2)
        self.assertEqual(first.peso_kg, Decimal("1000.000"))
        self.assertEqual(first.valor_frete_pago, Decimal("477.00"))
        self.assertNotIn("request_fingerprint", first.detalhe_calculo)
        self.assertEqual(self.db.scalar(select(func.count()).select_from(Frete)), 1)
        events = self.db.scalars(select(FreteEvento)).all()
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].id_usuario_ator, 1)

    def test_idempotency_conflicts_on_different_content_or_author(self):
        key = uuid4()
        service.create_freight(self.db, payload=payload(), idempotency_key=key, access=access())
        for request, actor in ((payload(peso_kg="2000"), access()), (payload(), access(user_id=2))):
            with self.subTest(actor=actor.id_usuario), self.assertRaises(ConflictError):
                service.create_freight(self.db, payload=request, idempotency_key=key, access=actor)

    def test_only_global_or_transport_sector_can_quote_or_read(self):
        for scope, sector in (("LOCALIDADE", None), ("SETOR", 99)):
            with self.subTest(scope=scope), self.assertRaises(PermissionDeniedError):
                service.quote_freight(
                    self.db, payload=payload(), access=access(scope=scope, sector_id=sector)
                )
        result = service.quote_freight(
            self.db, payload=payload(), access=access(scope="SETOR", sector_id=10)
        )
        self.assertEqual(result.status_calculo, "CALCULADO")
        self.assertEqual(result.valor_frete_pago, Decimal("477.00"))
        self.assertEqual(self.db.scalar(select(func.count()).select_from(Frete)), 0)

    def test_aggregate_without_deliveries_uses_manual_values(self):
        with patch(
            "app.modules.fretes.repository.get_driver_delivery_summary",
            return_value=("", [], 0, 0, 0, None),
        ):
            manual = payload(rota_cidade="Rio das Ostras", quantidade_entregas=7,
                             quantidade_avarias=3, peso_kg="1500")
            quote = service.quote_freight(self.db, payload=manual, access=access())
            self.assertEqual(quote.status_calculo, "CALCULADO")
            self.assertTrue(
                quote.detalhe_calculo["origem_entregas"]["dados_informados_manualmente"]
            )
            freight = service.create_freight(
                self.db, payload=manual, idempotency_key=uuid4(), access=access()
            )
            self.assertEqual(
                (freight.rota_cidade, freight.quantidade_entregas, freight.quantidade_avarias),
                             ("Rio das Ostras", 7, 3))
            self.assertEqual(freight.peso_kg, Decimal("1500"))

    def test_aggregate_freight_uses_manual_weight_when_delivery_weight_is_missing(self):
        with patch(
            "app.modules.fretes.repository.get_driver_delivery_summary",
            return_value=("Rio das Ostras", ["Rio das Ostras"], 10, 2, 1, None),
        ):
            manual_quote = service.quote_freight(
                self.db,
                payload=payload(peso_kg="1500"),
                access=access(scope="SETOR", sector_id=10),
            )
            self.assertEqual(manual_quote.status_calculo, "CALCULADO")
            origin = manual_quote.detalhe_calculo["origem_entregas"]
            self.assertEqual(origin["peso_total_kg_origem"], None)
            self.assertEqual(origin["peso_total_kg_usado"], "1500")
            self.assertTrue(origin["peso_informado_manualmente"])

            with self.assertRaisesRegex(ConflictError, "informe um peso maior que zero"):
                service.quote_freight(
                    self.db,
                    payload=payload(peso_kg="0"),
                    access=access(scope="SETOR", sector_id=10),
                )

    def test_aggregate_freight_allows_editing_delivery_weight(self):
        with patch(
            "app.modules.fretes.repository.get_driver_delivery_summary",
            return_value=("Rio das Ostras", ["Rio das Ostras"], 10, 2, 1, Decimal("1000")),
        ):
            quote = service.quote_freight(
                self.db,
                payload=payload(peso_kg="1500"),
                access=access(scope="SETOR", sector_id=10),
            )
        origin = quote.detalhe_calculo["origem_entregas"]
        self.assertEqual(origin["peso_total_kg_usado"], "1500")
        self.assertTrue(origin["peso_informado_manualmente"])
        self.assertTrue(origin["dados_alterados_no_frete"])

    def test_aggregate_saves_manager_changes_to_delivery_fields(self):
        request = payload(rota_cidade="Cabo Frio", quantidade_entregas=7,
                          quantidade_avarias=3, peso_kg="1500")
        quote = service.quote_freight(self.db, payload=request, access=access())
        self.assertEqual(quote.detalhe_calculo["aba_tarifa"], "CF")
        self.assertTrue(quote.detalhe_calculo["origem_entregas"]["dados_alterados_no_frete"])
        saved = service.create_freight(
            self.db, payload=request, idempotency_key=uuid4(), access=access()
        )
        self.assertEqual(
            (
                saved.rota_cidade,
                saved.quantidade_entregas,
                saved.quantidade_avarias,
                saved.peso_kg,
            ),
                         ("Cabo Frio", 7, 3, Decimal("1500")))

    def test_same_driver_can_launch_two_freights_with_different_routes_on_same_day(self):
        first = self.create(rota_cidade="Macaé", quantidade_entregas=6, peso_kg="2275")
        second = self.create(rota_cidade="Cabo Frio", quantidade_entregas=4, peso_kg="1800")
        self.assertNotEqual(first.codigo_frete, second.codigo_frete)
        self.assertEqual(first.id_motorista_agregado, second.id_motorista_agregado)
        self.assertEqual(first.data_servico, second.data_servico)
        self.assertEqual((first.rota_cidade, first.quantidade_entregas, first.peso_kg),
                         ("Macaé", 6, Decimal("2275")))
        self.assertEqual((second.rota_cidade, second.quantidade_entregas, second.peso_kg),
                         ("Cabo Frio", 4, Decimal("1800")))

    def test_support_vehicle_is_preserved_and_included_in_payment(self):
        freight = self.create_transporter(carro_apoio="KIA_BONGO")
        self.assertEqual(freight.carro_apoio, "KIA_BONGO")
        self.assertEqual(freight.valor_frete_bruto, Decimal("1450.00"))
        self.assertEqual(freight.valor_frete_pago, Decimal("1434.00"))
        self.db.expire_all()
        stored = self.db.scalar(
            select(Frete).where(Frete.codigo_frete == str(freight.codigo_frete))
        )
        self.assertEqual(service._freight_response(stored).carro_apoio, "KIA_BONGO")
        self.assertEqual(stored.detalhe_calculo["valor_carro_apoio"], "500.00")
        update = payload(tipo_transporte="TRANSPORTADORA", id_motorista_agregado=None,
                         nome_transportador="Paulo Cruz", codigo_fonte_tarifa="PAULO_CRUZ",
                         km_inicial=None, km_final=None, tipo_caminhao="CAMINHAO_3_4",
                         peso_kg="2000", carro_apoio="SAVEIRO")
        updated = service.update_freight(self.db, codigo_frete=freight.codigo_frete,
                                         payload=update, idempotency_key=uuid4(), access=access())
        self.assertEqual(updated.carro_apoio, "SAVEIRO")
        self.assertEqual(updated.valor_frete_bruto, Decimal("1250.00"))

    def test_carrier_driver_options_include_one_named_driver_per_company(self):
        options = service.get_carrier_drivers(
            self.db, data_servico=date(2026, 11, 3), access=access()
        )
        self.assertEqual(
            [
                (
                    option.codigo_transportadora,
                    option.nome_transportadora,
                    option.nome_motorista,
                )
                for option in options
            ],
            [
                (
                    "JUST_IN_TIME",
                    "JUST IN TIME",
                    "Motorista Just In Time Teste",
                ),
                ("PAULO_CRUZ", "Paulo Cruz", "Motorista Paulo Cruz Teste"),
            ],
        )

    def test_damage_above_gross_is_accepted_and_exports_negative_net(self):
        quote = service.quote_freight(
            self.db,
            payload=payload(valor_avaria="497"),
            access=access(),
        )
        self.assertEqual(quote.valor_frete_bruto, Decimal("493.00"))
        self.assertEqual(quote.valor_frete_pago, Decimal("-4.00"))

        freight = self.create(valor_avaria="497")
        self.assertEqual(freight.status_calculo, "CALCULADO")
        self.assertEqual(freight.valor_frete_bruto, Decimal("493.00"))
        self.assertEqual(freight.valor_frete_pago, Decimal("-4.00"))
        self.assertEqual(self.db.scalar(select(func.count()).select_from(Frete)), 1)
        self.assertEqual(self.db.scalar(select(func.count()).select_from(FreteEvento)), 1)

        stored = self.db.scalar(select(Frete).where(Frete.id_frete == freight.id_frete))
        stored.status_calculo = "PENDENTE_CONFERENCIA"
        stored.motivo_pendencia = "R$ AVARIA maior que R$ FRETE; confira o valor líquido histórico."
        stored.detalhe_calculo = {
            **stored.detalhe_calculo,
            "metodo_calculo": "VALOR_HISTORICO_IMPORTADO",
            "importacao_planilha": {"tipo_transporte_identificado": True},
        }
        self.db.commit()

        calculated = service.list_freights(
            self.db,
            access=access(),
            data_de=self.period["data_de"],
            data_ate=self.period["data_ate"],
            tipo_transporte=None,
            status_calculo="CALCULADO",
            id_motorista=None,
            rota_cidade=None,
            codigo_transportadora=None,
            limit=10,
            offset=0,
        )
        self.assertEqual(calculated.total, 1)
        self.assertEqual(calculated.items[0].status_calculo, "CALCULADO")

        report = service.build_payment_report(
            self.db,
            access=access(),
            tipo_transporte="AGREGADO",
            nome_transportador="Motorista Agregado Teste",
            sem_identificacao=False,
            **self.period,
        )
        self.assertEqual(report.quantidade_pendentes, 0)
        self.assertEqual(report.valor_a_pagar, Decimal("-4.00"))

    def test_report_filters_by_service_date_modality_and_responsible(self):
        self.create()
        self.create(data_servico="2026-10-31")
        self.create_transporter()
        filters = {
            **self.period,
            "tipo_transporte": "AGREGADO",
            "nome_transportador": "Motorista Agregado Teste",
            "sem_identificacao": False,
        }
        report = service.build_payment_report(self.db, access=access(), **filters)
        self.assertEqual(report.quantidade_fretes, 1)
        self.assertEqual(report.valor_frete_bruto, Decimal("493.00"))
        self.assertEqual(report.valor_avarias, Decimal("16.00"))
        self.assertEqual(report.valor_a_pagar, Decimal("477.00"))
        workbook = load_workbook(
            BytesIO(service.export_payment_report(self.db, access=access(), **filters)),
            data_only=False,
        )
        worksheet = workbook["Sheet1"]
        self.assertEqual([worksheet.cell(3, column).value for column in range(1, 7)], [
            "Nome", "CPF", "Motivo", "Setor", "Valor Total", "Observações"
        ])
        self.assertEqual(worksheet["A4"].value, "Motorista Agregado Teste")
        self.assertIsNone(worksheet["B4"].value)
        self.assertEqual(worksheet["C4"].value, "AGREGADO TOTAL DE 1 DIA")
        self.assertEqual(worksheet["D4"].value, "TRANSPORTE")
        self.assertEqual(worksheet["E4"].value, Decimal("477.00"))
        self.assertEqual(worksheet["D24"].value, "TOTAL GERAL")
        self.assertEqual(worksheet["E24"].value, "=SUM(E4:E23)")

    def test_pending_freights_are_counted_and_block_payment_export(self):
        pending = self.create(rota_cidade="Rota sem tarifa")
        filters = {
            **self.period,
            "tipo_transporte": "AGREGADO",
            "nome_transportador": "Motorista Agregado Teste",
            "sem_identificacao": False,
        }
        report = service.build_payment_report(self.db, access=access(), **filters)
        self.assertEqual((report.quantidade_fretes, report.quantidade_pendentes), (1, 1))
        self.assertEqual(report.valor_a_pagar, 0)
        self.assertEqual(len(report.pendencias), 1)
        self.assertEqual(report.pendencias[0].codigo_frete, pending.codigo_frete)
        self.assertEqual(report.pendencias[0].nome_transportador, "Motorista Agregado Teste")
        self.assertEqual(report.pendencias[0].motivo_pendencia, pending.motivo_pendencia)
        self.assertIsNone(report.pendencias[0].valor_frete_pago)
        with self.assertRaises(ConflictError):
            service.export_payment_report(self.db, access=access(), **filters)

    def test_history_filters_and_pagination_keep_total(self):
        self.create()
        self.create(data_servico="2026-11-04")
        self.create_transporter(tipo_caminhao="SAVEIRO")
        page = service.list_freights(
            self.db,
            access=access(),
            **self.period,
            tipo_transporte="AGREGADO",
            status_calculo="CALCULADO",
            limit=1,
            offset=1,
        )
        self.assertEqual(page.total, 2)
        self.assertEqual(len(page.items), 1)
        self.assertEqual(page.items[0].data_servico, date(2026, 11, 3))

    def test_inverted_period_rejected_for_report_and_export(self):
        for operation in (service.build_payment_report, service.export_payment_report):
            with self.subTest(operation=operation.__name__), self.assertRaises(ConflictError):
                operation(
                    self.db,
                    access=access(),
                    data_de=date(2026, 11, 30),
                    data_ate=date(2026, 11, 1),
                    tipo_transporte="AGREGADO",
                    nome_transportador="Motorista Agregado Teste",
                    sem_identificacao=False,
                )

    def test_historical_paulo_cruz_edit_allows_support_vehicle_value_changes_and_client_code(self):
        request = HistoricalFreightImportRequest.model_validate({
            "nome_arquivo": "fretes.xlsx",
            "sha256_arquivo": "c" * 64,
            "aba_origem": "LANÇAMENTO",
            "itens": [{
                "linha_planilha": 7,
                "data_servico": "2026-11-03",
                "nome_transportador": "Motorista Paulo Cruz Teste",
                "rota_cidade": "Niterói",
                "valor_frete_bruto": "950.00",
                "valor_frete_pago": "950.00",
                "valores_originais_planilha": {
                    "rota_cidade": "Niterói",
                    "valor_frete_bruto": "950.00",
                    "valor_frete_pago": "950.00",
                },
            }],
        })
        service.import_historical_freights(self.db, payload=request, access=access())
        freight = self.db.scalar(select(Frete))
        assert freight is not None

        # Permite carro de apoio sem obrigar tipo_caminhao e edição de valores + código do cliente.
        edit = HistoricalFreightEditInput.model_validate({
            "data_servico": "2026-11-03",
            "id_motorista_selecionado": 2,
            "nome_transportador": "Motorista Paulo Cruz Teste",
            "rota_cidade": "Niterói Centro",
            "km_inicial": None,
            "km_final": None,
            "km_rodado": None,
            "quantidade_entregas": 4,
            "peso_kg": "1200",
            "valor_nota": "15000.00",
            "valor_frete_bruto": "1250.00",
            "valor_frete_pago": "1250.00",
            "percentual_frete": None,
            "tipo_caminhao": None,
            "carro_apoio": "SAVEIRO",
            "nome_cliente": "  Cliente Exemplo  ",
            "codigo_cliente": "  CLI-9988  ",
            "observacao": "  Adicionado carro de apoio  ",
            "valor_avaria": "0",
        })
        saved = service.update_historical_freight(
            self.db,
            codigo_frete=service.UUID(freight.codigo_frete),
            payload=edit,
            idempotency_key=uuid4(),
            access=access(),
        )
        self.assertEqual(saved.carro_apoio, "SAVEIRO")
        self.assertEqual(saved.valor_frete_bruto, Decimal("1250.00"))
        self.assertEqual(saved.valor_frete_pago, Decimal("1250.00"))
        self.assertEqual(saved.rota_cidade, "Niterói Centro")
        self.assertEqual(saved.codigo_cliente, "CLI-9988")
        self.assertEqual(saved.nome_cliente, "Cliente Exemplo")
        self.assertEqual(saved.observacao, "Adicionado carro de apoio")
        # Originais da planilha continuam preservados na memória do cálculo.
        self.assertEqual(
            saved.detalhe_calculo["importacao_planilha"]["valores_originais_planilha"][
                "valor_frete_bruto"
            ],
            "950.00",
        )
        # Exportação do histórico inclui o código do cliente.
        xlsx = service.export_freight_history(
            self.db,
            access=access(),
            data_de=date(2026, 11, 1),
            data_ate=date(2026, 11, 30),
            tipo_transporte=None,
            status_calculo=None,
            id_motorista=None,
            rota_cidade=None,
            codigo_transportadora=None,
        )
        ws = load_workbook(BytesIO(xlsx), data_only=False)["Histórico"]
        headers = [ws.cell(3, col).value for col in range(1, ws.max_column + 1)]
        self.assertIn("Código do cliente", headers)
        client_col = headers.index("Código do cliente") + 1
        self.assertEqual(ws.cell(4, client_col).value, "CLI-9988")

    def test_support_vehicle_addition_auto_recalculates_even_with_stale_gross(self):
        # 1. Histórico Paulo Cruz salvo com R$ 950,00: ao adicionar Kia Bongo (+R$ 500,00)
        #    mesmo enviando valor_frete_bruto antigo (950.00), recalcula para 1450.00.
        request = HistoricalFreightImportRequest.model_validate({
            "nome_arquivo": "fretes.xlsx",
            "sha256_arquivo": "d" * 64,
            "aba_origem": "LANÇAMENTO",
            "itens": [{
                "linha_planilha": 12,
                "data_servico": "2026-11-03",
                "nome_transportador": "Motorista Paulo Cruz Teste",
                "rota_cidade": "Niterói",
                "valor_frete_bruto": "950.00",
                "valor_frete_pago": "950.00",
            }],
        })
        service.import_historical_freights(self.db, payload=request, access=access())
        freight = self.db.scalar(select(Frete))
        assert freight is not None

        add_support = HistoricalFreightEditInput.model_validate({
            "data_servico": "2026-11-03",
            "id_motorista_selecionado": 2,
            "nome_transportador": "Motorista Paulo Cruz Teste",
            "rota_cidade": "Niterói",
            "km_inicial": None,
            "km_final": None,
            "km_rodado": None,
            "quantidade_entregas": 5,
            "peso_kg": "2000",
            "valor_nota": "10000.00",
            "valor_frete_bruto": "950.00",
            "valor_frete_pago": "950.00",
            "percentual_frete": None,
            "tipo_caminhao": None,
            "carro_apoio": "KIA_BONGO",
            "valor_avaria": "0",
        })
        saved = service.update_historical_freight(
            self.db,
            codigo_frete=service.UUID(freight.codigo_frete),
            payload=add_support,
            idempotency_key=uuid4(),
            access=access(),
        )
        self.assertEqual(saved.carro_apoio, "KIA_BONGO")
        self.assertEqual(saved.valor_frete_bruto, Decimal("1450.00"))
        self.assertEqual(saved.valor_frete_pago, Decimal("1450.00"))
        self.assertEqual(saved.detalhe_calculo["valor_carro_apoio"], "500.00")

        # 2. Re-editar outro campo (ex.: código do cliente) não soma os R$ 500 novamente.
        re_edit = add_support.model_copy(
            update={
                "valor_frete_bruto": Decimal("1450.00"),
                "valor_frete_pago": Decimal("1450.00"),
                "codigo_cliente": "CLI-500",
            }
        )
        re_saved = service.update_historical_freight(
            self.db,
            codigo_frete=service.UUID(freight.codigo_frete),
            payload=re_edit,
            idempotency_key=uuid4(),
            access=access(),
        )
        self.assertEqual(re_saved.valor_frete_bruto, Decimal("1450.00"))
        self.assertEqual(re_saved.valor_frete_pago, Decimal("1450.00"))
        self.assertEqual(re_saved.codigo_cliente, "CLI-500")

        # 3. Remover o carro de apoio desconta os R$ 500 e volta para R$ 950,00.
        removed = service.update_historical_freight(
            self.db,
            codigo_frete=service.UUID(freight.codigo_frete),
            payload=re_edit.model_copy(update={"carro_apoio": None}),
            idempotency_key=uuid4(),
            access=access(),
        )
        self.assertIsNone(removed.carro_apoio)
        self.assertEqual(removed.valor_frete_bruto, Decimal("950.00"))
        self.assertEqual(removed.valor_frete_pago, Decimal("950.00"))

        # 4. Frete normal Paulo Cruz (950.00) editado com carro_apoio + valor bruto antigo (950.00)
        #    recalcula automaticamente para 1450.00 via update_freight.
        normal = self.create_transporter(carro_apoio=None)
        self.assertEqual(normal.valor_frete_bruto, Decimal("950.00"))
        updated_normal = service.update_freight(
            self.db,
            codigo_frete=normal.codigo_frete,
            payload=payload(
                tipo_transporte="TRANSPORTADORA",
                id_motorista_agregado=None,
                nome_transportador="Paulo Cruz",
                codigo_fonte_tarifa="PAULO_CRUZ",
                km_inicial=None,
                km_final=None,
                tipo_caminhao="CAMINHAO_3_4",
                peso_kg="2000",
                carro_apoio="KIA_BONGO",
                valor_frete_bruto="950.00",
            ),
            idempotency_key=uuid4(),
            access=access(),
        )
        self.assertEqual(updated_normal.carro_apoio, "KIA_BONGO")
        self.assertEqual(updated_normal.valor_frete_bruto, Decimal("1450.00"))
        self.assertEqual(updated_normal.valor_frete_pago, Decimal("1434.00"))

    def test_paulo_cruz_december_effective_date_applies_to_create_and_edit(self):
        # Lançamento novo em dezembro já nasce com +5% no caminhão e no carro de apoio.
        dec_freight = self.create_transporter(
            data_servico=date(2026, 12, 1),
            tipo_caminhao="CAMINHAO_3_4",
            carro_apoio="SAVEIRO",
        )
        self.assertEqual(dec_freight.valor_frete_bruto, Decimal("1312.50"))
        self.assertEqual(dec_freight.valor_frete_pago, Decimal("1296.50"))
        self.assertEqual(dec_freight.detalhe_calculo["vigencia_tarifa_desde"], "2026-12-01")
        self.assertEqual(dec_freight.detalhe_calculo["valor_carro_apoio"], "315.00")

        # Editar data de serviço de nov para dez com bruto antigo recalcula pela vigência nova.
        nov_freight = self.create_transporter(
            data_servico=date(2026, 11, 30),
            tipo_caminhao="CAMINHAO_TOCO",
            carro_apoio=None,
        )
        self.assertEqual(nov_freight.valor_frete_bruto, Decimal("1100.00"))
        moved_to_dec = service.update_freight(
            self.db,
            codigo_frete=nov_freight.codigo_frete,
            payload=payload(
                data_servico=date(2026, 12, 2),
                tipo_transporte="TRANSPORTADORA",
                id_motorista_agregado=None,
                nome_transportador="Paulo Cruz",
                codigo_fonte_tarifa="PAULO_CRUZ",
                km_inicial=None,
                km_final=None,
                tipo_caminhao="CAMINHAO_TOCO",
                peso_kg="2000",
                carro_apoio=None,
                valor_frete_bruto="1100.00",
            ),
            idempotency_key=uuid4(),
            access=access(),
        )
        self.assertEqual(moved_to_dec.valor_frete_bruto, Decimal("1155.00"))
        self.assertEqual(moved_to_dec.valor_frete_pago, Decimal("1139.00"))
        self.assertEqual(moved_to_dec.detalhe_calculo["vigencia_tarifa_desde"], "2026-12-01")

        # Edição histórica em dezembro soma o carro de apoio já reajustado (+R$ 525,00).
        request = HistoricalFreightImportRequest.model_validate({
            "nome_arquivo": "fretes_dez.xlsx",
            "sha256_arquivo": "e" * 64,
            "aba_origem": "LANÇAMENTO",
            "itens": [{
                "linha_planilha": 2,
                "data_servico": "2026-12-05",
                "nome_transportador": "Motorista Paulo Cruz Teste",
                "rota_cidade": "Niterói",
                "valor_frete_bruto": "997.50",
                "valor_frete_pago": "997.50",
            }],
        })
        service.import_historical_freights(self.db, payload=request, access=access())
        imported = self.db.scalar(
            select(Frete).where(Frete.data_servico == date(2026, 12, 5))
        )
        assert imported is not None
        hist_edit = service.update_historical_freight(
            self.db,
            codigo_frete=service.UUID(imported.codigo_frete),
            payload=HistoricalFreightEditInput.model_validate({
                "data_servico": "2026-12-05",
                "id_motorista_selecionado": 2,
                "nome_transportador": "Motorista Paulo Cruz Teste",
                "rota_cidade": "Niterói",
                "km_inicial": None,
                "km_final": None,
                "km_rodado": None,
                "quantidade_entregas": 4,
                "peso_kg": "2000",
                "valor_nota": "10000.00",
                "valor_frete_bruto": "997.50",
                "valor_frete_pago": "997.50",
                "percentual_frete": None,
                "tipo_caminhao": "CAMINHAO_3_4",
                "carro_apoio": "KIA_BONGO",
                "valor_avaria": "0",
            }),
            idempotency_key=uuid4(),
            access=access(),
        )
        self.assertEqual(hist_edit.valor_frete_bruto, Decimal("1522.50"))
        self.assertEqual(hist_edit.valor_frete_pago, Decimal("1522.50"))
        self.assertEqual(hist_edit.detalhe_calculo["valor_carro_apoio"], "525.00")


class CarrierDeliverySummaryTests(TestCase):
    def test_independent_carrier_driver_loads_support_deliveries_across_person_versions(self):
        from datetime import datetime
        from app.modules.catalogs.models import Localidade, MotivoNaoEntrega, Pessoa, Setor
        from app.modules.deliveries.models import (
            EntregaDiaria,
            EntregaMotivo,
            EntregaParticipante,
            FormularioVersao,
            Lancamento,
            LancamentoRevisao,
        )

        engine, db = database()
        try:
            now = datetime(2026, 11, 3, 10, 0, 0)
            db.add(
                Setor(
                    id_setor=20,
                    codigo="SUPORTE",
                    nome="Suporte",
                    ativo=True,
                    criado_em=now,
                    atualizado_em=now,
                )
            )
            db.add(
                Localidade(
                    id_localidade=1,
                    codigo_localidade="MACAE",
                    nome_localidade="Macaé",
                    tipo_localidade="LOJA",
                    cidade="Macaé",
                    uf="RJ",
                    ativo=True,
                    sincronizado_em=now,
                )
            )
            db.add(
                MotivoNaoEntrega(
                    id_motivo_nao_entrega=1,
                    codigo_motivo="AVARIA",
                    descricao_motivo="Avaria",
                    grupo_motivo="TRANSPORTE_TERCEIRIZADO",
                    ativo=True,
                    vigente_desde=date(2026, 1, 1),
                    vigente_ate=None,
                    criado_por=1,
                    criado_em=now,
                    atualizado_em=now,
                )
            )
            # Versão anterior do mesmo motorista Paulo Cruz (mesmo codigo_pessoa)
            db.add(
                Pessoa(
                    id_pessoa=99,
                    codigo_pessoa="00000000-0000-0000-0000-000000000002",
                    sistema_origem=None,
                    codigo_pessoa_origem=None,
                    nome_exibicao="Motorista Paulo Cruz Teste",
                    tipo_funcao="MOTORISTA",
                    tipo_transporte_entrega="TERCEIRIZADA",
                    modalidade_terceirizada="TRANSPORTADORA_INDEPENDENTE",
                    codigo_transportadora_independente="PAULO_CRUZ",
                    ativo=False,
                    vigente_desde=date(2025, 1, 1),
                    vigente_ate=date(2026, 1, 1),
                    criado_por=1,
                    criado_em=now,
                    atualizado_em=now,
                )
            )
            db.add(
                FormularioVersao(
                    id_formulario_versao=1,
                    id_setor=20,
                    codigo_formulario="ENTREGAS_DIARIAS",
                    versao=1,
                    hash_contrato="a" * 64,
                    status="PUBLICADO",
                    vigente_desde=datetime(2026, 1, 1, 0, 0, 0),
                    criado_por=1,
                    criado_em=now,
                    publicado_por=1,
                    publicado_em=now,
                )
            )
            launch = Lancamento(
                id_lancamento=1,
                codigo_lancamento=str(uuid4()),
                id_setor=20,
                chave_idempotencia=str(uuid4()),
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            db.add(launch)
            db.flush()
            revision = LancamentoRevisao(
                id_lancamento=launch.id_lancamento,
                codigo_revisao=str(uuid4()),
                id_formulario_versao=1,
                numero_revisao=1,
                chave_idempotencia=str(uuid4()),
                estado="ENVIADA",
                hash_conteudo="b" * 64,
                criado_por=1,
                criado_em=now,
                enviado_por=1,
                enviado_em=now,
            )
            db.add(revision)
            db.flush()
            delivery = EntregaDiaria(
                id_lancamento_revisao=revision.id_lancamento_revisao,
                codigo_item_lancamento=str(uuid4()),
                tipo_operacao="ENTREGA",
                data_entrega=date(2026, 11, 3),
                id_localidade=1,
                quantidade_realizada=14,
                quantidade_nao_realizada=1,
                quantidade_coleta_realizada=0,
                quantidade_coleta_nao_realizada=0,
                peso_total_kg=Decimal("1850.500"),
                criado_em=now,
                atualizado_em=now,
            )
            db.add(delivery)
            db.flush()
            db.add(
                EntregaParticipante(
                    id_entrega_diaria=delivery.id_entrega_diaria,
                    id_pessoa=99,
                    papel_participante="MOTORISTA",
                    ordem=1,
                )
            )
            db.add(
                EntregaMotivo(
                    id_entrega_diaria=delivery.id_entrega_diaria,
                    id_motivo_nao_entrega=1,
                    tipo_operacao="ENTREGA",
                    quantidade=1,
                    codigo_cliente="12345",
                    observacao="Caixa avariada",
                )
            )
            db.commit()

            summary = service.get_delivery_summary(
                db,
                data_servico=date(2026, 11, 3),
                id_motorista=2,
                access=access(),
            )
            self.assertEqual(summary.rota_cidade, "Macaé")
            self.assertEqual(summary.cidades, ["Macaé"])
            self.assertEqual(summary.quantidade_entregas, 14)
            self.assertEqual(summary.quantidade_avarias, 1)
            self.assertEqual(summary.quantidade_registros, 1)
            self.assertEqual(summary.peso_total_kg, Decimal("1850.500"))

            freight = service.create_freight(
                db,
                payload=payload(
                    tipo_transporte="TRANSPORTADORA",
                    id_motorista_agregado=None,
                    id_motorista_transportadora=2,
                    nome_transportador="Paulo Cruz",
                    codigo_fonte_tarifa="PAULO_CRUZ",
                    rota_cidade="Macaé",
                    km_inicial=None,
                    km_final=None,
                    tipo_caminhao="CAMINHAO_3_4",
                    quantidade_entregas=14,
                    quantidade_avarias=1,
                    peso_kg="1850.500",
                ),
                idempotency_key=uuid4(),
                access=access(),
            )
            self.assertEqual(freight.rota_cidade, "Macaé")
            self.assertEqual(freight.quantidade_entregas, 14)
            self.assertEqual(freight.quantidade_avarias, 1)
            origin = freight.detalhe_calculo["motorista_transportadora"]
            self.assertEqual(origin["rota_cidade_origem"], "Macaé")
            self.assertEqual(origin["quantidade_entregas_origem"], 14)
            self.assertEqual(origin["quantidade_avarias_origem"], 1)
        finally:
            db.close()
            engine.dispose()

    def test_pending_deliveries_queue_tracks_pendente_lancado_and_cancelled(self):
        from datetime import datetime

        from app.modules.catalogs.models import Localidade, MotivoNaoEntrega, Setor
        from app.modules.deliveries.models import (
            EntregaDiaria,
            EntregaMotivo,
            EntregaParticipante,
            FormularioVersao,
            Lancamento,
            LancamentoRevisao,
        )

        engine, db = database()
        try:
            now = datetime(2026, 11, 3, 14, 0, 0)
            db.add(
                Setor(
                    id_setor=20,
                    codigo="SUPORTE",
                    nome="Suporte",
                    ativo=True,
                    criado_em=now,
                    atualizado_em=now,
                )
            )
            db.add(
                Localidade(
                    id_localidade=1,
                    codigo_localidade="MACAE",
                    nome_localidade="Macaé",
                    tipo_localidade="LOJA",
                    cidade="Macaé",
                    uf="RJ",
                    ativo=True,
                    sincronizado_em=now,
                )
            )
            db.add(
                MotivoNaoEntrega(
                    id_motivo_nao_entrega=1,
                    codigo_motivo="AVARIA",
                    descricao_motivo="Avaria",
                    grupo_motivo="TRANSPORTE_TERCEIRIZADO",
                    ativo=True,
                    vigente_desde=date(2026, 1, 1),
                    vigente_ate=None,
                    criado_por=1,
                    criado_em=now,
                    atualizado_em=now,
                )
            )
            # Motorista de frota própria NÃO deve aparecer na fila de fretes
            own_driver = Pessoa(
                id_pessoa=55,
                codigo_pessoa=str(uuid4()),
                nome_exibicao="Motorista Frota Propria",
                tipo_funcao="MOTORISTA",
                tipo_transporte_entrega="PROPRIA",
                modalidade_terceirizada=None,
                codigo_transportadora_independente=None,
                ativo=True,
                vigente_desde=date(2026, 1, 1),
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            db.add(own_driver)
            db.flush()

            form = FormularioVersao(
                id_formulario_versao=1,
                id_setor=20,
                codigo_formulario="ENTREGAS_DIARIAS",
                versao=1,
                hash_contrato="f" * 64,
                status="PUBLICADO",
                vigente_desde=now,
                criado_por=1,
                criado_em=now,
                publicado_por=1,
                publicado_em=now,
            )
            db.add(form)
            db.flush()

            # 1) Entrega confirmada de Agregado (id_pessoa=1)
            l_agg = Lancamento(
                id_lancamento=1,
                codigo_lancamento=str(uuid4()),
                id_setor=20,
                chave_idempotencia=str(uuid4()),
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            db.add(l_agg)
            db.flush()
            r_agg = LancamentoRevisao(
                id_lancamento_revisao=1,
                id_lancamento=l_agg.id_lancamento,
                codigo_revisao=str(uuid4()),
                id_formulario_versao=form.id_formulario_versao,
                numero_revisao=1,
                chave_idempotencia=str(uuid4()),
                estado="ENVIADA",
                hash_conteudo="b" * 64,
                criado_por=1,
                criado_em=now,
                enviado_por=1,
                enviado_em=now,
            )
            db.add(r_agg)
            db.flush()
            d_agg = EntregaDiaria(
                id_entrega_diaria=1,
                id_lancamento_revisao=r_agg.id_lancamento_revisao,
                codigo_item_lancamento=str(uuid4()),
                data_entrega=date(2026, 11, 4),
                tipo_operacao="ENTREGA",
                id_localidade=1,
                quantidade_realizada=9,
                quantidade_nao_realizada=1,
                quantidade_coleta_realizada=0,
                quantidade_coleta_nao_realizada=0,
                peso_total_kg=Decimal("1200.000"),
                criado_em=now,
                atualizado_em=now,
            )
            db.add(d_agg)
            db.flush()
            db.add(
                EntregaParticipante(
                    id_entrega_diaria=d_agg.id_entrega_diaria,
                    id_pessoa=1,
                    papel_participante="MOTORISTA",
                    ordem=1,
                )
            )
            db.add(
                EntregaMotivo(
                    id_entrega_diaria=d_agg.id_entrega_diaria,
                    id_motivo_nao_entrega=1,
                    tipo_operacao="ENTREGA",
                    quantidade=1,
                    codigo_cliente="999",
                    observacao="Avaria leve",
                )
            )

            # 2) Entrega confirmada de Frota Própria (deve ser ignorada)
            d_own = EntregaDiaria(
                id_entrega_diaria=2,
                id_lancamento_revisao=r_agg.id_lancamento_revisao,
                codigo_item_lancamento=str(uuid4()),
                data_entrega=date(2026, 11, 4),
                tipo_operacao="ENTREGA",
                id_localidade=1,
                quantidade_realizada=5,
                quantidade_nao_realizada=0,
                quantidade_coleta_realizada=0,
                quantidade_coleta_nao_realizada=0,
                peso_total_kg=Decimal("500.000"),
                criado_em=now,
                atualizado_em=now,
            )
            db.add(d_own)
            db.flush()
            db.add(
                EntregaParticipante(
                    id_entrega_diaria=d_own.id_entrega_diaria,
                    id_pessoa=55,
                    papel_participante="MOTORISTA",
                    ordem=1,
                )
            )

            # 3) Entrega em RASCUNHO (deve ser ignorada)
            l_draft = Lancamento(
                id_lancamento=2,
                codigo_lancamento=str(uuid4()),
                id_setor=20,
                chave_idempotencia=str(uuid4()),
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            db.add(l_draft)
            db.flush()
            r_draft = LancamentoRevisao(
                id_lancamento_revisao=2,
                id_lancamento=l_draft.id_lancamento,
                codigo_revisao=str(uuid4()),
                id_formulario_versao=form.id_formulario_versao,
                numero_revisao=1,
                chave_idempotencia=str(uuid4()),
                estado="RASCUNHO",
                hash_conteudo="c" * 64,
                criado_por=1,
                criado_em=now,
            )
            db.add(r_draft)
            db.flush()
            d_draft = EntregaDiaria(
                id_entrega_diaria=3,
                id_lancamento_revisao=r_draft.id_lancamento_revisao,
                codigo_item_lancamento=str(uuid4()),
                data_entrega=date(2026, 11, 5),
                tipo_operacao="ENTREGA",
                id_localidade=1,
                quantidade_realizada=4,
                quantidade_nao_realizada=0,
                quantidade_coleta_realizada=0,
                quantidade_coleta_nao_realizada=0,
                peso_total_kg=Decimal("400.000"),
                criado_em=now,
                atualizado_em=now,
            )
            db.add(d_draft)
            db.flush()
            db.add(
                EntregaParticipante(
                    id_entrega_diaria=d_draft.id_entrega_diaria,
                    id_pessoa=2,
                    papel_participante="MOTORISTA",
                    ordem=1,
                )
            )
            db.commit()

            # Antes de lançar o frete -> aparece apenas o Agregado como PENDENTE
            queue_before = service.list_pending_delivery_freights(
                db,
                access=access(),
                data_de=date(2026, 11, 1),
                data_ate=date(2026, 11, 10),
                status_lancamento="PENDENTE",
            )
            self.assertEqual(queue_before.total, 1)
            self.assertEqual(queue_before.total_pendentes, 1)
            self.assertEqual(queue_before.total_lancados, 0)
            item = queue_before.items[0]
            self.assertEqual(item.tipo_transporte, "AGREGADO")
            self.assertEqual(item.id_motorista, 1)
            self.assertEqual(item.rota_cidade, "Macaé")
            self.assertEqual(item.quantidade_entregas, 9)
            self.assertEqual(item.quantidade_avarias, 1)
            self.assertEqual(item.peso_total_kg, Decimal("1200.000"))
            self.assertEqual(item.status_lancamento, "PENDENTE")

            # Lança o frete correspondente -> sai de PENDENTE e vai para LANCADO
            created = service.create_freight(
                db,
                payload=payload(
                    data_servico=date(2026, 11, 4),
                    tipo_transporte="AGREGADO",
                    id_motorista_agregado=1,
                    rota_cidade="Macaé",
                    quantidade_entregas=9,
                    quantidade_avarias=1,
                    peso_kg="1200.000",
                    valor_nota="15000.00",
                    km_inicial="100.0",
                    km_final="145.0",
                ),
                idempotency_key=uuid4(),
                access=access(),
            )

            queue_pending = service.list_pending_delivery_freights(
                db,
                access=access(),
                data_de=date(2026, 11, 1),
                data_ate=date(2026, 11, 10),
                status_lancamento="PENDENTE",
            )
            self.assertEqual(queue_pending.total, 0)
            self.assertEqual(queue_pending.total_pendentes, 0)
            self.assertEqual(queue_pending.total_lancados, 1)

            queue_launched = service.list_pending_delivery_freights(
                db,
                access=access(),
                data_de=date(2026, 11, 1),
                data_ate=date(2026, 11, 10),
                status_lancamento="LANCADO",
                busca="macae",
            )
            self.assertEqual(queue_launched.total, 1)
            self.assertEqual(queue_launched.items[0].status_lancamento, "LANCADO")
            self.assertEqual(queue_launched.items[0].quantidade_fretes_lancados, 1)
            self.assertEqual(
                str(queue_launched.items[0].codigo_frete_principal), str(created.codigo_frete)
            )

            # Se cancelar o frete, volta a aparecer como PENDENTE
            service.cancel_freight(
                db,
                codigo_frete=created.codigo_frete,
                justificativa="Lançado com valor de nota incorreto",
                idempotency_key=uuid4(),
                access=access(),
            )
            queue_after_cancel = service.list_pending_delivery_freights(
                db,
                access=access(),
                data_de=date(2026, 11, 1),
                data_ate=date(2026, 11, 10),
                status_lancamento="PENDENTE",
            )
            self.assertEqual(queue_after_cancel.total_pendentes, 1)
            self.assertEqual(queue_after_cancel.total_lancados, 0)

            # 4) Segunda entrega com data mais antiga (02/11), porém lançada MAIS tarde (18:00)
            later = datetime(2026, 11, 4, 18, 0, 0)
            l_older_date_newer_launch = Lancamento(
                id_lancamento=3,
                codigo_lancamento=str(uuid4()),
                id_setor=20,
                chave_idempotencia=str(uuid4()),
                criado_por=1,
                criado_em=later,
                atualizado_em=later,
            )
            db.add(l_older_date_newer_launch)
            db.flush()
            r_older_date_newer_launch = LancamentoRevisao(
                id_lancamento_revisao=3,
                id_lancamento=l_older_date_newer_launch.id_lancamento,
                codigo_revisao=str(uuid4()),
                id_formulario_versao=form.id_formulario_versao,
                numero_revisao=1,
                chave_idempotencia=str(uuid4()),
                estado="ENVIADA",
                hash_conteudo="d" * 64,
                criado_por=1,
                criado_em=later,
                enviado_por=1,
                enviado_em=later,
            )
            db.add(r_older_date_newer_launch)
            db.flush()
            d_older_date = EntregaDiaria(
                id_entrega_diaria=4,
                id_lancamento_revisao=r_older_date_newer_launch.id_lancamento_revisao,
                codigo_item_lancamento=str(uuid4()),
                data_entrega=date(2026, 11, 2),
                tipo_operacao="ENTREGA",
                id_localidade=1,
                quantidade_realizada=6,
                quantidade_nao_realizada=0,
                quantidade_coleta_realizada=0,
                quantidade_coleta_nao_realizada=0,
                peso_total_kg=Decimal("800.000"),
                criado_em=later,
                atualizado_em=later,
            )
            db.add(d_older_date)
            db.flush()
            db.add(
                EntregaParticipante(
                    id_entrega_diaria=d_older_date.id_entrega_diaria,
                    id_pessoa=2,
                    papel_participante="MOTORISTA",
                    ordem=1,
                )
            )
            db.commit()

            # Padrão (lancamento_desc): lançado às 18h (02/11) vem ANTES do lançado às 14h (04/11)
            by_recent = service.list_pending_delivery_freights(
                db,
                access=access(),
                data_de=date(2026, 11, 1),
                data_ate=date(2026, 11, 10),
                status_lancamento="PENDENTE",
            )
            self.assertEqual(
                [i.data_servico for i in by_recent.items], [date(2026, 11, 2), date(2026, 11, 4)]
            )

            # lancamento_asc: mais antigo primeiro
            by_oldest = service.list_pending_delivery_freights(
                db,
                access=access(),
                data_de=date(2026, 11, 1),
                data_ate=date(2026, 11, 10),
                status_lancamento="PENDENTE",
                ordenacao="lancamento_asc",
            )
            self.assertEqual(
                [i.data_servico for i in by_oldest.items], [date(2026, 11, 4), date(2026, 11, 2)]
            )

            # data_desc: data do serviço mais nova primeiro (04/11 antes de 02/11)
            by_date_desc = service.list_pending_delivery_freights(
                db,
                access=access(),
                data_de=date(2026, 11, 1),
                data_ate=date(2026, 11, 10),
                status_lancamento="PENDENTE",
                ordenacao="data_desc",
            )
            self.assertEqual(
                [i.data_servico for i in by_date_desc.items],
                [date(2026, 11, 4), date(2026, 11, 2)],
            )

            # data_asc: data do serviço mais antiga primeiro (02/11 antes de 04/11)
            by_date_asc = service.list_pending_delivery_freights(
                db,
                access=access(),
                data_de=date(2026, 11, 1),
                data_ate=date(2026, 11, 10),
                status_lancamento="PENDENTE",
                ordenacao="data_asc",
            )
            self.assertEqual(
                [i.data_servico for i in by_date_asc.items],
                [date(2026, 11, 2), date(2026, 11, 4)],
            )
        finally:
            db.close()
            engine.dispose()

    def test_pending_queue_preserves_correction_partial_weight_deactivated_and_rj_search(self):
        from datetime import datetime

        from app.modules.catalogs.models import Localidade, Setor
        from app.modules.deliveries.models import (
            EntregaDiaria,
            EntregaParticipante,
            FormularioVersao,
            Lancamento,
            LancamentoRevisao,
        )

        engine, db = database()
        try:
            now = datetime(2026, 11, 10, 15, 0, 0)
            db.add(
                Setor(
                    id_setor=20,
                    codigo="SUPORTE",
                    nome="Suporte",
                    ativo=True,
                    criado_em=now,
                    atualizado_em=now,
                )
            )
            db.add(
                Localidade(
                    id_localidade=1,
                    codigo_localidade="NIT",
                    nome_localidade="Niterói",
                    tipo_localidade="LOJA",
                    cidade="Niterói",
                    uf="RJ",
                    ativo=True,
                    sincronizado_em=now,
                )
            )
            form = FormularioVersao(
                id_formulario_versao=1,
                id_setor=20,
                codigo_formulario="ENTREGAS_DIARIAS",
                versao=1,
                hash_contrato="a" * 64,
                status="PUBLICADO",
                vigente_desde=datetime(2026, 1, 1, 0, 0, 0),
                criado_por=1,
                criado_em=now,
                publicado_por=1,
                publicado_em=now,
            )
            db.add(form)
            # Desativa motorista agregado id=1 a partir de 2026-11-11 (trabalhou em 2026-11-10)
            agg = db.get(Pessoa, 1)
            assert agg is not None
            agg.ativo = False
            agg.vigente_ate = date(2026, 11, 11)
            db.flush()

            # Lançamento do agregado com rev 1 ENVIADA (1000 kg) + rev 2 RASCUNHO (correção aberta)
            l_corr = Lancamento(
                id_lancamento=10,
                codigo_lancamento=str(uuid4()),
                id_setor=20,
                chave_idempotencia=str(uuid4()),
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            db.add(l_corr)
            db.flush()
            r1 = LancamentoRevisao(
                id_lancamento_revisao=10,
                id_lancamento=l_corr.id_lancamento,
                codigo_revisao=str(uuid4()),
                id_formulario_versao=1,
                numero_revisao=1,
                chave_idempotencia=str(uuid4()),
                estado="ENVIADA",
                hash_conteudo="b" * 64,
                criado_por=1,
                criado_em=now,
                enviado_por=1,
                enviado_em=now,
            )
            r2 = LancamentoRevisao(
                id_lancamento_revisao=11,
                id_lancamento=l_corr.id_lancamento,
                codigo_revisao=str(uuid4()),
                id_formulario_versao=1,
                numero_revisao=2,
                chave_idempotencia=str(uuid4()),
                estado="RASCUNHO",
                hash_conteudo=None,
                criado_por=1,
                criado_em=now,
            )
            db.add_all([r1, r2])
            db.flush()
            # 2 entregas no mesmo dia: uma com peso e outra sem peso (peso parcial)
            d1 = EntregaDiaria(
                id_entrega_diaria=10,
                id_lancamento_revisao=r1.id_lancamento_revisao,
                codigo_item_lancamento=str(uuid4()),
                tipo_operacao="ENTREGA",
                data_entrega=date(2026, 11, 10),
                id_localidade=1,
                quantidade_realizada=6,
                quantidade_nao_realizada=0,
                quantidade_coleta_realizada=0,
                quantidade_coleta_nao_realizada=0,
                peso_total_kg=Decimal("1000.000"),
                criado_em=now,
                atualizado_em=now,
            )
            d2 = EntregaDiaria(
                id_entrega_diaria=11,
                id_lancamento_revisao=r1.id_lancamento_revisao,
                codigo_item_lancamento=str(uuid4()),
                tipo_operacao="ENTREGA",
                data_entrega=date(2026, 11, 10),
                id_localidade=1,
                quantidade_realizada=4,
                quantidade_nao_realizada=0,
                quantidade_coleta_realizada=0,
                quantidade_coleta_nao_realizada=0,
                peso_total_kg=None,
                criado_em=now,
                atualizado_em=now,
            )
            db.add_all([d1, d2])
            db.flush()
            db.add_all(
                [
                    EntregaParticipante(
                        id_entrega_diaria=d1.id_entrega_diaria,
                        id_pessoa=1,
                        papel_participante="MOTORISTA",
                        ordem=1,
                    ),
                    EntregaParticipante(
                        id_entrega_diaria=d2.id_entrega_diaria,
                        id_pessoa=1,
                        papel_participante="MOTORISTA",
                        ordem=1,
                    ),
                ]
            )

            # Lançamento JUST IN TIME (id_pessoa=3) em Niterói -> busca "Rio de Janeiro" acha
            l_jit = Lancamento(
                id_lancamento=20,
                codigo_lancamento=str(uuid4()),
                id_setor=20,
                chave_idempotencia=str(uuid4()),
                criado_por=1,
                criado_em=now,
                atualizado_em=now,
            )
            db.add(l_jit)
            db.flush()
            r_jit = LancamentoRevisao(
                id_lancamento_revisao=20,
                id_lancamento=l_jit.id_lancamento,
                codigo_revisao=str(uuid4()),
                id_formulario_versao=1,
                numero_revisao=1,
                chave_idempotencia=str(uuid4()),
                estado="ENVIADA",
                hash_conteudo="c" * 64,
                criado_por=1,
                criado_em=now,
                enviado_por=1,
                enviado_em=now,
            )
            db.add(r_jit)
            db.flush()
            d_jit = EntregaDiaria(
                id_entrega_diaria=20,
                id_lancamento_revisao=r_jit.id_lancamento_revisao,
                codigo_item_lancamento=str(uuid4()),
                tipo_operacao="ENTREGA",
                data_entrega=date(2026, 11, 10),
                id_localidade=1,
                quantidade_realizada=12,
                quantidade_nao_realizada=0,
                quantidade_coleta_realizada=0,
                quantidade_coleta_nao_realizada=0,
                peso_total_kg=Decimal("4200.000"),
                criado_em=now,
                atualizado_em=now,
            )
            db.add(d_jit)
            db.flush()
            db.add(
                EntregaParticipante(
                    id_entrega_diaria=d_jit.id_entrega_diaria,
                    id_pessoa=3,
                    papel_participante="MOTORISTA",
                    ordem=1,
                )
            )
            db.commit()

            # 1) Correção em rascunho mantém rev 1 na fila e preserva peso parcial
            queue = service.list_pending_delivery_freights(
                db,
                access=access(),
                data_de=date(2026, 11, 10),
                data_ate=date(2026, 11, 10),
                tipo_transporte="AGREGADO",
            )
            self.assertEqual(queue.total, 1)
            self.assertEqual(queue.items[0].quantidade_entregas, 10)
            self.assertEqual(queue.items[0].peso_total_kg, Decimal("1000.000"))
            self.assertFalse(queue.items[0].peso_completo)

            # 2) Motorista desativado após 10/11 continua elegível em 10/11, mas não em 11/11
            drivers_10 = service.get_aggregate_drivers(
                db, data_servico=date(2026, 11, 10), access=access()
            )
            self.assertEqual([d.id_motorista for d in drivers_10], [1])
            drivers_11 = service.get_aggregate_drivers(
                db, data_servico=date(2026, 11, 11), access=access()
            )
            self.assertEqual(drivers_11, [])

            # 3) Busca "Rio de Janeiro" encontra entrega JUST IN TIME lançada em Niterói
            rj_queue = service.list_pending_delivery_freights(
                db,
                access=access(),
                data_de=date(2026, 11, 10),
                data_ate=date(2026, 11, 10),
                busca="Rio de Janeiro",
            )
            self.assertEqual(rj_queue.total, 1)
            self.assertEqual(rj_queue.items[0].codigo_transportadora, "JUST_IN_TIME")

            # 4) Se a última revisão for CANCELADA, sai da fila
            r2.estado = "CANCELADA"
            db.commit()
            after_cancel = service.list_pending_delivery_freights(
                db,
                access=access(),
                data_de=date(2026, 11, 10),
                data_ate=date(2026, 11, 10),
                tipo_transporte="AGREGADO",
            )
            self.assertEqual(after_cancel.total, 0)
        finally:
            db.close()
            engine.dispose()
