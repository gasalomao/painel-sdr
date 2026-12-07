// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendSitePreviewContextLines } from "@/lib/agent/site-preview-context";
import {
  buildLegacyFollowUpConfigFromStrategy,
  computeFollowupStepDelayDays,
  detectGatekeeperSecretary,
  evaluateBusinessWindow,
  evaluateIntelligentFollowupLocks,
  FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY,
  normalizeIntelligentFollowupStrategy,
  PREVIEW_OWED_STATUSES,
  renderFollowupFallbackTemplate,
  SITES_CLOSER_AULA_FOLLOWUP_STRATEGY,
  type EvaluateFollowupLocksInput,
} from "@/lib/intelligent-followup";
import {
  calculatePreviewDeliverySchedule,
  deliverSinglePreviewItem,
  tickScheduledPreviewDeliveries,
  type ScheduledPreviewDelivery,
} from "@/lib/preview-delivery-queue";
import {
  isPendingAutomatedSend,
  isPendingAutomatedSendAsync,
  registerPendingAutomatedSendAsync,
  setManualSendRegistryRedisExecutorForTests,
} from "@/lib/manual-send-registry";
import {
  canDispatchOnInstance,
  reserveOutboundSlot,
  resetGovernorForTests,
  setGovernorRedisExecutorForTests,
} from "@/lib/warmup/chip-reputation-governor";
import { saveMetaChipState } from "@/lib/warmup/meta-trust-engine";

// ---------------------------------------------------------------------------
// Shared lightweight in-memory Supabase & Channel mocks for queue/governor
// ---------------------------------------------------------------------------
const dbState = vi.hoisted(() => ({
  tables: {
    scheduled_preview_deliveries: [] as Array<Record<string, unknown>>,
    leads_extraidos: [] as Array<Record<string, unknown>>,
    contacts: [] as Array<Record<string, unknown>>,
    sessions: [] as Array<Record<string, unknown>>,
    chats_dashboard: [] as Array<Record<string, unknown>>,
    channel_connections: [] as Array<Record<string, unknown>>,
    agent_settings: [] as Array<Record<string, unknown>>,
    whatsapp_warmup_configs: [] as Array<Record<string, unknown>>,
    followup_campaigns: [] as Array<Record<string, unknown>>,
    followup_targets: [] as Array<Record<string, unknown>>,
    app_settings: [] as Array<Record<string, unknown>>,
  } as Record<string, Array<Record<string, unknown>>>,
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
}));

const sendChannelMock = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, messageId: "msg-wave2-1" })),
);
const withSessionLockSpy = vi.hoisted(() => vi.fn());

vi.mock("@/lib/channel", () => ({
  sendMessage: sendChannelMock,
}));

vi.mock("@/lib/session-lock", async () => {
  const actual = await vi.importActual<typeof import("@/lib/session-lock")>("@/lib/session-lock");
  return {
    ...actual,
    withSessionLock: async <T>(
      sessionId: string,
      fn: () => Promise<T>,
      ttlMs?: number,
      opts?: { distributed?: boolean },
    ): Promise<T> => {
      withSessionLockSpy(sessionId);
      return actual.withSessionLock(sessionId, fn, ttlMs, opts);
    },
  };
});

vi.mock("@/lib/supabase_admin", () => {
  const makeQuery = (table: string) => {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let op: "select" | "insert" | "upsert" | "update" | "delete" = "select";
    let payload: Record<string, unknown> | Array<Record<string, unknown>> | null = null;
    let limitNum: number | null = null;

    const exec = async () => {
      if (!dbState.tables[table]) dbState.tables[table] = [];
      const rows = dbState.tables[table];
      if (op === "insert" && payload) {
        const list = (Array.isArray(payload) ? payload : [payload]).map((it, idx) => ({
          id: it.id ?? `${table}-${rows.length + idx + 1}`,
          ...it,
        }));
        rows.push(...list);
        return { data: list, error: null };
      }
      if (op === "upsert" && payload) {
        const list = Array.isArray(payload) ? payload : [payload];
        for (const item of list) {
          if (table === "app_settings" && item.key) {
            const existingIdx = rows.findIndex((r) => r.key === item.key);
            if (existingIdx >= 0) {
              rows[existingIdx] = { ...rows[existingIdx], ...item };
              continue;
            }
          }
          rows.push({ ...item });
        }
        return { data: list, error: null };
      }
      if (op === "update" && payload && !Array.isArray(payload)) {
        const matches = rows.filter((r) => filters.every((f) => f(r)));
        for (const m of matches) Object.assign(m, payload);
        return { data: matches, error: null };
      }
      if (op === "delete") {
        const remaining = rows.filter((r) => !filters.every((f) => f(r)));
        const deleted = rows.filter((r) => filters.every((f) => f(r)));
        dbState.tables[table] = remaining;
        return { data: deleted, error: null };
      }
      let out = rows.filter((r) => filters.every((f) => f(r)));
      if (limitNum !== null) out = out.slice(0, limitNum);
      return { data: out, error: null };
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      insert: (data: Record<string, unknown> | Array<Record<string, unknown>>) => {
        op = "insert";
        payload = data;
        return builder;
      },
      upsert: (data: Record<string, unknown> | Array<Record<string, unknown>>) => {
        op = "upsert";
        payload = data;
        return builder;
      },
      update: (data: Record<string, unknown>) => {
        op = "update";
        payload = data;
        return builder;
      },
      delete: () => {
        op = "delete";
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((r) => vals.includes(r[col]));
        return builder;
      },
      lt: (col: string, val: string) => {
        filters.push((r) => String(r[col] || "") < val);
        return builder;
      },
      lte: (col: string, val: string) => {
        filters.push((r) => String(r[col] || "") <= val);
        return builder;
      },
      gt: (col: string, val: string) => {
        filters.push((r) => String(r[col] || "") > val);
        return builder;
      },
      gte: (col: string, val: string) => {
        filters.push((r) => String(r[col] || "") >= val);
        return builder;
      },
      like: (col: string, pattern: string) => {
        const prefix = pattern.replace(/%$/, "");
        filters.push((r) => String(r[col] || "").startsWith(prefix));
        return builder;
      },
      not: () => builder,
      order: () => builder,
      limit: (n: number) => {
        limitNum = n;
        return builder;
      },
      maybeSingle: async () => {
        const r = await exec();
        return { data: r.data?.[0] ?? null, error: r.error };
      },
      single: async () => {
        const r = await exec();
        return { data: r.data?.[0] ?? null, error: r.error };
      },
      then: (res: (v: unknown) => void, rej: (e: unknown) => void) => exec().then(res, rej),
    };
    return builder;
  };

  return {
    supabaseAdmin: {
      from: (table: string) => makeQuery(table),
      rpc: async (name: string, args: Record<string, unknown>) => {
        dbState.rpcCalls.push({ name, args });
        if (name === "claim_agent_followup") {
          return { data: [], error: null };
        }
        return { data: { action: "send" }, error: null };
      },
    },
  };
});

