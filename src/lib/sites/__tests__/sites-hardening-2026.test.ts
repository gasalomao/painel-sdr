import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ai-keys", () => ({
  getAiKeys: vi.fn(async () => ({
    gemini: null,
    openrouter: null,
    openrouterKeys: [],
    gatewayBaseUrl: null,
    gatewayApiKey: null,
    gatewayFallbackModel: null,
    gatewayEndpoints: [],
    aiCombos: [],
    nvidia: null,
    nvidiaAccounts: [],
    defaultAiModel: null,
  })),
  invalidateAiKeysCache: vi.fn(),
}));

vi.mock("puppeteer-extra", () => ({
  default: {
    use: vi.fn(),
    launch: vi.fn(async () => {
      throw new Error("Puppeteer disabled in offline unit test");
    }),
  },
}));

vi.mock("puppeteer-extra-plugin-stealth", () => ({
  default: vi.fn(() => ({})),
}));

import { buildOpenCodeSpawnEnv } from "../opencode-runner";
import { auditViewports, critiqueWithVision, inspectAutonomousSitePreview } from "../qa-inspector";
import { deployToVercel } from "../vercel-deployer";
import { selectWebsiteModels } from "../models";
import { DEFAULT_WEBSITE_SETTINGS } from "../prompts";
import { getCleanStarterFiles } from "../starter";
import {
  resolveInstanceForLead,
  sendPingActiveMessage,
  startAutonomousSiteWorker,
} from "../autonomous-worker-engine";

