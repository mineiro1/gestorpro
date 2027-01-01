import { supabase } from './supabase';
import { getApiUrl } from './apiConfig';
import { getAuthHeaders } from './authFetch';
import type { EnrichedVisitLocation } from './visitGeofenceService';
import { notifyAdminAttendanceFinished } from './pushNotifications';
import {
  formatAstraCallsNumber,
  getEffectiveWhatsAppProvider,
  resolveAdminWhatsAppSettings,
  sendAstraCallsMessage,
  sendEvolutionMessage,
  sendMetaMessage,
  uploadMediaToPublicStorage,
} from './whatsapp';
import { formatClientMessageTemplate } from './messageTemplates';
import { getPersistentBusinessData } from './persistentBusinessData';
import type {
  FlattenedPoolPhoto,
  PoolParametersState,
  PoolReportDraft,
} from './multiPoolReport';

const OFFLINE_DB_NAME = 'rs_piscinas_offline_db';
const OFFLINE_DB_VERSION = 1;

const STORE_PENDING_VISITS = 'pending_visits';
const STORE_ROUTE_SNAPSHOTS = 'route_snapshots';
const STORE_REPORT_DRAFTS = 'report_drafts';

const LEGACY_LOCALSTORAGE_KEY = 'offlineVisits';
const DRAFT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias
const SNAPSHOT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000; // 14 dias

export type OfflineVisitStatus = 'pending' | 'syncing' | 'error';

export interface OfflinePoolParametersSummary {
  poolName: string;
  cloro: string;
  ph: string;
  alcalinidade: string;
  acidoCianurico: string;
}

export interface OfflineVisitPhotoMeta {
  poolIndex: number;
  poolName: string;
  photoNumberInPool: number;
  globalIndex: number;
}

export interface OfflineVisitRecord {
  id: string;
  adminId: string;
  clientId: string;
  clientName: string;
  clientPhone?: string;
  clientLocalPhone?: string;
  clientUserPhone?: string;
  clientHadLocation?: boolean;
  clientPrice?: number;
  extraVisitsRaw?: any[];
  techName: string;
  employeeId: string;
  date: string; // ISO timestamp da realização/foto
  time: string; // YYYY-MM-DD da rota
  notes: string; // finalNotes completo (inclui multi-piscina e parâmetros)
  summaryPlainNotes: string;
  photoUrls: string[]; // JPEG base64 comprimido ou URLs
  photoMeta?: OfflineVisitPhotoMeta[];
  poolCount: number;
  poolParametersSummary?: OfflinePoolParametersSummary[];
  location: EnrichedVisitLocation | null;
  isOneOffJob: boolean;
  needsReturn: boolean;
  returnDate: string;
  sendWhatsApp: boolean;
  status: OfflineVisitStatus;
  attempts: number;
  createdAt: string;
  lastAttemptAt?: string;
  lastError?: string;
}

export interface OfflineRouteSnapshot {
  key: string; // `${adminId}_${employeeId}_${routeDate}`
  adminId: string;
  employeeId: string;
  routeDate: string;
  savedAt: string;
  clients: any[];
  completed: string[];
  chatStatusByClient: Record<string, any>;
  unreadMap: Record<string, number>;
  lastVisitByClient: Record<
    string,
    { dateFormatted: string; techName: string; summary: string; rawNotes?: string }
  >;
  securityNotesByClient: Record<string, string>;
  poolPreferences?: Record<string, any>;
  employees?: any[];
}

export interface OfflineReportDraftRecord {
  key: string; // `draft_${clientId}_${routeDate}`
  clientId: string;
  clientName: string;
  routeDate: string;
  updatedAt: string;
  poolDrafts: PoolReportDraft[];
  activePoolIdx: number;
  needsReturn: boolean;
  returnDate: string;
  photoDateIso: string | null;
  previousVisitParamsRef: {
    dateFormatted: string;
    pools: PoolParametersState[];
  } | null;
}

export interface OfflineSyncResult {
  syncedCount: number;
  failedCount: number;
  skippedCount: number;
  syncedClientIds: string[];
  errors: Array<{ id: string; clientName: string; error: string }>;
}

export interface OfflineSyncSnapshotState {
  isOnline: boolean;
  isSyncing: boolean;
  pendingVisits: OfflineVisitRecord[];
  pendingCount: number;
  errorCount: number;
  lastSyncedAt: string | null;
  lastSyncResult: OfflineSyncResult | null;
}

type OfflineSyncListener = (state: OfflineSyncSnapshotState) => void;

let dbPromise: Promise<IDBDatabase> | null = null;
let legacyMigrationDone = false;
let activeSyncPromise: Promise<OfflineSyncResult> | null = null;

const listeners = new Set<OfflineSyncListener>();
let currentState: OfflineSyncSnapshotState = {
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  isSyncing: false,
  pendingVisits: [],
  pendingCount: 0,
  errorCount: 0,
  lastSyncedAt: null,
  lastSyncResult: null,
};

function isIndexedDBAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}

