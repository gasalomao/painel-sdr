-- ============================================================================
-- Migration 038: Hardening Total RLS (Service-Role Only), RPCs Seguras,
--                chat_buffers Multi-Tenant, Índices Compostos de Escala,
--                Agregação SQL de Tokens, TTL de Logs e Fila Persistente
-- 100% Idempotente — compatível com Postgres 15+ (Supabase) e PGlite (PG 17).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. BLINDAGEM RLS (SERVICE-ROLE ONLY) EM TABELAS OPERACIONAIS E TELEMETRIA
--    Remove exposição direta via anon/authenticated no PostgREST agora que o
--    frontend trafega Realtime via SSE autenticado (/api/realtime/stream) e
--    operações passam pelos BFFs server-side (service_role).
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  hardened_tables text[] := ARRAY[
    'agent_settings',
    'agent_stages',
    'agent_knowledge',
    'agent_knowledge_chunks',
    'channel_connections',
    'sessions',
    'contacts',
    'chats_dashboard',
    'leads_extraidos',
    'appointments',
    'automations',
    'automation_logs',
    'campaigns',
    'campaign_targets',
    'campaign_logs',
    'followup_campaigns',
    'followup_targets',
    'followup_logs',
    'webhook_logs',
    'ai_token_usage',
    'instagram_dm_queue',
    'instagram_webhook_events',
    'chat_buffers'
  ];
  t text;
  p record;
  seq_rec record;
  has_anon boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon');
  has_auth boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
  has_srv  boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role');
BEGIN
  FOREACH t IN ARRAY hardened_tables LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = t
        AND c.relkind IN ('r', 'p')
    ) THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);

      FOR p IN
        SELECT policyname
        FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = t
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', p.policyname, t);
      END LOOP;

      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
      IF has_anon THEN
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', t);
      END IF;
      IF has_auth THEN
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', t);
      END IF;

      -- Revoga também sequences seriais ligadas a essas tabelas
      FOR seq_rec IN
        SELECT s.relname AS seq_name
        FROM pg_class s
        JOIN pg_namespace sn ON sn.oid = s.relnamespace
        JOIN pg_depend d ON d.objid = s.oid
        JOIN pg_class tbl ON tbl.oid = d.refobjid
        JOIN pg_namespace tn ON tn.oid = tbl.relnamespace
        WHERE sn.nspname = 'public'
          AND tn.nspname = 'public'
          AND tbl.relname = t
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
        EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
        EXECUTE format(
          'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
          t || '_service_role_only',
          t
        );
      END IF;
    END IF;
  END LOOP;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. RPC SEGURA DE BUSCA VETORIAL (EXIGE p_client_id OBRIGATÓRIO)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'vector' AND typmodin <> 0)
     AND to_regclass('public.agent_knowledge_chunks') IS NOT NULL
     AND to_regclass('public.agent_knowledge') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.match_knowledge_chunks(
        query_embedding vector(768),
        p_agent_id      INT,
        p_client_id     UUID DEFAULT NULL,
        match_count     INT  DEFAULT 5,
        min_similarity  FLOAT DEFAULT 0.35
      )
      RETURNS TABLE (
        id           UUID,
        knowledge_id UUID,
        title        TEXT,
        content      TEXT,
        chunk_index  INT,
        similarity   FLOAT
      )
      LANGUAGE plpgsql
      STABLE
      SECURITY INVOKER
      SET search_path = public, extensions, pg_temp
      AS $body$
      BEGIN
        IF p_client_id IS NULL THEN
          RAISE EXCEPTION 'p_client_id is required';
        END IF;

        RETURN QUERY
        SELECT
          c.id,
          c.knowledge_id,
          k.title,
          c.content,
          c.chunk_index,
          1 - (c.embedding <=> query_embedding) AS similarity
        FROM public.agent_knowledge_chunks c
        JOIN public.agent_knowledge k ON k.id = c.knowledge_id
        WHERE c.agent_id = p_agent_id
          AND c.client_id = p_client_id
          AND k.client_id = p_client_id
          AND c.embedding IS NOT NULL
          AND (1 - (c.embedding <=> query_embedding)) >= min_similarity
        ORDER BY c.embedding <=> query_embedding ASC
        LIMIT GREATEST(1, LEAST(COALESCE(match_count, 5), 50));
      END;
      $body$;
    $fn$;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 3. `chat_buffers` MULTI-TENANT: COLUNA client_id + PK/ÍNDICE COMPOSTO
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  old_pk_name text;
  pk_has_client boolean := false;
