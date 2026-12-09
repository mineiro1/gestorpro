import React, { useEffect, useState, useMemo, useRef, useCallback } from 'react';
import {
  APIProvider,
  Map as GoogleMap,
  AdvancedMarker,
  InfoWindow,
  useAdvancedMarkerRef,
  useMap,
  useApiLoadingStatus,
  APILoadingStatus,
} from '@vis.gl/react-google-maps';
import { useAuth } from '../contexts/AuthContext';
import { getApiUrl } from '../lib/apiConfig';
import {
  fleetRealtimeService,
  TechnicianTelemetry,
  TechnicianTrailPoint,
} from '../lib/fleetRealtime';
import type { TrackingMode } from '../lib/backgroundGeolocationService';
import {
  buildClientGeocodeSignature,
  CachedClientGeocode,
  geocodeClientsBatch,
  isCachedGeocodeValid,
  readLocalGeocodeCache,
} from '../lib/clientGeocoding';
import {
  Navigation,
  Radio,
  Clock,
  Layers,
  Car,
  Crosshair,
  Route as RouteIcon,
  MapPin,
  ExternalLink,
  Battery,
  BatteryCharging,
  RefreshCw,
  AlertTriangle,
  Satellite,
  Map as MapIcon,
  Mountain,
  Eye,
} from 'lucide-react';

const BUILD_GOOGLE_MAPS_API_KEY = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '').trim();
const GOOGLE_MAPS_ATTRIBUTION_IDS = ['gmp_mcp_codeassist_v1_aistudio'];
const DEFAULT_CENTER = { lat: -20.4697, lng: -54.6201 }; // Campo Grande - MS

export interface TechnicianMarkerData {
  id: string;
  name: string;
  email: string;
  role: string;
  lat: number;
  lng: number;
  speedKmH: number;
  heading: number | null;
  accuracy: number;
  status: 'deslocamento' | 'em_atendimento' | 'estacionado' | 'offline';
  currentClientName: string | null;
  trackingMode?: TrackingMode | string;
  simulated?: boolean;
  batteryLevel?: number | null;
  isCharging?: boolean | null;
  updatedAt: string;
  isLive: boolean;
}

interface ParsedClientPoint {
  id: string;
  name: string;
  address?: string;
  lat: number;
  lng: number;
}

function formatRelativeTime(isoString?: string, nowMs = Date.now()): string {
  if (!isoString) return 'Sem registro';
  const ts = new Date(isoString).getTime();
  if (Number.isNaN(ts)) return 'Sem registro';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 10) return 'Agora mesmo';
  if (diffSec < 60) return `Há ${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Há ${diffMin} min`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `Há ${diffHours}h`;
  return new Date(ts).toLocaleDateString('pt-BR');
}

function getTrackingModeLabel(mode?: string): string {
  switch (mode) {
    case 'native_android_headless':
      return 'Android Nativo Contínuo (2º Plano)';
    case 'native_os_background':
    case 'native_background':
      return 'OS Nativo · Economia Inteligente';
    case 'web_lightweight':
      return 'Navegador (Aba Ativa)';
    case 'web_keepalive':
    case 'web_foreground':
      return 'Navegador Web';
    default:
      return 'GPS Padrão';
  }
}

function computeTrailDistanceKm(points?: TechnicianTrailPoint[]): number {
  if (!points || points.length < 2) return 0;
  let meters = 0;
  const R = 6371000;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const dLat = ((b.lat - a.lat) * Math.PI) / 180;
    const dLng = ((b.lng - a.lng) * Math.PI) / 180;
    const lat1 = (a.lat * Math.PI) / 180;
    const lat2 = (b.lat * Math.PI) / 180;
    const h =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    const seg = 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
    if (Number.isFinite(seg) && seg >= 5 && seg < 50000) {
      meters += seg;
    }
  }
  return meters / 1000;
}

function parseClientCoords(client: any): { lat: number; lng: number; formattedAddress?: string } | null {
  if (!client) return null;
  const currentSignature = buildClientGeocodeSignature(client);

  if (client.lat && client.lng && !Number.isNaN(Number(client.lat)) && !Number.isNaN(Number(client.lng))) {
    return { lat: Number(client.lat), lng: Number(client.lng) };
  }
  if (
    client.latitude &&
    client.longitude &&
    !Number.isNaN(Number(client.latitude)) &&
    !Number.isNaN(Number(client.longitude))
  ) {
    return { lat: Number(client.latitude), lng: Number(client.longitude) };
  }
  if (client.location) {
    if (typeof client.location === 'object' && client.location.lat && client.location.lng) {
      const lat = parseFloat(client.location.lat);
      const lng = parseFloat(client.location.lng);
      if (!Number.isNaN(lat) && !Number.isNaN(lng)) {
        // Se houver assinatura de endereço gravada e o endereço mudou ou expirou (>29 dias), invalida para re-geocodificar
        if (client.location.addressSignature && currentSignature) {
          if (!isCachedGeocodeValid(client.location as CachedClientGeocode, currentSignature)) {
            return null;
          }
        }
        return {
          lat,
          lng,
          formattedAddress:
            typeof client.location.formattedAddress === 'string' ? client.location.formattedAddress : undefined,
        };
      }
    } else if (typeof client.location === 'string') {
      try {
        const parsed = JSON.parse(client.location);
        if (parsed && parsed.lat && parsed.lng) {
          const lat = parseFloat(parsed.lat);
          const lng = parseFloat(parsed.lng);
          if (!Number.isNaN(lat) && !Number.isNaN(lng)) {
            if (parsed.addressSignature && currentSignature) {
              if (!isCachedGeocodeValid(parsed as CachedClientGeocode, currentSignature)) {
                return null;
              }
            }
            return {
              lat,
              lng,
              formattedAddress: typeof parsed.formattedAddress === 'string' ? parsed.formattedAddress : undefined,
            };
          }
        }
      } catch {
        const parts = client.location.split(',');
        if (parts.length >= 2) {
          const lat = parseFloat(parts[0]);
          const lng = parseFloat(parts[1]);
          if (!Number.isNaN(lat) && !Number.isNaN(lng)) return { lat, lng };
        }
      }
    }
  }
  return null;
}

