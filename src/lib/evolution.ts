/**
 * Evolution API v2 Integration Helper
 * Follows specs from: https://doc.evolution-api.com/v2/api-reference/
 *
 * As credenciais (URL/API Key/Instance) podem vir de duas fontes:
 *   1) tabela app_settings (chaves: evolution_url, evolution_api_key, evolution_instance)
 *      → permite trocar o servidor da Evolution sem rebuild, pela aba Configurações.
 *   2) Variáveis de ambiente EVOLUTION_API_URL/KEY/INSTANCE (fallback).
 * O DB tem precedência. Cache em memória de 15s evita 1 round-trip por request.
 */

import axios from "axios";
import crypto from "crypto";
import http from "http";
import https from "https";
import { createClient } from "@supabase/supabase-js";
import { isPrivateOrLocalHost } from "@/lib/url-guard";

let EVO_URL  = process.env.EVOLUTION_API_URL  || "";
let EVO_KEY  = process.env.EVOLUTION_API_KEY  || "";
// Sem default chumbado. Resolução em ordem: app_settings.evolution_instance
// → process.env.EVOLUTION_INSTANCE → auto-discover via /instance/fetchInstances
// (e o resultado é persistido no DB pra próxima chamada).
let INSTANCE = process.env.EVOLUTION_INSTANCE || "";
let _cfgLoadedAt = 0;
let _autoDiscoverTried = false; // evita martelar fetchInstances por request
const CFG_TTL_MS = 15_000;

async function loadEvoCfg(force = false): Promise<void> {
  if (!force && _cfgLoadedAt && Date.now() - _cfgLoadedAt < CFG_TTL_MS) return;
  const SUPA_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const SUPA_SR  = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPA_URL || !SUPA_SR) { _cfgLoadedAt = Date.now(); return; }
  try {
    const supa = createClient(SUPA_URL, SUPA_SR, { auth: { persistSession: false } });
    const { data } = await supa
      .from("app_settings")
      .select("key,value")
      .in("key", ["evolution_url", "evolution_api_key", "evolution_instance"]);
    const map: Record<string, string> = {};
    for (const r of (data ?? [])) {
      const v = (r?.value ?? "").trim();
      if (v) map[r.key] = v;
    }
    EVO_URL  = map.evolution_url      || process.env.EVOLUTION_API_URL  || "";
    EVO_KEY  = map.evolution_api_key  || process.env.EVOLUTION_API_KEY  || "";
    INSTANCE = map.evolution_instance || process.env.EVOLUTION_INSTANCE || "";
  } catch { /* mantém os valores atuais; melhor que crashar todas as rotas */ }
  _cfgLoadedAt = Date.now();
}

/** Invalida o cache para forçar releitura da próxima chamada (após troca de VPS pela UI). */
export function invalidateEvolutionCache(): void { _cfgLoadedAt = 0; _autoDiscoverTried = false; }

/**
 * Auto-descobre uma instância existente na Evolution se nenhuma estiver
 * configurada. Usa a 1ª retornada por /instance/fetchInstances e persiste no
 * DB pra próxima chamada não precisar redescobrir. Roda no máx 1 vez por
 * "ciclo" (até invalidateEvolutionCache).
 *
 * Por que isso existe: o user pediu pra remover qualquer chumbo de "sdr".
 * Sem auto-descoberta, qualquer rota disparada antes do user salvar uma
 * instância pela UI quebraria com "Sem instância configurada". Agora basta
 * a Evolution ter QUALQUER instância (não importa o nome) que o app pega
 * sozinho.
 */
async function autoDiscoverInstance(): Promise<string> {
  if (_autoDiscoverTried) return INSTANCE;
  _autoDiscoverTried = true;
  if (!EVO_URL || !EVO_KEY) return "";
  try {
    const base = EVO_URL.endsWith("/") ? EVO_URL.slice(0, -1) : EVO_URL;
    const res = await axios({
      url: `${base}/instance/fetchInstances`,
      method: "GET",
      headers: { apikey: EVO_KEY, "Content-Type": "application/json" },
      timeout: 10000,
      httpAgent,
      httpsAgent,
      transformResponse: [(d) => d],
    });
    let body: any = res.data;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { return ""; } }
    const list = Array.isArray(body) ? body : (body?.instances || body?.data || []);
    if (!Array.isArray(list) || list.length === 0) return "";
    const first = list[0];
    const name = first?.instance?.instanceName || first?.instance?.name || first?.instanceName || first?.name;
    if (!name || typeof name !== "string") return "";
    INSTANCE = name;
    // Persiste no DB pra próxima chamada não precisar redescobrir.
    const SUPA_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const SUPA_SR  = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (SUPA_URL && SUPA_SR) {
      try {
        const supa = createClient(SUPA_URL, SUPA_SR, { auth: { persistSession: false } });
        await supa.from("app_settings").upsert(
          { key: "evolution_instance", value: name, updated_at: new Date().toISOString() },
          { onConflict: "key" }
        );
      } catch { /* ignore */ }
    }
    return name;
  } catch {
    return "";
  }
}

/**
 * Resolve a instância a usar quando o caller não especificou.
 * Carrega cfg do DB (se TTL expirou) e auto-descobre se ainda estiver vazia.
 * Lança erro claro se não conseguir resolver — assim o caller sabe que precisa
 * configurar Evolution antes de tentar enviar mensagem.
 */
export async function resolveInstance(provided?: string): Promise<string> {
  if (provided && provided.trim()) return provided.trim();
  await loadEvoCfg();
  if (INSTANCE) return INSTANCE;
  const discovered = await autoDiscoverInstance();
  if (discovered) return discovered;
  throw new Error(
    "Nenhuma instância Evolution configurada nem encontrada na API. " +
    "Crie uma instância em Configurações → Evolution API ou clique 'Conectar' na aba do Agente."
  );
}

/**
 * Lê as credenciais atuais. Por padrão dispara auto-descoberta da instância
 * se DB/env não tiverem valor — assim quem consome `cfg.instance` nunca
 * recebe string vazia (a menos que a Evolution não tenha NENHUMA instância,
 * caso em que vem "" silenciosamente — chamadas que dependem disso vão
 * falhar com erro claro pelo `resolveInstance()`).
 *
 * Use `{ resolve: false }` quando só quiser ler o estado bruto (ex: tela de
 * Configurações precisa mostrar "(vazio)" sem dispar fetchInstances).
 */
export async function getEvolutionConfig(
  forceOrOpts: boolean | { force?: boolean; resolve?: boolean } = false
): Promise<{ url: string; apiKey: string; instance: string; source: "db+env" | "env"; }> {
  const opts = typeof forceOrOpts === "boolean" ? { force: forceOrOpts, resolve: true } : { resolve: true, ...forceOrOpts };
  await loadEvoCfg(!!opts.force);
  if (opts.resolve && !INSTANCE) {
    await autoDiscoverInstance().catch(() => "");
  }
  return {
    url: EVO_URL,
    apiKey: EVO_KEY,
    instance: INSTANCE,
    source: process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY ? "db+env" : "env",
  };
}

const allowInsecureEvolutionTls =
  process.env.EVOLUTION_ALLOW_INSECURE_TLS === "true" ||
  process.env.EVOLUTION_ALLOW_INSECURE_TLS === "1";

export const evolutionHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 50,
  maxFreeSockets: 10,
  keepAliveMsecs: 30_000,
  family: 4,
});

export const evolutionHttpsAgent = new https.Agent({
  rejectUnauthorized: !allowInsecureEvolutionTls,
  keepAlive: true,
  maxSockets: 50,
  maxFreeSockets: 10,
  keepAliveMsecs: 30_000,
  family: 4,
});

