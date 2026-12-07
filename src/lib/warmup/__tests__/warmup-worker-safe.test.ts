// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WarmupConfig } from "../warmup-types";

const mocks = vi.hoisted(() => ({
  listTenants: vi.fn(),
  ensure: vi.fn(),
  readConfigs: vi.fn(),
  readConnections: vi.fn(),
  readDaily: vi.fn(),
  writeDaily: vi.fn(),
  executeTurn: vi.fn(),
  logAction: vi.fn(),
  from: vi.fn(),
  syncGroups: vi.fn(),
  hydrate: vi.fn(),
  insertConv: vi.fn(),
  acquireLock: vi.fn(),
  releaseLock: vi.fn(),
  finishMany: vi.fn(),
}));

vi.mock("../warmup-config-service", () => ({
  listWarmupTenantIds: mocks.listTenants,
  ensureWarmupConfigsForTenant: mocks.ensure,
  readTenantWarmupConfigs: mocks.readConfigs,
  readTenantConnections: mocks.readConnections,
  isConnectedStatus: (status: string) =>
    ["open", "connected"].includes(String(status || "").toLowerCase()),
  getEffectiveDailyTarget: (config: WarmupConfig) => {
    const caps: Record<string, number> = { contingency: 20, inbound: 40, outbound: 70 };
    return Math.min(config.daily_target || 10, caps[config.purpose || "outbound"] || 70);
  },
  readDailyResetState: mocks.readDaily,
  writeDailyResetState: mocks.writeDaily,
  acquireWarmupTickLock: mocks.acquireLock,
  releaseWarmupTickLock: mocks.releaseLock,
}));

vi.mock("../warmup-engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../warmup-engine")>();
  return {
    ...actual,
    executeWarmupTurn: mocks.executeTurn,
    logWarmupAction: mocks.logAction,
  };
});

vi.mock("../warmup-groups", () => ({
  syncGroupMembershipForChips: mocks.syncGroups,
  hydrateChipProfile: mocks.hydrate,
  cleanupDeadWarmupGroups: vi.fn(async () => ({ leftGroups: 0 })),
  runInternalSwarmGroupCycle: vi.fn(async () => ({ created: 0, posted: 0 })),
}));

vi.mock("../warmup-admin-guard", () => ({
  isTenantWarmupAdmin: vi.fn(async () => true),
}));

vi.mock("../warmup-self-healing", () => ({
  runWarmupSelfHealingForTenant: vi.fn(async () => ({
    checkedChips: 0,
    actions: [],
    issuesRemaining: 0,
  })),
}));

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: { from: mocks.from },
}));

import {
  tickWarmupWorker,
  resetWarmupWorkerRuntimeState,
  selectAsymmetricWarmupPair,
  filterChipsWithoutActiveCampaign,
} from "../warmup-worker";

function config(overrides: Partial<WarmupConfig> = {}): WarmupConfig {
  const nowIso = new Date().toISOString();
  return {
    client_id: "tenant-1",
    instance_name: "chip-1",
    enabled: true,
    stage: 4,
    stage_auto_progress: true,
    days_active: 2,
    consecutive_successful_days: 2,
    health_score: 100,
    is_quarantined: false,
    purpose: "outbound",
    daily_target: 70,
    sent_today: 0,
    received_today: 0,
    error_count_today: 0,
    last_activity_at: nowIso,
    min_interval_seconds: 60,
    max_interval_seconds: 150,
    min_typing_seconds: 3,
    max_typing_seconds: 8,
    allowed_start_hour: 0,
    allowed_end_hour: 24,
    ai_model: "fallback",
    ai_theme: "dia_a_dia",
    enable_typing: true,
    enable_blue_ticks: true,
    enable_reactions: true,
    enable_audio: true,
    enable_vcard: true,
    enable_status_posts: true,
    continuous_warmup: true,
    profile_hydrated: true,
    ...overrides,
  };
}

let activeAllRows: Array<Record<string, string>> = [];
let dueRows: Array<Record<string, unknown>> = [];

