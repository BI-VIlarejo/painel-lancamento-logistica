"""Modelos ORM do módulo Controle do Ônibus (schema operacional ``op_logistica_onibus_*``).

Define as 13 entidades relacionais do módulo e suas restrições físicas de integridade
(chaves estrangeiras, cascatas LGPD, unicidade de viagem aberta via colunas geradas e
``CheckConstraint``s de domínio), mantendo compatibilidade entre MySQL (produção/staging)
e SQLite (suíte de testes unitários).
"""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal

from sqlalchemy import (
    CHAR,
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    Computed,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    Numeric,
    SmallInteger,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.mysql import LONGTEXT, MEDIUMBLOB, VARBINARY
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.types import TypeEngine

from app.core.orm import Base


def _pk_bigint() -> TypeEngine[int]:
    """Retorna ``BigInteger`` no MySQL e ``Integer`` no SQLite para suportar autoincrement."""
    return BigInteger().with_variant(Integer, "sqlite")


class OnibusVeiculo(Base):
    """Ônibus da operação (ex.: Ônibus 01)."""

    __tablename__ = "op_logistica_onibus_veiculo"
    __table_args__ = (
        CheckConstraint(
            "capacidade IS NULL OR capacidade > 0",
            name="ck_op_log_onibus_veic_cap",
        ),
        Index("ix_op_log_onibus_veic_ativo", "ativo", "nome"),
        Index("ix_op_log_onibus_veic_cobli_dev", "cobli_device_id"),
    )

    id_veiculo: Mapped[int] = mapped_column(_pk_bigint(), primary_key=True, autoincrement=True)
    codigo_veiculo: Mapped[str] = mapped_column(CHAR(36), nullable=False, unique=True)
    nome: Mapped[str] = mapped_column(String(80), nullable=False, unique=True)
    placa: Mapped[str | None] = mapped_column(String(10), nullable=True, unique=True)
    cobli_vehicle_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    cobli_device_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    capacidade: Mapped[int | None] = mapped_column(SmallInteger, nullable=True)
    ativo: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default=text("1")
    )
    criado_por: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_log_onibus_veic_criador"),
        nullable=False,
    )
    criado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    atualizado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class OnibusTerminal(Base):
    """Aparelho celular fixo pareado via token dedicado (Abordagem B: X-Terminal-Token)."""

    __tablename__ = "op_logistica_onibus_terminal"
    __table_args__ = (
        Index("ix_op_log_onibus_term_veiculo", "id_veiculo", "ativo"),
        Index("ix_op_log_onibus_term_ativo", "ativo", "apelido"),
    )

    id_terminal: Mapped[int] = mapped_column(_pk_bigint(), primary_key=True, autoincrement=True)
    codigo_terminal: Mapped[str] = mapped_column(CHAR(36), nullable=False, unique=True)
    id_veiculo: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_veiculo.id_veiculo", name="fk_op_log_onibus_term_veic"),
        nullable=True,
    )
    apelido: Mapped[str] = mapped_column(String(80), nullable=False, unique=True)
    hash_codigo_pareamento: Mapped[str | None] = mapped_column(CHAR(64), nullable=True, unique=True)
    pareamento_expira_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    pareado_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    hash_token_terminal: Mapped[str | None] = mapped_column(CHAR(64), nullable=True, unique=True)
    token_revogado_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    ultimo_contato_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    versao_modelo_facial: Mapped[str | None] = mapped_column(String(60), nullable=True)
    ativo: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default=text("1")
    )
    criado_por: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_log_onibus_term_criador"),
        nullable=False,
    )
    criado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    atualizado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class OnibusRota(Base):
    """Rota planejada por horário, com distância em KM usada como base das viagens."""

    __tablename__ = "op_logistica_onibus_rota"
    __table_args__ = (
        CheckConstraint(
            "sentido_padrao IN ('ENTRADA', 'SAIDA')",
            name="ck_op_log_onibus_rota_sentido",
        ),
        CheckConstraint(
            "distancia_km > 0",
            name="ck_op_log_onibus_rota_dist",
        ),
        Index("ix_op_log_onibus_rota_ativo", "ativo", "horario_previsto", "nome"),
    )

    id_rota: Mapped[int] = mapped_column(_pk_bigint(), primary_key=True, autoincrement=True)
    codigo_rota: Mapped[str] = mapped_column(CHAR(36), nullable=False, unique=True)
    nome: Mapped[str] = mapped_column(String(120), nullable=False, unique=True)
    sentido_padrao: Mapped[str] = mapped_column(String(10), nullable=False)
    pontos: Mapped[str | None] = mapped_column(String(500), nullable=True)
    horario_previsto: Mapped[str | None] = mapped_column(CHAR(5), nullable=True)
    distancia_km: Mapped[Decimal] = mapped_column(Numeric(6, 1), nullable=False)
    ativo: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default=text("1")
    )
    criado_por: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_log_onibus_rota_criador"),
        nullable=False,
    )
    criado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    atualizado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class OnibusPessoa(Base):
    """Colaboradores passageiros e motoristas do ônibus (soft delete + limpeza LGPD)."""

    __tablename__ = "op_logistica_onibus_pessoa"
    __table_args__ = (
        CheckConstraint(
            "eh_passageiro = 1 OR eh_motorista = 1",
            name="ck_op_log_onibus_pessoa_papel",
        ),
        CheckConstraint(
            "biometria_situacao IN ('PENDENTE', 'CADASTRADA', 'RECUSADA')",
            name="ck_op_log_onibus_pessoa_bio",
        ),
        CheckConstraint(
            "biometria_situacao = 'PENDENTE' OR termo_lgpd_versao IS NOT NULL",
            name="ck_op_log_onibus_pessoa_lgpd",
        ),
        Index("ix_op_log_onibus_pessoa_ativo_nome", "ativo", "nome_completo"),
        Index("ix_op_log_onibus_pessoa_motorista", "ativo", "eh_motorista"),
        Index("ix_op_log_onibus_pessoa_rota", "id_rota_habitual"),
    )

    id_pessoa: Mapped[int] = mapped_column(_pk_bigint(), primary_key=True, autoincrement=True)
    codigo_pessoa: Mapped[str] = mapped_column(CHAR(36), nullable=False, unique=True)
    nome_completo: Mapped[str] = mapped_column(String(160), nullable=False)
    matricula: Mapped[str] = mapped_column(String(30), nullable=False, unique=True)
    setor_trabalho: Mapped[str | None] = mapped_column(String(100), nullable=True)
    eh_passageiro: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default=text("1")
    )
    eh_motorista: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("0")
    )
    hash_pin_motorista: Mapped[str | None] = mapped_column(String(255), nullable=True)
    id_rota_habitual: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_rota.id_rota", name="fk_op_log_onibus_pessoa_rota"),
        nullable=True,
    )
    biometria_situacao: Mapped[str] = mapped_column(
        String(12), nullable=False, default="PENDENTE", server_default="PENDENTE"
    )
    termo_lgpd_versao: Mapped[str | None] = mapped_column(String(20), nullable=True)
    termo_lgpd_registrado_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    ativo: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default=text("1")
    )
    criado_por: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_log_onibus_pessoa_criador"),
        nullable=False,
    )
    criado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    atualizado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class OnibusTemplateFacial(Base):
    """Vetores biométricos criptografados em AES-256-GCM (541 B em 128D; 2077 B em 512D)."""

    __tablename__ = "op_logistica_onibus_template_facial"
    __table_args__ = (
        CheckConstraint(
            "qualidade >= 0 AND qualidade <= 1",
            name="ck_op_log_onibus_tpl_qual",
        ),
        Index("ix_op_log_onibus_tpl_pessoa", "id_pessoa"),
    )

    id_template: Mapped[int] = mapped_column(_pk_bigint(), primary_key=True, autoincrement=True)
    id_pessoa: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey(
            "op_logistica_onibus_pessoa.id_pessoa",
            name="fk_op_log_onibus_tpl_pessoa",
            ondelete="CASCADE",
        ),
        nullable=False,
    )
    vetor: Mapped[bytes] = mapped_column(
        LargeBinary(2560).with_variant(VARBINARY(2560), "mysql"),
        nullable=False,
    )
    versao_modelo: Mapped[str] = mapped_column(String(60), nullable=False)
    qualidade: Mapped[Decimal] = mapped_column(Numeric(4, 3), nullable=False)
    criado_por: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_log_onibus_tpl_criador"),
        nullable=False,
    )
    criado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class OnibusEvidencia(Base):
    """Foto de evidência criptografada com expiração automática de 15 dias."""

    __tablename__ = "op_logistica_onibus_evidencia"
    __table_args__ = (
        CheckConstraint("expira_em > capturada_em", name="ck_op_log_onibus_evid_expira"),
        CheckConstraint("tamanho_bytes > 0", name="ck_op_log_onibus_evid_tam"),
        Index("ix_op_log_onibus_evid_expira", "expira_em"),
    )

    id_evidencia: Mapped[int] = mapped_column(_pk_bigint(), primary_key=True, autoincrement=True)
    capturada_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    expira_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    id_terminal: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_terminal.id_terminal", name="fk_op_log_onibus_evid_term"),
        nullable=False,
    )
    imagem: Mapped[bytes] = mapped_column(
        LargeBinary().with_variant(MEDIUMBLOB, "mysql"),
        nullable=False,
    )
    tamanho_bytes: Mapped[int] = mapped_column(Integer, nullable=False)


