/**
 * Suíte Sênior de QA (7 Camadas) — Instagram Omnichannel Gratuito + Sarah IA (2026)
 *
 * Cobre de ponta a ponta:
 *  - Camada 1: JIDs (`ig:*`, `ig-pending:*`), Isolamento WhatsApp & Regression Traps
 *  - Camada 2: Segurança Webhook Meta (`/api/webhooks/instagram`), Dedup, Reconciliação, Split, Comment-to-DM & Story Reply
 *  - Camada 3: Anti-SSRF Áudio IG (`downloadInstagramMediaSafe`), Extensões Whisper (R$ 0) & Bloqueio PTT IG
 *  - Camada 4: Descoberta `@` (5 Camadas + Score), Copys Sarah v3, Fila DM 1-Clique, Governor & Browser Worker Proxy Guard
 *  - Camada 5: Follow-up Inteligente 24h (`Trava 9-IG` + Fallback WhatsApp)
 *  - Camada 6: Banco Real PGlite (`migrations/037_instagram_channel.sql`) & Isolamento Multi-Tenant (Tenant A vs Tenant B)
 *  - Camada 7: Helpers Client-Safe & Paridade UI↔API (`src/components/instagram/types.ts`)
 */

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PGlite } from "@electric-sql/pglite";

// ============================================================================
// In-Memory Multi-Tenant Relational DB Mock para Testes Integrados de Rotas/Workers
// ============================================================================

type Row = Record<string, unknown>;

interface DbState {
  tables: Record<string, Row[]>;
  ilikeCalls: Array<{ table: string; column: string; pattern: string }>;
  orCalls: Array<{ table: string; expr: string }>;
  authClientId: string;
  authIsAdmin: boolean;
  aiDispatchCalls: Array<Record<string, unknown>>;
  evolutionV2Calls: string[];
  evolutionGoCalls: string[];
}

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

const hoisted = vi.hoisted(() => {
  const state: DbState = {
    tables: {},
    ilikeCalls: [],
    orCalls: [],
    authClientId: "11111111-1111-4111-8111-111111111111",
    authIsAdmin: false,
    aiDispatchCalls: [],
    evolutionV2Calls: [],
    evolutionGoCalls: [],
  };

  function resetDb() {
    state.tables = {
      channel_connections: [],
      contacts: [],
      sessions: [],
      chats_dashboard: [],
      messages: [],
      leads_extraidos: [],
      agent_settings: [],
      agent_stages: [],
      agent_knowledge: [],
      instagram_dm_queue: [],
      app_settings: [],
      webhook_logs: [],
      whatsapp_warmup_configs: [],
      campaigns: [],
      campaign_targets: [],
      automations: [],
      ai_control: [],
      clients: [],
    };
    state.ilikeCalls = [];
    state.orCalls = [];
    state.authClientId = "11111111-1111-4111-8111-111111111111";
    state.authIsAdmin = false;
    state.aiDispatchCalls = [];
    state.evolutionV2Calls = [];
    state.evolutionGoCalls = [];
  }

  resetDb();

  function getTable(name: string): Row[] {
    if (!state.tables[name]) state.tables[name] = [];
    return state.tables[name];
  }

  function readField(row: Row, key: string): unknown {
    if (key.includes("->>")) {
      const [col, jsonKey] = key.split("->>");
      const obj = row[col];
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        return (obj as Row)[jsonKey];
      }
      return undefined;
    }
    return row[key];
  }

  function matchSingleOrClause(row: Row, clause: string): boolean {
    const trimmed = clause.trim();
    const isNullMatch = /^([a-zA-Z0-9_]+)\.is\.null$/i.exec(trimmed);
    if (isNullMatch) {
      const val = readField(row, isNullMatch[1]);
      return val === null || val === undefined;
    }
    const inMatch = /^([a-zA-Z0-9_]+)\.in\.\(([^)]*)\)$/i.exec(trimmed);
    if (inMatch) {
      const val = String(readField(row, inMatch[1]) ?? "");
      const list = inMatch[2].split(",").map((s) => s.trim());
      return list.includes(val);
    }
    const eqMatch = /^([a-zA-Z0-9_]+)\.eq\.(.+)$/i.exec(trimmed);
    if (eqMatch) {
      return String(readField(row, eqMatch[1]) ?? "") === eqMatch[2];
    }
    const ilikeMatch = /^([a-zA-Z0-9_]+)\.ilike\.(.+)$/i.exec(trimmed);
    if (ilikeMatch) {
      const val = String(readField(row, ilikeMatch[1]) ?? "").toLowerCase();
      const pat = ilikeMatch[2].replace(/^%|%$/g, "").toLowerCase();
      return val.includes(pat);
    }
    return true;
  }

  function splitOrClauses(expr: string): string[] {
    const parts: string[] = [];
    let current = "";
    let depth = 0;
    for (const ch of expr) {
      if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      if (ch === "," && depth === 0) {
        parts.push(current);
        current = "";
      } else {
        current += ch;
      }
    }
    if (current) parts.push(current);
    return parts;
  }

  function createQuery(table: string) {
    type FilterFn = (row: Row) => boolean;
    const filters: FilterFn[] = [];
    let op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    let payload: Row | Row[] | null = null;
    let upsertConflict: string | null = null;
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitCount: number | null = null;
    let singleMode: "none" | "single" | "maybeSingle" = "none";
    let headMode = false;

    const applyFilters = (rows: Row[]): Row[] => rows.filter((r) => filters.every((fn) => fn(r)));

    const execute = async (): Promise<{
      data: unknown;
      error: { code?: string; message: string } | null;
      count?: number;
    }> => {
      const tbl = getTable(table);

      if (op === "insert") {
        const items = Array.isArray(payload) ? payload : payload ? [payload] : [];
        const inserted: Row[] = [];
        for (const item of items) {
          if (
            (table === "chats_dashboard" || table === "messages") &&
            item.message_id &&
            item.client_id &&
            tbl.some((r) => r.client_id === item.client_id && r.message_id === item.message_id)
          ) {
            return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
          }
          const row: Row = {
            id: item.id ?? (table === "agent_settings" || table === "leads_extraidos" ? tbl.length + 1 : crypto.randomUUID()),
            created_at: item.created_at ?? new Date().toISOString(),
            ...structuredClone(item),
          };
          tbl.push(row);
          inserted.push(structuredClone(row));
        }
        if (singleMode === "single" || singleMode === "maybeSingle") {
          return { data: inserted[0] ?? null, error: null };
        }
        return { data: inserted, error: null };
      }

      if (op === "upsert") {
        const items = Array.isArray(payload) ? payload : payload ? [payload] : [];
        const conflictCols = (upsertConflict || "id").split(",").map((c) => c.trim());
        const saved: Row[] = [];
        for (const item of items) {
          const existingIdx = tbl.findIndex((r) => conflictCols.every((c) => r[c] === item[c]));
          if (existingIdx >= 0) {
            tbl[existingIdx] = { ...tbl[existingIdx], ...structuredClone(item) };
            saved.push(structuredClone(tbl[existingIdx]));
          } else {
            const row: Row = {
              id: item.id ?? crypto.randomUUID(),
              created_at: item.created_at ?? new Date().toISOString(),
              ...structuredClone(item),
            };
            tbl.push(row);
            saved.push(structuredClone(row));
          }
        }
        if (singleMode === "single" || singleMode === "maybeSingle") {
          return { data: saved[0] ?? null, error: null };
        }
        return { data: saved, error: null };
      }

      if (op === "update") {
        const patch = (payload && !Array.isArray(payload) ? payload : {}) as Row;
        const matched = applyFilters(tbl);
        for (const row of matched) {
          Object.assign(row, structuredClone(patch));
        }
        const cloned = matched.map((r) => structuredClone(r));
        if (singleMode === "single" || singleMode === "maybeSingle") {
          return { data: cloned[0] ?? null, error: null };
        }
        return { data: cloned, error: null };
      }

      if (op === "delete") {
        const toKeep: Row[] = [];
        const deleted: Row[] = [];
        for (const r of tbl) {
          if (filters.every((fn) => fn(r))) deleted.push(structuredClone(r));
          else toKeep.push(r);
        }
        state.tables[table] = toKeep;
        if (singleMode === "single" || singleMode === "maybeSingle") {
          return { data: deleted[0] ?? null, error: null };
        }
        return { data: deleted, error: null };
      }

      // SELECT
      let rows = applyFilters(tbl).map((r) => structuredClone(r));
      if (orderCol) {
        const col = orderCol;
        rows.sort((a, b) => {
          const va = a[col];
          const vb = b[col];
          if (va === vb) return 0;
          if (va === null || va === undefined) return 1;
          if (vb === null || vb === undefined) return -1;
          const cmp =
            typeof va === "number" && typeof vb === "number"
              ? va - vb
              : String(va).localeCompare(String(vb));
          return orderAsc ? cmp : -cmp;
        });
      }
      const totalCount = rows.length;
      if (limitCount !== null) rows = rows.slice(0, limitCount);
      if (headMode) return { data: null, error: null, count: totalCount };
      if (singleMode === "single" || singleMode === "maybeSingle") {
        return { data: rows[0] ?? null, error: null, count: totalCount };
      }
      return { data: rows, error: null, count: totalCount };
    };

    const q = {
      select(_cols?: string, opts?: { count?: string; head?: boolean }) {
        if (opts?.head) headMode = true;
        return q;
      },
      insert(val: Row | Row[]) {
        op = "insert";
        payload = val;
        return q;
      },
      update(val: Row) {
        op = "update";
        payload = val;
        return q;
      },
      upsert(val: Row | Row[], opts?: { onConflict?: string }) {
        op = "upsert";
        payload = val;
        upsertConflict = opts?.onConflict ?? null;
        return q;
      },
      delete() {
        op = "delete";
        return q;
      },
      eq(col: string, val: unknown) {
        filters.push((r) => readField(r, col) === val);
        return q;
      },
      neq(col: string, val: unknown) {
        filters.push((r) => readField(r, col) !== val);
        return q;
      },
      in(col: string, vals: unknown[]) {
        filters.push((r) => vals.includes(readField(r, col)));
        return q;
      },
      is(col: string, val: unknown) {
        filters.push((r) => (val === null ? readField(r, col) === null || readField(r, col) === undefined : readField(r, col) === val));
        return q;
      },
      gte(col: string, val: unknown) {
        filters.push((r) => String(readField(r, col) ?? "") >= String(val ?? ""));
        return q;
      },
      ilike(col: string, pattern: string) {
        state.ilikeCalls.push({ table, column: col, pattern });
        const needle = pattern.replace(/^%|%$/g, "").toLowerCase();
        filters.push((r) => String(readField(r, col) ?? "").toLowerCase().includes(needle));
        return q;
      },
      or(expr: string) {
        state.orCalls.push({ table, expr });
        const clauses = splitOrClauses(expr);
        filters.push((r) => clauses.some((c) => matchSingleOrClause(r, c)));
        return q;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderCol = col;
        orderAsc = opts?.ascending !== false;
        return q;
      },
      limit(n: number) {
        limitCount = n;
        return q;
      },
      single() {
        singleMode = "single";
        return execute();
      },
      maybeSingle() {
        singleMode = "maybeSingle";
        return execute();
      },
      then<TResult1 = Awaited<ReturnType<typeof execute>>, TResult2 = never>(
        onfulfilled?: ((value: Awaited<ReturnType<typeof execute>>) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) {
        return execute().then(onfulfilled, onrejected);
      },
    };
    return q;
  }

  const supabaseAdminMock = {
    from: (table: string) => createQuery(table),
  };

  return { state, resetDb, supabaseAdminMock };
});

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: hoisted.supabaseAdminMock,
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: vi.fn(async () => ({
    ok: true as const,
    clientId: hoisted.state.authClientId,
    isAdmin: hoisted.state.authIsAdmin,
  })),
  isInstanceOwnedByClient: vi.fn(async (instanceName: string, clientId: string) => {
    return (hoisted.state.tables.channel_connections || []).some(
      (c) => c.instance_name === instanceName && c.client_id === clientId,
    );
  }),
}));