function conversationBuilder(table?: string) {
  const builder: Record<string, unknown> & { __columns: string } = {
    __columns: "",
    select: (columns?: string) => {
      builder.__columns = columns || "";
      return builder;
    },
    eq: () => builder,
    lte: () => builder,
    order: () => builder,
    limit: async () => ({ data: dueRows, error: null }),
    maybeSingle: async () => {
      if (table === "clients") {
        return { data: { is_active: true, is_admin: false }, error: null };
      }
      return { data: null, error: null };
    },
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
      const rows =
        builder.__columns === "id, instance_a, instance_b" ? activeAllRows : [];
      return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
    },
    insert: (row: Record<string, unknown>) => {
      mocks.insertConv(row);
      return {
        select: () => ({
          single: async () => ({ data: { id: "conv-new", ...row }, error: null }),
        }),
      };
    },
    update: () => ({
      eq: async () => ({ data: null, error: null }),
      in: async (_column: string, ids: string[]) => {
        mocks.finishMany(ids);
        return { data: null, error: null };
      },
    }),
  };
  return builder;
}

beforeEach(() => {
  mocks.listTenants.mockReset().mockResolvedValue(["tenant-1"]);
  mocks.ensure.mockReset().mockResolvedValue({
    created: [],
    enabledNew: [],
    source: "table",
    connections: [],
  });
  mocks.readConfigs.mockReset();
  mocks.readConnections.mockReset().mockResolvedValue([]);
  mocks.readDaily.mockReset().mockResolvedValue({});
  mocks.writeDaily.mockReset().mockResolvedValue(undefined);
  mocks.executeTurn.mockReset().mockResolvedValue({ success: true, messageText: "oi" });
  mocks.logAction.mockReset().mockResolvedValue(undefined);
  mocks.from.mockReset().mockImplementation((table?: string) => conversationBuilder(table));
  mocks.syncGroups.mockReset().mockResolvedValue({ joinedCount: 0, errors: [] });
  mocks.hydrate.mockReset().mockResolvedValue({ success: true });
  mocks.insertConv.mockReset();
  mocks.acquireLock.mockReset().mockResolvedValue(true);
  mocks.releaseLock.mockReset().mockResolvedValue(undefined);
  mocks.finishMany.mockReset();
  resetWarmupWorkerRuntimeState();
  activeAllRows = [];
  dueRows = [];
});