class OnibusViagem(Base):
    """Viagem do ônibus com unicidade aberta por veículo e motorista (Decisão 1A)."""

    __tablename__ = "op_logistica_onibus_viagem"
    __table_args__ = (
        CheckConstraint(
            "sentido IS NULL OR sentido IN ('ENTRADA', 'SAIDA')",
            name="ck_op_log_onibus_viag_sentido",
        ),
        CheckConstraint(
            "distancia_km IS NULL OR distancia_km > 0",
            name="ck_op_log_onibus_viag_dist",
        ),
        CheckConstraint(
            "abertura_por IN ('FACIAL', 'PIN', 'GESTAO')",
            name="ck_op_log_onibus_viag_abertura",
        ),
        CheckConstraint(
            "encerrada_em IS NULL OR encerrada_em >= iniciada_em",
            name="ck_op_log_onibus_viag_periodo",
        ),
        CheckConstraint(
            "encerrada_por IS NULL OR encerrada_por IN ('MOTORISTA', 'GESTAO', 'SISTEMA')",
            name="ck_op_log_onibus_viag_enc_por",
        ),
        CheckConstraint(
            "encerramento_por IS NULL OR encerramento_por IN ('FACIAL', 'PIN')",
            name="ck_op_log_onibus_viag_enc_metodo",
        ),
        Index("uq_op_log_onibus_viag_veic_aberta", "veiculo_viagem_aberta", unique=True),
        Index("uq_op_log_onibus_viag_mot_aberta", "motorista_viagem_aberta", unique=True),
        Index("ix_op_log_onibus_viag_iniciada", "iniciada_em"),
        Index("ix_op_log_onibus_viag_veic_data", "id_veiculo", "iniciada_em"),
        Index("ix_op_log_onibus_viag_abertas", "encerrada_em", "iniciada_em"),
    )

    id_viagem: Mapped[int] = mapped_column(_pk_bigint(), primary_key=True, autoincrement=True)
    codigo_viagem: Mapped[str] = mapped_column(CHAR(36), nullable=False, unique=True)
    chave_idempotencia: Mapped[str] = mapped_column(CHAR(36), nullable=False, unique=True)
    id_veiculo: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_veiculo.id_veiculo", name="fk_op_log_onibus_viag_veic"),
        nullable=False,
    )
    id_terminal: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_terminal.id_terminal", name="fk_op_log_onibus_viag_term"),
        nullable=True,
    )
    id_rota: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_rota.id_rota", name="fk_op_log_onibus_viag_rota"),
        nullable=True,
    )
    sentido: Mapped[str | None] = mapped_column(String(10), nullable=True)
    distancia_km: Mapped[Decimal | None] = mapped_column(Numeric(6, 1), nullable=True)
    id_pessoa_motorista: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_pessoa.id_pessoa", name="fk_op_log_onibus_viag_mot"),
        nullable=False,
    )
    abertura_por: Mapped[str] = mapped_column(String(10), nullable=False)
    iniciada_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    inicio_lat: Mapped[Decimal | None] = mapped_column(Numeric(9, 6), nullable=True)
    inicio_lng: Mapped[Decimal | None] = mapped_column(Numeric(9, 6), nullable=True)
    inicio_precisao_m: Mapped[Decimal | None] = mapped_column(Numeric(7, 2), nullable=True)
    aberta_offline: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("0")
    )
    encerrada_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    encerrada_por: Mapped[str | None] = mapped_column(String(10), nullable=True)
    encerramento_por: Mapped[str | None] = mapped_column(String(10), nullable=True)
    id_usuario_encerramento: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_log_onibus_viag_enc_usr"),
        nullable=True,
    )
    motivo_encerramento: Mapped[str | None] = mapped_column(String(300), nullable=True)
    fim_lat: Mapped[Decimal | None] = mapped_column(Numeric(9, 6), nullable=True)
    fim_lng: Mapped[Decimal | None] = mapped_column(Numeric(9, 6), nullable=True)
    veiculo_viagem_aberta: Mapped[int | None] = mapped_column(
        BigInteger,
        Computed(
            "CASE WHEN encerrada_em IS NULL THEN id_veiculo ELSE NULL END",
            persisted=False,
        ),
        nullable=True,
    )
    motorista_viagem_aberta: Mapped[int | None] = mapped_column(
        BigInteger,
        Computed(
            "CASE WHEN encerrada_em IS NULL THEN id_pessoa_motorista ELSE NULL END",
            persisted=False,
        ),
        nullable=True,
    )


