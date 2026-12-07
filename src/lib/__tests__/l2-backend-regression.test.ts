// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const st = vi.hoisted(() => ({
  // Auth / tenant
  authSession: {
    ok: true as const,
    clientId: "tenant-a",
    isAdmin: true,
    impersonating: false,
    claims: { features: { prospeccao_sites: true, leads: true, whatsapp: true } },
  },
  // In-memory tables
  settingsStore: new Map<string, string>(),
  leadsRows: [] as Array<Record<string, unknown>>,
  channelConnections: [] as Array<{
    client_id: string;
    instance_name: string;
    provider?: string | null;
    provider_config?: Record<string, unknown> | null;
  }>,
  lastLeadsRange: null as [number, number] | null,
  deletedChatTables: [] as string[],
  // AI / Evolution mocks
  evolutionFetchInstancesImpl: async () => [] as unknown[],
  aiKeys: {
    gemini: null as string | null,
    openrouter: "sk-or-test-l2" as string | null,
    nvidia: null as string | null,
    gatewayBaseUrl: null as string | null,
    gatewayApiKey: null as string | null,
    gatewayFallbackModel: null as string | null,
    gatewayEndpoints: [] as Array<{ id: string; label: string; baseUrl: string; apiKey: string | null }>,
    aiCombos: [] as unknown[],
  },
  gatewayModelsByEp: {} as Record<string, string[]>,
}));

function matchFilters(
  row: Record<string, unknown>,
  filters: Array<{ op: "eq" | "in"; col: string; val: unknown }>,
): boolean {
  return filters.every((f) => {
    const raw = row[f.col];
    if (f.op === "eq") return String(raw ?? "") === String(f.val ?? "");
    if (f.op === "in" && Array.isArray(f.val)) {
      return f.val.map(String).includes(String(raw ?? ""));
    }
    return true;
  });
}

function createSupabaseTableMock(table: string) {
  const filters: Array<{ op: "eq" | "in"; col: string; val: unknown }> = [];
  let mode: "select" | "update" | "delete" | "upsert" = "select";
  let updatePayload: Record<string, unknown> | null = null;
  let upsertPayload: Record<string, unknown> | null = null;
  let rangeBounds: [number, number] | null = null;
  let selectRequested = false;

  const exec = (): { data: unknown; error: null; count?: number } => {
    if (table === "app_settings") {
      if (mode === "upsert" && upsertPayload?.key) {
        st.settingsStore.set(String(upsertPayload.key), String(upsertPayload.value ?? ""));
        return { data: upsertPayload, error: null };
      }
      const eqKey = filters.find((f) => f.op === "eq" && f.col === "key");
      if (eqKey) {
        const val = st.settingsStore.get(String(eqKey.val));
        return { data: val !== undefined ? { key: String(eqKey.val), value: val } : null, error: null };
      }
      return { data: null, error: null };
    }

    if (table === "channel_connections") {
      const clientFilter = filters.find((f) => f.op === "eq" && f.col === "client_id");
      const rows = st.channelConnections.filter((r) =>
        !clientFilter || r.client_id === String(clientFilter.val),
      );
      return { data: rows, error: null };
    }

    if (table === "leads_extraidos") {
      const matched = st.leadsRows.filter((row) => matchFilters(row, filters));
      if (mode === "delete") {
        const matchedIds = new Set(matched.map((r) => String(r.id)));
        st.leadsRows = st.leadsRows.filter((r) => !matchedIds.has(String(r.id)));
        return {
          data: selectRequested ? matched.map((r) => ({ id: r.id })) : null,
          error: null,
        };
      }
      if (mode === "update" && updatePayload) {
        for (const row of matched) {
          Object.assign(row, updatePayload);
        }
        return { data: matched[0] ?? null, error: null };
      }
      if (rangeBounds) {
        st.lastLeadsRange = rangeBounds;
      }
      const sliced = rangeBounds ? matched.slice(rangeBounds[0], rangeBounds[1] + 1) : matched;
      return { data: sliced, error: null, count: matched.length };
    }

    if (table === "chats_dashboard" || table === "historico_ia_leads") {
      if (mode === "delete") {
        st.deletedChatTables.push(table);
      }
      return { data: [], error: null };
    }

    return { data: null, error: null };
  };

  const builder: Record<string, unknown> = {
    select: () => {
      selectRequested = true;
      return builder;
    },
    eq: (col: string, val: unknown) => {
      filters.push({ op: "eq", col, val });
      return builder;
    },
    in: (col: string, val: unknown) => {
      filters.push({ op: "in", col, val });
      return builder;
    },
    or: () => builder,
    not: () => builder,
    neq: () => builder,
    gte: () => builder,
    lte: () => builder,
    ilike: () => builder,
    order: () => builder,
    limit: () => builder,
    range: (from: number, to: number) => {
      rangeBounds = [from, to];
      return builder;
    },
    update: (payload: Record<string, unknown>) => {
      mode = "update";
      updatePayload = payload;
      return builder;
    },
    delete: () => {
      mode = "delete";
      return builder;
    },
    upsert: (payload: Record<string, unknown>) => {
      mode = "upsert";
      upsertPayload = payload;
      return Promise.resolve(exec());
    },
    maybeSingle: () => {
      const res = exec();
      return Promise.resolve({
        data: Array.isArray(res.data) ? (res.data[0] ?? null) : res.data,
        error: null,
      });
    },
    then: (resolveFn: (v: unknown) => unknown) => Promise.resolve(exec()).then(resolveFn),
  };

  return builder;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => createSupabaseTableMock(table),
  },
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: vi.fn(async () => st.authSession),
}));

