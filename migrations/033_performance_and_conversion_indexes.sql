-- ============================================================
-- MIGRATION 033: PERFORMANCE, CONVERSION & ATOMIC WARMUP COUNTERS
-- 100% idempotente (IF NOT EXISTS / CREATE OR REPLACE).
-- ============================================================

-- 1) Garante coluna priority em campaign_targets antes do índice composto de claim
ALTER TABLE IF EXISTS public.campaign_targets
  ADD COLUMN IF NOT EXISTS priority INT NOT NULL DEFAULT 0;

-- 2) Índices compostos de alta performance (claim de campanha + logs de warmup)
CREATE INDEX IF NOT EXISTS idx_campaign_targets_claim
  ON public.campaign_targets (campaign_id, status, priority DESC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_warmup_logs_sender
  ON public.whatsapp_warmup_logs (client_id, sender_instance, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_warmup_logs_receiver
  ON public.whatsapp_warmup_logs (client_id, receiver_instance, created_at DESC);

-- 3) Colunas opcionais de conversão e confirmação de presença
ALTER TABLE IF EXISTS public.leads_extraidos
  ADD COLUMN IF NOT EXISTS valor_proposta NUMERIC;

ALTER TABLE IF EXISTS public.contacts
  ADD COLUMN IF NOT EXISTS preview_opened_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS public.contacts
  ADD COLUMN IF NOT EXISTS preview_open_count INT NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.appointments
  ADD COLUMN IF NOT EXISTS attendance_confirmed_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS public.appointments
  ADD COLUMN IF NOT EXISTS attendance_status TEXT;

-- 4) RPC atômica para incremento dos contadores diários de aquecimento com reset automático por dia BRT
CREATE OR REPLACE FUNCTION public.increment_warmup_daily_counters(
  p_instance_name TEXT,
  p_sent_delta INT DEFAULT 0,
  p_received_delta INT DEFAULT 0,
  p_day_key TEXT DEFAULT NULL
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
  RETURNING
    w.instance_name,
    w.sent_today,
    w.received_today,
    w.health_score,
    w.last_activity_at;
END;
$$;
