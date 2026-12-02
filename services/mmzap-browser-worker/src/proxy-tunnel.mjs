import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";

const HANDSHAKE_TIMEOUT_MS = 20_000;
const IDLE_TUNNEL_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_CONNECT_HEADER_BYTES = 64 * 1024;
const UNHEALTHY_CONSECUTIVE_ERRORS = 5;

const IGNORABLE_STREAM_ERROR_CODES = new Set([
  "EPIPE",
  "ECONNRESET",
  "ECONNABORTED",
  "ECANCELED",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

function safeDecodeURIComponent(value) {
  const str = String(value || "");
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function isIgnorableStreamError(err) {
  if (!err || typeof err !== "object") return false;
  return IGNORABLE_STREAM_ERROR_CODES.has(String(err.code || ""));
}

function safeWrite(socket, data) {
  if (!socket || socket.destroyed || !socket.writable || socket.writableEnded) {
    return false;
  }
  try {
    socket.write(data);
    return true;
  } catch {
    return false;
  }
}

function safeEnd(socket, data) {
  if (!socket || socket.destroyed || socket.writableEnded) {
    return;
  }
  try {
    if (data !== undefined) {
      socket.end(data);
    } else {
      socket.end();
    }
  } catch {
    /* ignore double-end or destroyed stream */
  }
}

function safeDestroy(socket) {
  if (!socket || socket.destroyed) return;
  try {
    socket.destroy();
  } catch {
    /* ignore */
  }
}

function isPrivateIpv4Quad(quad) {
  const [a, b] = quad;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isPrivateOrLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase().trim().replace(/^\[|\]$/g, "").split("%")[0];
  if (!h) return true;
  if (
    h === "localhost" ||
    h === "localhost." ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "metadata"
  ) {
    return true;
  }
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    const parts = h.split(".").map(Number);
    return isPrivateIpv4Quad(parts);
  }
  if (ipVer === 6) {
    if (h === "::1" || h === "::" || /^0+:0+:0+:0+:0+:0+:0+:[01]$/.test(h)) return true;
    if (/^f[cd][0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) return true;
    if (h.startsWith("::ffff:")) {
      const rest = h.slice(7);
      if (net.isIP(rest) === 4) {
        return isPrivateIpv4Quad(rest.split(".").map(Number));
      }
      const hexParts = rest.split(":");
      if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        return isPrivateIpv4Quad([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
      }
      return true;
    }
    return false;
  }
  return false;
}

async function resolvePublicUpstreamHost(hostname, options = {}) {
  const allowLoopback =
    Boolean(options.allowLoopbackForTest) &&
    (process.env.VITEST === "true" || process.env.NODE_ENV === "test") &&
    (hostname === "127.0.0.1" || hostname === "::1");
  if (!allowLoopback && isPrivateOrLoopbackHost(hostname)) {
    throw new Error(`Host de proxy privado ou loopback bloqueado: ${hostname}`);
  }
  if (net.isIP(hostname) !== 0) {
    return hostname;
  }
  const resolved = await dns.lookup(hostname, { all: true });
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new Error(`Não foi possível resolver host de proxy: ${hostname}`);
  }
  for (const addr of resolved) {
    if (isPrivateOrLoopbackHost(addr.address)) {
      throw new Error(`Host de proxy resolveu para IP privado/loopback bloqueado (${addr.address})`);
    }
  }
  return resolved[0].address;
}

function assertNoCrlf(value, label) {
  if (/[\r\n\0]/.test(String(value || ""))) {
    throw new Error(`Caractere inválido (CRLF/NUL) em ${label}`);
  }
}

function parseConnectTarget(rawUrl) {
  const clean = String(rawUrl || "").trim();
  if (!clean || /[\r\n\0\s]/.test(clean)) return null;
  const ipv6Match = clean.match(/^\[([^\]]+)\]:(\d{1,5})$/);
  if (ipv6Match) {
    const port = Number(ipv6Match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: ipv6Match[1], port, authority: `[${ipv6Match[1]}]:${port}` };
  }
  const colonIdx = clean.lastIndexOf(":");
  if (colonIdx <= 0) return null;
  const host = clean.slice(0, colonIdx);
  const port = Number(clean.slice(colonIdx + 1));
  if (!host || host.includes(":") || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port, authority: `${host}:${port}` };
}

/**
 * Cria um túnel proxy HTTP/HTTPS local em 127.0.0.1 que injeta
 * `Proxy-Authorization: Basic ...` antes de repassar para o proxy upstream
 * autenticado da Webshare/pool. Necessário porque o `--proxy-server` do Chromium
 * não aceita usuário e senha inline na URL.
 */
export async function createAuthenticatedProxyTunnel(proxyConfig) {
  if (!proxyConfig || !proxyConfig.server) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(proxyConfig.server);
  } catch {
    throw new Error(`URL de proxy inválida: ${proxyConfig.server}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Protocolo de proxy não suportado pelo túnel HTTP: ${parsed.protocol}`);
  }

  const upstreamHost = parsed.hostname;
  const upstreamPort = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  if (!Number.isInteger(upstreamPort) || upstreamPort < 1 || upstreamPort > 65535) {
    throw new Error(`Porta de proxy inválida: ${parsed.port}`);
  }
  const pinnedUpstreamIp = await resolvePublicUpstreamHost(upstreamHost, {
    allowLoopbackForTest: proxyConfig.allowLoopbackForTest,
  });

  const username = safeDecodeURIComponent(proxyConfig.username || parsed.username || "");
  const password = safeDecodeURIComponent(proxyConfig.password || parsed.password || "");
  assertNoCrlf(username, "proxy username");
  assertNoCrlf(password, "proxy password");

  const authHeader =
    username || password
      ? `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
      : null;

  const activeSockets = new Set();

  let errorCount = 0;
  let consecutiveErrors = 0;
  let totalConnections = 0;
  let lastLatencyMs = null;
  let lastError = null;
  let lastErrorAt = null;
  let lastSuccessAt = null;
  let isClosed = false;

  const recordSuccess = (elapsedMs) => {
    const clamped = Math.max(0, Math.round(Number(elapsedMs) || 0));
    lastLatencyMs =
      lastLatencyMs === null
        ? clamped
        : Math.round(lastLatencyMs * 0.6 + clamped * 0.4);
    consecutiveErrors = 0;
    lastSuccessAt = new Date().toISOString();
  };

  const recordError = (err, source) => {
    errorCount += 1;
    consecutiveErrors += 1;
    const detail =
      err && typeof err === "object"
        ? err.code || err.message || String(err)
        : String(err || "unknown");
    lastError = `${source}: ${detail}`.slice(0, 180);
    lastErrorAt = new Date().toISOString();
  };

  const server = http.createServer((clientReq, clientRes) => {
    totalConnections += 1;
    const startedAt = Date.now();
    let settled = false;

    try {
      const targetUrl = new URL(clientReq.url || "");
      if (isPrivateOrLoopbackHost(targetUrl.hostname) || /[\r\n\0]/.test(String(clientReq.url || ""))) {
        clientRes.writeHead(403, { "Content-Type": "text/plain" });
        safeEnd(clientRes, "Forbidden proxy target");
        return;
      }
    } catch {
      clientRes.writeHead(400, { "Content-Type": "text/plain" });
      safeEnd(clientRes, "Invalid proxy request URL");
      return;
    }

    const headers = { ...clientReq.headers };
    if (authHeader) {
      headers["proxy-authorization"] = authHeader;
    }

    const upstreamReq = http.request(
      {
        host: pinnedUpstreamIp,
        port: upstreamPort,
        method: clientReq.method,
        path: clientReq.url,
        headers,
        timeout: HANDSHAKE_TIMEOUT_MS,
      },
      (upstreamRes) => {
        if (!settled) {
          settled = true;
          recordSuccess(Date.now() - startedAt);
        }

        if (clientRes.destroyed || clientRes.writableEnded) {
          upstreamRes.resume();
          safeDestroy(upstreamRes);
          return;
        }

        try {
          clientRes.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        } catch {
          safeDestroy(upstreamRes);
          safeDestroy(clientRes);
          return;
        }

        upstreamRes.on("error", (err) => {
          if (!isIgnorableStreamError(err)) {
            recordError(err, "http_upstream_res");
          }
          safeDestroy(clientRes);
        });

        upstreamRes.pipe(clientRes);
      }
    );

    const abortUpstream = () => {
      if (!upstreamReq.destroyed) {
        safeDestroy(upstreamReq);
      }
    };

    clientReq.on("error", abortUpstream);
    clientReq.on("aborted", abortUpstream);
    clientRes.on("error", abortUpstream);
    clientRes.on("close", () => {
      if (!clientRes.writableEnded) {
        abortUpstream();
      }
    });

    upstreamReq.on("timeout", () => {
      upstreamReq.destroy(new Error("Upstream HTTP timeout"));
    });

    upstreamReq.on("error", (err) => {
      if (!settled) {
        settled = true;
        recordError(err, "http_upstream_req");
      }
      if (!clientRes.destroyed && !clientRes.writableEnded) {
        try {
          if (!clientRes.headersSent) {
            clientRes.writeHead(502, { "Content-Type": "text/plain" });
          }
          safeEnd(clientRes, `Proxy upstream error: ${err?.message || "connection failed"}`);
        } catch {
          safeDestroy(clientRes);
        }
      }
    });

    try {
      clientReq.pipe(upstreamReq);
    } catch {
      abortUpstream();
    }
  });

  server.on("clientError", (_err, socket) => {
    if (socket && !socket.destroyed && socket.writable) {
      safeEnd(socket, "HTTP/1.1 400 Bad Request\r\n\r\n");
    }
    safeDestroy(socket);
  });

  server.on("connect", (req, clientSocket, head) => {
    totalConnections += 1;
    const startedAt = Date.now();

    req.on("error", () => {});

    if (!clientSocket || clientSocket.destroyed || !clientSocket.writable) {
      safeDestroy(clientSocket);
      return;
    }

    const target = parseConnectTarget(req.url);
    if (!target || isPrivateOrLoopbackHost(target.host)) {
      safeEnd(clientSocket, "HTTP/1.1 403 Forbidden\r\n\r\n");
      safeDestroy(clientSocket);
      return;
    }

    activeSockets.add(clientSocket);
    clientSocket.on("close", () => activeSockets.delete(clientSocket));
    clientSocket.setNoDelay(true);
    clientSocket.setKeepAlive(true, 30_000);
    clientSocket.setTimeout(HANDSHAKE_TIMEOUT_MS);

    let closed = false;
    let established = false;
    let headerBuffer = Buffer.alloc(0);

    const upstreamSocket = net.connect(upstreamPort, pinnedUpstreamIp);
    activeSockets.add(upstreamSocket);
    upstreamSocket.on("close", () => activeSockets.delete(upstreamSocket));
    upstreamSocket.setNoDelay(true);
    upstreamSocket.setKeepAlive(true, 30_000);
    upstreamSocket.setTimeout(HANDSHAKE_TIMEOUT_MS);

    const teardown = () => {
      if (closed) return;
      closed = true;
      headerBuffer = Buffer.alloc(0);
      safeDestroy(clientSocket);
      safeDestroy(upstreamSocket);
    };

    upstreamSocket.on("connect", () => {
      if (closed || clientSocket.destroyed || !clientSocket.writable) {
        teardown();
        return;
      }
      const connectLines = [`CONNECT ${target.authority} HTTP/1.1`, `Host: ${target.authority}`];
      if (authHeader) {
        connectLines.push(`Proxy-Authorization: ${authHeader}`);
      }
      connectLines.push("Proxy-Connection: Keep-Alive", "", "");
      if (!safeWrite(upstreamSocket, connectLines.join("\r\n"))) {
        teardown();
      }
    });

    const onHandshakeData = (chunk) => {
      if (closed || established) return;

      headerBuffer = Buffer.concat([headerBuffer, chunk]);
      if (headerBuffer.length > MAX_CONNECT_HEADER_BYTES) {
        recordError(new Error("CONNECT response header overflow"), "connect_handshake");
        safeEnd(clientSocket, "HTTP/1.1 502 Bad Gateway\r\n\r\n");
        teardown();
        return;
      }

      const headerEnd = headerBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;

      const headerStr = headerBuffer.subarray(0, headerEnd).toString("latin1");
      const statusLine = headerStr.split("\r\n")[0] || "";
      const rest = headerBuffer.subarray(headerEnd + 4);
      headerBuffer = Buffer.alloc(0);
      upstreamSocket.off("data", onHandshakeData);

      if (/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
        established = true;
        recordSuccess(Date.now() - startedAt);

        if (closed || clientSocket.destroyed || !clientSocket.writable) {
          teardown();
          return;
        }

        // Relaxa timeout ocioso após handshake para não matar WebSocket persistente do WhatsApp Web
        upstreamSocket.setTimeout(IDLE_TUNNEL_TIMEOUT_MS);
        clientSocket.setTimeout(IDLE_TUNNEL_TIMEOUT_MS);

        if (!safeWrite(clientSocket, "HTTP/1.1 200 Connection Established\r\n\r\n")) {
          teardown();
          return;
        }
        if (head && head.length > 0 && !safeWrite(upstreamSocket, head)) {
          teardown();
          return;
        }
        if (rest.length > 0 && !safeWrite(clientSocket, rest)) {
          teardown();
          return;
        }

        try {
          clientSocket.pipe(upstreamSocket);
          upstreamSocket.pipe(clientSocket);
        } catch {
          teardown();
        }
      } else {
        recordError(new Error(statusLine || "CONNECT rejected"), "connect_status");
        safeEnd(clientSocket, `${statusLine || "HTTP/1.1 502 Bad Gateway"}\r\n\r\n`);
        teardown();
      }
    };

    upstreamSocket.on("data", onHandshakeData);

    upstreamSocket.on("error", (err) => {
      if (!closed && (!established || !isIgnorableStreamError(err))) {
        recordError(err, "connect_upstream");
      }
      if (!established) {
        safeEnd(clientSocket, "HTTP/1.1 502 Bad Gateway\r\n\r\n");
      }
      teardown();
    });

    upstreamSocket.on("timeout", () => {
      if (!established && !closed) {
        recordError(new Error("CONNECT upstream timeout"), "connect_timeout");
        safeEnd(clientSocket, "HTTP/1.1 504 Gateway Timeout\r\n\r\n");
      }
      teardown();
    });

    upstreamSocket.on("close", teardown);

    clientSocket.on("error", () => {
      // Erros no socket local do Chromium (EPIPE/ECONNRESET ao fechar aba) nunca derrubam o processo
      teardown();
    });

    clientSocket.on("timeout", teardown);
    clientSocket.on("close", teardown);
  });

  await new Promise((resolve, reject) => {
    const onStartupError = (err) => {
      reject(err);
    };
    server.once("error", onStartupError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onStartupError);
      server.on("error", (err) => {
        recordError(err, "tunnel_server");
      });
      resolve();
    });
  });

  const addr = server.address();
  const localPort = typeof addr === "object" && addr ? addr.port : 0;

  return {
    localUrl: `http://127.0.0.1:${localPort}`,
    localPort,
    upstreamHost,
    getHealth: () => ({
      healthy: consecutiveErrors < UNHEALTHY_CONSECUTIVE_ERRORS,
      errorCount,
      consecutiveErrors,
      totalConnections,
      activeConnections: activeSockets.size,
      lastLatencyMs,
      lastError,
      lastErrorAt,
      lastSuccessAt,
    }),
    close: async () => {
      if (isClosed) return;
      isClosed = true;
      for (const sock of Array.from(activeSockets)) {
        safeDestroy(sock);
      }
      activeSockets.clear();
      try {
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      } catch {
        /* ignore */
      }
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    },
  };
}
