"""Regras de negócio, auditoria e validações administrativas do módulo Controle do Ônibus.

Concentra os fluxos do Portal RH: escopo de autorização, CRUD de veículos, rotas,
terminais e colaboradores/motoristas, geração de códigos de pareamento, gestão do PIN
pessoal e do PIN universal (Argon2id), importação atômica de CSV e ciclo de vida LGPD
dos templates biométricos (cadastro, teste 1:N, exclusão e recusa).
"""

from __future__ import annotations

from collections import OrderedDict
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from math import ceil
from threading import Lock
from time import monotonic
from uuid import UUID, uuid4

from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.exceptions import (
    APIError,
    ConflictError,
    NotFoundError,
    PermissionDeniedError,
    ServiceUnavailableError,
)
from app.core.security import hash_password, verify_password
from app.modules.access_control.catalog import RH_SECTOR_CODE
from app.modules.access_control.service import AuthorizationContext

from . import face_extractor, face_matching, repository
from .crypto import (
    CryptoError,
    encrypt_face_vector,
    generate_pairing_code,
    hash_secret_sha256,
    normalize_pairing_code,
)
from .models import OnibusPessoa, OnibusRota, OnibusTemplateFacial, OnibusTerminal, OnibusVeiculo
from .schemas import (
    OnibusBiometriaRecusaRequest,
    OnibusBiometriaSituacao,
    OnibusBiometriaTesteRequest,
    OnibusBiometriaTesteResponse,
    OnibusBiometriaUpsertRequest,
    OnibusPairingCodeResponse,
    OnibusPessoaCreate,
    OnibusPessoaCsvImportRequest,
    OnibusPessoaCsvImportResponse,
    OnibusPessoaCsvRowResult,
    OnibusPessoaPage,
    OnibusPessoaPapelFiltro,
    OnibusPessoaPinInput,
    OnibusPessoaResponse,
    OnibusPessoaSearchItem,
    OnibusPessoaUpdate,
    OnibusRotaCreate,
    OnibusRotaResponse,
    OnibusRotaUpdate,
    OnibusTerminalCreate,
    OnibusTerminalResponse,
    OnibusTerminalUpdate,
    OnibusUniversalCadastroPinStatusResponse,
    OnibusVeiculoCreate,
    OnibusVeiculoResponse,
    OnibusVeiculoUpdate,
)


def _now() -> datetime:
    """Retorna o timestamp UTC atual sem tzinfo para persistência em colunas ``DATETIME``."""
    return datetime.now(UTC).replace(tzinfo=None)


def _database_unavailable(db: Session, _exc: SQLAlchemyError) -> ServiceUnavailableError:
    """Executa rollback seguro da sessão e traduz falhas de banco para HTTP 503."""
    db.rollback()
    return ServiceUnavailableError(
        "Não foi possível acessar os dados do Controle do Ônibus no momento."
    )


class InMemoryWindowLimiter:
    """Limitador simples em janela fixa contra força bruta em códigos, PINs e tokens."""

    def __init__(self, *, max_keys: int = 10_000) -> None:
        self._attempts: OrderedDict[str, tuple[float, int]] = OrderedDict()
        self._lock = Lock()
        self._max_keys = max_keys

    def retry_after(self, key: str, *, max_attempts: int, window_seconds: int) -> int | None:
        now = monotonic()
        with self._lock:
            entry = self._attempts.get(key)
            if entry is None:
                return None
            started_at, count = entry
            if now - started_at >= window_seconds:
                del self._attempts[key]
                return None
            self._attempts.move_to_end(key)
            if count < max_attempts:
                return None
            return max(1, ceil(window_seconds - (now - started_at)))

    def record_failure(self, key: str, *, window_seconds: int) -> None:
        now = monotonic()
        with self._lock:
            entry = self._attempts.get(key)
            if entry is None or now - entry[0] >= window_seconds:
                self._attempts[key] = (now, 1)
            else:
                self._attempts[key] = (entry[0], entry[1] + 1)
            self._attempts.move_to_end(key)
            while len(self._attempts) > self._max_keys:
                self._attempts.popitem(last=False)

    def clear(self, key: str) -> None:
        with self._lock:
            self._attempts.pop(key, None)

    def reset_all(self) -> None:
        with self._lock:
            self._attempts.clear()


def require_onibus_scope(
    db: Session,
    access: AuthorizationContext,
) -> None:
    """Exige escopo GLOBAL ou do setor RH em todos os endpoints do Controle do Ônibus."""
    if any(grant.tipo_escopo == "GLOBAL" for grant in access.grants):
        return
    sector = repository.get_active_sector_by_code(db, codigo=RH_SECTOR_CODE)
    if sector is not None and any(
        grant.tipo_escopo == "SETOR" and grant.id_setor == sector.id_setor
        for grant in access.grants
    ):
        return
    raise PermissionDeniedError(
        "O módulo Controle do Ônibus exige acesso global ou acesso ao setor RH."
    )


def _require_onibus_scope(
    db: Session,
    access: AuthorizationContext,
) -> None:
    """Delega verificação de escopo organizacional (RH/global) para ``require_onibus_scope``."""
    require_onibus_scope(db, access)


def is_terminal_paired(terminal: OnibusTerminal | None) -> bool:
    """Regra única de pareamento vigente: ativo, com token salvo e não revogado."""
    return (
        terminal is not None
        and terminal.ativo
        and terminal.hash_token_terminal is not None
        and terminal.token_revogado_em is None
    )


def _veiculo_response(veiculo: OnibusVeiculo) -> OnibusVeiculoResponse:
    """Serializa entidade ``OnibusVeiculo`` para o contrato público da API."""
    return OnibusVeiculoResponse(
        id_veiculo=veiculo.id_veiculo,
        codigo_veiculo=UUID(veiculo.codigo_veiculo),
        nome=veiculo.nome,
        placa=veiculo.placa,
        cobli_vehicle_id=veiculo.cobli_vehicle_id,
        cobli_device_id=veiculo.cobli_device_id,
        capacidade=veiculo.capacidade,
        ativo=veiculo.ativo,
        criado_em=veiculo.criado_em,
        atualizado_em=veiculo.atualizado_em,
    )


def _rota_response(rota: OnibusRota) -> OnibusRotaResponse:
    """Serializa entidade ``OnibusRota`` para o contrato público da API."""
    return OnibusRotaResponse(
        id_rota=rota.id_rota,
        codigo_rota=UUID(rota.codigo_rota),
        nome=rota.nome,
        sentido_padrao=rota.sentido_padrao,  # type: ignore[arg-type]
        pontos=rota.pontos,
        horario_previsto=rota.horario_previsto,
        distancia_km=rota.distancia_km,
        ativo=rota.ativo,
        criado_em=rota.criado_em,
        atualizado_em=rota.atualizado_em,
    )


def _terminal_response(
    terminal: OnibusTerminal,
    *,
    nome_veiculo: str | None,
) -> OnibusTerminalResponse:
    """Serializa ``OnibusTerminal`` ocultando hashes e derivando status ``pareado``."""
    pareado = is_terminal_paired(terminal)
    return OnibusTerminalResponse(
        id_terminal=terminal.id_terminal,
        codigo_terminal=UUID(terminal.codigo_terminal),
        id_veiculo=terminal.id_veiculo,
        nome_veiculo=nome_veiculo,
        apelido=terminal.apelido,
        pareado=pareado,
        pareado_em=terminal.pareado_em,
        possui_codigo_pareamento=bool(terminal.ativo and terminal.hash_codigo_pareamento),
        pareamento_expira_em=terminal.pareamento_expira_em,
        ultimo_contato_em=terminal.ultimo_contato_em,
        versao_modelo_facial=terminal.versao_modelo_facial,
        ativo=terminal.ativo,
        criado_em=terminal.criado_em,
        atualizado_em=terminal.atualizado_em,
    )


