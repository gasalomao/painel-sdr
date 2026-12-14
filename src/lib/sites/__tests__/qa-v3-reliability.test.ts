// @vitest-environment node
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_KEYS, type AiKeys } from "@/lib/ai-keys";
import type { supabaseAdmin } from "@/lib/supabase_admin";

const hoisted = vi.hoisted(() => ({
  getAiKeys: vi.fn<() => Promise<AiKeys>>(),
  runOpenCodeHeadless: vi.fn(),
  executeOpenCodeBridgeChat: vi.fn(),
  resolveAutonomousPreviewModels: vi.fn(),
  provisionLeadWorkspace: vi.fn(),
  deployToVercel: vi.fn(),
  uploadPreviewZipArchive: vi.fn(),
  createTrackedPreviewUrl: vi.fn(),
  isSitePreviewAllowedForLead: vi.fn(),
  guardTenantAiQuota: vi.fn(),
  isClientAdminCached: vi.fn(),
  logTokenUsage: vi.fn(),
  sendMessage: vi.fn(),
  enqueueScheduledPreviewDelivery: vi.fn(),
  promoteLeadBySystemSignal: vi.fn(),
}));

vi.mock("@/lib/ai-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-keys")>();
  return {
    ...actual,
    getAiKeys: () => hoisted.getAiKeys(),
  };
});

vi.mock("@/lib/sites/opencode-runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/opencode-runner")>();
  return {
    ...actual,
    runOpenCodeHeadless: (...args: unknown[]) => hoisted.runOpenCodeHeadless(...args),
  };
});

vi.mock("@/lib/sites/opencode-bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/opencode-bridge")>();
  return {
    ...actual,
    executeOpenCodeBridgeChat: (...args: unknown[]) => hoisted.executeOpenCodeBridgeChat(...args),
  };
});

vi.mock("@/lib/sites/autonomous-models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/autonomous-models")>();
  return {
    ...actual,
    resolveAutonomousPreviewModels: (...args: unknown[]) =>
      hoisted.resolveAutonomousPreviewModels(...args),
  };
});

vi.mock("@/lib/sites/workspace-provisioner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/workspace-provisioner")>();
  return {
    ...actual,
    provisionLeadWorkspace: (...args: unknown[]) => hoisted.provisionLeadWorkspace(...args),
  };
});

vi.mock("@/lib/sites/vercel-deployer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/vercel-deployer")>();
  return {
    ...actual,
    deployToVercel: (...args: unknown[]) => hoisted.deployToVercel(...args),
  };
});

vi.mock("@/lib/sites/preview-archive", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sites/preview-archive")>();
  return {
    ...actual,
    uploadPreviewZipArchive: (...args: unknown[]) => hoisted.uploadPreviewZipArchive(...args),
  };
});

vi.mock("@/lib/preview-tracking", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/preview-tracking")>();
  return {
    ...actual,
    createTrackedPreviewUrl: (...args: unknown[]) => hoisted.createTrackedPreviewUrl(...args),
  };
});

vi.mock("@/lib/sites/preview-policy", () => ({
  isSitePreviewAllowedForLead: (...args: unknown[]) => hoisted.isSitePreviewAllowedForLead(...args),
  resolveSitePreviewPolicyForLeads: vi.fn(async () => new Map()),
}));

vi.mock("@/lib/ai-quota-guard", () => ({
  guardTenantAiQuota: (...args: unknown[]) => hoisted.guardTenantAiQuota(...args),
}));

vi.mock("@/lib/saas-limits", () => ({
  isClientAdminCached: (...args: unknown[]) => hoisted.isClientAdminCached(...args),
}));

vi.mock("@/lib/token-usage", () => ({
  logTokenUsage: (...args: unknown[]) => hoisted.logTokenUsage(...args),
}));

vi.mock("@/lib/channel", () => ({
  sendMessage: (...args: unknown[]) => hoisted.sendMessage(...args),
}));

vi.mock("@/lib/preview-delivery-queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/preview-delivery-queue")>();
  return {
    ...actual,
    enqueueScheduledPreviewDelivery: (...args: unknown[]) =>
      hoisted.enqueueScheduledPreviewDelivery(...args),
  };
});

vi.mock("@/lib/organizer-realtime", () => ({
  promoteLeadBySystemSignal: (...args: unknown[]) => hoisted.promoteLeadBySystemSignal(...args),
}));

import {
  detectImpeccableAntiPatterns,
  parseImpeccableDetectOutput,
  runImpeccableFirstViewport,
  sanitizeHtmlForImpeccable,
} from "../impeccable-detector";
import {
  OVERUSED_FONT_RE,
  buildQualityCorrectionPrompt,
  scanHtmlStatic,
  summarizeDetectorFindings,
} from "../site-quality-gate";
import {
  HARDENED_CHROMIUM_ARGS,
  QA_VIEWPORTS,
  auditViewports,
  buildHardenedChromiumEnv,
  closeBrowserWithTimeout,
  critiqueWithVision,
  findChromeExecutable,
  inspectLocalHtmlGeometry,
  launchHardenedChromium,
  withBrowserSemaphore,
} from "../qa-inspector";
import {
  DEFAULT_LOCAL_BUILD_TIMEOUT_MS,
  DEFAULT_LOCAL_QA_MAX_LOOPS,
  DEFAULT_LOCAL_REPAIR_TIMEOUT_MS,
  computeViolationWeight,
  createQaBrowserSession,
  generateSiteWithAutoCorrection,
  resolveLocalQaTimeouts,
  writeApprovedDesignMdIfMissing,
} from "../site-generation-loop";
import {
  SMOKE_CHECK_BACKOFF_MS,
  SMOKE_CHECK_HEAD_CONCURRENCY,
  verifyDeployedSiteSmoke,
} from "../vercel-deployer";
import {
  processSingleLeadPreview,
  resolvePreviewAgentOptions,
} from "../autonomous-worker-engine";

