// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  tables: {
    chat_buffers: [] as Row[],
    app_settings: [] as Row[],
    ai_token_usage: [] as Row[],
    clients: [] as Row[],
    channel_connections: [] as Row[],
    agent_settings: [] as Row[],
    agent_stages: [] as Row[],
    agent_knowledge: [] as Row[],
    sessions: [] as Row[],
    chats_dashboard: [] as Row[],
    leads_extraidos: [] as Row[],
    contacts: [] as Row[],
    webhook_logs: [] as Row[],
    whatsapp_warmup_groups: [] as Row[],
    whatsapp_warmup_group_members: [] as Row[],
    whatsapp_warmup_logs: [] as Row[],
  } as Record<string, Row[]>,
  hasInternalSecret: true,
  leaveGroup: vi.fn(async () => true),
  sendMessage: vi.fn(async () => ({ ok: true, messageId: "OUT-1" })),
  sendMedia: vi.fn(async () => ({ ok: true, messageId: "MEDIA-1" })),
  startAiChat: vi.fn(),
  onChatBufferInsert: null as ((row: Row) => void) | null,
  chatBufferDeleteHistory: [] as Array<{
    filters: Array<{ op: string; col: string; val: unknown }>;
    deletedCount: number;
    remainingAfterDelete: number;
  }>,
  aiUsageQueryCount: 0,
}));