/**
 * Marcador avançado do técnico com ancoragem nativa do InfoWindow via useAdvancedMarkerRef
 */
function TechnicianAdvancedMarker({
  tech,
  dailyKm,
  isSelected,
  isFollowed,
  nowMs,
  onSelect,
  onClose,
  onToggleFollow,
}: {
  tech: TechnicianMarkerData;
  dailyKm: number;
  isSelected: boolean;
  isFollowed: boolean;
  nowMs: number;
  onSelect: () => void;
  onClose: () => void;
  onToggleFollow: () => void;
}) {
  const [markerRef, marker] = useAdvancedMarkerRef();
  const isWorking = tech.status === 'em_atendimento';
  const isStationary = tech.status === 'estacionado';
  const firstName = (tech.name || 'Técnico').trim().split(/\s+/)[0];

  const badgeColorClass = !tech.isLive
    ? 'bg-slate-500 border-white'
    : isWorking
    ? 'bg-amber-500 border-white'
    : isStationary
    ? 'bg-indigo-600 border-white'
    : 'bg-emerald-600 border-white';

  const pingColorClass = isWorking
    ? 'bg-amber-400'
    : isStationary
    ? 'bg-indigo-400'
    : 'bg-emerald-400';

  return (
    <>
      <AdvancedMarker
        ref={markerRef}
        position={{ lat: tech.lat, lng: tech.lng }}
        zIndex={isSelected || isFollowed ? 1000 : tech.isLive ? 500 : 200}
        onClick={onSelect}
        title={`${tech.name} — ${tech.isLive ? 'Ao vivo' : 'Offline'}`}
      >
        <div className="flex flex-col items-center select-none cursor-pointer group">
          <div className="relative flex items-center justify-center w-11 h-11">
            {tech.isLive && (
              <span
                className={`absolute inline-flex w-10 h-10 rounded-full ${pingColorClass} opacity-60 animate-ping`}
              />
            )}
            <div
              className={`relative flex items-center justify-center w-9 h-9 rounded-full ${badgeColorClass} text-white shadow-lg border-2 transition-transform group-hover:scale-110 ${
                isFollowed ? 'ring-4 ring-[#7C3AED]/50' : ''
              }`}
            >
              <Car size={16} strokeWidth={2.4} />
            </div>
            {tech.isLive && tech.speedKmH > 3 && (
              <span className="absolute -top-2 -right-3 bg-[#2E0B5C] text-white text-[9px] font-bold px-1.5 py-0.5 rounded shadow tabular-nums border border-white/80">
                {tech.speedKmH} km/h
              </span>
            )}
          </div>
          <div className="mt-0.5 px-2 py-0.5 rounded bg-slate-900/90 text-white text-[10px] font-semibold shadow-md whitespace-nowrap border border-white/20">
            {firstName}
          </div>
        </div>
      </AdvancedMarker>

      {isSelected && marker && (
        <InfoWindow anchor={marker} onCloseClick={onClose} maxWidth={280}>
          <div className="p-1 min-w-[225px] text-slate-800">
            <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-slate-200">
              <div className="min-w-0">
                <div className="font-bold text-slate-900 text-sm truncate">{tech.name}</div>
                <div className="text-[11px] text-slate-500">
                  {getTrackingModeLabel(tech.trackingMode)}
                </div>
              </div>
              <span
                className={`shrink-0 px-2 py-0.5 text-[10px] font-bold rounded flex items-center gap-1 ${
                  tech.isLive
                    ? 'bg-emerald-100 text-emerald-800'
                    : 'bg-slate-100 text-slate-600'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    tech.isLive ? 'bg-emerald-500' : 'bg-slate-400'
                  }`}
                />
                {tech.isLive ? 'Ao Vivo' : 'Sem sinal recente'}
              </span>
            </div>

            <div className="space-y-1.5 text-xs text-slate-600">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Atividade:</span>
                <span className="font-semibold text-slate-800">
                  {tech.status === 'em_atendimento'
                    ? 'Em Atendimento'
                    : tech.status === 'estacionado'
                    ? 'Estacionado'
                    : 'Em Deslocamento'}
                </span>
              </div>

              {tech.simulated && (
                <div className="bg-red-50 px-2 py-1.5 rounded border border-red-200 text-[11px] font-semibold text-red-800">
                  Atenção: localização simulada detectada neste aparelho.
                </div>
              )}

              {tech.currentClientName && (
                <div className="bg-purple-50 px-2 py-1.5 rounded border border-purple-200">
                  <span className="text-purple-700 text-[10px] font-semibold block">
                    Piscina Atual:
                  </span>
                  <span className="font-bold text-purple-950 text-xs block truncate">
                    {tech.currentClientName}
                  </span>
                </div>
              )}

              <div className="flex items-center justify-between">
                <span className="text-slate-400">Velocidade:</span>
                <span className="font-bold text-slate-900 tabular-nums">{tech.speedKmH} km/h</span>
              </div>

              {dailyKm > 0 && (
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">Percorrido hoje:</span>
                  <span className="font-bold text-[#6B21A8] tabular-nums">
                    {dailyKm.toFixed(1).replace('.', ',')} km
                  </span>
                </div>
              )}

              {tech.accuracy > 0 && (
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">Precisão GPS:</span>
                  <span className="font-semibold text-slate-700 tabular-nums">
                    ±{Math.round(tech.accuracy)} m
                  </span>
                </div>
              )}

              {typeof tech.batteryLevel === 'number' && (
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">Bateria:</span>
                  <span
                    className={`font-semibold tabular-nums inline-flex items-center gap-1 ${
                      tech.batteryLevel <= 20 ? 'text-red-600' : 'text-slate-700'
                    }`}
                  >
                    {tech.isCharging ? <BatteryCharging size={12} /> : <Battery size={12} />}
                    {tech.batteryLevel}%
                  </span>
                </div>
              )}

              <div className="flex items-center justify-between pt-1 border-t border-slate-100 text-[11px] text-slate-500">
                <span className="inline-flex items-center gap-1">
                  <Clock size={11} />
                  {formatRelativeTime(tech.updatedAt, nowMs)}
                </span>
                {tech.updatedAt && (
                  <span className="tabular-nums">
                    {new Date(tech.updatedAt).toLocaleTimeString('pt-BR', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5 pt-2">
                <button
                  type="button"
                  onClick={onToggleFollow}
                  className={`flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-bold transition-colors cursor-pointer ${
                    isFollowed
                      ? 'bg-[#6B21A8] text-white'
                      : 'bg-slate-100 text-slate-800 hover:bg-slate-200'
                  }`}
                >
                  <Eye size={12} />
                  {isFollowed ? 'Seguindo' : 'Seguir'}
                </button>
                <a
                  href={`https://www.google.com/maps/search/?api=1&query=${tech.lat},${tech.lng}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 hover:bg-emerald-100"
                >
                  <ExternalLink size={12} />
                  Abrir Maps
                </a>
              </div>
            </div>
          </div>
        </InfoWindow>
      )}
    </>
  );
}

/**
 * Marcador avançado dos clientes/piscinas com ancoragem nativa do InfoWindow
 */
function ClientAdvancedMarker({
  client,
  isHighlighted,
  isSelected,
  onSelect,
  onClose,
}: {
  client: ParsedClientPoint;
  isHighlighted: boolean;
  isSelected: boolean;
  onSelect: () => void;
  onClose: () => void;
}) {
  const [markerRef, marker] = useAdvancedMarkerRef();

  return (
    <>
      <AdvancedMarker
        ref={markerRef}
        position={{ lat: client.lat, lng: client.lng }}
        zIndex={isHighlighted || isSelected ? 800 : 100}
        onClick={onSelect}
        title={client.name}
      >
        <div className="relative flex items-center justify-center cursor-pointer group">
          {isHighlighted && (
            <span className="absolute inline-flex w-9 h-9 rounded-full bg-[#7C3AED] opacity-60 animate-ping" />
          )}
          <div
            className={`relative flex items-center justify-center rounded-full border-2 border-white shadow-md transition-transform group-hover:scale-110 ${
              isHighlighted
                ? 'w-8 h-8 bg-[#6B21A8] text-white'
                : 'w-6 h-6 bg-[#581C87]/90 text-white'
            }`}
          >
            <MapPin size={isHighlighted ? 15 : 12} />
          </div>
        </div>
      </AdvancedMarker>

      {isSelected && marker && (
        <InfoWindow anchor={marker} onCloseClick={onClose} maxWidth={250}>
          <div className="p-1 text-slate-800">
            <div className="font-bold text-slate-900 text-sm">{client.name}</div>
            {client.address && (
              <div className="text-xs text-slate-500 mt-0.5 leading-snug">{client.address}</div>
            )}
            <div className="mt-2 flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold text-purple-800 bg-purple-50 border border-purple-200 px-2 py-0.5 rounded">
                Piscina da Rota
              </span>
              <a
                href={`https://www.google.com/maps/dir/?api=1&destination=${client.lat},${client.lng}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:underline"
              >
                <ExternalLink size={11} />
                Rota
              </a>
            </div>
          </div>
        </InfoWindow>
      )}
    </>
  );
}

/**
 * Controlador imperativo interno do Google Maps (Trânsito ao vivo, Polylines de Rastro GPS,
 * Enquadramento automático e Câmera Seguindo Técnico) utilizando estritamente useRef.
 */
function FleetMapController({
  showTraffic,
  showTrails,
  trailsByUser,
  technicians,
  clients,
  focusTarget,
  fitTrigger,
  followedTechId,
}: {
  showTraffic: boolean;
  showTrails: boolean;
  trailsByUser: Record<string, TechnicianTrailPoint[]>;
  technicians: TechnicianMarkerData[];
  clients: ParsedClientPoint[];
  focusTarget: { lat: number; lng: number; zoom: number; nonce: number } | null;
  fitTrigger: number;
  followedTechId: string | null;
}) {
  const map = useMap();
  const trafficLayerRef = useRef<google.maps.TrafficLayer | null>(null);
  const polylinesRef = useRef<Record<string, google.maps.Polyline>>({});
  const hasAutoFittedRef = useRef(false);

  // 1. Camada de Trânsito ao Vivo do Google Maps
  useEffect(() => {
    if (!map) return;
    if (showTraffic) {
      if (!trafficLayerRef.current) {
        trafficLayerRef.current = new google.maps.TrafficLayer();
      }
      trafficLayerRef.current.setMap(map);
    } else if (trafficLayerRef.current) {
      trafficLayerRef.current.setMap(null);
    }

    return () => {
      if (trafficLayerRef.current) {
        trafficLayerRef.current.setMap(null);
      }
    };
  }, [map, showTraffic]);

  // 2. Polylines de rastro GPS do dia por técnico (armazenadas em useRef)
  const trailSignature = useMemo(() => {
    if (!showTrails) return 'off';
    return Object.entries(trailsByUser)
      .map(([uid, pts]) => `${uid}:${pts.length}:${pts[pts.length - 1]?.at || ''}`)
      .sort()
      .join('|');
  }, [showTrails, trailsByUser]);

  useEffect(() => {
    if (!map) return;

    // Remove polylines obsoletas
    const currentLines = polylinesRef.current;
    Object.keys(currentLines).forEach((uid) => {
      if (!showTrails || !trailsByUser[uid] || trailsByUser[uid].length < 2) {
        currentLines[uid].setMap(null);
        delete currentLines[uid];
      }
    });

    if (showTrails) {
      const palette = ['#6B21A8', '#059669', '#D97706', '#2563EB', '#DB2777'];
      Object.entries(trailsByUser).forEach(([uid, points], idx) => {
        if (!points || points.length < 2) return;
        const path = points.map((p) => ({ lat: p.lat, lng: p.lng }));
        const color = palette[idx % palette.length];

        const arrowSymbol: google.maps.Symbol = {
          path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW,
          scale: 2.6,
          strokeColor: '#FFFFFF',
          strokeWeight: 1,
          fillColor: color,
          fillOpacity: 1,
        };

        if (currentLines[uid]) {
          currentLines[uid].setPath(path);
          currentLines[uid].setMap(map);
        } else {
          currentLines[uid] = new google.maps.Polyline({
            path,
            geodesic: true,
            strokeColor: color,
            strokeOpacity: 0.9,
            strokeWeight: 4,
            icons: [
              {
                icon: arrowSymbol,
                offset: '24px',
                repeat: '90px',
              },
            ],
            map,
          });
        }
      });
    }
  }, [map, showTrails, trailSignature, trailsByUser]);

  useEffect(() => {
    return () => {
      Object.values(polylinesRef.current).forEach((line) => line.setMap(null));
      polylinesRef.current = {};
    };
  }, []);

  // 3. Foco sob demanda em técnico ou cliente
  const focusLat = focusTarget?.lat ?? null;
  const focusLng = focusTarget?.lng ?? null;
  const focusZoom = focusTarget?.zoom ?? 16;
  const focusNonce = focusTarget?.nonce ?? 0;

  useEffect(() => {
    if (!map || focusLat === null || focusLng === null || focusNonce === 0) return;
    map.panTo({ lat: focusLat, lng: focusLng });
    map.setZoom(focusZoom);
  }, [map, focusLat, focusLng, focusZoom, focusNonce]);

  // 4. Modo "Seguir Técnico" em tempo real
  const followedTech = useMemo(
    () => (followedTechId ? technicians.find((t) => t.id === followedTechId) || null : null),
    [followedTechId, technicians]
  );
  const followedLat = followedTech?.lat ?? null;
  const followedLng = followedTech?.lng ?? null;

  useEffect(() => {
    if (!map || followedLat === null || followedLng === null) return;
    map.panTo({ lat: followedLat, lng: followedLng });
    const currentZoom = map.getZoom() || 12;
    if (currentZoom < 15) {
      map.setZoom(16);
    }
  }, [map, followedLat, followedLng]);

  // 5. Enquadramento automático inicial + botão "Enquadrar Frota"
  const totalPointsCount = technicians.length + clients.length;
  useEffect(() => {
    if (!map || totalPointsCount === 0) return;
    if (fitTrigger === 0 && hasAutoFittedRef.current) return;

    const bounds = new google.maps.LatLngBounds();
    let added = 0;

    technicians.forEach((t) => {
      bounds.extend({ lat: t.lat, lng: t.lng });
      added++;
    });
    clients.forEach((c) => {
      bounds.extend({ lat: c.lat, lng: c.lng });
      added++;
    });

    if (added === 1) {
      const single = technicians[0] || clients[0];
      map.panTo({ lat: single.lat, lng: single.lng });
      map.setZoom(15);
    } else if (added > 1) {
      map.fitBounds(bounds, { top: 48, right: 48, bottom: 48, left: 48 });
    }
    hasAutoFittedRef.current = true;
  }, [map, fitTrigger, totalPointsCount, technicians, clients]);

  return null;
}

function GoogleMapsStatusOverlay() {
  const status = useApiLoadingStatus();

  if (status === APILoadingStatus.LOADING || status === APILoadingStatus.NOT_LOADED) {
    return (
      <div className="absolute inset-0 z-10 bg-slate-100/80 dark:bg-[#130E20]/80 backdrop-blur-xs flex items-center justify-center">
        <div className="flex items-center gap-2.5 px-4 py-2.5 rounded-xl bg-white dark:bg-[#1F1733] border border-[#E6E2F0] dark:border-[#2E2447] shadow-md text-xs font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
          <RefreshCw size={15} className="animate-spin text-[#6B21A8]" />
          Carregando Google Maps...
        </div>
      </div>
    );
  }

  if (status === APILoadingStatus.FAILED || status === APILoadingStatus.AUTH_FAILURE) {
    return (
      <div className="absolute inset-0 z-10 bg-amber-50/95 dark:bg-[#1A1429]/95 flex flex-col items-center justify-center p-6 text-center">
        <AlertTriangle size={28} className="text-amber-600 mb-2" />
        <p className="text-sm font-bold text-slate-900 dark:text-white">
          Não foi possível carregar o Google Maps no momento
        </p>
        <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 max-w-md">
          Verifique a conexão com a internet ou o limite diário da chave do Google Maps Platform.
        </p>
      </div>
    );
  }

  return null;
}

export default function EmployeeMap({
  clients = [],
  highlightedClientId = null,
}: {
  clients?: Array<any>;
  highlightedClientId?: string | null;
} = {}) {
  const { userProfile, isAdmin, isManager } = useAuth();
  const [liveTechnicians, setLiveTechnicians] = useState<Record<string, TechnicianTelemetry>>({});
  const [httpTechnicians, setHttpTechnicians] = useState<Record<string, any>>({});
  const [trailsByUser, setTrailsByUser] = useState<Record<string, TechnicianTrailPoint[]>>({});
  const [mapType, setMapType] = useState<'roadmap' | 'hybrid' | 'terrain'>('roadmap');
  const [showTraffic, setShowTraffic] = useState(true);
  const [showTrails, setShowTrails] = useState(true);
  const [selectedTechId, setSelectedTechId] = useState<string | null>(null);
  const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
  const [followedTechId, setFollowedTechId] = useState<string | null>(null);
  const [focusTarget, setFocusTarget] = useState<{
    lat: number;
    lng: number;
    zoom: number;
    nonce: number;
  } | null>(null);
  const [fitTrigger, setFitTrigger] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [mapsApiKey, setMapsApiKey] = useState<string>(BUILD_GOOGLE_MAPS_API_KEY);
  const [isLoadingMapsConfig, setIsLoadingMapsConfig] = useState<boolean>(!BUILD_GOOGLE_MAPS_API_KEY);
  const [geocodedByClient, setGeocodedByClient] = useState<Record<string, CachedClientGeocode>>(() =>
    readLocalGeocodeCache()
  );
  const [isGeocodingClients, setIsGeocodingClients] = useState(false);
  const [geocodeErrorNotice, setGeocodeErrorNotice] = useState<string | null>(null);
  const attemptedGeocodeKeysRef = useRef<Set<string>>(new Set());

  const companyAdminId = isAdmin ? userProfile?.uid : userProfile?.adminId || userProfile?.uid;

  useEffect(() => {
    if (BUILD_GOOGLE_MAPS_API_KEY) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(getApiUrl('/api/config/public'), { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          const runtimeKey = typeof data?.googleMapsApiKey === 'string' ? data.googleMapsApiKey.trim() : '';
          if (!cancelled && runtimeKey) {
            setMapsApiKey(runtimeKey);
          }
        }
      } catch {
        // Ignora erro de rede; exibe aviso padrão abaixo
      } finally {
        if (!cancelled) setIsLoadingMapsConfig(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Relógio leve de 5s para manter os tempos relativos ("Há 12s") sempre atualizados
  useEffect(() => {
    const tick = setInterval(() => setNowMs(Date.now()), 5000);
    return () => clearInterval(tick);
  }, []);

  const fetchTelemetry = useCallback(
    async (manual = false) => {
      if (!companyAdminId || (!isAdmin && !isManager)) return;
      if (manual) setIsRefreshing(true);
      try {
        const url = getApiUrl(`/api/fleet/telemetry?adminId=${encodeURIComponent(companyAdminId)}`);
        const res = await fetch(url);
        if (!res.ok) return;
        const data = await res.json();
        if (data?.success && data.telemetry) {
          setHttpTechnicians(data.telemetry);
        }
        if (data?.success && data.trails) {
          setTrailsByUser(data.trails);
        }
      } catch {
        // Silencioso para não poluir a tela durante oscilações de rede
      } finally {
        if (manual) {
          setTimeout(() => setIsRefreshing(false), 300);
        }
      }
    },
    [companyAdminId, isAdmin, isManager]
  );

  // 1. Sincronização HTTP contínua (recebe atualizações mesmo quando WebSocket dorme em 2º plano)
  useEffect(() => {
    if (!companyAdminId || (!isAdmin && !isManager)) return;
    fetchTelemetry(false);
    const interval = setInterval(() => fetchTelemetry(false), 5000);
    return () => clearInterval(interval);
  }, [companyAdminId, isAdmin, isManager, fetchTelemetry]);

  // 2. Assinatura do Canal Realtime Presence (atualização instantânea em milissegundos)
  useEffect(() => {
    if (!companyAdminId || (!isAdmin && !isManager)) return;

    fleetRealtimeService.initChannel(companyAdminId, userProfile?.uid);

    const unsubscribe = fleetRealtimeService.subscribeListener((activeMap) => {
      setLiveTechnicians({ ...activeMap });
    });

    return () => {
      unsubscribe();
      fleetRealtimeService.releaseSubscription();
    };
  }, [companyAdminId, isAdmin, isManager, userProfile?.uid]);

  // 3. Mescla técnicos combinando HTTP contínuo + WebSocket Presence
  const combinedTechnicians = useMemo<TechnicianMarkerData[]>(() => {
    const mapByUser: Record<string, TechnicianMarkerData> = {};

    Object.values(httpTechnicians).forEach((hTech: any) => {
      if (!hTech || typeof hTech.lat !== 'number' || typeof hTech.lng !== 'number') return;
      const updatedMs = hTech.updatedAt ? new Date(hTech.updatedAt).getTime() : 0;
      const isRecent = updatedMs > 0 && nowMs - updatedMs < 300000; // Ativo nos últimos 5 min

      mapByUser[hTech.userId] = {
        id: hTech.userId,
        name: hTech.name || 'Colaborador',
        email: hTech.email || '',
        role: hTech.role || 'employee',
        lat: hTech.lat,
        lng: hTech.lng,
        speedKmH: Number(hTech.speedKmH || 0),
        heading: hTech.heading ?? null,
        accuracy: Number(hTech.accuracy || 0),
        status:
          hTech.status === 'em_atendimento'
            ? 'em_atendimento'
            : hTech.status === 'estacionado'
            ? 'estacionado'
            : 'deslocamento',
        currentClientName: hTech.currentClientName || null,
        trackingMode: hTech.trackingMode,
        simulated: Boolean(hTech.simulated),
        batteryLevel: hTech.batteryLevel ?? null,
        isCharging: hTech.isCharging ?? null,
        updatedAt: hTech.updatedAt || '',
        isLive: isRecent,
      };
    });

    Object.values(liveTechnicians).forEach((tel) => {
      if (!tel || typeof tel.lat !== 'number' || typeof tel.lng !== 'number') return;
      const existing = mapByUser[tel.userId];
      const wsTime = tel.updatedAt ? new Date(tel.updatedAt).getTime() : 0;
      const httpTime = existing?.updatedAt ? new Date(existing.updatedAt).getTime() : 0;

      if (!existing || wsTime >= httpTime) {
        mapByUser[tel.userId] = {
          id: tel.userId,
          name: tel.name || 'Colaborador',
          email: tel.email || '',
          role: tel.role || 'employee',
          lat: tel.lat,
          lng: tel.lng,
          speedKmH: Number(tel.speedKmH || 0),
          heading: tel.heading ?? null,
          accuracy: Number(tel.accuracy || 0),
          status:
            tel.status === 'em_atendimento'
              ? 'em_atendimento'
              : tel.status === 'estacionado'
              ? 'estacionado'
              : 'deslocamento',
          currentClientName: tel.currentClientName || null,
          trackingMode: tel.trackingMode || existing?.trackingMode,
          simulated: Boolean(tel.simulated ?? existing?.simulated),
          batteryLevel: tel.batteryLevel ?? existing?.batteryLevel ?? null,
          isCharging: tel.isCharging ?? existing?.isCharging ?? null,
          updatedAt: tel.updatedAt || '',
          isLive: true,
        };
      }
    });

    return Object.values(mapByUser).sort((a, b) => {
      if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
      const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
      const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
      return tb - ta;
    });
  }, [liveTechnicians, httpTechnicians, nowMs]);

  const syncClientsGeocoding = useCallback(
    async (forceRefresh = false, retryFailed = false) => {
      if (!clients || clients.length === 0) return;
      if (forceRefresh || retryFailed) {
        attemptedGeocodeKeysRef.current.clear();
      }

      const localCache = readLocalGeocodeCache();
      const missingOrChanged = clients.filter((c) => {
        if (!c?.id) return false;
        const clientId = String(c.id);
        const sig = buildClientGeocodeSignature(c);
        if (!sig) return false;

        const attemptKey = `${clientId}::${sig}`;
        if (!forceRefresh && attemptedGeocodeKeysRef.current.has(attemptKey)) {
          return false;
        }

        if (!forceRefresh) {
          const cachedState = geocodedByClient[clientId] || localCache[clientId];
          if (isCachedGeocodeValid(cachedState, sig)) {
            return false;
          }
          if (parseClientCoords(c)) {
            return false;
          }
        }
        return true;
      });

      if (missingOrChanged.length === 0) return;

      missingOrChanged.forEach((c) => {
        const sig = buildClientGeocodeSignature(c);
        if (sig) attemptedGeocodeKeysRef.current.add(`${String(c.id)}::${sig}`);
      });

      setIsGeocodingClients(true);
      setGeocodeErrorNotice(null);
      try {
        const { results, errorCode, errorMessage } = await geocodeClientsBatch(missingOrChanged, {
          forceRefresh,
        });

        if (Object.keys(results).length > 0) {
          setGeocodedByClient((prev) => ({ ...prev, ...results }));
          setFitTrigger((v) => v + 1);
        }

        if (errorCode === 'GEOCODING_API_DENIED') {
          setGeocodeErrorNotice(
            'Não foi possível localizar os endereços automaticamente: habilite a "Geocoding API" na sua chave do Google Cloud Console.'
          );
        } else if (errorCode === 'OVER_QUERY_LIMIT') {
          setGeocodeErrorNotice(
            'Limite temporário de consultas da API de localização atingido. Clique em Atualizar para tentar novamente.'
          );
        } else if (errorCode && errorMessage && Object.keys(results).length === 0) {
          setGeocodeErrorNotice(errorMessage);
        }
      } catch {
        // Permite tentar novamente no próximo clique em Atualizar
        missingOrChanged.forEach((c) => {
          const sig = buildClientGeocodeSignature(c);
          if (sig) attemptedGeocodeKeysRef.current.delete(`${String(c.id)}::${sig}`);
        });
      } finally {
        setIsGeocodingClients(false);
      }
    },
    [clients, geocodedByClient]
  );

  // Geocodifica automaticamente endereços sem coordenadas ou alterados
  useEffect(() => {
    if (!clients || clients.length === 0) return;
    syncClientsGeocoding(false);
  }, [clients, syncClientsGeocoding]);

  const activeClients = useMemo<ParsedClientPoint[]>(() => {
    return clients
      .map((c) => {
        const clientId = String(c.id);
        const sig = buildClientGeocodeSignature(c);
        const cached = geocodedByClient[clientId];

        if (cached && sig && isCachedGeocodeValid(cached, sig)) {
          return {
            id: clientId,
            name: c.name || 'Cliente',
            address: c.address || cached.formattedAddress || '',
            lat: cached.lat,
            lng: cached.lng,
          };
        }

        const coords = parseClientCoords(c);
        return coords
          ? {
              id: clientId,
              name: c.name || 'Cliente',
              address: c.address || coords.formattedAddress || '',
              lat: coords.lat,
              lng: coords.lng,
            }
          : null;
      })
      .filter(Boolean) as ParsedClientPoint[];
  }, [clients, geocodedByClient]);

  // Centraliza no cliente quando destacado pela página de Rotas
  useEffect(() => {
    if (!highlightedClientId) return;
    const client = activeClients.find((c) => c.id === highlightedClientId);
    if (client) {
      setFollowedTechId(null);
      setSelectedTechId(null);
      setSelectedClientId(client.id);
      setFocusTarget({ lat: client.lat, lng: client.lng, zoom: 17, nonce: Date.now() });
    }
  }, [highlightedClientId, activeClients]);

  const onlineCount = useMemo(
    () => combinedTechnicians.filter((t) => t.isLive).length,
    [combinedTechnicians]
  );

  const initialCenter = useMemo(() => {
    if (combinedTechnicians.length > 0) {
      return { lat: combinedTechnicians[0].lat, lng: combinedTechnicians[0].lng };
    }
    if (activeClients.length > 0) {
      return { lat: activeClients[0].lat, lng: activeClients[0].lng };
    }
    return DEFAULT_CENTER;
  }, [combinedTechnicians.length > 0, activeClients.length > 0]);

  const handleFocusTechnician = (tech: TechnicianMarkerData) => {
    setSelectedClientId(null);
    setSelectedTechId(tech.id);
    setFocusTarget({ lat: tech.lat, lng: tech.lng, zoom: 17, nonce: Date.now() });
  };

  return (
    <div className="bg-white dark:bg-[#1A1429] rounded-2xl shadow-[0_1px_3px_rgba(46,11,92,0.06)] border border-[#E6E2F0] dark:border-[#2E2447] p-5 sm:p-6 mt-8">
      {/* Cabeçalho Operacional da Frota */}
      <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4 mb-4">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shadow-xs shrink-0">
            <Navigation size={21} />
          </div>
          <div>
            <div className="flex items-center gap-2.5 flex-wrap">
              <h2 className="text-lg sm:text-xl font-bold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight">
                Rastreamento da Frota em Tempo Real
              </h2>
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                Google Maps Ao Vivo
              </span>
            </div>
            <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-0.5">
              Atualização contínua via GPS, trânsito ao vivo e histórico do trajeto diário dos colaboradores.
            </p>
          </div>
        </div>

        {/* Resumo numérico + Botões de Controle do Mapa */}
        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 text-xs font-semibold border border-emerald-200 dark:border-emerald-800/60 tabular-nums">
            <Radio size={13} className="text-emerald-600 dark:text-emerald-400 animate-pulse" />
            {onlineCount} online agora
          </div>

          <div
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#F5F4F9] dark:bg-[#241B38] text-[#4B4463] dark:text-[#C4B8DC] text-xs font-semibold border border-[#E6E2F0] dark:border-[#342850] tabular-nums"
            title="Piscinas localizadas automaticamente no mapa a partir do endereço cadastrado."
          >
            {isGeocodingClients ? (
              <RefreshCw size={13} className="animate-spin text-[#6B21A8] dark:text-purple-400" />
            ) : (
              <MapPin size={13} className="text-[#6B21A8] dark:text-purple-400" />
            )}
            {isGeocodingClients
              ? `Localizando (${activeClients.length}/${clients.length})...`
              : `${activeClients.length}/${clients.length} piscinas`}
          </div>

          <button
            type="button"
            onClick={() => {
              fetchTelemetry(true);
              syncClientsGeocoding(false, true);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-[#241B38] hover:bg-slate-50 dark:hover:bg-[#2E2346] text-[#1E1B2E] dark:text-[#F4F1FA] text-xs font-semibold border border-[#E6E2F0] dark:border-[#342850] transition-colors cursor-pointer"
            title="Atualizar posição da frota e sincronizar endereços no mapa"
          >
            <RefreshCw size={13} className={(isRefreshing || isGeocodingClients) ? 'animate-spin text-[#6B21A8]' : ''} />
            Atualizar
          </button>
        </div>
      </div>

      {geocodeErrorNotice && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-amber-200 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
          <AlertTriangle size={15} className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
          <span>{geocodeErrorNotice}</span>
        </div>
      )}

      {/* Barra de Ferramentas do Google Maps (Camadas, Trânsito, Rastro e Enquadramento) */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-[#E6E2F0] dark:border-[#2E2447]">
        <div className="inline-flex items-center rounded-lg border border-[#E6E2F0] dark:border-[#342850] bg-[#F5F4F9] dark:bg-[#130E20] p-0.5">
          <button
            type="button"
            onClick={() => setMapType('roadmap')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
              mapType === 'roadmap'
                ? 'bg-white dark:bg-[#6B21A8] text-[#1E1B2E] dark:text-white shadow-xs'
                : 'text-[#6B6782] dark:text-[#A89EC0] hover:text-[#1E1B2E] dark:hover:text-white'
            }`}
          >
            <MapIcon size={13} />
            Mapa
          </button>
          <button
            type="button"
            onClick={() => setMapType('hybrid')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
              mapType === 'hybrid'
                ? 'bg-white dark:bg-[#6B21A8] text-[#1E1B2E] dark:text-white shadow-xs'
                : 'text-[#6B6782] dark:text-[#A89EC0] hover:text-[#1E1B2E] dark:hover:text-white'
            }`}
          >
            <Satellite size={13} />
            Satélite
          </button>
          <button
            type="button"
            onClick={() => setMapType('terrain')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
              mapType === 'terrain'
                ? 'bg-white dark:bg-[#6B21A8] text-[#1E1B2E] dark:text-white shadow-xs'
                : 'text-[#6B6782] dark:text-[#A89EC0] hover:text-[#1E1B2E] dark:hover:text-white'
            }`}
          >
            <Mountain size={13} />
            Relevo
          </button>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setShowTraffic((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
              showTraffic
                ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60'
                : 'bg-white dark:bg-[#241B38] text-[#6B6782] dark:text-[#A89EC0] border-[#E6E2F0] dark:border-[#342850]'
            }`}
          >
            <Layers size={13} />
            Trânsito
          </button>

          <button
            type="button"
            onClick={() => setShowTrails((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
              showTrails
                ? 'bg-[#F3E8FF] dark:bg-purple-950/50 text-[#6B21A8] dark:text-purple-300 border-[#E9D5FF] dark:border-purple-800/60'
                : 'bg-white dark:bg-[#241B38] text-[#6B6782] dark:text-[#A89EC0] border-[#E6E2F0] dark:border-[#342850]'
            }`}
          >
            <RouteIcon size={13} />
            Rastro do Dia
          </button>

          <button
            type="button"
            onClick={() => {
              setFollowedTechId(null);
              setFitTrigger((n) => n + 1);
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-[#241B38] hover:bg-slate-50 dark:hover:bg-[#2E2346] text-[#1E1B2E] dark:text-[#F4F1FA] border border-[#E6E2F0] dark:border-[#342850] transition-colors cursor-pointer"
          >
            <Crosshair size={13} />
            Enquadrar Frota
          </button>
        </div>
      </div>

      {/* Lista rápida de técnicos com foco e modo Seguir */}
      {combinedTechnicians.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-3 mb-3 scrollbar-thin">
          <span className="text-[11px] font-bold text-[#6B6782] dark:text-[#A89EC0] uppercase tracking-wider shrink-0 mr-1">
            Equipe:
          </span>
          {combinedTechnicians.map((t) => {
            const isFollowingThis = followedTechId === t.id;
            const techKm = computeTrailDistanceKm(trailsByUser[t.id]);
            return (
              <div
                key={`focus-${t.id}`}
                className={`shrink-0 inline-flex items-center rounded-lg border transition-all ${
                  isFollowingThis
                    ? 'bg-[#6B21A8] text-white border-[#6B21A8] shadow-xs'
                    : t.isLive
                    ? t.status === 'em_atendimento'
                      ? 'bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 border-amber-200 dark:border-amber-800/50'
                      : 'bg-emerald-50 dark:bg-emerald-950/30 text-emerald-900 dark:text-emerald-200 border-emerald-200 dark:border-emerald-800/50'
                    : 'bg-slate-50 dark:bg-[#241B38] text-slate-600 dark:text-slate-300 border-slate-200 dark:border-[#342850]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => handleFocusTechnician(t)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold cursor-pointer"
                >
                  <span
                    className={`w-2 h-2 rounded-full ${
                      t.isLive
                        ? t.status === 'em_atendimento'
                          ? 'bg-amber-500 animate-pulse'
                          : 'bg-emerald-500 animate-pulse'
                        : 'bg-slate-400'
                    }`}
                  />
                  <span>{t.name}</span>
                  {t.isLive && t.speedKmH > 0 && (
                    <span className="text-[10px] opacity-80 font-bold tabular-nums">
                      {t.speedKmH} km/h
                    </span>
                  )}
                  {techKm >= 0.1 && (
                    <span className="text-[10px] opacity-80 font-semibold tabular-nums">
                      • {techKm.toFixed(1).replace('.', ',')} km
                    </span>
                  )}
                  <span className="text-[10px] opacity-70 tabular-nums">
                    • {formatRelativeTime(t.updatedAt, nowMs)}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (isFollowingThis) {
                      setFollowedTechId(null);
                    } else {
                      setFollowedTechId(t.id);
                      handleFocusTechnician(t);
                    }
                  }}
                  title={isFollowingThis ? 'Parar de seguir este técnico' : 'Seguir técnico automaticamente no mapa'}
                  className={`px-2 py-1.5 border-l text-[10px] font-bold uppercase tracking-wider cursor-pointer rounded-r-lg transition-colors ${
                    isFollowingThis
                      ? 'border-white/25 hover:bg-white/15'
                      : 'border-black/10 dark:border-white/10 hover:bg-black/5 dark:hover:bg-white/10'
                  }`}
                >
                  {isFollowingThis ? 'Seguindo' : 'Seguir'}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Container do Google Maps com altura explícita (CF2) */}
      {isLoadingMapsConfig ? (
        <div className="h-[500px] sm:h-[560px] w-full rounded-xl border border-[#E6E2F0] dark:border-[#2E2447] bg-slate-100 dark:bg-[#130E20] flex items-center justify-center">
          <div className="flex items-center gap-2.5 px-4 py-2.5 rounded-xl bg-white dark:bg-[#1F1733] border border-[#E6E2F0] dark:border-[#2E2447] shadow-sm text-xs font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
            <RefreshCw size={15} className="animate-spin text-[#6B21A8]" />
            Carregando configuração do Google Maps...
          </div>
        </div>
      ) : !mapsApiKey ? (
        <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/50 rounded-xl p-6 text-center text-amber-900 dark:text-amber-200 text-sm">
          Chave do Google Maps ainda não configurada no servidor (`VITE_GOOGLE_MAPS_API_KEY`).
        </div>
      ) : (
        <div className="relative h-[500px] sm:h-[560px] w-full rounded-xl overflow-hidden border border-[#E6E2F0] dark:border-[#2E2447] shadow-inner bg-slate-100 dark:bg-[#130E20]">
          <APIProvider
            apiKey={mapsApiKey}
            language="pt-BR"
            region="BR"
            libraries={['marker']}
          >
            <GoogleMapsStatusOverlay />

            <GoogleMap
              mapId="DEMO_MAP_ID"
              defaultCenter={initialCenter}
              defaultZoom={12}
              mapTypeId={mapType}
              gestureHandling="greedy"
              streetViewControl={true}
              fullscreenControl={true}
              mapTypeControl={false}
              internalUsageAttributionIds={GOOGLE_MAPS_ATTRIBUTION_IDS}
              style={{ width: '100%', height: '100%' }}
              onClick={() => {
                setSelectedTechId(null);
                setSelectedClientId(null);
              }}
            >
              <FleetMapController
                showTraffic={showTraffic}
                showTrails={showTrails}
                trailsByUser={trailsByUser}
                technicians={combinedTechnicians}
                clients={activeClients}
                focusTarget={focusTarget}
                fitTrigger={fitTrigger}
                followedTechId={followedTechId}
              />

              {/* Marcadores Avançados dos Técnicos */}
              {combinedTechnicians.map((tech) => (
                <TechnicianAdvancedMarker
                  key={`tech-${tech.id}`}
                  tech={tech}
                  dailyKm={computeTrailDistanceKm(trailsByUser[tech.id])}
                  isSelected={selectedTechId === tech.id}
                  isFollowed={followedTechId === tech.id}
                  nowMs={nowMs}
                  onSelect={() => {
                    setSelectedClientId(null);
                    setSelectedTechId(tech.id);
                  }}
                  onClose={() => setSelectedTechId(null)}
                  onToggleFollow={() =>
                    setFollowedTechId((curr) => (curr === tech.id ? null : tech.id))
                  }
                />
              ))}

              {/* Marcadores Avançados das Piscinas / Clientes */}
              {activeClients.map((client) => (
                <ClientAdvancedMarker
                  key={`client-${client.id}`}
                  client={client}
                  isHighlighted={highlightedClientId === client.id}
                  isSelected={selectedClientId === client.id}
                  onSelect={() => {
                    setSelectedTechId(null);
                    setSelectedClientId(client.id);
                  }}
                  onClose={() => setSelectedClientId(null)}
                />
              ))}
            </GoogleMap>
          </APIProvider>
        </div>
      )}

      {/* Nota prática de operação em segundo plano para a equipe */}
      <div className="mt-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] text-[#6B6782] dark:text-[#A89EC0]">
        <span>
          O serviço nativo Android mantém o trajeto e a posição ativos mesmo em segundo plano ou fora dos apps recentes (notificação discreta{' '}
          <strong className="text-[#1E1B2E] dark:text-[#F4F1FA]">&ldquo;RS Piscinas · Ativo&rdquo;</strong>). No aparelho do colaborador, mantenha localização em{' '}
          <strong className="text-[#1E1B2E] dark:text-[#F4F1FA]">&ldquo;Permitir o tempo todo&rdquo;</strong> e bateria em{' '}
          <strong className="text-[#1E1B2E] dark:text-[#F4F1FA]">&ldquo;Sem restrições&rdquo;</strong>.
        </span>
        {followedTechId && (
          <button
            type="button"
            onClick={() => setFollowedTechId(null)}
            className="shrink-0 text-xs font-bold text-[#6B21A8] dark:text-purple-400 hover:underline cursor-pointer"
          >
            Soltar câmera
          </button>
        )}
      </div>
    </div>
  );
}
