import net from "node:net";
import {
  normalizeInstagramTarget,
} from "@/lib/instagram-enrichment";
import {
  fetchPublicHttpUrlWithRedirects,
  type FetchPublicRedirectsOptions,
} from "@/lib/safe-url";

export const INSTAGRAM_RECENT_MAX_POSTS = 10 as const;
export const INSTAGRAM_RECENT_MAX_AGE_DAYS = 180 as const;
export const INSTAGRAM_RECENT_MAX_AGE_MS =
  INSTAGRAM_RECENT_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
export const INSTAGRAM_CIRCUIT_BREAKER_MS = 15 * 60 * 1000; // 15 min
export const INSTAGRAM_RECENT_CACHE_TTL_MS = 15 * 60 * 1000; // 15 min

const DEFAULT_GRAPH_BASE = "https://graph.facebook.com";
const DEFAULT_GRAPH_VERSION = "v22.0";

const LAYER_RATE_LIMITS: Record<Exclude<InstagramRecentPostsSourceLayer, "none">, { maxPerMinute: number; cooldownMs: number }> = {
  graph_business_discovery: { maxPerMinute: 30, cooldownMs: 0 },
  public_safe_fetch: { maxPerMinute: 10, cooldownMs: 0 },
  ig_browser_read_pool: { maxPerMinute: 6, cooldownMs: 0 },
};

export type InstagramRecentPostsSourceLayer =
  | "graph_business_discovery"
  | "public_safe_fetch"
  | "ig_browser_read_pool"
  | "none";

export interface InstagramRecentPost {
  id: string;
  imageUrl: string;
  caption: string | null;
  timestamp: string;
  permalink: string | null;
  mediaType?: string | null;
}

export interface InstagramBusinessDiscoveryConfig {
  igBusinessAccountId?: string | null;
  accessToken?: string | null;
  tokenExpiresAt?: string | null;
  graphVersion?: string | null;
  graphBaseUrl?: string | null;
  enabled?: boolean;
}

export type PublicSafeFetchFn = (
  raw: string,
  opts?: FetchPublicRedirectsOptions,
) => Promise<Response>;

export interface CollectRecentInstagramPostsOptions {
  handleOrUrl: string;
  maxPosts?: number;
  maxAgeDays?: number;
  nowMs?: number;
  graphConfig?: InstagramBusinessDiscoveryConfig | null;
  browserWorkerUrl?: string | null;
  browserWorkerToken?: string | null;
  readPoolAccountId?: string | null;
  dmAccountIds?: string[];
  fetchImpl?: typeof fetch;
  publicFetchImpl?: PublicSafeFetchFn;
  skipCache?: boolean;
  skipRateLimit?: boolean;
  cooldownMs?: number;
  timeoutMs?: number;
}

export interface CollectRecentInstagramPostsResult {
  posts: InstagramRecentPost[];
  avatarUrl: string | null;
  sourceLayer: InstagramRecentPostsSourceLayer;
  staleFilteredCount: number;
  handle: string;
  profileUrl: string;
  warnings?: string[];
  circuitBreakerTriggered?: boolean;
}

interface LayerGuardState {
  openUntilMs: number;
  reason: string | null;
  requestTimestampsMs: number[];
  lastCallAtMs: number;
}

interface CachedCollectionEntry {
  result: CollectRecentInstagramPostsResult;
  cachedAtMs: number;
}

const layerStates = new Map<Exclude<InstagramRecentPostsSourceLayer, "none">, LayerGuardState>();
const collectionCache = new Map<string, CachedCollectionEntry>();
const MAX_CACHE_ENTRIES = 500;

function getLayerState(
  layer: Exclude<InstagramRecentPostsSourceLayer, "none">,
): LayerGuardState {
  let state = layerStates.get(layer);
  if (!state) {
    state = {
      openUntilMs: 0,
      reason: null,
      requestTimestampsMs: [],
      lastCallAtMs: 0,
    };
    layerStates.set(layer, state);
  }
  return state;
}

export function getInstagramRecentPostsCircuitStatus(
  layer: Exclude<InstagramRecentPostsSourceLayer, "none">,
  nowMs: number = Date.now(),
): { open: boolean; openUntilMs: number; remainingMs: number; reason: string | null } {
  const state = getLayerState(layer);
  const open = state.openUntilMs > nowMs;
  return {
    open,
    openUntilMs: open ? state.openUntilMs : 0,
    remainingMs: open ? Math.max(0, state.openUntilMs - nowMs) : 0,
    reason: open ? state.reason : null,
  };
}

function openLayerCircuitBreaker(
  layer: Exclude<InstagramRecentPostsSourceLayer, "none">,
  reason: string,
  nowMs: number,
  durationMs: number = INSTAGRAM_CIRCUIT_BREAKER_MS,
): void {
  const state = getLayerState(layer);
  state.openUntilMs = nowMs + durationMs;
  state.reason = reason;
}