function makeTableQuery(tableName: string) {
  const filters: Array<{ op: string; col: string; val: unknown }> = [];
  let op: "select" | "insert" | "upsert" | "update" | "delete" = "select";
  let payload: Row | Row[] | null = null;
  let onConflictCols: string[] = [];
  let orderCol: string | null = null;
  let orderAsc = true;
  let limitNum: number | null = null;
  let rangeBounds: [number, number] | null = null;
  let single = false;

  const matchRow = (row: Row) =>
    filters.every((f) => {
      const val = row[f.col];
      if (f.op === "eq") return val === f.val;
      if (f.op === "neq") return val !== f.val;
      if (f.op === "in" && Array.isArray(f.val)) return f.val.includes(val);
      if (f.op === "lt") return String(val ?? "") < String(f.val ?? "");
      if (f.op === "gte") return String(val ?? "") >= String(f.val ?? "");
      if (f.op === "gt") return String(val ?? "") > String(f.val ?? "");
      return true;
    });

  const execute = async () => {
    if (!state.tables[tableName]) state.tables[tableName] = [];
    const list = state.tables[tableName];

    if (tableName === "ai_token_usage" && op === "select") {
      state.aiUsageQueryCount += 1;
    }

    if (op === "insert" && payload) {
      const items = Array.isArray(payload) ? payload : [payload];
      const inserted: Row[] = [];
      for (const item of items) {
        if (tableName === "chat_buffers") {
          const dup = list.some(
            (r) => r.remote_jid === item.remote_jid && r.instance_name === item.instance_name,
          );
          if (dup) {
            return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
          }
          const copy = { ...item };
          list.push(copy);
          inserted.push(copy);
          state.onChatBufferInsert?.(copy);
        } else if (tableName === "app_settings") {
          const dup = list.some((r) => r.key === item.key);
          if (dup) {
            return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
          }
          const copy = { ...item };
          list.push(copy);
          inserted.push(copy);
        } else {
          const copy = { id: item.id ?? `${tableName}-${list.length + 1}`, ...item };
          list.push(copy);
          inserted.push(copy);
        }
      }
      return { data: single ? inserted[0] ?? null : inserted, error: null };
    }

    if (op === "upsert" && payload) {
      const items = Array.isArray(payload) ? payload : [payload];
      for (const item of items) {
        const idx = list.findIndex((r) =>
          onConflictCols.length > 0
            ? onConflictCols.every((c) => r[c] === item[c])
            : tableName === "app_settings" && r.key === item.key,
        );
        if (idx >= 0) {
          list[idx] = { ...list[idx], ...item };
        } else {
          list.push({ ...item });
        }
      }
      return { data: items, error: null };
    }

    if (op === "update" && payload && !Array.isArray(payload)) {
      const matched = list.filter(matchRow);
      for (const row of matched) {
        Object.assign(row, payload);
      }
      return {
        data: single ? (matched[0] ? { ...matched[0] } : null) : matched.map((r) => ({ ...r })),
        error: null,
      };
    }

    if (op === "delete") {
      const removed = list.filter(matchRow);
      state.tables[tableName] = list.filter((r) => !matchRow(r));
      if (tableName === "chat_buffers") {
        state.chatBufferDeleteHistory.push({
          filters: filters.map((f) => ({ ...f })),
          deletedCount: removed.length,
          remainingAfterDelete: state.tables[tableName].length,
        });
      }
      return { data: removed, error: null };
    }

    let rows = list.filter(matchRow);
    if (orderCol) {
      const col = orderCol;
      rows = [...rows].sort((a, b) => {
        const av = String(a[col] ?? "");
        const bv = String(b[col] ?? "");
        return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
      });
    }
    if (rangeBounds) {
      rows = rows.slice(rangeBounds[0], rangeBounds[1] + 1);
    } else if (limitNum !== null) {
      rows = rows.slice(0, limitNum);
    }
    return {
      data: single ? rows[0] ?? null : rows,
      error: null,
      count: rows.length,
    };
  };

  const builder: Record<string, unknown> = {
    select: () => builder,
    insert: (data: Row | Row[]) => {
      op = "insert";
      payload = data;
      return builder;
    },
    upsert: (data: Row | Row[], opts?: { onConflict?: string }) => {
      op = "upsert";
      payload = data;
      onConflictCols = String(opts?.onConflict || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      return builder;
    },
    update: (data: Row) => {
      op = "update";
      payload = data;
      return builder;
    },
    delete: () => {
      op = "delete";
      return builder;
    },
    eq: (col: string, val: unknown) => {
      filters.push({ op: "eq", col, val });
      return builder;
    },
    neq: (col: string, val: unknown) => {
      filters.push({ op: "neq", col, val });
      return builder;
    },
    in: (col: string, val: unknown[]) => {
      filters.push({ op: "in", col, val });
      return builder;
    },
    lt: (col: string, val: unknown) => {
      filters.push({ op: "lt", col, val });
      return builder;
    },
    gte: (col: string, val: unknown) => {
      filters.push({ op: "gte", col, val });
      return builder;
    },
    gt: (col: string, val: unknown) => {
      filters.push({ op: "gt", col, val });
      return builder;
    },
    or: () => builder,
    like: () => builder,
    ilike: () => builder,
    order: (col: string, opts?: { ascending?: boolean }) => {
      orderCol = col;
      orderAsc = opts?.ascending !== false;
      return builder;
    },
    limit: (n: number) => {
      limitNum = n;
      return builder;
    },
    range: (from: number, to: number) => {
      rangeBounds = [from, to];
      return execute();
    },
    single: () => {
      single = true;
      return execute();
    },
    maybeSingle: () => {
      single = true;
      return execute();
    },
    then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      execute().then(resolve, reject),
  };

  return builder;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => makeTableQuery(table),
  },
}));

vi.mock("@/lib/internal-auth", () => ({
  hasInternalSecret: () => state.hasInternalSecret,
}));

vi.mock("@/lib/evolution", () => ({
  getEvolutionConfig: vi.fn(async () => ({ instance: "inst-l3" })),
  evolution: {
    leaveGroup: state.leaveGroup,
    markMessageAsRead: vi.fn(async () => true),
    sendReaction: vi.fn(async () => ({ key: { id: "REACT-1" } })),
    getStatus: vi.fn(async () => ({ state: "open" })),
  },
}));

