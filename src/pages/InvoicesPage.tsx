import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  FileText,
  Clock,
  Receipt,
  AlertCircle,
  Plus,
  Layers,
  Download,
  MessageCircle,
  RefreshCw,
  Settings,
  Search,
  Check,
  X,
  CheckCircle2,
  XCircle,
  KeyRound,
  CloudDownload,
  Loader2,
  ExternalLink,
  RotateCcw,
  ChevronDown,
  ChevronUp,
  MapPin,
  ShieldCheck,
  AlertTriangle,
  Trash2,
  FileCode2,
  Calendar,
} from 'lucide-react';
import clsx from 'clsx';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { useFeedback } from '../contexts/FeedbackContext';
import {
  emitNfse,
  getNfseConfig,
  listNfseInvoices,
  dismissRejectedNfse,
  openNfsePdfPreview,
  triggerNfsePdfDownload,
  sendLatestNfseViaWhatsapp,
  sendBatchNfseViaWhatsapp,
  syncNfseFromAdn,
  importNfseByKey,
  getClientFiscalProfile,
  listClientFiscalProfiles,
  lookupCep,
  formatCepInput,
  formatCpfCnpjInput,
  buildFormattedAddressLine,
  validateTomadorFiscalData,
  previewNfseXmlExport,
  downloadNfseXmlBatch,
  type NfseEnvironment,
  type NfseFiscalConfig,
  type NfseInvoiceRecord,
  type ClientFiscalAddress,
  type ClientFiscalProfile,
  type BatchWhatsappManualItem,
  type NfseXmlExportFormat,
  type NfseXmlExportEnvFilter,
  type NfseXmlExportPreviewResult,
} from '../lib/nfseApi';
import { openWhatsApp, getEffectiveWhatsAppProvider } from '../lib/whatsapp';

interface ClientOption {
  id: string;
  name: string;
  phone: string;
  email: string;
  cpfCnpj: string;
  monthlyFee: number;
  extraAmount: number;
  extraReason: string;
  status: string;
  address: string;
  city: string;
  state: string;
  zip: string;
}

interface PaymentExtraRecord {
  clientId: string;
  amount: number;
  baseAmount: number;
  extraAmount: number;
  extraReason: string;
  refMonth: number;
  refYear: number;
}

interface BatchEmissionResultItem {
  clientId: string;
  clientName: string;
  amount: number;
  status: 'pending' | 'processing' | 'success' | 'error';
  numeroNfse?: string;
  error?: string;
}

const EMPTY_FISCAL_ADDRESS: ClientFiscalAddress = {
  cep: '',
  codigoMunicipioIbge: '',
  logradouro: '',
  numero: '',
  complemento: '',
  bairro: '',
  cidade: '',
  uf: '',
};

const MONTH_NAMES_PT = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
];

function formatCurrencyBR(value: number): string {
  return Number(value || 0).toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  });
}

function formatCompetenceLabel(comp: string): string {
  const match = /^(\d{2})\/(\d{4})$/.exec(String(comp || '').trim());
  if (!match) return comp || 'Período';
  const monthIdx = parseInt(match[1], 10) - 1;
  const year = match[2];
  const monthName = MONTH_NAMES_PT[monthIdx] || match[1];
  return `${monthName} de ${year}`;
}

function getCurrentCompetence(): { month: number; year: number; key: string } {
  const now = new Date();
  const month = now.getMonth() + 1;
  const year = now.getFullYear();
  return {
    month,
    year,
    key: `${String(month).padStart(2, '0')}/${year}`,
  };
}

