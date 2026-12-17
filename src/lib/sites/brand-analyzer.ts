import type { ContactSheetInfo, DownloadedPhotoInfo } from "@/lib/lead-maps-kit";
import { executeOpenCodeBridgeChat } from "./opencode-bridge";
import {
  CHROMIUM_PAGE_DEFAULT_TIMEOUT_MS,
  findChromeExecutable,
  launchHardenedChromium,
  withBrowserSemaphore,
  type HardenedChromiumLaunchResult,
} from "./qa-inspector";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type LogoBackgroundType =
  | "transparent"
  | "solid_white"
  | "solid_dark"
  | "solid_colored"
  | "photo_busy";

export type LogoKind = "wordmark" | "monogram_emblem" | "icon_only" | "not_a_logo";

export type LogoTreatment = "bare" | "light_multiply" | "badge_surface" | "none";

export interface DetectedBrandLogo {
  found: boolean;
  fileName: string | null;
  relativePath?: string | null;
  confidence: number;
  kind: LogoKind;
  backgroundType: LogoBackgroundType | null;
  treatment: LogoTreatment;
  /** Cor exata do canto (para badge surface sem quadrado destoante). */
  cornerHex: string | null;
  dominantColors: string[];
  width: number | null;
  height: number | null;
  rejectedReason?: string;
}

export interface BrandWcagAudit {
  primaryOnCanvas: number;
  secondaryOnCanvas: number;
  mutedOnCanvas: number;
  inkOnAccent: number;
  inkOnAccentHover: number;
  passes: boolean;
}

export interface BrandPaletteTokens {
  "--surface-canvas": string;
  "--surface-elevated": string;
  "--surface-interactive": string;
  "--surface-glass": string;
  "--ink-primary": string;
  "--ink-secondary": string;
  "--ink-muted": string;
  "--ink-on-accent": string;
  "--accent-primary": string;
  "--accent-hover": string;
  "--accent-subtle": string;
  "--border-hairline": string;
  "--border-strong": string;
  mode: "dark" | "light";
  source: "logo" | "environment" | "preset";
  seedHex: string;
  secondaryHex: string;
  rationale: string;
  wcagAudit: BrandWcagAudit;
}

export type ImpeccableColorStrategy = "restrained" | "committed" | "full-palette" | "drenched";

export const IMPECCABLE_COLOR_STRATEGIES: readonly ImpeccableColorStrategy[] = [
  "restrained",
  "committed",
  "full-palette",
  "drenched",
] as const;

export interface BrandColorStrategyGuidance {
  strategies: ImpeccableColorStrategy[];
  brandSwatches: string[];
  themePreference: "auto" | "light" | "dark";
  wcagMinimum: string;
  note: string;
}

export interface BrandIdentityAnalysis {
  logo: DetectedBrandLogo;
  palette: BrandPaletteTokens;
  visionUsed: boolean;
  pixelInspectionUsed: boolean;
  swatches: string[];
  /** Cores hex reais extraídas da logo e/ou fotos do estabelecimento (vazio quando apenas preset). */
  brandSwatches: string[];
  /** Estratégias de cor oficiais do Impeccable disponíveis para o Visual World escolhido. */
  suggestedColorStrategies: ImpeccableColorStrategy[];
  /** Guidance de cor: Impeccable escolhe a estratégia fiel ao Visual World respeitando WCAG AA e eventual themePreference explícito. */
  colorGuidance: BrandColorStrategyGuidance;
}

export interface PhotoPixelInspection {
  fileName: string;
  width: number;
  height: number;
  hasTransparency: boolean;
  backgroundType: LogoBackgroundType;
  cornerHex: string;
  dominantHexes: string[];
  avgLuminance: number;
}

export interface AnalyzeBrandIdentityOptions {
  photos: DownloadedPhotoInfo[];
  contactSheets?: ContactSheetInfo[];
  modelRef?: string | null;
  skipVision?: boolean;
  useChromium?: boolean;
  niche?: string;
  /** Luminância média (0-1) do ambiente/fotos, se já conhecida. */
  environmentLuminance?: number;
  /** Camada A já calculada (evita reabrir o Chromium). */
  pixelInspections?: PhotoPixelInspection[];
  /** Preferência explícita de tema enviada pelo operador ("light" | "dark" | "auto"). */
  themePreference?: "auto" | "light" | "dark";
  signal?: AbortSignal;
}

/* ------------------------------------------------------------------ */
/* Color math (OKLab / OKLCH, WCAG 2.1)                                */
/* ------------------------------------------------------------------ */

export interface Oklch {
  l: number;
  c: number;
  h: number;
}

const HEX_RE = /^#?([0-9a-f]{6})$/i;

