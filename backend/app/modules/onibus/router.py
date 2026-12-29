"""Endpoints HTTP do módulo Controle do Ônibus (``/api/v1/onibus``).

Agrupa duas superfícies com modelos de autenticação isolados:
- **Portal RH e Supervisão:** sessão por cookie, validação CSRF nas mutações e
  permissões ``ONIBUS:VER``, ``ONIBUS:REGISTRAR_MANUAL``, ``ONIBUS:EXPORTAR`` e
  ``ONIBUS:ADMINISTRAR``;
- **Terminal Embarcado (``/terminal/*``):** cabeçalho dedicado ``X-Terminal-Token``
  sem sessão de usuário humano, além de tokens HMAC curtos para ações do motorista e
  cadastro via PIN universal.
"""

from __future__ import annotations

from datetime import date
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, Header, Query, Request, Response, status

from app.api.v1 import dependencies as api_dependencies
from app.api.v1.dependencies import (
    CsrfProtectedAuth,
    CurrentAuth,
    DatabaseSession,
    require_permission,
)
from app.core.exceptions import PermissionDeniedError
from app.modules.access_control.catalog import PermissionCode
from app.modules.access_control.service import AuthorizationContext

from . import (
    analytics_service,
    cobli_service,
    convite_gestor_service,
    management_service,
    service,
    terminal_service,
)
from .models import OnibusConviteGestor, OnibusTerminal
from .schemas import (
    OnibusBiometriaRecusaRequest,
    OnibusBiometriaSituacao,
    OnibusBiometriaTesteRequest,
    OnibusBiometriaTesteResponse,
    OnibusBiometriaUpsertRequest,
    OnibusCadastroGestorContextResponse,
    OnibusCadastroGestorPessoaRequest,
    OnibusCadastroGestorPessoaResponse,
    OnibusConviteGestorCreate,
    OnibusConviteGestorEmitidoResponse,
    OnibusConviteGestorResponse,
    OnibusGestaoCloseTripRequest,
    OnibusGestaoOpenTripRequest,
    OnibusIndicadorEmbarquePage,
    OnibusIndicadoresResponse,
    OnibusMetricasReconhecimentoResponse,
    OnibusPainelResponse,
    OnibusPairingCodeResponse,
    OnibusPendenciaDescartarRequest,
    OnibusPendenciaPage,
    OnibusPendenciaRegistrarRequest,
    OnibusPessoaCreate,
    OnibusPessoaCsvImportRequest,
    OnibusPessoaCsvImportResponse,
    OnibusPessoaEmbarquePage,
    OnibusPessoaPage,
    OnibusPessoaPapelFiltro,
    OnibusPessoaPinInput,
    OnibusPessoaResponse,
    OnibusPessoaSearchItem,
    OnibusPessoaUpdate,
    OnibusPessoaUsoPage,
    OnibusPessoaUsoSort,
    OnibusRegistroManualAvulsoRequest,
    OnibusRegistroManualResponse,
    OnibusRotaCreate,
    OnibusRotaResponse,
    OnibusRotaUpdate,
    OnibusSentido,
    OnibusTentativaSituacao,
    OnibusTerminalABordoItem,
    OnibusTerminalBoardRequest,
    OnibusTerminalBoardResponse,
    OnibusTerminalCloseTripRequest,
    OnibusTerminalCloseTripResponse,
    OnibusTerminalContextResponse,
    OnibusTerminalCreate,
    OnibusTerminalDriverConfirmResponse,
    OnibusTerminalDriverPinRequest,
    OnibusTerminalIdentifyDriverRequest,
    OnibusTerminalOpenTripRequest,
    OnibusTerminalPairRequest,
    OnibusTerminalPairResponse,
    OnibusTerminalRegisterDriverRequest,
    OnibusTerminalRegisterDriverResponse,
    OnibusTerminalResponse,
    OnibusTerminalSyncRequest,
    OnibusTerminalSyncResponse,
    OnibusTerminalUniversalPinAuthRequest,
    OnibusTerminalUniversalPinAuthResponse,
    OnibusTerminalUpdate,
    OnibusTerminalViagemAberta,
    OnibusUniversalCadastroPinStatusResponse,
    OnibusVeiculoCreate,
    OnibusVeiculoResponse,
    OnibusVeiculoUpdate,
    OnibusViagemDetailResponse,
    OnibusViagemPage,
    OnibusViagemStatusFiltro,
    OnibusViagemSummaryItem,
    OnibusViagemTrajetoResponse,
)

router = APIRouter(prefix="/onibus", tags=["Ônibus"])

def _require_any_onibus_permission(*permission_codes: str):
    """Aceita qualquer uma das permissões listadas delegando ao ``require_permission``."""

    def dependency(
        db: DatabaseSession,
        auth: CurrentAuth,
    ) -> AuthorizationContext:
        last_error: PermissionDeniedError | None = None
        for code in permission_codes:
            try:
                return api_dependencies.access_control_service.require_permission(
                    db,
                    id_usuario=auth.user.id_usuario,
                    permission_code=code,
                )
            except PermissionDeniedError as exc:
                last_error = exc
        raise last_error or PermissionDeniedError()

    return dependency


