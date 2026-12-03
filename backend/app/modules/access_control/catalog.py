"""Catálogo estável dos módulos e das ações protegidas pela API.

As rotas usam estes códigos como contrato. O bootstrap local também usa estas
definições para preparar os registros de autorização no banco. Os perfis comuns
usam concessões explícitas; DEV global recebe também todas as permissões ativas,
inclusive as cadastradas depois do bootstrap.
"""

from typing import Final


class PermissionCode:
    """Códigos de autorização exigidos por operações da API."""

    ACCESS_ADMIN: Final[str] = "CONTROLE_ACESSO:ADMINISTRAR"
    CATALOG_ADMIN: Final[str] = "CADASTROS:ADMINISTRAR"
    DELIVERY_VIEW: Final[str] = "ENTREGAS_DIARIAS:VER"
    DELIVERY_CREATE: Final[str] = "ENTREGAS_DIARIAS:CRIAR"
    DELIVERY_EDIT_DRAFT: Final[str] = "ENTREGAS_DIARIAS:EDITAR_RASCUNHO"
    DELIVERY_CORRECT: Final[str] = "ENTREGAS_DIARIAS:CORRIGIR"
    DELIVERY_CANCEL: Final[str] = "ENTREGAS_DIARIAS:CANCELAR"
    FEEDBACK_ACCESS: Final[str] = "FEEDBACK_CLIENTES:ACESSAR"
    FEEDBACK_VIEW: Final[str] = "FEEDBACK_CLIENTES:VER"
    FEEDBACK_CREATE: Final[str] = "FEEDBACK_CLIENTES:CRIAR"
    FEEDBACK_EXPORT: Final[str] = "FEEDBACK_CLIENTES:EXPORTAR"
    DASHBOARD_ACCESS: Final[str] = "PAINEL_GERENCIAL:ACESSAR"
    AUDIT_VIEW: Final[str] = "AUDITORIA:VER"
    # Fretes separa consulta e criação de lançamentos.
    FREIGHT_VIEW: Final[str] = "FRETES:VER"
    FREIGHT_CREATE: Final[str] = "FRETES:CRIAR"
    AGGREGATE_PAYMENT_VIEW: Final[str] = "AGREGADOS:VER"
    AGGREGATE_PAYMENT_EXPORT: Final[str] = "AGREGADOS:EXPORTAR"
    BUS_VIEW: Final[str] = "ONIBUS:VER"
    BUS_MANUAL_REGISTER: Final[str] = "ONIBUS:REGISTRAR_MANUAL"
    BUS_EXPORT: Final[str] = "ONIBUS:EXPORTAR"
    BUS_ADMIN: Final[str] = "ONIBUS:ADMINISTRAR"


RESOURCE_DEFINITIONS: Final[tuple[tuple[str, str], ...]] = (
    ("CONTROLE_ACESSO", "Controle de acesso"),
    ("CADASTROS", "Cadastros operacionais"),
    ("ENTREGAS_DIARIAS", "Entregas diárias"),
    ("FEEDBACK_CLIENTES", "Reclamações e elogios"),
    ("PAINEL_GERENCIAL", "Painel gerencial"),
    ("AUDITORIA", "Auditoria administrativa"),
    # Pagamentos têm permissões próprias de consulta e exportação dos totais.
    ("FRETES", "Lançamentos de fretes"),
    ("AGREGADOS", "Pagamentos de transporte"),
    ("ONIBUS", "Controle do ônibus"),
)

