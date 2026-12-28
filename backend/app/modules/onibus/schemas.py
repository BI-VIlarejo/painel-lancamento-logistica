"""Contratos Pydantic v2 de entrada e saída do módulo Controle do Ônibus.

Define validações estritas (``extra="forbid"``) e normalização de placas, horários,
matrículas, PINs de 6 a 8 dígitos e vetores faciais (128D legado ou 512D GhostFaceNet)
para os fluxos do Portal RH, Supervisão e Terminal Embarcado.
"""

from __future__ import annotations

import math
import re
from datetime import date, datetime
from decimal import Decimal
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .crypto import SUPPORTED_FACE_VECTOR_DIMENSIONS
from .face_extractor import MAX_BASE64_CHARS

type OnibusSentido = Literal["ENTRADA", "SAIDA"]
type OnibusBiometriaSituacao = Literal["PENDENTE", "CADASTRADA", "RECUSADA"]
type OnibusPessoaPapelFiltro = Literal["TODOS", "PASSAGEIRO", "MOTORISTA"]
type OnibusCsvRowAction = Literal["CRIAR", "ATUALIZAR", "REATIVAR", "ERRO"]

_TIME_HHMM_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
_PLATE_RE = re.compile(r"^[A-Z0-9]{7}$")
_PIN_RE = re.compile(r"^[0-9]{6,8}$")


def _clean_text(value: str | None) -> str | None:
    """Colapsa espaços duplicados e converte strings vazias em ``None``."""
    if value is None:
        return None
    normalized = " ".join(value.split())
    return normalized or None


def _clean_required_text(value: str, label: str, *, min_length: int = 2) -> str:
    """Normaliza texto obrigatório e valida o comprimento mínimo exigido."""
    cleaned = _clean_text(value)
    if not cleaned or len(cleaned) < min_length:
        raise ValueError(f"{label} deve ter pelo menos {min_length} caracteres.")
    return cleaned


def _normalize_plate(value: str | None) -> str | None:
    """Remove pontuação e valida placa brasileira/Mercosul com 7 caracteres alfanuméricos."""
    if value is None:
        return None
    compact = re.sub(r"[^A-Za-z0-9]", "", value).upper()
    if not compact:
        return None
    if not _PLATE_RE.match(compact):
        raise ValueError("Placa inválida. Informe 7 caracteres alfanuméricos (ex.: ABC1D23).")
    return compact


def _normalize_matricula(value: str) -> str:
    """Padroniza matrícula removendo espaços excedentes e convertendo para maiúsculas."""
    cleaned = " ".join(value.split()).upper()
    if not cleaned:
        raise ValueError("Informe a matrícula do colaborador.")
    return cleaned


def _validate_pin_digits(value: str, label: str = "O PIN") -> str:
    """Valida PIN numérico estritamente entre 6 e 8 dígitos."""
    cleaned = value.strip()
    if not _PIN_RE.match(cleaned):
        raise ValueError(f"{label} deve conter de 6 a 8 dígitos numéricos.")
    return cleaned


# ---------------------------------------------------------------------------
# Veículos (Ônibus)
# ---------------------------------------------------------------------------


class OnibusVeiculoCreate(BaseModel):
    """Entrada para cadastrar um novo ônibus."""

    model_config = ConfigDict(extra="forbid")

    nome: str = Field(min_length=2, max_length=80)
    placa: str | None = Field(default=None, max_length=12)
    capacidade: int | None = Field(default=None, ge=1, le=200)

    @field_validator("nome")
    @classmethod
    def validate_nome(cls, value: str) -> str:
        return _clean_required_text(value, "Nome do ônibus")

    @field_validator("placa")
    @classmethod
    def validate_placa(cls, value: str | None) -> str | None:
        return _normalize_plate(value)


