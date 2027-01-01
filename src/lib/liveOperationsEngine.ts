import { calculateDistanceMeters } from './backgroundGeolocationService';
import {
  extractRemoteSubmissionInfo,
  extractVisitTiming,
  formatCleaningDuration,
  formatDistanceShort,
  formatTimeHHMM,
  getLocalDateYMD,
  parseCoordinates,
  type LatLngPoint,
} from './visitGeofenceService';

const THRESHOLDS_STORAGE_KEY = 'rs_live_ops_thresholds_v1';

export const DAYS_OF_WEEK_PT = [
  'Domingo',
  'Segunda',
  'Terça',
  'Quarta',
  'Quinta',
  'Sexta',
  'Sábado',
] as const;

export interface LiveOpsThresholds {
  /** Visitas com duração menor que este valor (minutos) geram alerta de visita muito rápida */
  minVisitMinutes: number;
  /** Visitas com duração maior que este valor (minutos) geram alerta de visita muito demorada */
  maxVisitMinutes: number;
  /** Minutos parado fora de clientes pendentes para gerar alerta de ociosidade */
  idleMinutesThreshold: number;
  /** Hora limite do fim do expediente (0–23) para detectar rota atrasada / pendentes no fim do dia */
  workdayEndHour: number;
}

export const DEFAULT_LIVE_OPS_THRESHOLDS: LiveOpsThresholds = {
  minVisitMinutes: 10,
  maxVisitMinutes: 90,
  idleMinutesThreshold: 25,
  workdayEndHour: 18,
};

export function loadLiveOpsThresholds(): LiveOpsThresholds {
  try {
    const raw = localStorage.getItem(THRESHOLDS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_LIVE_OPS_THRESHOLDS };
    const parsed = JSON.parse(raw);
    return {
      minVisitMinutes: clampInt(parsed?.minVisitMinutes, 3, 60, DEFAULT_LIVE_OPS_THRESHOLDS.minVisitMinutes),
      maxVisitMinutes: clampInt(parsed?.maxVisitMinutes, 30, 240, DEFAULT_LIVE_OPS_THRESHOLDS.maxVisitMinutes),
      idleMinutesThreshold: clampInt(parsed?.idleMinutesThreshold, 10, 120, DEFAULT_LIVE_OPS_THRESHOLDS.idleMinutesThreshold),
      workdayEndHour: clampInt(parsed?.workdayEndHour, 14, 22, DEFAULT_LIVE_OPS_THRESHOLDS.workdayEndHour),
    };
  } catch {
    return { ...DEFAULT_LIVE_OPS_THRESHOLDS };
  }
}

export function saveLiveOpsThresholds(next: LiveOpsThresholds): LiveOpsThresholds {
  const safe: LiveOpsThresholds = {
    minVisitMinutes: clampInt(next.minVisitMinutes, 3, 60, DEFAULT_LIVE_OPS_THRESHOLDS.minVisitMinutes),
    maxVisitMinutes: clampInt(next.maxVisitMinutes, 30, 240, DEFAULT_LIVE_OPS_THRESHOLDS.maxVisitMinutes),
    idleMinutesThreshold: clampInt(next.idleMinutesThreshold, 10, 120, DEFAULT_LIVE_OPS_THRESHOLDS.idleMinutesThreshold),
    workdayEndHour: clampInt(next.workdayEndHour, 14, 22, DEFAULT_LIVE_OPS_THRESHOLDS.workdayEndHour),
  };
  try {
    localStorage.setItem(THRESHOLDS_STORAGE_KEY, JSON.stringify(safe));
  } catch {}
  return safe;
}

