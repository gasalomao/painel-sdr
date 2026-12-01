import net from "node:net";
import { supabaseAdmin } from "@/lib/supabase_admin";

export interface InstagramPaletteSuggestion {
  primary: string;
  secondary: string;
  accent: string;
}

export interface InstagramEnrichmentResult {
  ok: boolean;
  status: "ok" | "partial" | "blocked_or_private" | "invalid_target";
  handle: string;
  profileUrl: string;
  displayName: string | null;
  bio: string | null;
  avatarUrl: string | null;
  postImageUrls: string[];
  suggestedPalette: InstagramPaletteSuggestion | null;
  whatsappCtaUrl: string | null;
  enrichedAt: string;
  warning?: string;
}

export interface EnrichInstagramOptions {
  handleOrUrl: string;
  phone?: string | null;
  companyName?: string | null;
  whatsappMessage?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface PersistLeadInstagramParams extends EnrichInstagramOptions {
  clientId: string;
  leadId: number | string;
}

const ALLOWED_INSTAGRAM_HOSTS = new Set([
  "instagram.com",
  "www.instagram.com",
  "m.instagram.com",
]);

const INSTAGRAM_HANDLE_REGEX = /^[a-zA-Z0-9._]{1,30}$/;
const RESERVED_PATHS = new Set([
  "p",
  "reel",
  "reels",
  "stories",
  "explore",
  "accounts",
  "direct",
  "tv",
  "about",
  "legal",
  "developer",
  "developers",
  "api",
  "login",
  "logout",
  "signup",
  "share",
  "privacy",
  "terms",
  "challenge",
  "graphql",
  "oauth",
  "download",
  "web",
  "emails",
]);

/**
 * Verifica se um hostname ou IP literal pertence a rede privada, loopback, link-local ou interna.
 */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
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

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }

  if (ipVersion === 6) {
    if (host === "::1" || host === "::" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
      return true;
    }
    if (host.startsWith("::ffff:")) {
      return isPrivateOrLoopbackHost(host.slice("::ffff:".length));
    }
    return false;
  }

  return false;
}

/**
 * Valida URL pública genérica contra SSRF (somente http/https, sem loopback/IPs privados/credenciais).
 */
export function isSafePublicHttpUrl(rawUrl: string | null | undefined): boolean {
  const value = String(rawUrl || "").trim();
  if (!value) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    if (!parsed.hostname || isPrivateOrLoopbackHost(parsed.hostname)) return false;
    // Bloqueia qualquer IP literal em URLs públicas de captura/enriquecimento
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(bareHost) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Normaliza `@handle` ou URL pública do Instagram com proteção SSRF estrita.
 */
export function normalizeInstagramTarget(
  handleOrUrl: string
): { ok: true; handle: string; profileUrl: string } | { ok: false; error: string } {
  const raw = String(handleOrUrl || "").trim();
  if (!raw) {
    return { ok: false, error: "Informe um @handle ou URL do Instagram." };
  }

  // Caso seja URL explícita
  if (/^https?:\/\//i.test(raw) || raw.includes("://") || raw.includes("/")) {
    let candidate = raw;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
      candidate = `https://${candidate.replace(/^\/+/, "")}`;
    }
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return { ok: false, error: "URL do Instagram inválida." };
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { ok: false, error: "Protocolo não permitido." };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: "Credenciais na URL não são permitidas." };
    }
    const host = parsed.hostname.toLowerCase();
    if (isPrivateOrLoopbackHost(host) || !ALLOWED_INSTAGRAM_HOSTS.has(host)) {
      return { ok: false, error: "Somente URLs públicas do domínio instagram.com são permitidas." };
    }

    const segments = parsed.pathname.split("/").map((s) => s.trim()).filter(Boolean);
    let rawSegment = segments[0] || "";
    // Suporta URLs canônicas do app/agregadores no formato `instagram.com/_u/<handle>`
    if (rawSegment.toLowerCase() === "_u" && segments[1]) {
      rawSegment = segments[1];
    }
    const cleanHandle = rawSegment.replace(/^@+/, "");
    if (
      !cleanHandle ||
      cleanHandle.startsWith(".") ||
      cleanHandle.endsWith(".") ||
      cleanHandle.includes("..") ||
      RESERVED_PATHS.has(cleanHandle.toLowerCase()) ||
      !INSTAGRAM_HANDLE_REGEX.test(cleanHandle)
    ) {
      return { ok: false, error: "Perfil do Instagram inválido na URL informada." };
    }
    return {
      ok: true,
      handle: cleanHandle,
      profileUrl: `https://www.instagram.com/${cleanHandle}/`,
    };
  }

  // Caso seja @handle direto
  const cleanHandle = raw.replace(/^@+/, "").trim();
  if (
    !cleanHandle ||
    cleanHandle.startsWith(".") ||
    cleanHandle.endsWith(".") ||
    cleanHandle.includes("..") ||
    RESERVED_PATHS.has(cleanHandle.toLowerCase()) ||
    !INSTAGRAM_HANDLE_REGEX.test(cleanHandle)
  ) {
    return { ok: false, error: "Handle do Instagram inválido." };
  }
  return {
    ok: true,
    handle: cleanHandle,
    profileUrl: `https://www.instagram.com/${cleanHandle}/`,
  };
}