function openOfflineDB(): Promise<IDBDatabase> {
  if (!isIndexedDBAvailable()) {
    return Promise.reject(new Error('IndexedDB indisponível neste navegador.'));
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_PENDING_VISITS)) {
        const visitsStore = db.createObjectStore(STORE_PENDING_VISITS, { keyPath: 'id' });
        visitsStore.createIndex('clientId', 'clientId', { unique: false });
        visitsStore.createIndex('time', 'time', { unique: false });
        visitsStore.createIndex('status', 'status', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_ROUTE_SNAPSHOTS)) {
        const routeStore = db.createObjectStore(STORE_ROUTE_SNAPSHOTS, { keyPath: 'key' });
        routeStore.createIndex('employeeId', 'employeeId', { unique: false });
        routeStore.createIndex('routeDate', 'routeDate', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_REPORT_DRAFTS)) {
        const draftStore = db.createObjectStore(STORE_REPORT_DRAFTS, { keyPath: 'key' });
        draftStore.createIndex('clientId', 'clientId', { unique: false });
        draftStore.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('Erro ao abrir banco offline.'));
    };
  });

  return dbPromise;
}

function runTx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  executor: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return openOfflineDB().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const req = executor(store);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        tx.onerror = () => reject(tx.error);
      })
  );
}

function emitState() {
  const snapshot: OfflineSyncSnapshotState = {
    ...currentState,
    pendingVisits: [...currentState.pendingVisits],
  };
  listeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch (err) {
      console.warn('[OfflineSync] Erro em listener:', err);
    }
  });
}

export function setOnlineStatus(online: boolean): void {
  if (currentState.isOnline !== online) {
    currentState = { ...currentState, isOnline: online };
    emitState();
  }
}

export function getOfflineSyncState(): OfflineSyncSnapshotState {
  return {
    ...currentState,
    pendingVisits: [...currentState.pendingVisits],
  };
}

export function subscribeOfflineSync(listener: OfflineSyncListener): () => void {
  listeners.add(listener);
  listener(getOfflineSyncState());
  return () => {
    listeners.delete(listener);
  };
}

export async function refreshOfflineQueueState(): Promise<OfflineVisitRecord[]> {
  await migrateLegacyLocalStorageVisits();
  let visits: OfflineVisitRecord[] = [];
  try {
    visits = await getAllPendingVisits();
  } catch (err) {
    console.warn('[OfflineSync] Falha ao ler fila offline:', err);
  }

  visits.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  const errorCount = visits.filter((v) => v.status === 'error').length;
  currentState = {
    ...currentState,
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine : currentState.isOnline,
    pendingVisits: visits,
    pendingCount: visits.length,
    errorCount,
  };
  emitState();
  return visits;
}

export async function migrateLegacyLocalStorageVisits(): Promise<number> {
  if (legacyMigrationDone) return 0;
  legacyMigrationDone = true;

  if (typeof localStorage === 'undefined' || !isIndexedDBAvailable()) return 0;
  const raw = localStorage.getItem(LEGACY_LOCALSTORAGE_KEY);
  if (!raw) return 0;

  let parsed: any[] = [];
  try {
    parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      localStorage.removeItem(LEGACY_LOCALSTORAGE_KEY);
      return 0;
    }
  } catch {
    localStorage.removeItem(LEGACY_LOCALSTORAGE_KEY);
    return 0;
  }

  let migrated = 0;
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!item || !item.clientId) continue;
    const record: OfflineVisitRecord = {
      id:
        item.id ||
        `legacy_${item.clientId}_${item.time || 'route'}_${Date.now()}_${i}`,
      adminId: item.adminId || '698dfcdd-7c91-4df5-aaee-eae9e67f15ae',
      clientId: item.clientId,
      clientName: item.clientName || 'Cliente',
      clientPhone: item.clientPhone || '',
      techName: item.techName || 'Colaborador',
      employeeId: item.employeeId || '698dfcdd-7c91-4df5-aaee-eae9e67f15ae',
      date: item.date || new Date().toISOString(),
      time: item.time || new Date().toISOString().split('T')[0],
      notes: item.notes || '',
      summaryPlainNotes: item.summaryPlainNotes || item.notes || '',
      photoUrls: Array.isArray(item.photoUrls) ? item.photoUrls : [],
      photoMeta: Array.isArray(item.photoMeta) ? item.photoMeta : [],
      poolCount: Number(item.poolCount) || 1,
      poolParametersSummary: Array.isArray(item.poolParametersSummary)
        ? item.poolParametersSummary
        : [],
      location: item.location || null,
      isOneOffJob: Boolean(item.isOneOffJob),
      needsReturn: Boolean(item.needsReturn),
      returnDate: item.returnDate || '',
      sendWhatsApp: Boolean(item.sendWhatsApp),
      status: 'pending',
      attempts: 0,
      createdAt: item.createdAt || item.date || new Date().toISOString(),
    };
    try {
      await runTx(STORE_PENDING_VISITS, 'readwrite', (store) => store.put(record));
      migrated++;
    } catch (err) {
      console.warn('[OfflineSync] Falha ao migrar item legado:', err);
    }
  }

  if (migrated > 0 || parsed.length === 0) {
    try {
      localStorage.removeItem(LEGACY_LOCALSTORAGE_KEY);
    } catch {}
  }

  return migrated;
}

export async function getAllPendingVisits(): Promise<OfflineVisitRecord[]> {
  if (!isIndexedDBAvailable()) return [];
  const all = await runTx<OfflineVisitRecord[]>(STORE_PENDING_VISITS, 'readonly', (store) =>
    store.getAll()
  );
  return Array.isArray(all) ? all : [];
}

