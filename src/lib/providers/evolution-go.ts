/**
 * Evolution GO — provedor de WhatsApp (Go/whatsmeow).
 *
 * Parte da migração de Evolution API (Node.js/Baileys) → Evolution GO (Go/whatsmeow).
 * Implementa a interface WhatsAppProvider. O channel.ts roteia pra este provedor
 * quando `channel_connections.provider === "evolution_go"`.
 *
 * Diferenças-chave vs Evolution API:
 *   - Endpoints: /send/text (GO) vs /message/sendText (API legada)
 *   - Auth: header `apikey` (igual nos dois)
 *   - Status: /connect/status (GO) vs /instance/connectionState (legada)
 *   - QR: /connect/qr (GO) vs /instance/qrcode (legada)
 *   - Payload: shape similar mas não idêntico (validar campo a campo)
 *
 * Docs: docs/research/EVOLUTION_GO.md
 * Config: EVOLUTION_GO_URL + EVOLUTION_GO_KEY no .env
 */

import type { WhatsAppProvider, SendResult, MediaData, ConnectionStatus, QRCodeResult } from "./types";

// Config — lida do DB (app_settings) ou env. Igual ao pattern do evolution.ts.
let GO_URL = "";
let GO_KEY = "";
let _cfgLoadedAt = 0;
const CFG_TTL = 30_000;

async function loadConfig(): Promise<void> {
  if (_cfgLoadedAt && Date.now() - _cfgLoadedAt < CFG_TTL) return;
  try {
    const { supabaseAdmin } = await import("@/lib/supabase_admin");
    let dbUrl = "";
    let dbKey = "";
    if (supabaseAdmin) {
      const res = await supabaseAdmin
        .from("app_settings")
        .select("key, value")
        .in("key", ["evolution_go_url", "evolution_go_key"]);
      const data = Array.isArray(res?.data) ? res.data : [];
      for (const row of data) {
        if (row.key === "evolution_go_url" && row.value) dbUrl = row.value;
        if (row.key === "evolution_go_key" && row.value) dbKey = row.value;
      }
    }
    GO_URL = dbUrl || process.env.EVOLUTION_GO_URL || "";
    GO_KEY = dbKey || process.env.EVOLUTION_GO_KEY || "";
    _cfgLoadedAt = Date.now();
  } catch {
    GO_URL = process.env.EVOLUTION_GO_URL || "";
    GO_KEY = process.env.EVOLUTION_GO_KEY || "";
    _cfgLoadedAt = Date.now();
  }
}

export function invalidateEvolutionGoCache(): void {
  _cfgLoadedAt = 0;
  GO_URL = "";
  GO_KEY = "";
}

/**
 * Fetch pro Evolution GO. Autenticação DUAL (confirmada na prática):
 *   - Header `apikey`: GLOBAL_API_KEY (autentica acesso ao servidor)
 *   - Header `token`: token da instância específica (identifica QUAL instância)
 *
 * Sem o `token`, o middleware busca o GLOBAL_API_KEY na coluna `token` das
 * instâncias e não acha (401 "not authorized"). Por isso criamos instâncias
 * com token = GLOBAL_API_KEY (mais simples pra multi-tenant).
 *
 * As rotas do GO são /send/text, /connect/status etc (mais RESTful).
 */
async function goFetch(path: string, body?: unknown, instanceToken?: string, timeoutMs: number = 30000): Promise<any> {
  await loadConfig();
  if (!GO_URL) throw new Error("Evolution GO não configurado. Defina EVOLUTION_GO_URL nas configurações.");
  const cleanToken = typeof instanceToken === "string" ? instanceToken.trim() : "";
  if (!cleanToken || (GO_KEY && cleanToken === GO_KEY)) {
    throw new Error("Evolution GO requer evo_go_token exclusivo da instância (token global não permitido).");
  }
  const url = GO_URL.replace(/\/+$/, "") + path;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    apikey: GO_KEY,
    token: cleanToken,
  };
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json?.message || json?.error || json?.response?.message || `Evolution GO HTTP ${res.status}`;
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return json;
}

/**
 * Resolve o token exclusivo da instância pelo nome (`provider_config.evo_go_token`).
 * Nunca faz fallback para o token global `GO_KEY` para evitar isolamento cross-tenant.
 */
