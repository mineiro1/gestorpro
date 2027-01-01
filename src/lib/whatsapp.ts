import { supabase } from './supabase';
import { getApiUrl } from './apiConfig';
import { getAuthHeaders } from './authFetch';
export { getBrazilianPhoneVariations, type PhoneVariations } from './phoneUtils';

// Client-side idempotency cache to prevent duplicate dispatches within 30 seconds
const clientRecentSends = new Map<string, { timestamp: number; result: any }>();

/**
 * Converte qualquer formato de telefone brasileiro para o formato exato exigido pelo AstraCalls (DDI 55 + DDD + 8 dígitos).
 * Ex: "(67) 99190-7236" ou "67991907236" -> "556791907236"
 */
export const formatAstraCallsNumber = (phone: string): string => {
  if (!phone) return '';
  let clean = phone.replace(/\D/g, '');
  if (!clean) return '';

  // Se não começar com 55:
  if (!clean.startsWith('55')) {
    if (clean.length === 10 || clean.length === 11) {
      clean = '55' + clean;
    } else if (clean.length === 8 || clean.length === 9) {
      clean = '5567' + clean; // DDD padrão 67 para Campo Grande / MS
    }
  }

  // Agora garantidamente começa com 55:
  if (clean.startsWith('55')) {
    const ddd = clean.substring(2, 4);
    const rest = clean.substring(4);
    // Se tiver 13 dígitos e o 5º dígito for 9 (ex: 55 67 9 91907236), remove o 9º dígito extra -> 556791907236 (12 dígitos)
    if (clean.length === 13 && rest.startsWith('9')) {
      return `55${ddd}${rest.substring(1)}`;
    }
    // Se tiver 12 dígitos (55 + DDD + 8 dígitos), já está no padrão exato
    if (clean.length === 12) {
      return clean;
    }
  }

  return clean;
};

export const getWhatsAppNumbersToTry = (phone: string, isAstraCalls: boolean = false): string[] => {
  if (!phone) return [];
  const cleanPhone = phone.replace(/\D/g, '');
  if (!cleanPhone) return [];

  let baseNumber = cleanPhone;
  if (!baseNumber.startsWith('55') && (baseNumber.length === 10 || baseNumber.length === 11)) {
    baseNumber = '55' + baseNumber;
  } else if (!baseNumber.startsWith('55') && (baseNumber.length === 8 || baseNumber.length === 9)) {
    baseNumber = '5567' + baseNumber;
  }

  let twelveDigit = '';
  let thirteenDigit = '';

  if (baseNumber.startsWith('55') && baseNumber.length >= 12) {
    const ddd = baseNumber.substring(2, 4);
    const rest = baseNumber.substring(4);
    if (baseNumber.length === 13 && rest.startsWith('9')) {
      thirteenDigit = baseNumber;
      twelveDigit = `55${ddd}${rest.substring(1)}`;
    } else if (baseNumber.length === 12) {
      twelveDigit = baseNumber;
      thirteenDigit = `55${ddd}9${rest}`;
    }
  }

  const variants: string[] = [];
  if (isAstraCalls) {
    // Para AstraCalls: O formato de 12 dígitos (sem o 9) DEVE vir estritamente primeiro!
    if (twelveDigit) variants.push(twelveDigit);
    if (thirteenDigit) variants.push(thirteenDigit);
    if (!twelveDigit && !thirteenDigit) variants.push(baseNumber);
  } else {
    // Para outros provedores (Meta/Evolution):
    variants.push(baseNumber);
    if (twelveDigit && twelveDigit !== baseNumber) variants.push(twelveDigit);
    if (thirteenDigit && thirteenDigit !== baseNumber) variants.push(thirteenDigit);
  }

  return [...new Set(variants)];
};

export const formatWhatsAppNumber = (phone: string): string => {
  if (!phone) return '';
  const cleanPhone = phone.replace(/\D/g, '');
  if (!cleanPhone) return '';
  if (!cleanPhone.startsWith('55') && (cleanPhone.length === 10 || cleanPhone.length === 11)) {
    return `55${cleanPhone}`;
  }
  return cleanPhone.startsWith('55') ? cleanPhone : `55${cleanPhone}`;
};

export type WhatsAppProvider = 'astracalls' | 'evolution' | 'meta' | 'manual';