export async function getPendingVisitById(id: string): Promise<OfflineVisitRecord | undefined> {
  if (!isIndexedDBAvailable()) return undefined;
  return runTx<OfflineVisitRecord | undefined>(STORE_PENDING_VISITS, 'readonly', (store) =>
    store.get(id)
  );
}

export async function requestPersistentStorage(): Promise<void> {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      const already = await navigator.storage.persisted?.();
      if (!already) {
        await navigator.storage.persist();
      }
    }
  } catch {
    // Silencioso em navegadores sem suporte
  }
}

async function registerBackgroundSyncTag(): Promise<void> {
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const registration = await navigator.serviceWorker.ready;
      if (registration && 'sync' in registration) {
        await (registration as any).sync.register('rs-sync-visits');
      }
    }
  } catch {
    // Background Sync opcional (fallback via online/visibility/polling cobre todos os browsers)
  }
}

export interface EnqueueOfflineVisitInput {
  adminId: string;
  clientId: string;
  clientName: string;
  clientPhone?: string;
  clientLocalPhone?: string;
  clientUserPhone?: string;
  clientHadLocation?: boolean;
  clientPrice?: number;
  extraVisitsRaw?: any[];
  techName: string;
  employeeId: string;
  date: string;
  time: string;
  notes: string;
  summaryPlainNotes: string;
  photoUrls: string[];
  photoMeta?: FlattenedPoolPhoto[] | OfflineVisitPhotoMeta[];
  poolCount?: number;
  poolParametersSummary?: OfflinePoolParametersSummary[];
  location: EnrichedVisitLocation | null;
  isOneOffJob: boolean;
  needsReturn: boolean;
  returnDate: string;
  sendWhatsApp: boolean;
  lastError?: string;
}

export async function enqueueOfflineVisit(
  input: EnqueueOfflineVisitInput
): Promise<OfflineVisitRecord> {
  await migrateLegacyLocalStorageVisits();
  await requestPersistentStorage();

  // Evita duplicação na própria fila offline para o mesmo cliente na mesma data de rota
  const existing = await getAllPendingVisits();
  const duplicate = existing.find(
    (v) => v.clientId === input.clientId && v.time === input.time && v.isOneOffJob === input.isOneOffJob
  );

  const normalizedMeta: OfflineVisitPhotoMeta[] = (input.photoMeta || []).map((m) => ({
    poolIndex: m.poolIndex,
    poolName: m.poolName,
    photoNumberInPool: m.photoNumberInPool,
    globalIndex: m.globalIndex,
  }));

  const record: OfflineVisitRecord = {
    id:
      duplicate?.id ||
      `offline_${input.clientId}_${input.time}_${Date.now()}_${Math.random()
        .toString(36)
        .slice(2, 6)}`,
    adminId: input.adminId,
    clientId: input.clientId,
    clientName: input.clientName,
    clientPhone: input.clientPhone || '',
    clientLocalPhone: input.clientLocalPhone || '',
    clientUserPhone: input.clientUserPhone || '',
    clientHadLocation: Boolean(input.clientHadLocation),
    clientPrice: input.clientPrice,
    extraVisitsRaw: input.extraVisitsRaw,
    techName: input.techName,
    employeeId: input.employeeId,
    date: input.date,
    time: input.time,
    notes: input.notes,
    summaryPlainNotes: input.summaryPlainNotes,
    photoUrls: input.photoUrls || [],
    photoMeta: normalizedMeta,
    poolCount: Math.max(1, Number(input.poolCount) || 1),
    poolParametersSummary: input.poolParametersSummary || [],
    location: input.location || null,
    isOneOffJob: Boolean(input.isOneOffJob),
    needsReturn: Boolean(input.needsReturn),
    returnDate: input.returnDate || '',
    sendWhatsApp: Boolean(input.sendWhatsApp),
    status: 'pending',
    attempts: duplicate?.attempts || 0,
    createdAt: duplicate?.createdAt || new Date().toISOString(),
    lastError: input.lastError,
  };

  await runTx(STORE_PENDING_VISITS, 'readwrite', (store) => store.put(record));
  await registerBackgroundSyncTag();
  await refreshOfflineQueueState();

  return record;
}

export async function removePendingVisit(id: string): Promise<void> {
  if (!isIndexedDBAvailable()) return;
  await runTx(STORE_PENDING_VISITS, 'readwrite', (store) => store.delete(id));
  await refreshOfflineQueueState();
}

async function updatePendingVisit(record: OfflineVisitRecord): Promise<void> {
  if (!isIndexedDBAvailable()) return;
  await runTx(STORE_PENDING_VISITS, 'readwrite', (store) => store.put(record));
}

function isLikelyNetworkError(err: any): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return true;
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('offline') ||
    msg.includes('timeout') ||
    msg.includes('err_internet_disconnected') ||
    msg.includes('503')
  );
}

