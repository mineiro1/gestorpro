-- =========================================================================
-- ESTRUTURA COMPLETA DE TABELAS — RS PISCINAS (SUPABASE / POSTGRESQL)
-- Execute este script UMA VEZ no SQL Editor do Supabase:
--   https://supabase.com/dashboard -> SQL Editor -> New query -> Run
--
-- Seguro para reexecução (idempotente): usa IF NOT EXISTS em tudo e
-- preserva integralmente todos os dados já cadastrados no banco.
-- =========================================================================

-- =========================================================================
-- 1. NOVAS COLUNAS NA TABELA public.clients
--    - Endereço Estruturado para NFS-e Nacional (IBGE, logradouro, número,
--      complemento, bairro; cep/cidade/uf/email já existem em zip/city/state/email)
--    - Piscina sem Cloro (Alergia / Tratamento alternativo)
-- =========================================================================
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS ibge_code text;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS street text;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS street_number text;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS complement text;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS neighborhood text;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS location text;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS chlorine_free boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_clients_chlorine_free ON public.clients(admin_id, chlorine_free);
CREATE INDEX IF NOT EXISTS idx_clients_ibge_code ON public.clients(ibge_code);

-- =========================================================================
-- 2. PERFIL FISCAL E ENDEREÇO ESTRUTURADO DO CLIENTE (NFS-e NACIONAL)
--    Armazena CEP, código IBGE (cMun), logradouro, número, complemento,
--    bairro, cidade, UF, CPF/CNPJ e E-mail (opcional — NFS-e).
-- =========================================================================
CREATE TABLE IF NOT EXISTS public.client_fiscal_profiles (
  client_id text PRIMARY KEY,
  admin_id text NOT NULL,
  cpf_cnpj text,
  email text,
  cep text,
  codigo_municipio_ibge text,
  logradouro text,
  numero text,
  complemento text,
  bairro text,
  cidade text,
  uf text,
  created_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_client_fiscal_profiles_admin_id
  ON public.client_fiscal_profiles(admin_id);
CREATE INDEX IF NOT EXISTS idx_client_fiscal_profiles_cep
  ON public.client_fiscal_profiles(cep);

ALTER TABLE public.client_fiscal_profiles DISABLE ROW LEVEL SECURITY;

-- =========================================================================
-- 3. PREFERÊNCIAS DE TRATAMENTO DA PISCINA (PISCINA SEM CLORO / ALERGIA)
-- =========================================================================
CREATE TABLE IF NOT EXISTS public.client_pool_preferences (
  client_id text PRIMARY KEY,
  admin_id text NOT NULL,
  chlorine_free boolean NOT NULL DEFAULT false,
  treatment_notes text,
  created_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_client_pool_preferences_admin_id
  ON public.client_pool_preferences(admin_id);

ALTER TABLE public.client_pool_preferences DISABLE ROW LEVEL SECURITY;

-- =========================================================================
-- 4. LOJAS PARCEIRAS (Página Lojas Parceiras)
--    Tabela dedicada — impede que os cadastros desapareçam ao atualizar
--    o sistema ou salvar outras configurações.
-- =========================================================================
CREATE TABLE IF NOT EXISTS public.partner_stores (
  id text PRIMARY KEY,
  admin_id text NOT NULL,
  name text NOT NULL,
  phone text NOT NULL,
  notes text,
  created_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_partner_stores_admin_id
  ON public.partner_stores(admin_id);

ALTER TABLE public.partner_stores DISABLE ROW LEVEL SECURITY;

-- =========================================================================
-- 5. TÉCNICOS PARCEIROS (Página Técnicos Parceiros)
--    Tabela dedicada — impede que os cadastros desapareçam ao atualizar
--    o sistema ou salvar outras configurações.
-- =========================================================================
CREATE TABLE IF NOT EXISTS public.partner_technicians (
  id text PRIMARY KEY,
  admin_id text NOT NULL,
  name text NOT NULL,
  phone text NOT NULL,
  specialty text,
  created_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_partner_technicians_admin_id
  ON public.partner_technicians(admin_id);

ALTER TABLE public.partner_technicians DISABLE ROW LEVEL SECURITY;

-- =========================================================================
-- 6. CONFIGURAÇÕES FISCAIS DA NFS-e NACIONAL (POR EMPRESA)
--    Armazena parâmetros fiscais, numeração de DPS e chave IBS/CBS (2027).
--    Obs.: o arquivo .pfx e a senha do Certificado A1 continuam em cofre
--    criptografado separado (AES-256-GCM) no storage privado do servidor.
-- =========================================================================
CREATE TABLE IF NOT EXISTS public.nfse_configs (
  admin_id text PRIMARY KEY,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.nfse_configs DISABLE ROW LEVEL SECURITY;

-- =========================================================================
-- 7. HISTÓRICO DE NOTAS FISCAIS EMITIDAS (NFS-e NACIONAL)
-- =========================================================================
CREATE TABLE IF NOT EXISTS public.nfse_invoices (
  id text PRIMARY KEY,
  admin_id text NOT NULL,
  client_id text NOT NULL,
  client_name text NOT NULL,
  client_document text,
  client_address_summary text,
  payment_id text,
  environment text NOT NULL DEFAULT 'homologacao',
  numero_nfse text NOT NULL,
  serie_dps text NOT NULL DEFAULT '00001',
  numero_dps integer NOT NULL DEFAULT 1,
  chave_acesso text NOT NULL,
  competencia text NOT NULL,
  data_competencia text NOT NULL,
  valor numeric(12,2) NOT NULL DEFAULT 0,
  descricao_servico text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'autorizada',
  error_message text,
  has_pdf boolean NOT NULL DEFAULT false,
  pdf_file_name text NOT NULL DEFAULT '',
  pdf_storage_path text,
  xml_storage_path text,
  issued_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  last_sent_whatsapp_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_nfse_invoices_admin_id
  ON public.nfse_invoices(admin_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS idx_nfse_invoices_client_id
  ON public.nfse_invoices(client_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS idx_nfse_invoices_payment_id
  ON public.nfse_invoices(payment_id);

ALTER TABLE public.nfse_invoices DISABLE ROW LEVEL SECURITY;

-- =========================================================================
-- 8. CONTRATOS E REAJUSTES ANUAIS DE CLIENTES
--    Substitui o armazenamento anterior em localStorage / tabela settings.
-- =========================================================================
CREATE TABLE IF NOT EXISTS public.client_contracts (
  client_id text PRIMARY KEY,
  admin_id text NOT NULL,
  custom_start_date text,
  last_adjustment_date timestamp with time zone,
  last_percent numeric(6,2),
  status text DEFAULT 'active',
  created_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_client_contracts_admin_id
  ON public.client_contracts(admin_id);

ALTER TABLE public.client_contracts DISABLE ROW LEVEL SECURITY;

-- =========================================================================
-- 9. BENEFÍCIOS VIP / DESCONTOS CONCEDIDOS A CLIENTES
--    Substitui o armazenamento anterior em localStorage / tabela settings.
-- =========================================================================
CREATE TABLE IF NOT EXISTS public.client_vip_benefits (
  id text PRIMARY KEY,
  admin_id text NOT NULL,
  client_id text NOT NULL,
  tier text,
  benefit text NOT NULL,
  discount_applied boolean NOT NULL DEFAULT false,
  granted_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_client_vip_benefits_admin_client
  ON public.client_vip_benefits(admin_id, client_id, granted_at DESC);

ALTER TABLE public.client_vip_benefits DISABLE ROW LEVEL SECURITY;

-- =========================================================================
-- 10. AVISOS FIXOS DE SEGURANÇA / ACESSO POR CLIENTE
--     Substitui a gravação anterior em base64 na tabela settings.
-- =========================================================================
CREATE TABLE IF NOT EXISTS public.client_security_notes (
  client_id text PRIMARY KEY,
  admin_id text NOT NULL,
  note text NOT NULL DEFAULT '',
  created_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_client_security_notes_admin_id
  ON public.client_security_notes(admin_id);

ALTER TABLE public.client_security_notes DISABLE ROW LEVEL SECURITY;

-- =========================================================================
-- 11. HISTÓRICO DE LIGAÇÕES (CALL LOGS)
--     Substitui a gravação em memória e em base64 na tabela settings.
-- =========================================================================
CREATE TABLE IF NOT EXISTS public.call_logs (
  id text PRIMARY KEY,
  admin_id text,
  call_id text,
  client_id text,
  client_name text NOT NULL DEFAULT 'Cliente',
  caller_name text NOT NULL DEFAULT 'Colaborador',
  duration integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'completed',
  has_recording boolean NOT NULL DEFAULT false,
  recording_url text,
  created_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_call_logs_created_at
  ON public.call_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_call_logs_client_id
  ON public.call_logs(client_id);
CREATE INDEX IF NOT EXISTS idx_call_logs_admin_id
  ON public.call_logs(admin_id);

ALTER TABLE public.call_logs DISABLE ROW LEVEL SECURITY;

-- =========================================================================
-- 12. DISPOSITIVOS DE NOTIFICAÇÃO PUSH (FCM) POR USUÁRIO
--     Isola tokens de aparelhos fora do JSON users.whatsapp_settings.
-- =========================================================================
CREATE TABLE IF NOT EXISTS public.device_tokens (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  device_id text NOT NULL,
  token text NOT NULL,
  platform text NOT NULL DEFAULT 'android',
  device_name text NOT NULL DEFAULT 'Celular Android',
  last_seen timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  created_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_device_tokens_user_device
  ON public.device_tokens(user_id, device_id);
CREATE INDEX IF NOT EXISTS idx_device_tokens_user_id
  ON public.device_tokens(user_id);

ALTER TABLE public.device_tokens DISABLE ROW LEVEL SECURITY;

-- =========================================================================
-- 13. NOTIFICA O POSTGREST PARA RECARREGAR O SCHEMA DA API IMEDIATAMENTE
-- =========================================================================
NOTIFY pgrst, 'reload schema';
