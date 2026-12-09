"""Cofre criptográfico (AES-256-GCM versionado) e tokens do módulo Controle do Ônibus.

Centraliza todas as primitivas criptográficas do módulo para garantir invariantes de
segurança e LGPD em um único ponto auditável:

- **AES-256-GCM versionado com AAD:** protege vetores biométricos e fotos de evidência
  com nonce aleatório de 96 bits e *Additional Authenticated Data* distinto por tipo
  de artefato, impedindo reutilização cruzada de ciphertexts;
- **Segredos opacos (SHA-256 + ``compare_digest``):** códigos de pareamento e tokens de
  terminal são armazenados apenas como digest hexadecimal em tempo constante;
- **Tokens stateless HMAC-SHA256 com separação de domínio:** separa criptograficamente
  a autorização do motorista (abrir/fechar viagem/cadastrar passageiro) da autorização
  por PIN universal (cadastrar novo motorista).
"""

from __future__ import annotations

import base64
import json
import math
import os
import struct
import time
from collections.abc import Sequence
from dataclasses import dataclass
from hashlib import sha256
from hmac import compare_digest
from hmac import new as hmac_new
from secrets import choice, token_urlsafe
from typing import Literal

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

CIPHERTEXT_VERSION_V1 = 0x01
AES_KEY_SIZE_BYTES = 32
NONCE_SIZE_BYTES = 12
GCM_TAG_SIZE_BYTES = 16
MIN_CIPHERTEXT_BYTES = 1 + NONCE_SIZE_BYTES + GCM_TAG_SIZE_BYTES

FACE_VECTOR_DIMENSIONS = 512
LEGACY_FACE_VECTOR_DIMENSIONS = 128
SUPPORTED_FACE_VECTOR_DIMENSIONS = frozenset(
    {LEGACY_FACE_VECTOR_DIMENSIONS, FACE_VECTOR_DIMENSIONS}
)
_VECTOR_STRUCTS = {dim: struct.Struct(f"<{dim}f") for dim in SUPPORTED_FACE_VECTOR_DIMENSIONS}
_VECTOR_STRUCT_BY_SIZE = {st.size: st for st in _VECTOR_STRUCTS.values()}

_AAD_FACE_TEMPLATE = b"onibus:template-facial:v1"
_AAD_EVIDENCE_JPEG = b"onibus:evidencia-jpeg:v1"
_DRIVER_TOKEN_DOMAIN = b"onibus:driver-confirm:v1:"
_UNIVERSAL_REGISTER_TOKEN_DOMAIN = b"onibus:universal-driver-reg:v1:"

# Alfabeto sem caracteres ambíguos (0/O/1/I) para facilitar digitação do pareamento no ônibus.
PAIRING_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"


class CryptoError(ValueError):
    """Erro ao criptografar, descriptografar ou validar integridade de dados sensíveis."""


class InvalidDriverTokenError(ValueError):
    """Token curto de confirmação do motorista ausente, adulterado, expirado ou inválido."""


@dataclass(frozen=True)
class DriverConfirmationPayload:
    """Identidade autenticada de um motorista para abrir ou encerrar viagem nos próximos 60s."""

    id_terminal: int
    id_pessoa_motorista: int
    metodo: Literal["FACIAL", "PIN"]
    expira_em_ts: int


def _validate_aes_key(key: bytes) -> None:
    """Garante que a chave simétrica recebida possui exatamente 32 bytes (AES-256)."""
    if not isinstance(key, (bytes, bytearray)) or len(key) != AES_KEY_SIZE_BYTES:
        raise CryptoError("Chave AES-256 deve ter exatamente 32 bytes.")


def encrypt_bytes(plaintext: bytes, key: bytes, *, aad: bytes | None = None) -> bytes:
    """Criptografa bytes no envelope ``[1B versão][12B nonce][ciphertext + 16B tag GCM]``.

    Gera um nonce CSPRNG novo a cada chamada (``os.urandom``), garantindo que o mesmo
    conteúdo produza ciphertexts distintos e autenticado contra adulteração via ``aad``.
    """
    _validate_aes_key(key)
    nonce = os.urandom(NONCE_SIZE_BYTES)
    ciphertext = AESGCM(key).encrypt(nonce, plaintext, aad)
    return bytes([CIPHERTEXT_VERSION_V1]) + nonce + ciphertext


def decrypt_bytes(blob: bytes, key: bytes, *, aad: bytes | None = None) -> bytes:
    """Valida versão, lacre GCM (tag) e descriptografa o payload versionado."""
    _validate_aes_key(key)
    if len(blob) < MIN_CIPHERTEXT_BYTES:
        raise CryptoError("Dado criptografado truncado ou inválido.")
    version = blob[0]
    if version != CIPHERTEXT_VERSION_V1:
        raise CryptoError(f"Versão de criptografia não suportada: {version}.")
    nonce = blob[1 : 1 + NONCE_SIZE_BYTES]
    ciphertext = blob[1 + NONCE_SIZE_BYTES :]
    try:
        return AESGCM(key).decrypt(nonce, ciphertext, aad)
    except InvalidTag as exc:
        raise CryptoError("Falha na verificação de integridade ou chave incorreta.") from exc


