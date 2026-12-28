"""Integração com a API da Cobli para trajeto real (mapa) e telemetria ao vivo dos ônibus."""

from __future__ import annotations

import json
import logging
import math
import re
import threading
import time
from collections import OrderedDict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal
from typing import Any
from urllib.parse import quote
from uuid import UUID

import httpx
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.database import get_session_factory
from app.core.exceptions import APIError, ConflictError, NotFoundError, ServiceUnavailableError
from app.modules.access_control.service import AuthorizationContext

from . import repository, service
from .models import OnibusVeiculo, OnibusViagem, OnibusViagemTrajeto
from .schemas import (
    OnibusTrajetoParada,
    OnibusTrajetoPonto,
    OnibusTrajetoPosicaoAtual,
    OnibusTrajetoStatus,
    OnibusVeiculoResponse,
    OnibusViagemTrajetoResponse,
)

logger = logging.getLogger("onibus.cobli")

_EARTH_RADIUS_KM = 6371.0088
_VEHICLES_CACHE_TTL_SECONDS = 600.0
_PLATE_MISS_COOLDOWN_SECONDS = 120.0
_LIVE_TRIP_CACHE_TTL_SECONDS = 25.0
_LIVE_TRIP_CACHE_MAX_SIZE = 200
_MANUAL_SYNC_COOLDOWN_SECONDS = 20.0
_FINALIZE_GRACE_SECONDS = 180.0
_MIN_MOVE_METERS_FOR_STORE = 4.0
_MAX_PLAUSIBLE_SPEED_KMH = 160.0
_MAX_ZERO_DT_JUMP_METERS = 150.0
_MAX_POINTS_STORED = 2000
_MAX_KM_VIAGEM_COLUMN = Decimal("99999.9")
_MAX_KM_TRAJETO_COLUMN = Decimal("99999.99")
_RETRYABLE_STATUS_CODES = frozenset({429, 502, 503, 504})

_PLATE_CLEAN_RE = re.compile(r"[^A-Z0-9]+")
_DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")


@dataclass(frozen=True)
class _CobliVehicleMatch:
    vehicle_id: str
    device_id: str
    plate: str
    is_active: bool


@dataclass(frozen=True)
class _ParsedCobliTrip:
    points: list[OnibusTrajetoPonto]
    stops: list[OnibusTrajetoParada]
    distancia_km: Decimal
    velocidade_media_kmh: Decimal | None
    velocidade_max_kmh: Decimal | None


class CobliIntegrationError(RuntimeError):
    """Falha de comunicação ou resposta inesperada da API da Cobli (mensagem segura)."""


_cache_lock = threading.Lock()
_vehicles_fetch_lock = threading.Lock()
_trip_locks_guard = threading.Lock()
_trip_locks: dict[int, threading.Lock] = {}
_http_client_lock = threading.Lock()
_http_client: httpx.Client | None = None

_vehicles_cache: tuple[float, dict[str, _CobliVehicleMatch]] | None = None
_plate_miss_cache: dict[str, float] = {}
_live_trip_cache: OrderedDict[int, tuple[float, OnibusViagemTrajetoResponse]] = OrderedDict()
_manual_trip_sync_at: dict[int, float] = {}
_manual_vehicle_sync_at: dict[int, float] = {}


def reset_caches() -> None:
    """Limpa caches e cooldowns em memória (usado nos testes unitários)."""
    global _vehicles_cache
    with _cache_lock:
        _vehicles_cache = None
        _plate_miss_cache.clear()
        _live_trip_cache.clear()
        _manual_trip_sync_at.clear()
        _manual_vehicle_sync_at.clear()
    with _trip_locks_guard:
        _trip_locks.clear()
    repository.reset_schema_caches()


def _get_trip_lock(id_viagem: int) -> threading.Lock:
    with _trip_locks_guard:
        lock = _trip_locks.get(id_viagem)
        if lock is None:
            if len(_trip_locks) > 512:
                unlocked = [k for k, v in _trip_locks.items() if not v.locked()]
                for k in unlocked[:256]:
                    _trip_locks.pop(k, None)
            lock = threading.Lock()
            _trip_locks[id_viagem] = lock
        return lock


def _get_http_client() -> httpx.Client:
    global _http_client
    with _http_client_lock:
        if _http_client is None or _http_client.is_closed:
            _http_client = httpx.Client(
                follow_redirects=False,
                trust_env=False,
                limits=httpx.Limits(max_connections=12, max_keepalive_connections=6),
            )
        return _http_client


def invalidate_trip_live_cache(id_viagem: int) -> None:
    """Remove entrada ao vivo de uma viagem do cache em memória."""
    with _cache_lock:
        _live_trip_cache.pop(id_viagem, None)


def invalidate_vehicle_live_cache(db: Session, id_veiculo: int) -> None:
    """Remove do cache ao vivo eventual viagem aberta vinculada ao ônibus."""
    open_trip = repository.get_open_viagem_by_veiculo(db, id_veiculo)
    if open_trip is not None:
        invalidate_trip_live_cache(open_trip.id_viagem)


def _put_live_cache(id_viagem: int, response: OnibusViagemTrajetoResponse) -> None:
    now_mono = time.monotonic()
    with _cache_lock:
        # Remove expirados e aplica teto LRU
        expired = [
            k
            for k, (ts, _) in _live_trip_cache.items()
            if now_mono - ts >= _LIVE_TRIP_CACHE_TTL_SECONDS
        ]
        for k in expired:
            _live_trip_cache.pop(k, None)
        _live_trip_cache[id_viagem] = (now_mono, response)
        _live_trip_cache.move_to_end(id_viagem)
        while len(_live_trip_cache) > _LIVE_TRIP_CACHE_MAX_SIZE:
            _live_trip_cache.popitem(last=False)


