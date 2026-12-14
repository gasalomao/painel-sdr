// Gera src/lib/setup-sql.ts a partir de migrations/SETUP_COMPLETO.sql.
// Rode: node scripts/build-setup-sql.mjs
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";

const root = process.cwd();
const sqlPath = join(root, "migrations", "SETUP_COMPLETO.sql");
const outPath = join(root, "src", "lib", "setup-sql.ts");

if (!existsSync(sqlPath)) {
  console.error("[build-setup-sql] migrations/SETUP_COMPLETO.sql não encontrado — geração abortada.");
  process.exit(1);
}

const APPENDED_MIGRATIONS = [
  "016_website_studio.sql",
  "017_website_studio_completion_guard.sql",
  "017_website_activity_logs.sql",
  "017_dashboard_tasks.sql",
  "018_agent_followups_FINAL.sql",
  "018_enable_impeccable_skill.sql",
  "019_remove_duplicate_impeccable.sql",
  "019_backup_config.sql",
  "020_backup_security_runs.sql",
  "021_agent_followup_claims.sql",
  "022_backup_diagnostics.sql",
  "023_performance_leads_indexes.sql",
  "024_enterprise_security_hardening.sql",
  "025_prospeccao_autonoma_previa.sql",
  "026_whatsapp_warmup.sql",
  "027_whatsapp_warmup_schema_fix.sql",
  "028_whatsapp_warmup_swarm_groups.sql",
  "029_followup_reschedule.sql",
  "030_proxy_pool.sql",
  "031_warmup_passport_and_mentor.sql",
  "032_mmzap_browser_governor.sql",
  "033_performance_and_conversion_indexes.sql",
  "036_meta_aware_warmup.sql",
  "037_instagram_channel.sql",
  "038_agent_enterprise_hardening_scale.sql",
  "039_saas_security_and_bugfixes.sql",
  "040_autonomous_closer_and_followup_hardening.sql",
  "041_lockdown_remaining_rls_and_actor_sessions.sql",
  "042_personal_number_mode.sql",
];

const normalizeEol = (text) => text.replace(/\r\n/g, "\n");

let sql = normalizeEol(readFileSync(sqlPath, "utf8"));
for (const migration of APPENDED_MIGRATIONS) {
  const migrationPath = join(root, "migrations", migration);
  if (!existsSync(migrationPath)) {
    console.error(`[build-setup-sql] migrations/${migration} não encontrado — geração abortada.`);
    process.exit(1);
  }
  const incremental = normalizeEol(readFileSync(migrationPath, "utf8")).trim();
  if (!sql.includes(incremental)) sql += `\n\n${incremental}\n`;
}

// Escapa pra caber num template string (backtick) do JS.
const escaped = sql
  .replace(/\\/g, "\\\\")
  .replace(/`/g, "\\`")
  .replace(/\$\{/g, "\\${");

const contentLf = `// GERADO AUTOMATICAMENTE a partir de migrations/SETUP_COMPLETO.sql.
// Pra atualizar: edite migrations/SETUP_COMPLETO.sql e rode \`node scripts/build-setup-sql.mjs\`.
// Não edite este arquivo manualmente.

export const SETUP_SQL = \`${escaped}\`;
`;

const preserveCrlf = existsSync(outPath) && /\r\n/.test(readFileSync(outPath, "utf8"));
const content = preserveCrlf ? contentLf.replace(/\n/g, "\r\n") : contentLf;

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, content, "utf8");
console.log(`[build-setup-sql] gerou ${outPath} (${content.length} bytes)`);
