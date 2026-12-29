"""Links mágicos de gestores: emissão revogável pelo RH e autocadastro facial simplificado.

Separa claramente duas superfícies de acesso sem misturar autenticação humana com tokens:
- **Administração (Portal RH):** cria, lista, revoga e regenera links mágicos ligados
  a um gestor e setor padrão, salvando apenas o digest SHA-256 no banco;
- **Página dedicada do gestor (``X-Convite-Token``):** entrega contexto mínimo (sem expor
  cadastros existentes) e grava colaborador + 3..5 vetores faciais em transação atômica,
  com trava 1:N contra duplicidade facial e atribuição de auditoria ao RH emissor.
"""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime, timedelta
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
from app.modules.access_control.service import AuthorizationContext

from . import repository, service
from .crypto import generate_terminal_token, hash_secret_sha256
from .models import OnibusConviteGestor, OnibusPessoa
from .schemas import (
    OnibusCadastroGestorContextResponse,
    OnibusCadastroGestorPessoaRequest,
    OnibusCadastroGestorPessoaResponse,
    OnibusConviteGestorCreate,
    OnibusConviteGestorEmitidoResponse,
    OnibusConviteGestorResponse,
    OnibusTerminalRotaItem,
)

DEFAULT_GESTOR_LGPD_VERSION = "v1.0"
_GESTOR_CADASTRO_PREFIX = "/onibus/cadastro"

_convite_limiter = service.InMemoryWindowLimiter()
_convite_conflict_limiter = service.InMemoryWindowLimiter()


def reset_rate_limiters() -> None:
    """Limpa contadores em memória do validador de tokens (uso em testes automatizados)."""
    _convite_limiter.reset_all()
    _convite_conflict_limiter.reset_all()


def _now() -> datetime:
    """Retorna timestamp UTC atual sem tzinfo para persistência em colunas DATETIME."""
    return datetime.now(UTC).replace(tzinfo=None)


def _db_unavailable(db: Session, _exc: SQLAlchemyError) -> ServiceUnavailableError:
    """Executa rollback seguro e devolve HTTP 503 em indisponibilidade de banco."""
    db.rollback()
    return ServiceUnavailableError(
        "Não foi possível acessar os dados dos links de gestores no momento."
    )


def _require_table_available(db: Session) -> None:
    """Garante erro 503 amigável se a migration ainda não tiver sido aplicada ao ambiente."""
    if not repository.is_convite_gestor_table_available(db):
        raise ServiceUnavailableError(
            "A tabela de links para gestores ainda não foi criada no banco. "
            "Aplique a migration pendente antes de usar este recurso."
        )


def _build_relative_link(raw_token: str) -> str:
    """Monta o caminho relativo compartilhável do link mágico do gestor."""
    return f"{_GESTOR_CADASTRO_PREFIX}?t={raw_token}"


def _convite_response(
    convite: OnibusConviteGestor,
    *,
    nome_rota_padrao: str | None,
    criado_por_nome: str | None,
) -> OnibusConviteGestorResponse:
    """Converte a entidade ORM do convite para DTO de leitura sem expor hash/token."""
    return OnibusConviteGestorResponse(
        id_convite=convite.id_convite,
        codigo_convite=UUID(convite.codigo_convite),
        nome_gestor=convite.nome_gestor,
        setor_trabalho=convite.setor_trabalho,
        id_rota_padrao=convite.id_rota_padrao,
        nome_rota_padrao=nome_rota_padrao,
        ativo=convite.ativo,
        expira_em=convite.expira_em,
        revogado_em=convite.revogado_em,
        ultimo_uso_em=convite.ultimo_uso_em,
        total_cadastros=convite.total_cadastros,
        criado_por_nome=criado_por_nome,
        criado_em=convite.criado_em,
        atualizado_em=convite.atualizado_em,
    )


def _is_convite_valid(convite: OnibusConviteGestor | None, *, now: datetime) -> bool:
    """Confere estado ativo, ausência de revogação e validade temporal do convite."""
    if convite is None or not convite.ativo or convite.revogado_em is not None:
        return False
    if convite.expira_em is not None and convite.expira_em <= now:
        return False
    return True


