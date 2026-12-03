-- ============================================================================
-- Migration 040: Autonomous Closer Hardening, Follow-up Anti-Collision (1..6
--                & D+14/43200m), Exclusividade claim_agent_jobs por conversa,
--                tenant_preview_domains e Índices Parciais (sem CONCURRENTLY).
-- 100% Idempotente — compatível com Postgres 15+ (Supabase) e PGlite (PG 17).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- BLOCO 1: `scheduled_preview_deliveries` — delivery_slot com prime times
--          + ENABLE/FORCE RLS + REVOKE anon/authenticated + service_role_only
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  c record;
  p record;
  has_anon boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon');
  has_auth boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
  has_srv  boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role');
  has_auth_role_fn boolean := to_regprocedure('auth.role()') IS NOT NULL;
BEGIN
  IF to_regclass('public.scheduled_preview_deliveries') IS NOT NULL THEN
    FOR c IN
      SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
      WHERE nsp.nspname = 'public'
        AND rel.relname = 'scheduled_preview_deliveries'
        AND con.contype = 'c'
        AND pg_get_constraintdef(con.oid) ILIKE '%delivery_slot%'
    LOOP
      EXECUTE format('ALTER TABLE public.scheduled_preview_deliveries DROP CONSTRAINT IF EXISTS %I', c.conname);
    END LOOP;

    ALTER TABLE public.scheduled_preview_deliveries
      DROP CONSTRAINT IF EXISTS scheduled_preview_deliveries_delivery_slot_check;

    ALTER TABLE public.scheduled_preview_deliveries
      ADD CONSTRAINT scheduled_preview_deliveries_delivery_slot_check
      CHECK (delivery_slot IN (
        'now',
        'plus_3h',
        'evening_18h',
        'next_morning_09h',
        'prime_0845',
        'prime_1300',
        'prime_1800',
        'custom'
      ));

    ALTER TABLE public.scheduled_preview_deliveries ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.scheduled_preview_deliveries FORCE ROW LEVEL SECURITY;

    FOR p IN
      SELECT policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'scheduled_preview_deliveries'
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.scheduled_preview_deliveries', p.policyname);
    END LOOP;

    REVOKE ALL ON TABLE public.scheduled_preview_deliveries FROM PUBLIC;
    IF has_anon THEN
      REVOKE ALL ON TABLE public.scheduled_preview_deliveries FROM anon;
    END IF;
    IF has_auth THEN
      REVOKE ALL ON TABLE public.scheduled_preview_deliveries FROM authenticated;
    END IF;

    IF has_srv THEN
      GRANT ALL ON TABLE public.scheduled_preview_deliveries TO service_role;
      IF has_auth_role_fn THEN
        CREATE POLICY service_role_only
          ON public.scheduled_preview_deliveries
          FOR ALL
          TO service_role
          USING (auth.role() = 'service_role')
          WITH CHECK (auth.role() = 'service_role');
      ELSE
        CREATE POLICY service_role_only
          ON public.scheduled_preview_deliveries
          FOR ALL
          TO service_role
          USING ((SELECT current_setting('role', true)) = 'service_role')
          WITH CHECK ((SELECT current_setting('role', true)) = 'service_role');
      END IF;
    END IF;
  END IF;
END
$$;

-- Garantir coluna previa_status quando leads_extraidos existir (idempotente)
DO $$
BEGIN
  IF to_regclass('public.leads_extraidos') IS NOT NULL THEN
    ALTER TABLE public.leads_extraidos
      ADD COLUMN IF NOT EXISTS previa_status TEXT;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- BLOCO 2: `enqueue_agent_followup` & `prepare_agent_followup` (base 037)
--          - Passos 1..6 e delay 1..43200 minutos (suportando D+14 = 20160 min)
--          - p_next_delay_minutes integer DEFAULT NULL (100% retrocompatível)
--          - Trava SQL anti-colisão contra previa_status e scheduled_preview_deliveries
--          - Respeita allow_after_human_handoff_post_preview quando aplicável
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  has_anon boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon');
  has_auth boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
  has_srv  boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role');
BEGIN
  IF to_regclass('public.agent_followups') IS NOT NULL
     AND to_regclass('public.agent_settings') IS NOT NULL
     AND to_regclass('public.sessions') IS NOT NULL
     AND to_regclass('public.contacts') IS NOT NULL THEN

    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.enqueue_agent_followup(
        p_client uuid,
        p_agent integer,
        p_session uuid,
        p_jid text,
        p_instance text,
        p_initial_sent_at timestamptz,
        p_contact uuid DEFAULT NULL,
        p_lead bigint DEFAULT NULL
      )
      RETURNS jsonb
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = public, extensions, pg_temp
      AS $body$
      DECLARE
        a public.agent_settings%ROWTYPE;
        f public.agent_followups%ROWTYPE;
        delay_minutes integer;
        v_max_step integer := 4;
      BEGIN
        IF p_client IS NULL
           OR p_agent IS NULL OR p_agent <= 0
           OR p_jid IS NULL
           OR p_jid !~ '^(?:[1-9][0-9]{7,19}@s[.]whatsapp[.]net|ig:[0-9]{5,30})$'
           OR p_instance IS NULL OR btrim(p_instance) = ''
           OR p_initial_sent_at IS NULL
           OR p_initial_sent_at > clock_timestamp() + interval '1 minute' THEN
          RAISE EXCEPTION 'followup_invalid_input';
        END IF;

        SELECT * INTO a FROM public.agent_settings WHERE id = p_agent AND client_id = p_client;
        IF NOT FOUND
           OR a.is_active IS DISTINCT FROM true
           OR a.options->'follow_up'->'enabled' IS DISTINCT FROM 'true'::jsonb THEN
          RAISE EXCEPTION 'followup_agent_disabled';
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM public.channel_connections
          WHERE client_id = p_client AND agent_id = p_agent AND instance_name = p_instance
        ) THEN
          RAISE EXCEPTION 'followup_channel_not_owned';
        END IF;

        IF coalesce(a.options->'follow_up'->>'follow_up_1h_delay_minutes', '') !~ '^[0-9]{1,6}$' THEN
          RAISE EXCEPTION 'followup_invalid_delay';
        END IF;
        delay_minutes := (a.options->'follow_up'->>'follow_up_1h_delay_minutes')::integer;
        IF delay_minutes NOT BETWEEN 1 AND 43200 THEN
          RAISE EXCEPTION 'followup_invalid_delay';
        END IF;

        IF coalesce(a.options->'follow_up'->>'max_attempts', '') ~ '^[1-6]$' THEN
          v_max_step := (a.options->'follow_up'->>'max_attempts')::integer;
        ELSIF coalesce(a.options->'followup_strategy'->>'max_attempts', '') ~ '^[1-6]$' THEN
          v_max_step := (a.options->'followup_strategy'->>'max_attempts')::integer;
        END IF;

        IF NOT EXISTS (
          SELECT 1
          FROM public.sessions s
          JOIN public.contacts c ON c.id = s.contact_id AND c.client_id = s.client_id
          WHERE s.id = p_session
            AND s.client_id = p_client
            AND s.agent_id = p_agent
            AND s.instance_name = p_instance
            AND c.remote_jid = p_jid
            AND (p_contact IS NULL OR s.contact_id = p_contact)
        ) THEN
          RAISE EXCEPTION 'followup_session_not_owned';
        END IF;

        INSERT INTO public.agent_followups (
          client_id, agent_id, session_uuid, remote_jid, instance_name,
          initial_sent_at, contact_uuid, lead_id, max_step, next_send_at
        )
        VALUES (
          p_client::text, p_agent, p_session, p_jid, p_instance,
          p_initial_sent_at, p_contact, p_lead, v_max_step,
          p_initial_sent_at + make_interval(mins => delay_minutes)
        )
        ON CONFLICT (client_id, agent_id, remote_jid)
          WHERE status IN ('pending', 'processing', 'sending', 'ambiguous')
        DO NOTHING
        RETURNING * INTO f;

        IF NOT FOUND THEN
          SELECT * INTO f
          FROM public.agent_followups
          WHERE client_id = p_client::text
            AND agent_id = p_agent
            AND remote_jid = p_jid
            AND status IN ('pending', 'processing', 'sending', 'ambiguous');
        END IF;

        IF f.id IS NULL THEN
          RAISE EXCEPTION 'followup_enqueue_not_confirmed';
        END IF;

        RETURN to_jsonb(f);
      END
      $body$;
    $fn$;

    -- Remove sobrecarga antiga (7 args) para manter chamadas legadas de 7 args sem ambiguidade
    DROP FUNCTION IF EXISTS public.prepare_agent_followup(bigint, uuid, integer, integer, uuid, uuid, text);

    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.prepare_agent_followup(
        p_id bigint,
        p_client uuid,
        p_agent integer,
        p_step integer,
        p_claim uuid,
        p_attempt uuid,
        p_content text,
        p_next_delay_minutes integer DEFAULT NULL
      )
      RETURNS jsonb
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = public, extensions, pg_temp
      AS $body$
      DECLARE
        f public.agent_followups%ROWTYPE;
        a public.agent_settings%ROWTYPE;
        cfg jsonb;
        step_name text;
        next_name text;
        next_delay integer := 0;
        v_is_ig boolean := false;
        v_ig_window_expires_at timestamptz;
        v_previa_status text := NULL;
        v_has_pending_preview_delivery boolean := false;
        v_is_preview_owed boolean := false;
        v_is_post_preview_stage boolean := false;
        v_allow_post_preview_handoff boolean := false;
      BEGIN
        SELECT * INTO f
        FROM public.agent_followups
        WHERE id = p_id
          AND client_id = p_client::text
          AND agent_id = p_agent
          AND current_step = p_step
          AND claim_id = p_claim
          AND status = 'processing'
          AND lease_expires_at > clock_timestamp()
        FOR UPDATE;

        IF NOT FOUND THEN
          RAISE EXCEPTION 'followup_claim_lost';
        END IF;

        IF p_attempt IS NULL
           OR p_step NOT BETWEEN 1 AND 6
           OR f.max_step NOT BETWEEN p_step AND 6
           OR f.initial_sent_at IS NULL
           OR f.instance_name IS NULL
           OR f.remote_jid !~ '^(?:[1-9][0-9]{7,19}@s[.]whatsapp[.]net|ig:[0-9]{5,30})$' THEN
          RAISE EXCEPTION 'followup_invalid_input';
        END IF;

        v_is_ig := f.remote_jid ~ '^ig:[0-9]{5,30}$';

        SELECT * INTO a FROM public.agent_settings WHERE id = p_agent AND client_id = p_client FOR SHARE;

        IF FOUND THEN
          v_allow_post_preview_handoff := (
            coalesce(a.options->'followup_strategy'->>'allow_after_human_handoff_post_preview', '') = 'true'
            OR coalesce(a.options->'follow_up'->>'allow_after_human_handoff_post_preview', '') = 'true'
          );
        END IF;

        IF to_regclass('public.leads_extraidos') IS NOT NULL THEN
          SELECT l.previa_status
            INTO v_previa_status
          FROM public.leads_extraidos l
          WHERE l.client_id = p_client
            AND (
              (f.lead_id IS NOT NULL AND l.id = f.lead_id)
              OR l."remoteJid" = f.remote_jid
            )
          ORDER BY CASE WHEN f.lead_id IS NOT NULL AND l.id = f.lead_id THEN 0 ELSE 1 END, l.id DESC
          LIMIT 1;
        END IF;

        IF to_regclass('public.scheduled_preview_deliveries') IS NOT NULL THEN
          SELECT EXISTS (
            SELECT 1
            FROM public.scheduled_preview_deliveries d
            WHERE d.client_id = p_client
              AND (
                d.remote_jid = f.remote_jid
                OR (f.contact_uuid IS NOT NULL AND d.contact_id = f.contact_uuid)
              )
              AND d.status IN ('pending', 'processing')
          ) INTO v_has_pending_preview_delivery;
        END IF;

        v_is_preview_owed := coalesce(v_previa_status, '') IN (
          'PREVIA_SOLICITADA',
          'GERANDO_WORKSPACE',
          'EXECUTANDO_OPENCODE',
          'FAZENDO_DEPLOY',
          'INSPECIONANDO_QA',
          'PREVIA_RETRY_PENDENTE',
          'PREVIA_AGUARDANDO_ENTREGA',
          'PREVIA_FALHA_DEFINITIVA'
        );

        v_is_post_preview_stage := coalesce(v_previa_status, '') IN (
          'PREVIA_PRONTA',
          'PREVIA_ENTREGUE',
          'ENVIADA',
          'PREVIA_ACEITA_X1'
        );

        IF a.id IS NULL
           OR a.is_active IS DISTINCT FROM true
           OR a.options->'follow_up'->'enabled' IS DISTINCT FROM 'true'::jsonb
           OR NOT EXISTS (
             SELECT 1 FROM public.channel_connections
             WHERE client_id = p_client AND agent_id = p_agent AND instance_name = f.instance_name
           )
           OR EXISTS (
             SELECT 1 FROM public.chats_dashboard
             WHERE client_id = p_client
               AND remote_jid = f.remote_jid
               AND instance_name = f.instance_name
               AND is_from_me IS FALSE
               AND created_at >= f.initial_sent_at
           )
           OR NOT EXISTS (
             SELECT 1
             FROM public.sessions s
             JOIN public.contacts c ON c.id = s.contact_id AND c.client_id = s.client_id
             WHERE s.id = f.session_uuid
               AND s.client_id = p_client
               AND s.agent_id = p_agent
               AND c.remote_jid = f.remote_jid
               AND s.instance_name = f.instance_name
               AND (
                 s.bot_status = 'bot_active'
                 OR (s.bot_status = 'human_takeover' AND s.resume_at <= clock_timestamp())
                 OR (
                   (v_is_preview_owed OR v_has_pending_preview_delivery)
                   AND s.bot_status IN ('bot_paused', 'paused_manual', 'human_takeover')
                 )
                 OR (
                   v_allow_post_preview_handoff
                   AND v_is_post_preview_stage
                   AND s.bot_status IN ('bot_paused', 'paused_manual', 'human_takeover')
                 )
               )
           )
           OR EXISTS (
             SELECT 1 FROM public.app_settings
             WHERE key IN ('global_ai_paused_until', 'global_ai_paused_until:' || f.instance_name)
               AND value IS NOT NULL AND value <> ''
               AND CASE WHEN value = 'forever' THEN true ELSE value::timestamptz > clock_timestamp() END
           )
           OR EXISTS (
             SELECT 1 FROM public.ai_control
             WHERE remote_jid = f.remote_jid
               AND is_paused IS TRUE
               AND (paused_until IS NULL OR paused_until > clock_timestamp())
           ) THEN
          UPDATE public.agent_followups
             SET status = 'cancelled',
                 claim_id = NULL,
                 lease_expires_at = NULL,
                 error_message = NULL,
                 updated_at = clock_timestamp()
           WHERE id = p_id
           RETURNING * INTO f;
          RETURN jsonb_build_object('action', 'cancelled', 'followup', to_jsonb(f));
        END IF;

        -- Trava anti-colisão: prévia devida ou entrega agendada ativa impede envio/cancelamento
        IF v_is_preview_owed OR v_has_pending_preview_delivery THEN
          UPDATE public.agent_followups
             SET status = 'pending',
                 next_send_at = GREATEST(coalesce(next_send_at, clock_timestamp()), clock_timestamp()) + interval '15 minutes',
                 claim_id = NULL,
                 lease_expires_at = NULL,
                 error_message = NULL,
                 updated_at = clock_timestamp()
           WHERE id = p_id
           RETURNING * INTO f;
          RETURN jsonb_build_object(
            'action', 'deferred',
            'reason', CASE WHEN v_has_pending_preview_delivery THEN 'scheduled_preview_delivery_pending' ELSE 'preview_owed' END,
            'followup', to_jsonb(f)
          );
        END IF;

        -- Trava 9-IG (Janela 24h Meta): bloqueia disparo se a janela do Instagram expirou
        IF v_is_ig THEN
          SELECT s.ig_window_expires_at
            INTO v_ig_window_expires_at
          FROM public.sessions s
          WHERE s.id = f.session_uuid
            AND s.client_id = p_client;

          IF v_ig_window_expires_at IS NULL OR v_ig_window_expires_at <= clock_timestamp() THEN
            UPDATE public.agent_followups
               SET status = 'cancelled',
                   claim_id = NULL,
                   lease_expires_at = NULL,
                   error_message = 'ig_window_24h_expired',
                   updated_at = clock_timestamp()
             WHERE id = p_id
             RETURNING * INTO f;
            RETURN jsonb_build_object(
              'action', 'cancelled',
              'reason', 'ig_window_24h_expired',
              'followup', to_jsonb(f)
            );
          END IF;
        END IF;

        cfg := a.options->'follow_up';
        step_name := CASE p_step
          WHEN 1 THEN '1h'
          WHEN 2 THEN '4h'
          WHEN 3 THEN '24h'
          WHEN 4 THEN '48h'
          WHEN 5 THEN 'step5'
          WHEN 6 THEN 'step6'
        END;

        IF p_step < f.max_step THEN
          IF p_next_delay_minutes IS NOT NULL THEN
            IF p_next_delay_minutes NOT BETWEEN 1 AND 43200 THEN
              RAISE EXCEPTION 'followup_invalid_delay';
            END IF;
            next_delay := p_next_delay_minutes;
          ELSE
            next_name := CASE p_step
              WHEN 1 THEN '4h'
              WHEN 2 THEN '24h'
              WHEN 3 THEN '48h'
              WHEN 4 THEN 'step5'
              WHEN 5 THEN 'step6'
            END;
            IF coalesce(cfg->>('follow_up_' || next_name || '_delay_minutes'), '') !~ '^[0-9]{1,6}$' THEN
              RAISE EXCEPTION 'followup_invalid_delay';
            END IF;
            next_delay := (cfg->>('follow_up_' || next_name || '_delay_minutes'))::integer;
            IF next_delay NOT BETWEEN 1 AND 43200 THEN
              RAISE EXCEPTION 'followup_invalid_delay';
            END IF;
          END IF;
        END IF;

        IF cfg->('follow_up_' || step_name || '_enabled') IS DISTINCT FROM 'true'::jsonb THEN
          UPDATE public.agent_followups
             SET status = CASE WHEN p_step < max_step THEN 'pending' ELSE 'completed' END,
                 current_step = CASE WHEN p_step < max_step THEN p_step + 1 ELSE p_step END,
                 next_send_at = clock_timestamp() + make_interval(mins => next_delay),
                 claim_id = NULL,
                 lease_expires_at = NULL,
                 error_message = NULL,
                 updated_at = clock_timestamp()
           WHERE id = p_id
           RETURNING * INTO f;
          RETURN jsonb_build_object('action', 'skipped', 'followup', to_jsonb(f));
        END IF;

        IF jsonb_typeof(cfg->('follow_up_' || step_name || '_template')) IS DISTINCT FROM 'string'
           OR btrim(coalesce(cfg->>('follow_up_' || step_name || '_template'), '')) = ''
           OR p_content IS NULL OR btrim(p_content) = '' OR length(p_content) > 4000 THEN
          RAISE EXCEPTION 'followup_invalid_content';
        END IF;

        UPDATE public.agent_followups
           SET status = 'sending',
               attempt_id = p_attempt,
               send_started_at = clock_timestamp(),
               send_content = p_content,
               prepared_next_delay_minutes = next_delay,
               error_message = NULL,
               updated_at = clock_timestamp()
         WHERE id = p_id
         RETURNING * INTO f;

        RETURN jsonb_build_object('action', 'send', 'followup', to_jsonb(f));
      END
      $body$;
    $fn$;

    REVOKE ALL ON FUNCTION public.enqueue_agent_followup(uuid, integer, uuid, text, text, timestamptz, uuid, bigint) FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.prepare_agent_followup(bigint, uuid, integer, integer, uuid, uuid, text, integer) FROM PUBLIC;
    IF has_anon THEN
      REVOKE ALL ON FUNCTION public.enqueue_agent_followup(uuid, integer, uuid, text, text, timestamptz, uuid, bigint) FROM anon;
      REVOKE ALL ON FUNCTION public.prepare_agent_followup(bigint, uuid, integer, integer, uuid, uuid, text, integer) FROM anon;
    END IF;
    IF has_auth THEN
      REVOKE ALL ON FUNCTION public.enqueue_agent_followup(uuid, integer, uuid, text, text, timestamptz, uuid, bigint) FROM authenticated;
      REVOKE ALL ON FUNCTION public.prepare_agent_followup(bigint, uuid, integer, integer, uuid, uuid, text, integer) FROM authenticated;
    END IF;
    IF has_srv THEN
      GRANT EXECUTE ON FUNCTION public.enqueue_agent_followup(uuid, integer, uuid, text, text, timestamptz, uuid, bigint) TO service_role;
      GRANT EXECUTE ON FUNCTION public.prepare_agent_followup(bigint, uuid, integer, integer, uuid, uuid, text, integer) TO service_role;
    END IF;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- BLOCO 3: `claim_agent_jobs` (base 038) — exclusividade SQL por (client_id, remote_jid)
--          impedindo > 1 job em `processing` simultâneo para a mesma conversa.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  has_anon boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon');
  has_auth boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
  has_srv  boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role');
BEGIN
  IF to_regclass('public.agent_job_queue') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.claim_agent_jobs(
        p_limit int DEFAULT 5,
        p_worker_id text DEFAULT 'worker',
        p_lease_seconds int DEFAULT 240
      )
      RETURNS SETOF public.agent_job_queue
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = public, extensions, pg_temp
      AS $body$
      DECLARE
        v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 5), 100));
        v_lease integer := GREATEST(10, LEAST(COALESCE(p_lease_seconds, 240), 3600));
        v_worker text := COALESCE(NULLIF(btrim(p_worker_id), ''), 'worker');
      BEGIN
        RETURN QUERY
        WITH per_conversation AS (
          SELECT DISTINCT ON (c.client_id, c.remote_jid) c.id
          FROM public.agent_job_queue c
          WHERE (
            (c.status = 'pending' AND c.scheduled_for <= clock_timestamp())
            OR (c.status = 'processing' AND c.locked_until IS NOT NULL AND c.locked_until <= clock_timestamp())
          )
            AND c.attempts < c.max_attempts
            AND NOT EXISTS (
              SELECT 1
              FROM public.agent_job_queue active
              WHERE active.client_id = c.client_id
                AND active.remote_jid = c.remote_jid
                AND active.status = 'processing'
                AND (active.locked_until IS NULL OR active.locked_until > clock_timestamp())
                AND active.id <> c.id
            )
          ORDER BY c.client_id, c.remote_jid, c.scheduled_for ASC, c.created_at ASC
        ),
        picked AS (
          SELECT q.id
          FROM public.agent_job_queue q
          JOIN per_conversation pc ON pc.id = q.id
          ORDER BY q.scheduled_for ASC, q.created_at ASC
          LIMIT v_limit
          FOR UPDATE OF q SKIP LOCKED
        )
        UPDATE public.agent_job_queue q
           SET status = 'processing',
               attempts = q.attempts + 1,
               locked_until = clock_timestamp() + make_interval(secs => v_lease),
               worker_id = v_worker,
               updated_at = clock_timestamp()
          FROM picked
         WHERE q.id = picked.id
           AND NOT EXISTS (
             SELECT 1
             FROM public.agent_job_queue active
             WHERE active.client_id = q.client_id
               AND active.remote_jid = q.remote_jid
               AND active.status = 'processing'
               AND (active.locked_until IS NULL OR active.locked_until > clock_timestamp())
               AND active.id <> q.id
           )
        RETURNING q.*;
      END;
      $body$;
    $fn$;

    REVOKE ALL ON FUNCTION public.claim_agent_jobs(int, text, int) FROM PUBLIC;
    IF has_anon THEN
      REVOKE ALL ON FUNCTION public.claim_agent_jobs(int, text, int) FROM anon;
    END IF;
    IF has_auth THEN
      REVOKE ALL ON FUNCTION public.claim_agent_jobs(int, text, int) FROM authenticated;
    END IF;
    IF has_srv THEN
      GRANT EXECUTE ON FUNCTION public.claim_agent_jobs(int, text, int) TO service_role;
    END IF;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- BLOCO 4: `tenant_preview_domains` — Domínios customizados por tenant
--          + ENABLE/FORCE RLS + REVOKE ALL + service_role_only
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  p record;
  has_anon boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon');
  has_auth boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
  has_srv  boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role');
  has_auth_role_fn boolean := to_regprocedure('auth.role()') IS NOT NULL;
BEGIN
  IF to_regclass('public.clients') IS NOT NULL THEN
    CREATE TABLE IF NOT EXISTS public.tenant_preview_domains (
      id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      client_id          UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
      hostname           TEXT NOT NULL UNIQUE,
      verification_token TEXT NOT NULL,
      status             TEXT NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending', 'verified', 'failed', 'disabled')),
      verified_at        TIMESTAMPTZ,
      created_at         TIMESTAMPTZ DEFAULT now(),
      updated_at         TIMESTAMPTZ DEFAULT now()
    );

    ALTER TABLE public.tenant_preview_domains ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.tenant_preview_domains FORCE ROW LEVEL SECURITY;

    FOR p IN
      SELECT policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'tenant_preview_domains'
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.tenant_preview_domains', p.policyname);
    END LOOP;

    REVOKE ALL ON TABLE public.tenant_preview_domains FROM PUBLIC;
    IF has_anon THEN
      REVOKE ALL ON TABLE public.tenant_preview_domains FROM anon;
    END IF;
    IF has_auth THEN
      REVOKE ALL ON TABLE public.tenant_preview_domains FROM authenticated;
    END IF;

    IF has_srv THEN
      GRANT ALL ON TABLE public.tenant_preview_domains TO service_role;
      IF has_auth_role_fn THEN
        CREATE POLICY service_role_only
          ON public.tenant_preview_domains
          FOR ALL
          TO service_role
          USING (auth.role() = 'service_role')
          WITH CHECK (auth.role() = 'service_role');
      ELSE
        CREATE POLICY service_role_only
          ON public.tenant_preview_domains
          FOR ALL
          TO service_role
          USING ((SELECT current_setting('role', true)) = 'service_role')
          WITH CHECK ((SELECT current_setting('role', true)) = 'service_role');
      END IF;
    END IF;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- BLOCO 5: Índices parciais sem CONCURRENTLY (compatíveis com transação/PGlite)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.leads_extraidos') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_leads_extraidos_previa_pending_queue
      ON public.leads_extraidos (client_id, previa_status)
      WHERE previa_status IN ('PREVIA_SOLICITADA', 'PREVIA_RETRY_PENDENTE', 'PREVIA_AGUARDANDO_ENTREGA');
  END IF;

  IF to_regclass('public.scheduled_preview_deliveries') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_scheduled_preview_deliveries_active_queue
      ON public.scheduled_preview_deliveries (status, scheduled_for)
      WHERE status IN ('pending', 'processing');
  END IF;

  IF to_regclass('public.tenant_preview_domains') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_tenant_preview_domains_client_status
      ON public.tenant_preview_domains (client_id, status);
  END IF;
END
$$;

COMMIT;