vi.mock("@/lib/channel", () => ({
  WHATSAPP_PROVIDERS: ["evolution", "evolution_go", "whatsapp_cloud"],
  isInstagramProvider: (p: string | null | undefined) => String(p || "").startsWith("instagram"),
  sendMessage: state.sendMessage,
  sendMedia: state.sendMedia,
}));

vi.mock("@/lib/ai-keys", () => ({
  getAiKeys: vi.fn(async () => ({ gemini: "test-gemini-key", openrouter: null, nvidia: null })),
}));

vi.mock("@/lib/ai-default-model", () => ({
  resolveModel: vi.fn(async () => "gemini-2.5-flash"),
  mapModelAsync: vi.fn(async (m: string) => m),
}));

vi.mock("@/lib/ai-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ai-provider")>();
  return { ...actual, startAiChat: state.startAiChat };
});

vi.mock("@/lib/agent-config-cache", () => ({
  getCachedAgentStaticBundle: vi.fn(async () => ({
    agentConfig: state.tables.agent_settings[0] ?? null,
    leadStages: [],
    knowledgeTopics: [],
    hasCatalogOrPhotoKb: false,
    hasPhotoKb: false,
    hasStockKb: false,
  })),
}));

import {
  checkTenantAiQuota,
  recordTenantUsageDelta,
  resetSaasLimitsStateForTests,
  reserveTenantAiQuota,
  setSaasLimitsRedisExecutorForTests,
} from "../saas-limits";
import {
  resetTtsMirrorStateForTests,
  setTtsMirrorRedisExecutorForTests,
  synthesizePttAudioOggOpus,
} from "../agent/tts-mirror";
import {
  cleanupDeadWarmupGroups,
  resetGroupReceiveBufferForTests,
} from "../warmup/warmup-groups";
import { POST as agentProcessPost } from "../../app/api/agent/process/route";
import { POST as whatsappWebhookPost } from "../../app/api/webhooks/whatsapp/route";

function createInMemoryRedisMock() {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();
  const calls: string[][] = [];

  const executor = async (args: string[]) => {
    calls.push(args);
    const cmd = String(args[0] || "").toUpperCase();
    const key = String(args[1] || "");

    if (cmd === "GET") {
      return store.has(key) ? store.get(key)! : null;
    }
    if (cmd === "SET") {
      const value = String(args[2] ?? "");
      const hasNx = args.includes("NX");
      if (hasNx && store.has(key)) return null;
      store.set(key, value);
      const exIdx = args.indexOf("EX");
      if (exIdx >= 0 && args[exIdx + 1]) {
        ttls.set(key, Number(args[exIdx + 1]));
      }
      return "OK";
    }
    if (cmd === "INCR") {
      const next = (Number(store.get(key) ?? 0) || 0) + 1;
      store.set(key, String(next));
      return next;
    }
    if (cmd === "DECR") {
      const next = (Number(store.get(key) ?? 0) || 0) - 1;
      store.set(key, String(next));
      return next;
    }
    if (cmd === "INCRBY") {
      const delta = Number(args[2] || 0);
      const next = (Number(store.get(key) ?? 0) || 0) + delta;
      store.set(key, String(next));
      return next;
    }
    if (cmd === "DECRBY") {
      const delta = Number(args[2] || 0);
      const next = (Number(store.get(key) ?? 0) || 0) - delta;
      store.set(key, String(next));
      return next;
    }
    if (cmd === "INCRBYFLOAT") {
      const delta = Number(args[2] || 0);
      const next = Math.round(((Number(store.get(key) ?? 0) || 0) + delta) * 1e10) / 1e10;
      store.set(key, String(next));
      return String(next);
    }
    if (cmd === "EXPIRE") {
      ttls.set(key, Number(args[2] || 0));
      return 1;
    }
    return null;
  };

  return { store, ttls, calls, executor };
}