def _validate_default_route(db: Session, id_rota: int | None) -> str | None:
    """Valida se a rota sugerida existe e está ativa, devolvendo seu nome."""
    if id_rota is None:
        return None
    rota = repository.get_rota(db, id_rota)
    if rota is None:
        raise NotFoundError("Rota padrão selecionada não encontrada.")
    if not rota.ativo:
        raise ConflictError("A rota padrão selecionada está inativa.")
    return rota.nome


# ---------------------------------------------------------------------------
# Gestão pelo Portal RH (ONIBUS:VER / ONIBUS:ADMINISTRAR)
# ---------------------------------------------------------------------------


def list_convites_gestor(
    db: Session,
    *,
    access: AuthorizationContext,
    ativo: bool | None = None,
) -> list[OnibusConviteGestorResponse]:
    """Lista links mágicos emitidos para gestores com metadados de uso e revogação."""
    try:
        service.require_onibus_scope(db, access)
        _require_table_available(db)
        rows = repository.list_convites_gestor(db, ativo=ativo)
        rota_ids = list({row.id_rota_padrao for row in rows if row.id_rota_padrao is not None})
        user_ids = list({row.criado_por for row in rows})
        rotas_by_id = repository.list_rotas_by_ids(db, rota_ids)
        users_by_id = repository.list_usuarios_nomes_by_ids(db, user_ids)
        return [
            _convite_response(
                row,
                nome_rota_padrao=(
                    rotas_by_id[row.id_rota_padrao].nome
                    if row.id_rota_padrao in rotas_by_id
                    else None
                ),
                criado_por_nome=users_by_id.get(row.criado_por),
            )
            for row in rows
        ]
    except ConflictError, NotFoundError, PermissionDeniedError, ServiceUnavailableError:
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


def create_convite_gestor(
    db: Session,
    *,
    payload: OnibusConviteGestorCreate,
    access: AuthorizationContext,
) -> OnibusConviteGestorEmitidoResponse:
    """Emite novo link mágico para gestor salvando apenas SHA-256 no banco."""
    try:
        service.require_onibus_scope(db, access)
        _require_table_available(db)
        rota_nome = _validate_default_route(db, payload.id_rota_padrao)

        now = _now()
        expira_em = (
            now + timedelta(days=payload.expira_em_dias)
            if payload.expira_em_dias is not None
            else None
        )
        raw_token = generate_terminal_token()
        convite = repository.add_convite_gestor(
            db,
            OnibusConviteGestor(
                codigo_convite=str(uuid4()),
                nome_gestor=payload.nome_gestor,
                setor_trabalho=payload.setor_trabalho,
                id_rota_padrao=payload.id_rota_padrao,
                hash_token=hash_secret_sha256(raw_token),
                ativo=True,
                expira_em=expira_em,
                revogado_em=None,
                ultimo_uso_em=None,
                total_cadastros=0,
                criado_por=access.id_usuario,
                criado_em=now,
                atualizado_em=now,
            ),
        )
        repository.add_evento(
            db,
            entidade_tipo="TERMINAL",
            entidade_id=None,
            tipo_evento="CONVITE_GESTOR_CRIADO",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "id_convite": convite.id_convite,
                "codigo_convite": convite.codigo_convite,
                "nome_gestor": convite.nome_gestor,
                "setor_trabalho": convite.setor_trabalho,
                "expira_em": expira_em.isoformat() if expira_em is not None else None,
            },
        )
        db.commit()
        criado_por_nome = repository.get_usuario_nome_by_id(db, access.id_usuario)
        return OnibusConviteGestorEmitidoResponse(
            convite=_convite_response(
                convite,
                nome_rota_padrao=rota_nome,
                criado_por_nome=criado_por_nome,
            ),
            token_acesso=raw_token,
            caminho_relativo=_build_relative_link(raw_token),
        )
    except ConflictError, NotFoundError, PermissionDeniedError, ServiceUnavailableError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Conflito ao gerar token do link. Tente novamente.") from exc
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


