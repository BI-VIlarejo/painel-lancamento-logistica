"""Operação do terminal fixo no ônibus: pareamento, viagens, embarques, evidências e sync offline.

Isola toda a superfície autenticada por ``X-Terminal-Token`` (sem cookie humano):
- Rate limiting em memória contra força bruta de pareamento e PINs;
- Tokens stateless HMAC com separação de domínio (motorista vs. PIN universal);
- Idempotência por ``chave_idempotencia`` em abertura de viagem, embarques e fila offline;
- Rotinas automáticas de fechamento de viagens (> 90 min) e purga LGPD de evidências (> 15 dias).
"""

from __future__ import annotations

import base64
import hashlib
import io
import re
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.exceptions import (
    APIError,
    AuthenticationError,
    ConflictError,
    NotFoundError,
    ServiceUnavailableError,
)
from app.core.security import hash_password, verify_password

from . import cobli_service, face_extractor, face_matching, repository, service
from .crypto import (
    CryptoError,
    DriverConfirmationPayload,
    InvalidDriverTokenError,
    create_driver_confirmation_token,
    create_universal_driver_register_token,
    encrypt_evidence_jpeg,
    generate_terminal_token,
    hash_secret_sha256,
    normalize_pairing_code,
    verify_driver_confirmation_token,
    verify_universal_driver_register_token,
)
from .models import (
    OnibusEmbarque,
    OnibusEvidencia,
    OnibusPessoa,
    OnibusTentativa,
    OnibusTerminal,
    OnibusViagem,
)
from .schemas import (
    OnibusTerminalABordoItem,
    OnibusTerminalBoardRequest,
    OnibusTerminalBoardResponse,
    OnibusTerminalCloseTripRequest,
    OnibusTerminalCloseTripResponse,
    OnibusTerminalConfigResponse,
    OnibusTerminalContextResponse,
    OnibusTerminalDriverConfirmResponse,
    OnibusTerminalDriverPinRequest,
    OnibusTerminalIdentifyDriverRequest,
    OnibusTerminalOpenTripRequest,
    OnibusTerminalPairRequest,
    OnibusTerminalPairResponse,
    OnibusTerminalRegisterDriverRequest,
    OnibusTerminalRegisterDriverResponse,
    OnibusTerminalRotaItem,
    OnibusTerminalSyncItem,
    OnibusTerminalSyncItemResult,
    OnibusTerminalSyncRequest,
    OnibusTerminalSyncResponse,
    OnibusTerminalUniversalPinAuthRequest,
    OnibusTerminalUniversalPinAuthResponse,
    OnibusTerminalViagemAberta,
)

MAX_EVIDENCE_JPEG_BYTES = 200_000
_BUSINESS_TZ = ZoneInfo("America/Sao_Paulo")
_DUMMY_PIN_HASH = hash_password("000000")
_PIN_RE = re.compile(r"^[0-9]{6,8}$")


_pairing_limiter = service.InMemoryWindowLimiter()
_pin_limiter = service.InMemoryWindowLimiter()


def reset_rate_limiters() -> None:
    """Limpa contadores em memória (uso exclusivo em testes automatizados)."""
    _pairing_limiter.reset_all()
    _pin_limiter.reset_all()


def _now() -> datetime:
    """Retorna timestamp UTC atual sem tzinfo."""
    return datetime.now(UTC).replace(tzinfo=None)


def to_naive_utc(dt: datetime) -> datetime:
    """Normaliza ``datetime`` com ou sem timezone para UTC ingênuo (padrão do banco)."""
    if dt.tzinfo is None:
        return dt
    return dt.astimezone(UTC).replace(tzinfo=None)


def _to_naive_utc(dt: datetime) -> datetime:
    """Alias interno para ``to_naive_utc``."""
    return to_naive_utc(dt)


def _format_brt_hhmm(dt_utc: datetime) -> str:
    """Formata timestamp UTC ingênuo em ``HH:MM`` no fuso comercial ``America/Sao_Paulo``."""
    return dt_utc.replace(tzinfo=UTC).astimezone(_BUSINESS_TZ).strftime("%H:%M")


def _limiter_hash(*parts: str) -> str:
    """Gera chave SHA-256 canônica para isolamento de buckets no rate limiter."""
    return hashlib.sha256("\x00".join(parts).encode("utf-8")).hexdigest()


def _db_unavailable(db: Session, _exc: SQLAlchemyError) -> ServiceUnavailableError:
    """Executa rollback seguro e devolve HTTP 503 em falhas de infraestrutura de banco."""
    db.rollback()
    return ServiceUnavailableError(
        "Não foi possível acessar os dados do terminal do ônibus no momento."
    )


def _ensure_model_version(versao_modelo: str) -> str:
    """Garante compatibilidade entre a versão biométrica enviada pelo terminal e a do servidor."""
    expected = get_settings().onibus_versao_modelo_facial
    if versao_modelo != expected:
        raise APIError(
            status_code=422,
            code="modelo_facial_incompativel",
            message=(
                f"Versão do modelo facial incompatível ({versao_modelo}). "
                f"Recarregue o terminal para atualizar para {expected}."
            ),
        )
    return expected


def _prepare_evidence_jpeg_from_image(image_b64: str) -> str | None:
    """Reaproveita uma captura facial base64 como JPEG de evidência <= 200 KB.

    Evita trafegar a foto em duplicidade na rede móvel quando o terminal envia
    ``imagens_base64`` sem um ``evidencia_jpeg`` separado. Se a imagem original já for
    JPEG dentro do limite de 200 KB, reaproveita-a sem recompressão; caso contrário,
    redimensiona em RAM para no máximo 640 px e recomprime como JPEG.
    """
    try:
        raw_bytes = face_extractor.decode_base64_image_bytes(image_b64)
    except face_extractor.FaceExtractionError:
        return None
    if raw_bytes.startswith(b"\xff\xd8\xff") and len(raw_bytes) <= MAX_EVIDENCE_JPEG_BYTES:
        return image_b64

    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            rgb = ImageOps.exif_transpose(img).convert("RGB")
            try:
                rgb.thumbnail((640, 640), Image.Resampling.LANCZOS)
                for quality in (78, 60, 45):
                    buf = io.BytesIO()
                    rgb.save(buf, format="JPEG", quality=quality, optimize=True)
                    encoded_bytes = buf.getvalue()
                    if 0 < len(encoded_bytes) <= MAX_EVIDENCE_JPEG_BYTES:
                        return base64.b64encode(encoded_bytes).decode("ascii")
            finally:
                rgb.close()
    except UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError:
        return None
    return None


def _decode_evidence_jpeg_bytes(evidencia_jpeg: str | None) -> bytes | None:
    """Valida e decodifica foto JPEG em base64 (magic bytes + limite 200 KB) sem gravar no banco."""
    if not evidencia_jpeg:
        return None
    raw_b64 = evidencia_jpeg.strip()
    if raw_b64.startswith("data:"):
        _, _, raw_b64 = raw_b64.partition(",")
    try:
        raw_bytes = base64.b64decode(raw_b64, validate=True)
    except Exception as exc:
        raise APIError(
            status_code=422,
            code="evidencia_invalida",
            message="Foto de evidência em base64 inválido.",
        ) from exc

    if len(raw_bytes) == 0 or len(raw_bytes) > MAX_EVIDENCE_JPEG_BYTES:
        raise APIError(
            status_code=422,
            code="evidencia_invalida",
            message="Foto de evidência deve ter entre 1 byte e 200 KB.",
        )
    if not raw_bytes.startswith(b"\xff\xd8\xff"):
        raise APIError(
            status_code=422,
            code="evidencia_invalida",
            message="Foto de evidência deve ser uma imagem JPEG válida.",
        )
    return raw_bytes


def _store_evidence_bytes(
    db: Session,
    *,
    terminal: OnibusTerminal,
    raw_bytes: bytes | None,
    capturada_em: datetime,
) -> int | None:
    """Criptografa JPEG já validado em AES-GCM e persiste em ``op_logistica_onibus_evidencia``."""
    if not raw_bytes:
        return None
    settings = get_settings()
    try:
        encrypted = encrypt_evidence_jpeg(raw_bytes, settings.onibus_biometria_key_bytes)
    except CryptoError as exc:
        raise APIError(
            status_code=422,
            code="evidencia_invalida",
            message=str(exc),
        ) from exc

    expira_em = capturada_em + timedelta(days=settings.onibus_evidencia_retencao_dias)
    evidencia = repository.add_evidencia(
        db,
        OnibusEvidencia(
            capturada_em=capturada_em,
            expira_em=expira_em,
            id_terminal=terminal.id_terminal,
            imagem=encrypted,
            tamanho_bytes=len(raw_bytes),
        ),
    )
    return evidencia.id_evidencia


# ---------------------------------------------------------------------------
# Fechamento automático (90 min) e Manutenção idempotente
# ---------------------------------------------------------------------------


def auto_close_expired_trips(db: Session, *, now: datetime | None = None) -> int:
    """Fecha automaticamente viagens abertas há mais de 90 min (Regra 5.8, idempotente)."""
    current = now or _now()
    timeout_min = get_settings().onibus_fechamento_automatico_min
    cutoff = current - timedelta(minutes=timeout_min)
    expired = repository.list_expired_open_viagens(db, cutoff_dt=cutoff)
    if not expired:
        return 0

    closed_count = 0
    for viagem in expired:
        close_at = viagem.iniciada_em + timedelta(minutes=timeout_min)
        max_emb = repository.get_max_embarque_em_for_viagem(db, viagem.id_viagem)
        if max_emb is not None and max_emb > close_at:
            close_at = max_emb
        viagem.encerrada_em = close_at
        viagem.encerrada_por = "SISTEMA"
        saidas = repository.close_open_embarques_for_viagem(
            db,
            id_viagem=viagem.id_viagem,
            saida_em=close_at,
            modo_saida="FIM_VIAGEM",
        )
        repository.add_evento(
            db,
            entidade_tipo="VIAGEM",
            entidade_id=viagem.id_viagem,
            tipo_evento="VIAGEM_ENCERRADA_SISTEMA",
            ocorrido_em=current,
            detalhes={
                "codigo_viagem": viagem.codigo_viagem,
                "encerrada_em": close_at.isoformat(),
                "saidas_automaticas": saidas,
                "limite_minutos": timeout_min,
            },
        )
        cobli_service.invalidate_trip_live_cache(viagem.id_viagem)
        closed_count += 1

    db.flush()
    return closed_count


