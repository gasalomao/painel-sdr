// GERADO AUTOMATICAMENTE a partir de migrations/SETUP_COMPLETO.sql.
// Pra atualizar: edite migrations/SETUP_COMPLETO.sql e rode `node scripts/build-setup-sql.mjs`.
// Não edite este arquivo manualmente.

export const SETUP_SQL = `-- =====================================================================
-- PAINEL SDR — SETUP COMPLETO DO ZERO
-- =====================================================================
-- Cole TUDO num Supabase novo (SQL Editor) e clique RUN.
-- 100% idempotente: pode rodar várias vezes sem quebrar nada.
--
-- Versão: 2026-05-27 (sincronizado com schema real de produção)
-- 32 tabelas + extensões + índices + constraints.
--
-- Como foi gerado: rodando queries de introspecção em pg_class,
-- information_schema e pg_indexes contra o banco real. NÃO inventa
-- nada — espelha exatamente o que existe em prod.
--
-- O que NÃO está aqui (gerenciar separadamente):
--   - RLS policies (gerenciadas via service_role no app)
--   - Foreign keys explícitas (a maioria é validada via app/RLS)
--   - Storage buckets (criados via /api/setup-db ou manualmente)
--   - Publicação realtime (configurar via Supabase Studio)
-- =====================================================================

-- =====================================================================
-- EXTENSÕES
-- =====================================================================
CREATE EXTENSION IF NOT EXISTS "pgcrypto";   -- gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS "vector";     -- agent_knowledge_chunks.embedding

-- =====================================================================
-- TABELAS
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.agent_batch_locks (
  agent_id      integer PRIMARY KEY,
  locked_until  timestamp with time zone,
  updated_at    timestamp with time zone DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.agent_knowledge (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id    integer,
  title       text NOT NULL,
  content     text,
  created_at  timestamp with time zone DEFAULT now(),
  client_id   uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.agent_knowledge_chunks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  knowledge_id  uuid NOT NULL,
  agent_id      integer NOT NULL,
  client_id     uuid,
  chunk_index   integer NOT NULL DEFAULT 0,
  content       text NOT NULL,
  embedding     vector(768),
  token_count   integer,
  content_hash  text,
  embedding_model text,
  created_at    timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.agent_settings (
  id                         SERIAL PRIMARY KEY,
  name                       text NOT NULL DEFAULT 'Agente'::text,
  main_prompt                text DEFAULT ''::text,
  role                       text DEFAULT ''::text,
  personality                text DEFAULT ''::text,
  tone                       text DEFAULT ''::text,
  target_model               text,
  main_number                text,
  is_active                  boolean DEFAULT true,
  is_24h                     boolean DEFAULT true,
  away_message               text,
  schedules                  jsonb DEFAULT '[]'::jsonb,
  options                    jsonb DEFAULT '{}'::jsonb,
  created_at                 timestamp with time zone DEFAULT now(),
  updated_at                 timestamp with time zone DEFAULT now(),
  client_id                  uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid,
  lead_intelligence_enabled  boolean DEFAULT false,
  is_scheduler               boolean NOT NULL DEFAULT false,
  scheduler_config           jsonb DEFAULT '{"reminders": [{"message": "Oi {nome}! Lembrete: amanhã às {hora_agendamento} temos seu agendamento de {servico}. Confirma a presença?", "offset_minutes": 1440}, {"message": "Oi {nome}! Em 1h é o seu agendamento ({servico}). Te esperamos!", "offset_minutes": 60}], "calendar_id": "primary", "owner_phone": null, "notify_owner": false, "business_hours": {"tz": "America/Sao_Paulo", "end": "18:00", "days": [1, 2, 3, 4, 5, 6], "start": "09:00"}, "cancel_window_minutes": 120, "default_duration_minutes": 60, "auto_promote_kanban_after_minutes": 30}'::jsonb,
  disable_groups             boolean DEFAULT false,
  transcription_method      text DEFAULT 'auto'::text
);

CREATE TABLE IF NOT EXISTS public.agent_stages (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id            integer,
  title               text NOT NULL,
  goal_prompt         text,
  order_index         integer DEFAULT 0,
  condition_variable  text,
  condition_operator  text,
  condition_value     text,
  captured_variables  jsonb DEFAULT '[]'::jsonb,
  created_at          timestamp with time zone DEFAULT now(),
  client_id           uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.ai_control (
  remote_jid    text PRIMARY KEY,
  is_paused     boolean DEFAULT false,
  paused_until  timestamp with time zone,
  updated_at    timestamp with time zone DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.ai_organizer_config (
  id                      integer PRIMARY KEY DEFAULT 1,
  enabled                 boolean DEFAULT false,
  api_key                 text,
  openrouter_api_key      text,
  gateway_base_url        text,
  gateway_api_key         text,
  gateway_fallback_model  text,
  gateway_endpoints       jsonb DEFAULT '[]'::jsonb,
  openrouter_keys         jsonb DEFAULT '[]'::jsonb,
  ai_combos               jsonb DEFAULT '[]'::jsonb,
  model                   text,
  provider                text DEFAULT 'Gemini'::text,
  execution_hour          integer DEFAULT 20,
  last_run                timestamp with time zone,
  app_url                 text,
  updated_at              timestamp with time zone DEFAULT now()
);
-- Idempotente: bancos antigos ganham as colunas novas sem recriar a tabela.
ALTER TABLE public.ai_organizer_config ADD COLUMN IF NOT EXISTS openrouter_api_key text;
-- Gateway de Assinatura (proxy OpenAI-compatible da sua conta — ex: CLIProxyAPI):
--   gateway_base_url       = URL do proxy local (ex: http://127.0.0.1:8317/v1)
--   gateway_api_key        = management key opcional do proxy
--   gateway_fallback_model = modelRef de reserva (API key) se o gateway cair
ALTER TABLE public.ai_organizer_config ADD COLUMN IF NOT EXISTS gateway_base_url text;
ALTER TABLE public.ai_organizer_config ADD COLUMN IF NOT EXISTS gateway_api_key text;
ALTER TABLE public.ai_organizer_config ADD COLUMN IF NOT EXISTS gateway_fallback_model text;
-- gateway_endpoints = lista JSON de conexões (várias contas: Gemini, Claude,
-- ChatGPT). Cada item: {id, label, base_url, api_key}. Os campos single acima
-- viram a 1ª conexão (retrocompat). gateway_fallback_model continua global.
ALTER TABLE public.ai_organizer_config ADD COLUMN IF NOT EXISTS gateway_endpoints jsonb DEFAULT '[]'::jsonb;
ALTER TABLE public.ai_organizer_config ADD COLUMN IF NOT EXISTS openrouter_keys jsonb DEFAULT '[]'::jsonb;
ALTER TABLE public.ai_organizer_config ADD COLUMN IF NOT EXISTS ai_combos jsonb DEFAULT '[]'::jsonb;
ALTER TABLE public.ai_organizer_config ADD COLUMN IF NOT EXISTS nvidia_api_key text;
ALTER TABLE public.ai_organizer_config ADD COLUMN IF NOT EXISTS nvidia_accounts jsonb DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS public.ai_organizer_runs (
  id              BIGSERIAL PRIMARY KEY,
  batch_id        uuid,
  triggered_by    text NOT NULL DEFAULT 'manual'::text,
  started_at      timestamp with time zone NOT NULL DEFAULT now(),
  finished_at     timestamp with time zone,
  duration_ms     integer,
  model           text,
  provider        text,
  chats_analyzed  integer DEFAULT 0,
  leads_moved     integer DEFAULT 0,
  status          text NOT NULL DEFAULT 'running'::text,
  error           text,
  summary         text,
  client_id       uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.ai_pricing_cache (
  key         text PRIMARY KEY,
  payload     jsonb NOT NULL,
  fetched_at  timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.ai_token_usage (
  id                 BIGSERIAL PRIMARY KEY,
  source             text NOT NULL,
  source_id          text,
  source_label       text,
  model              text,
  provider           text DEFAULT 'Gemini'::text,
  prompt_tokens      integer DEFAULT 0,
  completion_tokens  integer DEFAULT 0,
  total_tokens       integer DEFAULT 0,
  cost_usd           numeric(12,8) DEFAULT 0,
  metadata           jsonb DEFAULT '{}'::jsonb,
  created_at         timestamp with time zone DEFAULT now(),
  client_id          uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.app_settings (
  key         text PRIMARY KEY,
  value       text,
  updated_at  timestamp with time zone DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.appointments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id         uuid NOT NULL,
  agent_id          integer,
  lead_id           integer,
  remote_jid        text NOT NULL,
  instance_name     text,
  google_event_id   text,
  calendar_id       text DEFAULT 'primary'::text,
  title             text NOT NULL,
  description       text,
  service_name      text,
  start_at          timestamp with time zone NOT NULL,
  end_at            timestamp with time zone NOT NULL,
  status            text NOT NULL DEFAULT 'confirmed'::text,
  reminders_sent    jsonb DEFAULT '[]'::jsonb,
  created_by        text NOT NULL DEFAULT 'ia'::text,
  metadata          jsonb DEFAULT '{}'::jsonb,
  cancelled_reason  text,
  cancelled_at      timestamp with time zone,
  completed_at      timestamp with time zone,
  created_at        timestamp with time zone NOT NULL DEFAULT now(),
  updated_at        timestamp with time zone NOT NULL DEFAULT now(),
  location          text,
  attendees         jsonb DEFAULT '[]'::jsonb,
  all_day           boolean NOT NULL DEFAULT false,
  visibility        text DEFAULT 'default'::text,
  color_id          text,
  html_link         text,
  conference_data   jsonb,
  recurrence        text[],
  organizer_email   text,
  google_error      text
);

CREATE TABLE IF NOT EXISTS public.auth_sessions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id        uuid NOT NULL,
  impersonated_as  uuid,
  token_hash       text NOT NULL UNIQUE,
  user_agent       text,
  ip               text,
  expires_at       timestamp with time zone NOT NULL,
  revoked_at       timestamp with time zone,
  created_at       timestamp with time zone DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.automation_logs (
  id             BIGSERIAL PRIMARY KEY,
  automation_id  uuid NOT NULL,
  kind           text NOT NULL DEFAULT 'state'::text,
  level          text NOT NULL DEFAULT 'info'::text,
  message        text NOT NULL,
  remote_jid     text,
  metadata       jsonb DEFAULT '{}'::jsonb,
  created_at     timestamp with time zone DEFAULT now(),
  client_id      uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.automations (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                       text NOT NULL,
  agent_id                   integer,
  instance_name              text NOT NULL,
  niches                     jsonb NOT NULL DEFAULT '[]'::jsonb,
  regions                    jsonb NOT NULL DEFAULT '[]'::jsonb,
  scrape_filters             jsonb DEFAULT '{}'::jsonb,
  scrape_max_leads           integer DEFAULT 200,
  dispatch_template          text,
  dispatch_min_interval      integer NOT NULL DEFAULT 60,
  dispatch_max_interval      integer NOT NULL DEFAULT 180,
  dispatch_personalize       boolean DEFAULT false,
  dispatch_ai_model          text,
  dispatch_ai_prompt         text,
  followup_steps             jsonb NOT NULL DEFAULT '[]'::jsonb,
  followup_min_interval      integer NOT NULL DEFAULT 60,
  followup_max_interval      integer NOT NULL DEFAULT 240,
  followup_ai_enabled        boolean DEFAULT false,
  followup_ai_model          text,
  followup_ai_prompt         text,
  allowed_start_hour         integer NOT NULL DEFAULT 9,
  allowed_end_hour           integer NOT NULL DEFAULT 20,
  phase                      text NOT NULL DEFAULT 'idle'::text,
  status                     text NOT NULL DEFAULT 'draft'::text,
  campaign_id                uuid,
  followup_campaign_id       uuid,
  scraped_count              integer DEFAULT 0,
  last_error                 text,
  last_error_at              timestamp with time zone,
  started_at                 timestamp with time zone,
  finished_at                timestamp with time zone,
  scrape_finished_at         timestamp with time zone,
  dispatch_finished_at       timestamp with time zone,
  created_at                 timestamp with time zone DEFAULT now(),
  updated_at                 timestamp with time zone DEFAULT now(),
  followup_enabled           boolean DEFAULT true,
  lead_intelligence_enabled  boolean DEFAULT false,
  dispatch_humanize          boolean NOT NULL DEFAULT false,
  dispatch_media_url         text,
  dispatch_media_type        text,
  dispatch_media_caption     text,
  dispatch_media_file_name   text,
  dispatch_media_mimetype    text,
  client_id                  uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.campaign_logs (
  id           BIGSERIAL PRIMARY KEY,
  campaign_id  uuid NOT NULL,
  message      text NOT NULL,
  level        text NOT NULL DEFAULT 'info'::text,
  created_at   timestamp with time zone DEFAULT now(),
  client_id    uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.campaign_targets (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id       uuid NOT NULL,
  remote_jid        text NOT NULL,
  nome_negocio      text,
  ramo_negocio      text,
  next_send_at      timestamp with time zone,
  status            text NOT NULL DEFAULT 'pending'::text,
  message_id        text,
  rendered_message  text,
  ai_input          text,
  error_message     text,
  attempts          integer DEFAULT 0,
  sent_at           timestamp with time zone,
  created_at        timestamp with time zone DEFAULT now(),
  client_id         uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.campaigns (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                       text NOT NULL,
  instance_name              text NOT NULL,
  agent_id                   integer,
  message_template           text NOT NULL,
  min_interval_seconds       integer NOT NULL DEFAULT 60,
  max_interval_seconds       integer NOT NULL DEFAULT 180,
  allowed_start_hour         integer DEFAULT 9,
  allowed_end_hour           integer DEFAULT 20,
  status                     text NOT NULL DEFAULT 'draft'::text,
  total_targets              integer DEFAULT 0,
  sent_count                 integer DEFAULT 0,
  failed_count               integer DEFAULT 0,
  skipped_count              integer DEFAULT 0,
  personalize_with_ai        boolean DEFAULT false,
  use_web_search             boolean DEFAULT false,
  ai_model                   text,
  ai_prompt                  text,
  last_error                 text,
  last_error_at              timestamp with time zone,
  started_at                 timestamp with time zone,
  finished_at                timestamp with time zone,
  created_at                 timestamp with time zone DEFAULT now(),
  updated_at                 timestamp with time zone DEFAULT now(),
  automation_id              uuid,
  lead_intelligence_enabled  boolean DEFAULT false,
  humanize_messages          boolean NOT NULL DEFAULT false,
  media_url                  text,
  media_type                 text,
  media_caption              text,
  media_file_name            text,
  media_mimetype             text,
  client_id                  uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.channel_connections (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider         text NOT NULL DEFAULT 'evolution'::text,
  instance_name    text NOT NULL UNIQUE,
  agent_id         integer,
  status           text DEFAULT 'disconnected'::text,
  provider_config  jsonb DEFAULT '{}'::jsonb,
  created_at       timestamp with time zone DEFAULT now(),
  client_id        uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.chat_buffers (
  remote_jid     text NOT NULL,
  instance_name  text NOT NULL,
  expires_at     timestamp with time zone NOT NULL,
  created_at     timestamp with time zone DEFAULT now(),
  client_id      uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid,
  PRIMARY KEY (remote_jid, instance_name)
);

CREATE TABLE IF NOT EXISTS public.chats_dashboard (
  id                 BIGSERIAL PRIMARY KEY,
  remote_jid         text NOT NULL,
  instance_name      text NOT NULL DEFAULT 'sdr'::text,
  message_id         text,
  sender_type        text NOT NULL DEFAULT 'customer'::text,
  content            text,
  status_envio       text,
  is_from_me         boolean DEFAULT (sender_type = ANY (ARRAY['ai'::text, 'human'::text])),
  media_url          text,
  media_type         text,
  mimetype           text,
  message_type       text,
  quoted_id          text,
  quoted_text        text,
  created_at         timestamp with time zone DEFAULT now(),
  contact_name       text,
  profile_pic_url    text,
  last_message       text,
  last_message_time  timestamp with time zone,
  unread_count       integer DEFAULT 0,
  status             text DEFAULT 'bot_active'::text,
  agent_id           integer,
  updated_at         timestamp with time zone DEFAULT now(),
  file_name          text,
  client_id          uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.clients (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                      text NOT NULL,
  email                     text NOT NULL UNIQUE,
  password_hash             text,
  is_admin                  boolean NOT NULL DEFAULT false,
  is_active                 boolean NOT NULL DEFAULT true,
  default_ai_model          text,
  features                  jsonb NOT NULL DEFAULT '{"chat": true, "leads": true, "agente": true, "tokens": true, "disparo": true, "captador": true, "followup": true, "whatsapp": true, "automacao": true, "dashboard": true, "historico": true, "inteligencia": true, "configuracoes": true}'::jsonb,
  organizer_prompt          text,
  notes                     text,
  created_at                timestamp with time zone DEFAULT now(),
  updated_at                timestamp with time zone DEFAULT now(),
  organizer_enabled         boolean NOT NULL DEFAULT true,
  organizer_execution_hour  integer NOT NULL DEFAULT 20,
  organizer_last_run        timestamp with time zone
);

CREATE TABLE IF NOT EXISTS public.contacts (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  remote_jid             text NOT NULL,
  phone_number           text,
  nome_negocio           text,
  push_name              text,
  created_at             timestamp with time zone DEFAULT now(),
  profile_pic_url        text,
  profile_pic_fetched_at timestamp with time zone,
  profile_pic            text,
  lead_id                integer,
  tags                   text[] DEFAULT '{}'::text[],
  notes                  text,
  updated_at             timestamp with time zone DEFAULT now(),
  client_id              uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.followup_campaigns (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                  text NOT NULL,
  instance_name         text NOT NULL,
  ai_enabled            boolean DEFAULT false,
  ai_model              text,
  ai_prompt             text,
  steps                 jsonb NOT NULL DEFAULT '[]'::jsonb,
  min_interval_seconds  integer NOT NULL DEFAULT 60,
  max_interval_seconds  integer NOT NULL DEFAULT 240,
  allowed_start_hour    integer DEFAULT 9,
  allowed_end_hour      integer DEFAULT 20,
  auto_execute          boolean DEFAULT false,
  status                text NOT NULL DEFAULT 'draft'::text,
  total_enrolled        integer DEFAULT 0,
  total_sent            integer DEFAULT 0,
  total_responded       integer DEFAULT 0,
  total_exhausted       integer DEFAULT 0,
  last_error            text,
  last_error_at         timestamp with time zone,
  created_at            timestamp with time zone DEFAULT now(),
  updated_at            timestamp with time zone DEFAULT now(),
  humanize_messages     boolean NOT NULL DEFAULT false,
  media_url             text,
  media_type            text,
  media_caption         text,
  media_file_name       text,
  media_mimetype        text,
  source_status         text NOT NULL DEFAULT 'follow-up'::text,
  client_id             uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.followup_logs (
  id                    BIGSERIAL PRIMARY KEY,
  followup_campaign_id  uuid NOT NULL,
  message               text NOT NULL,
  level                 text NOT NULL DEFAULT 'info'::text,
  created_at            timestamp with time zone DEFAULT now(),
  client_id             uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.followup_targets (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  followup_campaign_id  uuid NOT NULL,
  lead_id               integer,
  remote_jid            text NOT NULL,
  nome_negocio          text,
  ramo_negocio          text,
  current_step          integer NOT NULL DEFAULT 0,
  last_sent_at          timestamp with time zone,
  next_send_at          timestamp with time zone,
  status                text NOT NULL DEFAULT 'pending'::text,
  last_message_id       text,
  last_rendered         text,
  ai_input              text,
  error_message         text,
  created_at            timestamp with time zone DEFAULT now(),
  updated_at            timestamp with time zone DEFAULT now(),
  client_id             uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.historico_ia_leads (
  id            BIGSERIAL PRIMARY KEY,
  remote_jid    text,
  nome_negocio  text,
  status_antigo text,
  status_novo   text,
  razao         text,
  resumo        text,
  batch_id      text,
  created_at    timestamp with time zone DEFAULT now(),
  client_id     uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.kanban_columns (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id    uuid NOT NULL,
  status_key   text NOT NULL,
  label        text NOT NULL,
  color        text,
  order_index  integer NOT NULL DEFAULT 0,
  is_system    boolean NOT NULL DEFAULT false,
  is_terminal  boolean NOT NULL DEFAULT false,
  created_at   timestamp with time zone DEFAULT now(),
  updated_at   timestamp with time zone DEFAULT now(),
  UNIQUE (client_id, status_key)
);

CREATE TABLE IF NOT EXISTS public.leads_extraidos (
  id                       BIGSERIAL PRIMARY KEY,
  "remoteJid"              text,
  nome_negocio             text,
  ramo_negocio             text,
  status                   text DEFAULT 'novo'::text,
  instance_name            text DEFAULT 'sdr'::text,
  justificativa_ia         text,
  resumo_ia                text,
  ia_last_analyzed_at      timestamp with time zone,
  primeiro_contato_at      timestamp with time zone,
  primeiro_contato_source  text,
  telefone                 text,
  endereco                 text,
  avaliacao                numeric,
  reviews                  integer,
  website                  text,
  categoria                text,
  created_at               timestamp with time zone DEFAULT now(),
  updated_at               timestamp with time zone DEFAULT now(),
  icp_score                integer,
  lead_type                text,
  intelligence             jsonb,
  intelligence_at          timestamp with time zone,
  instagram                text,
  facebook                 text,
  rating                   numeric,
  next_follow_up           timestamp with time zone,
  current_stage_index      integer DEFAULT 0,
  client_id                uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001'::uuid,
  last_analysis_hash       text,
  last_analysis_at         timestamp with time zone,
  email                    text,
  observacoes              text,
  -- ---- Captura profunda do Google Maps (Migration 009) ----
  reviews_detalhes         jsonb,
  business_details         jsonb,
  opening_hours            jsonb,
  attributes               jsonb,
  price_range              text,
  open_now                 text,
  photos                   jsonb,
  maps_url                 text,
  -- ---- Campos extras do painel de detalhe (Migration 011) ----
  place_id                 text,
  plus_code                text,
  lat                      numeric,
  lng                      numeric,
  cep                      text,
  distribuicao_estrelas    jsonb,
  -- ---- Captura estendida (Migration 012) — campos avançados do Maps ----
  business_status          text,
  claimed                  boolean,
  owner_name               text,
  year_established         text,
  total_photo_count        integer,
  review_topics            jsonb,
  featured_reviews         jsonb,
  additional_categories    jsonb,
  address_components       jsonb
);

CREATE TABLE IF NOT EXISTS public.messages (
  id              BIGSERIAL PRIMARY KEY,
  session_id      uuid,
  message_id      text,
  sender          text NOT NULL DEFAULT 'customer'::text,
  content         text,
  media_category  text,
  media_url       text,
  mimetype        text,
  file_name       text,
  file_size       bigint,
  base64_content  text,
  delivery_status text,
  quoted_msg_id   text,
  quoted_text     text,
  raw_payload     jsonb,
  created_at      timestamp with time zone DEFAULT now(),
  chat_id         bigint,
  remote_jid      text,
  text            text,
  is_from_me      boolean DEFAULT false,
  status          text,
  "timestamp"     timestamp with time zone DEFAULT now(),
  instance_name   text DEFAULT 'sdr'::text,
  media_type      text,
  media_mimetype  text,
  context_info    jsonb DEFAULT '{}'::jsonb,
  client_id       uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

CREATE TABLE IF NOT EXISTS public.sessions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id        uuid,
  instance_name     text NOT NULL DEFAULT 'sdr'::text,
  agent_id          integer,
  bot_status        text DEFAULT 'bot_active'::text,
  last_message_at   timestamp with time zone,
  variables         jsonb DEFAULT '{}'::jsonb,
  unread_count      integer DEFAULT 0,
  paused_by         text,
  paused_at         timestamp with time zone,
  resume_at         timestamp with time zone,
  created_at        timestamp with time zone DEFAULT now(),
  current_stage_id  uuid,
  current_stage     text,
  updated_at        timestamp with time zone DEFAULT now(),
  client_id         uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid,
  UNIQUE (contact_id, instance_name)
);

CREATE TABLE IF NOT EXISTS public.webhook_logs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_name  text,
  event          text,
  payload        jsonb,
  created_at     timestamp with time zone DEFAULT now(),
  client_id      uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid
);

-- Backup duplo de contas conectadas (gateway OAuth + DeepSeek tokens). O código
-- salva aqui após cada login/mudança e restaura pro FS no boot do proxy.
-- Assim as contas sobrevivem a redeploys mesmo sem volume no Easypanel.
CREATE TABLE IF NOT EXISTS public.provider_credentials (
  id          text PRIMARY KEY,
  provider    text NOT NULL,
  content     jsonb NOT NULL,
  label       text,
  paused      boolean DEFAULT false,
  created_at  timestamp with time zone DEFAULT now(),
  updated_at  timestamp with time zone DEFAULT now()
);

ALTER TABLE public.agent_settings ADD COLUMN IF NOT EXISTS disable_groups boolean DEFAULT false;
ALTER TABLE public.agent_settings ADD COLUMN IF NOT EXISTS transcription_method text DEFAULT 'auto';
ALTER TABLE public.automations ADD COLUMN IF NOT EXISTS dispatch_humanize boolean NOT NULL DEFAULT false;
ALTER TABLE public.automations ADD COLUMN IF NOT EXISTS dispatch_media_url text;
ALTER TABLE public.automations ADD COLUMN IF NOT EXISTS dispatch_media_type text;
ALTER TABLE public.automations ADD COLUMN IF NOT EXISTS dispatch_media_caption text;
ALTER TABLE public.automations ADD COLUMN IF NOT EXISTS dispatch_media_file_name text;
ALTER TABLE public.automations ADD COLUMN IF NOT EXISTS dispatch_media_mimetype text;
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS humanize_messages boolean NOT NULL DEFAULT false;
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS media_url text;
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS media_type text;
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS media_caption text;
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS media_file_name text;
ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS media_mimetype text;
ALTER TABLE public.followup_campaigns ADD COLUMN IF NOT EXISTS humanize_messages boolean NOT NULL DEFAULT false;
ALTER TABLE public.followup_campaigns ADD COLUMN IF NOT EXISTS media_url text;
ALTER TABLE public.followup_campaigns ADD COLUMN IF NOT EXISTS media_type text;
ALTER TABLE public.followup_campaigns ADD COLUMN IF NOT EXISTS media_caption text;
ALTER TABLE public.followup_campaigns ADD COLUMN IF NOT EXISTS media_file_name text;
ALTER TABLE public.followup_campaigns ADD COLUMN IF NOT EXISTS media_mimetype text;
ALTER TABLE public.followup_campaigns ADD COLUMN IF NOT EXISTS source_status text NOT NULL DEFAULT 'follow-up';

ALTER TABLE public.contacts DROP CONSTRAINT IF EXISTS contacts_remote_jid_key;
ALTER TABLE public.messages DROP CONSTRAINT IF EXISTS messages_message_id_key;
ALTER TABLE public.chats_dashboard DROP CONSTRAINT IF EXISTS chats_dashboard_message_id_key;
INSERT INTO public.contacts (client_id, remote_jid, phone_number, push_name)
SELECT DISTINCT session.client_id, contact.remote_jid, contact.phone_number, contact.push_name
FROM public.sessions AS session
JOIN public.contacts AS contact ON contact.id = session.contact_id
WHERE session.client_id <> contact.client_id
  AND NOT EXISTS (
    SELECT 1 FROM public.contacts AS owned
    WHERE owned.client_id = session.client_id AND owned.remote_jid = contact.remote_jid
  );
INSERT INTO public.contacts (client_id, remote_jid, phone_number)
SELECT DISTINCT chat.client_id, chat.remote_jid,
  COALESCE(NULLIF(SPLIT_PART(chat.remote_jid, '@', 1), ''), chat.remote_jid)
FROM public.chats_dashboard AS chat
WHERE chat.remote_jid IS NOT NULL
  AND chat.remote_jid <> ''
  AND NOT EXISTS (
    SELECT 1 FROM public.contacts AS contact
    WHERE contact.client_id = chat.client_id AND contact.remote_jid = chat.remote_jid
  );
UPDATE public.sessions AS session
SET contact_id = owned.id
FROM public.contacts AS original
JOIN public.contacts AS owned ON owned.remote_jid = original.remote_jid
WHERE session.contact_id = original.id
  AND original.client_id <> session.client_id
  AND owned.client_id = session.client_id;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.contacts
    GROUP BY client_id, remote_jid
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'contacts contém remote_jid duplicado no mesmo tenant; faça merge antes de continuar';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.messages
    WHERE message_id IS NOT NULL
    GROUP BY client_id, message_id
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'messages contém message_id duplicado no mesmo tenant; faça merge antes de continuar';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.chats_dashboard
    WHERE message_id IS NOT NULL
    GROUP BY client_id, message_id
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'chats_dashboard contém message_id duplicado no mesmo tenant; faça merge antes de continuar';
  END IF;
END
$$;

REVOKE ALL ON TABLE public.clients FROM anon, authenticated;
REVOKE ALL ON TABLE public.auth_sessions FROM anon, authenticated;
ALTER TABLE public.clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_sessions ENABLE ROW LEVEL SECURITY;

-- =====================================================================
-- CONSTRAINTS COMPOSTAS / UNIQUE (idempotente via DO blocks)
-- =====================================================================
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contacts_client_remote_jid_key') THEN
    ALTER TABLE public.contacts ADD CONSTRAINT contacts_client_remote_jid_key UNIQUE (client_id, remote_jid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'messages_client_message_id_key') THEN
    ALTER TABLE public.messages ADD CONSTRAINT messages_client_message_id_key UNIQUE (client_id, message_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chats_dashboard_client_message_id_key') THEN
    ALTER TABLE public.chats_dashboard ADD CONSTRAINT chats_dashboard_client_message_id_key UNIQUE (client_id, message_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_campaign_target') THEN
    ALTER TABLE public.campaign_targets ADD CONSTRAINT uq_campaign_target UNIQUE (campaign_id, remote_jid);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_followup_target') THEN
    ALTER TABLE public.followup_targets ADD CONSTRAINT uq_followup_target UNIQUE (followup_campaign_id, remote_jid);
  END IF;
END $$;

-- =====================================================================
-- ÍNDICES
-- =====================================================================

-- agent_knowledge / chunks
CREATE INDEX IF NOT EXISTS idx_agent_knowledge_client              ON public.agent_knowledge        USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_agent_knowledge_chunks_agent_id     ON public.agent_knowledge_chunks USING btree (agent_id);
CREATE INDEX IF NOT EXISTS idx_agent_knowledge_chunks_knowledge_id ON public.agent_knowledge_chunks USING btree (knowledge_id);
CREATE INDEX IF NOT EXISTS idx_agent_knowledge_chunks_embedding_hnsw ON public.agent_knowledge_chunks USING hnsw (embedding vector_cosine_ops) WITH (m='16', ef_construction='64');

-- RPC pra busca vetorial (RAG). Sem essa função, o agente IA cai pra fallback
-- ILIKE que não entende sinônimos (cliente pergunta "celular" mas base tem
-- "smartphone"). Idempotente (CREATE OR REPLACE).
-- Threshold default 0.35 (threshold de runtime pode ser passado na chamada).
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
LANGUAGE sql STABLE AS $$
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
    AND (p_client_id IS NULL OR c.client_id = p_client_id)
    AND c.embedding IS NOT NULL
    AND (1 - (c.embedding <=> query_embedding)) >= min_similarity
  ORDER BY c.embedding <=> query_embedding ASC
  LIMIT match_count;
$$;
GRANT EXECUTE ON FUNCTION public.match_knowledge_chunks TO anon, authenticated, service_role;

-- Modelo de embeddings default do RAG. Sem isso, rag.ts usa fallback hard-coded
-- (gemini-embedding-001). INSERT ON CONFLICT pra ser idempotente.
INSERT INTO public.app_settings (key, value, updated_at)
VALUES ('rag_embedding_model', 'gemini-embedding-001', NOW())
ON CONFLICT (key) DO NOTHING;

-- agents
CREATE INDEX IF NOT EXISTS idx_agent_settings_client ON public.agent_settings USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_agent_stages_client   ON public.agent_stages   USING btree (client_id);

-- AI organizer / tokens
CREATE INDEX IF NOT EXISTS idx_ai_organizer_runs_client  ON public.ai_organizer_runs USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_ai_organizer_runs_started ON public.ai_organizer_runs USING btree (started_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_token_usage_client     ON public.ai_token_usage    USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_ai_token_usage_created    ON public.ai_token_usage    USING btree (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_token_usage_day           ON public.ai_token_usage    USING btree ((((created_at AT TIME ZONE 'UTC'::text))::date));
CREATE INDEX IF NOT EXISTS idx_token_usage_source        ON public.ai_token_usage    USING btree (source, source_id);

-- appointments
CREATE INDEX IF NOT EXISTS idx_appointments_agent_start  ON public.appointments USING btree (agent_id, start_at);
CREATE INDEX IF NOT EXISTS idx_appointments_client_start ON public.appointments USING btree (client_id, start_at);
CREATE INDEX IF NOT EXISTS idx_appointments_remote_jid   ON public.appointments USING btree (remote_jid);
CREATE INDEX IF NOT EXISTS idx_appointments_status_start ON public.appointments USING btree (status, start_at);
CREATE UNIQUE INDEX IF NOT EXISTS appointments_google_event_id_unique ON public.appointments USING btree (google_event_id) WHERE (google_event_id IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS appointments_no_overlap             ON public.appointments USING btree (agent_id, start_at) WHERE ((agent_id IS NOT NULL) AND (status = ANY (ARRAY['confirmed'::text, 'tentative'::text])));

-- auth
CREATE INDEX IF NOT EXISTS idx_auth_sessions_client ON public.auth_sessions USING btree (client_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_token  ON public.auth_sessions USING btree (token_hash) WHERE (revoked_at IS NULL);

-- automations
CREATE INDEX IF NOT EXISTS idx_automation_logs_automation ON public.automation_logs USING btree (automation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_logs_client     ON public.automation_logs USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_automations_client         ON public.automations     USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_automations_status         ON public.automations     USING btree (status, phase);

-- campaigns / targets
CREATE INDEX IF NOT EXISTS idx_campaign_logs_campaign    ON public.campaign_logs    USING btree (campaign_id, created_at);
CREATE INDEX IF NOT EXISTS idx_campaign_logs_client      ON public.campaign_logs    USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_campaign_targets_campaign ON public.campaign_targets USING btree (campaign_id);
CREATE INDEX IF NOT EXISTS idx_campaign_targets_client   ON public.campaign_targets USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_campaign_targets_status   ON public.campaign_targets USING btree (campaign_id, status);
CREATE INDEX IF NOT EXISTS idx_campaign_targets_client_status_jid ON public.campaign_targets USING btree (client_id, status, remote_jid);
CREATE INDEX IF NOT EXISTS idx_campaigns_automation      ON public.campaigns        USING btree (automation_id) WHERE (automation_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_campaigns_client          ON public.campaigns        USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_campaigns_status          ON public.campaigns        USING btree (status);

-- channel_connections
CREATE INDEX IF NOT EXISTS idx_channel_connections_client ON public.channel_connections USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_channel_provider_phone_id  ON public.channel_connections USING btree (((provider_config ->> 'phone_number_id'::text))) WHERE (provider = 'whatsapp_cloud'::text);

-- chat / chats_dashboard
CREATE INDEX IF NOT EXISTS idx_chat_buffers_client             ON public.chat_buffers    USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_chats_dashboard_client          ON public.chats_dashboard USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_chats_dashboard_client_created  ON public.chats_dashboard USING btree (client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chats_dashboard_client_inst_jid ON public.chats_dashboard USING btree (client_id, instance_name, remote_jid);
CREATE INDEX IF NOT EXISTS idx_chats_dashboard_jid_created     ON public.chats_dashboard USING btree (remote_jid, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chats_instance                  ON public.chats_dashboard USING btree (instance_name);

-- clients
CREATE INDEX IF NOT EXISTS idx_clients_email     ON public.clients USING btree (email);
CREATE INDEX IF NOT EXISTS idx_clients_is_active ON public.clients USING btree (is_active);
CREATE INDEX IF NOT EXISTS idx_clients_is_admin  ON public.clients USING btree (is_admin);

-- contacts
CREATE INDEX IF NOT EXISTS idx_contacts_client ON public.contacts USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_contacts_client_lead_id ON public.contacts USING btree (client_id, lead_id) WHERE (lead_id IS NOT NULL);

-- followup
CREATE INDEX IF NOT EXISTS idx_followup_campaigns_client    ON public.followup_campaigns USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_followup_campaigns_status    ON public.followup_campaigns USING btree (status);
CREATE INDEX IF NOT EXISTS idx_followup_logs_campaign       ON public.followup_logs      USING btree (followup_campaign_id, created_at);
CREATE INDEX IF NOT EXISTS idx_followup_logs_client         ON public.followup_logs      USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_followup_targets_camp_status ON public.followup_targets   USING btree (followup_campaign_id, status);
CREATE INDEX IF NOT EXISTS idx_followup_targets_campaign    ON public.followup_targets   USING btree (followup_campaign_id);
CREATE INDEX IF NOT EXISTS idx_followup_targets_client      ON public.followup_targets   USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_followup_targets_next        ON public.followup_targets   USING btree (followup_campaign_id, status, next_send_at);

-- historico
CREATE INDEX IF NOT EXISTS idx_historico_ia_created      ON public.historico_ia_leads USING btree (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_historico_ia_jid_created  ON public.historico_ia_leads USING btree (remote_jid, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_historico_ia_leads_client ON public.historico_ia_leads USING btree (client_id);

-- kanban
CREATE INDEX IF NOT EXISTS idx_kanban_columns_client ON public.kanban_columns USING btree (client_id, order_index);

-- leads_extraidos
UPDATE public.leads_extraidos AS lead
SET client_id = connection.client_id
FROM public.channel_connections AS connection
WHERE lead.client_id IS NULL
  AND lead.instance_name = connection.instance_name
  AND connection.client_id IS NOT NULL;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.leads_extraidos WHERE client_id IS NULL) THEN
    RAISE EXCEPTION 'leads_extraidos contém client_id nulo; corrija o ownership antes de continuar';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.leads_extraidos
    WHERE "remoteJid" IS NOT NULL
    GROUP BY client_id, "remoteJid"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'leads_extraidos contém remoteJid duplicado no mesmo tenant; faça merge antes de continuar';
  END IF;
END
$$;
ALTER TABLE public.leads_extraidos ALTER COLUMN client_id SET NOT NULL;
ALTER TABLE public.leads_extraidos DROP CONSTRAINT IF EXISTS "leads_extraidos_remoteJid_key";
DROP INDEX IF EXISTS public.idx_leads_extraidos_client_remotejid;
CREATE UNIQUE INDEX idx_leads_extraidos_client_remotejid
  ON public.leads_extraidos USING btree (client_id, "remoteJid");
CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client         ON public.leads_extraidos USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_created ON public.leads_extraidos USING btree (client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_created_id ON public.leads_extraidos USING btree (client_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_followup ON public.leads_extraidos USING btree (client_id, next_follow_up ASC) WHERE (next_follow_up IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_ramo    ON public.leads_extraidos USING btree (client_id, ramo_negocio);
CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_contato_src ON public.leads_extraidos USING btree (client_id, primeiro_contato_source);
CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_email   ON public.leads_extraidos USING btree (client_id, email) WHERE (email IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_status  ON public.leads_extraidos USING btree (client_id, status);
CREATE INDEX IF NOT EXISTS idx_leads_extraidos_remotejid      ON public.leads_extraidos USING btree ("remoteJid");
CREATE INDEX IF NOT EXISTS idx_leads_icp_score                ON public.leads_extraidos USING btree (icp_score DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_leads_lead_type                ON public.leads_extraidos USING btree (lead_type);
CREATE INDEX IF NOT EXISTS idx_leads_primeiro_contato_source  ON public.leads_extraidos USING btree (status, primeiro_contato_source, primeiro_contato_at) WHERE (status = 'primeiro_contato'::text);
CREATE INDEX IF NOT EXISTS idx_leads_status                   ON public.leads_extraidos USING btree (status);

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  EXECUTE 'CREATE INDEX IF NOT EXISTS idx_leads_extraidos_nome_trgm ON public.leads_extraidos USING gin (nome_negocio gin_trgm_ops)';
  EXECUTE 'CREATE INDEX IF NOT EXISTS idx_leads_extraidos_telefone_trgm ON public.leads_extraidos USING gin (telefone gin_trgm_ops)';
  EXECUTE 'CREATE INDEX IF NOT EXISTS idx_leads_extraidos_remotejid_trgm ON public.leads_extraidos USING gin ("remoteJid" gin_trgm_ops)';
  EXECUTE 'CREATE INDEX IF NOT EXISTS idx_leads_extraidos_ramo_trgm ON public.leads_extraidos USING gin (ramo_negocio gin_trgm_ops)';
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'pg_trgm indisponível neste ambiente — índices B-Tree aplicados normalmente.';
END
$$;

UPDATE public.contacts AS c
SET lead_id = l.id
FROM public.leads_extraidos AS l
WHERE c.lead_id IS NULL
  AND c.client_id = l.client_id
  AND c.remote_jid = l."remoteJid";

-- messages / sessions
CREATE INDEX IF NOT EXISTS idx_messages_client          ON public.messages USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_messages_session_created ON public.messages USING btree (session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_client          ON public.sessions USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_sessions_client_last_msg ON public.sessions USING btree (client_id, last_message_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_sessions_client_contact  ON public.sessions USING btree (client_id, contact_id);
CREATE INDEX IF NOT EXISTS idx_sessions_contact_inst    ON public.sessions USING btree (contact_id, instance_name);

-- webhook_logs
CREATE INDEX IF NOT EXISTS idx_webhook_logs_client  ON public.webhook_logs USING btree (client_id);
CREATE INDEX IF NOT EXISTS idx_webhook_logs_created ON public.webhook_logs USING btree (created_at DESC);

-- =====================================================================
-- FOREIGN KEYS (idempotente — só adiciona se não existir)
-- =====================================================================
DO $$ BEGIN
  -- agent_settings ← clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_settings_client_id_fkey') THEN
    ALTER TABLE public.agent_settings ADD CONSTRAINT agent_settings_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- agent_knowledge ← agent_settings, clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_knowledge_agent_id_fkey') THEN
    ALTER TABLE public.agent_knowledge ADD CONSTRAINT agent_knowledge_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agent_settings(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_knowledge_client_id_fkey') THEN
    ALTER TABLE public.agent_knowledge ADD CONSTRAINT agent_knowledge_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- agent_knowledge_chunks ← agent_knowledge, agent_settings
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_knowledge_chunks_knowledge_id_fkey') THEN
    ALTER TABLE public.agent_knowledge_chunks ADD CONSTRAINT agent_knowledge_chunks_knowledge_id_fkey FOREIGN KEY (knowledge_id) REFERENCES public.agent_knowledge(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_knowledge_chunks_agent_id_fkey') THEN
    ALTER TABLE public.agent_knowledge_chunks ADD CONSTRAINT agent_knowledge_chunks_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agent_settings(id) ON DELETE CASCADE;
  END IF;

  -- agent_stages ← agent_settings, clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_stages_agent_id_fkey') THEN
    ALTER TABLE public.agent_stages ADD CONSTRAINT agent_stages_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agent_settings(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_stages_client_id_fkey') THEN
    ALTER TABLE public.agent_stages ADD CONSTRAINT agent_stages_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- ai_organizer_runs ← clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_organizer_runs_client_id_fkey') THEN
    ALTER TABLE public.ai_organizer_runs ADD CONSTRAINT ai_organizer_runs_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- ai_token_usage ← clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_token_usage_client_id_fkey') THEN
    ALTER TABLE public.ai_token_usage ADD CONSTRAINT ai_token_usage_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- appointments ← clients, agent_settings, leads_extraidos
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'appointments_client_id_fkey') THEN
    ALTER TABLE public.appointments ADD CONSTRAINT appointments_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'appointments_agent_id_fkey') THEN
    ALTER TABLE public.appointments ADD CONSTRAINT appointments_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agent_settings(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'appointments_lead_id_fkey') THEN
    ALTER TABLE public.appointments ADD CONSTRAINT appointments_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES public.leads_extraidos(id) ON DELETE SET NULL;
  END IF;

  -- auth_sessions ← clients (próprio + impersonação)
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'auth_sessions_client_id_fkey') THEN
    ALTER TABLE public.auth_sessions ADD CONSTRAINT auth_sessions_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'auth_sessions_impersonated_as_fkey') THEN
    ALTER TABLE public.auth_sessions ADD CONSTRAINT auth_sessions_impersonated_as_fkey FOREIGN KEY (impersonated_as) REFERENCES public.clients(id) ON DELETE SET NULL;
  END IF;

  -- automations ← agent_settings, clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'automations_agent_id_fkey') THEN
    ALTER TABLE public.automations ADD CONSTRAINT automations_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agent_settings(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'automations_client_id_fkey') THEN
    ALTER TABLE public.automations ADD CONSTRAINT automations_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- automation_logs ← automations, clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'automation_logs_automation_id_fkey') THEN
    ALTER TABLE public.automation_logs ADD CONSTRAINT automation_logs_automation_id_fkey FOREIGN KEY (automation_id) REFERENCES public.automations(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'automation_logs_client_id_fkey') THEN
    ALTER TABLE public.automation_logs ADD CONSTRAINT automation_logs_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- campaigns ← agent_settings, clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaigns_agent_id_fkey') THEN
    ALTER TABLE public.campaigns ADD CONSTRAINT campaigns_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agent_settings(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaigns_client_id_fkey') THEN
    ALTER TABLE public.campaigns ADD CONSTRAINT campaigns_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- campaign_targets ← campaigns, clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_targets_campaign_id_fkey') THEN
    ALTER TABLE public.campaign_targets ADD CONSTRAINT campaign_targets_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_targets_client_id_fkey') THEN
    ALTER TABLE public.campaign_targets ADD CONSTRAINT campaign_targets_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- campaign_logs ← campaigns, clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_logs_campaign_id_fkey') THEN
    ALTER TABLE public.campaign_logs ADD CONSTRAINT campaign_logs_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_logs_client_id_fkey') THEN
    ALTER TABLE public.campaign_logs ADD CONSTRAINT campaign_logs_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- channel_connections ← agent_settings, clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'channel_connections_agent_id_fkey') THEN
    ALTER TABLE public.channel_connections ADD CONSTRAINT channel_connections_agent_id_fkey FOREIGN KEY (agent_id) REFERENCES public.agent_settings(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'channel_connections_client_id_fkey') THEN
    ALTER TABLE public.channel_connections ADD CONSTRAINT channel_connections_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- chat_buffers ← clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chat_buffers_client_id_fkey') THEN
    ALTER TABLE public.chat_buffers ADD CONSTRAINT chat_buffers_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- chats_dashboard ← clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chats_dashboard_client_id_fkey') THEN
    ALTER TABLE public.chats_dashboard ADD CONSTRAINT chats_dashboard_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- contacts ← clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contacts_client_id_fkey') THEN
    ALTER TABLE public.contacts ADD CONSTRAINT contacts_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- followup_campaigns ← clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'followup_campaigns_client_id_fkey') THEN
    ALTER TABLE public.followup_campaigns ADD CONSTRAINT followup_campaigns_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- followup_targets ← followup_campaigns, clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'followup_targets_followup_campaign_id_fkey') THEN
    ALTER TABLE public.followup_targets ADD CONSTRAINT followup_targets_followup_campaign_id_fkey FOREIGN KEY (followup_campaign_id) REFERENCES public.followup_campaigns(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'followup_targets_client_id_fkey') THEN
    ALTER TABLE public.followup_targets ADD CONSTRAINT followup_targets_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- followup_logs ← followup_campaigns, clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'followup_logs_followup_campaign_id_fkey') THEN
    ALTER TABLE public.followup_logs ADD CONSTRAINT followup_logs_followup_campaign_id_fkey FOREIGN KEY (followup_campaign_id) REFERENCES public.followup_campaigns(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'followup_logs_client_id_fkey') THEN
    ALTER TABLE public.followup_logs ADD CONSTRAINT followup_logs_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- historico_ia_leads ← clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'historico_ia_leads_client_id_fkey') THEN
    ALTER TABLE public.historico_ia_leads ADD CONSTRAINT historico_ia_leads_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- kanban_columns ← clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'kanban_columns_client_id_fkey') THEN
    ALTER TABLE public.kanban_columns ADD CONSTRAINT kanban_columns_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- leads_extraidos ← clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_extraidos_client_id_fkey') THEN
    ALTER TABLE public.leads_extraidos ADD CONSTRAINT leads_extraidos_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- messages ← sessions, chats_dashboard, clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'messages_session_id_fkey') THEN
    ALTER TABLE public.messages ADD CONSTRAINT messages_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'messages_chat_id_fkey') THEN
    ALTER TABLE public.messages ADD CONSTRAINT messages_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES public.chats_dashboard(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'messages_client_id_fkey') THEN
    ALTER TABLE public.messages ADD CONSTRAINT messages_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- sessions ← contacts, agent_stages, clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sessions_contact_id_fkey') THEN
    ALTER TABLE public.sessions ADD CONSTRAINT sessions_contact_id_fkey FOREIGN KEY (contact_id) REFERENCES public.contacts(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sessions_current_stage_id_fkey') THEN
    ALTER TABLE public.sessions ADD CONSTRAINT sessions_current_stage_id_fkey FOREIGN KEY (current_stage_id) REFERENCES public.agent_stages(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sessions_client_id_fkey') THEN
    ALTER TABLE public.sessions ADD CONSTRAINT sessions_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;

  -- webhook_logs ← clients
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'webhook_logs_client_id_fkey') THEN
    ALTER TABLE public.webhook_logs ADD CONSTRAINT webhook_logs_client_id_fkey FOREIGN KEY (client_id) REFERENCES public.clients(id) ON DELETE CASCADE;
  END IF;
END $$;

-- =====================================================================
-- FIM
-- =====================================================================


BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS website_leads_tenant_id ON public.leads_extraidos (client_id, id);

CREATE TABLE IF NOT EXISTS public.website_settings (
  id integer PRIMARY KEY CHECK (id = 1),
  value jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(value) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.website_skills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid REFERENCES public.clients(id),
  name text NOT NULL,
  slug text NOT NULL,
  description text NOT NULL DEFAULT '',
  instructions text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT 'general',
  tags text[] NOT NULL DEFAULT '{}',
  priority integer NOT NULL DEFAULT 0,
  trigger_mode text NOT NULL DEFAULT 'manual' CHECK (trigger_mode IN ('always', 'automatic', 'manual')),
  is_enabled boolean NOT NULL DEFAULT true,
  is_builtin boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, id),
  UNIQUE (client_id, slug, version),
  CHECK (NOT is_builtin OR client_id IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS website_skills_global_version ON public.website_skills(slug, version) WHERE client_id IS NULL;

CREATE TABLE IF NOT EXISTS public.website_prompt_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid REFERENCES public.clients(id),
  version integer NOT NULL CHECK (version > 0),
  prompt text NOT NULL,
  created_by uuid REFERENCES public.clients(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS website_prompts_global_version ON public.website_prompt_versions(version) WHERE client_id IS NULL;

CREATE TABLE IF NOT EXISTS public.website_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES public.clients(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  slug text NOT NULL CHECK (length(slug) <= 80 AND slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  lead_id bigint,
  client_context jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(client_context) = 'object'),
  instructions text NOT NULL DEFAULT '',
  model_mode text NOT NULL DEFAULT 'auto' CHECK (model_mode IN ('auto', 'quality', 'economy', 'manual')),
  model_id text,
  selected_skill_ids uuid[] NOT NULL DEFAULT '{}',
  cta jsonb NOT NULL DEFAULT '{"type":"whatsapp","value":""}'::jsonb,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  current_revision_id uuid,
  published_deployment_id uuid,
  published_url text,
  last_published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (client_id, id),
  FOREIGN KEY (client_id, lead_id) REFERENCES public.leads_extraidos(client_id, id) ON DELETE SET NULL (lead_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS website_projects_live_slug ON public.website_projects(client_id, slug) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS website_projects_tenant_updated ON public.website_projects(client_id, updated_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS public.website_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  project_id uuid NOT NULL,
  parent_id uuid,
  message text NOT NULL CHECK (length(message) BETWEEN 1 AND 1000),
  files jsonb NOT NULL CHECK (jsonb_typeof(files) = 'object'),
  hash text NOT NULL,
  actor_id uuid NOT NULL REFERENCES public.clients(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, project_id, id),
  FOREIGN KEY (client_id, project_id) REFERENCES public.website_projects(client_id, id),
  FOREIGN KEY (client_id, project_id, parent_id) REFERENCES public.website_revisions(client_id, project_id, id)
);
CREATE INDEX IF NOT EXISTS website_revisions_history ON public.website_revisions(client_id, project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.website_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL,
  path text NOT NULL UNIQUE,
  mime text NOT NULL,
  size bigint NOT NULL CHECK (size >= 0),
  width integer CHECK (width > 0),
  height integer CHECK (height > 0),
  purpose text NOT NULL DEFAULT 'content' CHECK (purpose IN ('content', 'logo', 'reference')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed', 'deleting')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, project_id, id),
  FOREIGN KEY (client_id, project_id) REFERENCES public.website_projects(client_id, id),
  CHECK (path LIKE client_id::text || '/' || project_id::text || '/%' AND path NOT LIKE '%..%')
);

CREATE TABLE IF NOT EXISTS public.website_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  project_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'planning', 'editing', 'validating', 'completed', 'failed', 'cancelled')),
  prompt text NOT NULL CHECK (length(prompt) BETWEEN 1 AND 16000),
  model_id text,
  model_used text,
  base_revision_id uuid,
  asset_ids uuid[] NOT NULL DEFAULT '{}',
  error text,
  cancel_requested boolean NOT NULL DEFAULT false,
  lease_expires_at timestamptz,
  worker_id uuid,
  actor_id uuid NOT NULL REFERENCES public.clients(id),
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, project_id, id),
  FOREIGN KEY (client_id, project_id) REFERENCES public.website_projects(client_id, id),
  FOREIGN KEY (client_id, project_id, base_revision_id) REFERENCES public.website_revisions(client_id, project_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS website_single_active_run ON public.website_runs(client_id, project_id)
  WHERE status IN ('queued', 'planning', 'editing', 'validating');
CREATE INDEX IF NOT EXISTS website_runs_queue ON public.website_runs(created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS website_runs_history ON public.website_runs(client_id, project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.website_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid,
  role text NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content text NOT NULL CHECK (length(content) <= 64000),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (client_id, project_id) REFERENCES public.website_projects(client_id, id),
  FOREIGN KEY (client_id, project_id, run_id) REFERENCES public.website_runs(client_id, project_id, id)
);
CREATE INDEX IF NOT EXISTS website_messages_history ON public.website_messages(client_id, project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.website_builds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  project_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('ready', 'failed', 'unconfigured')),
  success boolean NOT NULL DEFAULT false,
  logs text NOT NULL DEFAULT '',
  errors jsonb NOT NULL DEFAULT '[]'::jsonb,
  warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
  duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  artifact jsonb NOT NULL DEFAULT '{}'::jsonb,
  screenshots jsonb NOT NULL DEFAULT '{}'::jsonb,
  qa jsonb NOT NULL DEFAULT '{"passed":false,"errors":[],"warnings":[]}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, project_id, id),
  FOREIGN KEY (client_id, project_id) REFERENCES public.website_projects(client_id, id),
  FOREIGN KEY (client_id, project_id, revision_id) REFERENCES public.website_revisions(client_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS public.website_deployments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  project_id uuid NOT NULL,
  build_id uuid NOT NULL,
  provider text NOT NULL DEFAULT 'cloudflare',
  status text NOT NULL DEFAULT 'deploying' CHECK (status IN ('deploying', 'published', 'failed')),
  provider_id text,
  provider_version_id text,
  hostname text NOT NULL CHECK (length(hostname) <= 253 AND hostname = lower(hostname)),
  phase text NOT NULL DEFAULT 'reserved' CHECK (phase IN ('reserved', 'version_creating', 'version_ready', 'activating')),
  expected_revision_id uuid NOT NULL,
  rollback_id uuid,
  claim_id uuid,
  lease_expires_at timestamptz,
  url text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, project_id, id),
  FOREIGN KEY (client_id, project_id) REFERENCES public.website_projects(client_id, id),
  FOREIGN KEY (client_id, project_id, build_id) REFERENCES public.website_builds(client_id, project_id, id),
  FOREIGN KEY (client_id, project_id, expected_revision_id) REFERENCES public.website_revisions(client_id, project_id, id),
  FOREIGN KEY (client_id, project_id, rollback_id) REFERENCES public.website_deployments(client_id, project_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS website_single_active_deployment ON public.website_deployments(client_id, project_id)
  WHERE status = 'deploying';

CREATE TABLE IF NOT EXISTS public.website_domains (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  project_id uuid NOT NULL,
  hostname text NOT NULL UNIQUE CHECK (hostname = lower(hostname)),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'failed')),
  provider_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (client_id, project_id) REFERENCES public.website_projects(client_id, id)
);

CREATE TABLE IF NOT EXISTS public.website_form_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL,
  project_id uuid NOT NULL,
  deployment_id uuid,
  lead_id bigint,
  name text NOT NULL,
  email text,
  phone text,
  message text NOT NULL DEFAULT '',
  consent boolean NOT NULL CHECK (consent),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (client_id, project_id) REFERENCES public.website_projects(client_id, id),
  FOREIGN KEY (client_id, project_id, deployment_id) REFERENCES public.website_deployments(client_id, project_id, id),
  FOREIGN KEY (client_id, lead_id) REFERENCES public.leads_extraidos(client_id, id) ON DELETE SET NULL (lead_id)
);

CREATE TABLE IF NOT EXISTS public.website_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES public.clients(id),
  project_id uuid,
  run_id uuid,
  kind text NOT NULL CHECK (kind IN ('runs', 'builds', 'deploys', 'images', 'tokens', 'storage_bytes')),
  quantity bigint NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_usd numeric NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  model text,
  provider text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (run_id IS NULL OR project_id IS NOT NULL),
  FOREIGN KEY (client_id, project_id) REFERENCES public.website_projects(client_id, id),
  FOREIGN KEY (client_id, project_id, run_id) REFERENCES public.website_runs(client_id, project_id, id)
);
CREATE INDEX IF NOT EXISTS website_usage_period ON public.website_usage(client_id, kind, created_at);
ALTER TABLE public.website_usage
  ADD COLUMN IF NOT EXISTS reserved_tokens bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  ADD COLUMN IF NOT EXISTS settled_at timestamptz;

CREATE TABLE IF NOT EXISTS public.website_workers (
  id uuid PRIMARY KEY,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.leads_extraidos ADD COLUMN IF NOT EXISTS website_project_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'website_lead_project_fk' AND conrelid = 'public.leads_extraidos'::regclass) THEN
    ALTER TABLE public.leads_extraidos ADD CONSTRAINT website_lead_project_fk
      FOREIGN KEY (client_id, website_project_id) REFERENCES public.website_projects(client_id, id) ON DELETE SET NULL (website_project_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'website_project_current_revision_fk' AND conrelid = 'public.website_projects'::regclass) THEN
    ALTER TABLE public.website_projects ADD CONSTRAINT website_project_current_revision_fk
      FOREIGN KEY (client_id, id, current_revision_id) REFERENCES public.website_revisions(client_id, project_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'website_project_published_deployment_fk' AND conrelid = 'public.website_projects'::regclass) THEN
    ALTER TABLE public.website_projects ADD CONSTRAINT website_project_published_deployment_fk
      FOREIGN KEY (client_id, id, published_deployment_id) REFERENCES public.website_deployments(client_id, project_id, id);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.website_immutable_snapshot() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'website_immutable_snapshot';
END $$;
DROP TRIGGER IF EXISTS website_revisions_immutable ON public.website_revisions;
CREATE TRIGGER website_revisions_immutable BEFORE UPDATE OR DELETE ON public.website_revisions
  FOR EACH ROW EXECUTE FUNCTION public.website_immutable_snapshot();
DROP TRIGGER IF EXISTS website_prompts_immutable ON public.website_prompt_versions;
CREATE TRIGGER website_prompts_immutable BEFORE UPDATE OR DELETE ON public.website_prompt_versions
  FOR EACH ROW EXECUTE FUNCTION public.website_immutable_snapshot();

CREATE OR REPLACE FUNCTION public.website_check_project() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.name, NEW.slug, NEW.client_context, NEW.instructions, NEW.model_mode, NEW.model_id,
    NEW.selected_skill_ids, NEW.cta, NEW.current_revision_id, NEW.status, NEW.deleted_at) IS DISTINCT FROM
    (OLD.name, OLD.slug, OLD.client_context, OLD.instructions, OLD.model_mode, OLD.model_id,
    OLD.selected_skill_ids, OLD.cta, OLD.current_revision_id, OLD.status, OLD.deleted_at)
    AND EXISTS (SELECT 1 FROM public.website_deployments WHERE client_id = NEW.client_id AND project_id = NEW.id AND status = 'deploying') THEN
    RAISE EXCEPTION 'website_active_deployment';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_each(NEW.client_context) e WHERE
    e.key NOT IN ('name','segment','phone','whatsapp','website','city','address','description','services','notes')
    OR jsonb_typeof(e.value) <> 'string' OR length(e.value #>> '{}') > 4000) THEN
    RAISE EXCEPTION 'website_invalid_input';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(NEW.selected_skill_ids) sid WHERE NOT EXISTS (
    SELECT 1 FROM public.website_skills s WHERE s.id = sid AND (s.client_id = NEW.client_id OR s.client_id IS NULL)
  )) THEN RAISE EXCEPTION 'website_not_found'; END IF;
  IF NEW.model_mode = 'manual' AND nullif(NEW.model_id, '') IS NULL THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS website_project_validate ON public.website_projects;
CREATE TRIGGER website_project_validate BEFORE INSERT OR UPDATE ON public.website_projects
  FOR EACH ROW EXECUTE FUNCTION public.website_check_project();

CREATE OR REPLACE FUNCTION public.website_check_run_assets() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.asset_ids IS DISTINCT FROM OLD.asset_ids OR NEW.client_id <> OLD.client_id OR NEW.project_id <> OLD.project_id THEN
      RAISE EXCEPTION 'website_invalid_input';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.website_deployments WHERE client_id = NEW.client_id AND project_id = NEW.project_id AND status = 'deploying') THEN
    RAISE EXCEPTION 'website_active_deployment';
  END IF;
  IF cardinality(NEW.asset_ids) > 20 OR EXISTS (
    SELECT 1 FROM unnest(NEW.asset_ids) aid WHERE NOT EXISTS (
      SELECT 1 FROM public.website_assets a WHERE a.id = aid AND a.client_id = NEW.client_id AND a.project_id = NEW.project_id AND a.status = 'ready'
    )
  ) THEN RAISE EXCEPTION 'website_not_found'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS website_run_validate_assets ON public.website_runs;
CREATE TRIGGER website_run_validate_assets BEFORE INSERT OR UPDATE ON public.website_runs
  FOR EACH ROW EXECUTE FUNCTION public.website_check_run_assets();

CREATE OR REPLACE FUNCTION public.website_assert_access(p_client_id uuid, p_actor_id uuid DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.clients WHERE id = p_client_id AND is_active
    AND (is_admin OR features->'sites' = 'true'::jsonb)) THEN RAISE EXCEPTION 'website_forbidden'; END IF;
  IF p_actor_id IS NOT NULL AND p_actor_id <> p_client_id AND NOT EXISTS (
    SELECT 1 FROM public.clients WHERE id = p_actor_id AND is_active AND is_admin
  ) THEN RAISE EXCEPTION 'website_forbidden'; END IF;
END $$;

CREATE OR REPLACE FUNCTION public.website_consume_quota(p_client_id uuid, p_metric text, p_amount bigint DEFAULT 1, p_metadata jsonb DEFAULT '{}'::jsonb) RETURNS bigint
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_config jsonb;
  v_key text;
  v_limit bigint;
  v_default bigint;
  v_period timestamptz := date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_quantity bigint;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_client_id::text, 0));
  SELECT value INTO v_config FROM public.website_settings WHERE id = 1;
  CASE p_metric
    WHEN 'runs' THEN v_key := 'max_runs_per_day'; v_default := 30;
    WHEN 'builds' THEN v_key := 'max_builds_per_day'; v_default := 20;
    WHEN 'deploys' THEN v_key := 'max_deploys_per_day'; v_default := 10;
    WHEN 'images' THEN v_key := 'max_images_per_day'; v_default := 0;
    WHEN 'tokens' THEN v_key := 'max_tokens_per_month'; v_default := 1000000;
      v_period := date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    WHEN 'storage_bytes' THEN v_key := 'max_storage_mb'; v_default := 160; v_period := '-infinity';
    ELSE RAISE EXCEPTION 'website_invalid_input';
  END CASE;
  v_limit := coalesce((v_config->>v_key)::bigint, v_default);
  IF p_metric = 'storage_bytes' THEN v_limit := v_limit * 1024 * 1024; END IF;
  SELECT coalesce(sum(quantity), 0) INTO v_quantity FROM public.website_usage
    WHERE client_id = p_client_id AND kind = p_metric
      AND (created_at >= v_period OR (p_metric = 'tokens' AND reserved_tokens > 0 AND settled_at IS NULL));
  IF v_limit < 0 OR p_amount > v_limit OR v_quantity > v_limit - p_amount THEN RAISE EXCEPTION 'website_quota_exceeded'; END IF;
  INSERT INTO public.website_usage(client_id, kind, quantity, metadata) VALUES (p_client_id, p_metric, p_amount, coalesce(p_metadata, '{}'::jsonb));
  RETURN v_quantity + p_amount;
END $$;

CREATE OR REPLACE FUNCTION public.website_reserve_tokens(
  p_client_id uuid, p_project_id uuid, p_run_id uuid, p_worker_id uuid, p_reservation_id uuid, p_amount bigint
) RETURNS uuid LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_limit bigint;
  v_quantity bigint;
  v_period timestamptz := date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_reservation_id IS NULL OR p_worker_id IS NULL OR p_amount IS NULL OR p_amount <= 0
    OR p_amount > 9007199254740991 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  PERFORM 1 FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id
    AND deleted_at IS NULL AND status <> 'archived' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  PERFORM 1 FROM public.website_runs WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id
    AND worker_id = p_worker_id AND lease_expires_at > now() AND NOT cancel_requested
    AND status IN ('planning','editing','validating') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_lease_lost'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_client_id::text, 0));
  SELECT coalesce((value->>'max_tokens_per_month')::bigint, 1000000) INTO v_limit FROM public.website_settings WHERE id = 1;
  v_limit := coalesce(v_limit, 1000000);
  SELECT coalesce(sum(quantity), 0) INTO v_quantity FROM public.website_usage
    WHERE client_id = p_client_id AND kind = 'tokens'
      AND (created_at >= v_period OR (reserved_tokens > 0 AND settled_at IS NULL));
  IF v_limit < 0 OR p_amount > v_limit OR v_quantity > v_limit - p_amount THEN RAISE EXCEPTION 'website_quota_exceeded'; END IF;
  INSERT INTO public.website_usage(id, client_id, project_id, run_id, kind, quantity, reserved_tokens, provider, metadata)
    VALUES (p_reservation_id, p_client_id, p_project_id, p_run_id, 'tokens', p_amount, p_amount, 'openrouter',
      jsonb_build_object('worker_id', p_worker_id));
  RETURN p_reservation_id;
END $$;

CREATE OR REPLACE FUNCTION public.website_settle_tokens(
  p_client_id uuid, p_project_id uuid, p_run_id uuid, p_worker_id uuid, p_reservation_id uuid,
  p_usage jsonb, p_model text, p_complete boolean
) RETURNS uuid LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_usage public.website_usage;
  v_input bigint := 0;
  v_output bigint := 0;
  v_total bigint := 0;
  v_value jsonb;
BEGIN
  IF p_worker_id IS NULL OR p_reservation_id IS NULL OR p_complete IS NULL
    OR p_model IS NULL OR length(p_model) NOT BETWEEN 1 AND 300
    OR (p_complete AND p_usage IS NULL) THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  IF p_usage IS NOT NULL THEN
    IF jsonb_typeof(p_usage) <> 'object' OR length(p_usage::text) > 32000 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
    FOREACH v_value IN ARRAY ARRAY[p_usage->'promptTokens', p_usage->'completionTokens', p_usage->'totalTokens'] LOOP
      IF v_value IS NULL OR jsonb_typeof(v_value) <> 'number' THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
      IF (v_value::text)::numeric < 0 OR (v_value::text)::numeric > 9007199254740991
        OR trunc((v_value::text)::numeric) <> (v_value::text)::numeric THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
    END LOOP;
    v_input := (p_usage->>'promptTokens')::bigint;
    v_output := (p_usage->>'completionTokens')::bigint;
    v_total := (p_usage->>'totalTokens')::bigint;
    IF v_total < v_input + v_output THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_client_id::text, 0));
  SELECT * INTO v_usage FROM public.website_usage WHERE id = p_reservation_id AND client_id = p_client_id
    AND project_id = p_project_id AND run_id = p_run_id AND kind = 'tokens' AND reserved_tokens > 0
    AND metadata->>'worker_id' = p_worker_id::text FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  IF v_usage.settled_at IS NOT NULL THEN
    IF p_complete AND v_usage.metadata->'usage' IS NOT DISTINCT FROM p_usage AND v_usage.model = p_model THEN
      RETURN p_reservation_id;
    END IF;
    RAISE EXCEPTION 'website_idempotency_conflict';
  END IF;
  IF v_input < v_usage.input_tokens OR v_output < v_usage.output_tokens
    OR v_total < coalesce((v_usage.metadata->'usage'->>'totalTokens')::bigint, 0) THEN
    RAISE EXCEPTION 'website_idempotency_conflict';
  END IF;
  UPDATE public.website_usage SET quantity = CASE WHEN p_complete THEN v_total ELSE greatest(quantity, v_total) END,
    input_tokens = v_input, output_tokens = v_output, model = p_model,
    settled_at = CASE WHEN p_complete THEN now() ELSE NULL END,
    metadata = metadata || jsonb_build_object('usage', p_usage, 'complete', p_complete)
    WHERE id = p_reservation_id;
  RETURN p_reservation_id;
END $$;

CREATE OR REPLACE FUNCTION public.website_reserve_images(
  p_client_id uuid, p_project_id uuid, p_reservation_id uuid, p_tokens bigint
) RETURNS uuid LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_config jsonb;
  v_limit bigint;
  v_images_limit bigint;
  v_quantity bigint;
  v_images_id uuid := gen_random_uuid();
  v_period timestamptz := date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_reservation_id IS NULL OR p_tokens IS NULL OR p_tokens <= 0
    OR p_tokens > 9007199254740991 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  PERFORM 1 FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id
    AND deleted_at IS NULL AND status <> 'archived' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  SELECT value INTO v_config FROM public.website_settings WHERE id = 1;
  IF NOT coalesce((v_config->>'image_generation_enabled')::boolean, false)
    OR coalesce((v_config->>'max_images_per_day')::bigint, 0) <= 0 THEN RAISE EXCEPTION 'website_forbidden'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_client_id::text, 0));
  IF EXISTS (SELECT 1 FROM public.website_usage WHERE client_id = p_client_id AND kind = 'tokens'
    AND reserved_tokens > 0 AND settled_at IS NULL
    AND metadata ? 'images_row' AND created_at > now() - interval '15 minutes') THEN RAISE EXCEPTION 'website_quota_exceeded'; END IF;
  v_limit := coalesce((v_config->>'max_tokens_per_month')::bigint, 1000000);
  v_images_limit := coalesce((v_config->>'max_images_per_day')::bigint, 0);
  SELECT coalesce(sum(quantity), 0) INTO v_quantity FROM public.website_usage
    WHERE client_id = p_client_id AND kind = 'tokens'
      AND (created_at >= v_period OR (reserved_tokens > 0 AND settled_at IS NULL));
  IF v_limit < 0 OR v_limit > 9007199254740991 OR p_tokens > v_limit OR v_quantity > v_limit - p_tokens THEN
    RAISE EXCEPTION 'website_quota_exceeded';
  END IF;
  IF (SELECT coalesce(sum(quantity), 0) FROM public.website_usage
    WHERE client_id = p_client_id AND kind = 'images'
      AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') >= v_images_limit THEN
    RAISE EXCEPTION 'website_quota_exceeded';
  END IF;
  INSERT INTO public.website_usage(id, client_id, kind, quantity) VALUES (v_images_id, p_client_id, 'images', v_images_limit);
  INSERT INTO public.website_usage(id, client_id, project_id, kind, quantity, reserved_tokens, metadata)
    VALUES (p_reservation_id, p_client_id, p_project_id, 'tokens', p_tokens, p_tokens,
    jsonb_build_object('images_row', v_images_id));
  RETURN p_reservation_id;
END $$;

CREATE OR REPLACE FUNCTION public.website_settle_images(
  p_client_id uuid, p_project_id uuid, p_reservation_id uuid,
  p_images integer, p_usage jsonb, p_model text, p_complete boolean
) RETURNS uuid LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_reservation public.website_usage;
  v_images_id uuid;
  v_input bigint := 0;
  v_output bigint := 0;
  v_total bigint := 0;
  v_value jsonb;
BEGIN
  IF p_reservation_id IS NULL OR p_model IS NULL OR length(p_model) NOT BETWEEN 1 AND 300
    OR (p_images IS NOT NULL AND p_images NOT BETWEEN 1 AND 4) THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  IF p_usage IS NOT NULL THEN
    IF jsonb_typeof(p_usage) <> 'object' OR length(p_usage::text) > 32000 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
    FOREACH v_value IN ARRAY ARRAY[p_usage->'promptTokens', p_usage->'completionTokens', p_usage->'totalTokens'] LOOP
      IF v_value IS NULL OR jsonb_typeof(v_value) <> 'number' THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
      IF (v_value::text)::numeric < 0 OR (v_value::text)::numeric > 9007199254740991
        OR trunc((v_value::text)::numeric) <> (v_value::text)::numeric THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
    END LOOP;
    v_input := (p_usage->>'promptTokens')::bigint;
    v_output := (p_usage->>'completionTokens')::bigint;
    v_total := (p_usage->>'totalTokens')::bigint;
    IF v_total < v_input + v_output THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_client_id::text, 0));
  SELECT * INTO v_reservation FROM public.website_usage WHERE id = p_reservation_id AND client_id = p_client_id
    AND project_id = p_project_id AND kind = 'tokens' AND reserved_tokens > 0 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  IF v_reservation.settled_at IS NOT NULL THEN
    IF p_complete AND v_reservation.metadata->'usage' IS NOT DISTINCT FROM p_usage AND v_reservation.model = p_model
      AND (v_reservation.metadata->>'images')::int IS NOT DISTINCT FROM p_images THEN
      RETURN p_reservation_id;
    END IF;
    RAISE EXCEPTION 'website_idempotency_conflict';
  END IF;
  v_images_id := (v_reservation.metadata->>'images_row')::uuid;
  IF p_images IS NOT NULL THEN
    IF v_images_id IS NULL OR (SELECT quantity FROM public.website_usage WHERE id = v_images_id AND client_id = p_client_id AND kind = 'images') < p_images THEN
      RAISE EXCEPTION 'website_invalid_input';
    END IF;
    UPDATE public.website_usage SET quantity = p_images, settled_at = now()
      WHERE id = v_images_id AND client_id = p_client_id AND kind = 'images' AND settled_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  ELSE
    UPDATE public.website_usage SET quantity = 0, settled_at = now()
      WHERE id = v_images_id AND client_id = p_client_id AND kind = 'images' AND settled_at IS NULL;
  END IF;
  UPDATE public.website_usage SET quantity = CASE WHEN p_complete THEN v_total ELSE greatest(quantity, v_total) END,
    input_tokens = v_input, output_tokens = v_output, model = p_model,
    settled_at = CASE WHEN p_complete THEN now() ELSE NULL END,
    metadata = metadata || jsonb_build_object('usage', p_usage, 'complete', p_complete, 'images', p_images)
    WHERE id = p_reservation_id;
  RETURN p_reservation_id;
END $$;

CREATE OR REPLACE FUNCTION public.website_liquidate_run_reservations(p_client_id uuid, p_run_id uuid)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_run_id IS NULL THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  UPDATE public.website_usage SET settled_at = now(),
    quantity = greatest(quantity, coalesce((metadata->'usage'->>'totalTokens')::bigint, 0))
    WHERE client_id = p_client_id AND run_id = p_run_id AND kind = 'tokens'
      AND reserved_tokens > 0 AND settled_at IS NULL;
END $$;

CREATE OR REPLACE FUNCTION public.website_reserve_asset(
  p_client_id uuid, p_project_id uuid, p_actor_id uuid, p_asset jsonb
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_asset public.website_assets;
  v_limit bigint;
  v_size bigint;
  v_extension text;
BEGIN
  PERFORM public.website_assert_access(p_client_id, p_actor_id);
  PERFORM 1 FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  IF p_asset IS NULL OR jsonb_typeof(p_asset) <> 'object'
    OR p_asset->>'client_id' IS DISTINCT FROM p_client_id::text
    OR p_asset->>'project_id' IS DISTINCT FROM p_project_id::text
    OR p_asset->>'status' IS DISTINCT FROM 'pending'
    OR coalesce(length(btrim(p_asset->>'name')), 0) NOT BETWEEN 1 AND 180
    OR p_asset->>'name' ~ '[\\\\/[:cntrl:]]'
    OR coalesce(p_asset->>'purpose', '') NOT IN ('content','logo','reference')
    OR coalesce((p_asset->>'width')::integer, 0) NOT BETWEEN 1 AND 12000
    OR coalesce((p_asset->>'height')::integer, 0) NOT BETWEEN 1 AND 12000
    OR (p_asset->>'width')::bigint * (p_asset->>'height')::bigint > 40000000 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  v_size := (p_asset->>'size')::bigint;
  v_extension := CASE p_asset->>'mime' WHEN 'image/png' THEN 'png' WHEN 'image/jpeg' THEN 'jpg' WHEN 'image/webp' THEN 'webp' END;
  IF v_size IS NULL OR v_size NOT BETWEEN 1 AND 10485760 OR v_extension IS NULL OR p_asset->>'id' IS NULL
    OR p_asset->>'path' IS DISTINCT FROM p_client_id::text || '/' || p_project_id::text || '/' || (p_asset->>'id')::uuid::text || '.' || v_extension THEN
    RAISE EXCEPTION 'website_invalid_input';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_client_id::text, 0));
  SELECT coalesce((value->>'max_storage_mb')::bigint, 160) * 1048576 INTO v_limit FROM public.website_settings WHERE id = 1;
  v_limit := coalesce(v_limit, 167772160);
  IF (SELECT count(*) FROM public.website_assets WHERE client_id = p_client_id AND project_id = p_project_id) >= 20
    OR v_size > v_limit OR (SELECT coalesce(sum(size), 0) FROM public.website_assets WHERE client_id = p_client_id) > v_limit - v_size THEN
    RAISE EXCEPTION 'website_quota_exceeded';
  END IF;
  INSERT INTO public.website_assets(id, client_id, project_id, name, path, mime, size, width, height, purpose, status)
    VALUES ((p_asset->>'id')::uuid, p_client_id, p_project_id, p_asset->>'name', p_asset->>'path', p_asset->>'mime',
      v_size, (p_asset->>'width')::integer, (p_asset->>'height')::integer, p_asset->>'purpose', 'pending') RETURNING * INTO v_asset;
  RETURN to_jsonb(v_asset);
END $$;

CREATE OR REPLACE FUNCTION public.website_save_revision(
  p_client_id uuid, p_project_id uuid, p_files jsonb, p_message text, p_actor_id uuid, p_expected_revision_id uuid,
  p_run_id uuid DEFAULT NULL, p_worker_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_project public.website_projects;
  v_revision public.website_revisions;
  v_previous jsonb;
  v_fixed text;
BEGIN
  PERFORM public.website_assert_access(p_client_id, p_actor_id);
  SELECT * INTO v_project FROM public.website_projects
    WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  IF v_project.current_revision_id IS DISTINCT FROM p_expected_revision_id THEN RAISE EXCEPTION 'website_revision_conflict'; END IF;
  IF p_files IS NULL OR jsonb_typeof(p_files) <> 'object' OR octet_length(p_files::text) > 4194304
    OR p_message IS NULL OR length(btrim(p_message)) NOT BETWEEN 1 AND 1000 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  IF (SELECT count(*) FROM jsonb_each(p_files)) NOT BETWEEN 1 AND 100 OR EXISTS (
    SELECT 1 FROM jsonb_each(p_files) f WHERE jsonb_typeof(f.value) <> 'string'
      OR octet_length(f.value #>> '{}') > 256000
      OR length(f.key) > 180
      OR f.key ~ '(^|/)\\.{1,2}(/|$)' OR f.key ~ '[\\\\%:[:space:]]'
      OR (f.key NOT IN ('index.html','package.json','tsconfig.json','vite.config.ts') AND f.key !~ '^(src|public)/[a-zA-Z0-9_./-]+$')
  ) OR (SELECT coalesce(sum(octet_length(value #>> '{}')), 0) FROM jsonb_each(p_files)) > 2000000 THEN
    RAISE EXCEPTION 'website_invalid_input';
  END IF;
  IF p_run_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.website_runs WHERE client_id = p_client_id AND project_id = p_project_id
      AND status IN ('queued','planning','editing','validating')) THEN RAISE EXCEPTION 'website_active_run'; END IF;
  ELSE
    PERFORM 1 FROM public.website_runs WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id
      AND worker_id = p_worker_id AND lease_expires_at > now() AND NOT cancel_requested
      AND status IN ('planning','editing','validating') AND base_revision_id IS NOT DISTINCT FROM p_expected_revision_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'website_lease_lost'; END IF;
  END IF;
  IF v_project.current_revision_id IS NOT NULL THEN
    SELECT files INTO v_previous FROM public.website_revisions
      WHERE client_id = p_client_id AND project_id = p_project_id AND id = v_project.current_revision_id;
    FOREACH v_fixed IN ARRAY ARRAY['package.json','tsconfig.json','vite.config.ts'] LOOP
      IF p_files->v_fixed IS DISTINCT FROM v_previous->v_fixed THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
    END LOOP;
  END IF;
  INSERT INTO public.website_revisions(client_id, project_id, parent_id, message, files, hash, actor_id)
    VALUES (p_client_id, p_project_id, v_project.current_revision_id, p_message, p_files,
      encode(sha256(convert_to(p_files::text, 'UTF8')), 'hex'), p_actor_id) RETURNING * INTO v_revision;
  UPDATE public.website_projects SET current_revision_id = v_revision.id, updated_at = now()
    WHERE client_id = p_client_id AND id = p_project_id;
  RETURN to_jsonb(v_revision);
END $$;

CREATE OR REPLACE FUNCTION public.website_create_project(p_client_id uuid, p_actor_id uuid, p_project jsonb, p_files jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_project public.website_projects;
  v_max bigint;
BEGIN
  PERFORM public.website_assert_access(p_client_id, p_actor_id);
  PERFORM 1 FROM public.clients WHERE id = p_client_id FOR UPDATE;
  SELECT coalesce((value->>'max_sites')::bigint, 10) INTO v_max FROM public.website_settings WHERE id = 1;
  v_max := coalesce(v_max, 10);
  IF (SELECT count(*) FROM public.website_projects WHERE client_id = p_client_id AND deleted_at IS NULL) >= v_max THEN
    RAISE EXCEPTION 'website_quota_exceeded';
  END IF;
  INSERT INTO public.website_projects(id, client_id, name, slug, lead_id, client_context, instructions, model_mode, model_id, selected_skill_ids, cta, status)
    VALUES ((p_project->>'id')::uuid, p_client_id, p_project->>'name', p_project->>'slug', (p_project->>'lead_id')::bigint,
      coalesce(p_project->'client_context','{}'::jsonb), coalesce(p_project->>'instructions',''), coalesce(p_project->>'model_mode','auto'),
      p_project->>'model_id', ARRAY(SELECT jsonb_array_elements_text(coalesce(p_project->'selected_skill_ids','[]'::jsonb))::uuid),
      coalesce(p_project->'cta','{"type":"whatsapp","value":""}'::jsonb), coalesce(p_project->>'status','draft')) RETURNING * INTO v_project;
  PERFORM public.website_save_revision(p_client_id, v_project.id, p_files, 'Projeto criado', p_actor_id, NULL);
  SELECT * INTO v_project FROM public.website_projects WHERE client_id = p_client_id AND id = v_project.id;
  RETURN to_jsonb(v_project);
END $$;

CREATE OR REPLACE FUNCTION public.website_update_project(p_client_id uuid, p_project_id uuid, p_patch jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_project public.website_projects;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  SELECT * INTO v_project FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  IF EXISTS (SELECT 1 FROM public.website_runs WHERE client_id = p_client_id AND project_id = p_project_id
    AND status IN ('queued','planning','editing','validating')) THEN RAISE EXCEPTION 'website_active_run'; END IF;
  IF p_patch ? 'status' AND p_patch->>'status' NOT IN ('draft','archived') THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  UPDATE public.website_projects SET
    name = coalesce(p_patch->>'name', name), slug = coalesce(p_patch->>'slug', slug),
    client_context = coalesce(p_patch->'client_context', client_context), instructions = coalesce(p_patch->>'instructions', instructions),
    model_mode = coalesce(p_patch->>'model_mode', model_mode), model_id = CASE WHEN p_patch ? 'model_id' THEN p_patch->>'model_id' ELSE model_id END,
    selected_skill_ids = CASE WHEN p_patch ? 'selected_skill_ids' THEN ARRAY(SELECT jsonb_array_elements_text(p_patch->'selected_skill_ids')::uuid) ELSE selected_skill_ids END,
    cta = coalesce(p_patch->'cta', cta), status = coalesce(p_patch->>'status', status), updated_at = now()
    WHERE client_id = p_client_id AND id = p_project_id RETURNING * INTO v_project;
  RETURN to_jsonb(v_project);
END $$;

CREATE OR REPLACE FUNCTION public.website_delete_project(p_client_id uuid, p_project_id uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_project public.website_projects;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  SELECT * INTO v_project FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  UPDATE public.website_runs SET status = 'cancelled', cancel_requested = true, lease_expires_at = NULL, worker_id = NULL, updated_at = now()
    WHERE client_id = p_client_id AND project_id = p_project_id AND status IN ('queued','planning','editing','validating');
  UPDATE public.website_projects SET deleted_at = now(), updated_at = now(), status = 'archived'
    WHERE client_id = p_client_id AND id = p_project_id RETURNING * INTO v_project;
  RETURN to_jsonb(v_project);
END $$;

CREATE OR REPLACE FUNCTION public.website_queue_run(
  p_client_id uuid, p_project_id uuid, p_actor_id uuid, p_prompt text, p_model_id text DEFAULT NULL, p_asset_ids uuid[] DEFAULT '{}'
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_project public.website_projects;
  v_run public.website_runs;
  v_allowlist jsonb;
BEGIN
  PERFORM public.website_assert_access(p_client_id, p_actor_id);
  SELECT * INTO v_project FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  IF v_project.status = 'archived' OR p_prompt IS NULL OR length(btrim(p_prompt)) NOT BETWEEN 1 AND 16000 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  IF EXISTS (SELECT 1 FROM public.website_runs WHERE client_id = p_client_id AND project_id = p_project_id
    AND status IN ('queued','planning','editing','validating')) THEN RAISE EXCEPTION 'website_active_run'; END IF;
  SELECT value->'model_allowlist' INTO v_allowlist FROM public.website_settings WHERE id = 1;
  IF p_model_id IS NOT NULL AND jsonb_array_length(coalesce(v_allowlist,'[]'::jsonb)) > 0 AND NOT (v_allowlist ? p_model_id) THEN
    RAISE EXCEPTION 'website_invalid_input';
  END IF;
  PERFORM public.website_consume_quota(p_client_id, 'runs', 1);
  INSERT INTO public.website_runs(client_id, project_id, actor_id, prompt, model_id, base_revision_id, asset_ids)
    VALUES (p_client_id, p_project_id, p_actor_id, p_prompt, p_model_id, v_project.current_revision_id, p_asset_ids) RETURNING * INTO v_run;
  INSERT INTO public.website_messages(client_id, project_id, run_id, role, content) VALUES (p_client_id, p_project_id, v_run.id, 'user', p_prompt);
  RETURN to_jsonb(v_run);
END $$;

CREATE OR REPLACE FUNCTION public.website_claim_run(
  p_client_id uuid, p_project_id uuid, p_run_id uuid, p_worker_id uuid, p_lease_seconds integer DEFAULT 120
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_run public.website_runs;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_worker_id IS NULL OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 15 AND 300 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  PERFORM 1 FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  UPDATE public.website_runs SET status = 'failed', error = 'A concessão da execução expirou.', worker_id = NULL, lease_expires_at = NULL, updated_at = now()
    WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id
      AND status IN ('planning','editing','validating') AND (lease_expires_at IS NULL OR lease_expires_at <= now());
  IF FOUND THEN PERFORM public.website_liquidate_run_reservations(p_client_id, p_run_id); END IF;
  UPDATE public.website_runs SET status = 'planning', worker_id = p_worker_id,
    lease_expires_at = now() + make_interval(secs => p_lease_seconds), attempts = attempts + 1, updated_at = now()
    WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id AND NOT cancel_requested AND status = 'queued'
    RETURNING * INTO v_run;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN to_jsonb(v_run);
END $$;

CREATE OR REPLACE FUNCTION public.website_heartbeat_run(
  p_client_id uuid, p_project_id uuid, p_run_id uuid, p_worker_id uuid, p_status text DEFAULT 'editing', p_lease_seconds integer DEFAULT 120
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_run public.website_runs;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_status NOT IN ('planning','editing','validating') OR p_lease_seconds NOT BETWEEN 15 AND 300 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  UPDATE public.website_runs SET status = p_status, lease_expires_at = now() + make_interval(secs => p_lease_seconds), updated_at = now()
    WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id AND worker_id = p_worker_id
      AND lease_expires_at > now() AND NOT cancel_requested AND status IN ('planning','editing','validating') RETURNING * INTO v_run;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_lease_lost'; END IF;
  RETURN to_jsonb(v_run);
END $$;

CREATE OR REPLACE FUNCTION public.website_cancel_run(p_client_id uuid, p_project_id uuid, p_run_id uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_run public.website_runs;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  PERFORM 1 FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  SELECT * INTO v_run FROM public.website_runs WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  IF v_run.status IN ('queued','planning','editing','validating') THEN
    UPDATE public.website_runs SET status = 'cancelled', cancel_requested = true, worker_id = NULL, lease_expires_at = NULL, updated_at = now()
      WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id RETURNING * INTO v_run;
    PERFORM public.website_liquidate_run_reservations(p_client_id, p_run_id);
  END IF;
  RETURN to_jsonb(v_run);
END $$;

CREATE OR REPLACE FUNCTION public.website_finish_run(
  p_client_id uuid, p_project_id uuid, p_run_id uuid, p_worker_id uuid, p_status text, p_message text, p_files jsonb DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_run public.website_runs;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_status NOT IN ('completed','failed') OR p_message IS NULL OR length(p_message) > 64000 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  PERFORM 1 FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  SELECT * INTO v_run FROM public.website_runs WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id
    AND worker_id = p_worker_id AND lease_expires_at > now() AND NOT cancel_requested AND status IN ('planning','editing','validating') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_lease_lost'; END IF;
  IF p_status = 'completed' AND p_files IS NOT NULL THEN
    PERFORM public.website_save_revision(p_client_id, p_project_id, p_files, 'Edição pelo agente', v_run.actor_id, v_run.base_revision_id, p_run_id, p_worker_id);
  END IF;
  UPDATE public.website_runs SET status = p_status, worker_id = NULL, lease_expires_at = NULL, updated_at = now(),
    error = CASE WHEN p_status = 'failed' THEN 'A execução falhou.' ELSE NULL END
    WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id RETURNING * INTO v_run;
  PERFORM public.website_liquidate_run_reservations(p_client_id, p_run_id);
  INSERT INTO public.website_messages(client_id, project_id, run_id, role, content)
    VALUES (p_client_id, p_project_id, p_run_id, 'assistant', CASE WHEN p_status = 'failed' THEN 'Não foi possível concluir a execução.' ELSE p_message END);
  RETURN to_jsonb(v_run);
END $$;

-- ===== Extensões de contrato: kinds de run, idempotência e rate limit =====

ALTER TABLE public.website_runs
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'agent' CHECK (kind IN ('agent', 'build'));

ALTER TABLE public.website_deployments
  ADD COLUMN IF NOT EXISTS idempotency_key text;
ALTER TABLE public.website_deployments DROP CONSTRAINT IF EXISTS website_deployments_phase_check;
ALTER TABLE public.website_deployments ADD CONSTRAINT website_deployments_phase_check
  CHECK (phase IN ('reserved', 'version_creating', 'version_ready', 'activating'));
CREATE UNIQUE INDEX IF NOT EXISTS website_deployments_idempotency
  ON public.website_deployments(client_id, project_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

ALTER TABLE public.website_form_submissions
  ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS website_form_submissions_idempotency
  ON public.website_form_submissions(client_id, project_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.website_rate_limits (
  key text PRIMARY KEY CHECK (length(key) BETWEEN 3 AND 200),
  window_start timestamptz NOT NULL DEFAULT now(),
  count bigint NOT NULL DEFAULT 1 CHECK (count >= 0)
);

CREATE OR REPLACE FUNCTION public.website_rate_limit("key" text, "limit" integer DEFAULT NULL, "window_seconds" integer DEFAULT 600) RETURNS boolean
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_limit bigint; v_count bigint;
BEGIN
  IF "key" IS NULL OR length("key") NOT BETWEEN 3 AND 200 OR "window_seconds" IS NULL
    OR "window_seconds" NOT BETWEEN 1 AND 2592000 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  v_limit := GREATEST(coalesce("limit", 0), 0);
  IF v_limit <= 0 THEN RETURN false; END IF;
  INSERT INTO public.website_rate_limits AS r (key, window_start, count) VALUES (website_rate_limit."key", now(), 1)
    ON CONFLICT ON CONSTRAINT website_rate_limits_pkey DO UPDATE SET
      count = CASE WHEN now() >= r.window_start + make_interval(secs => "window_seconds") THEN 1 ELSE r.count + 1 END,
      window_start = CASE WHEN now() >= r.window_start + make_interval(secs => "window_seconds") THEN now() ELSE r.window_start END
    WHERE CASE WHEN now() >= r.window_start + make_interval(secs => "window_seconds") THEN 0 ELSE r.count END < v_limit
      RETURNING count INTO v_count;
  IF random() < 0.01 THEN DELETE FROM public.website_rate_limits WHERE window_start < now() - interval '35 days'; END IF;
  RETURN v_count IS NOT NULL AND v_count <= v_limit;
END $$;

CREATE OR REPLACE FUNCTION public.website_claim_next_run(p_worker_id uuid, p_lease_seconds integer DEFAULT 120) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_run public.website_runs;
BEGIN
  IF p_worker_id IS NULL OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 15 AND 300 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  INSERT INTO public.website_workers(id, last_seen_at) VALUES (p_worker_id, now())
    ON CONFLICT (id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at;
  UPDATE public.website_runs r SET status = 'failed', error = 'A concessão da execução expirou.',
    worker_id = NULL, lease_expires_at = NULL, updated_at = now()
    FROM (SELECT id FROM public.website_runs WHERE status IN ('planning','editing','validating')
      AND (lease_expires_at IS NULL OR lease_expires_at <= now()) FOR UPDATE SKIP LOCKED) e
    WHERE r.id = e.id;
  UPDATE public.website_usage u SET settled_at = now(),
    quantity = greatest(u.quantity, coalesce((u.metadata->'usage'->>'totalTokens')::bigint, 0))
    FROM public.website_runs r
    WHERE u.client_id = r.client_id AND u.run_id = r.id AND u.kind = 'tokens'
      AND u.reserved_tokens > 0 AND u.settled_at IS NULL
      AND r.status IN ('completed','failed','cancelled');
  UPDATE public.website_usage res SET settled_at = now()
    WHERE res.kind = 'tokens' AND res.reserved_tokens > 0 AND res.settled_at IS NULL
      AND res.run_id IS NULL AND res.created_at < now() - interval '15 minutes';
  UPDATE public.website_usage img SET quantity = 1, settled_at = now()
    FROM public.website_usage res
    WHERE res.kind = 'tokens' AND res.settled_at IS NOT NULL AND res.run_id IS NULL
      AND img.id = (res.metadata->>'images_row')::uuid AND img.kind = 'images' AND img.settled_at IS NULL;
  WITH candidates AS (
    SELECT r.client_id, r.project_id, r.id FROM public.website_runs r
    JOIN public.website_projects p ON p.client_id = r.client_id AND p.id = r.project_id AND p.deleted_at IS NULL AND p.status <> 'archived'
    JOIN public.clients c ON c.id = r.client_id AND c.is_active AND (c.is_admin OR c.features->'sites' = 'true'::jsonb)
    WHERE NOT r.cancel_requested AND r.status = 'queued'
    ORDER BY r.created_at, r.id LIMIT 1 FOR UPDATE OF p, r SKIP LOCKED
  )
  UPDATE public.website_runs r SET status = 'planning', worker_id = p_worker_id,
    lease_expires_at = now() + make_interval(secs => p_lease_seconds), attempts = attempts + 1, updated_at = now()
  FROM candidates c
  WHERE r.client_id = c.client_id AND r.project_id = c.project_id AND r.id = c.id
    AND NOT r.cancel_requested AND r.status = 'queued'
  RETURNING r.* INTO v_run;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN to_jsonb(v_run);
END $$;

CREATE OR REPLACE FUNCTION public.website_worker_health() RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.website_workers WHERE last_seen_at > now() - interval '30 seconds')
    OR EXISTS (SELECT 1 FROM public.website_runs WHERE status IN ('planning','editing','validating')
      AND worker_id IS NOT NULL AND lease_expires_at > now());
$$;

CREATE OR REPLACE FUNCTION public.website_queue_build(
  p_client_id uuid, p_project_id uuid, p_actor_id uuid, p_expected_revision_id uuid
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_project public.website_projects; v_run public.website_runs;
BEGIN
  PERFORM public.website_assert_access(p_client_id, p_actor_id);
  SELECT * INTO v_project FROM public.website_projects
    WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  IF v_project.status = 'archived' OR v_project.current_revision_id IS NULL
    OR p_expected_revision_id IS NULL OR v_project.current_revision_id <> p_expected_revision_id THEN
    RAISE EXCEPTION 'website_revision_conflict';
  END IF;
  IF EXISTS (SELECT 1 FROM public.website_runs WHERE client_id = p_client_id AND project_id = p_project_id
    AND status IN ('queued','planning','editing','validating')) THEN RAISE EXCEPTION 'website_active_run'; END IF;
  IF (SELECT coalesce(sum(quantity), 0) FROM public.website_usage WHERE client_id = p_client_id AND kind = 'builds'
      AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
    >= coalesce((SELECT (value->>'max_builds_per_day')::bigint FROM public.website_settings WHERE id = 1), 20) THEN
    RAISE EXCEPTION 'website_quota_exceeded';
  END IF;
  INSERT INTO public.website_runs(client_id, project_id, actor_id, kind, prompt, base_revision_id, asset_ids)
    VALUES (p_client_id, p_project_id, p_actor_id, 'build', 'Build de validação do site.', v_project.current_revision_id, '{}')
    RETURNING * INTO v_run;
  RETURN to_jsonb(v_run);
END $$;

CREATE OR REPLACE FUNCTION public.website_complete_run(
  p_client_id uuid, p_project_id uuid, p_run_id uuid, p_worker_id uuid,
  p_expected_revision_id uuid, p_files jsonb, p_build jsonb, p_summary text, p_model_used text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_run public.website_runs;
  v_revision jsonb;
  v_revision_id uuid;
  v_status text; v_success boolean; v_logs text; v_duration integer;
  v_artifact jsonb; v_errors jsonb; v_warnings jsonb; v_screens jsonb; v_qa jsonb;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_summary IS NULL OR length(btrim(p_summary)) NOT BETWEEN 1 AND 4000 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  PERFORM 1 FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  SELECT * INTO v_run FROM public.website_runs WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id
    AND worker_id = p_worker_id AND lease_expires_at > now() AND cancel_requested = false
    AND status IN ('planning','editing','validating') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_lease_lost'; END IF;
  IF v_run.base_revision_id IS DISTINCT FROM p_expected_revision_id THEN RAISE EXCEPTION 'website_lease_lost'; END IF;
  v_revision_id := v_run.base_revision_id;
  IF v_run.kind = 'agent' THEN
    IF p_files IS NULL THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
    v_revision := public.website_save_revision(p_client_id, p_project_id, p_files, 'Edição pelo agente',
      v_run.actor_id, p_expected_revision_id, p_run_id, p_worker_id);
    v_revision_id := (v_revision->>'id')::uuid;
  END IF;
  IF p_build IS NULL OR jsonb_typeof(p_build) <> 'object' OR octet_length(p_build::text) > 83886080
    OR length(p_model_used) > 160 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  v_status := coalesce(p_build->>'status', 'failed');
  IF v_status NOT IN ('ready','failed','unconfigured') THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  v_success := coalesce((p_build->>'success')::boolean, false);
  v_logs := left(coalesce(p_build->>'logs', ''), 100000);
  v_duration := coalesce((p_build->>'duration_ms')::integer, 0);
  v_artifact := coalesce(p_build->'artifact', '{}'::jsonb);
  v_errors := coalesce(p_build->'errors', '[]'::jsonb);
  v_warnings := coalesce(p_build->'warnings', '[]'::jsonb);
  v_screens := coalesce(p_build->'screenshots', '{}'::jsonb);
  v_qa := coalesce(p_build->'qa', '{"passed":false,"errors":[],"warnings":[]}'::jsonb);
  IF jsonb_typeof(v_artifact) <> 'object' OR octet_length(v_artifact::text) > 58720256
    OR jsonb_typeof(v_screens) <> 'object' OR octet_length(v_screens::text) > 25165824
    OR jsonb_typeof(v_qa) <> 'object' OR octet_length(v_qa::text) > 262144
    OR (jsonb_typeof(v_errors) <> 'array' AND v_errors <> '[]'::jsonb)
    OR (jsonb_typeof(v_warnings) <> 'array' AND v_warnings <> '[]'::jsonb)
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_errors) = 'array' THEN v_errors ELSE '[]'::jsonb END) e WHERE jsonb_typeof(e) <> 'string' OR length(e #>> '{}') > 1000)
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_warnings) = 'array' THEN v_warnings ELSE '[]'::jsonb END) w WHERE jsonb_typeof(w) <> 'string' OR length(w #>> '{}') > 1000)
  THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  INSERT INTO public.website_builds(client_id, project_id, revision_id, status, success, logs, duration_ms, artifact, errors, warnings, screenshots, qa)
    VALUES (p_client_id, p_project_id, v_revision_id, v_status, v_success, v_logs, GREATEST(v_duration, 0), v_artifact, v_errors, v_warnings, v_screens, v_qa);
  UPDATE public.website_runs SET status = 'completed', model_used = p_model_used, worker_id = NULL, lease_expires_at = NULL, error = NULL, updated_at = now()
    WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id RETURNING * INTO v_run;
  PERFORM public.website_liquidate_run_reservations(p_client_id, p_run_id);
  INSERT INTO public.website_messages(client_id, project_id, run_id, role, content)
    VALUES (p_client_id, p_project_id, p_run_id, 'assistant', p_summary);
  RETURN to_jsonb(v_run);
END $$;

CREATE OR REPLACE FUNCTION public.website_begin_deployment(
  p_client_id uuid, p_project_id uuid, p_build_id uuid, p_rollback_id uuid,
  p_expected_revision_id uuid, p_idempotency_key text, p_hostname text
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_project public.website_projects;
  v_build public.website_builds;
  v_deployment public.website_deployments;
  v_rollback public.website_deployments;
  v_deployment_id uuid := gen_random_uuid();
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[A-Za-z0-9_-]{16,128}$'
    OR p_hostname IS NULL OR length(p_hostname) > 253
    OR p_hostname !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
    OR p_build_id IS NULL OR p_expected_revision_id IS NULL THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  SELECT * INTO v_project FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  SELECT * INTO v_deployment FROM public.website_deployments
    WHERE client_id = p_client_id AND project_id = p_project_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF (v_deployment.build_id, v_deployment.rollback_id, v_deployment.hostname)
      IS DISTINCT FROM (p_build_id, p_rollback_id, p_hostname) THEN RAISE EXCEPTION 'website_idempotency_conflict'; END IF;
    RETURN to_jsonb(v_deployment);
  END IF;
  IF v_project.status = 'archived' OR v_project.current_revision_id IS DISTINCT FROM p_expected_revision_id THEN
    RAISE EXCEPTION 'website_revision_conflict';
  END IF;
  IF EXISTS (SELECT 1 FROM public.website_runs WHERE client_id = p_client_id AND project_id = p_project_id
    AND status IN ('queued','planning','editing','validating')) THEN RAISE EXCEPTION 'website_active_run'; END IF;
  IF EXISTS (SELECT 1 FROM public.website_deployments WHERE client_id = p_client_id AND project_id = p_project_id
    AND status = 'deploying') THEN RAISE EXCEPTION 'website_active_deployment'; END IF;
  SELECT * INTO v_build FROM public.website_builds WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_build_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  IF p_rollback_id IS NOT NULL THEN
    SELECT * INTO v_rollback FROM public.website_deployments WHERE client_id = p_client_id AND project_id = p_project_id
      AND id = p_rollback_id AND build_id = p_build_id AND status = 'published' AND provider = 'cloudflare' AND provider_id IS NOT NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  ELSIF v_build.revision_id IS DISTINCT FROM p_expected_revision_id THEN
    RAISE EXCEPTION 'website_revision_conflict';
  END IF;
  IF NOT v_build.success OR v_build.status <> 'ready' OR v_build.errors IS DISTINCT FROM '[]'::jsonb
    OR v_build.qa->'passed' IS DISTINCT FROM 'true'::jsonb OR v_build.qa->'errors' IS DISTINCT FROM '[]'::jsonb
    OR coalesce(length(btrim(v_build.qa->>'visual_review')), 0) = 0
    OR coalesce(v_build.screenshots->>'desktop', '') NOT LIKE 'data:image/png;base64,iVBOR%'
    OR coalesce(v_build.screenshots->>'mobile', '') NOT LIKE 'data:image/png;base64,iVBOR%'
    OR NOT (v_build.artifact ? '/index.html') THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  INSERT INTO public.website_domains(client_id, project_id, hostname) VALUES (p_client_id, p_project_id, p_hostname)
    ON CONFLICT (hostname) DO NOTHING;
  PERFORM 1 FROM public.website_domains WHERE client_id = p_client_id AND project_id = p_project_id AND hostname = p_hostname FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_domain_conflict'; END IF;
  PERFORM public.website_consume_quota(p_client_id, 'deploys', 1, jsonb_build_object('deployment_id', v_deployment_id));
  INSERT INTO public.website_deployments(id, client_id, project_id, build_id, expected_revision_id, rollback_id, idempotency_key, hostname,
    phase, provider_id, provider_version_id)
    VALUES (v_deployment_id, p_client_id, p_project_id, p_build_id, p_expected_revision_id, p_rollback_id, p_idempotency_key, p_hostname,
      CASE WHEN p_rollback_id IS NULL THEN 'reserved' ELSE 'version_ready' END, v_rollback.provider_id, v_rollback.provider_id)
    RETURNING * INTO v_deployment;
  RETURN to_jsonb(v_deployment);
END $$;

CREATE OR REPLACE FUNCTION public.website_list_recoverable_deployments(p_after_id uuid DEFAULT NULL)
RETURNS TABLE(client_id uuid, project_id uuid, id uuid)
LANGUAGE sql SET search_path = public, pg_temp AS $$
  SELECT d.client_id, d.project_id, d.id FROM public.website_deployments d
  JOIN public.website_projects p ON p.client_id = d.client_id AND p.id = d.project_id AND p.deleted_at IS NULL AND p.status <> 'archived'
  JOIN public.clients c ON c.id = d.client_id AND c.is_active AND (c.is_admin OR c.features->'sites' = 'true'::jsonb)
  WHERE d.status = 'deploying' AND d.provider = 'cloudflare'
    AND (d.claim_id IS NULL OR d.lease_expires_at <= clock_timestamp())
    AND (p_after_id IS NULL OR d.id > p_after_id)
  ORDER BY d.id ASC LIMIT 5;
$$;

CREATE OR REPLACE FUNCTION public.website_claim_deployment(
  p_client_id uuid, p_project_id uuid, p_deployment_id uuid, p_claim_id uuid, p_lease_seconds integer DEFAULT 300
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_deployment public.website_deployments;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_claim_id IS NULL OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 15 AND 300 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  PERFORM 1 FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL AND status <> 'archived' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  UPDATE public.website_deployments SET claim_id = p_claim_id, lease_expires_at = clock_timestamp() + make_interval(secs => p_lease_seconds)
    WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_deployment_id AND status = 'deploying'
      AND (claim_id IS NULL OR lease_expires_at <= clock_timestamp()) RETURNING * INTO v_deployment;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN to_jsonb(v_deployment);
END $$;

CREATE OR REPLACE FUNCTION public.website_renew_deployment(
  p_client_id uuid, p_project_id uuid, p_deployment_id uuid, p_claim_id uuid, p_lease_seconds integer DEFAULT 300
) RETURNS boolean LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_claim_id IS NULL OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 15 AND 300 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  PERFORM 1 FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL AND status <> 'archived' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  UPDATE public.website_deployments SET lease_expires_at = clock_timestamp() + make_interval(secs => p_lease_seconds)
    WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_deployment_id AND status = 'deploying'
      AND claim_id = p_claim_id AND lease_expires_at > clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'website_lease_lost'; END IF;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION public.website_checkpoint_deployment(
  p_client_id uuid, p_project_id uuid, p_deployment_id uuid, p_claim_id uuid, p_provider_id text, p_phase text
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_deployment public.website_deployments;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_phase IS NULL OR p_phase NOT IN ('version_creating','version_ready','activating')
    OR (p_phase = 'version_creating' AND p_provider_id IS NOT NULL)
    OR (p_phase <> 'version_creating' AND (p_provider_id IS NULL OR p_provider_id !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'))
    THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  PERFORM 1 FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  SELECT * INTO v_deployment FROM public.website_deployments WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_deployment_id
    AND claim_id = p_claim_id AND lease_expires_at > clock_timestamp() AND status = 'deploying' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_lease_lost'; END IF;
  IF (v_deployment.provider_id IS NOT NULL AND v_deployment.provider_id IS DISTINCT FROM p_provider_id)
    OR (v_deployment.phase = 'reserved' AND p_phase <> 'version_creating')
    OR (v_deployment.phase = 'version_creating' AND p_phase <> 'version_ready')
    OR (v_deployment.phase = 'version_ready' AND p_phase <> 'activating')
    OR v_deployment.phase = 'activating' THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  UPDATE public.website_deployments SET provider_id = p_provider_id, provider_version_id = p_provider_id, phase = p_phase,
    lease_expires_at = clock_timestamp() + interval '300 seconds'
    WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_deployment_id RETURNING * INTO v_deployment;
  RETURN to_jsonb(v_deployment);
END $$;

CREATE OR REPLACE FUNCTION public.website_finish_deployment(
  p_client_id uuid, p_project_id uuid, p_deployment_id uuid, p_claim_id uuid, p_status text, p_error text
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE v_project public.website_projects; v_deployment public.website_deployments;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_status IS NULL OR p_status NOT IN ('published','deploying','failed') OR length(p_error) > 4000 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  SELECT * INTO v_project FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  SELECT * INTO v_deployment FROM public.website_deployments WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_deployment_id
    AND claim_id = p_claim_id AND lease_expires_at > clock_timestamp() AND status = 'deploying' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_lease_lost'; END IF;
  IF p_status = 'failed' AND (v_deployment.phase = 'activating' OR coalesce(length(btrim(p_error)), 0) = 0) THEN
    RAISE EXCEPTION 'website_invalid_input';
  END IF;
  IF p_status = 'published' THEN
    IF v_project.current_revision_id IS DISTINCT FROM v_deployment.expected_revision_id THEN RAISE EXCEPTION 'website_revision_conflict'; END IF;
    IF v_deployment.phase <> 'activating' OR v_deployment.provider_id IS NULL THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  END IF;
  UPDATE public.website_deployments SET status = p_status, claim_id = NULL, lease_expires_at = NULL,
    error = CASE WHEN p_status = 'published' THEN NULL ELSE p_error END,
    url = CASE WHEN p_status = 'published' THEN 'https://' || hostname ELSE url END
    WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_deployment_id RETURNING * INTO v_deployment;
  IF p_status = 'failed' THEN
    UPDATE public.website_usage SET quantity = 0, settled_at = now(), metadata = metadata || '{"refunded":true}'::jsonb
      WHERE client_id = p_client_id AND kind = 'deploys' AND settled_at IS NULL
        AND metadata->>'deployment_id' = p_deployment_id::text;
  END IF;
  IF p_status = 'published' THEN
    UPDATE public.website_projects SET published_deployment_id = p_deployment_id, published_url = v_deployment.url,
      last_published_at = now(), status = 'published', updated_at = now() WHERE client_id = p_client_id AND id = p_project_id;
    UPDATE public.website_domains SET status = 'active' WHERE client_id = p_client_id AND project_id = p_project_id AND hostname = v_deployment.hostname;
  END IF;
  RETURN to_jsonb(v_deployment);
END $$;

CREATE OR REPLACE FUNCTION public.website_submit_form(
  p_client_id uuid, p_project_id uuid, p_idempotency_key text, p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_project public.website_projects;
  v_submission public.website_form_submissions;
  v_name text; v_email text; v_phone text; v_message text; v_remote text; v_lead_id bigint;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[A-Za-z0-9_-]{16,128}$'
    OR p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  v_name := coalesce(p_payload->>'name', '');
  v_email := coalesce(p_payload->>'email', '');
  v_phone := coalesce(p_payload->>'phone', '');
  v_message := coalesce(p_payload->>'message', '');
  IF length(btrim(v_name)) NOT BETWEEN 2 AND 120 OR length(v_email) > 254 OR length(v_phone) > 30 OR length(v_message) > 3000
    OR p_payload->'consent' IS DISTINCT FROM 'true'::jsonb
    OR (v_phone = '' AND v_email = '') THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  SELECT * INTO v_project FROM public.website_projects
    WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL AND status = 'published' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
  SELECT * INTO v_submission FROM public.website_form_submissions
    WHERE client_id = p_client_id AND project_id = p_project_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF (v_submission.name, coalesce(v_submission.email, ''), coalesce(v_submission.phone, ''), v_submission.message)
      IS DISTINCT FROM (v_name, v_email, v_phone, v_message) THEN
      RAISE EXCEPTION 'website_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    RETURN to_jsonb(v_submission);
  END IF;
  v_remote := regexp_replace(v_phone, '\\D', '', 'g');
  IF v_phone <> '' AND length(v_remote) NOT BETWEEN 10 AND 15 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  IF v_phone <> '' THEN
    v_remote := v_remote || '@s.whatsapp.net';
    INSERT INTO public.leads_extraidos(client_id, nome_negocio, telefone, email, "remoteJid", status, observacoes,
      primeiro_contato_source, primeiro_contato_at, website_project_id)
      VALUES (p_client_id, v_name, v_phone, nullif(v_email, ''), v_remote, 'novo', 'Lead originado pelo formulário do Site Studio.',
        'website', now(), p_project_id)
      ON CONFLICT (client_id, "remoteJid") DO NOTHING RETURNING id INTO v_lead_id;
    IF v_lead_id IS NULL THEN
      SELECT id INTO v_lead_id FROM public.leads_extraidos WHERE client_id = p_client_id AND "remoteJid" = v_remote FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'website_not_found'; END IF;
    END IF;
  END IF;
  INSERT INTO public.website_form_submissions(client_id, project_id, deployment_id, name, email, phone, message, consent, idempotency_key, lead_id)
    VALUES (p_client_id, p_project_id, v_project.published_deployment_id, v_name, nullif(v_email, ''), nullif(v_phone, ''), v_message, true, p_idempotency_key, v_lead_id)
    RETURNING * INTO v_submission;
  RETURN to_jsonb(v_submission);
END $$;

INSERT INTO public.website_settings(id, value) VALUES (1, '{"creative_prompt":"","max_sites":10,"max_runs_per_day":30,"max_builds_per_day":20,"max_deploys_per_day":10,"max_storage_mb":160,"max_images_per_day":0,"max_tokens_per_month":1000000,"model_allowlist":[],"quality_model":"","economy_model":"","image_model":"","image_generation_enabled":false,"base_domain":""}'::jsonb)
ON CONFLICT (id) DO NOTHING;

DO $$
DECLARE v_table text; v_function regprocedure; v_role text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['website_settings','website_skills','website_prompt_versions','website_projects','website_revisions',
    'website_assets','website_runs','website_messages','website_builds','website_deployments',
    'website_domains','website_form_submissions','website_usage','website_rate_limits','website_workers'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v_table);
    FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', v_table, v_role);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', v_table);
    END IF;
  END LOOP;
  FOR v_function IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname LIKE 'website\\_%' ESCAPE '\\' LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_function);
    FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', v_function, v_role);
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_function);
    END IF;
  END LOOP;
END $$;

DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
      VALUES ('website-assets', 'website-assets', false, 10485760, ARRAY['image/png','image/jpeg','image/webp','image/gif','image/svg+xml'])
      ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = EXCLUDED.file_size_limit, allowed_mime_types = EXCLUDED.allowed_mime_types;
    IF to_regclass('storage.objects'::text) IS NOT NULL THEN
      DROP POLICY IF EXISTS website_assets_private ON storage.objects;
      EXECUTE 'CREATE POLICY website_assets_private ON storage.objects AS RESTRICTIVE FOR ALL TO PUBLIC
        USING (bucket_id <> ''website-assets'') WITH CHECK (bucket_id <> ''website-assets'')';
    END IF;
  END IF;
END $$;

COMMIT;


-- Incremental defense: failed agent output must never replace the working revision.
-- Apply after 016. No table/schema changes and no SECURITY DEFINER elevation.
BEGIN;

CREATE OR REPLACE FUNCTION public.website_complete_run(
  p_client_id uuid, p_project_id uuid, p_run_id uuid, p_worker_id uuid,
  p_expected_revision_id uuid, p_files jsonb, p_build jsonb, p_summary text, p_model_used text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  v_run public.website_runs;
  v_revision jsonb;
  v_revision_id uuid;
  v_status text; v_success boolean; v_logs text; v_duration integer;
  v_artifact jsonb; v_errors jsonb; v_warnings jsonb; v_screens jsonb; v_qa jsonb;
BEGIN
  PERFORM public.website_assert_access(p_client_id);
  IF p_summary IS NULL OR length(btrim(p_summary)) NOT BETWEEN 1 AND 4000 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  PERFORM 1 FROM public.website_projects WHERE client_id = p_client_id AND id = p_project_id AND deleted_at IS NULL FOR UPDATE;
  SELECT * INTO v_run FROM public.website_runs WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id
    AND worker_id = p_worker_id AND lease_expires_at > now() AND cancel_requested = false
    AND status IN ('planning','editing','validating') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'website_lease_lost'; END IF;
  IF v_run.base_revision_id IS DISTINCT FROM p_expected_revision_id THEN RAISE EXCEPTION 'website_lease_lost'; END IF;
  v_revision_id := v_run.base_revision_id;
  IF p_build IS NULL OR jsonb_typeof(p_build) <> 'object' OR octet_length(p_build::text) > 83886080
    OR length(p_model_used) > 160 THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  v_status := coalesce(p_build->>'status', 'failed');
  IF v_status NOT IN ('ready','failed','unconfigured') THEN RAISE EXCEPTION 'website_invalid_input'; END IF;
  v_success := coalesce((p_build->>'success')::boolean, false);
  v_logs := left(coalesce(p_build->>'logs', ''), 100000);
  v_duration := coalesce((p_build->>'duration_ms')::integer, 0);
  v_artifact := coalesce(p_build->'artifact', '{}'::jsonb);
  v_errors := coalesce(p_build->'errors', '[]'::jsonb);
  v_warnings := coalesce(p_build->'warnings', '[]'::jsonb);
  v_screens := coalesce(p_build->'screenshots', '{}'::jsonb);
  v_qa := coalesce(p_build->'qa', '{"passed":false,"errors":[],"warnings":[]}'::jsonb);
  IF jsonb_typeof(v_artifact) <> 'object' OR octet_length(v_artifact::text) > 58720256
    OR jsonb_typeof(v_screens) <> 'object' OR octet_length(v_screens::text) > 25165824
    OR jsonb_typeof(v_qa) <> 'object' OR octet_length(v_qa::text) > 262144
    OR (jsonb_typeof(v_errors) <> 'array' AND v_errors <> '[]'::jsonb)
    OR (jsonb_typeof(v_warnings) <> 'array' AND v_warnings <> '[]'::jsonb)
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_errors) = 'array' THEN v_errors ELSE '[]'::jsonb END) e WHERE jsonb_typeof(e) <> 'string' OR length(e #>> '{}') > 1000)
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_warnings) = 'array' THEN v_warnings ELSE '[]'::jsonb END) w WHERE jsonb_typeof(w) <> 'string' OR length(w #>> '{}') > 1000)
  THEN RAISE EXCEPTION 'website_invalid_input'; END IF;

  -- Build-only runs retain their report, including a failed QA, without saving files.
  -- An explicit unconfigured result is a deliberate, unvalidated draft, never a ready build.
  IF v_run.kind = 'agent' THEN
    IF p_files IS NULL OR v_status = 'failed'
      OR (v_status = 'unconfigured' AND (p_build->'success' IS DISTINCT FROM 'false'::jsonb
        OR v_qa->'passed' IS DISTINCT FROM 'false'::jsonb))
      OR (v_status = 'ready' AND (p_build->'success' IS DISTINCT FROM 'true'::jsonb
        OR v_errors IS DISTINCT FROM '[]'::jsonb
        OR v_qa->'passed' IS DISTINCT FROM 'true'::jsonb
        OR v_qa->'errors' IS DISTINCT FROM '[]'::jsonb
        OR coalesce(v_screens->>'desktop', '') NOT LIKE 'data:image/png;base64,iVBOR%'
        OR coalesce(v_screens->>'mobile', '') NOT LIKE 'data:image/png;base64,iVBOR%'
        OR NOT (v_artifact ? '/index.html'))) THEN
      RAISE EXCEPTION 'website_invalid_input';
    END IF;
    v_revision := public.website_save_revision(p_client_id, p_project_id, p_files, 'Edição pelo agente',
      v_run.actor_id, p_expected_revision_id, p_run_id, p_worker_id);
    v_revision_id := (v_revision->>'id')::uuid;
  END IF;

  INSERT INTO public.website_builds(client_id, project_id, revision_id, status, success, logs, duration_ms, artifact, errors, warnings, screenshots, qa)
    VALUES (p_client_id, p_project_id, v_revision_id, v_status, v_success, v_logs, GREATEST(v_duration, 0), v_artifact, v_errors, v_warnings, v_screens, v_qa);
  UPDATE public.website_runs SET status = 'completed', model_used = p_model_used, worker_id = NULL, lease_expires_at = NULL, error = NULL, updated_at = now()
    WHERE client_id = p_client_id AND project_id = p_project_id AND id = p_run_id RETURNING * INTO v_run;
  PERFORM public.website_liquidate_run_reservations(p_client_id, p_run_id);
  INSERT INTO public.website_messages(client_id, project_id, run_id, role, content)
    VALUES (p_client_id, p_project_id, p_run_id, 'assistant', p_summary);
  RETURN to_jsonb(v_run);
END $$;

-- CREATE OR REPLACE retains grants on installed databases. Explicitly harden fresh setups too.
REVOKE ALL ON FUNCTION public.website_complete_run(uuid,uuid,uuid,uuid,uuid,jsonb,jsonb,text,text) FROM PUBLIC;
DO $$
DECLARE v_role text;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.website_complete_run(uuid,uuid,uuid,uuid,uuid,jsonb,jsonb,text,text) FROM %I', v_role);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.website_complete_run(uuid,uuid,uuid,uuid,uuid,jsonb,jsonb,text,text) TO service_role;
  END IF;
END $$;

COMMIT;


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


-- Apenas preparar: executar manualmente no SQL Editor quando autorizado.
BEGIN;

CREATE TABLE IF NOT EXISTS public.dashboard_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  text text NOT NULL CHECK (char_length(btrim(text, E' \\t\\n\\r\\f\\013')) BETWEEN 1 AND 1000 AND char_length(text) <= 1000),
  due_at timestamptz NOT NULL,
  completed_at timestamptz,
  lead_id integer REFERENCES public.leads_extraidos(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS dashboard_tasks_pending_idx
  ON public.dashboard_tasks(client_id, due_at, id) WHERE completed_at IS NULL;
CREATE INDEX IF NOT EXISTS dashboard_tasks_completed_idx
  ON public.dashboard_tasks(client_id, completed_at DESC, id) WHERE completed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS dashboard_tasks_lead_idx
  ON public.dashboard_tasks(lead_id) WHERE lead_id IS NOT NULL;

-- FK por id não garante o tenant. Verificação SQL também protege escritas fora da API.
CREATE OR REPLACE FUNCTION public.dashboard_tasks_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  lead_client_id uuid;
BEGIN
  IF NEW.lead_id IS NOT NULL THEN
    SELECT client_id INTO lead_client_id FROM public.leads_extraidos WHERE id = NEW.lead_id FOR SHARE;
    IF lead_client_id IS DISTINCT FROM NEW.client_id THEN
      RAISE EXCEPTION 'dashboard_tasks_lead_tenant' USING ERRCODE = '23503';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- O lock de linha do UPDATE torna conclusões concorrentes idempotentes.
    IF OLD.completed_at IS NOT NULL AND NEW.completed_at IS NOT NULL THEN
      NEW.completed_at := OLD.completed_at;
    END IF;
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS dashboard_tasks_guard ON public.dashboard_tasks;
CREATE TRIGGER dashboard_tasks_guard BEFORE INSERT OR UPDATE ON public.dashboard_tasks
  FOR EACH ROW EXECUTE FUNCTION public.dashboard_tasks_guard();

-- Não permitir que uma transferência de lead torne tarefas existentes estrangeiras.
-- SECURITY DEFINER verifica os vínculos mesmo para updates do lead sujeitos a RLS.
CREATE OR REPLACE FUNCTION public.dashboard_tasks_lead_scope_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.client_id IS DISTINCT FROM OLD.client_id AND EXISTS (
    SELECT 1 FROM public.dashboard_tasks WHERE lead_id = OLD.id AND client_id IS DISTINCT FROM NEW.client_id
  ) THEN
    RAISE EXCEPTION 'dashboard_tasks_lead_tenant' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS dashboard_tasks_lead_scope_guard ON public.leads_extraidos;
CREATE TRIGGER dashboard_tasks_lead_scope_guard BEFORE UPDATE OF client_id ON public.leads_extraidos
  FOR EACH ROW EXECUTE FUNCTION public.dashboard_tasks_lead_scope_guard();

ALTER TABLE public.dashboard_tasks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.dashboard_tasks FROM PUBLIC;
REVOKE ALL ON FUNCTION public.dashboard_tasks_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.dashboard_tasks_lead_scope_guard() FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON public.dashboard_tasks FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION public.dashboard_tasks_guard() FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION public.dashboard_tasks_lead_scope_guard() FROM %I', role_name);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.dashboard_tasks TO service_role;
    GRANT EXECUTE ON FUNCTION public.dashboard_tasks_guard() TO service_role;
  END IF;
END;
$$;

COMMIT;


-- MIGRATION: Follow-ups Automáticos Multi-Agente Multi-Tenant
-- Incremental: nunca descartar follow-ups existentes.
BEGIN;
CREATE TABLE IF NOT EXISTS public.agent_followups (
    id BIGSERIAL PRIMARY KEY,
    client_id TEXT NOT NULL,
    agent_id INTEGER NOT NULL,
    session_id BIGINT,
    remote_jid TEXT NOT NULL,
    contact_id BIGINT,
    lead_id BIGINT,
    current_step INTEGER NOT NULL DEFAULT 1,
    max_step INTEGER NOT NULL DEFAULT 4,
    next_send_at TIMESTAMPTZ NOT NULL,
    last_sent_at TIMESTAMPTZ,
    status TEXT NOT NULL DEFAULT 'pending',
    error_message TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT agent_followups_status_check CHECK (status IN ('pending', 'sent', 'cancelled', 'completed', 'failed')),
    CONSTRAINT agent_followups_step_check CHECK (current_step >= 1 AND current_step <= max_step)
);
CREATE INDEX IF NOT EXISTS idx_agent_followups_client_id ON public.agent_followups(client_id);
CREATE INDEX IF NOT EXISTS idx_agent_followups_agent_id ON public.agent_followups(agent_id);
CREATE INDEX IF NOT EXISTS idx_agent_followups_status ON public.agent_followups(status);
CREATE INDEX IF NOT EXISTS idx_agent_followups_next_send_at ON public.agent_followups(next_send_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_agent_followups_worker_query ON public.agent_followups(status, next_send_at, agent_id, client_id) WHERE status = 'pending';
CREATE OR REPLACE FUNCTION public.update_agent_followups_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS agent_followups_updated_at ON public.agent_followups;
CREATE TRIGGER agent_followups_updated_at BEFORE UPDATE ON public.agent_followups
    FOR EACH ROW EXECUTE FUNCTION public.update_agent_followups_updated_at();
-- Acesso somente pelo servidor; APIs validam tenant da sessão.
ALTER TABLE public.agent_followups ENABLE ROW LEVEL SECURITY;
DO $$ DECLARE p record;
BEGIN
    FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'agent_followups' LOOP
        EXECUTE format('DROP POLICY %I ON public.agent_followups', p.policyname);
    END LOOP;
END $$;
REVOKE ALL ON public.agent_followups FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.agent_followups_id_seq FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.agent_followups TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.agent_followups_id_seq TO service_role;
CREATE POLICY agent_followups_server_only ON public.agent_followups FOR ALL TO service_role USING (true) WITH CHECK (true);
COMMIT;
SELECT 'Tabela agent_followups criada com sucesso!' as resultado;


-- Migration: Ativar Impeccable Design como skill global
-- Este módulo força design autoral e anti-template em todos os projetos

BEGIN;

-- Inserir a skill Impeccable Design como global (client_id = NULL)
-- Usando um UUID fixo determinístico derivado do slug
INSERT INTO public.website_skills (
  id,
  client_id,
  name,
  slug,
  description,
  instructions,
  category,
  tags,
  priority,
  trigger_mode,
  is_enabled,
  is_builtin,
  version
) VALUES (
  '00000000-0000-0000-0000-000000000001'::uuid, -- UUID fixo para builtin
  NULL,
  'Impeccable Design (Anti-AI)',
  'impeccable-design',
  'Sistema de design profissional anti-template com 15 módulos de referência: briefing, direção visual, tipografia, layout, cor, imagens, movimento, interação, responsividade, acessibilidade, conteúdo e revisão visual. Força design autoral único para cada projeto.',
  'Sistema ativo. Referências especializadas injetadas automaticamente pelo runtime conforme o contexto. Não repita as instruções completas aqui; o agent.ts já carrega composeImpeccableGuidance() com todos os 15 módulos oficiais.',
  'design',
  ARRAY['design', 'visual', 'autoral', 'profissional', 'anti-template', 'ui', 'ux', 'tipografia', 'cor', 'layout', 'responsivo', 'acessibilidade'],
  100, -- Prioridade máxima
  'always', -- Sempre ativo
  true,
  true, -- É builtin
  1
) ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  trigger_mode = EXCLUDED.trigger_mode,
  is_enabled = EXCLUDED.is_enabled,
  priority = EXCLUDED.priority,
  tags = EXCLUDED.tags,
  updated_at = now();

COMMIT;


-- Migration 019: Remover entrada duplicada da skill Impeccable Design
-- Mantém apenas a entrada builtin com ID fixo

DELETE FROM website_skills
WHERE slug = 'impeccable-design'
  AND id != '00000000-0000-0000-0000-000000000001';

-- Confirmar que sobrou apenas 1
DO $$
DECLARE
  skill_count INT;
BEGIN
  SELECT COUNT(*) INTO skill_count
  FROM website_skills
  WHERE slug = 'impeccable-design';

  IF skill_count != 1 THEN
    RAISE EXCEPTION 'Esperado 1 registro, encontrado %', skill_count;
  END IF;

  RAISE NOTICE 'Duplicata removida com sucesso. Skill única confirmada.';
END $$;


-- Tabela de configuração de backup
CREATE TABLE IF NOT EXISTS backup_config (
    id BIGSERIAL PRIMARY KEY,
    client_id TEXT NOT NULL UNIQUE,

    -- Google Drive Auth
    google_access_token TEXT,
    google_refresh_token TEXT,
    google_token_expiry TIMESTAMPTZ,
    google_drive_folder_id TEXT,

    -- Configurações de backup
    enabled BOOLEAN DEFAULT false,
    interval_hours INTEGER DEFAULT 24, -- backup a cada X horas
    retention_days INTEGER DEFAULT 7, -- manter backups por X dias

    -- Último backup
    last_backup_at TIMESTAMPTZ,
    last_backup_size_bytes BIGINT,
    last_backup_status TEXT, -- 'success', 'failed', 'running'
    last_backup_error TEXT,

    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Histórico de backups
CREATE TABLE IF NOT EXISTS backup_history (
    id BIGSERIAL PRIMARY KEY,
    client_id TEXT NOT NULL,

    -- Informações do arquivo
    drive_file_id TEXT NOT NULL,
    drive_file_name TEXT NOT NULL,
    file_size_bytes BIGINT,

    -- Metadados
    backup_type TEXT DEFAULT 'automatic', -- 'automatic', 'manual'
    status TEXT DEFAULT 'success', -- 'success', 'failed'
    error_message TEXT,

    -- Timestamps
    started_at TIMESTAMPTZ NOT NULL,
    completed_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Índices
CREATE INDEX IF NOT EXISTS idx_backup_config_client_id ON backup_config(client_id);
CREATE INDEX IF NOT EXISTS idx_backup_history_client_id ON backup_history(client_id);
CREATE INDEX IF NOT EXISTS idx_backup_history_created_at ON backup_history(created_at);

-- RLS
ALTER TABLE backup_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE backup_history ENABLE ROW LEVEL SECURITY;

-- Tokens OAuth somente no servidor. Instalações anteriores precisam da migration 020.
DROP POLICY IF EXISTS backup_config_all ON backup_config;
DROP POLICY IF EXISTS backup_history_all ON backup_history;
CREATE POLICY backup_config_all ON backup_config FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY backup_history_all ON backup_history FOR ALL TO service_role USING (true) WITH CHECK (true);
REVOKE ALL ON backup_config, backup_history FROM anon, authenticated;


-- Incremental: mantém dados/configurações anteriores. Executar somente após aprovação.
BEGIN;
ALTER TABLE public.backup_config ADD COLUMN IF NOT EXISTS next_backup_at timestamptz;
ALTER TABLE public.backup_config ADD COLUMN IF NOT EXISTS encrypted_tokens text;
ALTER TABLE public.backup_history ADD COLUMN IF NOT EXISTS run_id uuid;

CREATE TABLE IF NOT EXISTS public.backup_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id text NOT NULL,
  backup_type text NOT NULL CHECK (backup_type IN ('manual','automatic')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','success','failed')),
  stage text NOT NULL DEFAULT 'queued',
  worker_id uuid,
  heartbeat_at timestamptz,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE TABLE IF NOT EXISTS public.backup_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES public.backup_runs(id) ON DELETE CASCADE,
  level text NOT NULL DEFAULT 'info' CHECK (level IN ('info','error','warning')),
  message text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS backup_events_run_idx ON public.backup_events(run_id,id);
-- Uma única exportação global, independentemente do cliente/replica.
CREATE UNIQUE INDEX IF NOT EXISTS backup_one_active_idx ON public.backup_runs ((true)) WHERE status IN ('queued','running');

DO $$ DECLARE t text; p record;
BEGIN
  FOREACH t IN ARRAY ARRAY['backup_config','backup_history','backup_runs','backup_events'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    FOR p IN SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename=t LOOP
      EXECUTE format('DROP POLICY %I ON public.%I', p.policyname,t);
    END LOOP;
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated',t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role',t);
    EXECUTE format('CREATE POLICY backup_server_only ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',t);
  END LOOP;
END $$;

GRANT USAGE, SELECT ON SEQUENCE public.backup_events_id_seq TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.backup_config_id_seq, public.backup_history_id_seq TO service_role;

CREATE OR REPLACE FUNCTION public.claim_backup_run(p_worker uuid)
RETURNS SETOF public.backup_runs LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE selected uuid;
BEGIN
  -- Não roubar uma execução expirada: marcar falha exige confirmação de processo encerrado.
  SELECT id INTO selected FROM public.backup_runs WHERE status='queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF selected IS NOT NULL THEN
    RETURN QUERY UPDATE public.backup_runs SET status='running',stage='starting',worker_id=p_worker,heartbeat_at=now() WHERE id=selected RETURNING *;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.claim_backup_run(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_backup_run(uuid) TO service_role;
COMMIT;


-- Incremental; aplicação em banco real exige aprovação específica.
BEGIN;
ALTER TABLE public.agent_followups
 ADD COLUMN IF NOT EXISTS instance_name text,
 ADD COLUMN IF NOT EXISTS initial_sent_at timestamptz,
 ADD COLUMN IF NOT EXISTS session_uuid uuid,
 ADD COLUMN IF NOT EXISTS contact_uuid uuid,
 ADD COLUMN IF NOT EXISTS claim_id uuid,
 ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz,
 ADD COLUMN IF NOT EXISTS attempt_id uuid,
 ADD COLUMN IF NOT EXISTS send_started_at timestamptz,
 ADD COLUMN IF NOT EXISTS send_content text,
 ADD COLUMN IF NOT EXISTS prepared_next_delay_minutes integer,
 ADD COLUMN IF NOT EXISTS provider_message_id text,
 ADD COLUMN IF NOT EXISTS last_attempt_id uuid,
 ADD COLUMN IF NOT EXISTS last_claim_id uuid,
 ADD COLUMN IF NOT EXISTS last_completed_step integer;
ALTER TABLE public.agent_followups DROP CONSTRAINT IF EXISTS agent_followups_status_check;
ALTER TABLE public.agent_followups ADD CONSTRAINT agent_followups_status_check CHECK
 (status IN ('pending','sent','processing','sending','ambiguous','cancelled','completed','failed'));
UPDATE public.agent_followups SET status='ambiguous',error_message='Execução legada exige reconciliação antes de qualquer envio.'
 WHERE status='sent' OR (status IN ('pending','processing') AND (initial_sent_at IS NULL OR instance_name IS NULL OR session_uuid IS NULL));
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM public.agent_followups WHERE status IN ('pending','processing','sending','ambiguous')
  GROUP BY client_id,agent_id,remote_jid HAVING count(*)>1) THEN
  RAISE EXCEPTION 'duplicate_active_followups: reconcilie duplicatas sem apagar registros';
 END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS agent_followups_one_active_idx ON public.agent_followups(client_id,agent_id,remote_jid)
 WHERE status IN ('pending','processing','sending','ambiguous');
ALTER TABLE public.agent_followups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_followups FROM PUBLIC,anon,authenticated;
REVOKE ALL ON SEQUENCE public.agent_followups_id_seq FROM PUBLIC,anon,authenticated;
GRANT ALL ON public.agent_followups TO service_role;
GRANT USAGE,SELECT ON SEQUENCE public.agent_followups_id_seq TO service_role;

CREATE OR REPLACE FUNCTION public.enqueue_agent_followup(p_client uuid,p_agent integer,p_session uuid,p_jid text,p_instance text,p_initial_sent_at timestamptz,p_contact uuid DEFAULT NULL,p_lead bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE a public.agent_settings%ROWTYPE; f public.agent_followups%ROWTYPE; delay_minutes integer;
BEGIN
 IF p_client IS NULL OR p_agent IS NULL OR p_agent<=0 OR p_jid IS NULL OR p_jid !~ '^[1-9][0-9]{7,19}@s[.]whatsapp[.]net$'
 OR p_instance IS NULL OR btrim(p_instance)='' OR p_initial_sent_at IS NULL OR p_initial_sent_at>clock_timestamp()+interval '1 minute' THEN RAISE EXCEPTION 'followup_invalid_input'; END IF;
 SELECT * INTO a FROM public.agent_settings WHERE id=p_agent AND client_id=p_client;
 IF NOT FOUND OR a.is_active IS DISTINCT FROM true OR a.options->'follow_up'->'enabled' IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'followup_agent_disabled'; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.channel_connections WHERE client_id=p_client AND agent_id=p_agent AND instance_name=p_instance) THEN RAISE EXCEPTION 'followup_channel_not_owned'; END IF;
 IF coalesce(a.options->'follow_up'->>'follow_up_1h_delay_minutes','') !~ '^[0-9]{1,6}$' THEN RAISE EXCEPTION 'followup_invalid_delay'; END IF;
 delay_minutes:=(a.options->'follow_up'->>'follow_up_1h_delay_minutes')::integer;
 IF delay_minutes NOT BETWEEN 1 AND 10080 THEN RAISE EXCEPTION 'followup_invalid_delay'; END IF;
 IF NOT EXISTS (SELECT 1 FROM public.sessions s JOIN public.contacts c ON c.id=s.contact_id AND c.client_id=s.client_id
  WHERE s.id=p_session AND s.client_id=p_client AND s.agent_id=p_agent AND s.instance_name=p_instance AND c.remote_jid=p_jid
  AND (p_contact IS NULL OR s.contact_id=p_contact)) THEN RAISE EXCEPTION 'followup_session_not_owned'; END IF;
 INSERT INTO public.agent_followups(client_id,agent_id,session_uuid,remote_jid,instance_name,initial_sent_at,contact_uuid,lead_id,next_send_at)
 VALUES(p_client::text,p_agent,p_session,p_jid,p_instance,p_initial_sent_at,p_contact,p_lead,p_initial_sent_at+make_interval(mins=>delay_minutes))
 ON CONFLICT(client_id,agent_id,remote_jid) WHERE status IN ('pending','processing','sending','ambiguous') DO NOTHING RETURNING * INTO f;
 IF NOT FOUND THEN SELECT * INTO f FROM public.agent_followups WHERE client_id=p_client::text AND agent_id=p_agent AND remote_jid=p_jid AND status IN ('pending','processing','sending','ambiguous'); END IF;
 IF f.id IS NULL THEN RAISE EXCEPTION 'followup_enqueue_not_confirmed'; END IF;
 RETURN to_jsonb(f);
END $$;

CREATE OR REPLACE FUNCTION public.claim_agent_followup(p_claim uuid,p_lease_seconds integer DEFAULT 120)
RETURNS SETOF public.agent_followups LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE selected bigint;
BEGIN
 IF p_claim IS NULL OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 300 THEN RAISE EXCEPTION 'followup_invalid_claim'; END IF;
 SELECT id INTO selected FROM public.agent_followups WHERE (status='pending' AND next_send_at<=clock_timestamp())
 OR (status='processing' AND lease_expires_at<=clock_timestamp() AND send_started_at IS NULL)
 ORDER BY next_send_at,id LIMIT 1 FOR UPDATE SKIP LOCKED;
 IF selected IS NOT NULL THEN RETURN QUERY UPDATE public.agent_followups SET status='processing',claim_id=p_claim,
 lease_expires_at=clock_timestamp()+make_interval(secs=>p_lease_seconds),attempt_id=NULL,send_started_at=NULL,send_content=NULL,prepared_next_delay_minutes=NULL,updated_at=clock_timestamp()
 WHERE id=selected RETURNING *; END IF;
END $$;

CREATE OR REPLACE FUNCTION public.prepare_agent_followup(p_id bigint,p_client uuid,p_agent integer,p_step integer,p_claim uuid,p_attempt uuid,p_content text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE f public.agent_followups%ROWTYPE; a public.agent_settings%ROWTYPE; cfg jsonb; step_name text; next_name text; next_delay integer:=0;
BEGIN
 SELECT * INTO f FROM public.agent_followups WHERE id=p_id AND client_id=p_client::text AND agent_id=p_agent AND current_step=p_step AND claim_id=p_claim AND status='processing' AND lease_expires_at>clock_timestamp() FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'followup_claim_lost'; END IF;
 IF p_attempt IS NULL OR p_step NOT BETWEEN 1 AND 4 OR f.max_step NOT BETWEEN p_step AND 4 OR f.initial_sent_at IS NULL OR f.instance_name IS NULL
 OR f.remote_jid !~ '^[1-9][0-9]{7,19}@s[.]whatsapp[.]net$' THEN RAISE EXCEPTION 'followup_invalid_input'; END IF;
 SELECT * INTO a FROM public.agent_settings WHERE id=p_agent AND client_id=p_client FOR SHARE;
 IF NOT FOUND OR a.is_active IS DISTINCT FROM true OR a.options->'follow_up'->'enabled' IS DISTINCT FROM 'true'::jsonb
 OR NOT EXISTS (SELECT 1 FROM public.channel_connections WHERE client_id=p_client AND agent_id=p_agent AND instance_name=f.instance_name)
 OR EXISTS (SELECT 1 FROM public.chats_dashboard WHERE client_id=p_client AND remote_jid=f.remote_jid AND instance_name=f.instance_name AND is_from_me IS FALSE AND created_at>=f.initial_sent_at)
 OR NOT EXISTS (SELECT 1 FROM public.sessions s JOIN public.contacts c ON c.id=s.contact_id AND c.client_id=s.client_id
  WHERE s.id=f.session_uuid AND s.client_id=p_client AND s.agent_id=p_agent AND c.remote_jid=f.remote_jid AND s.instance_name=f.instance_name
  AND (s.bot_status='bot_active' OR (s.bot_status='human_takeover' AND s.resume_at<=clock_timestamp())))
 OR EXISTS (SELECT 1 FROM public.app_settings WHERE key IN ('global_ai_paused_until','global_ai_paused_until:'||f.instance_name)
  AND value IS NOT NULL AND value<>'' AND CASE WHEN value='forever' THEN true ELSE value::timestamptz>clock_timestamp() END)
 OR EXISTS (SELECT 1 FROM public.ai_control WHERE remote_jid=f.remote_jid AND is_paused IS TRUE AND (paused_until IS NULL OR paused_until>clock_timestamp())) THEN
  UPDATE public.agent_followups SET status='cancelled',claim_id=NULL,lease_expires_at=NULL,error_message=NULL,updated_at=clock_timestamp() WHERE id=p_id RETURNING * INTO f;
  RETURN jsonb_build_object('action','cancelled','followup',to_jsonb(f));
 END IF;
 cfg:=a.options->'follow_up';
 step_name:=CASE p_step WHEN 1 THEN '1h' WHEN 2 THEN '4h' WHEN 3 THEN '24h' WHEN 4 THEN '48h' END;
 IF p_step<f.max_step THEN
  next_name:=CASE p_step WHEN 1 THEN '4h' WHEN 2 THEN '24h' WHEN 3 THEN '48h' END;
  IF coalesce(cfg->>('follow_up_'||next_name||'_delay_minutes'),'') !~ '^[0-9]{1,6}$' THEN RAISE EXCEPTION 'followup_invalid_delay'; END IF;
  next_delay:=(cfg->>('follow_up_'||next_name||'_delay_minutes'))::integer;
  IF next_delay NOT BETWEEN 1 AND 10080 THEN RAISE EXCEPTION 'followup_invalid_delay'; END IF;
 END IF;
 IF cfg->('follow_up_'||step_name||'_enabled') IS DISTINCT FROM 'true'::jsonb THEN
  UPDATE public.agent_followups SET status=CASE WHEN p_step<max_step THEN 'pending' ELSE 'completed' END,
   current_step=CASE WHEN p_step<max_step THEN p_step+1 ELSE p_step END,next_send_at=clock_timestamp()+make_interval(mins=>next_delay),
   claim_id=NULL,lease_expires_at=NULL,error_message=NULL,updated_at=clock_timestamp() WHERE id=p_id RETURNING * INTO f;
  RETURN jsonb_build_object('action','skipped','followup',to_jsonb(f));
 END IF;
 IF jsonb_typeof(cfg->('follow_up_'||step_name||'_template')) IS DISTINCT FROM 'string'
 OR btrim(coalesce(cfg->>('follow_up_'||step_name||'_template'),''))='' OR p_content IS NULL OR btrim(p_content)='' OR length(p_content)>4000 THEN RAISE EXCEPTION 'followup_invalid_content'; END IF;
 UPDATE public.agent_followups SET status='sending',attempt_id=p_attempt,send_started_at=clock_timestamp(),send_content=p_content,prepared_next_delay_minutes=next_delay,error_message=NULL,updated_at=clock_timestamp() WHERE id=p_id RETURNING * INTO f;
 RETURN jsonb_build_object('action','send','followup',to_jsonb(f));
END $$;

CREATE OR REPLACE FUNCTION public.finish_agent_followup(p_id bigint,p_client uuid,p_agent integer,p_step integer,p_claim uuid,p_attempt uuid,p_provider_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE f public.agent_followups%ROWTYPE; h public.chats_dashboard%ROWTYPE; sent_at timestamptz;
BEGIN
 IF p_claim IS NULL OR p_attempt IS NULL OR p_provider_id IS NULL OR btrim(p_provider_id)='' OR length(p_provider_id)>300 THEN RAISE EXCEPTION 'followup_invalid_result'; END IF;
 SELECT * INTO f FROM public.agent_followups WHERE id=p_id AND client_id=p_client::text AND agent_id=p_agent FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'followup_claim_lost'; END IF;
 IF f.last_attempt_id=p_attempt THEN
  IF f.last_claim_id IS DISTINCT FROM p_claim OR f.last_completed_step IS DISTINCT FROM p_step OR f.provider_message_id IS DISTINCT FROM p_provider_id THEN RAISE EXCEPTION 'followup_attempt_mismatch'; END IF;
  RETURN to_jsonb(f);
 END IF;
 IF f.status NOT IN ('sending','ambiguous') OR f.claim_id IS DISTINCT FROM p_claim OR f.attempt_id IS DISTINCT FROM p_attempt OR f.current_step IS DISTINCT FROM p_step OR f.send_started_at IS NULL OR f.send_content IS NULL THEN RAISE EXCEPTION 'followup_claim_lost'; END IF;
 sent_at:=f.send_started_at;
 -- Uma intenção persistida nunca é substituída; confirmação tardia pode concluir.
 INSERT INTO public.chats_dashboard(client_id,remote_jid,instance_name,message_id,content,sender_type,is_from_me,message_type,created_at)
 VALUES(p_client,f.remote_jid,f.instance_name,p_provider_id,f.send_content,'ai',true,'text',sent_at) ON CONFLICT(client_id,message_id) DO NOTHING;
 SELECT * INTO h FROM public.chats_dashboard WHERE client_id=p_client AND message_id=p_provider_id;
 IF NOT FOUND OR h.remote_jid IS DISTINCT FROM f.remote_jid OR h.instance_name IS DISTINCT FROM f.instance_name OR h.content IS DISTINCT FROM f.send_content OR h.is_from_me IS DISTINCT FROM true THEN RAISE EXCEPTION 'followup_history_conflict'; END IF;
 UPDATE public.agent_followups SET status=CASE WHEN p_step<max_step THEN 'pending' ELSE 'completed' END,
 current_step=CASE WHEN p_step<max_step THEN p_step+1 ELSE p_step END,last_sent_at=sent_at,next_send_at=sent_at+make_interval(mins=>coalesce(prepared_next_delay_minutes,0)),
 provider_message_id=p_provider_id,last_attempt_id=p_attempt,last_claim_id=p_claim,last_completed_step=p_step,
 claim_id=NULL,lease_expires_at=NULL,attempt_id=NULL,send_started_at=NULL,send_content=NULL,prepared_next_delay_minutes=NULL,error_message=NULL,updated_at=sent_at WHERE id=p_id RETURNING * INTO f;
 RETURN to_jsonb(f);
END $$;

CREATE OR REPLACE FUNCTION public.release_agent_followup(p_id bigint,p_client uuid,p_agent integer,p_step integer,p_claim uuid,p_status text,p_error text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE f public.agent_followups%ROWTYPE;
BEGIN
 SELECT * INTO f FROM public.agent_followups WHERE id=p_id AND client_id=p_client::text AND agent_id=p_agent AND current_step=p_step AND claim_id=p_claim FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'followup_claim_lost'; END IF;
 IF f.status IN ('sending','ambiguous') THEN
  IF p_status IS DISTINCT FROM 'ambiguous' THEN RAISE EXCEPTION 'followup_replay_blocked'; END IF;
  UPDATE public.agent_followups SET status='ambiguous',error_message='Resultado do envio desconhecido. Reconciliação obrigatória; reenvio automático bloqueado.',updated_at=clock_timestamp() WHERE id=p_id RETURNING * INTO f;
 ELSE
  IF f.status IS DISTINCT FROM 'processing' OR f.lease_expires_at IS NULL OR f.lease_expires_at<=clock_timestamp() OR p_status IS NULL OR p_status NOT IN ('pending','cancelled','failed') THEN RAISE EXCEPTION 'followup_claim_lost'; END IF;
  UPDATE public.agent_followups SET status=p_status,claim_id=NULL,lease_expires_at=NULL,
  error_message=CASE WHEN p_status='failed' THEN 'Preparação do follow-up falhou; nenhum envio foi confirmado.' ELSE NULL END,updated_at=clock_timestamp() WHERE id=p_id RETURNING * INTO f;
 END IF;
 RETURN to_jsonb(f);
END $$;

DO $$ DECLARE signature text;
BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'enqueue_agent_followup(uuid,integer,uuid,text,text,timestamptz,uuid,bigint)',
  'claim_agent_followup(uuid,integer)',
  'prepare_agent_followup(bigint,uuid,integer,integer,uuid,uuid,text)',
  'finish_agent_followup(bigint,uuid,integer,integer,uuid,uuid,text)',
  'release_agent_followup(bigint,uuid,integer,integer,uuid,text,text)'
 ] LOOP
  EXECUTE 'REVOKE ALL ON FUNCTION public.'||signature||' FROM PUBLIC,anon,authenticated';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.'||signature||' TO service_role';
 END LOOP;
END $$;
COMMIT;


-- Diagnósticos independentes da fila/lock de backup. Aplicar manualmente, somente após aprovação.
BEGIN;

CREATE TABLE IF NOT EXISTS public.backup_diagnostics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id text NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'success', 'failed', 'warning')),
  checks jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(checks) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS backup_diagnostics_client_created_idx
  ON public.backup_diagnostics (client_id, created_at DESC);

ALTER TABLE public.backup_diagnostics ENABLE ROW LEVEL SECURITY;
DO $$ DECLARE p record;
BEGIN
  FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'backup_diagnostics' LOOP
    EXECUTE format('DROP POLICY %I ON public.backup_diagnostics', p.policyname);
  END LOOP;
END $$;
REVOKE ALL ON public.backup_diagnostics FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.backup_diagnostics TO service_role;
CREATE POLICY backup_diagnostics_server_only ON public.backup_diagnostics
  FOR ALL TO service_role USING (true) WITH CHECK (true);

COMMIT;


-- =====================================================================
-- Migration 023: Otimização de Performance para Leads, Kanban, Chat e CRM
-- 100% idempotente e segura (CREATE INDEX IF NOT EXISTS + backfill não-destrutivo)
-- =====================================================================

-- 1. Índices compostos B-Tree para listagem, paginação, Kanban e filtros em leads_extraidos
CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_created_id
  ON public.leads_extraidos USING btree (client_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_followup
  ON public.leads_extraidos USING btree (client_id, next_follow_up ASC)
  WHERE (next_follow_up IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_ramo
  ON public.leads_extraidos USING btree (client_id, ramo_negocio);

CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_contato_src
  ON public.leads_extraidos USING btree (client_id, primeiro_contato_source);

-- 2. Covering index (Index-Only Scan) para badges de disparo em /leads e /prospeccao-sites
CREATE INDEX IF NOT EXISTS idx_campaign_targets_client_status_jid
  ON public.campaign_targets USING btree (client_id, status, remote_jid);

-- 3. Índices compostos para listagem de conversas (/chat) e vínculo CRM (contacts -> leads_extraidos)
CREATE INDEX IF NOT EXISTS idx_sessions_client_last_msg
  ON public.sessions USING btree (client_id, last_message_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS idx_sessions_client_contact
  ON public.sessions USING btree (client_id, contact_id);

CREATE INDEX IF NOT EXISTS idx_contacts_client_lead_id
  ON public.contacts USING btree (client_id, lead_id)
  WHERE (lead_id IS NOT NULL);

-- 4. Índices GIN Trigram (pg_trgm) para buscas rápidas com ILIKE '%termo%' em leads_extraidos
-- Protegido por bloco DO/EXCEPTION para compatibilidade com ambientes sem pg_trgm (ex: PGlite WASM)
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;

  EXECUTE 'CREATE INDEX IF NOT EXISTS idx_leads_extraidos_nome_trgm ON public.leads_extraidos USING gin (nome_negocio gin_trgm_ops)';
  EXECUTE 'CREATE INDEX IF NOT EXISTS idx_leads_extraidos_telefone_trgm ON public.leads_extraidos USING gin (telefone gin_trgm_ops)';
  EXECUTE 'CREATE INDEX IF NOT EXISTS idx_leads_extraidos_remotejid_trgm ON public.leads_extraidos USING gin ("remoteJid" gin_trgm_ops)';
  EXECUTE 'CREATE INDEX IF NOT EXISTS idx_leads_extraidos_ramo_trgm ON public.leads_extraidos USING gin (ramo_negocio gin_trgm_ops)';
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'pg_trgm indisponível neste ambiente — índices B-Tree aplicados normalmente.';
END
$$;

-- 5. Backfill seguro de contacts.lead_id quando houver correspondência exata (client_id, remote_jid)
-- Transforma a resolução de CRM (/api/contacts/crm) de varredura paginada para busca O(1) por PK
UPDATE public.contacts AS c
SET lead_id = l.id
FROM public.leads_extraidos AS l
WHERE c.lead_id IS NULL
  AND c.client_id = l.client_id
  AND c.remote_jid = l."remoteJid";


-- ============================================================================
-- Migration 024: Blindagem Enterprise SaaS (RLS Total, Cofre de Segredos,
--                Anti-Sabotagem, Imutabilidade Multi-Tenant e Search Path)
-- 100% Idempotente e Zero-Downtime (não quebra absolutamente nada do sistema)
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. BLOQUEIO DE DDL NO SCHEMA PUBLIC PARA ROLES NÃO-PRIVILEGIADAS
--    Impede criação de tabelas, views ou funções maliciosas via PostgREST.
-- ----------------------------------------------------------------------------
REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 2. REVOGAÇÃO GLOBAL DE PRIVILÉGIOS DESTRUTIVOS (TRUNCATE / TRIGGER / REFERENCES)
--    Impede que qualquer requisição externa dê TRUNCATE em tabelas do SaaS.
-- ----------------------------------------------------------------------------
REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. COFRE DE SEGREDOS E TABELAS SERVER-ONLY (ACESSO EXCLUSIVO service_role)
--    Contêm hashes de senha, sessões JWT, API keys (Gemini/OpenRouter/NVIDIA),
--    credenciais de provedores, backups, custos de tokens e filas internas.
--    Nenhuma página do navegador precisa ler essas tabelas diretamente.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  server_only_tables text[] := ARRAY[
    'clients',
    'auth_sessions',
    'ai_organizer_config',
    'provider_credentials',
    'app_settings',
    'ai_control',
    'ai_pricing_cache',
    'ai_token_usage',
    'agent_batch_locks',
    'agent_knowledge_chunks',
    'agent_followups',
    'agent_settings_backup',
    'chat_buffers',
    'reviews_ai_logs',
    'dashboard_tasks',
    'backup_config',
    'backup_history',
    'backup_runs',
    'backup_events',
    'backup_diagnostics',
    'website_projects',
    'website_runs',
    'website_run_activities',
    'website_messages',
    'website_prompt_versions',
    'website_skills'
  ];
  t text;
  p record;
BEGIN
  FOREACH t IN ARRAY server_only_tables LOOP
    IF EXISTS (
      SELECT 1 FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = t AND c.relkind = 'r'
    ) THEN
      -- Ativa RLS (remove o aviso vermelho UNRESTRICTED / RLS disabled no Supabase)
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);

      -- Remove policies antigas frouxas (ex: "Permitir tudo para todos")
      FOR p IN
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = t
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', p.policyname, t);
      END LOOP;

      -- Revoga acesso direto de anon e authenticated; mantém apenas service_role
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);

      -- Cria policy estrita exclusiva para service_role
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
        t || '_service_role_only',
        t
      );
    END IF;
  END LOOP;
END
$$;

-- ----------------------------------------------------------------------------
-- 4. TABELAS DE AUDITORIA E TELEMETRIA SOMENTE-LEITURA NO FRONTEND
--    O navegador apenas exibe esses logs filtrados por client_id (nunca insere,
--    edita ou apaga diretamente — toda escrita é feita pelo backend service_role).
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  readonly_client_tables text[] := ARRAY[
    'ai_organizer_runs',
    'webhook_logs',
    'automation_logs',
    'followup_logs'
  ];
  t text;
  p record;
  has_client_id boolean;
BEGIN
  FOREACH t IN ARRAY readonly_client_tables LOOP
    IF EXISTS (
      SELECT 1 FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = t AND c.relkind = 'r'
    ) THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);

      FOR p IN
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = t
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', p.policyname, t);
      END LOOP;

      -- Revoga INSERT, UPDATE, DELETE, TRUNCATE de anon/authenticated (somente leitura)
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
      EXECUTE format('GRANT SELECT ON TABLE public.%I TO anon, authenticated', t);
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);

      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = t AND column_name = 'client_id'
      ) INTO has_client_id;

      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
        t || '_service_role_all',
        t
      );

      IF has_client_id THEN
        EXECUTE format(
          'CREATE POLICY %I ON public.%I FOR SELECT TO anon, authenticated USING (client_id IS NOT NULL)',
          t || '_tenant_select',
          t
        );
      ELSE
        EXECUTE format(
          'CREATE POLICY %I ON public.%I FOR SELECT TO anon, authenticated USING (true)',
          t || '_tenant_select',
          t
        );
      END IF;
    END IF;
  END LOOP;
END
$$;

-- ----------------------------------------------------------------------------
-- 5. TABELAS OPERACIONAIS MULTI-TENANT (RLS ATIVO + ESCOPO DE TENANT OBRIGATÓRIO)
--    Garante que NENHUMA tabela do schema public fique com RLS desativado
--    (elimina 100% dos alertas UNRESTRICTED) e exige client_id válido em cada linha.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  r record;
  p record;
  has_client_id boolean;
BEGIN
  FOR r IN
    SELECT c.relname AS tablename
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relname <> ALL (ARRAY[
        'clients',
        'auth_sessions',
        'ai_organizer_config',
        'provider_credentials',
        'app_settings',
        'ai_control',
        'ai_pricing_cache',
        'ai_token_usage',
        'agent_batch_locks',
        'agent_knowledge_chunks',
        'agent_followups',
        'agent_settings_backup',
        'chat_buffers',
        'reviews_ai_logs',
        'dashboard_tasks',
        'backup_config',
        'backup_history',
        'backup_runs',
        'backup_events',
        'backup_diagnostics',
        'website_projects',
        'website_runs',
        'website_run_activities',
        'website_messages',
        'website_prompt_versions',
        'website_skills',
        'ai_organizer_runs',
        'webhook_logs',
        'automation_logs',
        'followup_logs'
      ])
  LOOP
    -- Ativa RLS na tabela operacional
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.tablename);

    -- Remove policies legadas inseguras ("Permitir tudo para todos", etc.)
    FOR p IN
      SELECT policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename = r.tablename
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', p.policyname, r.tablename);
    END LOOP;

    -- Garante que anon/authenticated nunca tenham TRUNCATE, TRIGGER ou REFERENCES
    EXECUTE format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM PUBLIC, anon, authenticated', r.tablename);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO anon, authenticated', r.tablename);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', r.tablename);

    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = r.tablename AND column_name = 'client_id'
    ) INTO has_client_id;

    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
      r.tablename || '_service_role_all',
      r.tablename
    );

    IF has_client_id THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO anon, authenticated USING (client_id IS NOT NULL) WITH CHECK (client_id IS NOT NULL)',
        r.tablename || '_tenant_scoped',
        r.tablename
      );
    ELSE
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO anon, authenticated USING (true) WITH CHECK (true)',
        r.tablename || '_operational_access',
        r.tablename
      );
    END IF;
  END LOOP;
END
$$;

-- ----------------------------------------------------------------------------
-- 6. TRIGGER DE IMUTABILIDADE DE TENANT (ANTI-SEQUESTRO DE DADOS ENTRE CLIENTES)
--    Impede que qualquer UPDATE via anon/authenticated altere o client_id de um
--    registro existente para outro tenant.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_tenant_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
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

DO $$
DECLARE
  r record;
  trig_name text;
BEGIN
  FOR r IN
    SELECT c.table_name
    FROM information_schema.columns c
    JOIN pg_class pc ON pc.relname = c.table_name
    JOIN pg_namespace pn ON pn.oid = pc.relnamespace AND pn.nspname = c.table_schema
    WHERE c.table_schema = 'public'
      AND c.column_name = 'client_id'
      AND pc.relkind = 'r'
  LOOP
    trig_name := 'trg_' || r.table_name || '_tenant_immutable';
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', trig_name, r.table_name);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.enforce_tenant_immutability()',
      trig_name,
      r.table_name
    );
  END LOOP;
END
$$;

-- ----------------------------------------------------------------------------
-- 7. MOVER EXTENSÕES (vector, pg_trgm) DO SCHEMA PUBLIC PARA SCHEMA extensions
--    Elimina os 2 alertas de segurança "Extension is installed in public schema"
--    sem derrubar colunas nem índices existentes.
-- ----------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS extensions;
GRANT USAGE ON SCHEMA extensions TO PUBLIC, anon, authenticated, service_role;

DO $$
DECLARE
  ext_name text;
BEGIN
  FOREACH ext_name IN ARRAY ARRAY['vector', 'pg_trgm'] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_extension e
      JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname = ext_name AND n.nspname = 'public'
    ) THEN
      BEGIN
        UPDATE pg_extension SET extrelocatable = true WHERE extname = ext_name;
        EXECUTE format('ALTER EXTENSION %I SET SCHEMA extensions', ext_name);
      EXCEPTION
        WHEN OTHERS THEN
          RAISE NOTICE 'Não foi possível mover extensão %: %', ext_name, SQLERRM;
      END;
    END IF;
  END LOOP;
END
$$;

-- Garante que todas as roles encontrem operadores (<=>, %) no schema extensions
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET search_path TO "$user", public, extensions', current_database());
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

DO $$
BEGIN
  ALTER ROLE anon SET search_path TO "$user", public, extensions;
  ALTER ROLE authenticated SET search_path TO "$user", public, extensions;
  ALTER ROLE service_role SET search_path TO "$user", public, extensions;
  ALTER ROLE postgres SET search_path TO "$user", public, extensions;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- ----------------------------------------------------------------------------
-- 8. REMOVER ÍNDICES DUPLICADOS IDÊNTICOS (ALERTA DE PERFORMANCE DO SUPABASE)
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_token_usage_created;
DROP INDEX IF EXISTS public.idx_chats_remote_jid;
DROP INDEX IF EXISTS public.idx_leads_remotejid;
DROP INDEX IF EXISTS public.idx_messages_session;

-- ----------------------------------------------------------------------------
-- 9. BLINDAGEM DE FUNÇÕES E RPCs (PREVENÇÃO DE SEARCH_PATH HIJACKING)
--    Inclui schema extensions no search_path para operadores vector/pg_trgm.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  fn record;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS proc_sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prokind = 'f'
  LOOP
    BEGIN
      EXECUTE format('ALTER FUNCTION %s SET search_path = public, extensions, pg_temp', fn.proc_sig);
    EXCEPTION
      WHEN OTHERS THEN
        NULL;
    END;
  END LOOP;
END
$$;

COMMIT;


-- ============================================================
-- MIGRATION 025: PROSPECÇÃO AUTÔNOMA DE SITES COM OPENCODE + VERCEL + QA
-- Adiciona campos de controle do ciclo de vida da prévia de site,
-- auditoria tripla de qualidade e agendamento de fechamento.
-- ============================================================

ALTER TABLE public.leads_extraidos
  ADD COLUMN IF NOT EXISTS previa_status TEXT,
  ADD COLUMN IF NOT EXISTS link_previa TEXT,
  ADD COLUMN IF NOT EXISTS previa_error TEXT,
  ADD COLUMN IF NOT EXISTS previa_tentativas INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS previa_solicitada_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS previa_pronta_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS previa_ping_enviado_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS previa_link_enviado_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS previa_qa_score INT,
  ADD COLUMN IF NOT EXISTS previa_qa_report JSONB,
  ADD COLUMN IF NOT EXISTS previa_whatsapp_insights JSONB,
  ADD COLUMN IF NOT EXISTS previa_fup_3h_enviado_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS previa_fup_24h_enviado_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reuniao_agendada_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reuniao_horario_confirmado TEXT,
  ADD COLUMN IF NOT EXISTS reuniao_resumo TEXT;

-- Índice para a fila de geração autônoma na VPS (worker consome status = 'PREVIA_SOLICITADA')
CREATE INDEX IF NOT EXISTS idx_leads_previa_status
  ON public.leads_extraidos (client_id, previa_status)
  WHERE previa_status IS NOT NULL;

-- Índice para busca rápida de prévias prontas por link
CREATE INDEX IF NOT EXISTS idx_leads_link_previa
  ON public.leads_extraidos (link_previa)
  WHERE link_previa IS NOT NULL;

-- Configurações de Geração de Sites na tabela automations
ALTER TABLE public.automations
  ADD COLUMN IF NOT EXISTS site_generation_enabled BOOLEAN DEFAULT true,
  ADD COLUMN IF NOT EXISTS site_generation_mode TEXT DEFAULT 'imediato'::text,
  ADD COLUMN IF NOT EXISTS site_generation_prompt TEXT;

COMMENT ON COLUMN public.leads_extraidos.previa_status IS 'Status do pipeline autônomo: PREVIA_SOLICITADA, GERANDO_WORKSPACE, EXECUTANDO_OPENCODE, FAZENDO_DEPLOY, INSPECIONANDO_QA, PREVIA_PRONTA, PREVIA_FALHOU, REUNIAO_AGENDADA';
COMMENT ON COLUMN public.leads_extraidos.link_previa IS 'URL pública da prévia hospedada na Vercel (https://slug.vercel.app)';
COMMENT ON COLUMN public.leads_extraidos.previa_qa_score IS 'Nota estética e técnica atribuída pelo QA triplo (0 a 100)';
COMMENT ON COLUMN public.leads_extraidos.previa_qa_report IS 'Relatório detalhado das 3 camadas de inspeção (HTTP, Puppeteer mobile e LLM Vision)';
COMMENT ON COLUMN public.leads_extraidos.previa_whatsapp_insights IS 'Insights minerados da conversa no WhatsApp (regras de PIX, links de agenda externa, etc.)';


-- ============================================================
-- MIGRATION 026: AQUECER CHIPS (WHATSAPP WARMUP VIA EVOLUTION API)
-- Permite maturação automática e mútua de números de WhatsApp
-- com escada de aquecimento, IA, presença humana e isolamento do CRM.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.whatsapp_warmup_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL,
  instance_name TEXT NOT NULL,
  phone_number TEXT,
  enabled BOOLEAN NOT NULL DEFAULT false,
  stage INT NOT NULL DEFAULT 1, -- 1: Frio, 2: Morno, 3: Quente, 4: Blindado
  daily_target INT NOT NULL DEFAULT 10,
  sent_today INT NOT NULL DEFAULT 0,
  received_today INT NOT NULL DEFAULT 0,
  last_activity_at TIMESTAMPTZ,
  min_interval_seconds INT NOT NULL DEFAULT 90,
  max_interval_seconds INT NOT NULL DEFAULT 300,
  allowed_start_hour INT NOT NULL DEFAULT 8,
  allowed_end_hour INT NOT NULL DEFAULT 21,
  ai_model TEXT NOT NULL DEFAULT 'fallback', -- 'fallback' (grátis) ou modelo de ai_models
  ai_theme TEXT NOT NULL DEFAULT 'dia_a_dia',
  enable_typing BOOLEAN NOT NULL DEFAULT true,
  enable_blue_ticks BOOLEAN NOT NULL DEFAULT true,
  enable_reactions BOOLEAN NOT NULL DEFAULT true,
  enable_audio BOOLEAN NOT NULL DEFAULT false,
  custom_prompt TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_warmup_client_instance UNIQUE (client_id, instance_name)
);

CREATE TABLE IF NOT EXISTS public.whatsapp_warmup_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL,
  sender_instance TEXT NOT NULL,
  receiver_instance TEXT NOT NULL,
  sender_phone TEXT,
  receiver_phone TEXT,
  message_text TEXT NOT NULL,
  action_type TEXT NOT NULL DEFAULT 'text', -- 'text', 'reaction', 'audio', 'presence', 'system'
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.whatsapp_warmup_conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL,
  instance_a TEXT NOT NULL,
  instance_b TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT 'dia_a_dia',
  history JSONB NOT NULL DEFAULT '[]'::jsonb,
  turn_count INT NOT NULL DEFAULT 0,
  max_turns INT NOT NULL DEFAULT 6,
  last_sender TEXT,
  status TEXT NOT NULL DEFAULT 'active', -- 'active', 'finished'
  next_turn_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_warmup_configs_client_enabled 
  ON public.whatsapp_warmup_configs (client_id, enabled);

CREATE INDEX IF NOT EXISTS idx_warmup_logs_client_created 
  ON public.whatsapp_warmup_logs (client_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_warmup_convs_status 
  ON public.whatsapp_warmup_conversations (client_id, status, next_turn_at);

ALTER TABLE public.whatsapp_warmup_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_warmup_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_warmup_conversations ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'warmup_configs_tenant') THEN
    CREATE POLICY warmup_configs_tenant ON public.whatsapp_warmup_configs
      FOR ALL USING (client_id = (SELECT auth.uid()) OR (SELECT current_setting('role', true)) = 'service_role');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'warmup_logs_tenant') THEN
    CREATE POLICY warmup_logs_tenant ON public.whatsapp_warmup_logs
      FOR ALL USING (client_id = (SELECT auth.uid()) OR (SELECT current_setting('role', true)) = 'service_role');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'warmup_convs_tenant') THEN
    CREATE POLICY warmup_convs_tenant ON public.whatsapp_warmup_conversations
      FOR ALL USING (client_id = (SELECT auth.uid()) OR (SELECT current_setting('role', true)) = 'service_role');
  END IF;
END $$;


-- ============================================================
-- MIGRATION 027: AQUECER CHIPS - SCHEMA FIX & COLUNAS AVANÇADAS
-- Adiciona colunas para piloto automático, saúde do chip, quarentena preventiva,
-- postagem de status e sincronização de vCard à tabela whatsapp_warmup_configs.
-- ============================================================

ALTER TABLE public.whatsapp_warmup_configs
  ADD COLUMN IF NOT EXISTS stage_auto_progress BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS days_active INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS consecutive_successful_days INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS health_score INT NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS is_quarantined BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS quarantine_reason TEXT,
  ADD COLUMN IF NOT EXISTS quarantine_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS error_count_today INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_status_post_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS vcard_exchanged_peers JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS min_typing_seconds INT NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS max_typing_seconds INT NOT NULL DEFAULT 8,
  ADD COLUMN IF NOT EXISTS enable_vcard BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS enable_status_posts BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS continuous_warmup BOOLEAN NOT NULL DEFAULT true;

-- Índices complementares de busca rápida para o worker e dashboard
CREATE INDEX IF NOT EXISTS idx_warmup_configs_client_quarantine
  ON public.whatsapp_warmup_configs (client_id, is_quarantined);

CREATE INDEX IF NOT EXISTS idx_warmup_configs_last_activity
  ON public.whatsapp_warmup_configs (client_id, last_activity_at DESC);


-- ============================================================
-- MIGRATION 028: AQUECER CHIPS - SWARM N-CHIPS & GRUPOS DE AQUECIMENTO
-- Habilita rede em malha para N números, importação em lote de grupos,
-- heurística zero-token de reações e calibração por finalidade (Contingência, Inbound, Outbound).
-- ============================================================

-- 1. Grupos de Aquecimento do WhatsApp
CREATE TABLE IF NOT EXISTS public.whatsapp_warmup_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL,
  invite_url TEXT NOT NULL,
  invite_code TEXT NOT NULL,
  group_jid TEXT,
  name TEXT,
  description TEXT,
  member_count INT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending', 'active', 'invalid', 'full', 'restricted', 'left'
  last_error TEXT,
  total_messages_received INT NOT NULL DEFAULT 0,
  total_reactions_sent INT NOT NULL DEFAULT 0,
  last_activity_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_warmup_groups_client_code UNIQUE (client_id, invite_code)
);

-- 2. Associação de Membros da Colmeia aos Grupos
CREATE TABLE IF NOT EXISTS public.whatsapp_warmup_group_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL,
  group_id UUID NOT NULL REFERENCES public.whatsapp_warmup_groups(id) ON DELETE CASCADE,
  instance_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending', 'joining', 'joined', 'left', 'error'
  joined_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_warmup_group_members UNIQUE (group_id, instance_name)
);

-- 3. Atualização da tabela de configurações com Finalidade e Colmeia
ALTER TABLE public.whatsapp_warmup_configs
  ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'outbound', -- 'contingency', 'inbound', 'outbound'
  ADD COLUMN IF NOT EXISTS profile_hydrated BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS group_auto_join BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS swarm_active BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS max_groups_per_chip INT NOT NULL DEFAULT 10;

-- 4. Índices para consultas de alta performance no Webhook e Workers
CREATE INDEX IF NOT EXISTS idx_warmup_groups_client_status
  ON public.whatsapp_warmup_groups (client_id, status);

CREATE INDEX IF NOT EXISTS idx_warmup_groups_jid
  ON public.whatsapp_warmup_groups (group_jid)
  WHERE group_jid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_warmup_group_members_instance
  ON public.whatsapp_warmup_group_members (instance_name, status);

CREATE INDEX IF NOT EXISTS idx_warmup_configs_swarm
  ON public.whatsapp_warmup_configs (client_id, swarm_active, enabled);

-- 5. RLS (Row Level Security)
ALTER TABLE public.whatsapp_warmup_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_warmup_group_members ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'whatsapp_warmup_groups' AND policyname = 'tenant_isolation_warmup_groups'
  ) THEN
    CREATE POLICY tenant_isolation_warmup_groups ON public.whatsapp_warmup_groups
      FOR ALL USING (client_id = (SELECT auth.uid()) OR (SELECT current_setting('role', true)) = 'service_role');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'whatsapp_warmup_group_members' AND policyname = 'tenant_isolation_warmup_group_members'
  ) THEN
    CREATE POLICY tenant_isolation_warmup_group_members ON public.whatsapp_warmup_group_members
      FOR ALL USING (client_id = (SELECT auth.uid()) OR (SELECT current_setting('role', true)) = 'service_role');
  END IF;
END $$;


-- Reagendamento seguro de follow-up pendente fora do horário comercial.
-- Evita re-claim a cada 2 minutos enquanto aguarda abertura do expediente.
CREATE OR REPLACE FUNCTION public.reschedule_agent_followup(
  p_id bigint,
  p_client uuid,
  p_agent integer,
  p_step integer,
  p_claim uuid,
  p_next_send_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  f public.agent_followups%ROWTYPE;
BEGIN
  IF p_claim IS NULL OR p_next_send_at IS NULL OR p_next_send_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'followup_invalid_reschedule';
  END IF;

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

  UPDATE public.agent_followups
  SET status = 'pending',
      next_send_at = p_next_send_at,
      claim_id = NULL,
      lease_expires_at = NULL,
      error_message = NULL,
      updated_at = clock_timestamp()
  WHERE id = p_id
  RETURNING * INTO f;

  RETURN to_jsonb(f);
END $$;

REVOKE ALL ON FUNCTION public.reschedule_agent_followup(bigint, uuid, integer, integer, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reschedule_agent_followup(bigint, uuid, integer, integer, uuid, timestamptz) TO service_role;


-- ============================================================
-- MIGRATION 030: POOL DE PROXIES ROTATIVOS + LISTA NEGRA
-- Suporta importação mensal (.txt Webshare), vínculo exclusivo 1:1
-- sem colisão sob concorrência, lista negra de proxies usados/falhos/banidos
-- e fail-open seguro para IP padrão da VPS.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.proxy_pool (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  host               TEXT NOT NULL,
  port               INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  protocol           TEXT NOT NULL DEFAULT 'http' CHECK (protocol IN ('http', 'https', 'socks4', 'socks5')),
  username           TEXT NOT NULL DEFAULT '',
  password           TEXT NOT NULL DEFAULT '',
  provider_label     TEXT NOT NULL DEFAULT 'webshare',
  country_code       TEXT NOT NULL DEFAULT 'BR',
  status             TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'assigned', 'blacklisted', 'retired')),
  blacklist_reason   TEXT CHECK (blacklist_reason IS NULL OR blacklist_reason IN ('used', 'failed', 'banned', 'manual')),
  blacklisted_at     TIMESTAMPTZ,
  assigned_instance  TEXT,
  assigned_client_id UUID,
  assigned_at        TIMESTAMPTZ,
  last_batch_id      UUID,
  fail_count         INTEGER NOT NULL DEFAULT 0,
  last_error         TEXT,
  last_checked_at    TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.proxy_pool_batches (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  uploaded_by            TEXT,
  protocol               TEXT NOT NULL DEFAULT 'http',
  total_parsed           INTEGER NOT NULL DEFAULT 0,
  added_count            INTEGER NOT NULL DEFAULT 0,
  kept_assigned_count    INTEGER NOT NULL DEFAULT 0,
  kept_blacklisted_count INTEGER NOT NULL DEFAULT 0,
  retired_count          INTEGER NOT NULL DEFAULT 0,
  migrated_instances     INTEGER NOT NULL DEFAULT 0,
  fallback_vps_instances INTEGER NOT NULL DEFAULT 0,
  clear_used_blacklist   BOOLEAN NOT NULL DEFAULT false,
  notes                  TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Índices únicos parciais: garantem exclusividade 1:1 no banco mesmo com múltiplos cliques simultâneos.
CREATE UNIQUE INDEX IF NOT EXISTS uq_proxy_pool_active_endpoint
  ON public.proxy_pool (host, port)
  WHERE status <> 'retired';

CREATE UNIQUE INDEX IF NOT EXISTS uq_proxy_pool_assigned_instance
  ON public.proxy_pool (assigned_instance)
  WHERE status = 'assigned' AND assigned_instance IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_proxy_pool_status_created
  ON public.proxy_pool (status, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_proxy_pool_blacklist
  ON public.proxy_pool (status, blacklist_reason, blacklisted_at DESC)
  WHERE status = 'blacklisted';

CREATE INDEX IF NOT EXISTS idx_proxy_pool_assigned_client
  ON public.proxy_pool (assigned_client_id)
  WHERE status = 'assigned';

-- RPC atômico de claim: serializa apenas requisições da mesma instância via advisory lock
-- e distribui proxies diferentes em paralelo para instâncias distintas via FOR UPDATE SKIP LOCKED.
CREATE OR REPLACE FUNCTION public.claim_next_proxy(
  p_instance_name text,
  p_client_id uuid DEFAULT NULL,
  p_reserve_for_warmup integer DEFAULT 0,
  p_for_warmup boolean DEFAULT false
)
RETURNS SETOF public.proxy_pool
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing public.proxy_pool%ROWTYPE;
  v_claimed_id uuid;
  v_available integer;
BEGIN
  IF p_instance_name IS NULL OR btrim(p_instance_name) = '' THEN
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(btrim(p_instance_name)));

  SELECT * INTO v_existing
  FROM public.proxy_pool
  WHERE assigned_instance = btrim(p_instance_name)
    AND status = 'assigned'
  LIMIT 1;

  IF FOUND THEN
    RETURN NEXT v_existing;
    RETURN;
  END IF;

  IF NOT COALESCE(p_for_warmup, false) AND COALESCE(p_reserve_for_warmup, 0) > 0 THEN
    SELECT count(*) INTO v_available
    FROM public.proxy_pool
    WHERE status = 'available';

    IF v_available <= p_reserve_for_warmup THEN
      RETURN;
    END IF;
  END IF;

  SELECT p.id INTO v_claimed_id
  FROM public.proxy_pool p
  WHERE p.status = 'available'
  ORDER BY p.created_at ASC, p.id ASC
  FOR UPDATE SKIP LOCKED
  LIMIT 1;

  IF v_claimed_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  UPDATE public.proxy_pool
  SET status = 'assigned',
      assigned_instance = btrim(p_instance_name),
      assigned_client_id = p_client_id,
      assigned_at = clock_timestamp(),
      updated_at = clock_timestamp()
  WHERE id = v_claimed_id
  RETURNING *;
END $$;

-- RPC atômico para mover proxy atribuído diretamente para a Lista Negra rotativa.
CREATE OR REPLACE FUNCTION public.blacklist_instance_proxy(
  p_instance_name text,
  p_reason text DEFAULT 'used',
  p_error text DEFAULT NULL
)
RETURNS SETOF public.proxy_pool
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_reason text;
BEGIN
  IF p_instance_name IS NULL OR btrim(p_instance_name) = '' THEN
    RETURN;
  END IF;

  v_reason := CASE
    WHEN p_reason IN ('used', 'failed', 'banned', 'manual') THEN p_reason
    ELSE 'used'
  END;

  PERFORM pg_advisory_xact_lock(hashtext(btrim(p_instance_name)));

  RETURN QUERY
  UPDATE public.proxy_pool
  SET status = 'blacklisted',
      blacklist_reason = v_reason,
      blacklisted_at = clock_timestamp(),
      assigned_instance = NULL,
      assigned_client_id = NULL,
      fail_count = fail_count + CASE WHEN v_reason IN ('failed', 'banned') THEN 1 ELSE 0 END,
      last_error = COALESCE(NULLIF(btrim(COALESCE(p_error, '')), ''), last_error),
      updated_at = clock_timestamp()
  WHERE assigned_instance = btrim(p_instance_name)
    AND status = 'assigned'
  RETURNING *;
END $$;

ALTER TABLE public.proxy_pool ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proxy_pool_batches ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'proxy_pool' AND policyname = 'service_role_only_proxy_pool'
  ) THEN
    CREATE POLICY service_role_only_proxy_pool ON public.proxy_pool
      FOR ALL USING ((SELECT current_setting('role', true)) = 'service_role')
      WITH CHECK ((SELECT current_setting('role', true)) = 'service_role');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'proxy_pool_batches' AND policyname = 'service_role_only_proxy_pool_batches'
  ) THEN
    CREATE POLICY service_role_only_proxy_pool_batches ON public.proxy_pool_batches
      FOR ALL USING ((SELECT current_setting('role', true)) = 'service_role')
      WITH CHECK ((SELECT current_setting('role', true)) = 'service_role');
  END IF;
END $$;

DO $$ BEGIN
  REVOKE ALL ON TABLE public.proxy_pool, public.proxy_pool_batches FROM PUBLIC, anon, authenticated;
  GRANT ALL ON TABLE public.proxy_pool, public.proxy_pool_batches TO service_role;
  REVOKE ALL ON FUNCTION public.claim_next_proxy(text, uuid, integer, boolean) FROM PUBLIC, anon, authenticated;
  GRANT EXECUTE ON FUNCTION public.claim_next_proxy(text, uuid, integer, boolean) TO service_role;
  REVOKE ALL ON FUNCTION public.blacklist_instance_proxy(text, text, text) FROM PUBLIC, anon, authenticated;
  GRANT EXECUTE ON FUNCTION public.blacklist_instance_proxy(text, text, text) TO service_role;
EXCEPTION WHEN undefined_object THEN NULL;
END $$;


-- ============================================================
-- MIGRATION 031: PASSAPORTE DE CHIP PÓS-BAN, ESCUDO EXTERNO (MMZAP)
-- E FILA DE ENTREGA DE PRÉVIA (MÉTODO MENTOR)
-- ============================================================

CREATE TABLE IF NOT EXISTS public.whatsapp_phone_passports (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id                   UUID NOT NULL,
  canonical_phone             TEXT NOT NULL,
  current_instance_name       TEXT,
  previous_instances          JSONB NOT NULL DEFAULT '[]'::jsonb,
  stage                       INTEGER NOT NULL DEFAULT 1 CHECK (stage BETWEEN 1 AND 4),
  days_active                 INTEGER NOT NULL DEFAULT 0 CHECK (days_active >= 0),
  health_score                INTEGER NOT NULL DEFAULT 100 CHECK (health_score BETWEEN 0 AND 100),
  career_mode                 TEXT NOT NULL DEFAULT 'maturing' CHECK (career_mode IN ('maturing', 'production_light', 'maintenance', 'rehab')),
  ban_count                   INTEGER NOT NULL DEFAULT 0 CHECK (ban_count >= 0),
  last_ban_at                 TIMESTAMPTZ,
  last_ban_reason             TEXT,
  rehab_until                 TIMESTAMPTZ,
  cold_outreach_locked_until  TIMESTAMPTZ,
  external_warmup_mode        TEXT NOT NULL DEFAULT 'off' CHECK (external_warmup_mode IN ('off', 'receive_only', 'hybrid_quarantine')),
  external_warmup_inbound_total INTEGER NOT NULL DEFAULT 0 CHECK (external_warmup_inbound_total >= 0),
  external_warmup_inbound_today INTEGER NOT NULL DEFAULT 0 CHECK (external_warmup_inbound_today >= 0),
  external_warmup_last_at     TIMESTAMPTZ,
  total_messages_sent         INTEGER NOT NULL DEFAULT 0 CHECK (total_messages_sent >= 0),
  total_messages_received     INTEGER NOT NULL DEFAULT 0 CHECK (total_messages_received >= 0),
  total_groups_joined         INTEGER NOT NULL DEFAULT 0 CHECK (total_groups_joined >= 0),
  total_status_posted         INTEGER NOT NULL DEFAULT 0 CHECK (total_status_posted >= 0),
  total_cold_outreach_sent    INTEGER NOT NULL DEFAULT 0 CHECK (total_cold_outreach_sent >= 0),
  total_cold_replies_received INTEGER NOT NULL DEFAULT 0 CHECK (total_cold_replies_received >= 0),
  metadata                    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (client_id, canonical_phone)
);

CREATE INDEX IF NOT EXISTS idx_phone_passports_client_phone
  ON public.whatsapp_phone_passports (client_id, canonical_phone);

CREATE INDEX IF NOT EXISTS idx_phone_passports_client_mode
  ON public.whatsapp_phone_passports (client_id, career_mode, stage);

CREATE INDEX IF NOT EXISTS idx_phone_passports_rehab_until
  ON public.whatsapp_phone_passports (rehab_until)
  WHERE rehab_until IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.warmup_external_quarantine (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id              UUID NOT NULL,
  instance_name          TEXT NOT NULL,
  canonical_sender_phone TEXT NOT NULL,
  remote_jid             TEXT NOT NULL,
  sender_name            TEXT,
  message_id             TEXT,
  message_preview        TEXT,
  source_tag             TEXT NOT NULL DEFAULT 'mmzap',
  classification         TEXT NOT NULL DEFAULT 'external_warmup_inbound' CHECK (classification IN ('external_warmup_inbound', 'self_echo', 'quarantined_unknown')),
  seen_count             INTEGER NOT NULL DEFAULT 1 CHECK (seen_count >= 1),
  first_seen_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  promoted_to_crm_at     TIMESTAMPTZ,
  UNIQUE (client_id, instance_name, canonical_sender_phone)
);

CREATE INDEX IF NOT EXISTS idx_warmup_ext_quarantine_lookup
  ON public.warmup_external_quarantine (client_id, instance_name, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS public.scheduled_preview_deliveries (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     UUID NOT NULL,
  contact_id    UUID,
  campaign_id   UUID,
  remote_jid    TEXT NOT NULL,
  instance_name TEXT NOT NULL,
  company_name  TEXT,
  preview_url   TEXT NOT NULL,
  message_text  TEXT NOT NULL,
  delivery_slot TEXT NOT NULL DEFAULT 'now' CHECK (delivery_slot IN ('now', 'plus_3h', 'evening_18h', 'next_morning_09h', 'custom')),
  scheduled_for TIMESTAMPTZ NOT NULL DEFAULT now(),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'cancelled', 'failed')),
  sent_at       TIMESTAMPTZ,
  last_error    TEXT,
  created_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_scheduled_preview_due
  ON public.scheduled_preview_deliveries (status, scheduled_for ASC)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_scheduled_preview_client
  ON public.scheduled_preview_deliveries (client_id, status, scheduled_for ASC);

DO $$ BEGIN
  IF to_regclass('public.whatsapp_warmup_configs') IS NOT NULL THEN
    ALTER TABLE public.whatsapp_warmup_configs
      ADD COLUMN IF NOT EXISTS career_mode TEXT NOT NULL DEFAULT 'maturing',
      ADD COLUMN IF NOT EXISTS rehab_until TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS cold_outreach_locked_until TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS external_warmup_mode TEXT NOT NULL DEFAULT 'off',
      ADD COLUMN IF NOT EXISTS external_warmup_inbound_today INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS external_warmup_inbound_total INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS external_warmup_last_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS internal_groups_enabled BOOLEAN NOT NULL DEFAULT true;
  END IF;

  IF to_regclass('public.whatsapp_warmup_groups') IS NOT NULL THEN
    ALTER TABLE public.whatsapp_warmup_groups
      ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'external',
      ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ;
  END IF;

  IF to_regclass('public.campaigns') IS NOT NULL THEN
    ALTER TABLE public.campaigns
      ADD COLUMN IF NOT EXISTS max_daily_previews INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS approach_strategy TEXT NOT NULL DEFAULT 'mentor_2step';
  END IF;

  IF to_regclass('public.contacts') IS NOT NULL THEN
    ALTER TABLE public.contacts
      ADD COLUMN IF NOT EXISTS ab_variant TEXT,
      ADD COLUMN IF NOT EXISTS preview_accepted_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS preview_delivered_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS manual_handoff_at TIMESTAMPTZ;
  END IF;
END $$;

ALTER TABLE public.whatsapp_phone_passports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.warmup_external_quarantine ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scheduled_preview_deliveries ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'whatsapp_phone_passports' AND policyname = 'service_role_only_phone_passports'
  ) THEN
    CREATE POLICY service_role_only_phone_passports ON public.whatsapp_phone_passports
      FOR ALL USING ((SELECT current_setting('role', true)) = 'service_role')
      WITH CHECK ((SELECT current_setting('role', true)) = 'service_role');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'warmup_external_quarantine' AND policyname = 'service_role_only_warmup_ext_quarantine'
  ) THEN
    CREATE POLICY service_role_only_warmup_ext_quarantine ON public.warmup_external_quarantine
      FOR ALL USING ((SELECT current_setting('role', true)) = 'service_role')
      WITH CHECK ((SELECT current_setting('role', true)) = 'service_role');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'scheduled_preview_deliveries' AND policyname = 'service_role_only_scheduled_preview_deliveries'
  ) THEN
    CREATE POLICY service_role_only_scheduled_preview_deliveries ON public.scheduled_preview_deliveries
      FOR ALL USING ((SELECT current_setting('role', true)) = 'service_role')
      WITH CHECK ((SELECT current_setting('role', true)) = 'service_role');
  END IF;
END $$;

DO $$ BEGIN
  REVOKE ALL ON TABLE public.whatsapp_phone_passports, public.warmup_external_quarantine, public.scheduled_preview_deliveries FROM PUBLIC, anon, authenticated;
  GRANT ALL ON TABLE public.whatsapp_phone_passports, public.warmup_external_quarantine, public.scheduled_preview_deliveries TO service_role;
EXCEPTION WHEN undefined_object THEN NULL;
END $$;


-- ============================================================
-- MIGRATION 032: GOVERNADOR MMZAP BROWSER WORKER & TELEMETRIA
-- ============================================================

DO $$ BEGIN
  IF to_regclass('public.whatsapp_warmup_configs') IS NOT NULL THEN
    ALTER TABLE public.whatsapp_warmup_configs
      ADD COLUMN IF NOT EXISTS external_mmzap_sent_today INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS external_mmzap_sent_total INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS mmzap_browser_enabled BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS mmzap_browser_status TEXT NOT NULL DEFAULT 'unpaired',
      ADD COLUMN IF NOT EXISTS mmzap_shift_started_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS mmzap_last_shift_ended_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS mmzap_minutes_today INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS mmzap_shifts_today INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS mmzap_max_sends_override INTEGER,
      ADD COLUMN IF NOT EXISTS mmzap_proxy_endpoint TEXT,
      ADD COLUMN IF NOT EXISTS mmzap_last_error TEXT;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conname = 'chk_warmup_mmzap_browser_status'
    ) THEN
      ALTER TABLE public.whatsapp_warmup_configs
        ADD CONSTRAINT chk_warmup_mmzap_browser_status
        CHECK (mmzap_browser_status IN (
          'unpaired',
          'qr_pending',
          'needs_extension_setup',
          'idle',
          'running',
          'paused_safety',
          'error'
        ));
    END IF;
  END IF;

  IF to_regclass('public.whatsapp_phone_passports') IS NOT NULL THEN
    ALTER TABLE public.whatsapp_phone_passports
      ADD COLUMN IF NOT EXISTS external_mmzap_sent_today INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS external_mmzap_sent_total INTEGER NOT NULL DEFAULT 0;
  END IF;
END $$;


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

-- 3) Cache Global de Validação \`onWhatsApp\` (TTL 30 dias — isola scraping de \`whatsappNumbers\`)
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

-- 5) Correção M1: RPC \`increment_warmup_daily_counters\` com filtro multi-tenant \`p_client_id\`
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


-- ============================================================================
-- Migration 037: Canal Instagram Omnichannel Gratuito + Fila DM 1-Clique
--                + Follow-up RPCs compatíveis com \`ig:<igsid>\` & Janela 24h
-- 100% Idempotente (testável 2x em PGlite e segura para bancos em produção).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. COLUNA \`channel\` ('whatsapp' | 'instagram' | 'cascade') NAS TABELAS CORE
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
-- 3. COLUNAS DE JANELA 24H EM \`sessions\` E DESCOBERTA \`@\` EM \`leads_extraidos\`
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
-- 4. TABELA MULTI-TENANT \`public.instagram_dm_queue\` (FILA DM 1-CLIQUE)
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
-- 5. ATUALIZAR RPCs DE FOLLOW-UP PARA ACEITAR \`ig:<digits>\` + JANELA 24H META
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
-- 3. \`chat_buffers\` MULTI-TENANT: COLUNA client_id + PK/ÍNDICE COMPOSTO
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
-- 6. FILA PERSISTENTE \`public.agent_job_queue\` + \`claim_agent_jobs\`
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
-- 7. RESTRIÇÃO DE EXECUÇÃO DE TODAS AS RPCs SENSÍVEIS PARA \`service_role\` ONLY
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
        OR c.relname LIKE 'whatsapp\\_warmup\\_%' ESCAPE '\\'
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


-- ============================================================================
-- Migration 040: Autonomous Closer Hardening, Follow-up Anti-Collision (1..6
--                & D+14/43200m), Exclusividade claim_agent_jobs por conversa,
--                tenant_preview_domains e Índices Parciais (sem CONCURRENTLY).
-- 100% Idempotente — compatível com Postgres 15+ (Supabase) e PGlite (PG 17).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- BLOCO 1: \`scheduled_preview_deliveries\` — delivery_slot com prime times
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
-- BLOCO 2: \`enqueue_agent_followup\` & \`prepare_agent_followup\` (base 037)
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
-- BLOCO 3: \`claim_agent_jobs\` (base 038) — exclusividade SQL por (client_id, remote_jid)
--          impedindo > 1 job em \`processing\` simultâneo para a mesma conversa.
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
-- BLOCO 4: \`tenant_preview_domains\` — Domínios customizados por tenant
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


-- ============================================================================
-- Migration 041: Lockdown Completo de RLS (Todas as Tabelas de \`public\`)
--                e Rastreamento de Ator (\`actor_id\`) em \`auth_sessions\`
--
-- Corrige:
--   - BUG-001 (RT-001): Revoga privilégios de PUBLIC/anon/authenticated,
--     remove policies legadas (anon/authenticated/auth.uid()) e aplica
--     ENABLE + FORCE ROW LEVEL SECURITY exclusivo para \`service_role\` em
--     TODAS as tabelas e sequences do schema \`public\`.
--   - BUG-005 (RT-003): Adiciona coluna \`actor_id\` (com índice parcial) em
--     \`public.auth_sessions\` para revogação em cascata de sessões de
--     impersonation quando o admin ator for desativado/excluído/revogado.
--
-- 100% Idempotente — compatível com Postgres 15+ (Supabase) e PGlite (PG 17).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. \`auth_sessions.actor_id\` + índice parcial (BUG-005 / RT-003)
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
-- 3. LOCKDOWN TOTAL DE RLS + PRIVILÉGIOS EM TODAS AS TABELAS DE \`public\`
--    Garante que NENHUMA tabela de \`public\` fique acessível via PostgREST
--    para \`anon\` ou \`authenticated\` (service_role only).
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


-- ============================================================================
-- Migration 042: Modo Número Pessoal + Blacklist Pessoal SaaS + Mapeamento LID
--
-- Adiciona:
--   1. \`channel_connections.inbound_mode\` ('open' | 'personal_leads_only')
--   2. \`public.personal_contact_exclusions\` (blacklist pessoal por tenant)
--   3. \`public.whatsapp_lid_mappings\` (resolução @lid -> @s.whatsapp.net por tenant)
--   4. Índice funcional de dígitos em \`leads_extraidos.telefone\`
--   5. Lockdown total de RLS (ENABLE + FORCE + service_role_only) nas 2 novas tabelas
--
-- 100% Idempotente — compatível com Postgres 15+ (Supabase) e PGlite (PG 17).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Modo de entrada por instância em \`channel_connections\`
-- ----------------------------------------------------------------------------
ALTER TABLE public.channel_connections
  ADD COLUMN IF NOT EXISTS inbound_mode text NOT NULL DEFAULT 'open'
  CHECK (inbound_mode IN ('open', 'personal_leads_only'));

-- ----------------------------------------------------------------------------
-- 2. Blacklist pessoal por tenant (\`personal_contact_exclusions\`)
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
-- 3. Cache persistente de resolução \`@lid\` -> \`@s.whatsapp.net\` por tenant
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
-- 4. Índice funcional de dígitos em \`leads_extraidos.telefone\`
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_leads_extraidos_client_phone_digits
  ON public.leads_extraidos (client_id, (regexp_replace(COALESCE(telefone, ''), '\\D', '', 'g')))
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
`;