_view_access = require_permission(PermissionCode.BUS_VIEW)
_admin_access = require_permission(PermissionCode.BUS_ADMIN)
_manual_access = require_permission(PermissionCode.BUS_MANUAL_REGISTER)
_export_access = require_permission(PermissionCode.BUS_EXPORT)
_view_or_manual_access = _require_any_onibus_permission(
    PermissionCode.BUS_VIEW, PermissionCode.BUS_MANUAL_REGISTER
)
_view_or_admin_access = _require_any_onibus_permission(
    PermissionCode.BUS_VIEW, PermissionCode.BUS_ADMIN
)


def _csv_response(content: str, *, filename: str) -> Response:
    """Monta resposta HTTP ``text/csv`` em UTF-8 com cabeçalhos de segurança e ``no-store``."""
    return Response(
        content=content.encode("utf-8"),
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
            "Pragma": "no-cache",
            "X-Content-Type-Options": "nosniff",
        },
    )


def _no_store(response: Response) -> None:
    """Impede cache em navegador ou proxy para respostas contendo dados operacionais/LGPD."""
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"


# ---------------------------------------------------------------------------
# Veículos (Ônibus)
# ---------------------------------------------------------------------------


@router.get("/veiculos", response_model=list[OnibusVeiculoResponse])
def list_veiculos(
    db: DatabaseSession,
    response: Response,
    ativo: bool | None = None,
    access: AuthorizationContext = Depends(_view_or_admin_access),  # noqa: B008
) -> list[OnibusVeiculoResponse]:
    """Lista os ônibus cadastrados."""
    _no_store(response)
    return service.list_veiculos(db, access=access, ativo=ativo)


