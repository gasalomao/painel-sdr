// @vitest-environment node
import { Buffer } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const dbState = vi.hoisted(() => ({
  channelConnections: [] as Array<Record<string, unknown>>,
  appSettings: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/supabase_admin", () => ({
  supabaseAdmin: {
    from(table: string) {
      const filters: Array<(row: Record<string, unknown>) => boolean> = [];
      const query: Record<string, unknown> = {
        select: () => query,
        eq: (k: string, v: unknown) => {
          filters.push((r) => r[k] === v);
          return query;
        },
        in: (k: string, vals: unknown[]) => {
          filters.push((r) => vals.includes(r[k]));
          return query;
        },
        not: (k: string, op: string, v: unknown) => {
          if (op === "is" && v === null) {
            filters.push((r) => r[k] !== null && r[k] !== undefined);
          }
          return query;
        },
        then: (resolve: (v: unknown) => unknown) => {
          const rows =
            table === "channel_connections"
              ? dbState.channelConnections
              : table === "app_settings"
                ? dbState.appSettings
                : [];
          const filtered = rows.filter((r) => filters.every((fn) => fn(r)));
          return Promise.resolve({ data: filtered, error: null, count: filtered.length }).then(resolve);
        },
      };
      return query;
    },
  },
}));

import {
  invalidateMmzapWorkerConfigCache,
  logoutMmzapWorkerSession,
} from "../mmzap-browser-client";
import { getBrazilHour } from "../warmup-engine";
import { countInstancesUsingVpsIp } from "@/lib/proxy-pool";

