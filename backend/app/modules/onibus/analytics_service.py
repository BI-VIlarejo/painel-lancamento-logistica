"""Indicadores gerenciais (4.9), uso por colaborador, métricas técnicas (12.2) e CSV auditado.

Converte intervalos de data em ``America/Sao_Paulo`` para UTC antes de consultar o banco,
consolida cobertura biométrica e taxa de reconhecimento facial, e aplica sanitização contra
injeção de fórmulas Excel (CSV Injection) em todas as exportações auditadas.
"""

from __future__ import annotations

import csv
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from io import StringIO
from uuid import UUID
from zoneinfo import ZoneInfo

from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.exceptions import APIError, ConflictError, NotFoundError, ServiceUnavailableError
from app.modules.access_control.service import AuthorizationContext

from . import management_service, repository, service
from .models import OnibusPessoa
from .schemas import (
    OnibusContagemMotivoItem,
    OnibusFalhaRepetidaItem,
    OnibusIndicadorDiaItem,
    OnibusIndicadorEmbarqueItem,
    OnibusIndicadorEmbarquePage,
    OnibusIndicadoresCadastrados,
    OnibusIndicadoresEmbarques,
    OnibusIndicadoresResponse,
    OnibusIndicadoresViagens,
    OnibusIndicadorRotaItem,
    OnibusMetricaDiaItem,
    OnibusMetricaHorarioItem,
    OnibusMetricasReconhecimentoResponse,
    OnibusMetricasResumo,
    OnibusMetricaVeiculoItem,
    OnibusPessoaEmbarqueItem,
    OnibusPessoaEmbarquePage,
    OnibusPessoaUsoItem,
    OnibusPessoaUsoPage,
    OnibusPessoaUsoSort,
    OnibusSemBiometriaItem,
    OnibusSentido,
    OnibusViagemStatusFiltro,
)

_BUSINESS_TZ = ZoneInfo("America/Sao_Paulo")


@dataclass
class _PersonUsageAcc:
    """Acumulador tipado de embarques por colaborador para evitar dicts heterogêneos."""

    pessoa: OnibusPessoa
    total: int
    faciais: int
    manuais: int
    ultima: datetime


def _now() -> datetime:
    """Retorna timestamp UTC atual sem tzinfo."""
    return datetime.now(UTC).replace(tzinfo=None)


def _business_today() -> date:
    """Retorna a data calendário corrente no fuso comercial ``America/Sao_Paulo``."""
    return datetime.now(_BUSINESS_TZ).date()


def _to_business_date(dt_utc: datetime) -> date:
    """Converte um timestamp UTC ingênuo para a data local em ``America/Sao_Paulo``."""
    return dt_utc.replace(tzinfo=UTC).astimezone(_BUSINESS_TZ).date()


def _format_brt_datetime(dt_utc: datetime | None) -> str:
    """Formata timestamp UTC em ``DD/MM/AAAA HH:MM`` (BRT) para colunas de exportação CSV."""
    if dt_utc is None:
        return ""
    local = dt_utc.replace(tzinfo=UTC).astimezone(_BUSINESS_TZ)
    return local.strftime("%d/%m/%Y %H:%M")


def _database_unavailable(db: Session, _exc: SQLAlchemyError) -> ServiceUnavailableError:
    """Executa rollback seguro e padroniza falhas de banco de indicadores como HTTP 503."""
    try:
        db.rollback()
    except SQLAlchemyError:
        pass
    return ServiceUnavailableError(
        "Não foi possível consultar os indicadores do Controle do Ônibus no momento."
    )


def _resolve_period(de: date | None, ate: date | None) -> tuple[date, date, datetime, datetime]:
    """Resolve janela de análise (padrão 30 dias inclusivos) em datas BRT e limites UTC."""
    today = _business_today()
    resolved_ate = ate or today
    resolved_de = de or (resolved_ate - timedelta(days=29))
    if resolved_de > resolved_ate:
        raise ConflictError("A data inicial não pode ser posterior à data final.")
    if (resolved_ate - resolved_de).days > 366:
        raise ConflictError("O período máximo de consulta é de 366 dias.")
    start_utc, end_utc = management_service.business_period_utc_bounds(resolved_de, resolved_ate)
    assert start_utc is not None and end_utc is not None
    return resolved_de, resolved_ate, start_utc, end_utc


def _csv_row(values: list[object]) -> str:
    """Formata linha CSV com ponto e vírgula e proteção contra injeção de fórmulas no Excel."""
    buffer = StringIO(newline="")
    writer = csv.writer(buffer, delimiter=";", lineterminator="\r\n")
    sanitized: list[str] = []
    for value in values:
        text = "" if value is None else str(value)
        if text.startswith(("=", "+", "-", "@", "\t", "\r", "\n")):
            text = "'" + text
        sanitized.append(text)
    writer.writerow(sanitized)
    return buffer.getvalue()


def _pct(part: int, total: int) -> float:
    """Calcula percentual arredondado em 1 casa decimal com proteção contra divisão por zero."""
    if total <= 0:
        return 0.0
    return round((part / total) * 100.0, 1)


# ---------------------------------------------------------------------------
# Uso por Colaborador (GET /onibus/pessoas/uso e /pessoas/{id}/embarques)
# ---------------------------------------------------------------------------