export function normalizeHex(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const t = input.trim();
  const short = /^#?([0-9a-f]{3})$/i.exec(t);
  if (short) {
    const s = short[1];
    return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`.toLowerCase();
  }
  const m = HEX_RE.exec(t);
  return m ? `#${m[1].toLowerCase()}` : null;
}

function hexToRgb(hex: string): [number, number, number] {
  const n = normalizeHex(hex) ?? "#000000";
  return [
    parseInt(n.slice(1, 3), 16),
    parseInt(n.slice(3, 5), 16),
    parseInt(n.slice(5, 7), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const q = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${q(r)}${q(g)}${q(b)}`;
}

const toLinear = (v: number) => {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
};
const fromLinear = (v: number) => {
  const c = Math.max(0, Math.min(1, v));
  return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
};

export function hexToOklch(hex: string): Oklch {
  const [R, G, B] = hexToRgb(hex).map(toLinear);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const c = Math.sqrt(a * a + bb * bb);
  let h = (Math.atan2(bb, a) * 180) / Math.PI;
  if (h < 0) h += 360;
  return { l: L, c, h: c < 1e-4 ? 0 : h };
}

function oklchToLinearRgb(l: number, c: number, h: number): [number, number, number] {
  const hr = (h * Math.PI) / 180;
  const a = c * Math.cos(hr);
  const b = c * Math.sin(hr);
  const l_ = Math.pow(l + 0.3963377774 * a + 0.2158037573 * b, 3);
  const m_ = Math.pow(l - 0.1055613458 * a - 0.0638541728 * b, 3);
  const s_ = Math.pow(l - 0.0894841775 * a - 1.291485548 * b, 3);
  return [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ];
}

function inGamut(rgb: [number, number, number]): boolean {
  return rgb.every((v) => v >= -0.0005 && v <= 1.0005);
}

/** Converte OKLCH para hex reduzindo croma até caber no gamut sRGB. */
export function oklchToHex(l: number, c: number, h: number): string {
  const L = Math.max(0, Math.min(1, l));
  let C = Math.max(0, c);
  let rgb = oklchToLinearRgb(L, C, h);
  for (let i = 0; i < 40 && !inGamut(rgb); i++) {
    C *= 0.92;
    rgb = oklchToLinearRgb(L, C, h);
  }
  return rgbToHex(fromLinear(rgb[0]), fromLinear(rgb[1]), fromLinear(rgb[2]));
}

export function oklchToCss(l: number, c: number, h: number, alpha?: number): string {
  const f = (v: number, d: number) => Number(v.toFixed(d));
  const base = `${f(l, 4)} ${f(c, 4)} ${f(h, 2)}`;
  return alpha === undefined ? `oklch(${base})` : `oklch(${base} / ${f(alpha, 2)})`;
}

export function relativeLuminanceHex(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(toLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatioHex(a: string, b: string): number {
  const la = relativeLuminanceHex(a);
  const lb = relativeLuminanceHex(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/* ------------------------------------------------------------------ */
/* Palette derivation                                                  */
/* ------------------------------------------------------------------ */

/** Impeccable [cream-palette]: H 45-95, L 0.94-0.99, C > 0.008. */
function guardCream(l: number, c: number, h: number): number {
  const hue = ((h % 360) + 360) % 360;
  if (hue >= 45 && hue <= 95 && l >= 0.94 && l <= 0.99 && c > 0.008) return 0.003;
  return c;
}

function surfaceHex(l: number, c: number, h: number): string {
  const safeC = guardCream(l, c, h);
  let hex = oklchToHex(l, safeC, h);
  // Revalida após quantização 8-bit sRGB para garantir bloqueio da faixa cream-palette.
  const back = hexToOklch(hex);
  const hue = ((back.h % 360) + 360) % 360;
  if (hue >= 45 && hue <= 95 && back.l >= 0.94 && back.l <= 0.99 && back.c > 0.004) {
    hex = oklchToHex(l, 0.002, h);
    const back2 = hexToOklch(hex);
    if (back2.c > 0.004) hex = oklchToHex(l, 0, 0);
  }
  return hex;
}

const MIN = { primary: 7.0, secondary: 5.0, muted: 4.6, onAccent: 4.6 };

function minContrast(fg: string, bgs: string[]): number {
  return Math.min(...bgs.map((bg) => contrastRatioHex(fg, bg)));
}

/** Ajusta L (na direção do contraste) até atingir `target` contra todos os fundos. */
function calibrateInk(
  startL: number,
  c: number,
  h: number,
  bgs: string[],
  target: number,
  mode: "dark" | "light"
): string {
  const step = mode === "dark" ? 0.005 : -0.005;
  let l = startL;
  let hex = surfaceHex(l, c, h);
  for (let i = 0; i < 240 && minContrast(hex, bgs) < target; i++) {
    l = Math.max(0, Math.min(1, l + step));
    hex = oklchToHex(l, c, h);
  }
  if (minContrast(hex, bgs) < target) hex = mode === "dark" ? "#ffffff" : "#000000";
  return hex;
}

function hexToRgba(hex: string, a: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export interface DeriveBrandPaletteInput {
  seedHex: string;
  mode: "dark" | "light";
  niche?: string;
  rationale?: string;
  source?: "logo" | "environment" | "preset";
  secondaryHex?: string;
}

export function deriveBrandPaletteTokens(input: DeriveBrandPaletteInput): BrandPaletteTokens {
  const mode = input.mode === "light" ? "light" : "dark";
  const seed = normalizeHex(input.seedHex) ?? "#3b6fe0";
  const secondary = normalizeHex(input.secondaryHex) ?? seed;
  const s = hexToOklch(seed);
  // Seed neutro (cinza/preto/branco): matiz vem do nicho.
  const H = s.c < 0.02 ? nicheHue(input.niche) : s.h;
  const temperature = Math.max(0.35, Math.min(1, s.c / 0.16)); // 0.35..1
  const sc = 0.008 + 0.022 * temperature; // croma de superfície (tingimento)

  const dark = mode === "dark";
  const canvas = surfaceHex(dark ? 0.17 : 0.985, sc * (dark ? 0.8 : 0.5), H);
  const elevated = surfaceHex(dark ? 0.215 : 0.96, sc * (dark ? 0.9 : 0.7), H);
  const interactive = surfaceHex(dark ? 0.265 : 0.925, sc, H);
  const surfaces = [canvas, elevated, interactive];
  const glass = hexToRgba(elevated, dark ? 0.72 : 0.78);

  const inkC = 0.014 + 0.012 * temperature;
  const inkPrimary = calibrateInk(dark ? 0.96 : 0.2, inkC, H, surfaces, MIN.primary, mode);
  const inkSecondary = calibrateInk(dark ? 0.82 : 0.38, inkC * 1.1, H, surfaces, MIN.secondary, mode);
  const inkMuted = calibrateInk(dark ? 0.7 : 0.48, inkC * 1.2, H, surfaces, MIN.muted, mode);

  // Acento: matiz da semente, L/C calibrados (nunca hex cru).
  const accentC = Math.max(0.1, Math.min(0.19, s.c < 0.02 ? 0.12 : s.c));
  let inkOnAccent = dark ? surfaceHex(0.15, 0.02, H) : surfaceHex(0.985, 0.004, H);
  let accentL = dark ? 0.74 : 0.5;
  let accent = oklchToHex(accentL, accentC, H);
  let hover = oklchToHex(Math.max(0.05, Math.min(0.96, accentL + (dark ? 0.05 : -0.05))), accentC, H);
  for (
    let i = 0;
    i < 160 &&
    (contrastRatioHex(inkOnAccent, accent) < MIN.onAccent || contrastRatioHex(inkOnAccent, hover) < MIN.onAccent);
    i++
  ) {
    accentL = Math.max(0.08, Math.min(0.93, accentL + (dark ? 0.005 : -0.005)));
    accent = oklchToHex(accentL, accentC, H);
    hover = oklchToHex(Math.max(0.04, Math.min(0.97, accentL + (dark ? 0.05 : -0.05))), accentC, H);
  }
  if (contrastRatioHex(inkOnAccent, accent) < MIN.onAccent || contrastRatioHex(inkOnAccent, hover) < MIN.onAccent) {
    inkOnAccent = contrastRatioHex("#000000", accent) >= contrastRatioHex("#ffffff", accent) ? "#000000" : "#ffffff";
  }
  const accentSubtle = surfaceHex(dark ? 0.3 : 0.92, accentC * 0.35, H);
  const hairline = surfaceHex(dark ? 0.32 : 0.89, sc, H);
  const strong = surfaceHex(dark ? 0.46 : 0.74, sc * 1.1, H);

  const wcagAudit: BrandWcagAudit = {
    primaryOnCanvas: Number(contrastRatioHex(inkPrimary, canvas).toFixed(2)),
    secondaryOnCanvas: Number(contrastRatioHex(inkSecondary, canvas).toFixed(2)),
    mutedOnCanvas: Number(contrastRatioHex(inkMuted, canvas).toFixed(2)),
    inkOnAccent: Number(contrastRatioHex(inkOnAccent, accent).toFixed(2)),
    inkOnAccentHover: Number(contrastRatioHex(inkOnAccent, hover).toFixed(2)),
    passes: false,
  };
  wcagAudit.passes =
    contrastRatioHex(inkPrimary, canvas) >= MIN.primary &&
    contrastRatioHex(inkSecondary, canvas) >= MIN.secondary &&
    contrastRatioHex(inkMuted, canvas) >= MIN.muted &&
    contrastRatioHex(inkOnAccent, accent) >= MIN.onAccent &&
    contrastRatioHex(inkOnAccent, hover) >= MIN.onAccent;

  return {
    "--surface-canvas": canvas,
    "--surface-elevated": elevated,
    "--surface-interactive": interactive,
    "--surface-glass": glass,
    "--ink-primary": inkPrimary,
    "--ink-secondary": inkSecondary,
    "--ink-muted": inkMuted,
    "--ink-on-accent": inkOnAccent,
    "--accent-primary": accent,
    "--accent-hover": hover,
    "--accent-subtle": accentSubtle,
    "--border-hairline": hairline,
    "--border-strong": strong,
    mode,
    source: input.source ?? "preset",
    seedHex: seed,
    secondaryHex: secondary,
    rationale: input.rationale?.trim() || `Paleta ${mode} derivada do matiz ${Math.round(H)}°.`,
    wcagAudit,
  };
}

/* ------------------------------------------------------------------ */
/* Niche presets                                                       */
/* ------------------------------------------------------------------ */

interface NichePreset {
  match: RegExp;
  seedHex: string;
  mode: "dark" | "light";
}

const NICHE_PRESETS: NichePreset[] = [
  { match: /(barbear|barber|tatuag|tattoo)/i, seedHex: "#d4a24c", mode: "dark" },
  { match: /(academia|fitness|crossfit|muscula)/i, seedHex: "#a3e635", mode: "dark" },
  { match: /(bar\b|pub|balada|noturn|lounge)/i, seedHex: "#e11d74", mode: "dark" },
  { match: /(beleza|sal[aã]o|est[eé]tica|cabelo|manicure|spa)/i, seedHex: "#c2417a", mode: "light" },
  { match: /(restaurante|pizzaria|lanchonete|hamb[uú]rguer|padaria|caf[eé]|comida)/i, seedHex: "#d9480f", mode: "light" },
  { match: /(sa[uú]de|cl[ií]nica|dent|m[eé]dic|psic|fisio|veterin)/i, seedHex: "#0d9488", mode: "light" },
  { match: /(advoca|jur[ií]d|contab|consultor)/i, seedHex: "#1e3a8a", mode: "light" },
  { match: /(auto|oficina|mec[aâ]nic|carro|moto)/i, seedHex: "#f97316", mode: "dark" },
  { match: /(constru|reforma|engenharia|arquitet)/i, seedHex: "#ca8a04", mode: "light" },
  { match: /(pet|animal)/i, seedHex: "#16a34a", mode: "light" },
];

const DEFAULT_PRESET: NichePreset = { match: /./, seedHex: "#3b6fe0", mode: "light" };

function pickPreset(niche?: string): NichePreset {
  const n = niche ?? "";
  return NICHE_PRESETS.find((p) => p.match.test(n)) ?? DEFAULT_PRESET;
}

function nicheHue(niche?: string): number {
  return hexToOklch(pickPreset(niche).seedHex).h;
}

export function getCalibratedPresetPalette(niche?: string, mode?: "dark" | "light"): BrandPaletteTokens {
  const preset = pickPreset(niche);
  const m = mode ?? preset.mode;
  return deriveBrandPaletteTokens({
    seedHex: preset.seedHex,
    mode: m,
    niche,
    source: "preset",
    rationale: `Preset calibrado por nicho${niche ? ` (${niche})` : ""}, modo ${m}.`,
  });
}

/* ------------------------------------------------------------------ */
/* Layer A: pixel inspection with Chromium                             */
/* ------------------------------------------------------------------ */

const ORIGIN_PRIORITY: Record<string, number> = { instagram_avatar: 0, whatsapp_profile: 1 };

function prioritizePhotos(photos: DownloadedPhotoInfo[]): DownloadedPhotoInfo[] {
  return photos
    .map((p, i) => ({ p, i }))
    .sort((a, b) => {
      const pa = ORIGIN_PRIORITY[a.p.origin ?? ""] ?? 9;
      const pb = ORIGIN_PRIORITY[b.p.origin ?? ""] ?? 9;
      return pa - pb || a.i - b.i;
    })
    .map((x) => x.p);
}

function isImageMime(mime: string): boolean {
  return /^image\/(png|jpe?g|webp|gif)/i.test(mime);
}

export async function inspectPhotosPixelsWithChromium(
  photos: DownloadedPhotoInfo[],
  opts?: { useChromium?: boolean }
): Promise<PhotoPixelInspection[]> {
  if (opts?.useChromium === false) return [];
  const targets = prioritizePhotos(photos.filter((p) => isImageMime(p.mimeType) && p.data?.byteLength > 0)).slice(0, 6);
  if (targets.length === 0) return [];

  const executablePath = findChromeExecutable();
  if (!executablePath) return [];

  return withBrowserSemaphore(async () => {
    let handle: HardenedChromiumLaunchResult | null = null;
    try {
      handle = await launchHardenedChromium({ executablePath });
      const page = await handle.browser.newPage();
      page.setDefaultTimeout?.(CHROMIUM_PAGE_DEFAULT_TIMEOUT_MS);
      const results: PhotoPixelInspection[] = [];
    const evalScript = `(async function(dataUri) {
      var img = new Image();
      await new Promise(function(resolve, reject) {
        img.onload = function() { resolve(); };
        img.onerror = function() { reject(new Error("img")); };
        img.src = dataUri;
      });
      var nw = img.naturalWidth || 1;
      var nh = img.naturalHeight || 1;
      var scale = Math.min(1, 256 / Math.max(nw, nh));
      var w = Math.max(1, Math.round(nw * scale));
      var h = Math.max(1, Math.round(nh * scale));
      var canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      var ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, w, h);
      var d = ctx.getImageData(0, 0, w, h).data;
      function toHex(r, g, b) {
        return "#" + [r, g, b].map(function(v) { return Math.round(v).toString(16).padStart(2, "0"); }).join("");
      }
      var transparentPx = 0;
      var lumSum = 0;
      var opaque = 0;
      var buckets = {};
      for (var i = 0; i < d.length; i += 4) {
        var a = d[i + 3];
        if (a < 250) { transparentPx++; continue; }
        opaque++;
        var r = d[i], g = d[i + 1], b = d[i + 2];
        lumSum += (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        if (Math.max(r, g, b) - Math.min(r, g, b) < 24) continue;
        var key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
        var e = buckets[key] || { n: 0, r: 0, g: 0, b: 0 };
        e.n++; e.r += r; e.g += g; e.b += b;
        buckets[key] = e;
      }
      var patch = Math.max(1, Math.min(6, Math.floor(Math.min(w, h) / 10)));
      var coords = [[0, 0], [w - patch, 0], [0, h - patch], [w - patch, h - patch]];
      var corners = [];
      for (var cIdx = 0; cIdx < coords.length; cIdx++) {
        var pd = ctx.getImageData(coords[cIdx][0], coords[cIdx][1], patch, patch).data;
        var cr = 0, cg = 0, cb = 0, ca = 0, n = pd.length / 4;
        for (var j = 0; j < pd.length; j += 4) {
          cr += pd[j]; cg += pd[j + 1]; cb += pd[j + 2]; ca += pd[j + 3];
        }
        var mr = cr / n, mg = cg / n, mb = cb / n, ma = ca / n;
        corners.push({ r: mr, g: mg, b: mb, a: ma, hex: toHex(mr, mg, mb) });
      }
      var top = Object.keys(buckets)
        .map(function(k) { return buckets[k]; })
        .sort(function(x, y) { return y.n - x.n; })
        .slice(0, 4)
        .map(function(e) { return toHex(e.r / e.n, e.g / e.n, e.b / e.n); });
      return {
        nw: nw,
        nh: nh,
        transparentRatio: transparentPx / (w * h),
        avgLuminance: opaque ? lumSum / opaque : 0,
        corners: corners,
        dominant: top
      };
    })`;
    for (const photo of targets) {
      try {
        const src = `data:${photo.mimeType};base64,${photo.data.toString("base64")}`;
        const raw = (await page.evaluate(
          `${evalScript}(${JSON.stringify(src)})`,
        )) as {
          nw: number;
          nh: number;
          transparentRatio: number;
          avgLuminance: number;
          corners: Array<{ r: number; g: number; b: number; a: number; hex: string }>;
          dominant: string[];
        } | null;
        if (!raw) continue;
        const cornersTransparent = raw.corners.every((c: { a: number }) => c.a < 250);
        const avgCornerR = raw.corners.reduce((s: number, c: { r: number }) => s + c.r, 0) / raw.corners.length;
        const avgCornerG = raw.corners.reduce((s: number, c: { g: number }) => s + c.g, 0) / raw.corners.length;
        const avgCornerB = raw.corners.reduce((s: number, c: { b: number }) => s + c.b, 0) / raw.corners.length;
        const cornerHex: string = rgbToHex(avgCornerR, avgCornerG, avgCornerB);
        const maxDist = Math.max(
          ...raw.corners.map((c: { r: number; g: number; b: number }) =>
            Math.max(
              Math.abs(c.r - avgCornerR),
              Math.abs(c.g - avgCornerG),
              Math.abs(c.b - avgCornerB)
            )
          )
        );
        const lum = relativeLuminanceHex(cornerHex);
        const chroma = hexToOklch(cornerHex).c;
        let backgroundType: LogoBackgroundType;
        if (cornersTransparent) backgroundType = "transparent";
        else if (maxDist > 28) backgroundType = "photo_busy";
        else if (lum > 0.8 && chroma < 0.03) backgroundType = "solid_white";
        else if (lum < 0.03) backgroundType = "solid_dark";
        else backgroundType = "solid_colored";
        results.push({
          fileName: photo.fileName,
          width: raw.nw,
          height: raw.nh,
          hasTransparency: raw.transparentRatio > 0.01,
          backgroundType,
          cornerHex,
          dominantHexes: (raw.dominant as string[]).map((h) => normalizeHex(h) ?? h),
          avgLuminance: Number(raw.avgLuminance.toFixed(3)),
        });
      } catch {
        // foto individual falhou: ignora
      }
    }
      return results;
    } catch {
      return [];
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  });
}

/* ------------------------------------------------------------------ */
/* Layer B: Vision + fail-closed validation                            */
/* ------------------------------------------------------------------ */

const MIN_LOGO_CONFIDENCE = 0.85;
const MIN_LOGO_DIMENSION = 96;
const LOGO_KINDS: LogoKind[] = ["wordmark", "monogram_emblem", "icon_only", "not_a_logo"];
const BG_TYPES: LogoBackgroundType[] = ["transparent", "solid_white", "solid_dark", "solid_colored", "photo_busy"];

export interface RawVisionLogo {
  found?: unknown;
  fileName?: unknown;
  confidence?: unknown;
  kind?: unknown;
  backgroundType?: unknown;
  dominantColors?: unknown;
}

export interface RawVisionPayload {
  logo?: RawVisionLogo;
  brandPalette?: {
    source?: unknown;
    primaryHex?: unknown;
    secondaryHex?: unknown;
    recommendedMode?: unknown;
    rationale?: unknown;
  };
}

export function rejectedLogo(reason: string): DetectedBrandLogo {
  return {
    found: false,
    fileName: null,
    relativePath: null,
    confidence: 0,
    kind: "not_a_logo",
    backgroundType: null,
    treatment: "none",
    cornerHex: null,
    dominantColors: [],
    width: null,
    height: null,
    rejectedReason: reason,
  };
}

/** Fail-closed: só aceita logo com evidência forte e consistente. Tratamento é definido depois. */
export function validateDetectedLogo(
  raw: RawVisionLogo | undefined,
  photos: Pick<DownloadedPhotoInfo, "fileName" | "width" | "height">[],
  pixels: PhotoPixelInspection[] = []
): DetectedBrandLogo {
  if (!raw || raw.found !== true) return rejectedLogo("vision_not_found");
  const confidence = typeof raw.confidence === "number" ? raw.confidence : Number.NaN;
  if (!(confidence >= MIN_LOGO_CONFIDENCE)) return rejectedLogo("low_confidence");
  const kind = LOGO_KINDS.find((k) => k === raw.kind);
  if (!kind || kind === "not_a_logo") return rejectedLogo("not_a_logo");
  const fileName = typeof raw.fileName === "string" ? raw.fileName.replace(/^.*[\\/]/, "") : "";
  const photo = photos.find((p) => p.fileName === fileName);
  if (!fileName || !photo) return rejectedLogo("unknown_file");
  const visionBg = BG_TYPES.find((b) => b === raw.backgroundType);
  if (!visionBg) return rejectedLogo("invalid_background");
  if (visionBg === "photo_busy") return rejectedLogo("photo_busy");
  const px = pixels.find((p) => p.fileName === fileName);
  const width = photo.width ?? px?.width ?? null;
  const height = photo.height ?? px?.height ?? null;
  if (!width || !height || width < MIN_LOGO_DIMENSION || height < MIN_LOGO_DIMENSION) {
    return rejectedLogo("dimension_too_small_or_unknown");
  }
  if (px?.backgroundType === "photo_busy") return rejectedLogo("pixels_photo_busy");
  const backgroundType = px?.backgroundType ?? visionBg;
  const dominantColors = (Array.isArray(raw.dominantColors) ? raw.dominantColors : [])
    .map(normalizeHex)
    .filter((h): h is string => !!h)
    .slice(0, 4);
  const defaultCornerHex =
    backgroundType === "solid_white"
      ? "#ffffff"
      : backgroundType === "solid_dark"
        ? "#111111"
        : backgroundType === "solid_colored"
          ? (dominantColors[0] ?? px?.dominantHexes[0] ?? "#18181b")
          : null;
  return {
    found: true,
    fileName,
    relativePath: `fotos/${fileName}`,
    confidence,
    kind,
    backgroundType,
    treatment: "bare",
    cornerHex: px?.cornerHex ?? defaultCornerHex,
    dominantColors: dominantColors.length ? dominantColors : (px?.dominantHexes ?? []),
    width,
    height,
  };
}

export function resolveLogoTreatment(
  logo: DetectedBrandLogo,
  mode: "dark" | "light"
): LogoTreatment {
  if (!logo.found) return "none";
  switch (logo.backgroundType) {
    case "transparent":
      return "bare";
    case "solid_white":
      return mode === "light" ? "light_multiply" : "badge_surface";
    case "solid_dark":
    case "solid_colored":
      return "badge_surface";
    default:
      return "none";
  }
}

function chooseMode(
  vision: "dark" | "light" | null,
  envLuminance: number | undefined,
  logo: DetectedBrandLogo,
  fallback: "dark" | "light"
): "dark" | "light" {
  const envDark = typeof envLuminance === "number" && envLuminance < 0.35;
  if (logo.found && logo.backgroundType === "solid_white" && !envDark) return "light";
  let score = 0;
  if (vision) score += vision === "light" ? 1 : -1;
  if (typeof envLuminance === "number") {
    if (envLuminance < 0.35) score -= 1.5;
    else if (envLuminance < 0.45) score -= 0.5;
    else if (envLuminance > 0.6) score += 1;
  }
  if (score > 0) return "light";
  if (score < 0) return "dark";
  return vision ?? fallback;
}

function buildVisionPrompt(fileNames: string[]): string {
  return [
    "Você é um diretor de arte. Analise as imagens anexas (avatares/perfil e uma contact sheet) de um negócio.",
    `Arquivos candidatos a logo: ${fileNames.join(", ") || "(nenhum)"}.`,
    "Responda SOMENTE JSON estrito, sem markdown, neste formato:",
    '{"logo":{"found":boolean,"fileName":string,"confidence":0-1,"kind":"wordmark|monogram_emblem|icon_only|not_a_logo","backgroundType":"transparent|solid_white|solid_dark|solid_colored|photo_busy","dominantColors":["#rrggbb"]},',
    '"brandPalette":{"source":"logo|environment","primaryHex":"#rrggbb","secondaryHex":"#rrggbb","recommendedMode":"dark|light","rationale":string}}',
    "Seja conservador: foto de pessoa, fachada ou produto NÃO é logo (found=false). Nunca invente fileName.",
  ].join("\n");
}

function extractJson(text: string): RawVisionPayload | null {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    return parsed && typeof parsed === "object" ? (parsed as RawVisionPayload) : null;
  } catch {
    return null;
  }
}

async function callVision(
  opts: AnalyzeBrandIdentityOptions,
  prioritized: DownloadedPhotoInfo[],
  pixels: PhotoPixelInspection[] = [],
): Promise<RawVisionPayload | null> {
  const pxByFile = new Map(pixels.map((p) => [p.fileName, p]));
  const avatarCandidates = prioritized
    .filter((p) => p.origin === "instagram_avatar" || p.origin === "whatsapp_profile")
    .filter((p) => isImageMime(p.mimeType));
  const graphicMapsCandidates = prioritized
    .filter((p) => !avatarCandidates.includes(p) && isImageMime(p.mimeType))
    .filter((p) => {
      const px = pxByFile.get(p.fileName);
      return (
        p.mimeType === "image/png" ||
        (px != null && px.backgroundType !== "photo_busy") ||
        (typeof p.aspectRatioNumber === "number" && p.aspectRatioNumber >= 2.2)
      );
    });
  const logoCandidates = [...avatarCandidates, ...graphicMapsCandidates].slice(0, 2);

  const sheet =
    opts.contactSheets?.find((s) => s.fileName === "contact-sheet-01.jpg") ?? opts.contactSheets?.[0];
  const images: { mime: string; data: Buffer }[] = logoCandidates.map((p) => ({ mime: p.mimeType, data: p.data }));
  if (sheet && images.length < 3) images.push({ mime: sheet.mimeType, data: sheet.data });
  if (images.length === 0) {
    const first = prioritized.find((p) => isImageMime(p.mimeType));
    if (first) images.push({ mime: first.mimeType, data: first.data });
  }
  if (images.length === 0) return null;

  const promptFileNames = Array.from(
    new Set([...logoCandidates.map((p) => p.fileName), ...prioritized.slice(0, 16).map((p) => p.fileName)]),
  );
  const content: Array<Record<string, unknown>> = [
    { type: "text", text: buildVisionPrompt(promptFileNames) },
    ...images.slice(0, 3).map((img) => ({
      type: "image_url",
      image_url: { url: `data:${img.mime};base64,${img.data.toString("base64")}` },
    })),
  ];
  const timeoutSignal = AbortSignal.timeout(45_000);
  const signal =
    opts.signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([opts.signal, timeoutSignal])
      : timeoutSignal;
  const res = await executeOpenCodeBridgeChat(
    {
      model: opts.modelRef,
      stream: false,
      max_tokens: 2048,
      temperature: 0,
      messages: [{ role: "user", content }],
    },
    { resolvedModelRef: opts.modelRef as string, signal }
  );
  if (!res.ok || res.stream) {
    console.warn("[brand-analyzer] Vision falhou:", res.ok ? "stream inesperado" : res.error);
    return null;
  }
  const choices = res.json.choices as Array<{ message?: { content?: unknown } }> | undefined;
  const rawContent = choices?.[0]?.message?.content;
  const text =
    typeof rawContent === "string"
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent
            .map((part) =>
              part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
                ? (part as { text: string }).text
                : "",
            )
            .join("\n")
        : "";
  if (!text) {
    console.warn("[brand-analyzer] Vision retornou conteúdo vazio.");
    return null;
  }
  const parsed = extractJson(text);
  if (!parsed) {
    console.warn("[brand-analyzer] Vision sem JSON válido:", text.slice(0, 200));
  }
  return parsed;
}

export function buildBrandColorStrategyGuidance(params: {
  swatches: string[];
  logo: DetectedBrandLogo;
  palette: BrandPaletteTokens;
  themePreference?: "auto" | "light" | "dark";
}): {
  brandSwatches: string[];
  suggestedColorStrategies: ImpeccableColorStrategy[];
  colorGuidance: BrandColorStrategyGuidance;
} {
  const realSwatchesRaw: Array<string | null> = [
    ...params.logo.dominantColors.map(normalizeHex),
    ...params.swatches.map(normalizeHex),
  ];
  if (params.palette.source === "logo" || params.palette.source === "environment") {
    realSwatchesRaw.push(normalizeHex(params.palette.seedHex), normalizeHex(params.palette.secondaryHex));
  }
  const brandSwatches = Array.from(
    new Set(realSwatchesRaw.filter((hex): hex is string => Boolean(hex)))
  ).slice(0, 6);

  const suggestedColorStrategies: ImpeccableColorStrategy[] = [...IMPECCABLE_COLOR_STRATEGIES];
  const explicitTheme: "auto" | "light" | "dark" =
    params.themePreference === "light" || params.themePreference === "dark"
      ? params.themePreference
      : "auto";

  const themeNote =
    explicitTheme === "auto"
      ? "Tema (light ou dark) é aberto: escolha a polaridade que melhor serve a cena física e o Visual World escolhidos."
      : `O operador definiu explicitamente themePreference="${explicitTheme}": respeite o modo ${explicitTheme} no Visual World escolhido.`;

  const swatchNote =
    brandSwatches.length > 0
      ? params.logo.found
        ? `Use os brandSwatches reais extraídos da logo (${brandSwatches.join(", ")}) como âncora cromática autêntica.`
        : `Os brandSwatches observados nas fotos (${brandSwatches.join(", ")}) são apenas referência opcional do ambiente real — você tem liberdade total para criar a paleta autoral do Visual World.`
      : "Nenhuma swatch dominante foi extraída de logo/fotos; invente uma paleta autoral coerente com o Visual World e o negócio (nunca use um azul-e-branco corporativo genérico).";

  const baseNote =
    params.logo.found || explicitTheme !== "auto"
      ? `O bloco palette é uma referência calibrada em OKLCH/WCAG AA, não uma camisa-de-força. O Impeccable pode escolher livremente a estratégia de cor mais fiel ao Visual World (${suggestedColorStrategies.join(", ")}), desde que mantenha contraste WCAG AA em todos os textos e botões.`
      : `Sem logo gráfica confirmada e sem tema travado: NÃO copie tokens pré-definidos nem caia em fundo branco/azul genérico. O Impeccable deve inventar polaridade (light ou dark), superfície e estratégia de cor (${suggestedColorStrategies.join(", ")}) próprias do Visual World escolhido, mantendo contraste WCAG AA em todos os textos e botões.`;

  return {
    brandSwatches,
    suggestedColorStrategies,
    colorGuidance: {
      strategies: [...suggestedColorStrategies],
      brandSwatches: [...brandSwatches],
      themePreference: explicitTheme,
      wcagMinimum: "WCAG AA (>= 4.5:1 texto normal, >= 3:1 texto grande)",
      note: `${baseNote} ${swatchNote} ${themeNote}`,
    },
  };
}

export async function analyzeBrandIdentity(opts: AnalyzeBrandIdentityOptions): Promise<BrandIdentityAnalysis> {
  const photos = opts.photos ?? [];
  const niche = opts.niche;
  const themePreference = opts.themePreference;
  try {
    const prioritized = prioritizePhotos(photos);
    let pixels: PhotoPixelInspection[] = opts.pixelInspections ?? [];
    let pixelInspectionUsed = pixels.length > 0;
    if (!opts.pixelInspections) {
      try {
        pixels = await inspectPhotosPixelsWithChromium(photos, { useChromium: opts.useChromium });
        pixelInspectionUsed = pixels.length > 0;
      } catch {
        pixels = [];
      }
    }

    let payload: RawVisionPayload | null = null;
    let visionUsed = false;
    if (!opts.skipVision && opts.modelRef) {
      try {
        payload = await callVision(opts, prioritized, pixels);
        visionUsed = payload !== null;
      } catch {
        payload = null;
      }
    }

    const logo = validateDetectedLogo(payload?.logo, photos, pixels);

    const envLum =
      opts.environmentLuminance ??
      (pixels.length ? pixels.reduce((a, p) => a + p.avgLuminance, 0) / pixels.length : undefined);
    const bp = payload?.brandPalette;
    const visionMode = bp?.recommendedMode === "dark" || bp?.recommendedMode === "light" ? bp.recommendedMode : null;
    const preset = getCalibratedPresetPalette(niche);
    const mode = chooseMode(visionMode, envLum, logo, preset.mode);

    const logoPixel = logo.found ? pixels.find((p) => p.fileName === logo.fileName) : undefined;
    const swatches = Array.from(
      new Set([
        ...logo.dominantColors,
        ...(logoPixel?.dominantHexes ?? []),
        ...pixels.flatMap((p) => p.dominantHexes),
      ])
    ).slice(0, 6);

    const visionPrimary = normalizeHex(bp?.primaryHex);
    const visionSecondary = normalizeHex(bp?.secondaryHex) ?? undefined;
    let seed: string | null = null;
    let source: BrandPaletteTokens["source"] = "preset";
    if (logo.found && (visionPrimary || logo.dominantColors[0])) {
      seed = visionPrimary ?? logo.dominantColors[0];
      source = "logo";
    } else if (visionPrimary) {
      seed = visionPrimary;
      source = "environment";
    } else if (swatches[0]) {
      seed = swatches[0];
      source = "environment";
    }

    const palette = seed
      ? deriveBrandPaletteTokens({
          seedHex: seed,
          secondaryHex: visionSecondary ?? swatches[1],
          mode,
          niche,
          source,
          rationale:
            (typeof bp?.rationale === "string" && bp.rationale.trim()) ||
            `Semente ${seed} (${source}) calibrada em modo ${mode}.`,
        })
      : getCalibratedPresetPalette(niche, mode);

    const finalLogo: DetectedBrandLogo = logo.found
      ? { ...logo, treatment: resolveLogoTreatment(logo, mode) }
      : logo;

    const strategyGuidance = buildBrandColorStrategyGuidance({
      swatches,
      logo: finalLogo,
      palette,
      themePreference,
    });

    return {
      logo: finalLogo,
      palette,
      visionUsed,
      pixelInspectionUsed,
      swatches,
      ...strategyGuidance,
    };
  } catch {
    const fallbackLogo = rejectedLogo("analysis_error");
    const fallbackPalette = getCalibratedPresetPalette(niche);
    const strategyGuidance = buildBrandColorStrategyGuidance({
      swatches: [],
      logo: fallbackLogo,
      palette: fallbackPalette,
      themePreference,
    });
    return {
      logo: fallbackLogo,
      palette: fallbackPalette,
      visionUsed: false,
      pixelInspectionUsed: false,
      swatches: [],
      ...strategyGuidance,
    };
  }
}
