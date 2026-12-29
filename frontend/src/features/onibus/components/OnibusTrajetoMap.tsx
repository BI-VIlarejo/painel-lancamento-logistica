/**
 * Mapa real interativo (Leaflet + Carto/OpenStreetMap/Satélite) para exibir o trajeto
 * rua a rua puxado da API da Cobli, com posição ao vivo, paradas, embarques e métricas.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import styles from "./OnibusTrajetoMap.module.css";
import { formatApiTime, onibusApi } from "../api";
import { ApiError, messageFromApiError } from "../../../shared/api/apiError";
import type { OnibusViagemTrajetoResponse } from "../types";

export type MapBoardingMarker = {
  id: string;
  nome: string;
  horario: string;
  lat: number;
  lng: number;
};

type BaseLayerKind = "voyager" | "osm" | "satellite";

const BASE_LAYERS: Record<
  BaseLayerKind,
  { label: string; url: string; attribution: string; maxZoom: number }
> = {
  voyager: {
    label: "Mapa",
    url: "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png",
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; CARTO',
    maxZoom: 19,
  },
  osm: {
    label: "Ruas",
    url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    maxZoom: 19,
  },
  satellite: {
    label: "Satélite",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    attribution: "Tiles &copy; Esri",
    maxZoom: 18,
  },
};

const EMPTY_BOARDINGS: MapBoardingMarker[] = [];

type Props = {
  codigoViagem: string;
  isLive?: boolean;
  height?: number;
  refreshToken?: number;
  boardings?: MapBoardingMarker[];
  onSynced?: (trajeto: OnibusViagemTrajetoResponse) => void;
  onNavigate?: (path: string) => void;
};

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatDurationSec(seconds: number | null): string {
  if (!seconds || seconds <= 0) return "";
  const mins = Math.round(seconds / 60);
  if (mins < 1) return `${seconds}s`;
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${h}h ${rem}min` : `${h}h`;
}

function formatKmExact(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined || raw === "") return "—";
  const num = Number(raw);
  if (!Number.isFinite(num)) return "—";
  return `${num.toLocaleString("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 2 })} km`;
}

function makePinIcon(label: string, variant: "start" | "end" | "stop" | "boarding"): L.DivIcon {
  const size = variant === "boarding" ? 14 : variant === "stop" ? 22 : 28;
  return L.divIcon({
    className: styles.pinWrapper,
    html: `<span class="${styles.pin} ${styles[`pin_${variant}`]}">${escapeHtml(label)}</span>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    popupAnchor: [0, -(size / 2) - 4],
  });
}

function makeLiveBusIcon(): L.DivIcon {
  return L.divIcon({
    className: styles.pinWrapper,
    html: `<span class="${styles.liveBusWrap}"><span class="${styles.liveBusPulse}"></span><span class="${styles.liveBusDot}" title="Ônibus ao vivo">🚌</span></span>`,
    iconSize: [36, 36],
    iconAnchor: [18, 18],
    popupAnchor: [0, -20],
  });
}

export function OnibusTrajetoMap({
  codigoViagem,
  isLive = false,
  height = 520,
  refreshToken = 0,
  boardings = EMPTY_BOARDINGS,
  onSynced,
  onNavigate,
}: Props) {
  const [trajeto, setTrajeto] = useState<OnibusViagemTrajetoResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncCooldownSec, setSyncCooldownSec] = useState(0);
  const [syncInfoNotice, setSyncInfoNotice] = useState("");
  const [error, setError] = useState("");
  const [tileWarning, setTileWarning] = useState("");
  const [baseLayerKind, setBaseLayerKind] = useState<BaseLayerKind>("voyager");
  const [expanded, setExpanded] = useState(false);

  const effectiveHeight = expanded ? Math.max(height + 200, 700) : height;

  const mapHostRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileLayerRef = useRef<L.TileLayer | null>(null);
  const overlayGroupRef = useRef<L.LayerGroup | null>(null);
  const lastBoundsRef = useRef<L.LatLngBounds | null>(null);
  const hasFittedRef = useRef(false);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const prevRefreshTokenRef = useRef(refreshToken);
  const tileFallbackTriedRef = useRef(false);
  const keepTileWarningOnNextLayerRef = useRef(false);
  const syncingRef = useRef(false);
  const onSyncedRef = useRef(onSynced);
  onSyncedRef.current = onSynced;
  syncingRef.current = syncing;

  useEffect(() => {
    if (syncCooldownSec <= 0) return;
    const timer = window.setInterval(() => {
      setSyncCooldownSec((prev) => {
        if (prev <= 1) {
          setSyncInfoNotice("");
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [syncCooldownSec]);

  const fetchTrajeto = useCallback(
    async (forcarSync = false, silent = false) => {
      // Nunca deixa o polling silencioso de 30s abortar uma sincronização manual em andamento.
      if (silent && syncingRef.current) return;

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;

      if (forcarSync) {
        setSyncing(true);
        syncingRef.current = true;
      } else if (!silent) {
        setLoading(true);
      }
      setError("");
      setSyncInfoNotice("");
      try {
        const res = forcarSync
          ? await onibusApi.syncViagemTrajeto(codigoViagem, controller.signal)
          : await onibusApi.getViagemTrajeto(codigoViagem, controller.signal);
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        if (forcarSync) {
          hasFittedRef.current = false;
          if (res.status !== "NAO_CONFIGURADO") {
            setSyncCooldownSec(20);
          }
        }
        setTrajeto(res);
        onSyncedRef.current?.(res);
      } catch (err: unknown) {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        if (err instanceof ApiError && err.status === 429) {
          const match = /(\d+)\s*s/i.exec(err.message);
          setSyncCooldownSec(match ? Math.max(1, Number(match[1])) : 20);
          setSyncInfoNotice(err.message);
          return;
        }
        setError(messageFromApiError(err));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setSyncing(false);
          syncingRef.current = false;
        }
      }
    },
    [codigoViagem],
  );

  // Carregamento inicial (e troca de viagem) com limpeza de estado anterior e cancelamento
  useEffect(() => {
    hasFittedRef.current = false;
    lastBoundsRef.current = null;
    setTrajeto(null);
    setError("");
    setSyncInfoNotice("");
    setSyncCooldownSec(0);
    setTileWarning("");
    void fetchTrajeto(false, false);
    return () => {
      abortRef.current?.abort();
    };
  }, [fetchTrajeto]);

  // Atualização silenciosa acompanhando o polling da aba Agora ou o botão "Atualizar" do detalhe
  useEffect(() => {
    if (refreshToken !== prevRefreshTokenRef.current) {
      prevRefreshTokenRef.current = refreshToken;
      if (refreshToken > 0) {
        void fetchTrajeto(false, isLive);
      }
    }
  }, [refreshToken, isLive, fetchTrajeto]);

  const hasRenderableGeometry = useMemo(() => {
    if (!trajeto) return false;
    return trajeto.pontos.length > 0 || trajeto.posicao_atual !== null || boardings.length > 0;
  }, [trajeto, boardings]);

  // Inicializa ou recicla instância Leaflet conforme a disponibilidade do container no DOM
  useEffect(() => {
    const container = mapHostRef.current;
    if (!container || !hasRenderableGeometry) {
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
        tileLayerRef.current = null;
        overlayGroupRef.current = null;
        hasFittedRef.current = false;
      }
      return;
    }
    if (mapRef.current && mapRef.current.getContainer() !== container) {
      mapRef.current.remove();
      mapRef.current = null;
      tileLayerRef.current = null;
      overlayGroupRef.current = null;
      hasFittedRef.current = false;
    }
    if (!mapRef.current) {
      const map = L.map(container, {
        zoomControl: true,
        scrollWheelZoom: true,
        attributionControl: true,
      });
      const group = L.layerGroup().addTo(map);
      mapRef.current = map;
      overlayGroupRef.current = group;
    }

    const map = mapRef.current;
    const ro = new ResizeObserver(() => {
      map.invalidateSize();
    });
    ro.observe(container);
    return () => {
      ro.disconnect();
    };
  }, [hasRenderableGeometry]);

  // Limpeza completa ao desmontar
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
        tileLayerRef.current = null;
        overlayGroupRef.current = null;
        hasFittedRef.current = false;
      }
    };
  }, []);

  // Camada de mapa (Mapa / Ruas / Satélite) com referrerPolicy compatível com OSM e fallback
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !hasRenderableGeometry) return;
    if (tileLayerRef.current) {
      tileLayerRef.current.off();
      map.removeLayer(tileLayerRef.current);
      tileLayerRef.current = null;
    }
    const cfg = BASE_LAYERS[baseLayerKind];
    if (keepTileWarningOnNextLayerRef.current) {
      keepTileWarningOnNextLayerRef.current = false;
    } else {
      setTileWarning("");
    }
    let tileErrors = 0;

    const layer = L.tileLayer(cfg.url, {
      attribution: cfg.attribution,
      maxZoom: cfg.maxZoom,
      // Sobrescreve `<meta name="referrer" content="no-referrer">` apenas nas tiles do mapa
      // para evitar HTTP 403 do OpenStreetMap sem expor URLs completas do portal.
      referrerPolicy: "strict-origin-when-cross-origin",
    });

    const handleTileError = () => {
      tileErrors += 1;
      if (tileErrors >= 3) {
        if (baseLayerKind === "voyager" && !tileFallbackTriedRef.current) {
          tileFallbackTriedRef.current = true;
          keepTileWarningOnNextLayerRef.current = true;
          setTileWarning(
            "Servidor de mapa padrão instável; alternado automaticamente para OpenStreetMap (Ruas).",
          );
          setBaseLayerKind("osm");
        } else {
          setTileWarning(
            "Algumas imagens de fundo do mapa falharam ao carregar. Tente trocar o estilo acima.",
          );
        }
      }
    };
    const handleTileLoad = () => {
      if (tileErrors === 0 && !tileFallbackTriedRef.current) {
        setTileWarning("");
      }
    };

    layer.on("tileerror", handleTileError);
    layer.on("load", handleTileLoad);
    layer.addTo(map);
    tileLayerRef.current = layer;

    return () => {
      layer.off("tileerror", handleTileError);
      layer.off("load", handleTileLoad);
    };
  }, [baseLayerKind, hasRenderableGeometry]);

  // Desenha polilinha rua a rua + marcadores de início, fim, paradas, embarques e ônibus ao vivo
  useEffect(() => {
    const map = mapRef.current;
    const group = overlayGroupRef.current;
    if (!map || !group || !trajeto) return;

    group.clearLayers();
    const boundsPoints: L.LatLngExpression[] = [];

    // 1) Polilinha real dupla (borda escura + linha azul principal estilo Google Maps)
    if (trajeto.pontos.length >= 2) {
      const latLngs: L.LatLngExpression[] = trajeto.pontos.map((p) => [p.lat, p.lng]);
      boundsPoints.push(...latLngs);

      L.polyline(latLngs, {
        color: "#1e3a8a",
        weight: 8,
        opacity: 0.28,
        lineJoin: "round",
        lineCap: "round",
      }).addTo(group);

      L.polyline(latLngs, {
        color: "#2563eb",
        weight: 4.5,
        opacity: 0.96,
        lineJoin: "round",
        lineCap: "round",
      }).addTo(group);
    } else if (trajeto.pontos.length === 1) {
      boundsPoints.push([trajeto.pontos[0].lat, trajeto.pontos[0].lng]);
    }

    // 2) Marcador de Início (A)
    if (trajeto.pontos.length > 0) {
      const first = trajeto.pontos[0];
      const startTime = first.capturado_em ? formatApiTime(first.capturado_em) : "";
      L.marker([first.lat, first.lng], { icon: makePinIcon("A", "start"), zIndexOffset: 200 })
        .bindPopup(
          `<strong>Início do trajeto</strong>${startTime ? `<br/>Horário: ${escapeHtml(startTime)}` : ""}`,
        )
        .addTo(group);
    }

    // 3) Marcador de Fim (B) para viagens encerradas
    if (!trajeto.ao_vivo && trajeto.pontos.length >= 2) {
      const last = trajeto.pontos[trajeto.pontos.length - 1];
      const endTime = last.capturado_em ? formatApiTime(last.capturado_em) : "";
      L.marker([last.lat, last.lng], { icon: makePinIcon("B", "end"), zIndexOffset: 210 })
        .bindPopup(
          `<strong>Fim do trajeto</strong>${endTime ? `<br/>Horário: ${escapeHtml(endTime)}` : ""}`,
        )
        .addTo(group);
    }

    // 4) Paradas detectadas pela Cobli
    trajeto.paradas.forEach((stop, idx) => {
      boundsPoints.push([stop.lat, stop.lng]);
      const startLabel = stop.inicio_em ? formatApiTime(stop.inicio_em) : "";
      const durLabel = formatDurationSec(stop.duracao_seg);
      const fences = stop.cercas.length > 0 ? stop.cercas.join(", ") : "";
      const parts = [
        `<strong>Parada ${idx + 1}${fences ? ` · ${escapeHtml(fences)}` : ""}</strong>`,
        startLabel ? `Início: ${escapeHtml(startLabel)}` : "",
        durLabel ? `Duração: ${escapeHtml(durLabel)}` : "",
      ].filter(Boolean);
      L.marker([stop.lat, stop.lng], { icon: makePinIcon("P", "stop"), zIndexOffset: 120 })
        .bindPopup(parts.join("<br/>"))
        .addTo(group);
    });

    // 5) Embarques de passageiros com GPS (quando fornecidos no detalhe da viagem)
    boardings.forEach((emb) => {
      boundsPoints.push([emb.lat, emb.lng]);
      L.marker([emb.lat, emb.lng], { icon: makePinIcon("", "boarding"), zIndexOffset: 150 })
        .bindPopup(
          `<strong>Embarque: ${escapeHtml(emb.nome)}</strong><br/>Horário: ${escapeHtml(emb.horario)}`,
        )
        .addTo(group);
    });

    // 6) Posição ao vivo do ônibus (telemetria Cobli)
    if (trajeto.ao_vivo && trajeto.posicao_atual) {
      const pos = trajeto.posicao_atual;
      boundsPoints.push([pos.lat, pos.lng]);
      const spdText = pos.velocidade_kmh !== null ? `${Math.round(pos.velocidade_kmh)} km/h` : "—";
      const ignText =
        pos.ignicao_ligada === true
          ? "Ignição ligada"
          : pos.ignicao_ligada === false
            ? "Ignição desligada"
            : "Ignição indisponível";
      const updText = pos.atualizado_em ? formatApiTime(pos.atualizado_em) : "";
      L.marker([pos.lat, pos.lng], { icon: makeLiveBusIcon(), zIndexOffset: 400 })
        .bindPopup(
          `<strong>Ônibus ao vivo (Cobli)</strong><br/>Velocidade: ${escapeHtml(spdText)}<br/>${escapeHtml(ignText)}${updText ? `<br/>Último sinal: ${escapeHtml(updText)}` : ""}`,
        )
        .addTo(group);
    }

    if (boundsPoints.length > 0) {
      const bounds = L.latLngBounds(boundsPoints);
      lastBoundsRef.current = bounds;
      if (!hasFittedRef.current) {
        map.fitBounds(bounds, { padding: [36, 36], maxZoom: 16 });
        hasFittedRef.current = true;
      }
      const invalidateTimer = window.setTimeout(() => {
        mapRef.current?.invalidateSize();
      }, 60);
      return () => window.clearTimeout(invalidateTimer);
    }
  }, [trajeto, boardings]);

  const handleRecenter = () => {
    const map = mapRef.current;
    const bounds = lastBoundsRef.current;
    if (map && bounds) {
      map.fitBounds(bounds, { padding: [36, 36], maxZoom: 16 });
    }
  };

  return (
    <div className={styles.wrapper}>
      <div className={styles.header}>
        <div className={styles.headerCopy}>
          <div className={styles.titleRow}>
            <h3>{isLive ? "Trajeto ao vivo · Cobli" : "Trajeto real percorrido · Cobli"}</h3>
            {trajeto?.ao_vivo && trajeto.posicao_atual && (
              <span
                className={`${styles.statusPill} ${
                  trajeto.posicao_atual.ignicao_ligada ? styles.statusLive : styles.statusIdle
                }`}
              >
                <span className={styles.liveDot} aria-hidden="true" />
                {trajeto.posicao_atual.ignicao_ligada
                  ? `Em movimento · ${Math.round(trajeto.posicao_atual.velocidade_kmh ?? 0)} km/h`
                  : "Ignição desligada"}
              </span>
            )}
            {trajeto && !trajeto.ao_vivo && trajeto.status === "SINCRONIZADO" && (
              <span className={`${styles.statusPill} ${styles.statusSaved}`}>Snapshot salvo</span>
            )}
          </div>
          {trajeto?.sincronizado_em && (
            <span className={styles.metaLine}>
              Sincronizado às {formatApiTime(trajeto.sincronizado_em)}
              {trajeto.cobli_device_id ? ` · Rastreador ${trajeto.cobli_device_id}` : ""}
            </span>
          )}
        </div>

        <div className={styles.controls}>
          {hasRenderableGeometry && (
            <div className={styles.layerSwitch} role="group" aria-label="Estilo do mapa">
              {(Object.keys(BASE_LAYERS) as BaseLayerKind[]).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={baseLayerKind === kind}
                  className={`${styles.layerBtn}${baseLayerKind === kind ? ` ${styles.layerBtnActive}` : ""}`}
                  onClick={() => {
                    keepTileWarningOnNextLayerRef.current = false;
                    setTileWarning("");
                    setBaseLayerKind(kind);
                  }}
                >
                  {BASE_LAYERS[kind].label}
                </button>
              ))}
            </div>
          )}
          {hasRenderableGeometry && (
            <button
              type="button"
              className={styles.actionBtn}
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? "Reduzir altura" : "Expandir mapa"}
            </button>
          )}
          {hasRenderableGeometry && (
            <button type="button" className={styles.actionBtn} onClick={handleRecenter}>
              Centralizar
            </button>
          )}
          <button
            type="button"
            className={styles.actionBtn}
            disabled={syncing || loading || syncCooldownSec > 0}
            onClick={() => void fetchTrajeto(true, false)}
          >
            {syncing
              ? "Sincronizando..."
              : syncCooldownSec > 0
                ? `Aguarde ${syncCooldownSec}s`
                : "Atualizar Cobli"}
          </button>
        </div>
      </div>

      {trajeto && trajeto.disponivel && (
        <div className={styles.metricsBar}>
          <div className={styles.metricItem}>
            <span>KM real (Cobli)</span>
            <strong>{formatKmExact(trajeto.distancia_km)}</strong>
          </div>
          <div className={styles.metricItem}>
            <span>Vel. média / máx.</span>
            <strong>
              {trajeto.velocidade_media_kmh !== null
                ? `${Number(trajeto.velocidade_media_kmh).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} km/h`
                : "—"}
              {trajeto.velocidade_max_kmh !== null
                ? ` · máx ${Math.round(Number(trajeto.velocidade_max_kmh))} km/h`
                : ""}
            </strong>
          </div>
          <div className={styles.metricItem}>
            <span>Paradas</span>
            <strong>{trajeto.paradas_count}</strong>
          </div>
          <div className={styles.metricItem}>
            <span>Pontos GPS</span>
            <strong>{trajeto.pontos_count.toLocaleString("pt-BR")}</strong>
          </div>
        </div>
      )}

      {error && (
        <div className={styles.noticeError} role="alert">
          Não foi possível carregar o trajeto Cobli: {error}
        </div>
      )}

      {syncInfoNotice && !error && (
        <div className={styles.noticeInfo} role="status">
          {syncInfoNotice}
        </div>
      )}

      {tileWarning && (
        <div className={styles.noticeWarn} role="status">
          <span>{tileWarning}</span>
        </div>
      )}

      {trajeto && !trajeto.disponivel && hasRenderableGeometry && (
        <div className={styles.noticeWarn} role="status">
          <span>
            <strong>Trajeto Cobli indisponível:</strong>{" "}
            {trajeto.mensagem ?? "Exibindo apenas os pontos de embarque registrados no mapa."}
          </span>
          {trajeto.status === "VEICULO_NAO_VINCULADO" && onNavigate && (
            <button
              type="button"
              className={styles.linkBtn}
              onClick={() => onNavigate("/rh/onibus/cadastros")}
            >
              Conferir placa em Cadastros → Ônibus
            </button>
          )}
        </div>
      )}

      {trajeto?.mensagem && trajeto.disponivel && (
        <div className={styles.noticeInfo} role="status">
          {trajeto.mensagem}
        </div>
      )}

      {loading && !trajeto ? (
        <div className={styles.placeholder} style={{ minHeight: Math.min(height, 220) }}>
          <p>Carregando trajeto real da Cobli...</p>
        </div>
      ) : hasRenderableGeometry ? (
        <>
          <div ref={mapHostRef} className={styles.mapCanvas} style={{ height: effectiveHeight }} />
          <div className={styles.legend}>
            <span>
              <i className={`${styles.legendDot} ${styles.legendRoute}`} /> Trajeto Cobli
            </span>
            <span>
              <i className={`${styles.legendDot} ${styles.legendStart}`} /> Início (A)
            </span>
            {!trajeto?.ao_vivo ? (
              <span>
                <i className={`${styles.legendDot} ${styles.legendEnd}`} /> Fim (B)
              </span>
            ) : (
              <span>
                <i className={`${styles.legendDot} ${styles.legendBus}`} /> Posição ao vivo
              </span>
            )}
            {(trajeto?.paradas_count ?? 0) > 0 && (
              <span>
                <i className={`${styles.legendDot} ${styles.legendStop}`} /> Paradas ({trajeto?.paradas_count})
              </span>
            )}
            {boardings.length > 0 && (
              <span>
                <i className={`${styles.legendDot} ${styles.legendBoard}`} /> Embarques ({boardings.length})
              </span>
            )}
          </div>
        </>
      ) : error && !trajeto ? (
        <div className={styles.placeholder}>
          <strong>Não foi possível carregar o trajeto Cobli</strong>
          <p>{error}</p>
          <button
            type="button"
            className={styles.actionBtn}
            disabled={loading}
            onClick={() => void fetchTrajeto(false, false)}
          >
            Tentar novamente
          </button>
        </div>
      ) : (
        <div className={styles.placeholder}>
          <strong>
            {trajeto?.status === "VEICULO_NAO_VINCULADO"
              ? "Ônibus ainda não vinculado à Cobli"
              : trajeto?.status === "NAO_CONFIGURADO"
                ? "Integração Cobli não configurada"
                : trajeto?.status === "ERRO_COBLI"
                  ? "Cobli indisponível no momento"
                  : "Sem pontos de trajeto registrados nesta janela"}
          </strong>
          <p>
            {trajeto?.mensagem ??
              "Assim que o rastreador Cobli enviar posições dentro do horário desta viagem, o trajeto real aparecerá no mapa."}
          </p>
          {trajeto?.status === "VEICULO_NAO_VINCULADO" && onNavigate && (
            <button
              type="button"
              className={styles.linkBtn}
              onClick={() => onNavigate("/rh/onibus/cadastros")}
            >
              Conferir placa em Cadastros → Ônibus
            </button>
          )}
        </div>
      )}
    </div>
  );
}
