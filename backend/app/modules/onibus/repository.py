"""Camada de acesso a dados (SQLAlchemy ORM) do módulo Controle do Ônibus.

Isola consultas parametrizadas, carregamento em lote (anti-N+1), bloqueio otimista/
pessimista (``FOR UPDATE`` no MySQL) e compatibilidade com SQLite para testes unitários,
sem acoplar regras de negócio ou controle de transações (``commit``/``rollback`` ficam
exclusivamente na camada de serviços).
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from typing import Any, cast
from weakref import WeakSet

from sqlalchemy import case, delete, func, inspect, or_, select, update
from sqlalchemy.dialects.mysql import insert as mysql_insert
from sqlalchemy.engine import CursorResult
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.modules.auth.models import Usuario
from app.modules.catalogs.models import Setor

from .models import (
    OnibusConfig,
    OnibusConviteGestor,
    OnibusEmbarque,
    OnibusEvento,
    OnibusEvidencia,
    OnibusPessoa,
    OnibusRota,
    OnibusTemplateFacial,
    OnibusTentativa,
    OnibusTerminal,
    OnibusVeiculo,
    OnibusViagem,
    OnibusViagemTrajeto,
)


def _is_sqlite(db: Session) -> bool:
    """Identifica dialeto SQLite (usado nos testes) para adaptar comparações case-insensitive."""
    return db.get_bind().dialect.name == "sqlite"


def _like_contains(raw: str) -> str:
    """Escapa curingas ``\\``, ``%`` e ``_`` antes de montar filtro SQL ``LIKE``."""
    escaped = raw.strip().lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


# ---------------------------------------------------------------------------
# Setor (controle de escopo)
# ---------------------------------------------------------------------------


def get_active_sector_by_code(db: Session, *, codigo: str) -> Setor | None:
    return db.scalar(
        select(Setor).where(
            Setor.codigo == codigo,
            Setor.ativo.is_(True),
        )
    )


# ---------------------------------------------------------------------------
# Veículos (Ônibus)
# ---------------------------------------------------------------------------


def list_veiculos(db: Session, *, ativo: bool | None = None) -> list[OnibusVeiculo]:
    statement = select(OnibusVeiculo)
    if ativo is not None:
        statement = statement.where(OnibusVeiculo.ativo.is_(ativo))
    statement = statement.order_by(OnibusVeiculo.ativo.desc(), OnibusVeiculo.nome.asc())
    return list(db.scalars(statement).all())


def get_veiculo(db: Session, id_veiculo: int) -> OnibusVeiculo | None:
    return db.get(OnibusVeiculo, id_veiculo)


def get_veiculo_by_nome(
    db: Session,
    nome: str,
    *,
    exclude_id: int | None = None,
) -> OnibusVeiculo | None:
    if _is_sqlite(db):
        target = nome.casefold()
        for row in db.scalars(select(OnibusVeiculo)).all():
            if exclude_id is not None and row.id_veiculo == exclude_id:
                continue
            if row.nome.casefold() == target:
                return row
        return None
    statement = select(OnibusVeiculo).where(OnibusVeiculo.nome == nome)
    if exclude_id is not None:
        statement = statement.where(OnibusVeiculo.id_veiculo != exclude_id)
    return db.scalar(statement)


def get_veiculo_by_placa(
    db: Session,
    placa: str,
    *,
    exclude_id: int | None = None,
) -> OnibusVeiculo | None:
    statement = select(OnibusVeiculo).where(OnibusVeiculo.placa == placa)
    if exclude_id is not None:
        statement = statement.where(OnibusVeiculo.id_veiculo != exclude_id)
    return db.scalar(statement)


def add_veiculo(db: Session, veiculo: OnibusVeiculo) -> OnibusVeiculo:
    db.add(veiculo)
    db.flush()
    return veiculo


# ---------------------------------------------------------------------------
# Rotas
# ---------------------------------------------------------------------------


def list_rotas(db: Session, *, ativo: bool | None = None) -> list[OnibusRota]:
    statement = select(OnibusRota)
    if ativo is not None:
        statement = statement.where(OnibusRota.ativo.is_(ativo))
    statement = statement.order_by(
        OnibusRota.ativo.desc(),
        OnibusRota.horario_previsto.is_(None),
        OnibusRota.horario_previsto.asc(),
        OnibusRota.nome.asc(),
    )
    return list(db.scalars(statement).all())


def get_rota(db: Session, id_rota: int) -> OnibusRota | None:
    return db.get(OnibusRota, id_rota)


def get_rota_by_nome(
    db: Session,
    nome: str,
    *,
    exclude_id: int | None = None,
) -> OnibusRota | None:
    if _is_sqlite(db):
        target = nome.casefold()
        for row in db.scalars(select(OnibusRota)).all():
            if exclude_id is not None and row.id_rota == exclude_id:
                continue
            if row.nome.casefold() == target:
                return row
        return None
    statement = select(OnibusRota).where(OnibusRota.nome == nome)
    if exclude_id is not None:
        statement = statement.where(OnibusRota.id_rota != exclude_id)
    return db.scalar(statement)


def list_rotas_by_ids(db: Session, rota_ids: Sequence[int]) -> dict[int, OnibusRota]:
    if not rota_ids:
        return {}
    rows = db.scalars(select(OnibusRota).where(OnibusRota.id_rota.in_(rota_ids))).all()
    return {row.id_rota: row for row in rows}


def add_rota(db: Session, rota: OnibusRota) -> OnibusRota:
    db.add(rota)
    db.flush()
    return rota


# ---------------------------------------------------------------------------
# Terminais
# ---------------------------------------------------------------------------


def list_terminais(
    db: Session,
    *,
    ativo: bool | None = None,
) -> list[tuple[OnibusTerminal, str | None]]:
    statement = select(OnibusTerminal, OnibusVeiculo.nome).outerjoin(
        OnibusVeiculo,
        OnibusVeiculo.id_veiculo == OnibusTerminal.id_veiculo,
    )
    if ativo is not None:
        statement = statement.where(OnibusTerminal.ativo.is_(ativo))
    statement = statement.order_by(OnibusTerminal.ativo.desc(), OnibusTerminal.apelido.asc())
    return [(row[0], row[1]) for row in db.execute(statement).all()]


def get_terminal(db: Session, id_terminal: int) -> OnibusTerminal | None:
    return db.get(OnibusTerminal, id_terminal)


def get_terminal_by_apelido(
    db: Session,
    apelido: str,
    *,
    exclude_id: int | None = None,
) -> OnibusTerminal | None:
    if _is_sqlite(db):
        target = apelido.casefold()
        for row in db.scalars(select(OnibusTerminal)).all():
            if exclude_id is not None and row.id_terminal == exclude_id:
                continue
            if row.apelido.casefold() == target:
                return row
        return None
    statement = select(OnibusTerminal).where(OnibusTerminal.apelido == apelido)
    if exclude_id is not None:
        statement = statement.where(OnibusTerminal.id_terminal != exclude_id)
    return db.scalar(statement)


def add_terminal(db: Session, terminal: OnibusTerminal) -> OnibusTerminal:
    db.add(terminal)
    db.flush()
    return terminal


def get_terminal_by_pairing_hash(db: Session, hash_codigo: str) -> OnibusTerminal | None:
    return db.scalar(
        select(OnibusTerminal).where(OnibusTerminal.hash_codigo_pareamento == hash_codigo)
    )


def get_terminal_by_token_hash(db: Session, hash_token: str) -> OnibusTerminal | None:
    return db.scalar(
        select(OnibusTerminal).where(
            OnibusTerminal.hash_token_terminal == hash_token,
            OnibusTerminal.ativo.is_(True),
            OnibusTerminal.token_revogado_em.is_(None),
        )
    )


# ---------------------------------------------------------------------------
# Pessoas (Colaboradores e Motoristas)
# ---------------------------------------------------------------------------


def list_pessoas(
    db: Session,
    *,
    ativo: bool | None = None,
    papel: str = "TODOS",
    biometria_situacao: str | None = None,
    busca: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[OnibusPessoa], int]:
    """Consulta paginada de colaboradores/motoristas com filtros por papel, biometria e texto."""
    base = select(OnibusPessoa)
    if ativo is not None:
        base = base.where(OnibusPessoa.ativo.is_(ativo))
    if papel == "PASSAGEIRO":
        base = base.where(OnibusPessoa.eh_passageiro.is_(True))
    elif papel == "MOTORISTA":
        base = base.where(OnibusPessoa.eh_motorista.is_(True))
    if biometria_situacao is not None:
        base = base.where(OnibusPessoa.biometria_situacao == biometria_situacao)
    if busca and busca.strip():
        pattern = _like_contains(busca)
        base = base.where(
            or_(
                func.lower(OnibusPessoa.nome_completo).like(pattern, escape="\\"),
                func.lower(OnibusPessoa.matricula).like(pattern, escape="\\"),
                func.lower(func.coalesce(OnibusPessoa.setor_trabalho, "")).like(
                    pattern, escape="\\"
                ),
            )
        )

    total = db.scalar(select(func.count()).select_from(base.subquery())) or 0
    rows = list(
        db.scalars(
            base.order_by(OnibusPessoa.ativo.desc(), OnibusPessoa.nome_completo.asc())
            .limit(limit)
            .offset(offset)
        ).all()
    )
    return rows, total


def search_active_pessoas(db: Session, *, query: str, limit: int = 20) -> list[OnibusPessoa]:
    pattern = _like_contains(query)
    statement = (
        select(OnibusPessoa)
        .where(
            OnibusPessoa.ativo.is_(True),
            OnibusPessoa.eh_passageiro.is_(True),
            or_(
                func.lower(OnibusPessoa.nome_completo).like(pattern, escape="\\"),
                func.lower(OnibusPessoa.matricula).like(pattern, escape="\\"),
            ),
        )
        .order_by(OnibusPessoa.nome_completo.asc())
        .limit(limit)
    )
    return list(db.scalars(statement).all())


def get_pessoa(db: Session, id_pessoa: int) -> OnibusPessoa | None:
    return db.get(OnibusPessoa, id_pessoa)


def get_pessoa_by_codigo(db: Session, codigo_pessoa: str) -> OnibusPessoa | None:
    """Busca pessoa pelo UUID único ``codigo_pessoa`` (idempotência de cadastros offline)."""
    return db.scalar(select(OnibusPessoa).where(OnibusPessoa.codigo_pessoa == codigo_pessoa))


def get_pessoa_by_matricula(
    db: Session,
    matricula: str,
    *,
    exclude_id: int | None = None,
) -> OnibusPessoa | None:
    statement = select(OnibusPessoa).where(OnibusPessoa.matricula == matricula)
    if exclude_id is not None:
        statement = statement.where(OnibusPessoa.id_pessoa != exclude_id)
    return db.scalar(statement)


def generate_next_auto_matricula(db: Session, *, prefix: str = "ONB-") -> str:
    """Gera próxima matrícula sequencial única (ex.: ONB-0001) quando omitida no cadastro."""
    existing = db.scalars(
        select(OnibusPessoa.matricula).where(OnibusPessoa.matricula.like(f"{prefix}%"))
    ).all()
    max_num = 0
    for code in existing:
        suffix = code[len(prefix) :]
        if suffix.isdigit():
            max_num = max(max_num, int(suffix))
    candidate_num = max_num + 1
    while True:
        candidate = f"{prefix}{candidate_num:04d}"
        if get_pessoa_by_matricula(db, candidate) is None:
            return candidate
        candidate_num += 1


def list_pessoas_by_matriculas(
    db: Session,
    matriculas: Sequence[str],
) -> dict[str, OnibusPessoa]:
    if not matriculas:
        return {}
    rows = db.scalars(select(OnibusPessoa).where(OnibusPessoa.matricula.in_(matriculas))).all()
    return {row.matricula: row for row in rows}


def count_templates_by_person_ids(
    db: Session,
    person_ids: Sequence[int],
) -> dict[int, int]:
    """Conta vetores faciais em lote (evita consulta N+1 ao listar pessoas)."""
    if not person_ids:
        return {}
    rows = db.execute(
        select(
            OnibusTemplateFacial.id_pessoa,
            func.count(OnibusTemplateFacial.id_template),
        )
        .where(OnibusTemplateFacial.id_pessoa.in_(person_ids))
        .group_by(OnibusTemplateFacial.id_pessoa)
    ).all()
    return {row[0]: row[1] for row in rows}


def delete_templates_for_pessoa(db: Session, id_pessoa: int) -> int:
    """Apaga fisicamente os vetores faciais da pessoa (Decisão 2A / LGPD)."""
    result = cast(
        CursorResult[Any],
        db.execute(
            delete(OnibusTemplateFacial)
            .where(OnibusTemplateFacial.id_pessoa == id_pessoa)
            .execution_options(synchronize_session="fetch")
        ),
    )
    return result.rowcount or 0


def add_templates(db: Session, templates: Sequence[OnibusTemplateFacial]) -> None:
    db.add_all(list(templates))
    db.flush()


def list_active_templates_by_role(
    db: Session,
    *,
    role: str,
    versao_modelo: str,
) -> list[tuple[OnibusPessoa, OnibusTemplateFacial]]:
    """Consulta direta (sem cache) de todos os templates ativos do papel e versão esperados."""
    role_filter = (
        OnibusPessoa.eh_motorista.is_(True)
        if role == "MOTORISTA"
        else OnibusPessoa.eh_passageiro.is_(True)
    )
    statement = (
        select(OnibusPessoa, OnibusTemplateFacial)
        .join(OnibusTemplateFacial, OnibusTemplateFacial.id_pessoa == OnibusPessoa.id_pessoa)
        .where(
            OnibusPessoa.ativo.is_(True),
            OnibusPessoa.biometria_situacao == "CADASTRADA",
            role_filter,
            OnibusTemplateFacial.versao_modelo == versao_modelo,
        )
        .order_by(OnibusPessoa.id_pessoa.asc(), OnibusTemplateFacial.id_template.asc())
    )
    return [(row[0], row[1]) for row in db.execute(statement).all()]


def list_active_drivers_with_pin(db: Session) -> list[OnibusPessoa]:
    """Retorna motoristas ativos que já possuem PIN cadastrado para validação direta por PIN."""
    statement = (
        select(OnibusPessoa)
        .where(
            OnibusPessoa.ativo.is_(True),
            OnibusPessoa.eh_motorista.is_(True),
            OnibusPessoa.hash_pin_motorista.is_not(None),
        )
        .order_by(OnibusPessoa.id_pessoa.asc())
    )
    return list(db.scalars(statement).all())


def add_pessoa(db: Session, pessoa: OnibusPessoa) -> OnibusPessoa:
    db.add(pessoa)
    db.flush()
    return pessoa


# ---------------------------------------------------------------------------
# Auditoria
# ---------------------------------------------------------------------------


def add_evento(
    db: Session,
    *,
    entidade_tipo: str,
    entidade_id: int | None,
    tipo_evento: str,
    ocorrido_em: datetime,
    detalhes: dict[str, object],
    id_usuario_ator: int | None = None,
    id_terminal_ator: int | None = None,
) -> OnibusEvento:
    """Acrescenta registro imutável na trilha de auditoria ``op_logistica_onibus_evento``."""
    evento = OnibusEvento(
        entidade_tipo=entidade_tipo,
        entidade_id=entidade_id,
        tipo_evento=tipo_evento,
        id_usuario_ator=id_usuario_ator,
        id_terminal_ator=id_terminal_ator,
        ocorrido_em=ocorrido_em,
        detalhes=detalhes,
    )
    db.add(evento)
    db.flush()
    return evento


# ---------------------------------------------------------------------------
# Viagens, Embarques, Tentativas e Evidências
# ---------------------------------------------------------------------------


def list_expired_open_viagens(db: Session, *, cutoff_dt: datetime) -> list[OnibusViagem]:
    """Lista viagens ainda abertas iniciadas antes de ``cutoff_dt`` (regra de 90 minutos)."""
    statement = (
        select(OnibusViagem)
        .where(
            OnibusViagem.encerrada_em.is_(None),
            OnibusViagem.iniciada_em <= cutoff_dt,
        )
        .order_by(OnibusViagem.iniciada_em.asc())
    )
    return list(db.scalars(statement).all())


def get_open_viagem_by_veiculo(db: Session, id_veiculo: int) -> OnibusViagem | None:
    return db.scalar(
        select(OnibusViagem).where(
            OnibusViagem.id_veiculo == id_veiculo,
            OnibusViagem.encerrada_em.is_(None),
        )
    )


def get_open_viagem_by_motorista(db: Session, id_pessoa_motorista: int) -> OnibusViagem | None:
    return db.scalar(
        select(OnibusViagem).where(
            OnibusViagem.id_pessoa_motorista == id_pessoa_motorista,
            OnibusViagem.encerrada_em.is_(None),
        )
    )


def get_viagem_by_idempotency(db: Session, chave: str) -> OnibusViagem | None:
    return db.scalar(select(OnibusViagem).where(OnibusViagem.chave_idempotencia == chave))


def find_viagem_for_timestamp(
    db: Session,
    *,
    id_veiculo: int,
    capturado_em: datetime,
    timeout_minutes: int,
) -> OnibusViagem | None:
    """Encontra viagem (aberta ou recente) compatível com um embarque sincronizado offline."""
    candidates = list(
        db.scalars(
            select(OnibusViagem)
            .where(OnibusViagem.id_veiculo == id_veiculo)
            .order_by(OnibusViagem.iniciada_em.desc())
            .limit(10)
        ).all()
    )
    for viagem in candidates:
        lower = viagem.iniciada_em
        upper = viagem.encerrada_em
        if upper is None:
            from datetime import timedelta

            upper = viagem.iniciada_em + timedelta(minutes=timeout_minutes)
        from datetime import timedelta as td

        if (lower - td(minutes=2)) <= capturado_em <= (upper + td(minutes=2)):
            return viagem
    return None


def add_viagem(db: Session, viagem: OnibusViagem) -> OnibusViagem:
    db.add(viagem)
    db.flush()
    return viagem


def add_evidencia(db: Session, evidencia: OnibusEvidencia) -> OnibusEvidencia:
    db.add(evidencia)
    db.flush()
    return evidencia


def add_tentativa(db: Session, tentativa: OnibusTentativa) -> OnibusTentativa:
    db.add(tentativa)
    db.flush()
    return tentativa


def add_embarque(db: Session, embarque: OnibusEmbarque) -> OnibusEmbarque:
    db.add(embarque)
    db.flush()
    return embarque


def get_embarque_by_idempotency(db: Session, chave: str) -> OnibusEmbarque | None:
    return db.scalar(select(OnibusEmbarque).where(OnibusEmbarque.chave_idempotencia == chave))


def get_embarque_by_viagem_pessoa(
    db: Session,
    *,
    id_viagem: int,
    id_pessoa: int,
) -> OnibusEmbarque | None:
    return db.scalar(
        select(OnibusEmbarque).where(
            OnibusEmbarque.id_viagem == id_viagem,
            OnibusEmbarque.id_pessoa == id_pessoa,
        )
    )


def get_open_embarque_for_pessoa(
    db: Session,
    *,
    id_pessoa: int,
    exclude_viagem_id: int | None = None,
) -> OnibusEmbarque | None:
    statement = select(OnibusEmbarque).where(
        OnibusEmbarque.id_pessoa == id_pessoa,
        OnibusEmbarque.saida_em.is_(None),
    )
    if exclude_viagem_id is not None:
        statement = statement.where(OnibusEmbarque.id_viagem != exclude_viagem_id)
    return db.scalar(statement)


def list_a_bordo_for_viagem(
    db: Session,
    id_viagem: int,
) -> list[tuple[OnibusEmbarque, OnibusPessoa]]:
    statement = (
        select(OnibusEmbarque, OnibusPessoa)
        .join(OnibusPessoa, OnibusPessoa.id_pessoa == OnibusEmbarque.id_pessoa)
        .where(
            OnibusEmbarque.id_viagem == id_viagem,
            OnibusEmbarque.saida_em.is_(None),
        )
        .order_by(OnibusEmbarque.embarque_em.desc())
    )
    return [(row[0], row[1]) for row in db.execute(statement).all()]


def count_a_bordo_for_viagem(db: Session, id_viagem: int) -> int:
    return (
        db.scalar(
            select(func.count(OnibusEmbarque.id_embarque)).where(
                OnibusEmbarque.id_viagem == id_viagem,
                OnibusEmbarque.saida_em.is_(None),
            )
        )
        or 0
    )


def count_total_embarques_for_viagem(db: Session, id_viagem: int) -> int:
    return (
        db.scalar(
            select(func.count(OnibusEmbarque.id_embarque)).where(
                OnibusEmbarque.id_viagem == id_viagem,
            )
        )
        or 0
    )


def count_pending_tentativas_for_viagem(db: Session, id_viagem: int) -> int:
    return (
        db.scalar(
            select(func.count(OnibusTentativa.id_tentativa)).where(
                OnibusTentativa.id_viagem == id_viagem,
                OnibusTentativa.situacao == "PENDENTE",
            )
        )
        or 0
    )


def get_max_embarque_em_for_viagem(db: Session, id_viagem: int) -> datetime | None:
    """Retorna o maior ``embarque_em`` registrado na viagem (proteção para CheckConstraint)."""
    return db.scalar(
        select(func.max(OnibusEmbarque.embarque_em)).where(
            OnibusEmbarque.id_viagem == id_viagem,
        )
    )


def close_open_embarques_for_viagem(
    db: Session,
    *,
    id_viagem: int,
    saida_em: datetime,
    modo_saida: str,
) -> int:
    """Marca ``saida_em`` e ``modo_saida`` em lote garantindo ``saida_em >= embarque_em``."""
    safe_saida_em = case(
        (OnibusEmbarque.embarque_em > saida_em, OnibusEmbarque.embarque_em),
        else_=saida_em,
    )
    result = cast(
        CursorResult[Any],
        db.execute(
            update(OnibusEmbarque)
            .where(
                OnibusEmbarque.id_viagem == id_viagem,
                OnibusEmbarque.saida_em.is_(None),
            )
            .values(saida_em=safe_saida_em, modo_saida=modo_saida)
            .execution_options(synchronize_session=False)
        ),
    )
    for obj in list(db.identity_map.values()):
        if isinstance(obj, OnibusEmbarque) and obj.id_viagem == id_viagem and obj.saida_em is None:
            db.expire(obj)
    return result.rowcount or 0


def delete_expired_evidencias(db: Session, *, now: datetime) -> int:
    """Remove fotos de evidência vencidas (15 dias); FK ON DELETE SET NULL preserva o histórico."""
    result = cast(
        CursorResult[Any],
        db.execute(
            delete(OnibusEvidencia)
            .where(OnibusEvidencia.expira_em < now)
            .execution_options(synchronize_session="fetch")
        ),
    )
    return result.rowcount or 0


def expire_old_pendencias(db: Session, *, closed_before: datetime) -> int:
    """Marca como VENCIDA pendências de viagens encerradas há mais de 24 horas."""
    expired_trip_ids = select(OnibusViagem.id_viagem).where(
        OnibusViagem.encerrada_em.is_not(None),
        OnibusViagem.encerrada_em < closed_before,
    )
    result = cast(
        CursorResult[Any],
        db.execute(
            update(OnibusTentativa)
            .where(
                OnibusTentativa.situacao == "PENDENTE",
                OnibusTentativa.id_viagem.in_(expired_trip_ids),
            )
            .values(situacao="VENCIDA")
            .execution_options(synchronize_session="fetch")
        ),
    )
    return result.rowcount or 0


# ---------------------------------------------------------------------------
# Consultas em lote para Painel Agora, Pendências e Registro Manual
# ---------------------------------------------------------------------------


def list_all_open_viagens(db: Session) -> list[OnibusViagem]:
    return list(
        db.scalars(
            select(OnibusViagem)
            .where(OnibusViagem.encerrada_em.is_(None))
            .order_by(OnibusViagem.iniciada_em.asc(), OnibusViagem.id_viagem.asc())
        ).all()
    )


def get_viagem(db: Session, id_viagem: int) -> OnibusViagem | None:
    return db.get(OnibusViagem, id_viagem)


def get_viagem_by_codigo(db: Session, codigo_viagem: str) -> OnibusViagem | None:
    return db.scalar(select(OnibusViagem).where(OnibusViagem.codigo_viagem == codigo_viagem))


def list_veiculos_by_ids(db: Session, ids: Sequence[int]) -> dict[int, OnibusVeiculo]:
    unique_ids = list({i for i in ids if i is not None})
    if not unique_ids:
        return {}
    rows = db.scalars(
        select(OnibusVeiculo).where(OnibusVeiculo.id_veiculo.in_(unique_ids))
    ).all()
    return {row.id_veiculo: row for row in rows}


def list_terminais_by_ids(db: Session, ids: Sequence[int]) -> dict[int, OnibusTerminal]:
    unique_ids = list({i for i in ids if i is not None})
    if not unique_ids:
        return {}
    rows = db.scalars(
        select(OnibusTerminal).where(OnibusTerminal.id_terminal.in_(unique_ids))
    ).all()
    return {row.id_terminal: row for row in rows}


def list_pessoas_by_ids(db: Session, ids: Sequence[int]) -> dict[int, OnibusPessoa]:
    unique_ids = list({i for i in ids if i is not None})
    if not unique_ids:
        return {}
    rows = db.scalars(
        select(OnibusPessoa).where(OnibusPessoa.id_pessoa.in_(unique_ids))
    ).all()
    return {row.id_pessoa: row for row in rows}


def list_usuarios_by_ids(db: Session, ids: Sequence[int]) -> dict[int, Usuario]:
    unique_ids = list({i for i in ids if i is not None})
    if not unique_ids:
        return {}
    rows = db.scalars(
        select(Usuario).where(Usuario.id_usuario.in_(unique_ids))
    ).all()
    return {row.id_usuario: row for row in rows}


def list_viagens_by_ids(db: Session, ids: Sequence[int]) -> dict[int, OnibusViagem]:
    unique_ids = list({i for i in ids if i is not None})
    if not unique_ids:
        return {}
    rows = db.scalars(
        select(OnibusViagem).where(OnibusViagem.id_viagem.in_(unique_ids))
    ).all()
    return {row.id_viagem: row for row in rows}


def list_a_bordo_by_viagem_ids(
    db: Session,
    viagem_ids: Sequence[int],
) -> dict[int, list[tuple[OnibusEmbarque, OnibusPessoa]]]:
    unique_ids = list({i for i in viagem_ids if i is not None})
    if not unique_ids:
        return {}
    rows = db.execute(
        select(OnibusEmbarque, OnibusPessoa)
        .join(OnibusPessoa, OnibusPessoa.id_pessoa == OnibusEmbarque.id_pessoa)
        .where(
            OnibusEmbarque.id_viagem.in_(unique_ids),
            OnibusEmbarque.saida_em.is_(None),
        )
        .order_by(OnibusEmbarque.id_viagem.asc(), OnibusEmbarque.embarque_em.desc())
    ).all()
    grouped: dict[int, list[tuple[OnibusEmbarque, OnibusPessoa]]] = {vid: [] for vid in unique_ids}
    for emb, pessoa in rows:
        grouped.setdefault(emb.id_viagem, []).append((emb, pessoa))
    return grouped


def count_pending_by_viagem_ids(
    db: Session,
    viagem_ids: Sequence[int],
) -> dict[int, int]:
    unique_ids = list({i for i in viagem_ids if i is not None})
    if not unique_ids:
        return {}
    rows = db.execute(
        select(OnibusTentativa.id_viagem, func.count(OnibusTentativa.id_tentativa))
        .where(
            OnibusTentativa.id_viagem.in_(unique_ids),
            OnibusTentativa.situacao == "PENDENTE",
        )
        .group_by(OnibusTentativa.id_viagem)
    ).all()
    return {row[0]: row[1] for row in rows if row[0] is not None}


def count_all_pending_tentativas(db: Session) -> int:
    return (
        db.scalar(
            select(func.count(OnibusTentativa.id_tentativa)).where(
                OnibusTentativa.situacao == "PENDENTE"
            )
        )
        or 0
    )


def count_painel_kpis_dia(
    db: Session,
    *,
    day_start_utc: datetime,
    day_end_utc: datetime,
) -> tuple[int, int, int, int]:
    """Retorna (viagens_concluidas_hoje, embarques_hoje, faciais_hoje, manuais_hoje)."""
    closed_today = (
        db.scalar(
            select(func.count(OnibusViagem.id_viagem)).where(
                OnibusViagem.encerrada_em.is_not(None),
                OnibusViagem.encerrada_em >= day_start_utc,
                OnibusViagem.encerrada_em < day_end_utc,
            )
        )
        or 0
    )
    rows = db.execute(
        select(OnibusEmbarque.origem, func.count(OnibusEmbarque.id_embarque))
        .where(
            OnibusEmbarque.embarque_em >= day_start_utc,
            OnibusEmbarque.embarque_em < day_end_utc,
        )
        .group_by(OnibusEmbarque.origem)
    ).all()
    by_origin = {row[0]: row[1] for row in rows}
    facial = by_origin.get("FACIAL", 0)
    manual = by_origin.get("MANUAL_SUPERVISAO", 0)
    return closed_today, facial + manual, facial, manual


def list_pendencias(
    db: Session,
    *,
    situacao: str | None = "PENDENTE",
    id_viagem: int | None = None,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[OnibusTentativa], int]:
    statement = select(OnibusTentativa)
    if situacao is not None:
        statement = statement.where(OnibusTentativa.situacao == situacao)
    else:
        statement = statement.where(
            OnibusTentativa.situacao.in_(("PENDENTE", "REGISTRADA", "DESCARTADA", "VENCIDA"))
        )
    if id_viagem is not None:
        statement = statement.where(OnibusTentativa.id_viagem == id_viagem)

    total = db.scalar(select(func.count()).select_from(statement.subquery())) or 0
    rows = list(
        db.scalars(
            statement.order_by(
                OnibusTentativa.ocorrida_em.desc(),
                OnibusTentativa.id_tentativa.desc(),
            )
            .limit(limit)
            .offset(offset)
        ).all()
    )
    return rows, total


def get_tentativa(
    db: Session,
    id_tentativa: int,
    *,
    for_update: bool = False,
) -> OnibusTentativa | None:
    """Busca tentativa/pendência por ID, opcionalmente com ``SELECT ... FOR UPDATE`` (MySQL)."""
    statement = select(OnibusTentativa).where(OnibusTentativa.id_tentativa == id_tentativa)
    if for_update:
        statement = statement.with_for_update()
    return db.scalar(statement)


def list_valid_evidencia_ids(
    db: Session,
    evidencia_ids: Sequence[int],
    *,
    now: datetime,
) -> set[int]:
    """Retorna em lote os IDs de evidências ainda dentro da janela de retenção LGPD."""
    unique_ids = list({i for i in evidencia_ids if i is not None})
    if not unique_ids:
        return set()
    rows = db.scalars(
        select(OnibusEvidencia.id_evidencia).where(
            OnibusEvidencia.id_evidencia.in_(unique_ids),
            OnibusEvidencia.expira_em > now,
        )
    ).all()
    return set(rows)


def get_evidencia(db: Session, id_evidencia: int) -> OnibusEvidencia | None:
    return db.get(OnibusEvidencia, id_evidencia)


def list_boarded_person_ids_by_viagem(
    db: Session,
    viagem_ids: Sequence[int],
) -> dict[int, set[int]]:
    unique_ids = list({i for i in viagem_ids if i is not None})
    if not unique_ids:
        return {}
    rows = db.execute(
        select(OnibusEmbarque.id_viagem, OnibusEmbarque.id_pessoa).where(
            OnibusEmbarque.id_viagem.in_(unique_ids)
        )
    ).all()
    grouped: dict[int, set[int]] = {}
    for vid, pid in rows:
        grouped.setdefault(vid, set()).add(pid)
    return grouped


def list_habitual_passengers_by_rota_ids(
    db: Session,
    rota_ids: Sequence[int],
) -> dict[int, list[OnibusPessoa]]:
    unique_ids = list({i for i in rota_ids if i is not None})
    if not unique_ids:
        return {}
    rows = db.scalars(
        select(OnibusPessoa)
        .where(
            OnibusPessoa.ativo.is_(True),
            OnibusPessoa.eh_passageiro.is_(True),
            OnibusPessoa.id_rota_habitual.in_(unique_ids),
        )
        .order_by(OnibusPessoa.nome_completo.asc())
    ).all()
    grouped: dict[int, list[OnibusPessoa]] = {}
    for person in rows:
        if person.id_rota_habitual is not None:
            grouped.setdefault(person.id_rota_habitual, []).append(person)
    return grouped


# ---------------------------------------------------------------------------
# Consultas para Histórico de Viagens, Indicadores e Métricas Técnicas
# ---------------------------------------------------------------------------


def has_offline_close_event(
    db: Session,
    *,
    id_terminal: int,
    chave_idempotencia: str,
) -> bool:
    """Verifica se uma chave de encerramento offline já foi processada pelo terminal."""
    recent_events = db.scalars(
        select(OnibusEvento)
        .where(
            OnibusEvento.entidade_tipo == "VIAGEM",
            OnibusEvento.tipo_evento == "VIAGEM_ENCERRADA_OFFLINE",
            OnibusEvento.id_terminal_ator == id_terminal,
        )
        .order_by(OnibusEvento.id_evento.desc())
        .limit(50)
    ).all()
    return any(
        isinstance(evt.detalhes, dict)
        and evt.detalhes.get("chave_idempotencia") == chave_idempotencia
        for evt in recent_events
    )


def has_duplicate_offline_tentativa(
    db: Session,
    *,
    id_viagem: int,
    id_terminal: int,
    ocorrida_em: datetime,
    motivo: str,
) -> bool:
    """Evita duplicar pendência/evidência em retry de rede após timeout no sync offline."""
    existing = db.scalar(
        select(OnibusTentativa.id_tentativa)
        .where(
            OnibusTentativa.id_viagem == id_viagem,
            OnibusTentativa.id_terminal == id_terminal,
            OnibusTentativa.ocorrida_em == ocorrida_em,
            OnibusTentativa.motivo == motivo,
        )
        .limit(1)
    )
    return existing is not None


def list_viagens_filtered(
    db: Session,
    *,
    start_utc: datetime | None = None,
    end_utc: datetime | None = None,
    id_veiculo: int | None = None,
    id_rota: int | None = None,
    sem_rota: bool = False,
    sentido: str | None = None,
    status: str = "TODAS",
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[OnibusViagem], int]:
    """Consulta paginada de viagens com filtros combináveis de período, veículo, rota e status."""
    statement = select(OnibusViagem)
    if start_utc is not None:
        statement = statement.where(OnibusViagem.iniciada_em >= start_utc)
    if end_utc is not None:
        statement = statement.where(OnibusViagem.iniciada_em < end_utc)
    if id_veiculo is not None:
        statement = statement.where(OnibusViagem.id_veiculo == id_veiculo)
    if sem_rota:
        statement = statement.where(OnibusViagem.id_rota.is_(None))
    elif id_rota is not None:
        statement = statement.where(OnibusViagem.id_rota == id_rota)
    if sentido is not None:
        statement = statement.where(OnibusViagem.sentido == sentido)
    if status == "ABERTA":
        statement = statement.where(OnibusViagem.encerrada_em.is_(None))
    elif status == "ENCERRADA":
        statement = statement.where(OnibusViagem.encerrada_em.is_not(None))
    elif status == "FECHADA_AUTOMATICO":
        statement = statement.where(OnibusViagem.encerrada_por == "SISTEMA")

    total = db.scalar(select(func.count()).select_from(statement.subquery())) or 0
    rows = list(
        db.scalars(
            statement.order_by(OnibusViagem.iniciada_em.desc(), OnibusViagem.id_viagem.desc())
            .limit(limit)
            .offset(offset)
        ).all()
    )
    return rows, total


def summarize_embarques_by_viagem_ids(
    db: Session,
    viagem_ids: Sequence[int],
) -> dict[int, dict[str, int]]:
    """Retorna {id_viagem: {total, faciais, manuais, a_bordo}} em 1 consulta agregada."""
    unique_ids = list({i for i in viagem_ids if i is not None})
    if not unique_ids:
        return {}
    rows = db.execute(
        select(
            OnibusEmbarque.id_viagem,
            OnibusEmbarque.origem,
            OnibusEmbarque.saida_em.is_(None).label("aberto"),
            func.count(OnibusEmbarque.id_embarque),
        )
        .where(OnibusEmbarque.id_viagem.in_(unique_ids))
        .group_by(
            OnibusEmbarque.id_viagem,
            OnibusEmbarque.origem,
            OnibusEmbarque.saida_em.is_(None),
        )
    ).all()
    summary: dict[int, dict[str, int]] = {}
    for vid, origem, aberto, count in rows:
        bucket = summary.setdefault(
            vid,
            {"total": 0, "faciais": 0, "manuais": 0, "a_bordo": 0},
        )
        c = count
        bucket["total"] += c
        if origem == "FACIAL":
            bucket["faciais"] += c
        else:
            bucket["manuais"] += c
        if aberto:
            bucket["a_bordo"] += c
    return summary


def list_embarques_for_viagem(
    db: Session,
    id_viagem: int,
) -> list[tuple[OnibusEmbarque, OnibusPessoa]]:
    rows = db.execute(
        select(OnibusEmbarque, OnibusPessoa)
        .join(OnibusPessoa, OnibusPessoa.id_pessoa == OnibusEmbarque.id_pessoa)
        .where(OnibusEmbarque.id_viagem == id_viagem)
        .order_by(OnibusEmbarque.embarque_em.asc(), OnibusEmbarque.id_embarque.asc())
    ).all()
    return [(row[0], row[1]) for row in rows]


def list_eventos_for_viagem(
    db: Session,
    *,
    id_viagem: int,
    embarque_ids: Sequence[int],
    tentativa_ids: Sequence[int],
) -> list[OnibusEvento]:
    """Reúne a trilha cronológica de eventos ligada à viagem, seus embarques e tentativas."""
    predicates = [
        (OnibusEvento.entidade_tipo == "VIAGEM") & (OnibusEvento.entidade_id == id_viagem)
    ]
    if embarque_ids:
        predicates.append(
            (OnibusEvento.entidade_tipo == "EMBARQUE")
            & (OnibusEvento.entidade_id.in_(list(embarque_ids)))
        )
    if tentativa_ids:
        predicates.append(
            (OnibusEvento.entidade_tipo == "TENTATIVA")
            & (OnibusEvento.entidade_id.in_(list(tentativa_ids)))
        )
    return list(
        db.scalars(
            select(OnibusEvento)
            .where(or_(*predicates))
            .order_by(OnibusEvento.ocorrido_em.asc(), OnibusEvento.id_evento.asc())
        ).all()
    )


def list_tentativas_filtered(
    db: Session,
    *,
    start_utc: datetime | None = None,
    end_utc: datetime | None = None,
    motivo: str | None = None,
    situacao: str | None = None,
    id_veiculo: int | None = None,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[OnibusTentativa], int]:
    statement = select(OnibusTentativa)
    if start_utc is not None:
        statement = statement.where(OnibusTentativa.ocorrida_em >= start_utc)
    if end_utc is not None:
        statement = statement.where(OnibusTentativa.ocorrida_em < end_utc)
    if motivo is not None:
        statement = statement.where(OnibusTentativa.motivo == motivo)
    if situacao is not None:
        statement = statement.where(OnibusTentativa.situacao == situacao)
    if id_veiculo is not None:
        statement = statement.where(OnibusTentativa.id_veiculo == id_veiculo)

    total = db.scalar(select(func.count()).select_from(statement.subquery())) or 0
    rows = list(
        db.scalars(
            statement.order_by(
                OnibusTentativa.ocorrida_em.desc(),
                OnibusTentativa.id_tentativa.desc(),
            )
            .limit(limit)
            .offset(offset)
        ).all()
    )
    return rows, total


def list_active_passengers(db: Session) -> list[OnibusPessoa]:
    return list(
        db.scalars(
            select(OnibusPessoa)
            .where(OnibusPessoa.ativo.is_(True), OnibusPessoa.eh_passageiro.is_(True))
            .order_by(OnibusPessoa.nome_completo.asc())
        ).all()
    )


def list_viagens_in_period(
    db: Session,
    *,
    start_utc: datetime,
    end_utc: datetime,
    id_rota: int | None = None,
    sem_rota: bool = False,
    sentido: str | None = None,
    id_veiculo: int | None = None,
) -> list[OnibusViagem]:
    statement = select(OnibusViagem).where(
        OnibusViagem.iniciada_em >= start_utc,
        OnibusViagem.iniciada_em < end_utc,
    )
    if sem_rota:
        statement = statement.where(OnibusViagem.id_rota.is_(None))
    elif id_rota is not None:
        statement = statement.where(OnibusViagem.id_rota == id_rota)
    if sentido is not None:
        statement = statement.where(OnibusViagem.sentido == sentido)
    if id_veiculo is not None:
        statement = statement.where(OnibusViagem.id_veiculo == id_veiculo)
    return list(db.scalars(statement.order_by(OnibusViagem.iniciada_em.asc())).all())


def list_embarques_in_period(
    db: Session,
    *,
    start_utc: datetime | None = None,
    end_utc: datetime | None = None,
    id_rota: int | None = None,
    sem_rota: bool = False,
    sentido: str | None = None,
    id_veiculo: int | None = None,
    id_pessoa: int | None = None,
) -> list[tuple[OnibusEmbarque, OnibusViagem, OnibusPessoa]]:
    statement = (
        select(OnibusEmbarque, OnibusViagem, OnibusPessoa)
        .join(OnibusViagem, OnibusViagem.id_viagem == OnibusEmbarque.id_viagem)
        .join(OnibusPessoa, OnibusPessoa.id_pessoa == OnibusEmbarque.id_pessoa)
    )
    if start_utc is not None:
        statement = statement.where(OnibusEmbarque.embarque_em >= start_utc)
    if end_utc is not None:
        statement = statement.where(OnibusEmbarque.embarque_em < end_utc)
    if sem_rota:
        statement = statement.where(OnibusViagem.id_rota.is_(None))
    elif id_rota is not None:
        statement = statement.where(OnibusViagem.id_rota == id_rota)
    if sentido is not None:
        statement = statement.where(OnibusViagem.sentido == sentido)
    if id_veiculo is not None:
        statement = statement.where(OnibusViagem.id_veiculo == id_veiculo)
    if id_pessoa is not None:
        statement = statement.where(OnibusEmbarque.id_pessoa == id_pessoa)
    statement = statement.order_by(
        OnibusEmbarque.embarque_em.desc(),
        OnibusEmbarque.id_embarque.desc(),
    )
    return [(row[0], row[1], row[2]) for row in db.execute(statement).all()]


def list_pessoa_embarques_page(
    db: Session,
    *,
    id_pessoa: int,
    start_utc: datetime | None = None,
    end_utc: datetime | None = None,
    id_rota: int | None = None,
    sem_rota: bool = False,
    sentido: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[tuple[OnibusEmbarque, OnibusViagem]], int]:
    base = (
        select(OnibusEmbarque, OnibusViagem)
        .join(OnibusViagem, OnibusViagem.id_viagem == OnibusEmbarque.id_viagem)
        .where(OnibusEmbarque.id_pessoa == id_pessoa)
    )
    if start_utc is not None:
        base = base.where(OnibusEmbarque.embarque_em >= start_utc)
    if end_utc is not None:
        base = base.where(OnibusEmbarque.embarque_em < end_utc)
    if sem_rota:
        base = base.where(OnibusViagem.id_rota.is_(None))
    elif id_rota is not None:
        base = base.where(OnibusViagem.id_rota == id_rota)
    if sentido is not None:
        base = base.where(OnibusViagem.sentido == sentido)
    total = db.scalar(select(func.count()).select_from(base.subquery())) or 0
    rows = db.execute(
        base.order_by(OnibusEmbarque.embarque_em.desc(), OnibusEmbarque.id_embarque.desc())
        .limit(limit)
        .offset(offset)
    ).all()
    return [(row[0], row[1]) for row in rows], total


def list_embarques_drilldown_page(
    db: Session,
    *,
    start_utc: datetime | None = None,
    end_utc: datetime | None = None,
    id_rota: int | None = None,
    sem_rota: bool = False,
    sentido: str | None = None,
    id_pessoa: int | None = None,
    busca: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[tuple[OnibusEmbarque, OnibusViagem, OnibusPessoa]], int, int]:
    """Consulta paginada de embarques nominais para drill-down por dia ou rota."""
    filters = []
    if start_utc is not None:
        filters.append(OnibusEmbarque.embarque_em >= start_utc)
    if end_utc is not None:
        filters.append(OnibusEmbarque.embarque_em < end_utc)
    if sem_rota:
        filters.append(OnibusViagem.id_rota.is_(None))
    elif id_rota is not None:
        filters.append(OnibusViagem.id_rota == id_rota)
    if sentido is not None:
        filters.append(OnibusViagem.sentido == sentido)
    if id_pessoa is not None:
        filters.append(OnibusEmbarque.id_pessoa == id_pessoa)
    if busca and busca.strip():
        escaped = (
            busca.strip()
            .lower()
            .replace("!", "!!")
            .replace("%", "!%")
            .replace("_", "!_")
        )
        pattern = f"%{escaped}%"
        filters.append(
            or_(
                func.lower(OnibusPessoa.nome_completo).like(pattern, escape="!"),
                func.lower(OnibusPessoa.matricula).like(pattern, escape="!"),
                func.lower(func.coalesce(OnibusPessoa.setor_trabalho, "")).like(
                    pattern, escape="!"
                ),
            )
        )

    count_stmt = (
        select(
            func.count(OnibusEmbarque.id_embarque),
            func.count(func.distinct(OnibusEmbarque.id_pessoa)),
        )
        .select_from(OnibusEmbarque)
        .join(OnibusViagem, OnibusViagem.id_viagem == OnibusEmbarque.id_viagem)
        .join(OnibusPessoa, OnibusPessoa.id_pessoa == OnibusEmbarque.id_pessoa)
        .where(*filters)
    )
    total_raw, distinct_raw = db.execute(count_stmt).one()
    total = int(total_raw or 0)
    distinct_people = int(distinct_raw or 0)

    rows_stmt = (
        select(OnibusEmbarque, OnibusViagem, OnibusPessoa)
        .join(OnibusViagem, OnibusViagem.id_viagem == OnibusEmbarque.id_viagem)
        .join(OnibusPessoa, OnibusPessoa.id_pessoa == OnibusEmbarque.id_pessoa)
        .where(*filters)
        .order_by(OnibusEmbarque.embarque_em.desc(), OnibusEmbarque.id_embarque.desc())
        .limit(limit)
        .offset(offset)
    )
    rows = [(row[0], row[1], row[2]) for row in db.execute(rows_stmt).all()]
    return rows, total, distinct_people


def list_tentativas_in_period(
    db: Session,
    *,
    start_utc: datetime,
    end_utc: datetime,
    id_veiculo: int | None = None,
) -> list[OnibusTentativa]:
    statement = select(OnibusTentativa).where(
        OnibusTentativa.ocorrida_em >= start_utc,
        OnibusTentativa.ocorrida_em < end_utc,
    )
    if id_veiculo is not None:
        statement = statement.where(OnibusTentativa.id_veiculo == id_veiculo)
    return list(db.scalars(statement.order_by(OnibusTentativa.ocorrida_em.asc())).all())


# ---------------------------------------------------------------------------
# Configuração Singleton (PIN universal de cadastro no aplicativo)
# ---------------------------------------------------------------------------


_config_table_available_binds: WeakSet[Any] = WeakSet()
_trajeto_table_available_binds: WeakSet[Any] = WeakSet()
_convite_gestor_table_available_binds: WeakSet[Any] = WeakSet()


def reset_schema_caches() -> None:
    """Limpa caches de detecção de schema (usado nos testes)."""
    _config_table_available_binds.clear()
    _trajeto_table_available_binds.clear()
    _convite_gestor_table_available_binds.clear()


def _is_table_available_cached(
    db: Session,
    table_name: str,
    cache: WeakSet[Any],
) -> bool:
    """Verifica existência de tabela na conexão atual com cache positivo por Engine."""
    bind = db.get_bind()
    if bind in cache:
        return True
    exists = inspect(db.connection()).has_table(table_name)
    if exists:
        cache.add(bind)
    return exists


def is_onibus_config_table_available(db: Session) -> bool:
    """Confirma se a migration da tabela op_logistica_onibus_config já foi aplicada."""
    return _is_table_available_cached(
        db, OnibusConfig.__tablename__, _config_table_available_binds
    )


def is_trajeto_table_available(db: Session) -> bool:
    """Confirma se a migration da tabela op_logistica_onibus_viagem_trajeto já foi aplicada."""
    return _is_table_available_cached(
        db, OnibusViagemTrajeto.__tablename__, _trajeto_table_available_binds
    )


def get_viagem_trajeto(db: Session, id_viagem: int) -> OnibusViagemTrajeto | None:
    """Busca o snapshot de trajeto Cobli associado a uma viagem."""
    return db.scalar(
        select(OnibusViagemTrajeto).where(OnibusViagemTrajeto.id_viagem == id_viagem)
    )


def list_closed_viagens_pending_trajeto(
    db: Session,
    *,
    closed_before: datetime,
    closed_after: datetime,
    retry_before: datetime | None = None,
    fresh_retry_after: datetime | None = None,
    limit: int = 15,
) -> list[OnibusViagem]:
    """Lista viagens encerradas elegíveis à Cobli com anti-starvation e backoff de retry."""
    conditions = [
        OnibusViagem.encerrada_em.is_not(None),
        OnibusViagem.encerrada_em <= closed_before,
        OnibusViagem.encerrada_em >= closed_after,
        or_(
            OnibusVeiculo.cobli_device_id.is_not(None),
            OnibusVeiculo.placa.is_not(None),
        ),
        or_(
            OnibusViagemTrajeto.id_trajeto.is_(None),
            OnibusViagemTrajeto.finalizado.is_(False),
        ),
    ]
    if retry_before is not None:
        retry_conds = [
            OnibusViagemTrajeto.sincronizado_em.is_(None),
            OnibusViagemTrajeto.sincronizado_em <= retry_before,
        ]
        if fresh_retry_after is not None:
            retry_conds.append(OnibusViagem.encerrada_em >= fresh_retry_after)
        conditions.append(or_(*retry_conds))

    stmt = (
        select(OnibusViagem)
        .join(OnibusVeiculo, OnibusVeiculo.id_veiculo == OnibusViagem.id_veiculo)
        .outerjoin(
            OnibusViagemTrajeto,
            OnibusViagemTrajeto.id_viagem == OnibusViagem.id_viagem,
        )
        .where(*conditions)
        .order_by(
            OnibusViagemTrajeto.sincronizado_em.is_not(None),
            OnibusViagemTrajeto.sincronizado_em.asc(),
            OnibusViagem.encerrada_em.desc(),
        )
        .limit(limit)
    )
    return list(db.scalars(stmt).all())


def upsert_viagem_trajeto(
    db: Session,
    *,
    id_viagem: int,
    fonte: str,
    cobli_vehicle_id: str | None,
    cobli_device_id: str,
    janela_inicio_em: datetime,
    janela_fim_em: datetime,
    distancia_km,
    velocidade_media_kmh,
    velocidade_max_kmh,
    pontos_count: int,
    paradas_count: int,
    pontos_json: str,
    paradas_json: str,
    sincronizado_em: datetime,
    finalizado: bool,
) -> OnibusViagemTrajeto:
    """Cria ou atualiza o snapshot de trajeto da viagem com proteção contra INSERT concorrente."""
    def _apply_fields(target: OnibusViagemTrajeto) -> OnibusViagemTrajeto:
        target.fonte = fonte
        target.cobli_vehicle_id = cobli_vehicle_id
        target.cobli_device_id = cobli_device_id
        target.janela_inicio_em = janela_inicio_em
        target.janela_fim_em = janela_fim_em
        target.distancia_km = distancia_km
        target.velocidade_media_kmh = velocidade_media_kmh
        target.velocidade_max_kmh = velocidade_max_kmh
        target.pontos_count = pontos_count
        target.paradas_count = paradas_count
        target.pontos_json = pontos_json
        target.paradas_json = paradas_json
        target.sincronizado_em = sincronizado_em
        target.finalizado = finalizado
        return target

    payload_values = {
        "id_viagem": id_viagem,
        "fonte": fonte,
        "cobli_vehicle_id": cobli_vehicle_id,
        "cobli_device_id": cobli_device_id,
        "janela_inicio_em": janela_inicio_em,
        "janela_fim_em": janela_fim_em,
        "distancia_km": distancia_km,
        "velocidade_media_kmh": velocidade_media_kmh,
        "velocidade_max_kmh": velocidade_max_kmh,
        "pontos_count": pontos_count,
        "paradas_count": paradas_count,
        "pontos_json": pontos_json,
        "paradas_json": paradas_json,
        "sincronizado_em": sincronizado_em,
        "finalizado": finalizado,
    }

    if db.get_bind().dialect.name == "mysql":
        stmt = mysql_insert(OnibusViagemTrajeto).values(**payload_values)
        update_fields = {k: v for k, v in payload_values.items() if k != "id_viagem"}
        db.execute(stmt.on_duplicate_key_update(**update_fields))
        db.flush()
        refreshed = db.scalar(
            select(OnibusViagemTrajeto)
            .where(OnibusViagemTrajeto.id_viagem == id_viagem)
            .execution_options(populate_existing=True)
        )
        if refreshed is None:
            raise RuntimeError("Falha ao reler snapshot de trajeto após upsert MySQL.")
        return refreshed

    existing = get_viagem_trajeto(db, id_viagem)
    if existing is not None:
        _apply_fields(existing)
        db.flush()
        return existing

    try:
        with db.begin_nested():
            created = OnibusViagemTrajeto(**payload_values)
            db.add(created)
            db.flush()
            return created
    except IntegrityError:
        existing_after_race = db.scalar(
            select(OnibusViagemTrajeto)
            .where(OnibusViagemTrajeto.id_viagem == id_viagem)
            .execution_options(populate_existing=True)
        )
        if existing_after_race is None:
            raise
        _apply_fields(existing_after_race)
        db.flush()
        return existing_after_race


def get_onibus_config(db: Session) -> OnibusConfig | None:
    """Lê a linha singleton (id_config=1) de configuração do módulo ônibus."""
    if not is_onibus_config_table_available(db):
        return None
    return db.get(OnibusConfig, 1)


def get_or_create_onibus_config(
    db: Session,
    *,
    now: datetime,
) -> OnibusConfig:
    """Obtém ou inicializa a linha singleton (id_config=1) de configuração do módulo ônibus."""
    config = db.get(OnibusConfig, 1)
    if config is None:
        config = OnibusConfig(
            id_config=1,
            hash_pin_cadastro_motorista=None,
            atualizado_em=now,
            atualizado_por=None,
        )
        db.add(config)
        db.flush()
    return config


def get_usuario_nome_by_id(db: Session, id_usuario: int | None) -> str | None:
    """Resolve o ``nome_completo`` de um usuário do portal para exibição em auditorias."""
    if id_usuario is None:
        return None
    user = db.get(Usuario, id_usuario)
    return user.nome_completo if user is not None else None


def list_usuarios_nomes_by_ids(db: Session, user_ids: Sequence[int]) -> dict[int, str]:
    """Carrega nomes de usuários em lote (evita N+1 em listagens de auditoria)."""
    if not user_ids:
        return {}
    rows = db.scalars(select(Usuario).where(Usuario.id_usuario.in_(user_ids))).all()
    return {row.id_usuario: row.nome_completo for row in rows}


# ---------------------------------------------------------------------------
# Convites Mágicos de Gestores (Cadastro Facial Simplificado)
# ---------------------------------------------------------------------------


def is_convite_gestor_table_available(db: Session) -> bool:
    """Confirma se a migration da tabela op_logistica_onibus_convite_gestor já foi aplicada."""
    return _is_table_available_cached(
        db, OnibusConviteGestor.__tablename__, _convite_gestor_table_available_binds
    )


def list_convites_gestor(
    db: Session,
    *,
    ativo: bool | None = None,
) -> list[OnibusConviteGestor]:
    """Lista links de cadastro por gestor ordenando ativos primeiro."""
    statement = select(OnibusConviteGestor)
    if ativo is not None:
        statement = statement.where(OnibusConviteGestor.ativo.is_(ativo))
    statement = statement.order_by(
        OnibusConviteGestor.ativo.desc(),
        OnibusConviteGestor.criado_em.desc(),
        OnibusConviteGestor.id_convite.desc(),
    )
    return list(db.scalars(statement).all())


def get_convite_gestor(db: Session, id_convite: int) -> OnibusConviteGestor | None:
    """Busca um convite pelo seu ID primário."""
    return db.get(OnibusConviteGestor, id_convite)


def get_convite_gestor_by_hash(db: Session, hash_token: str) -> OnibusConviteGestor | None:
    """Localiza convite pelo digest SHA-256 do token opaco."""
    return db.scalar(
        select(OnibusConviteGestor).where(OnibusConviteGestor.hash_token == hash_token)
    )


def add_convite_gestor(db: Session, convite: OnibusConviteGestor) -> OnibusConviteGestor:
    """Persiste novo convite na sessão e executa flush para gerar ``id_convite``."""
    db.add(convite)
    db.flush()
    return convite


def register_convite_gestor_usage(
    db: Session,
    *,
    id_convite: int,
    now: datetime,
) -> None:
    """Incrementa atomicamente o contador de cadastros e atualiza ``ultimo_uso_em``."""
    db.execute(
        update(OnibusConviteGestor)
        .where(OnibusConviteGestor.id_convite == id_convite)
        .values(
            total_cadastros=OnibusConviteGestor.total_cadastros + 1,
            ultimo_uso_em=now,
            atualizado_em=now,
        )
    )