@router.post(
    "/veiculos",
    response_model=OnibusVeiculoResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_veiculo(
    payload: OnibusVeiculoCreate,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusVeiculoResponse:
    """Cadastra um novo ônibus."""
    _no_store(response)
    return service.create_veiculo(db, payload=payload, access=access)


@router.patch("/veiculos/{id_veiculo}", response_model=OnibusVeiculoResponse)
def update_veiculo(
    id_veiculo: int,
    payload: OnibusVeiculoUpdate,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusVeiculoResponse:
    """Atualiza ou inativa um ônibus cadastrado."""
    _no_store(response)
    return service.update_veiculo(db, id_veiculo=id_veiculo, payload=payload, access=access)


@router.post("/veiculos/{id_veiculo}/vincular-cobli", response_model=OnibusVeiculoResponse)
def sync_veiculo_cobli(
    id_veiculo: int,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusVeiculoResponse:
    """Cruza a placa do ônibus na API da Cobli e grava o vínculo do rastreador."""
    _no_store(response)
    return cobli_service.sync_veiculo_cobli(db, id_veiculo=id_veiculo, access=access)


# ---------------------------------------------------------------------------
# Rotas
# ---------------------------------------------------------------------------


@router.get("/rotas", response_model=list[OnibusRotaResponse])
def list_rotas(
    db: DatabaseSession,
    response: Response,
    ativo: bool | None = None,
    access: AuthorizationContext = Depends(_view_or_admin_access),  # noqa: B008
) -> list[OnibusRotaResponse]:
    """Lista as rotas de ônibus ordenadas por horário previsto."""
    _no_store(response)
    return service.list_rotas(db, access=access, ativo=ativo)


@router.post(
    "/rotas",
    response_model=OnibusRotaResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_rota(
    payload: OnibusRotaCreate,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusRotaResponse:
    """Cadastra uma nova rota com distância em KM e horário previsto."""
    _no_store(response)
    return service.create_rota(db, payload=payload, access=access)


@router.patch("/rotas/{id_rota}", response_model=OnibusRotaResponse)
def update_rota(
    id_rota: int,
    payload: OnibusRotaUpdate,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusRotaResponse:
    """Atualiza ou inativa uma rota cadastrada."""
    _no_store(response)
    return service.update_rota(db, id_rota=id_rota, payload=payload, access=access)


# ---------------------------------------------------------------------------
# Terminais (Celulares fixos — Abordagem B)
# ---------------------------------------------------------------------------


@router.get("/terminais", response_model=list[OnibusTerminalResponse])
def list_terminais(
    db: DatabaseSession,
    response: Response,
    ativo: bool | None = None,
    access: AuthorizationContext = Depends(_view_or_admin_access),  # noqa: B008
) -> list[OnibusTerminalResponse]:
    """Lista os terminais cadastrados e seu estado de pareamento."""
    _no_store(response)
    return service.list_terminais(db, access=access, ativo=ativo)


@router.post(
    "/terminais",
    response_model=OnibusTerminalResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_terminal(
    payload: OnibusTerminalCreate,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusTerminalResponse:
    """Cadastra um novo aparelho terminal (fixo no ônibus ou reserva)."""
    _no_store(response)
    return service.create_terminal(db, payload=payload, access=access)


@router.patch("/terminais/{id_terminal}", response_model=OnibusTerminalResponse)
def update_terminal(
    id_terminal: int,
    payload: OnibusTerminalUpdate,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusTerminalResponse:
    """Atualiza vínculo ou desativa o terminal (revogando a credencial na hora)."""
    _no_store(response)
    return service.update_terminal(db, id_terminal=id_terminal, payload=payload, access=access)


@router.post(
    "/terminais/{id_terminal}/codigo-pareamento",
    response_model=OnibusPairingCodeResponse,
)
def generate_terminal_pairing_code(
    id_terminal: int,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusPairingCodeResponse:
    """Gera código de pareamento (sem expiração e reutilizável por padrão) exibido uma única vez."""
    _no_store(response)
    return service.generate_terminal_pairing_code(db, id_terminal=id_terminal, access=access)


@router.get(
    "/config/pin-cadastro-motorista",
    response_model=OnibusUniversalCadastroPinStatusResponse,
)
def get_universal_driver_register_pin_status(
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_view_or_admin_access),  # noqa: B008
) -> OnibusUniversalCadastroPinStatusResponse:
    """Informa se o PIN universal de cadastro de motoristas no aplicativo está configurado."""
    _no_store(response)
    return service.get_universal_cadastro_pin_status(db, access=access)


@router.put(
    "/config/pin-cadastro-motorista",
    response_model=OnibusUniversalCadastroPinStatusResponse,
)
def set_universal_driver_register_pin(
    payload: OnibusPessoaPinInput,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusUniversalCadastroPinStatusResponse:
    """Define ou altera o PIN universal usado no aplicativo para cadastrar novos motoristas."""
    _no_store(response)
    return service.set_universal_cadastro_pin(db, payload=payload, access=access)


@router.delete(
    "/config/pin-cadastro-motorista",
    response_model=OnibusUniversalCadastroPinStatusResponse,
)
def clear_universal_driver_register_pin(
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusUniversalCadastroPinStatusResponse:
    """Desativa o PIN universal de cadastro de motoristas no aplicativo."""
    _no_store(response)
    return service.clear_universal_cadastro_pin(db, access=access)


# ---------------------------------------------------------------------------
# Pessoas (Colaboradores e Motoristas)
# ---------------------------------------------------------------------------


@router.get("/pessoas/busca", response_model=list[OnibusPessoaSearchItem])
def search_active_pessoas(
    db: DatabaseSession,
    response: Response,
    q: str = Query(min_length=3, max_length=100),
    access: AuthorizationContext = Depends(_manual_access),  # noqa: B008
) -> list[OnibusPessoaSearchItem]:
    """Busca rápida de pessoas ativas por nome ou matrícula para a supervisão."""
    _no_store(response)
    return service.search_active_pessoas(db, query=q, access=access)


@router.get("/pessoas", response_model=OnibusPessoaPage)
def list_pessoas(
    db: DatabaseSession,
    response: Response,
    ativo: bool | None = None,
    papel: OnibusPessoaPapelFiltro = "TODOS",
    biometria_situacao: OnibusBiometriaSituacao | None = None,
    busca: str | None = Query(default=None, max_length=120),
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    access: AuthorizationContext = Depends(_view_or_admin_access),  # noqa: B008
) -> OnibusPessoaPage:
    """Lista colaboradores e motoristas com filtros e contagem de templates faciais."""
    _no_store(response)
    return service.list_pessoas(
        db,
        access=access,
        ativo=ativo,
        papel=papel,
        biometria_situacao=biometria_situacao,
        busca=busca,
        limit=limit,
        offset=offset,
    )


@router.get("/pessoas/uso/export.csv")
def export_pessoas_uso_csv(
    db: DatabaseSession,
    de: date | None = None,
    ate: date | None = None,
    id_rota: int | None = Query(default=None, ge=1),
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    id_pessoa: int | None = Query(default=None, ge=1),
    busca: str | None = Query(default=None, max_length=120),
    access: AuthorizationContext = Depends(_export_access),  # noqa: B008
) -> Response:
    """Exporta uso por colaborador em CSV auditado."""
    content = analytics_service.export_pessoas_uso_csv(
        db,
        access=access,
        de=de,
        ate=ate,
        id_rota=id_rota,
        sem_rota=sem_rota,
        sentido=sentido,
        id_pessoa=id_pessoa,
        busca=busca,
    )
    return _csv_response(content, filename="onibus-uso-por-colaborador.csv")


@router.get("/pessoas/uso", response_model=OnibusPessoaUsoPage)
def list_pessoas_uso(
    db: DatabaseSession,
    response: Response,
    de: date | None = None,
    ate: date | None = None,
    id_rota: int | None = Query(default=None, ge=1),
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    id_pessoa: int | None = Query(default=None, ge=1),
    busca: str | None = Query(default=None, max_length=120),
    ordenacao: OnibusPessoaUsoSort = "viagens_desc",
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
) -> OnibusPessoaUsoPage:
    """Lista viagens por colaborador no período com ordenação e média."""
    _no_store(response)
    return analytics_service.list_pessoas_uso(
        db,
        access=access,
        de=de,
        ate=ate,
        id_rota=id_rota,
        sem_rota=sem_rota,
        sentido=sentido,
        id_pessoa=id_pessoa,
        busca=busca,
        ordenacao=ordenacao,
        limit=limit,
        offset=offset,
    )


@router.get("/pessoas/{id_pessoa}/embarques", response_model=OnibusPessoaEmbarquePage)
def list_pessoa_embarques(
    id_pessoa: int,
    db: DatabaseSession,
    response: Response,
    de: date | None = None,
    ate: date | None = None,
    id_rota: int | None = Query(default=None, ge=1),
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
) -> OnibusPessoaEmbarquePage:
    """Lista o histórico individual de embarques de um colaborador."""
    _no_store(response)
    return analytics_service.list_pessoa_embarques(
        db,
        id_pessoa=id_pessoa,
        access=access,
        de=de,
        ate=ate,
        id_rota=id_rota,
        sem_rota=sem_rota,
        sentido=sentido,
        limit=limit,
        offset=offset,
    )


@router.get("/pessoas/{id_pessoa}", response_model=OnibusPessoaResponse)
def get_pessoa(
    id_pessoa: int,
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_view_or_admin_access),  # noqa: B008
) -> OnibusPessoaResponse:
    """Detalha um colaborador ou motorista cadastrado."""
    _no_store(response)
    return service.get_pessoa(db, id_pessoa=id_pessoa, access=access)


@router.post(
    "/pessoas",
    response_model=OnibusPessoaResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_pessoa(
    payload: OnibusPessoaCreate,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusPessoaResponse:
    """Cadastra um novo colaborador passageiro e/ou motorista."""
    _no_store(response)
    return service.create_pessoa(db, payload=payload, access=access)


@router.patch("/pessoas/{id_pessoa}", response_model=OnibusPessoaResponse)
def update_pessoa(
    id_pessoa: int,
    payload: OnibusPessoaUpdate,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusPessoaResponse:
    """Atualiza colaborador/motorista; inativação apaga vetores faciais imediatamente (LGPD)."""
    _no_store(response)
    return service.update_pessoa(db, id_pessoa=id_pessoa, payload=payload, access=access)


@router.put("/pessoas/{id_pessoa}/pin", response_model=OnibusPessoaResponse)
def set_driver_pin(
    id_pessoa: int,
    payload: OnibusPessoaPinInput,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusPessoaResponse:
    """Define ou altera o PIN de 6 a 8 dígitos do motorista (salvo apenas como hash Argon2)."""
    _no_store(response)
    return service.set_driver_pin(db, id_pessoa=id_pessoa, payload=payload, access=access)


@router.post("/pessoas/importar", response_model=OnibusPessoaCsvImportResponse)
def import_pessoas_csv(
    payload: OnibusPessoaCsvImportRequest,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusPessoaCsvImportResponse:
    """Prévia (confirmar=false) ou importação atômica em lote (confirmar=true) de pessoas."""
    _no_store(response)
    return service.import_pessoas_csv(db, payload=payload, access=access)


# ---------------------------------------------------------------------------
# Biometria Facial e Termo LGPD
# ---------------------------------------------------------------------------


@router.put("/pessoas/{id_pessoa}/biometria", response_model=OnibusPessoaResponse)
def upsert_biometria(
    id_pessoa: int,
    payload: OnibusBiometriaUpsertRequest,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusPessoaResponse:
    """Cadastra ou substitui 3 a 5 vetores faciais criptografados com ciência do termo LGPD."""
    _no_store(response)
    return service.upsert_biometria(db, id_pessoa=id_pessoa, payload=payload, access=access)


@router.delete("/pessoas/{id_pessoa}/biometria", response_model=OnibusPessoaResponse)
def delete_biometria(
    id_pessoa: int,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusPessoaResponse:
    """Exclui fisicamente os vetores faciais da pessoa (LGPD)."""
    _no_store(response)
    return service.delete_biometria(db, id_pessoa=id_pessoa, access=access)


@router.post("/pessoas/{id_pessoa}/biometria/recusa", response_model=OnibusPessoaResponse)
def refuse_biometria(
    id_pessoa: int,
    payload: OnibusBiometriaRecusaRequest,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusPessoaResponse:
    """Registra a recusa formal da biometria e apaga eventuais vetores cadastrados."""
    _no_store(response)
    return service.refuse_biometria(db, id_pessoa=id_pessoa, payload=payload, access=access)


@router.post("/pessoas/{id_pessoa}/biometria/testar", response_model=OnibusBiometriaTesteResponse)
def test_biometria(
    id_pessoa: int,
    payload: OnibusBiometriaTesteRequest,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusBiometriaTesteResponse:
    """Testa o reconhecimento 1:N imediato após o cadastro facial no Portal."""
    _no_store(response)
    return service.test_biometria(db, id_pessoa=id_pessoa, payload=payload, access=access)


# ---------------------------------------------------------------------------
# Terminal do Ônibus (Abordagem B — X-Terminal-Token dedicado)
# ---------------------------------------------------------------------------


def _current_terminal(
    db: DatabaseSession,
    x_terminal_token: str | None = Header(default=None, alias="X-Terminal-Token"),
) -> OnibusTerminal:
    """Dependência FastAPI que autentica o aparelho do ônibus pelo ``X-Terminal-Token``."""
    return terminal_service.authenticate_terminal(db, raw_token=x_terminal_token)


@router.post("/terminal/parear", response_model=OnibusTerminalPairResponse)
def pair_terminal(
    payload: OnibusTerminalPairRequest,
    request: Request,
    db: DatabaseSession,
    response: Response,
) -> OnibusTerminalPairResponse:
    """Troca o código de pareamento de 8 chars pelo token opaco do terminal."""
    _no_store(response)
    client_ip = request.client.host if request.client else "unknown"
    return terminal_service.pair_terminal(db, payload=payload, client_ip=client_ip)


@router.get("/terminal/contexto", response_model=OnibusTerminalContextResponse)
def get_terminal_contexto(
    db: DatabaseSession,
    response: Response,
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> OnibusTerminalContextResponse:
    """Devolve ônibus vinculado, viagem aberta, rotas ativas e parâmetros do modelo facial."""
    _no_store(response)
    return terminal_service.get_contexto(db, terminal=terminal)


@router.post(
    "/terminal/identificar-motorista",
    response_model=OnibusTerminalDriverConfirmResponse,
)
def identify_driver_facial(
    payload: OnibusTerminalIdentifyDriverRequest,
    db: DatabaseSession,
    response: Response,
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> OnibusTerminalDriverConfirmResponse:
    """Reconhece o motorista pelo rosto e emite token curto (60 s) para abrir/encerrar viagem."""
    _no_store(response)
    return terminal_service.identify_driver_facial(db, terminal=terminal, payload=payload)


@router.post("/terminal/motorista-pin", response_model=OnibusTerminalDriverConfirmResponse)
def identify_driver_pin(
    payload: OnibusTerminalDriverPinRequest,
    db: DatabaseSession,
    response: Response,
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> OnibusTerminalDriverConfirmResponse:
    """Autentica o motorista por matrícula + PIN (com rate limit) e emite token temporário."""
    _no_store(response)
    return terminal_service.identify_driver_pin(db, terminal=terminal, payload=payload)


@router.post(
    "/terminal/cadastro-motorista/autorizar",
    response_model=OnibusTerminalUniversalPinAuthResponse,
)
def authorize_terminal_driver_register(
    payload: OnibusTerminalUniversalPinAuthRequest,
    db: DatabaseSession,
    response: Response,
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> OnibusTerminalUniversalPinAuthResponse:
    """Valida o PIN universal do RH (com rate limit) para liberar cadastro de motorista no app."""
    _no_store(response)
    return terminal_service.authorize_universal_driver_register(
        db,
        terminal=terminal,
        payload=payload,
    )


@router.post(
    "/terminal/motoristas",
    response_model=OnibusTerminalRegisterDriverResponse,
    status_code=status.HTTP_201_CREATED,
)
def register_terminal_driver(
    payload: OnibusTerminalRegisterDriverRequest,
    db: DatabaseSession,
    response: Response,
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> OnibusTerminalRegisterDriverResponse:
    """Cadastra novo motorista (nome, biometria e PIN opcional) via PIN universal."""
    _no_store(response)
    return terminal_service.register_driver(db, terminal=terminal, payload=payload)


@router.post(
    "/terminal/viagens",
    response_model=OnibusTerminalViagemAberta,
    status_code=status.HTTP_201_CREATED,
)
def open_terminal_trip(
    payload: OnibusTerminalOpenTripRequest,
    db: DatabaseSession,
    response: Response,
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> OnibusTerminalViagemAberta:
    """Abre a viagem do ônibus usando o token do motorista (rota e GPS opcionais — 1A)."""
    _no_store(response)
    return terminal_service.open_trip(db, terminal=terminal, payload=payload)


@router.post("/terminal/embarques", response_model=OnibusTerminalBoardResponse)
def register_terminal_boarding(
    payload: OnibusTerminalBoardRequest,
    db: DatabaseSession,
    response: Response,
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> OnibusTerminalBoardResponse:
    """Registra embarque facial (201 novo, 200 já registrado, 422 falha, 409 sem viagem)."""
    _no_store(response)
    code, result = terminal_service.register_boarding(db, terminal=terminal, payload=payload)
    response.status_code = code
    return result


@router.get("/terminal/a-bordo", response_model=list[OnibusTerminalABordoItem])
def list_terminal_a_bordo(
    db: DatabaseSession,
    response: Response,
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> list[OnibusTerminalABordoItem]:
    """Lista os colaboradores atualmente a bordo na viagem aberta do ônibus."""
    _no_store(response)
    return terminal_service.list_a_bordo(db, terminal=terminal)


@router.post(
    "/terminal/viagens/atual/encerrar",
    response_model=OnibusTerminalCloseTripResponse,
)
def close_terminal_trip(
    payload: OnibusTerminalCloseTripRequest,
    db: DatabaseSession,
    response: Response,
    background_tasks: BackgroundTasks,
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> OnibusTerminalCloseTripResponse:
    """Encerra a viagem atual com confirmação do motorista e saída automática de todos a bordo."""
    _no_store(response)
    summary, closed_viagem_id = terminal_service.close_current_trip_with_id(
        db,
        terminal=terminal,
        payload=payload,
    )
    background_tasks.add_task(cobli_service.sync_viagem_trajeto_in_background, closed_viagem_id)
    return summary


@router.post("/terminal/sincronizar", response_model=OnibusTerminalSyncResponse)
def sync_terminal_offline(
    payload: OnibusTerminalSyncRequest,
    db: DatabaseSession,
    response: Response,
    background_tasks: BackgroundTasks,
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> OnibusTerminalSyncResponse:
    """Sincroniza em ordem os registros enfileirados offline no celular do ônibus."""
    _no_store(response)
    sync_resp, closed_viagem_ids = terminal_service.sync_offline_batch_with_closed_ids(
        db, terminal=terminal, payload=payload
    )
    for viagem_id in closed_viagem_ids:
        background_tasks.add_task(cobli_service.sync_viagem_trajeto_in_background, viagem_id)
    return sync_resp


# ---------------------------------------------------------------------------
# Gestão (Painel Agora), Supervisão e Evidências
# ---------------------------------------------------------------------------


@router.get("/painel", response_model=OnibusPainelResponse)
def get_painel_agora(
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
) -> OnibusPainelResponse:
    """Visão ao vivo do Controle do Ônibus (viagens abertas, a bordo, terminais e KPIs)."""
    _no_store(response)
    return management_service.get_painel(db, access=access)


@router.get("/pendencias", response_model=OnibusPendenciaPage)
def list_pendencias(
    db: DatabaseSession,
    response: Response,
    situacao: Literal["PENDENTE", "REGISTRADA", "DESCARTADA", "VENCIDA", "TODAS"] = "PENDENTE",
    id_viagem: int | None = Query(default=None, ge=1),
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    access: AuthorizationContext = Depends(_manual_access),  # noqa: B008
) -> OnibusPendenciaPage:
    """Lista pendências de reconhecimento com sugestões e situação da foto de evidência."""
    _no_store(response)
    return management_service.list_pendencias(
        db,
        access=access,
        situacao=None if situacao == "TODAS" else situacao,
        id_viagem=id_viagem,
        limit=limit,
        offset=offset,
    )


@router.post(
    "/pendencias/{id_tentativa}/registrar",
    response_model=OnibusRegistroManualResponse,
)
def resolve_pendencia_registrar(
    id_tentativa: int,
    payload: OnibusPendenciaRegistrarRequest,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_manual_access),  # noqa: B008
) -> OnibusRegistroManualResponse:
    """Registra embarque MANUAL_SUPERVISAO a partir de uma pendência do terminal."""
    _no_store(response)
    return management_service.resolve_pendencia_registrar(
        db,
        id_tentativa=id_tentativa,
        payload=payload,
        access=access,
    )


@router.post(
    "/pendencias/{id_tentativa}/descartar",
    status_code=status.HTTP_204_NO_CONTENT,
)
def discard_pendencia(
    id_tentativa: int,
    payload: OnibusPendenciaDescartarRequest,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_manual_access),  # noqa: B008
) -> Response:
    """Descarta uma pendência de reconhecimento com justificativa auditada."""
    _no_store(response)
    management_service.discard_pendencia(
        db,
        id_tentativa=id_tentativa,
        payload=payload,
        access=access,
    )
    response.status_code = status.HTTP_204_NO_CONTENT
    return response


@router.post(
    "/viagens/{codigo_viagem}/registros-manuais",
    response_model=OnibusRegistroManualResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_manual_boarding(
    codigo_viagem: UUID,
    payload: OnibusRegistroManualAvulsoRequest,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    idempotency_key: UUID | None = Header(default=None, alias="Idempotency-Key"),  # noqa: B008
    access: AuthorizationContext = Depends(_manual_access),  # noqa: B008
) -> OnibusRegistroManualResponse:
    """Registra embarque manual avulso dentro da janela da viagem (até 24h após encerrar)."""
    _no_store(response)
    return management_service.create_manual_boarding(
        db,
        codigo_viagem=codigo_viagem,
        payload=payload,
        idempotency_key=idempotency_key,
        access=access,
    )


@router.get("/evidencias/{id_evidencia}")
def get_evidencia_image(
    id_evidencia: int,
    db: DatabaseSession,
    access: AuthorizationContext = Depends(_view_or_manual_access),  # noqa: B008
) -> Response:
    """Devolve foto JPEG descriptografada (sem cache) e grava evento EVIDENCIA_VISUALIZADA."""
    jpeg_bytes = management_service.get_evidencia_image(
        db,
        id_evidencia=id_evidencia,
        access=access,
    )
    return Response(
        content=jpeg_bytes,
        media_type="image/jpeg",
        headers={
            "Cache-Control": "no-store",
            "Pragma": "no-cache",
            "X-Content-Type-Options": "nosniff",
        },
    )


# ---------------------------------------------------------------------------
# Viagens (Histórico, Detalhe, Abertura/Encerramento Gestão e CSV)
# ---------------------------------------------------------------------------


@router.get("/viagens/export.csv")
def export_viagens_csv(
    db: DatabaseSession,
    de: date | None = None,
    ate: date | None = None,
    id_veiculo: int | None = Query(default=None, ge=1),
    id_rota: int | None = Query(default=None, ge=1),
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    status_filtro: OnibusViagemStatusFiltro = Query(  # noqa: B008
        default="TODAS", alias="status"
    ),
    access: AuthorizationContext = Depends(_export_access),  # noqa: B008
) -> Response:
    """Exporta histórico de viagens em CSV auditado (sem fotos de evidência)."""
    content = analytics_service.export_viagens_csv(
        db,
        access=access,
        de=de,
        ate=ate,
        id_veiculo=id_veiculo,
        id_rota=id_rota,
        sem_rota=sem_rota,
        sentido=sentido,
        status=status_filtro,
    )
    return _csv_response(content, filename="onibus-viagens.csv")


@router.get("/viagens", response_model=OnibusViagemPage)
def list_viagens(
    db: DatabaseSession,
    response: Response,
    de: date | None = None,
    ate: date | None = None,
    id_veiculo: int | None = Query(default=None, ge=1),
    id_rota: int | None = Query(default=None, ge=1),
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    status_filtro: OnibusViagemStatusFiltro = Query(  # noqa: B008
        default="TODAS", alias="status"
    ),
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
) -> OnibusViagemPage:
    """Histórico paginado de viagens com filtros por período, ônibus, rota e situação."""
    _no_store(response)
    return management_service.list_viagens(
        db,
        access=access,
        de=de,
        ate=ate,
        id_veiculo=id_veiculo,
        id_rota=id_rota,
        sem_rota=sem_rota,
        sentido=sentido,
        status=status_filtro,
        limit=limit,
        offset=offset,
    )


@router.post(
    "/viagens",
    response_model=OnibusViagemSummaryItem,
    status_code=status.HTTP_201_CREATED,
)
def open_trip_gestao(
    payload: OnibusGestaoOpenTripRequest,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    idempotency_key: UUID | None = Header(default=None, alias="Idempotency-Key"),  # noqa: B008
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusViagemSummaryItem:
    """Abre viagem sem terminal pela gestão (ONIBUS:ADMINISTRAR) com motivo auditado."""
    _no_store(response)
    return management_service.open_trip_gestao(
        db,
        payload=payload,
        idempotency_key=idempotency_key,
        access=access,
    )


@router.get("/viagens/{codigo_viagem}", response_model=OnibusViagemDetailResponse)
def get_viagem_detail(
    codigo_viagem: UUID,
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
) -> OnibusViagemDetailResponse:
    """Detalhe completo da viagem com embarques, coordenadas, recusas e auditoria."""
    _no_store(response)
    return management_service.get_viagem_detail(
        db,
        codigo_viagem=codigo_viagem,
        access=access,
    )


@router.get("/viagens/{codigo_viagem}/trajeto", response_model=OnibusViagemTrajetoResponse)
def get_viagem_trajeto(
    codigo_viagem: UUID,
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
) -> OnibusViagemTrajetoResponse:
    """Retorna o trajeto real da viagem (Cobli): ao vivo ou snapshot salvo se encerrada."""
    _no_store(response)
    return cobli_service.get_viagem_trajeto(
        db,
        codigo_viagem=codigo_viagem,
        access=access,
        forcar_sync=False,
    )


@router.post(
    "/viagens/{codigo_viagem}/trajeto/sincronizar",
    response_model=OnibusViagemTrajetoResponse,
)
def sync_viagem_trajeto(
    codigo_viagem: UUID,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
) -> OnibusViagemTrajetoResponse:
    """Força a ressincronização do trajeto Cobli da viagem (com proteção CSRF e cooldown)."""
    _no_store(response)
    return cobli_service.get_viagem_trajeto(
        db,
        codigo_viagem=codigo_viagem,
        access=access,
        forcar_sync=True,
    )


@router.post(
    "/viagens/{codigo_viagem}/encerrar",
    response_model=OnibusViagemSummaryItem,
)
def close_trip_gestao(
    codigo_viagem: UUID,
    payload: OnibusGestaoCloseTripRequest,
    db: DatabaseSession,
    response: Response,
    background_tasks: BackgroundTasks,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusViagemSummaryItem:
    """Encerra viagem aberta pela gestão com motivo obrigatório."""
    _no_store(response)
    summary = management_service.close_trip_gestao(
        db,
        codigo_viagem=codigo_viagem,
        payload=payload,
        access=access,
    )
    background_tasks.add_task(cobli_service.sync_viagem_trajeto_in_background, summary.id_viagem)
    return summary


# ---------------------------------------------------------------------------
# Indicadores (4.9), Recusas e Métricas Técnicas (12.2)
# ---------------------------------------------------------------------------


@router.get("/indicadores/export.csv")
def export_indicadores_csv(
    db: DatabaseSession,
    de: date | None = None,
    ate: date | None = None,
    id_rota: int | None = Query(default=None, ge=1),
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    id_pessoa: int | None = Query(default=None, ge=1),
    access: AuthorizationContext = Depends(_export_access),  # noqa: B008
) -> Response:
    """Exporta o painel de indicadores em CSV auditado."""
    content = analytics_service.export_indicadores_csv(
        db,
        access=access,
        de=de,
        ate=ate,
        id_rota=id_rota,
        sem_rota=sem_rota,
        sentido=sentido,
        id_pessoa=id_pessoa,
    )
    return _csv_response(content, filename="onibus-indicadores.csv")


@router.get("/indicadores/embarques", response_model=OnibusIndicadorEmbarquePage)
def list_indicadores_embarques(
    db: DatabaseSession,
    response: Response,
    de: date | None = None,
    ate: date | None = None,
    id_rota: int | None = Query(default=None, ge=1),
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    id_pessoa: int | None = Query(default=None, ge=1),
    busca: str | None = Query(default=None, max_length=120),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
) -> OnibusIndicadorEmbarquePage:
    """Retorna lista nominal paginada de embarques para drill-down por dia ou rota."""
    _no_store(response)
    return analytics_service.list_indicadores_embarques(
        db,
        access=access,
        de=de,
        ate=ate,
        id_rota=id_rota,
        sem_rota=sem_rota,
        sentido=sentido,
        id_pessoa=id_pessoa,
        busca=busca,
        limit=limit,
        offset=offset,
    )


@router.get("/indicadores", response_model=OnibusIndicadoresResponse)
def get_indicadores(
    db: DatabaseSession,
    response: Response,
    de: date | None = None,
    ate: date | None = None,
    id_rota: int | None = Query(default=None, ge=1),
    sem_rota: bool = False,
    sentido: OnibusSentido | None = None,
    id_pessoa: int | None = Query(default=None, ge=1),
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
) -> OnibusIndicadoresResponse:
    """Retorna indicadores gerenciais do Controle do Ônibus (Seção 4.9)."""
    _no_store(response)
    return analytics_service.get_indicadores(
        db,
        access=access,
        de=de,
        ate=ate,
        id_rota=id_rota,
        sem_rota=sem_rota,
        sentido=sentido,
        id_pessoa=id_pessoa,
    )


@router.get("/tentativas", response_model=OnibusPendenciaPage)
def list_tentativas(
    db: DatabaseSession,
    response: Response,
    de: date | None = None,
    ate: date | None = None,
    motivo: str | None = Query(default=None, max_length=24),
    situacao: OnibusTentativaSituacao | None = None,
    id_veiculo: int | None = Query(default=None, ge=1),
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
) -> OnibusPendenciaPage:
    """Lista recusas e tentativas de reconhecimento com filtros para a aba Reconhecimento."""
    _no_store(response)
    return management_service.list_tentativas(
        db,
        access=access,
        de=de,
        ate=ate,
        motivo=motivo,
        situacao=situacao,
        id_veiculo=id_veiculo,
        limit=limit,
        offset=offset,
    )


@router.get("/metricas/reconhecimento", response_model=OnibusMetricasReconhecimentoResponse)
def get_metricas_reconhecimento(
    db: DatabaseSession,
    response: Response,
    de: date | None = None,
    ate: date | None = None,
    id_veiculo: int | None = Query(default=None, ge=1),
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
) -> OnibusMetricasReconhecimentoResponse:
    """Retorna métricas técnicas de reconhecimento facial (Seção 12.2)."""
    _no_store(response)
    return analytics_service.get_metricas_reconhecimento(
        db,
        access=access,
        de=de,
        ate=ate,
        id_veiculo=id_veiculo,
    )


# ---------------------------------------------------------------------------
# Links Mágicos de Gestores (Emissão RH + Cadastro Simplificado)
# ---------------------------------------------------------------------------


@router.get("/convites-gestor", response_model=list[OnibusConviteGestorResponse])
def list_convites_gestor(
    db: DatabaseSession,
    response: Response,
    ativo: bool | None = None,
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
) -> list[OnibusConviteGestorResponse]:
    """Lista os links mágicos emitidos para gestores cadastrarem suas equipes."""
    _no_store(response)
    return convite_gestor_service.list_convites_gestor(db, access=access, ativo=ativo)


@router.post(
    "/convites-gestor",
    response_model=OnibusConviteGestorEmitidoResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_convite_gestor(
    payload: OnibusConviteGestorCreate,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusConviteGestorEmitidoResponse:
    """Cria novo link mágico revogável para gestor/setor e devolve o token uma única vez."""
    _no_store(response)
    return convite_gestor_service.create_convite_gestor(db, payload=payload, access=access)


@router.post("/convites-gestor/{id_convite}/revogar", response_model=OnibusConviteGestorResponse)
def revoke_convite_gestor(
    id_convite: int,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusConviteGestorResponse:
    """Desativa imediatamente um link de gestor preservando quem já foi cadastrado."""
    _no_store(response)
    return convite_gestor_service.revoke_convite_gestor(
        db,
        id_convite=id_convite,
        access=access,
    )


@router.post(
    "/convites-gestor/{id_convite}/regenerar",
    response_model=OnibusConviteGestorEmitidoResponse,
)
def regenerate_convite_gestor(
    id_convite: int,
    db: DatabaseSession,
    response: Response,
    _csrf: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_admin_access),  # noqa: B008
) -> OnibusConviteGestorEmitidoResponse:
    """Substitui o token anterior por um novo link ativo sem perder a contagem histórica."""
    _no_store(response)
    return convite_gestor_service.regenerate_convite_gestor(
        db,
        id_convite=id_convite,
        access=access,
    )


def _current_convite_gestor(
    request: Request,
    db: DatabaseSession,
    x_convite_token: str | None = Header(default=None, alias="X-Convite-Token"),
) -> OnibusConviteGestor:
    """Autentica o link dedicado do gestor via ``X-Convite-Token`` com rate limit."""
    client_ip = request.client.host if request.client else "unknown"
    return convite_gestor_service.authenticate_convite_gestor(
        db,
        raw_token=x_convite_token,
        client_ip=client_ip,
    )


@router.get("/cadastro-gestor/contexto", response_model=OnibusCadastroGestorContextResponse)
def get_cadastro_gestor_contexto(
    db: DatabaseSession,
    response: Response,
    convite: OnibusConviteGestor = Depends(_current_convite_gestor),  # noqa: B008
) -> OnibusCadastroGestorContextResponse:
    """Devolve setor travado (se configurado), rotas ativas e versão do modelo facial."""
    _no_store(response)
    return convite_gestor_service.get_cadastro_gestor_contexto(db, convite=convite)


@router.post(
    "/cadastro-gestor/pessoas",
    response_model=OnibusCadastroGestorPessoaResponse,
    status_code=status.HTTP_201_CREATED,
)
def register_cadastro_gestor_pessoa(
    payload: OnibusCadastroGestorPessoaRequest,
    db: DatabaseSession,
    response: Response,
    convite: OnibusConviteGestor = Depends(_current_convite_gestor),  # noqa: B008
) -> OnibusCadastroGestorPessoaResponse:
    """Cadastra colaborador + biometria (3..5 poses) em operação atômica via link do gestor."""
    _no_store(response)
    return convite_gestor_service.register_cadastro_gestor_pessoa(
        db,
        convite=convite,
        payload=payload,
    )