PERMISSION_DEFINITIONS: Final[tuple[tuple[str, str, str], ...]] = (
    ("CONTROLE_ACESSO", "ADMINISTRAR", "Administrar contas e acessos"),
    ("CADASTROS", "ADMINISTRAR", "Administrar lojas, pessoas e motivos"),
    ("ENTREGAS_DIARIAS", "VER", "Consultar lançamentos e catálogos"),
    ("ENTREGAS_DIARIAS", "CRIAR", "Criar lançamentos"),
    ("ENTREGAS_DIARIAS", "EDITAR_RASCUNHO", "Editar rascunhos"),
    ("ENTREGAS_DIARIAS", "CORRIGIR", "Criar uma revisão de correção"),
    ("ENTREGAS_DIARIAS", "CANCELAR", "Cancelar lançamentos confirmados"),
    ("FEEDBACK_CLIENTES", "ACESSAR", "Acessar reclamações e elogios"),
    ("FEEDBACK_CLIENTES", "VER", "Consultar manifestações de clientes"),
    ("FEEDBACK_CLIENTES", "CRIAR", "Registrar reclamações e elogios"),
    ("FEEDBACK_CLIENTES", "EXPORTAR", "Exportar manifestações de clientes"),
    ("PAINEL_GERENCIAL", "ACESSAR", "Consultar o painel gerencial"),
    ("AUDITORIA", "VER", "Consultar a trilha administrativa"),
    ("FRETES", "VER", "Consultar lançamentos de fretes"),
    ("FRETES", "CRIAR", "Registrar um frete"),
    ("AGREGADOS", "VER", "Consultar o relatório de pagamentos"),
    ("AGREGADOS", "EXPORTAR", "Exportar o relatório de pagamentos"),
    ("ONIBUS", "VER", "Consultar painel, viagens, histórico e métricas do ônibus"),
    (
        "ONIBUS",
        "REGISTRAR_MANUAL",
        "Resolver pendências de reconhecimento e lançar registro manual",
    ),
    ("ONIBUS", "EXPORTAR", "Exportar relatórios do controle do ônibus"),
    (
        "ONIBUS",
        "ADMINISTRAR",
        "Manter ônibus, rotas, pessoas, biometria e terminais; abrir e encerrar viagens",
    ),
)

BUILTIN_PERMISSION_CODES: Final[frozenset[str]] = frozenset(
    f"{resource}:{action}" for resource, action, _ in PERMISSION_DEFINITIONS
)

PROFILE_PERMISSION_CODES: Final[dict[str, frozenset[str]]] = {
    # Concessões conhecidas ficam explícitas no catálogo; em execução, DEV global
    # também recebe qualquer permissão ativa cadastrada no banco.
    "DEV": BUILTIN_PERMISSION_CODES,
    "GESTOR": BUILTIN_PERMISSION_CODES,
    "DIRETORIA": BUILTIN_PERMISSION_CODES,
    # Mantém os catálogos e pode consultar/exportar feedback, sem criar
    # lançamentos, administrar contas, consultar indicadores ou auditoria.
    "CADASTRADOR": frozenset(
        {
            PermissionCode.CATALOG_ADMIN,
            PermissionCode.FEEDBACK_ACCESS,
            PermissionCode.FEEDBACK_VIEW,
            PermissionCode.FEEDBACK_EXPORT,
        }
    ),
    "OPERADOR": frozenset(
        {
            PermissionCode.CATALOG_ADMIN,
            PermissionCode.DELIVERY_VIEW,
            PermissionCode.DELIVERY_CREATE,
            PermissionCode.DELIVERY_EDIT_DRAFT,
            PermissionCode.FEEDBACK_ACCESS,
            PermissionCode.FEEDBACK_VIEW,
            PermissionCode.FEEDBACK_CREATE,
            PermissionCode.FEEDBACK_EXPORT,
        }
    ),
    # Supervisão resolve pendências de reconhecimento e lança registros manuais do ônibus.
    "SUPERVISAO": frozenset(
        {
            PermissionCode.BUS_VIEW,
            PermissionCode.BUS_MANUAL_REGISTER,
        }
    ),
    # RH administra exclusivamente o módulo Controle do Ônibus (sem Entregas/Fretes/Admin).
    "RH": frozenset(
        {
            PermissionCode.BUS_VIEW,
            PermissionCode.BUS_MANUAL_REGISTER,
            PermissionCode.BUS_EXPORT,
            PermissionCode.BUS_ADMIN,
        }
    ),
}

# O módulo de Entregas registra os lançamentos no setor responsável Suporte.
DELIVERY_SECTOR_CODE: Final[str] = "SUPORTE"
DELIVERY_SECTOR_NAME: Final[str] = "Suporte"
# Lançamentos e relatórios de Fretes são sempre vinculados a este setor.
FREIGHT_SECTOR_CODE: Final[str] = "TRANSPORTE"
FREIGHT_SECTOR_NAME: Final[str] = "Transporte"
# Gestão do Controle do Ônibus exige escopo GLOBAL ou SETOR = RH.
RH_SECTOR_CODE: Final[str] = "RH"
RH_SECTOR_NAME: Final[str] = "Recursos Humanos"
