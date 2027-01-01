import React, { createContext, useContext, useRef, useState } from 'react';
import CallModal from '../components/CallModal';
import { getApiUrl } from '../lib/apiConfig';
import { getAuthHeaders } from '../lib/authFetch';
import { useAuth } from './AuthContext';

export interface ActiveCall {
  clientId?: string;
  clientPhone?: string;
  clientName: string;
  callerName?: string;
  avatarUrl?: string;
  callId?: string | null;
  sessionId?: string;
  astracallsUrl?: string;
  astracallsApiKey?: string;
  startedAt?: number;
}

interface CallContextType {
  activeCall: ActiveCall | null;
  isCallOpen: boolean;
  startCall: (callData: { clientId?: string; clientPhone?: string; clientName: string; avatarUrl?: string }) => Promise<void>;
  endCall: (duration?: number, recordingUrl?: string, resolvedClientName?: string) => void;
}

const CallContext = createContext<CallContextType | undefined>(undefined);

function resolvePreferredClientName(primary?: string | null, fallback?: string | null): string {
  const cleanPrimary = typeof primary === 'string' ? primary.trim() : '';
  const cleanFallback = typeof fallback === 'string' ? fallback.trim() : '';
  if (cleanPrimary && cleanPrimary.toLowerCase() !== 'cliente') return cleanPrimary;
  if (cleanFallback && cleanFallback.toLowerCase() !== 'cliente') return cleanFallback;
  return cleanPrimary || cleanFallback || 'Cliente';
}