async function resolveInstanceToken(instanceName: string): Promise<string> {
  await loadConfig();
  const globalKey = GO_KEY || process.env.EVOLUTION_GO_KEY || "";
  const { supabaseAdmin } = await import("@/lib/supabase_admin");
  let instanceToken = "";
  if (supabaseAdmin) {
    const { data } = await supabaseAdmin
      .from("channel_connections")
      .select("provider_config")
      .eq("instance_name", instanceName)
      .maybeSingle();
    const cfg = (data as { provider_config?: Record<string, unknown> } | null)?.provider_config;
    instanceToken = typeof cfg?.evo_go_token === "string" ? cfg.evo_go_token.trim() : "";
  }
  if (!instanceToken || (globalKey && instanceToken === globalKey)) {
    throw new Error(`Evolution GO requer evo_go_token exclusivo da instância "${instanceName}" (token global não permitido).`);
  }
  return instanceToken;
}

function formatNumberForGo(remoteJid: string): string {
  if (!remoteJid) return "";
  const cleaned = remoteJid.replace(/^phone:/i, "").trim();
  if (cleaned.includes("@g.us") || cleaned.includes("@lid")) return cleaned;
  return cleaned.replace(/@.*$/, "").replace(/\D/g, "");
}

// ============================================================================
// Implementação da interface
// ============================================================================

