"""Motor de reconhecimento facial 1:N no servidor (Decisão 2B: consulta direta sem cache em RAM)."""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

from sqlalchemy.orm import Session

from . import repository
from .crypto import FACE_VECTOR_DIMENSIONS, decrypt_face_vector

type FaceRole = Literal["PASSAGEIRO", "MOTORISTA"]
type SingleMatchStatus = Literal["RECONHECIDO", "NAO_RECONHECIDO", "AMBIGUO"]
type DualMatchStatus = Literal[
    "RECONHECIDO",
    "NAO_RECONHECIDO",
    "AMBIGUO",
    "LEITURAS_DIVERGENTES",
]


@dataclass(frozen=True)
class FaceCandidate:
    """Pessoa ativa com vetores faciais já descriptografados exclusivamente para a requisição atual."""

    id_pessoa: int
    nome_completo: str
    matricula: str
    vetores: tuple[tuple[float, ...], ...]


@dataclass(frozen=True)
class SingleReadingMatch:
    """Resultado da comparação 1:N de uma única leitura de rosto contra todos os candidatos."""

    status: SingleMatchStatus
    best_candidate: FaceCandidate | None
    second_candidate: FaceCandidate | None
    best_distance: float | None
    second_distance: float | None


@dataclass(frozen=True)
class DualReadingMatch:
    """Resultado consolidado exigindo concordância entre 2 leituras consecutivas do mesmo toque."""

    status: DualMatchStatus
    pessoa: FaceCandidate | None
    candidata_1: FaceCandidate | None
    candidata_2: FaceCandidate | None
    distancia_melhor: float | None
    distancia_segunda: float | None


def validate_reading_vector(vector: Sequence[float]) -> tuple[float, ...]:
    """Garante 128 dimensões numéricas finitas antes da comparação matemática."""
    if len(vector) != FACE_VECTOR_DIMENSIONS:
        raise ValueError(
            f"Cada leitura facial deve ter exatamente {FACE_VECTOR_DIMENSIONS} dimensões."
        )
    parsed = tuple(float(v) for v in vector)
    if any(not math.isfinite(v) for v in parsed):
        raise ValueError("A leitura facial contém valores inválidos (NaN ou Inf).")
    return parsed


def euclidean_distance(a: Sequence[float], b: Sequence[float]) -> float:
    """Distância euclidiana em 128 dimensões (mesma métrica do @vladmandic/face-api)."""
    return math.dist(a, b)


def match_single_reading(
    probe: Sequence[float],
    candidates: Sequence[FaceCandidate],
    *,
    threshold: float,
    margin: float,
) -> SingleReadingMatch:
    """Executa busca 1:N aplicando limiar máximo e margem mínima para a 2ª pessoa mais próxima."""
    probe_vec = validate_reading_vector(probe)
    if not candidates:
        return SingleReadingMatch(
            status="NAO_RECONHECIDO",
            best_candidate=None,
            second_candidate=None,
            best_distance=None,
            second_distance=None,
        )

    ranked: list[tuple[float, FaceCandidate]] = []
    for candidate in candidates:
        if not candidate.vetores:
            continue
        best_for_person = min(euclidean_distance(probe_vec, template) for template in candidate.vetores)
        ranked.append((best_for_person, candidate))

    if not ranked:
        return SingleReadingMatch(
            status="NAO_RECONHECIDO",
            best_candidate=None,
            second_candidate=None,
            best_distance=None,
            second_distance=None,
        )

    ranked.sort(key=lambda entry: entry[0])
    best_dist, best_cand = ranked[0]
    second_dist, second_cand = ranked[1] if len(ranked) > 1 else (None, None)

    if best_dist > threshold:
        return SingleReadingMatch(
            status="NAO_RECONHECIDO",
            best_candidate=best_cand,
            second_candidate=second_cand,
            best_distance=best_dist,
            second_distance=second_dist,
        )

    if second_dist is not None and (second_dist - best_dist) < margin:
        return SingleReadingMatch(
            status="AMBIGUO",
            best_candidate=best_cand,
            second_candidate=second_cand,
            best_distance=best_dist,
            second_distance=second_dist,
        )

    return SingleReadingMatch(
        status="RECONHECIDO",
        best_candidate=best_cand,
        second_candidate=second_cand,
        best_distance=best_dist,
        second_distance=second_dist,
    )


