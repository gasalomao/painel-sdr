import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({
  whatsapp_warmup_configs: [] as Row[],
  whatsapp_warmup_groups: [] as Row[],
  whatsapp_warmup_group_members: [] as Row[],
  whatsapp_warmup_logs: [] as Row[],
  channel_connections: [] as Row[],
  campaigns: [] as Row[],
  followup_campaigns: [] as Row[],
  app_settings: [] as Row[],
}));

const evoMocks = vi.hoisted(() => ({
  getGroupInviteInfo: vi.fn(),
  acceptGroupInvite: vi.fn(),
  leaveGroup: vi.fn(),
  markMessageAsRead: vi.fn().mockResolvedValue({}),
  sendReaction: vi.fn().mockResolvedValue({}),
}));

type Chain = {
  select: () => Chain;
  insert: (data: Row | Row[]) => Chain;
  upsert: (data: Row) => Chain;
  update: (patch: Row) => Chain;
  eq: (col: string, val: unknown) => Chain;
  in: (col: string, vals: unknown[]) => Chain;
  or: () => Chain;
  gte: (col: string, val: string) => Chain;
  maybeSingle: () => Chain;
  then: <TResult1 = { data: Row | Row[] | null; error: null }, TResult2 = never>(
    resolve?: ((value: { data: Row | Row[] | null; error: null }) => TResult1 | PromiseLike<TResult1>) | null,
    reject?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ) => Promise<TResult1 | TResult2>;
};

function makeQuery(table: keyof typeof db): Chain {
  const filters: Array<(r: Row) => boolean> = [];
  let updatePatch: Row | null = null;
  let single = false;

  const chain: Chain = {
    select() {
      return chain;
    },
    insert(data) {
      const rows = Array.isArray(data) ? data : [data];
      for (const r of rows) db[table].push({ ...r });
      return chain;
    },
    upsert(data) {
      const list = db[table];
      const idx = list.findIndex((r) => {
        if (data.key && r.key === data.key) return true;
        if (data.group_id && data.instance_name) {
          return r.group_id === data.group_id && r.instance_name === data.instance_name;
        }
        return false;
      });
      if (idx >= 0) Object.assign(list[idx], data);
      else list.push({ ...data });
      return chain;
    },
    update(patch) {
      updatePatch = patch;
      return chain;
    },
    eq(col, val) {
      filters.push((r) => r[col] === val);
      return chain;
    },
    in(col, vals) {
      filters.push((r) => vals.includes(r[col]));
      return chain;
    },
    or() {
      return chain;
    },
    gte(col, val) {
      filters.push((r) => String(r[col] || "") >= val);
      return chain;
    },
    maybeSingle() {
      single = true;
      return chain;
    },
    then(resolve, reject) {
      const matched = db[table].filter((r) => filters.every((f) => f(r)));
      if (updatePatch) {
        for (const r of matched) Object.assign(r, updatePatch);
      }
      return Promise.resolve({
        data: single ? matched[0] || null : matched,
        error: null,
      }).then(resolve, reject);
    },
  };
  return chain;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: { from: (t: string) => makeQuery(t as keyof typeof db) },
}));

vi.mock("@/lib/evolution", () => ({
  evolution: {
    getGroupInviteInfo: evoMocks.getGroupInviteInfo,
    acceptGroupInvite: evoMocks.acceptGroupInvite,
    leaveGroup: evoMocks.leaveGroup,
    markMessageAsRead: evoMocks.markMessageAsRead,
    sendReaction: evoMocks.sendReaction,
  },
}));

import { getBrazilDayKey, getBrazilHour } from "../warmup-engine";
import {
  GROUP_HARD_MAX_PER_CHIP,
  buildGroupJoinQueueSummary,
  cleanupDeadWarmupGroups,
  computeDailyGroupJoinSlotMs,
  evaluateGroupInvitePreview,
  getDailyGroupReactionCapForChip,
  getGroupJoinPolicyForChip,
  pickExternalGroupForChip,
  processIncomingGroupMessage,
  resetGroupReceiveBufferForTests,
  syncGroupMembershipForChips,
} from "../warmup-groups";
import type { WarmupGroup } from "../warmup-types";

