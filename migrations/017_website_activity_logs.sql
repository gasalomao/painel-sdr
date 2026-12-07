-- Adiciona tabela de activity logs para o Site Studio
-- Tracking em tempo real de tudo que o agent está fazendo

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

-- Índices para performance
CREATE INDEX IF NOT EXISTS idx_website_run_activities_run_id ON public.website_run_activities(run_id);
CREATE INDEX IF NOT EXISTS idx_website_run_activities_created_at ON public.website_run_activities(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_website_run_activities_type ON public.website_run_activities(run_id, type);

-- RLS Policies (service_role only — sem acesso direto via anon/authenticated)
ALTER TABLE public.website_run_activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.website_run_activities FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS website_run_activities_select_policy ON public.website_run_activities;
DROP POLICY IF EXISTS website_run_activities_insert_policy ON public.website_run_activities;
DROP POLICY IF EXISTS website_run_activities_service_role_only ON public.website_run_activities;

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
      AND tablename = 'website_run_activities'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.website_run_activities', p.policyname);
  END LOOP;

  REVOKE ALL ON TABLE public.website_run_activities FROM PUBLIC;
  IF has_anon THEN
    REVOKE ALL ON TABLE public.website_run_activities FROM anon;
  END IF;
  IF has_auth THEN
    REVOKE ALL ON TABLE public.website_run_activities FROM authenticated;
  END IF;
  IF has_srv THEN
    GRANT ALL ON TABLE public.website_run_activities TO service_role;
    CREATE POLICY website_run_activities_service_role_only
      ON public.website_run_activities
      FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;
END
$$;

-- Comentários
COMMENT ON TABLE website_run_activities IS 'Activity logs em tempo real dos runs do Site Studio';
COMMENT ON COLUMN website_run_activities.type IS 'Tipo de atividade (tool, model, validation, build, etc)';
COMMENT ON COLUMN website_run_activities.message IS 'Mensagem legível para exibir ao usuário';
COMMENT ON COLUMN website_run_activities.status IS 'Status da operação (pending, success, error)';
COMMENT ON COLUMN website_run_activities.details IS 'Detalhes adicionais em JSON (params, results, usage, etc)';
COMMENT ON COLUMN website_run_activities.duration_ms IS 'Duração da operação em milissegundos';
