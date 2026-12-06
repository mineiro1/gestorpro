import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  authenticateRequest,
  isMissingDbRelationOrColumnError,
  readPrivateBuffer,
  sanitizeIdSegment,
  savePrivateBuffer,
} from './nfseService';

export interface PartnerStoreRecord {
  id: string;
  adminId: string;
  name: string;
  phone: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PartnerTechnicianRecord {
  id: string;
  adminId: string;
  name: string;
  phone: string;
  specialty?: string;
  createdAt: string;
  updatedAt: string;
}

function generatePartnerId(prefix: 'store' | 'tech'): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

function cleanText(value: unknown, maxLen: number): string {
  return String(value ?? '').trim().slice(0, maxLen);
}

function normalizeStoreItem(raw: any, adminId: string): PartnerStoreRecord | null {
  const name = cleanText(raw?.name, 120);
  const phone = cleanText(raw?.phone, 32);
  if (!name || !phone) return null;
  const now = new Date().toISOString();
  return {
    id: sanitizeIdSegment(String(raw?.id || '')) || generatePartnerId('store'),
    adminId,
    name,
    phone,
    notes: cleanText(raw?.notes, 240) || undefined,
    createdAt: raw?.created_at || raw?.createdAt || now,
    updatedAt: raw?.updated_at || raw?.updatedAt || now,
  };
}

function normalizeTechItem(raw: any, adminId: string): PartnerTechnicianRecord | null {
  const name = cleanText(raw?.name, 120);
  const phone = cleanText(raw?.phone, 32);
  if (!name || !phone) return null;
  const now = new Date().toISOString();
  return {
    id: sanitizeIdSegment(String(raw?.id || '')) || generatePartnerId('tech'),
    adminId,
    name,
    phone,
    specialty: cleanText(raw?.specialty, 200) || undefined,
    createdAt: raw?.created_at || raw?.createdAt || now,
    updatedAt: raw?.updated_at || raw?.updatedAt || now,
  };
}

async function readFallbackList<T>(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  kind: 'stores' | 'technicians'
): Promise<T[]> {
  const safeAdmin = sanitizeIdSegment(adminId);
  const buf = await readPrivateBuffer(supabaseAdmin, `partners/${safeAdmin}_${kind}.json`);
  if (!buf) return [];
  try {
    const parsed = JSON.parse(buf.toString('utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveFallbackList<T>(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  kind: 'stores' | 'technicians',
  items: T[]
): Promise<void> {
  const safeAdmin = sanitizeIdSegment(adminId);
  await savePrivateBuffer(
    supabaseAdmin,
    `partners/${safeAdmin}_${kind}.json`,
    Buffer.from(JSON.stringify(items, null, 2), 'utf-8'),
    'application/json'
  );
}

async function readLegacyWhatsAppPartners(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  key: 'partnerStores' | 'partnerTechnicians'
): Promise<any[]> {
  try {
    const { data } = await supabaseAdmin
      .from('users')
      .select('whatsapp_settings')
      .eq('id', adminId)
      .maybeSingle();
    const list = (data?.whatsapp_settings as any)?.[key];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

async function loadPartnerStores(
  supabaseAdmin: SupabaseClient,
  adminId: string
): Promise<{ stores: PartnerStoreRecord[]; storageMode: 'database' | 'fallback' }> {
  // 1. Tenta ler da tabela dedicada public.partner_stores
  try {
    const { data, error } = await supabaseAdmin
      .from('partner_stores')
      .select('*')
      .eq('admin_id', adminId)
      .order('created_at', { ascending: true });

    if (!error && Array.isArray(data)) {
      if (data.length > 0) {
        const stores = data
          .map((row) => normalizeStoreItem(row, adminId))
          .filter((item): item is PartnerStoreRecord => Boolean(item));
        return { stores, storageMode: 'database' };
      }

      // Tabela existe mas está vazia: migra automaticamente do fallback privado ou do legado
      const fallback = await readFallbackList<PartnerStoreRecord>(supabaseAdmin, adminId, 'stores');
      const legacy =
        fallback.length > 0
          ? fallback
          : (await readLegacyWhatsAppPartners(supabaseAdmin, adminId, 'partnerStores'))
              .map((item) => normalizeStoreItem(item, adminId))
              .filter((item): item is PartnerStoreRecord => Boolean(item));

      if (legacy.length > 0) {
        const rows = legacy.map((s) => ({
          id: s.id,
          admin_id: adminId,
          name: s.name,
          phone: s.phone,
          notes: s.notes || null,
          created_at: s.createdAt,
          updated_at: s.updatedAt,
        }));
        await supabaseAdmin.from('partner_stores').upsert(rows, { onConflict: 'id' });
        return { stores: legacy, storageMode: 'database' };
      }

      return { stores: [], storageMode: 'database' };
    }
  } catch (err: any) {
    if (!isMissingDbRelationOrColumnError(err)) {
      console.warn('[Partners] Erro ao consultar public.partner_stores:', err?.message || err);
    }
  }

  // 2. Fallback resiliente (isolado de users.whatsapp_settings para nunca sobrescrever)
  const fallback = await readFallbackList<PartnerStoreRecord>(supabaseAdmin, adminId, 'stores');
  if (fallback.length > 0) {
    return { stores: fallback, storageMode: 'fallback' };
  }

  const legacyRaw = await readLegacyWhatsAppPartners(supabaseAdmin, adminId, 'partnerStores');
  const migrated = legacyRaw
    .map((item) => normalizeStoreItem(item, adminId))
    .filter((item): item is PartnerStoreRecord => Boolean(item));
  if (migrated.length > 0) {
    await saveFallbackList(supabaseAdmin, adminId, 'stores', migrated);
  }
  return { stores: migrated, storageMode: 'fallback' };
}

async function loadPartnerTechnicians(
  supabaseAdmin: SupabaseClient,
  adminId: string
): Promise<{ technicians: PartnerTechnicianRecord[]; storageMode: 'database' | 'fallback' }> {
  // 1. Tenta ler da tabela dedicada public.partner_technicians
  try {
    const { data, error } = await supabaseAdmin
      .from('partner_technicians')
      .select('*')
      .eq('admin_id', adminId)
      .order('created_at', { ascending: true });

    if (!error && Array.isArray(data)) {
      if (data.length > 0) {
        const technicians = data
          .map((row) => normalizeTechItem(row, adminId))
          .filter((item): item is PartnerTechnicianRecord => Boolean(item));
        return { technicians, storageMode: 'database' };
      }

      // Tabela existe mas está vazia: migra automaticamente do fallback privado ou do legado
      const fallback = await readFallbackList<PartnerTechnicianRecord>(
        supabaseAdmin,
        adminId,
        'technicians'
      );
      const legacy =
        fallback.length > 0
          ? fallback
          : (await readLegacyWhatsAppPartners(supabaseAdmin, adminId, 'partnerTechnicians'))
              .map((item) => normalizeTechItem(item, adminId))
              .filter((item): item is PartnerTechnicianRecord => Boolean(item));

      if (legacy.length > 0) {
        const rows = legacy.map((t) => ({
          id: t.id,
          admin_id: adminId,
          name: t.name,
          phone: t.phone,
          specialty: t.specialty || null,
          created_at: t.createdAt,
          updated_at: t.updatedAt,
        }));
        await supabaseAdmin.from('partner_technicians').upsert(rows, { onConflict: 'id' });
        return { technicians: legacy, storageMode: 'database' };
      }

      return { technicians: [], storageMode: 'database' };
    }
  } catch (err: any) {
    if (!isMissingDbRelationOrColumnError(err)) {
      console.warn('[Partners] Erro ao consultar public.partner_technicians:', err?.message || err);
    }
  }

  // 2. Fallback resiliente (isolado de users.whatsapp_settings para nunca sobrescrever)
  const fallback = await readFallbackList<PartnerTechnicianRecord>(
    supabaseAdmin,
    adminId,
    'technicians'
  );
  if (fallback.length > 0) {
    return { technicians: fallback, storageMode: 'fallback' };
  }

  const legacyRaw = await readLegacyWhatsAppPartners(supabaseAdmin, adminId, 'partnerTechnicians');
  const migrated = legacyRaw
    .map((item) => normalizeTechItem(item, adminId))
    .filter((item): item is PartnerTechnicianRecord => Boolean(item));
  if (migrated.length > 0) {
    await saveFallbackList(supabaseAdmin, adminId, 'technicians', migrated);
  }
  return { technicians: migrated, storageMode: 'fallback' };
}

export function registerPartnerRoutes(app: Express, supabaseAdmin: SupabaseClient): void {
  // === LOJAS PARCEIRAS ===
  app.get('/api/partners/stores', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });

      const { stores, storageMode } = await loadPartnerStores(supabaseAdmin, actor.adminId);
      return res.json({ success: true, stores, storageMode });
    } catch (err: any) {
      console.error('[Partners GET /stores] Erro:', err);
      return res.status(500).json({ error: 'Erro ao carregar lojas parceiras.' });
    }
  });

  app.post('/api/partners/stores', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Apenas administradores ou gerentes podem cadastrar lojas parceiras.' });
      }

      const name = cleanText(req.body?.name, 120);
      const phone = cleanText(req.body?.phone, 32);
      const notes = cleanText(req.body?.notes, 240);

      if (!name || !phone) {
        return res.status(400).json({ error: 'Preencha o nome e o WhatsApp da loja parceira.' });
      }

      const now = new Date().toISOString();
      const newStore: PartnerStoreRecord = {
        id: generatePartnerId('store'),
        adminId: actor.adminId,
        name,
        phone,
        notes: notes || undefined,
        createdAt: now,
        updatedAt: now,
      };

      // 1. Grava na tabela dedicada public.partner_stores (quando já existir)
      let savedInDb = false;
      try {
        const { error } = await supabaseAdmin.from('partner_stores').insert({
          id: newStore.id,
          admin_id: actor.adminId,
          name: newStore.name,
          phone: newStore.phone,
          notes: newStore.notes || null,
          created_at: newStore.createdAt,
          updated_at: newStore.updatedAt,
        });
        if (!error) {
          savedInDb = true;
        } else if (!isMissingDbRelationOrColumnError(error)) {
          throw new Error(error.message);
        }
      } catch (dbErr: any) {
        if (!isMissingDbRelationOrColumnError(dbErr)) {
          throw dbErr;
        }
      }

      // 2. Mantém espelho no fallback privado isolado (garante persistência imediata mesmo antes do SQL)
      const current = await loadPartnerStores(supabaseAdmin, actor.adminId);
      const updatedList = current.stores.some((s) => s.id === newStore.id)
        ? current.stores
        : [...current.stores, newStore];
      await saveFallbackList(supabaseAdmin, actor.adminId, 'stores', updatedList);

      return res.json({
        success: true,
        store: newStore,
        stores: updatedList,
        storageMode: savedInDb ? 'database' : 'fallback',
      });
    } catch (err: any) {
      console.error('[Partners POST /stores] Erro:', err);
      return res.status(500).json({ error: 'Erro ao salvar loja parceira.' });
    }
  });

  app.delete('/api/partners/stores/:id', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Apenas administradores ou gerentes podem remover lojas parceiras.' });
      }

      const id = sanitizeIdSegment(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID inválido.' });

      try {
        const { error } = await supabaseAdmin
          .from('partner_stores')
          .delete()
          .eq('id', id)
          .eq('admin_id', actor.adminId);
        if (error && !isMissingDbRelationOrColumnError(error)) {
          throw new Error(error.message);
        }
      } catch (dbErr: any) {
        if (!isMissingDbRelationOrColumnError(dbErr)) {
          throw dbErr;
        }
      }

      const existing = await readFallbackList<PartnerStoreRecord>(supabaseAdmin, actor.adminId, 'stores');
      const filtered = existing.filter((s) => s.id !== id);
      await saveFallbackList(supabaseAdmin, actor.adminId, 'stores', filtered);

      const { stores } = await loadPartnerStores(supabaseAdmin, actor.adminId);
      return res.json({ success: true, stores });
    } catch (err: any) {
      console.error('[Partners DELETE /stores] Erro:', err);
      return res.status(500).json({ error: 'Erro ao remover loja parceira.' });
    }
  });

  // === TÉCNICOS PARCEIROS ===
  app.get('/api/partners/technicians', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });

      const { technicians, storageMode } = await loadPartnerTechnicians(supabaseAdmin, actor.adminId);
      return res.json({ success: true, technicians, storageMode });
    } catch (err: any) {
      console.error('[Partners GET /technicians] Erro:', err);
      return res.status(500).json({ error: 'Erro ao carregar técnicos parceiros.' });
    }
  });

  app.post('/api/partners/technicians', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Apenas administradores ou gerentes podem cadastrar técnicos parceiros.' });
      }

      const name = cleanText(req.body?.name, 120);
      const phone = cleanText(req.body?.phone, 32);
      const specialty = cleanText(req.body?.specialty, 200);

      if (!name || !phone) {
        return res.status(400).json({ error: 'Preencha o nome e o WhatsApp do técnico parceiro.' });
      }

      const now = new Date().toISOString();
      const newTech: PartnerTechnicianRecord = {
        id: generatePartnerId('tech'),
        adminId: actor.adminId,
        name,
        phone,
        specialty: specialty || undefined,
        createdAt: now,
        updatedAt: now,
      };

      let savedInDb = false;
      try {
        const { error } = await supabaseAdmin.from('partner_technicians').insert({
          id: newTech.id,
          admin_id: actor.adminId,
          name: newTech.name,
          phone: newTech.phone,
          specialty: newTech.specialty || null,
          created_at: newTech.createdAt,
          updated_at: newTech.updatedAt,
        });
        if (!error) {
          savedInDb = true;
        } else if (!isMissingDbRelationOrColumnError(error)) {
          throw new Error(error.message);
        }
      } catch (dbErr: any) {
        if (!isMissingDbRelationOrColumnError(dbErr)) {
          throw dbErr;
        }
      }

      const current = await loadPartnerTechnicians(supabaseAdmin, actor.adminId);
      const updatedList = current.technicians.some((t) => t.id === newTech.id)
        ? current.technicians
        : [...current.technicians, newTech];
      await saveFallbackList(supabaseAdmin, actor.adminId, 'technicians', updatedList);

      return res.json({
        success: true,
        technician: newTech,
        technicians: updatedList,
        storageMode: savedInDb ? 'database' : 'fallback',
      });
    } catch (err: any) {
      console.error('[Partners POST /technicians] Erro:', err);
      return res.status(500).json({ error: 'Erro ao salvar técnico parceiro.' });
    }
  });

  app.delete('/api/partners/technicians/:id', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Apenas administradores ou gerentes podem remover técnicos parceiros.' });
      }

      const id = sanitizeIdSegment(req.params.id);
      if (!id) return res.status(400).json({ error: 'ID inválido.' });

      try {
        const { error } = await supabaseAdmin
          .from('partner_technicians')
          .delete()
          .eq('id', id)
          .eq('admin_id', actor.adminId);
        if (error && !isMissingDbRelationOrColumnError(error)) {
          throw new Error(error.message);
        }
      } catch (dbErr: any) {
        if (!isMissingDbRelationOrColumnError(dbErr)) {
          throw dbErr;
        }
      }

      const existing = await readFallbackList<PartnerTechnicianRecord>(
        supabaseAdmin,
        actor.adminId,
        'technicians'
      );
      const filtered = existing.filter((t) => t.id !== id);
      await saveFallbackList(supabaseAdmin, actor.adminId, 'technicians', filtered);

      const { technicians } = await loadPartnerTechnicians(supabaseAdmin, actor.adminId);
      return res.json({ success: true, technicians });
    } catch (err: any) {
      console.error('[Partners DELETE /technicians] Erro:', err);
      return res.status(500).json({ error: 'Erro ao remover técnico parceiro.' });
    }
  });
}
