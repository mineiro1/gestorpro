import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { useRealtimeUpdates } from '../hooks/useRealtimeUpdates';
import { confirmDialog, toast } from '../lib/feedbackBus';
import { 
  Users, DollarSign, AlertCircle, CheckCircle, Clock, CreditCard, 
  MessageCircle, Eye, EyeOff, RefreshCw, Send, Calendar, TrendingUp, TrendingDown,
  ShieldCheck, ArrowRight, Check, Sparkles, AlertTriangle,
  CloudSun, CloudRain, Sun, CloudLightning, Wind, Droplets, Percent, ChevronLeft, ChevronRight, X, ArrowUpRight, Award, FileCheck,
  Crown, Gem, Gift, Star, RotateCcw, Receipt, Activity
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { 
  openWhatsApp, 
  sendMetaMessage, 
  sendEvolutionMessage, 
  sendAstraCallsMessage, 
  getEffectiveWhatsAppProvider,
  resolveAdminWhatsAppSettings,
  formatWhatsAppNumber
} from '../lib/whatsapp';
import { formatClientMessageTemplate } from '../lib/messageTemplates';
import { fetchWeatherData, WeatherData } from '../lib/weatherService';
import { evaluateClientContract, loadContractsMetadata, saveContractAdjustment, keepContractPrice, ClientContractInfo } from '../lib/contractUtils';
import { expensesService } from '../lib/expensesService';
import { DashboardSkeleton } from '../components/SkeletonLoaders';
import NfseEmitPromptModal, { type NfsePromptTarget } from '../components/NfseEmitPromptModal';
import { getApiUrl } from '../lib/apiConfig';
import { getAuthHeaders } from '../lib/authFetch';
import { getLocalDateYMD } from '../lib/visitGeofenceService';
import { fleetRealtimeService } from '../lib/fleetRealtime';
import {
  buildLiveOperationsSnapshot,
  extractTelemetryAndTrailsFromUsers,
  loadLiveOpsThresholds,
  mergeTelemetryMaps,
  type FleetTelemetryEntry,
  type FleetTrailPoint,
  type LiveOperationsSnapshot,
} from '../lib/liveOperationsEngine';

interface DashboardStats {
  totalClients: number;
  inactiveClients: number;
  totalToReceive: number;
  delayedClients: number;
  delayedTotalAmount: number;
  receivedThisMonth: number;
  receivedToday: number;
  pendingThisMonth: number;
  totalActiveContracts: number;
  ticketMedio: number;
  taxaRecebimento: number;
  expensesThisMonth: number;
  paidClientsThisMonth: number;
  pendingClientsThisMonth: number;
  delayedClientsThisMonth: number;
  totalClientsMetaMonth: number;
}

interface UpcomingClient {
  id: string;
  name: string;
  phone: string;
  monthlyPrice: number;
  extraAmount?: number;
  extraReason?: string;
  dueDate: string;
  diffDays: number;
  rawClient?: any;
}

export interface VipClientInfo {
  id: string;
  name: string;
  phone: string;
  monthlyFee: number;
  monthsActive: number;
  yearsActive: number;
  startDateFormatted: string;
  totalPaymentsCount: number;
  totalPaidAmount: number;
  isCurrentlyDelayed: boolean;
  vipScore: number;
  tier: 'diamond' | 'gold' | 'silver';
  tierLabel: string;
  tierBadgeColor: string;
  loyaltyBenefitSuggested: string;
  rawClient: any;
}

export default function Dashboard() {
  const { userProfile } = useAuth();
  const navigate = useNavigate();

  const [stats, setStats] = useState<DashboardStats>({
    totalClients: 0,
    inactiveClients: 0,
    totalToReceive: 0,
    delayedClients: 0,
    delayedTotalAmount: 0,
    receivedThisMonth: 0,
    receivedToday: 0,
    pendingThisMonth: 0,
    totalActiveContracts: 0,
    ticketMedio: 0,
    taxaRecebimento: 0,
    expensesThisMonth: 0,
    paidClientsThisMonth: 0,
    pendingClientsThisMonth: 0,
    delayedClientsThisMonth: 0,
    totalClientsMetaMonth: 0,
  });

  const [upcomingClients3to5, setUpcomingClients3to5] = useState<UpcomingClient[]>([]);
  const [upcomingClientsNext7, setUpcomingClientsNext7] = useState<UpcomingClient[]>([]);
  const [upcomingTab, setUpcomingTab] = useState<'3to5' | '7days'>('7days');

  const [clientsWithoutVisits, setClientsWithoutVisits] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date>(new Date());
  const [settlingClientId, setSettlingClientId] = useState<string | null>(null);
  const [nfsePromptTarget, setNfsePromptTarget] = useState<NfsePromptTarget | null>(null);

  // Privacy toggle (show/hide financial values)
  const [showValues, setShowValues] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('gestaopro_dashboard_show_values');
      return saved !== null ? saved === 'true' : true;
    } catch {
      return true;
    }
  });

  const toggleShowValues = () => {
    setShowValues(prev => {
      const next = !prev;
      try {
        localStorage.setItem('gestaopro_dashboard_show_values', String(next));
      } catch {}
      return next;
    });
  };

  // Sent reminders tracking (persisted to localStorage)
  const [sentReminders, setSentReminders] = useState<Record<string, string>>(() => {
    try {
      const stored = localStorage.getItem('gestaopro_billed_clients');
      return stored ? JSON.parse(stored) : {};
    } catch {
      return {};
    }
  });

  const [sendingReminderId, setSendingReminderId] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<{ text: string; isError?: boolean } | null>(null);

  // Weather & Storm Alert State
  const [weatherData, setWeatherData] = useState<WeatherData | null>(null);
  const [weatherLoading, setWeatherLoading] = useState<boolean>(false);

  // Live Operations Shortcut Snapshot (Operação ao Vivo)
  const [liveOpsSnapshot, setLiveOpsSnapshot] = useState<LiveOperationsSnapshot | null>(null);
  const [liveOpsLoading, setLiveOpsLoading] = useState<boolean>(false);
  const liveOpsLoadedRef = useRef<boolean>(false);

  // Contract Management & Annual Readjustment State
  const [contractClients, setContractClients] = useState<ClientContractInfo[]>([]);
  const [eligibleContractClients, setEligibleContractClients] = useState<ClientContractInfo[]>([]);
  const [selectedContractClient, setSelectedContractClient] = useState<ClientContractInfo | null>(null);
  const [adjustmentPercent, setAdjustmentPercent] = useState<number>(8);
  const [increaseAmountInput, setIncreaseAmountInput] = useState<string>('20.00'); // Valor de aumento manual (ex: R$ 20,00)
  const [customPriceInput, setCustomPriceInput] = useState<string>('');
  const [contractMessagePreview, setContractMessagePreview] = useState<string>('');
  const [sendContractWhatsapp, setSendContractWhatsapp] = useState<boolean>(true);
  const [isApplyingAdjustment, setIsApplyingAdjustment] = useState<boolean>(false);
  const [contractModalOpen, setContractModalOpen] = useState<boolean>(false);

  // VIP Clients & Loyalty Program State
  const [vipClients, setVipClients] = useState<VipClientInfo[]>([]);
  const [vipTierFilter, setVipTierFilter] = useState<'all' | 'diamond' | 'gold' | 'silver'>('all');
  const [selectedVipClient, setSelectedVipClient] = useState<VipClientInfo | null>(null);
  const [vipBenefitType, setVipBenefitType] = useState<'discount_percent' | 'discount_fixed' | 'service_gift'>('discount_percent');
  const [vipDiscountPercent, setVipDiscountPercent] = useState<number>(10);
  const [vipDiscountFixed, setVipDiscountFixed] = useState<number>(30);
  const [vipServiceGiftName, setVipServiceGiftName] = useState<string>('Cristalização Total da Piscina de Cortesia');
  const [applyDiscountToClientFee, setApplyDiscountToClientFee] = useState<boolean>(true);
  const [sendVipWhatsapp, setSendVipWhatsapp] = useState<boolean>(true);
  const [isApplyingVipBenefit, setIsApplyingVipBenefit] = useState<boolean>(false);
  const [vipModalOpen, setVipModalOpen] = useState<boolean>(false);

  // Lateral scrolling refs for card carousels
  const upcomingScrollRef = useRef<HTMLDivElement>(null);
  const unvisitedScrollRef = useRef<HTMLDivElement>(null);
  const contractsScrollRef = useRef<HTMLDivElement>(null);
  const vipScrollRef = useRef<HTMLDivElement>(null);

  const scrollContainer = (ref: React.RefObject<HTMLDivElement | null>, direction: 'left' | 'right', distance = 350) => {
    if (ref.current) {
      ref.current.scrollBy({
        left: direction === 'left' ? -distance : distance,
        behavior: 'smooth'
      });
    }
  };

  const adminId = userProfile?.role === 'admin' ? userProfile.uid : userProfile?.adminId;
  const refreshTrigger = useRealtimeUpdates(['clients', 'visits', 'oneoffjobs', 'payments'], 'admin_id', adminId);

  // Fetch all stats & indicators
  const fetchStats = useCallback(async (isManual = false) => {
    if (!userProfile?.uid) return;
    if (isManual) setIsRefreshing(true);

    try {
      const currentDate = new Date();
      const currentMonth = currentDate.getMonth() + 1;
      const currentYear = currentDate.getFullYear();
      const currentAdminId = userProfile.role === 'admin' ? userProfile.uid : userProfile.adminId;

      const getFormattedLocalDate = (d: any) => {
        if (!d) return '';
        try {
          if (typeof d === 'string' && d.includes('-')) {
            return d.split('T')[0];
          }
          const dt = new Date(d);
          const y = dt.getFullYear();
          const m = String(dt.getMonth() + 1).padStart(2, '0');
          const day = String(dt.getDate()).padStart(2, '0');
          return `${y}-${m}-${day}`;
        } catch(e) {
          return '';
        }
      };
      const todayStr = getFormattedLocalDate(new Date());

      let totalClients = 0;
      let inactiveClients = 0;
      let totalToReceive = 0;
      let actualDelayedClients = 0;
      let delayedTotalAmount = 0;
      let pendingThisMonth = 0;
      let receivedThisMonth = 0;
      let receivedToday = 0;
      let totalActiveContracts = 0;

      const clientsNoVisit: any[] = [];
      const totalActiveClientsList: any[] = [];
      const clientsWhoPaidThisMonth = new Set<string>();
      const clientsWithPaymentForRefMonth = new Set<string>();
      const delayedClientIds = new Set<string>();
      const paidClientsRefMonthSet = new Set<string>();
      const pendingClientsRefMonthSet = new Set<string>();
      const delayedClientsRefMonthSet = new Set<string>();

      const extractYearMonth = (dateVal: any): { year: number; month: number } | null => {
        if (!dateVal) return null;
        if (typeof dateVal === 'string' && dateVal.includes('-')) {
          const parts = dateVal.split('T')[0].split('-');
          const y = parseInt(parts[0], 10);
          const m = parseInt(parts[1], 10);
          if (!isNaN(y) && !isNaN(m)) return { year: y, month: m };
        }
        const dateObj = new Date(dateVal);
        if (isNaN(dateObj.getTime())) return null;
        return { year: dateObj.getFullYear(), month: dateObj.getMonth() + 1 };
      };

      // 1. Fetch Payments for current month
      const paymentsSnap = await supabase
        .from('payments')
        .select('*')
        .eq('admin_id', currentAdminId);

      if (paymentsSnap.data) {
        paymentsSnap.data.forEach((data: any) => {
          const paymentDate = data.paid_date || data.created_at;
          const paidYM = extractYearMonth(paymentDate);
          if (paidYM && paidYM.month === currentMonth && paidYM.year === currentYear) {
            receivedThisMonth += Number(data.amount || 0);
            if (data.client_id) {
              clientsWhoPaidThisMonth.add(data.client_id);
            }
          }

          const paymentDueYM = extractYearMonth(data.due_date);
          if (paymentDueYM && paymentDueYM.month === currentMonth && paymentDueYM.year === currentYear && data.client_id) {
            clientsWithPaymentForRefMonth.add(data.client_id);
          }

          if (paymentDate && getFormattedLocalDate(paymentDate) === todayStr) {
            receivedToday += Number(data.amount || 0);
          }
        });
      }

      // 2. Fetch Clients
      let clientsSnap;
      if (userProfile.role === 'employee') {
        clientsSnap = await supabase
          .from('clients')
          .select('*')
          .eq('admin_id', currentAdminId)
          .eq('employee_id', userProfile.uid);
      } else {
        clientsSnap = await supabase
          .from('clients')
          .select('*')
          .eq('admin_id', currentAdminId);
      }

      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(today.getDate() - 7);

      const list3to5: UpcomingClient[] = [];
      const listNext7: UpcomingClient[] = [];

      if (clientsSnap.data) {
        clientsSnap.data.forEach((data: any) => {
          const clientPrice = Number(data.monthly_price ?? data.monthly_fee ?? 0);
          const extraPrice = Number(data.extra_amount || 0);
          const fullPrice = clientPrice + extraPrice;

          if (data.active === false) {
            inactiveClients++;
            // Se inativo, só somamos para o mês se ele pagou ou se tem fatura em atraso
            const isOverdueDate = data.due_date && data.due_date < todayStr;
            if (!clientsWhoPaidThisMonth.has(data.id) && !isOverdueDate) {
              return;
            }
          } else {
            totalClients++;
            totalActiveContracts += clientPrice;
            totalActiveClientsList.push(data);
          }

          // Contabiliza no total a receber se estiver ativo ou se tiver débitos/pagamentos no mês
          if (data.active !== false || clientsWhoPaidThisMonth.has(data.id)) {
            totalToReceive += fullPrice;
          }

          if (data.due_date) {
            const [year, month, day] = data.due_date.split('-').map(Number);
            const due = new Date(year, month - 1, day);
            due.setHours(0, 0, 0, 0);

            const diffTime = due.getTime() - today.getTime();
            const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

            // Atrasados: se a data de vencimento é anterior a hoje, a parcela atual está vencida e não quitada
            if (due.getTime() < today.getTime()) {
              actualDelayedClients++;
              delayedTotalAmount += fullPrice;
              delayedClientIds.add(data.id);
            } else if (due.getFullYear() < currentYear || (due.getFullYear() === currentYear && due.getMonth() + 1 <= currentMonth)) {
              // Pendente neste mês (vence hoje ou nos próximos dias do mês corrente)
              pendingThisMonth += fullPrice;
            }

            // Classificação exclusiva para a Meta por Quantidade de Clientes do Mês de Referência
            const isDueInRefMonth = year === currentYear && month === currentMonth;
            const isDueAfterRefMonth = year > currentYear || (year === currentYear && month > currentMonth);

            if (data.active !== false && isDueInRefMonth) {
              // Cliente ativo com vencimento dentro do mês de referência ainda em aberto
              if (due.getTime() < today.getTime()) {
                delayedClientsRefMonthSet.add(data.id);
              } else {
                pendingClientsRefMonthSet.add(data.id);
              }
            } else if (
              (isDueAfterRefMonth || data.active === false) &&
              (clientsWithPaymentForRefMonth.has(data.id) || clientsWhoPaidThisMonth.has(data.id))
            ) {
              // Cliente que já quitou a parcela do mês de referência (vencimento avançou para mês futuro ou inativou após pagar)
              paidClientsRefMonthSet.add(data.id);
            }

            // Próximos Vencimentos: clientes ativos cujo vencimento está a partir de hoje
            if (data.active !== false && diffDays >= 0) {
              const upcomingItem: UpcomingClient = {
                id: data.id,
                name: data.name,
                phone: data.phone || '',
                monthlyPrice: clientPrice,
                extraAmount: extraPrice > 0 ? extraPrice : undefined,
                extraReason: data.extra_reason || undefined,
                dueDate: data.due_date,
                diffDays,
                rawClient: data
              };

              // Janela de 3 a 5 dias
              if (diffDays >= 3 && diffDays <= 5) {
                list3to5.push(upcomingItem);
              }

              // Janela dos próximos 7 dias (de hoje a +7 dias)
              if (diffDays >= 0 && diffDays <= 7) {
                listNext7.push(upcomingItem);
              }
            }
          } else if (clientsWithPaymentForRefMonth.has(data.id) || clientsWhoPaidThisMonth.has(data.id)) {
            paidClientsRefMonthSet.add(data.id);
          }
        });
      }

      // Ordena vencimentos pela data mais próxima
      list3to5.sort((a, b) => a.diffDays - b.diffDays);
      listNext7.sort((a, b) => a.diffDays - b.diffDays);
      setUpcomingClients3to5(list3to5);
      setUpcomingClientsNext7(listNext7);

      // 3. Fetch Recent Visits
      let recentVisitsSnap;
      if (userProfile.role === 'employee') {
        recentVisitsSnap = await supabase
          .from('visits')
          .select('client_id, date')
          .eq('admin_id', currentAdminId)
          .eq('employee_id', userProfile.uid)
          .gte('date', sevenDaysAgo.toISOString());
      } else {
        recentVisitsSnap = await supabase
          .from('visits')
          .select('client_id, date')
          .eq('admin_id', currentAdminId)
          .gte('date', sevenDaysAgo.toISOString());
      }

      const clientsWithRecentVisits = new Set(recentVisitsSnap.data?.map((v: any) => v.client_id) || []);

      totalActiveClientsList.forEach(data => {
        if (!clientsWithRecentVisits.has(data.id)) {
          clientsNoVisit.push({ ...data, lastVisitDate: data.last_visit_date });
        }
      });
      setClientsWithoutVisits(clientsNoVisit);

      // 4. Fetch One-Off Jobs (Serviços Avulsos do mês)
      let jobsSnap;
      if (userProfile.role === 'employee') {
        jobsSnap = await supabase
          .from('oneoffjobs')
          .select('*')
          .eq('admin_id', currentAdminId)
          .eq('employee_id', userProfile.uid);
      } else {
        jobsSnap = await supabase
          .from('oneoffjobs')
          .select('*')
          .eq('admin_id', currentAdminId);
      }

      if (jobsSnap.data) {
        jobsSnap.data.forEach((data: any) => {
          if (data.client_name === 'system_route_order' || data.title === 'system_route_order') return;
          let isCurrentMonthJob = false;
          let isPendingThisMonth = false;
          let isCompletedThisMonth = false;

          if (data.date) {
            const [year, month] = data.date.split('-').map(Number);
            if (year === currentYear && month === currentMonth) {
              isCurrentMonthJob = true;
            }
            if (year < currentYear || (year === currentYear && month <= currentMonth)) {
              if (data.status === 'pendente' || data.status === 'em_andamento') {
                isPendingThisMonth = true;
              }
            }
          } else if (data.created_at) {
            const dateObj = new Date(data.created_at);
            if (dateObj.getFullYear() === currentYear && dateObj.getMonth() + 1 === currentMonth) {
              isCurrentMonthJob = true;
            }
            if (dateObj.getFullYear() < currentYear || (dateObj.getFullYear() === currentYear && dateObj.getMonth() + 1 <= currentMonth)) {
              if (data.status === 'pendente' || data.status === 'em_andamento') {
                isPendingThisMonth = true;
              }
            }
          }

          if (data.status === 'concluido') {
            let checkDate: Date;
            if (data.updated_at) {
              checkDate = new Date(data.updated_at);
            } else if (data.date) {
              const [y, m, d] = data.date.split('-').map(Number);
              checkDate = new Date(y, m - 1, d || 1);
            } else {
              checkDate = new Date(data.created_at);
            }
            if (checkDate.getFullYear() === currentYear && checkDate.getMonth() + 1 === currentMonth) {
              isCompletedThisMonth = true;
            }
          }

          if (isCurrentMonthJob) {
            totalToReceive += Number(data.price || 0);
          }
          if (isPendingThisMonth) {
            pendingThisMonth += Number(data.price || 0);
          }
          if (data.status === 'concluido') {
            if (isCompletedThisMonth) {
              receivedThisMonth += Number(data.price || 0);
            }
            const jobDoneDate = data.completed_at || data.updated_at || data.created_at || data.date;
            if (getFormattedLocalDate(jobDoneDate) === todayStr) {
              receivedToday += Number(data.price || 0);
            }
          }
        });
      }

      // 4.5. Fetch Expenses (Despesas da empresa no mês)
      let expensesThisMonth = 0;
      try {
        const allExpenses = await expensesService.getExpenses(currentAdminId);
        allExpenses.forEach((exp: any) => {
          const expDate = exp.date || exp.created_at;
          if (expDate) {
            let ey: number, em: number;
            if (typeof expDate === 'string' && expDate.includes('-')) {
              const parts = expDate.split('T')[0].split('-');
              ey = parseInt(parts[0], 10);
              em = parseInt(parts[1], 10);
            } else {
              const d = new Date(expDate);
              ey = d.getFullYear();
              em = d.getMonth() + 1;
            }
            if (ey === currentYear && em === currentMonth) {
              expensesThisMonth += Number(exp.amount || 0);
            }
          }
        });
      } catch (expErr) {
        console.warn('[Dashboard] Erro ao carregar despesas:', expErr);
      }

      // Calculations:
      const ticketMedio = totalClients > 0 ? (totalActiveContracts / totalClients) : 0;
      const paidClientsThisMonth = paidClientsRefMonthSet.size;
      const pendingClientsThisMonth = pendingClientsRefMonthSet.size;
      const delayedClientsThisMonth = delayedClientsRefMonthSet.size;
      const totalClientsMetaMonth = paidClientsThisMonth + pendingClientsThisMonth + delayedClientsThisMonth;
      const taxaRecebimento = totalClientsMetaMonth > 0
        ? Math.min(100, Math.round((paidClientsThisMonth / totalClientsMetaMonth) * 100))
        : 0;

      setStats({
        totalClients,
        inactiveClients,
        totalToReceive,
        delayedClients: actualDelayedClients,
        delayedTotalAmount,
        receivedThisMonth,
        receivedToday,
        pendingThisMonth,
        totalActiveContracts,
        ticketMedio,
        taxaRecebimento,
        expensesThisMonth,
        paidClientsThisMonth,
        pendingClientsThisMonth,
        delayedClientsThisMonth,
        totalClientsMetaMonth,
      });

      // 5. Previsão do Tempo & Alerta Meteorológico para Piscinas (Open-Meteo)
      try {
        const weather = await fetchWeatherData();
        if (weather) setWeatherData(weather);
      } catch (err) {
        console.warn('Weather fetch failed:', err);
      }

      // 6. Gestão de Contratos e Alerta de Reajuste Anual Automático
      try {
        const contractsMeta = await loadContractsMetadata();
        const paymentsByClientList = new Map<string, any[]>();
        if (paymentsSnap?.data) {
          paymentsSnap.data.forEach((p: any) => {
            if (p.client_id) {
              const list = paymentsByClientList.get(p.client_id) || [];
              list.push(p);
              paymentsByClientList.set(p.client_id, list);
            }
          });
        }

        if (clientsSnap?.data) {
          const evaluated: ClientContractInfo[] = [];
          clientsSnap.data.forEach((client: any) => {
            if (client.active !== false) {
              const clientPayments = paymentsByClientList.get(client.id) || [];
              const info = evaluateClientContract(client, contractsMeta[client.id], clientPayments);
              evaluated.push(info);
            }
          });
          evaluated.sort((a, b) => b.monthsActive - a.monthsActive);
          setContractClients(evaluated);
          const eligible = evaluated.filter(c => c.isEligibleForAdjustment);
          setEligibleContractClients(eligible);
        }
      } catch (err) {
        console.warn('Contracts evaluation failed:', err);
      }

      // 7. Avaliação e Ranking de Clientes VIP (Maior tempo de contrato e pontualidade)
      try {
        const paymentsByClient: Record<string, { count: number; total: number }> = {};
        if (paymentsSnap?.data) {
          paymentsSnap.data.forEach((p: any) => {
            const cid = p.client_id;
            if (!cid) return;
            if (!paymentsByClient[cid]) paymentsByClient[cid] = { count: 0, total: 0 };
            paymentsByClient[cid].count += 1;
            paymentsByClient[cid].total += Number(p.amount || 0);
          });
        }

        const contractsMeta = await loadContractsMetadata();

        if (clientsSnap?.data) {
          const vips: VipClientInfo[] = [];

          clientsSnap.data.forEach((client: any) => {
            if (client.active === false) return;

            const isDelayed = delayedClientIds.has(client.id);
            // Clientes VIP priorizam pontualidade e fidelidade (sem débitos em atraso)
            if (isDelayed) return;

            const currentPrice = Number(client.monthly_price ?? client.monthly_fee ?? 0);
            if (currentPrice <= 0) return;

            const rawStartDate = contractsMeta[client.id]?.customStartDate || client.created_at || new Date().toISOString();
            const startDate = new Date(rawStartDate);
            const now = new Date();
            const totalMonths = Math.max(1, (now.getFullYear() - startDate.getFullYear()) * 12 + (now.getMonth() - startDate.getMonth()));
            const yearsActive = Math.floor(totalMonths / 12);
            const pInfo = paymentsByClient[client.id] || { count: 0, total: 0 };

            // Cálculo do Score VIP Aprimorado (0 a 100)
            // Valoriza pontualidade exemplar e pagamentos antecipados/em dia
            
            // 1. Pontualidade e Antecipação (até 55 pontos - Pilar Principal de Confiabilidade)
            // Cliente 100% em dia (sem atrasos) recebe base de 35 pontos
            let punctualityScore = 35;
            
            // Bônus adicional por histórico consistente de pagamentos registrados (+2 por pagamento até +15 pts)
            punctualityScore += Math.min(15, pInfo.count * 2);

            // Bônus especial de mérito para clientes que pagam no dia ou antecipadamente (+5 pts)
            if (pInfo.count > 0 && !isDelayed) {
              punctualityScore += 5;
            }
            punctualityScore = Math.min(55, punctualityScore);

            // 2. Tempo de Parceria / Fidelidade (até 25 pontos)
            // Reconhece a fidelidade sem penalizar clientes novos excelentes
            let timeScore = 12;
            if (totalMonths >= 24) timeScore = 25;
            else if (totalMonths >= 18) timeScore = 22;
            else if (totalMonths >= 12) timeScore = 19;
            else if (totalMonths >= 6) timeScore = 16;
            else if (totalMonths >= 3) timeScore = 14;

            // 3. Ticket Mensal (até 20 pontos)
            let ticketScore = 10;
            if (currentPrice >= 400) ticketScore = 20;
            else if (currentPrice >= 300) ticketScore = 16;
            else if (currentPrice >= 200) ticketScore = 12;

            const vipScore = Math.min(100, Math.round(timeScore + punctualityScore + ticketScore));

            // Classificação em Tiers
            let tier: 'diamond' | 'gold' | 'silver' = 'silver';
            let tierLabel = 'VIP Prata';
            let tierBadgeColor = 'bg-slate-100 text-slate-800 border-slate-300';
            let loyaltyBenefitSuggested = '5% de desconto de fidelidade OU Análise Química Especial de cortesia';

            if (vipScore >= 80 || (totalMonths >= 18 && vipScore >= 70)) {
              tier = 'diamond';
              tierLabel = 'VIP Diamante';
              tierBadgeColor = 'bg-cyan-100 text-cyan-900 border-cyan-300 shadow-xs';
              loyaltyBenefitSuggested = '10% de desconto de fidelidade OU Cristalização de Piscina de cortesia';
            } else if (vipScore >= 60 || (totalMonths >= 9 && vipScore >= 55)) {
              tier = 'gold';
              tierLabel = 'VIP Ouro';
              tierBadgeColor = 'bg-amber-100 text-amber-900 border-amber-300 shadow-xs';
              loyaltyBenefitSuggested = '8% de desconto de fidelidade OU Polimento de Bordas de cortesia';
            }

            vips.push({
              id: client.id,
              name: client.name,
              phone: client.phone || client.local_phone || '',
              monthlyFee: currentPrice,
              monthsActive: totalMonths,
              yearsActive,
              startDateFormatted: rawStartDate.split('T')[0],
              totalPaymentsCount: pInfo.count,
              totalPaidAmount: pInfo.total,
              isCurrentlyDelayed: false,
              vipScore,
              tier,
              tierLabel,
              tierBadgeColor,
              loyaltyBenefitSuggested,
              rawClient: client
            });
          });

          // Ordena por Score VIP decrescente e meses ativos decrescentes
          vips.sort((a, b) => b.vipScore - a.vipScore || b.monthsActive - a.monthsActive);
          setVipClients(vips);
        }
      } catch (err) {
        console.warn('VIP clients evaluation failed:', err);
      }

      setLastUpdated(new Date());
    } catch (error) {
      console.error(error);
    } finally {
      setLoading(false);
      if (isManual) {
        setTimeout(() => setIsRefreshing(false), 400);
      }
    }
  }, [userProfile]);

  const fetchLiveOpsSummary = useCallback(async () => {
    if (!userProfile?.uid || (userProfile.role !== 'admin' && userProfile.role !== 'manager')) return;
    const currentAdminId = userProfile.role === 'admin' ? userProfile.uid : userProfile.adminId;
    if (!currentAdminId) return;

    if (!liveOpsLoadedRef.current) setLiveOpsLoading(true);
    try {
      const todayYmd = getLocalDateYMD(new Date());
      const [y, m, d] = todayYmd.split('-').map(Number);
      const startIso = new Date(y, m - 1, d, 0, 0, 0, 0).toISOString();
      const endIso = new Date(y, m - 1, d, 23, 59, 59, 999).toISOString();

      const authHeaders = await getAuthHeaders();

      const [employeesRes, clientsRes, visitsByTimeRes, visitsByDateRes, visitsByCreatedRes, oneOffRes, fleetRes] = await Promise.all([
        supabase
          .from('users')
          .select('*')
          .or(`id.eq.${currentAdminId},admin_id.eq.${currentAdminId}`),
        supabase
          .from('clients')
          .select('*')
          .eq('admin_id', currentAdminId),
        supabase
          .from('visits')
          .select('*')
          .eq('admin_id', currentAdminId)
          .eq('time', todayYmd),
        supabase
          .from('visits')
          .select('*')
          .eq('admin_id', currentAdminId)
          .gte('date', startIso)
          .lte('date', endIso),
        supabase
          .from('visits')
          .select('*')
          .eq('admin_id', currentAdminId)
          .gte('created_at', startIso)
          .lte('created_at', endIso),
        supabase
          .from('oneoffjobs')
          .select('*')
          .eq('admin_id', currentAdminId),
        fetch(getApiUrl('/api/fleet/telemetry'), {
          headers: authHeaders,
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);

      const employees = (employeesRes.data || []).filter(
        (u: any) => u.active !== false && (u.role === 'employee' || u.role === 'admin' || u.role === 'manager')
      );
      if (userProfile?.uid && !employees.some((u: any) => String(u.id) === String(userProfile.uid))) {
        employees.push({
          id: userProfile.uid,
          name: userProfile.name || 'Administrador',
          role: userProfile.role || 'admin',
        });
      }

      const visitMap = new Map<string, any>();
      for (const v of [
        ...(visitsByTimeRes.data || []),
        ...(visitsByDateRes.data || []),
        ...(visitsByCreatedRes.data || []),
      ]) {
        if (v?.id) visitMap.set(String(v.id), v);
      }

      const fromUsers = extractTelemetryAndTrailsFromUsers(employees, todayYmd);
      const presenceState = fleetRealtimeService.getPresenceState();
      const telemetryByEmployee: Record<string, FleetTelemetryEntry> = mergeTelemetryMaps(
        fromUsers.telemetryByEmployee,
        fleetRes?.telemetry,
        presenceState
      );
      const trailsByEmployee: Record<string, FleetTrailPoint[]> = { ...fromUsers.trailsByEmployee };
      if (fleetRes?.trails && typeof fleetRes.trails === 'object') {
        for (const [uid, pts] of Object.entries(fleetRes.trails)) {
          if (Array.isArray(pts) && pts.length >= (trailsByEmployee[uid]?.length || 0)) {
            trailsByEmployee[uid] = pts as FleetTrailPoint[];
          }
        }
      }

      const snapshot = buildLiveOperationsSnapshot({
        routeDate: todayYmd,
        employees,
        clients: (clientsRes.data || []).filter((c: any) => c.active !== false),
        visits: Array.from(visitMap.values()),
        oneOffJobs: oneOffRes.data || [],
        telemetryByEmployee,
        trailsByEmployee,
        thresholds: loadLiveOpsThresholds(),
      });

      liveOpsLoadedRef.current = true;
      setLiveOpsSnapshot(snapshot);
    } catch (err) {
      console.warn('Live operations summary fetch failed:', err);
    } finally {
      setLiveOpsLoading(false);
    }
  }, [userProfile]);

  useEffect(() => {
    fetchStats();
    fetchLiveOpsSummary();

    const handleFocus = () => {
      fetchStats();
      fetchLiveOpsSummary();
    };
    const handleGlobal = () => {
      fetchStats(true);
      fetchLiveOpsSummary();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        fetchStats();
        fetchLiveOpsSummary();
      }
    };
    window.addEventListener('focus', handleFocus);
    window.addEventListener('app-global-refresh', handleGlobal);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('app-global-refresh', handleGlobal);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [fetchStats, fetchLiveOpsSummary, refreshTrigger]);

  // Currency Formatter
  const formatCurrency = (value: number) => {
    if (!showValues) return 'R$ ****';
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value);
  };

  const formatDateBR = (dateStr: string) => {
    if (!dateStr) return '';
    const [y, m, d] = dateStr.split('-');
    return `${d}/${m}/${y}`;
  };

  const calculateNextDueDateDashboard = (currentDueDate: string, baseDay?: number): string => {
    const [year, month, day] = currentDueDate.split('-').map(Number);
    const targetDay = baseDay || day || 1;
    let nextMonth = month + 1;
    let nextYear = year;
    if (nextMonth > 12) {
      nextMonth = 1;
      nextYear += 1;
    }
    const lastDayOfNextMonth = new Date(nextYear, nextMonth, 0).getDate();
    const finalDay = Math.min(targetDay, lastDayOfNextMonth);
    return `${nextYear}-${String(nextMonth).padStart(2, '0')}-${String(finalDay).padStart(2, '0')}`;
  };

  // Dar baixa rápida direto pelo Dashboard + disparo da pergunta de NFS-e
  const handleQuickSettlePayment = async (client: UpcomingClient) => {
    if (!userProfile || settlingClientId) return;
    const totalDue = Number(client.monthlyPrice || 0) + Number(client.extraAmount || 0);
    const ok = await confirmDialog({
      title: 'Confirmar Baixa de Pagamento',
      message: `Deseja dar baixa no pagamento de ${client.name} no valor de ${formatCurrency(totalDue)} (vencimento ${formatDateBR(client.dueDate)})?`,
      confirmLabel: 'Sim, dar baixa',
      cancelLabel: 'Cancelar',
      tone: 'primary',
    });
    if (!ok) return;

    setSettlingClientId(client.id);
    try {
      const currentDate = new Date();
      const raw = client.rawClient || {};
      const previousDueDate = client.dueDate || raw.due_date || null;

      let refMonth = currentDate.getMonth() + 1;
      let refYear = currentDate.getFullYear();
      if (previousDueDate) {
        const due = new Date(`${previousDueDate}T12:00:00`);
        refMonth = due.getMonth() + 1;
        refYear = due.getFullYear();
      }

      if (previousDueDate) {
        const baseDay = raw.base_due_day || parseInt(previousDueDate.split('-')[2], 10) || 1;
        const nextDueDate = calculateNextDueDateDashboard(previousDueDate, baseDay);
        await supabase
          .from('clients')
          .update({
            due_date: nextDueDate,
            base_due_day: baseDay,
            extra_amount: 0,
            extra_reason: '',
          })
          .eq('id', client.id);
      }

      const currentAdminId = userProfile.role === 'admin' ? userProfile.uid : userProfile.adminId;
      const { data: insertedPayment, error: insertError } = await supabase
        .from('payments')
        .insert({
          admin_id: currentAdminId,
          client_id: client.id,
          amount: totalDue,
          base_amount: client.monthlyPrice,
          extra_amount: Number(client.extraAmount || 0),
          extra_reason: client.extraReason || null,
          month: currentDate.getMonth() + 1,
          year: currentDate.getFullYear(),
          ref_month: refMonth,
          ref_year: refYear,
          previous_due_date: previousDueDate,
          status: 'pago',
          paid_date: currentDate.toISOString().split('T')[0],
          due_date: previousDueDate || currentDate.toISOString().split('T')[0],
        })
        .select('id')
        .single();

      if (insertError) throw new Error(insertError.message);

      toast.success(`Pagamento de ${client.name} confirmado!`, 'Baixa Registrada');
      fetchStats(true);

      setNfsePromptTarget({
        clientId: client.id,
        clientName: client.name,
        clientDocument: raw.cpf_cnpj || '',
        paymentId: insertedPayment?.id || null,
        amount: totalDue,
        refMonth,
        refYear,
      });
    } catch (err: any) {
      console.error('[Dashboard QuickSettle] Erro:', err);
      toast.error(err?.message || 'Erro ao dar baixa no pagamento.');
    } finally {
      setSettlingClientId(null);
    }
  };

  // Envio de lembrete preventivo (WhatsApp AstraCalls / Meta / Evolution / Web)
  const handleSendPreventiveReminder = async (client: UpcomingClient) => {
    try {
      setSendingReminderId(client.id);

      const currentAdminId = userProfile?.role === 'admin' ? userProfile.uid : userProfile?.adminId;
      const resolved = await resolveAdminWhatsAppSettings(currentAdminId, userProfile);
      let currentSettings: any = { ...(userProfile?.whatsappSettings || {}), ...(resolved || {}) };

      if (!client.phone) {
        alert(`O cliente ${client.name} não possui telefone cadastrado.`);
        return;
      }

      const todayStr = new Date().toLocaleDateString('pt-BR');
      const updatedReminders = { ...sentReminders, [client.id]: todayStr };
      setSentReminders(updatedReminders);
      try {
        localStorage.setItem('gestaopro_billed_clients', JSON.stringify(updatedReminders));
      } catch (e) {}

      const cleanPhone = client.phone.replace(/\D/g, '');
      const reminderTemplate = currentSettings.reminderMessage || 
        'Olá {nome}, tudo bem? Passando para lembrar que sua mensalidade no valor de R$ {valor} vence no dia {vencimento}. Qualquer dúvida estamos à disposição!';

      const fullTotal = client.monthlyPrice + (client.extraAmount || 0);

      const currentPixKey = currentSettings.pixKey || (userProfile?.whatsappSettings as any)?.pixKey || '';
      const currentPixReceiver = currentSettings.pixReceiverName || (userProfile?.whatsappSettings as any)?.pixReceiverName || '';
      const shouldAppendPix = currentSettings.autoAppendPix !== false;

      let message = formatClientMessageTemplate(reminderTemplate, {
        name: client.name,
        phone: client.phone,
        monthly_price: fullTotal,
        monthlyFee: fullTotal,
        due_date: client.dueDate,
        dueDate: client.dueDate,
        extraAmount: client.extraAmount,
        extra_amount: client.extraAmount,
        extraReason: client.extraReason,
        extra_reason: client.extraReason,
        pixKey: currentPixKey,
        pixReceiverName: currentPixReceiver
      }, {
        companyName: currentSettings?.companyName || userProfile?.whatsappSettings?.companyName || 'RS Piscinas',
        portalUrl: 'www.rspiscinas.app.br/client-panel',
        pixKey: currentPixKey,
        pixReceiverName: currentPixReceiver
      });

      if (shouldAppendPix && currentPixKey && !message.includes(currentPixKey)) {
        message += `\n\n*Chave PIX para pagamento:*\n${currentPixKey}${currentPixReceiver ? `\n*Titular:* ${currentPixReceiver}` : ''}`;
      }

      const billingMsgClientId = `preventive_${client.id}_${client.dueDate}_${new Date().toISOString().slice(0, 10)}`;
      const effectiveProvider = getEffectiveWhatsAppProvider(currentSettings);

      if (effectiveProvider === 'manual') {
        openWhatsApp(`55${cleanPhone}`, message);
        setFeedbackMessage({ text: `WhatsApp aberto para envio a ${client.name}.` });
      } else if (effectiveProvider === 'astracalls') {
        try {
          await sendAstraCallsMessage(client.phone, message, currentSettings, billingMsgClientId);
          setFeedbackMessage({ text: `Lembrete preventivo enviado com sucesso para ${client.name} via AstraCalls!` });
        } catch (err: any) {
          console.error(err);
          if (await confirmDialog({
            title: 'Envio manual pelo WhatsApp',
            message: `Falha no AstraCalls (${err.message}). Deseja abrir o WhatsApp no aparelho para enviar manualmente?`,
            confirmLabel: 'Abrir WhatsApp',
          })) {
            openWhatsApp(`55${cleanPhone}`, message);
          }
        }
      } else if (effectiveProvider === 'meta') {
        try {
          await sendMetaMessage(client.phone, message, currentSettings, billingMsgClientId);
          setFeedbackMessage({ text: `Lembrete preventivo enviado via WhatsApp Oficial Meta para ${client.name}!` });
        } catch (err: any) {
          console.error(err);
          if (await confirmDialog({
            title: 'Envio manual pelo WhatsApp',
            message: `Falha na Meta API (${err.message}). Deseja abrir o WhatsApp no aparelho para enviar manualmente?`,
            confirmLabel: 'Abrir WhatsApp',
          })) {
            openWhatsApp(`55${cleanPhone}`, message);
          }
        }
      } else if (effectiveProvider === 'evolution') {
        try {
          await sendEvolutionMessage(client.phone, message, currentSettings, billingMsgClientId);
          setFeedbackMessage({ text: `Lembrete preventivo enviado via Evolution para ${client.name}!` });
        } catch (err: any) {
          console.error(err);
          if (await confirmDialog({
            title: 'Envio manual pelo WhatsApp',
            message: `Falha na Evolution API (${err.message}). Deseja abrir o WhatsApp no aparelho para enviar manualmente?`,
            confirmLabel: 'Abrir WhatsApp',
          })) {
            openWhatsApp(`55${cleanPhone}`, message);
          }
        }
      } else {
        openWhatsApp(`55${cleanPhone}`, message);
        setFeedbackMessage({ text: `WhatsApp aberto para envio a ${client.name}.` });
      }
    } catch (e: any) {
      console.error(e);
      alert('Erro ao enviar lembrete: ' + (e.message || ''));
    } finally {
      setSendingReminderId(null);
      setTimeout(() => setFeedbackMessage(null), 5000);
    }
  };

  // Weather Refresh
  const handleRefreshWeather = async () => {
    setWeatherLoading(true);
    try {
      localStorage.removeItem('gestaopro_weather_cache');
      const data = await fetchWeatherData();
      if (data) {
        setWeatherData(data);
        setFeedbackMessage({ text: 'Previsão do tempo atualizada com sucesso!' });
      }
    } catch (e: any) {
      console.error(e);
      setFeedbackMessage({ text: 'Não foi possível atualizar a previsão do tempo.', isError: true });
    } finally {
      setWeatherLoading(false);
      setTimeout(() => setFeedbackMessage(null), 4000);
    }
  };

  // Mensagem oficial requerida pelo usuário para comunicado de reajuste
  const generateContractMessage = (clientName: string, newPriceFormatted: string) => {
    return `Olá, ${clientName}! Tudo bem?

Passando primeiramente para agradecer pela confiança no meu trabalho com a RS Piscinas!

Gostaria de informar que, devido ao aumento recente nos custos necessários para a realização do serviço, precisarei fazer um pequeno reajuste na sua mensalidade para continuar entregando o mesmo padrão de qualidade.

Esse reajuste passará a valer a partir do seu próximo pagamento, e o novo valor da sua mensalidade será de R$ ${newPriceFormatted}.

Agradeço muito a compreensão e sigo à disposição para manter a sua piscina sempre limpa e bem cuidada! Qualquer dúvida, é só me chamar.

Um abraço,
Renivaldo`;
  };

  // Contract Adjustment Handlers
  const openAdjustmentModal = (clientInfo: ClientContractInfo) => {
    setSelectedContractClient(clientInfo);
    // Valor padrão do aumento sugerido: R$ 20,00 conforme solicitado pelo usuário
    const defaultIncrease = 20.0;
    const calculated = clientInfo.currentPrice + defaultIncrease;
    setIncreaseAmountInput(defaultIncrease.toFixed(2));
    setCustomPriceInput(calculated.toFixed(2));
    const pct = clientInfo.currentPrice > 0 ? (defaultIncrease / clientInfo.currentPrice) * 100 : 8;
    setAdjustmentPercent(Math.round(pct * 10) / 10);
    setContractMessagePreview(generateContractMessage(clientInfo.clientName, calculated.toFixed(2).replace('.', ',')));
    setSendContractWhatsapp(true);
    setContractModalOpen(true);
  };

  const handleIncreaseAmountChange = (val: string) => {
    setIncreaseAmountInput(val);
    const inc = parseFloat(val.replace(',', '.'));
    if (!isNaN(inc) && selectedContractClient) {
      const newTotal = Math.max(0, selectedContractClient.currentPrice + inc);
      setCustomPriceInput(newTotal.toFixed(2));
      const pct = selectedContractClient.currentPrice > 0 ? (inc / selectedContractClient.currentPrice) * 100 : 0;
      setAdjustmentPercent(Math.round(pct * 10) / 10);
      setContractMessagePreview(generateContractMessage(selectedContractClient.clientName, newTotal.toFixed(2).replace('.', ',')));
    }
  };

  const handlePresetIncrease = (amount: number) => {
    setIncreaseAmountInput(amount.toFixed(2));
    if (selectedContractClient) {
      const newTotal = selectedContractClient.currentPrice + amount;
      setCustomPriceInput(newTotal.toFixed(2));
      const pct = selectedContractClient.currentPrice > 0 ? (amount / selectedContractClient.currentPrice) * 100 : 0;
      setAdjustmentPercent(Math.round(pct * 10) / 10);
      setContractMessagePreview(generateContractMessage(selectedContractClient.clientName, newTotal.toFixed(2).replace('.', ',')));
    }
  };

  const handlePercentChange = (pct: number) => {
    setAdjustmentPercent(pct);
    if (selectedContractClient) {
      const inc = selectedContractClient.currentPrice * (pct / 100);
      const calculated = selectedContractClient.currentPrice + inc;
      setIncreaseAmountInput(inc.toFixed(2));
      setCustomPriceInput(calculated.toFixed(2));
      setContractMessagePreview(generateContractMessage(selectedContractClient.clientName, calculated.toFixed(2).replace('.', ',')));
    }
  };

  const handleCustomPriceChange = (val: string) => {
    setCustomPriceInput(val);
    const num = parseFloat(val.replace(',', '.'));
    if (!isNaN(num) && selectedContractClient) {
      const diff = num - selectedContractClient.currentPrice;
      setIncreaseAmountInput(diff > 0 ? diff.toFixed(2) : '0.00');
      const pct = selectedContractClient.currentPrice > 0 ? (diff / selectedContractClient.currentPrice) * 100 : 0;
      setAdjustmentPercent(Math.round(pct * 10) / 10);
      setContractMessagePreview(generateContractMessage(selectedContractClient.clientName, num.toFixed(2).replace('.', ',')));
    }
  };

  const handleKeepContractPrice = async (clientInfo?: ClientContractInfo | null) => {
    const target = clientInfo || selectedContractClient;
    if (!target) return;

    setIsApplyingAdjustment(true);
    try {
      const success = await keepContractPrice(target.clientId);
      if (!success) {
        throw new Error('Falha ao registrar manutenção do valor');
      }

      setFeedbackMessage({ text: `Valor mantido em R$ ${target.currentPrice.toFixed(2)} para ${target.clientName}. O contrato foi renovado para o próximo ciclo sem reajuste.` });
      setContractModalOpen(false);
      setSelectedContractClient(null);
      await fetchStats(true);
    } catch (err: any) {
      console.error(err);
      alert('Erro ao manter valor: ' + (err.message || ''));
    } finally {
      setIsApplyingAdjustment(false);
      setTimeout(() => setFeedbackMessage(null), 5000);
    }
  };

  const handleTestWithTeste2 = async () => {
    setIsApplyingAdjustment(true);
    try {
      let teste2Id = 'f1e48b7c-a410-43a4-bdb9-ffc70dbd33e8';
      const { data: existingClient } = await supabase
        .from('clients')
        .select('*')
        .ilike('name', '%teste2%')
        .maybeSingle();

      if (existingClient) {
        teste2Id = existingClient.id;
        await supabase
          .from('clients')
          .update({
            monthly_price: 200,
            monthly_fee: 200,
            active: true
          })
          .eq('id', teste2Id);
      } else {
        const { data: newClient } = await supabase
          .from('clients')
          .insert({
            id: teste2Id,
            name: 'teste2',
            monthly_price: 200,
            monthly_fee: 200,
            active: true,
            phone: '556791907236'
          })
          .select()
          .single();
        if (newClient) teste2Id = newClient.id;
      }

      localStorage.removeItem(`contract_meta_${teste2Id}`);
      await supabase.from('settings').delete().like('id', `%${teste2Id}%`);

      await fetchStats(true);

      const targetClient: ClientContractInfo = {
        clientId: teste2Id,
        clientName: existingClient?.name || 'teste2',
        clientPhone: existingClient?.phone || existingClient?.local_phone || '556791907236',
        startDate: '2025-01-01',
        monthsActive: 13,
        yearsActive: 1,
        isEligibleForAdjustment: true,
        anniversaryMonthName: 'Janeiro',
        currentPrice: 200
      };

      openAdjustmentModal(targetClient);
      setFeedbackMessage({ text: 'Cliente teste2 pronto para teste! Modal aberto para simulação (+ R$ 20,00).' });
    } catch (e: any) {
      console.error('Erro ao testar com teste2:', e);
      alert('Erro ao carregar teste com teste2: ' + (e.message || ''));
    } finally {
      setIsApplyingAdjustment(false);
      setTimeout(() => setFeedbackMessage(null), 5000);
    }
  };

  const handleResetTeste2 = handleTestWithTeste2;

  const executeContractAdjustment = async () => {
    if (!selectedContractClient) return;
    const newPrice = parseFloat(customPriceInput.replace(',', '.'));
    if (isNaN(newPrice) || newPrice <= 0) {
      alert('Por favor, informe um valor de mensalidade válido.');
      return;
    }

    setIsApplyingAdjustment(true);
    try {
      const success = await saveContractAdjustment(
        selectedContractClient.clientId,
        newPrice,
        adjustmentPercent
      );

      if (!success) {
        throw new Error('Falha ao salvar o reajuste no banco de dados');
      }

      const formattedNewPrice = newPrice.toFixed(2).replace('.', ',');

      // Se solicitado, dispara o comunicado de reajuste oficial no WhatsApp do cliente
      if (sendContractWhatsapp && selectedContractClient.clientPhone) {
        const currentAdminId = userProfile?.role === 'admin' ? userProfile.uid : userProfile?.adminId;
        const currentSettings = await resolveAdminWhatsAppSettings(currentAdminId, userProfile);

        const message = contractMessagePreview.trim() || generateContractMessage(selectedContractClient.clientName, formattedNewPrice);

        const effectiveProvider = getEffectiveWhatsAppProvider(currentSettings);
        const formattedPhone = formatWhatsAppNumber(selectedContractClient.clientPhone);
        const msgId = `adj_${selectedContractClient.clientId}_${Date.now()}`;

        if (effectiveProvider === 'astracalls') {
          try {
            await sendAstraCallsMessage(formattedPhone, message, currentSettings, msgId);
          } catch {
            openWhatsApp(formattedPhone, message);
          }
        } else if (effectiveProvider === 'meta') {
          try {
            await sendMetaMessage(formattedPhone, message, currentSettings, msgId);
          } catch {
            openWhatsApp(formattedPhone, message);
          }
        } else if (effectiveProvider === 'evolution') {
          try {
            await sendEvolutionMessage(formattedPhone, message, currentSettings, msgId);
          } catch {
            openWhatsApp(formattedPhone, message);
          }
        } else {
          openWhatsApp(formattedPhone, message);
        }
      }

      setFeedbackMessage({ text: `Mensalidade atualizada para R$ ${formattedNewPrice} no cadastro de ${selectedContractClient.clientName} com sucesso!` });
      setContractModalOpen(false);
      setSelectedContractClient(null);
      await fetchStats(true);
    } catch (err: any) {
      console.error(err);
      alert('Erro ao aplicar reajuste: ' + (err.message || ''));
    } finally {
      setIsApplyingAdjustment(false);
      setTimeout(() => setFeedbackMessage(null), 5000);
    }
  };

  // VIP Loyalty Benefit Handlers
  const openVipModal = (client: VipClientInfo) => {
    setSelectedVipClient(client);
    setVipBenefitType(client.tier === 'diamond' ? 'discount_percent' : client.tier === 'gold' ? 'discount_percent' : 'service_gift');
    setVipDiscountPercent(client.tier === 'diamond' ? 10 : client.tier === 'gold' ? 8 : 5);
    setVipDiscountFixed(30);
    setVipServiceGiftName(
      client.tier === 'diamond'
        ? 'Cristalização Total da Piscina de Cortesia'
        : client.tier === 'gold'
        ? 'Polimento e Limpeza de Bordas de Cortesia'
        : 'Análise Química Laboratorial Especial de Cortesia'
    );
    setApplyDiscountToClientFee(true);
    setSendVipWhatsapp(true);
    setVipModalOpen(true);
  };

  const getVipBenefitDescription = (client: VipClientInfo) => {
    if (vipBenefitType === 'discount_percent') {
      const discVal = client.monthlyFee * (vipDiscountPercent / 100);
      const newFee = client.monthlyFee - discVal;
      return `${vipDiscountPercent}% de desconto na mensalidade (de R$ ${client.monthlyFee.toFixed(2)} por R$ ${newFee.toFixed(2)})`;
    }
    if (vipBenefitType === 'discount_fixed') {
      const newFee = Math.max(0, client.monthlyFee - vipDiscountFixed);
      return `Desconto especial de R$ ${vipDiscountFixed.toFixed(2)} (mensalidade de R$ ${client.monthlyFee.toFixed(2)} por R$ ${newFee.toFixed(2)})`;
    }
    return vipServiceGiftName;
  };

  const executeVipBenefit = async () => {
    if (!selectedVipClient) return;

    setIsApplyingVipBenefit(true);
    try {
      const benefitText = getVipBenefitDescription(selectedVipClient);

      // Se for desconto e o usuário marcou para aplicar na mensalidade
      if ((vipBenefitType === 'discount_percent' || vipBenefitType === 'discount_fixed') && applyDiscountToClientFee) {
        let newMonthlyPrice = selectedVipClient.monthlyFee;
        if (vipBenefitType === 'discount_percent') {
          newMonthlyPrice = Math.round(selectedVipClient.monthlyFee * (1 - vipDiscountPercent / 100));
        } else {
          newMonthlyPrice = Math.max(0, Math.round(selectedVipClient.monthlyFee - vipDiscountFixed));
        }

        const { error: clientError } = await supabase
          .from('clients')
          .update({
            monthly_price: newMonthlyPrice,
            monthly_fee: newMonthlyPrice
          })
          .eq('id', selectedVipClient.id);

        if (clientError) throw clientError;
      }

      // Salva histórico do benefício na tabela dedicada public.client_vip_benefits (com fallback legado)
      try {
        const nowIso = new Date().toISOString();
        const currentAdminId = userProfile?.role === 'admin' ? userProfile.uid : (userProfile?.adminId || 'default');
        const benefitRecordId = `vip_${selectedVipClient.id}_${Date.now()}`;
        const record = {
          clientId: selectedVipClient.id,
          benefit: benefitText,
          tier: selectedVipClient.tier,
          date: nowIso
        };
        try {
          await supabase.from('client_vip_benefits').insert({
            id: benefitRecordId,
            admin_id: currentAdminId,
            client_id: selectedVipClient.id,
            tier: selectedVipClient.tier || null,
            benefit: benefitText,
            discount_applied: Boolean(
              (vipBenefitType === 'discount_percent' || vipBenefitType === 'discount_fixed') &&
                applyDiscountToClientFee
            ),
            granted_at: nowIso,
          });
        } catch {}
        localStorage.setItem(`vip_benefit_${selectedVipClient.id}`, JSON.stringify(record));
        await supabase.from('settings').upsert({
          id: `vip_benefit_${selectedVipClient.id}`,
          updated_at: nowIso
        });
      } catch (e) {}

      // Se solicitado, envia comunicado no WhatsApp
      if (sendVipWhatsapp && selectedVipClient.phone) {
        const currentAdminId = userProfile?.role === 'admin' ? userProfile.uid : userProfile?.adminId;
        const currentSettings = await resolveAdminWhatsAppSettings(currentAdminId, userProfile);
        const companyName = currentSettings?.companyName || userProfile?.whatsappSettings?.companyName || 'RS Piscinas';
        const cleanPhone = selectedVipClient.phone.replace(/\D/g, '');

        const durationStr = selectedVipClient.yearsActive > 0 
          ? `${selectedVipClient.yearsActive} ano${selectedVipClient.yearsActive > 1 ? 's' : ''}` 
          : `${selectedVipClient.monthsActive} meses`;

        const template = `Olá {nome}! Tudo bem? 🏊‍♂️✨

Temos a alegria de comunicar que você faz parte do seleto grupo de Clientes ${selectedVipClient.tierLabel} da {empresa}, com ${durationStr} de parceria e pontualidade exemplar! 💎

Como forma de reconhecimento e agradecimento pela sua fidelidade e confiança no nosso trabalho, concedemos a você o seguinte benefício especial:
🎁 Benefício: ${benefitText}

Agradecemos imensamente pela parceria e por nos permitir cuidar da sua piscina para mantê-la sempre cristalina e segura! 💦✨`;

        const message = formatClientMessageTemplate(template, {
          name: selectedVipClient.name,
          phone: selectedVipClient.phone,
          monthlyFee: selectedVipClient.monthlyFee,
          monthly_price: selectedVipClient.monthlyFee
        }, {
          companyName
        });

        const effectiveProvider = getEffectiveWhatsAppProvider(currentSettings);
        const msgId = `vip_${selectedVipClient.id}_${Date.now()}`;

        if (effectiveProvider === 'astracalls') {
          try {
            await sendAstraCallsMessage(selectedVipClient.phone, message, currentSettings, msgId);
          } catch {
            openWhatsApp(`55${cleanPhone}`, message);
          }
        } else if (effectiveProvider === 'meta') {
          try {
            await sendMetaMessage(selectedVipClient.phone, message, currentSettings, msgId);
          } catch {
            openWhatsApp(`55${cleanPhone}`, message);
          }
        } else if (effectiveProvider === 'evolution') {
          try {
            await sendEvolutionMessage(selectedVipClient.phone, message, currentSettings, msgId);
          } catch {
            openWhatsApp(`55${cleanPhone}`, message);
          }
        } else {
          openWhatsApp(`55${cleanPhone}`, message);
        }
      }

      setFeedbackMessage({ text: `Benefício VIP concedido com sucesso para ${selectedVipClient.name}!` });
      setVipModalOpen(false);
      setSelectedVipClient(null);
      await fetchStats(true);
    } catch (err: any) {
      console.error(err);
      alert('Erro ao conceder benefício VIP: ' + (err.message || ''));
    } finally {
      setIsApplyingVipBenefit(false);
      setTimeout(() => setFeedbackMessage(null), 5000);
    }
  };

  // Trial & Subscription checks
  const isTrial = userProfile?.role === 'admin' && userProfile?.subscriptionStatus === 'trial';
  const isExpiringSoon = () => {
    if (!userProfile?.subscriptionExpiresAt) return false;
    const expiresAt = new Date(userProfile.subscriptionExpiresAt);
    const now = new Date();
    const diffTime = expiresAt.getTime() - now.getTime();
    const diffDays = diffTime / (1000 * 3600 * 24);
    return diffDays <= 1;
  };

  const handlePay = async () => {
    try {
      let price = 99.90;
      try {
        const { data } = await supabase.from('settings').select('*').eq('id', 'platform').single();
        if (data && data.monthlyprice) {
          price = data.monthlyprice;
        }
      } catch (e) {
        console.error('Failed to get price', e);
      }
      const response = await fetch('/api/create-preference', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Assinatura Mensal - GestãoPro',
          price: price,
          quantity: 1,
          adminId: userProfile?.role === 'admin' ? userProfile?.uid : userProfile?.adminId,
          email: userProfile?.email || 'admin@gestaopro.com',
          origin: window.location.origin
        })
      });

      if (!response.ok) {
        let errMsg = 'Falha ao gerar link';
        try {
          const text = await response.text();
          try {
            const errData = JSON.parse(text);
            errMsg = errData.error || errData.message || errMsg;
          } catch(e) {
            errMsg = `Erro no servidor (${response.status}): ${text.substring(0, 50)}`;
          }
        } catch (e) {}
        throw new Error(errMsg);
      }
      const data = await response.json();
      if (data.init_point) window.location.href = data.init_point;
    } catch (err: any) {
      console.error(err);
      alert('Houve um problema ao processar o pagamento: ' + err.message + '. Verifique com o administrador.');
    }
  };

  // SVG circular gauge math
  const circleRadius = 40;
  const circleCircumference = 2 * Math.PI * circleRadius;
  const circleStrokeOffset = circleCircumference - (Math.min(100, Math.max(0, stats.taxaRecebimento)) / 100) * circleCircumference;

  // Active upcoming list based on tab
  const activeUpcomingList = upcomingTab === '3to5' ? upcomingClients3to5 : upcomingClientsNext7;

  // VIP Clients metrics & active filtered list
  const diamondVips = vipClients.filter(c => c.tier === 'diamond');
  const goldVips = vipClients.filter(c => c.tier === 'gold');
  const silverVips = vipClients.filter(c => c.tier === 'silver');

  const filteredVipClients = vipClients.filter(c => {
    if (vipTierFilter === 'all') return true;
    return c.tier === vipTierFilter;
  });

  const totalVipRevenue = vipClients.reduce((acc, c) => acc + c.monthlyFee, 0);
  const avgVipMonths = vipClients.length > 0 ? Math.round(vipClients.reduce((acc, c) => acc + c.monthsActive, 0) / vipClients.length) : 0;

  if (loading) {
    return <DashboardSkeleton />;
  }

  return (
    <div className="space-y-6 max-w-7xl mx-auto pb-12">

      {/* Feedback Toast */}
      <AnimatePresence>
        {feedbackMessage && (
          <motion.div
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className={`fixed top-4 right-4 z-50 p-4 rounded-xl shadow-2xl border flex items-center gap-3 max-w-md ${
              feedbackMessage.isError
                ? 'bg-red-950/95 border-red-500/50 text-red-200'
                : 'bg-emerald-950/95 border-emerald-500/50 text-emerald-200'
            }`}
          >
            {feedbackMessage.isError ? <AlertCircle size={20} className="shrink-0" /> : <CheckCircle size={20} className="shrink-0 text-emerald-400" />}
            <span className="text-sm font-medium">{feedbackMessage.text}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Subscription Active Banner */}
      {userProfile?.role === 'admin' && userProfile?.subscriptionExpiresAt && !isTrial && (
        <div className="bg-gradient-to-r from-[#2E0B5C] via-[#3B0F73] to-[#4C1D95] border border-[#7C3AED]/40 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row items-center justify-between shadow-md">
          <div className="flex items-center mb-4 sm:mb-0">
            <Clock className="text-[#C4B5FD] mr-3.5 hidden sm:block shrink-0" size={26} />
            <div>
              <h3 className="font-bold text-white text-base">Assinatura Ativa</h3>
              <p className="text-xs sm:text-sm text-[#E9D5FF] mt-0.5">
                Sua mensalidade vence em: <span className="font-bold text-white">{formatDateBR(userProfile.subscriptionExpiresAt.split('T')[0])}</span>
              </p>
            </div>
          </div>
          {isExpiringSoon() && (
            <div className="flex flex-col sm:flex-row gap-3 w-full sm:w-auto mt-4 sm:mt-0">
              <button
                onClick={handlePay}
                className="px-6 py-2.5 bg-white hover:bg-[#F5F0FF] text-[#2E0B5C] font-bold rounded-xl shadow-sm transition-all flex items-center justify-center whitespace-nowrap cursor-pointer text-sm"
              >
                <CreditCard size={18} className="mr-2 text-[#6B21A8]" />
                Renovar Assinatura
              </button>
            </div>
          )}
        </div>
      )}

      {/* Trial Banner */}
      {isTrial && (
        <div className="bg-gradient-to-r from-amber-950/80 via-slate-900 to-amber-950/80 border border-amber-500/40 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row items-center justify-between shadow-lg">
          <div className="flex items-center mb-4 sm:mb-0">
            <Clock className="text-amber-400 mr-3.5 hidden sm:block shrink-0" size={26} />
            <div>
              <h3 className="font-bold text-amber-200 text-base">Período de Teste (7 dias)</h3>
              <p className="text-xs sm:text-sm text-amber-300/80 mt-0.5">
                Evite a interrupção do serviço. Assine agora e garanta acesso contínuo às rotas e relatórios.
              </p>
            </div>
          </div>
          <div className="flex flex-col sm:flex-row gap-3 w-full sm:w-auto mt-4 sm:mt-0">
            <button
              onClick={() => window.open('https://wa.me/5567992499469', '_blank')}
              className="px-5 py-2.5 bg-slate-900 hover:bg-slate-800 text-amber-300 border border-amber-500/40 font-bold rounded-xl shadow-sm transition-all flex items-center justify-center whitespace-nowrap cursor-pointer text-sm"
            >
              <MessageCircle size={18} className="mr-2" />
              Contato
            </button>
            <button
              onClick={handlePay}
              className="px-6 py-2.5 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold rounded-xl shadow-md transition-all flex items-center justify-center whitespace-nowrap cursor-pointer text-sm"
            >
              <CreditCard size={18} className="mr-2" />
              Assinar Agora
            </button>
          </div>
        </div>
      )}

      {/* Top Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight flex items-center gap-2.5 flex-wrap">
            Bem-vindo à RS Piscinas
          </h1>
          <p className="text-xs sm:text-sm text-[#6B6782] dark:text-[#A89EC0] mt-1">
            Painel Administrativo · Inteligência financeira e controle de piscinas
            <span className="hidden md:inline text-[#948FA8] dark:text-[#83779E]"> · Atualizado às {lastUpdated.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</span>
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto flex-wrap">
          {/* Privacy Eye Toggle */}
          <button 
            onClick={toggleShowValues}
            className="flex items-center gap-2 px-3.5 py-2.5 bg-white dark:bg-[#171126] hover:bg-[#F5F0FF] dark:hover:bg-[#221938] text-[#1E1B2E] dark:text-[#F4F1FA] hover:text-[#5B21B6] dark:hover:text-[#D8B4FE] rounded-xl shadow-xs border border-[#E6E2F0] dark:border-[#2E2348] transition-all text-xs font-semibold cursor-pointer"
            title={showValues ? "Ocultar valores financeiros (Modo Privacidade)" : "Mostrar valores financeiros"}
          >
            {showValues ? (
              <>
                <EyeOff size={16} className="text-[#6B6782] dark:text-[#A89EC0]" />
                <span className="hidden sm:inline">Ocultar Cifras</span>
              </>
            ) : (
              <>
                <Eye size={16} className="text-[#6B21A8] dark:text-[#C084FC]" />
                <span className="hidden sm:inline">Exibir Cifras</span>
              </>
            )}
          </button>

          {/* Quick Refresh */}
          <button
            onClick={() => fetchStats(true)}
            disabled={isRefreshing}
            className="flex items-center gap-2 px-3.5 py-2.5 bg-white dark:bg-[#171126] hover:bg-[#F5F0FF] dark:hover:bg-[#221938] text-[#5B21B6] dark:text-[#D8B4FE] rounded-xl shadow-xs border border-[#D8D0E8] dark:border-[#342754] transition-all text-xs font-semibold disabled:opacity-60 cursor-pointer"
            title="Atualizar dados agora"
          >
            <RefreshCw size={16} className={`text-[#6B21A8] dark:text-[#C084FC] ${isRefreshing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">{isRefreshing ? 'Atualizando...' : 'Atualizar'}</span>
          </button>

          {/* Direct Billing Link */}
          <button
            onClick={() => navigate('/billing')}
            className="flex items-center gap-1.5 px-4 py-2.5 bg-[#6B21A8] hover:bg-[#581C87] text-white rounded-xl shadow-xs transition-all text-xs font-semibold cursor-pointer"
          >
            <DollarSign size={16} className="text-white" />
            <span>Financeiro</span>
          </button>
        </div>
      </div>

      {/* Top 4 KPI Summary Strip (matching reference Dashboard layout) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div
          onClick={() => navigate('/clients')}
          className="rs-card rs-card-interactive p-4 sm:p-5 flex items-center gap-4 cursor-pointer"
        >
          <div className="w-12 h-12 rounded-full bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#6B21A8] dark:text-[#D8B4FE] flex items-center justify-center shrink-0">
            <Users size={22} />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-medium text-[#6B6782] dark:text-[#A89EC0]">Clientes Ativos</p>
            <p className="text-2xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight tabular-nums mt-0.5">{stats.totalClients}</p>
            <p className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 mt-0.5 truncate">
              {stats.inactiveClients} pausados / inativos
            </p>
          </div>
        </div>

        <div
          onClick={() => navigate('/billing')}
          className="rs-card rs-card-interactive p-4 sm:p-5 flex items-center gap-4 cursor-pointer"
        >
          <div className="w-12 h-12 rounded-full bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#6B21A8] dark:text-[#D8B4FE] flex items-center justify-center shrink-0">
            <DollarSign size={22} />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-medium text-[#6B6782] dark:text-[#A89EC0]">Receita Recebida</p>
            <p className="text-xl sm:text-2xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight tabular-nums mt-0.5 truncate" title={formatCurrency(stats.receivedThisMonth)}>
              {formatCurrency(stats.receivedThisMonth)}
            </p>
            <p className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 mt-0.5 truncate tabular-nums">
              ↑ {stats.taxaRecebimento}% da meta ({stats.paidClientsThisMonth}/{stats.totalClientsMetaMonth} clientes)
            </p>
          </div>
        </div>

        <div
          onClick={() => navigate('/billing')}
          className="rs-card rs-card-interactive p-4 sm:p-5 flex items-center gap-4 cursor-pointer"
        >
          <div className="w-12 h-12 rounded-full bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#6B21A8] dark:text-[#D8B4FE] flex items-center justify-center shrink-0">
            <Calendar size={22} />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-medium text-[#6B6782] dark:text-[#A89EC0]">A Receber no Mês</p>
            <p className="text-xl sm:text-2xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight tabular-nums mt-0.5 truncate" title={formatCurrency(stats.pendingThisMonth)}>
              {formatCurrency(stats.pendingThisMonth)}
            </p>
            <p className="text-[11px] font-semibold text-[#6B21A8] dark:text-[#C084FC] mt-0.5 truncate">
              Hoje: {formatCurrency(stats.receivedToday)}
            </p>
          </div>
        </div>

        <div
          onClick={() => navigate('/billing')}
          className="rs-card rs-card-interactive p-4 sm:p-5 flex items-center gap-4 cursor-pointer"
        >
          <div className={`w-12 h-12 rounded-full flex items-center justify-center shrink-0 ${stats.delayedClients > 0 ? 'bg-red-50 dark:bg-red-950/50 text-red-600 dark:text-red-400' : 'bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#6B21A8] dark:text-[#D8B4FE]'}`}>
            <AlertTriangle size={22} />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-medium text-[#6B6782] dark:text-[#A89EC0]">Cobranças em Atraso</p>
            <p className={`text-xl sm:text-2xl font-extrabold tracking-tight tabular-nums mt-0.5 truncate ${stats.delayedClients > 0 ? 'text-red-600 dark:text-red-400' : 'text-[#1E1B2E] dark:text-[#F4F1FA]'}`} title={formatCurrency(stats.delayedTotalAmount)}>
              {formatCurrency(stats.delayedTotalAmount)}
            </p>
            <p className={`text-[11px] font-semibold mt-0.5 truncate ${stats.delayedClients > 0 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
              {stats.delayedClients > 0 ? `${stats.delayedClients} ${stats.delayedClients === 1 ? 'cliente em aberto' : 'clientes em aberto'}` : 'Zero inadimplência'}
            </p>
          </div>
        </div>
      </div>

      {/* Operação ao Vivo — Atalho rápido do andamento de rotas e alertas automáticos de hoje */}
      {(userProfile?.role === 'admin' || userProfile?.role === 'manager') && (
        <div
          onClick={() => navigate('/operacao-ao-vivo')}
          className="rs-card rs-card-interactive p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 cursor-pointer"
        >
          <div className="flex items-start sm:items-center gap-3.5 min-w-0">
            <div
              className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${
                liveOpsSnapshot && liveOpsSnapshot.criticalAlerts > 0
                  ? 'bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400'
                  : 'bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#6B21A8] dark:text-[#D8B4FE]'
              }`}
            >
              <Activity size={20} />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <h2 className="text-sm sm:text-base font-bold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight">
                  Operação ao Vivo de Hoje
                </h2>
                {liveOpsSnapshot && liveOpsSnapshot.totalAlerts > 0 && (
                  <span
                    className={`inline-flex items-center gap-1 text-xs font-semibold tabular-nums ${
                      liveOpsSnapshot.criticalAlerts > 0
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    <AlertTriangle size={13} />
                    {liveOpsSnapshot.totalAlerts}{' '}
                    {liveOpsSnapshot.totalAlerts === 1 ? 'alerta ativo' : 'alertas ativos'}
                    {liveOpsSnapshot.criticalAlerts > 0 ? ` (${liveOpsSnapshot.criticalAlerts} crítico${liveOpsSnapshot.criticalAlerts > 1 ? 's' : ''})` : ''}
                  </span>
                )}
              </div>
              {liveOpsLoading && !liveOpsSnapshot ? (
                <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-0.5">
                  Sincronizando andamento das rotas e telemetria da equipe...
                </p>
              ) : liveOpsSnapshot ? (
                <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-0.5 tabular-nums">
                  <strong className="font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                    {liveOpsSnapshot.totalCompleted}/{liveOpsSnapshot.totalScheduled}
                  </strong>{' '}
                  atendimentos concluídos ({liveOpsSnapshot.completionPct}%) ·{' '}
                  <strong className="font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                    {liveOpsSnapshot.activeOnSiteCount}
                  </strong>{' '}
                  em cliente ·{' '}
                  <strong className="font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                    {liveOpsSnapshot.activeMovingCount}
                  </strong>{' '}
                  em deslocamento
                  {liveOpsSnapshot.totalAlerts === 0 ? ' · Operação dentro do padrão' : ''}
                </p>
              ) : (
                <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-0.5">
                  Acompanhe rotas em tempo real, tempos de limpeza e alertas automáticos da equipe.
                </p>
              )}
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center gap-3 shrink-0">
            {liveOpsSnapshot && liveOpsSnapshot.totalScheduled > 0 && (
              <div className="w-full sm:w-40">
                <div className="flex items-center justify-between text-[11px] font-semibold text-[#6B6782] dark:text-[#A89EC0] mb-1 tabular-nums">
                  <span>Progresso do dia</span>
                  <span className="text-[#1E1B2E] dark:text-[#F4F1FA]">{liveOpsSnapshot.completionPct}%</span>
                </div>
                <div className="h-2 w-full rounded-full bg-[#EFEBF7] dark:bg-[#2A1D47] overflow-hidden">
                  <div
                    className="h-full rounded-full bg-[#6B21A8] dark:bg-[#A855F7] transition-all duration-500"
                    style={{ width: `${Math.min(100, Math.max(0, liveOpsSnapshot.completionPct))}%` }}
                  />
                </div>
              </div>
            )}

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                navigate('/operacao-ao-vivo');
              }}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-[#6B21A8] hover:bg-[#581C87] text-white rounded-xl text-xs font-semibold transition-colors cursor-pointer shrink-0"
            >
              <span>Abrir Operação ao Vivo</span>
              <ArrowRight size={15} />
            </button>
          </div>
        </div>
      )}

      {/* =========================================================================
          HERO ROW: TERMÔMETRO FINANCEIRO & TICKET MÉDIO POR PISCINA
          ========================================================================= */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        
        {/* 1. HERO CARD: Termômetro Financeiro e Taxa de Adimplência (8 cols on desktop) */}
        <div className="lg:col-span-8 rs-card p-5 sm:p-6 text-[#1E1B2E] dark:text-[#F4F1FA] relative overflow-hidden">
          <div className="absolute top-0 inset-x-0 h-1 bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />

          {/* Header of Termômetro */}
          <div className="flex items-start justify-between mb-6 relative z-10">
            <div>
              <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-[#6B21A8] mb-1">
                <Sparkles size={14} />
                Termômetro Financeiro do Mês
              </div>
              <h2 className="text-xl sm:text-2xl font-extrabold tracking-tight text-[#1E1B2E]">
                Taxa de Recebimento & Eficiência
              </h2>
            </div>

            <div className="text-right">
              <span className={`inline-flex items-center px-3 py-1 rounded-full text-xs font-bold ${
                stats.taxaRecebimento >= 80 
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  : stats.taxaRecebimento >= 50
                  ? 'bg-[#F3E8FF] text-[#6B21A8] border border-[#E9D5FF]'
                  : 'bg-amber-50 text-amber-700 border border-amber-200'
              }`}>
                {stats.taxaRecebimento >= 80 ? 'Ritmo Excelente' : stats.taxaRecebimento >= 50 ? 'Meta em Andamento' : 'Acompanhamento'}
              </span>
            </div>
          </div>

          {/* Main Visual Display: Circular Gauge + Metrics Breakdown */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-6 items-center relative z-10">
            
            {/* Circular Gauge Meter (md: 4 cols) */}
            <div className="md:col-span-4 flex flex-col items-center justify-center p-4 bg-[#FAF9FC] rounded-2xl border border-[#EFEBF7]">
              <div className="relative w-32 h-32 flex items-center justify-center">
                <svg className="w-32 h-32 transform -rotate-90" viewBox="0 0 100 100">
                  {/* Background Track */}
                  <circle
                    cx="50"
                    cy="50"
                    r={circleRadius}
                    className="text-[#E9E2F5]"
                    strokeWidth="9"
                    stroke="currentColor"
                    fill="transparent"
                  />
                  {/* Foreground Animated Value */}
                  <circle
                    cx="50"
                    cy="50"
                    r={circleRadius}
                    strokeWidth="9"
                    strokeDasharray={circleCircumference}
                    strokeDashoffset={circleStrokeOffset}
                    strokeLinecap="round"
                    stroke="url(#dashboardProgressGradient)"
                    fill="transparent"
                    className="transition-all duration-1000 ease-out"
                  />
                  <defs>
                    <linearGradient id="dashboardProgressGradient" x1="0%" y1="0%" x2="100%" y2="100%">
                      <stop offset="0%" stopColor="#581C87" />
                      <stop offset="100%" stopColor="#8B5CF6" />
                    </linearGradient>
                  </defs>
                </svg>

                {/* Inner Gauge Text */}
                <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                  <span className="text-3xl font-extrabold text-[#1E1B2E] tracking-tight tabular-nums">
                    {stats.taxaRecebimento}%
                  </span>
                  <span className="text-[10px] font-bold uppercase tracking-wider text-[#6B6782] -mt-0.5">
                    Pagos
                  </span>
                </div>
              </div>

              <p className="text-xs text-center text-[#1E1B2E] mt-2 font-bold tabular-nums">
                {stats.paidClientsThisMonth} de {stats.totalClientsMetaMonth} clientes pagos
              </p>
              <p className="text-[11px] text-center text-[#6B6782] font-medium">
                {stats.taxaRecebimento}% da meta arrecadada
              </p>
            </div>

            {/* Metrics Breakdown (md: 8 cols) */}
            <div className="md:col-span-8 space-y-4">
              
              {/* Top Banner Numbers */}
              <div className="bg-[#FAF9FC] rounded-xl p-4 border border-[#EFEBF7]">
                <div className="flex items-baseline justify-between gap-2 mb-2">
                  <span className="text-xs font-semibold text-[#6B6782] truncate">Progresso da Meta Mensal</span>
                  <span className="text-xs font-bold text-[#6B21A8] shrink-0 text-right tabular-nums">
                    {stats.paidClientsThisMonth} de {stats.totalClientsMetaMonth} clientes pagos
                  </span>
                </div>

                {/* Visual Multi-Segment Progress Bar (proporcional à quantidade de clientes do mês de referência) */}
                <div className="w-full bg-[#EFEBF7] h-3 rounded-full overflow-hidden flex">
                  {/* Paid Clients Segment */}
                  <div 
                    style={{ width: `${stats.totalClientsMetaMonth > 0 ? (stats.paidClientsThisMonth / stats.totalClientsMetaMonth) * 100 : 0}%` }}
                    className="bg-gradient-to-r from-[#581C87] to-[#8B5CF6] h-full transition-all duration-1000 ease-out"
                    title={`Pagos no mês: ${stats.paidClientsThisMonth} ${stats.paidClientsThisMonth === 1 ? 'cliente' : 'clientes'}`}
                  />
                  {/* Pending Clients Segment (a vencer no mês de referência) */}
                  <div 
                    style={{ width: `${stats.totalClientsMetaMonth > 0 ? (stats.pendingClientsThisMonth / stats.totalClientsMetaMonth) * 100 : 0}%` }}
                    className="bg-[#C4B5FD] h-full transition-all duration-1000 ease-out"
                    title={`A vencer no mês: ${stats.pendingClientsThisMonth} ${stats.pendingClientsThisMonth === 1 ? 'cliente' : 'clientes'}`}
                  />
                  {/* Delayed Clients Segment (atrasados dentro do mês de referência) */}
                  <div 
                    style={{ width: `${stats.totalClientsMetaMonth > 0 ? (stats.delayedClientsThisMonth / stats.totalClientsMetaMonth) * 100 : 0}%` }}
                    className="bg-red-400 h-full transition-all duration-1000 ease-out"
                    title={`Atrasados no mês: ${stats.delayedClientsThisMonth} ${stats.delayedClientsThisMonth === 1 ? 'cliente' : 'clientes'}`}
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#6B6782] mt-2 font-medium tabular-nums">
                  <span className="flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-[#6B21A8]" />
                    Pagos ({stats.paidClientsThisMonth} • {stats.taxaRecebimento}%)
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-[#C4B5FD]" />
                    A vencer ({stats.pendingClientsThisMonth})
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-red-400" />
                    Atrasados no mês ({stats.delayedClientsThisMonth})
                  </span>
                </div>
              </div>

              {/* Sub-Cards: Organização Espaçosa em 2 Linhas para Evitar Sobreposição */}
              <div className="space-y-2.5">
                {/* Linha 1: Entradas e Previsões (3 Colunas) */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {/* Recebidos Hoje */}
                  <div className="p-3 bg-[#F5F0FF] rounded-xl border border-[#E9D5FF] flex flex-col justify-between overflow-hidden">
                    <div className="flex items-center justify-between gap-1 mb-1">
                      <span className="text-xs text-[#6B21A8] font-bold">Recebidos Hoje</span>
                      <span className="w-2 h-2 rounded-full bg-[#7C3AED] shrink-0" />
                    </div>
                    <span 
                      className="text-sm sm:text-base font-extrabold text-[#2E0B5C] tracking-tight block truncate tabular-nums"
                      title={formatCurrency(stats.receivedToday)}
                    >
                      {formatCurrency(stats.receivedToday)}
                    </span>
                  </div>

                  {/* Já Recebido no Mês */}
                  <div className="p-3 bg-emerald-50/70 rounded-xl border border-emerald-200/80 flex flex-col justify-between overflow-hidden">
                    <div className="flex items-center justify-between gap-1 mb-1">
                      <span className="text-xs text-emerald-800 font-bold">Já Recebido</span>
                      <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
                    </div>
                    <span 
                      className="text-sm sm:text-base font-extrabold text-emerald-700 tracking-tight block truncate tabular-nums"
                      title={formatCurrency(stats.receivedThisMonth)}
                    >
                      {formatCurrency(stats.receivedThisMonth)}
                    </span>
                  </div>

                  {/* A Receber no Mês */}
                  <div className="p-3 bg-amber-50/70 rounded-xl border border-amber-200/80 flex flex-col justify-between overflow-hidden">
                    <div className="flex items-center justify-between gap-1 mb-1">
                      <span className="text-xs text-amber-800 font-bold">A Receber no Mês</span>
                      <span className="w-2 h-2 rounded-full bg-amber-500 shrink-0" />
                    </div>
                    <span 
                      className="text-sm sm:text-base font-extrabold text-amber-700 tracking-tight block truncate tabular-nums"
                      title={formatCurrency(stats.pendingThisMonth)}
                    >
                      {formatCurrency(stats.pendingThisMonth)}
                    </span>
                  </div>
                </div>

                {/* Linha 2: Inadimplência e Despesas (2 Colunas Amplas) */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {/* Em Atraso */}
                  <div className={`p-3 rounded-xl border flex flex-col justify-between overflow-hidden ${
                    stats.delayedClients > 0
                      ? 'bg-red-50/80 border-red-200'
                      : 'bg-[#FAF9FC] border-[#EFEBF7]'
                  }`}>
                    <div className="flex items-center justify-between gap-1 mb-1">
                      <span className={`text-xs font-bold ${
                        stats.delayedClients > 0 ? 'text-red-700' : 'text-[#6B6782]'
                      }`}>
                        Em Atraso ({stats.delayedClients} {stats.delayedClients === 1 ? 'cliente' : 'clientes'})
                      </span>
                      <span className={`w-2 h-2 rounded-full shrink-0 ${
                        stats.delayedClients > 0 ? 'bg-red-500 animate-pulse' : 'bg-[#D8D0E8]'
                      }`} />
                    </div>
                    <span 
                      className={`text-sm sm:text-base font-extrabold tracking-tight block truncate tabular-nums ${
                        stats.delayedClients > 0 ? 'text-red-700' : 'text-[#1E1B2E]'
                      }`}
                      title={formatCurrency(stats.delayedTotalAmount)}
                    >
                      {formatCurrency(stats.delayedTotalAmount)}
                    </span>
                  </div>

                  {/* Despesas do Mês */}
                  <div 
                    onClick={() => navigate('/expenses')}
                    className="p-3 bg-rose-50/70 hover:bg-rose-50 rounded-xl border border-rose-200 flex flex-col justify-between cursor-pointer transition-colors group overflow-hidden"
                    title="Clique para visualizar e gerenciar as despesas da empresa"
                  >
                    <div className="flex items-center justify-between gap-1 mb-1">
                      <span className="text-xs text-rose-700 font-bold flex items-center gap-1.5">
                        <Receipt size={14} />
                        Despesas do Mês
                      </span>
                      <span className="text-[11px] text-rose-600 group-hover:text-rose-900 underline font-semibold">
                        Gerenciar &gt;
                      </span>
                    </div>
                    <span 
                      className="text-sm sm:text-base font-extrabold text-rose-700 tracking-tight block truncate tabular-nums"
                      title={formatCurrency(stats.expensesThisMonth)}
                    >
                      - {formatCurrency(stats.expensesThisMonth)}
                    </span>
                  </div>
                </div>
              </div>

            </div>
          </div>
        </div>

        {/* 2. CARD: Ticket Médio por Piscina (4 cols on desktop) */}
        <div className="lg:col-span-4 bg-white border border-[#E6E2F0] rounded-2xl shadow-[0_1px_3px_rgba(46,11,92,0.05)] p-5 sm:p-6 text-[#1E1B2E] flex flex-col justify-between relative overflow-hidden">
          <div className="absolute top-0 inset-x-0 h-1 bg-gradient-to-r from-[#6B21A8] to-[#8B5CF6]" />

          <div>
            <div className="flex items-center justify-between mb-4">
              <span className="text-xs font-bold uppercase tracking-wider text-[#6B21A8] flex items-center gap-1.5">
                <TrendingUp size={15} />
                Inteligência de Tabela
              </span>
              <span className="p-2.5 bg-[#F3E8FF] text-[#6B21A8] rounded-xl">
                <DollarSign size={18} />
              </span>
            </div>

            <p className="text-xs text-[#6B6782] font-medium">Ticket Médio por Piscina</p>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-3xl sm:text-4xl font-extrabold text-[#1E1B2E] tracking-tight tabular-nums">
                {formatCurrency(stats.ticketMedio)}
              </span>
              <span className="text-xs font-semibold text-[#6B6782]">/ mês</span>
            </div>

            <div className="mt-5 space-y-2.5 pt-4 border-t border-[#EFEBF7] text-xs">
              <div className="flex items-center justify-between">
                <span className="text-[#6B6782]">Piscinas / Clientes Ativos</span>
                <span className="font-bold text-[#1E1B2E] tabular-nums">{stats.totalClients} piscinas</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[#6B6782]">Contratos Ativos Recorrentes</span>
                <span className="font-bold text-[#6B21A8] tabular-nums">{formatCurrency(stats.totalActiveContracts)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[#6B6782]">Clientes Pausados / Inativos</span>
                <span className="font-semibold text-[#6B6782] tabular-nums">{stats.inactiveClients} clientes</span>
              </div>
            </div>
          </div>

          <div className="mt-5 pt-4 border-t border-[#EFEBF7] bg-[#FAF9FC] -mx-5 sm:-mx-6 -mb-5 sm:-mb-6 p-4 rounded-b-2xl">
            <p className="text-[11px] leading-relaxed text-[#6B6782]">
              <span className="font-semibold text-[#2E0B5C]">💡 Parâmetro de Reajuste:</span> Média calculada sobre as mensalidades ativas. Excelente termômetro para recalibrar novas propostas e aplicar reposição de custos químicos.
            </p>
          </div>
        </div>

      </div>

      {/* =========================================================================
          SECTION: PRÓXIMOS VENCIMENTOS DA SEMANA (3 A 5 DIAS)
          ========================================================================= */}
      <div className="bg-white border border-[#E6E2F0] rounded-2xl shadow-[0_1px_3px_rgba(46,11,92,0.05)] p-5 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-lg sm:text-xl font-extrabold text-[#1E1B2E] tracking-tight flex items-center gap-2">
                <Calendar className="text-[#6B21A8]" size={20} />
                Próximos Vencimentos da Semana
              </h2>
              <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-[#F3E8FF] text-[#6B21A8]">
                {activeUpcomingList.length} clientes
              </span>
            </div>
            <p className="text-xs text-[#6B6782] mt-1">
              Envie lembretes preventivos antes do vencimento para garantir alta taxa de recebimento
            </p>
          </div>

          {/* Tab selector for window filter & Lateral scroll navigation */}
          <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
            <div className="flex items-center gap-1 p-1 bg-[#F5F4F9] rounded-xl border border-[#E6E2F0]">
              <button
                onClick={() => setUpcomingTab('3to5')}
                className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-all cursor-pointer ${
                  upcomingTab === '3to5'
                    ? 'bg-[#6B21A8] text-white shadow-xs'
                    : 'text-[#6B6782] hover:text-[#1E1B2E]'
                }`}
              >
                Janela 3 a 5 dias ({upcomingClients3to5.length})
              </button>
              <button
                onClick={() => setUpcomingTab('7days')}
                className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-all cursor-pointer ${
                  upcomingTab === '7days'
                    ? 'bg-[#6B21A8] text-white shadow-xs'
                    : 'text-[#6B6782] hover:text-[#1E1B2E]'
                }`}
              >
                Próximos 7 dias ({upcomingClientsNext7.length})
              </button>
            </div>

            {/* Lateral scroll arrows */}
            {activeUpcomingList.length > 0 && (
              <div className="flex items-center gap-1 bg-[#F5F4F9] p-1 rounded-xl border border-[#E6E2F0]">
                <button
                  type="button"
                  onClick={() => scrollContainer(upcomingScrollRef, 'left')}
                  className="p-1.5 rounded-lg bg-white hover:bg-[#F3E8FF] text-[#5B21B6] shadow-xs cursor-pointer transition-colors"
                  title="Rolar para esquerda"
                  aria-label="Rolar para esquerda"
                >
                  <ChevronLeft size={16} />
                </button>
                <button
                  type="button"
                  onClick={() => scrollContainer(upcomingScrollRef, 'right')}
                  className="p-1.5 rounded-lg bg-white hover:bg-[#F3E8FF] text-[#5B21B6] shadow-xs cursor-pointer transition-colors"
                  title="Rolar para direita"
                  aria-label="Rolar para direita"
                >
                  <ChevronRight size={16} />
                </button>
              </div>
            )}
          </div>
        </div>

        {/* List of Upcoming Clients with Horizontal Lateral Scrolling */}
        {activeUpcomingList.length === 0 ? (
          <div className="py-10 text-center bg-[#FAF9FC] rounded-xl border border-dashed border-[#D8D0E8]">
            <ShieldCheck size={36} className="text-emerald-500 mx-auto mb-2 opacity-80" />
            <p className="text-sm font-bold text-[#1E1B2E]">Nenhum vencimento pendente na janela selecionada</p>
            <p className="text-xs text-[#6B6782] mt-1 max-w-md mx-auto">
              Todos os clientes deste período já quitaram suas mensalidades ou os vencimentos estão fora do intervalo de 3 a 5 dias.
            </p>
            <button
              onClick={() => navigate('/billing')}
              className="mt-3.5 inline-flex items-center gap-1.5 text-xs font-bold text-[#6B21A8] hover:text-[#581C87] cursor-pointer"
            >
              Ver todas as cobranças no Financeiro <ArrowRight size={14} />
            </button>
          </div>
        ) : (
          <div 
            ref={upcomingScrollRef}
            className="flex gap-3.5 overflow-x-auto scroll-smooth pb-3 pt-1 no-scrollbar snap-x snap-mandatory"
          >
            {activeUpcomingList.map((client) => {
              const isSentToday = sentReminders[client.id] === new Date().toLocaleDateString('pt-BR');
              const isSending = sendingReminderId === client.id;
              const totalDue = client.monthlyPrice + (client.extraAmount || 0);

              return (
                <div 
                  key={client.id}
                  className="w-[300px] sm:w-[320px] md:w-[340px] shrink-0 snap-start p-4 rounded-xl border border-[#E6E2F0] hover:border-[#C4B5FD] bg-[#FAF9FC] hover:bg-white transition-all shadow-xs flex flex-col justify-between"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h4 className="font-bold text-[#1E1B2E] text-sm truncate" title={client.name}>
                          {client.name}
                        </h4>
                        <p className="text-xs text-[#6B6782] mt-0.5">
                          {client.phone ? client.phone.replace(/(\d{2})(\d{2})(\d{5})(\d{4})/, '+$1 ($2) $3-$4') : 'Sem telefone'}
                        </p>
                      </div>

                      {/* Due Countdown Badge */}
                      <span className={`text-[11px] font-bold px-2 py-0.5 rounded-md shrink-0 ${
                        client.diffDays === 0
                          ? 'bg-red-100 text-red-800 border border-red-200'
                          : client.diffDays === 1
                          ? 'bg-amber-100 text-amber-800 border border-amber-200'
                          : client.diffDays <= 3
                          ? 'bg-amber-50 text-amber-900 border border-amber-200'
                          : 'bg-[#F3E8FF] text-[#6B21A8] border border-[#E9D5FF]'
                      }`}>
                        {client.diffDays === 0 ? 'Vence Hoje' : client.diffDays === 1 ? 'Vence Amanhã' : `Em ${client.diffDays} dias`}
                      </span>
                    </div>

                    {/* Due Date & Amount */}
                    <div className="mt-3 flex items-baseline justify-between pt-2.5 border-t border-[#EFEBF7] text-xs">
                      <span className="text-[#6B6782]">
                        Vencimento: <strong className="text-[#1E1B2E]">{formatDateBR(client.dueDate)}</strong>
                      </span>
                      <span className="font-extrabold text-[#1E1B2E] text-sm tabular-nums">
                        {formatCurrency(totalDue)}
                      </span>
                    </div>

                    {client.extraAmount && client.extraAmount > 0 && (
                      <p className="text-[11px] text-amber-700 mt-1 italic">
                        + R$ {client.extraAmount.toFixed(2).replace('.', ',')} ({client.extraReason || 'Serviço extra'})
                      </p>
                    )}
                  </div>

                  {/* Action Buttons: Enviar Lembrete Preventivo + Dar Baixa */}
                  <div className="mt-3.5 pt-2.5 border-t border-[#EFEBF7] flex items-center justify-between gap-2">
                    <button
                      onClick={() => handleSendPreventiveReminder(client)}
                      disabled={isSending || settlingClientId === client.id}
                      className={`flex-1 py-2 px-3 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                        isSentToday
                          ? 'bg-emerald-100 text-emerald-800 hover:bg-emerald-200'
                          : 'bg-[#6B21A8] hover:bg-[#581C87] text-white shadow-xs'
                      }`}
                      title={isSentToday ? "Lembrete já disparado hoje. Clique para reenviar se desejar." : "Enviar lembrete amigável antes do vencimento"}
                    >
                      {isSending ? (
                        <>
                          <RefreshCw size={13} className="animate-spin" />
                          <span>Enviando...</span>
                        </>
                      ) : isSentToday ? (
                        <>
                          <Check size={14} className="text-emerald-700" />
                          <span>Enviado</span>
                        </>
                      ) : (
                        <>
                          <Send size={13} />
                          <span>Lembrete</span>
                        </>
                      )}
                    </button>

                    <button
                      onClick={() => handleQuickSettlePayment(client)}
                      disabled={settlingClientId === client.id}
                      className="py-2 px-3 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                      title="Dar baixa no pagamento e gerar NFS-e"
                    >
                      {settlingClientId === client.id ? (
                        <RefreshCw size={13} className="animate-spin" />
                      ) : (
                        <DollarSign size={13} />
                      )}
                      <span>Dar Baixa</span>
                    </button>

                    <button
                      onClick={() => navigate('/billing')}
                      className="p-2 text-[#6B6782] hover:text-[#6B21A8] hover:bg-[#F3E8FF] rounded-lg transition-colors cursor-pointer"
                      title="Ver histórico no financeiro"
                    >
                      <ArrowRight size={15} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Footer CTA */}
        <div className="mt-4 pt-3 border-t border-[#EFEBF7] flex items-center justify-between text-xs text-[#6B6782]">
          <span>O lembrete preventivo utiliza o modelo configurado em Configurações de WhatsApp.</span>
          <button
            onClick={() => navigate('/billing')}
            className="font-bold text-[#6B21A8] hover:text-[#581C87] hover:underline flex items-center gap-1 cursor-pointer"
          >
            Abrir Painel Financeiro Completo <ArrowRight size={13} />
          </button>
        </div>
      </div>

      {/* =========================================================================
          OPERATIONAL ALERT: CLIENTES SEM VISITA HÁ MAIS DE 7 DIAS
          ========================================================================= */}
      {clientsWithoutVisits.length > 0 && (
        <div className="bg-red-50 border border-red-200 p-5 sm:p-6 rounded-2xl shadow-xs">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
            <div className="flex items-center">
              <div className="p-2 bg-red-100 text-red-600 rounded-xl mr-3 shrink-0">
                <AlertCircle size={22} />
              </div>
              <div>
                <h2 className="text-lg font-bold text-red-950 flex items-center gap-2">
                  Alerta Operacional: {clientsWithoutVisits.length} piscinas sem visita nos últimos 7 dias
                </h2>
                <p className="text-xs text-red-700 mt-0.5">
                  Piscinas ativas que demandam atenção na rota para manutenção de parâmetros químicos e filtragem
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 self-start sm:self-auto">
              <button
                onClick={() => navigate('/routes')}
                className="px-4 py-2 bg-red-600 hover:bg-red-500 text-white font-bold rounded-xl text-xs transition-all flex items-center justify-center gap-1.5 shadow-xs cursor-pointer"
              >
                Ver Rotas de Hoje <ArrowRight size={14} />
              </button>

              {/* Lateral scroll arrows */}
              {clientsWithoutVisits.length > 0 && (
                <div className="flex items-center gap-1 bg-red-100/80 p-1 rounded-xl border border-red-200">
                  <button
                    type="button"
                    onClick={() => scrollContainer(unvisitedScrollRef, 'left')}
                    className="p-1.5 rounded-lg bg-white hover:bg-red-50 text-red-800 shadow-xs cursor-pointer transition-colors"
                    title="Rolar piscinas para esquerda"
                    aria-label="Rolar para esquerda"
                  >
                    <ChevronLeft size={16} />
                  </button>
                  <button
                    type="button"
                    onClick={() => scrollContainer(unvisitedScrollRef, 'right')}
                    className="p-1.5 rounded-lg bg-white hover:bg-red-50 text-red-800 shadow-xs cursor-pointer transition-colors"
                    title="Rolar piscinas para direita"
                    aria-label="Rolar para direita"
                  >
                    <ChevronRight size={16} />
                  </button>
                </div>
              )}
            </div>
          </div>

          <div 
            ref={unvisitedScrollRef}
            className="flex gap-3 overflow-x-auto scroll-smooth pb-2 pt-1 no-scrollbar snap-x snap-mandatory"
          >
            {clientsWithoutVisits.map(client => (
              <div 
                key={client.id} 
                onClick={() => navigate('/routes')}
                className="w-[260px] sm:w-[280px] shrink-0 snap-start bg-white border border-red-200/80 p-3.5 rounded-xl shadow-xs flex flex-col justify-center hover:border-red-400 transition-colors cursor-pointer group"
              >
                <span className="font-bold text-slate-900 text-sm truncate group-hover:text-red-700 transition-colors" title={client.name}>
                  {client.name}
                </span>
                <span className="text-xs text-slate-500 mt-1 flex items-center gap-1">
                  <Clock size={12} className="text-slate-400 shrink-0" />
                  <span className="truncate">
                    {client.lastVisitDate 
                      ? `Última visita: ${new Date(client.lastVisitDate).toLocaleDateString('pt-BR')}` 
                      : 'Nenhuma visita recente'}
                  </span>
                </span>
              </div>
            ))}
          </div>

          <div className="mt-2.5 pt-2 border-t border-red-200/50 flex items-center justify-between text-xs text-red-800 font-medium">
            <span>Deslize lateralmente para visualizar todas as {clientsWithoutVisits.length} piscinas pendentes de atendimento</span>
            <span className="font-bold text-red-900">Total: {clientsWithoutVisits.length}</span>
          </div>
        </div>
      )}

      {/* =========================================================================
          INTEGRAÇÃO COM PREVISÃO DO TEMPO & ALERTA DE TEMPESTADES PARA PISCINAS
          ========================================================================= */}
      <div className="bg-white border border-[#E6E2F0] rounded-2xl shadow-[0_1px_3px_rgba(46,11,92,0.05)] p-5 sm:p-6 overflow-hidden relative">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5">
          <div className="flex items-center gap-3">
            <div className={`p-2.5 rounded-xl shrink-0 ${weatherData?.hasStormAlert ? 'bg-amber-100 text-amber-700' : 'bg-[#F3E8FF] text-[#6B21A8]'}`}>
              {weatherData?.hasStormAlert ? <AlertTriangle size={24} /> : <CloudSun size={24} />}
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-lg font-bold text-[#1E1B2E] tracking-tight">
                  Previsão do Tempo & Alerta Meteorológico
                </h3>
                <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-[#F5F4F9] text-[#5B21B6] border border-[#E6E2F0]">
                  {weatherData?.city || 'Campo Grande / MS'}
                </span>
              </div>
              <p className="text-xs text-[#6B6782] mt-0.5">
                Inteligência climática com Open-Meteo para planejamento de rotas e dosagem preventiva de químicos
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 self-start sm:self-auto">
            <button
              onClick={handleRefreshWeather}
              disabled={weatherLoading}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#D8D0E8] bg-white hover:bg-[#F5F0FF] text-[#5B21B6] text-xs font-semibold transition-all cursor-pointer disabled:opacity-60"
              title="Atualizar dados meteorológicos"
            >
              <RefreshCw size={13} className={`text-[#6B21A8] ${weatherLoading ? 'animate-spin' : ''}`} />
              <span>{weatherLoading ? 'Atualizando...' : 'Atualizar Clima'}</span>
            </button>
          </div>
        </div>

        {weatherData ? (
          <div className="space-y-4">
            {/* Storm Alert Banner if storm or heavy rain detected */}
            {weatherData.hasStormAlert && (
              <div className="p-4 rounded-xl border border-amber-300 bg-amber-50/90 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-amber-950">
                <div className="flex items-start gap-3">
                  <div className="p-2 rounded-lg bg-amber-200 text-amber-900 shrink-0 mt-0.5 sm:mt-0">
                    <CloudLightning size={20} />
                  </div>
                  <div>
                    <h4 className="font-bold text-sm text-amber-900 flex items-center gap-2">
                      ⚠️ Alerta de Tempestade / Chuva Severa Detectada
                    </h4>
                    <p className="text-xs text-amber-800 mt-0.5 leading-relaxed">
                      {weatherData.stormAlertMessage || 'Previsão de tempestades com descargas elétricas ou alto volume de precipitação nas próximas 24-48 horas.'}
                    </p>
                    <p className="text-[11px] text-amber-900 font-semibold mt-1.5">
                      💡 Recomendações RS Piscinas: Elevar dosagem de cloro residual para 3-5 ppm, conferir ralos de fundo/extravasores e aplicar clarificante após cessar a chuva para evitar proliferação rápida de algas.
                    </p>
                  </div>
                </div>
              </div>
            )}

            {/* Current Conditions Bar + 5-Day Forecast Grid */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-center">
              {/* Today Current Card */}
              <div className="lg:col-span-4 p-4 rounded-xl bg-gradient-to-br from-[#2E0B5C] via-[#4C1D95] to-[#6B21A8] text-white flex items-center justify-between shadow-sm">
                <div>
                  <span className="text-xs text-[#DDD6FE] font-medium block">Agora em {weatherData.city}</span>
                  <div className="flex items-baseline gap-2 mt-1">
                    <span className="text-3xl font-extrabold tracking-tight tabular-nums">{weatherData.currentTemp}°C</span>
                    <span className="text-xs text-[#E9D5FF] font-semibold">{weatherData.condition.label}</span>
                  </div>
                  <div className="flex items-center gap-3 mt-2 text-[11px] text-[#EDE9FE]">
                    <span className="flex items-center gap-1">
                      <Droplets size={12} className="text-[#C4B5FD]" /> {weatherData.humidity}% umidade
                    </span>
                    <span className="flex items-center gap-1">
                      <Wind size={12} className="text-[#C4B5FD]" /> {weatherData.windSpeed} km/h
                    </span>
                  </div>
                </div>

                <div className="p-3 bg-white/12 rounded-xl text-amber-300">
                  {weatherData.condition.icon === 'sun' && <Sun size={32} />}
                  {weatherData.condition.icon === 'cloud-sun' && <CloudSun size={32} />}
                  {weatherData.condition.icon === 'cloud-rain' && <CloudRain size={32} />}
                  {weatherData.condition.icon === 'cloud-lightning' && <CloudLightning size={32} />}
                  {(!['sun', 'cloud-sun', 'cloud-rain', 'cloud-lightning'].includes(weatherData.condition.icon)) && <CloudSun size={32} />}
                </div>
              </div>

              {/* 5-Day Mini Forecast */}
              <div className="lg:col-span-8 grid grid-cols-5 gap-2">
                {weatherData.daily.slice(0, 5).map((day, idx) => (
                  <div 
                    key={day.date}
                    className={`p-2.5 rounded-xl border text-center transition-all ${
                      day.isStormOrHeavyRain 
                        ? 'bg-amber-50/80 border-amber-300 text-amber-950 font-medium' 
                        : idx === 0 
                        ? 'bg-[#F5F0FF] border-[#D8B4FE] text-[#2E0B5C]'
                        : 'bg-[#FAF9FC] border-[#EFEBF7] text-[#1E1B2E]'
                    }`}
                  >
                    <span className="text-xs font-bold block">{idx === 0 ? 'Hoje' : day.weekday}</span>
                    <div className="my-1.5 flex justify-center">
                      {day.condition.icon === 'sun' && <Sun size={20} className="text-amber-500" />}
                      {day.condition.icon === 'cloud-sun' && <CloudSun size={20} className="text-[#7C3AED]" />}
                      {day.condition.icon === 'cloud-rain' && <CloudRain size={20} className="text-[#6B21A8]" />}
                      {day.condition.icon === 'cloud-lightning' && <CloudLightning size={20} className="text-purple-700" />}
                      {(!['sun', 'cloud-sun', 'cloud-rain', 'cloud-lightning'].includes(day.condition.icon)) && <CloudSun size={20} className="text-[#6B6782]" />}
                    </div>
                    <div className="text-[11px] font-bold text-[#1E1B2E] tabular-nums">
                      {day.tempMax}° / <span className="text-[#6B6782] font-normal">{day.tempMin}°</span>
                    </div>
                    <div className="mt-1 flex items-center justify-center gap-0.5 text-[10px] text-[#6B21A8] font-semibold">
                      <Droplets size={9} />
                      <span>{day.rainProbability}%</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Practical Pool Treatment Tip */}
            <div className="p-3 rounded-xl bg-[#F5F0FF] border border-[#E9D5FF] text-xs text-[#2E0B5C] flex items-center gap-2">
              <span className="font-bold text-[#6B21A8] shrink-0">💧 Dica Técnica do Dia:</span>
              <span className="text-[#3B1D6E]">{weatherData.poolAdvice}</span>
            </div>
          </div>
        ) : (
          <div className="py-6 text-center text-[#6B6782] text-xs">
            {weatherLoading ? 'Carregando dados meteorológicos via satélite...' : 'Previsão do tempo indisponível no momento.'}
          </div>
        )}
      </div>

      {/* =========================================================================
          GESTÃO DE CONTRATOS COM ALERTA DE REAJUSTE ANUAL AUTOMÁTICO
          ========================================================================= */}
      <div className="bg-white border border-slate-200/90 rounded-2xl shadow-xs p-5 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-purple-100 text-purple-700 shrink-0">
              <Award size={24} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-lg font-bold text-slate-900 tracking-tight">
                  Gestão de Contratos & Reajuste Anual Automático
                </h3>
                {eligibleContractClients.length > 0 ? (
                  <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-purple-100 text-purple-800 border border-purple-200 animate-pulse">
                    {eligibleContractClients.length} {eligibleContractClients.length === 1 ? 'cliente completando 1 ano' : 'clientes completando 1 ano'}
                  </span>
                ) : (
                  <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                    Contratos em dia
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 mt-0.5">
                Reajuste anual: clientes completam 1 ano a partir da baixa da mensalidade de Janeiro/2027 (ex.: vencimento em 02/01/2027 baixado libera o reajuste). O cliente teste2 já está ativo para testes.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 self-start sm:self-auto">
            {/* Botão de Teste com teste2 SEMPRE visível no topo da seção */}
            <button
              type="button"
              onClick={handleTestWithTeste2}
              disabled={isApplyingAdjustment}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 active:bg-purple-800 text-white font-bold text-xs shadow-sm hover:shadow-md transition-all cursor-pointer hover:scale-[1.02] active:scale-[0.98] shrink-0 disabled:opacity-50"
              title="Abrir imediatamente simulação de reajuste com o cliente teste2"
            >
              <RotateCcw size={14} className={isApplyingAdjustment ? "animate-spin" : ""} />
              <span>🧪 Testar com teste2</span>
            </button>

            <div className="text-xs text-slate-500 hidden sm:block">
              Total vigentes: <strong className="text-slate-800">{contractClients.length} contratos</strong>
            </div>

            {/* Lateral scroll arrows */}
            {eligibleContractClients.length > 0 && (
              <div className="flex items-center gap-1 bg-purple-50 p-1 rounded-xl border border-purple-200">
                <button
                  type="button"
                  onClick={() => scrollContainer(contractsScrollRef, 'left')}
                  className="p-1.5 rounded-lg bg-white hover:bg-purple-100 text-purple-800 shadow-xs cursor-pointer transition-colors"
                  title="Rolar contratos para esquerda"
                  aria-label="Rolar para esquerda"
                >
                  <ChevronLeft size={16} />
                </button>
                <button
                  type="button"
                  onClick={() => scrollContainer(contractsScrollRef, 'right')}
                  className="p-1.5 rounded-lg bg-white hover:bg-purple-100 text-purple-800 shadow-xs cursor-pointer transition-colors"
                  title="Rolar contratos para direita"
                  aria-label="Rolar para direita"
                >
                  <ChevronRight size={16} />
                </button>
              </div>
            )}
          </div>
        </div>

        {eligibleContractClients.length > 0 ? (
          <div className="space-y-3">
            <div className="p-3 rounded-xl bg-purple-50/70 border border-purple-200 text-xs text-purple-950 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
              <span className="font-semibold text-purple-900">
                🎉 Clientes aptos para reajuste de valor (1 ano completo atingido):
              </span>
              <span className="text-[11px] text-purple-700 font-bold">
                Defina o valor do aumento manual (ex: + R$ 20,00) ou clique em Manter Valor
              </span>
            </div>

            <div 
              ref={contractsScrollRef}
              className="flex gap-3.5 overflow-x-auto scroll-smooth pb-3 pt-1 no-scrollbar snap-x snap-mandatory"
            >
              {eligibleContractClients.map((client) => {
                const suggestedNewPrice = Math.round(client.currentPrice * 1.08);
                const isTeste = client.clientName.toLowerCase().includes('teste2');

                return (
                  <div
                    key={client.clientId}
                    className={`w-[300px] sm:w-[320px] md:w-[340px] shrink-0 snap-start p-4 rounded-xl transition-all shadow-xs flex flex-col justify-between ${
                      isTeste
                        ? 'border-2 border-purple-500 bg-gradient-to-br from-white via-purple-50/40 to-purple-100/30 ring-2 ring-purple-200 shadow-md'
                        : 'border border-purple-200/90 bg-gradient-to-br from-white to-purple-50/30 hover:border-purple-300'
                    }`}
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h4 className="font-bold text-slate-900 text-sm truncate" title={client.clientName}>
                            {client.clientName}
                          </h4>
                          <p className="text-xs text-slate-500 mt-0.5">
                            {client.clientPhone || 'Sem telefone'}
                          </p>
                        </div>

                        {isTeste ? (
                          <span className="text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-purple-600 text-white border border-purple-700 shrink-0 shadow-2xs">
                            🧪 Teste (1 ano+)
                          </span>
                        ) : (
                          <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-purple-100 text-purple-800 border border-purple-200 shrink-0">
                            {client.monthsActive} meses ativos
                          </span>
                        )}
                      </div>

                      <div className="mt-3.5 pt-2.5 border-t border-purple-100 space-y-1.5 text-xs">
                        <div className="flex justify-between items-center text-slate-600">
                          <span>Mês de Aniversário:</span>
                          <strong className="text-purple-900 font-semibold">{client.anniversaryMonthName}</strong>
                        </div>
                        <div className="flex justify-between items-center text-slate-600">
                          <span>Mensalidade Atual:</span>
                          <strong className="text-slate-800 font-bold">R$ {client.currentPrice.toFixed(2)}</strong>
                        </div>
                        <div className="flex justify-between items-center text-slate-600">
                          <span>Sugestão (+8%):</span>
                          <strong className="text-emerald-700 font-black">R$ {suggestedNewPrice.toFixed(2)}</strong>
                        </div>
                      </div>
                    </div>

                    <div className="mt-4 pt-3 border-t border-purple-100">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleKeepContractPrice(client)}
                          disabled={isApplyingAdjustment}
                          className="flex-1 py-2 px-2.5 rounded-xl border border-slate-300 hover:bg-slate-100 text-slate-700 font-bold text-xs transition-all shadow-2xs flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                          title="Manter o mesmo valor sem aplicar reajuste para este ciclo"
                        >
                          <ShieldCheck size={14} className="text-slate-500" />
                          <span>Manter Valor</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => openAdjustmentModal(client)}
                          disabled={isApplyingAdjustment}
                          className="flex-1 py-2 px-2.5 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-bold text-xs transition-all shadow-xs flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                          title="Definir aumento manual (ex: + R$ 20,00) e avisar cliente no WhatsApp"
                        >
                          <Percent size={14} />
                          <span>Atualizar Valor</span>
                        </button>
                      </div>

                      {isTeste && (
                        <button
                          type="button"
                          onClick={handleTestWithTeste2}
                          disabled={isApplyingAdjustment}
                          className="mt-2.5 w-full text-[11px] font-semibold text-purple-700 hover:text-purple-900 text-center flex items-center justify-center gap-1 cursor-pointer py-1 hover:underline"
                          title="Reiniciar os dados do teste2 para novas simulações"
                        >
                          <RotateCcw size={11} className={isApplyingAdjustment ? "animate-spin" : ""} />
                          <span>Resetar para novo teste</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="p-4 rounded-xl border border-purple-200 bg-gradient-to-r from-purple-50/70 to-slate-50 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-700 shadow-2xs">
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-purple-100 text-purple-700 rounded-lg shrink-0">
                <FileCheck size={18} />
              </div>
              <div>
                <strong className="block font-bold text-purple-950">Contratos de Janeiro/2027 em dia</strong>
                <span className="text-slate-600 text-[11px]">Nenhum cliente com pagamento de Janeiro/2027 aguardando reajuste neste momento.</span>
              </div>
            </div>
            <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
              <button
                type="button"
                onClick={handleTestWithTeste2}
                disabled={isApplyingAdjustment}
                className="w-full sm:w-auto px-3.5 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-bold text-xs shadow-xs transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                title="Libera e abre imediatamente o cliente teste2 para testar o reajuste"
              >
                <RotateCcw size={13} className={isApplyingAdjustment ? "animate-spin" : ""} />
                <span>🧪 Testar com teste2</span>
              </button>
              <button
                onClick={() => navigate('/clients')}
                className="text-purple-700 hover:text-purple-900 font-bold flex items-center gap-1 cursor-pointer shrink-0 px-2 py-1.5"
              >
                Ver clientes <ArrowRight size={13} />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* =========================================================================
          PAINEL DE CLIENTES VIP: LONGEVIDADE DE CONTRATO & PONTUALIDADE (FIDELIDADE)
          ========================================================================= */}
      <div className="bg-gradient-to-b from-amber-50/40 via-white to-white border border-amber-200/80 rounded-2xl shadow-xs p-5 sm:p-6 overflow-hidden relative">
        {/* Subtle Ambient Gold Glow */}
        <div className="absolute -right-24 -top-24 w-72 h-72 bg-amber-400/10 rounded-full blur-3xl pointer-events-none" />

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-5 relative z-10">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-gradient-to-br from-amber-500 to-amber-600 text-white shadow-sm shrink-0">
              <Crown size={24} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-lg font-black text-slate-900 tracking-tight flex items-center gap-2">
                  Painel de Clientes VIP
                  <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300">
                    Programa de Fidelidade
                  </span>
                </h3>
              </div>
              <p className="text-xs text-slate-500 mt-0.5">
                Clientes com maior tempo de contrato ativo e histórico de pontualidade. Destacados para bonificações, descontos e retenção de receita.
              </p>
            </div>
          </div>

          {/* Tier Filter Tabs & Lateral scroll navigation */}
          <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
            <div className="flex items-center gap-1.5 p-1 bg-slate-100/80 rounded-xl border border-slate-200/80 text-xs">
              <button
                onClick={() => setVipTierFilter('all')}
                className={`px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer ${
                  vipTierFilter === 'all'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Todos ({vipClients.length})
              </button>
              <button
                onClick={() => setVipTierFilter('diamond')}
                className={`px-3 py-1.5 rounded-lg font-bold transition-all flex items-center gap-1 cursor-pointer ${
                  vipTierFilter === 'diamond'
                    ? 'bg-cyan-600 text-white shadow-xs'
                    : 'text-slate-600 hover:text-cyan-700'
                }`}
              >
                <Gem size={13} />
                <span>Diamante ({diamondVips.length})</span>
              </button>
              <button
                onClick={() => setVipTierFilter('gold')}
                className={`px-3 py-1.5 rounded-lg font-bold transition-all flex items-center gap-1 cursor-pointer ${
                  vipTierFilter === 'gold'
                    ? 'bg-amber-600 text-white shadow-xs'
                    : 'text-slate-600 hover:text-amber-700'
                }`}
              >
                <Star size={13} />
                <span>Ouro ({goldVips.length})</span>
              </button>
              <button
                onClick={() => setVipTierFilter('silver')}
                className={`px-3 py-1.5 rounded-lg font-bold transition-all flex items-center gap-1 cursor-pointer ${
                  vipTierFilter === 'silver'
                    ? 'bg-slate-700 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <span>Prata ({silverVips.length})</span>
              </button>
            </div>

            {/* Lateral scroll arrows */}
            {filteredVipClients.length > 0 && (
              <div className="flex items-center gap-1 bg-amber-100/70 p-1 rounded-xl border border-amber-200">
                <button
                  type="button"
                  onClick={() => scrollContainer(vipScrollRef, 'left')}
                  className="p-1.5 rounded-lg bg-white hover:bg-amber-50 text-amber-900 shadow-xs cursor-pointer transition-colors"
                  title="Rolar clientes VIP para esquerda"
                  aria-label="Rolar para esquerda"
                >
                  <ChevronLeft size={16} />
                </button>
                <button
                  type="button"
                  onClick={() => scrollContainer(vipScrollRef, 'right')}
                  className="p-1.5 rounded-lg bg-white hover:bg-amber-50 text-amber-900 shadow-xs cursor-pointer transition-colors"
                  title="Rolar clientes VIP para direita"
                  aria-label="Rolar para direita"
                >
                  <ChevronRight size={16} />
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Quick VIP Highlights Metrics Bar */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
          <div className="p-3 bg-white rounded-xl border border-amber-200/70 shadow-xs">
            <span className="text-[11px] font-medium text-slate-500 block">Receita Protegida VIP</span>
            <span className="text-lg font-black text-emerald-600 tracking-tight mt-0.5 block">
              {formatCurrency(totalVipRevenue)}
            </span>
            <span className="text-[10px] text-slate-400">Total mensal de clientes fiéis</span>
          </div>

          <div className="p-3 bg-white rounded-xl border border-amber-200/70 shadow-xs">
            <span className="text-[11px] font-medium text-slate-500 block">Fidelidade Média</span>
            <span className="text-lg font-black text-slate-900 tracking-tight mt-0.5 block">
              {avgVipMonths} meses
            </span>
            <span className="text-[10px] text-slate-400">Tempo de contrato contínuo</span>
          </div>

          <div className="p-3 bg-white rounded-xl border border-amber-200/70 shadow-xs">
            <span className="text-[11px] font-medium text-[#6B6782] block">Índice de Pontualidade</span>
            <span className="text-lg font-extrabold text-[#6B21A8] tracking-tight mt-0.5 block">
              100%
            </span>
            <span className="text-[10px] text-[#948FA8]">Sem faturas em atraso</span>
          </div>

          <div className="p-3 bg-white rounded-xl border border-amber-200/70 shadow-xs">
            <span className="text-[11px] font-medium text-[#6B6782] block">Top Tier Diamante</span>
            <span className="text-lg font-extrabold text-[#581C87] tracking-tight mt-0.5 block">
              {diamondVips.length} clientes
            </span>
            <span className="text-[10px] text-[#948FA8]">Fidelidade máxima (&gt;18 meses)</span>
          </div>
        </div>

        {/* VIP Clients Cards List with Horizontal Lateral Scrolling */}
        {filteredVipClients.length > 0 ? (
          <div>
            <div 
              ref={vipScrollRef}
              className="flex gap-3.5 overflow-x-auto scroll-smooth pb-3.5 pt-1 no-scrollbar snap-x snap-mandatory"
            >
              {filteredVipClients.map((client, index) => {
                const isDiamond = client.tier === 'diamond';
                const isGold = client.tier === 'gold';

                return (
                  <div
                    key={client.id}
                    className={`w-[310px] sm:w-[330px] md:w-[350px] shrink-0 snap-start p-4 rounded-xl border transition-all shadow-xs flex flex-col justify-between ${
                    isDiamond
                      ? 'bg-gradient-to-br from-white via-[#F5F0FF]/40 to-[#F3E8FF]/60 border-[#D8B4FE] hover:border-[#7C3AED]'
                      : isGold
                      ? 'bg-gradient-to-br from-white via-amber-50/20 to-amber-50/40 border-amber-200 hover:border-amber-400'
                      : 'bg-white border-[#E6E2F0] hover:border-[#C4B5FD]'
                  }`}
                >
                  <div>
                    {/* Header: Ranking, Name, Badge */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 mb-1">
                          <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-[#2E0B5C] text-white">
                            #{index + 1}
                          </span>
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border flex items-center gap-1 ${client.tierBadgeColor}`}>
                            {isDiamond && <Gem size={11} className="text-[#6B21A8]" />}
                            {isGold && <Crown size={11} className="text-amber-600" />}
                            {client.tierLabel}
                          </span>
                        </div>
                        <h4 className="font-bold text-[#1E1B2E] text-sm truncate" title={client.name}>
                          {client.name}
                        </h4>
                        <p className="text-xs text-[#6B6782] mt-0.5">
                          {client.phone ? client.phone.replace(/(\d{2})(\d{2})(\d{5})(\d{4})/, '+$1 ($2) $3-$4') : 'Sem telefone'}
                        </p>
                      </div>

                      {/* VIP Score Circle */}
                      <div className="text-right shrink-0">
                        <span className="text-[10px] font-bold text-[#948FA8] block uppercase">Score VIP</span>
                        <span className="font-extrabold text-amber-600 text-base tabular-nums">
                          {client.vipScore}<span className="text-xs font-normal text-[#948FA8]">/100</span>
                        </span>
                      </div>
                    </div>

                    {/* Longevity & Punctuality Details */}
                    <div className="mt-3.5 pt-2.5 border-t border-[#EFEBF7] space-y-1.5 text-xs">
                      <div className="flex justify-between items-center text-[#6B6782]">
                        <span className="flex items-center gap-1">
                          <Clock size={12} className="text-[#948FA8]" /> Tempo de Parceria:
                        </span>
                        <strong className="text-[#1E1B2E] font-bold">
                          {client.monthsActive} meses {client.yearsActive > 0 ? `(${client.yearsActive} ano${client.yearsActive > 1 ? 's' : ''})` : ''}
                        </strong>
                      </div>

                      <div className="flex justify-between items-center text-[#6B6782]">
                        <span className="flex items-center gap-1">
                          <ShieldCheck size={12} className="text-emerald-500" /> Pontualidade:
                        </span>
                        <span className="text-emerald-700 font-bold flex items-center gap-1">
                          <Check size={12} className="text-emerald-600" /> 100% em dia
                          {client.totalPaymentsCount > 0 && (
                            <span className="text-[10px] font-normal text-[#6B6782]">({client.totalPaymentsCount} pagos)</span>
                          )}
                        </span>
                      </div>

                      <div className="flex justify-between items-center text-[#6B6782]">
                        <span className="flex items-center gap-1">
                          <DollarSign size={12} className="text-emerald-500" /> Mensalidade:
                        </span>
                        <strong className="text-[#1E1B2E] font-extrabold tabular-nums">
                          {formatCurrency(client.monthlyFee)}
                        </strong>
                      </div>
                    </div>

                    {/* Loyalty Benefit Suggestion Callout */}
                    <div className="mt-3 p-2 rounded-lg bg-amber-50/70 border border-amber-200/80 text-[11px] text-amber-950 flex items-start gap-1.5">
                      <Gift size={13} className="text-amber-600 shrink-0 mt-0.5" />
                      <div>
                        <span className="font-semibold block text-amber-900">Sugestão de Reconhecimento:</span>
                        <span className="text-amber-800 leading-tight">{client.loyaltyBenefitSuggested}</span>
                      </div>
                    </div>
                  </div>

                  {/* Action Button: Conceder Benefício & WhatsApp */}
                  <div className="mt-4 pt-3 border-t border-[#EFEBF7] flex items-center gap-2">
                    <button
                      onClick={() => openVipModal(client)}
                      className={`flex-1 py-2 px-3 rounded-xl font-bold text-xs transition-all shadow-xs flex items-center justify-center gap-1.5 cursor-pointer ${
                        isDiamond
                          ? 'bg-gradient-to-r from-[#581C87] to-[#7C3AED] hover:from-[#4C1D95] hover:to-[#6B21A8] text-white'
                          : isGold
                          ? 'bg-gradient-to-r from-amber-600 to-yellow-600 hover:from-amber-500 hover:to-yellow-500 text-white'
                          : 'bg-[#6B21A8] hover:bg-[#581C87] text-white'
                      }`}
                    >
                      <Gift size={13} />
                      <span>Conceder Benefício / Desconto</span>
                    </button>

                    {client.phone && (
                      <button
                        onClick={() => {
                          const cleanPhone = client.phone.replace(/\D/g, '');
                          const defaultMsg = `Olá ${client.name}! Gostaríamos de agradecer por sua parceria com a RS Piscinas ao longo destes ${client.monthsActive} meses! Estamos sempre à sua disposição. 🏊‍♂️✨`;
                          openWhatsApp(`55${cleanPhone}`, defaultMsg);
                        }}
                        className="p-2 text-emerald-600 hover:bg-emerald-50 border border-emerald-200 rounded-xl transition-colors cursor-pointer"
                        title="Abrir WhatsApp direto com o cliente VIP"
                      >
                        <MessageCircle size={15} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
            </div>
            <div className="mt-3 pt-2 border-t border-amber-200/40 flex items-center justify-between text-xs text-amber-900/80 font-medium">
              <span>Deslize para o lado para ver todos os {filteredVipClients.length} clientes VIP</span>
              <span className="font-bold">Total listados: {filteredVipClients.length}</span>
            </div>
          </div>
        ) : (
          <div className="p-6 text-center text-[#6B6782] text-xs bg-white rounded-xl border border-[#E6E2F0]">
            Nenhum cliente encontrado para esta categoria de filtro VIP.
          </div>
        )}
      </div>

      {/* =========================================================================
          QUICK STATS SUMMARY CARDS (CLEAN & NON-CLUTTERED)
          ========================================================================= */}
      <div className="grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        
        <div className="bg-white border border-[#E6E2F0] rounded-2xl p-4 shadow-[0_1px_3px_rgba(46,11,92,0.05)]">
          <div className="flex items-center justify-between text-[#6B6782] mb-2">
            <span className="text-xs font-semibold">Total Piscinas Ativas</span>
            <span className="w-8 h-8 rounded-full bg-[#F3E8FF] text-[#6B21A8] flex items-center justify-center">
              <Users size={15} />
            </span>
          </div>
          <p className="text-2xl font-extrabold text-[#1E1B2E] tracking-tight tabular-nums">{stats.totalClients}</p>
          <p className="text-[11px] text-[#948FA8] mt-1">{stats.inactiveClients} inativos/pausados</p>
        </div>

        <div className="bg-white border border-[#E6E2F0] rounded-2xl p-4 shadow-[0_1px_3px_rgba(46,11,92,0.05)]">
          <div className="flex items-center justify-between text-[#6B6782] mb-2">
            <span className="text-xs font-semibold">Previsão Total do Mês</span>
            <span className="w-8 h-8 rounded-full bg-[#F3E8FF] text-[#6B21A8] flex items-center justify-center">
              <DollarSign size={15} />
            </span>
          </div>
          <p className="text-2xl font-extrabold text-[#1E1B2E] tracking-tight tabular-nums">{formatCurrency(stats.totalToReceive)}</p>
          <p className="text-[11px] text-[#948FA8] mt-1">Mensalidades + Avulsos</p>
        </div>

        <div className="bg-white border border-[#E6E2F0] rounded-2xl p-4 shadow-[0_1px_3px_rgba(46,11,92,0.05)]">
          <div className="flex items-center justify-between text-[#6B6782] mb-2">
            <span className="text-xs font-semibold">Faturas em Atraso</span>
            <span className="w-8 h-8 rounded-full bg-red-50 text-red-600 flex items-center justify-center">
              <AlertTriangle size={15} />
            </span>
          </div>
          <p className={`text-2xl font-extrabold tracking-tight tabular-nums ${stats.delayedClients > 0 ? 'text-red-600' : 'text-[#1E1B2E]'}`}>
            {stats.delayedClients}
          </p>
          <p className="text-[11px] text-[#948FA8] mt-1">
            {stats.delayedClients > 0 ? `${formatCurrency(stats.delayedTotalAmount)} a cobrar` : 'Zero inadimplência'}
          </p>
        </div>

        <div className="bg-white border border-[#E6E2F0] rounded-2xl p-4 shadow-[0_1px_3px_rgba(46,11,92,0.05)]">
          <div className="flex items-center justify-between text-[#6B6782] mb-2">
            <span className="text-xs font-semibold">Adimplência do Período</span>
            <span className="w-8 h-8 rounded-full bg-[#F3E8FF] text-[#6B21A8] flex items-center justify-center">
              <ShieldCheck size={15} />
            </span>
          </div>
          <p className="text-2xl font-extrabold text-[#6B21A8] tracking-tight tabular-nums">{stats.taxaRecebimento}%</p>
          <p className="text-[11px] text-[#948FA8] mt-1">Eficiência de cobrança</p>
        </div>

      </div>

      {/* Modal de Reajuste Anual de Contrato com Notificação no WhatsApp */}
      {contractModalOpen && selectedContractClient && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-xs z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-5 sm:p-6 shadow-2xl border border-gray-100 animate-in fade-in zoom-in duration-150">
            
            {/* Modal Header */}
            <div className="flex justify-between items-start pb-3 border-b border-gray-100">
              <div className="flex items-center gap-2.5">
                <div className="p-2.5 rounded-xl bg-purple-100 text-purple-700">
                  <Award size={20} />
                </div>
                <div>
                  <h3 className="text-lg font-bold text-gray-900">Reajuste Anual de Contrato</h3>
                  <p className="text-xs text-gray-500">Atualização do valor mensal e envio de comunicado formal</p>
                </div>
              </div>
              <button
                onClick={() => setContractModalOpen(false)}
                className="text-gray-400 hover:text-gray-600 p-1.5 rounded-lg hover:bg-gray-100 transition-colors cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            {/* Resumo do Cliente e Contrato */}
            <div className="my-4 p-4 bg-purple-50/60 rounded-xl border border-purple-200/80 space-y-2">
              <div className="flex justify-between items-start">
                <div>
                  <span className="text-xs text-purple-700 block font-medium">Cliente</span>
                  <span className="font-bold text-gray-900 text-base">{selectedContractClient.clientName}</span>
                  <span className="text-xs text-gray-500 block mt-0.5">{selectedContractClient.clientPhone || 'Sem telefone'}</span>
                </div>
                <div className="text-right">
                  <span className="text-xs text-purple-700 block font-medium">Tempo de Contrato</span>
                  <span className="font-bold text-purple-900 text-sm">
                    {selectedContractClient.monthsActive} meses {selectedContractClient.yearsActive > 0 ? `(${selectedContractClient.yearsActive} ano${selectedContractClient.yearsActive > 1 ? 's' : ''})` : ''}
                  </span>
                  <span className="text-[11px] text-gray-500 block mt-0.5">Aniversário: {selectedContractClient.anniversaryMonthName}</span>
                </div>
              </div>

              <div className="flex items-center justify-between pt-2.5 border-t border-purple-200/70 text-xs">
                <span>Mensalidade Atual: <strong className="text-gray-800">R$ {selectedContractClient.currentPrice.toFixed(2)}</strong></span>
                <span>Novo Valor Calculado: <strong className="text-emerald-700 text-sm font-black">R$ {parseFloat(customPriceInput || '0').toFixed(2)}</strong></span>
              </div>
            </div>

            {/* Escolha do Valor do Aumento Manual (ex: R$ 20,00) */}
            <div className="space-y-3 mb-4">
              <div className="flex items-center justify-between">
                <label className="block text-xs font-bold text-gray-800">
                  Valor do Aumento Desejado (R$):
                </label>
                <span className="text-[11px] text-purple-700 font-bold">
                  Soma direta ao valor atual
                </span>
              </div>

              {/* Botões rápidos de valores pré-definidos */}
              <div className="grid grid-cols-4 gap-2">
                {[10, 20, 30, 50].map(val => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => handlePresetIncrease(val)}
                    className={`py-2 px-3 rounded-xl text-xs font-bold transition-all border cursor-pointer ${
                      parseFloat(increaseAmountInput || '0') === val
                        ? 'bg-purple-600 border-purple-600 text-white shadow-xs'
                        : 'bg-purple-50/60 hover:bg-purple-100/70 border-purple-200 text-purple-900'
                    }`}
                  >
                    + R$ {val},00
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block text-[11px] font-semibold text-gray-600 mb-1">
                    Valor do Aumento Manual (R$)
                  </label>
                  <div className="relative">
                    <span className="absolute left-3 top-2.5 text-xs text-gray-400 font-bold">R$</span>
                    <input
                      type="number"
                      step="1"
                      value={increaseAmountInput}
                      onChange={e => handleIncreaseAmountChange(e.target.value)}
                      placeholder="20,00"
                      className="w-full pl-9 pr-3 py-2 border border-purple-300 rounded-lg text-xs font-black text-purple-900 outline-none focus:ring-2 focus:ring-purple-500 bg-white"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-gray-600 mb-1">
                    Novo Valor da Mensalidade (R$)
                  </label>
                  <div className="relative">
                    <span className="absolute left-3 top-2.5 text-xs text-gray-400 font-bold">R$</span>
                    <input
                      type="number"
                      step="0.01"
                      value={customPriceInput}
                      onChange={e => handleCustomPriceChange(e.target.value)}
                      className="w-full pl-9 pr-3 py-2 border border-emerald-300 rounded-lg text-xs font-black text-emerald-800 outline-none focus:ring-2 focus:ring-emerald-500 bg-emerald-50/30"
                    />
                  </div>
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-xs flex items-center justify-between text-slate-700">
                <span>
                  Mensalidade atual: <strong>R$ {selectedContractClient.currentPrice.toFixed(2)}</strong> + Aumento: <strong className="text-purple-700">R$ {parseFloat(increaseAmountInput || '0').toFixed(2)}</strong>
                </span>
                <span className="text-emerald-700 font-black">
                  = R$ {parseFloat(customPriceInput || '0').toFixed(2)}
                </span>
              </div>
            </div>

            {/* Checkbox WhatsApp Notificação */}
            <div className="p-3.5 rounded-xl border border-emerald-200 bg-emerald-50/50 space-y-2 mb-4">
              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={sendContractWhatsapp}
                  onChange={e => setSendContractWhatsapp(e.target.checked)}
                  className="mt-0.5 rounded text-emerald-600 focus:ring-emerald-500 w-4 h-4 cursor-pointer"
                />
                <div>
                  <span className="font-bold text-xs text-emerald-950 flex items-center gap-1.5">
                    <MessageCircle size={15} className="text-emerald-700" />
                    Enviar Notificação Formal no WhatsApp
                  </span>
                  <span className="text-[11px] text-emerald-800 block mt-0.5">
                    Comunica cordialmente o reajuste e agradece pela confiança e parceria.
                  </span>
                </div>
              </label>

              {sendContractWhatsapp && (
                <div className="pt-2 border-t border-emerald-200/70">
                  <span className="text-[10px] font-semibold text-emerald-900 block mb-1">
                    Prévia da mensagem oficial que será enviada:
                  </span>
                  <div className="p-2.5 bg-white rounded-lg border border-emerald-300 text-[11px] text-gray-800 font-sans whitespace-pre-wrap leading-relaxed max-h-36 overflow-y-auto shadow-2xs">
                    {contractMessagePreview || generateContractMessage(selectedContractClient.clientName, parseFloat(customPriceInput || '0').toFixed(2).replace('.', ','))}
                  </div>
                </div>
              )}
            </div>

            {/* Modal Actions */}
            <div className="flex flex-col-reverse sm:flex-row sm:justify-between items-stretch sm:items-center gap-2 pt-3 border-t border-gray-100">
              <button
                type="button"
                onClick={() => setContractModalOpen(false)}
                disabled={isApplyingAdjustment}
                className="px-3.5 py-2 text-gray-600 hover:bg-gray-100 rounded-xl transition-colors font-semibold text-xs cursor-pointer text-center"
              >
                Cancelar
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleKeepContractPrice(selectedContractClient)}
                  disabled={isApplyingAdjustment}
                  className="flex-1 sm:flex-none px-4 py-2 border border-slate-300 hover:bg-slate-100 text-slate-700 font-bold rounded-xl text-xs transition-all shadow-2xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                  title="Não alterar o valor deste cliente e manter a mensalidade atual"
                >
                  <ShieldCheck size={14} className="text-slate-500" />
                  <span>Manter Valor</span>
                </button>

                <button
                  type="button"
                  onClick={executeContractAdjustment}
                  disabled={isApplyingAdjustment}
                  className="flex-1 sm:flex-none px-5 py-2 bg-purple-600 hover:bg-purple-500 active:bg-purple-700 text-white font-bold rounded-xl text-xs transition-all shadow-sm flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                  title="Atualizar o valor no cadastro do cliente e enviar o aviso no WhatsApp"
                >
                  {isApplyingAdjustment ? (
                    <>
                      <RefreshCw size={14} className="animate-spin" />
                      <span>Atualizando...</span>
                    </>
                  ) : (
                    <>
                      <Check size={14} />
                      <span>Atualizar Valor</span>
                    </>
                  )}
                </button>
              </div>
            </div>

          </div>
        </div>
      )}

      {/* Modal de Concessão de Benefício de Fidelidade / Desconto VIP */}
      {vipModalOpen && selectedVipClient && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-xs z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-5 sm:p-6 shadow-2xl border border-gray-100 animate-in fade-in zoom-in duration-150">
            
            {/* Modal Header */}
            <div className="flex justify-between items-start pb-3 border-b border-gray-100">
              <div className="flex items-center gap-2.5">
                <div className={`p-2.5 rounded-xl ${
                  selectedVipClient.tier === 'diamond'
                    ? 'bg-cyan-100 text-cyan-800'
                    : selectedVipClient.tier === 'gold'
                    ? 'bg-amber-100 text-amber-800'
                    : 'bg-slate-100 text-slate-800'
                }`}>
                  <Crown size={22} />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-lg font-bold text-gray-900">Benefício de Fidelidade VIP</h3>
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${selectedVipClient.tierBadgeColor}`}>
                      {selectedVipClient.tierLabel}
                    </span>
                  </div>
                  <p className="text-xs text-gray-500">Reconhecimento por tempo de contrato e pontualidade</p>
                </div>
              </div>
              <button
                onClick={() => setVipModalOpen(false)}
                className="text-gray-400 hover:text-gray-600 p-1.5 rounded-lg hover:bg-gray-100 transition-colors cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            {/* Resumo do Cliente VIP */}
            <div className="my-4 p-4 bg-amber-50/50 rounded-xl border border-amber-200/80 space-y-2">
              <div className="flex justify-between items-start">
                <div>
                  <span className="text-xs text-amber-800 block font-semibold">Cliente VIP</span>
                  <span className="font-bold text-gray-900 text-base">{selectedVipClient.name}</span>
                  <span className="text-xs text-gray-500 block mt-0.5">{selectedVipClient.phone || 'Sem telefone'}</span>
                </div>
                <div className="text-right">
                  <span className="text-xs text-amber-800 block font-semibold">Tempo de Parceria</span>
                  <span className="font-bold text-gray-900 text-sm">
                    {selectedVipClient.monthsActive} meses {selectedVipClient.yearsActive > 0 ? `(${selectedVipClient.yearsActive} ano${selectedVipClient.yearsActive > 1 ? 's' : ''})` : ''}
                  </span>
                  <span className="text-[11px] text-emerald-700 font-semibold block mt-0.5">Pontualidade: 100%</span>
                </div>
              </div>

              <div className="flex items-center justify-between pt-2.5 border-t border-amber-200/70 text-xs">
                <span>Mensalidade Atual: <strong className="text-gray-900">R$ {selectedVipClient.monthlyFee.toFixed(2)}</strong></span>
                <span>Score de Fidelidade: <strong className="text-amber-700 font-black">{selectedVipClient.vipScore} pontos</strong></span>
              </div>
            </div>

            {/* Escolha do Tipo de Benefício */}
            <div className="space-y-3 mb-4">
              <label className="block text-xs font-bold text-gray-700">
                Selecione o Benefício de Reconhecimento:
              </label>

              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => setVipBenefitType('discount_percent')}
                  className={`py-2 px-2.5 rounded-xl text-xs font-bold transition-all border text-center cursor-pointer ${
                    vipBenefitType === 'discount_percent'
                      ? 'bg-amber-600 border-amber-600 text-white shadow-xs'
                      : 'bg-gray-50 hover:bg-gray-100 border-gray-200 text-gray-700'
                  }`}
                >
                  <Percent size={14} className="mx-auto mb-1" />
                  <span>Desconto %</span>
                </button>

                <button
                  type="button"
                  onClick={() => setVipBenefitType('discount_fixed')}
                  className={`py-2 px-2.5 rounded-xl text-xs font-bold transition-all border text-center cursor-pointer ${
                    vipBenefitType === 'discount_fixed'
                      ? 'bg-amber-600 border-amber-600 text-white shadow-xs'
                      : 'bg-gray-50 hover:bg-gray-100 border-gray-200 text-gray-700'
                  }`}
                >
                  <DollarSign size={14} className="mx-auto mb-1" />
                  <span>Desconto em R$</span>
                </button>

                <button
                  type="button"
                  onClick={() => setVipBenefitType('service_gift')}
                  className={`py-2 px-2.5 rounded-xl text-xs font-bold transition-all border text-center cursor-pointer ${
                    vipBenefitType === 'service_gift'
                      ? 'bg-amber-600 border-amber-600 text-white shadow-xs'
                      : 'bg-gray-50 hover:bg-gray-100 border-gray-200 text-gray-700'
                  }`}
                >
                  <Gift size={14} className="mx-auto mb-1" />
                  <span>Cortesia / Brinde</span>
                </button>
              </div>

              {/* Opções dinâmicas de acordo com o tipo */}
              {vipBenefitType === 'discount_percent' && (
                <div className="p-3 bg-gray-50 rounded-xl border border-gray-200 space-y-2">
                  <span className="text-[11px] font-semibold text-gray-600 block">Percentual de Desconto:</span>
                  <div className="grid grid-cols-4 gap-2">
                    {[5, 8, 10, 15].map(pct => (
                      <button
                        key={pct}
                        type="button"
                        onClick={() => setVipDiscountPercent(pct)}
                        className={`py-1.5 px-2 rounded-lg text-xs font-bold transition-all border cursor-pointer ${
                          vipDiscountPercent === pct
                            ? 'bg-amber-600 border-amber-600 text-white'
                            : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-100'
                        }`}
                      >
                        -{pct}%
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center justify-between pt-2 border-t border-gray-200 text-xs">
                    <span className="text-gray-600">Novo valor mensal com desconto:</span>
                    <strong className="text-emerald-700 font-black text-sm">
                      R$ {(selectedVipClient.monthlyFee * (1 - vipDiscountPercent / 100)).toFixed(2)}
                    </strong>
                  </div>

                  <label className="flex items-center gap-2 pt-1 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={applyDiscountToClientFee}
                      onChange={e => setApplyDiscountToClientFee(e.target.checked)}
                      className="rounded text-amber-600 focus:ring-amber-500 w-3.5 h-3.5 cursor-pointer"
                    />
                    <span className="text-[11px] text-gray-700 font-medium">
                      Atualizar automaticamente a mensalidade do cliente no sistema
                    </span>
                  </label>
                </div>
              )}

              {vipBenefitType === 'discount_fixed' && (
                <div className="p-3 bg-gray-50 rounded-xl border border-gray-200 space-y-2">
                  <span className="text-[11px] font-semibold text-gray-600 block">Valor Fixo de Desconto (R$):</span>
                  <div className="grid grid-cols-3 gap-2">
                    {[20, 30, 50].map(val => (
                      <button
                        key={val}
                        type="button"
                        onClick={() => setVipDiscountFixed(val)}
                        className={`py-1.5 px-2 rounded-lg text-xs font-bold transition-all border cursor-pointer ${
                          vipDiscountFixed === val
                            ? 'bg-amber-600 border-amber-600 text-white'
                            : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-100'
                        }`}
                      >
                        -R$ {val},00
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center justify-between pt-2 border-t border-gray-200 text-xs">
                    <span className="text-gray-600">Novo valor mensal com desconto:</span>
                    <strong className="text-emerald-700 font-black text-sm">
                      R$ {Math.max(0, selectedVipClient.monthlyFee - vipDiscountFixed).toFixed(2)}
                    </strong>
                  </div>

                  <label className="flex items-center gap-2 pt-1 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={applyDiscountToClientFee}
                      onChange={e => setApplyDiscountToClientFee(e.target.checked)}
                      className="rounded text-amber-600 focus:ring-amber-500 w-3.5 h-3.5 cursor-pointer"
                    />
                    <span className="text-[11px] text-gray-700 font-medium">
                      Atualizar automaticamente a mensalidade do cliente no sistema
                    </span>
                  </label>
                </div>
              )}

              {vipBenefitType === 'service_gift' && (
                <div className="p-3 bg-gray-50 rounded-xl border border-gray-200 space-y-2">
                  <span className="text-[11px] font-semibold text-gray-600 block">Selecione o Serviço ou Brinde de Cortesia:</span>
                  <div className="space-y-1.5">
                    {[
                      'Cristalização Total da Piscina de Cortesia',
                      'Polimento e Limpeza Química de Bordas de Cortesia',
                      'Análise Química Laboratorial Especial de Cortesia',
                      'Tratamento de Choque e Oxi-Ativo Gratuito'
                    ].map(gift => (
                      <label key={gift} className="flex items-center gap-2 p-2 rounded-lg bg-white border border-gray-200 hover:border-amber-300 text-xs cursor-pointer">
                        <input
                          type="radio"
                          name="vipGiftOption"
                          checked={vipServiceGiftName === gift}
                          onChange={() => setVipServiceGiftName(gift)}
                          className="text-amber-600 focus:ring-amber-500 w-3.5 h-3.5 cursor-pointer"
                        />
                        <span className="text-gray-800 font-medium">{gift}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Checkbox WhatsApp Notificação */}
            <div className="p-3.5 rounded-xl border border-emerald-200 bg-emerald-50/50 space-y-2 mb-4">
              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={sendVipWhatsapp}
                  onChange={e => setSendVipWhatsapp(e.target.checked)}
                  className="mt-0.5 rounded text-emerald-600 focus:ring-emerald-500 w-4 h-4 cursor-pointer"
                />
                <div>
                  <span className="font-bold text-xs text-emerald-950 flex items-center gap-1.5">
                    <MessageCircle size={15} className="text-emerald-700" />
                    Enviar Notificação de Reconhecimento no WhatsApp
                  </span>
                  <span className="text-[11px] text-emerald-800 block mt-0.5">
                    Comunica calorosamente a condição de Cliente VIP e detalha o benefício especial concedido.
                  </span>
                </div>
              </label>

              {sendVipWhatsapp && (
                <div className="pt-2 border-t border-emerald-200/70">
                  <span className="text-[10px] font-semibold text-emerald-900 block mb-1">
                    Prévia da mensagem VIP:
                  </span>
                  <div className="p-2.5 bg-white rounded-lg border border-emerald-300 text-[11px] text-gray-800 font-mono whitespace-pre-wrap leading-relaxed max-h-24 overflow-y-auto">
                    {`Olá ${selectedVipClient.name}! Tudo bem? 🏊‍♂️✨\n\nTemos a alegria de comunicar que você faz parte do seleto grupo de Clientes ${selectedVipClient.tierLabel} da RS Piscinas, com ${selectedVipClient.monthsActive} meses de parceria e pontualidade exemplar! 💎\n\nComo forma de reconhecimento e agradecimento pela sua fidelidade, concedemos a você o seguinte benefício especial:\n🎁 Benefício: ${getVipBenefitDescription(selectedVipClient)}\n\nAgradecemos imensamente pela preferência e por nos confiar a manutenção da sua piscina sempre cristalina! 💦🏊`}
                  </div>
                </div>
              )}
            </div>

            {/* Modal Actions */}
            <div className="flex justify-end gap-2.5 pt-2 border-t border-gray-100">
              <button
                onClick={() => setVipModalOpen(false)}
                disabled={isApplyingVipBenefit}
                className="px-4 py-2 text-gray-600 hover:bg-gray-100 rounded-xl transition-colors font-semibold text-xs cursor-pointer"
              >
                Cancelar
              </button>
              <button
                onClick={executeVipBenefit}
                disabled={isApplyingVipBenefit}
                className="px-5 py-2 bg-gradient-to-r from-amber-600 to-amber-700 hover:from-amber-500 hover:to-amber-600 text-white font-bold rounded-xl text-xs transition-all shadow-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {isApplyingVipBenefit ? (
                  <>
                    <RefreshCw size={14} className="animate-spin" />
                    <span>Concedendo...</span>
                  </>
                ) : sendVipWhatsapp ? (
                  <>
                    <Gift size={14} />
                    <span>Conceder Benefício & Notificar</span>
                  </>
                ) : (
                  <>
                    <Check size={14} />
                    <span>Conceder Benefício</span>
                  </>
                )}
              </button>
            </div>

          </div>
        </div>
      )}

      <NfseEmitPromptModal
        target={nfsePromptTarget}
        onClose={() => setNfsePromptTarget(null)}
      />

    </div>
  );
}
