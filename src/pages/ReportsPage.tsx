import React, { useState, useEffect, useMemo } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { expensesService, ExpenseItem } from '../lib/expensesService';
import { getPersistentBusinessData } from '../lib/persistentBusinessData';
import { extractVisitTiming, formatCleaningDuration } from '../lib/visitGeofenceService';
import { useNavigate } from 'react-router-dom';
import { 
  BarChart3, 
  Calendar, 
  TrendingUp, 
  TrendingDown, 
  DollarSign, 
  ArrowUpRight, 
  ArrowDownRight, 
  Receipt, 
  CheckCircle2, 
  AlertCircle, 
  AlertTriangle,
  Download, 
  Printer, 
  RefreshCw, 
  FileText, 
  Eye, 
  X,
  PieChart,
  Briefcase,
  Layers,
  Search,
  Filter,
  Share2,
  ExternalLink,
  MessageCircle,
  ArrowLeft,
  Users,
  Clock
} from 'lucide-react';

interface PaymentItem {
  id: string;
  client_id?: string;
  client_name?: string;
  amount: number;
  paid_date: string;
  due_date?: string;
  ref_month?: number;
  ref_year?: number;
  method?: string;
  type: 'mensalidade' | 'avulso';
  notes?: string;
}

function toLocalYMD(raw?: string | null): string {
  if (!raw) return '';
  const trimmed = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (!isNaN(parsed.getTime())) {
      const y = parsed.getFullYear();
      const m = String(parsed.getMonth() + 1).padStart(2, '0');
      const d = String(parsed.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
  }
  return trimmed.slice(0, 10);
}

function parseYMDToLocalMidnight(raw?: string | null): Date | null {
  const ymd = toLocalYMD(raw);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) return null;
  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);
  const d = new Date(year, month - 1, day);
  d.setHours(0, 0, 0, 0);
  return isNaN(d.getTime()) ? null : d;
}

function calculateNextDueDateHelper(currentDueDateStr: string, baseDueDay: number): string {
  const parts = currentDueDateStr.slice(0, 10).split('-').map(Number);
  let year = parts[0];
  let month = parts[1] + 1;
  if (month > 12) {
    month = 1;
    year += 1;
  }
  const lastDay = new Date(year, month, 0).getDate();
  const nextDay = Math.min(Math.max(1, baseDueDay || parts[2] || 1), lastDay);
  return `${year}-${String(month).padStart(2, '0')}-${String(nextDay).padStart(2, '0')}`;
}

