-- =============================================================================
-- SEGURANÇA E ISOLAMENTO POR EMPRESA (ROW LEVEL SECURITY — RLS)
-- RS PISCINAS — SUPABASE / POSTGRESQL
--
-- COMO APLICAR:
--   1. Acesse https://supabase.com/dashboard -> seu projeto -> SQL Editor
--   2. Clique em "New query", cole TODO este script e clique em "Run"
--
-- CARACTERÍSTICAS:
--   - 100% idempotente (pode ser reexecutado com segurança sem perder dados)
--   - Bloqueia totalmente acesso anônimo (anon) a todas as tabelas do sistema
--   - Isola cada empresa (tenant/admin_id) e restringe clientes aos próprios dados
--   - Usa funções SECURITY DEFINER (evita recursão infinita na tabela users)
--   - Backend Node.js (SUPABASE_SERVICE_ROLE_KEY) continua operando normalmente
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. FUNÇÕES AUXILIARES DE AUTENTICAÇÃO E TENANT (SEM RECURSÃO)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.app_is_superadmin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT lower(coalesce(auth.jwt() ->> 'email', '')) = 'servincg@gmail.com';
$$;

CREATE OR REPLACE FUNCTION public.app_current_role()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT u.role::text
  FROM public.users u
  WHERE u.id::text = auth.uid()::text
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.app_current_admin_id()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN u.role::text = 'admin' THEN u.id::text
    ELSE u.admin_id::text
  END
  FROM public.users u
  WHERE u.id::text = auth.uid()::text
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.app_current_client_id()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT u.client_id::text
  FROM public.users u
  WHERE u.id::text = auth.uid()::text
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.app_is_staff()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(public.app_current_role(), '') IN ('admin', 'manager', 'employee');
$$;

CREATE OR REPLACE FUNCTION public.app_is_manager_or_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(public.app_current_role(), '') IN ('admin', 'manager');
$$;

CREATE OR REPLACE FUNCTION public.app_client_in_current_tenant(target_client_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.clients c
    WHERE c.id::text = target_client_id
      AND c.admin_id::text = public.app_current_admin_id()
  );
$$;

CREATE OR REPLACE FUNCTION public.app_can_access_chat_session(target_session_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.chat_sessions s
    WHERE s.id::text = target_session_id
      AND (
        public.app_is_superadmin()
        OR (
          public.app_is_staff()
          AND public.app_client_in_current_tenant(s.client_id::text)
        )
        OR (
          public.app_current_role() = 'client'
          AND s.client_id::text = public.app_current_client_id()
        )
      )
  );
$$;

-- Helper para remover políticas antigas/permissivas de uma tabela com segurança
CREATE OR REPLACE FUNCTION public.app_drop_all_policies(target_table text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  pol record;
BEGIN
  FOR pol IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = target_table
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, target_table);
  END LOOP;
END;
$$;