def run_maintenance(db: Session, *, now: datetime | None = None) -> dict[str, int]:
    """Rotina idempotente: fecha viagens > 90m, limpa evidências > 15d e vence pendências > 24h."""
    try:
        current = now or _now()
        viagens_fechadas = auto_close_expired_trips(db, now=current)
        evidencias_removidas = repository.delete_expired_evidencias(db, now=current)
        pendencias_vencidas = repository.expire_old_pendencias(
            db,
            closed_before=current - timedelta(hours=24),
        )
        db.commit()
        trajetos_cobli = cobli_service.sync_pending_closed_trips_maintenance(db, now=current)
        return {
            "viagens_fechadas": viagens_fechadas,
            "evidencias_removidas": evidencias_removidas,
            "pendencias_vencidas": pendencias_vencidas,
            "trajetos_cobli_sincronizados": trajetos_cobli,
        }
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Autenticação do Terminal (Abordagem B — X-Terminal-Token)
# ---------------------------------------------------------------------------


def authenticate_terminal(db: Session, *, raw_token: str | None) -> OnibusTerminal:
    """Valida o cabeçalho X-Terminal-Token (hash SHA-256) e atualiza ultimo_contato_em (1x/min)."""
    if not raw_token or len(raw_token.strip()) < 20:
        raise APIError(
            status_code=401,
            code="terminal_nao_autorizado",
            message="Terminal não pareado ou credencial ausente.",
        )
    token_hash = hash_secret_sha256(raw_token.strip())
    try:
        terminal = repository.get_terminal_by_token_hash(db, token_hash)
        if terminal is None:
            raise APIError(
                status_code=401,
                code="terminal_nao_autorizado",
                message="Credencial do terminal inválida ou revogada.",
            )

        now = _now()
        if terminal.ultimo_contato_em is None or (now - terminal.ultimo_contato_em) >= timedelta(
            seconds=60
        ):
            terminal.ultimo_contato_em = now
            terminal.atualizado_em = now
            db.commit()
        return terminal
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


def pair_terminal(
    db: Session,
    *,
    payload: OnibusTerminalPairRequest,
    client_ip: str,
) -> OnibusTerminalPairResponse:
    """Troca o código de pareamento de 8 chars por um token opaco de 256 bits."""
    settings = get_settings()
    rate_key = _limiter_hash("pair", client_ip)
    retry = _pairing_limiter.retry_after(
        rate_key,
        max_attempts=settings.login_rate_limit_attempts,
        window_seconds=settings.login_rate_limit_window_seconds,
    )
    if retry is not None:
        raise APIError(
            status_code=429,
            code="too_many_requests",
            message=f"Muitas tentativas de pareamento. Tente novamente em {retry} segundos.",
        )

    try:
        compact_code = normalize_pairing_code(payload.codigo)
        if len(compact_code) < 6:
            _pairing_limiter.record_failure(
                rate_key,
                window_seconds=settings.login_rate_limit_window_seconds,
            )
            raise AuthenticationError("Código de pareamento inválido ou expirado.")

        terminal = repository.get_terminal_by_pairing_hash(db, hash_secret_sha256(compact_code))
        now = _now()
        if (
            terminal is None
            or not terminal.ativo
            or (terminal.pareamento_expira_em is not None and terminal.pareamento_expira_em < now)
        ):
            _pairing_limiter.record_failure(
                rate_key,
                window_seconds=settings.login_rate_limit_window_seconds,
            )
            raise AuthenticationError("Código de pareamento inválido ou expirado.")

        raw_token = generate_terminal_token()
        terminal.hash_token_terminal = hash_secret_sha256(raw_token)
        terminal.pareado_em = now
        terminal.token_revogado_em = None
        terminal.ultimo_contato_em = now
        if not settings.onibus_pairing_reusable:
            terminal.hash_codigo_pareamento = None
            terminal.pareamento_expira_em = None
        if payload.versao_modelo_facial:
            terminal.versao_modelo_facial = payload.versao_modelo_facial.strip()[:60]
        terminal.atualizado_em = now

        repository.add_evento(
            db,
            entidade_tipo="TERMINAL",
            entidade_id=terminal.id_terminal,
            tipo_evento="TERMINAL_PAREADO",
            id_terminal_ator=terminal.id_terminal,
            ocorrido_em=now,
            detalhes={
                "apelido": terminal.apelido,
                "id_veiculo": terminal.id_veiculo,
            },
        )
        db.commit()
        # Não zera falhas por IP em sucesso para evitar reset por NAT compartilhado.

        bus = repository.get_veiculo(db, terminal.id_veiculo) if terminal.id_veiculo else None
        return OnibusTerminalPairResponse(
            token_terminal=raw_token,
            id_terminal=terminal.id_terminal,
            codigo_terminal=UUID(terminal.codigo_terminal),
            apelido=terminal.apelido,
            id_veiculo=terminal.id_veiculo,
            nome_veiculo=bus.nome if bus else None,
        )
    except APIError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Contexto do Terminal
# ---------------------------------------------------------------------------


def _build_open_trip_summary(db: Session, viagem: OnibusViagem) -> OnibusTerminalViagemAberta:
    """Monta o resumo da viagem aberta (contadores a bordo, pendentes e prazo de 90 min)."""
    settings = get_settings()
    rota = repository.get_rota(db, viagem.id_rota) if viagem.id_rota else None
    motorista = repository.get_pessoa(db, viagem.id_pessoa_motorista)
    return OnibusTerminalViagemAberta(
        id_viagem=viagem.id_viagem,
        codigo_viagem=UUID(viagem.codigo_viagem),
        id_rota=viagem.id_rota,
        nome_rota=rota.nome if rota else None,
        sentido=viagem.sentido,  # type: ignore[arg-type]
        id_pessoa_motorista=viagem.id_pessoa_motorista,
        nome_motorista=motorista.nome_completo if motorista else "Motorista",
        abertura_por=viagem.abertura_por,
        iniciada_em=viagem.iniciada_em,
        fecha_automatico_em=viagem.iniciada_em
        + timedelta(minutes=settings.onibus_fechamento_automatico_min),
        a_bordo_count=repository.count_a_bordo_for_viagem(db, viagem.id_viagem),
        pendentes_count=repository.count_pending_tentativas_for_viagem(db, viagem.id_viagem),
    )


def get_contexto(db: Session, *, terminal: OnibusTerminal) -> OnibusTerminalContextResponse:
    """Retorna o estado operacional do terminal, atualizando telemetria de último contato."""
    try:
        now = _now()
        if auto_close_expired_trips(db, now=now) > 0:
            db.commit()

        settings = get_settings()
        bus = repository.get_veiculo(db, terminal.id_veiculo) if terminal.id_veiculo else None
        open_trip = (
            repository.get_open_viagem_by_veiculo(db, terminal.id_veiculo)
            if terminal.id_veiculo is not None
            else None
        )
        rotas = repository.list_rotas(db, ativo=True)

        return OnibusTerminalContextResponse(
            id_terminal=terminal.id_terminal,
            codigo_terminal=UUID(terminal.codigo_terminal),
            apelido=terminal.apelido,
            id_veiculo=terminal.id_veiculo,
            nome_veiculo=bus.nome if bus else None,
            viagem_aberta=_build_open_trip_summary(db, open_trip) if open_trip else None,
            rotas_ativas=[
                OnibusTerminalRotaItem(
                    id_rota=r.id_rota,
                    nome=r.nome,
                    sentido_padrao=r.sentido_padrao,  # type: ignore[arg-type]
                    horario_previsto=r.horario_previsto,
                    distancia_km=r.distancia_km,
                    pontos=r.pontos,
                )
                for r in rotas
            ],
            configuracao=OnibusTerminalConfigResponse(
                versao_modelo_facial=settings.onibus_versao_modelo_facial,
                limiar_facial=settings.onibus_limiar_facial,
                margem_facial=settings.onibus_margem_facial,
                fechamento_automatico_min=settings.onibus_fechamento_automatico_min,
                aviso_encerramento_min=max(5, settings.onibus_fechamento_automatico_min - 15),
                max_tentativas_embarque=3,
                max_tentativas_motorista=3,
                tempo_leitura_segundos=8,
            ),
            servidor_em=now,
        )
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Identificação do Motorista (Facial ou PIN -> Token HMAC 60s)
# ---------------------------------------------------------------------------


def _issue_driver_token(terminal: OnibusTerminal, driver: OnibusPessoa, metodo: str) -> str:
    """Emite token HMAC temporário vinculado ao terminal e ao motorista autenticado."""
    settings = get_settings()
    return create_driver_confirmation_token(
        id_terminal=terminal.id_terminal,
        id_pessoa_motorista=driver.id_pessoa,
        metodo=metodo,  # type: ignore[arg-type]
        signing_key=settings.session_signing_key,
        ttl_seconds=settings.onibus_driver_token_ttl_seconds,
    )


def _verify_driver_token(terminal: OnibusTerminal, token: str) -> DriverConfirmationPayload:
    """Valida token HMAC do motorista garantindo correspondência com o terminal atual."""
    settings = get_settings()
    try:
        return verify_driver_confirmation_token(
            token,
            expected_terminal_id=terminal.id_terminal,
            signing_key=settings.session_signing_key,
        )
    except InvalidDriverTokenError as exc:
        raise AuthenticationError(str(exc)) from exc


def _issue_universal_driver_register_token(terminal: OnibusTerminal) -> tuple[str, int]:
    """Emite token HMAC em domínio separado autorizando cadastro de motorista pelo terminal."""
    settings = get_settings()
    ttl = settings.onibus_driver_token_ttl_seconds
    token = create_universal_driver_register_token(
        id_terminal=terminal.id_terminal,
        signing_key=settings.session_signing_key,
        ttl_seconds=ttl,
    )
    return token, ttl


def _verify_universal_driver_register_token(terminal: OnibusTerminal, token: str) -> int:
    """Valida token HMAC de cadastro universal de motorista para o terminal solicitante."""
    settings = get_settings()
    try:
        return verify_universal_driver_register_token(
            token,
            expected_terminal_id=terminal.id_terminal,
            signing_key=settings.session_signing_key,
        )
    except InvalidDriverTokenError as exc:
        raise AuthenticationError(str(exc)) from exc