function clampInt(val: any, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export interface FleetTelemetryEntry {
  userId: string;
  name?: string;
  lat: number;
  lng: number;
  speedKmH?: number;
  accuracy?: number;
  status?: 'em_atendimento' | 'estacionado' | 'deslocamento';
  currentClientName?: string | null;
  batteryLevel?: number | null;
  isCharging?: boolean | null;
  updatedAt?: string;
  isLive?: boolean;
}

export interface FleetTrailPoint {
  lat: number;
  lng: number;
  at: string;
  speedKmH?: number;
}

/**
 * Formata a previsão de término deixando explícito quando a projeção já passa da meia-noite
 * (evita exibir apenas "04:08" durante a tarde sem indicar "amanhã").
 */
export function formatEstimatedFinishLabel(estimatedFinishIso: string | null | undefined, now: Date = new Date()): string {
  if (!estimatedFinishIso) return '—';
  const eta = new Date(estimatedFinishIso);
  if (Number.isNaN(eta.getTime())) return '—';

  const timeStr = formatTimeHHMM(estimatedFinishIso);
  const nowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const etaStart = new Date(eta.getFullYear(), eta.getMonth(), eta.getDate()).getTime();
  const diffDays = Math.round((etaStart - nowStart) / 86400000);

  if (diffDays <= 0) return timeStr;
  if (diffDays === 1) return `amanhã às ${timeStr}`;
  const dayStr = eta.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  return `${dayStr} às ${timeStr}`;
}

/**
 * Formata o texto de último sinal GPS distinguindo sinal de hoje, de dia anterior ou ausente.
 */
export function formatLastSignalLabel(lastSignalAt: string | null | undefined, routeDate: string): string {
  if (!lastSignalAt) return 'Sem sinal GPS hoje';
  const d = new Date(lastSignalAt);
  if (Number.isNaN(d.getTime())) return 'Sem sinal GPS hoje';
  const signalYmd = getLocalDateYMD(d);
  const timeStr = formatTimeHHMM(lastSignalAt);
  if (signalYmd === routeDate) {
    return `Último sinal GPS: ${timeStr}`;
  }
  const dayStr = d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  return `Último sinal GPS: ${dayStr} às ${timeStr}`;
}

/**
 * Extrai a última telemetria e o rastro diário salvos nas colunas `last_location` / `location_updated_at`
 * da tabela `users` como fallback imediato caso a API HTTP de telemetria esteja indisponível.
 */
export function extractTelemetryAndTrailsFromUsers(
  users: any[],
  routeDate: string
): {
  telemetryByEmployee: Record<string, FleetTelemetryEntry>;
  trailsByEmployee: Record<string, FleetTrailPoint[]>;
} {
  const telemetryByEmployee: Record<string, FleetTelemetryEntry> = {};
  const trailsByEmployee: Record<string, FleetTrailPoint[]> = {};
  const nowMs = Date.now();

  for (const u of users || []) {
    const rawLoc = u?.whatsapp_settings?.fleet_telemetry || u?.last_location;
    if (!u?.id || !rawLoc) continue;
    const empId = String(u.id);
    let locObj: any = null;
    if (typeof rawLoc === 'object' && rawLoc !== null) {
      locObj = rawLoc;
    } else if (typeof rawLoc === 'string') {
      try {
        locObj = JSON.parse(rawLoc);
      } catch {
        const parts = rawLoc.split(',');
        if (parts.length >= 2) {
          const parsedLat = parseFloat(parts[0]);
          const parsedLng = parseFloat(parts[1]);
          if (Number.isFinite(parsedLat) && Number.isFinite(parsedLng)) {
            locObj = { lat: parsedLat, lng: parsedLng };
          }
        }
      }
    }

    if (!locObj) continue;

    if (locObj.trailDate === routeDate && Array.isArray(locObj.dailyTrail) && locObj.dailyTrail.length > 0) {
      const validTrail: FleetTrailPoint[] = locObj.dailyTrail
        .filter(
          (pt: any) =>
            pt &&
            Number.isFinite(Number(pt.lat)) &&
            Number.isFinite(Number(pt.lng))
        )
        .map((pt: any) => ({
          lat: Number(pt.lat),
          lng: Number(pt.lng),
          at: String(pt.at || locObj.updatedAt || u.location_updated_at || ''),
          speedKmH: Number(pt.speedKmH || 0),
        }));
      if (validTrail.length > 0) {
        trailsByEmployee[empId] = validTrail;
      }
    }

    const lat = Number(locObj.lat);
    const lng = Number(locObj.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;

    const updatedAt = String(locObj.updatedAt || u.location_updated_at || '');
    const updatedMs = updatedAt ? new Date(updatedAt).getTime() : 0;

    telemetryByEmployee[empId] = {
      userId: empId,
      name: u.name || 'Colaborador',
      lat,
      lng,
      speedKmH: Number(locObj.speedKmH || 0),
      accuracy: Number(locObj.accuracy || 0),
      status:
        locObj.status === 'em_atendimento'
          ? 'em_atendimento'
          : locObj.status === 'estacionado'
          ? 'estacionado'
          : 'deslocamento',
      currentClientName: locObj.currentClientName || null,
      batteryLevel:
        locObj.batteryLevel !== undefined && locObj.batteryLevel !== null
          ? Number(locObj.batteryLevel)
          : null,
      isCharging: typeof locObj.isCharging === 'boolean' ? locObj.isCharging : null,
      updatedAt,
      isLive: updatedMs > 0 && nowMs - updatedMs < 300000,
    };
  }

  return { telemetryByEmployee, trailsByEmployee };
}

/**
 * Mescla múltiplos mapas de telemetria (banco, API HTTP e WebSocket Presence) mantendo
 * sempre a leitura mais recente por colaborador.
 */
export function mergeTelemetryMaps(
  ...sources: Array<Record<string, FleetTelemetryEntry | any> | null | undefined>
): Record<string, FleetTelemetryEntry> {
  const merged: Record<string, FleetTelemetryEntry> = {};
  const nowMs = Date.now();

  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const [key, raw] of Object.entries(src)) {
      if (!raw || typeof raw !== 'object') continue;
      const userId = String(raw.userId || key);
      const lat = Number(raw.lat);
      const lng = Number(raw.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;

      const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : '';
      const incomingMs = updatedAt ? new Date(updatedAt).getTime() : 0;
      const existing = merged[userId];
      const existingMs = existing?.updatedAt ? new Date(existing.updatedAt).getTime() : 0;

      if (!existing || incomingMs >= existingMs) {
        merged[userId] = {
          userId,
          name: raw.name || existing?.name,
          lat,
          lng,
          speedKmH: Number(raw.speedKmH || 0),
          accuracy: Number(raw.accuracy || 0),
          status:
            raw.status === 'em_atendimento'
              ? 'em_atendimento'
              : raw.status === 'estacionado'
              ? 'estacionado'
              : 'deslocamento',
          currentClientName: raw.currentClientName ?? null,
          batteryLevel:
            raw.batteryLevel !== undefined && raw.batteryLevel !== null
              ? Number(raw.batteryLevel)
              : existing?.batteryLevel ?? null,
          isCharging:
            typeof raw.isCharging === 'boolean' ? raw.isCharging : existing?.isCharging ?? null,
          updatedAt: updatedAt || existing?.updatedAt || '',
          isLive: Boolean(raw.isLive) || (incomingMs > 0 && nowMs - incomingMs < 300000),
        };
      }
    }
  }

  return merged;
}

export type LiveAlertType =
  | 'remote_finish'
  | 'visit_too_fast'
  | 'visit_too_slow'
  | 'idle_between_clients'
  | 'route_delayed';

export type LiveAlertSeverity = 'critical' | 'warning';

export interface LiveOpsAlert {
  id: string;
  type: LiveAlertType;
  severity: LiveAlertSeverity;
  employeeId: string;
  employeeName: string;
  employeePhone?: string;
  clientId?: string;
  clientName?: string;
  title: string;
  description: string;
  metricLabel: string;
  timestampIso: string;
  coords?: LatLngPoint | null;
}

export type StopLiveStatus = 'completed' | 'in_progress' | 'pending';

export interface LiveRouteStop {
  id: string;
  orderIndex: number;
  clientId: string;
  clientName: string;
  address: string;
  phone?: string;
  isOneOffJob: boolean;
  coords: LatLngPoint | null;
  status: StopLiveStatus;
  /** Preenchido quando concluído */
  visitId?: string;
  arrivedAt?: string | null;
  finishedAt?: string | null;
  submittedAt?: string | null;
  durationMinutes?: number | null;
  arrivalSource?: string | null;
  finishedRemotely?: boolean;
  finishDistanceMeters?: number | null;
  noGpsStayDetected?: boolean;
  /** Preenchido quando o técnico está no imóvel agora (em andamento via GPS) */
  liveArrivedAt?: string | null;
  liveElapsedMinutes?: number | null;
  /** Distância atual do técnico até este cliente pendente */
  distanceFromTechMeters?: number | null;
  flags: LiveAlertType[];
}

export type EmployeeLiveState =
  | 'on_site'
  | 'moving'
  | 'idle'
  | 'completed'
  | 'offline';

export interface LiveEmployeeOperation {
  employeeId: string;
  name: string;
  phone?: string;
  role: string;
  liveState: EmployeeLiveState;
  liveStateLabel: string;
  currentClientName: string | null;
  currentStopElapsedMinutes: number | null;
  idleMinutes: number | null;
  lastSignalAt: string | null;
  isSignalLive: boolean;
  batteryLevel: number | null;
  isCharging: boolean | null;
  currentCoords: LatLngPoint | null;
  speedKmH: number;
  scheduledCount: number;
  completedCount: number;
  pendingCount: number;
  completionPct: number;
  avgCleaningMinutes: number | null;
  totalCleaningMinutes: number;
  estimatedFinishIso: string | null;
  isDelayed: boolean;
  alertsCount: number;
  criticalAlertsCount: number;
  stops: LiveRouteStop[];
}

export interface LiveOperationsSnapshot {
  routeDate: string;
  isToday: boolean;
  generatedAt: string;
  totalScheduled: number;
  totalCompleted: number;
  totalPending: number;
  completionPct: number;
  activeOnSiteCount: number;
  activeMovingCount: number;
  avgCleaningMinutes: number | null;
  totalAlerts: number;
  criticalAlerts: number;
  warningAlerts: number;
  alertsByType: Record<LiveAlertType, number>;
  alerts: LiveOpsAlert[];
  employees: LiveEmployeeOperation[];
}

const ON_SITE_RADIUS_METERS = 135;
const IDLE_CLUSTER_RADIUS_METERS = 85;
const MIN_DWELL_ON_SITE_MS = 45 * 1000;
const DEFAULT_FALLBACK_VISIT_MINUTES = 35;
const TRANSIT_BUFFER_MINUTES = 10;

function getWeekdayNamePt(routeDate: string): { weekdayName: string; dayIndex: number } {
  const parts = routeDate.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    const now = new Date();
    const idx = now.getDay();
    return { weekdayName: DAYS_OF_WEEK_PT[idx] || 'Segunda', dayIndex: idx };
  }
  const d = new Date(parts[0], parts[1] - 1, parts[2]);
  const idx = d.getDay();
  return { weekdayName: DAYS_OF_WEEK_PT[idx] || 'Segunda', dayIndex: idx };
}

