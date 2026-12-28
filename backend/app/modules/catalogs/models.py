"""Modelos ORM dos cadastros usados pelos formulários de Logística."""

from __future__ import annotations

from datetime import date, datetime

from sqlalchemy import (
    CHAR,
    BigInteger,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.core.orm import Base


class Setor(Base):
    """Setor organizacional para segmentação de escopos e recursos (SUPORTE, TRANSPORTE, RH)."""

    __tablename__ = "op_logistica_setor"

    id_setor: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    codigo: Mapped[str] = mapped_column(String(40), nullable=False, unique=True)
    nome: Mapped[str] = mapped_column(String(100), nullable=False)
    ativo: Mapped[bool] = mapped_column(Boolean, nullable=False)
    criado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    atualizado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class Localidade(Base):
    """Loja, CD ou unidade operacional com unicidade por nome, cidade e UF."""

    __tablename__ = "op_logistica_localidade"
    __table_args__ = (
        Index(
            "uq_op_logistica_localidade_nome_cidade_uf",
            "nome_localidade",
            "cidade",
            "uf",
            unique=True,
        ),
    )

    id_localidade: Mapped[int] = mapped_column(
        BigInteger, primary_key=True, autoincrement=True
    )
    codigo_localidade: Mapped[str] = mapped_column(
        String(60), nullable=False, unique=True
    )
    nome_localidade: Mapped[str] = mapped_column(String(160), nullable=False)
    tipo_localidade: Mapped[str] = mapped_column(String(30), nullable=False)
    cidade: Mapped[str | None] = mapped_column(String(120), nullable=True)
    uf: Mapped[str | None] = mapped_column(String(2), nullable=True)
    ativo: Mapped[bool] = mapped_column(Boolean, nullable=False)
    sincronizado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class Pessoa(Base):
    """Cadastro versionado de motoristas e ajudantes (modalidade terceirizada e dados fiscais)."""

    __tablename__ = "op_logistica_pessoa"
    __table_args__ = (
        Index(
            "uq_op_logistica_pessoa_versao_inicio",
            "codigo_pessoa",
            "vigente_desde",
            unique=True,
        ),
        Index(
            "ix_op_logistica_pessoa_versao_fim",
            "codigo_pessoa",
            "vigente_ate",
        ),
        Index(
            "uq_op_logistica_pessoa_origem_inicio",
            "sistema_origem",
            "codigo_pessoa_origem",
            "vigente_desde",
            unique=True,
        ),
        Index(
            "ix_op_logistica_pessoa_ativa_nome",
            "ativo",
            "nome_exibicao",
        ),
        Index(
            "ix_op_logistica_pessoa_autor_data",
            "criado_por",
            "criado_em",
        ),
        CheckConstraint(
            "tipo_funcao in ('MOTORISTA', 'AJUDANTE')",
            name="ck_op_logistica_pessoa_funcao",
        ),
        CheckConstraint(
            "tipo_transporte_entrega is null or "
            "tipo_transporte_entrega in ('PROPRIA', 'TERCEIRIZADA')",
            name="ck_op_logistica_pessoa_tipo_transporte",
        ),
        CheckConstraint(
            "(modalidade_terceirizada is null and "
            "codigo_transportadora_independente is null) or "
            "(tipo_funcao = 'MOTORISTA' and "
            "tipo_transporte_entrega = 'TERCEIRIZADA' and "
            "((modalidade_terceirizada = 'AGREGADO' and "
            "codigo_transportadora_independente is null) or "
            "(modalidade_terceirizada = 'TRANSPORTADORA_INDEPENDENTE' and "
            "codigo_transportadora_independente in ('PAULO_CRUZ', 'JUST_IN_TIME'))))",
            name="ck_op_logistica_pessoa_modalidade_terceirizada",
        ),
        CheckConstraint(
            "vigente_ate is null or vigente_ate > vigente_desde",
            name="ck_op_logistica_pessoa_periodo",
        ),
        CheckConstraint(
            "(sistema_origem is null and codigo_pessoa_origem is null) or "
            "(sistema_origem is not null and codigo_pessoa_origem is not null)",
            name="ck_op_logistica_pessoa_origem_par",
        ),
    )

    id_pessoa: Mapped[int] = mapped_column(
        BigInteger().with_variant(Integer, "sqlite"), primary_key=True, autoincrement=True
    )
    codigo_pessoa: Mapped[str] = mapped_column(CHAR(36), nullable=False)
    sistema_origem: Mapped[str | None] = mapped_column(String(40), nullable=True)
    codigo_pessoa_origem: Mapped[str | None] = mapped_column(
        String(120), nullable=True
    )
    nome_exibicao: Mapped[str] = mapped_column(String(160), nullable=False)
    tipo_funcao: Mapped[str] = mapped_column(String(24), nullable=False)
    tipo_transporte_entrega: Mapped[str | None] = mapped_column(String(20), nullable=True)
    modalidade_terceirizada: Mapped[str | None] = mapped_column(String(32), nullable=True)
    codigo_transportadora_independente: Mapped[str | None] = mapped_column(
        String(24), nullable=True
    )
    documento_fiscal: Mapped[str | None] = mapped_column(String(32), nullable=True)
    chave_pix: Mapped[str | None] = mapped_column(String(160), nullable=True)
    exige_nota_fiscal: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default="0",
    )
    ativo: Mapped[bool] = mapped_column(Boolean, nullable=False)
    vigente_desde: Mapped[date] = mapped_column(Date, nullable=False)
    vigente_ate: Mapped[date | None] = mapped_column(Date, nullable=True)
    criado_por: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("op_logistica_usuario.id_usuario", name="fk_op_logistica_pessoa_autor"),
        nullable=False,
    )
    criado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    atualizado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)


class MotivoNaoEntrega(Base):
    """Catálogo versionado de motivos de não entrega/coleta agrupados por responsabilidade."""

    __tablename__ = "op_logistica_motivo_nao_entrega"
    __table_args__ = (
        Index(
            "uq_op_logistica_motivo_versao_inicio",
            "codigo_motivo",
            "vigente_desde",
            unique=True,
        ),
        Index(
            "ix_op_logistica_motivo_versao_fim",
            "codigo_motivo",
            "vigente_ate",
        ),
        Index(
            "ix_op_logistica_motivo_autor_data",
            "criado_por",
            "criado_em",
        ),
        CheckConstraint(
            "vigente_ate is null or vigente_ate > vigente_desde",
            name="ck_op_logistica_motivo_periodo",
        ),
        CheckConstraint(
            "grupo_motivo is null or grupo_motivo in "
            "('TRANSPORTE_PROPRIO', 'TRANSPORTE_TERCEIRIZADO', 'LOJA', 'LOGISTICA')",
            name="ck_op_logistica_motivo_grupo",
        ),
    )

    id_motivo_nao_entrega: Mapped[int] = mapped_column(
        BigInteger, primary_key=True, autoincrement=True
    )
    codigo_motivo: Mapped[str] = mapped_column(String(40), nullable=False)
    descricao_motivo: Mapped[str] = mapped_column(String(160), nullable=False)
    grupo_motivo: Mapped[str | None] = mapped_column(String(40), nullable=True)
    ativo: Mapped[bool] = mapped_column(Boolean, nullable=False)
    vigente_desde: Mapped[date] = mapped_column(Date, nullable=False)
    vigente_ate: Mapped[date | None] = mapped_column(Date, nullable=True)
    criado_por: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey(
            "op_logistica_usuario.id_usuario",
            name="fk_op_logistica_motivo_nao_entrega_autor",
        ),
        nullable=False,
    )
    criado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    atualizado_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
