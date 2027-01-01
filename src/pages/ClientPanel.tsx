import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import {
  Calendar,
  CheckCircle,
  X,
  Download,
  RefreshCw,
  LogOut,
  Gem,
  Crown,
  Award,
  Droplets,
  AlertTriangle,
  Camera,
  Sparkles,
  UserCheck,
  FileText,
  ExternalLink,
  Loader2,
  CheckCircle2,
  XCircle,
  Clock,
} from 'lucide-react';
import { useOutletContext, useNavigate } from 'react-router-dom';
import { useRealtimeUpdates } from '../hooks/useRealtimeUpdates';
import { loadContractsMetadata } from '../lib/contractUtils';
import { evaluateClientVipTier } from '../lib/vipUtils';
import { ClientPortalSkeleton } from '../components/SkeletonLoaders';
import WaterEvolutionChart, { type WaterHistoryPoint } from '../components/WaterEvolutionChart';
import {
  listClientPoolPreferences,
  listNfseInvoices,
  openNfsePdfPreview,
  triggerNfsePdfDownload,
  type NfseInvoiceRecord,
} from '../lib/nfseApi';
import { listPartnerStores, listPartnerTechnicians } from '../lib/partnersApi';
import { toast } from '../lib/feedbackBus';
import {
  parseMultiPoolVisit,
  parseVisitSection,
  type ParsedPoolVisitReport,
  type ParsedVisitSection,
} from '../lib/multiPoolReport';
import {
  listClientPortalQuotes,
  respondClientPortalQuote,
  type PublicQuotePayload,
} from '../lib/quotesApi';

function parseVisitNotes(notes?: string | null): ParsedVisitSection {
  return parseVisitSection(notes);
}

function evaluateWaterParamStatus(
  label: string,
  rawValue: string,
  chlorineFree = false
): {
  status: 'ideal' | 'attention' | 'neutral';
  text: string;
} {
  const normalizedLabel = label.toLowerCase();
  const normalizedVal = rawValue.toLowerCase().trim();

  if (
    normalizedVal.includes('ideal') ||
    normalizedVal.includes('ok') ||
    normalizedVal.includes('bom') ||
    normalizedVal.includes('normal') ||
    normalizedVal.includes('equilibrad')
  ) {
    return { status: 'ideal', text: 'Ideal' };
  }

  if (
    normalizedVal.includes('baixo') ||
    normalizedVal.includes('alto') ||
    normalizedVal.includes('crític') ||
    normalizedVal.includes('critic') ||
    normalizedVal.includes('turv') ||
    normalizedVal.includes('verde')
  ) {
    return { status: 'attention', text: 'Em ajuste' };
  }

  const numMatch = rawValue.replace(',', '.').match(/-?\d+(\.\d+)?/);
  if (!numMatch) {
    return { status: 'neutral', text: 'Medido' };
  }

  const num = parseFloat(numMatch[0]);
  if (Number.isNaN(num)) {
    return { status: 'neutral', text: 'Medido' };
  }

  if (normalizedLabel.includes('ph')) {
    return num >= 7.2 && num <= 7.6
      ? { status: 'ideal', text: 'Ideal' }
      : { status: 'attention', text: 'Em ajuste' };
  }

  if (normalizedLabel.includes('cloro')) {
    if (chlorineFree) {
      return num <= 0.1
        ? { status: 'ideal', text: 'Sem cloro' }
        : { status: 'attention', text: 'Cloro presente' };
    }
    return num >= 1.0 && num <= 3.0
      ? { status: 'ideal', text: 'Ideal' }
      : { status: 'attention', text: 'Em ajuste' };
  }

  if (normalizedLabel.includes('alcalin')) {
    return num >= 80 && num <= 120
      ? { status: 'ideal', text: 'Ideal' }
      : { status: 'attention', text: 'Em ajuste' };
  }

  return { status: 'neutral', text: 'Medido' };
}