describe("Política Anti-Banimento de Entrada em Grupos", () => {
  beforeEach(() => {
    resetGroupReceiveBufferForTests();
    evoMocks.getGroupInviteInfo.mockReset();
    evoMocks.acceptGroupInvite.mockReset();
    evoMocks.leaveGroup.mockReset();
    evoMocks.markMessageAsRead.mockClear();
    evoMocks.sendReaction.mockClear();
    for (const k of Object.keys(db) as Array<keyof typeof db>) {
      db[k].length = 0;
    }
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("respeita faixas de idade e limites totais/diários/intervalo em getGroupJoinPolicyForChip", () => {
    const nowMs = Date.parse("2026-12-03T15:00:00-03:00");

    // Idade <= 3 dias -> bloqueado
    expect(
      getGroupJoinPolicyForChip({
        cfg: { days_active: 3, health_score: 100, error_count_today: 0 },
        totalJoined: 0,
        joinedToday: 0,
        lastJoinMs: 0,
        flapCount24h: 0,
        softRecovery: false,
        nowMs,
      })
    ).toEqual({ allowed: false, reason: "chip_muito_novo", maxTotal: 0 });

    // Idade 5 dias com 1 join há 24h -> bloqueado pelo intervalo de 48h
    expect(
      getGroupJoinPolicyForChip({
        cfg: { days_active: 5, health_score: 100, error_count_today: 0 },
        totalJoined: 1,
        joinedToday: 0,
        lastJoinMs: nowMs - 24 * 60 * 60 * 1000,
        flapCount24h: 0,
        softRecovery: false,
        nowMs,
      })
    ).toEqual({ allowed: false, reason: "intervalo_minimo", maxTotal: 2 });

    // Idade 5 dias com 2 grupos -> limite total atingido
    expect(
      getGroupJoinPolicyForChip({
        cfg: { days_active: 5, health_score: 100, error_count_today: 0 },
        totalJoined: 2,
        joinedToday: 0,
        lastJoinMs: nowMs - 72 * 60 * 60 * 1000,
        flapCount24h: 0,
        softRecovery: false,
        nowMs,
      })
    ).toEqual({ allowed: false, reason: "limite_total", maxTotal: 2 });

    // Idade 10 dias com 1 entrada hoje -> limite diário atingido
    expect(
      getGroupJoinPolicyForChip({
        cfg: { days_active: 10, health_score: 100, error_count_today: 0 },
        totalJoined: 1,
        joinedToday: 1,
        lastJoinMs: nowMs - 21 * 60 * 60 * 1000,
        flapCount24h: 0,
        softRecovery: false,
        nowMs,
      })
    ).toEqual({ allowed: false, reason: "limite_diario", maxTotal: 5 });

    // Idade 20 dias com max_groups_per_chip = 50 -> teto rígido de 15 grupos
    expect(
      getGroupJoinPolicyForChip({
        cfg: { days_active: 20, max_groups_per_chip: 50, health_score: 100, error_count_today: 0 },
        totalJoined: 4,
        joinedToday: 0,
        lastJoinMs: nowMs - 25 * 60 * 60 * 1000,
        flapCount24h: 0,
        softRecovery: false,
        nowMs,
      })
    ).toEqual({ allowed: true, reason: null, maxTotal: GROUP_HARD_MAX_PER_CHIP });
  });

  it("pausa entrada em flap, soft recovery, saúde baixa e erros hoje", () => {
    const nowMs = Date.parse("2026-12-03T15:00:00-03:00");
    const base = {
      cfg: { days_active: 20, health_score: 100, error_count_today: 0 },
      totalJoined: 0,
      joinedToday: 0,
      lastJoinMs: 0,
      flapCount24h: 0,
      softRecovery: false,
      nowMs,
    };

    expect(getGroupJoinPolicyForChip({ ...base, flapCount24h: 1 }).reason).toBe("conexao_instavel");
    expect(getGroupJoinPolicyForChip({ ...base, softRecovery: true }).reason).toBe("recuperacao_suave");
    expect(
      getGroupJoinPolicyForChip({ ...base, cfg: { ...base.cfg, health_score: 60 } }).reason
    ).toBe("saude_baixa");
    expect(
      getGroupJoinPolicyForChip({ ...base, cfg: { ...base.cfg, error_count_today: 1 } }).reason
    ).toBe("erros_hoje");
  });

  it("gera horário diário determinístico dentro da janela em BRT e distinto entre chips", () => {
    const dayKey = "2026-12-03";
    const ref = new Date(`${dayKey}T12:00:00-03:00`);
    const slotA1 = computeDailyGroupJoinSlotMs("chip-alfa", dayKey, 8, 21, ref);
    const slotA2 = computeDailyGroupJoinSlotMs("chip-alfa", dayKey, 8, 21, ref);
    const slotB = computeDailyGroupJoinSlotMs("chip-bravo", dayKey, 8, 21, ref);
    const slotC = computeDailyGroupJoinSlotMs("chip-charlie", dayKey, 8, 21, ref);

    expect(slotA1).toBe(slotA2);
    for (const slot of [slotA1, slotB, slotC]) {
      expect(getBrazilDayKey(new Date(slot))).toBe(dayKey);
      const h = getBrazilHour(new Date(slot));
      expect(h).toBeGreaterThanOrEqual(8);
      expect(h).toBeLessThan(20);
    }
    expect(new Set([slotA1, slotB, slotC]).size).toBeGreaterThanOrEqual(2);
  });

  it("pickExternalGroupForChip ignora grupos ocupados e grupos internos da colmeia", () => {
    const groups: WarmupGroup[] = [
      {
        id: "int-1",
        client_id: "c1",
        invite_url: "https://chat.whatsapp.com/internal_1",
        invite_code: "internal_1",
        origin: "internal_swarm",
        member_count: 3,
        status: "active",
        total_messages_received: 0,
        total_reactions_sent: 0,
      },
      {
        id: "occ-1",
        client_id: "c1",
        invite_url: "https://chat.whatsapp.com/OCCUPIED1234567890123",
        invite_code: "OCCUPIED1234567890123",
        member_count: 50,
        status: "pending",
        total_messages_received: 0,
        total_reactions_sent: 0,
        created_at: "2026-12-01T10:00:00Z",
      },
      {
        id: "free-2",
        client_id: "c1",
        invite_url: "https://chat.whatsapp.com/FREE22222222222222222",
        invite_code: "FREE22222222222222222",
        member_count: 80,
        status: "pending",
        total_messages_received: 0,
        total_reactions_sent: 0,
        created_at: "2026-12-02T10:00:00Z",
      },
      {
        id: "free-1",
        client_id: "c1",
        invite_url: "https://chat.whatsapp.com/FREE11111111111111111",
        invite_code: "FREE11111111111111111",
        member_count: 80,
        status: "pending",
        total_messages_received: 0,
        total_reactions_sent: 0,
        created_at: "2026-12-01T12:00:00Z",
      },
    ];

    const picked = pickExternalGroupForChip(groups, new Set(["occ-1"]));
    expect(picked?.id).toBe("free-1");
  });

  it("evaluateGroupInvitePreview reprova grupos pequenos, grandes ou somente admin", () => {
    expect(evaluateGroupInvitePreview(null)).toEqual({ ok: false, retryLater: true });
    expect(evaluateGroupInvitePreview({ size: 900, announce: false })).toEqual({
      ok: false,
      status: "full",
      reason: "grupo_grande_demais",
    });
    expect(evaluateGroupInvitePreview({ size: 10, announce: false })).toEqual({
      ok: false,
      status: "restricted",
      reason: "grupo_pequeno_demais",
    });
    expect(evaluateGroupInvitePreview({ size: 120, announce: true })).toEqual({
      ok: false,
      status: "restricted",
      reason: "somente_admins",
    });
    expect(evaluateGroupInvitePreview({ size: 120, announce: false })).toEqual({ ok: true });
  });

  it("teto diário de reações por idade e bloqueio após atingir o limite no dia", async () => {
    expect(getDailyGroupReactionCapForChip(5)).toBe(0);
    expect(getDailyGroupReactionCapForChip(10)).toBe(3);
    expect(getDailyGroupReactionCapForChip(14)).toBe(3);
    expect(getDailyGroupReactionCapForChip(15)).toBe(6);
    expect(getDailyGroupReactionCapForChip(30)).toBe(6);
    expect(getDailyGroupReactionCapForChip(31)).toBe(10);

    const clientId = "tenant-react";
    const groupJid = "1203639990001@g.us";
    db.whatsapp_warmup_configs.push({
      client_id: clientId,
      instance_name: "chip-10d",
      days_active: 10,
      enabled: true,
      is_quarantined: false,
    });
    db.whatsapp_warmup_groups.push({
      id: "grp-r1",
      client_id: clientId,
      group_jid: groupJid,
      invite_code: "REACT1234567890123456",
      status: "active",
      total_messages_received: 0,
      total_reactions_sent: 0,
    });
    db.whatsapp_warmup_group_members.push({
      client_id: clientId,
      group_id: "grp-r1",
      instance_name: "chip-10d",
      status: "joined",
      joined_at: new Date(Date.now() - 100 * 60 * 60 * 1000).toISOString(),
    });

    const origRand = Math.random;
    Math.random = () => 0.01;
    try {
      for (let i = 1; i <= 3; i++) {
        vi.setSystemTime(new Date(Date.now() + 120_000));
        const res = await processIncomingGroupMessage({
          clientId,
          instanceName: "chip-10d",
          groupJid,
          messageId: `msg-cap-${i}`,
          messageText: "Bom dia pessoal!",
        });
        expect(res.action).toBe("reacted");
      }

      // 4ª reação no mesmo dia deve ser bloqueada pelo teto diário (3/dia para 10 dias)
      vi.setSystemTime(new Date(Date.now() + 120_000));
      const res4 = await processIncomingGroupMessage({
        clientId,
        instanceName: "chip-10d",
        groupJid,
        messageId: "msg-cap-4",
        messageText: "Bom dia pessoal!",
      });
      expect(res4.action).toBe("read_passive");
    } finally {
      Math.random = origRand;
    }
  });

  it("cleanupDeadWarmupGroups limita saída a no máximo 1 grupo por chip por dia", async () => {
    const clientId = "tenant-leave";
    const nowMs = Date.parse("2026-12-03T15:00:00-03:00");
    const staleIso = new Date(nowMs - 150 * 60 * 60 * 1000).toISOString();
    evoMocks.leaveGroup.mockResolvedValue(true);

    db.whatsapp_warmup_groups.push(
      {
        id: "dead-1",
        client_id: clientId,
        group_jid: "12036300011@g.us",
        status: "active",
        last_activity_at: staleIso,
        created_at: staleIso,
      },
      {
        id: "dead-2",
        client_id: clientId,
        group_jid: "12036300022@g.us",
        status: "active",
        last_activity_at: staleIso,
        created_at: staleIso,
      }
    );
    db.whatsapp_warmup_group_members.push(
      { client_id: clientId, group_id: "dead-1", instance_name: "chip-leaver", status: "joined" },
      { client_id: clientId, group_id: "dead-2", instance_name: "chip-leaver", status: "joined" }
    );

    const resDay1 = await cleanupDeadWarmupGroups(clientId, nowMs, 120);
    expect(resDay1.leftGroups).toBe(1);
    expect(evoMocks.leaveGroup).toHaveBeenCalledTimes(1);
    expect(db.whatsapp_warmup_groups.find((g) => g.id === "dead-1")?.status).toBe("left");
    expect(db.whatsapp_warmup_groups.find((g) => g.id === "dead-2")?.status).toBe("active");

    // No dia seguinte, sai do 2º grupo morto
    const resDay2 = await cleanupDeadWarmupGroups(clientId, nowMs + 24 * 60 * 60 * 1000, 120);
    expect(resDay2.leftGroups).toBe(1);
    expect(db.whatsapp_warmup_groups.find((g) => g.id === "dead-2")?.status).toBe("left");
  });

  it("pula chip no Evolution GO sem chamar a API e expõe status no buildGroupJoinQueueSummary", async () => {
    const clientId = "tenant-go";
    const nowMs = Date.parse("2026-12-03T20:30:00-03:00");
    vi.setSystemTime(nowMs);

    db.whatsapp_warmup_configs.push(
      {
        client_id: clientId,
        instance_name: "chip-go",
        days_active: 20,
        health_score: 100,
        error_count_today: 0,
        enabled: true,
        is_quarantined: false,
        group_auto_join: true,
        allowed_start_hour: 8,
        allowed_end_hour: 21,
      },
      {
        client_id: clientId,
        instance_name: "chip-manual",
        days_active: 20,
        health_score: 100,
        error_count_today: 0,
        enabled: true,
        is_quarantined: false,
        group_auto_join: false,
        allowed_start_hour: 8,
        allowed_end_hour: 21,
      }
    );
    db.channel_connections.push({
      client_id: clientId,
      instance_name: "chip-go",
      status: "open",
      provider: "evolution_go",
    });
    db.whatsapp_warmup_groups.push({
      id: "grp-go-1",
      client_id: clientId,
      invite_code: "GOCHECK12345678901234",
      status: "pending",
    });

    const syncRes = await syncGroupMembershipForChips(clientId);
    expect(syncRes.joinedCount).toBe(0);
    expect(evoMocks.acceptGroupInvite).not.toHaveBeenCalled();
    expect(syncRes.errors.some((e) => e.includes("provedor_sem_suporte_a_convite"))).toBe(true);

    const summary = await buildGroupJoinQueueSummary(clientId, nowMs);
    expect(summary.pendingLinks).toBe(1);
    expect(summary.autoJoinOff).toEqual(["chip-manual"]);
    expect(summary.chips.find((c) => c.instance_name === "chip-go")?.reason).toBe(
      "provedor_sem_suporte_a_convite"
    );
  });

  it("simulação de 7 dias com 5 chips (2d, 5d, 9d, 16d, 40d) e 30 links garante zero correlação e zero violação anti-ban", async () => {
    vi.useFakeTimers();
    const clientId = "tenant-sim-7d";

    const chips = [
      { name: "chip-2d", days: 2, stage: 1 },
      { name: "chip-5d", days: 5, stage: 2 },
      { name: "chip-9d", days: 9, stage: 2 },
      { name: "chip-16d", days: 16, stage: 3 },
      { name: "chip-40d", days: 40, stage: 4 },
    ];
    for (const c of chips) {
      db.whatsapp_warmup_configs.push({
        client_id: clientId,
        instance_name: c.name,
        days_active: c.days,
        stage: c.stage,
        health_score: 100,
        error_count_today: 0,
        enabled: true,
        is_quarantined: false,
        group_auto_join: true,
        max_groups_per_chip: 15,
        allowed_start_hour: 8,
        allowed_end_hour: 21,
      });
    }

    for (let i = 1; i <= 30; i++) {
      const code = `SIMGRP${String(i).padStart(2, "0")}12345678901234`;
      db.whatsapp_warmup_groups.push({
        id: `sim-g-${i}`,
        client_id: clientId,
        invite_code: code,
        invite_url: `https://chat.whatsapp.com/${code}`,
        status: "pending",
        created_at: new Date(Date.UTC(2026, 11, 1, 10, i, 0)).toISOString(),
      });
    }

    evoMocks.getGroupInviteInfo.mockResolvedValue({ size: 85, announce: false });
    evoMocks.acceptGroupInvite.mockImplementation(async (code: string) => ({
      success: true,
      groupJid: `120363${code.slice(0, 8)}@g.us`,
    }));

    const startDay = new Date("2026-12-03T08:00:00-03:00").getTime();
    for (let day = 0; day < 7; day++) {
      for (let minOffset = 0; minOffset < 13 * 60; minOffset += 10) {
        const tickMs = startDay + day * 24 * 60 * 60 * 1000 + minOffset * 60 * 1000;
        vi.setSystemTime(tickMs);
        const res = await syncGroupMembershipForChips(clientId);
        expect(res.joinedCount).toBeLessThanOrEqual(1);
      }
    }

    const joinedMembers = db.whatsapp_warmup_group_members.filter((m) => m.status === "joined");
    expect(joinedMembers.length).toBeGreaterThan(0);

    // 1. Chip com 2 dias nunca entra em nenhum grupo
    expect(joinedMembers.filter((m) => m.instance_name === "chip-2d")).toHaveLength(0);

    // 2. Nenhum grupo externo tem 2 chips da colmeia
    const countByGroup = new Map<string, number>();
    for (const m of joinedMembers) {
      const gid = String(m.group_id);
      countByGroup.set(gid, (countByGroup.get(gid) || 0) + 1);
    }
    for (const count of countByGroup.values()) {
      expect(count).toBe(1);
    }

    // 3. No máximo 1 entrada por chip por dia BRT
    const countByChipDay = new Map<string, number>();
    for (const m of joinedMembers) {
      const key = `${m.instance_name}:${getBrazilDayKey(String(m.joined_at))}`;
      countByChipDay.set(key, (countByChipDay.get(key) || 0) + 1);
    }
    for (const count of countByChipDay.values()) {
      expect(count).toBe(1);
    }

    // 4. Chip de 5 dias entrou em no máximo 2 grupos com intervalo >= 48h
    const chip5Joins = joinedMembers
      .filter((m) => m.instance_name === "chip-5d")
      .map((m) => new Date(String(m.joined_at)).getTime())
      .sort((a, b) => a - b);
    expect(chip5Joins.length).toBeLessThanOrEqual(2);
    if (chip5Joins.length === 2) {
      expect(chip5Joins[1] - chip5Joins[0]).toBeGreaterThanOrEqual(48 * 60 * 60 * 1000);
    }
  });
});