function createFakeRedisExecutor() {
  const kv = new Map<string, { value: string; expiresAt: number | null }>();

  const getValid = (key: string): string | null => {
    const entry = kv.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      kv.delete(key);
      return null;
    }
    return entry.value;
  };

  return {
    store: kv,
    executor: async (args: string[]): Promise<string | number | null> => {
      const cmd = String(args[0] || "").toUpperCase();
      if (cmd === "SET") {
        const key = args[1];
        const value = args[2];
        const hasNx = args.includes("NX");
        const pxIdx = args.indexOf("PX");
        const pxMs = pxIdx >= 0 ? Number(args[pxIdx + 1]) : null;
        if (hasNx && getValid(key) !== null) {
          return null;
        }
        kv.set(key, {
          value,
          expiresAt: pxMs && Number.isFinite(pxMs) ? Date.now() + pxMs : null,
        });
        return "OK";
      }
      if (cmd === "GET") {
        return getValid(args[1]);
      }
      if (cmd === "DEL") {
        const existed = getValid(args[1]) !== null ? 1 : 0;
        kv.delete(args[1]);
        return existed;
      }
      if (cmd === "EVAL") {
        const script = String(args[1] || "");
        const key = args[3];
        if (script.includes("ARGV[1]")) {
          const expected = args[4];
          if (getValid(key) === expected) {
            kv.delete(key);
            return 1;
          }
          return 0;
        }
        if (getValid(key) !== null) {
          kv.delete(key);
          return 1;
        }
        return 0;
      }
      return null;
    },
  };
}

function clearDbTables(): void {
  for (const k of Object.keys(dbState.tables)) {
    dbState.tables[k] = [];
  }
  dbState.rpcCalls = [];
}

