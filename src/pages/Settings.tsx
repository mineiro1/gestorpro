import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { getApiUrl } from '../lib/apiConfig';
import { sendAstraCallsMessage } from '../lib/whatsapp';
import { confirmDialog } from '../lib/feedbackBus';
import { 
  Settings as SettingsIcon, Save, Image, Building, Smartphone, Server, Bell, 
  CheckCircle2, AlertCircle, Send, Volume2, PhoneCall, Copy, Check, Play, Pause, 
  Download, Trash2, Clock, Phone, Mic, ShieldCheck, Activity, RefreshCw, User, Headphones,
  QrCode, ExternalLink, X
} from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { requestPushPermissions, sendTestPushNotification } from '../lib/pushNotifications';
import { getPersistentBusinessData, savePersistentBusinessData, DEFAULT_PIX_KEY, DEFAULT_PIX_RECEIVER } from '../lib/persistentBusinessData';
import NfseSettingsCard from '../components/NfseSettingsCard';

interface CallRecord {
  id: string;
  call_id: string;
  client_name: string;
  caller_name: string;
  duration: number;
  status: string;
  has_recording: boolean;
  recording_url: string;
  created_at: string;
}

export default function Settings() {
  const { userProfile, isAdmin } = useAuth();
  const [companyName, setCompanyName] = useState('');
  const [companyLogo, setCompanyLogo] = useState('');
  const [loading, setLoading] = useState(false);
  const [isSmsGateway, setIsSmsGateway] = useState(false);
  const [useSmsForReports, setUseSmsForReports] = useState(false);

  // PIX Company & Beneficiary state (Permanente e protegido contra apagamento)
  const [pixKey, setPixKey] = useState(DEFAULT_PIX_KEY);
  const [pixReceiverName, setPixReceiverName] = useState(DEFAULT_PIX_RECEIVER);
  const [pixKeyType, setPixKeyType] = useState('cnpj');
  const [autoAppendPix, setAutoAppendPix] = useState(true);

  // WhatsApp Provider Selection ('astracalls' | 'evolution' | 'meta' | 'manual')
  const [waProvider, setWaProvider] = useState<'astracalls' | 'evolution' | 'meta' | 'manual'>('astracalls');

  // AstraCalls Live Integration
  const [astracallsUrl, setAstracallsUrl] = useState('https://calls.rspiscinas.app.br');
  const [astracallsApiKey, setAstracallsApiKey] = useState('rs_piscinas_segredo_2026');
  const [astracallsSessionId, setAstracallsSessionId] = useState('757dd05190fdb99d166f4e1651fb4963');
  const [syncingAstraSession, setSyncingAstraSession] = useState(false);
  const [syncAstraMessage, setSyncAstraMessage] = useState<string | null>(null);
  const [wavoipDeviceId, setWavoipDeviceId] = useState('');
  const [copiedWebhook, setCopiedWebhook] = useState(false);

  // Evolution API
  const [evolutionApiUrl, setEvolutionApiUrl] = useState('');
  const [evolutionApiKey, setEvolutionApiKey] = useState('');
  const [evolutionInstanceName, setEvolutionInstanceName] = useState('');

  // Meta / WAME API
  const [metaToken, setMetaToken] = useState('');
  const [metaPhoneNumberId, setMetaPhoneNumberId] = useState('');
  const [metaServerUrl, setMetaServerUrl] = useState('https://graph.facebook.com/v19.0');

  // Push Notification state
  const [pushPermStatus, setPushPermStatus] = useState<string>('checking');
  const [fcmToken, setFcmToken] = useState<string | null>(null);
  const [testingPush, setTestingPush] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);

  // AstraCalls Live Integration & Call Recordings state
  const [astracallsStatus, setAstracallsStatus] = useState<{ online: boolean; session?: any; checking: boolean }>({ online: false, checking: true });
  const [evolutionStatus, setEvolutionStatus] = useState<{ online: boolean; state?: string; checking: boolean }>({ online: false, checking: false });
  const [isAstraReconnectOpen, setIsAstraReconnectOpen] = useState(false);
  const [astraPairLoading, setAstraPairLoading] = useState(false);
  const [astraPairResult, setAstraPairResult] = useState<string | null>(null);

  const [testWaPhone, setTestWaPhone] = useState('');
  const [testWaMsg, setTestWaMsg] = useState('🏊 Olá! Teste oficial do servidor AstraCalls da RS Piscinas.');
  const [sendingWaTest, setSendingWaTest] = useState(false);
  const [waTestResult, setWaTestResult] = useState<string | null>(null);

  // Phone Standardization state
  const [standardizingPhones, setStandardizingPhones] = useState(false);
  const [standardizeResult, setStandardizeResult] = useState<{ checked: number; updated: number; message: string } | null>(null);

  // Call Records & Audio Player state
  const [callRecords, setCallRecords] = useState<CallRecord[]>([]);
  const [loadingCalls, setLoadingCalls] = useState(false);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [playProgress, setPlayProgress] = useState(0);
  const [playSpeed, setPlaySpeed] = useState<number>(1);
  const audioIntervalRef = useRef<any>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const audioElementRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    if (userProfile?.whatsappSettings) {
      const s = userProfile.whatsappSettings as any;
      setCompanyName(s.companyName || '');
      setCompanyLogo(s.companyLogo || '');
      setUseSmsForReports(s.useSmsForReports || false);
      
      // Determine active provider - Prioritize explicit provider saved by the user
      if (s.provider) {
        setWaProvider(s.provider);
      } else if (s.useEvolutionApi) {
        setWaProvider('evolution');
      } else if (s.useMetaApi) {
        setWaProvider('meta');
      } else if (s.useAstraCalls || s.useAstracalls || s.wavoipEnabled || s.astracallsUrl || s.astracallsApiKey || s.wavoipApiKey) {
        setWaProvider('astracalls');
      } else {
        setWaProvider('manual');
      }

      // AstraCalls values
      setAstracallsUrl(s.astracallsUrl || s.wavoipApiUrl || 'https://calls.rspiscinas.app.br');
      setAstracallsApiKey(s.astracallsApiKey || s.wavoipApiKey || 'rs_piscinas_segredo_2026');
      const loadedAstraSession = (s.astracallsSessionId && s.astracallsSessionId !== '8090cca3add0b8eb3e41efb9eec363e4')
        ? s.astracallsSessionId
        : (s.sessionId && s.sessionId !== '8090cca3add0b8eb3e41efb9eec363e4' ? s.sessionId : '757dd05190fdb99d166f4e1651fb4963');
      setAstracallsSessionId(loadedAstraSession);
      setWavoipDeviceId(s.wavoipDeviceId || '');

      // Evolution API values
      setEvolutionApiUrl(s.evolutionApiUrl || '');
      setEvolutionApiKey(s.evolutionApiKey || '');
      setEvolutionInstanceName(s.evolutionInstanceName || '');

      // Meta API values
      setMetaToken(s.metaToken || '');
      setMetaPhoneNumberId(s.metaPhoneNumberId || '');
      setMetaServerUrl(s.metaServerUrl || 'https://graph.facebook.com/v19.0');

      // PIX values
      if (s.pixKey) setPixKey(s.pixKey);
      if (s.pixReceiverName) setPixReceiverName(s.pixReceiverName);
      if (s.pixKeyType) setPixKeyType(s.pixKeyType);
      if (s.autoAppendPix !== undefined) setAutoAppendPix(s.autoAppendPix);
    }

    // Carrega dados persistentes garantidos (reserva contra perda de dados)
    if (userProfile?.uid) {
      getPersistentBusinessData(userProfile.uid).then(biz => {
        if (biz.pixKey) setPixKey(biz.pixKey);
        if (biz.pixReceiverName) setPixReceiverName(biz.pixReceiverName);
        if (biz.pixKeyType) setPixKeyType(biz.pixKeyType);
        if (biz.autoAppendPix !== undefined) setAutoAppendPix(biz.autoAppendPix);
      });
    }

    // Load local SMS Gateway setting
    setIsSmsGateway(localStorage.getItem('isSmsGateway') === 'true');

    // Check Push status, AstraCalls status, Evolution status, and Call History
    checkPushStatus();
    checkAstraCallsStatus();
    checkEvolutionStatus();
    loadCallHistory();
  }, [userProfile]);

  const checkAstraCallsStatus = async () => {
    setAstracallsStatus(prev => ({ ...prev, checking: true }));
    try {
      // 1. Tentar via backend proxy
      try {
        const res = await fetch(getApiUrl('/api/astracalls/status'));
        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json')) {
          const data = await res.json();
          if (data && data.session) {
            const isConnected = data.session.state === 'open' || data.session.paired === true;
            if (data.session.id) {
              setAstracallsSessionId(data.session.id);
            }
            setAstracallsStatus({
              online: isConnected,
              session: data.session,
              checking: false
            });
            return;
          }
        }
      } catch (err) {}

      // 2. Fallback direto ao AstraCalls
      const directRes = await fetch('https://calls.rspiscinas.app.br/api/sessions', {
        headers: { 'X-Api-Key': 'rs_piscinas_segredo_2026' }
      });
      if (directRes.ok) {
        const dData = await directRes.json().catch(() => null);
        const sess = dData?.sessions?.find((s: any) => s.state === 'open' || s.paired) || dData?.sessions?.[0];
        const isConnected = sess && (sess.state === 'open' || sess.paired === true);
        if (sess?.id) {
          setAstracallsSessionId(sess.id);
        }
        setAstracallsStatus({
          online: !!isConnected,
          session: sess,
          checking: false
        });
      } else {
        setAstracallsStatus({ online: false, checking: false });
      }
    } catch (e) {
      setAstracallsStatus({ online: false, checking: false });
    }
  };

  const handleSyncAstraSession = async () => {
    setSyncingAstraSession(true);
    setSyncAstraMessage(null);
    try {
      let activeId = '';
      let activeSess: any = null;

      // 1. Tentar via backend sync endpoint
      try {
        const res = await fetch(getApiUrl('/api/astracalls/sync-session'), { method: 'POST' });
        if (res.ok) {
          const data = await res.json();
          if (data?.sessionId) {
            activeId = data.sessionId;
            activeSess = data.session;
          }
        }
      } catch (e) {}

      // 2. Fallback direto
      if (!activeId) {
        const directRes = await fetch('https://calls.rspiscinas.app.br/api/sessions', {
          headers: { 'X-Api-Key': astracallsApiKey || 'rs_piscinas_segredo_2026' }
        });
        if (directRes.ok) {
          const dData = await directRes.json();
          const found = dData?.sessions?.find((s: any) => s.state === 'open' || s.paired) || dData?.sessions?.[0];
          if (found?.id) {
            activeId = found.id;
            activeSess = found;
          }
        }
      }

      if (activeId) {
        setAstracallsSessionId(activeId);
        setAstracallsStatus({
          online: activeSess?.state === 'open' || activeSess?.paired === true,
          session: activeSess,
          checking: false
        });

        // Salva diretamente no banco Supabase para persistir imediatamente
        if (userProfile?.uid) {
          const { data: uRow } = await supabase.from('users').select('whatsapp_settings').eq('id', userProfile.uid).single();
          const current = (uRow?.whatsapp_settings || {}) as any;
          await supabase.from('users').update({
            whatsapp_settings: {
              ...current,
              astracallsSessionId: activeId,
              useAstracalls: true,
              useAstraCalls: true
            }
          }).eq('id', userProfile.uid);
        }

        setSyncAstraMessage(`Sessão sincronizada com sucesso! ID ativo: ${activeId}`);
      } else {
        setSyncAstraMessage('Nenhuma sessão aberta encontrada no AstraCalls. Verifique se o WhatsApp está conectado.');
      }
    } catch (err: any) {
      setSyncAstraMessage(`Erro ao sincronizar: ${err.message}`);
    } finally {
      setSyncingAstraSession(false);
      setTimeout(() => setSyncAstraMessage(null), 8000);
    }
  };

  const checkEvolutionStatus = async () => {
    setEvolutionStatus(prev => ({ ...prev, checking: true }));
    try {
      const targetUrl = evolutionApiUrl || 'https://pool-evolution-api-018.cloud.pageup.dev.br';
      const targetKey = evolutionApiKey || 'ef42eadca2ba52dd70ba5a721c32affd';
      const targetInst = evolutionInstanceName || 'gestorpro';
      const res = await fetch(getApiUrl(`/api/evolution/status?url=${encodeURIComponent(targetUrl)}&key=${encodeURIComponent(targetKey)}&instance=${encodeURIComponent(targetInst)}`));
      if (res.ok) {
        const data = await res.json();
        setEvolutionStatus({
          online: !!data.online,
          state: data.state || 'close',
          checking: false
        });
        return;
      }
    } catch (e) {}
    setEvolutionStatus({ online: false, state: 'error', checking: false });
  };

  const triggerAstraPair = async () => {
    setAstraPairLoading(true);
    setAstraPairResult(null);
    try {
      const res = await fetch(getApiUrl('/api/astracalls/pair'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: astracallsSessionId,
          url: astracallsUrl,
          apiKey: astracallsApiKey
        })
      });
      const data = await res.json().catch(() => ({}));
      if (data.success) {
        setAstraPairResult('Sessão iniciada! Você pode escanear o QR Code no painel do AstraCalls.');
        await checkAstraCallsStatus();
      } else {
        setAstraPairResult(`Falha ao iniciar pareamento: ${data.error || 'Erro desconhecido'}`);
      }
    } catch (err: any) {
      setAstraPairResult(`Erro de conexão: ${err.message}`);
    } finally {
      setAstraPairLoading(false);
    }
  };

  const loadCallHistory = async () => {
    setLoadingCalls(true);
    try {
      try {
        const res = await fetch(getApiUrl('/api/calls/history'));
        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json')) {
          const data = await res.json();
          if (data && data.logs) {
            setCallRecords(data.logs);
            setLoadingCalls(false);
            return;
          }
        }
      } catch (err) {}

      // Fallback via Supabase settings
      const { data: rows } = await supabase
        .from('settings')
        .select('id, monthlyprice, updated_at')
        .like('id', 'call_log_%')
        .order('updated_at', { ascending: false })
        .limit(50);

      if (rows && rows.length > 0) {
        const logs: CallRecord[] = rows.map((r: any) => ({
          id: r.id,
          call_id: r.id,
          client_name: 'Cliente RS Piscinas',
          caller_name: 'Colaborador',
          duration: Number(r.monthlyprice || 0),
          status: 'completed',
          has_recording: true,
          recording_url: 'https://calls.rspiscinas.app.br',
          created_at: r.updated_at
        }));
        setCallRecords(logs);
      }
    } catch (e) {
      console.warn('Erro ao carregar histórico de chamadas:', e);
    } finally {
      setLoadingCalls(false);
    }
  };

  const handleSendWaTest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testWaPhone) {
      alert('Por favor, digite o número do WhatsApp para teste com DDD (ex: 67992499469).');
      return;
    }
    setSendingWaTest(true);
    setWaTestResult(null);
    try {
      const activeSettings = {
        ...(userProfile?.whatsappSettings || {}),
        astracallsUrl,
        astracallsApiKey,
        astracallsSessionId,
        provider: 'astracalls',
        useAstracalls: true,
        useMetaApi: false,
        useEvolutionApi: false
      };
      const res = await sendAstraCallsMessage(testWaPhone, testWaMsg, activeSettings);
      if (res?.error) {
        throw new Error(res.error);
      }
      setWaTestResult('✅ Mensagem disparada com sucesso pelo AstraCalls! (ID: ' + (res?.id || res?.messageId || 'OK') + ')');
    } catch (err: any) {
      setWaTestResult('❌ ' + (err.message || 'Erro ao enviar mensagem'));
    } finally {
      setSendingWaTest(false);
    }
  };

  const handleStandardizePhones = async () => {
    const confirmed = await confirmDialog({
      title: 'Padronizar telefones',
      message: 'Deseja iniciar a padronização e formatação automática de todos os telefones de clientes no sistema?',
      confirmLabel: 'Padronizar agora',
    });
    if (!confirmed) return;
    setStandardizingPhones(true);
    setStandardizeResult(null);
    try {
      // 1. Tentar via backend
      try {
        const res = await fetch(getApiUrl('/api/admin/standardize-phones'), { method: 'POST' });
        if (res.ok) {
          const data = await res.json();
          setStandardizeResult({
            checked: data.totalChecked || 0,
            updated: data.updatedCount || 0,
            message: `Padronização concluída! ${data.totalChecked} contatos verificados e ${data.updatedCount} telefones formatados.`
          });
          return;
        }
      } catch (e) {}

      // 2. Fallback direto no Supabase
      const { data: clients } = await supabase.from('clients').select('id, name, phone');
      let updated = 0;
      for (const c of clients || []) {
        if (!c.phone) continue;
        let standardPhone = c.phone.trim();
        let needsUpdate = false;
        if (/^\d{10,13}$/.test(standardPhone)) {
          let num = standardPhone;
          if (num.startsWith('55') && (num.length === 12 || num.length === 13)) {
            num = num.substring(2);
          }
          if (num.length === 11) {
            standardPhone = `(${num.substring(0, 2)}) ${num.substring(2, 7)}-${num.substring(7)}`;
            needsUpdate = true;
          } else if (num.length === 10) {
            standardPhone = `(${num.substring(0, 2)}) ${num.substring(2, 6)}-${num.substring(6)}`;
            needsUpdate = true;
          }
        }
        if (needsUpdate && standardPhone !== c.phone) {
          await supabase.from('clients').update({ phone: standardPhone }).eq('id', c.id);
          updated++;
        }
      }
      setStandardizeResult({
        checked: clients?.length || 0,
        updated,
        message: `Padronização concluída! ${clients?.length || 0} contatos verificados e ${updated} telefones formatados.`
      });
    } catch (err: any) {
      alert('Erro ao padronizar telefones: ' + err.message);
    } finally {
      setStandardizingPhones(false);
    }
  };

  // Real Audio Playback for Call Recordings
  const togglePlayRecording = (record: CallRecord) => {
    if (playingId === record.id) {
      // Pause
      if (audioElementRef.current) {
        audioElementRef.current.pause();
      }
      if (audioIntervalRef.current) clearInterval(audioIntervalRef.current);
      setPlayingId(null);
      return;
    }

    // Stop any previous audio
    if (audioElementRef.current) {
      audioElementRef.current.pause();
      audioElementRef.current.currentTime = 0;
    }
    if (audioIntervalRef.current) clearInterval(audioIntervalRef.current);

    setPlayingId(record.id);
    setPlayProgress(0);

    const hasRealAudioUrl = record.recording_url && (record.recording_url.startsWith('http://') || record.recording_url.startsWith('https://') || record.recording_url.startsWith('/'));

    if (hasRealAudioUrl) {
      try {
        const audio = new Audio(record.recording_url);
        audioElementRef.current = audio;
        audio.playbackRate = playSpeed;

        audio.ontimeupdate = () => {
          if (audio.duration && !isNaN(audio.duration)) {
            const pct = Math.min(100, Math.round((audio.currentTime / audio.duration) * 100));
            setPlayProgress(pct);
          }
        };

        audio.onended = () => {
          setPlayingId(null);
          setPlayProgress(0);
        };

        audio.onerror = () => {
          console.warn('[Audio Player] Erro ao carregar arquivo de áudio remoto');
        };

        audio.play().catch((err) => {
          console.warn('[Audio Player] Falha no auto-play:', err);
        });
        return;
      } catch (err) {
        console.warn('[Audio Player] Exceção:', err);
      }
    }

    // Fallback simulation timer if offline or legacy log without audio file
    const totalSecs = Math.max(record.duration || 30, 5);
    const intervalMs = (totalSecs * 1000) / 100;

    audioIntervalRef.current = setInterval(() => {
      setPlayProgress((prev) => {
        if (prev >= 100) {
          clearInterval(audioIntervalRef.current);
          setPlayingId(null);
          return 0;
        }
        return prev + 1;
      });
    }, intervalMs / playSpeed);
  };

  const handleDeleteCall = async (id: string) => {
    const confirmed = await confirmDialog({
      title: 'Excluir gravação',
      message: 'Deseja realmente excluir este registro de gravação?',
      confirmLabel: 'Excluir gravação',
      tone: 'danger',
    });
    if (!confirmed) return;
    try {
      // 1. Atualização otimista imediata na interface
      setCallRecords(prev => prev.filter(r => r.id !== id));

      // 2. Exclusão permanente direta na tabela settings do Supabase (onde call_log_* fica salvo)
      await supabase.from('settings').delete().eq('id', id);

      // 3. Exclusão via API backend com endpoint absoluto
      await fetch(getApiUrl(`/api/calls/log/${id}`), { method: 'DELETE' }).catch(() => {});
    } catch (e) {
      console.warn('Erro ao excluir registro de chamada:', e);
    }
  };

  const formatSecs = (secs: number) => {
    const m = Math.floor(secs / 60).toString().padStart(2, '0');
    const s = (secs % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  };

  const checkPushStatus = async () => {
    const token = localStorage.getItem('fcm_token') || (userProfile as any)?.fcm_token;
    setFcmToken(token || null);

    if (Capacitor.isNativePlatform()) {
      try {
        const { PushNotifications } = await import('@capacitor/push-notifications');
        const perm = await PushNotifications.checkPermissions();
        setPushPermStatus(perm.receive);
      } catch (e) {
        setPushPermStatus('unknown');
      }
    } else {
      if (typeof Notification !== 'undefined') {
        setPushPermStatus(Notification.permission);
      } else {
        setPushPermStatus('unsupported');
      }
    }
  };

  const handleRequestPushPerm = async () => {
    const res = await requestPushPermissions();
    setPushPermStatus(res);
    await checkPushStatus();
    alert(res === 'granted' ? 'Permissões de notificação push ativadas com sucesso!' : 'Permissão não concedida.');
  };

  const handleTestPush = async () => {
    if (!userProfile?.uid) return;
    setTestingPush(true);
    setTestResult(null);
    try {
      // Also play local sound to confirm
      try {
        const audio = new Audio('/notificacao.mp3');
        audio.play().catch(() => {});
      } catch (e) {}

      const res = await sendTestPushNotification(userProfile.uid);
      if (res.success) {
        setTestResult('Alerta enviado com sucesso! Verifique a barra de notificações do seu celular.');
      } else {
        setTestResult('Alerta disparado no servidor: ' + (res.message || 'Verifique se as notificações do app estão liberadas nas configurações do aparelho.'));
      }
    } catch (e: any) {
      setTestResult('Erro ao enviar teste: ' + e.message);
    } finally {
      setTestingPush(false);
    }
  };

  const toggleSmsGateway = () => {
    const newValue = !isSmsGateway;
    setIsSmsGateway(newValue);
    localStorage.setItem('isSmsGateway', String(newValue));
    if (newValue) {
      alert('ATENÇÃO: Este aparelho agora é o Servidor de SMS Oficial.\nEle processará silenciosamente todos os envios de SMS solicitados por qualquer colaborador.');
    }
  };

  const handleTestSms = async () => {
    const targetAdminId = isAdmin ? userProfile?.uid : userProfile?.adminId;
    if (!targetAdminId) return;
    
    const testPhone = prompt('Digite o número do celular com DDD para testar o envio de SMS (ex: 11999999999):');
    if (!testPhone) return;

    try {
      const { error } = await supabase.from('sms_queue').insert({
        admin_id: targetAdminId,
        phone_number: testPhone.replace(/\D/g, ''),
        message: 'GestãoPro: Este é um teste do Motor de Envio de SMS! Se você recebeu isso, o servidor está funcionando.'
      });
      if (error) throw error;
      alert('Teste enviado para a fila! Verifique o painel do Supabase ou aguarde o celular mestre fazer o disparo.');
    } catch (err: any) {
      alert('Erro ao enviar teste para a fila: ' + err.message);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin || !userProfile?.uid) return;
    
    setLoading(true);
    try {
      // 1. Busca os dados mais recentes diretamente do banco para evitar perda de dados por concorrência ou cache defasado
      const { data: liveUserRow } = await supabase
        .from('users')
        .select('whatsapp_settings')
        .eq('id', userProfile.uid)
        .maybeSingle();

      const currentLive = (liveUserRow?.whatsapp_settings || {}) as any;
      const localCurrent = (userProfile.whatsappSettings || {}) as any;

      // Preserva explicitamente avisos fixos de clientes e cadastros periféricos
      const preservedSecurityNotes = currentLive.client_security_notes || localCurrent.client_security_notes || {};
      const preservedDevices = currentLive.devices || localCurrent.devices || [];
      const preservedStores = currentLive.partnerStores || localCurrent.partnerStores || [];
      const preservedTechs = currentLive.partnerTechnicians || localCurrent.partnerTechnicians || [];

      // Chave PIX e Beneficiário com fallback garantido aos padrões oficiais
      const effectivePixKey = (pixKey || '').trim() || currentLive.pixKey || localCurrent.pixKey || DEFAULT_PIX_KEY;
      const effectivePixReceiver = (pixReceiverName || '').trim() || currentLive.pixReceiverName || localCurrent.pixReceiverName || DEFAULT_PIX_RECEIVER;

      const newSettings = {
        ...currentLive,
        ...localCurrent,
        companyName,
        companyLogo,
        useSmsForReports,
        pixKey: effectivePixKey,
        pixReceiverName: effectivePixReceiver,
        pixKeyType,
        autoAppendPix,
        client_security_notes: preservedSecurityNotes,
        devices: preservedDevices,
        partnerStores: preservedStores,
        partnerTechnicians: preservedTechs,
        // Provider Selection
        provider: waProvider,
        useAstraCalls: waProvider === 'astracalls',
        useAstracalls: waProvider === 'astracalls',
        useEvolutionApi: waProvider === 'evolution',
        useMetaApi: waProvider === 'meta',
        // AstraCalls Parameters
        astracallsUrl,
        astracallsApiKey,
        astracallsSessionId,
        wavoipEnabled: waProvider === 'astracalls',
        wavoipDeviceId,
        wavoipApiKey: astracallsApiKey,
        wavoipApiUrl: astracallsUrl,
        // Evolution Parameters
        evolutionApiUrl,
        evolutionApiKey,
        evolutionInstanceName,
        // Meta Parameters
        metaToken,
        metaPhoneNumberId,
        metaServerUrl
      };
      
      const { error } = await supabase.from('users').update({
        whatsapp_settings: newSettings
      }).eq('id', userProfile.uid);
      
      if (error) throw error;

      // 2. Grava backup permanente em camada dupla (tabela settings + localStorage) para blindagem total contra apagamento
      await savePersistentBusinessData(userProfile.uid, {
        pixKey: effectivePixKey,
        pixReceiverName: effectivePixReceiver,
        pixKeyType,
        autoAppendPix,
        client_security_notes: preservedSecurityNotes
      });

      if (userProfile) {
        userProfile.whatsappSettings = newSettings as any;
      }
      
      alert('Configurações salvas com sucesso! A chave PIX e os avisos fixos estão preservados permanentemente.');
    } catch (error: any) {
      console.error(error);
      alert('Erro ao salvar as configurações: ' + error.message);
    } finally {
      setLoading(false);
    }
  };

  if (!isAdmin) {
    return <div className="p-8">Acesso negado. Apenas administradores podem acessar esta página.</div>;
  }

  return (
    <div className="max-w-5xl mx-auto pb-12 space-y-6">
      <div className="rs-card overflow-hidden">
        <div className="h-1.5 bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />
        <div className="p-5 sm:p-6 flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shadow-xs shrink-0">
            <SettingsIcon size={22} />
          </div>
          <div>
            <h1 className="text-xl sm:text-2xl font-bold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight">Configurações do Sistema</h1>
            <p className="text-sm text-[#6B6782] dark:text-[#A39AB8]">Gerencie a identidade visual, integrações de WhatsApp, gravações e notificações da RS Piscinas.</p>
          </div>
        </div>
      </div>

      <div className="rs-card overflow-hidden">
        <div className="p-6 border-b border-[#EFEBF7] dark:border-[#2C2540] bg-[#FAF9FC] dark:bg-[#1E192B]">
          <h2 className="text-lg font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">Personalização da Marca</h2>
          <p className="text-sm text-[#6B6782] dark:text-[#A39AB8] mt-0.5">
            Personalize como a sua empresa aparece no painel dos seus clientes.
          </p>
        </div>
        
        <form onSubmit={handleSave} className="p-6 space-y-6">
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-[#1E1B2E] mb-1 flex items-center">
                <Building size={16} className="mr-2 text-[#6B21A8]" />
                Nome da Empresa
              </label>
              <input
                type="text"
                value={companyName}
                onChange={(e) => setCompanyName(e.target.value)}
                className="w-full p-3 border border-[#DDD6EB] rounded-lg focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none transition-all"
                placeholder="Ex: RS Piscinas"
              />
              <p className="text-xs text-[#6B6782] mt-1">
                Este nome aparecerá no cabeçalho do sistema e no portal do cliente.
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1 flex items-center">
                <Image size={16} className="mr-2" />
                URL da Logo
              </label>
              <input
                type="text"
                value={companyLogo}
                onChange={(e) => setCompanyLogo(e.target.value)}
                className="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary focus:border-transparent outline-none transition-all"
                placeholder="Ex: https://meusite.com/logo.png"
              />
              <p className="text-xs text-gray-500 mt-1">
                Cole o link (URL) de uma imagem. Ela será redimensionada automaticamente para caber no menu.
              </p>
            </div>
          </div>
          
          {companyLogo && (
            <div className="mt-4 p-4 bg-gray-50 rounded-lg border border-gray-200">
              <p className="text-sm font-medium text-gray-700 mb-2">Pré-visualização da Logo:</p>
              <div className="flex items-center space-x-2 bg-primary p-2 rounded-lg inline-flex">
                <img 
                  key={companyLogo}
                  src={companyLogo} 
                  alt="Preview" 
                  className="w-8 h-8 object-contain"
                  onError={(e) => { e.currentTarget.style.display = 'none'; }}
                />
                {companyName && (
                  <span className="text-lg font-bold text-white">{companyName}</span>
                )}
              </div>
            </div>
          )}

          {/* Global Setting: Use SMS for Reports */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between bg-white p-4 rounded-xl border border-gray-200 shadow-sm mt-6 mb-4">
            <div className="mb-4 sm:mb-0 pr-4">
              <h3 className="font-bold text-gray-900 flex items-center">
                Enviar Relatórios de Atendimento via SMS
              </h3>
              <p className="text-sm text-gray-600 mt-1">
                Se ativado, os relatórios de atendimento serão enviados por SMS. (Aplica-se a todos os colaboradores).
              </p>
            </div>
            
            <button
              type="button"
              onClick={() => setUseSmsForReports(!useSmsForReports)}
              className={`relative inline-flex h-8 w-14 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-600 focus-visible:ring-white/75 ${
                useSmsForReports ? 'bg-indigo-600' : 'bg-gray-300'
              }`}
            >
              <span className="sr-only">Usar SMS para relatórios</span>
              <span
                aria-hidden="true"
                className={`pointer-events-none inline-block h-7 w-7 transform rounded-full bg-white shadow-lg ring-0 transition duration-200 ease-in-out ${
                  useSmsForReports ? 'translate-x-6' : 'translate-x-0'
                }`}
              />
            </button>
          </div>

          {/* Dados Oficiais da Chave PIX e Beneficiário */}
          <div className="mt-6 p-5 bg-gradient-to-br from-emerald-50/60 to-white rounded-xl border border-emerald-200 shadow-sm space-y-4">
            <div className="flex items-center justify-between border-b border-emerald-100 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-emerald-600 text-white flex items-center justify-center font-bold text-xs shadow-sm">
                  PIX
                </div>
                <div>
                  <h3 className="font-bold text-gray-900 text-sm">Chave PIX da Empresa & Beneficiário</h3>
                  <p className="text-xs text-gray-500">
                    Dados permanentes anexados automaticamente nas cobranças, recibos e mensagens enviadas aos clientes.
                  </p>
                </div>
              </div>
              <span className="text-[11px] px-2 py-0.5 rounded font-semibold bg-emerald-100 text-emerald-800 border border-emerald-200">
                Proteção Permanente
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  Tipo de Chave
                </label>
                <select
                  value={pixKeyType}
                  onChange={(e) => setPixKeyType(e.target.value)}
                  className="w-full p-2.5 bg-white border border-gray-300 rounded-lg text-xs outline-none focus:ring-2 focus:ring-emerald-500"
                >
                  <option value="cnpj">CNPJ</option>
                  <option value="cpf">CPF</option>
                  <option value="phone">Telefone</option>
                  <option value="email">E-mail</option>
                  <option value="random">Chave Aleatória</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  Chave PIX Oficial
                </label>
                <input
                  type="text"
                  value={pixKey}
                  onChange={(e) => setPixKey(e.target.value)}
                  placeholder="37666108000128"
                  className="w-full p-2.5 bg-white border border-gray-300 rounded-lg text-xs font-mono font-medium outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  Nome do Beneficiário / Titular
                </label>
                <input
                  type="text"
                  value={pixReceiverName}
                  onChange={(e) => setPixReceiverName(e.target.value)}
                  placeholder="Renivaldo Servin dos Santos Ltda "
                  className="w-full p-2.5 bg-white border border-gray-300 rounded-lg text-xs font-medium outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>
            </div>

            <div className="flex items-center justify-between pt-2">
              <label className="text-xs text-gray-700 font-medium flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoAppendPix}
                  onChange={(e) => setAutoAppendPix(e.target.checked)}
                  className="w-4 h-4 text-emerald-600 rounded border-gray-300 focus:ring-emerald-500"
                />
                Anexar automaticamente a chave PIX e beneficiário no final dos lembretes e mensagens de cobrança
              </label>
            </div>
          </div>

          <div className="pt-4 border-t border-gray-100">
            <button
              type="submit"
              disabled={loading}
              className="flex items-center px-6 py-3 bg-primary text-white rounded-lg hover:bg-primary-dark transition-colors font-medium disabled:opacity-50"
            >
              <Save size={20} className="mr-2" />
              {loading ? 'Salvando...' : 'Salvar Configurações'}
            </button>
          </div>
        </form>
      </div>

      {/* Emissão de NFS-e Nacional (API Direta do Governo + Cofre Certificado A1) */}
      <NfseSettingsCard />

      {/* Configurações Globais de WhatsApp & Provedor de Mensagens (AstraCalls, Evolution, Meta) */}
      <div className="mt-8 bg-white rounded-xl shadow-md overflow-hidden border-2 border-emerald-500/30">
        <div className="p-6 border-b border-gray-100 bg-gradient-to-r from-emerald-50 to-teal-50/40 flex flex-col sm:flex-row justify-between sm:items-center gap-4">
          <div>
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shadow-md shadow-emerald-500/20">
                <PhoneCall size={22} />
              </div>
              <div>
                <h2 className="text-xl font-bold text-gray-900 flex items-center gap-2">
                  Configurações do WhatsApp & AstraCalls
                  <span className="text-xs px-2.5 py-0.5 rounded-full font-semibold bg-emerald-100 text-emerald-800 border border-emerald-300">
                    {waProvider === 'astracalls' ? 'AstraCalls Ativo' : (waProvider === 'evolution' ? 'Evolution API Ativa' : (waProvider === 'meta' ? 'Meta Cloud API Ativa' : 'Link Direto'))}
                  </span>
                </h2>
                <p className="text-sm text-[#6B6782] mt-0.5">
                  Selecione e configure o motor responsável por enviar relatórios de rotas, cobranças, produtos e mensagens na RS Piscinas.
                </p>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {waProvider === 'evolution' && (
              <>
                <button
                  type="button"
                  onClick={checkEvolutionStatus}
                  disabled={evolutionStatus.checking}
                  className="px-3 py-1.5 bg-white border border-[#D8D0E8] text-[#5B21B6] hover:bg-[#F5F0FF] rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors"
                >
                  <RefreshCw size={14} className={evolutionStatus.checking ? 'animate-spin text-[#6B21A8]' : ''} />
                  Testar Conexão
                </button>
                <div className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow-sm border ${
                  evolutionStatus.online 
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200' 
                    : 'bg-amber-50 text-amber-700 border-amber-200'
                }`}>
                  <span className={`w-2 h-2 rounded-full ${evolutionStatus.online ? 'bg-emerald-500 animate-pulse' : 'bg-amber-500'}`} />
                  {evolutionStatus.checking ? 'Verificando...' : (evolutionStatus.online ? 'Evolution Online (Conectado)' : 'Evolution Desconectado')}
                </div>
              </>
            )}

            {waProvider === 'astracalls' && (
              <>
                <button
                  type="button"
                  onClick={() => setIsAstraReconnectOpen(true)}
                  className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow-sm transition-colors"
                >
                  <QrCode size={14} />
                  Reconectar / QR Code
                </button>
                <button
                  type="button"
                  onClick={checkAstraCallsStatus}
                  disabled={astracallsStatus.checking}
                  className="px-3 py-1.5 bg-white border border-gray-200 text-gray-700 hover:bg-gray-50 rounded-lg text-xs font-medium flex items-center gap-1.5 shadow-sm transition-colors"
                >
                  <RefreshCw size={14} className={astracallsStatus.checking ? 'animate-spin text-emerald-600' : ''} />
                  Testar Conexão
                </button>
                <div className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow-sm border ${
                  astracallsStatus.online 
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200' 
                    : 'bg-amber-50 text-amber-700 border-amber-200'
                }`}>
                  <span className={`w-2 h-2 rounded-full ${astracallsStatus.online ? 'bg-emerald-500 animate-pulse' : 'bg-amber-500'}`} />
                  {astracallsStatus.checking ? 'Verificando...' : (astracallsStatus.online ? 'Online (Conectado)' : 'Desconectado')}
                </div>
              </>
            )}
          </div>
        </div>

        <div className="p-6 space-y-6">
          {/* Provedor Selector */}
          <div>
            <label className="block text-sm font-bold text-gray-800 mb-3">
              Selecione o Provedor Padrão para Envios do WhatsApp:
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
              {/* Option: AstraCalls */}
              <button
                type="button"
                onClick={() => setWaProvider('astracalls')}
                className={`p-4 rounded-xl border text-left transition-all ${
                  waProvider === 'astracalls'
                    ? 'border-emerald-500 bg-emerald-50/70 ring-2 ring-emerald-500/20 shadow-sm'
                    : 'border-gray-200 bg-white hover:border-gray-300'
                }`}
              >
                <div className="flex items-center justify-between mb-1.5">
                  <span className="font-bold text-sm text-gray-900">AstraCalls</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded font-semibold bg-emerald-100 text-emerald-800">Oficial</span>
                </div>
                <p className="text-xs text-gray-600">
                  VoIP integrado, gravação de chamadas e envio automático de mensagens.
                </p>
              </button>

              {/* Option: Evolution API */}
              <button
                type="button"
                onClick={() => setWaProvider('evolution')}
                className={`p-4 rounded-xl border text-left transition-all ${
                  waProvider === 'evolution'
                    ? 'border-emerald-500 bg-emerald-50/70 ring-2 ring-emerald-500/20 shadow-sm'
                    : 'border-gray-200 bg-white hover:border-gray-300'
                }`}
              >
                <div className="flex items-center justify-between mb-1.5">
                  <span className="font-bold text-sm text-gray-900">Evolution API</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded font-semibold bg-blue-100 text-blue-800">QR Code</span>
                </div>
                <p className="text-xs text-gray-600">
                  Conexão via QR Code com seu WhatsApp pessoal ou da empresa.
                </p>
              </button>

              {/* Option: Meta Cloud API */}
              <button
                type="button"
                onClick={() => setWaProvider('meta')}
                className={`p-4 rounded-xl border text-left transition-all ${
                  waProvider === 'meta'
                    ? 'border-emerald-500 bg-emerald-50/70 ring-2 ring-emerald-500/20 shadow-sm'
                    : 'border-gray-200 bg-white hover:border-gray-300'
                }`}
              >
                <div className="flex items-center justify-between mb-1.5">
                  <span className="font-bold text-sm text-gray-900">Meta Cloud API</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded font-semibold bg-purple-100 text-purple-800">Oficial</span>
                </div>
                <p className="text-xs text-gray-600">
                  API Oficial da Meta (WAME / WhatsApp Business Platform).
                </p>
              </button>

              {/* Option: Manual Web Link */}
              <button
                type="button"
                onClick={() => setWaProvider('manual')}
                className={`p-4 rounded-xl border text-left transition-all ${
                  waProvider === 'manual'
                    ? 'border-emerald-500 bg-emerald-50/70 ring-2 ring-emerald-500/20 shadow-sm'
                    : 'border-gray-200 bg-white hover:border-gray-300'
                }`}
              >
                <div className="flex items-center justify-between mb-1.5">
                  <span className="font-bold text-sm text-gray-900">Link Direto</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded font-semibold bg-gray-100 text-gray-700">Manual</span>
                </div>
                <p className="text-xs text-gray-600">
                  Abre o app do WhatsApp ou WhatsApp Web diretamente.
                </p>
              </button>
            </div>
          </div>

          {/* Form Fields - AstraCalls */}
          {waProvider === 'astracalls' && (
            <div className="p-5 bg-emerald-50/40 rounded-xl border border-emerald-200 space-y-4">
              <h3 className="font-bold text-gray-900 text-sm flex items-center gap-2">
                <ShieldCheck size={16} className="text-emerald-600" />
                Parâmetros do Servidor AstraCalls:
              </h3>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">URL do Servidor AstraCalls</label>
                  <input
                    type="text"
                    value={astracallsUrl}
                    onChange={(e) => setAstracallsUrl(e.target.value)}
                    placeholder="https://calls.rspiscinas.app.br"
                    className="w-full p-2.5 bg-white border border-gray-300 rounded-lg text-xs font-mono outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Chave de API / Segredo</label>
                  <input
                    type="password"
                    value={astracallsApiKey}
                    onChange={(e) => setAstracallsApiKey(e.target.value)}
                    placeholder="rs_piscinas_segredo_2026"
                    className="w-full p-2.5 bg-white border border-gray-300 rounded-lg text-xs font-mono outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-xs font-semibold text-gray-700">ID da Sessão WhatsApp (Session ID)</label>
                    <button
                      type="button"
                      onClick={handleSyncAstraSession}
                      disabled={syncingAstraSession}
                      className="text-[11px] text-emerald-700 hover:text-emerald-800 font-bold flex items-center gap-1 cursor-pointer hover:underline disabled:opacity-50"
                    >
                      <RefreshCw size={12} className={syncingAstraSession ? "animate-spin" : ""} />
                      {syncingAstraSession ? "Detectando..." : "Sincronizar Sessão"}
                    </button>
                  </div>
                  <input
                    type="text"
                    value={astracallsSessionId}
                    onChange={(e) => setAstracallsSessionId(e.target.value)}
                    placeholder="757dd05190fdb99d166f4e1651fb4963"
                    className="w-full p-2.5 bg-white border border-gray-300 rounded-lg text-xs font-mono outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                  {syncAstraMessage && (
                    <p className="mt-1 text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-md">
                      {syncAstraMessage}
                    </p>
                  )}
                </div>
              </div>

              {/* Status & Session Card */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2">
                <div className="p-3 bg-white rounded-lg border border-gray-200">
                  <span className="text-[11px] font-semibold text-gray-500 uppercase tracking-wider block mb-0.5">Servidor Conectado</span>
                  <p className="text-xs font-bold text-gray-900 font-mono truncate">{astracallsUrl}</p>
                </div>
                <div className="p-3 bg-white rounded-lg border border-gray-200">
                  <span className="text-[11px] font-semibold text-gray-500 uppercase tracking-wider block mb-0.5">Sessão Ativa</span>
                  <p className="text-xs font-bold text-emerald-700 font-mono truncate">
                    {astracallsStatus.session?.name || 'WhatsApp Principal'} {astracallsStatus.session?.jid ? `(${astracallsStatus.session.jid.split('@')[0]})` : ''}
                  </p>
                </div>
                <div className="p-3 bg-white rounded-lg border border-[#E6E2F0]">
                  <span className="text-[11px] font-semibold text-[#6B6782] uppercase tracking-wider block mb-0.5">Gravação VoIP</span>
                  <p className="text-xs font-bold text-[#6B21A8] flex items-center gap-1">
                    <Mic size={14} className="text-[#6B21A8]" />
                    Automática Ativa
                  </p>
                </div>
              </div>

              {!astracallsStatus.online && (
                <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
                  <div className="flex items-center gap-2.5">
                    <AlertCircle size={20} className="text-amber-600 shrink-0" />
                    <div>
                      <p className="text-xs text-amber-900 font-bold">
                        WhatsApp Desconectado no AstraCalls ({astracallsStatus.session?.state || 'logged_out'})
                      </p>
                      <p className="text-[11px] text-amber-700">
                        Para reativar os envios pelo AstraCalls, clique em Reconectar para iniciar o pareamento por QR Code.
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setIsAstraReconnectOpen(true)}
                      className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-lg shadow-sm transition-colors flex items-center gap-1.5"
                    >
                      <QrCode size={14} />
                      Reconectar / QR Code
                    </button>
                    <a
                      href="https://calls.rspiscinas.app.br"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3 py-1.5 bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 text-xs font-medium rounded-lg shadow-sm transition-colors flex items-center gap-1"
                    >
                      <ExternalLink size={13} />
                      Painel Web
                    </a>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Form Fields - Evolution API */}
          {waProvider === 'evolution' && (
            <div className="p-5 bg-[#F5F0FF] rounded-xl border border-[#DDD6EB] space-y-4">
              <h3 className="font-bold text-[#2E0B5C] text-sm flex items-center gap-2">
                <Server size={16} className="text-[#6B21A8]" />
                Parâmetros da Evolution API:
              </h3>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">URL da Evolution API</label>
                  <input
                    type="text"
                    value={evolutionApiUrl}
                    onChange={(e) => setEvolutionApiUrl(e.target.value)}
                    placeholder="https://pool-evolution-api-018.cloud.pageup.dev.br"
                    className="w-full p-2.5 bg-white border border-[#DDD6EB] rounded-lg text-xs font-mono outline-none focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">Chave Global da API (API Key)</label>
                  <input
                    type="password"
                    value={evolutionApiKey}
                    onChange={(e) => setEvolutionApiKey(e.target.value)}
                    placeholder="Sua chave da Evolution"
                    className="w-full p-2.5 bg-white border border-[#DDD6EB] rounded-lg text-xs font-mono outline-none focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">Nome da Instância</label>
                  <input
                    type="text"
                    value={evolutionInstanceName}
                    onChange={(e) => setEvolutionInstanceName(e.target.value)}
                    placeholder="Ex: rspiscinas"
                    className="w-full p-2.5 bg-white border border-[#DDD6EB] rounded-lg text-xs font-mono outline-none focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8]"
                  />
                </div>
              </div>

              {/* Status & Session Card */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2">
                <div className="p-3 bg-white rounded-lg border border-[#E6E2F0]">
                  <span className="text-[11px] font-semibold text-[#6B6782] uppercase tracking-wider block mb-0.5">Servidor Evolution</span>
                  <p className="text-xs font-bold text-[#1E1B2E] font-mono truncate">{evolutionApiUrl || 'https://pool-evolution-api-018.cloud.pageup.dev.br'}</p>
                </div>
                <div className="p-3 bg-white rounded-lg border border-[#E6E2F0]">
                  <span className="text-[11px] font-semibold text-[#6B6782] uppercase tracking-wider block mb-0.5">Instância Conectada</span>
                  <p className="text-xs font-bold text-[#6B21A8] font-mono truncate">{evolutionInstanceName || 'gestorpro'}</p>
                </div>
                <div className="p-3 bg-white rounded-lg border border-[#E6E2F0]">
                  <span className="text-[11px] font-semibold text-[#6B6782] uppercase tracking-wider block mb-0.5">Status de Envio</span>
                  <p className="text-xs font-bold flex items-center gap-1.5 text-emerald-700">
                    <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                    {evolutionStatus.online ? 'Online (Pronto para Envios)' : (evolutionStatus.state === 'error' ? 'Erro na Verificação' : 'Verificando...')}
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Form Fields - Meta Cloud API */}
          {waProvider === 'meta' && (
            <div className="p-5 bg-purple-50/40 rounded-xl border border-purple-200 space-y-4">
              <h3 className="font-bold text-gray-900 text-sm flex items-center gap-2">
                <Building size={16} className="text-purple-600" />
                Parâmetros da Meta / WAME API:
              </h3>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Token de Acesso Permanente</label>
                  <input
                    type="password"
                    value={metaToken}
                    onChange={(e) => setMetaToken(e.target.value)}
                    placeholder="EAAB..."
                    className="w-full p-2.5 bg-white border border-gray-300 rounded-lg text-xs font-mono outline-none focus:ring-2 focus:ring-purple-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Phone Number ID</label>
                  <input
                    type="text"
                    value={metaPhoneNumberId}
                    onChange={(e) => setMetaPhoneNumberId(e.target.value)}
                    placeholder="Ex: 1049283749283"
                    className="w-full p-2.5 bg-white border border-gray-300 rounded-lg text-xs font-mono outline-none focus:ring-2 focus:ring-purple-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">URL da Graph API / WAME</label>
                  <input
                    type="text"
                    value={metaServerUrl}
                    onChange={(e) => setMetaServerUrl(e.target.value)}
                    placeholder="https://graph.facebook.com/v19.0"
                    className="w-full p-2.5 bg-white border border-gray-300 rounded-lg text-xs font-mono outline-none focus:ring-2 focus:ring-purple-500"
                  />
                </div>
              </div>
            </div>
          )}

          {/* Test WhatsApp Message */}
          <div className="p-5 bg-gradient-to-br from-emerald-50/60 to-white rounded-xl border border-emerald-100">
            <h3 className="text-sm font-bold text-gray-900 flex items-center gap-2 mb-2">
              <Send size={16} className="text-emerald-600" />
              Disparar Mensagem de Teste no WhatsApp
            </h3>
            <p className="text-xs text-gray-600 mb-4">
              Envie uma mensagem instantânea para qualquer número para validar as credenciais e status de entrega.
            </p>

            <form onSubmit={handleSendWaTest} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-1">
                  <label className="block text-xs font-medium text-gray-700 mb-1">Número com DDD</label>
                  <input
                    type="text"
                    value={testWaPhone}
                    onChange={(e) => setTestWaPhone(e.target.value)}
                    placeholder="Ex: 67992499469"
                    className="w-full p-2.5 bg-white border border-gray-300 rounded-lg text-xs font-mono outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-gray-700 mb-1">Texto da Mensagem</label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={testWaMsg}
                      onChange={(e) => setTestWaMsg(e.target.value)}
                      placeholder="Mensagem de teste"
                      className="flex-1 p-2.5 bg-white border border-gray-300 rounded-lg text-xs outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                    <button
                      type="submit"
                      disabled={sendingWaTest}
                      className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow-sm transition-colors disabled:opacity-50 shrink-0"
                    >
                      <Send size={14} />
                      {sendingWaTest ? 'Enviando...' : 'Enviar Teste'}
                    </button>
                  </div>
                </div>
              </div>

              {waTestResult && (
                <div className={`p-3 rounded-lg text-xs font-medium ${
                  waTestResult.includes('✅') ? 'bg-emerald-100 text-emerald-900 border border-emerald-200' : 'bg-amber-100 text-amber-900 border border-amber-200'
                }`}>
                  {waTestResult}
                </div>
              )}
            </form>
          </div>

          {/* Automatic Phone Standardization Tool */}
          <div className="p-5 bg-gradient-to-br from-indigo-50/70 to-white rounded-xl border border-indigo-200 shadow-sm">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h3 className="text-sm font-bold text-gray-900 flex items-center gap-2">
                  <span className="text-indigo-600">⚡</span>
                  Padronização Automática de Telefones para AstraCalls
                </h3>
                <p className="text-xs text-gray-600 mt-1 max-w-2xl">
                  <strong>Conversão em tempo real ativa:</strong> O sistema converte automaticamente qualquer número digitado no cadastro para o formato exigido pelo AstraCalls (<code className="bg-indigo-100/70 px-1.5 py-0.5 rounded text-indigo-800 font-mono text-[11px]">55 + DDD + 8 dígitos</code>) durante os disparos e chamadas VoIP.
                </p>
                <p className="text-xs text-indigo-700 mt-1.5 font-medium">
                  💡 Você também pode formatar visualmente todos os clientes já cadastrados na base de dados com um clique.
                </p>
              </div>

              <button
                type="button"
                onClick={handleStandardizePhones}
                disabled={standardizingPhones}
                className="px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold flex items-center justify-center gap-2 shadow-sm transition-colors disabled:opacity-50 shrink-0"
              >
                <RefreshCw size={14} className={standardizingPhones ? 'animate-spin' : ''} />
                {standardizingPhones ? 'Padronizando Base...' : 'Padronizar Clientes Agora'}
              </button>
            </div>

            {standardizeResult && (
              <div className="mt-3 p-3 bg-emerald-100 border border-emerald-200 rounded-lg text-xs text-emerald-900 font-medium flex items-center gap-2">
                <Check size={16} className="text-emerald-600 shrink-0" />
                <span>{standardizeResult.message}</span>
              </div>
            )}
          </div>

          {/* Webhook URLs */}
          <div className="p-4 bg-gray-50 rounded-xl border border-gray-200 space-y-3">
            <div>
              <h4 className="font-semibold text-gray-800 text-xs uppercase tracking-wider mb-1">
                🔗 URLs de Webhook para Status de Entrega & Leitura em Tempo Real:
              </h4>
              <p className="text-xs text-gray-600 mb-2">
                Configure esses endereços no seu provedor (AstraCalls, Evolution ou Meta) para receber os tiques de entregue e lido:
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-semibold text-gray-700 mb-1">Webhook AstraCalls / Universal:</label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value="https://www.rspiscinas.app.br/api/webhook/astracalls"
                    className="flex-1 p-2 bg-white border border-gray-300 rounded-lg text-xs font-mono text-gray-700 select-all"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText('https://www.rspiscinas.app.br/api/webhook/astracalls');
                      setCopiedWebhook(true);
                      setTimeout(() => setCopiedWebhook(false), 2000);
                    }}
                    className="px-3 py-2 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 text-xs font-medium flex items-center transition-colors shadow-sm shrink-0"
                  >
                    {copiedWebhook ? <Check size={14} className="mr-1" /> : <Copy size={14} className="mr-1" />}
                    Copiar
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-gray-700 mb-1">Webhook Evolution API:</label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value="https://www.rspiscinas.app.br/api/webhook/evolution"
                    className="flex-1 p-2 bg-white border border-gray-300 rounded-lg text-xs font-mono text-gray-700 select-all"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText('https://www.rspiscinas.app.br/api/webhook/evolution');
                      setCopiedWebhook(true);
                      setTimeout(() => setCopiedWebhook(false), 2000);
                    }}
                    className="px-3 py-2 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 text-xs font-medium flex items-center transition-colors shadow-sm shrink-0"
                  >
                    {copiedWebhook ? <Check size={14} className="mr-1" /> : <Copy size={14} className="mr-1" />}
                    Copiar
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Histórico de Chamadas & Player de Gravação de Áudio */}
      <div className="mt-8 rs-card overflow-hidden">
        <div className="p-6 border-b border-[#EFEBF7] dark:border-[#2C2540] bg-[#FAF9FC] dark:bg-[#1E192B] flex flex-col sm:flex-row justify-between sm:items-center gap-4">
          <div>
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shadow-xs">
                <Headphones size={22} />
              </div>
              <div>
                <h2 className="text-lg font-bold text-[#1E1B2E] dark:text-[#F4F1FA] flex items-center gap-2">
                  Histórico de Chamadas & Gravações
                </h2>
                <p className="text-sm text-[#6B6782] dark:text-[#A39AB8] mt-0.5">
                  Escute e audite as gravações de chamadas de voz realizadas entre colaboradores e clientes.
                </p>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadCallHistory}
              disabled={loadingCalls}
              className="px-3.5 py-2 bg-white dark:bg-[#1E192B] border border-[#D8D0E8] dark:border-[#362E4D] text-[#5B21B6] dark:text-[#C4B5FD] hover:bg-[#F5F0FF] dark:hover:bg-[#2A223D] rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors"
            >
              <RefreshCw size={14} className={loadingCalls ? 'animate-spin text-[#6B21A8] dark:text-[#C4B5FD]' : 'text-[#6B21A8] dark:text-[#C4B5FD]'} />
              Atualizar Gravações
            </button>
          </div>
        </div>

        {/* Call Summary Metrics */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 p-6 border-b border-[#EFEBF7] dark:border-[#2C2540] bg-[#FAF9FC]/60 dark:bg-[#171321]/60">
          <div className="rs-card rs-card-interactive p-3.5 rounded-xl">
            <span className="text-xs text-[#6B6782] dark:text-[#A39AB8] font-medium">Total de Ligações</span>
            <p className="text-xl font-bold text-[#1E1B2E] dark:text-[#F4F1FA] mt-1 tabular-nums">{callRecords.length}</p>
          </div>
          <div className="rs-card rs-card-interactive p-3.5 rounded-xl">
            <span className="text-xs text-[#6B6782] dark:text-[#A39AB8] font-medium">Tempo Falado</span>
            <p className="text-xl font-bold text-[#6B21A8] dark:text-[#C4B5FD] mt-1 tabular-nums">
              {formatSecs(callRecords.reduce((acc, c) => acc + (c.duration || 0), 0))}
            </p>
          </div>
          <div className="rs-card rs-card-interactive p-3.5 rounded-xl">
            <span className="text-xs text-[#6B6782] dark:text-[#A39AB8] font-medium">Média por Chamada</span>
            <p className="text-xl font-bold text-emerald-600 dark:text-emerald-400 mt-1 tabular-nums">
              {formatSecs(callRecords.length > 0 ? Math.round(callRecords.reduce((acc, c) => acc + (c.duration || 0), 0) / callRecords.length) : 0)}
            </p>
          </div>
          <div className="rs-card rs-card-interactive p-3.5 rounded-xl">
            <span className="text-xs text-[#6B6782] dark:text-[#A39AB8] font-medium">Gravação de Áudio</span>
            <p className="text-xl font-bold text-[#7C3AED] dark:text-[#C4B5FD] mt-1">100% Ativa</p>
          </div>
        </div>

        {/* Audio Recordings List & Player */}
        <div className="p-6">
          {loadingCalls ? (
            <div className="space-y-3" aria-label="Carregando gravações de chamadas">
              {[0, 1, 2].map((idx) => (
                <div key={idx} className="p-4 rounded-xl border border-[#EFEBF7] dark:border-[#2C2540] flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3 flex-1">
                    <div className="w-10 h-10 rounded-full rs-skeleton shrink-0" />
                    <div className="space-y-2 flex-1 max-w-sm">
                      <div className="h-4 w-44 rounded rs-skeleton" />
                      <div className="h-3 w-32 rounded rs-skeleton" />
                    </div>
                  </div>
                  <div className="h-8 w-24 rounded-lg rs-skeleton" />
                </div>
              ))}
            </div>
          ) : callRecords.length === 0 ? (
            <div className="py-12 text-center bg-[#FAF9FC] dark:bg-[#1E192B] rounded-2xl border border-dashed border-[#DDD6EB] dark:border-[#362E4D]">
              <Headphones size={36} className="mx-auto text-[#948FA8] mb-2" />
              <p className="text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">Nenhuma gravação registrada ainda</p>
              <p className="text-xs text-[#6B6782] dark:text-[#A39AB8] mt-1">
                As chamadas realizadas através dos botões de ligação aparecerão aqui automaticamente com o áudio completo gravado.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {callRecords.map((record) => {
                const isThisPlaying = playingId === record.id;
                const formattedDate = new Date(record.created_at).toLocaleString('pt-BR', {
                  day: '2-digit',
                  month: '2-digit',
                  year: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit'
                });

                return (
                  <div 
                    key={record.id}
                    className={`p-4 rounded-xl border transition-all duration-200 ${
                      isThisPlaying 
                        ? 'bg-[#F5F0FF] border-[#C084FC] ring-2 ring-[#6B21A8]/15 shadow-sm' 
                        : 'bg-white border-[#E6E2F0] hover:border-[#D8D0E8] hover:shadow-xs'
                    }`}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      {/* Left info */}
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => togglePlayRecording(record)}
                          className={`w-11 h-11 rounded-full flex items-center justify-center transition-all shrink-0 shadow-xs ${
                            isThisPlaying 
                              ? 'bg-[#6B21A8] text-white animate-pulse' 
                              : 'bg-[#F3E8FF] text-[#6B21A8] hover:bg-[#E9D5FF]'
                          }`}
                          title={isThisPlaying ? 'Pausar Gravação' : 'Ouvir Gravação'}
                        >
                          {isThisPlaying ? <Pause size={20} /> : <Play size={20} className="ml-0.5" />}
                        </button>

                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-[#1E1B2E] text-sm">{record.client_name}</span>
                            <span className="text-[10px] px-2 py-0.5 rounded-full font-semibold bg-emerald-100 text-emerald-800 border border-emerald-200">
                              Chamada Finalizada
                            </span>
                          </div>
                          <div className="flex items-center gap-3 text-xs text-[#6B6782] mt-0.5">
                            <span className="flex items-center gap-1">
                              <User size={12} /> {record.caller_name || 'Colaborador'}
                            </span>
                            <span>•</span>
                            <span className="flex items-center gap-1">
                              <Clock size={12} /> {formattedDate}
                            </span>
                            <span>•</span>
                            <span className="font-semibold text-[#1E1B2E] font-mono">
                              ⏱️ {formatSecs(record.duration || 0)}
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Right actions */}
                      <div className="flex items-center gap-2 self-end sm:self-center">
                        {isThisPlaying && (
                          <button
                            type="button"
                            onClick={() => setPlaySpeed(playSpeed === 1 ? 1.5 : (playSpeed === 1.5 ? 2 : 1))}
                            className="px-2 py-1 bg-white border border-[#D8B4FE] rounded text-xs font-bold text-[#6B21A8] shadow-xs"
                            title="Velocidade de Reprodução"
                          >
                            {playSpeed}x
                          </button>
                        )}
                        <a
                          href={record.recording_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="p-2 text-[#6B6782] hover:text-[#6B21A8] hover:bg-[#F5F0FF] rounded-lg transition-colors"
                          title="Abrir no Servidor AstraCalls"
                        >
                          <Download size={16} />
                        </a>
                        <button
                          type="button"
                          onClick={() => handleDeleteCall(record.id)}
                          className="p-2 text-[#948FA8] hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                          title="Excluir Registro"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </div>

                    {/* Interactive Player Timeline Bar */}
                    {isThisPlaying && (
                      <div className="mt-3 pt-3 border-t border-[#E6E2F0] animate-fadeIn">
                        <div className="flex items-center gap-3">
                          <span className="text-[11px] font-mono font-medium text-[#6B21A8]">
                            {formatSecs(Math.round(((record.duration || 30) * playProgress) / 100))}
                          </span>
                          <div className="flex-1 relative h-2 bg-[#E9D5FF] rounded-full overflow-hidden">
                            <div 
                              className="h-full bg-gradient-to-r from-[#581C87] to-[#7C3AED] rounded-full transition-all duration-150"
                              style={{ width: `${playProgress}%` }}
                            />
                          </div>
                          <span className="text-[11px] font-mono font-medium text-[#6B6782]">
                            {formatSecs(record.duration || 30)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-[#6B21A8] mt-1 font-medium">
                          <span className="flex items-center gap-1">
                            <Activity size={12} className="animate-pulse" />
                            Reproduzindo áudio da gravação AstraCalls...
                          </span>
                          <span>Codec: Opus / HD Audio</span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* SMS Gateway Settings */}
      <div className="mt-8 bg-white rounded-xl shadow-md overflow-hidden border-2 border-indigo-100">
        <div className="p-6 border-b border-gray-100 bg-indigo-50/50 flex justify-between items-center">
          <div>
            <h2 className="text-xl font-bold text-indigo-900 flex items-center">
              <Server className="mr-2" size={24} />
              Motor de Envio de SMS (Gateway)
            </h2>
            <p className="text-sm text-gray-500 mt-1">
              Configurações para envio de SMS usando o chip do seu celular.
            </p>
          </div>
          <button
            onClick={handleTestSms}
            className="px-4 py-2 bg-indigo-100 text-indigo-700 rounded-lg hover:bg-indigo-200 transition-colors font-medium text-sm flex items-center"
          >
            <Smartphone size={16} className="mr-2" />
            Testar Fila de SMS
          </button>
        </div>
        
        <div className="p-6">
          {/* Local Setting: Gateway Motor */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between bg-gray-50 p-4 rounded-xl border border-gray-200">
            <div className="mb-4 sm:mb-0 pr-4">
              <h3 className="font-bold text-gray-900 flex items-center">
                <Smartphone className="mr-2 text-indigo-600" size={20} />
                Usar este celular como Servidor Mestre
              </h3>
              <p className="text-sm text-gray-600 mt-1">
                (Apenas este aparelho) Se ativado, este celular ficará escutando a fila 24h por dia e fará os disparos silenciosos de SMS usando o seu chip.
              </p>
              <p className="text-xs font-semibold text-amber-600 mt-2">
                Aviso: Ative esta chave em apenas UM aparelho para evitar envios duplicados.
              </p>
            </div>
            
            <button
              onClick={toggleSmsGateway}
              className={`relative inline-flex h-8 w-14 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-600 focus-visible:ring-white/75 ${
                isSmsGateway ? 'bg-indigo-600' : 'bg-gray-300'
              }`}
            >
              <span className="sr-only">Usar como Gateway</span>
              <span
                aria-hidden="true"
                className={`pointer-events-none inline-block h-7 w-7 transform rounded-full bg-white shadow-lg ring-0 transition duration-200 ease-in-out ${
                  isSmsGateway ? 'translate-x-6' : 'translate-x-0'
                }`}
              />
            </button>
          </div>
        </div>
      </div>

      {/* Capacitor Push Notifications Management */}
      <div className="mt-8 bg-white rounded-xl shadow-md overflow-hidden border-2 border-emerald-100">
        <div className="p-6 border-b border-gray-100 bg-emerald-50/50 flex flex-col sm:flex-row justify-between sm:items-center gap-4">
          <div>
            <h2 className="text-xl font-bold text-emerald-900 flex items-center">
              <Bell className="mr-2 text-emerald-600" size={24} />
              Notificações Push em Tempo Real (Capacitor)
            </h2>
            <p className="text-sm text-gray-500 mt-1">
              Receba alertas sonoros e visuais instantâneos quando qualquer colaborador finalizar um atendimento ou visita nas rotas.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              onClick={handleRequestPushPerm}
              className="px-4 py-2 bg-white border border-emerald-300 text-emerald-700 rounded-lg hover:bg-emerald-50 transition-colors font-medium text-sm flex items-center shadow-sm"
            >
              <CheckCircle2 size={16} className="mr-2 text-emerald-600" />
              Ativar / Permissões
            </button>
            <button
              onClick={handleTestPush}
              disabled={testingPush}
              className="px-4 py-2 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 transition-colors font-medium text-sm flex items-center shadow-sm disabled:opacity-50"
            >
              <Send size={16} className="mr-2" />
              {testingPush ? 'Enviando...' : 'Testar Alerta Push'}
            </button>
          </div>
        </div>

        <div className="p-6 space-y-6">
          {/* Status grid */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-gray-50 p-4 rounded-xl border border-gray-200">
              <span className="text-xs font-semibold text-gray-500 uppercase tracking-wider block mb-1">
                Plataforma Detectada
              </span>
              <div className="flex items-center text-gray-800 font-bold">
                <Smartphone className="mr-2 text-emerald-600" size={18} />
                {Capacitor.isNativePlatform() ? 'Nativo (Android / iOS)' : 'Navegador Web / PWA'}
              </div>
            </div>

            <div className="bg-gray-50 p-4 rounded-xl border border-gray-200">
              <span className="text-xs font-semibold text-gray-500 uppercase tracking-wider block mb-1">
                Permissão de Notificação
              </span>
              <div className="flex items-center font-bold">
                {pushPermStatus === 'granted' ? (
                  <span className="text-emerald-600 flex items-center">
                    <CheckCircle2 size={18} className="mr-1.5" /> Liberada (Ativa)
                  </span>
                ) : pushPermStatus === 'denied' ? (
                  <span className="text-red-600 flex items-center">
                    <AlertCircle size={18} className="mr-1.5" /> Bloqueada
                  </span>
                ) : (
                  <span className="text-amber-600 flex items-center">
                    <AlertCircle size={18} className="mr-1.5" /> Pendente de Ativação
                  </span>
                )}
              </div>
            </div>

            <div className="bg-gray-50 p-4 rounded-xl border border-gray-200">
              <span className="text-xs font-semibold text-gray-500 uppercase tracking-wider block mb-1">
                Canal de Notificação
              </span>
              <div className="flex items-center text-gray-800 font-bold">
                <Volume2 className="mr-2 text-emerald-600" size={18} />
                Alta Prioridade (Som + Vibração)
              </div>
            </div>
          </div>

          {/* Token info */}
          <div className="p-4 bg-emerald-50/60 rounded-xl border border-emerald-200 text-sm">
            <div className="flex items-start">
              <CheckCircle2 className="text-emerald-600 mr-2.5 mt-0.5 shrink-0" size={18} />
              <div>
                <p className="font-semibold text-emerald-900">
                  Monitoramento instantâneo de rotas configurado
                </p>
                <p className="text-emerald-800 mt-1 text-xs sm:text-sm">
                  Assim que um técnico ou colaborador enviar a conclusão de uma visita pelo aplicativo, o servidor despachará a notificação push diretamente para o seu aparelho com o nome do cliente e do colaborador, tocando o áudio de notificação e atualizando o painel de rotas automaticamente.
                </p>
                {fcmToken && (
                  <p className="text-xs text-emerald-700 mt-2 font-mono">
                    Token FCM ativo: {fcmToken.substring(0, 16)}...{fcmToken.substring(fcmToken.length - 8)}
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Background and WakeLock Card */}
          <div className="p-4 bg-amber-50 rounded-xl border border-amber-200 text-sm">
            <div className="flex items-start">
              <AlertCircle className="text-amber-600 mr-2.5 mt-0.5 shrink-0" size={18} />
              <div>
                <p className="font-bold text-amber-900">
                  ⚡ Como manter o aplicativo 100% acordado em segundo plano no Android:
                </p>
                <div className="text-amber-800 mt-2 text-xs space-y-1.5 leading-relaxed">
                  <p>
                    <strong>1. Bateria Sem Restrições:</strong> Vá em <em>Configurações do Android &gt; Aplicativos &gt; RS Piscinas &gt; Bateria</em> e selecione <strong>"Sem Restrições" / "Não Otimizado"</strong>. Isso impede que o sistema congele o aplicativo quando a tela for bloqueada ou apagada.
                  </p>
                  <p>
                    <strong>2. Notificações na Tela de Bloqueio:</strong> Em <em>Configurações &gt; Aplicativos &gt; RS Piscinas &gt; Notificações</em>, garanta que <strong>"Exibir na tela de bloqueio"</strong> e <strong>"Permitir som e vibração"</strong> estejam ativados.
                  </p>
                  <p>
                    <strong>3. Início Automático (Xiaomi, Redmi, Samsung, Poco, Realme):</strong> Ative a opção <strong>"Início Automático" (Auto-start)</strong> e desative a <strong>"Economia de bateria MIUI/OneUI"</strong> para o aplicativo.
                  </p>
                </div>
              </div>
            </div>
          </div>

          {testResult && (
            <div className="p-4 bg-[#F5F0FF] border border-[#DDD6EB] rounded-xl text-[#2E0B5C] text-sm flex items-center">
              <Bell className="mr-2.5 text-[#6B21A8] shrink-0" size={18} />
              <span>{testResult}</span>
            </div>
          )}
        </div>
      </div>

      {/* Modal de Reconexão do AstraCalls & Pareamento por QR Code */}
      {isAstraReconnectOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in">
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full overflow-hidden border border-gray-100 animate-scale-up">
            <div className="p-5 bg-gradient-to-r from-emerald-600 to-teal-700 text-white flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-white/20 backdrop-blur flex items-center justify-center font-bold">
                  <QrCode size={22} className="text-white" />
                </div>
                <div>
                  <h3 className="font-bold text-lg leading-tight">Reconectar AstraCalls</h3>
                  <p className="text-xs text-emerald-100">Gerar novo QR Code e restabelecer conexão</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsAstraReconnectOpen(false)}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white transition-colors"
                title="Fechar"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-6 space-y-5">
              <div className="flex items-center gap-3 p-3.5 bg-gray-50 rounded-xl border border-gray-200">
                <span className={`w-3.5 h-3.5 rounded-full shrink-0 ${astracallsStatus.online ? 'bg-emerald-500 animate-pulse' : 'bg-red-500'}`} />
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Status Atual da Sessão</p>
                  <p className="text-sm font-bold text-gray-900 truncate">
                    {astracallsStatus.online ? 'Conectado (Online / Pareado)' : 'Desconectado (Aguardando Pareamento)'}
                  </p>
                  <p className="text-[11px] text-gray-500 truncate font-mono">
                    ID: {astracallsSessionId || 'Sessão padrão'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={checkAstraCallsStatus}
                  disabled={astracallsStatus.checking}
                  className="px-2.5 py-1.5 bg-white border border-gray-200 text-gray-700 hover:bg-gray-100 rounded-lg text-xs font-medium flex items-center gap-1 shadow-sm shrink-0"
                >
                  <RefreshCw size={13} className={astracallsStatus.checking ? 'animate-spin text-emerald-600' : ''} />
                  Verificar
                </button>
              </div>

              <div className="space-y-3 text-sm text-gray-700">
                <div className="flex items-start gap-3">
                  <div className="w-6 h-6 rounded-full bg-emerald-100 text-emerald-800 font-bold text-xs flex items-center justify-center shrink-0 mt-0.5">1</div>
                  <p className="text-xs leading-relaxed">
                    Clique no botão <strong>"Iniciar Pareamento / Gerar QR Code"</strong> abaixo para solicitar ao servidor AstraCalls uma nova chave de pareamento.
                  </p>
                </div>
                <div className="flex items-start gap-3">
                  <div className="w-6 h-6 rounded-full bg-emerald-100 text-emerald-800 font-bold text-xs flex items-center justify-center shrink-0 mt-0.5">2</div>
                  <p className="text-xs leading-relaxed">
                    Abra o WhatsApp no celular que realiza os envios, acesse <strong>Aparelhos Conectados &gt; Conectar um Aparelho</strong>.
                  </p>
                </div>
                <div className="flex items-start gap-3">
                  <div className="w-6 h-6 rounded-full bg-emerald-100 text-emerald-800 font-bold text-xs flex items-center justify-center shrink-0 mt-0.5">3</div>
                  <p className="text-xs leading-relaxed">
                    Caso aponte a câmera para a tela do AstraCalls, aponte para o QR Code para parear imediatamente.
                  </p>
                </div>
              </div>

              {astraPairResult && (
                <div className={`p-3.5 rounded-xl text-xs font-medium border flex items-start gap-2.5 ${
                  astraPairResult.includes('sucesso') || astraPairResult.includes('iniciada')
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                    : 'bg-amber-50 text-amber-800 border-amber-200'
                }`}>
                  <AlertCircle size={16} className="shrink-0 mt-0.5" />
                  <div className="flex-1">{astraPairResult}</div>
                </div>
              )}

              <div className="space-y-2 pt-2">
                <button
                  type="button"
                  onClick={triggerAstraPair}
                  disabled={astraPairLoading}
                  className="w-full py-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-sm shadow-md shadow-emerald-600/20 flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
                >
                  <RefreshCw size={16} className={astraPairLoading ? 'animate-spin' : ''} />
                  {astraPairLoading ? 'Iniciando Pareamento...' : 'Iniciar Pareamento / Gerar QR Code'}
                </button>

                <a
                  href="https://calls.rspiscinas.app.br"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full py-2.5 bg-gray-100 hover:bg-gray-200 text-gray-800 rounded-xl font-medium text-xs flex items-center justify-center gap-2 transition-colors border border-gray-200"
                >
                  <ExternalLink size={14} />
                  Abrir Painel Oficial AstraCalls (calls.rspiscinas.app.br)
                </a>
              </div>
            </div>

            <div className="p-4 bg-gray-50 border-t border-gray-100 flex justify-end">
              <button
                type="button"
                onClick={() => setIsAstraReconnectOpen(false)}
                className="px-4 py-2 bg-white border border-gray-300 text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-50 transition-colors"
              >
                Concluir e Fechar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
