-- ============================================================================
-- Migration 041: Lockdown Completo de RLS (Todas as Tabelas de `public`)
--                e Rastreamento de Ator (`actor_id`) em `auth_sessions`
--
-- Corrige:
--   - BUG-001 (RT-001): Revoga privilégios de PUBLIC/anon/authenticated,
--     remove policies legadas (anon/authenticated/auth.uid()) e aplica
--     ENABLE + FORCE ROW LEVEL SECURITY exclusivo para `service_role` em
--     TODAS as tabelas e sequences do schema `public`.
--   - BUG-005 (RT-003): Adiciona coluna `actor_id` (com índice parcial) em
--     `public.auth_sessions` para revogação em cascata de sessões de
--     impersonation quando o admin ator for desativado/excluído/revogado.
--
-- 100% Idempotente — compatível com Postgres 15+ (Supabase) e PGlite (PG 17).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. `auth_sessions.actor_id` + índice parcial (BUG-005 / RT-003)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.auth_sessions') IS NOT NULL THEN
    ALTER TABLE public.auth_sessions
      ADD COLUMN IF NOT EXISTS actor_id UUID;

    UPDATE public.auth_sessions
       SET actor_id = client_id
     WHERE actor_id IS NULL
       AND impersonated_as IS NULL;

    CREATE INDEX IF NOT EXISTS idx_auth_sessions_actor
      ON public.auth_sessions (actor_id)
      WHERE revoked_at IS NULL;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. BLOQUEIO DE DDL NO SCHEMA PUBLIC PARA ROLES NÃO-PRIVILEGIADAS
-- ----------------------------------------------------------------------------
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE CREATE ON SCHEMA public FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE CREATE ON SCHEMA public FROM authenticated;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 3. LOCKDOWN TOTAL DE RLS + PRIVILÉGIOS EM TODAS AS TABELAS DE `public`
--    Garante que NENHUMA tabela de `public` fique acessível via PostgREST
--    para `anon` ou `authenticated` (service_role only).
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  rec record;
  p record;
  seq_rec record;
  has_anon boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon');
  has_auth boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
  has_srv  boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role');
BEGIN
  FOR rec IN
    SELECT c.relname AS tbl
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
    ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', rec.tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', rec.tbl);

    FOR p IN
      SELECT policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = rec.tbl
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', p.policyname, rec.tbl);
    END LOOP;

    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', rec.tbl);
    IF has_anon THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', rec.tbl);
    END IF;
    IF has_auth THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', rec.tbl);
    END IF;

    FOR seq_rec IN
      SELECT s.relname AS seq_name
      FROM pg_class s
      JOIN pg_namespace sn ON sn.oid = s.relnamespace
      JOIN pg_depend d ON d.objid = s.oid
      JOIN pg_class tbl ON tbl.oid = d.refobjid
      JOIN pg_namespace tn ON tn.oid = tbl.relnamespace
      WHERE sn.nspname = 'public'
        AND tn.nspname = 'public'
        AND tbl.relname = rec.tbl
        AND s.relkind = 'S'
    LOOP
      EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM PUBLIC', seq_rec.seq_name);
      IF has_anon THEN
        EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM anon', seq_rec.seq_name);
      END IF;
      IF has_auth THEN
        EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM authenticated', seq_rec.seq_name);
      END IF;
      IF has_srv THEN
        EXECUTE format('GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.%I TO service_role', seq_rec.seq_name);
      END IF;
    END LOOP;

    IF has_srv THEN
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', rec.tbl);
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
        rec.tbl || '_service_role_only',
        rec.tbl
      );
    END IF;
  END LOOP;

  -- Revoga acesso direto a quaisquer sequences soltas em public
  REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
  IF has_anon THEN
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
  END IF;
  IF has_auth THEN
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM authenticated;
  END IF;
  IF has_srv THEN
    GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO service_role;
  END IF;
END
$$;

COMMIT;
