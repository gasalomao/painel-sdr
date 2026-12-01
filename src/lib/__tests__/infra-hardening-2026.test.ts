import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";

const mocks = vi.hoisted(() => ({
  evoSetProxy: vi.fn(),
  evoRemoveProxy: vi.fn(),
  evoGetStatus: vi.fn(),
  evoRestartInstance: vi.fn(),
  goSetProxy: vi.fn(),
  goRemoveProxy: vi.fn(),
  rpcMock: vi.fn(),
  proxyRows: [] as Array<Record<string, unknown>>,
  connRows: [] as Array<Record<string, unknown>>,
  warmupRows: [] as Array<Record<string, unknown>>,
  settingsRows: new Map<string, string>(),
}));

vi.mock("@/lib/evolution", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/evolution")>();
  return {
    ...actual,
    evolution: {
      ...actual.evolution,
      setProxy: mocks.evoSetProxy,
      removeProxy: mocks.evoRemoveProxy,
      getStatus: mocks.evoGetStatus,
      restartInstance: mocks.evoRestartInstance,
    },
  };
});

vi.mock("@/lib/providers/evolution-go", () => ({
  setEvolutionGoProxy: mocks.goSetProxy,
  removeEvolutionGoProxy: mocks.goRemoveProxy,
}));

function matchesFilters(
  row: Record<string, unknown>,
  filters: Array<[string, string, unknown]>
): boolean {
  return filters.every(([op, col, val]) => {
    const cur = row[col];
    if (op === "eq") return cur === val;
    if (op === "neq") return cur !== val;
    if (op === "in") return Array.isArray(val) && val.includes(cur);
    return true;
  });
}

function getStore(table: string): Array<Record<string, unknown>> {
  if (table === "proxy_pool") return mocks.proxyRows;
  if (table === "channel_connections") return mocks.connRows;
  if (table === "whatsapp_warmup_configs") return mocks.warmupRows;
  return [];
}