vi.mock("@/lib/providers/evolution-v2", () => ({
  evolutionV2: {
    name: "evolution",
    sendText: vi.fn(async () => {
      hoisted.state.evolutionV2Calls.push("sendText");
      return { ok: true, messageId: "evo-v2-text" };
    }),
    sendMedia: vi.fn(async () => {
      hoisted.state.evolutionV2Calls.push("sendMedia");
      return { ok: true, messageId: "evo-v2-media" };
    }),
    checkNumbers: vi.fn(async () => {
      hoisted.state.evolutionV2Calls.push("checkNumbers");
      return {};
    }),
    checkNumbersDetailed: vi.fn(async () => {
      hoisted.state.evolutionV2Calls.push("checkNumbersDetailed");
      return {};
    }),
    getStatus: vi.fn(async () => {
      hoisted.state.evolutionV2Calls.push("getStatus");
      return { state: "open" };
    }),
    fetchProfilePicture: vi.fn(async () => {
      hoisted.state.evolutionV2Calls.push("fetchProfilePicture");
      return null;
    }),
  },
}));

vi.mock("@/lib/providers/evolution-go", () => ({
  evolutionGo: {
    name: "evolution_go",
    sendText: vi.fn(async () => {
      hoisted.state.evolutionGoCalls.push("sendText");
      return { ok: true, messageId: "evo-go-text" };
    }),
    sendMedia: vi.fn(async () => {
      hoisted.state.evolutionGoCalls.push("sendMedia");
      return { ok: true, messageId: "evo-go-media" };
    }),
    checkNumbers: vi.fn(async () => {
      hoisted.state.evolutionGoCalls.push("checkNumbers");
      return {};
    }),
    checkNumbersDetailed: vi.fn(async () => {
      hoisted.state.evolutionGoCalls.push("checkNumbersDetailed");
      return {};
    }),
    getStatus: vi.fn(async () => {
      hoisted.state.evolutionGoCalls.push("getStatus");
      return { state: "open" };
    }),
    fetchProfilePicture: vi.fn(async () => {
      hoisted.state.evolutionGoCalls.push("fetchProfilePicture");
      return null;
    }),
  },
}));

vi.mock("@/lib/saas-limits", () => ({
  isClientActiveCached: vi.fn(async () => true),
  isClientAdminCached: vi.fn(async () => false),
  checkTenantAiQuota: vi.fn(async () => ({ allowed: true })),
  assertTenantCanCreateAgent: vi.fn(async () => null),
  assertTenantCanCreateInstance: vi.fn(async () => null),
  getTenantSaasLimits: vi.fn(async () => ({ max_agents: 10, max_instances: 10 })),
}));

vi.mock("@/lib/bot-status", () => ({
  getEffectiveStatus: vi.fn(async () => ({ isActive: true })),
  getTranscriptionMethod: vi.fn(async () => "whisper"),
  getTranscriptionModels: vi.fn(async () => []),
}));

vi.mock("@/app/api/agent/process/route", () => ({
  POST: vi.fn(async (req: NextRequest) => {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    hoisted.state.aiDispatchCalls.push(body);
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }),
}));

vi.mock("@/app/api/webhooks/shared-helpers", () => ({
  uploadMediaBase64: vi.fn(async () => "https://storage.example.com/ig-audio.mp4"),
  transcribeAudioDetailed: vi.fn(async () => ({ text: "Oi, quero saber do site", provider: "whisper" })),
  describeImage: vi.fn(async () => "Foto da fachada"),
}));

// Imports reais testados
import {
  buildLeadJidCandidates,
  extractDigits,
  extractInstagramPendingHandle,
  extractInstagramScopedId,
  getBrazilPhoneVariants,
  isInstagramJid,
  isInstagramPendingJid,
  makeInstagramJid,
  makeInstagramPendingJid,
  normalizeJid,
} from "@/lib/jid-utils";
import { getPossibleJids, isSameJid } from "@/lib/inbox/conversations";
import {
  WHATSAPP_PROVIDERS,
  getChannelFamily,
  isInstagramProvider,
  isWhatsAppProvider,
} from "@/lib/providers/types";
import * as channel from "@/lib/channel";
import { validateCampaignInstanceAccess } from "@/lib/campaign-instance-access";
import { hotswapBannedInstance } from "@/lib/whatsapp-hotswap";
import { autoLinkAgentOnConnect } from "@/lib/auto-link-agent";
import { notifyOwnerPreviewAccepted } from "@/lib/mentor-handoff";
import { buildAgentPromptBundle } from "@/lib/agent/prompt-builder";
import { createWhatsAppDeliveryHelpers } from "@/lib/agent/delivery";
import { detectWarmupPeerTraffic } from "@/lib/warmup/warmup-firewall";
import {
  INSTAGRAM_MAX_TEXT_LENGTH,
  sendInstagramTextMessage,
  splitInstagramMessageText,
  verifyInstagramWebhookHandshake,
  verifyInstagramWebhookSignature,
} from "@/lib/instagram-official";
import {
  downloadInstagramMediaSafe,
  isAllowedInstagramCdnUrl,
} from "@/lib/instagram-media";
import { resolveAudioExtensionFromMime } from "@/lib/whisper-manager";
import {
  clearInstagramDiscoveryCache,
  computeInstagramMatchConfidence,
  discoverInstagramForLead,
} from "@/lib/instagram-discovery";
import {
  buildInstagramDmOpenUrl,
  evaluateInstagramGovernor,
  generateSarahInstagramInviteCopy,
  validateInstagramInviteCopy,
  type InstagramCopyArchetype,
} from "@/lib/instagram-outreach";
import {
  FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY,
  evaluateIntelligentFollowupLocks,
} from "@/lib/intelligent-followup";
import {
  buildInstagramOpenUrlClient,
  formatInstagramSourceBadge,
  getInstagramWindowStatus,
  normalizeAgentChannelSettings,
  validateInstagramInviteCopyClient,
} from "@/components/instagram/types";

import * as igWebhookRoute from "@/app/api/webhooks/instagram/route";
import * as igConnectionsRoute from "@/app/api/instagram/connections/route";
import * as igDmQueueRoute from "@/app/api/instagram/dm-queue/route";
import * as agentSettingsRoute from "@/app/api/agent/settings/route";
import * as chatMessagesRoute from "@/app/api/chat/messages/route";

function signMetaWebhookBody(rawBody: string, secret: string): string {
  const hex = crypto.createHmac("sha256", secret).update(Buffer.from(rawBody, "utf8")).digest("hex");
  return `sha256=${hex}`;
}