vi.mock("@/lib/saas-limits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/saas-limits")>();
  return {
    ...actual,
    isClientAdminCached: vi.fn().mockResolvedValue(true),
    requireFeatureAccess: vi.fn(() => null),
  };
});

vi.mock("@/lib/evolution", () => ({
  evolution: {
    fetchInstances: () => st.evolutionFetchInstancesImpl(),
  },
}));

vi.mock("@/lib/ai-keys", () => ({
  getAiKeys: async () => st.aiKeys,
  invalidateAiKeysCache: () => {},
}));

vi.mock("@/lib/gateway-proxy-manager", () => ({
  ensureProxyRunning: async () => ({ running: true, installed: true }),
}));

import { generateText, startAiChat } from "@/lib/ai-provider";
import { resetGatewayCooldown } from "@/lib/gateway-cooldown";
import { invalidateGatewayModelsCache } from "@/lib/gateway-model-discovery";
import {
  buildCloserFunctionDeclarations,
  executeGerarPropostaContrato,
  executeRegistrarIndicacao,
} from "@/lib/agent/closer-tools";
import { getProposalDocumentByToken, proposalTemplateKey } from "@/lib/proposals";
import { GET as getProspeccaoLeads, DELETE as deleteProspeccaoLeads } from "@/app/api/prospeccao-sites/leads/route";
import { GET as getWhatsapp } from "@/app/api/whatsapp/route";
import { DELETE as deleteLeads } from "@/app/api/leads/delete/route";

const realFetch = global.fetch;