function buildMinimalZipWithFilename(entryName: string, content = "ok"): Buffer {
  const nameBuf = Buffer.from(entryName, "utf8");
  const dataBuf = Buffer.from(content, "utf8");
  const localHeader = Buffer.alloc(30 + nameBuf.length + dataBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 8);
  localHeader.writeUInt32LE(dataBuf.length, 18);
  localHeader.writeUInt32LE(dataBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHeader, 30);
  dataBuf.copy(localHeader, 30 + nameBuf.length);

  const centralHeader = Buffer.alloc(46 + nameBuf.length);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt32LE(dataBuf.length, 20);
  centralHeader.writeUInt32LE(dataBuf.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt32LE(0, 42);
  nameBuf.copy(centralHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.length, 12);
  eocd.writeUInt32LE(localHeader.length, 16);

  return Buffer.concat([localHeader, centralHeader, eocd]);
}

describe("Warmup Workers, Proxy Pool, Auth & Site Forms IP Hardening", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    dbState.channelConnections = [];
    dbState.appSettings = [];
    invalidateMmzapWorkerConfigCache();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    invalidateMmzapWorkerConfigCache();
    vi.restoreAllMocks();
  });

  it("mmzap-browser-worker & ig-browser-worker: auth fail-closed com timingSafeEqual", async () => {
    delete process.env.MMZAP_WORKER_SECRET;
    delete process.env.MMZAP_BROWSER_WORKER_SECRET;
    delete process.env.INTERNAL_SECRET;

    const mmzapServer = await import("../../../../services/mmzap-browser-worker/src/server.mjs");
    expect(mmzapServer.isAuthorized({ headers: {} })).toBe(false);
    expect(mmzapServer.isAuthorized({ headers: { "x-internal-secret": "" } })).toBe(false);
    expect(mmzapServer.isAuthorized({ headers: { "x-internal-secret": "wrong" } }, "mmzap-secret-xyz")).toBe(false);
    expect(mmzapServer.isAuthorized({ headers: { "x-internal-secret": "mmzap-secret-xyz" } }, "mmzap-secret-xyz")).toBe(true);

    process.env.MMZAP_WORKER_SECRET = "mmzap-env-secret";
    expect(mmzapServer.isAuthorized({ headers: { "x-internal-secret": "mmzap-env-secret" } })).toBe(true);
    expect(mmzapServer.isAuthorized({ headers: { "x-internal-secret": "wrong" } })).toBe(false);

    delete process.env.IG_BROWSER_WORKER_TOKEN;
    delete process.env.IG_WORKER_SECRET;
    delete process.env.INTERNAL_SECRET;
    const igServer = await import("../../../../services/ig-browser-worker/src/server.mjs");
    expect(igServer.isAuthorized({ headers: {} })).toBe(false);

    process.env.IG_WORKER_SECRET = "ig-secret-abc";
    expect(igServer.isAuthorized({ headers: { "x-internal-secret": "ig-secret-abc" } })).toBe(true);
    expect(igServer.isAuthorized({ headers: { "x-internal-secret": "wrong" } })).toBe(false);
  });

  it("mmzap-browser-worker session-manager: bloqueia Zip Slip e restringe navegação a https://web.whatsapp.com", async () => {
    const sm = await import("../../../../services/mmzap-browser-worker/src/session-manager.mjs");

    expect(sm.isAllowedWhatsappNavigationUrl("https://web.whatsapp.com")).toBe(true);
    expect(sm.isAllowedWhatsappNavigationUrl("https://web.whatsapp.com/send?phone=5511999999999")).toBe(true);
    expect(sm.isAllowedWhatsappNavigationUrl("file:///etc/passwd")).toBe(false);
    expect(sm.isAllowedWhatsappNavigationUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
    expect(sm.isAllowedWhatsappNavigationUrl("https://evil.example.com")).toBe(false);

    const traversalZip = buildMinimalZipWithFilename("../../evil.txt");
    const badRes = sm.validateZipArchiveBuffer(traversalZip);
    expect(badRes.ok).toBe(false);
    expect(String(badRes.error || "")).toMatch(/zip slip|traversal/i);

    const validZip = buildMinimalZipWithFilename("manifest.json", '{"name":"ok"}');
    expect(sm.validateZipArchiveBuffer(validZip).ok).toBe(true);
  });

  it("mmzap-browser-worker proxy-tunnel: bloqueia upstream privado/loopback, socks5:// e injeção CRLF", async () => {
    const pt = await import("../../../../services/mmzap-browser-worker/src/proxy-tunnel.mjs");

    await expect(
      pt.createAuthenticatedProxyTunnel({ server: "http://127.0.0.1:8080" })
    ).rejects.toThrow(/privado ou loopback/i);

    await expect(
      pt.createAuthenticatedProxyTunnel({ server: "http://169.254.169.254:80" })
    ).rejects.toThrow(/privado ou loopback/i);

    await expect(
      pt.createAuthenticatedProxyTunnel({ server: "socks5://8.8.8.8:1080" })
    ).rejects.toThrow(/não suportado/i);

    await expect(
      pt.createAuthenticatedProxyTunnel({
        server: "http://8.8.8.8:8080",
        username: "bad\r\nX-Injected: 1",
        password: "ok",
      })
    ).rejects.toThrow(/CRLF/i);
  });

  it("mmzap-browser-client: rejeita fallback em SUPABASE_SERVICE_ROLE_KEY e URLs SSRF", async () => {
    process.env.MMZAP_WORKER_URL = "https://worker.example.com";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb-service-role-secret";
    delete process.env.MMZAP_WORKER_SECRET;
    process.env.INTERNAL_SECRET = "sb-service-role-secret";
    invalidateMmzapWorkerConfigCache();

    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const noSecretRes = await logoutMmzapWorkerSession("chip-1");
    expect(noSecretRes.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    process.env.MMZAP_WORKER_URL = "http://169.254.169.254";
    process.env.MMZAP_WORKER_SECRET = "dedicated-worker-secret";
    invalidateMmzapWorkerConfigCache();

    const ssrfRes = await logoutMmzapWorkerSession("chip-1");
    expect(ssrfRes.configured).toBe(false);
    expect(ssrfRes.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("getBrazilHour aplica % 24 na meia-noite e countInstancesUsingVpsIp exclui conexões Instagram", async () => {
    // 03:15 UTC = 00:15 BRT (Intl hour12:false pode retornar "24" em alguns ambientes)
    const midnightBrt = new Date("2026-12-01T03:15:00.000Z");
    const brHour = getBrazilHour(midnightBrt);
    expect(brHour).toBeGreaterThanOrEqual(0);
    expect(brHour).toBeLessThan(24);
    expect(brHour).toBe(0);

    dbState.channelConnections.push(
      { client_id: "c1", instance_name: "wa-vps-1", provider: "evolution", provider_config: { proxy_mode: "vps_fallback" } },
      { client_id: "c1", instance_name: "ig-official-1", provider: "instagram_official", provider_config: {} },
      { client_id: "c1", instance_name: "ig-browser-1", provider: "instagram_browser", provider_config: {} }
    );
    const vpsCount = await countInstancesUsingVpsIp();
    expect(vpsCount.vpsSharedCount).toBe(1);
  });
});