describe("Wave 2 — Estado Unificado, Delivery Timing, Follow-up Aula & Locks Redis", () => {
  beforeEach(() => {
    clearDbTables();
    sendChannelMock.mockClear();
    withSessionLockSpy.mockClear();
    resetGovernorForTests();
    setGovernorRedisExecutorForTests(null);
    setManualSendRegistryRedisExecutorForTests(null);
    globalThis.__pendingAutomatedSends?.clear();
    globalThis.__aiSendRegistry?.clear();
  });

  afterEach(() => {
    setGovernorRedisExecutorForTests(null);
    setManualSendRegistryRedisExecutorForTests(null);
    vi.unstubAllEnvs();
  });

  describe("1. site-preview-context.ts — Todos os estados canônicos", () => {
    const inProgressStates = [
      "PREVIA_SOLICITADA",
      "GERANDO_WORKSPACE",
      "EXECUTANDO_OPENCODE",
      "FAZENDO_DEPLOY",
      "INSPECIONANDO_QA",
      "PREVIA_RETRY_PENDENTE",
    ] as const;

    it.each(inProgressStates)(
      "trata %s como em preparação/finalização em compact e completo (nunca NAO_SOLICITADA)",
      (status) => {
        const compact: string[] = [];
        appendSitePreviewContextLines(
          compact,
          { nome_negocio: "Clínica Alpha", previa_status: status },
          { options: {} },
          true,
          { compactForTurnContext: true },
        );
        const compactTxt = compact.join("\n");
        expect(compactTxt).toContain(status);
        expect(compactTxt).toContain("em preparação/finalização");
        expect(compactTxt).not.toContain("NAO_SOLICITADA");

        const full: string[] = [];
        appendSitePreviewContextLines(
          full,
          { nome_negocio: "Clínica Alpha", previa_status: status },
          { options: {} },
          true,
        );
        const fullTxt = full.join("\n");
        expect(fullTxt).toContain("EM PREPARAÇÃO / FINALIZAÇÃO");
        expect(fullTxt).not.toContain("AINDA NÃO SOLICITADA");
      },
    );

    it.each(["PREVIA_FALHOU", "PREVIA_FALHA_DEFINITIVA"] as const)(
      "nunca trata %s como AINDA NÃO SOLICITADA e aplica proteção anti-vácuo",
      (status) => {
        const compact: string[] = [];
        appendSitePreviewContextLines(
          compact,
          { nome_negocio: "Salão Bela", previa_status: status },
          { options: {} },
          true,
          { compactForTurnContext: true },
        );
        expect(compact.join("\n")).toContain("proteção anti-vácuo");
        expect(compact.join("\n")).not.toContain("NAO_SOLICITADA");

        const full: string[] = [];
        appendSitePreviewContextLines(
          full,
          { nome_negocio: "Salão Bela", previa_status: status },
          { options: {} },
          true,
        );
        const fullTxt = full.join("\n");
        expect(fullTxt).toContain("PROTEÇÃO ANTI-VÁCUO");
        expect(fullTxt).toContain("ajustes visuais");
        expect(fullTxt).not.toContain("AINDA NÃO SOLICITADA");
      },
    );

    it("trata PREVIA_AGUARDANDO_ENTREGA, PREVIA_PRONTA, PREVIA_ENTREGUE/ENVIADA, REUNIAO_AGENDADA, FECHADO e PREVIA_ACEITA_X1", () => {
      // PREVIA_AGUARDANDO_ENTREGA
      const waitingLines: string[] = [];
      appendSitePreviewContextLines(
        waitingLines,
        {
          nome_negocio: "Padaria Sol",
          previa_status: "PREVIA_AGUARDANDO_ENTREGA",
          link_previa: "https://padaria-sol.vercel.app",
          previa_agendada_para: "2026-12-03T18:30:00.000Z",
        },
        { options: {} },
        true,
        { compactForTurnContext: true },
      );
      expect(waitingLines.join("\n")).toContain("https://padaria-sol.vercel.app");
      expect(waitingLines.join("\n")).toContain("entregar imediatamente");

      const waitingFull: string[] = [];
      appendSitePreviewContextLines(
        waitingFull,
        {
          nome_negocio: "Padaria Sol",
          previa_status: "PREVIA_AGUARDANDO_ENTREGA",
          link_previa: "https://padaria-sol.vercel.app",
          previa_agendada_para: "2026-12-03T18:30:00.000Z",
        },
        { options: {} },
        true,
      );
      expect(waitingFull.join("\n")).toContain("https://padaria-sol.vercel.app");
      expect(waitingFull.join("\n")).toContain("entregar imediatamente");

      // PREVIA_ENTREGUE e legado ENVIADA
      for (const st of ["PREVIA_ENTREGUE", "ENVIADA"]) {
        const delivered: string[] = [];
        appendSitePreviewContextLines(
          delivered,
          {
            nome_negocio: "Padaria Sol",
            previa_status: st,
            link_previa: "https://padaria-sol.vercel.app",
          },
          { options: {} },
          true,
          { compactForTurnContext: true },
        );
        expect(delivered.join("\n")).toContain("PREVIA_ENTREGUE");
        expect(delivered.join("\n")).toContain("reunião de 15 min");

        const deliveredFull: string[] = [];
        appendSitePreviewContextLines(
          deliveredFull,
          {
            nome_negocio: "Padaria Sol",
            previa_status: st,
            link_previa: "https://padaria-sol.vercel.app",
          },
          { options: {} },
          true,
        );
        expect(deliveredFull.join("\n")).toContain("reunião de 15 min");
      }

      // REUNIAO_AGENDADA, FECHADO, PREVIA_ACEITA_X1
      for (const st of ["REUNIAO_AGENDADA", "FECHADO", "PREVIA_ACEITA_X1"]) {
        const compact: string[] = [];
        appendSitePreviewContextLines(
          compact,
          { nome_negocio: "Padaria Sol", previa_status: st },
          { options: {} },
          true,
          { compactForTurnContext: true },
        );
        expect(compact.join("\n")).toContain(st);

        const full: string[] = [];
        appendSitePreviewContextLines(
          full,
          { nome_negocio: "Padaria Sol", previa_status: st },
          { options: {} },
          true,
        );
        expect(full.join("\n")).not.toContain("AINDA NÃO SOLICITADA");
      }
    });
  });

  describe("2. preview-delivery-queue.ts & instrumentation.ts", () => {
    it("calculatePreviewDeliverySchedule aplica same_day_afternoon (<12h BRT -> hoje 15h-17h30±15m, >=12h BRT -> próximo dia útil 09h30-11h00±15m), immediate, next_day e d_plus_2", () => {
      // Quinta 10:00 BRT = 13:00 UTC
      const thu10Brt = new Date("2026-12-03T13:00:00.000Z");
      const sameDay = calculatePreviewDeliverySchedule("same_day_afternoon", thu10Brt, {
        deterministicJitterMinutes: 0,
      });
      // Deve cair hoje entre 14:45 e 17:45 BRT (17:45..20:45 UTC)
      expect(sameDay.scheduledFor.getUTCFullYear()).toBe(2026);
      expect(sameDay.scheduledFor.getUTCDate()).toBe(3);
      const spHourSameDay = sameDay.scheduledFor.getUTCHours() - 3;
      expect(spHourSameDay).toBeGreaterThanOrEqual(15);
      expect(spHourSameDay).toBeLessThanOrEqual(17);

      // Sexta 14:00 BRT = 17:00 UTC -> próximo dia útil = Segunda 09:30-11:00 BRT
      const fri14Brt = new Date("2026-12-04T17:00:00.000Z");
      const nextBiz = calculatePreviewDeliverySchedule(undefined, fri14Brt, {
        deterministicJitterMinutes: 0,
      });
      expect(nextBiz.timing).toBe("same_day_afternoon");
      expect(nextBiz.scheduledFor.getUTCDate()).toBe(7); // Segunda 07/12
      const spHourNextBiz = nextBiz.scheduledFor.getUTCHours() - 3;
      expect(spHourNextBiz).toBeGreaterThanOrEqual(9);
      expect(spHourNextBiz).toBeLessThanOrEqual(11);

      // immediate em horário comercial
      const imm = calculatePreviewDeliverySchedule("immediate", thu10Brt);
      expect(imm.scheduledFor.getTime()).toBe(thu10Brt.getTime());

      // next_day & d_plus_2
      const nextDay = calculatePreviewDeliverySchedule("next_day", thu10Brt, {
        deterministicJitterMinutes: 0,
      });
      expect(nextDay.scheduledFor.getUTCDate()).toBe(4); // Sexta
      const dPlus2 = calculatePreviewDeliverySchedule("d_plus_2", thu10Brt, {
        deterministicJitterMinutes: 0,
      });
      expect(dPlus2.scheduledFor.getUTCDate()).toBe(7); // Sexta + 1, Pula Sáb/Dom -> Segunda
    });

    it("reaper reseta linhas presas em processing (>10min) para pending e marca failed após exceder tentativas", async () => {
      const nowMs = Date.parse("2026-12-03T15:00:00.000Z");
      const stuckIso = new Date(nowMs - 15 * 60 * 1000).toISOString();

      dbState.tables.scheduled_preview_deliveries.push(
        {
          id: "stuck-recoverable",
          client_id: "c1",
          remote_jid: "5511999991111@s.whatsapp.net",
          instance_name: "chip-1",
          preview_url: "https://example.vercel.app",
          message_text: "Prévia!",
          delivery_slot: "now",
          scheduled_for: new Date(nowMs + 3600_000).toISOString(), // futuro, só reaparece como pending
          status: "processing",
          last_error: null,
          updated_at: stuckIso,
        },
        {
          id: "stuck-exhausted",
          client_id: "c1",
          remote_jid: "5511999992222@s.whatsapp.net",
          instance_name: "chip-1",
          preview_url: "https://example.vercel.app",
          message_text: "Prévia!",
          delivery_slot: "now",
          scheduled_for: stuckIso,
          status: "processing",
          last_error: "[reap:3] Recuperado anteriormente",
          updated_at: stuckIso,
        },
      );

      await tickScheduledPreviewDeliveries(nowMs);

      const row1 = dbState.tables.scheduled_preview_deliveries.find((r) => r.id === "stuck-recoverable");
      const row2 = dbState.tables.scheduled_preview_deliveries.find((r) => r.id === "stuck-exhausted");
      expect(row1?.status).toBe("pending");
      expect(String(row1?.last_error)).toContain("[reap:1]");
      expect(row2?.status).toBe("failed");
    });

    it("entrega com withSessionLock, grava PREVIA_ENTREGUE/PREVIA_PRONTA, bot_paused (ou mantém ativo com keep_ai_active), is_from_me=true e suporta ig:*", async () => {
      const nowIso = "2026-12-03T15:00:00.000Z";
      dbState.tables.contacts.push({
        id: "cont-wa",
        client_id: "c1",
        remote_jid: "5511988881111@s.whatsapp.net",
      });
      dbState.tables.sessions.push({
        id: "sess-wa",
        client_id: "c1",
        contact_id: "cont-wa",
        instance_name: "chip-wa",
        bot_status: "bot_active",
      });
      dbState.tables.leads_extraidos.push({
        id: 101,
        client_id: "c1",
        remoteJid: "5511988881111@s.whatsapp.net",
        status: "previa_solicitada",
        previa_status: "PREVIA_AGUARDANDO_ENTREGA",
      });

      const directItem: ScheduledPreviewDelivery = {
        id: "del-wa-1",
        client_id: "c1",
        contact_id: "cont-wa",
        remote_jid: "5511988881111@s.whatsapp.net",
        instance_name: "chip-wa",
        company_name: "Clínica Vida",
        preview_url: "https://clinica-vida.vercel.app",
        message_text: "Oi! Prévia pronta: https://clinica-vida.vercel.app",
        delivery_slot: "now",
        delivery_mode: "direct_link",
        scheduled_for: nowIso,
        status: "pending",
      };

      const okWa = await deliverSinglePreviewItem(directItem, nowIso);
      expect(okWa).toBe(true);
      expect(withSessionLockSpy).toHaveBeenCalledWith("c1:5511988881111@s.whatsapp.net");
      expect(dbState.tables.leads_extraidos[0].previa_status).toBe("PREVIA_ENTREGUE");
      expect(dbState.tables.sessions[0].bot_status).toBe("bot_paused");

      // Ping com keep_ai_active=true via ig:* (não bloqueado pelo governor de WA e não pausa bot)
      dbState.tables.contacts.push({
        id: "cont-ig",
        client_id: "c1",
        remote_jid: "ig:17841400001",
      });
      dbState.tables.sessions.push({
        id: "sess-ig",
        client_id: "c1",
        contact_id: "cont-ig",
        instance_name: "ig-oficial",
        bot_status: "bot_active",
      });
      dbState.tables.leads_extraidos.push({
        id: 102,
        client_id: "c1",
        remoteJid: "ig:17841400001",
        status: "previa_solicitada",
        previa_status: "PREVIA_AGUARDANDO_ENTREGA",
      });

      const igPingItem: ScheduledPreviewDelivery = {
        id: "del-ig-1",
        client_id: "c1",
        contact_id: "cont-ig",
        remote_jid: "ig:17841400001",
        instance_name: "ig-oficial",
        company_name: "Studio Beleza",
        preview_url: "https://studio-beleza.vercel.app",
        message_text: "Oi! Finalizei a prévia de vocês. Pode dar uma olhada agora?",
        delivery_slot: "now",
        delivery_mode: "ping_confirm",
        keep_ai_active: true,
        scheduled_for: nowIso,
        status: "pending",
      };

      const okIg = await deliverSinglePreviewItem(igPingItem, nowIso);
      expect(okIg).toBe(true);
      expect(sendChannelMock).toHaveBeenLastCalledWith(
        "ig:17841400001",
        "Oi! Finalizei a prévia de vocês. Pode dar uma olhada agora?",
        "ig-oficial",
      );
      expect(dbState.tables.leads_extraidos[1].previa_status).toBe("PREVIA_PRONTA");
      expect(dbState.tables.sessions[1].bot_status).toBe("bot_active");
      expect(dbState.tables.chats_dashboard.some((m) => m.is_from_me === true && m.channel === "instagram")).toBe(
        true,
      );
    });

    it("instrumentation.ts protege tickScheduledPreviewDeliveries com acquireDistributedTickLock('preview:deliveries', ...)", () => {
      const instrSrc = fs.readFileSync(path.resolve(process.cwd(), "src/instrumentation.ts"), "utf8");
      expect(instrSrc).toContain('acquireDistributedTickLock("preview:deliveries"');
      expect(instrSrc).toContain('releaseDistributedTickLock("preview:deliveries"');
      expect(instrSrc).toContain("tickScheduledPreviewDeliveries");
    });
  });

  describe("3. intelligent-followup.ts — PREVIEW_OWED_STATUSES, sites_closer_aula, D+14, secretária e sábado por nicho", () => {
    const mon11Brt = new Date("2026-11-30T14:00:00.000Z"); // 11:00 BRT
    const sat1030Brt = new Date("2026-11-28T13:30:00.000Z"); // Sábado 10:30 BRT
    const sat1430Brt = new Date("2026-11-28T17:30:00.000Z"); // Sábado 14:30 BRT

    const makeInput = (overrides: Partial<EvaluateFollowupLocksInput> = {}): EvaluateFollowupLocksInput => ({
      strategy: { ...SITES_CLOSER_AULA_FOLLOWUP_STRATEGY },
      now: mon11Brt,
      remoteJid: "5511977771234@s.whatsapp.net",
      pushName: "Clínica Saúde",
      isRegisteredActiveLead: true,
      lead: {
        id: 1,
        nome_negocio: "Clínica Saúde",
        ramo_negocio: "Médico / Clínica",
        status: "follow-up",
        previa_status: null,
        opt_out: false,
        business_details: null,
      },
      session: { bot_status: "bot_active", paused_by: null, paused_at: null },
      messages: [
        {
          sender_type: "ai",
          is_from_me: true,
          content: "Oi!",
          created_at: new Date(mon11Brt.getTime() - 48 * 3600_000).toISOString(),
        },
      ],
      attemptsSent: 0,
      lastFollowupSentAt: null,
      hasActiveFutureAppointment: false,
      scheduledCallback: null,
      dailyInstanceCount: 0,
      dailyTenantCount: 0,
      chipHealth: { connected: true },
      ...overrides,
    });

    it("preserva FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY intacto e exporta PREVIEW_OWED_STATUSES bloqueando todas as etapas na Trava 11", () => {
      expect(FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY.preset).toBe("felipe_consultive");
      expect(FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY.cold_delays_days).toEqual([3, 6, 9]);
      expect(PREVIEW_OWED_STATUSES).toEqual([
        "PREVIA_SOLICITADA",
        "GERANDO_WORKSPACE",
        "EXECUTANDO_OPENCODE",
        "FAZENDO_DEPLOY",
        "INSPECIONANDO_QA",
        "PREVIA_RETRY_PENDENTE",
        "PREVIA_AGUARDANDO_ENTREGA",
        "PREVIA_FALHA_DEFINITIVA",
      ]);

      for (const st of PREVIEW_OWED_STATUSES) {
        const res = evaluateIntelligentFollowupLocks(
          makeInput({
            lead: { id: 1, nome_negocio: "Clínica", previa_status: st, status: "em_conversa", opt_out: false },
          }),
        );
        expect(res.allowed, `status ${st} deve bloquear follow-up`).toBe(false);
        expect(res.blockingLock?.lockNumber).toBe(11);
        expect(res.blockingLock?.code).toBe("waiting_our_preview_delivery");
      }

      // Tolerância legada paused_by === "paused_manual" || paused_by === "bot_paused"
      for (const pausedByVal of ["paused_manual", "bot_paused"]) {
        const paused = evaluateIntelligentFollowupLocks(
          makeInput({
            session: {
              bot_status: "bot_paused",
              paused_by: pausedByVal,
              paused_at: new Date(mon11Brt.getTime() - 2 * 3600_000).toISOString(),
            },
          }),
        );
        expect(paused.allowed).toBe(false);
        expect(paused.blockingLock?.lockNumber).toBe(4);
      }
    });

    it("preset sites_closer_aula não oferece ajuste grátis/áudio 30s, limita cold=2 e post_preview=3, suporta D+14 (<=43200 min) e {{gancho_inicial}}", () => {
      const normalized = normalizeIntelligentFollowupStrategy({ preset: "sites_closer_aula", enabled: true });
      expect(normalized.preset).toBe("sites_closer_aula");
      expect(normalized.max_attempts_cold).toBe(2);
      expect(normalized.max_attempts_post_preview).toBe(3);

      const allTemplates = [
        ...normalized.templates.cold,
        ...normalized.templates.post_preview_not_opened,
        ...normalized.templates.post_preview_opened,
        ...normalized.templates.proposal_sent,
      ].join("\n");
      expect(allTemplates.toLowerCase()).not.toContain("ajuste grátis");
      expect(allTemplates.toLowerCase()).not.toContain("ajustar fotos");
      expect(allTemplates.toLowerCase()).not.toContain("áudio de 30");

      // Cold max_attempts_cold = 2
      const coldMaxed = evaluateIntelligentFollowupLocks(makeInput({ attemptsSent: 2 }));
      expect(coldMaxed.allowed).toBe(false);
      expect(coldMaxed.blockingLock?.code).toBe("max_attempts_reached");

      // Post-preview permite 3 tentativas
      const post2 = evaluateIntelligentFollowupLocks(
        makeInput({
          attemptsSent: 2,
          lead: {
            id: 1,
            nome_negocio: "Clínica",
            status: "previa_enviada",
            previa_link_enviado_em: new Date(mon11Brt.getTime() - 48 * 3600_000).toISOString(),
            link_previa: "https://clinica.vercel.app",
          },
        }),
      );
      expect(post2.allowed).toBe(true);
      expect(post2.isBreakupStep).toBe(true);

      // Suporte D+14 sem truncar em 10080 min
      const d14Strategy = normalizeIntelligentFollowupStrategy({
        preset: "sites_closer_aula",
        enabled: true,
        cold_delays_days: [14],
        post_preview_delays_days: [1, 4, 7, 14],
      });
      const legacy = buildLegacyFollowUpConfigFromStrategy(d14Strategy, { stage: "no_reply_after_open" });
      expect(legacy.follow_up_1h_delay_minutes).toBe(20160);
      expect(computeFollowupStepDelayDays(d14Strategy, 4, "preview_sent_not_opened")).toBe(7);

      // {{gancho_inicial}} vindo de business_details.outreach_hook
      const rendered = renderFollowupFallbackTemplate({
        strategy: normalized,
        stage: "no_reply_after_open",
        attemptIndex: 0,
        remoteJid: "5511977771234@s.whatsapp.net",
        lead: {
          nome_negocio: "Clínica Saúde",
          business_details: {
            outreach_hook: { hookText: "Vi que vocês têm 120 avaliações 4.9★ no Google, mas ainda sem site." },
          },
        },
        now: mon11Brt,
      });
      expect(rendered).toContain("120 avaliações 4.9★");
    });

    it("detectGatekeeperSecretary + allow_same_day_for_secretary libera 1 toque no mesmo dia e niche_saturday_rules libera sábado manhã p/ médico e bloqueia B2B", () => {
      const sec = detectGatekeeperSecretary([
        { sender_type: "customer", is_from_me: false, content: "Bom dia! Sou a secretária, o Dr. está em consulta." },
      ]);
      expect(sec.isSecretary).toBe(true);

      // Mensagem enviada há 6h — normal (24h) bloquearia, mas secretária libera 1x no mesmo dia (>=5h)
      const sameDayAllowed = evaluateIntelligentFollowupLocks(
        makeInput({
          attemptsSent: 0,
          messages: [
            {
              sender_type: "ai",
              is_from_me: true,
              content: "Oi!",
              created_at: new Date(mon11Brt.getTime() - 7 * 3600_000).toISOString(),
            },
            {
              sender_type: "customer",
              is_from_me: false,
              content: "Sou a secretária, o Dr. está em atendimento.",
              created_at: new Date(mon11Brt.getTime() - 6.5 * 3600_000).toISOString(),
            },
            {
              sender_type: "ai",
              is_from_me: true,
              content: "Sem problema, aguardo!",
              created_at: new Date(mon11Brt.getTime() - 6 * 3600_000).toISOString(),
            },
          ],
        }),
      );
      expect(sameDayAllowed.allowed).toBe(true);

      // Sábado manhã (10:30 BRT): médico LIBERADO, sábado à tarde (14:30 BRT) BLOQUEADO, contabilidade/B2B BLOQUEADA
      const doctorSatMorning = evaluateBusinessWindow(
        sat1030Brt,
        SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.business_hours,
        "sunday_only",
        {
          nicheSaturdayRules: SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.niche_saturday_rules,
          lead: { ramo_negocio: "Médico Cardiologista", categoria: "Clínica Médica" },
        },
      );
      expect(doctorSatMorning.allowed).toBe(true);

      const doctorSatAfternoon = evaluateBusinessWindow(
        sat1430Brt,
        SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.business_hours,
        "sunday_only",
        {
          nicheSaturdayRules: SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.niche_saturday_rules,
          lead: { ramo_negocio: "Médico Cardiologista" },
        },
      );
      expect(doctorSatAfternoon.allowed).toBe(false);

      const b2bSatMorning = evaluateBusinessWindow(
        sat1030Brt,
        SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.business_hours,
        "sunday_only",
        {
          nicheSaturdayRules: SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.niche_saturday_rules,
          lead: { ramo_negocio: "Contabilidade Empresarial", categoria: "Escritório Contábil" },
        },
      );
      expect(b2bSatMorning.allowed).toBe(false);
      expect(b2bSatMorning.reason).toBe("weekend_guard_blocked");
    });

    it("processClaim integra computeAgentFollowupStepDelayMinutes passando p_next_delay_minutes para prepare_agent_followup", async () => {
      const workerSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/workers/agent-followup-worker.ts"),
        "utf8",
      );
      expect(workerSrc).toContain("p_next_delay_minutes");
      expect(workerSrc).toContain("computeAgentFollowupStepDelayMinutes");
    });
  });

  describe("4. Locks Redis no ChipReputationGovernor e ManualSendRegistry", () => {
    it("coordena governor_mutex:<clientId>:<instance> e cotas entre dois processos simulados e degrada limpo sem Redis", async () => {
      const fakeRedis = createFakeRedisExecutor();
      setGovernorRedisExecutorForTests(fakeRedis.executor);

      const nowMs = Date.parse("2026-12-03T15:00:00.000Z");
      dbState.tables.whatsapp_warmup_configs.push({
        client_id: "tenant-redis",
        instance_name: "chip-redis-1",
        enabled: true,
        stage: 4,
        days_active: 25,
        health_score: 100,
        is_quarantined: false,
      });
      await saveMetaChipState("tenant-redis", "chip-redis-1", {
        instanceName: "chip-redis-1",
        fsmState: "S5_OUTBOUND_RAMP",
        fsmStateEnteredAt: new Date(nowMs - 10 * 86400_000).toISOString(),
        outboundRampStep: 0,
        outboundRampStepSince: new Date(nowMs - 86400_000).toISOString(),
        coldHistory3d: [],
        coldSent7d: 5,
        coldReplies7d: 2,
        unansweredCold7d: 1,
        hostileOptOuts7d: 0,
        permanentlyBanned: false,
        bannedAt: null,
        bannedReason: null,
        statusCooldownUntil: null,
        defenseUntil: null,
        defenseReason: null,
        updatedAt: new Date(nowMs).toISOString(),
      });

      // Processo A reserva slot
      const slotA = await reserveOutboundSlot({
        clientId: "tenant-redis",
        instanceName: "chip-redis-1",
        kind: "followup",
        remoteJid: "5511999990001@s.whatsapp.net",
        nowMs,
      });
      expect(slotA.granted).toBe(true);
      expect(fakeRedis.store.has("governor_mutex:tenant-redis:chip-redis-1")).toBe(true);

      // Simula Processo B (limpando estado em memória local, mantendo Redis compartilhado)
      resetGovernorForTests();
      const slotBBlocked = await reserveOutboundSlot({
        clientId: "tenant-redis",
        instanceName: "chip-redis-1",
        kind: "followup",
        remoteJid: "5511999990002@s.whatsapp.net",
        nowMs,
      });
      expect(slotBBlocked.granted).toBe(false);
      expect(slotBBlocked.reason).toContain("governor_mutex");

      // Processo A libera mutex -> Processo B consegue reservar e enxerga followupUsed = 1 do Processo A!
      slotA.release();
      await new Promise((r) => setTimeout(r, 15));
      const slotBGranted = await reserveOutboundSlot({
        clientId: "tenant-redis",
        instanceName: "chip-redis-1",
        kind: "followup",
        remoteJid: "5511999990002@s.whatsapp.net",
        nowMs: nowMs + 1000,
      });
      expect(slotBGranted.granted).toBe(true);
      expect(slotBGranted.budget.followupUsed).toBe(2);
      slotBGranted.release();

      const snap = await canDispatchOnInstance({
        clientId: "tenant-redis",
        instanceName: "chip-redis-1",
        kind: "followup",
        nowMs: nowMs + 2000,
      });
      expect(snap.budget.followupUsed).toBe(2);

      // Degradação limpa sem Redis
      setGovernorRedisExecutorForTests(null);
      resetGovernorForTests();
      const degradedSlot = await reserveOutboundSlot({
        clientId: "tenant-redis",
        instanceName: "chip-redis-1",
        kind: "followup",
        remoteJid: "5511999990003@s.whatsapp.net",
        nowMs: nowMs + 3000,
      });
      expect(degradedSlot.granted).toBe(true);
      degradedSlot.release();
    });

    it("coordena registerPendingAutomatedSend entre processos via Redis e degrada limpo em memória quando Redis ausente", async () => {
      const fakeRedis = createFakeRedisExecutor();
      setManualSendRegistryRedisExecutorForTests(fakeRedis.executor);

      const persisted = await registerPendingAutomatedSendAsync(
        "chip-web",
        "5511988887777@s.whatsapp.net",
        "Oi! Prévia da Clínica Vida pronta!",
      );
      expect(persisted).toBe(true);

      // Simula container web separado limpando o Map local em memória
      globalThis.__pendingAutomatedSends?.clear();
      expect(
        isPendingAutomatedSend("chip-web", "5511988887777@s.whatsapp.net", "Oi! Prévia da Clínica Vida pronta!"),
      ).toBe(false);

      // Consulta assíncrona encontra e consome do Redis (apenas 1x)
      const hitCrossProcess = await isPendingAutomatedSendAsync(
        "chip-web",
        "551188887777@s.whatsapp.net", // variante BR sem 9º dígito
        "oi prévia da clínica vida pronta",
      );
      expect(hitCrossProcess).toBe(true);

      const secondHit = await isPendingAutomatedSendAsync(
        "chip-web",
        "5511988887777@s.whatsapp.net",
        "Oi! Prévia da Clínica Vida pronta!",
      );
      expect(secondHit).toBe(false);

      // Sem Redis, degrada limpo para memória
      setManualSendRegistryRedisExecutorForTests(null);
      const memOnly = await registerPendingAutomatedSendAsync("chip-mem", "5511911112222", "Olá");
      expect(memOnly).toBe(false);
      expect(await isPendingAutomatedSendAsync("chip-mem", "5511911112222", "Olá")).toBe(true);
    });

    it("UI normalizer preserva sites_closer_aula para autorizados e isola Academia para neutro; mentor-presets sem ajustes grátis", async () => {
      const { normalizeUiFollowupStrategy } = await import("@/lib/followup-presets");
      const {
        POST_PREVIEW_FOLLOWUP_PRESET,
        SARAH_AUTONOMOUS_CLOSER_PROMPT,
        SARAH_MENTOR_2STEP_PROMPT,
      } = await import("@/lib/mentor-presets");

      const sarahUi = normalizeUiFollowupStrategy(
        { ...SITES_CLOSER_AULA_FOLLOWUP_STRATEGY, enabled: true },
        true,
      );
      expect(sarahUi.preset).toBe("sites_closer_aula");
      expect(sarahUi.max_attempts_cold).toBe(2);
      expect(sarahUi.max_attempts_post_preview).toBe(3);
      expect(sarahUi.niche_saturday_rules?.mode).toBe("smart_by_niche");
      expect(sarahUi.allow_same_day_for_secretary).toBe(true);
      expect(sarahUi.use_initial_hook).toBe(true);

      const academiaUi = normalizeUiFollowupStrategy(
        { ...SITES_CLOSER_AULA_FOLLOWUP_STRATEGY, enabled: true },
        false,
      );
      expect(academiaUi.preset).toBe("generic_neutral");
      expect(academiaUi.niche_saturday_rules).toBeUndefined();
      expect(academiaUi.allow_after_human_handoff_post_preview).toBe(false);

      const postTexts = [
        ...POST_PREVIEW_FOLLOWUP_PRESET.steps.map((s) => s.template),
        ...(POST_PREVIEW_FOLLOWUP_PRESET.steps_opened ?? []).map((s) => s.template),
      ].join("\n").toLowerCase();
      expect(postTexts).not.toContain("ajusto na hora");
      expect(postTexts).not.toContain("áudio rapidinho de 30s");

      expect(SARAH_MENTOR_2STEP_PROMPT).toBe(SARAH_AUTONOMOUS_CLOSER_PROMPT);
      expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).toContain("{{avaliacoes}}");
      expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).not.toContain("{{avaliações}}");
      expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).not.toContain("SUGESTAO_HORARIOS");
      expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).not.toContain("[R$ XXX]");
      expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).not.toContain("[NOME_DA_SUA_MARCA]");
      expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).toContain("consultar_cardapio_proposta");
      expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).toContain("solicitar_previa_site");
      expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).toContain("check_google_calendar_availability");

      // Itens 2-7 + ausência total de 50% / 50/50 / split_50_50 em follow-up, mentor-presets e site-preview-context
      for (const word of ["simples", "barato", "promoção", "descontinho", "só um site", "a partir de"]) {
        expect(SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.tone_instructions?.toLowerCase()).toContain(word);
        expect(SARAH_AUTONOMOUS_CLOSER_PROMPT.toLowerCase()).toContain(word);
      }
      expect(SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.tone_instructions).toContain("-10% no Pix à vista");
      expect(SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.tone_instructions).toContain("NUNCA peça celular pessoal");
      expect(SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.tone_instructions).toContain("abrir pelo celular");

      const allFollowupTemplates = [
        ...SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.templates.cold,
        ...SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.templates.post_preview_not_opened,
        ...SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.templates.post_preview_opened,
        ...SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.templates.proposal_sent,
        SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.templates.scheduled_callback,
      ].join("\n");
      expect(allFollowupTemplates).not.toMatch(/50%|50\/50|split_50_50/i);
      expect(SITES_CLOSER_AULA_FOLLOWUP_STRATEGY.tone_instructions || "").not.toMatch(/50%|50\/50|split_50_50/i);
      expect(SARAH_AUTONOMOUS_CLOSER_PROMPT).not.toMatch(/50%|50\/50|split_50_50/i);

      const fullPreviewLines: string[] = [];
      appendSitePreviewContextLines(
        fullPreviewLines,
        {
          nome_negocio: "Clínica Modelo",
          previa_status: "PREVIA_PRONTA",
          link_previa: "https://preview.exemplo.com/clinica-modelo",
        },
        { options: { site_preview_confirm_before_link: false } },
        true,
      );
      const fullPreviewText = fullPreviewLines.join("\n");
      expect(fullPreviewText).toContain("abrir pelo celular");
      expect(fullPreviewText).toContain("100% personalizáveis após a aprovação");
    });
  });
});