-- -----------------------------------------------------------------------------
-- 2. TABELA: public.users
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.users') IS NOT NULL THEN
    PERFORM public.app_drop_all_policies('users');
    ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

    -- Leitura: próprio perfil, membros/admin da mesma empresa ou Super Admin
    CREATE POLICY users_select_scoped ON public.users
      FOR SELECT TO authenticated
      USING (
        public.app_is_superadmin()
        OR id::text = auth.uid()::text
        OR id::text = public.app_current_admin_id()
        OR admin_id::text = public.app_current_admin_id()
      );

    -- Inserção: Admin/Manager criando contas do próprio tenant, Super Admin,
    -- ou cliente recém-autenticado vinculando seu próprio perfil (role='client' apenas)
    CREATE POLICY users_insert_scoped ON public.users
      FOR INSERT TO authenticated
      WITH CHECK (
        public.app_is_superadmin()
        OR (
          public.app_is_manager_or_admin()
          AND admin_id::text = public.app_current_admin_id()
          AND role::text IN ('manager', 'employee', 'client')
        )
        OR (
          id::text = auth.uid()::text
          AND role::text = 'client'
        )
      );

    -- Atualização:
    -- - Super Admin pode atualizar qualquer conta
    -- - Próprio usuário pode atualizar seus dados sem alterar seu cargo (role)
    -- - Admin/Manager podem atualizar equipe/clientes do próprio tenant e
    --   configurações da conta principal do próprio tenant (sem alterar role)
    CREATE POLICY users_update_scoped ON public.users
      FOR UPDATE TO authenticated
      USING (
        public.app_is_superadmin()
        OR id::text = auth.uid()::text
        OR (
          public.app_is_manager_or_admin()
          AND (
            id::text = public.app_current_admin_id()
            OR admin_id::text = public.app_current_admin_id()
          )
        )
      )
      WITH CHECK (
        public.app_is_superadmin()
        OR (
          id::text = auth.uid()::text
          AND role::text = public.app_current_role()
        )
        OR (
          public.app_is_manager_or_admin()
          AND (
            (id::text = public.app_current_admin_id() AND role::text = 'admin')
            OR (
              admin_id::text = public.app_current_admin_id()
              AND role::text IN ('manager', 'employee', 'client')
            )
          )
        )
      );

    -- Exclusão: Admin/Manager removendo membros do próprio tenant (exceto a si mesmo) ou Super Admin
    CREATE POLICY users_delete_scoped ON public.users
      FOR DELETE TO authenticated
      USING (
        public.app_is_superadmin()
        OR (
          public.app_is_manager_or_admin()
          AND admin_id::text = public.app_current_admin_id()
          AND id::text <> auth.uid()::text
          AND role::text <> 'admin'
        )
      );
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 3. TABELA: public.clients
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.clients') IS NOT NULL THEN
    PERFORM public.app_drop_all_policies('clients');
    ALTER TABLE public.clients ENABLE ROW LEVEL SECURITY;

    CREATE POLICY clients_select_scoped ON public.clients
      FOR SELECT TO authenticated
      USING (
        public.app_is_superadmin()
        OR (public.app_is_staff() AND admin_id::text = public.app_current_admin_id())
        OR (public.app_current_role() = 'client' AND id::text = public.app_current_client_id())
      );

    CREATE POLICY clients_insert_staff ON public.clients
      FOR INSERT TO authenticated
      WITH CHECK (
        public.app_is_superadmin()
        OR (public.app_is_staff() AND admin_id::text = public.app_current_admin_id())
      );

    CREATE POLICY clients_update_staff ON public.clients
      FOR UPDATE TO authenticated
      USING (
        public.app_is_superadmin()
        OR (public.app_is_staff() AND admin_id::text = public.app_current_admin_id())
      )
      WITH CHECK (
        public.app_is_superadmin()
        OR (public.app_is_staff() AND admin_id::text = public.app_current_admin_id())
      );

    CREATE POLICY clients_delete_staff ON public.clients
      FOR DELETE TO authenticated
      USING (
        public.app_is_superadmin()
        OR (public.app_is_manager_or_admin() AND admin_id::text = public.app_current_admin_id())
      );
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 4. TABELAS DE OPERAÇÃO VISÍVEIS AO CLIENTE (LEITURA PRÓPRIA) E À EQUIPE
--    visits, payments, client_contracts, client_vip_benefits, client_pool_preferences
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'visits',
    'payments',
    'client_contracts',
    'client_vip_benefits',
    'client_pool_preferences'
  ]
  LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      PERFORM public.app_drop_all_policies(tbl);
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);

      EXECUTE format($p$
        CREATE POLICY %I ON public.%I
          FOR SELECT TO authenticated
          USING (
            public.app_is_superadmin()
            OR (public.app_is_staff() AND admin_id::text = public.app_current_admin_id())
            OR (public.app_current_role() = 'client' AND client_id::text = public.app_current_client_id())
          )
      $p$, tbl || '_select_scoped', tbl);

      EXECUTE format($p$
        CREATE POLICY %I ON public.%I
          FOR INSERT TO authenticated
          WITH CHECK (
            public.app_is_superadmin()
            OR (public.app_is_staff() AND admin_id::text = public.app_current_admin_id())
          )
      $p$, tbl || '_insert_staff', tbl);

      EXECUTE format($p$
        CREATE POLICY %I ON public.%I
          FOR UPDATE TO authenticated
          USING (
            public.app_is_superadmin()
            OR (public.app_is_staff() AND admin_id::text = public.app_current_admin_id())
          )
          WITH CHECK (
            public.app_is_superadmin()
            OR (public.app_is_staff() AND admin_id::text = public.app_current_admin_id())
          )
      $p$, tbl || '_update_staff', tbl);

      EXECUTE format($p$
        CREATE POLICY %I ON public.%I
          FOR DELETE TO authenticated
          USING (
            public.app_is_superadmin()
            OR (public.app_is_staff() AND admin_id::text = public.app_current_admin_id())
          )
      $p$, tbl || '_delete_staff', tbl);
    END IF;
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 5. TABELAS EXCLUSIVAS DA EQUIPE (ISOLADAS POR admin_id)
--    oneoffjobs, agenda_contacts, expenses, sms_queue,
--    client_security_notes, client_fiscal_profiles, call_logs
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'oneoffjobs',
    'agenda_contacts',
    'expenses',
    'sms_queue',
    'client_security_notes',
    'client_fiscal_profiles',
    'call_logs'
  ]
  LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      PERFORM public.app_drop_all_policies(tbl);
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);

      EXECUTE format($p$
        CREATE POLICY %I ON public.%I
          FOR ALL TO authenticated
          USING (
            public.app_is_superadmin()
            OR (public.app_is_staff() AND admin_id::text = public.app_current_admin_id())
          )
          WITH CHECK (
            public.app_is_superadmin()
            OR (public.app_is_staff() AND admin_id::text = public.app_current_admin_id())
          )
      $p$, tbl || '_staff_tenant_all', tbl);
    END IF;
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 6. PARCEIROS DA EMPRESA (LEITURA POR EQUIPE/CLIENTES DO TENANT, ESCRITA ADMIN/MANAGER)
--    partner_stores, partner_technicians
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['partner_stores', 'partner_technicians']
  LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      PERFORM public.app_drop_all_policies(tbl);
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);

      EXECUTE format($p$
        CREATE POLICY %I ON public.%I
          FOR SELECT TO authenticated
          USING (
            public.app_is_superadmin()
            OR admin_id::text = public.app_current_admin_id()
          )
      $p$, tbl || '_select_tenant', tbl);

      EXECUTE format($p$
        CREATE POLICY %I ON public.%I
          FOR ALL TO authenticated
          USING (
            public.app_is_superadmin()
            OR (public.app_is_manager_or_admin() AND admin_id::text = public.app_current_admin_id())
          )
          WITH CHECK (
            public.app_is_superadmin()
            OR (public.app_is_manager_or_admin() AND admin_id::text = public.app_current_admin_id())
          )
      $p$, tbl || '_write_manager', tbl);
    END IF;
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 7. CHAT (chat_sessions e chat_messages)
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.chat_sessions') IS NOT NULL THEN
    PERFORM public.app_drop_all_policies('chat_sessions');
    ALTER TABLE public.chat_sessions ENABLE ROW LEVEL SECURITY;

    CREATE POLICY chat_sessions_scoped_all ON public.chat_sessions
      FOR ALL TO authenticated
      USING (
        public.app_is_superadmin()
        OR (
          public.app_is_staff()
          AND public.app_client_in_current_tenant(client_id::text)
        )
        OR (
          public.app_current_role() = 'client'
          AND client_id::text = public.app_current_client_id()
        )
      )
      WITH CHECK (
        public.app_is_superadmin()
        OR (
          public.app_is_staff()
          AND public.app_client_in_current_tenant(client_id::text)
        )
        OR (
          public.app_current_role() = 'client'
          AND client_id::text = public.app_current_client_id()
        )
      );
  END IF;

  IF to_regclass('public.chat_messages') IS NOT NULL THEN
    PERFORM public.app_drop_all_policies('chat_messages');
    ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;

    CREATE POLICY chat_messages_scoped_all ON public.chat_messages
      FOR ALL TO authenticated
      USING (public.app_can_access_chat_session(session_id::text))
      WITH CHECK (public.app_can_access_chat_session(session_id::text));
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 8. TABELA: public.settings
--    - 'platform': leitura por usuários autenticados; escrita somente Super Admin
--    - Demais registros operacionais legados: somente equipe (staff) ou Super Admin
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.settings') IS NOT NULL THEN
    PERFORM public.app_drop_all_policies('settings');
    ALTER TABLE public.settings ENABLE ROW LEVEL SECURITY;

    CREATE POLICY settings_select_scoped ON public.settings
      FOR SELECT TO authenticated
      USING (
        public.app_is_superadmin()
        OR id::text = 'platform'
        OR public.app_is_staff()
      );

    CREATE POLICY settings_insert_scoped ON public.settings
      FOR INSERT TO authenticated
      WITH CHECK (
        public.app_is_superadmin()
        OR (public.app_is_staff() AND id::text <> 'platform')
      );

    CREATE POLICY settings_update_scoped ON public.settings
      FOR UPDATE TO authenticated
      USING (
        public.app_is_superadmin()
        OR (public.app_is_staff() AND id::text <> 'platform')
      )
      WITH CHECK (
        public.app_is_superadmin()
        OR (public.app_is_staff() AND id::text <> 'platform')
      );

    CREATE POLICY settings_delete_scoped ON public.settings
      FOR DELETE TO authenticated
      USING (
        public.app_is_superadmin()
        OR (public.app_is_staff() AND id::text <> 'platform')
      );
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 9. TABELAS SENSÍVEIS GERENCIADAS PELO BACKEND
--    nfse_configs, nfse_invoices, device_tokens
--    (Escritas acontecem pelo servidor Node.js via SUPABASE_SERVICE_ROLE_KEY)
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.nfse_configs') IS NOT NULL THEN
    PERFORM public.app_drop_all_policies('nfse_configs');
    ALTER TABLE public.nfse_configs ENABLE ROW LEVEL SECURITY;

    CREATE POLICY nfse_configs_select_manager ON public.nfse_configs
      FOR SELECT TO authenticated
      USING (
        public.app_is_superadmin()
        OR (public.app_is_manager_or_admin() AND admin_id::text = public.app_current_admin_id())
      );
  END IF;

  IF to_regclass('public.nfse_invoices') IS NOT NULL THEN
    PERFORM public.app_drop_all_policies('nfse_invoices');
    ALTER TABLE public.nfse_invoices ENABLE ROW LEVEL SECURITY;

    CREATE POLICY nfse_invoices_select_manager ON public.nfse_invoices
      FOR SELECT TO authenticated
      USING (
        public.app_is_superadmin()
        OR (public.app_is_manager_or_admin() AND admin_id::text = public.app_current_admin_id())
      );
  END IF;

  IF to_regclass('public.device_tokens') IS NOT NULL THEN
    PERFORM public.app_drop_all_policies('device_tokens');
    ALTER TABLE public.device_tokens ENABLE ROW LEVEL SECURITY;

    CREATE POLICY device_tokens_select_own ON public.device_tokens
      FOR SELECT TO authenticated
      USING (
        public.app_is_superadmin()
        OR user_id::text = auth.uid()::text
      );

    CREATE POLICY device_tokens_delete_own ON public.device_tokens
      FOR DELETE TO authenticated
      USING (
        public.app_is_superadmin()
        OR user_id::text = auth.uid()::text
      );
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 10. RECARREGA O SCHEMA DO POSTGREST IMEDIATAMENTE
-- -----------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';
