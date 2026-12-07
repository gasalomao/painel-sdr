import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";

const scriptPath = resolve(process.cwd(), "scripts/build-setup-sql.mjs");
const readSql = (relPath: string) => readFileSync(resolve(process.cwd(), relPath), "utf8").replace(/\r\n/g, "\n");
const websiteSql = readSql("migrations/016_website_studio.sql");
const completionGuardSql = readSql("migrations/017_website_studio_completion_guard.sql");
const dashboardTasksSql = readSql("migrations/017_dashboard_tasks.sql");
const followupsTableSql = readSql("migrations/018_agent_followups_FINAL.sql");
const impeccableSql = readSql("migrations/018_enable_impeccable_skill.sql");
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
const instagramChannelSql = readSql("migrations/037_instagram_channel.sql");
const enterpriseHardeningScaleSql = readSql("migrations/038_agent_enterprise_hardening_scale.sql");
const saasSecurityAndBugfixesSql = readSql("migrations/039_saas_security_and_bugfixes.sql");
const autonomousCloserAndFollowupSql = readSql("migrations/040_autonomous_closer_and_followup_hardening.sql");
const lockdownRemainingRlsSql = readSql("migrations/041_lockdown_remaining_rls_and_actor_sessions.sql");
const tempDirs: string[] = [];

function writeAllAppendedMigrations(cwd: string): void {
  writeFileSync(join(cwd, "migrations", "016_website_studio.sql"), websiteSql, "utf8");
  writeFileSync(join(cwd, "migrations", "017_website_studio_completion_guard.sql"), completionGuardSql, "utf8");
  writeFileSync(join(cwd, "migrations", "017_dashboard_tasks.sql"), dashboardTasksSql, "utf8");
  writeFileSync(join(cwd, "migrations", "018_agent_followups_FINAL.sql"), followupsTableSql, "utf8");
  writeFileSync(join(cwd, "migrations", "018_enable_impeccable_skill.sql"), impeccableSql, "utf8");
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
      `SELECT 'CANONICA';\n\n\n${websiteSql.trim()}\n\n\n${completionGuardSql.trim()}\n\n\n${dashboardTasksSql.trim()}\n\n\n${followupsTableSql.trim()}\n\n\n${impeccableSql.trim()}\n\n\n${backupConfigSql.trim()}\n\n\n${backupSecurityRunsSql.trim()}\n\n\n${followupClaimsSql.trim()}\n\n\n${backupDiagnosticsSql.trim()}\n\n\n${performanceLeadsSql.trim()}\n\n\n${enterpriseSecuritySql.trim()}\n\n\n${previaSql.trim()}\n\n\n${warmupSql.trim()}\n\n\n${warmupFixSql.trim()}\n\n\n${warmupSwarmSql.trim()}\n\n\n${followupRescheduleSql.trim()}\n\n\n${proxyPoolSql.trim()}\n\n\n${warmupPassportSql.trim()}\n\n\n${mmzapGovernorSql.trim()}\n\n\n${instagramChannelSql.trim()}\n\n\n${enterpriseHardeningScaleSql.trim()}\n\n\n${saasSecurityAndBugfixesSql.trim()}\n\n\n${autonomousCloserAndFollowupSql.trim()}\n\n\n${lockdownRemainingRlsSql.trim()}\n`,
    );
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.website_complete_run");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.reschedule_agent_followup");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.claim_backup_run");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.claim_next_proxy");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.whatsapp_phone_passports");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.instagram_dm_queue");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.agent_job_queue");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.claim_agent_jobs");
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
      `${canonical}\n\n${websiteSql.trim()}\n\n\n${completionGuardSql.trim()}\n\n\n${dashboardTasksSql.trim()}\n\n\n${followupsTableSql.trim()}\n\n\n${impeccableSql.trim()}\n\n\n${backupConfigSql.trim()}\n\n\n${backupSecurityRunsSql.trim()}\n\n\n${followupClaimsSql.trim()}\n\n\n${backupDiagnosticsSql.trim()}\n\n\n${performanceLeadsSql.trim()}\n\n\n${enterpriseSecuritySql.trim()}\n\n\n${previaSql.trim()}\n\n\n${warmupSql.trim()}\n\n\n${warmupFixSql.trim()}\n\n\n${warmupSwarmSql.trim()}\n\n\n${followupRescheduleSql.trim()}\n\n\n${proxyPoolSql.trim()}\n\n\n${warmupPassportSql.trim()}\n\n\n${mmzapGovernorSql.trim()}\n\n\n${instagramChannelSql.trim()}\n\n\n${enterpriseHardeningScaleSql.trim()}\n\n\n${saasSecurityAndBugfixesSql.trim()}\n\n\n${autonomousCloserAndFollowupSql.trim()}\n\n\n${lockdownRemainingRlsSql.trim()}\n`,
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
    writeFileSync(join(cwd, "migrations", "017_dashboard_tasks.sql"), dashboardTasksSql);
    writeFileSync(join(cwd, "migrations", "018_agent_followups_FINAL.sql"), followupsTableSql);
    writeFileSync(join(cwd, "migrations", "018_enable_impeccable_skill.sql"), impeccableSql);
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
});
