-- ============================================================================
-- Migration 042: Modo Número Pessoal + Blacklist Pessoal SaaS + Mapeamento LID
--
-- Adiciona:
--   1. `channel_connections.inbound_mode` ('open' | 'personal_leads_only')
--   2. `public.personal_contact_exclusions` (blacklist pessoal por tenant)
--   3. `public.whatsapp_lid_mappings` (resolução @lid -> @s.whatsapp.net por tenant)
--   4. Índice funcional de dígitos em `leads_extraidos.telefone`
--   5. Lockdown total de RLS (ENABLE + FORCE + service_role_only) nas 2 novas tabelas
--
-- 100% Idempotente — compatível com Postgres 15+ (Supabase) e PGlite (PG 17).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Modo de entrada por instância em `channel_connections`
-- ----------------------------------------------------------------------------
ALTER TABLE public.channel_connections
  ADD COLUMN IF NOT EXISTS inbound_mode text NOT NULL DEFAULT 'open'
  CHECK (inbound_mode IN ('open', 'personal_leads_only'));

-- ----------------------------------------------------------------------------
-- 2. Blacklist pessoal por tenant (`personal_contact_exclusions`)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.personal_contact_exclusions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  canonical_phone text NOT NULL,
  label text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT personal_contact_exclusions_client_phone_key UNIQUE (client_id, canonical_phone)
);

CREATE INDEX IF NOT EXISTS idx_personal_contact_exclusions_client
  ON public.personal_contact_exclusions (client_id);

-- ----------------------------------------------------------------------------
-- 3. Cache persistente de resolução `@lid` -> `@s.whatsapp.net` por tenant
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.whatsapp_lid_mappings (
  client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  lid_jid text NOT NULL,
  phone_jid text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, lid_jid)
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_lid_mappings_client_phone
  ON public.whatsapp_lid_mappings (client_id, phone_jid);

-- ----------------------------------------------------------------------------
-- 4. Índice funcional de dígitos em `leads_extraidos.telefone`
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_phone_digits
  ON public.leads_extraidos (client_id, (regexp_replace(COALESCE(telefone, ''), '\D', '', 'g')))
  WHERE telefone IS NOT NULL AND telefone <> '';

-- ----------------------------------------------------------------------------
-- 5. RLS Lockdown obrigatório nas 2 novas tabelas (padrão Migration 041)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  tbl text;
  p record;
  has_anon boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon');
  has_auth boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
  has_srv  boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role');
BEGIN
  FOREACH tbl IN ARRAY ARRAY['personal_contact_exclusions', 'whatsapp_lid_mappings']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);

    FOR p IN
      SELECT policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = tbl
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', p.policyname, tbl);
    END LOOP;

    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', tbl);
    IF has_anon THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', tbl);
    END IF;
    IF has_auth THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', tbl);
    END IF;

    IF has_srv THEN
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', tbl);
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
        tbl || '_service_role_only',
        tbl
      );
    END IF;
  END LOOP;
END
$$;

COMMIT;
