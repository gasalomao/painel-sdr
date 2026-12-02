-- ============================================================================
-- Migration 039: Consolidação de Schema (017/033/036), Correção de Regressão
--                RLS da 024 (ENABLE + FORCE RLS + REVOKE anon/authenticated)
--                e Remoção de Índices Redundantes
-- 100% Idempotente — compatível com Postgres 15+ (Supabase) e PGlite.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. GARANTIR TABELA website_run_activities (schema de 017_website_activity_logs.sql)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.website_runs') IS NOT NULL THEN
    CREATE TABLE IF NOT EXISTS public.website_run_activities (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      run_id UUID NOT NULL REFERENCES public.website_runs(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK (type IN (
        'tool_start', 'tool_complete', 'tool_error',
        'model_start', 'model_thinking', 'model_complete', 'model_error',
        'validation_start', 'validation_complete', 'validation_error',
        'build_start', 'build_progress', 'build_complete', 'build_error',
        'checkpoint_created', 'revision_created',
        'thinking', 'planning', 'error', 'info'
      )),
      message TEXT NOT NULL,
      status TEXT CHECK (status IN ('pending', 'success', 'error')),
      details JSONB,
      duration_ms INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_website_run_activities_run_id
      ON public.website_run_activities (run_id);
    CREATE INDEX IF NOT EXISTS idx_website_run_activities_created_at
      ON public.website_run_activities (run_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_website_run_activities_type
      ON public.website_run_activities (run_id, type);
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. COLUNAS E ÍNDICES FALTANTES DE 033_performance_and_conversion_indexes.sql
--    (sem CONCURRENTLY para funcionar em transações e PGlite)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.campaign_targets') IS NOT NULL THEN
    ALTER TABLE public.campaign_targets
      ADD COLUMN IF NOT EXISTS priority INT NOT NULL DEFAULT 0;

    CREATE INDEX IF NOT EXISTS idx_campaign_targets_claim
      ON public.campaign_targets (campaign_id, status, priority DESC, created_at ASC);
  END IF;

  IF to_regclass('public.whatsapp_warmup_logs') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_warmup_logs_sender
      ON public.whatsapp_warmup_logs (client_id, sender_instance, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_warmup_logs_receiver
      ON public.whatsapp_warmup_logs (client_id, receiver_instance, created_at DESC);
  END IF;

  IF to_regclass('public.leads_extraidos') IS NOT NULL THEN
    ALTER TABLE public.leads_extraidos
      ADD COLUMN IF NOT EXISTS valor_proposta NUMERIC;
  END IF;

  IF to_regclass('public.contacts') IS NOT NULL THEN
    ALTER TABLE public.contacts
      ADD COLUMN IF NOT EXISTS preview_opened_at TIMESTAMPTZ;

    ALTER TABLE public.contacts
      ADD COLUMN IF NOT EXISTS preview_open_count INT NOT NULL DEFAULT 0;
  END IF;

  IF to_regclass('public.appointments') IS NOT NULL THEN
    ALTER TABLE public.appointments
      ADD COLUMN IF NOT EXISTS attendance_confirmed_at TIMESTAMPTZ;

    ALTER TABLE public.appointments
      ADD COLUMN IF NOT EXISTS attendance_status TEXT;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 3. COLUNAS, TABELAS E RPC DE 036_meta_aware_warmup.sql
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.whatsapp_warmup_configs') IS NOT NULL THEN
    ALTER TABLE public.whatsapp_warmup_configs
      ADD COLUMN IF NOT EXISTS cohort TEXT NOT NULL DEFAULT 'virgin',
      ADD COLUMN IF NOT EXISTS meta_fsm_state TEXT NOT NULL DEFAULT 'S1_QR_QUARANTINE',
      ADD COLUMN IF NOT EXISTS meta_trust_index INTEGER NOT NULL DEFAULT 50,
      ADD COLUMN IF NOT EXISTS qr_paired_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS last_phone_checkin_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS outbound_ramp_step INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS outbound_ramp_step_since TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS status_cooldown_until TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS permanently_banned BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS banned_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS banned_reason TEXT;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conname = 'chk_warmup_cohort'
    ) THEN
      ALTER TABLE public.whatsapp_warmup_configs
        ADD CONSTRAINT chk_warmup_cohort
        CHECK (cohort IN ('virgin', 'warm_existing', 'veteran'));
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conname = 'chk_warmup_meta_fsm_state'
    ) THEN
      ALTER TABLE public.whatsapp_warmup_configs
        ADD CONSTRAINT chk_warmup_meta_fsm_state
        CHECK (meta_fsm_state IN (
          'S0_PREFLIGHT',
          'S1_QR_QUARANTINE',
          'S2_SEEDING',
          'S3_EXPANSION',
          'S4_INBOUND_ACTIVE',
          'S5_OUTBOUND_RAMP',
          'S6_VETERAN_STEADY',
          'D1_THROTTLED',
          'D2_REHAB',
          'D3_QUARANTINED',
          'D4_RETIRED_BANNED'
        ));
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conname = 'chk_warmup_meta_trust_index'
    ) THEN
      ALTER TABLE public.whatsapp_warmup_configs
        ADD CONSTRAINT chk_warmup_meta_trust_index
        CHECK (meta_trust_index BETWEEN 0 AND 100);
    END IF;

    CREATE INDEX IF NOT EXISTS idx_warmup_configs_client_fsm
      ON public.whatsapp_warmup_configs (client_id, meta_fsm_state, permanently_banned);
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS public.whatsapp_anchor_contacts (
  id                  TEXT PRIMARY KEY,
  client_id           UUID NOT NULL,
  name                TEXT NOT NULL,
  phone               TEXT NOT NULL,
  saved_in_phonebook  BOOLEAN NOT NULL DEFAULT false,
  active              BOOLEAN NOT NULL DEFAULT true,
  last_interaction_at TIMESTAMPTZ,
  interactions_7d     INTEGER NOT NULL DEFAULT 0 CHECK (interactions_7d >= 0),
  notes               TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (client_id, phone)
);

CREATE INDEX IF NOT EXISTS idx_anchor_contacts_client_active
  ON public.whatsapp_anchor_contacts (client_id, active, saved_in_phonebook, interactions_7d);

CREATE TABLE IF NOT EXISTS public.phone_wa_validation_cache (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id       UUID NOT NULL,
  canonical_phone TEXT NOT NULL,
  exists_on_wa    BOOLEAN NOT NULL DEFAULT false,
  resolved_jid    TEXT,
  checked_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '30 days'),
  UNIQUE (client_id, canonical_phone)
);

