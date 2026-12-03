"""Consultas e persistência do módulo Controle do Ônibus (sem lógica de negócio)."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime

from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.orm import Session

from app.modules.catalogs.models import Setor

from .models import (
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
)


def _is_sqlite(db: Session) -> bool:
    return db.get_bind().dialect.name == "sqlite"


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
        pattern = f"%{busca.strip().lower()}%"
        base = base.where(
            or_(
                func.lower(OnibusPessoa.nome_completo).like(pattern),
                func.lower(OnibusPessoa.matricula).like(pattern),
                func.lower(func.coalesce(OnibusPessoa.setor_trabalho, "")).like(pattern),
            )
        )

    total = int(db.scalar(select(func.count()).select_from(base.subquery())) or 0)
    rows = list(
        db.scalars(
            base.order_by(OnibusPessoa.ativo.desc(), OnibusPessoa.nome_completo.asc())
            .limit(limit)
            .offset(offset)
        ).all()
    )
    return rows, total


def search_active_pessoas(db: Session, *, query: str, limit: int = 20) -> list[OnibusPessoa]:
    pattern = f"%{query.strip().lower()}%"
    statement = (
        select(OnibusPessoa)
        .where(
            OnibusPessoa.ativo.is_(True),
            or_(
                func.lower(OnibusPessoa.nome_completo).like(pattern),
                func.lower(OnibusPessoa.matricula).like(pattern),
            ),
        )
        .order_by(OnibusPessoa.nome_completo.asc())
        .limit(limit)
    )
    return list(db.scalars(statement).all())


def get_pessoa(db: Session, id_pessoa: int) -> OnibusPessoa | None:
    return db.get(OnibusPessoa, id_pessoa)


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
    return {int(row[0]): int(row[1]) for row in rows}


def delete_templates_for_pessoa(db: Session, id_pessoa: int) -> int:
    """Apaga fisicamente os vetores faciais da pessoa (Decisão 2A / LGPD)."""
    result = db.execute(
        delete(OnibusTemplateFacial)
        .where(OnibusTemplateFacial.id_pessoa == id_pessoa)
        .execution_options(synchronize_session="fetch")
    )
    return int(result.rowcount or 0)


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
    return int(
        db.scalar(
            select(func.count(OnibusEmbarque.id_embarque)).where(
                OnibusEmbarque.id_viagem == id_viagem,
                OnibusEmbarque.saida_em.is_(None),
            )
        )
        or 0
    )


def count_total_embarques_for_viagem(db: Session, id_viagem: int) -> int:
    return int(
        db.scalar(
            select(func.count(OnibusEmbarque.id_embarque)).where(
                OnibusEmbarque.id_viagem == id_viagem,
            )
        )
        or 0
    )


def count_pending_tentativas_for_viagem(db: Session, id_viagem: int) -> int:
    return int(
        db.scalar(
            select(func.count(OnibusTentativa.id_tentativa)).where(
                OnibusTentativa.id_viagem == id_viagem,
                OnibusTentativa.situacao == "PENDENTE",
            )
        )
        or 0
    )


def close_open_embarques_for_viagem(
    db: Session,
    *,
    id_viagem: int,
    saida_em: datetime,
    modo_saida: str,
) -> int:
    result = db.execute(
        update(OnibusEmbarque)
        .where(
            OnibusEmbarque.id_viagem == id_viagem,
            OnibusEmbarque.saida_em.is_(None),
        )
        .values(saida_em=saida_em, modo_saida=modo_saida)
        .execution_options(synchronize_session="fetch")
    )
    return int(result.rowcount or 0)


def delete_expired_evidencias(db: Session, *, now: datetime) -> int:
    """Remove fotos de evidência vencidas (15 dias); FK ON DELETE SET NULL preserva o histórico."""
    result = db.execute(
        delete(OnibusEvidencia)
        .where(OnibusEvidencia.expira_em < now)
        .execution_options(synchronize_session="fetch")
    )
    return int(result.rowcount or 0)


def expire_old_pendencias(db: Session, *, closed_before: datetime) -> int:
    """Marca como VENCIDA pendências de viagens encerradas há mais de 24 horas."""
    expired_trip_ids = select(OnibusViagem.id_viagem).where(
        OnibusViagem.encerrada_em.is_not(None),
        OnibusViagem.encerrada_em < closed_before,
    )
    result = db.execute(
        update(OnibusTentativa)
        .where(
            OnibusTentativa.situacao == "PENDENTE",
            OnibusTentativa.id_viagem.in_(expired_trip_ids),
        )
        .values(situacao="VENCIDA")
        .execution_options(synchronize_session="fetch")
    )
    return int(result.rowcount or 0)