/**
 * Extrai perfis válidos do Instagram (`instagram.com/<handle>` e `instagram.com/_u/<handle>`)
 * a partir de HTML, JSON-LD `sameAs` ou JSON embutido (`__NEXT_DATA__`), já deduplicados e normalizados.
 */
export function extractInstagramTargetsFromHtml(
  html: string,
): Array<{ handle: string; profileUrl: string }> {
  const source = String(html || "");
  if (!source) return [];

  const unescaped = source
    .replace(/\\\//g, "/")
    .replace(/\\u002F/gi, "/")
    .replace(/&amp;/g, "&");

  const rx =
    /https?:\/\/(?:www\.|m\.)?instagram\.com\/(?:_u\/)?([a-zA-Z0-9._]{1,30})(?:\/|\?|#|"|'|\s|\\|<|$)/gi;
  const seen = new Set<string>();
  const results: Array<{ handle: string; profileUrl: string }> = [];

  let match: RegExpExecArray | null = rx.exec(unescaped);
  while (match !== null) {
    const candidate = `https://www.instagram.com/${match[1]}/`;
    const normalized = normalizeInstagramTarget(candidate);
    if (normalized.ok) {
      const key = normalized.handle.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ handle: normalized.handle, profileUrl: normalized.profileUrl });
      }
    }
    match = rx.exec(unescaped);
  }

  return results;
}

/**
 * Gera link CTA de WhatsApp pré-preenchido (`https://wa.me/<tel>?text=...`).
 */
export function buildPrefilledWhatsAppCtaUrl(
  phone?: string | null,
  companyName?: string | null,
  customMessage?: string | null
): string | null {
  const digits = String(phone || "").replace(/@.*$/, "").replace(/\D/g, "");
  if (digits.length < 10) return null;
  const fullPhone = digits.startsWith("55") || digits.length > 11 ? digits : `55${digits}`;
  const cleanCompany = String(companyName || "").trim();
  const text =
    String(customMessage || "").trim() ||
    (cleanCompany
      ? `Olá! Vim pelo site da ${cleanCompany} e gostaria de mais informações.`
      : "Olá! Vim pelo site e gostaria de mais informações.");
  return `https://wa.me/${fullPhone}?text=${encodeURIComponent(text)}`;
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\\u0026/g, "&")
    .trim();
}

function extractMetaTag(html: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, "i"),
  ];
  for (const rx of patterns) {
    const match = html.match(rx);
    if (match?.[1]) return decodeHtmlEntities(match[1]);
  }
  return null;
}