def revoke_convite_gestor(
    db: Session,
    *,
    id_convite: int,
    access: AuthorizationContext,
) -> OnibusConviteGestorResponse:
    """Revoga imediatamente um link de gestor preservando todos os cadastros já realizados."""
    try:
        service.require_onibus_scope(db, access)
        _require_table_available(db)
        convite = repository.get_convite_gestor(db, id_convite)
        if convite is None:
            raise NotFoundError("Link de gestor não encontrado.")
        if not convite.ativo or convite.revogado_em is not None:
            raise ConflictError("Este link de gestor já está desativado.")

        now = _now()
        convite.ativo = False
        convite.revogado_em = now
        convite.atualizado_em = now
        repository.add_evento(
            db,
            entidade_tipo="TERMINAL",
            entidade_id=None,
            tipo_evento="CONVITE_GESTOR_REVOGADO",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "id_convite": convite.id_convite,
                "codigo_convite": convite.codigo_convite,
                "nome_gestor": convite.nome_gestor,
            },
        )
        db.commit()

        rota = (
            repository.get_rota(db, convite.id_rota_padrao)
            if convite.id_rota_padrao is not None
            else None
        )
        criado_por_nome = repository.get_usuario_nome_by_id(db, convite.criado_por)
        return _convite_response(
            convite,
            nome_rota_padrao=rota.nome if rota else None,
            criado_por_nome=criado_por_nome,
        )
    except ConflictError, NotFoundError, PermissionDeniedError, ServiceUnavailableError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


def regenerate_convite_gestor(
    db: Session,
    *,
    id_convite: int,
    access: AuthorizationContext,
) -> OnibusConviteGestorEmitidoResponse:
    """Invalida o token anterior e gera um novo link ativo preservando o histórico de contagens."""
    try:
        service.require_onibus_scope(db, access)
        _require_table_available(db)
        convite = repository.get_convite_gestor(db, id_convite)
        if convite is None:
            raise NotFoundError("Link de gestor não encontrado.")

        now = _now()
        raw_token = generate_terminal_token()
        convite.hash_token = hash_secret_sha256(raw_token)
        convite.ativo = True
        convite.revogado_em = None
        if convite.expira_em is not None and convite.expira_em <= now:
            convite.expira_em = None
        convite.atualizado_em = now

        repository.add_evento(
            db,
            entidade_tipo="TERMINAL",
            entidade_id=None,
            tipo_evento="CONVITE_GESTOR_REGENERADO",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "id_convite": convite.id_convite,
                "codigo_convite": convite.codigo_convite,
                "nome_gestor": convite.nome_gestor,
            },
        )
        db.commit()

        rota = (
            repository.get_rota(db, convite.id_rota_padrao)
            if convite.id_rota_padrao is not None
            else None
        )
        criado_por_nome = repository.get_usuario_nome_by_id(db, convite.criado_por)
        return OnibusConviteGestorEmitidoResponse(
            convite=_convite_response(
                convite,
                nome_rota_padrao=rota.nome if rota else None,
                criado_por_nome=criado_por_nome,
            ),
            token_acesso=raw_token,
            caminho_relativo=_build_relative_link(raw_token),
        )
    except ConflictError, NotFoundError, PermissionDeniedError, ServiceUnavailableError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Conflito ao regenerar token do link. Tente novamente.") from exc
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Superfície Dedicada do Gestor (X-Convite-Token)
# ---------------------------------------------------------------------------


def authenticate_convite_gestor(
    db: Session,
    *,
    raw_token: str | None,
    client_ip: str,
) -> OnibusConviteGestor:
    """Autentica o link mágico via ``X-Convite-Token`` com rate limit contra força bruta."""
    settings = get_settings()
    rate_key = hashlib.sha256(f"convite\x00{client_ip}".encode("utf-8")).hexdigest()
    retry = _convite_limiter.retry_after(
        rate_key,
        max_attempts=settings.login_rate_limit_attempts * 3,
        window_seconds=settings.login_rate_limit_window_seconds,
    )
    if retry is not None:
        raise APIError(
            status_code=429,
            code="too_many_requests",
            message=f"Muitas tentativas inválidas de acesso. Aguarde {retry} segundos.",
        )

    cleaned = raw_token.strip() if raw_token else ""
    if len(cleaned) < 20:
        _convite_limiter.record_failure(
            rate_key,
            window_seconds=settings.login_rate_limit_window_seconds,
        )
        raise APIError(
            status_code=401,
            code="convite_gestor_invalido",
            message="Link de cadastro inválido ou incompleto. Solicite um novo link ao RH.",
        )

    try:
        _require_table_available(db)
        convite = repository.get_convite_gestor_by_hash(db, hash_secret_sha256(cleaned))
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc

    if not _is_convite_valid(convite, now=_now()):
        _convite_limiter.record_failure(
            rate_key,
            window_seconds=settings.login_rate_limit_window_seconds,
        )
        raise APIError(
            status_code=401,
            code="convite_gestor_invalido",
            message="Este link de cadastro foi encerrado ou expirou. Solicite um novo link ao RH.",
        )

    # Não zera falhas por IP em sucesso para evitar reset por NAT compartilhado.
    assert convite is not None
    return convite