def _now() -> datetime:
    """Retorna timestamp UTC ingênuo padronizado no módulo."""
    return datetime.now(UTC).replace(tzinfo=None)


def normalize_plate(plate: str | None) -> str:
    """Normaliza placa removendo hífen/espaços para cruzamento confiável com a Cobli."""
    if not plate:
        return ""
    return _PLATE_CLEAN_RE.sub("", plate.strip().upper())


def _is_valid_lat_lng(lat: float, lng: float) -> bool:
    if not (math.isfinite(lat) and math.isfinite(lng)):
        return False
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lng <= 180.0):
        return False
    # Descarta coordenada nula (0.0, 0.0) típica de GPS sem fix
    if abs(lat) < 1e-6 and abs(lng) < 1e-6:
        return False
    return True


def _dt_to_epoch_ms(dt_utc: datetime) -> int:
    if dt_utc.tzinfo is None:
        dt_utc = dt_utc.replace(tzinfo=UTC)
    return int(dt_utc.timestamp() * 1000)


def _epoch_ms_to_utc_naive(raw_ms: Any) -> datetime | None:
    if raw_ms is None or isinstance(raw_ms, bool):
        return None
    try:
        ms = float(raw_ms)
        if not math.isfinite(ms) or ms <= 0:
            return None
        return datetime.fromtimestamp(ms / 1000.0, tz=UTC).replace(tzinfo=None)
    except TypeError, ValueError, OSError:
        return None


def _parse_iso_utc_naive(raw: Any) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is not None:
        return parsed.astimezone(UTC).replace(tzinfo=None)
    return parsed