function tryConsumeLayerRateLimit(
  layer: Exclude<InstagramRecentPostsSourceLayer, "none">,
  nowMs: number,
  opts: { skipRateLimit?: boolean; cooldownMs?: number },
): { allowed: true } | { allowed: false; reason: string } {
  if (opts.skipRateLimit) {
    return { allowed: true };
  }
  const state = getLayerState(layer);
  const policy = LAYER_RATE_LIMITS[layer];
  const effectiveCooldownMs =
    typeof opts.cooldownMs === "number" && Number.isFinite(opts.cooldownMs) && opts.cooldownMs >= 0
      ? opts.cooldownMs
      : policy.cooldownMs;

  if (effectiveCooldownMs > 0 && state.lastCallAtMs > 0 && nowMs - state.lastCallAtMs < effectiveCooldownMs) {
    return { allowed: false, reason: `${layer}:cooldown_active` };
  }

  const windowStart = nowMs - 60_000;
  state.requestTimestampsMs = state.requestTimestampsMs.filter((ts) => ts > windowStart && ts <= nowMs);
  if (state.requestTimestampsMs.length >= policy.maxPerMinute) {
    return { allowed: false, reason: `${layer}:rate_limit_window_full` };
  }

  state.requestTimestampsMs.push(nowMs);
  state.lastCallAtMs = nowMs;
  return { allowed: true };
}

export function resetInstagramRecentPostsStateForTests(): void {
  layerStates.clear();
  collectionCache.clear();
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function readString(val: unknown): string | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    return String(val);
  }
  return null;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "localhost.localdomain" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const parts = host.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  } else if (ipVer === 6) {
    if (host === "::1" || host === "::" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
      return true;
    }
    if (host.startsWith("::ffff:")) {
      return isPrivateOrLocalHostname(host.slice("::ffff:".length));
    }
  }
  return false;
}

function isSafePublicImageUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return null;
  const normalized = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
    if (isPrivateOrLocalHostname(bareHost)) return null;
    if (net.isIP(bareHost) !== 0) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeInstagramPermalink(rawUrl: string | null | undefined): string | null {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "instagram.com" && host !== "www.instagram.com" && host !== "m.instagram.com") {
      return null;
    }
    return `https://www.instagram.com${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

/**
 * Converte timestamp ISO (incluindo offset `+0000` da Meta) ou Unix (s/ms) para ms UTC.
 */
export function parseInstagramTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 10_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d{9,13}$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num < 10_000_000_000 ? Math.round(num * 1000) : Math.round(num);
      }
    }
    const isoNormalized = trimmed.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    const parsed = Date.parse(isoNormalized);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
}

export function isTimestampWithinMaxAge(
  rawTimestamp: unknown,
  nowMs: number = Date.now(),
  maxAgeDays: number = INSTAGRAM_RECENT_MAX_AGE_DAYS,
): boolean {
  const tsMs = parseInstagramTimestampMs(rawTimestamp);
  if (tsMs === null) return false;
  const maxAgeMs = Math.max(1, maxAgeDays) * 24 * 60 * 60 * 1000;
  return nowMs - tsMs <= maxAgeMs;
}

interface RawCandidatePost {
  id?: unknown;
  imageUrl?: unknown;
  caption?: unknown;
  timestamp?: unknown;
  permalink?: unknown;
  mediaType?: unknown;
}

function filterAndCapRecentPosts(
  candidates: RawCandidatePost[],
  nowMs: number,
  maxPosts: number,
  maxAgeDays: number,
): { posts: InstagramRecentPost[]; staleFilteredCount: number } {
  const maxAgeMs = Math.max(1, maxAgeDays) * 24 * 60 * 60 * 1000;
  const effectiveCap = Math.max(1, Math.min(INSTAGRAM_RECENT_MAX_POSTS, maxPosts));

  const valid: Array<{ post: InstagramRecentPost; tsMs: number }> = [];
  const seenKeys = new Set<string>();
  let staleFilteredCount = 0;

  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    const imageUrl = isSafePublicImageUrl(readString(item.imageUrl));
    if (!imageUrl) continue;

    const tsMs = parseInstagramTimestampMs(item.timestamp);
    if (tsMs === null) continue;

    if (nowMs - tsMs > maxAgeMs) {
      staleFilteredCount++;
      continue;
    }

    const id = readString(item.id) || `ig-post-${i + 1}`;
    const permalink = sanitizeInstagramPermalink(readString(item.permalink));
    const dedupKey = `${id}::${imageUrl.split("#")[0]}`;
    if (seenKeys.has(dedupKey) || seenKeys.has(imageUrl.split("#")[0])) {
      continue;
    }
    seenKeys.add(dedupKey);
    seenKeys.add(imageUrl.split("#")[0]);

    valid.push({
      tsMs,
      post: {
        id,
        imageUrl,
        caption: readString(item.caption),
        timestamp: new Date(tsMs).toISOString(),
        permalink,
        mediaType: readString(item.mediaType),
      },
    });
  }

  valid.sort((a, b) => b.tsMs - a.tsMs);

  return {
    posts: valid.slice(0, effectiveCap).map((v) => v.post),
    staleFilteredCount,
  };
}

function isBlockingSignalText(raw: string): boolean {
  const lower = raw.toLowerCase();
  return (
    lower.includes("429") ||
    lower.includes("rate_limit") ||
    lower.includes("rate limit") ||
    lower.includes("challenge") ||
    lower.includes("checkpoint") ||
    lower.includes("selfie_required") ||
    lower.includes("action_blocked") ||
    lower.includes("login_wall") ||
    lower.includes("login wall") ||
    lower.includes("login_required") ||
    lower.includes("accounts/login")
  );
}

/* ============================================================================
   CAMADA 1: Meta Graph API — business_discovery (somente token oficial válido)
   ============================================================================ */

function resolveBusinessDiscoveryCredentials(
  explicit?: InstagramBusinessDiscoveryConfig | null,
): {
  valid: boolean;
  igBusinessAccountId: string;
  accessToken: string;
  graphVersion: string;
  graphBaseUrl: string;
  reason?: string;
} {
  if (explicit && explicit.enabled === false) {
    return {
      valid: false,
      igBusinessAccountId: "",
      accessToken: "",
      graphVersion: DEFAULT_GRAPH_VERSION,
      graphBaseUrl: DEFAULT_GRAPH_BASE,
      reason: "graph_business_discovery_disabled",
    };
  }

  const accessToken = String(
    explicit?.accessToken ??
      process.env.INSTAGRAM_BUSINESS_DISCOVERY_TOKEN ??
      process.env.INSTAGRAM_GRAPH_ACCESS_TOKEN ??
      process.env.META_IG_GRAPH_ACCESS_TOKEN ??
      "",
  ).trim();

  const igBusinessAccountId = String(
    explicit?.igBusinessAccountId ??
      process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID ??
      process.env.IG_BUSINESS_ACCOUNT_ID ??
      "",
  ).trim();

  const graphVersion = String(
    explicit?.graphVersion || DEFAULT_GRAPH_VERSION,
  )
    .trim()
    .replace(/^\/+|\/+$/g, "") || DEFAULT_GRAPH_VERSION;

  const graphBaseUrl = String(
    explicit?.graphBaseUrl || DEFAULT_GRAPH_BASE,
  )
    .trim()
    .replace(/\/+$/, "") || DEFAULT_GRAPH_BASE;

  if (!accessToken || accessToken.length < 10 || /^(?:placeholder|changeme|seu-|sua-|test-?invalid)/i.test(accessToken)) {
    return {
      valid: false,
      igBusinessAccountId,
      accessToken: "",
      graphVersion,
      graphBaseUrl,
      reason: "missing_or_invalid_business_discovery_token",
    };
  }

  if (!igBusinessAccountId) {
    return {
      valid: false,
      igBusinessAccountId: "",
      accessToken: "",
      graphVersion,
      graphBaseUrl,
      reason: "missing_ig_business_account_id",
    };
  }

  if (explicit?.tokenExpiresAt) {
    const expMs = Date.parse(explicit.tokenExpiresAt);
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      return {
        valid: false,
        igBusinessAccountId: "",
        accessToken: "",
        graphVersion,
        graphBaseUrl,
        reason: "business_discovery_token_expired",
      };
    }
  }

  return {
    valid: true,
    igBusinessAccountId,
    accessToken,
    graphVersion,
    graphBaseUrl,
  };
}

async function tryLayer1BusinessDiscovery(params: {
  handle: string;
  nowMs: number;
  maxPosts: number;
  maxAgeDays: number;
  graphConfig?: InstagramBusinessDiscoveryConfig | null;
  fetchImpl: typeof fetch;
  skipRateLimit?: boolean;
  timeoutMs: number;
}): Promise<{
  handled: boolean;
  posts: InstagramRecentPost[];
  avatarUrl: string | null;
  staleFilteredCount: number;
  warning?: string;
  circuitTriggered?: boolean;
}> {
  const creds = resolveBusinessDiscoveryCredentials(params.graphConfig);
  if (!creds.valid) {
    return {
      handled: false,
      posts: [],
      avatarUrl: null,
      staleFilteredCount: 0,
      warning: creds.reason,
    };
  }

  const circuit = getInstagramRecentPostsCircuitStatus("graph_business_discovery", params.nowMs);
  if (circuit.open) {
    return {
      handled: false,
      posts: [],
      avatarUrl: null,
      staleFilteredCount: 0,
      warning: `graph_business_discovery_circuit_open:${circuit.reason || "cooldown"}`,
      circuitTriggered: true,
    };
  }

  const rate = tryConsumeLayerRateLimit("graph_business_discovery", params.nowMs, {
    skipRateLimit: params.skipRateLimit,
  });
  if (!rate.allowed) {
    return {
      handled: false,
      posts: [],
      avatarUrl: null,
      staleFilteredCount: 0,
      warning: rate.reason,
    };
  }

  const fields = `business_discovery.username(${params.handle}){profile_picture_url,media.limit(15){id,caption,media_type,media_url,thumbnail_url,timestamp,permalink}}`;
  const url = new URL(`${creds.graphBaseUrl}/${creds.graphVersion}/${encodeURIComponent(creds.igBusinessAccountId)}`);
  url.searchParams.set("fields", fields);

  try {
    const res = await params.fetchImpl(url.toString(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(params.timeoutMs),
    });

    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const errRec = isRecord(json) && isRecord(json.error) ? json.error : isRecord(json) ? json : {};
      const errCode = typeof errRec.code === "number" ? errRec.code : undefined;
      const errMsg = readString(errRec.message) || `HTTP ${res.status}`;
      const isRateOrAuth =
        res.status === 429 ||
        res.status === 401 ||
        errCode === 4 ||
        errCode === 17 ||
        errCode === 32 ||
        errCode === 190 ||
        errCode === 613 ||
        isBlockingSignalText(errMsg);

      if (isRateOrAuth) {
        openLayerCircuitBreaker(
          "graph_business_discovery",
          `graph_http_${res.status}_${errCode ?? "err"}`,
          params.nowMs,
        );
      }
      return {
        handled: false,
        posts: [],
        avatarUrl: null,
        staleFilteredCount: 0,
        warning: `graph_business_discovery_failed:${errMsg}`,
        circuitTriggered: isRateOrAuth,
      };
    }

    if (!isRecord(json) || !isRecord(json.business_discovery)) {
      return {
        handled: false,
        posts: [],
        avatarUrl: null,
        staleFilteredCount: 0,
        warning: "graph_business_discovery_empty",
      };
    }

    const bd = json.business_discovery;
    const avatarUrl = isSafePublicImageUrl(readString(bd.profile_picture_url));
    const mediaObj = isRecord(bd.media) ? bd.media : {};
    const rawItems = Array.isArray(mediaObj.data) ? mediaObj.data : [];

    const candidates: RawCandidatePost[] = [];
    for (const raw of rawItems) {
      if (!isRecord(raw)) continue;
      const mediaType = (readString(raw.media_type) || "").toUpperCase();
      const mediaUrl = readString(raw.media_url);
      const thumbnailUrl = readString(raw.thumbnail_url);
      const chosenImage =
        mediaType === "VIDEO"
          ? thumbnailUrl || (mediaUrl && !/\.mp4(?:\?|$)/i.test(mediaUrl) ? mediaUrl : null)
          : mediaUrl || thumbnailUrl;

      candidates.push({
        id: raw.id,
        imageUrl: chosenImage,
        caption: raw.caption,
        timestamp: raw.timestamp,
        permalink: raw.permalink,
        mediaType: mediaType || null,
      });
    }

    const { posts, staleFilteredCount } = filterAndCapRecentPosts(
      candidates,
      params.nowMs,
      params.maxPosts,
      params.maxAgeDays,
    );

    if (posts.length === 0 && staleFilteredCount === 0 && !avatarUrl) {
      return {
        handled: false,
        posts: [],
        avatarUrl: null,
        staleFilteredCount: 0,
        warning: "graph_business_discovery_no_media",
      };
    }

    return {
      handled: posts.length > 0 || staleFilteredCount > 0,
      posts,
      avatarUrl,
      staleFilteredCount,
    };
  } catch (err: unknown) {
    return {
      handled: false,
      posts: [],
      avatarUrl: null,
      staleFilteredCount: 0,
      warning: `graph_business_discovery_error:${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/* ============================================================================
   CAMADA 2: Public Safe Fetch (fetchPublicHttpUrlWithRedirects sem credenciais)
   ============================================================================ */

function decodeJsonEscapes(raw: string): string {
  return raw
    .replace(/\\\//g, "/")
    .replace(/\\u0026/gi, "&")
    .replace(/\\u002F/gi, "/")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .trim();
}

function extractMetaContent(html: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, "i"),
  ];
  for (const rx of patterns) {
    const m = html.match(rx);
    if (m?.[1]) return decodeJsonEscapes(m[1]);
  }
  return null;
}

