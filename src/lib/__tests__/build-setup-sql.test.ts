import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { PGlite } from "@electric-sql/pglite";
import { SETUP_SQL } from "../setup-sql";

const scriptPath = resolve(process.cwd(), "scripts/build-setup-sql.mjs");
const readSql = (relPath: string) => readFileSync(resolve(process.cwd(), relPath), "utf8").replace(/\r\n/g, "\n");
const websiteSql = readSql("migrations/016_website_studio.sql");
const completionGuardSql = readSql("migrations/017_website_studio_completion_guard.sql");
const websiteActivityLogsSql = readSql("migrations/017_website_activity_logs.sql");
const dashboardTasksSql = readSql("migrations/017_dashboard_tasks.sql");
const followupsTableSql = readSql("migrations/018_agent_followups_FINAL.sql");
const impeccableSql = readSql("migrations/018_enable_impeccable_skill.sql");
const removeDupImpeccableSql = readSql("migrations/019_remove_duplicate_impeccable.sql");
const backupConfigSql = readSql("migrations/019_backup_config.sql");
const backupSecurityRunsSql = readSql("migrations/020_backup_security_runs.sql");
const followupClaimsSql = readSql("migrations/021_agent_followup_claims.sql");
const backupDiagnosticsSql = readSql("migrations/022_backup_diagnostics.sql");
const performanceLeadsSql = readSql("migrations/023_performance_leads_indexes.sql");
const enterpriseSecuritySql = readSql("migrations/024_enterprise_security_hardening.sql");
const previaSql = readSql("migrations/025_prospeccao_autonoma_previa.sql");
const warmupSql = readSql("migrations/026_whatsapp_warmup.sql");
const warmupFixSql = readSql("migrations/027_whatsapp_warmup_schema_fix.sql");
const warmupSwarmSql = readSql("migrations/028_whatsapp_warmup_swarm_groups.sql");
const followupRescheduleSql = readSql("migrations/029_followup_reschedule.sql");
const proxyPoolSql = readSql("migrations/030_proxy_pool.sql");
const warmupPassportSql = readSql("migrations/031_warmup_passport_and_mentor.sql");
const mmzapGovernorSql = readSql("migrations/032_mmzap_browser_governor.sql");
const perfConversionSql = readSql("migrations/033_performance_and_conversion_indexes.sql");
const metaAwareWarmupSql = readSql("migrations/036_meta_aware_warmup.sql");
const instagramChannelSql = readSql("migrations/037_instagram_channel.sql");
const enterpriseHardeningScaleSql = readSql("migrations/038_agent_enterprise_hardening_scale.sql");
const saasSecurityAndBugfixesSql = readSql("migrations/039_saas_security_and_bugfixes.sql");
const autonomousCloserAndFollowupSql = readSql("migrations/040_autonomous_closer_and_followup_hardening.sql");
const lockdownRemainingRlsSql = readSql("migrations/041_lockdown_remaining_rls_and_actor_sessions.sql");
const personalNumberModeSql = readSql("migrations/042_personal_number_mode.sql");
const tempDirs: string[] = [];

const expectedAppendedBody = [
  websiteSql.trim(),
  completionGuardSql.trim(),
  websiteActivityLogsSql.trim(),
  dashboardTasksSql.trim(),
  followupsTableSql.trim(),
  impeccableSql.trim(),
  removeDupImpeccableSql.trim(),
  backupConfigSql.trim(),
  backupSecurityRunsSql.trim(),
  followupClaimsSql.trim(),
  backupDiagnosticsSql.trim(),
  performanceLeadsSql.trim(),
  enterpriseSecuritySql.trim(),
  previaSql.trim(),
  warmupSql.trim(),
  warmupFixSql.trim(),
  warmupSwarmSql.trim(),
  followupRescheduleSql.trim(),
  proxyPoolSql.trim(),
  warmupPassportSql.trim(),
  mmzapGovernorSql.trim(),
  perfConversionSql.trim(),
  metaAwareWarmupSql.trim(),
  instagramChannelSql.trim(),
  enterpriseHardeningScaleSql.trim(),
  saasSecurityAndBugfixesSql.trim(),
  autonomousCloserAndFollowupSql.trim(),
  lockdownRemainingRlsSql.trim(),
  personalNumberModeSql.trim(),
].join("\n\n\n");