function extractPostImageUrls(html: string, avatarUrl: string | null): string[] {
  const found = new Set<string>();
  const addIfValid = (raw: string) => {
    const clean = decodeHtmlEntities(raw).replace(/\\\//g, "/");
    if (!clean.startsWith("https://")) return;
    if (avatarUrl && clean === avatarUrl) return;
    if (/\.(?:jpe?g|png|webp)(?:\?|$)/i.test(clean) || /cdninstagram\.com|fbcdn\.net/i.test(clean)) {
      found.add(clean);
    }
  };

  const jsonUrlPatterns = [
    /"display_url"\s*:\s*"(https?:\\?\/\\?\/[^"]+)"/gi,
    /"thumbnail_src"\s*:\s*"(https?:\\?\/\\?\/[^"]+)"/gi,
    /"image"\s*:\s*"(https?:\\?\/\\?\/[^"]+)"/gi,
  ];
  for (const rx of jsonUrlPatterns) {
    let m: RegExpExecArray | null = rx.exec(html);
    while (m !== null && found.size < 9) {
      if (m[1]) addIfValid(m[1]);
      m = rx.exec(html);
    }
  }

  return Array.from(found).slice(0, 9);
}

function extractPaletteSuggestion(html: string, bio: string | null): InstagramPaletteSuggestion | null {
  const themeColor = extractMetaTag(html, "theme-color");
  if (themeColor && /^#[0-9a-fA-F]{6}$/.test(themeColor)) {
    return {
      primary: themeColor.toLowerCase(),
      secondary: "#0f172a",
      accent: "#10b981",
    };
  }
  const combined = `${bio || ""}`;
  const hexMatch = combined.match(/#[0-9a-fA-F]{6}\b/);
  if (hexMatch?.[0]) {
    return {
      primary: hexMatch[0].toLowerCase(),
      secondary: "#111827",
      accent: "#f59e0b",
    };
  }
  return null;
}

function parseOgTitleDisplayName(ogTitle: string | null, handle: string): string | null {
  if (!ogTitle) return null;
  // Formato típico: "Clínica Sorriso (@clinicasorriso) • Fotos e vídeos do Instagram"
  const beforeParen = ogTitle.split("(@")[0]?.trim();
  if (beforeParen && beforeParen.toLowerCase() !== "instagram" && beforeParen.toLowerCase() !== handle.toLowerCase()) {
    return beforeParen.replace(/[•|–-]\s*$/, "").trim() || null;
  }
  return null;
}

function parseOgBio(ogDescription: string | null): string | null {
  if (!ogDescription) return null;
  // Formato típico: "1.2K Followers, 300 Following, 45 Posts - See Instagram photos... : \"Bio aqui\""
  const quoteMatch = ogDescription.match(/[:"“]\s*([^"”]{6,400})\s*["”]$/);
  if (quoteMatch?.[1]) return quoteMatch[1].trim();
  const dashSplit = ogDescription.split(" - ");
  if (dashSplit.length >= 2) {
    const rest = dashSplit.slice(1).join(" - ").trim();
    if (rest && !/^See Instagram photos/i.test(rest)) return rest.slice(0, 320);
  }
  return ogDescription.slice(0, 320);
}

/**
 * Extrai identidade pública do Instagram via página pública/OG/meta com proteção SSRF e fail-open limpo.
 */
export async function extractInstagramIdentity(
  options: EnrichInstagramOptions
): Promise<InstagramEnrichmentResult> {
  const nowIso = new Date().toISOString();
  const normalized = normalizeInstagramTarget(options.handleOrUrl);
  const whatsappCtaUrl = buildPrefilledWhatsAppCtaUrl(
    options.phone,
    options.companyName,
    options.whatsappMessage
  );

  if (!normalized.ok) {
    return {
      ok: false,
      status: "invalid_target",
      handle: "",
      profileUrl: "",
      displayName: null,
      bio: null,
      avatarUrl: null,
      postImageUrls: [],
      suggestedPalette: null,
      whatsappCtaUrl,
      enrichedAt: nowIso,
      warning: normalized.error,
    };
  }

  const { handle, profileUrl } = normalized;
  const fetchFn = options.fetchImpl || fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(1500, Math.min(12000, options.timeoutMs || 6500)));

  try {
    const response = await fetchFn(profileUrl, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
      },
    });

    // Fail-open se redirecionar para login/challenge ou retornar status bloqueado
    if (response.status >= 300 || !response.ok) {
      return {
        ok: true,
        status: "blocked_or_private",
        handle,
        profileUrl,
        displayName: options.companyName?.trim() || null,
        bio: null,
        avatarUrl: null,
        postImageUrls: [],
        suggestedPalette: null,
        whatsappCtaUrl,
        enrichedAt: nowIso,
        warning: `Perfil indisponível ou exigindo login (HTTP ${response.status}).`,
      };
    }

    const html = await response.text();
    const ogTitle = extractMetaTag(html, "og:title");
    const ogDescription = extractMetaTag(html, "og:description") || extractMetaTag(html, "description");
    const ogImage = extractMetaTag(html, "og:image");
    const avatarUrl = ogImage && ogImage.startsWith("https://") ? ogImage : null;
    const displayName = parseOgTitleDisplayName(ogTitle, handle) || options.companyName?.trim() || null;
    const bio = parseOgBio(ogDescription);
    const postImageUrls = extractPostImageUrls(html, avatarUrl);
    const suggestedPalette = extractPaletteSuggestion(html, bio);

    const hasRichData = Boolean(displayName || bio || avatarUrl || postImageUrls.length > 0);
    const status: InstagramEnrichmentResult["status"] = hasRichData
      ? postImageUrls.length > 0 || (bio && avatarUrl)
        ? "ok"
        : "partial"
      : "blocked_or_private";

    return {
      ok: true,
      status,
      handle,
      profileUrl,
      displayName,
      bio,
      avatarUrl,
      postImageUrls,
      suggestedPalette,
      whatsappCtaUrl,
      enrichedAt: nowIso,
      ...(status === "blocked_or_private"
        ? { warning: "Instagram retornou página sem metadados públicos (perfil privado ou login wall)." }
        : {}),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: true,
      status: "blocked_or_private",
      handle,
      profileUrl,
      displayName: options.companyName?.trim() || null,
      bio: null,
      avatarUrl: null,
      postImageUrls: [],
      suggestedPalette: null,
      whatsappCtaUrl,
      enrichedAt: nowIso,
      warning: `Falha ao consultar perfil público do Instagram (${msg}). Fluxo mantido normalmente.`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Extrai identidade do Instagram e persiste em `leads_extraidos.business_details.instagram_enrichment`.
 */
export async function enrichAndPersistLeadInstagram(
  params: PersistLeadInstagramParams
): Promise<{ ok: boolean; enrichment: InstagramEnrichmentResult; persisted: boolean; error?: string }> {
  const clientId = String(params.clientId || "").trim();
  if (!clientId) {
    return {
      ok: false,
      enrichment: await extractInstagramIdentity({ ...params, handleOrUrl: "" }),
      persisted: false,
      error: "clientId obrigatório.",
    };
  }

  const enrichment = await extractInstagramIdentity(params);
  if (!enrichment.ok) {
    return { ok: false, enrichment, persisted: false, error: enrichment.warning || "Alvo inválido." };
  }

  let persisted = false;
  try {
    const { data: leadRow, error: fetchErr } = await supabaseAdmin
      .from("leads_extraidos")
      .select("id, business_details")
      .eq("id", params.leadId)
      .eq("client_id", clientId)
      .maybeSingle();

    if (!fetchErr && leadRow?.id) {
      const currentBd =
        leadRow.business_details &&
          typeof leadRow.business_details === "object" &&
          !Array.isArray(leadRow.business_details)
          ? (leadRow.business_details as Record<string, unknown>)
          : {};

      const nextBd: Record<string, unknown> = {
        ...currentBd,
        instagram_enrichment: {
          handle: enrichment.handle,
          profileUrl: enrichment.profileUrl,
          displayName: enrichment.displayName,
          bio: enrichment.bio,
          avatarUrl: enrichment.avatarUrl,
          postImageUrls: enrichment.postImageUrls,
          suggestedPalette: enrichment.suggestedPalette,
          whatsappCtaUrl: enrichment.whatsappCtaUrl,
          status: enrichment.status,
          enrichedAt: enrichment.enrichedAt,
          ...(enrichment.warning ? { warning: enrichment.warning } : {}),
        },
      };

      const { error: updErr } = await supabaseAdmin
        .from("leads_extraidos")
        .update({ business_details: nextBd, updated_at: enrichment.enrichedAt })
        .eq("id", leadRow.id)
        .eq("client_id", clientId);

      if (!updErr) persisted = true;
    }
  } catch {
    /* non-fatal */
  }

  return { ok: true, enrichment, persisted };
}