export function CallProvider({ children }: { children: React.ReactNode }) {
  const [activeCall, setActiveCall] = useState<ActiveCall | null>(null);
  const [isCallOpen, setIsCallOpen] = useState(false);
  const activeCallRef = useRef<ActiveCall | null>(null);
  const { userProfile } = useAuth();

  const updateActiveCall = (updater: ActiveCall | null | ((prev: ActiveCall | null) => ActiveCall | null)) => {
    setActiveCall((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      activeCallRef.current = next;
      return next;
    });
  };

  const startCall = async ({ clientId, clientPhone, clientName, avatarUrl }: { clientId?: string; clientPhone?: string; clientName: string; avatarUrl?: string }) => {
    const ws = (userProfile?.whatsappSettings || {}) as any;
    let sessionId = (ws.astracallsSessionId && ws.astracallsSessionId !== '8090cca3add0b8eb3e41efb9eec363e4')
      ? ws.astracallsSessionId
      : '757dd05190fdb99d166f4e1651fb4963';
    let astracallsUrl = ws.astracallsUrl || 'https://calls.rspiscinas.app.br';
    let astracallsApiKey = ws.astracallsApiKey || '';

    const currentCallerName = (userProfile?.name || 'Colaborador').trim();
    const initialClientName = resolvePreferredClientName(clientName, 'Cliente');

    // Open modal immediately in dialing state (callId null while connecting)
    updateActiveCall({
      clientId,
      clientPhone,
      clientName: initialClientName,
      callerName: currentCallerName,
      avatarUrl,
      callId: null,
      sessionId,
      astracallsUrl,
      astracallsApiKey,
      startedAt: Date.now(),
    });
    setIsCallOpen(true);

    let realCallId: string | null = null;
    let resolvedServerClientName: string | null = null;
    let resolvedServerClientId: string | undefined = clientId;

    // 1. Tentar primeiro via backend /api/call/start
    try {
      if (clientId || clientPhone) {
        const startHeaders = await getAuthHeaders({ 'Content-Type': 'application/json' });
        const startRes = await fetch(getApiUrl('/api/call/start'), {
          method: 'POST',
          headers: startHeaders,
          body: JSON.stringify({
            clientId,
            phone: clientPhone,
            clientName: initialClientName,
          }),
        });

        if (startRes.ok) {
          const startData = await startRes.json().catch(() => null);
          if (startData) {
            if (startData.clientName) {
              resolvedServerClientName = String(startData.clientName).trim();
            }
            if (startData.clientId) {
              resolvedServerClientId = String(startData.clientId).trim();
            }
            if (startData.callId) {
              realCallId = startData.callId;
              sessionId = startData.sessionId || sessionId;
              astracallsUrl = startData.astracallsUrl || astracallsUrl;
              astracallsApiKey = startData.astracallsApiKey || astracallsApiKey;
            }
          }
        }
      }
    } catch (e) {
      console.warn('Backend /api/call/start indisponível:', e);
    }

    // 2. Fallback direto ao AstraCalls caso o backend não retorne
    if (!realCallId && clientPhone) {
      const cleanDigits = String(clientPhone).replace(/\D/g, '');
      let baseNumber = cleanDigits;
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

      // AstraCalls VoIP: O formato de 12 dígitos sem o 9 DEVE vir em primeiro lugar!
      const variants: string[] = [];
      if (twelveDigit) variants.push(twelveDigit);
      if (thirteenDigit) variants.push(thirteenDigit);
      if (!twelveDigit && !thirteenDigit) variants.push(baseNumber);

      for (const targetNumber of variants) {
        try {
          const directRes = await fetch(`${astracallsUrl}/api/sessions/${sessionId}/calls`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Api-Key': astracallsApiKey,
            },
            body: JSON.stringify({
              phone: targetNumber,
              to: targetNumber,
              duration_ms: 300000,
              record: false,
              video: false,
            }),
          });
          if (directRes.ok) {
            const directData = await directRes.json().catch(() => null);
            realCallId = directData?.call?.callId || directData?.callId || null;
            if (realCallId) break;
          }
        } catch (directErr) {
          console.warn('Erro ao disparar direto no AstraCalls:', directErr);
        }
      }
    }

    const bestClientName = resolvePreferredClientName(resolvedServerClientName, initialClientName);
    if (realCallId || resolvedServerClientName || resolvedServerClientId) {
      updateActiveCall((prev) =>
        prev
          ? {
              ...prev,
              clientId: resolvedServerClientId || prev.clientId,
              clientName: bestClientName,
              callId: realCallId || prev.callId,
              sessionId,
              astracallsUrl,
              astracallsApiKey,
            }
          : null
      );
    }
  };

  const endCall = (duration?: number, recordingUrl?: string, resolvedClientName?: string) => {
    const current = activeCallRef.current || activeCall;
    if (current) {
      const callDuration =
        typeof duration === 'number' && duration > 0
          ? duration
          : current.startedAt
          ? Math.max(0, Math.round((Date.now() - current.startedAt) / 1000))
          : 0;
      const finalClientName = resolvePreferredClientName(resolvedClientName, current.clientName);
      const callSnapshot = { ...current, clientName: finalClientName };

      void (async () => {
        const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
        fetch(getApiUrl('/api/call/hangup'), {
          method: 'POST',
          headers,
          body: JSON.stringify({
            clientId: callSnapshot.clientId,
            clientName: callSnapshot.clientName,
            callId: callSnapshot.callId,
            sessionId: callSnapshot.sessionId,
            duration: callDuration,
          }),
        }).catch((e) => console.warn('Erro ao encerrar chamada no backend:', e));

        fetch(getApiUrl('/api/calls/log'), {
          method: 'POST',
          headers,
          body: JSON.stringify({
            clientId: callSnapshot.clientId,
            clientName: callSnapshot.clientName,
            clientPhone: callSnapshot.clientPhone,
            callerName: callSnapshot.callerName || userProfile?.name || 'Colaborador',
            callId: callSnapshot.callId,
            duration: callDuration,
            recording_url: recordingUrl || undefined,
            has_recording: Boolean(recordingUrl),
            status: 'completed',
          }),
        })
          .then(async (res) => {
            if (!res.ok) {
              const errBody = await res.text().catch(() => '');
              console.warn('[Calls Log] Falha ao salvar histórico da ligação:', res.status, errBody);
            }
          })
          .catch((e) => console.warn('[Calls Log] Erro de rede ao salvar ligação:', e));
      })();
    }
    setIsCallOpen(false);
    updateActiveCall(null);
  };

  return (
    <CallContext.Provider value={{ activeCall, isCallOpen, startCall, endCall }}>
      {children}
      {isCallOpen && activeCall && (
        <CallModal
          call={activeCall}
          onClose={(d, recUrl, resolvedName) => endCall(d, recUrl, resolvedName)}
        />
      )}
    </CallContext.Provider>
  );
}

export function useCall() {
  const context = useContext(CallContext);
  if (!context) {
    throw new Error('useCall must be used within a CallProvider');
  }
  return context;
}