def identify_driver_facial(
    db: Session,
    *,
    terminal: OnibusTerminal,
    payload: OnibusTerminalIdentifyDriverRequest,
) -> OnibusTerminalDriverConfirmResponse:
    """Identifica motorista ativo por 2 capturas faciais consecutivas e emite token HMAC."""
    try:
        expected_version = _ensure_model_version(payload.versao_modelo)
        readings = service.resolve_reading_vectors(
            imagens_base64=payload.imagens_base64,
            leituras=payload.leituras,
        )
        settings = get_settings()
        candidates = face_matching.load_active_candidates(
            db,
            role="MOTORISTA",
            expected_model_version=expected_version,
            biometry_key=settings.onibus_biometria_key_bytes,
        )
        match = face_matching.match_two_readings(
            readings,
            candidates,
            threshold=settings.onibus_limiar_facial,
            margin=settings.onibus_margem_facial,
        )
        if match.status != "RECONHECIDO" or match.pessoa is None:
            return OnibusTerminalDriverConfirmResponse(
                reconhecido=False,
                motivo=match.status.lower(),
            )

        driver = repository.get_pessoa(db, match.pessoa.id_pessoa)
        if driver is None or not driver.ativo or not driver.eh_motorista:
            return OnibusTerminalDriverConfirmResponse(
                reconhecido=False,
                motivo="nao_reconhecido",
            )

        if terminal.versao_modelo_facial != expected_version:
            terminal.versao_modelo_facial = expected_version
            terminal.atualizado_em = _now()
            db.commit()

        token = _issue_driver_token(terminal, driver, "FACIAL")
        return OnibusTerminalDriverConfirmResponse(
            reconhecido=True,
            id_pessoa=driver.id_pessoa,
            nome_completo=driver.nome_completo,
            metodo="FACIAL",
            token_motorista=token,
            expira_em_segundos=settings.onibus_driver_token_ttl_seconds,
        )
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


def _find_driver_by_pin(
    db: Session,
    *,
    pin: str,
    matricula: str | None = None,
) -> tuple[OnibusPessoa | None, str | None]:
    """Resolve motorista ativo pelo PIN numérico (matrícula opcional para retrocompatibilidade)."""
    if matricula:
        driver = repository.get_pessoa_by_matricula(db, matricula)
        if (
            driver is None
            or not driver.ativo
            or not driver.eh_motorista
            or not driver.hash_pin_motorista
        ):
            verify_password(pin, _DUMMY_PIN_HASH)
            return None, "pin_invalido"
        if not verify_password(pin, driver.hash_pin_motorista):
            return None, "pin_invalido"
        return driver, None

    drivers = repository.list_active_drivers_with_pin(db)
    if not drivers:
        verify_password(pin, _DUMMY_PIN_HASH)
        return None, "pin_invalido"

    matches = [
        candidate
        for candidate in drivers
        if candidate.hash_pin_motorista and verify_password(pin, candidate.hash_pin_motorista)
    ]
    if len(matches) == 1:
        return matches[0], None
    if len(matches) > 1:
        return None, "pin_ambiguo"
    return None, "pin_invalido"


def identify_driver_pin(
    db: Session,
    *,
    terminal: OnibusTerminal,
    payload: OnibusTerminalDriverPinRequest,
) -> OnibusTerminalDriverConfirmResponse:
    """Autentica motorista ativo pelo PIN numérico exclusivo (com rate limit) e emite token HMAC."""
    settings = get_settings()
    rate_key = _limiter_hash(
        "driver-pin", str(terminal.id_terminal), payload.matricula or "pin-only"
    )
    terminal_rate_key = _limiter_hash("driver-pin-terminal", str(terminal.id_terminal))
    retry = _pin_limiter.retry_after(
        rate_key,
        max_attempts=settings.login_rate_limit_attempts,
        window_seconds=settings.login_rate_limit_window_seconds,
    ) or _pin_limiter.retry_after(
        terminal_rate_key,
        max_attempts=settings.login_rate_limit_attempts * 2,
        window_seconds=settings.login_rate_limit_window_seconds,
    )
    if retry is not None:
        raise APIError(
            status_code=429,
            code="too_many_requests",
            message=f"Muitas tentativas de PIN incorreto. Aguarde {retry} segundos.",
        )

    try:
        driver, err_code = _find_driver_by_pin(
            db,
            pin=payload.pin,
            matricula=payload.matricula,
        )
        if driver is None:
            _pin_limiter.record_failure(
                rate_key,
                window_seconds=settings.login_rate_limit_window_seconds,
            )
            _pin_limiter.record_failure(
                terminal_rate_key,
                window_seconds=settings.login_rate_limit_window_seconds,
            )
            if err_code == "pin_ambiguo":
                raise ConflictError(
                    "Existe mais de um motorista com este PIN. "
                    "Peça ao RH para definir um PIN exclusivo."
                )
            msg = (
                "Matrícula ou PIN do motorista inválido."
                if payload.matricula
                else "PIN do motorista inválido."
            )
            raise AuthenticationError(msg)

        _pin_limiter.clear(rate_key)
        _pin_limiter.clear(terminal_rate_key)
        token = _issue_driver_token(terminal, driver, "PIN")
        return OnibusTerminalDriverConfirmResponse(
            reconhecido=True,
            id_pessoa=driver.id_pessoa,
            nome_completo=driver.nome_completo,
            metodo="PIN",
            token_motorista=token,
            expira_em_segundos=settings.onibus_driver_token_ttl_seconds,
        )
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Cadastro Rápido de Motorista no Terminal (PIN Universal + Biometria)
# ---------------------------------------------------------------------------


def _create_terminal_person_with_biometry(
    db: Session,
    *,
    terminal: OnibusTerminal,
    nome_completo: str,
    eh_passageiro: bool,
    eh_motorista: bool,
    pin_motorista: str | None,
    imagens_base64: list[str] | None,
    vetores: list[list[float]] | None,
    qualidade: list[Decimal] | None,
    versao_modelo: str,
    termo_lgpd_versao: str,
    tipo_evento: str,
    detalhes_evento: dict[str, object],
    codigo_pessoa: str | None = None,
    termo_registrado_em: datetime | None = None,
) -> tuple[OnibusPessoa, int]:
    """Extrai/valida biometria, bloqueia duplicidade facial/PIN e cria pessoa + templates."""
    expected_version = _ensure_model_version(versao_modelo)
    resolved_vectors, resolved_scores = service.resolve_enrollment_vectors(
        imagens_base64=imagens_base64,
        vetores=vetores,
        qualidade=qualidade,
    )
    settings = get_settings()
    key = settings.onibus_biometria_key_bytes

    if pin_motorista is not None:
        service.ensure_unique_driver_pin(db, pin_motorista)

    duplicate = service.find_duplicate_face_owner(
        db,
        vectors=resolved_vectors,
        expected_version=expected_version,
        threshold=settings.onibus_limiar_facial,
        biometry_key=key,
    )
    if duplicate is not None:
        raise APIError(
            status_code=409,
            code="biometria_duplicada",
            message=(
                f"Este rosto já está cadastrado para {duplicate.nome_completo}. "
                "Não é necessário cadastrar novamente."
            ),
        )

    now = _now()
    pin_hash = hash_password(pin_motorista) if pin_motorista is not None else None
    terminal_id = terminal.id_terminal
    terminal_criado_por = terminal.criado_por
    last_exc: IntegrityError | None = None

    for attempt in range(1, 4):
        matricula = repository.generate_next_auto_matricula(db)
        try:
            pessoa = repository.add_pessoa(
                db,
                OnibusPessoa(
                    codigo_pessoa=codigo_pessoa or str(uuid4()),
                    nome_completo=nome_completo,
                    matricula=matricula,
                    setor_trabalho=None,
                    eh_passageiro=eh_passageiro,
                    eh_motorista=eh_motorista,
                    hash_pin_motorista=pin_hash,
                    id_rota_habitual=None,
                    biometria_situacao="CADASTRADA",
                    termo_lgpd_versao=termo_lgpd_versao,
                    termo_lgpd_registrado_em=termo_registrado_em or now,
                    ativo=True,
                    criado_por=terminal_criado_por,
                    criado_em=now,
                    atualizado_em=now,
                ),
            )
            template_rows = service.build_encrypted_templates(
                id_pessoa=pessoa.id_pessoa,
                vectors=resolved_vectors,
                scores=resolved_scores,
                versao_modelo=expected_version,
                biometry_key=key,
                criado_por=terminal_criado_por,
                now=now,
            )
            repository.add_templates(db, template_rows)

            term_db = repository.get_terminal(db, terminal_id)
            if term_db is not None and term_db.versao_modelo_facial != expected_version:
                term_db.versao_modelo_facial = expected_version
                term_db.atualizado_em = now

            repository.add_evento(
                db,
                entidade_tipo="PESSOA",
                entidade_id=pessoa.id_pessoa,
                tipo_evento=tipo_evento,
                id_usuario_ator=None,
                id_terminal_ator=terminal_id,
                ocorrido_em=now,
                detalhes={
                    "matricula": matricula,
                    "quantidade_vetores": len(template_rows),
                    "versao_modelo": expected_version,
                    "termo_lgpd_versao": termo_lgpd_versao,
                    "origem_extracao": (
                        "SERVIDOR_ONNX" if imagens_base64 is not None else "VETOR_DIRETO"
                    ),
                    **detalhes_evento,
                },
            )
            db.commit()
            return pessoa, len(template_rows)
        except IntegrityError as exc:
            db.rollback()
            last_exc = exc
            if attempt < 3:
                continue
    assert last_exc is not None
    raise last_exc


def authorize_universal_driver_register(
    db: Session,
    *,
    terminal: OnibusTerminal,
    payload: OnibusTerminalUniversalPinAuthRequest,
) -> OnibusTerminalUniversalPinAuthResponse:
    """Valida o PIN universal do RH (com rate limit) para liberar cadastro de motorista."""
    settings = get_settings()
    rate_key = _limiter_hash("universal-driver-pin", str(terminal.id_terminal))
    retry = _pin_limiter.retry_after(
        rate_key,
        max_attempts=settings.login_rate_limit_attempts,
        window_seconds=settings.login_rate_limit_window_seconds,
    )
    if retry is not None:
        raise APIError(
            status_code=429,
            code="too_many_requests",
            message=f"Muitas tentativas de PIN incorreto. Aguarde {retry} segundos.",
        )

    try:
        config = repository.get_onibus_config(db)
        if config is None or not config.hash_pin_cadastro_motorista:
            raise ConflictError(
                "O PIN universal de cadastro ainda não foi definido pelo RH em "
                "Cadastros → Terminais."
            )

        if not verify_password(payload.pin, config.hash_pin_cadastro_motorista):
            _pin_limiter.record_failure(
                rate_key,
                window_seconds=settings.login_rate_limit_window_seconds,
            )
            raise AuthenticationError("PIN universal de cadastro inválido.")

        _pin_limiter.clear(rate_key)
        token, ttl = _issue_universal_driver_register_token(terminal)
        return OnibusTerminalUniversalPinAuthResponse(
            autorizado=True,
            token_autorizacao=token,
            expira_em_segundos=ttl,
        )
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


