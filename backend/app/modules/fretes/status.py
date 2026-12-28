"""Compatibilidade com pendências de rota de importações históricas."""

from sqlalchemy import and_, func

from .models import Frete

ROUTE_REASON = "Rota/cidade não vinculada de forma única ao catálogo do portal."
AVARIA_ABOVE_GROSS_REASON = "R$ AVARIA maior que R$ FRETE; confira o valor líquido histórico."


def route_only_pending_filter():
    """Identifica registros antigos cuja única pendência era a rota."""
    return and_(
        Frete.status_calculo == "PENDENTE_CONFERENCIA",
        func.coalesce(Frete.motivo_pendencia, "") == ROUTE_REASON,
    )


def avaria_only_pending_filter():
    """Identifica registros antigos cujo único bloqueio era a avaria maior que o bruto."""
    return and_(
        Frete.status_calculo == "PENDENTE_CONFERENCIA",
        func.coalesce(Frete.motivo_pendencia, "") == AVARIA_ABOVE_GROSS_REASON,
    )


def effective_status(freight: Frete) -> tuple[str, str | None]:
    """Resolve status efetivo e pendência de fretes (inclui compatibilidade histórica)."""
    reason = freight.motivo_pendencia
    source = freight.detalhe_calculo or {}
    if reason and (
        reason in {ROUTE_REASON, AVARIA_ABOVE_GROSS_REASON}
        or source.get("metodo_calculo") == "VALOR_HISTORICO_IMPORTADO"
    ):
        reason = " ".join(
            reason.replace(ROUTE_REASON, "")
            .replace(AVARIA_ABOVE_GROSS_REASON, "")
            .split()
        ) or None
        if reason and freight.valor_frete_bruto is None:
            missing: list[str] = []
            tariff_source = freight.codigo_fonte_tarifa or source.get("fonte_tarifa")
            if tariff_source == "AGREGADOS_CD":
                if not freight.rota_cidade:
                    missing.append("rota/cidade da tabela Agregados CD")
                if freight.peso_kg is None:
                    missing.append("peso")
                if freight.valor_nota is None:
                    missing.append("valor da nota")
                if freight.km_rodado is None:
                    missing.append("KM rodado")
            elif tariff_source == "JUST_IN_TIME":
                if freight.codigo_zona_jit is None:
                    missing.append("zona JUST IN TIME")
                if freight.peso_kg is None:
                    missing.append("peso")
            elif tariff_source == "PAULO_CRUZ":
                if freight.tipo_caminhao is None:
                    missing.append("tipo de caminhão")
            explanation = (
                "Para calcular o valor pela tarifa, informe: " + ", ".join(missing) + "."
                if missing
                else (
                    "Os campos tarifários estão preenchidos; confira a rota, zona ou "
                    "faixa da tabela antes de calcular."
                )
            )
            for old in (
                "Valor do frete bruto ausente na planilha importada.",
                "Valor do frete bruto ausente.",
            ):
                reason = reason.replace(old, explanation)
        if freight.status_calculo == "PENDENTE_CONFERENCIA" and reason is None:
            return "CALCULADO", None
    return freight.status_calculo, reason
