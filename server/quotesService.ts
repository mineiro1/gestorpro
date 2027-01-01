import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  authenticateRequest,
  readPrivateBuffer,
  sanitizeIdSegment,
  savePrivateBuffer,
} from './nfseService';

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

interface QuoteTokenIndexEntry {
  adminId: string;
  quoteId: string;
  createdAt: string;
}

function cleanText(val: unknown, maxLen: number): string {
  return String(val ?? '').trim().slice(0, maxLen);
}

function normalizeDigits(val: unknown): string {
  return String(val ?? '').replace(/\D/g, '');
}

function phonesMatch(a: string, b: string): boolean {
  const da = normalizeDigits(a);
  const db = normalizeDigits(b);
  if (da.length < 8 || db.length < 8) return false;
  return da.slice(-8) === db.slice(-8);
}

function maskPhone(phone: string): string {
  const digits = normalizeDigits(phone);
  if (digits.length < 4) return '';
  return `••••-${digits.slice(-4)}`;
}

function normalizeItems(rawItems: unknown): QuoteLineItem[] {
  if (!Array.isArray(rawItems)) return [];
  const items: QuoteLineItem[] = [];
  for (const item of rawItems.slice(0, 20)) {
    const desc = cleanText((item as any)?.description, 160);
    const amount = Number((item as any)?.amount);
    if (!desc) continue;
    items.push({
      description: desc,
      amount: Number.isFinite(amount) && amount >= 0 ? Math.round(amount * 100) / 100 : 0,
    });
  }
  return items;
}

function normalizeValidUntil(raw: unknown): string | null {
  const s = String(raw ?? '').trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return null;
}

function isQuoteExpired(quote: OneOffQuoteRecord): boolean {
  if (!quote.validUntil || quote.status !== 'pendente') return false;
  const today = new Date().toISOString().slice(0, 10);
  return quote.validUntil < today;
}

function isValidToken(token: string): boolean {
  return /^[a-f0-9]{32,64}$/i.test(token);
}