def _build_pessoas_uso_items(
    db: Session,
    *,
    start_utc: datetime | None,
    end_utc: datetime | None,
    id_rota: int | None,
    sem_rota: bool = False,
    sentido: OnibusSentido | None,
    id_pessoa: int | None = None,
    busca: str | None,
    ordenacao: OnibusPessoaUsoSort,
) -> tuple[list[OnibusPessoaUsoItem], float]:
    """Agrega embarques (total, faciais e manuais) e média por colaborador no período."""
    rows = repository.list_embarques_in_period(
        db,
        start_utc=start_utc,
        end_utc=end_utc,
        id_rota=id_rota,
        sem_rota=sem_rota,
        sentido=sentido,
        id_pessoa=id_pessoa,
    )
    grouped: dict[int, _PersonUsageAcc] = {}
    for emb, _viagem, pessoa in rows:
        bucket = grouped.get(pessoa.id_pessoa)
        if bucket is None:
            bucket = _PersonUsageAcc(
                pessoa=pessoa,
                total=0,
                faciais=0,
                manuais=0,
                ultima=emb.embarque_em,
            )
            grouped[pessoa.id_pessoa] = bucket
        bucket.total += 1
        if emb.origem == "FACIAL":
            bucket.faciais += 1
        else:
            bucket.manuais += 1
        if emb.embarque_em > bucket.ultima:
            bucket.ultima = emb.embarque_em

    query_norm = busca.strip().lower() if busca and busca.strip() else ""
    items: list[OnibusPessoaUsoItem] = []
    for data in grouped.values():
        pessoa = data.pessoa
        if query_norm:
            haystack = (
                f"{pessoa.nome_completo} {pessoa.matricula} {pessoa.setor_trabalho or ''}".lower()
            )
            if query_norm not in haystack:
                continue
        items.append(
            OnibusPessoaUsoItem(
                id_pessoa=pessoa.id_pessoa,
                nome_completo=pessoa.nome_completo,
                matricula=pessoa.matricula,
                setor_trabalho=pessoa.setor_trabalho,
                biometria_situacao=pessoa.biometria_situacao,  # type: ignore[arg-type]
                ativo=pessoa.ativo,
                total_embarques=data.total,
                embarques_faciais=data.faciais,
                embarques_manuais=data.manuais,
                ultima_viagem_em=data.ultima,
            )
        )

    if ordenacao == "viagens_asc":
        items.sort(key=lambda item: (item.total_embarques, item.nome_completo.lower()))
    elif ordenacao == "nome_asc":
        items.sort(key=lambda item: item.nome_completo.lower())
    elif ordenacao == "ultima_desc":
        items.sort(
            key=lambda item: (
                item.ultima_viagem_em or datetime.min,
                item.total_embarques,
            ),
            reverse=True,
        )
    else:
        items.sort(key=lambda item: (-item.total_embarques, item.nome_completo.lower()))

    media = (
        round(sum(item.total_embarques for item in items) / len(items), 2)
        if items
        else 0.0
    )
    return items, media


