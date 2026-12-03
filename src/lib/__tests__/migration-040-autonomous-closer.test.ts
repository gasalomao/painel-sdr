// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const canonicalSql = readFileSync(resolve(process.cwd(), "migrations/SETUP_COMPLETO.sql"), "utf8");
const followups018Sql = readFileSync(resolve(process.cwd(), "migrations/018_agent_followups_FINAL.sql"), "utf8");
const followupClaims021Sql = readFileSync(resolve(process.cwd(), "migrations/021_agent_followup_claims.sql"), "utf8");
const previa025Sql = readFileSync(resolve(process.cwd(), "migrations/025_prospeccao_autonoma_previa.sql"), "utf8");
const warmup031Sql = readFileSync(resolve(process.cwd(), "migrations/031_warmup_passport_and_mentor.sql"), "utf8");
const instagram037Sql = readFileSync(resolve(process.cwd(), "migrations/037_instagram_channel.sql"), "utf8");
const hardening038Sql = readFileSync(resolve(process.cwd(), "migrations/038_agent_enterprise_hardening_scale.sql"), "utf8");
const security039Sql = readFileSync(resolve(process.cwd(), "migrations/039_saas_security_and_bugfixes.sql"), "utf8");
const migration040Sql = readFileSync(
  resolve(process.cwd(), "migrations/040_autonomous_closer_and_followup_hardening.sql"),
  "utf8",
);

function extractTableDdl(table: string): string {
  const match = canonicalSql.match(
    new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table} \\([\\s\\S]*?\\n\\);`),
  );
  if (!match) throw new Error(`Tabela canônica ausente em SETUP_COMPLETO.sql: ${table}`);
  if (table === "chats_dashboard") {
    // Fixture PGlite (PostgreSQL 17 estrito): evita referência de outra coluna em DEFAULT
    return match[0].replace(/is_from_me[^\n]+,/i, "is_from_me boolean DEFAULT false,");
  }
  return match[0];
}

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const CONTACT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const SESSION_A = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const CLAIM_1 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const ATTEMPT_1 = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";

const PREVIEW_OWED_STATUSES = [
  "PREVIA_SOLICITADA",
  "GERANDO_WORKSPACE",
  "EXECUTANDO_OPENCODE",
  "FAZENDO_DEPLOY",
  "INSPECIONANDO_QA",
  "PREVIA_RETRY_PENDENTE",
  "PREVIA_AGUARDANDO_ENTREGA",
  "PREVIA_FALHA_DEFINITIVA",
] as const;

describe("migration 040_autonomous_closer_and_followup_hardening (PGlite)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE anon NOINHERIT;
      CREATE ROLE authenticated NOINHERIT;
      CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT NULL::uuid';
      CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS 'SELECT ''service_role''::text';
    `);

    for (const tbl of [
      "clients",
      "leads_extraidos",
      "contacts",
      "sessions",
      "channel_connections",
      "agent_settings",
      "chats_dashboard",
      "app_settings",
      "ai_control",
      "automations",
      "campaigns",
      "campaign_targets",
      "ai_token_usage",
      "webhook_logs",
    ]) {
      await db.exec(extractTableDdl(tbl));
    }

    await db.exec(
      `ALTER TABLE public.chats_dashboard ADD CONSTRAINT chats_dashboard_client_message_id_key UNIQUE (client_id, message_id);`,
    );

    await db.exec(followups018Sql);
    await db.exec(followupClaims021Sql);
    await db.exec(previa025Sql);
    await db.exec(warmup031Sql);
    await db.exec(instagram037Sql);
    await db.exec(hardening038Sql);
    await db.exec(security039Sql);

    // Executa 040 duas vezes para comprovar idempotência total
    await db.exec(migration040Sql);
    await db.exec(migration040Sql);

    await db.query(
      `INSERT INTO public.clients (id, name, email, is_admin) VALUES ($1, 'Sarah Sites', 'sarah@test.local', true), ($2, 'Academia Fit', 'academia@test.local', false)`,
      [TENANT_A, TENANT_B],
    );
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("não usa CREATE INDEX CONCURRENTLY para compatibilidade com transações e PGlite", () => {
    expect(migration040Sql).not.toMatch(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY/i);
  });

  it("Bloco 1: scheduled_preview_deliveries aceita prime_0845/prime_1300/prime_1800, rejeita inválidos e blinda RLS/privilégios", async () => {
    const allowedSlots = [
      "now",
      "plus_3h",
      "evening_18h",
      "next_morning_09h",
      "prime_0845",
      "prime_1300",
      "prime_1800",
      "custom",
    ] as const;

    for (const slot of allowedSlots) {
      await db.query(
        `INSERT INTO public.scheduled_preview_deliveries (
          client_id, remote_jid, instance_name, company_name, preview_url, message_text, delivery_slot, status
        ) VALUES ($1, $2, 'inst_sarah', 'Empresa Teste', 'https://preview.example.com', 'Prévia pronta', $3, 'sent')`,
        [TENANT_A, `55119999000${allowedSlots.indexOf(slot)}@s.whatsapp.net`, slot],
      );
    }

    await expect(
      db.query(
        `INSERT INTO public.scheduled_preview_deliveries (
          client_id, remote_jid, instance_name, preview_url, message_text, delivery_slot
        ) VALUES ($1, '551199990009@s.whatsapp.net', 'inst_sarah', 'https://preview.example.com', 'msg', 'invalid_slot')`,
        [TENANT_A],
      ),
    ).rejects.toThrow(/check|delivery_slot/i);

    const rls = await db.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relrowsecurity, relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = 'scheduled_preview_deliveries'`,
    );
    expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    const policies = await db.query<{ policyname: string; roles: string[]; qual: string | null }>(
      `SELECT policyname, roles, qual
       FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'scheduled_preview_deliveries'`,
    );
    expect(policies.rows).toHaveLength(1);
    expect(policies.rows[0]).toMatchObject({
      policyname: "service_role_only",
      roles: ["service_role"],
    });
    expect(policies.rows[0]?.qual).toContain("auth.role()");

    for (const role of ["anon", "authenticated"] as const) {
      const priv = await db.query<{ sel: boolean; ins: boolean }>(
        `SELECT
           has_table_privilege($1, 'public.scheduled_preview_deliveries', 'SELECT') AS sel,
           has_table_privilege($1, 'public.scheduled_preview_deliveries', 'INSERT') AS ins`,
        [role],
      );
      expect(priv.rows[0]).toEqual({ sel: false, ins: false });

      await db.exec(`SET ROLE ${role}`);
      try {
        await expect(
          db.query("SELECT 1 FROM public.scheduled_preview_deliveries LIMIT 1"),
        ).rejects.toThrow(/permission denied/i);
      } finally {
        await db.exec("RESET ROLE");
      }
    }
  });

  it("Bloco 2: suporta passos 1..6, delay até 43200m (D+14=20160m), p_next_delay_minutes retrocompatível, anti-colisão e allow_after_human_handoff_post_preview", async () => {
    const jid = "5511988881001@s.whatsapp.net";
    const fullOptions = {
      follow_up: {
        enabled: true,
        max_attempts: 6,
        follow_up_1h_enabled: true,
        follow_up_1h_delay_minutes: 20160,
        follow_up_1h_template: "step 1",
        follow_up_4h_enabled: true,
        follow_up_4h_delay_minutes: 1440,
        follow_up_4h_template: "step 2",
        follow_up_24h_enabled: true,
        follow_up_24h_delay_minutes: 4320,
        follow_up_24h_template: "step 3",
        follow_up_48h_enabled: true,
        follow_up_48h_delay_minutes: 10080,
        follow_up_48h_template: "step 4",
        follow_up_step5_enabled: true,
        follow_up_step5_delay_minutes: 20160,
        follow_up_step5_template: "step 5",
        follow_up_step6_enabled: true,
        follow_up_step6_delay_minutes: 43200,
        follow_up_step6_template: "step 6",
      },
      followup_strategy: {
        enabled: true,
        allow_after_human_handoff_post_preview: false,
      },
    };

    await db.query(
      `INSERT INTO public.channel_connections (client_id, instance_name, agent_id, provider, status)
       VALUES ($1, 'inst_closer', 101, 'evolution', 'open')`,
      [TENANT_A],
    );
    await db.query(
      `INSERT INTO public.agent_settings (id, client_id, name, is_active, options)
       VALUES (101, $1, 'Sarah Closer', true, $2::jsonb)`,
      [TENANT_A, JSON.stringify(fullOptions)],
    );
    await db.query(
      `INSERT INTO public.contacts (id, client_id, remote_jid, phone_number)
       VALUES ($1, $2, $3, '5511988881001')`,
      [CONTACT_A, TENANT_A, jid],
    );
    await db.query(
      `INSERT INTO public.sessions (id, client_id, contact_id, agent_id, instance_name, bot_status)
       VALUES ($1, $2, $3, 101, 'inst_closer', 'bot_active')`,
      [SESSION_A, TENANT_A, CONTACT_A],
    );
    const leadRes = await db.query<{ id: number }>(
      `INSERT INTO public.leads_extraidos (client_id, "remoteJid", nome_negocio, previa_status)
       VALUES ($1, $2, 'Clínica Alpha', NULL)
       RETURNING id`,
      [TENANT_A, jid],
    );
    const leadId = leadRes.rows[0].id;

    // 1) Enqueue com D+14 (20160 min) e max_step=6
    const enqRes = await db.query<{
      f: { id: number; max_step: number; next_send_at: string; initial_sent_at: string };
    }>(
      `SELECT public.enqueue_agent_followup(
        $1::uuid, 101, $2::uuid, $3, 'inst_closer', now() - interval '25 days', $4::uuid, $5::bigint
      ) AS f`,
      [TENANT_A, SESSION_A, jid, CONTACT_A, leadId],
    );
    const followupId = enqRes.rows[0].f.id;
    expect(enqRes.rows[0].f.max_step).toBe(6);

    // 2) Bloqueia anti-colisão em TODOS os 8 estados de PREVIEW_OWED_STATUSES sem enviar nem cancelar
    for (const owedStatus of PREVIEW_OWED_STATUSES) {
      await db.query(`UPDATE public.leads_extraidos SET previa_status = $1 WHERE id = $2`, [
        owedStatus,
        leadId,
      ]);
      await db.query(
        `UPDATE public.agent_followups SET status = 'pending', next_send_at = now() - interval '1 minute', claim_id = NULL WHERE id = $1`,
        [followupId],
      );
      await db.query(`SELECT * FROM public.claim_agent_followup($1::uuid, 120)`, [CLAIM_1]);
      const prepRes = await db.query<{ res: { action: string; followup: { status: string; current_step: number } } }>(
        `SELECT public.prepare_agent_followup($1::bigint, $2::uuid, 101, 1, $3::uuid, $4::uuid, 'Oi!') AS res`,
        [followupId, TENANT_A, CLAIM_1, ATTEMPT_1],
      );
      expect(prepRes.rows[0].res.action, `anti-colisão em ${owedStatus}`).toBe("deferred");
      expect(prepRes.rows[0].res.followup.status).toBe("pending");
      expect(prepRes.rows[0].res.followup.current_step).toBe(1);
    }

    // 3) Limpa previa_status para PREVIA_ENTREGUE, mas insere entrega ativa em scheduled_preview_deliveries ('pending' / 'processing')
    await db.query(`UPDATE public.leads_extraidos SET previa_status = 'PREVIA_ENTREGUE' WHERE id = $1`, [
      leadId,
    ]);
    const deliveryRes = await db.query<{ id: string }>(
      `INSERT INTO public.scheduled_preview_deliveries (
        client_id, contact_id, remote_jid, instance_name, preview_url, message_text, delivery_slot, status
      ) VALUES ($1, $2, $3, 'inst_closer', 'https://preview.example.com/a', 'Segue prévia', 'prime_1300', 'pending')
      RETURNING id::text`,
      [TENANT_A, CONTACT_A, jid],
    );
    const deliveryId = deliveryRes.rows[0].id;

    for (const activeDeliveryStatus of ["pending", "processing"] as const) {
      await db.query(`UPDATE public.scheduled_preview_deliveries SET status = $1 WHERE id = $2`, [
        activeDeliveryStatus,
        deliveryId,
      ]);
      await db.query(
        `UPDATE public.agent_followups SET status = 'pending', next_send_at = now() - interval '1 minute', claim_id = NULL WHERE id = $1`,
        [followupId],
      );
      await db.query(`SELECT * FROM public.claim_agent_followup($1::uuid, 120)`, [CLAIM_1]);
      const prepDeliveryRes = await db.query<{ res: { action: string; reason?: string } }>(
        `SELECT public.prepare_agent_followup($1::bigint, $2::uuid, 101, 1, $3::uuid, $4::uuid, 'Oi!') AS res`,
        [followupId, TENANT_A, CLAIM_1, ATTEMPT_1],
      );
      expect(prepDeliveryRes.rows[0].res.action).toBe("deferred");
      expect(prepDeliveryRes.rows[0].res.reason).toBe("scheduled_preview_delivery_pending");
    }

    // Marca entrega como enviada -> follow-up é liberado
    await db.query(`UPDATE public.scheduled_preview_deliveries SET status = 'sent' WHERE id = $1`, [deliveryId]);

    // 4) Chamada retrocompatível (7 args) no passo 1 lê follow_up_4h_delay_minutes (1440)
    await db.query(
      `UPDATE public.agent_followups SET status = 'pending', next_send_at = now() - interval '1 minute', claim_id = NULL WHERE id = $1`,
      [followupId],
    );
    await db.query(`SELECT * FROM public.claim_agent_followup($1::uuid, 120)`, [CLAIM_1]);
    const step1Res = await db.query<{
      res: { action: string; followup: { prepared_next_delay_minutes: number } };
    }>(
      `SELECT public.prepare_agent_followup($1::bigint, $2::uuid, 101, 1, $3::uuid, $4::uuid, 'Toque 1') AS res`,
      [followupId, TENANT_A, CLAIM_1, ATTEMPT_1],
    );
    expect(step1Res.rows[0].res.action).toBe("send");
    expect(step1Res.rows[0].res.followup.prepared_next_delay_minutes).toBe(1440);

    await db.query(
      `SELECT public.finish_agent_followup($1::bigint, $2::uuid, 101, 1, $3::uuid, $4::uuid, 'msg-step-1')`,
      [followupId, TENANT_A, CLAIM_1, ATTEMPT_1],
    );

    // 5) Avança direto para o passo 5 e testa 8o argumento p_next_delay_minutes = 20160 (D+14) e passo 6
    await db.query(
      `UPDATE public.agent_followups SET current_step = 5, next_send_at = now() - interval '1 minute', status = 'pending', claim_id = NULL WHERE id = $1`,
      [followupId],
    );
    await db.query(`SELECT * FROM public.claim_agent_followup($1::uuid, 120)`, [CLAIM_1]);
    const attempt5 = "dddddddd-dddd-4ddd-8ddd-ddddddddddd5";
    const step5Res = await db.query<{
      res: { action: string; followup: { prepared_next_delay_minutes: number } };
    }>(
      `SELECT public.prepare_agent_followup($1::bigint, $2::uuid, 101, 5, $3::uuid, $4::uuid, 'Toque 5 D+14', 20160) AS res`,
      [followupId, TENANT_A, CLAIM_1, attempt5],
    );
    expect(step5Res.rows[0].res.action).toBe("send");
    expect(step5Res.rows[0].res.followup.prepared_next_delay_minutes).toBe(20160);

    const fin5Res = await db.query<{ res: { current_step: number; status: string } }>(
      `SELECT public.finish_agent_followup($1::bigint, $2::uuid, 101, 5, $3::uuid, $4::uuid, 'msg-step-5') AS res`,
      [followupId, TENANT_A, CLAIM_1, attempt5],
    );
    expect(fin5Res.rows[0].res).toMatchObject({ current_step: 6, status: "pending" });

    // 6) Passo 6 com bot_paused: bloqueia quando allow_after_human_handoff_post_preview=false, permite quando true
    await db.query(`UPDATE public.sessions SET bot_status = 'bot_paused' WHERE id = $1`, [SESSION_A]);
    await db.query(`UPDATE public.agent_followups SET next_send_at = now() - interval '1 minute' WHERE id = $1`, [
      followupId,
    ]);
    await db.query(`SELECT * FROM public.claim_agent_followup($1::uuid, 120)`, [CLAIM_1]);

    // Com allow_after_human_handoff_post_preview = true -> envia passo 6
    const optsWithAllow = {
      ...fullOptions,
      followup_strategy: { enabled: true, allow_after_human_handoff_post_preview: true },
    };
    await db.query(`UPDATE public.agent_settings SET options = $1::jsonb WHERE id = 101`, [
      JSON.stringify(optsWithAllow),
    ]);

    const attempt6 = "dddddddd-dddd-4ddd-8ddd-ddddddddddd6";
    const step6Allowed = await db.query<{ res: { action: string } }>(
      `SELECT public.prepare_agent_followup($1::bigint, $2::uuid, 101, 6, $3::uuid, $4::uuid, 'Toque 6 final') AS res`,
      [followupId, TENANT_A, CLAIM_1, attempt6],
    );
    expect(step6Allowed.rows[0].res.action).toBe("send");

    const fin6 = await db.query<{ res: { status: string; current_step: number } }>(
      `SELECT public.finish_agent_followup($1::bigint, $2::uuid, 101, 6, $3::uuid, $4::uuid, 'msg-step-6') AS res`,
      [followupId, TENANT_A, CLAIM_1, attempt6],
    );
    expect(fin6.rows[0].res).toMatchObject({ status: "completed", current_step: 6 });

    // Sem allow_after_human_handoff_post_preview e com bot_paused -> cancela
    await db.query(`UPDATE public.agent_settings SET options = $1::jsonb WHERE id = 101`, [
      JSON.stringify(fullOptions),
    ]);
    const enq2 = await db.query<{ f: { id: number } }>(
      `SELECT public.enqueue_agent_followup(
        $1::uuid, 101, $2::uuid, $3, 'inst_closer', now() - interval '15 days', $4::uuid, $5::bigint
      ) AS f`,
      [TENANT_A, SESSION_A, jid, CONTACT_A, leadId],
    );
    const f2Id = enq2.rows[0].f.id;
    await db.query(`UPDATE public.agent_followups SET next_send_at = now() - interval '1 minute' WHERE id = $1`, [
      f2Id,
    ]);
    await db.query(`SELECT * FROM public.claim_agent_followup($1::uuid, 120)`, [CLAIM_1]);
    const cancelledRes = await db.query<{ res: { action: string } }>(
      `SELECT public.prepare_agent_followup($1::bigint, $2::uuid, 101, 1, $3::uuid, $4::uuid, 'Oi') AS res`,
      [f2Id, TENANT_A, CLAIM_1, ATTEMPT_1],
    );
    expect(cancelledRes.rows[0].res.action).toBe("cancelled");

    // RPCs continuam bloqueadas para anon/authenticated
    const priv = await db.query<{ anon_enq: boolean; auth_prep: boolean; srv_prep: boolean }>(
      `SELECT
         has_function_privilege('anon', 'public.enqueue_agent_followup(uuid,integer,uuid,text,text,timestamptz,uuid,bigint)', 'EXECUTE') AS anon_enq,
         has_function_privilege('authenticated', 'public.prepare_agent_followup(bigint,uuid,integer,integer,uuid,uuid,text,integer)', 'EXECUTE') AS auth_prep,
         has_function_privilege('service_role', 'public.prepare_agent_followup(bigint,uuid,integer,integer,uuid,uuid,text,integer)', 'EXECUTE') AS srv_prep`,
    );
    expect(priv.rows[0]).toEqual({ anon_enq: false, auth_prep: false, srv_prep: true });
  });

  it("Bloco 3: claim_agent_jobs garante exclusividade SQL por (client_id, remote_jid) com NOT EXISTS", async () => {
    const jidShared = "5511977771234@s.whatsapp.net";
    const jidOther = "5511977775678@s.whatsapp.net";

    await db.query(
      `INSERT INTO public.agent_job_queue (client_id, instance_name, remote_jid, message_id, payload, scheduled_for)
       VALUES
         ($1, 'inst_a', $3, 'msg-a-1', '{"seq":1}'::jsonb, now() - interval '3 minutes'),
         ($1, 'inst_a', $3, 'msg-a-2', '{"seq":2}'::jsonb, now() - interval '2 minutes'),
         ($1, 'inst_a', $4, 'msg-a-3', '{"seq":3}'::jsonb, now() - interval '1 minute'),
         ($2, 'inst_b', $3, 'msg-b-1', '{"seq":4}'::jsonb, now() - interval '1 minute')`,
      [TENANT_A, TENANT_B, jidShared, jidOther],
    );

    // 1o claim: deve pegar no máximo 1 job por (client_id, remote_jid) -> 3 jobs (não 4!)
    const firstBatch = await db.query<{
      id: string;
      client_id: string;
      remote_jid: string;
      message_id: string;
    }>(`SELECT id::text, client_id::text, remote_jid, message_id FROM public.claim_agent_jobs(10, 'w-1', 240)`);

    expect(firstBatch.rows).toHaveLength(3);
    const tenantAShared = firstBatch.rows.filter(
      (r) => r.client_id === TENANT_A && r.remote_jid === jidShared,
    );
    expect(tenantAShared).toHaveLength(1);
    expect(tenantAShared[0].message_id).toBe("msg-a-1");

    // 2o claim simultâneo enquanto msg-a-1 está processing -> NÃO pode pegar msg-a-2!
    const secondBatch = await db.query<{ id: string }>(
      `SELECT id::text FROM public.claim_agent_jobs(10, 'w-2', 240)`,
    );
    expect(secondBatch.rows).toHaveLength(0);

    // Após finalizar msg-a-1, msg-a-2 pode ser claimed
    await db.query(`UPDATE public.agent_job_queue SET status = 'completed' WHERE id = $1`, [
      tenantAShared[0].id,
    ]);
    const thirdBatch = await db.query<{ message_id: string }>(
      `SELECT message_id FROM public.claim_agent_jobs(10, 'w-3', 240)`,
    );
    expect(thirdBatch.rows).toEqual([{ message_id: "msg-a-2" }]);
  });

  it("Bloco 4: tenant_preview_domains cria schema, constraints, cascade e RLS estrito", async () => {
    const ins = await db.query<{ status: string }>(
      `INSERT INTO public.tenant_preview_domains (client_id, hostname, verification_token)
       VALUES ($1, 'previas.minhaagencia.com.br', 'tok-verify-123')
       RETURNING status`,
      [TENANT_A],
    );
    expect(ins.rows[0].status).toBe("pending");

    await expect(
      db.query(
        `INSERT INTO public.tenant_preview_domains (client_id, hostname, verification_token, status)
         VALUES ($1, 'outro.minhaagencia.com.br', 'tok-2', 'invalid_status')`,
        [TENANT_A],
      ),
    ).rejects.toThrow(/check|status/i);

    await expect(
      db.query(
        `INSERT INTO public.tenant_preview_domains (client_id, hostname, verification_token)
         VALUES ($1, 'previas.minhaagencia.com.br', 'tok-dup')`,
        [TENANT_B],
      ),
    ).rejects.toThrow(/unique|duplicate/i);

    const rls = await db.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relrowsecurity, relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = 'tenant_preview_domains'`,
    );
    expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    for (const role of ["anon", "authenticated"] as const) {
      await db.exec(`SET ROLE ${role}`);
      try {
        await expect(
          db.query("SELECT 1 FROM public.tenant_preview_domains LIMIT 1"),
        ).rejects.toThrow(/permission denied/i);
      } finally {
        await db.exec("RESET ROLE");
      }
    }

    // Testa ON DELETE CASCADE ao excluir um cliente temporário
    const tmpClient = "33333333-3333-4333-8333-333333333333";
    await db.query(
      `INSERT INTO public.clients (id, name, email, is_admin) VALUES ($1, 'Temp', 'temp@test.local', false)`,
      [tmpClient],
    );
    await db.query(
      `INSERT INTO public.tenant_preview_domains (client_id, hostname, verification_token, status)
       VALUES ($1, 'temp.previas.local', 'tok-tmp', 'verified')`,
      [tmpClient],
    );
    await db.query(`DELETE FROM public.clients WHERE id = $1`, [tmpClient]);
    const remaining = await db.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM public.tenant_preview_domains WHERE client_id = $1`,
      [tmpClient],
    );
    expect(remaining.rows[0].total).toBe(0);
  });

  it("Bloco 5: cria os 3 índices parciais esperados sem CONCURRENTLY", async () => {
    const { rows } = await db.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname IN (
           'idx_leads_extraidos_previa_pending_queue',
           'idx_scheduled_preview_deliveries_active_queue',
           'idx_tenant_preview_domains_client_status'
         )
       ORDER BY indexname`,
    );
    expect(rows).toHaveLength(3);

    const byName = new Map(rows.map((r) => [r.indexname, r.indexdef]));
    expect(byName.get("idx_leads_extraidos_previa_pending_queue")).toContain("PREVIA_SOLICITADA");
    expect(byName.get("idx_leads_extraidos_previa_pending_queue")).toContain("PREVIA_RETRY_PENDENTE");
    expect(byName.get("idx_leads_extraidos_previa_pending_queue")).toContain("PREVIA_AGUARDANDO_ENTREGA");
    expect(byName.get("idx_scheduled_preview_deliveries_active_queue")).toMatch(/pending.*processing/i);
    expect(byName.get("idx_tenant_preview_domains_client_status")).toContain("client_id, status");
  });
});
