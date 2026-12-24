import fs from "fs";
import os from "os";
import path from "path";
import crypto from "node:crypto";
import net from "node:net";
import JSZip from "jszip";
import { isPrivateOrLocalHost } from "@/lib/url-guard";
import {
  collectRecentInstagramPostsForKit,
  INSTAGRAM_RECENT_MAX_AGE_DAYS,
  INSTAGRAM_RECENT_MAX_POSTS,
  isTimestampWithinMaxAge,
  type CollectRecentInstagramPostsOptions,
  type CollectRecentInstagramPostsResult,
  type InstagramRecentPost,
  type InstagramRecentPostsSourceLayer,
} from "@/lib/instagram-recent-posts";

export type { InstagramRecentPost, InstagramRecentPostsSourceLayer };

export interface MapsKitReview {
  autor?: string;
  nota?: string | number;
  data?: string;
  texto?: string;
  fotoAutor?: string;
  fotos?: string[];
  respostaDono?: string;
  util?: number;
}

export interface MapsKitAddressComponents {
  rua?: string;
  numero?: string;
  bairro?: string;
  cidade?: string;
  estado?: string;
  cep?: string;
  pais?: string;
}

export interface ScrapedMapsKitData {
  name?: string;
  categories?: string;
  additionalCategories?: string[];
  averageRating?: string;
  reviewCount?: string;
  distribuicaoEstrelas?: Record<string, number>;
  fullAddress?: string;
  addressComponents?: MapsKitAddressComponents;
  cep?: string;
  plusCode?: string;
  lat?: string;
  lng?: string;
  placeId?: string;
  mapsUrl?: string;
  phone?: string;
  website?: string;
  instagram?: string;
  facebook?: string;
  redesAdicionais?: Record<string, string>;
  menuUrl?: string;
  reservaUrl?: string;
  priceRange?: string;
  openNow?: string;
  businessStatus?: string;
  claimed?: boolean;
  ownerName?: string;
  yearEstablished?: string;
  totalPhotoCount?: number | null;
  openingHours?: Record<string, string>;
  popularTimes?: Record<string, unknown>;
  about?: string;
  descricao?: string;
  services?: string[];
  subcategorias?: string[];
  pessoasProcuramPor?: string[];
  attributes?: string[];
  attributeSections?: Record<string, string[]>;
  reviewTopics?: Record<string, string>;
  featuredReviews?: string[];
  reviews?: MapsKitReview[];
  photos?: string[];
  instagramAvatarUrl?: string;
  instagramPostImageUrls?: string[];
  instagramRecentPosts?: InstagramRecentPost[];
  instagramPostsSourceLayer?: InstagramRecentPostsSourceLayer;
  instagramVisualStyleHints?: string[];
  whatsappProfilePicUrl?: string;
}

export type PhotoOrigin =
  | "google_maps"
  | "instagram_avatar"
  | "instagram_post"
  | "whatsapp_profile";

export type PhotoCategory =
  | "logo_perfil"
  | "fachada_ambiente"
  | "produto_servico"
  | "equipe_atendimento"
  | "geral";

export interface PhotoCatalogEntry {
  index: number;
  fileName: string;
  relativePath: string;
  origin: PhotoOrigin;
  category: PhotoCategory;
  width: number | null;
  height: number | null;
  aspectRatio: string | null;
  aspectRatioNumber: number | null;
  orientation: "landscape" | "portrait" | "square" | "unknown";
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  originalUrl: string;
  resolvedUrl: string;
  optimized: boolean;
  caption?: string;
  publishedAt?: string;
  permalink?: string;
  /** Verdadeiro quando a análise de pixels detecta print de celular (barra iPhone/status) ou tarjas pretas/brancas. */
  isScreenshotOrLetterboxed?: boolean;
  /** Verdadeiro quando a foto deve ser evitada no hero (ex.: print ou tarjas). */
  excludeFromHero?: boolean;
  /** Alerta curto sobre problema visual detectado automaticamente antes da galeria. */
  qualityWarning?: string;
}

export interface PhotosCatalogInstagramContext {
  handle?: string;
  sourceLayer?: InstagramRecentPostsSourceLayer;
  recentPostsCount: number;
  visualStyleHints: string[];
  captions: Array<{
    fileName: string;
    caption: string;
    timestamp: string;
    permalink: string | null;
  }>;
}

export interface PhotosCatalogDocument {
  version: number;
  generatedAt: string;
  leadName: string;
  totalPhotos: number;
  sourcesSummary: Record<PhotoOrigin, number>;
  photos: PhotoCatalogEntry[];
  instagramContext?: PhotosCatalogInstagramContext;
}

export interface ContactSheetInfo {
  fileName: string;
  relativePath: string;
  sheetIndex: number;
  columns: number;
  rows: number;
  photoCount: number;
  photoFiles: string[];
  width: number;
  height: number;
  mimeType: string;
  sizeBytes: number;
  data: Buffer;
}

export interface EnrichedLeadKitData {
  id: string | number;
  nomeNegocio: string;
  ramoNegocio: string;
  categoriasAdicionais: string[];
  telefone: string;
  remoteJid: string;
  email: string;
  endereco: string;
  addressComponents: MapsKitAddressComponents;
  cep: string;
  plusCode: string;
  lat: string;
  lng: string;
  placeId: string;
  mapsUrl: string;
  mapsQuery?: string;
  website: string;
  instagram: string;
  facebook: string;
  redesAdicionais: Record<string, string>;
  menuUrl: string;
  reservaUrl: string;
  avaliacao: string;
  totalAvaliacoes: string;
  distribuicaoEstrelas: Record<string, number>;
  faixaPreco: string;
  abertoAgora: string;
  statusOperacional: string;
  fichaReivindicada: boolean | null;
  proprietario: string;
  anoFundacao: string;
  horariosFuncionamento: Record<string, string>;
  horariosPico: Record<string, unknown>;
  sobre: string;
  descricao: string;
  servicos: string[];
  subcategorias: string[];
  pessoasProcuramPor: string[];
  atributos: string[];
  atributosPorSecao: Record<string, string[]>;
  topicosAvaliacoes: Record<string, string>;
  avaliacoesDestaque: string[];
  avaliacoesDetalhes: MapsKitReview[];
  fotosUrls: string[];
  totalFotosDeclarado: number | null;
  resumoIa: string;
  justificativaIa: string;
  briefingIa: string;
  doresIa: string[];
  abordagemIa: string;
  observacoesCrm: string;
  profilePicUrl: string;
  photoOriginByUrl?: Record<string, PhotoOrigin>;
  instagramRecentPosts?: InstagramRecentPost[];
  instagramCaptionsSummary?: string[];
  instagramVisualStyle?: string[];
  instagramSourceLayer?: InstagramRecentPostsSourceLayer;
  instagramCaptionByUrl?: Record<string, string>;
}

export interface DownloadedPhotoInfo {
  fileName: string;
  originalUrl: string;
  resolvedUrl: string;
  mimeType: string;
  sizeBytes: number;
  data: Buffer;
  sha256?: string;
  origin?: PhotoOrigin;
  category?: PhotoCategory;
  width?: number | null;
  height?: number | null;
  aspectRatio?: string | null;
  aspectRatioNumber?: number | null;
  orientation?: "landscape" | "portrait" | "square" | "unknown";
  optimized?: boolean;
  isScreenshotOrLetterboxed?: boolean;
  excludeFromHero?: boolean;
  qualityWarning?: string;
}

export interface BuildLeadMapsKitResult {
  buffer: Buffer;
  fileName: string;
  photoCount: number;
  txtContent: string;
  enrichedData: EnrichedLeadKitData;
  dbPatch: Record<string, unknown>;
  catalog?: PhotosCatalogDocument;
  contactSheets?: ContactSheetInfo[];
}

/**
 * Identifica se uma URL de imagem do Google pertence a uma foto real do estabelecimento
 * (excluindo avatares de perfis de avaliadores `/a/` ou `/a-/`, ícones estáticos minúsculos, etc.).
 */
export function isGooglePlacePhotoUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  const normalized = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  if (!/^https?:\/\//i.test(normalized)) return false;

  const lower = normalized.toLowerCase();
  const isGoogleHost =
    lower.includes("googleusercontent.com") ||
    lower.includes("ggpht.com") ||
    lower.includes("googleapis.com/v1/thumbnail");
  if (!isGoogleHost) return false;

  // Exclui avatares de contas de usuários do Google (reviews/perfis)
  if (/googleusercontent\.com\/a-?\//i.test(lower)) return false;
  if (/ggpht\.com\/a-?\//i.test(lower)) return false;

  // Exclui ícones estáticos ou tiles de mapa vetorial
  if (lower.includes("/vt/") || lower.includes("maps.gstatic.com")) return false;

  // Exclui miniaturas quadradas de avatar explícitas (ex: =s32-c, =s40-c, =w36-h36)
  if (/=[sw](?:16|20|24|28|32|36|40|44|48|50|60|64)(?:-h\d+)?(?:-p)?-c\b/i.test(lower)) {
    return false;
  }

  return true;
}

/**
 * Chave canônica da foto (sem sufixos de redimensionamento `=w...` ou `=s...` no pathname)
 * para deduplicar a mesma imagem capturada em resoluções diferentes, SEM mutilar a URL original.
 */
export function getGooglePhotoBaseKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const normalized = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(normalized);
    const hostLower = parsed.hostname.toLowerCase();
    if (hostLower.includes("googleusercontent.com") || hostLower.includes("ggpht.com")) {
      const pathWithoutSize = parsed.pathname.split("=")[0];
      return `${parsed.origin}${pathWithoutSize}`;
    }
    parsed.searchParams.delete("w");
    parsed.searchParams.delete("h");
    return parsed.toString();
  } catch {
    if (normalized.includes("googleusercontent.com") || normalized.includes("ggpht.com")) {
      return normalized.split("?")[0].split("=")[0];
    }
    return normalized;
  }
}

/**
 * Indica se uma URL do Google Photos / Maps possui parâmetros de assinatura/redimensionamento
 * (ex.: `=w...`, `=s...` ou query string) — útil para preferir a versão intacta sobre uma podada.
 */
function hasSignedOrSizedGoogleParams(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed.startsWith("//") ? `https:${trimmed}` : trimmed);
    return parsed.pathname.includes("=") || Boolean(parsed.search);
  } catch {
    return trimmed.includes("=") || trimmed.includes("?");
  }
}

/**
 * Gera URLs candidatas em alta resolução para uma foto do Google Maps,
 * preservando URLs assinadas (`/gps-cs-s/` ou com query string) para nunca
 * quebrar o download com HTTP 400/403.
 */
export function toHighResGooglePhotoUrls(rawUrl: string): string[] {
  const rawTrimmed = rawUrl.trim();
  if (!rawTrimmed) return [];
  const trimmed = rawTrimmed.startsWith("//") ? `https:${rawTrimmed}` : rawTrimmed;

  if (trimmed.includes("googleusercontent.com") || trimmed.includes("ggpht.com")) {
    let basePathUrl = trimmed.split("?")[0].split("=")[0];
    let search = "";
    let isSignedGpsUrl = /\/gps-cs-s\//i.test(trimmed);
    let hasQuery = false;
    let hasInlineSizeParam = false;
    let declaredMaxDim = 0;
    let hasExtraSignedFlags = false;

    try {
      const parsed = new URL(trimmed);
      const eqIdx = parsed.pathname.indexOf("=");
      const pathWithoutSize = eqIdx >= 0 ? parsed.pathname.slice(0, eqIdx) : parsed.pathname;
      const sizeSuffix = eqIdx >= 0 ? parsed.pathname.slice(eqIdx + 1) : "";
      basePathUrl = `${parsed.origin}${pathWithoutSize}`;
      search = parsed.search;
      hasQuery = Boolean(search);
      isSignedGpsUrl = /\/gps-cs-s\//i.test(pathWithoutSize);
      hasInlineSizeParam = eqIdx >= 0;
      if (sizeSuffix) {
        const dims = Array.from(sizeSuffix.matchAll(/(?:^|-)([whs])(\d{2,5})(?=-|$)/gi)).map((m) => Number(m[2]));
        if (dims.length > 0) declaredMaxDim = Math.max(...dims);
        hasExtraSignedFlags = /(?:^|-)(?:rp|mo|br\d+|pd|rj)(?=-|$)/i.test(sizeSuffix);
      }
    } catch {
      hasInlineSizeParam = trimmed.includes("=");
    }

    const withSearch = (suffix: string) => `${basePathUrl}${suffix}${search}`;

    if (isSignedGpsUrl) {
      // URLs `/gps-cs-s/` são assinadas pelo Google Maps e frequentemente rejeitam
      // reescritas arbitrárias com HTTP 400/403 (principalmente quando têm query ou flags).
      // Mantemos a URL assinada intacta antes (quando já é alta/assinada por query/flags)
      // ou imediatamente ao lado dos candidatos high-res.
      const keepOriginalFirst = hasQuery || declaredMaxDim >= 800 || hasExtraSignedFlags;
      const candidates = keepOriginalFirst
        ? [
            trimmed,
            withSearch("=w1600-h1200-k-no"),
            withSearch("=s1600-k-no"),
            withSearch("=w1200-h900-k-no"),
            withSearch("=s1200"),
            withSearch("=w800-h600-k-no"),
            withSearch("=s1024"),
            withSearch(""),
          ]
        : [
            withSearch("=w1600-h1200-k-no"),
            withSearch("=s1600-k-no"),
            ...(hasInlineSizeParam || hasQuery ? [trimmed] : []),
            withSearch("=w1200-h900-k-no"),
            withSearch("=s1200"),
            withSearch("=w800-h600-k-no"),
            withSearch("=s1024"),
            withSearch(""),
          ];
      return Array.from(new Set(candidates));
    }

    const candidates = [
      withSearch("=w1600-h1200-k-no"),
      withSearch("=s1600-k-no"),
      withSearch("=w1200-h900-k-no"),
      withSearch("=s1200"),
      withSearch("=w800-h600-k-no"),
      ...(hasInlineSizeParam || hasQuery ? [trimmed] : []),
      withSearch("=s1024"),
      withSearch(""),
    ];
    return Array.from(new Set(candidates));
  }

  if (trimmed.includes("streetviewpixels-pa.googleapis.com")) {
    const hiRes = trimmed
      .replace(/([?&])w=\d+/i, "$1w=1600")
      .replace(/([?&])h=\d+/i, "$1h=1200");
    return Array.from(new Set([hiRes, trimmed]));
  }

  return [trimmed];
}

export function slugifyFileName(input: string): string {
  const clean = (input || "estabelecimento")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return clean || "estabelecimento";
}

function asNonEmptyString(val: unknown): string {
  if (typeof val === "string") return val.trim();
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  return "";
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0);
}

function asStringRecord(val: unknown): Record<string, string> {
  if (!val || typeof val !== "object" || Array.isArray(val)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    const str = asNonEmptyString(v);
    if (k.trim() && str) out[k.trim()] = str;
  }
  return out;
}

export const MISSING_OPENING_HOURS_WARNING =
  "Horário de funcionamento: NÃO informado no Google Maps — NÃO invente dias ou horários.";

const BR_STATE_UFS = new Set([
  "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO",
  "MA", "MT", "MS", "MG", "PA", "PB", "PR", "PE", "PI",
  "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO",
]);

const BR_STATE_UF_PATTERN =
  "AC|AL|AP|AM|BA|CE|DF|ES|GO|MA|MT|MS|MG|PA|PB|PR|PE|PI|RJ|RN|RS|RO|RR|SC|SP|SE|TO";

function stripPuaAndControlChars(raw: string): string {
  return raw
    .replace(/[\uE000-\uF8FF]/g, "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
}

function normalizeFoldedText(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .trim();
}

/**
 * Remove glifos PUA do Google Maps e bullets crus do scraper (`·`, `•`, `-`, `–`, `—`)
 * do início/meio/fim de endereços antes de gravar no briefing e PRODUCT.md.
 */
export function sanitizeMapsAddress(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  let cleaned = stripPuaAndControlChars(raw)
    .replace(/[\r\n]+/g, ", ")
    .replace(/^Endere[çc]o\s*:\s*/i, "");
  cleaned = cleaned.replace(/^\s*(?:[·•‧∙●▪▫\-–—,:;|]\s*)+/, "");
  cleaned = cleaned.replace(/\s*[·•‧∙●▪▫]+\s*/g, ", ");
  cleaned = cleaned.replace(/\s*,\s*,+/g, ", ");
  cleaned = cleaned.replace(/(?:\s*[,;:|·•\-–—]+\s*)+$/, "");
  return cleaned.replace(/\s+/g, " ").trim();
}

function normalizeUfCode(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = stripPuaAndControlChars(raw).trim().toUpperCase();
  return BR_STATE_UFS.has(trimmed) ? trimmed : undefined;
}

function sanitizeCityName(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = sanitizeMapsAddress(raw)
    .replace(/\b\d{5}-?\d{3}\b/g, "")
    .replace(/,?\s*Brasil\s*$/i, "")
    .replace(/\s*[-/,]\s*$/, "")
    .trim();
  if (cleaned.length < 2 || cleaned.length > 60) return undefined;
  if (/^(?:av\.?|avenida|rua|r\.?|rod\.?|rodovia|trav\.?|travessa|estr\.?|estrada|al\.?|alameda|lote|quadra|sala|loja|n[°ºo]?\.?)\b/i.test(cleaned)) {
    return undefined;
  }
  if (/^\d+$/.test(cleaned)) return undefined;
  return cleaned;
}

/**
 * Extrai cidade e UF brasileiras de textos de endereço, Plus Code (`987H+2W Serrinha, BA`),
 * região (`Serrinha - BA`) ou URL do Google Maps.
 */
export function extractCityStateFromText(
  raw: string | null | undefined
): { cidade?: string; estado?: string } {
  if (typeof raw !== "string" || !raw.trim()) return {};
  const cleaned = sanitizeMapsAddress(raw)
    .replace(/\b\d{5}-?\d{3}\b/g, " ")
    .replace(/,?\s*Brasil\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return {};

  // Plus Code do Google Maps: ex. "987H+2W Serrinha - BA" ou "987H+2W Vitória da Conquista, BA"
  const plusCodeMatch = cleaned.match(
    new RegExp(
      `^[23456789CFGHJMPQRVWX]{4,8}\\+[23456789CFGHJMPQRVWX]{2,3}\\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ\\s'.-]{1,48}?)(?:\\s*[-/,]\\s*(${BR_STATE_UF_PATTERN}))\\b`,
      "i"
    )
  );
  if (plusCodeMatch) {
    const cidade = sanitizeCityName(plusCodeMatch[1]);
    const estado = normalizeUfCode(plusCodeMatch[2]);
    if (cidade || estado) return { cidade, estado };
  }

  // Padrão completo: "..., Cidade - UF" ou "Cidade, UF" ou "Cidade/UF"
  const cityUfRe = new RegExp(
    `(?:^|[,;]|\\s-\\s)\\s*([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ\\s'.]{1,48}?)\\s*(?:-|/|,)\\s*(${BR_STATE_UF_PATTERN})(?:\\b|$)`,
    "g"
  );
  let lastMatch: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = cityUfRe.exec(cleaned)) !== null) {
    lastMatch = m;
  }
  if (lastMatch) {
    const rawCity = lastMatch[1].replace(/^.*,\s*/, "").trim();
    const cidade = sanitizeCityName(rawCity);
    const estado = normalizeUfCode(lastMatch[2]);
    if (cidade || estado) return { cidade, estado };
  }

  return {};
}

function extractCityStateFromMapsUrl(rawUrl: string | null | undefined): { cidade?: string; estado?: string } {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return {};
  try {
    const decoded = decodeURIComponent(rawUrl.replace(/\+/g, " "));
    const placeMatch = decoded.match(/\/maps\/(?:place|search)\/([^/@?]+)/i);
    if (placeMatch?.[1]) {
      return extractCityStateFromText(placeMatch[1]);
    }
    const parsed = new URL(rawUrl);
    const q = parsed.searchParams.get("q") || parsed.searchParams.get("query");
    if (q) return extractCityStateFromText(q);
  } catch {
    // URL inválida — ignora
  }
  return {};
}

function textContainsCity(text: string, cidade: string): boolean {
  const foldedText = normalizeFoldedText(text);
  const foldedCity = normalizeFoldedText(cidade);
  if (!foldedText || !foldedCity) return false;
  return foldedText.includes(foldedCity);
}

function textContainsStateUf(text: string, estado: string): boolean {
  const uf = normalizeUfCode(estado);
  if (!uf) return false;
  return new RegExp(`(?:^|[\\s,\\-/])${uf}(?:$|[\\s,\\-/.])`).test(text.toUpperCase());
}

/**
 * Monta um endereço completo limpo (sem bullets crus), garantindo que cidade e UF
 * sejam anexados quando disponíveis nos componentes ou no lead.
 */
export function buildCleanFullAddress(
  rawEndereco: string | null | undefined,
  components?: MapsKitAddressComponents
): string {
  let base = sanitizeMapsAddress(rawEndereco);
  const rua = sanitizeMapsAddress(components?.rua);
  const numero = sanitizeMapsAddress(components?.numero);
  const bairro = sanitizeMapsAddress(components?.bairro);
  const cidade = sanitizeCityName(components?.cidade);
  const estado = normalizeUfCode(components?.estado);
  const cep = sanitizeMapsAddress(components?.cep);

  if (!base) {
    const street = [rua, numero].filter(Boolean).join(", ");
    const streetAndNeighborhood = [street, bairro].filter(Boolean).join(" - ");
    const cityUf = [cidade, estado].filter(Boolean).join(" - ");
    base = [streetAndNeighborhood, cityUf, cep].filter(Boolean).join(", ");
    return sanitizeMapsAddress(base);
  }

  const hasCity = cidade ? textContainsCity(base, cidade) : false;
  const hasState = estado ? textContainsStateUf(base, estado) : false;

  if (cidade && estado) {
    if (!hasCity && !hasState) {
      base = `${base}, ${cidade} - ${estado}`;
    } else if (hasCity && !hasState) {
      base = `${base} - ${estado}`;
    } else if (!hasCity && hasState) {
      base = `${base}, ${cidade}`;
    }
  } else if (cidade && !hasCity) {
    base = `${base}, ${cidade}`;
  } else if (estado && !hasState) {
    base = `${base} - ${estado}`;
  }

  return sanitizeMapsAddress(base);
}

/**
 * Monta a query limpa para links/iframe do Google Maps, garantindo cidade/estado
 * (e aproveitando bairro + CEP quando cidade/estado não estiverem preenchidos)
 * para evitar que o mapa abra metade do Brasil com múltiplos pins ambíguos.
 */
export function buildCleanMapsQuery(opts: {
  nomeNegocio?: string | null;
  endereco?: string | null;
  addressComponents?: MapsKitAddressComponents;
  regiao?: string | null;
  cep?: string | null;
}): string {
  const nome = sanitizeMapsAddress(opts.nomeNegocio);
  const regiaoExtracted = extractCityStateFromText(opts.regiao);
  const resolvedCidade = sanitizeCityName(opts.addressComponents?.cidade) || regiaoExtracted.cidade;
  const resolvedEstado = normalizeUfCode(opts.addressComponents?.estado) || regiaoExtracted.estado;
  const resolvedBairro = sanitizeMapsAddress(opts.addressComponents?.bairro);
  const resolvedCep = sanitizeMapsAddress(opts.addressComponents?.cep || opts.cep);

  const mergedComponents: MapsKitAddressComponents = {
    ...opts.addressComponents,
    cidade: resolvedCidade,
    estado: resolvedEstado,
    bairro: resolvedBairro || undefined,
    cep: resolvedCep || undefined,
  };
  const enderecoCompleto = buildCleanFullAddress(opts.endereco, mergedComponents);

  const parts: string[] = [];
  if (nome) parts.push(nome);
  if (enderecoCompleto) {
    if (!nome || !normalizeFoldedText(enderecoCompleto).includes(normalizeFoldedText(nome))) {
      parts.push(enderecoCompleto);
    } else {
      parts[0] = enderecoCompleto;
    }
  } else {
    const cityUf = [resolvedCidade, resolvedEstado].filter(Boolean).join(" - ");
    if (cityUf) parts.push(cityUf);
  }

  let query = parts.join(", ").replace(/\s+/g, " ").trim();

  // Quando cidade ou estado estiverem ausentes, ancora a query com bairro e CEP para cravar a rua exata no Maps
  const missingCityOrState = !resolvedCidade || !resolvedEstado;
  if (missingCityOrState) {
    if (resolvedBairro && !textContainsCity(query, resolvedBairro)) {
      query = query ? `${query}, ${resolvedBairro}` : resolvedBairro;
    }
    const cleanCepDigits = resolvedCep.replace(/\D/g, "");
    const queryDigits = query.replace(/\D/g, "");
    if (cleanCepDigits.length === 8 && !queryDigits.includes(cleanCepDigits)) {
      const formattedCep = `${cleanCepDigits.slice(0, 5)}-${cleanCepDigits.slice(5)}`;
      query = query ? `${query}, ${formattedCep}` : formattedCep;
    }
  }

  return query.replace(/\s+/g, " ").trim();
}

/**
 * Formata telefone brasileiro para exibição legível no briefing/site:
 * `(DD) 9XXXX-XXXX` (celular) ou `(DD) XXXX-XXXX` (fixo).
 * Mantém números crus apenas para `wa.me/55...` e `tel:+55...`.
 */
export function formatBrazilianPhoneDisplay(
  rawPhone: string | null | undefined,
  remoteJid?: string | null
): string {
  const cleanedRaw = typeof rawPhone === "string" ? stripPuaAndControlChars(rawPhone).trim() : "";
  const fromPhone = cleanedRaw.replace(/\D/g, "");
  const fromJid = typeof remoteJid === "string" ? remoteJid.replace(/@.*$/, "").replace(/\D/g, "") : "";
  let digits = fromPhone.length >= 10 ? fromPhone : fromJid;
  if (!digits) return cleanedRaw;

  // Remove DDI 55 quando houver 12 ou 13 dígitos (55 + DD + 8/9 dígitos)
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith("55")) {
    digits = digits.slice(2);
  }
  // Remove zero de tronco nacional (ex: 011999998888 -> 11999998888)
  if ((digits.length === 11 || digits.length === 12) && digits.startsWith("0") && !/^0[38]00/.test(digits)) {
    digits = digits.slice(1);
  }

  if (/^0[38]00\d{7}$/.test(digits)) {
    return `${digits.slice(0, 4)} ${digits.slice(4, 7)} ${digits.slice(7)}`;
  }
  if (digits.length === 11) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  }

  return cleanedRaw || digits;
}

