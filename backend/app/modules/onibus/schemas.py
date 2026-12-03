"""Contratos Pydantic de entrada e saída do módulo Controle do Ônibus."""

from __future__ import annotations

import math
import re
from datetime import datetime
from decimal import Decimal
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .crypto import FACE_VECTOR_DIMENSIONS

type OnibusSentido = Literal["ENTRADA", "SAIDA"]
type OnibusBiometriaSituacao = Literal["PENDENTE", "CADASTRADA", "RECUSADA"]
type OnibusPessoaPapelFiltro = Literal["TODOS", "PASSAGEIRO", "MOTORISTA"]
type OnibusCsvRowAction = Literal["CRIAR", "ATUALIZAR", "REATIVAR", "ERRO"]

_TIME_HHMM_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
_PLATE_RE = re.compile(r"^[A-Z0-9]{7}$")
_PIN_RE = re.compile(r"^[0-9]{6,8}$")


def _clean_text(value: str | None) -> str | None:
    if value is None:
        return None
    normalized = " ".join(value.split())
    return normalized or None


def _clean_required_text(value: str, label: str, *, min_length: int = 2) -> str:
    cleaned = _clean_text(value)
    if not cleaned or len(cleaned) < min_length:
        raise ValueError(f"{label} deve ter pelo menos {min_length} caracteres.")
    return cleaned


def _normalize_plate(value: str | None) -> str | None:
    if value is None:
        return None
    compact = re.sub(r"[^A-Za-z0-9]", "", value).upper()
    if not compact:
        return None
    if not _PLATE_RE.match(compact):
        raise ValueError("Placa inválida. Informe 7 caracteres alfanuméricos (ex.: ABC1D23).")
    return compact


def _normalize_matricula(value: str) -> str:
    cleaned = " ".join(value.split()).upper()
    if not cleaned:
        raise ValueError("Informe a matrícula do colaborador.")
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
    distancia_km: Decimal = Field(gt=Decimal("0"), max_digits=6, decimal_places=1, allow_inf_nan=False)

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
    pareamento_expira_em: datetime | None
    ultimo_contato_em: datetime | None
    versao_modelo_facial: str | None
    ativo: bool
    criado_em: datetime
    atualizado_em: datetime


class OnibusPairingCodeResponse(BaseModel):
    """Código temporário de pareamento exibido uma única vez para digitar no celular."""

    id_terminal: int
    codigo_terminal: UUID
    apelido: str
    codigo_pareamento: str
    expira_em: datetime


# ---------------------------------------------------------------------------
# Pessoas (Colaboradores e Motoristas)
# ---------------------------------------------------------------------------


class OnibusPessoaCreate(BaseModel):
    """Entrada para cadastrar um colaborador passageiro e/ou motorista."""

    model_config = ConfigDict(extra="forbid")

    nome_completo: str = Field(min_length=2, max_length=160)
    matricula: str = Field(min_length=1, max_length=30)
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
    def validate_matricula(cls, value: str) -> str:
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
        cleaned = value.strip()
        if not _PIN_RE.match(cleaned):
            raise ValueError("O PIN do motorista deve conter de 6 a 8 dígitos numéricos.")
        return cleaned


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


def _validate_vector_list(vectors: list[list[float]], *, min_count: int, max_count: int) -> list[list[float]]:
    if not (min_count <= len(vectors) <= max_count):
        raise ValueError(f"Informe entre {min_count} e {max_count} vetores faciais.")
    cleaned: list[list[float]] = []
    for idx, vec in enumerate(vectors, start=1):
        if len(vec) != FACE_VECTOR_DIMENSIONS:
            raise ValueError(
                f"O vetor {idx} deve conter exatamente {FACE_VECTOR_DIMENSIONS} dimensões."
            )
        parsed = [float(v) for v in vec]
        if any(not math.isfinite(v) for v in parsed):
            raise ValueError(f"O vetor {idx} contém valores não finitos.")
        cleaned.append(parsed)
    return cleaned