def _pessoa_response(
    pessoa: OnibusPessoa,
    *,
    nome_rota_habitual: str | None,
    quantidade_templates: int,
) -> OnibusPessoaResponse:
    """Serializa ``OnibusPessoa`` expondo apenas indicadores (``possui_pin``), sem segredos."""
    return OnibusPessoaResponse(
        id_pessoa=pessoa.id_pessoa,
        codigo_pessoa=UUID(pessoa.codigo_pessoa),
        nome_completo=pessoa.nome_completo,
        matricula=pessoa.matricula,
        setor_trabalho=pessoa.setor_trabalho,
        eh_passageiro=pessoa.eh_passageiro,
        eh_motorista=pessoa.eh_motorista,
        possui_pin=bool(pessoa.hash_pin_motorista),
        id_rota_habitual=pessoa.id_rota_habitual,
        nome_rota_habitual=nome_rota_habitual,
        biometria_situacao=pessoa.biometria_situacao,  # type: ignore[arg-type]
        quantidade_templates=quantidade_templates,
        termo_lgpd_versao=pessoa.termo_lgpd_versao,
        termo_lgpd_registrado_em=pessoa.termo_lgpd_registrado_em,
        ativo=pessoa.ativo,
        criado_em=pessoa.criado_em,
        atualizado_em=pessoa.atualizado_em,
    )


# ---------------------------------------------------------------------------
# Veículos (Ônibus)
# ---------------------------------------------------------------------------


def list_veiculos(
    db: Session,
    *,
    access: AuthorizationContext,
    ativo: bool | None = None,
) -> list[OnibusVeiculoResponse]:
    """Lista os ônibus cadastrados com filtro opcional por situação (ativo/inativo)."""
    try:
        _require_onibus_scope(db, access)
        return [_veiculo_response(item) for item in repository.list_veiculos(db, ativo=ativo)]
    except ConflictError, NotFoundError, PermissionDeniedError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def create_veiculo(
    db: Session,
    *,
    payload: OnibusVeiculoCreate,
    access: AuthorizationContext,
) -> OnibusVeiculoResponse:
    """Cadastra novo ônibus validando unicidade de nome/placa e registrando auditoria."""
    try:
        _require_onibus_scope(db, access)
        if repository.get_veiculo_by_nome(db, payload.nome) is not None:
            raise ConflictError("Já existe um ônibus cadastrado com esse nome.")
        if payload.placa and repository.get_veiculo_by_placa(db, payload.placa) is not None:
            raise ConflictError("Já existe um ônibus cadastrado com essa placa.")

        now = _now()
        veiculo = repository.add_veiculo(
            db,
            OnibusVeiculo(
                codigo_veiculo=str(uuid4()),
                nome=payload.nome,
                placa=payload.placa,
                capacidade=payload.capacidade,
                ativo=True,
                criado_por=access.id_usuario,
                criado_em=now,
                atualizado_em=now,
            ),
        )
        repository.add_evento(
            db,
            entidade_tipo="VEICULO",
            entidade_id=veiculo.id_veiculo,
            tipo_evento="VEICULO_CRIADO",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={"nome": veiculo.nome, "placa": veiculo.placa},
        )
        db.commit()
        return _veiculo_response(veiculo)
    except ConflictError, NotFoundError, PermissionDeniedError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Já existe um ônibus com esse nome ou placa.") from exc
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def update_veiculo(
    db: Session,
    *,
    id_veiculo: int,
    payload: OnibusVeiculoUpdate,
    access: AuthorizationContext,
) -> OnibusVeiculoResponse:
    """Atualiza dados cadastrais ou situação (ativo/inativo) de um ônibus com auditoria."""
    try:
        _require_onibus_scope(db, access)
        veiculo = repository.get_veiculo(db, id_veiculo)
        if veiculo is None:
            raise NotFoundError("Ônibus não encontrado.")

        fields = payload.model_fields_set
        if "nome" in fields and payload.nome is not None:
            if repository.get_veiculo_by_nome(db, payload.nome, exclude_id=id_veiculo) is not None:
                raise ConflictError("Já existe outro ônibus cadastrado com esse nome.")
            veiculo.nome = payload.nome
        if "placa" in fields:
            if (
                payload.placa is not None
                and repository.get_veiculo_by_placa(db, payload.placa, exclude_id=id_veiculo)
                is not None
            ):
                raise ConflictError("Já existe outro ônibus cadastrado com essa placa.")
            if veiculo.placa != payload.placa:
                veiculo.placa = payload.placa
                # Placa mudou: limpa vínculo Cobli antigo para re-resolver pela nova placa.
                veiculo.cobli_vehicle_id = None
                veiculo.cobli_device_id = None
                from . import cobli_service

                cobli_service.invalidate_vehicle_live_cache(db, veiculo.id_veiculo)
        if "capacidade" in fields:
            veiculo.capacidade = payload.capacidade
        if "ativo" in fields and payload.ativo is not None:
            veiculo.ativo = payload.ativo

        now = _now()
        veiculo.atualizado_em = now
        repository.add_evento(
            db,
            entidade_tipo="VEICULO",
            entidade_id=veiculo.id_veiculo,
            tipo_evento="VEICULO_ATUALIZADO",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "campos_alterados": sorted(fields),
                "ativo": veiculo.ativo,
            },
        )
        db.commit()
        return _veiculo_response(veiculo)
    except ConflictError, NotFoundError, PermissionDeniedError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Já existe outro ônibus com esse nome ou placa.") from exc
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Rotas
# ---------------------------------------------------------------------------


def list_rotas(
    db: Session,
    *,
    access: AuthorizationContext,
    ativo: bool | None = None,
) -> list[OnibusRotaResponse]:
    """Lista rotas de ônibus cadastradas com filtro opcional por situação."""
    try:
        _require_onibus_scope(db, access)
        return [_rota_response(item) for item in repository.list_rotas(db, ativo=ativo)]
    except ConflictError, NotFoundError, PermissionDeniedError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def create_rota(
    db: Session,
    *,
    payload: OnibusRotaCreate,
    access: AuthorizationContext,
) -> OnibusRotaResponse:
    """Cadastra nova rota (horário previsto, sentido padrão e KM) com unicidade de nome."""
    try:
        _require_onibus_scope(db, access)
        if repository.get_rota_by_nome(db, payload.nome) is not None:
            raise ConflictError("Já existe uma rota cadastrada com esse nome.")

        now = _now()
        rota = repository.add_rota(
            db,
            OnibusRota(
                codigo_rota=str(uuid4()),
                nome=payload.nome,
                sentido_padrao=payload.sentido_padrao,
                pontos=payload.pontos,
                horario_previsto=payload.horario_previsto,
                distancia_km=payload.distancia_km,
                ativo=True,
                criado_por=access.id_usuario,
                criado_em=now,
                atualizado_em=now,
            ),
        )
        repository.add_evento(
            db,
            entidade_tipo="ROTA",
            entidade_id=rota.id_rota,
            tipo_evento="ROTA_CRIADA",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "nome": rota.nome,
                "sentido_padrao": rota.sentido_padrao,
                "horario_previsto": rota.horario_previsto,
                "distancia_km": str(rota.distancia_km),
            },
        )
        db.commit()
        return _rota_response(rota)
    except ConflictError, NotFoundError, PermissionDeniedError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Já existe uma rota cadastrada com esse nome.") from exc
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def update_rota(
    db: Session,
    *,
    id_rota: int,
    payload: OnibusRotaUpdate,
    access: AuthorizationContext,
) -> OnibusRotaResponse:
    """Atualiza rota existente preservando quilometragem histórica das viagens já criadas."""
    try:
        _require_onibus_scope(db, access)
        rota = repository.get_rota(db, id_rota)
        if rota is None:
            raise NotFoundError("Rota não encontrada.")

        fields = payload.model_fields_set
        if "nome" in fields and payload.nome is not None:
            if repository.get_rota_by_nome(db, payload.nome, exclude_id=id_rota) is not None:
                raise ConflictError("Já existe outra rota cadastrada com esse nome.")
            rota.nome = payload.nome
        if "sentido_padrao" in fields and payload.sentido_padrao is not None:
            rota.sentido_padrao = payload.sentido_padrao
        if "pontos" in fields:
            rota.pontos = payload.pontos
        if "horario_previsto" in fields:
            rota.horario_previsto = payload.horario_previsto
        if "distancia_km" in fields and payload.distancia_km is not None:
            rota.distancia_km = payload.distancia_km
        if "ativo" in fields and payload.ativo is not None:
            rota.ativo = payload.ativo

        now = _now()
        rota.atualizado_em = now
        repository.add_evento(
            db,
            entidade_tipo="ROTA",
            entidade_id=rota.id_rota,
            tipo_evento="ROTA_ATUALIZADA",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={"campos_alterados": sorted(fields), "ativo": rota.ativo},
        )
        db.commit()
        return _rota_response(rota)
    except ConflictError, NotFoundError, PermissionDeniedError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Já existe outra rota cadastrada com esse nome.") from exc
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Terminais (Celulares fixos — Abordagem B)
# ---------------------------------------------------------------------------