def get_cadastro_gestor_contexto(
    db: Session,
    *,
    convite: OnibusConviteGestor,
) -> OnibusCadastroGestorContextResponse:
    """Devolve setor travado (se configurado), rotas ativas e parâmetros biométricos."""
    try:
        settings = get_settings()
        rotas_ativas = repository.list_rotas(db, ativo=True)
        default_route = next(
            (r for r in rotas_ativas if r.id_rota == convite.id_rota_padrao),
            None,
        )
        return OnibusCadastroGestorContextResponse(
            nome_gestor=convite.nome_gestor,
            setor_trabalho=convite.setor_trabalho,
            setor_travado=bool(convite.setor_trabalho),
            id_rota_padrao=default_route.id_rota if default_route else None,
            nome_rota_padrao=default_route.nome if default_route else None,
            expira_em=convite.expira_em,
            rotas=[
                OnibusTerminalRotaItem(
                    id_rota=r.id_rota,
                    nome=r.nome,
                    sentido_padrao=r.sentido_padrao,  # type: ignore[arg-type]
                    horario_previsto=r.horario_previsto,
                    distancia_km=r.distancia_km,
                    pontos=r.pontos,
                )
                for r in rotas_ativas
            ],
            versao_modelo_facial=settings.onibus_versao_modelo_facial,
            termo_lgpd_versao_padrao=DEFAULT_GESTOR_LGPD_VERSION,
        )
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


