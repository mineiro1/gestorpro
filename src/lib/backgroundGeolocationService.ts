import { registerPlugin, Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import type {
  BackgroundGeolocationPlugin,
  Location,
  CallbackError,
} from '@capacitor-community/background-geolocation';
import { stopForegroundTrackingNotification } from './pushNotifications';

const BackgroundGeolocation = registerPlugin<BackgroundGeolocationPlugin>('BackgroundGeolocation');

/**
 * Perfil equilibrado de precisão e economia de bateria:
 * - Filtro nativo de 20m no sistema operacional (Android/iOS)
 * - Filtra ruídos de baixa precisão (> 120m) após o primeiro fix válido
 * - Detecta estado estacionário após 90s sem deslocamento significativo
 */
const BALANCED_DISTANCE_FILTER_METERS = 12;
const MAX_ACCEPTABLE_ACCURACY_METERS = 120;
const STATIONARY_THRESHOLD_MS = 90_000;
const MOVING_SPEED_THRESHOLD_MPS = 1.0; // ~3.6 km/h

export type MotionState = 'moving' | 'stationary';

export interface GeoPoint {
  latitude: number;
  longitude: number;
  accuracy: number;
  speed: number | null;
  bearing: number | null;
  altitude: number | null;
  time: number;
  simulated: boolean;
  motionState: MotionState;
}

export type TrackingMode =
  | 'native_android_headless'
  | 'native_os_background'
  | 'web_lightweight'
  | 'inactive';

export interface TrackingStatusSnapshot {
  isRunning: boolean;
  mode: TrackingMode;
  motionState: MotionState;
  isNativePlatform: boolean;
  permissionState: 'granted' | 'prompt' | 'denied' | 'unknown';
  lastFixAt: number | null;
  errorMessage: string | null;
}

export type LocationCallback = (point: GeoPoint) => void;
export type StatusCallback = (status: TrackingStatusSnapshot) => void;

export function calculateDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371e3;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dp / 2) * Math.sin(dp / 2) +
    Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

class NativeBackgroundGeolocationService {
  private watcherId: string | null = null;
  private webWatchId: number | null = null;
  private isRunning: boolean = false;
  private isStarting: boolean = false;
  private activeCallback: LocationCallback | null = null;
  private statusListeners: Set<StatusCallback> = new Set();

  private lastAcceptedPoint: { lat: number; lng: number; time: number } | null = null;
  private lastSignificantMoveAt: number = 0;

  private boundWebVisibilityHandler: (() => void) | null = null;

  private status: TrackingStatusSnapshot = {
    isRunning: false,
    mode: 'inactive',
    motionState: 'stationary',
    isNativePlatform: Capacitor.isNativePlatform(),
    permissionState: 'unknown',
    lastFixAt: null,
    errorMessage: null,
  };

  public getStatus(): TrackingStatusSnapshot {
    return { ...this.status };
  }