def list_terminais(
    db: Session,
    *,
    access: AuthorizationContext,
    ativo: bool | None = None,
) -> list[OnibusTerminalResponse]:
    """Lista aparelhos (terminais fixos e reserva) hidratando o nome do ônibus vinculado."""
    try:
        _require_onibus_scope(db, access)
        rows = repository.list_terminais(db, ativo=ativo)
        return [_terminal_response(term, nome_veiculo=bus_name) for term, bus_name in rows]
    except ConflictError, NotFoundError, PermissionDeniedError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def create_terminal(
    db: Session,
    *,
    payload: OnibusTerminalCreate,
    access: AuthorizationContext,
) -> OnibusTerminalResponse:
    """Cadastra novo aparelho de terminal (com vínculo opcional a um ônibus) e audita o evento."""
    try:
        _require_onibus_scope(db, access)
        if repository.get_terminal_by_apelido(db, payload.apelido) is not None:
            raise ConflictError("Já existe um terminal cadastrado com esse apelido.")

        bus_name: str | None = None
        if payload.id_veiculo is not None:
            bus = repository.get_veiculo(db, payload.id_veiculo)
            if bus is None:
                raise NotFoundError("Ônibus selecionado para vínculo não encontrado.")
            bus_name = bus.nome

        now = _now()
        terminal = repository.add_terminal(
            db,
            OnibusTerminal(
                codigo_terminal=str(uuid4()),
                id_veiculo=payload.id_veiculo,
                apelido=payload.apelido,
                ativo=True,
                criado_por=access.id_usuario,
                criado_em=now,
                atualizado_em=now,
            ),
        )
        repository.add_evento(
            db,
            entidade_tipo="TERMINAL",
            entidade_id=terminal.id_terminal,
            tipo_evento="TERMINAL_CRIADO",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={"apelido": terminal.apelido, "id_veiculo": terminal.id_veiculo},
        )
        db.commit()
        return _terminal_response(terminal, nome_veiculo=bus_name)
    except ConflictError, NotFoundError, PermissionDeniedError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Já existe um terminal cadastrado com esse apelido.") from exc
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def update_terminal(
    db: Session,
    *,
    id_terminal: int,
    payload: OnibusTerminalUpdate,
    access: AuthorizationContext,
) -> OnibusTerminalResponse:
    """Atualiza terminal; ao desativar, revoga imediatamente token e código de pareamento."""
    try:
        _require_onibus_scope(db, access)
        terminal = repository.get_terminal(db, id_terminal)
        if terminal is None:
            raise NotFoundError("Terminal não encontrado.")

        fields = payload.model_fields_set
        if "apelido" in fields and payload.apelido is not None:
            if (
                repository.get_terminal_by_apelido(
                    db, payload.apelido, exclude_id=id_terminal
                )
                is not None
            ):
                raise ConflictError("Já existe outro terminal com esse apelido.")
            terminal.apelido = payload.apelido

        if "id_veiculo" in fields:
            if payload.id_veiculo is not None:
                bus = repository.get_veiculo(db, payload.id_veiculo)
                if bus is None:
                    raise NotFoundError("Ônibus selecionado para vínculo não encontrado.")
            terminal.id_veiculo = payload.id_veiculo

        now = _now()
        deactivated = False
        if "ativo" in fields and payload.ativo is not None:
            if terminal.ativo and not payload.ativo:
                deactivated = True
                # Revoga imediatamente o token X-Terminal-Token e qualquer código pendente.
                terminal.hash_token_terminal = None
                terminal.token_revogado_em = now
                terminal.hash_codigo_pareamento = None
                terminal.pareamento_expira_em = None
            terminal.ativo = payload.ativo

        terminal.atualizado_em = now
        repository.add_evento(
            db,
            entidade_tipo="TERMINAL",
            entidade_id=terminal.id_terminal,
            tipo_evento="TERMINAL_DESATIVADO" if deactivated else "TERMINAL_ATUALIZADO",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "campos_alterados": sorted(fields),
                "ativo": terminal.ativo,
                "id_veiculo": terminal.id_veiculo,
            },
        )
        db.commit()

        bus_name = None
        if terminal.id_veiculo is not None:
            bus = repository.get_veiculo(db, terminal.id_veiculo)
            bus_name = bus.nome if bus else None
        return _terminal_response(terminal, nome_veiculo=bus_name)
    except ConflictError, NotFoundError, PermissionDeniedError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Já existe outro terminal com esse apelido.") from exc
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def generate_terminal_pairing_code(
    db: Session,
    *,
    id_terminal: int,
    access: AuthorizationContext,
) -> OnibusPairingCodeResponse:
    """Gera código de pareamento (salvo apenas como SHA-256), sem expirar quando TTL=0."""
    try:
        _require_onibus_scope(db, access)
        terminal = repository.get_terminal(db, id_terminal)
        if terminal is None:
            raise NotFoundError("Terminal não encontrado.")
        if not terminal.ativo:
            raise ConflictError("Reative o terminal antes de gerar um código de pareamento.")

        settings = get_settings()
        now = _now()
        expira_em = (
            now + timedelta(minutes=settings.onibus_pairing_ttl_minutes)
            if settings.onibus_pairing_ttl_minutes > 0
            else None
        )
        raw_code = generate_pairing_code()
        compact_code = normalize_pairing_code(raw_code)
        formatted_code = f"{compact_code[:4]}-{compact_code[4:]}"

        terminal.hash_codigo_pareamento = hash_secret_sha256(compact_code)
        terminal.pareamento_expira_em = expira_em
        terminal.atualizado_em = now

        repository.add_evento(
            db,
            entidade_tipo="TERMINAL",
            entidade_id=terminal.id_terminal,
            tipo_evento="TERMINAL_CODIGO_PAREAMENTO",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "expira_em": expira_em.isoformat() if expira_em is not None else None,
                "sem_expiracao": expira_em is None,
                "reutilizavel": settings.onibus_pairing_reusable,
            },
        )
        db.commit()
        return OnibusPairingCodeResponse(
            id_terminal=terminal.id_terminal,
            codigo_terminal=UUID(terminal.codigo_terminal),
            apelido=terminal.apelido,
            codigo_pareamento=formatted_code,
            expira_em=expira_em,
            reutilizavel=settings.onibus_pairing_reusable,
        )
    except ConflictError, NotFoundError, PermissionDeniedError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def get_universal_cadastro_pin_status(
    db: Session,
    *,
    access: AuthorizationContext,
) -> OnibusUniversalCadastroPinStatusResponse:
    """Informa se existe PIN universal ativo para cadastrar motoristas pelo aplicativo."""
    try:
        _require_onibus_scope(db, access)
        if not repository.is_onibus_config_table_available(db):
            return OnibusUniversalCadastroPinStatusResponse(
                disponivel=False,
                configurado=False,
            )
        config = repository.get_onibus_config(db)
        if config is None or not config.hash_pin_cadastro_motorista:
            return OnibusUniversalCadastroPinStatusResponse(
                disponivel=True,
                configurado=False,
                atualizado_em=config.atualizado_em if config else None,
                atualizado_por_nome=(
                    repository.get_usuario_nome_by_id(db, config.atualizado_por)
                    if config is not None
                    else None
                ),
            )
        return OnibusUniversalCadastroPinStatusResponse(
            disponivel=True,
            configurado=True,
            atualizado_em=config.atualizado_em,
            atualizado_por_nome=repository.get_usuario_nome_by_id(db, config.atualizado_por),
        )
    except ConflictError, NotFoundError, PermissionDeniedError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def _update_universal_cadastro_pin(
    db: Session,
    *,
    raw_pin: str | None,
    access: AuthorizationContext,
) -> OnibusUniversalCadastroPinStatusResponse:
    """Grava (hash Argon2id) ou remove o PIN universal na tabela singleton e audita a alteração."""
    try:
        _require_onibus_scope(db, access)
        if not repository.is_onibus_config_table_available(db):
            raise ServiceUnavailableError(
                "A tabela de configuração do PIN universal ainda não foi criada no banco. "
                "Aplique a migration pendente antes de definir o PIN."
            )
        now = _now()
        config = repository.get_or_create_onibus_config(db, now=now)
        config.hash_pin_cadastro_motorista = (
            hash_password(raw_pin) if raw_pin is not None else None
        )
        config.atualizado_em = now
        config.atualizado_por = access.id_usuario
        repository.add_evento(
            db,
            entidade_tipo="TERMINAL",
            entidade_id=None,
            tipo_evento=(
                "PIN_UNIVERSAL_CADASTRO_DEFINIDO"
                if raw_pin is not None
                else "PIN_UNIVERSAL_CADASTRO_DESATIVADO"
            ),
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={"configurado": raw_pin is not None},
        )
        db.commit()
        return OnibusUniversalCadastroPinStatusResponse(
            disponivel=True,
            configurado=raw_pin is not None,
            atualizado_em=config.atualizado_em,
            atualizado_por_nome=repository.get_usuario_nome_by_id(db, config.atualizado_por),
        )
    except ConflictError, NotFoundError, PermissionDeniedError, ServiceUnavailableError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def set_universal_cadastro_pin(
    db: Session,
    *,
    payload: OnibusPessoaPinInput,
    access: AuthorizationContext,
) -> OnibusUniversalCadastroPinStatusResponse:
    """Define ou altera o PIN universal (hash Argon2) para cadastro de motoristas no app."""
    return _update_universal_cadastro_pin(db, raw_pin=payload.pin, access=access)


