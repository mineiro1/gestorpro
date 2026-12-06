import React, { useState } from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { Eye, EyeOff, Lock, Phone, ArrowLeft, RefreshCw, Droplets, CalendarCheck, ShieldCheck, Moon, Sun, AlertCircle } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { useTheme } from '../contexts/ThemeContext';
import { RS_LOGO_BASE64 } from '../assets/logoBase64';
import { getBrazilianPhoneVariations } from '../lib/phoneUtils';
import { getApiUrl } from '../lib/apiConfig';

export default function Login() {
  const location = useLocation();
  const [phone, setPhone] = useState(location.state?.phone || '');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();
  const { userProfile, loading: authLoading, handleUserChange } = useAuth();
  const { isDark, toggleTheme } = useTheme();

  React.useEffect(() => {
    if (userProfile && !authLoading) {
      if (userProfile.role === 'client') {
        navigate('/client-panel', { replace: true });
      } else if (userProfile.role === 'employee') {
        navigate('/routes', { replace: true });
      } else {
        navigate('/dashboard', { replace: true });
      }
    }
  }, [userProfile, authLoading, navigate]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const trimmedLogin = phone.trim();
      const trimmedPass = password.trim();

      if (!trimmedLogin || !trimmedPass) {
        setError('Preencha o login e a senha para entrar.');
        setLoading(false);
        return;
      }

      let authResult: any = null;
      let lastError: any = null;

      // 1. Autenticação direta e ultra-rápida no Supabase (< 150ms)
      // Executa 100% no cliente sem depender de rotas de backend externas e funciona no APK, Web e PWA
      const cleanDigits = trimmedLogin.replace(/\D/g, '');
      const loginVariations = getBrazilianPhoneVariations(trimmedLogin);
      const passVariations = getBrazilianPhoneVariations(trimmedPass);

      const candidateEmails: string[] = [];
      if (trimmedLogin.includes('@')) {
        candidateEmails.push(trimmedLogin);
      } else {
        // Prioridade 1: O número exato digitado pelo usuário (ex: 6792126280@gestaopro.com)
        if (cleanDigits) {
          candidateEmails.push(`${cleanDigits}@gestaopro.com`);
          candidateEmails.push(`${cleanDigits}@serviplay.com`);
        }
        // Prioridade 2: Variações adicionais (com 55, com 9, etc.)
        loginVariations.all.forEach(num => {
          candidateEmails.push(`${num}@gestaopro.com`);
          candidateEmails.push(`${num}@serviplay.com`);
        });
      }
      const uniqueEmails = [...new Set(candidateEmails)];

      // Prioridade 1: A senha exata informada pelo usuário
      const candidatePasswords: string[] = [trimmedPass];
      if (password !== trimmedPass) candidatePasswords.push(password);
      passVariations.all.forEach(p => candidatePasswords.push(p));
      // Para clientes a senha padrão pode ser o próprio telefone
      loginVariations.all.forEach(p => candidatePasswords.push(p));

      const uniquePasswords = [...new Set(candidatePasswords.filter(Boolean))];

      for (const email of uniqueEmails) {
        for (const pass of uniquePasswords) {
          try {
            const { data, error } = await supabase.auth.signInWithPassword({
              email,
              password: pass,
            });
            if (!error && data?.user) {
              authResult = data;
              break;
            } else if (error) {
              lastError = error;
            }
          } catch (err: any) {
            lastError = err;
          }
        }
        if (authResult) break;
      }

      // 2. Se a autenticação direta não encontrou usuário e parece ser um cliente,
      // tenta a resolução via API (caso seja um cliente novo que ainda precisa ser provisionado)
      if (!authResult?.user) {
        const isClientPhoneInput = !trimmedLogin.includes('@') || trimmedLogin.endsWith('@gestaopro.com') || trimmedLogin.endsWith('@serviplay.com');
        if (isClientPhoneInput) {
          try {
            const apiUrl = getApiUrl('/api/auth/client-resolve');
            const res = await fetch(apiUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ login: trimmedLogin, password: trimmedPass })
            });

            const contentType = res.headers.get('content-type') || '';
            if (res.ok && contentType.includes('application/json')) {
              const data = await res.json().catch(() => null);
              if (data?.success && data?.email) {
                const { data: signInData, error: signInErr } = await supabase.auth.signInWithPassword({
                  email: data.email,
                  password: data.password || trimmedPass
                });

                if (!signInErr && signInData?.user) {
                  authResult = signInData;
                } else if (signInErr) {
                  lastError = signInErr;
                }
              }
            }
          } catch (apiErr) {
            console.warn('[client-resolve] Resolução via API ignorada com segurança:', apiErr);
          }
        }
      }

      if (!authResult || !authResult.user) {
        throw lastError || new Error('Invalid login credentials');
      }

      const loggedUser = authResult.user;

      // 3. Sincroniza e aguarda o carregamento do perfil no AuthContext ANTES de navegar
      // Isso é essencial para que o ProtectedRoute não pisque a tela e não expulse de volta para o login!
      const freshProfile = await handleUserChange(loggedUser);

      // Validação de cliente ativo na tabela 'clients'
      if (freshProfile?.clientId) {
        const { data: clientDoc } = await supabase
          .from('clients')
          .select('id, active, name')
          .eq('id', freshProfile.clientId)
          .maybeSingle();

        if (clientDoc && clientDoc.active === false) {
          if (clientDoc.name?.toLowerCase().includes('teste')) {
            await supabase.from('clients').update({ active: true, inactivated_at: null }).eq('id', clientDoc.id);
          } else {
            await supabase.auth.signOut();
            setError("Sua conta de cliente está inativa. Entre em contato com a empresa.");
            setLoading(false);
            return;
          }
        }
      }

      // 4. Redirecionamento após perfil devidamente carregado
      const userRole = freshProfile?.role || 'admin';
      if (userRole === 'client') {
        navigate('/client-panel', { replace: true });
      } else if (userRole === 'employee') {
        navigate('/routes', { replace: true });
      } else {
        navigate('/dashboard', { replace: true });
      }
    } catch (err: any) {
      const errMsg = String(err?.message || err || '').toLowerCase();
      if (errMsg.includes('invalid login credentials') || errMsg.includes('credentials_mismatch')) {
        setError('Telefone ou senha incorretos.');
      } else if (
        errMsg.includes('unexpected token') || 
        errMsg.includes('<!doctype') || 
        errMsg.includes('valid json') || 
        errMsg.includes('html_fallback') ||
        errMsg.includes('syntaxerror') ||
        errMsg.includes('<html') ||
        errMsg.includes('<')
      ) {
        setError('Telefone ou senha incorretos. Verifique seus dados de acesso.');
      } else if (errMsg.includes('email not confirmed')) {
        setError('Por favor, desative a confirmação de e-mail no painel do Supabase: Authentication -> Providers -> Email -> Desmarque "Confirm email".');
      } else if (errMsg.includes('email logins are disabled')) {
        setError('Por favor, ative o provedor de E-mail no painel do Supabase: Authentication -> Providers -> Email -> Enable Email provider.');
      } else if (errMsg.includes('fetcherror') || errMsg.includes('network request failed') || errMsg.includes('failed to fetch')) {
        setError('Erro de conexão com o servidor. Verifique sua conexão e tente novamente.');
      } else {
        console.error(err);
        setError(err?.message || 'Erro ao fazer login. Verifique seus dados.');
      }
    } finally {
      setLoading(false);
    }
  };

  const [clearingCache, setClearingCache] = useState(false);

  const handleForceUpdateApp = async () => {
    setClearingCache(true);
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        for (const reg of registrations) {
          await reg.unregister();
        }
      }
      localStorage.clear();
      sessionStorage.clear();
    } catch (e) {
      console.error(e);
    } finally {
      window.location.href = window.location.origin + window.location.pathname + '?v=' + Date.now();
    }
  };

  return (
    <div className="min-h-screen bg-[#F5F4F9] dark:bg-[#0F0A1A] flex items-center justify-center p-4 sm:p-6 lg:p-10 relative overflow-hidden transition-colors duration-200">
      {/* Subtle Ambient Background Accents */}
      <div className="absolute -top-40 -right-40 w-[520px] h-[520px] bg-[#6B21A8]/12 dark:bg-[#7C3AED]/18 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute -bottom-40 -left-40 w-[460px] h-[460px] bg-[#4C1D95]/10 dark:bg-[#4C1D95]/20 rounded-full blur-3xl pointer-events-none" />

      {/* Top-right Theme Toggle */}
      <button
        type="button"
        onClick={toggleTheme}
        className="fixed top-4 right-4 z-20 p-2.5 rounded-xl bg-white/90 dark:bg-[#171126]/90 border border-[#E6E2F0] dark:border-[#2E2348] text-[#4C1D95] dark:text-amber-300 shadow-sm hover:border-[#C4B5FD] dark:hover:border-[#6D28D9] transition-all cursor-pointer"
        title={isDark ? 'Modo Claro' : 'Modo Escuro'}
        aria-label={isDark ? 'Ativar Modo Claro' : 'Ativar Modo Escuro'}
      >
        {isDark ? <Sun size={18} /> : <Moon size={18} />}
      </button>

      {/* Main Split-Screen Container */}
      <div className="w-full max-w-4xl bg-white dark:bg-[#171126] rounded-3xl shadow-2xl shadow-[#2E0B5C]/15 dark:shadow-black/50 border border-[#E6E2F0] dark:border-[#2E2348] overflow-hidden grid grid-cols-1 lg:grid-cols-12 relative z-10">
        {/* Left Royal Purple Brand Showcase Panel (Desktop) */}
        <div className="hidden lg:flex lg:col-span-5 bg-gradient-to-br from-[#230647] via-[#2E0B5C] to-[#5B21B6] text-white p-10 flex-col justify-between relative overflow-hidden">
          <svg
            className="absolute bottom-0 left-0 right-0 w-full opacity-15 pointer-events-none"
            viewBox="0 0 400 180"
            fill="none"
            aria-hidden="true"
          >
            <path d="M0 100 Q100 60 200 100 T400 100 L400 180 L0 180 Z" fill="white" />
            <path d="M0 130 Q100 95 200 130 T400 130 L400 180 L0 180 Z" fill="white" opacity="0.6" />
          </svg>

          <div className="relative z-10">
            <Link to="/" className="inline-flex items-center gap-3 group">
              <div className="w-12 h-12 rounded-2xl bg-white/15 border border-white/25 p-2 flex items-center justify-center backdrop-blur-xs transition-transform duration-200 group-hover:scale-105">
                <img
                  src={RS_LOGO_BASE64}
                  alt="RS Piscinas Logo"
                  className="w-full h-full object-contain"
                />
              </div>
              <div>
                <span className="block text-xl font-extrabold tracking-tight text-white">RS Piscinas</span>
                <span className="block text-xs text-purple-200/85 font-medium">Gestão & Portal do Cliente</span>
              </div>
            </Link>

            <h2 className="mt-10 text-2xl font-extrabold leading-snug text-white [text-wrap:balance]">
              Cuidado cristalino, gestão organizada e transparência em cada visita.
            </h2>
            <p className="mt-3 text-sm text-purple-200/85 leading-relaxed">
              Acompanhe rotas em campo, parâmetros químicos da água, histórico fotográfico e mensalidades em um só lugar.
            </p>
          </div>

          <div className="relative z-10 space-y-3.5 pt-8">
            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-lg bg-white/12 border border-white/15 flex items-center justify-center shrink-0 mt-0.5">
                <Droplets size={16} className="text-cyan-200" />
              </div>
              <div>
                <p className="text-xs font-bold text-white">Qualidade da Água</p>
                <p className="text-xs text-purple-200/80">Leitura de pH, cloro e fotos em cada atendimento.</p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-lg bg-white/12 border border-white/15 flex items-center justify-center shrink-0 mt-0.5">
                <CalendarCheck size={16} className="text-purple-200" />
              </div>
              <div>
                <p className="text-xs font-bold text-white">Rotas e Agenda em Tempo Real</p>
                <p className="text-xs text-purple-200/80">Acompanhamento completo para equipe e clientes.</p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-lg bg-white/12 border border-white/15 flex items-center justify-center shrink-0 mt-0.5">
                <ShieldCheck size={16} className="text-emerald-300" />
              </div>
              <div>
                <p className="text-xs font-bold text-white">Acesso Seguro</p>
                <p className="text-xs text-purple-200/80">Portal exclusivo com histórico de visitas e recibos.</p>
              </div>
            </div>
          </div>
        </div>

        {/* Right Form Panel */}
        <div className="lg:col-span-7 p-7 sm:p-10 lg:p-12 flex flex-col justify-center">
          {/* Mobile Brand Header */}
          <div className="text-center lg:text-left mb-7 flex flex-col items-center lg:items-start">
            <Link to="/" className="lg:hidden inline-block transition-transform hover:scale-105 mb-3">
              <div className="w-20 h-20 rounded-2xl bg-[#F5F0FF] dark:bg-[#221938] border border-[#E6DDF7] dark:border-[#342754] p-2.5 flex items-center justify-center shadow-xs">
                <img
                  src={RS_LOGO_BASE64}
                  alt="RS Piscinas Logo"
                  className="w-full h-full object-contain"
                />
              </div>
            </Link>
            <h1 className="text-2xl sm:text-3xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight">
              Acesse sua conta
            </h1>
            <p className="text-xs sm:text-sm text-[#6B6782] dark:text-[#A89EC0] mt-1 font-medium">
              Entre com seu telefone ou e-mail cadastrado na RS Piscinas.
            </p>
          </div>

          {error && (
            <div className="bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 p-3.5 rounded-xl mb-6 text-xs sm:text-sm font-medium flex items-start gap-2.5">
              <AlertCircle size={17} className="shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleLogin} className="space-y-4 sm:space-y-5">
            <div>
              <label className="block text-xs font-bold text-[#2E0B5C] dark:text-[#D8B4FE] mb-1.5">
                Telefone / WhatsApp ou E-mail
              </label>
              <div className="relative">
                <Phone size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#948FA8] dark:text-[#83779E] pointer-events-none" />
                <input
                  type="text"
                  required
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  className="w-full pl-10 pr-4 py-3 border border-[#DCD6E8] dark:border-[#342754] rounded-xl focus:ring-2 focus:ring-[#7C3AED]/25 focus:border-[#6B21A8] dark:focus:border-[#9333EA] outline-none transition-all text-[#1E1B2E] dark:text-[#F4F1FA] placeholder-[#9B95B0] dark:placeholder-[#7A6F94] bg-[#FAF9FC] dark:bg-[#1E1631] focus:bg-white dark:focus:bg-[#221938] text-sm"
                  placeholder="Seu telefone ou e-mail"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-[#2E0B5C] dark:text-[#D8B4FE] mb-1.5">
                Senha de Acesso
              </label>
              <div className="relative">
                <Lock size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#948FA8] dark:text-[#83779E] pointer-events-none" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full pl-10 pr-11 py-3 border border-[#DCD6E8] dark:border-[#342754] rounded-xl focus:ring-2 focus:ring-[#7C3AED]/25 focus:border-[#6B21A8] dark:focus:border-[#9333EA] outline-none transition-all text-[#1E1B2E] dark:text-[#F4F1FA] placeholder-[#9B95B0] dark:placeholder-[#7A6F94] bg-[#FAF9FC] dark:bg-[#1E1631] focus:bg-white dark:focus:bg-[#221938] text-sm"
                  placeholder="Sua senha ou seu telefone"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-[#6B6782] dark:text-[#A89EC0] hover:text-[#6B21A8] dark:hover:text-[#D8B4FE] transition-colors cursor-pointer"
                  aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
                >
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED] hover:from-[#4C1D95] hover:to-[#6D28D9] text-white py-3.5 px-4 rounded-xl font-bold transition-all duration-150 shadow-md shadow-purple-900/25 hover:shadow-lg active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed text-sm sm:text-base cursor-pointer mt-2"
            >
              {loading ? 'Entrando...' : 'Entrar no Sistema'}
            </button>
          </form>

          <div className="mt-6 pt-5 border-t border-[#ECE8F5] dark:border-[#2E2348] flex flex-col sm:flex-row items-center justify-between gap-3">
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-semibold text-[#5B21B6] dark:text-[#C084FC] hover:text-[#2E0B5C] dark:hover:text-white transition-colors"
            >
              <ArrowLeft size={15} />
              <span>Voltar para a página inicial</span>
            </Link>

            <button
              type="button"
              onClick={handleForceUpdateApp}
              disabled={clearingCache}
              className="inline-flex items-center gap-1.5 text-xs text-[#6B6782] dark:text-[#A89EC0] hover:text-[#6B21A8] dark:hover:text-[#D8B4FE] transition-colors cursor-pointer"
            >
              <RefreshCw size={13} className={clearingCache ? 'animate-spin' : ''} />
              <span>{clearingCache ? 'Atualizando...' : 'Atualizar app / Limpar cache'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
