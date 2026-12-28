"""Endpoints de leitura operacional e manutenção administrativa dos catálogos."""

from typing import Literal

from fastapi import APIRouter, Depends, Query, Response, status

from app.api.v1.dependencies import (
    CsrfProtectedAuth,
    DatabaseSession,
    require_any_permission,
    require_permission,
)
from app.modules.access_control.catalog import PermissionCode
from app.modules.access_control.service import AuthorizationContext
from app.modules.catalogs import admin_service
from app.modules.catalogs import service
from app.modules.catalogs.admin_schemas import (
    LocalityAdminItem,
    LocalityCreateRequest,
    LocalityStatusRequest,
    LocalityUpdateRequest,
    PersonAdminItem,
    PersonCreateRequest,
    PersonStatusRequest,
    ReasonAdminItem,
    ReasonCreateRequest,
    ReasonStatusRequest,
)
from app.modules.catalogs.schemas import (
    CatalogPage,
    LocalityCatalogItem,
    NonDeliveryReasonCatalogItem,
    PersonCatalogItem,
    SectorCatalogItem,
)

router = APIRouter(tags=["Catálogos"])
_delivery_read_access = require_permission(PermissionCode.DELIVERY_VIEW)
_sector_catalog_read_access = require_any_permission(
    PermissionCode.CATALOG_ADMIN,
    PermissionCode.DELIVERY_VIEW,
    PermissionCode.FEEDBACK_ACCESS,
    PermissionCode.DASHBOARD_ACCESS,
    PermissionCode.FREIGHT_VIEW,
    PermissionCode.FREIGHT_CREATE,
    PermissionCode.AGGREGATE_PAYMENT_VIEW,
)
_catalog_admin_access = require_permission(PermissionCode.CATALOG_ADMIN)


def _no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"


@router.get("/setores", response_model=CatalogPage[SectorCatalogItem])
def get_sectors(
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_sector_catalog_read_access),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> CatalogPage[SectorCatalogItem]:
    """Lista setores ativos visíveis nos escopos do usuário autenticado."""
    _no_store(response)
    return service.list_sectors(db, access=access, limit=limit, offset=offset)


@router.get("/localidades", response_model=CatalogPage[LocalityCatalogItem])
def get_localities(
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_delivery_read_access),
    id_setor: int | None = Query(default=None, ge=1),
    id_localidade: int | None = Query(default=None, ge=1),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> CatalogPage[LocalityCatalogItem]:
    """Lista localidades ativas autorizadas para formulários de Entregas."""
    _no_store(response)
    return service.list_localities(
        db,
        access=access,
        id_setor=id_setor,
        id_localidade=id_localidade,
        limit=limit,
        offset=offset,
    )


@router.get("/pessoas", response_model=CatalogPage[PersonCatalogItem])
def get_people(
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_delivery_read_access),
    id_setor: int | None = Query(default=None, ge=1),
    id_localidade: int | None = Query(default=None, ge=1),
    tipo_funcao: Literal["MOTORISTA", "AJUDANTE"] | None = None,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> CatalogPage[PersonCatalogItem]:
    """Lista motoristas e/ou ajudantes ativos vigentes para seleção em lançamentos."""
    _no_store(response)
    return service.list_people(
        db,
        access=access,
        id_setor=id_setor,
        id_localidade=id_localidade,
        tipo_funcao=tipo_funcao,
        limit=limit,
        offset=offset,
    )


@router.get("/motivos", response_model=CatalogPage[NonDeliveryReasonCatalogItem])
def get_non_delivery_reasons(
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_delivery_read_access),
    id_setor: int | None = Query(default=None, ge=1),
    id_localidade: int | None = Query(default=None, ge=1),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> CatalogPage[NonDeliveryReasonCatalogItem]:
    """Lista motivos ativos de não entrega/coleta para preenchimento de ocorrências."""
    _no_store(response)
    return service.list_non_delivery_reasons(
        db,
        access=access,
        id_setor=id_setor,
        id_localidade=id_localidade,
        limit=limit,
        offset=offset,
    )


@router.get("/cadastros/localidades", response_model=list[LocalityAdminItem])
def get_admin_localities(
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_catalog_admin_access),
) -> list[LocalityAdminItem]:
    """Lista todas as localidades (ativas e inativas) para a tela administrativa."""
    _no_store(response)
    return admin_service.list_localities(db)


@router.post(
    "/cadastros/localidades",
    response_model=LocalityAdminItem,
    status_code=status.HTTP_201_CREATED,
)
def create_locality(
    payload: LocalityCreateRequest,
    db: DatabaseSession,
    auth: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_catalog_admin_access),
) -> LocalityAdminItem:
    """Cadastra nova localidade exigindo cidade e UF e audita a criação."""
    return admin_service.create_locality(
        db,
        payload=payload,
        actor_id=auth.user.id_usuario,
    )


