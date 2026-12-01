/**
 * Pipeline gratuito (R$ 0) de descoberta de `@instagram` para leads — inclusive leads SEM site.
 *
 * Arquitetura em 5 camadas com early-exit + cache TTL 30d + semáforo de concorrência (máx. 2)
 * + jitter 3–7s na busca web (reutilizando `src/lib/web-search.ts`, ZERO SerpAPI, ZERO Puppeteer extra):
 *   1. Links extraídos da ficha Google Maps / GBP (ou website já sendo `instagram.com/<handle>`).
 *   2. Agregadores de link (`linktr.ee`, `bio.site`, `beacons.ai`, `taplink.cc`, `lnk.bio`, `carrd.co`, `canva.site`, `zaap.bio`) via HTTP seguro (`safe-url.ts`).
 *   3. Site próprio do lead (JSON-LD `sameAs` + links `<a href>`).
 *   4. Busca web gratuita (`webSearch`) lendo título + snippet sem bater direto no `instagram.com`.
 *   5. Match Confidence Score (0–100) anti-falso positivo:
 *      - >= 75: auto-confirmado
 *      - 50–74: revisão rápida na Fila 1-Clique
 *      - < 50: descartado
 */

import crypto from "node:crypto";
import {
  extractInstagramTargetsFromHtml,
  normalizeInstagramTarget,
} from "@/lib/instagram-enrichment";
import { cleanShortCompanyName } from "@/lib/lead-name-hygiene";
import { assertPublicHttpUrl, assertPublicHttpUrlResolved, fetchPublicHttpUrl } from "@/lib/safe-url";
import { webSearch, type SearchResult } from "@/lib/web-search";

export type InstagramDiscoverySource = "maps" | "site" | "aggregator" | "web" | "manual";

export interface InstagramDiscoveryResult {
  found: boolean;
  handle: string | null;
  profileUrl: string | null;
  confidence: number;
  source: InstagramDiscoverySource | null;
  reason?: string;
}

export interface InstagramMatchConfidenceParams {
  handle: string;
  companyName: string;
  source: InstagramDiscoverySource;
  city?: string | null;
  state?: string | null;
  phone?: string | null;
  category?: string | null;
  title?: string | null;
  snippet?: string | null;
  bio?: string | null;
  extractedPhones?: string[];
  handleOccurrences?: number;
}

export interface ExtractAggregatorResult {
  handle: string | null;
  profileUrl: string | null;
  whatsappPhones: string[];
}

export interface DiscoverInstagramParams {
  companyName: string;
  city?: string | null;
  state?: string | null;
  phone?: string | null;
  category?: string | null;
  website?: string | null;
  mapsInstagramLinks?: string[];
  enableWebSearch?: boolean;
  skipDelay?: boolean;
  skipCache?: boolean;
  fetchImpl?: typeof fetch;
  webSearchImpl?: (query: string, maxResults?: number) => Promise<SearchResult[]>;
}

export const AGGREGATOR_HOSTS: readonly string[] = [
  "linktr.ee",
  "bio.site",
  "beacons.ai",
  "taplink.cc",
  "lnk.bio",
  "carrd.co",
  "canva.site",
  "my.canva.site",
  "zaap.bio",
  "linkbio.co",
  "campsite.bio",
  "bento.me",
  "solo.to",
  "flow.page",
  "keepo.io",
  "atom.bio",
  "allmylinks.com",
  "msha.ke",
  "milkshake.app",
  "shor.by",
];

const STOP_WORDS = new Set([
  "de", "da", "do", "dos", "das", "e", "em", "no", "na", "para", "com", "por",
  "ltda", "eireli", "mei", "epp", "me", "sa", "oficial", "br", "brasil", "the", "and",
]);

const MAJOR_BR_CITIES = [
  "sao paulo", "rio de janeiro", "belo horizonte", "curitiba", "porto alegre",
  "salvador", "fortaleza", "recife", "brasilia", "goiania", "manaus", "belem",
  "campinas", "guarulhos", "florianopolis", "vitoria", "natal", "joao pessoa",
  "maceio", "aracaju", "teresina", "campo grande", "cuiaba", "sorocaba",
  "ribeirao preto", "londrina", "maringa", "joinville", "blumenau", "santos",
  "osasco", "niteroi", "uberlandia", "juiz de fora", "caxias do sul", "pelotas",
];