  public subscribeStatus(listener: StatusCallback): () => void {
    this.statusListeners.add(listener);
    listener(this.getStatus());
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private updateStatus(partial: Partial<TrackingStatusSnapshot>) {
    const next: TrackingStatusSnapshot = {
      ...this.status,
      ...partial,
    };

    if (!next.isRunning) {
      next.mode = 'inactive';
    } else if (Capacitor.isNativePlatform() && this.watcherId) {
      next.mode = 'native_os_background';
    } else {
      next.mode = 'web_lightweight';
    }

    this.status = next;
    this.statusListeners.forEach((fn) => {
      try {
        fn(this.getStatus());
      } catch {}
    });
  }

  /**
   * No Android 13+, a permissão POST_NOTIFICATIONS é necessária para exibir
   * a notificação obrigatória do Foreground Service do plugin nativo.
   */
  private async ensureNativeNotificationPermission(): Promise<void> {
    if (!Capacitor.isNativePlatform()) return;
    try {
      const perm = await LocalNotifications.checkPermissions();
      if (perm.display !== 'granted') {
        await LocalNotifications.requestPermissions();
      }
    } catch (err) {
      console.warn('[NativeGeo] Aviso ao verificar permissão de notificação Android:', err);
    }
  }

  private async checkWebGeolocationPermission(): Promise<void> {
    if (Capacitor.isNativePlatform() || !('permissions' in navigator) || !navigator.permissions?.query) {
      return;
    }
    try {
      const perm = await navigator.permissions.query({ name: 'geolocation' as PermissionName });
      this.updateStatus({ permissionState: perm.state });
      perm.onchange = () => {
        this.updateStatus({ permissionState: perm.state });
        if (perm.state === 'granted' && this.isRunning && document.visibilityState === 'visible') {
          this.startLightweightWebWatch();
        }
      };
    } catch {}
  }

  /**
   * Inicia o serviço de geolocalização:
   * - App Nativo (Android/iOS): exclusivamente @capacitor-community/background-geolocation
   *   gerenciado pelo SO (Foreground Service + distanceFilter equilibrado de 20m).
   * - Navegador Web: fallback leve usando apenas watchPosition enquanto a aba está visível
   *   (sem áudio keep-alive, sem WakeLock e sem Web Worker).
   */
  public async start(callback: LocationCallback): Promise<void> {
    this.activeCallback = callback;
    if (this.isRunning || this.isStarting) return;

    this.isStarting = true;
    this.isRunning = true;
    this.lastAcceptedPoint = null;
    this.lastSignificantMoveAt = Date.now();
    this.updateStatus({ isRunning: true, errorMessage: null });

    try {
      if (Capacitor.isNativePlatform()) {
        await this.startNativeWatcher();
      } else {
        await this.checkWebGeolocationPermission();
        this.attachLightweightWebLifecycle();
        if (document.visibilityState === 'visible') {
          this.startLightweightWebWatch();
        }
      }
    } finally {
      this.isStarting = false;
    }
  }

  private async startNativeWatcher(): Promise<void> {
    await this.ensureNativeNotificationPermission();

    try {
      // Remove qualquer watcher anterior por segurança antes de registrar um novo
      if (this.watcherId) {
        try {
          await BackgroundGeolocation.removeWatcher({ id: this.watcherId });
        } catch {}
        this.watcherId = null;
      }

      const id = await BackgroundGeolocation.addWatcher(
        {
          backgroundTitle: 'RS Piscinas',
          backgroundMessage: 'Ativo',
          requestPermissions: true,
          stale: false,
          distanceFilter: BALANCED_DISTANCE_FILTER_METERS,
        },
        (position?: Location, error?: CallbackError) => {
          if (!this.isRunning) return;

          if (error) {
            if (error.code === 'NOT_AUTHORIZED') {
              this.updateStatus({
                permissionState: 'denied',
                errorMessage: 'Permissão de localização em segundo plano não autorizada.',
              });
            } else {
              console.warn('[NativeGeo] Aviso do plugin nativo:', error.message || error.code);
            }
            return;
          }

          if (position && this.activeCallback) {
            this.updateStatus({ permissionState: 'granted', errorMessage: null });
            this.processIncomingFix(
              {
                latitude: position.latitude,
                longitude: position.longitude,
                accuracy: position.accuracy,
                speed: position.speed,
                bearing: position.bearing,
                altitude: position.altitude,
                time: position.time ?? Date.now(),
                simulated: Boolean(position.simulated),
              },
              this.activeCallback
            );
          }
        }
      );

      // Caso stop() tenha sido chamado enquanto addWatcher ainda resolvia
      if (!this.isRunning) {
        await BackgroundGeolocation.removeWatcher({ id }).catch(() => {});
        return;
      }

      this.watcherId = id;
      this.updateStatus({
        mode: 'native_os_background',
        permissionState: 'granted',
      });
    } catch (nativeErr: any) {
      console.warn('[NativeGeo] Falha ao iniciar @capacitor-community/background-geolocation:', nativeErr);
      this.updateStatus({
        errorMessage: nativeErr?.message || 'Erro ao iniciar serviço nativo de localização.',
      });
    }
  }

  private webHighAccuracy = true;

  private handleWebPosition = (pos: GeolocationPosition): void => {
    if (!this.isRunning || !this.activeCallback) return;
    this.updateStatus({
      mode: 'web_lightweight',
      permissionState: 'granted',
      errorMessage: null,
    });
    this.processIncomingFix(
      {
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
        speed: pos.coords.speed ?? null,
        bearing: pos.coords.heading ?? null,
        altitude: pos.coords.altitude ?? null,
        time: pos.timestamp || Date.now(),
        simulated: false,
      },
      this.activeCallback
    );
  };

  private handleWebGeolocationError = (err: GeolocationPositionError, allowDowngrade: boolean): void => {
    if (err.code === err.PERMISSION_DENIED) {
      this.updateStatus({
        permissionState: 'denied',
        errorMessage: 'Permissão de localização negada no navegador.',
      });
      return;
    }

    // Em computadores desktop ou ambientes internos, enableHighAccuracy: true pode falhar com TIMEOUT/POSITION_UNAVAILABLE.
    // Fazemos fallback automático para localização por rede/Wi-Fi (enableHighAccuracy: false).
    if (allowDowngrade && this.webHighAccuracy) {
      this.webHighAccuracy = false;
      this.stopLightweightWebWatch();
      if (this.isRunning && !Capacitor.isNativePlatform() && 'geolocation' in navigator) {
        this.startLightweightWebWatch();
      }
      return;
    }

    if (err.code === err.POSITION_UNAVAILABLE) {
      this.updateStatus({
        errorMessage: 'Localização indisponível neste dispositivo no momento.',
      });
    } else if (err.code === err.TIMEOUT) {
      this.updateStatus({
        errorMessage: 'Tempo esgotado ao aguardar sinal de localização.',
      });
    }
  };

  public requestWebFixNow(): void {
    if (Capacitor.isNativePlatform() || !('geolocation' in navigator)) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => this.handleWebPosition(pos),
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          this.handleWebGeolocationError(err, false);
          return;
        }
        // Fallback imediato para baixa precisão (rede/Wi-Fi)
        navigator.geolocation.getCurrentPosition(
          (pos2) => this.handleWebPosition(pos2),
          (err2) => this.handleWebGeolocationError(err2, false),
          { enableHighAccuracy: false, maximumAge: 60000, timeout: 15000 }
        );
      },
      { enableHighAccuracy: this.webHighAccuracy, maximumAge: 15000, timeout: 10000 }
    );
  }

  private attachLightweightWebLifecycle(): void {
    if (this.boundWebVisibilityHandler) return;

    const handleVisibility = () => {
      if (!this.isRunning) return;
      if (document.visibilityState === 'visible') {
        // Garante que o watcher esteja ativo e coleta fix imediato ao retornar
        if (this.webWatchId === null) {
          this.startLightweightWebWatch();
        }
        this.requestWebFixNow();
      }
      // Não encerra o watchPosition ao minimizar para manter envio contínuo enquanto o navegador permitir
    };

    this.boundWebVisibilityHandler = handleVisibility;
    document.addEventListener('visibilitychange', handleVisibility);
  }

  private startLightweightWebWatch(): void {
    if (!this.isRunning || Capacitor.isNativePlatform() || !('geolocation' in navigator)) {
      return;
    }
    if (this.webWatchId !== null) return;

    // Dispara uma leitura imediata (com fallback automático para Wi-Fi/rede se highAccuracy falhar)
    this.requestWebFixNow();

    this.webWatchId = navigator.geolocation.watchPosition(
      (pos) => this.handleWebPosition(pos),
      (err) => this.handleWebGeolocationError(err, true),
      {
        enableHighAccuracy: this.webHighAccuracy,
        maximumAge: this.webHighAccuracy ? 10000 : 30000,
        timeout: this.webHighAccuracy ? 15000 : 25000,
      }
    );
  }

  private stopLightweightWebWatch(): void {
    if (this.webWatchId !== null && 'geolocation' in navigator) {
      try {
        navigator.geolocation.clearWatch(this.webWatchId);
      } catch {}
      this.webWatchId = null;
    }
  }

  private processIncomingFix(
    raw: Omit<GeoPoint, 'motionState'>,
    callback: LocationCallback
  ): void {
    if (
      !Number.isFinite(raw.latitude) ||
      !Number.isFinite(raw.longitude) ||
      Math.abs(raw.latitude) > 90 ||
      Math.abs(raw.longitude) > 180
    ) {
      return;
    }

    const now = raw.time || Date.now();
    const accuracy = Number.isFinite(raw.accuracy) ? raw.accuracy : 0;

    // Descarta saltos de baixa precisão (> 120m) depois que já possuímos uma posição inicial válida
    if (this.lastAcceptedPoint && accuracy > MAX_ACCEPTABLE_ACCURACY_METERS) {
      return;
    }

    let movedMeters = 999;
    if (this.lastAcceptedPoint) {
      movedMeters = calculateDistanceMeters(
        this.lastAcceptedPoint.lat,
        this.lastAcceptedPoint.lng,
        raw.latitude,
        raw.longitude
      );
    }

    const speedMps = raw.speed !== null && Number.isFinite(raw.speed) ? raw.speed : 0;
    const isActivelyMoving =
      !this.lastAcceptedPoint ||
      movedMeters >= BALANCED_DISTANCE_FILTER_METERS ||
      speedMps >= MOVING_SPEED_THRESHOLD_MPS;

    if (isActivelyMoving) {
      this.lastSignificantMoveAt = now;
    }

    const motionState: MotionState =
      isActivelyMoving || now - this.lastSignificantMoveAt < STATIONARY_THRESHOLD_MS
        ? 'moving'
        : 'stationary';

    this.lastAcceptedPoint = { lat: raw.latitude, lng: raw.longitude, time: now };
    this.updateStatus({ lastFixAt: now, motionState, errorMessage: null });

    callback({
      ...raw,
      accuracy,
      time: now,
      motionState,
    });
  }

  /**
   * Encerra o watcher nativo do SO (removendo a notificação persistente no Android)
   * ou o watchPosition leve na web.
   */
  public async stop(): Promise<void> {
    this.isRunning = false;
    this.isStarting = false;
    this.activeCallback = null;
    this.lastAcceptedPoint = null;

    if (this.boundWebVisibilityHandler) {
      document.removeEventListener('visibilitychange', this.boundWebVisibilityHandler);
      this.boundWebVisibilityHandler = null;
    }

    this.stopLightweightWebWatch();

    if (this.watcherId) {
      const idToRemove = this.watcherId;
      this.watcherId = null;
      try {
        await BackgroundGeolocation.removeWatcher({ id: idToRemove });
      } catch (err) {
        console.warn('[NativeGeo] Erro ao remover watcher nativo:', err);
      }
    }

    try {
      await stopForegroundTrackingNotification();
    } catch {}

    this.updateStatus({
      isRunning: false,
      mode: 'inactive',
      motionState: 'stationary',
    });
  }

  public async openSettings(): Promise<void> {
    if (Capacitor.isNativePlatform()) {
      try {
        await BackgroundGeolocation.openSettings();
      } catch (e) {
        console.warn('[NativeGeo] Erro ao abrir configurações de localização:', e);
      }
    }
  }
}

export const nativeBackgroundGeolocation = new NativeBackgroundGeolocationService();