def list_pessoas_uso(
    db: Session,
    *,
    access: AuthorizationContext,
    de: date | None = None,
    ate: date | None = None,
    id_rota: int | None = None,
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    id_pessoa: int | None = None,
    busca: str | None = None,
    ordenacao: OnibusPessoaUsoSort = "viagens_desc",
    limit: int = 50,
    offset: int = 0,
) -> OnibusPessoaUsoPage:
    """Lista viagens por colaborador no período (padrão 30d, teto 366d) com média geral."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        management_service.sync_operational_state(db, now=now)
        _de, _ate, start_utc, end_utc = _resolve_period(de, ate)
        items, media = _build_pessoas_uso_items(
            db,
            start_utc=start_utc,
            end_utc=end_utc,
            id_rota=id_rota,
            sem_rota=sem_rota,
            sentido=sentido,
            id_pessoa=id_pessoa,
            busca=busca,
            ordenacao=ordenacao,
        )
        return OnibusPessoaUsoPage(
            items=items[offset : offset + limit],
            total=len(items),
            media_viagens_por_colaborador=media,
            limit=limit,
            offset=offset,
        )
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def list_pessoa_embarques(
    db: Session,
    *,
    id_pessoa: int,
    access: AuthorizationContext,
    de: date | None = None,
    ate: date | None = None,
    id_rota: int | None = None,
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    limit: int = 50,
    offset: int = 0,
) -> OnibusPessoaEmbarquePage:
    """Histórico individual de embarques de um colaborador."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        management_service.sync_operational_state(db, now=now)
        pessoa = repository.get_pessoa(db, id_pessoa)
        if pessoa is None:
            raise NotFoundError("Colaborador não encontrado.")
        start_utc, end_utc = management_service.business_period_utc_bounds(de, ate)
        rows, total = repository.list_pessoa_embarques_page(
            db,
            id_pessoa=id_pessoa,
            start_utc=start_utc,
            end_utc=end_utc,
            id_rota=id_rota,
            sem_rota=sem_rota,
            sentido=sentido,
            limit=limit,
            offset=offset,
        )
        veiculos_by_id = repository.list_veiculos_by_ids(
            db, [viagem.id_veiculo for _, viagem in rows]
        )
        rotas_by_id = repository.list_rotas_by_ids(
            db, [viagem.id_rota for _, viagem in rows if viagem.id_rota is not None]
        )
        valid_evidencias = repository.list_valid_evidencia_ids(
            db,
            [emb.id_evidencia for emb, _ in rows if emb.id_evidencia is not None],
            now=now,
        )
        items = [
            OnibusPessoaEmbarqueItem(
                codigo_embarque=UUID(emb.codigo_embarque),
                codigo_viagem=UUID(viagem.codigo_viagem),
                nome_veiculo=(
                    veiculos_by_id[viagem.id_veiculo].nome
                    if viagem.id_veiculo in veiculos_by_id
                    else f"Ônibus {viagem.id_veiculo}"
                ),
                nome_rota=(
                    rotas_by_id[viagem.id_rota].nome
                    if viagem.id_rota in rotas_by_id
                    else None
                ),
                sentido=viagem.sentido,  # type: ignore[arg-type]
                embarque_em=emb.embarque_em,
                saida_em=emb.saida_em,
                modo_saida=emb.modo_saida,
                origem=emb.origem,
                motivo_manual=emb.motivo_manual,
                registrado_offline=emb.registrado_offline,
                sem_localizacao=emb.sem_localizacao,
                id_evidencia=emb.id_evidencia,
                evidencia_disponivel=(
                    emb.id_evidencia is not None and emb.id_evidencia in valid_evidencias
                ),
            )
            for emb, viagem in rows
        ]
        return OnibusPessoaEmbarquePage(
            id_pessoa=pessoa.id_pessoa,
            nome_completo=pessoa.nome_completo,
            matricula=pessoa.matricula,
            setor_trabalho=pessoa.setor_trabalho,
            biometria_situacao=pessoa.biometria_situacao,  # type: ignore[arg-type]
            items=items,
            total=total,
            limit=limit,
            offset=offset,
        )
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def list_indicadores_embarques(
    db: Session,
    *,
    access: AuthorizationContext,
    de: date | None = None,
    ate: date | None = None,
    id_rota: int | None = None,
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    id_pessoa: int | None = None,
    busca: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> OnibusIndicadorEmbarquePage:
    """Detalhamento nominal paginado de embarques para drill-down por dia ou rota."""
    try:
        service.require_onibus_scope(db, access)
        if id_rota is not None and sem_rota:
            raise ConflictError("Não informe rota específica e sem_rota ao mesmo tempo.")
        now = _now()
        management_service.sync_operational_state(db, now=now)
        _periodo_de, _periodo_ate, start_utc, end_utc = _resolve_period(de, ate)

        rows, total, distinct_people = repository.list_embarques_drilldown_page(
            db,
            start_utc=start_utc,
            end_utc=end_utc,
            id_rota=id_rota,
            sem_rota=sem_rota,
            sentido=sentido,
            id_pessoa=id_pessoa,
            busca=busca,
            limit=limit,
            offset=offset,
        )

        veiculos_by_id = repository.list_veiculos_by_ids(
            db, [viagem.id_veiculo for _, viagem, _ in rows]
        )
        rotas_by_id = repository.list_rotas_by_ids(
            db, [viagem.id_rota for _, viagem, _ in rows if viagem.id_rota is not None]
        )
        motoristas_by_id = repository.list_pessoas_by_ids(
            db, [viagem.id_pessoa_motorista for _, viagem, _ in rows]
        )
        valid_evidencias = repository.list_valid_evidencia_ids(
            db,
            [emb.id_evidencia for emb, _, _ in rows if emb.id_evidencia is not None],
            now=now,
        )

        items: list[OnibusIndicadorEmbarqueItem] = []
        for emb, viagem, pessoa in rows:
            veiculo = veiculos_by_id.get(viagem.id_veiculo)
            rota = rotas_by_id.get(viagem.id_rota) if viagem.id_rota is not None else None
            motorista = motoristas_by_id.get(viagem.id_pessoa_motorista)
            items.append(
                OnibusIndicadorEmbarqueItem(
                    codigo_embarque=UUID(emb.codigo_embarque),
                    codigo_viagem=UUID(viagem.codigo_viagem),
                    id_pessoa=pessoa.id_pessoa,
                    nome_completo=pessoa.nome_completo,
                    matricula=pessoa.matricula,
                    setor_trabalho=pessoa.setor_trabalho,
                    nome_veiculo=veiculo.nome if veiculo else f"Ônibus {viagem.id_veiculo}",
                    placa_veiculo=veiculo.placa if veiculo else None,
                    nome_rota=rota.nome if rota else None,
                    sentido=viagem.sentido,  # type: ignore[arg-type]
                    nome_motorista=motorista.nome_completo if motorista else None,
                    embarque_em=emb.embarque_em,
                    saida_em=emb.saida_em,
                    modo_saida=emb.modo_saida,
                    origem=emb.origem,
                    motivo_manual=emb.motivo_manual,
                    registrado_offline=emb.registrado_offline,
                    sem_localizacao=emb.sem_localizacao,
                    id_evidencia=emb.id_evidencia,
                    evidencia_disponivel=(
                        emb.id_evidencia is not None and emb.id_evidencia in valid_evidencias
                    ),
                )
            )

        return OnibusIndicadorEmbarquePage(
            items=items,
            total=total,
            colaboradores_distintos=distinct_people,
            limit=limit,
            offset=offset,
        )
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Indicadores Gerenciais (Seção 4.9 — GET /onibus/indicadores)
# ---------------------------------------------------------------------------


def get_indicadores(
    db: Session,
    *,
    access: AuthorizationContext,
    de: date | None = None,
    ate: date | None = None,
    id_rota: int | None = None,
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    id_pessoa: int | None = None,
) -> OnibusIndicadoresResponse:
    """Painel de indicadores gerenciais com cobertura biométrica, viagens, uso e KM."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        management_service.sync_operational_state(db, now=now)
        periodo_de, periodo_ate, start_utc, end_utc = _resolve_period(de, ate)

        active_passengers = repository.list_active_passengers(db)
        viagens = repository.list_viagens_in_period(
            db,
            start_utc=start_utc,
            end_utc=end_utc,
            id_rota=id_rota,
            sem_rota=sem_rota,
            sentido=sentido,
        )
        emb_rows = repository.list_embarques_in_period(
            db,
            start_utc=start_utc,
            end_utc=end_utc,
            id_rota=id_rota,
            sem_rota=sem_rota,
            sentido=sentido,
            id_pessoa=id_pessoa,
        )

        # Quando filtrado por colaborador, restringe viagens às viagens em que ele embarcou
        if id_pessoa is not None:
            person_trip_ids = {viagem.id_viagem for _, viagem, _ in emb_rows}
            viagens = [v for v in viagens if v.id_viagem in person_trip_ids]

        rota_ids = [
            rid
            for rid in {
                *(v.id_rota for v in viagens),
                *(viagem.id_rota for _, viagem, _ in emb_rows),
            }
            if rid is not None
        ]
        rotas_by_id = repository.list_rotas_by_ids(db, rota_ids)

        # 1) Colaboradores cadastrados (ativos com papel passageiro)
        com_bio = 0
        sem_bio_pend = 0
        sem_bio_rec = 0
        manual_counts_by_person: dict[int, int] = defaultdict(int)
        for emb, _, pessoa in emb_rows:
            if emb.origem != "FACIAL":
                manual_counts_by_person[pessoa.id_pessoa] += 1

        sem_biometria_lista: list[OnibusSemBiometriaItem] = []
        for p in active_passengers:
            if p.biometria_situacao == "CADASTRADA":
                com_bio += 1
            else:
                if p.biometria_situacao == "RECUSADA":
                    sem_bio_rec += 1
                else:
                    sem_bio_pend += 1
                sem_biometria_lista.append(
                    OnibusSemBiometriaItem(
                        id_pessoa=p.id_pessoa,
                        nome_completo=p.nome_completo,
                        matricula=p.matricula,
                        setor_trabalho=p.setor_trabalho,
                        biometria_situacao=p.biometria_situacao,  # type: ignore[arg-type]
                        embarques_manuais_periodo=manual_counts_by_person.get(p.id_pessoa, 0),
                    )
                )

        # Lista de quem foi registrado manualmente sem biometria no período (Seção 12.3)
        manuais_sem_bio_map: dict[int, OnibusSemBiometriaItem] = {}
        for emb, _, pessoa in emb_rows:
            if emb.origem != "FACIAL" and pessoa.biometria_situacao != "CADASTRADA":
                item = manuais_sem_bio_map.get(pessoa.id_pessoa)
                if item is None:
                    manuais_sem_bio_map[pessoa.id_pessoa] = OnibusSemBiometriaItem(
                        id_pessoa=pessoa.id_pessoa,
                        nome_completo=pessoa.nome_completo,
                        matricula=pessoa.matricula,
                        setor_trabalho=pessoa.setor_trabalho,
                        biometria_situacao=pessoa.biometria_situacao,  # type: ignore[arg-type]
                        embarques_manuais_periodo=1,
                    )
                else:
                    item.embarques_manuais_periodo += 1
        manuais_sem_biometria = sorted(
            manuais_sem_bio_map.values(),
            key=lambda x: (-x.embarques_manuais_periodo, x.nome_completo.lower()),
        )

        # 2) Viagens feitas (encerradas) e KM total planejado
        closed_viagens = [v for v in viagens if v.encerrada_em is not None]
        open_viagens = [v for v in viagens if v.encerrada_em is None]
        enc_motorista = sum(1 for v in closed_viagens if v.encerrada_por == "MOTORISTA")
        enc_gestao = sum(1 for v in closed_viagens if v.encerrada_por == "GESTAO")
        enc_sistema = sum(1 for v in closed_viagens if v.encerrada_por == "SISTEMA")
        km_total = sum(
            (Decimal(v.distancia_km) for v in closed_viagens if v.distancia_km is not None),
            Decimal("0.0"),
        )

        # 3) Agregações por dia, por rota e por colaborador
        day_trips: dict[date, list] = defaultdict(list)
        for v in closed_viagens:
            day_trips[_to_business_date(v.iniciada_em)].append(v)

        day_embs: dict[date, list] = defaultdict(list)
        rota_embs: dict[int | None, list] = defaultdict(list)
        rota_closed_trips: dict[int | None, list] = defaultdict(list)
        for v in closed_viagens:
            rota_closed_trips[v.id_rota].append(v)

        person_usage: dict[int, _PersonUsageAcc] = {}
        distinct_people: set[int] = set()
        total_faciais = 0
        total_manuais = 0
        for emb, viagem, pessoa in emb_rows:
            d = _to_business_date(emb.embarque_em)
            day_embs[d].append(emb)
            rota_embs[viagem.id_rota].append(emb)
            distinct_people.add(pessoa.id_pessoa)
            if emb.origem == "FACIAL":
                total_faciais += 1
            else:
                total_manuais += 1
            pb = person_usage.get(pessoa.id_pessoa)
            if pb is None:
                pb = _PersonUsageAcc(
                    pessoa=pessoa,
                    total=0,
                    faciais=0,
                    manuais=0,
                    ultima=emb.embarque_em,
                )
                person_usage[pessoa.id_pessoa] = pb
            pb.total += 1
            if emb.origem == "FACIAL":
                pb.faciais += 1
            else:
                pb.manuais += 1
            if emb.embarque_em > pb.ultima:
                pb.ultima = emb.embarque_em

        all_days = sorted(set(day_trips.keys()) | set(day_embs.keys()))
        por_dia: list[OnibusIndicadorDiaItem] = []
        for d in all_days:
            t_list = day_trips.get(d, [])
            e_list = day_embs.get(d, [])
            por_dia.append(
                OnibusIndicadorDiaItem(
                    data=d,
                    viagens_feitas=len(t_list),
                    fechadas_automaticamente=sum(
                        1 for v in t_list if v.encerrada_por == "SISTEMA"
                    ),
                    colaboradores_distintos=len({e.id_pessoa for e in e_list}),
                    embarques=len(e_list),
                    embarques_faciais=sum(1 for e in e_list if e.origem == "FACIAL"),
                    embarques_manuais=sum(1 for e in e_list if e.origem != "FACIAL"),
                    km_total=sum(
                        (Decimal(v.distancia_km) for v in t_list if v.distancia_km is not None),
                        Decimal("0.0"),
                    ),
                )
            )

        all_rota_keys = set(rota_closed_trips.keys()) | set(rota_embs.keys())
        por_rota: list[OnibusIndicadorRotaItem] = []
        for r_id in all_rota_keys:
            rota_obj = rotas_by_id.get(r_id) if r_id is not None else None
            t_list = rota_closed_trips.get(r_id, [])
            e_list = rota_embs.get(r_id, [])
            km_rota = sum(
                (Decimal(v.distancia_km) for v in t_list if v.distancia_km is not None),
                Decimal("0.0"),
            )
            trip_count_for_avg = len(t_list) or len({e.id_viagem for e in e_list})
            por_rota.append(
                OnibusIndicadorRotaItem(
                    id_rota=r_id,
                    nome_rota=(
                        rota_obj.nome
                        if rota_obj
                        else (
                            "Trajeto livre (Cobli)" if r_id is None else "Rota não informada"
                        )
                    ),
                    horario_previsto=rota_obj.horario_previsto if rota_obj else None,
                    sentido_padrao=(
                        rota_obj.sentido_padrao if rota_obj else None  # type: ignore[arg-type]
                    ),
                    viagens_feitas=len(t_list),
                    embarques=len(e_list),
                    colaboradores_distintos=len({e.id_pessoa for e in e_list}),
                    ocupacao_media=(
                        round(len(e_list) / trip_count_for_avg, 1)
                        if trip_count_for_avg > 0
                        else 0.0
                    ),
                    km_total=km_rota,
                )
            )
        por_rota.sort(key=lambda r: (r.horario_previsto or "99:99", r.nome_rota.lower()))

        por_colaborador = [
            OnibusPessoaUsoItem(
                id_pessoa=data.pessoa.id_pessoa,
                nome_completo=data.pessoa.nome_completo,
                matricula=data.pessoa.matricula,
                setor_trabalho=data.pessoa.setor_trabalho,
                biometria_situacao=data.pessoa.biometria_situacao,  # type: ignore[arg-type]
                ativo=data.pessoa.ativo,
                total_embarques=data.total,
                embarques_faciais=data.faciais,
                embarques_manuais=data.manuais,
                ultima_viagem_em=data.ultima,
            )
            for data in person_usage.values()
        ]
        por_colaborador.sort(key=lambda item: (-item.total_embarques, item.nome_completo.lower()))

        total_embs = total_faciais + total_manuais
        trip_denom = len(closed_viagens) or len(viagens)
        active_days_count = sum(1 for item in por_dia if item.colaboradores_distintos > 0)
        media_colab_dia = (
            round(
                sum(item.colaboradores_distintos for item in por_dia) / active_days_count,
                1,
            )
            if active_days_count > 0
            else 0.0
        )
        media_viagens_colab = (
            round(total_embs / len(distinct_people), 2) if distinct_people else 0.0
        )

        return OnibusIndicadoresResponse(
            periodo_de=periodo_de,
            periodo_ate=periodo_ate,
            cadastrados=OnibusIndicadoresCadastrados(
                total_ativos=len(active_passengers),
                com_biometria=com_bio,
                sem_biometria_pendente=sem_bio_pend,
                sem_biometria_recusada=sem_bio_rec,
                cobertura_percentual=_pct(com_bio, len(active_passengers)),
                sem_biometria_lista=sem_biometria_lista,
            ),
            viagens=OnibusIndicadoresViagens(
                total_feitas=len(closed_viagens),
                encerradas_motorista=enc_motorista,
                encerradas_gestao=enc_gestao,
                fechadas_automaticamente=enc_sistema,
                abertas_no_periodo=len(open_viagens),
            ),
            embarques=OnibusIndicadoresEmbarques(
                total=total_embs,
                faciais=total_faciais,
                manuais=total_manuais,
                taxa_facial_percentual=_pct(total_faciais, total_embs),
                ocupacao_media_por_viagem=(
                    round(total_embs / trip_denom, 1) if trip_denom > 0 else 0.0
                ),
                colaboradores_distintos_periodo=len(distinct_people),
                media_colaboradores_por_dia=media_colab_dia,
                media_viagens_por_colaborador=media_viagens_colab,
            ),
            km_total=km_total,
            por_dia=por_dia,
            por_rota=por_rota,
            por_colaborador=por_colaborador,
            manuais_sem_biometria=manuais_sem_biometria,
        )
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Métricas Técnicas de Reconhecimento (Seção 12.2 — GET /onibus/metricas/reconhecimento)
# ---------------------------------------------------------------------------


def get_metricas_reconhecimento(
    db: Session,
    *,
    access: AuthorizationContext,
    de: date | None = None,
    ate: date | None = None,
    id_veiculo: int | None = None,
) -> OnibusMetricasReconhecimentoResponse:
    """Calcula métricas técnicas de reconhecimento facial, falhas repetidas e terminais."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        management_service.sync_operational_state(db, now=now)
        periodo_de, periodo_ate, start_utc, end_utc = _resolve_period(de, ate)

        viagens = repository.list_viagens_in_period(
            db,
            start_utc=start_utc,
            end_utc=end_utc,
            id_veiculo=id_veiculo,
        )
        emb_rows = repository.list_embarques_in_period(
            db,
            start_utc=start_utc,
            end_utc=end_utc,
            id_veiculo=id_veiculo,
        )
        tentativas = repository.list_tentativas_in_period(
            db,
            start_utc=start_utc,
            end_utc=end_utc,
            id_veiculo=id_veiculo,
        )
        terminal_rows = repository.list_terminais(db, ativo=True)

        veiculo_ids = list(
            {
                *(v.id_veiculo for v in viagens),
                *(t.id_veiculo for t in tentativas if t.id_veiculo is not None),
            }
        )
        veiculos_by_id = repository.list_veiculos_by_ids(db, veiculo_ids)
        rotas_by_id = repository.list_rotas_by_ids(
            db, [v.id_rota for v in viagens if v.id_rota is not None]
        )

        # Contagens gerais
        faciais = [e for e, _, _ in emb_rows if e.origem == "FACIAL"]
        manuais = [e for e, _, _ in emb_rows if e.origem != "FACIAL"]
        total_embs = len(emb_rows)
        offline_count = sum(1 for e, _, _ in emb_rows if e.registrado_offline)

        durations_all = [e.duracao_ms for e in faciais if e.duracao_ms is not None]
        tempo_medio_ms = (
            round(sum(durations_all) / len(durations_all)) if durations_all else None
        )

        recusas_nao_rec = sum(1 for t in tentativas if t.motivo == "NAO_RECONHECIDO")
        recusas_amb = sum(1 for t in tentativas if t.motivo == "AMBIGUO")
        recusas_div = sum(1 for t in tentativas if t.motivo == "LEITURAS_DIVERGENTES")

        # Taxa 1ª tentativa: embarques faciais / (embarques faciais + todas as recusas faciais)
        recusas_faciais = recusas_nao_rec + recusas_amb + recusas_div
        taxa_primeira = _pct(len(faciais), len(faciais) + recusas_faciais)
        # Taxa até 3ª tentativa: faciais / (faciais + pendências não descartadas como falso-alarme)
        falhas_finais = sum(
            1
            for t in tentativas
            if t.motivo in ("NAO_RECONHECIDO", "AMBIGUO", "LEITURAS_DIVERGENTES")
            and t.situacao in ("PENDENTE", "REGISTRADA", "VENCIDA")
        )
        taxa_ate_terceira = _pct(len(faciais), len(faciais) + falhas_finais)

        # Terminais ativos pareados (não revogados) sem contato há > 24h
        stale_cutoff = now - timedelta(hours=24)
        terminais_sem_contato = sum(
            1
            for term, _ in terminal_rows
            if service.is_terminal_paired(term)
            and (term.ultimo_contato_em is None or term.ultimo_contato_em < stale_cutoff)
        )

        # Manuais por motivo
        manual_motivos: dict[str, int] = defaultdict(int)
        for e in manuais:
            manual_motivos[e.motivo_manual or "OUTRO"] += 1
        manuais_por_motivo = [
            OnibusContagemMotivoItem(
                motivo=motivo,
                quantidade=qty,
                percentual=_pct(qty, len(manuais)),
            )
            for motivo, qty in sorted(manual_motivos.items(), key=lambda kv: -kv[1])
        ]

        # Recusas por motivo
        recusa_motivos: dict[str, int] = defaultdict(int)
        for t in tentativas:
            recusa_motivos[t.motivo] += 1
        recusas_por_motivo = [
            OnibusContagemMotivoItem(
                motivo=motivo,
                quantidade=qty,
                percentual=_pct(qty, len(tentativas)),
            )
            for motivo, qty in sorted(recusa_motivos.items(), key=lambda kv: -kv[1])
        ]

        # Por dia
        day_faciais: dict[date, int] = defaultdict(int)
        day_manuais: dict[date, int] = defaultdict(int)
        day_offline: dict[date, int] = defaultdict(int)
        day_durations: dict[date, list[int]] = defaultdict(list)
        for emb, _, _ in emb_rows:
            d = _to_business_date(emb.embarque_em)
            if emb.origem == "FACIAL":
                day_faciais[d] += 1
                if emb.duracao_ms is not None:
                    day_durations[d].append(emb.duracao_ms)
            else:
                day_manuais[d] += 1
            if emb.registrado_offline:
                day_offline[d] += 1

        day_recusas: dict[date, int] = defaultdict(int)
        day_amb: dict[date, int] = defaultdict(int)
        for t in tentativas:
            d = _to_business_date(t.ocorrida_em)
            day_recusas[d] += 1
            if t.motivo == "AMBIGUO":
                day_amb[d] += 1

        all_days = sorted(
            set(day_faciais.keys()) | set(day_manuais.keys()) | set(day_recusas.keys())
        )
        por_dia = [
            OnibusMetricaDiaItem(
                data=d,
                embarques_faciais=day_faciais[d],
                embarques_manuais=day_manuais[d],
                recusas=day_recusas[d],
                ambiguos=day_amb[d],
                tempo_medio_ms=(
                    round(sum(day_durations[d]) / len(day_durations[d]))
                    if day_durations[d]
                    else None
                ),
                registros_offline=day_offline[d],
            )
            for d in all_days
        ]

        # Por veículo
        veic_trips: dict[int | None, set[int]] = defaultdict(set)
        veic_faciais: dict[int | None, int] = defaultdict(int)
        veic_manuais: dict[int | None, int] = defaultdict(int)
        veic_durations: dict[int | None, list[int]] = defaultdict(list)
        veic_recusas: dict[int | None, int] = defaultdict(int)
        for v in viagens:
            veic_trips[v.id_veiculo].add(v.id_viagem)
        for emb, viagem, _ in emb_rows:
            vid = viagem.id_veiculo
            veic_trips[vid].add(viagem.id_viagem)
            if emb.origem == "FACIAL":
                veic_faciais[vid] += 1
                if emb.duracao_ms is not None:
                    veic_durations[vid].append(emb.duracao_ms)
            else:
                veic_manuais[vid] += 1
        for t in tentativas:
            veic_recusas[t.id_veiculo] += 1

        por_veiculo = [
            OnibusMetricaVeiculoItem(
                id_veiculo=vid,
                nome_veiculo=(
                    veiculos_by_id[vid].nome
                    if vid is not None and vid in veiculos_by_id
                    else "Sem ônibus vinculado"
                ),
                viagens=len(veic_trips[vid]),
                embarques_faciais=veic_faciais[vid],
                embarques_manuais=veic_manuais[vid],
                recusas=veic_recusas[vid],
                tempo_medio_ms=(
                    round(sum(veic_durations[vid]) / len(veic_durations[vid]))
                    if veic_durations[vid]
                    else None
                ),
            )
            for vid in sorted(
                set(veic_trips.keys()) | set(veic_recusas.keys()),
                key=lambda k: (k is None, k or 0),
            )
        ]

        # Por horário/rota (tempo médio por pessoa e tempo total de embarque por viagem)
        viagem_embs: dict[int, list] = defaultdict(list)
        for emb, viagem, _ in emb_rows:
            viagem_embs[viagem.id_viagem].append(emb)

        slot_trips: dict[str, list] = defaultdict(list)
        for v in viagens:
            rota = rotas_by_id.get(v.id_rota) if v.id_rota is not None else None
            if rota and rota.horario_previsto:
                label = f"{rota.horario_previsto} · {rota.nome}"
            elif rota:
                label = rota.nome
            else:
                local_h = v.iniciada_em.replace(tzinfo=UTC).astimezone(_BUSINESS_TZ)
                label = f"{local_h.strftime('%H:00')} (sem rota)"
            slot_trips[label].append(v)

        por_horario: list[OnibusMetricaHorarioItem] = []
        for label in sorted(slot_trips.keys()):
            t_list = slot_trips[label]
            f_cnt = 0
            m_cnt = 0
            durs: list[int] = []
            trip_spans_sec: list[int] = []
            for v in t_list:
                e_list = viagem_embs.get(v.id_viagem, [])
                if e_list:
                    times = [e.embarque_em for e in e_list]
                    span = int((max(times) - min(times)).total_seconds())
                    trip_spans_sec.append(span)
                for e in e_list:
                    if e.origem == "FACIAL":
                        f_cnt += 1
                        if e.duracao_ms is not None:
                            durs.append(e.duracao_ms)
                    else:
                        m_cnt += 1
            por_horario.append(
                OnibusMetricaHorarioItem(
                    horario_label=label,
                    viagens=len(t_list),
                    embarques_faciais=f_cnt,
                    embarques_manuais=m_cnt,
                    tempo_medio_ms=round(sum(durs) / len(durs)) if durs else None,
                    tempo_total_embarque_medio_seg=(
                        round(sum(trip_spans_sec) / len(trip_spans_sec))
                        if trip_spans_sec
                        else None
                    ),
                )
            )

        # Pessoas com falhas repetidas (candidatas a recadastro: >= 2 ocorrências ou >= 2 viagens)
        fail_counts: dict[int, int] = defaultdict(int)
        fail_trips: dict[int, set[int]] = defaultdict(set)
        fail_last: dict[int, datetime] = {}

        for emb, viagem, pessoa in emb_rows:
            if emb.origem == "MANUAL_SUPERVISAO" and emb.motivo_manual == "NAO_RECONHECIDO":
                pid = pessoa.id_pessoa
                fail_counts[pid] += 1
                fail_trips[pid].add(viagem.id_viagem)
                if pid not in fail_last or emb.embarque_em > fail_last[pid]:
                    fail_last[pid] = emb.embarque_em

        for t in tentativas:
            if t.motivo == "AMBIGUO":
                for cid in (t.id_pessoa_candidata_1, t.id_pessoa_candidata_2):
                    if cid is not None:
                        fail_counts[cid] += 1
                        if t.id_viagem is not None:
                            fail_trips[cid].add(t.id_viagem)
                        if cid not in fail_last or t.ocorrida_em > fail_last[cid]:
                            fail_last[cid] = t.ocorrida_em

        candidate_fail_ids = [pid for pid, cnt in fail_counts.items() if cnt >= 2]
        fail_people = repository.list_pessoas_by_ids(db, candidate_fail_ids)
        falhas_repetidas: list[OnibusFalhaRepetidaItem] = []
        for pid in candidate_fail_ids:
            p = fail_people.get(pid)
            if p is None or not p.ativo:
                continue
            falhas_repetidas.append(
                OnibusFalhaRepetidaItem(
                    id_pessoa=p.id_pessoa,
                    nome_completo=p.nome_completo,
                    matricula=p.matricula,
                    setor_trabalho=p.setor_trabalho,
                    biometria_situacao=p.biometria_situacao,  # type: ignore[arg-type]
                    ocorrencias_falha=fail_counts[pid],
                    viagens_com_falha=len(fail_trips[pid]),
                    ultima_ocorrencia_em=fail_last.get(pid),
                )
            )
        falhas_repetidas.sort(
            key=lambda item: (
                -item.ocorrencias_falha,
                -item.viagens_com_falha,
                item.nome_completo.lower(),
            )
        )

        return OnibusMetricasReconhecimentoResponse(
            periodo_de=periodo_de,
            periodo_ate=periodo_ate,
            resumo=OnibusMetricasResumo(
                total_embarques=total_embs,
                embarques_faciais=len(faciais),
                embarques_manuais=len(manuais),
                taxa_reconhecimento_facial_pct=_pct(len(faciais), total_embs),
                total_recusas=len(tentativas),
                recusas_nao_reconhecido=recusas_nao_rec,
                recusas_ambiguo=recusas_amb,
                recusas_leituras_divergentes=recusas_div,
                taxa_primeira_tentativa_pct=taxa_primeira,
                taxa_ate_terceira_tentativa_pct=taxa_ate_terceira,
                tempo_medio_ms=tempo_medio_ms,
                registros_offline=offline_count,
                terminais_sem_contato=terminais_sem_contato,
            ),
            manuais_por_motivo=manuais_por_motivo,
            recusas_por_motivo=recusas_por_motivo,
            por_dia=por_dia,
            por_veiculo=por_veiculo,
            por_horario=por_horario,
            falhas_repetidas=falhas_repetidas,
        )
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Exportações CSV Auditadas (BOM UTF-8 + ';' + proteção contra fórmulas)
# ---------------------------------------------------------------------------


def _audit_csv_export(
    db: Session,
    *,
    access: AuthorizationContext,
    relatorio: str,
    filtros: dict[str, object],
    total_linhas: int,
) -> None:
    """Registra evento ``EXPORTACAO_CSV`` na trilha de auditoria antes de devolver o arquivo."""
    try:
        repository.add_evento(
            db,
            entidade_tipo="EXPORTACAO",
            entidade_id=None,
            tipo_evento="EXPORTACAO_CSV",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=_now(),
            detalhes={
                "relatorio": relatorio,
                "filtros": filtros,
                "total_linhas": total_linhas,
            },
        )
        db.commit()
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def export_viagens_csv(
    db: Session,
    *,
    access: AuthorizationContext,
    de: date | None = None,
    ate: date | None = None,
    id_veiculo: int | None = None,
    id_rota: int | None = None,
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    status: OnibusViagemStatusFiltro = "TODAS",
) -> str:
    """Exporta histórico de viagens em CSV auditado (sem fotos de evidência)."""
    page = management_service.list_viagens(
        db,
        access=access,
        de=de,
        ate=ate,
        id_veiculo=id_veiculo,
        id_rota=id_rota,
        sem_rota=sem_rota,
        sentido=sentido,
        status=status,
        limit=5000,
        offset=0,
    )
    lines = [
        "\ufeff"
        + _csv_row(
            [
                "codigo_viagem",
                "onibus",
                "placa",
                "rota",
                "sentido",
                "distancia_km",
                "motorista",
                "abertura_por",
                "iniciada_em",
                "encerrada_em",
                "encerrada_por",
                "fechada_automaticamente",
                "duracao_min",
                "total_embarques",
                "embarques_faciais",
                "embarques_manuais",
                "pendencias_abertas",
                "motivo_encerramento",
            ]
        )
    ]
    for item in page.items:
        lines.append(
            _csv_row(
                [
                    str(item.codigo_viagem),
                    item.nome_veiculo,
                    item.placa_veiculo or "",
                    item.nome_rota or "",
                    item.sentido or "",
                    str(item.distancia_km) if item.distancia_km is not None else "",
                    item.nome_motorista,
                    item.abertura_por,
                    _format_brt_datetime(item.iniciada_em),
                    _format_brt_datetime(item.encerrada_em),
                    item.encerrada_por or "",
                    "SIM" if item.fechada_automaticamente else "NAO",
                    item.duracao_minutos if item.duracao_minutos is not None else "",
                    item.total_embarques,
                    item.embarques_faciais,
                    item.embarques_manuais,
                    item.pendentes_count,
                    item.motivo_encerramento or "",
                ]
            )
        )
    _audit_csv_export(
        db,
        access=access,
        relatorio="VIAGENS",
        filtros={
            "de": de.isoformat() if de else None,
            "ate": ate.isoformat() if ate else None,
            "id_veiculo": id_veiculo,
            "id_rota": id_rota,
            "sentido": sentido,
            "status": status,
        },
        total_linhas=len(page.items),
    )
    return "".join(lines)


def export_pessoas_uso_csv(
    db: Session,
    *,
    access: AuthorizationContext,
    de: date | None = None,
    ate: date | None = None,
    id_rota: int | None = None,
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    id_pessoa: int | None = None,
    busca: str | None = None,
) -> str:
    """Exporta uso por colaborador em CSV auditado."""
    page = list_pessoas_uso(
        db,
        access=access,
        de=de,
        ate=ate,
        id_rota=id_rota,
        sem_rota=sem_rota,
        sentido=sentido,
        id_pessoa=id_pessoa,
        busca=busca,
        ordenacao="viagens_desc",
        limit=5000,
        offset=0,
    )
    lines = [
        "\ufeff"
        + _csv_row(
            [
                "matricula",
                "nome_completo",
                "setor",
                "biometria",
                "ativo",
                "total_embarques",
                "embarques_faciais",
                "embarques_manuais",
                "ultima_viagem",
            ]
        )
    ]
    for item in page.items:
        lines.append(
            _csv_row(
                [
                    item.matricula,
                    item.nome_completo,
                    item.setor_trabalho or "",
                    item.biometria_situacao,
                    "SIM" if item.ativo else "NAO",
                    item.total_embarques,
                    item.embarques_faciais,
                    item.embarques_manuais,
                    _format_brt_datetime(item.ultima_viagem_em),
                ]
            )
        )
    _audit_csv_export(
        db,
        access=access,
        relatorio="USO_POR_COLABORADOR",
        filtros={
            "de": de.isoformat() if de else None,
            "ate": ate.isoformat() if ate else None,
            "id_rota": id_rota,
            "sem_rota": sem_rota,
            "sentido": sentido,
            "id_pessoa": id_pessoa,
            "busca": busca,
        },
        total_linhas=len(page.items),
    )
    return "".join(lines)


def export_indicadores_csv(
    db: Session,
    *,
    access: AuthorizationContext,
    de: date | None = None,
    ate: date | None = None,
    id_rota: int | None = None,
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    id_pessoa: int | None = None,
) -> str:
    """Exporta o painel de indicadores (resumo, por dia, por rota e por colaborador) em CSV."""
    data = get_indicadores(
        db,
        access=access,
        de=de,
        ate=ate,
        id_rota=id_rota,
        sem_rota=sem_rota,
        sentido=sentido,
        id_pessoa=id_pessoa,
    )
    lines = [
        "\ufeff"
        + _csv_row(
            [
                "secao",
                "chave",
                "detalhe",
                "viagens_feitas",
                "fechadas_auto",
                "colaboradores_distintos",
                "embarques",
                "embarques_faciais",
                "embarques_manuais",
                "km_total",
            ]
        )
    ]
    lines.append(
        _csv_row(
            [
                "RESUMO",
                f"{data.periodo_de.isoformat()} a {data.periodo_ate.isoformat()}",
                (
                    f"Cadastrados ativos: {data.cadastrados.total_ativos} "
                    f"({data.cadastrados.cobertura_percentual}% com biometria)"
                ),
                data.viagens.total_feitas,
                data.viagens.fechadas_automaticamente,
                data.embarques.colaboradores_distintos_periodo,
                data.embarques.total,
                data.embarques.faciais,
                data.embarques.manuais,
                str(data.km_total),
            ]
        )
    )
    for d in data.por_dia:
        lines.append(
            _csv_row(
                [
                    "POR_DIA",
                    d.data.strftime("%d/%m/%Y"),
                    "",
                    d.viagens_feitas,
                    d.fechadas_automaticamente,
                    d.colaboradores_distintos,
                    d.embarques,
                    d.embarques_faciais,
                    d.embarques_manuais,
                    str(d.km_total),
                ]
            )
        )
    for r in data.por_rota:
        lines.append(
            _csv_row(
                [
                    "POR_ROTA",
                    r.nome_rota,
                    f"{r.horario_previsto or ''} · ocupação média {r.ocupacao_media}",
                    r.viagens_feitas,
                    "",
                    r.colaboradores_distintos,
                    r.embarques,
                    "",
                    "",
                    str(r.km_total),
                ]
            )
        )
    for c in data.por_colaborador:
        lines.append(
            _csv_row(
                [
                    "POR_COLABORADOR",
                    c.matricula,
                    f"{c.nome_completo} ({c.setor_trabalho or 'Sem setor'})",
                    "",
                    "",
                    "",
                    c.total_embarques,
                    c.embarques_faciais,
                    c.embarques_manuais,
                    "",
                ]
            )
        )

    _audit_csv_export(
        db,
        access=access,
        relatorio="INDICADORES",
        filtros={
            "de": data.periodo_de.isoformat(),
            "ate": data.periodo_ate.isoformat(),
            "id_rota": id_rota,
            "sentido": sentido,
            "id_pessoa": id_pessoa,
        },
        total_linhas=len(lines) - 1,
    )
    return "".join(lines)