async function dispatchDeferredWhatsApp(
  record: OfflineVisitRecord,
  uploadedPhotoUrls: string[]
): Promise<void> {
  if (!record.sendWhatsApp || !record.clientPhone) return;
  const cleanPhone = record.clientPhone.replace(/\D/g, '');
  if (!cleanPhone) return;

  try {
    const adminSettings = await resolveAdminWhatsAppSettings(record.adminId, null);
    const currentSettings: any = { ...(adminSettings || {}) };
    if (adminSettings?.provider) {
      currentSettings.provider = adminSettings.provider;
      currentSettings.useEvolutionApi = adminSettings.provider === 'evolution';
      currentSettings.useAstraCalls = adminSettings.provider === 'astracalls';
      currentSettings.useAstracalls = adminSettings.provider === 'astracalls';
      currentSettings.useMetaApi = adminSettings.provider === 'meta';
    }

    const effectiveProvider = getEffectiveWhatsAppProvider(currentSettings);
    // No envio em segundo plano após reconexão, nunca forçamos abertura de popup manual
    if (effectiveProvider === 'manual' && !currentSettings.useSmsForReports) {
      return;
    }

    let message = '';
    const isMultiPool = record.poolCount > 1;
    const photoMeta = record.photoMeta || [];

    if (record.isOneOffJob) {
      const bizData = await getPersistentBusinessData(record.adminId);
      const pixKey = (bizData.pixKey || currentSettings.pixKey || '').trim();
      const pixReceiver = (bizData.pixReceiverName || currentSettings.pixReceiverName || '').trim();
      const jobPrice = record.clientPrice ? Number(record.clientPrice) : 0;
      const clientFirstName = (record.clientName || 'Cliente').split(' ')[0];
      const dateStr = record.date
        ? new Date(record.date).toLocaleDateString('pt-BR')
        : new Date().toLocaleDateString('pt-BR');

      let avulsoMsg = `Olá, *${clientFirstName}*! 😊\n\n`;
      avulsoMsg += `Passando para avisar que a manutenção na sua piscina foi concluída com sucesso pela *RS Piscinas*! 💦✨\n\n`;
      avulsoMsg += `👨‍🔧 *Técnico responsável:* ${record.techName || 'Técnico RS Piscinas'}\n`;
      avulsoMsg += `📅 *Data:* ${dateStr}\n`;

      if (jobPrice > 0) {
        avulsoMsg += `\n💰 *Valor do Serviço:* R$ ${jobPrice.toFixed(2).replace('.', ',')}\n`;
        if (pixKey) {
          avulsoMsg += `🔑 *Chave PIX:* ${pixKey}\n`;
        }
        if (pixReceiver) {
          avulsoMsg += `👤 *Favorecido:* ${pixReceiver}\n`;
        }
        avulsoMsg += `_Por gentileza, envie o comprovante de pagamento respondendo a esta mensagem._\n`;
      }

      const validLinks = uploadedPhotoUrls
        .map((url, idx) => ({ url, meta: photoMeta[idx], idx }))
        .filter((item) => Boolean(item.url));
      if (validLinks.length > 0) {
        avulsoMsg += `\n📸 *Fotos do Atendimento:*\n`;
        validLinks.forEach(({ url, meta, idx }) => {
          const label =
            isMultiPool && meta
              ? `${meta.poolName} - Foto ${meta.photoNumberInPool}`
              : `Foto ${idx + 1}`;
          avulsoMsg += `• ${label}: ${url}\n`;
        });
      }

      avulsoMsg += `\nMuito obrigado pela confiança e ficamos à disposição! 🤝`;
      message = avulsoMsg;
    } else {
      let useMessage2 = false;
      try {
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
        const { data: recentVisits } = await supabase
          .from('visits')
          .select('date')
          .eq('client_id', record.clientId)
          .eq('admin_id', record.adminId)
          .gte('date', thirtyDaysAgo.toISOString())
          .limit(2);
        if (recentVisits && recentVisits.length > 1) {
          useMessage2 = true;
        }
      } catch {}

      const defaultReportMsg =
        'Olá, {Primeiro nome do cliente}! 😊 Passando para avisar que já estive aí e fiz a limpeza da sua piscina. 💦✨\nPara acompanhar o serviço executado acesse:\nwww.rspiscinas.app.br/client-panel\nLogin: {telefone de cadastro do cliente}\nSenha: {telefone de cadastro do cliente}';
      const msg1 = currentSettings.reportMessage1 || defaultReportMsg;
      const msg2 = currentSettings.reportMessage2 || defaultReportMsg;

      let userLoginPhone = record.clientUserPhone || record.clientLocalPhone || '';
      try {
        const { data: userRow } = await supabase
          .from('users')
          .select('phone')
          .eq('client_id', record.clientId)
          .maybeSingle();
        if (userRow?.phone) userLoginPhone = userRow.phone;
      } catch {}

      const astraLoginNumber =
        formatAstraCallsNumber(
          userLoginPhone || record.clientPhone || record.clientLocalPhone || cleanPhone
        ) || cleanPhone;
      message = formatClientMessageTemplate(
        useMessage2 ? msg2 : msg1,
        {
          name: record.clientName || 'Cliente',
          phone: cleanPhone || record.clientPhone || '',
          local_phone: record.clientLocalPhone || '',
          user_phone: astraLoginNumber,
          login_phone: astraLoginNumber,
        },
        {
          techName: record.techName || 'Técnico',
          companyName: currentSettings.companyName || 'GestãoPro',
          portalUrl: 'www.rspiscinas.app.br/client-panel',
        }
      );
    }

    if (currentSettings.useSmsForReports) {
      await supabase.from('sms_queue').insert({
        admin_id: record.adminId,
        phone_number: cleanPhone,
        message,
      });
      return;
    }

    const reportMsgClientId = `visit_rep_offline_${record.clientId}_${Date.now()}`;
    const primaryPhotoBase64 = record.photoUrls[0] || undefined;
    const primaryPhotoUrl = uploadedPhotoUrls[0] || undefined;
    const hasPhotos = Boolean(primaryPhotoBase64 || primaryPhotoUrl);

    const getExtraPhotoCaption = (i: number, withBrand: boolean) => {
      const meta = photoMeta[i];
      if (isMultiPool && meta) {
        return `📸 ${meta.poolName} (Foto ${meta.photoNumberInPool})${withBrand ? ' - RS Piscinas' : ''}`;
      }
      return `📸 Foto ${i + 1} do Atendimento${withBrand ? ' - RS Piscinas' : ''}`;
    };

    let sent = false;
    try {
      const sendUrl = getApiUrl('/api/chat/send');
      const sendHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
      const apiRes = await fetch(sendUrl, {
        method: 'POST',
        headers: sendHeaders,
        body: JSON.stringify({
          text: message,
          clientPhone: cleanPhone,
          clientId: record.clientId,
          waSettings: currentSettings,
          senderName: record.techName || 'Técnico',
          message_client_id: reportMsgClientId,
          mediaBase64: primaryPhotoBase64,
          mediaUrl: primaryPhotoUrl,
          mimeType: hasPhotos ? 'image/jpeg' : undefined,
        }),
      });
      if (apiRes.ok) {
        const resData = await apiRes.json();
        if (resData.success) {
          sent = true;
          for (let i = 1; i < record.photoUrls.length; i++) {
            try {
              await fetch(sendUrl, {
                method: 'POST',
                headers: sendHeaders,
                body: JSON.stringify({
                  text: getExtraPhotoCaption(i, true),
                  clientPhone: cleanPhone,
                  clientId: record.clientId,
                  waSettings: currentSettings,
                  senderName: record.techName || 'Técnico',
                  message_client_id: `visit_rep_off_photo_${record.clientId}_${i}_${Date.now()}`,
                  mediaBase64: record.photoUrls[i],
                  mediaUrl: uploadedPhotoUrls[i] || undefined,
                  mimeType: 'image/jpeg',
                }),
              });
            } catch {}
          }
        }
      }
    } catch {}

    if (!sent) {
      if (effectiveProvider === 'astracalls') {
        await sendAstraCallsMessage(
          cleanPhone,
          message,
          currentSettings,
          reportMsgClientId,
          primaryPhotoBase64,
          hasPhotos ? 'image/jpeg' : undefined
        );
      } else if (effectiveProvider === 'meta') {
        await sendMetaMessage(
          record.clientPhone,
          message,
          currentSettings,
          reportMsgClientId,
          primaryPhotoBase64,
          hasPhotos ? 'image/jpeg' : undefined
        );
      } else if (effectiveProvider === 'evolution') {
        await sendEvolutionMessage(
          record.clientPhone,
          message,
          currentSettings,
          reportMsgClientId,
          primaryPhotoBase64,
          hasPhotos ? 'image/jpeg' : undefined
        );
      }
    }
  } catch (err) {
    console.warn('[OfflineSync] Falha secundária ao disparar WhatsApp adiado:', err);
  }
}

