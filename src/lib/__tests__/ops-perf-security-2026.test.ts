// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireClientId: vi.fn(),
  requireFeatureAccess: vi.fn(),
  resolveModelForClient: vi.fn(),
  summarizeReviewsForLead: vi.fn(),
  checkTenantAiQuota: vi.fn(),
  checkTenantRateLimit: vi.fn(),
  logTokenUsage: vi.fn(),
  from: vi.fn(),
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: mocks.requireClientId,
}));

vi.mock("@/lib/saas-limits", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/saas-limits")>();
  return {
    ...actual,
    requireFeatureAccess: mocks.requireFeatureAccess,
    checkTenantAiQuota: mocks.checkTenantAiQuota,
    checkTenantRateLimit: mocks.checkTenantRateLimit,
  };
});

vi.mock("@/lib/ai-default-model", () => ({
  resolveModelForClient: mocks.resolveModelForClient,
  resolveModel: vi.fn(async (m: string) => m),
}));

vi.mock("@/lib/reviews-ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/reviews-ai")>();
  return {
    ...actual,
    summarizeReviewsForLead: mocks.summarizeReviewsForLead,
  };
});

vi.mock("@/lib/token-usage", () => ({
  logTokenUsage: mocks.logTokenUsage,
}));

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
  },
}));

