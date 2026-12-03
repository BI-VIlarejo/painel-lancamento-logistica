"""Endpoints HTTP do módulo Controle do Ônibus (cadastros administrativos e busca)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Header, Query, Request, Response, status

from app.api.v1.dependencies import CsrfProtectedAuth, DatabaseSession, require_permission
from app.modules.access_control.catalog import PermissionCode
from app.modules.access_control.service import AuthorizationContext

from . import service, terminal_service
from .models import OnibusTerminal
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
    OnibusPessoaPage,
    OnibusPessoaPapelFiltro,
    OnibusPessoaPinInput,
    OnibusPessoaResponse,
    OnibusPessoaSearchItem,
    OnibusPessoaUpdate,
    OnibusRotaCreate,
    OnibusRotaResponse,
    OnibusRotaUpdate,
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
    OnibusTerminalResponse,
    OnibusTerminalSyncRequest,
    OnibusTerminalSyncResponse,
    OnibusTerminalUpdate,
    OnibusTerminalViagemAberta,
    OnibusVeiculoCreate,
    OnibusVeiculoResponse,
    OnibusVeiculoUpdate,
)

router = APIRouter(prefix="/onibus", tags=["Ônibus"])

_view_access = require_permission(PermissionCode.BUS_VIEW)
_admin_access = require_permission(PermissionCode.BUS_ADMIN)
_manual_access = require_permission(PermissionCode.BUS_MANUAL_REGISTER)


def _no_store(response: Response) -> None:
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
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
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


# ---------------------------------------------------------------------------
# Rotas
# ---------------------------------------------------------------------------


@router.get("/rotas", response_model=list[OnibusRotaResponse])
def list_rotas(
    db: DatabaseSession,
    response: Response,
    ativo: bool | None = None,
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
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
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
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
    """Gera código temporário de pareamento (uso único, 15 min) exibido uma única vez."""
    _no_store(response)
    return service.generate_terminal_pairing_code(db, id_terminal=id_terminal, access=access)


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
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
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


@router.get("/pessoas/{id_pessoa}", response_model=OnibusPessoaResponse)
def get_pessoa(
    id_pessoa: int,
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_view_access),  # noqa: B008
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
    """Autentica o motorista por matrícula + PIN (com rate limit) e emite token curto de 60 s."""
    _no_store(response)
    return terminal_service.identify_driver_pin(db, terminal=terminal, payload=payload)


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
    """Abre a viagem do ônibus usando o token do motorista e GPS obrigatório."""
    _no_store(response)
    return terminal_service.open_trip(db, terminal=terminal, payload=payload)


@router.post("/terminal/embarques", response_model=OnibusTerminalBoardResponse)
def register_terminal_boarding(
    payload: OnibusTerminalBoardRequest,
    db: DatabaseSession,
    response: Response,
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> OnibusTerminalBoardResponse:
    """Registra embarque facial em chamada única (201 novo, 200 já registrado, 422 falha, 409 sem viagem)."""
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
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> OnibusTerminalCloseTripResponse:
    """Encerra a viagem atual com confirmação do motorista e saída automática de todos a bordo."""
    _no_store(response)
    return terminal_service.close_current_trip(db, terminal=terminal, payload=payload)


@router.post("/terminal/sincronizar", response_model=OnibusTerminalSyncResponse)
def sync_terminal_offline(
    payload: OnibusTerminalSyncRequest,
    db: DatabaseSession,
    response: Response,
    terminal: OnibusTerminal = Depends(_current_terminal),  # noqa: B008
) -> OnibusTerminalSyncResponse:
    """Sincroniza em ordem os registros enfileirados offline no celular do ônibus."""
    _no_store(response)
    return terminal_service.sync_offline_batch(db, terminal=terminal, payload=payload)