async function syncSingleVisitRecord(record: OfflineVisitRecord): Promise<void> {
  // 1. Upload de fotos (best-effort; mantém base64 no registro da visita se storage falhar)
  let uploadedPhotoUrls: string[] = [];
  if (record.photoUrls && record.photoUrls.length > 0) {
    uploadedPhotoUrls = await Promise.all(
      record.photoUrls.map(async (photo) => {
        if (!photo) return '';
        if (photo.startsWith('http')) return photo;
        try {
          return await uploadMediaToPublicStorage(photo, 'image/jpeg');
        } catch {
          return '';
        }
      })
    );
  }

  let recordedVisitId: string | null = null;

  if (record.isOneOffJob) {
    let fullReport = record.notes;
    const validLinks = uploadedPhotoUrls.filter(Boolean);
    if (validLinks.length > 0 && !fullReport.includes('📸 Fotos do Atendimento:')) {
      fullReport +=
        `\n\n📸 Fotos do Atendimento:\n` +
        validLinks.map((u, i) => `• Foto ${i + 1}: ${u}`).join('\n');
    }

    const { error: oneOffError } = await supabase
      .from('oneoffjobs')
      .update({
        status: record.needsReturn ? 'em_andamento' : 'concluido',
        return_date: record.needsReturn ? record.returnDate : null,
        report: fullReport,
        updated_at: record.date,
      })
      .eq('id', record.clientId);
    if (oneOffError) throw oneOffError;
    recordedVisitId = record.clientId;
  } else {
    // Checagem de idempotência: evita duplicar caso a visita já tenha sido gravada
    const { data: existingFinalized, error: checkErr } = await supabase
      .from('visits')
      .select('id, status')
      .eq('client_id', record.clientId)
      .eq('time', record.time)
      .in('status', ['finalizada', 'realizada'])
      .limit(1);

    if (checkErr) throw checkErr;

    if (existingFinalized && existingFinalized.length > 0) {
      recordedVisitId = existingFinalized[0].id;
    } else {
      // Verifica se existe agendamento prévio para atualizar em vez de duplicar
      const { data: existingAgendada } = await supabase
        .from('visits')
        .select('id')
        .eq('client_id', record.clientId)
        .eq('date', record.time)
        .limit(1);

      const safeAdminId = record.adminId || '698dfcdd-7c91-4df5-aaee-eae9e67f15ae';
      const safeEmployeeId = record.employeeId || safeAdminId;

      if (existingAgendada && existingAgendada.length > 0) {
        const { error: updateErr } = await supabase
          .from('visits')
          .update({
            admin_id: safeAdminId,
            client_id: record.clientId,
            employee_id: safeEmployeeId,
            date: record.date,
            time: record.time,
            notes: record.notes,
            photo_urls: record.photoUrls || [],
            location: record.location,
            status: 'realizada',
          })
          .eq('id', existingAgendada[0].id);
        if (updateErr) throw updateErr;
        recordedVisitId = existingAgendada[0].id;
      } else {
        const { data: insertedList, error: insertErr } = await supabase
          .from('visits')
          .insert({
            admin_id: safeAdminId,
            client_id: record.clientId,
            employee_id: safeEmployeeId,
            date: record.date,
            time: record.time,
            notes: record.notes,
            photo_urls: record.photoUrls || [],
            location: record.location,
            status: 'realizada',
          })
          .select('id');
        if (insertErr) throw insertErr;
        recordedVisitId = insertedList?.[0]?.id || null;
      }
    }

    // Atualiza last_visit_date e localização (se cliente ainda não tinha GPS)
    try {
      const clientUpdate: Record<string, any> = {
        last_visit_date: record.date,
      };
      if (
        !record.clientHadLocation &&
        record.location &&
        record.location.lat &&
        record.location.lng
      ) {
        clientUpdate.location = `${record.location.lat},${record.location.lng}`;
      }
      await supabase.from('clients').update(clientUpdate).eq('id', record.clientId);
    } catch {}

    // Verifica visita remarcada (visita espelho na data original)
    try {
      const extraVisitsRaw = Array.isArray(record.extraVisitsRaw) ? record.extraVisitsRaw : [];
      const targetStr = `${record.time}:from:`;
      const rescheduleEntry = extraVisitsRaw.find(
        (v: any) => typeof v === 'string' && v.startsWith(targetStr)
      );
      if (rescheduleEntry) {
        const originalDate = rescheduleEntry.split(':from:')[1];
        if (originalDate) {
          const { data: ghostExists } = await supabase
            .from('visits')
            .select('id')
            .eq('client_id', record.clientId)
            .eq('time', originalDate)
            .in('status', ['finalizada', 'realizada'])
            .limit(1);

          if (!ghostExists || ghostExists.length === 0) {
            await supabase.from('visits').insert({
              admin_id: record.adminId,
              client_id: record.clientId,
              employee_id: record.employeeId,
              date: record.date,
              time: originalDate,
              notes:
                `[SERVIÇO REALIZADO NO DIA ${record.time.split('-').reverse().join('/')}]\n\n` +
                record.notes,
              photo_urls: record.photoUrls || [],
              location: record.location,
              status: 'realizada',
            });
          }

          const newExtraVisits = extraVisitsRaw.filter((v: any) => v !== rescheduleEntry);
          await supabase
            .from('clients')
            .update({ extra_visits: newExtraVisits })
            .eq('id', record.clientId);
        }
      }
    } catch {}

    // Mantém as 60 visitas mais recentes por cliente (mesma regra do fluxo online para preservar o histórico mensal)
    try {
      const { data: visitsData } = await supabase
        .from('visits')
        .select('id, date')
        .eq('client_id', record.clientId)
        .eq('admin_id', record.adminId)
        .order('date', { ascending: false });

      if (visitsData && visitsData.length > 60) {
        const toDelete = visitsData.slice(60).map((v) => v.id);
        for (const oldId of toDelete) {
          try {
            await supabase.from('chat_sessions').update({ visit_id: null }).eq('visit_id', oldId);
            await supabase.from('visits').delete().eq('id', oldId);
          } catch {}
        }
      }
    } catch {}
  }

  // Fecha sessão de chat ativa se houver (best-effort)
  if (!record.needsReturn) {
    try {
      const closeHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
      fetch(getApiUrl('/api/chat/close'), {
        method: 'POST',
        headers: closeHeaders,
        body: JSON.stringify({ clientId: record.clientId }),
      }).catch(() => {});

      const { data: clientSessions } = await supabase
        .from('chat_sessions')
        .select('id')
        .eq('client_id', record.clientId)
        .eq('status', 'open');
      if (clientSessions && clientSessions.length > 0) {
        const sIds = clientSessions.map((s: any) => s.id);
        await supabase.from('chat_messages').delete().in('session_id', sIds);
        await supabase
          .from('chat_sessions')
          .update({ status: 'closed', closed_at: new Date().toISOString() })
          .in('id', sIds);
      }
    } catch {}
  }

  // Notificação push ao admin (best-effort)
  if (record.adminId) {
    notifyAdminAttendanceFinished({
      adminId: record.adminId,
      employeeId: record.employeeId,
      clientId: record.clientId,
      clientName: record.clientName || 'Cliente',
      techName: record.techName || 'Colaborador',
      visitId: recordedVisitId || `${record.clientId}_${record.time}`,
      type: record.isOneOffJob ? 'job' : 'visit',
      notes: record.summaryPlainNotes || record.notes,
    }).catch(() => {});
  }

  // Envio adiado do WhatsApp via API (se o técnico marcou Sim)
  if (record.sendWhatsApp) {
    dispatchDeferredWhatsApp(record, uploadedPhotoUrls).catch(() => {});
  }
}