def pack_face_vector(vector: Sequence[float]) -> bytes:
    """Converte 128 ou 512 floats finitos em bytes float32 little-endian."""
    dim = len(vector)
    packer = _VECTOR_STRUCTS.get(dim)
    if packer is None:
        allowed = " ou ".join(str(d) for d in sorted(SUPPORTED_FACE_VECTOR_DIMENSIONS))
        raise CryptoError(f"O vetor facial deve ter exatamente {allowed} dimensões.")
    values = [float(v) for v in vector]
    if any(not math.isfinite(v) for v in values):
        raise CryptoError("O vetor facial contém valores não finitos (NaN ou Inf).")
    return packer.pack(*values)


def unpack_face_vector(raw: bytes) -> tuple[float, ...]:
    """Reconstrói os 128 ou 512 floats a partir dos bytes float32 little-endian."""
    packer = _VECTOR_STRUCT_BY_SIZE.get(len(raw))
    if packer is None:
        raise CryptoError("Tamanho de vetor facial inválido após descriptografia.")
    return packer.unpack(raw)


def encrypt_face_vector(vector: Sequence[float], key: bytes) -> bytes:
    """Empacota e criptografa um vetor facial (541 bytes para 128D; 2077 bytes para 512D)."""
    return encrypt_bytes(pack_face_vector(vector), key, aad=_AAD_FACE_TEMPLATE)


def decrypt_face_vector(blob: bytes, key: bytes) -> tuple[float, ...]:
    """Descriptografa e desempacota um vetor facial armazenado no banco."""
    return unpack_face_vector(decrypt_bytes(blob, key, aad=_AAD_FACE_TEMPLATE))


def encrypt_evidence_jpeg(jpeg_bytes: bytes, key: bytes) -> bytes:
    """Criptografa uma foto JPEG de evidência com isolamento de contexto (AAD próprio)."""
    if not jpeg_bytes:
        raise CryptoError("Imagem de evidência vazia.")
    return encrypt_bytes(jpeg_bytes, key, aad=_AAD_EVIDENCE_JPEG)


def decrypt_evidence_jpeg(blob: bytes, key: bytes) -> bytes:
    """Descriptografa uma foto JPEG de evidência validando integridade e contexto."""
    return decrypt_bytes(blob, key, aad=_AAD_EVIDENCE_JPEG)


def generate_pairing_code(length: int = 8) -> str:
    """Gera código temporário de pareamento com 8 caracteres legíveis."""
    return "".join(choice(PAIRING_CODE_ALPHABET) for _ in range(length))


def normalize_pairing_code(code: str) -> str:
    """Normaliza entrada humana removendo espaços e hífens (ex.: ABCD-1234 -> ABCD1234)."""
    return "".join(ch for ch in code.strip().upper() if ch.isalnum())


def generate_terminal_token() -> str:
    """Gera token opaco do terminal com 256 bits de entropia (Abordagem B)."""
    return token_urlsafe(32)


def hash_secret_sha256(raw_secret: str) -> str:
    """Retorna o digest SHA-256 hexadecimal (64 chars) para armazenamento seguro."""
    return sha256(raw_secret.encode("utf-8")).hexdigest()


def verify_secret_sha256(raw_secret: str, expected_hash: str) -> bool:
    """Compara o hash SHA-256 em tempo constante contra ataques de timing."""
    if not raw_secret or not expected_hash or len(expected_hash) != 64:
        return False
    return compare_digest(hash_secret_sha256(raw_secret), expected_hash.lower())


def _b64url_encode(data: bytes) -> str:
    """Codifica bytes em Base64 URL-safe sem padding ``=`` para transporte em tokens."""
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(encoded: str) -> bytes:
    """Decodifica Base64 URL-safe restaurando automaticamente o padding ausente."""
    padded = encoded + "=" * (-len(encoded) % 4)
    return base64.urlsafe_b64decode(padded.encode("ascii"))


