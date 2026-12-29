"""Regras de gestão (Painel Agora), supervisão (pendências/registro manual) e evidências.

Garante sincronização preguiçosa do estado operacional antes de consultas e mutações
(encerramento automático de viagens acima de 90 min e vencimento de pendências após 24 h
do fechamento), além de hidratar consultas em lote para evitar gargalos N+1.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.exceptions import APIError, ConflictError, NotFoundError, ServiceUnavailableError
from app.modules.access_control.service import AuthorizationContext

from . import cobli_service, repository, service, terminal_service
from .crypto import CryptoError, decrypt_evidence_jpeg
from .models import OnibusEmbarque, OnibusTentativa, OnibusTerminal, OnibusViagem
from .schemas import (
    OnibusGestaoCloseTripRequest,
    OnibusGestaoOpenTripRequest,
    OnibusPainelABordoItem,
    OnibusPainelKpisDia,
    OnibusPainelResponse,
    OnibusPainelTerminalItem,
    OnibusPainelViagemItem,
    OnibusPendenciaDescartarRequest,
    OnibusPendenciaItem,
    OnibusPendenciaPage,
    OnibusPendenciaRegistrarRequest,
    OnibusPendenciaSugestao,
    OnibusRegistroManualAvulsoRequest,
    OnibusRegistroManualResponse,
    OnibusSentido,
    OnibusTentativaSituacao,
    OnibusViagemDetailResponse,
    OnibusViagemEmbarqueItem,
    OnibusViagemEventoItem,
    OnibusViagemPage,
    OnibusViagemStatusFiltro,
    OnibusViagemSummaryItem,
)

_BUSINESS_TZ = ZoneInfo("America/Sao_Paulo")
_TERMINAL_ONLINE_WINDOW = timedelta(minutes=5)
_MANUAL_WINDOW_AFTER_CLOSE = timedelta(hours=24)


def _now() -> datetime:
    """Retorna timestamp UTC atual sem tzinfo, padrão adotado nas colunas ``DATETIME``."""
    return datetime.now(UTC).replace(tzinfo=None)


def _database_unavailable(db: Session, _exc: SQLAlchemyError) -> ServiceUnavailableError:
    """Reverte a transação em erro de banco e converte em HTTP 503 padronizado."""
    try:
        db.rollback()
    except SQLAlchemyError:
        pass
    return ServiceUnavailableError(
        "Não foi possível acessar os dados do Controle do Ônibus no momento."
    )


def _business_day_utc_bounds(now_utc: datetime) -> tuple[datetime, datetime]:
    """Calcula início e fim do dia corrente em America/Sao_Paulo em UTC ingênuo."""
    now_local = now_utc.replace(tzinfo=UTC).astimezone(_BUSINESS_TZ)
    day_start_local = datetime(
        now_local.year, now_local.month, now_local.day, 0, 0, 0, tzinfo=_BUSINESS_TZ
    )
    day_end_local = day_start_local + timedelta(days=1)
    return (
        day_start_local.astimezone(UTC).replace(tzinfo=None),
        day_end_local.astimezone(UTC).replace(tzinfo=None),
    )


def business_period_utc_bounds(
    de: date | None,
    ate: date | None,
) -> tuple[datetime | None, datetime | None]:
    """Converte intervalo inclusivo de datas em America/Sao_Paulo para [start_utc, end_utc)."""
    if de is not None and ate is not None and de > ate:
        raise ConflictError("A data inicial não pode ser posterior à data final.")
    start_utc = (
        datetime(de.year, de.month, de.day, 0, 0, 0, tzinfo=_BUSINESS_TZ)
        .astimezone(UTC)
        .replace(tzinfo=None)
        if de is not None
        else None
    )
    end_utc = (
        (datetime(ate.year, ate.month, ate.day, 0, 0, 0, tzinfo=_BUSINESS_TZ) + timedelta(days=1))
        .astimezone(UTC)
        .replace(tzinfo=None)
        if ate is not None
        else None
    )
    return start_utc, end_utc


def sync_operational_state(db: Session, *, now: datetime) -> None:
    """Ponto de entrada público para sincronizar viagens expiradas e pendências vencidas."""
    _sync_operational_state(db, now=now)


def _is_terminal_online(terminal: OnibusTerminal | None, now: datetime) -> bool:
    """Considera o terminal online se ativo, pareado (não revogado) e com contato <= 5 min."""
    if not service.is_terminal_paired(terminal):
        return False
    assert terminal is not None
    if terminal.ultimo_contato_em is None:
        return False
    return (now - terminal.ultimo_contato_em) <= _TERMINAL_ONLINE_WINDOW


def _sync_operational_state(db: Session, *, now: datetime) -> None:
    """Mantém viagens > 90 min fechadas e pendências > 24 h vencidas antes de consultar/agir."""
    closed = terminal_service.auto_close_expired_trips(db, now=now)
    expired = repository.expire_old_pendencias(
        db,
        closed_before=now - _MANUAL_WINDOW_AFTER_CLOSE,
    )
    if closed > 0 or expired > 0:
        db.commit()


# ---------------------------------------------------------------------------
# Painel Agora (GET /onibus/painel)
# ---------------------------------------------------------------------------


def get_painel(
    db: Session,
    *,
    access: AuthorizationContext,
) -> OnibusPainelResponse:
    """Visão em tempo real do RH: viagens abertas, quem está a bordo, terminais e KPIs do dia."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        _sync_operational_state(db, now=now)
        timeout_min = get_settings().onibus_fechamento_automatico_min

        open_viagens = repository.list_all_open_viagens(db)
        viagem_ids = [v.id_viagem for v in open_viagens]
        veiculo_ids = [v.id_veiculo for v in open_viagens]
        rota_ids = [v.id_rota for v in open_viagens if v.id_rota is not None]
        driver_ids = [v.id_pessoa_motorista for v in open_viagens]

        terminal_rows = repository.list_terminais(db, ativo=True)
        for term, _ in terminal_rows:
            if term.id_veiculo is not None:
                veiculo_ids.append(term.id_veiculo)

        veiculos_by_id = repository.list_veiculos_by_ids(db, veiculo_ids)
        rotas_by_id = repository.list_rotas_by_ids(db, rota_ids)
        drivers_by_id = repository.list_pessoas_by_ids(db, driver_ids)
        terminais_by_id = {term.id_terminal: term for term, _ in terminal_rows}
        terminal_by_veiculo = {
            term.id_veiculo: term
            for term, _ in terminal_rows
            if term.id_veiculo is not None
        }
        a_bordo_by_viagem = repository.list_a_bordo_by_viagem_ids(db, viagem_ids)
        pending_by_viagem = repository.count_pending_by_viagem_ids(db, viagem_ids)
        open_trip_by_veiculo = {v.id_veiculo: v for v in open_viagens}

        viagem_items: list[OnibusPainelViagemItem] = []
        total_a_bordo = 0
        for viagem in open_viagens:
            veiculo = veiculos_by_id.get(viagem.id_veiculo)
            rota = rotas_by_id.get(viagem.id_rota) if viagem.id_rota is not None else None
            driver = drivers_by_id.get(viagem.id_pessoa_motorista)
            terminal = (
                terminais_by_id.get(viagem.id_terminal)
                if viagem.id_terminal is not None
                else terminal_by_veiculo.get(viagem.id_veiculo)
            )
            boardings = a_bordo_by_viagem.get(viagem.id_viagem, [])
            total_a_bordo += len(boardings)

            viagem_items.append(
                OnibusPainelViagemItem(
                    id_viagem=viagem.id_viagem,
                    codigo_viagem=UUID(viagem.codigo_viagem),
                    id_veiculo=viagem.id_veiculo,
                    nome_veiculo=veiculo.nome if veiculo else f"Ônibus {viagem.id_veiculo}",
                    placa_veiculo=veiculo.placa if veiculo else None,
                    id_rota=viagem.id_rota,
                    nome_rota=rota.nome if rota else None,
                    sentido=viagem.sentido,  # type: ignore[arg-type]
                    distancia_km=viagem.distancia_km,
                    id_pessoa_motorista=viagem.id_pessoa_motorista,
                    nome_motorista=driver.nome_completo if driver else "Motorista",
                    abertura_por=viagem.abertura_por,
                    iniciada_em=viagem.iniciada_em,
                    fecha_automatico_em=viagem.iniciada_em + timedelta(minutes=timeout_min),
                    a_bordo_count=len(boardings),
                    pendentes_viagem_count=pending_by_viagem.get(viagem.id_viagem, 0),
                    terminal_apelido=terminal.apelido if terminal else None,
                    terminal_ultimo_contato_em=(
                        terminal.ultimo_contato_em if terminal else None
                    ),
                    terminal_online=_is_terminal_online(terminal, now),
                    a_bordo=[
                        OnibusPainelABordoItem(
                            codigo_embarque=UUID(emb.codigo_embarque),
                            id_pessoa=pessoa.id_pessoa,
                            nome_completo=pessoa.nome_completo,
                            matricula=pessoa.matricula,
                            setor_trabalho=pessoa.setor_trabalho,
                            embarque_em=emb.embarque_em,
                            origem=emb.origem,
                            motivo_manual=emb.motivo_manual,
                            registrado_offline=emb.registrado_offline,
                            sem_localizacao=emb.sem_localizacao,
                        )
                        for emb, pessoa in boardings
                    ],
                )
            )

        terminal_items = [
            OnibusPainelTerminalItem(
                id_terminal=term.id_terminal,
                codigo_terminal=UUID(term.codigo_terminal),
                apelido=term.apelido,
                id_veiculo=term.id_veiculo,
                nome_veiculo=nome_veiculo,
                pareado=service.is_terminal_paired(term),
                online=_is_terminal_online(term, now),
                ultimo_contato_em=term.ultimo_contato_em,
                versao_modelo_facial=term.versao_modelo_facial,
                viagem_aberta_codigo=(
                    UUID(open_trip_by_veiculo[term.id_veiculo].codigo_viagem)
                    if term.id_veiculo in open_trip_by_veiculo
                    else None
                ),
            )
            for term, nome_veiculo in terminal_rows
        ]

        day_start_utc, day_end_utc = _business_day_utc_bounds(now)
        closed_today, emb_today, facial_today, manual_today = repository.count_painel_kpis_dia(
            db,
            day_start_utc=day_start_utc,
            day_end_utc=day_end_utc,
        )
        total_pending = repository.count_all_pending_tentativas(db)

        return OnibusPainelResponse(
            atualizado_em=now,
            pendentes_reconhecimento_count=total_pending,
            kpis_dia=OnibusPainelKpisDia(
                viagens_abertas=len(viagem_items),
                viagens_concluidas_hoje=closed_today,
                colaboradores_a_bordo=total_a_bordo,
                embarques_hoje=emb_today,
                embarques_faciais_hoje=facial_today,
                embarques_manuais_hoje=manual_today,
                pendencias_abertas=total_pending,
            ),
            viagens_abertas=viagem_items,
            terminais=terminal_items,
        )
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Supervisão: Pendências e Registro Manual
# ---------------------------------------------------------------------------