class OnibusTentativa(Base):
    """Recusas de reconhecimento e pendências enviadas para tratativa da supervisão."""

    __tablename__ = "op_logistica_onibus_tentativa"
    __table_args__ = (
        CheckConstraint(
            "motivo IN ('NAO_RECONHECIDO', 'AMBIGUO', 'LEITURAS_DIVERGENTES', "
            "'SEM_VIAGEM_ABERTA', 'PESSOA_INATIVA', 'SEM_LOCALIZACAO')",
            name="ck_op_log_onibus_tent_motivo",
        ),
        CheckConstraint(
            "situacao IN ('PENDENTE', 'REGISTRADA', 'DESCARTADA', 'VENCIDA')",
            name="ck_op_log_onibus_tent_sit",
        ),
        Index("ix_op_log_onibus_tent_sit_data", "situacao", "ocorrida_em"),
        Index("ix_op_log_onibus_tent_ocorrida", "ocorrida_em"),
        Index("ix_op_log_onibus_tent_viagem", "id_viagem", "situacao"),
    )

    id_tentativa: Mapped[int] = mapped_column(_pk_bigint(), primary_key=True, autoincrement=True)
    ocorrida_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    id_terminal: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_terminal.id_terminal", name="fk_op_log_onibus_tent_term"),
        nullable=True,
    )
    id_veiculo: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_veiculo.id_veiculo", name="fk_op_log_onibus_tent_veic"),
        nullable=True,
    )
    id_viagem: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_viagem.id_viagem", name="fk_op_log_onibus_tent_viag"),
        nullable=True,
    )
    id_usuario: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_log_onibus_tent_usr"),
        nullable=True,
    )
    motivo: Mapped[str] = mapped_column(String(24), nullable=False)
    distancia_melhor: Mapped[Decimal | None] = mapped_column(Numeric(5, 4), nullable=True)
    distancia_segunda: Mapped[Decimal | None] = mapped_column(Numeric(5, 4), nullable=True)
    id_pessoa_candidata_1: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_pessoa.id_pessoa", name="fk_op_log_onibus_tent_cand1"),
        nullable=True,
    )
    id_pessoa_candidata_2: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_pessoa.id_pessoa", name="fk_op_log_onibus_tent_cand2"),
        nullable=True,
    )
    id_evidencia: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey(
            "op_logistica_onibus_evidencia.id_evidencia",
            name="fk_op_log_onibus_tent_evid",
            ondelete="SET NULL",
        ),
        nullable=True,
    )
    duracao_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    latitude: Mapped[Decimal | None] = mapped_column(Numeric(9, 6), nullable=True)
    longitude: Mapped[Decimal | None] = mapped_column(Numeric(9, 6), nullable=True)
    precisao_m: Mapped[Decimal | None] = mapped_column(Numeric(7, 2), nullable=True)
    situacao: Mapped[str] = mapped_column(String(12), nullable=False)
    resolvida_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    id_usuario_resolucao: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_log_onibus_tent_res_usr"),
        nullable=True,
    )
    motivo_descarte: Mapped[str | None] = mapped_column(String(300), nullable=True)


