// @vitest-environment node
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWorkerPreflightCheck, type ProvidersCheckItem } from "../../../scripts/autonomous-site-worker";

const mocks = vi.hoisted(() => ({
  requireClientId: vi.fn(),
  isSitePreviewAllowedForLead: vi.fn(async () => true),
  processSingleLeadPreview: vi.fn(async () => true),
  startAutonomousSiteWorker: vi.fn(async () => undefined),
  tickScheduledPreviewDeliveries: vi.fn(async () => undefined),
  acquireDistributedTickLock: vi.fn(async () => ({ acquired: true, ownerId: "lock-1" })),
  releaseDistributedTickLock: vi.fn(async () => undefined),
}));

const dbState = {
  leadRow: null as Record<string, unknown> | null,
  updates: [] as Array<{ table: string; payload: Record<string, unknown>; eqs: Array<[string, unknown]> }>,
};

function makeSupabaseChain(table: string) {
  let op: "select" | "update" = "select";
  let payload: Record<string, unknown> = {};
  const eqs: Array<[string, unknown]> = [];

  const commit = () => {
    if (op === "update") {
      dbState.updates.push({ table, payload, eqs: [...eqs] });
      return { data: null, error: null };
    }
    if (table === "leads_extraidos") {
      return { data: dbState.leadRow, error: null };
    }
    return { data: null, error: null };
  };

  const chain: Record<string, unknown> = {
    select: () => chain,
    update: (p: Record<string, unknown>) => {
      op = "update";
      payload = p;
      return chain;
    },
    eq: (col: string, val: unknown) => {
      eqs.push([col, val]);
      return chain;
    },
    neq: () => chain,
    lt: () => chain,
    maybeSingle: async () => commit(),
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(commit()).then(resolve, reject),
  };
  return chain;
}

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from: (table: string) => makeSupabaseChain(table),
  },
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: mocks.requireClientId,
}));

vi.mock("@/lib/sites/preview-policy", () => ({
  isSitePreviewAllowedForLead: mocks.isSitePreviewAllowedForLead,
}));

vi.mock("@/lib/sites/autonomous-worker-engine", () => ({
  processSingleLeadPreview: mocks.processSingleLeadPreview,
  startAutonomousSiteWorker: mocks.startAutonomousSiteWorker,
}));

vi.mock("@/lib/preview-delivery-queue", () => ({
  tickScheduledPreviewDeliveries: mocks.tickScheduledPreviewDeliveries,
}));

vi.mock("@/lib/tick-lock", () => ({
  acquireDistributedTickLock: mocks.acquireDistributedTickLock,
  releaseDistributedTickLock: mocks.releaseDistributedTickLock,
}));

const repoRoot = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), "utf-8");
}

const providersOk = async (): Promise<ProvidersCheckItem> => ({
  checked: true,
  configured: ["openrouter"],
  compatible: true,
  buildModelRef: "openrouter:anthropic/claude-sonnet-4",
  repairModelRef: "openrouter:anthropic/claude-sonnet-4",
  qaModelRef: "openrouter:anthropic/claude-sonnet-4",
  providerLabel: "OpenRouter",
});

const providersNone = async (): Promise<ProvidersCheckItem> => ({
  checked: true,
  configured: [],
  compatible: false,
  buildModelRef: "",
  repairModelRef: "",
  qaModelRef: "",
  providerLabel: "Gemini",
  reason: "Nenhum modelo de IA configurado para o OpenCode.",
});

