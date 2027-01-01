import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { 
  Briefcase, 
  MapPin, 
  Calendar, 
  DollarSign, 
  User, 
  Plus, 
  Edit, 
  Trash2, 
  CheckCircle, 
  RefreshCw,
  Search,
  Phone,
  MessageCircle,
  ExternalLink,
  RotateCcw,
  Clock,
  Filter,
  Camera,
  FileText,
  Copy,
  Check,
  XCircle,
  CalendarPlus,
  Send
} from 'lucide-react';
import { useRealtimeUpdates } from '../hooks/useRealtimeUpdates';
import { notifyAdminAttendanceFinished } from '../lib/pushNotifications';
import { toast } from '../lib/feedbackBus';
import {
  buildQuoteApprovalUrl,
  createAdminQuote,
  deleteAdminQuote,
  listAdminQuotes,
  scheduleAdminQuote,
  updateAdminQuote,
  type OneOffQuoteRecord,
  type QuoteLineItem,
} from '../lib/quotesApi';

interface OneOffJob {
  id: string;
  adminId: string;
  clientName: string;
  clientPhone: string;
  address: string;
  date: string;
  price: number;
  employeeId: string | null;
  status: 'pendente' | 'concluido' | 'em_andamento' | 'cancelado';
  returnDate?: string | null;
  report?: string | null;
  employeeName?: string;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * Utilitário para extrair endereço limpo de descrições antigas ou estruturadas
 */
function parseAddressFromDescription(description: string | null | undefined): string {
  if (!description) return '';
  const trimmed = description.trim();
  if (trimmed.includes('Endereço:')) {
    const parts = trimmed.split('Endereço:');
    return parts[parts.length - 1].trim();
  }
  return trimmed;
}

/**
 * Utilitário para extrair telefone limpo de descrições antigas ou do campo direto
 */
function parsePhone(phone: string | null | undefined, description: string | null | undefined): string {
  if (phone && phone.trim() && phone !== '00000000000' && !phone.startsWith('Telefone:')) {
    return phone.trim();
  }
  if (!description) return '';
  if (description.includes('Telefone:')) {
    const after = description.split('Telefone:')[1] || '';
    const phonePart = after.split('Endereço:')[0]?.split('\n')[0]?.trim() || '';
    return phonePart.replace(/[^0-9]/g, '');
  }
  return '';
}

/**
 * Formata data ISO ou YYYY-MM-DD para exibição amigável brasileira (DD/MM/AAAA)
 */
function formatDateDisplay(dateStr: string | null | undefined): string {
  if (!dateStr) return 'Sem data';
  try {
    const cleanDate = dateStr.slice(0, 10);
    const parts = cleanDate.split('-');
    if (parts.length === 3) {
      return `${parts[2]}/${parts[1]}/${parts[0]}`;
    }
    return new Date(dateStr).toLocaleDateString('pt-BR');
  } catch {
    return dateStr;
  }
}

/**
 * Normaliza data para o formato de input HTML type="date" (YYYY-MM-DD)
 */
function normalizeDateForInput(dateStr: string | null | undefined): string {
  if (!dateStr) {
    const today = new Date();
    const y = today.getFullYear();
    const m = String(today.getMonth() + 1).padStart(2, '0');
    const d = String(today.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return dateStr.slice(0, 10);
}

/**
 * Extrai URLs de imagens do relatório do atendimento para exibição de miniaturas
 */
function extractPhotoUrls(text: string | null | undefined): string[] {
  if (!text) return [];
  const urlRegex = /(https?:\/\/[^\s]+)/g;
  const matches = (text.match(urlRegex) || []) as string[];
  return matches.filter((url: string) => 
    url.includes('/chat-media/') || 
    url.includes('supabase.co/storage') || 
    /\.(jpeg|jpg|png|webp|gif)(\?.*)?$/i.test(url)
  );
}

export default function OneOffJobs() {
  const { userProfile, isAdmin, isManager } = useAuth();
  
  const targetAdminId = isAdmin ? userProfile?.uid : (userProfile?.adminId || userProfile?.uid);
  const refreshTrigger = useRealtimeUpdates(['oneoffjobs'], 'admin_id', targetAdminId);

  const [jobs, setJobs] = useState<OneOffJob[]>([]);
  const [quotes, setQuotes] = useState<OneOffQuoteRecord[]>([]);
  const [adminClients, setAdminClients] = useState<Array<{ id: string; name: string; phone: string; address: string }>>([]);
  const [employees, setEmployees] = useState<{ id: string; name: string; role?: string }[]>([]);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [editingJob, setEditingJob] = useState<OneOffJob | null>(null);
  const [activeTab, setActiveTab] = useState<'pendentes' | 'orcamentos' | 'concluidos'>('pendentes');

  // Orçamentos: modais e estados
  const [quoteModalOpen, setQuoteModalOpen] = useState(false);
  const [editingQuote, setEditingQuote] = useState<OneOffQuoteRecord | null>(null);
  const [savingQuote, setSavingQuote] = useState(false);
  const [copiedQuoteId, setCopiedQuoteId] = useState<string | null>(null);
  const [schedulingQuote, setSchedulingQuote] = useState<OneOffQuoteRecord | null>(null);
  const [scheduleDate, setScheduleDate] = useState(() => normalizeDateForInput(null));
  const [scheduleEmployeeId, setScheduleEmployeeId] = useState('');
  const [schedulingBusy, setSchedulingBusy] = useState(false);
  const [quoteToDelete, setQuoteToDelete] = useState<OneOffQuoteRecord | null>(null);

  const defaultQuoteValidUntil = () => {
    const d = new Date();
    d.setDate(d.getDate() + 7);
    return normalizeDateForInput(d.toISOString());
  };

  const [quoteForm, setQuoteForm] = useState<{
    clientId: string;
    clientName: string;
    clientPhone: string;
    address: string;
    title: string;
    description: string;
    price: string;
    validUntil: string;
    items: Array<{ description: string; amount: string }>;
  }>({
    clientId: '',
    clientName: '',
    clientPhone: '',
    address: '',
    title: '',
    description: '',
    price: '',
    validUntil: defaultQuoteValidUntil(),
    items: [],
  });

  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [jobToDelete, setJobToDelete] = useState<string | null>(null);

  // Filtros
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedEmployeeFilter, setSelectedEmployeeFilter] = useState('');

  // Formulário
  const [formData, setFormData] = useState({
    clientName: '',
    clientPhone: '',
    address: '',
    date: normalizeDateForInput(null),
    price: '',
    employeeId: ''
  });

  const fetchJobs = useCallback(async (isManual = false) => {
    if (!targetAdminId) return;
    if (isManual) setIsRefreshing(true);
    try {
      const { data, error } = await supabase
        .from('oneoffjobs')
        .select('*')
        .eq('admin_id', targetAdminId)
        .order('created_at', { ascending: false });

      if (error) throw error;
      
      if (data) {
        // Ignora ordenações internas do sistema de rotas (system_route_order_*)
        const validJobs = data.filter((d: any) => 
          !d.client_name?.startsWith('system_route_order') && 
          !d.title?.startsWith('system_route_order')
        );

        const mappedJobs: OneOffJob[] = validJobs.map((d: any) => {
          const clientName = d.client_name || d.title || 'Cliente Sem Nome';
          const clientPhone = parsePhone(d.client_phone, d.description);
          const address = parseAddressFromDescription(d.description);

          return {
            id: d.id,
            adminId: d.admin_id,
            clientName,
            clientPhone,
            address,
            date: d.date || '',
            price: typeof d.price === 'number' ? d.price : parseFloat(d.price) || 0,
            employeeId: d.employee_id || null,
            status: d.status || 'pendente',
            returnDate: d.return_date,
            report: d.report,
            createdAt: d.created_at,
            updatedAt: d.updated_at,
          };
        });

        setJobs(mappedJobs);
      }
    } catch (err) {
      console.error('[OneOffJobs] Erro ao carregar serviços avulsos:', err);
    } finally {
      if (isManual) {
        setTimeout(() => setIsRefreshing(false), 300);
      }
    }
  }, [targetAdminId]);

  const fetchEmployees = useCallback(async () => {
    if (!targetAdminId) return;
    try {
      const { data, error } = await supabase
        .from('users')
        .select('id, name, role')
        .or(`admin_id.eq.${targetAdminId},id.eq.${targetAdminId}`)
        .in('role', ['admin', 'manager', 'employee']);

      if (error) throw error;
      if (data) {
        setEmployees(data);
      }
    } catch (err) {
      console.error('[OneOffJobs] Erro ao carregar colaboradores:', err);
    }
  }, [targetAdminId]);

  const fetchQuotes = useCallback(async () => {
    if (!targetAdminId) return;
    try {
      const list = await listAdminQuotes();
      setQuotes(list);
    } catch (err) {
      console.error('[OneOffJobs] Erro ao carregar orçamentos:', err);
    }
  }, [targetAdminId]);

  const fetchAdminClients = useCallback(async () => {
    if (!targetAdminId) return;
    try {
      const { data } = await supabase
        .from('clients')
        .select('id, name, phone, address')
        .eq('admin_id', targetAdminId)
        .order('name', { ascending: true });
      if (data) {
        setAdminClients(
          data.map((c: any) => ({
            id: String(c.id),
            name: String(c.name || ''),
            phone: String(c.phone || ''),
            address: String(c.address || ''),
          }))
        );
      }
    } catch {
      // ignore
    }
  }, [targetAdminId]);

  useEffect(() => {
    fetchJobs();
    fetchQuotes();
    fetchEmployees();
    fetchAdminClients();

    const handleFocus = () => {
      fetchJobs();
      fetchQuotes();
      fetchEmployees();
    };

    window.addEventListener('focus', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
    };
  }, [fetchJobs, fetchQuotes, fetchEmployees, fetchAdminClients, refreshTrigger]);

  // Manipulação de Abertura do Modal de Criação / Edição
  const handleOpenCreateModal = () => {
    setEditingJob(null);
    setFormData({
      clientName: '',
      clientPhone: '',
      address: '',
      date: normalizeDateForInput(null),
      price: '',
      employeeId: ''
    });
    setIsModalOpen(true);
  };

  const handleOpenEditModal = (job: OneOffJob) => {
    setEditingJob(job);
    setFormData({
      clientName: job.clientName,
      clientPhone: job.clientPhone,
      address: job.address,
      date: normalizeDateForInput(job.date),
      price: job.price > 0 ? String(job.price) : '',
      employeeId: job.employeeId || ''
    });
    setIsModalOpen(true);
  };

  // Submissão do Formulário
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.clientName.trim() || !formData.address.trim() || !formData.date) {
      toast.warning('Por favor, preencha o nome do cliente, o endereço e a data do serviço.');
      return;
    }

    setLoading(true);
    const parsedPrice = parseFloat(formData.price) || 0;
    const cleanPhone = formData.clientPhone.replace(/[^0-9]/g, '');

    const payload = {
      admin_id: targetAdminId,
      title: formData.clientName.trim(),
      client_name: formData.clientName.trim(),
      client_phone: cleanPhone || null,
      description: formData.address.trim(), // Salva o endereço de forma limpa
      date: formData.date,
      price: parsedPrice,
      employee_id: formData.employeeId || null,
    };

    try {
      if (editingJob && editingJob.id) {
        const { error } = await supabase
          .from('oneoffjobs')
          .update({
            ...payload,
            updated_at: new Date().toISOString()
          })
          .eq('id', editingJob.id);

        if (error) throw error;
      } else {
        const { error } = await supabase
          .from('oneoffjobs')
          .insert({
            ...payload,
            status: 'pendente',
            created_at: new Date().toISOString()
          });

        if (error) throw error;
      }

      setIsModalOpen(false);
      setEditingJob(null);
      await fetchJobs();
    } catch (error: any) {
      console.error('[OneOffJobs] Erro ao salvar serviço:', error);
      toast.error('Erro ao salvar serviço avulso: ' + (error.message || 'Verifique sua conexão.'));
    } finally {
      setLoading(false);
    }
  };