function normalizeCompetenceKey(inv: NfseInvoiceRecord): string {
  if (/^\d{2}\/\d{4}$/.test(inv.competencia || '')) {
    return inv.competencia;
  }
  if (/^\d{4}-\d{2}/.test(inv.dataCompetencia || '')) {
    return `${inv.dataCompetencia.slice(5, 7)}/${inv.dataCompetencia.slice(0, 4)}`;
  }
  if (inv.issuedAt) {
    const d = new Date(inv.issuedAt);
    if (!Number.isNaN(d.getTime())) {
      return `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
    }
  }
  return '';
}

function getWhatsAppProviderLabel(provider: string): string {
  switch (provider) {
    case 'astracalls':
      return 'AstraCalls (Automático com PDF)';
    case 'evolution':
      return 'Evolution API (Automático com PDF)';
    case 'meta':
      return 'WhatsApp Oficial Meta (Automático com PDF)';
    default:
      return 'WhatsApp Web Manual';
  }
}

export default function InvoicesPage() {
  const navigate = useNavigate();
  const { userProfile } = useAuth();
  const { notify } = useFeedback();

  const currentComp = useMemo(() => getCurrentCompetence(), []);

  // Core Data State
  const [loading, setLoading] = useState(true);
  const [fiscalConfig, setFiscalConfig] = useState<NfseFiscalConfig | null>(null);
  const [invoices, setInvoices] = useState<NfseInvoiceRecord[]>([]);
  const [clients, setClients] = useState<ClientOption[]>([]);
  const [clientFiscalProfiles, setClientFiscalProfiles] = useState<Record<string, ClientFiscalProfile>>({});
  const [recentPayments, setRecentPayments] = useState<PaymentExtraRecord[]>([]);

  // Filter & Selection State
  // Inicia em "all" para exibir imediatamente todas as notas já emitidas e antigas; usuário pode filtrar por mês e ambiente
  const [selectedPeriod, setSelectedPeriod] = useState<string>('all');
  const [envFilter, setEnvFilter] = useState<'all' | NfseEnvironment>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'autorizada' | 'erro'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedInvoiceIds, setSelectedInvoiceIds] = useState<Set<string>>(new Set());

  // Busy Action States
  const [syncingAdn, setSyncingAdn] = useState(false);
  const [syncProgressText, setSyncProgressText] = useState('');
  const [busyPdfId, setBusyPdfId] = useState<string | null>(null);
  const [busyDownloadId, setBusyDownloadId] = useState<string | null>(null);
  const [busyWhatsappId, setBusyWhatsappId] = useState<string | null>(null);
  const [busyDismissId, setBusyDismissId] = useState<string | null>(null);
  const [sendingBatchWhatsapp, setSendingBatchWhatsapp] = useState(false);

  // Single Emission Modal State
  const [showSingleModal, setShowSingleModal] = useState(false);
  const [singleClientId, setSingleClientId] = useState('');
  const [singleClientSearch, setSingleClientSearch] = useState('');
  const [singleAmount, setSingleAmount] = useState('');
  const [singleRefMonth, setSingleRefMonth] = useState(currentComp.month);
  const [singleRefYear, setSingleRefYear] = useState(currentComp.year);
  const [singleDescription, setSingleDescription] = useState('');
  const [singleDocOverride, setSingleDocOverride] = useState('');
  const [singleEmailOverride, setSingleEmailOverride] = useState('');
  const [singleAddressSummary, setSingleAddressSummary] = useState('');
  const [singleFiscalAddress, setSingleFiscalAddress] = useState<ClientFiscalAddress>(EMPTY_FISCAL_ADDRESS);
  const [showSingleAddressEditor, setShowSingleAddressEditor] = useState(false);
  const [lookingUpSingleCep, setLookingUpSingleCep] = useState(false);
  const [loadingSingleProfile, setLoadingSingleProfile] = useState(false);
  const [emittingSingle, setEmittingSingle] = useState(false);

  // Batch Emission Modal State
  const [showBatchModal, setShowBatchModal] = useState(false);
  const [batchSearch, setBatchSearch] = useState('');
  const [batchFilterMode, setBatchFilterMode] = useState<'all' | 'pending' | 'selected'>('all');
  const [batchRefMonth, setBatchRefMonth] = useState(currentComp.month);
  const [batchRefYear, setBatchRefYear] = useState(currentComp.year);
  const [batchDescriptionBase, setBatchDescriptionBase] = useState('');
  const [batchSelectedIds, setBatchSelectedIds] = useState<Set<string>>(new Set());
  const [batchAmounts, setBatchAmounts] = useState<Record<string, string>>({});
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchResults, setBatchResults] = useState<BatchEmissionResultItem[]>([]);

  // Sync & Import Modal State (padrão em Produção para trazer o histórico oficial da empresa)
  const [showSyncModal, setShowSyncModal] = useState(false);
  const [syncEnv, setSyncEnv] = useState<NfseEnvironment>('producao');
  const [importKeyInput, setImportKeyInput] = useState('');
  const [importingKey, setImportingKey] = useState(false);

  // Accounting XML Batch Export Modal State
  const [showXmlExportModal, setShowXmlExportModal] = useState(false);
  const [xmlStartDate, setXmlStartDate] = useState(() => {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    return `${y}-${m}-01`;
  });
  const [xmlEndDate, setXmlEndDate] = useState(() => {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  });
  const [xmlEnvFilter, setXmlEnvFilter] = useState<NfseXmlExportEnvFilter>('producao');
  const [xmlFormat, setXmlFormat] = useState<NfseXmlExportFormat>('zip');
  const [xmlSyncBeforeSearch, setXmlSyncBeforeSearch] = useState(true);
  const [xmlSearching, setXmlSearching] = useState(false);
  const [xmlDownloading, setXmlDownloading] = useState(false);
  const [xmlPreview, setXmlPreview] = useState<NfseXmlExportPreviewResult | null>(null);

  // Manual WhatsApp Queue Modal State (when Settings provider is 'manual')
  const [manualWhatsappQueue, setManualWhatsappQueue] = useState<BatchWhatsappManualItem[]>([]);

  // Company Display Name (ALWAYS real company name, never hardcoded demo name)
  const companyName = useMemo(() => {
    const waName = userProfile?.whatsappSettings?.companyName?.trim();
    if (waName) return waName;
    if (fiscalConfig?.razaoSocial?.trim()) return fiscalConfig.razaoSocial.trim();
    return 'RS Piscinas';
  }, [userProfile?.whatsappSettings?.companyName, fiscalConfig?.razaoSocial]);

  const activeWhatsappProvider = useMemo(
    () => getEffectiveWhatsAppProvider(userProfile?.whatsappSettings),
    [userProfile?.whatsappSettings]
  );

  // Load Clients, Fiscal Config & Invoices
  const loadPageData = useCallback(
    async (silent = false) => {
      if (!userProfile?.uid) return;
      if (!silent) setLoading(true);
      try {
        const adminId = userProfile.role === 'admin' ? userProfile.uid : userProfile.adminId;

        const [cfgRes, invRes, profilesRes, clientsQuery, paymentsQuery] = await Promise.allSettled([
          getNfseConfig(),
          listNfseInvoices(),
          listClientFiscalProfiles(),
          supabase
            .from('clients')
            .select('*')
            .eq('admin_id', adminId)
            .order('name', { ascending: true }),
          supabase
            .from('payments')
            .select('*')
            .eq('admin_id', adminId)
            .order('paid_date', { ascending: false })
            .limit(500),
        ]);

        if (cfgRes.status === 'fulfilled') {
          setFiscalConfig(cfgRes.value);
        }
        if (invRes.status === 'fulfilled') {
          setInvoices(invRes.value || []);
        }
        if (profilesRes.status === 'fulfilled') {
          setClientFiscalProfiles(profilesRes.value || {});
        }
        if (clientsQuery.status === 'fulfilled') {
          if (clientsQuery.value.error) {
            console.error('[InvoicesPage] Erro ao carregar clientes:', clientsQuery.value.error);
            notify({
              type: 'error',
              title: 'Erro ao carregar clientes',
              message: clientsQuery.value.error.message || 'Não foi possível listar os clientes cadastrados.',
            });
          } else {
            const mapped: ClientOption[] = (clientsQuery.value.data || []).map((c: any) => {
              const isInactive =
                c.active === false ||
                String(c.status || '').toLowerCase() === 'inativo' ||
                String(c.status || '').toLowerCase() === 'cancelado';
              return {
                id: String(c.id),
                name: String(c.name || 'Cliente sem nome'),
                phone: String(c.phone || ''),
                email: String(c.email || ''),
                cpfCnpj: String(c.cpf_cnpj || ''),
                monthlyFee: Number(c.monthly_price ?? c.monthly_fee ?? c.monthlyFee ?? 0) || 0,
                extraAmount: Number(c.extra_amount ?? c.extraAmount ?? 0) || 0,
                extraReason: String(c.extra_reason ?? c.extraReason ?? ''),
                status: isInactive ? 'inativo' : 'ativo',
                address: String(c.address || ''),
                city: String(c.city || ''),
                state: String(c.state || ''),
                zip: String(c.zip || ''),
              };
            });
            setClients(mapped);
          }
        }
        if (paymentsQuery.status === 'fulfilled' && !paymentsQuery.value.error) {
          const mappedPayments: PaymentExtraRecord[] = (paymentsQuery.value.data || []).map((p: any) => ({
            clientId: String(p.client_id || ''),
            amount: Number(p.amount || 0) || 0,
            baseAmount: Number(p.base_amount || 0) || 0,
            extraAmount: Number(p.extra_amount || 0) || 0,
            extraReason: String(p.extra_reason || ''),
            refMonth: Number(p.ref_month || p.month || 0) || 0,
            refYear: Number(p.ref_year || p.year || 0) || 0,
          }));
          setRecentPayments(mappedPayments);
        }
      } catch (err: any) {
        notify({
          type: 'error',
          title: 'Erro ao carregar notas fiscais',
          message: err?.message || 'Não foi possível carregar os dados fiscais.',
        });
      } finally {
        setLoading(false);
      }
    },
    [userProfile?.uid, userProfile?.role, userProfile?.adminId, notify]
  );

  useEffect(() => {
    loadPageData();
  }, [loadPageData]);

  useEffect(() => {
    const onGlobalRefresh = () => {
      loadPageData(true);
    };
    window.addEventListener('app-global-refresh', onGlobalRefresh);
    return () => window.removeEventListener('app-global-refresh', onGlobalRefresh);
  }, [loadPageData]);

  // Build Period Options (Todos os períodos + last 18 months + any historical months in invoices)
  const periodOptions = useMemo(() => {
    const keys = new Set<string>();
    const now = new Date();
    for (let offset = 0; offset < 18; offset++) {
      const d = new Date(now.getFullYear(), now.getMonth() - offset, 1);
      keys.add(`${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`);
    }
    for (const inv of invoices) {
      const comp = normalizeCompetenceKey(inv);
      if (comp) keys.add(comp);
    }

    const sortedKeys = Array.from(keys).sort((a, b) => {
      const [am, ay] = a.split('/').map(Number);
      const [bm, by] = b.split('/').map(Number);
      if (by !== ay) return by - ay;
      return bm - am;
    });

    return [
      { value: 'all', label: 'Todos os períodos (Histórico completo)' },
      ...sortedKeys.map((k) => ({ value: k, label: formatCompetenceLabel(k) })),
    ];
  }, [invoices]);

  // Active clients for pending calculation
  const activeClients = useMemo(
    () =>
      clients.filter(
        (c) => c.status !== 'inativo' && c.status !== 'cancelado' && c.status !== 'arquivado'
      ),
    [clients]
  );

  // Counts by environment
  const envCounts = useMemo(() => {
    let producao = 0;
    let homologacao = 0;
    for (const inv of invoices) {
      if (inv.environment === 'producao') producao++;
      else homologacao++;
    }
    return { producao, homologacao, total: invoices.length };
  }, [invoices]);

  // Invoices matching selected environment
  const envScopedInvoices = useMemo(() => {
    if (envFilter === 'all') return invoices;
    return invoices.filter((inv) => inv.environment === envFilter);
  }, [invoices, envFilter]);

  // Invoices matching selected period + environment
  const periodInvoices = useMemo(() => {
    if (selectedPeriod === 'all') return envScopedInvoices;
    return envScopedInvoices.filter((inv) => normalizeCompetenceKey(inv) === selectedPeriod);
  }, [envScopedInvoices, selectedPeriod]);

  // KPI Metrics (scoped to selected environment & period)
  const kpis = useMemo(() => {
    const authorized = periodInvoices.filter((inv) => inv.status === 'autorizada');
    const rejected = periodInvoices.filter((inv) => inv.status === 'erro');
    const totalValue = authorized.reduce((acc, inv) => acc + Number(inv.valor || 0), 0);

    // Reference month for "Aguardando emissão": selected month, or current month when viewing all periods
    const pendingCompKey = selectedPeriod === 'all' ? currentComp.key : selectedPeriod;
    const issuedClientIdsInComp = new Set(
      envScopedInvoices
        .filter((inv) => inv.status === 'autorizada' && normalizeCompetenceKey(inv) === pendingCompKey)
        .map((inv) => inv.clientId)
    );
    const waitingCount = activeClients.filter((c) => !issuedClientIdsInComp.has(c.id)).length;

    return {
      authorizedCount: authorized.length,
      waitingCount,
      waitingCompKey: pendingCompKey,
      totalValue,
      rejectedCount: rejected.length,
    };
  }, [periodInvoices, envScopedInvoices, selectedPeriod, currentComp.key, activeClients]);

  // Filtered table rows
  const displayedInvoices = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return periodInvoices.filter((inv) => {
      if (statusFilter !== 'all' && inv.status !== statusFilter) return false;
      if (!q) return true;
      return (
        inv.clientName.toLowerCase().includes(q) ||
        inv.numeroNfse.toLowerCase().includes(q) ||
        (inv.clientDocument || '').toLowerCase().includes(q) ||
        (inv.competencia || '').toLowerCase().includes(q) ||
        (inv.chaveAcesso || '').toLowerCase().includes(q)
      );
    });
  }, [periodInvoices, statusFilter, searchQuery]);

  // Selectable rows (only authorized invoices)
  const selectableVisibleIds = useMemo(
    () => displayedInvoices.filter((inv) => inv.status === 'autorizada').map((inv) => inv.id),
    [displayedInvoices]
  );

  const allVisibleSelected =
    selectableVisibleIds.length > 0 &&
    selectableVisibleIds.every((id) => selectedInvoiceIds.has(id));

  const toggleSelectAllVisible = () => {
    setSelectedInvoiceIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        selectableVisibleIds.forEach((id) => next.delete(id));
      } else {
        selectableVisibleIds.forEach((id) => next.add(id));
      }
      return next;
    });
  };

  const toggleSelectInvoice = (id: string) => {
    setSelectedInvoiceIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // ---- ADN Sync & Key Import Handlers ----
  const handleSyncAdn = async (fullSync = false, targetEnv: NfseEnvironment = syncEnv) => {
    setSyncingAdn(true);
    const envDisplay = targetEnv === 'producao' ? 'Produção' : 'Homologação';
    setSyncProgressText(`Conectando ao Portal Nacional (${envDisplay})...`);
    try {
      const MAX_CHUNKS = 25;
      let totalImported = 0;
      let totalUpdated = 0;
      let totalCanceled = 0;
      let totalFetched = 0;
      let totalSkippedReceived = 0;
      let lastNsu = 0;
      let reachedChunkLimit = false;

      for (let chunk = 0; chunk < MAX_CHUNKS; chunk++) {
        setSyncProgressText(
          chunk === 0
            ? `Consultando Portal Nacional (${envDisplay})...`
            : `Sincronizando ${envDisplay} · Lote ${chunk + 1} · ${totalImported} nota(s) importada(s) (NSU ${lastNsu})...`
        );

        const res = await syncNfseFromAdn({
          fullSync: chunk === 0 ? fullSync : false,
          environment: targetEnv,
        });

        totalImported += Number(res.importedCount || 0);
        totalUpdated += Number(res.updatedCount || 0);
        totalCanceled += Number(res.canceledCount || 0);
        totalFetched += Number(res.fetchedDocsCount || 0);
        totalSkippedReceived += Number(res.skippedReceivedCount || 0);
        lastNsu = Number(res.lastNsu || lastNsu);

        setInvoices(res.invoices || []);

        if (!res.hasMore) {
          break;
        }
        if (chunk === MAX_CHUNKS - 1) {
          reachedChunkLimit = true;
        }
      }

      const freshCfg = await getNfseConfig().catch(() => null);
      if (freshCfg) setFiscalConfig(freshCfg);

      // Se o usuário estava filtrando pelo outro ambiente e importou notas, exibe o ambiente sincronizado
      if (totalImported > 0 && envFilter !== 'all' && envFilter !== targetEnv) {
        setEnvFilter(targetEnv);
      }

      const parts: string[] = [];
      if (totalImported > 0) parts.push(`${totalImported} nota(s) importada(s)`);
      if (totalUpdated > 0) parts.push(`${totalUpdated} atualizada(s)`);
      if (totalCanceled > 0) parts.push(`${totalCanceled} cancelamento(s)`);

      let summaryMsg =
        parts.length > 0
          ? `${parts.join(', ')} do Portal Nacional (${envDisplay}).`
          : totalSkippedReceived > 0
            ? `Nenhuma nota emitida nova encontrada (${totalSkippedReceived} documento(s) de fornecedores ignorados) em ${envDisplay}.`
            : `Nenhuma nota nova encontrada no Portal Nacional (${envDisplay}, NSU ${lastNsu}). Todas as notas emitidas já estão no histórico.`;

      if (reachedChunkLimit) {
        summaryMsg += ' Ainda há registros antigos na fila — clique em "Buscar novas notas" para continuar de onde parou.';
      }

      notify({
        type: 'success',
        title: `Sincronização concluída (${envDisplay})`,
        message: summaryMsg,
      });
      setShowSyncModal(false);
    } catch (err: any) {
      notify({
        type: 'error',
        title: `Falha ao sincronizar (${envDisplay})`,
        message: err?.message || 'Verifique o Certificado Digital A1 e tente novamente.',
      });
    } finally {
      setSyncingAdn(false);
      setSyncProgressText('');
    }
  };

  const handleImportByKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const digits = importKeyInput.trim().replace(/^NFS/i, '').replace(/\D/g, '');
    if (digits.length !== 50) {
      notify({
        type: 'warning',
        title: 'Chave de acesso inválida',
        message: 'A Chave de Acesso da NFS-e Nacional deve conter exatamente 50 dígitos numéricos.',
      });
      return;
    }

    setImportingKey(true);
    try {
      const res = await importNfseByKey(digits, syncEnv);
      await loadPageData(true);
      setImportKeyInput('');
      setShowSyncModal(false);
      notify({
        type: 'success',
        title: 'Nota fiscal importada',
        message: `NFS-e nº ${res.invoice.numeroNfse} (${res.invoice.clientName}) adicionada ao histórico (${syncEnv === 'producao' ? 'Produção' : 'Homologação'}).`,
      });
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Não foi possível importar a nota',
        message: err?.message || 'Verifique a chave informada e o ambiente selecionado.',
      });
    } finally {
      setImportingKey(false);
    }
  };

  // ---- Accounting XML Batch Export Handlers ----
  const applyXmlDatePreset = (preset: 'last7' | 'currentMonth' | 'previousMonth') => {
    const now = new Date();
    const toYmd = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    if (preset === 'last7') {
      const start = new Date(now);
      start.setDate(start.getDate() - 6);
      setXmlStartDate(toYmd(start));
      setXmlEndDate(toYmd(now));
    } else if (preset === 'currentMonth') {
      const start = new Date(now.getFullYear(), now.getMonth(), 1);
      setXmlStartDate(toYmd(start));
      setXmlEndDate(toYmd(now));
    } else {
      const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const end = new Date(now.getFullYear(), now.getMonth(), 0);
      setXmlStartDate(toYmd(start));
      setXmlEndDate(toYmd(end));
    }
    setXmlPreview(null);
  };

  const handleOpenXmlExportModal = () => {
    setXmlPreview(null);
    setShowXmlExportModal(true);
  };

  const handleSearchXmlPeriod = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!xmlStartDate || !xmlEndDate) {
      notify({
        type: 'warning',
        title: 'Informe as datas',
        message: 'Selecione a data inicial e a data final para pesquisar as notas.',
      });
      return;
    }
    if (xmlStartDate > xmlEndDate) {
      notify({
        type: 'warning',
        title: 'Período inválido',
        message: 'A data inicial não pode ser maior que a data final.',
      });
      return;
    }

    setXmlSearching(true);
    try {
      const result = await previewNfseXmlExport({
        startDate: xmlStartDate,
        endDate: xmlEndDate,
        environment: xmlEnvFilter,
        syncBeforeExport: Boolean(xmlSyncBeforeSearch && certConfigured),
      });
      setXmlPreview(result);

      if (result.syncedNewCount > 0) {
        const refreshed = await listNfseInvoices().catch(() => null);
        if (refreshed) setInvoices(refreshed);
      }

      if (result.count === 0) {
        notify({
          type: 'info',
          title: 'Nenhuma nota no período',
          message: `Não foram encontradas notas autorizadas entre ${xmlStartDate.split('-').reverse().join('/')} e ${xmlEndDate.split('-').reverse().join('/')}.`,
        });
      }
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Erro ao pesquisar período',
        message: err?.message || 'Não foi possível consultar as notas desse período.',
      });
    } finally {
      setXmlSearching(false);
    }
  };

  const handleDownloadXmlPeriod = async () => {
    if (!xmlStartDate || !xmlEndDate) {
      notify({
        type: 'warning',
        title: 'Informe as datas',
        message: 'Selecione a data inicial e a data final.',
      });
      return;
    }
    if (xmlStartDate > xmlEndDate) {
      notify({
        type: 'warning',
        title: 'Período inválido',
        message: 'A data inicial não pode ser maior que a data final.',
      });
      return;
    }

    setXmlDownloading(true);
    try {
      // Se o usuário ainda não pesquisou o período atual, pesquisa (e sincroniza se marcado) antes de baixar
      let activePreview = xmlPreview;
      if (
        !activePreview ||
        activePreview.startDate !== xmlStartDate ||
        activePreview.endDate !== xmlEndDate ||
        activePreview.environment !== xmlEnvFilter
      ) {
        activePreview = await previewNfseXmlExport({
          startDate: xmlStartDate,
          endDate: xmlEndDate,
          environment: xmlEnvFilter,
          syncBeforeExport: Boolean(xmlSyncBeforeSearch && certConfigured),
        });
        setXmlPreview(activePreview);
        if (activePreview.syncedNewCount > 0) {
          const refreshed = await listNfseInvoices().catch(() => null);
          if (refreshed) setInvoices(refreshed);
        }
      }

      if (!activePreview || activePreview.count === 0) {
        notify({
          type: 'warning',
          title: 'Nenhuma nota para exportar',
          message: 'Nenhuma nota fiscal autorizada foi encontrada nesse intervalo de datas.',
        });
        return;
      }

      const res = await downloadNfseXmlBatch({
        startDate: xmlStartDate,
        endDate: xmlEndDate,
        environment: xmlEnvFilter,
        format: xmlFormat,
      });

      const exportedTotal = res.count ?? activePreview.count;
      notify({
        type: 'success',
        title: xmlFormat === 'zip' ? 'Pacote ZIP de XMLs gerado' : 'Arquivo XML consolidado gerado',
        message: `${res.fileName} baixado com ${exportedTotal} ${exportedTotal === 1 ? 'nota fiscal' : 'notas fiscais'} pronta(s) para envio à contabilidade.${res.missing ? ` (${res.missing} nota(s) sem XML disponível no portal.)` : ''}`,
      });
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Erro ao baixar XML',
        message: err?.message || 'Não foi possível gerar o arquivo XML para download.',
      });
    } finally {
      setXmlDownloading(false);
    }
  };

  // ---- Row Actions: PDF Preview, Download & WhatsApp ----
  const handlePreviewPdf = async (inv: NfseInvoiceRecord) => {
    setBusyPdfId(inv.id);
    try {
      await openNfsePdfPreview(inv);
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Erro ao abrir PDF',
        message: err?.message || 'Não foi possível abrir o DANFSe desta nota.',
      });
    } finally {
      setBusyPdfId(null);
    }
  };

  const handleDownloadPdf = async (inv: NfseInvoiceRecord) => {
    setBusyDownloadId(inv.id);
    try {
      await triggerNfsePdfDownload(inv);
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Erro ao baixar PDF',
        message: err?.message || 'Não foi possível baixar o DANFSe desta nota.',
      });
    } finally {
      setBusyDownloadId(null);
    }
  };

  const handleSendSingleWhatsapp = async (inv: NfseInvoiceRecord) => {
    setBusyWhatsappId(inv.id);
    try {
      const res = await sendLatestNfseViaWhatsapp(inv.clientId, inv.id);
      if (res.mode === 'manual' && res.phone) {
        openWhatsApp(res.phone, res.message);
        notify({
          type: 'info',
          title: 'WhatsApp Web aberto',
          message: `Mensagem preparada para ${inv.clientName} seguindo as configurações de mensagens. Baixe o PDF caso queira anexá-lo manualmente.`,
        });
      } else {
        notify({
          type: 'success',
          title: 'Nota enviada no WhatsApp',
          message: res.message,
        });
      }
      await loadPageData(true);
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Falha no envio via WhatsApp',
        message: err?.message || 'Não foi possível enviar esta nota pelo WhatsApp.',
      });
    } finally {
      setBusyWhatsappId(null);
    }
  };

  const handleSendSelectedWhatsapp = async () => {
    const ids = Array.from(selectedInvoiceIds);
    if (ids.length === 0) {
      notify({
        type: 'warning',
        title: 'Nenhuma nota selecionada',
        message: 'Marque ao menos uma nota fiscal autorizada na lista para enviar pelo WhatsApp.',
      });
      return;
    }

    setSendingBatchWhatsapp(true);
    try {
      const res = await sendBatchNfseViaWhatsapp(ids);
      if (res.mode === 'manual' && res.manualItems.length > 0) {
        setManualWhatsappQueue(res.manualItems);
        notify({
          type: 'info',
          title: 'Fila de envio preparada',
          message: `${res.manualItems.length} mensagem(ns) prontas no modo WhatsApp Web Manual. Clique em cada item para abrir a conversa.`,
        });
      } else {
        notify({
          type: res.failedCount > 0 ? 'warning' : 'success',
          title: 'Envio em lote concluído',
          message:
            res.failedCount > 0
              ? `${res.sentCount} nota(s) enviada(s) com sucesso e ${res.failedCount} com falha (verifique clientes sem telefone).`
              : `${res.sentCount} nota(s) fiscal(is) enviada(s) em PDF via ${getWhatsAppProviderLabel(res.mode)}!`,
        });
      }
      setSelectedInvoiceIds(new Set());
      await loadPageData(true);
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Erro no envio em lote',
        message: err?.message || 'Falha ao disparar o envio de notas pelo WhatsApp.',
      });
    } finally {
      setSendingBatchWhatsapp(false);
    }
  };

  // Helper: calcula o valor total da NFS-e (mensalidade + valor extra pendente ou já pago na competência)
  const resolveClientTotalForCompetence = useCallback(
    (client: ClientOption, refMonth: number, refYear: number) => {
      if (client.extraAmount > 0) {
        return {
          base: client.monthlyFee,
          extra: client.extraAmount,
          total: client.monthlyFee + client.extraAmount,
          extraReason: client.extraReason,
        };
      }

      const matchedPayment = recentPayments.find(
        (p) => p.clientId === client.id && p.refMonth === refMonth && p.refYear === refYear
      );
      if (matchedPayment) {
        const payExtra =
          matchedPayment.extraAmount > 0
            ? matchedPayment.extraAmount
            : Math.max(0, matchedPayment.amount - (matchedPayment.baseAmount || client.monthlyFee));
        if (payExtra > 0) {
          const baseVal = matchedPayment.baseAmount > 0 ? matchedPayment.baseAmount : client.monthlyFee;
          const totalVal = matchedPayment.amount > 0 ? matchedPayment.amount : baseVal + payExtra;
          return {
            base: baseVal,
            extra: payExtra,
            total: totalVal,
            extraReason: matchedPayment.extraReason,
          };
        }
      }

      return {
        base: client.monthlyFee,
        extra: 0,
        total: client.monthlyFee,
        extraReason: '',
      };
    },
    [recentPayments]
  );

  const updateSingleAddressField = (field: keyof ClientFiscalAddress, value: string) => {
    setSingleFiscalAddress((prev) => {
      const next: ClientFiscalAddress = {
        ...prev,
        [field]:
          field === 'cep'
            ? formatCepInput(value)
            : field === 'uf'
            ? value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2)
            : field === 'codigoMunicipioIbge'
            ? value.replace(/\D/g, '').slice(0, 7)
            : value,
      };
      const line = buildFormattedAddressLine(next);
      if (line) setSingleAddressSummary(line);
      return next;
    });
  };

  const handleSingleCepLookup = async (rawCep?: string) => {
    const cepDigits = (rawCep ?? singleFiscalAddress.cep).replace(/\D/g, '');
    if (cepDigits.length !== 8) {
      notify({
        type: 'warning',
        title: 'CEP inválido',
        message: 'Informe um CEP com 8 dígitos para buscar o endereço e o código IBGE.',
      });
      return;
    }
    setLookingUpSingleCep(true);
    try {
      const result = await lookupCep(cepDigits);
      setSingleFiscalAddress((prev) => {
        const next: ClientFiscalAddress = {
          ...prev,
          cep: formatCepInput(result.cep),
          codigoMunicipioIbge: result.codigoMunicipioIbge || prev.codigoMunicipioIbge,
          logradouro: result.logradouro || prev.logradouro,
          complemento: result.complemento || prev.complemento,
          bairro: result.bairro || prev.bairro,
          cidade: result.cidade || prev.cidade,
          uf: result.uf || prev.uf,
        };
        const line = buildFormattedAddressLine(next);
        if (line) setSingleAddressSummary(line);
        return next;
      });
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'CEP não encontrado',
        message: err?.message || 'Não foi possível localizar o CEP informado.',
      });
    } finally {
      setLookingUpSingleCep(false);
    }
  };

  const selectedSingleClient = useMemo(
    () => clients.find((c) => c.id === singleClientId) || null,
    [clients, singleClientId]
  );

  const singleTomadorValidation = useMemo(() => {
    if (!singleClientId) return null;
    return validateTomadorFiscalData({
      name: selectedSingleClient?.name,
      cpfCnpj: singleDocOverride,
      address: singleFiscalAddress,
    });
  }, [singleClientId, selectedSingleClient?.name, singleDocOverride, singleFiscalAddress]);

  // ---- Single Emission Modal Helpers ----
  const selectClientForSingleModal = useCallback(
    async (
      clientId: string,
      overrideAmount?: number,
      overrideDesc?: string,
      monthOverride?: number,
      yearOverride?: number
    ) => {
      setSingleClientId(clientId);
      const found = clients.find((c) => c.id === clientId);
      if (!found) return;

      const m = monthOverride ?? singleRefMonth;
      const y = yearOverride ?? singleRefYear;
      const pricing = resolveClientTotalForCompetence(found, m, y);

      setSingleAmount(
        overrideAmount !== undefined && overrideAmount > 0
          ? String(overrideAmount.toFixed(2))
          : pricing.total > 0
            ? String(pricing.total.toFixed(2))
            : ''
      );
      setSingleDocOverride(found.cpfCnpj ? formatCpfCnpjInput(found.cpfCnpj) : '');
      setSingleEmailOverride(found.email || '');
      setSingleAddressSummary(found.address || '');
      setSingleFiscalAddress({
        ...EMPTY_FISCAL_ADDRESS,
        cep: found.zip ? formatCepInput(found.zip) : '',
        cidade: found.city || '',
        uf: found.state || '',
      });
      setShowSingleAddressEditor(false);

      if (overrideDesc) {
        setSingleDescription(overrideDesc);
      } else {
        const compLabel = `${String(m).padStart(2, '0')}/${y}`;
        const baseText = `${fiscalConfig?.descricaoPadrao || 'Limpeza e manutenção de piscinas'} - Competência ${compLabel}`;
        setSingleDescription(
          pricing.extra > 0 && pricing.extraReason
            ? `${baseText} (Inclui extra: ${pricing.extraReason})`
            : baseText
        );
      }

      setLoadingSingleProfile(true);
      try {
        const profile = await getClientFiscalProfile(clientId);
        const resolvedDoc = profile.cpfCnpj ? formatCpfCnpjInput(profile.cpfCnpj) : found.cpfCnpj ? formatCpfCnpjInput(found.cpfCnpj) : '';
        if (profile.cpfCnpj) setSingleDocOverride(formatCpfCnpjInput(profile.cpfCnpj));
        if (profile.email) setSingleEmailOverride(profile.email);
        const mergedAddr: ClientFiscalAddress = profile.address
          ? {
              cep: profile.address.cep ? formatCepInput(profile.address.cep) : '',
              codigoMunicipioIbge: profile.address.codigoMunicipioIbge || '',
              logradouro: profile.address.logradouro || '',
              numero: profile.address.numero || '',
              complemento: profile.address.complemento || '',
              bairro: profile.address.bairro || '',
              cidade: profile.address.cidade || '',
              uf: profile.address.uf || '',
            }
          : {
              ...EMPTY_FISCAL_ADDRESS,
              cep: found.zip ? formatCepInput(found.zip) : '',
              cidade: found.city || '',
              uf: found.state || '',
            };
        setSingleFiscalAddress(mergedAddr);
        const line = buildFormattedAddressLine(mergedAddr);
        if (line) setSingleAddressSummary(line);

        const check = validateTomadorFiscalData({
          name: found.name,
          cpfCnpj: resolvedDoc,
          address: mergedAddr,
        });
        if (
          check.missingRequired.some(
            (i) => i.field === 'logradouro' || i.field === 'codigoMunicipioIbge'
          )
        ) {
          setShowSingleAddressEditor(true);
        }
      } catch {
        // Fallback to basic client row fields silently
      } finally {
        setLoadingSingleProfile(false);
      }
    },
    [clients, singleRefMonth, singleRefYear, resolveClientTotalForCompetence, fiscalConfig?.descricaoPadrao]
  );

  const openSingleEmissionModal = (prefill?: {
    clientId?: string;
    amount?: number;
    competencia?: string;
    description?: string;
  }) => {
    const compMatch = /^(\d{2})\/(\d{4})$/.exec(prefill?.competencia || '');
    const targetMonth = compMatch ? parseInt(compMatch[1], 10) : currentComp.month;
    const targetYear = compMatch ? parseInt(compMatch[2], 10) : currentComp.year;
    setSingleRefMonth(targetMonth);
    setSingleRefYear(targetYear);
    setSingleClientSearch('');

    const baseDesc =
      prefill?.description ||
      `${fiscalConfig?.descricaoPadrao || 'Limpeza e manutenção de piscinas'} - Competência ${String(targetMonth).padStart(2, '0')}/${targetYear}`;
    setSingleDescription(baseDesc);

    setShowSingleModal(true);

    if (prefill?.clientId) {
      selectClientForSingleModal(prefill.clientId, prefill.amount, prefill.description, targetMonth, targetYear);
    } else {
      setSingleClientId('');
      setSingleAmount('');
      setSingleDocOverride('');
      setSingleEmailOverride('');
      setSingleAddressSummary('');
      setSingleFiscalAddress(EMPTY_FISCAL_ADDRESS);
      setShowSingleAddressEditor(false);
    }
  };

  const handleEmitSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!singleClientId) {
      notify({ type: 'warning', title: 'Selecione um cliente', message: 'Escolha o cliente para emitir a NFS-e.' });
      return;
    }

    // Pré-validação obrigatória dos dados do tomador (CPF/CNPJ, logradouro e código IBGE)
    const validation = validateTomadorFiscalData({
      name: selectedSingleClient?.name,
      cpfCnpj: singleDocOverride,
      address: singleFiscalAddress,
    });
    if (!validation.isValid) {
      if (
        validation.missingRequired.some(
          (i) => i.field === 'logradouro' || i.field === 'codigoMunicipioIbge'
        )
      ) {
        setShowSingleAddressEditor(true);
      }
      notify({
        type: 'warning',
        title: 'Dados obrigatórios do tomador incompletos',
        message: validation.summaryMessage,
      });
      return;
    }

    const numericVal = parseFloat(String(singleAmount).replace(',', '.'));
    if (!Number.isFinite(numericVal) || numericVal <= 0) {
      notify({ type: 'warning', title: 'Valor inválido', message: 'Informe um valor maior que R$ 0,00.' });
      return;
    }

    setEmittingSingle(true);
    try {
      const issued = await emitNfse({
        clientId: singleClientId,
        amount: numericVal,
        refMonth: singleRefMonth,
        refYear: singleRefYear,
        description: singleDescription.trim() || undefined,
        clientDocumentOverride: singleDocOverride.trim() || undefined,
        clientEmailOverride: singleEmailOverride.trim() || undefined,
        clientAddressOverride: {
          ...singleFiscalAddress,
          cep: singleFiscalAddress.cep.replace(/\D/g, '').slice(0, 8),
          codigoMunicipioIbge: singleFiscalAddress.codigoMunicipioIbge.replace(/\D/g, '').slice(0, 7),
        },
      });

      notify({
        type: 'success',
        title: 'NFS-e autorizada!',
        message: `Nota nº ${issued.numeroNfse} emitida com sucesso para ${issued.clientName} (${formatCurrencyBR(issued.valor)}).`,
      });
      setShowSingleModal(false);
      await loadPageData(true);
    } catch (err: any) {
      notify({
        type: 'error',
        title: 'Emissão rejeitada pela SEFIN Nacional',
        message: err?.message || 'Não foi possível autorizar esta nota fiscal.',
      });
      // Recarrega para refletir nota rejeitada no indicador "Notas rejeitadas"
      await loadPageData(true);
    } finally {
      setEmittingSingle(false);
    }
  };

  // ---- Batch Emission Modal Helpers ----
  const batchCompetenceKey = `${String(batchRefMonth).padStart(2, '0')}/${batchRefYear}`;

  const issuedInBatchMonthSet = useMemo(() => {
    return new Set(
      invoices
        .filter((inv) => inv.status === 'autorizada' && normalizeCompetenceKey(inv) === batchCompetenceKey)
        .map((inv) => inv.clientId)
    );
  }, [invoices, batchCompetenceKey]);

  const buildBatchAmountsForCompetence = useCallback(
    (m: number, y: number) => {
      const next: Record<string, string> = {};
      for (const c of clients) {
        const pricing = resolveClientTotalForCompetence(c, m, y);
        next[c.id] = pricing.total > 0 ? pricing.total.toFixed(2) : '';
      }
      return next;
    },
    [clients, resolveClientTotalForCompetence]
  );

  const openBatchEmissionModal = (initialFilter: 'all' | 'pending' = 'all') => {
    const refComp = selectedPeriod !== 'all' ? selectedPeriod : currentComp.key;
    const match = /^(\d{2})\/(\d{4})$/.exec(refComp);
    const m = match ? parseInt(match[1], 10) : currentComp.month;
    const y = match ? parseInt(match[2], 10) : currentComp.year;

    setBatchRefMonth(m);
    setBatchRefYear(y);
    setBatchDescriptionBase(fiscalConfig?.descricaoPadrao || 'Limpeza e manutenção de piscinas');
    setBatchSearch('');
    setBatchFilterMode(initialFilter);
    setBatchResults([]);
    setBatchRunning(false);

    // Pre-fill editable values considering monthly fee + extra amount (pending or paid for that competence)
    setBatchAmounts(buildBatchAmountsForCompetence(m, y));

    if (initialFilter === 'pending') {
      const compStr = `${String(m).padStart(2, '0')}/${y}`;
      const issuedSet = new Set(
        invoices
          .filter((inv) => inv.status === 'autorizada' && normalizeCompetenceKey(inv) === compStr)
          .map((inv) => inv.clientId)
      );
      const pendingIds = activeClients
        .filter((c) => !issuedSet.has(c.id) && resolveClientTotalForCompetence(c, m, y).total > 0)
        .map((c) => c.id);
      setBatchSelectedIds(new Set(pendingIds));
    } else {
      setBatchSelectedIds(new Set());
    }

    setShowBatchModal(true);
  };

  const filteredBatchClients = useMemo(() => {
    const q = batchSearch.trim().toLowerCase();
    return clients.filter((c) => {
      if (batchFilterMode === 'pending' && issuedInBatchMonthSet.has(c.id)) return false;
      if (batchFilterMode === 'selected' && !batchSelectedIds.has(c.id)) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.cpfCnpj.toLowerCase().includes(q) ||
        c.phone.toLowerCase().includes(q)
      );
    });
  }, [clients, batchSearch, batchFilterMode, issuedInBatchMonthSet, batchSelectedIds]);

  const toggleBatchClient = (clientId: string) => {
    setBatchSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(clientId)) next.delete(clientId);
      else next.add(clientId);
      return next;
    });
  };

  const selectAllPendingBatch = () => {
    const pending = activeClients
      .filter((c) => !issuedInBatchMonthSet.has(c.id))
      .map((c) => c.id);
    setBatchSelectedIds(new Set(pending));
  };

  const selectAllVisibleBatch = () => {
    setBatchSelectedIds((prev) => {
      const next = new Set(prev);
      filteredBatchClients.forEach((c) => next.add(c.id));
      return next;
    });
  };

  const batchSelectedTotalValue = useMemo(() => {
    let sum = 0;
    batchSelectedIds.forEach((id) => {
      const parsed = parseFloat(String(batchAmounts[id] || '0').replace(',', '.'));
      if (Number.isFinite(parsed) && parsed > 0) sum += parsed;
    });
    return sum;
  }, [batchSelectedIds, batchAmounts]);

  const getClientBatchValidation = useCallback(
    (client: ClientOption) => {
      const profile = clientFiscalProfiles[client.id];
      return validateTomadorFiscalData({
        name: client.name,
        cpfCnpj: profile?.cpfCnpj || client.cpfCnpj,
        address: profile?.address || null,
      });
    },
    [clientFiscalProfiles]
  );

  const batchIncompleteSelected = useMemo(() => {
    const issues: Array<{
      client: ClientOption;
      missingLabels: string[];
    }> = [];
    batchSelectedIds.forEach((id) => {
      const client = clients.find((c) => c.id === id);
      if (!client) return;
      const check = getClientBatchValidation(client);
      if (!check.isValid) {
        issues.push({
          client,
          missingLabels: check.missingRequired.map((i) => i.label),
        });
      }
    });
    return issues;
  }, [batchSelectedIds, clients, getClientBatchValidation]);

  const uncheckIncompleteBatchClients = () => {
    const incompleteIds = new Set(batchIncompleteSelected.map((item) => item.client.id));
    setBatchSelectedIds((prev) => {
      const next = new Set(prev);
      incompleteIds.forEach((id) => next.delete(id));
      return next;
    });
  };

  const handleRunBatchEmission = async () => {
    const targetIds = Array.from(batchSelectedIds);
    if (targetIds.length === 0) {
      notify({
        type: 'warning',
        title: 'Nenhum cliente selecionado',
        message: 'Marque os clientes para os quais deseja emitir NFS-e em lote.',
      });
      return;
    }

    // Pré-validação obrigatória de todos os tomadores selecionados antes de iniciar o lote
    if (batchIncompleteSelected.length > 0) {
      const previewList = batchIncompleteSelected
        .slice(0, 3)
        .map((item) => `${item.client.name} (${item.missingLabels.join(', ')})`)
        .join('; ');
      const extraCount =
        batchIncompleteSelected.length > 3 ? ` e mais ${batchIncompleteSelected.length - 3} cliente(s)` : '';
      notify({
        type: 'warning',
        title: 'Dados obrigatórios do tomador incompletos no lote',
        message: `Complete CPF/CNPJ, logradouro e código IBGE antes de emitir ou desmarque os incompletos: ${previewList}${extraCount}.`,
      });
      return;
    }

    // Validate all selected clients have positive amount
    const queue: BatchEmissionResultItem[] = [];
    for (const id of targetIds) {
      const client = clients.find((c) => c.id === id);
      if (!client) continue;
      const val = parseFloat(String(batchAmounts[id] || '0').replace(',', '.'));
      if (!Number.isFinite(val) || val <= 0) {
        notify({
          type: 'warning',
          title: 'Valor obrigatório',
          message: `Informe um valor maior que R$ 0,00 para o cliente ${client.name} antes de iniciar o lote.`,
        });
        return;
      }
      queue.push({
        clientId: client.id,
        clientName: client.name,
        amount: val,
        status: 'pending',
      });
    }

    setBatchRunning(true);
    setBatchResults(queue);

    let okCount = 0;
    let errCount = 0;

    for (let i = 0; i < queue.length; i++) {
      const item = queue[i];
      setBatchResults((prev) =>
        prev.map((r, idx) => (idx === i ? { ...r, status: 'processing' } : r))
      );

      try {
        const clientObj = clients.find((c) => c.id === item.clientId);
        const pricing = clientObj
          ? resolveClientTotalForCompetence(clientObj, batchRefMonth, batchRefYear)
          : null;
        const baseDesc = `${batchDescriptionBase.trim() || fiscalConfig?.descricaoPadrao || 'Limpeza e manutenção de piscinas'} - Competência ${batchCompetenceKey}`;
        const desc =
          pricing && pricing.extra > 0 && pricing.extraReason
            ? `${baseDesc} (Inclui extra: ${pricing.extraReason})`
            : baseDesc;
        const issued = await emitNfse({
          clientId: item.clientId,
          amount: item.amount,
          refMonth: batchRefMonth,
          refYear: batchRefYear,
          description: desc,
        });
        okCount++;
        setBatchResults((prev) =>
          prev.map((r, idx) =>
            idx === i ? { ...r, status: 'success', numeroNfse: issued.numeroNfse } : r
          )
        );
      } catch (err: any) {
        errCount++;
        setBatchResults((prev) =>
          prev.map((r, idx) =>
            idx === i
              ? { ...r, status: 'error', error: err?.message || 'Rejeitada pela SEFIN Nacional' }
              : r
          )
        );
      }
    }

    setBatchRunning(false);
    await loadPageData(true);

    notify({
      type: errCount > 0 ? 'warning' : 'success',
      title: 'Emissão em lote finalizada',
      message:
        errCount > 0
          ? `${okCount} nota(s) autorizada(s) e ${errCount} rejeitada(s). Confira os detalhes no resumo.`
          : `Todas as ${okCount} nota(s) fiscal(is) foram autorizadas com sucesso!`,
    });
  };

  // Filtered clients inside Single Emission dropdown
  const filteredSingleClients = useMemo(() => {
    const q = singleClientSearch.trim().toLowerCase();
    if (!q) return clients;
    return clients.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.cpfCnpj.toLowerCase().includes(q) ||
        c.phone.toLowerCase().includes(q)
    );
  }, [clients, singleClientSearch]);

  const certConfigured = Boolean(fiscalConfig?.certMeta?.configured);
  const envLabel = fiscalConfig?.environment === 'producao' ? 'Produção' : 'Homologação';

  return (
    <div className="max-w-5xl mx-auto space-y-5 pb-10">
      {/* Top Brand Banner (matching user layout, dynamically displaying actual company name) */}
      <section className="rounded-2xl bg-gradient-to-r from-[#2E0B5C] via-[#4C1D95] to-[#6B21A8] text-white px-5 py-4 sm:px-6 sm:py-5 shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-white/15 border border-white/20 flex items-center justify-center shrink-0">
                <FileText size={17} className="text-white" />
              </div>
              <h2 className="text-lg sm:text-xl font-extrabold tracking-tight truncate">
                {companyName}
              </h2>
            </div>
            <p className="text-xs sm:text-sm text-purple-100/85 font-medium mt-1">
              Financeiro / Notas fiscais
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleOpenXmlExportModal}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-500/90 hover:bg-emerald-500 border border-emerald-300/40 text-xs sm:text-sm font-semibold text-white transition-colors cursor-pointer shadow-xs"
              title="Pesquisar período e baixar arquivo XML das notas para a contabilidade"
            >
              <FileCode2 size={15} />
              <span>Exportar XML</span>
            </button>
            <button
              type="button"
              onClick={() => setShowSyncModal(true)}
              disabled={syncingAdn}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white/15 hover:bg-white/25 border border-white/20 text-xs sm:text-sm font-semibold text-white transition-colors cursor-pointer disabled:opacity-60"
            >
              <CloudDownload size={15} className={clsx(syncingAdn && 'animate-pulse')} />
              <span>{syncingAdn ? 'Sincronizando...' : 'Sincronizar Portal Nacional'}</span>
            </button>
            <button
              type="button"
              onClick={() => navigate('/settings')}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-xs sm:text-sm font-medium text-purple-100 hover:text-white transition-colors cursor-pointer"
              title="Abrir configurações fiscais e certificado digital"
            >
              <Settings size={15} />
              <span className="hidden sm:inline">Configurações</span>
            </button>
          </div>
        </div>
      </section>

      {/* Title + Environment status + Period Selector */}
      <section className="space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h1 className="text-xl sm:text-2xl font-bold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight">
              Notas fiscais de serviço
            </h1>
            {fiscalConfig?.lastAdnSyncAt && (
              <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-0.5">
                Última sincronização com o Portal Nacional:{' '}
                {new Date(fiscalConfig.lastAdnSyncAt).toLocaleString('pt-BR')}
              </p>
            )}
          </div>

          <div className="flex items-center gap-3 text-xs font-medium text-[#6B6782] dark:text-[#A89EC0]">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck
                size={14}
                className={
                  certConfigured
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-amber-600 dark:text-amber-400'
                }
              />
              <span>
                {certConfigured ? `Ambiente: ${envLabel}` : 'Certificado A1 pendente'}
              </span>
            </span>
          </div>
        </div>

        {!loading && !certConfigured && (
          <div className="rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
            <div className="flex items-start gap-2.5 text-xs sm:text-sm text-amber-900 dark:text-amber-200">
              <AlertTriangle size={17} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <span>
                Configure seu Certificado Digital A1 (.pfx) nas Configurações para emitir novas NFS-e e sincronizar notas antigas ou emitidas direto no Portal Nacional.
              </span>
            </div>
            <button
              type="button"
              onClick={() => navigate('/settings')}
              className="px-3.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors self-start sm:self-auto"
            >
              Configurar Certificado
            </button>
          </div>
        )}

        {/* 1-Click Production Historical Sync Prompt (shown until Production history is synced) */}
        {!loading && certConfigured && envCounts.producao === 0 && !syncingAdn && (
          <div className="rounded-xl bg-[#F8F4FF] dark:bg-[#221638] border border-[#E2D4F8] dark:border-[#3A2866] px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="flex items-start gap-2.5 text-xs sm:text-sm text-[#2E0B5C] dark:text-[#E9DDFB]">
              <CloudDownload size={17} className="text-[#6B21A8] dark:text-[#C084FC] shrink-0 mt-0.5" />
              <span>
                As notas oficiais já emitidas pela empresa no banco da <strong>NFS-e Nacional (Produção)</strong> ainda não foram importadas para este histórico.
              </span>
            </div>
            <button
              type="button"
              onClick={() => handleSyncAdn(true, 'producao')}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#6B21A8] hover:bg-[#581C87] text-white text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors self-start sm:self-auto shrink-0"
            >
              <CloudDownload size={14} />
              <span>Importar histórico oficial (Produção)</span>
            </button>
          </div>
        )}

        {/* Live ADN Sync Progress Strip */}
        {syncingAdn && syncProgressText && (
          <div className="rounded-xl bg-[#F3E8FF] dark:bg-[#241740] border border-[#D8B4FE] dark:border-[#4C2F85] px-4 py-3 flex items-center gap-2.5 text-xs sm:text-sm font-medium text-[#4C1D95] dark:text-[#E9D5FF]">
            <Loader2 size={16} className="animate-spin text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
            <span>{syncProgressText}</span>
          </div>
        )}

        {/* Period + Environment Selectors */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <div className="relative sm:col-span-2">
            <select
              aria-label="Selecionar período de notas fiscais"
              value={selectedPeriod}
              onChange={(e) => {
                setSelectedPeriod(e.target.value);
                setSelectedInvoiceIds(new Set());
              }}
              className="w-full appearance-none rounded-xl bg-white dark:bg-[#171126] border border-[#E2DCEB] dark:border-[#2E2348] px-4 py-3 pr-10 text-sm font-medium text-[#1E1B2E] dark:text-[#F4F1FA] focus:outline-none focus:ring-2 focus:ring-[#7C3AED]/30 focus:border-[#7C3AED] transition-colors cursor-pointer"
            >
              {periodOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <ChevronDown
              size={17}
              className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-[#6B6782] dark:text-[#A89EC0]"
            />
          </div>

          <div className="relative">
            <select
              aria-label="Filtrar ambiente fiscal"
              value={envFilter}
              onChange={(e) => {
                setEnvFilter(e.target.value as 'all' | NfseEnvironment);
                setSelectedInvoiceIds(new Set());
              }}
              className="w-full appearance-none rounded-xl bg-white dark:bg-[#171126] border border-[#E2DCEB] dark:border-[#2E2348] px-4 py-3 pr-10 text-sm font-medium text-[#1E1B2E] dark:text-[#F4F1FA] focus:outline-none focus:ring-2 focus:ring-[#7C3AED]/30 focus:border-[#7C3AED] transition-colors cursor-pointer"
            >
              <option value="all">Todos os ambientes ({envCounts.total})</option>
              <option value="producao">Produção · Oficiais ({envCounts.producao})</option>
              <option value="homologacao">Homologação · Testes ({envCounts.homologacao})</option>
            </select>
            <ChevronDown
              size={17}
              className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-[#6B6782] dark:text-[#A89EC0]"
            />
          </div>
        </div>
      </section>

      {/* 4 KPI Summary Cards (2x2 on mobile/tablet, 4 cols on desktop) */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        {/* Card 1: Notas emitidas */}
        <div
          onClick={() => setStatusFilter('autorizada')}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => e.key === 'Enter' && setStatusFilter('autorizada')}
          className="rounded-xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] hover:border-emerald-300 dark:hover:border-emerald-700/70 p-4 sm:p-5 transition-colors cursor-pointer"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs sm:text-sm font-medium text-[#6B6782] dark:text-[#A89EC0]">
              Notas emitidas
            </span>
            <FileText size={16} className="text-[#16A34A] dark:text-emerald-400 shrink-0" />
          </div>
          <p className="mt-2.5 text-2xl sm:text-3xl font-bold tabular-nums text-[#16A34A] dark:text-emerald-400 tracking-tight">
            {loading ? '—' : kpis.authorizedCount}
          </p>
        </div>

        {/* Card 2: Aguardando emissão */}
        <div
          onClick={() => openBatchEmissionModal('pending')}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => e.key === 'Enter' && openBatchEmissionModal('pending')}
          className="rounded-xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] hover:border-amber-300 dark:hover:border-amber-700/70 p-4 sm:p-5 transition-colors cursor-pointer"
          title={`Clique para emitir notas pendentes de ${kpis.waitingCompKey}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs sm:text-sm font-medium text-[#6B6782] dark:text-[#A89EC0]">
              Aguardando emissão
            </span>
            <Clock size={16} className="text-[#D97706] dark:text-amber-400 shrink-0" />
          </div>
          <p className="mt-2.5 text-2xl sm:text-3xl font-bold tabular-nums text-[#D97706] dark:text-amber-400 tracking-tight">
            {loading ? '—' : kpis.waitingCount}
          </p>
          {selectedPeriod === 'all' && !loading && (
            <p className="text-[11px] text-[#6B6782] dark:text-[#A89EC0] mt-1">
              Comp. atual ({kpis.waitingCompKey})
            </p>
          )}
        </div>

        {/* Card 3: Valor total emitido */}
        <div className="rounded-xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] p-4 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs sm:text-sm font-medium text-[#6B6782] dark:text-[#A89EC0]">
              Valor total emitido
            </span>
            <Receipt size={16} className="text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
          </div>
          <p className="mt-2.5 text-xl sm:text-2xl font-bold tabular-nums text-[#6B21A8] dark:text-[#C084FC] tracking-tight truncate">
            {loading ? '—' : formatCurrencyBR(kpis.totalValue)}
          </p>
        </div>

        {/* Card 4: Notas rejeitadas */}
        <div
          onClick={() => setStatusFilter(statusFilter === 'erro' ? 'all' : 'erro')}
          role="button"
          tabIndex={0}
          onKeyDown={(e) =>
            e.key === 'Enter' && setStatusFilter(statusFilter === 'erro' ? 'all' : 'erro')
          }
          className="rounded-xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] hover:border-red-300 dark:hover:border-red-800/70 p-4 sm:p-5 transition-colors cursor-pointer"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs sm:text-sm font-medium text-[#6B6782] dark:text-[#A89EC0]">
              Notas rejeitadas
            </span>
            <AlertCircle size={16} className="text-[#DC2626] dark:text-red-400 shrink-0" />
          </div>
          <p className="mt-2.5 text-2xl sm:text-3xl font-bold tabular-nums text-[#DC2626] dark:text-red-400 tracking-tight">
            {loading ? '—' : kpis.rejectedCount}
          </p>
        </div>
      </section>

      {/* Primary Action Row: + Emitir nota | Emissão em lote */}
      <section className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <button
          type="button"
          onClick={() => openSingleEmissionModal()}
          className="flex items-center justify-center gap-2 w-full py-3 px-4 rounded-xl bg-[#1E1B2E] hover:bg-[#2E0B5C] dark:bg-[#7C3AED] dark:hover:bg-[#6D28D9] text-white text-sm font-semibold shadow-xs transition-colors cursor-pointer"
        >
          <Plus size={17} />
          <span>Emitir nota</span>
        </button>

        <button
          type="button"
          onClick={() => openBatchEmissionModal('all')}
          className="flex items-center justify-center gap-2 w-full py-3 px-4 rounded-xl bg-white dark:bg-[#171126] hover:bg-[#F5F4F9] dark:hover:bg-[#221938] text-[#1E1B2E] dark:text-[#F4F1FA] border border-[#DCD6EA] dark:border-[#342754] text-sm font-semibold transition-colors cursor-pointer"
        >
          <Layers size={17} className="text-[#6B21A8] dark:text-[#C084FC]" />
          <span>Emissão em lote</span>
        </button>
      </section>

      {/* Issued Invoices Table Section */}
      <section className="rounded-2xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] overflow-hidden">
        {/* Table Toolbar */}
        <div className="px-4 sm:px-5 py-4 border-b border-[#EFEBF7] dark:border-[#281E40] flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-base font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">
              Notas fiscais emitidas
            </h2>
            <span className="text-xs font-medium text-[#6B6782] dark:text-[#A89EC0] tabular-nums">
              {displayedInvoices.length}{' '}
              {displayedInvoices.length === 1 ? 'registro' : 'registros'}
            </span>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            {/* Search input */}
            <div className="relative flex-1 sm:w-60">
              <Search
                size={15}
                className="absolute left-3 top-1/2 -translate-y-1/2 text-[#6B6782] dark:text-[#A89EC0]"
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Buscar cliente, nº ou CPF..."
                className="w-full pl-9 pr-3 py-1.5 rounded-lg bg-[#F5F4F9] dark:bg-[#211836] border border-[#E6E2F0] dark:border-[#322550] text-xs sm:text-sm text-[#1E1B2E] dark:text-[#F4F1FA] placeholder:text-[#8E89A3] focus:outline-none focus:border-[#7C3AED]"
              />
            </div>

            {/* Status Filter Segmented Control */}
            <div className="inline-flex rounded-lg bg-[#F5F4F9] dark:bg-[#211836] p-0.5 border border-[#E6E2F0] dark:border-[#322550]">
              {(
                [
                  { key: 'all', label: 'Todas' },
                  { key: 'autorizada', label: 'Autorizadas' },
                  { key: 'erro', label: 'Rejeitadas' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setStatusFilter(tab.key)}
                  className={clsx(
                    'px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer',
                    statusFilter === tab.key
                      ? 'bg-white dark:bg-[#2F224D] text-[#1E1B2E] dark:text-white shadow-2xs'
                      : 'text-[#6B6782] dark:text-[#A89EC0] hover:text-[#1E1B2E] dark:hover:text-white'
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Table Header */}
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#EFEBF7] dark:border-[#281E40] text-xs font-semibold text-[#6B6782] dark:text-[#A89EC0]">
                <th className="py-3 pl-4 sm:pl-5 pr-2 w-10">
                  <button
                    type="button"
                    onClick={toggleSelectAllVisible}
                    disabled={selectableVisibleIds.length === 0}
                    aria-label="Selecionar todas as notas autorizadas visíveis"
                    className={clsx(
                      'w-5 h-5 rounded-full border flex items-center justify-center transition-colors cursor-pointer disabled:opacity-40',
                      allVisibleSelected
                        ? 'bg-[#6B21A8] border-[#6B21A8] text-white'
                        : 'border-[#C8C1D9] dark:border-[#47386B] bg-transparent hover:border-[#7C3AED]'
                    )}
                  >
                    {allVisibleSelected && <Check size={12} strokeWidth={3} />}
                  </button>
                </th>
                <th className="py-3 px-2">Cliente</th>
                <th className="py-3 px-3 text-right sm:text-left whitespace-nowrap">Valor</th>
                <th className="py-3 pr-4 sm:pr-5 pl-2 text-right whitespace-nowrap">Ações</th>
              </tr>
            </thead>

            <tbody className="divide-y divide-[#F0ECF8] dark:divide-[#241B3A]">
              {loading ? (
                <tr>
                  <td colSpan={4} className="py-12 text-center text-sm text-[#6B6782] dark:text-[#A89EC0]">
                    <div className="inline-flex items-center gap-2">
                      <Loader2 size={16} className="animate-spin text-[#7C3AED]" />
                      <span>Carregando notas fiscais...</span>
                    </div>
                  </td>
                </tr>
              ) : displayedInvoices.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-12 px-4 text-center">
                    <p className="text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                      Nenhuma nota fiscal encontrada neste filtro.
                    </p>
                    <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-1 max-w-md mx-auto">
                      Emita uma nova NFS-e ou clique em &ldquo;Sincronizar Portal Nacional&rdquo; para importar notas antigas e notas emitidas diretamente no site da NFS-e Nacional ou em outro sistema.
                    </p>
                    <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          handleSyncAdn(true, envFilter === 'homologacao' ? 'homologacao' : 'producao')
                        }
                        disabled={syncingAdn}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#6B21A8] hover:bg-[#581C87] text-white text-xs font-semibold transition-colors cursor-pointer disabled:opacity-60"
                      >
                        <CloudDownload size={14} />
                        <span>
                          {envFilter === 'homologacao'
                            ? 'Sincronizar histórico (Homologação)'
                            : 'Sincronizar histórico oficial (Produção)'}
                        </span>
                      </button>
                      {selectedPeriod !== 'all' && (
                        <button
                          type="button"
                          onClick={() => setSelectedPeriod('all')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-[#DCD6EA] dark:border-[#342754] text-xs font-semibold text-[#1E1B2E] dark:text-[#F4F1FA] hover:bg-[#F5F4F9] dark:hover:bg-[#241B3A] transition-colors cursor-pointer"
                        >
                          Ver todos os períodos
                        </button>
                      )}
                      {envFilter !== 'all' && (
                        <button
                          type="button"
                          onClick={() => setEnvFilter('all')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-[#DCD6EA] dark:border-[#342754] text-xs font-semibold text-[#1E1B2E] dark:text-[#F4F1FA] hover:bg-[#F5F4F9] dark:hover:bg-[#241B3A] transition-colors cursor-pointer"
                        >
                          Ver todos os ambientes
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ) : (
                displayedInvoices.map((inv) => {
                  const isAuthorized = inv.status === 'autorizada';
                  const isSelected = selectedInvoiceIds.has(inv.id);
                  const isExternalOrigin = inv.origin === 'adn' || inv.id.startsWith('adn_');

                  return (
                    <tr
                      key={inv.id}
                      className={clsx(
                        'transition-colors',
                        isSelected
                          ? 'bg-[#F8F4FF] dark:bg-[#23183C]'
                          : 'hover:bg-[#FAF8FD] dark:hover:bg-[#1D1530]'
                      )}
                    >
                      <td className="py-3.5 pl-4 sm:pl-5 pr-2 align-top">
                        <button
                          type="button"
                          disabled={!isAuthorized}
                          onClick={() => toggleSelectInvoice(inv.id)}
                          aria-label={`Selecionar nota ${inv.numeroNfse}`}
                          className={clsx(
                            'mt-0.5 w-5 h-5 rounded-full border flex items-center justify-center transition-colors cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed',
                            isSelected
                              ? 'bg-[#6B21A8] border-[#6B21A8] text-white'
                              : 'border-[#C8C1D9] dark:border-[#47386B] bg-transparent hover:border-[#7C3AED]'
                          )}
                        >
                          {isSelected && <Check size={12} strokeWidth={3} />}
                        </button>
                      </td>

                      <td className="py-3.5 px-2 min-w-[180px]">
                        <div className="font-semibold text-sm text-[#1E1B2E] dark:text-[#F4F1FA] leading-snug">
                          {inv.clientName}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#6B6782] dark:text-[#A89EC0] tabular-nums">
                          <span>NFS-e nº {inv.numeroNfse || inv.numeroDps}</span>
                          {inv.competencia && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{inv.competencia}</span>
                            </>
                          )}
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              inv.environment === 'producao'
                                ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                                : 'text-amber-700 dark:text-amber-400 font-medium'
                            }
                          >
                            {inv.environment === 'producao' ? 'Produção' : 'Homologação (Teste)'}
                          </span>
                          {isExternalOrigin && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="text-[#6B21A8] dark:text-[#C084FC] font-medium">
                                Portal Nacional
                              </span>
                            </>
                          )}
                        </div>

                        <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] font-semibold">
                          {isAuthorized ? (
                            <span className="text-[#16A34A] dark:text-emerald-400">Autorizada</span>
                          ) : (
                            <span className="text-[#DC2626] dark:text-red-400">Rejeitada</span>
                          )}
                          {inv.lastSentWhatsappAt && (
                            <span className="font-normal text-[#6B6782] dark:text-[#A89EC0]">
                              Enviada em{' '}
                              {new Date(inv.lastSentWhatsappAt).toLocaleDateString('pt-BR')}
                            </span>
                          )}
                        </div>

                        {!isAuthorized && inv.errorMessage && (
                          <p className="mt-1 text-[11px] text-red-700 dark:text-red-300/90 leading-snug max-w-md break-words">
                            {inv.errorMessage}
                          </p>
                        )}
                      </td>

                      <td className="py-3.5 px-3 align-top text-right sm:text-left whitespace-nowrap">
                        <span className="text-sm font-semibold tabular-nums text-[#1E1B2E] dark:text-[#F4F1FA]">
                          {formatCurrencyBR(inv.valor)}
                        </span>
                      </td>

                      <td className="py-3.5 pr-4 sm:pr-5 pl-2 align-top text-right whitespace-nowrap">
                        {isAuthorized ? (
                          <div className="inline-flex items-center justify-end gap-1">
                            {/* Visualizar PDF */}
                            <button
                              type="button"
                              onClick={() => handlePreviewPdf(inv)}
                              disabled={busyPdfId === inv.id}
                              title="Visualizar PDF (DANFSe)"
                              aria-label="Visualizar PDF"
                              className="p-2 rounded-lg text-[#6B21A8] dark:text-[#C084FC] hover:bg-[#F3E8FF] dark:hover:bg-[#2A1D47] transition-colors cursor-pointer disabled:opacity-50"
                            >
                              {busyPdfId === inv.id ? (
                                <Loader2 size={16} className="animate-spin" />
                              ) : (
                                <FileText size={16} />
                              )}
                            </button>

                            {/* Enviar via WhatsApp (obedece regras de Configurações) */}
                            <button
                              type="button"
                              onClick={() => handleSendSingleWhatsapp(inv)}
                              disabled={busyWhatsappId === inv.id}
                              title="Enviar nota pelo WhatsApp"
                              aria-label="Enviar nota pelo WhatsApp"
                              className="p-2 rounded-lg text-[#16A34A] dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/50 transition-colors cursor-pointer disabled:opacity-50"
                            >
                              {busyWhatsappId === inv.id ? (
                                <Loader2 size={16} className="animate-spin" />
                              ) : (
                                <MessageCircle size={16} />
                              )}
                            </button>

                            {/* Baixar PDF */}
                            <button
                              type="button"
                              onClick={() => handleDownloadPdf(inv)}
                              disabled={busyDownloadId === inv.id}
                              title="Baixar PDF da NFS-e"
                              aria-label="Baixar PDF"
                              className="p-2 rounded-lg text-[#524E66] dark:text-[#C4B8DC] hover:bg-[#F1EEF8] dark:hover:bg-[#2A1F45] transition-colors cursor-pointer disabled:opacity-50"
                            >
                              {busyDownloadId === inv.id ? (
                                <Loader2 size={16} className="animate-spin" />
                              ) : (
                                <Download size={16} />
                              )}
                            </button>
                          </div>
                        ) : (
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                openSingleEmissionModal({
                                  clientId: inv.clientId,
                                  amount: inv.valor,
                                  competencia: inv.competencia,
                                  description: inv.descricaoServico,
                                })
                              }
                              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-red-200 dark:border-red-800/70 text-xs font-semibold text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors cursor-pointer"
                            >
                              <RotateCcw size={13} />
                              <span>Reemitir</span>
                            </button>
                            {inv.id.startsWith('nfse_err_') && (
                              <button
                                type="button"
                                disabled={busyDismissId === inv.id}
                                onClick={async () => {
                                  setBusyDismissId(inv.id);
                                  try {
                                    await dismissRejectedNfse(inv.id);
                                    setInvoices((prev) => prev.filter((item) => item.id !== inv.id));
                                    notify({
                                      type: 'success',
                                      title: 'Registro descartado',
                                      message: 'A tentativa rejeitada foi removida da lista.',
                                    });
                                  } catch (err: any) {
                                    notify({
                                      type: 'error',
                                      title: 'Erro ao descartar',
                                      message: err?.message || 'Não foi possível remover este registro.',
                                    });
                                  } finally {
                                    setBusyDismissId(null);
                                  }
                                }}
                                title="Descartar tentativa rejeitada"
                                aria-label="Descartar tentativa rejeitada"
                                className="p-1.5 rounded-lg text-[#6B6782] dark:text-[#A89EC0] hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors cursor-pointer disabled:opacity-50"
                              >
                                {busyDismissId === inv.id ? (
                                  <Loader2 size={14} className="animate-spin" />
                                ) : (
                                  <Trash2 size={14} />
                                )}
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Batch WhatsApp Action Footer */}
        <div className="p-4 sm:p-5 border-t border-[#EFEBF7] dark:border-[#281E40]">
          <button
            type="button"
            disabled={selectedInvoiceIds.size === 0 || sendingBatchWhatsapp}
            onClick={handleSendSelectedWhatsapp}
            className={clsx(
              'w-full flex items-center justify-center gap-2 py-3 px-4 rounded-xl border text-sm font-semibold transition-colors cursor-pointer',
              selectedInvoiceIds.size > 0
                ? 'bg-emerald-600 hover:bg-emerald-700 border-emerald-600 text-white shadow-xs'
                : 'bg-white dark:bg-[#1B142C] border-[#E2DCEB] dark:border-[#322550] text-[#6B6782] dark:text-[#988DB2] cursor-not-allowed'
            )}
          >
            {sendingBatchWhatsapp ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <MessageCircle
                size={16}
                className={selectedInvoiceIds.size > 0 ? 'text-white' : 'text-[#16A34A] dark:text-emerald-400'}
              />
            )}
            <span>
              {sendingBatchWhatsapp
                ? 'Enviando notas selecionadas...'
                : `Enviar notas selecionadas (${selectedInvoiceIds.size})`}
            </span>
          </button>
        </div>
      </section>

      {/* Bottom Fiscal & WhatsApp Settings Footer Card */}
      <section className="rounded-xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="space-y-0.5 text-xs text-[#6B6782] dark:text-[#A89EC0]">
          <p className="font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
            Configurações fiscais, certificado digital e regras de envio
          </p>
          <p>
            Envios via WhatsApp seguem o provedor configurado em Configurações:{' '}
            <span className="font-semibold text-[#1E1B2E] dark:text-[#EDE8F7]">
              {getWhatsAppProviderLabel(activeWhatsappProvider)}
            </span>
          </p>
        </div>

        <button
          type="button"
          onClick={() => navigate('/settings')}
          className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl border border-[#DCD6EA] dark:border-[#342754] bg-[#F8F6FC] dark:bg-[#221938] hover:bg-[#EFEBF8] dark:hover:bg-[#2C2047] text-xs sm:text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA] transition-colors cursor-pointer shrink-0"
        >
          <Settings size={15} className="text-[#6B21A8] dark:text-[#C084FC]" />
          <span>Abrir configurações fiscais e certificado</span>
        </button>
      </section>

      {/* =================================================================== */}
      {/* MODAL 1: EMITIR NOTA INDIVIDUAL                                     */}
      {/* =================================================================== */}
      {showSingleModal && (
        <div
          className="fixed inset-0 z-[110] bg-[#140729]/65 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => !emittingSingle && setShowSingleModal(false)}
        >
          <div
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-[#EFEBF7] dark:border-[#281E40] flex items-center justify-between sticky top-0 bg-white dark:bg-[#171126] z-10">
              <div>
                <h3 className="text-base font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">
                  Emitir nota fiscal de serviço
                </h3>
                <p className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
                  Transmissão direta para a SEFIN Nacional ({envLabel})
                </p>
              </div>
              <button
                type="button"
                disabled={emittingSingle}
                onClick={() => setShowSingleModal(false)}
                className="p-1.5 rounded-lg text-[#6B6782] hover:bg-[#F5F4F9] dark:hover:bg-[#261B40] cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleEmitSingle} className="p-5 space-y-4">
              {/* Client Search + Selector */}
              <div className="space-y-2">
                <label className="block text-xs font-semibold text-[#1E1B2E] dark:text-[#EDE8F7]">
                  Cliente *
                </label>
                <div className="relative">
                  <Search
                    size={14}
                    className="absolute left-3 top-1/2 -translate-y-1/2 text-[#6B6782]"
                  />
                  <input
                    type="text"
                    value={singleClientSearch}
                    onChange={(e) => setSingleClientSearch(e.target.value)}
                    placeholder="Filtrar cliente por nome ou CPF/CNPJ..."
                    className="w-full pl-8 pr-3 py-2 rounded-lg bg-[#F5F4F9] dark:bg-[#211836] border border-[#E2DCEB] dark:border-[#322550] text-xs text-[#1E1B2E] dark:text-[#F4F1FA] focus:outline-none focus:border-[#7C3AED]"
                  />
                </div>
                <select
                  required
                  value={singleClientId}
                  onChange={(e) => selectClientForSingleModal(e.target.value)}
                  className="w-full rounded-xl bg-white dark:bg-[#1E1631] border border-[#DCD6EA] dark:border-[#342754] px-3 py-2.5 text-sm text-[#1E1B2E] dark:text-[#F4F1FA] focus:outline-none focus:border-[#7C3AED]"
                >
                  <option value="">Selecione um cliente cadastrado...</option>
                  {filteredSingleClients.map((c) => {
                    const pricing = resolveClientTotalForCompetence(c, singleRefMonth, singleRefYear);
                    return (
                      <option key={c.id} value={c.id}>
                        {c.name}
                        {pricing.total > 0 ? ` — ${formatCurrencyBR(pricing.total)}` : ''}
                        {pricing.extra > 0 ? ` (inclui +${formatCurrencyBR(pricing.extra)} extra)` : ''}
                      </option>
                    );
                  })}
                </select>
              </div>

              {singleClientId && (
                <div className="space-y-3">
                  {/* Friendly Pre-Validation Alert when mandatory tomador fields are missing */}
                  {!loadingSingleProfile && singleTomadorValidation && !singleTomadorValidation.isValid && (
                    <div className="rounded-xl bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800/70 p-3.5 space-y-2 text-xs text-amber-900 dark:text-amber-100">
                      <div className="flex items-start gap-2.5">
                        <AlertTriangle
                          size={16}
                          className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5"
                        />
                        <div className="space-y-1 flex-1 min-w-0">
                          <p className="font-semibold">
                            Dados obrigatórios do tomador incompletos para o Portal Nacional:
                          </p>
                          <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-amber-800 dark:text-amber-200">
                            {singleTomadorValidation.missingRequired.map((issue) => (
                              <li key={issue.field}>
                                <span className="font-semibold">{issue.label}:</span> {issue.detail}
                              </li>
                            ))}
                          </ul>
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="rounded-xl bg-[#F8F6FC] dark:bg-[#211836] border border-[#E6E2F0] dark:border-[#322550] p-3.5 space-y-3">
                    <div className="flex items-center justify-between text-xs font-semibold text-[#6B21A8] dark:text-[#C084FC]">
                      <span>Dados fiscais do tomador</span>
                      <div className="flex items-center gap-2">
                        {loadingSingleProfile && <Loader2 size={13} className="animate-spin" />}
                        <button
                          type="button"
                          onClick={() => setShowSingleAddressEditor((prev) => !prev)}
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#6B21A8] dark:text-[#C084FC] hover:underline cursor-pointer"
                        >
                          <MapPin size={12} />
                          <span>{showSingleAddressEditor ? 'Ocultar endereço' : 'Editar endereço / IBGE'}</span>
                          {showSingleAddressEditor ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0] mb-1">
                          CPF / CNPJ *
                        </label>
                        <input
                          type="text"
                          value={singleDocOverride}
                          onChange={(e) => setSingleDocOverride(formatCpfCnpjInput(e.target.value))}
                          placeholder="000.000.000-00"
                          className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs tabular-nums text-[#1E1B2E] dark:text-[#F4F1FA]"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0] mb-1">
                          E-mail (Opcional)
                        </label>
                        <input
                          type="email"
                          value={singleEmailOverride}
                          onChange={(e) => setSingleEmailOverride(e.target.value)}
                          placeholder="cliente@email.com"
                          className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs text-[#1E1B2E] dark:text-[#F4F1FA]"
                        />
                      </div>
                    </div>

                    {!showSingleAddressEditor && (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#6B6782] dark:text-[#A89EC0]">
                        <span className="leading-snug">
                          Endereço: {singleAddressSummary || 'Não informado'}
                        </span>
                        {singleFiscalAddress.codigoMunicipioIbge && (
                          <span className="font-mono text-[#6B21A8] dark:text-[#C084FC] tabular-nums">
                            IBGE {singleFiscalAddress.codigoMunicipioIbge}
                          </span>
                        )}
                      </div>
                    )}

                    {showSingleAddressEditor && (
                      <div className="pt-2.5 border-t border-[#E6E2F0] dark:border-[#322550] space-y-2.5">
                        <div className="grid grid-cols-12 gap-2">
                          <div className="col-span-6">
                            <label className="block text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0] mb-1">
                              CEP (preenche endereço e IBGE)
                            </label>
                            <div className="flex gap-1.5">
                              <input
                                type="text"
                                value={singleFiscalAddress.cep}
                                onChange={(e) => {
                                  const formatted = formatCepInput(e.target.value);
                                  updateSingleAddressField('cep', formatted);
                                  const digits = formatted.replace(/\D/g, '');
                                  if (digits.length === 8) {
                                    handleSingleCepLookup(digits);
                                  }
                                }}
                                placeholder="00000-000"
                                className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs font-mono tabular-nums text-[#1E1B2E] dark:text-[#F4F1FA]"
                              />
                              <button
                                type="button"
                                disabled={lookingUpSingleCep || singleFiscalAddress.cep.replace(/\D/g, '').length !== 8}
                                onClick={() => handleSingleCepLookup()}
                                title="Buscar endereço pelo CEP"
                                className="px-2.5 py-1.5 rounded-lg bg-[#6B21A8] hover:bg-[#581C87] text-white text-xs font-semibold inline-flex items-center justify-center disabled:opacity-50 shrink-0 cursor-pointer"
                              >
                                {lookingUpSingleCep ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />}
                              </button>
                            </div>
                          </div>
                          <div className="col-span-6">
                            <label className="block text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0] mb-1">
                              Código IBGE (7 dígitos) *
                            </label>
                            <input
                              type="text"
                              maxLength={7}
                              value={singleFiscalAddress.codigoMunicipioIbge}
                              onChange={(e) => updateSingleAddressField('codigoMunicipioIbge', e.target.value)}
                              placeholder="Ex: 5002704"
                              className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs font-mono tabular-nums text-[#1E1B2E] dark:text-[#F4F1FA]"
                            />
                          </div>
                        </div>

                        <div className="grid grid-cols-12 gap-2">
                          <div className="col-span-8">
                            <label className="block text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0] mb-1">
                              Logradouro (Rua / Avenida) *
                            </label>
                            <input
                              type="text"
                              value={singleFiscalAddress.logradouro}
                              onChange={(e) => updateSingleAddressField('logradouro', e.target.value)}
                              placeholder="Rua / Avenida"
                              className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs text-[#1E1B2E] dark:text-[#F4F1FA]"
                            />
                          </div>
                          <div className="col-span-4">
                            <label className="block text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0] mb-1">
                              Número
                            </label>
                            <input
                              type="text"
                              value={singleFiscalAddress.numero}
                              onChange={(e) => updateSingleAddressField('numero', e.target.value)}
                              placeholder="Ex: 120"
                              className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs tabular-nums text-[#1E1B2E] dark:text-[#F4F1FA]"
                            />
                          </div>
                        </div>

                        <div className="grid grid-cols-12 gap-2">
                          <div className="col-span-5">
                            <label className="block text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0] mb-1">
                              Bairro
                            </label>
                            <input
                              type="text"
                              value={singleFiscalAddress.bairro}
                              onChange={(e) => updateSingleAddressField('bairro', e.target.value)}
                              placeholder="Bairro"
                              className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs text-[#1E1B2E] dark:text-[#F4F1FA]"
                            />
                          </div>
                          <div className="col-span-5">
                            <label className="block text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0] mb-1">
                              Cidade
                            </label>
                            <input
                              type="text"
                              value={singleFiscalAddress.cidade}
                              onChange={(e) => updateSingleAddressField('cidade', e.target.value)}
                              placeholder="Campo Grande"
                              className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs text-[#1E1B2E] dark:text-[#F4F1FA]"
                            />
                          </div>
                          <div className="col-span-2">
                            <label className="block text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0] mb-1">
                              UF
                            </label>
                            <input
                              type="text"
                              maxLength={2}
                              value={singleFiscalAddress.uf}
                              onChange={(e) => updateSingleAddressField('uf', e.target.value)}
                              placeholder="MS"
                              className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs font-mono uppercase text-[#1E1B2E] dark:text-[#F4F1FA]"
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Amount + Competence */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-[#1E1B2E] dark:text-[#EDE8F7] mb-1">
                    Valor total (R$) *
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    value={singleAmount}
                    onChange={(e) => setSingleAmount(e.target.value)}
                    placeholder="250.00"
                    className="w-full rounded-xl bg-white dark:bg-[#1E1631] border border-[#DCD6EA] dark:border-[#342754] px-3 py-2 text-sm tabular-nums text-[#1E1B2E] dark:text-[#F4F1FA]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#1E1B2E] dark:text-[#EDE8F7] mb-1">
                    Mês competência
                  </label>
                  <select
                    value={singleRefMonth}
                    onChange={(e) => {
                      const nextMonth = Number(e.target.value);
                      setSingleRefMonth(nextMonth);
                      if (singleClientId) {
                        const found = clients.find((c) => c.id === singleClientId);
                        if (found) {
                          const pricing = resolveClientTotalForCompetence(found, nextMonth, singleRefYear);
                          if (pricing.total > 0) setSingleAmount(pricing.total.toFixed(2));
                        }
                      }
                    }}
                    className="w-full rounded-xl bg-white dark:bg-[#1E1631] border border-[#DCD6EA] dark:border-[#342754] px-3 py-2 text-sm text-[#1E1B2E] dark:text-[#F4F1FA]"
                  >
                    {MONTH_NAMES_PT.map((name, idx) => (
                      <option key={name} value={idx + 1}>
                        {name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#1E1B2E] dark:text-[#EDE8F7] mb-1">
                    Ano
                  </label>
                  <input
                    type="number"
                    min={2020}
                    max={2035}
                    value={singleRefYear}
                    onChange={(e) => {
                      const nextYear = Number(e.target.value);
                      setSingleRefYear(nextYear);
                      if (singleClientId) {
                        const found = clients.find((c) => c.id === singleClientId);
                        if (found) {
                          const pricing = resolveClientTotalForCompetence(found, singleRefMonth, nextYear);
                          if (pricing.total > 0) setSingleAmount(pricing.total.toFixed(2));
                        }
                      }
                    }}
                    className="w-full rounded-xl bg-white dark:bg-[#1E1631] border border-[#DCD6EA] dark:border-[#342754] px-3 py-2 text-sm tabular-nums text-[#1E1B2E] dark:text-[#F4F1FA]"
                  />
                </div>
              </div>

              {(() => {
                const selectedClient = clients.find((c) => c.id === singleClientId);
                if (!selectedClient) return null;
                const pricing = resolveClientTotalForCompetence(selectedClient, singleRefMonth, singleRefYear);
                if (pricing.extra <= 0) return null;
                return (
                  <p className="text-xs font-medium text-[#6B21A8] dark:text-[#C084FC] bg-[#F8F4FF] dark:bg-[#23183C] border border-[#E6D8FA] dark:border-[#3A2866] rounded-lg px-3 py-2 tabular-nums">
                    Composição automática: Mensalidade {formatCurrencyBR(pricing.base)} + Valor extra{' '}
                    {formatCurrencyBR(pricing.extra)}
                    {pricing.extraReason ? ` (${pricing.extraReason})` : ''} ={' '}
                    <span className="font-bold">{formatCurrencyBR(pricing.total)}</span>
                  </p>
                );
              })()}

              {/* Description */}
              <div>
                <label className="block text-xs font-semibold text-[#1E1B2E] dark:text-[#EDE8F7] mb-1">
                  Discriminação do serviço
                </label>
                <textarea
                  rows={3}
                  value={singleDescription}
                  onChange={(e) => setSingleDescription(e.target.value)}
                  className="w-full rounded-xl bg-white dark:bg-[#1E1631] border border-[#DCD6EA] dark:border-[#342754] px-3 py-2 text-sm text-[#1E1B2E] dark:text-[#F4F1FA]"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={emittingSingle}
                  onClick={() => setShowSingleModal(false)}
                  className="px-4 py-2.5 rounded-xl border border-[#DCD6EA] dark:border-[#342754] text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA] hover:bg-[#F5F4F9] dark:hover:bg-[#241B3A] cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={emittingSingle || !singleClientId}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#6B21A8] hover:bg-[#581C87] text-white text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60"
                >
                  {emittingSingle ? (
                    <>
                      <Loader2 size={15} className="animate-spin" />
                      <span>Transmitindo...</span>
                    </>
                  ) : (
                    <>
                      <FileText size={15} />
                      <span>Emitir NFS-e</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MODAL 2: EMISSÃO EM LOTE (LISTA TODOS OS CLIENTES CADASTRADOS)      */}
      {/* =================================================================== */}
      {showBatchModal && (
        <div
          className="fixed inset-0 z-[110] bg-[#140729]/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => !batchRunning && setShowBatchModal(false)}
        >
          <div
            className="w-full max-w-3xl max-h-[92vh] flex flex-col rounded-2xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="px-5 py-4 border-b border-[#EFEBF7] dark:border-[#281E40] flex items-center justify-between shrink-0">
              <div>
                <h3 className="text-base sm:text-lg font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">
                  Emissão de NFS-e em lote
                </h3>
                <p className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
                  Selecione os clientes cadastrados para emitir as notas fiscais ({envLabel})
                </p>
              </div>
              <button
                type="button"
                disabled={batchRunning}
                onClick={() => setShowBatchModal(false)}
                className="p-1.5 rounded-lg text-[#6B6782] hover:bg-[#F5F4F9] dark:hover:bg-[#261B40] cursor-pointer disabled:opacity-40"
              >
                <X size={18} />
              </button>
            </div>

            {/* If batch has started / finished, show live progress & summary */}
            {batchResults.length > 0 ? (
              <div className="p-5 flex-1 overflow-y-auto space-y-4">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                    <span>
                      {batchRunning ? 'Transmitindo notas para SEFIN Nacional...' : 'Processamento concluído'}
                    </span>
                    <span className="tabular-nums">
                      {batchResults.filter((r) => r.status === 'success' || r.status === 'error').length} /{' '}
                      {batchResults.length}
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-[#EFEBF7] dark:bg-[#281E40] overflow-hidden">
                    <div
                      className="h-full bg-[#6B21A8] transition-all duration-300"
                      style={{
                        width: `${Math.round(
                          (batchResults.filter((r) => r.status === 'success' || r.status === 'error').length /
                            Math.max(batchResults.length, 1)) *
                            100
                        )}%`,
                      }}
                    />
                  </div>
                </div>

                <div className="divide-y divide-[#F0ECF8] dark:divide-[#241B3A] border border-[#E6E2F0] dark:border-[#2E2348] rounded-xl overflow-hidden">
                  {batchResults.map((item) => (
                    <div
                      key={item.clientId}
                      className="px-4 py-3 flex items-start justify-between gap-3 text-sm"
                    >
                      <div className="min-w-0">
                        <p className="font-semibold text-[#1E1B2E] dark:text-[#F4F1FA] truncate">
                          {item.clientName}
                        </p>
                        <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] tabular-nums">
                          {formatCurrencyBR(item.amount)}
                          {item.numeroNfse ? ` · NFS-e nº ${item.numeroNfse}` : ''}
                        </p>
                        {item.error && (
                          <p className="text-xs text-red-600 dark:text-red-400 mt-1 break-words">
                            {item.error}
                          </p>
                        )}
                      </div>
                      <div className="shrink-0 pt-0.5">
                        {item.status === 'pending' && (
                          <Clock size={16} className="text-[#8E89A3]" />
                        )}
                        {item.status === 'processing' && (
                          <Loader2 size={16} className="animate-spin text-[#7C3AED]" />
                        )}
                        {item.status === 'success' && (
                          <CheckCircle2 size={17} className="text-emerald-600 dark:text-emerald-400" />
                        )}
                        {item.status === 'error' && (
                          <XCircle size={17} className="text-red-600 dark:text-red-400" />
                        )}
                      </div>
                    </div>
                  ))}
                </div>

                {!batchRunning && (
                  <div className="flex items-center justify-end gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setBatchResults([])}
                      className="px-4 py-2 rounded-xl border border-[#DCD6EA] dark:border-[#342754] text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA] cursor-pointer"
                    >
                      Nova seleção
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowBatchModal(false)}
                      className="px-5 py-2 rounded-xl bg-[#6B21A8] hover:bg-[#581C87] text-white text-sm font-semibold cursor-pointer"
                    >
                      Concluir
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <>
                {/* Batch Config Controls */}
                <div className="px-5 py-3.5 bg-[#F8F6FC] dark:bg-[#1D1530] border-b border-[#EFEBF7] dark:border-[#281E40] space-y-3 shrink-0">
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-semibold text-[#6B6782] dark:text-[#A89EC0] mb-1">
                        Mês competência
                      </label>
                      <select
                        value={batchRefMonth}
                        onChange={(e) => {
                          const nextMonth = Number(e.target.value);
                          setBatchRefMonth(nextMonth);
                          setBatchAmounts(buildBatchAmountsForCompetence(nextMonth, batchRefYear));
                        }}
                        className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs font-medium text-[#1E1B2E] dark:text-[#F4F1FA]"
                      >
                        {MONTH_NAMES_PT.map((name, idx) => (
                          <option key={name} value={idx + 1}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-[#6B6782] dark:text-[#A89EC0] mb-1">
                        Ano
                      </label>
                      <input
                        type="number"
                        min={2020}
                        max={2035}
                        value={batchRefYear}
                        onChange={(e) => {
                          const nextYear = Number(e.target.value);
                          setBatchRefYear(nextYear);
                          setBatchAmounts(buildBatchAmountsForCompetence(batchRefMonth, nextYear));
                        }}
                        className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs tabular-nums text-[#1E1B2E] dark:text-[#F4F1FA]"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block text-[11px] font-semibold text-[#6B6782] dark:text-[#A89EC0] mb-1">
                        Descrição base do serviço
                      </label>
                      <input
                        type="text"
                        value={batchDescriptionBase}
                        onChange={(e) => setBatchDescriptionBase(e.target.value)}
                        placeholder="Limpeza e manutenção de piscinas"
                        className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs text-[#1E1B2E] dark:text-[#F4F1FA]"
                      />
                    </div>
                  </div>

                  {/* Search & Quick Selection Bar */}
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2 justify-between">
                    <div className="relative flex-1">
                      <Search
                        size={14}
                        className="absolute left-3 top-1/2 -translate-y-1/2 text-[#6B6782]"
                      />
                      <input
                        type="text"
                        value={batchSearch}
                        onChange={(e) => setBatchSearch(e.target.value)}
                        placeholder={`Buscar entre os ${clients.length} clientes cadastrados...`}
                        className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] text-xs text-[#1E1B2E] dark:text-[#F4F1FA]"
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {(
                        [
                          { key: 'all', label: `Todos (${clients.length})` },
                          {
                            key: 'pending',
                            label: `Sem nota em ${batchCompetenceKey}`,
                          },
                          { key: 'selected', label: `Marcados (${batchSelectedIds.size})` },
                        ] as const
                      ).map((mode) => (
                        <button
                          key={mode.key}
                          type="button"
                          onClick={() => setBatchFilterMode(mode.key)}
                          className={clsx(
                            'px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer border',
                            batchFilterMode === mode.key
                              ? 'bg-[#6B21A8] border-[#6B21A8] text-white'
                              : 'bg-white dark:bg-[#171126] border-[#DCD6EA] dark:border-[#342754] text-[#6B6782] dark:text-[#A89EC0]'
                          )}
                        >
                          {mode.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-3 text-[11px] font-semibold">
                    <button
                      type="button"
                      onClick={selectAllPendingBatch}
                      className="text-[#6B21A8] dark:text-[#C084FC] hover:underline cursor-pointer"
                    >
                      Selecionar pendentes de {batchCompetenceKey}
                    </button>
                    <button
                      type="button"
                      onClick={selectAllVisibleBatch}
                      className="text-[#6B21A8] dark:text-[#C084FC] hover:underline cursor-pointer"
                    >
                      Selecionar todos visíveis
                    </button>
                    {batchSelectedIds.size > 0 && (
                      <button
                        type="button"
                        onClick={() => setBatchSelectedIds(new Set())}
                        className="text-red-600 dark:text-red-400 hover:underline cursor-pointer"
                      >
                        Limpar seleção
                      </button>
                    )}
                  </div>
                </div>

                {/* Batch Pre-Validation Alert Banner when selected clients are missing mandatory tomador data */}
                {batchIncompleteSelected.length > 0 && (
                  <div className="px-5 py-3 bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200 dark:border-amber-800/70 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 shrink-0">
                    <div className="flex items-start gap-2 text-xs text-amber-900 dark:text-amber-100">
                      <AlertTriangle
                        size={15}
                        className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5"
                      />
                      <span>
                        <strong>
                          {batchIncompleteSelected.length}{' '}
                          {batchIncompleteSelected.length === 1
                            ? 'cliente selecionado está'
                            : 'clientes selecionados estão'}{' '}
                          com dados obrigatórios incompletos
                        </strong>{' '}
                        (CPF/CNPJ, logradouro ou código IBGE). Complete o cadastro ou desmarque-os para emitir o lote.
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={uncheckIncompleteBatchClients}
                      className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-semibold whitespace-nowrap cursor-pointer shrink-0 self-start sm:self-auto"
                    >
                      Desmarcar incompletos
                    </button>
                  </div>
                )}

                {/* Client List */}
                <div className="flex-1 overflow-y-auto divide-y divide-[#F0ECF8] dark:divide-[#241B3A]">
                  {filteredBatchClients.length === 0 ? (
                    <div className="py-10 text-center text-sm text-[#6B6782] dark:text-[#A89EC0]">
                      Nenhum cliente encontrado neste filtro.
                    </div>
                  ) : (
                    filteredBatchClients.map((client) => {
                      const checked = batchSelectedIds.has(client.id);
                      const alreadyIssued = issuedInBatchMonthSet.has(client.id);
                      const pricing = resolveClientTotalForCompetence(client, batchRefMonth, batchRefYear);
                      const fiscalCheck = getClientBatchValidation(client);

                      return (
                        <div
                          key={client.id}
                          className={clsx(
                            'px-5 py-3 flex items-center justify-between gap-3 transition-colors',
                            checked
                              ? 'bg-[#F8F4FF] dark:bg-[#23183C]'
                              : 'hover:bg-[#FAF8FD] dark:hover:bg-[#1D1530]'
                          )}
                        >
                          <div
                            onClick={() => toggleBatchClient(client.id)}
                            className="flex items-start gap-3 min-w-0 flex-1 cursor-pointer"
                          >
                            <div
                              className={clsx(
                                'mt-0.5 w-5 h-5 rounded-md border flex items-center justify-center shrink-0 transition-colors',
                                checked
                                  ? 'bg-[#6B21A8] border-[#6B21A8] text-white'
                                  : 'border-[#C8C1D9] dark:border-[#47386B]'
                              )}
                            >
                              {checked && <Check size={12} strokeWidth={3} />}
                            </div>
                            <div className="min-w-0">
                              <p className="text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA] truncate">
                                {client.name}
                              </p>
                              <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-[#6B6782] dark:text-[#A89EC0]">
                                <span>
                                  {client.cpfCnpj ? client.cpfCnpj : 'Sem CPF/CNPJ cadastrado'}
                                </span>
                                {alreadyIssued && (
                                  <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                                    · Já emitida em {batchCompetenceKey}
                                  </span>
                                )}
                                {client.status === 'inativo' && (
                                  <span className="font-semibold text-amber-600 dark:text-amber-400">
                                    · Inativo
                                  </span>
                                )}
                              </div>
                              {!fiscalCheck.isValid && (
                                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-amber-700 dark:text-amber-400">
                                  <span className="font-medium">
                                    Falta para NFS-e:{' '}
                                    {fiscalCheck.missingRequired.map((i) => i.label).join(', ')}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setShowBatchModal(false);
                                      openSingleEmissionModal({
                                        clientId: client.id,
                                        competencia: batchCompetenceKey,
                                      });
                                    }}
                                    className="font-semibold underline hover:opacity-80 cursor-pointer"
                                  >
                                    Completar dados
                                  </button>
                                </div>
                              )}
                              {pricing.extra > 0 && (
                                <p className="text-[11px] font-medium text-[#6B21A8] dark:text-[#C084FC] mt-0.5 tabular-nums">
                                  Mensalidade {formatCurrencyBR(pricing.base)} + Extra{' '}
                                  {formatCurrencyBR(pricing.extra)}
                                  {pricing.extraReason ? ` (${pricing.extraReason})` : ''}
                                </p>
                              )}
                            </div>
                          </div>

                          <div className="w-28 shrink-0">
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              aria-label={`Valor para ${client.name}`}
                              value={batchAmounts[client.id] ?? ''}
                              onChange={(e) =>
                                setBatchAmounts((prev) => ({
                                  ...prev,
                                  [client.id]: e.target.value,
                                }))
                              }
                              placeholder="0,00"
                              className="w-full rounded-lg bg-white dark:bg-[#171126] border border-[#DCD6EA] dark:border-[#342754] px-2.5 py-1.5 text-xs font-semibold text-right tabular-nums text-[#1E1B2E] dark:text-[#F4F1FA]"
                            />
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                {/* Footer */}
                <div className="px-5 py-4 border-t border-[#EFEBF7] dark:border-[#281E40] bg-white dark:bg-[#171126] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 shrink-0">
                  <div className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
                    <span className="font-bold text-[#1E1B2E] dark:text-[#F4F1FA] tabular-nums">
                      {batchSelectedIds.size}
                    </span>{' '}
                    cliente(s) selecionado(s) · Total:{' '}
                    <span className="font-bold text-[#6B21A8] dark:text-[#C084FC] tabular-nums">
                      {formatCurrencyBR(batchSelectedTotalValue)}
                    </span>
                  </div>

                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowBatchModal(false)}
                      className="px-4 py-2 rounded-xl border border-[#DCD6EA] dark:border-[#342754] text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA] cursor-pointer"
                    >
                      Cancelar
                    </button>
                    <button
                      type="button"
                      disabled={batchSelectedIds.size === 0}
                      onClick={handleRunBatchEmission}
                      className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-[#6B21A8] hover:bg-[#581C87] text-white text-sm font-semibold transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Layers size={15} />
                      <span>Emitir {batchSelectedIds.size} nota(s)</span>
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MODAL 3: SINCRONIZAR PORTAL NACIONAL (ADN) E IMPORTAR POR CHAVE     */}
      {/* =================================================================== */}
      {showSyncModal && (
        <div
          className="fixed inset-0 z-[110] bg-[#140729]/65 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => !syncingAdn && !importingKey && setShowSyncModal(false)}
        >
          <div
            className="w-full max-w-lg rounded-2xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-[#EFEBF7] dark:border-[#281E40] flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">
                  Sincronizar Portal Nacional (ADN)
                </h3>
                <p className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
                  Importa notas antigas e notas emitidas diretamente no site da NFS-e Nacional ou em outro sistema
                </p>
              </div>
              <button
                type="button"
                disabled={syncingAdn || importingKey}
                onClick={() => setShowSyncModal(false)}
                className="p-1.5 rounded-lg text-[#6B6782] hover:bg-[#F5F4F9] dark:hover:bg-[#261B40] cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-5 space-y-5">
              {/* Target Environment Selector (allows syncing Production history even while testing in Homologação) */}
              <div className="space-y-2">
                <p className="text-xs font-semibold text-[#1E1B2E] dark:text-[#EDE8F7]">
                  Ambiente do Portal Nacional para consulta
                </p>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={syncingAdn || importingKey}
                    onClick={() => setSyncEnv('producao')}
                    className={clsx(
                      'px-3 py-2.5 rounded-xl border text-left transition-colors cursor-pointer disabled:opacity-60',
                      syncEnv === 'producao'
                        ? 'border-[#6B21A8] bg-[#F8F4FF] dark:bg-[#241640] dark:border-[#A855F7]'
                        : 'border-[#E2DCEB] dark:border-[#322550] bg-white dark:bg-[#1B142C] hover:bg-[#FAF8FD] dark:hover:bg-[#221938]'
                    )}
                  >
                    <p className="text-xs font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">
                      Produção (Oficiais)
                    </p>
                    <p className="text-[11px] text-[#6B6782] dark:text-[#A89EC0] mt-0.5 tabular-nums">
                      Todas as notas reais · NSU {fiscalConfig?.lastAdnNsuProducao || 0}
                    </p>
                  </button>

                  <button
                    type="button"
                    disabled={syncingAdn || importingKey}
                    onClick={() => setSyncEnv('homologacao')}
                    className={clsx(
                      'px-3 py-2.5 rounded-xl border text-left transition-colors cursor-pointer disabled:opacity-60',
                      syncEnv === 'homologacao'
                        ? 'border-[#6B21A8] bg-[#F8F4FF] dark:bg-[#241640] dark:border-[#A855F7]'
                        : 'border-[#E2DCEB] dark:border-[#322550] bg-white dark:bg-[#1B142C] hover:bg-[#FAF8FD] dark:hover:bg-[#221938]'
                    )}
                  >
                    <p className="text-xs font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">
                      Homologação (Testes)
                    </p>
                    <p className="text-[11px] text-[#6B6782] dark:text-[#A89EC0] mt-0.5 tabular-nums">
                      Ambiente de testes · NSU {fiscalConfig?.lastAdnNsuHomologacao || 0}
                    </p>
                  </button>
                </div>
              </div>

              {/* Automatic ADN Distribution Sync */}
              <div className="space-y-2.5">
                <p className="text-xs font-semibold text-[#1E1B2E] dark:text-[#EDE8F7]">
                  1. Busca automática pelo Certificado Digital A1 (
                  {syncEnv === 'producao' ? 'Produção' : 'Homologação'})
                </p>
                <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] leading-relaxed">
                  Consulta o Ambiente de Dados Nacional (ADN) com o CNPJ da empresa, baixa todas as NFS-e emitidas (inclusive notas antigas e emitidas fora deste sistema), salva no banco de dados, vincula automaticamente aos clientes cadastrados e libera o PDF e envio pelo WhatsApp.
                </p>

                {syncingAdn && syncProgressText && (
                  <div className="rounded-xl bg-[#F3E8FF] dark:bg-[#241740] border border-[#D8B4FE] dark:border-[#4C2F85] px-3 py-2.5 flex items-center gap-2 text-xs font-medium text-[#4C1D95] dark:text-[#E9D5FF]">
                    <Loader2 size={14} className="animate-spin text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
                    <span>{syncProgressText}</span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                  <button
                    type="button"
                    disabled={syncingAdn || importingKey}
                    onClick={() => handleSyncAdn(false, syncEnv)}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#6B21A8] hover:bg-[#581C87] text-white text-xs sm:text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60"
                  >
                    {syncingAdn ? (
                      <Loader2 size={15} className="animate-spin" />
                    ) : (
                      <RefreshCw size={15} />
                    )}
                    <span>Buscar novas notas</span>
                  </button>

                  <button
                    type="button"
                    disabled={syncingAdn || importingKey}
                    onClick={() => handleSyncAdn(true, syncEnv)}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-[#DCD6EA] dark:border-[#342754] bg-white dark:bg-[#1E1631] hover:bg-[#F5F4F9] dark:hover:bg-[#2A1F45] text-[#1E1B2E] dark:text-[#F4F1FA] text-xs sm:text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60"
                  >
                    <CloudDownload size={15} className="text-[#6B21A8] dark:text-[#C084FC]" />
                    <span>Sincronização completa</span>
                  </button>
                </div>
              </div>

              <div className="border-t border-[#EFEBF7] dark:border-[#281E40]" />

              {/* Specific Chave de Acesso Import */}
              <form onSubmit={handleImportByKey} className="space-y-2.5">
                <label className="block text-xs font-semibold text-[#1E1B2E] dark:text-[#EDE8F7]">
                  2. Importar nota específica pela Chave de Acesso (50 dígitos ·{' '}
                  {syncEnv === 'producao' ? 'Produção' : 'Homologação'})
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={importKeyInput}
                    onChange={(e) => setImportKeyInput(e.target.value)}
                    placeholder="Cole os 50 dígitos da chave da NFS-e..."
                    className="flex-1 rounded-xl bg-[#F5F4F9] dark:bg-[#211836] border border-[#DCD6EA] dark:border-[#342754] px-3 py-2 text-xs font-mono text-[#1E1B2E] dark:text-[#F4F1FA]"
                  />
                  <button
                    type="submit"
                    disabled={importingKey || syncingAdn || !importKeyInput.trim()}
                    className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-[#1E1B2E] hover:bg-[#2E0B5C] dark:bg-[#7C3AED] dark:hover:bg-[#6D28D9] text-white text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                  >
                    {importingKey ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <KeyRound size={14} />
                    )}
                    <span>Importar</span>
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MODAL 4: FILA MANUAL DO WHATSAPP WEB (QUANDO MODO = MANUAL)         */}
      {/* =================================================================== */}
      {manualWhatsappQueue.length > 0 && (
        <div
          className="fixed inset-0 z-[115] bg-[#140729]/65 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          onClick={() => setManualWhatsappQueue([])}
        >
          <div
            className="w-full max-w-lg max-h-[85vh] flex flex-col rounded-2xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-[#EFEBF7] dark:border-[#281E40] flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">
                  Envio manual pelo WhatsApp Web
                </h3>
                <p className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
                  Clique em cada cliente para abrir a mensagem já formatada no WhatsApp
                </p>
              </div>
              <button
                type="button"
                onClick={() => setManualWhatsappQueue([])}
                className="p-1.5 rounded-lg text-[#6B6782] hover:bg-[#F5F4F9] dark:hover:bg-[#261B40] cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="divide-y divide-[#F0ECF8] dark:divide-[#241B3A] overflow-y-auto flex-1">
              {manualWhatsappQueue.map((item) => {
                const matchedInv = invoices.find((i) => i.id === item.invoiceId);
                return (
                  <div
                    key={item.invoiceId}
                    className="px-5 py-3.5 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA] truncate">
                        {item.clientName}
                      </p>
                      <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] tabular-nums">
                        NFS-e nº {item.numeroNfse} · {item.phone}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {matchedInv && (
                        <button
                          type="button"
                          onClick={() => handleDownloadPdf(matchedInv)}
                          className="p-2 rounded-lg border border-[#DCD6EA] dark:border-[#342754] text-[#524E66] dark:text-[#C4B8DC] hover:bg-[#F5F4F9] dark:hover:bg-[#241B3A] cursor-pointer"
                          title="Baixar PDF para anexar"
                        >
                          <Download size={15} />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => openWhatsApp(item.phone, item.message)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer"
                      >
                        <ExternalLink size={13} />
                        <span>Abrir WhatsApp</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="px-5 py-3 border-t border-[#EFEBF7] dark:border-[#281E40] flex justify-end">
              <button
                type="button"
                onClick={() => setManualWhatsappQueue([])}
                className="px-4 py-2 rounded-xl bg-[#6B21A8] hover:bg-[#581C87] text-white text-xs font-semibold cursor-pointer"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MODAL 5: EXPORTAR XML POR PERÍODO PARA CONTABILIDADE                */}
      {/* =================================================================== */}
      {showXmlExportModal && (
        <div
          className="fixed inset-0 z-[115] bg-[#140729]/65 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => !xmlSearching && !xmlDownloading && setShowXmlExportModal(false)}
        >
          <div
            className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-2xl bg-white dark:bg-[#191229] border border-[#E5E0EF] dark:border-[#2C2045] shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="px-5 py-4 border-b border-[#EFEBF7] dark:border-[#281E40] flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/60 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
                  <FileCode2 size={18} />
                </div>
                <div className="min-w-0">
                  <h3 className="text-base font-bold text-[#1E1B2E] dark:text-[#F4F1FA] truncate">
                    Exportar XML para Contabilidade
                  </h3>
                  <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] truncate">
                    Pesquise por data inicial e final e baixe o XML oficial das notas do Portal Nacional
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={xmlSearching || xmlDownloading}
                onClick={() => setShowXmlExportModal(false)}
                className="p-1.5 rounded-lg text-[#6B6782] hover:bg-[#F5F4F9] dark:hover:bg-[#261B40] cursor-pointer disabled:opacity-50"
              >
                <X size={18} />
              </button>
            </div>

            {/* Body */}
            <div className="p-5 space-y-4 overflow-y-auto flex-1">
              <form onSubmit={handleSearchXmlPeriod} className="space-y-4">
                {/* Atalhos rápidos de período */}
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] font-semibold text-[#6B6782] dark:text-[#A89EC0] uppercase tracking-wider">
                    Atalhos:
                  </span>
                  <button
                    type="button"
                    disabled={xmlSearching || xmlDownloading}
                    onClick={() => applyXmlDatePreset('last7')}
                    className="px-2.5 py-1 rounded-lg border border-[#E2DCEB] dark:border-[#322550] bg-[#FAF8FD] dark:bg-[#211836] hover:bg-[#F3E8FF] dark:hover:bg-[#2B1F47] text-xs font-medium text-[#1E1B2E] dark:text-[#EDE8F7] transition-colors cursor-pointer"
                  >
                    Últimos 7 dias
                  </button>
                  <button
                    type="button"
                    disabled={xmlSearching || xmlDownloading}
                    onClick={() => applyXmlDatePreset('currentMonth')}
                    className="px-2.5 py-1 rounded-lg border border-[#E2DCEB] dark:border-[#322550] bg-[#FAF8FD] dark:bg-[#211836] hover:bg-[#F3E8FF] dark:hover:bg-[#2B1F47] text-xs font-medium text-[#1E1B2E] dark:text-[#EDE8F7] transition-colors cursor-pointer"
                  >
                    Mês atual
                  </button>
                  <button
                    type="button"
                    disabled={xmlSearching || xmlDownloading}
                    onClick={() => applyXmlDatePreset('previousMonth')}
                    className="px-2.5 py-1 rounded-lg border border-[#E2DCEB] dark:border-[#322550] bg-[#FAF8FD] dark:bg-[#211836] hover:bg-[#F3E8FF] dark:hover:bg-[#2B1F47] text-xs font-medium text-[#1E1B2E] dark:text-[#EDE8F7] transition-colors cursor-pointer"
                  >
                    Mês anterior
                  </button>
                </div>

                {/* Data Inicial e Data Final */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-1.5 text-xs font-semibold text-[#1E1B2E] dark:text-[#EDE8F7]">
                      <Calendar size={13} className="text-[#6B21A8] dark:text-[#C084FC]" />
                      <span>Data inicial</span>
                    </label>
                    <input
                      type="date"
                      value={xmlStartDate}
                      onChange={(e) => {
                        setXmlStartDate(e.target.value);
                        setXmlPreview(null);
                      }}
                      required
                      className="w-full rounded-xl bg-[#F5F4F9] dark:bg-[#211836] border border-[#DCD6EA] dark:border-[#342754] px-3 py-2.5 text-sm font-medium text-[#1E1B2E] dark:text-[#F4F1FA] focus:outline-none focus:ring-2 focus:ring-[#6B21A8]/30"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-1.5 text-xs font-semibold text-[#1E1B2E] dark:text-[#EDE8F7]">
                      <Calendar size={13} className="text-[#6B21A8] dark:text-[#C084FC]" />
                      <span>Data final</span>
                    </label>
                    <input
                      type="date"
                      value={xmlEndDate}
                      onChange={(e) => {
                        setXmlEndDate(e.target.value);
                        setXmlPreview(null);
                      }}
                      required
                      className="w-full rounded-xl bg-[#F5F4F9] dark:bg-[#211836] border border-[#DCD6EA] dark:border-[#342754] px-3 py-2.5 text-sm font-medium text-[#1E1B2E] dark:text-[#F4F1FA] focus:outline-none focus:ring-2 focus:ring-[#6B21A8]/30"
                    />
                  </div>
                </div>

                {/* Ambiente e Formato */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="block text-xs font-semibold text-[#1E1B2E] dark:text-[#EDE8F7]">
                      Ambiente das notas
                    </label>
                    <select
                      value={xmlEnvFilter}
                      onChange={(e) => {
                        setXmlEnvFilter(e.target.value as NfseXmlExportEnvFilter);
                        setXmlPreview(null);
                      }}
                      className="w-full rounded-xl bg-[#F5F4F9] dark:bg-[#211836] border border-[#DCD6EA] dark:border-[#342754] px-3 py-2.5 text-xs sm:text-sm font-medium text-[#1E1B2E] dark:text-[#F4F1FA]"
                    >
                      <option value="producao">Produção · Notas oficiais (Contabilidade)</option>
                      <option value="homologacao">Homologação · Testes</option>
                      <option value="all">Todos os ambientes</option>
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <label className="block text-xs font-semibold text-[#1E1B2E] dark:text-[#EDE8F7]">
                      Formato do download
                    </label>
                    <select
                      value={xmlFormat}
                      onChange={(e) => setXmlFormat(e.target.value as NfseXmlExportFormat)}
                      className="w-full rounded-xl bg-[#F5F4F9] dark:bg-[#211836] border border-[#DCD6EA] dark:border-[#342754] px-3 py-2.5 text-xs sm:text-sm font-medium text-[#1E1B2E] dark:text-[#F4F1FA]"
                    >
                      <option value="zip">Pacote ZIP com XMLs individuais (.zip) · Recomendado</option>
                      <option value="xml">Arquivo XML único consolidado (.xml)</option>
                    </select>
                  </div>
                </div>

                {xmlFormat === 'zip' ? (
                  <div className="rounded-xl bg-emerald-50/80 dark:bg-emerald-950/30 border border-emerald-200/80 dark:border-emerald-800/50 px-3.5 py-2.5 text-xs text-emerald-900 dark:text-emerald-200 leading-relaxed">
                    <strong>Padrão oficial para contabilidade:</strong> gera 1 arquivo <code>.xml</code> assinado por nota fiscal dentro do pacote <code>.zip</code>, compatível com Domínio, Questor, Alterdata, Contmatic, Fortes, SCI e demais sistemas contábeis.
                  </div>
                ) : (
                  <div className="rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/50 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200 leading-relaxed">
                    <strong>Atenção ao importar na contabilidade:</strong> o arquivo <code>.xml</code> único contém todas as notas do período dentro de <code>&lt;ListaNFSe&gt;</code>, mas o leiaute oficial do Padrão Nacional prevê 1 nota por arquivo — por isso, a maioria dos sistemas contábeis lê apenas a 1ª nota de um XML consolidado. Para importar todas as notas em lote, escolha <strong>Pacote ZIP com XMLs individuais (.zip)</strong>.
                  </div>
                )}

                {/* Sincronizar direto do Portal da NFS-e */}
                {certConfigured && (
                  <label className="flex items-start gap-2.5 p-3 rounded-xl bg-[#FAF8FD] dark:bg-[#211836] border border-[#E6E0F2] dark:border-[#322550] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={xmlSyncBeforeSearch}
                      onChange={(e) => setXmlSyncBeforeSearch(e.target.checked)}
                      className="mt-0.5 rounded border-[#C4B5FD] text-[#6B21A8] focus:ring-[#6B21A8]"
                    />
                    <span className="text-xs text-[#433E57] dark:text-[#D5CBE8] leading-relaxed">
                      <strong className="text-[#1E1B2E] dark:text-white">
                        Buscar novas notas direto do Portal da NFS-e (ADN)
                      </strong>{' '}
                      antes de montar o arquivo, garantindo que notas emitidas fora deste sistema também entrem no XML.
                    </span>
                  </label>
                )}

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="submit"
                    disabled={xmlSearching || xmlDownloading}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-[#DCD6EA] dark:border-[#342754] bg-white dark:bg-[#211836] hover:bg-[#F5F4F9] dark:hover:bg-[#2A1F45] text-xs sm:text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA] transition-colors cursor-pointer disabled:opacity-60"
                  >
                    {xmlSearching ? (
                      <Loader2 size={15} className="animate-spin text-[#6B21A8]" />
                    ) : (
                      <Search size={15} className="text-[#6B21A8] dark:text-[#C084FC]" />
                    )}
                    <span>{xmlSearching ? 'Consultando notas...' : 'Pesquisar período'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleDownloadXmlPeriod}
                    disabled={xmlSearching || xmlDownloading}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs sm:text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60 shadow-xs"
                  >
                    {xmlDownloading ? (
                      <Loader2 size={15} className="animate-spin" />
                    ) : (
                      <Download size={15} />
                    )}
                    <span>
                      {xmlDownloading
                        ? 'Gerando arquivo...'
                        : xmlPreview
                          ? `Baixar ${xmlFormat.toUpperCase()} (${xmlPreview.count} ${xmlPreview.count === 1 ? 'nota' : 'notas'})`
                          : `Pesquisar e Baixar ${xmlFormat.toUpperCase()}`}
                    </span>
                  </button>
                </div>
              </form>

              {/* Resultado da pesquisa */}
              {xmlPreview && (
                <div className="space-y-3 pt-2 border-t border-[#EFEBF7] dark:border-[#281E40]">
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                    <div className="rounded-xl bg-[#FAF8FD] dark:bg-[#211836] border border-[#E6E0F2] dark:border-[#322550] px-3.5 py-2.5">
                      <p className="text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0]">
                        Notas encontradas
                      </p>
                      <p className="text-lg font-extrabold text-[#1E1B2E] dark:text-white tabular-nums">
                        {xmlPreview.count}
                      </p>
                    </div>
                    <div className="rounded-xl bg-[#FAF8FD] dark:bg-[#211836] border border-[#E6E0F2] dark:border-[#322550] px-3.5 py-2.5">
                      <p className="text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0]">
                        Valor total no período
                      </p>
                      <p className="text-lg font-extrabold text-emerald-700 dark:text-emerald-400 tabular-nums">
                        {formatCurrencyBR(xmlPreview.totalAmount)}
                      </p>
                    </div>
                    <div className="col-span-2 sm:col-span-1 rounded-xl bg-[#FAF8FD] dark:bg-[#211836] border border-[#E6E0F2] dark:border-[#322550] px-3.5 py-2.5">
                      <p className="text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0]">
                        Novas do Portal NFS-e
                      </p>
                      <p className="text-lg font-extrabold text-[#6B21A8] dark:text-[#C084FC] tabular-nums">
                        +{xmlPreview.syncedNewCount}
                      </p>
                    </div>
                  </div>

                  {xmlPreview.syncWarning && (
                    <div className="rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/50 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                      {xmlPreview.syncWarning}
                    </div>
                  )}

                  {xmlPreview.invoices.length > 0 ? (
                    <div className="rounded-xl border border-[#E5E0EF] dark:border-[#2C2045] overflow-hidden">
                      <div className="max-h-56 overflow-y-auto divide-y divide-[#EFEBF7] dark:divide-[#261B3D]">
                        {xmlPreview.invoices.map((inv) => (
                          <div
                            key={inv.id}
                            className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs bg-white dark:bg-[#191229]"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-bold text-[#1E1B2E] dark:text-white tabular-nums">
                                  NFS-e nº {inv.numeroNfse}
                                </span>
                                <span className="text-[11px] text-[#6B6782] dark:text-[#A89EC0] tabular-nums">
                                  {inv.dataCompetencia.split('-').reverse().join('/')}
                                </span>
                                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-[#F3E8FF] dark:bg-[#2A1C46] text-[#6B21A8] dark:text-[#D8B4FE]">
                                  {inv.origin === 'adn' ? 'Portal NFS-e' : 'Sistema'}
                                </span>
                              </div>
                              <p className="text-[11px] text-[#6B6782] dark:text-[#A89EC0] truncate mt-0.5">
                                {inv.clientName}
                                {inv.clientDocument ? ` · ${inv.clientDocument}` : ''}
                              </p>
                            </div>
                            <span className="font-bold text-[#1E1B2E] dark:text-[#F4F1FA] tabular-nums shrink-0">
                              {formatCurrencyBR(inv.valor)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-xl border border-dashed border-[#DCD6EA] dark:border-[#342754] p-5 text-center text-xs text-[#6B6782] dark:text-[#A89EC0]">
                      Nenhuma nota fiscal autorizada encontrada nesse intervalo de datas.
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
