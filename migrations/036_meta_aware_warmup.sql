-- ============================================================
-- MIGRATION 036: AQUECEDOR AUTÔNOMO META-AWARE (ZERO-BAN + ALTA EFICIÊNCIA)
-- 100% idempotente (IF NOT EXISTS / CREATE OR REPLACE).
-- ============================================================

-- 1) Colunas Meta-Aware em public.whatsapp_warmup_configs
DO $$ BEGIN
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
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_warmup_configs_client_fsm
  ON public.whatsapp_warmup_configs (client_id, meta_fsm_state, permanently_banned);

-- 2) Rede de Contatos Âncora Reais (AnchorContactPool — quebra grafo fechado GNN)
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

-- 3) Cache Global de Validação `onWhatsApp` (TTL 30 dias — isola scraping de `whatsappNumbers`)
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

-- 4) RLS e permissões estritas (service_role) para as novas tabelas multi-tenant
ALTER TABLE public.whatsapp_anchor_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.phone_wa_validation_cache ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'whatsapp_anchor_contacts' AND policyname = 'service_role_only_anchor_contacts'
  ) THEN
    CREATE POLICY service_role_only_anchor_contacts ON public.whatsapp_anchor_contacts
      FOR ALL USING ((SELECT current_setting('role', true)) = 'service_role')
      WITH CHECK ((SELECT current_setting('role', true)) = 'service_role');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'phone_wa_validation_cache' AND policyname = 'service_role_only_phone_wa_cache'
  ) THEN
    CREATE POLICY service_role_only_phone_wa_cache ON public.phone_wa_validation_cache
      FOR ALL USING ((SELECT current_setting('role', true)) = 'service_role')
      WITH CHECK ((SELECT current_setting('role', true)) = 'service_role');
  END IF;
END $$;

DO $$ BEGIN
  REVOKE ALL ON TABLE public.whatsapp_anchor_contacts, public.phone_wa_validation_cache FROM PUBLIC, anon, authenticated;
  GRANT ALL ON TABLE public.whatsapp_anchor_contacts, public.phone_wa_validation_cache TO service_role;
EXCEPTION WHEN undefined_object THEN NULL;
END $$;

-- 5) Correção M1: RPC `increment_warmup_daily_counters` com filtro multi-tenant `p_client_id`
--    (mantém default NULL no 5º parâmetro para 100% de retrocompatibilidade com chamadas antigas de 4 args)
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
SET search_path = public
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