def register_driver(
    db: Session,
    *,
    terminal: OnibusTerminal,
    payload: OnibusTerminalRegisterDriverRequest,
) -> OnibusTerminalRegisterDriverResponse:
    """Cadastra novo motorista pelo terminal após autorização por PIN universal."""
    try:
        _verify_universal_driver_register_token(terminal, payload.token_autorizacao)
        pessoa, template_count = _create_terminal_person_with_biometry(
            db,
            terminal=terminal,
            nome_completo=payload.nome_completo,
            eh_passageiro=payload.eh_passageiro,
            eh_motorista=True,
            pin_motorista=payload.pin,
            imagens_base64=payload.imagens_base64,
            vetores=payload.vetores,
            qualidade=payload.qualidade,
            versao_modelo=payload.versao_modelo,
            termo_lgpd_versao=payload.termo_lgpd_versao,
            tipo_evento="MOTORISTA_CADASTRADO_TERMINAL",
            detalhes_evento={
                "origem": "TERMINAL_PIN_UNIVERSAL",
                "eh_passageiro": payload.eh_passageiro,
                "possui_pin": payload.pin is not None,
            },
        )
        return OnibusTerminalRegisterDriverResponse(
            id_pessoa=pessoa.id_pessoa,
            codigo_pessoa=UUID(pessoa.codigo_pessoa),
            nome_completo=pessoa.nome_completo,
            matricula=pessoa.matricula,
            eh_passageiro=pessoa.eh_passageiro,
            possui_pin=pessoa.hash_pin_motorista is not None,
            quantidade_templates=template_count,
            termo_lgpd_versao=payload.termo_lgpd_versao,
        )
    except APIError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        raise ConflictError("Conflito ao gerar matrícula automática. Tente novamente.") from exc
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Abertura e Encerramento de Viagem
# ---------------------------------------------------------------------------


def open_trip(
    db: Session,
    *,
    terminal: OnibusTerminal,
    payload: OnibusTerminalOpenTripRequest,
) -> OnibusTerminalViagemAberta:
    """Abre viagem idempotente validando token do motorista e unicidade (rota/GPS opcionais)."""
    try:
        now = _now()
        auto_close_expired_trips(db, now=now)

        existing = repository.get_viagem_by_idempotency(db, str(payload.chave_idempotencia))
        if existing is not None:
            if existing.id_terminal != terminal.id_terminal:
                raise ConflictError("Chave de idempotência já utilizada por outro terminal.")
            db.commit()
            return _build_open_trip_summary(db, existing)

        if terminal.id_veiculo is None:
            raise ConflictError(
                "Este terminal é reserva e não está vinculado a um ônibus. "
                "Peça ao RH para vincular."
            )
        bus = repository.get_veiculo(db, terminal.id_veiculo)
        if bus is None or not bus.ativo:
            raise ConflictError("O ônibus vinculado a este terminal está inativo.")

        token_payload = _verify_driver_token(terminal, payload.token_motorista)
        driver = repository.get_pessoa(db, token_payload.id_pessoa_motorista)
        if driver is None or not driver.ativo or not driver.eh_motorista:
            raise ConflictError("Motorista não está ativo ou não possui papel de motorista.")

        rota = None
        if payload.id_rota is not None:
            rota = repository.get_rota(db, payload.id_rota)
            if rota is None or not rota.ativo:
                raise NotFoundError("Rota selecionada não encontrada ou inativa.")

        open_bus_trip = repository.get_open_viagem_by_veiculo(db, bus.id_veiculo)
        if open_bus_trip is not None:
            opened_by = repository.get_pessoa(db, open_bus_trip.id_pessoa_motorista)
            driver_name = opened_by.nome_completo if opened_by else "outro motorista"
            raise ConflictError(
                f"Este ônibus já possui viagem aberta por {driver_name} às "
                f"{_format_brt_hhmm(open_bus_trip.iniciada_em)}."
            )

        open_driver_trip = repository.get_open_viagem_by_motorista(db, driver.id_pessoa)
        if open_driver_trip is not None:
            raise ConflictError(
                f"O motorista {driver.nome_completo} já possui viagem aberta iniciada às "
                f"{_format_brt_hhmm(open_driver_trip.iniciada_em)}."
            )

        resolved_sentido = (
            payload.sentido
            if payload.sentido is not None
            else (rota.sentido_padrao if rota is not None else None)
        )
        viagem = repository.add_viagem(
            db,
            OnibusViagem(
                codigo_viagem=str(uuid4()),
                chave_idempotencia=str(payload.chave_idempotencia),
                id_veiculo=bus.id_veiculo,
                id_terminal=terminal.id_terminal,
                id_rota=rota.id_rota if rota is not None else None,
                sentido=resolved_sentido,
                distancia_km=rota.distancia_km if rota is not None else None,
                id_pessoa_motorista=driver.id_pessoa,
                abertura_por=token_payload.metodo,
                iniciada_em=now,
                inicio_lat=payload.lat,
                inicio_lng=payload.lng,
                inicio_precisao_m=payload.precisao_m,
                aberta_offline=False,
            ),
        )
        db.commit()
        return _build_open_trip_summary(db, viagem)
    except APIError:
        db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        existing_after_race = repository.get_viagem_by_idempotency(
            db, str(payload.chave_idempotencia)
        )
        if (
            existing_after_race is not None
            and existing_after_race.id_terminal == terminal.id_terminal
        ):
            return _build_open_trip_summary(db, existing_after_race)
        raise ConflictError(
            "Já existe uma viagem aberta para este ônibus ou para este motorista."
        ) from exc
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


def list_a_bordo(db: Session, *, terminal: OnibusTerminal) -> list[OnibusTerminalABordoItem]:
    """Lista os passageiros atualmente a bordo na viagem aberta do ônibus vinculado ao terminal."""
    try:
        now = _now()
        if auto_close_expired_trips(db, now=now) > 0:
            db.commit()
        if terminal.id_veiculo is None:
            return []
        viagem = repository.get_open_viagem_by_veiculo(db, terminal.id_veiculo)
        if viagem is None:
            return []
        rows = repository.list_a_bordo_for_viagem(db, viagem.id_viagem)
        return [
            OnibusTerminalABordoItem(
                codigo_embarque=UUID(emb.codigo_embarque),
                id_pessoa=pessoa.id_pessoa,
                nome_completo=pessoa.nome_completo,
                matricula=pessoa.matricula,
                setor_trabalho=pessoa.setor_trabalho,
                embarque_em=emb.embarque_em,
                origem=emb.origem,
                registrado_offline=emb.registrado_offline,
            )
            for emb, pessoa in rows
        ]
    except APIError:
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