def create_driver_confirmation_token(
    *,
    id_terminal: int,
    id_pessoa_motorista: int,
    metodo: Literal["FACIAL", "PIN"],
    signing_key: bytes,
    ttl_seconds: int = 60,
    now_ts: int | None = None,
) -> str:
    """Emite token stateless HMAC-SHA256 vinculando motorista, terminal e expiração.

    Assina o prefixo de domínio ``_DRIVER_TOKEN_DOMAIN`` + payload codificado para
    evitar confusão de contexto com tokens de outros fluxos (como o PIN universal).
    """
    if metodo not in ("FACIAL", "PIN"):
        raise ValueError("Método de confirmação do motorista inválido.")
    issued_at = int(time.time()) if now_ts is None else now_ts
    expira_em_ts = issued_at + ttl_seconds
    payload_bytes = json.dumps(
        {
            "v": 1,
            "tid": id_terminal,
            "pid": id_pessoa_motorista,
            "m": metodo,
            "exp": expira_em_ts,
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    payload_b64 = _b64url_encode(payload_bytes)
    sig = hmac_new(
        signing_key,
        _DRIVER_TOKEN_DOMAIN + payload_b64.encode("ascii"),
        sha256,
    ).digest()
    return f"{payload_b64}.{_b64url_encode(sig)}"


def verify_driver_confirmation_token(
    token: str | None,
    *,
    expected_terminal_id: int,
    signing_key: bytes,
    now_ts: int | None = None,
) -> DriverConfirmationPayload:
    """Valida assinatura HMAC, terminal de origem e janela de expiração do token."""
    if not token or "." not in token:
        raise InvalidDriverTokenError("Token de confirmação do motorista ausente ou inválido.")
    parts = token.split(".")
    if len(parts) != 2:
        raise InvalidDriverTokenError("Formato de token de motorista inválido.")
    payload_b64, supplied_sig_b64 = parts

    expected_sig_b64 = _b64url_encode(
        hmac_new(
            signing_key,
            _DRIVER_TOKEN_DOMAIN + payload_b64.encode("ascii"),
            sha256,
        ).digest()
    )
    if not compare_digest(expected_sig_b64, supplied_sig_b64):
        raise InvalidDriverTokenError("Assinatura do token do motorista inválida.")

    try:
        data = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
        version = data["v"]
        tid = int(data["tid"])
        pid = int(data["pid"])
        metodo = data["m"]
        exp = int(data["exp"])
    except Exception as exc:
        raise InvalidDriverTokenError("Conteúdo do token do motorista inválido.") from exc

    if version != 1 or metodo not in ("FACIAL", "PIN"):
        raise InvalidDriverTokenError("Versão ou método do token do motorista inválido.")
    if tid != expected_terminal_id:
        raise InvalidDriverTokenError("Token do motorista pertence a outro terminal.")

    current_ts = int(time.time()) if now_ts is None else now_ts
    if current_ts > exp:
        raise InvalidDriverTokenError("Confirmação do motorista expirou. Identifique-se novamente.")

    return DriverConfirmationPayload(
        id_terminal=tid,
        id_pessoa_motorista=pid,
        metodo=metodo,
        expira_em_ts=exp,
    )


def create_universal_driver_register_token(
    *,
    id_terminal: int,
    signing_key: bytes,
    ttl_seconds: int = 300,
    now_ts: int | None = None,
) -> str:
    """Emite token HMAC temporário de escopo ``REGISTER_DRIVER`` vinculado ao terminal.

    Usa ``_UNIVERSAL_REGISTER_TOKEN_DOMAIN`` distinto de ``_DRIVER_TOKEN_DOMAIN`` para
    impedir que um token comum de abertura de viagem autorize cadastro de novos motoristas.
    """
    issued_at = int(time.time()) if now_ts is None else now_ts
    expira_em_ts = issued_at + ttl_seconds
    payload_bytes = json.dumps(
        {
            "v": 1,
            "tid": id_terminal,
            "scope": "REGISTER_DRIVER",
            "exp": expira_em_ts,
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    payload_b64 = _b64url_encode(payload_bytes)
    sig = hmac_new(
        signing_key,
        _UNIVERSAL_REGISTER_TOKEN_DOMAIN + payload_b64.encode("ascii"),
        sha256,
    ).digest()
    return f"{payload_b64}.{_b64url_encode(sig)}"


def verify_universal_driver_register_token(
    token: str | None,
    *,
    expected_terminal_id: int,
    signing_key: bytes,
    now_ts: int | None = None,
) -> int:
    """Valida token HMAC temporário do PIN universal de cadastro de motorista."""
    if not token or "." not in token:
        raise InvalidDriverTokenError("Autorização de cadastro de motorista ausente ou inválida.")
    parts = token.split(".")
    if len(parts) != 2:
        raise InvalidDriverTokenError("Formato de token de cadastro de motorista inválido.")
    payload_b64, supplied_sig_b64 = parts

    expected_sig_b64 = _b64url_encode(
        hmac_new(
            signing_key,
            _UNIVERSAL_REGISTER_TOKEN_DOMAIN + payload_b64.encode("ascii"),
            sha256,
        ).digest()
    )
    if not compare_digest(expected_sig_b64, supplied_sig_b64):
        raise InvalidDriverTokenError("Assinatura da autorização de cadastro inválida.")

    try:
        data = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
        version = data["v"]
        tid = int(data["tid"])
        scope = data["scope"]
        exp = int(data["exp"])
    except Exception as exc:
        raise InvalidDriverTokenError("Conteúdo da autorização de cadastro inválido.") from exc

    if version != 1 or scope != "REGISTER_DRIVER":
        raise InvalidDriverTokenError("Escopo da autorização de cadastro inválido.")
    if tid != expected_terminal_id:
        raise InvalidDriverTokenError("Autorização pertence a outro terminal.")

    current_ts = int(time.time()) if now_ts is None else now_ts
    if current_ts > exp:
        raise InvalidDriverTokenError(
            "O tempo para cadastrar o motorista expirou. Informe o PIN universal novamente."
        )
    return exp
