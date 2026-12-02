/**
 * ig-browser-worker HTTP API (Fase 3 Opt-In · 1ª DM fria assistida com Governor Anti-Ban)
 *
 * Endpoints:
 *   GET  /health
 *   POST /send-first-dm
 *   GET  /status/:accountId
 *   POST /stop/:accountId
 */

import crypto from "node:crypto";
import http from "node:http";
import {
  getAccountStatus,
  getWorkerHealthSnapshot,
  sendFirstColdDm,
  stopAccount,
  stopAllAccounts,
} from "./session-manager.mjs";

const PORT = Number(process.env.PORT || 3102);
const AUTH_TOKEN = String(
  process.env.IG_BROWSER_WORKER_TOKEN ||
    process.env.IG_WORKER_SECRET ||
    process.env.INTERNAL_SECRET ||
    "",
).trim();

const IGNORABLE_CODES = new Set([
  "EPIPE",
  "ECONNRESET",
  "ECONNABORTED",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  console.warn(`[ig-browser-worker] unhandledRejection ignorada: ${msg}`);
});

process.on("uncaughtException", (err) => {
  const code = err && typeof err === "object" ? String(err.code || "") : "";
  if (IGNORABLE_CODES.has(code)) return;
  console.error("[ig-browser-worker] uncaughtException:", err);
});

function sendJson(res, statusCode, payload) {
  if (!res || res.destroyed || res.writableEnded) return;
  try {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(body);
  } catch {
    /* cliente desconectou antes da resposta */
  }
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 2 * 1024 * 1024) {
      throw new Error("Payload excedeu 2MB");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function timingSafeTokenEquals(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getConfiguredToken() {
  return String(
    process.env.IG_BROWSER_WORKER_TOKEN ||
      process.env.IG_WORKER_SECRET ||
      process.env.INTERNAL_SECRET ||
      "",
  ).trim();
}

export function isAuthorized(req, configuredToken = getConfiguredToken()) {
  const expected = String(configuredToken || "").trim();
  if (!expected) {
    // Estritamente fail-closed em qualquer ambiente se nenhum token foi configurado
    return false;
  }
  const bearer = String(req?.headers?.authorization || "").replace(/^Bearer\s+/i, "").trim();
  const tokenHeader = String(
    req?.headers?.["x-ig-worker-token"] || req?.headers?.["x-internal-secret"] || bearer || "",
  ).trim();
  return timingSafeTokenEquals(tokenHeader, expected);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  const method = (req.method || "GET").toUpperCase();

  if (method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, getWorkerHealthSnapshot());
  }

  if (!isAuthorized(req)) {
    return sendJson(res, 401, { ok: false, code: "unauthorized", error: "Token de autenticação inválido ou ausente." });
  }

  try {
    if (method === "POST" && url.pathname === "/send-first-dm") {
      const body = await readJsonBody(req);
      if (!body.accountId) {
        return sendJson(res, 400, { ok: false, code: "invalid_request", error: "accountId é obrigatório." });
      }
      if (body.slowMode === false && process.env.IG_ALLOW_FAST_MODE !== "true") {
        return sendJson(res, 400, {
          ok: false,
          code: "slow_mode_required",
          error: "slowMode=true é obrigatório no ig-browser-worker para proteção Anti-Ban.",
        });
      }
      const out = await sendFirstColdDm({
        accountId: body.accountId,
        clientId: body.clientId,
        handle: body.handle,
        message: body.message,
        proxyUrl: body.proxyUrl,
        proxyType: body.proxyType,
        slowMode: body.slowMode !== undefined ? Boolean(body.slowMode) : true,
        preInteract: body.preInteract !== undefined ? Boolean(body.preInteract) : true,
        accountAgeDays: body.accountAgeDays,
        sentToday: body.sentToday,
        sentLastHour: body.sentLastHour,
        actionBlockedUntil: body.actionBlockedUntil,
        selfieBlocked: body.selfieBlocked,
      });
      return sendJson(res, out.statusCode, out.body);
    }

    const statusMatch = url.pathname.match(/^\/status\/([^/]+)$/);
    if (method === "GET" && statusMatch) {
      const out = getAccountStatus(decodeURIComponent(statusMatch[1]));
      return sendJson(res, out.statusCode, out.body);
    }

    const stopMatch = url.pathname.match(/^\/stop\/([^/]+)$/);
    if (method === "POST" && stopMatch) {
      const body = await readJsonBody(req).catch(() => ({}));
      const out = await stopAccount(decodeURIComponent(stopMatch[1]), body.reason || "manual_stop");
      return sendJson(res, out.statusCode, out.body);
    }

    return sendJson(res, 404, { ok: false, code: "not_found", error: "Endpoint não encontrado." });
  } catch (err) {
    return sendJson(res, 500, {
      ok: false,
      code: "worker_error",
      error: err instanceof Error ? err.message : "Erro interno no ig-browser-worker",
    });
  }
});

let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[ig-browser-worker] Recebido ${signal}; encerrando sessões Playwright...`);
  try {
    await stopAllAccounts(`signal_${signal}`);
  } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
}

process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void gracefulShutdown("SIGINT"));

if (process.env.VITEST !== "true") {
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[ig-browser-worker] Ouvindo na porta ${PORT} (modo 1ª DM fria isolada · zero polling inbox)`);
  });
}