/**
 * Recupera e resolve com precisão as configurações de WhatsApp do Administrador da empresa.
 * Se o usuário atual for um colaborador (employee), busca o admin responsável para
 * herdar as credenciais de API (AstraCalls, Meta ou Evolution) e evitar a abertura indevida do WhatsApp pessoal.
 */
export async function resolveAdminWhatsAppSettings(
  targetAdminId?: string | null,
  fallbackUserProfile?: any
): Promise<any> {
  let settings = (fallbackUserProfile?.whatsappSettings as any) || {};

  try {
    // 1. Determina o adminId prioritário
    const adminIdToQuery = targetAdminId || 
      (fallbackUserProfile?.role === 'admin' ? fallbackUserProfile?.uid : (fallbackUserProfile?.adminId || null));

    if (adminIdToQuery) {
      const { data: adminRow } = await supabase
        .from('users')
        .select('whatsapp_settings')
        .eq('id', adminIdToQuery)
        .maybeSingle();

      if (adminRow?.whatsapp_settings && Object.keys(adminRow.whatsapp_settings).length > 0) {
        return adminRow.whatsapp_settings;
      }
    }

    // 2. Se o usuário logado for colaborador e não tiver adminId no perfil, busca o admin_id na tabela users
    if (fallbackUserProfile?.uid && fallbackUserProfile?.role !== 'admin') {
      const { data: userRow } = await supabase
        .from('users')
        .select('admin_id')
        .eq('id', fallbackUserProfile.uid)
        .maybeSingle();

      if (userRow?.admin_id) {
        const { data: adminRow } = await supabase
          .from('users')
          .select('whatsapp_settings')
          .eq('id', userRow.admin_id)
          .maybeSingle();

        if (adminRow?.whatsapp_settings && Object.keys(adminRow.whatsapp_settings).length > 0) {
          return adminRow.whatsapp_settings;
        }
      }
    }

    // 3. Fallback: se settings já tiver chaves completas no fallbackUserProfile, retorna ele
    if (settings && Object.keys(settings).length > 0) {
      return settings;
    }

    // 4. Fallback final: busca qualquer admin ativo no sistema com credenciais configuradas
    const { data: activeAdmins } = await supabase
      .from('users')
      .select('whatsapp_settings')
      .eq('role', 'admin')
      .not('whatsapp_settings', 'is', null)
      .limit(3);

    const configured = activeAdmins?.find((u: any) => 
      u.whatsapp_settings?.astracallsUrl || 
      u.whatsapp_settings?.useAstracalls || 
      u.whatsapp_settings?.metaToken || 
      u.whatsapp_settings?.evolutionApiKey
    );

    if (configured?.whatsapp_settings) {
      return configured.whatsapp_settings;
    }
  } catch (err) {
    console.warn('[resolveAdminWhatsAppSettings] Erro ao resolver configurações do WhatsApp:', err);
  }

  return settings || {};
}

export const getEffectiveWhatsAppProvider = (settings?: any): WhatsAppProvider => {
  if (!settings) return 'manual';

  // 1. Prioridade absoluta: 'provider' explicitamente selecionado pelo usuário nas Configurações
  const p = settings.provider;
  if (p === 'manual' || p === 'web') return 'manual';
  if (p === 'evolution') {
    if (settings.evolutionApiKey && settings.evolutionInstanceName) return 'evolution';
    return 'manual';
  }
  if (p === 'meta') {
    if (settings.metaToken) return 'meta';
    return 'manual';
  }
  if (p === 'astracalls') {
    return 'astracalls';
  }

  // 2. Se 'provider' não estiver setado, checar flags legadas em ordem estrita
  if (settings.useEvolutionApi === true && settings.evolutionApiKey && settings.evolutionInstanceName) {
    return 'evolution';
  }
  if (settings.useMetaApi === true && settings.metaToken) {
    return 'meta';
  }
  if (settings.useAstraCalls === true || settings.useAstracalls === true || settings.astracallsUrl) {
    return 'astracalls';
  }

  // 3. Padrão final
  return 'manual';
};