async function readAdminQuotes(
  supabaseAdmin: SupabaseClient,
  adminId: string
): Promise<OneOffQuoteRecord[]> {
  const safeAdmin = sanitizeIdSegment(adminId);
  if (!safeAdmin) return [];
  const buf = await readPrivateBuffer(supabaseAdmin, `quotes/admin_${safeAdmin}.json`);
  if (!buf) return [];
  try {
    const parsed = JSON.parse(buf.toString('utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveAdminQuotes(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  quotes: OneOffQuoteRecord[]
): Promise<void> {
  const safeAdmin = sanitizeIdSegment(adminId);
  if (!safeAdmin) throw new Error('Conta administrativa inválida.');
  await savePrivateBuffer(
    supabaseAdmin,
    `quotes/admin_${safeAdmin}.json`,
    Buffer.from(JSON.stringify(quotes, null, 2), 'utf-8'),
    'application/json'
  );
}

async function saveTokenIndex(
  supabaseAdmin: SupabaseClient,
  token: string,
  entry: QuoteTokenIndexEntry
): Promise<void> {
  if (!isValidToken(token)) return;
  await savePrivateBuffer(
    supabaseAdmin,
    `quotes/token_${token.toLowerCase()}.json`,
    Buffer.from(JSON.stringify(entry), 'utf-8'),
    'application/json'
  );
}

async function readTokenIndex(
  supabaseAdmin: SupabaseClient,
  token: string
): Promise<QuoteTokenIndexEntry | null> {
  if (!isValidToken(token)) return null;
  const buf = await readPrivateBuffer(supabaseAdmin, `quotes/token_${token.toLowerCase()}.json`);
  if (!buf) return null;
  try {
    const parsed = JSON.parse(buf.toString('utf-8'));
    if (parsed?.adminId && parsed?.quoteId) return parsed as QuoteTokenIndexEntry;
  } catch {
    // ignore
  }
  return null;
}

async function getAdminCompanyBranding(
  supabaseAdmin: SupabaseClient,
  adminId: string
): Promise<{ companyName: string; logoUrl: string }> {
  try {
    const { data } = await supabaseAdmin
      .from('users')
      .select('name, whatsapp_settings')
      .eq('id', adminId)
      .maybeSingle();
    const wa = (data?.whatsapp_settings || {}) as Record<string, any>;
    return {
      companyName: cleanText(wa.companyName || data?.name || 'Prestador de Serviços', 120),
      logoUrl: cleanText(wa.logoUrl || '', 500),
    };
  } catch {
    return { companyName: 'Prestador de Serviços', logoUrl: '' };
  }
}

async function resolveLoggedClientRecords(
  supabaseAdmin: SupabaseClient,
  actorUid: string,
  actorEmail: string,
  actorAdminId: string
): Promise<Array<{ id: string; admin_id: string; name: string; phone: string }>> {
  const results: Array<{ id: string; admin_id: string; name: string; phone: string }> = [];
  const seen = new Set<string>();

  const addRows = (rows: any[] | null | undefined) => {
    if (!Array.isArray(rows)) return;
    for (const r of rows) {
      if (!r?.id || seen.has(r.id)) continue;
      seen.add(r.id);
      results.push({
        id: String(r.id),
        admin_id: String(r.admin_id || actorAdminId || ''),
        name: String(r.name || ''),
        phone: String(r.phone || ''),
      });
    }
  };

  // 1. Por auth_user_id ou user_id
  const { data: byUser } = await supabaseAdmin
    .from('clients')
    .select('id, admin_id, name, phone')
    .or(`id.eq.${actorUid},user_id.eq.${actorUid}`);
  addRows(byUser);

  // 2. Por e-mail do usuário cliente
  if (actorEmail) {
    const { data: byEmail } = await supabaseAdmin
      .from('clients')
      .select('id, admin_id, name, phone')
      .ilike('email', actorEmail);
    addRows(byEmail);
  }

  // 3. Por telefone salvo no perfil users do cliente
  const { data: userRow } = await supabaseAdmin
    .from('users')
    .select('phone, admin_id')
    .eq('id', actorUid)
    .maybeSingle();
  const userPhone = normalizeDigits(userRow?.phone);
  const resolvedAdmin = String(userRow?.admin_id || actorAdminId || '').trim();
  if (userPhone.length >= 8 && resolvedAdmin) {
    const { data: byAdminClients } = await supabaseAdmin
      .from('clients')
      .select('id, admin_id, name, phone')
      .eq('admin_id', resolvedAdmin);
    if (Array.isArray(byAdminClients)) {
      addRows(byAdminClients.filter((c: any) => phonesMatch(String(c.phone || ''), userPhone)));
    }
  }

  return results;
}

function buildPublicQuotePayload(
  quote: OneOffQuoteRecord,
  branding: { companyName: string; logoUrl: string }
) {
  return {
    token: quote.token,
    title: quote.title,
    description: quote.description,
    items: quote.items || [],
    price: quote.price,
    clientName: quote.clientName,
    clientPhoneMasked: maskPhone(quote.clientPhone),
    address: quote.address,
    validUntil: quote.validUntil || null,
    expired: isQuoteExpired(quote),
    status: quote.status,
    approvedAt: quote.approvedAt || null,
    approvedByName: quote.approvedByName || null,
    rejectedAt: quote.rejectedAt || null,
    rejectionReason: quote.rejectionReason || null,
    scheduledDate: quote.scheduledDate || null,
    createdAt: quote.createdAt,
    companyName: branding.companyName,
    logoUrl: branding.logoUrl,
  };
}

export function registerQuoteRoutes(app: Express, supabaseAdmin: SupabaseClient) {
  // 1. Listar orçamentos da conta do admin/gestor autenticado
  app.get('/api/quotes', async (req: Request, res: Response) => {
    const actor = await authenticateRequest(req, supabaseAdmin);
    if (!actor) return res.status(401).json({ success: false, error: 'Autenticação obrigatória.' });
    if (!['admin', 'manager'].includes(actor.role)) {
      return res.status(403).json({ success: false, error: 'Acesso restrito a administradores e gestores.' });
    }

    try {
      const quotes = await readAdminQuotes(supabaseAdmin, actor.adminId);
      const sorted = [...quotes].sort((a, b) => {
        // Prioriza aprovados aguardando agendamento, depois pendentes, depois mais recentes
        const rank = (s: QuoteStatus) =>
          s === 'aprovado' ? 0 : s === 'pendente' ? 1 : s === 'agendado' ? 2 : 3;
        const diff = rank(a.status) - rank(b.status);
        if (diff !== 0) return diff;
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });
      return res.json({ success: true, quotes: sorted });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Erro ao carregar orçamentos.' });
    }
  });

  // 2. Criar novo orçamento de serviço avulso
  app.post('/api/quotes', async (req: Request, res: Response) => {
    const actor = await authenticateRequest(req, supabaseAdmin);
    if (!actor) return res.status(401).json({ success: false, error: 'Autenticação obrigatória.' });
    if (!['admin', 'manager'].includes(actor.role)) {
      return res.status(403).json({ success: false, error: 'Acesso restrito a administradores e gestores.' });
    }

    try {
      const body = req.body || {};
      const clientName = cleanText(body.clientName, 140);
      const title = cleanText(body.title, 160);
      const description = cleanText(body.description, 1500);
      const address = cleanText(body.address, 260);
      const clientPhone = normalizeDigits(body.clientPhone).slice(0, 15);
      const clientId = cleanText(body.clientId, 80) || null;
      const items = normalizeItems(body.items);
      const validUntil = normalizeValidUntil(body.validUntil);

      const itemsSum = items.reduce((acc, it) => acc + it.amount, 0);
      const rawPrice = Number(body.price);
      const price =
        Number.isFinite(rawPrice) && rawPrice > 0
          ? Math.round(rawPrice * 100) / 100
          : Math.round(itemsSum * 100) / 100;

      if (!clientName) {
        return res.status(400).json({ success: false, error: 'Informe o nome do cliente.' });
      }
      if (!title) {
        return res.status(400).json({ success: false, error: 'Informe o título do orçamento.' });
      }
      if (price <= 0) {
        return res.status(400).json({ success: false, error: 'Informe um valor total maior que zero.' });
      }

      // Se vinculou a um clientId, verifica se pertence ao mesmo admin
      let verifiedClientId: string | null = null;
      if (clientId) {
        const { data: cRow } = await supabaseAdmin
          .from('clients')
          .select('id')
          .eq('id', clientId)
          .eq('admin_id', actor.adminId)
          .maybeSingle();
        if (cRow?.id) verifiedClientId = String(cRow.id);
      }

      const now = new Date().toISOString();
      const id = `quote_${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
      const token = crypto.randomBytes(24).toString('hex');

      const record: OneOffQuoteRecord = {
        id,
        adminId: actor.adminId,
        token,
        clientId: verifiedClientId,
        clientName,
        clientPhone,
        address,
        title,
        description,
        items,
        price,
        validUntil,
        status: 'pendente',
        approvedAt: null,
        approvedByName: null,
        approvalChannel: null,
        rejectedAt: null,
        rejectionReason: null,
        scheduledJobId: null,
        scheduledDate: null,
        scheduledEmployeeId: null,
        createdAt: now,
        updatedAt: now,
      };

      const existing = await readAdminQuotes(supabaseAdmin, actor.adminId);
      existing.unshift(record);
      await saveAdminQuotes(supabaseAdmin, actor.adminId, existing);
      await saveTokenIndex(supabaseAdmin, token, {
        adminId: actor.adminId,
        quoteId: id,
        createdAt: now,
      });

      return res.status(201).json({ success: true, quote: record });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Erro ao criar orçamento.' });
    }
  });

  // 3. Atualizar orçamento existente da própria conta
  app.patch('/api/quotes/:id', async (req: Request, res: Response) => {
    const actor = await authenticateRequest(req, supabaseAdmin);
    if (!actor) return res.status(401).json({ success: false, error: 'Autenticação obrigatória.' });
    if (!['admin', 'manager'].includes(actor.role)) {
      return res.status(403).json({ success: false, error: 'Acesso restrito a administradores e gestores.' });
    }

    try {
      const quoteId = cleanText(req.params.id, 100);
      const quotes = await readAdminQuotes(supabaseAdmin, actor.adminId);
      const idx = quotes.findIndex((q) => q.id === quoteId && q.adminId === actor.adminId);
      if (idx === -1) {
        return res.status(404).json({ success: false, error: 'Orçamento não encontrado.' });
      }

      const current = quotes[idx];
      const body = req.body || {};
      const items = body.items !== undefined ? normalizeItems(body.items) : current.items;
      const itemsSum = items.reduce((acc, it) => acc + it.amount, 0);
      const rawPrice = body.price !== undefined ? Number(body.price) : current.price;
      const price =
        Number.isFinite(rawPrice) && rawPrice > 0
          ? Math.round(rawPrice * 100) / 100
          : itemsSum > 0
          ? Math.round(itemsSum * 100) / 100
          : current.price;

      let verifiedClientId = current.clientId ?? null;
      if (body.clientId !== undefined) {
        const cid = cleanText(body.clientId, 80);
        if (!cid) {
          verifiedClientId = null;
        } else {
          const { data: cRow } = await supabaseAdmin
            .from('clients')
            .select('id')
            .eq('id', cid)
            .eq('admin_id', actor.adminId)
            .maybeSingle();
          verifiedClientId = cRow?.id ? String(cRow.id) : null;
        }
      }

      const updated: OneOffQuoteRecord = {
        ...current,
        clientId: verifiedClientId,
        clientName: body.clientName !== undefined ? cleanText(body.clientName, 140) || current.clientName : current.clientName,
        clientPhone: body.clientPhone !== undefined ? normalizeDigits(body.clientPhone).slice(0, 15) : current.clientPhone,
        address: body.address !== undefined ? cleanText(body.address, 260) : current.address,
        title: body.title !== undefined ? cleanText(body.title, 160) || current.title : current.title,
        description: body.description !== undefined ? cleanText(body.description, 1500) : current.description,
        items,
        price,
        validUntil: body.validUntil !== undefined ? normalizeValidUntil(body.validUntil) : current.validUntil,
        // Permite reabrir um orçamento recusado para pendente se o admin editou e quer reenviar
        status:
          body.reopen === true && (current.status === 'recusado' || current.status === 'cancelado')
            ? 'pendente'
            : current.status,
        rejectedAt:
          body.reopen === true && (current.status === 'recusado' || current.status === 'cancelado')
            ? null
            : current.rejectedAt,
        rejectionReason:
          body.reopen === true && (current.status === 'recusado' || current.status === 'cancelado')
            ? null
            : current.rejectionReason,
        updatedAt: new Date().toISOString(),
      };

      quotes[idx] = updated;
      await saveAdminQuotes(supabaseAdmin, actor.adminId, quotes);

      return res.json({ success: true, quote: updated });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Erro ao atualizar orçamento.' });
    }
  });

  // 4. Agendar serviço avulso a partir de um orçamento aprovado (ação manual do admin)
  app.post('/api/quotes/:id/schedule', async (req: Request, res: Response) => {
    const actor = await authenticateRequest(req, supabaseAdmin);
    if (!actor) return res.status(401).json({ success: false, error: 'Autenticação obrigatória.' });
    if (!['admin', 'manager'].includes(actor.role)) {
      return res.status(403).json({ success: false, error: 'Acesso restrito a administradores e gestores.' });
    }

    try {
      const quoteId = cleanText(req.params.id, 100);
      const scheduledDate = normalizeValidUntil(req.body?.date);
      const employeeId = cleanText(req.body?.employeeId, 80) || null;

      if (!scheduledDate) {
        return res.status(400).json({ success: false, error: 'Informe uma data válida para agendar o serviço.' });
      }

      const quotes = await readAdminQuotes(supabaseAdmin, actor.adminId);
      const idx = quotes.findIndex((q) => q.id === quoteId && q.adminId === actor.adminId);
      if (idx === -1) {
        return res.status(404).json({ success: false, error: 'Orçamento não encontrado.' });
      }

      const quote = quotes[idx];
      if (quote.status === 'agendado' && quote.scheduledJobId) {
        return res.status(400).json({ success: false, error: 'Este orçamento já foi agendado.' });
      }

      const jobDescription = quote.address
        ? `${quote.title} · Endereço: ${quote.address}`
        : quote.title;

      const { data: insertedJob, error: insertErr } = await supabaseAdmin
        .from('oneoffjobs')
        .insert({
          admin_id: actor.adminId,
          title: quote.clientName,
          client_name: quote.clientName,
          client_phone: quote.clientPhone || null,
          description: jobDescription,
          date: scheduledDate,
          price: quote.price,
          employee_id: employeeId,
          status: 'pendente',
          created_at: new Date().toISOString(),
        })
        .select('id')
        .single();

      if (insertErr) {
        throw new Error(insertErr.message || 'Não foi possível criar o serviço avulso.');
      }

      const updated: OneOffQuoteRecord = {
        ...quote,
        status: 'agendado',
        scheduledJobId: String(insertedJob?.id || ''),
        scheduledDate,
        scheduledEmployeeId: employeeId,
        updatedAt: new Date().toISOString(),
      };

      quotes[idx] = updated;
      await saveAdminQuotes(supabaseAdmin, actor.adminId, quotes);

      return res.json({ success: true, quote: updated, jobId: updated.scheduledJobId });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Erro ao agendar serviço.' });
    }
  });

  // 5. Excluir orçamento da própria conta
  app.delete('/api/quotes/:id', async (req: Request, res: Response) => {
    const actor = await authenticateRequest(req, supabaseAdmin);
    if (!actor) return res.status(401).json({ success: false, error: 'Autenticação obrigatória.' });
    if (!['admin', 'manager'].includes(actor.role)) {
      return res.status(403).json({ success: false, error: 'Acesso restrito a administradores e gestores.' });
    }

    try {
      const quoteId = cleanText(req.params.id, 100);
      const quotes = await readAdminQuotes(supabaseAdmin, actor.adminId);
      const target = quotes.find((q) => q.id === quoteId && q.adminId === actor.adminId);
      if (!target) {
        return res.status(404).json({ success: false, error: 'Orçamento não encontrado.' });
      }
      const next = quotes.filter((q) => q.id !== quoteId);
      await saveAdminQuotes(supabaseAdmin, actor.adminId, next);
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Erro ao excluir orçamento.' });
    }
  });

  // 6. Portal do Cliente — listar orçamentos pertencentes ao cliente logado
  app.get('/api/client/quotes', async (req: Request, res: Response) => {
    const actor = await authenticateRequest(req, supabaseAdmin);
    if (!actor) return res.status(401).json({ success: false, error: 'Autenticação obrigatória.' });

    try {
      const clientRecords = await resolveLoggedClientRecords(
        supabaseAdmin,
        actor.uid,
        actor.email,
        actor.adminId
      );
      if (clientRecords.length === 0) {
        return res.json({ success: true, quotes: [] });
      }

      const adminIds = Array.from(new Set(clientRecords.map((c) => c.admin_id).filter(Boolean)));
      const matchedQuotes: Array<ReturnType<typeof buildPublicQuotePayload> & { id: string }> = [];

      for (const adminId of adminIds) {
        const adminQuotes = await readAdminQuotes(supabaseAdmin, adminId);
        const branding = await getAdminCompanyBranding(supabaseAdmin, adminId);
        const myClientsForAdmin = clientRecords.filter((c) => c.admin_id === adminId);

        for (const q of adminQuotes) {
          if (q.status === 'cancelado') continue;
          const matchesId = Boolean(q.clientId && myClientsForAdmin.some((c) => c.id === q.clientId));
          const matchesPhone = myClientsForAdmin.some((c) => phonesMatch(c.phone, q.clientPhone));
          if (matchesId || matchesPhone) {
            matchedQuotes.push({
              id: q.id,
              ...buildPublicQuotePayload(q, branding),
            });
          }
        }
      }

      matchedQuotes.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      return res.json({ success: true, quotes: matchedQuotes });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Erro ao buscar seus orçamentos.' });
    }
  });

  // 7. Portal do Cliente — aprovar ou recusar orçamento autenticado
  app.post('/api/client/quotes/:id/respond', async (req: Request, res: Response) => {
    const actor = await authenticateRequest(req, supabaseAdmin);
    if (!actor) return res.status(401).json({ success: false, error: 'Autenticação obrigatória.' });

    try {
      const quoteId = cleanText(req.params.id, 100);
      const decision = String(req.body?.decision || '').trim().toLowerCase();
      const reason = cleanText(req.body?.reason, 300);

      if (decision !== 'approve' && decision !== 'reject') {
        return res.status(400).json({ success: false, error: 'Decisão inválida.' });
      }

      const clientRecords = await resolveLoggedClientRecords(
        supabaseAdmin,
        actor.uid,
        actor.email,
        actor.adminId
      );
      const adminIds = Array.from(new Set(clientRecords.map((c) => c.admin_id).filter(Boolean)));

      for (const adminId of adminIds) {
        const quotes = await readAdminQuotes(supabaseAdmin, adminId);
        const idx = quotes.findIndex((q) => q.id === quoteId && q.adminId === adminId);
        if (idx === -1) continue;

        const q = quotes[idx];
        const myClientsForAdmin = clientRecords.filter((c) => c.admin_id === adminId);
        const isMine =
          (q.clientId && myClientsForAdmin.some((c) => c.id === q.clientId)) ||
          myClientsForAdmin.some((c) => phonesMatch(c.phone, q.clientPhone));

        if (!isMine) {
          return res.status(403).json({ success: false, error: 'Orçamento não pertence à sua conta.' });
        }

        if (q.status !== 'pendente') {
          return res.status(400).json({
            success: false,
            error: `Este orçamento já foi ${q.status === 'aprovado' || q.status === 'agendado' ? 'aprovado' : 'encerrado'}.`,
          });
        }

        if (decision === 'approve' && isQuoteExpired(q)) {
          return res.status(400).json({
            success: false,
            error: 'Este orçamento passou da data de validade. Solicite uma atualização à empresa.',
          });
        }

        const now = new Date().toISOString();
        const updated: OneOffQuoteRecord =
          decision === 'approve'
            ? {
                ...q,
                status: 'aprovado',
                approvedAt: now,
                approvedByName: cleanText(actor.name || myClientsForAdmin[0]?.name || q.clientName, 120),
                approvalChannel: 'portal',
                updatedAt: now,
              }
            : {
                ...q,
                status: 'recusado',
                rejectedAt: now,
                rejectionReason: reason || null,
                updatedAt: now,
              };

        quotes[idx] = updated;
        await saveAdminQuotes(supabaseAdmin, adminId, quotes);

        const branding = await getAdminCompanyBranding(supabaseAdmin, adminId);
        return res.json({
          success: true,
          quote: { id: updated.id, ...buildPublicQuotePayload(updated, branding) },
        });
      }

      return res.status(404).json({ success: false, error: 'Orçamento não encontrado.' });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Erro ao registrar resposta.' });
    }
  });

  // 8. Link direto por WhatsApp — visualizar orçamento público por token criptográfico
  app.get('/api/quotes/public/:token', async (req: Request, res: Response) => {
    try {
      const token = String(req.params.token || '').trim().toLowerCase();
      if (!isValidToken(token)) {
        return res.status(404).json({ success: false, error: 'Link de orçamento inválido.' });
      }

      const entry = await readTokenIndex(supabaseAdmin, token);
      if (!entry) {
        return res.status(404).json({ success: false, error: 'Orçamento não encontrado ou removido.' });
      }

      const quotes = await readAdminQuotes(supabaseAdmin, entry.adminId);
      const quote = quotes.find((q) => q.id === entry.quoteId && q.token === token);
      if (!quote || quote.status === 'cancelado') {
        return res.status(404).json({ success: false, error: 'Orçamento não encontrado ou cancelado.' });
      }

      const branding = await getAdminCompanyBranding(supabaseAdmin, entry.adminId);
      return res.json({ success: true, quote: buildPublicQuotePayload(quote, branding) });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Erro ao carregar orçamento.' });
    }
  });

  // 9. Link direto por WhatsApp — aprovar ou recusar orçamento público por token
  app.post('/api/quotes/public/:token/respond', async (req: Request, res: Response) => {
    try {
      const token = String(req.params.token || '').trim().toLowerCase();
      const decision = String(req.body?.decision || '').trim().toLowerCase();
      const approverName = cleanText(req.body?.approverName, 120);
      const reason = cleanText(req.body?.reason, 300);

      if (!isValidToken(token)) {
        return res.status(404).json({ success: false, error: 'Link de orçamento inválido.' });
      }
      if (decision !== 'approve' && decision !== 'reject') {
        return res.status(400).json({ success: false, error: 'Decisão inválida.' });
      }

      const entry = await readTokenIndex(supabaseAdmin, token);
      if (!entry) {
        return res.status(404).json({ success: false, error: 'Orçamento não encontrado.' });
      }

      const quotes = await readAdminQuotes(supabaseAdmin, entry.adminId);
      const idx = quotes.findIndex((q) => q.id === entry.quoteId && q.token === token);
      if (idx === -1) {
        return res.status(404).json({ success: false, error: 'Orçamento não encontrado.' });
      }

      const q = quotes[idx];
      if (q.status !== 'pendente') {
        return res.status(400).json({
          success: false,
          error:
            q.status === 'aprovado' || q.status === 'agendado'
              ? 'Este orçamento já foi aprovado anteriormente.'
              : 'Este orçamento não está mais disponível para resposta.',
        });
      }

      if (decision === 'approve' && isQuoteExpired(q)) {
        return res.status(400).json({
          success: false,
          error: 'A validade deste orçamento expirou. Solicite uma nova proposta à empresa.',
        });
      }

      const now = new Date().toISOString();
      const updated: OneOffQuoteRecord =
        decision === 'approve'
          ? {
              ...q,
              status: 'aprovado',
              approvedAt: now,
              approvedByName: approverName || q.clientName,
              approvalChannel: 'link_whatsapp',
              updatedAt: now,
            }
          : {
              ...q,
              status: 'recusado',
              rejectedAt: now,
              rejectionReason: reason || null,
              updatedAt: now,
            };

      quotes[idx] = updated;
      await saveAdminQuotes(supabaseAdmin, entry.adminId, quotes);

      const branding = await getAdminCompanyBranding(supabaseAdmin, entry.adminId);
      return res.json({ success: true, quote: buildPublicQuotePayload(updated, branding) });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Erro ao registrar decisão.' });
    }
  });
}
