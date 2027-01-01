import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  Battery,
  BatteryCharging,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  MapPin,
  MessageCircle,
  Navigation,
  RefreshCw,
  SlidersHorizontal,
  Timer,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { getApiUrl } from '../lib/apiConfig';
import { getAuthHeaders } from '../lib/authFetch';
import { useRealtimeUpdates } from '../hooks/useRealtimeUpdates';
import { openWhatsApp } from '../lib/whatsapp';
import {
  formatCleaningDuration,
  formatDistanceShort,
  formatTimeHHMM,
  getLocalDateYMD,
} from '../lib/visitGeofenceService';
import { fleetRealtimeService, type TechnicianTelemetry } from '../lib/fleetRealtime';
import {
  nativeBackgroundGeolocation,
  type TrackingStatusSnapshot,
} from '../lib/backgroundGeolocationService';
import {
  buildLiveOperationsSnapshot,
  DEFAULT_LIVE_OPS_THRESHOLDS,
  extractTelemetryAndTrailsFromUsers,
  formatEstimatedFinishLabel,
  formatLastSignalLabel,
  loadLiveOpsThresholds,
  mergeTelemetryMaps,
  saveLiveOpsThresholds,
  type FleetTelemetryEntry,
  type FleetTrailPoint,
  type LiveAlertType,
  type LiveEmployeeOperation,
  type LiveOpsAlert,
  type LiveOpsThresholds,
} from '../lib/liveOperationsEngine';

type AlertFilterKey = 'all' | 'remote_finish' | 'duration' | 'idle_between_clients' | 'route_delayed';