class OnibusEmbarque(Base):
    """Embarque facial ou registro manual pela supervisão, com unicidade de pessoa a bordo."""

    __tablename__ = "op_logistica_onibus_embarque"
    __table_args__ = (
        CheckConstraint(
            "origem IN ('FACIAL', 'MANUAL_SUPERVISAO')",
            name="ck_op_log_onibus_emb_origem",
        ),
        CheckConstraint(
            "(origem = 'FACIAL' AND id_terminal IS NOT NULL) OR "
            "(origem = 'MANUAL_SUPERVISAO' AND id_usuario_registro IS NOT NULL "
            "AND motivo_manual IS NOT NULL)",
            name="ck_op_log_onibus_emb_ator",
        ),
        CheckConstraint(
            "motivo_manual IS NULL OR motivo_manual IN "
            "('NAO_RECONHECIDO', 'SEM_BIOMETRIA', 'FALHA_TERMINAL', 'OUTRO')",
            name="ck_op_log_onibus_emb_mot_man",
        ),
        CheckConstraint(
            "saida_em IS NULL OR saida_em >= embarque_em",
            name="ck_op_log_onibus_emb_saida",
        ),
        CheckConstraint(
            "modo_saida IS NULL OR modo_saida IN ('FIM_VIAGEM', 'NOVO_EMBARQUE', 'GESTAO')",
            name="ck_op_log_onibus_emb_modo_s",
        ),
        UniqueConstraint("id_viagem", "id_pessoa", name="uq_op_log_onibus_emb_viag_pessoa"),
        Index("uq_op_log_onibus_emb_a_bordo", "pessoa_a_bordo", unique=True),
        Index("ix_op_log_onibus_emb_pessoa_data", "id_pessoa", "embarque_em"),
        Index("ix_op_log_onibus_emb_viag_saida", "id_viagem", "saida_em"),
        Index("ix_op_log_onibus_emb_origem_data", "origem", "embarque_em"),
        Index("ix_op_log_onibus_emb_data", "embarque_em", "origem"),
    )

    id_embarque: Mapped[int] = mapped_column(_pk_bigint(), primary_key=True, autoincrement=True)
    codigo_embarque: Mapped[str] = mapped_column(CHAR(36), nullable=False, unique=True)
    chave_idempotencia: Mapped[str] = mapped_column(CHAR(36), nullable=False, unique=True)
    id_viagem: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_viagem.id_viagem", name="fk_op_log_onibus_emb_viag"),
        nullable=False,
    )
    id_pessoa: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_pessoa.id_pessoa", name="fk_op_log_onibus_emb_pessoa"),
        nullable=False,
    )
    origem: Mapped[str] = mapped_column(String(20), nullable=False)
    embarque_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    registrado_offline: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("0")
    )
    recebido_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    id_terminal: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_terminal.id_terminal", name="fk_op_log_onibus_emb_term"),
        nullable=True,
    )
    distancia_facial: Mapped[Decimal | None] = mapped_column(Numeric(5, 4), nullable=True)
    distancia_segunda: Mapped[Decimal | None] = mapped_column(Numeric(5, 4), nullable=True)
    duracao_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    id_evidencia: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey(
            "op_logistica_onibus_evidencia.id_evidencia",
            name="fk_op_log_onibus_emb_evid",
            ondelete="SET NULL",
        ),
        nullable=True,
    )
    id_usuario_registro: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_log_onibus_emb_usr"),
        nullable=True,
    )
    id_tentativa_origem: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_tentativa.id_tentativa", name="fk_op_log_onibus_emb_tent"),
        nullable=True,
        unique=True,
    )
    motivo_manual: Mapped[str | None] = mapped_column(String(20), nullable=True)
    motivo_manual_texto: Mapped[str | None] = mapped_column(String(300), nullable=True)
    latitude: Mapped[Decimal | None] = mapped_column(Numeric(9, 6), nullable=True)
    longitude: Mapped[Decimal | None] = mapped_column(Numeric(9, 6), nullable=True)
    precisao_m: Mapped[Decimal | None] = mapped_column(Numeric(7, 2), nullable=True)
    sem_localizacao: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("0")
    )
    saida_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    modo_saida: Mapped[str | None] = mapped_column(String(20), nullable=True)
    pessoa_a_bordo: Mapped[int | None] = mapped_column(
        BigInteger,
        Computed(
            "CASE WHEN saida_em IS NULL THEN id_pessoa ELSE NULL END",
            persisted=False,
        ),
        nullable=True,
    )