function parseJsonArraySafe(raw: any): any[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [raw];
    } catch {
      return [raw];
    }
  }
  return [];
}

/**
 * Detecta se o técnico está atualmente parado dentro do raio de algum cliente pendente
 * usando a posição atual + rastro GPS do dia.
 */
function detectActiveOnSiteStop(
  currentCoords: LatLngPoint | null,
  trail: FleetTrailPoint[],
  pendingStops: Array<{ clientId: string; clientName: string; coords: LatLngPoint | null }>,
  nowMs: number,
  minFloorMs: number
): { clientId: string; clientName: string; arrivedAtIso: string; elapsedMinutes: number } | null {
  if (!currentCoords || pendingStops.length === 0) return null;

  let closestStop: { clientId: string; clientName: string; coords: LatLngPoint; dist: number } | null = null;
  for (const stop of pendingStops) {
    if (!stop.coords) continue;
    const dist = calculateDistanceMeters(
      currentCoords.lat,
      currentCoords.lng,
      stop.coords.lat,
      stop.coords.lng
    );
    if (dist <= ON_SITE_RADIUS_METERS && (!closestStop || dist < closestStop.dist)) {
      closestStop = {
        clientId: stop.clientId,
        clientName: stop.clientName,
        coords: stop.coords,
        dist,
      };
    }
  }

  if (!closestStop) return null;

  // Caminha de trás para frente no rastro para achar quando ele entrou no raio deste imóvel
  const sortedDesc = [...trail]
    .filter((p) => p && p.at && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

  let arrivalMs = nowMs;
  for (const pt of sortedDesc) {
    const ptMs = new Date(pt.at).getTime();
    if (!Number.isFinite(ptMs)) continue;
    if (minFloorMs > 0 && ptMs < minFloorMs) break;
    if (nowMs - ptMs > 6 * 60 * 60 * 1000) break;

    const dist = calculateDistanceMeters(
      Number(pt.lat),
      Number(pt.lng),
      closestStop.coords.lat,
      closestStop.coords.lng
    );
    const speed = Number(pt.speedKmH || 0);
    if (dist <= ON_SITE_RADIUS_METERS && speed < 10) {
      arrivalMs = ptMs;
    } else if (dist > 150) {
      break;
    }
  }

  const dwellMs = Math.max(0, nowMs - arrivalMs);
  if (dwellMs < MIN_DWELL_ON_SITE_MS && sortedDesc.length >= 2) {
    // Ainda não confirmou 45s de permanência no local
    return null;
  }

  return {
    clientId: closestStop.clientId,
    clientName: closestStop.clientName,
    arrivedAtIso: new Date(arrivalMs).toISOString(),
    elapsedMinutes: Math.max(1, Math.round(dwellMs / 60000)),
  };
}

/**
 * Calcula há quantos minutos o técnico está parado fora de qualquer cliente pendente
 * (ociosidade entre clientes) usando o rastro GPS e o horário da última visita finalizada.
 */
function detectIdleBetweenClientsMinutes(params: {
  currentCoords: LatLngPoint | null;
  speedKmH: number;
  isSignalLive: boolean;
  trail: FleetTrailPoint[];
  lastCompletedVisitMs: number;
  nowMs: number;
  activeOnSite: boolean;
  pendingCount: number;
}): number | null {
  const {
    currentCoords,
    speedKmH,
    isSignalLive,
    trail,
    lastCompletedVisitMs,
    nowMs,
    activeOnSite,
    pendingCount,
  } = params;

  if (activeOnSite || pendingCount === 0) return null;
  if (speedKmH >= 8) return null; // Está em deslocamento real

  // 1. Se temos rastro GPS recente com sinal vivo, mede quanto tempo permaneceu dentro de 85m do ponto atual
  if (isSignalLive && currentCoords && trail.length > 0) {
    const sortedDesc = [...trail]
      .filter((p) => p && p.at && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
      .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

    let stationarySinceMs = nowMs;
    for (const pt of sortedDesc) {
      const ptMs = new Date(pt.at).getTime();
      if (!Number.isFinite(ptMs)) continue;
      if (nowMs - ptMs > 8 * 60 * 60 * 1000) break;

      const distFromCurrent = calculateDistanceMeters(
        Number(pt.lat),
        Number(pt.lng),
        currentCoords.lat,
        currentCoords.lng
      );
      if (distFromCurrent <= IDLE_CLUSTER_RADIUS_METERS && Number(pt.speedKmH || 0) < 10) {
        stationarySinceMs = ptMs;
      } else {
        break;
      }
    }

    const stationaryMin = Math.floor((nowMs - stationarySinceMs) / 60000);
    if (stationaryMin >= 5) {
      return stationaryMin;
    }
  }

  // 2. Fallback: se já finalizou pelo menos 1 cliente hoje, não está em deslocamento e ficou muito tempo sem iniciar o próximo
  if (lastCompletedVisitMs > 0 && nowMs > lastCompletedVisitMs) {
    const gapMin = Math.floor((nowMs - lastCompletedVisitMs) / 60000);
    if (gapMin >= 15 && (!isSignalLive || speedKmH < 8)) {
      return gapMin;
    }
  }

  return null;
}

export function buildLiveOperationsSnapshot(params: {
  routeDate: string;
  employees: any[];
  clients: any[];
  visits: any[];
  oneOffJobs: any[];
  telemetryByEmployee: Record<string, FleetTelemetryEntry>;
  trailsByEmployee: Record<string, FleetTrailPoint[]>;
  thresholds: LiveOpsThresholds;
  now?: Date;
}): LiveOperationsSnapshot {
  const {
    routeDate,
    employees,
    clients,
    visits,
    oneOffJobs,
    telemetryByEmployee,
    trailsByEmployee,
    thresholds,
  } = params;

  const now = params.now || new Date();
  const nowMs = now.getTime();
  const todayYmd = getLocalDateYMD(now);
  const isToday = routeDate === todayYmd;
  const { weekdayName, dayIndex } = getWeekdayNamePt(routeDate);
  const routeOrderName = `system_route_order_${dayIndex}`;

  // Indexa visitas concluídas na data da rota por client_id (mantendo a mais recente de cada cliente)
  const visitByClientId = new Map<string, any>();
  const visitsByEmployeeId = new Map<string, any[]>();
  for (const v of visits || []) {
    if (!v) continue;
    const cId = String(v.client_id || '');
    const eId = String(v.employee_id || '');
    if (cId) {
      const prev = visitByClientId.get(cId);
      const prevMs = prev?.date ? new Date(prev.date).getTime() : 0;
      const curMs = v.date ? new Date(v.date).getTime() : 0;
      if (!prev || curMs >= prevMs) {
        visitByClientId.set(cId, v);
      }
    }
    if (eId) {
      const arr = visitsByEmployeeId.get(eId) || [];
      arr.push(v);
      visitsByEmployeeId.set(eId, arr);
    }
  }

  // Monta lista de técnicos (incluindo quem tem rota, visita ou telemetria hoje)
  const employeeMap = new Map<string, { id: string; name: string; phone?: string; role: string }>();
  for (const emp of employees || []) {
    if (!emp?.id) continue;
    employeeMap.set(String(emp.id), {
      id: String(emp.id),
      name: String(emp.name || 'Colaborador'),
      phone: emp.phone || '',
      role: String(emp.role || 'employee'),
    });
  }

  // Indexa todos os clientes por ID para recuperar nome/endereço/coordenadas mesmo em visitas avulsas ou fora do dia da rota
  const clientById = new Map<string, any>();
  for (const c of clients || []) {
    if (c?.id) clientById.set(String(c.id), c);
  }

  // Inclui também qualquer employee_id encontrado nos clientes ativos ou visitas do dia caso não esteja na lista base
  for (const c of clients || []) {
    if (c?.employee_id && !employeeMap.has(String(c.employee_id))) {
      employeeMap.set(String(c.employee_id), {
        id: String(c.employee_id),
        name: 'Responsável da Rota',
        role: 'employee',
      });
    }
  }
  for (const v of visits || []) {
    if (v?.employee_id && !employeeMap.has(String(v.employee_id))) {
      employeeMap.set(String(v.employee_id), {
        id: String(v.employee_id),
        name: 'Responsável pelo Atendimento',
        role: 'employee',
      });
    }
  }

  // Pré-computa quais client_ids já estão agendados hoje em alguma rota regular para não duplicar visitas
  const scheduledTodayClientIds = new Set<string>();
  for (const client of clients || []) {
    if (!client || client.active === false || !client.employee_id) continue;
    const visitDays: string[] = parseJsonArraySafe(client.visit_days).map(String);
    const extraVisits: any[] = parseJsonArraySafe(client.extra_visits);
    const isMovedAway = extraVisits.some((v: any) => typeof v === 'string' && v.includes(':from:') && v.split(':from:')[1] === routeDate);
    if (isMovedAway) continue;
    const extraDates = extraVisits.map((v: any) => (typeof v === 'string' ? v.split(':from:')[0] : String(v)));
    if (visitDays.includes(weekdayName) || extraDates.includes(routeDate)) {
      scheduledTodayClientIds.add(String(client.id));
    }
  }

  const allAlerts: LiveOpsAlert[] = [];
  const employeeOperations: LiveEmployeeOperation[] = [];

  let globalScheduled = 0;
  let globalCompleted = 0;
  let globalActiveOnSite = 0;
  let globalActiveMoving = 0;
  const globalDurations: number[] = [];

  for (const emp of employeeMap.values()) {
    const empId = emp.id;

    // 1. Filtra clientes regulares agendados para routeDate para este técnico (mesma regra da tela de Rotas)
    const scheduledClients = (clients || []).filter((client: any) => {
      if (!client || client.active === false) return false;
      if (String(client.employee_id || '') !== empId) return false;

      const visitDays: string[] = parseJsonArraySafe(client.visit_days).map(String);
      const extraVisits: any[] = parseJsonArraySafe(client.extra_visits);

      const isMovedAwayFromRouteDate = extraVisits.some((v: any) => {
        if (typeof v !== 'string' || !v.includes(':from:')) return false;
        return v.split(':from:')[1] === routeDate;
      });
      if (isMovedAwayFromRouteDate) return false;

      const extraDates = extraVisits.map((v: any) =>
        typeof v === 'string' ? v.split(':from:')[0] : String(v)
      );

      return visitDays.includes(weekdayName) || extraDates.includes(routeDate);
    });

    // 2. Filtra avulsos agendados para routeDate + lê ordem salva da rota
    const empJobsAll = (oneOffJobs || []).filter(
      (job: any) => String(job?.employee_id || '') === empId
    );
    const orderJob = empJobsAll.find((job: any) => job?.client_name === routeOrderName);
    let savedOrder: string[] = [];
    if (orderJob?.description) {
      try {
        const parsedOrder = JSON.parse(orderJob.description);
        if (Array.isArray(parsedOrder)) savedOrder = parsedOrder.map(String);
      } catch {}
    }

    const scheduledJobs = empJobsAll.filter((job: any) => {
      if (!job || job.client_name?.startsWith('system_route_order')) return false;
      if (job.status === 'cancelado') return false;
      const matchesDate = job.date === routeDate || (typeof job.date === 'string' && job.date.startsWith(routeDate));
      const matchesReturn =
        job.return_date === routeDate ||
        (typeof job.return_date === 'string' && job.return_date.startsWith(routeDate));
      return matchesDate || matchesReturn;
    });

    // Combina clientes + avulsos e ordena conforme ordem da rota
    const combinedRaw = [
      ...scheduledClients.map((c: any) => ({
        id: String(c.id),
        clientName: String(c.name || 'Cliente'),
        address: String(c.address || ''),
        phone: c.phone || '',
        location: c.location,
        isOneOffJob: false,
        raw: c,
      })),
      ...scheduledJobs.map((j: any) => ({
        id: String(j.id),
        clientName: String(j.client_name || j.title || 'Serviço Avulso'),
        address: String(j.address || ''),
        phone: j.client_phone || '',
        location: j.location,
        isOneOffJob: true,
        raw: j,
      })),
    ];

    // Inclui também visitas concluídas hoje por este colaborador em clientes fora da rota regular do dia (ex.: antecipação, teste ou encaixe)
    const combinedIds = new Set(combinedRaw.map((item) => item.id));
    const empVisitsForExtras = visitsByEmployeeId.get(empId) || [];
    for (const v of empVisitsForExtras) {
      const cId = v?.client_id ? String(v.client_id) : '';
      if (!cId || combinedIds.has(cId)) continue;
      // Se esse cliente já está agendado na rota de hoje de outro colaborador, deixa aparecer na rota do titular
      if (scheduledTodayClientIds.has(cId)) continue;
      const clientRec = clientById.get(cId);
      combinedIds.add(cId);
      combinedRaw.push({
        id: cId,
        clientName: String(clientRec?.name || 'Cliente'),
        address: String(clientRec?.address || ''),
        phone: clientRec?.phone || '',
        location: clientRec?.location,
        isOneOffJob: false,
        raw: clientRec || { id: cId },
      });
    }

    if (savedOrder.length > 0) {
      combinedRaw.sort((a, b) => {
        const ia = savedOrder.indexOf(a.id);
        const ib = savedOrder.indexOf(b.id);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return 0;
      });
    }

    // Se é admin/manager sem nenhum cliente agendado nem visita nem telemetria hoje, pula para não poluir
    const tel = telemetryByEmployee[empId] || null;
    const trail = trailsByEmployee[empId] || [];
    const empVisitsToday = visitsByEmployeeId.get(empId) || [];
    if (
      combinedRaw.length === 0 &&
      empVisitsToday.length === 0 &&
      emp.role !== 'employee'
    ) {
      continue;
    }

    const currentCoords: LatLngPoint | null =
      tel && Number.isFinite(Number(tel.lat)) && Number.isFinite(Number(tel.lng)) && !(tel.lat === 0 && tel.lng === 0)
        ? { lat: Number(tel.lat), lng: Number(tel.lng) }
        : null;
    const lastSignalMs = tel?.updatedAt ? new Date(tel.updatedAt).getTime() : 0;
    const isSignalLive =
      isToday &&
      Boolean(tel?.isLive || (Number.isFinite(lastSignalMs) && lastSignalMs > 0 && nowMs - lastSignalMs < 10 * 60 * 1000));
    const speedKmH = Number(tel?.speedKmH || 0);

    // 3. Constrói as paradas e avalia alertas por visita concluída
    const empAlerts: LiveOpsAlert[] = [];
    const empDurations: number[] = [];
    let lastCompletedVisitMs = 0;

    const preliminaryStops: LiveRouteStop[] = combinedRaw.map((item, index) => {
      const coords = parseCoordinates(item.location);
      const visit = visitByClientId.get(item.id) || null;
      const isJobDone =
        item.isOneOffJob &&
        (item.raw?.status === 'concluido' ||
          item.raw?.status === 'completed' ||
          item.raw?.status === 'pago' ||
          item.raw?.status === 'paid');
      const isCompleted = Boolean(visit) || isJobDone;

      const flags: LiveAlertType[] = [];

      if (isCompleted) {
        const timing = visit ? extractVisitTiming(visit.location) : null;
        const remoteInfo = visit ? extractRemoteSubmissionInfo(visit.location) : null;

        const finishedAtIso =
          timing?.finishedAt ||
          visit?.date ||
          (isJobDone ? item.raw?.updated_at || null : null);
        const finishedMs = finishedAtIso ? new Date(finishedAtIso).getTime() : 0;
        if (Number.isFinite(finishedMs) && finishedMs > lastCompletedVisitMs) {
          lastCompletedVisitMs = finishedMs;
        }

        const durationMin = timing?.durationMinutes ?? null;
        if (durationMin !== null) {
          empDurations.push(durationMin);
          globalDurations.push(durationMin);
        }

        const visitCoords = parseCoordinates(visit?.location);
        const directDistanceMeters =
          visitCoords && coords
            ? Math.round(calculateDistanceMeters(visitCoords.lat, visitCoords.lng, coords.lat, coords.lng))
            : null;
        const finishDist =
          timing?.finishDistanceMeters ??
          remoteInfo?.finishDistanceMeters ??
          (directDistanceMeters !== null && directDistanceMeters > 150 ? directDistanceMeters : null);
        const isRemote = Boolean(
          timing?.finishedRemotely ||
            remoteInfo?.finishedRemotely ||
            (directDistanceMeters !== null && directDistanceMeters > 150)
        );
        const noGpsStay = Boolean(
          remoteInfo?.noGpsStayDetected || (isRemote && !timing?.arrivedAt)
        );

        if (isRemote) {
          flags.push('remote_finish');
          empAlerts.push({
            id: `remote_${empId}_${item.id}`,
            type: 'remote_finish',
            severity: noGpsStay ? 'critical' : 'warning',
            employeeId: empId,
            employeeName: emp.name,
            employeePhone: emp.phone,
            clientId: item.id,
            clientName: item.clientName,
            title: noGpsStay
              ? 'Baixa fora do local sem GPS no imóvel'
              : 'Baixa enviada fora do local do cliente',
            description: noGpsStay
              ? `${emp.name} finalizou ${item.clientName} a ${formatDistanceShort(finishDist) || 'longa distância'} sem registro de passagem GPS no imóvel.`
              : `${emp.name} enviou o relatório de ${item.clientName} a ${formatDistanceShort(finishDist) || 'distância'} (chegada confirmada pelo GPS às ${formatTimeHHMM(timing?.arrivedAt)}).`,
            metricLabel: finishDist ? `${formatDistanceShort(finishDist)} do imóvel` : 'Fora do raio',
            timestampIso: timing?.submittedAt || remoteInfo?.submittedAt || finishedAtIso || now.toISOString(),
            coords: parseCoordinates(visit?.location) || coords,
          });
        }

        if (durationMin !== null && durationMin < thresholds.minVisitMinutes) {
          flags.push('visit_too_fast');
          empAlerts.push({
            id: `fast_${empId}_${item.id}`,
            type: 'visit_too_fast',
            severity: 'warning',
            employeeId: empId,
            employeeName: emp.name,
            employeePhone: emp.phone,
            clientId: item.id,
            clientName: item.clientName,
            title: 'Visita muito rápida',
            description: `${emp.name} concluiu ${item.clientName} em ${formatCleaningDuration(durationMin)} (abaixo do mínimo de ${thresholds.minVisitMinutes} min).`,
            metricLabel: `${formatCleaningDuration(durationMin)} (${formatTimeHHMM(timing?.arrivedAt)} → ${formatTimeHHMM(timing?.finishedAt)})`,
            timestampIso: finishedAtIso || now.toISOString(),
            coords,
          });
        } else if (durationMin !== null && durationMin > thresholds.maxVisitMinutes) {
          flags.push('visit_too_slow');
          empAlerts.push({
            id: `slow_${empId}_${item.id}`,
            type: 'visit_too_slow',
            severity: 'warning',
            employeeId: empId,
            employeeName: emp.name,
            employeePhone: emp.phone,
            clientId: item.id,
            clientName: item.clientName,
            title: 'Visita muito demorada',
            description: `${emp.name} levou ${formatCleaningDuration(durationMin)} em ${item.clientName} (acima do limite de ${thresholds.maxVisitMinutes} min).`,
            metricLabel: `${formatCleaningDuration(durationMin)} (${formatTimeHHMM(timing?.arrivedAt)} → ${formatTimeHHMM(timing?.finishedAt)})`,
            timestampIso: finishedAtIso || now.toISOString(),
            coords,
          });
        }

        return {
          id: item.id,
          orderIndex: index + 1,
          clientId: item.id,
          clientName: item.clientName,
          address: item.address,
          phone: item.phone,
          isOneOffJob: item.isOneOffJob,
          coords,
          status: 'completed',
          visitId: visit?.id,
          arrivedAt: timing?.arrivedAt || null,
          finishedAt: finishedAtIso,
          submittedAt: timing?.submittedAt || remoteInfo?.submittedAt || null,
          durationMinutes: durationMin,
          arrivalSource: timing?.arrivalSource || null,
          finishedRemotely: isRemote,
          finishDistanceMeters: finishDist,
          noGpsStayDetected: noGpsStay,
          flags,
        };
      }

      const distanceFromTechMeters =
        isToday && isSignalLive && currentCoords && coords
          ? Math.round(
              calculateDistanceMeters(currentCoords.lat, currentCoords.lng, coords.lat, coords.lng)
            )
          : null;

      return {
        id: item.id,
        orderIndex: index + 1,
        clientId: item.id,
        clientName: item.clientName,
        address: item.address,
        phone: item.phone,
        isOneOffJob: item.isOneOffJob,
        coords,
        status: 'pending',
        distanceFromTechMeters,
        flags,
      };
    });

    // 4. Detecta se o colaborador está DENTRO de algum cliente pendente agora (somente se visualizando hoje)
    const pendingStops = preliminaryStops.filter((s) => s.status === 'pending');
    const activeOnSite =
      isToday && isSignalLive
        ? detectActiveOnSiteStop(
            currentCoords,
            trail,
            pendingStops.map((s) => ({ clientId: s.clientId, clientName: s.clientName, coords: s.coords })),
            nowMs,
            lastCompletedVisitMs
          )
        : null;

    if (activeOnSite) {
      const targetStop = preliminaryStops.find((s) => s.clientId === activeOnSite.clientId);
      if (targetStop) {
        targetStop.status = 'in_progress';
        targetStop.liveArrivedAt = activeOnSite.arrivedAtIso;
        targetStop.liveElapsedMinutes = activeOnSite.elapsedMinutes;

        // Se já passou do tempo máximo de limpeza no local agora, alerta em tempo real
        if (activeOnSite.elapsedMinutes > thresholds.maxVisitMinutes) {
          targetStop.flags.push('visit_too_slow');
          empAlerts.push({
            id: `live_slow_${empId}_${targetStop.clientId}`,
            type: 'visit_too_slow',
            severity: 'warning',
            employeeId: empId,
            employeeName: emp.name,
            employeePhone: emp.phone,
            clientId: targetStop.clientId,
            clientName: targetStop.clientName,
            title: 'Atendimento prolongado em andamento',
            description: `${emp.name} está em ${targetStop.clientName} há ${formatCleaningDuration(activeOnSite.elapsedMinutes)} (chegou às ${formatTimeHHMM(activeOnSite.arrivedAtIso)}).`,
            metricLabel: `${formatCleaningDuration(activeOnSite.elapsedMinutes)} no local`,
            timestampIso: activeOnSite.arrivedAtIso,
            coords: targetStop.coords,
          });
        }
      }
    }

    const scheduledCount = preliminaryStops.length;
    const completedCount = preliminaryStops.filter((s) => s.status === 'completed').length;
    const pendingCount = scheduledCount - completedCount;
    const completionPct = scheduledCount > 0 ? Math.round((completedCount / scheduledCount) * 100) : 0;

    globalScheduled += scheduledCount;
    globalCompleted += completedCount;

    const avgCleaningMinutes =
      empDurations.length > 0
        ? Math.round(empDurations.reduce((acc, v) => acc + v, 0) / empDurations.length)
        : null;
    const totalCleaningMinutes = empDurations.reduce((acc, v) => acc + v, 0);

    // 5. Alerta de colaborador parado muito tempo entre clientes (somente hoje, com pendentes e fora de cliente)
    const idleMinutes =
      isToday && pendingCount > 0
        ? detectIdleBetweenClientsMinutes({
            currentCoords,
            speedKmH,
            isSignalLive,
            trail,
            lastCompletedVisitMs,
            nowMs,
            activeOnSite: Boolean(activeOnSite),
            pendingCount,
          })
        : null;

    const currentHour = now.getHours();
    const isWithinWorkdayWindow = currentHour >= 7 && currentHour <= thresholds.workdayEndHour + 2;

    if (
      isToday &&
      isWithinWorkdayWindow &&
      idleMinutes !== null &&
      idleMinutes >= thresholds.idleMinutesThreshold
    ) {
      empAlerts.push({
        id: `idle_${empId}`,
        type: 'idle_between_clients',
        severity: idleMinutes >= thresholds.idleMinutesThreshold * 1.8 ? 'critical' : 'warning',
        employeeId: empId,
        employeeName: emp.name,
        employeePhone: emp.phone,
        title: 'Colaborador parado entre clientes',
        description: `${emp.name} está sem movimentação/atendimento há ${formatCleaningDuration(idleMinutes)} com ${pendingCount} cliente(s) pendente(s) na rota.`,
        metricLabel: `${formatCleaningDuration(idleMinutes)} parado`,
        timestampIso: now.toISOString(),
        coords: currentCoords,
      });
    }

    // 6. Projeção de término (ETA) e alerta de rota atrasada / pendentes no fim do dia
    let estimatedFinishIso: string | null = null;
    let isDelayed = false;

    if (isToday && pendingCount > 0) {
      const minutesPerStop = (avgCleaningMinutes || DEFAULT_FALLBACK_VISIT_MINUTES) + TRANSIT_BUFFER_MINUTES;
      const remainingMinutes = Math.max(
        10,
        pendingCount * minutesPerStop - (activeOnSite?.elapsedMinutes || 0)
      );
      const etaMs = nowMs + remainingMinutes * 60000;
      estimatedFinishIso = new Date(etaMs).toISOString();

      const workdayEnd = new Date(now);
      workdayEnd.setHours(thresholds.workdayEndHour, 0, 0, 0);
      const workdayEndMs = workdayEnd.getTime();

      const pastWorkdayWithPending = nowMs >= workdayEndMs;
      const lateAfternoonProjectedOvertime =
        currentHour >= Math.max(13, thresholds.workdayEndHour - 4) &&
        etaMs > workdayEndMs + 15 * 60000;
      const lateMorningZeroProgress =
        currentHour >= 11 && completedCount === 0 && scheduledCount >= 3 && !activeOnSite;

      if (pastWorkdayWithPending || lateAfternoonProjectedOvertime || lateMorningZeroProgress) {
        isDelayed = true;
        const etaLabel = formatEstimatedFinishLabel(estimatedFinishIso, now);
        const reasonDesc = pastWorkdayWithPending
          ? `${emp.name} ainda tem ${pendingCount} de ${scheduledCount} cliente(s) pendente(s) após as ${String(thresholds.workdayEndHour).padStart(2, '0')}:00.`
          : lateMorningZeroProgress
          ? `${emp.name} ainda não concluiu nenhum dos ${scheduledCount} atendimentos previstos hoje.`
          : `${emp.name} tem ${pendingCount} pendente(s) — previsão de término ${etaLabel.includes('às') ? etaLabel : `às ${etaLabel}`} (após as ${String(thresholds.workdayEndHour).padStart(2, '0')}:00).`;

        empAlerts.push({
          id: `delay_${empId}`,
          type: 'route_delayed',
          severity: pastWorkdayWithPending ? 'critical' : 'warning',
          employeeId: empId,
          employeeName: emp.name,
          employeePhone: emp.phone,
          title: pastWorkdayWithPending
            ? 'Clientes pendentes no fim do dia'
            : 'Rota com risco de atraso',
          description: reasonDesc,
          metricLabel: `${pendingCount} pendente(s) · Prev. ${etaLabel}`,
          timestampIso: now.toISOString(),
          coords: currentCoords,
        });
      }
    }

    // Determina estado consolidado do colaborador
    let liveState: EmployeeLiveState = 'offline';
    let liveStateLabel = 'Sem sinal GPS recente';

    if (scheduledCount > 0 && pendingCount === 0) {
      liveState = 'completed';
      liveStateLabel = 'Rota concluída';
    } else if (activeOnSite) {
      liveState = 'on_site';
      liveStateLabel = `Em atendimento · ${activeOnSite.clientName}`;
      globalActiveOnSite += 1;
    } else if (isSignalLive && speedKmH >= 8) {
      liveState = 'moving';
      liveStateLabel = `Em deslocamento (${Math.round(speedKmH)} km/h)`;
      globalActiveMoving += 1;
    } else if (isSignalLive && idleMinutes !== null && idleMinutes >= thresholds.idleMinutesThreshold) {
      liveState = 'idle';
      liveStateLabel = `Parado há ${formatCleaningDuration(idleMinutes)}`;
    } else if (isSignalLive) {
      liveState = tel?.status === 'em_atendimento' ? 'on_site' : 'moving';
      liveStateLabel =
        tel?.currentClientName
          ? `Em atendimento · ${tel.currentClientName}`
          : 'Online em rota';
      if (liveState === 'on_site') globalActiveOnSite += 1;
      else globalActiveMoving += 1;
    } else if (!isToday) {
      liveState = pendingCount === 0 && scheduledCount > 0 ? 'completed' : 'offline';
      liveStateLabel = pendingCount === 0 && scheduledCount > 0 ? 'Rota concluída' : 'Histórico do dia';
    }

    allAlerts.push(...empAlerts);

    employeeOperations.push({
      employeeId: empId,
      name: emp.name,
      phone: emp.phone,
      role: emp.role,
      liveState,
      liveStateLabel,
      currentClientName: activeOnSite?.clientName || tel?.currentClientName || null,
      currentStopElapsedMinutes: activeOnSite?.elapsedMinutes ?? null,
      idleMinutes,
      lastSignalAt: tel?.updatedAt || null,
      isSignalLive,
      batteryLevel:
        tel?.batteryLevel !== undefined && tel?.batteryLevel !== null
          ? Number(tel.batteryLevel)
          : null,
      isCharging: typeof tel?.isCharging === 'boolean' ? tel.isCharging : null,
      currentCoords,
      speedKmH: Math.round(speedKmH),
      scheduledCount,
      completedCount,
      pendingCount,
      completionPct,
      avgCleaningMinutes,
      totalCleaningMinutes,
      estimatedFinishIso,
      isDelayed,
      alertsCount: empAlerts.length,
      criticalAlertsCount: empAlerts.filter((a) => a.severity === 'critical').length,
      stops: preliminaryStops,
    });
  }

  // Ordena técnicos: críticos primeiro -> alertas -> com rota hoje -> nome
  employeeOperations.sort((a, b) => {
    if (b.criticalAlertsCount !== a.criticalAlertsCount) return b.criticalAlertsCount - a.criticalAlertsCount;
    if (b.alertsCount !== a.alertsCount) return b.alertsCount - a.alertsCount;
    if (b.scheduledCount !== a.scheduledCount) return b.scheduledCount - a.scheduledCount;
    return a.name.localeCompare(b.name, 'pt-BR');
  });

  // Ordena alertas: críticos primeiro -> mais recentes
  allAlerts.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'critical' ? -1 : 1;
    return new Date(b.timestampIso).getTime() - new Date(a.timestampIso).getTime();
  });

  const alertsByType: Record<LiveAlertType, number> = {
    remote_finish: 0,
    visit_too_fast: 0,
    visit_too_slow: 0,
    idle_between_clients: 0,
    route_delayed: 0,
  };
  for (const al of allAlerts) {
    alertsByType[al.type] = (alertsByType[al.type] || 0) + 1;
  }

  const totalPending = Math.max(0, globalScheduled - globalCompleted);
  const completionPct = globalScheduled > 0 ? Math.round((globalCompleted / globalScheduled) * 100) : 0;
  const avgCleaningMinutes =
    globalDurations.length > 0
      ? Math.round(globalDurations.reduce((acc, v) => acc + v, 0) / globalDurations.length)
      : null;

  return {
    routeDate,
    isToday,
    generatedAt: now.toISOString(),
    totalScheduled: globalScheduled,
    totalCompleted: globalCompleted,
    totalPending,
    completionPct,
    activeOnSiteCount: globalActiveOnSite,
    activeMovingCount: globalActiveMoving,
    avgCleaningMinutes,
    totalAlerts: allAlerts.length,
    criticalAlerts: allAlerts.filter((a) => a.severity === 'critical').length,
    warningAlerts: allAlerts.filter((a) => a.severity === 'warning').length,
    alertsByType,
    alerts: allAlerts,
    employees: employeeOperations,
  };
}
