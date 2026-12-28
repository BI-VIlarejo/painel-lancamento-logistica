"""Rotas protegidas de gravação, confirmação e consulta de Entregas."""

from datetime import date
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query, Response, status

from app.api.v1.dependencies import CsrfProtectedAuth, DatabaseSession, require_permission
from app.modules.access_control.catalog import PermissionCode
from app.modules.access_control.service import AuthorizationContext
from app.modules.deliveries import service
from app.modules.deliveries.schemas import (
    DeliveryCorrectionRequest,
    DeliveryDraftCreateRequest,
    DeliveryDraftUpdateRequest,
    DeliveryEventResponse,
    DeliveryLaunchDetail,
    DeliveryLaunchPage,
    DeliveryLifecycleReasonRequest,
)

router = APIRouter(prefix="/deliveries", tags=["Entregas"])
_read_access = require_permission(PermissionCode.DELIVERY_VIEW)
_create_access = require_permission(PermissionCode.DELIVERY_CREATE)
_edit_access = require_permission(PermissionCode.DELIVERY_EDIT_DRAFT)
_correct_access = require_permission(PermissionCode.DELIVERY_CORRECT)
_cancel_access = require_permission(PermissionCode.DELIVERY_CANCEL)


def _no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"


@router.get("", response_model=DeliveryLaunchPage)
def get_deliveries(
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_read_access),
    estado: Literal[
        "RASCUNHO",
        "ENVIADA",
        "EM_REVISAO",
        "DEVOLVIDA",
        "APROVADA",
        "CANCELADA",
        "LANÇADO",
    ] | None = None,
    data_de: date | None = None,
    data_ate: date | None = None,
    id_localidade: int | None = Query(default=None, ge=1),
    id_motorista: int | None = Query(default=None, ge=1),
    id_motivo_nao_entrega: int | None = Query(default=None, ge=1),
    grupo_motivo: Literal[
        "TRANSPORTE_PROPRIO",
        "TRANSPORTE_TERCEIRIZADO",
        "LOJA",
        "LOGISTICA",
    ] | None = None,
    tipo_operacao: Literal["ENTREGA", "COLETA"] | None = None,
    criado_por: int | None = Query(default=None, ge=1),
    ordenacao: Literal["data_desc", "data_asc", "criacao_desc"] = "criacao_desc",
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
) -> DeliveryLaunchPage:
    """Lista lançamentos de Entregas/Coletas paginados conforme escopo e filtros."""
    _no_store(response)
    return service.list_drafts(
        db,
        access=access,
        estado=estado,
        data_de=data_de,
        data_ate=data_ate,
        id_localidade=id_localidade,
        id_motorista=id_motorista,
        id_motivo_nao_entrega=id_motivo_nao_entrega,
        grupo_motivo=grupo_motivo,
        tipo_operacao=tipo_operacao,
        criado_por=criado_por,
        ordenacao=ordenacao,
        limit=limit,
        offset=offset,
    )


@router.post(
    "",
    response_model=DeliveryLaunchDetail,
    status_code=status.HTTP_201_CREATED,
)
def create_delivery_draft(
    payload: DeliveryDraftCreateRequest,
    db: DatabaseSession,
    response: Response,
    auth: CsrfProtectedAuth,
    idempotency_key: UUID = Header(alias="Idempotency-Key"),
    access: AuthorizationContext = Depends(_create_access),
) -> DeliveryLaunchDetail:
    """Cria um rascunho de lançamento diário de Entregas/Coletas (idempotente)."""
    _no_store(response)
    return service.create_draft(
        db,
        payload=payload,
        idempotency_key=idempotency_key,
        access=access,
    )


@router.get("/{codigo_lancamento}", response_model=DeliveryLaunchDetail)
def get_delivery(
    codigo_lancamento: UUID,
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_read_access),
) -> DeliveryLaunchDetail:
    """Retorna o detalhe completo da revisão vigente de um lançamento."""
    _no_store(response)
    return service.get_draft(
        db,
        codigo_lancamento=codigo_lancamento,
        access=access,
    )