class OnibusEvento(Base):
    """Trilha de auditoria do módulo Controle do Ônibus (sem dados biométricos em claro)."""

    __tablename__ = "op_logistica_onibus_evento"
    __table_args__ = (
        CheckConstraint(
            "entidade_tipo IN ('VEICULO', 'ROTA', 'TERMINAL', 'PESSOA', "
            "'VIAGEM', 'EMBARQUE', 'TENTATIVA', 'EVIDENCIA', 'EXPORTACAO')",
            name="ck_op_log_onibus_evt_entidade",
        ),
        Index("ix_op_log_onibus_evt_ocorrido", "ocorrido_em"),
        Index("ix_op_log_onibus_evt_entidade", "entidade_tipo", "entidade_id"),
        Index("ix_op_log_onibus_evt_tipo_data", "tipo_evento", "ocorrido_em"),
    )

    id_evento: Mapped[int] = mapped_column(_pk_bigint(), primary_key=True, autoincrement=True)
    entidade_tipo: Mapped[str] = mapped_column(String(24), nullable=False)
    entidade_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    tipo_evento: Mapped[str] = mapped_column(String(40), nullable=False)
    id_usuario_ator: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_log_onibus_evt_usr"),
        nullable=True,
    )
    id_terminal_ator: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_terminal.id_terminal", name="fk_op_log_onibus_evt_term"),
        nullable=True,
    )
    ocorrido_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    detalhes: Mapped[dict[str, object]] = mapped_column(JSON, nullable=False)