beforeEach(() => {
  for (const key of Object.keys(state.tables)) {
    state.tables[key] = [];
  }
  state.hasInternalSecret = true;
  state.onChatBufferInsert = null;
  state.chatBufferDeleteHistory = [];
  state.aiUsageQueryCount = 0;
  state.leaveGroup.mockReset().mockResolvedValue(true);
  state.sendMessage.mockReset().mockResolvedValue({ ok: true, messageId: "OUT-1" });
  state.sendMedia.mockReset().mockResolvedValue({ ok: true, messageId: "MEDIA-1" });
  state.startAiChat.mockReset().mockResolvedValue({
    provider: "gemini",
    modelUsed: () => "gemini-2.5-flash",
    sendUser: vi.fn().mockResolvedValue({
      text: "Olá! Tudo bem?",
      toolCalls: [],
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    }),
    sendToolResults: vi.fn(),
  });
  resetSaasLimitsStateForTests();
  setSaasLimitsRedisExecutorForTests(null);
  resetTtsMirrorStateForTests();
  setTtsMirrorRedisExecutorForTests(null);
  resetGroupReceiveBufferForTests();
});

afterEach(() => {
  setSaasLimitsRedisExecutorForTests(null);
  setTtsMirrorRedisExecutorForTests(null);
  vi.useRealTimers();
});