function extractCaptionTextFromNode(node: Record<string, unknown>): string | null {
  const direct = readString(node.caption) || readString(node.accessibility_caption) || readString(node.description);
  if (direct) return direct;
  if (isRecord(node.caption) && readString(node.caption.text)) {
    return readString(node.caption.text);
  }
  const edge = isRecord(node.edge_media_to_caption) ? node.edge_media_to_caption : null;
  const edges = edge && Array.isArray(edge.edges) ? edge.edges : [];
  const firstEdge = edges[0];
  if (isRecord(firstEdge) && isRecord(firstEdge.node)) {
    return readString(firstEdge.node.text);
  }
  return null;
}

function collectEmbeddedJsonNodes(root: unknown, out: RawCandidatePost[], depth = 0): void {
  if (depth > 10 || !root || typeof root !== "object") return;
  if (Array.isArray(root)) {
    for (const item of root) collectEmbeddedJsonNodes(item, out, depth + 1);
    return;
  }

  const obj = root as Record<string, unknown>;
  const node = isRecord(obj.node) ? obj.node : obj;

  const imgCandidates: unknown[] = [
    node.display_url,
    node.media_url,
    node.thumbnail_src,
    node.thumbnail_url,
    node.image,
    node.contentUrl,
  ];
  if (isRecord(node.image_versions2) && Array.isArray(node.image_versions2.candidates)) {
    const firstCandidate = node.image_versions2.candidates[0];
    if (isRecord(firstCandidate)) imgCandidates.unshift(firstCandidate.url);
  }

  const imageUrl = imgCandidates.map((c) => readString(c)).find((u): u is string => Boolean(u));
  const rawTs =
    node.taken_at_timestamp ??
    node.taken_at ??
    node.timestamp ??
    node.datePublished ??
    node.uploadDate;

  if (imageUrl && rawTs !== undefined && rawTs !== null) {
    const shortcode = readString(node.shortcode) || readString(node.code);
    const permalink =
      readString(node.permalink) ||
      readString(node.url) ||
      (shortcode ? `https://www.instagram.com/p/${shortcode}/` : null);

    out.push({
      id: readString(node.id) || readString(node.pk) || shortcode || `pub-${out.length + 1}`,
      imageUrl: decodeJsonEscapes(imageUrl),
      caption: extractCaptionTextFromNode(node),
      timestamp: rawTs,
      permalink,
      mediaType: readString(node.media_type) || (node.is_video === true ? "VIDEO" : "IMAGE"),
    });
  }

  for (const val of Object.values(obj)) {
    if (val && typeof val === "object") {
      collectEmbeddedJsonNodes(val, out, depth + 1);
    }
  }
}

