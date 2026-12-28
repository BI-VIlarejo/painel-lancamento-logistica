"""Recálculo idempotente dos fretes Paulo Cruz a partir de 01/12/2026 (+5%).

Por padrão roda em modo simulação (`--dry-run`), sem alterar nenhum dado no banco.
Para aplicar as mudanças em transação única com evento de auditoria em
`op_logistica_frete_evento`, informe explicitamente `--apply`.

Uso:
    cd LancamentoLogistica/backend
    .venv/bin/python -m scripts.recalcular_paulo_cruz_dezembro
    .venv/bin/python -m scripts.recalcular_paulo_cruz_dezembro --apply --actor-username <login>
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass
from datetime import UTC, date, datetime
from decimal import ROUND_HALF_UP, Decimal
from typing import Literal

from sqlalchemy import select
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

import app.model_registry  # noqa: F401
from app.core.config import get_settings
from app.core.database import dispose_engine, get_session_factory
from app.core.database_tunnel import start_database_tunnel, stop_database_tunnel
from app.modules.auth.models import Usuario
from app.modules.fretes.calculator import FreightCalculation, calculate_freight
from app.modules.fretes.models import Frete, FreteEvento, FretePagamento, FretePagamentoItem
from app.modules.fretes.schemas import FreightInput

DEFAULT_FROM_DATE = date(2026, 12, 1)
DEFAULT_MANUAL_MULTIPLIER = Decimal("1.05")
CENT = Decimal("0.01")
AUDIT_ORIGIN = "REAJUSTE_PAULO_CRUZ_5PCT_2026_12_01"

RecalcAction = Literal[
    "ATUALIZAR",
    "JA_ATUALIZADO",
    "CANCELADO",
    "PAGAMENTO_FECHADO",
    "VALOR_MANUAL",
    "IMPORTACAO_HISTORICA",
    "SEM_TIPO_CAMINHAO",
]


@dataclass(frozen=True)
class FreightRecalculationItem:
    """Resumo auditável da simulação ou aplicação para um frete específico."""

    id_frete: int
    codigo_frete: str
    data_servico: date
    tipo_caminhao: str | None
    carro_apoio: str | None
    action: RecalcAction
    motivo: str | None
    bruto_anterior: Decimal | None
    bruto_novo: Decimal | None
    valor_avaria: Decimal
    liquido_anterior: Decimal | None
    liquido_novo: Decimal | None
    percentual_anterior: Decimal | None
    percentual_novo: Decimal | None
    pagamento_status: str | None = None
    pagamento_codigo: str | None = None

    def to_dict(self) -> dict[str, object]:
        return {
            "id_frete": self.id_frete,
            "codigo_frete": self.codigo_frete,
            "data_servico": self.data_servico.isoformat(),
            "tipo_caminhao": self.tipo_caminhao,
            "carro_apoio": self.carro_apoio,
            "acao": self.action,
            "motivo": self.motivo,
            "bruto_anterior": str(self.bruto_anterior) if self.bruto_anterior is not None else None,
            "bruto_novo": str(self.bruto_novo) if self.bruto_novo is not None else None,
            "valor_avaria": str(self.valor_avaria),
            "liquido_anterior": (
                str(self.liquido_anterior) if self.liquido_anterior is not None else None
            ),
            "liquido_novo": str(self.liquido_novo) if self.liquido_novo is not None else None,
            "percentual_anterior": (
                str(self.percentual_anterior) if self.percentual_anterior is not None else None
            ),
            "percentual_novo": (
                str(self.percentual_novo) if self.percentual_novo is not None else None
            ),
            "pagamento_status": self.pagamento_status,
            "pagamento_codigo": self.pagamento_codigo,
        }


@dataclass(frozen=True)
class RecalculationReport:
    """Consolidado da simulação (`--dry-run`) ou execução (`--apply`)."""

    from_date: date
    applied: bool
    total_encontrados: int
    elegiveis_atualizacao: int
    atualizados: int
    ja_atualizados: int
    cancelados: int
    ignorados_pagamento_fechado: int
    ignorados_valor_manual: int
    ignorados_importacao_historica: int
    ignorados_sem_tipo_caminhao: int
    soma_delta_bruto: Decimal
    soma_delta_liquido: Decimal
    itens: list[FreightRecalculationItem]

    def to_dict(self) -> dict[str, object]:
        return {
            "vigencia_a_partir_de": self.from_date.isoformat(),
            "modo": "APPLY" if self.applied else "DRY_RUN",
            "total_encontrados": self.total_encontrados,
            "elegiveis_atualizacao": self.elegiveis_atualizacao,
            "atualizados": self.atualizados,
            "ja_atualizados": self.ja_atualizados,
            "cancelados": self.cancelados,
            "ignorados_pagamento_fechado": self.ignorados_pagamento_fechado,
            "ignorados_valor_manual": self.ignorados_valor_manual,
            "ignorados_importacao_historica": self.ignorados_importacao_historica,
            "ignorados_sem_tipo_caminhao": self.ignorados_sem_tipo_caminhao,
            "soma_delta_bruto": str(self.soma_delta_bruto),
            "soma_delta_liquido": str(self.soma_delta_liquido),
            "itens": [item.to_dict() for item in self.itens],
        }


def _utc_now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _money(value: Decimal) -> Decimal:
    return value.quantize(CENT, rounding=ROUND_HALF_UP)


def _extract_support_car(detail: dict[str, object]) -> Literal["SAVEIRO", "KIA_BONGO"] | None:
    raw = detail.get("carro_apoio")
    if raw == "SAVEIRO":
        return "SAVEIRO"
    if raw == "KIA_BONGO":
        return "KIA_BONGO"
    return None


def _extract_optional_text(detail: dict[str, object], key: str) -> str | None:
    raw = detail.get(key)
    if not isinstance(raw, str):
        return None
    cleaned = " ".join(raw.split())
    return cleaned or None


def _calculate_expected_paulo_cruz(freight: Frete) -> FreightCalculation:
    """Chama a calculadora oficial do módulo usando os dados persistidos do frete."""
    detail = freight.detalhe_calculo if isinstance(freight.detalhe_calculo, dict) else {}
    route = (freight.rota_cidade or "").strip()
    safe_route = route if len(route) >= 2 else "Paulo Cruz"
    safe_transporter = (freight.nome_transportador or "").strip()
    if len(safe_transporter) < 2:
        safe_transporter = "Paulo Cruz"

    payload = FreightInput(
        data_servico=freight.data_servico,
        tipo_transporte="TRANSPORTADORA",
        nome_transportador=safe_transporter,
        id_motorista_agregado=None,
        id_motorista_transportadora=freight.id_motorista_transportadora or 1,
        codigo_fonte_tarifa="PAULO_CRUZ",
        rota_cidade=safe_route,
        km_inicial=None,
        km_final=None,
        quantidade_entregas=(
            freight.quantidade_entregas if freight.quantidade_entregas is not None else 0
        ),
        peso_kg=freight.peso_kg if freight.peso_kg is not None else Decimal("0"),
        valor_nota=freight.valor_nota,
        valor_frete_bruto=None,
        valor_avaria=freight.valor_avaria,
        quantidade_avarias=freight.quantidade_avarias,
        nome_cliente=_extract_optional_text(detail, "nome_cliente"),
        codigo_cliente=_extract_optional_text(detail, "codigo_cliente"),
        observacao=_extract_optional_text(detail, "observacao"),
        tipo_caminhao=freight.tipo_caminhao,  # type: ignore[arg-type]
        carro_apoio=_extract_support_car(detail),
    )
    return calculate_freight(payload)


def _current_net(freight: Frete) -> Decimal | None:
    if freight.valor_frete_pago is not None:
        return _money(freight.valor_frete_pago)
    if freight.valor_frete_bruto is None:
        return None
    return _money(freight.valor_frete_bruto - freight.valor_avaria)


def _is_already_up_to_date(
    freight: Frete,
    calc: FreightCalculation,
    new_net: Decimal,
) -> bool:
    detail = freight.detalhe_calculo if isinstance(freight.detalhe_calculo, dict) else {}
    return (
        freight.valor_frete_bruto == calc.valor_frete_bruto
        and _current_net(freight) == new_net
        and freight.percentual_frete == calc.percentual_frete
        and freight.status_calculo == calc.status
        and detail.get("vigencia_tarifa_desde") == calc.detalhe.get("vigencia_tarifa_desde")
        and detail.get("valor_fixo") == calc.detalhe.get("valor_fixo")
        and detail.get("valor_carro_apoio") == calc.detalhe.get("valor_carro_apoio")
    )


def _load_cancelled_freight_ids(db: Session, freight_ids: list[int]) -> set[int]:
    if not freight_ids:
        return set()
    rows = db.scalars(
        select(FreteEvento.id_frete).where(
            FreteEvento.id_frete.in_(freight_ids),
            FreteEvento.tipo_evento == "FRETE_CANCELADO",
        )
    ).all()
    return set(rows)


def _load_active_settlements(
    db: Session,
    freight_ids: list[int],
) -> dict[int, tuple[str, str]]:
    """Mapeia `id_frete -> (status_pagamento, codigo_pagamento)` para fechamentos ativos."""
    if not freight_ids:
        return {}
    rows = db.execute(
        select(
            FretePagamentoItem.id_frete,
            FretePagamento.status_pagamento,
            FretePagamento.codigo_pagamento,
        )
        .join(
            FretePagamento,
            FretePagamento.id_frete_pagamento == FretePagamentoItem.id_frete_pagamento,
        )
        .where(
            FretePagamentoItem.id_frete_ativo.in_(freight_ids),
            FretePagamento.status_pagamento.in_(("SOLICITADO", "PAGO")),
        )
    ).all()
    return {int(row[0]): (str(row[1]), str(row[2])) for row in rows}


def _resolve_actor_id(
    db: Session,
    *,
    actor_id: int | None,
    actor_username: str | None,
) -> int | None:
    if actor_id is not None and actor_username is not None:
        raise ValueError("Informe apenas --actor-id OU --actor-username, não ambos.")
    if actor_id is not None:
        user = db.get(Usuario, actor_id)
        if user is None:
            raise ValueError(f"Usuário id={actor_id} não encontrado em op_logistica_usuario.")
        return int(user.id_usuario)
    if actor_username is not None:
        normalized = actor_username.strip()
        user = db.scalar(select(Usuario).where(Usuario.username == normalized))
        if user is None:
            raise ValueError(
                f"Usuário username={normalized!r} não encontrado em op_logistica_usuario."
            )
        return int(user.id_usuario)
    return None


def recalculate_paulo_cruz_freights(
    db: Session,
    *,
    from_date: date = DEFAULT_FROM_DATE,
    apply: bool = False,
    scale_manual_ids: set[int] | None = None,
    manual_multiplier: Decimal = DEFAULT_MANUAL_MULTIPLIER,
    include_settled: bool = False,
    actor_id: int | None = None,
    actor_username: str | None = None,
) -> RecalculationReport:
    """Inspeciona e (quando `apply=True`) recalcula fretes Paulo Cruz a partir de `from_date`."""
    resolved_actor_id = _resolve_actor_id(
        db,
        actor_id=actor_id,
        actor_username=actor_username,
    )
    approved_manual_ids = scale_manual_ids or set()

    freights = list(
        db.scalars(
            select(Frete)
            .where(
                Frete.codigo_fonte_tarifa == "PAULO_CRUZ",
                Frete.data_servico >= from_date,
            )
            .order_by(Frete.data_servico.asc(), Frete.id_frete.asc())
        ).all()
    )
    freight_ids = [int(f.id_frete) for f in freights]
    cancelled_ids = _load_cancelled_freight_ids(db, freight_ids)
    active_settlements = _load_active_settlements(db, freight_ids)

    items: list[FreightRecalculationItem] = []
    elegiveis = 0
    atualizados = 0
    ja_atualizados = 0
    cancelados = 0
    ignorados_pagamento = 0
    ignorados_manual = 0
    ignorados_historico = 0
    ignorados_sem_caminhao = 0
    soma_delta_bruto = Decimal("0.00")
    soma_delta_liquido = Decimal("0.00")
    now = _utc_now()

    try:
        for freight in freights:
            detail = freight.detalhe_calculo if isinstance(freight.detalhe_calculo, dict) else {}
            support_car = _extract_support_car(detail)
            old_gross = (
                _money(freight.valor_frete_bruto)
                if freight.valor_frete_bruto is not None
                else None
            )
            old_net = _current_net(freight)
            settlement = active_settlements.get(int(freight.id_frete))
            settlement_status = settlement[0] if settlement else None
            settlement_code = settlement[1] if settlement else None

            if int(freight.id_frete) in cancelled_ids:
                cancelados += 1
                items.append(
                    FreightRecalculationItem(
                        id_frete=int(freight.id_frete),
                        codigo_frete=freight.codigo_frete,
                        data_servico=freight.data_servico,
                        tipo_caminhao=freight.tipo_caminhao,
                        carro_apoio=support_car,
                        action="CANCELADO",
                        motivo="Frete cancelado nunca é recalculado.",
                        bruto_anterior=old_gross,
                        bruto_novo=old_gross,
                        valor_avaria=_money(freight.valor_avaria),
                        liquido_anterior=old_net,
                        liquido_novo=old_net,
                        percentual_anterior=freight.percentual_frete,
                        percentual_novo=freight.percentual_frete,
                        pagamento_status=settlement_status,
                        pagamento_codigo=settlement_code,
                    )
                )
                continue

            if not freight.tipo_caminhao:
                ignorados_sem_caminhao += 1
                items.append(
                    FreightRecalculationItem(
                        id_frete=int(freight.id_frete),
                        codigo_frete=freight.codigo_frete,
                        data_servico=freight.data_servico,
                        tipo_caminhao=None,
                        carro_apoio=support_car,
                        action="SEM_TIPO_CAMINHAO",
                        motivo="Sem tipo_caminhao preenchido para consultar a tabela Paulo Cruz.",
                        bruto_anterior=old_gross,
                        bruto_novo=None,
                        valor_avaria=_money(freight.valor_avaria),
                        liquido_anterior=old_net,
                        liquido_novo=None,
                        percentual_anterior=freight.percentual_frete,
                        percentual_novo=None,
                        pagamento_status=settlement_status,
                        pagamento_codigo=settlement_code,
                    )
                )
                continue

            calc = _calculate_expected_paulo_cruz(freight)
            if calc.status != "CALCULADO" or calc.valor_frete_bruto is None:
                ignorados_sem_caminhao += 1
                items.append(
                    FreightRecalculationItem(
                        id_frete=int(freight.id_frete),
                        codigo_frete=freight.codigo_frete,
                        data_servico=freight.data_servico,
                        tipo_caminhao=freight.tipo_caminhao,
                        carro_apoio=support_car,
                        action="SEM_TIPO_CAMINHAO",
                        motivo=calc.motivo_pendencia or "Calculadora retornou pendência.",
                        bruto_anterior=old_gross,
                        bruto_novo=None,
                        valor_avaria=_money(freight.valor_avaria),
                        liquido_anterior=old_net,
                        liquido_novo=None,
                        percentual_anterior=freight.percentual_frete,
                        percentual_novo=None,
                        pagamento_status=settlement_status,
                        pagamento_codigo=settlement_code,
                    )
                )
                continue

            new_gross = _money(calc.valor_frete_bruto)
            new_net = _money(new_gross - freight.valor_avaria)
            new_ratio = calc.percentual_frete

            if settlement is not None and not include_settled:
                ignorados_pagamento += 1
                items.append(
                    FreightRecalculationItem(
                        id_frete=int(freight.id_frete),
                        codigo_frete=freight.codigo_frete,
                        data_servico=freight.data_servico,
                        tipo_caminhao=freight.tipo_caminhao,
                        carro_apoio=support_car,
                        action="PAGAMENTO_FECHADO",
                        motivo=(
                            f"Vinculado ao fechamento {settlement_code} ({settlement_status}). "
                            "Revise ou estorne o pagamento antes, ou use --include-settled."
                        ),
                        bruto_anterior=old_gross,
                        bruto_novo=new_gross,
                        valor_avaria=_money(freight.valor_avaria),
                        liquido_anterior=old_net,
                        liquido_novo=new_net,
                        percentual_anterior=freight.percentual_frete,
                        percentual_novo=new_ratio,
                        pagamento_status=settlement_status,
                        pagamento_codigo=settlement_code,
                    )
                )
                continue

            if isinstance(detail.get("importacao_planilha"), dict):
                ignorados_historico += 1
                items.append(
                    FreightRecalculationItem(
                        id_frete=int(freight.id_frete),
                        codigo_frete=freight.codigo_frete,
                        data_servico=freight.data_servico,
                        tipo_caminhao=freight.tipo_caminhao,
                        carro_apoio=support_car,
                        action="IMPORTACAO_HISTORICA",
                        motivo="Frete importado de planilha histórica; requer conferência manual.",
                        bruto_anterior=old_gross,
                        bruto_novo=new_gross,
                        valor_avaria=_money(freight.valor_avaria),
                        liquido_anterior=old_net,
                        liquido_novo=new_net,
                        percentual_anterior=freight.percentual_frete,
                        percentual_novo=new_ratio,
                        pagamento_status=settlement_status,
                        pagamento_codigo=settlement_code,
                    )
                )
                continue

            is_manual = bool(detail.get("valor_frete_bruto_informado_manualmente"))
            if is_manual:
                reajuste_info = detail.get("reajuste_tarifario")
                if (
                    isinstance(reajuste_info, dict)
                    and reajuste_info.get("origem") == AUDIT_ORIGIN
                ):
                    ja_atualizados += 1
                    items.append(
                        FreightRecalculationItem(
                            id_frete=int(freight.id_frete),
                            codigo_frete=freight.codigo_frete,
                            data_servico=freight.data_servico,
                            tipo_caminhao=freight.tipo_caminhao,
                            carro_apoio=support_car,
                            action="JA_ATUALIZADO",
                            motivo="Frete manual já recebeu o reajuste de +5% anteriormente.",
                            bruto_anterior=old_gross,
                            bruto_novo=old_gross,
                            valor_avaria=_money(freight.valor_avaria),
                            liquido_anterior=old_net,
                            liquido_novo=old_net,
                            percentual_anterior=freight.percentual_frete,
                            percentual_novo=freight.percentual_frete,
                            pagamento_status=settlement_status,
                            pagamento_codigo=settlement_code,
                        )
                    )
                    continue

                if int(freight.id_frete) not in approved_manual_ids or old_gross is None:
                    ignorados_manual += 1
                    scaled_preview = (
                        _money(old_gross * manual_multiplier) if old_gross is not None else None
                    )
                    scaled_net_preview = (
                        _money(scaled_preview - freight.valor_avaria)
                        if scaled_preview is not None
                        else None
                    )
                    items.append(
                        FreightRecalculationItem(
                            id_frete=int(freight.id_frete),
                            codigo_frete=freight.codigo_frete,
                            data_servico=freight.data_servico,
                            tipo_caminhao=freight.tipo_caminhao,
                            carro_apoio=support_car,
                            action="VALOR_MANUAL",
                            motivo=(
                                f"Valor manual (tarifa unitária={new_gross}; "
                                f"+5% sobre manual={scaled_preview}). "
                                "Use --scale-manual-ids <ids> somente para os IDs aprovados."
                            ),
                            bruto_anterior=old_gross,
                            bruto_novo=scaled_preview,
                            valor_avaria=_money(freight.valor_avaria),
                            liquido_anterior=old_net,
                            liquido_novo=scaled_net_preview,
                            percentual_anterior=freight.percentual_frete,
                            percentual_novo=freight.percentual_frete,
                            pagamento_status=settlement_status,
                            pagamento_codigo=settlement_code,
                        )
                    )
                    continue

                # Frete manual aprovado via --scale-manual-ids: aplica +5% sobre o bruto manual.
                new_gross = _money(old_gross * manual_multiplier)
                new_net = _money(new_gross - freight.valor_avaria)
                new_ratio = (
                    (new_gross / freight.valor_nota).quantize(
                        Decimal("0.000001"), rounding=ROUND_HALF_UP
                    )
                    if freight.valor_nota is not None and freight.valor_nota != 0
                    else None
                )
            elif _is_already_up_to_date(freight, calc, new_net):
                ja_atualizados += 1
                items.append(
                    FreightRecalculationItem(
                        id_frete=int(freight.id_frete),
                        codigo_frete=freight.codigo_frete,
                        data_servico=freight.data_servico,
                        tipo_caminhao=freight.tipo_caminhao,
                        carro_apoio=support_car,
                        action="JA_ATUALIZADO",
                        motivo="Frete já está com os valores da vigência de 01/12/2026.",
                        bruto_anterior=old_gross,
                        bruto_novo=new_gross,
                        valor_avaria=_money(freight.valor_avaria),
                        liquido_anterior=old_net,
                        liquido_novo=new_net,
                        percentual_anterior=freight.percentual_frete,
                        percentual_novo=new_ratio,
                        pagamento_status=settlement_status,
                        pagamento_codigo=settlement_code,
                    )
                )
                continue

            elegiveis += 1
            if old_gross is not None:
                soma_delta_bruto += new_gross - old_gross
            if old_net is not None:
                soma_delta_liquido += new_net - old_net

            items.append(
                FreightRecalculationItem(
                    id_frete=int(freight.id_frete),
                    codigo_frete=freight.codigo_frete,
                    data_servico=freight.data_servico,
                    tipo_caminhao=freight.tipo_caminhao,
                    carro_apoio=support_car,
                    action="ATUALIZAR",
                    motivo="Reajuste +5% sobre valor manual aprovado." if is_manual else None,
                    bruto_anterior=old_gross,
                    bruto_novo=new_gross,
                    valor_avaria=_money(freight.valor_avaria),
                    liquido_anterior=old_net,
                    liquido_novo=new_net,
                    percentual_anterior=freight.percentual_frete,
                    percentual_novo=new_ratio,
                    pagamento_status=settlement_status,
                    pagamento_codigo=settlement_code,
                )
            )

            if apply:
                if is_manual:
                    merged_detail: dict[str, object] = {
                        **detail,
                        "retrato_tarifas_em": calc.detalhe.get("retrato_tarifas_em"),
                        "hash_retrato_tarifas": calc.detalhe.get("hash_retrato_tarifas"),
                        "vigencia_tarifa_desde": calc.detalhe.get("vigencia_tarifa_desde"),
                        "valor_frete_bruto_tarifado": str(calc.valor_frete_bruto),
                        "percentual_frete": str(new_ratio) if new_ratio is not None else None,
                    }
                else:
                    merged_detail = {
                        **detail,
                        **calc.detalhe,
                    }
                merged_detail["reajuste_tarifario"] = {
                    "origem": AUDIT_ORIGIN,
                    "modo": "ESCALA_MANUAL_5PCT" if is_manual else "TABELA_VIGENTE_2026_12_01",
                    "motivo": "Reajuste de 5% na tabela Paulo Cruz a partir de 01/12/2026",
                    "vigencia_desde": calc.detalhe.get("vigencia_tarifa_desde"),
                    "aplicado_em": now.isoformat(),
                    "valor_frete_bruto_anterior": str(old_gross) if old_gross is not None else None,
                    "valor_frete_pago_anterior": str(old_net) if old_net is not None else None,
                }

                before_snapshot = {
                    "valor_frete_bruto": str(old_gross) if old_gross is not None else None,
                    "valor_frete_pago": str(old_net) if old_net is not None else None,
                    "percentual_frete": (
                        str(freight.percentual_frete)
                        if freight.percentual_frete is not None
                        else None
                    ),
                    "valor_carro_apoio": detail.get("valor_carro_apoio"),
                    "vigencia_tarifa_desde": detail.get("vigencia_tarifa_desde"),
                }

                freight.valor_frete_bruto = new_gross
                freight.valor_frete_pago = new_net
                freight.percentual_frete = new_ratio
                freight.status_calculo = calc.status
                freight.motivo_pendencia = calc.motivo_pendencia
                freight.detalhe_calculo = merged_detail

                after_snapshot = {
                    "valor_frete_bruto": str(new_gross),
                    "valor_frete_pago": str(new_net),
                    "percentual_frete": str(new_ratio) if new_ratio is not None else None,
                    "valor_carro_apoio": calc.detalhe.get("valor_carro_apoio"),
                    "vigencia_tarifa_desde": calc.detalhe.get("vigencia_tarifa_desde"),
                }

                db.add(
                    FreteEvento(
                        id_frete=freight.id_frete,
                        id_usuario_ator=(
                            resolved_actor_id
                            if resolved_actor_id is not None
                            else int(freight.criado_por)
                        ),
                        tipo_evento="FRETE_ATUALIZADO",
                        ocorrido_em=now,
                        detalhes={
                            "origem": AUDIT_ORIGIN,
                            "motivo": "Reajuste de 5% na tabela Paulo Cruz a partir de 01/12/2026",
                            "antes": before_snapshot,
                            "depois": after_snapshot,
                        },
                    )
                )
                atualizados += 1

        if apply:
            db.commit()
    except Exception:
        if apply:
            db.rollback()
        raise

    return RecalculationReport(
        from_date=from_date,
        applied=apply,
        total_encontrados=len(freights),
        elegiveis_atualizacao=elegiveis,
        atualizados=atualizados,
        ja_atualizados=ja_atualizados,
        cancelados=cancelados,
        ignorados_pagamento_fechado=ignorados_pagamento,
        ignorados_valor_manual=ignorados_manual,
        ignorados_importacao_historica=ignorados_historico,
        ignorados_sem_tipo_caminhao=ignorados_sem_caminhao,
        soma_delta_bruto=_money(soma_delta_bruto),
        soma_delta_liquido=_money(soma_delta_liquido),
        itens=items,
    )


def _format_report_text(report: RecalculationReport) -> str:
    mode_label = (
        "APPLY (ALTERAÇÕES GRAVADAS)"
        if report.applied
        else "DRY-RUN (SIMULAÇÃO — NADA GRAVADO)"
    )
    lines = [
        (
            f"=== Recálculo Paulo Cruz (+5% a partir de {report.from_date.isoformat()}) "
            f"— {mode_label} ==="
        ),
        f"Total encontrados (>= {report.from_date.isoformat()}): {report.total_encontrados}",
        f"  - Elegíveis para atualização: {report.elegiveis_atualizacao}"
        + (f" (gravados: {report.atualizados})" if report.applied else ""),
        f"  - Já atualizados (idempotente): {report.ja_atualizados}",
        f"  - Cancelados (ignorados): {report.cancelados}",
        f"  - Com pagamento fechado (bloqueados): {report.ignorados_pagamento_fechado}",
        f"  - Com valor manual (bloqueados): {report.ignorados_valor_manual}",
        f"  - Importação histórica (bloqueados): {report.ignorados_importacao_historica}",
        f"  - Sem tipo de caminhão (bloqueados): {report.ignorados_sem_tipo_caminhao}",
        f"Impacto total bruto:   +R$ {report.soma_delta_bruto}",
        f"Impacto total líquido: +R$ {report.soma_delta_liquido}",
        "",
    ]
    for item in report.itens:
        apoio = f" + apoio={item.carro_apoio}" if item.carro_apoio else ""
        note = f" | {item.motivo}" if item.motivo else ""
        lines.append(
            f"[{item.action}] id={item.id_frete} data={item.data_servico.isoformat()} "
            f"caminhao={item.tipo_caminhao or '-'}{apoio} | "
            f"bruto: {item.bruto_anterior} -> {item.bruto_novo} | "
            f"avaria: {item.valor_avaria} | "
            f"liquido: {item.liquido_anterior} -> {item.liquido_novo}{note}"
        )
    return "\n".join(lines)


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Simula (--dry-run, padrão) ou aplica (--apply) o reajuste de +5% nos "
            "fretes Paulo Cruz a partir de 01/12/2026."
        )
    )
    parser.add_argument(
        "--from-date",
        type=date.fromisoformat,
        default=DEFAULT_FROM_DATE,
        help="Data inicial de serviço no formato YYYY-MM-DD (padrão: 2026-12-01).",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Persiste as alterações em transação única e grava eventos de auditoria.",
    )
    parser.add_argument(
        "--scale-manual-ids",
        type=str,
        default="",
        help=(
            "Lista separada por vírgula de id_frete manuais explicitamente aprovados "
            "para receber +5% sobre o bruto manual (ex.: 344,350,351)."
        ),
    )
    parser.add_argument(
        "--include-settled",
        action="store_true",
        help="Também recalcula fretes já vinculados a pagamentos SOLICITADO/PAGO.",
    )
    parser.add_argument(
        "--actor-id",
        type=int,
        default=None,
        help="ID do usuário em op_logistica_usuario registrado como ator na auditoria.",
    )
    parser.add_argument(
        "--actor-username",
        type=str,
        default=None,
        help="Username do usuário em op_logistica_usuario registrado como ator na auditoria.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="as_json",
        help="Imprime o relatório completo em JSON.",
    )
    return parser.parse_args(argv)


def _parse_id_list(raw: str) -> set[int]:
    ids: set[int] = set()
    for part in raw.split(","):
        cleaned = part.strip()
        if not cleaned:
            continue
        if not cleaned.isdigit():
            raise ValueError(f"ID inválido em --scale-manual-ids: {cleaned!r}")
        ids.add(int(cleaned))
    return ids


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    scale_manual_ids = _parse_id_list(args.scale_manual_ids)
    settings = get_settings()
    if not settings.op_logistica_database_url:
        print("Erro: OP_LOGISTICA_DATABASE_URL não está configurada.", file=sys.stderr)
        return 1
    db_name = make_url(settings.op_logistica_database_url).database or "(desconhecido)"
    tunnel_started = False
    try:
        start_database_tunnel()
        tunnel_started = True
        factory = get_session_factory()
        if factory is None:
            print("Erro: OP_LOGISTICA_DATABASE_URL não está configurada.", file=sys.stderr)
            return 1
        with factory() as db:
            report = recalculate_paulo_cruz_freights(
                db,
                from_date=args.from_date,
                apply=args.apply,
                scale_manual_ids=scale_manual_ids,
                include_settled=args.include_settled,
                actor_id=args.actor_id,
                actor_username=args.actor_username,
            )
    finally:
        dispose_engine()
        if tunnel_started:
            stop_database_tunnel()

    if args.as_json:
        payload = {
            "ambiente": settings.app_env,
            "banco": db_name,
            **report.to_dict(),
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(f"Ambiente: {settings.app_env} | Banco: {db_name}")
        print(_format_report_text(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
