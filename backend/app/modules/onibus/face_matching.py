"""Motor de reconhecimento facial 1:N no servidor (Decisão 2B: stateless, sem cache em RAM).

Responsabilidades e garantias de projeto:
- **Isolamento por papel e versão:** compara leituras apenas contra templates ativos do
  papel solicitado (``PASSAGEIRO`` ou ``MOTORISTA``) e da mesma ``versao_modelo``;
- **Segurança contra falsos positivos:** exige simultaneamente distância abaixo do
  limiar, margem mínima para o 2º candidato mais próximo e concordância entre **2
  leituras consecutivas** do mesmo rosto;
- **Transição 128D → 512D:** seleciona automaticamente distância de cosseno para
  embeddings 512D (GhostFaceNet) e distância euclidiana para templates legados 128D;
- **Auto-consistência de cadastro:** valida se as poses capturadas no mesmo cadastro
  pertencem de fato ao mesmo rosto antes de persistir templates no banco.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

from sqlalchemy.orm import Session

from . import repository
from .crypto import (
    SUPPORTED_FACE_VECTOR_DIMENSIONS,
    decrypt_face_vector,
)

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
    """Pessoa ativa com vetores faciais já descriptografados exclusivamente para a requisição atual."""  # noqa: E501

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
    """Valida se um vetor facial possui dimensão suportada (128 ou 512) e valores finitos.

    Raises:
        ValueError: Se a dimensão não for suportada ou houver ``NaN`` / ``Inf``.
    """
    if len(vector) not in SUPPORTED_FACE_VECTOR_DIMENSIONS:
        allowed = " ou ".join(str(d) for d in sorted(SUPPORTED_FACE_VECTOR_DIMENSIONS))
        raise ValueError(f"Cada leitura facial deve ter exatamente {allowed} dimensões.")
    parsed = tuple(float(v) for v in vector)
    if any(not math.isfinite(v) for v in parsed):
        raise ValueError("A leitura facial contém valores inválidos (NaN ou Inf).")
    return parsed


def euclidean_distance(a: Sequence[float], b: Sequence[float]) -> float:
    """Calcula distância euclidiana L2 (métrica padrão dos templates legados 128D)."""
    return math.dist(a, b)


def cosine_distance(a: Sequence[float], b: Sequence[float]) -> float:
    """Calcula distância de cosseno ``1 - cos_sim`` no intervalo ``[0.0, 2.0]``.

    Utilizada nos embeddings 512D do GhostFaceNet (quanto menor, maior a similaridade;
    ``0.0`` indica vetores na mesma direção). Retorna ``2.0`` para vetores degenerados
    de norma nula.
    """
    dot = sum(x * y for x, y in zip(a, b, strict=True))
    norm_a = math.sqrt(sum(x * x for x in a))
    norm_b = math.sqrt(sum(y * y for y in b))
    if norm_a < 1e-12 or norm_b < 1e-12:
        return 2.0
    cos_sim = max(-1.0, min(1.0, dot / (norm_a * norm_b)))
    return 1.0 - cos_sim


def vector_distance(a: Sequence[float], b: Sequence[float]) -> float:
    """Aplica a métrica adequada à dimensão do modelo: cosseno (512D) ou euclidiana (128D)."""
    if len(a) != len(b):
        raise ValueError("Dimensões incompatíveis entre leitura e template biométrico.")
    if len(a) == 512:
        return cosine_distance(a, b)
    return euclidean_distance(a, b)


def validate_enrollment_self_consistency(
    vectors: Sequence[Sequence[float]],
    *,
    max_cosine_distance: float = 0.68,
    max_euclidean_distance: float = 0.65,
) -> None:
    """Impede persistir templates divergentes no mesmo cadastro biométrico.

    Compara cada pose secundária contra a primeira amostra (frontal âncora). Bloqueia
    cenários onde outra pessoa entrou na frente da câmera ou uma foto ficou severamente
    borrada durante a sequência de cadastro.

    Raises:
        ValueError: Se alguma amostra divergir acima do limite ou tiver dimensão distinta.
    """
    if len(vectors) < 2:
        return
    parsed = [validate_reading_vector(v) for v in vectors]
    dim = len(parsed[0])
    if any(len(v) != dim for v in parsed[1:]):
        raise ValueError("Todas as amostras do cadastro devem ter a mesma dimensão.")
    limit = max_cosine_distance if dim == 512 else max_euclidean_distance
    anchor = parsed[0]
    for sample in parsed[1:]:
        if vector_distance(anchor, sample) > limit:
            raise ValueError(
                "As amostras faciais capturadas divergiram entre si. Mantenha apenas a mesma "
                "pessoa bem iluminada na câmera e refaça a captura."
            )


def match_single_reading(
    probe: Sequence[float],
    candidates: Sequence[FaceCandidate],
    *,
    threshold: float,
    margin: float,
) -> SingleReadingMatch:
    """Executa busca 1:N de uma leitura contra todos os templates ativos dos candidatos.

    Para cada pessoa, considera a menor distância entre a leitura atual e seus 3 a 5
    templates cadastrados (melhor ângulo). Em seguida ordena os candidatos:
    - Distância do 1º > ``threshold`` → ``NAO_RECONHECIDO``;
    - Diferença ``(2º - 1º) < margin`` → ``AMBIGUO`` (evita confundir rostos parecidos);
    - Caso contrário → ``RECONHECIDO``.
    """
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
        matching_templates = [t for t in candidate.vetores if len(t) == len(probe_vec)]
        if not matching_templates:
            continue
        best_for_person = min(
            vector_distance(probe_vec, template) for template in matching_templates
        )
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
    """Consolida 2 leituras consecutivas exigindo concordância da mesma identidade (Regra 5.4).

    Evita falsos positivos por ruído pontual de um único frame:
    - Ambas ``RECONHECIDO`` para o mesmo ``id_pessoa`` → ``RECONHECIDO`` (guardando a maior
      das duas distâncias para auditoria conservadora);
    - Qualquer divergência de identidade ou apenas 1 leitura reconhecida → ``LEITURAS_DIVERGENTES``;
    - Qualquer leitura ``AMBIGUO`` → ``AMBIGUO``;
    - Ambas fora do limiar → ``NAO_RECONHECIDO`` (preservando o candidato mais próximo).
    """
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
            # Conservador: preserva a leitura de maior distância para auditoria coerente com limiar/margem.  # noqa: E501
            chosen = (
                first if (first.best_distance or 0.0) >= (second.best_distance or 0.0) else second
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
    """Carrega e descriptografa sob demanda os templates ativos do papel e versão esperados.

    Não mantém cache global em memória (Decisão 2B): templates revogados ou recadastrados
    surtem efeito imediato na requisição seguinte e os vetores em texto claro vivem
    somente durante o ciclo de vida da requisição atual.
    """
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