  // --- ORÇAMENTOS AVULSOS (Portal do Cliente + Link Direto WhatsApp) ---
  const handleOpenNewQuoteModal = () => {
    setEditingQuote(null);
    setQuoteForm({
      clientId: '',
      clientName: '',
      clientPhone: '',
      address: '',
      title: '',
      description: '',
      price: '',
      validUntil: defaultQuoteValidUntil(),
      items: [],
    });
    setQuoteModalOpen(true);
  };

  const handleOpenEditQuoteModal = (quote: OneOffQuoteRecord) => {
    setEditingQuote(quote);
    setQuoteForm({
      clientId: quote.clientId || '',
      clientName: quote.clientName || '',
      clientPhone: quote.clientPhone || '',
      address: quote.address || '',
      title: quote.title || '',
      description: quote.description || '',
      price: quote.price > 0 ? String(quote.price) : '',
      validUntil: quote.validUntil ? quote.validUntil.slice(0, 10) : '',
      items: (quote.items || []).map((it) => ({
        description: it.description,
        amount: String(it.amount),
      })),
    });
    setQuoteModalOpen(true);
  };

  const handleSelectLinkedClientForQuote = (clientId: string) => {
    if (!clientId) {
      setQuoteForm((prev) => ({ ...prev, clientId: '' }));
      return;
    }
    const found = adminClients.find((c) => c.id === clientId);
    if (!found) return;
    setQuoteForm((prev) => ({
      ...prev,
      clientId: found.id,
      clientName: found.name || prev.clientName,
      clientPhone: found.phone || prev.clientPhone,
      address: found.address || prev.address,
    }));
  };

