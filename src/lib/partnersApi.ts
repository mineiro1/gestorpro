import { supabase } from './supabase';

export interface PartnerStore {
  id: string;
  adminId?: string;
  name: string;
  phone: string;
  notes?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface PartnerTechnician {
  id: string;
  adminId?: string;
  name: string;
  phone: string;
  specialty?: string;
  createdAt?: string;
  updatedAt?: string;
}

async function getAuthHeaders(): Promise<Record<string, string>> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const token = session?.access_token;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function requestJson<T>(url: string, options: RequestInit = {}): Promise<T> {
  const authHeaders = await getAuthHeaders();
  const res = await fetch(url, {
    ...options,
    headers: {
      ...authHeaders,
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Falha na requisição (HTTP ${res.status}).`);
  }
  return data as T;
}

export async function listPartnerStores(): Promise<PartnerStore[]> {
  const res = await requestJson<{ success: boolean; stores: PartnerStore[] }>('/api/partners/stores');
  return Array.isArray(res.stores) ? res.stores : [];
}

export async function createPartnerStore(payload: {
  name: string;
  phone: string;
  notes?: string;
}): Promise<{ store: PartnerStore; stores: PartnerStore[] }> {
  const res = await requestJson<{ success: boolean; store: PartnerStore; stores: PartnerStore[] }>(
    '/api/partners/stores',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  return { store: res.store, stores: Array.isArray(res.stores) ? res.stores : [] };
}

export async function deletePartnerStore(id: string): Promise<PartnerStore[]> {
  const res = await requestJson<{ success: boolean; stores: PartnerStore[] }>(
    `/api/partners/stores/${encodeURIComponent(id)}`,
    { method: 'DELETE' }
  );
  return Array.isArray(res.stores) ? res.stores : [];
}

export async function listPartnerTechnicians(): Promise<PartnerTechnician[]> {
  const res = await requestJson<{ success: boolean; technicians: PartnerTechnician[] }>(
    '/api/partners/technicians'
  );
  return Array.isArray(res.technicians) ? res.technicians : [];
}

export async function createPartnerTechnician(payload: {
  name: string;
  phone: string;
  specialty?: string;
}): Promise<{ technician: PartnerTechnician; technicians: PartnerTechnician[] }> {
  const res = await requestJson<{
    success: boolean;
    technician: PartnerTechnician;
    technicians: PartnerTechnician[];
  }>('/api/partners/technicians', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return {
    technician: res.technician,
    technicians: Array.isArray(res.technicians) ? res.technicians : [],
  };
}

export async function deletePartnerTechnician(id: string): Promise<PartnerTechnician[]> {
  const res = await requestJson<{ success: boolean; technicians: PartnerTechnician[] }>(
    `/api/partners/technicians/${encodeURIComponent(id)}`,
    { method: 'DELETE' }
  );
  return Array.isArray(res.technicians) ? res.technicians : [];
}
