"""Leitura do retrato das tabelas de tarifa recebidas para o primeiro corte."""

from __future__ import annotations

import json
import re
import unicodedata
from datetime import date
from decimal import Decimal
from functools import lru_cache
from hashlib import sha256
from pathlib import Path
from typing import Any

PAULO_CRUZ_VEHICLE_CODE_BY_NAME: dict[str, str] = {
    "SAVEIRO": "SAVEIRO",
    "KIA BONGO": "KIA_BONGO",
    "CAMINHAO 3/4": "CAMINHAO_3_4",
    "CAMINHAO TOCO": "CAMINHAO_TOCO",
}

JUST_IN_TIME_ZONE_GROUPS: tuple[tuple[str, str, tuple[str, ...]], ...] = (
    (
        "RIO_DE_JANEIRO",
        "Rio de Janeiro",
        (
            "ZONA_OESTE_1",
            "ZONA_OESTE_2",
            "ZONA_SUL",
            "BAIXADA_FLUMINENSE",
            "ZONA_NORTE_1",
            "ZONA_NORTE_2",
        ),
    ),
    (
        "REGIAO_SERRANA",
        "Região Serrana",
        ("REGI_O_SERRANA_1", "REGI_O_SERRANA_2"),
    ),
    (
        "COSTA_VERDE",
        "Costa Verde",
        ("COSTA_VERDE_1", "COSTA_VERDE_2"),
    ),
    (
        "VALE_DO_PARAIBA",
        "Vale do Paraíba",
        ("VALE_DO_PARAIBA1", "VALE_DO_PARAIBA_2"),
    ),
)
JUST_IN_TIME_ZONE_LABELS = {
    "VALE_DO_PARAIBA1": "VALE DO PARAÍBA 1",
    "VALE_DO_PARAIBA_2": "VALE DO PARAÍBA 2",
}


@lru_cache(maxsize=1)
def tariff_data() -> dict[str, Any]:
    """Carrega uma vez o retrato JSON e calcula seu hash para rastreabilidade."""
    path = Path(__file__).with_name("initial_tariffs.json")
    content = path.read_bytes()
    data = json.loads(content)
    data["snapshot_hash"] = sha256(content).hexdigest()
    return data


def normalize_label(value: str) -> str:
    """Remove acentos e uniformiza espaços/caixa para comparar nomes de rota."""
    ascii_value = unicodedata.normalize("NFKD", value.strip())
    ascii_value = "".join(char for char in ascii_value if not unicodedata.combining(char))
    return re.sub(r"\s+", " ", ascii_value).upper()


def just_in_time_zone_codes() -> frozenset[str]:
    """Códigos de tarifas JIT permitidos nas regiões atualmente atendidas."""
    return frozenset(
        code
        for _, _, zone_codes in JUST_IN_TIME_ZONE_GROUPS
        for code in zone_codes
    )


