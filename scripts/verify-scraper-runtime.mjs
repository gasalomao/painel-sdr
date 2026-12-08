#!/usr/bin/env node
/**
 * Garante que o árvore de node_modules que roda em produção resolve o closure
 * de dependências do scraper (puppeteer-extra + stealth).
 *
 * Motivo: `output: standalone` (Turbopack) traça merge-deep/clone-deep mas
 * esquece os pacotes hoisted do closure legado, e o require deles é lazy
 * (lazy-cache) — então a falha só aparece quando o scraper realmente roda:
 * "Cannot find module 'is-plain-object'".
 *
 * Uso:
 *   node scripts/verify-scraper-runtime.mjs            # .next/standalone (ou cwd)
 *   node scripts/verify-scraper-runtime.mjs /app       # raiz dentro do container
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const fallback = fs.existsSync(".next/standalone/node_modules") ? ".next/standalone" : ".";
const root = path.resolve(process.argv[2] ?? fallback);
const anchor = path.join(root, "__runtime__.js");
const requireFromRoot = createRequire(anchor);

function load(id) {
  try {
    return requireFromRoot(id);
  } catch (error) {
    throw new Error(
      `Dependência de runtime ausente em ${root}: "${id}"\n  ${String(error?.message ?? error).split("\n")[0]}`,
    );
  }
}

function loadInRoot(id) {
  const mod = load(id);
  const resolved = requireFromRoot.resolve(id);
  assert.ok(
    resolved.startsWith(root),
    `"${id}" resolvido fora de ${root}: ${resolved} (trace/imagem incompletos)`,
  );
  return mod;
}

// 1. Closure legado do merge-deep — era o que quebrava em produção.
loadInRoot("merge-deep");
loadInRoot("is-plain-object");
loadInRoot("isobject");

const mergeDeep = requireFromRoot("merge-deep");
assert.deepEqual(
  mergeDeep({ a: { b: 1 }, arr: [1, 2] }, { a: { c: 2 }, arr: [3] }),
  { a: { b: 1, c: 2 }, arr: [1, 2, 3] },
  "merge-deep não executou o require lazy do closure",
);

// 2. Cadeia real usada pelo scraper.
const puppeteerExtra = loadInRoot("puppeteer-extra");
const stealthModule = loadInRoot("puppeteer-extra-plugin-stealth");
const StealthPlugin = stealthModule.default ?? stealthModule;
assert.equal(typeof puppeteerExtra.use, "function", "puppeteer-extra inválido");
assert.equal(typeof StealthPlugin, "function", "stealth plugin inválido");

// Mesmo caminho do scraper (src/lib/scraper-engine.ts): factory + merge de opções.
puppeteerExtra.use(StealthPlugin());

loadInRoot("puppeteer-core");

console.log(`scraper runtime OK (${root})`);