describe("Lote 3 Runtime Regression Suite", () => {
  it("BUG-031: deleteChatBufferLock usa compare-and-delete em expires_at e não apaga lock roubado por Worker 2", async () => {
    const clientId = "00000000-0000-0000-0000-00000000c031";
    const remoteJid = "5511988887777@s.whatsapp.net";
    const instanceName = "inst-buffer-cas";

    state.tables.channel_connections.push({
      instance_name: instanceName,
      client_id: clientId,
      agent_id: 11,
      provider: "evolution",
      provider_config: { enabled: true },
    });
    state.tables.agent_settings.push({
      id: 11,
      client_id: clientId,
      name: "Buffer Agent",
      is_active: true,
      is_24h: true,
      disable_groups: false,
      main_prompt: "Atenda",
      target_model: "gemini-2.5-flash",
      options: {
        message_buffer_seconds: 0.08,
        humanize_messages: false,
        typing_delay_seconds: 0,
      },
    });
    state.tables.sessions.push({
      id: "sess-cas-1",
      client_id: clientId,
      instance_name: instanceName,
      bot_status: "bot_active",
      agent_id: 11,
    });

    let worker1LockRow: Row | null = null;
    state.onChatBufferInsert = (row) => {
      if (!worker1LockRow) {
        worker1LockRow = row;
      }
    };

    const req1 = new NextRequest("http://localhost/api/agent/process", {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "internal" },
      body: JSON.stringify({
        instanceName,
        remoteJid,
        text: "msg 1",
        messageId: "m-1",
        sessionId: "sess-cas-1",
        isTestMode: false,
      }),
    });

    const worker1Promise = agentProcessPost(req1);

    // Aguarda Worker 1 inserir o lock em chat_buffers
    await vi.waitFor(() => expect(worker1LockRow).not.toBeNull());
    const worker1ExpiresAt = String(worker1LockRow!.expires_at);

    // Simula expiração do lock do Worker 1 enquanto Worker 1 ainda está dormindo/travado
    worker1LockRow!.expires_at = new Date(Date.now() - 5_000).toISOString();

    // Worker 2 chega, detecta lock órfão expirado, rouba via stealExpiredChatBufferLock e dorme 1.5s
    state.tables.agent_settings[0].options = {
      message_buffer_seconds: 1.5,
      humanize_messages: false,
      typing_delay_seconds: 0,
    };
    const req2 = new NextRequest("http://localhost/api/agent/process", {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "internal" },
      body: JSON.stringify({
        instanceName,
        remoteJid,
        text: "msg 2",
        messageId: "m-2",
        sessionId: "sess-cas-1",
        isTestMode: false,
      }),
    });

    const worker2Promise = agentProcessPost(req2);

    // Aguarda Worker 2 roubar o lock (novo expires_at != worker1ExpiresAt)
    await vi.waitFor(() => {
      const current = state.tables.chat_buffers[0];
      expect(current).toBeDefined();
      expect(String(current.expires_at)).not.toBe(worker1ExpiresAt);
      expect(new Date(String(current.expires_at)).getTime()).toBeGreaterThan(Date.now());
    });
    const worker2ExpiresAt = String(state.tables.chat_buffers[0].expires_at);

    // Worker 1 termina antes do Worker 2 e tenta limpar seu lock no finally
    const res1 = await worker1Promise;
    expect(res1.status).toBe(200);

    // O lock do Worker 2 DEVE permanecer intacto após o finally do Worker 1!
    expect(state.tables.chat_buffers).toHaveLength(1);
    expect(state.tables.chat_buffers[0].expires_at).toBe(worker2ExpiresAt);
    expect(
      state.chatBufferDeleteHistory.some(
        (d) =>
          d.filters.some((f) => f.col === "expires_at" && f.val === worker1ExpiresAt) &&
          d.deletedCount === 0 &&
          d.remainingAfterDelete === 1,
      ),
    ).toBe(true);

    // Worker 2 finaliza e remove exatamente o próprio lock
    const res2 = await worker2Promise;
    expect(res2.status).toBe(200);
    expect(state.tables.chat_buffers).toHaveLength(0);
  });

  it("BUG-032 (Redis): reserveTenantAiQuota usa INCRBY/INCRBYFLOAT com TTL mensal e rollback atômico sob concorrência", async () => {
    const clientId = "tenant-redis-quota";
    const redis = createInMemoryRedisMock();
    setSaasLimitsRedisExecutorForTests(redis.executor);

    state.tables.app_settings.push({
      key: `saas_limits:${clientId}`,
      value: JSON.stringify({
        plan: "starter",
        monthly_token_limit: 1000,
        monthly_usd_limit: 1.0,
      }),
    });
    state.tables.ai_token_usage.push({
      client_id: clientId,
      total_tokens: 600,
      cost_usd: 0.4,
      created_at: new Date().toISOString(),
    });

    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        reserveTenantAiQuota(clientId, { tokens: 200, usd: 0.2 }),
      ),
    );

    const allowedCount = results.filter((r) => r.allowed).length;
    const blockedCount = results.filter((r) => !r.allowed).length;
    expect(allowedCount).toBe(2);
    expect(blockedCount).toBe(2);
    expect(results.every((r) => r.backend === "redis")).toBe(true);

    // Saldo final em Redis após rollback das 2 excedentes deve ser exatamente 1000 tokens e 0.8 USD
    const tokenKey = Array.from(redis.store.keys()).find((k) => k.includes(":tokens:"));
    const usdKey = Array.from(redis.store.keys()).find((k) => k.includes(":usd:"));
    expect(tokenKey).toBeDefined();
    expect(usdKey).toBeDefined();
    expect(Number(redis.store.get(tokenKey!))).toBe(1000);
    expect(Number(redis.store.get(usdKey!))).toBeCloseTo(0.8, 6);
    expect(redis.ttls.get(tokenKey!)).toBeGreaterThanOrEqual(86_400);

    // Cache sincronizado reflete o teto atingido imediatamente
    const postCheck = await checkTenantAiQuota(clientId, false);
    expect(postCheck.allowed).toBe(false);
    expect(postCheck.usage.tokens).toBe(1000);

    // recordTenantUsageDelta mantém Redis sincronizado
    recordTenantUsageDelta(clientId, 50, 0.05);
    await vi.waitFor(() => {
      expect(Number(redis.store.get(tokenKey!))).toBe(1050);
    });
  });

  it("BUG-032 (sem Redis): >= 80% do limite consulta o DB sempre (sem cache stale de 60s) e mutex serializa reservas", async () => {
    const clientId = "tenant-no-redis-80pct";
    state.tables.app_settings.push({
      key: `saas_limits:${clientId}`,
      value: JSON.stringify({
        plan: "starter",
        monthly_token_limit: 1000,
        monthly_usd_limit: 10,
      }),
    });
    state.tables.ai_token_usage.push({
      client_id: clientId,
      total_tokens: 850,
      cost_usd: 0.5,
      created_at: new Date().toISOString(),
    });

    const first = await checkTenantAiQuota(clientId, false, 1_000_000);
    expect(first.allowed).toBe(true);
    expect(first.usage.tokens).toBe(850);
    expect(state.aiUsageQueryCount).toBe(1);

    // Outra réplica insere +200 tokens no DB apenas 1s depois (dentro da janela de 60s)
    state.tables.ai_token_usage.push({
      client_id: clientId,
      total_tokens: 200,
      cost_usd: 0.1,
      created_at: new Date().toISOString(),
    });

    const second = await checkTenantAiQuota(clientId, false, 1_001_000);
    expect(state.aiUsageQueryCount).toBe(2);
    expect(second.allowed).toBe(false);
    expect(second.usage.tokens).toBe(1050);

    // Mutex sem Redis garante que reservas concorrentes não ultrapassem o teto
    const clientConcurrent = "tenant-no-redis-mutex";
    state.tables.app_settings.push({
      key: `saas_limits:${clientConcurrent}`,
      value: JSON.stringify({
        plan: "starter",
        monthly_token_limit: 1000,
        monthly_usd_limit: 10,
      }),
    });
    state.tables.ai_token_usage.push({
      client_id: clientConcurrent,
      total_tokens: 400,
      cost_usd: 0.1,
      created_at: new Date().toISOString(),
    });

    const concurrentRes = await Promise.all(
      Array.from({ length: 5 }, () =>
        reserveTenantAiQuota(clientConcurrent, { tokens: 300, usd: 0.05 }),
      ),
    );
    expect(concurrentRes.filter((r) => r.allowed)).toHaveLength(2);
    expect(concurrentRes.filter((r) => !r.allowed)).toHaveLength(3);
  });

  it("BUG-032 (TTS Mirror): respeita dailyCap estrito sob Promise.all com Redis e com fallback CAS app_settings", async () => {
    const now = new Date("2026-12-07T14:00:00.000Z");
    const makeSlowFetch = (failStatus?: number) =>
      vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 20));
        if (failStatus) {
          return { ok: false, status: failStatus, arrayBuffer: async () => new ArrayBuffer(0) } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new Uint8Array([79, 103, 103, 83]).buffer,
        } as unknown as Response;
      }) as unknown as typeof fetch;

    // 1) Com Redis atômico (INCR + rollback em erro HTTP)
    const redis = createInMemoryRedisMock();
    setTtsMirrorRedisExecutorForTests(redis.executor);

    const failFetch = makeSlowFetch(500);
    const failedOutcome = await synthesizePttAudioOggOpus({
      clientId: "tenant-tts-redis",
      text: "Teste de falha com rollback.",
      dailyCap: 1,
      apiKey: "sk-tts",
      now,
      fetchImpl: failFetch,
    });
    expect(failedOutcome).toEqual({ ok: false, reason: "tts_http_500" });

    const okRedisFetch = makeSlowFetch();
    const redisBatch = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        synthesizePttAudioOggOpus({
          clientId: "tenant-tts-redis",
          text: `Mensagem de voz número ${i + 1}`,
          dailyCap: 2,
          apiKey: "sk-tts",
          now,
          fetchImpl: okRedisFetch,
        }),
      ),
    );
    expect(redisBatch.filter((r) => r.ok)).toHaveLength(2);
    expect(redisBatch.filter((r) => !r.ok && r.reason === "daily_tts_cap_exceeded")).toHaveLength(4);
    expect(okRedisFetch).toHaveBeenCalledTimes(2);

    // 2) Sem Redis (CAS em app_settings com updated_at sob Promise.all)
    setTtsMirrorRedisExecutorForTests(null);
    const casFetch = makeSlowFetch();
    const casBatch = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        synthesizePttAudioOggOpus({
          clientId: "tenant-tts-cas",
          text: `Áudio CAS número ${i + 1}`,
          dailyCap: 2,
          apiKey: "sk-tts",
          now,
          fetchImpl: casFetch,
        }),
      ),
    );
    expect(casBatch.filter((r) => r.ok)).toHaveLength(2);
    expect(casBatch.filter((r) => !r.ok && r.reason === "daily_tts_cap_exceeded")).toHaveLength(4);
    expect(casFetch).toHaveBeenCalledTimes(2);

    const savedSetting = state.tables.app_settings.find((r) =>
      String(r.key).startsWith("tts_mirror_daily_usage:tenant-tts-cas:"),
    );
    expect(savedSetting).toBeDefined();
    expect(JSON.parse(String(savedSetting!.value)).count).toBe(2);
  });

  it("BUG-033: cleanupDeadWarmupGroups hidrata _dailyGroupLeavesPerChip via whatsapp_warmup_logs após restart", async () => {
    const clientId = "tenant-leave-hydrate";
    const nowMs = Date.now();
    const staleIso = new Date(nowMs - 150 * 60 * 60 * 1000).toISOString();

    state.tables.whatsapp_warmup_groups.push(
      {
        id: "dead-g1",
        client_id: clientId,
        group_jid: "12036300111@g.us",
        name: "Grupo Morto 1",
        status: "active",
        last_activity_at: staleIso,
        created_at: staleIso,
      },
      {
        id: "dead-g2",
        client_id: clientId,
        group_jid: "12036300222@g.us",
        name: "Grupo Morto 2",
        status: "active",
        last_activity_at: staleIso,
        created_at: staleIso,
      },
    );
    state.tables.whatsapp_warmup_group_members.push(
      { client_id: clientId, group_id: "dead-g1", instance_name: "chip-1", status: "joined" },
      { client_id: clientId, group_id: "dead-g2", instance_name: "chip-1", status: "joined" },
    );

    // 1ª execução sai apenas do 1º grupo e grava log em whatsapp_warmup_logs
    const res1 = await cleanupDeadWarmupGroups(clientId, nowMs, 120);
    expect(res1.leftGroups).toBe(1);
    expect(state.leaveGroup).toHaveBeenCalledTimes(1);
    expect(state.tables.whatsapp_warmup_logs.some((l) => l.sender_instance === "chip-1")).toBe(true);

    // Simula restart do container zerando caches em memória
    resetGroupReceiveBufferForTests();

    // 2ª execução no mesmo dia BRT hidrata dos logs e bloqueia nova saída
    const res2 = await cleanupDeadWarmupGroups(clientId, nowMs + 60_000, 120);
    expect(res2.leftGroups).toBe(0);
    expect(state.leaveGroup).toHaveBeenCalledTimes(1);
    expect(state.tables.whatsapp_warmup_groups.find((g) => g.id === "dead-g2")?.status).toBe("active");

    // Também hidrata corretamente quando log tiver action_type === "group_leave"
    resetGroupReceiveBufferForTests();
    state.tables.whatsapp_warmup_groups.push({
      id: "dead-g3",
      client_id: clientId,
      group_jid: "12036300333@g.us",
      name: "Grupo Morto 3",
      status: "active",
      last_activity_at: staleIso,
      created_at: staleIso,
    });
    state.tables.whatsapp_warmup_group_members.push({
      client_id: clientId,
      group_id: "dead-g3",
      instance_name: "chip-2",
      status: "joined",
    });
    state.tables.whatsapp_warmup_logs.push({
      client_id: clientId,
      sender_instance: "chip-2",
      action_type: "group_leave",
      created_at: new Date(nowMs).toISOString(),
    });

    const res3 = await cleanupDeadWarmupGroups(clientId, nowMs + 120_000, 120);
    expect(res3.leftGroups).toBe(0);
    expect(state.leaveGroup).toHaveBeenCalledTimes(1);
  });

  it("BUG-036: ig-browser-worker preserva hostname em proxy https:, usa dayKey BRT e limpa accountStates", async () => {
    const igMod = (await import("../../../services/ig-browser-worker/src/session-manager.mjs")) as {
      resolveAndPinDedicatedBrProxy: (
        url: string,
        type: string,
        lookupFn?: (host: string, opts: { all: boolean }) => Promise<Array<{ address: string }>>,
      ) => Promise<{ ok: boolean; code?: string; proxy?: { server: string } }>;
      getBrtDayKey: (now?: Date) => string;
      getAccountStatus: (accountId: string) => { statusCode: number; body: Record<string, unknown> };
      stopAccount: (accountId: string, reason?: string) => Promise<{ statusCode: number; body: Record<string, unknown> }>;
      stopAllAccounts: (reason?: string) => Promise<void>;
      getWorkerHealthSnapshot: () => { trackedAccounts: number };
    };

    const publicLookup = async () => [{ address: "200.10.20.30" }];
    const httpsRes = await igMod.resolveAndPinDedicatedBrProxy(
      "https://user:pass@br-res.provider.net:8443",
      "residential_br",
      publicLookup,
    );
    expect(httpsRes.ok).toBe(true);
    expect(httpsRes.proxy?.server).toBe("https://br-res.provider.net:8443");

    const httpRes = await igMod.resolveAndPinDedicatedBrProxy(
      "http://user:pass@br-res.provider.net:9000",
      "residential_br",
      publicLookup,
    );
    expect(httpRes.ok).toBe(true);
    expect(httpRes.proxy?.server).toBe("http://200.10.20.30:9000");

    // SSRF DNS privado continua bloqueado mesmo em https:
    const privateHttps = await igMod.resolveAndPinDedicatedBrProxy(
      "https://br-res.provider.net:8443",
      "residential_br",
      async () => [{ address: "127.0.0.1" }],
    );
    expect(privateHttps).toMatchObject({ ok: false, code: "proxy_required" });

    // dayKey BRT: 01:30Z ainda é dia anterior em Brasília (22:30 BRT)
    expect(igMod.getBrtDayKey(new Date("2026-12-07T01:30:00.000Z"))).toBe("2026-12-06");

    // Limpeza de accountStates ao encerrar conta / shutdown
    igMod.getAccountStatus("ig_mem_1");
    igMod.getAccountStatus("ig_mem_2");
    expect(igMod.getWorkerHealthSnapshot().trackedAccounts).toBeGreaterThanOrEqual(2);

    await igMod.stopAccount("ig_mem_1", "test_stop");
    const afterOne = igMod.getWorkerHealthSnapshot().trackedAccounts;
    await igMod.stopAllAccounts("test_shutdown");
    expect(afterOne).toBeGreaterThanOrEqual(1);
    expect(igMod.getWorkerHealthSnapshot().trackedAccounts).toBe(0);
  });

  it("BUG-061: POST /api/webhooks/whatsapp retorna HTTP 400 para JSON malformado ou não-objeto", async () => {
    const invalidJsonReq = new NextRequest("http://localhost/api/webhooks/whatsapp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{invalid-json",
    });
    const resInvalid = await whatsappWebhookPost(invalidJsonReq);
    expect(resInvalid.status).toBe(400);
    expect(await resInvalid.json()).toEqual({ ok: false, error: "JSON inválido" });

    const arrayJsonReq = new NextRequest("http://localhost/api/webhooks/whatsapp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "[1, 2, 3]",
    });
    const resArray = await whatsappWebhookPost(arrayJsonReq);
    expect(resArray.status).toBe(400);
    expect(await resArray.json()).toEqual({ ok: false, error: "JSON inválido" });
  });
});