def _hydrate_tentativas(
    db: Session,
    *,
    attempts: list[OnibusTentativa],
    now: datetime,
) -> list[OnibusPendenciaItem]:
    """Hidrata tentativas/pendências em lote (veículos, rotas, candidatas e evidências válidas)."""
    if not attempts:
        return []

    viagem_ids = [a.id_viagem for a in attempts if a.id_viagem is not None]
    viagens_by_id = repository.list_viagens_by_ids(db, viagem_ids)

    veiculo_ids = [a.id_veiculo for a in attempts if a.id_veiculo is not None]
    veiculo_ids.extend(v.id_veiculo for v in viagens_by_id.values())
    rota_ids = [v.id_rota for v in viagens_by_id.values() if v.id_rota is not None]
    terminal_ids = [a.id_terminal for a in attempts if a.id_terminal is not None]
    evidencia_ids = [a.id_evidencia for a in attempts if a.id_evidencia is not None]
    user_ids = [a.id_usuario_resolucao for a in attempts if a.id_usuario_resolucao is not None]

    person_ids: list[int] = [v.id_pessoa_motorista for v in viagens_by_id.values()]
    for attempt in attempts:
        if attempt.id_pessoa_candidata_1 is not None:
            person_ids.append(attempt.id_pessoa_candidata_1)
        if attempt.id_pessoa_candidata_2 is not None:
            person_ids.append(attempt.id_pessoa_candidata_2)

    veiculos_by_id = repository.list_veiculos_by_ids(db, veiculo_ids)
    rotas_by_id = repository.list_rotas_by_ids(db, rota_ids)
    pessoas_by_id = repository.list_pessoas_by_ids(db, person_ids)
    terminais_by_id = repository.list_terminais_by_ids(db, terminal_ids)
    usuarios_by_id = repository.list_usuarios_by_ids(db, user_ids)
    valid_evidencia_ids = repository.list_valid_evidencia_ids(db, evidencia_ids, now=now)

    habitual_by_rota = (
        repository.list_habitual_passengers_by_rota_ids(db, rota_ids)
        if rota_ids
        else {}
    )
    boarded_by_viagem = (
        repository.list_boarded_person_ids_by_viagem(db, viagem_ids)
        if viagem_ids
        else {}
    )

    items: list[OnibusPendenciaItem] = []
    for attempt in attempts:
        viagem = viagens_by_id.get(attempt.id_viagem) if attempt.id_viagem else None
        veiculo_id = attempt.id_veiculo or (viagem.id_veiculo if viagem else None)
        veiculo = veiculos_by_id.get(veiculo_id) if veiculo_id else None
        rota = rotas_by_id.get(viagem.id_rota) if viagem and viagem.id_rota else None
        motorista = pessoas_by_id.get(viagem.id_pessoa_motorista) if viagem else None
        terminal = terminais_by_id.get(attempt.id_terminal) if attempt.id_terminal else None
        resolver = (
            usuarios_by_id.get(attempt.id_usuario_resolucao)
            if attempt.id_usuario_resolucao
            else None
        )

        deadline = (
            viagem.encerrada_em + _MANUAL_WINDOW_AFTER_CLOSE
            if viagem is not None and viagem.encerrada_em is not None
            else None
        )
        expired_24h = deadline is not None and now > deadline
        already_boarded = (
            boarded_by_viagem.get(viagem.id_viagem, set()) if viagem is not None else set()
        )
        sugestoes: list[OnibusPendenciaSugestao] = []
        seen_person_ids: set[int] = set()
        for cand_id, dist, origin in (
            (attempt.id_pessoa_candidata_1, attempt.distancia_melhor, "CANDIDATO_1"),
            (attempt.id_pessoa_candidata_2, attempt.distancia_segunda, "CANDIDATO_2"),
        ):
            if cand_id is None or cand_id in seen_person_ids:
                continue
            cand = pessoas_by_id.get(cand_id)
            if cand is None or not cand.ativo or not cand.eh_passageiro:
                continue
            seen_person_ids.add(cand.id_pessoa)
            sugestoes.append(
                OnibusPendenciaSugestao(
                    id_pessoa=cand.id_pessoa,
                    nome_completo=cand.nome_completo,
                    matricula=cand.matricula,
                    setor_trabalho=cand.setor_trabalho,
                    distancia=dist,
                    origem_sugestao=origin,  # type: ignore[arg-type]
                    ja_embarcou_na_viagem=cand.id_pessoa in already_boarded,
                )
            )

        if attempt.situacao == "PENDENTE" and viagem is not None and viagem.id_rota is not None:
            added_habitual = 0
            for person in habitual_by_rota.get(viagem.id_rota, []):
                if person.id_pessoa in seen_person_ids or person.id_pessoa in already_boarded:
                    continue
                seen_person_ids.add(person.id_pessoa)
                sugestoes.append(
                    OnibusPendenciaSugestao(
                        id_pessoa=person.id_pessoa,
                        nome_completo=person.nome_completo,
                        matricula=person.matricula,
                        setor_trabalho=person.setor_trabalho,
                        distancia=None,
                        origem_sugestao="ROTA_HABITUAL",
                        ja_embarcou_na_viagem=False,
                    )
                )
                added_habitual += 1
                if added_habitual >= 5:
                    break

        items.append(
            OnibusPendenciaItem(
                id_tentativa=attempt.id_tentativa,
                ocorrida_em=attempt.ocorrida_em,
                motivo=attempt.motivo,
                situacao=attempt.situacao,  # type: ignore[arg-type]
                id_viagem=attempt.id_viagem,
                codigo_viagem=UUID(viagem.codigo_viagem) if viagem else None,
                viagem_iniciada_em=viagem.iniciada_em if viagem else None,
                viagem_encerrada_em=viagem.encerrada_em if viagem else None,
                id_veiculo=veiculo_id,
                nome_veiculo=veiculo.nome if veiculo else None,
                nome_rota=rota.nome if rota else None,
                sentido=viagem.sentido if viagem else None,  # type: ignore[arg-type]
                nome_motorista=motorista.nome_completo if motorista else None,
                terminal_apelido=terminal.apelido if terminal else None,
                id_evidencia=attempt.id_evidencia,
                evidencia_disponivel=(
                    attempt.id_evidencia is not None
                    and attempt.id_evidencia in valid_evidencia_ids
                ),
                distancia_melhor=attempt.distancia_melhor,
                distancia_segunda=attempt.distancia_segunda,
                duracao_ms=attempt.duracao_ms,
                latitude=attempt.latitude,
                longitude=attempt.longitude,
                precisao_m=attempt.precisao_m,
                resolvida_em=attempt.resolvida_em,
                resolvida_por_nome=resolver.nome_completo if resolver else None,
                motivo_descarte=attempt.motivo_descarte,
                prazo_expira_em=deadline,
                fora_do_prazo_24h=expired_24h,
                sugestoes=sugestoes,
            )
        )
    return items