describe("Site Studio Hardening & Bugfixes 2026", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.AUTONOMOUS_SITE_WORKER_ENABLED;
    delete process.env.ROUTER_BASE_URL;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("opencode-runner: buildOpenCodeSpawnEnv filtra segredos críticos e mantém allowlist mínima", () => {
    const env = buildOpenCodeSpawnEnv({
      PATH: "/usr/bin",
      HOME: "/home/worker",
      ROUTER_BASE_URL: "http://127.0.0.1:20128/v1",
      SUPABASE_SERVICE_ROLE_KEY: "sb-secret",
      AUTH_SECRET: "auth-secret",
      VERCEL_TOKEN: "vercel-secret",
      CLOUDFLARE_API_TOKEN: "cf-secret",
      E2B_API_KEY: "e2b-secret",
      OPENROUTER_API_KEY: "or-secret",
      INTERNAL_SECRET: "int-secret",
      MMZAP_WORKER_SECRET: "mmzap-secret",
    });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/worker");
    expect(env.ROUTER_BASE_URL).toBe("http://127.0.0.1:20128/v1");
    expect(env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    expect(env.AUTH_SECRET).toBeUndefined();
    expect(env.VERCEL_TOKEN).toBeUndefined();
    expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
    expect(env.E2B_API_KEY).toBeUndefined();
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
    expect(env.INTERNAL_SECRET).toBeUndefined();
    expect(env.MMZAP_WORKER_SECRET).toBeUndefined();
  });

  it("qa-inspector: bloqueia file://, respeita ROUTER_BASE_URL e falha fechado (score 0) quando Vision/Browser falham", async () => {
    const fileAudits = await auditViewports("file:///etc/passwd", ["desktop", "mobile"]);
    expect(fileAudits).toEqual([]);

    process.env.ROUTER_BASE_URL = "http://router.example.test:20128/v1";
    const calledUrls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      calledUrls.push(String(url));
      return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
    }) as unknown as typeof fetch;

    const vision = await critiqueWithVision({
      screenshotBase64: "ZmFrZQ==",
      leadName: "Clinica Teste",
      niche: "Saude",
    });
    expect(calledUrls.some((u) => u.startsWith("http://router.example.test:20128/v1/chat/completions"))).toBe(true);
    expect(vision.score).toBe(0);

    const noShot = await critiqueWithVision({});
    expect(noShot.score).toBe(0);

    const qa = await inspectAutonomousSitePreview({ url: "file:///etc/passwd", leadName: "X" });
    expect(qa.passed).toBe(false);
    expect(qa.score).toBe(0);
    expect(qa.error).toBeDefined();
  });

  it("vercel-deployer: usa allowlist estrita de extensões e isola nome do projeto por tenant + leadId", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "vercel-deploy-sec-"));
    try {
      await fs.writeFile(path.join(tmpDir, "index.html"), "<html><body><h1>Ok</h1></body></html>", "utf8");
      await fs.writeFile(path.join(tmpDir, "secret.pem"), "PRIVATE KEY", "utf8");
      await fs.writeFile(path.join(tmpDir, "dump.sqlite"), "SQLite", "utf8");
      await fs.writeFile(path.join(tmpDir, ".env.local"), "SECRET=1", "utf8");
      await fs.writeFile(path.join(tmpDir, "opencode.json"), "{}", "utf8");

      let deployPostBody: { name?: string; files?: Array<{ file: string }> } | null = null;
      globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).includes("/v13/deployments")) {
          deployPostBody = JSON.parse(String(init?.body || "{}"));
        }
        return new Response(JSON.stringify({ id: "dep-1", url: "preview-1.vercel.app" }), { status: 200 });
      }) as unknown as typeof fetch;

      const res = await deployToVercel({
        workspaceDir: tmpDir,
        projectName: "Oficina São José",
        clientId: "tenant-abc-1234",
        leadId: 42,
        token: "vercel-tok-test",
      });

      expect(res.success).toBe(true);
      expect(deployPostBody?.name).toBe("oficina-sao-jose-tenant-a-l42");
      const uploadedFiles = (deployPostBody?.files || []).map((f) => f.file);
      expect(uploadedFiles).toEqual(["index.html"]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("autonomous-worker: exige AUTONOMOUS_SITE_WORKER_ENABLED=true, isola tenant em resolveInstanceForLead e faz claim atômico", async () => {
    process.env.AUTONOMOUS_SITE_WORKER_ENABLED = "false";
    await expect(startAutonomousSiteWorker()).rejects.toThrow("AUTONOMOUS_SITE_WORKER_ENABLED");

    const mockNoFallbackSupabase: any = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        not: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({ data: null }),
      })),
    };
    const missingClientInst = await resolveInstanceForLead("5511999990000@s.whatsapp.net", null, mockNoFallbackSupabase);
    expect(missingClientInst).toBeNull();

    const alreadyClaimedDb: any = {
      from: vi.fn((table: string) => {
        if (table === "chats_dashboard") {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            not: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: { instance_name: "inst-1" } }),
          };
        }
        if (table === "leads_extraidos") {
          const chain: any = {
            update: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            is: vi.fn(() => chain),
            select: vi.fn(() => chain),
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          };
          return chain;
        }
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: null }),
        };
      }),
    };

    const sent = await sendPingActiveMessage(
      {
        id: 77,
        client_id: "tenant-1",
        remoteJid: "5511999991111@s.whatsapp.net",
        nome_negocio: "Clinica Idempotente",
        link_previa: "https://clinica.vercel.app",
      },
      alreadyClaimedDb,
      { skipWhatsApp: true }
    );
    expect(sent).toBe(false);
  });

  it("models, prompts e starter: bloqueia fallback silencioso pago em manual, defaults conservadores (016) e escape HTML/TSX", () => {
    const models = [
      { id: "gateway:fast", name: "Gateway Fast", provider: "gateway" as const, isFree: false, supportsTools: true },
      { id: "openrouter:paid/coder", name: "Paid Coder", provider: "openrouter" as const, isFree: false, supportsTools: true, pricing: { prompt: "0.001", completion: "0.002" } },
      { id: "openrouter:free/coder:free", name: "Free Coder", provider: "openrouter" as const, isFree: true, supportsTools: true, pricing: { prompt: "0", completion: "0" } },
    ];
    const selected = selectWebsiteModels(models, DEFAULT_WEBSITE_SETTINGS, "manual", "gateway:fast");
    expect(selected.map((m) => m.id)).not.toContain("openrouter:paid/coder");

    expect(DEFAULT_WEBSITE_SETTINGS.max_sites).toBe(10);
    expect(DEFAULT_WEBSITE_SETTINGS.max_runs_per_day).toBe(30);
    expect(DEFAULT_WEBSITE_SETTINGS.max_builds_per_day).toBe(20);
    expect(DEFAULT_WEBSITE_SETTINGS.max_deploys_per_day).toBe(10);
    expect(DEFAULT_WEBSITE_SETTINGS.max_tokens_per_month).toBe(1_000_000);

    const payload = `"><script>alert(1)</script>`;
    const starterFiles = getCleanStarterFiles({ name: payload } as any);
    expect(starterFiles["index.html"]).not.toContain("<script>alert(1)</script>");
    expect(starterFiles["index.html"]).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(starterFiles["src/App.tsx"]).not.toContain(`<h1>${payload}</h1>`);
    expect(starterFiles["src/App.tsx"]).toContain(`{${JSON.stringify(payload)}}`);
  });
});