export const openWhatsApp = (phone: string, text: string = "") => {
  if (!phone) return;
  const targetNumber = formatWhatsAppNumber(phone);
  const encodedMessage = encodeURIComponent(text || '');
  
  const apiWaUrl = `https://api.whatsapp.com/send?phone=${targetNumber}&text=${encodedMessage}`;
  const waMeUrl = `https://wa.me/${targetNumber}?text=${encodedMessage}`;
  const mobileDeepLink = `whatsapp://send?phone=${targetNumber}&text=${encodedMessage}`;

  const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

  if (isMobile) {
    // 1. Tenta acionar o intent do WhatsApp através de um clique de link dinâmico
    try {
      const link = document.createElement('a');
      link.href = apiWaUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      document.body.appendChild(link);
      link.click();
      setTimeout(() => {
        try {
          if (document.body.contains(link)) document.body.removeChild(link);
        } catch (e) {}
      }, 500);
    } catch (e) {
      window.location.href = apiWaUrl;
    }

    // 2. Fallback de redirecionamento direto
    setTimeout(() => {
      try {
        window.location.assign(mobileDeepLink);
      } catch (e) {
        try {
          window.location.assign(waMeUrl);
        } catch (err) {}
      }
    }, 400);
  } else {
    // Desktop: abre em nova aba
    const link = document.createElement('a');
    link.href = waMeUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    document.body.appendChild(link);
    link.click();
    setTimeout(() => {
      try {
        if (document.body.contains(link)) document.body.removeChild(link);
      } catch (e) {}
    }, 500);
  }
};

export async function uploadMediaToPublicStorage(
  mediaBase64: string,
  mimeType: string
): Promise<string> {
  if (!mediaBase64) return '';
  if (mediaBase64.startsWith('http://') || mediaBase64.startsWith('https://')) {
    return mediaBase64;
  }

  // 1. Tentar upload via backend autenticado (com service role key, sem restrição de RLS)
  try {
    const uploadUrl = getApiUrl('/api/chat/upload');
    const uploadHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
    const res = await fetch(uploadUrl, {
      method: 'POST',
      headers: uploadHeaders,
      body: JSON.stringify({ mediaBase64, mimeType })
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.publicUrl) return data.publicUrl;
    }
  } catch (apiErr) {
    console.warn('[uploadMediaToPublicStorage] Erro no upload via backend:', apiErr);
  }

  // 2. Fallback: Supabase Storage direto
  try {
    const rawBase64 = mediaBase64.includes('base64,') ? mediaBase64.split('base64,')[1] : mediaBase64;
    const byteCharacters = atob(rawBase64);
    const byteNumbers = new Array(byteCharacters.length);
    for (let i = 0; i < byteCharacters.length; i++) {
      byteNumbers[i] = byteCharacters.charCodeAt(i);
    }
    const byteArray = new Uint8Array(byteNumbers);
    const blob = new Blob([byteArray], { type: mimeType });

    let ext = 'bin';
    if (mimeType.includes('png')) ext = 'png';
    else if (mimeType.includes('jpeg') || mimeType.includes('jpg')) ext = 'jpg';
    else if (mimeType.includes('webp')) ext = 'webp';
    else if (mimeType.includes('mp4')) ext = 'mp4';
    else if (mimeType.includes('webm')) ext = 'webm';
    else if (mimeType.includes('ogg')) ext = 'ogg';
    else if (mimeType.includes('mp3') || mimeType.includes('mpeg')) ext = 'mp3';
    else if (mimeType.includes('pdf')) ext = 'pdf';

    const fileName = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;
    const { error } = await supabase.storage
      .from('chat-media')
      .upload(fileName, blob, {
        contentType: mimeType,
        upsert: true
      });

    if (!error) {
      const { data } = supabase.storage.from('chat-media').getPublicUrl(fileName);
      if (data?.publicUrl) return data.publicUrl;
    }
  } catch (e) {
    console.warn('[uploadMediaToPublicStorage] Erro no upload direto:', e);
  }
  return mediaBase64;
}