const VALID_WEEKDAY_KEY_RE =
  /^(?:seg(?:unda)?|ter(?:[çc]a)?|qua(?:rta)?|qui(?:nta)?|sex(?:ta)?|s[áa]b(?:ado)?|dom(?:ingo)?|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|feriado(?:s)?)(?:-feira)?$/i;

const VALID_TIME_VALUE_RE =
  /(?:\b\d{1,2}\s*(?::\s*\d{2}|h(?:\s*\d{2})?|am|pm)\b|\b24\s*(?:horas|hours|h)\b)/i;

const VALID_CLOSED_OR_APPOINTMENT_RE =
  /\b(?:fechado|closed|atendimento\s+24\s*h(?:oras)?|aberto\s+24\s*h(?:oras)?|sob\s+(?:consulta|agendamento)|com\s+hora\s+marcada)\b/i;

const WEEKDAY_IN_TEXT_RE =
  /\b(?:seg(?:unda)?|ter(?:[çc]a)?|qua(?:rta)?|qui(?:nta)?|sex(?:ta)?|s[áa]b(?:ado)?|dom(?:ingo)?|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;

/**
 * Higieniza `opening_hours`: descarta glifos corrompidos do scraper (ex.: `""`,
 * ícones PUA `\uE000-\uF8FF`, strings sem dígito/dia real ou apenas ruído de UI).
 */
export function sanitizeOpeningHours(
  rawHours: Record<string, string> | null | undefined
): Record<string, string> {
  if (!rawHours || typeof rawHours !== "object" || Array.isArray(rawHours)) return {};
  const cleanedEntries: Array<[string, string]> = [];

  for (const [rawKey, rawVal] of Object.entries(rawHours)) {
    if (typeof rawVal !== "string") continue;
    const key = stripPuaAndControlChars(rawKey)
      .replace(/^\s*[·•\-–—:]+\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    const val = stripPuaAndControlChars(rawVal)
      .replace(/^\s*[·•\-–—:]+\s*/, "")
      .replace(/\s+/g, " ")
      .trim();

    if (!key || !val) continue;
    // Rejeita strings que não tenham nenhuma letra ou dígito real
    if (!/[A-Za-zÀ-ÿ0-9]/.test(val)) continue;

    const isRawKey = key.toLowerCase() === "raw";
    const isWeekdayKey = VALID_WEEKDAY_KEY_RE.test(key);
    const hasTimeDigits = VALID_TIME_VALUE_RE.test(val);
    const hasClosedOrAppt = VALID_CLOSED_OR_APPOINTMENT_RE.test(val);
    const hasWeekdayInVal = WEEKDAY_IN_TEXT_RE.test(val);

    if (isRawKey) {
      // Campo `raw` só vale se contiver horário numérico real (ex.: "Seg a Sex 08:00–18:00" ou "08:00 às 18:00")
      if (!hasTimeDigits) continue;
      cleanedEntries.push(["raw", val]);
      continue;
    }

    if (isWeekdayKey) {
      if (!hasTimeDigits && !hasClosedOrAppt) continue;
      cleanedEntries.push([key, val]);
      continue;
    }

    // Outras chaves só passam se tiverem dia da semana na chave/valor E horário real
    if ((WEEKDAY_IN_TEXT_RE.test(key) || hasWeekdayInVal) && (hasTimeDigits || hasClosedOrAppt)) {
      cleanedEntries.push([key, val]);
    }
  }

  const result: Record<string, string> = {};
  for (const [k, v] of cleanedEntries) {
    result[k] = v;
  }
  if (Object.keys(result).length > 1 && "raw" in result) {
    delete result.raw;
  }
  return result;
}

/**
 * Extrai a nota numérica (1..5) de uma avaliação do Google Maps.
 */
export function parseReviewRatingNumber(nota: string | number | undefined): number | null {
  if (typeof nota === "number") {
    return Number.isFinite(nota) && nota >= 1 && nota <= 5 ? nota : null;
  }
  if (typeof nota !== "string") return null;
  const cleaned = stripPuaAndControlChars(nota).trim().replace(",", ".");
  const m = cleaned.match(/\b([1-5](?:\.\d+)?)\b/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 1 && n <= 5 ? n : null;
}

const POSITIVE_NEGATION_RE =
  /\b(?:n[ãa]o\s+tenho\s+(?:nada\s+)?(?:do\s+que|a)\s+reclamar|nada\s+a\s+reclamar|sem\s+reclama[çc][õo]es?|zero\s+reclama[çc][õo]es?|sem\s+problemas?|sem\s+demora|n[ãa]o\s+demor(?:a|ou)|nunca\s+tive\s+problemas?|nunca\s+me\s+decepcion(?:ou|aram))\b/gi;

const NEGATIVE_COMPLAINT_PATTERNS: readonly RegExp[] = [
  /\b(?:p[ée]ssim[oa]s?|horr[íi]vel|horr[íi]veis|terr[íi]vel|lixo|vergonha|descaso|desrespeito|desrespeitos[oa]|mal\s+educad[oa]|grosseir[oa]|grosseria|arrogante)\b/i,
  /\b(?:n[ãa]o\s+recomend[oa]|nunca\s+mais|jamais\s+volt|fuja[m]?|evite[m]?|cilada|golpe|engan[ao]|enganos[oa]|fraude|estelionato|procon)\b/i,
  /\b(?:atendimento\s+(?:ruim|p[ée]ssimo|horr[íi]vel|terr[íi]vel|lixo|demorado|deixou\s+a\s+desejar)|mau\s+atendimento)\b/i,
  /\b(?:deu\s+trabalho|muito\s+trabalho\s+para|demorou\s+muito|demora\s+absurda|atraso\s+absurdo|n[ãa]o\s+responde(?:m|u|ram)?|pararam\s+de\s+responder|sumi(?:u|ram)|calote)\b/i,
  /\b(?:decepcionad[oa]|decep[çc][ãa]o|arrependid[oa]|arrependimento|insatisfeit[oa]|frustrad[oa]|revoltad[oa]|indignad[oa]|odiei|detestei|pior\s+(?:experi[êe]ncia|servi[çc]o|atendimento|lugar))\b/i,
  /\b(?:servi[çc]o\s+(?:ruim|p[ée]ssimo|mal\s+feito|porco)|mal\s+feito|n[ãa]o\s+cumpri(?:u|ram)|n[ãa]o\s+entreg(?:ou|aram)|deixou\s+a\s+desejar)\b/i,
];

/**
 * Detecta textos de reclamação ou atendimento ruim para não expô-los como prova social.
 */
export function isNegativeOrComplaintReviewText(texto: string | null | undefined): boolean {
  if (typeof texto !== "string") return false;
  const cleaned = stripPuaAndControlChars(texto).replace(POSITIVE_NEGATION_RE, " ").trim();
  if (!cleaned) return false;
  return NEGATIVE_COMPLAINT_PATTERNS.some((re) => re.test(cleaned));
}

const REVIEW_UI_CHROME_LEADING_RE =
  /^(?:Local\s+Guide(?:\s*[·•\-]\s*[^·•\n]+)*|\d+\s+avalia[çc](?:ão|ões)(?:\s*[·•\-]\s*\d+\s+fotos?)?|\d+\s+fotos?)(?:\s*[·•\-]\s*|\s+)/gi;

const REVIEW_UI_CHROME_TRAILING_RE =
  /(?:\s*[·•|•\-–—]?\s*(?:Gostei(?:\s*\d+)?|Compartilhar|Denunciar|Mais|Ver\s+tradu[çc][ãa]o(?:\s*\(Google\))?|Traduzido\s+pelo\s+Google|Útil(?:\s*\d+)?))+[\s.·•|]*$/gi;

/**
 * Remove ruídos de UI raspados do Google Maps em textos e nomes de autores de avaliações
 * (`1 avaliação`, `Local Guide · ...`, `Gostei`, `Compartilhar`, `Denunciar`, `Mais` isolados).
 */
export function cleanReviewUiNoise(raw: string | null | undefined, isAuthor = false): string {
  if (typeof raw !== "string") return "";
  let text = stripPuaAndControlChars(raw)
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";

  // Remove badges de Local Guide e contadores de avaliação/fotos do Google Maps
  text = text.replace(/\bLocal\s+Guide(?:\s*[·•\-]\s*(?:\d+\s+avalia[çc](?:ão|ões)|\d+\s+fotos?|n[íi]vel\s*\d+))*/gi, " ");
  text = text.replace(/\b\d+\s+avalia[çc](?:ão|ões)\b/gi, " ");
  text = text.replace(/\b\d+\s+fotos?\b/gi, " ");

  if (!isAuthor) {
    // Remove botões de ação raspados no fim da avaliação ("Gostei Compartilhar", "Denunciar", "Mais")
    let prev = "";
    while (prev !== text) {
      prev = text;
      text = text.replace(REVIEW_UI_CHROME_LEADING_RE, "").trim();
      text = text.replace(REVIEW_UI_CHROME_TRAILING_RE, "").trim();
    }
    // Remove ocorrências de UI chrome coladas por separador/ponto ou no fim de frase ("... Excelente! Gostei Compartilhar")
    text = text.replace(/(?:^|[\s.!?·•|]+)(?:Gostei(?:\s+Compartilhar)?|Compartilhar|Denunciar)(?=$|[\s.!?·•|]+)/gi, " ");
    text = text.replace(/(?:^|[\s…·•|]+)Mais(?=$|[\s·•|]*$)/g, " ");
  } else {
    text = text.replace(/(?:^|[\s·•|]+)(?:Gostei|Compartilhar|Denunciar|Mais)(?=$|[\s·•|]+)/gi, " ");
  }

  return text
    .replace(/\s*[·•]+\s*(?=$|[·•])/g, " ")
    .replace(/^\s*[·•\-–—,:;|]+\s*/, "")
    .replace(/\s*[·•|]+\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Filtra avaliações negativas (`rating < 4` ou texto de reclamação/atendimento ruim)
 * e higieniza ruído de UI do Google Maps antes de enviar avaliações como prova social.
 */
export function sanitizePositiveReviews(reviews: MapsKitReview[]): MapsKitReview[] {
  if (!Array.isArray(reviews)) return [];
  const filtered: MapsKitReview[] = [];
  for (const rv of reviews) {
    if (!rv || typeof rv !== "object") continue;
    const ratingNum = parseReviewRatingNumber(rv.nota);
    if (ratingNum !== null && ratingNum < 4) continue;
    const texto = cleanReviewUiNoise(rv.texto || "", false);
    if (!texto) continue;
    if (isNegativeOrComplaintReviewText(texto)) continue;
    const autorLimpo = cleanReviewUiNoise(rv.autor || "", true) || "Cliente Google";
    const respostaLimpa = rv.respostaDono ? cleanReviewUiNoise(rv.respostaDono, false) : "";
    filtered.push({
      ...rv,
      autor: autorLimpo,
      texto,
      ...(respostaLimpa ? { respostaDono: respostaLimpa } : {}),
    });
  }
  return filtered;
}

/**
 * Remove destaques de avaliação negativos/reclamações ou com glifos/UI chrome corrompidos.
 */
export function sanitizeFeaturedReviews(featured: string[]): string[] {
  if (!Array.isArray(featured)) return [];
  return featured
    .map((item) => cleanReviewUiNoise(sanitizeMapsAddress(item), false))
    .filter((item) => item.length > 0 && !isNegativeOrComplaintReviewText(item));
}

/**
 * Descarta `year_established` sintético (igual ao ano corrente do scrape sem evidência
 * real explícita no texto institucional do negócio — evita bug "Fundada em 2026").
 */
export function sanitizeYearEstablished(
  rawYear: string | number | null | undefined,
  opts?: { nowYear?: number; evidenceText?: string }
): string {
  const raw = typeof rawYear === "number" ? String(rawYear) : typeof rawYear === "string" ? rawYear.trim() : "";
  if (!raw) return "";
  const m = raw.match(/\b(18\d{2}|19\d{2}|20\d{2})\b/);
  if (!m) return "";
  const year = Number(m[1]);
  const currentYear = opts?.nowYear ?? new Date().getFullYear();
  if (!Number.isFinite(year) || year < 1850 || year > currentYear) return "";
  if (year >= currentYear) {
    const evidence = typeof opts?.evidenceText === "string" ? opts.evidenceText : "";
    const explicitEvidenceRe = new RegExp(
      `\\b(?:fundad[oa]|inaugurad[oa]|criad[oa]|abert[oa]|desde)\\s+(?:em\\s+)?${year}\\b`,
      "i"
    );
    if (!explicitEvidenceRe.test(evidence)) {
      return "";
    }
  }
  return String(year);
}

/**
 * Mescla todos os dados já salvos no banco (`leads_extraidos`) com os dados
 * recém-extraídos do Google Maps (`scraped`), preservando o máximo de informações.
 */
export function mergeMapsKitData(
  dbLead: Record<string, unknown>,
  scraped?: Partial<ScrapedMapsKitData> | null,
  opts?: { nowMs?: number }
): EnrichedLeadKitData {
  const s = scraped || {};
  const bd =
    dbLead.business_details && typeof dbLead.business_details === "object" && !Array.isArray(dbLead.business_details)
      ? (dbLead.business_details as Record<string, unknown>)
      : {};
  const bdEnrichment =
    bd.enrichment && typeof bd.enrichment === "object" && !Array.isArray(bd.enrichment)
      ? (bd.enrichment as Record<string, unknown>)
      : {};
  const intel =
    dbLead.intelligence && typeof dbLead.intelligence === "object" && !Array.isArray(dbLead.intelligence)
      ? (dbLead.intelligence as Record<string, unknown>)
      : {};
  const dbAddr =
    dbLead.address_components && typeof dbLead.address_components === "object" && !Array.isArray(dbLead.address_components)
      ? (dbLead.address_components as Record<string, unknown>)
      : {};

  const nomeNegocio =
    asNonEmptyString(dbLead.nome_negocio) ||
    asNonEmptyString(s.name) ||
    "Estabelecimento";

  const ramoNegocio =
    asNonEmptyString(dbLead.ramo_negocio) ||
    asNonEmptyString(dbLead.categoria) ||
    asNonEmptyString(s.categories) ||
    "Comércio / Serviços";

  const categoriasAdicionais = Array.from(
    new Set([
      ...asStringArray(s.additionalCategories),
      ...asStringArray(dbLead.additional_categories),
    ])
  ).filter((c) => c.toLowerCase() !== ramoNegocio.toLowerCase());

  const remoteJid = asNonEmptyString(dbLead.remoteJid);
  const rawTelefone =
    asNonEmptyString(dbLead.telefone) ||
    asNonEmptyString(s.phone);
  const telefone = formatBrazilianPhoneDisplay(rawTelefone, remoteJid);

  const email = asNonEmptyString(dbLead.email);

  const rawEndereco =
    asNonEmptyString(s.fullAddress) ||
    asNonEmptyString(dbLead.endereco);
  const plusCode = stripPuaAndControlChars(
    asNonEmptyString(s.plusCode) ||
    asNonEmptyString(dbLead.plus_code) ||
    asNonEmptyString(bd.plusCode)
  ).trim();
  const regiaoRaw =
    asNonEmptyString(dbLead.regiao) ||
    asNonEmptyString(dbLead.localizacao) ||
    asNonEmptyString(bd.regiao) ||
    asNonEmptyString(bd.localizacao) ||
    asNonEmptyString(bd.search_region) ||
    asNonEmptyString(bd.search_city);
  const rawMapsUrl =
    asNonEmptyString(s.mapsUrl) ||
    asNonEmptyString(dbLead.maps_url);

  const fromEndereco = extractCityStateFromText(rawEndereco);
  const fromPlusCode = extractCityStateFromText(plusCode);
  const fromRegiao = extractCityStateFromText(regiaoRaw);
  const fromMapsUrl = extractCityStateFromMapsUrl(rawMapsUrl);

  const resolvedCidade =
    sanitizeCityName(asNonEmptyString(s.addressComponents?.cidade)) ||
    sanitizeCityName(asNonEmptyString(dbAddr.cidade)) ||
    sanitizeCityName(asNonEmptyString(dbAddr.city)) ||
    sanitizeCityName(asNonEmptyString(dbLead.cidade)) ||
    sanitizeCityName(asNonEmptyString(dbLead.city)) ||
    sanitizeCityName(asNonEmptyString(bd.cidade)) ||
    sanitizeCityName(asNonEmptyString(bd.city)) ||
    sanitizeCityName(asNonEmptyString(bdEnrichment.cidade)) ||
    sanitizeCityName(asNonEmptyString(bdEnrichment.municipio)) ||
    fromEndereco.cidade ||
    fromPlusCode.cidade ||
    fromRegiao.cidade ||
    fromMapsUrl.cidade ||
    undefined;

  const resolvedEstado =
    normalizeUfCode(asNonEmptyString(s.addressComponents?.estado)) ||
    normalizeUfCode(asNonEmptyString(dbAddr.estado)) ||
    normalizeUfCode(asNonEmptyString(dbAddr.uf)) ||
    normalizeUfCode(asNonEmptyString(dbAddr.state)) ||
    normalizeUfCode(asNonEmptyString(dbLead.estado)) ||
    normalizeUfCode(asNonEmptyString(dbLead.uf)) ||
    normalizeUfCode(asNonEmptyString(dbLead.state)) ||
    normalizeUfCode(asNonEmptyString(bd.estado)) ||
    normalizeUfCode(asNonEmptyString(bd.uf)) ||
    normalizeUfCode(asNonEmptyString(bdEnrichment.uf)) ||
    normalizeUfCode(asNonEmptyString(bdEnrichment.estado)) ||
    fromEndereco.estado ||
    fromPlusCode.estado ||
    fromRegiao.estado ||
    fromMapsUrl.estado ||
    undefined;

  const addressComponents: MapsKitAddressComponents = {
    rua: sanitizeMapsAddress(asNonEmptyString(s.addressComponents?.rua) || asNonEmptyString(dbAddr.rua)) || undefined,
    numero: sanitizeMapsAddress(asNonEmptyString(s.addressComponents?.numero) || asNonEmptyString(dbAddr.numero)) || undefined,
    bairro: sanitizeMapsAddress(asNonEmptyString(s.addressComponents?.bairro) || asNonEmptyString(dbAddr.bairro) || asNonEmptyString(dbLead.bairro)) || undefined,
    cidade: resolvedCidade,
    estado: resolvedEstado,
    cep: sanitizeMapsAddress(asNonEmptyString(s.addressComponents?.cep) || asNonEmptyString(dbAddr.cep) || asNonEmptyString(s.cep) || asNonEmptyString(dbLead.cep)) || undefined,
    pais: asNonEmptyString(s.addressComponents?.pais) || asNonEmptyString(dbAddr.pais) || "Brasil",
  };

  const endereco = buildCleanFullAddress(rawEndereco, addressComponents);

  const cep =
    addressComponents.cep ||
    asNonEmptyString(s.cep) ||
    asNonEmptyString(dbLead.cep);

  const lat =
    asNonEmptyString(s.lat) ||
    asNonEmptyString(dbLead.lat) ||
    asNonEmptyString(bd.lat);

  const lng =
    asNonEmptyString(s.lng) ||
    asNonEmptyString(dbLead.lng) ||
    asNonEmptyString(bd.lng);

  const placeId =
    asNonEmptyString(s.placeId) ||
    asNonEmptyString(dbLead.place_id) ||
    asNonEmptyString(bd.placeId);

  const mapsQuery = buildCleanMapsQuery({
    nomeNegocio,
    endereco,
    addressComponents,
    regiao: regiaoRaw,
    cep,
  });
  const fallbackMapsQuery = encodeURIComponent(mapsQuery || nomeNegocio);
  const mapsUrl =
    rawMapsUrl ||
    `https://www.google.com/maps/search/?api=1&query=${fallbackMapsQuery}`;

  const website =
    asNonEmptyString(dbLead.website) ||
    asNonEmptyString(s.website) ||
    asNonEmptyString((intel.sources as Record<string, unknown> | undefined)?.site_url);

  const instagram =
    asNonEmptyString(dbLead.instagram) ||
    asNonEmptyString(s.instagram) ||
    asNonEmptyString((intel.sources as Record<string, unknown> | undefined)?.instagram_url);

  const facebook =
    asNonEmptyString(dbLead.facebook) ||
    asNonEmptyString(s.facebook) ||
    asNonEmptyString((intel.sources as Record<string, unknown> | undefined)?.facebook_url);

  const redesAdicionais: Record<string, string> = {
    ...asStringRecord(bd.redesAdicionais),
    ...(s.redesAdicionais || {}),
  };

  const menuUrl =
    asNonEmptyString(s.menuUrl) ||
    asNonEmptyString(bd.menuUrl);

  const reservaUrl =
    asNonEmptyString(s.reservaUrl) ||
    asNonEmptyString(bd.reservaUrl);

  const avaliacao =
    asNonEmptyString(s.averageRating) ||
    asNonEmptyString(dbLead.avaliacao) ||
    asNonEmptyString(dbLead.rating);

  const totalAvaliacoes =
    asNonEmptyString(s.reviewCount) ||
    asNonEmptyString(dbLead.reviews);

  const distribuicaoEstrelas: Record<string, number> = {};
  const rawDist = s.distribuicaoEstrelas || (dbLead.distribuicao_estrelas as Record<string, unknown> | undefined);
  if (rawDist && typeof rawDist === "object" && !Array.isArray(rawDist)) {
    for (const [k, v] of Object.entries(rawDist)) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) distribuicaoEstrelas[k] = n;
    }
  }

  const faixaPreco =
    asNonEmptyString(s.priceRange) ||
    asNonEmptyString(dbLead.price_range);

  const rawAbertoAgora =
    asNonEmptyString(s.openNow) ||
    asNonEmptyString(dbLead.open_now);
  const abertoAgora = stripPuaAndControlChars(rawAbertoAgora)
    .replace(/^\s*[·•\-–—]+\s*/, "")
    .trim();

  const statusOperacional =
    asNonEmptyString(s.businessStatus) ||
    asNonEmptyString(dbLead.business_status) ||
    "Operacional";

  const fichaReivindicada =
    typeof s.claimed === "boolean"
      ? s.claimed
      : typeof dbLead.claimed === "boolean"
        ? dbLead.claimed
        : null;

  const proprietario =
    asNonEmptyString(s.ownerName) ||
    asNonEmptyString(dbLead.owner_name);

  // Horários de funcionamento: mescla banco + extraído ao vivo e higieniza contra glifos corrompidos
  const dbHours = asStringRecord(dbLead.opening_hours);
  const scrapedHours = asStringRecord(s.openingHours);
  const horariosFuncionamento = sanitizeOpeningHours({
    ...dbHours,
    ...scrapedHours,
  });

  const horariosPico: Record<string, unknown> =
    (s.popularTimes && Object.keys(s.popularTimes).length > 0
      ? s.popularTimes
      : bd.popularTimes && typeof bd.popularTimes === "object" && !Array.isArray(bd.popularTimes)
        ? (bd.popularTimes as Record<string, unknown>)
        : {});

  const sobre = stripPuaAndControlChars(
    asNonEmptyString(s.about) ||
    asNonEmptyString(bd.about)
  ).trim();

  const descricao = stripPuaAndControlChars(
    asNonEmptyString(s.descricao) ||
    asNonEmptyString(bd.descricao)
  ).trim();

  const nowMs = opts?.nowMs ?? Date.now();
  const nowYear = new Date(nowMs).getFullYear();
  const rawAnoFundacao =
    asNonEmptyString(s.yearEstablished) ||
    asNonEmptyString(dbLead.year_established);
  const anoFundacao = sanitizeYearEstablished(rawAnoFundacao, {
    nowYear,
    evidenceText: `${sobre} ${descricao}`,
  });

  const servicos = Array.from(
    new Set([
      ...asStringArray(s.services),
      ...asStringArray(bd.services),
    ])
  );

  const subcategorias = Array.from(
    new Set([
      ...asStringArray(s.subcategorias),
      ...asStringArray(bd.subcategorias),
    ])
  );

  const pessoasProcuramPor = Array.from(
    new Set([
      ...asStringArray(s.pessoasProcuramPor),
      ...asStringArray(bd.pessoasProcuramPor),
    ])
  );

  const atributos = Array.from(
    new Set([
      ...asStringArray(s.attributes),
      ...asStringArray(dbLead.attributes),
    ])
  );

  const atributosPorSecao: Record<string, string[]> = {};
  const existingSections =
    bd.attributeSections && typeof bd.attributeSections === "object" && !Array.isArray(bd.attributeSections)
      ? (bd.attributeSections as Record<string, unknown>)
      : {};
  for (const [sec, items] of Object.entries(existingSections)) {
    const arr = asStringArray(items);
    if (arr.length > 0) atributosPorSecao[sec] = arr;
  }
  if (s.attributeSections) {
    for (const [sec, items] of Object.entries(s.attributeSections)) {
      const arr = asStringArray(items);
      if (arr.length > 0) {
        atributosPorSecao[sec] = Array.from(new Set([...(atributosPorSecao[sec] || []), ...arr]));
      }
    }
  }

  const topicosAvaliacoes: Record<string, string> = {
    ...asStringRecord(dbLead.review_topics),
    ...(s.reviewTopics || {}),
  };

  const avaliacoesDestaque = sanitizeFeaturedReviews(
    Array.from(
      new Set([
        ...asStringArray(s.featuredReviews),
        ...asStringArray(dbLead.featured_reviews),
      ])
    )
  );

  // Reviews detalhadas (deduplicadas pelo início do texto e filtradas para prova social positiva)
  const rawReviews: unknown[] = [
    ...(Array.isArray(s.reviews) ? s.reviews : []),
    ...(Array.isArray(dbLead.reviews_detalhes) ? dbLead.reviews_detalhes : []),
  ];
  const seenReviewSigs = new Set<string>();
  const collectedReviews: MapsKitReview[] = [];
  for (const item of rawReviews) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const texto = asNonEmptyString(r.texto) || asNonEmptyString(r.text);
    if (!texto) continue;
    const sig = texto.slice(0, 80).toLowerCase();
    if (seenReviewSigs.has(sig)) continue;
    seenReviewSigs.add(sig);
    collectedReviews.push({
      autor: asNonEmptyString(r.autor) || asNonEmptyString(r.author) || "Cliente Google",
      nota: asNonEmptyString(r.nota) || asNonEmptyString(r.rating) || "",
      data: asNonEmptyString(r.data) || asNonEmptyString(r.date) || "",
      texto,
      fotoAutor: asNonEmptyString(r.fotoAutor) || undefined,
      fotos: asStringArray(r.fotos),
      respostaDono: asNonEmptyString(r.respostaDono) || undefined,
      util: typeof r.util === "number" ? r.util : undefined,
    });
  }
  const avaliacoesDetalhes = sanitizePositiveReviews(collectedReviews).slice(0, 40);

  // Fotos do estabelecimento: mescla Google Maps + Instagram (avatar + posts) + foto de perfil WhatsApp
  const reviewAttachedPhotos: string[] = [];
  for (const rv of collectedReviews) {
    if (rv.fotos) {
      for (const p of rv.fotos) {
        if (isGooglePlacePhotoUrl(p)) reviewAttachedPhotos.push(p);
      }
    }
  }

  const igEnrichment =
    bd.instagram_enrichment && typeof bd.instagram_enrichment === "object" && !Array.isArray(bd.instagram_enrichment)
      ? (bd.instagram_enrichment as Record<string, unknown>)
      : bd.instagramEnrichment && typeof bd.instagramEnrichment === "object" && !Array.isArray(bd.instagramEnrichment)
        ? (bd.instagramEnrichment as Record<string, unknown>)
        : {};

  const normalizedRecentPosts = mergeNormalizedRecentInstagramPosts(
    [
      ...(Array.isArray(s.instagramRecentPosts) ? s.instagramRecentPosts : []),
      ...(Array.isArray(igEnrichment.recentPosts) ? (igEnrichment.recentPosts as unknown[]) : []),
    ],
    nowMs,
  );
  const instagramCaptionByUrl: Record<string, string> = {};
  for (const post of normalizedRecentPosts) {
    if (post.caption && !instagramCaptionByUrl[post.imageUrl]) {
      instagramCaptionByUrl[post.imageUrl] = post.caption;
    }
  }
  const instagramCaptionsSummary = normalizedRecentPosts
    .map((p) => (p.caption ? p.caption.replace(/\s+/g, " ").trim().slice(0, 240) : ""))
    .filter(Boolean);
  const instagramVisualStyle = extractInstagramVisualStyleHints(
    normalizedRecentPosts,
    igEnrichment,
    s.instagramVisualStyleHints,
  );
  const instagramSourceLayer =
    s.instagramPostsSourceLayer ||
    (typeof igEnrichment.sourceLayer === "string"
      ? (igEnrichment.sourceLayer as InstagramRecentPostsSourceLayer)
      : undefined);

  const mapsPhotoCandidates = [
    ...asStringArray(s.photos),
    ...asStringArray(bd.photos),
    ...asStringArray(bd.fotos),
    ...asStringArray(dbLead.photos),
    ...asStringArray(dbLead.fotos),
    ...reviewAttachedPhotos,
  ];
  const igPostCandidates = [
    ...normalizedRecentPosts.map((p) => p.imageUrl),
    ...asStringArray(s.instagramPostImageUrls),
    ...asStringArray(igEnrichment.postImageUrls),
    ...asStringArray(dbLead.instagram_post_urls),
  ];
  const igAvatarCandidates = [
    asNonEmptyString(s.instagramAvatarUrl),
    asNonEmptyString(igEnrichment.avatarUrl),
    asNonEmptyString(dbLead.instagram_avatar_url),
  ].filter(Boolean);
  const waProfilePicCandidates = [
    asNonEmptyString(s.whatsappProfilePicUrl),
    asNonEmptyString(dbLead.profilePicUrl),
    asNonEmptyString(dbLead.profile_pic_url),
    asNonEmptyString(bd.profilePicUrl),
    asNonEmptyString(bd.whatsapp_profile_pic),
  ].filter(Boolean);

  const seenPhotoKeyToIndex = new Map<string, number>();
  const fotosUrls: string[] = [];
  const photoOriginByUrl: Record<string, PhotoOrigin> = {};

  const pushPhotoCandidate = (url: string, origin: PhotoOrigin, validateGoogleOnly: boolean) => {
    const valid = validateGoogleOnly ? isGooglePlacePhotoUrl(url) : isSafeExternalPhotoUrl(url);
    if (!valid) return;
    const key = validateGoogleOnly ? getGooglePhotoBaseKey(url) : url.split("#")[0];
    const existingIdx = seenPhotoKeyToIndex.get(key);
    if (existingIdx !== undefined) {
      // Se a versão anterior era uma URL podada sem `=`/`?` e a nova preserva assinatura/parâmetros, promove-a.
      const prevUrl = fotosUrls[existingIdx];
      if (
        validateGoogleOnly &&
        prevUrl &&
        !hasSignedOrSizedGoogleParams(prevUrl) &&
        hasSignedOrSizedGoogleParams(url)
      ) {
        fotosUrls[existingIdx] = url;
        delete photoOriginByUrl[prevUrl];
        photoOriginByUrl[url] = origin;
      }
      return;
    }
    if (fotosUrls.length >= 120) return;
    seenPhotoKeyToIndex.set(key, fotosUrls.length);
    fotosUrls.push(url);
    photoOriginByUrl[url] = origin;
  };

  // Avatares/perfil primeiro: nunca cortados pelo limite de 120 nem expulsos da contact sheet.
  for (const url of igAvatarCandidates) {
    pushPhotoCandidate(url, "instagram_avatar", false);
  }
  for (const url of waProfilePicCandidates) {
    pushPhotoCandidate(url, "whatsapp_profile", false);
  }
  for (const url of mapsPhotoCandidates) {
    pushPhotoCandidate(url, "google_maps", true);
  }
  for (const url of igPostCandidates) {
    pushPhotoCandidate(url, "instagram_post", false);
  }

  const totalFotosDeclarado =
    typeof s.totalPhotoCount === "number" && s.totalPhotoCount > 0
      ? s.totalPhotoCount
      : typeof dbLead.total_photo_count === "number" && dbLead.total_photo_count > 0
        ? dbLead.total_photo_count
        : fotosUrls.length > 0
          ? fotosUrls.length
          : null;

  return {
    id: (dbLead.id as string | number) ?? "",
    nomeNegocio,
    ramoNegocio,
    categoriasAdicionais,
    telefone,
    remoteJid,
    email,
    endereco,
    addressComponents,
    cep,
    plusCode,
    lat,
    lng,
    placeId,
    mapsUrl,
    mapsQuery,
    website,
    instagram,
    facebook,
    redesAdicionais,
    menuUrl,
    reservaUrl,
    avaliacao,
    totalAvaliacoes,
    distribuicaoEstrelas,
    faixaPreco,
    abertoAgora,
    statusOperacional,
    fichaReivindicada,
    proprietario,
    anoFundacao,
    horariosFuncionamento,
    horariosPico,
    sobre,
    descricao,
    servicos,
    subcategorias,
    pessoasProcuramPor,
    atributos,
    atributosPorSecao,
    topicosAvaliacoes,
    avaliacoesDestaque,
    avaliacoesDetalhes,
    fotosUrls,
    totalFotosDeclarado,
    resumoIa: asNonEmptyString(dbLead.resumo_ia),
    justificativaIa: asNonEmptyString(dbLead.justificativa_ia),
    briefingIa: asNonEmptyString(intel.briefing_md),
    doresIa: asStringArray(intel.dores),
    abordagemIa: asNonEmptyString(intel.abordagem),
    observacoesCrm: asNonEmptyString(dbLead.observacoes),
    profilePicUrl: asNonEmptyString(dbLead.profilePicUrl) || waProfilePicCandidates[0] || "",
    photoOriginByUrl,
    ...(normalizedRecentPosts.length > 0 ? { instagramRecentPosts: normalizedRecentPosts } : {}),
    ...(instagramCaptionsSummary.length > 0 ? { instagramCaptionsSummary } : {}),
    ...(instagramVisualStyle.length > 0 ? { instagramVisualStyle } : {}),
    ...(instagramSourceLayer ? { instagramSourceLayer } : {}),
    ...(Object.keys(instagramCaptionByUrl).length > 0 ? { instagramCaptionByUrl } : {}),
  };
}

function normalizePhoneDigits(phone: string, remoteJid: string): string {
  const fromPhone = (phone || "").replace(/\D/g, "");
  const fromJid = (remoteJid || "").replace(/@.*$/, "").replace(/\D/g, "");
  const raw = fromPhone.length >= 10 ? fromPhone : fromJid;
  if (!raw) return "";
  if (raw.length >= 10 && raw.length <= 11 && !raw.startsWith("55")) {
    return `55${raw}`;
  }
  return raw;
}

/**
 * Gera o conteúdo completo do arquivo `INFORMACOES-DO-NEGOCIO.txt` estruturado
 * para alimentar e enriquecer a criação de sites profissionais.
 */
export function formatLeadKitTxt(
  data: EnrichedLeadKitData,
  downloadedPhotos: Pick<DownloadedPhotoInfo, "fileName" | "originalUrl" | "sizeBytes">[]
): string {
  const lines: string[] = [];
  const hr = "================================================================================";
  const subHr = "--------------------------------------------------------------------------------";

  const enderecoLimpo = buildCleanFullAddress(data.endereco, data.addressComponents);
  const mapsQueryLimpo =
    sanitizeMapsAddress(data.mapsQuery) ||
    buildCleanMapsQuery({
      nomeNegocio: data.nomeNegocio,
      endereco: enderecoLimpo,
      addressComponents: data.addressComponents,
      cep: data.cep,
    });
  const telefoneExibido = formatBrazilianPhoneDisplay(data.telefone, data.remoteJid);
  const phoneDigits = normalizePhoneDigits(data.telefone, data.remoteJid);
  const whatsappUrl = phoneDigits ? `https://wa.me/${phoneDigits}` : "";
  const whatsappCtaUrl = phoneDigits
    ? `https://wa.me/${phoneDigits}?text=${encodeURIComponent(`Olá! Vi o site da ${data.nomeNegocio} e gostaria de mais informações.`)}`
    : "";

  const hasValidCoords = Boolean(
    data.lat && data.lng && Number.isFinite(Number(data.lat)) && Number.isFinite(Number(data.lng))
  );
  const hasCityOrStateInQuery = Boolean(
    data.addressComponents?.cidade ||
      data.addressComponents?.estado ||
      extractCityStateFromText(mapsQueryLimpo).cidade ||
      extractCityStateFromText(mapsQueryLimpo).estado
  );
  const destinationQuery = hasValidCoords
    ? `${data.lat},${data.lng}`
    : encodeURIComponent(mapsQueryLimpo || data.nomeNegocio);
  const directionsUrl = `https://www.google.com/maps/dir/?api=1&destination=${destinationQuery}`;
  const embedQuery =
    !hasCityOrStateInQuery && hasValidCoords
      ? `${data.lat},${data.lng}`
      : encodeURIComponent(mapsQueryLimpo || data.nomeNegocio);
  const mapsEmbedHtml = `<iframe src="https://www.google.com/maps?q=${embedQuery}&output=embed" width="100%" height="450" style="border:0;" allowfullscreen="" loading="lazy" referrerpolicy="no-referrer-when-downgrade"></iframe>`;
  const anoFundacaoSeguro = sanitizeYearEstablished(data.anoFundacao, {
    evidenceText: `${data.sobre || ""} ${data.descricao || ""}`,
  });
  const horariosLimpos = sanitizeOpeningHours(data.horariosFuncionamento);
  const destaquesPositivos = sanitizeFeaturedReviews(data.avaliacoesDestaque);
  const depoimentosPositivos = sanitizePositiveReviews(data.avaliacoesDetalhes);

  lines.push(hr);
  lines.push(`KIT COMPLETO PARA CRIAÇÃO DE SITE — ${data.nomeNegocio.toUpperCase()}`);
  lines.push(`Extraído em: ${new Date().toLocaleString("pt-BR")}`);
  lines.push(hr);
  lines.push("");

  // 1. IDENTIFICAÇÃO DO NEGÓCIO
  lines.push("1. IDENTIFICAÇÃO DO ESTABELECIMENTO");
  lines.push(subHr);
  lines.push(`Nome do Lugar / Empresa: ${data.nomeNegocio}`);
  lines.push(`Categoria / Nicho Principal: ${data.ramoNegocio}`);
  if (data.categoriasAdicionais.length > 0) {
    lines.push(`Categorias Secundárias: ${data.categoriasAdicionais.join(" | ")}`);
  }
  if (data.subcategorias.length > 0) {
    lines.push(`Subcategorias / Especialidades: ${data.subcategorias.join(" | ")}`);
  }
  lines.push(`Status Operacional: ${data.statusOperacional}`);
  if (data.abertoAgora) lines.push(`Status no Momento da Extração: ${stripPuaAndControlChars(data.abertoAgora).trim()}`);
  if (data.faixaPreco) lines.push(`Faixa de Preço: ${data.faixaPreco}`);
  if (anoFundacaoSeguro) lines.push(`Ano de Fundação: ${anoFundacaoSeguro}`);
  if (data.proprietario) lines.push(`Proprietário / Responsável: ${data.proprietario}`);
  if (data.fichaReivindicada !== null) {
    lines.push(`Ficha Verificada pelo Proprietário no Google: ${data.fichaReivindicada ? "Sim" : "Não informada"}`);
  }
  lines.push("");

  // 2. CONTATOS, WHATSAPP E REDES SOCIAIS
  lines.push("2. CONTATOS, WHATSAPP E REDES SOCIAIS (PRONTOS PARA BOTÕES DO SITE)");
  lines.push(subHr);
  lines.push(`Telefone Exibido: ${telefoneExibido || "Não informado"}`);
  if (phoneDigits) {
    lines.push(`Link para Ligar (href — usar apenas no atributo href, nunca como texto cru): tel:+${phoneDigits}`);
    lines.push(`Link Direto WhatsApp: ${whatsappUrl}`);
    lines.push(`Link WhatsApp com Mensagem Pronta (CTA): ${whatsappCtaUrl}`);
  }
  lines.push(`E-mail: ${data.email || "Não informado"}`);
  lines.push(`Website Atual: ${data.website || "Não possui / Não informado"}`);
  lines.push(`Instagram: ${data.instagram || "Não informado"}`);
  lines.push(`Facebook: ${data.facebook || "Não informado"}`);
  if (data.menuUrl) lines.push(`Link do Cardápio / Menu: ${data.menuUrl}`);
  if (data.reservaUrl) lines.push(`Link de Agendamento / Reserva: ${data.reservaUrl}`);
  for (const [rede, url] of Object.entries(data.redesAdicionais)) {
    lines.push(`${rede.charAt(0).toUpperCase() + rede.slice(1)}: ${url}`);
  }
  lines.push("");

  // 3. LOCALIZAÇÃO E GOOGLE MAPS
  lines.push("3. ENDEREÇO, LOCALIZAÇÃO E LINKS DO GOOGLE MAPS");
  lines.push(subHr);
  lines.push(`Endereço Completo: ${enderecoLimpo || "Não informado"}`);
  if (data.addressComponents.rua) lines.push(`Logradouro / Rua: ${sanitizeMapsAddress(data.addressComponents.rua)}`);
  if (data.addressComponents.numero) lines.push(`Número: ${sanitizeMapsAddress(data.addressComponents.numero)}`);
  if (data.addressComponents.bairro) lines.push(`Bairro: ${sanitizeMapsAddress(data.addressComponents.bairro)}`);
  if (data.addressComponents.cidade) lines.push(`Cidade: ${data.addressComponents.cidade}`);
  if (data.addressComponents.estado) lines.push(`Estado (UF): ${data.addressComponents.estado}`);
  if (data.cep) lines.push(`CEP: ${data.cep}`);
  if (data.plusCode) lines.push(`Plus Code (Google): ${stripPuaAndControlChars(data.plusCode).trim()}`);
  if (data.lat && data.lng) lines.push(`Coordenadas GPS (Lat, Lng): ${data.lat}, ${data.lng}`);
  if (data.placeId) lines.push(`Google Place ID: ${data.placeId}`);
  lines.push(`Query Limpa para Google Maps: ${mapsQueryLimpo || data.nomeNegocio}`);
  lines.push(`Link do Google Maps: ${data.mapsUrl}`);
  lines.push(`Link "Como Chegar" (Rotas no Maps): ${directionsUrl}`);
  lines.push(`Código Iframe (Mapa Embutido para o Site):`);
  lines.push(`  ${mapsEmbedHtml}`);
  lines.push("");

  // 4. HORÁRIO DE FUNCIONAMENTO
  lines.push("4. HORÁRIO DE FUNCIONAMENTO");
  lines.push(subHr);
  const hourEntries = Object.entries(horariosLimpos);
  if (hourEntries.length > 0) {
    for (const [dia, horario] of hourEntries) {
      const labelDia = dia === "raw" ? "Horário Geral" : dia.charAt(0).toUpperCase() + dia.slice(1);
      lines.push(`  • ${labelDia}: ${horario}`);
    }
  } else {
    lines.push(`  • ${MISSING_OPENING_HOURS_WARNING}`);
  }

  if (Object.keys(data.horariosPico).length > 0) {
    lines.push("");
    lines.push("Movimentação / Horários de Pico:");
    for (const [dia, info] of Object.entries(data.horariosPico)) {
      if (typeof info === "string") {
        lines.push(`  • ${dia}: ${info}`);
      } else if (Array.isArray(info)) {
        const resumo = info
          .map((item) => {
            if (item && typeof item === "object") {
              const rec = item as Record<string, unknown>;
              return `${rec.hora}h (${rec.ocupacao}%)`;
            }
            return "";
          })
          .filter(Boolean)
          .join(", ");
        if (resumo) lines.push(`  • ${dia}: ${resumo}`);
      }
    }
  }
  lines.push("");

  // 5. SOBRE O NEGÓCIO, SERVIÇOS, COMODIDADES E DIFERENCIAIS
  lines.push("5. SOBRE O NEGÓCIO, SERVIÇOS, COMODIDADES E ATRIBUTOS");
  lines.push(subHr);
  if (data.sobre) {
    lines.push("Resumo / Sobre (Google Maps):");
    lines.push(data.sobre);
    lines.push("");
  }
  if (data.descricao && data.descricao !== data.sobre) {
    lines.push("Descrição Detalhada:");
    lines.push(data.descricao);
    lines.push("");
  }
  if (data.servicos.length > 0) {
    lines.push("Serviços / Itens Identificados:");
    for (const srv of data.servicos) {
      lines.push(`  • ${srv}`);
    }
    lines.push("");
  }
  if (Object.keys(data.atributosPorSecao).length > 0) {
    lines.push("Diferenciais, Estrutura e Comodidades (Aba Sobre do Google Maps):");
    for (const [secao, itens] of Object.entries(data.atributosPorSecao)) {
      lines.push(`  [${secao}]`);
      for (const item of itens) {
        lines.push(`    - ${item}`);
      }
    }
    lines.push("");
  } else if (data.atributos.length > 0) {
    lines.push("Atributos, Comodidades e Formas de Atendimento:");
    for (const attr of data.atributos) {
      lines.push(`  • ${attr}`);
    }
    lines.push("");
  }
  if (data.pessoasProcuramPor.length > 0) {
    lines.push(`Termos Relacionados ("As pessoas também buscam por"): ${data.pessoasProcuramPor.join(", ")}`);
    lines.push("");
  }
  if (
    !data.sobre &&
    !data.descricao &&
    data.servicos.length === 0 &&
    Object.keys(data.atributosPorSecao).length === 0 &&
    data.atributos.length === 0
  ) {
    lines.push(`Atuação principal em ${data.ramoNegocio}${data.addressComponents.cidade ? ` na região de ${data.addressComponents.cidade}` : ""}.`);
    lines.push("");
  }

  // 6. REPUTAÇÃO E DEPOIMENTOS REAIS DE CLIENTES
  lines.push("6. REPUTAÇÃO E AVALIAÇÕES DO GOOGLE MAPS (PROVA SOCIAL PARA O SITE)");
  lines.push(subHr);
  lines.push(`Nota Média no Google: ${data.avaliacao ? `${data.avaliacao} ★ (de 5.0)` : "Sem nota registrada"}`);
  lines.push(`Total de Avaliações: ${data.totalAvaliacoes || "0"}`);
  if (Object.keys(data.distribuicaoEstrelas).length > 0) {
    // Nunca destacar contagens de 1★/2★/3★ como prova social comercial
    const distStr = ["5estrelas", "4estrelas"]
      .filter((k) => k in data.distribuicaoEstrelas && Number(data.distribuicaoEstrelas[k]) > 0)
      .map((k) => `${k.replace("estrelas", "★")}: ${data.distribuicaoEstrelas[k]}`)
      .join(" | ");
    if (distStr) lines.push(`Avaliações Positivas (4★ e 5★): ${distStr}`);
  }
  if (Object.keys(data.topicosAvaliacoes).length > 0) {
    const topicosStr = Object.entries(data.topicosAvaliacoes)
      .map(([topico, nota]) => `${topico} (${nota})`)
      .join(" | ");
    lines.push(`Tópicos Mais Comentados pelos Clientes: ${topicosStr}`);
  }
  if (destaquesPositivos.length > 0) {
    lines.push("");
    lines.push("Destaques Selecionados pelo Google:");
    for (const dest of destaquesPositivos) {
      lines.push(`  "${dest}"`);
    }
  }
  if (depoimentosPositivos.length > 0) {
    lines.push("");
    lines.push(`Depoimentos Reais de Clientes (${depoimentosPositivos.length} positivos selecionados — ótimos para seção de Depoimentos):`);
    depoimentosPositivos.forEach((rv, idx) => {
      const estrelas = rv.nota ? ` — ${rv.nota}★` : "";
      const dataStr = rv.data ? ` (${rv.data})` : "";
      const textoLimpo = (rv.texto || "").replace(/\s+/g, " ").trim();
      lines.push(`  [${idx + 1}] ${rv.autor || "Cliente"}${estrelas}${dataStr}`);
      lines.push(`      "${textoLimpo}"`);
      if (rv.respostaDono) {
        lines.push(`      ↳ Resposta do estabelecimento: "${rv.respostaDono.replace(/\s+/g, " ").trim()}"`);
      }
    });
  }
  lines.push("");

  // 7. INTELIGÊNCIA IA & NOTAS DO CRM (SE DISPONÍVEL)
  if (data.resumoIa || data.briefingIa || data.justificativaIa || data.observacoesCrm || data.doresIa.length > 0) {
    lines.push("7. ANÁLISE DE INTELIGÊNCIA & OBSERVAÇÕES DO NEGÓCIO");
    lines.push(subHr);
    if (data.resumoIa) {
      lines.push(`Resumo das Avaliações / Percepção do Público (IA):`);
      lines.push(data.resumoIa);
      lines.push("");
    }
    if (data.justificativaIa) {
      lines.push(`Justificativa / Diagnóstico IA:`);
      lines.push(data.justificativaIa);
      lines.push("");
    }
    if (data.briefingIa) {
      lines.push(`Briefing Estratégico (Lead Intelligence):`);
      lines.push(data.briefingIa);
      lines.push("");
    }
    if (data.doresIa.length > 0) {
      lines.push(`Pontos de Atenção / Oportunidades: ${data.doresIa.join(" | ")}`);
    }
    if (data.abordagemIa) {
      lines.push(`Posicionamento Sugerido: ${data.abordagemIa}`);
    }
    if (data.observacoesCrm) {
      lines.push(`Anotações do CRM: ${data.observacoesCrm}`);
    }
    lines.push("");
  }

  // 8. CATÁLOGO DE FOTOS BAIXADAS
  lines.push("8. FOTOS DO ESTABELECIMENTO INCLUÍDAS NESTE PACOTE (PASTA /fotos)");
  lines.push(subHr);
  lines.push(`Total de Fotos Baixadas: ${downloadedPhotos.length}`);
  if (downloadedPhotos.length > 0) {
    downloadedPhotos.forEach((p, idx) => {
      const kb = Math.max(1, Math.round(p.sizeBytes / 1024));
      lines.push(`  ${idx + 1}. fotos/${p.fileName} (${kb} KB) -> ${p.originalUrl}`);
    });
  } else if (data.fotosUrls.length > 0) {
    lines.push("Links diretos das fotos no Google Maps:");
    data.fotosUrls.forEach((u, idx) => {
      lines.push(`  ${idx + 1}. ${toHighResGooglePhotoUrls(u)[0] || u}`);
    });
  } else {
    lines.push("  • Nenhuma foto pública encontrada na ficha do Google Maps para este estabelecimento.");
  }
  if (data.instagramRecentPosts && data.instagramRecentPosts.length > 0) {
    lines.push("");
    lines.push(
      `Posts Recentes do Instagram (<= 6 meses, ${data.instagramRecentPosts.length} selecionados${data.instagramSourceLayer ? ` via ${data.instagramSourceLayer}` : ""}):`,
    );
    data.instagramRecentPosts.forEach((post, idx) => {
      const cap = post.caption ? ` — "${post.caption.replace(/\s+/g, " ").trim().slice(0, 180)}"` : "";
      lines.push(`  [IG ${idx + 1}] (${post.timestamp.slice(0, 10)})${cap}`);
    });
  }
  if (data.instagramVisualStyle && data.instagramVisualStyle.length > 0) {
    lines.push(`Estilo Visual & Temas do Instagram: ${data.instagramVisualStyle.join(" | ")}`);
  }
  lines.push("");

  // 9. DADOS ESTRUTURADOS E SEO LOCAL (PARA COLAR NO SITE / IA DE CRIAÇÃO DE SITES)
  lines.push("9. SUGESTÃO DE SEO LOCAL & SCHEMA.ORG (PRONTO PARA O SITE)");
  lines.push(subHr);
  const cidadeUf = [data.addressComponents.cidade, data.addressComponents.estado].filter(Boolean).join(" - ");
  const seoTitle = `${data.nomeNegocio} | ${data.ramoNegocio}${cidadeUf ? ` em ${cidadeUf}` : ""}`;
  const seoDesc = `${data.nomeNegocio} — ${data.ramoNegocio}${enderecoLimpo ? ` em ${enderecoLimpo}` : ""}. ${data.avaliacao ? `Avaliação ${data.avaliacao} estrelas no Google.` : ""
    } Entre em contato${telefoneExibido ? ` pelo telefone/WhatsApp ${telefoneExibido}` : ""}!`.trim();
  lines.push(`Título SEO Sugerido (<title>): ${seoTitle}`);
  lines.push(`Meta Description Sugerida: ${seoDesc}`);
  lines.push("");

  const schemaJsonLd: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "LocalBusiness",
    name: data.nomeNegocio,
    description: data.sobre || data.descricao || seoDesc,
    telephone: telefoneExibido || undefined,
    email: data.email || undefined,
    url: data.website || undefined,
    hasMap: data.mapsUrl,
    priceRange: data.faixaPreco || undefined,
    address: {
      "@type": "PostalAddress",
      streetAddress: [sanitizeMapsAddress(data.addressComponents.rua), sanitizeMapsAddress(data.addressComponents.numero)].filter(Boolean).join(", ") || enderecoLimpo || undefined,
      addressLocality: data.addressComponents.cidade || undefined,
      addressRegion: data.addressComponents.estado || undefined,
      postalCode: data.cep || undefined,
      addressCountry: "BR",
    },
    ...(data.lat && data.lng
      ? {
        geo: {
          "@type": "GeoCoordinates",
          latitude: Number(data.lat),
          longitude: Number(data.lng),
        },
      }
      : {}),
    ...(data.avaliacao && Number(data.avaliacao) > 0
      ? {
        aggregateRating: {
          "@type": "AggregateRating",
          ratingValue: Number(String(data.avaliacao).replace(",", ".")),
          reviewCount: Math.max(1, parseInt(String(data.totalAvaliacoes || "1").replace(/\D/g, ""), 10) || 1),
        },
      }
      : {}),
    sameAs: [data.instagram, data.facebook, ...Object.values(data.redesAdicionais)].filter(Boolean),
  };

  lines.push("Schema.org JSON-LD (LocalBusiness):");
  lines.push(JSON.stringify(schemaJsonLd, null, 2));
  lines.push("");
  lines.push(hr);

  return lines.join("\r\n");
}

export function findChromeExecutable(): string | undefined {
  if (process.env.PUPPETEER_EXECUTABLE_PATH && fs.existsSync(/*turbopackIgnore: true*/ process.env.PUPPETEER_EXECUTABLE_PATH)) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }
  if (os.platform() === "win32") {
    const winPaths = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ];
    for (const p of winPaths) {
      if (p && fs.existsSync(/*turbopackIgnore: true*/ p)) return p;
    }
  } else {
    const linuxPaths = [
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
    ];
    for (const p of linuxPaths) {
      if (fs.existsSync(/*turbopackIgnore: true*/ p)) return p;
    }
  }
  return undefined;
}