export async function syncPendingVisitsNow(options?: {
  onlyId?: string;
  includeErrors?: boolean;
}): Promise<OfflineSyncResult> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    setOnlineStatus(false);
    return {
      syncedCount: 0,
      failedCount: 0,
      skippedCount: currentState.pendingCount,
      syncedClientIds: [],
      errors: [],
    };
  }

  if (activeSyncPromise) {
    return activeSyncPromise;
  }

  const runSync = async (): Promise<OfflineSyncResult> => {
    await migrateLegacyLocalStorageVisits();
    const queue = await getAllPendingVisits();
    const targets = queue.filter((item) => {
      if (options?.onlyId) return item.id === options.onlyId;
      if (options?.includeErrors === false && item.status === 'error') return false;
      return true;
    });

    if (targets.length === 0) {
      await refreshOfflineQueueState();
      return {
        syncedCount: 0,
        failedCount: 0,
        skippedCount: 0,
        syncedClientIds: [],
        errors: [],
      };
    }

    currentState = { ...currentState, isSyncing: true, isOnline: true };
    emitState();

    const result: OfflineSyncResult = {
      syncedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      syncedClientIds: [],
      errors: [],
    };

    try {
      for (const item of targets) {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          setOnlineStatus(false);
          result.skippedCount++;
          break;
        }

        const syncingRecord: OfflineVisitRecord = {
          ...item,
          status: 'syncing',
          attempts: (item.attempts || 0) + 1,
          lastAttemptAt: new Date().toISOString(),
        };
        await updatePendingVisit(syncingRecord);
        await refreshOfflineQueueState();

        try {
          await syncSingleVisitRecord(syncingRecord);
          await runTx(STORE_PENDING_VISITS, 'readwrite', (store) => store.delete(item.id));
          result.syncedCount++;
          result.syncedClientIds.push(item.clientId);
        } catch (err: any) {
          const message = err?.message || 'Erro de conexão durante a sincronização.';
          const networkDrop = isLikelyNetworkError(err);

          const failedRecord: OfflineVisitRecord = {
            ...syncingRecord,
            status: networkDrop ? 'pending' : 'error',
            lastError: networkDrop
              ? 'Sinal instável durante o envio. Tentaremos novamente automaticamente.'
              : message,
          };
          await updatePendingVisit(failedRecord);
          result.failedCount++;
          result.errors.push({
            id: item.id,
            clientName: item.clientName,
            error: failedRecord.lastError || message,
          });

          // Se a internet caiu no meio do lote, pausa até reconectar
          if (networkDrop) {
            break;
          }
        }
      }
    } finally {
      const updatedVisits = await getAllPendingVisits().catch(() => []);
      updatedVisits.sort(
        (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      );
      currentState = {
        ...currentState,
        isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
        isSyncing: false,
        pendingVisits: updatedVisits,
        pendingCount: updatedVisits.length,
        errorCount: updatedVisits.filter((v) => v.status === 'error').length,
        lastSyncedAt: result.syncedCount > 0 ? new Date().toISOString() : currentState.lastSyncedAt,
        lastSyncResult: result,
      };
      emitState();
    }

    return result;
  };

  activeSyncPromise = runSync().finally(() => {
    activeSyncPromise = null;
  });

  return activeSyncPromise;
}

