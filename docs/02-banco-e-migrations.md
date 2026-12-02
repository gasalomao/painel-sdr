# 02 — Banco de Dados, Migrations e RLS

Este documento descreve a fonte única de verdade do schema PostgreSQL, a ordem oficial de aplicação das migrations, o papel do gerador `sql:build`, o modelo de **RLS server-only** e a validação offline com **PGlite**.

---

## 1. Fonte de Verdade do Schema

A pasta [`migrations/`](../migrations) contém arquivos históricos e incrementais. A **ordem canônica e oficial** de composição do banco está codificada em [`scripts/build-setup-sql.mjs`](../scripts/build-setup-sql.mjs):

1. **Base consolidada:** [`migrations/SETUP_COMPLETO.sql`](../migrations/SETUP_COMPLETO.sql)
2. **`APPENDED_MIGRATIONS` (em ordem exata):**
   1. `016_website_studio.sql`
   2. `017_website_studio_completion_guard.sql`
   3. `017_dashboard_tasks.sql`
   4. `018_agent_followups_FINAL.sql`
   5. `018_enable_impeccable_skill.sql`
   6. `019_backup_config.sql`
   7. `020_backup_security_runs.sql`
   8. `021_agent_followup_claims.sql`
   9. `022_backup_diagnostics.sql`
   10. `023_performance_leads_indexes.sql`
   11. `024_enterprise_security_hardening.sql`
   12. `025_prospeccao_autonoma_previa.sql`
   13. `026_whatsapp_warmup.sql`
   14. `027_whatsapp_warmup_schema_fix.sql`
   15. `028_whatsapp_warmup_swarm_groups.sql`
   16. `029_followup_reschedule.sql`
   17. `030_proxy_pool.sql`
   18. `031_warmup_passport_and_mentor.sql`
   19. `032_mmzap_browser_governor.sql`
   20. `037_instagram_channel.sql`
   21. `038_agent_enterprise_hardening_scale.sql`
   22. `039_saas_security_and_bugfixes.sql`

> **Importante:** migrations antigas anteriores à `016` já estão incorporadas em `SETUP_COMPLETO.sql`. As migrations `033` e `036` foram consolidadas de forma transacional e compatível com PGlite dentro da [`039_saas_security_and_bugfixes.sql`](../migrations/039_saas_security_and_bugfixes.sql).

---

## 2. Como Funciona `npm run sql:build`

O script [`scripts/build-setup-sql.mjs`](../scripts/build-setup-sql.mjs):
1. Lê `migrations/SETUP_COMPLETO.sql`.
2. Anexa de forma idempotente cada arquivo de `APPENDED_MIGRATIONS` que ainda não esteja contido no texto base.
3. Escapa template literals e grava o arquivo gerado `src/lib/setup-sql.ts` (consumido por `GET /api/setup-db` para inspeção pelo Admin).
4. É executado automaticamente antes de todo build (`"build": "node scripts/build-setup-sql.mjs && next build"`).

Nunca edite `src/lib/setup-sql.ts` manualmente; altere os arquivos em `migrations/` e rode `npm run sql:build`.

---

## 3. Modelo de Segurança: RLS Server-Only

Diferente de arquiteturas que expõem PostgREST diretamente ao navegador com `anon` JWT do Supabase Auth, o Painel SDR usa **autenticação própria** (`clients` + `auth_sessions`) e **acesso exclusivo via `service_role` no backend**.

### Evolução das Migrations de Hardening

- **`024_enterprise_security_hardening.sql`:**
  - Revoga `CREATE` no schema `public` e `TRUNCATE/REFERENCES/TRIGGER` de `PUBLIC`, `anon` e `authenticated`.
  - Ativa RLS em tabelas server-only (`clients`, `auth_sessions`, `ai_organizer_config`, `provider_credentials`, `app_settings`, `backup_*`, `website_*`, etc.).
  - Instala o trigger `enforce_tenant_immutability()` em todas as tabelas com `client_id` para impedir alteração de tenant por roles não privilegiadas.
  - Move extensões `vector` e `pg_trgm` para o schema `extensions` e fixa `search_path` nas funções.
- **`038_agent_enterprise_hardening_scale.sql`:**
  - Fecha 23 tabelas operacionais e de telemetria (`agent_settings`, `agent_stages`, `agent_knowledge`, `agent_knowledge_chunks`, `channel_connections`, `sessions`, `contacts`, `chats_dashboard`, `leads_extraidos`, `appointments`, `automations`, `campaigns`, `followup_*`, `webhook_logs`, `ai_token_usage`, `instagram_*`, `chat_buffers`) para acesso exclusivo de `service_role` (agora que o frontend consome Realtime via SSE `/api/realtime/stream`).
  - Torna `chat_buffers` multi-tenant com PK composta `(client_id, instance_name, remote_jid)`.
  - Cria índices compostos de escala e a tabela/RPC de fila persistente `agent_job_queue` + `claim_agent_jobs` (`FOR UPDATE SKIP LOCKED`), além de `get_tenant_monthly_ai_usage_summary` e `prune_old_webhook_logs`.
  - Restringe `EXECUTE` de todas as RPCs sensíveis (incluindo `match_knowledge_chunks`, que agora exige `p_client_id` obrigatório) para `service_role`.
- **`039_saas_security_and_bugfixes.sql`:**
  - Garante `website_run_activities`, índices/colunas pendentes da `033` e `036` (FSM de warmup, `whatsapp_anchor_contacts`, `phone_wa_validation_cache` e RPC `increment_warmup_daily_counters`).
  - Corrige regressão de RLS aplicando `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`, `REVOKE ALL` de `PUBLIC`/`anon`/`authenticated` e policy exclusiva de `service_role` em todas as tabelas `website_*`, `whatsapp_warmup_*`, `kanban_columns`, `ai_organizer_runs`, `messages` e `historico_ia_leads`.

---

## 4. Verificação Offline com PGlite

O projeto utiliza `@electric-sql/pglite` nos testes Vitest (`src/lib/__tests__/*-sql.test.ts`, incluindo `migration-039-security.test.ts`) para validar:
- Idempotência e sintaxe das migrations em PostgreSQL 17 real embutido (WASM)
- Bloqueio efetivo de leitura/escrita quando a sessão muda para `SET ROLE anon` ou `SET ROLE authenticated`
- Integridade de constraints, triggers e RPCs (`claim_agent_jobs`, `increment_warmup_daily_counters`, etc.)

Para rodar esses testes localmente sem precisar de um banco externo:

```bash
TZ=UTC npm test
```

Para conferir manualmente colunas básicas de migrations antigas contra um Supabase ativo, também existe o utilitário somente-leitura [`scripts/check-migrations.mjs`](../scripts/check-migrations.mjs).