const GOOGLE_MAPS_DIRECT_HOST_RE =
  /^(?:maps\.app\.goo\.gl|maps\.google\.(?:com(?:\.[a-z]{2})?|[a-z]{2,3}))$/i;
const GOOGLE_MAPS_ROOT_HOST_RE =
  /^(?:(?:www\.)?google\.(?:com(?:\.[a-z]{2})?|[a-z]{2,3})|(?:www\.)?goo\.gl)$/i;
const GOOGLE_CONSENT_HOST_RE = /^consent\.google\.(?:com(?:\.[a-z]{2})?|[a-z]{2,3})$/i;

const GOOGLE_PHOTO_RAW_TEXT_RE =
  /(?:https?:)?(?:\\\/\\\/|\/\/)(?:lh\d+|geo\d+)\.(?:googleusercontent|ggpht)\.com(?:\\\/|\/)(?:p|gps-cs-s|gps-cs|gps-proxy|ci|geougc|places)(?:\\\/|\/)[A-Za-z0-9_-]+(?:(?:\\\/|\/)[A-Za-z0-9_.-]+)*(?:(?:\\u003d|\\x3d|=)[A-Za-z0-9_.,-]+)*(?:(?:\\u003f|\\x3f|\?)(?:[A-Za-z0-9_.,~:@/%+-]|\\u0026|\\x26|&|\\u003d|\\x3d|=)+)?/gi;