def clear_universal_cadastro_pin(
    db: Session,
    *,
    access: AuthorizationContext,
) -> OnibusUniversalCadastroPinStatusResponse:
    """Desativa temporariamente o PIN universal de cadastro de motoristas no aplicativo."""
    return _update_universal_cadastro_pin(db, raw_pin=None, access=access)


# ---------------------------------------------------------------------------
# Pessoas (Colaboradores e Motoristas)
# ---------------------------------------------------------------------------


def list_pessoas(
    db: Session,
    *,
    access: AuthorizationContext,
    ativo: bool | None = None,
    papel: OnibusPessoaPapelFiltro = "TODOS",
    biometria_situacao: OnibusBiometriaSituacao | None = None,
    busca: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> OnibusPessoaPage:
    """Lista colaboradores e motoristas de forma paginada com filtros de papel e biometria."""
    try:
        _require_onibus_scope(db, access)
        rows, total = repository.list_pessoas(
            db,
            ativo=ativo,
            papel=papel,
            biometria_situacao=biometria_situacao,
            busca=busca,
            limit=limit,
            offset=offset,
        )
        person_ids = [row.id_pessoa for row in rows]
        rota_ids = list({row.id_rota_habitual for row in rows if row.id_rota_habitual is not None})
        templates_count = repository.count_templates_by_person_ids(db, person_ids)
        rotas_by_id = repository.list_rotas_by_ids(db, rota_ids)

        items = [
            _pessoa_response(
                row,
                nome_rota_habitual=(
                    rotas_by_id[row.id_rota_habitual].nome
                    if row.id_rota_habitual in rotas_by_id
                    else None
                ),
                quantidade_templates=templates_count.get(row.id_pessoa, 0),
            )
            for row in rows
        ]
        return OnibusPessoaPage(items=items, total=total, limit=limit, offset=offset)
    except ConflictError, NotFoundError, PermissionDeniedError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def search_active_pessoas(
    db: Session,
    *,
    query: str,
    access: AuthorizationContext,
) -> list[OnibusPessoaSearchItem]:
    """Busca rápida de pessoas ativas para autocomplete da supervisão no registro manual."""
    try:
        _require_onibus_scope(db, access)
        cleaned = query.strip()
        if len(cleaned) < 3:
            raise ConflictError("Informe pelo menos 3 caracteres para buscar o colaborador.")
        rows = repository.search_active_pessoas(db, query=cleaned, limit=20)
        return [
            OnibusPessoaSearchItem(
                id_pessoa=row.id_pessoa,
                codigo_pessoa=UUID(row.codigo_pessoa),
                nome_completo=row.nome_completo,
                matricula=row.matricula,
                setor_trabalho=row.setor_trabalho,
                biometria_situacao=row.biometria_situacao,  # type: ignore[arg-type]
            )
            for row in rows
        ]
    except ConflictError, NotFoundError, PermissionDeniedError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def get_pessoa(
    db: Session,
    *,
    id_pessoa: int,
    access: AuthorizationContext,
) -> OnibusPessoaResponse:
    """Retorna os detalhes cadastrais de um colaborador/motorista com contagem de templates."""
    try:
        _require_onibus_scope(db, access)
        pessoa = repository.get_pessoa(db, id_pessoa)
        if pessoa is None:
            raise NotFoundError("Colaborador não encontrado.")
        templates_count = repository.count_templates_by_person_ids(db, [pessoa.id_pessoa])
        rota = (
            repository.get_rota(db, pessoa.id_rota_habitual)
            if pessoa.id_rota_habitual is not None
            else None
        )
        return _pessoa_response(
            pessoa,
            nome_rota_habitual=rota.nome if rota else None,
            quantidade_templates=templates_count.get(pessoa.id_pessoa, 0),
        )
    except ConflictError, NotFoundError, PermissionDeniedError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def create_pessoa(
    db: Session,
    *,
    payload: OnibusPessoaCreate,
    access: AuthorizationContext,
) -> OnibusPessoaResponse:
    """Cadastra colaborador/motorista (gerando matrícula ``ONB-XXXX`` se omitida) e audita."""
    try:
        _require_onibus_scope(db, access)
        if payload.matricula:
            existing = repository.get_pessoa_by_matricula(db, payload.matricula)
            if existing is not None:
                if not existing.ativo:
                    raise ConflictError(
                        "Já existe um cadastro inativo com essa matrícula. "
                        "Reative o registro existente em vez de criar duplicado."
                    )
                raise ConflictError("Já existe um colaborador ativo cadastrado com essa matrícula.")

        rota_nome: str | None = None
        if payload.id_rota_habitual is not None:
            rota = repository.get_rota(db, payload.id_rota_habitual)
            if rota is None:
                raise NotFoundError("Rota habitual selecionada não encontrada.")
            rota_nome = rota.nome

        now = _now()
        max_attempts = 3 if not payload.matricula else 1
        for attempt in range(1, max_attempts + 1):
            matricula = (
                payload.matricula
                if payload.matricula
                else repository.generate_next_auto_matricula(db)
            )
            try:
                pessoa = repository.add_pessoa(
                    db,
                    OnibusPessoa(
                        codigo_pessoa=str(uuid4()),
                        nome_completo=payload.nome_completo,
                        matricula=matricula,
                        setor_trabalho=payload.setor_trabalho,
                        eh_passageiro=payload.eh_passageiro,
                        eh_motorista=payload.eh_motorista,
                        id_rota_habitual=payload.id_rota_habitual,
                        biometria_situacao="PENDENTE",
                        ativo=True,
                        criado_por=access.id_usuario,
                        criado_em=now,
                        atualizado_em=now,
                    ),
                )
                repository.add_evento(
                    db,
                    entidade_tipo="PESSOA",
                    entidade_id=pessoa.id_pessoa,
                    tipo_evento="PESSOA_CRIADA",
                    id_usuario_ator=access.id_usuario,
                    ocorrido_em=now,
                    detalhes={
                        "matricula": pessoa.matricula,
                        "eh_passageiro": pessoa.eh_passageiro,
                        "eh_motorista": pessoa.eh_motorista,
                    },
                )
                db.commit()
                return _pessoa_response(
                    pessoa,
                    nome_rota_habitual=rota_nome,
                    quantidade_templates=0,
                )
            except IntegrityError as exc:
                db.rollback()
                if payload.matricula is None and attempt < max_attempts:
                    continue
                raise ConflictError(
                    "Já existe um colaborador cadastrado com essa matrícula."
                ) from exc
        raise ConflictError("Já existe um colaborador cadastrado com essa matrícula.")
    except ConflictError, NotFoundError, PermissionDeniedError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def update_pessoa(
    db: Session,
    *,
    id_pessoa: int,
    payload: OnibusPessoaUpdate,
    access: AuthorizationContext,
) -> OnibusPessoaResponse:
    """Atualiza colaborador; ao inativar, apaga fisicamente seus templates biométricos (LGPD)."""
    try:
        _require_onibus_scope(db, access)
        pessoa = repository.get_pessoa(db, id_pessoa)
        if pessoa is None:
            raise NotFoundError("Colaborador não encontrado.")

        fields = payload.model_fields_set
        next_passenger = (
            payload.eh_passageiro
            if "eh_passageiro" in fields and payload.eh_passageiro is not None
            else pessoa.eh_passageiro
        )
        next_driver = (
            payload.eh_motorista
            if "eh_motorista" in fields and payload.eh_motorista is not None
            else pessoa.eh_motorista
        )
        if not next_passenger and not next_driver:
            raise ConflictError("A pessoa deve permanecer como passageiro, motorista ou ambos.")

        if "matricula" in fields and payload.matricula is not None:
            if (
                repository.get_pessoa_by_matricula(
                    db, payload.matricula, exclude_id=id_pessoa
                )
                is not None
            ):
                raise ConflictError("Já existe outro cadastro com essa matrícula.")
            pessoa.matricula = payload.matricula

        if "nome_completo" in fields and payload.nome_completo is not None:
            pessoa.nome_completo = payload.nome_completo
        if "setor_trabalho" in fields:
            pessoa.setor_trabalho = payload.setor_trabalho
        if "id_rota_habitual" in fields:
            if payload.id_rota_habitual is not None:
                rota = repository.get_rota(db, payload.id_rota_habitual)
                if rota is None:
                    raise NotFoundError("Rota habitual selecionada não encontrada.")
            pessoa.id_rota_habitual = payload.id_rota_habitual

        pessoa.eh_passageiro = next_passenger
        pessoa.eh_motorista = next_driver
        if not next_driver:
            pessoa.hash_pin_motorista = None

        now = _now()
        biometry_removed = 0
        if "ativo" in fields and payload.ativo is not None:
            was_active = pessoa.ativo
            pessoa.ativo = payload.ativo
            # Decisão 2A (LGPD): ao inativar, apaga vetores faciais e PIN do motorista.
            if was_active and not payload.ativo:
                pessoa.hash_pin_motorista = None
                biometry_removed = repository.delete_templates_for_pessoa(db, pessoa.id_pessoa)
                if pessoa.biometria_situacao == "CADASTRADA" or biometry_removed > 0:
                    pessoa.biometria_situacao = "PENDENTE"
                    repository.add_evento(
                        db,
                        entidade_tipo="PESSOA",
                        entidade_id=pessoa.id_pessoa,
                        tipo_evento="BIOMETRIA_EXCLUIDA",
                        id_usuario_ator=access.id_usuario,
                        ocorrido_em=now,
                        detalhes={
                            "motivo": "INATIVACAO_PESSOA",
                            "templates_removidos": biometry_removed,
                        },
                    )

        pessoa.atualizado_em = now
        repository.add_evento(
            db,
            entidade_tipo="PESSOA",
            entidade_id=pessoa.id_pessoa,
            tipo_evento="PESSOA_ATUALIZADA",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "campos_alterados": sorted(fields),
                "ativo": pessoa.ativo,
                "eh_passageiro": pessoa.eh_passageiro,
                "eh_motorista": pessoa.eh_motorista,
            },
        )
        db.commit()

        templates_count = repository.count_templates_by_person_ids(db, [pessoa.id_pessoa])
        rota = (
            repository.get_rota(db, pessoa.id_rota_habitual)
            if pessoa.id_rota_habitual is not None
            else None
        )
        return _pessoa_response(
            pessoa,
            nome_rota_habitual=rota.nome if rota else None,
            quantidade_templates=templates_count.get(pessoa.id_pessoa, 0),
        )
    except ConflictError, NotFoundError, PermissionDeniedError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Já existe outro cadastro com essa matrícula.") from exc
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def ensure_unique_driver_pin(
    db: Session,
    pin: str,
    *,
    exclude_person_id: int | None = None,
) -> None:
    """Garante que nenhum outro motorista ativo já utilize o mesmo PIN numérico."""
    for existing in repository.list_active_drivers_with_pin(db):
        if (
            (exclude_person_id is None or existing.id_pessoa != exclude_person_id)
            and existing.hash_pin_motorista
            and verify_password(pin, existing.hash_pin_motorista)
        ):
            raise ConflictError(
                "Este PIN já está cadastrado para outro motorista ativo. Escolha outro PIN."
            )