def close_current_trip_with_id(
    db: Session,
    *,
    terminal: OnibusTerminal,
    payload: OnibusTerminalCloseTripRequest,
) -> tuple[OnibusTerminalCloseTripResponse, int]:
    """Encerra a viagem aberta do ônibus, registra saída dos passageiros e devolve resumo + id."""
    try:
        now = _now()
        if auto_close_expired_trips(db, now=now) > 0:
            db.commit()

        if terminal.id_veiculo is None:
            raise ConflictError("Terminal não está vinculado a um ônibus.")

        token_payload = _verify_driver_token(terminal, payload.token_motorista)
        viagem = repository.get_open_viagem_by_veiculo(db, terminal.id_veiculo)
        if viagem is None:
            raise ConflictError("Não há viagem aberta para encerrar neste ônibus.")

        max_emb = repository.get_max_embarque_em_for_viagem(db, viagem.id_viagem)
        close_at = max(now, viagem.iniciada_em)
        if max_emb is not None and max_emb > close_at:
            close_at = max_emb

        viagem.encerrada_em = close_at
        viagem.encerrada_por = "MOTORISTA"
        viagem.encerramento_por = token_payload.metodo
        viagem.fim_lat = payload.lat
        viagem.fim_lng = payload.lng

        repository.close_open_embarques_for_viagem(
            db,
            id_viagem=viagem.id_viagem,
            saida_em=close_at,
            modo_saida="FIM_VIAGEM",
        )
        total_passageiros = repository.count_total_embarques_for_viagem(db, viagem.id_viagem)
        pendentes = repository.count_pending_tentativas_for_viagem(db, viagem.id_viagem)
        closed_id = viagem.id_viagem
        closed_codigo = UUID(viagem.codigo_viagem)
        closed_inicio = viagem.iniciada_em
        closed_km = viagem.distancia_km
        db.commit()
        cobli_service.invalidate_trip_live_cache(closed_id)

        duracao_min = max(1, int((close_at - closed_inicio).total_seconds() // 60))
        return (
            OnibusTerminalCloseTripResponse(
                codigo_viagem=closed_codigo,
                iniciada_em=closed_inicio,
                encerrada_em=close_at,
                duracao_minutos=duracao_min,
                total_passageiros=total_passageiros,
                pendentes_count=pendentes,
                distancia_km=closed_km,
            ),
            closed_id,
        )
    except APIError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Embarque Facial (chamada única 201 / 200 / 422 / 409)
# ---------------------------------------------------------------------------


def close_previous_open_boarding_if_any(
    db: Session,
    *,
    id_pessoa: int,
    current_viagem_id: int,
    now: datetime,
    terminal: OnibusTerminal | None = None,
    id_usuario_ator: int | None = None,
) -> bool:
    """Regra 5.6: fecha embarque aberto em outra viagem com NOVO_EMBARQUE e audita."""
    prev = repository.get_open_embarque_for_pessoa(
        db,
        id_pessoa=id_pessoa,
        exclude_viagem_id=current_viagem_id,
    )
    if prev is None:
        return False
    prev.saida_em = max(now, prev.embarque_em)
    prev.modo_saida = "NOVO_EMBARQUE"
    db.flush()
    repository.add_evento(
        db,
        entidade_tipo="EMBARQUE",
        entidade_id=prev.id_embarque,
        tipo_evento="EMBARQUE_FECHADO_NOVO_EMBARQUE",
        id_terminal_ator=terminal.id_terminal if terminal is not None else None,
        id_usuario_ator=id_usuario_ator,
        ocorrido_em=now,
        detalhes={
            "id_pessoa": id_pessoa,
            "viagem_anterior_id": prev.id_viagem,
            "nova_viagem_id": current_viagem_id,
        },
    )
    return True


def _close_previous_open_boarding_if_any(
    db: Session,
    *,
    id_pessoa: int,
    current_viagem_id: int,
    now: datetime,
    terminal: OnibusTerminal,
) -> bool:
    """Alias interno que fecha eventual embarque ainda aberto da pessoa em viagem anterior."""
    return close_previous_open_boarding_if_any(
        db,
        id_pessoa=id_pessoa,
        current_viagem_id=current_viagem_id,
        now=now,
        terminal=terminal,
    )


def register_boarding(
    db: Session,
    *,
    terminal: OnibusTerminal,
    payload: OnibusTerminalBoardRequest,
) -> tuple[int, OnibusTerminalBoardResponse]:
    """Processa embarque facial retornando (201, ...) se novo ou (200, ...) se já registrado."""
    try:
        now = _now()
        auto_close_expired_trips(db, now=now)

        # Idempotência por chave (reenvio/toque duplo na rede)
        existing_by_key = repository.get_embarque_by_idempotency(
            db, str(payload.chave_idempotencia)
        )
        if existing_by_key is not None:
            pessoa = repository.get_pessoa(db, existing_by_key.id_pessoa)
            a_bordo = repository.count_a_bordo_for_viagem(db, existing_by_key.id_viagem)
            db.commit()
            return (
                200,
                OnibusTerminalBoardResponse(
                    status="JA_REGISTRADO",
                    codigo_embarque=UUID(existing_by_key.codigo_embarque),
                    id_pessoa=existing_by_key.id_pessoa,
                    nome_completo=pessoa.nome_completo if pessoa else "Colaborador",
                    embarque_em=existing_by_key.embarque_em,
                    a_bordo_count=a_bordo,
                ),
            )

        if terminal.id_veiculo is None:
            raise APIError(
                status_code=409,
                code="sem_viagem_aberta",
                message="Este terminal não está vinculado a nenhum ônibus.",
            )

        viagem = repository.get_open_viagem_by_veiculo(db, terminal.id_veiculo)
        if viagem is None:
            repository.add_tentativa(
                db,
                OnibusTentativa(
                    ocorrida_em=now,
                    id_terminal=terminal.id_terminal,
                    id_veiculo=terminal.id_veiculo,
                    id_viagem=None,
                    motivo="SEM_VIAGEM_ABERTA",
                    duracao_ms=payload.duracao_ms,
                    latitude=payload.lat,
                    longitude=payload.lng,
                    precisao_m=payload.precisao_m,
                    situacao="DESCARTADA",
                ),
            )
            db.commit()
            raise APIError(
                status_code=409,
                code="sem_viagem_aberta",
                message=(
                    "Não há viagem aberta neste ônibus. "
                    "Peça ao motorista para iniciar a viagem."
                ),
            )

        expected_version = _ensure_model_version(payload.versao_modelo)
        evidence_b64 = payload.evidencia_jpeg
        if evidence_b64 is None and payload.imagens_base64:
            evidence_b64 = _prepare_evidence_jpeg_from_image(payload.imagens_base64[0])
        # Valida o JPEG antes do matching, mas só persiste se houver tentativa ou novo embarque
        # (evita fotos órfãs em leituras duplicadas JA_REGISTRADO).
        evidence_bytes = _decode_evidence_jpeg_bytes(evidence_b64)

        try:
            readings = service.resolve_reading_vectors(
                imagens_base64=payload.imagens_base64,
                leituras=payload.leituras,
            )
        except APIError as exc:
            if exc.code == "extracao_facial_falhou":
                id_evidencia_falha = _store_evidence_bytes(
                    db,
                    terminal=terminal,
                    raw_bytes=evidence_bytes,
                    capturada_em=now,
                )
                repository.add_tentativa(
                    db,
                    OnibusTentativa(
                        ocorrida_em=now,
                        id_terminal=terminal.id_terminal,
                        id_veiculo=terminal.id_veiculo,
                        id_viagem=viagem.id_viagem,
                        motivo="NAO_RECONHECIDO",
                        id_evidencia=id_evidencia_falha,
                        duracao_ms=payload.duracao_ms,
                        latitude=payload.lat,
                        longitude=payload.lng,
                        precisao_m=payload.precisao_m,
                        situacao="PENDENTE" if payload.gerar_pendencia else "DESCARTADA",
                    ),
                )
                # Garante que a 3ª falha por extração (ex.: borrão/contraluz) chegue à supervisão
                db.commit()
            raise

        settings = get_settings()
        candidates = face_matching.load_active_candidates(
            db,
            role="PASSAGEIRO",
            expected_model_version=expected_version,
            biometry_key=settings.onibus_biometria_key_bytes,
        )
        match = face_matching.match_two_readings(
            readings,
            candidates,
            threshold=settings.onibus_limiar_facial,
            margin=settings.onibus_margem_facial,
        )

        if match.status != "RECONHECIDO" or match.pessoa is None:
            id_evidencia_recusa = _store_evidence_bytes(
                db,
                terminal=terminal,
                raw_bytes=evidence_bytes,
                capturada_em=now,
            )
            repository.add_tentativa(
                db,
                OnibusTentativa(
                    ocorrida_em=now,
                    id_terminal=terminal.id_terminal,
                    id_veiculo=terminal.id_veiculo,
                    id_viagem=viagem.id_viagem,
                    motivo=match.status,
                    distancia_melhor=(
                        Decimal(f"{match.distancia_melhor:.4f}")
                        if match.distancia_melhor is not None
                        else None
                    ),
                    distancia_segunda=(
                        Decimal(f"{match.distancia_segunda:.4f}")
                        if match.distancia_segunda is not None
                        else None
                    ),
                    id_pessoa_candidata_1=(
                        match.candidata_1.id_pessoa if match.candidata_1 is not None else None
                    ),
                    id_pessoa_candidata_2=(
                        match.candidata_2.id_pessoa if match.candidata_2 is not None else None
                    ),
                    id_evidencia=id_evidencia_recusa,
                    duracao_ms=payload.duracao_ms,
                    latitude=payload.lat,
                    longitude=payload.lng,
                    precisao_m=payload.precisao_m,
                    situacao="PENDENTE" if payload.gerar_pendencia else "DESCARTADA",
                ),
            )
            # Persiste a tentativa + evidência mesmo devolvendo 422!
            db.commit()
            messages = {
                "AMBIGUO": "Rosto ambíguo com outro cadastro. Tente novamente.",
                "LEITURAS_DIVERGENTES": (
                    "As duas leituras não coincidiram. "
                    "Mantenha o rosto parado e tente de novo."
                ),
                "NAO_RECONHECIDO": "Rosto não reconhecido. Tente novamente.",
            }
            raise APIError(
                status_code=422,
                code=match.status.lower(),
                message=messages[match.status],
            )

        # Já registrado nesta mesma viagem -> 200 idempotente (sem gravar evidência órfã)
        already = repository.get_embarque_by_viagem_pessoa(
            db,
            id_viagem=viagem.id_viagem,
            id_pessoa=match.pessoa.id_pessoa,
        )
        if already is not None:
            a_bordo = repository.count_a_bordo_for_viagem(db, viagem.id_viagem)
            db.commit()
            return (
                200,
                OnibusTerminalBoardResponse(
                    status="JA_REGISTRADO",
                    codigo_embarque=UUID(already.codigo_embarque),
                    id_pessoa=match.pessoa.id_pessoa,
                    nome_completo=match.pessoa.nome_completo,
                    embarque_em=already.embarque_em,
                    a_bordo_count=a_bordo,
                ),
            )

        id_evidencia = _store_evidence_bytes(
            db,
            terminal=terminal,
            raw_bytes=evidence_bytes,
            capturada_em=now,
        )

        closed_prev = _close_previous_open_boarding_if_any(
            db,
            id_pessoa=match.pessoa.id_pessoa,
            current_viagem_id=viagem.id_viagem,
            now=now,
            terminal=terminal,
        )

        sem_loc = payload.lat is None or payload.lng is None
        embarque = repository.add_embarque(
            db,
            OnibusEmbarque(
                codigo_embarque=str(uuid4()),
                chave_idempotencia=str(payload.chave_idempotencia),
                id_viagem=viagem.id_viagem,
                id_pessoa=match.pessoa.id_pessoa,
                origem="FACIAL",
                embarque_em=now,
                registrado_offline=False,
                recebido_em=now,
                id_terminal=terminal.id_terminal,
                distancia_facial=(
                    Decimal(f"{match.distancia_melhor:.4f}")
                    if match.distancia_melhor is not None
                    else None
                ),
                distancia_segunda=(
                    Decimal(f"{match.distancia_segunda:.4f}")
                    if match.distancia_segunda is not None
                    else None
                ),
                duracao_ms=payload.duracao_ms,
                id_evidencia=id_evidencia,
                latitude=payload.lat,
                longitude=payload.lng,
                precisao_m=payload.precisao_m,
                sem_localizacao=sem_loc,
            ),
        )
        if terminal.versao_modelo_facial != expected_version:
            terminal.versao_modelo_facial = expected_version
            terminal.atualizado_em = now

        a_bordo = repository.count_a_bordo_for_viagem(db, viagem.id_viagem)
        db.commit()
        return (
            201,
            OnibusTerminalBoardResponse(
                status="REGISTRADO",
                codigo_embarque=UUID(embarque.codigo_embarque),
                id_pessoa=match.pessoa.id_pessoa,
                nome_completo=match.pessoa.nome_completo,
                embarque_em=embarque.embarque_em,
                a_bordo_count=a_bordo,
                fechou_embarque_anterior=closed_prev,
            ),
        )
    except APIError:
        # 422 já comitou tentativa/evidência antes do raise; rollback para demais APIError.
        if db.in_transaction():
            db.rollback()
        raise
    except IntegrityError as exc:
        db.rollback()
        existing_after_race = repository.get_embarque_by_idempotency(
            db, str(payload.chave_idempotencia)
        )
        if existing_after_race is not None:
            pessoa_existing = repository.get_pessoa(db, existing_after_race.id_pessoa)
            a_bordo = repository.count_a_bordo_for_viagem(db, existing_after_race.id_viagem)
            return (
                200,
                OnibusTerminalBoardResponse(
                    status="JA_REGISTRADO",
                    codigo_embarque=UUID(existing_after_race.codigo_embarque),
                    id_pessoa=existing_after_race.id_pessoa,
                    nome_completo=(
                        pessoa_existing.nome_completo if pessoa_existing else "Colaborador"
                    ),
                    embarque_em=existing_after_race.embarque_em,
                    a_bordo_count=a_bordo,
                ),
            )
        raise ConflictError("Conflito ao registrar embarque simultâneo. Tente novamente.") from exc
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


# ---------------------------------------------------------------------------
# Sincronização Offline em Lote (Regra 5.9)
# ---------------------------------------------------------------------------


_MAX_OFFLINE_PIN_CHECKS_PER_BATCH = 10


def _resolve_offline_driver(
    db: Session,
    *,
    terminal: OnibusTerminal,
    item: OnibusTerminalSyncItem,
    pin_checks_budget: list[int] | None = None,
) -> tuple[OnibusPessoa | None, str | None, str | None]:
    """Resolve motorista em item offline (por imagens/vetores faciais ou PIN com rate limit)."""
    settings = get_settings()
    face_images = item.imagens_motorista_base64 or item.imagens_base64
    face_vectors = item.leituras_motorista or item.leituras

    if face_images is not None or face_vectors is not None:
        if item.versao_modelo != settings.onibus_versao_modelo_facial:
            return None, None, "modelo_facial_incompativel"
        try:
            readings = service.resolve_reading_vectors(
                imagens_base64=face_images,
                leituras=face_vectors,
            )
        except APIError as exc:
            return None, None, exc.code

        candidates = face_matching.load_active_candidates(
            db,
            role="MOTORISTA",
            expected_model_version=settings.onibus_versao_modelo_facial,
            biometry_key=settings.onibus_biometria_key_bytes,
        )
        match = face_matching.match_two_readings(
            readings,
            candidates,
            threshold=settings.onibus_limiar_facial,
            margin=settings.onibus_margem_facial,
        )
        if match.status != "RECONHECIDO" or match.pessoa is None:
            return None, None, match.status.lower()
        driver = repository.get_pessoa(db, match.pessoa.id_pessoa)
        if driver is None or not driver.ativo or not driver.eh_motorista:
            return None, None, "nao_reconhecido"
        return driver, "FACIAL", None

    if item.pin_motorista:
        pin_clean = item.pin_motorista.strip()
        rate_key = _limiter_hash(
            "driver-pin", str(terminal.id_terminal), item.matricula_motorista or "pin-only"
        )
        terminal_rate_key = _limiter_hash("driver-pin-terminal", str(terminal.id_terminal))
        retry = _pin_limiter.retry_after(
            rate_key,
            max_attempts=settings.login_rate_limit_attempts,
            window_seconds=settings.login_rate_limit_window_seconds,
        ) or _pin_limiter.retry_after(
            terminal_rate_key,
            max_attempts=settings.login_rate_limit_attempts * 2,
            window_seconds=settings.login_rate_limit_window_seconds,
        )
        if retry is not None:
            return None, None, "too_many_requests"
        if pin_checks_budget is not None:
            if pin_checks_budget[0] <= 0:
                return None, None, "too_many_requests"
            pin_checks_budget[0] -= 1
        if not _PIN_RE.match(pin_clean):
            _pin_limiter.record_failure(
                rate_key,
                window_seconds=settings.login_rate_limit_window_seconds,
            )
            _pin_limiter.record_failure(
                terminal_rate_key,
                window_seconds=settings.login_rate_limit_window_seconds,
            )
            return None, None, "pin_invalido"
        driver, err_code = _find_driver_by_pin(
            db,
            pin=pin_clean,
            matricula=item.matricula_motorista,
        )
        if driver is not None:
            _pin_limiter.clear(rate_key)
            _pin_limiter.clear(terminal_rate_key)
            return driver, "PIN", None
        _pin_limiter.record_failure(
            rate_key,
            window_seconds=settings.login_rate_limit_window_seconds,
        )
        _pin_limiter.record_failure(
            terminal_rate_key,
            window_seconds=settings.login_rate_limit_window_seconds,
        )
        return None, None, err_code or "pin_invalido"

    return None, None, "identificacao_motorista_ausente"


def _sync_offline_register_driver(
    db: Session,
    *,
    terminal: OnibusTerminal,
    item: OnibusTerminalSyncItem,
    captured: datetime,
) -> OnibusTerminalSyncItemResult:
    """Processa item ``CADASTRAR_MOTORISTA`` da fila offline (idempotente via ``codigo_pessoa``)."""
    existing = repository.get_pessoa_by_codigo(db, str(item.chave_idempotencia))
    if existing is not None:
        return OnibusTerminalSyncItemResult(
            chave_idempotencia=item.chave_idempotencia,
            tipo=item.tipo,
            status="JA_PROCESSADO",
            matricula=existing.matricula,
        )

    if not item.nome_completo or len(item.nome_completo) < 2 or not item.versao_modelo:
        return OnibusTerminalSyncItemResult(
            chave_idempotencia=item.chave_idempotencia,
            tipo=item.tipo,
            status="RECUSADO",
            codigo_erro="dados_incompletos",
            mensagem="Cadastro offline de motorista exige nome completo, biometria e modelo.",
        )

    settings = get_settings()
    rate_key = _limiter_hash("universal-driver-pin", str(terminal.id_terminal))
    retry = _pin_limiter.retry_after(
        rate_key,
        max_attempts=settings.login_rate_limit_attempts,
        window_seconds=settings.login_rate_limit_window_seconds,
    )
    if retry is not None:
        return OnibusTerminalSyncItemResult(
            chave_idempotencia=item.chave_idempotencia,
            tipo=item.tipo,
            status="RECUSADO",
            codigo_erro="too_many_requests",
            mensagem=f"Muitas tentativas de PIN universal incorreto. Aguarde {retry} segundos.",
        )

    config = repository.get_onibus_config(db)
    if config is None or not config.hash_pin_cadastro_motorista:
        return OnibusTerminalSyncItemResult(
            chave_idempotencia=item.chave_idempotencia,
            tipo=item.tipo,
            status="RECUSADO",
            codigo_erro="pin_universal_nao_configurado",
            mensagem="O PIN universal de cadastro ainda não foi definido pelo RH.",
        )

    universal_pin = (item.pin_universal_cadastro or "").strip()
    if not _PIN_RE.match(universal_pin) or not verify_password(
        universal_pin, config.hash_pin_cadastro_motorista
    ):
        _pin_limiter.record_failure(
            rate_key,
            window_seconds=settings.login_rate_limit_window_seconds,
        )
        return OnibusTerminalSyncItemResult(
            chave_idempotencia=item.chave_idempotencia,
            tipo=item.tipo,
            status="RECUSADO",
            codigo_erro="pin_universal_invalido",
            mensagem="PIN universal de cadastro inválido.",
        )
    _pin_limiter.clear(rate_key)

    pin_novo = (item.pin_novo_motorista or "").strip() or None
    if pin_novo is not None and not _PIN_RE.match(pin_novo):
        return OnibusTerminalSyncItemResult(
            chave_idempotencia=item.chave_idempotencia,
            tipo=item.tipo,
            status="RECUSADO",
            codigo_erro="pin_invalido",
            mensagem="O PIN pessoal do motorista deve conter de 6 a 8 dígitos numéricos.",
        )

    eh_passageiro = bool(item.eh_passageiro)
    termo = item.termo_lgpd_versao or "v1.0"
    try:
        pessoa, _count = _create_terminal_person_with_biometry(
            db,
            terminal=terminal,
            nome_completo=item.nome_completo,
            eh_passageiro=eh_passageiro,
            eh_motorista=True,
            pin_motorista=pin_novo,
            imagens_base64=item.imagens_base64,
            vetores=item.vetores,
            qualidade=item.qualidade,
            versao_modelo=item.versao_modelo,
            termo_lgpd_versao=termo,
            codigo_pessoa=str(item.chave_idempotencia),
            termo_registrado_em=captured,
            tipo_evento="MOTORISTA_CADASTRADO_TERMINAL",
            detalhes_evento={
                "origem": "TERMINAL_PIN_UNIVERSAL_OFFLINE",
                "registrado_offline": True,
                "capturado_em": captured.isoformat(),
                "eh_passageiro": eh_passageiro,
                "possui_pin": pin_novo is not None,
            },
        )
        return OnibusTerminalSyncItemResult(
            chave_idempotencia=item.chave_idempotencia,
            tipo=item.tipo,
            status="PROCESSADO",
            matricula=pessoa.matricula,
        )
    except APIError as exc:
        db.rollback()
        return OnibusTerminalSyncItemResult(
            chave_idempotencia=item.chave_idempotencia,
            tipo=item.tipo,
            status="RECUSADO",
            codigo_erro=exc.code,
            mensagem=exc.message,
        )
    except IntegrityError:
        db.rollback()
        return OnibusTerminalSyncItemResult(
            chave_idempotencia=item.chave_idempotencia,
            tipo=item.tipo,
            status="RECUSADO",
            codigo_erro="conflito_cadastro",
            mensagem="Conflito ao persistir cadastro offline do motorista.",
        )


def sync_offline_batch_with_closed_ids(
    db: Session,
    *,
    terminal: OnibusTerminal,
    payload: OnibusTerminalSyncRequest,
) -> tuple[OnibusTerminalSyncResponse, list[int]]:
    """Processa fila offline em ordem isolando falhas por item e retornando viagens fechadas."""
    try:
        now = _now()
        if auto_close_expired_trips(db, now=now) > 0:
            db.commit()

        settings = get_settings()
        timeout_min = settings.onibus_fechamento_automatico_min
        results: list[OnibusTerminalSyncItemResult] = []
        closed_viagem_ids: list[int] = []
        pin_checks_budget = [_MAX_OFFLINE_PIN_CHECKS_PER_BATCH]
        processados = 0
        ja_processados = 0
        recusados = 0

        for item in payload.itens:
            captured = _to_naive_utc(item.capturado_em)
            if captured > now + timedelta(minutes=5):
                recusados += 1
                results.append(
                    OnibusTerminalSyncItemResult(
                        chave_idempotencia=item.chave_idempotencia,
                        tipo=item.tipo,
                        status="RECUSADO",
                        codigo_erro="horario_futuro",
                        mensagem="Horário informado pelo aparelho está no futuro.",
                    )
                )
                continue

            if item.tipo == "CADASTRAR_MOTORISTA":
                res = _sync_offline_register_driver(
                    db, terminal=terminal, item=item, captured=captured
                )
                results.append(res)
                if res.status == "PROCESSADO":
                    processados += 1
                elif res.status == "JA_PROCESSADO":
                    ja_processados += 1
                else:
                    recusados += 1
                continue

            if item.tipo == "CADASTRAR_PASSAGEIRO":
                recusados += 1
                results.append(
                    OnibusTerminalSyncItemResult(
                        chave_idempotencia=item.chave_idempotencia,
                        tipo=item.tipo,
                        status="RECUSADO",
                        codigo_erro="cadastro_passageiro_terminal_desativado",
                        mensagem=(
                            "O cadastro de passageiros pelo app do motorista foi desativado. "
                            "Utilize o Portal RH ou o link de gestores."
                        ),
                    )
                )
                continue

            if terminal.id_veiculo is None:
                recusados += 1
                results.append(
                    OnibusTerminalSyncItemResult(
                        chave_idempotencia=item.chave_idempotencia,
                        tipo=item.tipo,
                        status="RECUSADO",
                        codigo_erro="terminal_sem_veiculo",
                        mensagem="Terminal não vinculado a um ônibus.",
                    )
                )
                continue

            if item.tipo == "ABRIR_VIAGEM":
                # Permite 2 viagens offline consecutivas (>90 min) sem encerramento explícito.
                if auto_close_expired_trips(db, now=captured) > 0:
                    db.commit()

                existing_trip = repository.get_viagem_by_idempotency(
                    db, str(item.chave_idempotencia)
                )
                if existing_trip is not None:
                    ja_processados += 1
                    results.append(
                        OnibusTerminalSyncItemResult(
                            chave_idempotencia=item.chave_idempotencia,
                            tipo=item.tipo,
                            status="JA_PROCESSADO",
                        )
                    )
                    continue

                driver, metodo, err = _resolve_offline_driver(
                    db,
                    terminal=terminal,
                    item=item,
                    pin_checks_budget=pin_checks_budget,
                )
                if driver is None or metodo is None:
                    recusados += 1
                    results.append(
                        OnibusTerminalSyncItemResult(
                            chave_idempotencia=item.chave_idempotencia,
                            tipo=item.tipo,
                            status="RECUSADO",
                            codigo_erro=err or "motorista_nao_reconhecido",
                            mensagem="Não foi possível validar o motorista na abertura offline.",
                        )
                    )
                    continue

                rota = None
                if item.id_rota is not None:
                    rota = repository.get_rota(db, item.id_rota)
                    if rota is None or not rota.ativo:
                        recusados += 1
                        results.append(
                            OnibusTerminalSyncItemResult(
                                chave_idempotencia=item.chave_idempotencia,
                                tipo=item.tipo,
                                status="RECUSADO",
                                codigo_erro="rota_invalida",
                                mensagem="Rota informada na abertura offline não encontrada.",
                            )
                        )
                        continue

                if (
                    repository.get_open_viagem_by_veiculo(db, terminal.id_veiculo) is not None
                    or repository.get_open_viagem_by_motorista(db, driver.id_pessoa) is not None
                ):
                    recusados += 1
                    results.append(
                        OnibusTerminalSyncItemResult(
                            chave_idempotencia=item.chave_idempotencia,
                            tipo=item.tipo,
                            status="RECUSADO",
                            codigo_erro="viagem_ja_aberta",
                            mensagem="Ônibus ou motorista já possuía viagem aberta.",
                        )
                    )
                    continue

                resolved_sentido = (
                    item.sentido
                    if item.sentido is not None
                    else (rota.sentido_padrao if rota is not None else None)
                )
                try:
                    repository.add_viagem(
                        db,
                        OnibusViagem(
                            codigo_viagem=str(uuid4()),
                            chave_idempotencia=str(item.chave_idempotencia),
                            id_veiculo=terminal.id_veiculo,
                            id_terminal=terminal.id_terminal,
                            id_rota=rota.id_rota if rota is not None else None,
                            sentido=resolved_sentido,
                            distancia_km=rota.distancia_km if rota is not None else None,
                            id_pessoa_motorista=driver.id_pessoa,
                            abertura_por=metodo,
                            iniciada_em=captured,
                            inicio_lat=item.lat,
                            inicio_lng=item.lng,
                            inicio_precisao_m=item.precisao_m,
                            aberta_offline=True,
                        ),
                    )
                    db.commit()
                    processados += 1
                    results.append(
                        OnibusTerminalSyncItemResult(
                            chave_idempotencia=item.chave_idempotencia,
                            tipo=item.tipo,
                            status="PROCESSADO",
                        )
                    )
                except IntegrityError:
                    db.rollback()
                    if (
                        repository.get_viagem_by_idempotency(db, str(item.chave_idempotencia))
                        is not None
                    ):
                        ja_processados += 1
                        results.append(
                            OnibusTerminalSyncItemResult(
                                chave_idempotencia=item.chave_idempotencia,
                                tipo=item.tipo,
                                status="JA_PROCESSADO",
                            )
                        )
                    else:
                        recusados += 1
                        results.append(
                            OnibusTerminalSyncItemResult(
                                chave_idempotencia=item.chave_idempotencia,
                                tipo=item.tipo,
                                status="RECUSADO",
                                codigo_erro="viagem_ja_aberta",
                                mensagem="Conflito ao abrir viagem offline (viagem já aberta).",
                            )
                        )
                continue

            if item.tipo == "EMBARQUE":
                existing_emb = repository.get_embarque_by_idempotency(
                    db, str(item.chave_idempotencia)
                )
                if existing_emb is not None:
                    ja_processados += 1
                    results.append(
                        OnibusTerminalSyncItemResult(
                            chave_idempotencia=item.chave_idempotencia,
                            tipo=item.tipo,
                            status="JA_PROCESSADO",
                        )
                    )
                    continue

                viagem = repository.find_viagem_for_timestamp(
                    db,
                    id_veiculo=terminal.id_veiculo,
                    capturado_em=captured,
                    timeout_minutes=timeout_min,
                )
                if viagem is None:
                    recusados += 1
                    results.append(
                        OnibusTerminalSyncItemResult(
                            chave_idempotencia=item.chave_idempotencia,
                            tipo=item.tipo,
                            status="RECUSADO",
                            codigo_erro="fora_da_janela_viagem",
                            mensagem=(
                                "Horário do registro está fora da janela de qualquer "
                                "viagem do ônibus."
                            ),
                        )
                    )
                    continue

                has_valid_images = item.imagens_base64 is not None and len(item.imagens_base64) == 2
                has_valid_vectors = item.leituras is not None and len(item.leituras) == 2
                if (
                    (not has_valid_images and not has_valid_vectors)
                    or item.versao_modelo != settings.onibus_versao_modelo_facial
                ):
                    recusados += 1
                    results.append(
                        OnibusTerminalSyncItemResult(
                            chave_idempotencia=item.chave_idempotencia,
                            tipo=item.tipo,
                            status="RECUSADO",
                            codigo_erro="modelo_facial_incompativel",
                            mensagem="Leituras ausentes ou versão do modelo incompatível.",
                        )
                    )
                    continue

                evidence_b64 = item.evidencia_jpeg
                if evidence_b64 is None and item.imagens_base64:
                    evidence_b64 = _prepare_evidence_jpeg_from_image(item.imagens_base64[0])

                try:
                    evidence_bytes = _decode_evidence_jpeg_bytes(evidence_b64)
                except APIError as exc:
                    db.rollback()
                    recusados += 1
                    results.append(
                        OnibusTerminalSyncItemResult(
                            chave_idempotencia=item.chave_idempotencia,
                            tipo=item.tipo,
                            status="RECUSADO",
                            codigo_erro=exc.code,
                            mensagem=exc.message,
                        )
                    )
                    continue

                try:
                    readings = service.resolve_reading_vectors(
                        imagens_base64=item.imagens_base64,
                        leituras=item.leituras,
                    )
                except APIError as exc:
                    if repository.has_duplicate_offline_tentativa(
                        db,
                        id_viagem=viagem.id_viagem,
                        id_terminal=terminal.id_terminal,
                        ocorrida_em=captured,
                        motivo="NAO_RECONHECIDO",
                    ):
                        ja_processados += 1
                        results.append(
                            OnibusTerminalSyncItemResult(
                                chave_idempotencia=item.chave_idempotencia,
                                tipo=item.tipo,
                                status="JA_PROCESSADO",
                            )
                        )
                        continue
                    id_evidencia_falha = _store_evidence_bytes(
                        db,
                        terminal=terminal,
                        raw_bytes=evidence_bytes,
                        capturada_em=captured,
                    )
                    repository.add_tentativa(
                        db,
                        OnibusTentativa(
                            ocorrida_em=captured,
                            id_terminal=terminal.id_terminal,
                            id_veiculo=terminal.id_veiculo,
                            id_viagem=viagem.id_viagem,
                            motivo="NAO_RECONHECIDO",
                            id_evidencia=id_evidencia_falha,
                            duracao_ms=item.duracao_ms,
                            latitude=item.lat,
                            longitude=item.lng,
                            precisao_m=item.precisao_m,
                            situacao="PENDENTE",
                        ),
                    )
                    db.commit()
                    recusados += 1
                    results.append(
                        OnibusTerminalSyncItemResult(
                            chave_idempotencia=item.chave_idempotencia,
                            tipo=item.tipo,
                            status="RECUSADO",
                            codigo_erro=exc.code,
                            mensagem=(
                                "Não foi possível extrair o rosto na sincronização; "
                                "pendência enviada à supervisão."
                            ),
                        )
                    )
                    continue

                candidates = face_matching.load_active_candidates(
                    db,
                    role="PASSAGEIRO",
                    expected_model_version=settings.onibus_versao_modelo_facial,
                    biometry_key=settings.onibus_biometria_key_bytes,
                )
                match = face_matching.match_two_readings(
                    readings,
                    candidates,
                    threshold=settings.onibus_limiar_facial,
                    margin=settings.onibus_margem_facial,
                )
                if match.status != "RECONHECIDO" or match.pessoa is None:
                    if repository.has_duplicate_offline_tentativa(
                        db,
                        id_viagem=viagem.id_viagem,
                        id_terminal=terminal.id_terminal,
                        ocorrida_em=captured,
                        motivo=match.status,
                    ):
                        ja_processados += 1
                        results.append(
                            OnibusTerminalSyncItemResult(
                                chave_idempotencia=item.chave_idempotencia,
                                tipo=item.tipo,
                                status="JA_PROCESSADO",
                            )
                        )
                        continue
                    id_evidencia_recusa = _store_evidence_bytes(
                        db,
                        terminal=terminal,
                        raw_bytes=evidence_bytes,
                        capturada_em=captured,
                    )
                    repository.add_tentativa(
                        db,
                        OnibusTentativa(
                            ocorrida_em=captured,
                            id_terminal=terminal.id_terminal,
                            id_veiculo=terminal.id_veiculo,
                            id_viagem=viagem.id_viagem,
                            motivo=match.status,
                            distancia_melhor=(
                                Decimal(f"{match.distancia_melhor:.4f}")
                                if match.distancia_melhor is not None
                                else None
                            ),
                            distancia_segunda=(
                                Decimal(f"{match.distancia_segunda:.4f}")
                                if match.distancia_segunda is not None
                                else None
                            ),
                            id_pessoa_candidata_1=(
                                match.candidata_1.id_pessoa
                                if match.candidata_1 is not None
                                else None
                            ),
                            id_pessoa_candidata_2=(
                                match.candidata_2.id_pessoa
                                if match.candidata_2 is not None
                                else None
                            ),
                            id_evidencia=id_evidencia_recusa,
                            duracao_ms=item.duracao_ms,
                            latitude=item.lat,
                            longitude=item.lng,
                            precisao_m=item.precisao_m,
                            situacao="PENDENTE",
                        ),
                    )
                    db.commit()
                    recusados += 1
                    results.append(
                        OnibusTerminalSyncItemResult(
                            chave_idempotencia=item.chave_idempotencia,
                            tipo=item.tipo,
                            status="RECUSADO",
                            codigo_erro=match.status.lower(),
                            mensagem=(
                                "Rosto não reconhecido na sincronização; "
                                "pendência enviada à supervisão."
                            ),
                        )
                    )
                    continue

                already = repository.get_embarque_by_viagem_pessoa(
                    db,
                    id_viagem=viagem.id_viagem,
                    id_pessoa=match.pessoa.id_pessoa,
                )
                if already is not None:
                    ja_processados += 1
                    results.append(
                        OnibusTerminalSyncItemResult(
                            chave_idempotencia=item.chave_idempotencia,
                            tipo=item.tipo,
                            status="JA_PROCESSADO",
                        )
                    )
                    continue

                embarque_time = max(captured, viagem.iniciada_em)
                saida_em = viagem.encerrada_em
                modo_saida = "FIM_VIAGEM" if saida_em is not None else None
                if saida_em is not None and embarque_time > saida_em:
                    embarque_time = saida_em
                elif saida_em is None:
                    open_trip_cap = viagem.iniciada_em + timedelta(minutes=timeout_min)
                    if embarque_time > open_trip_cap:
                        embarque_time = open_trip_cap

                try:
                    id_evidencia = _store_evidence_bytes(
                        db,
                        terminal=terminal,
                        raw_bytes=evidence_bytes,
                        capturada_em=captured,
                    )
                    if saida_em is None:
                        _close_previous_open_boarding_if_any(
                            db,
                            id_pessoa=match.pessoa.id_pessoa,
                            current_viagem_id=viagem.id_viagem,
                            now=embarque_time,
                            terminal=terminal,
                        )
                    repository.add_embarque(
                        db,
                        OnibusEmbarque(
                            codigo_embarque=str(uuid4()),
                            chave_idempotencia=str(item.chave_idempotencia),
                            id_viagem=viagem.id_viagem,
                            id_pessoa=match.pessoa.id_pessoa,
                            origem="FACIAL",
                            embarque_em=embarque_time,
                            registrado_offline=True,
                            recebido_em=now,
                            id_terminal=terminal.id_terminal,
                            distancia_facial=(
                                Decimal(f"{match.distancia_melhor:.4f}")
                                if match.distancia_melhor is not None
                                else None
                            ),
                            distancia_segunda=(
                                Decimal(f"{match.distancia_segunda:.4f}")
                                if match.distancia_segunda is not None
                                else None
                            ),
                            duracao_ms=item.duracao_ms,
                            id_evidencia=id_evidencia,
                            latitude=item.lat,
                            longitude=item.lng,
                            precisao_m=item.precisao_m,
                            sem_localizacao=(item.lat is None or item.lng is None),
                            saida_em=saida_em,
                            modo_saida=modo_saida,
                        ),
                    )
                    db.commit()
                    processados += 1
                    results.append(
                        OnibusTerminalSyncItemResult(
                            chave_idempotencia=item.chave_idempotencia,
                            tipo=item.tipo,
                            status="PROCESSADO",
                        )
                    )
                except IntegrityError:
                    db.rollback()
                    if (
                        repository.get_embarque_by_idempotency(
                            db, str(item.chave_idempotencia)
                        )
                        is not None
                        or repository.get_embarque_by_viagem_pessoa(
                            db,
                            id_viagem=viagem.id_viagem,
                            id_pessoa=match.pessoa.id_pessoa,
                        )
                        is not None
                    ):
                        ja_processados += 1
                        results.append(
                            OnibusTerminalSyncItemResult(
                                chave_idempotencia=item.chave_idempotencia,
                                tipo=item.tipo,
                                status="JA_PROCESSADO",
                            )
                        )
                    else:
                        recusados += 1
                        results.append(
                            OnibusTerminalSyncItemResult(
                                chave_idempotencia=item.chave_idempotencia,
                                tipo=item.tipo,
                                status="RECUSADO",
                                codigo_erro="conflito_embarque",
                                mensagem="Conflito ao persistir embarque offline.",
                            )
                        )
                continue

            # ENCERRAR_VIAGEM
            if repository.has_offline_close_event(
                db,
                id_terminal=terminal.id_terminal,
                chave_idempotencia=str(item.chave_idempotencia),
            ):
                ja_processados += 1
                results.append(
                    OnibusTerminalSyncItemResult(
                        chave_idempotencia=item.chave_idempotencia,
                        tipo=item.tipo,
                        status="JA_PROCESSADO",
                        mensagem="Encerramento offline já havia sido processado.",
                    )
                )
                continue

            viagem = repository.get_open_viagem_by_veiculo(db, terminal.id_veiculo)
            if viagem is None:
                ja_processados += 1
                results.append(
                    OnibusTerminalSyncItemResult(
                        chave_idempotencia=item.chave_idempotencia,
                        tipo=item.tipo,
                        status="JA_PROCESSADO",
                        mensagem="Viagem já estava encerrada.",
                    )
                )
                continue

            if captured < viagem.iniciada_em - timedelta(minutes=2):
                ja_processados += 1
                results.append(
                    OnibusTerminalSyncItemResult(
                        chave_idempotencia=item.chave_idempotencia,
                        tipo=item.tipo,
                        status="JA_PROCESSADO",
                        mensagem=(
                            "Encerramento offline pertence a uma viagem anterior já encerrada."
                        ),
                    )
                )
                continue

            if captured > viagem.iniciada_em + timedelta(minutes=timeout_min + 5):
                recusados += 1
                results.append(
                    OnibusTerminalSyncItemResult(
                        chave_idempotencia=item.chave_idempotencia,
                        tipo=item.tipo,
                        status="RECUSADO",
                        codigo_erro="fora_da_janela_viagem",
                        mensagem="Horário do encerramento offline está fora da janela da viagem.",
                    )
                )
                continue

            driver, metodo, err = _resolve_offline_driver(
                db,
                terminal=terminal,
                item=item,
                pin_checks_budget=pin_checks_budget,
            )
            if driver is None or metodo is None:
                recusados += 1
                results.append(
                    OnibusTerminalSyncItemResult(
                        chave_idempotencia=item.chave_idempotencia,
                        tipo=item.tipo,
                        status="RECUSADO",
                        codigo_erro=err or "motorista_nao_reconhecido",
                        mensagem="Não foi possível validar o motorista no encerramento offline.",
                    )
                )
                continue

            close_at = max(captured, viagem.iniciada_em)
            max_emb = repository.get_max_embarque_em_for_viagem(db, viagem.id_viagem)
            if max_emb is not None and max_emb > close_at:
                close_at = max_emb
            closed_trip_id = viagem.id_viagem
            try:
                viagem.encerrada_em = close_at
                viagem.encerrada_por = "MOTORISTA"
                viagem.encerramento_por = metodo
                viagem.fim_lat = item.lat
                viagem.fim_lng = item.lng
                repository.close_open_embarques_for_viagem(
                    db,
                    id_viagem=viagem.id_viagem,
                    saida_em=close_at,
                    modo_saida="FIM_VIAGEM",
                )
                repository.add_evento(
                    db,
                    entidade_tipo="VIAGEM",
                    entidade_id=viagem.id_viagem,
                    tipo_evento="VIAGEM_ENCERRADA_OFFLINE",
                    id_terminal_ator=terminal.id_terminal,
                    ocorrido_em=now,
                    detalhes={
                        "chave_idempotencia": str(item.chave_idempotencia),
                        "encerrada_em": close_at.isoformat(),
                    },
                )
                db.commit()
                cobli_service.invalidate_trip_live_cache(closed_trip_id)
                closed_viagem_ids.append(closed_trip_id)
                processados += 1
                results.append(
                    OnibusTerminalSyncItemResult(
                        chave_idempotencia=item.chave_idempotencia,
                        tipo=item.tipo,
                        status="PROCESSADO",
                    )
                )
            except IntegrityError:
                db.rollback()
                recusados += 1
                results.append(
                    OnibusTerminalSyncItemResult(
                        chave_idempotencia=item.chave_idempotencia,
                        tipo=item.tipo,
                        status="RECUSADO",
                        codigo_erro="conflito_encerramento",
                        mensagem="Conflito ao encerrar viagem offline.",
                    )
                )

        # Garante fechamento automático caso uma viagem aberta offline já tenha passado de 90 min.
        if auto_close_expired_trips(db, now=now) > 0:
            db.commit()

        return (
            OnibusTerminalSyncResponse(
                processados=processados,
                ja_processados=ja_processados,
                recusados=recusados,
                itens=results,
            ),
            closed_viagem_ids,
        )
    except APIError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        raise _db_unavailable(db, exc) from exc


def sync_offline_batch(
    db: Session,
    *,
    terminal: OnibusTerminal,
    payload: OnibusTerminalSyncRequest,
) -> OnibusTerminalSyncResponse:
    """Processa fila offline em ordem (idempotente por chave, valida janela da viagem)."""
    response, _ = sync_offline_batch_with_closed_ids(db, terminal=terminal, payload=payload)
    return response