// ============================================================================
// CACHE DE ROTAS OFFLINE (IndexedDB — suporta histórico e parâmetros sem limite)
// ============================================================================

export function buildRouteSnapshotKey(
  adminId: string,
  employeeId: string,
  routeDate: string
): string {
  return `${adminId}_${employeeId}_${routeDate}`;
}

export async function saveRouteSnapshot(
  snapshot: Omit<OfflineRouteSnapshot, 'key' | 'savedAt'>
): Promise<OfflineRouteSnapshot> {
  const key = buildRouteSnapshotKey(
    snapshot.adminId,
    snapshot.employeeId,
    snapshot.routeDate
  );
  const fullSnapshot: OfflineRouteSnapshot = {
    ...snapshot,
    key,
    savedAt: new Date().toISOString(),
  };

  if (isIndexedDBAvailable()) {
    try {
      await runTx(STORE_ROUTE_SNAPSHOTS, 'readwrite', (store) => store.put(fullSnapshot));
      pruneOldSnapshots().catch(() => {});
    } catch (err) {
      console.warn('[OfflineSync] Falha ao salvar snapshot de rota no IndexedDB:', err);
    }
  }

  return fullSnapshot;
}

export async function loadRouteSnapshot(
  adminId: string,
  employeeId: string,
  routeDate: string
): Promise<OfflineRouteSnapshot | null> {
  const key = buildRouteSnapshotKey(adminId, employeeId, routeDate);

  if (isIndexedDBAvailable()) {
    try {
      const found = await runTx<OfflineRouteSnapshot | undefined>(
        STORE_ROUTE_SNAPSHOTS,
        'readonly',
        (store) => store.get(key)
      );
      if (found) return found;
    } catch (err) {
      console.warn('[OfflineSync] Falha ao ler snapshot de rota no IndexedDB:', err);
    }
  }

  // Fallback para cache legado do localStorage
  try {
    const legacyKey = `cached_routes_${adminId}_${employeeId}_${routeDate}`;
    const raw = localStorage.getItem(legacyKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        key,
        adminId,
        employeeId,
        routeDate,
        savedAt: parsed.savedAt || new Date().toISOString(),
        clients: parsed.clients || [],
        completed: Array.isArray(parsed.completed) ? parsed.completed : [],
        chatStatusByClient: parsed.chatStatusByClient || {},
        unreadMap: parsed.unreadMap || {},
        lastVisitByClient: parsed.lastVisitByClient || {},
        securityNotesByClient: parsed.securityNotesByClient || {},
        poolPreferences: parsed.poolPreferences || {},
        employees: parsed.employees || [],
      };
    }
  } catch {}

  return null;
}