describe("Lote 2 — Regressão Back-end & IA (BUG-025, BUG-026, BUG-027, BUG-058, BUG-062)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGatewayCooldown();
    invalidateGatewayModelsCache();
    st.settingsStore.clear();
    st.leadsRows = [];
    st.channelConnections = [];
    st.lastLeadsRange = null;
    st.deletedChatTables = [];
    st.authSession = {
      ok: true,
      clientId: "tenant-a",
      isAdmin: true,
      impersonating: false,
      claims: { features: { prospeccao_sites: true, leads: true, whatsapp: true } },
    };
    st.evolutionFetchInstancesImpl = async () => [];
    st.aiKeys = {
      gemini: null,
      openrouter: "sk-or-test-l2",
      nvidia: null,
      gatewayBaseUrl: null,
      gatewayApiKey: null,
      gatewayFallbackModel: null,
      gatewayEndpoints: [],
      aiCombos: [],
    };
    st.gatewayModelsByEp = {};
    process.env.NEXT_PUBLIC_APP_URL = "https://painel.exemplo.com";
  });

  afterEach(() => {
    global.fetch = realFetch;
  });

  // =========================================================================
  // BUG-025 (BE-009): Reasoning Rescue & Gateway Failover
  // =========================================================================
  describe("BUG-025: resgate unificado de reasoning_tokens > 0", () => {
    it("resgata resposta vazia no startAiChat (max_tokens=4096) quando reasoning_tokens > 0 e finish_reason='stop'", async () => {
      const seenBodies: Array<Record<string, unknown>> = [];
      global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        seenBodies.push(body);
        if (seenBodies.length === 1) {
          return Response.json({
            choices: [{ finish_reason: "stop", message: { content: "" } }],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 512,
              total_tokens: 632,
              completion_tokens_details: { reasoning_tokens: 512 },
            },
          });
        }
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: "Resposta resgatada com sucesso!" } }],
          usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 },
        });
      }) as typeof fetch;

      const session = await startAiChat({
        modelRef: "openrouter:openai/gpt-5",
        systemInstruction: "Você é a Sarah.",
        history: [],
        tools: [],
        reasoningMode: 2,
        openrouterApiKey: "sk-or-test",
        noGatewayFallback: true,
      });

      const turn = await session.sendUser("oi");
      expect(seenBodies).toHaveLength(2);
      expect(seenBodies[0].max_tokens).toBe(4096);
      expect(seenBodies[1].max_tokens).toBe(8192);
      expect(seenBodies[1].reasoning).toEqual({ effort: "minimal" });
      expect(turn.text).toBe("Resposta resgatada com sucesso!");
      expect(turn.usage.totalTokens).toBe(770);
    });

    it("gatewayChatWithFailover aplica resgate em generateText com maxOutputTokens baixo e finish_reason='stop'", async () => {
      st.aiKeys.gatewayEndpoints = [{ id: "ep1", label: "Conta 1", baseUrl: "http://gw1.test/v1", apiKey: null }];
      st.gatewayModelsByEp = { ep1: ["gpt-5-mini"] };
      const chatBodies: Array<Record<string, unknown>> = [];

      global.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith("/models")) {
          return Response.json({
            object: "list",
            data: (st.gatewayModelsByEp.ep1 || []).map((id) => ({ id })),
          });
        }
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        chatBodies.push(body);
        if (chatBodies.length === 1) {
          return Response.json({
            choices: [{ finish_reason: "stop", message: { content: "" } }],
            usage: {
              prompt_tokens: 40,
              completion_tokens: 512,
              total_tokens: 552,
              completion_tokens_details: { reasoning_tokens: 512 },
            },
          });
        }
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: "GATEWAY-RESCUED" } }],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        });
      }) as typeof fetch;

      const res = await generateText({
        modelRef: "gateway:gpt-5-mini",
        prompt: "Classifique este lead",
        maxOutputTokens: 400,
        reasoningMode: 1,
        noGatewayFallback: true,
      });

      expect(chatBodies).toHaveLength(2);
      expect(chatBodies[0].max_tokens).toBe(400);
      expect(chatBodies[1].max_tokens).toBe(1024);
      expect(chatBodies[1].reasoning).toEqual({ effort: "minimal" });
      expect(res.text).toBe("GATEWAY-RESCUED");
    });

    it("gatewayChatWithFailover preserva failover multi-conta quando resgate na conta 1 ainda vier vazio", async () => {
      st.aiKeys.gatewayEndpoints = [
        { id: "ep1", label: "Conta 1", baseUrl: "http://gw1.test/v1", apiKey: null },
        { id: "ep2", label: "Conta 2", baseUrl: "http://gw2.test/v1", apiKey: null },
      ];
      st.gatewayModelsByEp = { ep1: ["gpt-5-mini"], ep2: ["gpt-5-mini"] };
      const calls: string[] = [];

      global.fetch = vi.fn(async (url: unknown) => {
        const u = String(url);
        if (u.endsWith("/models")) {
          const ep = u.startsWith("http://gw1.test") ? "ep1" : "ep2";
          return Response.json({
            object: "list",
            data: (st.gatewayModelsByEp[ep] || []).map((id) => ({ id })),
          });
        }
        calls.push(u);
        if (u.startsWith("http://gw1.test")) {
          return Response.json({
            choices: [{ finish_reason: "stop", message: { content: "" } }],
            usage: {
              prompt_tokens: 20,
              completion_tokens: 300,
              total_tokens: 320,
              completion_tokens_details: { reasoning_tokens: 300 },
            },
          });
        }
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: "EP2-OK" } }],
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
        });
      }) as typeof fetch;

      const res = await generateText({
        modelRef: "gateway:gpt-5-mini",
        prompt: "oi",
        maxOutputTokens: 500,
        noGatewayFallback: true,
      });

      expect(res.text).toBe("EP2-OK");
      expect(calls.filter((u) => u.startsWith("http://gw1.test"))).toHaveLength(2);
      expect(calls.filter((u) => u.startsWith("http://gw2.test"))).toHaveLength(1);
    });
  });

  // =========================================================================
  // BUG-026 (BE-011): 3 Planos Distintos + Variantes JID BR 9º Dígito
  // =========================================================================
  describe("BUG-026: 3 caminhos em gerar_proposta_contrato e variantes JID BR em registrar_indicacao", () => {
    it("declara enum dos 3 caminhos e gera propostas distintas para essencial, profissional e completo", async () => {
      const decls = buildCloserFunctionDeclarations({
        isSiteSeller: true,
        autonomousCloserMode: "sites_method",
        allowDirectContractInChat: true,
      });
      const gerarDecl = decls.find((d) => d.name === "gerar_proposta_contrato");
      expect(gerarDecl?.parameters?.properties?.caminho_escolhido?.enum).toEqual([
        "essencial",
        "profissional",
        "completo",
      ]);

      const clientId = "tenant-closer-3plans";
      st.settingsStore.set(
        proposalTemplateKey(clientId),
        JSON.stringify({
          studioName: "Studio Teste",
          siteBasePrice: 1800,
          maintenanceMonthlyPrice: 297,
          tiers: [
            {
              id: "essencial",
              name: "Caminho 1 — Essencial",
              fullPriceBrl: 1800,
              summary: "Site sob medida focado em WhatsApp.",
              highlights: ["Domínio próprio"],
            },
            {
              id: "profissional",
              name: "Caminho 2 — Profissional",
              isRecommended: true,
              fullPriceBrl: 2450,
              summary: "Site + Google Meu Negócio.",
              highlights: ["Site + GMN"],
            },
            {
              id: "completo",
              name: "Caminho 3 — Completo",
              fullPriceBrl: 3600,
              summary: "Site + GMN + Acompanhamento.",
              highlights: ["Pacote completo"],
            },
          ],
        }),
      );

      const resEssencial = await executeGerarPropostaContrato({
        allowDirectContractInChat: true,
        clientId,
        remoteJid: "5511999990001@s.whatsapp.net",
        leadRow: { id: 1, nome_negocio: "Clínica Alpha" },
        contactRow: null,
        callArgs: { caminho_escolhido: "essencial", modo_pagamento: "pix" },
      });
      const resProfissional = await executeGerarPropostaContrato({
        allowDirectContractInChat: true,
        clientId,
        remoteJid: "5511999990001@s.whatsapp.net",
        leadRow: { id: 1, nome_negocio: "Clínica Alpha" },
        contactRow: null,
        callArgs: { caminho_escolhido: "profissional", modo_pagamento: "pix" },
      });
      const resCompleto = await executeGerarPropostaContrato({
        allowDirectContractInChat: true,
        clientId,
        remoteJid: "5511999990001@s.whatsapp.net",
        leadRow: { id: 1, nome_negocio: "Clínica Alpha" },
        contactRow: null,
        callArgs: { caminho_escolhido: "completo", modo_pagamento: "pix" },
      });

      expect(resEssencial).toMatchObject({ success: true, selected_tier: "essencial", full_price_brl: 1800 });
      expect(resProfissional).toMatchObject({ success: true, selected_tier: "profissional", full_price_brl: 2450 });
      expect(resCompleto).toMatchObject({ success: true, selected_tier: "completo", full_price_brl: 3600 });

      const docProf = await getProposalDocumentByToken(String(resProfissional.token));
      const docComp = await getProposalDocumentByToken(String(resCompleto.token));
      expect(docProf?.pricing.oneTimeTotal).toBe(2450);
      expect(docProf?.pricing.includeMaintenance).toBe(false);
      expect(docComp?.pricing.oneTimeTotal).toBe(3600);
      expect(docComp?.pricing.includeMaintenance).toBe(true);
    });

    it("executeRegistrarIndicacao resolve lead mesmo com divergência de 9º dígito BR no remoteJid", async () => {
      st.leadsRows.push({
        id: 88,
        client_id: "tenant-a",
        remoteJid: "551199990001@s.whatsapp.net", // salvo sem 9º dígito
        business_details: { origem: "maps" },
      });

      const res = await executeRegistrarIndicacao({
        clientId: "tenant-a",
        remoteJid: "5511999990001@s.whatsapp.net", // chegou com 9º dígito
        leadId: null,
        callArgs: {
          nome_indicado: "Dra. Camila",
          tipo_recompensa: "credito_acumulavel",
        },
      });

      expect(res.success).toBe(true);
      const lead = st.leadsRows.find((r) => r.id === 88);
      const bd = lead?.business_details as Record<string, unknown>;
      expect(Array.isArray(bd.referral_registrations)).toBe(true);
      expect(bd.referral_registrations).toHaveLength(1);
    });
  });

  // =========================================================================
  // BUG-027 (BE-012): Prospecção Sites Leads Pagination & Delete Count
  // =========================================================================
  describe("BUG-027: sanitização de limit/offset e contagem real no DELETE", () => {
    it("GET /api/prospeccao-sites/leads sanitiza limit=abc, limit=0 e offset=-10 sem retornar 500", async () => {
      st.leadsRows.push({
        id: 1,
        client_id: "tenant-a",
        remoteJid: "5511999990001@s.whatsapp.net",
        nome_negocio: "Loja 1",
        avaliacao: 4.8,
        reviews: 40,
      });

      const resAbc = await getProspeccaoLeads(
        new NextRequest("http://localhost/api/prospeccao-sites/leads?limit=abc&offset=-10"),
      );
      expect(resAbc.status).toBe(200);
      const bodyAbc = await resAbc.json();
      expect(bodyAbc.limit).toBe(50);
      expect(bodyAbc.offset).toBe(0);
      expect(st.lastLeadsRange).toEqual([0, 49]);

      const resZero = await getProspeccaoLeads(
        new NextRequest("http://localhost/api/prospeccao-sites/leads?limit=0"),
      );
      expect(resZero.status).toBe(200);
      const bodyZero = await resZero.json();
      expect(bodyZero.limit).toBe(1);
      expect(st.lastLeadsRange).toEqual([0, 0]);

      const resMax = await getProspeccaoLeads(
        new NextRequest("http://localhost/api/prospeccao-sites/leads?limit=999&offset=15"),
      );
      expect(resMax.status).toBe(200);
      const bodyMax = await resMax.json();
      expect(bodyMax.limit).toBe(200);
      expect(bodyMax.offset).toBe(15);
      expect(st.lastLeadsRange).toEqual([15, 214]);
    });

    it("DELETE /api/prospeccao-sites/leads retorna deleted: 0 quando IDs pertencem a outro tenant", async () => {
      st.leadsRows.push({ id: 500, client_id: "tenant-b", nome_negocio: "Lead de B" });

      const res = await deleteProspeccaoLeads(
        new NextRequest("http://localhost/api/prospeccao-sites/leads", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: [500] }),
        }),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ ok: true, deleted: 0 });
      expect(st.leadsRows).toHaveLength(1);
    });
  });

  // =========================================================================
  // BUG-058 (QA-001): WhatsApp Graceful Degradation
  // =========================================================================
  describe("BUG-058: degradação graciosa em GET /api/whatsapp quando Evolution está indisponível", () => {
    it("retorna HTTP 200 com instâncias locais e evolutionOffline=true em ?instances=true e sem query", async () => {
      st.channelConnections = [
        {
          client_id: "tenant-a",
          instance_name: "inst-evo-1",
          provider: "evolution",
          provider_config: { owner_phone: "5511999990001" },
        },
        {
          client_id: "tenant-a",
          instance_name: "inst-cloud-1",
          provider: "whatsapp_cloud",
          provider_config: { access_token: "tok", phone_number_id: "pnid" },
        },
      ];
      st.evolutionFetchInstancesImpl = async () => {
        throw new Error("Evolution API URL não configurada");
      };

      const resAll = await getWhatsapp(new NextRequest("http://localhost/api/whatsapp?instances=true"));
      expect(resAll.status).toBe(200);
      const bodyAll = await resAll.json();
      expect(bodyAll.success).toBe(true);
      expect(bodyAll.evolutionOffline).toBe(true);
      expect(bodyAll.instances).toHaveLength(2);
      expect(bodyAll.instances.find((i: { instanceName: string }) => i.instanceName === "inst-cloud-1")?.status).toBe("open");

      const resDefault = await getWhatsapp(new NextRequest("http://localhost/api/whatsapp"));
      expect(resDefault.status).toBe(200);
      const bodyDefault = await resDefault.json();
      expect(bodyDefault.success).toBe(true);
      expect(bodyDefault.evolutionOffline).toBe(true);
      expect(bodyDefault.instances).toHaveLength(2);
    });
  });

  // =========================================================================
  // BUG-062 (QA-005): Leads Delete Contagem Real & Isolamento Cross-Tenant
  // =========================================================================
  describe("BUG-062: DELETE /api/leads/delete retorna contagem real do tenant", () => {
    it("Cliente B tentando deletar lead do Cliente A recebe deleted === 0 e preserva registro do Cliente A", async () => {
      st.leadsRows.push({
        id: 901,
        client_id: "tenant-a",
        remoteJid: "5511999990001@s.whatsapp.net",
        nome_negocio: "Lead do Tenant A",
      });
      st.authSession = {
        ok: true,
        clientId: "tenant-b",
        isAdmin: false,
        impersonating: false,
        claims: { features: { prospeccao_sites: true, leads: true, whatsapp: true } },
      };

      const resCross = await deleteLeads(
        new NextRequest(
          "http://localhost/api/leads/delete?id=901&mode=all&remoteJid=5511999990001@s.whatsapp.net",
          { method: "DELETE" },
        ),
      );
      expect(resCross.status).toBe(200);
      const bodyCross = await resCross.json();
      expect(bodyCross).toEqual({ success: true, deleted: 0 });
      expect(st.leadsRows).toHaveLength(1);
      expect(st.deletedChatTables).toEqual([]);

      // Agora como dono legítimo (tenant-a)
      st.authSession = {
        ok: true,
        clientId: "tenant-a",
        isAdmin: false,
        impersonating: false,
        claims: { features: { prospeccao_sites: true, leads: true, whatsapp: true } },
      };
      const resOwn = await deleteLeads(
        new NextRequest("http://localhost/api/leads/delete?id=901", { method: "DELETE" }),
      );
      expect(resOwn.status).toBe(200);
      expect(await resOwn.json()).toEqual({ success: true, deleted: 1 });
      expect(st.leadsRows).toHaveLength(0);
    });
  });
});