def register_cadastro_gestor_pessoa(
    db: Session,
    *,
    convite: OnibusConviteGestor,
    payload: OnibusCadastroGestorPessoaRequest,
) -> OnibusCadastroGestorPessoaResponse:
    """Cadastra colaborador + biometria (3..5 poses) em transação única e auditada."""
    try:
        now = _now()
        if not _is_convite_valid(convite, now=now):
            raise APIError(
                status_code=401,
                code="convite_gestor_invalido",
                message=(
                    "Este link de cadastro foi encerrado ou expirou. "
                    "Solicite um novo link ao RH."
                ),
            )

        settings = get_settings()
        conflict_key = hashlib.sha256(
            f"convite-submit\x00{convite.id_convite}".encode("utf-8")
        ).hexdigest()
        retry = _convite_conflict_limiter.retry_after(
            conflict_key,
            max_attempts=settings.login_rate_limit_attempts * 3,
            window_seconds=settings.login_rate_limit_window_seconds,
        )
        if retry is not None:
            raise APIError(
                status_code=429,
                code="too_many_requests",
                message=(
                    f"Muitas tentativas com conflito neste link. Aguarde {retry} segundos "
                    "ou acione o RH."
                ),
            )

        expected_version = service.ensure_expected_model_version(payload.versao_modelo)

        # Quando o link do RH define o setor do gestor, trava esse setor contra erros de digitação.
        resolved_setor = convite.setor_trabalho or payload.setor_trabalho
        resolved_rota_id = (
            payload.id_rota_habitual
            if payload.id_rota_habitual is not None
            else convite.id_rota_padrao
        )

        rota_nome: str | None = None
        if resolved_rota_id is not None:
            rota = repository.get_rota(db, resolved_rota_id)
            if rota is None:
                raise NotFoundError("Rota selecionada não encontrada.")
            if not rota.ativo:
                raise ConflictError("A rota selecionada foi inativada. Escolha outra rota.")
            rota_nome = rota.nome

        if payload.matricula is not None:
            existing = repository.get_pessoa_by_matricula(db, payload.matricula)
            if existing is not None:
                _convite_conflict_limiter.record_failure(
                    conflict_key,
                    window_seconds=settings.login_rate_limit_window_seconds,
                )
                raise ConflictError(
                    "A matrícula informada já existe no sistema. "
                    "Procure o RH ou deixe a matrícula em branco."
                )

        vectors, scores = service.resolve_enrollment_vectors(
            imagens_base64=payload.imagens_base64,
            vetores=payload.vetores,
            qualidade=payload.qualidade,
        )
        key = settings.onibus_biometria_key_bytes
        duplicate = service.find_duplicate_face_owner(
            db,
            vectors=vectors,
            expected_version=expected_version,
            threshold=settings.onibus_limiar_facial,
            biometry_key=key,
        )
        if duplicate is not None:
            _convite_conflict_limiter.record_failure(
                conflict_key,
                window_seconds=settings.login_rate_limit_window_seconds,
            )
            raise APIError(
                status_code=409,
                code="biometria_duplicada",
                message=(
                    f"Este rosto já está cadastrado para {duplicate.nome_completo}. "
                    "Não é necessário cadastrar novamente."
                ),
            )

        # Captura escalares do convite antes do loop para resistir a eventuais rollbacks no retry.
        convite_id = convite.id_convite
        convite_codigo = convite.codigo_convite
        convite_nome_gestor = convite.nome_gestor
        convite_criado_por = convite.criado_por
        max_attempts = 3 if payload.matricula is None else 1

        for attempt in range(1, max_attempts + 1):
            matricula = (
                payload.matricula
                if payload.matricula is not None
                else repository.generate_next_auto_matricula(db)
            )
            try:
                pessoa = repository.add_pessoa(
                    db,
                    OnibusPessoa(
                        codigo_pessoa=str(uuid4()),
                        nome_completo=payload.nome_completo,
                        matricula=matricula,
                        setor_trabalho=resolved_setor,
                        eh_passageiro=True,
                        eh_motorista=False,
                        hash_pin_motorista=None,
                        id_rota_habitual=resolved_rota_id,
                        biometria_situacao="CADASTRADA",
                        termo_lgpd_versao=payload.termo_lgpd_versao,
                        termo_lgpd_registrado_em=now,
                        ativo=True,
                        criado_por=convite_criado_por,
                        criado_em=now,
                        atualizado_em=now,
                    ),
                )
                templates = service.build_encrypted_templates(
                    id_pessoa=pessoa.id_pessoa,
                    vectors=vectors,
                    scores=scores,
                    versao_modelo=expected_version,
                    biometry_key=key,
                    criado_por=convite_criado_por,
                    now=now,
                )
                repository.add_templates(db, templates)
                repository.register_convite_gestor_usage(db, id_convite=convite_id, now=now)
                repository.add_evento(
                    db,
                    entidade_tipo="PESSOA",
                    entidade_id=pessoa.id_pessoa,
                    tipo_evento="PESSOA_CADASTRADA_GESTOR",
                    id_usuario_ator=convite_criado_por,
                    id_terminal_ator=None,
                    ocorrido_em=now,
                    detalhes={
                        "origem": "LINK_GESTOR",
                        "id_convite": convite_id,
                        "codigo_convite": convite_codigo,
                        "nome_gestor": convite_nome_gestor,
                        "setor_trabalho": resolved_setor,
                        "matricula": matricula,
                        "id_rota_habitual": payload.id_rota_habitual,
                        "quantidade_vetores": len(templates),
                        "versao_modelo": expected_version,
                        "termo_lgpd_versao": payload.termo_lgpd_versao,
                        "origem_extracao": (
                            "SERVIDOR_ONNX"
                            if payload.imagens_base64 is not None
                            else "VETOR_DIRETO"
                        ),
                    },
                )
                db.commit()
                return OnibusCadastroGestorPessoaResponse(
                    id_pessoa=pessoa.id_pessoa,
                    codigo_pessoa=UUID(pessoa.codigo_pessoa),
                    nome_completo=pessoa.nome_completo,
                    matricula=pessoa.matricula,
                    setor_trabalho=pessoa.setor_trabalho,
                    id_rota_habitual=pessoa.id_rota_habitual,
                    nome_rota_habitual=rota_nome,
                    quantidade_templates=len(templates),
                    termo_lgpd_versao=payload.termo_lgpd_versao,
                )
            except IntegrityError as exc:
                db.rollback()
                if payload.matricula is None and attempt < max_attempts:
                    continue
                raise ConflictError(
                    "Já existe um cadastro com esta matrícula ou conflito momentâneo. "
                    "Tente novamente."
                ) from exc

        raise ConflictError("Conflito momentâneo ao gerar matrícula. Tente novamente.")
    except APIError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc
