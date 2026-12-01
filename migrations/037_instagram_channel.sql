-- ============================================================================
-- Migration 037: Canal Instagram Omnichannel Gratuito + Fila DM 1-Clique
--                + Follow-up RPCs compatíveis com `ig:<igsid>` & Janela 24h
-- 100% Idempotente (testável 2x em PGlite e segura para bancos em produção).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. COLUNA `channel` ('whatsapp' | 'instagram' | 'cascade') NAS TABELAS CORE
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  core_tables text[] := ARRAY[
    'channel_connections',
    'sessions',
    'chats_dashboard',
    'contacts',
    'campaigns',
    'automations'
  ];
BEGIN
  FOREACH t IN ARRAY core_tables LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format(
        'ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT ''whatsapp''',
        t
      );
    END IF;
  END LOOP;
END
$$;

-- Backfill seguro de registros Instagram já existentes (idempotente)
DO $$
BEGIN
  IF to_regclass('public.channel_connections') IS NOT NULL THEN
    UPDATE public.channel_connections
       SET channel = 'instagram'
     WHERE provider LIKE 'instagram%'
       AND channel IS DISTINCT FROM 'instagram';
  END IF;

  IF to_regclass('public.chats_dashboard') IS NOT NULL THEN
    UPDATE public.chats_dashboard
       SET channel = 'instagram'
     WHERE (remote_jid LIKE 'ig:%' OR remote_jid LIKE 'ig-pending:%')
       AND channel IS DISTINCT FROM 'instagram';
  END IF;

  IF to_regclass('public.contacts') IS NOT NULL THEN
    UPDATE public.contacts
       SET channel = 'instagram'
     WHERE (remote_jid LIKE 'ig:%' OR remote_jid LIKE 'ig-pending:%')
       AND channel IS DISTINCT FROM 'instagram';
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. ÍNDICES DE ROTEAMENTO INSTAGRAM & DEDUPLICAÇÃO DE WEBHOOK META
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.channel_connections') IS NOT NULL THEN
    EXECUTE $sql$
      CREATE INDEX IF NOT EXISTS idx_channel_provider_ig_account_id
        ON public.channel_connections ((provider_config ->> 'ig_account_id'))
        WHERE (provider = 'instagram_official')
    $sql$;
    EXECUTE $sql$
      CREATE INDEX IF NOT EXISTS idx_channel_connections_client_channel
        ON public.channel_connections (client_id, channel)
    $sql$;
  END IF;

  IF to_regclass('public.chats_dashboard') IS NOT NULL THEN
    EXECUTE $sql$
      CREATE INDEX IF NOT EXISTS idx_chats_dashboard_client_channel
        ON public.chats_dashboard (client_id, channel, created_at DESC)
    $sql$;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname = 'idx_chats_dashboard_client_msg_id'
    ) THEN
      IF NOT EXISTS (
        SELECT 1
        FROM public.chats_dashboard
        WHERE message_id IS NOT NULL
        GROUP BY client_id, message_id
        HAVING COUNT(*) > 1
      ) THEN
        EXECUTE $sql$
          CREATE UNIQUE INDEX idx_chats_dashboard_client_msg_id
            ON public.chats_dashboard (client_id, message_id)
            WHERE (message_id IS NOT NULL)
        $sql$;
      ELSE
        RAISE NOTICE 'idx_chats_dashboard_client_msg_id ignorado: existem message_id duplicados legados em chats_dashboard.';
      END IF;
    END IF;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 3. COLUNAS DE JANELA 24H EM `sessions` E DESCOBERTA `@` EM `leads_extraidos`
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.sessions') IS NOT NULL THEN
    ALTER TABLE public.sessions
      ADD COLUMN IF NOT EXISTS last_customer_message_at timestamptz,
      ADD COLUMN IF NOT EXISTS ig_window_expires_at timestamptz,
      ADD COLUMN IF NOT EXISTS instagram_username text;

    CREATE INDEX IF NOT EXISTS idx_sessions_client_channel
      ON public.sessions (client_id, channel);

    CREATE INDEX IF NOT EXISTS idx_sessions_ig_window_expires
      ON public.sessions (client_id, ig_window_expires_at)
      WHERE (ig_window_expires_at IS NOT NULL);
  END IF;

  IF to_regclass('public.leads_extraidos') IS NOT NULL THEN
    ALTER TABLE public.leads_extraidos
      ADD COLUMN IF NOT EXISTS ig_scoped_id text,
      ADD COLUMN IF NOT EXISTS instagram_confidence smallint,
      ADD COLUMN IF NOT EXISTS instagram_source text;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conname = 'chk_leads_instagram_confidence'
    ) THEN
      ALTER TABLE public.leads_extraidos
        ADD CONSTRAINT chk_leads_instagram_confidence
        CHECK (instagram_confidence IS NULL OR (instagram_confidence BETWEEN 0 AND 100));
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conname = 'chk_leads_instagram_source'
    ) THEN
      ALTER TABLE public.leads_extraidos
        ADD CONSTRAINT chk_leads_instagram_source
        CHECK (instagram_source IS NULL OR instagram_source IN ('maps', 'site', 'aggregator', 'web', 'manual'));
    END IF;

    CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_ig_scoped_id
      ON public.leads_extraidos (client_id, ig_scoped_id)
      WHERE (ig_scoped_id IS NOT NULL);

    CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_instagram_lower
      ON public.leads_extraidos (client_id, lower(instagram))
      WHERE (instagram IS NOT NULL);
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 4. TABELA MULTI-TENANT `public.instagram_dm_queue` (FILA DM 1-CLIQUE)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.instagram_dm_queue (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id      uuid NOT NULL,
  lead_id        bigint,
  campaign_id    uuid,
  instance_name  text,
  ig_username    text NOT NULL,
  company_name   text,
  city           text,
  category       text,
  rating         numeric,
  reviews_count  integer,
  confidence     smallint CHECK (confidence IS NULL OR (confidence BETWEEN 0 AND 100)),
  copy_text      text NOT NULL,
  archetype      text NOT NULL DEFAULT 'google_praise',
  status         text NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'sent', 'skipped', 'replied')),
  skip_reason    text,
  sent_at        timestamptz,
  replied_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_instagram_dm_queue_client_status_created
  ON public.instagram_dm_queue (client_id, status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_instagram_dm_queue_client_username
  ON public.instagram_dm_queue (client_id, lower(ig_username));

CREATE INDEX IF NOT EXISTS idx_instagram_dm_queue_client_campaign
  ON public.instagram_dm_queue (client_id, campaign_id)
  WHERE (campaign_id IS NOT NULL);

-- RLS + Hardening padrão Migration 024 + Trigger de imutabilidade de client_id
ALTER TABLE public.instagram_dm_queue ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.enforce_tenant_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF OLD.client_id IS NOT NULL
     AND NEW.client_id IS DISTINCT FROM OLD.client_id
     AND (
       current_user IN ('anon', 'authenticated')
       OR coalesce(current_setting('request.jwt.claim.role', true), '') IN ('anon', 'authenticated')
     )
  THEN
    RAISE EXCEPTION 'Operação bloqueada: transferência de client_id entre tenants não é permitida.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_instagram_dm_queue_tenant_immutable ON public.instagram_dm_queue;
CREATE TRIGGER trg_instagram_dm_queue_tenant_immutable
  BEFORE UPDATE ON public.instagram_dm_queue
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_tenant_immutability();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.instagram_dm_queue FROM PUBLIC, anon, authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.instagram_dm_queue TO anon, authenticated;

    DROP POLICY IF EXISTS instagram_dm_queue_tenant_scoped ON public.instagram_dm_queue;
    CREATE POLICY instagram_dm_queue_tenant_scoped
      ON public.instagram_dm_queue
      FOR ALL
      TO anon, authenticated
      USING (client_id IS NOT NULL)
      WITH CHECK (client_id IS NOT NULL);
  ELSE
    REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.instagram_dm_queue FROM PUBLIC;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON TABLE public.instagram_dm_queue TO service_role;

    DROP POLICY IF EXISTS instagram_dm_queue_service_role_all ON public.instagram_dm_queue;
    CREATE POLICY instagram_dm_queue_service_role_all
      ON public.instagram_dm_queue
      FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 5. ATUALIZAR RPCs DE FOLLOW-UP PARA ACEITAR `ig:<digits>` + JANELA 24H META
--    (Preserva 100% assinatura e comportamento WhatsApp de 021_agent_followup_claims.sql)
-- ----------------------------------------------------------------------------
DO $$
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
        IF delay_minutes NOT BETWEEN 1 AND 10080 THEN
          RAISE EXCEPTION 'followup_invalid_delay';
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
          initial_sent_at, contact_uuid, lead_id, next_send_at
        )
        VALUES (
          p_client::text, p_agent, p_session, p_jid, p_instance,
          p_initial_sent_at, p_contact, p_lead,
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

    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.prepare_agent_followup(
        p_id bigint,
        p_client uuid,
        p_agent integer,
        p_step integer,
        p_claim uuid,
        p_attempt uuid,
        p_content text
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
           OR p_step NOT BETWEEN 1 AND 4
           OR f.max_step NOT BETWEEN p_step AND 4
           OR f.initial_sent_at IS NULL
           OR f.instance_name IS NULL
           OR f.remote_jid !~ '^(?:[1-9][0-9]{7,19}@s[.]whatsapp[.]net|ig:[0-9]{5,30})$' THEN
          RAISE EXCEPTION 'followup_invalid_input';
        END IF;

        v_is_ig := f.remote_jid ~ '^ig:[0-9]{5,30}$';

        SELECT * INTO a FROM public.agent_settings WHERE id = p_agent AND client_id = p_client FOR SHARE;
        IF NOT FOUND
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
        step_name := CASE p_step WHEN 1 THEN '1h' WHEN 2 THEN '4h' WHEN 3 THEN '24h' WHEN 4 THEN '48h' END;
        IF p_step < f.max_step THEN
          next_name := CASE p_step WHEN 1 THEN '4h' WHEN 2 THEN '24h' WHEN 3 THEN '48h' END;
          IF coalesce(cfg->>('follow_up_' || next_name || '_delay_minutes'), '') !~ '^[0-9]{1,6}$' THEN
            RAISE EXCEPTION 'followup_invalid_delay';
          END IF;
          next_delay := (cfg->>('follow_up_' || next_name || '_delay_minutes'))::integer;
          IF next_delay NOT BETWEEN 1 AND 10080 THEN
            RAISE EXCEPTION 'followup_invalid_delay';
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

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
       AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      REVOKE ALL ON FUNCTION public.enqueue_agent_followup(uuid, integer, uuid, text, text, timestamptz, uuid, bigint) FROM PUBLIC, anon, authenticated;
      REVOKE ALL ON FUNCTION public.prepare_agent_followup(bigint, uuid, integer, integer, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
    ELSE
      REVOKE ALL ON FUNCTION public.enqueue_agent_followup(uuid, integer, uuid, text, text, timestamptz, uuid, bigint) FROM PUBLIC;
      REVOKE ALL ON FUNCTION public.prepare_agent_followup(bigint, uuid, integer, integer, uuid, uuid, text) FROM PUBLIC;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      GRANT EXECUTE ON FUNCTION public.enqueue_agent_followup(uuid, integer, uuid, text, text, timestamptz, uuid, bigint) TO service_role;
      GRANT EXECUTE ON FUNCTION public.prepare_agent_followup(bigint, uuid, integer, integer, uuid, uuid, text) TO service_role;
    END IF;
  END IF;
END
$$;

COMMIT;