class OnibusBiometriaUpsertRequest(BaseModel):
    """Cadastro ou substituição dos vetores faciais (3 a 5 amostras) + ciência LGPD."""

    model_config = ConfigDict(extra="forbid")

    vetores: list[list[float]] = Field(min_length=3, max_length=5)
    versao_modelo: str = Field(min_length=3, max_length=60)
    qualidade: list[Decimal] = Field(min_length=3, max_length=5)
    termo_lgpd_versao: str = Field(min_length=2, max_length=20)

    @field_validator("vetores")
    @classmethod
    def validate_vetores(cls, value: list[list[float]]) -> list[list[float]]:
        return _validate_vector_list(value, min_count=3, max_count=5)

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
    def validate_qualidades(cls, value: list[Decimal]) -> list[Decimal]:
        for score in value:
            if score < Decimal("0") or score > Decimal("1"):
                raise ValueError("A qualidade de cada captura deve estar entre 0 e 1.")
        return value

    @model_validator(mode="after")
    def validate_matching_lengths(self) -> OnibusBiometriaUpsertRequest:
        if len(self.vetores) != len(self.qualidade):
            raise ValueError("A lista de qualidade deve ter o mesmo tamanho da lista de vetores.")
        return self


class OnibusBiometriaRecusaRequest(BaseModel):
    """Registro formal da recusa da biometria com versão do termo LGPD."""

    model_config = ConfigDict(extra="forbid")

    termo_lgpd_versao: str = Field(min_length=2, max_length=20)

    @field_validator("termo_lgpd_versao")
    @classmethod
    def validate_termo(cls, value: str) -> str:
        return _clean_required_text(value, "Versão do termo LGPD", min_length=2)


class OnibusBiometriaTesteRequest(BaseModel):
    """Teste imediato de reconhecimento no Portal (2 leituras consecutivas, sem gravar embarque)."""

    model_config = ConfigDict(extra="forbid")

    leituras: list[list[float]] = Field(min_length=2, max_length=2)
    versao_modelo: str = Field(min_length=3, max_length=60)

    @field_validator("leituras")
    @classmethod
    def validate_leituras(cls, value: list[list[float]]) -> list[list[float]]:
        return _validate_vector_list(value, min_count=2, max_count=2)

    @field_validator("versao_modelo")
    @classmethod
    def validate_versao(cls, value: str) -> str:
        return _clean_required_text(value, "Versão do modelo facial", min_length=3)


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
    sentido: OnibusSentido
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
    """Identificação facial do motorista (2 leituras) para liberar abertura ou encerramento."""

    model_config = ConfigDict(extra="forbid")

    leituras: list[list[float]] = Field(min_length=2, max_length=2)
    versao_modelo: str = Field(min_length=3, max_length=60)

    @field_validator("leituras")
    @classmethod
    def validate_leituras(cls, value: list[list[float]]) -> list[list[float]]:
        return _validate_vector_list(value, min_count=2, max_count=2)

    @field_validator("versao_modelo")
    @classmethod
    def validate_versao(cls, value: str) -> str:
        return _clean_required_text(value, "Versão do modelo facial", min_length=3)


class OnibusTerminalDriverPinRequest(BaseModel):
    """Identificação alternativa do motorista por matrícula + PIN numérico (6 a 8 dígitos)."""

    model_config = ConfigDict(extra="forbid")

    matricula: str = Field(min_length=1, max_length=30)
    pin: str = Field(min_length=6, max_length=8)

    @field_validator("matricula")
    @classmethod
    def validate_matricula(cls, value: str) -> str:
        return _normalize_matricula(value)

    @field_validator("pin")
    @classmethod
    def validate_pin(cls, value: str) -> str:
        cleaned = value.strip()
        if not _PIN_RE.match(cleaned):
            raise ValueError("O PIN deve conter de 6 a 8 dígitos numéricos.")
        return cleaned