const httpAgent = evolutionHttpAgent;
const httpsAgent = evolutionHttpsAgent;

async function evoFetch(path: string, method: string = "GET", body?: unknown, timeoutMs: number = 30000) {
  await loadEvoCfg();
  if (!EVO_URL || EVO_URL.includes("url_aqui")) {
    throw new Error("Evolution API URL não configurada. Configure em Configurações → Evolution API ou no .env.local.");
  }

  const url = `${EVO_URL.endsWith("/") ? EVO_URL.slice(0, -1) : EVO_URL}${path}`;

  try {
    const res = await axios({
      url,
      method,
      headers: {
        "Content-Type": "application/json",
        apikey: EVO_KEY,
      },
      data: body,
      timeout: timeoutMs, // 30s default; presence usa curto (cosmético, não pode travar envio)
      httpAgent,
      httpsAgent,
      // Pede ao axios pra não lançar pelo content-type; queremos inspecionar a resposta bruta
      transformResponse: [(data) => data],
    });

    // Se o host respondeu com HTML (ex: página de erro do Easypanel, Cloudflare, Nginx),
    // o backend da Evolution está offline ou em crash. Joga um erro curto e acionável.
    const raw = typeof res.data === "string" ? res.data : JSON.stringify(res.data);
    // axios 1.19: headers podem ser AxiosHeaders (usa .get) ou plain object.
    const h = res.headers as any;
    const contentType: string = h?.get?.("content-type") ?? h?.["content-type"] ?? "";
    const looksLikeHtml =
      (typeof raw === "string" && raw.trim().toLowerCase().startsWith("<!doctype")) ||
      (typeof raw === "string" && raw.trim().toLowerCase().startsWith("<html")) ||
      /content-type:\s*text\/html/i.test(String(contentType));
    if (looksLikeHtml) {
      throw new Error("Evolution API offline: o host respondeu com uma página de erro (provavelmente o container parou no Easypanel). Reinicia o serviço.");
    }

    // Parse o JSON manualmente agora que já validamos
    try {
      return typeof res.data === "string" ? JSON.parse(res.data) : res.data;
    } catch {
      // Resposta não é JSON nem HTML — retorna crua mesmo (raro, mas acontece em endpoints vazios)
      return res.data;
    }
  } catch (err: any) {
    if (err.code === 'ECONNABORTED') {
       throw new Error("Timeout: A Evolution API demorou muito para responder. Verifique sua conexão ou o servidor.");
    }
    if (err.code === 'ENOTFOUND' || err.code === 'ECONNREFUSED') {
       throw new Error(`Evolution API inacessível (${err.code}): confere se EVOLUTION_API_URL está correto e se o container está rodando.`);
    }
    const status = err.response?.status || "Network";
    // Se o erro já foi enriquecido acima (Evolution offline), propaga sem envelopar
    if (err.message?.startsWith("Evolution API offline")) throw err;

    const rawResp = err.response?.data;
    const errorDetail = typeof rawResp === 'object'
      ? JSON.stringify(rawResp)
      : (typeof rawResp === "string" && rawResp.trim().toLowerCase().startsWith("<!doctype"))
        ? "servidor respondeu HTML (provavelmente offline)"
        : (rawResp || err.message);

    console.error(`Evolution API Error [${method} ${path}]: ${String(errorDetail).slice(0, 200)}`);
    throw new Error(`Erro ${status}: ${String(errorDetail).slice(0, 300)}`);
  }
}

function resolveEvolutionTargetJid(raw: string): string {
  const cleanNum = String(raw || "").replace(/^phone:/i, "").trim();
  if (cleanNum.endsWith("@c.us")) {
    return cleanNum.replace(/@c\.us$/i, "@s.whatsapp.net");
  }
  if (cleanNum.includes("@") && (cleanNum.endsWith("@s.whatsapp.net") || cleanNum.endsWith("@g.us") || cleanNum.endsWith("@lid"))) {
    return cleanNum;
  }
  const digits = cleanNum.replace(/@.*$/, "").replace(/\D/g, "");
  return digits ? `${digits}@s.whatsapp.net` : cleanNum;
}

// ================= PERFIL DETERMINÍSTICO DE BROWSER 1:1 POR INSTÂNCIA (A5) =================
export interface EvolutionBrowserProfile {
  os: "Windows" | "macOS";
  browser: "Chrome" | "Edge" | "Safari";
  version: string;
  tuple: [string, string, string];
}

const EVOLUTION_BROWSER_POOL: ReadonlyArray<Omit<EvolutionBrowserProfile, "tuple">> = [
  { os: "Windows", browser: "Chrome", version: "131.0.6778.204" },
  { os: "Windows", browser: "Chrome", version: "132.0.6834.110" },
  { os: "Windows", browser: "Chrome", version: "133.0.6943.98" },
  { os: "Windows", browser: "Chrome", version: "134.0.6998.88" },
  { os: "Windows", browser: "Chrome", version: "135.0.7049.52" },
  { os: "Windows", browser: "Edge", version: "132.0.2957.127" },
  { os: "Windows", browser: "Edge", version: "133.0.3065.69" },
  { os: "Windows", browser: "Edge", version: "134.0.3124.51" },
  { os: "macOS", browser: "Chrome", version: "132.0.6834.159" },
  { os: "macOS", browser: "Chrome", version: "134.0.6998.45" },
  { os: "macOS", browser: "Safari", version: "18.2" },
  { os: "macOS", browser: "Safari", version: "18.3" },
  { os: "macOS", browser: "Edge", version: "133.0.3065.82" },
];

/**
 * Gera um perfil de browser determinístico e consistente 1:1 por `instanceName`
 * (evita clonar o fingerprint default idêntico do Baileys em todas as instâncias).
 */
export function deriveInstanceBrowserProfile(instanceName: string): EvolutionBrowserProfile {
  const clean = String(instanceName || "default").trim().toLowerCase() || "default";
  const digest = crypto.createHash("sha256").update(`evo-browser-v1:${clean}`).digest();
  const idx = digest.readUInt32BE(0) % EVOLUTION_BROWSER_POOL.length;
  const picked = EVOLUTION_BROWSER_POOL[idx];
  return {
    os: picked.os,
    browser: picked.browser,
    version: picked.version,
    tuple: [picked.os, picked.browser, picked.version],
  };
}

/**
 * Normaliza `statusJidList` para `<digits>@s.whatsapp.net`, removendo inválidos e duplicados.
 */
export function normalizeStatusJidList(statusJidList: string[] = []): string[] {
  const seen = new Set<string>();
  const cleanList: string[] = [];
  for (const rawEntry of statusJidList) {
    const raw = String(rawEntry || "").trim();
    if (!raw) continue;
    const digits = raw.replace(/@.*$/, "").replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) continue;
    const jid = `${digits}@s.whatsapp.net`;
    if (!seen.has(jid)) {
      seen.add(jid);
      cleanList.push(jid);
    }
  }
  return cleanList;
}

const _emptyStatusWarnedAt = new Map<string, number>();
const EMPTY_STATUS_WARN_COOLDOWN_MS = 5 * 60_000;

// ================= CACHE PERSISTENTE & THROTTLING PARA onWhatsApp =================
export const WA_VAL_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias
export const WA_VAL_CACHE_MAX_ENTRIES = 5000; // LRU máximo por escopo
export const WA_VAL_THROTTLE_MS = 2500; // >= 2,5s entre chamadas em lote (anti-scraping)
const WA_VAL_BATCH_SIZE = 10;
const WA_VAL_MEM_SYNC_TTL_MS = 5 * 60_000;

export interface WaValidationCacheEntry {
  exists: boolean;
  jid: string | null;
  checkedAt: number;
  lastAccessAt: number;
}

