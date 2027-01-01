import { calculateDistanceMeters } from './backgroundGeolocationService';
import { getApiUrl } from './apiConfig';
import { getAuthHeaders } from './authFetch';

const GEOFENCE_TARGETS_STORAGE_KEY = 'rs_visit_geofence_targets_v1';
const VISIT_ARRIVALS_STORAGE_KEY = 'rs_visit_arrivals_v1';
const VISIT_FINISHED_STATE_STORAGE_KEY = 'rs_visit_finished_state_v1';

// Raio padrão de cerca virtual ao redor da casa do cliente (metros)
export const DEFAULT_GEOFENCE_RADIUS_METERS = 100;
// Raio máximo dinâmico quando o GPS está com precisão moderada (ex.: condomínio / garagem)
const MAX_DYNAMIC_RADIUS_METERS = 135;
// Distância máxima para considerar dois clientes como vizinhos com raios sobrepostos
const NEIGHBOR_OVERLAP_RADIUS_METERS = 160;
// Ignora leituras de GPS muito imprecisas para evitar falsas chegadas
const MAX_ACCURACY_FOR_GEOFENCE_METERS = 95;
// Velocidade acima da qual o técnico está claramente em deslocamento de carro/moto (passando na rua)
const MAX_ARRIVAL_SPEED_KMH = 10;
// Tempo mínimo dentro do raio para confirmar que realmente parou no cliente (evita lombada/semáforo)
const MIN_DWELL_TO_CONFIRM_MS = 45 * 1000;
// Distância acima da qual consideramos que o técnico saiu da casa do cliente
const EXIT_HYSTERESIS_METERS = 150;
// Se saiu do local (>150m) e voltou após >= 5 minutos, inicia nova permanência (descarta passagem anterior)
const NEW_STAY_GAP_MS = 5 * 60 * 1000;
// Janela máxima razoável de permanência contínua para uma limpeza (6 horas)
const MAX_REASONABLE_STAY_MS = 6 * 60 * 60 * 1000;
// Janela de busca no rastro GPS do mesmo dia (para baixas feitas mais tarde, ex.: no fim do dia)
const MAX_SAME_DAY_TRAIL_LOOKBACK_MS = 18 * 60 * 60 * 1000;
// Quantos dias manter registros locais de chegada no localStorage
const MAX_STORAGE_DAYS = 7;

export type ArrivalSource =
  | 'gps_geofence'
  | 'gps_background_trail'
  | 'attendance_opened';

export interface LatLngPoint {
  lat: number;
  lng: number;
}

export interface GeofenceTarget {
  clientId: string;
  clientName: string;
  lat: number;
  lng: number;
  routeDate: string;
}

export interface ClientArrivalRecord {
  routeDate: string;
  clientId: string;
  clientName: string;
  employeeId?: string;
  /** Momento de chegada da permanência atual no cliente (ISO) */
  arrivedAt: string;
  /** Primeira detecção do dia (para referência) */
  firstDetectedAt: string;
  /** Última vez que o GPS confirmou presença dentro do raio */
  lastSeenInsideAt: string;
  /** Se o técnico chegou a sair da cerca virtual (>150m) depois de entrar */
  leftZoneAt?: string | null;
  /** Confirmado após permanecer >= 45s no local ou abrir atendimento (false = passagem ainda não confirmada) */
  confirmed?: boolean;
  source: ArrivalSource;
  minDistanceMeters: number | null;
  arrivalCoords: LatLngPoint | null;
  geofenceRadiusMeters: number;
  /** Momento em que o técnico abriu a ficha de atendimento manualmente */
  openedAt?: string | null;
  updatedAt: string;
}

export interface VisitTimingMetadata {
  arrivedAt: string;
  finishedAt: string;
  durationSeconds: number;
  durationMinutes: number;
  arrivalSource: ArrivalSource;
  arrivalDistanceMeters?: number | null;
  finishDistanceMeters?: number | null;
  geofenceRadiusMeters?: number;
  /** true quando o relatório foi finalizado longe do imóvel (>150m), usando a saída real do GPS */
  finishedRemotely?: boolean;
  /** Horário real em que o colaborador enviou o relatório no app (quando diferente da saída GPS) */
  submittedAt?: string;
}

export interface RemoteSubmissionInfo {
  finishedRemotely: boolean;
  finishDistanceMeters: number | null;
  submittedAt?: string;
  noGpsStayDetected?: boolean;
}

export interface EnrichedVisitLocation {
  lat: number;
  lng: number;
  arrivedAt?: string;
  finishedAt?: string;
  durationSeconds?: number;
  durationMinutes?: number;
  arrivalSource?: ArrivalSource;
  arrivalDistanceMeters?: number | null;
  finishDistanceMeters?: number | null;
  geofenceRadiusMeters?: number;
  finishedRemotely?: boolean;
  submittedAt?: string;
  noGpsStayDetected?: boolean;
}

interface StoredTargetsPayload {
  routeDate: string;
  updatedAt: string;
  targets: GeofenceTarget[];
}

interface RouteFinishedState {
  routeDate: string;
  employeeKey: string;
  lastFinishedAt: string;
  lastFinishedClientId: string;
  lastFinishedCoords: LatLngPoint | null;
  completedClientIds: string[];
  updatedAt: string;
}

type ArrivalsMap = Record<string, ClientArrivalRecord>;
type FinishedStateMap = Record<string, RouteFinishedState>;

