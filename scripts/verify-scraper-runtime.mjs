/**
 * Garante que a árvore de node_modules que roda em produção resolve TODO o closure
 * de dependências do scraper (puppeteer-extra + stealth + todas as evasions +
 * user-preferences + user-data-dir + fs-extra + rimraf + merge-deep/lazy-cache).
 *
 * Motivo: `output: standalone` (Turbopack/@vercel/nft) segue apenas requires estáticos
 * e deixa de fora:
 *  - evasions dinâmicas (`puppeteer-extra-plugin-stealth/evasions/chrome.app`, etc.)
 *    carregadas apenas em `.launch()` via `resolvePluginDependencies()`;
 *  - plugins encadeados (`user-preferences` -> `user-data-dir` -> `fs-extra`/`rimraf`);
 *  - closure lazy-cache de `merge-deep` (`is-plain-object`, `isobject`, `is-extendable`, `mixin-object`).
 *
 * Uso:
 *   node scripts/verify-scraper-runtime.mjs            # .next/standalone (ou cwd)
 *   node scripts/verify-scraper-runtime.mjs /app       # raiz dentro do container
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

function normalizeForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isResolvedInsideRoot(resolvedPath, rootDir) {
  const normResolved = normalizeForCompare(resolvedPath);
  const normRoot = normalizeForCompare(rootDir);
  const rel = path.relative(normRoot, normResolved);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function loadWithResolver(resolver, id, rootDir, contextLabel) {
  let resolved;
  try {
    resolved = resolver.resolve(id);
  } catch (error) {
    throw new Error(
      `Dependência de runtime ausente (${contextLabel}) em ${rootDir}: "${id}"\n  ${String(error?.message ?? error).split("\n")[0]}`,
    );
  }

  assert.ok(
    isResolvedInsideRoot(resolved, rootDir),
    `"${id}" (${contextLabel}) resolvido fora de ${rootDir}: ${resolved} (trace/imagem incompletos)`,
  );

  try {
    return { mod: resolver(id), resolved };
  } catch (error) {
    throw new Error(
      `Falha ao carregar "${id}" (${contextLabel}) em ${rootDir}: ${String(error?.message ?? error).split("\n")[0]}`,
    );
  }
}

export async function verifyScraperRuntime(targetRoot, options = {}) {
  const fallback = fs.existsSync(".next/standalone/node_modules") ? ".next/standalone" : ".";
  const rawRoot = path.resolve(targetRoot ?? fallback);
  const root = fs.existsSync(rawRoot) ? fs.realpathSync(rawRoot) : rawRoot;
  const anchor = path.join(root, "__runtime__.js");
  const requireFromRoot = createRequire(anchor);
  const smokeLaunch = Boolean(options?.smokeLaunch);

  const loadInRoot = (id) => loadWithResolver(requireFromRoot, id, root, "root").mod;

  // 1. Closure legado do merge-deep + shallow-clone (lazy-cache).
  const mergeDeep = loadInRoot("merge-deep");
  loadInRoot("is-plain-object");
  loadInRoot("isobject");
  loadInRoot("is-extendable");
  loadInRoot("mixin-object");

  const sampleDate = new Date("2026-01-01T00:00:00.000Z");
  const sampleRegex = /maps/i;
  const merged = mergeDeep(
    { a: { b: 1, date: sampleDate }, arr: [1, 2] },
    { a: { c: 2, re: sampleRegex }, arr: [3] },
  );
  assert.deepEqual(
    { a: { b: merged.a.b, c: merged.a.c }, arr: merged.arr },
    { a: { b: 1, c: 2 }, arr: [1, 2, 3] },
    "merge-deep não executou o require lazy do closure",
  );
  assert.ok(merged.a.date instanceof Date, "shallow-clone não preservou Date");
  assert.ok(merged.a.re instanceof RegExp, "shallow-clone não preservou RegExp");

  // 2. Cadeia real de pacotes do puppeteer-extra + plugins encadeados.
  const { mod: puppeteerExtraModule, resolved: puppeteerExtraPath } = loadWithResolver(
    requireFromRoot,
    "puppeteer-extra",
    root,
    "root",
  );
  const puppeteerExtra = puppeteerExtraModule.default ?? puppeteerExtraModule;
  loadInRoot("puppeteer-extra-plugin");
  const stealthModule = loadInRoot("puppeteer-extra-plugin-stealth");
  const StealthPlugin = stealthModule.default ?? stealthModule;
  loadInRoot("puppeteer-extra-plugin-user-preferences");
  const { resolved: userDataDirPluginPath } = loadWithResolver(
    requireFromRoot,
    "puppeteer-extra-plugin-user-data-dir",
    root,
    "root",
  );
  loadInRoot("deepmerge");
  loadInRoot("debug");
  loadInRoot("rimraf");
  const puppeteerCore = loadInRoot("puppeteer-core");

  // Resolve fs-extra e rimraf a partir de puppeteer-extra-plugin-user-data-dir
  // (fs-extra costuma ficar nested dentro de user-data-dir/node_modules/fs-extra).
  const requireFromUserDataDir = createRequire(userDataDirPluginPath);
  const { mod: fsExtra } = loadWithResolver(requireFromUserDataDir, "fs-extra", root, "user-data-dir");
  assert.equal(typeof fsExtra.outputFile, "function", "fs-extra.outputFile ausente");
  loadWithResolver(requireFromUserDataDir, "rimraf", root, "user-data-dir");

  assert.equal(typeof puppeteerExtra.use, "function", "puppeteer-extra inválido");
  assert.equal(typeof StealthPlugin, "function", "stealth plugin inválido");

  // 3. Registra StealthPlugin e valida TODAS as evasions dentro de `root`
  //    tanto a partir do root quanto a partir do próprio puppeteer-extra (que faz require dinâmico).
  const requireFromPuppeteerExtra = createRequire(puppeteerExtraPath);
  const runnerExtra =
    typeof puppeteerExtraModule.addExtra === "function"
      ? puppeteerExtraModule.addExtra(puppeteerCore)
      : puppeteerExtra;

  const stealth = StealthPlugin();
  runnerExtra.use(stealth);

  const enabledEvasions = Array.from(stealth.enabledEvasions ?? []);
  const availableEvasions = Array.from(stealth.availableEvasions ?? []);
  const allEvasions = Array.from(new Set([...enabledEvasions, ...availableEvasions]));
  assert.ok(allEvasions.length > 0, "StealthPlugin não expôs nenhuma evasion");

  for (const evasion of allEvasions) {
    const evasionId = `puppeteer-extra-plugin-stealth/evasions/${evasion}`;
    loadInRoot(evasionId);
    loadWithResolver(requireFromPuppeteerExtra, evasionId, root, "puppeteer-extra");
  }

  for (const chainedPlugin of [
    "puppeteer-extra-plugin",
    "puppeteer-extra-plugin-user-preferences",
    "puppeteer-extra-plugin-user-data-dir",
  ]) {
    loadWithResolver(requireFromPuppeteerExtra, chainedPlugin, root, "puppeteer-extra");
  }

  // 4. Prova real do caminho de `.launch()`: resolvePluginDependencies() + orderPlugins() + beforeLaunch().
  await runnerExtra.resolvePluginDependencies();
  if (typeof runnerExtra.orderPlugins === "function") {
    runnerExtra.orderPlugins();
  }

  const loadedPluginNames = new Set(runnerExtra.pluginNames ?? []);
  assert.ok(loadedPluginNames.has("stealth"), "plugin stealth não foi registrado");
  assert.ok(loadedPluginNames.has("user-preferences"), "plugin user-preferences não foi resolvido");
  assert.ok(loadedPluginNames.has("user-data-dir"), "plugin user-data-dir não foi resolvido");
  for (const evasion of enabledEvasions) {
    assert.ok(
      loadedPluginNames.has(`stealth/evasions/${evasion}`),
      `evasion "${evasion}" não foi carregada por resolvePluginDependencies()`,
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-scraper-runtime-"));
  try {
    const launchOptions = await runnerExtra.callPluginsWithValue("beforeLaunch", {
      args: [],
      userDataDir: tmpDir,
    });
    assert.ok(launchOptions && typeof launchOptions === "object", "beforeLaunch retornou opções inválidas");
    assert.ok(Array.isArray(launchOptions.args), "beforeLaunch corrompeu launchOptions.args");

    const prefsFile = path.join(tmpDir, "Default", "Preferences");
    assert.ok(
      fs.existsSync(prefsFile),
      `beforeLaunch não gerou Default/Preferences em ${tmpDir} (user-preferences/user-data-dir/fs-extra)`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5. Smoke-launch opcional do Chromium (quando invocado via CLI com binário
  //    disponível, ex.: Docker/VPS `/usr/bin/chromium`, sem exigir sandbox/X11).
  let chromiumLaunch = "skipped";
  if (smokeLaunch && process.env.VERIFY_SCRAPER_SKIP_LAUNCH !== "1") {
    const chromiumCandidates = [
      process.env.PUPPETEER_EXECUTABLE_PATH,
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
    ].filter((candidate) => typeof candidate === "string" && candidate.trim().length > 0);
    const executablePath = chromiumCandidates.find((candidate) => fs.existsSync(candidate));
    if (executablePath) {
      const launchTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-scraper-launch-"));
      const launchExtra =
        typeof puppeteerExtraModule.addExtra === "function"
          ? puppeteerExtraModule.addExtra(puppeteerCore)
          : puppeteerExtra;
      if (typeof puppeteerExtraModule.addExtra === "function") {
        launchExtra.use(StealthPlugin());
      }
      let browser = null;
      let page = null;
      let closingBrowser = false;
      const onCloseUnhandledRejection = (reason) => {
        if (!closingBrowser) return;
        const name = reason && typeof reason === "object" ? String(reason.name ?? "") : "";
        const msg = String(reason?.message ?? reason ?? "");
        if (name === "TargetCloseError" || /Target closed|Session closed/i.test(msg)) {
          return;
        }
        throw reason;
      };
      try {
        browser = await launchExtra.launch({
          headless: true,
          executablePath,
          userDataDir: launchTmpDir,
          timeout: 20_000,
          protocolTimeout: 20_000,
          env: {
            ...process.env,
            HOME: launchTmpDir,
            XDG_CONFIG_HOME: launchTmpDir,
            XDG_CACHE_HOME: launchTmpDir,
            CHROME_CRASHPAD_PIPE_NAME: "",
          },
          args: [
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
            "--disable-gpu",
            "--no-first-run",
            "--no-zygote",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-crash-reporter",
          ],
        });
        page = await browser.newPage();
        await page.goto("about:blank", { waitUntil: "domcontentloaded", timeout: 15_000 });
        await page.evaluate(() => Boolean(navigator.webdriver));
        // Dá tempo para os hooks assíncronos `onPageCreated` do plugin stealth concluírem antes do close.
        await new Promise((resolve) => setTimeout(resolve, 350));
        chromiumLaunch = `ok (${executablePath})`;
      } finally {
        closingBrowser = true;
        // O puppeteer-extra-plugin-stealth dispara listeners `targetcreated` sem await;
        // ao encerrar o Chromium no smoke-test, promessas residuais podem rejeitar com TargetCloseError.
        process.on("unhandledRejection", onCloseUnhandledRejection);
        try {
          if (page) {
            await page.close().catch(() => {});
          }
          if (browser) {
            let closeTimer = null;
            const closeGracefully = browser.close().catch(() => {});
            const closeTimeout = new Promise((resolve) => {
              closeTimer = setTimeout(() => {
                try {
                  browser.process?.()?.kill("SIGKILL");
                } catch {}
                resolve();
              }, 5_000);
              closeTimer.unref?.();
            });
            await Promise.race([closeGracefully, closeTimeout]);
            if (closeTimer) clearTimeout(closeTimer);
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        } finally {
          process.off("unhandledRejection", onCloseUnhandledRejection);
          fs.rmSync(launchTmpDir, { recursive: true, force: true });
        }
      }
    }
  }

  return {
    root,
    evasionsChecked: allEvasions.length,
    pluginsLoaded: loadedPluginNames.size,
    chromiumLaunch,
  };
}

const isCliEntry =
  typeof process.argv[1] === "string" &&
  normalizeForCompare(process.argv[1]) === normalizeForCompare(fileURLToPath(import.meta.url));

if (isCliEntry) {
  const result = await verifyScraperRuntime(process.argv[2], { smokeLaunch: true });
  console.log(
    `scraper runtime OK (${result.root} — ${result.evasionsChecked} evasions, ${result.pluginsLoaded} plugins, chromium: ${result.chromiumLaunch})`,
  );
}