describe("Wave 3 — Preflight Fail-Fast (autonomous-site-worker)", () => {
  it("aprova quando opencode, impeccable engine-probe, chromium e provedores de IA respondem", async () => {
    const logs: string[] = [];
    const report = await runWorkerPreflightCheck({
      platform: "linux",
      env: {
        PUPPETEER_EXECUTABLE_PATH: "/usr/bin/chromium",
      },
      fileExists: (p) => p === "/usr/bin/chromium",
      resolveImpeccable: () => "/app/.opencode/skills/impeccable/scripts/impeccable",
      execCommand: async (cmd, args) => {
        if (cmd === "opencode" && args[0] === "--version") {
          return { exitCode: 0, stdout: "opencode 2.5.1\n", stderr: "" };
        }
        if (cmd.endsWith("impeccable") && args[0] === "engine-probe") {
          return { exitCode: 0, stdout: "impeccable-engine 0.1.42\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
      resolveProviders: providersOk,
      logger: {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
      },
    });

    expect(report.ok).toBe(true);
    expect(report.errors).toHaveLength(0);
    expect(report.opencode).toEqual({ ok: true, path: "opencode", version: "opencode 2.5.1" });
    expect(report.impeccable.ok).toBe(true);
    expect(report.impeccable.engineVersion).toBe("0.1.42");
    expect(report.chromium).toEqual({
      ok: true,
      path: "/usr/bin/chromium",
      detail: "PUPPETEER_EXECUTABLE_PATH",
    });
    expect(report.providers.compatible).toBe(true);
    expect(report.providers.configured).toEqual(["openrouter"]);
    expect(logs.some((l) => l.includes("preflight_ok"))).toBe(true);
    expect(logs.some((l) => l.includes("preflight_router_offline"))).toBe(false);
  });

  it("aborta fail-fast se opencode, impeccable ou chromium estiverem ausentes/quebrados", async () => {
    const errorsLogged: string[] = [];
    const report = await runWorkerPreflightCheck({
      platform: "linux",
      env: {},
      fileExists: () => false,
      resolveImpeccable: () => null,
      execCommand: async () => ({ exitCode: 127, stdout: "", stderr: "not found" }),
      resolveProviders: providersNone,
      logger: {
        info: () => undefined,
        warn: () => undefined,
        error: (m) => errorsLogged.push(m),
      },
    });

    expect(report.ok).toBe(false);
    expect(report.opencode.ok).toBe(false);
    expect(report.impeccable.ok).toBe(false);
    expect(report.chromium.ok).toBe(false);
    expect(report.providers.compatible).toBe(false);
    expect(report.errors.length).toBe(3);
    expect(errorsLogged.some((m) => m.includes("preflight_failed"))).toBe(true);
  });

  it("loga provedores indisponíveis de forma estruturada sem derrubar boot quando binários críticos estão ok", async () => {
    const warnings: string[] = [];
    const report = await runWorkerPreflightCheck({
      platform: "linux",
      env: {},
      fileExists: (p) => p === "/usr/bin/chromium",
      resolveImpeccable: () => "/app/.opencode/skills/impeccable/scripts/impeccable",
      execCommand: async (_cmd, args) => {
        if (args[0] === "--version") return { exitCode: 0, stdout: "2.5.1", stderr: "" };
        return { exitCode: 0, stdout: "impeccable-engine 0.1.42", stderr: "" };
      },
      resolveProviders: async () => {
        throw new Error("supabase offline");
      },
      logger: {
        info: () => undefined,
        warn: (m) => warnings.push(m),
        error: () => undefined,
      },
    });

    expect(report.ok).toBe(true);
    expect(report.providers.compatible).toBe(false);
    expect(report.providers.error).toBe("supabase offline");
    expect(warnings.some((w) => w.includes("preflight_providers_unavailable"))).toBe(true);
    expect(warnings.some((w) => w.includes("preflight_router_offline"))).toBe(false);
  });

  it("exige provedores compatíveis quando PREFLIGHT_REQUIRE_PROVIDERS=true", async () => {
    const report = await runWorkerPreflightCheck({
      platform: "linux",
      env: { PREFLIGHT_REQUIRE_PROVIDERS: "true" },
      fileExists: (p) => p === "/usr/bin/chromium",
      resolveImpeccable: () => "/app/.opencode/skills/impeccable/scripts/impeccable",
      execCommand: async (_cmd, args) => {
        if (args[0] === "--version") return { exitCode: 0, stdout: "2.5.1", stderr: "" };
        return { exitCode: 0, stdout: "impeccable-engine 0.1.42", stderr: "" };
      },
      resolveProviders: providersNone,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("provedor");
  });
});
describe("Wave 3 — Infraestrutura Docker, Compose e Canary CI", () => {
  it(".dockerignore permite apenas .opencode/skills/impeccable e .opencode/opencode.json mantendo outras skills ignoradas", () => {
    const dockerignore = readRepoFile(".dockerignore");
    expect(dockerignore).toContain(".opencode/*");
    expect(dockerignore).toContain("!.opencode/opencode.json");
    expect(dockerignore).toContain("!.opencode/skills");
    expect(dockerignore).toContain(".opencode/skills/*");
    expect(dockerignore).toContain("!.opencode/skills/impeccable");
    expect(dockerignore).toContain("!.opencode/skills/impeccable/**");

    const nextConfig = readRepoFile("next.config.ts");
    expect(nextConfig).toContain('"./.opencode/**"');

    const gitignore = readRepoFile(".gitignore");
    expect(gitignore).toContain("!.opencode/opencode.json");
    expect(gitignore).toContain("!.opencode/commands/impeccable.md");
    expect(gitignore).toContain("!.opencode/skills/impeccable/**");
    expect(gitignore).toContain(".opencode/skills/impeccable/scripts/bin/");

    const impeccableLauncherBytes = fs.readFileSync(
      path.join(repoRoot, ".opencode", "skills", "impeccable", "scripts", "impeccable"),
    );
    expect(impeccableLauncherBytes.includes(13)).toBe(false);

    // Skill Impeccable 4.13.8 + Engine 0.1.42 + checksums oficiais + zero binários rastreados
    const skillMd = readRepoFile(".opencode/skills/impeccable/SKILL.md");
    expect(skillMd).toContain("version: 4.13.8");

    const engineVersion = readRepoFile(".opencode/skills/impeccable/scripts/VERSION").trim();
    expect(engineVersion).toBe("0.1.42");

    const checksums = readRepoFile(".opencode/skills/impeccable/scripts/engine-checksums.txt");
    expect(checksums).toContain(
      "0.1.42 impeccable-linux-x64 13b32165c37a693bfc3f2a066f4f0ffe7941fa78740199ac3152f0ea8129a274",
    );
    expect(checksums).toContain(
      "0.1.42 impeccable-windows-x64.exe 1f8e4e5295291402ef34009e4614f33745641947e42498ff975490d6bf0c16a1",
    );

    const commandMd = readRepoFile(".opencode/commands/impeccable.md");
    expect(commandMd).toContain('skill({ name: "impeccable" })');

    const opencodeCfg = JSON.parse(readRepoFile(".opencode/opencode.json")) as {
      permission?: { read?: Record<string, string>; external_directory?: Record<string, string> };
      provider?: Record<string, unknown>;
    };
    expect(opencodeCfg.permission?.read?.["fotos/*"]).toBe("deny");
    expect(opencodeCfg.permission?.read?.[".env*"]).toBe("deny");
    expect(opencodeCfg.permission?.external_directory?.["/home/worker/.config/opencode/skills/impeccable/*"]).toBe("allow");
    expect(opencodeCfg.permission?.external_directory?.["/home/nextjs/.config/opencode/skills/impeccable/*"]).toBe("allow");
    expect(opencodeCfg.provider).toBeUndefined();

    const trackedBins = execFileSync("git", ["ls-files", ".opencode/skills/impeccable/scripts/bin"], {
      cwd: repoRoot,
      encoding: "utf-8",
    }).trim();
    expect(trackedBins).toBe("");

    const trackedOpencodeFiles = execFileSync("git", ["ls-files", ".opencode"], {
      cwd: repoRoot,
      encoding: "utf-8",
    })
      .split(/\r?\n/)
      .filter(Boolean);
    expect(trackedOpencodeFiles.some((f) => f.endsWith(".exe") || f.includes("/scripts/bin/"))).toBe(false);
  });

  it("Dockerfile preserva runner web e define stage autonomous-site-worker UID 1002 com OpenCode 2.5.1, Impeccable 0.1.42 e fallback baseline", () => {
    const dockerfile = readRepoFile("Dockerfile");
    const expectedX64Sri =
      "sha512-U0NG5ofVscMnoZoDas9NUfZ+6dDc26Tm1yhBBpcR2LioteLzy4dyKjxYVFTFjS0UinqiKLn0iJfbDzG4XUONjg==";
    const expectedBaselineSri =
      "sha512-JxxfupVb7E9XwWRkvL8XMy918o0NuBDyoZnEgaBbpjrNiOG6rx4+QNyyNb+iQbFRwuNIGNLCDVzrT6sVQ68Cvg==";

    expect(dockerfile).toContain("FROM runtime-base AS autonomous-site-worker");
    expect(dockerfile).toContain("--uid 1002");
    expect(dockerfile).toContain("USER 1002");
    expect(dockerfile).toContain("ARG INSTALL_OPENCODE=true");
    expect(dockerfile).toContain("ARG OPENCODE_VERSION=2.5.1");
    expect(dockerfile).toContain("INTERNAL_APP_URL=http://127.0.0.1:3000");
    expect(dockerfile).toContain("ARG OPENCODE_TARBALL_SHA512=");
    expect(dockerfile).toContain("engine-checksums.txt");
    expect(dockerfile).toContain("sha256sum -c");
    expect(dockerfile).toContain("COPY --chown=worker:worker .opencode/skills/impeccable");
    expect(dockerfile).toContain("COPY --chown=worker:worker .opencode/opencode.json");
    expect(dockerfile).not.toContain("{env:ROUTER_BASE_URL}");
    expect(dockerfile).toContain('CMD ["npm", "run", "sites:autonomous-worker"]');

    // Preserva runner como stage final da aplicação web e valida os 2 stages igualmente
    const workerIdx = dockerfile.indexOf("AS autonomous-site-worker");
    const runnerIdx = dockerfile.indexOf("AS runner");
    expect(workerIdx).toBeGreaterThan(-1);
    expect(runnerIdx).toBeGreaterThan(workerIdx);
    const workerStage = dockerfile.slice(workerIdx, runnerIdx);
    const runnerStage = dockerfile.slice(runnerIdx);

    for (const stage of [workerStage, runnerStage]) {
      expect(stage).toContain("ARG OPENCODE_VERSION=2.5.1");
      expect(stage).toContain(`ARG OPENCODE_TARBALL_SHA512=${expectedX64Sri}`);
      expect(stage).toContain(`ARG OPENCODE_BASELINE_TARBALL_SHA512=${expectedBaselineSri}`);
      expect(stage).toContain(
        "https://github.com/pbakaus/impeccable/releases/download/engine-v${IMP_VER}/impeccable-linux-x64",
      );
      expect(stage).toContain("sha256sum -c -");
      expect(stage).toContain('IMPECCABLE_LAUNCHER_PROBE=1 "$SCRIPTS_DIR/impeccable" engine-probe');
      expect(stage).toContain("@opencode/cli-linux-x64-baseline/-/cli-linux-x64-baseline-${OPENCODE_VERSION}.tgz");
      expect(stage).not.toContain('if [ -n "$OPENCODE_TARBALL_SHA512" ] || [ "$OPENCODE_STRICT_CHECKSUM" = "true" ]');
    }

    expect(workerStage).toContain(
      "ln -sfn /app/.opencode/skills/impeccable /home/worker/.config/opencode/skills/impeccable",
    );
    expect(workerStage).toContain(
      "ln -sfn /app/.opencode/commands/impeccable.md /home/worker/.config/opencode/commands/impeccable.md",
    );
    expect(workerStage).toContain("chown -R worker:worker /home/worker /app/.opencode /app/storage");

    expect(runnerStage).toContain(
      "ln -sfn /app/.opencode/skills/impeccable /home/nextjs/.config/opencode/skills/impeccable",
    );
    expect(runnerStage).toContain(
      "ln -sfn /app/.opencode/commands/impeccable.md /home/nextjs/.config/opencode/commands/impeccable.md",
    );
    expect(runnerStage).toContain("chown -R 1001:1001 /home/nextjs /app/.opencode /app/storage");

    expect(dockerfile).toContain("USER nextjs");
    expect(dockerfile).toContain('CMD ["node", "server.js"]');
  });

  it("docker-compose.yml dimensiona autonomous-site-worker para VPS 7.8GB (~3.5GB livres) com hardening e flag externa no app", () => {
    const compose = readRepoFile("docker-compose.yml");
    expect(compose).toContain("autonomous-site-worker:");
    expect(compose).toContain("target: autonomous-site-worker");
    expect(compose).toContain("OPENCODE_VERSION: ${OPENCODE_VERSION:-2.5.1}");
    expect(compose).toContain("OPENCODE_MAX_CONCURRENCY=${OPENCODE_MAX_CONCURRENCY:-1}");
    expect(compose).toContain("BROWSER_MAX_CONCURRENCY=${BROWSER_MAX_CONCURRENCY:-1}");
    expect(compose).toContain("AUTONOMOUS_SITE_WORKER_ENABLED=true");
    expect(compose).toContain("AUTONOMOUS_SITE_WORKER_EXTERNAL=true");
    expect(compose).toContain("AUTONOMOUS_LEGACY_3H_24H_FOLLOWUP_ENABLED=false");
    expect(compose).toContain("INTERNAL_APP_URL=${INTERNAL_APP_URL:-http://app:3000}");
    expect(compose).not.toContain("ROUTER_BASE_URL");
    expect(compose).toContain("VERCEL_TOKEN=${VERCEL_TOKEN:-}");
    expect(compose).toContain("memory: 2048M");
    expect(compose).toContain('cpus: "1.5"');
    expect(compose).toContain('shm_size: "512m"');
    expect(compose).toContain("init: true");
    expect(compose).toContain("no-new-privileges:true");
    expect(compose).toContain("cap_drop:");
    expect(compose).toContain("- ALL");
    expect(compose).toContain("pids_limit: 256");
    expect(compose).toContain("restart: unless-stopped");
    expect(compose).toContain("AUTONOMOUS_SITE_WORKER_EXTERNAL=${AUTONOMOUS_SITE_WORKER_EXTERNAL:-true}");
  });

  it(".github/workflows/opencode-canary.yml valida release, SHA-512, engine-checksums, Smoke Gate e promoção imutável", () => {
    const canary = readRepoFile(".github/workflows/opencode-canary.yml");
    expect(canary).toContain("schedule:");
    expect(canary).toContain("workflow_dispatch:");
    expect(canary).toContain("@opencode/cli-linux-x64");
    expect(canary).toContain("sha512");
    expect(canary).toContain("engine-checksums.txt");
    expect(canary).toContain("target: autonomous-site-worker");
    expect(canary).toContain("opencode --version");
    expect(canary).toContain("engine-probe");
    expect(canary).toContain("impeccable detect");
    expect(canary).toContain('fotos/*');
    expect(canary).toContain("--standalone");
    expect(canary).toContain("--auto");
    expect(canary).toContain("--format");
  });
});

describe("Wave 3 — Guard no container web (previa/route.ts & instrumentation.ts)", () => {
  const prevExternal = process.env.AUTONOMOUS_SITE_WORKER_EXTERNAL;

  beforeEach(() => {
    vi.clearAllMocks();
    dbState.updates = [];
    dbState.leadRow = {
      id: 42,
      client_id: "client-admin",
      remoteJid: "5511999999999@s.whatsapp.net",
      nome_negocio: "Clínica Modelo",
      business_details: { existingFlag: true },
    };
  });

  afterEach(() => {
    if (prevExternal === undefined) {
      delete process.env.AUTONOMOUS_SITE_WORKER_EXTERNAL;
    } else {
      process.env.AUTONOMOUS_SITE_WORKER_EXTERNAL = prevExternal;
    }
  });

  it("previa/route.ts mantém 403 para não-admin e impersonating mesmo com AUTONOMOUS_SITE_WORKER_EXTERNAL=true", async () => {
    process.env.AUTONOMOUS_SITE_WORKER_EXTERNAL = "true";
    const { POST } = await import("@/app/api/prospeccao-sites/previa/route");

    mocks.requireClientId.mockResolvedValueOnce({
      ok: true,
      clientId: "tenant-1",
      isAdmin: false,
      impersonating: false,
      claims: { features: { prospeccao_sites: true } },
    });
    const nonAdminRes = await POST(
      new NextRequest("http://localhost/api/prospeccao-sites/previa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leadId: 42, action: "executar_agora" }),
      }),
    );
    expect(nonAdminRes.status).toBe(403);
    expect(mocks.processSingleLeadPreview).not.toHaveBeenCalled();

    mocks.requireClientId.mockResolvedValueOnce({
      ok: true,
      clientId: "tenant-1",
      isAdmin: true,
      impersonating: true,
      claims: { features: { prospeccao_sites: true } },
    });
    const impersonatedRes = await POST(
      new NextRequest("http://localhost/api/prospeccao-sites/previa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leadId: 42, action: "executar_agora" }),
      }),
    );
    expect(impersonatedRes.status).toBe(403);
    expect(mocks.processSingleLeadPreview).not.toHaveBeenCalled();
  });

  it("previa/route.ts enfileira PREVIA_SOLICITADA com priority immediate quando AUTONOMOUS_SITE_WORKER_EXTERNAL=true", async () => {
    process.env.AUTONOMOUS_SITE_WORKER_EXTERNAL = "true";
    mocks.requireClientId.mockResolvedValue({
      ok: true,
      clientId: "client-admin",
      isAdmin: true,
      impersonating: false,
      claims: { features: { prospeccao_sites: true } },
    });

    const { POST } = await import("@/app/api/prospeccao-sites/previa/route");
    const res = await POST(
      new NextRequest("http://localhost/api/prospeccao-sites/previa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leadId: 42, action: "executar_agora" }),
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json).toEqual({
      ok: true,
      queuedForExternalWorker: true,
      leadId: 42,
      status: "PREVIA_SOLICITADA",
    });
    expect(mocks.processSingleLeadPreview).not.toHaveBeenCalled();

    expect(dbState.updates).toHaveLength(1);
    const updatePayload = dbState.updates[0].payload;
    expect(updatePayload.previa_status).toBe("PREVIA_SOLICITADA");
    expect(updatePayload.status).toBe("PREVIA_SOLICITADA");
    const details = updatePayload.business_details as Record<string, unknown>;
    expect(details.existingFlag).toBe(true);
    const previewJob = details.preview_job as Record<string, unknown>;
    expect(previewJob.priority).toBe("immediate");
  });

  it("previa/route.ts executa processSingleLeadPreview síncrono quando AUTONOMOUS_SITE_WORKER_EXTERNAL !== 'true'", async () => {
    process.env.AUTONOMOUS_SITE_WORKER_EXTERNAL = "false";
    mocks.requireClientId.mockResolvedValue({
      ok: true,
      clientId: "client-admin",
      isAdmin: true,
      impersonating: false,
      claims: { features: { prospeccao_sites: true } },
    });

    const { POST } = await import("@/app/api/prospeccao-sites/previa/route");
    const res = await POST(
      new NextRequest("http://localhost/api/prospeccao-sites/previa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leadId: 42, action: "executar_agora" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(mocks.processSingleLeadPreview).toHaveBeenCalledTimes(1);
  });

  it("instrumentation.ts bloqueia worker in-process com AUTONOMOUS_SITE_WORKER_EXTERNAL=true preservando tickScheduledPreviewDeliveries", () => {
    const instrumentation = readRepoFile("src/instrumentation.ts");
    expect(instrumentation).toContain('process.env.AUTONOMOUS_SITE_WORKER_EXTERNAL === "true"');
    expect(instrumentation).toContain('acquireDistributedTickLock("preview:deliveries"');
    expect(instrumentation).toContain("tickScheduledPreviewDeliveries");
    expect(instrumentation).toContain("startAutonomousSiteWorker");
  });
});