function makeInMemorySupabase(init?: {
  leads?: Array<Record<string, unknown>>;
  channelConnections?: Array<Record<string, unknown>>;
  agentSettings?: Array<Record<string, unknown>>;
}) {
  const state = {
    leads: init?.leads ?? [],
    channelConnections: init?.channelConnections ?? [],
    agentSettings: init?.agentSettings ?? [],
  };

  type Filter = { op: "eq" | "in" | "is" | "not" | "lt"; col: string; val: unknown };

  const applyFilters = (rows: Array<Record<string, unknown>>, filters: Filter[]) =>
    rows.filter((row) =>
      filters.every((f) => {
        const val = row[f.col];
        if (f.op === "eq") return String(val ?? "") === String(f.val ?? "");
        if (f.op === "in" && Array.isArray(f.val)) return f.val.map(String).includes(String(val ?? ""));
        if (f.op === "is") return f.val === null ? val == null : val === f.val;
        if (f.op === "not") return f.val === null ? val != null : val !== f.val;
        if (f.op === "lt") return Number(val ?? 0) < Number(f.val);
        return true;
      })
    );

  const client = {
    from(table: string) {
      const filters: Filter[] = [];
      let updatePayload: Record<string, unknown> | null = null;
      let insertPayload: Record<string, unknown> | null = null;

      const exec = () => {
        if (table === "leads_extraidos") {
          const matched = applyFilters(state.leads, filters);
          if (updatePayload) {
            for (const row of matched) Object.assign(row, updatePayload);
            return { data: matched[0] ?? null, error: null };
          }
          return { data: matched, error: null };
        }
        if (table === "channel_connections") {
          return { data: applyFilters(state.channelConnections, filters), error: null };
        }
        if (table === "agent_settings") {
          return { data: applyFilters(state.agentSettings, filters), error: null };
        }
        if (table === "automation_logs" && insertPayload) {
          return { data: insertPayload, error: null };
        }
        return { data: null, error: null };
      };

      const chain = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          filters.push({ op: "eq", col, val });
          return chain;
        },
        in: (col: string, val: unknown) => {
          filters.push({ op: "in", col, val });
          return chain;
        },
        is: (col: string, val: unknown) => {
          filters.push({ op: "is", col, val });
          return chain;
        },
        not: (col: string, _op2: string, val: unknown) => {
          filters.push({ op: "not", col, val });
          return chain;
        },
        lt: (col: string, val: unknown) => {
          filters.push({ op: "lt", col, val });
          return chain;
        },
        order: () => chain,
        limit: () => chain,
        update: (payload: Record<string, unknown>) => {
          updatePayload = payload;
          return chain;
        },
        insert: (payload: Record<string, unknown>) => {
          insertPayload = payload;
          return Promise.resolve(exec());
        },
        maybeSingle: () => {
          const res = exec();
          if (Array.isArray(res.data)) {
            return Promise.resolve({ data: res.data[0] ?? null, error: null });
          }
          return Promise.resolve(res);
        },
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(exec()).then(resolve),
      };
      return chain;
    },
  };

  return { state, supabase: client as unknown as typeof supabaseAdmin };
}