def list_pendencias(
    db: Session,
    *,
    access: AuthorizationContext,
    situacao: OnibusTentativaSituacao | None = "PENDENTE",
    id_viagem: int | None = None,
    limit: int = 50,
    offset: int = 0,
) -> OnibusPendenciaPage:
    """Lista pendências de reconhecimento com sugestões e situação da foto de evidência."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        _sync_operational_state(db, now=now)

        attempts, total = repository.list_pendencias(
            db,
            situacao=situacao,
            id_viagem=id_viagem,
            limit=limit,
            offset=offset,
        )
        items = _hydrate_tentativas(db, attempts=attempts, now=now)
        return OnibusPendenciaPage(items=items, total=total, limit=limit, offset=offset)
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def list_tentativas(
    db: Session,
    *,
    access: AuthorizationContext,
    de: date | None = None,
    ate: date | None = None,
    motivo: str | None = None,
    situacao: OnibusTentativaSituacao | None = None,
    id_veiculo: int | None = None,
    limit: int = 50,
    offset: int = 0,
) -> OnibusPendenciaPage:
    """Lista recusas/tentativas com filtros para a aba Reconhecimento (ONIBUS:VER)."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        _sync_operational_state(db, now=now)
        start_utc, end_utc = business_period_utc_bounds(de, ate)
        attempts, total = repository.list_tentativas_filtered(
            db,
            start_utc=start_utc,
            end_utc=end_utc,
            motivo=motivo,
            situacao=situacao,
            id_veiculo=id_veiculo,
            limit=limit,
            offset=offset,
        )
        items = _hydrate_tentativas(db, attempts=attempts, now=now)
        return OnibusPendenciaPage(items=items, total=total, limit=limit, offset=offset)
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def resolve_pendencia_registrar(
    db: Session,
    *,
    id_tentativa: int,
    payload: OnibusPendenciaRegistrarRequest,
    access: AuthorizationContext,
) -> OnibusRegistroManualResponse:
    """Converte uma pendência de reconhecimento em embarque MANUAL_SUPERVISAO (Regra 4.5 / 5.11)."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        _sync_operational_state(db, now=now)

        attempt = repository.get_tentativa(db, id_tentativa, for_update=True)
        if attempt is None:
            raise NotFoundError("Pendência de reconhecimento não encontrada.")
        if attempt.situacao == "VENCIDA":
            raise ConflictError(
                "O prazo de 24 horas após o encerramento da viagem para resolver "
                "esta pendência já expirou."
            )
        if attempt.situacao != "PENDENTE":
            raise ConflictError("Esta pendência já foi resolvida anteriormente.")
        if attempt.id_viagem is None:
            raise ConflictError(
                "Esta tentativa ocorreu sem viagem aberta. Faça um registro manual "
                "avulso na viagem."
            )

        viagem = repository.get_viagem(db, attempt.id_viagem)
        if viagem is None:
            raise NotFoundError("Viagem vinculada à pendência não encontrada.")
        if (
            viagem.encerrada_em is not None
            and now > viagem.encerrada_em + _MANUAL_WINDOW_AFTER_CLOSE
        ):
            raise ConflictError(
                "O prazo de 24 horas após o encerramento da viagem para resolver "
                "esta pendência já expirou."
            )

        pessoa = repository.get_pessoa(db, payload.id_pessoa)
        if pessoa is None:
            raise NotFoundError("Colaborador não encontrado.")
        if not pessoa.ativo:
            raise ConflictError("Colaborador inativo não pode ser registrado.")
        if not pessoa.eh_passageiro:
            raise ConflictError("A pessoa selecionada não possui papel de passageiro no ônibus.")

        already = repository.get_embarque_by_viagem_pessoa(
            db,
            id_viagem=viagem.id_viagem,
            id_pessoa=pessoa.id_pessoa,
        )
        if already is not None:
            raise ConflictError("Esta pessoa já está registrada nesta viagem.")

        closed_prev = False
        saida_em: datetime | None = None
        modo_saida: str | None = None
        if viagem.encerrada_em is None:
            closed_prev = terminal_service.close_previous_open_boarding_if_any(
                db,
                id_pessoa=pessoa.id_pessoa,
                current_viagem_id=viagem.id_viagem,
                now=now,
                id_usuario_ator=access.id_usuario,
            )
        else:
            saida_em = max(viagem.encerrada_em, attempt.ocorrida_em)
            modo_saida = "FIM_VIAGEM"

        embarque = repository.add_embarque(
            db,
            OnibusEmbarque(
                codigo_embarque=str(uuid4()),
                chave_idempotencia=str(uuid4()),
                id_viagem=viagem.id_viagem,
                id_pessoa=pessoa.id_pessoa,
                origem="MANUAL_SUPERVISAO",
                embarque_em=attempt.ocorrida_em,
                registrado_offline=False,
                recebido_em=now,
                id_terminal=attempt.id_terminal,
                id_evidencia=attempt.id_evidencia,
                id_usuario_registro=access.id_usuario,
                id_tentativa_origem=attempt.id_tentativa,
                motivo_manual=payload.motivo_manual,
                motivo_manual_texto=payload.motivo_manual_texto,
                latitude=attempt.latitude,
                longitude=attempt.longitude,
                precisao_m=attempt.precisao_m,
                sem_localizacao=(attempt.latitude is None or attempt.longitude is None),
                saida_em=saida_em,
                modo_saida=modo_saida,
            ),
        )
        attempt.situacao = "REGISTRADA"
        attempt.resolvida_em = now
        attempt.id_usuario_resolucao = access.id_usuario

        repository.add_evento(
            db,
            entidade_tipo="EMBARQUE",
            entidade_id=embarque.id_embarque,
            tipo_evento="EMBARQUE_MANUAL_PENDENCIA",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "id_tentativa": attempt.id_tentativa,
                "codigo_viagem": viagem.codigo_viagem,
                "id_pessoa": pessoa.id_pessoa,
                "matricula": pessoa.matricula,
                "motivo_manual": payload.motivo_manual,
                "fechou_embarque_anterior": closed_prev,
            },
        )
        db.commit()

        return OnibusRegistroManualResponse(
            codigo_embarque=UUID(embarque.codigo_embarque),
            codigo_viagem=UUID(viagem.codigo_viagem),
            id_pessoa=pessoa.id_pessoa,
            nome_completo=pessoa.nome_completo,
            matricula=pessoa.matricula,
            origem=embarque.origem,
            motivo_manual=payload.motivo_manual,
            embarque_em=embarque.embarque_em,
            fechou_embarque_anterior=closed_prev,
            id_tentativa_origem=attempt.id_tentativa,
        )
    except APIError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError(
            "Esta pendência já foi resolvida ou a pessoa já possui registro nesta viagem."
        ) from exc
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def discard_pendencia(
    db: Session,
    *,
    id_tentativa: int,
    payload: OnibusPendenciaDescartarRequest,
    access: AuthorizationContext,
) -> None:
    """Descarta uma pendência de reconhecimento com justificativa auditada."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        _sync_operational_state(db, now=now)

        attempt = repository.get_tentativa(db, id_tentativa, for_update=True)
        if attempt is None:
            raise NotFoundError("Pendência de reconhecimento não encontrada.")
        if attempt.situacao == "VENCIDA":
            raise ConflictError("Esta pendência já está marcada como vencida (prazo de 24h).")
        if attempt.situacao != "PENDENTE":
            raise ConflictError("Esta pendência já foi resolvida anteriormente.")
        if attempt.id_viagem is not None:
            viagem = repository.get_viagem(db, attempt.id_viagem)
            if (
                viagem is not None
                and viagem.encerrada_em is not None
                and now > viagem.encerrada_em + _MANUAL_WINDOW_AFTER_CLOSE
            ):
                raise ConflictError(
                    "O prazo de 24 horas após o encerramento da viagem já expirou."
                )

        attempt.situacao = "DESCARTADA"
        attempt.resolvida_em = now
        attempt.id_usuario_resolucao = access.id_usuario
        attempt.motivo_descarte = payload.motivo

        repository.add_evento(
            db,
            entidade_tipo="TENTATIVA",
            entidade_id=attempt.id_tentativa,
            tipo_evento="TENTATIVA_DESCARTADA",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "id_tentativa": attempt.id_tentativa,
                "id_viagem": attempt.id_viagem,
                "motivo_descarte": payload.motivo,
            },
        )
        db.commit()
    except APIError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Conflito ao atualizar esta pendência.") from exc
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def create_manual_boarding(
    db: Session,
    *,
    codigo_viagem: UUID,
    payload: OnibusRegistroManualAvulsoRequest,
    idempotency_key: UUID | None,
    access: AuthorizationContext,
) -> OnibusRegistroManualResponse:
    """Registra embarque manual avulso dentro da janela da viagem (até 24h após encerrar)."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        _sync_operational_state(db, now=now)

        effective_key = idempotency_key or payload.chave_idempotencia
        if effective_key is None:
            raise ConflictError("Informe o cabeçalho Idempotency-Key.")

        viagem = repository.get_viagem_by_codigo(db, str(codigo_viagem))
        if viagem is None:
            raise NotFoundError("Viagem não encontrada.")

        existing = repository.get_embarque_by_idempotency(db, str(effective_key))
        if existing is not None:
            if (
                existing.id_viagem != viagem.id_viagem
                or existing.id_pessoa != payload.id_pessoa
                or existing.id_usuario_registro != access.id_usuario
            ):
                raise ConflictError("A chave de idempotência já foi utilizada em outro registro.")
            pessoa_existing = repository.get_pessoa(db, existing.id_pessoa)
            return OnibusRegistroManualResponse(
                codigo_embarque=UUID(existing.codigo_embarque),
                codigo_viagem=UUID(viagem.codigo_viagem),
                id_pessoa=existing.id_pessoa,
                nome_completo=pessoa_existing.nome_completo if pessoa_existing else "Colaborador",
                matricula=pessoa_existing.matricula if pessoa_existing else "",
                origem=existing.origem,
                motivo_manual=existing.motivo_manual or payload.motivo_manual,
                embarque_em=existing.embarque_em,
                fechou_embarque_anterior=False,
                id_tentativa_origem=existing.id_tentativa_origem,
            )

        if (
            viagem.encerrada_em is not None
            and now > viagem.encerrada_em + _MANUAL_WINDOW_AFTER_CLOSE
        ):
            raise ConflictError(
                "O prazo de 24 horas após o encerramento da viagem para registro manual já expirou."
            )

        embarque_em = terminal_service.to_naive_utc(payload.embarque_em)
        if embarque_em < viagem.iniciada_em:
            raise ConflictError("O horário do embarque não pode ser anterior ao início da viagem.")
        upper_bound = (
            viagem.encerrada_em if viagem.encerrada_em is not None else now + timedelta(minutes=2)
        )
        if embarque_em > upper_bound:
            raise ConflictError(
                "O horário do embarque deve estar dentro da janela da viagem."
            )

        pessoa = repository.get_pessoa(db, payload.id_pessoa)
        if pessoa is None:
            raise NotFoundError("Colaborador não encontrado.")
        if not pessoa.ativo:
            raise ConflictError("Colaborador inativo não pode ser registrado.")
        if not pessoa.eh_passageiro:
            raise ConflictError("A pessoa selecionada não possui papel de passageiro no ônibus.")

        already = repository.get_embarque_by_viagem_pessoa(
            db,
            id_viagem=viagem.id_viagem,
            id_pessoa=pessoa.id_pessoa,
        )
        if already is not None:
            raise ConflictError("Esta pessoa já está registrada nesta viagem.")

        closed_prev = False
        saida_em: datetime | None = None
        modo_saida: str | None = None
        if viagem.encerrada_em is None:
            closed_prev = terminal_service.close_previous_open_boarding_if_any(
                db,
                id_pessoa=pessoa.id_pessoa,
                current_viagem_id=viagem.id_viagem,
                now=now,
                id_usuario_ator=access.id_usuario,
            )
        else:
            saida_em = viagem.encerrada_em
            modo_saida = "FIM_VIAGEM"

        embarque = repository.add_embarque(
            db,
            OnibusEmbarque(
                codigo_embarque=str(uuid4()),
                chave_idempotencia=str(effective_key),
                id_viagem=viagem.id_viagem,
                id_pessoa=pessoa.id_pessoa,
                origem="MANUAL_SUPERVISAO",
                embarque_em=embarque_em,
                registrado_offline=False,
                recebido_em=now,
                id_usuario_registro=access.id_usuario,
                motivo_manual=payload.motivo_manual,
                motivo_manual_texto=payload.motivo_manual_texto,
                sem_localizacao=True,
                saida_em=saida_em,
                modo_saida=modo_saida,
            ),
        )
        repository.add_evento(
            db,
            entidade_tipo="EMBARQUE",
            entidade_id=embarque.id_embarque,
            tipo_evento="EMBARQUE_MANUAL_AVULSO",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "codigo_viagem": viagem.codigo_viagem,
                "id_pessoa": pessoa.id_pessoa,
                "matricula": pessoa.matricula,
                "motivo_manual": payload.motivo_manual,
                "embarque_em": embarque_em.isoformat(),
                "fechou_embarque_anterior": closed_prev,
            },
        )
        db.commit()

        return OnibusRegistroManualResponse(
            codigo_embarque=UUID(embarque.codigo_embarque),
            codigo_viagem=UUID(viagem.codigo_viagem),
            id_pessoa=pessoa.id_pessoa,
            nome_completo=pessoa.nome_completo,
            matricula=pessoa.matricula,
            origem=embarque.origem,
            motivo_manual=payload.motivo_manual,
            embarque_em=embarque.embarque_em,
            fechou_embarque_anterior=closed_prev,
            id_tentativa_origem=None,
        )
    except APIError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Esta pessoa já está registrada nesta viagem.") from exc
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Foto de Evidência (AES-GCM -> JPEG com registro de auditoria)
# ---------------------------------------------------------------------------


def get_evidencia_image(
    db: Session,
    *,
    id_evidencia: int,
    access: AuthorizationContext,
) -> bytes:
    """Descriptografa JPEG de evidência ainda válido (15 dias) e grava EVIDENCIA_VISUALIZADA."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        evidencia = repository.get_evidencia(db, id_evidencia)
        if evidencia is None or evidencia.expira_em <= now:
            raise NotFoundError(
                "Foto de evidência não encontrada ou expirada (prazo de 15 dias)."
            )

        settings = get_settings()
        try:
            jpeg_bytes = decrypt_evidence_jpeg(
                evidencia.imagem,
                settings.onibus_biometria_key_bytes,
            )
        except CryptoError as exc:
            raise NotFoundError("Não foi possível validar a integridade desta evidência.") from exc

        repository.add_evento(
            db,
            entidade_tipo="EVIDENCIA",
            entidade_id=evidencia.id_evidencia,
            tipo_evento="EVIDENCIA_VISUALIZADA",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={"id_evidencia": evidencia.id_evidencia},
        )
        db.commit()
        return jpeg_bytes
    except APIError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Histórico de Viagens, Detalhe e Ações Corretivas (Gestão)