BEGIN
  IF to_regclass('public.chat_buffers') IS NOT NULL THEN
    ALTER TABLE public.chat_buffers
      ADD COLUMN IF NOT EXISTS client_id uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid;

    IF to_regclass('public.channel_connections') IS NOT NULL THEN
      UPDATE public.chat_buffers AS cb
         SET client_id = cc.client_id
        FROM public.channel_connections AS cc
       WHERE (cb.client_id IS NULL OR cb.client_id = '00000000-0000-0000-0000-000000000001'::uuid)
         AND cb.instance_name = cc.instance_name
         AND cc.client_id IS NOT NULL
         AND cc.client_id IS DISTINCT FROM cb.client_id
         AND NOT EXISTS (
           SELECT 1 FROM public.chat_buffers AS dup
            WHERE dup.client_id = cc.client_id
              AND dup.instance_name = cb.instance_name
              AND dup.remote_jid = cb.remote_jid
         );
    END IF;

    UPDATE public.chat_buffers
       SET client_id = '00000000-0000-0000-0000-000000000001'::uuid
     WHERE client_id IS NULL;

    -- Deduplica eventual linha repetida antes da constraint/índice único composto
    DELETE FROM public.chat_buffers a
    USING public.chat_buffers b
    WHERE a.ctid < b.ctid
      AND a.client_id = b.client_id
      AND a.instance_name = b.instance_name
      AND a.remote_jid = b.remote_jid;

    ALTER TABLE public.chat_buffers
      ALTER COLUMN client_id SET DEFAULT '00000000-0000-0000-0000-000000000001'::uuid,
      ALTER COLUMN client_id SET NOT NULL;

    SELECT con.conname,
           (
             SELECT array_agg(att.attname::text ORDER BY k.ord)
             FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
           ) = ARRAY['client_id', 'instance_name', 'remote_jid']
      INTO old_pk_name, pk_has_client
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'chat_buffers'
      AND con.contype = 'p'
    LIMIT 1;

    IF old_pk_name IS NOT NULL AND NOT COALESCE(pk_has_client, false) THEN
      EXECUTE format('ALTER TABLE public.chat_buffers DROP CONSTRAINT %I', old_pk_name);
      ALTER TABLE public.chat_buffers
        ADD CONSTRAINT chat_buffers_pkey PRIMARY KEY (client_id, instance_name, remote_jid);
    ELSIF old_pk_name IS NULL THEN
      ALTER TABLE public.chat_buffers
        ADD CONSTRAINT chat_buffers_pkey PRIMARY KEY (client_id, instance_name, remote_jid);
    END IF;

    DROP INDEX IF EXISTS public.idx_chat_buffers_client_instance_jid;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 4. ÍNDICES COMPOSTOS DE ESCALA (50+ TENANTS / 200 REQS/S)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.chats_dashboard') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'chats_dashboard' AND column_name = 'client_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'chats_dashboard' AND column_name = 'remote_jid')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'chats_dashboard' AND column_name = 'created_at') THEN
    CREATE INDEX IF NOT EXISTS idx_chats_dashboard_client_remote_created
      ON public.chats_dashboard (client_id, remote_jid, created_at DESC);
  END IF;

  IF to_regclass('public.ai_token_usage') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ai_token_usage' AND column_name = 'client_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ai_token_usage' AND column_name = 'created_at') THEN
    CREATE INDEX IF NOT EXISTS idx_ai_token_usage_client_created_desc
      ON public.ai_token_usage (client_id, created_at DESC);
  END IF;

  IF to_regclass('public.webhook_logs') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'webhook_logs' AND column_name = 'created_at') THEN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'webhook_logs' AND column_name = 'instance_name') THEN
      CREATE INDEX IF NOT EXISTS idx_webhook_logs_instance_created_desc
        ON public.webhook_logs (instance_name, created_at DESC);
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'webhook_logs' AND column_name = 'client_id') THEN
      CREATE INDEX IF NOT EXISTS idx_webhook_logs_client_created_desc
        ON public.webhook_logs (client_id, created_at DESC);
    END IF;
  END IF;

  IF to_regclass('public.agent_stages') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_stages' AND column_name = 'agent_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_stages' AND column_name = 'order_index') THEN
    CREATE INDEX IF NOT EXISTS idx_agent_stages_agent_order
      ON public.agent_stages (agent_id, order_index);
  END IF;

  IF to_regclass('public.agent_knowledge') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_knowledge' AND column_name = 'agent_id') THEN
    CREATE INDEX IF NOT EXISTS idx_agent_knowledge_agent_id
      ON public.agent_knowledge (agent_id);
  END IF;

  IF to_regclass('public.channel_connections') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'channel_connections' AND column_name = 'client_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'channel_connections' AND column_name = 'agent_id') THEN
    CREATE INDEX IF NOT EXISTS idx_channel_connections_client_agent
      ON public.channel_connections (client_id, agent_id);
  END IF;

  IF to_regclass('public.sessions') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sessions' AND column_name = 'client_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sessions' AND column_name = 'instance_name') THEN
    CREATE INDEX IF NOT EXISTS idx_sessions_client_instance
      ON public.sessions (client_id, instance_name);
  END IF;

  IF to_regclass('public.idx_campaign_targets_claim') IS NOT NULL THEN
    DROP INDEX IF EXISTS public.idx_ct_priority;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 5. RPC AGREGADORA DE TOKENS MENSAIS + TTL DE LOGS EM BATCH
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_tenant_monthly_ai_usage_summary(
  p_client_id uuid,
  p_since timestamptz
)
RETURNS TABLE (
  total_tokens bigint,
  total_cost_usd numeric,
  request_count bigint
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;

  RETURN QUERY
  SELECT
    COALESCE(SUM(GREATEST(COALESCE(u.total_tokens, 0), 0)), 0)::bigint AS total_tokens,
    COALESCE(SUM(GREATEST(COALESCE(u.cost_usd, 0), 0)), 0)::numeric AS total_cost_usd,
    COUNT(*)::bigint AS request_count
  FROM public.ai_token_usage u
  WHERE u.client_id = p_client_id
    AND u.created_at >= p_since;
END;
$$;

CREATE OR REPLACE FUNCTION public.prune_old_webhook_logs(
  p_retention_days integer DEFAULT 30
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_days integer := GREATEST(1, COALESCE(p_retention_days, 30));
  v_cutoff timestamptz := clock_timestamp() - make_interval(days => v_days);
  v_batch_size constant integer := 10000;
  v_deleted integer := 0;
BEGIN
  IF to_regclass('public.webhook_logs') IS NULL THEN
    RETURN 0;
  END IF;

  WITH doomed AS (
    SELECT ctid
    FROM public.webhook_logs
    WHERE created_at < v_cutoff
    LIMIT v_batch_size
  )
  DELETE FROM public.webhook_logs w
  USING doomed d
  WHERE w.ctid = d.ctid;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. FILA PERSISTENTE `public.agent_job_queue` + `claim_agent_jobs`
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.agent_job_queue (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid NOT NULL,
  instance_name text NOT NULL,
  remote_jid    text NOT NULL,
  message_id    text,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'dead_letter')),
  attempts      integer NOT NULL DEFAULT 0,
  max_attempts  integer NOT NULL DEFAULT 5,
  locked_until  timestamptz,
  worker_id     text,
  last_error    text,
  scheduled_for timestamptz NOT NULL DEFAULT now(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_job_queue_dedup
  ON public.agent_job_queue (client_id, instance_name, message_id)
  WHERE (message_id IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_agent_job_queue_poll
  ON public.agent_job_queue (status, scheduled_for, created_at);

CREATE INDEX IF NOT EXISTS idx_agent_job_queue_client_status
  ON public.agent_job_queue (client_id, status);

ALTER TABLE public.agent_job_queue ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  p record;
  has_anon boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon');
  has_auth boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
  has_srv  boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role');
BEGIN
  FOR p IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'agent_job_queue'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.agent_job_queue', p.policyname);
  END LOOP;

  REVOKE ALL ON TABLE public.agent_job_queue FROM PUBLIC;
  IF has_anon THEN
    REVOKE ALL ON TABLE public.agent_job_queue FROM anon;
  END IF;
  IF has_auth THEN
    REVOKE ALL ON TABLE public.agent_job_queue FROM authenticated;
  END IF;
  IF has_srv THEN
    GRANT ALL ON TABLE public.agent_job_queue TO service_role;
    CREATE POLICY agent_job_queue_service_role_only
      ON public.agent_job_queue
      FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.claim_agent_jobs(
  p_limit int DEFAULT 5,
  p_worker_id text DEFAULT 'worker',
  p_lease_seconds int DEFAULT 240
)
RETURNS SETOF public.agent_job_queue
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 5), 100));
  v_lease integer := GREATEST(10, LEAST(COALESCE(p_lease_seconds, 240), 3600));
  v_worker text := COALESCE(NULLIF(btrim(p_worker_id), ''), 'worker');