def set_driver_pin(
    db: Session,
    *,
    id_pessoa: int,
    payload: OnibusPessoaPinInput,
    access: AuthorizationContext,
) -> OnibusPessoaResponse:
    """Define ou substitui o PIN do motorista em hash Argon2id (nunca em texto claro)."""
    try:
        _require_onibus_scope(db, access)
        pessoa = repository.get_pessoa(db, id_pessoa)
        if pessoa is None:
            raise NotFoundError("Colaborador não encontrado.")
        if not pessoa.ativo:
            raise ConflictError("Não é possível definir PIN para um motorista inativo.")
        if not pessoa.eh_motorista:
            raise ConflictError("Apenas pessoas marcadas como motorista podem ter PIN.")

        ensure_unique_driver_pin(db, payload.pin, exclude_person_id=pessoa.id_pessoa)

        now = _now()
        pessoa.hash_pin_motorista = hash_password(payload.pin)
        pessoa.atualizado_em = now
        repository.add_evento(
            db,
            entidade_tipo="PESSOA",
            entidade_id=pessoa.id_pessoa,
            tipo_evento="PIN_DEFINIDO",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={"matricula": pessoa.matricula},
        )
        db.commit()

        templates_count = repository.count_templates_by_person_ids(db, [pessoa.id_pessoa])
        rota = (
            repository.get_rota(db, pessoa.id_rota_habitual)
            if pessoa.id_rota_habitual is not None
            else None
        )
        return _pessoa_response(
            pessoa,
            nome_rota_habitual=rota.nome if rota else None,
            quantidade_templates=templates_count.get(pessoa.id_pessoa, 0),
        )
    except ConflictError, NotFoundError, PermissionDeniedError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def import_pessoas_csv(
    db: Session,
    *,
    payload: OnibusPessoaCsvImportRequest,
    access: AuthorizationContext,
) -> OnibusPessoaCsvImportResponse:
    """Prévia (confirmar=False) ou importação atômica (confirmar=True) de pessoas via CSV."""
    try:
        _require_onibus_scope(db, access)

        normalized_rows: list[tuple[int, str, str, str | None, bool, bool]] = []
        matriculas_seen: set[str] = set()
        duplicate_matriculas: set[str] = set()

        for row in payload.itens:
            nome = " ".join(row.nome_completo.split())
            matricula = " ".join(row.matricula.split()).upper()
            setor = " ".join(row.setor_trabalho.split()) if row.setor_trabalho else None
            setor = setor or None
            if matricula:
                if matricula in matriculas_seen:
                    duplicate_matriculas.add(matricula)
                matriculas_seen.add(matricula)
            normalized_rows.append(
                (row.linha, nome, matricula, setor, row.eh_passageiro, row.eh_motorista)
            )

        existing_by_mat = repository.list_pessoas_by_matriculas(db, list(matriculas_seen))

        results: list[OnibusPessoaCsvRowResult] = []
        plan: list[tuple[str, str, str, str | None, bool, bool]] = []
        a_criar = 0
        a_atualizar = 0
        a_reativar = 0
        erros = 0

        for linha, nome, matricula, setor, eh_pass, eh_mot in normalized_rows:
            if len(nome) < 2:
                erros += 1
                results.append(
                    OnibusPessoaCsvRowResult(
                        linha=linha,
                        matricula=matricula,
                        nome_completo=nome,
                        acao="ERRO",
                        motivo="Nome completo deve ter pelo menos 2 caracteres.",
                    )
                )
                continue
            if not matricula:
                erros += 1
                results.append(
                    OnibusPessoaCsvRowResult(
                        linha=linha,
                        matricula=matricula,
                        nome_completo=nome,
                        acao="ERRO",
                        motivo="Matrícula obrigatória.",
                    )
                )
                continue
            if matricula in duplicate_matriculas:
                erros += 1
                results.append(
                    OnibusPessoaCsvRowResult(
                        linha=linha,
                        matricula=matricula,
                        nome_completo=nome,
                        acao="ERRO",
                        motivo="Matrícula duplicada dentro do próprio arquivo CSV.",
                    )
                )
                continue
            if not eh_pass and not eh_mot:
                erros += 1
                results.append(
                    OnibusPessoaCsvRowResult(
                        linha=linha,
                        matricula=matricula,
                        nome_completo=nome,
                        acao="ERRO",
                        motivo="Informe ao menos um papel (passageiro ou motorista).",
                    )
                )
                continue

            existing = existing_by_mat.get(matricula)
            if existing is None:
                a_criar += 1
                results.append(
                    OnibusPessoaCsvRowResult(
                        linha=linha,
                        matricula=matricula,
                        nome_completo=nome,
                        acao="CRIAR",
                    )
                )
                plan.append(("CRIAR", nome, matricula, setor, eh_pass, eh_mot))
            elif existing.ativo:
                a_atualizar += 1
                results.append(
                    OnibusPessoaCsvRowResult(
                        linha=linha,
                        matricula=matricula,
                        nome_completo=nome,
                        acao="ATUALIZAR",
                    )
                )
                plan.append(("ATUALIZAR", nome, matricula, setor, eh_pass, eh_mot))
            elif payload.reativar_inativos:
                a_reativar += 1
                results.append(
                    OnibusPessoaCsvRowResult(
                        linha=linha,
                        matricula=matricula,
                        nome_completo=nome,
                        acao="REATIVAR",
                    )
                )
                plan.append(("REATIVAR", nome, matricula, setor, eh_pass, eh_mot))
            else:
                erros += 1
                results.append(
                    OnibusPessoaCsvRowResult(
                        linha=linha,
                        matricula=matricula,
                        nome_completo=nome,
                        acao="ERRO",
                        motivo=(
                            "Matrícula pertence a cadastro inativo. "
                            "Habilite reativação se desejar reativar."
                        ),
                    )
                )

        if not payload.confirmar:
            return OnibusPessoaCsvImportResponse(
                confirmado=False,
                total_linhas=len(normalized_rows),
                a_criar=a_criar,
                a_atualizar=a_atualizar,
                a_reativar=a_reativar,
                erros=erros,
                itens=results,
            )

        if erros > 0:
            raise ConflictError(
                f"Importação cancelada: corrija {erros} linha(s) com erro antes de confirmar."
            )

        now = _now()
        for acao, nome, matricula, setor, eh_pass, eh_mot in plan:
            if acao == "CRIAR":
                repository.add_pessoa(
                    db,
                    OnibusPessoa(
                        codigo_pessoa=str(uuid4()),
                        nome_completo=nome,
                        matricula=matricula,
                        setor_trabalho=setor,
                        eh_passageiro=eh_pass,
                        eh_motorista=eh_mot,
                        biometria_situacao="PENDENTE",
                        ativo=True,
                        criado_por=access.id_usuario,
                        criado_em=now,
                        atualizado_em=now,
                    ),
                )
            else:
                existing = existing_by_mat[matricula]
                existing.nome_completo = nome
                existing.setor_trabalho = setor
                existing.eh_passageiro = eh_pass
                existing.eh_motorista = eh_mot
                if not eh_mot:
                    existing.hash_pin_motorista = None
                if acao == "REATIVAR":
                    existing.ativo = True
                existing.atualizado_em = now

        repository.add_evento(
            db,
            entidade_tipo="PESSOA",
            entidade_id=None,
            tipo_evento="PESSOA_IMPORTADA",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "total_linhas": len(normalized_rows),
                "criados": a_criar,
                "atualizados": a_atualizar,
                "reativados": a_reativar,
            },
        )
        db.commit()
        return OnibusPessoaCsvImportResponse(
            confirmado=True,
            total_linhas=len(normalized_rows),
            a_criar=a_criar,
            a_atualizar=a_atualizar,
            a_reativar=a_reativar,
            erros=0,
            itens=results,
        )
    except ConflictError, NotFoundError, PermissionDeniedError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Conflito de matrícula durante a importação CSV.") from exc
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Biometria Facial e Termo LGPD
# ---------------------------------------------------------------------------