export function getLocalDateYMD(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Converte qualquer formato salvo em clients.location ou visits.location para { lat, lng }.
 * Suporta: "lat,lng", { lat, lng }, { latitude, longitude }, JSON stringificado e links do Google Maps.
 */
export function parseCoordinates(raw: any): LatLngPoint | null {
  if (!raw) return null;

  if (typeof raw === 'object') {
    const lat = Number(raw.lat ?? raw.latitude);
    const lng = Number(raw.lng ?? raw.longitude ?? raw.lon);
    if (isValidLatLng(lat, lng)) {
      return { lat, lng };
    }
    return null;
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;

    if (trimmed.startsWith('{')) {
      try {
        return parseCoordinates(JSON.parse(trimmed));
      } catch {}
    }

    // Formato direto "lat,lng"
    const directMatch = trimmed.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (directMatch) {
      const lat = parseFloat(directMatch[1]);
      const lng = parseFloat(directMatch[2]);
      if (isValidLatLng(lat, lng)) return { lat, lng };
    }

    // Links do Google Maps (@lat,lng ou q=lat,lng ou ll=lat,lng)
    const urlMatch = trimmed.match(/(?:@|q=|ll=)(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
    if (urlMatch) {
      const lat = parseFloat(urlMatch[1]);
      const lng = parseFloat(urlMatch[2]);
      if (isValidLatLng(lat, lng)) return { lat, lng };
    }
  }

  return null;
}

function isValidLatLng(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

function makeArrivalKey(routeDate: string, clientId: string): string {
  return `${routeDate}::${clientId}`;
}

function makeFinishedStateKey(routeDate: string, employeeId?: string): string {
  return `${routeDate}::${employeeId ? String(employeeId) : 'default'}`;
}

function readFinishedStateMap(): FinishedStateMap {
  try {
    const raw = localStorage.getItem(VISIT_FINISHED_STATE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeFinishedStateMap(map: FinishedStateMap): void {
  try {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - MAX_STORAGE_DAYS);
    const cutoffYmd = getLocalDateYMD(cutoff);

    const pruned: FinishedStateMap = {};
    for (const [key, state] of Object.entries(map)) {
      if (state && state.routeDate && state.routeDate >= cutoffYmd) {
        pruned[key] = state;
      }
    }
    localStorage.setItem(VISIT_FINISHED_STATE_STORAGE_KEY, JSON.stringify(pruned));
  } catch {}
}

export function getRouteFinishedState(
  routeDate: string,
  employeeId?: string
): RouteFinishedState | null {
  const map = readFinishedStateMap();
  const specific = employeeId ? map[makeFinishedStateKey(routeDate, employeeId)] : null;
  const fallback = map[makeFinishedStateKey(routeDate)];

  if (specific && fallback) {
    const sMs = new Date(specific.lastFinishedAt).getTime();
    const fMs = new Date(fallback.lastFinishedAt).getTime();
    const mergedCompleted = Array.from(
      new Set([...(specific.completedClientIds || []), ...(fallback.completedClientIds || [])])
    );
    const latest = fMs > sMs ? fallback : specific;
    return { ...latest, completedClientIds: mergedCompleted };
  }

  return specific || fallback || null;
}

function isGpsArrivalRecord(rec: ClientArrivalRecord | null | undefined): rec is ClientArrivalRecord {
  return Boolean(
    rec && (rec.source === 'gps_geofence' || rec.source === 'gps_background_trail')
  );
}

function readArrivalsMap(): ArrivalsMap {
  try {
    const raw = localStorage.getItem(VISIT_ARRIVALS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    // Ignora registros legados criados apenas por abertura manual da ficha (apenas GPS conta chegada)
    const cleaned: ArrivalsMap = {};
    let hadLegacy = false;
    for (const [key, rec] of Object.entries(parsed as ArrivalsMap)) {
      if (isGpsArrivalRecord(rec)) {
        cleaned[key] = rec;
      } else {
        hadLegacy = true;
      }
    }
    if (hadLegacy) {
      try {
        localStorage.setItem(VISIT_ARRIVALS_STORAGE_KEY, JSON.stringify(cleaned));
      } catch {}
    }
    return cleaned;
  } catch {
    return {};
  }
}

function writeArrivalsMap(map: ArrivalsMap): void {
  try {
    // Limpa registros com mais de 7 dias e qualquer registro que não seja de GPS
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - MAX_STORAGE_DAYS);
    const cutoffYmd = getLocalDateYMD(cutoff);

    const pruned: ArrivalsMap = {};
    for (const [key, rec] of Object.entries(map)) {
      if (isGpsArrivalRecord(rec) && rec.routeDate && rec.routeDate >= cutoffYmd) {
        pruned[key] = rec;
      }
    }
    localStorage.setItem(VISIT_ARRIVALS_STORAGE_KEY, JSON.stringify(pruned));
    window.dispatchEvent(new CustomEvent('visit_arrival_updated'));
  } catch {}
}

/**
 * Registra os clientes da rota com coordenadas GPS válidas para monitoramento de cerca virtual.
 */
export function syncRouteGeofenceTargets(
  routeDate: string,
  clients: Array<{ id: string; name?: string; location?: any; lat?: any; lng?: any }>
): GeofenceTarget[] {
  const targets: GeofenceTarget[] = [];
  const seen = new Set<string>();

  for (const client of clients) {
    if (!client?.id || seen.has(String(client.id))) continue;
    const coords =
      parseCoordinates(client.location) ||
      parseCoordinates({ lat: client.lat, lng: client.lng });
    if (!coords) continue;

    seen.add(String(client.id));
    targets.push({
      clientId: String(client.id),
      clientName: String(client.name || 'Cliente'),
      lat: coords.lat,
      lng: coords.lng,
      routeDate,
    });
  }

  try {
    const payload: StoredTargetsPayload = {
      routeDate,
      updatedAt: new Date().toISOString(),
      targets,
    };
    localStorage.setItem(GEOFENCE_TARGETS_STORAGE_KEY, JSON.stringify(payload));
  } catch {}

  return targets;
}

export function getStoredGeofenceTargets(routeDate?: string): GeofenceTarget[] {
  try {
    const raw = localStorage.getItem(GEOFENCE_TARGETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: StoredTargetsPayload = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.targets)) return [];
    const expectedDate = routeDate || getLocalDateYMD();
    // Se os alvos são de hoje (ou do routeDate pedido), retorna diretamente
    if (parsed.routeDate === expectedDate) {
      return parsed.targets;
    }
    // Se o técnico ainda não abriu a tela de rotas hoje, ainda podemos aproveitar os alvos salvos recentemente
    return parsed.targets.map((t) => ({ ...t, routeDate: expectedDate }));
  } catch {
    return [];
  }
}

export function getClientArrivalRecord(
  routeDate: string,
  clientId: string,
  includeUnconfirmed = false
): ClientArrivalRecord | null {
  const map = readArrivalsMap();
  const rec = map[makeArrivalKey(routeDate, String(clientId))] || null;
  if (!isGpsArrivalRecord(rec)) return null;
  if (!includeUnconfirmed && rec.confirmed === false) return null;
  return rec;
}

export function getAllArrivalRecordsForDate(
  routeDate: string
): Record<string, ClientArrivalRecord> {
  const map = readArrivalsMap();
  const result: Record<string, ClientArrivalRecord> = {};
  for (const rec of Object.values(map)) {
    if (isGpsArrivalRecord(rec) && rec.routeDate === routeDate && rec.clientId && rec.confirmed !== false) {
      result[String(rec.clientId)] = rec;
    }
  }
  return result;
}

export function clearClientArrivalRecord(routeDate: string, clientId: string): void {
  const map = readArrivalsMap();
  const key = makeArrivalKey(routeDate, String(clientId));
  if (map[key]) {
    delete map[key];
    writeArrivalsMap(map);
  }
}

/**
 * Chamado ao finalizar a visita de um cliente (online ou offline):
 * - Remove o registro de chegada do cliente finalizado e marca-o como concluído no dia.
 * - Salva o horário de término como piso mínimo para o próximo atendimento do mesmo colaborador.
 * - Se houver clientes vizinhos no mesmo raio sobreposto (ex.: casa ao lado), reancora o início
 *   deles para o horário exato de término deste cliente (evitando contagem dupla de tempo),
 *   exigindo nova confirmação de permanência caso o colaborador siga para lá ou descartando se for embora.
 * - Descarta registros antigos pendentes de clientes distantes que ficaram para trás.
 */
export function recordVisitFinishedForGeofence(params: {
  routeDate: string;
  clientId: string;
  finishedAtIso: string;
  finishCoords?: LatLngPoint | null;
  clientCoords?: LatLngPoint | null;
  employeeId?: string;
  finishedRemotely?: boolean;
}): void {
  const {
    routeDate,
    clientId,
    finishedAtIso,
    finishCoords,
    clientCoords,
    employeeId,
    finishedRemotely = false,
  } = params;
  const finishedMs = new Date(finishedAtIso).getTime();
  const safeFinishedIso = Number.isFinite(finishedMs) ? finishedAtIso : new Date().toISOString();
  const safeFinishedMs = new Date(safeFinishedIso).getTime();
  const nowIso = new Date().toISOString();

  // 1. Atualiza o estado de atendimentos concluídos para este colaborador na data da rota
  const finishedMap = readFinishedStateMap();
  const stateKey = makeFinishedStateKey(routeDate, employeeId);
  const prev = finishedMap[stateKey];
  const prevMs = prev ? new Date(prev.lastFinishedAt).getTime() : 0;

  const completedSet = new Set<string>(prev?.completedClientIds || []);
  completedSet.add(String(clientId));

  // Quando a baixa foi feita remotamente (ex.: em casa no fim do dia), NÃO sobrescreve o piso de término
  // presencial nem apaga permanências confirmadas de outros clientes visitados mais cedo.
  // Se houver um cliente vizinho sobreposto cujo intervalo engloba o horário da foto deste cliente,
  // reancora apenas esse vizinho para o horário da foto deste cliente (evitando contagem dupla).
  if (finishedRemotely) {
    finishedMap[stateKey] = {
      routeDate,
      employeeKey: employeeId ? String(employeeId) : 'default',
      lastFinishedAt: prev?.lastFinishedAt || '',
      lastFinishedClientId: prev?.lastFinishedClientId || '',
      lastFinishedCoords: prev?.lastFinishedCoords || null,
      completedClientIds: Array.from(completedSet),
      updatedAt: nowIso,
    };
    writeFinishedStateMap(finishedMap);

    const map = readArrivalsMap();
    const finishedKey = makeArrivalKey(routeDate, String(clientId));
    let changed = false;
    if (map[finishedKey]) {
      delete map[finishedKey];
      changed = true;
    }

    const refCoords = clientCoords || null;
    if (refCoords) {
      const targets = getStoredGeofenceTargets(routeDate);
      const targetById = new Map<string, GeofenceTarget>();
      for (const t of targets) targetById.set(String(t.clientId), t);

      for (const [key, rec] of Object.entries(map)) {
        if (!rec || rec.routeDate !== routeDate || String(rec.clientId) === String(clientId)) continue;
        if (employeeId && rec.employeeId && String(rec.employeeId) !== String(employeeId)) continue;

        const otherTarget = targetById.get(String(rec.clientId));
        const otherCoords: LatLngPoint | null = otherTarget
          ? { lat: otherTarget.lat, lng: otherTarget.lng }
          : rec.arrivalCoords;
        if (!otherCoords) continue;

        const distBetween = calculateDistanceMeters(
          refCoords.lat,
          refCoords.lng,
          otherCoords.lat,
          otherCoords.lng
        );
        if (distBetween > NEIGHBOR_OVERLAP_RADIUS_METERS) continue;

        const recArrMs = new Date(rec.arrivedAt).getTime();
        const recEndMs = new Date(rec.lastSeenInsideAt || rec.leftZoneAt || rec.arrivedAt).getTime();
        if (
          Number.isFinite(recArrMs) &&
          Number.isFinite(recEndMs) &&
          recArrMs < safeFinishedMs &&
          safeFinishedMs <= recEndMs
        ) {
          map[key] = {
            ...rec,
            arrivedAt: safeFinishedIso,
            updatedAt: nowIso,
          };
          changed = true;
        }
      }
    }

    if (changed) {
      writeArrivalsMap(map);
    }
    return;
  }

  const effectiveFinishedIso =
    Number.isFinite(prevMs) && prevMs > safeFinishedMs ? prev!.lastFinishedAt : safeFinishedIso;
  const effectiveFinishedMs = new Date(effectiveFinishedIso).getTime();

  const referenceCoords = finishCoords || clientCoords || null;
  finishedMap[stateKey] = {
    routeDate,
    employeeKey: employeeId ? String(employeeId) : 'default',
    lastFinishedAt: effectiveFinishedIso,
    lastFinishedClientId: String(clientId),
    lastFinishedCoords: referenceCoords,
    completedClientIds: Array.from(completedSet),
    updatedAt: nowIso,
  };
  writeFinishedStateMap(finishedMap);

  // 2. Remove chegada do cliente finalizado e reancora vizinhos sobrepostos (preservando estadias confirmadas distantes)
  const map = readArrivalsMap();
  const finishedKey = makeArrivalKey(routeDate, String(clientId));
  let changed = false;

  if (map[finishedKey]) {
    delete map[finishedKey];
    changed = true;
  }

  const targets = getStoredGeofenceTargets(routeDate);
  const targetById = new Map<string, GeofenceTarget>();
  for (const t of targets) {
    targetById.set(String(t.clientId), t);
  }

  for (const [key, rec] of Object.entries(map)) {
    if (!rec || rec.routeDate !== routeDate || String(rec.clientId) === String(clientId)) {
      continue;
    }
    // Se ambos têm employeeId definidos e são colaboradores diferentes, não interfere
    if (employeeId && rec.employeeId && String(rec.employeeId) !== String(employeeId)) {
      continue;
    }

    const recArrivedMs = new Date(rec.arrivedAt).getTime();
    if (!Number.isFinite(recArrivedMs) || recArrivedMs >= effectiveFinishedMs) {
      continue;
    }

    // Verifica se este outro cliente é vizinho (raio sobreposto) do cliente recém-finalizado
    const otherTarget = targetById.get(String(rec.clientId));
    const otherCoords: LatLngPoint | null = otherTarget
      ? { lat: otherTarget.lat, lng: otherTarget.lng }
      : rec.arrivalCoords;

    let isOverlappingNeighbor = false;
    if (referenceCoords && otherCoords) {
      const distBetween = calculateDistanceMeters(
        referenceCoords.lat,
        referenceCoords.lng,
        otherCoords.lat,
        otherCoords.lng
      );
      isOverlappingNeighbor = distBetween <= NEIGHBOR_OVERLAP_RADIUS_METERS;
    }

    if (isOverlappingNeighbor) {
      // Vizinho no mesmo raio: zera o tempo anterior e inicia novo ponto a partir do fim do cliente 1
      map[key] = {
        ...rec,
        arrivedAt: effectiveFinishedIso,
        firstDetectedAt: effectiveFinishedIso,
        lastSeenInsideAt: effectiveFinishedIso,
        leftZoneAt: null,
        confirmed: false,
        openedAt: null,
        updatedAt: nowIso,
      };
      changed = true;
    } else if (rec.confirmed === false) {
      // Passagem não confirmada de cliente distante: descarta
      delete map[key];
      changed = true;
    }
    // Nota: se um cliente distante já tinha permanência GPS confirmada mais cedo (ex.: o técnico limpou lá,
    // esqueceu de dar baixa e só vai dar baixa no fim do dia), preservamos intacto para recuperar a permanência real!
  }

  if (changed) {
    writeArrivalsMap(map);
  }
}

/**
 * Avalia um novo ponto de GPS do colaborador contra todos os clientes da rota.
 * Proteção anti-passagem (drive-by):
 * - Ignora pontos em deslocamento de veículo (>= 10 km/h) para não marcar chegada ao passar na rua.
 * - Exige permanência mínima de 45s dentro do raio para confirmar a chegada (usando o horário exato em que encostou).
 * - Se passar devagar e seguir adiante (>150m), descarta imediatamente a chegada pendente.
 * - Se parar brevemente, sair (>150m) para atender outro cliente e voltar depois (>=5 min), reinicia o horário real.
 */
export function evaluateGpsPointForArrivals(
  point: {
    lat: number;
    lng: number;
    accuracy?: number | null;
    speed?: number | null; // metros por segundo (GeolocationCoordinates.speed)
    speedKmH?: number | null;
    time?: number;
  },
  options?: { employeeId?: string; routeDate?: string; completedClientIds?: Set<string> }
): ClientArrivalRecord | null {
  if (!isValidLatLng(point.lat, point.lng)) return null;
  const accuracy = Number.isFinite(point.accuracy) ? Number(point.accuracy) : 20;
  if (accuracy > MAX_ACCURACY_FOR_GEOFENCE_METERS) return null;

  const routeDate = options?.routeDate || getLocalDateYMD();
  const targets = getStoredGeofenceTargets(routeDate);
  if (targets.length === 0) return null;

  const nowMs = point.time && Number.isFinite(point.time) ? point.time : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Velocidade em km/h (aceita speed m/s do navegador/Capacitor ou speedKmH)
  let resolvedSpeedKmH = 0;
  if (typeof point.speedKmH === 'number' && Number.isFinite(point.speedKmH)) {
    resolvedSpeedKmH = Math.max(0, point.speedKmH);
  } else if (typeof point.speed === 'number' && Number.isFinite(point.speed) && point.speed >= 0) {
    resolvedSpeedKmH = point.speed * 3.6;
  }
  const isDrivingBy = resolvedSpeedKmH >= MAX_ARRIVAL_SPEED_KMH;

  // Raio efetivo considera pequena folga pela imprecisão do GPS, limitado a 135m
  const effectiveRadius = Math.min(
    MAX_DYNAMIC_RADIUS_METERS,
    Math.max(
      DEFAULT_GEOFENCE_RADIUS_METERS,
      Math.round(DEFAULT_GEOFENCE_RADIUS_METERS + Math.max(0, accuracy - 25) * 0.5)
    )
  );

  const map = readArrivalsMap();
  const finishedState = getRouteFinishedState(routeDate, options?.employeeId);
  const completedIds = new Set<string>(finishedState?.completedClientIds || []);
  if (options?.completedClientIds) {
    options.completedClientIds.forEach((id) => completedIds.add(String(id)));
  }
  const minAllowedArrivalMs = finishedState
    ? new Date(finishedState.lastFinishedAt).getTime()
    : 0;
  const safeMinArrivalMs = Number.isFinite(minAllowedArrivalMs) ? minAllowedArrivalMs : 0;

  let changed = false;

  // Calcula distância até todos os alvos ainda não concluídos da rota
  const candidates = targets
    .filter((t) => !completedIds.has(String(t.clientId)))
    .map((target) => ({
      target,
      distance: calculateDistanceMeters(point.lat, point.lng, target.lat, target.lng),
    }))
    .sort((a, b) => a.distance - b.distance);

  // Trata saída de cercas virtuais (>150m):
  // - Se ainda era passagem não confirmada (<45s), descarta imediatamente!
  // - Se já estava confirmada e ainda não abriu o atendimento, marca leftZoneAt para reiniciar caso volte depois.
  for (const { target, distance } of candidates) {
    const key = makeArrivalKey(routeDate, target.clientId);
    const existing = map[key];
    if (!existing) continue;

    if (distance > EXIT_HYSTERESIS_METERS) {
      if (existing.confirmed === false && !existing.openedAt) {
        delete map[key];
        changed = true;
      } else if (!existing.leftZoneAt) {
        map[key] = {
          ...existing,
          leftZoneAt: nowIso,
          updatedAt: nowIso,
        };
        changed = true;
      }
    }
  }

  // Se o técnico está em velocidade de veículo (>= 10 km/h), apenas processamos saídas acima e NÃO registramos chegada
  if (isDrivingBy) {
    if (changed) writeArrivalsMap(map);
    return null;
  }

  // Encontra alvos dentro do raio efetivo
  const inside = candidates.filter((c) => c.distance <= effectiveRadius);
  let matchedClosest: ClientArrivalRecord | null = null;

  if (inside.length > 0) {
    // Registra o cliente mais próximo; caso haja um vizinho muito próximo (<70m), também acompanha
    // para que qualquer um que seja atendido primeiro tenha o horário real, e ao concluir o primeiro
    // o vizinho é automaticamente reancorado para o horário de término do anterior (sem sobreposição).
    const toUpdate = inside.filter((item, idx) => idx === 0 || item.distance <= 70);

    for (const { target, distance } of toUpdate) {
      const key = makeArrivalKey(routeDate, target.clientId);
      const existing = map[key];
      const roundedDist = Math.round(distance);
      const clampedNowIso =
        safeMinArrivalMs > nowMs ? new Date(safeMinArrivalMs).toISOString() : nowIso;

      if (!existing) {
        // Primeira leitura parado/devagar no raio: inicia como pendente até confirmar permanência de 45s
        const record: ClientArrivalRecord = {
          routeDate,
          clientId: target.clientId,
          clientName: target.clientName,
          employeeId: options?.employeeId,
          arrivedAt: clampedNowIso,
          firstDetectedAt: clampedNowIso,
          lastSeenInsideAt: nowIso,
          leftZoneAt: null,
          confirmed: false,
          source: 'gps_geofence',
          minDistanceMeters: roundedDist,
          arrivalCoords: { lat: point.lat, lng: point.lng },
          geofenceRadiusMeters: effectiveRadius,
          updatedAt: nowIso,
        };
        map[key] = record;
        changed = true;
      } else {
        const lastSeenMs = new Date(existing.lastSeenInsideAt).getTime();
        const wasAwayLongEnough =
          Boolean(existing.leftZoneAt) &&
          Number.isFinite(lastSeenMs) &&
          nowMs - lastSeenMs >= NEW_STAY_GAP_MS;

        // Se saiu para atender outro cliente e voltou >= 5 min depois sem ter aberto o relatório antes, inicia nova chegada
        const shouldStartNewStay =
          wasAwayLongEnough && existing.source === 'gps_geofence' && !existing.openedAt;

        let nextArrivedAt = shouldStartNewStay ? clampedNowIso : existing.arrivedAt;
        // Garante que nunca sobreponha um atendimento anterior concluído pelo mesmo técnico hoje
        const rawArrivedMs = new Date(nextArrivedAt).getTime();
        if (safeMinArrivalMs > 0 && (!Number.isFinite(rawArrivedMs) || rawArrivedMs < safeMinArrivalMs)) {
          nextArrivedAt = new Date(safeMinArrivalMs).toISOString();
        }

        const arrivedMs = new Date(nextArrivedAt).getTime();
        const dwellMs = Number.isFinite(arrivedMs) ? Math.max(0, nowMs - arrivedMs) : 0;
        const wasReanchored = nextArrivedAt !== existing.arrivedAt;
        const isConfirmed =
          Boolean(existing.openedAt) ||
          (!shouldStartNewStay && !wasReanchored && existing.confirmed === true) ||
          dwellMs >= MIN_DWELL_TO_CONFIRM_MS;

        const nextRecord: ClientArrivalRecord = {
          ...existing,
          arrivedAt: nextArrivedAt,
          lastSeenInsideAt: nowIso,
          leftZoneAt: null,
          confirmed: isConfirmed,
          source:
            existing.source === 'attendance_opened' ? 'gps_geofence' : existing.source,
          minDistanceMeters:
            existing.minDistanceMeters === null
              ? roundedDist
              : Math.min(existing.minDistanceMeters, roundedDist),
          arrivalCoords: existing.arrivalCoords || { lat: point.lat, lng: point.lng },
          updatedAt: nowIso,
        };

        map[key] = nextRecord;
        changed = true;
        if (isConfirmed && !matchedClosest) matchedClosest = nextRecord;
      }
    }
  }

  if (changed) {
    writeArrivalsMap(map);
  }

  return matchedClosest;
}

/**
 * Marca abertura da ficha de atendimento no cliente (fallback automático para clientes sem GPS cadastrado
 * ou quando o técnico estava sem sinal/permissão ao chegar).
 */
export function markAttendanceOpened(
  routeDate: string,
  clientId: string,
  clientName: string,
  currentCoords?: LatLngPoint | null,
  employeeId?: string,
  clientCoords?: LatLngPoint | null
): ClientArrivalRecord {
  const map = readArrivalsMap();
  const key = makeArrivalKey(routeDate, String(clientId));
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const existing = map[key];

  const isCurrentlyRemote = Boolean(
    currentCoords &&
      clientCoords &&
      calculateDistanceMeters(
        currentCoords.lat,
        currentCoords.lng,
        clientCoords.lat,
        clientCoords.lng
      ) > EXIT_HYSTERESIS_METERS
  );

  const finishedState = getRouteFinishedState(routeDate, employeeId);
  const lastFinishedMs =
    !isCurrentlyRemote &&
    finishedState &&
    finishedState.lastFinishedAt &&
    finishedState.lastFinishedClientId !== String(clientId)
      ? new Date(finishedState.lastFinishedAt).getTime()
      : 0;
  const validFloorMs =
    Number.isFinite(lastFinishedMs) && lastFinishedMs > 0 && lastFinishedMs <= nowMs
      ? lastFinishedMs
      : 0;

  if (existing) {
    const existingArrivedMs = new Date(existing.arrivedAt).getTime();
    const lastSeenMs = new Date(existing.lastSeenInsideAt).getTime();
    const existingDwellMs =
      Number.isFinite(existingArrivedMs) && Number.isFinite(lastSeenMs)
        ? Math.max(0, lastSeenMs - existingArrivedMs)
        : 0;

    // Se o técnico abriu o relatório LONGE do cliente (ex.: em casa no fim do dia) e existe uma
    // permanência GPS confirmada mais cedo no imóvel, preserva chegada + saída originais sem sobrescrever!
    if (
      isCurrentlyRemote &&
      existing.confirmed === true &&
      existing.source !== 'attendance_opened' &&
      existingDwellMs >= MIN_DWELL_TO_CONFIRM_MS
    ) {
      const updated: ClientArrivalRecord = {
        ...existing,
        openedAt: existing.openedAt || nowIso,
        updatedAt: nowIso,
      };
      map[key] = updated;
      writeArrivalsMap(map);
      return updated;
    }

    // No local do cliente: se havia registro antigo de quando o técnico saiu (>150m) e ficou fora >=5 min sem abrir, descarta o antigo
    const stalePassBy =
      !isCurrentlyRemote &&
      Boolean(existing.leftZoneAt) &&
      !existing.openedAt &&
      Number.isFinite(lastSeenMs) &&
      nowMs - lastSeenMs >= NEW_STAY_GAP_MS;

    if (!stalePassBy) {
      const clampedArrivedAt =
        validFloorMs > 0 && (!Number.isFinite(existingArrivedMs) || existingArrivedMs < validFloorMs)
          ? new Date(validFloorMs).toISOString()
          : existing.arrivedAt;

      const updated: ClientArrivalRecord = {
        ...existing,
        arrivedAt: clampedArrivedAt,
        confirmed: true,
        leftZoneAt: isCurrentlyRemote ? existing.leftZoneAt || null : null,
        openedAt: existing.openedAt || nowIso,
        updatedAt: nowIso,
      };
      map[key] = updated;
      writeArrivalsMap(map);
      return updated;
    }
  }

  const created: ClientArrivalRecord = {
    routeDate,
    clientId: String(clientId),
    clientName: String(clientName || 'Cliente'),
    employeeId,
    arrivedAt: nowIso,
    firstDetectedAt: nowIso,
    lastSeenInsideAt: nowIso,
    leftZoneAt: null,
    confirmed: true,
    source: 'attendance_opened',
    minDistanceMeters: null,
    arrivalCoords: currentCoords || null,
    geofenceRadiusMeters: DEFAULT_GEOFENCE_RADIUS_METERS,
    openedAt: nowIso,
    updatedAt: nowIso,
  };
  map[key] = created;
  writeArrivalsMap(map);
  return created;
}

/**
 * Consulta o rastro GPS diário gravado pelo serviço em segundo plano no servidor (/api/fleet/my-trail)
 * para descobrir o horário exato em que o técnico parou na casa do cliente — tanto no local (app no bolso)
 * quanto quando dá baixa no fim do dia longe do cliente (recuperando chegada + saída real do imóvel).
 */
export async function reconcileArrivalFromServerTrail(params: {
  routeDate: string;
  clientId: string;
  clientName: string;
  clientCoords: LatLngPoint | null;
  currentCoords?: LatLngPoint | null;
  employeeId?: string;
}): Promise<ClientArrivalRecord | null> {
  const { routeDate, clientId, clientName, clientCoords, currentCoords, employeeId } = params;
  const existing = getClientArrivalRecord(routeDate, clientId);

  const isRemoteNow = Boolean(
    currentCoords &&
      clientCoords &&
      calculateDistanceMeters(
        currentCoords.lat,
        currentCoords.lng,
        clientCoords.lat,
        clientCoords.lng
      ) > EXIT_HYSTERESIS_METERS
  );

  // Se já temos chegada confirmada por GPS em tempo real (no local ou já encerrada com saída gravada), mantém
  if (
    existing &&
    existing.source === 'gps_geofence' &&
    existing.confirmed !== false &&
    (!existing.leftZoneAt || isRemoteNow)
  ) {
    return existing;
  }
  if (!clientCoords || !navigator.onLine) {
    return existing;
  }

  try {
    const headers = await getAuthHeaders();
    const qs = employeeId ? `?employeeId=${encodeURIComponent(employeeId)}` : '';
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 2500);

    const res = await fetch(getApiUrl(`/api/fleet/my-trail${qs}`), {
      headers,
      signal: controller.signal,
    });
    window.clearTimeout(timeoutId);

    if (!res.ok) return existing;
    const data = await res.json();
    const points: Array<{ lat: number; lng: number; at: string; speedKmH?: number }> = Array.isArray(data?.points)
      ? data.points
      : [];
    if (points.length === 0) return existing;

    const nowMs = Date.now();
    // Em atendimentos presenciais, aplica o piso do último cliente finalizado no local (casas vizinhas).
    // Em baixas remotas no fim do dia, analisa o dia inteiro para recuperar a permanência real em cada cliente.
    const finishedState = getRouteFinishedState(routeDate, employeeId);
    const floorMsRaw =
      !isRemoteNow &&
      finishedState &&
      finishedState.lastFinishedAt &&
      finishedState.lastFinishedClientId !== String(clientId)
        ? new Date(finishedState.lastFinishedAt).getTime()
        : 0;
    const minAllowedArrivalMs =
      Number.isFinite(floorMsRaw) && floorMsRaw > 0 && floorMsRaw <= nowMs ? floorMsRaw : 0;

    const sortedAsc = [...points]
      .filter((p) => isValidLatLng(Number(p.lat), Number(p.lng)) && p.at)
      .sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

    interface TrailStayCandidate {
      startLat: number;
      startLng: number;
      startAt: string;
      startMs: number;
      endMs: number;
      minDist: number;
      pointCount: number;
      leftAt: string | null;
    }

    let activeStay: TrailStayCandidate | null = null;
    let lastConfirmedStay: TrailStayCandidate | null = null;

    const isStayConfirmed = (stay: TrailStayCandidate): boolean => {
      const dwellMs = Math.max(0, stay.endMs - stay.startMs);
      return dwellMs >= MIN_DWELL_TO_CONFIRM_MS || stay.pointCount >= 2;
    };

    for (const pt of sortedAsc) {
      const ptMs = new Date(pt.at).getTime();
      if (!Number.isFinite(ptMs)) continue;
      if (nowMs - ptMs > MAX_SAME_DAY_TRAIL_LOOKBACK_MS) continue;
      if (minAllowedArrivalMs > 0 && ptMs < minAllowedArrivalMs) continue;

      const dist = calculateDistanceMeters(
        Number(pt.lat),
        Number(pt.lng),
        clientCoords.lat,
        clientCoords.lng
      );

      // Se saiu da zona (>150m): se a permanência anterior foi real (>=45s ou >=2 pontos parados),
      // guarda como última permanência confirmada (para baixas remotas) antes de encerrar o ciclo atual.
      if (dist > EXIT_HYSTERESIS_METERS) {
        if (activeStay) {
          const awayDuration = ptMs - activeStay.endMs;
          if (isStayConfirmed(activeStay)) {
            if (awayDuration >= NEW_STAY_GAP_MS || !activeStay.leftAt) {
              lastConfirmedStay = { ...activeStay, leftAt: activeStay.leftAt || pt.at };
            }
            if (awayDuration >= NEW_STAY_GAP_MS) {
              activeStay = null;
            }
          } else {
            // Passagem breve (<45s): descarta completamente
            activeStay = null;
          }
        }
        continue;
      }

      // Ignora pontos em deslocamento de veículo (>= 10 km/h) passando em frente à casa
      const ptSpeedKmH = Number(pt.speedKmH || 0);
      if (Number.isFinite(ptSpeedKmH) && ptSpeedKmH >= MAX_ARRIVAL_SPEED_KMH) {
        continue;
      }

      if (dist <= MAX_DYNAMIC_RADIUS_METERS) {
        if (!activeStay || ptMs - activeStay.endMs >= NEW_STAY_GAP_MS) {
          if (activeStay && isStayConfirmed(activeStay)) {
            lastConfirmedStay = { ...activeStay, leftAt: activeStay.leftAt || new Date(activeStay.endMs).toISOString() };
          }
          activeStay = {
            startLat: Number(pt.lat),
            startLng: Number(pt.lng),
            startAt: pt.at,
            startMs: ptMs,
            endMs: ptMs,
            minDist: Math.round(dist),
            pointCount: 1,
            leftAt: null,
          };
        } else {
          activeStay.endMs = ptMs;
          activeStay.pointCount += 1;
          activeStay.minDist = Math.min(activeStay.minDist, Math.round(dist));
        }
      }
    }

    // Escolhe a permanência válida:
    // - Se ainda há uma permanência ativa confirmada no local (e não estamos longe agora), usa activeStay.
    // - Se o técnico já saiu do imóvel (ex.: baixa em casa no fim do dia), recupera a última permanência confirmada!
    let chosenStay: TrailStayCandidate | null = null;
    if (activeStay && isStayConfirmed(activeStay) && !isRemoteNow) {
      chosenStay = activeStay;
    } else if (lastConfirmedStay && isStayConfirmed(lastConfirmedStay)) {
      chosenStay = lastConfirmedStay;
    } else if (activeStay && isStayConfirmed(activeStay)) {
      chosenStay = activeStay;
    }

    if (!chosenStay) return existing;

    const stayStartMs = Math.max(chosenStay.startMs, minAllowedArrivalMs);
    const stayEndMs = Math.max(chosenStay.endMs, stayStartMs);
    const stayStartIso = new Date(stayStartMs).toISOString();
    const stayEndIso = new Date(stayEndMs).toISOString();

    const shouldReplace =
      !existing ||
      existing.source === 'attendance_opened' ||
      stayStartMs < new Date(existing.arrivedAt).getTime();

    if (shouldReplace) {
      const map = readArrivalsMap();
      const key = makeArrivalKey(routeDate, String(clientId));
      const updated: ClientArrivalRecord = {
        routeDate,
        clientId: String(clientId),
        clientName: String(clientName || 'Cliente'),
        employeeId,
        arrivedAt: stayStartIso,
        firstDetectedAt: stayStartIso,
        lastSeenInsideAt: stayEndIso,
        leftZoneAt: chosenStay.leftAt || (isRemoteNow ? stayEndIso : null),
        confirmed: true,
        source: 'gps_background_trail',
        minDistanceMeters: chosenStay.minDist,
        arrivalCoords: { lat: chosenStay.startLat, lng: chosenStay.startLng },
        geofenceRadiusMeters: DEFAULT_GEOFENCE_RADIUS_METERS,
        openedAt: existing?.openedAt || null,
        updatedAt: new Date().toISOString(),
      };
      map[key] = updated;
      writeArrivalsMap(map);
      return updated;
    }

    return existing;
  } catch {
    return existing;
  }
}

/**
 * Monta o objeto enriquecido de localização + tempos de limpeza que é salvo em visits.location
 * (100% compatível com leitura existente de location.lat / location.lng e sem precisar de migração SQL).
 */
export function buildEnrichedVisitLocation(params: {
  finishCoords: LatLngPoint | null;
  clientCoords: LatLngPoint | null;
  arrivalRecord: ClientArrivalRecord | null;
  finishedAtIso: string;
  routeDate?: string;
  clientId?: string;
  employeeId?: string;
}): EnrichedVisitLocation | null {
  const { finishCoords, clientCoords, arrivalRecord, finishedAtIso, routeDate, clientId, employeeId } = params;
  const effectiveCoords = finishCoords || arrivalRecord?.arrivalCoords || clientCoords || null;

  // Regra definida pelo cliente:
  // - Chegada (arrivedAt): SOMENTE pelo GPS (nunca por abertura manual do relatório).
  // - Término (finishedAt): SEMPRE pelo horário da foto / finalVisitDate (como o sistema já faz hoje).
  const finishedMs = new Date(finishedAtIso).getTime();

  let finishDistanceMeters: number | null = null;
  if (finishCoords && clientCoords) {
    finishDistanceMeters = Math.round(
      calculateDistanceMeters(
        finishCoords.lat,
        finishCoords.lng,
        clientCoords.lat,
        clientCoords.lng
      )
    );
  }

  // Detecta se o relatório foi enviado longe da casa do cliente (ex.: em casa no final do dia)
  const isRemoteCompletion =
    finishDistanceMeters !== null && finishDistanceMeters > EXIT_HYSTERESIS_METERS;

  const hasConfirmedGpsArrival =
    isGpsArrivalRecord(arrivalRecord) && arrivalRecord.confirmed !== false;

  let arrivedIso: string | null = hasConfirmedGpsArrival ? arrivalRecord!.arrivedAt : null;
  const arrivalSource: ArrivalSource = hasConfirmedGpsArrival
    ? arrivalRecord!.source
    : 'gps_geofence';
  let noGpsStayDetected = false;

  // Em baixas presenciais de casas vizinhas, garante que a chegada não fique antes do término do cliente anterior
  if (!isRemoteCompletion && arrivedIso && Number.isFinite(finishedMs)) {
    const resolvedRouteDate = routeDate || arrivalRecord?.routeDate;
    const resolvedClientId = clientId || arrivalRecord?.clientId;
    const resolvedEmployeeId = employeeId || arrivalRecord?.employeeId;
    if (resolvedRouteDate) {
      const finishedState = getRouteFinishedState(resolvedRouteDate, resolvedEmployeeId);
      if (
        finishedState &&
        finishedState.lastFinishedAt &&
        (!resolvedClientId || finishedState.lastFinishedClientId !== String(resolvedClientId))
      ) {
        const floorMs = new Date(finishedState.lastFinishedAt).getTime();
        const arrivedMsNow = new Date(arrivedIso).getTime();
        if (
          Number.isFinite(floorMs) &&
          floorMs <= finishedMs &&
          (!Number.isFinite(arrivedMsNow) || arrivedMsNow < floorMs)
        ) {
          arrivedIso = finishedState.lastFinishedAt;
        }
      }
    }
  }

  // Valida coerência entre chegada (GPS) e término (Foto):
  // - Não aceita chegada posterior à foto nem intervalo irreal > 6h (ex.: baixa sem foto 9h depois).
  if (arrivedIso && Number.isFinite(finishedMs)) {
    const arrivedMs = new Date(arrivedIso).getTime();
    if (!Number.isFinite(arrivedMs) || arrivedMs > finishedMs || finishedMs - arrivedMs > MAX_REASONABLE_STAY_MS) {
      arrivedIso = null;
    }
  }

  if (isRemoteCompletion && !arrivedIso) {
    noGpsStayDetected = true;
  }

  let durationSeconds: number | undefined;
  let durationMinutes: number | undefined;
  if (arrivedIso && Number.isFinite(finishedMs)) {
    const arrivedMs = new Date(arrivedIso).getTime();
    if (Number.isFinite(arrivedMs) && finishedMs >= arrivedMs) {
      durationSeconds = Math.max(0, Math.round((finishedMs - arrivedMs) / 1000));
      durationMinutes = Math.max(1, Math.round(durationSeconds / 60));
    }
  }

  if (!effectiveCoords && !arrivedIso && !isRemoteCompletion) {
    return null;
  }

  const enriched: EnrichedVisitLocation = {
    lat: effectiveCoords?.lat ?? 0,
    lng: effectiveCoords?.lng ?? 0,
  };

  if (isRemoteCompletion) {
    enriched.finishedRemotely = true;
    enriched.submittedAt = new Date().toISOString();
    enriched.finishDistanceMeters = finishDistanceMeters;
    if (noGpsStayDetected) {
      enriched.noGpsStayDetected = true;
    }
  }

  if (arrivedIso && durationSeconds !== undefined && durationMinutes !== undefined) {
    enriched.arrivedAt = arrivedIso;
    enriched.finishedAt = finishedAtIso;
    enriched.durationSeconds = durationSeconds;
    enriched.durationMinutes = durationMinutes;
    enriched.arrivalSource = arrivalSource;
    enriched.arrivalDistanceMeters = arrivalRecord?.minDistanceMeters ?? null;
    enriched.finishDistanceMeters = finishDistanceMeters;
    enriched.geofenceRadiusMeters =
      arrivalRecord?.geofenceRadiusMeters || DEFAULT_GEOFENCE_RADIUS_METERS;
  }

  return enriched;
}

/**
 * Extrai metadados de tempo de limpeza salvos em visit.location (JSONB ou string JSON).
 */
export function extractVisitTiming(location: any): VisitTimingMetadata | null {
  if (!location) return null;

  let obj = location;
  if (typeof location === 'string') {
    if (!location.trim().startsWith('{')) return null;
    try {
      obj = JSON.parse(location);
    } catch {
      return null;
    }
  }

  if (!obj || typeof obj !== 'object') return null;
  if (!obj.arrivedAt || !obj.finishedAt) return null;

  const durationSeconds = Number(obj.durationSeconds);
  const durationMinutes = Number(obj.durationMinutes);
  if (!Number.isFinite(durationSeconds) && !Number.isFinite(durationMinutes)) {
    return null;
  }

  const safeSeconds = Number.isFinite(durationSeconds)
    ? Math.max(0, Math.round(durationSeconds))
    : Math.max(0, Math.round(durationMinutes * 60));
  const safeMinutes = Number.isFinite(durationMinutes)
    ? Math.max(1, Math.round(durationMinutes))
    : Math.max(1, Math.round(safeSeconds / 60));

  return {
    arrivedAt: String(obj.arrivedAt),
    finishedAt: String(obj.finishedAt),
    durationSeconds: safeSeconds,
    durationMinutes: safeMinutes,
    arrivalSource: (obj.arrivalSource as ArrivalSource) || 'gps_geofence',
    arrivalDistanceMeters:
      obj.arrivalDistanceMeters !== undefined && obj.arrivalDistanceMeters !== null
        ? Number(obj.arrivalDistanceMeters)
        : null,
    finishDistanceMeters:
      obj.finishDistanceMeters !== undefined && obj.finishDistanceMeters !== null
        ? Number(obj.finishDistanceMeters)
        : null,
    geofenceRadiusMeters: obj.geofenceRadiusMeters ? Number(obj.geofenceRadiusMeters) : undefined,
    finishedRemotely: Boolean(obj.finishedRemotely),
    submittedAt: obj.submittedAt ? String(obj.submittedAt) : undefined,
  };
}

/**
 * Extrai informações de baixa feita fora do local do cliente (mesmo quando não houve estadia GPS).
 */
export function extractRemoteSubmissionInfo(location: any): RemoteSubmissionInfo | null {
  if (!location) return null;
  let obj = location;
  if (typeof location === 'string') {
    if (!location.trim().startsWith('{')) return null;
    try {
      obj = JSON.parse(location);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || !obj.finishedRemotely) return null;
  return {
    finishedRemotely: true,
    finishDistanceMeters:
      obj.finishDistanceMeters !== undefined && obj.finishDistanceMeters !== null
        ? Number(obj.finishDistanceMeters)
        : null,
    submittedAt: obj.submittedAt ? String(obj.submittedAt) : undefined,
    noGpsStayDetected: Boolean(obj.noGpsStayDetected),
  };
}

export function formatDistanceShort(meters?: number | null): string {
  if (meters === null || meters === undefined || !Number.isFinite(meters)) return '';
  if (meters < 1000) return `${Math.round(meters)}m`;
  return `${(meters / 1000).toFixed(1).replace('.', ',')} km`;
}

export function formatCleaningDuration(durationMinutesOrSeconds: number, unit: 'minutes' | 'seconds' = 'minutes'): string {
  const totalMinutes =
    unit === 'seconds'
      ? Math.max(1, Math.round(durationMinutesOrSeconds / 60))
      : Math.max(0, Math.round(durationMinutesOrSeconds));

  if (totalMinutes < 1) return '< 1 min';
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hours}h ${String(mins).padStart(2, '0')}min` : `${hours}h`;
}

export function formatTimeHHMM(isoString?: string | null): string {
  if (!isoString) return '--:--';
  const d = new Date(isoString);
  if (isNaN(d.getTime())) return '--:--';
  return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

export function getArrivalSourceLabel(source?: ArrivalSource): string {
  if (source === 'gps_geofence') return 'GPS automático';
  if (source === 'gps_background_trail') return 'GPS em 2º plano';
  return 'Abertura do atendimento';
}
