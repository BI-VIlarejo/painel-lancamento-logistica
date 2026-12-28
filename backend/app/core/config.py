"""Configuração da API carregada de variáveis de ambiente."""

import base64
from functools import lru_cache
from secrets import token_bytes
from typing import Literal

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_LOCAL_SESSION_SECRET = token_bytes(32)
_LOCAL_BIOMETRIA_KEY = token_bytes(32)


def _decode_aes256_key(raw_value: str) -> bytes:
    """Aceita chave AES-256 em 64 caracteres hexadecimais ou base64url de 32 bytes."""
    cleaned = raw_value.strip()
    if len(cleaned) == 64:
        try:
            decoded = bytes.fromhex(cleaned)
            if len(decoded) == 32:
                return decoded
        except ValueError:
            pass
    try:
        padded = cleaned + "=" * (-len(cleaned) % 4)
        decoded = base64.urlsafe_b64decode(padded.encode("ascii"))
        if len(decoded) == 32:
            return decoded
    except Exception:
        pass
    raise ValueError(
        "ONIBUS_BIOMETRIA_KEY deve representar exatamente 32 bytes (64 hex ou base64url)."
    )


class Settings(BaseSettings):
    """Configuração validada para o processo da API."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    app_env: str = "local"
    api_prefix: str = "/api/v1"
    cors_allowed_origins: str = "http://localhost:5173"
    session_secret: str | None = Field(default=None, repr=False)
    session_ttl_minutes: int = Field(default=720, ge=5, le=43_200)
    session_cookie_name: str = "op_logistica_session"
    session_cookie_secure: bool | None = None
    session_cookie_samesite: Literal["lax", "strict", "none"] = "lax"
    login_rate_limit_attempts: int = Field(default=5, ge=1, le=100)
    login_rate_limit_window_seconds: int = Field(default=900, ge=1, le=86_400)
    op_logistica_database_url: str | None = Field(default=None, repr=False)
    use_db_tunnel: bool = False
    use_tailscale: bool = False
    tailscale_ec2_ip: str | None = None
    ec2_host: str | None = None
    rds_endpoint: str | None = None
    ssh_key_path: str | None = Field(default=None, repr=False)
    onibus_biometria_key: str | None = Field(default=None, repr=False)
    onibus_versao_modelo_facial: str = "ghostfacenet-512d-v1"
    onibus_limiar_facial: float = Field(default=0.55, ge=0.20, le=0.90)
    onibus_margem_facial: float = Field(default=0.08, ge=0.01, le=0.35)
    onibus_fechamento_automatico_min: int = Field(default=90, ge=15, le=480)
    onibus_evidencia_retencao_dias: int = Field(default=15, ge=1, le=90)
    onibus_driver_token_ttl_seconds: int = Field(default=300, ge=15, le=600)
    onibus_pairing_ttl_minutes: int = Field(default=0, ge=0, le=525_600)
    onibus_pairing_reusable: bool = True
    cobli_api_key: str | None = Field(default=None, repr=False)
    token_api_cobli: str | None = Field(default=None, repr=False)
    cobli_api_base_url: str = "https://api.cobli.co"
    cobli_timeout_seconds: int = Field(default=12, ge=3, le=60)

    @model_validator(mode="after")
    def validate_auth_settings(self) -> Settings:
        """Exige segredos e cookies seguros nos ambientes de produção."""
        environment = self.app_env.strip().lower()
        is_development = environment in {"local", "dev", "development", "test"}

        if (
            self.session_secret is not None
            and len(self.session_secret.encode("utf-8")) < 32
        ):
            raise ValueError("SESSION_SECRET precisa ter pelo menos 32 bytes.")

        if not is_development and self.session_secret is None:
            raise ValueError("SESSION_SECRET é obrigatório em staging e produção.")

        if self.onibus_biometria_key is not None:
            _decode_aes256_key(self.onibus_biometria_key)
        elif not is_development:
            raise ValueError(
                "ONIBUS_BIOMETRIA_KEY é obrigatório em staging e produção."
            )

        if not is_development and self.session_cookie_secure is False:
            raise ValueError("SESSION_COOKIE_SECURE não pode ser false fora do ambiente local.")

        if self.session_cookie_samesite == "none" and not self.session_cookie_is_secure:
            raise ValueError("SameSite=None exige SESSION_COOKIE_SECURE=true.")

        if not is_development and not self.cobli_api_base_url.strip().lower().startswith(
            "https://"
        ):
            raise ValueError("COBLI_API_BASE_URL deve usar https:// fora do ambiente local.")

        if self.use_db_tunnel:
            if not self.op_logistica_database_url:
                raise ValueError(
                    "OP_LOGISTICA_DATABASE_URL é obrigatório com USE_DB_TUNNEL=true."
                )
            if self.use_tailscale and not self.tailscale_ec2_ip:
                raise ValueError(
                    "TAILSCALE_EC2_IP é obrigatório com USE_TAILSCALE=true."
                )
            if not self.use_tailscale and not self.ec2_host:
                raise ValueError("EC2_HOST é obrigatório para o túnel SSH.")
            if not self.ssh_key_path:
                raise ValueError("SSH_KEY_PATH é obrigatório para o túnel SSH.")

        return self

    @property
    def cors_origins(self) -> list[str]:
        """Origens CORS configuradas, separadas por vírgula."""
        return [
            origin.strip().rstrip("/")
            for origin in self.cors_allowed_origins.split(",")
            if origin.strip()
        ]

    @property
    def session_cookie_is_secure(self) -> bool:
        """Usa cookies Secure por padrão fora dos ambientes locais."""
        if self.session_cookie_secure is not None:
            return self.session_cookie_secure
        return self.app_env.strip().lower() not in {
            "local",
            "dev",
            "development",
            "test",
        }

    @property
    def session_cookie_path(self) -> str:
        """Limita o cookie às rotas versionadas da API."""
        return self.api_prefix.rstrip("/") or "/"

    @property
    def session_signing_key(self) -> bytes:
        """Retorna a chave configurada ou uma chave efêmera apenas para desenvolvimento."""
        if self.session_secret is not None:
            return self.session_secret.encode("utf-8")
        return _LOCAL_SESSION_SECRET

    @property
    def onibus_biometria_key_bytes(self) -> bytes:
        """Retorna a chave AES-256 (32 bytes) de biometria ou chave efêmera em dev/test."""
        if self.onibus_biometria_key is not None:
            return _decode_aes256_key(self.onibus_biometria_key)
        return _LOCAL_BIOMETRIA_KEY

    @property
    def effective_cobli_api_key(self) -> str | None:
        """Retorna a chave da API Cobli configurada via COBLI_API_KEY ou TOKEN_API_COBLI."""
        for raw in (self.cobli_api_key, self.token_api_cobli):
            if raw and raw.strip():
                return raw.strip()
        return None


@lru_cache
def get_settings() -> Settings:
    """Retorna uma instância única da configuração do processo."""
    return Settings()