export const evolutionGo: WhatsAppProvider = {
  name: "evolution_go",

  async sendText(
    remoteJid: string,
    text: string,
    instanceName: string,
    options?: { delay?: number; linkPreview?: boolean }
  ): Promise<SendResult> {
    try {
      const token = await resolveInstanceToken(instanceName);
      const cleanNumber = formatNumberForGo(remoteJid);
      if (!cleanNumber) {
        return { ok: false, error: `Número de destino inválido: "${remoteJid}"` };
      }
      const payload: Record<string, any> = {
        instance: instanceName,
        number: cleanNumber,
        text,
      };
      if (options?.delay && options.delay > 0) {
        payload.delay = options.delay;
      }
      const res = await goFetch("/send/text", payload, token);
      const msgId = res?.key?.id || res?.messageId || res?.id;
      return { ok: true, messageId: msgId, status: "sent" };
    } catch (e: any) {
      console.error("[EvolutionGO] Falha no sendText:", e?.message || e);
      return { ok: false, error: e.message };
    }
  },

  async sendMedia(remoteJid: string, caption: string, media: MediaData, instanceName: string, options?: { delay?: number }): Promise<SendResult> {
    try {
      const token = await resolveInstanceToken(instanceName);
      const cleanNumber = formatNumberForGo(remoteJid);
      if (!cleanNumber) {
        return { ok: false, error: `Número de destino inválido: "${remoteJid}"` };
      }

      // Determina a fonte da mídia: prefere base64 (garantia de imagem chega,
      // não vira link). Se só vier URL, é responsabilidade do channel.ts já ter
      // baixado e preenchido base64. Aqui só ACEITA o que vier.
      const hasBase64 = media.base64 && media.base64.length > 100;

      const payload: Record<string, any> = {
        instance: instanceName,
        number: cleanNumber,
        mediatype: media.type,
        fileName: media.fileName || `file.${media.type === "image" ? "jpg" : media.type === "audio" ? "ogg" : "bin"}`,
        mimetype: media.mimetype || (media.type === "audio" ? "audio/ogg; codecs=opus" : "application/octet-stream"),
        caption: caption || "",
      };
      if (options?.delay && options.delay > 0) {
        payload.delay = options.delay;
      }
      if (media.type === "audio") {
        payload.ptt = true;
        payload.isPtt = true;
      }
      if (hasBase64) {
        payload.base64 = media.base64!.replace(/^data:[^;]+;base64,/, "");
      } else if (media.mediaUrl || media.url) {
        payload.media = media.mediaUrl || media.url;
        console.warn("[EvolutionGO] sendMedia chamado sem base64 — usando URL (pode aparecer como link). URL:", media.mediaUrl || media.url);
      } else {
        return { ok: false, error: "Mídia sem base64 nem URL — nada pra enviar." };
      }

      const res = await goFetch("/send/media", payload, token, 120000);
      const msgId = res?.key?.id || res?.messageId || res?.id;
      return { ok: true, messageId: msgId, status: "sent" };
    } catch (e: any) {
      console.error("[EvolutionGO] Falha no sendMedia:", e?.message || e);
      return { ok: false, error: e.message };
    }
  },

  async getStatus(instanceName: string): Promise<ConnectionStatus> {
    try {
      const token = await resolveInstanceToken(instanceName);
      const res = await goFetch(`/instance/status`, { instance: instanceName }, token);
      // O GO retorna { status: "open"|"close"|"connecting", ... }
      let state = (res?.status || res?.state || res?.instance?.status || "unknown").toLowerCase();
      if (state === "connected") state = "open";
      if (state === "disconnected") state = "close";
      return { state: state as ConnectionStatus["state"], data: res };
    } catch (e: any) {
      if (e.message.includes("404") || e.message.includes("not found")) {
        return { state: "not_found" };
      }
      return { state: "unknown" };
    }
  },

  async getQR(instanceName: string): Promise<QRCodeResult> {
    try {
      const token = await resolveInstanceToken(instanceName);
      const res = await goFetch("/instance/qr", undefined, token);
      // O GO retorna { qrcode: { code: "...", base64: "..." } } ou pairing code.
      return {
        qr: res?.qrcode?.code || res?.qrcode,
        base64: res?.qrcode?.base64,
        pairingCode: res?.pairingCode,
      };
    } catch (e: any) {
      return { error: e.message };
    }
  },

  async checkNumbers(numbers: string[], instanceName: string): Promise<Record<string, boolean>> {
    try {
      const token = await resolveInstanceToken(instanceName);
      const res = await goFetch("/chat/whatsapp", {
        instance: instanceName,
        numbers: numbers.map(n => n.replace(/\D/g, "")),
      }, token);
      // O GO retorna array de { jid, exists }
      const arr = Array.isArray(res) ? res : (res?.data || []);
      const map: Record<string, boolean> = {};
      for (const item of arr) {
        const num = (item.number || item.jid || "").replace(/\D/g, "");
        map[num] = !!item.exists;
      }
      return map;
    } catch {
      // Fallback: presume que existem (não bloqueia disparo).
      const map: Record<string, boolean> = {};
      for (const n of numbers) map[n.replace(/\D/g, "")] = true;
      return map;
    }
  },

  async checkNumbersDetailed(
    numbers: string[],
    instanceName: string
  ): Promise<Record<string, { exists: boolean; jid: string | null }>> {
    try {
      const token = await resolveInstanceToken(instanceName);
      const res = await goFetch("/chat/whatsapp", {
        instance: instanceName,
        numbers: numbers.map(n => n.replace(/\D/g, "")),
      }, token);
      const arr = Array.isArray(res) ? res : (res?.data || []);
      const map: Record<string, { exists: boolean; jid: string | null }> = {};
      for (const item of arr) {
        const num = (item.number || item.jid || "").replace(/\D/g, "");
        map[num] = { exists: !!item.exists, jid: item.jid || (item.exists ? `${num}@s.whatsapp.net` : null) };
      }
      return map;
    } catch {
      // Fallback
      const map: Record<string, { exists: boolean; jid: string | null }> = {};
      for (const n of numbers) {
        const d = n.replace(/\D/g, "");
        if (d) map[d] = { exists: true, jid: `${d}@s.whatsapp.net` };
      }
      return map;
    }
  },

  async fetchProfilePicture(remoteJid: string, instanceName: string): Promise<string | null> {
    const instanceToken = await resolveInstanceToken(instanceName);

    const cleanNumber = formatNumberForGo(remoteJid);
    if (!cleanNumber) return null;

    if (!GO_URL) throw new Error("Evolution GO não configurado.");
    const response = await fetch(`${GO_URL.replace(/\/+$/, "")}/message/avatar`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: GO_KEY, token: instanceToken },
      body: JSON.stringify({ instance: instanceName, number: cleanNumber }),
      signal: AbortSignal.timeout(5000),
    });
    const payload: unknown = await response.json();
    if (!response.ok) {
      const message = JSON.stringify(payload);
      if ([400, 404].includes(response.status) && !/instance|instância|offline|unauthorized|forbidden|<html/i.test(message) &&
          /(?:contact not found|no profile (?:picture|photo)|profile (?:picture|photo) (?:not found|not available)|item-not-found)/i.test(message)) return null;
      throw new Error(`Evolution GO HTTP ${response.status}`);
    }
    if (!payload || typeof payload !== "object") throw new Error("Resposta de foto inválida da Evolution GO.");
    const record = payload as Record<string, unknown>;
    const key = ["pictureUrl", "url", "avatar"].find((field) => field in record);
    if (!key) throw new Error("Resposta de foto inválida da Evolution GO.");
    const url = record[key];
    if (url === null || url === "") return null;
    if (typeof url !== "string") throw new Error("Resposta de foto inválida da Evolution GO.");
    return url;
  },
};

export interface EvolutionGoProxyPayload {
  enabled: boolean;
  host?: string;
  port?: string | number;
  protocol?: "http" | "https" | "socks4" | "socks5";
  username?: string;
  password?: string;
}

