import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { X, Send, User, MessageCircle, Clock, Phone, Mic, Square, Paperclip, Image as ImageIcon, Trash2, Check, Loader2 } from 'lucide-react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { MediaViewer, AudioViewer } from './chat/MediaViewer';
import { MessageStatus, parseMessageStatus } from './chat/MessageStatus';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { evaluateSessionExpiry, checkDailyChatAvailability, markClientChatAsRead } from '../lib/chatSessionUtils';
import { getApiUrl } from '../lib/apiConfig';
import { getAuthHeaders } from '../lib/authFetch';
import { sendAstraCallsMessage, sendMetaMessage, sendEvolutionMessage, checkWhatsAppMessageStatus, uploadMediaToPublicStorage, getEffectiveWhatsAppProvider, openWhatsApp, resolveAdminWhatsAppSettings } from '../lib/whatsapp';
import { useCall } from '../contexts/CallContext';

export function ChatModal({ isOpen, onClose, visit, client, waSettings }: any) {
  const { userProfile } = useAuth();
  const { startCall } = useCall();
  const queryClient = useQueryClient();
  const [newMessage, setNewMessage] = useState('');
  const [timeLeft, setTimeLeft] = useState<number | null>(null);

  // Estados para Mídia e Áudio
  const [selectedMedia, setSelectedMedia] = useState<{
    file: File;
    previewUrl: string;
    type: 'image' | 'video';
    mimeType: string;
    base64: string;
  } | null>(null);

  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [recordingError, setRecordingError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordingTimerRef = useRef<any>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);

  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const isInitialScrollDoneRef = useRef(false);
  const isSyncingRef = useRef(false);
  const isSendingRef = useRef(false);
  const recentSentTextRef = useRef<Map<string, number>>(new Map());

  const clientId = client?.id;
  const clientPhone = client?.local_phone || client?.phone || '';
  const cleanPhoneDigits = clientPhone ? String(clientPhone).replace(/\D/g, '') : '';

  const scrollToBottom = useCallback((smooth = true) => {
    if (messagesContainerRef.current) {
      const { scrollHeight, clientHeight } = messagesContainerRef.current;
      const target = scrollHeight - clientHeight;
      if (target > 0) {
        if (smooth) {
          messagesContainerRef.current.scrollTo({ top: target, behavior: 'smooth' });
        } else {
          messagesContainerRef.current.scrollTop = target;
        }
      }
    }
    if (messagesEndRef.current) {
      try {
        messagesEndRef.current.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'end' });
      } catch (e) {}
    }
  }, []);

  // 1. React Query: Carregar Sessão Ativa e Disponibilidade diretamente do Supabase
  // 1. React Query: Carregar Sessão Ativa ou Assegurar Nova Sessão de 30 minutos
  const { data: sessionData, isLoading: loadingSession } = useQuery({
    queryKey: ['chat-session', clientId],
    queryFn: async () => {
      if (!clientId) return null;

      // 1. Chama endpoint do backend para garantir que há uma sessão aberta de 30 minutos
      try {
        const admId = client?.admin_id || (userProfile?.role === 'admin' ? userProfile.uid : (userProfile?.adminId || userProfile?.uid));
        const empId = userProfile?.uid || admId;

        const ensureHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
        const sessionRes = await fetch(getApiUrl('/api/chat/session/ensure'), {
          method: 'POST',
          headers: ensureHeaders,
          body: JSON.stringify({
            clientId,
            adminId: admId,
            employeeId: empId,
            visitId: visit?.id || null
          })
        });

        if (sessionRes.ok) {
          const sessData = await sessionRes.json().catch(() => null);
          if (sessData?.session && sessData.session.status === 'open') {
            const exp = evaluateSessionExpiry(sessData.session);
            if (!exp.isExpired) {
              return { session: sessData.session, sessionIds: [sessData.session.id] };
            }
          }
        }
      } catch (err) {
        console.warn('[ChatModal] Erro ao garantir sessão via API backend:', err);
      }

      // Fallback direto via Supabase se o backend não responder
      const { data: openSessions } = await supabase
        .from('chat_sessions')
        .select('id, status, created_at, closed_at')
        .eq('client_id', clientId)
        .eq('status', 'open')
        .order('created_at', { ascending: false });

      if (openSessions && openSessions.length > 0) {
        const first = openSessions[0];
        const expiry = evaluateSessionExpiry(first);
        if (!expiry.isExpired) {
          return { session: first, sessionIds: [first.id] };
        }
      }

      return { session: null, sessionIds: [] };
    },
    enabled: !!isOpen && !!clientId,
    staleTime: 1000 * 5,
  });

  const session = sessionData?.session || null;

  // 2. React Query: Carregar Mensagens diretamente sincronizadas com o backend e Supabase
  const { data: messages = [], isLoading: loadingMessages } = useQuery<any[]>({
    queryKey: ['chat-messages', clientId, session?.id],
    queryFn: async () => {
      if (!clientId) return [];
      
      // REGRA ESTRITA DO USUÁRIO: As mensagens só aparecem durante o tempo em que o colaborador/admin
      // estiver em conversa com o cliente pelo chat (sessão aberta e não expirada de 30 min).
      const currentSess = session;
      if (!currentSess || currentSess.status !== 'open' || evaluateSessionExpiry(currentSess).isExpired) {
        return [];
      }
      
      // 1. Aciona sincronização no backend para puxar mensagens novas do WhatsApp em tempo real
      try {
        const syncHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
        await fetch(getApiUrl('/api/chat/sync-status'), {
          method: 'POST',
          headers: syncHeaders,
          body: JSON.stringify({ 
            clientId, 
            sessionId: currentSess.id,
            waSettings 
          })
        });
      } catch (e) {}

      let loadedMsgs: any[] = [];

      try {
        const { data: directMsgs } = await supabase
          .from('chat_messages')
          .select('*')
          .eq('session_id', currentSess.id)
          .order('created_at', { ascending: true });
        if (directMsgs) loadedMsgs = directMsgs;
      } catch (e) {
        console.warn('[ChatModal] Erro ao carregar mensagens do Supabase:', e);
      }

      // Fallback secundário via rota de mensagens se Supabase direto não retornar nada
      if (loadedMsgs.length === 0) {
        try {
          const msgApiUrl = getApiUrl(`/api/chat/messages/${clientId}`);
          const msgHeaders = await getAuthHeaders();
          const apiRes = await fetch(msgApiUrl, { headers: msgHeaders });
          if (apiRes.ok) {
            const apiData = await apiRes.json();
            if (Array.isArray(apiData?.messages)) {
              loadedMsgs = apiData.messages;
            }
          }
        } catch (apiErr) {}
      }

      // Deduplicação e preservação de mensagens otimistas locais
      const previous = queryClient.getQueryData<any[]>(['chat-messages', clientId, session?.id]) || 
                       queryClient.getQueryData<any[]>(['chat-messages', clientId]) || [];
      const map = new Map<string, any>();

      // Manter mensagens locais temporárias até confirmação
      previous.forEach((m) => {
        if (m && m.id && (String(m.id).startsWith('temp-') || String(m.id).startsWith('msg_'))) {
          map.set(m.id, m);
        }
      });

      // Filtro defensivo de duplicatas no frontend (por external_id ou proximidade temporal de conteúdo)
      const seenExtIds = new Set<string>();
      const uniqueFilteredList: any[] = [];

      (loadedMsgs || []).forEach((m) => {
        if (m && m.id && m.sender_type !== 'read') {
          let meta: any = {};
          try {
            meta = typeof m.media_url === 'string' && m.media_url.startsWith('{') ? JSON.parse(m.media_url) : {};
          } catch (e) {}

          const clientMsgId = meta.message_client_id;
          if (clientMsgId) {
            map.delete(`temp-${clientMsgId}`);
            map.delete(`msg_${clientMsgId}`);
          }

          const extId = meta.external_id || meta.astra_id;
          if (extId) {
            if (seenExtIds.has(extId)) return;
            seenExtIds.add(extId);
          }

          const cleanContent = (m.content || '').trim();
          const mTime = new Date(m.created_at).getTime();

          if (cleanContent && m.sender_type === 'client') {
            const isDup = uniqueFilteredList.some(u => {
              if (u.sender_type !== 'client') return false;
              if ((u.content || '').trim() !== cleanContent) return false;
              const uTime = new Date(u.created_at).getTime();
              return Math.abs(uTime - mTime) < 20000;
            });
            if (isDup) return;
          }

          uniqueFilteredList.push(m);
          map.set(m.id, m);
        }
      });

      return Array.from(map.values()).sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      );
    },
    enabled: !!isOpen && !!clientId && !!session?.id,
    refetchInterval: 3000,
    refetchOnWindowFocus: true,
    staleTime: 1500,
  });

  // Mensagens com deduplicação final em tempo de exibição para garantia visual absoluta
  const displayedMessages = useMemo(() => {
    const result: any[] = [];
    const seenExt = new Set<string>();

    for (const msg of messages) {
      if (!msg) continue;
      let meta: any = {};
      try {
        if (typeof msg.media_url === 'string' && msg.media_url.startsWith('{')) {
          meta = JSON.parse(msg.media_url);
        }
      } catch (e) {}

      const extId = meta.external_id || meta.astra_id;
      if (extId) {
        if (seenExt.has(extId)) continue;
        seenExt.add(extId);
      }

      const content = (msg.content || '').trim();
      const msgTime = new Date(msg.created_at).getTime();

      if (content && msg.sender_type === 'client') {
        const isDuplicate = result.some(r => {
          if (r.sender_type !== 'client') return false;
          if ((r.content || '').trim() !== content) return false;
          const rTime = new Date(r.created_at).getTime();
          return Math.abs(rTime - msgTime) < 20000;
        });
        if (isDuplicate) continue;
      }

      result.push(msg);
    }
    return result;
  }, [messages]);

  // Mensagens do colaborador que ainda não foram confirmadas como lidas
  const unreadTechMsgIds = useMemo(() => {
    return displayedMessages
      .filter((m) => {
        if (m.sender_type !== 'tech') return false;
        let status = 'sent';
        try {
          const meta = typeof m.media_url === 'string' && m.media_url.startsWith('{') ? JSON.parse(m.media_url) : {};
          status = meta.status || m.status || 'sent';
        } catch (e) {}
        return status !== 'read';
      })
      .map((m) => m.id)
      .filter(Boolean);
  }, [displayedMessages]);

  // 3. Sincronização Ativa de Mensagens do Cliente e Status de Entrega/Leitura
  const runSyncStatus = useCallback(async () => {
    if (!isOpen || !clientId || !session?.id || isSyncingRef.current) return;

    isSyncingRef.current = true;
    try {
      let currentSettings = { ...(waSettings || {}) };
      const adminId = userProfile?.role === 'admin' ? userProfile?.uid : userProfile?.adminId;

      if (adminId && (!currentSettings.metaToken && !currentSettings.evolutionApiKey)) {
        try {
          const { data: adminData } = await supabase
            .from('users')
            .select('whatsapp_settings')
            .eq('id', adminId)
            .single();
          if (adminData?.whatsapp_settings) {
            currentSettings = { ...currentSettings, ...adminData.whatsapp_settings };
          }
        } catch (e) {}
      }

      const syncUrl = getApiUrl('/api/chat/sync-status');
      const pollSyncHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
      const syncRes = await fetch(syncUrl, {
        method: 'POST',
        headers: pollSyncHeaders,
        body: JSON.stringify({ 
          messageIds: unreadTechMsgIds, 
          waSettings: currentSettings,
          clientId,
          sessionId: session?.id
        })
      });

      if (syncRes.ok) {
        const resData = await syncRes.json();

        // Se novas mensagens do cliente foram sincronizadas, invalidar query imediatamente
        if (resData?.syncedIncoming && resData.syncedIncoming > 0) {
          queryClient.invalidateQueries({ queryKey: ['chat-messages', clientId] });
        }
        if (resData?.statusMap && Object.keys(resData.statusMap).length > 0) {
          queryClient.setQueryData(['chat-messages', clientId], (prev: any[] | undefined) => {
            if (!prev) return prev;
            let changed = false;
            const next = prev.map((m) => {
              const newStatus = resData.statusMap[m.id];
              if (newStatus) {
                let meta: any = {};
                try {
                  meta = typeof m.media_url === 'string' && m.media_url.startsWith('{') ? JSON.parse(m.media_url) : {};
                } catch (e) {}
                if (meta.status !== newStatus) {
                  changed = true;
                  return {
                    ...m,
                    media_url: JSON.stringify({ ...meta, status: newStatus }),
                    status: newStatus
                  };
                }
              }
              return m;
            });
            return changed ? next : prev;
          });
        }
      } else {
        // Fallback direto: Checar status na API do WhatsApp (WAME / Evolution) diretamente pelo cliente
        const currentMsgs = queryClient.getQueryData<any[]>(['chat-messages', clientId]) || messages || [];
        const pendingMsgs = currentMsgs.filter(m => m.sender_type === 'tech' && unreadTechMsgIds.includes(m.id));
        
        for (const m of pendingMsgs) {
          let meta: any = {};
          try {
            meta = typeof m.media_url === 'string' && m.media_url.startsWith('{') ? JSON.parse(m.media_url) : {};
          } catch(e) {}
          
          if (meta.external_id) {
            const newStatus = await checkWhatsAppMessageStatus(meta.external_id, currentSettings);
            if (newStatus && newStatus !== meta.status) {
              queryClient.setQueryData(['chat-messages', clientId], (prev: any[] | undefined) => {
                if (!prev) return prev;
                return prev.map(item => {
                  if (item.id === m.id) {
                    return {
                      ...item,
                      media_url: JSON.stringify({ ...meta, status: newStatus, status_updated_at: new Date().toISOString() }),
                      status: newStatus
                    };
                  }
                  return item;
                });
              });

              try {
                await supabase.from('chat_messages').update({
                  media_url: JSON.stringify({ ...meta, status: newStatus, status_updated_at: new Date().toISOString() })
                }).eq('id', m.id);
              } catch(e) {}
            }
          }
        }
      }
    } catch (err) {
      console.warn('[ChatModal] Erro no sync status:', err);
    } finally {
      isSyncingRef.current = false;
    }
  }, [isOpen, clientId, session?.id, unreadTechMsgIds, waSettings, userProfile, queryClient]);

  // Loop de polling de sincronização contínua (status e mensagens) a cada 2 segundos enquanto o chat estiver aberto
  useEffect(() => {
    if (!isOpen || !clientId || !session?.id) return;
    runSyncStatus();
    const interval = setInterval(runSyncStatus, 2000);
    return () => clearInterval(interval);
  }, [isOpen, clientId, session?.id, runSyncStatus]);

  // 4. Inscrição em Tempo Real (Supabase Realtime)
  useEffect(() => {
    if (!isOpen || !clientId) return;

    markClientChatAsRead(clientId, supabase);
    isInitialScrollDoneRef.current = false;

    const channelName = `chat-modal-rq-${clientId}-${Date.now()}`;
    const channel = supabase
      .channel(channelName)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'chat_messages'
      }, async (payload) => {
        const newMsg = (payload.new || payload.old) as any;
        if (!newMsg || newMsg.sender_type === 'read') return;

        const updater = (prev: any[] | undefined) => {
          let list = prev ? [...prev] : [];

          if (newMsg.sender_type === 'tech') {
            list = list.filter(m => !m.id || !String(m.id).startsWith('temp-') || m.content !== newMsg.content);
          }

          let newMeta: any = {};
          try {
            if (typeof newMsg.media_url === 'string' && newMsg.media_url.startsWith('{')) {
              newMeta = JSON.parse(newMsg.media_url);
            }
          } catch(e) {}
          const newExtId = newMeta.external_id || newMeta.astra_id || '';
          const newTime = new Date(newMsg.created_at).getTime();
          const cleanNewContent = (newMsg.content || '').trim();

          // 1. Já existe por ID exato?
          const idx = list.findIndex((m) => m.id === newMsg.id);
          if (idx >= 0) {
            list[idx] = { ...list[idx], ...newMsg };
            return list;
          }

          // 2. Já existe por external_id?
          if (newExtId) {
            const extIdx = list.findIndex(m => {
              let mMeta: any = {};
              try {
                if (typeof m.media_url === 'string' && m.media_url.startsWith('{')) {
                  mMeta = JSON.parse(m.media_url);
                }
              } catch(e) {}
              return (mMeta.external_id || mMeta.astra_id) === newExtId;
            });
            if (extIdx >= 0) {
              list[extIdx] = { ...list[extIdx], ...newMsg };
              return list;
            }
          }

          // 3. Já existe por conteúdo dentro de 20 segundos para mensagens do cliente?
          if (newMsg.sender_type === 'client' && cleanNewContent) {
            const contentDup = list.some(m => {
              if (m.sender_type !== 'client') return false;
              if ((m.content || '').trim() !== cleanNewContent) return false;
              const mTime = new Date(m.created_at).getTime();
              return Math.abs(mTime - newTime) < 20000;
            });
            if (contentDup) {
              return list;
            }
          }

          list.push(newMsg);
          return list.sort(
            (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
          );
        };

        queryClient.setQueryData(['chat-messages', clientId], updater);
        if (session?.id) {
          queryClient.setQueryData(['chat-messages', clientId, session.id], updater);
        }

        if (payload.eventType === 'INSERT' && newMsg.sender_type === 'client') {
          queryClient.invalidateQueries({ queryKey: ['chat-messages', clientId] });
          markClientChatAsRead(clientId, supabase);
          scrollToBottom(true);
        }
      })
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'chat_sessions',
        filter: `client_id=eq.${clientId}`
      }, () => {
        queryClient.invalidateQueries({ queryKey: ['chat-session', clientId] });
        queryClient.invalidateQueries({ queryKey: ['chat-messages', clientId] });
      })
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [isOpen, clientId, queryClient, scrollToBottom]);

  // Timer countdown para a sessão ativa
  useEffect(() => {
    if (session?.status === 'open' && session.created_at) {
      const updateTimer = async () => {
        const evaluation = evaluateSessionExpiry(session);
        if (evaluation.isExpired) {
          setTimeLeft(0);
          // REGRA ESTRITA DO USUÁRIO: quando o tempo de 30 minutos se acabar, as mensagens devem ser deletadas do chat e do banco de dados
          try {
            const closeHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
            await fetch(getApiUrl('/api/chat/close'), {
              method: 'POST',
              headers: closeHeaders,
              body: JSON.stringify({ clientId, sessionId: session.id })
            });
            await supabase.from('chat_messages').delete().eq('session_id', session.id);
            await supabase.from('chat_sessions').update({ status: 'closed', closed_at: new Date().toISOString() }).eq('id', session.id);
          } catch (e) {}

          queryClient.setQueryData(['chat-messages', clientId], []);
          queryClient.invalidateQueries({ queryKey: ['chat-session', clientId] });
          queryClient.invalidateQueries({ queryKey: ['chat-messages', clientId] });
        } else {
          setTimeLeft(evaluation.secondsRemaining);
        }
      };

      updateTimer();
      const interval = setInterval(updateTimer, 1000);
      return () => clearInterval(interval);
    } else {
      setTimeLeft(null);
    }
  }, [session, clientId, queryClient]);

  // Controle de Rolagem Automática
  useEffect(() => {
    if (messages.length === 0) return;

    if (!isInitialScrollDoneRef.current) {
      scrollToBottom(false);
      const t1 = setTimeout(() => scrollToBottom(false), 50);
      const t2 = setTimeout(() => {
        scrollToBottom(false);
        isInitialScrollDoneRef.current = true;
      }, 200);
      return () => {
        clearTimeout(t1);
        clearTimeout(t2);
      };
    } else {
      scrollToBottom(true);
      const t = setTimeout(() => scrollToBottom(true), 80);
      return () => clearTimeout(t);
    }
  }, [messages, scrollToBottom]);

  // Cleanup na desmontagem / fechamento do modal
  useEffect(() => {
    return () => {
      if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
      if (audioStreamRef.current) {
        audioStreamRef.current.getTracks().forEach(t => t.stop());
      }
    };
  }, []);

  // 5. React Query Mutation: Envio de Texto, Fotos, Vídeos e Áudio com Idempotência
  const sendMutation = useMutation({
    mutationFn: async ({
      text,
      message_client_id,
      mediaBase64,
      mimeType,
      isAudio
    }: {
      text: string;
      message_client_id: string;
      mediaBase64?: string;
      mimeType?: string;
      isAudio?: boolean;
    }) => {
      let currentSession = session;
      const admId = client?.admin_id || (userProfile?.role === 'admin' ? userProfile.uid : (userProfile?.adminId || userProfile?.uid));
      const empId = userProfile?.uid || admId;

      // 1. Garantir que temos uma sessão ativa via API Backend Segura (/api/chat/session/ensure)
      if (!currentSession || currentSession.status === 'closed' || !currentSession.id) {
        try {
          const ensureSendHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
          const sessionRes = await fetch(getApiUrl('/api/chat/session/ensure'), {
            method: 'POST',
            headers: ensureSendHeaders,
            body: JSON.stringify({
              clientId,
              adminId: admId,
              employeeId: empId,
              visitId: visit?.id || null
            })
          });

          if (sessionRes.ok) {
            const sessData = await sessionRes.json().catch(() => null);
            if (sessData?.session) {
              currentSession = sessData.session;
              queryClient.setQueryData(['chat-session', clientId], { session: currentSession, sessionIds: [currentSession.id] });
            }
          }
        } catch (sessEnsureErr) {
          console.warn('[ChatModal] Aviso ao garantir sessão via API:', sessEnsureErr);
        }
      }

      // Fallback de sessão caso a API não tenha respondido
      const sessionId = currentSession?.id;

      // Resolve configurações de WhatsApp dinamicamente do Administrador
      const adminId = userProfile?.role === 'admin' ? userProfile?.uid : (userProfile?.adminId || userProfile?.uid);
      const resolvedAdmin = await resolveAdminWhatsAppSettings(adminId, userProfile);
      let currentSettings = { ...(userProfile?.whatsappSettings || {}), ...(waSettings || {}), ...(resolvedAdmin || {}) };
      if (resolvedAdmin?.provider) {
        currentSettings.provider = resolvedAdmin.provider;
        currentSettings.useEvolutionApi = resolvedAdmin.provider === 'evolution';
        currentSettings.useAstraCalls = resolvedAdmin.provider === 'astracalls';
        currentSettings.useAstracalls = resolvedAdmin.provider === 'astracalls';
        currentSettings.useMetaApi = resolvedAdmin.provider === 'meta';
      }

      let externalId = '';
      let sentSuccess = false;
      let sendError: string | null = null;
      let insertedMessageId: string | null = null;

      if (clientPhone) {
        // Tentativa 1: Envio primário via Backend Seguro (/api/chat/send)
        // O backend cuida da inserção autorizada no Supabase e do disparo WhatsApp (Evolution / AstraCalls / Meta)
        try {
          const sendEndpoint = getApiUrl('/api/chat/send');
          const sendHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
          const apiRes = await fetch(sendEndpoint, {
            method: 'POST',
            headers: sendHeaders,
            body: JSON.stringify({
              text,
              clientPhone,
              clientId,
              sessionId,
              waSettings: currentSettings,
              senderName: userProfile?.name || 'Colaborador',
              message_client_id,
              mediaBase64,
              mimeType
            })
          });

          if (apiRes.ok) {
            const apiData = await apiRes.json().catch(() => null);
            if (apiData?.success) {
              sentSuccess = true;
              if (apiData?.externalId) externalId = apiData.externalId;
              if (apiData?.messageId) insertedMessageId = apiData.messageId;
              if (apiData?.message) return apiData.message;
            } else if (apiData?.error) {
              sendError = apiData.error;
              if (apiData?.messageId) insertedMessageId = apiData.messageId;
              // Não retorna imediatamente; se falhar, tenta o fallback direto pelo navegador!
            }
          } else {
            console.warn('[ChatModal] Servidor backend retornou HTTP', apiRes.status);
          }
        } catch (apiErr: any) {
          console.warn('[ChatModal] Falha ao contatar backend, acionando fallback direto:', apiErr);
        }

        // Tentativa 2: Fallback direto no navegador (caso o backend esteja com erro ou inacessível)
        if (!sentSuccess) {
          try {
            const effectiveProvider = getEffectiveWhatsAppProvider(currentSettings);

            if (effectiveProvider === 'astracalls') {
              const astraRes = await sendAstraCallsMessage(clientPhone, text, currentSettings, message_client_id, mediaBase64, mimeType);
              if (astraRes) {
                sentSuccess = true;
                externalId = astraRes.id || astraRes.messageId || astraRes.key?.id || `astra_${Date.now()}`;
              }
            } else if (effectiveProvider === 'meta') {
              const metaRes = await sendMetaMessage(clientPhone, text, currentSettings, message_client_id, mediaBase64, mimeType);
              if (metaRes) {
                sentSuccess = true;
                externalId = metaRes.id || metaRes.messages?.[0]?.id || metaRes.key?.id || '';
              }
            } else if (effectiveProvider === 'evolution') {
              const evoRes = await sendEvolutionMessage(clientPhone, text, currentSettings, message_client_id, mediaBase64, mimeType);
              if (evoRes) {
                sentSuccess = true;
                externalId = evoRes.key?.id || evoRes.id || evoRes.messageId || '';
              }
            } else {
              // Modo Manual / Web: abre o WhatsApp com a mensagem pronta
              openWhatsApp(clientPhone, text);
              sentSuccess = true;
            }
          } catch (directErr: any) {
            console.error('[ChatModal] Falha no envio direto:', directErr);
            sendError = directErr.message || 'Erro ao enviar mensagem via WhatsApp';
            // Em caso de falha na API, abre no app do WhatsApp para não perder o texto
            openWhatsApp(clientPhone, text);
          }
        }
      } else {
        sendError = 'Cliente não possui telefone cadastrado.';
      }

      let finalMediaUrl = mediaBase64 || undefined;
      if (mediaBase64 && !mediaBase64.startsWith('http')) {
        try {
          finalMediaUrl = await uploadMediaToPublicStorage(mediaBase64, mimeType || 'image/jpeg');
        } catch(e) {}
      }

      const finalMetadata = {
        status: sentSuccess ? 'sent' : 'failed',
        external_id: externalId || undefined,
        message_client_id,
        url: finalMediaUrl,
        sent_at: sentSuccess ? new Date().toISOString() : undefined,
        error: sentSuccess ? undefined : (sendError || 'Falha no envio')
      };

      // Se ainda não temos insertedMessageId e temos sessão, salva direto no Supabase
      if (!insertedMessageId && sessionId) {
        try {
          const { data: directInserted } = await supabase
            .from('chat_messages')
            .insert({
              session_id: sessionId,
              sender_type: 'tech',
              content: text,
              media_url: JSON.stringify(finalMetadata)
            })
            .select()
            .single();

          if (directInserted?.id) {
            insertedMessageId = directInserted.id;
          }
        } catch (dbInsErr) {
          console.warn('[ChatModal] Erro ao gravar mensagem diretamente no banco:', dbInsErr);
        }
      }

      const finalMsgObject = {
        id: insertedMessageId || `msg_${message_client_id}`,
        session_id: sessionId || 'unknown',
        sender_type: 'tech',
        sender_name: userProfile?.name || 'Colaborador',
        content: text,
        media_url: JSON.stringify(finalMetadata),
        created_at: new Date().toISOString()
      };

      if (!sentSuccess && !insertedMessageId) {
        throw new Error(sendError || 'Falha no envio via WhatsApp');
      }

      return finalMsgObject;
    },
    onMutate: async ({ text, message_client_id, mediaBase64 }) => {
      const tempId = `temp-${message_client_id}`;
      const optimisticMsg = {
        id: tempId,
        session_id: session?.id || 'temp-sess',
        sender_type: 'tech',
        sender_name: userProfile?.name || 'Colaborador',
        content: text,
        media_url: JSON.stringify({
          status: 'sending',
          message_client_id,
          url: mediaBase64 || undefined
        }),
        created_at: new Date().toISOString()
      };

      queryClient.setQueryData(['chat-messages', clientId], (prev: any[] | undefined) => {
        return [...(prev || []), optimisticMsg];
      });
      if (session?.id) {
        queryClient.setQueryData(['chat-messages', clientId, session.id], (prev: any[] | undefined) => {
          return [...(prev || []), optimisticMsg];
        });
      }

      requestAnimationFrame(() => scrollToBottom(true));
      return { tempId };
    },
    onSuccess: (newInsertedMsg, _vars, context) => {
      const successUpdater = (prev: any[] | undefined) => {
        if (!prev) return [newInsertedMsg];
        const filtered = prev.filter(m => m.id !== context?.tempId && m.id !== newInsertedMsg.id);
        return [...filtered, newInsertedMsg].sort(
          (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
        );
      };

      queryClient.setQueryData(['chat-messages', clientId], successUpdater);
      if (session?.id) {
        queryClient.setQueryData(['chat-messages', clientId, session.id], successUpdater);
      }

      queryClient.invalidateQueries({ queryKey: ['chat-messages', clientId] });
      queryClient.invalidateQueries({ queryKey: ['chat-session', clientId] });
      setTimeout(runSyncStatus, 400);
      setTimeout(runSyncStatus, 1200);
      setTimeout(runSyncStatus, 2500);
    },
    onError: (err: any, variables, context) => {
      console.error('[ChatModal] Erro ao enviar mensagem:', err);
      if (context?.tempId) {
        const errorUpdater = (prev: any[] | undefined) => {
          if (!prev) return prev;
          return prev.map(m => {
            if (m.id === context.tempId) {
              return {
                ...m,
                media_url: JSON.stringify({
                  status: 'failed',
                  error: err?.message || 'Falha no envio',
                  message_client_id: variables.message_client_id,
                  url: variables.mediaBase64
                })
              };
            }
            return m;
          });
        };

        queryClient.setQueryData(['chat-messages', clientId], errorUpdater);
        if (session?.id) {
          queryClient.setQueryData(['chat-messages', clientId, session.id], errorUpdater);
        }
      }
    },
    onSettled: () => {
      isSendingRef.current = false;
    }
  });

  // Função para envio de mensagem de texto simples ou com mídia anexada
  const handleSendMessage = (textToSend?: string) => {
    const rawText = textToSend !== undefined ? textToSend : newMessage;
    const trimmed = rawText.trim();

    if (!trimmed && !selectedMedia) return;
    if (isSendingRef.current || sendMutation.isPending) return;

    isSendingRef.current = true;
    const message_client_id = `msg_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

    if (selectedMedia) {
      const mediaToSend = selectedMedia;
      setSelectedMedia(null);
      setNewMessage('');
      if (fileInputRef.current) fileInputRef.current.value = '';

      const content = trimmed || (mediaToSend.type === 'video' ? '🎥 Vídeo' : '📸 Foto');
      sendMutation.mutate({
        text: content,
        message_client_id,
        mediaBase64: mediaToSend.base64,
        mimeType: mediaToSend.mimeType
      });
      return;
    }

    // Proteção de Idempotência para textos repetidos < 3s
    const now = Date.now();
    const lastTime = recentSentTextRef.current.get(trimmed) || 0;
    if (now - lastTime < 3000) {
      console.warn('[ChatModal] Ignorando envio repetido no cliente:', trimmed);
      isSendingRef.current = false;
      return;
    }
    recentSentTextRef.current.set(trimmed, now);

    setNewMessage('');
    sendMutation.mutate({ text: trimmed, message_client_id });
  };

  // Tratamento de Seleção de Foto / Vídeo com compressão automática de imagem
  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Tamanho máximo 30MB
    if (file.size > 30 * 1024 * 1024) {
      alert('O arquivo selecionado deve ter no máximo 30MB.');
      return;
    }

    const isVideo = file.type.startsWith('video/');
    const isImage = file.type.startsWith('image/');

    if (!isImage && !isVideo) {
      alert('Por favor, selecione apenas imagens ou vídeos.');
      return;
    }

    // Se for imagem, fazemos compressão no Canvas para envio rápido e confiável no WhatsApp
    if (isImage) {
      const reader = new FileReader();
      reader.onload = (event) => {
        const img = new Image();
        img.onload = () => {
          const maxDim = 1280;
          let width = img.width;
          let height = img.height;

          if (width > maxDim || height > maxDim) {
            if (width > height) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            } else {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
          }

          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(img, 0, 0, width, height);
            const compressedBase64 = canvas.toDataURL('image/jpeg', 0.8);
            setSelectedMedia({
              file,
              previewUrl: compressedBase64,
              type: 'image',
              mimeType: 'image/jpeg',
              base64: compressedBase64
            });
          } else {
            const rawBase64 = event.target?.result as string;
            setSelectedMedia({
              file,
              previewUrl: rawBase64,
              type: 'image',
              mimeType: file.type || 'image/jpeg',
              base64: rawBase64
            });
          }
        };
        img.src = event.target?.result as string;
      };
      reader.readAsDataURL(file);
    } else {
      // Se for vídeo
      const reader = new FileReader();
      reader.onload = () => {
        const base64 = reader.result as string;
        setSelectedMedia({
          file,
          previewUrl: base64,
          type: 'video',
          mimeType: file.type || 'video/mp4',
          base64
        });
      };
      reader.readAsDataURL(file);
    }
  };

  const handleRemoveMedia = () => {
    setSelectedMedia(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  // Gravação de Áudio (Voz)
  const startAudioRecording = async () => {
    setRecordingError(null);
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('O seu dispositivo ou navegador não suporta a gravação de áudio ou a conexão não é segura (HTTPS).');
      }

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      audioStreamRef.current = stream;
      audioChunksRef.current = [];

      let mimeType = 'audio/webm';
      if (typeof MediaRecorder !== 'undefined') {
        if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) {
          mimeType = 'audio/webm;codecs=opus';
        } else if (MediaRecorder.isTypeSupported('audio/ogg;codecs=opus')) {
          mimeType = 'audio/ogg;codecs=opus';
        } else if (MediaRecorder.isTypeSupported('audio/mp4')) {
          mimeType = 'audio/mp4';
        }
      }

      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          audioChunksRef.current.push(e.data);
        }
      };

      recorder.start(100);
      setIsRecording(true);
      setRecordingSeconds(0);

      recordingTimerRef.current = setInterval(() => {
        setRecordingSeconds((prev) => prev + 1);
      }, 1000);
    } catch (err: any) {
      console.error('[ChatModal] Erro ao iniciar gravação de áudio:', err);
      const isDenied = err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError' || String(err.message).toLowerCase().includes('permission');
      if (isDenied) {
        setRecordingError('Permissão do microfone negada. Clique no cadeado na barra de endereço do navegador ou nas configurações do app para permitir o acesso ao microfone.');
      } else {
        setRecordingError(err.message || 'Não foi possível acessar o microfone.');
      }
    }
  };

  const cancelAudioRecording = () => {
    if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    if (audioStreamRef.current) {
      audioStreamRef.current.getTracks().forEach(t => t.stop());
      audioStreamRef.current = null;
    }
    setIsRecording(false);
    setRecordingSeconds(0);
    audioChunksRef.current = [];
  };

  const stopAndSendAudio = () => {
    if (!mediaRecorderRef.current || mediaRecorderRef.current.state === 'inactive') return;

    if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);

    const recorder = mediaRecorderRef.current;
    recorder.onstop = async () => {
      try {
        const mimeType = recorder.mimeType || 'audio/webm';
        const audioBlob = new Blob(audioChunksRef.current, { type: mimeType });

        if (audioBlob.size < 500) {
          console.warn('[ChatModal] Áudio muito curto ou vazio.');
          return;
        }

        const reader = new FileReader();
        reader.onloadend = () => {
          const base64Data = reader.result as string;
          const message_client_id = `msg_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

          sendMutation.mutate({
            text: '🎤 Mensagem de voz',
            message_client_id,
            mediaBase64: base64Data,
            mimeType,
            isAudio: true
          });
        };
        reader.readAsDataURL(audioBlob);
      } catch (e) {
        console.error('[ChatModal] Erro ao processar áudio:', e);
      } finally {
        if (audioStreamRef.current) {
          audioStreamRef.current.getTracks().forEach(t => t.stop());
          audioStreamRef.current = null;
        }
        setIsRecording(false);
        setRecordingSeconds(0);
        audioChunksRef.current = [];
      }
    };

    recorder.stop();
  };

  const formatTime = (seconds: number) => {
    const m = Math.floor(seconds / 60).toString().padStart(2, '0');
    const s = (seconds % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in duration-150">
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg flex flex-col h-[600px] max-h-[90vh] overflow-hidden">
        {/* Header */}
        <div className="p-4 bg-primary text-white flex justify-between items-center rounded-t-xl shrink-0">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-full bg-white/20 flex items-center justify-center text-white font-bold">
              {client.name ? client.name.charAt(0).toUpperCase() : <User size={20} />}
            </div>
            <div>
              <h3 className="font-bold text-lg leading-tight flex items-center gap-2">
                {client.name}
              </h3>
              <div className="flex items-center gap-1.5 mt-0.5">
                {session?.status === 'open' ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-emerald-500/30 text-emerald-100 rounded-full text-[11px] font-semibold">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-300 animate-pulse" />
                    Atendimento Ativo
                  </span>
                ) : (
                  <span className="text-xs text-blue-100/80 font-medium">
                    WhatsApp {clientPhone ? `• ${clientPhone}` : ''}
                  </span>
                )}
              </div>
            </div>
          </div>
          
          <div className="flex items-center space-x-2">
            {clientPhone && (
              <button 
                type="button"
                onClick={() => {
                  startCall({
                    clientId: client?.id,
                    clientPhone,
                    clientName: client?.name || client?.client_name || client?.full_name || 'Cliente'
                  });
                }}
                title="Fazer Ligação via WhatsApp (AstraCalls VoIP)"
                className="flex items-center gap-1.5 px-2.5 py-1.5 bg-emerald-500 hover:bg-emerald-600 active:bg-emerald-700 text-white rounded-lg text-xs font-semibold shadow-xs transition-colors cursor-pointer"
              >
                <Phone size={14} className="fill-current" />
                <span className="hidden sm:inline">Ligar</span>
              </button>
            )}
            {session?.status === 'open' && timeLeft !== null && timeLeft > 0 && (
              <div className="flex items-center space-x-1 bg-white/20 px-2.5 py-1 rounded-full text-xs font-mono">
                <Clock size={12} className="animate-spin-slow" />
                <span>{formatTime(timeLeft)}</span>
              </div>
            )}
            <button 
              onClick={onClose}
              className="text-white/80 hover:text-white p-1 rounded-lg hover:bg-white/10 transition-colors"
            >
              <X size={20} />
            </button>
          </div>
        </div>

        {/* Messages Body */}
        <div ref={messagesContainerRef} className="flex-1 p-4 overflow-y-auto space-y-3 bg-gray-50/60">
          {loadingMessages && displayedMessages.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full text-gray-400 gap-2">
              <div className="w-6 h-6 border-2 border-primary border-t-transparent rounded-full animate-spin" />
              <p className="text-xs font-medium">Carregando mensagens...</p>
            </div>
          ) : displayedMessages.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full text-gray-400 space-y-2">
              <MessageCircle size={40} className="stroke-[1.5] text-gray-300" />
              <p className="text-sm font-medium">Nenhuma mensagem nesta conversa.</p>
              <p className="text-xs text-gray-400 text-center max-w-[240px]">
                Envie uma mensagem de texto, foto, vídeo ou áudio abaixo para iniciar o atendimento.
              </p>
            </div>
          ) : (
            displayedMessages.map((msg: any) => {
              const deliveryStatus = parseMessageStatus(msg, displayedMessages);
              let realMediaUrl = '';
              let parsedMeta: any = {};
              try {
                if (typeof msg.media_url === 'string') {
                  if (msg.media_url.startsWith('{')) {
                    parsedMeta = JSON.parse(msg.media_url);
                    realMediaUrl = parsedMeta.url || '';
                  } else {
                    realMediaUrl = msg.media_url;
                  }
                }
              } catch (e) {
                realMediaUrl = msg.media_url || '';
              }

              const senderDisplayName = parsedMeta?.sender_name || msg.sender_name || (msg.sender_type === 'tech' ? (userProfile?.name || 'Colaborador') : (client.name || 'Cliente'));

              const isAudioMsg = (
                realMediaUrl.includes('audio') ||
                realMediaUrl.startsWith('data:audio') ||
                msg.content?.includes('Áudio') ||
                msg.content?.includes('voz') ||
                realMediaUrl.includes('.ogg') ||
                realMediaUrl.includes('.mp3') ||
                realMediaUrl.includes('.webm')
              ) && !realMediaUrl.includes('image') && !realMediaUrl.includes('video');

              return (
                <div 
                  key={msg.id} 
                  className={`flex ${msg.sender_type === 'tech' ? 'justify-end' : 'justify-start'}`}
                >
                  <div 
                    className={`max-w-[80%] rounded-2xl px-3.5 py-2.5 shadow-sm ${
                      msg.sender_type === 'tech' 
                        ? 'bg-[#6B21A8] text-white rounded-br-xs' 
                        : 'bg-white text-[#1E1B2E] border border-[#E6E2F0] rounded-bl-xs font-medium'
                    }`}
                  >
                    {senderDisplayName && (
                      <div className={`text-[10px] font-bold mb-1 ${msg.sender_type === 'tech' ? 'text-[#E9D5FF]' : 'text-[#6B21A8]'}`}>
                        {senderDisplayName}
                      </div>
                    )}
                    
                    {realMediaUrl ? (
                      isAudioMsg ? (
                        <div className="space-y-1">
                          {msg.content && !['🎵 Mensagem de Áudio', '🎵 Áudio recebido', '🎤 Mensagem de voz', '🎵 Áudio'].includes(msg.content.trim()) && (
                            <p className={`text-xs ${msg.sender_type === 'tech' ? 'text-white/90' : 'text-slate-700'}`}>{msg.content}</p>
                          )}
                          <AudioViewer url={realMediaUrl} className="max-w-[220px] md:max-w-[300px]" />
                        </div>
                      ) : (
                        <div className="space-y-1">
                          <MediaViewer 
                            url={realMediaUrl} 
                            alt={msg.content || "Mídia"} 
                            onLoad={() => scrollToBottom(false)}
                            className="max-w-full md:max-w-[300px] max-h-[300px] object-cover rounded-lg cursor-pointer hover:opacity-90" 
                          />
                          {msg.content && !['📸 Foto', '🎥 Vídeo', '📸 Imagem', '📸 Imagem recebida', '🎥 Vídeo recebido', '🎵 Mensagem de Áudio', '🎵 Áudio recebido', '📄 Documento'].includes(msg.content.trim()) && (
                            <p className={`text-sm whitespace-pre-wrap ${msg.sender_type === 'tech' ? 'text-white' : 'text-slate-900'}`}>{msg.content}</p>
                          )}
                        </div>
                      )
                    ) : (
                      <p className={`text-sm whitespace-pre-wrap ${msg.sender_type === 'tech' ? 'text-white' : 'text-slate-900 font-medium'}`}>{msg.content}</p>
                    )}
                    
                    <div className={`text-[10px] mt-1 flex items-center gap-1 ${msg.sender_type === 'tech' ? 'text-[#E9D5FF] justify-end' : 'text-[#948FA8] justify-start'}`}>
                      <span>{new Date(msg.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                      {msg.sender_type === 'tech' && (
                        <MessageStatus
                          status={deliveryStatus}
                          size={15}
                          isBubbleOnPrimary={true}
                        />
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Input & Quick Actions Footer */}
        <div className="p-4 bg-white border-t border-[#EFEBF7] rounded-b-xl shrink-0">
          {/* Respostas Rápidas */}
          {!isRecording && (
            <div className="flex gap-2 mb-3 overflow-x-auto pb-1 scrollbar-hide">
              <button 
                onClick={() => handleSendMessage("Olá, estou indo realizar a limpeza da sua piscina.")} 
                disabled={sendMutation.isPending}
                className="whitespace-nowrap px-3 py-1.5 bg-[#F3E8FF] text-[#6B21A8] text-xs font-semibold rounded-full hover:bg-[#E9D5FF] transition-colors disabled:opacity-50"
              >
                🚗 Estou a caminho
              </button>
              <button 
                onClick={() => handleSendMessage("Cheguei, estou aguardando aqui na frente")} 
                disabled={sendMutation.isPending}
                className="whitespace-nowrap px-3 py-1.5 bg-[#F3E8FF] text-[#6B21A8] text-xs font-semibold rounded-full hover:bg-[#E9D5FF] transition-colors disabled:opacity-50"
              >
                📍 Cheguei
              </button>
            </div>
          )}

          {/* Prévia de Foto / Vídeo Selecionado */}
          {selectedMedia && (
            <div className="mb-3 p-2 bg-gray-50 border border-gray-200 rounded-xl flex items-center justify-between gap-3 animate-in fade-in">
              <div className="flex items-center gap-2 overflow-hidden">
                {selectedMedia.type === 'image' ? (
                  <img src={selectedMedia.previewUrl} alt="Prévia" className="w-12 h-12 rounded-lg object-cover border border-gray-300" />
                ) : (
                  <div className="w-12 h-12 bg-gray-900 text-white rounded-lg flex items-center justify-center font-bold text-xs">
                    VÍDEO
                  </div>
                )}
                <div className="text-xs truncate">
                  <p className="font-semibold text-gray-800 truncate">{selectedMedia.file.name}</p>
                  <p className="text-gray-500">{(selectedMedia.file.size / 1024 / 1024).toFixed(1)} MB • {selectedMedia.type === 'video' ? 'Vídeo' : 'Foto'}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleRemoveMedia}
                className="p-1.5 text-gray-500 hover:text-red-500 rounded-lg hover:bg-red-50 transition-colors"
                title="Remover mídia"
              >
                <X size={18} />
              </button>
            </div>
          )}

          {/* Erro de Microfone */}
          {recordingError && (
            <div className="mb-2 p-2 bg-red-50 text-red-600 text-xs rounded-lg flex items-center justify-between">
              <span>{recordingError}</span>
              <button onClick={() => setRecordingError(null)} className="text-red-700 font-bold ml-2">×</button>
            </div>
          )}

          {/* Modo de Gravação de Áudio Ativo */}
          {isRecording ? (
            <div className="flex items-center gap-3 bg-red-50/80 border border-red-200 rounded-full px-4 py-2 animate-in fade-in">
              <div className="flex items-center gap-2 flex-1">
                <span className="w-3 h-3 rounded-full bg-red-500 animate-ping" />
                <span className="text-xs font-semibold text-red-700">Gravando áudio:</span>
                <span className="text-xs font-mono font-bold text-red-800">{formatTime(recordingSeconds)}</span>
              </div>
              
              <button
                type="button"
                onClick={cancelAudioRecording}
                className="p-2 text-gray-500 hover:text-red-600 hover:bg-red-100 rounded-full transition-colors"
                title="Cancelar gravação"
              >
                <Trash2 size={18} />
              </button>

              <button
                type="button"
                onClick={stopAndSendAudio}
                disabled={sendMutation.isPending}
                className="bg-emerald-600 hover:bg-emerald-700 text-white p-2 rounded-full transition-colors flex items-center justify-center shadow-xs"
                title="Enviar áudio"
              >
                <Check size={18} />
              </button>
            </div>
          ) : (
            /* Barra Normal de Envio */
            <div className="flex items-center gap-2">
              {/* Input oculto de arquivo */}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*,video/*"
                onChange={handleFileSelect}
                className="hidden"
              />

              {/* Botão de Anexo (Fotos / Vídeos) */}
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={sendMutation.isPending}
                className="text-gray-500 hover:text-primary hover:bg-gray-100 p-2.5 rounded-full transition-colors"
                title="Anexar foto ou vídeo"
              >
                <Paperclip size={19} />
              </button>

              {/* Botão de Gravar Áudio */}
              <button
                type="button"
                onClick={startAudioRecording}
                disabled={sendMutation.isPending}
                className="text-gray-500 hover:text-red-500 hover:bg-red-50 p-2.5 rounded-full transition-colors"
                title="Gravar mensagem de áudio"
              >
                <Mic size={19} />
              </button>

              {/* Campo de Texto */}
              <input
                type="text"
                value={newMessage}
                onChange={(e) => setNewMessage(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    handleSendMessage();
                  }
                }}
                placeholder={selectedMedia ? "Adicione uma legenda opcional..." : "Digite uma mensagem..."}
                disabled={sendMutation.isPending}
                className="flex-1 bg-[#F5F4F9] border border-[#DDD6EB] text-[#1E1B2E] placeholder-[#948FA8] focus:bg-white focus:border-[#6B21A8] focus:ring-2 focus:ring-[#6B21A8]/20 rounded-full px-4 py-2 text-sm transition-all disabled:bg-gray-50"
              />

              {/* Botão de Envio */}
              <button 
                onClick={() => handleSendMessage()}
                disabled={(!newMessage.trim() && !selectedMedia) || sendMutation.isPending}
                className="bg-primary text-white p-2.5 rounded-full hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center justify-center min-w-[40px] min-h-[40px] shadow-sm"
                title="Enviar"
              >
                {sendMutation.isPending ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : (
                  <Send size={18} />
                )}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