CREATE INDEX IF NOT EXISTS idx_phone_wa_cache_client_expires
  ON public.phone_wa_validation_cache (client_id, expires_at DESC);

DROP FUNCTION IF EXISTS public.increment_warmup_daily_counters(TEXT, INT, INT, TEXT);

CREATE OR REPLACE FUNCTION public.increment_warmup_daily_counters(
  p_instance_name TEXT,
  p_sent_delta INT DEFAULT 0,
  p_received_delta INT DEFAULT 0,
  p_day_key TEXT DEFAULT NULL,
  p_client_id UUID DEFAULT NULL
)
RETURNS TABLE (
  instance_name TEXT,
  sent_today INT,
  received_today INT,
  health_score INT,
  last_activity_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_day_key TEXT := COALESCE(
    NULLIF(trim(p_day_key), ''),
    to_char(v_now AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD')
  );
  v_sent_delta INT := GREATEST(0, COALESCE(p_sent_delta, 0));
  v_received_delta INT := GREATEST(0, COALESCE(p_received_delta, 0));
  v_health_delta INT := CASE WHEN (v_sent_delta + v_received_delta) > 0 THEN 1 ELSE 0 END;
BEGIN
  RETURN QUERY
  UPDATE public.whatsapp_warmup_configs w
  SET
    sent_today = CASE
      WHEN w.last_activity_at IS NULL
        OR to_char(w.last_activity_at AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') = v_day_key
      THEN COALESCE(w.sent_today, 0) + v_sent_delta
      ELSE v_sent_delta
    END,
    received_today = CASE
      WHEN w.last_activity_at IS NULL
        OR to_char(w.last_activity_at AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') = v_day_key
      THEN COALESCE(w.received_today, 0) + v_received_delta
      ELSE v_received_delta
    END,
    health_score = LEAST(100, COALESCE(w.health_score, 100) + v_health_delta),
    last_activity_at = v_now,
    updated_at = v_now
  WHERE w.instance_name = p_instance_name
    AND (p_client_id IS NULL OR w.client_id = p_client_id)
  RETURNING
    w.instance_name,
    w.sent_today,
    w.received_today,
    w.health_score,
    w.last_activity_at;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_warmup_daily_counters(TEXT, INT, INT, TEXT, UUID) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.increment_warmup_daily_counters(TEXT, INT, INT, TEXT, UUID) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.increment_warmup_daily_counters(TEXT, INT, INT, TEXT, UUID) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.increment_warmup_daily_counters(TEXT, INT, INT, TEXT, UUID) TO service_role;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 4. CORREÇÃO DE REGRESSÃO RLS DA MIGRATION 024 + TABELAS WARMUP / ACTIVITIES
--    ENABLE + FORCE RLS, REVOKE ALL FROM PUBLIC/anon/authenticated,
--    DROP de todas as policies permissivas (anon/authenticated/auth.uid())
--    e policy estrita exclusiva para service_role.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  target_tables text[] := ARRAY[
    'website_settings',
    'website_revisions',
    'website_assets',
    'website_builds',
    'website_deployments',
    'website_domains',
    'website_form_submissions',
    'website_usage',
    'website_rate_limits',
    'website_workers',
    'kanban_columns',
    'ai_organizer_runs',
    'website_run_activities',
    'messages',
    'historico_ia_leads',
    'whatsapp_warmup_configs',
    'whatsapp_warmup_logs',
    'whatsapp_warmup_conversations',
    'whatsapp_warmup_groups',
    'whatsapp_warmup_group_members',
    'whatsapp_anchor_contacts',
    'phone_wa_validation_cache'
  ];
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
      AND (
        c.relname = ANY (target_tables)
        OR c.relname LIKE 'whatsapp\_warmup\_%' ESCAPE '\'
      )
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
END
$$;

-- ----------------------------------------------------------------------------
-- 5. REMOVER ÍNDICES REDUNDANTES
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_ct_priority;
DROP INDEX IF EXISTS public.idx_chat_buffers_client_instance_jid;

COMMIT;