export default function LiveOperationsPage() {
  const { userProfile, isAdmin } = useAuth();
  const navigate = useNavigate();

  const adminId = isAdmin ? userProfile?.uid : userProfile?.adminId;
  const realtimeTrigger = useRealtimeUpdates(['visits', 'oneoffjobs'], 'admin_id', adminId);

  const [routeDate, setRouteDate] = useState<string>(() => getLocalDateYMD());
  const [selectedEmployeeId, setSelectedEmployeeId] = useState<string>('all');
  const [alertFilter, setAlertFilter] = useState<AlertFilterKey>('all');
  const [expandedEmployeeIds, setExpandedEmployeeIds] = useState<Record<string, boolean>>({});
  const [thresholds, setThresholds] = useState<LiveOpsThresholds>(() => loadLiveOpsThresholds());
  const [draftThresholds, setDraftThresholds] = useState<LiveOpsThresholds>(() => loadLiveOpsThresholds());
  const [showThresholdConfig, setShowThresholdConfig] = useState(false);

  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date>(() => new Date());
  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  const [rawEmployees, setRawEmployees] = useState<any[]>([]);
  const [rawClients, setRawClients] = useState<any[]>([]);
  const [rawVisits, setRawVisits] = useState<any[]>([]);
  const [rawOneOffJobs, setRawOneOffJobs] = useState<any[]>([]);
  const [httpTelemetryByEmployee, setHttpTelemetryByEmployee] = useState<Record<string, FleetTelemetryEntry>>({});
  const [presenceTelemetryByEmployee, setPresenceTelemetryByEmployee] = useState<Record<string, TechnicianTelemetry>>({});
  const [trailsByEmployee, setTrailsByEmployee] = useState<Record<string, FleetTrailPoint[]>>({});
  const [localGeoStatus, setLocalGeoStatus] = useState<TrackingStatusSnapshot>(() =>
    nativeBackgroundGeolocation.getStatus()
  );

  const employeeRowRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const fetchLiveOperationData = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!adminId) return;
      const silent = Boolean(opts?.silent);
      if (!silent) setIsRefreshing(true);
      setFetchError(null);

      try {
        const [year, month, day] = routeDate.split('-').map(Number);
        const dayStart = new Date(year, month - 1, day, 0, 0, 0);
        const dayEnd = new Date(year, month - 1, day, 23, 59, 59, 999);

        const [
          usersRes,
          clientsRes,
          visitsByTimeRes,
          visitsByDateRes,
          visitsByCreatedRes,
          jobsRes,
        ] = await Promise.all([
          supabase
            .from('users')
            .select('*')
            .or(`admin_id.eq.${adminId},id.eq.${adminId}`)
            .order('name'),
          supabase
            .from('clients')
            .select('*')
            .eq('admin_id', adminId),
          supabase
            .from('visits')
            .select('*')
            .eq('admin_id', adminId)
            .eq('time', routeDate),
          supabase
            .from('visits')
            .select('*')
            .eq('admin_id', adminId)
            .gte('date', dayStart.toISOString())
            .lte('date', dayEnd.toISOString()),
          supabase
            .from('visits')
            .select('*')
            .eq('admin_id', adminId)
            .gte('created_at', dayStart.toISOString())
            .lte('created_at', dayEnd.toISOString()),
          supabase
            .from('oneoffjobs')
            .select('*')
            .eq('admin_id', adminId),
        ]);

        if (usersRes.error) console.warn('[LiveOperationsPage] Aviso ao ler users:', usersRes.error);
        if (clientsRes.error) throw clientsRes.error;
        if (visitsByTimeRes.error) console.warn('[LiveOperationsPage] Aviso visits(time):', visitsByTimeRes.error);
        if (visitsByDateRes.error) console.warn('[LiveOperationsPage] Aviso visits(date):', visitsByDateRes.error);
        if (visitsByCreatedRes.error) console.warn('[LiveOperationsPage] Aviso visits(created_at):', visitsByCreatedRes.error);
        if (jobsRes.error) console.warn('[LiveOperationsPage] Aviso oneoffjobs:', jobsRes.error);

        // Deduplica visitas por ID (time === routeDate U intervalo de date U intervalo de created_at)
        const visitMap = new Map<string, any>();
        for (const v of [
          ...(visitsByTimeRes.data || []),
          ...(visitsByDateRes.data || []),
          ...(visitsByCreatedRes.data || []),
        ]) {
          if (v?.id) visitMap.set(String(v.id), v);
        }

        const teamUsers = (usersRes.data || []).filter(
          (u: any) => u.active !== false && (u.role === 'employee' || u.role === 'manager' || u.role === 'admin')
        );

        // Garante que o próprio admin/gerente logado esteja no mapa caso a query de users não o retorne
        if (userProfile?.uid && !teamUsers.some((u: any) => String(u.id) === String(userProfile.uid))) {
          teamUsers.push({
            id: userProfile.uid,
            name: userProfile.name || 'Administrador',
            role: userProfile.role || 'admin',
            phone: (userProfile as any).phone || '',
          });
        }

        setRawEmployees(teamUsers);
        setRawClients((clientsRes.data || []).filter((c: any) => c.active !== false));
        setRawVisits(Array.from(visitMap.values()));
        setRawOneOffJobs(jobsRes.data || []);

        // Busca telemetria ao vivo + rastro GPS do dia do servidor (com fallback imediato via tabela users)
        if (routeDate === getLocalDateYMD()) {
          const fromUsers = extractTelemetryAndTrailsFromUsers(teamUsers, routeDate);
          let nextHttpTelemetry = fromUsers.telemetryByEmployee;
          let nextTrails = fromUsers.trailsByEmployee;

          try {
            const headers = await getAuthHeaders();
            const res = await fetch(getApiUrl('/api/fleet/telemetry'), { headers });
            if (res.ok) {
              const payload = await res.json();
              if (payload?.telemetry && typeof payload.telemetry === 'object') {
                nextHttpTelemetry = mergeTelemetryMaps(fromUsers.telemetryByEmployee, payload.telemetry);
              }
              if (payload?.trails && typeof payload.trails === 'object') {
                const mergedTrails: Record<string, FleetTrailPoint[]> = { ...fromUsers.trailsByEmployee };
                for (const [uid, pts] of Object.entries(payload.trails)) {
                  if (Array.isArray(pts) && pts.length >= (mergedTrails[uid]?.length || 0)) {
                    mergedTrails[uid] = pts as FleetTrailPoint[];
                  }
                }
                nextTrails = mergedTrails;
              }
            }
          } catch {
            // Mantém telemetria extraída da tabela users + Presence em caso de oscilação HTTP
          }

          setHttpTelemetryByEmployee(nextHttpTelemetry);
          setTrailsByEmployee(nextTrails);
        } else {
          setHttpTelemetryByEmployee({});
          setTrailsByEmployee({});
        }

        setLastRefreshedAt(new Date());
        setNowTick(Date.now());
      } catch (err: any) {
        console.error('[LiveOperationsPage] Erro ao carregar operação:', err);
        setFetchError('Não foi possível atualizar os dados da operação agora. Tente novamente.');
      } finally {
        setLoading(false);
        if (!silent) setIsRefreshing(false);
      }
    },
    [adminId, routeDate, userProfile?.uid, userProfile?.name, userProfile?.role]
  );

  // Carregamento inicial + realtime Supabase
  useEffect(() => {
    fetchLiveOperationData();
  }, [fetchLiveOperationData, realtimeTrigger]);

  // Atualização automática a cada 20s apenas quando a aba está visível e visualizando hoje
  useEffect(() => {
    const isTodaySelected = routeDate === getLocalDateYMD();
    if (!isTodaySelected) return;

    const pollInterval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchLiveOperationData({ silent: true });
      }
    }, 20000);

    const clockInterval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        setNowTick(Date.now());
      }
    }, 30000);

    const onGlobalRefresh = () => fetchLiveOperationData();
    window.addEventListener('app-global-refresh', onGlobalRefresh);

    return () => {
      window.clearInterval(pollInterval);
      window.clearInterval(clockInterval);
      window.removeEventListener('app-global-refresh', onGlobalRefresh);
    };
  }, [routeDate, fetchLiveOperationData]);

  // Assina status local de GPS do navegador atual + canal Supabase Realtime Presence da equipe
  useEffect(() => {
    const unsubscribeStatus = nativeBackgroundGeolocation.subscribeStatus((st) => {
      setLocalGeoStatus(st);
    });
    return unsubscribeStatus;
  }, []);

  useEffect(() => {
    if (!adminId || routeDate !== getLocalDateYMD()) {
      setPresenceTelemetryByEmployee({});
      return;
    }

    fleetRealtimeService.initChannel(adminId, userProfile?.uid);
    const initialState = fleetRealtimeService.getPresenceState();
    if (initialState && Object.keys(initialState).length > 0) {
      setPresenceTelemetryByEmployee({ ...initialState });
    }

    const unsubscribe = fleetRealtimeService.subscribeListener((activeMap) => {
      setPresenceTelemetryByEmployee({ ...activeMap });
      setNowTick(Date.now());
    });

    return () => {
      unsubscribe();
      fleetRealtimeService.releaseSubscription();
    };
  }, [adminId, routeDate, userProfile?.uid]);

  const combinedTelemetryByEmployee = useMemo(() => {
    if (routeDate !== getLocalDateYMD()) return {};
    const fromUsers = extractTelemetryAndTrailsFromUsers(rawEmployees, routeDate).telemetryByEmployee;
    const livePresenceNormalized: Record<string, FleetTelemetryEntry> = {};
    for (const [key, tel] of Object.entries(presenceTelemetryByEmployee)) {
      if (!tel || typeof tel.lat !== 'number' || typeof tel.lng !== 'number') continue;
      const uid = String(tel.userId || key);
      livePresenceNormalized[uid] = {
        userId: uid,
        name: tel.name,
        lat: tel.lat,
        lng: tel.lng,
        speedKmH: Number(tel.speedKmH || 0),
        accuracy: Number(tel.accuracy || 0),
        status:
          tel.status === 'em_atendimento'
            ? 'em_atendimento'
            : tel.status === 'estacionado'
            ? 'estacionado'
            : 'deslocamento',
        currentClientName: tel.currentClientName ?? null,
        batteryLevel: tel.batteryLevel ?? null,
        isCharging: tel.isCharging ?? null,
        updatedAt: tel.updatedAt || new Date().toISOString(),
        isLive: true,
      };
    }
    return mergeTelemetryMaps(fromUsers, httpTelemetryByEmployee, livePresenceNormalized);
  }, [routeDate, rawEmployees, httpTelemetryByEmployee, presenceTelemetryByEmployee]);

  const snapshot = useMemo(
    () =>
      buildLiveOperationsSnapshot({
        routeDate,
        employees: rawEmployees,
        clients: rawClients,
        visits: rawVisits,
        oneOffJobs: rawOneOffJobs,
        telemetryByEmployee: combinedTelemetryByEmployee,
        trailsByEmployee,
        thresholds,
        now: new Date(nowTick),
      }),
    [
      routeDate,
      rawEmployees,
      rawClients,
      rawVisits,
      rawOneOffJobs,
      combinedTelemetryByEmployee,
      trailsByEmployee,
      thresholds,
      nowTick,
    ]
  );

  const visibleEmployees = useMemo(() => {
    if (selectedEmployeeId === 'all') return snapshot.employees;
    return snapshot.employees.filter((e) => e.employeeId === selectedEmployeeId);
  }, [snapshot.employees, selectedEmployeeId]);

  const visibleAlerts = useMemo(() => {
    return snapshot.alerts.filter((alert) => {
      if (selectedEmployeeId !== 'all' && alert.employeeId !== selectedEmployeeId) {
        return false;
      }
      if (alertFilter === 'all') return true;
      if (alertFilter === 'duration') {
        return alert.type === 'visit_too_fast' || alert.type === 'visit_too_slow';
      }
      return alert.type === alertFilter;
    });
  }, [snapshot.alerts, selectedEmployeeId, alertFilter]);

  const filteredAlertCounts = useMemo(() => {
    const scoped =
      selectedEmployeeId === 'all'
        ? snapshot.alerts
        : snapshot.alerts.filter((a) => a.employeeId === selectedEmployeeId);
    return {
      all: scoped.length,
      remote_finish: scoped.filter((a) => a.type === 'remote_finish').length,
      duration: scoped.filter((a) => a.type === 'visit_too_fast' || a.type === 'visit_too_slow').length,
      idle_between_clients: scoped.filter((a) => a.type === 'idle_between_clients').length,
      route_delayed: scoped.filter((a) => a.type === 'route_delayed').length,
    };
  }, [snapshot.alerts, selectedEmployeeId]);

  const toggleExpandEmployee = (employeeId: string) => {
    setExpandedEmployeeIds((prev) => ({ ...prev, [employeeId]: !prev[employeeId] }));
  };

  const focusEmployeeRow = (employeeId: string) => {
    setExpandedEmployeeIds((prev) => ({ ...prev, [employeeId]: true }));
    window.setTimeout(() => {
      const el = employeeRowRefs.current[employeeId];
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }, 60);
  };

  const openGoogleMapsCoords = (lat: number, lng: number) => {
    const url = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.click();
  };

  const handleSaveThresholds = (e: React.FormEvent) => {
    e.preventDefault();
    const saved = saveLiveOpsThresholds(draftThresholds);
    setThresholds(saved);
    setDraftThresholds(saved);
    setShowThresholdConfig(false);
  };

  const handleResetThresholds = () => {
    const reset = saveLiveOpsThresholds(DEFAULT_LIVE_OPS_THRESHOLDS);
    setThresholds(reset);
    setDraftThresholds(reset);
  };

  const formattedRouteDate = useMemo(() => {
    const [y, m, d] = routeDate.split('-').map(Number);
    if (!y || !m || !d) return routeDate;
    return new Date(y, m - 1, d).toLocaleDateString('pt-BR', {
      weekday: 'long',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  }, [routeDate]);

  const getAlertCategoryLabel = (type: LiveAlertType): string => {
    switch (type) {
      case 'remote_finish':
        return 'Fora do local';
      case 'visit_too_fast':
        return 'Visita rápida';
      case 'visit_too_slow':
        return 'Visita demorada';
      case 'idle_between_clients':
        return 'Parado entre clientes';
      case 'route_delayed':
        return 'Atraso na rota';
    }
  };

  const getEmployeeStatusColor = (state: LiveEmployeeOperation['liveState']): string => {
    switch (state) {
      case 'on_site':
        return 'text-emerald-700 dark:text-emerald-400';
      case 'moving':
        return 'text-[#6B21A8] dark:text-[#C084FC]';
      case 'idle':
        return 'text-amber-700 dark:text-amber-400';
      case 'completed':
        return 'text-emerald-700 dark:text-emerald-400';
      case 'offline':
        return 'text-[#6B6782] dark:text-[#A89EC0]';
    }
  };

  if (loading) {
    return (
      <div className="max-w-7xl mx-auto space-y-6 pb-12 animate-pulse">
        <div className="h-14 bg-white dark:bg-[#171126] rounded-xl border border-[#E6E2F0] dark:border-[#2E2348]" />
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="h-28 bg-white dark:bg-[#171126] rounded-xl border border-[#E6E2F0] dark:border-[#2E2348]"
            />
          ))}
        </div>
        <div className="h-56 bg-white dark:bg-[#171126] rounded-xl border border-[#E6E2F0] dark:border-[#2E2348]" />
        <div className="h-72 bg-white dark:bg-[#171126] rounded-xl border border-[#E6E2F0] dark:border-[#2E2348]" />
      </div>
    );
  }

  return (
    <div className="max-w-7xl mx-auto space-y-6 pb-12">
      {/* Cabeçalho e Controles */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl sm:text-3xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight">
            Operação ao Vivo
          </h1>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs sm:text-sm text-[#6B6782] dark:text-[#A89EC0] mt-1">
            <span className="capitalize">{formattedRouteDate}</span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">
              {snapshot.isToday
                ? `Atualização automática a cada 20s · Última leitura às ${lastRefreshedAt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
                : 'Modo consulta histórica da rota'}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="relative flex items-center">
            <Calendar
              size={15}
              className="absolute left-3 text-[#6B6782] dark:text-[#A89EC0] pointer-events-none"
            />
            <input
              type="date"
              value={routeDate}
              onChange={(e) => setRouteDate(e.target.value || getLocalDateYMD())}
              aria-label="Data da operação"
              className="pl-9 pr-3 py-2 text-xs font-semibold rounded-xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] text-[#1E1B2E] dark:text-[#F4F1FA] focus:outline-none focus:ring-2 focus:ring-[#6B21A8]/40 cursor-pointer"
            />
          </div>

          <select
            value={selectedEmployeeId}
            onChange={(e) => setSelectedEmployeeId(e.target.value)}
            aria-label="Filtrar por colaborador"
            className="px-3 py-2 text-xs font-semibold rounded-xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] text-[#1E1B2E] dark:text-[#F4F1FA] focus:outline-none focus:ring-2 focus:ring-[#6B21A8]/40 cursor-pointer max-w-[200px]"
          >
            <option value="all">Todos os colaboradores ({snapshot.employees.length})</option>
            {snapshot.employees.map((emp) => (
              <option key={emp.employeeId} value={emp.employeeId}>
                {emp.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => {
              setDraftThresholds(thresholds);
              setShowThresholdConfig((v) => !v);
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl bg-white dark:bg-[#171126] hover:bg-[#F5F0FF] dark:hover:bg-[#221938] border border-[#E6E2F0] dark:border-[#2E2348] text-[#1E1B2E] dark:text-[#F4F1FA] transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <SlidersHorizontal size={14} className="text-[#6B21A8] dark:text-[#C084FC]" />
            <span>Regras de alerta</span>
          </button>

          <button
            type="button"
            onClick={() => fetchLiveOperationData()}
            disabled={isRefreshing}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-xl bg-[#6B21A8] hover:bg-[#581C87] text-white transition-colors disabled:opacity-60 cursor-pointer whitespace-nowrap shrink-0"
          >
            <RefreshCw size={14} className={isRefreshing ? 'animate-spin' : ''} />
            <span>{isRefreshing ? 'Atualizando...' : 'Atualizar'}</span>
          </button>
        </div>
      </div>

      {/* Painel expansível de regras dos alertas */}
      {showThresholdConfig && (
        <form
          onSubmit={handleSaveThresholds}
          className="bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] rounded-xl p-5 space-y-4"
        >
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="text-sm font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">
                Parâmetros dos alertas automáticos
              </h2>
              <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-0.5">
                Ajuste os tempos ideais da sua equipe para calibrar os alertas de campo.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowThresholdConfig(false)}
              className="p-1.5 rounded-lg text-[#6B6782] hover:text-[#1E1B2E] dark:hover:text-white cursor-pointer"
              aria-label="Fechar configurações"
            >
              <X size={16} />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <label className="block space-y-1">
              <span className="text-xs font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                Visita muito rápida (menor que)
              </span>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={3}
                  max={60}
                  value={draftThresholds.minVisitMinutes}
                  onChange={(e) =>
                    setDraftThresholds((p) => ({ ...p, minVisitMinutes: Number(e.target.value) }))
                  }
                  className="w-full px-3 py-2 text-sm font-semibold tabular-nums rounded-lg bg-[#F5F4F9] dark:bg-[#221938] border border-[#E6E2F0] dark:border-[#342754] text-[#1E1B2E] dark:text-[#F4F1FA]"
                />
                <span className="text-xs text-[#6B6782] dark:text-[#A89EC0] shrink-0">min</span>
              </div>
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                Visita muito demorada (maior que)
              </span>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={30}
                  max={240}
                  value={draftThresholds.maxVisitMinutes}
                  onChange={(e) =>
                    setDraftThresholds((p) => ({ ...p, maxVisitMinutes: Number(e.target.value) }))
                  }
                  className="w-full px-3 py-2 text-sm font-semibold tabular-nums rounded-lg bg-[#F5F4F9] dark:bg-[#221938] border border-[#E6E2F0] dark:border-[#342754] text-[#1E1B2E] dark:text-[#F4F1FA]"
                />
                <span className="text-xs text-[#6B6782] dark:text-[#A89EC0] shrink-0">min</span>
              </div>
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                Parado entre clientes (a partir de)
              </span>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={10}
                  max={120}
                  value={draftThresholds.idleMinutesThreshold}
                  onChange={(e) =>
                    setDraftThresholds((p) => ({ ...p, idleMinutesThreshold: Number(e.target.value) }))
                  }
                  className="w-full px-3 py-2 text-sm font-semibold tabular-nums rounded-lg bg-[#F5F4F9] dark:bg-[#221938] border border-[#E6E2F0] dark:border-[#342754] text-[#1E1B2E] dark:text-[#F4F1FA]"
                />
                <span className="text-xs text-[#6B6782] dark:text-[#A89EC0] shrink-0">min</span>
              </div>
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                Horário limite do expediente
              </span>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={14}
                  max={22}
                  value={draftThresholds.workdayEndHour}
                  onChange={(e) =>
                    setDraftThresholds((p) => ({ ...p, workdayEndHour: Number(e.target.value) }))
                  }
                  className="w-full px-3 py-2 text-sm font-semibold tabular-nums rounded-lg bg-[#F5F4F9] dark:bg-[#221938] border border-[#E6E2F0] dark:border-[#342754] text-[#1E1B2E] dark:text-[#F4F1FA]"
                />
                <span className="text-xs text-[#6B6782] dark:text-[#A89EC0] shrink-0">horas</span>
              </div>
            </label>
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#EFEBF7] dark:border-[#2E2348]">
            <button
              type="button"
              onClick={handleResetThresholds}
              className="px-3.5 py-2 text-xs font-semibold text-[#6B6782] dark:text-[#A89EC0] hover:text-[#1E1B2E] dark:hover:text-white rounded-lg cursor-pointer"
            >
              Restaurar padrão
            </button>
            <button
              type="submit"
              className="px-4 py-2 text-xs font-semibold bg-[#6B21A8] hover:bg-[#581C87] text-white rounded-lg cursor-pointer"
            >
              Salvar regras
            </button>
          </div>
        </form>
      )}

      {fetchError && (
        <div className="bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 rounded-xl px-4 py-3 text-xs font-medium text-red-800 dark:text-red-300 flex items-center justify-between gap-3">
          <span>{fetchError}</span>
          <button
            type="button"
            onClick={() => fetchLiveOperationData()}
            className="font-bold underline cursor-pointer shrink-0"
          >
            Tentar novamente
          </button>
        </div>
      )}

      {/* Faixa de 4 KPIs Operacionais */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] rounded-xl p-5 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#6B6782] dark:text-[#A89EC0]">
              Andamento das rotas
            </span>
            <CheckCircle2 size={16} className="text-emerald-600 dark:text-emerald-400" />
          </div>
          <div>
            <div className="flex items-baseline gap-2">
              <span className="text-2xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tabular-nums">
                {snapshot.totalCompleted}/{snapshot.totalScheduled}
              </span>
              <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                {snapshot.completionPct}%
              </span>
            </div>
            <div className="w-full h-1.5 bg-[#EFEBF7] dark:bg-[#2A1F42] rounded-full overflow-hidden mt-2.5">
              <div
                className="h-full bg-emerald-600 dark:bg-emerald-500 rounded-full transition-all duration-300"
                style={{ width: `${snapshot.completionPct}%` }}
              />
            </div>
            <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-2 tabular-nums">
              {snapshot.totalPending} atendimento(s) pendente(s)
            </p>
          </div>
        </div>

        <div className="bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] rounded-xl p-5 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#6B6782] dark:text-[#A89EC0]">
              Equipe em campo agora
            </span>
            <Activity size={16} className="text-[#6B21A8] dark:text-[#C084FC]" />
          </div>
          <div>
            <div className="flex items-baseline gap-2">
              <span className="text-2xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tabular-nums">
                {snapshot.activeOnSiteCount + snapshot.activeMovingCount}
              </span>
              <span className="text-xs font-medium text-[#6B6782] dark:text-[#A89EC0]">
                de {snapshot.employees.length} ativos
              </span>
            </div>
            <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-2 tabular-nums">
              {snapshot.activeOnSiteCount} em imóvel · {snapshot.activeMovingCount} em deslocamento
            </p>
          </div>
        </div>

        <div className="bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] rounded-xl p-5 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#6B6782] dark:text-[#A89EC0]">
              Tempo médio de limpeza
            </span>
            <Timer size={16} className="text-[#6B21A8] dark:text-[#C084FC]" />
          </div>
          <div>
            <div className="text-2xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tabular-nums">
              {snapshot.avgCleaningMinutes !== null
                ? formatCleaningDuration(snapshot.avgCleaningMinutes)
                : '—'}
            </div>
            <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-2 tabular-nums">
              Chegada pelo GPS · término pela foto
            </p>
          </div>
        </div>

        <div className="bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] rounded-xl p-5 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#6B6782] dark:text-[#A89EC0]">
              Alertas operacionais
            </span>
            <AlertTriangle
              size={16}
              className={
                snapshot.criticalAlerts > 0
                  ? 'text-red-600 dark:text-red-400'
                  : snapshot.warningAlerts > 0
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-emerald-600 dark:text-emerald-400'
              }
            />
          </div>
          <div>
            <div className="flex items-baseline gap-2">
              <span
                className={`text-2xl font-extrabold tabular-nums ${
                  snapshot.criticalAlerts > 0
                    ? 'text-red-700 dark:text-red-400'
                    : snapshot.warningAlerts > 0
                    ? 'text-amber-700 dark:text-amber-400'
                    : 'text-emerald-700 dark:text-emerald-400'
                }`}
              >
                {snapshot.totalAlerts}
              </span>
              <span className="text-xs font-medium text-[#6B6782] dark:text-[#A89EC0]">
                {snapshot.totalAlerts === 0 ? 'Tudo normal' : 'em destaque'}
              </span>
            </div>
            <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-2 tabular-nums">
              {snapshot.criticalAlerts} crítico(s) · {snapshot.warningAlerts} atenção
            </p>
          </div>
        </div>
      </div>

      {/* Central de Alertas Automáticos */}
      <section className="bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-[#EFEBF7] dark:border-[#2E2348] flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">
              Alertas automáticos da operação
            </h2>
            <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-0.5">
              Monitoramento contínuo de baixas fora do local, tempo de limpeza, ociosidade e atrasos.
            </p>
          </div>

          <div className="flex items-center gap-1 p-1 bg-[#F5F4F9] dark:bg-[#221938] rounded-lg overflow-x-auto max-w-full">
            {(
              [
                { key: 'all', label: 'Todos', count: filteredAlertCounts.all },
                { key: 'remote_finish', label: 'Fora do local', count: filteredAlertCounts.remote_finish },
                { key: 'duration', label: 'Tempo', count: filteredAlertCounts.duration },
                { key: 'idle_between_clients', label: 'Parado', count: filteredAlertCounts.idle_between_clients },
                { key: 'route_delayed', label: 'Atraso', count: filteredAlertCounts.route_delayed },
              ] as Array<{ key: AlertFilterKey; label: string; count: number }>
            ).map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => setAlertFilter(tab.key)}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer tabular-nums ${
                  alertFilter === tab.key
                    ? 'bg-white dark:bg-[#171126] text-[#1E1B2E] dark:text-[#F4F1FA] shadow-xs'
                    : 'text-[#6B6782] dark:text-[#A89EC0] hover:text-[#1E1B2E] dark:hover:text-white'
                }`}
              >
                {tab.label} ({tab.count})
              </button>
            ))}
          </div>
        </div>

        {visibleAlerts.length === 0 ? (
          <div className="px-5 py-8 text-center">
            <p className="text-sm font-semibold text-emerald-700 dark:text-emerald-400">
              Nenhum alerta ativo neste filtro
            </p>
            <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-1">
              Os atendimentos e tempos da equipe estão dentro dos padrões configurados.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#EFEBF7] dark:divide-[#2E2348]">
            {visibleAlerts.map((alert: LiveOpsAlert) => (
              <div
                key={alert.id}
                className="px-5 py-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3 hover:bg-[#FAF8FE] dark:hover:bg-[#1D1530] transition-colors"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                    <span
                      className={`font-bold ${
                        alert.severity === 'critical'
                          ? 'text-red-700 dark:text-red-400'
                          : 'text-amber-700 dark:text-amber-400'
                      }`}
                    >
                      {alert.severity === 'critical' ? 'Crítico' : 'Atenção'}
                    </span>
                    <span className="text-[#C4B8DC] dark:text-[#4D3D70]" aria-hidden="true">·</span>
                    <span className="font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                      {getAlertCategoryLabel(alert.type)}
                    </span>
                    <span className="text-[#C4B8DC] dark:text-[#4D3D70]" aria-hidden="true">·</span>
                    <span className="text-[#6B6782] dark:text-[#A89EC0] tabular-nums">
                      {formatTimeHHMM(alert.timestampIso)}
                    </span>
                  </div>
                  <p className="text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                    {alert.title}
                  </p>
                  <p className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
                    {alert.description}
                  </p>
                </div>

                <div className="flex items-center gap-3 shrink-0 flex-wrap">
                  <span className="text-xs font-mono font-semibold text-[#1E1B2E] dark:text-[#F4F1FA] tabular-nums">
                    {alert.metricLabel}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => focusEmployeeRow(alert.employeeId)}
                      className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-[#F5F0FF] dark:bg-[#261B3E] hover:bg-[#E9D5FF] dark:hover:bg-[#332354] text-[#5B21B6] dark:text-[#D8B4FE] transition-colors cursor-pointer whitespace-nowrap"
                    >
                      Ver técnico
                    </button>
                    {alert.coords && (
                      <button
                        type="button"
                        onClick={() => openGoogleMapsCoords(alert.coords!.lat, alert.coords!.lng)}
                        className="p-1.5 rounded-lg border border-[#E6E2F0] dark:border-[#2E2348] text-[#6B6782] dark:text-[#A89EC0] hover:text-[#6B21A8] dark:hover:text-white cursor-pointer"
                        title="Abrir localização no mapa"
                        aria-label="Abrir localização no mapa"
                      >
                        <MapPin size={14} />
                      </button>
                    )}
                    {alert.employeePhone && (
                      <button
                        type="button"
                        onClick={() =>
                          openWhatsApp(
                            alert.employeePhone!,
                            `Olá ${alert.employeeName}, tudo bem? Vi um alerta na rota de hoje (${alert.title}).`
                          )
                        }
                        className="p-1.5 rounded-lg border border-[#E6E2F0] dark:border-[#2E2348] text-[#6B6782] dark:text-[#A89EC0] hover:text-emerald-600 dark:hover:text-emerald-400 cursor-pointer"
                        title="Chamar colaborador no WhatsApp"
                        aria-label="Chamar colaborador no WhatsApp"
                      >
                        <MessageCircle size={14} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Andamento por Colaborador */}
      <section className="bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-[#EFEBF7] dark:border-[#2E2348] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">
              Andamento por colaborador
            </h2>
            <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-0.5">
              Clique em um colaborador para abrir o cronograma detalhado de chegadas, fotos e pendências.
            </p>
          </div>
          <button
            type="button"
            onClick={() => navigate('/routes')}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#6B21A8] dark:text-[#C084FC] hover:underline cursor-pointer self-start sm:self-auto whitespace-nowrap"
          >
            <span>Abrir tela de Rotas</span>
            <ExternalLink size={13} />
          </button>
        </div>

        {visibleEmployees.length === 0 ? (
          <div className="px-5 py-12 text-center space-y-3">
            <Users size={28} className="mx-auto text-[#948FA8]" />
            <div>
              <p className="text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                Nenhuma rota encontrada para esta data
              </p>
              <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-1">
                Selecione outra data ou organize os clientes na tela de Rotas.
              </p>
            </div>
            <button
              type="button"
              onClick={() => navigate('/routes')}
              className="px-4 py-2 text-xs font-semibold bg-[#6B21A8] hover:bg-[#581C87] text-white rounded-lg cursor-pointer"
            >
              Ir para Rotas
            </button>
          </div>
        ) : (
          <div className="divide-y divide-[#EFEBF7] dark:divide-[#2E2348]">
            {visibleEmployees.map((emp) => {
              const isExpanded = Boolean(expandedEmployeeIds[emp.employeeId]);
              const activeSegmentPct =
                emp.scheduledCount > 0 && emp.liveState === 'on_site'
                  ? Math.min(100 - emp.completionPct, Math.round((1 / emp.scheduledCount) * 100))
                  : 0;

              return (
                <div
                  key={emp.employeeId}
                  ref={(el) => {
                    employeeRowRefs.current[emp.employeeId] = el;
                  }}
                >
                  {/* Linha resumida do colaborador */}
                  <div className="px-5 py-4 hover:bg-[#FAF8FE] dark:hover:bg-[#1D1530] transition-colors">
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                      {/* Identificação e status atual */}
                      <div className="flex items-start gap-3.5 min-w-0 flex-1">
                        <div className="w-10 h-10 rounded-xl bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#6B21A8] dark:text-[#D8B4FE] font-extrabold text-sm flex items-center justify-center shrink-0">
                          {emp.name.charAt(0).toUpperCase()}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <h3 className="text-sm font-bold text-[#1E1B2E] dark:text-[#F4F1FA] truncate">
                              {emp.name}
                            </h3>
                            <span className="text-[#C4B8DC] dark:text-[#4D3D70]" aria-hidden="true">·</span>
                            <span className={`text-xs font-semibold ${getEmployeeStatusColor(emp.liveState)}`}>
                              {emp.liveStateLabel}
                            </span>
                            {emp.currentStopElapsedMinutes !== null && (
                              <>
                                <span className="text-[#C4B8DC] dark:text-[#4D3D70]" aria-hidden="true">·</span>
                                <span className="text-xs font-mono font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                                  {formatCleaningDuration(emp.currentStopElapsedMinutes)} no imóvel
                                </span>
                              </>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#6B6782] dark:text-[#A89EC0] mt-1 tabular-nums">
                            <span>
                              {formatLastSignalLabel(emp.lastSignalAt, routeDate)}
                            </span>
                            {snapshot.isToday &&
                              !emp.isSignalLive &&
                              emp.employeeId === userProfile?.uid &&
                              localGeoStatus.permissionState === 'denied' && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="font-semibold text-amber-700 dark:text-amber-400">
                                    Localização bloqueada neste navegador
                                  </span>
                                </>
                              )}
                            {emp.batteryLevel !== null && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="inline-flex items-center gap-1">
                                  {emp.isCharging ? <BatteryCharging size={12} /> : <Battery size={12} />}
                                  {Math.round(emp.batteryLevel)}%
                                </span>
                              </>
                            )}
                            {emp.estimatedFinishIso && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className={emp.isDelayed ? 'font-semibold text-amber-700 dark:text-amber-400' : ''}>
                                  Previsão término: {formatEstimatedFinishLabel(emp.estimatedFinishIso, new Date(nowTick))}
                                </span>
                              </>
                            )}
                          </div>

                          {/* Barra de progresso da rota do técnico */}
                          <div className="mt-2.5 flex items-center gap-3 max-w-md">
                            <div className="flex-1 h-1.5 bg-[#EFEBF7] dark:bg-[#2A1F42] rounded-full overflow-hidden flex">
                              <div
                                className="h-full bg-emerald-600 dark:bg-emerald-500 transition-all duration-300"
                                style={{ width: `${emp.completionPct}%` }}
                              />
                              {activeSegmentPct > 0 && (
                                <div
                                  className="h-full bg-[#7C3AED] transition-all duration-300"
                                  style={{ width: `${activeSegmentPct}%` }}
                                />
                              )}
                            </div>
                            <span className="text-xs font-mono font-bold text-[#1E1B2E] dark:text-[#F4F1FA] tabular-nums shrink-0">
                              {emp.completedCount}/{emp.scheduledCount} ({emp.completionPct}%)
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Métricas e ações rápidas */}
                      <div className="flex flex-wrap items-center gap-4 lg:gap-6 shrink-0">
                        <div className="flex items-center gap-5 text-xs tabular-nums">
                          <div>
                            <div className="text-[#6B6782] dark:text-[#A89EC0]">Tempo médio</div>
                            <div className="font-bold text-[#1E1B2E] dark:text-[#F4F1FA] mt-0.5">
                              {emp.avgCleaningMinutes !== null
                                ? formatCleaningDuration(emp.avgCleaningMinutes)
                                : '—'}
                            </div>
                          </div>
                          <div>
                            <div className="text-[#6B6782] dark:text-[#A89EC0]">Alertas</div>
                            <div
                              className={`font-bold mt-0.5 ${
                                emp.criticalAlertsCount > 0
                                  ? 'text-red-700 dark:text-red-400'
                                  : emp.alertsCount > 0
                                  ? 'text-amber-700 dark:text-amber-400'
                                  : 'text-emerald-700 dark:text-emerald-400'
                              }`}
                            >
                              {emp.alertsCount === 0 ? 'Nenhum' : `${emp.alertsCount} ativo(s)`}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                          {emp.currentCoords && (
                            <button
                              type="button"
                              onClick={() =>
                                openGoogleMapsCoords(emp.currentCoords!.lat, emp.currentCoords!.lng)
                              }
                              className="p-2 rounded-lg border border-[#E6E2F0] dark:border-[#2E2348] text-[#6B6782] dark:text-[#A89EC0] hover:text-[#6B21A8] dark:hover:text-white cursor-pointer"
                              title="Ver posição atual no mapa"
                              aria-label="Ver posição atual no mapa"
                            >
                              <Navigation size={14} />
                            </button>
                          )}
                          {emp.phone && (
                            <button
                              type="button"
                              onClick={() =>
                                openWhatsApp(
                                  emp.phone!,
                                  `Olá ${emp.name}, acompanhando o andamento da rota de hoje.`
                                )
                              }
                              className="p-2 rounded-lg border border-[#E6E2F0] dark:border-[#2E2348] text-[#6B6782] dark:text-[#A89EC0] hover:text-emerald-600 dark:hover:text-emerald-400 cursor-pointer"
                              title="Enviar WhatsApp ao colaborador"
                              aria-label="Enviar WhatsApp ao colaborador"
                            >
                              <MessageCircle size={14} />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => toggleExpandEmployee(emp.employeeId)}
                            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-[#F5F4F9] dark:bg-[#221938] hover:bg-[#EFEAF9] dark:hover:bg-[#2C2048] text-[#1E1B2E] dark:text-[#F4F1FA] transition-colors cursor-pointer whitespace-nowrap"
                          >
                            <span>{isExpanded ? 'Ocultar' : 'Cronograma'}</span>
                            {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Tabela expandida com o cronograma de paradas do colaborador */}
                  {isExpanded && (
                    <div className="bg-[#FAF9FC] dark:bg-[#130D21] border-t border-[#EFEBF7] dark:border-[#2E2348] px-5 py-4">
                      {emp.stops.length === 0 ? (
                        <p className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
                          Nenhum cliente programado na rota deste colaborador para esta data.
                        </p>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-left border-collapse text-xs">
                            <thead>
                              <tr className="border-b border-[#E6E2F0] dark:border-[#2E2348] text-[#6B6782] dark:text-[#A89EC0]">
                                <th className="py-2 pr-3 font-semibold w-10">#</th>
                                <th className="py-2 pr-4 font-semibold">Cliente</th>
                                <th className="py-2 pr-4 font-semibold">Status</th>
                                <th className="py-2 pr-4 font-semibold">Chegada (GPS) → Término (Foto)</th>
                                <th className="py-2 pr-4 font-semibold text-right">Duração</th>
                                <th className="py-2 font-semibold">Observações</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-[#EFEBF7] dark:divide-[#261C3D]">
                              {emp.stops.map((stop) => (
                                <tr key={stop.id} className="hover:bg-white/70 dark:hover:bg-white/5">
                                  <td className="py-2.5 pr-3 font-mono font-semibold text-[#6B6782] dark:text-[#A89EC0] tabular-nums">
                                    {stop.orderIndex}
                                  </td>
                                  <td className="py-2.5 pr-4">
                                    <div className="font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                                      {stop.clientName}
                                      {stop.isOneOffJob && (
                                        <span className="ml-1.5 text-[11px] font-medium text-[#6B21A8] dark:text-[#C084FC]">
                                          · Avulso
                                        </span>
                                      )}
                                    </div>
                                    {stop.address && (
                                      <div className="text-[11px] text-[#6B6782] dark:text-[#A89EC0] truncate max-w-xs">
                                        {stop.address}
                                      </div>
                                    )}
                                  </td>
                                  <td className="py-2.5 pr-4 whitespace-nowrap font-semibold">
                                    {stop.status === 'completed' ? (
                                      <span className="text-emerald-700 dark:text-emerald-400">
                                        Concluído
                                      </span>
                                    ) : stop.status === 'in_progress' ? (
                                      <span className="text-[#6B21A8] dark:text-[#C084FC]">
                                        No imóvel agora
                                      </span>
                                    ) : (
                                      <span className="text-[#6B6782] dark:text-[#A89EC0]">
                                        Pendente
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-2.5 pr-4 font-mono tabular-nums whitespace-nowrap text-[#1E1B2E] dark:text-[#F4F1FA]">
                                    {stop.status === 'completed' ? (
                                      stop.arrivedAt && stop.finishedAt ? (
                                        `${formatTimeHHMM(stop.arrivedAt)} → ${formatTimeHHMM(stop.finishedAt)}`
                                      ) : stop.finishedAt ? (
                                        `Término ${formatTimeHHMM(stop.finishedAt)}`
                                      ) : (
                                        '—'
                                      )
                                    ) : stop.status === 'in_progress' && stop.liveArrivedAt ? (
                                      `Chegou ${formatTimeHHMM(stop.liveArrivedAt)} (GPS)`
                                    ) : (
                                      '—'
                                    )}
                                  </td>
                                  <td className="py-2.5 pr-4 text-right font-mono font-bold tabular-nums whitespace-nowrap">
                                    {stop.status === 'completed' && stop.durationMinutes !== null && stop.durationMinutes !== undefined ? (
                                      <span
                                        className={
                                          stop.flags.includes('visit_too_fast') ||
                                          stop.flags.includes('visit_too_slow')
                                            ? 'text-amber-700 dark:text-amber-400'
                                            : 'text-emerald-700 dark:text-emerald-400'
                                        }
                                      >
                                        {formatCleaningDuration(stop.durationMinutes)}
                                      </span>
                                    ) : stop.status === 'in_progress' && stop.liveElapsedMinutes ? (
                                      <span className="text-[#6B21A8] dark:text-[#C084FC]">
                                        {formatCleaningDuration(stop.liveElapsedMinutes)}
                                      </span>
                                    ) : (
                                      <span className="text-[#948FA8]">—</span>
                                    )}
                                  </td>
                                  <td className="py-2.5 text-[11px]">
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                      {stop.finishedRemotely && (
                                        <span
                                          className={`font-semibold ${
                                            stop.noGpsStayDetected
                                              ? 'text-red-700 dark:text-red-400'
                                              : 'text-amber-700 dark:text-amber-400'
                                          }`}
                                        >
                                          Baixa fora do local
                                          {stop.finishDistanceMeters
                                            ? ` (${formatDistanceShort(stop.finishDistanceMeters)})`
                                            : ''}
                                          {stop.noGpsStayDetected ? ' · sem GPS no imóvel' : ''}
                                        </span>
                                      )}
                                      {stop.flags.includes('visit_too_fast') && (
                                        <span className="font-semibold text-amber-700 dark:text-amber-400">
                                          Muito rápida
                                        </span>
                                      )}
                                      {stop.flags.includes('visit_too_slow') && (
                                        <span className="font-semibold text-amber-700 dark:text-amber-400">
                                          Muito demorada
                                        </span>
                                      )}
                                      {stop.status === 'pending' &&
                                        stop.distanceFromTechMeters !== null &&
                                        stop.distanceFromTechMeters !== undefined && (
                                          <span className="text-[#6B6782] dark:text-[#A89EC0] tabular-nums">
                                            A {formatDistanceShort(stop.distanceFromTechMeters)} do técnico
                                          </span>
                                        )}
                                      {!stop.finishedRemotely &&
                                        stop.flags.length === 0 &&
                                        stop.status === 'completed' && (
                                          <span className="text-[#6B6782] dark:text-[#A89EC0]">
                                            Dentro do padrão
                                          </span>
                                        )}
                                    </div>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