# ---------------------------------------------------------------------------


def _hydrate_viagem_summaries(
    db: Session,
    viagens: list[OnibusViagem],
) -> list[OnibusViagemSummaryItem]:
    """Monta resumos paginados de viagens evitando consultas N+1 por viagem."""
    if not viagens:
        return []
    viagem_ids = [v.id_viagem for v in viagens]
    veiculos_by_id = repository.list_veiculos_by_ids(db, [v.id_veiculo for v in viagens])
    rotas_by_id = repository.list_rotas_by_ids(
        db, [v.id_rota for v in viagens if v.id_rota is not None]
    )
    drivers_by_id = repository.list_pessoas_by_ids(db, [v.id_pessoa_motorista for v in viagens])
    emb_summary = repository.summarize_embarques_by_viagem_ids(db, viagem_ids)
    pending_by_viagem = repository.count_pending_by_viagem_ids(db, viagem_ids)

    items: list[OnibusViagemSummaryItem] = []
    for viagem in viagens:
        veiculo = veiculos_by_id.get(viagem.id_veiculo)
        rota = rotas_by_id.get(viagem.id_rota) if viagem.id_rota is not None else None
        driver = drivers_by_id.get(viagem.id_pessoa_motorista)
        counts = emb_summary.get(
            viagem.id_viagem,
            {"total": 0, "faciais": 0, "manuais": 0, "a_bordo": 0},
        )
        duracao_min: int | None = None
        if viagem.encerrada_em is not None:
            elapsed_min = int((viagem.encerrada_em - viagem.iniciada_em).total_seconds() // 60)
            duracao_min = max(1, elapsed_min)

        items.append(
            OnibusViagemSummaryItem(
                id_viagem=viagem.id_viagem,
                codigo_viagem=UUID(viagem.codigo_viagem),
                id_veiculo=viagem.id_veiculo,
                nome_veiculo=veiculo.nome if veiculo else f"Ônibus {viagem.id_veiculo}",
                placa_veiculo=veiculo.placa if veiculo else None,
                id_rota=viagem.id_rota,
                nome_rota=rota.nome if rota else None,
                horario_previsto_rota=rota.horario_previsto if rota else None,
                sentido=viagem.sentido,  # type: ignore[arg-type]
                distancia_km=viagem.distancia_km,
                id_pessoa_motorista=viagem.id_pessoa_motorista,
                nome_motorista=driver.nome_completo if driver else "Motorista",
                abertura_por=viagem.abertura_por,
                aberta_offline=viagem.aberta_offline,
                iniciada_em=viagem.iniciada_em,
                encerrada_em=viagem.encerrada_em,
                encerrada_por=viagem.encerrada_por,
                encerramento_por=viagem.encerramento_por,
                motivo_encerramento=viagem.motivo_encerramento,
                fechada_automaticamente=viagem.encerrada_por == "SISTEMA",
                duracao_minutos=duracao_min,
                total_embarques=counts["total"],
                embarques_faciais=counts["faciais"],
                embarques_manuais=counts["manuais"],
                a_bordo_count=counts["a_bordo"],
                pendentes_count=pending_by_viagem.get(viagem.id_viagem, 0),
            )
        )
    return items


def list_viagens(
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
    limit: int = 50,
    offset: int = 0,
) -> OnibusViagemPage:
    """Histórico paginado de viagens com agregação em lote (sem N+1)."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        _sync_operational_state(db, now=now)
        start_utc, end_utc = business_period_utc_bounds(de, ate)
        rows, total = repository.list_viagens_filtered(
            db,
            start_utc=start_utc,
            end_utc=end_utc,
            id_veiculo=id_veiculo,
            id_rota=id_rota,
            sem_rota=sem_rota,
            sentido=sentido,
            status=status,
            limit=limit,
            offset=offset,
        )
        items = _hydrate_viagem_summaries(db, rows)
        return OnibusViagemPage(items=items, total=total, limit=limit, offset=offset)
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def get_viagem_detail(
    db: Session,
    *,
    codigo_viagem: UUID,
    access: AuthorizationContext,
) -> OnibusViagemDetailResponse:
    """Detalhe completo de uma viagem: passageiros, recusas, GPS e eventos auditados."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        _sync_operational_state(db, now=now)
        viagem = repository.get_viagem_by_codigo(db, str(codigo_viagem))
        if viagem is None:
            raise NotFoundError("Viagem não encontrada.")

        summary = _hydrate_viagem_summaries(db, [viagem])[0]
        emb_rows = repository.list_embarques_for_viagem(db, viagem.id_viagem)
        tentativas_rows, _ = repository.list_pendencias(
            db,
            situacao=None,
            id_viagem=viagem.id_viagem,
            limit=200,
            offset=0,
        )
        tentativas_items = _hydrate_tentativas(db, attempts=tentativas_rows, now=now)
        eventos = repository.list_eventos_for_viagem(
            db,
            id_viagem=viagem.id_viagem,
            embarque_ids=[emb.id_embarque for emb, _ in emb_rows],
            tentativa_ids=[t.id_tentativa for t in tentativas_rows],
        )

        evidencia_ids = [emb.id_evidencia for emb, _ in emb_rows if emb.id_evidencia is not None]
        valid_evidencias = repository.list_valid_evidencia_ids(db, evidencia_ids, now=now)
        user_ids = [
            uid
            for uid in [
                viagem.id_usuario_encerramento,
                *(emb.id_usuario_registro for emb, _ in emb_rows),
                *(evt.id_usuario_ator for evt in eventos),
            ]
            if uid is not None
        ]
        usuarios_by_id = repository.list_usuarios_by_ids(db, user_ids)
        terminal_ids = [evt.id_terminal_ator for evt in eventos if evt.id_terminal_ator is not None]
        terminais_by_id = repository.list_terminais_by_ids(db, terminal_ids)

        prazo_manual = (
            viagem.encerrada_em + _MANUAL_WINDOW_AFTER_CLOSE
            if viagem.encerrada_em is not None
            else None
        )
        pode_manual = prazo_manual is None or now <= prazo_manual

        embarques_items = [
            OnibusViagemEmbarqueItem(
                id_embarque=emb.id_embarque,
                codigo_embarque=UUID(emb.codigo_embarque),
                id_pessoa=pessoa.id_pessoa,
                nome_completo=pessoa.nome_completo,
                matricula=pessoa.matricula,
                setor_trabalho=pessoa.setor_trabalho,
                origem=emb.origem,
                embarque_em=emb.embarque_em,
                saida_em=emb.saida_em,
                modo_saida=emb.modo_saida,
                registrado_offline=emb.registrado_offline,
                distancia_facial=emb.distancia_facial,
                duracao_ms=emb.duracao_ms,
                id_evidencia=emb.id_evidencia,
                evidencia_disponivel=(
                    emb.id_evidencia is not None and emb.id_evidencia in valid_evidencias
                ),
                usuario_registro_nome=(
                    usuarios_by_id[emb.id_usuario_registro].nome_completo
                    if emb.id_usuario_registro in usuarios_by_id
                    else None
                ),
                motivo_manual=emb.motivo_manual,
                motivo_manual_texto=emb.motivo_manual_texto,
                latitude=emb.latitude,
                longitude=emb.longitude,
                precisao_m=emb.precisao_m,
                sem_localizacao=emb.sem_localizacao,
            )
            for emb, pessoa in emb_rows
        ]

        eventos_items: list[OnibusViagemEventoItem] = []
        for evt in eventos:
            ator_nome: str | None = None
            if evt.id_usuario_ator is not None and evt.id_usuario_ator in usuarios_by_id:
                ator_nome = usuarios_by_id[evt.id_usuario_ator].nome_completo
            elif evt.id_terminal_ator is not None and evt.id_terminal_ator in terminais_by_id:
                ator_nome = f"Terminal · {terminais_by_id[evt.id_terminal_ator].apelido}"
            else:
                ator_nome = "Sistema"
            eventos_items.append(
                OnibusViagemEventoItem(
                    id_evento=evt.id_evento,
                    entidade_tipo=evt.entidade_tipo,
                    tipo_evento=evt.tipo_evento,
                    ator_nome=ator_nome,
                    ocorrido_em=evt.ocorrido_em,
                    detalhes=evt.detalhes,
                )
            )

        return OnibusViagemDetailResponse(
            viagem=summary,
            inicio_lat=viagem.inicio_lat,
            inicio_lng=viagem.inicio_lng,
            inicio_precisao_m=viagem.inicio_precisao_m,
            fim_lat=viagem.fim_lat,
            fim_lng=viagem.fim_lng,
            encerrada_por_usuario_nome=(
                usuarios_by_id[viagem.id_usuario_encerramento].nome_completo
                if viagem.id_usuario_encerramento in usuarios_by_id
                else None
            ),
            pode_registrar_manual=pode_manual,
            prazo_manual_ate=prazo_manual,
            embarques=embarques_items,
            tentativas=tentativas_items,
            eventos=eventos_items,
        )
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def open_trip_gestao(
    db: Session,
    *,
    payload: OnibusGestaoOpenTripRequest,
    idempotency_key: UUID | None,
    access: AuthorizationContext,
) -> OnibusViagemSummaryItem:
    """Abre viagem sem terminal pela gestão (ONIBUS:ADMINISTRAR) com motivo auditado."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        _sync_operational_state(db, now=now)

        effective_key = idempotency_key or payload.chave_idempotencia or uuid4()
        existing = repository.get_viagem_by_idempotency(db, str(effective_key))
        if existing is not None:
            if (
                existing.abertura_por != "GESTAO"
                or existing.id_veiculo != payload.id_veiculo
                or existing.id_pessoa_motorista != payload.id_pessoa_motorista
            ):
                raise ConflictError("A chave de idempotência já foi utilizada em outra viagem.")
            return _hydrate_viagem_summaries(db, [existing])[0]

        veiculo = repository.get_veiculo(db, payload.id_veiculo)
        if veiculo is None or not veiculo.ativo:
            raise NotFoundError("Ônibus não encontrado ou inativo.")

        rota = None
        if payload.id_rota is not None:
            rota = repository.get_rota(db, payload.id_rota)
            if rota is None or not rota.ativo:
                raise NotFoundError("Rota não encontrada ou inativa.")

        driver = repository.get_pessoa(db, payload.id_pessoa_motorista)
        if driver is None or not driver.ativo or not driver.eh_motorista:
            raise ConflictError("Motorista não encontrado, inativo ou sem papel de motorista.")

        if repository.get_open_viagem_by_veiculo(db, veiculo.id_veiculo) is not None:
            raise ConflictError("Este ônibus já possui uma viagem aberta.")
        if repository.get_open_viagem_by_motorista(db, driver.id_pessoa) is not None:
            raise ConflictError("Este motorista já possui uma viagem aberta.")

        resolved_sentido = (
            payload.sentido
            if payload.sentido is not None
            else (rota.sentido_padrao if rota is not None else None)
        )
        viagem = repository.add_viagem(
            db,
            OnibusViagem(
                codigo_viagem=str(uuid4()),
                chave_idempotencia=str(effective_key),
                id_veiculo=veiculo.id_veiculo,
                id_terminal=None,
                id_rota=rota.id_rota if rota is not None else None,
                sentido=resolved_sentido,
                distancia_km=rota.distancia_km if rota is not None else None,
                id_pessoa_motorista=driver.id_pessoa,
                abertura_por="GESTAO",
                iniciada_em=now,
                aberta_offline=False,
            ),
        )
        repository.add_evento(
            db,
            entidade_tipo="VIAGEM",
            entidade_id=viagem.id_viagem,
            tipo_evento="VIAGEM_ABERTA_GESTAO",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "codigo_viagem": viagem.codigo_viagem,
                "id_veiculo": veiculo.id_veiculo,
                "id_rota": rota.id_rota if rota is not None else None,
                "id_pessoa_motorista": driver.id_pessoa,
                "motivo": payload.motivo,
            },
        )
        db.commit()
        return _hydrate_viagem_summaries(db, [viagem])[0]
    except APIError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError(
            "Já existe uma viagem aberta para este ônibus ou para este motorista."
        ) from exc
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def close_trip_gestao(
    db: Session,
    *,
    codigo_viagem: UUID,
    payload: OnibusGestaoCloseTripRequest,
    access: AuthorizationContext,
) -> OnibusViagemSummaryItem:
    """Encerra viagem aberta pela gestão com motivo obrigatório e saída automática a bordo."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        _sync_operational_state(db, now=now)

        viagem = repository.get_viagem_by_codigo(db, str(codigo_viagem))
        if viagem is None:
            raise NotFoundError("Viagem não encontrada.")
        if viagem.encerrada_em is not None:
            raise ConflictError("Esta viagem já está encerrada.")

        max_emb = repository.get_max_embarque_em_for_viagem(db, viagem.id_viagem)
        close_at = max(now, viagem.iniciada_em)
        if max_emb is not None and max_emb > close_at:
            close_at = max_emb

        viagem.encerrada_em = close_at
        viagem.encerrada_por = "GESTAO"
        viagem.id_usuario_encerramento = access.id_usuario
        viagem.motivo_encerramento = payload.motivo
        saidas = repository.close_open_embarques_for_viagem(
            db,
            id_viagem=viagem.id_viagem,
            saida_em=close_at,
            modo_saida="GESTAO",
        )
        repository.add_evento(
            db,
            entidade_tipo="VIAGEM",
            entidade_id=viagem.id_viagem,
            tipo_evento="VIAGEM_ENCERRADA_GESTAO",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "codigo_viagem": viagem.codigo_viagem,
                "motivo": payload.motivo,
                "saidas_automaticas": saidas,
            },
        )
        db.commit()
        cobli_service.invalidate_trip_live_cache(viagem.id_viagem)
        return _hydrate_viagem_summaries(db, [viagem])[0]
    except APIError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc
