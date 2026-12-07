// @vitest-environment node
import { readFileSync } from "node:fs";
import net from "node:net";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function encodeRespArray(items: string[]): Buffer {
  const parts = [`*${items.length}\r\n`];
  for (const item of items) {
    parts.push(`$${Buffer.byteLength(item, "utf8")}\r\n${item}\r\n`);
  }
  return Buffer.from(parts.join(""), "utf8");
}

describe("Lote 3 — Regressão SQL, Agent Job Queue, Sites Reaper & Appointment Locks", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    delete globalThis.schedulerStarted;
    delete globalThis.agentJobQueueStarted;
    globalThis.agentJobQueueHandle?.stop();
    delete globalThis.agentJobQueueHandle;
  });

  afterEach(() => {
    globalThis.agentJobQueueHandle?.stop();
    delete globalThis.agentJobQueueHandle;
    delete globalThis.agentJobQueueStarted;
    delete globalThis.schedulerStarted;
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  // =========================================================================
  // BUG-028: 017_website_activity_logs.sql + SETUP_SQL ordering & PGlite
  // =========================================================================
  describe("BUG-028: 017_website_activity_logs.sql e SETUP_SQL", () => {
    it("017_website_activity_logs.sql é idempotente e aplica lockdown service_role only em PGlite", async () => {
      const sql017 = readFileSync(resolve(process.cwd(), "migrations/017_website_activity_logs.sql"), "utf8");
      expect(sql017).toContain("CREATE INDEX IF NOT EXISTS idx_website_run_activities_run_id");
      expect(sql017).toContain("CREATE INDEX IF NOT EXISTS idx_website_run_activities_created_at");
      expect(sql017).toContain("CREATE INDEX IF NOT EXISTS idx_website_run_activities_type");
      expect(sql017).toContain("ENABLE ROW LEVEL SECURITY");
      expect(sql017).toContain("FORCE ROW LEVEL SECURITY");
      expect(sql017).not.toMatch(/auth\.uid\s*\(/i);
      expect(sql017).not.toMatch(/CREATE\s+POLICY\s+website_run_activities_(?:select|insert)_policy/i);

      const canonical = readFileSync(resolve(process.cwd(), "migrations/SETUP_COMPLETO.sql"), "utf8");
      const sql016 = readFileSync(resolve(process.cwd(), "migrations/016_website_studio.sql"), "utf8");
      const clientsDdl = canonical.match(/CREATE TABLE IF NOT EXISTS public\.clients \([\s\S]*?\n\);/)?.[0];
      const leadsDdl = canonical.match(/CREATE TABLE IF NOT EXISTS public\.leads_extraidos \([\s\S]*?\n\);/)?.[0];
      expect(clientsDdl).toBeTruthy();
      expect(leadsDdl).toBeTruthy();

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
        await db.exec(clientsDdl!);
        await db.exec(leadsDdl!);
        await db.exec(sql016);
        await db.exec(sql017);
        await db.exec(sql017);

        const { rows: policies } = await db.query<{ policyname: string; roles: string[] }>(
          `SELECT policyname, roles FROM pg_policies WHERE schemaname = 'public' AND tablename = 'website_run_activities'`,
        );
        expect(policies).toEqual([
          { policyname: "website_run_activities_service_role_only", roles: ["service_role"] },
        ]);

        await db.exec("SET ROLE anon");
        try {
          await expect(db.query("SELECT 1 FROM public.website_run_activities")).rejects.toThrow(/permission denied/i);
        } finally {
          await db.exec("RESET ROLE");
        }
      } finally {
        await db.close();
      }
    }, 30_000);

    it("build-setup-sql.mjs inclui 017, 019, 033 e 036 em ordem lógica antes de 041", () => {
      const buildScript = readFileSync(resolve(process.cwd(), "scripts/build-setup-sql.mjs"), "utf8");
      const i016 = buildScript.indexOf("016_website_studio.sql");
      const i017 = buildScript.indexOf("017_website_activity_logs.sql");
      const i018 = buildScript.indexOf("018_enable_impeccable_skill.sql");
      const i019 = buildScript.indexOf("019_remove_duplicate_impeccable.sql");
      const i032 = buildScript.indexOf("032_mmzap_browser_governor.sql");
      const i033 = buildScript.indexOf("033_performance_and_conversion_indexes.sql");
      const i036 = buildScript.indexOf("036_meta_aware_warmup.sql");
      const i041 = buildScript.indexOf("041_lockdown_remaining_rls_and_actor_sessions.sql");

      expect(i016).toBeGreaterThan(-1);
      expect(i017).toBeGreaterThan(i016);
      expect(i018).toBeGreaterThan(i017);
      expect(i019).toBeGreaterThan(i018);
      expect(i033).toBeGreaterThan(i032);
      expect(i036).toBeGreaterThan(i033);
      expect(i041).toBeGreaterThan(i036);
    });
  });

  // =========================================================================
  // BUG-029: Consumidor interno idempotente de agent_job_queue
  // =========================================================================
  describe("BUG-029: Consumidor interno de agent_job_queue", () => {
    it("parseRespArrayFrames decodifica frames RESP fragmentados em múltiplos chunks TCP", async () => {
      const { parseRespArrayFrames } = await import("@/lib/agent/agent-job-queue");
      const msg1 = encodeRespArray(["subscribe", "sdr:agent_job_queue:wakeup", "1"]);
      const msg2 = encodeRespArray(["message", "sdr:agent_job_queue:wakeup", "client-abc"]);
      const combined = Buffer.concat([msg1, msg2]);

      const splitPoint = Math.floor(combined.length / 2);
      const firstPass = parseRespArrayFrames(combined.subarray(0, splitPoint));
      const secondPass = parseRespArrayFrames(Buffer.concat([firstPass.remaining, combined.subarray(splitPoint)]));
      const allFrames = [...firstPass.frames, ...secondPass.frames];

      expect(allFrames).toEqual([
        ["subscribe", "sdr:agent_job_queue:wakeup", "1"],
        ["message", "sdr:agent_job_queue:wakeup", "client-abc"],
      ]);
      expect(secondPass.remaining.length).toBe(0);
    });

    it("drainAgentJobQueue respeita AGENT_FOLLOWUP_WORKER_ENABLED=false e usa acquireDistributedTickLock", async () => {
      const acquireLock = vi.fn(async () => ({
        acquired: true,
        ownerId: "owner-1",
        backend: "redis" as const,
      }));
      const releaseLock = vi.fn(async () => {});
      const rpcMock = vi.fn(async () => ({
        data: [
          {
            id: "job-1",
            client_id: "c1",
            instance_name: "inst-1",
            remote_jid: "5511999991111@s.whatsapp.net",
            message_id: "m1",
            payload: { instanceName: "inst-1", remoteJid: "5511999991111@s.whatsapp.net", text: "oi" },
            status: "processing",
            attempts: 1,
            max_attempts: 5,
            locked_until: null,
            worker_id: "w1",
            last_error: null,
            scheduled_for: new Date().toISOString(),
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
        error: null,
      }));

      vi.doMock("@/lib/tick-lock", () => ({
        acquireDistributedTickLock: acquireLock,
        releaseDistributedTickLock: releaseLock,
      }));
      vi.doMock("@/lib/supabase_admin", () => ({
        supabaseAdmin: { rpc: rpcMock, from: vi.fn() },
      }));

      const queueMod = await import("@/lib/agent/agent-job-queue");

      process.env.AGENT_FOLLOWUP_WORKER_ENABLED = "false";
      const disabledRes = await queueMod.drainAgentJobQueue({ skipEnvCheck: true });
      expect(disabledRes).toMatchObject({ skipped: true, reason: "worker_disabled", claimed: 0 });
      expect(acquireLock).not.toHaveBeenCalled();

      process.env.AGENT_FOLLOWUP_WORKER_ENABLED = "true";
      const orderLog: string[] = [];
      const activeRes = await queueMod.drainAgentJobQueue({
        skipEnvCheck: true,
        processJob: async (job) => {
          orderLog.push(job.id);
          return { id: job.id, status: "completed" };
        },
      });

      expect(activeRes).toMatchObject({ claimed: 1, completed: 1, retried: 0, deadLetter: 0 });
      expect(orderLog).toEqual(["job-1"]);
      expect(acquireLock).toHaveBeenCalledWith("agent:job_queue:drain", 120_000, expect.any(String));
      expect(releaseLock).toHaveBeenCalledWith("agent:job_queue:drain", "owner-1");

      // Quando lock está ocupado por outra réplica, pula o dreno sem chamar claim_agent_jobs
      acquireLock.mockResolvedValueOnce({
        acquired: false,
        ownerId: "owner-2",
        backend: "redis" as const,
      });
      rpcMock.mockClear();
      const busyRes = await queueMod.drainAgentJobQueue({
        skipEnvCheck: true,
        processJob: async (job) => ({ id: job.id, status: "completed" }),
      });
      expect(busyRes).toMatchObject({ skipped: true, reason: "lock_busy", claimed: 0 });
      expect(rpcMock).not.toHaveBeenCalled();
    });

    it("startAgentJobQueueConsumer assina Redis sdr:agent_job_queue:wakeup e faz fallback polling sem Redis", async () => {
      const { startAgentJobQueueConsumer, AGENT_JOB_QUEUE_WAKEUP_CHANNEL } = await import(
        "@/lib/agent/agent-job-queue"
      );

      // 1) Sem Redis: fallback polling aciona dreno e para no AbortSignal
      delete process.env.REDIS_URL;
      process.env.AGENT_FOLLOWUP_WORKER_ENABLED = "true";
      const pollDrain = vi.fn(async () => ({
        claimed: 0,
        completed: 0,
        retried: 0,
        deadLetter: 0,
        results: [],
      }));
      const acNoRedis = new AbortController();
      const handleNoRedis = startAgentJobQueueConsumer({
        signal: acNoRedis.signal,
        pollIntervalMs: 60,
        skipEnvCheck: true,
        onDrain: pollDrain,
      });
      await new Promise((r) => setTimeout(r, 180));
      acNoRedis.abort();
      handleNoRedis.stop();
      expect(pollDrain.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(handleNoRedis.isRedisSubscribed()).toBe(false);

      // 2) Com Redis TCP fake: assina canal wakeup e dispara dreno ao receber PUBLISH
      const receivedCmds: string[] = [];
      let serverSocketRef: net.Socket | null = null;
      const server = net.createServer((socket) => {
        serverSocketRef = socket;
        socket.on("data", (chunk) => {
          const text = chunk.toString("utf8");
          receivedCmds.push(text);
          if (text.includes("SUBSCRIBE") && text.includes(AGENT_JOB_QUEUE_WAKEUP_CHANNEL)) {
            socket.write(encodeRespArray(["subscribe", AGENT_JOB_QUEUE_WAKEUP_CHANNEL, "1"]));
          }
        });
      });

      await new Promise<void>((resolveListen) => {
        server.listen(0, "127.0.0.1", () => resolveListen());
      });

      try {
        const addr = server.address() as net.AddressInfo;
        process.env.REDIS_URL = `redis://127.0.0.1:${addr.port}`;
        const redisDrain = vi.fn(async () => ({
          claimed: 1,
          completed: 1,
          retried: 0,
          deadLetter: 0,
          results: [],
        }));
        const acRedis = new AbortController();
        const handleRedis = startAgentJobQueueConsumer({
          signal: acRedis.signal,
          pollIntervalMs: 60_000,
          skipEnvCheck: true,
          onDrain: redisDrain,
        });

        await new Promise((r) => setTimeout(r, 150));
        expect(handleRedis.isRedisSubscribed()).toBe(true);
        expect(receivedCmds.join("")).toContain(AGENT_JOB_QUEUE_WAKEUP_CHANNEL);

        const countBeforeWakeup = redisDrain.mock.calls.length;
        serverSocketRef!.write(encodeRespArray(["message", AGENT_JOB_QUEUE_WAKEUP_CHANNEL, "tenant-xyz"]));
        await new Promise((r) => setTimeout(r, 100));

        expect(redisDrain.mock.calls.length).toBeGreaterThan(countBeforeWakeup);
        acRedis.abort();
        handleRedis.stop();
      } finally {
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      }
    });

    it("instrumentation.ts inicia consumidor agent_job_queue de forma idempotente e protege appointmentTickerId com lock distribuído", () => {
      const instrSrc = readFileSync(resolve(process.cwd(), "src/instrumentation.ts"), "utf8");
      expect(instrSrc).toContain("startAgentJobQueueConsumer");
      expect(instrSrc).toContain("isAgentQueueConsumerEnabled");
      expect(instrSrc).toContain("isAgentQueueConsumerConfigured");
      expect(instrSrc).toContain('acquireDistributedTickLock("appointments:tick"');
      expect(instrSrc).toContain('releaseDistributedTickLock("appointments:tick"');
    });
  });

  // =========================================================================
  // BUG-030: Stale lease reaper em autonomous-worker-engine.ts
  // =========================================================================
  describe("BUG-030: Stale lease reaper no worker autônomo de sites", () => {
    it("reapStaleSitePreviewLeases recupera leads expirados em todos os 4 estágios intermediários e marca falha definitiva >= 3", async () => {
      const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
      const expiredIso = new Date(nowMs - 60_000).toISOString();
      const futureIso = new Date(nowMs + 600_000).toISOString();

      const leadsStore: Array<Record<string, unknown>> = [
        {
          id: 101,
          client_id: "c1",
          remoteJid: "5511999900101@s.whatsapp.net",
          nome_negocio: "Clinica Alpha",
          previa_status: "GERANDO_WORKSPACE",
          previa_tentativas: 1,
          business_details: { preview_job: { attempt: 1, lease_until: expiredIso } },
        },
        {
          id: 102,
          client_id: "c1",
          remoteJid: "5511999900102@s.whatsapp.net",
          nome_negocio: "Padaria Beta",
          previa_status: "EXECUTANDO_OPENCODE",
          previa_tentativas: 2,
          business_details: { preview_job: { attempt: 2, lease_until: expiredIso } },
        },
        {
          id: 103,
          client_id: "c1",
          remoteJid: "5511999900103@s.whatsapp.net",
          nome_negocio: "Oficina Gama",
          previa_status: "FAZENDO_DEPLOY",
          previa_tentativas: 3,
          previa_qa_score: 62,
          business_details: { preview_job: { attempt: 3, lease_until: expiredIso } },
        },
        {
          id: 104,
          client_id: "c1",
          remoteJid: "5511999900104@s.whatsapp.net",
          nome_negocio: "Studio Delta",
          previa_status: "INSPECIONANDO_QA",
          previa_tentativas: 1,
          business_details: { preview_job: { attempt: 1, lease_until: futureIso } },
        },
      ];

      const sendMessageMock = vi.fn(async () => ({ ok: true, messageId: "adm-alert-1" }));
      vi.doMock("@/lib/channel", () => ({ sendMessage: sendMessageMock }));

      const mockSupabase = {
        from: vi.fn((table: string) => {
          const eqs: Array<[string, unknown]> = [];
          let inFilter: { col: string; vals: unknown[] } | null = null;
          let updatePayload: Record<string, unknown> | null = null;

          const chain: Record<string, unknown> = {
            select: vi.fn(() => chain),
            in: vi.fn((col: string, vals: unknown[]) => {
              inFilter = { col, vals };
              return chain;
            }),
            eq: vi.fn((col: string, val: unknown) => {
              eqs.push([col, val]);
              return chain;
            }),
            not: vi.fn(() => chain),
            order: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            update: vi.fn((payload: Record<string, unknown>) => {
              updatePayload = payload;
              return chain;
            }),
            insert: vi.fn(async () => ({ data: null, error: null })),
            maybeSingle: vi.fn(async () => {
              if (table === "app_settings") {
                return {
                  data: { value: JSON.stringify({ enabled: true, owner_phone: "5511988887777" }) },
                  error: null,
                };
              }
              if (table === "channel_connections") {
                return { data: { instance_name: "inst-adm" }, error: null };
              }
              if (table === "leads_extraidos" && updatePayload) {
                const target = leadsStore.find((row) =>
                  eqs.every(([col, val]) => row[col] === val),
                );
                if (!target) return { data: null, error: null };
                Object.assign(target, updatePayload);
                return { data: { id: target.id }, error: null };
              }
              return { data: null, error: null };
            }),
            then: (resolveFn: (val: unknown) => unknown, rejectFn?: (err: unknown) => unknown) => {
              if (table === "leads_extraidos" && !updatePayload) {
                const filtered = leadsStore.filter((row) =>
                  inFilter ? inFilter.vals.includes(row[inFilter.col]) : true,
                );
                return Promise.resolve({ data: filtered, error: null }).then(resolveFn, rejectFn);
              }
              if (table === "channel_connections") {
                return Promise.resolve({
                  data: [{ instance_name: "inst-adm", status: "open", provider: "evolution" }],
                  error: null,
                }).then(resolveFn, rejectFn);
              }
              return Promise.resolve({ data: [], error: null }).then(resolveFn, rejectFn);
            },
          };
          return chain;
        }),
      };

      const { reapStaleSitePreviewLeases } = await import("@/lib/sites/autonomous-worker-engine");
      const summary = await reapStaleSitePreviewLeases(
        mockSupabase as unknown as Parameters<typeof reapStaleSitePreviewLeases>[0],
        nowMs,
      );

      expect(summary).toEqual({ checked: 4, requeued: 2, failedPermanent: 1 });
      expect(leadsStore[0].previa_status).toBe("PREVIA_RETRY_PENDENTE");
      expect(leadsStore[1].previa_status).toBe("PREVIA_RETRY_PENDENTE");
      expect(leadsStore[2].previa_status).toBe("PREVIA_FALHA_DEFINITIVA");
      expect(leadsStore[3].previa_status).toBe("INSPECIONANDO_QA");
      expect(sendMessageMock).toHaveBeenCalledTimes(1);
    });

    it("startAutonomousSiteWorker chama reapStaleSitePreviewLeases no início do ciclo", () => {
      const engineSrc = readFileSync(
        resolve(process.cwd(), "src/lib/sites/autonomous-worker-engine.ts"),
        "utf8",
      );
      const loopStart = engineSrc.indexOf("while (!signal?.aborted)");
      const reaperCall = engineSrc.indexOf("await reapStaleSitePreviewLeases(supabaseAdmin)", loopStart);
      const queueSelect = engineSrc.indexOf('.in("previa_status", ["PREVIA_SOLICITADA"', loopStart);
      expect(loopStart).toBeGreaterThan(-1);
      expect(reaperCall).toBeGreaterThan(loopStart);
      expect(reaperCall).toBeLessThan(queueSelect);
    });
  });

  // =========================================================================
  // BUG-034: appointment-worker .limit() + google-calendar-sync error handling
  // =========================================================================
  describe("BUG-034: appointment-worker .limit() e google-calendar-sync upserted/logs", () => {
    it("tickReminders e tickAutoPromote aplicam .order() e .limit(200) determinísticos", async () => {
      const capturedLimits: Array<{ method: string; limit: number | null; orderCol: string | null }> = [];
      let activeMethod = "";

      const mockSupabase = {
        from: vi.fn(() => {
          let limitVal: number | null = null;
          let orderCol: string | null = null;
          const chain: Record<string, unknown> = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            gt: vi.fn(() => chain),
            lt: vi.fn(() => chain),
            gte: vi.fn(() => chain),
            lte: vi.fn(() => chain),
            order: vi.fn((col: string) => {
              orderCol = col;
              return chain;
            }),
            limit: vi.fn((n: number) => {
              limitVal = n;
              return chain;
            }),
            then: (resolveFn: (val: unknown) => unknown, rejectFn?: (err: unknown) => unknown) => {
              capturedLimits.push({ method: activeMethod, limit: limitVal, orderCol });
              return Promise.resolve({ data: [], error: null }).then(resolveFn, rejectFn);
            },
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/supabase_admin", () => ({ supabaseAdmin: mockSupabase }));
      const { tickReminders, tickAutoPromote } = await import("@/lib/appointment-worker");

      activeMethod = "tickReminders";
      await tickReminders();
      activeMethod = "tickAutoPromote";
      await tickAutoPromote();

      expect(capturedLimits).toEqual([
        { method: "tickReminders", limit: 200, orderCol: "start_at" },
        { method: "tickAutoPromote", limit: 200, orderCol: "end_at" },
      ]);
    });

    it("syncGoogleEventsForAgent NÃO incrementa upserted e loga erro real quando r1.error (não-schema) falha", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const existingRow = {
        id: "appt-1",
        google_event_id: "ev-err",
        title: "Antigo",
        status: "confirmed",
        start_at: "2026-12-10T10:00:00Z",
        end_at: "2026-12-10T11:00:00Z",
      };

      const mockSupabase = {
        from: vi.fn(() => {
          let isUpdate = false;
          const chain: Record<string, unknown> = {
            select: vi.fn(() => chain),
            in: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            update: vi.fn(() => {
              isUpdate = true;
              return chain;
            }),
            insert: vi.fn(async () => ({ data: null, error: null })),
            maybeSingle: vi.fn(async () => ({ data: existingRow, error: null })),
            then: (resolveFn: (val: unknown) => unknown, rejectFn?: (err: unknown) => unknown) => {
              if (isUpdate) {
                return Promise.resolve({
                  data: null,
                  error: { code: "23514", message: "violates check constraint appointments_status_check" },
                }).then(resolveFn, rejectFn);
              }
              return Promise.resolve({ data: [existingRow], error: null }).then(resolveFn, rejectFn);
            },
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/supabase_admin", () => ({ supabaseAdmin: mockSupabase }));
      vi.doMock("@/lib/google-calendar", () => ({
        GoogleCalendarError: class GoogleCalendarError extends Error {},
        hasCalendarConnected: vi.fn(async () => ({ connected: true, reason: "ok" })),
        listCalendarEvents: vi.fn(async () => [
          {
            id: "ev-err",
            status: "confirmed",
            summary: "Novo Título",
            start: { dateTime: "2026-12-10T12:00:00Z" },
            end: { dateTime: "2026-12-10T13:00:00Z" },
          },
        ]),
      }));

      const { syncGoogleEventsForAgent } = await import("@/lib/google-calendar-sync");
      const res = await syncGoogleEventsForAgent(
        { id: 7, name: "Agente Sync", client_id: "tenant-sync" },
        new Date("2026-12-10T00:00:00Z"),
        new Date("2026-12-11T00:00:00Z"),
      );

      expect(res.pulled).toBe(1);
      expect(res.upserted).toBe(0);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("[google-sync] update falhou pro agente 7"),
        expect.stringContaining("violates check constraint"),
      );
    });
  });
});