class OnibusVeiculoUpdate(BaseModel):
    """Atualização parcial de um ônibus cadastrado."""

    model_config = ConfigDict(extra="forbid")

    nome: str | None = Field(default=None, min_length=2, max_length=80)
    placa: str | None = Field(default=None, max_length=12)
    capacidade: int | None = Field(default=None, ge=1, le=200)
    ativo: bool | None = None

    @field_validator("nome")
    @classmethod
    def validate_nome(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _clean_required_text(value, "Nome do ônibus")

    @field_validator("placa")
    @classmethod
    def validate_placa(cls, value: str | None) -> str | None:
        return _normalize_plate(value)


class OnibusVeiculoResponse(BaseModel):
    """Representação pública de um ônibus."""

    model_config = ConfigDict(from_attributes=True)

    id_veiculo: int
    codigo_veiculo: UUID
    nome: str
    placa: str | None
    cobli_vehicle_id: str | None = None
    cobli_device_id: str | None = None
    capacidade: int | None
    ativo: bool
    criado_em: datetime
    atualizado_em: datetime


# ---------------------------------------------------------------------------
# Rotas
# ---------------------------------------------------------------------------


class OnibusRotaCreate(BaseModel):
    """Entrada para cadastrar uma rota de ônibus por horário."""

    model_config = ConfigDict(extra="forbid")

    nome: str = Field(min_length=2, max_length=120)
    sentido_padrao: OnibusSentido
    pontos: str | None = Field(default=None, max_length=500)
    horario_previsto: str | None = Field(default=None, max_length=5)
    distancia_km: Decimal = Field(
        gt=Decimal("0"), max_digits=6, decimal_places=1, allow_inf_nan=False
    )

    @field_validator("nome")
    @classmethod
    def validate_nome(cls, value: str) -> str:
        return _clean_required_text(value, "Nome da rota")

    @field_validator("pontos")
    @classmethod
    def validate_pontos(cls, value: str | None) -> str | None:
        return _clean_text(value)

    @field_validator("horario_previsto")
    @classmethod
    def validate_horario(cls, value: str | None) -> str | None:
        cleaned = _clean_text(value)
        if cleaned is None:
            return None
        if not _TIME_HHMM_RE.match(cleaned):
            raise ValueError("Horário previsto deve estar no formato HH:MM (ex.: 08:00).")
        return cleaned


class OnibusRotaUpdate(BaseModel):
    """Atualização parcial de uma rota."""

    model_config = ConfigDict(extra="forbid")

    nome: str | None = Field(default=None, min_length=2, max_length=120)
    sentido_padrao: OnibusSentido | None = None
    pontos: str | None = Field(default=None, max_length=500)
    horario_previsto: str | None = Field(default=None, max_length=5)
    distancia_km: Decimal | None = Field(
        default=None,
        gt=Decimal("0"),
        max_digits=6,
        decimal_places=1,
        allow_inf_nan=False,
    )
    ativo: bool | None = None

    @field_validator("nome")
    @classmethod
    def validate_nome(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _clean_required_text(value, "Nome da rota")

    @field_validator("pontos")
    @classmethod
    def validate_pontos(cls, value: str | None) -> str | None:
        return _clean_text(value)

    @field_validator("horario_previsto")
    @classmethod
    def validate_horario(cls, value: str | None) -> str | None:
        cleaned = _clean_text(value)
        if cleaned is None:
            return None
        if not _TIME_HHMM_RE.match(cleaned):
            raise ValueError("Horário previsto deve estar no formato HH:MM (ex.: 08:00).")
        return cleaned


class OnibusRotaResponse(BaseModel):
    """Representação pública de uma rota de ônibus."""

    model_config = ConfigDict(from_attributes=True)

    id_rota: int
    codigo_rota: UUID
    nome: str
    sentido_padrao: OnibusSentido
    pontos: str | None
    horario_previsto: str | None
    distancia_km: Decimal
    ativo: bool
    criado_em: datetime
    atualizado_em: datetime


# ---------------------------------------------------------------------------
# Terminais (Celulares fixos no ônibus — Abordagem B)
# ---------------------------------------------------------------------------


class OnibusTerminalCreate(BaseModel):
    """Entrada para cadastrar um aparelho terminal (ônibus fixo ou reserva)."""

    model_config = ConfigDict(extra="forbid")

    apelido: str = Field(min_length=2, max_length=80)
    id_veiculo: int | None = Field(default=None, ge=1)

    @field_validator("apelido")
    @classmethod
    def validate_apelido(cls, value: str) -> str:
        return _clean_required_text(value, "Apelido do terminal")


class OnibusTerminalUpdate(BaseModel):
    """Atualização de vínculo de veículo, apelido ou ativação/desativação do terminal."""

    model_config = ConfigDict(extra="forbid")

    apelido: str | None = Field(default=None, min_length=2, max_length=80)
    id_veiculo: int | None = Field(default=None, ge=1)
    ativo: bool | None = None

    @field_validator("apelido")
    @classmethod
    def validate_apelido(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _clean_required_text(value, "Apelido do terminal")


class OnibusTerminalResponse(BaseModel):
    """Visão administrativa do terminal; nunca expõe hashes ou tokens."""

    id_terminal: int
    codigo_terminal: UUID
    id_veiculo: int | None
    nome_veiculo: str | None
    apelido: str
    pareado: bool
    pareado_em: datetime | None
    possui_codigo_pareamento: bool = False
    pareamento_expira_em: datetime | None
    ultimo_contato_em: datetime | None
    versao_modelo_facial: str | None
    ativo: bool
    criado_em: datetime
    atualizado_em: datetime


class OnibusPairingCodeResponse(BaseModel):
    """Código de pareamento exibido uma única vez para vincular o celular do ônibus."""

    id_terminal: int
    codigo_terminal: UUID
    apelido: str
    codigo_pareamento: str
    expira_em: datetime | None = None
    reutilizavel: bool = True


# ---------------------------------------------------------------------------
# Pessoas (Colaboradores e Motoristas)
# ---------------------------------------------------------------------------


class OnibusPessoaCreate(BaseModel):
    """Entrada para cadastrar um colaborador passageiro e/ou motorista."""

    model_config = ConfigDict(extra="forbid")

    nome_completo: str = Field(min_length=2, max_length=160)
    matricula: str | None = Field(default=None, max_length=30)
    setor_trabalho: str | None = Field(default=None, max_length=100)
    eh_passageiro: bool = True
    eh_motorista: bool = False
    id_rota_habitual: int | None = Field(default=None, ge=1)

    @field_validator("nome_completo")
    @classmethod
    def validate_nome(cls, value: str) -> str:
        return _clean_required_text(value, "Nome completo")

    @field_validator("matricula")
    @classmethod
    def validate_matricula(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        return _normalize_matricula(value)

    @field_validator("setor_trabalho")
    @classmethod
    def validate_setor(cls, value: str | None) -> str | None:
        return _clean_text(value)

    @model_validator(mode="after")
    def validate_roles(self) -> OnibusPessoaCreate:
        if not self.eh_passageiro and not self.eh_motorista:
            raise ValueError("A pessoa deve ser passageiro, motorista ou ambos.")
        return self


class OnibusPessoaUpdate(BaseModel):
    """Atualização parcial de colaborador ou motorista."""

    model_config = ConfigDict(extra="forbid")

    nome_completo: str | None = Field(default=None, min_length=2, max_length=160)
    matricula: str | None = Field(default=None, min_length=1, max_length=30)
    setor_trabalho: str | None = Field(default=None, max_length=100)
    eh_passageiro: bool | None = None
    eh_motorista: bool | None = None
    id_rota_habitual: int | None = Field(default=None, ge=1)
    ativo: bool | None = None

    @field_validator("nome_completo")
    @classmethod
    def validate_nome(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _clean_required_text(value, "Nome completo")

    @field_validator("matricula")
    @classmethod
    def validate_matricula(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _normalize_matricula(value)

    @field_validator("setor_trabalho")
    @classmethod
    def validate_setor(cls, value: str | None) -> str | None:
        return _clean_text(value)


class OnibusPessoaPinInput(BaseModel):
    """PIN numérico do motorista (6 a 8 dígitos), armazenado apenas como hash Argon2."""

    model_config = ConfigDict(extra="forbid")

    pin: str = Field(min_length=6, max_length=8)

    @field_validator("pin")
    @classmethod
    def validate_pin(cls, value: str) -> str:
        return _validate_pin_digits(value, "O PIN do motorista")


class OnibusUniversalCadastroPinStatusResponse(BaseModel):
    """Estado de configuração do PIN universal de cadastro de motoristas no terminal."""

    disponivel: bool = True
    configurado: bool
    atualizado_em: datetime | None = None
    atualizado_por_nome: str | None = None


class OnibusPessoaResponse(BaseModel):
    """Representação pública de pessoa; nunca devolve hash de PIN ou vetores faciais."""

    id_pessoa: int
    codigo_pessoa: UUID
    nome_completo: str
    matricula: str
    setor_trabalho: str | None
    eh_passageiro: bool
    eh_motorista: bool
    possui_pin: bool
    id_rota_habitual: int | None
    nome_rota_habitual: str | None
    biometria_situacao: OnibusBiometriaSituacao
    quantidade_templates: int
    termo_lgpd_versao: str | None
    termo_lgpd_registrado_em: datetime | None
    ativo: bool
    criado_em: datetime
    atualizado_em: datetime


class OnibusPessoaPage(BaseModel):
    """Página paginada do cadastro de colaboradores e motoristas."""

    items: list[OnibusPessoaResponse]
    total: int
    limit: int
    offset: int


class OnibusPessoaSearchItem(BaseModel):
    """Item leve para busca rápida pela supervisão (mínimo 3 caracteres)."""

    id_pessoa: int
    codigo_pessoa: UUID
    nome_completo: str
    matricula: str
    setor_trabalho: str | None
    biometria_situacao: OnibusBiometriaSituacao


# ---------------------------------------------------------------------------
# Importação CSV de Pessoas (prévia + confirmação atômica)
# ---------------------------------------------------------------------------


class OnibusPessoaCsvRowInput(BaseModel):
    """Linha estruturada de importação em lote (nome;matricula;setor;passageiro;motorista)."""

    model_config = ConfigDict(extra="forbid")

    linha: int = Field(ge=1)
    nome_completo: str = Field(max_length=160)
    matricula: str = Field(max_length=30)
    setor_trabalho: str | None = Field(default=None, max_length=100)
    eh_passageiro: bool = True
    eh_motorista: bool = False


class OnibusPessoaCsvImportRequest(BaseModel):
    """Solicitação de prévia (confirmar=False) ou gravação em lote (confirmar=True)."""

    model_config = ConfigDict(extra="forbid")

    confirmar: bool = False
    reativar_inativos: bool = False
    itens: list[OnibusPessoaCsvRowInput] = Field(min_length=1, max_length=500)


class OnibusPessoaCsvRowResult(BaseModel):
    """Resultado individual de validação/ação de uma linha do CSV."""

    linha: int
    matricula: str
    nome_completo: str
    acao: OnibusCsvRowAction
    motivo: str | None = None


class OnibusPessoaCsvImportResponse(BaseModel):
    """Resumo da prévia ou execução da importação CSV."""

    confirmado: bool
    total_linhas: int
    a_criar: int
    a_atualizar: int
    a_reativar: int
    erros: int
    itens: list[OnibusPessoaCsvRowResult]


# ---------------------------------------------------------------------------
# Biometria Facial e Termo LGPD
# ---------------------------------------------------------------------------


def _validate_vector_list(
    vectors: list[list[float]], *, min_count: int, max_count: int
) -> list[list[float]]:
    """Valida quantidade, dimensão uniforme (128D ou 512D) e finitude de vetores faciais."""
    if not (min_count <= len(vectors) <= max_count):
        raise ValueError(f"Informe entre {min_count} e {max_count} vetores faciais.")
    cleaned: list[list[float]] = []
    expected_dim: int | None = None
    allowed_label = " ou ".join(str(d) for d in sorted(SUPPORTED_FACE_VECTOR_DIMENSIONS))
    for idx, vec in enumerate(vectors, start=1):
        if len(vec) not in SUPPORTED_FACE_VECTOR_DIMENSIONS:
            raise ValueError(
                f"O vetor {idx} deve conter exatamente {allowed_label} dimensões."
            )
        if expected_dim is None:
            expected_dim = len(vec)
        elif len(vec) != expected_dim:
            raise ValueError(f"O vetor {idx} tem dimensão incompatível com as demais leituras.")
        parsed = [float(v) for v in vec]
        if any(not math.isfinite(v) for v in parsed):
            raise ValueError(f"O vetor {idx} contém valores não finitos.")
        cleaned.append(parsed)
    return cleaned


def _validate_image_list(
    images: list[str], *, min_count: int, max_count: int
) -> list[str]:
    """Valida quantidade, preenchimento e teto de tamanho de imagens faciais base64."""
    if not (min_count <= len(images) <= max_count):
        raise ValueError(f"Informe entre {min_count} e {max_count} imagens faciais.")
    cleaned: list[str] = []
    for idx, raw in enumerate(images, start=1):
        trimmed = raw.strip()
        if not trimmed:
            raise ValueError(f"A imagem facial {idx} está vazia.")
        if len(trimmed) > MAX_BASE64_CHARS:
            raise ValueError(f"A imagem facial {idx} excede o tamanho máximo permitido.")
        cleaned.append(trimmed)
    return cleaned


def _validate_qualidade_list(scores: list[Decimal]) -> list[Decimal]:
    """Garante que todas as notas de qualidade facial permaneçam no intervalo ``[0, 1]``."""
    for score in scores:
        if score < Decimal("0") or score > Decimal("1"):
            raise ValueError("A qualidade de cada captura deve estar entre 0 e 1.")
    return scores


class _BiometryEnrollmentPayloadBase(BaseModel):
    """Campos e validadores compartilhados para envio de 3 a 5 amostras biométricas + LGPD."""

    model_config = ConfigDict(extra="forbid")

    vetores: list[list[float]] | None = Field(default=None, min_length=3, max_length=5)
    imagens_base64: list[str] | None = Field(default=None, min_length=3, max_length=5)
    versao_modelo: str = Field(min_length=3, max_length=60)
    qualidade: list[Decimal] | None = Field(default=None, min_length=3, max_length=5)
    termo_lgpd_versao: str = Field(default="v1.0", min_length=2, max_length=20)

    @field_validator("vetores")
    @classmethod
    def validate_vetores(cls, value: list[list[float]] | None) -> list[list[float]] | None:
        if value is None:
            return None
        return _validate_vector_list(value, min_count=3, max_count=5)

    @field_validator("imagens_base64")
    @classmethod
    def validate_imagens(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        return _validate_image_list(value, min_count=3, max_count=5)

    @field_validator("versao_modelo")
    @classmethod
    def validate_versao_modelo(cls, value: str) -> str:
        return _clean_required_text(value, "Versão do modelo facial", min_length=3)

    @field_validator("termo_lgpd_versao")
    @classmethod
    def validate_termo(cls, value: str) -> str:
        return _clean_required_text(value, "Versão do termo LGPD", min_length=2)

    @field_validator("qualidade")
    @classmethod
    def validate_qualidades(cls, value: list[Decimal] | None) -> list[Decimal] | None:
        if value is None:
            return None
        return _validate_qualidade_list(value)

    @model_validator(mode="after")
    def validate_biometry_source(self) -> _BiometryEnrollmentPayloadBase:
        if self.imagens_base64 is None and self.vetores is None:
            raise ValueError("Informe imagens_base64 ou vetores faciais para o cadastro.")
        if self.imagens_base64 is not None and self.vetores is not None:
            raise ValueError("Envie apenas imagens_base64 ou vetores, nunca ambos.")
        if self.vetores is not None:
            if self.qualidade is None or len(self.vetores) != len(self.qualidade):
                raise ValueError(
                    "A lista de qualidade deve ter o mesmo tamanho da lista de vetores."
                )
        elif self.imagens_base64 is not None and self.qualidade is not None:
            if len(self.imagens_base64) != len(self.qualidade):
                raise ValueError(
                    "A lista de qualidade deve ter o mesmo tamanho da lista de imagens."
                )
        return self


class OnibusBiometriaUpsertRequest(_BiometryEnrollmentPayloadBase):
    """Cadastro ou substituição biométrica (3 a 5 imagens base64 ou vetores) + termo LGPD."""

    termo_lgpd_versao: str = Field(min_length=2, max_length=20)


class OnibusBiometriaRecusaRequest(BaseModel):
    """Registro formal da recusa da biometria com versão do termo LGPD."""

    model_config = ConfigDict(extra="forbid")

    termo_lgpd_versao: str = Field(min_length=2, max_length=20)

    @field_validator("termo_lgpd_versao")
    @classmethod
    def validate_termo(cls, value: str) -> str:
        return _clean_required_text(value, "Versão do termo LGPD", min_length=2)


class OnibusBiometriaTesteRequest(BaseModel):
    """Teste imediato de reconhecimento no Portal (2 imagens ou leituras, sem gravar embarque)."""

    model_config = ConfigDict(extra="forbid")

    leituras: list[list[float]] | None = Field(default=None, min_length=2, max_length=2)
    imagens_base64: list[str] | None = Field(default=None, min_length=2, max_length=2)
    versao_modelo: str = Field(min_length=3, max_length=60)

    @field_validator("leituras")
    @classmethod
    def validate_leituras(cls, value: list[list[float]] | None) -> list[list[float]] | None:
        if value is None:
            return None
        return _validate_vector_list(value, min_count=2, max_count=2)

    @field_validator("imagens_base64")
    @classmethod
    def validate_imagens(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        return _validate_image_list(value, min_count=2, max_count=2)

    @field_validator("versao_modelo")
    @classmethod
    def validate_versao(cls, value: str) -> str:
        return _clean_required_text(value, "Versão do modelo facial", min_length=3)

    @model_validator(mode="after")
    def validate_source(self) -> OnibusBiometriaTesteRequest:
        if (self.imagens_base64 is None) == (self.leituras is None):
            raise ValueError("Informe exatamente imagens_base64 ou leituras para o teste.")
        return self


class OnibusBiometriaTesteResponse(BaseModel):
    """Resultado do teste imediato após o cadastro facial (jamais devolve vetores)."""

    reconhecido: bool
    corresponde_a_pessoa: bool
    status: Literal["RECONHECIDO", "NAO_RECONHECIDO", "AMBIGUO", "LEITURAS_DIVERGENTES"]
    distancia_melhor: float | None
    distancia_segunda: float | None
    nome_reconhecido: str | None
    mensagem: str


# ---------------------------------------------------------------------------
# Terminal do Ônibus (Pareamento, Viagens, Embarques e Sincronização Offline)
# ---------------------------------------------------------------------------


class OnibusTerminalPairRequest(BaseModel):
    """Troca código de 8 caracteres (uso único) pelo token opaco do terminal."""

    model_config = ConfigDict(extra="forbid")

    codigo: str = Field(min_length=4, max_length=20)
    versao_modelo_facial: str | None = Field(default=None, max_length=60)


class OnibusTerminalPairResponse(BaseModel):
    """Credencial opaca emitida uma única vez para gravação no aparelho do ônibus."""

    token_terminal: str
    id_terminal: int
    codigo_terminal: UUID
    apelido: str
    id_veiculo: int | None
    nome_veiculo: str | None


class OnibusTerminalRotaItem(BaseModel):
    """Rota ativa exibida ao motorista para abertura de viagem."""

    id_rota: int
    nome: str
    sentido_padrao: OnibusSentido
    horario_previsto: str | None
    distancia_km: Decimal
    pontos: str | None


class OnibusTerminalViagemAberta(BaseModel):
    """Resumo da viagem atualmente aberta no ônibus vinculado ao terminal."""

    id_viagem: int
    codigo_viagem: UUID
    id_rota: int | None
    nome_rota: str | None
    sentido: OnibusSentido | None = None
    id_pessoa_motorista: int
    nome_motorista: str
    abertura_por: str
    iniciada_em: datetime
    fecha_automatico_em: datetime
    a_bordo_count: int
    pendentes_count: int


class OnibusTerminalConfigResponse(BaseModel):
    """Parâmetros operacionais enviados pelo servidor ao terminal."""

    versao_modelo_facial: str
    limiar_facial: float
    margem_facial: float
    fechamento_automatico_min: int
    aviso_encerramento_min: int
    max_tentativas_embarque: int
    max_tentativas_motorista: int
    tempo_leitura_segundos: int


class OnibusTerminalContextResponse(BaseModel):
    """Contexto completo do terminal para hidratar a tela do celular."""

    id_terminal: int
    codigo_terminal: UUID
    apelido: str
    id_veiculo: int | None
    nome_veiculo: str | None
    viagem_aberta: OnibusTerminalViagemAberta | None
    rotas_ativas: list[OnibusTerminalRotaItem]
    configuracao: OnibusTerminalConfigResponse
    servidor_em: datetime


class OnibusTerminalIdentifyDriverRequest(BaseModel):
    """Identificação facial do motorista (2 imagens ou leituras) para abertura ou encerramento."""

    model_config = ConfigDict(extra="forbid")

    leituras: list[list[float]] | None = Field(default=None, min_length=2, max_length=2)
    imagens_base64: list[str] | None = Field(default=None, min_length=2, max_length=2)
    versao_modelo: str = Field(min_length=3, max_length=60)

    @field_validator("leituras")
    @classmethod
    def validate_leituras(cls, value: list[list[float]] | None) -> list[list[float]] | None:
        if value is None:
            return None
        return _validate_vector_list(value, min_count=2, max_count=2)

    @field_validator("imagens_base64")
    @classmethod
    def validate_imagens(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        return _validate_image_list(value, min_count=2, max_count=2)

    @field_validator("versao_modelo")
    @classmethod
    def validate_versao(cls, value: str) -> str:
        return _clean_required_text(value, "Versão do modelo facial", min_length=3)

    @model_validator(mode="after")
    def validate_source(self) -> OnibusTerminalIdentifyDriverRequest:
        if (self.imagens_base64 is None) == (self.leituras is None):
            raise ValueError("Informe exatamente imagens_base64 ou leituras do motorista.")
        return self


class OnibusTerminalDriverPinRequest(BaseModel):
    """Identificação alternativa do motorista por PIN numérico (matrícula opcional)."""

    model_config = ConfigDict(extra="forbid")

    matricula: str | None = Field(default=None, min_length=1, max_length=30)
    pin: str = Field(min_length=6, max_length=8)

    @field_validator("matricula")
    @classmethod
    def validate_matricula(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        return _normalize_matricula(cleaned)

    @field_validator("pin")
    @classmethod
    def validate_pin(cls, value: str) -> str:
        return _validate_pin_digits(value, "O PIN")


class OnibusTerminalDriverConfirmResponse(BaseModel):
    """Resposta da identificação do motorista com token HMAC temporário."""

    reconhecido: bool
    id_pessoa: int | None = None
    nome_completo: str | None = None
    metodo: Literal["FACIAL", "PIN"] | None = None
    token_motorista: str | None = None
    expira_em_segundos: int | None = None
    motivo: str | None = None


class OnibusTerminalUniversalPinAuthRequest(BaseModel):
    """Autorização por PIN universal configurado pelo RH para cadastrar motorista no terminal."""

    model_config = ConfigDict(extra="forbid")

    pin: str = Field(min_length=6, max_length=8)

    @field_validator("pin")
    @classmethod
    def validate_pin(cls, value: str) -> str:
        return _validate_pin_digits(value, "O PIN universal")


class OnibusTerminalUniversalPinAuthResponse(BaseModel):
    """Token HMAC curto permitindo concluir o cadastro de um motorista no terminal."""

    autorizado: bool
    token_autorizacao: str
    expira_em_segundos: int


class _OnibusTerminalBiometryRegisterBase(_BiometryEnrollmentPayloadBase):
    """Campos comuns para cadastro biométrico pelo aplicativo do terminal."""

    nome_completo: str = Field(min_length=2, max_length=160)

    @field_validator("nome_completo")
    @classmethod
    def validate_nome(cls, value: str) -> str:
        return _clean_required_text(value, "Nome completo", min_length=2)


class OnibusTerminalRegisterDriverRequest(_OnibusTerminalBiometryRegisterBase):
    """Cadastro de novo motorista pelo aplicativo com autorização por PIN universal."""

    token_autorizacao: str = Field(min_length=10, max_length=400)
    pin: str | None = Field(default=None, max_length=8)
    eh_passageiro: bool = False

    @field_validator("pin")
    @classmethod
    def validate_optional_pin(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        return _validate_pin_digits(cleaned, "O PIN pessoal do motorista")


class OnibusTerminalRegisterDriverResponse(BaseModel):
    """Confirmação do motorista cadastrado pelo aplicativo do terminal."""

    id_pessoa: int
    codigo_pessoa: UUID
    nome_completo: str
    matricula: str
    eh_passageiro: bool
    possui_pin: bool
    quantidade_templates: int
    termo_lgpd_versao: str


class OnibusTerminalOpenTripRequest(BaseModel):
    """Abertura direta de viagem no terminal (Decisão 1A: rota, sentido e GPS opcionais)."""

    model_config = ConfigDict(extra="forbid")

    token_motorista: str = Field(min_length=10, max_length=400)
    id_rota: int | None = Field(default=None, ge=1)
    sentido: OnibusSentido | None = None
    lat: Decimal | None = Field(default=None, ge=Decimal("-90"), le=Decimal("90"))
    lng: Decimal | None = Field(default=None, ge=Decimal("-180"), le=Decimal("180"))
    precisao_m: Decimal | None = Field(default=None, ge=Decimal("0"), le=Decimal("50000"))
    chave_idempotencia: UUID


class OnibusTerminalBoardRequest(BaseModel):
    """Registro facial de embarque em chamada única (2 imagens ou leituras + evidência JPEG)."""

    model_config = ConfigDict(extra="forbid")

    leituras: list[list[float]] | None = Field(default=None, min_length=2, max_length=2)
    imagens_base64: list[str] | None = Field(default=None, min_length=2, max_length=2)
    versao_modelo: str = Field(min_length=3, max_length=60)
    lat: Decimal | None = Field(default=None, ge=Decimal("-90"), le=Decimal("90"))
    lng: Decimal | None = Field(default=None, ge=Decimal("-180"), le=Decimal("180"))
    precisao_m: Decimal | None = Field(default=None, ge=Decimal("0"), le=Decimal("50000"))
    capturado_em: datetime | None = None
    duracao_ms: int | None = Field(default=None, ge=0, le=120_000)
    evidencia_jpeg: str | None = Field(default=None, max_length=350_000)
    chave_idempotencia: UUID
    gerar_pendencia: bool = True

    @field_validator("leituras")
    @classmethod
    def validate_leituras(cls, value: list[list[float]] | None) -> list[list[float]] | None:
        if value is None:
            return None
        return _validate_vector_list(value, min_count=2, max_count=2)

    @field_validator("imagens_base64")
    @classmethod
    def validate_imagens(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        return _validate_image_list(value, min_count=2, max_count=2)

    @field_validator("versao_modelo")
    @classmethod
    def validate_versao(cls, value: str) -> str:
        return _clean_required_text(value, "Versão do modelo facial", min_length=3)

    @model_validator(mode="after")
    def validate_source(self) -> OnibusTerminalBoardRequest:
        if (self.imagens_base64 is None) == (self.leituras is None):
            raise ValueError("Informe exatamente imagens_base64 ou leituras para o embarque.")
        return self


class OnibusTerminalBoardResponse(BaseModel):
    """Confirmação imediata exibida na tela verde (201) ou azul (200 já registrado)."""

    status: Literal["REGISTRADO", "JA_REGISTRADO"]
    codigo_embarque: UUID
    id_pessoa: int
    nome_completo: str
    embarque_em: datetime
    a_bordo_count: int
    fechou_embarque_anterior: bool = False


class OnibusTerminalABordoItem(BaseModel):
    """Passageiro listado na conferência visual do motorista (a bordo agora)."""

    codigo_embarque: UUID
    id_pessoa: int
    nome_completo: str
    matricula: str
    setor_trabalho: str | None = None
    embarque_em: datetime
    origem: str
    registrado_offline: bool


class OnibusTerminalCloseTripRequest(BaseModel):
    """Encerramento da viagem atual pelo motorista."""

    model_config = ConfigDict(extra="forbid")

    token_motorista: str = Field(min_length=10, max_length=400)
    lat: Decimal | None = Field(default=None, ge=Decimal("-90"), le=Decimal("90"))
    lng: Decimal | None = Field(default=None, ge=Decimal("-180"), le=Decimal("180"))


class OnibusTerminalCloseTripResponse(BaseModel):
    """Resumo exibido ao motorista após encerrar a viagem."""

    codigo_viagem: UUID
    iniciada_em: datetime
    encerrada_em: datetime
    duracao_minutos: int
    total_passageiros: int
    pendentes_count: int
    distancia_km: Decimal | None


type OnibusTerminalSyncItemTipo = Literal[
    "ABRIR_VIAGEM",
    "EMBARQUE",
    "ENCERRAR_VIAGEM",
    "CADASTRAR_PASSAGEIRO",
    "CADASTRAR_MOTORISTA",
]


class OnibusTerminalSyncItem(BaseModel):
    """Item enfileirado offline no IndexedDB do celular do ônibus (Outbox Pattern)."""

    model_config = ConfigDict(extra="forbid")

    tipo: OnibusTerminalSyncItemTipo
    chave_idempotencia: UUID
    capturado_em: datetime
    leituras: list[list[float]] | None = Field(default=None, min_length=2, max_length=2)
    leituras_motorista: list[list[float]] | None = Field(default=None, min_length=2, max_length=2)
    vetores: list[list[float]] | None = Field(default=None, min_length=3, max_length=5)
    qualidade: list[Decimal] | None = Field(default=None, min_length=3, max_length=5)
    imagens_base64: list[str] | None = Field(default=None, min_length=2, max_length=5)
    imagens_motorista_base64: list[str] | None = Field(default=None, min_length=2, max_length=2)
    versao_modelo: str | None = Field(default=None, max_length=60)
    matricula_motorista: str | None = Field(default=None, max_length=30)
    pin_motorista: str | None = Field(default=None, max_length=8)
    nome_completo: str | None = Field(default=None, max_length=160)
    pin_universal_cadastro: str | None = Field(default=None, max_length=8)
    pin_novo_motorista: str | None = Field(default=None, max_length=8)
    eh_passageiro: bool | None = None
    termo_lgpd_versao: str | None = Field(default=None, max_length=20)
    id_rota: int | None = Field(default=None, ge=1)
    sentido: OnibusSentido | None = None
    lat: Decimal | None = Field(default=None, ge=Decimal("-90"), le=Decimal("90"))
    lng: Decimal | None = Field(default=None, ge=Decimal("-180"), le=Decimal("180"))
    precisao_m: Decimal | None = Field(default=None, ge=Decimal("0"), le=Decimal("50000"))
    duracao_ms: int | None = Field(default=None, ge=0, le=120_000)
    evidencia_jpeg: str | None = Field(default=None, max_length=350_000)

    @field_validator("leituras", "leituras_motorista")
    @classmethod
    def validate_leituras(cls, value: list[list[float]] | None) -> list[list[float]] | None:
        if value is None:
            return None
        return _validate_vector_list(value, min_count=2, max_count=2)

    @field_validator("vetores")
    @classmethod
    def validate_vetores(cls, value: list[list[float]] | None) -> list[list[float]] | None:
        if value is None:
            return None
        return _validate_vector_list(value, min_count=3, max_count=5)

    @field_validator("qualidade")
    @classmethod
    def validate_qualidades(cls, value: list[Decimal] | None) -> list[Decimal] | None:
        if value is None:
            return None
        return _validate_qualidade_list(value)

    @field_validator("imagens_base64")
    @classmethod
    def validate_imagens(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        return _validate_image_list(value, min_count=2, max_count=5)

    @field_validator("imagens_motorista_base64")
    @classmethod
    def validate_imagens_motorista(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        return _validate_image_list(value, min_count=2, max_count=2)

    @field_validator("matricula_motorista")
    @classmethod
    def validate_mat(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        return _normalize_matricula(cleaned)

    @field_validator("nome_completo", "termo_lgpd_versao")
    @classmethod
    def validate_optional_text(cls, value: str | None) -> str | None:
        return _clean_text(value)


class OnibusTerminalSyncRequest(BaseModel):
    """Lote ordenado de registros offline enviados ao restabelecer a conexão."""

    model_config = ConfigDict(extra="forbid")

    itens: list[OnibusTerminalSyncItem] = Field(min_length=1, max_length=200)


class OnibusTerminalSyncItemResult(BaseModel):
    """Resultado individual de cada item do lote offline."""

    chave_idempotencia: UUID
    tipo: OnibusTerminalSyncItemTipo
    status: Literal["PROCESSADO", "JA_PROCESSADO", "RECUSADO"]
    codigo_erro: str | None = None
    mensagem: str | None = None
    matricula: str | None = None


class OnibusTerminalSyncResponse(BaseModel):
    """Resumo da sincronização em lote do terminal."""

    processados: int
    ja_processados: int
    recusados: int
    itens: list[OnibusTerminalSyncItemResult]


# ---------------------------------------------------------------------------
# Gestão (Agora) e Supervisão (Pendências e Registro Manual)
# ---------------------------------------------------------------------------


type OnibusMotivoManual = Literal["NAO_RECONHECIDO", "SEM_BIOMETRIA", "FALHA_TERMINAL", "OUTRO"]
type OnibusTentativaSituacao = Literal["PENDENTE", "REGISTRADA", "DESCARTADA", "VENCIDA"]


class OnibusPainelABordoItem(BaseModel):
    """Colaborador atualmente a bordo exibido no card expansível da tela Agora."""

    codigo_embarque: UUID
    id_pessoa: int
    nome_completo: str
    matricula: str
    setor_trabalho: str | None
    embarque_em: datetime
    origem: str
    motivo_manual: str | None = None
    registrado_offline: bool
    sem_localizacao: bool


class OnibusPainelViagemItem(BaseModel):
    """Card de viagem aberta na tela Agora com terminal e lista a bordo."""

    id_viagem: int
    codigo_viagem: UUID
    id_veiculo: int
    nome_veiculo: str
    placa_veiculo: str | None
    id_rota: int | None
    nome_rota: str | None
    sentido: OnibusSentido | None = None
    distancia_km: Decimal | None
    id_pessoa_motorista: int
    nome_motorista: str
    abertura_por: str
    iniciada_em: datetime
    fecha_automatico_em: datetime
    a_bordo_count: int
    pendentes_viagem_count: int
    terminal_apelido: str | None
    terminal_ultimo_contato_em: datetime | None
    terminal_online: bool
    a_bordo: list[OnibusPainelABordoItem]


class OnibusPainelTerminalItem(BaseModel):
    """Situação de comunicação dos terminais ativos na tela Agora."""

    id_terminal: int
    codigo_terminal: UUID
    apelido: str
    id_veiculo: int | None
    nome_veiculo: str | None
    pareado: bool
    online: bool
    ultimo_contato_em: datetime | None
    versao_modelo_facial: str | None
    viagem_aberta_codigo: UUID | None = None


class OnibusPainelKpisDia(BaseModel):
    """Indicadores operacionais do dia atual (America/Sao_Paulo) no painel Agora."""

    viagens_abertas: int
    viagens_concluidas_hoje: int
    colaboradores_a_bordo: int
    embarques_hoje: int
    embarques_faciais_hoje: int
    embarques_manuais_hoje: int
    pendencias_abertas: int


class OnibusPainelResponse(BaseModel):
    """Resposta agregada da tela Agora para atualização automática a cada 30s."""

    atualizado_em: datetime
    pendentes_reconhecimento_count: int
    kpis_dia: OnibusPainelKpisDia
    viagens_abertas: list[OnibusPainelViagemItem]
    terminais: list[OnibusPainelTerminalItem]


class OnibusPendenciaSugestao(BaseModel):
    """Pessoa sugerida para resolução rápida de pendência pela supervisão."""

    id_pessoa: int
    nome_completo: str
    matricula: str
    setor_trabalho: str | None
    distancia: Decimal | None = None
    origem_sugestao: Literal["CANDIDATO_1", "CANDIDATO_2", "ROTA_HABITUAL"]
    ja_embarcou_na_viagem: bool = False


class OnibusPendenciaItem(BaseModel):
    """Falha ou ambiguidade do reconhecimento encaminhada à fila de supervisão."""

    id_tentativa: int
    ocorrida_em: datetime
    motivo: str
    situacao: OnibusTentativaSituacao
    id_viagem: int | None
    codigo_viagem: UUID | None
    viagem_iniciada_em: datetime | None
    viagem_encerrada_em: datetime | None
    id_veiculo: int | None
    nome_veiculo: str | None
    nome_rota: str | None
    sentido: OnibusSentido | None
    nome_motorista: str | None
    terminal_apelido: str | None
    id_evidencia: int | None
    evidencia_disponivel: bool
    distancia_melhor: Decimal | None
    distancia_segunda: Decimal | None
    duracao_ms: int | None
    latitude: Decimal | None
    longitude: Decimal | None
    precisao_m: Decimal | None
    resolvida_em: datetime | None
    resolvida_por_nome: str | None
    motivo_descarte: str | None
    prazo_expira_em: datetime | None
    fora_do_prazo_24h: bool
    sugestoes: list[OnibusPendenciaSugestao]


class OnibusPendenciaPage(BaseModel):
    """Página estável de pendências e recusas de reconhecimento."""

    items: list[OnibusPendenciaItem]
    total: int
    limit: int
    offset: int


class OnibusPendenciaRegistrarRequest(BaseModel):
    """Confirmação manual da supervisão vinculada a uma pendência do terminal."""

    model_config = ConfigDict(extra="forbid")

    id_pessoa: int = Field(ge=1)
    motivo_manual: OnibusMotivoManual = "NAO_RECONHECIDO"
    motivo_manual_texto: str | None = Field(default=None, max_length=300)

    @field_validator("motivo_manual_texto")
    @classmethod
    def validate_motivo_texto(cls, value: str | None) -> str | None:
        return _clean_text(value)

    @model_validator(mode="after")
    def validate_outro(self) -> OnibusPendenciaRegistrarRequest:
        if self.motivo_manual == "OUTRO" and (
            not self.motivo_manual_texto or len(self.motivo_manual_texto) < 3
        ):
            raise ValueError("Descreva o motivo manual com pelo menos 3 caracteres.")
        return self


class OnibusPendenciaDescartarRequest(BaseModel):
    """Descarte auditado de pendência pela supervisão."""

    model_config = ConfigDict(extra="forbid")

    motivo: str = Field(min_length=3, max_length=300)

    @field_validator("motivo")
    @classmethod
    def validate_motivo(cls, value: str) -> str:
        return _clean_required_text(value, "Motivo do descarte", min_length=3)


class OnibusRegistroManualAvulsoRequest(BaseModel):
    """Registro manual avulso sem tentativa prévia no terminal (Regra 5.11)."""

    model_config = ConfigDict(extra="forbid")

    id_pessoa: int = Field(ge=1)
    embarque_em: datetime
    motivo_manual: OnibusMotivoManual
    motivo_manual_texto: str | None = Field(default=None, max_length=300)
    chave_idempotencia: UUID | None = None

    @field_validator("motivo_manual_texto")
    @classmethod
    def validate_motivo_texto(cls, value: str | None) -> str | None:
        return _clean_text(value)

    @model_validator(mode="after")
    def validate_outro(self) -> OnibusRegistroManualAvulsoRequest:
        if self.motivo_manual == "OUTRO" and (
            not self.motivo_manual_texto or len(self.motivo_manual_texto) < 3
        ):
            raise ValueError("Descreva o motivo manual com pelo menos 3 caracteres.")
        return self


class OnibusRegistroManualResponse(BaseModel):
    """Resposta ao gravar um embarque manual pela supervisão."""

    codigo_embarque: UUID
    codigo_viagem: UUID
    id_pessoa: int
    nome_completo: str
    matricula: str
    origem: str
    motivo_manual: str
    embarque_em: datetime
    fechou_embarque_anterior: bool = False
    id_tentativa_origem: int | None = None


# ---------------------------------------------------------------------------
# Viagens (Histórico, Detalhe e Ações Corretivas da Gestão)
# ---------------------------------------------------------------------------


type OnibusViagemStatusFiltro = Literal["TODAS", "ABERTA", "ENCERRADA", "FECHADA_AUTOMATICO"]
type OnibusPessoaUsoSort = Literal["viagens_desc", "viagens_asc", "nome_asc", "ultima_desc"]


class OnibusGestaoOpenTripRequest(BaseModel):
    """Abertura de viagem sem terminal pela gestão (Regra 4.8 / 7.4)."""

    model_config = ConfigDict(extra="forbid")

    id_veiculo: int = Field(ge=1)
    id_rota: int | None = Field(default=None, ge=1)
    sentido: OnibusSentido | None = None
    id_pessoa_motorista: int = Field(ge=1)
    motivo: str = Field(min_length=3, max_length=300)
    chave_idempotencia: UUID | None = None

    @field_validator("motivo")
    @classmethod
    def validate_motivo(cls, value: str) -> str:
        return _clean_required_text(value, "Motivo da abertura", min_length=3)


class OnibusGestaoCloseTripRequest(BaseModel):
    """Encerramento corretivo de viagem pela gestão (motivo obrigatório)."""

    model_config = ConfigDict(extra="forbid")

    motivo: str = Field(min_length=3, max_length=300)

    @field_validator("motivo")
    @classmethod
    def validate_motivo(cls, value: str) -> str:
        return _clean_required_text(value, "Motivo do encerramento", min_length=3)


class OnibusViagemSummaryItem(BaseModel):
    """Linha resumida de viagem para listagem histórica e cabeçalho de detalhe."""

    id_viagem: int
    codigo_viagem: UUID
    id_veiculo: int
    nome_veiculo: str
    placa_veiculo: str | None
    id_rota: int | None
    nome_rota: str | None
    horario_previsto_rota: str | None
    sentido: OnibusSentido | None = None
    distancia_km: Decimal | None
    id_pessoa_motorista: int
    nome_motorista: str
    abertura_por: str
    aberta_offline: bool
    iniciada_em: datetime
    encerrada_em: datetime | None
    encerrada_por: str | None
    encerramento_por: str | None
    motivo_encerramento: str | None
    fechada_automaticamente: bool
    duracao_minutos: int | None
    total_embarques: int
    embarques_faciais: int
    embarques_manuais: int
    a_bordo_count: int
    pendentes_count: int


class OnibusViagemPage(BaseModel):
    """Página estável do histórico de viagens."""

    items: list[OnibusViagemSummaryItem]
    total: int
    limit: int
    offset: int


type OnibusTrajetoStatus = Literal[
    "SINCRONIZADO",
    "AO_VIVO",
    "SEM_PONTOS",
    "NAO_CONFIGURADO",
    "VEICULO_NAO_VINCULADO",
    "ERRO_COBLI",
]


class OnibusTrajetoPonto(BaseModel):
    """Coordenada georreferenciada real da trilha GPS da Cobli."""

    lat: float
    lng: float
    capturado_em: datetime | None = None
    velocidade_kmh: float | None = None


class OnibusTrajetoParada(BaseModel):
    """Parada detectada pela Cobli ao longo do trajeto da viagem."""

    lat: float
    lng: float
    inicio_em: datetime | None = None
    duracao_seg: int | None = None
    cercas: list[str] = Field(default_factory=list)


class OnibusTrajetoPosicaoAtual(BaseModel):
    """Telemetria instantânea do ônibus na Cobli para acompanhamento ao vivo."""

    lat: float
    lng: float
    velocidade_kmh: float | None = None
    ignicao_ligada: bool | None = None
    direcao: float | None = None
    atualizado_em: datetime | None = None
    gps_ativo: bool | None = None


class OnibusViagemTrajetoResponse(BaseModel):
    """Trajeto real da viagem (Cobli) para renderização no mapa interativo do Portal."""

    codigo_viagem: UUID
    disponivel: bool
    ao_vivo: bool
    status: OnibusTrajetoStatus
    mensagem: str | None = None
    fonte: str = "COBLI"
    cobli_vehicle_id: str | None = None
    cobli_device_id: str | None = None
    janela_inicio_em: datetime | None = None
    janela_fim_em: datetime | None = None
    sincronizado_em: datetime | None = None
    distancia_km: Decimal | None = None
    velocidade_media_kmh: Decimal | None = None
    velocidade_max_kmh: Decimal | None = None
    pontos_count: int = 0
    paradas_count: int = 0
    pontos: list[OnibusTrajetoPonto] = Field(default_factory=list)
    paradas: list[OnibusTrajetoParada] = Field(default_factory=list)
    posicao_atual: OnibusTrajetoPosicaoAtual | None = None


class OnibusViagemEmbarqueItem(BaseModel):
    """Embarque detalhado dentro de uma viagem."""

    id_embarque: int
    codigo_embarque: UUID
    id_pessoa: int
    nome_completo: str
    matricula: str
    setor_trabalho: str | None
    origem: str
    embarque_em: datetime
    saida_em: datetime | None
    modo_saida: str | None
    registrado_offline: bool
    distancia_facial: Decimal | None
    duracao_ms: int | None
    id_evidencia: int | None
    evidencia_disponivel: bool
    usuario_registro_nome: str | None
    motivo_manual: str | None
    motivo_manual_texto: str | None
    latitude: Decimal | None
    longitude: Decimal | None
    precisao_m: Decimal | None
    sem_localizacao: bool


class OnibusViagemEventoItem(BaseModel):
    """Evento de auditoria vinculado à viagem ou aos seus embarques."""

    id_evento: int
    entidade_tipo: str
    tipo_evento: str
    ator_nome: str | None
    ocorrido_em: datetime
    detalhes: dict[str, object]


class OnibusViagemDetailResponse(BaseModel):
    """Detalhe completo de uma viagem (passageiros, recusas, GPS e eventos)."""

    viagem: OnibusViagemSummaryItem
    inicio_lat: Decimal | None
    inicio_lng: Decimal | None
    inicio_precisao_m: Decimal | None
    fim_lat: Decimal | None
    fim_lng: Decimal | None
    encerrada_por_usuario_nome: str | None
    pode_registrar_manual: bool
    prazo_manual_ate: datetime | None
    embarques: list[OnibusViagemEmbarqueItem]
    tentativas: list[OnibusPendenciaItem]
    eventos: list[OnibusViagemEventoItem]


# ---------------------------------------------------------------------------
# Uso por Colaborador, Indicadores (4.9) e Métricas Técnicas (12.2)
# ---------------------------------------------------------------------------


class OnibusPessoaUsoItem(BaseModel):
    """Resumo de uso do ônibus por colaborador no período."""

    id_pessoa: int
    nome_completo: str
    matricula: str
    setor_trabalho: str | None
    biometria_situacao: OnibusBiometriaSituacao
    ativo: bool
    total_embarques: int
    embarques_faciais: int
    embarques_manuais: int
    ultima_viagem_em: datetime | None


class OnibusPessoaUsoPage(BaseModel):
    """Página de uso por colaborador com média do período."""

    items: list[OnibusPessoaUsoItem]
    total: int
    media_viagens_por_colaborador: float
    limit: int
    offset: int


class OnibusPessoaEmbarqueItem(BaseModel):
    """Histórico individual de embarque de um colaborador."""

    codigo_embarque: UUID
    codigo_viagem: UUID
    nome_veiculo: str
    nome_rota: str | None
    sentido: OnibusSentido | None = None
    embarque_em: datetime
    saida_em: datetime | None
    modo_saida: str | None
    origem: str
    motivo_manual: str | None
    registrado_offline: bool
    sem_localizacao: bool
    id_evidencia: int | None
    evidencia_disponivel: bool


class OnibusPessoaEmbarquePage(BaseModel):
    """Página do histórico de embarques de um colaborador."""

    id_pessoa: int
    nome_completo: str
    matricula: str
    setor_trabalho: str | None
    biometria_situacao: OnibusBiometriaSituacao
    items: list[OnibusPessoaEmbarqueItem]
    total: int
    limit: int
    offset: int


class OnibusSemBiometriaItem(BaseModel):
    """Colaborador ativo sem biometria cadastrada (para acompanhamento e agendamento)."""

    id_pessoa: int
    nome_completo: str
    matricula: str
    setor_trabalho: str | None
    biometria_situacao: OnibusBiometriaSituacao
    embarques_manuais_periodo: int = 0


class OnibusIndicadoresCadastrados(BaseModel):
    """Cobertura biométrica de passageiros ativos."""

    total_ativos: int
    com_biometria: int
    sem_biometria_pendente: int
    sem_biometria_recusada: int
    cobertura_percentual: float
    sem_biometria_lista: list[OnibusSemBiometriaItem]


class OnibusIndicadoresViagens(BaseModel):
    """Resumo de viagens concluídas e abertas no período."""

    total_feitas: int
    encerradas_motorista: int
    encerradas_gestao: int
    fechadas_automaticamente: int
    abertas_no_periodo: int


class OnibusIndicadoresEmbarques(BaseModel):
    """Resumo de embarques e médias de ocupação/uso no período."""

    total: int
    faciais: int
    manuais: int
    taxa_facial_percentual: float
    ocupacao_media_por_viagem: float
    colaboradores_distintos_periodo: int
    media_colaboradores_por_dia: float
    media_viagens_por_colaborador: float


class OnibusIndicadorDiaItem(BaseModel):
    """Série diária de viagens, pessoas distintas, embarques e KM."""

    data: date
    viagens_feitas: int
    fechadas_automaticamente: int
    colaboradores_distintos: int
    embarques: int
    embarques_faciais: int
    embarques_manuais: int
    km_total: Decimal


class OnibusIndicadorRotaItem(BaseModel):
    """Agregação de viagens, ocupação e KM planejado por rota/horário."""

    id_rota: int | None
    nome_rota: str
    horario_previsto: str | None
    sentido_padrao: OnibusSentido | None
    viagens_feitas: int
    embarques: int
    colaboradores_distintos: int
    ocupacao_media: float
    km_total: Decimal


class OnibusIndicadoresResponse(BaseModel):
    """Painel gerencial de indicadores do Controle do Ônibus (Seção 4.9)."""

    periodo_de: date
    periodo_ate: date
    cadastrados: OnibusIndicadoresCadastrados
    viagens: OnibusIndicadoresViagens
    embarques: OnibusIndicadoresEmbarques
    km_total: Decimal
    por_dia: list[OnibusIndicadorDiaItem]
    por_rota: list[OnibusIndicadorRotaItem]
    por_colaborador: list[OnibusPessoaUsoItem]
    manuais_sem_biometria: list[OnibusSemBiometriaItem]


class OnibusIndicadorEmbarqueItem(BaseModel):
    """Linha nominal do detalhamento (drill-down) de embarques por dia ou rota."""

    codigo_embarque: UUID
    codigo_viagem: UUID
    id_pessoa: int
    nome_completo: str
    matricula: str
    setor_trabalho: str | None
    nome_veiculo: str
    placa_veiculo: str | None
    nome_rota: str | None
    sentido: OnibusSentido | None = None
    nome_motorista: str | None
    embarque_em: datetime
    saida_em: datetime | None
    modo_saida: str | None
    origem: str
    motivo_manual: str | None
    registrado_offline: bool
    sem_localizacao: bool
    id_evidencia: int | None
    evidencia_disponivel: bool


class OnibusIndicadorEmbarquePage(BaseModel):
    """Página do detalhamento nominal de embarques para um dia ou rota dos indicadores."""

    items: list[OnibusIndicadorEmbarqueItem]
    total: int
    colaboradores_distintos: int
    limit: int
    offset: int


class OnibusContagemMotivoItem(BaseModel):
    """Contagem e percentual por motivo (recusas ou registros manuais)."""

    motivo: str
    quantidade: int
    percentual: float


class OnibusMetricaDiaItem(BaseModel):
    """Série diária de desempenho do reconhecimento facial."""

    data: date
    embarques_faciais: int
    embarques_manuais: int
    recusas: int
    ambiguos: int
    tempo_medio_ms: int | None
    registros_offline: int


class OnibusMetricaVeiculoItem(BaseModel):
    """Desempenho do reconhecimento agregado por ônibus."""

    id_veiculo: int | None
    nome_veiculo: str
    viagens: int
    embarques_faciais: int
    embarques_manuais: int
    recusas: int
    tempo_medio_ms: int | None


class OnibusMetricaHorarioItem(BaseModel):
    """Tempo por pessoa e por viagem agrupado por horário/rota."""

    horario_label: str
    viagens: int
    embarques_faciais: int
    embarques_manuais: int
    tempo_medio_ms: int | None
    tempo_total_embarque_medio_seg: int | None


class OnibusFalhaRepetidaItem(BaseModel):
    """Colaborador com falhas repetidas no período (candidato a recadastro facial)."""

    id_pessoa: int
    nome_completo: str
    matricula: str
    setor_trabalho: str | None
    biometria_situacao: OnibusBiometriaSituacao
    ocorrencias_falha: int
    viagens_com_falha: int
    ultima_ocorrencia_em: datetime | None


class OnibusMetricasResumo(BaseModel):
    """KPIs técnicos consolidados do reconhecimento facial (Seção 12.2)."""

    total_embarques: int
    embarques_faciais: int
    embarques_manuais: int
    taxa_reconhecimento_facial_pct: float
    total_recusas: int
    recusas_nao_reconhecido: int
    recusas_ambiguo: int
    recusas_leituras_divergentes: int
    taxa_primeira_tentativa_pct: float
    taxa_ate_terceira_tentativa_pct: float
    tempo_medio_ms: int | None
    registros_offline: int
    terminais_sem_contato: int


class OnibusMetricasReconhecimentoResponse(BaseModel):
    """Painel técnico de reconhecimento facial, recusas e saúde dos terminais."""

    periodo_de: date
    periodo_ate: date
    resumo: OnibusMetricasResumo
    manuais_por_motivo: list[OnibusContagemMotivoItem]
    recusas_por_motivo: list[OnibusContagemMotivoItem]
    por_dia: list[OnibusMetricaDiaItem]
    por_veiculo: list[OnibusMetricaVeiculoItem]
    por_horario: list[OnibusMetricaHorarioItem]
    falhas_repetidas: list[OnibusFalhaRepetidaItem]


# ---------------------------------------------------------------------------
# Convites Mágicos de Gestores (Link dedicado de Cadastro + Biometria)
# ---------------------------------------------------------------------------


class OnibusConviteGestorCreate(BaseModel):
    """Entrada do RH para emitir um link mágico revogável para um gestor cadastrar sua equipe."""

    model_config = ConfigDict(extra="forbid")

    nome_gestor: str = Field(min_length=2, max_length=120)
    setor_trabalho: str | None = Field(default=None, max_length=100)
    id_rota_padrao: int | None = Field(default=None, ge=1)
    expira_em_dias: int | None = Field(default=None, ge=1, le=365)

    @field_validator("nome_gestor")
    @classmethod
    def validate_nome_gestor(cls, value: str) -> str:
        return _clean_required_text(value, "Nome do gestor")

    @field_validator("setor_trabalho")
    @classmethod
    def validate_setor_trabalho(cls, value: str | None) -> str | None:
        return _clean_text(value)


class OnibusConviteGestorResponse(BaseModel):
    """Metadados de um link de gestor cadastrado no RH (sem expor segredo)."""

    id_convite: int
    codigo_convite: UUID
    nome_gestor: str
    setor_trabalho: str | None
    id_rota_padrao: int | None
    nome_rota_padrao: str | None
    ativo: bool
    expira_em: datetime | None
    revogado_em: datetime | None
    ultimo_uso_em: datetime | None
    total_cadastros: int
    criado_por_nome: str | None
    criado_em: datetime
    atualizado_em: datetime


class OnibusConviteGestorEmitidoResponse(BaseModel):
    """Retorno imediato ao gerar/regenerar um link (token visível apenas nesta resposta)."""

    convite: OnibusConviteGestorResponse
    token_acesso: str
    caminho_relativo: str


class OnibusCadastroGestorContextResponse(BaseModel):
    """Contexto enxuto exibido ao gestor ao abrir o link dedicado (sem expor lista de pessoas)."""

    nome_gestor: str
    setor_trabalho: str | None
    setor_travado: bool
    id_rota_padrao: int | None
    nome_rota_padrao: str | None
    expira_em: datetime | None
    rotas: list[OnibusTerminalRotaItem]
    versao_modelo_facial: str
    termo_lgpd_versao_padrao: str


class OnibusCadastroGestorPessoaRequest(_BiometryEnrollmentPayloadBase):
    """Cadastro atômico de colaborador + biometria facial feito pelo gestor via link dedicado."""

    nome_completo: str = Field(min_length=2, max_length=160)
    matricula: str | None = Field(default=None, max_length=30)
    setor_trabalho: str | None = Field(default=None, max_length=100)
    id_rota_habitual: int | None = Field(default=None, ge=1)

    @field_validator("nome_completo")
    @classmethod
    def validate_nome_completo(cls, value: str) -> str:
        return _clean_required_text(value, "Nome completo")

    @field_validator("matricula")
    @classmethod
    def validate_matricula(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        return _normalize_matricula(value)

    @field_validator("setor_trabalho")
    @classmethod
    def validate_setor(cls, value: str | None) -> str | None:
        return _clean_text(value)


class OnibusCadastroGestorPessoaResponse(BaseModel):
    """Confirmação imediata devolvida ao gestor após gravar pessoa + 3 templates faciais."""

    id_pessoa: int
    codigo_pessoa: UUID
    nome_completo: str
    matricula: str
    setor_trabalho: str | None
    id_rota_habitual: int | None
    nome_rota_habitual: str | None
    quantidade_templates: int
    termo_lgpd_versao: str
