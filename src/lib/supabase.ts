import { createClient } from '@supabase/supabase-js';

const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL || '').trim();
const supabaseAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();

if (!supabaseUrl || !supabaseAnonKey) {
  console.error(
    'Variáveis de ambiente VITE_SUPABASE_URL e VITE_SUPABASE_ANON_KEY não encontradas. Configure-as em Settings -> Secrets.'
  );
}

const effectiveUrl = supabaseUrl || 'https://placeholder.supabase.co';
const effectiveAnonKey = supabaseAnonKey || 'missing-anon-key';

export const supabase = createClient(effectiveUrl, effectiveAnonKey);

export const secondarySupabase = createClient(effectiveUrl, effectiveAnonKey, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
    storageKey: 'supabase.secondary.auth.token',
  },
});
