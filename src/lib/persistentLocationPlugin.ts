import { Capacitor, registerPlugin } from '@capacitor/core';

export interface PersistentLocationStartOptions {
  endpointUrl: string;
  userId: string;
  adminId: string;
  name: string;
  email: string;
  role: string;
  currentClientName?: string;
  notificationTitle?: string;
  notificationText?: string;
}

export interface PersistentLocationStatus {
  started: boolean;
  mode: 'native_android_headless';
  isActive: boolean;
  isRunning: boolean;
  hasLocationPermission: boolean;
  hasBackgroundLocation: boolean;
  ignoringBatteryOptimizations: boolean;
  lastSuccessAt?: string;
  lastError?: string;
}

export interface PersistentLocationPluginInterface {
  startTracking(options: PersistentLocationStartOptions): Promise<PersistentLocationStatus>;
  updateContext(options: { currentClientName: string }): Promise<{ updated: boolean }>;
  syncNow(): Promise<PersistentLocationStatus>;
  stopTracking(): Promise<{ stopped: boolean }>;
  getStatus(): Promise<PersistentLocationStatus>;
  requestBackgroundPermission(): Promise<PersistentLocationStatus>;
  requestIgnoreBatteryOptimizations(): Promise<PersistentLocationStatus>;
  openAppSettings(): Promise<PersistentLocationStatus>;
}

const PersistentLocation = registerPlugin<PersistentLocationPluginInterface>('PersistentLocation');

export function isPersistentAndroidPluginAvailable(): boolean {
  try {
    return (
      Capacitor.isNativePlatform() &&
      Capacitor.getPlatform() === 'android' &&
      Capacitor.isPluginAvailable('PersistentLocation')
    );
  } catch {
    return false;
  }
}

export async function startPersistentAndroidTracking(
  options: PersistentLocationStartOptions
): Promise<PersistentLocationStatus | null> {
  if (!isPersistentAndroidPluginAvailable()) return null;
  try {
    return await PersistentLocation.startTracking({
      ...options,
      notificationTitle: options.notificationTitle || 'RS Piscinas',
      notificationText: options.notificationText || 'Ativo em segundo plano',
    });
  } catch (err) {
    console.warn('[PersistentLocation] Falha ao iniciar serviço nativo Android:', err);
    return null;
  }
}

export async function updatePersistentAndroidContext(currentClientName: string): Promise<void> {
  if (!isPersistentAndroidPluginAvailable()) return;
  try {
    await PersistentLocation.updateContext({ currentClientName });
  } catch {}
}

export async function triggerPersistentAndroidSyncNow(): Promise<PersistentLocationStatus | null> {
  if (!isPersistentAndroidPluginAvailable()) return null;
  try {
    return await PersistentLocation.syncNow();
  } catch {
    return null;
  }
}

export async function stopPersistentAndroidTracking(): Promise<void> {
  if (!isPersistentAndroidPluginAvailable()) return;
  try {
    await PersistentLocation.stopTracking();
  } catch {}
}

export async function getPersistentAndroidStatus(): Promise<PersistentLocationStatus | null> {
  if (!isPersistentAndroidPluginAvailable()) return null;
  try {
    return await PersistentLocation.getStatus();
  } catch {
    return null;
  }
}

export async function requestPersistentAndroidBackgroundPermission(): Promise<PersistentLocationStatus | null> {
  if (!isPersistentAndroidPluginAvailable()) return null;
  try {
    return await PersistentLocation.requestBackgroundPermission();
  } catch {
    return null;
  }
}

export async function requestPersistentAndroidBatteryExemption(): Promise<PersistentLocationStatus | null> {
  if (!isPersistentAndroidPluginAvailable()) return null;
  try {
    return await PersistentLocation.requestIgnoreBatteryOptimizations();
  } catch {
    return null;
  }
}

export async function openPersistentAndroidAppSettings(): Promise<PersistentLocationStatus | null> {
  if (!isPersistentAndroidPluginAvailable()) return null;
  try {
    return await PersistentLocation.openAppSettings();
  } catch {
    return null;
  }
}
