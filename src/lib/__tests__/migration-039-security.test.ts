import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const canonicalSql = readFileSync(resolve(process.cwd(), "migrations/SETUP_COMPLETO.sql"), "utf8");
const websiteSql = readFileSync(resolve(process.cwd(), "migrations/016_website_studio.sql"), "utf8");
const enterprise024Sql = readFileSync(resolve(process.cwd(), "migrations/024_enterprise_security_hardening.sql"), "utf8");
const warmup026Sql = readFileSync(resolve(process.cwd(), "migrations/026_whatsapp_warmup.sql"), "utf8");
const warmup028Sql = readFileSync(resolve(process.cwd(), "migrations/028_whatsapp_warmup_swarm_groups.sql"), "utf8");
const warmup031Sql = readFileSync(resolve(process.cwd(), "migrations/031_warmup_passport_and_mentor.sql"), "utf8");
const warmup032Sql = readFileSync(resolve(process.cwd(), "migrations/032_mmzap_browser_governor.sql"), "utf8");
const migration039Sql = readFileSync(resolve(process.cwd(), "migrations/039_saas_security_and_bugfixes.sql"), "utf8");

function extractTableDdl(table: string): string {
  const match = canonicalSql.match(
    new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table} \\([\\s\\S]*?\\n\\);`),
  );
  if (!match) throw new Error(`Tabela canônica ausente em SETUP_COMPLETO.sql: ${table}`);
  return match[0];
}

const HARDENED_TABLES = [
  "website_settings",
  "website_revisions",
  "website_assets",
  "website_builds",
  "website_deployments",
  "website_domains",
  "website_form_submissions",
  "website_usage",
  "website_rate_limits",
  "website_workers",
  "kanban_columns",
  "ai_organizer_runs",
  "website_run_activities",
  "messages",
  "historico_ia_leads",
  "whatsapp_warmup_configs",
  "whatsapp_warmup_logs",
  "whatsapp_warmup_conversations",
  "whatsapp_warmup_groups",
  "whatsapp_warmup_group_members",
  "whatsapp_anchor_contacts",
  "phone_wa_validation_cache",
] as const;

describe("migration 039_saas_security_and_bugfixes (PGlite)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT NULL::uuid';
      CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS 'SELECT ''service_role''::text';
      CREATE SCHEMA IF NOT EXISTS storage;
      CREATE TABLE storage.buckets(id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      CREATE TABLE storage.objects(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text);
      ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    `);

    for (const tbl of [
      "clients",
      "leads_extraidos",
      "contacts",
      "appointments",
      "campaigns",
      "campaign_targets",
      "chat_buffers",
      "kanban_columns",
      "ai_organizer_runs",
      "messages",
      "historico_ia_leads",
    ]) {
      await db.exec(extractTableDdl(tbl));
    }

    await db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_client_jid_test ON public.leads_extraidos(client_id, "remoteJid");');
    await db.exec("CREATE INDEX IF NOT EXISTS idx_ct_priority ON public.campaign_targets (campaign_id);");
    await db.exec("CREATE INDEX IF NOT EXISTS idx_chat_buffers_client_instance_jid ON public.chat_buffers (client_id, instance_name, remote_jid);");

    await db.exec(websiteSql);
    // Simula regressão da 024 + policies antigas da 026/028 + 017 permissiva
    await db.exec(enterprise024Sql);
    await db.exec(warmup026Sql);
    await db.exec(warmup028Sql);
    await db.exec(warmup031Sql);
    await db.exec(warmup032Sql);

    // Executa 039 duas vezes para comprovar idempotência total
    await db.exec(migration039Sql);
    await db.exec(migration039Sql);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("revoga 100% dos privilégios de anon e authenticated e ativa ENABLE + FORCE RLS em todas as tabelas-alvo", async () => {
    const privileges = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"] as const;

    for (const table of HARDENED_TABLES) {
      const { rows: rlsRows } = await db.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = $1`,
        [table],
      );
      expect(rlsRows[0], `RLS flags em ${table}`).toEqual({
        relrowsecurity: true,
        relforcerowsecurity: true,
      });

      for (const role of ["anon", "authenticated"] as const) {
        for (const priv of privileges) {
          const { rows } = await db.query<{ allowed: boolean }>(
            `SELECT has_table_privilege($1, $2, $3) AS allowed`,
            [role, `public.${table}`, priv],
          );
          expect(rows[0].allowed, `${role} não pode ter ${priv} em ${table}`).toBe(false);
        }
      }

      const { rows: badPolicies } = await db.query<{ policyname: string }>(
        `SELECT policyname
         FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = $1
           AND (
             roles::text[] && ARRAY['public', 'anon', 'authenticated']
             OR coalesce(qual, '') ~* 'auth\\.uid'
             OR coalesce(with_check, '') ~* 'auth\\.uid'
           )`,
        [table],
      );
      expect(badPolicies, `policies permissivas restantes em ${table}`).toEqual([]);
    }

    for (const role of ["anon", "authenticated"] as const) {
      await db.exec(`SET ROLE ${role}`);
      try {
        for (const table of HARDENED_TABLES) {
          await expect(db.query(`SELECT 1 FROM public.${table} LIMIT 1`)).rejects.toThrow(/permission denied/i);
        }
      } finally {
        await db.exec("RESET ROLE");
      }
    }
  });

  it("garante website_run_activities, colunas/índices 033, colunas/tabelas/RPC 036 e remove índices redundantes", async () => {
    const { rows: activityTable } = await db.query<{ exists: string | null }>(
      `SELECT to_regclass('public.website_run_activities')::text AS exists`,
    );
    expect(activityTable[0].exists).toBe("website_run_activities");

    const { rows: idxRows } = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`,
    );
    const indexSet = new Set(idxRows.map((r) => r.indexname));
    expect(indexSet.has("idx_website_run_activities_run_id")).toBe(true);
    expect(indexSet.has("idx_website_run_activities_created_at")).toBe(true);
    expect(indexSet.has("idx_website_run_activities_type")).toBe(true);
    expect(indexSet.has("idx_campaign_targets_claim")).toBe(true);
    expect(indexSet.has("idx_warmup_logs_sender")).toBe(true);
    expect(indexSet.has("idx_warmup_logs_receiver")).toBe(true);
    expect(indexSet.has("idx_warmup_configs_client_fsm")).toBe(true);

    expect(indexSet.has("idx_ct_priority")).toBe(false);
    expect(indexSet.has("idx_chat_buffers_client_instance_jid")).toBe(false);

    const { rows: warmupCols } = await db.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'whatsapp_warmup_configs'`,
    );
    const warmupColSet = new Set(warmupCols.map((c) => c.column_name));
    for (const col of [
      "cohort",
      "meta_fsm_state",
      "meta_trust_index",
      "qr_paired_at",
      "last_phone_checkin_at",
      "outbound_ramp_step",
      "permanently_banned",
    ]) {
      expect(warmupColSet.has(col), `coluna ${col} em whatsapp_warmup_configs`).toBe(true);
    }

    const { rows: contactCols } = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'contacts'`,
    );
    expect(contactCols.map((c) => c.column_name)).toEqual(
      expect.arrayContaining(["preview_opened_at", "preview_open_count"]),
    );

    const { rows: rpcPriv } = await db.query<{ anon: boolean; auth: boolean; srv: boolean }>(
      `SELECT
         has_function_privilege('anon', 'public.increment_warmup_daily_counters(text,integer,integer,text,uuid)', 'EXECUTE') AS anon,
         has_function_privilege('authenticated', 'public.increment_warmup_daily_counters(text,integer,integer,text,uuid)', 'EXECUTE') AS auth,
         has_function_privilege('service_role', 'public.increment_warmup_daily_counters(text,integer,integer,text,uuid)', 'EXECUTE') AS srv`,
    );
    expect(rpcPriv[0]).toEqual({ anon: false, auth: false, srv: true });
  });
});
