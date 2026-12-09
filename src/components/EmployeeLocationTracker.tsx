import { useEffect, useRef } from 'react';
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { supabase } from '../lib/supabase';
import { getApiUrl } from '../lib/apiConfig';
import { useAuth } from '../contexts/AuthContext';
import { fleetRealtimeService, TechnicianTelemetry } from '../lib/fleetRealtime';
import {
  nativeBackgroundGeolocation,
  calculateDistanceMeters,
  GeoPoint,
} from '../lib/backgroundGeolocationService';
import {
  isPersistentAndroidPluginAvailable,
  startPersistentAndroidTracking,
  updatePersistentAndroidContext,
  requestPersistentAndroidBackgroundPermission,
} from '../lib/persistentLocationPlugin';

export { type TechnicianTelemetry } from '../lib/fleetRealtime';

const PENDING_QUEUE_STORAGE_KEY = 'rs_fleet_pending_points_v1';
const MAX_PENDING_POINTS = 60;

// Perfil equilibrado de economia de bateria:
// - Em deslocamento (>= 20m): envia a cada >= 8 segundos
// - Estacionado (< 20m): reduz para heartbeat leve a cada 45 segundos
const MOVING_MIN_INTERVAL_MS = 8_000;
const STATIONARY_HEARTBEAT_MS = 45_000;
const SIGNIFICANT_DISPLACEMENT_METERS = 20;

interface PendingTrailPoint {
  lat: number;
  lng: number;
  speedKmH: number;
  heading: number | null;
  accuracy: number;
  at: string;
}