describe("tickWarmupWorker — segurança", () => {
  it("pula o tenant quando outro processo detém o lock", async () => {
    mocks.acquireLock.mockResolvedValue(false);

    const result = await tickWarmupWorker();

    expect(result.exchangesCount).toBe(0);
    expect(mocks.readConfigs).not.toHaveBeenCalled();
    expect(mocks.executeTurn).not.toHaveBeenCalled();
    expect(mocks.releaseLock).not.toHaveBeenCalled();
  });

  it("não aquece quando todas as configs estão desligadas (sem ressuscitar app_settings)", async () => {
    mocks.readConfigs.mockResolvedValue({
      source: "table",
      configs: { "chip-1": config({ enabled: false }) },
    });

    const result = await tickWarmupWorker();

    expect(result.exchangesCount).toBe(0);
    expect(mocks.executeTurn).not.toHaveBeenCalled();
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("não envia de chip desconectado", async () => {
    mocks.readConfigs.mockResolvedValue({
      source: "table",
      configs: { "chip-1": config() },
    });
    mocks.ensure.mockResolvedValue({
      created: [],
      enabledNew: [],
      source: "table",
      connections: [{ instance_name: "chip-1", status: "close", phone_number: null }],
    });

    const result = await tickWarmupWorker();

    expect(result.exchangesCount).toBe(0);
    expect(mocks.executeTurn).not.toHaveBeenCalled();
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("respeita o teto da finalidade antes de criar conversa", async () => {
    mocks.readConfigs.mockResolvedValue({
      source: "table",
      configs: {
        "chip-1": config({ purpose: "inbound", daily_target: 70, sent_today: 40 }),
        "chip-2": config({ instance_name: "chip-2", purpose: "inbound", daily_target: 70, sent_today: 40 }),
      },
    });
    mocks.ensure.mockResolvedValue({
      created: [],
      enabledNew: [],
      source: "table",
      connections: [
        { instance_name: "chip-1", status: "open", phone_number: null },
        { instance_name: "chip-2", status: "open", phone_number: null },
      ],
    });

    const result = await tickWarmupWorker();

    expect(result.exchangesCount).toBe(0);
    expect(mocks.executeTurn).not.toHaveBeenCalled();
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("não cria conversa duplicada para par que já está ativo", async () => {
    mocks.readConfigs.mockResolvedValue({
      source: "table",
      configs: {
        "chip-1": config(),
        "chip-2": config({ instance_name: "chip-2" }),
      },
    });
    mocks.ensure.mockResolvedValue({
      created: [],
      enabledNew: [],
      source: "table",
      connections: [
        { instance_name: "chip-1", status: "open", phone_number: null },
        { instance_name: "chip-2", status: "open", phone_number: null },
      ],
    });
    activeAllRows = [{ id: "conv-old", instance_a: "chip-1", instance_b: "chip-2" }];

    const result = await tickWarmupWorker();

    expect(result.exchangesCount).toBe(0);
    expect(mocks.executeTurn).not.toHaveBeenCalled();
    expect(mocks.insertConv).not.toHaveBeenCalled();
  });

  it("encerra conversas ativas duplicadas do mesmo par", async () => {
    mocks.readConfigs.mockResolvedValue({
      source: "table",
      configs: {
        "chip-1": config(),
        "chip-2": config({ instance_name: "chip-2" }),
      },
    });
    mocks.ensure.mockResolvedValue({
      created: [],
      enabledNew: [],
      source: "table",
      connections: [
        { instance_name: "chip-1", status: "open", phone_number: null },
        { instance_name: "chip-2", status: "open", phone_number: null },
      ],
    });
    activeAllRows = [
      { id: "conv-keep", instance_a: "chip-1", instance_b: "chip-2" },
      { id: "conv-dup", instance_a: "chip-2", instance_b: "chip-1" },
    ];

    await tickWarmupWorker();

    expect(mocks.finishMany).toHaveBeenCalledWith(["conv-dup"]);
  });

  it("não chama o motor fora da janela de horário do chip", async () => {
    mocks.readConfigs.mockResolvedValue({
      source: "table",
      configs: {
        "chip-1": config({ allowed_start_hour: 12, allowed_end_hour: 12 }),
        "chip-2": config({ instance_name: "chip-2", allowed_start_hour: 12, allowed_end_hour: 12 }),
      },
    });
    mocks.ensure.mockResolvedValue({
      created: [],
      enabledNew: [],
      source: "table",
      connections: [
        { instance_name: "chip-1", status: "open", phone_number: null },
        { instance_name: "chip-2", status: "open", phone_number: null },
      ],
    });
    dueRows = [
      {
        id: "conv-1",
        client_id: "tenant-1",
        instance_a: "chip-1",
        instance_b: "chip-2",
        last_sender: "chip-1",
        turn_count: 1,
        max_turns: 6,
        status: "active",
        next_turn_at: "2026-11-12T03:00:00Z",
      },
    ];

    const result = await tickWarmupWorker();

    expect(result.exchangesCount).toBe(0);
    expect(mocks.executeTurn).not.toHaveBeenCalled();
    expect(mocks.insertConv).not.toHaveBeenCalled();
  });

  it("segue o fluxo normal com chip conectado e dentro da meta", async () => {
    mocks.readConfigs.mockResolvedValue({
      source: "table",
      configs: {
        "chip-1": config({ profile_hydrated: true }),
        "chip-2": config({ instance_name: "chip-2", profile_hydrated: true }),
      },
    });
    mocks.ensure.mockResolvedValue({
      created: [],
      enabledNew: [],
      source: "table",
      connections: [
        { instance_name: "chip-1", status: "open", phone_number: null },
        { instance_name: "chip-2", status: "open", phone_number: null },
      ],
    });

    const result = await tickWarmupWorker();

    expect(mocks.executeTurn).toHaveBeenCalledTimes(1);
    expect(mocks.insertConv).toHaveBeenCalledTimes(1);
    expect(result.exchangesCount).toBe(1);
  });

  it("selectAsymmetricWarmupPair prioriza chip veterano/outbound para iniciar e protege chip novo/inbound como receptor", () => {
    const newborn = config({
      instance_name: "chip-novo",
      stage: 1,
      days_active: 1,
      purpose: "inbound",
      sent_today: 2,
      received_today: 0,
    });
    const veteran = config({
      instance_name: "chip-veterano",
      stage: 3,
      days_active: 10,
      purpose: "outbound",
      sent_today: 1,
      received_today: 6,
    });

    const picked = selectAsymmetricWarmupPair([newborn, veteran], new Set());
    expect(picked).not.toBeNull();
    expect(picked?.initiator.instance_name).toBe("chip-veterano");
    expect(picked?.partner.instance_name).toBe("chip-novo");
  });

  it("libera chip após quarentena com health_score = 60 para manter Freio Dinâmico (50%)", async () => {
    const updates: Array<Record<string, unknown>> = [];
    mocks.from.mockImplementation((table: string) => {
      if (table === "whatsapp_warmup_configs") {
        return {
          update: (patch: Record<string, unknown>) => {
            updates.push(patch);
            const chain: { eq: () => typeof chain; then: (resolve: (v: { error: null }) => unknown) => Promise<unknown> } = {
              eq: () => chain,
              then: (resolve) => Promise.resolve({ error: null }).then(resolve),
            };
            return chain;
          },
        };
      }
      return conversationBuilder();
    });

    mocks.readConfigs.mockResolvedValue({
      source: "table",
      configs: {
        "chip-1": config({
          id: "cfg-1",
          instance_name: "chip-1",
          is_quarantined: true,
          quarantine_until: "2020-01-01T00:00:00Z",
          quarantine_reason: "Múltiplas falhas",
          health_score: 40,
        }),
      },
    });
    mocks.ensure.mockResolvedValue({
      created: [],
      enabledNew: [],
      source: "table",
      connections: [{ instance_name: "chip-1", status: "open", phone_number: null }],
    });

    await tickWarmupWorker();

    const unquarantinePatch = updates.find((u) => "is_quarantined" in u);
    expect(unquarantinePatch).toMatchObject({
      is_quarantined: false,
      quarantine_reason: null,
      health_score: 60,
      error_count_today: 0,
    });
    expect(mocks.logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        sender_instance: "chip-1",
        receiver_instance: "circuit_breaker",
      })
    );
  });

  it("filterChipsWithoutActiveCampaign e tickWarmupWorker pulam chips com campanha ativa (status = 'running')", async () => {
    const filtered = filterChipsWithoutActiveCampaign(
      [{ instance_name: "chip-1" }, { instance_name: "chip-2" }, { instance_name: "chip-3" }],
      ["CHIP-1"],
    );
    expect(filtered.eligible.map((c) => c.instance_name)).toEqual(["chip-2", "chip-3"]);
    expect(filtered.skipped.map((c) => c.instance_name)).toEqual(["chip-1"]);

    mocks.from.mockImplementation((table: string) => {
      if (table === "campaigns") {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          then: (resolve: (v: { data: Array<{ instance_name: string }>; error: null }) => unknown) =>
            Promise.resolve({ data: [{ instance_name: "chip-1" }], error: null }).then(resolve),
        };
        return chain;
      }
      return conversationBuilder();
    });

    mocks.readConfigs.mockResolvedValue({
      source: "table",
      configs: {
        "chip-1": config({ instance_name: "chip-1", profile_hydrated: true }),
        "chip-2": config({ instance_name: "chip-2", profile_hydrated: true }),
        "chip-3": config({ instance_name: "chip-3", profile_hydrated: true }),
      },
    });
    mocks.ensure.mockResolvedValue({
      created: [],
      enabledNew: [],
      source: "table",
      connections: [
        { instance_name: "chip-1", status: "open", phone_number: null },
        { instance_name: "chip-2", status: "open", phone_number: null },
        { instance_name: "chip-3", status: "open", phone_number: null },
      ],
    });

    await tickWarmupWorker();

    expect(mocks.insertConv).toHaveBeenCalledTimes(1);
    const convPayload = mocks.insertConv.mock.calls[0][0] as { instance_a: string; instance_b: string };
    expect(convPayload.instance_a).not.toBe("chip-1");
    expect(convPayload.instance_b).not.toBe("chip-1");
  });
});