/**
 * Valida se uma URL pertence estritamente a um host oficial do Google Maps
 * (HTTPS obrigatório, sem credenciais/porta customizada, bloqueando IPs e hosts privados/locais).
 */
export function isSafeOfficialGoogleMapsUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port) return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (!host || isPrivateOrLocalHostname(host) || isPrivateOrLocalHost(host) || net.isIP(host) !== 0) {
      return false;
    }
    if (GOOGLE_MAPS_DIRECT_HOST_RE.test(host)) return true;
    if (GOOGLE_MAPS_ROOT_HOST_RE.test(host)) {
      const pathname = parsed.pathname.toLowerCase();
      return pathname === "/maps" || pathname.startsWith("/maps/");
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Identifica shortlinks oficiais do Google Maps (`maps.app.goo.gl/...` ou `goo.gl/maps/...`).
 */
export function isGoogleMapsShortlinkUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (host === "maps.app.goo.gl") return true;
    if (host === "goo.gl" || host === "www.goo.gl") {
      const pathname = parsed.pathname.toLowerCase();
      return pathname === "/maps" || pathname.startsWith("/maps/");
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Anexa `hl=<lang>` com segurança via `new URL(...)` sem duplicar nem corromper query/fragmento.
 */
export function appendGoogleMapsLangParam(rawUrl: string, lang = "pt-BR"): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (!parsed.searchParams.has("hl")) {
      parsed.searchParams.set("hl", lang);
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

/**
 * Normaliza termo de busca fallback do Maps substituindo pipes (`|`) e separadores excessivos por espaço.
 */
export function normalizeMapsSearchQuery(
  nomeNegocio?: string | null,
  endereco?: string | null
): string {
  return [nomeNegocio, endereco]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ")
    .replace(/\|+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface ExpandGoogleMapsShortlinkResult {
  url: string;
  expanded: boolean;
  blocked: boolean;
  hops: number;
  reason?: string;
}

/**
 * Expande shortlinks do Google Maps (`maps.app.goo.gl`, `goo.gl/maps`) manualmente
 * com `redirect: "manual"` (máx. 5 saltos), validando CADA salto contra SSRF
 * e hosts oficiais Google Maps antes de navegar no Chromium.
 */
export async function expandGoogleMapsShortlinkSafe(
  rawUrl: string,
  opts?: {
    fetchImpl?: typeof fetch;
    maxHops?: number;
    timeoutMs?: number;
  }
): Promise<ExpandGoogleMapsShortlinkResult> {
  const trimmed = (rawUrl || "").trim();
  if (!isSafeOfficialGoogleMapsUrl(trimmed)) {
    return {
      url: trimmed,
      expanded: false,
      blocked: true,
      hops: 0,
      reason: "initial_url_not_allowed",
    };
  }

  const initialSafeUrl = new URL(trimmed).toString();
  if (!isGoogleMapsShortlinkUrl(initialSafeUrl)) {
    return {
      url: initialSafeUrl,
      expanded: false,
      blocked: false,
      hops: 0,
    };
  }

  const fetchImpl = opts?.fetchImpl ?? fetch;
  const maxHops = Math.max(1, Math.min(5, Math.floor(opts?.maxHops ?? 5)));
  const timeoutMs = Math.max(1000, Math.min(20000, Math.floor(opts?.timeoutMs ?? 8000)));
  const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

  let currentUrl = initialSafeUrl;
  let hops = 0;

  while (hops < maxHops) {
    let response: Response;
    try {
      response = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          "Accept-Language": "pt-BR,pt;q=0.9",
        },
      });
    } catch (err) {
      return {
        url: currentUrl,
        expanded: currentUrl !== initialSafeUrl,
        blocked: false,
        hops,
        reason: `fetch_failed:${(err as Error)?.message || "unknown"}`,
      };
    }

    try {
      await response.body?.cancel?.();
    } catch {
      // ignora cancelamento do stream
    }

    if (!REDIRECT_STATUSES.has(response.status)) {
      break;
    }

    const locationHeader = response.headers.get("location");
    if (!locationHeader) {
      break;
    }

    let nextUrlObj: URL;
    try {
      nextUrlObj = new URL(locationHeader, currentUrl);
    } catch {
      return {
        url: initialSafeUrl,
        expanded: false,
        blocked: true,
        hops,
        reason: "malformed_redirect_location",
      };
    }

    const nextHost = nextUrlObj.hostname.toLowerCase().replace(/\.$/, "");
    // Se o shortlink cair em consent.google.com?continue=<url_maps>, extrai o destino oficial com segurança
    if (
      nextUrlObj.protocol === "https:" &&
      !nextUrlObj.username &&
      !nextUrlObj.password &&
      !nextUrlObj.port &&
      GOOGLE_CONSENT_HOST_RE.test(nextHost)
    ) {
      const continueParam = nextUrlObj.searchParams.get("continue");
      if (continueParam && isSafeOfficialGoogleMapsUrl(continueParam)) {
        currentUrl = new URL(continueParam).toString();
        hops += 1;
        if (!isGoogleMapsShortlinkUrl(currentUrl)) break;
        continue;
      }
      if (continueParam && !isSafeOfficialGoogleMapsUrl(continueParam)) {
        return {
          url: initialSafeUrl,
          expanded: false,
          blocked: true,
          hops,
          reason: "unsafe_consent_continue_target",
        };
      }
      break;
    }

    const nextUrlStr = nextUrlObj.toString();
    if (!isSafeOfficialGoogleMapsUrl(nextUrlStr)) {
      console.warn("[MAPS-KIT] Redirect bloqueado na expansão de shortlink (anti-SSRF):", nextUrlStr);
      return {
        url: initialSafeUrl,
        expanded: false,
        blocked: true,
        hops,
        reason: "unsafe_redirect_target",
      };
    }

    currentUrl = nextUrlStr;
    hops += 1;

    // Se já chegamos a uma URL canônica `/maps/place/` com coordenadas ou `!1s`, não precisa mais saltos
    if (!isGoogleMapsShortlinkUrl(currentUrl) && currentUrl.includes("/maps/place/")) {
      break;
    }
  }

  return {
    url: currentUrl,
    expanded: currentUrl !== initialSafeUrl,
    blocked: false,
    hops,
  };
}

/**
 * Monta URL same-origin para chamadas `batchexecute` do Google Maps (eliminando falhas
 * de CORS quando a ficha carrega em `www.google.com.br` ou `maps.google.com`),
 * incluindo `bl` e `f.sid` de `window.WIZ_global_data` quando disponíveis.
 */
export function buildMapsBatchExecuteRpcUrl(
  origin: string,
  opts?: {
    rpcId?: string;
    hl?: string;
    wizGlobalData?: Record<string, unknown> | null;
  }
): string {
  const safeOrigin = (origin || "").trim() || "https://www.google.com";
  const url = new URL("/maps/_/MapsWizUi/data/batchexecute", safeOrigin);
  url.searchParams.set("rpcids", opts?.rpcId || "hspqX");
  url.searchParams.set("hl", opts?.hl || "pt-BR");
  url.searchParams.set("rt", "c");

  const wiz = opts?.wizGlobalData;
  if (wiz && typeof wiz === "object") {
    const bl = wiz.cfb2h;
    if (typeof bl === "string" && bl.trim()) {
      url.searchParams.set("bl", bl.trim());
    }
    const fSid = wiz.FdrFJe;
    if ((typeof fSid === "string" || typeof fSid === "number") && String(fSid).trim()) {
      url.searchParams.set("f.sid", String(fSid).trim());
    }
  }

  return url.toString();
}

/**
 * Extrai URLs de fotos reais do Google Maps a partir de texto bruto (HTML, `<script>` ou XHR),
 * cobrindo todos os prefixos modernos (`/p/`, `/gps-cs-s/`, `/gps-cs/`, `/gps-proxy/`, `/ci/`,
 * `/geougc/`, `/places/`) e preservando parâmetros/assinaturas intactos.
 */
export function extractGooglePhotoUrlsFromRawText(rawText: string): string[] {
  if (!rawText || (!rawText.includes("googleusercontent.com") && !rawText.includes("ggpht.com"))) {
    return [];
  }
  const matches = rawText.match(GOOGLE_PHOTO_RAW_TEXT_RE);
  if (!matches) return [];

  const urls: string[] = [];
  const keyToIndex = new Map<string, number>();

  for (const rawMatch of matches) {
    let cleaned = rawMatch
      .replace(/\\u003d|\\x3d/gi, "=")
      .replace(/\\u0026|\\x26/gi, "&")
      .replace(/\\u003f|\\x3f/gi, "?")
      .replace(/\\\//g, "/")
      .replace(/^["']|["']$/g, "")
      .trim();
    if (cleaned.startsWith("//")) cleaned = `https:${cleaned}`;
    if (!isGooglePlacePhotoUrl(cleaned)) continue;

    const key = getGooglePhotoBaseKey(cleaned);
    const existingIdx = keyToIndex.get(key);
    if (existingIdx !== undefined) {
      const prev = urls[existingIdx];
      if (prev && !hasSignedOrSizedGoogleParams(prev) && hasSignedOrSizedGoogleParams(cleaned)) {
        urls[existingIdx] = cleaned;
      }
      continue;
    }
    keyToIndex.set(key, urls.length);
    urls.push(cleaned);
  }

  return urls;
}

/**
 * Extrai `hexId` (`0x...:0x...`) e `kgId` (`/g/...`) priorizando estritamente a URL atual
 * `/maps/place/...!1s0x...:0x...` e respostas `/maps/preview/place`, sem poluição de `/search?tbm=map`.
 */
export function extractPlaceIdentifiersFromSources(sources: {
  currentUrl?: string | null;
  previewPlaceHexId?: string | null;
  previewPlaceKgId?: string | null;
  canonicalUrl?: string | null;
  html?: string | null;
}): { hexId: string; kgId: string } {
  const currentUrl = (sources.currentUrl || "").trim();
  const canonicalUrl = (sources.canonicalUrl || "").trim();
  const html = sources.html || "";

  const decodeKg = (raw: string): string => {
    let value = raw.trim();
    try {
      value = decodeURIComponent(value);
      if (value.includes("%2F") || value.includes("%2f")) {
        value = decodeURIComponent(value);
      }
    } catch {
      // mantém valor bruto se decode falhar
    }
    return value;
  };

  const urlHexMatch =
    currentUrl.match(/\/maps\/place\/[^?#]*!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i) ||
    currentUrl.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i);
  const canonicalHexMatch = canonicalUrl.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i);
  const htmlHexMatch =
    html.match(/!1s(0x[0-9a-f]{8,16}:0x[0-9a-f]{8,16})/i) ||
    html.match(/\b(0x[0-9a-f]{8,16}:0x[0-9a-f]{8,16})\b/i);

  const hexId =
    urlHexMatch?.[1] ||
    (sources.previewPlaceHexId || "").trim() ||
    canonicalHexMatch?.[1] ||
    htmlHexMatch?.[1] ||
    "";

  const urlKgMatch = currentUrl.match(/!16s([^!&?#]+)/i);
  const canonicalKgMatch = canonicalUrl.match(/!16s([^!&?#]+)/i);
  const htmlKgMatch = html.match(/(\/g\/[a-z0-9_]+)/i);

  const kgId =
    (urlKgMatch?.[1] ? decodeKg(urlKgMatch[1]) : "") ||
    (sources.previewPlaceKgId || "").trim() ||
    (canonicalKgMatch?.[1] ? decodeKg(canonicalKgMatch[1]) : "") ||
    htmlKgMatch?.[1] ||
    "";

  return { hexId, kgId };
}

export interface ParsedHspqXBatchResponse {
  urls: string[];
  totalDeclared: number | null;
  nextCursor: string | null;
  hadError: boolean;
  errorReason?: string;
}

/**
 * Parser resiliente para respostas `batchexecute` (`rpcids=hspqX`, `rt=c`):
 * trata prefixo XSSI `)]}'`, tamanhos de chunk, múltiplos envelopes `wrb.fr` e
 * payloads nulos/erro sem quebrar silenciosamente, preservando URLs assinadas intactas.
 */
export function parseHspqXBatchExecuteResponse(rawText: string): ParsedHspqXBatchResponse {
  if (!rawText || typeof rawText !== "string") {
    return {
      urls: [],
      totalDeclared: null,
      nextCursor: null,
      hadError: true,
      errorReason: "empty_response",
    };
  }

  const stripped = rawText.replace(/^\uFEFF?\)\]\}'\s*/, "");
  const lines = stripped.split(/\r?\n/);

  const urls: string[] = [];
  const keyToIndex = new Map<string, number>();
  let totalDeclared: number | null = null;
  let nextCursor: string | null = null;
  let foundWrbFr = false;
  let hadError = false;
  let errorReason: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("[")) continue;

    let parsedOuter: unknown;
    try {
      parsedOuter = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(parsedOuter)) continue;

    for (const envelope of parsedOuter) {
      if (!Array.isArray(envelope) || envelope[0] !== "wrb.fr") continue;
      if (typeof envelope[1] === "string" && envelope[1] && envelope[1] !== "hspqX") continue;
      foundWrbFr = true;

      const innerRaw = envelope[2];
      if (typeof innerRaw !== "string" || !innerRaw.trim()) {
        hadError = true;
        errorReason =
          envelope[5] !== undefined && envelope[5] !== null
            ? `rpc_error:${JSON.stringify(envelope[5]).slice(0, 180)}`
            : "null_wrb_payload";
        continue;
      }

      let parsedInner: unknown;
      try {
        parsedInner = JSON.parse(innerRaw);
      } catch (err) {
        hadError = true;
        errorReason = `inner_json_parse_error:${(err as Error)?.message || "invalid"}`;
        continue;
      }

      if (!Array.isArray(parsedInner)) {
        hadError = true;
        errorReason = "unexpected_inner_structure";
        continue;
      }

      if (typeof parsedInner[1] === "number" && parsedInner[1] > 0 && !totalDeclared) {
        totalDeclared = parsedInner[1];
      }

      const items = Array.isArray(parsedInner[0]) ? parsedInner[0] : [];
      for (const item of items) {
        const rawUrl =
          Array.isArray(item) && Array.isArray(item[6]) && typeof item[6][0] === "string"
            ? item[6][0]
            : Array.isArray(item) && typeof item[6] === "string"
              ? item[6]
              : null;
        if (!rawUrl || !rawUrl.trim()) continue;
        const clean = rawUrl.trim().startsWith("//") ? `https:${rawUrl.trim()}` : rawUrl.trim();
        if (!isGooglePlacePhotoUrl(clean)) continue;
        const key = getGooglePhotoBaseKey(clean);
        const existingIdx = keyToIndex.get(key);
        if (existingIdx !== undefined) {
          const prev = urls[existingIdx];
          if (prev && !hasSignedOrSizedGoogleParams(prev) && hasSignedOrSizedGoogleParams(clean)) {
            urls[existingIdx] = clean;
          }
          continue;
        }
        keyToIndex.set(key, urls.length);
        urls.push(clean);
      }

      if (typeof parsedInner[5] === "string" && parsedInner[5].trim()) {
        nextCursor = parsedInner[5].trim();
      }
    }
  }

  if (!foundWrbFr) {
    hadError = true;
    errorReason = errorReason || "missing_wrb_fr_envelope";
  }

  return { urls, totalDeclared, nextCursor, hadError, errorReason };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Faz uma varredura profunda ao vivo na ficha do estabelecimento no Google Maps
 * (Visão Geral + Horários Expandidos + Aba Sobre + Aba Avaliações + Galeria de Fotos)
 * usando Puppeteer com Stealth Plugin.
 */
export async function scrapeGoogleMapsPlaceForKit(input: {
  mapsUrl?: string | null;
  nomeNegocio?: string | null;
  endereco?: string | null;
  telefone?: string | null;
}): Promise<ScrapedMapsKitData | null> {
  const executablePath = findChromeExecutable();
  if (!executablePath) {
    console.warn("[MAPS-KIT] Navegador Chrome/Chromium não encontrado para extração ao vivo; usando dados do banco.");
    return null;
  }

  const puppeteerExtra = (await import("puppeteer-extra")).default;
  const StealthPlugin = (await import("puppeteer-extra-plugin-stealth")).default;
  let browser: Awaited<ReturnType<typeof puppeteerExtra.launch>> | null = null;
  try {
    puppeteerExtra.use(StealthPlugin());

    browser = await puppeteerExtra.launch({
      headless: true,
      executablePath,
      ignoreDefaultArgs: ["--enable-automation"],
      env: {
        ...process.env,
        HOME: process.env.HOME && fs.existsSync(process.env.HOME) ? process.env.HOME : os.tmpdir(),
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
        "--window-size=1366,900",
        "--lang=pt-BR,pt",
      ],
    });
    if (!browser) return null;

    const page = await browser.newPage();
    await page.evaluateOnNewDocument("window.__name = (fn) => fn;");
    await page.setViewport({ width: 1366, height: 900 });
    await page.setExtraHTTPHeaders({ "Accept-Language": "pt-BR,pt;q=0.9" });

    // Intercepta respostas de rede do Google Maps (imagens + metadados de fotos XHR + IDs da ficha)
    const networkPhotoUrls: string[] = [];
    const networkPhotoKeyToIndex = new Map<string, number>();
    let previewPlaceHexId = "";
    let previewPlaceKgId = "";

    const recordNetworkPhoto = (raw: string) => {
      let cleaned = raw
        .replace(/\\u003d|\\x3d/gi, "=")
        .replace(/\\u0026|\\x26/gi, "&")
        .replace(/\\u003f|\\x3f/gi, "?")
        .replace(/\\\//g, "/")
        .replace(/^["']|["']$/g, "")
        .trim();
      if (cleaned.startsWith("//")) cleaned = `https:${cleaned}`;
      if (!isGooglePlacePhotoUrl(cleaned)) return;
      const key = getGooglePhotoBaseKey(cleaned);
      const existingIdx = networkPhotoKeyToIndex.get(key);
      if (existingIdx !== undefined) {
        const prev = networkPhotoUrls[existingIdx];
        if (prev && !hasSignedOrSizedGoogleParams(prev) && hasSignedOrSizedGoogleParams(cleaned)) {
          networkPhotoUrls[existingIdx] = cleaned;
        }
        return;
      }
      networkPhotoKeyToIndex.set(key, networkPhotoUrls.length);
      networkPhotoUrls.push(cleaned);
    };

    page.on("response", async (res: { url: () => string; text: () => Promise<string> }) => {
      try {
        const resUrl = res.url();
        if (
          (resUrl.includes("googleusercontent.com") || resUrl.includes("ggpht.com")) &&
          isGooglePlacePhotoUrl(resUrl)
        ) {
          recordNetworkPhoto(resUrl);
          return;
        }
        const isPlaceDetailResponse =
          resUrl.includes("/maps/preview/place") || resUrl.includes("/maps/place/");
        const isPhotoOrMapsMetadataResponse =
          isPlaceDetailResponse ||
          resUrl.includes("photometa") ||
          resUrl.includes("GeoPhotoService") ||
          resUrl.includes("batchexecute");

        if (isPhotoOrMapsMetadataResponse) {
          const body = await res.text().catch(() => "");
          if (!body) return;
          // Captura hexId/kgId APENAS de /maps/preview/place ou /maps/place/ (nunca de /search?tbm=map)
          if (isPlaceDetailResponse) {
            const hm =
              body.match(/!1s(0x[0-9a-f]{8,16}:0x[0-9a-f]{8,16})/i) ||
              body.match(/\b(0x[0-9a-f]{8,16}:0x[0-9a-f]{8,16})\b/i);
            if (hm) previewPlaceHexId = hm[1];
            const km = body.match(/(\/g\/[a-z0-9_]+)/i);
            if (km) previewPlaceKgId = km[1];
          }
          for (const photoUrl of extractGooglePhotoUrlsFromRawText(body)) {
            recordNetworkPhoto(photoUrl);
          }
        }
      } catch {
        // Ignora falhas de leitura de body de rede
      }
    });

    try {
      if (typeof page.setCookie === "function") {
        await page.setCookie(
          { name: "SOCS", value: "CAISNQgDEitnd3NfMjAyNDA2MTAtMF9SQzJfZXVyb3BlX3N0YXR1c19jYTFfMjAyNDA2MTAuMV9wMBoCcHQgAQ", domain: ".google.com", path: "/" },
          { name: "SOCS", value: "CAISNQgDEitnd3NfMjAyNDA2MTAtMF9SQzJfZXVyb3BlX3N0YXR1c19jYTFfMjAyNDA2MTAuMV9wMBoCcHQgAQ", domain: ".google.com.br", path: "/" },
          { name: "CONSENT", value: "PENDING+999", domain: ".google.com", path: "/" },
          { name: "CONSENT", value: "PENDING+999", domain: ".google.com.br", path: "/" }
        );
      }
    } catch {
      // ignora falha de cookie
    }

    const rawMapsUrl = (input.mapsUrl || "").trim();
    const searchQuery = normalizeMapsSearchQuery(input.nomeNegocio, input.endereco);
    let targetUrl = "";
    if (rawMapsUrl && /^https?:\/\//i.test(rawMapsUrl)) {
      const normalizedInitialUrl = rawMapsUrl.replace(/^http:\/\//i, "https://");
      const expandedRes = await expandGoogleMapsShortlinkSafe(normalizedInitialUrl);
      if (!expandedRes.blocked && isSafeOfficialGoogleMapsUrl(expandedRes.url)) {
        targetUrl = appendGoogleMapsLangParam(expandedRes.url, "pt-BR");
      } else if (searchQuery) {
        console.warn("[MAPS-KIT] URL Maps bloqueada/inválida; usando fallback por nome:", expandedRes.reason);
        targetUrl = `https://www.google.com/maps/search/${encodeURIComponent(searchQuery).replace(/%20/g, "+")}?hl=pt-BR`;
      } else {
        return null;
      }
    } else if (searchQuery) {
      targetUrl = `https://www.google.com/maps/search/${encodeURIComponent(searchQuery).replace(/%20/g, "+")}?hl=pt-BR`;
    } else {
      return null;
    }

    const bypassGoogleConsentIfNeeded = async () => {
      const currentHref = typeof page.url === "function" ? page.url() : "";
      const hasConsent =
        currentHref.includes("consent.google.") ||
        (await page
          .evaluate(() => {
            if (window.location.href.includes("consent.google.")) return true;
            const t = (document.body?.innerText || "").toLowerCase();
            return (
              t.includes("antes de continuar para o google") ||
              t.includes("before you continue to google") ||
              t.includes("antes de continuar") ||
              t.includes("bevor sie zu google weitergehen") ||
              t.includes("avant de continuer")
            );
          })
          .catch(() => false));

      if (!hasConsent) return false;

      await page
        .evaluate(() => {
          const acceptRe =
            /aceitar tudo|accept all|concordo|i agree|agree|aceitar|aceito|alle akzeptieren|tout accepter|aceptar todo/i;
          const buttons = Array.from(document.querySelectorAll("button"));
          for (const b of buttons) {
            const label = (b.textContent || (b as HTMLElement).innerText || b.getAttribute("aria-label") || "").trim();
            if (acceptRe.test(label)) {
              (b as HTMLButtonElement).click();
              return true;
            }
          }
          const inputs = Array.from(
            document.querySelectorAll('input[type="submit"], input[type="button"]')
          ) as HTMLInputElement[];
          for (const inp of inputs) {
            const label = (inp.value || inp.getAttribute("aria-label") || "").trim();
            if (acceptRe.test(label)) {
              inp.click();
              return true;
            }
          }
          const consentForm = document.querySelector(
            'form[action*="consent.google.com/save"], form[action*="consent.google."]'
          ) as HTMLFormElement | null;
          if (consentForm) {
            const submitInput = consentForm.querySelector('input[type="submit"], button[type="submit"]') as HTMLElement | null;
            if (submitInput) {
              submitInput.click();
            } else {
              consentForm.submit();
            }
            return true;
          }
          return false;
        })
        .catch(() => false);

      await Promise.race([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => null),
        sleep(3500),
      ]);

      const postConsentUrl = typeof page.url === "function" ? page.url() : "";
      if (postConsentUrl.includes("consent.google.") || !postConsentUrl.includes("/maps")) {
        await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 35000 }).catch(() => null);
      }
      return true;
    };

    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => null);
    // Checa consent.google.com imediatamente após goto (antes de gastar 20s esperando seletor do Maps)
    await bypassGoogleConsentIfNeeded();

    await page
      .waitForSelector('[role="feed"], h1.DUwDvf, [data-item-id="address"], button[data-item-id="address"]', {
        timeout: 20000,
      })
      .catch(() => null);

    // Segunda checagem caso redirecionamento assíncrono tenha caído em consent.google.com
    const bypassedLateConsent = await bypassGoogleConsentIfNeeded();
    if (bypassedLateConsent) {
      await page
        .waitForSelector('[role="feed"], h1.DUwDvf, [data-item-id="address"], button[data-item-id="address"]', {
          timeout: 18000,
        })
        .catch(() => null);
    }
    await sleep(1200);

    // Se caiu numa lista de resultados ([role="feed"]), abre o primeiro resultado correspondente
    const isPlacePanelOpen = await page.evaluate(() => {
      const h1 = document.querySelector("h1.DUwDvf");
      const hasAddrOrPhone =
        !!document.querySelector('[data-item-id="address"]') ||
        !!document.querySelector('[data-item-id^="phone"]');
      return !!(h1 && (hasAddrOrPhone || window.location.href.includes("/maps/place/")));
    });

    if (!isPlacePanelOpen) {
      const normalizedNameForMatch = normalizeMapsSearchQuery(input.nomeNegocio);
      const firstPlaceHref = await page.evaluate((expectedName: string) => {
        const cards = Array.from(document.querySelectorAll(".Nv2PK"));
        const normalizeText = (s: string) =>
          (s || "")
            .replace(/\|+/g, " ")
            .toLowerCase()
            .normalize("NFD")
            .replace(/\p{M}/gu, "")
            .replace(/\s+/g, " ")
            .trim();
        const target = normalizeText(expectedName);
        const primarySegment = normalizeText((expectedName || "").split("|")[0] || "");
        if (target && cards.length > 0) {
          for (const c of cards) {
            const title = normalizeText(c.querySelector(".qBF1Pd")?.textContent || "");
            if (
              title &&
              (title.includes(target) ||
                target.includes(title) ||
                (primarySegment.length >= 4 && (title.includes(primarySegment) || primarySegment.includes(title))))
            ) {
              const matchedLink = c.querySelector('a[href*="/maps/place/"], a.hfpxzc') as HTMLAnchorElement | null;
              if (matchedLink?.href) return matchedLink.href;
            }
          }
          const firstCardLink = cards[0]?.querySelector('a[href*="/maps/place/"], a.hfpxzc') as HTMLAnchorElement | null;
          if (firstCardLink?.href) return firstCardLink.href;
        }
        const anyLink = document.querySelector('a[href*="/maps/place/"], a.hfpxzc') as HTMLAnchorElement | null;
        return anyLink?.href || "";
      }, normalizedNameForMatch);

      if (firstPlaceHref) {
        // Clica direto no card (SPA) e só usa goto como fallback se o painel não abrir
        const clickedCard = await page.evaluate((hrefTarget: string) => {
          const links = Array.from(document.querySelectorAll('a[href*="/maps/place/"], a.hfpxzc')) as HTMLAnchorElement[];
          const found = links.find((a) => a.href === hrefTarget) || links[0];
          if (found) {
            found.click();
            return true;
          }
          return false;
        }, firstPlaceHref);

        if (clickedCard) {
          await page
            .waitForFunction(
              () =>
                window.location.href.includes("/maps/place/") ||
                !!document.querySelector('[data-item-id="address"]') ||
                !!document.querySelector('[data-item-id^="phone"]'),
              { timeout: 15000 }
            )
            .catch(() => null);
          await sleep(1600);
        }

        const openedAfterClick = await page
          .evaluate(
            () =>
              window.location.href.includes("/maps/place/") ||
              !!document.querySelector('[data-item-id="address"]')
          )
          .catch(() => false);

        if (!openedAfterClick) {
          const placeUrlWithLang = appendGoogleMapsLangParam(firstPlaceHref, "pt-BR");
          await page.goto(placeUrlWithLang, { waitUntil: "domcontentloaded", timeout: 35000 }).catch(() => null);
          await bypassGoogleConsentIfNeeded();
          await page
            .waitForFunction(
              () =>
                window.location.href.includes("/maps/place/") ||
                !!document.querySelector('[data-item-id="address"]') ||
                !!document.querySelector('[data-item-id^="phone"]'),
              { timeout: 15000 }
            )
            .catch(() => null);
          await sleep(1600);
        }
      }
    }

    // Expande a tabela de horário de funcionamento (se estiver recolhida)
    await page.evaluate(() => {
      const hoursToggle = document.querySelector(
        '[data-item-id^="oh"], div.t39EBf, div.OMl5r, [aria-label*="horário" i][role="button"]'
      ) as HTMLElement | null;
      hoursToggle?.click();
    });
    await sleep(400);

    // FASE 1: Extração do painel principal (Visão Geral)
    const overviewData: ScrapedMapsKitData = await page.evaluate(() => {
      const seenKeyToIndex = new Map<string, number>();
      const photos: string[] = [];

      const getDedupKey = (u: string): string => {
        if (u.includes("googleusercontent.com") || u.includes("ggpht.com")) {
          return u.split("?")[0].split("=")[0];
        }
        return u;
      };
      const hasParams = (u: string): boolean => u.includes("=") || u.includes("?");
      const pushDomPhoto = (clean: string) => {
        const key = getDedupKey(clean);
        const existingIdx = seenKeyToIndex.get(key);
        if (existingIdx !== undefined) {
          if (!hasParams(photos[existingIdx]) && hasParams(clean)) {
            photos[existingIdx] = clean;
          }
          return;
        }
        seenKeyToIndex.set(key, photos.length);
        photos.push(clean);
      };

      for (const img of Array.from(document.querySelectorAll("img[src]"))) {
        let clean = ((img as HTMLImageElement).src || "").replace(/^["']|["']$/g, "").trim();
        if (clean.startsWith("//")) clean = `https:${clean}`;
        if (
          clean.startsWith("http") &&
          (clean.includes("googleusercontent.com") || clean.includes("ggpht.com") || clean.includes("googleapis.com/v1/thumbnail")) &&
          !/\/a-?\//i.test(clean)
        ) {
          pushDomPhoto(clean);
        }
      }

      for (const el of Array.from(document.querySelectorAll('[style*="background-image"]'))) {
        const style = (el as HTMLElement).getAttribute("style") || "";
        const m = style.match(/url\(([^)]+)\)/i);
        if (m && m[1]) {
          let clean = m[1].replace(/^["']|["']$/g, "").trim();
          if (clean.startsWith("//")) clean = `https:${clean}`;
          if (
            clean.startsWith("http") &&
            (clean.includes("googleusercontent.com") || clean.includes("ggpht.com")) &&
            !/\/a-?\//i.test(clean)
          ) {
            pushDomPhoto(clean);
          }
        }
      }

      // Também varre scripts inline da página em busca de fotos (preservando parâmetros/assinaturas intactos)
      const scriptPhotoRe =
        /(?:https?:)?(?:\\\/\\\/|\/\/)(?:lh\d+|geo\d+)\.(?:googleusercontent|ggpht)\.com(?:\\\/|\/)(?:p|gps-cs-s|gps-cs|gps-proxy|ci|geougc|places)(?:\\\/|\/)[A-Za-z0-9_-]+(?:(?:\\\/|\/)[A-Za-z0-9_.-]+)*(?:(?:\\u003d|\\x3d|=)[A-Za-z0-9_.,-]+)*(?:(?:\\u003f|\\x3f|\?)(?:[A-Za-z0-9_.,~:@/%+-]|\\u0026|\\x26|&|\\u003d|\\x3d|=)+)?/gi;
      for (const sc of Array.from(document.querySelectorAll("script"))) {
        const content = sc.textContent || "";
        if (!content.includes("googleusercontent.com") && !content.includes("ggpht.com")) continue;
        const matches = content.match(scriptPhotoRe);
        if (matches) {
          for (const rawMatch of matches) {
            let clean = rawMatch
              .replace(/\\u003d|\\x3d/gi, "=")
              .replace(/\\u0026|\\x26/gi, "&")
              .replace(/\\u003f|\\x3f/gi, "?")
              .replace(/\\\//g, "/")
              .replace(/^["']|["']$/g, "")
              .trim();
            if (clean.startsWith("//")) clean = `https:${clean}`;
            if (!/\/a-?\//i.test(clean)) {
              pushDomPhoto(clean);
            }
          }
        }
      }

      const detailPanel = document.querySelector("h1")?.closest('[role="main"]') || document.querySelector('[role="main"]') || document.body;
      const bodyTxt = (detailPanel as HTMLElement).innerText || document.body.innerText || "";

      const name =
        (document.querySelector("h1.DUwDvf") as HTMLElement | null)?.innerText?.trim() ||
        (document.querySelector("h1") as HTMLElement | null)?.innerText?.trim() ||
        "";

      const catEls = Array.from(document.querySelectorAll('button[jsaction*="category"], button.DkEaL'));
      const categoriesList: string[] = [];
      for (const el of catEls) {
        const t = (el as HTMLElement).innerText?.trim() || "";
        if (t.length >= 2 && t.length <= 80 && !categoriesList.includes(t)) {
          categoriesList.push(t);
        }
      }
      const categories = categoriesList[0] || "";
      const additionalCategories = categoriesList.slice(1);

      const addrEl = document.querySelector('[data-item-id="address"], button[data-item-id="address"]') as HTMLElement | null;
      const fullAddress = (addrEl?.innerText || addrEl?.getAttribute("aria-label") || "")
        .replace(/^Endere[çc]o:\s*/i, "")
        .replace(/^[\uE000-\uF8FF\s]+/, "")
        .trim();

      let phone = "";
      const phoneEl = document.querySelector(
        '[data-item-id^="phone:tel:"], button[data-item-id^="phone"], a[data-item-id^="phone"], [aria-label*="telefone" i], [aria-label*="Ligar" i]'
      ) as HTMLElement | null;
      if (phoneEl) {
        const rawPhone = phoneEl.innerText || phoneEl.getAttribute("aria-label") || phoneEl.getAttribute("data-item-id") || "";
        phone = rawPhone
          .replace(/^(?:Telefone|Phone|Ligar para|Call|phone:tel)\s*:?\s*/i, "")
          .replace(/^[\uE000-\uF8FF\s]+/, "")
          .trim();
      }

      let website = "";
      let instagram = "";
      let facebook = "";
      const redesAdicionais: Record<string, string> = {};
      const authorityEl = document.querySelector('a[data-item-id="authority"]') as HTMLAnchorElement | null;
      if (authorityEl?.href && !authorityEl.href.includes("google.com")) {
        website = authorityEl.href;
      }

      const allLinks = Array.from(detailPanel.querySelectorAll("a[href^='http']")) as HTMLAnchorElement[];
      for (const a of allLinks) {
        const href = a.href;
        const lower = href.toLowerCase();
        if (lower.includes("instagram.com")) {
          if (!instagram) instagram = href;
        } else if (lower.includes("facebook.com") || lower.includes("fb.com")) {
          if (!facebook) facebook = href;
        } else if (lower.includes("linkedin.com")) {
          if (!redesAdicionais.linkedin) redesAdicionais.linkedin = href;
        } else if (lower.includes("youtube.com") || lower.includes("youtu.be")) {
          if (!redesAdicionais.youtube) redesAdicionais.youtube = href;
        } else if (lower.includes("tiktok.com")) {
          if (!redesAdicionais.tiktok) redesAdicionais.tiktok = href;
        } else if (lower.includes("twitter.com") || lower.includes("x.com")) {
          if (!redesAdicionais.twitter) redesAdicionais.twitter = href;
        } else if (lower.includes("wa.me") || lower.includes("whatsapp.com")) {
          if (!redesAdicionais.whatsapp) redesAdicionais.whatsapp = href;
        }
      }

      const menuEl = document.querySelector('a[data-item-id="menu"], a[aria-label*="cardápio" i], a[aria-label*="menu" i]') as HTMLAnchorElement | null;
      const menuUrl = menuEl?.href || "";
      const reservaEl = document.querySelector('a[data-item-id*="reserv"], a[data-item-id="action_reservations"], a[aria-label*="reserva" i]') as HTMLAnchorElement | null;
      const reservaUrl = reservaEl?.href || "";

      const mapsUrl = window.location.href;
      let placeId = "";
      const pidMatch = mapsUrl.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+|ChIJ[A-Za-z0-9_-]+)/i) || mapsUrl.match(/(ChIJ[A-Za-z0-9_-]+|0x[0-9a-f]+:0x[0-9a-f]+)/i);
      if (pidMatch) placeId = pidMatch[1] || pidMatch[0];

      let lat = "";
      let lng = "";
      const latMatch = mapsUrl.match(/!3d(-?\d{1,3}\.\d+)/);
      const lngMatch = mapsUrl.match(/!4d(-?\d{1,3}\.\d+)/);
      if (latMatch && lngMatch) {
        lat = latMatch[1];
        lng = lngMatch[1];
      } else {
        const atMatch = mapsUrl.match(/@(-?\d{1,3}\.\d+),(-?\d{1,3}\.\d+)/);
        if (atMatch) {
          lat = atMatch[1];
          lng = atMatch[2];
        }
      }

      let plusCode = "";
      const plusEl = document.querySelector('[data-item-id="oloc"], [data-item-id="olr"], button[data-item-id*="oloc"]') as HTMLElement | null;
      if (plusEl) {
        plusCode = (plusEl.innerText || plusEl.getAttribute("aria-label") || "")
          .replace(/^Plus Code:\s*/i, "")
          .replace(/^[\uE000-\uF8FF\s]+/, "")
          .trim();
      }

      const cepMatch = (fullAddress + " " + bodyTxt).match(/\b(\d{5}-\d{3})\b/);
      const cep = cepMatch ? cepMatch[1] : "";

      const addressComponents: Record<string, string> = {};
      if (cep) addressComponents.cep = cep;
      if (fullAddress) {
        const cityStateMatch = fullAddress.match(/([^,-]+?)\s*-\s*([A-Z]{2})\b/);
        if (cityStateMatch) {
          addressComponents.cidade = cityStateMatch[1].replace(/^.*,/, "").trim();
          addressComponents.estado = cityStateMatch[2].trim();
        }
        const parts = fullAddress.split(",");
        if (parts[0]) addressComponents.rua = parts[0].trim();
        if (parts[1]) {
          const numBairro = parts[1].split(" - ");
          const firstPart = (numBairro[0] || "").trim();
          if (/^\d+/.test(firstPart)) {
            addressComponents.numero = firstPart;
            if (numBairro[1]) addressComponents.bairro = numBairro[1].trim();
          } else if (firstPart) {
            addressComponents.bairro = firstPart;
          }
        }
      }

      let averageRating = "";
      const ratingSpan = document.querySelector('div.F7nice span[aria-hidden="true"]') as HTMLElement | null;
      if (ratingSpan?.innerText) {
        averageRating = ratingSpan.innerText.trim().replace(",", ".");
      }
      let reviewCount = "";
      const reviewSpan = document.querySelector('div.F7nice span[aria-label*="avalia" i], div.F7nice span[aria-label*="review" i]') as HTMLElement | null;
      if (reviewSpan) {
        const aria = reviewSpan.getAttribute("aria-label") || reviewSpan.innerText || "";
        const m = aria.match(/(\d[\d.,]*)/);
        if (m) reviewCount = m[1].replace(/\D/g, "");
      }

      const openingHours: Record<string, string> = {};
      const tableRows = Array.from(document.querySelectorAll("table.eK4R0e tr, table.WgFkxc tr"));
      for (const tr of tableRows) {
        const cells = tr.querySelectorAll("td");
        if (cells.length >= 2) {
          const day = (cells[0].textContent || "").trim();
          const hours = (cells[1].getAttribute("aria-label") || cells[1].textContent || "").trim();
          if (day && hours) openingHours[day] = hours;
        }
      }
      if (Object.keys(openingHours).length === 0) {
        const hoursEl = document.querySelector('[aria-label*="horário" i], [aria-label*="hours" i], div.t39EBf') as HTMLElement | null;
        const rawHours = hoursEl?.getAttribute("aria-label") || hoursEl?.textContent || "";
        if (rawHours) {
          const rawParts = rawHours
            .replace(/Copiar horário.*$/i, "")
            .replace(/Ocultar horário.*$/i, "")
            .split(";");
          for (const rawPart of rawParts) {
            const part = rawPart.trim();
            if (!part) continue;
            const commaIdx = part.indexOf(",");
            if (commaIdx > 0) {
              const d = part.slice(0, commaIdx).trim();
              const h = part.slice(commaIdx + 1).trim();
              if (d && h) openingHours[d] = h;
            }
          }
          if (Object.keys(openingHours).length === 0) {
            openingHours.raw = rawHours.slice(0, 600);
          }
        }
      }

      const openMatch = bodyTxt.match(/(Aberto agora|Fechado agora|Fechado temporariamente|Aberto 24 horas|Abre às [0-9:]+|Fecha às [0-9:]+)/i);
      const openNow = openMatch ? openMatch[1] : "";

      const priceMatch = bodyTxt.match(/(\bR\$\s*\d+[\s–-]*\d*|\${1,4})\s*·/);
      const priceRange = priceMatch ? priceMatch[1].trim() : "";

      const aboutEl = document.querySelector('.PYvSYb, .WeS02d, [aria-label*="sobre" i]') as HTMLElement | null;
      const about = aboutEl?.innerText?.trim() || "";

      return {
        name,
        categories,
        additionalCategories,
        fullAddress,
        addressComponents,
        cep,
        plusCode,
        lat,
        lng,
        placeId,
        mapsUrl,
        phone,
        website,
        instagram,
        facebook,
        redesAdicionais,
        menuUrl,
        reservaUrl,
        averageRating,
        reviewCount,
        openingHours,
        openNow,
        priceRange,
        about,
        photos,
      };
    });

    // FASE 2: Aba "Sobre" (Atributos detalhados por categoria, comodidades, pagamentos, etc.)
    const clickedAbout = await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
      for (const t of tabs) {
        const label = (t.textContent || t.getAttribute("aria-label") || "").trim();
        if (/^(?:sobre|about)$/i.test(label)) {
          (t as HTMLElement).click();
          return true;
        }
      }
      return false;
    });

    let aboutTabResult: { about?: string; attributeSections?: Record<string, string[]>; attributes?: string[] } = {};
    if (clickedAbout) {
      await sleep(900);
      aboutTabResult = await page.evaluate(() => {
        const attributeSections: Record<string, string[]> = {};
        const flatAttributes: string[] = [];
        const sectionBlocks = Array.from(document.querySelectorAll("div.iP2t7d, div[role='region']"));
        for (const block of sectionBlocks) {
          const titleEl = block.querySelector("h2, .iL3Qke") as HTMLElement | null;
          const secTitle = titleEl?.innerText?.trim() || "Atributos";
          const items: string[] = [];
          for (const li of Array.from(block.querySelectorAll("li, span[aria-label]"))) {
            const txt = ((li as HTMLElement).getAttribute("aria-label") || (li as HTMLElement).innerText || "").trim();
            if (txt && txt.length >= 2 && txt.length <= 100 && !/^não\s/i.test(txt) && !items.includes(txt)) {
              items.push(txt);
              if (!flatAttributes.includes(txt)) flatAttributes.push(txt);
            }
          }
          if (items.length > 0 && secTitle) {
            attributeSections[secTitle] = items;
          }
        }
        const descEl = document.querySelector(".PbZDve, .PYvSYb, .WeS02d") as HTMLElement | null;
        return {
          about: descEl?.innerText?.trim() || "",
          attributeSections,
          attributes: flatAttributes,
        };
      });
    }

    // FASE 3: Aba "Avaliações" (Depoimentos reais de clientes + distribuição de estrelas)
    const clickedReviews = await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
      for (const t of tabs) {
        const label = (t.textContent || t.getAttribute("aria-label") || "").trim();
        if (/avalia|review/i.test(label)) {
          (t as HTMLElement).click();
          return true;
        }
      }
      return false;
    });

    let reviewsResult: {
      distribuicaoEstrelas?: Record<string, number>;
      reviewTopics?: Record<string, string>;
      reviews?: MapsKitReview[];
      reviewPhotos?: string[];
    } = {};

    if (clickedReviews) {
      await sleep(1000);
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => {
          for (const btn of Array.from(document.querySelectorAll("button.w8nwRe, button[aria-label*='Ver mais' i]"))) {
            (btn as HTMLElement).click();
          }
          const feed = document.querySelector('div.m6QErb.DxyBCb, [role="feed"], div.m6QErb') as HTMLElement | null;
          feed?.scrollBy(0, 1200);
        });
        await sleep(450);
      }

      reviewsResult = await page.evaluate(() => {
        const distribuicaoEstrelas: Record<string, number> = {};
        for (const el of Array.from(document.querySelectorAll('tr[aria-label*="estrela" i], tr[aria-label*="star" i]'))) {
          const aria = el.getAttribute("aria-label") || el.textContent || "";
          const m = aria.match(/(\d)\s*(?:estrela|star)s?[^0-9]*(\d[\d.,]*)/i);
          if (m) distribuicaoEstrelas[`${m[1]}estrelas`] = parseInt(m[2].replace(/\D/g, ""), 10) || 0;
        }

        const reviews: MapsKitReview[] = [];
        const reviewPhotos: string[] = [];
        const seenReviewPhotoKeys = new Set<string>();
        const seen = new Set<string>();
        const cards = Array.from(document.querySelectorAll(".jftiEf, div[data-review-id]"));
        for (const card of cards) {
          const el = card as HTMLElement;
          const autor =
            (el.querySelector(".d4r55") as HTMLElement | null)?.innerText?.trim() ||
            (el.getAttribute("aria-label") || "").trim();
          const ratingEl = el.querySelector('[role="img"][aria-label*="estrela" i], [role="img"][aria-label*="star" i]');
          const ratingAria = ratingEl?.getAttribute("aria-label") || "";
          const rm = ratingAria.match(/(\d(?:[.,]\d)?)/);
          const nota = rm ? rm[1] : "";
          const data = (el.querySelector(".rsqaWe") as HTMLElement | null)?.innerText?.trim() || "";
          const texto =
            (el.querySelector(".wiI7pd") as HTMLElement | null)?.innerText?.trim() ||
            el.innerText?.trim() ||
            "";
          if (!texto) continue;
          const sig = texto.slice(0, 80);
          if (seen.has(sig)) continue;
          seen.add(sig);

          const respostaDono = (el.querySelector(".CDe7pd") as HTMLElement | null)?.innerText?.trim() || undefined;
          const fotosCard: string[] = [];
          const seenCardKeys = new Set<string>();
          for (const btn of Array.from(el.querySelectorAll('button.Tya61d[style*="background-image"], img[src*="googleusercontent"], img[src*="ggpht"]'))) {
            const style = (btn as HTMLElement).getAttribute("style") || "";
            const m = style.match(/url\(([^)]+)\)/i);
            let raw = m ? m[1].replace(/^["']|["']$/g, "").trim() : ((btn as HTMLImageElement).src || "").trim();
            if (raw.startsWith("//")) raw = `https:${raw}`;
            if (raw && !/\/a-?\//i.test(raw)) {
              const dedupKey = raw.split("?")[0].split("=")[0];
              if (dedupKey && !seenCardKeys.has(dedupKey)) {
                seenCardKeys.add(dedupKey);
                fotosCard.push(raw);
              }
              if (dedupKey && !seenReviewPhotoKeys.has(dedupKey)) {
                seenReviewPhotoKeys.add(dedupKey);
                reviewPhotos.push(raw);
              }
            }
          }

          reviews.push({
            autor,
            nota,
            data,
            texto,
            fotos: fotosCard.length > 0 ? fotosCard : undefined,
            respostaDono,
          });
          if (reviews.length >= 25) break;
        }

        return { distribuicaoEstrelas, reviews, reviewPhotos };
      });
    }

    // FASE 4: Galeria de Fotos Completa do Estabelecimento
    // 4.1 Consulta direta e paginada ao serviço interno MapsPhotoService.ListEntityPhotos (rpcids=hspqX),
    // usando a mesma origem da página (`window.location.origin` + `X-Same-Domain: 1`) para evitar CORS
    // em domínios `.com.br` / `maps.google.com` e contornar o limite da visualização limitada.
    const galleryPhotos: string[] = [];
    const galleryPhotoKeyToIndex = new Map<string, number>();
    let rpcTotalPhotoCount: number | null = null;

    const recordGalleryPhoto = (rawUrl: string) => {
      const cleaned = rawUrl.trim().startsWith("//") ? `https:${rawUrl.trim()}` : rawUrl.trim();
      if (!isGooglePlacePhotoUrl(cleaned)) return;
      const key = getGooglePhotoBaseKey(cleaned);
      const existingIdx = galleryPhotoKeyToIndex.get(key);
      if (existingIdx !== undefined) {
        const prev = galleryPhotos[existingIdx];
        if (prev && !hasSignedOrSizedGoogleParams(prev) && hasSignedOrSizedGoogleParams(cleaned)) {
          galleryPhotos[existingIdx] = cleaned;
        }
        return;
      }
      galleryPhotoKeyToIndex.set(key, galleryPhotos.length);
      galleryPhotos.push(cleaned);
    };

    const pageContextInfo = await page
      .evaluate(() => {
        const canonicalEl = document.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
        const ogUrlEl = document.querySelector('meta[property="og:url"]') as HTMLMetaElement | null;
        const wizRaw = (window as unknown as { WIZ_global_data?: Record<string, unknown> }).WIZ_global_data;
        const wizSubset: Record<string, unknown> = {};
        if (wizRaw && typeof wizRaw === "object") {
          if (typeof wizRaw.cfb2h === "string") wizSubset.cfb2h = wizRaw.cfb2h;
          if (typeof wizRaw.FdrFJe === "string" || typeof wizRaw.FdrFJe === "number") {
            wizSubset.FdrFJe = wizRaw.FdrFJe;
          }
        }
        return {
          origin: window.location.origin,
          currentUrl: window.location.href,
          canonicalUrl: canonicalEl?.href || ogUrlEl?.content || "",
          html: document.documentElement.innerHTML,
          wizGlobalData: wizSubset,
        };
      })
      .catch(() => ({
        origin: "https://www.google.com",
        currentUrl: "",
        canonicalUrl: "",
        html: "",
        wizGlobalData: {} as Record<string, unknown>,
      }));

    const placeIdentifiers = extractPlaceIdentifiersFromSources({
      currentUrl: pageContextInfo.currentUrl,
      previewPlaceHexId,
      previewPlaceKgId,
      canonicalUrl: pageContextInfo.canonicalUrl,
      html: pageContextInfo.html,
    });

    if (placeIdentifiers.hexId) {
      const rpcUrl = buildMapsBatchExecuteRpcUrl(pageContextInfo.origin, {
        rpcId: "hspqX",
        hl: "pt-BR",
        wizGlobalData: pageContextInfo.wizGlobalData,
      });

      let cursor: string | null = null;
      for (let pageIdx = 0; pageIdx < 12; pageIdx++) {
        const kgPart = placeIdentifiers.kgId ? [[null, null, null, placeIdentifiers.kgId]] : null;
        const payload = [
          2,
          null,
          [placeIdentifiers.hexId, null, null, null, null, null, null, null, 0, null, null, null, null, null, kgPart],
          null,
          [
            null,
            [203, 100],
            [null, 20, cursor, null, 1],
            null,
            null,
            null,
            [[[1, 0, 3], [2, 1, 2], [2, 0, 3], [8, 0, 3], [10, 0, 3], [10, 1, 2], [10, 0, 4], [9, 1, 2]], 1],
            null,
            0,
            null,
            null,
            null,
            null,
            null,
            [[[[[[2]]], [195, 195], 20]]],
          ],
          ["S_LjasPVGrWf1sQPr_KN4Aw", null, null, null, null, null, 81, null, null, null, null, null, null, null, 16698],
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          [null, 1, null, 1],
        ];

        const outer = [[["hspqX", JSON.stringify(payload), null, "generic"]]];
        const reqBody = new URLSearchParams();
        reqBody.set("f.req", JSON.stringify(outer));

        const fetchResult = await page
          .evaluate(
            async (urlToCall: string, formBody: string) => {
              try {
                const parsedRpc = new URL(urlToCall, window.location.origin);
                const sameOriginUrl = new URL(
                  `${parsedRpc.pathname}${parsedRpc.search}`,
                  window.location.origin
                ).toString();
                const res = await fetch(sameOriginUrl, {
                  method: "POST",
                  credentials: "include",
                  headers: {
                    "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                    "X-Same-Domain": "1",
                  },
                  body: formBody,
                });
                const text = await res.text();
                return { ok: res.ok, status: res.status, text, error: "" };
              } catch (err) {
                return { ok: false, status: 0, text: "", error: String((err as Error)?.message || err) };
              }
            },
            rpcUrl,
            reqBody.toString()
          )
          .catch((err: unknown) => ({ ok: false, status: 0, text: "", error: String((err as Error)?.message || err) }));

        if (!fetchResult.ok || !fetchResult.text) {
          console.warn(
            `[MAPS-KIT] RPC hspqX falhou na página ${pageIdx + 1} (status=${fetchResult.status}): ${fetchResult.error || "resposta vazia"}`
          );
          break;
        }

        const parsedBatch = parseHspqXBatchExecuteResponse(fetchResult.text);
        if (parsedBatch.hadError && parsedBatch.urls.length === 0) {
          console.warn(
            `[MAPS-KIT] Parser batchexecute hspqX sem itens na página ${pageIdx + 1}: ${parsedBatch.errorReason || "erro desconhecido"}`
          );
          break;
        }

        if (parsedBatch.totalDeclared && !rpcTotalPhotoCount) {
          rpcTotalPhotoCount = parsedBatch.totalDeclared;
        }

        const beforeCount = galleryPhotoKeyToIndex.size;
        for (const u of parsedBatch.urls) {
          recordGalleryPhoto(u);
        }

        if (
          parsedBatch.urls.length === 0 ||
          galleryPhotoKeyToIndex.size === beforeCount ||
          !parsedBatch.nextCursor ||
          parsedBatch.nextCursor === cursor ||
          galleryPhotoKeyToIndex.size >= 120
        ) {
          break;
        }
        cursor = parsedBatch.nextCursor;
      }
    }

    // 4.2 Volta para a aba "Visão geral", abre a galeria ("Ver fotos" + aba "Todas") e rola
    // o container de fotos em múltiplas passadas coletando `!6s...`, `img[src]`, `background-image`
    // e respostas de rede até estabilizar.
    await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
      for (const t of tabs) {
        const label = (t.textContent || t.getAttribute("aria-label") || "").trim();
        if (/vis[aã]o geral|overview/i.test(label)) {
          (t as HTMLElement).click();
          break;
        }
      }
      for (const sc of Array.from(document.querySelectorAll("div.m6QErb"))) {
        (sc as HTMLElement).scrollTop = 0;
      }
    });
    await sleep(700);

    const photoBtnBox = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, [role="button"]')) as HTMLElement[];
      let target: HTMLElement | null = null;
      for (const b of btns) {
        const txt = `${b.innerText || ""} ${b.getAttribute("aria-label") || ""}`.trim();
        if (/ver fotos|todas as fotos|all photos|\d+\s*fotos?/i.test(txt)) {
          target = b;
          break;
        }
      }
      if (!target) {
        target = document.querySelector(
          'button.zEjzpe, button.ofKBgf, button.aoRNLd, button[jsaction*="heroHeaderImage"]'
        ) as HTMLElement | null;
      }
      if (!target) return null;
      target.scrollIntoView({ behavior: "instant", block: "center" });
      const r = target.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });

    if (photoBtnBox) {
      if (typeof page.mouse?.click === "function") {
        await page.mouse.click(photoBtnBox.x, photoBtnBox.y).catch(() => null);
      } else {
        await page
          .evaluate(() => {
            const btn = document.querySelector(
              'button.zEjzpe, button.ofKBgf, button.aoRNLd, button[jsaction*="heroHeaderImage"]'
            ) as HTMLElement | null;
            btn?.click();
          })
          .catch(() => null);
      }

      await page
        .waitForSelector('a.MIgS0d, a.OKAoZd, div.U39Pmb, [data-photo-index], [role="tab"]', { timeout: 6000 })
        .catch(() => null);
      await sleep(900);

      // Clica explicitamente na aba/botão "Todas" / "Ver fotos" para garantir a grade completa (não só lightbox único)
      const clickedAllPhotosTab = await page
        .evaluate(() => {
          const candidates = Array.from(
            document.querySelectorAll('[role="tab"], button, [role="button"]')
          ) as HTMLElement[];
          for (const el of candidates) {
            const label = (el.innerText || el.textContent || el.getAttribute("aria-label") || "").trim();
            if (/^(?:todas|all|todas as fotos|all photos|ver todas as fotos|galeria)$/i.test(label)) {
              el.click();
              return true;
            }
          }
          for (const el of candidates) {
            const aria = (el.getAttribute("aria-label") || "").trim();
            if (/todas as fotos|all photos|ver fotos/i.test(aria)) {
              el.click();
              return true;
            }
          }
          return false;
        })
        .catch(() => false);

      if (clickedAllPhotosTab) {
        await sleep(800);
      }

      const MAX_GALLERY_SCROLL_PASSES = 14;
      let stablePasses = 0;
      let prevTotalCollected = galleryPhotoKeyToIndex.size + networkPhotoKeyToIndex.size;

      for (let pass = 0; pass < MAX_GALLERY_SCROLL_PASSES; pass++) {
        const passSnapshot = await page
          .evaluate(() => {
            const urls: string[] = [];
            for (const a of Array.from(document.querySelectorAll("a[href]")) as HTMLAnchorElement[]) {
              const m = a.href.match(/!6s(https?[^!]+)/i);
              if (m && m[1]) {
                try {
                  urls.push(decodeURIComponent(m[1]));
                } catch {
                  // ignora falha de decode
                }
              }
            }
            const uMatch = window.location.href.match(/!6s(https?[^!]+)/i);
            if (uMatch && uMatch[1]) {
              try {
                urls.push(decodeURIComponent(uMatch[1]));
              } catch {
                // ignora falha de decode
              }
            }
            for (const el of Array.from(document.querySelectorAll('[style*="background-image"]'))) {
              const style = (el as HTMLElement).getAttribute("style") || "";
              const m = style.match(/url\(([^)]+)\)/i);
              if (m && m[1]) {
                let clean = m[1].replace(/^["']|["']$/g, "").trim();
                if (clean.startsWith("//")) clean = `https:${clean}`;
                if (
                  clean.startsWith("http") &&
                  (clean.includes("googleusercontent.com") || clean.includes("ggpht.com")) &&
                  !/\/a-?\//i.test(clean)
                ) {
                  urls.push(clean);
                }
              }
            }
            for (const img of Array.from(document.querySelectorAll('img[src*="googleusercontent"], img[src*="ggpht"]'))) {
              let clean = ((img as HTMLImageElement).src || "").trim();
              if (clean.startsWith("//")) clean = `https:${clean}`;
              if (clean.startsWith("http") && !/\/a-?\//i.test(clean)) {
                urls.push(clean);
              }
            }

            // Encontra o container scrollável real da galeria de fotos
            const findGalleryScroller = (): HTMLElement | null => {
              const explicit = document.querySelector(
                'div.m6QErb.DxyBCb[aria-label*="Foto" i], div.m6QErb.DxyBCb[aria-label*="Photo" i]'
              ) as HTMLElement | null;
              if (explicit && explicit.scrollHeight > explicit.clientHeight + 20) return explicit;

              const sampleTile = document.querySelector(
                'a.MIgS0d, a.OKAoZd, div.U39Pmb, [data-photo-index]'
              ) as HTMLElement | null;
              let cursorEl: HTMLElement | null = sampleTile?.parentElement || null;
              while (cursorEl && cursorEl !== document.body) {
                if (cursorEl.scrollHeight > cursorEl.clientHeight + 40) return cursorEl;
                cursorEl = cursorEl.parentElement;
              }

              const m6Candidates = Array.from(document.querySelectorAll("div.m6QErb.DxyBCb, div.m6QErb")) as HTMLElement[];
              let best: HTMLElement | null = null;
              for (const c of m6Candidates) {
                if (c.scrollHeight > c.clientHeight + 40 && (!best || c.scrollHeight > best.scrollHeight)) {
                  best = c;
                }
              }
              return best;
            };

            const scroller = findGalleryScroller();
            const beforeTop = scroller?.scrollTop ?? 0;
            const maxScrollable = scroller ? Math.max(0, scroller.scrollHeight - scroller.clientHeight) : 0;
            if (scroller) {
              const step = Math.max(1000, Math.round(scroller.clientHeight * 0.9));
              scroller.scrollBy(0, step);
              if (scroller.scrollTop === beforeTop && beforeTop < maxScrollable) {
                scroller.scrollTop = Math.min(maxScrollable, beforeTop + step);
              }
              scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 1200 }));
            }
            const afterTop = scroller?.scrollTop ?? 0;
            const atBottom = !scroller || afterTop >= Math.max(0, scroller.scrollHeight - scroller.clientHeight - 24);
            return { urls, moved: afterTop > beforeTop, atBottom };
          })
          .catch(() => ({ urls: [] as string[], moved: false, atBottom: true }));

        for (const u of passSnapshot.urls) {
          recordGalleryPhoto(u);
        }

        const totalCollected = galleryPhotoKeyToIndex.size + networkPhotoKeyToIndex.size;
        if (galleryPhotoKeyToIndex.size >= 120) break;

        if (totalCollected > prevTotalCollected) {
          stablePasses = 0;
          prevTotalCollected = totalCollected;
        } else {
          stablePasses += 1;
        }

        if (stablePasses >= 3 || (passSnapshot.atBottom && stablePasses >= 2)) {
          break;
        }

        await sleep(700);
      }
    }

    const combinedPhotos = [
      ...galleryPhotos,
      ...networkPhotoUrls,
      ...(overviewData.photos || []),
      ...(reviewsResult.reviewPhotos || []),
    ];

    return {
      ...overviewData,
      totalPhotoCount: rpcTotalPhotoCount ?? overviewData.totalPhotoCount,
      about: aboutTabResult.about || overviewData.about,
      attributes: aboutTabResult.attributes || overviewData.attributes,
      attributeSections: aboutTabResult.attributeSections,
      distribuicaoEstrelas:
        reviewsResult.distribuicaoEstrelas && Object.keys(reviewsResult.distribuicaoEstrelas).length > 0
          ? reviewsResult.distribuicaoEstrelas
          : overviewData.distribuicaoEstrelas,
      reviews:
        reviewsResult.reviews && reviewsResult.reviews.length > 0
          ? reviewsResult.reviews
          : overviewData.reviews,
      photos: combinedPhotos,
    };
  } catch (err) {
    console.warn("[MAPS-KIT] Aviso na extração ao vivo do Maps (usando fallback do banco):", (err as Error).message);
    return null;
  } finally {
    if (browser) {
      await browser.close().catch(() => { });
    }
  }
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

export function isSafeExternalPhotoUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  const normalized = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    if (isPrivateOrLocalHostname(parsed.hostname)) return false;
    if (net.isIP(parsed.hostname.replace(/^\[|\]$/g, "")) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

function extensionFromMime(mimeType: string): string {
  const lower = (mimeType || "").toLowerCase();
  if (lower.includes("png")) return "png";
  if (lower.includes("webp")) return "webp";
  return "jpg";
}

function isUniformDummyBuffer(buf: Buffer): boolean {
  if (buf.byteLength === 0) return true;
  const first = buf[0];
  for (let i = 1; i < buf.byteLength; i++) {
    if (buf[i] !== first) return false;
  }
  return true;
}

function hasRecognizableImageMagicBytes(buf: Buffer): boolean {
  if (buf.byteLength < 12) return false;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
  // WebP
  if (
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return true;
  }
  return false;
}

export interface JpegExifOrientationInfo {
  orientation: number;
  valueOffset: number;
  valueType: number;
  littleEndian: boolean;
}

/**
 * Parser leve (zero dependências npm) da tag EXIF Orientation (`0x0112`, valores 1..8)
 * em buffers JPEG (suporta ordem de bytes little-endian `"II"` e big-endian `"MM"`).
 */
export function parseJpegExifOrientationInfo(buf: Buffer): JpegExifOrientationInfo | null {
  if (!buf || buf.byteLength < 14) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;

  let offset = 2;
  while (offset + 2 <= buf.byteLength) {
    // Pula preenchimento 0xFF entre marcadores JPEG
    while (offset < buf.byteLength && buf[offset] !== 0xff) {
      offset++;
    }
    while (offset < buf.byteLength && buf[offset] === 0xff) {
      offset++;
    }
    if (offset >= buf.byteLength) break;

    const marker = buf[offset];
    offset += 1;

    // SOS (0xDA) ou EOI (0xD9): fim dos cabeçalhos
    if (marker === 0xda || marker === 0xd9) break;
    // Marcadores sem payload (SOI, TEM, RST0..RST7)
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (offset + 2 > buf.byteLength) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.byteLength) break;

    if (marker === 0xe1 && segLen >= 16) {
      const payloadStart = offset + 2;
      const payloadEnd = offset + segLen;
      // Verifica assinatura "Exif\0\0"
      if (
        buf[payloadStart] === 0x45 &&
        buf[payloadStart + 1] === 0x78 &&
        buf[payloadStart + 2] === 0x69 &&
        buf[payloadStart + 3] === 0x66 &&
        buf[payloadStart + 4] === 0x00 &&
        buf[payloadStart + 5] === 0x00
      ) {
        const tiffStart = payloadStart + 6;
        if (tiffStart + 8 <= payloadEnd) {
          const byteOrder = buf.toString("ascii", tiffStart, tiffStart + 2);
          if (byteOrder === "II" || byteOrder === "MM") {
            const littleEndian = byteOrder === "II";
            const readU16 = (pos: number) =>
              littleEndian ? buf.readUInt16LE(pos) : buf.readUInt16BE(pos);
            const readU32 = (pos: number) =>
              littleEndian ? buf.readUInt32LE(pos) : buf.readUInt32BE(pos);

            const magic = readU16(tiffStart + 2);
            if (magic === 0x002a) {
              const ifd0RelOffset = readU32(tiffStart + 4);
              const ifd0Offset = tiffStart + ifd0RelOffset;
              if (ifd0Offset >= tiffStart && ifd0Offset + 2 <= payloadEnd) {
                const entryCount = Math.min(readU16(ifd0Offset), 256);
                for (let i = 0; i < entryCount; i++) {
                  const entryOffset = ifd0Offset + 2 + i * 12;
                  if (entryOffset + 12 > payloadEnd) break;
                  const tag = readU16(entryOffset);
                  if (tag === 0x0112) {
                    const valueType = readU16(entryOffset + 2);
                    const valueOffset = entryOffset + 8;
                    let orientation = 1;
                    if (valueType === 3) {
                      orientation = readU16(valueOffset);
                    } else if (valueType === 4) {
                      orientation = readU32(valueOffset);
                    } else if (valueType === 1) {
                      orientation = buf[valueOffset];
                    }
                    if (orientation >= 1 && orientation <= 8) {
                      return { orientation, valueOffset, valueType, littleEndian };
                    }
                    return null;
                  }
                }
              }
            }
          }
        }
      }
    }

    offset += segLen;
  }

  return null;
}

/**
 * Retorna a orientação EXIF (`1..8`) de um buffer JPEG (1 = normal / não-JPEG / ausente).
 */
export function parseJpegExifOrientation(buf: Buffer): number {
  return parseJpegExifOrientationInfo(buf)?.orientation ?? 1;
}

/**
 * Retorna uma cópia do buffer JPEG com a tag EXIF Orientation sobrescrita para `1`,
 * impedindo dupla rotação quando o canvas do Chromium aplica a rotação explicitamente.
 */
export function neutralizeJpegExifOrientation(buf: Buffer): Buffer {
  const info = parseJpegExifOrientationInfo(buf);
  if (!info || info.orientation === 1) return buf;
  const copy = Buffer.from(buf);
  if (info.valueType === 3 && info.valueOffset + 2 <= copy.byteLength) {
    if (info.littleEndian) copy.writeUInt16LE(1, info.valueOffset);
    else copy.writeUInt16BE(1, info.valueOffset);
  } else if (info.valueType === 4 && info.valueOffset + 4 <= copy.byteLength) {
    if (info.littleEndian) copy.writeUInt32LE(1, info.valueOffset);
    else copy.writeUInt32BE(1, info.valueOffset);
  } else if (info.valueType === 1 && info.valueOffset < copy.byteLength) {
    copy[info.valueOffset] = 1;
  }
  return copy;
}

export function parseImageDimensions(
  buf: Buffer,
  mimeType = ""
): { width: number; height: number } | null {
  if (!buf || buf.byteLength < 12) return null;

  // PNG: signature + IHDR
  if (buf.byteLength >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0 && width < 65536 && height < 65536) {
      return { width, height };
    }
  }

  // GIF
  if (buf.byteLength >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width > 0 && height > 0) return { width, height };
  }

  // WebP (RIFF....WEBP)
  if (
    buf.byteLength >= 30 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8 " && buf.byteLength >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === "VP8L" && buf.byteLength >= 25) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === "VP8X" && buf.byteLength >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      if (width > 0 && height > 0) return { width, height };
    }
  }

  // JPEG (scan SOF0..SOF3) considerando transposição visual em EXIF Orientation 5..8
  if ((buf[0] === 0xff && buf[1] === 0xd8) || mimeType.toLowerCase().includes("jpeg")) {
    if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    const exifOrientation = parseJpegExifOrientation(buf);
    const swapsAxes = exifOrientation >= 5 && exifOrientation <= 8;
    let offset = 2;
    while (offset + 9 < buf.byteLength) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buf[offset + 1];
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (offset + 4 > buf.byteLength) break;
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 9 <= buf.byteLength) {
          const rawHeight = buf.readUInt16BE(offset + 5);
          const rawWidth = buf.readUInt16BE(offset + 7);
          if (rawWidth > 0 && rawHeight > 0) {
            return swapsAxes
              ? { width: rawHeight, height: rawWidth }
              : { width: rawWidth, height: rawHeight };
          }
        }
        break;
      }
      offset += 2 + segLen;
    }
  }

  return null;
}