function createFakeTable(table: string) {
  const filters: Array<[string, string, unknown]> = [];
  let op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  let payload: unknown = null;
  let limitVal: number | null = null;
  let headOnly = false;
  let wantCount = false;

  const execute = (): { data: unknown; error: { code?: string; message?: string } | null; count?: number } => {
    if (table === "app_settings") {
      if (op === "insert" && payload && typeof payload === "object") {
        const p = payload as { key: string; value: string };
        if (mocks.settingsRows.has(p.key)) {
          return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
        }
        mocks.settingsRows.set(p.key, p.value);
        return { data: [p], error: null };
      }
      if (op === "upsert" && payload && typeof payload === "object") {
        const p = payload as { key: string; value: string };
        mocks.settingsRows.set(p.key, p.value);
        return { data: [p], error: null };
      }
      if (op === "update" && payload && typeof payload === "object") {
        const p = payload as { value: string };
        const keyEq = filters.find(([o, col]) => o === "eq" && col === "key")?.[2];
        const valEq = filters.find(([o, col]) => o === "eq" && col === "value")?.[2];
        if (typeof keyEq === "string" && mocks.settingsRows.has(keyEq)) {
          const cur = mocks.settingsRows.get(keyEq);
          if (valEq === undefined || cur === valEq) {
            mocks.settingsRows.set(keyEq, p.value);
            return { data: [{ key: keyEq, value: p.value }], error: null };
          }
        }
        return { data: [], error: null };
      }
      if (op === "delete") {
        const keyEq = filters.find(([o, col]) => o === "eq" && col === "key")?.[2];
        const valEq = filters.find(([o, col]) => o === "eq" && col === "value")?.[2];
        if (typeof keyEq === "string" && mocks.settingsRows.has(keyEq)) {
          const cur = mocks.settingsRows.get(keyEq);
          if (valEq === undefined || cur === valEq) {
            mocks.settingsRows.delete(keyEq);
          }
        }
        return { data: [], error: null };
      }
      const keyIn = filters.find(([o, col]) => o === "in" && col === "key")?.[2];
      if (Array.isArray(keyIn)) {
        const out: Array<{ key: string; value: string }> = [];
        for (const k of keyIn) {
          if (typeof k === "string" && mocks.settingsRows.has(k)) {
            out.push({ key: k, value: mocks.settingsRows.get(k)! });
          }
        }
        return { data: out, error: null };
      }
      const keyEq = filters.find(([o, col]) => o === "eq" && col === "key")?.[2];
      if (typeof keyEq === "string") {
        const val = mocks.settingsRows.get(keyEq);
        return { data: val !== undefined ? { key: keyEq, value: val } : null, error: null };
      }
      return { data: [], error: null };
    }

    const store = getStore(table);
    if (op === "update") {
      const updated: Array<Record<string, unknown>> = [];
      for (const row of store) {
        if (matchesFilters(row, filters)) {
          Object.assign(row, payload as Record<string, unknown>);
          updated.push({ ...row });
        }
      }
      return { data: updated, error: null };
    }

    let matched = store.filter((r) => matchesFilters(r, filters)).map((r) => ({ ...r }));
    const totalCount = matched.length;
    if (limitVal !== null) matched = matched.slice(0, limitVal);
    return {
      data: headOnly ? null : matched,
      error: null,
      ...(wantCount ? { count: totalCount } : {}),
    };
  };

  const chain: Record<string, unknown> = {
    select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
      if (op === "select") {
        wantCount = opts?.count === "exact";
        headOnly = Boolean(opts?.head);
      }
      return chain;
    },
    insert: (p: unknown) => {
      op = "insert";
      payload = p;
      return chain;
    },
    update: (p: unknown) => {
      op = "update";
      payload = p;
      return chain;
    },
    upsert: (p: unknown) => {
      op = "upsert";
      payload = p;
      return chain;
    },
    delete: () => {
      op = "delete";
      return chain;
    },
    eq: (col: string, val: unknown) => {
      filters.push(["eq", col, val]);
      return chain;
    },
    neq: (col: string, val: unknown) => {
      filters.push(["neq", col, val]);
      return chain;
    },
    in: (col: string, val: unknown[]) => {
      filters.push(["in", col, val]);
      return chain;
    },
    order: () => chain,
    limit: (n: number) => {
      limitVal = n;
      return chain;
    },
    range: () => chain,
    maybeSingle: async () => {
      const r = execute();
      const first = Array.isArray(r.data) ? r.data[0] || null : r.data;
      return { data: first, error: r.error };
    },
    then: (resolveFn: (v: unknown) => unknown, rejectFn: (e: unknown) => unknown) =>
      Promise.resolve(execute()).then(resolveFn, rejectFn),
  };

  return chain;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => createFakeTable(table),
    rpc: (...args: unknown[]) => mocks.rpcMock(...args),
  },
}));

import {
  PROXY_PREFLIGHT_TIMEOUT_MS,
  applyProxyToProvider,
  ensureProxyForInstance,
  invalidateProxyPoolCache,
  saveProxyPoolSettings,
} from "@/lib/proxy-pool";
import { evolutionHttpAgent, evolutionHttpsAgent } from "@/lib/evolution";
import {
  getMmzapWorkerConfig,
  invalidateMmzapWorkerConfigCache,
  isMmzapWorkerConfigured,
} from "@/lib/warmup/mmzap-browser-client";
import { incrementWarmupDailyCountersAtomic } from "@/lib/warmup/warmup-engine";
import {
  acquireDistributedTickLock,
  releaseDistributedTickLock,
  setTickLockRedisExecutorForTests,
} from "@/lib/tick-lock";