function readPendingQueue(): PendingTrailPoint[] {
  try {
    const raw = localStorage.getItem(PENDING_QUEUE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writePendingQueue(items: PendingTrailPoint[]) {
  try {
    localStorage.setItem(PENDING_QUEUE_STORAGE_KEY, JSON.stringify(items.slice(-MAX_PENDING_POINTS)));
  } catch {}
}

/**
 * Envia telemetria usando CapacitorHttp na camada nativa (Android/iOS),
 * evitando a restrição de rede do WebView após 5 minutos com a tela apagada.
 * Na web comum utiliza fetch com keepalive.
 */
async function postTelemetryPayload(
  endpoint: string,
  payload: Record<string, any>
): Promise<boolean> {
  if (Capacitor.isNativePlatform()) {
    const response = await CapacitorHttp.post({
      url: endpoint,
      headers: {
        'Content-Type': 'application/json',
      },
      data: payload,
      connectTimeout: 10000,
      readTimeout: 10000,
    });
    return response.status >= 200 && response.status < 300;
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    keepalive: true,
    body: JSON.stringify(payload),
  });
  return res.ok;
}

export default function EmployeeLocationTracker() {
  const { userProfile, isAdmin } = useAuth();

  const userProfileRef = useRef(userProfile);
  userProfileRef.current = userProfile;
  const isAdminRef = useRef(isAdmin);
  isAdminRef.current = isAdmin;

  const lastCoordsRef = useRef<GeoPoint | null>(null);
  const lastTransmitTimeRef = useRef<number>(0);
  const lastPointRef = useRef<{ lat: number; lng: number } | null>(null);
  const lastSentStatusRef = useRef<string | null>(null);
  const isTransmittingRef = useRef<boolean>(false);
  const batteryRef = useRef<{ level: number | null; charging: boolean | null }>({
    level: null,
    charging: null,
  });

  // Leitura passiva de bateria (sem polling) quando suportado
  useEffect(() => {
    let batteryObj: any = null;
    const updateBattery = () => {
      if (!batteryObj) return;
      batteryRef.current = {
        level: typeof batteryObj.level === 'number' ? Math.round(batteryObj.level * 100) : null,
        charging: typeof batteryObj.charging === 'boolean' ? batteryObj.charging : null,
      };
    };

    if (typeof navigator !== 'undefined' && typeof (navigator as any).getBattery === 'function') {
      (navigator as any)
        .getBattery()
        .then((b: any) => {
          batteryObj = b;
          updateBattery();
          b.addEventListener?.('levelchange', updateBattery);
          b.addEventListener?.('chargingchange', updateBattery);
        })
        .catch(() => {});
    }

    return () => {
      if (batteryObj) {
        batteryObj.removeEventListener?.('levelchange', updateBattery);
        batteryObj.removeEventListener?.('chargingchange', updateBattery);
      }
    };
  }, []);

  useEffect(() => {
    const currentUid = userProfile?.uid;
    const currentRole = userProfile?.role;
    if (!currentUid || currentRole === 'client') {
      return;
    }

    let isMounted = true;

    const buildPayload = (point: GeoPoint) => {
      const prof = userProfileRef.current;
      const isAdm = isAdminRef.current;
      const companyAdminId = isAdm ? prof?.uid : prof?.adminId || prof?.uid;
      if (!companyAdminId || !prof?.uid) return null;

      const activeClientName = localStorage.getItem('active_visit_client_name') || null;
      const speedKmH =
        point.speed !== null && point.speed > 0 ? Math.round(point.speed * 3.6) : 0;
      const nowIso = new Date(point.time || Date.now()).toISOString();
      const statusSnap = nativeBackgroundGeolocation.getStatus();

      const derivedStatus: TechnicianTelemetry['status'] = activeClientName
        ? 'em_atendimento'
        : point.motionState === 'stationary' && speedKmH < 4
        ? 'estacionado'
        : 'deslocamento';

      return {
        companyAdminId,
        nowIso,
        telemetry: {
          userId: prof.uid,
          name: prof.name || 'Técnico',
          email: prof.email || '',
          role: prof.role || 'employee',
          lat: point.latitude,
          lng: point.longitude,
          speedKmH,
          heading: point.bearing,
          accuracy: Math.round(point.accuracy || 0),
          status: derivedStatus,
          currentClientName: activeClientName,
          updatedAt: nowIso,
          trackingMode: statusSnap.mode,
          motionState: point.motionState,
          simulated: point.simulated,
          batteryLevel: batteryRef.current.level,
          isCharging: batteryRef.current.charging,
        } satisfies TechnicianTelemetry,
      };
    };

    const transmitPresence = async (point: GeoPoint, force = false) => {
      if (isTransmittingRef.current && !force) return;
      lastCoordsRef.current = point;

      const built = buildPayload(point);
      if (!built) return;

      const now = Date.now();
      const timeSinceLast = now - lastTransmitTimeRef.current;
      const statusChanged = lastSentStatusRef.current !== built.telemetry.status;

      let distanceMoved = 999;
      if (lastPointRef.current) {
        distanceMoved = calculateDistanceMeters(
          lastPointRef.current.lat,
          lastPointRef.current.lng,
          point.latitude,
          point.longitude
        );
      }

      // Throttling adaptativo de bateria:
      // 1. Mudança de atendimento/status sempre envia imediatamente
      // 2. Em movimento (>= 20m ou >= 4 km/h): respeita mínimo de 8s
      // 3. Parado (< 20m): reduz para 1 heartbeat a cada 45s
      if (!force && !statusChanged) {
        const isMoving =
          distanceMoved >= SIGNIFICANT_DISPLACEMENT_METERS ||
          built.telemetry.speedKmH >= 4;

        if (isMoving && timeSinceLast < MOVING_MIN_INTERVAL_MS) {
          return;
        }
        if (!isMoving && timeSinceLast < STATIONARY_HEARTBEAT_MS) {
          return;
        }
      }

      lastTransmitTimeRef.current = now;
      lastPointRef.current = { lat: point.latitude, lng: point.longitude };
      lastSentStatusRef.current = built.telemetry.status;
      isTransmittingRef.current = true;

      const queuedPoints = readPendingQueue();
      const { companyAdminId, telemetry, nowIso } = built;

      try {
        // A) Realtime Presence apenas quando o app está em primeiro plano (economiza rádio em 2º plano)
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          try {
            await fleetRealtimeService.track(companyAdminId, telemetry);
          } catch {}
        }

        // B) Transporte HTTP nativo (CapacitorHttp no APK / fetch keepalive na Web)
        const endpoint = getApiUrl('/api/fleet/telemetry');
        const ok = await postTelemetryPayload(endpoint, {
          ...telemetry,
          adminId: companyAdminId,
          trailBatch: queuedPoints.length > 0 ? queuedPoints : undefined,
        });

        if (ok) {
          if (queuedPoints.length > 0) {
            writePendingQueue([]);
          }
        } else {
          throw new Error('Falha HTTP ao enviar telemetria');
        }
      } catch {
        // Enfileira localmente para sincronização em lote assim que o sinal voltar
        const nextQueue = [
          ...queuedPoints,
          {
            lat: telemetry.lat,
            lng: telemetry.lng,
            speedKmH: telemetry.speedKmH,
            heading: telemetry.heading,
            accuracy: telemetry.accuracy,
            at: nowIso,
          },
        ];
        writePendingQueue(nextQueue);

        // Fallback direto no Supabase caso o servidor intermediário esteja indisponível
        try {
          await supabase
            .from('users')
            .update({
              last_location: {
                lat: telemetry.lat,
                lng: telemetry.lng,
                accuracy: telemetry.accuracy,
                speedKmH: telemetry.speedKmH,
                heading: telemetry.heading,
                status: telemetry.status,
                currentClientName: telemetry.currentClientName,
                trackingMode: telemetry.trackingMode,
                motionState: telemetry.motionState,
                simulated: telemetry.simulated,
                batteryLevel: telemetry.batteryLevel,
              },
              location_updated_at: nowIso,
            })
            .eq('id', telemetry.userId);
        } catch {}
      } finally {
        isTransmittingRef.current = false;
      }
    };

    // Na web, envia último ponto antes da aba fechar/ocultar via sendBeacon
    const flushViaBeaconWeb = () => {
      if (Capacitor.isNativePlatform()) return;
      const point = lastCoordsRef.current;
      if (!point || typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') {
        return;
      }
      const built = buildPayload(point);
      if (!built) return;
      try {
        const endpoint = getApiUrl('/api/fleet/telemetry');
        const blob = new Blob(
          [
            JSON.stringify({
              ...built.telemetry,
              adminId: built.companyAdminId,
              trailBatch: readPendingQueue(),
            }),
          ],
          { type: 'application/json' }
        );
        navigator.sendBeacon(endpoint, blob);
      } catch {}
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushViaBeaconWeb();
      } else if (lastCoordsRef.current) {
        transmitPresence(lastCoordsRef.current, true);
      }
    };

    const handleActiveVisitChange = () => {
      const currentClient = localStorage.getItem('active_visit_client_name') || '';
      updatePersistentAndroidContext(currentClient).catch(() => {});
      if (lastCoordsRef.current) {
        transmitPresence(lastCoordsRef.current, true);
      }
    };

    const handleOnline = () => {
      fleetRealtimeService.ensureConnected();
      if (lastCoordsRef.current) {
        transmitPresence(lastCoordsRef.current, true);
      }
    };

    window.addEventListener('active_visit_change', handleActiveVisitChange);
    window.addEventListener('storage', handleActiveVisitChange);
    window.addEventListener('pagehide', flushViaBeaconWeb);
    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    let usingPersistentNativeAndroid = false;

    const startTrackingPipeline = async () => {
      const prof = userProfileRef.current;
      const isAdm = isAdminRef.current;
      const companyAdminId = isAdm ? prof?.uid : prof?.adminId || prof?.uid;

      if (isPersistentAndroidPluginAvailable() && prof?.uid && companyAdminId) {
        const status = await startPersistentAndroidTracking({
          endpointUrl: getApiUrl('/api/fleet/telemetry'),
          userId: prof.uid,
          adminId: companyAdminId,
          name: prof.name || 'Colaborador',
          email: prof.email || '',
          role: prof.role || 'employee',
          currentClientName: localStorage.getItem('active_visit_client_name') || '',
          notificationTitle: 'RS Piscinas',
          notificationText: 'Ativo',
        });

        if (status?.started) {
          usingPersistentNativeAndroid = true;
          // Solicita permissão "Permitir o tempo todo" caso ainda esteja apenas em uso
          if (status.hasLocationPermission && !status.hasBackgroundLocation) {
            requestPersistentAndroidBackgroundPermission().catch(() => {});
          }
          return;
        }
      }

      if (!isMounted) return;

      // Fallback para Web, iOS ou APKs anteriores sem o serviço nativo headless
      nativeBackgroundGeolocation
        .start((point) => {
          if (isMounted) {
            transmitPresence(point);
          }
        })
        .catch((err) => {
          console.warn('[EmployeeLocationTracker] Falha ao iniciar serviço de localização:', err);
        });
    };

    startTrackingPipeline();

    return () => {
      isMounted = false;
      window.removeEventListener('active_visit_change', handleActiveVisitChange);
      window.removeEventListener('storage', handleActiveVisitChange);
      window.removeEventListener('pagehide', flushViaBeaconWeb);
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibilityChange);

      // No modo nativo headless Android, NÃO encerramos o ForegroundService ao fechar/minimizar a WebView:
      // ele continua ativo em segundo plano e só é interrompido no logout explícito (AuthContext SIGNED_OUT).
      if (!usingPersistentNativeAndroid) {
        nativeBackgroundGeolocation.stop().catch((err) => {
          console.warn('[EmployeeLocationTracker] Falha ao encerrar serviço de localização:', err);
        });
      }
    };
  }, [userProfile?.uid, userProfile?.role]);

  // Rastreamento gerenciado silenciosamente pelo SO — nenhum badge exibido aos colaboradores
  return null;
}