export function computeAspectRatioInfo(
  width: number | null,
  height: number | null
): {
  aspectRatio: string | null;
  aspectRatioNumber: number | null;
  orientation: "landscape" | "portrait" | "square" | "unknown";
} {
  if (!width || !height || width <= 0 || height <= 0) {
    return { aspectRatio: null, aspectRatioNumber: null, orientation: "unknown" };
  }
  const ratio = Number((width / height).toFixed(2));
  const orientation: "landscape" | "portrait" | "square" =
    Math.abs(width - height) <= Math.max(width, height) * 0.06
      ? "square"
      : width > height
        ? "landscape"
        : "portrait";

  const knownRatios: Array<[number, string]> = [
    [1, "1:1"],
    [4 / 3, "4:3"],
    [3 / 2, "3:2"],
    [16 / 9, "16:9"],
    [3 / 4, "3:4"],
    [2 / 3, "2:3"],
    [4 / 5, "4:5"],
    [9 / 16, "9:16"],
  ];
  let matchedLabel: string | null = null;
  for (const [val, label] of knownRatios) {
    if (Math.abs(ratio - val) <= 0.08) {
      matchedLabel = label;
      break;
    }
  }
  return {
    aspectRatio: matchedLabel || ratio.toFixed(2),
    aspectRatioNumber: ratio,
    orientation,
  };
}