def _haversine_meters(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Distância geodésica em metros entre duas coordenadas (fórmula de Haversine)."""
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lambda = math.radians(lng2 - lng1)
    a = math.sin(d_phi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * (
        math.sin(d_lambda / 2.0) ** 2
    )
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))
    return _EARTH_RADIUS_KM * 1000.0 * c


def _sanitize_points_and_distance(
    raw_points: Sequence[OnibusTrajetoPonto],
) -> tuple[list[OnibusTrajetoPonto], Decimal]:
    """Filtra outliers de salto GPS (>160 km/h) sem ancorar no ponto ruim e calcula KM real."""
    if not raw_points:
        return [], Decimal("0.00")

    clean: list[OnibusTrajetoPonto] = [raw_points[0]]
    total_meters = 0.0
    anchor = raw_points[0]

    for curr in raw_points[1:]:
        dist_m = _haversine_meters(anchor.lat, anchor.lng, curr.lat, curr.lng)
        if anchor.capturado_em is not None and curr.capturado_em is not None:
            dt_sec = (curr.capturado_em - anchor.capturado_em).total_seconds()
            if dt_sec <= 0 and dist_m > _MAX_ZERO_DT_JUMP_METERS:
                continue
            if dt_sec > 0 and (dist_m / dt_sec) * 3.6 > _MAX_PLAUSIBLE_SPEED_KMH:
                # Descarta ponto corrompido mantendo a âncora válida anterior
                continue
        clean.append(curr)
        if dist_m >= 3.0:
            total_meters += dist_m
        anchor = curr

    km = Decimal(str(total_meters / 1000.0)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    km = min(max(Decimal("0.00"), km), _MAX_KM_TRAJETO_COLUMN)
    return clean, km


def compute_haversine_km(points: Sequence[OnibusTrajetoPonto]) -> Decimal:
    """Calcula a distância real em KM filtrando micro-ruído parado e saltos GPS impossíveis."""
    _, km = _sanitize_points_and_distance(points)
    return km


def _cobli_get_json(
    endpoint: str,
    *,
    params: dict[str, Any] | None = None,
) -> Any:
    """Executa GET autenticado na API da Cobli com pool reutilizável e 1 retry curto."""
    settings = get_settings()
    api_key = settings.effective_cobli_api_key
    if not api_key:
        raise CobliIntegrationError("A integração de rastreamento Cobli não está habilitada.")

    base_url = settings.cobli_api_base_url.rstrip("/")
    url = f"{base_url}/{endpoint.lstrip('/')}"
    headers = {
        "cobli-api-key": api_key,
        "Accept": "application/json",
    }
    client = _get_http_client()

    for attempt in range(2):
        try:
            response = client.get(
                url,
                params=params,
                headers=headers,
                timeout=settings.cobli_timeout_seconds,
            )
        except httpx.HTTPError as exc:
            logger.warning(
                "Erro de rede ao consultar Cobli (%s): %s", endpoint, exc.__class__.__name__
            )
            if attempt == 0:
                time.sleep(0.4)
                continue
            raise CobliIntegrationError(
                "Não foi possível conectar ao serviço de rastreamento Cobli no momento."
            ) from exc

        if response.status_code in _RETRYABLE_STATUS_CODES and attempt == 0:
            retry_after_raw = response.headers.get("Retry-After")
            delay = 0.6
            if retry_after_raw:
                try:
                    delay = min(max(float(retry_after_raw), 0.1), 2.0)
                except ValueError:
                    delay = 0.6
            logger.warning(
                "Cobli retornou HTTP %s em %s; tentando novamente em %.1fs",
                response.status_code,
                endpoint,
                delay,
            )
            time.sleep(delay)
            continue

        if response.status_code == 204:
            return {}

        if response.status_code >= 300:
            logger.warning("Cobli retornou HTTP %s ao consultar %s", response.status_code, endpoint)
            raise CobliIntegrationError(
                "O serviço de rastreamento Cobli retornou erro temporário. "
                "Tente novamente em instantes."
            )

        try:
            return response.json()
        except ValueError as exc:
            logger.warning("Cobli retornou conteúdo não JSON em %s", endpoint)
            raise CobliIntegrationError(
                "Resposta inesperada do serviço de rastreamento Cobli."
            ) from exc

    raise CobliIntegrationError("O serviço de rastreamento Cobli não respondeu a tempo.")


def _extract_vehicle_active(row: dict[str, Any]) -> bool:
    for key in ("is_active", "active", "enabled"):
        if isinstance(row.get(key), bool):
            return bool(row[key])
    status_val = str(row.get("status") or "").strip().lower()
    if status_val in {"inactive", "disabled", "inativo"}:
        return False
    return True


def _fetch_cobli_vehicles_by_plate(*, force_refresh: bool = False) -> dict[str, _CobliVehicleMatch]:
    """Busca e indexa veículos da Cobli por placa normalizada (cache 10 min + single-flight)."""
    global _vehicles_cache
    now_mono = time.monotonic()
    if not force_refresh:
        with _cache_lock:
            if (
                _vehicles_cache is not None
                and now_mono - _vehicles_cache[0] < _VEHICLES_CACHE_TTL_SECONDS
            ):
                return _vehicles_cache[1]

    with _vehicles_fetch_lock:
        now_mono = time.monotonic()
        if not force_refresh:
            with _cache_lock:
                if (
                    _vehicles_cache is not None
                    and now_mono - _vehicles_cache[0] < _VEHICLES_CACHE_TTL_SECONDS
                ):
                    return _vehicles_cache[1]

        by_plate: dict[str, _CobliVehicleMatch] = {}
        for page in range(1, 21):
            payload = _cobli_get_json("/public/v1/vehicles", params={"page": page, "limit": 200})
            rows = payload.get("data", payload) if isinstance(payload, dict) else payload
            if not isinstance(rows, list):
                break
            for row in rows:
                if not isinstance(row, dict):
                    continue
                plate = normalize_plate(
                    row.get("license_plate")
                    or row.get("licensePlate")
                    or row.get("plate")
                    or row.get("placa")
                )
                vehicle_id = str(row.get("id") or row.get("vehicle_id") or "").strip()
                raw_device = row.get("device_id") or row.get("deviceId")
                if not raw_device and isinstance(row.get("device"), dict):
                    raw_device = row["device"].get("id")
                device_id = str(raw_device or "").strip()
                if not (plate and vehicle_id and device_id and _DEVICE_ID_RE.match(device_id)):
                    continue
                is_active = _extract_vehicle_active(row)
                existing = by_plate.get(plate)
                # Prioriza registro ativo caso haja placa duplicada no histórico da Cobli
                if existing is None or (is_active and not existing.is_active):
                    by_plate[plate] = _CobliVehicleMatch(
                        vehicle_id=vehicle_id,
                        device_id=device_id,
                        plate=plate,
                        is_active=is_active,
                    )
            if len(rows) < 200:
                break

        with _cache_lock:
            _vehicles_cache = (time.monotonic(), by_plate)
            for found_plate in by_plate:
                _plate_miss_cache.pop(found_plate, None)
        return by_plate


def _resolve_vehicle_cobli_binding(
    db: Session,
    veiculo: OnibusVeiculo,
    *,
    force_refresh: bool = False,
) -> tuple[str | None, str | None]:
    """Retorna ``(cobli_vehicle_id, cobli_device_id)`` com cache negativo de 120s para miss."""
    if not force_refresh and veiculo.cobli_device_id:
        return veiculo.cobli_vehicle_id, veiculo.cobli_device_id

    norm_plate = normalize_plate(veiculo.placa)
    if not norm_plate:
        return None, None

    if not force_refresh:
        now_mono = time.monotonic()
        with _cache_lock:
            missed_at = _plate_miss_cache.get(norm_plate)
            if missed_at is not None and now_mono - missed_at < _PLATE_MISS_COOLDOWN_SECONDS:
                return None, None

    by_plate = _fetch_cobli_vehicles_by_plate(force_refresh=force_refresh)
    match = by_plate.get(norm_plate)
    if match is None:
        with _cache_lock:
            _plate_miss_cache[norm_plate] = time.monotonic()
        return None, None

    if veiculo.cobli_vehicle_id != match.vehicle_id or veiculo.cobli_device_id != match.device_id:
        veiculo.cobli_vehicle_id = match.vehicle_id
        veiculo.cobli_device_id = match.device_id
        db.flush()
    return match.vehicle_id, match.device_id


def _parse_stop_duration_sec(s_props: dict[str, Any]) -> int | None:
    """Extrai duração da parada evitando dupla contagem entre duration_in_millis e idle_on/off."""

    def _valid_ms(val: Any) -> int | None:
        if val is None or isinstance(val, bool):
            return None
        if isinstance(val, int | float) and math.isfinite(val) and val > 0:
            return int(val)
        return None

    direct = _valid_ms(s_props.get("duration_in_millis"))
    if direct is not None:
        return direct // 1000

    total_ms = 0
    for key in ("idle_off_duration_in_millis", "idle_on_duration_in_millis"):
        part = _valid_ms(s_props.get(key))
        if part is not None:
            total_ms += part
    return total_ms // 1000 if total_ms > 0 else None


def _parse_cobli_device_trip(payload: Any) -> _ParsedCobliTrip:
    """Interpreta o ``path_geojson`` de ``GET /herbie-1.1/dash/device-trip``."""
    if not isinstance(payload, dict):
        return _ParsedCobliTrip([], [], Decimal("0.00"), None, None)

    path_geojson = payload.get("path_geojson")
    if not isinstance(path_geojson, dict):
        return _ParsedCobliTrip([], [], Decimal("0.00"), None, None)

    geometry = path_geojson.get("geometry") or {}
    props = path_geojson.get("properties") or {}
    raw_coords = geometry.get("coordinates") if isinstance(geometry, dict) else []
    raw_timestamps = props.get("timestamps") if isinstance(props, dict) else []
    raw_speeds = props.get("speeds_in_km") if isinstance(props, dict) else []
    raw_stops = props.get("stops") if isinstance(props, dict) else []

    if not isinstance(raw_coords, list):
        raw_coords = []
    if not isinstance(raw_timestamps, list):
        raw_timestamps = []
    if not isinstance(raw_speeds, list):
        raw_speeds = []
    if not isinstance(raw_stops, list):
        raw_stops = []

    raw_points: list[OnibusTrajetoPonto] = []
    moving_speeds: list[float] = []
    max_speed: float | None = None

    for idx, pair in enumerate(raw_coords):
        if not isinstance(pair, list | tuple) or len(pair) < 2:
            continue
        try:
            lng = float(pair[0])
            lat = float(pair[1])
        except TypeError, ValueError:
            continue
        if not _is_valid_lat_lng(lat, lng):
            continue

        ts = _epoch_ms_to_utc_naive(raw_timestamps[idx] if idx < len(raw_timestamps) else None)
        speed_val: float | None = None
        if (
            idx < len(raw_speeds)
            and raw_speeds[idx] is not None
            and not isinstance(raw_speeds[idx], bool)
        ):
            try:
                spd = float(raw_speeds[idx])
                if math.isfinite(spd) and 0.0 <= spd <= _MAX_PLAUSIBLE_SPEED_KMH:
                    speed_val = round(spd, 1)
                    if spd >= 2.0:
                        moving_speeds.append(spd)
                    if max_speed is None or spd > max_speed:
                        max_speed = spd
            except TypeError, ValueError:
                pass

        raw_points.append(
            OnibusTrajetoPonto(
                lat=round(lat, 6),
                lng=round(lng, 6),
                capturado_em=ts,
                velocidade_kmh=speed_val,
            )
        )

    sanitized_points, distancia_km = _sanitize_points_and_distance(raw_points)

    # Compacta apenas pontos idênticos parados (<4m), preservando primeiro, último e cada curva
    filtered_points: list[OnibusTrajetoPonto] = []
    for idx, pt in enumerate(sanitized_points):
        if idx == 0 or idx == len(sanitized_points) - 1:
            filtered_points.append(pt)
            continue
        last_kept = filtered_points[-1]
        if (
            _haversine_meters(last_kept.lat, last_kept.lng, pt.lat, pt.lng)
            >= _MIN_MOVE_METERS_FOR_STORE
        ):
            filtered_points.append(pt)

    if len(filtered_points) > _MAX_POINTS_STORED:
        step = (len(filtered_points) - 1) / (_MAX_POINTS_STORED - 1)
        sampled = [filtered_points[round(i * step)] for i in range(_MAX_POINTS_STORED - 1)]
        sampled.append(filtered_points[-1])
        filtered_points = sampled

    stops: list[OnibusTrajetoParada] = []
    for stop in raw_stops:
        if not isinstance(stop, dict):
            continue
        geom = stop.get("geometry") or {}
        coords = geom.get("coordinates") if isinstance(geom, dict) else None
        if not isinstance(coords, list | tuple) or len(coords) < 2:
            continue
        try:
            s_lng = float(coords[0])
            s_lat = float(coords[1])
        except TypeError, ValueError:
            continue
        if not _is_valid_lat_lng(s_lat, s_lng):
            continue
        s_props = stop.get("properties") if isinstance(stop.get("properties"), dict) else {}
        start_dt = _parse_iso_utc_naive(s_props.get("start_time"))
        cercas: list[str] = []
        raw_geofences = s_props.get("geofences")
        if isinstance(raw_geofences, list):
            for gf in raw_geofences:
                if isinstance(gf, dict):
                    name = str(gf.get("name") or gf.get("title") or "").strip()
                    if name and name not in cercas:
                        cercas.append(name)
        stops.append(
            OnibusTrajetoParada(
                lat=round(s_lat, 6),
                lng=round(s_lng, 6),
                inicio_em=start_dt,
                duracao_seg=_parse_stop_duration_sec(s_props),
                cercas=cercas,
            )
        )

    vel_media = (
        Decimal(str(sum(moving_speeds) / len(moving_speeds))).quantize(
            Decimal("0.1"), rounding=ROUND_HALF_UP
        )
        if moving_speeds
        else None
    )
    vel_max = (
        Decimal(str(max_speed)).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)
        if max_speed is not None
        else None
    )

    return _ParsedCobliTrip(
        points=filtered_points,
        stops=stops,
        distancia_km=distancia_km,
        velocidade_media_kmh=vel_media,
        velocidade_max_kmh=vel_max,
    )


def _fetch_live_telemetry(device_id: str) -> OnibusTrajetoPosicaoAtual | None:
    """Consulta telemetria instantânea (posição, ignição e velocidade) de um dispositivo Cobli."""
    if not _DEVICE_ID_RE.match(device_id):
        return None
    try:
        encoded = quote(device_id, safe="")
        payload = _cobli_get_json(f"/public/v1/devices/{encoded}/telemetry")
    except CobliIntegrationError as exc:
        logger.warning("Falha ao consultar telemetria ao vivo Cobli (%s): %s", device_id, exc)
        return None

    data = payload.get("data", payload) if isinstance(payload, dict) else None
    if not isinstance(data, dict):
        return None

    try:
        lat = float(data["latitude"])
        lng = float(data["longitude"])
    except KeyError, TypeError, ValueError:
        return None
    if not _is_valid_lat_lng(lat, lng):
        return None

    speed_val: float | None = None
    if data.get("speed") is not None and not isinstance(data.get("speed"), bool):
        try:
            spd = float(data["speed"])
            if math.isfinite(spd) and 0.0 <= spd <= _MAX_PLAUSIBLE_SPEED_KMH:
                speed_val = round(spd, 1)
        except TypeError, ValueError:
            pass

    heading_val: float | None = None
    if data.get("heading") is not None and not isinstance(data.get("heading"), bool):
        try:
            hdg = float(data["heading"])
            if math.isfinite(hdg):
                heading_val = round(hdg, 1)
        except TypeError, ValueError:
            pass

    ign = data.get("ignition_on")
    gps_status = str(data.get("gps_status") or "").strip().lower()
    gps_ativo = True if gps_status == "active" else (False if gps_status == "inactive" else None)

    return OnibusTrajetoPosicaoAtual(
        lat=round(lat, 6),
        lng=round(lng, 6),
        velocidade_kmh=speed_val,
        ignicao_ligada=ign if isinstance(ign, bool) else None,
        direcao=heading_val,
        atualizado_em=_parse_iso_utc_naive(data.get("updated_at")),
        gps_ativo=gps_ativo,
    )


def _serialize_points(points: Sequence[OnibusTrajetoPonto]) -> str:
    compact = [
        [
            pt.lat,
            pt.lng,
            _dt_to_epoch_ms(pt.capturado_em) if pt.capturado_em is not None else None,
            pt.velocidade_kmh,
        ]
        for pt in points
    ]
    return json.dumps(compact, separators=(",", ":"))


def _deserialize_points(raw_json: str) -> list[OnibusTrajetoPonto]:
    try:
        parsed = json.loads(raw_json)
    except ValueError:
        return []
    if not isinstance(parsed, list):
        return []
    result: list[OnibusTrajetoPonto] = []
    for item in parsed:
        if not isinstance(item, list) or len(item) < 2:
            continue
        try:
            lat = float(item[0])
            lng = float(item[1])
            spd = float(item[3]) if len(item) >= 4 and item[3] is not None else None
        except TypeError, ValueError:
            continue
        ts = _epoch_ms_to_utc_naive(item[2]) if len(item) >= 3 else None
        result.append(OnibusTrajetoPonto(lat=lat, lng=lng, capturado_em=ts, velocidade_kmh=spd))
    return result


def _serialize_stops(stops: Sequence[OnibusTrajetoParada]) -> str:
    compact = [
        {
            "lat": s.lat,
            "lng": s.lng,
            "inicio_em": s.inicio_em.isoformat() if s.inicio_em is not None else None,
            "duracao_seg": s.duracao_seg,
            "cercas": s.cercas,
        }
        for s in stops
    ]
    return json.dumps(compact, ensure_ascii=False, separators=(",", ":"))


def _deserialize_stops(raw_json: str) -> list[OnibusTrajetoParada]:
    try:
        parsed = json.loads(raw_json)
    except ValueError:
        return []
    if not isinstance(parsed, list):
        return []
    result: list[OnibusTrajetoParada] = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        try:
            lat = float(item["lat"])
            lng = float(item["lng"])
        except KeyError, TypeError, ValueError:
            continue
        result.append(
            OnibusTrajetoParada(
                lat=lat,
                lng=lng,
                inicio_em=_parse_iso_utc_naive(item.get("inicio_em")),
                duracao_seg=item.get("duracao_seg"),
                cercas=list(item.get("cercas") or []),
            )
        )
    return result


def _build_trajeto_response(
    *,
    viagem: OnibusViagem,
    ao_vivo: bool,
    fonte: str,
    cobli_vehicle_id: str | None,
    cobli_device_id: str | None,
    janela_inicio_em: datetime | None,
    janela_fim_em: datetime | None,
    sincronizado_em: datetime | None,
    distancia_km: Decimal | None,
    velocidade_media_kmh: Decimal | None,
    velocidade_max_kmh: Decimal | None,
    points: list[OnibusTrajetoPonto],
    stops: list[OnibusTrajetoParada],
    posicao_atual: OnibusTrajetoPosicaoAtual | None = None,
    mensagem: str | None = None,
) -> OnibusViagemTrajetoResponse:
    has_data = len(points) > 0 or posicao_atual is not None
    status_val: OnibusTrajetoStatus = (
        "AO_VIVO" if ao_vivo and has_data else ("SINCRONIZADO" if has_data else "SEM_PONTOS")
    )
    return OnibusViagemTrajetoResponse(
        codigo_viagem=UUID(viagem.codigo_viagem),
        disponivel=has_data,
        ao_vivo=ao_vivo,
        status=status_val,
        mensagem=mensagem
        or (
            None
            if has_data
            else "A Cobli ainda não retornou pontos de GPS para a janela desta viagem."
        ),
        fonte=fonte,
        cobli_vehicle_id=cobli_vehicle_id,
        cobli_device_id=cobli_device_id,
        janela_inicio_em=janela_inicio_em,
        janela_fim_em=janela_fim_em,
        sincronizado_em=sincronizado_em,
        distancia_km=distancia_km,
        velocidade_media_kmh=velocidade_media_kmh,
        velocidade_max_kmh=velocidade_max_kmh,
        pontos_count=len(points),
        paradas_count=len(stops),
        pontos=points,
        paradas=stops,
        posicao_atual=posicao_atual,
    )


def _snapshot_to_response(
    viagem: OnibusViagem,
    snap: OnibusViagemTrajeto,
    *,
    ao_vivo: bool,
    posicao_atual: OnibusTrajetoPosicaoAtual | None = None,
    mensagem: str | None = None,
) -> OnibusViagemTrajetoResponse:
    return _build_trajeto_response(
        viagem=viagem,
        ao_vivo=ao_vivo,
        fonte=snap.fonte,
        cobli_vehicle_id=snap.cobli_vehicle_id,
        cobli_device_id=snap.cobli_device_id,
        janela_inicio_em=snap.janela_inicio_em,
        janela_fim_em=snap.janela_fim_em,
        sincronizado_em=snap.sincronizado_em,
        distancia_km=snap.distancia_km,
        velocidade_media_kmh=snap.velocidade_media_kmh,
        velocidade_max_kmh=snap.velocidade_max_kmh,
        points=_deserialize_points(snap.pontos_json),
        stops=_deserialize_stops(snap.paradas_json),
        posicao_atual=posicao_atual,
        mensagem=mensagem,
    )


def _apply_real_km_to_viagem(viagem: OnibusViagem, distancia_km: Decimal, *, is_open: bool) -> None:
    """Atualiza ``viagem.distancia_km`` (Numeric 6,1) com o KM real Cobli (>= 0.1 km).

    Enquanto a viagem está aberta com rota fixa, preserva o KM da rota até encerrar.
    """
    if is_open and viagem.id_rota is not None:
        return
    km_1d = distancia_km.quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)
    if km_1d >= Decimal("0.1"):
        viagem.distancia_km = min(km_1d, _MAX_KM_VIAGEM_COLUMN)


def _should_mark_finalized(
    viagem: OnibusViagem,
    *,
    now: datetime,
    points_count: int,
    forcar_sync: bool,
) -> bool:
    """Só congela snapshot quando encerrada + possui pontos + após janela de ingestão Cobli."""
    if viagem.encerrada_em is None or points_count <= 0:
        return False
    if forcar_sync:
        return True
    return (now - viagem.encerrada_em).total_seconds() >= _FINALIZE_GRACE_SECONDS


def _sync_trip_from_cobli(
    db: Session,
    *,
    viagem: OnibusViagem,
    veiculo: OnibusVeiculo,
    existing_snap: OnibusViagemTrajeto | None,
    now: datetime,
    forcar_sync: bool = False,
) -> OnibusViagemTrajetoResponse:
    """Consulta a Cobli para uma viagem (aberta ou encerrada), atualiza snapshot e KM real."""
    is_open = viagem.encerrada_em is None
    settings = get_settings()
    if not settings.effective_cobli_api_key:
        return OnibusViagemTrajetoResponse(
            codigo_viagem=UUID(viagem.codigo_viagem),
            disponivel=False,
            ao_vivo=is_open,
            status="NAO_CONFIGURADO",
            mensagem="Integração de rastreamento Cobli não habilitada neste ambiente.",
        )

    # Em sync manual só força busca de veículos se o ônibus ainda não estiver vinculado
    cobli_vehicle_id, cobli_device_id = _resolve_vehicle_cobli_binding(
        db,
        veiculo,
        force_refresh=forcar_sync and not veiculo.cobli_device_id,
    )
    if not cobli_device_id:
        return OnibusViagemTrajetoResponse(
            codigo_viagem=UUID(viagem.codigo_viagem),
            disponivel=False,
            ao_vivo=is_open,
            status="VEICULO_NAO_VINCULADO",
            mensagem=(
                f"Nenhum rastreador Cobli encontrado para a placa {veiculo.placa}."
                if veiculo.placa
                else "Cadastre a placa deste ônibus em Cadastros → Ônibus para vincular à Cobli."
            ),
        )

    janela_inicio = viagem.iniciada_em
    janela_fim = now if is_open else (viagem.encerrada_em or now)
    if janela_fim < janela_inicio:
        janela_fim = janela_inicio

    raw_trip = _cobli_get_json(
        "/herbie-1.1/dash/device-trip",
        params={
            "device_id": cobli_device_id,
            "start_time": _dt_to_epoch_ms(janela_inicio),
            "end_time": _dt_to_epoch_ms(janela_fim),
        },
    )
    parsed = _parse_cobli_device_trip(raw_trip)
    posicao_atual = _fetch_live_telemetry(cobli_device_id) if is_open else None

    # Nunca sobrescreve um trajeto já populado com uma resposta vazia da Cobli
    if len(parsed.points) == 0 and existing_snap is not None and existing_snap.pontos_count > 0:
        return _snapshot_to_response(
            viagem,
            existing_snap,
            ao_vivo=is_open,
            posicao_atual=posicao_atual,
            mensagem=(
                "Exibindo último trajeto salvo "
                "(Cobli não retornou novos pontos nesta consulta)."
            ),
        )

    _apply_real_km_to_viagem(viagem, parsed.distancia_km, is_open=is_open)
    is_final = _should_mark_finalized(
        viagem,
        now=now,
        points_count=len(parsed.points),
        forcar_sync=forcar_sync,
    )

    if repository.is_trajeto_table_available(db):
        snap = repository.upsert_viagem_trajeto(
            db,
            id_viagem=viagem.id_viagem,
            fonte="COBLI",
            cobli_vehicle_id=cobli_vehicle_id,
            cobli_device_id=cobli_device_id,
            janela_inicio_em=janela_inicio,
            janela_fim_em=janela_fim,
            distancia_km=parsed.distancia_km,
            velocidade_media_kmh=parsed.velocidade_media_kmh,
            velocidade_max_kmh=parsed.velocidade_max_kmh,
            pontos_count=len(parsed.points),
            paradas_count=len(parsed.stops),
            pontos_json=_serialize_points(parsed.points),
            paradas_json=_serialize_stops(parsed.stops),
            sincronizado_em=now,
            finalizado=is_final,
        )
        db.commit()
        return _snapshot_to_response(
            viagem,
            snap,
            ao_vivo=is_open,
            posicao_atual=posicao_atual,
        )

    db.commit()
    return _build_trajeto_response(
        viagem=viagem,
        ao_vivo=is_open,
        fonte="COBLI",
        cobli_vehicle_id=cobli_vehicle_id,
        cobli_device_id=cobli_device_id,
        janela_inicio_em=janela_inicio,
        janela_fim_em=janela_fim,
        sincronizado_em=now,
        distancia_km=parsed.distancia_km,
        velocidade_media_kmh=parsed.velocidade_media_kmh,
        velocidade_max_kmh=parsed.velocidade_max_kmh,
        points=parsed.points,
        stops=parsed.stops,
        posicao_atual=posicao_atual,
    )


def get_viagem_trajeto(
    db: Session,
    *,
    codigo_viagem: UUID,
    access: AuthorizationContext,
    forcar_sync: bool = False,
) -> OnibusViagemTrajetoResponse:
    """Devolve trajeto Cobli: ao vivo (cache 25s) se aberta, snapshot do banco se encerrada."""
    try:
        service.require_onibus_scope(db, access)
        now = _now()
        # Importação local para evitar ciclo com terminal_service
        from . import terminal_service

        if terminal_service.auto_close_expired_trips(db, now=now) > 0:
            db.commit()

        viagem = repository.get_viagem_by_codigo(db, str(codigo_viagem))
        if viagem is None:
            raise NotFoundError("Viagem não encontrada.")
        veiculo = repository.get_veiculo(db, viagem.id_veiculo)
        if veiculo is None:
            raise NotFoundError("Ônibus da viagem não encontrado.")

        if forcar_sync:
            now_mono = time.monotonic()
            with _cache_lock:
                last_sync = _manual_trip_sync_at.get(viagem.id_viagem)
                if last_sync is not None and now_mono - last_sync < _MANUAL_SYNC_COOLDOWN_SECONDS:
                    wait_s = max(1, int(_MANUAL_SYNC_COOLDOWN_SECONDS - (now_mono - last_sync)))
                    raise APIError(
                        status_code=429,
                        code="too_many_requests",
                        message=f"Aguarde {wait_s}s antes de sincronizar novamente este trajeto.",
                    )
                _manual_trip_sync_at[viagem.id_viagem] = now_mono

        trip_lock = _get_trip_lock(viagem.id_viagem)
        with trip_lock:
            is_open = viagem.encerrada_em is None
            existing_snap = (
                repository.get_viagem_trajeto(db, viagem.id_viagem)
                if repository.is_trajeto_table_available(db)
                else None
            )

            if (
                not is_open
                and existing_snap is not None
                and existing_snap.finalizado
                and not forcar_sync
            ):
                return _snapshot_to_response(viagem, existing_snap, ao_vivo=False)

            if (
                not is_open
                and existing_snap is not None
                and not forcar_sync
                and viagem.encerrada_em is not None
                and existing_snap.janela_fim_em >= viagem.encerrada_em
                and (now - existing_snap.sincronizado_em).total_seconds()
                < _LIVE_TRIP_CACHE_TTL_SECONDS
            ):
                return _snapshot_to_response(viagem, existing_snap, ao_vivo=False)

            if is_open and not forcar_sync:
                now_mono = time.monotonic()
                with _cache_lock:
                    cached = _live_trip_cache.get(viagem.id_viagem)
                    if cached is not None and now_mono - cached[0] < _LIVE_TRIP_CACHE_TTL_SECONDS:
                        _live_trip_cache.move_to_end(viagem.id_viagem)
                        return cached[1]

            try:
                response = _sync_trip_from_cobli(
                    db,
                    viagem=viagem,
                    veiculo=veiculo,
                    existing_snap=existing_snap,
                    now=_now(),
                    forcar_sync=forcar_sync,
                )
            except CobliIntegrationError as exc:
                db.rollback()
                if existing_snap is not None and existing_snap.pontos_count > 0:
                    return _snapshot_to_response(
                        viagem,
                        existing_snap,
                        ao_vivo=is_open,
                        mensagem=(
                            "Exibindo último trajeto salvo "
                            "(serviço Cobli temporariamente indisponível)."
                        ),
                    )
                return OnibusViagemTrajetoResponse(
                    codigo_viagem=UUID(viagem.codigo_viagem),
                    disponivel=False,
                    ao_vivo=is_open,
                    status="ERRO_COBLI",
                    mensagem=str(exc),
                )

            if is_open and response.status in {"AO_VIVO", "SINCRONIZADO", "SEM_PONTOS"}:
                _put_live_cache(viagem.id_viagem, response)
            elif not is_open:
                invalidate_trip_live_cache(viagem.id_viagem)
            return response
    except APIError:
        raise
    except SQLAlchemyError as exc:
        db.rollback()
        raise ServiceUnavailableError(
            "Não foi possível consultar o trajeto da viagem no momento."
        ) from exc


def try_sync_closed_trip_trajeto(db: Session, viagem: OnibusViagem) -> None:
    """Best-effort: sincroniza trajeto e KM real da Cobli para uma viagem encerrada."""
    if viagem.encerrada_em is None:
        return
    invalidate_trip_live_cache(viagem.id_viagem)
    if not get_settings().effective_cobli_api_key:
        return
    trip_lock = _get_trip_lock(viagem.id_viagem)
    with trip_lock:
        try:
            veiculo = repository.get_veiculo(db, viagem.id_veiculo)
            if veiculo is None or (not veiculo.cobli_device_id and not veiculo.placa):
                return
            existing_snap = (
                repository.get_viagem_trajeto(db, viagem.id_viagem)
                if repository.is_trajeto_table_available(db)
                else None
            )
            if existing_snap is not None and existing_snap.finalizado:
                return
            _sync_trip_from_cobli(
                db,
                viagem=viagem,
                veiculo=veiculo,
                existing_snap=existing_snap,
                now=_now(),
                forcar_sync=False,
            )
        except Exception as exc:
            logger.warning(
                "Sincronização best-effort Cobli falhou para viagem %s: %s",
                viagem.codigo_viagem,
                exc,
            )
            try:
                db.rollback()
            except SQLAlchemyError:
                pass


def sync_viagem_trajeto_in_background(id_viagem: int) -> None:
    """Executa sincronização Cobli pós-encerramento em sessão própria (via BackgroundTasks)."""
    invalidate_trip_live_cache(id_viagem)
    if not get_settings().effective_cobli_api_key:
        return
    factory = get_session_factory()
    if factory is None:
        return
    db = factory()
    try:
        viagem = db.get(OnibusViagem, id_viagem)
        if viagem is not None and viagem.encerrada_em is not None:
            try_sync_closed_trip_trajeto(db, viagem)
    except Exception as exc:
        logger.warning("Erro na task em segundo plano Cobli (viagem %s): %s", id_viagem, exc)
    finally:
        db.close()


def sync_pending_closed_trips_maintenance(db: Session, *, now: datetime | None = None) -> int:
    """Rotina chamada pelo cron de manutenção para sincronizar viagens encerradas sem snapshot."""
    if not get_settings().effective_cobli_api_key:
        return 0
    if not repository.is_trajeto_table_available(db):
        return 0
    current = now or _now()
    pending = repository.list_closed_viagens_pending_trajeto(
        db,
        closed_before=current - timedelta(seconds=_FINALIZE_GRACE_SECONDS),
        closed_after=current - timedelta(days=7),
        limit=15,
    )
    synced = 0
    for viagem in pending:
        try_sync_closed_trip_trajeto(db, viagem)
        snap = repository.get_viagem_trajeto(db, viagem.id_viagem)
        if snap is not None and snap.finalizado:
            synced += 1
    return synced


def sync_veiculo_cobli(
    db: Session,
    *,
    id_veiculo: int,
    access: AuthorizationContext,
) -> OnibusVeiculoResponse:
    """Força o cruzamento da placa do ônibus na API da Cobli e grava o vínculo no cadastro."""
    try:
        service.require_onibus_scope(db, access)
        veiculo = repository.get_veiculo(db, id_veiculo)
        if veiculo is None:
            raise NotFoundError("Ônibus não encontrado.")
        if not veiculo.placa:
            raise ConflictError("Cadastre a placa do ônibus antes de vincular à Cobli.")
        if not get_settings().effective_cobli_api_key:
            raise ServiceUnavailableError(
                "Integração de rastreamento Cobli não está habilitada neste ambiente."
            )

        now_mono = time.monotonic()
        with _cache_lock:
            last_sync = _manual_vehicle_sync_at.get(id_veiculo)
            if last_sync is not None and now_mono - last_sync < _MANUAL_SYNC_COOLDOWN_SECONDS:
                wait_s = max(1, int(_MANUAL_SYNC_COOLDOWN_SECONDS - (now_mono - last_sync)))
                raise APIError(
                    status_code=429,
                    code="too_many_requests",
                    message=f"Aguarde {wait_s}s antes de revalidar este veículo na Cobli.",
                )
            _manual_vehicle_sync_at[id_veiculo] = now_mono

        try:
            cobli_vehicle_id, cobli_device_id = _resolve_vehicle_cobli_binding(
                db, veiculo, force_refresh=True
            )
        except CobliIntegrationError as exc:
            raise ServiceUnavailableError(str(exc)) from exc

        if not cobli_device_id:
            raise NotFoundError(
                "Nenhum veículo com rastreador ativo foi encontrado na Cobli "
                f"para a placa {veiculo.placa}."
            )

        now = _now()
        veiculo.atualizado_em = now
        repository.add_evento(
            db,
            entidade_tipo="VEICULO",
            entidade_id=veiculo.id_veiculo,
            tipo_evento="VEICULO_VINCULADO_COBLI",
            id_usuario_ator=access.id_usuario,
            ocorrido_em=now,
            detalhes={
                "placa": veiculo.placa,
                "cobli_vehicle_id": cobli_vehicle_id,
                "cobli_device_id": cobli_device_id,
            },
        )
        invalidate_vehicle_live_cache(db, veiculo.id_veiculo)
        db.commit()
        return service._veiculo_response(veiculo)
    except APIError:
        db.rollback()
        raise
    except SQLAlchemyError as exc:
        db.rollback()
        raise ServiceUnavailableError(
            "Não foi possível atualizar o vínculo Cobli do ônibus."
        ) from exc
