import React, { useEffect, useRef, useState } from 'react';
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { MapPin, BatteryCharging, ShieldCheck, X } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { getApiUrl } from '../lib/apiConfig';
import { getAuthHeaders } from '../lib/authFetch';
import { useAuth } from '../contexts/AuthContext';
import { fleetRealtimeService, TechnicianTelemetry } from '../lib/fleetRealtime';
import {
  nativeBackgroundGeolocation,
  calculateDistanceMeters,
  GeoPoint,
} from '../lib/backgroundGeolocationService';
import {
  evaluateGpsPointForArrivals,
  getLocalDateYMD,
  getStoredGeofenceTargets,
  syncRouteGeofenceTargets,
} from '../lib/visitGeofenceService';
import {
  PersistentLocationStatus,
  isPersistentAndroidPluginAvailable,
  startPersistentAndroidTracking,
  updatePersistentAndroidContext,
  getPersistentAndroidStatus,
  triggerPersistentAndroidSyncNow,
  requestPersistentAndroidBackgroundPermission,
  requestPersistentAndroidBatteryExemption,
  openPersistentAndroidAppSettings,
} from '../lib/persistentLocationPlugin';

export { type TechnicianTelemetry } from '../lib/fleetRealtime';

const PENDING_QUEUE_STORAGE_KEY = 'rs_fleet_pending_points_v1';
const MAX_PENDING_POINTS = 100;