const BR_STATE_CODES = new Set([
  "ac", "al", "ap", "am", "ba", "ce", "df", "es", "go", "ma", "mt", "ms", "mg",
  "pa", "pb", "pr", "pe", "pi", "rj", "rn", "rs", "ro", "rr", "sc", "sp", "se", "to",
]);

const PERSONAL_BIO_MARKERS = [
  "perfil pessoal",
  "conta pessoal",
  "personal blog",
  "blog pessoal",
  "vida pessoal",
  "mamae de",
  "papai de",
];

const DISCOVERY_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias
const DISCOVERY_CACHE_MAX_ENTRIES = 2000;
const discoveryCache = new Map<string, { result: InstagramDiscoveryResult; ts: number }>();

// Rastreia ocorrências de um mesmo @handle entre empresas distintas para aplicar penalidade -25
const handleCompaniesSeen = new Map<string, Set<string>>();
const MAX_HANDLE_TRACK_ENTRIES = 5000;

// Semáforo de concorrência para busca web (máximo 2 simultâneas)
const MAX_WEB_SEARCH_CONCURRENCY = 2;
let activeWebSearches = 0;
const webSearchWaiters: Array<() => void> = [];

function normalizeAscii(raw: string | null | undefined): string {
  return String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeMeaningful(raw: string | null | undefined): string[] {
  const norm = normalizeAscii(raw);
  if (!norm) return [];
  return norm
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !STOP_WORDS.has(token));
}

function compactSlug(raw: string | null | undefined): string {
  return normalizeAscii(raw).replace(/[^a-z0-9]/g, "");
}

function extractPhoneLast8(phone: string | null | undefined): string | null {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length < 8) return null;
  return digits.slice(-8);
}

function extractBrDdd(phone: string | null | undefined): string | null {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length >= 12 && digits.startsWith("55")) {
    return digits.slice(2, 4);
  }
  if (digits.length === 10 || digits.length === 11) {
    return digits.slice(0, 2);
  }
  return null;
}

function extractTextDigitsMatchesLast8(text: string, last8: string): boolean {
  const cleanText = String(text || "");
  if (!cleanText || last8.length !== 8) return false;
  // Extrai sequências que se parecem com telefone (permitindo separadores)
  const candidates = cleanText.match(/(?:\+?\d[\d\s().-]{6,18}\d)/g) || [];
  for (const c of candidates) {
    const digits = c.replace(/\D/g, "");
    if (digits.endsWith(last8) || digits.includes(last8)) return true;
  }
  return false;
}

function recordHandleOccurrence(handle: string, companyKey: string): number {
  const key = handle.toLowerCase();
  let set = handleCompaniesSeen.get(key);
  if (!set) {
    if (handleCompaniesSeen.size >= MAX_HANDLE_TRACK_ENTRIES) {
      const oldest = handleCompaniesSeen.keys().next().value;
      if (oldest) handleCompaniesSeen.delete(oldest);
    }
    set = new Set<string>();
    handleCompaniesSeen.set(key, set);
  }
  set.add(companyKey);
  return set.size;
}

export function clearInstagramDiscoveryCache(): void {
  discoveryCache.clear();
  handleCompaniesSeen.clear();
}