export async function checkWhatsAppMessageStatus(
  externalId: string,
  waSettings: any
): Promise<'sent' | 'delivered' | 'read' | null> {
  if (!externalId) return null;

  try {
    // 1. WAME / Meta API
    if (waSettings?.useMetaApi && waSettings?.metaToken) {
      let baseUrl = (waSettings.metaServerUrl || 'https://graph.facebook.com/v19.0').trim().replace(/\/$/, '');
      if (!baseUrl.startsWith('http')) baseUrl = 'https://' + baseUrl;
      const isWame = baseUrl && !baseUrl.includes('graph.facebook.com');

      if (isWame) {
        const url = `${baseUrl}/${waSettings.metaToken}/message/${externalId}`;
        const res = await fetch(url);
        if (res.ok) {
          const data = await res.json();
          const label = String(data?.data?.statusLabel || data?.statusLabel || '').toLowerCase().trim();
          const numStatus = data?.data?.status ?? data?.status;
          if (label === 'read' || label === 'played' || label === 'viewed' || numStatus === 4 || numStatus === 5) {
            return 'read';
          }
          if (label === 'delivered' || numStatus === 3) {
            return 'delivered';
          }
          if (label === 'sent' || numStatus === 2) {
            return 'sent';
          }
        }
      }
    } else if (waSettings?.useEvolutionApi && waSettings?.evolutionApiUrl && waSettings?.evolutionApiKey && waSettings?.evolutionInstanceName) {
      // 2. Evolution API
      let baseUrl = waSettings.evolutionApiUrl.trim().replace(/\/$/, '');
      if (!baseUrl.startsWith('http')) baseUrl = 'https://' + baseUrl;
      const url = `${baseUrl}/chat/findMessages/${waSettings.evolutionInstanceName}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': waSettings.evolutionApiKey
        },
        body: JSON.stringify({
          where: { key: { id: externalId } }
        })
      });
      if (res.ok) {
        const evoData = await res.json();
        const rec = evoData?.messages?.records?.[0] || evoData?.records?.[0] || (Array.isArray(evoData) ? evoData[0] : evoData);
        const raw = String(rec?.status ?? rec?.statusLabel ?? rec?.ack ?? '').toUpperCase().trim();
        if (raw === '4' || raw === '5' || raw === 'READ' || raw === 'PLAYED' || raw === 'READ_RECEIPT' || raw === 'VIEWED') {
          return 'read';
        }
        if (raw === '3' || raw === 'DELIVERY_ACK' || raw === 'DELIVERED' || raw === 'RECEIVED') {
          return 'delivered';
        }
        if (raw === '2' || raw === 'SERVER_ACK' || raw === 'SENT') {
          return 'sent';
        }
      }
    } else if (waSettings?.useAstracalls !== false && waSettings?.astracallsUrl && waSettings?.astracallsSessionId) {
      // 3. AstraCalls (somente com credenciais configuradas pela própria conta)
      const astracallsUrl = String(waSettings.astracallsUrl).trim().replace(/\/$/, '');
      const astracallsApiKey = waSettings?.astracallsApiKey || '';
      const sessionId = String(waSettings.astracallsSessionId).trim();
      const url = `${astracallsUrl}/api/sessions/${sessionId}/messages/${externalId}`;
      const res = await fetch(url, {
        headers: { 'X-Api-Key': astracallsApiKey }
      }).catch(() => null);
      if (res && res.ok) {
        const aData = await res.json().catch(() => null);
        const raw = String(aData?.status || aData?.ack || '').toUpperCase().trim();
        if (raw === '4' || raw === '5' || raw === 'READ' || raw === 'PLAYED' || raw === 'READ_RECEIPT' || raw === 'VIEWED') {
          return 'read';
        }
        if (raw === '3' || raw === 'DELIVERY_ACK' || raw === 'DELIVERED' || raw === 'RECEIVED') {
          return 'delivered';
        }
        if (raw === '2' || raw === 'SERVER_ACK' || raw === 'SENT') {
          return 'sent';
        }
      }
    }
  } catch (e) {
    console.warn('[checkWhatsAppMessageStatus] Erro ao checar status:', e);
  }
  return null;
}

export const sendAstraCallsMessage = async (
  phone: string,
  text: string,
  waSettings?: any,
  message_client_id?: string,
  mediaBase64?: string,
  mimeType?: string
) => {
  const targetNumber = formatAstraCallsNumber(phone);
  if (!targetNumber) {
    throw new Error("Número de telefone inválido.");
  }

  // Idempotency check
  const idempotencyKey = message_client_id || `astra_${targetNumber}_${(text || '').trim()}_${mediaBase64 ? 'media' : 'txt'}`;
  const now = Date.now();
  if (clientRecentSends.has(idempotencyKey)) {
    const cached = clientRecentSends.get(idempotencyKey)!;
    if (now - cached.timestamp < 30000) {
      console.warn(`[Idempotência WhatsApp] Ignorando envio repetido para ${targetNumber} nos últimos 30s.`);
      return cached.result;
    }
  }

  const astracallsUrl = String(waSettings?.astracallsUrl || '').trim().replace(/\/$/, '');
  const astracallsApiKey = String(waSettings?.astracallsApiKey || '').trim();
  let sessionId = String(waSettings?.astracallsSessionId || '').trim();

  if (!astracallsUrl) {
    throw new Error('URL do servidor AstraCalls não configurada para esta conta. Preencha em Configurações.');
  }

  // Se o admin informou a própria URL do servidor mas ainda não tem sessionId salvo, consulta o próprio servidor configurado
  if (!sessionId) {
    try {
      const sRes = await fetch(`${astracallsUrl}/api/sessions`, {
        headers: { 'X-Api-Key': astracallsApiKey }
      });
      if (sRes.ok) {
        const sData = await sRes.json();
        const active = sData?.sessions?.find((s: any) => s.state === 'open' || s.paired) || sData?.sessions?.[0];
        if (active?.id) sessionId = active.id;
      }
    } catch (e) {}
  }

  if (!sessionId) {
    throw new Error('Session ID do AstraCalls não configurado para esta conta. Preencha ou pareie em Configurações.');
  }

  // 1. Tentar primeiro via backend proxy (/api/chat/send)
  try {
    const backendUrl = getApiUrl('/api/chat/send');
    const sendHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
    const bRes = await fetch(backendUrl, {
      method: 'POST',
      headers: sendHeaders,
      body: JSON.stringify({
        recipient: targetNumber,
        clientPhone: targetNumber,
        text: text || '',
        mediaBase64,
        mimeType,
        message_client_id
      })
    });
    const contentType = bRes.headers.get('content-type') || '';
    if (bRes.ok && contentType.includes('application/json')) {
      const bData = await bRes.json();
      if (bData && bData.success) {
        clientRecentSends.set(idempotencyKey, { timestamp: Date.now(), result: bData });
        return bData;
      }
    }
  } catch (backendErr) {
    console.warn('[sendAstraCallsMessage] Backend proxy indisponível, tentando envio direto ao AstraCalls:', backendErr);
  }

  // 2. Envio Direto ao AstraCalls (https://calls.rspiscinas.app.br)
  // O formato de 12 dígitos sem o 9 (ex: 556791907236) vem sempre em primeiro lugar para o AstraCalls
  const numbersToTry = getWhatsAppNumbersToTry(phone, true);
  let lastError: any = null;

  for (const currentTarget of numbersToTry) {
    let endpoint = `${astracallsUrl}/api/sessions/${sessionId}/messages/text`;
    let bodyObj: any = {
      to: currentTarget,
      phone: currentTarget,
      recipient: currentTarget,
      text: text || '',
      message: text || ''
    };

    if (mediaBase64 && mimeType) {
      const cleanCaption = (text && text !== '📸 Foto' && text !== '🎥 Vídeo') ? text : '';
      const cleanBase64 = mediaBase64.includes('base64,') ? mediaBase64.split('base64,')[1] : mediaBase64;
      if (mimeType.startsWith('image/')) {
        endpoint = `${astracallsUrl}/api/sessions/${sessionId}/messages/image`;
        bodyObj = {
          to: currentTarget,
          base64: cleanBase64,
          caption: cleanCaption
        };
      } else if (mimeType.startsWith('video/')) {
        endpoint = `${astracallsUrl}/api/sessions/${sessionId}/messages/video`;
        bodyObj = {
          to: currentTarget,
          base64: cleanBase64,
          caption: cleanCaption
        };
      } else if (mimeType.startsWith('audio/')) {
        endpoint = `${astracallsUrl}/api/sessions/${sessionId}/messages/audio`;
        bodyObj = {
          to: currentTarget,
          base64: cleanBase64
        };
      } else {
        endpoint = `${astracallsUrl}/api/sessions/${sessionId}/messages/document`;
        bodyObj = {
          to: currentTarget,
          base64: cleanBase64,
          filename: 'documento',
          caption: text || ''
        };
      }
    }

    try {
      let response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': astracallsApiKey
        },
        body: JSON.stringify(bodyObj)
      });

      let respText = await response.text().catch(() => '');
      let parsed: any = null;
      try {
        parsed = JSON.parse(respText);
      } catch (e) {
        parsed = { text: respText };
      }

      // Se a sessão retornou 404 (sessão fechada ou ID mudou), descobre a sessão aberta em tempo real e tenta de novo
      if (response.status === 404 || (parsed?.error && String(parsed.error).includes('no such session'))) {
        try {
          const sRes = await fetch(`${astracallsUrl}/api/sessions`, {
            headers: { 'X-Api-Key': astracallsApiKey }
          });
          if (sRes.ok) {
            const sData = await sRes.json();
            const active = sData?.sessions?.find((s: any) => s.state === 'open' || s.paired) || sData?.sessions?.[0];
            if (active?.id && active.id !== sessionId) {
              sessionId = active.id;
              endpoint = endpoint.replace(/\/api\/sessions\/[^/]+/, `/api/sessions/${sessionId}`);
              response = await fetch(endpoint, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'X-Api-Key': astracallsApiKey
                },
                body: JSON.stringify(bodyObj)
              });
              respText = await response.text().catch(() => '');
              try { parsed = JSON.parse(respText); } catch (e) { parsed = { text: respText }; }
            }
          }
        } catch (recoverErr) {}
      }

      if (response.ok) {
        const result = parsed || { success: true };
        clientRecentSends.set(idempotencyKey, { timestamp: Date.now(), result });
        return result;
      } else {
        lastError = new Error(`Erro no servidor AstraCalls (${response.status}): ${parsed?.error || respText || 'Falha no envio'}`);
      }
    } catch (e: any) {
      lastError = e;
    }
  }

  if (lastError) {
    if (lastError.message === 'Failed to fetch') {
      throw new Error(`Falha de conexão com AstraCalls (${astracallsUrl}). Verifique se o servidor está online.`);
    }
    throw lastError;
  }
};

export const sendEvolutionMessage = async (
  phone: string,
  text: string,
  waSettings: any,
  message_client_id?: string,
  mediaBase64?: string,
  mimeType?: string
) => {
  if (!waSettings.evolutionApiUrl || !waSettings.evolutionApiKey || !waSettings.evolutionInstanceName) {
    throw new Error("Credenciais da Evolution API incompletas nas configurações.");
  }
  
  const targetNumber = formatWhatsAppNumber(phone);
  if (!targetNumber) {
    throw new Error("Número de telefone inválido.");
  }

  // Idempotency check: key based on message_client_id or target + text
  const idempotencyKey = message_client_id || `evo_${targetNumber}_${(text || '').trim()}_${mediaBase64 ? 'media' : 'txt'}`;
  const now = Date.now();
  if (clientRecentSends.has(idempotencyKey)) {
    const cached = clientRecentSends.get(idempotencyKey)!;
    if (now - cached.timestamp < 30000) {
      console.warn(`[Idempotência WhatsApp] Ignorando envio repetido para ${targetNumber} nos últimos 30s.`);
      return cached.result;
    }
  }

  // 1. Tentar primeiro via backend proxy (/api/chat/send) para upload automático e envio server-to-server sem restrições de CORS
  try {
    const backendUrl = getApiUrl('/api/chat/send');
    const evoSendHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
    const bRes = await fetch(backendUrl, {
      method: 'POST',
      headers: evoSendHeaders,
      body: JSON.stringify({
        recipient: targetNumber,
        clientPhone: targetNumber,
        text: text || '',
        mediaBase64,
        mimeType: mimeType || 'image/png',
        waSettings,
        message_client_id
      })
    });
    const contentType = bRes.headers.get('content-type') || '';
    if (bRes.ok && contentType.includes('application/json')) {
      const bData = await bRes.json();
      if (bData && bData.success) {
        clientRecentSends.set(idempotencyKey, { timestamp: Date.now(), result: bData });
        return bData;
      }
    }
  } catch (backendErr) {
    console.warn('[sendEvolutionMessage] Backend proxy indisponível, tentando envio direto à Evolution API:', backendErr);
  }

  let baseUrl = waSettings.evolutionApiUrl.trim().replace(/\/$/, '');
  if (baseUrl && !baseUrl.startsWith('http')) {
    baseUrl = 'https://' + baseUrl;
  }
  
  const numbersToTry = getWhatsAppNumbersToTry(phone, false);
  if (!numbersToTry.includes(targetNumber)) {
    numbersToTry.unshift(targetNumber);
  }

  let lastError: any = null;

  for (const currentNumber of numbersToTry) {
    let url = `${baseUrl}/message/sendText/${waSettings.evolutionInstanceName}`;
    let bodyObj: any = {
      number: currentNumber,
      text: text,
      options: { delay: 500, presence: "composing", linkPreview: false }
    };

    if (mediaBase64 && mimeType) {
      const isUrl = mediaBase64.startsWith('http://') || mediaBase64.startsWith('https://');
      // Evolution API valida com @IsUrlOrBase64: strings base64 NÃO podem conter o prefixo 'data:...;base64,'
      const rawBase64 = isUrl 
        ? mediaBase64 
        : (mediaBase64.includes('base64,') ? mediaBase64.split('base64,')[1] : mediaBase64).trim();
      const mediaParam = isUrl ? mediaBase64 : rawBase64;

      if (mimeType.startsWith('audio/')) {
        url = `${baseUrl}/message/sendWhatsAppAudio/${waSettings.evolutionInstanceName}`;
        bodyObj = {
          number: currentNumber,
          audio: mediaParam,
          options: { delay: 500, presence: "recording", encoding: true }
        };
      } else {
        url = `${baseUrl}/message/sendMedia/${waSettings.evolutionInstanceName}`;
        const mediatype = mimeType.startsWith('video/') ? 'video' : (mimeType.startsWith('image/') ? 'image' : 'document');
        const defaultExt = mimeType.includes('png') ? 'recibo.png' : (mimeType.includes('pdf') ? 'recibo.pdf' : 'imagem.jpg');
        bodyObj = {
          number: currentNumber,
          media: mediaParam,
          mediatype: mediatype,
          mimetype: mimeType,
          caption: text || '',
          fileName: defaultExt
        };
      }
    }
    
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': waSettings.evolutionApiKey
        },
        body: JSON.stringify(bodyObj)
      });

      if (response.ok) {
        const result = await response.json().catch(() => ({ success: true }));
        clientRecentSends.set(idempotencyKey, { timestamp: Date.now(), result });
        return result;
      } else {
        let errDesc = 'Desconhecido';
        try {
          const errData = await response.json();
          errDesc = JSON.stringify(errData);
        } catch(e) {}
        lastError = new Error(`Erro na Evolution API (${response.status}): ${errDesc}`);
      }
    } catch (e: any) {
      if (e.message === 'Failed to fetch') {
        lastError = new Error(`Falha de conexão com a Evolution API (${baseUrl}).`);
      } else {
        lastError = e;
      }
    }
  }

  if (lastError) throw lastError;
};

export const sendMetaMessage = async (
  phone: string,
  text: string,
  waSettings: any,
  message_client_id?: string,
  mediaBase64?: string,
  mimeType?: string
) => {
  if (!waSettings.metaToken) {
    throw new Error("O Token/Key da API Oficial (Meta) é obrigatório.");
  }
  
  const targetNumber = formatWhatsAppNumber(phone);
  if (!targetNumber) {
    throw new Error("Número de telefone inválido.");
  }

  // Idempotency check
  const idempotencyKey = message_client_id || `meta_${targetNumber}_${(text || '').trim()}_${mediaBase64 ? 'media' : 'txt'}`;
  const now = Date.now();
  if (clientRecentSends.has(idempotencyKey)) {
    const cached = clientRecentSends.get(idempotencyKey)!;
    if (now - cached.timestamp < 30000) {
      console.warn(`[Idempotência WhatsApp] Ignorando envio repetido para ${targetNumber} nos últimos 30s.`);
      return cached.result;
    }
  }
  
  let baseUrl = (waSettings.metaServerUrl || 'https://graph.facebook.com/v19.0').trim().replace(/\/$/, '');
  if (baseUrl && !baseUrl.startsWith('http')) {
    baseUrl = 'https://' + baseUrl;
  }
  const isWame = baseUrl && !baseUrl.includes('graph.facebook.com');

  if (isWame) {
    let url = `${baseUrl}/${waSettings.metaToken}/message/text`;
    const headers = { 'Content-Type': 'application/json' };
    let bodyObj: any = {
      to: targetNumber,
      text: text,
      linkPreview: false,
      preview_url: false,
      previewUrl: false,
      options: { linkPreview: false }
    };

    if (mediaBase64 && mimeType) {
      const isPublicUrl = mediaBase64.startsWith('http://') || mediaBase64.startsWith('https://');
      const mediaUrlToSend = isPublicUrl ? mediaBase64 : await uploadMediaToPublicStorage(mediaBase64, mimeType);
      
      if (mimeType.startsWith('audio/')) {
        url = `${baseUrl}/${waSettings.metaToken}/message/audio`;
        bodyObj = {
          to: targetNumber,
          url: mediaUrlToSend,
          ptt: true
        };
      } else if (mimeType.startsWith('image/')) {
        url = `${baseUrl}/${waSettings.metaToken}/message/image`;
        bodyObj = {
          to: targetNumber,
          url: mediaUrlToSend,
          caption: text || ''
        };
      } else if (mimeType.startsWith('video/')) {
        url = `${baseUrl}/${waSettings.metaToken}/message/video`;
        bodyObj = {
          to: targetNumber,
          url: mediaUrlToSend,
          caption: text || ''
        };
      } else {
        url = `${baseUrl}/${waSettings.metaToken}/message/document`;
        bodyObj = {
          to: targetNumber,
          url: mediaUrlToSend,
          caption: text || '',
          fileName: 'anexo'
        };
      }
    }
    
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj)
      });

      if (response.ok) {
        const result = await response.json().catch(() => ({ success: true }));
        clientRecentSends.set(idempotencyKey, { timestamp: Date.now(), result });
        return result;
      }

      let errDesc = 'Desconhecido';
      try {
        const errData = await response.json();
        errDesc = errData.message || errData.error?.message || JSON.stringify(errData);
      } catch(e) {}
      throw new Error(`Erro na API WAME (${response.status}): ${errDesc}`);
    } catch (e: any) {
      if (e.message === 'Failed to fetch') {
        throw new Error('Falha de conexão com a API WAME. (Failed to fetch)');
      }
      throw e;
    }
  } else {
    const phoneId = waSettings.metaPhoneNumberId ? `/${waSettings.metaPhoneNumberId}` : '';
    const url = `${baseUrl}${phoneId}/messages`;
    const headers = {
      'Authorization': `Bearer ${waSettings.metaToken}`,
      'Content-Type': 'application/json'
    };
    let bodyObj: any = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: targetNumber,
      type: "text",
      text: { preview_url: false, body: text }
    };

    if (mediaBase64 && mimeType) {
      const isVideo = mimeType.startsWith('video/');
      const mediaType = isVideo ? 'video' : 'image';
      if (mediaBase64.startsWith('http')) {
        bodyObj = {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: targetNumber,
          type: mediaType,
          [mediaType]: {
            caption: text || '',
            link: mediaBase64
          }
        };
      }
    }
    
    try {
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(bodyObj) });

      if (response.ok) {
        const result = await response.json().catch(() => ({ success: true }));
        clientRecentSends.set(idempotencyKey, { timestamp: Date.now(), result });
        return result;
      }

      let errDesc = 'Desconhecido';
      try {
        const errData = await response.json();
        errDesc = errData.message || errData.error?.message || JSON.stringify(errData);
      } catch(e) {}
      
      if (response.status === 409 || errDesc.includes('24h') || errDesc.includes('Janela')) {
        throw new Error("Janela de 24h fechada. A Meta (WhatsApp) bloqueou esta mensagem. Para iniciar a conversa, o cliente deve te enviar uma mensagem primeiro ou você deve usar Templates aprovados.");
      }
      throw new Error(`Erro na API Meta (${response.status}): ${errDesc}`);
    } catch (e: any) {
      if (e.message === 'Failed to fetch') {
        throw new Error('Falha de conexão com a API da Meta. (Failed to fetch)');
      }
      throw e;
    }
  }
};

export const normalizePhoneNumber = (phone: string) => {
  if (!phone) return phone;
  const digits = phone.replace(/\D/g, '');
  if (digits.length >= 10 && digits.length <= 11) {
    if (digits.length === 11) {
      return `(${digits.substring(0,2)}) ${digits.substring(2,7)}-${digits.substring(7)}`;
    } else {
      return `(${digits.substring(0,2)}) ${digits.substring(2,6)}-${digits.substring(6)}`;
    }
  }
  return phone;
};