async function resolveGoInstanceId(instanceName: string, token: string): Promise<string> {
  try {
    const allRes = await goFetch("/instance/all", undefined, token, 10_000);
    const list = Array.isArray(allRes?.data) ? allRes.data : [];
    const match = (list as Array<{ id?: string | number; name?: string }>).find(
      (item) => item?.name === instanceName,
    );
    if (match?.id != null) return String(match.id);
  } catch {
    // Fallback para o próprio instanceName caso /instance/all falhe
  }
  return instanceName;
}

export async function setEvolutionGoProxy(
  instanceName: string,
  proxy: EvolutionGoProxyPayload,
): Promise<unknown> {
  const token = await resolveInstanceToken(instanceName);
  const targetId = await resolveGoInstanceId(instanceName, token);
  return goFetch(
    `/instance/proxy/${encodeURIComponent(targetId)}`,
    {
      enabled: Boolean(proxy.enabled),
      host: proxy.host || "",
      port: String(proxy.port || ""),
      protocol: proxy.protocol || "http",
      username: proxy.username || "",
      password: proxy.password || "",
    },
    token,
    15_000,
  );
}

export async function removeEvolutionGoProxy(instanceName: string): Promise<unknown> {
  return setEvolutionGoProxy(instanceName, {
    enabled: false,
    host: "",
    port: "",
    protocol: "http",
    username: "",
    password: "",
  });
}

export async function getEvolutionGoServerConfig(): Promise<{ url: string; key: string } | null> {
  await loadConfig();
  const cleanUrl = (GO_URL || process.env.EVOLUTION_GO_URL || "").trim().replace(/\/+$/, "");
  const cleanKey = (GO_KEY || process.env.EVOLUTION_GO_KEY || "").trim();
  if (!cleanUrl) return null;
  return { url: cleanUrl, key: cleanKey };
}

export async function disconnectEvolutionGoInstance(
  instanceName: string,
  explicitToken?: string,
): Promise<boolean> {
  const srv = await getEvolutionGoServerConfig();
  if (!srv) return false;
  const token = (explicitToken && explicitToken.trim()) || (await resolveInstanceToken(instanceName));
  const res = await fetch(`${srv.url}/instance/disconnect`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: srv.key, token },
    body: JSON.stringify({ instance: instanceName }),
    signal: AbortSignal.timeout(10_000),
  });
  return res.ok;
}

export async function restartEvolutionGoInstance(
  instanceName: string,
  explicitToken?: string,
): Promise<boolean> {
  const srv = await getEvolutionGoServerConfig();
  if (!srv) throw new Error("Evolution GO não configurado");
  const token = (explicitToken && explicitToken.trim()) || (await resolveInstanceToken(instanceName));
  const headers = { "Content-Type": "application/json", apikey: srv.key, token };
  await fetch(`${srv.url}/instance/disconnect`, {
    method: "POST",
    headers,
    body: JSON.stringify({ instance: instanceName }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {});
  const res = await fetch(`${srv.url}/instance/connect`, {
    method: "POST",
    headers,
    body: JSON.stringify({ instance: instanceName }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Evolution GO restart HTTP ${res.status}`);
  }
  return true;
}

export async function deleteEvolutionGoInstance(
  instanceName: string,
  explicitToken?: string,
): Promise<boolean> {
  const srv = await getEvolutionGoServerConfig();
  if (!srv) return false;
  let token = explicitToken?.trim() || "";
  if (!token) {
    token = await resolveInstanceToken(instanceName).catch(() => "");
  }
  const allHeaders = { "Content-Type": "application/json", apikey: srv.key, token: token || srv.key };
  const allRes = await fetch(`${srv.url}/instance/all`, {
    headers: allHeaders,
    signal: AbortSignal.timeout(10_000),
  });
  const allJson = (await allRes.json().catch(() => ({}))) as {
    data?: Array<{ id?: string | number; name?: string; token?: string }>;
  };
  const list = Array.isArray(allJson?.data) ? allJson.data : [];
  const match = list.find((x) => x?.name === instanceName);
  if (!match?.id) return false;
  const delToken = token || (typeof match.token === "string" && match.token.trim()) || srv.key;
  const delRes = await fetch(`${srv.url}/instance/delete/${encodeURIComponent(String(match.id))}`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", apikey: srv.key, token: delToken },
    signal: AbortSignal.timeout(10_000),
  });
  if (!delRes.ok) {
    throw new Error(`Evolution GO delete HTTP ${delRes.status}`);
  }
  return true;
}
