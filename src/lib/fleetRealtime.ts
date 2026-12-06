import { supabase } from './supabase';
import { RealtimeChannel } from '@supabase/supabase-js';
import type { TrackingMode, MotionState } from './backgroundGeolocationService';

export interface TechnicianTrailPoint {
  lat: number;
  lng: number;
  at: string;
  speedKmH?: number;
}

export interface TechnicianTelemetry {
  userId: string;
  name: string;
  email: string;
  role: string;
  lat: number;
  lng: number;
  speedKmH: number;
  heading: number | null;
  accuracy: number;
  status: 'deslocamento' | 'em_atendimento' | 'estacionado' | 'pausado';
  currentClientName: string | null;
  updatedAt: string;
  trackingMode?: TrackingMode;
  motionState?: MotionState;
  simulated?: boolean;
  batteryLevel?: number | null;
  isCharging?: boolean | null;
}

type PresenceListener = (technicians: Record<string, TechnicianTelemetry>) => void;

class FleetRealtimeService {
  private channel: RealtimeChannel | null = null;
  private currentAdminId: string | null = null;
  private currentUserKey: string | undefined = undefined;
  private listeners: Set<PresenceListener> = new Set();
  private isSubscribed: boolean = false;
  private latestTelemetry: TechnicianTelemetry | null = null;
  private currentPresenceState: Record<string, TechnicianTelemetry> = {};
  private activeSubscribersCount: number = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts: number = 0;
  private lifecycleListenersAttached: boolean = false;

  private attachLifecycleListeners() {
    if (this.lifecycleListenersAttached || typeof window === 'undefined') return;
    this.lifecycleListenersAttached = true;

    const handleResume = () => {
      if (document.visibilityState === 'visible') {
        this.ensureConnected();
      }
    };
    window.addEventListener('online', () => this.ensureConnected());
    document.addEventListener('visibilitychange', handleResume);
  }

  public ensureConnected() {
    if (!this.currentAdminId) return;
    if (this.channel && this.isSubscribed) return;
    this.reconnectAttempts = 0;
    this.initChannel(this.currentAdminId, this.currentUserKey, true);
  }

  private scheduleReconnect() {
    if (!this.currentAdminId) return;
    if (this.activeSubscribersCount === 0 && !this.latestTelemetry) return;
    if (this.reconnectTimer) return;

    const delayMs = Math.min(30000, 2000 * Math.pow(2, Math.min(this.reconnectAttempts, 4)));
    this.reconnectAttempts += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.currentAdminId && !this.isSubscribed) {
        this.initChannel(this.currentAdminId, this.currentUserKey, true);
      }
    }, delayMs);
  }

  public initChannel(companyAdminId: string, userKey?: string, forceRecreate = false): RealtimeChannel {
    this.attachLifecycleListeners();

    if (!forceRecreate && this.channel && this.currentAdminId === companyAdminId && this.isSubscribed) {
      return this.channel;
    }

    if (this.channel) {
      this.cleanupChannelOnly();
    }

    this.currentAdminId = companyAdminId;
    this.currentUserKey = userKey;
    const channelName = `fleet_tracking_${companyAdminId}`;

    try {
      const existingChannels = supabase.getChannels();
      const existing = existingChannels.find((c) => c.topic === `realtime:${channelName}`);
      if (existing) {
        supabase.removeChannel(existing);
      }
    } catch (e) {
      console.warn('[FleetRealtime] Aviso ao inspecionar canais existentes:', e);
    }

    const channel = supabase.channel(channelName, {
      config: {
        presence: {
          key: userKey || 'fleet_viewer',
        },
      },
    });

    channel
      .on('presence', { event: 'sync' }, () => {
        try {
          const state = channel.presenceState();
          const activeMap: Record<string, TechnicianTelemetry> = {};

          Object.keys(state).forEach((key) => {
            const presences = state[key] as unknown as TechnicianTelemetry[];
            if (presences && presences.length > 0) {
              const latest = presences[presences.length - 1];
              if (latest && typeof latest.lat === 'number' && typeof latest.lng === 'number') {
                activeMap[key] = latest;
              }
            }
          });

          this.currentPresenceState = activeMap;
          this.notifyListeners();
        } catch (err) {
          console.error('[FleetRealtime] Erro ao sincronizar estado de presença:', err);
        }
      })
      .on('presence', { event: 'leave' }, ({ key }) => {
        try {
          delete this.currentPresenceState[key];
          this.notifyListeners();
        } catch (err) {
          console.error('[FleetRealtime] Erro ao processar evento leave de presença:', err);
        }
      });

    channel.subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        this.isSubscribed = true;
        this.reconnectAttempts = 0;
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }

        if (this.latestTelemetry) {
          try {
            await channel.track(this.latestTelemetry);
          } catch (trackErr) {
            console.warn('[FleetRealtime] Falha ao enviar telemetria após subscribe:', trackErr);
          }
        }
      } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        this.isSubscribed = false;
        this.scheduleReconnect();
      }
    });

    this.channel = channel;
    return channel;
  }

  public subscribeListener(listener: PresenceListener): () => void {
    this.listeners.add(listener);
    this.activeSubscribersCount++;

    if (Object.keys(this.currentPresenceState).length > 0) {
      try {
        listener(this.currentPresenceState);
      } catch (err) {
        console.error('[FleetRealtime] Falha ao despachar estado inicial:', err);
      }
    }

    return () => {
      this.listeners.delete(listener);
      this.activeSubscribersCount = Math.max(0, this.activeSubscribersCount - 1);
    };
  }

  private notifyListeners() {
    this.listeners.forEach((listener) => {
      try {
        listener(this.currentPresenceState);
      } catch (err) {
        console.error('[FleetRealtime] Falha ao notificar listener de presença:', err);
      }
    });
  }

  public async track(companyAdminId: string, telemetry: TechnicianTelemetry): Promise<void> {
    this.latestTelemetry = telemetry;

    if (!this.channel || this.currentAdminId !== companyAdminId) {
      this.initChannel(companyAdminId, telemetry.userId);
    } else if (!this.isSubscribed) {
      this.ensureConnected();
    }

    if (this.channel && this.isSubscribed) {
      try {
        await this.channel.track(telemetry);
      } catch (err) {
        console.warn('[FleetRealtime] Falha ao atualizar presença:', err);
        this.isSubscribed = false;
        this.scheduleReconnect();
      }
    }
  }

  public getPresenceState(): Record<string, TechnicianTelemetry> {
    return this.currentPresenceState;
  }

  private cleanupChannelOnly() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.channel) {
      try {
        this.channel.untrack();
      } catch {}
      try {
        supabase.removeChannel(this.channel);
      } catch {}
      this.channel = null;
    }
    this.isSubscribed = false;
  }

  private forceCleanup() {
    this.cleanupChannelOnly();
    this.currentPresenceState = {};
    this.currentAdminId = null;
    this.currentUserKey = undefined;
  }

  public releaseSubscription() {
    this.activeSubscribersCount = Math.max(0, this.activeSubscribersCount - 1);
    if (this.activeSubscribersCount === 0 && !this.latestTelemetry) {
      this.forceCleanup();
    }
  }
}

export const fleetRealtimeService = new FleetRealtimeService();
