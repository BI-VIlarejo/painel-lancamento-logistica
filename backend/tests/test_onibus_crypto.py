"""Testes unitários da fundação de configuração, AES-GCM versionado e tokens do módulo Ônibus."""

from __future__ import annotations

import base64
import math
import secrets
import unittest

from app.core.config import Settings
from app.modules.onibus.crypto import (
    CIPHERTEXT_VERSION_V1,
    CryptoError,
    InvalidDriverTokenError,
    create_driver_confirmation_token,
    decrypt_evidence_jpeg,
    decrypt_face_vector,
    encrypt_evidence_jpeg,
    encrypt_face_vector,
    generate_pairing_code,
    generate_terminal_token,
    hash_secret_sha256,
    normalize_pairing_code,
    verify_driver_confirmation_token,
    verify_secret_sha256,
)


class OnibusCryptoAndConfigTests(unittest.TestCase):
    def setUp(self) -> None:
        self.aes_key = secrets.token_bytes(32)
        self.signing_key = secrets.token_bytes(32)
        self.sample_vector = [round((i - 64) * 0.015, 4) for i in range(128)]

    def test_face_vector_aes_gcm_versioned_roundtrip_and_size(self) -> None:
        blob1 = encrypt_face_vector(self.sample_vector, self.aes_key)
        blob2 = encrypt_face_vector(self.sample_vector, self.aes_key)

        # 1 byte versão + 12 bytes nonce + 512 bytes (128 * float32) + 16 bytes tag GCM = 541 bytes
        self.assertEqual(len(blob1), 541)
        self.assertEqual(blob1[0], CIPHERTEXT_VERSION_V1)
        # Nonce aleatório impede que o mesmo rosto gere o mesmo texto criptografado
        self.assertNotEqual(blob1, blob2)

        restored = decrypt_face_vector(blob1, self.aes_key)
        self.assertEqual(len(restored), 128)
        for expected, actual in zip(self.sample_vector, restored):
            self.assertAlmostEqual(expected, actual, places=5)

    def test_face_vector_detects_tampering_wrong_key_and_bad_version(self) -> None:
        blob = bytearray(encrypt_face_vector(self.sample_vector, self.aes_key))

        # 1 único bit alterado no ciphertext deve falhar na verificação da tag GCM
        tampered = bytes(blob[:-1]) + bytes([blob[-1] ^ 0x01])
        with self.assertRaises(CryptoError):
            decrypt_face_vector(tampered, self.aes_key)

        # Chave diferente deve falhar
        with self.assertRaises(CryptoError):
            decrypt_face_vector(bytes(blob), secrets.token_bytes(32))

        # Prefixo de versão desconhecido deve falhar explicitamente
        bad_version = bytes([0x02]) + bytes(blob[1:])
        with self.assertRaises(CryptoError):
            decrypt_face_vector(bad_version, self.aes_key)

    def test_face_vector_rejects_wrong_dimensions_or_non_finite_values(self) -> None:
        with self.assertRaises(CryptoError):
            encrypt_face_vector([0.1] * 64, self.aes_key)

        bad_nan = list(self.sample_vector)
        bad_nan[10] = math.nan
        with self.assertRaises(CryptoError):
            encrypt_face_vector(bad_nan, self.aes_key)

        bad_inf = list(self.sample_vector)
        bad_inf[20] = math.inf
        with self.assertRaises(CryptoError):
            encrypt_face_vector(bad_inf, self.aes_key)

    def test_evidence_jpeg_roundtrip_and_aad_context_isolation(self) -> None:
        fake_jpeg = b"\xff\xd8\xff\xe0" + b"evidencia-teste" * 20 + b"\xff\xd9"
        encrypted = encrypt_evidence_jpeg(fake_jpeg, self.aes_key)
        self.assertEqual(decrypt_evidence_jpeg(encrypted, self.aes_key), fake_jpeg)

        # Isolamento AAD: um vetor facial criptografado não pode ser descriptografado como evidência
        vector_blob = encrypt_face_vector(self.sample_vector, self.aes_key)
        with self.assertRaises(CryptoError):
            decrypt_evidence_jpeg(vector_blob, self.aes_key)

    def test_pairing_code_and_terminal_token_hashing(self) -> None:
        code = generate_pairing_code()
        self.assertEqual(len(code), 8)
        for ambiguous in ("0", "O", "1", "I"):
            self.assertNotIn(ambiguous, code)

        normalized = normalize_pairing_code(f" {code[:4].lower()}-{code[4:]} ")
        self.assertEqual(normalized, code)

        token = generate_terminal_token()
        digest = hash_secret_sha256(token)
        self.assertEqual(len(digest), 64)
        self.assertTrue(verify_secret_sha256(token, digest))
        self.assertFalse(verify_secret_sha256(token + "x", digest))

    def test_driver_confirmation_stateless_hmac_token(self) -> None:
        now = 1_765_000_000
        token = create_driver_confirmation_token(
            id_terminal=7,
            id_pessoa_motorista=42,
            metodo="FACIAL",
            signing_key=self.signing_key,
            ttl_seconds=60,
            now_ts=now,
        )

        # Válido dentro da janela de 60 segundos para o mesmo terminal
        payload = verify_driver_confirmation_token(
            token,
            expected_terminal_id=7,
            signing_key=self.signing_key,
            now_ts=now + 60,
        )
        self.assertEqual(payload.id_terminal, 7)
        self.assertEqual(payload.id_pessoa_motorista, 42)
        self.assertEqual(payload.metodo, "FACIAL")

        # Rejeitado após expirar (61s)
        with self.assertRaises(InvalidDriverTokenError):
            verify_driver_confirmation_token(
                token,
                expected_terminal_id=7,
                signing_key=self.signing_key,
                now_ts=now + 61,
            )

        # Rejeitado se tentarem usar o token em outro terminal
        with self.assertRaises(InvalidDriverTokenError):
            verify_driver_confirmation_token(
                token,
                expected_terminal_id=8,
                signing_key=self.signing_key,
                now_ts=now + 5,
            )

        # Rejeitado se 1 caractere da assinatura for adulterado
        payload_part, sig_part = token.split(".")
        flipped_char = "A" if sig_part[0] != "A" else "B"
        with self.assertRaises(InvalidDriverTokenError):
            verify_driver_confirmation_token(
                f"{payload_part}.{flipped_char}{sig_part[1:]}",
                expected_terminal_id=7,
                signing_key=self.signing_key,
                now_ts=now + 5,
            )

    def test_config_requires_valid_biometria_key_outside_dev(self) -> None:
        hex_key = secrets.token_hex(32)
        b64_key = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii")

        # Em staging/prod exige ONIBUS_BIOMETRIA_KEY
        with self.assertRaises(ValueError):
            Settings(
                _env_file=None,
                app_env="staging",
                session_secret="a" * 40,
                onibus_biometria_key=None,
            )

        # Aceita 64 hex ou 32 bytes base64url
        cfg_hex = Settings(
            _env_file=None,
            app_env="staging",
            session_secret="a" * 40,
            onibus_biometria_key=hex_key,
        )
        self.assertEqual(len(cfg_hex.onibus_biometria_key_bytes), 32)

        cfg_b64 = Settings(
            _env_file=None,
            app_env="production",
            session_secret="a" * 40,
            onibus_biometria_key=b64_key,
        )
        self.assertEqual(len(cfg_b64.onibus_biometria_key_bytes), 32)

        # Rejeita chave curta/inválida mesmo em test
        with self.assertRaises(ValueError):
            Settings(
                _env_file=None,
                app_env="test",
                onibus_biometria_key="chave-curta-invalida",
            )


if __name__ == "__main__":
    unittest.main()