class OnibusTerminalDriverConfirmResponse(BaseModel):
    """Resposta da identificação do motorista com token HMAC curto de 60 segundos."""

    reconhecido: bool
    id_pessoa: int | None = None
    nome_completo: str | None = None
    metodo: Literal["FACIAL", "PIN"] | None = None
    token_motorista: str | None = None
    expira_em_segundos: int | None = None
    motivo: str | None = None


class OnibusTerminalOpenTripRequest(BaseModel):
    """Abertura de viagem no terminal (GPS obrigatório — Regra 5.10)."""

    model_config = ConfigDict(extra="forbid")

    token_motorista: str = Field(min_length=10, max_length=400)
    id_rota: int = Field(ge=1)
    sentido: OnibusSentido
    lat: Decimal = Field(ge=Decimal("-90"), le=Decimal("90"))
    lng: Decimal = Field(ge=Decimal("-180"), le=Decimal("180"))
    precisao_m: Decimal | None = Field(default=None, ge=Decimal("0"), le=Decimal("50000"))
    chave_idempotencia: UUID


class OnibusTerminalBoardRequest(BaseModel):
    """Registro facial de embarque em chamada única (2 leituras + foto de evidência JPEG)."""

    model_config = ConfigDict(extra="forbid")

    leituras: list[list[float]] = Field(min_length=2, max_length=2)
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
    def validate_leituras(cls, value: list[list[float]]) -> list[list[float]]:
        return _validate_vector_list(value, min_count=2, max_count=2)

    @field_validator("versao_modelo")
    @classmethod
    def validate_versao(cls, value: str) -> str:
        return _clean_required_text(value, "Versão do modelo facial", min_length=3)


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


class OnibusTerminalSyncItem(BaseModel):
    """Item enfileirado offline no IndexedDB do celular do ônibus."""

    model_config = ConfigDict(extra="forbid")

    tipo: Literal["ABRIR_VIAGEM", "EMBARQUE", "ENCERRAR_VIAGEM"]
    chave_idempotencia: UUID
    capturado_em: datetime
    leituras: list[list[float]] | None = Field(default=None, min_length=2, max_length=2)
    versao_modelo: str | None = Field(default=None, max_length=60)
    matricula_motorista: str | None = Field(default=None, max_length=30)
    pin_motorista: str | None = Field(default=None, max_length=8)
    id_rota: int | None = Field(default=None, ge=1)
    sentido: OnibusSentido | None = None
    lat: Decimal | None = Field(default=None, ge=Decimal("-90"), le=Decimal("90"))
    lng: Decimal | None = Field(default=None, ge=Decimal("-180"), le=Decimal("180"))
    precisao_m: Decimal | None = Field(default=None, ge=Decimal("0"), le=Decimal("50000"))
    duracao_ms: int | None = Field(default=None, ge=0, le=120_000)
    evidencia_jpeg: str | None = Field(default=None, max_length=350_000)

    @field_validator("leituras")
    @classmethod
    def validate_leituras(cls, value: list[list[float]] | None) -> list[list[float]] | None:
        if value is None:
            return None
        return _validate_vector_list(value, min_count=2, max_count=2)

    @field_validator("matricula_motorista")
    @classmethod
    def validate_mat(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return _normalize_matricula(value)


class OnibusTerminalSyncRequest(BaseModel):
    """Lote ordenado de registros offline enviados ao restabelecer a conexão."""

    model_config = ConfigDict(extra="forbid")

    itens: list[OnibusTerminalSyncItem] = Field(min_length=1, max_length=200)


class OnibusTerminalSyncItemResult(BaseModel):
    """Resultado individual de cada item do lote offline."""

    chave_idempotencia: UUID
    tipo: Literal["ABRIR_VIAGEM", "EMBARQUE", "ENCERRAR_VIAGEM"]
    status: Literal["PROCESSADO", "JA_PROCESSADO", "RECUSADO"]
    codigo_erro: str | None = None
    mensagem: str | None = None


class OnibusTerminalSyncResponse(BaseModel):
    """Resumo da sincronização em lote do terminal."""

    processados: int
    ja_processados: int
    recusados: int
    itens: list[OnibusTerminalSyncItemResult]