function writeAllAppendedMigrations(cwd: string): void {
  writeFileSync(join(cwd, "migrations", "016_website_studio.sql"), websiteSql, "utf8");
  writeFileSync(join(cwd, "migrations", "017_website_studio_completion_guard.sql"), completionGuardSql, "utf8");
  writeFileSync(join(cwd, "migrations", "017_website_activity_logs.sql"), websiteActivityLogsSql, "utf8");
  writeFileSync(join(cwd, "migrations", "017_dashboard_tasks.sql"), dashboardTasksSql, "utf8");
  writeFileSync(join(cwd, "migrations", "018_agent_followups_FINAL.sql"), followupsTableSql, "utf8");
  writeFileSync(join(cwd, "migrations", "018_enable_impeccable_skill.sql"), impeccableSql, "utf8");
  writeFileSync(join(cwd, "migrations", "019_remove_duplicate_impeccable.sql"), removeDupImpeccableSql, "utf8");
  writeFileSync(join(cwd, "migrations", "019_backup_config.sql"), backupConfigSql, "utf8");
  writeFileSync(join(cwd, "migrations", "020_backup_security_runs.sql"), backupSecurityRunsSql, "utf8");
  writeFileSync(join(cwd, "migrations", "021_agent_followup_claims.sql"), followupClaimsSql, "utf8");
  writeFileSync(join(cwd, "migrations", "022_backup_diagnostics.sql"), backupDiagnosticsSql, "utf8");
  writeFileSync(join(cwd, "migrations", "023_performance_leads_indexes.sql"), performanceLeadsSql, "utf8");
  writeFileSync(join(cwd, "migrations", "024_enterprise_security_hardening.sql"), enterpriseSecuritySql, "utf8");
  writeFileSync(join(cwd, "migrations", "025_prospeccao_autonoma_previa.sql"), previaSql, "utf8");
  writeFileSync(join(cwd, "migrations", "026_whatsapp_warmup.sql"), warmupSql, "utf8");
  writeFileSync(join(cwd, "migrations", "027_whatsapp_warmup_schema_fix.sql"), warmupFixSql, "utf8");
  writeFileSync(join(cwd, "migrations", "028_whatsapp_warmup_swarm_groups.sql"), warmupSwarmSql, "utf8");
  writeFileSync(join(cwd, "migrations", "029_followup_reschedule.sql"), followupRescheduleSql, "utf8");
  writeFileSync(join(cwd, "migrations", "030_proxy_pool.sql"), proxyPoolSql, "utf8");
  writeFileSync(join(cwd, "migrations", "031_warmup_passport_and_mentor.sql"), warmupPassportSql, "utf8");
  writeFileSync(join(cwd, "migrations", "032_mmzap_browser_governor.sql"), mmzapGovernorSql, "utf8");
  writeFileSync(join(cwd, "migrations", "033_performance_and_conversion_indexes.sql"), perfConversionSql, "utf8");
  writeFileSync(join(cwd, "migrations", "036_meta_aware_warmup.sql"), metaAwareWarmupSql, "utf8");
  writeFileSync(join(cwd, "migrations", "037_instagram_channel.sql"), instagramChannelSql, "utf8");
  writeFileSync(join(cwd, "migrations", "038_agent_enterprise_hardening_scale.sql"), enterpriseHardeningScaleSql, "utf8");
  writeFileSync(join(cwd, "migrations", "039_saas_security_and_bugfixes.sql"), saasSecurityAndBugfixesSql, "utf8");
  writeFileSync(
    join(cwd, "migrations", "040_autonomous_closer_and_followup_hardening.sql"),
    autonomousCloserAndFollowupSql,
    "utf8",
  );
  writeFileSync(
    join(cwd, "migrations", "041_lockdown_remaining_rls_and_actor_sessions.sql"),
    lockdownRemainingRlsSql,
    "utf8",
  );
  writeFileSync(
    join(cwd, "migrations", "042_personal_number_mode.sql"),
    personalNumberModeSql,
    "utf8",
  );
}

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "painel-build-sql-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("scripts/build-setup-sql.mjs", () => {
  it("gera setup-sql.ts exclusivamente da migration canônica", () => {
    const cwd = makeTempProject();
    mkdirSync(join(cwd, "migrations"), { recursive: true });
    writeFileSync(join(cwd, "SETUP_COMPLETO.sql"), "SELECT 'RAIZ_ERRADA';\n", "utf8");
    writeFileSync(join(cwd, "migrations", "SETUP_COMPLETO.sql"), "SELECT 'CANONICA';\n", "utf8");
    writeAllAppendedMigrations(cwd);

    const result = spawnSync(process.execPath, [scriptPath], { cwd, encoding: "utf8" });

    expect(result.status).toBe(0);
    const generated = readFileSync(join(cwd, "src", "lib", "setup-sql.ts"), "utf8");
    expect(generated).toContain("SELECT 'CANONICA'");
    expect(generated).not.toContain("RAIZ_ERRADA");
    expect(generated).toContain("migrations/SETUP_COMPLETO.sql");
    const sql = runInNewContext(generated.replace("export const SETUP_SQL =", "globalThis.sql =")) as string;
    expect(sql).toBe(
      `SELECT 'CANONICA';\n\n\n${expectedAppendedBody}\n`,
    );
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.website_complete_run");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.reschedule_agent_followup");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.claim_backup_run");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.claim_next_proxy");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.whatsapp_phone_passports");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.instagram_dm_queue");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.agent_job_queue");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.claim_agent_jobs");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.website_run_activities");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.personal_contact_exclusions");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.whatsapp_lid_mappings");
    expect(sql).toContain("idx_campaign_targets_claim");
    expect(sql).toContain("meta_fsm_state");
    expect(sql).toContain("increment_warmup_daily_counters");
  });

  it("preserva as fontes SQL reais no round-trip e gera saída determinística", () => {
    const cwd = makeTempProject();
    const canonical = readSql("migrations/SETUP_COMPLETO.sql");
    mkdirSync(join(cwd, "migrations"));
    writeFileSync(join(cwd, "migrations", "SETUP_COMPLETO.sql"), canonical);
    writeAllAppendedMigrations(cwd);

    expect(spawnSync(process.execPath, [scriptPath], { cwd, encoding: "utf8" }).status).toBe(0);
    const output = join(cwd, "src", "lib", "setup-sql.ts");
    const generated = readFileSync(output, "utf8");
    const sql = runInNewContext(generated.replace("export const SETUP_SQL =", "globalThis.sql =")) as string;
    expect(sql).toBe(
      `${canonical}\n\n${expectedAppendedBody}\n`,
    );
    expect(spawnSync(process.execPath, [scriptPath], { cwd, encoding: "utf8" }).status).toBe(0);
    expect(readFileSync(output, "utf8")).toBe(generated);
  });

  it("não duplica o SQL completo, mas não confunde uma função isolada com a migration", () => {
    const cwd = makeTempProject();
    mkdirSync(join(cwd, "migrations"));
    writeAllAppendedMigrations(cwd);
    const base = join(cwd, "migrations", "SETUP_COMPLETO.sql");
    writeFileSync(base, websiteSql);
    expect(spawnSync(process.execPath, [scriptPath], { cwd, encoding: "utf8" }).status).toBe(0);
    let generated = readFileSync(join(cwd, "src", "lib", "setup-sql.ts"), "utf8");
    expect(generated.match(/CREATE TABLE IF NOT EXISTS public.website_settings/g)).toHaveLength(1);
    writeFileSync(base, "CREATE OR REPLACE FUNCTION public.website_create_project");
    expect(spawnSync(process.execPath, [scriptPath], { cwd, encoding: "utf8" }).status).toBe(0);
    generated = readFileSync(join(cwd, "src", "lib", "setup-sql.ts"), "utf8");
    expect(generated).toContain("CREATE OR REPLACE FUNCTION public.website_finish_deployment");
  });

  it("aborta sem a migration do Studio e preserva a saída existente", () => {
    const cwd = makeTempProject();
    mkdirSync(join(cwd, "migrations"));
    mkdirSync(join(cwd, "src", "lib"), { recursive: true });
    writeFileSync(join(cwd, "migrations", "SETUP_COMPLETO.sql"), "SELECT 1;");
    const output = join(cwd, "src", "lib", "setup-sql.ts");
    writeFileSync(output, "ANTIGO");
    const result = spawnSync(process.execPath, [scriptPath], { cwd, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("016_website_studio.sql não encontrado");
    expect(readFileSync(output, "utf8")).toBe("ANTIGO");
  });

  it("aborta sem a migration 018 e preserva a saída existente", () => {
    const cwd = makeTempProject();
    mkdirSync(join(cwd, "migrations"));
    mkdirSync(join(cwd, "src", "lib"), { recursive: true });
    writeFileSync(join(cwd, "migrations", "SETUP_COMPLETO.sql"), "SELECT 1;");
    writeFileSync(join(cwd, "migrations", "016_website_studio.sql"), websiteSql);
    writeFileSync(join(cwd, "migrations", "017_website_studio_completion_guard.sql"), completionGuardSql);
    writeFileSync(join(cwd, "migrations", "017_website_activity_logs.sql"), websiteActivityLogsSql);
    writeFileSync(join(cwd, "migrations", "017_dashboard_tasks.sql"), dashboardTasksSql);
    writeFileSync(join(cwd, "migrations", "018_agent_followups_FINAL.sql"), followupsTableSql);
    const output = join(cwd, "src", "lib", "setup-sql.ts");
    writeFileSync(output, "ANTIGO");

    const result = spawnSync(process.execPath, [scriptPath], { cwd, encoding: "utf8" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("018_enable_impeccable_skill.sql não encontrado");
    expect(readFileSync(output, "utf8")).toBe("ANTIGO");
  });

  it("aborta sem a migration de warmup e preserva a saída existente", () => {
    const cwd = makeTempProject();
    mkdirSync(join(cwd, "migrations"));
    mkdirSync(join(cwd, "src", "lib"), { recursive: true });
    writeFileSync(join(cwd, "migrations", "SETUP_COMPLETO.sql"), "SELECT 1;");
    writeFileSync(join(cwd, "migrations", "016_website_studio.sql"), websiteSql);
    writeFileSync(join(cwd, "migrations", "017_website_studio_completion_guard.sql"), completionGuardSql);
    writeFileSync(join(cwd, "migrations", "017_website_activity_logs.sql"), websiteActivityLogsSql);
    writeFileSync(join(cwd, "migrations", "017_dashboard_tasks.sql"), dashboardTasksSql);
    writeFileSync(join(cwd, "migrations", "018_agent_followups_FINAL.sql"), followupsTableSql);
    writeFileSync(join(cwd, "migrations", "018_enable_impeccable_skill.sql"), impeccableSql);
    writeFileSync(join(cwd, "migrations", "019_remove_duplicate_impeccable.sql"), removeDupImpeccableSql);
    writeFileSync(join(cwd, "migrations", "019_backup_config.sql"), backupConfigSql);
    writeFileSync(join(cwd, "migrations", "020_backup_security_runs.sql"), backupSecurityRunsSql);
    writeFileSync(join(cwd, "migrations", "021_agent_followup_claims.sql"), followupClaimsSql);
    writeFileSync(join(cwd, "migrations", "022_backup_diagnostics.sql"), backupDiagnosticsSql);
    writeFileSync(join(cwd, "migrations", "023_performance_leads_indexes.sql"), performanceLeadsSql);
    writeFileSync(join(cwd, "migrations", "024_enterprise_security_hardening.sql"), enterpriseSecuritySql);
    writeFileSync(join(cwd, "migrations", "025_prospeccao_autonoma_previa.sql"), previaSql);
    const output = join(cwd, "src", "lib", "setup-sql.ts");
    writeFileSync(output, "ANTIGO");

    const result = spawnSync(process.execPath, [scriptPath], { cwd, encoding: "utf8" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("026_whatsapp_warmup.sql não encontrado");
    expect(readFileSync(output, "utf8")).toBe("ANTIGO");
  });

  it("a fonte canônica inclui colunas incrementais exigidas pelo runtime", () => {
    const canonical = readFileSync(resolve(process.cwd(), "migrations", "SETUP_COMPLETO.sql"), "utf8");

    expect(canonical).toMatch(/openrouter_keys\s+jsonb/i);
    expect(canonical).toMatch(/nvidia_accounts\s+jsonb/i);
    expect(canonical).toMatch(/ai_combos\s+jsonb/i);
    expect(canonical).toMatch(/unique index idx_leads_extraidos_client_remotejid[\s\S]*client_id, "remoteJid"/i);
    expect(canonical).toMatch(/alter column client_id set not null/i);
    expect(canonical).toMatch(/disable_groups\s+boolean/i);
    expect(canonical).toMatch(/transcription_method\s+text/i);
    expect(canonical).toMatch(/dispatch_humanize\s+boolean/i);
    expect(canonical).toMatch(/dispatch_media_url\s+text/i);
    expect(canonical).toMatch(/humanize_messages\s+boolean/i);
    expect(canonical).toMatch(/source_status\s+text/i);
    expect(canonical).toMatch(/contacts_client_remote_jid_key[\s\S]*unique\s*\(client_id, remote_jid\)/i);
    expect(canonical).toMatch(/messages_client_message_id_key[\s\S]*unique\s*\(client_id, message_id\)/i);
    expect(canonical).toMatch(/chats_dashboard_client_message_id_key[\s\S]*unique\s*\(client_id, message_id\)/i);
    expect(canonical).toMatch(/revoke all on table public\.clients from anon, authenticated/i);
    expect(canonical).toMatch(/alter table public\.auth_sessions enable row level security/i);
  });

  it("falha sem a migration e preserva eventual saída existente", () => {
    const cwd = makeTempProject();
    const outputDir = join(cwd, "src", "lib");
    const outputPath = join(outputDir, "setup-sql.ts");
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(outputPath, "ARTEFATO_ANTIGO", "utf8");

    const result = spawnSync(process.execPath, [scriptPath], { cwd, encoding: "utf8" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("migrations/SETUP_COMPLETO.sql não encontrado");
    expect(existsSync(outputPath)).toBe(true);
    expect(readFileSync(outputPath, "utf8")).toBe("ARTEFATO_ANTIGO");
  });

  it("executa SETUP_SQL em PGlite com idempotência e valida website_run_activities, meta_fsm_state, increment_warmup_daily_counters, idx_campaign_targets_claim e 041", async () => {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE ROLE anon NOINHERIT;
        CREATE ROLE authenticated NOINHERIT;
        CREATE ROLE service_role BYPASSRLS;
        CREATE SCHEMA IF NOT EXISTS auth;
        CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT NULL::uuid';
        CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS 'SELECT ''service_role''::text';
        CREATE SCHEMA IF NOT EXISTS storage;
        CREATE TABLE storage.buckets(id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
        CREATE TABLE storage.objects(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text);
        ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
      `);

      const pgliteSql = SETUP_SQL
        .replace(/CREATE EXTENSION IF NOT EXISTS "pgcrypto";[^\n]*/g, "")
        .replace(/CREATE EXTENSION IF NOT EXISTS "vector";[^\n]*/g, "")
        .replace(/is_from_me[^\n]+,/i, "is_from_me boolean DEFAULT false,")
        .replace(/embedding\s+vector\(768\)/g, "embedding float8[]")
        .replace(/CREATE INDEX IF NOT EXISTS idx_agent_knowledge_chunks_embedding_hnsw[\s\S]*?;\n/g, "")
        .replace(/CREATE OR REPLACE FUNCTION public\.match_knowledge_chunks\([\s\S]*?GRANT EXECUTE ON FUNCTION public\.match_knowledge_chunks TO anon, authenticated, service_role;/g, "");

      // Executa 2x para garantir idempotência completa do SETUP_SQL gerado
      await db.exec(pgliteSql);
      await db.exec(pgliteSql);

      // 1) website_run_activities + RLS service_role only (017 + 039 + 041)
      const { rows: actReg } = await db.query<{ tbl: string | null }>(
        "SELECT to_regclass('public.website_run_activities')::text AS tbl",
      );
      expect(actReg[0]?.tbl).toBe("website_run_activities");

      const { rows: actRls } = await db.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'website_run_activities'`,
      );
      expect(actRls[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

      const { rows: actPriv } = await db.query<{ anon_sel: boolean; auth_ins: boolean; srv_all: boolean }>(
        `SELECT
           has_table_privilege('anon', 'public.website_run_activities', 'SELECT') AS anon_sel,
           has_table_privilege('authenticated', 'public.website_run_activities', 'INSERT') AS auth_ins,
           has_table_privilege('service_role', 'public.website_run_activities', 'INSERT') AS srv_all`,
      );
      expect(actPriv[0]).toEqual({ anon_sel: false, auth_ins: false, srv_all: true });

      const { rows: actPolicies } = await db.query<{ policyname: string; roles: string[] }>(
        `SELECT policyname, roles
         FROM pg_policies
         WHERE schemaname = 'public' AND tablename = 'website_run_activities'`,
      );
      expect(actPolicies).toEqual([
        { policyname: "website_run_activities_service_role_only", roles: ["service_role"] },
      ]);

      // 2) meta_fsm_state em whatsapp_warmup_configs (036)
      const { rows: metaCol } = await db.query<{ column_name: string; column_default: string | null }>(
        `SELECT column_name, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'whatsapp_warmup_configs'
           AND column_name = 'meta_fsm_state'`,
      );
      expect(metaCol).toHaveLength(1);
      expect(metaCol[0]?.column_default).toContain("S1_QR_QUARANTINE");

      // 3) increment_warmup_daily_counters (033 -> 036) + privilégios restritos
      const { rows: fnPriv } = await db.query<{ anon: boolean; auth: boolean; srv: boolean }>(
        `SELECT
           has_function_privilege('anon', 'public.increment_warmup_daily_counters(text,integer,integer,text,uuid)', 'EXECUTE') AS anon,
           has_function_privilege('authenticated', 'public.increment_warmup_daily_counters(text,integer,integer,text,uuid)', 'EXECUTE') AS auth,
           has_function_privilege('service_role', 'public.increment_warmup_daily_counters(text,integer,integer,text,uuid)', 'EXECUTE') AS srv`,
      );
      expect(fnPriv[0]).toEqual({ anon: false, auth: false, srv: true });

      // 4) idx_campaign_targets_claim (033) + remoção de duplicata Impeccable (019)
      const { rows: idxRows } = await db.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_campaign_targets_claim'`,
      );
      expect(idxRows).toHaveLength(1);

      const { rows: impRows } = await db.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.website_skills WHERE slug = 'impeccable-design'`,
      );
      expect(Number(impRows[0]?.cnt)).toBe(1);

      // 5) 041: actor_id + idx_auth_sessions_actor + lockdown total em public
      const { rows: actorCol } = await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'auth_sessions' AND column_name = 'actor_id'`,
      );
      expect(actorCol).toHaveLength(1);

      const { rows: actorIdx } = await db.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_auth_sessions_actor'`,
      );
      expect(actorIdx).toHaveLength(1);

      const { rows: permissivePolicies } = await db.query<{ tablename: string; policyname: string }>(
        `SELECT tablename, policyname
         FROM pg_policies
         WHERE schemaname = 'public'
           AND (roles::text[] && ARRAY['public', 'anon', 'authenticated'])`,
      );
      expect(permissivePolicies).toEqual([]);

      // 6) 042: inbound_mode, personal_contact_exclusions, whatsapp_lid_mappings + lockdown RLS
      const { rows: inboundCol } = await db.query<{ column_name: string; column_default: string | null }>(
        `SELECT column_name, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'channel_connections'
           AND column_name = 'inbound_mode'`,
      );
      expect(inboundCol).toHaveLength(1);
      expect(inboundCol[0]?.column_default).toContain("open");

      const { rows: personalTbls } = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname IN ('personal_contact_exclusions', 'whatsapp_lid_mappings')
         ORDER BY c.relname`,
      );
      expect(personalTbls).toEqual([
        { relname: "personal_contact_exclusions", relrowsecurity: true, relforcerowsecurity: true },
        { relname: "whatsapp_lid_mappings", relrowsecurity: true, relforcerowsecurity: true },
      ]);

      const { rows: leadDigitsIdx } = await db.query<{ indexname: string }>(
        `SELECT indexname
         FROM pg_indexes
         WHERE schemaname = 'public'
           AND indexname = 'idx_leads_extraidos_client_phone_digits'`,
      );
      expect(leadDigitsIdx).toHaveLength(1);
    } finally {
      await db.close();
    }
  }, 60_000);
});
