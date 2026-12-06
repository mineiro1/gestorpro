import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Search,
  X,
  Users,
  Map,
  Bell,
  Home,
  Contact,
  Package,
  MessageSquare,
  Receipt,
  BarChart3,
  UserCircle,
  History,
  Briefcase,
  Settings,
  Store,
  Wrench,
  ArrowRight,
  Loader2,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';

interface GlobalQuickSearchProps {
  isOpen: boolean;
  onClose: () => void;
  availableClients?: any[];
  onSelectClientPortal?: (clientId: string) => void;
}

interface SearchResultItem {
  id: string;
  category: 'Página' | 'Cliente' | 'Serviço Avulso' | 'Meu Cadastro';
  title: string;
  subtitle?: string;
  icon: any;
  action: () => void;
}

export default function GlobalQuickSearch({
  isOpen,
  onClose,
  availableClients = [],
  onSelectClientPortal,
}: GlobalQuickSearchProps) {
  const { userProfile, isAdmin, isManager, isClient } = useAuth();
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);

  const [query, setQuery] = useState('');
  const [clients, setClients] = useState<any[]>([]);
  const [jobs, setJobs] = useState<any[]>([]);
  const [loadingData, setLoadingData] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const adminId = userProfile?.role === 'admin' ? userProfile.uid : userProfile?.adminId;

  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    setActiveIndex(0);
    setTimeout(() => inputRef.current?.focus(), 30);

    if (isClient || !adminId) return;

    let cancelled = false;
    const loadSearchableEntities = async () => {
      setLoadingData(true);
      try {
        const [clientsRes, jobsRes] = await Promise.all([
          supabase
            .from('clients')
            .select('id, name, phone, address, neighborhood, city, due_date, active')
            .eq('admin_id', adminId)
            .order('name', { ascending: true })
            .limit(300),
          supabase
            .from('oneoffjobs')
            .select('id, client_name, title, address, date, status')
            .eq('admin_id', adminId)
            .neq('client_name', 'system_route_order')
            .order('date', { ascending: false })
            .limit(80),
        ]);

        if (!cancelled) {
          setClients(clientsRes.data || []);
          setJobs(jobsRes.data || []);
        }
      } catch (err) {
        console.warn('[GlobalQuickSearch] Erro ao carregar dados:', err);
      } finally {
        if (!cancelled) setLoadingData(false);
      }
    };

    loadSearchableEntities();
    return () => {
      cancelled = true;
    };
  }, [isOpen, adminId, isClient]);

  const navPages = useMemo(() => {
    const go = (path: string) => () => {
      navigate(path);
      onClose();
    };

    if (isClient) {
      return [
        { id: 'nav-panel', category: 'Página' as const, title: 'Meu Painel', subtitle: 'Visitas, status da piscina e pagamentos', icon: Home, action: go('/client-panel') },
        { id: 'nav-partners', category: 'Página' as const, title: 'Lojas Parceiras', subtitle: 'Lojas recomendadas pela RS Piscinas', icon: Store, action: go('/partners') },
        { id: 'nav-techs', category: 'Página' as const, title: 'Técnicos Parceiros', subtitle: 'Profissionais parceiros', icon: Wrench, action: go('/technicians') },
      ];
    }

    if (isAdmin || isManager) {
      const list: SearchResultItem[] = [
        { id: 'nav-dashboard', category: 'Página', title: 'Dashboard', subtitle: 'Resumo financeiro, metas e clientes VIP', icon: Home, action: go('/dashboard') },
        { id: 'nav-clients', category: 'Página', title: 'Clientes', subtitle: 'Cadastro, vencimentos e histórico', icon: Users, action: go('/clients') },
        { id: 'nav-routes', category: 'Página', title: 'Rotas de Atendimento', subtitle: 'Rota do dia e visitas em campo', icon: Map, action: go('/routes') },
        { id: 'nav-agenda', category: 'Página', title: 'Agenda Semanal', subtitle: 'Distribuição semanal de atendimentos', icon: Contact, action: go('/agenda') },
        { id: 'nav-billing', category: 'Página', title: 'Cobranças', subtitle: 'Faturas pendentes, atrasadas e baixas', icon: Bell, action: go('/billing') },
        { id: 'nav-messages', category: 'Página', title: 'Mensagens', subtitle: 'Atendimento WhatsApp e chat', icon: MessageSquare, action: go('/messages') },
        { id: 'nav-visits', category: 'Página', title: 'Histórico de Visitas', subtitle: 'Relatórios fotográficos e registros', icon: History, action: go('/visits') },
        { id: 'nav-jobs', category: 'Página', title: 'Serviços Avulsos', subtitle: 'Limpezas e atendimentos pontuais', icon: Briefcase, action: go('/one-off-jobs') },
        { id: 'nav-products', category: 'Página', title: 'Produtos', subtitle: 'Controle de insumos químicos', icon: Package, action: go('/products') },
        { id: 'nav-expenses', category: 'Página', title: 'Despesas', subtitle: 'Lançamentos e custos operacionais', icon: Receipt, action: go('/expenses') },
        { id: 'nav-reports', category: 'Página', title: 'Relatórios', subtitle: 'Balanço e desempenho mensal', icon: BarChart3, action: go('/reports') },
        { id: 'nav-employees', category: 'Página', title: 'Colaboradores', subtitle: 'Equipe técnica e permissões', icon: UserCircle, action: go('/employees') },
      ];
      if (isAdmin) {
        list.push({ id: 'nav-settings', category: 'Página', title: 'Configurações', subtitle: 'WhatsApp, integrações e empresa', icon: Settings, action: go('/settings') });
      }
      return list;
    }

    return [
      { id: 'nav-routes', category: 'Página' as const, title: 'Minhas Rotas', subtitle: 'Atendimentos programados do dia', icon: Map, action: go('/routes') },
      { id: 'nav-products', category: 'Página' as const, title: 'Produtos', subtitle: 'Consulta de insumos', icon: Package, action: go('/products') },
    ];
  }, [isClient, isAdmin, isManager, navigate, onClose]);

  const results = useMemo<SearchResultItem[]>(() => {
    const q = query.trim().toLowerCase();
    const qDigits = q.replace(/\D/g, '');
    const items: SearchResultItem[] = [];

    if (isClient && availableClients.length > 1) {
      availableClients.forEach((c) => {
        if (!q || (c.name || '').toLowerCase().includes(q)) {
          items.push({
            id: `portal-${c.id}`,
            category: 'Meu Cadastro',
            title: c.name || 'Cadastro',
            subtitle: c.phone || 'Alternar visualização do painel',
            icon: Users,
            action: () => {
              if (onSelectClientPortal) onSelectClientPortal(c.id);
              navigate('/client-panel');
              onClose();
            },
          });
        }
      });
    }

    // Matching clients
    if (!isClient && q.length >= 1) {
      const matchedClients = clients
        .filter((c) => {
          const nameMatch = (c.name || '').toLowerCase().includes(q);
          const addrMatch = `${c.address || ''} ${c.neighborhood || ''} ${c.city || ''}`.toLowerCase().includes(q);
          const phoneMatch = qDigits.length >= 3 && (c.phone || '').replace(/\D/g, '').includes(qDigits);
          return nameMatch || addrMatch || phoneMatch;
        })
        .slice(0, 8);

      matchedClients.forEach((c) => {
        const subtitleParts = [
          c.neighborhood || c.city || c.address,
          c.phone,
          c.active === false ? 'Inativo' : null,
        ].filter(Boolean);

        items.push({
          id: `client-${c.id}`,
          category: 'Cliente',
          title: c.name || 'Sem nome',
          subtitle: subtitleParts.join(' · ') || 'Abrir ficha do cliente',
          icon: Users,
          action: () => {
            if (isAdmin || isManager) {
              navigate(`/clients/${c.id}`);
            } else {
              navigate('/routes');
            }
            onClose();
          },
        });
      });

      const matchedJobs = jobs
        .filter((j) => {
          const haystack = `${j.client_name || ''} ${j.title || ''} ${j.address || ''}`.toLowerCase();
          return haystack.includes(q);
        })
        .slice(0, 4);

      matchedJobs.forEach((j) => {
        items.push({
          id: `job-${j.id}`,
          category: 'Serviço Avulso',
          title: j.client_name || j.title || 'Serviço Avulso',
          subtitle: [j.title, j.date ? j.date.split('-').reverse().join('/') : null].filter(Boolean).join(' · '),
          icon: Briefcase,
          action: () => {
            navigate('/one-off-jobs');
            onClose();
          },
        });
      });
    }

    // Matching navigation pages
    const matchedPages = q
      ? navPages.filter(
          (p) => p.title.toLowerCase().includes(q) || (p.subtitle || '').toLowerCase().includes(q)
        )
      : navPages.slice(0, 7);

    items.push(...matchedPages);
    return items;
  }, [query, clients, jobs, navPages, isClient, isAdmin, isManager, availableClients, navigate, onClose, onSelectClientPortal]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((prev) => (results.length > 0 ? (prev + 1) % results.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((prev) => (results.length > 0 ? (prev - 1 + results.length) % results.length : 0));
      } else if (e.key === 'Enter' && results[activeIndex]) {
        e.preventDefault();
        results[activeIndex].action();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, results, activeIndex, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[100] bg-[#140729]/65 backdrop-blur-xs flex items-start justify-center pt-16 sm:pt-24 px-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Busca rápida global"
    >
      <div
        className="w-full max-w-xl bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#2E2348] rounded-2xl shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Search Input */}
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-[#EFEBF7] dark:border-[#2E2348]">
          <Search size={18} className="text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              isClient
                ? 'Buscar seção do portal...'
                : 'Buscar cliente, telefone, endereço ou página...'
            }
            className="flex-1 bg-transparent text-sm text-[#1E1B2E] dark:text-[#F4F1FA] placeholder-[#948FA8] dark:placeholder-[#83779E] outline-none"
          />
          {loadingData && <Loader2 size={16} className="animate-spin text-[#6B21A8] dark:text-[#C084FC] shrink-0" />}
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[#6B6782] dark:text-[#A89EC0] hover:bg-[#F3E8FF] dark:hover:bg-[#261B40] transition-colors cursor-pointer"
            aria-label="Fechar busca"
          >
            <X size={16} />
          </button>
        </div>

        {/* Results */}
        <div className="max-h-[60vh] overflow-y-auto divide-y divide-[#F3EFFA] dark:divide-[#251B3B]">
          {results.length === 0 ? (
            <div className="py-10 px-6 text-center">
              <p className="text-sm font-semibold text-[#1E1B2E] dark:text-[#F4F1FA]">
                Nenhum resultado encontrado para "{query}"
              </p>
              <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-1">
                Tente buscar pelo nome do cliente, bairro, telefone ou seção do sistema.
              </p>
            </div>
          ) : (
            results.map((item, idx) => {
              const Icon = item.icon;
              const isSelected = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={item.action}
                  className={`w-full flex items-center justify-between gap-3 px-4 py-3 text-left transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-[#F5F0FF] dark:bg-[#24193D]'
                      : 'hover:bg-[#FAF8FF] dark:hover:bg-[#1E1631]'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                        isSelected
                          ? 'bg-[#6B21A8] text-white'
                          : 'bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#6B21A8] dark:text-[#C084FC]'
                      }`}
                    >
                      <Icon size={17} />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-bold text-[#1E1B2E] dark:text-[#F4F1FA] truncate">
                        {item.title}
                      </div>
                      {item.subtitle && (
                        <div className="text-xs text-[#6B6782] dark:text-[#A89EC0] truncate">
                          {item.subtitle}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] font-medium text-[#6B6782] dark:text-[#A89EC0]">
                      {item.category}
                    </span>
                    <ArrowRight
                      size={14}
                      className={
                        isSelected
                          ? 'text-[#6B21A8] dark:text-[#C084FC]'
                          : 'text-[#C4B8DC] dark:text-[#4D3D70]'
                      }
                    />
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Footer keyboard hint */}
        <div className="px-4 py-2.5 bg-[#FAF9FC] dark:bg-[#130D21] border-t border-[#EFEBF7] dark:border-[#2E2348] flex items-center justify-between text-[11px] text-[#6B6782] dark:text-[#968AB0]">
          <span>Use ↑ ↓ para navegar e Enter para abrir</span>
          <span>ESC para fechar</span>
        </div>
      </div>
    </div>
  );
}
