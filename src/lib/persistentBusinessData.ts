import { supabase } from './supabase';

export interface PersistentBusinessData {
  pixKey: string;
  pixReceiverName: string;
  pixKeyType?: string;
  autoAppendPix?: boolean;
  client_security_notes: Record<string, string>;
}

// Sem credenciais fixas compartilhadas — cada administrador preenche seus próprios dados
export const DEFAULT_PIX_KEY = '';
export const DEFAULT_PIX_RECEIVER = '';

function sanitizeBackupSegment(adminId: string): string {
  return String(adminId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
}

function getLocalStorageKey(adminId: string): string {
  return `rs_persistent_biz_data_${sanitizeBackupSegment(adminId)}`;
}

function getBackupPrefix(adminId: string): string {
  return `biz_backup_${sanitizeBackupSegment(adminId)}__meta_`;
}

/**
 * Loads persistent business data (PIX key, receiver name, client security notes)
 * strictly isolated per adminId:
 * 1. Dedicated table public.client_security_notes (scoped by admin_id)
 * 2. Database users.whatsapp_settings (source of truth for this adminId)
 * 3. Database settings backup row scoped exclusively to this adminId
 * 4. Admin-scoped localStorage cache as offline fallback only
 */
export async function getPersistentBusinessData(adminId?: string): Promise<PersistentBusinessData> {
  const emptyResult: PersistentBusinessData = {
    pixKey: '',
    pixReceiverName: '',
    pixKeyType: 'cnpj',
    autoAppendPix: true,
    client_security_notes: {},
  };

  const targetId = String(adminId || '').trim();
  if (!targetId) {
    return emptyResult;
  }

  const result: PersistentBusinessData = { ...emptyResult, client_security_notes: {} };
  let notesFoundInUsers = false;

  // 0. Prioriza tabela dedicada public.client_security_notes (isolada por admin_id)
  try {
    const { data: noteRows, error: noteErr } = await supabase
      .from('client_security_notes')
      .select('client_id, note')
      .eq('admin_id', targetId);

    if (!noteErr && Array.isArray(noteRows) && noteRows.length > 0) {
      const notesMap: Record<string, string> = {};
      for (const r of noteRows) {
        if (r.client_id && r.note) {
          notesMap[String(r.client_id)] = String(r.note);
        }
      }
      result.client_security_notes = notesMap;
      notesFoundInUsers = true;
    }
  } catch {}

  // 1. Ler da tabela users (whatsapp_settings) exclusivamente deste admin
  try {
    const { data: userRow } = await supabase
      .from('users')
      .select('whatsapp_settings')
      .eq('id', targetId)
      .maybeSingle();

    const wa = userRow?.whatsapp_settings;
    if (wa) {
      if (typeof wa.pixKey === 'string') result.pixKey = wa.pixKey;
      if (typeof wa.pixReceiverName === 'string') result.pixReceiverName = wa.pixReceiverName;
      if (typeof wa.pixKeyType === 'string' && wa.pixKeyType) result.pixKeyType = wa.pixKeyType;
      if (wa.autoAppendPix !== undefined) result.autoAppendPix = Boolean(wa.autoAppendPix);
      if (!notesFoundInUsers && wa.client_security_notes !== undefined && wa.client_security_notes !== null) {
        result.client_security_notes = { ...wa.client_security_notes };
        notesFoundInUsers = true;
      }
    }
  } catch (e) {
    console.warn('[PersistentBizData] Erro ao ler users:', e);
  }

  // 2. Ler do backup na tabela settings APENAS do prefixo exclusivo deste admin
  const backupPrefix = getBackupPrefix(targetId);
  if (!notesFoundInUsers || !result.pixKey || !result.pixReceiverName) {
    try {
      const { data: backupRows } = await supabase
        .from('settings')
        .select('id, updated_at')
        .like('id', `${backupPrefix}%`)
        .order('updated_at', { ascending: false })
        .limit(1);

      if (backupRows && backupRows.length > 0 && backupRows[0].id) {
        const b64 = backupRows[0].id.slice(backupPrefix.length);
        const jsonStr = decodeURIComponent(escape(atob(b64)));
        const parsed = JSON.parse(jsonStr);
        if (!result.pixKey && typeof parsed.pixKey === 'string') result.pixKey = parsed.pixKey;
        if (!result.pixReceiverName && typeof parsed.pixReceiverName === 'string') result.pixReceiverName = parsed.pixReceiverName;
        if (!notesFoundInUsers && parsed.client_security_notes !== undefined) {
          result.client_security_notes = { ...parsed.client_security_notes };
        }
      }
    } catch (e) {
      console.warn('[PersistentBizData] Erro ao ler backup de settings:', e);
    }
  }

  // 3. Fallback de localStorage estritamente isolado por adminId
  const storageKey = getLocalStorageKey(targetId);
  if (!notesFoundInUsers || !result.pixKey || !result.pixReceiverName) {
    try {
      const local = localStorage.getItem(storageKey);
      if (local) {
        const parsed = JSON.parse(local);
        if (!result.pixKey && typeof parsed.pixKey === 'string') result.pixKey = parsed.pixKey;
        if (!result.pixReceiverName && typeof parsed.pixReceiverName === 'string') result.pixReceiverName = parsed.pixReceiverName;
        if (!notesFoundInUsers && parsed.client_security_notes !== undefined) {
          result.client_security_notes = { ...parsed.client_security_notes };
        }
      }
    } catch (e) {}
  }

  // Atualiza cache local apenas na chave exclusiva deste admin
  try {
    localStorage.setItem(storageKey, JSON.stringify(result));
  } catch (e) {}

  return result;
}

/**
 * Saves business data strictly scoped to targetAdminId in users.whatsapp_settings,
 * admin-scoped settings backup, and admin-scoped localStorage.
 */
export async function savePersistentBusinessData(
  adminId: string,
  updates: Partial<PersistentBusinessData>
): Promise<PersistentBusinessData> {
  const targetAdminId = String(adminId || '').trim();
  if (!targetAdminId) {
    throw new Error('Administrador não identificado para salvar dados da empresa.');
  }

  const current = await getPersistentBusinessData(targetAdminId);

  const merged: PersistentBusinessData = {
    pixKey: updates.pixKey !== undefined ? updates.pixKey : current.pixKey,
    pixReceiverName: updates.pixReceiverName !== undefined ? updates.pixReceiverName : current.pixReceiverName,
    pixKeyType: updates.pixKeyType !== undefined ? updates.pixKeyType : current.pixKeyType,
    autoAppendPix: updates.autoAppendPix !== undefined ? updates.autoAppendPix : current.autoAppendPix,
    client_security_notes: updates.client_security_notes !== undefined
      ? { ...updates.client_security_notes }
      : { ...current.client_security_notes },
  };

  // 1. Atualiza na tabela users fazendo merge com os whatsapp_settings existentes deste admin
  try {
    const { data: userRow } = await supabase
      .from('users')
      .select('whatsapp_settings')
      .eq('id', targetAdminId)
      .maybeSingle();

    const existingWa = userRow?.whatsapp_settings || {};
    const updatedWa = {
      ...existingWa,
      pixKey: merged.pixKey,
      pixReceiverName: merged.pixReceiverName,
      pixKeyType: merged.pixKeyType,
      autoAppendPix: merged.autoAppendPix,
      client_security_notes: merged.client_security_notes,
    };

    await supabase
      .from('users')
      .update({ whatsapp_settings: updatedWa })
      .eq('id', targetAdminId);
  } catch (e) {
    console.error('[PersistentBizData] Erro ao atualizar users:', e);
  }

  // 1b. Sincroniza avisos fixos na tabela dedicada public.client_security_notes (se já criada)
  if (updates.client_security_notes !== undefined) {
    try {
      const entries = Object.entries(merged.client_security_notes || {}).filter(
        ([, val]) => typeof val === 'string' && val.trim().length > 0
      );
      if (entries.length > 0) {
        const nowIso = new Date().toISOString();
        const rows = entries.map(([clientId, note]) => ({
          client_id: clientId,
          admin_id: targetAdminId,
          note: note.trim(),
          updated_at: nowIso,
        }));
        await supabase.from('client_security_notes').upsert(rows, { onConflict: 'client_id' });
      }
    } catch {}
  }

  // 2. Grava backup isolado na tabela settings apenas no prefixo deste admin
  const backupPrefix = getBackupPrefix(targetAdminId);
  try {
    const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(merged))));
    const backupId = `${backupPrefix}${b64}`;

    const { data: oldBackups } = await supabase
      .from('settings')
      .select('id')
      .like('id', `${backupPrefix}%`);

    if (oldBackups && oldBackups.length > 0) {
      await supabase.from('settings').delete().in('id', oldBackups.map((b) => b.id));
    }

    await supabase.from('settings').insert({
      id: backupId,
      monthlyprice: 1,
      updated_at: new Date().toISOString(),
    });
  } catch (e) {
    console.warn('[PersistentBizData] Erro ao salvar backup em settings:', e);
  }

  // 3. Salva em localStorage na chave isolada deste admin
  try {
    localStorage.setItem(getLocalStorageKey(targetAdminId), JSON.stringify(merged));
  } catch (e) {}

  return merged;
}