describe("ops-perf-security-2026: Suite de Segurança e Performance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireFeatureAccess.mockReturnValue(null);
    mocks.checkTenantAiQuota.mockResolvedValue({ allowed: true, usage: { tokens: 0, usd: 0 }, limits: {} });
    mocks.checkTenantRateLimit.mockReturnValue({ allowed: true });
    mocks.resolveModelForClient.mockResolvedValue("openrouter:google/gemini-2.5-flash");
    mocks.summarizeReviewsForLead.mockResolvedValue({
      leadId: 101,
      nome_negocio: "Restaurante Teste",
      resumo: "Elogios: Comida boa.",
      cached: false,
      persisted: true,
      usage: { promptTokens: 120, completionTokens: 40, totalTokens: 160 },
      modelUsed: "openrouter:google/gemini-2.5-flash",
    });
  });

  describe("1. reviews-ai: Rate Limit & Cota Mensal de IA", () => {
    it("bloqueia com HTTP 429 quando o tenant atinge o rate limit de reviews-ai", async () => {
      mocks.requireClientId.mockResolvedValueOnce({
        ok: true,
        clientId: "tenant-rl-1",
        isAdmin: false,
      });
      mocks.checkTenantRateLimit.mockReturnValueOnce({
        allowed: false,
        retryAfterSec: 45,
      });

      const { POST } = await import("@/app/api/prospeccao-sites/reviews-ai/route");
      const req = new NextRequest("http://localhost/api/prospeccao-sites/reviews-ai", {
        method: "POST",
        body: JSON.stringify({ lead_ids: [101] }),
      });

      const res = await POST(req);
      const json = await res.json();

      expect(res.status).toBe(429);
      expect(json.success).toBe(false);
      expect(json.error).toMatch(/Muitas requisições/i);
      expect(res.headers.get("Retry-After")).toBe("45");
      expect(mocks.summarizeReviewsForLead).not.toHaveBeenCalled();
    });

    it("bloqueia com HTTP 402 quando a cota mensal de IA do tenant é atingida", async () => {
      mocks.requireClientId.mockResolvedValueOnce({
        ok: true,
        clientId: "tenant-quota-1",
        isAdmin: false,
      });
      mocks.checkTenantAiQuota.mockResolvedValueOnce({
        allowed: false,
        reason: "Cota mensal de tokens IA atingida (100.000 / 100.000).",
        usage: { tokens: 100000, usd: 5.0 },
        limits: {},
      });

      const { POST } = await import("@/app/api/prospeccao-sites/reviews-ai/route");
      const req = new NextRequest("http://localhost/api/prospeccao-sites/reviews-ai", {
        method: "POST",
        body: JSON.stringify({ lead_ids: [101] }),
      });

      const res = await POST(req);
      const json = await res.json();

      expect(res.status).toBe(402);
      expect(json.success).toBe(false);
      expect(json.error).toContain("Cota mensal de tokens IA atingida");
      expect(mocks.summarizeReviewsForLead).not.toHaveBeenCalled();
    });

    it("permite a execução quando cota e rate limit estão dentro da faixa permitida", async () => {
      mocks.requireClientId.mockResolvedValueOnce({
        ok: true,
        clientId: "tenant-ok-1",
        isAdmin: false,
      });

      const { POST } = await import("@/app/api/prospeccao-sites/reviews-ai/route");
      const req = new NextRequest("http://localhost/api/prospeccao-sites/reviews-ai", {
        method: "POST",
        body: JSON.stringify({ lead_ids: [101] }),
      });

      const res = await POST(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.results).toHaveLength(1);
      expect(mocks.summarizeReviewsForLead).toHaveBeenCalledWith(
        expect.objectContaining({
          leadId: 101,
          clientId: "tenant-ok-1",
        }),
      );
    });
  });

  describe("2. reviews-ai: Débito de Tokens via logTokenUsage", () => {
    it("chama logTokenUsage com source 'other', sourceLabel 'Resumo Avaliações' e clientId correto", async () => {
      // Testamos a execução da função real de summarizeReviewsForLead
      vi.mock("@/lib/ai-keys", () => ({
        getAiKeys: vi.fn(async () => ({ gemini: "dummy-key", openrouter: "or-key" })),
      }));
      vi.mock("@/lib/ai-provider", () => ({
        generateText: vi.fn(async () => ({
          text: "ELOGIOS: Ótimo atendimento.\nRECLAMAÇÕES: nenhuma reclamação relevante.\nGANCHO: Parabéns pelas avaliações!\nNOTA GERAL: Excelente.",
          usage: { promptTokens: 350, completionTokens: 90, totalTokens: 440 },
          modelUsed: "gemini-2.5-flash",
        })),
        providerOf: vi.fn(() => "gemini"),
        providerDisplayName: vi.fn(() => "Google Gemini"),
      }));

      const mockLead = {
        id: 999,
        client_id: "tenant-review-log",
        nome_negocio: "Clínica Saúde",
        reviews_detalhes: [
          { nota: 5, texto: "Excelente atendimento dos médicos." },
        ],
      };

      // Mock da query no Supabase para retornar o lead
      const updateMock = vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) });
      const insertMock = vi.fn().mockResolvedValue({ error: null });
      mocks.from.mockImplementation((table: string) => {
        if (table === "leads_extraidos") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({ data: mockLead, error: null }),
              }),
            }),
            update: updateMock,
          };
        }
        if (table === "reviews_ai_logs") {
          return { insert: insertMock };
        }
        return { select: vi.fn().mockReturnThis() };
      });

      // Import da função não mockada diretamente
      const reviewsAiModule = await vi.importActual<typeof import("@/lib/reviews-ai")>("@/lib/reviews-ai");
      const result = await reviewsAiModule.summarizeReviewsForLead({
        leadId: 999,
        model: "gemini-2.5-flash",
        clientId: "tenant-review-log",
      });

      expect("resumo" in result).toBe(true);
      expect(mocks.logTokenUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          source: "other",
          sourceLabel: "Resumo Avaliações",
          sourceId: 999,
          clientId: "tenant-review-log",
          model: "gemini-2.5-flash",
          promptTokens: 350,
          completionTokens: 90,
          totalTokens: 440,
        }),
      );
    });
  });

  describe("3. dashboard/summary: Alertas Críticos e Contagem Otimizada de Conversas", () => {
    it("devolve métricas operacionais com contadores de alerta e consulta leve head: true em sessions", async () => {
      mocks.requireClientId.mockResolvedValueOnce({
        ok: true,
        clientId: "tenant-dash-1",
        isAdmin: false,
      });

      mocks.from.mockImplementation((table: string) => {
        const query: any = {
          select: vi.fn().mockImplementation((_fields: string, opts?: { count?: string; head?: boolean }) => {
            if (opts?.count === "exact" && opts?.head === true) {
              // Simula retorno de contagem leve
              let count = 0;
              if (table === "leads_extraidos") count = 15;
              if (table === "sessions") count = 7; // conversasHoje via sessions
              if (table === "appointments") count = 2;
              if (table === "channel_connections") count = 3;
              if (table === "campaigns") count = 1;
              if (table === "followup_campaigns") count = 1;
              if (table === "chats_dashboard") count = 8;
              if (table === "whatsapp_warmup_configs") count = 2;

              return {
                ...query,
                then: (resolve: any) => resolve({ count, error: null }),
              };
            }
            return query;
          }),
          eq: vi.fn().mockReturnThis(),
          neq: vi.fn().mockImplementation((col: string, val: unknown) => {
            if (table === "channel_connections" && col === "status" && val === "open") {
              // instanciasComErro
              return {
                then: (resolve: any) => resolve({ count: 1, error: null }),
              };
            }
            return query;
          }),
          gte: vi.fn().mockReturnThis(),
          lt: vi.fn().mockReturnThis(),
          in: vi.fn().mockReturnThis(),
          or: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockImplementation(() => ({
            then: (resolve: any) => resolve({ data: [], error: null }),
          })),
        };
        return query;
      });

      const { GET } = await import("@/app/api/dashboard/summary/route");
      const req = new NextRequest("http://localhost/api/dashboard/summary");
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.metrics).toBeDefined();

      // Verifica os novos contadores operacionais
      expect(json.metrics).toHaveProperty("instanciasComErro");
      expect(json.metrics).toHaveProperty("campanhasComFalha");
      expect(json.metrics).toHaveProperty("leadsFilaX1Pendentes");
      expect(json.metrics).toHaveProperty("chipsComAvisoDatacenter");

      // Verifica que conversasHoje veio da contagem leve em sessions
      expect(json.metrics.conversasHoje).toBe(7);
    });
  });

  describe("4. inbox/conversations: Redução Drástica de Payload em photos", () => {
    it("projeta no máximo 1 thumbnail em photos, eliminando o array pesado do Google Maps", async () => {
      mocks.requireClientId.mockResolvedValueOnce({
        ok: true,
        clientId: "tenant-inbox-1",
        isAdmin: false,
      });

      const heavyLeads = [
        {
          id: 1,
          remoteJid: "5511999990001@s.whatsapp.net",
          telefone: "5511999990001",
          nome_negocio: "Pizzaria A",
          status: "novo",
          // Array pesado do Google Maps (5 fotos)
          photos: [
            "https://maps.googleapis.com/photo-thumb-1.jpg",
            "https://maps.googleapis.com/photo-heavy-2.jpg",
            "https://maps.googleapis.com/photo-heavy-3.jpg",
            "https://maps.googleapis.com/photo-heavy-4.jpg",
            "https://maps.googleapis.com/photo-heavy-5.jpg",
          ],
          created_at: new Date().toISOString(),
        },
        {
          id: 2,
          remoteJid: "5511999990002@s.whatsapp.net",
          telefone: "5511999990002",
          nome_negocio: "Mecânica B",
          status: "contatado",
          photos: null,
          created_at: new Date().toISOString(),
        },
      ];

      mocks.from.mockImplementation((table: string) => {
        const query: any = {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockImplementation(() => {
            if (table === "leads_extraidos") {
              return Promise.resolve({ data: heavyLeads, error: null });
            }
            if (table === "sessions") {
              return Promise.resolve({ data: [], error: null });
            }
            if (table === "chats_dashboard") {
              return Promise.resolve({ data: [], error: null });
            }
            return Promise.resolve({ data: [], error: null });
          }),
        };
        return query;
      });

      const { GET } = await import("@/app/api/inbox/conversations/route");
      const req = new NextRequest("http://localhost/api/inbox/conversations?mode=full");
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.ok).toBe(true);
      expect(json.leads).toBeDefined();
      expect(json.leads).toHaveLength(2);

      // Lead 1: apenas 1 foto de thumbnail
      expect(json.leads[0].photos).toEqual(["https://maps.googleapis.com/photo-thumb-1.jpg"]);
      expect(json.leads[0].photos).toHaveLength(1);

      // Lead 2: array vazio
      expect(json.leads[1].photos).toEqual([]);
    });
  });
});