export async function deleteRouteSnapshot(
  adminId: string,
  employeeId: string,
  routeDate: string
): Promise<void> {
  const key = buildRouteSnapshotKey(adminId, employeeId, routeDate);
  if (isIndexedDBAvailable()) {
    try {
      await runTx(STORE_ROUTE_SNAPSHOTS, 'readwrite', (store) => store.delete(key));
    } catch {}
  }
  try {
    localStorage.removeItem(`cached_routes_${adminId}_${employeeId}_${routeDate}`);
  } catch {}
}

export async function updateRouteSnapshotSecurityNote(
  adminId: string,
  employeeId: string,
  routeDate: string,
  clientId: string,
  note: string | null
): Promise<void> {
  const existing = await loadRouteSnapshot(adminId, employeeId, routeDate);
  if (!existing) return;
  const nextNotes = { ...(existing.securityNotesByClient || {}) };
  if (note) {
    nextNotes[clientId] = note;
  } else {
    delete nextNotes[clientId];
  }
  await saveRouteSnapshot({
    ...existing,
    securityNotesByClient: nextNotes,
  });
}

async function pruneOldSnapshots(): Promise<void> {
  if (!isIndexedDBAvailable()) return;
  const all = await runTx<OfflineRouteSnapshot[]>(STORE_ROUTE_SNAPSHOTS, 'readonly', (store) =>
    store.getAll()
  );
  const cutoff = Date.now() - SNAPSHOT_RETENTION_MS;
  for (const snap of all) {
    const ts = new Date(snap.savedAt).getTime();
    if (Number.isFinite(ts) && ts < cutoff) {
      await runTx(STORE_ROUTE_SNAPSHOTS, 'readwrite', (store) => store.delete(snap.key));
    }
  }
}

// ============================================================================
// RASCUNHOS AUTOMÁTICOS DE RELATÓRIO (IndexedDB — recupera foto/parâmetros)
// ============================================================================

export function buildReportDraftKey(clientId: string, routeDate: string): string {
  return `draft_${clientId}_${routeDate}`;
}

export async function saveReportDraft(
  draft: Omit<OfflineReportDraftRecord, 'key' | 'updatedAt'>
): Promise<void> {
  if (!isIndexedDBAvailable()) return;
  const key = buildReportDraftKey(draft.clientId, draft.routeDate);
  const record: OfflineReportDraftRecord = {
    ...draft,
    key,
    updatedAt: new Date().toISOString(),
  };
  try {
    await runTx(STORE_REPORT_DRAFTS, 'readwrite', (store) => store.put(record));
  } catch (err) {
    console.warn('[OfflineSync] Falha ao salvar rascunho de relatório:', err);
  }
}

export async function loadReportDraft(
  clientId: string,
  routeDate: string
): Promise<OfflineReportDraftRecord | null> {
  if (!isIndexedDBAvailable()) return null;
  const key = buildReportDraftKey(clientId, routeDate);
  try {
    const found = await runTx<OfflineReportDraftRecord | undefined>(
      STORE_REPORT_DRAFTS,
      'readonly',
      (store) => store.get(key)
    );
    return found || null;
  } catch {
    return null;
  }
}

export async function deleteReportDraft(clientId: string, routeDate: string): Promise<void> {
  if (!isIndexedDBAvailable()) return;
  const key = buildReportDraftKey(clientId, routeDate);
  try {
    await runTx(STORE_REPORT_DRAFTS, 'readwrite', (store) => store.delete(key));
  } catch {}
}

export async function pruneExpiredDrafts(): Promise<void> {
  if (!isIndexedDBAvailable()) return;
  try {
    const all = await runTx<OfflineReportDraftRecord[]>(STORE_REPORT_DRAFTS, 'readonly', (store) =>
      store.getAll()
    );
    const cutoff = Date.now() - DRAFT_RETENTION_MS;
    for (const draft of all) {
      const ts = new Date(draft.updatedAt).getTime();
      if (Number.isFinite(ts) && ts < cutoff) {
        await runTx(STORE_REPORT_DRAFTS, 'readwrite', (store) => store.delete(draft.key));
      }
    }
  } catch {}
}

export async function getAllDraftClientIdsForDate(routeDate: string): Promise<Set<string>> {
  const result = new Set<string>();
  if (!isIndexedDBAvailable()) return result;
  try {
    const all = await runTx<OfflineReportDraftRecord[]>(STORE_REPORT_DRAFTS, 'readonly', (store) =>
      store.getAll()
    );
    all.forEach((d) => {
      if (d.routeDate === routeDate) {
        result.add(d.clientId);
      }
    });
  } catch {}
  return result;
}
