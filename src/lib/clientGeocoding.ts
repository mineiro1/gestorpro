import { getApiUrl } from './apiConfig';

export interface CachedClientGeocode {
  lat: number;
  lng: number;
  placeId?: string;
  formattedAddress?: string;
  addressSignature: string;
  geocodedAt: string;
}

const LOCAL_CACHE_KEY = 'rs_piscinas_client_geocode_cache_v1';
const MAX_CACHE_AGE_MS = 29 * 24 * 60 * 60 * 1000; // Máximo 29 dias (dentro do limite ToS de 30 dias)

export function normalizeAddressSignature(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function buildClientGeocodeSignature(client: any): string {
  if (!client) return '';
  const rawAddress = String(client.address || '').trim();
  const streetParts = [
    String(client.street || client.logradouro || '').trim(),
    String(client.street_number || client.numero || '').trim(),
    String(client.neighborhood || client.bairro || '').trim(),
  ].filter(Boolean);

  const baseLine = rawAddress || streetParts.join(', ');
  if (!baseLine || baseLine.length < 4) return '';

  const city = String(client.city || client.cidade || '').trim();
  const state = String(client.state || client.uf || '').trim().toUpperCase();
  const zipDigits = String(client.zip || client.cep || '').replace(/\D/g, '');
  const normalizedBase = normalizeAddressSignature(baseLine);

  const parts: string[] = [baseLine];
  const effectiveCity = city || 'Campo Grande';
  const effectiveState = state || 'MS';

  if (!normalizedBase.includes(normalizeAddressSignature(effectiveCity))) {
    parts.push(effectiveCity);
  }
  if (!new RegExp(`\\b${effectiveState.toLowerCase()}\\b`).test(normalizedBase)) {
    parts.push(effectiveState);
  }
  if (zipDigits.length === 8 && !baseLine.replace(/\D/g, '').includes(zipDigits)) {
    parts.push(`${zipDigits.slice(0, 5)}-${zipDigits.slice(5)}`);
  }
  if (!normalizedBase.includes('brasil') && !normalizedBase.includes('brazil')) {
    parts.push('Brasil');
  }

  return normalizeAddressSignature(parts.join(', '));
}

export function isCachedGeocodeValid(
  entry: CachedClientGeocode | null | undefined,
  expectedSignature: string
): boolean {
  if (!entry || !expectedSignature) return false;
  if (!Number.isFinite(entry.lat) || !Number.isFinite(entry.lng)) return false;
  if (entry.addressSignature !== expectedSignature) return false;
  if (!entry.geocodedAt) return false;
  const ageMs = Date.now() - new Date(entry.geocodedAt).getTime();
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < MAX_CACHE_AGE_MS;
}

export function readLocalGeocodeCache(): Record<string, CachedClientGeocode> {
  try {
    const raw = localStorage.getItem(LOCAL_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function writeLocalGeocodeEntries(entries: Record<string, CachedClientGeocode>): void {
  try {
    const current = readLocalGeocodeCache();
    const merged: Record<string, CachedClientGeocode> = { ...current };
    const now = Date.now();

    Object.entries(entries).forEach(([clientId, entry]) => {
      if (entry && Number.isFinite(entry.lat) && Number.isFinite(entry.lng)) {
        merged[clientId] = entry;
      }
    });

    // Remove entradas expiradas (>29 dias) para manter cache enxuto e dentro da política do Google Maps
    Object.keys(merged).forEach((key) => {
      const ts = merged[key]?.geocodedAt ? new Date(merged[key].geocodedAt).getTime() : 0;
      if (!ts || now - ts > MAX_CACHE_AGE_MS) {
        delete merged[key];
      }
    });

    localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(merged));
  } catch {
    // Ignora erros de cota do localStorage
  }
}

export function invalidateLocalClientGeocode(clientId: string): void {
  if (!clientId) return;
  try {
    const current = readLocalGeocodeCache();
    if (current[clientId]) {
      delete current[clientId];
      localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(current));
    }
  } catch {
    // Ignora
  }
}

export async function geocodeClientsBatch(
  clients: Array<any>,
  options: { forceRefresh?: boolean } = {}
): Promise<{
  results: Record<string, CachedClientGeocode>;
  errorCode?: string | null;
  errorMessage?: string | null;
}> {
  if (!clients.length) return { results: {} };

  const payloadClients = clients.map((c) => ({
    id: String(c.id),
    address: c.address || '',
    street: c.street || c.logradouro || '',
    street_number: c.street_number || c.numero || '',
    neighborhood: c.neighborhood || c.bairro || '',
    city: c.city || c.cidade || '',
    state: c.state || c.uf || '',
    zip: c.zip || c.cep || '',
    location: c.location || null,
    isOneOffJob: Boolean(c.isOneOffJob),
  }));

  const res = await fetch(getApiUrl('/api/maps/geocode-clients'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clients: payloadClients,
      forceRefresh: Boolean(options.forceRefresh),
    }),
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const data = await res.json();
  const results: Record<string, CachedClientGeocode> = data?.results || {};
  if (Object.keys(results).length > 0) {
    writeLocalGeocodeEntries(results);
  }
  return {
    results,
    errorCode: data?.errorCode || null,
    errorMessage: data?.errorMessage || null,
  };
}

export async function geocodeAndSaveSingleClient(client: {
  id: string;
  address?: string;
  street?: string;
  street_number?: string;
  neighborhood?: string;
  city?: string;
  state?: string;
  zip?: string;
}): Promise<CachedClientGeocode | null> {
  if (!client?.id) return null;
  invalidateLocalClientGeocode(client.id);

  try {
    const res = await fetch(getApiUrl('/api/maps/geocode-client'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...client,
        forceRefresh: true,
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.success && data.result) {
      writeLocalGeocodeEntries({ [client.id]: data.result });
      return data.result as CachedClientGeocode;
    }
    return null;
  } catch {
    return null;
  }
}