def ensure_expected_model_version(versao_modelo: str) -> str:
    """Rejeita payloads cujo ``versao_modelo`` divirja da versão ativa configurada no backend."""
    expected = get_settings().onibus_versao_modelo_facial
    if versao_modelo != expected:
        raise APIError(
            status_code=422,
            code="modelo_facial_incompativel",
            message=(
                f"Versão do modelo facial incompatível ({versao_modelo}). "
                f"Atualize a página para usar {expected}."
            ),
        )
    return expected


def _ensure_expected_model_version(versao_modelo: str) -> str:
    """Alias interno preservado para compatibilidade com chamadas administrativas."""
    return ensure_expected_model_version(versao_modelo)


def find_duplicate_face_owner(
    db: Session,
    *,
    vectors: Sequence[Sequence[float]],
    expected_version: str,
    threshold: float,
    biometry_key: bytes,
    exclude_person_id: int | None = None,
) -> face_matching.FaceCandidate | None:
    """Verifica 1:N se ao menos 2 amostras já pertencem a outro colaborador ativo."""
    passenger_candidates = face_matching.load_active_candidates(
        db,
        role="PASSAGEIRO",
        expected_model_version=expected_version,
        biometry_key=biometry_key,
    )
    driver_candidates = face_matching.load_active_candidates(
        db,
        role="MOTORISTA",
        expected_model_version=expected_version,
        biometry_key=biometry_key,
    )
    merged: dict[int, face_matching.FaceCandidate] = {}
    for cand in (*passenger_candidates, *driver_candidates):
        if exclude_person_id is not None and cand.id_pessoa == exclude_person_id:
            continue
        merged.setdefault(cand.id_pessoa, cand)

    all_candidates = list(merged.values())
    if not all_candidates:
        return None

    hits_by_person: dict[int, int] = {}
    for vector in vectors:
        res = face_matching.match_single_reading(
            vector,
            all_candidates,
            threshold=threshold,
            margin=0.0,
        )
        if (
            res.best_candidate is not None
            and res.best_distance is not None
            and res.best_distance <= threshold
        ):
            pid = res.best_candidate.id_pessoa
            hits_by_person[pid] = hits_by_person.get(pid, 0) + 1
            if hits_by_person[pid] >= 2:
                return res.best_candidate
    return None