BEGIN
  RETURN QUERY
  WITH picked AS (
    SELECT q.id
    FROM public.agent_job_queue q
    WHERE (
      (q.status = 'pending' AND q.scheduled_for <= clock_timestamp())
      OR (q.status = 'processing' AND q.locked_until IS NOT NULL AND q.locked_until <= clock_timestamp())
    )
      AND q.attempts < q.max_attempts
    ORDER BY q.scheduled_for ASC, q.created_at ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.agent_job_queue q
     SET status = 'processing',
         attempts = q.attempts + 1,
         locked_until = clock_timestamp() + make_interval(secs => v_lease),
         worker_id = v_worker,
         updated_at = clock_timestamp()
    FROM picked
   WHERE q.id = picked.id
  RETURNING q.*;
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. RESTRIÇÃO DE EXECUÇÃO DE TODAS AS RPCs SENSÍVEIS PARA `service_role` ONLY
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  fn record;
  has_anon boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon');
  has_auth boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
  has_srv  boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role');
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS proc_sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = ANY (ARRAY[
        'match_knowledge_chunks',
        'enqueue_agent_followup',
        'prepare_agent_followup',
        'claim_agent_followup',
        'claim_agent_followups',
        'finish_agent_followup',
        'release_agent_followup',
        'reschedule_agent_followup',
        'get_tenant_monthly_ai_usage_summary',
        'prune_old_webhook_logs',
        'claim_agent_jobs'
      ])
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', fn.proc_sig);
    IF has_anon THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', fn.proc_sig);
    END IF;
    IF has_auth THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', fn.proc_sig);
    END IF;
    IF has_srv THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn.proc_sig);
    END IF;
  END LOOP;
END
$$;

COMMIT;
