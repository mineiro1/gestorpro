import React, { useState, useEffect, useRef } from 'react';
import { Outlet, Link, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { useQueryClient } from '@tanstack/react-query';
import { Menu, Store, Wrench, X, Home, Users, UserCircle, Map, LogOut, Bell, MessageSquare, Headphones, Briefcase, History, Contact, Package, Settings, HelpCircle, RefreshCw, Receipt, BarChart3, Search, Moon, Sun, FileText, Activity } from 'lucide-react';
import clsx from 'clsx';
import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { PushNotifications } from '@capacitor/push-notifications';
import { initCapacitorPushNotifications, requestPushPermissions } from '../lib/pushNotifications';
import EmployeeLocationTracker from './EmployeeLocationTracker';
import SmsGatewayListener from './SmsGatewayListener';
import GlobalQuickSearch from './GlobalQuickSearch';
import { useTheme } from '../contexts/ThemeContext';
import { evaluateSessionExpiry } from '../lib/chatSessionUtils';
import { RS_LOGO_BASE64 } from '../assets/logoBase64';
import { formatAstraCallsNumber, getBrazilianPhoneVariations } from '../lib/whatsapp';
import OfflineSyncBar from './OfflineSyncBar';


const NotificationBanner = () => {
  const { userProfile } = useAuth();

  const [permission, setPermission] = useState('default');
  const [dismissed, setDismissed] = useState(localStorage.getItem('notif_banner_dismissed') === 'true');

  useEffect(() => {
    const checkPerms = async () => {
      if (Capacitor.isNativePlatform()) {
        try {
          const status = await LocalNotifications.checkPermissions();
          const pushStatus = await PushNotifications.checkPermissions();
          if (status.display === 'granted' || pushStatus.receive === 'granted') {
             setPermission('granted');
          } else if (status.display === 'denied' || pushStatus.receive === 'denied') {
             setPermission('denied');
          }
        } catch(e) {}
      } else {
        setPermission(typeof Notification !== 'undefined' ? Notification.permission : 'default');
      }
    };
    checkPerms();
  }, [userProfile]);

  if (permission !== 'default' || dismissed) return null;

  const requestPermission = async () => {
    try {
      const perm = await requestPushPermissions();
      setPermission(perm);
      localStorage.setItem('notif_banner_dismissed', 'true');
    } catch (e) {
      console.error(e);
    }
  };

  const dismiss = () => {
    localStorage.setItem('notif_banner_dismissed', 'true');
    setDismissed(true);
  };

  return (
    <div className="bg-gradient-to-r from-[#2E0B5C] via-[#4C1D95] to-[#2E0B5C] border-b border-purple-400/25 text-purple-100 px-4 py-3 flex flex-col sm:flex-row items-center justify-between shadow-sm relative z-50">
      <div className="flex items-center space-x-3 mb-2 sm:mb-0">
        <Bell className="w-5 h-5 text-purple-200 shrink-0" />
        <span className="text-xs sm:text-sm font-medium">Ative as notificações push para receber alertas em tempo real das rotas e serviços.</span>
      </div>
      <div className="flex space-x-2 shrink-0">
        <button onClick={requestPermission} className="bg-white hover:bg-purple-50 text-[#2E0B5C] px-4 py-1.5 rounded-lg text-xs sm:text-sm font-bold shadow-xs transition cursor-pointer whitespace-nowrap">Ativar</button>
        <button onClick={dismiss} className="bg-white/10 hover:bg-white/20 text-purple-100 px-3 py-1.5 rounded-lg text-xs sm:text-sm border border-white/20 transition cursor-pointer whitespace-nowrap">Depois</button>
      </div>
    </div>
  );
};

export default function Layout() {
  const queryClient = useQueryClient();
  const notifiedJobsRef = useRef<Set<string>>(new Set());
  const notifiedVisitsRef = useRef<Set<string>>(new Set());
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isQuickSearchOpen, setIsQuickSearchOpen] = useState(false);
  const { isAdmin, isManager, isClient, userProfile } = useAuth();
  const { isDark, toggleTheme } = useTheme();
  const navigate = useNavigate();
  const location = useLocation();
  
  // Client Selection State
  const [availableClients, setAvailableClients] = useState<any[]>([]);
  const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
  const [isGlobalRefreshing, setIsGlobalRefreshing] = useState(false);

  // Atalho global Ctrl+K / Cmd+K para busca rápida
  useEffect(() => {
    const handleShortcut = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsQuickSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, []);

  const handleGlobalRefresh = async () => {
    setIsGlobalRefreshing(true);
    try {
      window.dispatchEvent(new CustomEvent('app-global-refresh'));
      await queryClient.invalidateQueries();
    } catch (e) {}
    setTimeout(() => setIsGlobalRefreshing(false), 600);
  };

  // Initialize Capacitor Push Notifications lifecycle for real-time alerts
  useEffect(() => {
    if (!userProfile?.uid) return;

    let cleanupFn: (() => void) | undefined;
    initCapacitorPushNotifications(userProfile, {
      onNavigate: (url) => {
        navigate(url);
      },
      onVisitCompleted: () => {
        queryClient.invalidateQueries({ queryKey: ['routeData'] });
      },
    }).then((cleanup) => {
      cleanupFn = cleanup;
    });

    return () => {
      if (cleanupFn) cleanupFn();
    };
  }, [userProfile?.uid, navigate, queryClient]);

  useEffect(() => {
    // Fetch available clients if the user is a client
    if (!userProfile) return;

    if (userProfile.clientId && !selectedClientId) {
      setSelectedClientId(userProfile.clientId);
    }

    const fetchAllClients = async () => {
      if (isClient || userProfile.role === 'client' || userProfile.clientId) {
        try {
          const rawProfilePhone = userProfile.phone || userProfile.email || '';
          const profilePhoneVariations = getBrazilianPhoneVariations(rawProfilePhone).all;
          const cleanedProfilePhone = rawProfilePhone.replace(/\D/g, '');
          const astraProfile = formatAstraCallsNumber(cleanedProfilePhone);
          const { data: clientsData } = await supabase.from('clients').select('id, name, phone, cpf_cnpj');
          
          if (clientsData) {
            const matchedClients = clientsData.filter(c => {
              const cleanedClientPhone = (c.phone || '').replace(/\D/g, '');
              const cleanedClientCpf = (c.cpf_cnpj || '').replace(/\D/g, '');
              const clientPhoneVariations = getBrazilianPhoneVariations(cleanedClientPhone).all;
              const astraClient = formatAstraCallsNumber(cleanedClientPhone);

              const hasPhoneMatch = clientPhoneVariations.some(v => profilePhoneVariations.includes(v)) ||
                                    profilePhoneVariations.some(v => clientPhoneVariations.includes(v));

              return c.id === userProfile.clientId ||
                     hasPhoneMatch ||
                     (cleanedClientPhone && cleanedClientPhone === cleanedProfilePhone) || 
                     (cleanedClientCpf && cleanedClientCpf === cleanedProfilePhone) || 
                     (astraProfile && astraClient && astraProfile === astraClient) ||
                     (cleanedClientPhone && cleanedProfilePhone && (cleanedClientPhone.endsWith(cleanedProfilePhone) || cleanedProfilePhone.endsWith(cleanedClientPhone)));
            });

            // Se o usuário tem clientId direto mas não veio na busca inicial, busca diretamente pelo ID
            if (matchedClients.length === 0 && userProfile.clientId) {
              const { data: directClient } = await supabase
                .from('clients')
                .select('id, name, phone, cpf_cnpj')
                .eq('id', userProfile.clientId)
                .maybeSingle();
              if (directClient) matchedClients.push(directClient);
            }
            
            setAvailableClients(matchedClients);
            if (matchedClients.length > 0 && !selectedClientId) {
              const initial = matchedClients.find(m => m.id === userProfile.clientId) || matchedClients[0];
              setSelectedClientId(initial.id);
            }
          }
        } catch (err) {
          console.error(err);
        }
      }
    };
    fetchAllClients();
  }, [userProfile, isClient]);

  
  // Escuta novas visitas (e limpezas avulsas) agendadas para este técnico ou admin
  useEffect(() => {
    if (!userProfile) return;

    const requestPerms = async () => {
      if (Capacitor.isNativePlatform()) {
        try {
          await LocalNotifications.requestPermissions();
          await LocalNotifications.createChannel({
            id: 'chat_messages',
            name: 'Mensagens do Chat',
            description: 'Notificações de novas mensagens',
            importance: 5,
            visibility: 1,
            vibration: true,
            sound: 'chat_notification.mp3'
          });
          await LocalNotifications.createChannel({
            id: 'atendimentos_v3',
            name: 'Atendimentos e Visitas (Prioritário)',
            description: 'Notificações de visitas finalizadas e serviços com tela bloqueada',
            importance: 5,
            visibility: 1,
            vibration: true,
            sound: 'notificacao.mp3'
          });
          await LocalNotifications.createChannel({
            id: 'atendimentos_v2',
            name: 'Atendimentos e Visitas',
            description: 'Notificações de visitas finalizadas e serviços',
            importance: 5,
            visibility: 1,
            vibration: true,
            sound: 'notificacao.mp3'
          });
        } catch (e) {
          console.error("Local notifications permission error", e);
        }
      } else if (typeof Notification !== 'undefined' && 'Notification' in window && Notification.permission !== 'granted') {
        Notification.requestPermission().catch(() => {});
      }
    };
    requestPerms();

    const showNotification = async (title: string, body: string, channelId: string = 'atendimentos_v3') => {
      const soundFile = channelId === 'chat_messages' ? 'chat_notification.mp3' : 'notificacao.mp3';
      const soundSrc = `/${soundFile}`;
      
      // Play custom audio directly in app
      try {
        const audio = new Audio(soundSrc);
        audio.play().catch(e => console.log("Audio play blocked by browser policy:", e));
      } catch (err) {
        console.error("Audio error", err);
      }

      // On native Android / iOS platform (Capacitor), trigger visual heads-up banner notification
      if (Capacitor.isNativePlatform()) {
        try {
          const targetChannel = channelId === 'chat_messages' ? 'chat_messages' : 'atendimentos_v3';
          await LocalNotifications.schedule({
            notifications: [
              {
                title,
                body,
                id: Math.floor(Date.now() % 1000000000),
                schedule: { at: new Date(Date.now() + 100) },
                sound: soundFile,
                channelId: targetChannel,
                actionTypeId: '',
                extra: { url: channelId === 'chat_messages' ? '/messages' : '/routes' }
              }
            ]
          });
        } catch (localErr) {
          console.warn('[Layout] Erro ao disparar notificação local no Capacitor:', localErr);
        }
      } else {
        // Web / Browser mode
        if (typeof Notification !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
          try {
            if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
              navigator.serviceWorker.ready.then(registration => {
                registration.showNotification(title, {
                  body,
                  icon: '/logo.png',
                  badge: '/logo.png',
                  vibrate: [200, 100, 200],
                  tag: `vis_${Date.now()}`
                } as any);
              });
            } else {
              new Notification(title, { 
                body, 
                icon: '/logo.png',
              });
            }
          } catch(notifErr) {
            console.warn('[Layout] Erro ao disparar notificação no navegador:', notifErr);
          }
        }
      }
    };

    const handleNewVisit = async (payload: any) => {
      if (payload.new) {
        const isNowFinalizada = payload.new.status === 'finalizada' || payload.new.status === 'realizada';
        if (isNowFinalizada) {
          // Instantly sync route data query cache across the app
          queryClient.invalidateQueries({ queryKey: ['routeData'] });
          if (payload.new.client_id) {
            queryClient.setQueriesData({ queryKey: ['routeData'] }, (old: any) => {
              if (!old) return old;
              const next = new Set(old.completed || []);
              next.add(payload.new.client_id);
              return { ...old, completed: next };
            });
          }

// Alerta instantâneo no navegador/app para o administrador
          if (userProfile?.role === 'admin') {
            let clientName = 'Cliente';
            let employeeName = 'Colaborador';

            try {
              if (payload.new.client_id) {
                const { data: cli } = await supabase
                  .from('clients')
                  .select('name')
                  .eq('id', payload.new.client_id)
                  .maybeSingle();
                if (cli?.name) clientName = cli.name;
              }
            } catch (e) {}

            try {
              if (payload.new.employee_id) {
                const { data: emp } = await supabase
                  .from('users')
                  .select('name')
                  .eq('id', payload.new.employee_id)
                  .maybeSingle();
                if (emp?.name) employeeName = emp.name;
              }
            } catch (e) {}

const isSelf = payload.new.employee_id === userProfile.uid;

            // Se quem finalizou o atendimento foi o próprio usuário logado, NÃO emite notificação para ele mesmo
            if (isSelf) {
              return;
            }

            showNotification(
              '🏊 Atendimento Finalizado!',
              `O colaborador ${employeeName} finalizou o atendimento no cliente ${clientName}.`,
              'atendimentos_v2'
            );
          }
        }
      }
    };

    const handleNewJob = (payload: any) => {
      if (payload.new && payload.eventType === 'INSERT') {
        const isAssignedToMe = payload.new.employee_id === userProfile.uid;
        if (isAssignedToMe) {
          showNotification('Novo Serviço Avulso', 'Um novo serviço avulso foi agendado para você!');
        }
      }
    };

    const handleJobUpdate = async (payload: any) => {
      if (payload.new && payload.old) {
        const isNowCompleted = payload.new.status === 'concluido';
        if (isNowCompleted) {
          queryClient.invalidateQueries({ queryKey: ['routeData'] });
          if (payload.new?.id) {
            queryClient.setQueriesData({ queryKey: ['routeData'] }, (old: any) => {
              if (!old) return old;
              const next = new Set(old.completed || []);
              next.add(payload.new.id);
              return { ...old, completed: next };
            });
          }

          // Alerta instantâneo para o administrador
          if (userProfile?.role === 'admin') {
            const isSelf = payload.new.employee_id === userProfile.uid;
            showNotification(
              '🏊 Serviço Avulso Concluído!',
              isSelf ? `Serviço de ${payload.new.client_name || 'cliente'} concluído com sucesso.` : `O serviço de ${payload.new.client_name || 'cliente'} foi concluído pelo colaborador.`,
              'atendimentos_v2'
            );
          }
        }
      }
    };

    const handleNewChatMessage = async (payload: any) => {
      if (payload.new) {
         // Se a mensagem for do cliente
         if (payload.new.sender_type === 'client') {
            try {
               const { data: sessionData } = await supabase
                .from('chat_sessions')
                .select('id, client_id, employee_id, admin_id, status, created_at, closed_at, visit_id')
                .eq('id', payload.new.session_id)
                .single();

              // Se a sessão não estiver 'open', NÃO emite notificação nem som
              if (!sessionData || sessionData.status !== 'open') {
                return;
              }
              const expiry = evaluateSessionExpiry(sessionData);
              if (expiry.isExpired) {
                // Atualiza para closed e deleta mensagens do banco de dados
                await supabase.from('chat_messages').delete().eq('session_id', sessionData.id);
                await supabase.from('chat_sessions')
                  .update({ status: 'closed', closed_at: new Date().toISOString() })
                  .eq('id', sessionData.id);
                return;
              }

              // REGRAS ESTRITAS PARA COLABORADORES:
              // Se o usuário logado for colaborador (não-admin), só recebe notificação se:
              // 1. Ele tiver ABERTO a conversa com o cliente
              // 2. Os 30 minutos NÃO tiverem finalizado
              // 3. A visita deste cliente de hoje NÃO estiver finalizada
              const isColaborador = userProfile?.role !== 'admin';
              if (isColaborador) {
                // Regra 1: O colaborador abriu a conversa?
                if (sessionData.employee_id !== userProfile?.uid) {
                  return;
                }

                // Regra 2: 30 minutos não expiraram? (já checado em expiry.isExpired)
                if (expiry.isExpired) {
                  return;
                }

                // Regra 3: A visita deste cliente hoje não está finalizada?
                if (sessionData.client_id) {
                  const todayStr = new Date().toISOString().split('T')[0];

                  // Checa se a visita vinculada ou visita do dia de hoje já foi realizada/finalizada
                  const { data: doneVisits } = await supabase
                    .from('visits')
                    .select('id, status')
                    .eq('client_id', sessionData.client_id)
                    .in('status', ['finalizada', 'realizada', 'concluida', 'completed'])
                    .or(`time.eq.${todayStr},date.gte.${todayStr}`);

                  if (doneVisits && doneVisits.length > 0) {
                    return;
                  }
                }
              }

              if (sessionData.client_id) {
                 const { data: clientData } = await supabase.from('clients').select('name').eq('id', sessionData.client_id).single();
                 const rawName = clientData?.name || 'Cliente';
                 const nameParts = rawName.trim().split(/\s+/).filter(Boolean);
                 const cName = nameParts.length > 1 ? `${nameParts[0]} ${nameParts[1]}` : (nameParts[0] || 'Cliente');
                 showNotification(`💬 ${cName}`, 'Você acaba de receber uma nova mensagem.', 'chat_messages');
              } else {
                 showNotification('💬 Nova Mensagem', 'Você recebeu uma nova mensagem no chat.', 'chat_messages');
              }
            } catch(e) {
               console.warn('[Layout] Chat message notification check warning:', e);
            }
         }
      }
    };

    const channel = supabase.channel('employee-notifications-fix')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_messages' }, handleNewChatMessage)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'visits' }, handleNewVisit)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'oneoffjobs' }, handleNewJob)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'oneoffjobs' }, handleJobUpdate)
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [userProfile]);

  const handleLogout = async () => {
    setIsDrawerOpen(false);
    try {
      localStorage.removeItem('cachedUserProfile');
      await Promise.race([
        supabase.auth.signOut({ scope: 'local' }),
        new Promise((resolve) => setTimeout(resolve, 1200)),
      ]);
      navigate('/login', { replace: true });
    } catch (e) {
      console.error('Erro ao sair:', e);
      window.location.href = '/login';
    }
  };

  let navItems: { name: string; path: string; icon: any; id?: string }[] = isClient ? [
    { name: 'Meu Painel', path: '/client-panel', icon: Home },
    { name: 'Lojas Parceiras', path: '/partners', icon: Store },
    { name: 'Técnicos Parceiros', path: '/technicians', icon: Wrench }
  ] : (isAdmin || isManager)
    ? [
        { name: 'Dashboard', path: '/dashboard', icon: Home },
        { name: 'Operação ao Vivo', path: '/operacao-ao-vivo', icon: Activity },
        { name: 'Clientes', path: '/clients', icon: Users },
        { name: 'Produtos', path: '/products', icon: Package },
        { name: 'Agenda', path: '/agenda', icon: Contact },
        { name: 'Cobranças', path: '/billing', icon: Bell },
        { name: 'Notas Fiscais', path: '/invoices', icon: FileText },
        { name: 'Despesas', path: '/expenses', icon: Receipt },
        { name: 'Relatórios', path: '/reports', icon: BarChart3 },
        { name: 'Mensagens', path: '/messages', icon: MessageSquare },
        { name: 'Colaboradores', path: '/employees', icon: UserCircle },
        { name: 'Rotas', path: '/routes', icon: Map },
        { name: 'Visitas', path: '/visits', icon: History },
        { name: 'Avulsos', path: '/one-off-jobs', icon: Briefcase },
        // Will add Settings dynamically below
      ]
    : [
        { name: 'Rotas', path: '/routes', icon: Map },
        { name: 'Produtos', path: '/products', icon: Package },
      ];

  if (isAdmin) {
    navItems.push({ name: 'Configurações', path: '/settings', icon: Settings });
    navItems.push({ name: 'Lojas Parceiras', path: '/partners', icon: Store, id: 'tour-partners' });
    navItems.push({ name: 'Tour do Sistema', path: '/tour', icon: HelpCircle });
    navItems.push({ name: 'Técnicos Parceiros', path: '/technicians', icon: Wrench, id: 'tour-technicians' });
  }

  if (userProfile?.email === 'servincg@gmail.com') {
    navItems.push({ name: 'SuperAdmin', path: '/superadmin', icon: Briefcase });
  }

  const currentPageLabel = (() => {
    const matched = navItems.find(
      (item) => location.pathname === item.path || (item.path !== '/' && location.pathname.startsWith(item.path))
    );
    if (matched) return matched.name;
    if (location.pathname.startsWith('/clients/')) return 'Ficha do Cliente';
    if (location.pathname.startsWith('/employees/')) return 'Cadastro de Colaborador';
    return 'Painel';
  })();

  return (
    <div className="h-screen w-full bg-[#F5F4F9] dark:bg-[#0F0A1A] text-[#1E1B2E] dark:text-[#F4F1FA] flex overflow-hidden transition-colors duration-200">
      <EmployeeLocationTracker />
      <SmsGatewayListener />
      <GlobalQuickSearch
        isOpen={isQuickSearchOpen}
        onClose={() => setIsQuickSearchOpen(false)}
        availableClients={availableClients}
        onSelectClientPortal={(clientId) => setSelectedClientId(clientId)}
      />
      {/* Mobile drawer overlay */}
      {isDrawerOpen && (
        <div
          className="fixed inset-0 bg-[#1B0638]/60 backdrop-blur-xs z-40 lg:hidden transition-opacity"
          onClick={() => setIsDrawerOpen(false)}
        />
      )}

      {/* Sidebar — Deep Royal Purple (#2E0B5C) */}
      <aside
        className={clsx(
          "fixed inset-y-0 left-0 z-50 w-64 h-[100dvh] max-h-[100dvh] bg-gradient-to-b from-[#2E0B5C] via-[#2A0855] to-[#200544] text-white border-r border-white/10 flex flex-col transform transition-transform duration-300 ease-in-out lg:translate-x-0 lg:static lg:h-screen lg:shrink-0 shadow-2xl lg:shadow-none overflow-hidden",
          isDrawerOpen ? "translate-x-0" : "-translate-x-full"
        )}
      >
        {/* Brand Header */}
        <div className="flex flex-col shrink-0 border-b border-white/10">
          <div className="flex items-center justify-between h-16 px-5">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-xl bg-white/15 border border-white/20 p-1 flex items-center justify-center shrink-0">
                <img
                  src={userProfile?.whatsappSettings?.companyLogo || RS_LOGO_BASE64}
                  alt="Logo"
                  className="max-h-full max-w-full object-contain"
                  onError={(e) => {
                    if (e.currentTarget.src !== RS_LOGO_BASE64) {
                      e.currentTarget.src = RS_LOGO_BASE64;
                    } else {
                      e.currentTarget.style.display = "none";
                    }
                  }}
                />
              </div>
              <span className="text-lg font-extrabold text-white tracking-tight truncate">
                {userProfile?.whatsappSettings?.companyName || "RS Piscinas"}
              </span>
            </div>
            <button onClick={() => setIsDrawerOpen(false)} className="lg:hidden text-purple-200 hover:text-white transition-colors p-1">
              <X size={22} />
            </button>
          </div>
        </div>

        {/* Navigation */}
        <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto overscroll-contain">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = location.pathname === item.path || (item.path !== '/' && location.pathname.startsWith(item.path));
            return (
              <div key={item.name}>
                <Link
                  id={item.id}
                  to={item.path}
                  onClick={() => setIsDrawerOpen(false)}
                  className={clsx(
                    "flex items-center px-3.5 py-2.5 rounded-xl transition-all duration-150 group text-[14px]",
                    isActive
                      ? "bg-white/15 text-white font-semibold shadow-xs border border-white/10"
                      : "text-purple-100/80 hover:bg-white/10 hover:text-white font-medium"
                  )}
                >
                  <Icon
                    size={18}
                    className={clsx(
                      "mr-3 transition-colors duration-150 shrink-0",
                      isActive ? "text-white" : "text-purple-300/80 group-hover:text-white"
                    )}
                  />
                  <span className="truncate">{item.name}</span>
                </Link>

                {/* Client Selection List (If client has multiple profiles) */}
                {item.name === 'Meu Painel' && isClient && availableClients.length > 1 && (
                  <div className="mt-1.5 ml-4 pl-3 border-l border-white/15 space-y-1">
                    <div className="text-[10px] font-bold text-purple-300/70 uppercase tracking-wider mb-1.5 mt-1.5">
                      Meus Cadastros
                    </div>
                    {availableClients.map(client => (
                      <button
                        key={client.id}
                        onClick={() => {
                          setSelectedClientId(client.id);
                          setIsDrawerOpen(false);
                        }}
                        className={clsx(
                          "flex items-center w-full px-2.5 py-1.5 rounded-lg transition-all duration-150 text-left",
                          selectedClientId === client.id
                            ? "bg-white/15 text-white font-semibold"
                            : "text-purple-200/80 hover:bg-white/10 hover:text-white"
                        )}
                      >
                        <Users size={13} className={clsx(
                          "mr-2 shrink-0",
                          selectedClientId === client.id ? "text-white" : "text-purple-300/70"
                        )} />
                        <span className="text-xs font-medium truncate">{client.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        {/* Bottom User Profile, Theme Switch & Logout Card */}
        <div className="p-3 pb-24 lg:pb-3 shrink-0 space-y-2">
          <button
            type="button"
            onClick={toggleTheme}
            className="flex items-center justify-between w-full px-3 py-2 text-purple-100 hover:text-white bg-white/8 hover:bg-white/14 rounded-xl border border-white/12 transition-all duration-150 text-xs font-semibold cursor-pointer"
            title={isDark ? 'Alternar para Modo Claro' : 'Alternar para Modo Escuro'}
          >
            <span className="flex items-center gap-2">
              {isDark ? <Sun size={15} className="text-amber-300 shrink-0" /> : <Moon size={15} className="text-purple-200 shrink-0" />}
              <span>{isDark ? 'Modo Claro' : 'Modo Escuro'}</span>
            </span>
            <span className="text-[10px] text-purple-200/75 font-medium">
              {isDark ? 'Ativo' : 'Off'}
            </span>
          </button>

          <div className="rounded-xl bg-white/8 border border-white/12 p-3 space-y-3">
            <div className="flex items-center space-x-3">
              <div className="w-9 h-9 rounded-lg bg-[#7C3AED] flex items-center justify-center text-white font-bold text-sm shrink-0 shadow-xs">
                {userProfile?.name?.charAt(0).toUpperCase() || 'U'}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-xs font-bold text-white truncate">{userProfile?.name}</p>
                <p className="text-[11px] text-purple-200/80 font-medium truncate">
                  {userProfile?.role === 'admin' ? 'Administrador' : userProfile?.role === 'manager' ? 'Gestor' : userProfile?.role === 'client' ? 'Cliente' : 'Colaborador'}
                </p>
              </div>
            </div>
            <button
              onClick={handleLogout}
              className="flex items-center justify-center w-full px-3 py-2 text-purple-100 hover:text-white bg-white/8 hover:bg-red-500/25 rounded-lg border border-white/15 hover:border-red-400/40 transition-all duration-150 group text-xs font-semibold cursor-pointer"
            >
              <LogOut size={15} className="mr-2 text-purple-200 group-hover:text-red-200 transition-colors shrink-0" />
              <span>Sair do Sistema</span>
            </button>
          </div>
        </div>
      </aside>

      {/* Main content */}
      <div className="flex-1 h-screen flex flex-col min-w-0 overflow-hidden relative pb-16 lg:pb-0 bg-[#F5F4F9] dark:bg-[#0F0A1A]">
        {/* Mobile Header */}
        <header className="bg-[#2E0B5C] dark:bg-[#190833] border-b border-white/10 h-14 flex items-center justify-between px-4 lg:hidden shrink-0 shadow-sm">
          <div className="flex items-center min-w-0">
            <button
              onClick={() => setIsDrawerOpen(true)}
              className="text-purple-100 hover:text-white transition-colors focus:outline-none p-2 -ml-2 cursor-pointer"
              aria-label="Abrir menu"
            >
              <Menu size={22} />
            </button>
            <div className="flex items-center space-x-2 ml-1.5 min-w-0">
              <span className="text-base font-extrabold text-white truncate max-w-[150px] sm:max-w-[200px]">
                {userProfile?.whatsappSettings?.companyName || "RS Piscinas"}
              </span>
            </div>
          </div>
          <div className="flex items-center space-x-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setIsQuickSearchOpen(true)}
              className="flex items-center justify-center p-2 text-purple-100 hover:text-white active:bg-white/15 rounded-xl transition-colors border border-white/15 bg-white/10 cursor-pointer"
              title="Busca rápida"
              aria-label="Busca rápida"
            >
              <Search size={17} className="text-purple-200" />
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              className="flex items-center justify-center p-2 text-purple-100 hover:text-white active:bg-white/15 rounded-xl transition-colors border border-white/15 bg-white/10 cursor-pointer"
              title={isDark ? 'Modo Claro' : 'Modo Escuro'}
              aria-label={isDark ? 'Ativar Modo Claro' : 'Ativar Modo Escuro'}
            >
              {isDark ? <Sun size={17} className="text-amber-300" /> : <Moon size={17} className="text-purple-200" />}
            </button>
            <button
              onClick={handleGlobalRefresh}
              disabled={isGlobalRefreshing}
              className="flex items-center justify-center p-2 text-purple-100 hover:text-white active:bg-white/15 rounded-xl transition-colors border border-white/15 bg-white/10 cursor-pointer"
              title="Atualizar dados do aplicativo"
              aria-label="Atualizar dados"
            >
              <RefreshCw size={17} className={clsx("text-purple-200", isGlobalRefreshing && "animate-spin")} />
            </button>
            <button
              onClick={handleLogout}
              className="flex items-center justify-center p-2 text-red-200 hover:text-white hover:bg-red-500/30 rounded-xl transition-colors border border-red-300/25 bg-red-500/15 cursor-pointer"
              title="Sair do Sistema"
              aria-label="Sair"
            >
              <LogOut size={17} />
            </button>
          </div>
        </header>

        {/* Desktop Sticky Top Bar with Breadcrumb + Global Quick Search */}
        <header className="hidden lg:flex items-center justify-between gap-6 h-16 px-7 bg-white/90 dark:bg-[#171126]/90 backdrop-blur-md border-b border-[#E6E2F0] dark:border-[#2E2348] shrink-0 sticky top-0 z-30 transition-colors duration-200">
          {/* Left: Contextual breadcrumb */}
          <div className="flex items-center gap-2 text-sm min-w-0">
            <span className="font-semibold text-[#6B6782] dark:text-[#A89EC0] whitespace-nowrap">
              {userProfile?.whatsappSettings?.companyName || 'RS Piscinas'}
            </span>
            <span className="text-[#C4B8DC] dark:text-[#4D3D70]" aria-hidden="true">/</span>
            <span className="font-bold text-[#1E1B2E] dark:text-[#F4F1FA] truncate">
              {currentPageLabel}
            </span>
          </div>

          {/* Center/Right: Global Quick Search Trigger + Utility Actions */}
          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setIsQuickSearchOpen(true)}
              className="flex items-center justify-between gap-4 w-72 xl:w-80 px-3.5 py-2 rounded-xl bg-[#F5F4F9] dark:bg-[#221938] hover:bg-[#EFEAF9] dark:hover:bg-[#2B2046] border border-[#E6E2F0] dark:border-[#342754] text-left transition-colors cursor-pointer group"
            >
              <span className="flex items-center gap-2.5 text-xs text-[#6B6782] dark:text-[#A89EC0] truncate">
                <Search size={15} className="text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
                <span className="truncate">
                  {isClient ? 'Busca rápida no portal...' : 'Buscar cliente, rota ou página...'}
                </span>
              </span>
              <kbd className="text-[10px] font-mono font-semibold text-[#6B6782] dark:text-[#A89EC0] bg-white dark:bg-[#171126] border border-[#DFD9EC] dark:border-[#3A2C59] px-1.5 py-0.5 rounded-md shrink-0">
                Ctrl K
              </kbd>
            </button>

            <button
              type="button"
              onClick={handleGlobalRefresh}
              disabled={isGlobalRefreshing}
              className="p-2.5 rounded-xl border border-[#E6E2F0] dark:border-[#2E2348] bg-white dark:bg-[#1E1631] hover:border-[#C4B5FD] dark:hover:border-[#6D28D9] text-[#6B6782] dark:text-[#C4B8DC] hover:text-[#6B21A8] dark:hover:text-white transition-colors cursor-pointer"
              title="Atualizar dados"
              aria-label="Atualizar dados"
            >
              <RefreshCw size={16} className={clsx(isGlobalRefreshing && 'animate-spin text-[#6B21A8] dark:text-[#C084FC]')} />
            </button>

            <button
              type="button"
              onClick={toggleTheme}
              className="p-2.5 rounded-xl border border-[#E6E2F0] dark:border-[#2E2348] bg-white dark:bg-[#1E1631] hover:border-[#C4B5FD] dark:hover:border-[#6D28D9] text-[#6B6782] dark:text-[#C4B8DC] hover:text-[#6B21A8] dark:hover:text-amber-300 transition-colors cursor-pointer"
              title={isDark ? 'Alternar para Modo Claro' : 'Alternar para Modo Escuro'}
              aria-label={isDark ? 'Alternar para Modo Claro' : 'Alternar para Modo Escuro'}
            >
              {isDark ? <Sun size={16} className="text-amber-300" /> : <Moon size={16} />}
            </button>
          </div>
        </header>

        <NotificationBanner />
        <OfflineSyncBar isClientRole={isClient} />
        <main className="flex-1 p-4 lg:p-7 overflow-y-auto overscroll-contain bg-[#F5F4F9] dark:bg-[#0F0A1A] text-[#1E1B2E] dark:text-[#F4F1FA] transition-colors duration-200">
          <Outlet context={{ availableClients, selectedClientId }} />
        </main>

        {/* Mobile Bottom Navigation */}
        <nav className="lg:hidden fixed bottom-0 left-0 right-0 bg-[#2E0B5C] border-t border-white/10 h-16 flex justify-around items-center z-40 px-2 pb-safe shadow-2xl">
          {(isClient ? [
             { name: 'Painel', path: '/client-panel', icon: Home },
             { name: 'Lojas', path: '/partners', icon: Store },
             { name: 'Técnicos', path: '/technicians', icon: Wrench }
           ] : (isAdmin || isManager) ? [
             { name: 'Painel', path: '/dashboard', icon: Home },
             { name: 'Clientes', path: '/clients', icon: Users },
             { name: 'Rotas', path: '/routes', icon: Map },
             { name: 'Mensagens', path: '/messages', icon: MessageSquare }
           ] : [
             { name: 'Rotas', path: '/routes', icon: Map },
             { name: 'Produtos', path: '/products', icon: Package }
           ]).map((item) => {
            const Icon = item.icon;
            const isActive = location.pathname === item.path || (item.path !== '/' && location.pathname.startsWith(item.path));
            return (
              <Link
                key={item.name}
                to={item.path}
                className={clsx(
                  "flex flex-col items-center justify-center w-full h-full space-y-1 transition-colors",
                  isActive ? "text-white font-bold" : "text-purple-300/75 hover:text-white"
                )}
              >
                <Icon size={20} className={isActive ? "text-white" : "text-purple-300/75"} />
                <span className="text-[10px] font-medium leading-none truncate w-full text-center px-1">{item.name}</span>
              </Link>
            );
          })}
        </nav>
      </div>
    </div>
  );
}