def build_encrypted_templates(
    *,
    id_pessoa: int,
    vectors: Sequence[Sequence[float]],
    scores: Sequence[Decimal],
    versao_modelo: str,
    biometry_key: bytes,
    criado_por: int,
    now: datetime,
) -> list[OnibusTemplateFacial]:
    """Criptografa vetores em AES-256-GCM e devolve linhas prontas de ``OnibusTemplateFacial``."""
    try:
        return [
            OnibusTemplateFacial(
                id_pessoa=id_pessoa,
                vetor=encrypt_face_vector(vector, biometry_key),
                versao_modelo=versao_modelo,
                qualidade=score,
                criado_por=criado_por,
                criado_em=now,
            )
            for vector, score in zip(vectors, scores, strict=True)
        ]
    except CryptoError as exc:
        raise APIError(
            status_code=422,
            code="vetor_facial_invalido",
            message=str(exc),
        ) from exc


def resolve_enrollment_vectors(
    *,
    imagens_base64: Sequence[str] | None,
    vetores: Sequence[Sequence[float]] | None,
    qualidade: Sequence[Decimal] | None,
) -> tuple[list[list[float]], list[Decimal]]:
    """Extrai (via ONNX em RAM) ou normaliza 3 a 5 vetores e valida auto-consistência.

    Usado tanto pelo Portal RH quanto pelos cadastros online e offline do terminal,
    garantindo que nenhuma foto de cadastro seja gravada em disco e que todas as poses
    capturadas pertençam ao mesmo rosto antes de persistir no banco.
    """
    if imagens_base64 is not None:
        if not (3 <= len(imagens_base64) <= 5):
            raise APIError(
                status_code=422,
                code="extracao_facial_falhou",
                message="Informe entre 3 e 5 imagens faciais para o cadastro.",
            )
        if qualidade is not None and len(qualidade) != len(imagens_base64):
            raise APIError(
                status_code=422,
                code="vetor_facial_invalido",
                message="A lista de qualidade deve ter o mesmo tamanho da lista de imagens.",
            )
        extracted: list[face_extractor.ExtractedFace] = []
        try:
            for img_b64 in imagens_base64:
                extracted.append(face_extractor.extract_face_embedding_from_base64(img_b64))
        except face_extractor.FaceExtractionError as exc:
            raise APIError(
                status_code=422,
                code="extracao_facial_falhou",
                message=str(exc),
            ) from exc
        vectors = [list(item.vector) for item in extracted]
        scores = (
            list(qualidade)
            if qualidade is not None
            else [Decimal(f"{item.score:.3f}") for item in extracted]
        )
    elif vetores is not None:
        if not (3 <= len(vetores) <= 5) or qualidade is None or len(qualidade) != len(vetores):
            raise APIError(
                status_code=422,
                code="vetor_facial_invalido",
                message="Informe entre 3 e 5 vetores faciais com suas respectivas qualidades.",
            )
        vectors = [list(vec) for vec in vetores]
        scores = list(qualidade)
    else:
        raise APIError(
            status_code=422,
            code="biometria_ausente",
            message="Informe imagens_base64 ou vetores faciais para o cadastro.",
        )

    try:
        face_matching.validate_enrollment_self_consistency(vectors)
    except ValueError as exc:
        raise APIError(
            status_code=422,
            code="amostras_faciais_divergentes",
            message=str(exc),
        ) from exc

    return vectors, scores


def resolve_reading_vectors(
    *,
    imagens_base64: Sequence[str] | None,
    leituras: Sequence[Sequence[float]] | None,
) -> list[list[float]]:
    """Extrai (via ONNX em RAM) ou normaliza exatamente 2 leituras faciais consecutivas."""
    if imagens_base64 is not None:
        if len(imagens_base64) != 2:
            raise APIError(
                status_code=422,
                code="extracao_facial_falhou",
                message="São necessárias exatamente 2 imagens faciais para reconhecimento.",
            )
        vectors: list[list[float]] = []
        try:
            for img_b64 in imagens_base64:
                extracted = face_extractor.extract_face_embedding_from_base64(img_b64)
                vectors.append(list(extracted.vector))
        except face_extractor.FaceExtractionError as exc:
            raise APIError(
                status_code=422,
                code="extracao_facial_falhou",
                message=str(exc),
            ) from exc
        return vectors

    if leituras is not None:
        if len(leituras) != 2:
            raise APIError(
                status_code=422,
                code="vetor_facial_invalido",
                message="São necessárias exatamente 2 leituras faciais para reconhecimento.",
            )
        return [list(vec) for vec in leituras]

    raise APIError(
        status_code=422,
        code="leitura_facial_ausente",
        message="Informe 2 imagens faciais ou 2 leituras para reconhecimento.",
    )