function buildHealthyV3Html(overrides?: {
  cssExtra?: string;
  bodyExtra?: string;
  heroExtra?: string;
  h1Style?: string;
  omitHeroCta?: boolean;
  scriptExtra?: string;
}): string {
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>Clínica Alvorada</title>
  <style>
    :root {
      --surface-bg: #0f1412;
      --surface-card: #161d19;
      --ink-primary: #f4f7f5;
      --accent-primary: #10b981;
      --font-display: 'Bricolage Grotesque', Arial, sans-serif;
      --font-body: 'Manrope', system-ui, sans-serif;
    }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; overflow-x: clip; background: var(--surface-bg); color: var(--ink-primary); font-family: var(--font-body); font-size: 16px; line-height: 1.6; }
    body { padding: 24px 0; }
    h1, h2, h3 { font-family: var(--font-display); line-height: 1.15; }
    h1 { font-size: clamp(2.25rem, 4.5vw, 3.5rem); ${overrides?.h1Style ?? ""} }
    h2 { font-size: clamp(1.75rem, 3vw, 2.25rem); }
    h3 { font-size: 1.35rem; }
    section { padding: 4rem 1.5rem; min-height: 360px; }
    .hero { min-height: 520px; display: flex; flex-direction: column; justify-content: center; gap: 1.25rem; }
    .cta-btn { display: inline-flex; align-items: center; padding: 0.875rem 1.5rem; background: var(--accent-primary); color: #08130e; text-decoration: none; border-radius: 10px; font-weight: 700; transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1); width: fit-content; }
    .service-card { background: var(--surface-card); padding: 1.5rem; border-radius: 12px; border: 1px solid #26312b; }
    .service-card[hidden] { display: none; }
    .card-link { display: block; height: 260px; padding: 1.5rem; background: #1c2420; color: inherit; text-decoration: none; }
    blockquote { padding: 40px; }
    li { padding: 36px 12px; }
    figcaption { padding: 36px 8px; }
    @media (prefers-reduced-motion: reduce) {
      .cta-btn { transition: none; }
    }
    ${overrides?.cssExtra ?? ""}
  </style>
</head>
<body>
  <main>
    <section id="hero" class="hero">
      <h1>Atendimento Especializado com Tecnologia Real</h1>
      <p>Equipe dedicada e diagnóstico preciso para cada paciente.</p>
      ${overrides?.omitHeroCta ? "" : '<a class="cta-btn" href="https://wa.me/5511999990000">Agendar pelo WhatsApp</a>'}
      ${overrides?.heroExtra ?? ""}
    </section>
    <section id="servicos">
      <h2>Nossos Serviços</h2>
      <div class="service-card"><h3>Avaliação</h3><p>Diagnóstico detalhado.</p></div>
      <div class="service-card" hidden><h3>Oculto por filtro</h3></div>
      <a class="card-link" href="#faq"><strong>Card clicável alto (&gt;240px em &lt;a&gt;)</strong></a>
      <blockquote>Depoimento com padding generoso</blockquote>
      <ul><li>Item com padding generoso</li></ul>
      <figure><figcaption>Legenda espaçada</figcaption></figure>
      <div role="tablist"><button role="tab" data-tab="a">A</button></div>
    </section>
    <section id="faq">
      <h2>Perguntas Frequentes</h2>
      <details><summary>Como funciona?</summary><p>Atendimento rápido.</p></details>
    </section>
    ${overrides?.bodyExtra ?? ""}
  </main>
  <footer><p>Clínica Alvorada — Todos os direitos reservados.</p></footer>
  ${overrides?.scriptExtra ? `<script>${overrides.scriptExtra}</script>` : ""}
</body>
</html>`;
}

describe("QA V3 Reliability Suite", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  const createdDirs: string[] = [];

  async function mkTmp(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    createdDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.OPENCODE_BUILD_TIMEOUT_MS;
    delete process.env.OPENCODE_REPAIR_TIMEOUT_MS;
    delete process.env.SITE_QA_MAX_LOOPS;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;

    hoisted.getAiKeys.mockResolvedValue({ ...EMPTY_KEYS });
    hoisted.resolveAutonomousPreviewModels.mockResolvedValue({
      buildModelRef: "openrouter:anthropic/claude-sonnet-4",
      repairModelRef: "openrouter:anthropic/claude-sonnet-4",
      qaModelRef: "openrouter:google/gemini-2.5-flash",
      smallModelRef: "openrouter:google/gemini-2.5-flash",
      providerLabel: "OpenRouter",
      compatible: true,
    });
    hoisted.isSitePreviewAllowedForLead.mockResolvedValue(true);
    hoisted.guardTenantAiQuota.mockResolvedValue({ allowed: true });
    hoisted.isClientAdminCached.mockResolvedValue(true);
    hoisted.logTokenUsage.mockResolvedValue(undefined);
    hoisted.sendMessage.mockResolvedValue({ ok: true, messageId: "msg-v3" });
    hoisted.enqueueScheduledPreviewDelivery.mockResolvedValue({ ok: true });
    hoisted.promoteLeadBySystemSignal.mockResolvedValue({ promoted: true });
    hoisted.uploadPreviewZipArchive.mockResolvedValue({
      bucket: "site-previews-zips",
      path: "tenant-v3/lead-1/v1.zip",
      fileName: "site.zip",
      sizeBytes: 500,
      sha256: "sha-v3",
      filesCount: 2,
      photosCount: 1,
      createdAt: "2026-12-10T12:00:00.000Z",
      source: "worker_upload",
    });
    hoisted.createTrackedPreviewUrl.mockResolvedValue({
      tracked: true,
      token: "tok-v3",
      trackedUrl: "https://painel.test/p/tok-v3",
      record: { expiresAt: "2026-12-15T00:00:00.000Z" },
    });
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    for (const dir of createdDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("1. impeccable-detector: corrige severidade invertida (--json: error/warning bloqueiam, advisory não bloqueia) e expõe findings estruturados", async () => {
    const sampleJson = JSON.stringify([
      {
        antipattern: "overused-font",
        severity: "warning",
        selector: "body",
        snippet: "Primary font: inter",
        description: "Inter is overused. Choose a distinctive face.",
      },
      {
        rule: "low-contrast",
        severity: "error",
        selector: ".cta-btn",
        message: "Contrast 2.4:1 below WCAG AA 4.5:1",
      },
      {
        antipattern: "em-dash-overuse",
        severity: "advisory",
        advisory: true,
        snippet: "Too many em dashes",
        description: "Editorial advisory only.",
      },
      {
        antipattern: "straggler",
        severity: "warning",
        advisory: true,
        selector: "h2.sub",
        message: "Advisory widow word",
      },
    ]);

    const parsed = parseImpeccableDetectOutput(sampleJson);
    expect(parsed.issuesCount).toBe(4);
    expect(parsed.blockingIssues).toBe(2);
    expect(parsed.advisoryIssues).toBe(2);
    expect(parsed.issues).toEqual(["overused-font", "low-contrast"]);
    expect(parsed.findings).toHaveLength(4);
    expect(parsed.findings[0]).toMatchObject({
      rule: "overused-font",
      severity: "warning",
      selector: "body",
      advisory: false,
    });
    expect(parsed.findings[1]).toMatchObject({
      rule: "low-contrast",
      severity: "error",
      selector: ".cta-btn",
      message: "Contrast 2.4:1 below WCAG AA 4.5:1",
      advisory: false,
    });
    expect(parsed.findings[2]).toMatchObject({
      rule: "em-dash-overuse",
      severity: "advisory",
      advisory: true,
    });
    expect(parsed.findings[3]).toMatchObject({
      rule: "straggler",
      severity: "advisory",
      advisory: true,
    });

    // Apenas advisory => clean: true, blockingIssues: 0
    const onlyAdvisory = parseImpeccableDetectOutput(
      JSON.stringify([{ antipattern: "bounce-easing", severity: "advisory", advisory: true, snippet: ".hero" }])
    );
    expect(onlyAdvisory.blockingIssues).toBe(0);
    expect(onlyAdvisory.advisoryIssues).toBe(1);
    expect(onlyAdvisory.issues).toEqual([]);

    // summarizeDetectorFindings consome JSON estruturado e ignora advisories
    const summary = summarizeDetectorFindings(sampleJson);
    expect(summary).toContain("[overused-font]");
    expect(summary).toContain("[low-contrast]");
    expect(summary).toContain(".cta-btn");
    expect(summary).not.toContain("em-dash-overuse");
    expect(summary).not.toContain("straggler");

    // Execução real contra o binário oficial com --json + runImpeccableFirstViewport fail-open
    const tmp = await mkTmp("qa-v3-detect-");
    const htmlPath = path.join(tmp, "index.html");
    await fs.writeFile(
      htmlPath,
      '<!doctype html><html><head><style>body{font-family:"Inter",sans-serif;font-size:16px}</style></head><body><h1>Test</h1></body></html>',
      "utf-8"
    );
    const liveRes = await detectImpeccableAntiPatterns(htmlPath, { strictMode: false });
    if (liveRes.findings.length > 0) {
      expect(liveRes.blockingIssues).toBeGreaterThanOrEqual(1);
      expect(liveRes.issues).toContain("overused-font");
      expect(liveRes.clean).toBe(false);
    }

    const fv = await runImpeccableFirstViewport(htmlPath, path.join(tmp, "fv-out"), { timeoutMs: 10_000 });
    expect(fv.ok).toBe(true);
  });

  it("2. sanitizeHtmlForImpeccable aposentado: preserva .service-card[hidden], fontes originais, border-left, text-shadow e padding", () => {
    const eraDoGeloHtml = `<!doctype html>
<html>
<head>
<style>
  .hero-title { font-family: 'Inter', sans-serif; text-shadow: 0 2px 12px rgba(0,0,0,0.4); }
  .service-card { display: grid; padding: 1.25rem; border-left: 4px solid #38bdf8; }
  .service-card[hidden] { display: none; }
</style>
</head>
<body>
  <div class="service-card">Serviço 1</div>
  <div class="service-card" hidden>Serviço filtrado</div>
</body>
</html>`;

    const sanitized = sanitizeHtmlForImpeccable(eraDoGeloHtml);
    expect(sanitized).toBe(eraDoGeloHtml);
    expect(sanitized).toContain(".service-card[hidden] { display: none; }");
    expect(sanitized).toContain(".service-card { display: grid; padding: 1.25rem; border-left: 4px solid #38bdf8; }");
    expect(sanitized).toContain("text-shadow: 0 2px 12px rgba(0,0,0,0.4);");
    expect(sanitized).not.toContain("DM Sans");
    expect(sanitized).not.toContain("Syne");
  });

  it("3. site-quality-gate: OVERUSED_FONT_RE só checa 1ª fonte da stack, permite fallback Arial/system-ui, remove recomendações clichê e flexibiliza motion", () => {
    expect(OVERUSED_FONT_RE.test("Inter")).toBe(true);
    expect(OVERUSED_FONT_RE.test("Instrument Serif")).toBe(true);
    expect(OVERUSED_FONT_RE.test("Montserrat")).toBe(true);
    expect(OVERUSED_FONT_RE.test("Bricolage Grotesque")).toBe(false);

    // Fallback Arial/system-ui após fonte autoral + cubic-bezier(0.22, 1, 0.36, 1) (sem 0.16,1,0.3,1 nem IntersectionObserver nem 10 seções nem form)
    const modernClean = buildHealthyV3Html();
    expect(
      scanHtmlStatic(modernClean, {
        buildStage: "preview",
        requirePhotos: false,
        requireInteractiveModules: true,
      })
    ).toEqual([]);

    // animation-timeline: view() também passa no motion gate flexível
    const viewTimelineHtml = modernClean.replace(
      "transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1);",
      "animation: rise 500ms ease-out both; animation-timeline: view();"
    );
    expect(
      scanHtmlStatic(viewTimelineHtml, {
        buildStage: "preview",
        requirePhotos: false,
        requireInteractiveModules: true,
      })
    ).toEqual([]);

    // Instrument Serif como 1ª fonte => bloqueado, e recomendação NÃO cita Instrument Serif / Syne / DM Sans / Outfit
    const bannedPrimary = modernClean.replace(
      "--font-display: 'Bricolage Grotesque', Arial, sans-serif;",
      "--font-display: 'Instrument Serif', Georgia, serif;"
    );
    const fontViolations = scanHtmlStatic(bannedPrimary, { buildStage: "preview" });
    const fontErr = fontViolations.find((v) => v.code === "banned-font");
    expect(fontErr).toBeDefined();
    expect(fontErr?.message).not.toMatch(/\b(?:Syne|DM Sans|Outfit)\b/i);
    expect(fontErr?.message).not.toMatch(/ex\.?:.*Instrument Serif/i);

    const prompt = buildQualityCorrectionPrompt(fontViolations, 1, 2);
    expect(prompt).not.toContain("DM Sans");
    expect(prompt).not.toContain("Syne");
  });

  it("4. qa-inspector: puppeteer-core puro (sem StealthPlugin), env Bookworm, SIGKILL fallback e Viewports 1440x900 + 390x844", async () => {
    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const qaCode = stripComments(
      await fs.readFile(path.resolve(process.cwd(), "src/lib/sites/qa-inspector.ts"), "utf-8")
    );
    const loopCode = stripComments(
      await fs.readFile(path.resolve(process.cwd(), "src/lib/sites/site-generation-loop.ts"), "utf-8")
    );
    expect(qaCode).toContain("puppeteer-core");
    expect(qaCode).not.toContain("puppeteer-extra");
    expect(qaCode).not.toContain("StealthPlugin");
    expect(qaCode).not.toContain("networkidle2");
    expect(loopCode).not.toContain("puppeteer-extra");
    expect(loopCode).not.toContain("StealthPlugin");
    expect(loopCode).not.toContain("networkidle2");

    expect(QA_VIEWPORTS.desktop).toMatchObject({ width: 1440, height: 900 });
    expect(QA_VIEWPORTS.mobile).toMatchObject({ width: 390, height: 844 });
    expect(HARDENED_CHROMIUM_ARGS).toEqual(
      expect.arrayContaining([
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--no-zygote",
        "--no-first-run",
        "--disable-crash-reporter",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-gpu",
      ])
    );

    const env = buildHardenedChromiumEnv("/tmp/qa-test-profile", { PATH: "/usr/bin" });
    expect(env.HOME).toBe("/tmp/qa-test-profile");
    expect(env.XDG_CONFIG_HOME).toBe("/tmp/qa-test-profile");
    expect(env.XDG_CACHE_HOME).toBe("/tmp/qa-test-profile");
    expect(env.CHROME_CRASHPAD_PIPE_NAME).toBe("");

    // Fallback SIGKILL quando browser.close() trava
    const killSpy = vi.fn(() => true);
    const hangingBrowser = {
      newPage: vi.fn(),
      close: () => new Promise<void>(() => {}),
      process: () => ({ pid: 999, kill: killSpy }),
    };
    await closeBrowserWithTimeout(hangingBrowser, 40);
    expect(killSpy).toHaveBeenCalledWith("SIGKILL");

    // Nunca retorna [] silenciosamente quando Chromium falha em alvo http(s) válido
    const prevExec = process.env.PUPPETEER_EXECUTABLE_PATH;
    process.env.PUPPETEER_EXECUTABLE_PATH = "/nonexistent/chromium-qa-v3";
    // Força erro no launcher real se executável não existir ou falhar
    const failedAudits = await auditViewports("http://127.0.0.1:1/unreachable", ["desktop", "mobile"]);
    process.env.PUPPETEER_EXECUTABLE_PATH = prevExec;
    expect(failedAudits).toHaveLength(2);
    expect(failedAudits[0].ok).toBe(false);
    expect(failedAudits[0].violations[0].code).toBe("qa-browser-failed");
  }, 30_000);

  it("5. qa-inspector (Chromium real): detecta stuck-invisible-content (opacity: 0), missing-hero-or-cta (H1 gigante / sem CTA), broken-images, overflow e js-runtime-error sem falsos positivos", async () => {
    const chrome = findChromeExecutable();
    if (!chrome) {
      return;
    }

    // Verifica que launchHardenedChromium limpa userDataDir em close()
    const handle = await launchHardenedChromium({ executablePath: chrome });
    const profileDir = handle.userDataDir;
    expect(await fs.stat(profileDir).then((s) => s.isDirectory()).catch(() => false)).toBe(true);
    await handle.close();
    expect(await fs.stat(profileDir).then(() => true).catch(() => false)).toBe(false);

    const tmp = await mkTmp("qa-v3-geom-");

    // Caso A: página saudável (com body padding 24px, blockquote/li/figcaption padding >32px e <a> alto >240px) => ZERO violações + 2 thumbnails JPEG!
    const cleanPath = path.join(tmp, "clean.html");
    await fs.writeFile(cleanPath, buildHealthyV3Html(), "utf-8");
    const cleanAudits = await inspectLocalHtmlGeometry(cleanPath, undefined, { captureScreenshots: true });
    expect(cleanAudits).toHaveLength(2);
    for (const audit of cleanAudits) {
      expect(audit.violations).toEqual([]);
      expect(audit.ok).toBe(true);
      expect(audit.screenshotBase64).toBeTruthy();
      expect(Buffer.from(audit.screenshotBase64!, "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
    }

    // Caso B: buraco preto [data-reveal] preso em opacity: 0 (Era do Gelo!)
    const stuckPath = path.join(tmp, "stuck.html");
    await fs.writeFile(
      stuckPath,
      buildHealthyV3Html({
        cssExtra: `.stuck-box { opacity: 0; height: 220px; width: 100%; background: #000; }`,
        bodyExtra: `<section class="stuck-section"><div class="stuck-box" data-reveal>Preso invisível</div></section>`,
      }),
      "utf-8"
    );
    const stuckAudits = await inspectLocalHtmlGeometry(stuckPath);
    expect(stuckAudits.some((a) => a.violations.some((v) => v.code === "stuck-invisible-content"))).toBe(true);

    // Caso C: H1 gigante (>75% da altura da dobra) empurrando o CTA para fora da 1ª dobra (Dra. Catarina!)
    const giantH1Path = path.join(tmp, "giant-h1.html");
    await fs.writeFile(
      giantH1Path,
      buildHealthyV3Html({
        h1Style: "min-height: 920px; font-size: 9rem; line-height: 1.2;",
      }),
      "utf-8"
    );
    const giantAudits = await inspectLocalHtmlGeometry(giantH1Path);
    expect(giantAudits.some((a) => a.violations.some((v) => v.code === "missing-hero-or-cta"))).toBe(true);

    // Caso D: erro JS runtime + imagem quebrada (HTTP 404) + overflow horizontal
    const brokenPath = path.join(tmp, "broken.html");
    await fs.writeFile(
      brokenPath,
      buildHealthyV3Html({
        cssExtra: `html, body { overflow-x: visible; } .wide-culprit { width: 2200px; height: 40px; }`,
        bodyExtra: `<section><div class="wide-culprit">Overflow</div><img src="fotos/nao-existe.jpg" alt="Quebrada" style="width:200px;height:120px"></section>`,
        scriptExtra: `throw new Error("boom-qa-v3");`,
      }),
      "utf-8"
    );
    const brokenAudits = await inspectLocalHtmlGeometry(brokenPath);
    const mobileAudit = brokenAudits.find((a) => a.viewport === "mobile");
    expect(mobileAudit?.violations.map((v) => v.code)).toEqual(
      expect.arrayContaining(["js-runtime-error", "broken-images", "horizontal-overflow"])
    );
    expect(mobileAudit?.brokenImages.some((src) => src.includes("nao-existe.jpg") && src.includes("404"))).toBe(true);
    expect(mobileAudit?.violations.find((v) => v.code === "horizontal-overflow")?.message).toContain(".wide-culprit");

    // Semáforo serializa chamadas concorrentes de inspectLocalHtmlGeometry sem deadlock
    process.env.BROWSER_MAX_CONCURRENCY = "1";
    let active = 0;
    let peak = 0;
    await Promise.all([
      withBrowserSemaphore(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active -= 1;
      }),
      withBrowserSemaphore(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active -= 1;
      }),
    ]);
    expect(peak).toBe(1);
  }, 60_000);

  it("6. critiqueWithVision envia Desktop + Mobile com max_tokens: 700, avalia Design Specificity e marca infraDegraded em 503 sem disparar reparo cego", async () => {
    let capturedPayload: Record<string, unknown> | null = null;
    hoisted.executeOpenCodeBridgeChat.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      capturedPayload = payload;
      return {
        ok: true,
        stream: false,
        status: 200,
        model: "google/gemini-2.5-flash",
        modelUsed: "google/gemini-2.5-flash",
        provider: "openrouter",
        providerLabel: "OpenRouter",
        modelRef: "openrouter:google/gemini-2.5-flash",
        headers: {},
        json: {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  score: 91,
                  designSpecificityScore: 89,
                  designSpecificityVerdict: "bespoke",
                  strengths: ["Hero proporcional", "Identidade autoral"],
                  weaknesses: [],
                  summary: "Site sob medida para a clínica.",
                }),
              },
            },
          ],
          usage: { prompt_tokens: 300, completion_tokens: 90, total_tokens: 390 },
        },
      };
    });

    const okVision = await critiqueWithVision({
      desktopScreenshotBase64: "REVTS1RPUA==",
      mobileScreenshotBase64: "TU9CSUxF",
      leadName: "Clínica Alvorada",
      niche: "Odontologia",
      qaModelRef: "openrouter:google/gemini-2.5-flash",
    });

    expect(okVision.score).toBe(91);
    expect(okVision.designSpecificityScore).toBe(89);
    expect(okVision.designSpecificityVerdict).toBe("bespoke");
    expect(okVision.infraDegraded).toBe(false);
    expect(capturedPayload?.max_tokens).toBe(700);
    const messages = capturedPayload?.messages as Array<{ content: Array<{ type: string; text?: string }> }>;
    const imageParts = messages[0].content.filter((p) => p.type === "image_url");
    expect(imageParts).toHaveLength(2);
    expect(messages[0].content[0].text).toContain("Design Specificity");

    // Erro 503 persistente após retry curto => infraDegraded: true (sem reparo cego!)
    hoisted.executeOpenCodeBridgeChat.mockResolvedValue({
      ok: false,
      stream: false,
      status: 503,
      providerLabel: "OpenRouter",
      modelUsed: "google/gemini-2.5-flash",
      error: "Service Unavailable",
    });

    const degraded = await critiqueWithVision({
      desktopScreenshotBase64: "REVTS1RPUA==",
      mobileScreenshotBase64: "TU9CSUxF",
      leadName: "Clínica Alvorada",
      niche: "Odontologia",
      qaModelRef: "openrouter:google/gemini-2.5-flash",
    });
    expect(degraded.score).toBe(0);
    expect(degraded.infraDegraded).toBe(true);
    expect(degraded.infraError).toContain("503");

    // No loop de geração: Vision infraDegraded NÃO dispara reparo cego no OpenCode e ainda grava DESIGN.md pós-aprovação!
    const tmp = await mkTmp("qa-v3-infra-");
    const mockBrowser = {
      newPage: vi.fn(async () => ({
        setViewport: vi.fn(async () => {}),
        goto: vi.fn(async () => {}),
        evaluate: vi.fn(async () => ({
          violations: [],
          totalImages: 0,
          brokenImages: [],
          whatsappLinks: ["https://wa.me/5511999990000"],
          hasHorizontalOverflow: false,
          title: "Clínica Alvorada",
          hasH1: true,
          keyframes: 1,
        })),
        screenshot: vi.fn(async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
        close: vi.fn(async () => {}),
      })),
      close: vi.fn(async () => {}),
    };

    hoisted.runOpenCodeHeadless.mockImplementationOnce(async (opts: { workspaceDir: string }) => {
      await fs.writeFile(path.join(opts.workspaceDir, "index.html"), buildHealthyV3Html(), "utf-8");
      return {
        success: true,
        generatedFiles: ["index.html"],
        stdout: "",
        stderr: "",
        durationMs: 120,
        skillActivated: true,
      };
    });

    const genRes = await generateSiteWithAutoCorrection({
      workspaceDir: tmp,
      leadName: "Clínica Alvorada",
      niche: "Odontologia",
      qaModelRef: "openrouter:google/gemini-2.5-flash",
      enableVisionCritique: true,
      browserSession: createQaBrowserSession(async () => mockBrowser),
    });

    expect(genRes.success).toBe(true);
    expect(genRes.attempts).toBe(1);
    expect(hoisted.runOpenCodeHeadless).toHaveBeenCalledTimes(1);
    expect(genRes.visionCritique?.infraDegraded).toBe(true);
    expect(genRes.localQaReport?.infraDegraded).toBe(true);

    // Pós-aprovação gravou DESIGN.md leve com tokens/fontes reais
    const designMd = await fs.readFile(path.join(tmp, "DESIGN.md"), "utf-8");
    expect(designMd).toContain("--surface-bg: #0f1412");
    expect(designMd).toContain("Bricolage Grotesque");
    expect(await writeApprovedDesignMdIfMissing(tmp)).toBe(false);
  });

  it("7. site-generation-loop: maxLoops=2 padrão, rollback em regressão de repair, nunca força nextMode='build' por skillActivated=false", async () => {
    expect(DEFAULT_LOCAL_QA_MAX_LOOPS).toBe(2);
    expect(DEFAULT_LOCAL_BUILD_TIMEOUT_MS).toBe(480_000);
    expect(DEFAULT_LOCAL_REPAIR_TIMEOUT_MS).toBe(180_000);
    expect(resolveLocalQaTimeouts()).toEqual({ buildTimeoutMs: 480_000, repairTimeoutMs: 180_000 });

    const tmp = await mkTmp("qa-v3-rollback-");
    const v1Html = buildHealthyV3Html({
      // 1 violação leve (fonte banida -> peso 4)
      cssExtra: "h2 { font-family: 'Inter', sans-serif; }",
    });
    const worseV2Html = `<style>:root { --broken: ;;; { </style><html><body></body></html>`; // css-invalid -> peso 10 (regressão!)

    const observedModes: Array<string | undefined> = [];
    const observedTimeouts: Array<number | undefined> = [];

    hoisted.runOpenCodeHeadless.mockImplementation(
      async (opts: { workspaceDir: string; mode?: string; timeoutMs?: number }) => {
        observedModes.push(opts.mode);
        observedTimeouts.push(opts.timeoutMs);
        if (observedModes.length === 1) {
          await fs.writeFile(path.join(opts.workspaceDir, "index.html"), v1Html, "utf-8");
        } else {
          await fs.writeFile(path.join(opts.workspaceDir, "index.html"), worseV2Html, "utf-8");
        }
        return {
          success: true,
          generatedFiles: ["index.html"],
          stdout: "",
          stderr: "",
          durationMs: 80,
          // Mesmo com skillActivated=false, NÃO pode forçar nextMode="build"!
          skillActivated: false,
        };
      }
    );

    const res = await generateSiteWithAutoCorrection({
      workspaceDir: tmp,
      leadName: "Rollback Test",
      niche: "Serviços",
      enableVisionCritique: false,
      browserSession: createQaBrowserSession(async () => null),
    });

    expect(res.success).toBe(false);
    expect(res.rolledBack).toBe(true);
    // 1 build + 1 repair (saiu imediatamente no rollback sem desperdiçar o 2º repair!)
    expect(observedModes).toEqual(["build", "repair"]);
    expect(observedTimeouts).toEqual([480_000, 180_000]);

    // index.html foi restaurado para o melhor snapshot (v1Html) e index.html.prev foi limpo!
    const finalHtml = await fs.readFile(path.join(tmp, "index.html"), "utf-8");
    expect(finalHtml).toBe(v1Html);
    expect(await fs.stat(path.join(tmp, "index.html.prev")).then(() => true).catch(() => false)).toBe(false);
    expect(computeViolationWeight([{ code: "css-invalid", message: "bad" }])).toBeGreaterThan(
      computeViolationWeight([{ code: "banned-font", message: "Inter" }])
    );
  });

  it("8. vercel-deployer: verifyDeployedSiteSmoke valida HTTP 200, X-Robots-Tag: noindex, HTML íntegro, HEAD paralelo (<=6) com backoff", async () => {
    expect(SMOKE_CHECK_BACKOFF_MS).toEqual([2_000, 4_000, 8_000]);
    expect(SMOKE_CHECK_HEAD_CONCURRENCY).toBe(6);

    let getCalls = 0;
    let activeHeads = 0;
    let peakHeads = 0;
    const headUrls: string[] = [];

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET") {
        getCalls += 1;
        // 1ª tentativa simula propagação CDN (HTTP 404); 2ª retorna 200 com X-Robots-Tag
        if (getCalls === 1) {
          return new Response("Not Ready", { status: 404 });
        }
        return new Response("<!doctype html><html><body><h1>No Ar</h1></body></html>", {
          status: 200,
          headers: { "X-Robots-Tag": "noindex, nofollow" },
        });
      }
      if (method === "HEAD") {
        headUrls.push(url);
        activeHeads += 1;
        peakHeads = Math.max(peakHeads, activeHeads);
        await new Promise((r) => setTimeout(r, 15));
        activeHeads -= 1;
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const photos = Array.from({ length: 10 }, (_, i) => `./fotos/foto-${String(i + 1).padStart(2, "0")}.jpg`);
    const smokeOk = await verifyDeployedSiteSmoke("https://clinica-v3.vercel.app", photos, {
      backoffMs: [5, 5, 5],
    });

    expect(smokeOk.ok).toBe(true);
    expect(smokeOk.status).toBe(200);
    expect(smokeOk.hasNoIndexHeader).toBe(true);
    expect(smokeOk.htmlValid).toBe(true);
    expect(smokeOk.checkedPhotos).toBe(10);
    expect(smokeOk.brokenPhotos).toEqual([]);
    expect(smokeOk.attempts).toBe(2);
    expect(headUrls).toHaveLength(10);
    expect(peakHeads).toBeLessThanOrEqual(6);

    // Falha quando imagem retorna 404 no HEAD ou X-Robots-Tag está ausente
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET") {
        return new Response("<!doctype html><html><body><h1>Sem noindex</h1></body></html>", {
          status: 200,
        });
      }
      if (String(input).includes("foto-02.jpg")) {
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const smokeFail = await verifyDeployedSiteSmoke(
      "https://clinica-v3.vercel.app",
      ["fotos/foto-01.jpg", "fotos/foto-02.jpg"],
      { backoffMs: [1] }
    );
    expect(smokeFail.ok).toBe(false);
    expect(smokeFail.hasNoIndexHeader).toBe(false);
    expect(smokeFail.brokenPhotos).toHaveLength(1);
    expect(smokeFail.brokenPhotos[0].path).toBe("fotos/foto-02.jpg");
    expect(smokeFail.brokenPhotos[0].status).toBe(404);
    expect(smokeFail.error).toContain("X-Robots-Tag: noindex ausente");
    expect(smokeFail.error).toContain("foto-02.jpg");
  });

  it("9. autonomous-worker-engine: limpa last_error=null no claim e na aprovação, isola origin='manual' contra agente WhatsApp fallback e usa smoke check pós-deploy sem timeoutMs 1_500_000", async () => {
    const workerSrc = await fs.readFile(
      path.resolve(process.cwd(), "src/lib/sites/autonomous-worker-engine.ts"),
      "utf-8"
    );
    expect(workerSrc).not.toContain("1_500_000");
    expect(workerSrc).not.toContain("inspectAutonomousSitePreview");

    // 1. resolvePreviewAgentOptions: origin="manual" sem instanceName NÃO herda site_preview_build_model do 1º agente WhatsApp
    const { supabase: sbFallback } = makeInMemorySupabase({
      agentSettings: [
        {
          id: 10,
          client_id: "tenant-iso",
          options: {
            site_preview_build_model: "openrouter:agente-whatsapp-antigo",
            site_preview_delivery_timing: "immediate",
          },
        },
      ],
    });
    const manualOpts = await resolvePreviewAgentOptions(sbFallback!, "tenant-iso", null, {
      origin: "manual",
    });
    expect(manualOpts.rawOptions).toEqual({});
    expect(manualOpts.rawOptions.site_preview_build_model).toBeUndefined();

    // Para origin="whatsapp", fallback de agente continua funcionando normalmente
    const waOpts = await resolvePreviewAgentOptions(sbFallback!, "tenant-iso", null, {
      origin: "whatsapp",
    });
    expect(waOpts.rawOptions.site_preview_build_model).toBe("openrouter:agente-whatsapp-antigo");

    // 2. Fluxo completo de aprovação (testMode + lead real) limpando last_error fantasma e respeitando modelo global de /sites!
    const valid1x1Png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64"
    );
    const wsDir = await mkTmp("qa-v3-worker-ws-");
    await fs.writeFile(
      path.join(wsDir, "index.html"),
      buildHealthyV3Html({ bodyExtra: '<img src="fotos/foto-01.png" alt="Fachada" width="200" height="120">' }),
      "utf-8"
    );
    await fs.mkdir(path.join(wsDir, "fotos"), { recursive: true });
    await fs.writeFile(path.join(wsDir, "fotos", "foto-01.png"), valid1x1Png);

    hoisted.provisionLeadWorkspace.mockResolvedValue({
      workspaceDir: wsDir,
      photosDir: path.join(wsDir, "fotos"),
      txtPath: path.join(wsDir, "INFORMACOES-DO-NEGOCIO.txt"),
      photosCount: 1,
      insights: {
        linksAgendamento: [],
        regrasPix: [],
        diferenciaisServicos: [],
        restricoesAtendimento: [],
        mensagensIntegraisCliente: [],
        rawSummary: "",
      },
      leadData: { nomeNegocio: "Era do Gelo Refrigeração" },
    });

    hoisted.runOpenCodeHeadless.mockImplementation(async (opts: { workspaceDir: string }) => {
      await fs.writeFile(
        path.join(opts.workspaceDir, "index.html"),
        buildHealthyV3Html({ bodyExtra: '<img src="fotos/foto-01.png" alt="Fachada" width="200" height="120">' }),
        "utf-8"
      );
      return {
        success: true,
        generatedFiles: ["index.html"],
        stdout: "",
        stderr: "",
        durationMs: 250,
        skillActivated: true,
      };
    });

    hoisted.deployToVercel.mockResolvedValue({
      success: true,
      url: "https://era-do-gelo.vercel.app",
      targetUrl: "https://era-do-gelo.vercel.app",
      deploymentId: "dpl_era_v3",
      projectName: "era-do-gelo",
      buildStage: "preview",
    });

    // Mock HTTP do smoke check pós-deploy (GET 200 + X-Robots-Tag: noindex + HEAD 200 em foto-01.jpg)
    const smokeRequests: Array<{ method: string; url: string }> = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      smokeRequests.push({ method, url });
      if (method === "GET") {
        return new Response("<!doctype html><html><body><h1>Era do Gelo</h1></body></html>", {
          status: 200,
          headers: { "X-Robots-Tag": "noindex, nofollow" },
        });
      }
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    // Vision local aprova
    hoisted.executeOpenCodeBridgeChat.mockResolvedValue({
      ok: true,
      stream: false,
      status: 200,
      model: "google/gemini-2.5-flash",
      modelUsed: "google/gemini-2.5-flash",
      provider: "openrouter",
      providerLabel: "OpenRouter",
      modelRef: "openrouter:google/gemini-2.5-flash",
      headers: {},
      json: {
        choices: [
          {
            message: {
              content: JSON.stringify({
                score: 90,
                designSpecificityScore: 88,
                designSpecificityVerdict: "bespoke",
                strengths: ["Limpo"],
                weaknesses: [],
                summary: "Aprovado no QA V3.",
              }),
            },
          },
        ],
      },
    });

    const manualLeadWithGhostError: Record<string, unknown> = {
      id: 951,
      client_id: "tenant-v3",
      remoteJid: "test-preview-951@local",
      telefone: null,
      nome_negocio: "Era do Gelo Refrigeração",
      ramo_negocio: "Refrigeração",
      previa_status: "PREVIA_RETRY_PENDENTE",
      previa_tentativas: 1,
      previa_error: "Erro fantasma da tentativa 1",
      business_details: {
        preview_job: {
          runId: "run-v3-951",
          origin: "manual",
          manualOverride: true,
          testMode: true,
          last_error: "qa-browser-failed da tentativa anterior",
        },
      },
    };

    const { supabase } = makeInMemorySupabase({
      leads: [manualLeadWithGhostError],
      channelConnections: [
        { client_id: "tenant-v3", instance_name: "wa-principal", status: "open", provider: "evolution", agent_id: 99 },
      ],
      agentSettings: [
        {
          id: 99,
          client_id: "tenant-v3",
          options: {
            site_preview_build_model: "openrouter:whatsapp-agent-should-not-hijack-manual",
            site_preview_delivery_timing: "immediate",
          },
        },
      ],
    });

    const ok = await processSingleLeadPreview(manualLeadWithGhostError, { supabase });
    expect(ok).toBe(true);
    expect(manualLeadWithGhostError.previa_status).toBe("PREVIA_PRONTA");
    expect(manualLeadWithGhostError.previa_error).toBeNull();

    // Verifica que resolveAutonomousPreviewModels recebeu agentOptions vazio ({}) e NÃO o modelo do agente WhatsApp!
    expect(hoisted.resolveAutonomousPreviewModels).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: "tenant-v3",
        agentOptions: {},
      })
    );

    // Verifica que last_error fantasma foi limpo para null!
    const bdAfter = manualLeadWithGhostError.business_details as {
      preview_job?: { last_error?: unknown; completed_at?: string };
    };
    expect(bdAfter.preview_job?.last_error).toBeNull();
    expect(bdAfter.preview_job?.completed_at).toBeTruthy();

    // Verifica que smoke check rodou GET na URL da Vercel + HEAD na foto usada
    expect(smokeRequests.some((r) => r.method === "GET" && r.url === "https://era-do-gelo.vercel.app")).toBe(true);
    expect(
      smokeRequests.some((r) => r.method === "HEAD" && r.url === "https://era-do-gelo.vercel.app/fotos/foto-01.png")
    ).toBe(true);

    // Limpa backupDir criado em storage/previews/951
    createdDirs.push(path.resolve(process.cwd(), "storage", "previews", "951"));
  }, 60_000);
});