export interface CheckWhatsAppNumbersOptions {
  scope?: string;
  clientId?: string;
  bypassCache?: boolean;
  throttleMs?: number;
}

interface ScopeCacheBucket {
  loadedAt: number;
  entries: Map<string, WaValidationCacheEntry>;
}

const _waValCacheByScope = new Map<string, ScopeCacheBucket>();
const _instanceScopeCache = new Map<string, { scope: string; loadedAt: number }>();
const _lastWaValCallAtByInstance = new Map<string, number>();
const _waValQueueByInstance = new Map<string, Promise<void>>();

export function resetWaValidationCacheForTests(): void {
  _waValCacheByScope.clear();
  _instanceScopeCache.clear();
  _lastWaValCallAtByInstance.clear();
  _waValQueueByInstance.clear();
  _emptyStatusWarnedAt.clear();
}

function getEvolutionServiceSupabase() {
  const SUPA_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const SUPA_SR = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPA_URL || !SUPA_SR) return null;
  try {
    return createClient(SUPA_URL, SUPA_SR, { auth: { persistSession: false } });
  } catch {
    return null;
  }
}

async function resolveWaValidationScope(
  instance: string,
  options?: CheckWhatsAppNumbersOptions
): Promise<string> {
  const explicit = (options?.scope || options?.clientId || "").trim();
  if (explicit) return explicit;

  const cached = _instanceScopeCache.get(instance);
  const now = Date.now();
  if (cached && now - cached.loadedAt < WA_VAL_MEM_SYNC_TTL_MS) {
    return cached.scope;
  }

  let resolved = `inst_${instance.trim().replace(/[^a-zA-Z0-9._-]/g, "_")}`;
  const supa = getEvolutionServiceSupabase();
  if (supa) {
    try {
      const q = supa.from("channel_connections").select("client_id");
      if (q && typeof q.eq === "function") {
        const res = await q.eq("instance_name", instance).maybeSingle();
        const cid = (res?.data as { client_id?: string | null } | null)?.client_id;
        if (cid && String(cid).trim()) {
          resolved = String(cid).trim();
        }
      }
    } catch {
      /* fallback seguro para escopo da instância */
    }
  }

  _instanceScopeCache.set(instance, { scope: resolved, loadedAt: now });
  return resolved;
}

function pruneWaValidationEntries(
  entries: Map<string, WaValidationCacheEntry>,
  nowMs: number
): void {
  for (const [key, entry] of entries.entries()) {
    if (!entry || nowMs - entry.checkedAt > WA_VAL_CACHE_TTL_MS) {
      entries.delete(key);
    }
  }
  if (entries.size <= WA_VAL_CACHE_MAX_ENTRIES) return;
  const sorted = Array.from(entries.entries()).sort(
    (a, b) => (b[1].lastAccessAt || b[1].checkedAt) - (a[1].lastAccessAt || a[1].checkedAt)
  );
  entries.clear();
  for (const [k, v] of sorted.slice(0, WA_VAL_CACHE_MAX_ENTRIES)) {
    entries.set(k, v);
  }
}

async function loadWaValidationScopeCache(scope: string, nowMs: number): Promise<Map<string, WaValidationCacheEntry>> {
  const existing = _waValCacheByScope.get(scope);
  if (existing && nowMs - existing.loadedAt < WA_VAL_MEM_SYNC_TTL_MS) {
    pruneWaValidationEntries(existing.entries, nowMs);
    return existing.entries;
  }

  const entries = existing ? existing.entries : new Map<string, WaValidationCacheEntry>();
  const cacheKey = `wa_val_cache:${scope}`;
  const supa = getEvolutionServiceSupabase();
  if (supa) {
    try {
      const q = supa.from("app_settings").select("value");
      if (q && typeof q.eq === "function") {
        const res = await q.eq("key", cacheKey).maybeSingle();
        const raw = (res?.data as { value?: string | null } | null)?.value;
        if (typeof raw === "string" && raw.trim().startsWith("{")) {
          const parsed = JSON.parse(raw) as {
            entries?: Record<string, Partial<WaValidationCacheEntry>>;
          };
          const record = parsed?.entries && typeof parsed.entries === "object" ? parsed.entries : {};
          for (const [phone, item] of Object.entries(record)) {
            if (!phone || !item || typeof item.exists !== "boolean") continue;
            const checkedAt = Number(item.checkedAt || 0);
            if (!Number.isFinite(checkedAt) || nowMs - checkedAt > WA_VAL_CACHE_TTL_MS) continue;
            const prev = entries.get(phone);
            if (!prev || checkedAt >= prev.checkedAt) {
              entries.set(phone, {
                exists: item.exists,
                jid: typeof item.jid === "string" ? item.jid : null,
                checkedAt,
                lastAccessAt: Number(item.lastAccessAt || checkedAt),
              });
            }
          }
        }
      }
    } catch {
      /* mantém cache em memória se app_settings não estiver acessível */
    }
  }

  pruneWaValidationEntries(entries, nowMs);
  _waValCacheByScope.set(scope, { loadedAt: nowMs, entries });
  return entries;
}

async function persistWaValidationScopeCache(
  scope: string,
  entries: Map<string, WaValidationCacheEntry>,
  nowMs: number
): Promise<void> {
  pruneWaValidationEntries(entries, nowMs);
  const supa = getEvolutionServiceSupabase();
  if (!supa) return;

  const cacheKey = `wa_val_cache:${scope}`;
  const serialized: Record<string, WaValidationCacheEntry> = {};
  for (const [phone, entry] of entries.entries()) {
    serialized[phone] = entry;
  }
  try {
    const tbl = supa.from("app_settings");
    if (tbl && typeof tbl.upsert === "function") {
      await tbl.upsert(
        {
          key: cacheKey,
          value: JSON.stringify({ entries: serialized, updatedAt: nowMs }),
          updated_at: new Date(nowMs).toISOString(),
        },
        { onConflict: "key" }
      );
    }
  } catch {
    /* persistência best-effort */
  }
}

async function runThrottledWaValidationCall<T>(
  instance: string,
  throttleMs: number,
  fn: () => Promise<T>
): Promise<T> {
  const prev = _waValQueueByInstance.get(instance) || Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  _waValQueueByInstance.set(instance, prev.then(() => current));

  await prev;
  try {
    const minGap = Math.max(0, throttleMs);
    const lastAt = _lastWaValCallAtByInstance.get(instance) || 0;
    const waitMs = lastAt > 0 ? lastAt + minGap - Date.now() : 0;
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    _lastWaValCallAtByInstance.set(instance, Date.now());
    return await fn();
  } finally {
    releaseCurrent();
  }
}

