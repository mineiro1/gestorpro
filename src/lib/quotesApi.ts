import { getApiUrl } from './apiConfig';
import { getAuthHeaders } from './authFetch';

export type QuoteStatus = 'pendente' | 'aprovado' | 'recusado' | 'agendado' | 'cancelado';

export interface QuoteLineItem {
  description: string;
  amount: number;
}

export interface OneOffQuoteRecord {
  id: string;
  adminId: string;
  token: string;
  clientId?: string | null;
  clientName: string;
  clientPhone: string;
  address: string;
  title: string;
  description: string;
  items: QuoteLineItem[];
  price: number;
  validUntil?: string | null;
  status: QuoteStatus;
  approvedAt?: string | null;
  approvedByName?: string | null;
  approvalChannel?: 'portal' | 'link_whatsapp' | null;
  rejectedAt?: string | null;
  rejectionReason?: string | null;
  scheduledJobId?: string | null;
  scheduledDate?: string | null;
  scheduledEmployeeId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicQuotePayload {
  id?: string;
  token: string;
  title: string;
  description: string;
  items: QuoteLineItem[];
  price: number;
  clientName: string;
  clientPhoneMasked?: string;
  address: string;
  validUntil?: string | null;
  expired: boolean;
  status: QuoteStatus;
  approvedAt?: string | null;
  approvedByName?: string | null;
  rejectedAt?: string | null;
  rejectionReason?: string | null;
  scheduledDate?: string | null;
  createdAt: string;
  companyName: string;
  logoUrl?: string;
}

export function buildQuoteApprovalUrl(token: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/orcamento/${token}`;
}

export async function listAdminQuotes(): Promise<OneOffQuoteRecord[]> {
  const headers = await getAuthHeaders();
  const res = await fetch(getApiUrl('/api/quotes'), { headers });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Não foi possível carregar os orçamentos.');
  }
  return Array.isArray(data.quotes) ? data.quotes : [];
}

export async function createAdminQuote(payload: {
  clientId?: string | null;
  clientName: string;
  clientPhone: string;
  address: string;
  title: string;
  description: string;
  items: QuoteLineItem[];
  price: number;
  validUntil?: string | null;
}): Promise<OneOffQuoteRecord> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(getApiUrl('/api/quotes'), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Não foi possível criar o orçamento.');
  }
  return data.quote;
}

export async function updateAdminQuote(
  id: string,
  payload: Partial<{
    clientId: string | null;
    clientName: string;
    clientPhone: string;
    address: string;
    title: string;
    description: string;
    items: QuoteLineItem[];
    price: number;
    validUntil: string | null;
    reopen: boolean;
  }>
): Promise<OneOffQuoteRecord> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(getApiUrl(`/api/quotes/${encodeURIComponent(id)}`), {
    method: 'PATCH',
    headers,
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Não foi possível atualizar o orçamento.');
  }
  return data.quote;
}

export async function scheduleAdminQuote(
  id: string,
  payload: { date: string; employeeId?: string | null }
): Promise<{ quote: OneOffQuoteRecord; jobId: string }> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(getApiUrl(`/api/quotes/${encodeURIComponent(id)}/schedule`), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Não foi possível agendar o serviço.');
  }
  return { quote: data.quote, jobId: data.jobId };
}

export async function deleteAdminQuote(id: string): Promise<void> {
  const headers = await getAuthHeaders();
  const res = await fetch(getApiUrl(`/api/quotes/${encodeURIComponent(id)}`), {
    method: 'DELETE',
    headers,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Não foi possível excluir o orçamento.');
  }
}

export async function listClientPortalQuotes(): Promise<PublicQuotePayload[]> {
  const headers = await getAuthHeaders();
  const res = await fetch(getApiUrl('/api/client/quotes'), { headers });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Não foi possível carregar seus orçamentos.');
  }
  return Array.isArray(data.quotes) ? data.quotes : [];
}

export async function respondClientPortalQuote(
  id: string,
  decision: 'approve' | 'reject',
  reason?: string
): Promise<PublicQuotePayload> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(getApiUrl(`/api/client/quotes/${encodeURIComponent(id)}/respond`), {
    method: 'POST',
    headers,
    body: JSON.stringify({ decision, reason }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Não foi possível registrar sua resposta.');
  }
  return data.quote;
}

export async function fetchPublicQuoteByToken(token: string): Promise<PublicQuotePayload> {
  const res = await fetch(getApiUrl(`/api/quotes/public/${encodeURIComponent(token)}`));
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Orçamento não encontrado.');
  }
  return data.quote;
}

export async function respondPublicQuoteByToken(
  token: string,
  payload: { decision: 'approve' | 'reject'; approverName?: string; reason?: string }
): Promise<PublicQuotePayload> {
  const res = await fetch(getApiUrl(`/api/quotes/public/${encodeURIComponent(token)}/respond`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Não foi possível registrar sua resposta.');
  }
  return data.quote;
}