@router.get(
    "/{codigo_lancamento}/events",
    response_model=list[DeliveryEventResponse],
)
def get_delivery_events(
    codigo_lancamento: UUID,
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_read_access),
) -> list[DeliveryEventResponse]:
    """Lista trilha de eventos (criação, edição, confirmação, correção e cancelamento)."""
    _no_store(response)
    return service.list_launch_events(
        db,
        codigo_lancamento=codigo_lancamento,
        access=access,
    )


@router.put("/{codigo_lancamento}", response_model=DeliveryLaunchDetail)
def update_delivery_draft(
    codigo_lancamento: UUID,
    payload: DeliveryDraftUpdateRequest,
    db: DatabaseSession,
    response: Response,
    auth: CsrfProtectedAuth,
    idempotency_key: UUID = Header(alias="Idempotency-Key"),
    access: AuthorizationContext = Depends(_edit_access),
) -> DeliveryLaunchDetail:
    """Atualiza itens, equipe e motivos de um lançamento ainda em estado de rascunho."""
    _no_store(response)
    return service.update_draft(
        db,
        codigo_lancamento=codigo_lancamento,
        payload=payload,
        idempotency_key=idempotency_key,
        access=access,
    )


@router.delete("/{codigo_lancamento}", status_code=status.HTTP_204_NO_CONTENT)
def discard_delivery_draft(
    codigo_lancamento: UUID,
    db: DatabaseSession,
    response: Response,
    auth: CsrfProtectedAuth,
    idempotency_key: UUID = Header(alias="Idempotency-Key"),
    access: AuthorizationContext = Depends(_edit_access),
) -> Response:
    """Descarta somente rascunhos, preservando o evento para auditoria."""
    _no_store(response)
    service.discard_draft(
        db,
        codigo_lancamento=codigo_lancamento,
        idempotency_key=idempotency_key,
        access=access,
    )
    response.status_code = status.HTTP_204_NO_CONTENT
    return response


@router.post("/{codigo_lancamento}/confirm", response_model=DeliveryLaunchDetail)
def confirm_delivery_draft(
    codigo_lancamento: UUID,
    db: DatabaseSession,
    response: Response,
    auth: CsrfProtectedAuth,
    idempotency_key: UUID = Header(alias="Idempotency-Key"),
    access: AuthorizationContext = Depends(_create_access),
) -> DeliveryLaunchDetail:
    """Confirma o rascunho e registra o lançamento imediatamente."""
    _no_store(response)
    return service.confirm_draft(
        db,
        codigo_lancamento=codigo_lancamento,
        idempotency_key=idempotency_key,
        access=access,
    )


@router.post(
    "/{codigo_lancamento}/corrections",
    response_model=DeliveryLaunchDetail,
    status_code=status.HTTP_201_CREATED,
)
def start_delivery_correction(
    codigo_lancamento: UUID,
    payload: DeliveryCorrectionRequest,
    db: DatabaseSession,
    response: Response,
    auth: CsrfProtectedAuth,
    idempotency_key: UUID = Header(alias="Idempotency-Key"),
    access: AuthorizationContext = Depends(_correct_access),
) -> DeliveryLaunchDetail:
    """Abre uma nova revisão de correção em rascunho a partir de um lançamento confirmado."""
    _no_store(response)
    return service.start_correction_draft(
        db,
        codigo_lancamento=codigo_lancamento,
        justificativa=payload.justificativa,
        idempotency_key=idempotency_key,
        access=access,
    )


@router.post(
    "/{codigo_lancamento}/cancel",
    status_code=status.HTTP_204_NO_CONTENT,
)
def cancel_delivery(
    codigo_lancamento: UUID,
    payload: DeliveryLifecycleReasonRequest,
    db: DatabaseSession,
    response: Response,
    auth: CsrfProtectedAuth,
    idempotency_key: UUID = Header(alias="Idempotency-Key"),
    access: AuthorizationContext = Depends(_cancel_access),
) -> Response:
    """Cancela um lançamento confirmado exigindo justificativa auditada."""
    _no_store(response)
    service.cancel_confirmed_launch(
        db,
        codigo_lancamento=codigo_lancamento,
        justificativa=payload.justificativa,
        idempotency_key=idempotency_key,
        access=access,
    )
    response.status_code = status.HTTP_204_NO_CONTENT
    return response