// Perfil equilibrado contínuo:
// - Em deslocamento (>= 12m): envia a cada >= 8 segundos
// - Estacionado (< 12m): envia heartbeat a cada 45 segundos
const MOVING_MIN_INTERVAL_MS = 8_000;
const STATIONARY_HEARTBEAT_MS = 45_000;
const SIGNIFICANT_DISPLACEMENT_METERS = 12;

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
      connectTimeout: 15000,
      readTimeout: 15000,
    });
    return response.status >= 200 && response.status < 300;
  }

  const authHeaders = await getAuthHeaders().catch(() => ({} as Record<string, string>));
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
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

  // Apenas no APK Android nativo quando ainda falta "Permitir o tempo todo" ou "Sem restrições de bateria"
  const [nativePermissionPrompt, setNativePermissionPrompt] =
    useState<PersistentLocationStatus | null>(null);
  const [promptDismissedSession, setPromptDismissedSession] = useState(false);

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
    let usingPersistentNativeAndroid = false;
    let fallbackHeartbeatTimer: number | null = null;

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
      // Avalia imediatamente a cerca virtual das casas dos clientes (100% local e offline-first)
      try {
        evaluateGpsPointForArrivals(
          {
            lat: point.latitude,
            lng: point.longitude,
            accuracy: point.accuracy,
            speed: point.speed,
            time: point.time,
          },
          { employeeId: userProfileRef.current?.uid }
        );
      } catch {}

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
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          try {
            await fleetRealtimeService.track(companyAdminId, telemetry);
          } catch {}
        }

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

        try {
          const { data: currentRow } = await supabase
            .from('users')
            .select('whatsapp_settings')
            .eq('id', telemetry.userId)
            .maybeSingle();
          const existingWa =
            currentRow?.whatsapp_settings && typeof currentRow.whatsapp_settings === 'object'
              ? currentRow.whatsapp_settings
              : {};
          await supabase
            .from('users')
            .update({
              whatsapp_settings: {
                ...existingWa,
                fleet_telemetry: {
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
                  isCharging: telemetry.isCharging,
                  updatedAt: nowIso,
                  trailDate: getLocalDateYMD(),
                },
              },
            })
            .eq('id', telemetry.userId);
        } catch {}
      } finally {
        isTransmittingRef.current = false;
      }
    };

    const ensureNativeServiceHealthy = async (autoRequestPermissions: boolean) => {
      const prof = userProfileRef.current;
      const isAdm = isAdminRef.current;
      const companyAdminId = isAdm ? prof?.uid : prof?.adminId || prof?.uid;
      if (!isPersistentAndroidPluginAvailable() || !prof?.uid || !companyAdminId) {
        return false;
      }

      let status = await startPersistentAndroidTracking({
        endpointUrl: getApiUrl('/api/fleet/telemetry'),
        userId: prof.uid,
        adminId: companyAdminId,
        name: prof.name || 'Colaborador',
        email: prof.email || '',
        role: prof.role || 'employee',
        currentClientName: localStorage.getItem('active_visit_client_name') || '',
        notificationTitle: 'RS Piscinas',
        notificationText: 'Ativo em segundo plano',
      });

      if (!status?.started) {
        return false;
      }

      usingPersistentNativeAndroid = true;

      if (autoRequestPermissions) {
        // 1. Solicita "Permitir o tempo todo" (ACCESS_BACKGROUND_LOCATION)
        if (status.hasLocationPermission && !status.hasBackgroundLocation) {
          const updated = await requestPersistentAndroidBackgroundPermission();
          if (updated) status = updated;
        }
        // 2. Solicita isenção de otimização de bateria (evita Doze Mode matar o envio com app fechado)
        if (status.hasLocationPermission && !status.ignoringBatteryOptimizations) {
          const updated = await requestPersistentAndroidBatteryExemption();
          if (updated) status = updated;
        }
      }

      if (isMounted) {
        const needsSetup =
          !status.hasBackgroundLocation || !status.ignoringBatteryOptimizations;
        setNativePermissionPrompt(needsSetup ? status : null);
      }

      return true;
    };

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
      } else {
        if (usingPersistentNativeAndroid) {
          getPersistentAndroidStatus().then((st) => {
            if (!isMounted) return;
            if (!st || !st.isRunning) {
              ensureNativeServiceHealthy(false).catch(() => {});
            } else {
              triggerPersistentAndroidSyncNow().catch(() => {});
              const needsSetup =
                !st.hasBackgroundLocation || !st.ignoringBatteryOptimizations;
              setNativePermissionPrompt(needsSetup ? st : null);
            }
          });
        } else if (lastCoordsRef.current) {
          transmitPresence(lastCoordsRef.current, true);
        }
      }
    };

    const handleActiveVisitChange = () => {
      const currentClient = localStorage.getItem('active_visit_client_name') || '';
      updatePersistentAndroidContext(currentClient).catch(() => {});
      if (lastCoordsRef.current && !usingPersistentNativeAndroid) {
        transmitPresence(lastCoordsRef.current, true);
      }
    };

    const handleOnline = () => {
      fleetRealtimeService.ensureConnected();
      if (usingPersistentNativeAndroid) {
        triggerPersistentAndroidSyncNow().catch(() => {});
      } else if (lastCoordsRef.current) {
        transmitPresence(lastCoordsRef.current, true);
      }
    };

    window.addEventListener('active_visit_change', handleActiveVisitChange);
    window.addEventListener('storage', handleActiveVisitChange);
    window.addEventListener('pagehide', flushViaBeaconWeb);
    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const captureForegroundWebViewFix = (force = false) => {
      if (!isMounted || typeof navigator === 'undefined' || !('geolocation' in navigator)) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (!isMounted) return;
          transmitPresence(
            {
              latitude: pos.coords.latitude,
              longitude: pos.coords.longitude,
              accuracy: pos.coords.accuracy || 0,
              speed: pos.coords.speed ?? null,
              bearing: pos.coords.heading ?? null,
              altitude: pos.coords.altitude ?? null,
              time: pos.timestamp || Date.now(),
              simulated: false,
              motionState: pos.coords.speed && pos.coords.speed >= 1 ? 'moving' : 'stationary',
            },
            force
          );
        },
        () => {
          // Fallback para rede/Wi-Fi dentro da WebView
          navigator.geolocation.getCurrentPosition(
            (pos2) => {
              if (!isMounted) return;
              transmitPresence(
                {
                  latitude: pos2.coords.latitude,
                  longitude: pos2.coords.longitude,
                  accuracy: pos2.coords.accuracy || 0,
                  speed: pos2.coords.speed ?? null,
                  bearing: pos2.coords.heading ?? null,
                  altitude: pos2.coords.altitude ?? null,
                  time: pos2.timestamp || Date.now(),
                  simulated: false,
                  motionState: pos2.coords.speed && pos2.coords.speed >= 1 ? 'moving' : 'stationary',
                },
                force
              );
            },
            () => {},
            { enableHighAccuracy: false, maximumAge: 60000, timeout: 15000 }
          );
        },
        { enableHighAccuracy: true, maximumAge: 15000, timeout: 10000 }
      );
    };

    const startTrackingPipeline = async () => {
      const nativeStarted = await ensureNativeServiceHealthy(true);
      if (!isMounted) return;

      if (nativeStarted) {
        // Mesmo com o serviço nativo Android rodando em 2º plano, envia um fix imediato
        // e a cada 45s enquanto o app está aberto na tela para alimentar o Presence ao vivo instantaneamente
        captureForegroundWebViewFix(true);
        fallbackHeartbeatTimer = window.setInterval(() => {
          if (!isMounted) return;
          captureForegroundWebViewFix(true);
        }, STATIONARY_HEARTBEAT_MS);
        return;
      }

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

      // Heartbeat contínuo para manter a posição atualizada mesmo estacionado no fallback
      fallbackHeartbeatTimer = window.setInterval(() => {
        if (!isMounted || usingPersistentNativeAndroid) return;
        const now = Date.now();
        if (lastCoordsRef.current && now - lastTransmitTimeRef.current >= STATIONARY_HEARTBEAT_MS - 2000) {
          transmitPresence(
            {
              ...lastCoordsRef.current,
              time: now,
            },
            true
          );
        }
      }, STATIONARY_HEARTBEAT_MS);
    };

    // Pré-carrega os alvos GPS dos clientes do dia caso o técnico ainda não tenha aberto a tela de rotas
    const preloadClientGeofenceTargets = async () => {
      try {
        const today = getLocalDateYMD();
        const existingTargets = getStoredGeofenceTargets(today);
        if (existingTargets.length > 0 || !navigator.onLine) return;

        const prof = userProfileRef.current;
        const isAdm = isAdminRef.current;
        const companyAdminId = isAdm ? prof?.uid : prof?.adminId || prof?.uid;
        if (!companyAdminId) return;

        let query = supabase
          .from('clients')
          .select('id, name, location')
          .eq('admin_id', companyAdminId)
          .neq('active', false)
          .not('location', 'is', null);

        if (prof?.role === 'employee' && prof?.uid) {
          query = query.eq('employee_id', prof.uid);
        }

        const { data } = await query;
        if (isMounted && Array.isArray(data) && data.length > 0) {
          syncRouteGeofenceTargets(today, data);
        }
      } catch {}
    };

    preloadClientGeofenceTargets();
    startTrackingPipeline();

    return () => {
      isMounted = false;
      window.removeEventListener('active_visit_change', handleActiveVisitChange);
      window.removeEventListener('storage', handleActiveVisitChange);
      window.removeEventListener('pagehide', flushViaBeaconWeb);
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (fallbackHeartbeatTimer !== null) {
        window.clearInterval(fallbackHeartbeatTimer);
      }

      // No modo nativo headless Android, NÃO encerramos o ForegroundService ao fechar/minimizar a WebView:
      // ele continua ativo em segundo plano e só é interrompido no logout explícito (AuthContext SIGNED_OUT).
      if (!usingPersistentNativeAndroid) {
        nativeBackgroundGeolocation.stop().catch((err) => {
          console.warn('[EmployeeLocationTracker] Falha ao encerrar serviço de localização:', err);
        });
      }
    };
  }, [userProfile?.uid, userProfile?.role]);

  // Exibe guia rápido SOMENTE no APK Android se o sistema ainda estiver bloqueando o envio com app fechado
  if (!nativePermissionPrompt || promptDismissedSession) {
    return null;
  }

  const missingBgLocation = !nativePermissionPrompt.hasBackgroundLocation;
  const missingBattery = !nativePermissionPrompt.ignoringBatteryOptimizations;
  if (!missingBgLocation && !missingBattery) {
    return null;
  }

  const handleGrantBackground = async () => {
    const res = await requestPersistentAndroidBackgroundPermission();
    if (res && !res.hasBackgroundLocation) {
      await openPersistentAndroidAppSettings();
    } else if (res) {
      setNativePermissionPrompt(
        !res.hasBackgroundLocation || !res.ignoringBatteryOptimizations ? res : null
      );
    }
  };

  const handleGrantBattery = async () => {
    const res = await requestPersistentAndroidBatteryExemption();
    if (res) {
      setNativePermissionPrompt(
        !res.hasBackgroundLocation || !res.ignoringBatteryOptimizations ? res : null
      );
    }
  };

  return (
    <div className="fixed bottom-20 left-3 right-3 sm:left-auto sm:right-5 sm:max-w-md z-50 bg-white dark:bg-[#1C1430] border border-[#D8D0E8] dark:border-[#3A2B60] rounded-2xl shadow-2xl p-4 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shrink-0">
            <ShieldCheck size={18} />
          </div>
          <div>
            <h4 className="text-sm font-extrabold text-[#1E1B2E] dark:text-white leading-tight">
              Ativar funcionamento em segundo plano
            </h4>
            <p className="text-[11px] text-[#6B6782] dark:text-[#A89EC0] mt-0.5">
              Libere as permissões abaixo para o app funcionar mesmo fechado.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setPromptDismissedSession(true)}
          className="p-1 rounded-lg text-[#6B6782] hover:bg-[#F5F4F9] dark:hover:bg-white/10 cursor-pointer"
          aria-label="Fechar aviso"
        >
          <X size={16} />
        </button>
      </div>

      <div className="space-y-2">
        {missingBgLocation && (
          <button
            type="button"
            onClick={handleGrantBackground}
            className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-[#F5F0FF] dark:bg-[#2B1D4A] border border-[#DDD6EB] dark:border-[#47317A] text-left hover:bg-[#EDE5FF] transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-2 text-xs font-bold text-[#2E0B5C] dark:text-purple-100">
              <MapPin size={15} className="text-[#6B21A8] dark:text-purple-300 shrink-0" />
              <span>Localização: escolher &ldquo;Permitir o tempo todo&rdquo;</span>
            </span>
            <span className="text-[11px] font-extrabold text-[#6B21A8] dark:text-purple-300 shrink-0">
              Configurar
            </span>
          </button>
        )}

        {missingBattery && (
          <button
            type="button"
            onClick={handleGrantBattery}
            className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 text-left hover:bg-amber-100/70 transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-2 text-xs font-bold text-amber-950 dark:text-amber-100">
              <BatteryCharging size={15} className="text-amber-700 dark:text-amber-300 shrink-0" />
              <span>Bateria: escolher &ldquo;Sem restrições&rdquo;</span>
            </span>
            <span className="text-[11px] font-extrabold text-amber-800 dark:text-amber-300 shrink-0">
              Liberar
            </span>
          </button>
        )}
      </div>
    </div>
  );
}