function inferPhotoCategory(
  origin: PhotoOrigin,
  orientation: "landscape" | "portrait" | "square" | "unknown",
  oneBasedIndex: number
): PhotoCategory {
  if (origin === "instagram_avatar" || origin === "whatsapp_profile") {
    return "logo_perfil";
  }
  if (origin === "instagram_post") {
    return "produto_servico";
  }
  if (oneBasedIndex === 1 || (oneBasedIndex <= 3 && orientation === "landscape")) {
    return "fachada_ambiente";
  }
  if (orientation === "portrait") {
    return "produto_servico";
  }
  return "geral";
}

function computeBufferSha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isGoogleImageHostUrl(rawUrl: string): boolean {
  const lower = rawUrl.toLowerCase();
  return (
    lower.includes("googleusercontent.com") ||
    lower.includes("ggpht.com") ||
    lower.includes("googleapis.com")
  );
}

/**
 * Faz o download de uma foto (Google Maps, Instagram ou WhatsApp) tentando alta resolução
 * quando aplicável e extraindo SHA-256, dimensões e proporção.
 */
export async function downloadSingleGooglePhoto(
  rawUrl: string,
  index: number,
  fetchImpl: typeof fetch = fetch,
  origin: PhotoOrigin = "google_maps"
): Promise<DownloadedPhotoInfo | null> {
  const isGoogle = isGoogleImageHostUrl(rawUrl);
  const candidates = isGoogle ? toHighResGooglePhotoUrls(rawUrl) : [rawUrl.trim()];
  const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;

  for (const candidateUrl of candidates) {
    try {
      const headers: Record<string, string> = {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "image/jpeg,image/png,image/webp,image/*,*/*;q=0.8",
      };
      if (isGoogle) {
        headers.Referer = "https://www.google.com/";
      }

      const response = await fetchImpl(candidateUrl, {
        signal: AbortSignal.timeout(12000),
        headers,
      });
      if (!response.ok) continue;
      const contentType = response.headers.get("content-type") || "image/jpeg";
      if (!contentType.toLowerCase().startsWith("image/")) continue;
      const arrayBuf = await response.arrayBuffer();
      const buf = Buffer.from(arrayBuf);
      // Ignora placeholders minúsculos (< 800 bytes) ou payloads abusivos (> 10MB)
      if (buf.byteLength < 800 || buf.byteLength > MAX_DOWNLOAD_BYTES) continue;

      const sha256 = computeBufferSha256(buf);
      const dims = parseImageDimensions(buf, contentType);
      const ratioInfo = computeAspectRatioInfo(dims?.width ?? null, dims?.height ?? null);
      const ext = extensionFromMime(contentType);
      const numStr = String(index + 1).padStart(2, "0");

      return {
        fileName: `foto-${numStr}.${ext}`,
        originalUrl: rawUrl,
        resolvedUrl: candidateUrl,
        mimeType: contentType,
        sizeBytes: buf.byteLength,
        data: buf,
        sha256,
        origin,
        category: inferPhotoCategory(origin, ratioInfo.orientation, index + 1),
        width: dims?.width ?? null,
        height: dims?.height ?? null,
        aspectRatio: ratioInfo.aspectRatio,
        aspectRatioNumber: ratioInfo.aspectRatioNumber,
        orientation: ratioInfo.orientation,
        optimized: false,
      };
    } catch {
      // Tenta próximo candidato de resolução
    }
  }
  return null;
}