function normalizeNameForMatch(name?: string | null): string {
  if (!name) return '';
  return String(name)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function parseJobPhoneDigits(phone?: string | null, description?: string | null): string {
  const direct = String(phone || '').replace(/\D/g, '');
  if (direct.length >= 8 && direct !== '00000000000') return direct;
  if (description && description.includes('Telefone:')) {
    const after = description.split('Telefone:')[1] || '';
    const part = after.split('Endereço:')[0]?.split('\n')[0] || '';
    const extracted = part.replace(/\D/g, '');
    if (extracted.length >= 8) return extracted;
  }
  return '';
}

function phonesMatchForReport(rawA?: string | null, rawB?: string | null): boolean {
  const a = String(rawA || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  const b = String(rawB || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  if (a.length < 8 || b.length < 8) return false;
  if (a === b) return true;
  if (a.slice(-8) !== b.slice(-8)) return false;
  const dddA = a.length >= 10 ? a.slice(0, 2) : '';
  const dddB = b.length >= 10 ? b.slice(0, 2) : '';
  if (dddA && dddB) return dddA === dddB;
  return true;
}

export default function ReportsPage() {
  const { userProfile, isAdmin, isManager } = useAuth();
  const navigate = useNavigate();

  const getEffectiveAdminId = () => {
    if (isAdmin && userProfile?.uid) return userProfile.uid;
    if (userProfile?.adminId) return userProfile.adminId;
    if (userProfile?.uid) return userProfile.uid;
    try {
      const cached = localStorage.getItem('cachedUserProfile');
      if (cached) {
        const parsed = JSON.parse(cached);
        return parsed.role === 'admin' ? parsed.uid : (parsed.adminId || parsed.uid);
      }
    } catch {}
    return '';
  };

  const targetAdminId = getEffectiveAdminId();

  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<'overview' | 'profitability' | 'delinquency' | 'revenues' | 'expenses'>('overview');
  const [selectedMonth, setSelectedMonth] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  });

  const [payments, setPayments] = useState<PaymentItem[]>([]);
  const [expenses, setExpenses] = useState<ExpenseItem[]>([]);
  const [allClients, setAllClients] = useState<any[]>([]);
  const [allVisits, setAllVisits] = useState<Array<{ id: string; client_id: string; date: string; time?: string; status?: string; location?: any }>>([]);
  const [adminPixInfo, setAdminPixInfo] = useState<{ pixKey: string; pixReceiverName: string }>({ pixKey: '', pixReceiverName: '' });

  // Filtros e ordenação das novas abas
  const [profitSortBy, setProfitSortBy] = useState<'lowest_profit' | 'highest_profit' | 'highest_revenue' | 'most_visits'>('lowest_profit');
  const [costAllocationMode, setCostAllocationMode] = useState<'per_client' | 'per_visit'>('per_client');
  const [customCostOverride, setCustomCostOverride] = useState<string>('');
  const [delinquencyFilter, setDelinquencyFilter] = useState<'overdue' | 'all_unpaid'>('overdue');

  // Search filter
  const [searchTerm, setSearchTerm] = useState('');

  // Preview Modal for Receipts
  const [previewImageUrl, setPreviewImageUrl] = useState<string | null>(null);

  // Modal de Impressão e Emissão do Relatório Oficial
  const [isPrintModalOpen, setIsPrintModalOpen] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  const loadReportData = async () => {
    const adminId = getEffectiveAdminId();
    if (!adminId) return;
    setLoading(true);

    try {
      const fetchAllPaginated = async (table: string, selectCols: string, maxPages = 10) => {
        const collected: any[] = [];
        const pageSize = 1000;
        for (let page = 0; page < maxPages; page++) {
          const from = page * pageSize;
          const to = from + pageSize - 1;
          const { data, error } = await supabase
            .from(table)
            .select(selectCols)
            .eq('admin_id', adminId)
            .range(from, to);
          if (error || !data || data.length === 0) break;
          collected.push(...data);
          if (data.length < pageSize) break;
        }
        return collected;
      };

      const [paymentsRows, clientsRes, jobsRows, loadedExpenses, visitsRows, bizPix] = await Promise.all([
        fetchAllPaginated('payments', '*', 10),
        supabase.from('clients').select('*').eq('admin_id', adminId),
        fetchAllPaginated('oneoffjobs', '*', 5),
        expensesService.getExpenses(adminId),
        fetchAllPaginated('visits', 'id, client_id, date, time, status, location', 10),
        getPersistentBusinessData(adminId).catch(() => ({ pixKey: '', pixReceiverName: '' }))
      ]);

      const clientsList: any[] = clientsRes.data || [];
      const clientMap = new Map<string, string>();
      const clientByNormalizedName = new Map<string, any>();

      setAllClients(clientsList);
      clientsList.forEach((c: any) => {
        clientMap.set(c.id, c.name);
        const normName = normalizeNameForMatch(c.name);
        if (normName && !clientByNormalizedName.has(normName)) {
          clientByNormalizedName.set(normName, c);
        }
      });

      const resolveClientIdForJob = (job: any): string | undefined => {
        if (job.client_id && clientMap.has(job.client_id)) {
          return String(job.client_id);
        }
        const jobPhone = parseJobPhoneDigits(job.client_phone, job.description);
        if (jobPhone) {
          const matchedByPhone = clientsList.find(
            (c) => phonesMatchForReport(c.phone, jobPhone) || phonesMatchForReport(c.local_phone, jobPhone)
          );
          if (matchedByPhone) return String(matchedByPhone.id);
        }
        const normJobName = normalizeNameForMatch(job.client_name || job.title);
        if (normJobName) {
          const matchedByName = clientByNormalizedName.get(normJobName);
          if (matchedByName) return String(matchedByName.id);
        }
        return job.client_id ? String(job.client_id) : undefined;
      };

      setAllVisits(visitsRows as any);

      setAdminPixInfo({
        pixKey: (bizPix?.pixKey || (userProfile?.whatsappSettings as any)?.pixKey || '').trim(),
        pixReceiverName: (bizPix?.pixReceiverName || (userProfile?.whatsappSettings as any)?.pixReceiverName || '').trim(),
      });

      setExpenses(loadedExpenses);

      // Monta lista de recebimentos (mensalidades + avulsos)
      const unifiedPayments: PaymentItem[] = [];

      paymentsRows.forEach((p: any) => {
        const st = String(p.status || '').toLowerCase();
        if (st === 'cancelado' || st === 'cancelled' || st === 'estornado') return;
        const paidDateYmd = toLocalYMD(p.paid_date || p.created_at);
        const dueDateYmd = toLocalYMD(p.due_date || p.previous_due_date);
        unifiedPayments.push({
          id: p.id || String(Math.random()),
          client_id: p.client_id ? String(p.client_id) : undefined,
          client_name: p.client_name || clientMap.get(p.client_id) || 'Cliente Cadastrado',
          amount: Number(p.amount) || 0,
          paid_date: paidDateYmd,
          due_date: dueDateYmd || undefined,
          ref_month: p.ref_month ? Number(p.ref_month) : undefined,
          ref_year: p.ref_year ? Number(p.ref_year) : undefined,
          method: p.method || p.payment_method || 'PIX',
          type: 'mensalidade',
          notes: p.notes || p.description
        });
      });

      jobsRows.forEach((job: any) => {
        if (
          String(job.client_name || '').startsWith('system_route_order') ||
          String(job.title || '').startsWith('system_route_order')
        ) {
          return;
        }
        const statusLower = String(job.status || '').toLowerCase();
        const payStatusLower = String(job.payment_status || '').toLowerCase();
        const isPaidOrCompleted =
          payStatusLower === 'paid' ||
          payStatusLower === 'pago' ||
          statusLower === 'completed' ||
          statusLower === 'concluido' ||
          statusLower === 'concluído' ||
          statusLower === 'pago';
        const amount = Number(job.price ?? job.total_price ?? 0);
        const jobDate = toLocalYMD(
          job.paid_at || job.completed_at || job.date || job.scheduled_date || job.updated_at || job.created_at
        );
        if (isPaidOrCompleted && amount > 0) {
          const matchedClientId = resolveClientIdForJob(job);
          unifiedPayments.push({
            id: `job_${job.id}`,
            client_id: matchedClientId,
            client_name:
              (matchedClientId ? clientMap.get(matchedClientId) : null) ||
              job.client_name ||
              job.title ||
              'Serviço Avulso',
            amount,
            paid_date: jobDate,
            method: job.payment_method || 'Avulso',
            type: 'avulso',
            notes: job.title || job.description || 'Serviço Avulso'
          });
        }
      });

      setPayments(unifiedPayments);
    } catch (err) {
      console.error('Erro ao carregar dados do relatório financeiro:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadReportData();
  }, [targetAdminId]);

  // Filtragem dos pagamentos do mês selecionado
  const monthPayments = useMemo(() => {
    return payments.filter(p => {
      if (!p.paid_date) return false;
      return p.paid_date.startsWith(selectedMonth);
    });
  }, [payments, selectedMonth]);

  // Filtragem das despesas do mês selecionado
  const monthExpenses = useMemo(() => {
    return expenses.filter(e => {
      const expDate = e.date || (e.created_at ? e.created_at.split('T')[0] : '');
      return expDate.startsWith(selectedMonth);
    });
  }, [expenses, selectedMonth]);

  // Totais do Mês Selecionado
  const totalRevenues = useMemo(() => {
    return monthPayments.reduce((acc, curr) => acc + curr.amount, 0);
  }, [monthPayments]);

  const totalMonthlyPlanRevenue = useMemo(() => {
    return monthPayments.filter(p => p.type === 'mensalidade').reduce((acc, curr) => acc + curr.amount, 0);
  }, [monthPayments]);

  const totalOneOffRevenue = useMemo(() => {
    return monthPayments.filter(p => p.type === 'avulso').reduce((acc, curr) => acc + curr.amount, 0);
  }, [monthPayments]);

  const totalMonthExpenses = useMemo(() => {
    return monthExpenses.reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0);
  }, [monthExpenses]);

  // Saldo Líquido Operacional
  const netBalance = totalRevenues - totalMonthExpenses;
  const isProfitable = netBalance >= 0;
  const profitMargin = totalRevenues > 0 ? ((netBalance / totalRevenues) * 100).toFixed(1) : '0';

  // Despesas agrupadas por Categoria
  const expensesByCategory = useMemo(() => {
    const map = new Map<string, number>();
    monthExpenses.forEach(exp => {
      const cat = exp.category || 'Geral';
      map.set(cat, (map.get(cat) || 0) + (Number(exp.amount) || 0));
    });

    const list = Array.from(map.entries()).map(([category, amount]) => ({
      category,
      amount,
      percentage: totalMonthExpenses > 0 ? (amount / totalMonthExpenses) * 100 : 0
    }));

    return list.sort((a, b) => b.amount - a.amount);
  }, [monthExpenses, totalMonthExpenses]);

  const currentMonthKey = useMemo(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }, []);

  // Função utilitária para verificar se um cliente estava ATIVO ou com CONTRATO VIGENTE em um determinado mês (YYYY-MM)
  const isClientActiveInMonth = (client: any, targetMonthKey: string) => {
    // 1. Data de criação/início: o cliente precisa já ter sido cadastrado até aquele mês
    const rawCreatedAt = client.created_at || client.start_date;
    if (rawCreatedAt) {
      const createdMonthKey = String(rawCreatedAt).substring(0, 7);
      if (createdMonthKey > targetMonthKey) {
        return false; // Não existia ainda nessa época
      }
    }

    // 2. Se o cliente efetuou pagamento no mês em questão:
    // Exemplo: o cliente pagou a mensalidade do mês e só depois foi inativado.
    // Como ele pagou no mês, o contrato dele estava vigente e recebido naquele período, devendo compor a meta!
    const hasPaymentInMonth = payments.some(
      p => p.client_id === client.id && p.paid_date && p.paid_date.startsWith(targetMonthKey)
    );
    if (hasPaymentInMonth) {
      return true;
    }

    // 3. Se o cliente NÃO pagou no mês consultado:
    const isCurrentlyInactive = client.active === false || client.status === 'inactive' || client.status === 'inativo';

    // Se a consulta for para o mês atual ou futuro e ele não pagou e está inativo hoje, não é ativo
    if (targetMonthKey >= currentMonthKey) {
      return !isCurrentlyInactive;
    }

    // Se a consulta for para um mês passado e ele não pagou no mês:
    if (isCurrentlyInactive) {
      const rawInact = client.inactivated_at;
      if (rawInact) {
        const inactMonthKey = String(rawInact).substring(0, 7);
        // Se a inativação ocorreu no próprio mês consultado ou antes dele e ele não pagou, NÃO era ativo
        if (inactMonthKey <= targetMonthKey) {
          return false;
        }
        // Se a inativação ocorreu somente em mês posterior e ainda não tinha sido inativado naquele mês, estava ativo
        return true;
      }
      // Se está inativo hoje e não há data de inativação registrada e não pagou no mês: não ativo
      return false;
    }

    // Cliente está ativo hoje e já havia sido cadastrado na época
    return true;
  };

  // Meta Contratual Dinâmica e Contagem de Clientes Ativos NA ÉPOCA (no mês selecionado)
  const monthContractStats = useMemo(() => {
    let count = 0;
    let totalTarget = 0;
    const countedClientIds = new Set<string>();

    allClients.forEach((client: any) => {
      if (!isClientActiveInMonth(client, selectedMonth)) {
        return;
      }

      countedClientIds.add(client.id);
      let price = Number(client.monthly_price ?? client.monthly_fee ?? 0);

      // Se o valor do contrato estiver zerado mas o cliente pagou mensalidade no mês, recupera pelo valor do pagamento
      if (price <= 0) {
        const pay = payments.find(
          p => p.client_id === client.id && p.paid_date && p.paid_date.startsWith(selectedMonth)
        );
        if (pay && pay.amount > 0) {
          price = pay.amount;
        }
      }

      count++;
      totalTarget += price;
    });

    // Garante que se houver algum pagamento de mensalidade de cliente no mês que não está no cadastro, também seja considerado
    payments.forEach(p => {
      if (p.paid_date && p.paid_date.startsWith(selectedMonth) && p.type === 'mensalidade') {
        if (p.client_id && !countedClientIds.has(p.client_id)) {
          countedClientIds.add(p.client_id);
          count++;
          totalTarget += p.amount;
        }
      }
    });

    return {
      activeCount: count,
      contractTarget: totalTarget
    };
  }, [allClients, payments, selectedMonth, currentMonthKey]);

  // Histórico comparativo dos últimos 6 meses com cálculo de meta histórica para cada mês
  const historyMonths = useMemo(() => {
    const months: { label: string; key: string; revenue: number; expense: number; balance: number; target: number; activeClients: number }[] = [];
    const [selYear, selMonth] = selectedMonth.split('-').map(Number);

    for (let i = 5; i >= 0; i--) {
      const d = new Date(selYear, selMonth - 1 - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const label = d.toLocaleString('pt-BR', { month: 'short', year: '2-digit' }).toUpperCase();

      const rev = payments
        .filter(p => p.paid_date && p.paid_date.startsWith(key))
        .reduce((sum, p) => sum + p.amount, 0);

      const exp = expenses
        .filter(e => {
          const dStr = e.date || (e.created_at ? e.created_at.split('T')[0] : '');
          return dStr && dStr.startsWith(key);
        })
        .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);

      let hCount = 0;
      let hTarget = 0;
      const hCountedIds = new Set<string>();

      allClients.forEach((client: any) => {
        if (!isClientActiveInMonth(client, key)) {
          return;
        }
        hCountedIds.add(client.id);
        let price = Number(client.monthly_price ?? client.monthly_fee ?? 0);
        if (price <= 0) {
          const pay = payments.find(p => p.client_id === client.id && p.paid_date && p.paid_date.startsWith(key));
          if (pay && pay.amount > 0) {
            price = pay.amount;
          }
        }
        hCount++;
        hTarget += price;
      });

      payments.forEach(p => {
        if (p.paid_date && p.paid_date.startsWith(key) && p.type === 'mensalidade') {
          if (p.client_id && !hCountedIds.has(p.client_id)) {
            hCountedIds.add(p.client_id);
            hCount++;
            hTarget += p.amount;
          }
        }
      });

      months.push({
        label,
        key,
        revenue: rev,
        expense: exp,
        balance: rev - exp,
        target: hTarget,
        activeClients: hCount
      });
    }

    return months;
  }, [payments, expenses, allClients, selectedMonth, currentMonthKey]);

  const formatCurrency = (val: number) => {
    return val.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  };

  const getMonthFormattedName = () => {
    try {
      const [year, month] = selectedMonth.split('-');
      const date = new Date(parseInt(year, 10), parseInt(month, 10) - 1, 1);
      return date.toLocaleString('pt-BR', { month: 'long', year: 'numeric' });
    } catch {
      return selectedMonth;
    }
  };

  // HTML Oficial de Impressão (A4 Executivo)
  const generatePrintableHtml = () => {
    const monthName = getMonthFormattedName().toUpperCase();
    const companyName = userProfile?.whatsappSettings?.companyName || "RS Piscinas";
    const userRoleLabel = userProfile?.role === 'admin' ? 'Administrador' : 'Gestor';
    
    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Relatório Financeiro - ${monthName} - ${companyName}</title>
  <style>
    @page { size: A4 portrait; margin: 12mm 15mm; }
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, Arial, sans-serif; color: #1e293b; margin: 0; padding: 16px; font-size: 11.5px; line-height: 1.4; background: #fff; }
    .header { border-bottom: 2.5px solid #0284c7; padding-bottom: 12px; margin-bottom: 18px; display: flex; justify-content: space-between; align-items: flex-start; }
    .title { font-size: 20px; font-weight: 900; color: #0f172a; margin: 0; text-transform: uppercase; letter-spacing: -0.5px; }
    .subtitle { font-size: 12px; color: #64748b; font-weight: bold; margin-top: 3px; }
    .meta-box { text-align: right; font-size: 11px; color: #475569; }
    .meta-box strong { color: #0f172a; }
    
    .cards-row { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 20px; }
    .card { border: 1.5px solid #cbd5e1; border-radius: 6px; padding: 10px; background: #f8fafc; }
    .card-label { font-size: 9.5px; text-transform: uppercase; font-weight: 800; color: #64748b; margin-bottom: 3px; }
    .card-value { font-size: 16px; font-weight: 900; }
    .c-green { color: #16a34a; }
    .c-red { color: #dc2626; }
    .c-blue { color: #0284c7; }
    .c-sub { font-size: 9.5px; color: #64748b; margin-top: 2px; }

    .section-title { font-size: 13px; font-weight: 900; color: #0f172a; margin: 18px 0 6px 0; border-bottom: 1.5px solid #e2e8f0; padding-bottom: 4px; display: flex; justify-content: space-between; align-items: center; }
    .section-badge { font-size: 10px; font-weight: bold; padding: 2px 6px; border-radius: 4px; background: #f1f5f9; color: #475569; }

    table { width: 100%; border-collapse: collapse; margin-bottom: 14px; font-size: 11px; }
    th { background: #f1f5f9; text-align: left; padding: 6px 8px; font-weight: 800; color: #1e293b; border-bottom: 1.5px solid #cbd5e1; font-size: 10px; text-transform: uppercase; }
    td { padding: 6px 8px; border-bottom: 1px solid #e2e8f0; color: #334155; }
    tr:nth-child(even) td { background: #f8fafc; }
    .text-right { text-align: right; }
    .text-center { text-align: center; }
    
    .cat-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 15px; }
    .cat-item { border: 1px solid #e2e8f0; border-radius: 4px; padding: 6px 8px; background: #fafafa; }
    .cat-name { font-size: 10px; font-weight: bold; color: #475569; }
    .cat-val { font-size: 12px; font-weight: 900; color: #dc2626; }

    .footer { margin-top: 30px; border-top: 1px solid #cbd5e1; padding-top: 10px; font-size: 10px; color: #94a3b8; display: flex; justify-content: space-between; }
    
    @media print {
      body { padding: 0; }
      .no-print { display: none !important; }
    }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1 class="title">${companyName}</h1>
      <div class="subtitle">DEMONSTRATIVO FINANCEIRO CONSOLIDADO · ${monthName}</div>
    </div>
    <div class="meta-box">
      <div><strong>Data de Emissão:</strong> ${new Date().toLocaleDateString('pt-BR')} às ${new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</div>
      <div><strong>Emitido por:</strong> ${userProfile?.name || 'Administração'} (${userRoleLabel})</div>
    </div>
  </div>

  <div class="cards-row">
    <div class="card">
      <div class="card-label">Total Recebido (Entradas)</div>
      <div class="card-value c-green">${formatCurrency(totalRevenues)}</div>
      <div class="c-sub">${monthPayments.length} pagamentos confirmados</div>
    </div>
    <div class="card">
      <div class="card-label">Total Despesas (Saídas)</div>
      <div class="card-value c-red">- ${formatCurrency(totalMonthExpenses)}</div>
      <div class="c-sub">${monthExpenses.length} comprovantes lançados</div>
    </div>
    <div class="card">
      <div class="card-label">Resultado Operacional</div>
      <div class="card-value ${isProfitable ? 'c-green' : 'c-red'}">${formatCurrency(netBalance)}</div>
      <div class="c-sub">Margem Líquida: ${profitMargin}%</div>
    </div>
    <div class="card">
      <div class="card-label">Meta da Época (${monthName})</div>
      <div class="card-value c-blue">${formatCurrency(monthContractStats.contractTarget)}</div>
      <div class="c-sub">${monthContractStats.activeCount} clientes ativos na época</div>
    </div>
  </div>

  <div class="section-title">
    <span>1. Entradas e Recebimentos (${monthPayments.length} lançamentos)</span>
    <span class="section-badge">Total: ${formatCurrency(totalRevenues)}</span>
  </div>
  <table>
    <thead>
      <tr>
        <th style="width: 15%;">Data Pagto</th>
        <th style="width: 45%;">Cliente</th>
        <th style="width: 20%;">Tipo / Forma</th>
        <th style="width: 20%;" class="text-right">Valor Recebido</th>
      </tr>
    </thead>
    <tbody>
      ${monthPayments.length === 0 ? '<tr><td colspan="4" class="text-center" style="padding:15px; color:#94a3b8;">Nenhum recebimento registrado neste mês.</td></tr>' : 
        monthPayments.map(p => `
          <tr>
            <td>${p.paid_date ? new Date(p.paid_date + 'T12:00:00').toLocaleDateString('pt-BR') : '-'}</td>
            <td><strong>${p.client_name || '-'}</strong></td>
            <td>${p.type === 'mensalidade' ? 'Mensalidade' : 'Serviço Avulso'} (${p.method || 'PIX'})</td>
            <td class="text-right c-green"><strong>+ ${formatCurrency(p.amount)}</strong></td>
          </tr>
        `).join('')
      }
    </tbody>
  </table>

  <div class="section-title">
    <span>2. Saídas e Despesas Operacionais (${monthExpenses.length} lançamentos)</span>
    <span class="section-badge">Total: - ${formatCurrency(totalMonthExpenses)}</span>
  </div>
  <table>
    <thead>
      <tr>
        <th style="width: 15%;">Data</th>
        <th style="width: 45%;">Descrição do Gasto</th>
        <th style="width: 20%;">Categoria</th>
        <th style="width: 20%;" class="text-right">Valor da Saída</th>
      </tr>
    </thead>
    <tbody>
      ${monthExpenses.length === 0 ? '<tr><td colspan="4" class="text-center" style="padding:15px; color:#94a3b8;">Nenhuma despesa cadastrada neste mês.</td></tr>' : 
        monthExpenses.map(e => `
          <tr>
            <td>${e.date ? new Date(e.date + 'T12:00:00').toLocaleDateString('pt-BR') : '-'}</td>
            <td><strong>${e.description}</strong></td>
            <td>${e.category || 'Geral'}</td>
            <td class="text-right c-red"><strong>- ${formatCurrency(Number(e.amount) || 0)}</strong></td>
          </tr>
        `).join('')
      }
    </tbody>
  </table>

  ${expensesByCategory.length > 0 ? `
    <div class="section-title">
      <span>3. Distribuição de Custos por Categoria</span>
    </div>
    <div class="cat-grid">
      ${expensesByCategory.map(c => `
        <div class="cat-item">
          <div class="cat-name">${c.category} (${c.percentage.toFixed(0)}%)</div>
          <div class="cat-val">${formatCurrency(c.amount)}</div>
        </div>
      `).join('')}
    </div>
  ` : ''}

  <div class="footer">
    <div><strong>${companyName}</strong> · Sistema de Gestão Empresarial</div>
    <div>Documento oficial impresso em ${new Date().toLocaleDateString('pt-BR')}</div>
  </div>
</body>
</html>`;
  };

  // Disparo de Impressão Direta (Compatível com Desktop e Mobile sem abrir páginas em branco)
  const executeDirectPrint = () => {
    try {
      const htmlContent = generatePrintableHtml();

      // Usa frame oculto para abrir a janela nativa de impressão/salvar PDF do sistema
      const existingFrame = document.getElementById('print-report-iframe');
      if (existingFrame) existingFrame.remove();

      const printFrame = document.createElement('iframe');
      printFrame.id = 'print-report-iframe';
      printFrame.style.position = 'fixed';
      printFrame.style.right = '0';
      printFrame.style.bottom = '0';
      printFrame.style.width = '0';
      printFrame.style.height = '0';
      printFrame.style.border = '0';
      printFrame.style.visibility = 'hidden';
      document.body.appendChild(printFrame);

      const frameDoc = printFrame.contentWindow?.document || printFrame.contentDocument;
      if (frameDoc) {
        frameDoc.open();
        frameDoc.write(htmlContent);
        frameDoc.close();

        setTimeout(() => {
          try {
            printFrame.contentWindow?.focus();
            printFrame.contentWindow?.print();
          } catch (e) {
            console.warn('Iframe print bloqueado por sandbox, executando window.print:', e);
            window.print();
          }
          setTimeout(() => {
            try {
              document.body.removeChild(printFrame);
            } catch {}
          }, 30000);
        }, 400);
      } else {
        window.print();
      }
    } catch (err) {
      console.warn('Fallback para window.print:', err);
      window.print();
    }
  };

  // Download do arquivo HTML do relatório (Sem cancelamento prematuro de blob)
  const handleDownloadPrintHtml = () => {
    try {
      const htmlContent = generatePrintableHtml();
      const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', `Relatorio_Financeiro_${selectedMonth}.html`);
      document.body.appendChild(link);
      link.click();
      showToast('Download do relatório iniciado com sucesso!');
      setTimeout(() => {
        try {
          document.body.removeChild(link);
          URL.revokeObjectURL(url);
        } catch {}
      }, 30000);
    } catch (err) {
      console.error('Erro ao baixar relatório:', err);
      alert('Não foi possível iniciar o download. Tente novamente.');
    }
  };

  // Compartilhar Resumo Formatado no WhatsApp
  const handleShareWhatsApp = () => {
    const monthName = getMonthFormattedName().toUpperCase();
    const company = userProfile?.whatsappSettings?.companyName || "RS Piscinas";
    
    const message = `📊 *${company} - RELATÓRIO FINANCEIRO (${monthName})*\n\n` +
      `💰 *Total Recebido (Entradas):* ${formatCurrency(totalRevenues)}\n` +
      `   • Mensalidades: ${formatCurrency(totalMonthlyPlanRevenue)}\n` +
      `   • Serviços Avulsos: ${formatCurrency(totalOneOffRevenue)}\n\n` +
      `🔻 *Total Despesas (Saídas):* - ${formatCurrency(totalMonthExpenses)} (${monthExpenses.length} lançamentos)\n\n` +
      `📈 *Resultado Líquido:* ${formatCurrency(netBalance)} (${isProfitable ? 'Lucro' : 'Déficit'} - Margem: ${profitMargin}%)\n\n` +
      `🎯 *Meta Contratual da Época:* ${formatCurrency(monthContractStats.contractTarget)} (${monthContractStats.activeCount} clientes ativos em ${monthName})\n\n` +
      `📅 _Emitido em ${new Date().toLocaleDateString('pt-BR')} via Sistema de Gestão RS Piscinas_`;

    const encoded = encodeURIComponent(message);
    window.open(`https://api.whatsapp.com/send?text=${encoded}`, '_blank');
  };

  const handlePrint = () => {
    setIsPrintModalOpen(true);
  };

  const handleExportCSV = () => {
    try {
      const rows = [
        ['Tipo', 'Data', 'Identificador / Descricao', 'Categoria / Metodo', 'Valor (R$)']
      ];

      monthPayments.forEach(p => {
        rows.push(['RECEITA', p.paid_date, `"${(p.client_name || '').replace(/"/g, '""')}"`, `"${p.type === 'mensalidade' ? 'Mensalidade' : 'Serviço Avulso'}"`, String(p.amount.toFixed(2))]);
      });

      monthExpenses.forEach(e => {
        rows.push(['DESPESA', e.date || '', `"${(e.description || '').replace(/"/g, '""')}"`, `"${e.category || 'Geral'}"`, `-${Number(e.amount).toFixed(2)}`]);
      });

      const csvContent = "data:text/csv;charset=utf-8," + encodeURIComponent(rows.map(e => e.join(";")).join("\n"));
      const link = document.createElement("a");
      link.setAttribute("href", csvContent);
      link.setAttribute("download", `relatorio_financeiro_${selectedMonth}.csv`);
      document.body.appendChild(link);
      link.click();
      showToast('Planilha CSV exportada com sucesso!');
      setTimeout(() => {
        try {
          document.body.removeChild(link);
        } catch {}
      }, 5000);
    } catch (err) {
      console.error('Erro ao exportar CSV:', err);
    }
  };

  // Filtragem de busca nas abas de receitas e despesas
  const searchFilteredPayments = useMemo(() => {
    if (!searchTerm.trim()) return monthPayments;
    const term = searchTerm.toLowerCase();
    return monthPayments.filter(p => 
      p.client_name?.toLowerCase().includes(term) ||
      p.method?.toLowerCase().includes(term) ||
      p.amount.toString().includes(term)
    );
  }, [monthPayments, searchTerm]);

  const searchFilteredExpenses = useMemo(() => {
    if (!searchTerm.trim()) return monthExpenses;
    const term = searchTerm.toLowerCase();
    return monthExpenses.filter(e => 
      e.description?.toLowerCase().includes(term) ||
      e.category?.toLowerCase().includes(term) ||
      e.amount?.toString().includes(term)
    );
  }, [monthExpenses, searchTerm]);

  // --- LUCRO LÍQUIDO POR CLIENTE (no mês selecionado) ---
  const clientProfitabilityData = useMemo(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const visitsByClient = new Map<string, number>();
    const durationStatsByClient = new Map<string, { totalMin: number; count: number }>();
    let totalMonthVisits = 0;

    allVisits.forEach((v) => {
      if (!v.client_id) return;
      if (v.status === 'cancelada') return;
      // RoutesPage salva a data da rota (YYYY-MM-DD) em v.time e o timestamp em v.date
      const visitYmd = v.time && /^\d{4}-\d{2}-\d{2}$/.test(String(v.time).trim())
        ? String(v.time).trim()
        : toLocalYMD(v.date);
      if (!visitYmd || visitYmd.slice(0, 7) !== selectedMonth) return;
      const cid = String(v.client_id);
      visitsByClient.set(cid, (visitsByClient.get(cid) || 0) + 1);
      totalMonthVisits += 1;

      const timing = extractVisitTiming(v.location);
      if (timing) {
        const cur = durationStatsByClient.get(cid) || { totalMin: 0, count: 0 };
        cur.totalMin += timing.durationMinutes;
        cur.count += 1;
        durationStatsByClient.set(cid, cur);
      }
    });

    const activeClientsInMonth = allClients.filter((c) => isClientActiveInMonth(c, selectedMonth));
    const parsedCustomCost = parseFloat(customCostOverride.replace(',', '.'));
    const useCustomCost = Number.isFinite(parsedCustomCost) && parsedCustomCost > 0;
    const autoCostPerClient =
      activeClientsInMonth.length > 0 ? totalMonthExpenses / activeClientsInMonth.length : 0;
    const autoCostPerVisit = totalMonthVisits > 0 ? totalMonthExpenses / totalMonthVisits : 0;

    const rows = activeClientsInMonth.map((client) => {
      const clientIdStr = String(client.id);
      const clientMonthPayments = monthPayments.filter((p) => String(p.client_id || '') === clientIdStr);
      const monthlyPaymentsList = clientMonthPayments.filter((p) => p.type === 'mensalidade');
      const oneOffPaymentsList = clientMonthPayments.filter((p) => p.type === 'avulso');

      const monthlyRevenue = monthlyPaymentsList.reduce((sum, p) => sum + p.amount, 0);
      const oneOffRevenue = oneOffPaymentsList.reduce((sum, p) => sum + p.amount, 0);
      const totalReceived = monthlyRevenue + oneOffRevenue;
      const monthlyPaymentsCount = monthlyPaymentsList.length;
      const oneOffCount = oneOffPaymentsList.length;

      const monthlyFee = Number(client.monthly_price ?? client.monthly_fee ?? 0);
      const visitsCount = visitsByClient.get(clientIdStr) || 0;
      const durStat = durationStatsByClient.get(clientIdStr);
      const avgCleaningMinutes = durStat && durStat.count > 0 ? Math.round(durStat.totalMin / durStat.count) : null;
      const poolCount = Math.max(1, Number(client.pool_count || 1));

      const allocatedCost =
        costAllocationMode === 'per_client'
          ? useCustomCost
            ? parsedCustomCost
            : autoCostPerClient
          : useCustomCost
          ? visitsCount * parsedCustomCost
          : totalMonthVisits > 0
          ? visitsCount * autoCostPerVisit
          : autoCostPerClient;

      const netProfit = totalReceived - allocatedCost;
      const marginPct = totalReceived > 0 ? (netProfit / totalReceived) * 100 : allocatedCost > 0 ? -100 : 0;

      // Situação real do vencimento do cliente (respeitando due_date real)
      const actualDueObj = parseYMDToLocalMidnight(client.due_date);
      const actualDueMonth = actualDueObj ? toLocalYMD(client.due_date).slice(0, 7) : '';
      let paymentStatus: 'paid' | 'upcoming' | 'overdue' = 'upcoming';
      if (
        monthlyRevenue > 0 ||
        (actualDueMonth && actualDueMonth > selectedMonth) ||
        (monthlyFee <= 0 && totalReceived > 0)
      ) {
        paymentStatus = 'paid';
      } else if (actualDueObj && actualDueObj.getTime() < today.getTime()) {
        paymentStatus = 'overdue';
      } else {
        paymentStatus = 'upcoming';
      }

      return {
        id: clientIdStr,
        name: String(client.name || 'Cliente'),
        phone: String(client.phone || ''),
        poolCount,
        monthlyFee,
        monthlyRevenue,
        monthlyPaymentsCount,
        oneOffRevenue,
        oneOffCount,
        totalReceived,
        visitsCount,
        avgCleaningMinutes,
        allocatedCost,
        netProfit,
        marginPct,
        paymentStatus,
      };
    });

    const totalNet = rows.reduce((s, r) => s + r.netProfit, 0);
    const profitableCount = rows.filter((r) => r.netProfit > 0).length;
    const alertCount = rows.filter((r) => r.netProfit <= 0).length;
    const avgNet = rows.length > 0 ? totalNet / rows.length : 0;

    const filtered = rows.filter((r) => {
      if (!searchTerm.trim()) return true;
      return r.name.toLowerCase().includes(searchTerm.toLowerCase());
    });

    filtered.sort((a, b) => {
      if (profitSortBy === 'lowest_profit') return a.netProfit - b.netProfit;
      if (profitSortBy === 'highest_profit') return b.netProfit - a.netProfit;
      if (profitSortBy === 'highest_revenue') return b.totalReceived - a.totalReceived;
      return b.visitsCount - a.visitsCount;
    });

    return {
      rows: filtered,
      totalClients: rows.length,
      totalMonthVisits,
      autoCostPerClient,
      autoCostPerVisit,
      effectiveCostUnit:
        costAllocationMode === 'per_client'
          ? useCustomCost
            ? parsedCustomCost
            : autoCostPerClient
          : useCustomCost
          ? parsedCustomCost
          : autoCostPerVisit,
      totalNet,
      avgNet,
      profitableCount,
      alertCount,
    };
  }, [
    allClients,
    allVisits,
    monthPayments,
    totalMonthExpenses,
    selectedMonth,
    costAllocationMode,
    customCostOverride,
    profitSortBy,
    searchTerm,
    currentMonthKey
  ]);

  // --- FILA DE INADIMPLENTES (respeitando rigorosamente client.due_date real vs hoje) ---
  const delinquencyData = useMemo(() => {
    const [selYear, selMonth] = selectedMonth.split('-').map(Number);
    const daysInSelectedMonth = new Date(selYear, selMonth, 0).getDate();
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Mapeia clientes que quitaram a competência do mês selecionado (por ref_month/ref_year, payment.due_date ou paid_date)
    const settledForPastMonthIds = new Set<string>();
    payments.forEach((p) => {
      if (p.type !== 'mensalidade' || !p.client_id) return;
      const cid = String(p.client_id);
      if (p.due_date && p.due_date.startsWith(selectedMonth)) {
        settledForPastMonthIds.add(cid);
      } else if (p.ref_year === selYear && p.ref_month === selMonth) {
        settledForPastMonthIds.add(cid);
      } else if (p.paid_date && p.paid_date.startsWith(selectedMonth)) {
        settledForPastMonthIds.add(cid);
      }
    });

    const unpaidRows: Array<{
      id: string;
      name: string;
      phone: string;
      amount: number;
      dueDateStr: string;
      daysOverdue: number;
      overdueInstallments: number;
      severity: 'critical' | 'warning' | 'recent' | 'upcoming';
    }> = [];

    allClients.forEach((client) => {
      if (!isClientActiveInMonth(client, selectedMonth)) return;
      const monthlyFee = Number(client.monthly_price ?? client.monthly_fee ?? 0);
      const extraAmount = Number(client.extra_amount || 0);
      if (monthlyFee <= 0) return;

      const clientIdStr = String(client.id);
      const actualDueObj = parseYMDToLocalMidnight(client.due_date);
      const actualDueYmd = actualDueObj ? toLocalYMD(client.due_date) : '';
      const actualDueMonth = actualDueYmd ? actualDueYmd.slice(0, 7) : '';

      // Se a próxima data de vencimento do cliente já está em mês POSTERIOR ao mês selecionado,
      // ele já quitou (ou ainda não iniciou cobrança neste mês) — nunca está em atraso nem em aberto!
      if (actualDueMonth && actualDueMonth > selectedMonth) {
        return;
      }

      if (selectedMonth >= currentMonthKey) {
        // Mês atual ou futuro: a fonte oficial de vencimento é client.due_date (igual ao Billing/Dashboard)
        if (!actualDueObj || !actualDueYmd) return;

        const diffDays = Math.round((today.getTime() - actualDueObj.getTime()) / (1000 * 60 * 60 * 24));
        const [dY, dM, dD] = actualDueYmd.split('-').map(Number);
        const dueDateStr = `${String(dD).padStart(2, '0')}/${String(dM).padStart(2, '0')}/${dY}`;

        let overdueInstallments = 0;
        if (diffDays > 0) {
          // Conta quantas parcelas mensais já venceram até ontem (mesma regra do Billing)
          const baseDay = Number(client.base_due_day || dD || 1);
          let cursorStr = actualDueYmd;
          for (let iter = 0; iter < 24; iter++) {
            const cursorObj = parseYMDToLocalMidnight(cursorStr);
            if (!cursorObj || cursorObj.getTime() >= today.getTime()) break;
            overdueInstallments++;
            cursorStr = calculateNextDueDateHelper(cursorStr, baseDay);
          }
          overdueInstallments = Math.max(1, overdueInstallments);
        }

        const totalAmount =
          diffDays > 0
            ? monthlyFee * overdueInstallments + extraAmount
            : monthlyFee + extraAmount;

        const severity: 'critical' | 'warning' | 'recent' | 'upcoming' =
          diffDays >= 15
            ? 'critical'
            : diffDays >= 5
            ? 'warning'
            : diffDays >= 1
            ? 'recent'
            : 'upcoming';

        unpaidRows.push({
          id: clientIdStr,
          name: String(client.name || 'Cliente'),
          phone: String(client.phone || ''),
          amount: totalAmount,
          dueDateStr,
          daysOverdue: diffDays,
          overdueInstallments,
          severity,
        });
      } else {
        // Mês passado: se já houve pagamento para esta competência ou o due_date avançou, está quitado
        if (settledForPastMonthIds.has(clientIdStr)) return;

        let dueDateObj: Date | null = null;
        if (actualDueObj && actualDueMonth === selectedMonth) {
          dueDateObj = actualDueObj;
        } else {
          const baseDay =
            Number(client.base_due_day || client.due_day || 0) ||
            (actualDueYmd ? parseInt(actualDueYmd.split('-')[2], 10) : 0) ||
            10;
          const clampedDay = Math.min(Math.max(1, baseDay), daysInSelectedMonth);
          dueDateObj = new Date(selYear, selMonth - 1, clampedDay);
          dueDateObj.setHours(0, 0, 0, 0);
        }

        const diffDays = Math.round((today.getTime() - dueDateObj.getTime()) / (1000 * 60 * 60 * 24));
        const dueDateStr = `${String(dueDateObj.getDate()).padStart(2, '0')}/${String(dueDateObj.getMonth() + 1).padStart(2, '0')}/${dueDateObj.getFullYear()}`;
        const severity: 'critical' | 'warning' | 'recent' | 'upcoming' =
          diffDays >= 15
            ? 'critical'
            : diffDays >= 5
            ? 'warning'
            : diffDays >= 1
            ? 'recent'
            : 'upcoming';

        unpaidRows.push({
          id: clientIdStr,
          name: String(client.name || 'Cliente'),
          phone: String(client.phone || ''),
          amount: monthlyFee,
          dueDateStr,
          daysOverdue: diffDays,
          overdueInstallments: diffDays > 0 ? 1 : 0,
          severity,
        });
      }
    });

    const overdueOnly = unpaidRows.filter((r) => r.daysOverdue > 0);
    const totalOverdueAmount = overdueOnly.reduce((s, r) => s + r.amount, 0);
    const totalUnpaidAmount = unpaidRows.reduce((s, r) => s + r.amount, 0);
    const maxOverdueDays = overdueOnly.reduce((max, r) => Math.max(max, r.daysOverdue), 0);
    const delinquencyRate =
      monthContractStats.contractTarget > 0
        ? (totalOverdueAmount / monthContractStats.contractTarget) * 100
        : 0;

    const baseList = delinquencyFilter === 'overdue' ? overdueOnly : unpaidRows;
    const filtered = baseList
      .filter((r) => {
        if (!searchTerm.trim()) return true;
        const q = searchTerm.toLowerCase();
        return r.name.toLowerCase().includes(q) || r.phone.includes(q);
      })
      .sort((a, b) => b.daysOverdue - a.daysOverdue || b.amount - a.amount);

    return {
      rows: filtered,
      overdueCount: overdueOnly.length,
      unpaidCount: unpaidRows.length,
      totalOverdueAmount,
      totalUnpaidAmount,
      maxOverdueDays,
      delinquencyRate,
    };
  }, [allClients, payments, selectedMonth, monthContractStats.contractTarget, delinquencyFilter, searchTerm, currentMonthKey]);

  const handleQuickChargeWhatsApp = (row: { name: string; phone: string; amount: number; dueDateStr: string; daysOverdue: number }) => {
    const cleanPhone = (row.phone || '').replace(/\D/g, '');
    const companyName = (userProfile?.whatsappSettings as any)?.companyName || 'nossa equipe';
    const monthLabel = getMonthFormattedName();
    let msg =
      `Olá ${row.name.split(' ')[0]}, tudo bem?\n\n` +
      `Passando para lembrar sobre a mensalidade de *${monthLabel}* (${companyName}), com vencimento em *${row.dueDateStr}* no valor de *${formatCurrency(row.amount)}*.`;
    if (adminPixInfo.pixKey) {
      msg += `\n\nChave PIX: ${adminPixInfo.pixKey}`;
      if (adminPixInfo.pixReceiverName) {
        msg += `\nFavorecido: ${adminPixInfo.pixReceiverName}`;
      }
    }
    msg += `\n\nCaso já tenha realizado o pagamento, por favor desconsidere esta mensagem e nos envie o comprovante. Obrigado!`;

    const encoded = encodeURIComponent(msg);
    if (cleanPhone) {
      const full = cleanPhone.length <= 11 ? `55${cleanPhone}` : cleanPhone;
      window.open(`https://api.whatsapp.com/send?phone=${full}&text=${encoded}`, '_blank', 'noopener,noreferrer');
    } else {
      window.open(`https://api.whatsapp.com/send?text=${encoded}`, '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-4 sm:space-y-6 pb-24 overflow-x-hidden animate-in fade-in duration-300">
      
      {/* Toast Feedback */}
      {toastMessage && (
        <div className="fixed top-4 right-4 z-[110] bg-[#2E0B5C] text-white px-4 py-2.5 rounded-xl shadow-2xl border border-white/15 text-xs font-bold flex items-center gap-2 animate-in fade-in slide-in-from-top-2">
          <CheckCircle2 size={16} className="text-emerald-400" />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Header */}
      <div className="rs-card overflow-hidden">
        <div className="h-1.5 bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />
        <div className="p-5 sm:p-6 flex flex-col gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shadow-xs shrink-0">
              <BarChart3 size={22} />
            </div>
            <div>
              <h1 className="text-xl sm:text-2xl font-bold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight">
                Relatório Financeiro Mensal
              </h1>
              <p className="text-xs sm:text-sm text-[#6B6782] dark:text-[#A89EC0] mt-0.5">
                Consulte receitas recebidas, despesas lançadas e o resultado operacional consolidado.
              </p>
            </div>
          </div>

          {/* Linha de Controles Mobile-First */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5 pt-2 border-t border-[#EFEBF7] dark:border-[#2E2348]">
            {/* Seletor de Mês e Atualizar */}
            <div className="flex items-center gap-2 w-full sm:w-auto">
              <div className="flex-1 sm:flex-none flex items-center gap-2 bg-[#FAF9FC] dark:bg-[#1E1631] px-3 py-2 rounded-lg border border-[#DDD6EB] dark:border-[#342754]">
                <Calendar size={16} className="text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
                <input 
                  type="month" 
                  value={selectedMonth}
                  onChange={(e) => setSelectedMonth(e.target.value)}
                  className="text-xs sm:text-sm font-bold text-[#1E1B2E] dark:text-[#F4F1FA] bg-transparent focus:outline-none w-full cursor-pointer"
                />
              </div>

              <button
                onClick={loadReportData}
                disabled={loading}
                className="p-2.5 bg-white dark:bg-[#1E1631] border border-[#D8D0E8] dark:border-[#342754] hover:bg-[#F5F0FF] dark:hover:bg-[#2A1D47] text-[#5B21B6] dark:text-[#D8B4FE] rounded-lg transition-colors cursor-pointer shrink-0"
                title="Atualizar dados do relatório"
              >
                <RefreshCw size={17} className={loading ? "animate-spin text-[#6B21A8] dark:text-[#C084FC]" : ""} />
              </button>
            </div>

            {/* Botões de Ação Principais com Alinhamento Perfeito no Celular */}
            <div className="grid grid-cols-3 sm:flex items-center gap-2 w-full sm:w-auto">
              <button
                onClick={handlePrint}
                className="flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-[#6B21A8] hover:bg-[#581C87] text-white font-semibold text-xs rounded-lg shadow-xs transition-colors cursor-pointer"
                title="Abrir prévia e imprimir relatório"
              >
                <Printer size={15} />
                <span>Imprimir</span>
              </button>

              <button
                onClick={handleShareWhatsApp}
                className="flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs rounded-lg shadow-xs transition-colors cursor-pointer"
                title="Compartilhar resumo financeiro no WhatsApp"
              >
                <MessageCircle size={15} />
                <span>WhatsApp</span>
              </button>

              <button
                onClick={handleExportCSV}
                className="flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-white dark:bg-[#1E1631] hover:bg-[#F5F0FF] dark:hover:bg-[#2A1D47] border border-[#D8D0E8] dark:border-[#342754] text-[#5B21B6] dark:text-[#D8B4FE] font-semibold text-xs rounded-lg transition-colors cursor-pointer"
                title="Exportar planilha CSV"
              >
                <Download size={15} />
                <span>CSV</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* CARDS PRINCIPAIS: RESUMO EXECUTIVO DO MÊS */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        {/* Total Recebido */}
        <div className="rs-card rs-card-interactive p-4 sm:p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs font-bold uppercase tracking-wider text-[#6B6782] dark:text-[#A89EC0]">Total Recebido</span>
            <span className="p-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">
              <ArrowUpRight size={16} />
            </span>
          </div>
          <div>
            <p className="text-2xl sm:text-3xl font-black text-emerald-600 dark:text-emerald-400 tracking-tight tabular-nums">
              {formatCurrency(totalRevenues)}
            </p>
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between text-[11px] text-[#6B6782] dark:text-[#A89EC0] font-medium mt-1 tabular-nums">
              <span>Mensalidades: {formatCurrency(totalMonthlyPlanRevenue)}</span>
              <span>Avulsos: {formatCurrency(totalOneOffRevenue)}</span>
            </div>
          </div>
        </div>

        {/* Total Despesas */}
        <div className="rs-card rs-card-interactive p-4 sm:p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs font-bold uppercase tracking-wider text-[#6B6782] dark:text-[#A89EC0]">Total Despesas</span>
            <span className="p-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-800">
              <ArrowDownRight size={16} />
            </span>
          </div>
          <div>
            <p className="text-2xl sm:text-3xl font-black text-rose-600 dark:text-rose-400 tracking-tight tabular-nums">
              - {formatCurrency(totalMonthExpenses)}
            </p>
            <p className="text-[11px] text-[#6B6782] dark:text-[#A89EC0] font-medium mt-1">
              {monthExpenses.length} lançamento{monthExpenses.length !== 1 ? 's' : ''} registrado{monthExpenses.length !== 1 ? 's' : ''}
            </p>
          </div>
        </div>

        {/* Saldo Líquido Operacional */}
        <div className={`rs-card rs-card-interactive p-4 sm:p-5 flex flex-col justify-between ${
          isProfitable 
            ? 'border-emerald-300 dark:border-emerald-800' 
            : 'border-rose-300 dark:border-rose-800'
        }`}>
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs font-bold uppercase tracking-wider text-[#6B6782] dark:text-[#A89EC0]">Resultado Líquido</span>
            <span className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${
              isProfitable ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'
            }`}>
              {isProfitable ? 'Lucro' : 'Déficit'}
            </span>
          </div>
          <div>
            <p className={`text-2xl sm:text-3xl font-black tracking-tight tabular-nums ${
              isProfitable ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'
            }`}>
              {formatCurrency(netBalance)}
            </p>
            <p className="text-[11px] text-[#6B6782] dark:text-[#A89EC0] font-semibold mt-1 tabular-nums">
              Margem Líquida: <strong className={isProfitable ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'}>{profitMargin}%</strong>
            </p>
          </div>
        </div>

        {/* Meta / Carteira Ativa da Época Selecionada */}
        <div className="rs-card rs-card-interactive p-4 sm:p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs font-bold uppercase tracking-wider text-[#6B6782] dark:text-[#A89EC0]">Meta da Época</span>
            <span className="p-2 rounded-full bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#6B21A8] dark:text-[#D8B4FE]">
              <DollarSign size={16} />
            </span>
          </div>
          <div>
            <p className="text-2xl sm:text-3xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight tabular-nums">
              {formatCurrency(monthContractStats.contractTarget)}
            </p>
            <p className="text-[11px] text-[#6B6782] dark:text-[#A89EC0] font-medium mt-1">
              {monthContractStats.activeCount} clientes ativos na época ({getMonthFormattedName()})
            </p>
          </div>
        </div>
      </div>

      {/* NAVEGAÇÃO POR ABAS 100% RESPONSIVA */}
      <div className="bg-[#EFEBF7] p-1 rounded-xl border border-[#E6E2F0] grid grid-cols-2 sm:grid-cols-5 gap-1 w-full">
        <button
          onClick={() => setActiveTab('overview')}
          className={`py-2 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1 cursor-pointer truncate ${
            activeTab === 'overview'
              ? 'bg-[#6B21A8] text-white shadow-xs'
              : 'text-[#6B6782] hover:text-[#1E1B2E] hover:bg-white/60'
          }`}
        >
          <PieChart size={14} className={activeTab === 'overview' ? 'text-white' : 'text-[#6B6782]'} />
          <span className="truncate">Visão Geral</span>
        </button>

        <button
          onClick={() => setActiveTab('profitability')}
          className={`py-2 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1 cursor-pointer truncate ${
            activeTab === 'profitability'
              ? 'bg-[#6B21A8] text-white shadow-xs'
              : 'text-[#6B6782] hover:text-[#1E1B2E] hover:bg-white/60'
          }`}
        >
          <Users size={14} className={activeTab === 'profitability' ? 'text-white' : 'text-[#6B21A8]'} />
          <span className="truncate">Lucro / Cliente</span>
        </button>

        <button
          onClick={() => setActiveTab('delinquency')}
          className={`py-2 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1 cursor-pointer truncate ${
            activeTab === 'delinquency'
              ? 'bg-rose-600 text-white shadow-xs'
              : 'text-[#6B6782] hover:text-[#1E1B2E] hover:bg-white/60'
          }`}
        >
          <AlertTriangle size={14} className={activeTab === 'delinquency' ? 'text-white' : 'text-rose-600'} />
          <span className="truncate">
            Inadimplentes{delinquencyData.overdueCount > 0 ? ` (${delinquencyData.overdueCount})` : ''}
          </span>
        </button>

        <button
          onClick={() => setActiveTab('revenues')}
          className={`py-2 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1 cursor-pointer truncate ${
            activeTab === 'revenues'
              ? 'bg-[#6B21A8] text-white shadow-xs'
              : 'text-[#6B6782] hover:text-[#1E1B2E] hover:bg-white/60'
          }`}
        >
          <ArrowUpRight size={14} className={activeTab === 'revenues' ? 'text-white' : 'text-emerald-600'} />
          <span className="truncate">Receitas ({monthPayments.length})</span>
        </button>

        <button
          onClick={() => setActiveTab('expenses')}
          className={`col-span-2 sm:col-span-1 py-2 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1 cursor-pointer truncate ${
            activeTab === 'expenses'
              ? 'bg-[#6B21A8] text-white shadow-xs'
              : 'text-[#6B6782] hover:text-[#1E1B2E] hover:bg-white/60'
          }`}
        >
          <Receipt size={14} className={activeTab === 'expenses' ? 'text-white' : 'text-rose-600'} />
          <span className="truncate">Despesas ({monthExpenses.length})</span>
        </button>
      </div>

      {/* CONTEÚDO DAS ABAS */}

      {/* ABA 1: VISÃO GERAL & GRÁFICO COMPARATIVO */}
      {activeTab === 'overview' && (
        <div className="space-y-4 sm:space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 sm:gap-6">
            {/* Gráfico / Tabela Comparativa dos Últimos 6 Meses */}
            <div className="lg:col-span-8 bg-white border border-[#E6E2F0] rounded-2xl p-4 sm:p-6 shadow-[0_1px_3px_rgba(46,11,92,0.05)]">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
                <div>
                  <h3 className="text-base font-bold text-[#1E1B2E]">Evolução: Receitas vs Despesas</h3>
                  <p className="text-xs text-[#6B6782] font-medium">Comparativo mensal dos últimos 6 meses</p>
                </div>
                <div className="flex items-center gap-3 text-xs font-semibold">
                  <span className="flex items-center gap-1.5 text-emerald-700">
                    <span className="w-2.5 h-2.5 rounded-full bg-emerald-500" />
                    Receitas
                  </span>
                  <span className="flex items-center gap-1.5 text-rose-700">
                    <span className="w-2.5 h-2.5 rounded-full bg-rose-500" />
                    Despesas
                  </span>
                </div>
              </div>

              {/* Tabela Comparativa com Rolagem Suave */}
              <div className="overflow-x-auto rounded-xl border border-[#EFEBF7]">
                <table className="w-full text-left text-xs sm:text-sm">
                  <thead className="bg-[#FAF9FC] text-[10px] uppercase font-bold text-[#6B6782] border-b border-[#EFEBF7]">
                    <tr>
                      <th className="py-2.5 px-3">Mês</th>
                      <th className="py-2.5 px-3 text-right">Receitas</th>
                      <th className="py-2.5 px-3 text-right">Despesas</th>
                      <th className="py-2.5 px-3 text-right">Saldo</th>
                      <th className="py-2.5 px-3 text-center">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EFEBF7]">
                    {historyMonths.map((m) => {
                      const isPos = m.balance >= 0;
                      const isCurrent = m.key === selectedMonth;
                      return (
                        <tr 
                          key={m.key} 
                          onClick={() => setSelectedMonth(m.key)}
                          className={`cursor-pointer transition-colors ${
                            isCurrent ? 'bg-[#F5F0FF] font-bold' : 'hover:bg-[#FAF8FF]'
                          }`}
                        >
                          <td className="py-2.5 px-3 font-bold text-[#1E1B2E] whitespace-nowrap">
                            <span className="flex items-center gap-1.5">
                              {isCurrent && <span className="w-1.5 h-1.5 rounded-full bg-[#6B21A8] shrink-0" />}
                              {m.label}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-right font-black text-emerald-600 whitespace-nowrap">
                            {formatCurrency(m.revenue)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-black text-rose-600 whitespace-nowrap">
                            - {formatCurrency(m.expense)}
                          </td>
                          <td className={`py-2.5 px-3 text-right font-black whitespace-nowrap ${
                            isPos ? 'text-emerald-700' : 'text-rose-700'
                          }`}>
                            {formatCurrency(m.balance)}
                          </td>
                          <td className="py-2.5 px-3 text-center whitespace-nowrap">
                            <span className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold ${
                              isPos ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                            }`}>
                              {isPos ? 'Lucro' : 'Déficit'}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Distribuição de Despesas por Categoria */}
            <div className="lg:col-span-4 bg-white border border-slate-200 rounded-2xl p-4 sm:p-6 shadow-xs flex flex-col justify-between">
              <div>
                <h3 className="text-base font-black text-slate-900 mb-0.5">Despesas por Categoria</h3>
                <p className="text-xs text-slate-500 font-medium mb-4">Onde o dinheiro foi investido no período</p>

                {expensesByCategory.length === 0 ? (
                  <p className="text-xs text-slate-400 italic py-6 text-center">
                    Nenhuma despesa registrada para este mês.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {expensesByCategory.map(item => (
                      <div key={item.category} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-bold text-slate-800 truncate mr-2">{item.category}</span>
                          <span className="font-black text-rose-600 shrink-0">
                            {formatCurrency(item.amount)} ({item.percentage.toFixed(0)}%)
                          </span>
                        </div>
                        <div className="w-full bg-slate-100 h-2 rounded-full overflow-hidden">
                          <div 
                            style={{ width: `${item.percentage}%` }}
                            className="bg-rose-500 h-full rounded-full transition-all duration-500"
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="mt-4 pt-3 border-t border-slate-200 flex items-center justify-between text-xs font-bold text-slate-700">
                <span>Total de Saídas:</span>
                <span className="text-rose-600 font-black text-sm">{formatCurrency(totalMonthExpenses)}</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ABA 2: RECEBIMENTOS DETALHADOS */}
      {activeTab === 'revenues' && (
        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5 bg-white p-3 rounded-2xl border border-slate-200 shadow-xs">
            <div className="relative w-full sm:w-80">
              <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                placeholder="Buscar por cliente ou método..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-9 pr-4 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs sm:text-sm text-slate-900 placeholder-slate-400 focus:outline-none focus:bg-white focus:border-emerald-500 transition-colors"
              />
            </div>
            <div className="text-xs font-bold text-emerald-700 bg-emerald-50 px-3 py-1.5 rounded-xl border border-emerald-200 text-center sm:text-right shrink-0">
              Total Recebido: {formatCurrency(totalRevenues)}
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-2xl shadow-xs overflow-hidden">
            {searchFilteredPayments.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <AlertCircle size={28} className="mx-auto text-slate-400" />
                <h4 className="font-bold text-slate-800 text-sm">Nenhum recebimento registrado</h4>
                <p className="text-xs text-slate-500">Não há pagamentos registrados para o mês selecionado.</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs sm:text-sm text-slate-700">
                  <thead className="bg-slate-50 text-[10px] sm:text-[11px] uppercase tracking-wider text-slate-600 font-bold border-b border-slate-200">
                    <tr>
                      <th className="py-2.5 px-3">Data</th>
                      <th className="py-2.5 px-3">Cliente</th>
                      <th className="py-2.5 px-3">Tipo</th>
                      <th className="py-2.5 px-3">Forma</th>
                      <th className="py-2.5 px-3 text-right">Valor</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {searchFilteredPayments.map((p) => {
                      const displayDate = p.paid_date ? new Date(p.paid_date + 'T12:00:00').toLocaleDateString('pt-BR') : '-';
                      return (
                        <tr key={p.id} className="hover:bg-slate-50 transition-colors">
                          <td className="py-2.5 px-3 text-xs text-slate-600 whitespace-nowrap">
                            {displayDate}
                          </td>
                          <td className="py-2.5 px-3 font-bold text-slate-900 max-w-[150px] sm:max-w-none truncate">
                            {p.client_name}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold ${
                              p.type === 'mensalidade' 
                                ? 'bg-sky-50 text-sky-700 border border-sky-200' 
                                : 'bg-purple-50 text-purple-700 border border-purple-200'
                            }`}>
                              {p.type === 'mensalidade' ? 'Mensalidade' : 'Avulso'}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-xs text-slate-600 whitespace-nowrap">
                            {p.method}
                          </td>
                          <td className="py-2.5 px-3 text-right font-black text-emerald-600 whitespace-nowrap">
                            + {formatCurrency(p.amount)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ABA 3: DESPESAS DETALHADAS */}
      {activeTab === 'expenses' && (
        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5 bg-white p-3 rounded-2xl border border-slate-200 shadow-xs">
            <div className="relative w-full sm:w-80">
              <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                placeholder="Buscar por descrição ou categoria..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-9 pr-4 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs sm:text-sm text-slate-900 placeholder-slate-400 focus:outline-none focus:bg-white focus:border-rose-500 transition-colors"
              />
            </div>
            <div className="text-xs font-bold text-rose-700 bg-rose-50 px-3 py-1.5 rounded-xl border border-rose-200 text-center sm:text-right shrink-0">
              Total de Despesas: - {formatCurrency(totalMonthExpenses)}
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-2xl shadow-xs overflow-hidden">
            {searchFilteredExpenses.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <Receipt size={28} className="mx-auto text-slate-400" />
                <h4 className="font-bold text-slate-800 text-sm">Nenhuma despesa registrada</h4>
                <p className="text-xs text-slate-500">Não há despesas cadastradas para o mês selecionado.</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs sm:text-sm text-slate-700">
                  <thead className="bg-slate-50 text-[10px] sm:text-[11px] uppercase tracking-wider text-slate-600 font-bold border-b border-slate-200">
                    <tr>
                      <th className="py-2.5 px-3">Data</th>
                      <th className="py-2.5 px-3">Descrição da Despesa</th>
                      <th className="py-2.5 px-3">Categoria</th>
                      <th className="py-2.5 px-3 text-center">Comprovante</th>
                      <th className="py-2.5 px-3 text-right">Valor</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {searchFilteredExpenses.map((e) => {
                      const displayDate = e.date ? new Date(e.date + 'T12:00:00').toLocaleDateString('pt-BR') : '-';
                      return (
                        <tr key={e.id} className="hover:bg-slate-50 transition-colors">
                          <td className="py-2.5 px-3 text-xs text-slate-600 whitespace-nowrap">
                            {displayDate}
                          </td>
                          <td className="py-2.5 px-3 font-bold text-slate-900 max-w-[140px] sm:max-w-none truncate">
                            {e.description}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-700 border border-slate-200">
                              {e.category || 'Geral'}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-center whitespace-nowrap">
                            {e.receiptUrl ? (
                              <button
                                type="button"
                                onClick={() => setPreviewImageUrl(e.receiptUrl || null)}
                                className="inline-flex items-center gap-1 px-2 py-1 bg-sky-50 hover:bg-sky-100 text-sky-700 border border-sky-200 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer"
                                title="Visualizar comprovante"
                              >
                                <Eye size={12} />
                                Foto
                              </button>
                            ) : (
                              <span className="text-xs text-slate-400 italic">Sem foto</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-black text-rose-600 whitespace-nowrap">
                            - {formatCurrency(Number(e.amount) || 0)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ABA: LUCRO LÍQUIDO POR CLIENTE */}
      {activeTab === 'profitability' && (
        <div className="space-y-4">
          {/* KPIs de Rentabilidade por Cliente */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-white border border-[#E6E2F0] rounded-2xl p-4 shadow-xs">
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#6B6782]">Lucro Médio / Cliente</p>
              <p className={`text-xl font-black mt-1 tabular-nums ${clientProfitabilityData.avgNet >= 0 ? 'text-emerald-700' : 'text-rose-600'}`}>
                {formatCurrency(clientProfitabilityData.avgNet)}
              </p>
              <p className="text-[11px] text-[#6B6782] mt-0.5">
                {clientProfitabilityData.totalClients} cliente(s) ativo(s) no mês
              </p>
            </div>

            <div className="bg-white border border-[#E6E2F0] rounded-2xl p-4 shadow-xs">
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#6B6782]">
                {costAllocationMode === 'per_client' ? 'Custo Estimado / Cliente' : 'Custo Médio / Visita'}
              </p>
              <p className="text-xl font-black text-[#1E1B2E] mt-1 tabular-nums">
                {formatCurrency(clientProfitabilityData.effectiveCostUnit)}
              </p>
              <p className="text-[11px] text-[#6B6782] mt-0.5">
                {customCostOverride
                  ? 'Valor manual informado'
                  : costAllocationMode === 'per_client'
                  ? `Despesas ÷ ${clientProfitabilityData.totalClients} cliente(s)`
                  : `${clientProfitabilityData.totalMonthVisits} visita(s) registradas`}
              </p>
            </div>

            <div className="bg-white border border-emerald-200 rounded-2xl p-4 shadow-xs">
              <p className="text-[11px] font-bold uppercase tracking-wider text-emerald-700">Clientes Lucrativos</p>
              <p className="text-xl font-black text-emerald-700 mt-1 tabular-nums">
                {clientProfitabilityData.profitableCount}
              </p>
              <p className="text-[11px] text-emerald-700/80 mt-0.5">Com resultado líquido positivo</p>
            </div>

            <div className="bg-white border border-rose-200 rounded-2xl p-4 shadow-xs">
              <p className="text-[11px] font-bold uppercase tracking-wider text-rose-700">Em Alerta / Prejuízo</p>
              <p className="text-xl font-black text-rose-600 mt-1 tabular-nums">
                {clientProfitabilityData.alertCount}
              </p>
              <p className="text-[11px] text-rose-700/80 mt-0.5">Sem receita ou custo alto no mês</p>
            </div>
          </div>

          {/* Barra de controles: busca, modo de rateio, custo manual opcional e ordenação */}
          <div className="bg-white p-3.5 rounded-2xl border border-[#E6E2F0] shadow-xs flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-3">
            <div className="relative flex-1">
              <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                placeholder="Buscar cliente no ranking de lucro..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-9 pr-4 py-2 bg-[#FAF9FC] border border-[#DDD6EB] rounded-xl text-xs sm:text-sm text-[#1E1B2E] placeholder-[#948FA8] focus:outline-none focus:bg-white focus:border-[#6B21A8]"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={costAllocationMode}
                onChange={(e) => {
                  setCostAllocationMode(e.target.value as 'per_client' | 'per_visit');
                  setCustomCostOverride('');
                }}
                className="text-xs font-semibold bg-[#FAF9FC] border border-[#DDD6EB] rounded-xl px-3 py-2 text-[#1E1B2E] focus:outline-none focus:border-[#6B21A8]"
              >
                <option value="per_client">Rateio: Custo ÷ Clientes (Padrão)</option>
                <option value="per_visit">Rateio: Custo por Visita</option>
              </select>

              <div className="flex items-center gap-1.5 bg-[#FAF9FC] border border-[#DDD6EB] rounded-xl px-3 py-1.5">
                <span className="text-[11px] font-semibold text-[#6B6782] whitespace-nowrap">
                  {costAllocationMode === 'per_client' ? 'Custo/cliente:' : 'Custo/visita:'}
                </span>
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  placeholder={
                    (costAllocationMode === 'per_client'
                      ? clientProfitabilityData.autoCostPerClient
                      : clientProfitabilityData.autoCostPerVisit) > 0
                      ? (costAllocationMode === 'per_client'
                          ? clientProfitabilityData.autoCostPerClient
                          : clientProfitabilityData.autoCostPerVisit
                        ).toFixed(0)
                      : 'Auto'
                  }
                  value={customCostOverride}
                  onChange={(e) => setCustomCostOverride(e.target.value)}
                  className="w-20 text-xs font-bold text-[#1E1B2E] bg-white border border-[#DDD6EB] rounded-lg px-2 py-1 focus:outline-none focus:border-[#6B21A8] font-mono"
                />
              </div>

              <select
                value={profitSortBy}
                onChange={(e) => setProfitSortBy(e.target.value as any)}
                className="text-xs font-semibold bg-[#FAF9FC] border border-[#DDD6EB] rounded-xl px-3 py-2 text-[#1E1B2E] focus:outline-none focus:border-[#6B21A8]"
              >
                <option value="lowest_profit">Ordenar: Menor lucro (alerta)</option>
                <option value="highest_profit">Ordenar: Maior lucro</option>
                <option value="highest_revenue">Ordenar: Maior receita</option>
                <option value="most_visits">Ordenar: Mais visitas</option>
              </select>
            </div>
          </div>

          <div className="bg-white border border-[#E6E2F0] rounded-2xl shadow-xs overflow-hidden">
            {clientProfitabilityData.rows.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <Users size={28} className="mx-auto text-slate-400" />
                <h4 className="font-bold text-slate-800 text-sm">Nenhum cliente encontrado neste período</h4>
                <p className="text-xs text-slate-500">Altere o mês ou limpe o filtro de busca.</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs sm:text-sm text-slate-700">
                  <thead className="bg-[#FAF9FC] text-[10px] sm:text-[11px] uppercase tracking-wider text-[#6B6782] font-bold border-b border-[#EFEBF7]">
                    <tr>
                      <th className="py-3 px-3.5">Cliente</th>
                      <th className="py-3 px-3 text-center">Visitas</th>
                      <th className="py-3 px-3 text-right">Receita no Mês</th>
                      <th className="py-3 px-3 text-right">Custo Estimado</th>
                      <th className="py-3 px-3 text-right">Lucro Líquido</th>
                      <th className="py-3 px-3 text-right">Margem</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EFEBF7]">
                    {clientProfitabilityData.rows.map((row) => (
                      <tr key={row.id} className="hover:bg-[#FAF9FC] transition-colors">
                        <td className="py-3 px-3.5">
                          <div className="font-bold text-[#1E1B2E] flex items-center gap-1.5">
                            <span>{row.name}</span>
                            {row.poolCount > 1 && (
                              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-[#F3E8FF] text-[#6B21A8]">
                                {row.poolCount} pisc.
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-[#6B6782] flex items-center gap-2 mt-0.5">
                            <span>Mensalidade: {formatCurrency(row.monthlyFee)}</span>
                            <span
                              className={`font-bold ${
                                row.paymentStatus === 'paid'
                                  ? 'text-emerald-600'
                                  : row.paymentStatus === 'overdue'
                                  ? 'text-rose-600'
                                  : 'text-slate-500'
                              }`}
                            >
                              {row.paymentStatus === 'paid'
                                ? '· Pago'
                                : row.paymentStatus === 'overdue'
                                ? '· Em atraso'
                                : '· A vencer'}
                            </span>
                          </div>
                        </td>
                        <td className="py-3 px-3 text-center font-bold tabular-nums text-[#1E1B2E]">
                          <div>{row.visitsCount}</div>
                          {row.avgCleaningMinutes !== null && (
                            <span
                              className="block text-[10px] font-semibold text-emerald-700 whitespace-nowrap"
                              title="Tempo médio de limpeza medido por GPS"
                            >
                              ~{formatCleaningDuration(row.avgCleaningMinutes)}/vis.
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3 text-right font-bold tabular-nums text-emerald-700 whitespace-nowrap">
                          {formatCurrency(row.totalReceived)}
                          {row.monthlyPaymentsCount > 1 && (
                            <span className="block text-[10px] font-semibold text-emerald-700/80">
                              ({row.monthlyPaymentsCount} mensalidades)
                            </span>
                          )}
                          {row.oneOffRevenue > 0 && (
                            <span className="block text-[10px] font-medium text-[#6B6782]">
                              (+{formatCurrency(row.oneOffRevenue)} avulso{row.oneOffCount > 1 ? ` · ${row.oneOffCount}x` : ''})
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3 text-right font-semibold tabular-nums text-rose-600 whitespace-nowrap">
                          - {formatCurrency(row.allocatedCost)}
                        </td>
                        <td className="py-3 px-3 text-right whitespace-nowrap">
                          <span className={`inline-flex items-center px-2.5 py-1 rounded-lg text-xs font-black tabular-nums ${
                            row.netProfit > 0
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : row.netProfit < 0
                              ? 'bg-rose-50 text-rose-700 border border-rose-200'
                              : 'bg-slate-100 text-slate-600'
                          }`}>
                            {formatCurrency(row.netProfit)}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-right font-bold tabular-nums whitespace-nowrap">
                          <span className={row.marginPct >= 40 ? 'text-emerald-700' : row.marginPct > 0 ? 'text-amber-700' : 'text-rose-600'}>
                            {row.totalReceived > 0 ? `${row.marginPct.toFixed(0)}%` : '0%'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          <p className="text-[11px] text-[#6B6782] px-1">
            * Por padrão, o custo estimado divide o total de despesas do mês pela quantidade de clientes ativos no período. A receita no mês soma todas as mensalidades e serviços avulsos pagos/concluídos para cada cliente no mês. O limite de retenção do histórico de visitas foi ampliado de 3 para 60 visitas por cliente a partir de agora (visitas antigas já removidas anteriormente não aparecem retroativamente).
          </p>
        </div>
      )}

      {/* ABA: FILA DE INADIMPLENTES */}
      {activeTab === 'delinquency' && (
        <div className="space-y-4">
          {/* KPIs da Inadimplência */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-white border border-rose-200 rounded-2xl p-4 shadow-xs">
              <p className="text-[11px] font-bold uppercase tracking-wider text-rose-700">Total em Atraso</p>
              <p className="text-xl font-black text-rose-600 mt-1 tabular-nums">
                {formatCurrency(delinquencyData.totalOverdueAmount)}
              </p>
              <p className="text-[11px] text-rose-700/80 mt-0.5">
                {delinquencyData.overdueCount} cliente(s) vencido(s)
              </p>
            </div>

            <div className="bg-white border border-amber-200 rounded-2xl p-4 shadow-xs">
              <p className="text-[11px] font-bold uppercase tracking-wider text-amber-800">Total em Aberto no Mês</p>
              <p className="text-xl font-black text-amber-700 mt-1 tabular-nums">
                {formatCurrency(delinquencyData.totalUnpaidAmount)}
              </p>
              <p className="text-[11px] text-amber-800/80 mt-0.5">
                {delinquencyData.unpaidCount} mensalidade(s) não paga(s)
              </p>
            </div>

            <div className="bg-white border border-[#E6E2F0] rounded-2xl p-4 shadow-xs">
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#6B6782]">Taxa de Inadimplência</p>
              <p className={`text-xl font-black mt-1 tabular-nums ${
                delinquencyData.delinquencyRate > 15 ? 'text-rose-600' : delinquencyData.delinquencyRate > 5 ? 'text-amber-700' : 'text-emerald-700'
              }`}>
                {delinquencyData.delinquencyRate.toFixed(1)}%
              </p>
              <p className="text-[11px] text-[#6B6782] mt-0.5">Sobre a meta contratual do mês</p>
            </div>

            <div className="bg-white border border-[#E6E2F0] rounded-2xl p-4 shadow-xs">
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#6B6782]">Maior Atraso</p>
              <p className="text-xl font-black text-[#1E1B2E] mt-1 tabular-nums">
                {delinquencyData.maxOverdueDays} dia{delinquencyData.maxOverdueDays !== 1 ? 's' : ''}
              </p>
              <p className="text-[11px] text-[#6B6782] mt-0.5">Prioridade máxima de cobrança</p>
            </div>
          </div>

          {/* Barra de filtro da Fila */}
          <div className="bg-white p-3.5 rounded-2xl border border-[#E6E2F0] shadow-xs flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
            <div className="relative flex-1">
              <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                placeholder="Buscar cliente na fila de inadimplentes..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-9 pr-4 py-2 bg-[#FAF9FC] border border-[#DDD6EB] rounded-xl text-xs sm:text-sm text-[#1E1B2E] placeholder-[#948FA8] focus:outline-none focus:bg-white focus:border-rose-500"
              />
            </div>

            <div className="flex items-center gap-2">
              <div className="bg-[#FAF9FC] p-1 rounded-xl border border-[#DDD6EB] flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setDelinquencyFilter('overdue')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                    delinquencyFilter === 'overdue'
                      ? 'bg-rose-600 text-white'
                      : 'text-[#6B6782] hover:text-[#1E1B2E]'
                  }`}
                >
                  Atrasados ({delinquencyData.overdueCount})
                </button>
                <button
                  type="button"
                  onClick={() => setDelinquencyFilter('all_unpaid')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                    delinquencyFilter === 'all_unpaid'
                      ? 'bg-[#6B21A8] text-white'
                      : 'text-[#6B6782] hover:text-[#1E1B2E]'
                  }`}
                >
                  Todos em Aberto ({delinquencyData.unpaidCount})
                </button>
              </div>

              <button
                type="button"
                onClick={() => navigate('/billing')}
                className="px-3 py-2 rounded-xl bg-[#F5F0FF] hover:bg-[#EDE9FE] text-[#5B21B6] border border-[#DDD6EB] text-xs font-bold flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <DollarSign size={14} />
                Ir para Cobranças
              </button>
            </div>
          </div>

          <div className="bg-white border border-[#E6E2F0] rounded-2xl shadow-xs overflow-hidden">
            {delinquencyData.rows.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <CheckCircle2 size={32} className="mx-auto text-emerald-500" />
                <h4 className="font-bold text-slate-800 text-sm">
                  {delinquencyFilter === 'overdue'
                    ? 'Nenhum cliente inadimplente neste período!'
                    : 'Todas as mensalidades deste mês foram quitadas!'}
                </h4>
                <p className="text-xs text-slate-500">Sua carteira está em dia para o mês selecionado.</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs sm:text-sm text-slate-700">
                  <thead className="bg-[#FAF9FC] text-[10px] sm:text-[11px] uppercase tracking-wider text-[#6B6782] font-bold border-b border-[#EFEBF7]">
                    <tr>
                      <th className="py-3 px-3.5">Cliente</th>
                      <th className="py-3 px-3">Vencimento</th>
                      <th className="py-3 px-3 text-center">Situação</th>
                      <th className="py-3 px-3 text-right">Valor em Aberto</th>
                      <th className="py-3 px-3.5 text-right">Ação Rápida</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EFEBF7]">
                    {delinquencyData.rows.map((row) => (
                      <tr key={row.id} className="hover:bg-[#FAF9FC] transition-colors">
                        <td className="py-3 px-3.5">
                          <p className="font-bold text-[#1E1B2E]">{row.name}</p>
                          {row.phone && <p className="text-[11px] text-[#6B6782]">{row.phone}</p>}
                        </td>
                        <td className="py-3 px-3 text-xs font-semibold text-[#1E1B2E] whitespace-nowrap">
                          <div>{row.dueDateStr}</div>
                          {row.overdueInstallments > 1 && (
                            <span className="block text-[10px] font-bold text-rose-600">
                              {row.overdueInstallments} parcelas em atraso
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3 text-center whitespace-nowrap">
                          {row.severity === 'critical' && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-100 text-rose-800">
                              <AlertCircle size={12} /> {row.daysOverdue}d atraso · Crítico
                            </span>
                          )}
                          {row.severity === 'warning' && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800">
                              <Clock size={12} /> {row.daysOverdue}d atraso
                            </span>
                          )}
                          {row.severity === 'recent' && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-orange-100 text-orange-800">
                              <Clock size={12} /> {row.daysOverdue}d atraso
                            </span>
                          )}
                          {row.severity === 'upcoming' && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-600">
                              {row.daysOverdue === 0 ? 'Vence hoje' : `Vence em ${Math.abs(row.daysOverdue)}d`}
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3 text-right font-black text-rose-600 tabular-nums whitespace-nowrap">
                          {formatCurrency(row.amount)}
                        </td>
                        <td className="py-3 px-3.5 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => handleQuickChargeWhatsApp(row)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer"
                          >
                            <MessageCircle size={13} />
                            Cobrar WhatsApp
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* MODAL: Visualizar Comprovante */}
      {previewImageUrl && (
        <div className="fixed inset-0 z-[120] bg-black/80 backdrop-blur-md flex items-center justify-center p-3 animate-in fade-in duration-200">
          <div className="bg-white rounded-3xl max-w-2xl w-full p-4 shadow-2xl relative flex flex-col">
            <div className="flex items-center justify-between pb-3 mb-2 border-b border-slate-200">
              <span className="text-sm font-bold text-slate-800 flex items-center gap-2">
                <Receipt size={16} className="text-rose-600" />
                Comprovante Anexado
              </span>
              <button
                type="button"
                onClick={() => setPreviewImageUrl(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>
            <div className="flex-1 flex items-center justify-center p-2 bg-slate-50 rounded-2xl overflow-hidden max-h-[75vh]">
              <img 
                src={previewImageUrl} 
                alt="Comprovante" 
                className="max-h-[70vh] w-auto max-w-full object-contain rounded-xl"
              />
            </div>
          </div>
        </div>
      )}

      {/* MODAL: Visualização Prévia e Emissão Oficial de Impressão (Mobile-First) */}
      {isPrintModalOpen && (
        <div className="fixed inset-0 z-[120] bg-[#1E1B2E]/80 backdrop-blur-sm flex items-center justify-center p-0 sm:p-4 animate-in fade-in duration-200">
          <div className="bg-white w-full h-full sm:h-auto sm:max-h-[92vh] sm:rounded-3xl sm:max-w-4xl shadow-2xl flex flex-col overflow-hidden border border-[#E6E2F0]">
            {/* Header de Ações com Botões Grandes no Celular */}
            <div className="p-3.5 sm:p-5 border-b border-[#EFEBF7] bg-[#FAF9FC] flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <div className="w-9 h-9 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shrink-0">
                    <Printer size={18} />
                  </div>
                  <div>
                    <h3 className="text-sm sm:text-base font-bold text-[#1E1B2E]">Emissão do Relatório Financeiro</h3>
                    <p className="text-[11px] text-[#6B6782] font-medium">
                      Mês: <strong className="text-[#1E1B2E] uppercase">{getMonthFormattedName()}</strong>
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setIsPrintModalOpen(false)}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-white border border-[#D8D0E8] hover:bg-[#F5F0FF] text-[#5B21B6] font-bold text-xs rounded-lg transition-colors cursor-pointer"
                  title="Voltar ao sistema"
                >
                  <ArrowLeft size={16} />
                  <span>Voltar</span>
                </button>
              </div>

              {/* Botões de Ação na barra de impressão */}
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={executeDirectPrint}
                  className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-4 py-2.5 bg-[#6B21A8] hover:bg-[#581C87] text-white font-semibold text-xs rounded-lg shadow-xs transition-all cursor-pointer"
                >
                  <Printer size={15} />
                  <span>Imprimir / PDF</span>
                </button>

                <button
                  type="button"
                  onClick={handleDownloadPrintHtml}
                  className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-white hover:bg-[#F5F0FF] border border-[#D8D0E8] text-[#5B21B6] font-semibold text-xs rounded-lg transition-all cursor-pointer"
                >
                  <Download size={15} />
                  <span>Baixar HTML</span>
                </button>

                <button
                  type="button"
                  onClick={handleShareWhatsApp}
                  className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs rounded-lg transition-all cursor-pointer shadow-xs"
                >
                  <MessageCircle size={15} />
                  <span className="hidden sm:inline">WhatsApp</span>
                </button>

                <button
                  type="button"
                  onClick={() => setIsPrintModalOpen(false)}
                  className="hidden sm:flex p-2 text-[#948FA8] hover:text-[#1E1B2E] rounded-lg hover:bg-[#EFEBF7] transition-colors cursor-pointer"
                  title="Fechar"
                >
                  <X size={20} />
                </button>
              </div>
            </div>

            {/* Folha Oficial A4 de Prévia Formatada */}
            <div className="flex-1 overflow-y-auto p-3 sm:p-8 bg-[#F5F4F9]">
              <div className="max-w-3xl mx-auto bg-white p-4 sm:p-10 rounded-2xl shadow-xs border border-[#E6E2F0] text-[#1E1B2E] space-y-5 text-xs font-sans">
                {/* Cabeçalho da Empresa */}
                <div className="border-b-2 border-[#6B21A8] pb-3 flex flex-col sm:flex-row justify-between items-start gap-2">
                  <div>
                    <h2 className="text-xl sm:text-2xl font-black text-[#1E1B2E] tracking-tight uppercase">
                      {userProfile?.whatsappSettings?.companyName || "RS Piscinas"}
                    </h2>
                    <p className="text-[11px] sm:text-xs font-bold text-[#6B6782] mt-0.5">
                      DEMONSTRATIVO FINANCEIRO CONSOLIDADO · {getMonthFormattedName().toUpperCase()}
                    </p>
                  </div>
                  <div className="text-left sm:text-right text-[10px] sm:text-[11px] text-[#6B6782] space-y-0.5">
                    <div><strong>Emissão:</strong> {new Date().toLocaleDateString('pt-BR')} às {new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</div>
                    <div><strong>Responsável:</strong> {userProfile?.name || 'Administração'} ({userProfile?.role === 'admin' ? 'Administrador' : 'Gestor'})</div>
                  </div>
                </div>

                {/* 4 Cards Resumo na Folha */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div className="border border-[#E6E2F0] rounded-xl p-2.5 bg-[#FAF9FC]">
                    <span className="text-[9px] font-bold uppercase text-[#6B6782] block">Total Recebido</span>
                    <span className="text-sm sm:text-base font-black text-emerald-600 block mt-0.5">{formatCurrency(totalRevenues)}</span>
                    <span className="text-[9px] text-[#6B6782]">{monthPayments.length} pagamentos</span>
                  </div>

                  <div className="border border-[#E6E2F0] rounded-xl p-2.5 bg-[#FAF9FC]">
                    <span className="text-[9px] font-bold uppercase text-[#6B6782] block">Total Despesas</span>
                    <span className="text-sm sm:text-base font-black text-rose-600 block mt-0.5">- {formatCurrency(totalMonthExpenses)}</span>
                    <span className="text-[9px] text-[#6B6782]">{monthExpenses.length} despesas</span>
                  </div>

                  <div className={`border rounded-xl p-2.5 ${isProfitable ? 'bg-emerald-50/50 border-emerald-300' : 'bg-rose-50/50 border-rose-300'}`}>
                    <span className="text-[9px] font-bold uppercase text-[#1E1B2E] block">Saldo Líquido</span>
                    <span className={`text-sm sm:text-base font-black block mt-0.5 ${isProfitable ? 'text-emerald-700' : 'text-rose-700'}`}>
                      {formatCurrency(netBalance)}
                    </span>
                    <span className="text-[9px] text-[#6B6782] font-bold">Margem: {profitMargin}%</span>
                  </div>

                  <div className="border border-[#E6E2F0] rounded-xl p-2.5 bg-[#FAF9FC]">
                    <span className="text-[9px] font-bold uppercase text-[#6B6782] block">Meta da Época</span>
                    <span className="text-sm sm:text-base font-black text-[#6B21A8] block mt-0.5">{formatCurrency(monthContractStats.contractTarget)}</span>
                    <span className="text-[9px] text-[#6B6782]">{monthContractStats.activeCount} clientes ativos</span>
                  </div>
                </div>

                {/* Seção 1: Receitas */}
                <div>
                  <div className="flex items-center justify-between border-b border-slate-200 pb-1.5 mb-2">
                    <h4 className="font-black text-slate-900 uppercase text-xs">
                      1. Recebimentos Confirmados ({monthPayments.length})
                    </h4>
                    <span className="text-xs font-black text-emerald-600">Total: {formatCurrency(totalRevenues)}</span>
                  </div>
                  {monthPayments.length === 0 ? (
                    <p className="text-slate-400 italic py-2">Nenhum recebimento registrado neste mês.</p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-[11px]">
                        <thead>
                          <tr className="border-b border-slate-200 text-slate-600 uppercase font-bold bg-slate-50">
                            <th className="py-1.5 px-2">Data</th>
                            <th className="py-1.5 px-2">Cliente</th>
                            <th className="py-1.5 px-2">Tipo / Método</th>
                            <th className="py-1.5 px-2 text-right">Valor</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {monthPayments.map(p => (
                            <tr key={p.id}>
                              <td className="py-1.5 px-2 whitespace-nowrap text-slate-600">
                                {p.paid_date ? new Date(p.paid_date + 'T12:00:00').toLocaleDateString('pt-BR') : '-'}
                              </td>
                              <td className="py-1.5 px-2 font-bold text-slate-900">{p.client_name}</td>
                              <td className="py-1.5 px-2 text-slate-600 whitespace-nowrap">
                                {p.type === 'mensalidade' ? 'Mensalidade' : 'Avulso'} ({p.method || 'PIX'})
                              </td>
                              <td className="py-1.5 px-2 text-right font-black text-emerald-600 whitespace-nowrap">
                                + {formatCurrency(p.amount)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Seção 2: Despesas */}
                <div>
                  <div className="flex items-center justify-between border-b border-slate-200 pb-1.5 mb-2">
                    <h4 className="font-black text-slate-900 uppercase text-xs">
                      2. Despesas da Empresa ({monthExpenses.length})
                    </h4>
                    <span className="text-xs font-black text-rose-600">Total: - {formatCurrency(totalMonthExpenses)}</span>
                  </div>
                  {monthExpenses.length === 0 ? (
                    <p className="text-slate-400 italic py-2">Nenhuma despesa cadastrada neste mês.</p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-[11px]">
                        <thead>
                          <tr className="border-b border-slate-200 text-slate-600 uppercase font-bold bg-slate-50">
                            <th className="py-1.5 px-2">Data</th>
                            <th className="py-1.5 px-2">Descrição</th>
                            <th className="py-1.5 px-2">Categoria</th>
                            <th className="py-1.5 px-2 text-right">Valor</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {monthExpenses.map(e => (
                            <tr key={e.id}>
                              <td className="py-1.5 px-2 whitespace-nowrap text-slate-600">
                                {e.date ? new Date(e.date + 'T12:00:00').toLocaleDateString('pt-BR') : '-'}
                              </td>
                              <td className="py-1.5 px-2 font-bold text-slate-900">{e.description}</td>
                              <td className="py-1.5 px-2 text-slate-600 whitespace-nowrap">{e.category || 'Geral'}</td>
                              <td className="py-1.5 px-2 text-right font-black text-rose-600 whitespace-nowrap">
                                - {formatCurrency(Number(e.amount) || 0)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Rodapé da Folha */}
                <div className="border-t border-slate-200 pt-3 flex justify-between items-center text-[10px] text-slate-400">
                  <span>{userProfile?.whatsappSettings?.companyName || "RS Piscinas"} · Gestão Financeira</span>
                  <span>Documento Oficial de Prestação de Contas</span>
                </div>
              </div>
            </div>

            {/* Barra Inferior Fixa com Botão Voltar e Ações */}
            <div className="p-3 bg-white border-t border-[#EFEBF7] flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5 shrink-0">
              <button
                type="button"
                onClick={() => setIsPrintModalOpen(false)}
                className="flex items-center justify-center gap-1.5 px-4 py-2.5 bg-white hover:bg-[#F5F0FF] text-[#5B21B6] font-semibold text-xs rounded-lg border border-[#D8D0E8] transition-colors cursor-pointer"
              >
                <ArrowLeft size={16} />
                <span>Voltar ao Sistema</span>
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={executeDirectPrint}
                  className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-4 py-2.5 bg-[#6B21A8] hover:bg-[#581C87] text-white font-semibold text-xs rounded-lg shadow-xs transition-colors cursor-pointer"
                >
                  <Printer size={15} />
                  <span>Imprimir / Salvar PDF</span>
                </button>

                <button
                  type="button"
                  onClick={handleDownloadPrintHtml}
                  className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-white hover:bg-[#F5F0FF] text-[#5B21B6] border border-[#D8D0E8] font-semibold text-xs rounded-lg transition-colors cursor-pointer"
                >
                  <Download size={15} />
                  <span>Baixar Arquivo</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