const renderSectionDetails = (
  section: ParsedVisitSection,
  rawFallback?: string
) => {
  const { mainNotes, tarefas, parametros, produtos } = section;

  if (tarefas.length === 0 && parametros.length === 0 && produtos.length === 0) {
    const text = mainNotes || rawFallback || '';
    if (!text) return null;
    return (
      <p className="text-xs sm:text-sm text-[#1E1B2E] dark:text-[#EDE8F7] bg-[#FAF9FC] dark:bg-[#1E1631] p-4 rounded-xl border border-[#E6E2F0] dark:border-[#2E2348] whitespace-pre-wrap">
        {text}
      </p>
    );
  }

  return (
    <div className="bg-[#FAF9FC] dark:bg-[#1E1631] rounded-xl border border-[#E6E2F0] dark:border-[#2E2348] overflow-hidden mt-2">
      {mainNotes && (
        <div className="p-3.5 bg-white dark:bg-[#171126] border-b border-[#EFEBF7] dark:border-[#2E2348]">
          <p className="text-xs sm:text-sm text-[#1E1B2E] dark:text-[#EDE8F7] whitespace-pre-wrap">
            {mainNotes}
          </p>
        </div>
      )}

      {tarefas.length > 0 && (
        <div className="p-3.5 border-b border-[#EFEBF7] dark:border-[#2E2348]">
          <h4 className="text-[11px] font-bold text-[#6B21A8] dark:text-[#C084FC] uppercase tracking-wider mb-2.5">
            Serviços Executados
          </h4>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {tarefas.map((item, idx) => (
              <div
                key={idx}
                className="flex items-center space-x-2 text-xs sm:text-sm text-[#1E1B2E] dark:text-[#EDE8F7]"
              >
                <CheckCircle size={15} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span>{item}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {parametros.length > 0 && (
        <div className="p-3.5 border-b border-[#EFEBF7] dark:border-[#2E2348]">
          <h4 className="text-[11px] font-bold text-[#6B21A8] dark:text-[#C084FC] uppercase tracking-wider mb-2.5">
            Parâmetros da Água
          </h4>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            {parametros.map((item, idx) => (
              <div
                key={idx}
                className="bg-white dark:bg-[#171126] p-2.5 rounded-lg border border-[#E6E2F0] dark:border-[#2E2348]"
              >
                <span className="block text-[10px] text-[#6B6782] dark:text-[#A89EC0] font-semibold">
                  {item.label}
                </span>
                <span className="block text-xs sm:text-sm font-bold text-[#6B21A8] dark:text-[#D8B4FE] tabular-nums">
                  {item.value}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {produtos.length > 0 && (
        <div className="p-3.5 bg-[#FAF9FC] dark:bg-[#1E1631]">
          <h4 className="text-[11px] font-bold text-[#6B21A8] dark:text-[#C084FC] uppercase tracking-wider mb-2.5">
            Produtos Utilizados
          </h4>
          <div className="flex flex-wrap gap-1.5">
            {produtos.map((item, idx) => (
              <span
                key={idx}
                className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[#F3E8FF] dark:bg-[#2E1E52] text-[#6B21A8] dark:text-[#E9D5FF] border border-[#E9D5FF] dark:border-[#4C2F85]"
              >
                {item}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

const renderNotes = (notes: string) => {
  if (!notes) return null;
  return renderSectionDetails(parseVisitNotes(notes), notes);
};

export default function ClientPanel() {
  const { userProfile } = useAuth();
  const navigate = useNavigate();

  const handleLogout = async () => {
    try {
      localStorage.removeItem('cachedUserProfile');
      await Promise.race([
        supabase.auth.signOut({ scope: 'local' }),
        new Promise((resolve) => setTimeout(resolve, 1200)),
      ]);
      navigate('/login', { replace: true });
    } catch (e) {
      console.error(e);
      window.location.href = '/login';
    }
  };

  const adminId = userProfile?.role === 'admin' ? userProfile.uid : userProfile?.adminId;
  const refreshTrigger = useRealtimeUpdates(['clients', 'visits', 'payments'], 'admin_id', adminId);

  const context = useOutletContext<{ availableClients: any[]; selectedClientId: string | null }>();
  const availableClients = context?.availableClients || [];
  const selectedClientId = context?.selectedClientId || null;

  const [clientData, setClientData] = useState<any>(null);
  const [visits, setVisits] = useState<any[]>([]);
  const [payments, setPayments] = useState<any[]>([]);
  const [customStartDate, setCustomStartDate] = useState<string | undefined>(undefined);
  const [employeesMap, setEmployeesMap] = useState<Record<string, string>>({});
  const [partnerStores, setPartnerStores] = useState<any[]>([]);
  const [partnerTechnicians, setPartnerTechnicians] = useState<any[]>([]);

  const [loadingDetails, setLoadingDetails] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [fullscreenImage, setFullscreenImage] = useState<string | null>(null);
  const [invoices, setInvoices] = useState<NfseInvoiceRecord[]>([]);
  const [downloadingInvoiceId, setDownloadingInvoiceId] = useState<string | null>(null);
  const [isChlorineFree, setIsChlorineFree] = useState(false);
  const [selectedHeroPoolIdx, setSelectedHeroPoolIdx] = useState(0);
  const [portalQuotes, setPortalQuotes] = useState<PublicQuotePayload[]>([]);
  const [respondingQuoteId, setRespondingQuoteId] = useState<string | null>(null);
  const [rejectingQuoteId, setRejectingQuoteId] = useState<string | null>(null);
  const [rejectQuoteReason, setRejectQuoteReason] = useState('');
  const hasLoadedClientRef = useRef(false);
  const isFetchingRef = useRef(false);

  const effectiveClientId = selectedClientId || userProfile?.clientId;

  const vipTierInfo = useMemo(
    () => evaluateClientVipTier(clientData, payments, customStartDate),
    [clientData, payments, customStartDate]
  );

  // Dados consolidados da última visita para o Cartão de Status da Piscina (suporta múltiplas piscinas)
  const latestPoolStatus = useMemo(() => {
    if (!visits || visits.length === 0) return null;
    const latest = visits[0];
    const parsedMulti = parseMultiPoolVisit(latest.notes, latest.photo_urls, latest.photo_url);
    const poolCount = parsedMulti.pools.length;
    const safePoolIdx = selectedHeroPoolIdx < poolCount ? selectedHeroPoolIdx : 0;
    const activePool: ParsedPoolVisitReport = parsedMulti.pools[safePoolIdx] || parsedMulti.pools[0];

    const fallbackPhotos: string[] = Array.isArray(latest.photo_urls) && latest.photo_urls.length > 0
      ? latest.photo_urls
      : latest.photo_url
      ? [latest.photo_url]
      : [];
    const activePoolPhotos = parsedMulti.isMultiPool
      ? activePool.photos
      : fallbackPhotos;

    const evaluatedParams = activePool.parametros.map((p) => ({
      ...p,
      eval: evaluateWaterParamStatus(p.label, p.value, isChlorineFree),
    }));

    const hasAttention = evaluatedParams.some((p) => p.eval.status === 'attention');
    const hasIdeal = evaluatedParams.some((p) => p.eval.status === 'ideal');

    return {
      visit: latest,
      isMultiPool: parsedMulti.isMultiPool,
      pools: parsedMulti.pools,
      activePoolIndex: safePoolIdx,
      activePoolName: activePool.poolName,
      heroPhoto: activePoolPhotos[0] || (!parsedMulti.isMultiPool ? fallbackPhotos[0] || null : null),
      totalPhotos: activePoolPhotos.length,
      dateLabel: latest.date
        ? new Date(latest.date).toLocaleDateString('pt-BR', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
          })
        : 'Data indisponível',
      timeLabel: latest.date
        ? new Date(latest.date).toLocaleTimeString('pt-BR', {
            hour: '2-digit',
            minute: '2-digit',
          })
        : '',
      technicianName: latest.employeeId ? employeesMap[latest.employeeId] || 'Equipe Técnica' : 'Equipe Técnica',
      params: evaluatedParams,
      tasksCount: activePool.tarefas.length,
      overallStatus: hasAttention
        ? 'Em equilíbrio assistido'
        : hasIdeal || activePool.tarefas.length > 0
        ? 'Água tratada e pronta para uso'
        : 'Último atendimento registrado',
      isOptimal: !hasAttention,
    };
  }, [visits, employeesMap, isChlorineFree, selectedHeroPoolIdx]);

  // Série cronológica de pH e Cloro das últimas visitas para o Gráfico de Evolução da Água
  const waterHistoryPoints = useMemo<WaterHistoryPoint[]>(() => {
    if (!visits || visits.length === 0) return [];

    const parseNumericParam = (raw: string): number | null => {
      const match = raw.replace(',', '.').match(/-?\d+(\.\d+)?/);
      if (!match) return null;
      const num = parseFloat(match[0]);
      return Number.isFinite(num) ? num : null;
    };

    const extracted: WaterHistoryPoint[] = [];

    for (const v of visits) {
      const parsedMulti = parseMultiPoolVisit(v.notes, v.photo_urls, v.photo_url);
      const poolWithParams = parsedMulti.pools.find((p) => p.parametros.length > 0) || parsedMulti.pools[0];
      const parsed = poolWithParams || parseVisitNotes(v.notes);
      if (parsed.parametros.length === 0) continue;

      let phRaw: string | null = null;
      let phValue: number | null = null;
      let phStatus: 'ideal' | 'attention' | 'neutral' | null = null;

      let chlorineRaw: string | null = null;
      let chlorineValue: number | null = null;
      let chlorineStatus: 'ideal' | 'attention' | 'neutral' | null = null;

      for (const param of parsed.parametros) {
        const lowerLabel = param.label.toLowerCase();
        if (phRaw === null && lowerLabel.includes('ph')) {
          phRaw = param.value || param.label;
          phValue = parseNumericParam(param.value);
          phStatus = evaluateWaterParamStatus(param.label, param.value, isChlorineFree).status;
        } else if (chlorineRaw === null && lowerLabel.includes('cloro')) {
          chlorineRaw = param.value || param.label;
          chlorineValue = parseNumericParam(param.value);
          chlorineStatus = evaluateWaterParamStatus(param.label, param.value, isChlorineFree).status;
        }
      }

      if (phRaw === null && chlorineRaw === null) continue;

      const dateObj = v.date ? new Date(v.date) : null;
      const shortDate = dateObj
        ? dateObj.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })
        : '—';
      const fullDate = dateObj
        ? dateObj.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' })
        : 'Data indisponível';

      extracted.push({
        visitId: v.id,
        dateIso: v.date || '',
        shortDate,
        fullDate,
        technicianName: v.employeeId ? employeesMap[v.employeeId] || 'Equipe Técnica' : 'Equipe Técnica',
        phValue,
        phRaw,
        phStatus,
        chlorineValue,
        chlorineRaw,
        chlorineStatus,
      });

      if (extracted.length >= 8) break;
    }

    return extracted.reverse();
  }, [visits, employeesMap, isChlorineFree]);

  const loadClientDetails = useCallback(
    async (isManual = false) => {
      if (!effectiveClientId) return;
      if (isFetchingRef.current && !isManual) return;
      isFetchingRef.current = true;
      if (!hasLoadedClientRef.current && !isManual) setLoadingDetails(true);
      if (isManual) setIsRefreshing(true);
      try {
        const { data: fullClient } = await supabase
          .from('clients')
          .select('*')
          .eq('id', effectiveClientId)
          .single();
        if (!fullClient) return;
        hasLoadedClientRef.current = true;
        const mappedClient = {
          ...fullClient,
          id: fullClient.id,
          dueDate: fullClient.due_date,
          name: fullClient.name,
        };
        setClientData(mappedClient);

        // Aplica imediatamente a flag chlorine_free salva na tabela clients (se já existir)
        const clientRowChlorineFree = Boolean((fullClient as any).chlorine_free);
        if (clientRowChlorineFree) {
          setIsChlorineFree(true);
        }

        // Fetch Visits (exibe apenas as 3 visitas mais recentes no portal do cliente)
        const { data: vSnap } = await supabase
          .from('visits')
          .select('*')
          .eq('client_id', fullClient.id)
          .eq('admin_id', fullClient.admin_id)
          .order('date', { ascending: false })
          .limit(3);

        if (vSnap) {
          setVisits(vSnap.map((d) => ({ ...d, employeeId: d.employee_id })));
        }

        // Fetch Payments
        const { data: pSnap } = await supabase
          .from('payments')
          .select('*')
          .eq('client_id', fullClient.id)
          .eq('admin_id', fullClient.admin_id)
          .order('created_at', { ascending: false });

        // Fetch saved NFS-e PDFs linked to this client
        listNfseInvoices(fullClient.id)
          .then((list) => setInvoices(list.filter((i) => i.status === 'autorizada')))
          .catch(() => setInvoices([]));

        // Fetch one-off service quotes linked to this client
        listClientPortalQuotes()
          .then((list) => setPortalQuotes(list))
          .catch(() => setPortalQuotes([]));

        // Fetch pool treatment preference (e.g. chlorine-free pool)
        listClientPoolPreferences(fullClient.id)
          .then((prefs) => {
            if (prefs && Object.prototype.hasOwnProperty.call(prefs, fullClient.id)) {
              setIsChlorineFree(Boolean(prefs[fullClient.id]?.chlorineFree));
            } else {
              setIsChlorineFree(clientRowChlorineFree);
            }
          })
          .catch(() => setIsChlorineFree(clientRowChlorineFree));

        if (pSnap) {
          setPayments(pSnap.map((d) => ({ ...d, date: d.paid_date || d.created_at })));
        }

        // Carrega data de início personalizada do contrato (se configurada) para classificação VIP consistente
        try {
          const contractsMeta = await loadContractsMetadata();
          setCustomStartDate(contractsMeta[fullClient.id]?.customStartDate);
        } catch {
          setCustomStartDate(undefined);
        }

        // Get employees mapping
        const { data: eSnap } = await supabase
          .from('users')
          .select('id, name')
          .eq('admin_id', fullClient.admin_id);

        const eMap: Record<string, string> = {};
        if (eSnap) {
          eSnap.forEach((data) => {
            eMap[data.id] = data.name || 'Desconhecido';
          });
        }
        setEmployeesMap(eMap);

        // Fetch Partner Stores & Technicians from dedicated API (with legacy fallback)
        let pStores: any[] = [];
        let pTechs: any[] = [];
        try {
          const [storesRes, techsRes] = await Promise.all([
            listPartnerStores().catch(() => []),
            listPartnerTechnicians().catch(() => []),
          ]);
          pStores = storesRes;
          pTechs = techsRes;
        } catch {}

        if (pStores.length === 0 && pTechs.length === 0 && fullClient.admin_id) {
          const { data: adminUser } = await supabase
            .from('users')
            .select('whatsapp_settings')
            .eq('id', fullClient.admin_id)
            .maybeSingle();
          if (adminUser?.whatsapp_settings) {
            pStores = adminUser.whatsapp_settings.partnerStores || [];
            pTechs = adminUser.whatsapp_settings.partnerTechnicians || [];
          }
        }
        setPartnerStores(pStores);
        setPartnerTechnicians(pTechs);
      } catch (err) {
        console.error(err);
      } finally {
        isFetchingRef.current = false;
        setLoadingDetails(false);
        if (isManual) {
          setTimeout(() => setIsRefreshing(false), 400);
        }
      }
    },
    [effectiveClientId]
  );

  useEffect(() => {
    loadClientDetails();

    const handleFocus = () => loadClientDetails();
    const handleGlobal = () => loadClientDetails(true);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('app-global-refresh', handleGlobal);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') loadClientDetails();
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('app-global-refresh', handleGlobal);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [loadClientDetails, refreshTrigger]);

  // Keep partner variables referenced without unused warnings
  void partnerStores;
  void partnerTechnicians;

  if (loadingDetails || (!clientData && (effectiveClientId || (availableClients && availableClients.length > 0)))) {
    return <ClientPortalSkeleton />;
  }

  if (!clientData && (!availableClients || availableClients.length === 0)) {
    return (
      <div className="max-w-md mx-auto my-12 p-6 rs-card text-center space-y-3">
        <p className="text-sm font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">
          Nenhum cadastro de cliente vinculado à sua conta no momento.
        </p>
        <p className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
          Entre em contato com a RS Piscinas para verificar os dados cadastrados.
        </p>
      </div>
    );
  }

  const handlePortalQuoteDecision = async (quoteId: string, decision: 'approve' | 'reject') => {
    setRespondingQuoteId(quoteId);
    try {
      const updated = await respondClientPortalQuote(
        quoteId,
        decision,
        decision === 'reject' ? rejectQuoteReason.trim() : undefined
      );
      setPortalQuotes((prev) => prev.map((q) => (q.id === quoteId ? updated : q)));
      setRejectingQuoteId(null);
      setRejectQuoteReason('');
      if (decision === 'approve') {
        toast.success('Orçamento aprovado! A equipe foi avisada e entrará em contato para agendar.');
      } else {
        toast.info('Orçamento marcado como recusado.');
      }
    } catch (err: any) {
      toast.error(err?.message || 'Não foi possível registrar sua resposta.');
    } finally {
      setRespondingQuoteId(null);
    }
  };

  const dueDate = clientData?.dueDate
    ? new Date(clientData.dueDate + 'T12:00:00').toLocaleDateString('pt-BR')
    : 'Não definida';

  return (
    <div className="max-w-4xl mx-auto space-y-6 pb-8">
      {clientData ? (
        <>
          {/* Header Greeting + VIP Tier */}
          <div className="bg-gradient-to-r from-[#2E0B5C] via-[#4C1D95] to-[#6B21A8] border border-[#7C3AED]/40 rounded-2xl shadow-md p-5 sm:p-6 text-white flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
            <div>
              <div className="flex flex-wrap items-center gap-2.5 mb-1">
                <h1 className="text-2xl sm:text-3xl font-extrabold text-white">
                  Olá, {(clientData.name || 'Cliente').split(' ')[0]}!
                </h1>
                {vipTierInfo && (
                  <span
                    className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs sm:text-sm font-extrabold tracking-wide border shadow-sm ${
                      vipTierInfo.tier === 'diamond'
                        ? 'bg-gradient-to-r from-cyan-100 via-sky-50 to-cyan-100 text-cyan-950 border-cyan-300/90'
                        : vipTierInfo.tier === 'gold'
                        ? 'bg-gradient-to-r from-amber-100 via-yellow-50 to-amber-100 text-amber-950 border-amber-300/90'
                        : 'bg-gradient-to-r from-slate-100 via-white to-slate-200 text-slate-800 border-slate-300/90'
                    }`}
                  >
                    {vipTierInfo.tier === 'diamond' && <Gem size={14} className="text-cyan-600 shrink-0" />}
                    {vipTierInfo.tier === 'gold' && <Crown size={14} className="text-amber-600 shrink-0" />}
                    {vipTierInfo.tier === 'silver' && <Award size={14} className="text-slate-600 shrink-0" />}
                    <span>{vipTierInfo.tierLabel}</span>
                  </span>
                )}
              </div>
              <p className="text-xs sm:text-sm text-[#E9D5FF]">Bem-vindo(a) ao seu painel RS Piscinas.</p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={() => loadClientDetails(true)}
                disabled={isRefreshing}
                className="bg-white/15 hover:bg-white/25 border border-white/20 text-white px-3.5 py-2 rounded-xl flex items-center transition-all text-xs sm:text-sm font-bold disabled:opacity-60 shadow-xs cursor-pointer whitespace-nowrap"
                title="Atualizar painel"
              >
                <RefreshCw size={16} className={`mr-2 text-[#E9D5FF] ${isRefreshing ? 'animate-spin' : ''}`} />
                <span>{isRefreshing ? 'Atualizando...' : 'Atualizar'}</span>
              </button>
              <button
                onClick={handleLogout}
                className="bg-red-500/20 hover:bg-red-500/35 border border-red-300/30 text-red-100 px-3.5 py-2 rounded-xl flex items-center transition-all text-xs sm:text-sm font-bold shadow-xs cursor-pointer whitespace-nowrap"
                title="Sair do Sistema"
              >
                <LogOut size={16} className="mr-1.5 text-red-200" />
                <span>Sair</span>
              </button>
            </div>
          </div>

          {/* Cartão de Status da Piscina (Resumo Visual da Última Visita) */}
          {/* Orçamentos de Serviços Avulsos (Aprovação direta no Portal do Cliente) */}
          {portalQuotes.length > 0 && (
            <section className="rs-card overflow-hidden border-[#DDD6EB]">
              <div className="px-5 py-3.5 bg-[#FAF9FC] dark:bg-[#1E192B] border-b border-[#EFEBF7] dark:border-[#2C2540] flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <FileText size={18} className="text-[#6B21A8] dark:text-[#C084FC]" />
                  <h2 className="text-sm sm:text-base font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA]">
                    Orçamentos de Serviços Avulsos
                  </h2>
                </div>
                {portalQuotes.some((q) => q.status === 'pendente' && !q.expired) && (
                  <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200">
                    {portalQuotes.filter((q) => q.status === 'pendente' && !q.expired).length} pendente(s)
                  </span>
                )}
              </div>

              <div className="divide-y divide-[#EFEBF7] dark:divide-[#2C2540]">
                {portalQuotes.map((quote) => {
                  const qId = quote.id || quote.token;
                  const canRespond = quote.status === 'pendente' && !quote.expired && Boolean(quote.id);
                  const isBusy = respondingQuoteId === qId;
                  return (
                    <div key={qId} className="p-5 space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1 min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-base font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">
                              {quote.title}
                            </h3>
                            {quote.status === 'pendente' && !quote.expired && (
                              <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
                                <Clock size={11} /> Aguardando aprovação
                              </span>
                            )}
                            {quote.status === 'pendente' && quote.expired && (
                              <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600 border border-gray-200">
                                <Clock size={11} /> Expirado
                              </span>
                            )}
                            {quote.status === 'aprovado' && (
                              <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                                <CheckCircle2 size={11} /> Aprovado · Aguardando agendamento
                              </span>
                            )}
                            {quote.status === 'agendado' && (
                              <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-purple-50 text-[#6B21A8] border border-purple-200">
                                <Calendar size={11} /> Agendado{quote.scheduledDate ? ` para ${quote.scheduledDate.split('-').reverse().join('/')}` : ''}
                              </span>
                            )}
                            {quote.status === 'recusado' && (
                              <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-red-50 text-red-700 border border-red-200">
                                <XCircle size={11} /> Recusado
                              </span>
                            )}
                          </div>
                          {quote.description && (
                            <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] whitespace-pre-line leading-relaxed">
                              {quote.description}
                            </p>
                          )}
                        </div>

                        <div className="text-right shrink-0">
                          <p className="text-xl font-black text-[#2E0B5C] dark:text-[#E9D5FF] tabular-nums">
                            {Number(quote.price || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
                          </p>
                          {quote.validUntil && (
                            <p className="text-[11px] text-[#6B6782] dark:text-[#A89EC0]">
                              Válido até {quote.validUntil.split('-').reverse().join('/')}
                            </p>
                          )}
                        </div>
                      </div>

                      {Array.isArray(quote.items) && quote.items.length > 0 && (
                        <div className="rounded-xl bg-[#FAF9FC] dark:bg-[#1E192B] border border-[#EFEBF7] dark:border-[#2C2540] divide-y divide-[#EFEBF7] dark:divide-[#2C2540]">
                          {quote.items.map((item, idx) => (
                            <div key={idx} className="px-3.5 py-2 flex items-center justify-between gap-2 text-xs">
                              <span className="text-[#1E1B2E] dark:text-[#F4F1FA]">{item.description}</span>
                              <span className="font-bold tabular-nums text-[#1E1B2E] dark:text-[#F4F1FA]">
                                {Number(item.amount || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}

                      {canRespond && quote.id && (
                        <div className="space-y-2.5 pt-1">
                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handlePortalQuoteDecision(quote.id!, 'approve')}
                              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors disabled:opacity-50 cursor-pointer"
                            >
                              {isBusy ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                              Aprovar Orçamento
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setRejectingQuoteId(rejectingQuoteId === quote.id ? null : quote.id!);
                                setRejectQuoteReason('');
                              }}
                              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white hover:bg-red-50 text-red-600 border border-red-200 text-xs font-bold transition-colors disabled:opacity-50 cursor-pointer"
                            >
                              <XCircle size={14} />
                              Recusar
                            </button>
                          </div>

                          {rejectingQuoteId === quote.id && (
                            <div className="rounded-xl bg-[#FAF9FC] border border-red-200 p-3 space-y-2">
                              <input
                                type="text"
                                value={rejectQuoteReason}
                                onChange={(e) => setRejectQuoteReason(e.target.value)}
                                placeholder="Motivo da recusa (opcional)"
                                className="w-full px-3 py-1.5 text-xs border border-[#DDD6EB] rounded-lg bg-white outline-none focus:border-red-400"
                              />
                              <div className="flex justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => setRejectingQuoteId(null)}
                                  className="px-3 py-1 text-xs text-[#6B6782] hover:bg-gray-100 rounded-lg cursor-pointer"
                                >
                                  Cancelar
                                </button>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => handlePortalQuoteDecision(quote.id!, 'reject')}
                                  className="px-3 py-1 text-xs font-bold bg-red-600 hover:bg-red-700 text-white rounded-lg cursor-pointer disabled:opacity-50"
                                >
                                  Confirmar Recusa
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {latestPoolStatus && (
            <section className="rs-card overflow-hidden">
              <div className="grid grid-cols-1 md:grid-cols-12 items-stretch">
                {/* Foto da última visita ou placeholder visual elegante */}
                <div className="md:col-span-5 relative min-h-[190px] bg-gradient-to-br from-[#2E0B5C] via-[#5B21B6] to-[#0E7490]">
                  {latestPoolStatus.heroPhoto ? (
                    <button
                      type="button"
                      onClick={() => setFullscreenImage(latestPoolStatus.heroPhoto)}
                      className="w-full h-full block relative group cursor-pointer text-left"
                      title="Ampliar foto da última visita"
                    >
                      <img
                        src={latestPoolStatus.heroPhoto}
                        alt="Último registro da piscina"
                        referrerPolicy="no-referrer"
                        className="w-full h-full min-h-[190px] max-h-[260px] md:max-h-none object-cover transition-transform duration-300 group-hover:scale-[1.02]"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/20 to-transparent" />
                      <div className="absolute bottom-3 left-3 right-3 flex items-center justify-between text-white">
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                          <Camera size={14} className="text-cyan-200" />
                          <span>
                            {latestPoolStatus.totalPhotos > 1
                              ? `${latestPoolStatus.totalPhotos} fotos da última visita`
                              : 'Foto da última visita'}
                          </span>
                        </span>
                        <span className="text-[11px] font-medium text-white/85 underline">Ampliar</span>
                      </div>
                    </button>
                  ) : (
                    <div className="w-full h-full min-h-[190px] flex flex-col items-center justify-center p-6 text-center text-white relative overflow-hidden">
                      <svg
                        className="absolute inset-0 w-full h-full opacity-15 pointer-events-none"
                        viewBox="0 0 400 220"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path d="M0 150 Q100 120 200 150 T400 150 L400 220 L0 220 Z" fill="white" />
                        <path d="M0 175 Q100 145 200 175 T400 175 L400 220 L0 220 Z" fill="white" opacity="0.6" />
                      </svg>
                      <div className="w-12 h-12 rounded-2xl bg-white/15 border border-white/25 flex items-center justify-center mb-2.5 relative z-10">
                        <Droplets size={24} className="text-cyan-200" />
                      </div>
                      <p className="text-sm font-bold relative z-10">
                        {latestPoolStatus.isMultiPool
                          ? `Status — ${latestPoolStatus.activePoolName}`
                          : 'Status da Sua Piscina'}
                      </p>
                      <p className="text-xs text-purple-100/85 mt-0.5 relative z-10">
                        Último atendimento em {latestPoolStatus.dateLabel}
                      </p>
                    </div>
                  )}
                </div>

                {/* Detalhes de qualidade da água e resumo */}
                <div className="md:col-span-7 p-5 sm:p-6 flex flex-col justify-between gap-4">
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="text-base sm:text-lg font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] flex items-center gap-2">
                        <Droplets size={18} className="text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
                        <span>
                          {latestPoolStatus.isMultiPool
                            ? `Status — ${latestPoolStatus.activePoolName}`
                            : 'Status da Piscina'}
                        </span>
                      </h2>
                      <span
                        className={`inline-flex items-center gap-1.5 text-xs font-bold ${
                          latestPoolStatus.isOptimal
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-amber-700 dark:text-amber-400'
                        }`}
                      >
                        {latestPoolStatus.isOptimal ? (
                          <CheckCircle size={14} className="shrink-0" />
                        ) : (
                          <AlertTriangle size={14} className="shrink-0" />
                        )}
                        <span>{latestPoolStatus.overallStatus}</span>
                      </span>
                    </div>

                    {latestPoolStatus.isMultiPool && latestPoolStatus.pools.length > 1 && (
                      <div className="flex gap-1.5 overflow-x-auto pb-1 pt-0.5">
                        {latestPoolStatus.pools.map((pool, pIdx) => {
                          const isSelected = pIdx === latestPoolStatus.activePoolIndex;
                          return (
                            <button
                              key={pool.poolIndex}
                              type="button"
                              onClick={() => setSelectedHeroPoolIdx(pIdx)}
                              className={`px-3 py-1 rounded-lg text-xs font-bold border transition-colors shrink-0 cursor-pointer ${
                                isSelected
                                  ? 'bg-[#6B21A8] text-white border-[#6B21A8]'
                                  : 'bg-[#FAF9FC] dark:bg-[#1E1631] text-[#5B21B6] dark:text-[#D8B4FE] border-[#E6E2F0] dark:border-[#342754] hover:bg-[#F3E8FF]'
                              }`}
                            >
                              {pool.poolName}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#6B6782] dark:text-[#A89EC0]">
                      <span>Última visita: {latestPoolStatus.dateLabel}{latestPoolStatus.timeLabel ? ` às ${latestPoolStatus.timeLabel}` : ''}</span>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1">
                        <UserCheck size={13} className="text-[#6B21A8] dark:text-[#C084FC]" />
                        {latestPoolStatus.technicianName}
                      </span>
                      {latestPoolStatus.tasksCount > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{latestPoolStatus.tasksCount} {latestPoolStatus.tasksCount === 1 ? 'serviço feito' : 'serviços feitos'}</span>
                        </>
                      )}
                      {isChlorineFree && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-semibold text-[#6B21A8] dark:text-[#C084FC]">
                            Tratamento sem cloro
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Parâmetros químicos em destaque */}
                  {latestPoolStatus.params.length > 0 ? (
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                      {latestPoolStatus.params.slice(0, 6).map((param, idx) => (
                        <div
                          key={idx}
                          className="p-3 rounded-xl bg-[#FAF9FC] dark:bg-[#1E1631] border border-[#E6E2F0] dark:border-[#2E2348] flex flex-col justify-between"
                        >
                          <span className="text-[11px] font-semibold text-[#6B6782] dark:text-[#A89EC0] truncate">
                            {param.label}
                          </span>
                          <div className="flex items-baseline justify-between gap-2 mt-1">
                            <span className="text-base font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tabular-nums">
                              {param.value || '—'}
                            </span>
                            <span
                              className={`text-[11px] font-bold whitespace-nowrap ${
                                param.eval.status === 'ideal'
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : param.eval.status === 'attention'
                                  ? 'text-amber-600 dark:text-amber-400'
                                  : 'text-[#6B21A8] dark:text-[#C084FC]'
                              }`}
                            >
                              {param.eval.text}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="p-3.5 rounded-xl bg-[#FAF9FC] dark:bg-[#1E1631] border border-[#E6E2F0] dark:border-[#2E2348] flex items-center gap-3">
                      <Sparkles size={18} className="text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
                      <p className="text-xs sm:text-sm text-[#6B6782] dark:text-[#A89EC0]">
                        Manutenção registrada com sucesso. Confira abaixo todos os detalhes da última visita.
                      </p>
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* Gráfico de Evolução da Água (Estabilidade de pH e Cloro) */}
          {waterHistoryPoints.length > 0 && (
            <WaterEvolutionChart points={waterHistoryPoints} chlorineFree={isChlorineFree} />
          )}

          {/* 3 Summary Info Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 sm:gap-5">
            <div className="rs-card rs-card-interactive p-5 sm:p-6 flex items-center">
              <div className="w-12 h-12 rounded-full bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#6B21A8] dark:text-[#D8B4FE] flex items-center justify-center mr-4 shrink-0">
                <Calendar size={22} />
              </div>
              <div>
                <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] font-medium">Vencimento da Mensalidade</p>
                <p className="text-xl sm:text-2xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tabular-nums">{dueDate}</p>
              </div>
            </div>

            <div className="rs-card rs-card-interactive p-5 sm:p-6 flex items-center">
              <div className="w-12 h-12 rounded-full bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mr-4 shrink-0">
                <CheckCircle size={22} />
              </div>
              <div>
                <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] font-medium">Situação Atual</p>
                <p className="text-lg sm:text-xl font-bold text-emerald-600 dark:text-emerald-400">Ativo no Sistema</p>
              </div>
            </div>

            <div className="rs-card rs-card-interactive p-5 sm:p-6 flex items-center">
              <div className="w-12 h-12 rounded-full bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#6B21A8] dark:text-[#D8B4FE] flex items-center justify-center mr-4 shrink-0">
                <Calendar size={22} />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] font-medium mb-1">Dias de Visita</p>
                {clientData.visit_days && clientData.visit_days.length > 0 ? (
                  <p className="text-sm font-bold text-[#1E1B2E] dark:text-[#F4F1FA] leading-snug">
                    {clientData.visit_days.join(' · ')}
                  </p>
                ) : (
                  <p className="text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">A combinar</p>
                )}
              </div>
            </div>
          </div>

          {/* Histórico de Visitas */}
          <div className="rs-card overflow-hidden">
            <div className="p-5 sm:p-6 border-b border-[#EFEBF7] dark:border-[#2E2348] bg-[#FAF9FC] dark:bg-[#1E1631] flex items-center justify-between">
              <h2 className="text-lg sm:text-xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA]">Histórico de Visitas</h2>
              <span className="text-xs font-semibold text-[#6B21A8] dark:text-[#D8B4FE] tabular-nums">
                {visits.length} {visits.length === 1 ? 'visita' : 'visitas'}
              </span>
            </div>
            <div className="divide-y divide-[#EFEBF7] dark:divide-[#2E2348]">
              {visits.map((v) => {
                const parsedMulti = parseMultiPoolVisit(v.notes, v.photo_urls, v.photo_url);

                return (
                  <div key={v.id} className="p-4 sm:p-5 hover:bg-[#FAF8FF] dark:hover:bg-[#1E1631]/60 transition-colors">
                    <div className="flex flex-wrap justify-between items-start gap-2 mb-2">
                      <div className="flex items-center gap-2 flex-wrap text-[#6B21A8] dark:text-[#D8B4FE] font-bold text-sm tabular-nums">
                        <CheckCircle size={16} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                        <span>{v.date ? new Date(v.date).toLocaleString('pt-BR') : 'Data Indisponível'}</span>
                        {parsedMulti.isMultiPool && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#F3E8FF] dark:bg-[#2E1E52] text-[#6B21A8] dark:text-[#E9D5FF] text-[11px] font-bold">
                            <Droplets size={11} />
                            {parsedMulti.pools.length} piscinas
                          </span>
                        )}
                      </div>
                      {v.employeeId && (
                        <div className="text-xs font-medium text-[#6B6782] dark:text-[#A89EC0]">
                          Técnico:{' '}
                          <span className="text-[#1E1B2E] dark:text-[#F4F1FA] font-semibold">
                            {employeesMap[v.employeeId] || 'Desconhecido'}
                          </span>
                        </div>
                      )}
                    </div>

                    {parsedMulti.isMultiPool ? (
                      <div className="space-y-4 mt-2.5">
                        {parsedMulti.prefixNote && (
                          <p className="text-xs font-semibold text-[#5B21B6] dark:text-[#D8B4FE] bg-[#F5F0FF] dark:bg-[#23193B] px-3 py-2 rounded-lg border border-[#E6DCF8] dark:border-[#342754]">
                            {parsedMulti.prefixNote}
                          </p>
                        )}
                        {parsedMulti.pools.map((pool) => (
                          <div
                            key={pool.poolIndex}
                            className="rounded-xl border border-[#DDD6EB] dark:border-[#342754] bg-white dark:bg-[#171126] overflow-hidden shadow-2xs"
                          >
                            <div className="px-3.5 py-2.5 bg-gradient-to-r from-[#F5F0FF] to-[#FAF9FC] dark:from-[#251A3E] dark:to-[#1E1631] border-b border-[#EFEBF7] dark:border-[#2E2348] flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="w-6 h-6 rounded-lg bg-[#6B21A8] text-white text-xs font-extrabold flex items-center justify-center shrink-0">
                                  {pool.poolIndex}
                                </span>
                                <span className="text-sm font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] truncate">
                                  {pool.poolName}
                                </span>
                              </div>
                              {pool.photos.length > 0 && (
                                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-[#6B21A8] dark:text-[#D8B4FE] shrink-0">
                                  <Camera size={12} />
                                  {pool.photos.length} {pool.photos.length === 1 ? 'foto' : 'fotos'}
                                </span>
                              )}
                            </div>

                            <div className="p-3.5 space-y-3">
                              {renderSectionDetails(pool)}

                              {pool.photos.length > 0 && (
                                <div>
                                  <h4 className="text-[11px] font-bold text-[#6B21A8] dark:text-[#C084FC] uppercase tracking-wider mb-2">
                                    Fotos — {pool.poolName}
                                  </h4>
                                  <div className="flex gap-2.5 overflow-x-auto pb-1">
                                    {pool.photos.map((photo: string, pIdx: number) => (
                                      <button
                                        key={pIdx}
                                        type="button"
                                        onClick={() => setFullscreenImage(photo)}
                                        className="relative group shrink-0 rounded-xl overflow-hidden border border-[#E6E2F0] dark:border-[#2E2348] shadow-xs cursor-pointer"
                                      >
                                        <img
                                          src={photo}
                                          alt={`${pool.poolName} - Foto ${pIdx + 1}`}
                                          referrerPolicy="no-referrer"
                                          className="w-28 h-28 sm:w-36 sm:h-36 object-cover group-hover:opacity-90 transition-opacity"
                                        />
                                        <span className="absolute bottom-1.5 left-1.5 right-1.5 bg-black/65 text-white text-[10px] font-bold px-1.5 py-0.5 rounded truncate text-left">
                                          {pool.poolName} · Foto {pIdx + 1}
                                        </span>
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          </div>
                        ))}

                        {parsedMulti.unlinkedPhotos.length > 0 && (
                          <div className="pt-1">
                            <p className="text-[11px] font-bold text-[#6B6782] dark:text-[#A89EC0] uppercase tracking-wider mb-2">
                              Outras fotos do atendimento
                            </p>
                            <div className="flex gap-2.5 overflow-x-auto pb-1">
                              {parsedMulti.unlinkedPhotos.map((photo: string, idx: number) => (
                                <img
                                  key={idx}
                                  src={photo}
                                  alt={`Foto adicional ${idx + 1}`}
                                  referrerPolicy="no-referrer"
                                  onClick={() => setFullscreenImage(photo)}
                                  className="w-28 h-28 sm:w-36 sm:h-36 object-cover rounded-xl shadow-xs border border-[#E6E2F0] dark:border-[#2E2348] cursor-pointer hover:opacity-90 transition-opacity shrink-0"
                                />
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    ) : (
                      <>
                        {v.notes && renderNotes(v.notes)}

                        {/* Legacy single photo support */}
                        {v.photo_url && (!v.photo_urls || v.photo_urls.length === 0) && (
                          <div className="mt-3">
                            <img
                              src={v.photo_url}
                              alt="Foto da visita"
                              referrerPolicy="no-referrer"
                              onClick={() => setFullscreenImage(v.photo_url)}
                              className="w-28 h-28 sm:w-36 sm:h-36 object-cover rounded-xl shadow-xs border border-[#E6E2F0] dark:border-[#2E2348] cursor-pointer hover:opacity-90 transition-opacity"
                            />
                          </div>
                        )}

                        {/* Modern multiple photos support */}
                        {v.photo_urls && v.photo_urls.length > 0 && (
                          <div className="mt-3 flex gap-2.5 overflow-x-auto pb-2">
                            {v.photo_urls.map((photo: string, index: number) => (
                              <img
                                key={index}
                                src={photo}
                                alt={`Foto da visita ${index + 1}`}
                                referrerPolicy="no-referrer"
                                onClick={() => setFullscreenImage(photo)}
                                className="w-28 h-28 sm:w-36 sm:h-36 object-cover rounded-xl shadow-xs border border-[#E6E2F0] dark:border-[#2E2348] cursor-pointer hover:opacity-90 transition-opacity shrink-0"
                              />
                            ))}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
              {visits.length === 0 && (
                <p className="p-8 text-center text-[#6B6782] dark:text-[#A89EC0] text-sm">
                  Nenhuma visita registrada ainda.
                </p>
              )}
            </div>
          </div>

          {/* Notas Fiscais (NFS-e) Salvas em PDF */}
          <div className="rs-card overflow-hidden">
            <div className="p-5 sm:p-6 border-b border-[#EFEBF7] dark:border-[#2E2348] bg-[#FAF9FC] dark:bg-[#1E1631] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <FileText size={20} className="text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
                <div>
                  <h2 className="text-lg sm:text-xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA]">
                    Notas Fiscais (NFS-e)
                  </h2>
                  <p className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
                    Cópias oficiais em PDF das suas notas fiscais de serviço
                  </p>
                </div>
              </div>
              <span className="text-xs font-semibold text-[#6B21A8] dark:text-[#D8B4FE] tabular-nums whitespace-nowrap">
                {invoices.length} {invoices.length === 1 ? 'nota' : 'notas'}
              </span>
            </div>

            <div className="divide-y divide-[#EFEBF7] dark:divide-[#2E2348]">
              {invoices.map((inv) => {
                const isBusy = downloadingInvoiceId === inv.id;
                const issuedDateLabel = inv.issuedAt
                  ? new Date(inv.issuedAt).toLocaleDateString('pt-BR')
                  : inv.competencia;

                const handleClientDownload = async (preview = false) => {
                  setDownloadingInvoiceId(inv.id);
                  try {
                    if (preview) {
                      await openNfsePdfPreview(inv);
                    } else {
                      await triggerNfsePdfDownload(inv);
                    }
                  } catch (err: any) {
                    toast.error(err?.message || 'Não foi possível baixar o PDF desta nota fiscal.');
                  } finally {
                    setDownloadingInvoiceId(null);
                  }
                };

                return (
                  <div
                    key={inv.id}
                    className="p-4 sm:p-5 hover:bg-[#FAF8FF] dark:hover:bg-[#1E1631]/60 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-[#1E1B2E] dark:text-[#F4F1FA] text-sm sm:text-base tabular-nums">
                          NFS-e nº {inv.numeroNfse}
                        </span>
                        <span className="text-xs font-semibold text-[#6B21A8] dark:text-[#D8B4FE] tabular-nums">
                          Competência {inv.competencia}
                        </span>
                        {inv.environment === 'homologacao' && (
                          <span className="text-[11px] font-medium text-amber-700 dark:text-amber-400">
                            · Homologação
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
                        <span>Emitida em {issuedDateLabel}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-semibold text-[#1E1B2E] dark:text-[#EDE8F7]">
                          R$ {Number(inv.valor).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleClientDownload(true)}
                        disabled={isBusy}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border border-[#DCD6E8] dark:border-[#342754] text-[#4B4463] dark:text-[#D8D0E8] hover:bg-[#F5F0FF] dark:hover:bg-[#2A1D47] transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
                      >
                        <ExternalLink size={14} />
                        Visualizar
                      </button>
                      <button
                        type="button"
                        onClick={() => handleClientDownload(false)}
                        disabled={isBusy}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-[#4C1D95] hover:bg-[#3B1578] text-white shadow-xs transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
                      >
                        {isBusy ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                        Baixar PDF
                      </button>
                    </div>
                  </div>
                );
              })}

              {invoices.length === 0 && (
                <p className="p-6 text-center text-[#6B6782] dark:text-[#A89EC0] text-sm">
                  Nenhuma nota fiscal emitida ainda. Assim que suas próximas notas forem geradas, o PDF ficará disponível aqui.
                </p>
              )}
            </div>
          </div>

          {/* Histórico de Pagamentos */}
          <div className="rs-card overflow-hidden">
            <div className="p-5 sm:p-6 border-b border-[#EFEBF7] dark:border-[#2E2348] bg-[#FAF9FC] dark:bg-[#1E1631]">
              <h2 className="text-lg sm:text-xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA]">Histórico de Pagamentos</h2>
            </div>
            <div className="divide-y divide-[#EFEBF7] dark:divide-[#2E2348]">
              {payments.map((p) => {
                const paymentDateStr = p.date;
                let paymentDate: Date | null = null;
                if (paymentDateStr) {
                  const isJustDate = typeof paymentDateStr === 'string' && paymentDateStr.length === 10;
                  paymentDate = isJustDate ? new Date(`${paymentDateStr}T12:00:00`) : new Date(paymentDateStr);
                }
                const refM = String(p.ref_month || p.month || (paymentDate ? paymentDate.getMonth() + 1 : '')).padStart(2, '0');
                const refY = p.ref_year || p.year || (paymentDate ? paymentDate.getFullYear() : '');
                const refComp = `${refM}/${refY}`;
                const matchedInvoice =
                  invoices.find((inv) => inv.paymentId && inv.paymentId === p.id) ||
                  invoices.find((inv) => inv.competencia === refComp);

                return (
                  <div
                    key={p.id}
                    className="p-4 sm:p-5 hover:bg-[#FAF8FF] dark:hover:bg-[#1E1631]/60 transition-colors flex flex-wrap justify-between items-center gap-4"
                  >
                    <div>
                      <div className="font-bold text-[#1E1B2E] dark:text-[#F4F1FA] text-sm sm:text-base tabular-nums">
                        Mês de Referência: {refComp}
                      </div>
                      <div className="text-xs text-[#6B6782] dark:text-[#A89EC0] flex items-center mt-1 tabular-nums">
                        <Calendar size={13} className="mr-1.5 text-[#6B21A8] dark:text-[#C084FC]" />
                        Pago em: {paymentDate ? paymentDate.toLocaleDateString('pt-BR') : 'Data Indisponível'}
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      {matchedInvoice && (
                        <button
                          type="button"
                          onClick={async () => {
                            setDownloadingInvoiceId(matchedInvoice.id);
                            try {
                              await triggerNfsePdfDownload(matchedInvoice);
                            } catch (err: any) {
                              toast.error(err?.message || 'Erro ao baixar PDF da NFS-e.');
                            } finally {
                              setDownloadingInvoiceId(null);
                            }
                          }}
                          disabled={downloadingInvoiceId === matchedInvoice.id}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#4C1D95] dark:text-[#D8B4FE] hover:bg-[#E9D5FF] dark:hover:bg-[#3B2666] transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
                          title={`Baixar PDF da NFS-e nº ${matchedInvoice.numeroNfse}`}
                        >
                          {downloadingInvoiceId === matchedInvoice.id ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <FileText size={13} />
                          )}
                          <span>NFS-e PDF</span>
                        </button>
                      )}
                      <div className="text-base sm:text-lg font-extrabold text-emerald-600 dark:text-emerald-400 tabular-nums">
                        R$ {Number(p.amount).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                      </div>
                    </div>
                  </div>
                );
              })}
              {payments.length === 0 && (
                <p className="p-8 text-center text-[#6B6782] dark:text-[#A89EC0] text-sm">
                  Nenhum pagamento registrado ainda.
                </p>
              )}
            </div>
          </div>
        </>
      ) : (
        <div className="p-8 text-center text-red-500 font-medium">
          <p>Erro ao carregar os dados.</p>
          <p className="text-sm mt-2 text-[#6B6782] dark:text-[#A89EC0]">
            Por favor, atualize a página ou verifique sua conexão.
          </p>
        </div>
      )}

      {/* Fullscreen Image Modal */}
      {fullscreenImage && (
        <div
          className="fixed inset-0 bg-black/90 z-[100] flex items-center justify-center p-4"
          onClick={() => setFullscreenImage(null)}
        >
          <button
            onClick={() => setFullscreenImage(null)}
            className="absolute top-4 right-4 text-white hover:text-gray-300 p-2 cursor-pointer"
            aria-label="Fechar foto"
          >
            <X size={32} />
          </button>
          <img
            src={fullscreenImage}
            alt="Foto em tela cheia"
            referrerPolicy="no-referrer"
            onClick={(e) => e.stopPropagation()}
            className="max-w-full max-h-[85vh] object-contain rounded-lg"
          />
          <a
            href={fullscreenImage}
            download={`visita_${new Date().getTime()}.jpg`}
            onClick={(e) => e.stopPropagation()}
            className="absolute bottom-8 bg-[#6B21A8] text-white px-6 py-3 rounded-full font-semibold hover:bg-[#7C3AED] transition-colors flex items-center shadow-lg"
          >
            <Download size={20} className="mr-2" />
            Baixar Foto
          </a>
        </div>
      )}
    </div>
  );
}