  const handleSaveQuote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quoteForm.clientName.trim() || !quoteForm.title.trim()) {
      toast.warning('Preencha o nome do cliente e o título do orçamento.');
      return;
    }

    const parsedItems: QuoteLineItem[] = quoteForm.items
      .map((it) => ({
        description: it.description.trim(),
        amount: parseFloat(it.amount.replace(',', '.')) || 0,
      }))
      .filter((it) => it.description.length > 0);

    const itemsSum = parsedItems.reduce((sum, it) => sum + it.amount, 0);
    const manualPrice = parseFloat(quoteForm.price.replace(',', '.')) || 0;
    const finalPrice = parsedItems.length > 0 && itemsSum > 0 ? itemsSum : manualPrice;

    if (finalPrice <= 0) {
      toast.warning('Informe o valor total do orçamento.');
      return;
    }

    setSavingQuote(true);
    try {
      if (editingQuote) {
        await updateAdminQuote(editingQuote.id, {
          clientId: quoteForm.clientId || null,
          clientName: quoteForm.clientName.trim(),
          clientPhone: quoteForm.clientPhone.trim(),
          address: quoteForm.address.trim(),
          title: quoteForm.title.trim(),
          description: quoteForm.description.trim(),
          items: parsedItems,
          price: finalPrice,
          validUntil: quoteForm.validUntil || null,
          reopen: editingQuote.status === 'recusado',
        });
        toast.success('Orçamento atualizado com sucesso!');
      } else {
        await createAdminQuote({
          clientId: quoteForm.clientId || null,
          clientName: quoteForm.clientName.trim(),
          clientPhone: quoteForm.clientPhone.trim(),
          address: quoteForm.address.trim(),
          title: quoteForm.title.trim(),
          description: quoteForm.description.trim(),
          items: parsedItems,
          price: finalPrice,
          validUntil: quoteForm.validUntil || null,
        });
        toast.success('Orçamento criado! Envie o link de aprovação pelo WhatsApp ou pelo Portal.');
      }

      setQuoteModalOpen(false);
      setEditingQuote(null);
      setActiveTab('orcamentos');
      await fetchQuotes();
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao salvar orçamento.');
    } finally {
      setSavingQuote(false);
    }
  };

  const handleCopyQuoteLink = async (quote: OneOffQuoteRecord) => {
    const url = buildQuoteApprovalUrl(quote.token);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedQuoteId(quote.id);
      toast.success('Link de aprovação copiado!');
      setTimeout(() => setCopiedQuoteId((prev) => (prev === quote.id ? null : prev)), 2500);
    } catch {
      toast.info(`Link do orçamento: ${url}`);
    }
  };

  const handleSendQuoteWhatsApp = (quote: OneOffQuoteRecord) => {
    const clean = (quote.clientPhone || '').replace(/\D/g, '');
    const companyName = (userProfile?.whatsappSettings as any)?.companyName || 'nossa equipe';
    const approvalUrl = buildQuoteApprovalUrl(quote.token);
    const formattedPrice = Number(quote.price || 0).toLocaleString('pt-BR', {
      style: 'currency',
      currency: 'BRL',
    });
    const validLine = quote.validUntil
      ? `\nValidade: ${formatDateDisplay(quote.validUntil)}`
      : '';
    const msg =
      `Olá ${quote.clientName}! Tudo bem?\n\n` +
      `Segue o orçamento da *${companyName}* para: *${quote.title}*\n` +
      `Valor total: *${formattedPrice}*${validLine}\n\n` +
      `Para visualizar os detalhes e aprovar com 1 clique, acesse:\n${approvalUrl}`;

    const encoded = encodeURIComponent(msg);
    if (clean) {
      const fullPhone = clean.length <= 11 ? `55${clean}` : clean;
      window.open(`https://api.whatsapp.com/send?phone=${fullPhone}&text=${encoded}`, '_blank', 'noopener,noreferrer');
    } else {
      window.open(`https://api.whatsapp.com/send?text=${encoded}`, '_blank', 'noopener,noreferrer');
    }
  };

  const handleOpenScheduleQuoteModal = (quote: OneOffQuoteRecord) => {
    setSchedulingQuote(quote);
    setScheduleDate(normalizeDateForInput(null));
    setScheduleEmployeeId('');
  };

  const handleConfirmScheduleQuote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!schedulingQuote || !scheduleDate) {
      toast.warning('Selecione a data do atendimento.');
      return;
    }
    setSchedulingBusy(true);
    try {
      await scheduleAdminQuote(schedulingQuote.id, {
        date: scheduleDate,
        employeeId: scheduleEmployeeId || null,
      });
      toast.success('Serviço agendado com sucesso na fila de pendentes!');
      setSchedulingQuote(null);
      await Promise.all([fetchQuotes(), fetchJobs()]);
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao agendar serviço.');
    } finally {
      setSchedulingBusy(false);
    }
  };

  const handleConfirmDeleteQuote = async () => {
    if (!quoteToDelete) return;
    try {
      await deleteAdminQuote(quoteToDelete.id);
      toast.success('Orçamento excluído.');
      setQuoteToDelete(null);
      await fetchQuotes();
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao excluir orçamento.');
    }
  };

  // Ações de Status
  const handleToggleStatus = async (job: OneOffJob, newStatus: 'pendente' | 'concluido') => {
    try {
      const { error } = await supabase
        .from('oneoffjobs')
        .update({ 
          status: newStatus,
          updated_at: new Date().toISOString()
        })
        .eq('id', job.id);

      if (error) throw error;
      await fetchJobs();

      // Notifica o administrador via push caso o status seja concluído
      if (newStatus === 'concluido' && targetAdminId) {
        notifyAdminAttendanceFinished({
          adminId: targetAdminId,
          employeeId: job.employeeId || userProfile?.uid || targetAdminId,
          clientId: job.id,
          visitId: job.id,
          clientName: job.clientName,
          type: 'job'
        }).catch((e) => console.warn('[Push] Erro ao notificar conclusão de avulso:', e));
      }
    } catch (err: any) {
      console.error('[OneOffJobs] Erro ao atualizar status:', err);
      alert('Falha ao atualizar o status do serviço.');
    }
  };

  // Exclusão
  const handleDeleteClick = (id: string) => {
    setJobToDelete(id);
    setDeleteModalOpen(true);
  };

  const confirmDelete = async () => {
    if (!jobToDelete) return;
    try {
      const { error } = await supabase.from('oneoffjobs').delete().eq('id', jobToDelete);
      if (error) throw error;
      await fetchJobs();
      setDeleteModalOpen(false);
      setJobToDelete(null);
    } catch (err: any) {
      console.error('[OneOffJobs] Erro ao excluir:', err);
      alert('Não foi possível excluir o serviço avulso.');
    }
  };

  // Abertura de Navegação no Google Maps
  const handleOpenMap = (address: string) => {
    if (!address) return;
    const url = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  // WhatsApp
  const handleOpenWhatsApp = (phone: string, clientName: string) => {
    const clean = phone.replace(/[^0-9]/g, '');
    if (!clean) return;
    const fullPhone = clean.length <= 11 ? `55${clean}` : clean;
    const msg = encodeURIComponent(`Olá ${clientName}, tudo bem? Sou da RS Piscinas referente ao serviço agendado.`);
    window.open(`https://api.whatsapp.com/send?phone=${fullPhone}&text=${msg}`, '_blank', 'noopener,noreferrer');
  };

  // Filtragem dos serviços na interface
  const filteredJobs = useMemo(() => {
    return jobs.filter((job) => {
      // Filtro da aba
      const isConcluido = job.status === 'concluido';
      if (activeTab === 'pendentes' && isConcluido) return false;
      if (activeTab === 'concluidos' && !isConcluido) return false;

      // Filtro de colaborador
      if (selectedEmployeeFilter && job.employeeId !== selectedEmployeeFilter) {
        return false;
      }

      // Filtro de busca textual
      if (searchTerm.trim()) {
        const query = searchTerm.toLowerCase();
        const matchName = job.clientName.toLowerCase().includes(query);
        const matchAddress = job.address.toLowerCase().includes(query);
        const matchPhone = job.clientPhone.includes(query);
        if (!matchName && !matchAddress && !matchPhone) return false;
      }

      return true;
    });
  }, [jobs, activeTab, selectedEmployeeFilter, searchTerm]);

  // Filtragem dos orçamentos na aba Orçamentos
  const filteredQuotes = useMemo(() => {
    return quotes.filter((q) => {
      if (!searchTerm.trim()) return true;
      const query = searchTerm.toLowerCase();
      return (
        q.clientName.toLowerCase().includes(query) ||
        q.title.toLowerCase().includes(query) ||
        (q.address || '').toLowerCase().includes(query) ||
        (q.clientPhone || '').includes(query)
      );
    });
  }, [quotes, searchTerm]);

  // Contadores para as abas
  const pendentesCount = useMemo(() => jobs.filter(j => j.status !== 'concluido').length, [jobs]);
  const concluidosCount = useMemo(() => jobs.filter(j => j.status === 'concluido').length, [jobs]);
  const approvedQuotesCount = useMemo(() => quotes.filter(q => q.status === 'aprovado').length, [quotes]);
  const openQuotesCount = useMemo(() => quotes.filter(q => q.status === 'pendente' || q.status === 'aprovado').length, [quotes]);

  return (
    <div className="space-y-6 max-w-7xl mx-auto pb-12">
      {/* Cabeçalho */}
      <div className="rs-card overflow-hidden">
        <div className="h-1.5 bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />
        <div className="p-5 sm:p-6 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shadow-xs shrink-0">
              <Briefcase size={22} />
            </div>
            <div>
              <h1 className="text-xl sm:text-2xl font-bold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight">Serviços Avulsos</h1>
              <p className="text-[#6B6782] dark:text-[#A39AB8] text-sm">Gerencie ordens de serviço pontuais e visitas avulsas</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto justify-end">
            <button
              onClick={() => {
                fetchJobs(true);
                fetchQuotes();
                fetchEmployees();
              }}
              disabled={isRefreshing}
              className="flex items-center justify-center bg-white dark:bg-[#1E192B] border border-[#D8D0E8] dark:border-[#362E4D] text-[#5B21B6] dark:text-[#C4B5FD] px-3 py-2 rounded-lg hover:bg-[#F5F0FF] dark:hover:bg-[#2A223D] transition-all font-semibold text-sm shrink-0 disabled:opacity-60 cursor-pointer"
              title="Atualizar lista de avulsos e orçamentos"
            >
              <RefreshCw size={16} className={`mr-1.5 text-[#6B21A8] dark:text-[#C4B5FD] ${isRefreshing ? 'animate-spin' : ''}`} />
              <span>{isRefreshing ? 'Atualizando...' : 'Atualizar'}</span>
            </button>

            <button
              onClick={handleOpenNewQuoteModal}
              className="flex items-center px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg transition-colors text-sm font-semibold shadow-xs whitespace-nowrap cursor-pointer"
            >
              <FileText size={16} className="mr-1.5" />
              Novo Orçamento
            </button>

            <button
              onClick={handleOpenCreateModal}
              className="flex items-center px-4 py-2 bg-[#6B21A8] hover:bg-[#581C87] text-white rounded-lg transition-colors text-sm font-semibold shadow-xs whitespace-nowrap cursor-pointer"
            >
              <Plus size={18} className="mr-1.5" />
              Novo Serviço Avulso
            </button>
          </div>
        </div>
      </div>

      {/* Abas e Filtros de Pesquisa */}
      <div className="sticky top-0 z-20 rs-card p-4 sm:p-5 space-y-4">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 border-b border-[#EFEBF7] dark:border-[#2C2540] pb-3">
          {/* Abas */}
          <div className="flex flex-wrap gap-1.5">
            <button
              onClick={() => setActiveTab('pendentes')}
              className={`pb-2 px-3.5 text-sm font-semibold transition-all border-b-2 flex items-center gap-2 cursor-pointer ${
                activeTab === 'pendentes'
                  ? 'border-[#6B21A8] text-[#6B21A8] dark:border-[#C084FC] dark:text-[#E9D5FF]'
                  : 'border-transparent text-[#6B6782] dark:text-[#A39AB8] hover:text-[#1E1B2E] dark:hover:text-[#F4F1FA]'
              }`}
            >
              <span>Pendentes / Em Rota</span>
              <span className={`text-xs px-2 py-0.5 rounded-full font-bold tabular-nums ${
                activeTab === 'pendentes' ? 'bg-[#F3E8FF] text-[#6B21A8] dark:bg-[#2A223D] dark:text-[#E9D5FF]' : 'bg-[#F5F4F9] text-[#6B6782] dark:bg-[#1E192B] dark:text-[#A39AB8]'
              }`}>
                {pendentesCount}
              </span>
            </button>

            <button
              onClick={() => setActiveTab('orcamentos')}
              className={`pb-2 px-3.5 text-sm font-semibold transition-all border-b-2 flex items-center gap-2 cursor-pointer ${
                activeTab === 'orcamentos'
                  ? 'border-[#6B21A8] text-[#6B21A8] dark:border-[#C084FC] dark:text-[#E9D5FF]'
                  : 'border-transparent text-[#6B6782] dark:text-[#A39AB8] hover:text-[#1E1B2E] dark:hover:text-[#F4F1FA]'
              }`}
            >
              <span>Orçamentos</span>
              <span className={`text-xs px-2 py-0.5 rounded-full font-bold tabular-nums ${
                approvedQuotesCount > 0
                  ? 'bg-emerald-100 text-emerald-800'
                  : activeTab === 'orcamentos'
                  ? 'bg-[#F3E8FF] text-[#6B21A8] dark:bg-[#2A223D] dark:text-[#E9D5FF]'
                  : 'bg-[#F5F4F9] text-[#6B6782] dark:bg-[#1E192B] dark:text-[#A39AB8]'
              }`}>
                {approvedQuotesCount > 0 ? `${approvedQuotesCount} aprovado${approvedQuotesCount > 1 ? 's' : ''}` : openQuotesCount}
              </span>
            </button>

            <button
              onClick={() => setActiveTab('concluidos')}
              className={`pb-2 px-3.5 text-sm font-semibold transition-all border-b-2 flex items-center gap-2 cursor-pointer ${
                activeTab === 'concluidos'
                  ? 'border-[#6B21A8] text-[#6B21A8] dark:border-[#C084FC] dark:text-[#E9D5FF]'
                  : 'border-transparent text-[#6B6782] dark:text-[#A39AB8] hover:text-[#1E1B2E] dark:hover:text-[#F4F1FA]'
              }`}
            >
              <span>Concluídos</span>
              <span className={`text-xs px-2 py-0.5 rounded-full font-bold tabular-nums ${
                activeTab === 'concluidos' ? 'bg-[#F3E8FF] text-[#6B21A8] dark:bg-[#2A223D] dark:text-[#E9D5FF]' : 'bg-[#F5F4F9] text-[#6B6782] dark:bg-[#1E192B] dark:text-[#A39AB8]'
              }`}>
                {concluidosCount}
              </span>
            </button>
          </div>

          {/* Filtro por Colaborador */}
          <div className="flex items-center gap-2 w-full md:w-auto">
            <Filter size={16} className="text-slate-400 shrink-0" />
            <select
              value={selectedEmployeeFilter}
              onChange={(e) => setSelectedEmployeeFilter(e.target.value)}
              className="text-xs bg-[#FAF9FC] dark:bg-[#1E192B] border border-[#DDD6EB] dark:border-[#362E4D] text-[#1E1B2E] dark:text-[#F4F1FA] rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] w-full md:w-56"
            >
              <option value="">Todos os colaboradores</option>
              {employees.map((emp) => (
                <option key={emp.id} value={emp.id}>
                  {emp.name} {emp.role === 'admin' ? '(Admin)' : ''}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Campo de Busca Rápida */}
        <div className="relative">
          <Search size={18} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#948FA8]" />
          <input
            type="text"
            placeholder="Buscar serviço por cliente, endereço ou telefone..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full pl-10 pr-4 py-2 bg-[#FAF9FC] dark:bg-[#1E192B] border border-[#DDD6EB] dark:border-[#362E4D] rounded-lg text-sm text-[#1E1B2E] dark:text-[#F4F1FA] placeholder-[#948FA8] focus:outline-none focus:bg-white dark:focus:bg-[#171321] focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8]"
          />
        </div>
      </div>

      {/* Grid de Orçamentos Avulsos */}
      {activeTab === 'orcamentos' ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {filteredQuotes.map((quote) => {
            const isApproved = quote.status === 'aprovado';
            const isPending = quote.status === 'pendente';
            const isScheduled = quote.status === 'agendado';
            const isRejected = quote.status === 'recusado';
            const formattedPrice = Number(quote.price || 0).toLocaleString('pt-BR', {
              style: 'currency',
              currency: 'BRL',
            });

            return (
              <div
                key={quote.id}
                className={`rs-card p-6 flex flex-col justify-between ${
                  isApproved
                    ? 'border-emerald-300 ring-1 ring-emerald-200/70'
                    : isRejected
                    ? 'border-red-200'
                    : ''
                }`}
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="text-base font-bold text-[#1E1B2E] dark:text-[#F4F1FA] leading-snug">
                        {quote.title}
                      </h3>
                      <p className="text-xs font-semibold text-[#6B6782] mt-0.5">{quote.clientName}</p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleOpenEditQuoteModal(quote)}
                        className="p-1.5 text-[#948FA8] hover:text-[#6B21A8] hover:bg-[#F5F0FF] rounded-lg transition-colors cursor-pointer"
                        title="Editar orçamento"
                      >
                        <Edit size={16} />
                      </button>
                      <button
                        type="button"
                        onClick={() => setQuoteToDelete(quote)}
                        className="p-1.5 text-[#948FA8] hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors cursor-pointer"
                        title="Excluir orçamento"
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  </div>

                  {/* Badge de Status */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {isApproved && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800">
                        <CheckCircle size={12} /> Aprovado · Pronto para agendar
                      </span>
                    )}
                    {isPending && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-800">
                        <Clock size={12} /> Aguardando aprovação
                      </span>
                    )}
                    {isScheduled && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-[#F3E8FF] text-[#6B21A8]">
                        <Calendar size={12} /> Agendado ({formatDateDisplay(quote.scheduledDate)})
                      </span>
                    )}
                    {isRejected && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-red-100 text-red-700">
                        <XCircle size={12} /> Recusado pelo cliente
                      </span>
                    )}
                    {quote.clientId && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#F5F0FF] text-[#5B21B6] border border-[#E6DCF8]">
                        Visível no Portal
                      </span>
                    )}
                  </div>

                  {quote.description && (
                    <p className="text-xs text-[#6B6782] line-clamp-3 whitespace-pre-line leading-relaxed">
                      {quote.description}
                    </p>
                  )}

                  {quote.items && quote.items.length > 0 && (
                    <div className="rounded-xl bg-[#FAF9FC] border border-[#EFEBF7] px-3 py-2 space-y-1 text-xs">
                      {quote.items.slice(0, 4).map((it, idx) => (
                        <div key={idx} className="flex justify-between gap-2 text-[#1E1B2E]">
                          <span className="truncate">{it.description}</span>
                          <span className="font-semibold tabular-nums shrink-0">
                            R$ {it.amount.toFixed(2)}
                          </span>
                        </div>
                      ))}
                      {quote.items.length > 4 && (
                        <p className="text-[11px] text-[#6B6782]">+{quote.items.length - 4} item(ns)</p>
                      )}
                    </div>
                  )}

                  <div className="space-y-1.5 pt-1 text-xs text-[#6B6782] border-t border-[#EFEBF7]">
                    <div className="flex items-center justify-between pt-1">
                      <span className="font-semibold text-[#6B6782]">Valor do orçamento:</span>
                      <span className="text-base font-black text-emerald-700 tabular-nums">
                        {formattedPrice}
                      </span>
                    </div>
                    {quote.address && (
                      <div className="flex items-start gap-1.5">
                        <MapPin size={13} className="text-[#6B21A8] shrink-0 mt-0.5" />
                        <span className="line-clamp-2">{quote.address}</span>
                      </div>
                    )}
                    {quote.validUntil && (
                      <div className="flex items-center gap-1.5">
                        <Calendar size={13} className="text-[#6B21A8] shrink-0" />
                        <span>Validade: <strong>{formatDateDisplay(quote.validUntil)}</strong></span>
                      </div>
                    )}
                    {isApproved && quote.approvedAt && (
                      <p className="text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5">
                        Aprovado por <strong>{quote.approvedByName || quote.clientName}</strong> via{' '}
                        {quote.approvalChannel === 'portal' ? 'Portal do Cliente' : 'Link WhatsApp'} em{' '}
                        {new Date(quote.approvedAt).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}.
                      </p>
                    )}
                    {isRejected && quote.rejectionReason && (
                      <p className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5">
                        Motivo: {quote.rejectionReason}
                      </p>
                    )}
                  </div>
                </div>

                {/* Botões de ação do orçamento */}
                <div className="pt-4 mt-4 border-t border-[#EFEBF7] space-y-2">
                  {(isApproved || isPending) && (
                    <button
                      type="button"
                      onClick={() => handleOpenScheduleQuoteModal(quote)}
                      className={`w-full py-2.5 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                        isApproved
                          ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs'
                          : 'bg-[#F5F0FF] hover:bg-[#EDE9FE] text-[#5B21B6] border border-[#DDD6EB]'
                      }`}
                    >
                      <CalendarPlus size={15} />
                      {isApproved ? 'Agendar Serviço Aprovado' : 'Agendar Diretamente'}
                    </button>
                  )}

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => handleSendQuoteWhatsApp(quote)}
                      className="py-2 px-2.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <Send size={13} />
                      WhatsApp
                    </button>
                    <button
                      type="button"
                      onClick={() => handleCopyQuoteLink(quote)}
                      className="py-2 px-2.5 rounded-lg bg-white hover:bg-[#FAF9FC] text-[#1E1B2E] border border-[#DDD6EB] text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                    >
                      {copiedQuoteId === quote.id ? (
                        <>
                          <Check size={13} className="text-emerald-600" />
                          Copiado
                        </>
                      ) : (
                        <>
                          <Copy size={13} className="text-[#6B21A8]" />
                          Copiar Link
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}

          {filteredQuotes.length === 0 && (
            <div className="col-span-full py-16 text-center text-slate-500 bg-white rounded-2xl border border-slate-200 space-y-3">
              <FileText size={40} className="mx-auto text-slate-300" />
              <div>
                <h4 className="text-base font-bold text-slate-700">Nenhum orçamento avulso cadastrado</h4>
                <p className="text-xs text-slate-400 mt-1">
                  Crie um orçamento para enviar o link de aprovação no WhatsApp e liberar no Portal do Cliente.
                </p>
              </div>
              <button
                type="button"
                onClick={handleOpenNewQuoteModal}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
              >
                <Plus size={15} /> Criar Primeiro Orçamento
              </button>
            </div>
          )}
        </div>
      ) : (
      /* Grid de Serviços Avulsos */
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
        {filteredJobs.map((job) => {
          const assignedEmployee = employees.find((e) => e.id === job.employeeId);
          const isFinished = job.status === 'concluido';
          const isOngoing = job.status === 'em_andamento';

          return (
            <div
              key={job.id}
              className={`rs-card rs-card-interactive p-6 flex flex-col justify-between ${
                isFinished 
                  ? 'border-emerald-200 dark:border-emerald-800/60' 
                  : isOngoing 
                    ? 'border-amber-200 dark:border-amber-800/60' 
                    : ''
              }`}
            >
              <div>
                {/* Cabeçalho do Card */}
                <div className="flex justify-between items-start mb-3 gap-2">
                  <div>
                    <h3 className="text-lg font-bold text-[#1E1B2E] dark:text-[#F4F1FA] leading-snug">{job.clientName}</h3>
                    <div className="flex items-center gap-2 mt-1">
                      <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold ${
                        isFinished 
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300' 
                          : isOngoing 
                            ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300' 
                            : 'bg-[#F3E8FF] text-[#6B21A8] dark:bg-[#2A223D] dark:text-[#E9D5FF]'
                      }`}>
                        {isFinished ? 'Concluído' : isOngoing ? 'Em Atendimento' : 'Pendente'}
                      </span>

                      {job.returnDate && (
                        <span className="text-[11px] font-semibold text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 px-2 py-0.5 rounded border border-amber-200 dark:border-amber-800/60">
                          Retorno: {formatDateDisplay(job.returnDate)}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Ações Rápidas */}
                  <div className="flex items-center space-x-1 shrink-0">
                    <button
                      onClick={() => handleToggleStatus(job, isFinished ? 'pendente' : 'concluido')}
                      className={`p-1.5 rounded-lg transition-colors ${
                        isFinished
                          ? 'text-[#948FA8] hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-950/40'
                          : 'text-[#948FA8] hover:text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                      }`}
                      title={isFinished ? 'Reabrir serviço como pendente' : 'Marcar serviço como concluído'}
                    >
                      {isFinished ? <RotateCcw size={18} /> : <CheckCircle size={18} />}
                    </button>

                    <button
                      onClick={() => handleOpenEditModal(job)}
                      className="p-1.5 text-[#948FA8] hover:text-[#6B21A8] dark:hover:text-[#C4B5FD] hover:bg-[#F5F0FF] dark:hover:bg-[#2A223D] rounded-lg transition-colors"
                      title="Editar serviço avulso"
                    >
                      <Edit size={18} />
                    </button>

                    <button
                      onClick={() => handleDeleteClick(job.id)}
                      className="p-1.5 text-[#948FA8] hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg transition-colors"
                      title="Excluir serviço avulso"
                    >
                      <Trash2 size={18} />
                    </button>
                  </div>
                </div>

                {/* Detalhes do Serviço */}
                <div className="space-y-2.5 text-sm text-[#6B6782] dark:text-[#A39AB8] my-4 border-t border-[#EFEBF7] dark:border-[#2C2540] pt-3">
                  {/* Endereço com botão de rota no Google Maps */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start text-xs leading-relaxed text-[#1E1B2E] dark:text-[#F4F1FA]">
                      <MapPin size={15} className="mr-1.5 mt-0.5 text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
                      <span>{job.address || 'Endereço não informado'}</span>
                    </div>
                    {job.address && (
                      <button
                        onClick={() => handleOpenMap(job.address)}
                        className="text-[11px] text-[#6B21A8] dark:text-[#E9D5FF] hover:text-[#581C87] font-semibold flex items-center gap-1 shrink-0 bg-[#F3E8FF] dark:bg-[#2A223D] px-2 py-0.5 rounded hover:bg-[#E9D5FF] dark:hover:bg-[#382C54] transition-colors"
                        title="Abrir no Google Maps / Waze"
                      >
                        <ExternalLink size={11} /> Mapa
                      </button>
                    )}
                  </div>

                  {/* Telefone com atalho do WhatsApp */}
                  {job.clientPhone && (
                    <div className="flex items-center justify-between text-xs">
                      <div className="flex items-center text-slate-700 dark:text-[#D5CEE8]">
                        <Phone size={14} className="mr-1.5 text-slate-400 shrink-0" />
                        <span>{job.clientPhone}</span>
                      </div>
                      <button
                        onClick={() => handleOpenWhatsApp(job.clientPhone, job.clientName)}
                        className="text-[11px] text-emerald-700 dark:text-emerald-300 hover:text-emerald-900 font-semibold flex items-center gap-1 bg-emerald-50 dark:bg-emerald-950/50 px-2 py-0.5 rounded hover:bg-emerald-100 dark:hover:bg-emerald-900/50 transition-colors"
                        title="Enviar mensagem no WhatsApp"
                      >
                        <MessageCircle size={12} /> WhatsApp
                      </button>
                    </div>
                  )}

                  {/* Data da Visita */}
                  <div className="flex items-center text-xs text-[#1E1B2E] dark:text-[#F4F1FA]">
                    <Calendar size={14} className="mr-1.5 text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
                    <span>Data Prevista: <strong>{formatDateDisplay(job.date)}</strong></span>
                  </div>

                  {/* Valor Cobrado */}
                  <div className="flex items-center text-xs text-[#1E1B2E] dark:text-[#F4F1FA]">
                    <DollarSign size={14} className="mr-1.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <span>Valor: <strong className="text-emerald-700 dark:text-emerald-400 text-sm tabular-nums">R$ {job.price.toFixed(2)}</strong></span>
                  </div>

                  {/* Colaborador Responsável */}
                  <div className="flex items-center text-xs text-[#1E1B2E] dark:text-[#F4F1FA]">
                    <User size={14} className="mr-1.5 text-[#7C3AED] dark:text-[#C4B5FD] shrink-0" />
                    <span>Técnico: <strong>{assignedEmployee ? assignedEmployee.name : 'Sem colaborador atribuído'}</strong></span>
                  </div>
                </div>

                {/* Relatório Técnico da Conclusão */}
                {job.report && (
                  <div className="mt-3 p-3 bg-[#FAF9FC] rounded-xl border border-[#E6E2F0] text-xs text-[#1E1B2E] space-y-2">
                    <div className="flex items-center gap-1 font-semibold text-[#2E0B5C]">
                      <Clock size={12} className="text-[#6B21A8]" />
                      <span>Relatório do Atendimento:</span>
                    </div>
                    <p className="whitespace-pre-line text-[#6B6782] italic">"{job.report}"</p>
                    
                    {/* Galeria de Fotos da Piscina Anexadas pelo Técnico */}
                    {(() => {
                      const photos = extractPhotoUrls(job.report);
                      if (photos.length === 0) return null;
                      return (
                        <div className="pt-2 border-t border-[#EFEBF7]">
                          <p className="font-semibold text-[#1E1B2E] text-[11px] mb-1.5 flex items-center gap-1">
                            <Camera size={12} className="text-[#6B21A8]" /> Fotos da Piscina ({photos.length}):
                          </p>
                          <div className="flex flex-wrap gap-2">
                            {photos.map((photoUrl, pIdx) => (
                              <a
                                key={pIdx}
                                href={photoUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="group relative block w-14 h-14 rounded-lg overflow-hidden border border-[#E6E2F0] hover:border-[#6B21A8] shadow-xs transition-all"
                                title="Clique para abrir e ampliar a foto da piscina"
                              >
                                <img
                                  src={photoUrl}
                                  alt={`Foto ${pIdx + 1}`}
                                  className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                                  loading="lazy"
                                />
                                <div className="absolute inset-0 bg-black/25 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white text-[10px]">
                                  <ExternalLink size={12} />
                                </div>
                              </a>
                            ))}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>

              {/* Rodapé do Card com Data de Registro */}
              <div className="pt-3 border-t border-slate-100 flex items-center justify-between text-[11px] text-slate-400 mt-2">
                <span>Criado em: {formatDateDisplay(job.createdAt)}</span>
                {isFinished && (
                  <span className="text-emerald-600 font-bold flex items-center gap-1">
                    <CheckCircle size={12} /> Concluído
                  </span>
                )}
              </div>
            </div>
          );
        })}

        {filteredJobs.length === 0 && (
          <div className="col-span-full py-16 text-center text-slate-500 bg-white rounded-2xl border border-slate-200">
            <Briefcase size={40} className="mx-auto text-slate-300 mb-3" />
            <h4 className="text-base font-bold text-slate-700">Nenhum serviço avulso encontrado</h4>
            <p className="text-xs text-slate-400 mt-1">
              {searchTerm || selectedEmployeeFilter
                ? 'Nenhum resultado corresponde aos filtros aplicados.'
                : activeTab === 'pendentes'
                  ? 'Todos os serviços avulsos foram concluídos!'
                  : 'Nenhum serviço avulso concluído até o momento.'}
            </p>
          </div>
        )}
      </div>
      )}

      {/* Modal de Criação / Edição */}
      {isModalOpen && (
        <div className="fixed inset-0 bg-[#1E1B2E]/60 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl p-6 max-w-lg w-full shadow-2xl border border-[#E6E2F0]">
            <div className="flex items-center justify-between pb-3 mb-4 border-b border-[#EFEBF7]">
              <h2 className="text-xl font-bold text-[#1E1B2E]">
                {editingJob ? 'Editar Serviço Avulso' : 'Novo Serviço Avulso'}
              </h2>
              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                className="text-[#948FA8] hover:text-[#1E1B2E] p-1"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                  Nome do Cliente / Identificação do Local *
                </label>
                <input
                  required
                  type="text"
                  placeholder="Ex: João da Silva ou Condomínio Damha Casa 4"
                  value={formData.clientName}
                  onChange={(e) => setFormData({ ...formData, clientName: e.target.value })}
                  className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                  Telefone / WhatsApp (Opcional)
                </label>
                <input
                  type="text"
                  placeholder="Ex: 67999999999"
                  value={formData.clientPhone}
                  onChange={(e) => setFormData({ ...formData, clientPhone: e.target.value })}
                  className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                  Endereço Completo do Serviço *
                </label>
                <textarea
                  required
                  rows={2}
                  placeholder="Ex: Rua das Flores, 123 - Bairro Jardim, Campo Grande - MS"
                  value={formData.address}
                  onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                  className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none resize-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                    Data da Visita *
                  </label>
                  <input
                    required
                    type="date"
                    value={formData.date}
                    onChange={(e) => setFormData({ ...formData, date: e.target.value })}
                    className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                    Valor Cobrado (R$) *
                  </label>
                  <input
                    required
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder="0.00"
                    value={formData.price}
                    onChange={(e) => setFormData({ ...formData, price: e.target.value })}
                    className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                  Colaborador Responsável pela Execução
                </label>
                <select
                  value={formData.employeeId}
                  onChange={(e) => setFormData({ ...formData, employeeId: e.target.value })}
                  className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none bg-white"
                >
                  <option value="">Sem colaborador atribuído (Aparece para todos na data)</option>
                  {employees.map((emp) => (
                    <option key={emp.id} value={emp.id}>
                      {emp.name} {emp.role === 'admin' ? '(Administrador)' : emp.role === 'manager' ? '(Gestor)' : '(Colaborador)'}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex space-x-3 pt-4 border-t border-[#EFEBF7] mt-4">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="flex-1 px-4 py-2.5 bg-white border border-[#D8D0E8] hover:bg-[#F5F0FF] text-[#5B21B6] rounded-lg font-semibold text-sm transition-colors"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={loading}
                  className="flex-1 px-4 py-2.5 bg-[#6B21A8] hover:bg-[#581C87] text-white rounded-lg font-semibold text-sm transition-colors disabled:opacity-50 shadow-xs"
                >
                  {loading ? 'Salvando...' : editingJob ? 'Salvar Alterações' : 'Criar Serviço'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal de Confirmação de Exclusão */}
      {deleteModalOpen && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl p-6 max-w-sm w-full shadow-2xl border border-slate-100">
            <h3 className="text-lg font-bold text-slate-900 mb-2">Excluir Serviço Avulso</h3>
            <p className="text-sm text-slate-600 mb-6">
              Tem certeza de que deseja excluir permanentemente este serviço avulso? Esta ação não pode ser desfeita.
            </p>
            <div className="flex justify-end space-x-3">
              <button
                onClick={() => setDeleteModalOpen(false)}
                className="px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100 rounded-xl transition-colors"
              >
                Cancelar
              </button>
              <button
                onClick={confirmDelete}
                className="px-4 py-2 text-sm font-semibold bg-red-600 hover:bg-red-700 text-white rounded-xl transition-colors shadow-sm"
              >
                Excluir
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Criação / Edição de Orçamento Avulso */}
      {quoteModalOpen && (
        <div className="fixed inset-0 bg-[#1E1B2E]/60 backdrop-blur-sm flex items-center justify-center p-4 z-50 overflow-y-auto">
          <div className="bg-white rounded-2xl p-6 max-w-xl w-full shadow-2xl border border-[#E6E2F0] my-8 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-3 mb-4 border-b border-[#EFEBF7]">
              <div>
                <h2 className="text-lg font-bold text-[#1E1B2E]">
                  {editingQuote ? 'Editar Orçamento Avulso' : 'Novo Orçamento de Serviço Avulso'}
                </h2>
                <p className="text-xs text-[#6B6782]">
                  O cliente pode aprovar pelo link direto no WhatsApp ou pelo Portal do Cliente.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setQuoteModalOpen(false)}
                className="text-[#948FA8] hover:text-[#1E1B2E] p-1 cursor-pointer"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveQuote} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                  Vincular a um Cliente Cadastrado (Opcional — exibe no Portal do Cliente)
                </label>
                <select
                  value={quoteForm.clientId}
                  onChange={(e) => handleSelectLinkedClientForQuote(e.target.value)}
                  className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm bg-white focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                >
                  <option value="">Cliente avulso (não cadastrado / apenas link WhatsApp)</option>
                  {adminClients.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} {c.phone ? `(${c.phone})` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                    Nome do Cliente *
                  </label>
                  <input
                    required
                    type="text"
                    placeholder="Ex: Maria Oliveira"
                    value={quoteForm.clientName}
                    onChange={(e) => setQuoteForm({ ...quoteForm, clientName: e.target.value })}
                    className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                    WhatsApp do Cliente
                  </label>
                  <input
                    type="text"
                    placeholder="Ex: 67999999999"
                    value={quoteForm.clientPhone}
                    onChange={(e) => setQuoteForm({ ...quoteForm, clientPhone: e.target.value })}
                    className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                  Título do Serviço *
                </label>
                <input
                  required
                  type="text"
                  placeholder="Ex: Tratamento de Choque + Troca de Areia do Filtro"
                  value={quoteForm.title}
                  onChange={(e) => setQuoteForm({ ...quoteForm, title: e.target.value })}
                  className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                  Endereço do Atendimento
                </label>
                <input
                  type="text"
                  placeholder="Ex: Rua das Palmeiras, 450 - Jardim dos Estados"
                  value={quoteForm.address}
                  onChange={(e) => setQuoteForm({ ...quoteForm, address: e.target.value })}
                  className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                  Descrição Detalhada (Escopo e Observações)
                </label>
                <textarea
                  rows={3}
                  placeholder="Descreva o que será executado, produtos inclusos e prazo estimado..."
                  value={quoteForm.description}
                  onChange={(e) => setQuoteForm({ ...quoteForm, description: e.target.value })}
                  className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none resize-none"
                />
              </div>

              {/* Itens discriminados opcionais */}
              <div className="rounded-xl bg-[#FAF9FC] border border-[#EFEBF7] p-3.5 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-[#1E1B2E]">Itens Discriminados (Opcional)</span>
                  <button
                    type="button"
                    onClick={() =>
                      setQuoteForm((prev) => ({
                        ...prev,
                        items: [...prev.items, { description: '', amount: '' }],
                      }))
                    }
                    className="text-xs font-bold text-[#6B21A8] hover:text-[#581C87] flex items-center gap-1 cursor-pointer"
                  >
                    <Plus size={13} /> Adicionar item
                  </button>
                </div>

                {quoteForm.items.map((item, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <input
                      type="text"
                      placeholder="Descrição do item"
                      value={item.description}
                      onChange={(e) => {
                        const next = [...quoteForm.items];
                        next[idx] = { ...next[idx], description: e.target.value };
                        setQuoteForm({ ...quoteForm, items: next });
                      }}
                      className="flex-1 px-2.5 py-1.5 text-xs border border-[#DDD6EB] rounded-lg bg-white outline-none focus:border-[#6B21A8]"
                    />
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="R$ 0,00"
                      value={item.amount}
                      onChange={(e) => {
                        const next = [...quoteForm.items];
                        next[idx] = { ...next[idx], amount: e.target.value };
                        const sum = next.reduce((acc, it) => acc + (parseFloat(it.amount) || 0), 0);
                        setQuoteForm({
                          ...quoteForm,
                          items: next,
                          price: sum > 0 ? sum.toFixed(2) : quoteForm.price,
                        });
                      }}
                      className="w-28 px-2.5 py-1.5 text-xs border border-[#DDD6EB] rounded-lg bg-white outline-none focus:border-[#6B21A8] font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const next = quoteForm.items.filter((_, i) => i !== idx);
                        const sum = next.reduce((acc, it) => acc + (parseFloat(it.amount) || 0), 0);
                        setQuoteForm({
                          ...quoteForm,
                          items: next,
                          price: next.length > 0 && sum > 0 ? sum.toFixed(2) : quoteForm.price,
                        });
                      }}
                      className="p-1.5 text-red-500 hover:bg-red-50 rounded-lg cursor-pointer"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                    Valor Total (R$) *
                  </label>
                  <input
                    required
                    type="number"
                    step="0.01"
                    min="0.01"
                    placeholder="0.00"
                    value={quoteForm.price}
                    onChange={(e) => setQuoteForm({ ...quoteForm, price: e.target.value })}
                    className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm font-mono focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                    Validade do Orçamento
                  </label>
                  <input
                    type="date"
                    value={quoteForm.validUntil}
                    onChange={(e) => setQuoteForm({ ...quoteForm, validUntil: e.target.value })}
                    className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                  />
                </div>
              </div>

              <div className="flex space-x-3 pt-4 border-t border-[#EFEBF7]">
                <button
                  type="button"
                  onClick={() => setQuoteModalOpen(false)}
                  className="flex-1 px-4 py-2.5 bg-white border border-[#D8D0E8] hover:bg-[#F5F0FF] text-[#5B21B6] rounded-lg font-semibold text-sm transition-colors cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={savingQuote}
                  className="flex-1 px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-semibold text-sm transition-colors disabled:opacity-50 shadow-xs cursor-pointer"
                >
                  {savingQuote ? 'Salvando...' : editingQuote ? 'Salvar Orçamento' : 'Criar Orçamento'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal de Agendamento Manual a partir de Orçamento Aprovado */}
      {schedulingQuote && (
        <div className="fixed inset-0 bg-[#1E1B2E]/60 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl p-6 max-w-md w-full shadow-2xl border border-[#E6E2F0]">
            <h3 className="text-lg font-bold text-[#1E1B2E] mb-1">Agendar Serviço Avulso</h3>
            <p className="text-xs text-[#6B6782] mb-4">
              <strong>{schedulingQuote.title}</strong> · {schedulingQuote.clientName} (
              {Number(schedulingQuote.price || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })})
            </p>
            <form onSubmit={handleConfirmScheduleQuote} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                  Data do Atendimento *
                </label>
                <input
                  required
                  type="date"
                  value={scheduleDate}
                  onChange={(e) => setScheduleDate(e.target.value)}
                  className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-[#1E1B2E] mb-1">
                  Técnico Responsável
                </label>
                <select
                  value={scheduleEmployeeId}
                  onChange={(e) => setScheduleEmployeeId(e.target.value)}
                  className="w-full px-3.5 py-2 border border-[#DDD6EB] rounded-lg text-sm bg-white focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
                >
                  <option value="">Sem colaborador atribuído (Visível na data)</option>
                  {employees.map((emp) => (
                    <option key={emp.id} value={emp.id}>
                      {emp.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setSchedulingQuote(null)}
                  className="flex-1 py-2.5 text-sm font-semibold text-[#6B6782] hover:bg-gray-100 rounded-xl cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={schedulingBusy}
                  className="flex-1 py-2.5 text-sm font-bold bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl shadow-xs disabled:opacity-50 cursor-pointer"
                >
                  {schedulingBusy ? 'Agendando...' : 'Confirmar Agendamento'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal de Confirmação de Exclusão de Orçamento */}
      {quoteToDelete && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl p-6 max-w-sm w-full shadow-2xl border border-slate-100">
            <h3 className="text-lg font-bold text-slate-900 mb-2">Excluir Orçamento</h3>
            <p className="text-sm text-slate-600 mb-6">
              Deseja excluir o orçamento <strong>{quoteToDelete.title}</strong>? O link enviado ao cliente deixará de funcionar.
            </p>
            <div className="flex justify-end space-x-3">
              <button
                onClick={() => setQuoteToDelete(null)}
                className="px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100 rounded-xl transition-colors cursor-pointer"
              >
                Cancelar
              </button>
              <button
                onClick={handleConfirmDeleteQuote}
                className="px-4 py-2 text-sm font-semibold bg-red-600 hover:bg-red-700 text-white rounded-xl transition-colors shadow-sm cursor-pointer"
              >
                Excluir
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