class OnibusConfig(Base):
    """Configuração singleton (id_config=1) do módulo Controle do Ônibus."""

    __tablename__ = "op_logistica_onibus_config"
    __table_args__ = (
        CheckConstraint("id_config = 1", name="ck_op_log_onibus_cfg_singleton"),
    )

    id_config: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    hash_pin_cadastro_motorista: Mapped[str | None] = mapped_column(String(255), nullable=True)
    atualizado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    atualizado_por: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_log_onibus_cfg_usr"),
        nullable=True,
    )


class OnibusConviteGestor(Base):
    """Link mágico revogável (token SHA-256) gerado pelo RH para um gestor cadastrar sua equipe."""

    __tablename__ = "op_logistica_onibus_convite_gestor"
    __table_args__ = (
        CheckConstraint("total_cadastros >= 0", name="ck_op_log_onibus_conv_total"),
        Index("ix_op_log_onibus_conv_ativo", "ativo", "nome_gestor"),
    )

    id_convite: Mapped[int] = mapped_column(_pk_bigint(), primary_key=True, autoincrement=True)
    codigo_convite: Mapped[str] = mapped_column(CHAR(36), nullable=False, unique=True)
    nome_gestor: Mapped[str] = mapped_column(String(120), nullable=False)
    setor_trabalho: Mapped[str | None] = mapped_column(String(100), nullable=True)
    id_rota_padrao: Mapped[int | None] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_onibus_rota.id_rota", name="fk_op_log_onibus_conv_rota"),
        nullable=True,
    )
    hash_token: Mapped[str] = mapped_column(CHAR(64), nullable=False, unique=True)
    ativo: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default=text("1")
    )
    expira_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    revogado_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    ultimo_uso_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    total_cadastros: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default=text("0")
    )
    criado_por: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_log_onibus_conv_criador"),
        nullable=False,
    )
    criado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    atualizado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class OnibusViagemTrajeto(Base):
    """Snapshot do trajeto GPS real (Cobli) por viagem para mapa no Portal e KM real."""

    __tablename__ = "op_logistica_onibus_viagem_trajeto"
    __table_args__ = (
        CheckConstraint("fonte IN ('COBLI')", name="ck_op_log_onibus_traj_fonte"),
        CheckConstraint("distancia_km >= 0", name="ck_op_log_onibus_traj_dist"),
        CheckConstraint("pontos_count >= 0", name="ck_op_log_onibus_traj_pts"),
        CheckConstraint("paradas_count >= 0", name="ck_op_log_onibus_traj_stops"),
        Index("ix_op_log_onibus_traj_sync", "finalizado", "sincronizado_em"),
    )

    id_trajeto: Mapped[int] = mapped_column(_pk_bigint(), primary_key=True, autoincrement=True)
    id_viagem: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey(
            "op_logistica_onibus_viagem.id_viagem",
            name="fk_op_log_onibus_traj_viagem",
            ondelete="CASCADE",
        ),
        nullable=False,
        unique=True,
    )
    fonte: Mapped[str] = mapped_column(
        String(20), nullable=False, default="COBLI", server_default=text("'COBLI'")
    )
    cobli_vehicle_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    cobli_device_id: Mapped[str] = mapped_column(String(64), nullable=False)
    janela_inicio_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    janela_fim_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    distancia_km: Mapped[Decimal] = mapped_column(
        Numeric(7, 2), nullable=False, default=Decimal("0.00"), server_default=text("0.00")
    )
    velocidade_media_kmh: Mapped[Decimal | None] = mapped_column(Numeric(5, 1), nullable=True)
    velocidade_max_kmh: Mapped[Decimal | None] = mapped_column(Numeric(5, 1), nullable=True)
    pontos_count: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default=text("0")
    )
    paradas_count: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default=text("0")
    )
    pontos_json: Mapped[str] = mapped_column(
        Text().with_variant(LONGTEXT, "mysql"), nullable=False
    )
    paradas_json: Mapped[str] = mapped_column(
        Text().with_variant(LONGTEXT, "mysql"), nullable=False
    )
    sincronizado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    finalizado: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("0")
    )