def upsert_biometria(
    db: Session,
    *,
    id_pessoa: int,
    payload: OnibusBiometriaUpsertRequest,
    access: AuthorizationContext,
) -> OnibusPessoaResponse:
    """Salva 3 a 5 vetores criptografados (AES-256-GCM) e a ciência do termo LGPD."""
    try:
        _require_onibus_scope(db, access)
        expected_version = ensure_expected_model_version(payload.versao_modelo)

        pessoa = repository.get_pessoa(db, id_pessoa)
        if pessoa is None:
            raise NotFoundError("Colaborador não encontrado.")
        if not pessoa.ativo:
            raise ConflictError("Não é possível cadastrar biometria para pessoa inativa.")

        vectors, scores = resolve_enrollment_vectors(
            imagens_base64=payload.imagens_base64,
            vetores=payload.vetores,
            qualidade=payload.qualidade,
        )

        settings = get_settings()
        key = settings.onibus_biometria_key_bytes
        duplicate = find_duplicate_face_owner(
            db,
            vectors=vectors,
            expected_version=expected_version,
            threshold=settings.onibus_limiar_facial,
            biometry_key=key,
            exclude_person_id=pessoa.id_pessoa,
        )
        if duplicate is not None:
            raise APIError(
                status_code=409,
                code="biometria_duplicada",
                message=(
                    f"Este rosto já está cadastrado para {duplicate.nome_completo} "
                    f"({duplicate.matricula}). Não é permitido duplicar biometria."
                ),
            )

        now = _now()
        encrypted_rows = build_encrypted_templates(
            id_pessoa=pessoa.id_pessoa,
            vectors=vectors,
            scores=scores,
            versao_modelo=expected_version,
            biometry_key=key,
            criado_por=access.id_usuario,
            now=now,
        )

        removed = repository.delete_templates_for_pessoa(db, pessoa.id_pessoa)
        repository.add_templates(db, encrypted_rows)

        pessoa.biometria_situacao = "CADASTRADA"
        pessoa.termo_lgpd_versao = payload.termo_lgpd_versao
        pessoa.termo_lgpd_registrado_em = now
        pessoa.atualizado_em = now

        repository.add_evento(
            db,
            entidade_tipo="PESSOA",
            entidade_id=pessoa.id_pessoa,
            tipo_evento="BIOMETRIA_CADASTRADA",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "quantidade_vetores": len(encrypted_rows),
                "templates_substituidos": removed,
                "versao_modelo": payload.versao_modelo,
                "termo_lgpd_versao": payload.termo_lgpd_versao,
                "origem_extracao": (
                    "SERVIDOR_ONNX" if payload.imagens_base64 is not None else "VETOR_DIRETO"
                ),
            },
        )
        db.commit()

        rota = (
            repository.get_rota(db, pessoa.id_rota_habitual)
            if pessoa.id_rota_habitual is not None
            else None
        )
        return _pessoa_response(
            pessoa,
            nome_rota_habitual=rota.nome if rota else None,
            quantidade_templates=len(encrypted_rows),
        )
    except APIError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def delete_biometria(
    db: Session,
    *,
    id_pessoa: int,
    access: AuthorizationContext,
) -> OnibusPessoaResponse:
    """Exclui fisicamente todos os vetores faciais da pessoa (LGPD / pedido do titular)."""
    try:
        _require_onibus_scope(db, access)
        pessoa = repository.get_pessoa(db, id_pessoa)
        if pessoa is None:
            raise NotFoundError("Colaborador não encontrado.")

        now = _now()
        removed = repository.delete_templates_for_pessoa(db, pessoa.id_pessoa)
        pessoa.biometria_situacao = "PENDENTE"
        pessoa.atualizado_em = now

        repository.add_evento(
            db,
            entidade_tipo="PESSOA",
            entidade_id=pessoa.id_pessoa,
            tipo_evento="BIOMETRIA_EXCLUIDA",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "motivo": "EXCLUSAO_SOLICITADA",
                "templates_removidos": removed,
            },
        )
        db.commit()

        rota = (
            repository.get_rota(db, pessoa.id_rota_habitual)
            if pessoa.id_rota_habitual is not None
            else None
        )
        return _pessoa_response(
            pessoa,
            nome_rota_habitual=rota.nome if rota else None,
            quantidade_templates=0,
        )
    except APIError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def refuse_biometria(
    db: Session,
    *,
    id_pessoa: int,
    payload: OnibusBiometriaRecusaRequest,
    access: AuthorizationContext,
) -> OnibusPessoaResponse:
    """Registra recusa formal da biometria (apaga vetores e libera fluxo manual pela supervisão)."""
    try:
        _require_onibus_scope(db, access)
        pessoa = repository.get_pessoa(db, id_pessoa)
        if pessoa is None:
            raise NotFoundError("Colaborador não encontrado.")
        if not pessoa.ativo:
            raise ConflictError("Não é possível registrar recusa para pessoa inativa.")

        now = _now()
        removed = repository.delete_templates_for_pessoa(db, pessoa.id_pessoa)
        pessoa.biometria_situacao = "RECUSADA"
        pessoa.termo_lgpd_versao = payload.termo_lgpd_versao
        pessoa.termo_lgpd_registrado_em = now
        pessoa.atualizado_em = now

        repository.add_evento(
            db,
            entidade_tipo="PESSOA",
            entidade_id=pessoa.id_pessoa,
            tipo_evento="BIOMETRIA_RECUSADA",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "termo_lgpd_versao": payload.termo_lgpd_versao,
                "templates_removidos": removed,
            },
        )
        db.commit()

        rota = (
            repository.get_rota(db, pessoa.id_rota_habitual)
            if pessoa.id_rota_habitual is not None
            else None
        )
        return _pessoa_response(
            pessoa,
            nome_rota_habitual=rota.nome if rota else None,
            quantidade_templates=0,
        )
    except APIError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc


def test_biometria(
    db: Session,
    *,
    id_pessoa: int,
    payload: OnibusBiometriaTesteRequest,
    access: AuthorizationContext,
) -> OnibusBiometriaTesteResponse:
    """Executa teste real 1:N após o cadastro facial no Portal, sem gravar embarque."""
    try:
        _require_onibus_scope(db, access)
        expected_version = _ensure_expected_model_version(payload.versao_modelo)

        pessoa = repository.get_pessoa(db, id_pessoa)
        if pessoa is None:
            raise NotFoundError("Colaborador não encontrado.")
        if not pessoa.ativo:
            raise ConflictError("Pessoa inativa não pode ser testada no reconhecimento.")
        if pessoa.biometria_situacao != "CADASTRADA":
            raise ConflictError("Cadastre os vetores faciais antes de executar o teste.")

        readings = resolve_reading_vectors(
            imagens_base64=payload.imagens_base64,
            leituras=payload.leituras,
        )

        settings = get_settings()
        role: face_matching.FaceRole = "PASSAGEIRO" if pessoa.eh_passageiro else "MOTORISTA"
        candidates = face_matching.load_active_candidates(
            db,
            role=role,
            expected_model_version=expected_version,
            biometry_key=settings.onibus_biometria_key_bytes,
        )
        match = face_matching.match_two_readings(
            readings,
            candidates,
            threshold=settings.onibus_limiar_facial,
            margin=settings.onibus_margem_facial,
        )

        corresponde = (
            match.status == "RECONHECIDO"
            and match.pessoa is not None
            and match.pessoa.id_pessoa == pessoa.id_pessoa
        )
        if corresponde:
            mensagem = f"Reconhecimento confirmado para {pessoa.nome_completo}."
        elif match.status == "RECONHECIDO" and match.pessoa is not None:
            mensagem = (
                f"A câmera reconheceu outra pessoa ({match.pessoa.nome_completo}). "
                "Recadastre com melhor iluminação e ângulos variados."
            )
        elif match.status == "AMBIGUO":
            mensagem = (
                "Resultado ambíguo com outro cadastro próximo. "
                "Tente novamente ou recadastre as 3 poses guiadas."
            )
        elif match.status == "LEITURAS_DIVERGENTES":
            mensagem = (
                "As duas leituras consecutivas divergiram. "
                "Mantenha o rosto firme e tente novamente."
            )
        else:
            mensagem = "Rosto não reconhecido dentro do limiar. Melhore a iluminação ou recadastre."

        return OnibusBiometriaTesteResponse(
            reconhecido=match.status == "RECONHECIDO",
            corresponde_a_pessoa=corresponde,
            status=match.status,
            distancia_melhor=(
                round(match.distancia_melhor, 4) if match.distancia_melhor is not None else None
            ),
            distancia_segunda=(
                round(match.distancia_segunda, 4) if match.distancia_segunda is not None else None
            ),
            nome_reconhecido=match.pessoa.nome_completo if match.pessoa is not None else None,
            mensagem=mensagem,
        )
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _database_unavailable(db, exc) from exc