describe("Infra Hardening 2026 (#2, #3, #7, #15)", () => {
  const prevMmzapUrl = process.env.MMZAP_WORKER_URL;
  const prevMmzapSecret = process.env.MMZAP_WORKER_SECRET;

  beforeEach(() => {
    mocks.proxyRows.length = 0;
    mocks.connRows.length = 0;
    mocks.warmupRows.length = 0;
    mocks.settingsRows.clear();
    mocks.evoSetProxy.mockReset().mockResolvedValue({ ok: true });
    mocks.evoRemoveProxy.mockReset().mockResolvedValue({ ok: true });
    mocks.evoGetStatus.mockReset().mockResolvedValue({ state: "close", data: null });
    mocks.evoRestartInstance.mockReset().mockResolvedValue({ ok: true });
    mocks.goSetProxy.mockReset().mockResolvedValue({ ok: true });
    mocks.goRemoveProxy.mockReset().mockResolvedValue({ ok: true });
    mocks.rpcMock.mockReset().mockResolvedValue({ data: null, error: { code: "42883", message: "missing rpc" } });
    invalidateProxyPoolCache();
    invalidateMmzapWorkerConfigCache();
    setTickLockRedisExecutorForTests(null);
    delete process.env.MMZAP_WORKER_URL;
    delete process.env.MMZAP_WORKER_SECRET;
  });

  afterEach(() => {
    if (prevMmzapUrl !== undefined) process.env.MMZAP_WORKER_URL = prevMmzapUrl;
    else delete process.env.MMZAP_WORKER_URL;
    if (prevMmzapSecret !== undefined) process.env.MMZAP_WORKER_SECRET = prevMmzapSecret;
    else delete process.env.MMZAP_WORKER_SECRET;
    setTickLockRedisExecutorForTests(null);
  });

  it("#2: MMZap browser worker inclui stealth args, userAgent desktop e fingerprint anti-detecção sem fake plugins", async () => {
    const modPath = resolve("services/mmzap-browser-worker/src/session-manager.mjs");
    const mod = (await import(`file://${modPath.replace(/\\/g, "/")}`)) as {
      MMZAP_DESKTOP_USER_AGENT: string;
      MMZAP_DESKTOP_VIEWPORT: { width: number; height: number };
      buildBrowserLaunchArgs: (ext?: { installed?: boolean; dir?: string }) => string[];
      buildChipBrowserFingerprint: (profileId: string, opts?: { slowMode?: boolean }) => {
        profileId: string;
        userAgent: string;
        viewport: { width: number; height: number };
        hardwareConcurrency: number;
        deviceMemory: number;
        platform: string;
        webglVendor: string;
        webglRenderer: string;
        languages: string[];
        slowMode: boolean;
      };
      computeSlowModeDelayMs: (baseMs: number, slowMode?: boolean) => number;
      applyStealthFingerprintInPage: (fp?: Record<string, unknown>) => void;
    };

    const args = mod.buildBrowserLaunchArgs({ installed: true, dir: "/opt/mmzap-extension" });
    expect(args).toContain("--disable-blink-features=AutomationControlled");
    expect(args).toContain("--load-extension=/opt/mmzap-extension");
    expect(mod.MMZAP_DESKTOP_USER_AGENT).toContain("Windows NT 10.0; Win64; x64");
    expect(mod.MMZAP_DESKTOP_USER_AGENT).toContain("Chrome/131.0.0.0");
    expect(mod.MMZAP_DESKTOP_VIEWPORT.width).toBeGreaterThanOrEqual(1024);
    expect(mod.MMZAP_DESKTOP_VIEWPORT.height).toBeGreaterThanOrEqual(720);

    // Fingerprint determinístico por chip (C5) e slowMode 2x
    const fpA1 = mod.buildChipBrowserFingerprint("chip-alpha");
    const fpA2 = mod.buildChipBrowserFingerprint("chip-alpha");
    const fpB = mod.buildChipBrowserFingerprint("chip-beta-2");
    expect(fpA1).toEqual(fpA2);
    expect(fpA1.userAgent).toBeTruthy();
    expect(fpA1.viewport.width).toBeGreaterThanOrEqual(1024);
    expect(fpA1.slowMode).toBe(true);
    expect([fpA1.userAgent, fpA1.viewport.width, fpA1.hardwareConcurrency, fpA1.webglRenderer]).not.toEqual([
      fpB.userAgent,
      fpB.viewport.width,
      fpB.hardwareConcurrency,
      fpB.webglRenderer,
    ]);
    expect(mod.computeSlowModeDelayMs(1500, true)).toBe(3000);
    expect(mod.computeSlowModeDelayMs(1500, false)).toBe(1500);

    // Verifica execução do initScript em ambiente simulado de browser (preservando plugins nativo)
    const fakeNav: Record<string, unknown> = { webdriver: true, languages: ["en-US"], plugins: [] };
    const fakeWin: Record<string, unknown> = {};
    const origNav = globalThis.navigator;
    const origWin = (globalThis as Record<string, unknown>).window;
    Object.defineProperty(globalThis, "navigator", { value: fakeNav, configurable: true });
    Object.defineProperty(globalThis, "window", { value: fakeWin, configurable: true });
    try {
      mod.applyStealthFingerprintInPage(fpA1);
      expect(fakeNav.webdriver).toBeUndefined();
      expect((fakeWin.chrome as { runtime?: unknown })?.runtime).toEqual({});
      expect(fakeNav.languages).toEqual(["pt-BR", "pt", "en-US", "en"]);
      expect(fakeNav.hardwareConcurrency).toBe(fpA1.hardwareConcurrency);
      expect(fakeNav.deviceMemory).toBe(fpA1.deviceMemory);
      expect(fakeNav.platform).toBe(fpA1.platform);
      expect(fakeNav.plugins).toEqual([]);
    } finally {
      Object.defineProperty(globalThis, "navigator", { value: origNav, configurable: true });
      if (origWin === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        Object.defineProperty(globalThis, "window", { value: origWin, configurable: true });
      }
    }
  });

  it("#3: pre-flight usa timeout 4500ms, aplica 3 strikes para timeout 4G e blacklist imediata para HTTP 407", async () => {
    expect(PROXY_PREFLIGHT_TIMEOUT_MS).toBe(4500);

    await saveProxyPoolSettings({
      strikeThreshold: 3,
      verifyBeforeAssign: true,
      allowVpsFallback: true,
    });

    mocks.connRows.push({
      instance_name: "chip-4g",
      client_id: "t1",
      provider: "evolution",
      status: "open",
      provider_config: { auto_proxy: true },
    });

    mocks.proxyRows.push({
      id: "p-4g",
      host: "198.51.100.40",
      port: 8000,
      protocol: "http",
      username: "u",
      password: "p",
      status: "available",
      fail_count: 0,
      country_code: "BR",
      provider_label: "webshare:br_mobile",
    });

    const timeoutProbe = vi.fn().mockResolvedValue({
      ok: false,
      error: "Timeout (4500ms) conectando ao proxy 198.51.100.40:8000",
    });

    // Strike 1: NÃO vai para blacklist, volta para available com fail_count=1
    await ensureProxyForInstance({
      instanceName: "chip-4g",
      clientId: "t1",
      reason: "connect",
      probeFn: timeoutProbe,
    });
    expect(mocks.proxyRows[0].status).toBe("available");
    expect(mocks.proxyRows[0].fail_count).toBe(1);

    // Strike 2: ainda available com fail_count=2
    await ensureProxyForInstance({
      instanceName: "chip-4g",
      clientId: "t1",
      reason: "connect",
      probeFn: timeoutProbe,
    });
    expect(mocks.proxyRows[0].status).toBe("available");
    expect(mocks.proxyRows[0].fail_count).toBe(2);

    // Strike 3: atinge strikeThreshold (3) -> blacklisted
    await ensureProxyForInstance({
      instanceName: "chip-4g",
      clientId: "t1",
      reason: "connect",
      probeFn: timeoutProbe,
    });
    expect(mocks.proxyRows[0].status).toBe("blacklisted");
    expect(mocks.proxyRows[0].fail_count).toBe(3);

    // HTTP 407: blacklist imediata no 1º strike
    mocks.proxyRows.push({
      id: "p-407",
      host: "198.51.100.47",
      port: 8001,
      protocol: "http",
      username: "expired",
      password: "bad",
      status: "available",
      fail_count: 0,
      country_code: "BR",
      provider_label: "webshare:br_residential",
    });

    const auth407Probe = vi.fn().mockResolvedValue({
      ok: false,
      authFailed: true,
      error: "Credencial proxy expirada/inválida (HTTP/1.1 407 Proxy Authentication Required)",
    });

    await ensureProxyForInstance({
      instanceName: "chip-4g",
      clientId: "t1",
      reason: "connect",
      probeFn: auth407Probe,
    });
    const row407 = mocks.proxyRows.find((r) => r.id === "p-407")!;
    expect(row407.status).toBe("blacklisted");
    expect(row407.fail_count).toBe(1);
  });

  it("#3: applyProxyToProvider chama evolution.restartInstance quando estado é open e é fail-open", async () => {
    mocks.evoGetStatus.mockResolvedValueOnce({ state: "open", data: {} });
    const resOpen = await applyProxyToProvider(
      "chip-open",
      { host: "198.51.100.88", port: 8080, protocol: "http", username: "u", password: "p" },
      "evolution"
    );
    expect(resOpen.ok).toBe(true);
    expect(resOpen.restarted).toBe(true);
    expect(mocks.evoRestartInstance).toHaveBeenCalledWith("chip-open");

    // Estado close -> não chama restartInstance
    mocks.evoRestartInstance.mockClear();
    mocks.evoGetStatus.mockResolvedValueOnce({ state: "close", data: {} });
    const resClosed = await applyProxyToProvider(
      "chip-closed",
      { host: "198.51.100.88", port: 8080, protocol: "http", username: "u", password: "p" },
      "evolution"
    );
    expect(resClosed.ok).toBe(true);
    expect(resClosed.restarted).toBe(false);
    expect(mocks.evoRestartInstance).not.toHaveBeenCalled();

    // Fail-open se restartInstance falhar
    mocks.evoGetStatus.mockResolvedValueOnce({ state: "open", data: {} });
    mocks.evoRestartInstance.mockRejectedValueOnce(new Error("restart 502"));
    const resFailOpen = await applyProxyToProvider(
      "chip-open-err",
      { host: "198.51.100.88", port: 8080, protocol: "http", username: "u", password: "p" },
      "evolution"
    );
    expect(resFailOpen.ok).toBe(true);
    expect(resFailOpen.restarted).toBe(false);
  });

  it("#7: Evolution HTTP/HTTPS Agents configurados com keepAlive, maxSockets=50, maxFreeSockets=10 e keepAliveMsecs=30000", () => {
    expect(evolutionHttpAgent.keepAlive).toBe(true);
    expect(evolutionHttpAgent.maxSockets).toBe(50);
    expect(evolutionHttpAgent.maxFreeSockets).toBe(10);
    expect(evolutionHttpAgent.keepAliveMsecs).toBe(30_000);

    expect(evolutionHttpsAgent.keepAlive).toBe(true);
    expect(evolutionHttpsAgent.maxSockets).toBe(50);
    expect(evolutionHttpsAgent.maxFreeSockets).toBe(10);
    expect(evolutionHttpsAgent.keepAliveMsecs).toBe(30_000);
  });

  it("#7: MMZap client lê config dinâmica em app_settings (TTL 15s) com fallback em env", async () => {
    process.env.MMZAP_WORKER_URL = "http://env-worker:3099/";
    process.env.MMZAP_WORKER_SECRET = "env-secret";

    // Sem DB -> usa env
    const envCfg = await getMmzapWorkerConfig(true);
    expect(envCfg.url).toBe("http://env-worker:3099");
    expect(envCfg.secret).toBe("env-secret");
    expect(envCfg.source).toBe("env");
    expect(isMmzapWorkerConfigured()).toBe(true);

    // Salva no DB e invalida cache -> DB tem precedência sobre env
    mocks.settingsRows.set("mmzap_worker_url", "http://db-worker:3099/");
    mocks.settingsRows.set("mmzap_worker_secret", "db-secret");
    invalidateMmzapWorkerConfigCache();

    const dbCfg = await getMmzapWorkerConfig();
    expect(dbCfg.url).toBe("http://db-worker:3099");
    expect(dbCfg.secret).toBe("db-secret");
    expect(dbCfg.source).toBe("db");
    expect(isMmzapWorkerConfigured()).toBe(true);
  });

  it("#15: incrementWarmupDailyCountersAtomic usa RPC quando existe e faz fallback seguro quando ausente", async () => {
    // 1) Caminho RPC atômica
    mocks.rpcMock.mockResolvedValueOnce({
      data: [{ instance_name: "chip-a", sent_today: 7, received_today: 4, health_score: 99 }],
      error: null,
    });

    const rpcRes = await incrementWarmupDailyCountersAtomic({
      clientId: "t1",
      instanceName: "chip-a",
      sentDelta: 1,
      receivedDelta: 0,
      nowIso: "2026-11-26T15:00:00.000Z",
    });
    expect(rpcRes.usedRpc).toBe(true);
    expect(rpcRes.sentToday).toBe(7);
    expect(rpcRes.receivedToday).toBe(4);
    expect(rpcRes.healthScore).toBe(99);
    expect(mocks.rpcMock).toHaveBeenCalledWith(
      "increment_warmup_daily_counters",
      expect.objectContaining({
        p_instance_name: "chip-a",
        p_sent_delta: 1,
        p_received_delta: 0,
        p_day_key: "2026-11-26",
      })
    );

    // 2) Fallback seguro quando RPC não existe no banco (re-lê valor mais recente do banco)
    mocks.rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "function does not exist" } });
    mocks.warmupRows.push({
      client_id: "t1",
      instance_name: "chip-b",
      sent_today: 10,
      received_today: 3,
      health_score: 95,
      last_activity_at: "2026-11-26T14:00:00.000Z",
    });

    const fbRes = await incrementWarmupDailyCountersAtomic({
      clientId: "t1",
      instanceName: "chip-b",
      sentDelta: 1,
      receivedDelta: 0,
      nowIso: "2026-11-26T15:00:00.000Z",
      fallbackConfig: {
        sent_today: 5, // snapshot antigo em RAM -> fallback deve preferir o 10 re-lido do DB
        received_today: 3,
        health_score: 95,
        last_activity_at: "2026-11-26T14:00:00.000Z",
      },
    });
    expect(fbRes.usedRpc).toBe(false);
    expect(fbRes.sentToday).toBe(11);
    expect(mocks.warmupRows[0].sent_today).toBe(11);
  });

  it("#15: acquireDistributedTickLock usa Redis SET NX PX e fallback atômico app_settings com TTL", async () => {
    // 1) Backend Redis simulado
    const redisStore = new Map<string, string>();
    setTickLockRedisExecutorForTests(async (args) => {
      if (args[0] === "SET") {
        const [, key, val] = args;
        if (redisStore.has(key)) return null;
        redisStore.set(key, val);
        return "OK";
      }
      if (args[0] === "EVAL") {
        const key = args[3];
        const expectedOwner = args[4];
        if (redisStore.get(key) === expectedOwner) {
          redisStore.delete(key);
          return 1;
        }
        return 0;
      }
      return null;
    });

    const r1 = await acquireDistributedTickLock("campaigns:running", 30_000, "proc-1");
    expect(r1.acquired).toBe(true);
    expect(r1.backend).toBe("redis");

    const r2 = await acquireDistributedTickLock("campaigns:running", 30_000, "proc-2");
    expect(r2.acquired).toBe(false);
    expect(r2.backend).toBe("redis");

    // Outro owner não libera o lock do proc-1
    await releaseDistributedTickLock("campaigns:running", "proc-2");
    const r3 = await acquireDistributedTickLock("campaigns:running", 30_000, "proc-2");
    expect(r3.acquired).toBe(false);

    // Dono libera -> proc-2 consegue adquirir
    await releaseDistributedTickLock("campaigns:running", "proc-1");
    const r4 = await acquireDistributedTickLock("campaigns:running", 30_000, "proc-2");
    expect(r4.acquired).toBe(true);

    // 2) Fallback app_settings (sem Redis)
    setTickLockRedisExecutorForTests(null);
    const db1 = await acquireDistributedTickLock("followup:auto_campaigns", 30_000, "node-A");
    expect(db1.acquired).toBe(true);
    expect(db1.backend).toBe("app_settings");

    const db2 = await acquireDistributedTickLock("followup:auto_campaigns", 30_000, "node-B");
    expect(db2.acquired).toBe(false);
    expect(db2.backend).toBe("app_settings");

    // Simula lock expirado -> node-B assume via CAS
    mocks.settingsRows.set(
      "dist_tick_lock_followup:auto_campaigns",
      JSON.stringify({ owner: "node-A", acquiredAt: Date.now() - 120_000, expiresAt: Date.now() - 1_000 })
    );
    const db3 = await acquireDistributedTickLock("followup:auto_campaigns", 30_000, "node-B");
    expect(db3.acquired).toBe(true);
    expect(db3.backend).toBe("app_settings");

    await releaseDistributedTickLock("followup:auto_campaigns", "node-B");
    expect(mocks.settingsRows.has("dist_tick_lock_followup:auto_campaigns")).toBe(false);
  });

  it("#15: migration 033 é idempotente em Postgres real (PGlite) e RPC incrementa/reseta por dia", async () => {
    const db = new PGlite();
    try {
      const sql033 = readFileSync(resolve("migrations/033_performance_and_conversion_indexes.sql"), "utf8");
      await db.exec(`
        CREATE TABLE public.campaign_targets (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          campaign_id uuid NOT NULL,
          status text NOT NULL DEFAULT 'pending',
          created_at timestamptz DEFAULT now()
        );
        CREATE TABLE public.whatsapp_warmup_logs (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          client_id uuid NOT NULL,
          sender_instance text NOT NULL,
          receiver_instance text NOT NULL,
          created_at timestamptz DEFAULT now()
        );
        CREATE TABLE public.whatsapp_warmup_configs (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          client_id uuid NOT NULL,
          instance_name text NOT NULL,
          sent_today int NOT NULL DEFAULT 0,
          received_today int NOT NULL DEFAULT 0,
          health_score int NOT NULL DEFAULT 100,
          last_activity_at timestamptz,
          updated_at timestamptz DEFAULT now()
        );
        CREATE TABLE public.leads_extraidos (id bigserial PRIMARY KEY);
        CREATE TABLE public.contacts (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
        CREATE TABLE public.appointments (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
      `);

      // Executa 2x para provar idempotência
      await db.exec(sql033);
      await db.exec(sql033);

      await db.query(
        `INSERT INTO public.whatsapp_warmup_configs (client_id, instance_name, sent_today, received_today, health_score, last_activity_at)
         VALUES ('00000000-0000-0000-0000-000000000001', 'chip-atomic', 5, 2, 90, '2026-11-26T14:00:00Z')`
      );

      // Mesmo dia -> incrementa atomicamente
      const sameDay = await db.query<{ sent_today: number; received_today: number; health_score: number }>(
        `SELECT sent_today, received_today, health_score
         FROM public.increment_warmup_daily_counters('chip-atomic', 1, 0, '2026-11-26')`
      );
      expect(sameDay.rows[0]).toEqual({ sent_today: 6, received_today: 2, health_score: 91 });

      // Novo dia -> reseta automaticamente para o delta do novo dia
      const nextDay = await db.query<{ sent_today: number; received_today: number; health_score: number }>(
        `SELECT sent_today, received_today, health_score
         FROM public.increment_warmup_daily_counters('chip-atomic', 0, 1, '2026-11-27')`
      );
      expect(nextDay.rows[0]).toEqual({ sent_today: 0, received_today: 1, health_score: 92 });
    } finally {
      await db.close();
    }
  }, 60_000);
});