export const evolution = {
  /**
   * Snapshot SÍNCRONO da instância atual (pode estar vazio se ainda não foi
   * resolvida). Útil pra logs e UI; pra lógica que DEPENDE da instância,
   * use `await evolution.getActiveInstance()` que dispara auto-descoberta.
   */
  get instanceName() { return INSTANCE; },

  /** Versão async que garante resolução (DB → env → auto-discover). */
  async getActiveInstance(): Promise<string> {
    return resolveInstance();
  },

  async fetchInstances() {
     return evoFetch(`/instance/fetchInstances`);
  },

  async getStatus(instance?: string) {
    instance = await resolveInstance(instance);
    try {
      // EVOLUTION v2 BUG FIX:
      // O endpoint /instance/connectionState/:instanceName frequentemente fica preso
      // no status "connecting" ou "close" mesmo quando a instância está online e funcional.
      // A recomendação da comunidade é utilizar o /instance/fetchInstances que reflete
      // o status real (connectionStatus) e contém os dados completos do profile.
      const allData = await evoFetch(`/instance/fetchInstances?instanceName=${instance}`);
      const list = Array.isArray(allData) ? allData : (allData?.instances || []);
      
      const match = list.find((i: any) => {
        const name = i.instance?.instanceName || i.instance?.name || i.name || i.instanceName;
        return name === instance;
      });

      if (!match) {
        return { state: "not_found", data: null };
      }

      let state = (match.instance?.connectionStatus || match.connectionStatus || "unknown").toLowerCase();
      // Mapeamento v2 -> v1 (ou o que a UI espera)
      if (state === "connected") state = "open";
      if (state === "disconnected") state = "close";
      if (state === "connecting" || state === "pairing") state = "connecting";

      return {
        state,
        data: match,
      };
    } catch (err) {
      if ((err as Error).message.includes("404")) {
        return { state: "not_found", data: null };
      }
      throw err;
    }
  },

  async createInstance(instance: string) {
    // createInstance EXIGE nome explícito — não faz sentido auto-descobrir,
    // porque a intenção é criar algo novo. Quem chama (UI, ensure...) passa.
    if (!instance || !instance.trim()) {
      throw new Error("createInstance: nome da instância é obrigatório.");
    }
    const browserProfile = deriveInstanceBrowserProfile(instance);
    // Evolution v2 espera camelCase. `reject_call` (snake) é silenciosamente
    // ignorado e a config fica `rejectCall:false` — daí ligações tocam mesmo
    // com a intenção contrária. Aplicamos settings inline no /instance/create
    // E em seguida via /settings/set como cinto-e-suspensório (algumas versões
    // só respeitam um dos caminhos).
    const created = await evoFetch("/instance/create", "POST", {
      instanceName: instance,
      token: EVO_KEY,
      qrcode: true,
      integration: "WHATSAPP-BAILEYS",
      browser: browserProfile.tuple,
      rejectCall: true,
      msgCall: "No momento não atendemos por chamadas. Envie uma mensagem.",
      groupsIgnore: false,
      alwaysOnline: false,
      readMessages: false,
      readStatus: false,
      syncFullHistory: false,
    });
    try { await this.setSettings(instance); } catch { /* não fatal */ }
    return created;
  },

  /**
   * Aplica os settings padrão da instância no endpoint dedicado da v2.
   * Idempotente: pode rodar quantas vezes quiser.
   * - `alwaysOnline: false`: evita transmitir presença "Online" 24h/dia de madrugada (sinal anti-ban).
   * - `groupsIgnore: false`: permite que a camada Zero-Token de grupos de aquecimento receba eventos
   *   (o Warmup Firewall no webhook bloqueia 100% das mensagens @g.us de entrarem no CRM/agente).
   */
  async setSettings(
    instance?: string,
    overrides?: { groupsIgnore?: boolean; alwaysOnline?: boolean }
  ) {
    instance = await resolveInstance(instance);
    return evoFetch(`/settings/set/${instance}`, "POST", {
      rejectCall: true,
      msgCall: "No momento não atendemos por chamadas. Envie uma mensagem.",
      groupsIgnore: overrides?.groupsIgnore ?? false,
      alwaysOnline: overrides?.alwaysOnline ?? false,
      readMessages: false,
      readStatus: false,
      syncFullHistory: false,
    });
  },

  async findSettings(instance?: string) {
    instance = await resolveInstance(instance);
    return evoFetch(`/settings/find/${instance}`, "GET");
  },

  /**
   * Garante que a instância existe E está com settings + webhook corretos.
   * Chamada pelo "Conectar" da UI: se não existir cria; se existir, só
   * (re)aplica os settings e o webhook. Assim cada vez que o user clica
   * Conectar, a instância sai padronizada — não importa o estado prévio.
   * Retorna o resultado de /instance/connect (com QR/pairingCode).
   */
  async ensureInstanceConfigured(
    instance: string,
    publicAppUrl?: string,
    onBeforeConnect?: () => Promise<void>,
  ) {
    const status = await this.getStatus(instance).catch(() => ({ state: "not_found" as const, data: null }));
    if (status.state === "not_found") {
      await this.createInstance(instance);
      // Pequena espera pra Evolution materializar a instância antes do connect.
      await new Promise((r) => setTimeout(r, 1500));
    } else {
      // Já existe — só re-padroniza settings (não-fatal se falhar)
      try { await this.setSettings(instance); } catch { /* ignore */ }
    }
    if (onBeforeConnect) {
      await onBeforeConnect();
    }
    if (publicAppUrl) {
      const baseUrl = publicAppUrl.endsWith("/") ? publicAppUrl.slice(0, -1) : publicAppUrl;
      try { await this.setWebhook(`${baseUrl}/api/webhooks/whatsapp`, instance); } catch { /* ignore */ }
    }
    return this.connect(instance);
  },
  
  async deleteInstance(instance?: string) {
    instance = await resolveInstance(instance);
    return evoFetch(`/instance/delete/${instance}`, "DELETE");
  },

  async connect(instance?: string) {
    instance = await resolveInstance(instance);
    return evoFetch(`/instance/connect/${instance}`);
  },

  async restartInstance(instance?: string) {
    instance = await resolveInstance(instance);
    return evoFetch(`/instance/restart/${instance}`, "PUT");
  },

  async logout(instance?: string) {
    instance = await resolveInstance(instance);
    return evoFetch(`/instance/logout/${instance}`, "DELETE");
  },

  /**
   * Busca a foto de perfil de um número no WhatsApp.
   *
   * Endpoint Evolution API v2: POST /chat/fetchProfilePictureUrl/:instance
   * Body: { number: "5527999999999@s.whatsapp.net" }
   * Retorno: { wuid, profilePictureUrl } | { profilePictureUrl: null } se não tiver foto
   *
   * Só ausência explícita vira null; 400/404 genérico, proxy offline e erro de rede propagam.
   */
  async fetchProfilePicture(number: string, instance?: string): Promise<string | null> {
    if (!instance || !instance.trim()) {
      throw new Error("Instância obrigatória para buscar foto de perfil na Evolution v2.");
    }
    const resolvedInstance = instance.trim();
    if (!number.includes("@s.whatsapp.net") && !number.includes("@g.us")) {
      number = number.replace(/\D/g, "") + "@s.whatsapp.net";
    }
    try {
      const res = await evoFetch(`/chat/fetchProfilePictureUrl/${resolvedInstance}`, "POST", { number }, 5000);
      const payload: unknown = res?.data ?? res;
      if (!payload || typeof payload !== "object" || !("profilePictureUrl" in payload)) {
        throw new Error("Resposta de foto inválida da Evolution v2.");
      }
      const url = (payload as Record<string, unknown>).profilePictureUrl;
      if (url === null || url === "") return null;
      if (typeof url !== "string") throw new Error("Resposta de foto inválida da Evolution v2.");
      return url;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "";
      if (/^Erro (400|404):/.test(msg) && !/<html|<!doctype|offline|instance|instância/i.test(msg) &&
          /(?:no profile (?:picture|photo)|profile (?:picture|photo) (?:not found|not available)|item-not-found|contact not found)/i.test(msg)) return null;
      throw err;
    }
  },

  async sendTextMessage(
    number: string,
    text: string,
    instance?: string,
    options?: {
      delay?: number;
      quoted?: { key: { id: string; remoteJid?: string; fromMe?: boolean }; message?: { conversation?: string } };
      linkPreview?: boolean;
    }
  ) {
    instance = await resolveInstance(instance);
    const target = resolveEvolutionTargetJid(number);
    const payload: Record<string, unknown> = { number: target, text };
    if (options?.delay && Number.isFinite(options.delay) && options.delay > 0) {
      payload.delay = Math.round(options.delay);
    }
    if (options?.quoted?.key?.id) {
      payload.quoted = options.quoted;
    }
    if (options?.linkPreview !== undefined) {
      payload.linkPreview = options.linkPreview;
    }
    return evoFetch(`/message/sendText/${instance}`, "POST", payload);
  },

  /**
   * Envia figurinha (Sticker WebP) via Evolution API v2.
   * POST /message/sendSticker/:instance
   */
  async sendSticker(
    number: string,
    stickerBase64OrUrl: string,
    instance?: string,
    options?: {
      delay?: number;
      quoted?: { key: { id: string; remoteJid?: string; fromMe?: boolean }; message?: { conversation?: string } };
    }
  ) {
    instance = await resolveInstance(instance);
    const target = resolveEvolutionTargetJid(number);
    const cleanSticker = String(stickerBase64OrUrl || "").replace(/^data:[^;]+;base64,/, "");
    const payload: Record<string, unknown> = {
      number: target,
      sticker: cleanSticker,
    };
    if (options?.delay && Number.isFinite(options.delay) && options.delay > 0) {
      payload.delay = Math.round(options.delay);
    }
    if (options?.quoted?.key?.id) {
      payload.quoted = options.quoted;
    }
    return evoFetch(`/message/sendSticker/${instance}`, "POST", payload, 30000);
  },

  /**
   * Envia enquete nativa no WhatsApp via Evolution API v2.
   * POST /message/sendPoll/:instance
   */
  async sendPoll(
    number: string,
    name: string,
    values: string[],
    selectableCount: number = 1,
    instance?: string
  ) {
    instance = await resolveInstance(instance);
    const target = resolveEvolutionTargetJid(number);
    return evoFetch(
      `/message/sendPoll/${instance}`,
      "POST",
      {
        number: target,
        name,
        selectableCount: Math.max(1, selectableCount),
        values,
      },
      15000
    );
  },

  async sendMessage(
    number: string,
    text: string,
    instance?: string,
    options?: { delay?: number; linkPreview?: boolean; skipPresence?: boolean }
  ) {
    if (!text) return null;
    instance = await resolveInstance(instance);

    const target = resolveEvolutionTargetJid(number);

    const rawDelay = options?.delay && Number.isFinite(options.delay) && options.delay > 0 ? options.delay : 1200;
    const delay = Math.max(1, Math.round(rawDelay));

    // Simular digitação (evitando duplicação quando o caller já disparou sendPresence)
    if (!options?.skipPresence) {
      try {
        await this.sendPresence(target, "composing", instance, delay);
      } catch {}
    }

    const payload: Record<string, unknown> = {
      number: target,
      text,
      linkPreview: options?.linkPreview ?? true,
    };
    if (delay > 0) {
      payload.delay = delay;
    }

    // Evolution segura a resposta HTTP pelo tempo de `delay` (digitando...);
    // garante timeout acima do delay configurado (UI permite até 120s).
    const requestTimeoutMs = Math.max(30_000, delay + 20_000);
    return evoFetch(`/message/sendText/${instance}`, "POST", payload, requestTimeoutMs);
  },

  /**
   * Envia áudio PTT nativo (gravado na hora, Opus) via Evolution API v2.
   * Aceita `skipPresence: true` para evitar duplo `sendPresence("recording")` quando o caller já simulou gravação.
   */
  async sendWhatsAppAudio(
    number: string,
    audioSource: string,
    instance?: string,
    options?: { delay?: number; encoding?: boolean; skipPresence?: boolean; presenceDelayMs?: number }
  ) {
    instance = await resolveInstance(instance);
    const targetJid = resolveEvolutionTargetJid(number);

    if (!options?.skipPresence) {
      await this.sendPresence(targetJid, "recording", instance, options?.presenceDelayMs);
    }

    const cleanAudio =
      audioSource && audioSource.length > 20 && /^data:[^;]+;base64,/i.test(audioSource)
        ? audioSource.replace(/^data:[^;]+;base64,/i, "")
        : audioSource;

    const rawMediaDelay =
      options?.delay && Number.isFinite(options.delay) && options.delay > 0 ? options.delay : 2000;
    const mediaDelay = Math.max(1, Math.round(rawMediaDelay));

    return evoFetch(
      `/message/sendWhatsAppAudio/${instance}`,
      "POST",
      {
        number: targetJid,
        audio: cleanAudio || "",
        delay: mediaDelay,
        encoding: options?.encoding !== undefined ? options.encoding : true,
      },
      120000
    );
  },

  async sendMedia(
    number: string,
    caption: string,
    mediaData: { type: "image" | "video" | "audio" | "document"; base64?: string; url?: string; mediaUrl?: string; fileName?: string; mimetype?: string },
    instance?: string,
    options?: { delay?: number; encoding?: boolean; skipPresence?: boolean; presenceDelayMs?: number }
  ) {
    instance = await resolveInstance(instance);
    const targetJid = resolveEvolutionTargetJid(number);

    // PREFERÊNCIA DE FONTE DA MÍDIA:
    //   1. base64 (se vier) — sempre funciona. Independente de URL pública,
    //      CORS, redirect, auth. É o que o channel.ts já converte pra gente.
    //   2. URL (fallback) — a Evolution API baixa sozinha, mas pode falhar se
    //      a URL tiver redirect ou auth privada. Quando falha, mostra LINK como
    //      texto em vez da imagem — é o bug "envia link em vez de imagem".
    //
    // Limpa prefixo data: se vier (defensivo — às vezes o caller já inclui).
    const hasBase64 = Boolean(mediaData.base64 && mediaData.base64.length > 20);
    const cleanBase64 = hasBase64
      ? mediaData.base64!.replace(/^data:[^;]+;base64,/, "")
      : null;
    const mediaSource = cleanBase64 || mediaData.mediaUrl || mediaData.url || mediaData.base64 || "";

    if (mediaData.type === "audio") {
      // Áudio sempre via sendWhatsAppAudio (PTT com player nativo no WhatsApp).
      // encoding: true faz a Evolution API transcodificar via ffmpeg para Opus PTT nativo do WhatsApp,
      // garantindo que saia como áudio gravado na hora (waveform, microfone verde, sem rótulo de encaminhado).
      return this.sendWhatsAppAudio(targetJid, cleanBase64 || mediaData.mediaUrl || mediaData.url || "", instance, options);
    }

    // Simular digitação (somente se caller ainda não enviou presença)
    if (!options?.skipPresence) {
      await this.sendPresence(targetJid, "composing", instance, options?.presenceDelayMs);
    }

    const rawMediaDelay = options?.delay && Number.isFinite(options.delay) && options.delay > 0 ? options.delay : 1500;
    const mediaDelay = Math.max(1, Math.round(rawMediaDelay));

    // Para imagem/vídeo/documento: se temos base64, usa SEMPRE ele (mais robusto
    // que URL — Evolution API mostrava link em vez de imagem quando URL falhava).
    // Se só temos URL, manda URL (fallback). O channel.ts cuida de converter.
    return evoFetch(`/message/sendMedia/${instance}`, "POST", {
      number: targetJid,
      mediatype: mediaData.type,
      media: mediaSource,
      fileName: mediaData.fileName || "midia",
      caption: caption || "",
      delay: mediaDelay,
    }, 120000);
  },

  async sendPresence(
    number: string,
    presence: "composing" | "recording" | "paused",
    instance?: string,
    delayMs?: number
  ) {
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance) return null;
    const targetJid = resolveEvolutionTargetJid(number);
    // Delay variável (nunca fixo em 1200ms) para evitar assinatura temporal mecânica (A3)
    const resolvedDelay =
      delayMs !== undefined && Number.isFinite(delayMs) && delayMs > 0
        ? Math.max(400, Math.min(30_000, Math.round(delayMs)))
        : 900 + Math.floor(Math.random() * 1600);
    // Timeout curto e seguro: presença é cosmética e não pode travar o envio real.
    const timeoutMs = Math.max(6000, Math.min(20_000, resolvedDelay + 4000));
    return evoFetch(`/chat/sendPresence/${instance}`, "POST", {
      number: targetJid,
      presence,
      delay: resolvedDelay,
    }, timeoutMs).catch(() => null); // Ignora erros de presença para não travar o envio
  },

  /**
   * Marca mensagens como lidas na Evolution API v2 (tiques azuis).
   * POST /chat/markMessageAsRead/:instance
   */
  async markMessageAsRead(
    messages: Array<{ remoteJid: string; id: string; fromMe?: boolean }>,
    instance?: string
  ) {
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance || messages.length === 0) return null;
    return evoFetch(`/chat/markMessageAsRead/${instance}`, "POST", {
      readMessages: messages.map((m) => ({
        remoteJid: m.remoteJid,
        id: m.id,
        fromMe: !!m.fromMe,
      })),
    }, 6000).catch(() => null);
  },

  /**
   * Envia reação de emoji em uma mensagem existente.
   * POST /message/sendReaction/:instance
   */
  async sendReaction(
    remoteJid: string,
    messageId: string,
    reaction: string,
    instance?: string,
    fromMe: boolean = false,
    participant?: string
  ) {
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance) return null;
    const keyPayload: Record<string, unknown> = {
      remoteJid,
      id: messageId,
      fromMe,
    };
    if (participant) {
      keyPayload.participant = participant;
    }
    return evoFetch(`/message/sendReaction/${instance}`, "POST", {
      key: keyPayload,
      reaction,
    }, 8000).catch(() => null);
  },

  /**
   * Envia cartão de contato (vCard) na Evolution API v2.
   * POST /message/sendContact/:instance
   */
  async sendContact(
    number: string,
    contacts: Array<{ fullName: string; phoneNumber: string; wuid?: string }>,
    instance?: string
  ) {
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance || contacts.length === 0) return null;
    let target = number.replace(/\D/g, "");
    if (!target.includes("@")) target = target + "@s.whatsapp.net";

    return evoFetch(`/message/sendContact/${instance}`, "POST", {
      number: target,
      contact: contacts.map((c) => ({
        fullName: c.fullName,
        phoneNumber: c.phoneNumber.startsWith("+") ? c.phoneNumber : `+${c.phoneNumber.replace(/\D/g, "")}`,
        wuid: c.wuid || c.phoneNumber.replace(/\D/g, ""),
      })),
    }, 15000).catch(() => null);
  },

  /**
   * Envia publicação de Status (Stories do WhatsApp) na Evolution API v2.
   * Normaliza `statusJidList` para `<digits>@s.whatsapp.net` (sem duplicados/inválidos).
   * Se `cleanJidList` ficar vazio, aborta SEM fazer POST (evita 100% dos erros HTTP 400).
   * POST /message/sendStatus/:instance
   */
  async sendStatus(
    content: string,
    type: "text" | "image" = "text",
    instance?: string,
    statusJidList: string[] = [],
    options?: { backgroundColor?: string; font?: number; timeoutMs?: number }
  ) {
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance || !content) return null;

    const cleanJidList = normalizeStatusJidList(statusJidList);
    if (cleanJidList.length === 0) {
      const now = Date.now();
      const lastWarned = _emptyStatusWarnedAt.get(instance) || 0;
      if (now - lastWarned >= EMPTY_STATUS_WARN_COOLDOWN_MS) {
        _emptyStatusWarnedAt.set(instance, now);
        console.warn(
          `[evolution] sendStatus ignorado para "${instance}": statusJidList vazio/inválido (POST abortado para evitar HTTP 400).`
        );
      }
      return null;
    }

    const palette = [
      "#075e54",
      "#128c7e",
      "#1e3a8a",
      "#334155",
      "#7f1d1d",
      "#4c1d95",
      "#0f766e",
      "#78350f",
    ];
    const pickedColor =
      options?.backgroundColor || palette[Math.floor(Math.random() * palette.length)];
    const pickedFont =
      options?.font !== undefined ? options.font : Math.floor(Math.random() * 5);
    const safeTimeoutMs =
      options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
        ? Math.max(5_000, Math.min(60_000, Math.round(options.timeoutMs)))
        : 20_000;

    try {
      return await evoFetch(
        `/message/sendStatus/${instance}`,
        "POST",
        {
          type,
          content,
          statusJidList: cleanJidList,
          backgroundColor: pickedColor,
          font: pickedFont,
        },
        safeTimeoutMs
      );
    } catch {
      return null;
    }
  },

  // ================= PROXY =================
  // Evolution API v2: POST /proxy/set/{instance}  /  GET /proxy/find/{instance}
  // Proxies ajudam a evitar banimento: cada instância sai por um IP diferente.
  async setProxy(
    instance: string,
    proxy: {
      enabled: boolean;
      host?: string;
      port?: string | number;
      protocol?: "http" | "https" | "socks4" | "socks5";
      username?: string;
      password?: string;
    }
  ) {
    const body = {
      enabled: !!proxy.enabled,
      host: proxy.host || "",
      port: String(proxy.port || ""),
      protocol: proxy.protocol || "http",
      username: proxy.username || "",
      password: proxy.password || "",
    };
    return evoFetch(`/proxy/set/${instance}`, "POST", body);
  },

  async findProxy(instance: string) {
    return evoFetch(`/proxy/find/${instance}`, "GET");
  },

  async removeProxy(instance: string) {
    // enabled=false zera a config no backend da Evolution
    return evoFetch(`/proxy/set/${instance}`, "POST", {
      enabled: false,
      host: "",
      port: "",
      protocol: "http",
      username: "",
      password: "",
    });
  },

  /**
   * Registra webhook na Evolution.
   *
   * Se `secret` for passado, manda também `headers: { X-Webhook-Secret: <secret> }`
   * no payload — Evolution v2 (versões recentes) passa esse header em cada
   * webhook que dispara, e nosso `/api/webhooks/whatsapp` valida contra o
   * mesmo secret salvo em `channel_connections.provider_config.webhook_secret`.
   *
   * Versões antigas da Evolution ignoram o campo `headers` — nesse caso o
   * webhook continua funcionando (sem header) e nosso handler aceita em
   * modo backwards-compat (warning em prod).
   */
  async setWebhook(url: string, instance?: string, secret?: string | null) {
    instance = await resolveInstance(instance);
    const payload: any = {
      webhook: {
        url,
        enabled: true,
        webhookByEvents: false,
        base64: true,
        webhookBase64: true, // Compatibilidade v2
        events: [
          "MESSAGES_UPSERT",
          "MESSAGES_UPDATE",
          "MESSAGES_DELETE",
          "SEND_MESSAGE",
          "CONNECTION_UPDATE",
        ],
      },
    };
    if (secret) {
      payload.webhook.headers = { "X-Webhook-Secret": secret };
    }
    return evoFetch(`/webhook/set/${instance}`, "POST", payload);
  },

  async findWebhook(instance?: string): Promise<{
    enabled?: boolean;
    url?: string;
    events?: string[];
  } | null> {
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance) return null;
    try {
      const res = await evoFetch(`/webhook/find/${instance}`, "GET", undefined, 10000);
      return (res?.webhook || res || null) as { enabled?: boolean; url?: string; events?: string[] } | null;
    } catch {
      return null;
    }
  },

  async findMessages(remoteJid: string, count: number = 20, instance?: string) {
    instance = await resolveInstance(instance);
    return evoFetch(`/chat/findMessages/${instance}`, "POST", {
      where: {
        key: {
          remoteJid: remoteJid
        }
      },
      limit: count
    });
  },

  /**
   * Busca o base64 de uma mensagem de mídia pelo ID da mensagem.
   * Útil como fallback quando o webhook não traz o base64 inline.
   * Requer que a Evolution API tenha store habilitado.
   */
  async getBase64FromMedia(messageId: string, instance?: string, remoteJid?: string, fromMe?: boolean) {
    instance = await resolveInstance(instance);
    const key: Record<string, unknown> = { id: messageId };
    if (remoteJid) key.remoteJid = remoteJid;
    if (fromMe !== undefined) key.fromMe = fromMe;
    return evoFetch(`/chat/getBase64FromMediaMessage/${instance}`, "POST", {
      message: { key },
      convertToMp4: false
    });
  },

  /** Extrai número limpo de um JID */
  extractPhone(jid: string): string {
    return jid?.replace("@s.whatsapp.net", "").replace("@g.us", "").replace(/\D/g, "") || "";
  },

  /**
   * Verifica se uma lista de números existe no WhatsApp.
   * Protegido com cache persistente (`app_settings` `wa_val_cache:<scope>`, TTL 30d, LRU 5000)
   * e throttling de >= 2,5s entre lotes para evitar ban silencioso por contact scraping.
   */
  async checkWhatsAppNumbers(
    numbers: string[],
    instance?: string,
    options?: CheckWhatsAppNumbersOptions
  ): Promise<Record<string, boolean>> {
    const detailed = await this.checkWhatsAppNumbersDetailed(numbers, instance, options);
    const map: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(detailed)) {
      map[k] = v.exists;
    }
    return map;
  },

  /**
   * Igual ao checkWhatsAppNumbers, mas devolve TAMBÉM o `jid` canônico que o
   * WhatsApp realmente usa pra cada número. Crítico no Brasil: o número
   * captado pode ter o 9º dígito (ex: 5571999999999) mas o JID real do
   * WhatsApp ser sem ele (5571999999999 → 557199999999). Disparar/salvar
   * com o JID canônico mantém a conversa do disparo e a resposta do cliente
   * NO MESMO chat.
   *
   * Protegido com cache persistente (`wa_val_cache:<scope>`, TTL 30d, LRU 5000)
   * e throttling >= 2,5s entre chamadas em lote por instância.
   */
  async checkWhatsAppNumbersDetailed(
    numbers: string[],
    instance?: string,
    options?: CheckWhatsAppNumbersOptions
  ): Promise<Record<string, { exists: boolean; jid: string | null }>> {
    if (numbers.length === 0) return {};
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance) return {};

    const clean = Array.from(
      new Set(
        numbers
          .map((n) => String(n || "").replace(/@.*$/, "").replace(/\D/g, ""))
          .filter((d) => d.length >= 8)
      )
    );
    if (clean.length === 0) return {};

    const nowMs = Date.now();
    const scope = await resolveWaValidationScope(instance, options);
    const cacheEntries = await loadWaValidationScopeCache(scope, nowMs);

    const map: Record<string, { exists: boolean; jid: string | null }> = {};
    const uncached: string[] = [];

    for (const num of clean) {
      const hit = !options?.bypassCache ? cacheEntries.get(num) : undefined;
      if (hit && nowMs - hit.checkedAt <= WA_VAL_CACHE_TTL_MS) {
        hit.lastAccessAt = nowMs;
        map[num] = { exists: hit.exists, jid: hit.jid };
      } else {
        uncached.push(num);
      }
    }

    if (uncached.length === 0) {
      return map;
    }

    const throttleMs =
      options?.throttleMs !== undefined && Number.isFinite(options.throttleMs)
        ? Math.max(0, options.throttleMs)
        : WA_VAL_THROTTLE_MS;

    let cacheMutated = false;

    for (let i = 0; i < uncached.length; i += WA_VAL_BATCH_SIZE) {
      const chunk = uncached.slice(i, i + WA_VAL_BATCH_SIZE);
      try {
        const res = await runThrottledWaValidationCall(instance, throttleMs, () =>
          evoFetch(`/chat/whatsappNumbers/${instance}`, "POST", { numbers: chunk })
        );
        const list = Array.isArray(res) ? res : (res?.numbers || []);
        const checkedNow = Date.now();
        for (const item of list as Array<{ number?: string; jid?: string; exists?: boolean }>) {
          const key = String(item?.number || item?.jid || "")
            .replace(/@.*$/, "")
            .replace(/\D/g, "");
          if (!key) continue;
          const entry: WaValidationCacheEntry = {
            exists: Boolean(item?.exists),
            jid: typeof item?.jid === "string" && item.jid.trim() ? item.jid.trim() : null,
            checkedAt: checkedNow,
            lastAccessAt: checkedNow,
          };
          map[key] = { exists: entry.exists, jid: entry.jid };
          cacheEntries.set(key, entry);
          cacheMutated = true;
        }
      } catch {
        // Se o endpoint falhar (instância offline etc), devolve o que já havia no cache
        break;
      }
    }

    if (cacheMutated) {
      await persistWaValidationScopeCache(scope, cacheEntries, Date.now());
    }

    return map;
  },

  /**
   * Consulta perfil comercial (WhatsApp Business vs. Pessoal) via Evolution API v2.
   * Falhas ou contas pessoais sem perfil Business retornam null ou isBusiness=false sem lançar exceção.
   */
  async fetchWhatsAppProfileInfo(
    numberOrJid: string,
    instance?: string
  ): Promise<{
    isBusiness: boolean;
    description?: string;
    category?: string;
    websites?: string[];
    email?: string;
  } | null> {
    const cleanDigits = String(numberOrJid || "").replace(/@.*$/, "").replace(/\D/g, "");
    if (!cleanDigits) return null;
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance) return null;

    try {
      const raw: unknown = await evoFetch(
        `/chat/fetchBusinessProfile/${instance}`,
        "POST",
        { number: cleanDigits },
        3500
      );
      if (!raw || typeof raw !== "object") return null;
      const root = raw as Record<string, unknown>;
      const profile =
        root.data && typeof root.data === "object"
          ? (root.data as Record<string, unknown>)
          : root;

      const description = typeof profile.description === "string" ? profile.description.trim() : undefined;
      const category = typeof profile.category === "string" ? profile.category.trim() : undefined;
      const email = typeof profile.email === "string" ? profile.email.trim() : undefined;
      const rawWebsites = Array.isArray(profile.websites)
        ? profile.websites
        : typeof profile.website === "string"
          ? [profile.website]
          : [];
      const websites = rawWebsites
        .map((w) => String(w || "").trim())
        .filter(Boolean);

      const isBusiness = Boolean(
        profile.isBusiness === true ||
          profile.business === true ||
          (profile.wid && (description || category || websites.length > 0))
      );

      return {
        isBusiness,
        ...(description ? { description } : {}),
        ...(category ? { category } : {}),
        ...(websites.length > 0 ? { websites } : {}),
        ...(email ? { email } : {}),
      };
    } catch {
      return null;
    }
  },

  // ================= GRUPOS & COMUNIDADES (AQUECIMENTO / SWARM) =================
  /**
   * Consulta informações de um link de convite de grupo antes de ingressar.
   * GET /group/inviteInfo/:instance?inviteCode=...
   */
  async getGroupInviteInfo(inviteCode: string, instance?: string): Promise<{
    id?: string;
    subject?: string;
    size?: number;
    desc?: string;
    creation?: number;
    owner?: string;
    restrict?: boolean;
    announce?: boolean;
  } | null> {
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance || !inviteCode) return null;
    const cleanCode = inviteCode.replace(/https?:\/\/chat\.whatsapp\.com\//i, "").trim();
    try {
      const res = await evoFetch(
        `/group/inviteInfo/${instance}?inviteCode=${encodeURIComponent(cleanCode)}`,
        "GET",
        undefined,
        12000
      );
      return res as any;
    } catch {
      return null;
    }
  },

  /**
   * Entra em um grupo pelo código de convite na Evolution API v2.
   * POST /group/acceptInviteCode/:instance
   */
  async acceptGroupInvite(inviteCode: string, instance?: string): Promise<{
    success: boolean;
    groupJid?: string;
    error?: string;
  }> {
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance || !inviteCode) return { success: false, error: "Parâmetros inválidos" };
    const cleanCode = inviteCode.replace(/https?:\/\/chat\.whatsapp\.com\//i, "").trim();
    try {
      const res: any = await evoFetch(
        `/group/acceptInviteCode/${instance}`,
        "POST",
        { inviteCode: cleanCode },
        20000
      );
      const groupJid = res?.groupJid || res?.id || res?.jid || (typeof res === "string" ? res : null);
      return { success: true, groupJid: groupJid || undefined };
    } catch (err: any) {
      return {
        success: false,
        error: err?.response?.data?.message || err?.message || "Falha ao entrar no grupo",
      };
    }
  },

  /**
   * Sai de um grupo de WhatsApp.
   * DELETE /group/leaveGroup/:instance?groupJid=...
   */
  async leaveGroup(groupJid: string, instance?: string): Promise<boolean> {
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance || !groupJid) return false;
    try {
      await evoFetch(
        `/group/leaveGroup/${instance}?groupJid=${encodeURIComponent(groupJid)}`,
        "DELETE",
        undefined,
        15000
      );
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Cria um grupo interno do WhatsApp via Evolution API v2.
   * POST /group/create/:instance
   */
  async createGroup(params: {
    subject: string;
    participants: string[];
    description?: string;
    instance?: string;
  }): Promise<{ success: boolean; groupJid?: string; subject?: string; error?: string }> {
    const instance = await resolveInstance(params.instance).catch(() => "");
    if (!instance || !params.subject || !params.participants?.length) {
      return { success: false, error: "Parâmetros inválidos para criar grupo" };
    }
    try {
      const cleanParticipants = params.participants
        .map((p) => String(p || "").replace(/@.*$/, "").replace(/\D/g, ""))
        .filter(Boolean);
      const res: any = await evoFetch(
        `/group/create/${instance}`,
        "POST",
        {
          subject: params.subject.slice(0, 60),
          description: params.description || "",
          participants: cleanParticipants,
        },
        20000
      );
      const groupJid = res?.id || res?.groupJid || res?.jid || res?.group?.id || undefined;
      return { success: Boolean(groupJid), groupJid, subject: res?.subject || params.subject };
    } catch (err: any) {
      return {
        success: false,
        error: err?.response?.data?.message || err?.message || "Falha ao criar grupo",
      };
    }
  },

  /**
   * Lista grupos existentes de uma instância na Evolution API v2.
   * GET /group/fetchAllGroups/:instance?getParticipants=false
   */
  async fetchAllGroups(
    instance?: string,
    getParticipants = false
  ): Promise<Array<{ id: string; subject?: string; size?: number; desc?: string; restrict?: boolean; announce?: boolean }>> {
    const resolved = await resolveInstance(instance).catch(() => "");
    if (!resolved) return [];
    try {
      const res: any = await evoFetch(
        `/group/fetchAllGroups/${resolved}?getParticipants=${getParticipants ? "true" : "false"}`,
        "GET",
        undefined,
        18000
      );
      const list = Array.isArray(res) ? res : Array.isArray(res?.groups) ? res.groups : [];
      return list
        .filter((g: any) => Boolean(g?.id))
        .map((g: any) => ({
          id: String(g.id),
          subject: g.subject ? String(g.subject) : undefined,
          size: typeof g.size === "number" ? g.size : Array.isArray(g.participants) ? g.participants.length : undefined,
          desc: g.desc ? String(g.desc) : undefined,
          restrict: typeof g.restrict === "boolean" ? g.restrict : undefined,
          announce: typeof g.announce === "boolean" ? g.announce : undefined,
        }));
    } catch {
      return [];
    }
  },

  /**
   * Adiciona/remove/promove participantes em um grupo via Evolution API v2.
   * POST /group/updateParticipant/:instance?groupJid=...
   */
  async updateGroupParticipants(params: {
    groupJid: string;
    action: "add" | "remove" | "promote" | "demote";
    participants: string[];
    instance?: string;
  }): Promise<{ success: boolean; error?: string }> {
    const resolved = await resolveInstance(params.instance).catch(() => "");
    if (!resolved || !params.groupJid || !params.participants?.length) {
      return { success: false, error: "Parâmetros inválidos" };
    }
    try {
      const clean = params.participants
        .map((p) => String(p || "").replace(/@.*$/, "").replace(/\D/g, ""))
        .filter(Boolean);
      await evoFetch(
        `/group/updateParticipant/${resolved}?groupJid=${encodeURIComponent(params.groupJid)}`,
        "POST",
        { action: params.action, participants: clean },
        15000
      );
      return { success: true };
    } catch (err: any) {
      return {
        success: false,
        error: err?.response?.data?.message || err?.message || "Falha ao atualizar participantes",
      };
    }
  },

  /**
   * Busca o código de convite de um grupo criado pela própria instância.
   * GET /group/inviteCode/:instance?groupJid=...
   */
  async getGroupInviteCode(groupJid: string, instance?: string): Promise<string | null> {
    const resolved = await resolveInstance(instance).catch(() => "");
    if (!resolved || !groupJid) return null;
    try {
      const res: any = await evoFetch(
        `/group/inviteCode/${resolved}?groupJid=${encodeURIComponent(groupJid)}`,
        "GET",
        undefined,
        12000
      );
      const code = res?.inviteCode || res?.code || (typeof res === "string" ? res : null);
      return code ? String(code).trim() : null;
    } catch {
      return null;
    }
  },

  /**
   * Atualiza o nome de perfil da instância no WhatsApp.
   * POST /chat/updateProfileName/:instance
   */
  async updateProfileName(name: string, instance?: string): Promise<boolean> {
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance || !name) return false;
    try {
      await evoFetch(`/chat/updateProfileName/${instance}`, "POST", { name }, 10000);
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Atualiza o recado/status de texto da instância no WhatsApp.
   * POST /chat/updateProfileStatus/:instance
   */
  async updateProfileStatus(status: string, instance?: string): Promise<boolean> {
    instance = await resolveInstance(instance).catch(() => "");
    if (!instance || !status) return false;
    try {
      await evoFetch(`/chat/updateProfileStatus/${instance}`, "POST", { status }, 10000);
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Atualiza a foto de perfil da instância no WhatsApp (apenas URLs https públicas).
   * POST /chat/updateProfilePicture/:instance
   */
  async updateProfilePicture(pictureUrl: string, instance?: string): Promise<boolean> {
    instance = await resolveInstance(instance).catch(() => "");
    const clean = String(pictureUrl || "").trim();
    if (!instance || !clean) return false;
    try {
      const parsed = new URL(clean);
      if (parsed.protocol !== "https:" || isPrivateOrLocalHost(parsed.hostname)) {
        return false;
      }
      await evoFetch(`/chat/updateProfilePicture/${instance}`, "POST", { picture: clean }, 15000);
      return true;
    } catch {
      return false;
    }
  },
};