def match_two_readings(
    readings: Sequence[Sequence[float]],
    candidates: Sequence[FaceCandidate],
    *,
    threshold: float,
    margin: float,
) -> DualReadingMatch:
    """Exige 2 leituras consecutivas válidas apontando para a mesma pessoa (Regra 5.4)."""
    if len(readings) != 2:
        raise ValueError("São necessárias exatamente 2 leituras consecutivas para reconhecimento.")

    first = match_single_reading(readings[0], candidates, threshold=threshold, margin=margin)
    second = match_single_reading(readings[1], candidates, threshold=threshold, margin=margin)

    if (
        first.status == "RECONHECIDO"
        and second.status == "RECONHECIDO"
        and first.best_candidate is not None
        and second.best_candidate is not None
    ):
        if first.best_candidate.id_pessoa == second.best_candidate.id_pessoa:
            # Conservador: preserva a leitura de maior distância para auditoria coerente com limiar/margem.
            chosen = (
                first
                if (first.best_distance or 0.0) >= (second.best_distance or 0.0)
                else second
            )
            return DualReadingMatch(
                status="RECONHECIDO",
                pessoa=chosen.best_candidate,
                candidata_1=chosen.best_candidate,
                candidata_2=chosen.second_candidate,
                distancia_melhor=chosen.best_distance,
                distancia_segunda=chosen.second_distance,
            )
        return DualReadingMatch(
            status="LEITURAS_DIVERGENTES",
            pessoa=None,
            candidata_1=first.best_candidate,
            candidata_2=second.best_candidate,
            distancia_melhor=first.best_distance,
            distancia_segunda=second.best_distance,
        )

    if first.status == "AMBIGUO" or second.status == "AMBIGUO":
        amb = first if first.status == "AMBIGUO" else second
        return DualReadingMatch(
            status="AMBIGUO",
            pessoa=None,
            candidata_1=amb.best_candidate,
            candidata_2=amb.second_candidate,
            distancia_melhor=amb.best_distance,
            distancia_segunda=amb.second_distance,
        )

    if first.status == "RECONHECIDO" or second.status == "RECONHECIDO":
        matched = first if first.status == "RECONHECIDO" else second
        other = second if first.status == "RECONHECIDO" else first
        return DualReadingMatch(
            status="LEITURAS_DIVERGENTES",
            pessoa=None,
            candidata_1=matched.best_candidate,
            candidata_2=other.best_candidate,
            distancia_melhor=matched.best_distance,
            distancia_segunda=other.best_distance,
        )

    # Ambas deram NAO_RECONHECIDO: devolve a tentativa mais próxima para diagnóstico/pendência.
    closest = (
        first
        if second.best_distance is None
        or (first.best_distance is not None and first.best_distance <= second.best_distance)
        else second
    )
    return DualReadingMatch(
        status="NAO_RECONHECIDO",
        pessoa=None,
        candidata_1=closest.best_candidate,
        candidata_2=closest.second_candidate,
        distancia_melhor=closest.best_distance,
        distancia_segunda=closest.second_distance,
    )


def load_active_candidates(
    db: Session,
    *,
    role: FaceRole,
    expected_model_version: str,
    biometry_key: bytes,
) -> list[FaceCandidate]:
    """Busca direta (stateless) dos templates ativos do papel e versão esperados (Decisão 2B)."""
    rows = repository.list_active_templates_by_role(
        db,
        role=role,
        versao_modelo=expected_model_version,
    )
    grouped: dict[int, tuple[str, str, list[tuple[float, ...]]]] = {}
    for pessoa, template in rows:
        vec = decrypt_face_vector(template.vetor, biometry_key)
        entry = grouped.get(pessoa.id_pessoa)
        if entry is None:
            grouped[pessoa.id_pessoa] = (pessoa.nome_completo, pessoa.matricula, [vec])
        else:
            entry[2].append(vec)

    return [
        FaceCandidate(
            id_pessoa=id_pessoa,
            nome_completo=nome,
            matricula=matricula,
            vetores=tuple(vectors),
        )
        for id_pessoa, (nome, matricula, vectors) in grouped.items()
    ]