def paulo_cruz_ordered_schedules(
    data: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Retorna as vigências da tabela Paulo Cruz em ordem cronológica."""
    catalog = tariff_data() if data is None else data
    raw_schedules = catalog.get("paulo_cruz_vigencias")
    if isinstance(raw_schedules, list) and raw_schedules:
        return sorted(
            raw_schedules,
            key=lambda item: (
                0 if item.get("effective_from") is None else 1,
                str(item.get("effective_from") or ""),
            ),
        )
    return [
        {
            "effective_from": None,
            "description": "Tabela Paulo Cruz",
            "vehicles": list(catalog.get("paulo_cruz", [])),
        }
    ]


def paulo_cruz_schedule_for_date(
    service_date: date | None,
    data: dict[str, Any] | None = None,
) -> tuple[str | None, list[dict[str, Any]]]:
    """Seleciona a vigência da tabela Paulo Cruz aplicável a `service_date`.

    Se `service_date` for `None`, devolve a vigência mais recente configurada.
    """
    ordered = paulo_cruz_ordered_schedules(data)
    selected_from: str | None = None
    selected_vehicles: list[dict[str, Any]] = []
    for entry in ordered:
        raw_from = entry.get("effective_from")
        if raw_from is None:
            selected_from = None
            selected_vehicles = list(entry.get("vehicles", []))
            continue
        effective_date = date.fromisoformat(str(raw_from))
        if service_date is None or service_date >= effective_date:
            selected_from = str(raw_from)
            selected_vehicles = list(entry.get("vehicles", []))
    return selected_from, selected_vehicles


def paulo_cruz_price_map_for_schedule(
    vehicles: list[dict[str, Any]],
) -> dict[str, str]:
    """Mapeia os códigos de veículo Paulo Cruz para valores decimais formatados."""
    prices: dict[str, str] = {}
    for row in vehicles:
        code = PAULO_CRUZ_VEHICLE_CODE_BY_NAME.get(normalize_label(str(row.get("vehicle", ""))))
        if code is not None and row.get("price") is not None:
            prices[code] = f"{Decimal(str(row['price'])):.2f}"
    return prices


def tariff_options() -> dict[str, object]:
    """Monta as opções que o formulário precisa sem expor dados pessoais."""
    data = tariff_data()
    jit = data["just_in_time"]
    zones_by_code = {zone["code"]: zone for zone in jit["zones"]}
    additional_headers = jit["additional_tiers"][0]["rates"] if jit["additional_tiers"] else {}
    additional_options = [
        {"codigo": normalize_label(label).replace(" ", "_"), "nome": label}
        for label in additional_headers
    ]
    return {
        "fontes": [
            {"codigo": "AGREGADOS_CD", "nome": "Agregados CD"},
            {"codigo": "JUST_IN_TIME", "nome": "JUST IN TIME"},
            {"codigo": "PAULO_CRUZ", "nome": "Paulo Cruz"},
        ],
        "rotas_agregados_cd": [
            {"codigo": "RIO DAS OSTRAS", "nome": "Rio das Ostras"},
            {"codigo": "MACAE", "nome": "Macaé"},
            {"codigo": "MACAE SERRA", "nome": "Macaé Serra"},
            {"codigo": "CABO FRIO", "nome": "Cabo Frio"},
            {"codigo": "ARMACAO DOS BUZIOS", "nome": "Armação dos Búzios"},
            {"codigo": "SAO PEDRO DA ALDEIA", "nome": "São Pedro da Aldeia"},
            {"codigo": "ARRAIAL DO CABO", "nome": "Arraial do Cabo"},
            {"codigo": "ARARUAMA", "nome": "Araruama"},
            {"codigo": "CAMPOS DOS GOYTACAZES", "nome": "Campos dos Goytacazes"},
        ],
        "zonas_just_in_time": [
            {
                "codigo": region_code,
                "nome": region_name,
                "subzonas": [
                    {
                        "codigo": zones_by_code[zone_code]["code"],
                        "nome": JUST_IN_TIME_ZONE_LABELS.get(
                            zone_code, zones_by_code[zone_code]["label"]
                        ),
                        "areas": zones_by_code[zone_code]["area"],
                    }
                    for zone_code in zone_codes
                    if zone_code in zones_by_code
                ],
            }
            for region_code, region_name, zone_codes in JUST_IN_TIME_ZONE_GROUPS
        ],
        "adicionais_just_in_time": additional_options,
        "tipos_caminhao_paulo_cruz": [
            {"codigo": "SAVEIRO", "nome": "Saveiro"},
            {"codigo": "KIA_BONGO", "nome": "Kia Bongo"},
            {"codigo": "CAMINHAO_3_4", "nome": "Caminhão 3/4"},
            {"codigo": "CAMINHAO_TOCO", "nome": "Caminhão toco"},
        ],
        "tarifas_paulo_cruz_vigencias": [
            {
                "vigente_desde": entry.get("effective_from"),
                "precos": paulo_cruz_price_map_for_schedule(list(entry.get("vehicles", []))),
            }
            for entry in paulo_cruz_ordered_schedules(data)
        ],
        "retrato_tarifas_em": data["snapshot_date"],
        "hash_retrato_tarifas": data["snapshot_hash"],
    }