/**
 * Permanently deletes a specific client's security note across all tiers for this admin only.
 */
export async function deletePersistentSecurityNote(
  adminId: string,
  clientId: string
): Promise<Record<string, string>> {
  const targetAdminId = String(adminId || '').trim();
  if (!targetAdminId) return {};

  let currentNotes: Record<string, string> = {};
  try {
    const { data: userRow } = await supabase
      .from('users')
      .select('whatsapp_settings')
      .eq('id', targetAdminId)
      .maybeSingle();

    if (userRow?.whatsapp_settings?.client_security_notes) {
      currentNotes = { ...userRow.whatsapp_settings.client_security_notes };
    } else {
      const biz = await getPersistentBusinessData(targetAdminId);
      currentNotes = { ...(biz.client_security_notes || {}) };
    }
  } catch (e) {
    console.warn('[deletePersistentSecurityNote] Erro ao buscar avisos atuais:', e);
  }

  delete currentNotes[clientId];

  try {
    await supabase
      .from('client_security_notes')
      .delete()
      .eq('client_id', clientId)
      .eq('admin_id', targetAdminId);
  } catch {}

  await savePersistentBusinessData(targetAdminId, {
    client_security_notes: currentNotes,
  });

  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('cached_routes_')) {
        try {
          const raw = localStorage.getItem(key);
          if (raw && raw.includes(clientId)) {
            const parsed = JSON.parse(raw);
            if (parsed.securityNotesByClient && parsed.securityNotesByClient[clientId]) {
              delete parsed.securityNotesByClient[clientId];
              localStorage.setItem(key, JSON.stringify(parsed));
            }
          }
        } catch (subErr) {}
      }
    }
  } catch (e) {}

  return currentNotes;
}