describe("Instagram Omnichannel Gratuito + Sarah IA — Matriz Sênior QA (7 Camadas)", () => {
  beforeEach(() => {
    hoisted.resetDb();
    channel.invalidateChannelCache();
    clearInstagramDiscoveryCache();
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // CAMADA 1 — JIDs, Isolamento WA & Regression Traps
  // ==========================================================================
  describe("Camada 1 — JIDs, Isolamento WA & Regression Traps", () => {
    it("nunca gera @s.whatsapp.net nem variantes BR para ig:<igsid> e ig-pending:<handle>", () => {
      const igActive = makeInstagramJid("17841400123456789");
      const igPending = makeInstagramPendingJid("@Clinica.Sorriso");

      expect(igActive).toBe("ig:17841400123456789");
      expect(igPending).toBe("ig-pending:clinica.sorriso");
      expect(isInstagramJid(igActive)).toBe(true);
      expect(isInstagramJid(igPending)).toBe(true);
      expect(isInstagramPendingJid(igPending)).toBe(true);
      expect(isInstagramPendingJid(igActive)).toBe(false);
      expect(extractInstagramScopedId(igActive)).toBe("17841400123456789");
      expect(extractInstagramPendingHandle(igPending)).toBe("clinica.sorriso");

      expect(normalizeJid("ig:17841400123456789")).toBe("ig:17841400123456789");
      expect(normalizeJid("ig-pending:@Clinica.Sorriso")).toBe("ig-pending:clinica.sorriso");
      expect(normalizeJid("11987654321")).toBe("5511987654321@s.whatsapp.net");

      // Nunca extrai dígitos de IGSID como telefone BR
      expect(extractDigits(igActive)).toBe("");
      expect(extractDigits(igPending)).toBe("");
      expect(getBrazilPhoneVariants(igActive)).toEqual([]);
      expect(getBrazilPhoneVariants(igPending)).toEqual([]);

      // buildLeadJidCandidates e getPossibleJids jamais vazam @s.whatsapp.net
      expect(buildLeadJidCandidates(igActive)).toEqual([igActive]);
      expect(buildLeadJidCandidates(igPending)).toEqual([igPending]);
      expect(getPossibleJids(igActive)).toEqual([igActive]);
      expect(getPossibleJids(igPending)).toEqual([igPending]);
      expect(getPossibleJids(igActive).some((j) => j.includes("@s.whatsapp.net"))).toBe(false);

      // isSameJid nunca colide dígitos de IGSID com telefone WA
      expect(isSameJid("ig:5511999998888", "5511999998888@s.whatsapp.net")).toBe(false);
      expect(isSameJid("ig-pending:Clinica.Sorriso", "ig-pending:clinica.sorriso")).toBe(true);
      expect(isSameJid("ig:17841400123456789", "ig:17841400123456789")).toBe(true);
    });

    it("channel.ts ramifica instagram_official sem jamais tocar Evolution V2/GO", async () => {
      hoisted.state.tables.channel_connections.push({
        id: "conn-ig-1",
        client_id: TENANT_A,
        instance_name: "ig_clinica",
        provider: "instagram_official",
        status: "open",
        agent_id: 1,
        provider_config: {
          ig_account_id: "17841400999",
          ig_username: "clinica_oficial",
          access_token: "IG_LONG_TOKEN_TEST",
          enabled: true,
        },
      });

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ message_id: "mid.ig.001", recipient_id: "1784140012345" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

      const textRes = await channel.sendMessage("ig:1784140012345", "Olá, tudo bem?", "ig_clinica", {
        skipWindowCheck: true,
      });
      expect(textRes.ok).toBe(true);
      expect(textRes.messageId).toBe("mid.ig.001");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0])).toContain("graph.instagram.com/v22.0/me/messages");

      // PDF e áudio são bloqueados amigavelmente no Instagram sem chamar Evolution
      const pdfRes = await channel.sendMedia(
        "ig:1784140012345",
        "Proposta",
        { type: "document", mediaUrl: "https://cdn.example.com/proposta.pdf" },
        "ig_clinica",
      );
      expect(pdfRes.ok).toBe(false);
      expect(pdfRes.error).toMatch(/PDF|documento/i);

      const pttRes = await channel.sendWhatsAppAudio(
        "ig:1784140012345",
        { base64: "AAAA", mimetype: "audio/ogg" },
        "ig_clinica",
      );
      expect(pttRes.ok).toBe(false);

      expect(await channel.sendPresence("ig:1784140012345", "composing", "ig_clinica")).toBe(false);
      expect(await channel.markAsRead([{ remoteJid: "ig:1784140012345", id: "mid.1" }], "ig_clinica")).toBe(false);
      expect(await channel.sendReaction("ig:1784140012345", "mid.1", "❤️", "ig_clinica")).toBe(false);
      expect(await channel.checkWhatsAppNumbers(["5511999998888"], "ig_clinica")).toEqual({});
      expect(await channel.checkNumbersDetailed(["5511999998888"], "ig_clinica")).toEqual({});

      const st = await channel.getStatus("ig_clinica");
      expect(st.state).toBe("open");

      // ZERO chamadas a Evolution V2 ou GO!
      expect(hoisted.state.evolutionV2Calls).toEqual([]);
      expect(hoisted.state.evolutionGoCalls).toEqual([]);
    });

    it("isolamento WHATSAPP_PROVIDERS: __auto_pool__, hotswap e warmup blindados contra contas IG", async () => {
      expect(WHATSAPP_PROVIDERS).toEqual(["evolution", "evolution_go", "whatsapp_cloud"]);
      expect(isInstagramProvider("instagram_official")).toBe(true);
      expect(isInstagramProvider("instagram_browser")).toBe(true);
      expect(isWhatsAppProvider("instagram_official")).toBe(false);
      expect(getChannelFamily("instagram_official")).toBe("instagram");
      expect(getChannelFamily("evolution")).toBe("whatsapp");

      // Tenant com APENAS conexão Instagram → __auto_pool__ WhatsApp deve bloquear!
      hoisted.state.tables.channel_connections.push({
        id: "conn-ig-only",
        client_id: TENANT_A,
        instance_name: "ig_only_shop",
        provider: "instagram_official",
        status: "open",
        agent_id: 1,
      });

      const poolAccess = await validateCampaignInstanceAccess(TENANT_A, "__auto_pool__");
      expect(poolAccess.ok).toBe(false);
      if (!poolAccess.ok) {
        expect(poolAccess.status).toBe(400);
      }

      // Hotswap cruzado WA ↔ IG é bloqueado com HTTP 400
      hoisted.state.tables.channel_connections.push({
        id: "conn-wa-1",
        client_id: TENANT_A,
        instance_name: "wa_chip_1",
        provider: "evolution",
        status: "open",
        agent_id: 1,
      });
      const crossSwap = await hotswapBannedInstance({
        clientId: TENANT_A,
        oldInstanceName: "wa_chip_1",
        newInstanceName: "ig_only_shop",
      });
      expect(crossSwap.ok).toBe(false);
      expect(crossSwap.status).toBe(400);

      // Warmup firewall faz early-return sem interceptar conversa IG
      const fw = await detectWarmupPeerTraffic({
        clientId: TENANT_A,
        instanceName: "ig_only_shop",
        remoteJid: "ig:17841400123456789",
      });
      expect(fw.blocked).toBe(false);
    });

    it("bind_instance preserva WA + IG no mesmo agente e autoLinkAgentOnConnect não cria 'Agente 2'", async () => {
      hoisted.state.tables.agent_settings.push({
        id: 1,
        client_id: TENANT_A,
        name: "Sarah SDR",
        is_active: true,
        options: {},
      });
      hoisted.state.tables.channel_connections.push(
        {
          id: "c-wa",
          client_id: TENANT_A,
          instance_name: "wa_principal",
          provider: "evolution",
          status: "open",
          agent_id: 1,
        },
        {
          id: "c-ig",
          client_id: TENANT_A,
          instance_name: "ig_principal",
          provider: "instagram_official",
          status: "open",
          agent_id: null,
        },
      );

      // autoLinkAgentOnConnect vincula IG ao Agente #1 (mesmo já tendo WA #1!) sem criar "Agente 2"
      const autoRes = await autoLinkAgentOnConnect("ig_principal");
      expect(autoRes.ok).toBe(true);
      expect(autoRes.action).toBe("linked");
      expect(autoRes.agentId).toBe(1);
      expect(hoisted.state.tables.agent_settings).toHaveLength(1);

      // POST /api/agent/settings bind_instance mantém ambos vinculados simultaneamente
      const bindReq = new NextRequest("http://localhost/api/agent/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "bind_instance",
          agent_id: 1,
          instance_name: "ig_principal",
          force: true,
        }),
      });
      const bindRes = await agentSettingsRoute.POST(bindReq);
      expect(bindRes.status).toBe(200);

      const waRow = hoisted.state.tables.channel_connections.find((c) => c.instance_name === "wa_principal");
      const igRow = hoisted.state.tables.channel_connections.find((c) => c.instance_name === "ig_principal");
      expect(waRow?.agent_id).toBe(1);
      expect(igRow?.agent_id).toBe(1);

      // GET /api/agent/settings?include_boot=1 NÃO vaza contas IG no dropdown de instâncias WhatsApp!
      const bootReq = new NextRequest("http://localhost/api/agent/settings?include_boot=1");
      const bootRes = await agentSettingsRoute.GET(bootReq);
      const bootJson = (await bootRes.json()) as { instances: string[]; vinculoInstance: string };
      expect(bootJson.instances).toContain("wa_principal");
      expect(bootJson.instances).not.toContain("ig_principal");
      expect(bootJson.vinculoInstance).toBe("wa_principal");
    });

    it("notifyOwnerPreviewAccepted em conversa IG resolve chip WA open (e bloqueia se não houver chip WA)", async () => {
      hoisted.state.tables.channel_connections.push({
        id: "c-ig",
        client_id: TENANT_A,
        instance_name: "ig_sarah",
        provider: "instagram_official",
        status: "open",
        agent_id: 1,
      });

      // Sem chip WA -> falha controlada com motivo claro (jamais tenta mandar @s.whatsapp.net via IG)
      const noWa = await notifyOwnerPreviewAccepted({
        clientId: TENANT_A,
        remoteJid: "ig:17841400999888",
        companyName: "Clínica Sorriso",
        instanceName: "ig_sarah",
        ownerPhone: "5511999990000",
      });
      expect(noWa.notified).toBe(false);
      expect(noWa.reason).toBe("no_whatsapp_connection_for_handoff");

      // Adiciona chip WA open -> resolve explicitamente wa_handoff_chip
      hoisted.state.tables.channel_connections.push({
        id: "c-wa-open",
        client_id: TENANT_A,
        instance_name: "wa_handoff_chip",
        provider: "evolution",
        status: "open",
        agent_id: 1,
      });

      const sendSpy = vi.spyOn(channel, "sendMessage").mockResolvedValue({ ok: true, messageId: "wa-alert-1" });
      const withWa = await notifyOwnerPreviewAccepted({
        clientId: TENANT_A,
        remoteJid: "ig:17841400999888",
        companyName: "Clínica Sorriso",
        instanceName: "ig_sarah",
        ownerPhone: "5511999990000",
      });
      expect(withWa.notified).toBe(true);
      expect(withWa.viaInstance).toBe("wa_handoff_chip");
      expect(withWa.ownerJid).toBe("5511999990000@s.whatsapp.net");
      expect(sendSpy).toHaveBeenCalledWith(
        "5511999990000@s.whatsapp.net",
        expect.stringContaining("Instagram"),
        "wa_handoff_chip",
      );
    });

    it("buildAgentPromptBundle injeta <channel_context> apenas em turnContextBlock preservando promptMaster byte-idêntico", () => {
      const baseParams = {
        agentConfig: {
          name: "Sarah",
          role: "Consultora Comercial",
          personality: "Natural e cordial",
          tone: "Direto",
        },
        processedMainPrompt: "Ajude empresas locais a terem um site de alta conversão.",
        knowledgeTopics: [{ title: "Portfólio" }],
        manuallyInsertedKbTitles: new Set<string>(),
        hasCatalogOrPhotoKb: false,
        calendarEnabled: false,
        calendarDuration: 30,
        calendarOptionalFields: {},
        leadContextBlock: "Empresa: Clínica Sorriso",
        promptVariablesLines: ["nome_empresa: Clínica Sorriso"],
        funilInstrucao: "",
        capturedVariablesPrompt: "",
      };

      const waBundle = buildAgentPromptBundle({
        ...baseParams,
        channelContext: { channel: "whatsapp" },
      });
      const igBundle = buildAgentPromptBundle({
        ...baseParams,
        channelContext: {
          channel: "instagram",
          bridgeToWhatsapp: true,
          bridgeWhatsappPhone: "5511988887777",
          leadHasPhone: true,
          leadPhoneDisplay: "(11) 97777-6666",
        },
      });

      // Prompt Cache 100% preservado!
      expect(igBundle.promptMaster).toBe(waBundle.promptMaster);
      expect(waBundle.turnContextBlock).not.toContain("<channel_context>");
      expect(igBundle.turnContextBlock).toContain("<channel_context>");
      expect(igBundle.turnContextBlock).toContain("Instagram Direct");
      expect(igBundle.turnContextBlock).toContain("https://wa.me/5511988887777");
      expect(igBundle.turnContextBlock).toContain("RESPOSTA SEMPRE EM TEXTO");
    });
  });

  // ==========================================================================
  // CAMADA 2 — Segurança Webhook Meta (`/api/webhooks/instagram`)
  // ==========================================================================
  describe("Camada 2 — Segurança Webhook Meta (/api/webhooks/instagram)", () => {
    const META_SECRET = "meta_super_secret_webhook_2026";
    const VERIFY_TOKEN = "ig_verify_token_qa_2026";
    const IG_ACCOUNT_ID = "17841400888777666";

    function seedIgTenantConnection(opts?: { commentKeywords?: string[]; enabled?: boolean }) {
      hoisted.state.tables.agent_settings.push({
        id: 10,
        client_id: TENANT_A,
        name: "Sarah IG",
        is_active: true,
        options: {
          channel_settings: {
            whatsapp_enabled: true,
            instagram_enabled: true,
            instagram_audio_transcription: true,
            instagram_comment_to_dm: true,
            instagram_comment_keywords: opts?.commentKeywords ?? ["quero", "site", "previa"],
            instagram_comment_reply_text: "Oi! Vi seu comentário e te chamei no Direct!",
          },
        },
      });
      hoisted.state.tables.channel_connections.push({
        id: "ig-conn-10",
        client_id: TENANT_A,
        instance_name: "ig_agencia",
        provider: "instagram_official",
        status: "open",
        agent_id: 10,
        provider_config: {
          ig_account_id: IG_ACCOUNT_ID,
          ig_username: "agencia_oficial",
          access_token: "IG_ACCESS_TOKEN_10",
          verify_token: VERIFY_TOKEN,
          meta_app_secret: META_SECRET,
          enabled: opts?.enabled ?? true,
        },
      });
    }

    it("GET handshake valida hub.verify_token com timingSafeEqual (200 text/plain vs 403)", async () => {
      seedIgTenantConnection();

      // Unitário
      expect(
        verifyInstagramWebhookHandshake({
          mode: "subscribe",
          verifyToken: VERIFY_TOKEN,
          challenge: "challenge_987654",
          expectedVerifyToken: VERIFY_TOKEN,
        }),
      ).toEqual({ ok: true, challenge: "challenge_987654" });

      // Rota GET válida
      const okReq = new NextRequest(
        `http://localhost/api/webhooks/instagram?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=ch_ok_123`,
      );
      const okRes = await igWebhookRoute.GET(okReq);
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("content-type")).toContain("text/plain");
      expect(await okRes.text()).toBe("ch_ok_123");

      // Rota GET inválida -> 403
      const badReq = new NextRequest(
        "http://localhost/api/webhooks/instagram?hub.mode=subscribe&hub.verify_token=wrong_token&hub.challenge=ch_bad",
      );
      const badRes = await igWebhookRoute.GET(badReq);
      expect(badRes.status).toBe(403);
    });

    it("POST valida X-Hub-Signature-256 sobre raw bytes (200 válida, 401 inválida, 401 ausente)", async () => {
      seedIgTenantConnection();

      const payloadObj = {
        object: "instagram",
        entry: [
          {
            id: IG_ACCOUNT_ID,
            time: Date.now(),
            messaging: [
              {
                sender: { id: "90011223344" },
                recipient: { id: IG_ACCOUNT_ID },
                timestamp: Date.now(),
                message: { mid: "mid.sig.001", text: "Oi, tenho interesse!" },
              },
            ],
          },
        ],
      };
      const rawBody = JSON.stringify(payloadObj);

      // Assinatura unitária
      const validSig = signMetaWebhookBody(rawBody, META_SECRET);
      expect(
        verifyInstagramWebhookSignature({
          rawBody,
          signatureHeader: validSig,
          appSecret: META_SECRET,
        }).ok,
      ).toBe(true);

      // Ausente -> 401
      const missingRes = await igWebhookRoute.POST(
        new NextRequest("http://localhost/api/webhooks/instagram", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: rawBody,
        }),
      );
      expect(missingRes.status).toBe(401);

      // Inválida -> 401
      const invalidRes = await igWebhookRoute.POST(
        new NextRequest("http://localhost/api/webhooks/instagram", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hub-signature-256": signMetaWebhookBody(rawBody, "wrong_secret"),
          },
          body: rawBody,
        }),
      );
      expect(invalidRes.status).toBe(401);

      // Válida -> 200 e dispara IA
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ id: "90011223344", username: "lead_sig", name: "Lead Sig" }), {
          status: 200,
        }),
      );
      const okRes = await igWebhookRoute.POST(
        new NextRequest("http://localhost/api/webhooks/instagram", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hub-signature-256": validSig,
          },
          body: rawBody,
        }),
      );
      expect(okRes.status).toBe(200);
      expect(hoisted.state.aiDispatchCalls).toHaveLength(1);
      expect(hoisted.state.aiDispatchCalls[0].remoteJid).toBe("ig:90011223344");
    });

    it("filtra is_echo / is_self sem disparar IA e deduplica mid de forma idempotente", async () => {
      seedIgTenantConnection();
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ id: "900555666", username: "echo_peer", name: "Peer" }), { status: 200 }),
      );

      // 1) Echo / is_self -> grava em chats_dashboard (is_from_me: true), 0 chamadas à IA
      const echoBody = JSON.stringify({
        object: "instagram",
        entry: [
          {
            id: IG_ACCOUNT_ID,
            time: Date.now(),
            messaging: [
              {
                sender: { id: IG_ACCOUNT_ID },
                recipient: { id: "900555666" },
                timestamp: Date.now(),
                message: { mid: "mid.echo.1", text: "Enviado do celular", is_echo: true, is_self: true },
              },
            ],
          },
        ],
      });
      const echoRes = await igWebhookRoute.POST(
        new NextRequest("http://localhost/api/webhooks/instagram", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hub-signature-256": signMetaWebhookBody(echoBody, META_SECRET),
          },
          body: echoBody,
        }),
      );
      expect(echoRes.status).toBe(200);
      expect(hoisted.state.aiDispatchCalls).toHaveLength(0);
      expect(hoisted.state.tables.chats_dashboard).toHaveLength(1);
      expect(hoisted.state.tables.chats_dashboard[0].is_from_me).toBe(true);

      // 2) Dedup idempotente por mid -> enviar 2x a mesma DM dispara IA só 1x e salva só 1 row
      const dmBody = JSON.stringify({
        object: "instagram",
        entry: [
          {
            id: IG_ACCOUNT_ID,
            time: Date.now(),
            messaging: [
              {
                sender: { id: "900555666" },
                recipient: { id: IG_ACCOUNT_ID },
                timestamp: Date.now(),
                message: { mid: "mid.dedup.99", text: "Quero saber mais" },
              },
            ],
          },
        ],
      });
      const sig = signMetaWebhookBody(dmBody, META_SECRET);
      await igWebhookRoute.POST(
        new NextRequest("http://localhost/api/webhooks/instagram", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-hub-signature-256": sig },
          body: dmBody,
        }),
      );
      await igWebhookRoute.POST(
        new NextRequest("http://localhost/api/webhooks/instagram", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-hub-signature-256": sig },
          body: dmBody,
        }),
      );
      const dmRows = hoisted.state.tables.chats_dashboard.filter((r) => r.message_id === "mid.dedup.99");
      expect(dmRows).toHaveLength(1);
      expect(hoisted.state.aiDispatchCalls).toHaveLength(1);
    });

    it("reconcilia ig-pending:<handle> -> ig:<igsid>, Story Reply e atualiza janela 24h", async () => {
      seedIgTenantConnection();

      // Pré-estado: 1ª DM enviada pela Fila 1-Clique criando ig-pending:clinica.sorriso
      hoisted.state.tables.contacts.push({
        id: "contact-pending-1",
        client_id: TENANT_A,
        remote_jid: "ig-pending:clinica.sorriso",
        phone_number: null,
        push_name: "Clínica Sorriso (@clinica.sorriso)",
      });
      hoisted.state.tables.chats_dashboard.push({
        id: "dash-1click-1",
        client_id: TENANT_A,
        instance_name: "ig_agencia",
        message_id: "ig_1click:q1",
        remote_jid: "ig-pending:clinica.sorriso",
        sender_type: "human",
        is_from_me: true,
        content: "Oi! Vi a Clínica Sorriso no Google...",
      });
      hoisted.state.tables.leads_extraidos.push({
        id: 77,
        client_id: TENANT_A,
        nome_negocio: "Clínica Sorriso",
        remoteJid: "5511988881111@s.whatsapp.net", // WA existente NÃO pode ser sobrescrito!
        instagram: "https://www.instagram.com/clinica.sorriso/",
      });
      hoisted.state.tables.instagram_dm_queue.push({
        id: "q1",
        client_id: TENANT_A,
        lead_id: 77,
        ig_username: "clinica.sorriso",
        copy_text: "Oi!",
        archetype: "google_praise",
        status: "sent",
      });

      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "17841400777666555",
            username: "clinica.sorriso",
            name: "Clínica Sorriso",
          }),
          { status: 200 },
        ),
      );

      const eventTs = Date.now();
      const storyReplyBody = JSON.stringify({
        object: "instagram",
        entry: [
          {
            id: IG_ACCOUNT_ID,
            time: eventTs,
            messaging: [
              {
                sender: { id: "17841400777666555" },
                recipient: { id: IG_ACCOUNT_ID },
                timestamp: eventTs,
                message: {
                  mid: "mid.story.reply.1",
                  text: "Vi seu story, tenho interesse na prévia!",
                  reply_to: {
                    story: {
                      id: "story_123",
                      url: "https://scontent.cdninstagram.com/story.jpg",
                    },
                  },
                },
              },
            ],
          },
        ],
      });

      const res = await igWebhookRoute.POST(
        new NextRequest("http://localhost/api/webhooks/instagram", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hub-signature-256": signMetaWebhookBody(storyReplyBody, META_SECRET),
          },
          body: storyReplyBody,
        }),
      );
      expect(res.status).toBe(200);

      // Contato migrado de ig-pending -> ig:<igsid> mantendo phone_number: null
      const contact = hoisted.state.tables.contacts.find((c) => c.id === "contact-pending-1");
      expect(contact?.remote_jid).toBe("ig:17841400777666555");
      expect(contact?.phone_number).toBeNull();

      // Mensagem anterior da Fila 1-Clique migrada para o mesmo remote_jid
      const firstDm = hoisted.state.tables.chats_dashboard.find((m) => m.id === "dash-1click-1");
      expect(firstDm?.remote_jid).toBe("ig:17841400777666555");

      // Lead preservou remoteJid WhatsApp e ganhou ig_scoped_id
      const lead = hoisted.state.tables.leads_extraidos.find((l) => l.id === 77);
      expect(lead?.remoteJid).toBe("5511988881111@s.whatsapp.net");
      expect(lead?.ig_scoped_id).toBe("17841400777666555");

      // Item da fila marcado como replied
      const queueItem = hoisted.state.tables.instagram_dm_queue.find((q) => q.id === "q1");
      expect(queueItem?.status).toBe("replied");

      // Mensagem marcada com [Respondeu ao Story] + janela 24h atualizada na sessão
      const storyMsg = hoisted.state.tables.chats_dashboard.find((m) => m.message_id === "mid.story.reply.1");
      expect(String(storyMsg?.content)).toContain("[Respondeu ao Story]");

      const sess = hoisted.state.tables.sessions[0];
      expect(sess?.ig_window_expires_at).toBeTruthy();
      const expMs = Date.parse(String(sess?.ig_window_expires_at));
      expect(expMs).toBeGreaterThan(eventTs + 23 * 3600_000);
    });

    it("faz split automático >950 chars em sendInstagramTextMessage e executa Comment-to-DM com dedup comment_id", async () => {
      seedIgTenantConnection({ commentKeywords: ["quero", "site"] });

      // 1) Split automático >950 chars
      const longText = Array.from({ length: 45 }, (_, i) => `Parágrafo ${i + 1}: oferta especial de site moderno.`).join("\n\n");
      expect(longText.length).toBeGreaterThan(1500);
      const chunks = splitInstagramMessageText(longText);
      expect(chunks.length).toBeGreaterThanOrEqual(2);
      for (const c of chunks) {
        expect(c.length).toBeLessThanOrEqual(INSTAGRAM_MAX_TEXT_LENGTH);
      }

      const sentTexts: string[] = [];
      const mockFetch = vi.fn<typeof fetch>(async (_url, init) => {
        const parsed = JSON.parse(String(init?.body || "{}")) as { message?: { text?: string } };
        if (parsed.message?.text) sentTexts.push(parsed.message.text);
        return new Response(JSON.stringify({ message_id: `mid.chunk.${sentTexts.length}` }), { status: 200 });
      });

      const splitRes = await sendInstagramTextMessage(
        { ig_account_id: IG_ACCOUNT_ID, access_token: "IG_TOK", enabled: true },
        "ig:17841400999",
        longText,
        { skipWindowCheck: true, fetchImpl: mockFetch },
      );
      expect(splitRes.ok).toBe(true);
      expect(sentTexts).toHaveLength(chunks.length);
      expect(sentTexts.every((t) => t.length <= 950)).toBe(true);

      // 2) Comment-to-DM (Private Reply) por keyword + dedup por comment_id
      const privateReplyCalls: Array<Record<string, unknown>> = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        const parsed = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        privateReplyCalls.push(parsed);
        return new Response(JSON.stringify({ message_id: "mid.pr.1" }), { status: 200 });
      });

      const makeCommentPayload = (commentId: string, text: string) =>
        JSON.stringify({
          object: "instagram",
          entry: [
            {
              id: IG_ACCOUNT_ID,
              time: Date.now(),
              changes: [
                {
                  field: "comments",
                  value: {
                    id: commentId,
                    text,
                    from: { id: "17841400555444", username: "curioso_ig" },
                    media: { id: "media_1" },
                  },
                },
              ],
            },
          ],
        });

      // Sem keyword -> não envia
      const noMatchBody = makeCommentPayload("comment_no_match", "Muito legal o post!");
      await igWebhookRoute.POST(
        new NextRequest("http://localhost/api/webhooks/instagram", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-hub-signature-256": signMetaWebhookBody(noMatchBody, META_SECRET),
          },
          body: noMatchBody,
        }),
      );
      expect(privateReplyCalls).toHaveLength(0);

      // Com keyword -> envia 1 Private Reply; repetir mesmo comment_id -> dedup (continua 1)
      const matchBody = makeCommentPayload("comment_match_1", "Eu QUERO um site assim!");
      const matchSig = signMetaWebhookBody(matchBody, META_SECRET);
      for (let i = 0; i < 2; i++) {
        await igWebhookRoute.POST(
          new NextRequest("http://localhost/api/webhooks/instagram", {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-hub-signature-256": matchSig },
            body: matchBody,
          }),
        );
      }
      expect(privateReplyCalls).toHaveLength(1);
      expect(privateReplyCalls[0]).toMatchObject({
        recipient: { comment_id: "comment_match_1" },
      });
    });
  });

  // ==========================================================================
  // CAMADA 3 — Anti-SSRF Áudio IG & Whisper (R$ 0)
  // ==========================================================================
  describe("Camada 3 — Anti-SSRF Áudio IG & Whisper (R$ 0)", () => {
    it("allowlist estrita aceita apenas CDN Meta HTTPS sem Authorization e bloqueia SSRF/redirects/tamanho/timeout", async () => {
      // Allowlist positiva
      expect(isAllowedInstagramCdnUrl("https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123")).toBe(true);
      expect(isAllowedInstagramCdnUrl("https://scontent.cdninstagram.com/v/t51.2885-15/audio.mp4")).toBe(true);
      expect(isAllowedInstagramCdnUrl("https://video-gru2-1.xx.fbcdn.net/v/audio.aac")).toBe(true);

      // Allowlist negativa (SSRF / HTTP / IPs privados / metadata / userinfo / porta custom / domínio falso)
      expect(isAllowedInstagramCdnUrl("http://lookaside.fbsbx.com/a.mp4")).toBe(false);
      expect(isAllowedInstagramCdnUrl("https://127.0.0.1/audio.mp4")).toBe(false);
      expect(isAllowedInstagramCdnUrl("https://169.254.169.254/latest/meta-data/")).toBe(false);
      expect(isAllowedInstagramCdnUrl("https://[::1]/audio.mp4")).toBe(false);
      expect(isAllowedInstagramCdnUrl("https://evil-cdninstagram.com/a.mp4")).toBe(false);
      expect(isAllowedInstagramCdnUrl("https://user:pass@lookaside.fbsbx.com/a.mp4")).toBe(false);
      expect(isAllowedInstagramCdnUrl("https://lookaside.fbsbx.com:8443/a.mp4")).toBe(false);

      // Download válido sem Authorization: Bearer
      let capturedHeaders: HeadersInit | undefined;
      const okAudioBytes = Buffer.from("FAKE_MP4_AUDIO_CONTENT");
      const okRes = await downloadInstagramMediaSafe(
        "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=999",
        {
          resolveUrlImpl: async (u) => ({ ok: true, url: new URL(u) }),
          fetchImpl: async (_url, init) => {
            capturedHeaders = init?.headers;
            return new Response(okAudioBytes, {
              status: 200,
              headers: { "content-type": "audio/mp4" },
            });
          },
        },
      );
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.mimetype).toBe("audio/mp4");
        expect(okRes.sizeBytes).toBe(okAudioBytes.byteLength);
      }
      const headerRecord = new Headers(capturedHeaders);
      expect(headerRecord.get("authorization")).toBeNull();

      // Bloqueio direto de host privado/metadata
      const metaRes = await downloadInstagramMediaSafe("https://169.254.169.254/latest/meta-data/");
      expect(metaRes.ok).toBe(false);
      if (!metaRes.ok) expect(metaRes.reason).toBe("blocked_host");

      // Bloqueio DNS resolvendo para IP privado
      const dnsPrivateRes = await downloadInstagramMediaSafe(
        "https://scontent.cdninstagram.com/rebind.mp4",
        {
          resolveUrlImpl: async () => ({ ok: false, reason: "private_ip" }),
        },
      );
      expect(dnsPrivateRes.ok).toBe(false);
      if (!dnsPrivateRes.ok) expect(dnsPrivateRes.reason).toBe("ssrf_blocked");

      // Redirect para host privado é bloqueado no hop seguinte
      const redirectPrivateRes = await downloadInstagramMediaSafe(
        "https://lookaside.fbsbx.com/redirect-hop",
        {
          resolveUrlImpl: async (u) => ({ ok: true, url: new URL(u) }),
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: "http://127.0.0.1:8080/internal-secret" },
            }),
        },
      );
      expect(redirectPrivateRes.ok).toBe(false);
      if (!redirectPrivateRes.ok) expect(redirectPrivateRes.reason).toBe("blocked_host");

      // Bloqueio >15 MB
      const tooLargeRes = await downloadInstagramMediaSafe(
        "https://scontent.cdninstagram.com/huge.mp4",
        {
          resolveUrlImpl: async (u) => ({ ok: true, url: new URL(u) }),
          fetchImpl: async () =>
            new Response(new Uint8Array(64), {
              status: 200,
              headers: {
                "content-type": "audio/mp4",
                "content-length": String(16 * 1024 * 1024),
              },
            }),
        },
      );
      expect(tooLargeRes.ok).toBe(false);
      if (!tooLargeRes.ok) expect(tooLargeRes.reason).toBe("too_large");

      // Timeout
      const timeoutRes = await downloadInstagramMediaSafe(
        "https://scontent.cdninstagram.com/slow.mp4",
        {
          timeoutMs: 1000,
          resolveUrlImpl: async (u) => ({ ok: true, url: new URL(u) }),
          fetchImpl: async () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            throw err;
          },
        },
      );
      expect(timeoutRes.ok).toBe(false);
      if (!timeoutRes.ok) expect(timeoutRes.reason).toBe("timeout");
    });

    it("resolveAudioExtensionFromMime mapeia audio/mp4 -> .mp4 e audio/aac -> .aac, e PTT é bloqueado no IG", async () => {
      expect(resolveAudioExtensionFromMime("audio/mp4")).toBe(".mp4");
      expect(resolveAudioExtensionFromMime("video/mp4")).toBe(".mp4");
      expect(resolveAudioExtensionFromMime("audio/aac")).toBe(".aac");
      expect(resolveAudioExtensionFromMime("audio/m4a")).toBe(".m4a");
      expect(resolveAudioExtensionFromMime("audio/ogg; codecs=opus")).toBe(".ogg");

      // Delivery helper em channelFamily === "instagram" bloqueia envio de áudio PTT
      const delivery = createWhatsAppDeliveryHelpers({
        supabase: hoisted.supabaseAdminMock as unknown as Parameters<typeof createWhatsAppDeliveryHelpers>[0]["supabase"],
        clientId: TENANT_A,
        instanceName: "ig_agencia",
        channelFamily: "instagram",
        remoteJid: "ig:17841400999",
        sessionId: "sess-ig-1",
        isTestMode: false,
        sessionBotStatus: "bot_active",
        typingDelayConfig: { mode: "fixed", fixedSeconds: 1, minSeconds: 1, maxSeconds: 2 },
        sessionRecord: { id: "sess-ig-1", bot_status: "bot_active" },
        agentConfig: { id: 10 },
      });

      const pttBlocked = await delivery.sendAndPersistAudioPtt("Olá em voz!");
      expect(pttBlocked).toBeNull();

      // Verifica estaticamente que agent/process/route.ts bloqueia explicitMirrorAudioPtt no canal IG
      const agentProcessSrc = readFileSync(resolve("src/app/api/agent/process/route.ts"), "utf8");
      expect(agentProcessSrc).toMatch(/explicitMirrorAudioPtt\s*=\s*agentConfig\?\.options\?\.mirror_audio_ptt\s*===\s*true\s*&&\s*!isInstagramChannel/);
    });
  });

  // ==========================================================================
  // CAMADA 4 — Descoberta `@` (5 Camadas + Score), Copys Sarah v3, Fila DM 1-Clique & Browser Worker
  // ==========================================================================
  describe("Camada 4 — Descoberta @, Copys Sarah v3, Fila DM 1-Clique & Browser Worker", () => {
    it("computeInstagramMatchConfidence pontua sinais positivos e aplica penalidades anti-falso positivo", () => {
      const strongScore = computeInstagramMatchConfidence({
        handle: "clinicasorriso_sp",
        companyName: "Clínica Sorriso Odontologia",
        source: "maps",
        city: "São Paulo",
        state: "SP",
        phone: "(11) 98765-4321",
        category: "Clínica Odontológica",
        snippet: "Clínica Odontológica em São Paulo - SP. Agende pelo WhatsApp (11) 98765-4321",
      });
      expect(strongScore).toBeGreaterThanOrEqual(85);

      // Penalidade cidade divergente (-40) + perfil pessoal (-30)
      const divergentScore = computeInstagramMatchConfidence({
        handle: "maria_pessoal",
        companyName: "Clínica Sorriso",
        source: "web",
        city: "Curitiba",
        state: "PR",
        snippet: "Blog pessoal em Salvador / BA - vida pessoal",
      });
      expect(divergentScore).toBeLessThan(50);

      // Penalidade handle repetido em >= 3 empresas (-25)
      const repeatedSingle = computeInstagramMatchConfidence({
        handle: "clinicasorriso",
        companyName: "Clínica Sorriso",
        source: "site",
        handleOccurrences: 1,
      });
      const repeatedMany = computeInstagramMatchConfidence({
        handle: "clinicasorriso",
        companyName: "Clínica Sorriso",
        source: "site",
        handleOccurrences: 4,
      });
      expect(repeatedMany).toBe(Math.max(0, repeatedSingle - 25));
    });

    it("discoverInstagramForLead aplica early-exit na Camada 1 (Maps), extrai agregador (Camada 2) e faz busca web (Camada 4)", async () => {
      // Early-exit Camada 1: não chama fetch nem webSearch
      const webSearchSpy = vi.fn(async () => []);
      const fetchSpy = vi.fn<typeof fetch>();
      const mapsRes = await discoverInstagramForLead({
        companyName: "Clínica Sorriso",
        city: "Curitiba",
        mapsInstagramLinks: ["https://www.instagram.com/clinicasorriso_curitiba/"],
        webSearchImpl: webSearchSpy,
        fetchImpl: fetchSpy,
      });
      expect(mapsRes.found).toBe(true);
      expect(mapsRes.source).toBe("maps");
      expect(mapsRes.handle).toBe("clinicasorriso_curitiba");
      expect(mapsRes.confidence).toBeGreaterThanOrEqual(75);
      expect(webSearchSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();

      // Cache TTL 30d: segunda chamada com mesmo companyName + city retorna do cache sem precisar dos links
      const cachedFirst = await discoverInstagramForLead({
        companyName: "Ótica Visão Cache",
        city: "Curitiba",
        mapsInstagramLinks: ["https://www.instagram.com/oticavisao_curitiba/"],
        enableWebSearch: false,
      });
      expect(cachedFirst.found).toBe(true);
      const cachedSecond = await discoverInstagramForLead({
        companyName: "Ótica Visão Cache",
        city: "Curitiba",
        enableWebSearch: false,
      });
      expect(cachedSecond).toEqual(cachedFirst);

      // Camada 2: Linktree (agregador) com link IG + wa.me
      const aggRes = await discoverInstagramForLead({
        companyName: "Barbearia Imperial",
        city: "Campinas",
        phone: "(19) 99988-7766",
        website: "https://linktr.ee/barbeariaimperial",
        fetchImpl: async () =>
          new Response(
            `<a href="https://instagram.com/barbearia.imperial">Insta</a><a href="https://wa.me/5519999887766">WhatsApp</a>`,
            { status: 200, headers: { "content-type": "text/html" } },
          ),
        webSearchImpl: webSearchSpy,
      });
      expect(aggRes.found).toBe(true);
      expect(aggRes.source).toBe("aggregator");
      expect(aggRes.handle).toBe("barbearia.imperial");
      expect(aggRes.confidence).toBeGreaterThanOrEqual(75);

      // Camada 4: Lead SEM site encontrado via webSearch gratuita
      const webRes = await discoverInstagramForLead({
        companyName: "Pizzaria Bella Massa",
        city: "Vitória",
        phone: "(27) 98877-6655",
        category: "Pizzaria",
        webSearchImpl: async () => [
          {
            title: "Pizzaria Bella Massa (@pizzariabellamassa) • Instagram",
            url: "https://www.instagram.com/pizzariabellamassa/",
            snippet: "A melhor pizzaria de Vitória ES. Pedidos: (27) 98877-6655",
          },
        ],
      });
      expect(webRes.found).toBe(true);
      expect(webRes.source).toBe("web");
      expect(webRes.handle).toBe("pizzariabellamassa");
      expect(webRes.confidence).toBeGreaterThanOrEqual(75);
    });

    it("generateSarahInstagramInviteCopy (4 arquétipos), validateInstagramInviteCopy e buildInstagramDmOpenUrl", () => {
      const archetypes: InstagramCopyArchetype[] = [
        "google_praise",
        "missing_google",
        "linktree_upgrade",
        "site_modernize",
      ];
      for (const arch of archetypes) {
        const gen = generateSarahInstagramInviteCopy({
          companyName: "Clínica Odonto Vida Ltda - Unidade Centro",
          archetype: arch,
          rating: 4.9,
          reviewsCount: 142,
          city: "Curitiba",
        });
        expect(gen.archetype).toBe(arch);
        const val = validateInstagramInviteCopy(gen.text);
        expect(val.ok).toBe(true);
        expect(val.blockingErrors).toEqual([]);
        expect(val.charCount).toBeLessThanOrEqual(240);
      }

      // Bloqueia URL/domínio e menção a "AI"
      const withUrl = validateInstagramInviteCopy("Oi! Veja nosso site em https://minhaagencia.com.br");
      expect(withUrl.ok).toBe(false);
      expect(withUrl.blockingErrors.some((e) => /links|domínios/i.test(e))).toBe(true);

      const withAi = validateInstagramInviteCopy("Oi! Sou um agente AI para ajudar sua clínica.");
      expect(withAi.ok).toBe(false);
      expect(withAi.blockingErrors.some((e) => /AI|robô/i.test(e))).toBe(true);

      // Alerta >240 chars (não bloqueia, mas emite warning)
      const longCopy = "Oi pessoal da clínica! ".repeat(14).trim();
      const longVal = validateInstagramInviteCopy(longCopy);
      expect(longVal.ok).toBe(true);
      expect(longVal.warnings.some((w) => /240/.test(w))).toBe(true);

      // URLs Desktop vs Mobile (Gotcha #4 Meta)
      expect(buildInstagramDmOpenUrl("@Clinica.Sorriso", "desktop")).toBe("https://www.instagram.com/clinica.sorriso/");
      expect(buildInstagramDmOpenUrl("@Clinica.Sorriso", "mobile")).toBe("https://ig.me/m/clinica.sorriso");
    });

    it("fluxo completo /api/instagram/dm-queue (enqueue -> mark_sent -> mark_replied -> mark_skipped) + Governor + ig-browser-worker", async () => {
      hoisted.state.tables.leads_extraidos.push(
        { id: 101, client_id: TENANT_A, nome_negocio: "Clínica Alpha", instagram: "@clinica.alpha", status: "novo" },
        { id: 102, client_id: TENANT_A, nome_negocio: "Clínica Beta", instagram: "@clinica.beta", status: "novo" },
      );

      // 1) Enqueue
      const enqRes = await igDmQueueRoute.POST(
        new NextRequest("http://localhost/api/instagram/dm-queue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "enqueue", leadIds: [101, 102] }),
        }),
      );
      expect(enqRes.status).toBe(200);
      const enqJson = (await enqRes.json()) as { ok: boolean; inserted: Array<{ id: string; ig_username: string }> };
      expect(enqJson.ok).toBe(true);
      expect(enqJson.inserted).toHaveLength(2);
      const item1Id = enqJson.inserted.find((i) => i.ig_username === "clinica.alpha")!.id;
      const item2Id = enqJson.inserted.find((i) => i.ig_username === "clinica.beta")!.id;

      // 2) mark_sent -> cria contato ig-pending:<handle> com phone_number: null + registra 1ª DM + move lead -> "1ª Msg Enviada"
      const sentRes = await igDmQueueRoute.POST(
        new NextRequest("http://localhost/api/instagram/dm-queue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "mark_sent", id: item1Id }),
        }),
      );
      expect(sentRes.status).toBe(200);
      const sentJson = (await sentRes.json()) as { ok: boolean; sessionJid: string };
      expect(sentJson.sessionJid).toBe("ig-pending:clinica.alpha");

      const createdContact = hoisted.state.tables.contacts.find((c) => c.remote_jid === "ig-pending:clinica.alpha");
      expect(createdContact).toBeTruthy();
      expect(createdContact?.phone_number).toBeNull();
      const lead101AfterSent = hoisted.state.tables.leads_extraidos.find((l) => l.id === 101);
      expect(lead101AfterSent?.status).toBe("1ª Msg Enviada");

      // 3) mark_replied (pré-App Review!) -> registra resposta manual e move lead para "Em Atendimento"
      const repRes = await igDmQueueRoute.POST(
        new NextRequest("http://localhost/api/instagram/dm-queue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "mark_replied",
            id: item1Id,
            reply_text: "Oi! Pode mandar a prévia sim!",
          }),
        }),
      );
      expect(repRes.status).toBe(200);
      expect(hoisted.state.tables.leads_extraidos.find((l) => l.id === 101)?.status).toBe("Em Atendimento");
      expect(
        hoisted.state.tables.chats_dashboard.some(
          (m) => m.remote_jid === "ig-pending:clinica.alpha" && m.sender_type === "customer",
        ),
      ).toBe(true);

      // 4) mark_skipped
      const skipRes = await igDmQueueRoute.POST(
        new NextRequest("http://localhost/api/instagram/dm-queue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "mark_skipped", id: item2Id, reason: "private_closed" }),
        }),
      );
      expect(skipRes.status).toBe(200);
      expect(hoisted.state.tables.instagram_dm_queue.find((q) => q.id === item2Id)?.status).toBe("skipped");

      // 5) Reputation Governor
      expect(evaluateInstagramGovernor({ accountAgeDays: 10, sentToday: 0, sentLastHour: 0 })).toMatchObject({
        allowed: false,
        reason: "account_too_new",
        dailyCap: 0,
      });
      expect(evaluateInstagramGovernor({ accountAgeDays: 45, sentToday: 5, sentLastHour: 2 })).toMatchObject({
        allowed: true,
        tier: "warm",
        dailyCap: 12,
        hourlyCap: 4,
      });
      expect(evaluateInstagramGovernor({ accountAgeDays: 120, sentToday: 25, sentLastHour: 1 })).toMatchObject({
        allowed: false,
        reason: "daily_cap_reached",
      });
      expect(evaluateInstagramGovernor({ accountAgeDays: 120, sentToday: 1, sentLastHour: 1, selfieBlocked: true })).toMatchObject({
        allowed: false,
        reason: "selfie_blocked",
      });

      // 6) services/ig-browser-worker bloqueia estritamente sem proxy residencial/4G BR
      const workerMod = (await import("../../../services/ig-browser-worker/src/session-manager.mjs")) as {
        validateDedicatedBrProxy: (proxyUrl?: string, proxyType?: string) => { ok: boolean; code?: string };
        sendFirstColdDm: (params: Record<string, unknown>) => Promise<{ statusCode: number; body: { ok: boolean; code?: string } }>;
      };

      expect(workerMod.validateDedicatedBrProxy("", "")).toMatchObject({ ok: false, code: "proxy_required" });
      expect(workerMod.validateDedicatedBrProxy("direct", "residential_br")).toMatchObject({ ok: false, code: "proxy_required" });
      expect(workerMod.validateDedicatedBrProxy("http://127.0.0.1:8080", "residential_br")).toMatchObject({ ok: false, code: "proxy_required" });
      expect(workerMod.validateDedicatedBrProxy("http://192.168.1.50:3128", "residential_br")).toMatchObject({ ok: false, code: "proxy_required" });
      expect(workerMod.validateDedicatedBrProxy("http://ec2.amazonaws.com:8000", "residential_br")).toMatchObject({ ok: false, code: "proxy_required" });
      expect(workerMod.validateDedicatedBrProxy("http://br-res.provider.net:9000", "datacenter")).toMatchObject({ ok: false, code: "proxy_required" });
      expect(workerMod.validateDedicatedBrProxy("http://user:pass@br-res.provider.net:9000", "residential_br")).toMatchObject({ ok: true });

      const blockedSend = await workerMod.sendFirstColdDm({
        accountId: "ig_sec_1",
        handle: "clinica.sorriso",
        message: "Oi pessoal da Clínica Sorriso!",
        proxyUrl: "",
      });
      expect(blockedSend.statusCode).toBe(400);
      expect(blockedSend.body.code).toBe("proxy_required");
    });
  });

  // ==========================================================================
  // CAMADA 5 — Follow-up Inteligente 24h (`Trava 9-IG`)
  // ==========================================================================
  describe("Camada 5 — Follow-up Inteligente 24h (Trava 9-IG)", () => {
    it("permite 1 toque suave em T+18h..20h dentro da janela e bloqueia após 23.5h com whatsappFallbackRecommended", () => {
      // Última mensagem do cliente: Terça 14:00 BRT (17:00Z). Expira Quarta 14:00 BRT (17:00Z).
      const customerInboundIso = "2026-12-01T17:00:00.000Z";
      const windowExpiresIso = "2026-12-02T17:00:00.000Z";
      const baseInput = {
        strategy: FELIPE_CONSULTIVE_FOLLOWUP_STRATEGY,
        remoteJid: "ig:17841400555666",
        channel: "instagram" as const,
        lastCustomerInboundAt: customerInboundIso,
        igWindowExpiresAt: windowExpiresIso,
        instagramFollowupBefore24h: true,
        instagramFollowupWaFallback: true,
        session: { bot_status: "bot_active" },
        lead: { status: "em_atendimento", opt_out: false, telefone: "5511988887777" },
        messages: [
          { sender_type: "customer", is_from_me: false, content: "Oi, gostei!", created_at: customerInboundIso },
          { sender_type: "ai", is_from_me: true, content: "Posso montar a prévia?", created_at: "2026-12-01T17:02:00.000Z" },
        ],
        attemptsSent: 0,
        lastFollowupSentAt: null,
        dailyInstanceCount: 0,
        dailyTenantCount: 0,
        chipHealth: { connected: true },
      };

      // 0) Em T+1h (antes de T+18h) -> reagenda para a janela ideal de toque suave (T+18h..20h)
      const resEarly = evaluateIntelligentFollowupLocks({
        ...baseInput,
        now: new Date("2026-12-01T18:00:00.000Z"),
      });
      expect(resEarly.allowed).toBe(false);
      expect(resEarly.action).toBe("reschedule");
      expect(resEarly.blockingLock?.code).toBe("ig_window_24h");

      // 1) Em T+19h (Quarta 09:00 BRT = 12:00Z, dentro do expediente e entre T+18h..20h) -> LIBERA 1 toque suave!
      const resSoftTouch = evaluateIntelligentFollowupLocks({
        ...baseInput,
        now: new Date("2026-12-02T12:00:00.000Z"),
      });
      expect(resSoftTouch.allowed).toBe(true);
      expect(resSoftTouch.checks.some((c) => c.code === "ig_window_24h" && c.passed)).toBe(true);

      // 2) Após 1 tentativa já enviada -> bloqueia (máx 1 toque na janela 24h) + sinaliza fallback WA
      const resSecondAttempt = evaluateIntelligentFollowupLocks({
        ...baseInput,
        attemptsSent: 1,
        now: new Date("2026-12-02T13:00:00.000Z"),
      });
      expect(resSecondAttempt.allowed).toBe(false);
      expect(resSecondAttempt.blockingLock?.code).toBe("ig_window_24h_max_attempts");
      expect(resSecondAttempt.whatsappFallbackRecommended).toBe(true);

      // 3) Após 23.5h (Quarta 13:35 BRT = 16:35Z, faltam 25 min para expirar) -> BLOQUEIA (ig_window_24h_expired) + fallback WA!
      const resAfter235h = evaluateIntelligentFollowupLocks({
        ...baseInput,
        now: new Date("2026-12-02T16:35:00.000Z"),
      });
      expect(resAfter235h.allowed).toBe(false);
      expect(resAfter235h.action).toBe("cancel");
      expect(resAfter235h.blockingLock?.code).toBe("ig_window_24h_expired");
      expect(resAfter235h.whatsappFallbackRecommended).toBe(true);

      // 4) Sem telefone cadastrado -> bloqueia mas NÃO recomenda fallback WA
      const resNoPhone = evaluateIntelligentFollowupLocks({
        ...baseInput,
        lead: { status: "em_atendimento", opt_out: false, telefone: null },
        now: new Date("2026-12-02T18:00:00.000Z"),
      });
      expect(resNoPhone.allowed).toBe(false);
      expect(resNoPhone.blockingLock?.code).toBe("ig_window_24h_expired");
      expect(resNoPhone.whatsappFallbackRecommended).toBeUndefined();
    });
  });

  // ==========================================================================
  // CAMADA 6 — Banco Real PGlite (`migrations/037_instagram_channel.sql`) & Multi-Tenant
  // ==========================================================================
  describe("Camada 6 — Banco Real PGlite (Migration 037) & Multi-Tenant", () => {
    let db: PGlite;
    const sql037 = readFileSync(resolve("migrations/037_instagram_channel.sql"), "utf8");

    beforeAll(async () => {
      db = new PGlite();
      // Schema mínimo realista compatível com 018/021/037 para provar todas as RPCs, índices, RLS e triggers
      await db.exec(`
        CREATE TABLE public.channel_connections (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          client_id uuid NOT NULL,
          instance_name text UNIQUE NOT NULL,
          provider text DEFAULT 'evolution',
          agent_id integer,
          status text DEFAULT 'open',
          provider_config jsonb DEFAULT '{}'::jsonb
        );
        CREATE TABLE public.agent_settings (
          id serial PRIMARY KEY,
          client_id uuid NOT NULL,
          name text NOT NULL,
          is_active boolean DEFAULT true,
          options jsonb DEFAULT '{}'::jsonb
        );
        CREATE TABLE public.contacts (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          client_id uuid NOT NULL,
          remote_jid text NOT NULL,
          phone_number text,
          UNIQUE (client_id, remote_jid)
        );
        CREATE TABLE public.sessions (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          client_id uuid NOT NULL,
          contact_id uuid NOT NULL REFERENCES public.contacts(id),
          agent_id integer,
          instance_name text NOT NULL,
          bot_status text NOT NULL DEFAULT 'bot_active',
          resume_at timestamptz,
          variables jsonb DEFAULT '{}'::jsonb
        );
        CREATE TABLE public.chats_dashboard (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          client_id uuid NOT NULL,
          instance_name text,
          remote_jid text NOT NULL,
          message_id text,
          is_from_me boolean DEFAULT false,
          content text,
          created_at timestamptz DEFAULT now()
        );
        CREATE TABLE public.leads_extraidos (
          id bigserial PRIMARY KEY,
          client_id uuid NOT NULL,
          nome_negocio text,
          "remoteJid" text,
          instagram text
        );
        CREATE TABLE public.campaigns (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          client_id uuid NOT NULL,
          name text
        );
        CREATE TABLE public.automations (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          client_id uuid NOT NULL,
          name text
        );
        CREATE TABLE public.app_settings (
          key text PRIMARY KEY,
          value text
        );
        CREATE TABLE public.ai_control (
          remote_jid text PRIMARY KEY,
          is_paused boolean DEFAULT false,
          paused_until timestamptz
        );
        CREATE TABLE public.agent_followups (
          id bigserial PRIMARY KEY,
          client_id text NOT NULL,
          agent_id integer NOT NULL,
          session_uuid uuid NOT NULL,
          remote_jid text NOT NULL,
          instance_name text NOT NULL,
          initial_sent_at timestamptz NOT NULL,
          contact_uuid uuid,
          lead_id bigint,
          status text NOT NULL DEFAULT 'pending',
          current_step integer NOT NULL DEFAULT 1,
          max_step integer NOT NULL DEFAULT 4,
          next_send_at timestamptz NOT NULL,
          claim_id uuid,
          lease_expires_at timestamptz,
          attempt_id uuid,
          send_started_at timestamptz,
          send_content text,
          prepared_next_delay_minutes integer,
          error_message text,
          updated_at timestamptz DEFAULT now()
        );
        CREATE UNIQUE INDEX idx_agent_followups_active_unique
          ON public.agent_followups (client_id, agent_id, remote_jid)
          WHERE status IN ('pending', 'processing', 'sending', 'ambiguous');
      `);

      // Aplica Migration 037 DUAS VEZES para provar idempotência 2x!
      await db.exec(sql037);
      await db.exec(sql037);
    }, 60_000);

    afterAll(async () => {
      await db?.close();
    });

    it("valida idempotência 2x, RPCs enqueue/prepare com ig:<digits> + janela 24h + WA intacto, dedup UNIQUE e RLS/imutabilidade client_id", async () => {
      const agentOpts = JSON.stringify({
        follow_up: {
          enabled: true,
          follow_up_1h_enabled: true,
          follow_up_1h_delay_minutes: 60,
          follow_up_1h_template: "Oi! Passando só pra confirmar.",
          follow_up_4h_delay_minutes: 240,
          follow_up_24h_delay_minutes: 1440,
          follow_up_48h_delay_minutes: 2880,
        },
      });

      const agRes = await db.query<{ id: number }>(
        `INSERT INTO public.agent_settings (client_id, name, is_active, options)
         VALUES ($1::uuid, 'Sarah SQL', true, $2::jsonb) RETURNING id`,
        [TENANT_A, agentOpts],
      );
      const agentId = agRes.rows[0].id;

      await db.query(
        `INSERT INTO public.channel_connections (client_id, instance_name, provider, agent_id, status)
         VALUES
           ($1::uuid, 'ig_sql_1', 'instagram_official', $2, 'open'),
           ($1::uuid, 'wa_sql_1', 'evolution', $2, 'open')`,
        [TENANT_A, agentId],
      );

      // 1) Contato & Sessão IG com janela ABERTA (+6h)
      const cIgOpen = (
        await db.query<{ id: string }>(
          `INSERT INTO public.contacts (client_id, remote_jid, channel)
           VALUES ($1::uuid, 'ig:17841400111222', 'instagram') RETURNING id`,
          [TENANT_A],
        )
      ).rows[0].id;
      const sIgOpen = (
        await db.query<{ id: string }>(
          `INSERT INTO public.sessions (client_id, contact_id, agent_id, instance_name, channel, ig_window_expires_at)
           VALUES ($1::uuid, $2::uuid, $3, 'ig_sql_1', 'instagram', now() + interval '6 hours') RETURNING id`,
          [TENANT_A, cIgOpen, agentId],
        )
      ).rows[0].id;

      const enqIg = await db.query<{ res: { id: number } }>(
        `SELECT public.enqueue_agent_followup($1::uuid, $2, $3::uuid, 'ig:17841400111222', 'ig_sql_1', now() - interval '1 hour', $4::uuid, NULL) AS res`,
        [TENANT_A, agentId, sIgOpen, cIgOpen],
      );
      const fIgId = enqIg.rows[0].res.id;
      expect(fIgId).toBeGreaterThan(0);

      const claim1 = crypto.randomUUID();
      const attempt1 = crypto.randomUUID();
      await db.query(
        `UPDATE public.agent_followups SET status = 'processing', claim_id = $1::uuid, lease_expires_at = now() + interval '5 minutes' WHERE id = $2`,
        [claim1, fIgId],
      );
      const prepOpen = await db.query<{ res: { action: string } }>(
        `SELECT public.prepare_agent_followup($1, $2::uuid, $3, 1, $4::uuid, $5::uuid, 'Toque suave IG') AS res`,
        [fIgId, TENANT_A, agentId, claim1, attempt1],
      );
      expect(prepOpen.rows[0].res.action).toBe("send");

      // 2) Sessão IG com janela EXPIRADA (-1h) -> cancela com reason: ig_window_24h_expired
      const cIgExp = (
        await db.query<{ id: string }>(
          `INSERT INTO public.contacts (client_id, remote_jid, channel)
           VALUES ($1::uuid, 'ig:17841400333444', 'instagram') RETURNING id`,
          [TENANT_A],
        )
      ).rows[0].id;
      const sIgExp = (
        await db.query<{ id: string }>(
          `INSERT INTO public.sessions (client_id, contact_id, agent_id, instance_name, channel, ig_window_expires_at)
           VALUES ($1::uuid, $2::uuid, $3, 'ig_sql_1', 'instagram', now() - interval '1 hour') RETURNING id`,
          [TENANT_A, cIgExp, agentId],
        )
      ).rows[0].id;
      const enqExp = await db.query<{ res: { id: number } }>(
        `SELECT public.enqueue_agent_followup($1::uuid, $2, $3::uuid, 'ig:17841400333444', 'ig_sql_1', now() - interval '2 hours', $4::uuid, NULL) AS res`,
        [TENANT_A, agentId, sIgExp, cIgExp],
      );
      const fExpId = enqExp.rows[0].res.id;
      const claim2 = crypto.randomUUID();
      const attempt2 = crypto.randomUUID();
      await db.query(
        `UPDATE public.agent_followups SET status = 'processing', claim_id = $1::uuid, lease_expires_at = now() + interval '5 minutes' WHERE id = $2`,
        [claim2, fExpId],
      );
      const prepExp = await db.query<{ res: { action: string; reason?: string } }>(
        `SELECT public.prepare_agent_followup($1, $2::uuid, $3, 1, $4::uuid, $5::uuid, 'Toque expirado') AS res`,
        [fExpId, TENANT_A, agentId, claim2, attempt2],
      );
      expect(prepExp.rows[0].res.action).toBe("cancelled");
      expect(prepExp.rows[0].res.reason).toBe("ig_window_24h_expired");

      // 3) WhatsApp @s.whatsapp.net continua 100% funcional sem regressão
      const cWa = (
        await db.query<{ id: string }>(
          `INSERT INTO public.contacts (client_id, remote_jid)
           VALUES ($1::uuid, '5511988887777@s.whatsapp.net') RETURNING id`,
          [TENANT_A],
        )
      ).rows[0].id;
      const sWa = (
        await db.query<{ id: string }>(
          `INSERT INTO public.sessions (client_id, contact_id, agent_id, instance_name)
           VALUES ($1::uuid, $2::uuid, $3, 'wa_sql_1') RETURNING id`,
          [TENANT_A, cWa, agentId],
        )
      ).rows[0].id;
      const enqWa = await db.query<{ res: { id: number } }>(
        `SELECT public.enqueue_agent_followup($1::uuid, $2, $3::uuid, '5511988887777@s.whatsapp.net', 'wa_sql_1', now() - interval '1 hour', $4::uuid, NULL) AS res`,
        [TENANT_A, agentId, sWa, cWa],
      );
      const fWaId = enqWa.rows[0].res.id;
      const claimWa = crypto.randomUUID();
      const attemptWa = crypto.randomUUID();
      await db.query(
        `UPDATE public.agent_followups SET status = 'processing', claim_id = $1::uuid, lease_expires_at = now() + interval '5 minutes' WHERE id = $2`,
        [claimWa, fWaId],
      );
      const prepWa = await db.query<{ res: { action: string } }>(
        `SELECT public.prepare_agent_followup($1, $2::uuid, $3, 1, $4::uuid, $5::uuid, 'Oi WhatsApp!') AS res`,
        [fWaId, TENANT_A, agentId, claimWa, attemptWa],
      );
      expect(prepWa.rows[0].res.action).toBe("send");

      // 4) Dedup UNIQUE(client_id, message_id) em chats_dashboard
      await db.query(
        `INSERT INTO public.chats_dashboard (client_id, remote_jid, message_id, channel, content)
         VALUES ($1::uuid, 'ig:17841400111222', 'mid.unique.01', 'instagram', 'msg 1')`,
        [TENANT_A],
      );
      await expect(
        db.query(
          `INSERT INTO public.chats_dashboard (client_id, remote_jid, message_id, channel, content)
           VALUES ($1::uuid, 'ig:17841400111222', 'mid.unique.01', 'instagram', 'msg dup')`,
          [TENANT_A],
        ),
      ).rejects.toThrow();
      // Outro tenant pode usar o mesmo message_id sem colisão
      await expect(
        db.query(
          `INSERT INTO public.chats_dashboard (client_id, remote_jid, message_id, channel, content)
           VALUES ($1::uuid, 'ig:17841400111222', 'mid.unique.01', 'instagram', 'msg tenant B')`,
          [TENANT_B],
        ),
      ).resolves.toBeDefined();

      // 5) RLS ativo + imutabilidade de client_id em instagram_dm_queue
      const rlsRow = await db.query<{ relrowsecurity: boolean }>(
        `SELECT relrowsecurity FROM pg_class WHERE relname = 'instagram_dm_queue'`,
      );
      expect(rlsRow.rows[0]?.relrowsecurity).toBe(true);

      const qInsert = await db.query<{ id: string }>(
        `INSERT INTO public.instagram_dm_queue (client_id, ig_username, copy_text)
         VALUES ($1::uuid, 'clinica_sql', 'Oi!') RETURNING id`,
        [TENANT_A],
      );
      const queueId = qInsert.rows[0].id;

      // Simula role JWT authenticated tentando transferir client_id entre tenants -> 42501
      await db.exec(`SELECT set_config('request.jwt.claim.role', 'authenticated', false)`);
      await expect(
        db.query(
          `UPDATE public.instagram_dm_queue SET client_id = $1::uuid WHERE id = $2::uuid`,
          [TENANT_B, queueId],
        ),
      ).rejects.toThrow(/transferência de client_id/i);
      await db.exec(`SELECT set_config('request.jwt.claim.role', '', false)`);
    }, 60_000);

    it("garante isolamento cross-tenant A vs B em /api/instagram/connections, /api/instagram/dm-queue e DELETE /api/chat/messages sem ilike", async () => {
      // Seed Tenant A e Tenant B
      hoisted.state.tables.channel_connections.push({
        id: "conn-a",
        client_id: TENANT_A,
        instance_name: "ig_tenant_a",
        provider: "instagram_official",
        status: "open",
        provider_config: {
          ig_account_id: "10001",
          ig_username: "tenant_a_ig",
          access_token: "SECRET_TOKEN_A",
          meta_app_secret: "SECRET_APP_A",
          verify_token: "VERIFY_A",
          enabled: true,
        },
      });
      hoisted.state.tables.instagram_dm_queue.push({
        id: "queue-a-1",
        client_id: TENANT_A,
        ig_username: "lead_a",
        copy_text: "Oi A!",
        archetype: "google_praise",
        status: "pending",
      });

      // Tenant A GET /api/instagram/connections nunca vaza secrets crus
      hoisted.state.authClientId = TENANT_A;
      const connARes = await igConnectionsRoute.GET(new NextRequest("http://localhost/api/instagram/connections"));
      const connAText = await connARes.text();
      expect(connAText).not.toContain("SECRET_TOKEN_A");
      expect(connAText).not.toContain("SECRET_APP_A");
      expect(connAText).not.toContain("VERIFY_A");

      // Tenant B não enxerga nem consegue alterar conexão ou fila do Tenant A
      hoisted.state.authClientId = TENANT_B;
      const connBRes = await igConnectionsRoute.GET(new NextRequest("http://localhost/api/instagram/connections"));
      const connBJson = (await connBRes.json()) as { connections: unknown[] };
      expect(connBJson.connections).toHaveLength(0);

      const toggleCross = await igConnectionsRoute.POST(
        new NextRequest("http://localhost/api/instagram/connections", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "toggle_enabled", id: "conn-a", enabled: false }),
        }),
      );
      expect(toggleCross.status).toBe(404);

      const queueBRes = await igDmQueueRoute.GET(new NextRequest("http://localhost/api/instagram/dm-queue?status=pending"));
      const queueBJson = (await queueBRes.json()) as { items: unknown[] };
      expect(queueBJson.items).toHaveLength(0);

      const markSentCross = await igDmQueueRoute.POST(
        new NextRequest("http://localhost/api/instagram/dm-queue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "mark_sent", id: "queue-a-1" }),
        }),
      );
      expect(markSentCross.status).toBe(404);

      // DELETE /api/chat/messages com ig:5511999998888:
      //  - NUNCA usa ilike
      //  - Preserva 5511999998888@s.whatsapp.net do Tenant A
      //  - Preserva ig:5511999998888 do Tenant B
      hoisted.state.tables.chats_dashboard.push(
        { id: "m-ig-a", client_id: TENANT_A, remote_jid: "ig:5511999998888", content: "IG A" },
        { id: "m-wa-a", client_id: TENANT_A, remote_jid: "5511999998888@s.whatsapp.net", content: "WA A" },
        { id: "m-ig-b", client_id: TENANT_B, remote_jid: "ig:5511999998888", content: "IG B" },
      );

      hoisted.state.authClientId = TENANT_A;
      hoisted.state.ilikeCalls = [];
      const delRes = await chatMessagesRoute.DELETE(
        new NextRequest("http://localhost/api/chat/messages", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: "ig:5511999998888" }),
        }),
      );
      expect(delRes.status).toBe(200);
      expect(hoisted.state.ilikeCalls).toHaveLength(0);
      expect(hoisted.state.tables.chats_dashboard.map((m) => m.id)).toEqual(["m-wa-a", "m-ig-b"]);
    });
  });

  // ==========================================================================
  // CAMADA 7 — Helpers Client-Safe & Paridade UI↔API
  // ==========================================================================
  describe("Camada 7 — Contratos Client-Safe & Paridade UI↔API", () => {
    it("normalizeAgentChannelSettings preserva instagram_comment_keywords como string[] vindo da API", () => {
      const fromArray = normalizeAgentChannelSettings({
        instagram_enabled: true,
        instagram_comment_keywords: ["orcamento", "site", "clinica"],
      });
      expect(fromArray.instagram_enabled).toBe(true);
      expect(fromArray.instagram_comment_keywords).toBe("orcamento, site, clinica");

      const fromString = normalizeAgentChannelSettings({
        instagram_comment_keywords: "quero, previa",
      });
      expect(fromString.instagram_comment_keywords).toBe("quero, previa");
    });

    it("mantém paridade nos helpers client-side (URL desktop/mobile, validador anti-link, janela 24h e badges)", () => {
      expect(buildInstagramOpenUrlClient("@clinica.teste", "desktop")).toBe("https://www.instagram.com/clinica.teste/");
      expect(buildInstagramOpenUrlClient("@clinica.teste", "mobile")).toBe("https://ig.me/m/clinica.teste");

      expect(validateInstagramInviteCopyClient("Veja https://site.com").ok).toBe(false);
      expect(validateInstagramInviteCopyClient("Oi pessoal, tudo bem?").ok).toBe(true);

      const nowMs = Date.parse("2026-12-01T15:00:00.000Z");
      expect(getInstagramWindowStatus("2026-12-01T17:30:00.000Z", nowMs).state).toBe("expiring");
      expect(getInstagramWindowStatus("2026-12-01T14:00:00.000Z", nowMs).state).toBe("expired");
      expect(getInstagramWindowStatus("2026-12-02T10:00:00.000Z", nowMs).state).toBe("open");
      expect(getInstagramWindowStatus(null, nowMs).state).toBe("unknown");

      expect(formatInstagramSourceBadge("maps", 92)).toEqual({ label: "Maps 92%", tone: "high" });
      expect(formatInstagramSourceBadge("web", 62)).toEqual({ label: "Web 62%", tone: "medium" });
    });
  });
});