@router.put("/cadastros/localidades/{id_localidade}", response_model=LocalityAdminItem)
def update_locality(
    id_localidade: int,
    payload: LocalityUpdateRequest,
    db: DatabaseSession,
    auth: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_catalog_admin_access),
) -> LocalityAdminItem:
    """Atualiza dados cadastrais de uma localidade mantendo unicidade nome/cidade/UF."""
    return admin_service.update_locality(
        db,
        id_localidade=id_localidade,
        payload=payload,
        actor_id=auth.user.id_usuario,
    )


@router.patch("/cadastros/localidades/{id_localidade}", response_model=LocalityAdminItem)
def set_locality_status(
    id_localidade: int,
    payload: LocalityStatusRequest,
    db: DatabaseSession,
    auth: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_catalog_admin_access),
) -> LocalityAdminItem:
    """Ativa ou desativa uma localidade preservando referências históricas."""
    return admin_service.set_locality_active(
        db,
        id_localidade=id_localidade,
        payload=payload,
        actor_id=auth.user.id_usuario,
    )


@router.get("/cadastros/pessoas", response_model=list[PersonAdminItem])
def get_admin_people(
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_catalog_admin_access),
) -> list[PersonAdminItem]:
    """Lista a versão mais recente de cada motorista/ajudante para manutenção."""
    _no_store(response)
    return admin_service.list_people(db)


@router.post(
    "/cadastros/pessoas",
    response_model=PersonAdminItem,
    status_code=status.HTTP_201_CREATED,
)
def create_person(
    payload: PersonCreateRequest,
    db: DatabaseSession,
    auth: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_catalog_admin_access),
) -> PersonAdminItem:
    """Cadastra novo motorista ou ajudante (com modalidade terceirizada e dados fiscais)."""
    return admin_service.create_person(
        db,
        payload=payload,
        actor_id=auth.user.id_usuario,
    )


@router.put("/cadastros/pessoas/{id_pessoa}", response_model=PersonAdminItem)
def update_person(
    id_pessoa: int,
    payload: PersonCreateRequest,
    db: DatabaseSession,
    auth: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_catalog_admin_access),
) -> PersonAdminItem:
    """Atualiza ou versiona o cadastro de uma pessoa preservando lançamentos anteriores."""
    return admin_service.update_person(
        db,
        id_pessoa=id_pessoa,
        payload=payload,
        actor_id=auth.user.id_usuario,
    )


@router.patch("/cadastros/pessoas/{id_pessoa}", response_model=PersonAdminItem)
def deactivate_person(
    id_pessoa: int,
    payload: PersonStatusRequest,
    db: DatabaseSession,
    auth: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_catalog_admin_access),
) -> PersonAdminItem:
    """Ativa ou encerra a vigência de uma pessoa no catálogo operacional."""
    return admin_service.deactivate_person(
        db,
        id_pessoa=id_pessoa,
        payload=payload,
        actor_id=auth.user.id_usuario,
    )


@router.get("/cadastros/motivos", response_model=list[ReasonAdminItem])
def get_admin_reasons(
    db: DatabaseSession,
    response: Response,
    access: AuthorizationContext = Depends(_catalog_admin_access),
) -> list[ReasonAdminItem]:
    """Lista a versão vigente de cada motivo de não entrega para administração."""
    _no_store(response)
    return admin_service.list_reasons(db)


@router.post(
    "/cadastros/motivos",
    response_model=ReasonAdminItem,
    status_code=status.HTTP_201_CREATED,
)
def create_reason(
    payload: ReasonCreateRequest,
    db: DatabaseSession,
    auth: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_catalog_admin_access),
) -> ReasonAdminItem:
    """Cadastra novo motivo de não entrega com seu grupo de responsabilidade."""
    return admin_service.create_reason(
        db,
        payload=payload,
        actor_id=auth.user.id_usuario,
    )


@router.put("/cadastros/motivos/{id_motivo_nao_entrega}", response_model=ReasonAdminItem)
def update_reason(
    id_motivo_nao_entrega: int,
    payload: ReasonCreateRequest,
    db: DatabaseSession,
    auth: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_catalog_admin_access),
) -> ReasonAdminItem:
    """Atualiza ou versiona a descrição/grupo de um motivo de não entrega."""
    return admin_service.update_reason(
        db,
        id_motivo_nao_entrega=id_motivo_nao_entrega,
        payload=payload,
        actor_id=auth.user.id_usuario,
    )


@router.patch("/cadastros/motivos/{id_motivo_nao_entrega}", response_model=ReasonAdminItem)
def deactivate_reason(
    id_motivo_nao_entrega: int,
    payload: ReasonStatusRequest,
    db: DatabaseSession,
    auth: CsrfProtectedAuth,
    access: AuthorizationContext = Depends(_catalog_admin_access),
) -> ReasonAdminItem:
    """Ativa ou desativa um motivo de não entrega sem apagar histórico passado."""
    return admin_service.deactivate_reason(
        db,
        id_motivo_nao_entrega=id_motivo_nao_entrega,
        payload=payload,
        actor_id=auth.user.id_usuario,
    )
