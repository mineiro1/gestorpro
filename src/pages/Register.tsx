import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { RS_LOGO_BASE64 } from '../assets/logoBase64';

export default function Register() {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      let email = phone.trim();
      let cleanPhone = phone.replace(/\D/g, '');
      
      if (!email.includes('@')) {
        if (cleanPhone.length < 10) {
          throw new Error('Telefone inválido.');
        }
        email = `${cleanPhone}@gestaopro.com`;
      } else {
        // Since it's an email, we don't have a phone number, just keep it empty or same as email.
        cleanPhone = '';
      }
      
      const { data, error: signUpError } = await supabase.auth.signUp({
        email: email,
        password: password,
        options: {
          data: {
            full_name: name,
            role: 'admin',
          }
        }
      });

      if (signUpError) {
        throw signUpError;
      }

      const user = data.user;

      if (!user) {
        throw new Error('Erro ao criar usuário.');
      }

      // Check if user was already created through handle_new_user trigger in Supabase (from schema)
      const { data: existingUser } = await supabase
        .from('users')
        .select('*')
        .eq('id', user.id)
        .single();
        
      const trialExpiry = new Date();
      trialExpiry.setDate(trialExpiry.getDate() + 7); // 7 days trial

      if (existingUser) {
        // Just update missing properties
        await supabase.from('users').update({
          phone: cleanPhone,
          admin_id: user.id,
          subscription_status: 'trial',
          subscription_expires_at: trialExpiry.toISOString(),
          password: password,
        }).eq('id', user.id);
      } else {
        await supabase.from('users').insert({
          id: user.id,
          role: 'admin',
          name,
          phone: cleanPhone,
          email: email,
          admin_id: user.id,
          subscription_status: 'trial',
          subscription_expires_at: trialExpiry.toISOString(),
          password: password,
        });
      }

      navigate('/dashboard');
    } catch (err: any) {
      if (err.message === 'Telefone inválido.') {
        setError(err.message);
      } else if (err.message?.includes('User already registered') || err.message?.includes('unique constraint')) {
        setError('Este telefone ou e-mail já está em uso. Redirecionando para o login...');
        setTimeout(() => {
          navigate('/login', { state: { phone: phone }});
        }, 2000);
      } else if (err.message?.includes('Email not confirmed')) {
        setError('Por favor, desative a confirmação de e-mail no painel do Supabase: Authentication -> Providers -> Email -> Desmarque "Confirm email".');
      } else if (err.message?.includes('Email logins are disabled')) {
        setError('Por favor, ative o provedor de E-mail no painel do Supabase: Authentication -> Providers -> Email -> Enable Email provider.');
      } else if (err.message?.includes('FetchError') || err.message?.includes('Network request failed')) {
        setError('Erro de conexão. Verifique sua internet, desative bloqueadores de anúncios (AdBlock) ou tente em uma aba anônima.');
      } else {
        console.error(err);
        setError(`Erro ao criar conta: Tente novamente. Se o problema persistir, contate o suporte.`);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-[#2E0B5C] via-[#3B0F73] to-[#200544] flex items-center justify-center p-4 relative overflow-hidden">
      {/* Subtle Ambient Glow */}
      <div className="absolute top-1/4 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[500px] h-[500px] bg-[#7C3AED]/20 rounded-full blur-3xl pointer-events-none" />

      <div className="max-w-md w-full bg-white rounded-3xl shadow-2xl border border-[#E6E2F0] overflow-hidden relative z-10">
        <div className="h-1.5 bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />
        <div className="p-8 sm:p-10">
          <div className="text-center mb-8 flex flex-col items-center">
            <Link to="/" className="inline-block transition-transform hover:scale-105">
              <img 
                src={RS_LOGO_BASE64} 
                alt="RS Piscinas Logo" 
                className="w-20 h-20 mb-3 object-contain drop-shadow-sm" 
              />
            </Link>
            <h1 className="text-2xl sm:text-3xl font-extrabold text-[#1E1B2E] tracking-tight">
              Criar <span className="text-[#6B21A8]">Conta</span>
            </h1>
            <p className="text-xs sm:text-sm text-[#6B6782] mt-1">Cadastro de Administrador / RS Piscinas</p>
          </div>

          {error && (
            <div className="bg-red-50 border border-red-200 text-red-700 p-3.5 rounded-xl mb-6 text-xs sm:text-sm font-medium flex items-center gap-2">
              <span>⚠️</span>
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleRegister} className="space-y-4 sm:space-y-5">
            <div>
              <label className="block text-xs font-bold text-[#6B6782] uppercase tracking-wider mb-1.5">
                Nome Completo
              </label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-4 py-3 border border-[#D8D0E8] rounded-xl focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none transition-all text-[#1E1B2E] placeholder-[#948FA8] bg-[#FAF9FC] focus:bg-white text-sm"
                placeholder="Seu nome"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#6B6782] uppercase tracking-wider mb-1.5">
                Número de Telefone (WhatsApp)
              </label>
              <input
                type="text"
                required
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="w-full px-4 py-3 border border-[#D8D0E8] rounded-xl focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none transition-all text-[#1E1B2E] placeholder-[#948FA8] bg-[#FAF9FC] focus:bg-white text-sm"
                placeholder="(67) 99249-9469"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#6B6782] uppercase tracking-wider mb-1.5">
                Senha
              </label>
              <input
                type="password"
                required
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-4 py-3 border border-[#D8D0E8] rounded-xl focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none transition-all text-[#1E1B2E] placeholder-[#948FA8] bg-[#FAF9FC] focus:bg-white text-sm"
                placeholder="••••••••"
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full bg-[#6B21A8] hover:bg-[#581C87] text-white py-3.5 px-4 rounded-xl font-bold transition-all duration-200 shadow-sm disabled:opacity-50 disabled:cursor-not-allowed text-sm sm:text-base cursor-pointer mt-2"
            >
              {loading ? 'Criando...' : 'Criar Conta'}
            </button>
          </form>

          <div className="mt-8 pt-6 border-t border-[#EFEBF7] text-center">
            <p className="text-xs sm:text-sm text-[#6B6782]">
              Já tem uma conta?{' '}
              <Link to="/login" className="text-[#6B21A8] font-bold hover:underline">
                Fazer Login
              </Link>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