function extractPublicHtmlPostsAndAvatar(
  html: string,
): { avatarUrl: string | null; candidates: RawCandidatePost[] } {
  const ogImage = extractMetaContent(html, "og:image");
  const avatarMatch =
    html.match(/"profile_pic_url_hd"\s*:\s*"(https?:[^"]+)"/i) ||
    html.match(/"profile_pic_url"\s*:\s*"(https?:[^"]+)"/i);
  const rawAvatar = avatarMatch?.[1] ? decodeJsonEscapes(avatarMatch[1]) : ogImage;
  const avatarUrl = isSafePublicImageUrl(rawAvatar);

  const candidates: RawCandidatePost[] = [];

  // 1) Parse JSON scripts (<script type="application/ld+json"> or embedded JSON)
  const scriptRe = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  let scriptMatch: RegExpExecArray | null = scriptRe.exec(html);
  while (scriptMatch !== null) {
    const content = (scriptMatch[1] || "").trim();
    if (content.startsWith("{") || content.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(content);
        collectEmbeddedJsonNodes(parsed, candidates);
      } catch {
        // Ignora scripts JS não-JSON puros e tenta regex estruturada abaixo
      }
    }
    scriptMatch = scriptRe.exec(html);
  }

  // 2) Regex fallback para blocos JSON inline contendo display_url + taken_at_timestamp/timestamp
  if (candidates.length === 0) {
    const blockRe =
      /\{[^{}]{0,1200}?"(?:display_url|thumbnail_src|media_url)"\s*:\s*"(https?:[^"]+)"[^{}]{0,1200}?\}/gi;
    let blockMatch: RegExpExecArray | null = blockRe.exec(html);
    while (blockMatch !== null && candidates.length < 30) {
      const block = blockMatch[0];
      const img = decodeJsonEscapes(blockMatch[1] || "");
      const tsNumMatch = block.match(/"(?:taken_at_timestamp|taken_at)"\s*:\s*(\d{9,13})/);
      const tsStrMatch = block.match(/"(?:timestamp|datePublished|uploadDate)"\s*:\s*"([^"]+)"/);
      const rawTs: unknown = tsNumMatch?.[1] ?? tsStrMatch?.[1];
      if (img && rawTs !== undefined) {
        const idMatch = block.match(/"(?:id|shortcode)"\s*:\s*"([^"]+)"/);
        const capMatch = block.match(/"(?:caption|accessibility_caption|text)"\s*:\s*"([^"]*)"/);
        const scMatch = block.match(/"shortcode"\s*:\s*"([A-Za-z0-9_-]+)"/);
        const permaMatch = block.match(/"permalink"\s*:\s*"(https?:[^"]+)"/);
        candidates.push({
          id: idMatch?.[1] || `pub-rx-${candidates.length + 1}`,
          imageUrl: img,
          caption: capMatch?.[1] ? decodeJsonEscapes(capMatch[1]) : null,
          timestamp: rawTs,
          permalink: permaMatch?.[1]
            ? decodeJsonEscapes(permaMatch[1])
            : scMatch?.[1]
              ? `https://www.instagram.com/p/${scMatch[1]}/`
              : null,
        });
      }
      blockMatch = blockRe.exec(html);
    }
  }

  return { avatarUrl, candidates };
}