export function isAggregatorUrl(rawUrl: string | null | undefined): boolean {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    return AGGREGATOR_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

/**
 * Calcula o Match Confidence Score (0–100) anti-falso positivo para um candidato `@instagram`:
 *   +40 base se veio direto do Maps ou agregador listado no Maps (+35 se do site próprio)
 *   +35 últimos 8 dígitos do telefone compatíveis no snippet/bio/agregador
 *   +25 similaridade forte entre nome da empresa e `@handle`/título
 *   +20 cidade/UF/DDD compatível
 *   +10 nicho/categoria compatível
 *   -40 cidade/UF/DDD divergente
 *   -30 perfil genérico/pessoal sem sinal local
 *   -25 mesmo `@handle` repetido em >= 3 empresas distintas
 */
export function computeInstagramMatchConfidence(params: InstagramMatchConfidenceParams): number {
  let score = 0;

  // 1) Fonte de origem
  if (params.source === "maps" || params.source === "aggregator" || params.source === "manual") {
    score += 40;
  } else if (params.source === "site") {
    score += 35;
  }

  const handleClean = String(params.handle || "").replace(/^@+/, "").trim().toLowerCase();
  const handleSlug = compactSlug(handleClean);
  const combinedText = `${params.title || ""} ${params.snippet || ""} ${params.bio || ""}`;
  const combinedNorm = normalizeAscii(combinedText);

  // 2) Telefone (últimos 8 dígitos)
  const leadLast8 = extractPhoneLast8(params.phone);
  let phoneMatched = false;
  if (leadLast8) {
    const extraMatch = (params.extractedPhones || []).some((p) => {
      const d = p.replace(/\D/g, "");
      return d.endsWith(leadLast8);
    });
    if (extraMatch || extractTextDigitsMatchesLast8(combinedText, leadLast8)) {
      score += 35;
      phoneMatched = true;
    }
  }

  // 3) Similaridade nome da empresa × @handle + título
  const shortName = cleanShortCompanyName(params.companyName, params.city) || params.companyName;
  const companyTokens = tokenizeMeaningful(shortName);
  const companySlug = compactSlug(shortName);
  const handleAndTitleNorm = `${handleClean.replace(/[._]/g, " ")} ${normalizeAscii(params.title)}`;
  const handleTitleTokens = new Set(tokenizeMeaningful(handleAndTitleNorm));

  let nameScore = 0;
  if (companySlug.length >= 4 && (handleSlug.includes(companySlug) || companySlug.includes(handleSlug))) {
    nameScore = 25;
  } else if (companyTokens.length > 0) {
    let matchedTokens = 0;
    for (const token of companyTokens) {
      if (handleTitleTokens.has(token) || handleSlug.includes(token)) {
        matchedTokens++;
      }
    }
    const overlap = matchedTokens / companyTokens.length;
    if (overlap >= 0.65 || matchedTokens >= 2) {
      nameScore = 25;
    } else if (overlap >= 0.35 || (matchedTokens === 1 && companyTokens.some((t) => t.length >= 5 && handleSlug.includes(t)))) {
      nameScore = 15;
    }
  }
  score += nameScore;

  // 4) Cidade / UF / DDD compatível vs divergente
  const cityNorm = normalizeAscii(params.city);
  const stateNorm = normalizeAscii(params.state);
  const leadDdd = extractBrDdd(params.phone);
  const searchArea = `${handleClean.replace(/[._]/g, " ")} ${combinedNorm}`;
  const searchSlug = compactSlug(searchArea);

  let localMatched = false;
  if (cityNorm.length >= 3) {
    const citySlug = compactSlug(cityNorm);
    if (searchArea.includes(cityNorm) || (citySlug.length >= 5 && handleSlug.includes(citySlug))) {
      localMatched = true;
    }
  }
  if (!localMatched && stateNorm.length === 2 && BR_STATE_CODES.has(stateNorm)) {
    const stateRe = new RegExp(`(?:^|[^a-z])${stateNorm}(?:$|[^a-z])`, "i");
    if (stateRe.test(combinedNorm) || handleClean.endsWith(`_${stateNorm}`) || handleClean.endsWith(`.${stateNorm}`) || handleClean.endsWith(stateNorm)) {
      // Só aceita sufixo colado no handle quando tem separador ou >= 6 chars no handle
      if (stateRe.test(combinedNorm) || handleClean.endsWith(`_${stateNorm}`) || handleClean.endsWith(`.${stateNorm}`)) {
        localMatched = true;
      }
    }
  }
  if (!localMatched && leadDdd) {
    const dddRe = new RegExp(`(?:\\(?0?${leadDdd}\\)?[\\s.-]?9?\\d{4}|ddd\\s*${leadDdd})`, "i");
    if (dddRe.test(combinedText)) {
      localMatched = true;
    }
  }

  if (localMatched) {
    score += 20;
  } else if (cityNorm.length >= 3 || (stateNorm.length === 2 && BR_STATE_CODES.has(stateNorm))) {
    // Penalidade -40 se mencionar explicitamente outra cidade/UF divergente sem mencionar a cidade do lead
    const otherCityFound = MAJOR_BR_CITIES.some(
      (otherCity) =>
        otherCity !== cityNorm &&
        !cityNorm.includes(otherCity) &&
        !otherCity.includes(cityNorm) &&
        (combinedNorm.includes(otherCity) || (compactSlug(otherCity).length >= 7 && searchSlug.includes(compactSlug(otherCity)))),
    );

    let otherStateFound = false;
    if (!otherCityFound && stateNorm.length === 2 && BR_STATE_CODES.has(stateNorm)) {
      const ufMatch = combinedText.match(/(?:\/|\s-\s|,\s*)(AC|AL|AP|AM|BA|CE|DF|ES|GO|MA|MT|MS|MG|PA|PB|PR|PE|PI|RJ|RN|RS|RO|RR|SC|SP|SE|TO)\b/g);
      if (ufMatch && ufMatch.length > 0) {
        const extractedUfs = ufMatch.map((m) => m.replace(/[^A-Za-z]/g, "").toLowerCase());
        if (extractedUfs.length > 0 && !extractedUfs.includes(stateNorm)) {
          otherStateFound = true;
        }
      }
    }

    if (otherCityFound || otherStateFound) {
      score -= 40;
    }
  }

  // 5) Nicho / categoria compatível
  const categoryTokens = tokenizeMeaningful(params.category);
  let nicheMatched = false;
  if (categoryTokens.length > 0) {
    nicheMatched = categoryTokens.some((tok) => tok.length >= 4 && (combinedNorm.includes(tok) || handleSlug.includes(tok)));
    if (nicheMatched) score += 10;
  }

  // 6) Penalidade -30: perfil genérico ou pessoal sem sinal local/comercial
  const hasPersonalMarker = PERSONAL_BIO_MARKERS.some((marker) => combinedNorm.includes(marker));
  const looksGenericPersonalWeb =
    params.source === "web" &&
    !phoneMatched &&
    !localMatched &&
    !nicheMatched &&
    (hasPersonalMarker || nameScore < 20);
  if (looksGenericPersonalWeb || (hasPersonalMarker && !phoneMatched && !localMatched)) {
    score -= 30;
  }

  // 7) Penalidade -25: handle repetido em >= 3 empresas diferentes
  if ((params.handleOccurrences ?? 1) >= 3) {
    score -= 25;
  }

  return Math.max(0, Math.min(100, Math.round(score)));
}

function extractWhatsAppPhonesFromHtml(html: string): string[] {
  const unescaped = String(html || "")
    .replace(/\\\//g, "/")
    .replace(/\\u002F/gi, "/")
    .replace(/&amp;/g, "&");
  const found = new Set<string>();
  const patterns = [
    /https?:\/\/wa\.me\/(\d{10,15})/gi,
    /https?:\/\/(?:api|web)\.whatsapp\.com\/send\?[^"'\s<>]*phone=(\d{10,15})/gi,
  ];
  for (const rx of patterns) {
    let m: RegExpExecArray | null = rx.exec(unescaped);
    while (m !== null) {
      if (m[1]) found.add(m[1]);
      m = rx.exec(unescaped);
    }
  }
  return Array.from(found);
}

async function safeFetchTextBounded(
  url: string,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number },
): Promise<string | null> {
  const trimmed = String(url || "").trim();
  if (!trimmed) return null;
  const normalizedUrl = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  const basicGuard = assertPublicHttpUrl(normalizedUrl);
  if (!basicGuard.ok) return null;

  const timeoutMs = Math.max(1500, Math.min(15_000, opts?.timeoutMs ?? 7000));
  const maxBytes = Math.max(8192, Math.min(1024 * 1024, opts?.maxBytes ?? 512 * 1024));

  try {
    let response: Response;
    if (opts?.fetchImpl) {
      response = await opts.fetchImpl(normalizedUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } else {
      const resolved = await assertPublicHttpUrlResolved(normalizedUrl);
      if (!resolved.ok) return null;
      response = await fetchPublicHttpUrl(normalizedUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    }

    if (!response.ok) return null;

    if (!response.body) {
      return (await response.text()).slice(0, maxBytes);
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          chunks.push(value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes))));
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Faz fetch HTTP leve (sem browser, protegido por `safe-url.ts`) em agregadores de link
 * (`linktr.ee`, `bio.site`, `beacons.ai`, `taplink.cc`, `lnk.bio`, `carrd.co`, `canva.site`, `zaap.bio`)
 * extraindo o `@instagram` e telefones `wa.me` presentes na página.
 */
export async function extractInstagramFromAggregatorUrl(
  url: string,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number },
): Promise<ExtractAggregatorResult> {
  const empty: ExtractAggregatorResult = { handle: null, profileUrl: null, whatsappPhones: [] };
  if (!isAggregatorUrl(url)) return empty;

  const html = await safeFetchTextBounded(url, opts);
  if (!html) return empty;

  const targets = extractInstagramTargetsFromHtml(html);
  const whatsappPhones = extractWhatsAppPhonesFromHtml(html);
  const first = targets[0] || null;
  return {
    handle: first ? first.handle : null,
    profileUrl: first ? first.profileUrl : null,
    whatsappPhones,
  };
}

async function runWithWebSearchSemaphore<T>(
  fn: () => Promise<T>,
  opts: { skipDelay: boolean },
): Promise<T> {
  if (activeWebSearches >= MAX_WEB_SEARCH_CONCURRENCY) {
    await new Promise<void>((resolve) => webSearchWaiters.push(resolve));
  } else {
    activeWebSearches++;
  }

  try {
    if (!opts.skipDelay) {
      const jitterMs = 3000 + Math.floor(Math.random() * 4001); // 3–7s
      await new Promise<void>((resolve) => setTimeout(resolve, jitterMs));
    }
    return await fn();
  } finally {
    const next = webSearchWaiters.shift();
    if (next) next();
    else activeWebSearches--;
  }
}

function buildDiscoveryCacheKey(companyName: string, city?: string | null): string {
  const raw = `${normalizeAscii(companyName)}|${normalizeAscii(city)}`;
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function putDiscoveryCache(key: string, result: InstagramDiscoveryResult): void {
  if (discoveryCache.size >= DISCOVERY_CACHE_MAX_ENTRIES) {
    const oldest = discoveryCache.keys().next().value;
    if (oldest) discoveryCache.delete(oldest);
  }
  discoveryCache.set(key, { result, ts: Date.now() });
}

/**
 * Executa o pipeline em 5 camadas com early-exit para descobrir `@instagram` gratuitamente (R$ 0).
 */
export async function discoverInstagramForLead(
  params: DiscoverInstagramParams,
): Promise<InstagramDiscoveryResult> {
  const companyName = String(params.companyName || "").trim();
  if (!companyName) {
    return {
      found: false,
      handle: null,
      profileUrl: null,
      confidence: 0,
      source: null,
      reason: "missing_company_name",
    };
  }

  const companyKey = `${normalizeAscii(companyName)}|${normalizeAscii(params.city)}`;
  const cacheKey = buildDiscoveryCacheKey(companyName, params.city);
  const useCache = !params.skipCache && !params.fetchImpl && !params.webSearchImpl;

  if (useCache) {
    const cached = discoveryCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < DISCOVERY_CACHE_TTL_MS) {
      return cached.result;
    }
  }

  const finalize = (res: InstagramDiscoveryResult): InstagramDiscoveryResult => {
    if (useCache) putDiscoveryCache(cacheKey, res);
    return res;
  };

  let bestCandidate: InstagramDiscoveryResult = {
    found: false,
    handle: null,
    profileUrl: null,
    confidence: 0,
    source: null,
    reason: "not_found",
  };

  const considerCandidate = (candidate: {
    handle: string;
    profileUrl: string;
    source: InstagramDiscoverySource;
    title?: string | null;
    snippet?: string | null;
    bio?: string | null;
    extractedPhones?: string[];
  }): InstagramDiscoveryResult | null => {
    const occurrences = recordHandleOccurrence(candidate.handle, companyKey);
    const confidence = computeInstagramMatchConfidence({
      handle: candidate.handle,
      companyName,
      source: candidate.source,
      city: params.city,
      state: params.state,
      phone: params.phone,
      category: params.category,
      title: candidate.title,
      snippet: candidate.snippet,
      bio: candidate.bio,
      extractedPhones: candidate.extractedPhones,
      handleOccurrences: occurrences,
    });

    const evaluated: InstagramDiscoveryResult =
      confidence >= 50
        ? {
            found: true,
            handle: candidate.handle,
            profileUrl: candidate.profileUrl,
            confidence,
            source: candidate.source,
            reason: confidence >= 75 ? "auto_confirmed" : "needs_review",
          }
        : {
            found: false,
            handle: null,
            profileUrl: null,
            confidence,
            source: null,
            reason: "below_confidence_threshold",
          };

    if (confidence > bestCandidate.confidence || (evaluated.found && !bestCandidate.found)) {
      bestCandidate = evaluated;
    }

    return confidence >= 75 ? evaluated : null;
  };

  // --- Camada 1: Links do Google Maps / GBP (ou website já apontando direto para instagram.com) ---
  const directLinks = [
    ...(params.mapsInstagramLinks || []),
    ...(params.website && /instagram\.com/i.test(params.website) ? [params.website] : []),
  ];
  for (const link of directLinks) {
    const normalized = normalizeInstagramTarget(link);
    if (!normalized.ok) continue;
    const confirmed = considerCandidate({
      handle: normalized.handle,
      profileUrl: normalized.profileUrl,
      source: "maps",
    });
    if (confirmed) return finalize(confirmed);
  }
  if (bestCandidate.found && bestCandidate.source === "maps") {
    return finalize(bestCandidate);
  }

  // --- Camada 2: Agregadores de link (`linktr.ee`, `bio.site`, `beacons.ai`, etc.) ---
  const cleanWebsite = String(params.website || "").trim();
  if (cleanWebsite && isAggregatorUrl(cleanWebsite)) {
    const agg = await extractInstagramFromAggregatorUrl(cleanWebsite, {
      fetchImpl: params.fetchImpl,
    });
    if (agg.handle && agg.profileUrl) {
      const confirmed = considerCandidate({
        handle: agg.handle,
        profileUrl: agg.profileUrl,
        source: "aggregator",
        extractedPhones: agg.whatsappPhones,
      });
      if (confirmed) return finalize(confirmed);
    }
    if (bestCandidate.found && bestCandidate.source === "aggregator") {
      return finalize(bestCandidate);
    }
  }

  // --- Camada 3: Site próprio (JSON-LD `sameAs` + links `<a href>`) ---
  if (cleanWebsite && !isAggregatorUrl(cleanWebsite) && !/instagram\.com/i.test(cleanWebsite)) {
    const html = await safeFetchTextBounded(cleanWebsite, {
      fetchImpl: params.fetchImpl,
      timeoutMs: 6500,
    });
    if (html) {
      const targets = extractInstagramTargetsFromHtml(html);
      const sitePhones = extractWhatsAppPhonesFromHtml(html);
      for (const target of targets.slice(0, 3)) {
        const confirmed = considerCandidate({
          handle: target.handle,
          profileUrl: target.profileUrl,
          source: "site",
          extractedPhones: sitePhones,
        });
        if (confirmed) return finalize(confirmed);
      }
    }
    if (bestCandidate.found && bestCandidate.source === "site") {
      return finalize(bestCandidate);
    }
  }

  // --- Camada 4: Busca web gratuita (Brave Free -> DDG -> Bing, máx. 2 queries/lead) ---
  if (params.enableWebSearch !== false) {
    const searchFn = params.webSearchImpl || webSearch;
    const skipDelay =
      params.skipDelay === true ||
      Boolean(params.webSearchImpl) ||
      process.env.NODE_ENV === "test";

    const shortName = cleanShortCompanyName(companyName, params.city) || companyName;
    const cleanCity = String(params.city || "").trim();
    const ddd = extractBrDdd(params.phone);

    const queries: string[] = [];
    if (cleanCity) {
      queries.push(`"${shortName}" "${cleanCity}" site:instagram.com`);
    } else {
      queries.push(`"${shortName}" site:instagram.com`);
    }
    const secondaryAnchor = ddd ? `${ddd}` : cleanCity || String(params.state || "").trim();
    if (secondaryAnchor) {
      queries.push(`"${shortName}" "${secondaryAnchor}" instagram`);
    }

    for (const query of queries.slice(0, 2)) {
      const results = await runWithWebSearchSemaphore(
        () => searchFn(query, 6).catch(() => [] as SearchResult[]),
        { skipDelay },
      );

      for (const item of results) {
        if (!item?.url || !/instagram\.com/i.test(item.url)) continue;
        const normalized = normalizeInstagramTarget(item.url);
        if (!normalized.ok) continue;

        const confirmed = considerCandidate({
          handle: normalized.handle,
          profileUrl: normalized.profileUrl,
          source: "web",
          title: item.title,
          snippet: item.snippet,
        });
        if (confirmed) return finalize(confirmed);
      }

      // Se a 1ª query já encontrou um candidato revisável (>= 50), evita gasto desnecessário na 2ª query
      if (bestCandidate.found) break;
    }
  }

  return finalize(bestCandidate);
}