export const MAPS_KIT_HARDENED_CHROMIUM_ARGS: readonly string[] = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--no-zygote",
  "--no-first-run",
  "--disable-crash-reporter",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-gpu",
];

const MAPS_KIT_CHROMIUM_LAUNCH_TIMEOUT_MS = 35_000;
const MAPS_KIT_CHROMIUM_PROTOCOL_TIMEOUT_MS = 45_000;
const MAPS_KIT_CHROMIUM_PAGE_TIMEOUT_MS = 25_000;
const MAPS_KIT_CHROMIUM_CLOSE_TIMEOUT_MS = 5_000;

let activeMapsKitBrowsers = 0;
const mapsKitBrowserQueue: Array<() => void> = [];

function getMapsKitBrowserMaxConcurrency(): number {
  const parsed = Number.parseInt(process.env.BROWSER_MAX_CONCURRENCY || "1", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

async function withMapsKitBrowserSemaphore<T>(fn: () => Promise<T>): Promise<T> {
  const limit = getMapsKitBrowserMaxConcurrency();
  if (activeMapsKitBrowsers >= limit) {
    await new Promise<void>((resolve) => {
      mapsKitBrowserQueue.push(resolve);
    });
  }
  activeMapsKitBrowsers += 1;
  try {
    return await fn();
  } finally {
    activeMapsKitBrowsers = Math.max(0, activeMapsKitBrowsers - 1);
    const next = mapsKitBrowserQueue.shift();
    if (next) next();
  }
}

export function buildMapsKitHardenedChromiumEnv(
  tmpDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env
): Record<string, string | undefined> {
  return {
    ...baseEnv,
    HOME: tmpDir,
    XDG_CONFIG_HOME: tmpDir,
    XDG_CACHE_HOME: tmpDir,
    CHROME_CRASHPAD_PIPE_NAME: "",
  };
}

export function buildMapsKitChromiumLaunchOptions(executablePath: string, userDataDir: string): {
  headless: true;
  executablePath: string;
  userDataDir: string;
  env: Record<string, string | undefined>;
  args: string[];
  timeout: number;
  protocolTimeout: number;
} {
  return {
    headless: true,
    executablePath,
    userDataDir,
    env: buildMapsKitHardenedChromiumEnv(userDataDir),
    args: [...MAPS_KIT_HARDENED_CHROMIUM_ARGS],
    timeout: MAPS_KIT_CHROMIUM_LAUNCH_TIMEOUT_MS,
    protocolTimeout: MAPS_KIT_CHROMIUM_PROTOCOL_TIMEOUT_MS,
  };
}

async function closeMapsKitBrowserWithTimeout(
  browser: { close(): Promise<void>; process?: () => { kill?: (sig?: NodeJS.Signals | number) => boolean } | null } | null | undefined,
  timeoutMs = MAPS_KIT_CHROMIUM_CLOSE_TIMEOUT_MS
): Promise<void> {
  if (!browser) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  try {
    await Promise.race([
      browser
        .close()
        .catch(() => {})
        .finally(() => {
          closed = true;
        }),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          if (!closed) {
            try {
              browser.process?.()?.kill?.("SIGKILL");
            } catch {
              // ignore kill errors
            }
          }
          resolve();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface HardenedMapsKitChromiumHandle {
  browser: Awaited<ReturnType<typeof import("puppeteer-core")["default"]["launch"]>>;
  userDataDir: string;
  close: () => Promise<void>;
}

async function launchHardenedMapsKitChromium(
  executablePath: string
): Promise<HardenedMapsKitChromiumHandle> {
  const userDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "maps-kit-chromium-"));
  let browser: Awaited<ReturnType<typeof import("puppeteer-core")["default"]["launch"]>> | null = null;

  const cleanupDir = async () => {
    await fs.promises
      .rm(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
      .catch(() => {});
  };

  try {
    const puppeteerCore = await import("puppeteer-core");
    browser = await puppeteerCore.default.launch(
      buildMapsKitChromiumLaunchOptions(executablePath, userDataDir)
    );
    let closedOnce = false;
    return {
      browser,
      userDataDir,
      close: async () => {
        if (closedOnce) return;
        closedOnce = true;
        try {
          await closeMapsKitBrowserWithTimeout(browser, MAPS_KIT_CHROMIUM_CLOSE_TIMEOUT_MS);
        } finally {
          await cleanupDir();
        }
      },
    };
  } catch (err) {
    if (browser) {
      await closeMapsKitBrowserWithTimeout(browser, MAPS_KIT_CHROMIUM_CLOSE_TIMEOUT_MS);
    }
    await cleanupDir();
    throw err;
  }
}

const OPTIMIZE_AND_ROTATE_IMAGE_SCRIPT = `(async function(src, maxDim, keepPng, exifOrientation) {
  var img = new Image();
  await new Promise(function(resolve, reject) {
    img.onload = function() { resolve(); };
    img.onerror = function() { reject(new Error("img load error")); };
    img.src = src;
  });
  var nw = img.naturalWidth || 1;
  var nh = img.naturalHeight || 1;
  var scale = Math.min(1, maxDim / Math.max(nw, nh));
  var dw = Math.max(1, Math.round(nw * scale));
  var dh = Math.max(1, Math.round(nh * scale));
  var swaps = exifOrientation >= 5 && exifOrientation <= 8;
  var targetW = swaps ? dh : dw;
  var targetH = swaps ? dw : dh;
  var canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  var ctx = canvas.getContext("2d");
  if (!ctx) return null;
  switch (exifOrientation) {
    case 2: ctx.transform(-1, 0, 0, 1, dw, 0); break;
    case 3: ctx.transform(-1, 0, 0, -1, dw, dh); break;
    case 4: ctx.transform(1, 0, 0, -1, 0, dh); break;
    case 5: ctx.transform(0, 1, 1, 0, 0, 0); break;
    case 6: ctx.transform(0, 1, -1, 0, dh, 0); break;
    case 7: ctx.transform(0, -1, -1, 0, dh, dw); break;
    case 8: ctx.transform(0, -1, 1, 0, 0, dw); break;
    default: break;
  }
  ctx.drawImage(img, 0, 0, dw, dh);
  var hasAlpha = false;
  if (keepPng && exifOrientation === 1) {
    var px = ctx.getImageData(0, 0, targetW, targetH).data;
    for (var i = 3; i < px.length; i += 4) {
      if (px[i] < 250) {
        hasAlpha = true;
        break;
      }
    }
  }
  var quality = exifOrientation > 1 ? 0.88 : 0.84;
  var outUrl = hasAlpha ? canvas.toDataURL("image/png") : canvas.toDataURL("image/jpeg", quality);
  return { outUrl: outUrl, width: targetW, height: targetH, png: hasAlpha };
})`;

export interface PhotoCanvasQualityMetrics {
  width: number;
  height: number;
  topBarUniform: boolean;
  topBarDark: boolean;
  topBarWhite: boolean;
  bottomBarUniform: boolean;
  bottomBarDark: boolean;
  bottomBarWhite: boolean;
  leftBarUniform: boolean;
  rightBarUniform: boolean;
  leftRightExtreme: boolean;
  /** Pill horizontal clara (barra home do iPhone) centralizada sobre faixa inferior escura uniforme (ou escura sobre clara). */
  hasPhoneHomeIndicator: boolean;
  /** Fração aproximada da altura ocupada por tarja uniforme superior + inferior (0..1). */
  verticalLetterboxRatio: number;
  /** Fração aproximada da largura ocupada por tarja uniforme esquerda + direita (0..1). */
  horizontalLetterboxRatio: number;
}

export interface PhotoQualityClassification {
  isScreenshotOrLetterboxed: boolean;
  excludeFromHero: boolean;
  reasons: string[];
}

/**
 * Classificador puro para descartar/rebaixar prints de celular (iPhone/Android com barra home ou status bar)
 * e fotos com tarjas pretas/brancas pesadas antes da galeria do site.
 * Conservador: evita falsos positivos em fotos escuras ou com fundo branco limpo.
 */
export function classifyPhotoCanvasMetrics(
  metrics: PhotoCanvasQualityMetrics
): PhotoQualityClassification {
  const reasons: string[] = [];
  const ratio = metrics.height > 0 && metrics.width > 0 ? metrics.height / metrics.width : 1;
  const isPhonePortrait = ratio >= 1.72 && ratio <= 2.4;

  if (metrics.hasPhoneHomeIndicator && (metrics.bottomBarDark || metrics.bottomBarWhite)) {
    reasons.push("print de celular detectado (barra home inferior)");
  }

  const hasDualVerticalBars =
    metrics.topBarUniform &&
    metrics.bottomBarUniform &&
    ((metrics.topBarDark && metrics.bottomBarDark) || (metrics.topBarWhite && metrics.bottomBarWhite));

  if (hasDualVerticalBars && metrics.verticalLetterboxRatio >= 0.14) {
    reasons.push(
      isPhonePortrait
        ? "print de tela / tarjas verticais uniformes"
        : "tarjas horizontais superiores/inferiores (letterbox)"
    );
  } else if (
    isPhonePortrait &&
    ((metrics.topBarUniform && (metrics.topBarDark || metrics.topBarWhite)) ||
      (metrics.bottomBarUniform && (metrics.bottomBarDark || metrics.bottomBarWhite))) &&
    metrics.verticalLetterboxRatio >= 0.08
  ) {
    reasons.push("proporção de print de celular com barra uniforme");
  }

  if (
    metrics.leftBarUniform &&
    metrics.rightBarUniform &&
    metrics.leftRightExtreme &&
    metrics.horizontalLetterboxRatio >= 0.16
  ) {
    reasons.push("tarjas laterais uniformes (pillarbox)");
  }

  const flagged = reasons.length > 0;
  return {
    isScreenshotOrLetterboxed: flagged,
    excludeFromHero: flagged,
    reasons,
  };
}

const INSPECT_PHOTO_QUALITY_SCRIPT = `(async function(src) {
  var img = new Image();
  await new Promise(function(resolve, reject) {
    img.onload = function() { resolve(); };
    img.onerror = function() { reject(new Error("img load error")); };
    img.src = src;
  });
  var nw = img.naturalWidth || 1;
  var nh = img.naturalHeight || 1;
  var maxSample = 180;
  var scale = Math.min(1, maxSample / Math.max(nw, nh));
  var sw = Math.max(24, Math.round(nw * scale));
  var sh = Math.max(24, Math.round(nh * scale));
  var canvas = document.createElement("canvas");
  canvas.width = sw;
  canvas.height = sh;
  var ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, sw, sh);
  var data = ctx.getImageData(0, 0, sw, sh).data;

  function rowStats(y) {
    var sum = 0, sumSq = 0, rSum = 0, gSum = 0, bSum = 0;
    for (var x = 0; x < sw; x++) {
      var idx = (y * sw + x) * 4;
      var r = data[idx], g = data[idx + 1], b = data[idx + 2];
      var lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sum += lum; sumSq += lum * lum;
      rSum += r; gSum += g; bSum += b;
    }
    var avg = sum / sw;
    var variance = Math.max(0, sumSq / sw - avg * avg);
    return { avg: avg, std: Math.sqrt(variance), r: rSum / sw, g: gSum / sw, b: bSum / sw };
  }

  function colStats(x) {
    var sum = 0, sumSq = 0;
    for (var y = 0; y < sh; y++) {
      var idx = (y * sw + x) * 4;
      var lum = 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
      sum += lum; sumSq += lum * lum;
    }
    var avg = sum / sh;
    var variance = Math.max(0, sumSq / sh - avg * avg);
    return { avg: avg, std: Math.sqrt(variance) };
  }

  var topBand = 0;
  var topDarkCount = 0;
  var topWhiteCount = 0;
  for (var yt = 0; yt < Math.floor(sh * 0.22); yt++) {
    var rs = rowStats(yt);
    if (rs.std <= 9 && (rs.avg <= 24 || rs.avg >= 244)) {
      topBand++;
      if (rs.avg <= 24) topDarkCount++;
      if (rs.avg >= 244) topWhiteCount++;
    } else if (topBand > 0 || yt >= 2) {
      break;
    }
  }

  var botBand = 0;
  var botDarkCount = 0;
  var botWhiteCount = 0;
  for (var yb = sh - 1; yb >= Math.ceil(sh * 0.78); yb--) {
    var rb = rowStats(yb);
    if (rb.std <= 14 && (rb.avg <= 26 || rb.avg >= 240)) {
      botBand++;
      if (rb.avg <= 26) botDarkCount++;
      if (rb.avg >= 240) botWhiteCount++;
    } else if (botBand > 0 || yb <= sh - 3) {
      break;
    }
  }

  // Detecta iPhone home indicator: risco horizontal fino centralizado dentro de uma faixa inferior uniforme
  var hasHomeIndicator = false;
  var botDark = botDarkCount >= Math.max(3, Math.floor(sh * 0.04));
  var botWhite = botWhiteCount >= Math.max(3, Math.floor(sh * 0.04));
  if (botDark || botWhite) {
    var searchStart = Math.max(Math.floor(sh * 0.88), sh - Math.max(12, Math.floor(sh * 0.12)));
    for (var yi = searchStart; yi < sh - 1; yi++) {
      var contrastRun = 0;
      var maxRun = 0;
      var leftEdge = 0, rightEdge = 0, curLeft = -1;
      var edgeNoise = 0;
      for (var xi = 0; xi < sw; xi++) {
        var idxI = (yi * sw + xi) * 4;
        var lumI = 0.2126 * data[idxI] + 0.7152 * data[idxI + 1] + 0.0722 * data[idxI + 2];
        var isPillPixel = botDark ? lumI >= 165 : lumI <= 90;
        if (xi < sw * 0.2 || xi > sw * 0.8) {
          if (isPillPixel) edgeNoise++;
        }
        if (isPillPixel) {
          if (curLeft < 0) curLeft = xi;
          contrastRun++;
          if (contrastRun > maxRun) {
            maxRun = contrastRun;
            leftEdge = curLeft;
            rightEdge = xi;
          }
        } else {
          curLeft = -1;
          contrastRun = 0;
        }
      }
      var runFrac = maxRun / sw;
      var centered = Math.abs(((leftEdge + rightEdge) / 2) - sw / 2) <= sw * 0.08;
      if (runFrac >= 0.22 && runFrac <= 0.48 && centered && edgeNoise <= 1) {
        hasHomeIndicator = true;
        break;
      }
    }
  }

  var leftBand = 0, leftExtremeCount = 0;
  for (var xl = 0; xl < Math.floor(sw * 0.22); xl++) {
    var cl = colStats(xl);
    if (cl.std <= 9 && (cl.avg <= 22 || cl.avg >= 246)) {
      leftBand++; leftExtremeCount++;
    } else if (leftBand > 0 || xl >= 2) {
      break;
    }
  }
  var rightBand = 0, rightExtremeCount = 0;
  for (var xr = sw - 1; xr >= Math.ceil(sw * 0.78); xr--) {
    var cr = colStats(xr);
    if (cr.std <= 9 && (cr.avg <= 22 || cr.avg >= 246)) {
      rightBand++; rightExtremeCount++;
    } else if (rightBand > 0 || xr <= sw - 3) {
      break;
    }
  }

  var minBandH = Math.max(4, Math.floor(sh * 0.05));
  var minBandW = Math.max(4, Math.floor(sw * 0.06));
  return {
    width: nw,
    height: nh,
    topBarUniform: topBand >= minBandH,
    topBarDark: topDarkCount >= minBandH,
    topBarWhite: topWhiteCount >= minBandH,
    bottomBarUniform: botBand >= minBandH,
    bottomBarDark: botDarkCount >= minBandH,
    bottomBarWhite: botWhiteCount >= minBandH,
    leftBarUniform: leftBand >= minBandW,
    rightBarUniform: rightBand >= minBandW,
    leftRightExtreme: leftExtremeCount >= minBandW && rightExtremeCount >= minBandW,
    hasPhoneHomeIndicator: hasHomeIndicator,
    verticalLetterboxRatio: (topBand + botBand) / sh,
    horizontalLetterboxRatio: (leftBand + rightBand) / sw
  };
})`;

/**
 * Seleciona e reordena fotos garantindo que prints de celular/tarjas pesadas não poluam a galeria.
 * Preserva sempre pelo menos `minCleanPhotos` (padrão 6) caso a filtragem deixasse o acervo vazio.
 */
export function filterOrDemoteLowQualityPhotos(
  photos: DownloadedPhotoInfo[],
  minCleanPhotos = 6
): { photos: DownloadedPhotoInfo[]; excludedCount: number; demotedCount: number } {
  const clean: DownloadedPhotoInfo[] = [];
  const flagged: DownloadedPhotoInfo[] = [];
  for (const photo of photos) {
    // Nunca descarta avatar/logo do perfil no filtro de galeria
    const isProfileOrigin =
      photo.origin === "instagram_avatar" || photo.origin === "whatsapp_profile";
    if (!isProfileOrigin && photo.isScreenshotOrLetterboxed) {
      flagged.push(photo);
    } else {
      clean.push(photo);
    }
  }
  if (flagged.length === 0) {
    return { photos, excludedCount: 0, demotedCount: 0 };
  }
  if (clean.length >= minCleanPhotos) {
    return { photos: clean, excludedCount: flagged.length, demotedCount: 0 };
  }
  // Acervo pequeno: rebaixa para o final mantendo aviso `excludeFromHero: true`
  return { photos: [...clean, ...flagged], excludedCount: 0, demotedCount: flagged.length };
}

export async function optimizeOversizedPhotosWithChromium(
  photos: DownloadedPhotoInfo[],
  maxBytes: number,
  maxDimension: number,
  opts?: { inspectQuality?: boolean }
): Promise<DownloadedPhotoInfo[]> {
  const inspectQuality = opts?.inspectQuality === true;
  const needsProcessing = photos.some((p) => {
    if (!hasRecognizableImageMagicBytes(p.data)) return false;
    const exifOrientation = parseJpegExifOrientation(p.data);
    return (
      inspectQuality ||
      exifOrientation > 1 ||
      p.sizeBytes > maxBytes ||
      (p.width && p.width > maxDimension) ||
      (p.height && p.height > maxDimension)
    );
  });
  if (!needsProcessing) return photos;

  const executablePath = findChromeExecutable();
  if (!executablePath) return photos;

  return withMapsKitBrowserSemaphore(async () => {
    let handle: HardenedMapsKitChromiumHandle | null = null;
    try {
      handle = await launchHardenedMapsKitChromium(executablePath);
      const page = await handle.browser.newPage();
      page.setDefaultTimeout(MAPS_KIT_CHROMIUM_PAGE_TIMEOUT_MS);
      page.setDefaultNavigationTimeout(MAPS_KIT_CHROMIUM_PAGE_TIMEOUT_MS);

      const updated: DownloadedPhotoInfo[] = [];
      for (const photo of photos) {
        const hasMagic = hasRecognizableImageMagicBytes(photo.data);
        const exifOrientation = hasMagic ? parseJpegExifOrientation(photo.data) : 1;
        const needsExifRotation = exifOrientation > 1;
        const oversized =
          hasMagic &&
          (photo.sizeBytes > maxBytes ||
            (photo.width && photo.width > maxDimension) ||
            (photo.height && photo.height > maxDimension));

        let nextPhoto = photo;

        if (needsExifRotation || oversized) {
          try {
            // Neutraliza a tag EXIF na entrada para impedir dupla rotação pelo Chromium
            const inputBuf = needsExifRotation
              ? neutralizeJpegExifOrientation(photo.data)
              : photo.data;
            const dataUri = `data:${photo.mimeType};base64,${inputBuf.toString("base64")}`;
            const keepPng = photo.mimeType === "image/png" && !needsExifRotation;
            const resized = (await page.evaluate(
              `${OPTIMIZE_AND_ROTATE_IMAGE_SCRIPT}(${JSON.stringify(dataUri)}, ${JSON.stringify(maxDimension)}, ${JSON.stringify(keepPng)}, ${JSON.stringify(exifOrientation)})`
            )) as { outUrl: string; width: number; height: number; png?: boolean } | null;

            if (resized?.outUrl) {
              const base64Part = resized.outUrl.split(",")[1] || "";
              const optBuf = Buffer.from(base64Part, "base64");
              // Em rotação EXIF aceita o buffer re-encodado mesmo se maior que o original para garantir foto em pé
              const acceptableSize = needsExifRotation
                ? optBuf.byteLength >= 800
                : optBuf.byteLength >= 800 && optBuf.byteLength < photo.sizeBytes;
              if (acceptableSize) {
                const ratioInfo = computeAspectRatioInfo(resized.width, resized.height);
                nextPhoto = {
                  ...photo,
                  mimeType: resized.png ? "image/png" : "image/jpeg",
                  sizeBytes: optBuf.byteLength,
                  data: optBuf,
                  sha256: computeBufferSha256(optBuf),
                  width: resized.width,
                  height: resized.height,
                  aspectRatio: ratioInfo.aspectRatio,
                  aspectRatioNumber: ratioInfo.aspectRatioNumber,
                  orientation: ratioInfo.orientation,
                  optimized: true,
                };
              }
            }
          } catch (err) {
            console.warn(
              `[lead-maps-kit] Falha ao processar/rotacionar ${photo.fileName}:`,
              err instanceof Error ? err.message : String(err)
            );
          }
        }

        if (inspectQuality && hasMagic && nextPhoto.origin !== "instagram_avatar" && nextPhoto.origin !== "whatsapp_profile") {
          try {
            const qaUri = `data:${nextPhoto.mimeType};base64,${nextPhoto.data.toString("base64")}`;
            const metrics = (await page.evaluate(
              `${INSPECT_PHOTO_QUALITY_SCRIPT}(${JSON.stringify(qaUri)})`
            )) as PhotoCanvasQualityMetrics | null;
            if (metrics) {
              const cls = classifyPhotoCanvasMetrics(metrics);
              if (cls.isScreenshotOrLetterboxed) {
                nextPhoto = {
                  ...nextPhoto,
                  isScreenshotOrLetterboxed: true,
                  excludeFromHero: true,
                  qualityWarning: cls.reasons.join("; "),
                };
              }
            }
          } catch {
            // Falha pontual no canvas nunca bloqueia a foto
          }
        }

        updated.push(nextPhoto);
      }
      return updated;
    } catch (err) {
      console.warn(
        "[lead-maps-kit] Falha no Chromium ao otimizar/rotacionar fotos:",
        err instanceof Error ? err.message : String(err)
      );
      return photos;
    } finally {
      if (handle) {
        await handle.close().catch(() => {});
      }
    }
  });
}

export interface DownloadAllPlacePhotosOptions {
  originByUrl?: Record<string, PhotoOrigin>;
  optimize?: boolean;
  maxPhotoBytes?: number;
  maxPhotoDimension?: number;
}

/**
 * Baixa todas as fotos do estabelecimento em lotes paralelos controlados,
 * deduplicando por hash SHA-256 e extraindo catálogo técnico.
 */
export async function downloadAllPlacePhotos(
  photoUrls: string[],
  maxPhotos = 120,
  fetchImpl: typeof fetch = fetch,
  opts?: DownloadAllPlacePhotosOptions
): Promise<DownloadedPhotoInfo[]> {
  const capped = photoUrls.slice(0, maxPhotos);
  const downloaded: DownloadedPhotoInfo[] = [];
  const seenHashes = new Set<string>();
  const CONCURRENCY = 10;

  for (let i = 0; i < capped.length; i += CONCURRENCY) {
    const chunk = capped.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      chunk.map((url, idx) =>
        downloadSingleGooglePhoto(
          url,
          i + idx,
          fetchImpl,
          opts?.originByUrl?.[url] || "google_maps"
        )
      )
    );
    for (const item of results) {
      if (!item) continue;
      // Deduplicação determinística por SHA-256 do conteúdo binário real
      if (!isUniformDummyBuffer(item.data)) {
        const hash = item.sha256 || computeBufferSha256(item.data);
        if (seenHashes.has(hash)) continue;
        seenHashes.add(hash);
      }
      downloaded.push(item);
    }
  }

  const shouldOptimize =
    opts?.optimize ?? (process.env.NODE_ENV !== "test");
  const processedRaw = shouldOptimize
    ? await optimizeOversizedPhotosWithChromium(
        downloaded,
        opts?.maxPhotoBytes ?? 900 * 1024,
        opts?.maxPhotoDimension ?? 1600,
        { inspectQuality: true }
      )
    : downloaded;
  const screened = shouldOptimize
    ? filterOrDemoteLowQualityPhotos(processedRaw, 6)
    : { photos: processedRaw, excludedCount: 0, demotedCount: 0 };
  if (screened.excludedCount > 0 || screened.demotedCount > 0) {
    console.info(
      `[lead-maps-kit] Filtro pré-galeria: ${screened.excludedCount} print(s)/tarja(s) removido(s), ${screened.demotedCount} rebaixado(s).`
    );
  }
  const processed = screened.photos;

  // Renumera sequencialmente caso alguma URL tenha falhado ou sido deduplicada
  return processed.map((item, idx) => {
    const ext = extensionFromMime(item.mimeType);
    const numStr = String(idx + 1).padStart(2, "0");
    const origin: PhotoOrigin = item.origin || "google_maps";
    const orientation = item.orientation || "unknown";
    return {
      ...item,
      fileName: `foto-${numStr}.${ext}`,
      origin,
      category: inferPhotoCategory(origin, orientation, idx + 1),
    };
  });
}

export interface BuildPhotosCatalogOptions {
  handle?: string;
  sourceLayer?: InstagramRecentPostsSourceLayer;
  instagramPosts?: InstagramRecentPost[];
  captionByUrl?: Record<string, string>;
  visualStyleHints?: string[];
}

export function buildPhotosCatalog(
  photos: DownloadedPhotoInfo[],
  leadName: string,
  opts?: BuildPhotosCatalogOptions,
): PhotosCatalogDocument {
  const sourcesSummary: Record<PhotoOrigin, number> = {
    google_maps: 0,
    instagram_avatar: 0,
    instagram_post: 0,
    whatsapp_profile: 0,
  };

  const postByUrl = new Map<string, InstagramRecentPost>();
  for (const post of opts?.instagramPosts || []) {
    if (post.imageUrl) postByUrl.set(post.imageUrl.split("#")[0], post);
  }

  const igCaptions: PhotosCatalogInstagramContext["captions"] = [];

  const entries: PhotoCatalogEntry[] = photos.map((p, idx) => {
    const origin: PhotoOrigin = p.origin || "google_maps";
    sourcesSummary[origin] = (sourcesSummary[origin] || 0) + 1;
    const width = p.width ?? null;
    const height = p.height ?? null;
    const ratioInfo = computeAspectRatioInfo(width, height);
    const matchedPost =
      postByUrl.get(p.originalUrl.split("#")[0]) ||
      postByUrl.get(p.resolvedUrl.split("#")[0]);
    const caption =
      matchedPost?.caption ||
      opts?.captionByUrl?.[p.originalUrl] ||
      opts?.captionByUrl?.[p.resolvedUrl] ||
      undefined;
    const publishedAt = matchedPost?.timestamp || undefined;
    const permalink = matchedPost?.permalink || undefined;

    if (caption && origin === "instagram_post") {
      igCaptions.push({
        fileName: p.fileName,
        caption,
        timestamp: publishedAt || "",
        permalink: permalink ?? null,
      });
    }

    return {
      index: idx + 1,
      fileName: p.fileName,
      relativePath: `fotos/${p.fileName}`,
      origin,
      category: p.category || inferPhotoCategory(origin, ratioInfo.orientation, idx + 1),
      width,
      height,
      aspectRatio: p.aspectRatio ?? ratioInfo.aspectRatio,
      aspectRatioNumber: p.aspectRatioNumber ?? ratioInfo.aspectRatioNumber,
      orientation: p.orientation ?? ratioInfo.orientation,
      mimeType: p.mimeType,
      sizeBytes: p.sizeBytes,
      sha256: p.sha256 || computeBufferSha256(p.data),
      originalUrl: p.originalUrl,
      resolvedUrl: p.resolvedUrl,
      optimized: Boolean(p.optimized),
      ...(caption ? { caption } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(permalink ? { permalink } : {}),
      ...(p.isScreenshotOrLetterboxed ? { isScreenshotOrLetterboxed: true } : {}),
      ...(p.excludeFromHero ? { excludeFromHero: true } : {}),
      ...(p.qualityWarning ? { qualityWarning: p.qualityWarning } : {}),
    };
  });

  const hasIgContext =
    (opts?.instagramPosts && opts.instagramPosts.length > 0) ||
    igCaptions.length > 0 ||
    (opts?.visualStyleHints && opts.visualStyleHints.length > 0);

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    leadName,
    totalPhotos: entries.length,
    sourcesSummary,
    photos: entries,
    ...(hasIgContext
      ? {
          instagramContext: {
            ...(opts?.handle ? { handle: opts.handle } : {}),
            ...(opts?.sourceLayer ? { sourceLayer: opts.sourceLayer } : {}),
            recentPostsCount: opts?.instagramPosts?.length ?? igCaptions.length,
            visualStyleHints: opts?.visualStyleHints || [],
            captions: igCaptions,
          },
        }
      : {}),
  };
}

function escapeSheetHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Gera Contact Sheets 4x4 REAIS via Chromium endurecido (no máximo `maxSheets` = 6).
 * NUNCA gera contact sheet fake de quadrados coloridos: se o Chromium estiver desabilitado,
 * indisponível ou falhar, loga aviso claro e retorna `[]` para que o runner anexe fotos individuais reais.
 */
export async function generateContactSheets(
  photos: DownloadedPhotoInfo[],
  opts?: { maxSheets?: number; useChromium?: boolean }
): Promise<ContactSheetInfo[]> {
  if (!photos || photos.length === 0) return [];
  const COLUMNS = 4;
  const ROWS = 4;
  const PER_SHEET = COLUMNS * ROWS;
  const maxSheets = Math.max(1, Math.min(6, opts?.maxSheets ?? 6));

  const chunks: DownloadedPhotoInfo[][] = [];
  for (let i = 0; i < photos.length && chunks.length < maxSheets; i += PER_SHEET) {
    chunks.push(photos.slice(i, i + PER_SHEET));
  }

  const canUseChromium =
    (opts?.useChromium ?? (process.env.NODE_ENV !== "test")) &&
    photos.some((p) => hasRecognizableImageMagicBytes(p.data));
  const executablePath = canUseChromium ? findChromeExecutable() : undefined;

  if (!executablePath) {
    console.warn(
      "[lead-maps-kit] Contact sheets não geradas (Chromium desabilitado/indisponível ou sem imagens válidas) — retornando [] para fallback com fotos individuais reais."
    );
    return [];
  }

  return withMapsKitBrowserSemaphore(async () => {
    let handle: HardenedMapsKitChromiumHandle | null = null;
    try {
      handle = await launchHardenedMapsKitChromium(executablePath);
      const page = await handle.browser.newPage();
      page.setDefaultTimeout(MAPS_KIT_CHROMIUM_PAGE_TIMEOUT_MS);
      page.setDefaultNavigationTimeout(MAPS_KIT_CHROMIUM_PAGE_TIMEOUT_MS);
      await page.setViewport({ width: 1200, height: 1200 });
      const sheets: ContactSheetInfo[] = [];

      for (let sIdx = 0; sIdx < chunks.length; sIdx++) {
        const chunk = chunks[sIdx];
        const cardsHtml = chunk
          .map((photo) => {
            const safeSrc = `data:${photo.mimeType};base64,${photo.data.toString("base64")}`;
            const dimText =
              photo.width && photo.height ? `${photo.width}x${photo.height}` : photo.aspectRatio || "auto";
            const originLabel = escapeSheetHtml(photo.origin || "google_maps");
            const fileLabel = escapeSheetHtml(photo.fileName);
            const isLogoCell =
              photo.origin === "instagram_avatar" ||
              photo.origin === "whatsapp_profile" ||
              photo.mimeType === "image/png" ||
              (typeof photo.aspectRatioNumber === "number" && photo.aspectRatioNumber >= 2.2);
            const imgStyle = isLogoCell ? ` style="object-fit: contain; background: #18181b;"` : "";
            return `<div class="cell"><img src="${safeSrc}"${imgStyle} /><div class="meta"><span>${fileLabel}</span><span>${dimText} • ${originLabel}</span></div></div>`;
          })
          .join("");

        const html = `<!DOCTYPE html><html><head><meta charset="utf-8" /><style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          body { width: 1200px; height: 1200px; background: #0b1120; font-family: system-ui, sans-serif; padding: 14px; }
          .grid { display: grid; grid-template-columns: repeat(4, 1fr); grid-template-rows: repeat(4, 1fr); gap: 10px; width: 100%; height: 100%; }
          .cell { position: relative; background: #1e293b; border: 1px solid #334155; border-radius: 6px; overflow: hidden; display: flex; flex-direction: column; }
          .cell img { width: 100%; height: calc(100% - 28px); object-fit: cover; display: block; }
          .meta { height: 28px; padding: 0 8px; display: flex; align-items: center; justify-content: space-between; font-size: 11px; color: #f8fafc; background: #0f172a; }
        </style></head><body><div class="grid">${cardsHtml}</div></body></html>`;

        await page.setContent(html, {
          waitUntil: "load",
          timeout: MAPS_KIT_CHROMIUM_PAGE_TIMEOUT_MS,
        });
        await page.evaluate(
          `Promise.all(Array.from(document.images).map(function(img) {
            if (img.complete) return Promise.resolve();
            return new Promise(function(res) { img.onload = res; img.onerror = res; });
          }))`
        );
        const shot = Buffer.from((await page.screenshot({ type: "jpeg", quality: 80 })) as Uint8Array);
        const numStr = String(sIdx + 1).padStart(2, "0");
        const fileName = `contact-sheet-${numStr}.jpg`;
        sheets.push({
          fileName,
          relativePath: `contact-sheets/${fileName}`,
          sheetIndex: sIdx + 1,
          columns: COLUMNS,
          rows: ROWS,
          photoCount: chunk.length,
          photoFiles: chunk.map((p) => `fotos/${p.fileName}`),
          width: 1200,
          height: 1200,
          mimeType: "image/jpeg",
          sizeBytes: shot.byteLength,
          data: shot,
        });
      }
      return sheets;
    } catch (err) {
      console.warn(
        "[lead-maps-kit] Falha ao renderizar contact sheets no Chromium — retornando [] para fallback com fotos individuais reais (sem contact sheet fake):",
        err instanceof Error ? err.message : String(err)
      );
      return [];
    } finally {
      if (handle) {
        await handle.close().catch(() => {});
      }
    }
  });
}

function mergeNormalizedRecentInstagramPosts(
  rawPosts: unknown[],
  nowMs: number = Date.now(),
  maxAgeDays: number = INSTAGRAM_RECENT_MAX_AGE_DAYS,
): InstagramRecentPost[] {
  const seenKeys = new Set<string>();
  const valid: InstagramRecentPost[] = [];

  for (let i = 0; i < rawPosts.length; i++) {
    const item = rawPosts[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const imageUrl = asNonEmptyString(rec.imageUrl);
    if (!imageUrl || !isSafeExternalPhotoUrl(imageUrl)) continue;
    const timestamp = asNonEmptyString(rec.timestamp);
    if (!timestamp || !isTimestampWithinMaxAge(timestamp, nowMs, maxAgeDays)) continue;

    const dedupKey = imageUrl.split("#")[0];
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    valid.push({
      id: asNonEmptyString(rec.id) || `ig-${i + 1}`,
      imageUrl,
      caption: asNonEmptyString(rec.caption) || null,
      timestamp,
      permalink: asNonEmptyString(rec.permalink) || null,
      mediaType: asNonEmptyString(rec.mediaType) || null,
    });
  }

  valid.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  return valid.slice(0, INSTAGRAM_RECENT_MAX_POSTS);
}

function extractInstagramVisualStyleHints(
  posts: InstagramRecentPost[],
  igEnrichment: Record<string, unknown>,
  explicitHints?: string[],
): string[] {
  const hints = new Set<string>(asStringArray(explicitHints));
  for (const h of asStringArray(igEnrichment.visualStyleHints)) {
    hints.add(h);
  }

  const palette = igEnrichment.suggestedPalette;
  if (palette && typeof palette === "object" && !Array.isArray(palette)) {
    const primary = asNonEmptyString((palette as Record<string, unknown>).primary);
    if (primary) hints.add(`Paleta sugerida: ${primary}`);
  }

  const hashtagCounts = new Map<string, number>();
  let beforeAfterHits = 0;
  let promoOrAgendaHits = 0;
  for (const post of posts) {
    const cap = post.caption || "";
    if (!cap) continue;
    const tags = cap.match(/#[\p{L}\p{N}_]{2,32}/gu) || [];
    for (const tag of tags) {
      const lower = tag.toLowerCase();
      hashtagCounts.set(lower, (hashtagCounts.get(lower) || 0) + 1);
    }
    if (/antes\s*e\s*depois|resultado|transforma[çc][aã]o/i.test(cap)) beforeAfterHits++;
    if (/agend|hor[áa]rio|whatsapp|link\s+na\s+bio|promo/i.test(cap)) promoOrAgendaHits++;
  }

  const topTags = Array.from(hashtagCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([t]) => t);
  if (topTags.length > 0) {
    hints.add(`Temas recorrentes: ${topTags.join(", ")}`);
  }
  if (beforeAfterHits > 0) {
    hints.add("Portfólio com foco em resultados / antes e depois");
  }
  if (promoOrAgendaHits > 0) {
    hints.add("Comunicação orientada a agendamento e conversão");
  }

  return Array.from(hints).slice(0, 8);
}

export interface EnrichLeadWithRecentInstagramOptions {
  lead: Record<string, unknown>;
  scraped?: Partial<ScrapedMapsKitData> | null;
  minHydratedPostsThreshold?: number;
  maxPosts?: number;
  maxAgeDays?: number;
  nowMs?: number;
  collectOptions?: Omit<
    CollectRecentInstagramPostsOptions,
    "handleOrUrl" | "maxPosts" | "maxAgeDays" | "nowMs"
  >;
}

export interface EnrichLeadWithRecentInstagramResult {
  lead: Record<string, unknown>;
  scraped: Partial<ScrapedMapsKitData> | null;
  fetched: boolean;
  skippedReason?: "no_instagram" | "already_hydrated" | "no_recent_posts_found";
  collectionResult?: CollectRecentInstagramPostsResult;
}

/**
 * Enriquece o lead do Kit Site com até 10 posts recentes (`<= 180 dias` / 6 meses) do Instagram
 * usando coleta segura em 3 camadas (`collectRecentInstagramPostsForKit`) quando o lead tiver `@instagram`
 * e poucos ou nenhum post recente já hidratado em `business_details.instagram_enrichment`.
 */
export async function enrichLeadMapsKitWithRecentInstagram(
  opts: EnrichLeadWithRecentInstagramOptions,
): Promise<EnrichLeadWithRecentInstagramResult> {
  const { lead, scraped = null } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeDays = Math.max(
    1,
    Math.min(INSTAGRAM_RECENT_MAX_AGE_DAYS, Math.floor(opts.maxAgeDays ?? INSTAGRAM_RECENT_MAX_AGE_DAYS)),
  );
  const maxPosts = Math.max(
    1,
    Math.min(INSTAGRAM_RECENT_MAX_POSTS, Math.floor(opts.maxPosts ?? INSTAGRAM_RECENT_MAX_POSTS)),
  );
  const threshold = Math.max(1, Math.floor(opts.minHydratedPostsThreshold ?? 3));

  const bd =
    lead.business_details && typeof lead.business_details === "object" && !Array.isArray(lead.business_details)
      ? (lead.business_details as Record<string, unknown>)
      : {};
  const intel =
    lead.intelligence && typeof lead.intelligence === "object" && !Array.isArray(lead.intelligence)
      ? (lead.intelligence as Record<string, unknown>)
      : {};
  const igEnrichment =
    bd.instagram_enrichment && typeof bd.instagram_enrichment === "object" && !Array.isArray(bd.instagram_enrichment)
      ? (bd.instagram_enrichment as Record<string, unknown>)
      : {};

  const igTarget =
    asNonEmptyString(scraped?.instagram) ||
    asNonEmptyString(lead.instagram) ||
    asNonEmptyString(igEnrichment.profileUrl) ||
    asNonEmptyString(igEnrichment.handle) ||
    asNonEmptyString((intel.sources as Record<string, unknown> | undefined)?.instagram_url);

  if (!igTarget) {
    return { lead, scraped, fetched: false, skippedReason: "no_instagram" };
  }

  const hydratedRecentPosts = mergeNormalizedRecentInstagramPosts(
    [
      ...(Array.isArray(scraped?.instagramRecentPosts) ? scraped.instagramRecentPosts : []),
      ...(Array.isArray(igEnrichment.recentPosts) ? (igEnrichment.recentPosts as unknown[]) : []),
    ],
    nowMs,
    maxAgeDays,
  );

  const enrichedAt = asNonEmptyString(igEnrichment.recentPostsCollectedAt) || asNonEmptyString(igEnrichment.enrichedAt);
  const enrichedIsRecent = enrichedAt ? isTimestampWithinMaxAge(enrichedAt, nowMs, maxAgeDays) : false;
  const legacyRecentUrlsCount = enrichedIsRecent ? asStringArray(igEnrichment.postImageUrls).length : 0;
  const effectiveHydratedCount = Math.max(hydratedRecentPosts.length, legacyRecentUrlsCount);

  if (effectiveHydratedCount >= threshold) {
    return { lead, scraped, fetched: false, skippedReason: "already_hydrated" };
  }

  const collectionResult = await collectRecentInstagramPostsForKit({
    handleOrUrl: igTarget,
    maxPosts,
    maxAgeDays,
    nowMs,
    ...opts.collectOptions,
  });

  if (collectionResult.posts.length === 0 && !collectionResult.avatarUrl) {
    return {
      lead,
      scraped,
      fetched: true,
      skippedReason: "no_recent_posts_found",
      collectionResult,
    };
  }

  const mergedRecentPosts = mergeNormalizedRecentInstagramPosts(
    [...collectionResult.posts, ...hydratedRecentPosts],
    nowMs,
    maxAgeDays,
  ).slice(0, maxPosts);

  const mergedPostUrls = Array.from(
    new Set([
      ...mergedRecentPosts.map((p) => p.imageUrl),
      ...(enrichedIsRecent ? asStringArray(igEnrichment.postImageUrls) : []),
    ]),
  ).slice(0, maxPosts);

  const avatarUrl =
    collectionResult.avatarUrl ||
    asNonEmptyString(igEnrichment.avatarUrl) ||
    asNonEmptyString(scraped?.instagramAvatarUrl) ||
    null;

  const visualStyleHints = extractInstagramVisualStyleHints(mergedRecentPosts, igEnrichment);

  const nextIgEnrichment: Record<string, unknown> = {
    ...igEnrichment,
    handle: collectionResult.handle || asNonEmptyString(igEnrichment.handle),
    profileUrl: collectionResult.profileUrl || asNonEmptyString(igEnrichment.profileUrl),
    ...(avatarUrl ? { avatarUrl } : {}),
    postImageUrls: mergedPostUrls,
    recentPosts: mergedRecentPosts,
    sourceLayer: collectionResult.sourceLayer,
    staleFilteredCount: collectionResult.staleFilteredCount,
    visualStyleHints,
    recentPostsCollectedAt: new Date(nowMs).toISOString(),
  };

  const nextLead: Record<string, unknown> = {
    ...lead,
    business_details: {
      ...bd,
      instagram_enrichment: nextIgEnrichment,
    },
  };

  const nextScraped: Partial<ScrapedMapsKitData> = {
    ...(scraped || {}),
    ...(avatarUrl ? { instagramAvatarUrl: avatarUrl } : {}),
    instagramPostImageUrls: mergedPostUrls,
    instagramRecentPosts: mergedRecentPosts,
    instagramPostsSourceLayer: collectionResult.sourceLayer,
    instagramVisualStyleHints: visualStyleHints,
  };

  return {
    lead: nextLead,
    scraped: nextScraped,
    fetched: true,
    collectionResult,
  };
}

/**
 * Pipeline unificado de mídia para o Kit Site:
 * 1. Hidrata posts recentes (`<= 6 meses`, máx 10) do Instagram se aplicável
 * 2. Mescla Maps + Instagram + WhatsApp (`mergeMapsKitData`)
 * 3. Baixa com deduplicação SHA-256 (`downloadAllPlacePhotos`)
 * 4. Gera `FOTOS-CATALOGO.json` enriquecido com legendas e estilo visual (`buildPhotosCatalog`)
 */
export async function fetchAndMergeLeadMedia(opts: {
  lead: Record<string, unknown>;
  scraped?: Partial<ScrapedMapsKitData> | null;
  maxPhotos?: number;
  fetchImpl?: typeof fetch;
  includeRecentInstagram?: boolean;
  minHydratedPostsThreshold?: number;
  instagramCollectOptions?: Omit<
    CollectRecentInstagramPostsOptions,
    "handleOrUrl" | "maxPosts" | "maxAgeDays" | "nowMs"
  >;
  nowMs?: number;
  optimize?: boolean;
}): Promise<{
  enrichedData: EnrichedLeadKitData;
  downloadedPhotos: DownloadedPhotoInfo[];
  catalog: PhotosCatalogDocument;
  instagramCollection?: CollectRecentInstagramPostsResult;
  leadWithInstagram: Record<string, unknown>;
}> {
  const {
    lead,
    scraped = null,
    maxPhotos = 120,
    fetchImpl = fetch,
    includeRecentInstagram = true,
    minHydratedPostsThreshold,
    instagramCollectOptions,
    nowMs,
    optimize = process.env.NODE_ENV !== "test",
  } = opts;

  let workingLead = lead;
  let workingScraped = scraped;
  let instagramCollection: CollectRecentInstagramPostsResult | undefined;

  if (includeRecentInstagram) {
    const igEnriched = await enrichLeadMapsKitWithRecentInstagram({
      lead: workingLead,
      scraped: workingScraped,
      minHydratedPostsThreshold,
      nowMs,
      collectOptions: {
        fetchImpl,
        ...instagramCollectOptions,
      },
    });
    workingLead = igEnriched.lead;
    workingScraped = igEnriched.scraped;
    instagramCollection = igEnriched.collectionResult;
  }

  const enrichedData = mergeMapsKitData(workingLead, workingScraped, { nowMs });
  const downloadedPhotos = await downloadAllPlacePhotos(
    enrichedData.fotosUrls,
    maxPhotos,
    fetchImpl,
    {
      originByUrl: enrichedData.photoOriginByUrl,
      optimize,
    },
  );

  const catalog = buildPhotosCatalog(downloadedPhotos, enrichedData.nomeNegocio, {
    handle: instagramCollection?.handle,
    sourceLayer: enrichedData.instagramSourceLayer,
    instagramPosts: enrichedData.instagramRecentPosts,
    captionByUrl: enrichedData.instagramCaptionByUrl,
    visualStyleHints: enrichedData.instagramVisualStyle,
  });

  return {
    enrichedData,
    downloadedPhotos,
    catalog,
    instagramCollection,
    leadWithInstagram: workingLead,
  };
}

/**
 * Orquestra toda a geração do pacote do Lead (varredura Maps + Instagram recente + download de fotos + TXT completo + catálogo + contact sheets + ZIP).
 */
export async function buildLeadMapsKitArchive(opts: {
  lead: Record<string, unknown>;
  skipLiveScrape?: boolean;
  maxPhotos?: number;
  fetchImpl?: typeof fetch;
  includeRecentInstagram?: boolean;
  minHydratedPostsThreshold?: number;
  instagramCollectOptions?: Omit<
    CollectRecentInstagramPostsOptions,
    "handleOrUrl" | "maxPosts" | "maxAgeDays" | "nowMs"
  >;
  nowMs?: number;
}): Promise<BuildLeadMapsKitResult> {
  const {
    lead,
    skipLiveScrape = false,
    maxPhotos = 120,
    fetchImpl = fetch,
    includeRecentInstagram = !skipLiveScrape,
    minHydratedPostsThreshold,
    instagramCollectOptions,
    nowMs,
  } = opts;

  let scraped: ScrapedMapsKitData | null = null;
  if (!skipLiveScrape) {
    scraped = await scrapeGoogleMapsPlaceForKit({
      mapsUrl: typeof lead.maps_url === "string" ? lead.maps_url : null,
      nomeNegocio: typeof lead.nome_negocio === "string" ? lead.nome_negocio : null,
      endereco: typeof lead.endereco === "string" ? lead.endereco : null,
      telefone: typeof lead.telefone === "string" ? lead.telefone : null,
    });
  }

  const {
    enrichedData,
    downloadedPhotos,
    catalog,
    leadWithInstagram,
  } = await fetchAndMergeLeadMedia({
    lead,
    scraped,
    maxPhotos,
    fetchImpl,
    includeRecentInstagram,
    minHydratedPostsThreshold,
    instagramCollectOptions,
    nowMs,
    optimize: !skipLiveScrape && process.env.NODE_ENV !== "test",
  });

  const contactSheets = await generateContactSheets(downloadedPhotos, {
    useChromium: !skipLiveScrape && process.env.NODE_ENV !== "test",
  });

  const txtContent = formatLeadKitTxt(enrichedData, downloadedPhotos);

  const zip = new JSZip();
  zip.file("INFORMACOES-DO-NEGOCIO.txt", txtContent);
  zip.file("FOTOS-CATALOGO.json", JSON.stringify(catalog, null, 2));

  const photosFolder = zip.folder("fotos");
  if (photosFolder) {
    for (const photo of downloadedPhotos) {
      photosFolder.file(photo.fileName, photo.data);
    }
  }

  if (contactSheets.length > 0) {
    const sheetsFolder = zip.folder("contact-sheets");
    if (sheetsFolder) {
      for (const sheet of contactSheets) {
        sheetsFolder.file(sheet.fileName, sheet.data);
      }
    }
  }

  const buffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });

  const slug = slugifyFileName(enrichedData.nomeNegocio);
  const fileName = `kit-site-${slug}.zip`;

  // Patch para atualizar e enriquecer o registro no banco de dados
  const existingBd =
    leadWithInstagram.business_details &&
    typeof leadWithInstagram.business_details === "object" &&
    !Array.isArray(leadWithInstagram.business_details)
      ? (leadWithInstagram.business_details as Record<string, unknown>)
      : {};
  const hasSubstantialPhotoHarvest = Boolean(
    scraped && ((scraped.photos?.length ?? 0) >= 2 || scraped.totalPhotoCount === 1)
  );
  const harvestedAt = hasSubstantialPhotoHarvest ? new Date().toISOString() : undefined;
  const dbPatch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
    photos: enrichedData.fotosUrls.length > 0 ? enrichedData.fotosUrls : lead.photos ?? null,
    opening_hours:
      Object.keys(enrichedData.horariosFuncionamento).length > 0
        ? enrichedData.horariosFuncionamento
        : lead.opening_hours ?? null,
    attributes:
      enrichedData.atributos.length > 0 ? enrichedData.atributos : lead.attributes ?? null,
    reviews_detalhes:
      enrichedData.avaliacoesDetalhes.length > 0
        ? enrichedData.avaliacoesDetalhes
        : lead.reviews_detalhes ?? null,
    maps_url: enrichedData.mapsUrl || lead.maps_url || null,
    business_details: {
      ...existingBd,
      ...(harvestedAt ? { maps_kit_harvested_at: harvestedAt, _mapsKitEnrichedAt: harvestedAt } : {}),
      ...(enrichedData.sobre ? { about: enrichedData.sobre } : {}),
      ...(enrichedData.descricao ? { descricao: enrichedData.descricao } : {}),
      ...(enrichedData.servicos.length > 0 ? { services: enrichedData.servicos } : {}),
      ...(Object.keys(enrichedData.atributosPorSecao).length > 0
        ? { attributeSections: enrichedData.atributosPorSecao }
        : {}),
      ...(Object.keys(enrichedData.redesAdicionais).length > 0
        ? { redesAdicionais: enrichedData.redesAdicionais }
        : {}),
      ...(enrichedData.menuUrl ? { menuUrl: enrichedData.menuUrl } : {}),
      ...(enrichedData.reservaUrl ? { reservaUrl: enrichedData.reservaUrl } : {}),
    },
  };

  return {
    buffer,
    fileName,
    photoCount: downloadedPhotos.length,
    txtContent,
    enrichedData,
    dbPatch,
    catalog,
    contactSheets,
  };
}