async function tryLayer2PublicSafeFetch(params: {
  handle: string;
  profileUrl: string;
  nowMs: number;
  maxPosts: number;
  maxAgeDays: number;
  publicFetchImpl: PublicSafeFetchFn;
  skipRateLimit?: boolean;
  timeoutMs: number;
}): Promise<{
  handled: boolean;
  posts: InstagramRecentPost[];
  avatarUrl: string | null;
  staleFilteredCount: number;
  warning?: string;
  circuitTriggered?: boolean;
}> {
  const circuit = getInstagramRecentPostsCircuitStatus("public_safe_fetch", params.nowMs);
  if (circuit.open) {
    return {
      handled: false,
      posts: [],
      avatarUrl: null,
      staleFilteredCount: 0,
      warning: `public_safe_fetch_circuit_open:${circuit.reason || "cooldown"}`,
      circuitTriggered: true,
    };
  }

  const rate = tryConsumeLayerRateLimit("public_safe_fetch", params.nowMs, {
    skipRateLimit: params.skipRateLimit,
  });
  if (!rate.allowed) {
    return {
      handled: false,
      posts: [],
      avatarUrl: null,
      staleFilteredCount: 0,
      warning: rate.reason,
    };
  }

  try {
    const res = await params.publicFetchImpl(params.profileUrl, {
      method: "GET",
      maxRedirects: 2,
      maxBytes: 1024 * 1024,
      signal: AbortSignal.timeout(params.timeoutMs),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
      },
    });

    const finalUrl = String(res.url || params.profileUrl).toLowerCase();
    const redirectedToLoginOrChallenge =
      finalUrl.includes("/accounts/login") ||
      finalUrl.includes("/challenge") ||
      finalUrl.includes("/checkpoint");

    if (res.status === 429 || redirectedToLoginOrChallenge) {
      const reason =
        res.status === 429 ? "public_http_429" : "public_redirect_login_or_challenge";
      openLayerCircuitBreaker("public_safe_fetch", reason, params.nowMs);
      return {
        handled: false,
        posts: [],
        avatarUrl: null,
        staleFilteredCount: 0,
        warning: reason,
        circuitTriggered: true,
      };
    }

    if (!res.ok) {
      return {
        handled: false,
        posts: [],
        avatarUrl: null,
        staleFilteredCount: 0,
        warning: `public_http_${res.status}`,
      };
    }

    const html = await res.text();
    const { avatarUrl, candidates } = extractPublicHtmlPostsAndAvatar(html);
    const { posts, staleFilteredCount } = filterAndCapRecentPosts(
      candidates,
      params.nowMs,
      params.maxPosts,
      params.maxAgeDays,
    );

    if (posts.length === 0 && staleFilteredCount === 0) {
      const hasWall = isBlockingSignalText(html.slice(0, 4000));
      if (hasWall) {
        openLayerCircuitBreaker("public_safe_fetch", "public_login_wall_or_challenge", params.nowMs);
      }
      return {
        handled: false,
        posts: [],
        avatarUrl,
        staleFilteredCount: 0,
        warning: hasWall ? "public_login_wall_or_challenge" : "public_no_dated_posts",
        circuitTriggered: hasWall,
      };
    }

    return {
      handled: true,
      posts,
      avatarUrl,
      staleFilteredCount,
    };
  } catch (err: unknown) {
    return {
      handled: false,
      posts: [],
      avatarUrl: null,
      staleFilteredCount: 0,
      warning: `public_safe_fetch_error:${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/* ============================================================================
   CAMADA 3: IG Browser Read Pool (conector opcional separado das contas de DM)
   ============================================================================ */

function isValidWorkerEndpointUrl(rawUrl: string): string | null {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

async function tryLayer3BrowserReadPool(params: {
  handle: string;
  profileUrl: string;
  nowMs: number;
  maxPosts: number;
  maxAgeDays: number;
  browserWorkerUrl?: string | null;
  browserWorkerToken?: string | null;
  readPoolAccountId?: string | null;
  dmAccountIds?: string[];
  fetchImpl: typeof fetch;
  skipRateLimit?: boolean;
  cooldownMs?: number;
  timeoutMs: number;
}): Promise<{
  handled: boolean;
  posts: InstagramRecentPost[];
  avatarUrl: string | null;
  staleFilteredCount: number;
  warning?: string;
  circuitTriggered?: boolean;
}> {
  const rawWorkerUrl =
    params.browserWorkerUrl ?? process.env.IG_BROWSER_WORKER_URL ?? "";
  const workerBase = isValidWorkerEndpointUrl(rawWorkerUrl);
  if (!workerBase) {
    return {
      handled: false,
      posts: [],
      avatarUrl: null,
      staleFilteredCount: 0,
      warning: "ig_browser_worker_not_configured",
    };
  }

  const circuit = getInstagramRecentPostsCircuitStatus("ig_browser_read_pool", params.nowMs);
  if (circuit.open) {
    return {
      handled: false,
      posts: [],
      avatarUrl: null,
      staleFilteredCount: 0,
      warning: `ig_browser_read_pool_circuit_open:${circuit.reason || "cooldown"}`,
      circuitTriggered: true,
    };
  }

  const rate = tryConsumeLayerRateLimit("ig_browser_read_pool", params.nowMs, {
    skipRateLimit: params.skipRateLimit,
    cooldownMs: params.cooldownMs,
  });
  if (!rate.allowed) {
    return {
      handled: false,
      posts: [],
      avatarUrl: null,
      staleFilteredCount: 0,
      warning: rate.reason,
    };
  }

  // Isolamento estrito: nunca reutiliza uma conta operacional de disparo de DM
  const dmSet = new Set(
    (params.dmAccountIds || []).map((id) => String(id || "").trim().toLowerCase()).filter(Boolean),
  );
  const candidateReadId = String(
    params.readPoolAccountId ?? process.env.IG_READ_POOL_ACCOUNT_ID ?? "",
  ).trim();
  const safeReadPoolAccountId =
    candidateReadId && !dmSet.has(candidateReadId.toLowerCase()) ? candidateReadId : null;

  const workerToken = String(
    params.browserWorkerToken ??
      process.env.IG_BROWSER_WORKER_TOKEN ??
      process.env.IG_WORKER_SECRET ??
      "",
  ).trim();

  try {
    const res = await params.fetchImpl(`${workerBase}/read-recent-posts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(workerToken ? { "x-ig-worker-token": workerToken } : {}),
      },
      body: JSON.stringify({
        handle: params.handle,
        profileUrl: params.profileUrl,
        limit: Math.min(INSTAGRAM_RECENT_MAX_POSTS, params.maxPosts),
        maxAgeDays: Math.min(INSTAGRAM_RECENT_MAX_AGE_DAYS, params.maxAgeDays),
        poolRole: "read_only_pool",
        excludeDmAccounts: true,
        ...(safeReadPoolAccountId ? { readAccountId: safeReadPoolAccountId } : {}),
      }),
      signal: AbortSignal.timeout(params.timeoutMs),
    });

    const json: unknown = await res.json().catch(() => null);
    const bodyRec = isRecord(json) ? json : {};
    const code = readString(bodyRec.code) || "";
    const errMsg = readString(bodyRec.error) || "";
    const combinedSignal = `${code} ${errMsg}`;

    const shouldTripBreaker =
      res.status === 429 ||
      ((res.status === 401 || res.status === 403 || !res.ok || bodyRec.ok === false) &&
        isBlockingSignalText(combinedSignal));

    if (shouldTripBreaker) {
      const reason = code || (res.status === 429 ? "http_429" : "challenge_or_login_wall");
      openLayerCircuitBreaker("ig_browser_read_pool", reason, params.nowMs);
      return {
        handled: false,
        posts: [],
        avatarUrl: null,
        staleFilteredCount: 0,
        warning: `ig_browser_read_pool_circuit_opened:${reason}`,
        circuitTriggered: true,
      };
    }

    if (!res.ok || bodyRec.ok === false) {
      return {
        handled: false,
        posts: [],
        avatarUrl: null,
        staleFilteredCount: 0,
        warning: `ig_browser_read_pool_failed:${errMsg || `HTTP ${res.status}`}`,
      };
    }

    const avatarUrl = isSafePublicImageUrl(readString(bodyRec.avatarUrl));
    const rawPosts = Array.isArray(bodyRec.posts)
      ? bodyRec.posts
      : Array.isArray(bodyRec.items)
        ? bodyRec.items
        : [];

    const candidates: RawCandidatePost[] = [];
    for (const item of rawPosts) {
      if (!isRecord(item)) continue;
      candidates.push({
        id: item.id,
        imageUrl: item.imageUrl ?? item.mediaUrl ?? item.displayUrl,
        caption: item.caption,
        timestamp: item.timestamp ?? item.takenAt,
        permalink: item.permalink,
        mediaType: item.mediaType,
      });
    }

    const { posts, staleFilteredCount } = filterAndCapRecentPosts(
      candidates,
      params.nowMs,
      params.maxPosts,
      params.maxAgeDays,
    );

    const workerReportedStale =
      typeof bodyRec.staleFilteredCount === "number" && Number.isFinite(bodyRec.staleFilteredCount)
        ? Math.max(0, Math.floor(bodyRec.staleFilteredCount))
        : 0;

    return {
      handled: posts.length > 0 || staleFilteredCount > 0 || workerReportedStale > 0 || Boolean(avatarUrl),
      posts,
      avatarUrl,
      staleFilteredCount: staleFilteredCount + workerReportedStale,
    };
  } catch (err: unknown) {
    return {
      handled: false,
      posts: [],
      avatarUrl: null,
      staleFilteredCount: 0,
      warning: `ig_browser_read_pool_error:${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/* ============================================================================
   ORQUESTRADOR PRINCIPAL (3 Camadas Seguras com Circuit Breaker)
   ============================================================================ */

/**
 * Coleta até 10 posts recentes (`<= 180 dias` / 6 meses) de um perfil público do Instagram
 * em 3 camadas seguras sem queimar contas operacionais de DM:
 *   1. `graph_business_discovery` (Meta Graph API, apenas se token Business Discovery válido existir)
 *   2. `public_safe_fetch` (`fetchPublicHttpUrlWithRedirects` anti-SSRF, sem credenciais)
 *   3. `ig_browser_read_pool` (`IG_BROWSER_WORKER_URL/read-recent-posts`, pool isolado + circuit breaker 15 min)
 */
export async function collectRecentInstagramPostsForKit(
  options: CollectRecentInstagramPostsOptions,
): Promise<CollectRecentInstagramPostsResult> {
  const nowMs = options.nowMs ?? Date.now();
  const maxPosts = Math.max(
    1,
    Math.min(INSTAGRAM_RECENT_MAX_POSTS, Math.floor(options.maxPosts ?? INSTAGRAM_RECENT_MAX_POSTS)),
  );
  const maxAgeDays = Math.max(
    1,
    Math.min(INSTAGRAM_RECENT_MAX_AGE_DAYS, Math.floor(options.maxAgeDays ?? INSTAGRAM_RECENT_MAX_AGE_DAYS)),
  );
  const timeoutMs = Math.max(1500, Math.min(20_000, options.timeoutMs ?? 8000));
  const fetchImpl = options.fetchImpl ?? fetch;
  const publicFetchImpl = options.publicFetchImpl ?? fetchPublicHttpUrlWithRedirects;

  const normalized = normalizeInstagramTarget(options.handleOrUrl);
  if (!normalized.ok) {
    return {
      posts: [],
      avatarUrl: null,
      sourceLayer: "none",
      staleFilteredCount: 0,
      handle: "",
      profileUrl: "",
      warnings: [normalized.error],
    };
  }

  const { handle, profileUrl } = normalized;
  const cacheKey = `${handle.toLowerCase()}::${maxPosts}::${maxAgeDays}`;
  if (!options.skipCache) {
    const cached = collectionCache.get(cacheKey);
    if (cached && nowMs - cached.cachedAtMs < INSTAGRAM_RECENT_CACHE_TTL_MS) {
      return cached.result;
    }
  }

  const warnings: string[] = [];
  let bestAvatarUrl: string | null = null;
  let circuitBreakerTriggered = false;

  // Camada 1: Meta Graph API (somente se token oficial IG Business Discovery estiver configurado)
  const l1 = await tryLayer1BusinessDiscovery({
    handle,
    nowMs,
    maxPosts,
    maxAgeDays,
    graphConfig: options.graphConfig,
    fetchImpl,
    skipRateLimit: options.skipRateLimit,
    timeoutMs,
  });
  if (l1.avatarUrl) bestAvatarUrl = l1.avatarUrl;
  if (l1.warning) warnings.push(l1.warning);
  if (l1.circuitTriggered) circuitBreakerTriggered = true;
  if (l1.handled) {
    const result: CollectRecentInstagramPostsResult = {
      posts: l1.posts,
      avatarUrl: bestAvatarUrl,
      sourceLayer: "graph_business_discovery",
      staleFilteredCount: l1.staleFilteredCount,
      handle,
      profileUrl,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(circuitBreakerTriggered ? { circuitBreakerTriggered } : {}),
    };
    saveCacheEntry(cacheKey, result, nowMs);
    return result;
  }

  // Camada 2: Public Safe Fetch (fetchPublicHttpUrlWithRedirects, sem credenciais)
  const l2 = await tryLayer2PublicSafeFetch({
    handle,
    profileUrl,
    nowMs,
    maxPosts,
    maxAgeDays,
    publicFetchImpl,
    skipRateLimit: options.skipRateLimit,
    timeoutMs,
  });
  if (l2.avatarUrl && !bestAvatarUrl) bestAvatarUrl = l2.avatarUrl;
  if (l2.warning) warnings.push(l2.warning);
  if (l2.circuitTriggered) circuitBreakerTriggered = true;
  if (l2.handled) {
    const result: CollectRecentInstagramPostsResult = {
      posts: l2.posts,
      avatarUrl: bestAvatarUrl,
      sourceLayer: "public_safe_fetch",
      staleFilteredCount: l2.staleFilteredCount,
      handle,
      profileUrl,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(circuitBreakerTriggered ? { circuitBreakerTriggered } : {}),
    };
    saveCacheEntry(cacheKey, result, nowMs);
    return result;
  }

  // Camada 3: IG Browser Read Pool (opcional, pool separado de DM + circuit breaker 15 min)
  const l3 = await tryLayer3BrowserReadPool({
    handle,
    profileUrl,
    nowMs,
    maxPosts,
    maxAgeDays,
    browserWorkerUrl: options.browserWorkerUrl,
    browserWorkerToken: options.browserWorkerToken,
    readPoolAccountId: options.readPoolAccountId,
    dmAccountIds: options.dmAccountIds,
    fetchImpl,
    skipRateLimit: options.skipRateLimit,
    cooldownMs: options.cooldownMs,
    timeoutMs,
  });
  if (l3.avatarUrl && !bestAvatarUrl) bestAvatarUrl = l3.avatarUrl;
  if (l3.warning) warnings.push(l3.warning);
  if (l3.circuitTriggered) circuitBreakerTriggered = true;
  if (l3.handled) {
    const result: CollectRecentInstagramPostsResult = {
      posts: l3.posts,
      avatarUrl: bestAvatarUrl,
      sourceLayer: "ig_browser_read_pool",
      staleFilteredCount: l3.staleFilteredCount,
      handle,
      profileUrl,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(circuitBreakerTriggered ? { circuitBreakerTriggered } : {}),
    };
    saveCacheEntry(cacheKey, result, nowMs);
    return result;
  }

  return {
    posts: [],
    avatarUrl: bestAvatarUrl,
    sourceLayer: "none",
    staleFilteredCount: 0,
    handle,
    profileUrl,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(circuitBreakerTriggered ? { circuitBreakerTriggered } : {}),
  };
}

function saveCacheEntry(
  key: string,
  result: CollectRecentInstagramPostsResult,
  nowMs: number,
): void {
  if (collectionCache.has(key)) collectionCache.delete(key);
  collectionCache.set(key, { result, cachedAtMs: nowMs });
  if (collectionCache.size > MAX_CACHE_ENTRIES) {
    const oldest = collectionCache.keys().next().value;
    if (oldest !== undefined) collectionCache.delete(oldest);
  }
}
