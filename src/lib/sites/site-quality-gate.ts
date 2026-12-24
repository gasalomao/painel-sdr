import postcss from "postcss";
import {
  parseImpeccableDetectOutput,
  validateHtmlCss,
  type ImpeccableFinding,
} from "./impeccable-detector";
import type { SiteBuildStage } from "./opencode-runner";

export interface QualityViolation {
  code: string;
  message: string;
}

export interface StaticScanOptions {
  /** Ativa a exigência de fotos reais de ./fotos/ (só quando o workspace tem fotos). */
  requirePhotos?: boolean;
  /** Arquivo da logo confirmada (ex.: fotos/logo.png): não conta como foto real distinta. */
  logoFileName?: string | null;
  /** Quantidade real de fotos disponíveis em ./fotos/ (para calibrar mínimo de diversidade). */
  availablePhotosCount?: number;
  /** Estágio de build: "preview" exige noindex, bloqueia <form> destravado (se houver) e proíbe preço R$ de criação de site. */
  buildStage?: SiteBuildStage;
  /** Exige ao menos 2 módulos interativos (tabs, accordion/<details>, calculadora, filtro, slider). */
  requireInteractiveModules?: boolean;
  /** Exige links de rota (Google Maps / Waze / Uber) quando há endereço ou coordenadas no briefing. */
  requireMapLinks?: boolean;
  /** Conteúdo de arquivos auxiliares (.css, .js) no workspace para varredura de `fotos/`, fontes e interatividade. */
  extraSources?: Array<{ filename: string; content: string }>;
}

/**
 * Sincronizado com a regra `overused-font` do detector oficial do Impeccable.
 * Avaliado APENAS contra a primeira família da stack tipográfica (fallbacks como
 * `system-ui` ou `Arial` nas posições seguintes são permitidos).
 */
export const OVERUSED_FONT_RE =
  /^(?:inter|roboto|open\s+sans|lato|montserrat|arial|helvetica|fraunces|geist(?:\s+(?:sans|mono))?|space\s+grotesk|plus\s+jakarta\s+sans|instrument\s+(?:serif|sans)|cormorant\s+garamond)$/i;

const PHOTO_REF = /fotos\/(?!contact[-_]?sheet)[a-z0-9_.-]+\.(?:jpe?g|png|webp)/gi;
const MAP_ROUTE_LINK_RE =
  /<a\b[^>]*\bhref\s*=\s*["'][^"']*(?:google\.com\/maps|maps\.google\.com|goo\.gl\/maps|maps\.app\.goo\.gl|waze\.com\/ul|ul\.waze\.com|m\.uber\.com)[^"']*["']/i;

function extractStyleCss(html: string): string {
  return Array.from(html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi))
    .map((m) => m[1])
    .join("\n");
}

function isZeroValue(value: string): boolean {
  return /^0+(?:\.0+)?(?:px|rem|em|%|vh|vw)?$/.test(value.trim());
}

function isUniversalReset(selector: string): boolean {
  return selector
    .split(",")
    .map((part) => part.trim().replace(/\s+/g, " "))
    .some((part) => /^\*(?:::(?:before|after))?$/.test(part));
}

/**
 * Valida se o CSS contém ao menos uma curva `cubic-bezier(x1, y1, x2, y2)` ease-out válida
 * (ex.: expo, quint, quart, cubic ou material ease-out), sem exigir string literal fixa.
 */
export function hasValidEaseOutBezier(css: string): boolean {
  const re = /cubic-bezier\(\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*,\s*([+-]?\d*\.?\d+)\s*\)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    const x1 = Number.parseFloat(match[1]);
    const y1 = Number.parseFloat(match[2]);
    const x2 = Number.parseFloat(match[3]);
    const y2 = Number.parseFloat(match[4]);
    if (![x1, y1, x2, y2].every(Number.isFinite)) continue;
    // x1 e x2 no domínio [0, 1]; desaceleração suave sem overshoot elástico exagerado.
    if (x1 >= 0 && x1 <= 1 && x2 >= 0 && x2 <= 1 && y1 >= 0 && y1 <= 1.15 && y2 >= 0.8 && y2 <= 1.1) {
      return true;
    }
  }
  return false;
}

function hasNoIndexMeta(html: string): boolean {
  const metas = html.match(/<meta\b[^>]*>/gi) || [];
  return metas.some((tag) => {
    const isRobots = /\bname\s*=\s*["']robots["']/i.test(tag);
    const hasNoIndex = /\bcontent\s*=\s*["'][^"']*\bnoindex\b[^"']*["']/i.test(tag);
    return isRobots && hasNoIndex;
  });
}

function findUnlockedPreviewForms(html: string): number {
  let unlockedCount = 0;
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  for (const match of html.matchAll(formRe)) {
    const attrs = match[1] || "";
    const body = match[2] || "";

    if (/\bdata-(?:preview-locked|locked|demo-only)\b/i.test(attrs)) continue;
    if (/\bonsubmit\s*=\s*["'][^"']*(?:return\s+false|preventDefault)[^"']*["']/i.test(attrs)) continue;
    if (/<fieldset\b[^>]*\bdisabled\b/i.test(body)) continue;

    const hasRealAction = /\baction\s*=\s*["'](?!#|javascript:)[^"']+["']/i.test(attrs);
    const submitInputs = Array.from(body.matchAll(/<input\b([^>]*\btype\s*=\s*["']submit["'][^>]*)>/gi));
    const buttons = Array.from(body.matchAll(/<button\b([^>]*)>/gi)).filter(
      (b) => !/\btype\s*=\s*["'](?:button|reset)["']/i.test(b[1] || "")
    );
    const textInputs = Array.from(body.matchAll(/<(?:input|textarea|select)\b([^>]*)>/gi)).filter(
      (inp) => !/\btype\s*=\s*["'](?:hidden)["']/i.test(inp[1] || "")
    );

    const hasEnabledSubmit =
      submitInputs.some((m) => !/\bdisabled\b/i.test(m[1] || "")) ||
      buttons.some((m) => !/\bdisabled\b/i.test(m[1] || ""));
    const hasEnabledInputs = textInputs.some((m) => !/\bdisabled\b/i.test(m[1] || ""));

    if (hasRealAction || hasEnabledSubmit || (hasEnabledInputs && submitInputs.length + buttons.length === 0)) {
      unlockedCount += 1;
    }
  }
  return unlockedCount;
}

function stripTags(htmlFragment: string): string {
  return htmlFragment
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasPreviewPricingLeak(html: string): boolean {
  const fullText = stripTags(html);
  // Endurecido para evitar falsos positivos em tabelas de preços reais do negócio local
  // (ex.: "Corte R$ 50", "Avaliação R$ 150", "Plano mensal R$ 199") — bloqueia apenas
  // vazamento explícito de preço comercial de criação/hospedagem/pacote/mensalidade de site.
  const agencyOfferPhrase =
    "(?:" +
    "(?:cria[çc][aã]o|desenvolvimento|constru[çc][aã]o|manuten[çc][aã]o|hospedagem|implanta[çc][aã]o|mensalidade|plano|pacote|assinatura)\\s+(?:de|do|da|para)\\s+(?:seu\\s+|este\\s+|um\\s+)?(?:site|landing(?:\\s+page)?|p[aá]gina\\s+web)" +
    "|pacote\\s+(?:do\\s+)?site" +
    "|mensalidade\\s+(?:do\\s+)?site" +
    "|(?:seu|este|um)\\s+(?:novo\\s+)?site(?:\\s+profissional|\\s+no\\s+ar|\\s+pronto|\\s+completo)?" +
    "|site\\s+(?:profissional|institucional|no\\s+ar|completo|pronto)" +
    "|(?:cria[çc][aã]o|desenvolvimento)\\s+de\\s+landing(?:\\s+page)?" +
    ")";
  const priceToken = "R\\$\\s*\\d[\\d.,]*";
  const agencyOfferThenPriceRe = new RegExp(`${agencyOfferPhrase}[^.!?\\n]{0,80}${priceToken}`, "i");
  const priceThenAgencyOfferRe = new RegExp(`${priceToken}[^.!?\\n]{0,80}${agencyOfferPhrase}`, "i");
  const directSitePriceRe = /\bsite\s+(?:por\s+(?:apenas\s+)?|a\s+partir\s+de\s+)R\$\s*\d/i;

  return (
    agencyOfferThenPriceRe.test(fullText) ||
    priceThenAgencyOfferRe.test(fullText) ||
    directSitePriceRe.test(fullText)
  );
}

const INTERNAL_META_COPY_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "estágio preview", re: /\best[aá]gio\s+preview\b/i },
  {
    label: "sem preço de criação",
    re: /\b(?:n[aã]o\s+h[aá]|sem)\s+pre[çc]o\s+de\s+cria[çc][aã]o\b/i,
  },
  {
    label: "preço de criação, desenvolvimento ou mensalidade",
    re: /\bpre[çc]o\s+de\s+cria[çc][aã]o\s*,\s*desenvolvimento\s+ou\s+mensalidade\b/i,
  },
  {
    label: "página de apresentação comercial",
    re: /\bp[aá]gina\s+de\s+apresenta[çc][aã]o\s+comercial\b/i,
  },
  {
    label: "sem vínculo com plataformas",
    re: /\bsem\s+v[ií]nculo\s+com\s+plataformas\b/i,
  },
  {
    label: "CTA direto pelo WhatsApp do negócio",
    re: /\bcta\s+direto\s+pelo\s+whatsapp\s+do\s+neg[oó]cio\b/i,
  },
  {
    label: "Lorem ipsum",
    re: /\blorem\s+ipsum\b/i,
  },
  {
    label: 'bullet cru de endereço ("· Av." / "· R.")',
    re: /·\s*(?:Av\.|R\.)\s/i,
  },
  {
    label: "telefone cru sem máscara (55...)",
    re: /(?<!\d|\+)55\d{10,11}(?!\d)|(?<!\d|\+)55\d{2}\s+\d{4,5}-\d{4}(?!\d)/,
  },
  {
    label: "instrução interna (não informado no Google Maps)",
    re: /\bn[aã]o\s+informado\s+no\s+google\s+maps\b/i,
  },
  {
    label: "instrução interna (não invente dias/horários)",
    re: /\bn[aã]o\s+invente\s+(?:dias|hor[aá]rios)\b/i,
  },
  {
    label: "instrução interna do briefing (extrair apenas do texto real)",
    re: /\bextrair\s+apenas\s+do\s+texto\s+real\b/i,
  },
  {
    label: "meta-texto de acervo de fotos",
    re: /\bacervo\s+(?:real|atual)\s+de\s+\d+\s+foto/i,
  },
  {
    label: "meta-texto de composição de fotos",
    re: /\bselecionadas\s+\d+\s+para\s+esta\s+composi[çc][aã]o\b/i,
  },
];

function findInternalMetaCopyLeak(html: string): string | null {
  const visibleText = stripTags(html);
  for (const item of INTERNAL_META_COPY_PATTERNS) {
    if (item.re.test(visibleText)) {
      return item.label;
    }
  }
  return null;
}

function hasUnloadedFontPreload(html: string, css: string): boolean {
  const linkTags = html.match(/<link\b[^>]*>/gi) || [];
  const fontPreloads = linkTags.filter(
    (tag) =>
      /\brel\s*=\s*["'][^"']*\bpreload\b[^"']*["']/i.test(tag) &&
      /\bas\s*=\s*["']font["']/i.test(tag)
  );
  if (fontPreloads.length === 0) return false;

  const hasGoogleFontsCss = linkTags.some(
    (tag) =>
      /\brel\s*=\s*["'][^"']*\bstylesheet\b[^"']*["']/i.test(tag) &&
      /\bhref\s*=\s*["'][^"']*fonts\.googleapis\.com\/css[^"']*["']/i.test(tag)
  );

  const fontFaceBlocks = Array.from(css.matchAll(/@font-face\s*\{[\s\S]*?\}/gi)).map((m) => m[0]);
  const fontFaceCss = fontFaceBlocks.join("\n").toLowerCase();

  for (const tag of fontPreloads) {
    const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    const href = (hrefMatch?.[1] || "").trim();
    if (!href) return true;

    const isGoogleFontAsset = /(?:fonts\.gstatic\.com|fonts\.googleapis\.com)/i.test(href);
    if (isGoogleFontAsset) {
      if (!hasGoogleFontsCss && fontFaceBlocks.length === 0) {
        return true;
      }
      continue;
    }

    if (fontFaceBlocks.length === 0) {
      return true;
    }

    const cleanHref = href.split(/[?#]/)[0] || "";
    const fileName = cleanHref.split("/").pop()?.toLowerCase() || "";
    if (fileName && !fontFaceCss.includes(fileName)) {
      return true;
    }
  }

  return false;
}

function hasExecutableScript(html: string, extraJsSources: string[] = []): boolean {
  if (extraJsSources.some((src) => src.trim().length > 0)) {
    return true;
  }

  const htmlWithoutComments = html.replace(/<!--[\s\S]*?-->/g, " ");
  const scriptTags = Array.from(htmlWithoutComments.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi));
  for (const match of scriptTags) {
    const attrs = match[1] || "";
    const body = (match[2] || "").trim();
    const typeMatch = attrs.match(/\btype\s*=\s*["']([^"']+)["']/i);
    const scriptType = (typeMatch?.[1] || "").trim().toLowerCase();
    if (scriptType === "application/ld+json" || scriptType === "application/json") {
      continue;
    }
    if (/\bsrc\s*=\s*["'][^"']+["']/i.test(attrs)) {
      return true;
    }
    if (body.length > 0) {
      return true;
    }
  }

  // Fallback para handlers inline explícitos (ex.: onclick="toggleMenu()")
  if (/\bon(?:click|change|input|toggle)\s*=\s*["'][^"']+["']/i.test(htmlWithoutComments)) {
    return true;
  }

  return false;
}

function findDeadInteractiveUiControls(html: string, extraJsSources: string[] = []): string[] {
  if (hasExecutableScript(html, extraJsSources)) {
    return [];
  }

  const htmlWithoutNoise = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");

  const dead: string[] = [];

  // 1. Botão de menu mobile / hambúrguer / drawer sem nenhum <script>
  const buttons = Array.from(htmlWithoutNoise.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi));
  const hasMenuButton = buttons.some((m) => {
    const attrs = m[1] || "";
    const text = (m[2] || "").replace(/<[^>]+>/g, " ").trim();
    const isMenuAttr =
      /\b(?:class|id|aria-label|data-[a-z0-9_-]+)\s*=\s*["'][^"']*(?:menu|hambur|burger|drawer|nav-toggle|mobile-nav|mobile-menu|toggle-nav)[^"']*["']/i.test(
        attrs
      ) || /\b(?:aria-controls|aria-expanded)\s*=/i.test(attrs);
    const isMenuGlyph = /[☰≡]|&#9776;|&equiv;/i.test(m[2] || "") || /^menu$/i.test(text);
    return isMenuAttr || isMenuGlyph;
  });
  if (hasMenuButton) {
    dead.push("botão de menu mobile/drawer");
  }

  // 2. Abas múltiplas (2+ tabs) sem nenhum <script>
  const tabCount = (
    htmlWithoutNoise.match(
      /<(?:button|a)\b[^>]*(?:\brole\s*=\s*["']tab["']|\bdata-tab(?:-target)?\s*=|\bclass\s*=\s*["'][^"']*\btab-btn\b)/gi
    ) || []
  ).length;
  if (tabCount >= 2) {
    dead.push(`${tabCount} abas (tabs)`);
  }

  // 3. Filtros múltiplos (2+ botões de filtro) sem nenhum <script>
  const filterCount = (
    htmlWithoutNoise.match(
      /<(?:button|a)\b[^>]*(?:\bdata-filter\s*=|\bdata-category\s*=|\bclass\s*=\s*["'][^"']*\bfilter-btn\b)/gi
    ) || []
  ).length;
  if (filterCount >= 2) {
    dead.push(`${filterCount} filtros interativos`);
  }

  // 4. Modais / carrosséis / accordions JS sem <script>
  if (/\bdata-(?:modal|carousel|slider|accordion)\b/i.test(htmlWithoutNoise)) {
    dead.push("modal/carrossel/accordion JS");
  }

  return dead;
}

export function countInteractiveModules(html: string, extraJsSources: string[] = []): number {
  const jsBundle = extraJsSources.join("\n");
  const combined = `${html}\n${jsBundle}`;
  let modules = 0;

  // 1. FAQ / Accordion nativo <details><summary> ou accordion JS
  if (/<details\b[\s\S]*?<summary\b/i.test(html)) {
    modules += 1;
  } else if (/(?:data-accordion|class\s*=\s*["'][^"']*accordion|aria-expanded)/i.test(combined)) {
    modules += 1;
  }

  // 2. Tabs de especialidades / serviços
  if (
    /(?:role\s*=\s*["']tablist["']|role\s*=\s*["']tab["']|data-tab(?:-target)?\s*=|class\s*=\s*["'][^"']*\btab-btn\b)/i.test(
      combined
    )
  ) {
    modules += 1;
  }

  // 3. Filtro de serviços / portfólio
  if (/(?:data-filter\s*=|data-category\s*=|class\s*=\s*["'][^"']*\bfilter-btn\b)/i.test(combined)) {
    modules += 1;
  }

  // 4. Calculadora / Simulador interativo
  if (
    /<input\b[^>]*\btype\s*=\s*["']range["']/i.test(html) ||
    /(?:data-calculator|data-simulator|\bcalculadora\b|\bsimulador\b)/i.test(combined)
  ) {
    modules += 1;
  }

  // 5. Slider / Carrossel
  if (/(?:data-slider|data-carousel|class\s*=\s*["'][^"']*(?:carousel|slider-track|swiper))/i.test(combined)) {
    modules += 1;
  }

  // 6. Modal / Drawer / Agenda visual interativa
  if (/(?:role\s*=\s*["']dialog["']|data-modal|data-booking|data-schedule-slot)/i.test(combined)) {
    modules += 1;
  }

  return modules;
}

export interface HtmlMotionAudit {
  keyframesCount: number;
  transitionCount: number;
  hasEaseOutBezier: boolean;
  hasReducedMotion: boolean;
  hasScrollMotion: boolean;
  hasJsScrollFallback: boolean;
  interactiveModulesCount: number;
  summary: string;
}

function findMalformedDetailsSummary(html: string): string | null {
  const sanitized = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");

  const openDetails = (sanitized.match(/<details\b[^>]*>/gi) || []).length;
  const closeDetails = (sanitized.match(/<\/details\s*>/gi) || []).length;
  const openSummary = (sanitized.match(/<summary\b[^>]*>/gi) || []).length;
  const closeSummary = (sanitized.match(/<\/summary\s*>/gi) || []).length;

  if (openDetails === 0 && closeDetails === 0 && openSummary === 0 && closeSummary === 0) {
    return null;
  }

  if (openDetails !== closeDetails) {
    return `Desequilíbrio de tags <details> (${openDetails} abertura(s) vs ${closeDetails} fechamento(s)).`;
  }
  if (openSummary !== closeSummary) {
    return `Desequilíbrio de tags <summary> (${openSummary} abertura(s) vs ${closeSummary} fechamento(s)).`;
  }
  if (openSummary > 0 && openDetails === 0) {
    return `Tag <summary> órfã fora de <details>.`;
  }

  const blocks = Array.from(sanitized.matchAll(/<details\b[^>]*>([\s\S]*?)<\/details\s*>/gi));
  if (blocks.length !== openDetails) {
    return `Aninhamento inválido ou bloco <details> sem fechamento adequado.`;
  }
  for (let i = 0; i < blocks.length; i++) {
    const inner = blocks[i]?.[1] || "";
    if (!/<summary\b[^>]*>[\s\S]*?<\/summary\s*>/i.test(inner)) {
      return `Bloco <details> #${i + 1} sem <summary>...</summary> completo dentro.`;
    }
  }

  return null;
}

/**
 * Audita objetivamente sinais de animação autoral (`@keyframes`, transições,
 * curvas `cubic-bezier` ease-out, `prefers-reduced-motion` e módulos interativos)
 * para subsidiar o Finish Reviewer sem reprovar fixtures minimalistas por estilo.
 */
export function auditHtmlMotionSignals(html: string, extraCss = ""): HtmlMotionAudit {
  const css = [extractStyleCss(html), extraCss].filter(Boolean).join("\n");
  const keyframesCount = (css.match(/@(?:-[a-z]+-)?keyframes\b/gi) || []).length;
  const transitionMatches = css.match(/\btransition(?:-property)?\s*:[^;}{]+/gi) || [];
  const transitionCount = transitionMatches.filter((decl) => !/:\s*none\b/i.test(decl)).length;
  const hasEaseOutBezier = hasValidEaseOutBezier(css);
  const hasReducedMotion = /@media\s*\([^)]*prefers-reduced-motion\s*:\s*reduce\s*\)/i.test(css);
  const hasJsScrollFallback =
    /\bIntersectionObserver\b/.test(html) ||
    /\baddEventListener\s*\(\s*["']scroll["']/i.test(html) ||
    /\bonscroll\s*=/i.test(html) ||
    (/\brequestAnimationFrame\b/.test(html) && /\b(?:scrollY|pageYOffset|getBoundingClientRect)\b/.test(html));
  const hasScrollMotion =
    /(?:animation-timeline\s*:\s*(?:view|scroll)\(|scroll-timeline\s*:)/i.test(css) ||
    hasJsScrollFallback;
  const interactiveModulesCount = countInteractiveModules(html);

  const summary = [
    `@keyframes=${keyframesCount}`,
    `transições=${transitionCount}`,
    `curva_ease_out=${hasEaseOutBezier ? "sim" : "não"}`,
    `scroll_motion=${hasScrollMotion ? "sim" : "não"}`,
    `js_scroll_fallback=${hasJsScrollFallback ? "sim" : "não"}`,
    `prefers_reduced_motion=${hasReducedMotion ? "sim" : "não"}`,
    `módulos_interativos=${interactiveModulesCount}`,
  ].join(" | ");

  return {
    keyframesCount,
    transitionCount,
    hasEaseOutBezier,
    hasReducedMotion,
    hasScrollMotion,
    hasJsScrollFallback,
    interactiveModulesCount,
    summary,
  };
}

/**
 * Camada 2 — gate físico leve e de segurança comercial (sem browser):
 * bloqueia apenas invariantes físicos reais (`css-invalid`, `universal-padding`,
 * `missing-real-photos`) e segurança comercial de prévia (`missing-noindex`,
 * `unlocked-preview-form`, `preview-pricing-leak`), além de `missing-map-links`
 * quando solicitado. Não impõe fontes, quantidade rígida de widgets ou regras de motion.
 */
export function scanHtmlStatic(html: string, options: StaticScanOptions = {}): QualityViolation[] {
  const violations: QualityViolation[] = [];
  const extraCssSources = (options.extraSources ?? []).filter((s) => /\.css$/i.test(s.filename));
  const extraJsSources = (options.extraSources ?? [])
    .filter((s) => /\.m?js$/i.test(s.filename))
    .map((s) => s.content);
  const extraCss = extraCssSources.map((s) => s.content).join("\n");

  const css = [extractStyleCss(html), extraCss].filter(Boolean).join("\n");
  const cssValidation = validateHtmlCss(html, extraCssSources);

  if (!cssValidation.valid) {
    violations.push({
      code: "css-invalid",
      message: `O CSS não parseia e o navegador descarta o stylesheet: ${cssValidation.errors.join(" | ")}`,
    });
    return violations;
  }

  // Reset universal com padding não-zero
  try {
    const root = postcss.parse(css);
    root.walkRules((rule) => {
      if (!isUniversalReset(rule.selector)) return;
      rule.walkDecls(/^padding/, (decl) => {
        if (!isZeroValue(decl.value)) {
          violations.push({
            code: "universal-padding",
            message: `Reset universal "${rule.selector.trim()}" com ${decl.prop}: ${decl.value}. Use 0 e aplique espaçamento apenas em containers/seções.`,
          });
        }
      });
    });
  } catch {
    // já sinalizado por css-invalid
  }

  // Tag <json-ld> inválida (navegador imprime o JSON cru visível no corpo da página)
  if (/<json-ld\b/i.test(html)) {
    violations.push({
      code: "invalid-json-ld-tag",
      message:
        'Tag HTML inválida `<json-ld>` detectada (o navegador exibe JSON cru na página). Substitua por `<script type="application/ld+json">...</script>`.',
    });
  }

  // <link rel="preload" as="font"> sem @font-face nem stylesheet correspondente
  if (hasUnloadedFontPreload(html, css)) {
    violations.push({
      code: "unloaded-font-preload",
      message:
        'Fonte preloaded via `<link rel="preload" as="font">` sem regra `@font-face` correspondente no CSS (a fonte não carrega e cai na fonte do sistema). Declare `@font-face` completo ou use Google Fonts `<link rel="stylesheet">`.',
    });
  }

  // Vazamento de notas internas de prompt/prévia ou dados crus do Maps no texto visível da página
  const leakedMetaPhrase = findInternalMetaCopyLeak(html);
  if (leakedMetaPhrase) {
    violations.push({
      code: "internal-meta-copy-leak",
      message: `Nota interna de prompt ou dado cru vazou para o texto visível ("${leakedMetaPhrase}"). Remova qualquer aviso interno sobre estágio preview/política de criação, "Lorem ipsum", bullets crus ("· Av."/"· R.") ou telefones crus (55...) do HTML visível.`,
    });
  }

  // Tag <details>/<summary> malformada (quebra FAQ / deixa conteúdo exposto ou irresponsivo)
  const malformedDetails = findMalformedDetailsSummary(html);
  if (malformedDetails) {
    violations.push({
      code: "malformed-details-summary",
      message: `${malformedDetails} Corrija cada item FAQ para usar \`<details><summary>Pergunta</summary><div>Resposta</div></details>\` devidamente fechado.`,
    });
  }

  // Controles interativos (botão de menu mobile, abas, filtros, modais) declarados no HTML mas com 0 <script>
  const deadInteractive = findDeadInteractiveUiControls(html, extraJsSources);
  if (deadInteractive.length > 0) {
    violations.push({
      code: "dead-interactive-ui",
      message: `Controles interativos declarados (${deadInteractive.join(", ")}), mas existem 0 <script> executáveis no HTML/workspace — menu mobile ou abas ficam mortos ao clicar.`,
    });
  }

  if (options.requirePhotos) {
    const allSources = [html, ...(options.extraSources ?? []).map((s) => s.content)];
    const trimmedLogo = options.logoFileName?.trim() || "";
    const logoName = trimmedLogo
      ? trimmedLogo.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop()?.toLowerCase() || null
      : null;
    const allMatches = allSources
      .flatMap((src) => src.match(PHOTO_REF) || [])
      .filter((ref) => !logoName || ref.split("/").pop()?.toLowerCase() !== logoName);
    const refs = new Set(allMatches.map((r) => r.toLowerCase()));
    const available = options.availablePhotosCount;
    const minRequired = typeof available === "number" && available > 0 && available < 3 ? available : 3;
    const repeatedMonophoto =
      (typeof available !== "number" || available >= 2) &&
      allMatches.length >= 2 &&
      refs.size <= 1;

    if (refs.size < minRequired || repeatedMonophoto) {
      violations.push({
        code: "missing-real-photos",
        message: `Diversidade insuficiente de imagens: apenas ${refs.size} foto(s) distinta(s) de ./fotos/ encontrada(s) em HTML/CSS/JS (${allMatches.length} referência(s) totais). Distribua no mínimo ${minRequired} fotos distintas entre hero, serviços e galeria.`,
      });
    }
  }

  if (options.buildStage === "preview") {
    if (!hasNoIndexMeta(html)) {
      violations.push({
        code: "missing-noindex",
        message: 'Prévia em buildStage="preview" exige <meta name="robots" content="noindex, nofollow"> no <head>.',
      });
    }

    // Não exige <form> na prévia; só bloqueia caso o HTML inclua um <form> destravado com envio real.
    const unlockedForms = findUnlockedPreviewForms(html);
    if (unlockedForms > 0) {
      violations.push({
        code: "unlocked-preview-form",
        message: `Prévia contém ${unlockedForms} <form> destravado(s) com envio ativo antes da compra. Prefira CTA direto no WhatsApp ou trave o formulário com disabled / data-preview-locked="true".`,
      });
    }

    if (hasPreviewPricingLeak(html)) {
      violations.push({
        code: "preview-pricing-leak",
        message: "Prévia contém preço comercial de criação/desenvolvimento/plano de site (R$) no rodapé ou CTA final. Remova qualquer preço de venda do site na prévia.",
      });
    }
  }

  if (options.requireMapLinks && !MAP_ROUTE_LINK_RE.test(html)) {
    violations.push({
      code: "missing-map-links",
      message: "Endereço ou coordenadas presentes no briefing, mas faltam links de rota (Google Maps, Waze ou Uber) na página.",
    });
  }

  return violations;
}

/**
 * Resume de forma enxuta e acionável os achados bloqueantes do detector oficial do Impeccable
 * a partir do JSON estruturado (`ImpeccableFinding[]` ou stdout JSON de `impeccable detect --json`),
 * com fallback para formato textual legado.
 */
export function summarizeDetectorFindings(
  rawOutputOrFindings: string | ImpeccableFinding[],
  maxItems = 25
): string {
  const allFindings = Array.isArray(rawOutputOrFindings)
    ? rawOutputOrFindings
    : parseImpeccableDetectOutput(rawOutputOrFindings).findings;

  const blockingFindings = allFindings.filter((f) => !f.advisory && f.severity !== "advisory");
  if (blockingFindings.length === 0) return "";

  const groups = new Map<
    string,
    { severity: string; selectors: string[]; messages: string[]; count: number }
  >();

  let collected = 0;
  for (const finding of blockingFindings) {
    if (collected >= maxItems) break;
    const rule = finding.rule.trim() || "unknown";
    const group = groups.get(rule) ?? {
      severity: finding.severity,
      selectors: [],
      messages: [],
      count: 0,
    };
    group.count += 1;
    if (finding.severity === "error") group.severity = "error";
    if (finding.selector && !group.selectors.includes(finding.selector) && group.selectors.length < 6) {
      group.selectors.push(finding.selector);
    }
    const cleanMsg = finding.message.replace(/\s+/g, " ").trim().slice(0, 160);
    if (cleanMsg && !group.messages.includes(cleanMsg) && group.messages.length < 2) {
      group.messages.push(cleanMsg);
    }
    groups.set(rule, group);
    collected += 1;
  }

  return Array.from(groups.entries())
    .map(([rule, group]) => {
      const selPart = group.selectors.length > 0 ? ` [${group.selectors.join(", ")}]` : "";
      const msgPart = group.messages.length > 0 ? ` — ${group.messages.join(" | ")}` : "";
      return `[${rule}] (${group.severity}, ${group.count}×)${selPart}${msgPart}`;
    })
    .join("\n");
}

function collectTargetTokensForViolations(violations: QualityViolation[]): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const addToken = (raw: string) => {
    const clean = raw.trim();
    if (clean.length < 2) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tokens.push(clean);
  };

  for (const v of violations) {
    const code = (v.code || "").toLowerCase();
    const msg = v.message || "";

    // Seletores #id e .classe explícitos na mensagem
    for (const m of msg.matchAll(/(?:#|\.)[a-zA-Z_-][a-zA-Z0-9_-]{1,40}/g)) {
      addToken(m[0]);
    }
    for (const m of msg.matchAll(/\[([a-zA-Z0-9_-]+)=/g)) {
      addToken(m[1]);
    }

    if (code.includes("header") || code.includes("mobile-drawer") || code.includes("cta-occluded")) {
      addToken("<header");
      addToken("menu");
      addToken("drawer");
      addToken("<nav");
    } else if (code.includes("details")) {
      addToken("<details");
      addToken("<summary");
    } else if (code.includes("contrast")) {
      addToken("<footer");
      addToken("wa.me");
      addToken("btn");
    } else if (code.includes("stuck-invisible")) {
      addToken("opacity: 0");
      addToken("opacity:0");
      addToken("data-reveal");
      addToken("IntersectionObserver");
    } else if (code.includes("json-ld")) {
      addToken("<json-ld");
    } else if (code.includes("noindex")) {
      addToken("<head");
    } else if (code.includes("font-preload")) {
      addToken("preload");
    } else if (code.includes("overflow") || code.includes("collapsed-page-width")) {
      addToken("overflow");
      addToken("100vw");
      addToken("body");
    } else if (code.includes("dead-interactive")) {
      addToken("<button");
      addToken("</body");
    } else if (code.includes("css-invalid")) {
      addToken("<style");
    } else if (code.includes("finish-review")) {
      for (const word of ["header", "hero", "footer", "nav", "galeria", "gallery", "faq", "details", "menu", "cta"]) {
        if (msg.toLowerCase().includes(word)) addToken(word);
      }
    }
  }

  return tokens.slice(0, 18);
}

/**
 * Extrai trechos direcionados com número de linha (`L###: ...`) do `index.html` ao redor
 * dos seletores/tags citados pelas violações para que modelos gratuitos façam reparo cirúrgico sem ler o arquivo inteiro.
 */
export function extractTargetedHtmlSnippets(
  htmlSource: string,
  violations: QualityViolation[],
  maxChars = 4500
): string {
  const source = typeof htmlSource === "string" ? htmlSource : "";
  if (!source.trim() || violations.length === 0) return "";

  const lines = source.split(/\r?\n/);
  if (lines.length === 0) return "";
  const tokens = collectTargetTokensForViolations(violations);
  if (tokens.length === 0) return "";

  const lowerLines = lines.map((l) => l.toLowerCase());
  const hitIndices: number[] = [];

  for (const token of tokens) {
    const tokenLower = token.toLowerCase();
    let hitsForToken = 0;
    for (let i = 0; i < lowerLines.length; i++) {
      if (lowerLines[i].includes(tokenLower)) {
        hitIndices.push(i);
        hitsForToken += 1;
        if (hitsForToken >= 2) break;
      }
    }
  }

  if (hitIndices.length === 0) return "";

  // Constrói janelas ±8 linhas e mescla intervalos sobrepostos
  const windows = hitIndices
    .map((idx) => ({
      start: Math.max(0, idx - 8),
      end: Math.min(lines.length - 1, idx + 8),
    }))
    .sort((a, b) => a.start - b.start);

  const merged: Array<{ start: number; end: number }> = [];
  for (const win of windows) {
    const prev = merged[merged.length - 1];
    if (prev && win.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, win.end);
    } else {
      merged.push({ ...win });
    }
  }

  const padWidth = Math.max(3, String(lines.length).length);
  const chunks: string[] = [];
  let usedChars = 0;

  for (const range of merged) {
    const header = `--- Linhas L${String(range.start + 1).padStart(padWidth, "0")}-L${String(range.end + 1).padStart(padWidth, "0")} ---`;
    const bodyLines: string[] = [];
    for (let i = range.start; i <= range.end; i++) {
      const lineNum = `L${String(i + 1).padStart(padWidth, "0")}`;
      const text = lines[i].length > 260 ? `${lines[i].slice(0, 257)}...` : lines[i];
      bodyLines.push(`${lineNum}: ${text}`);
    }
    const block = `${header}\n${bodyLines.join("\n")}`;
    if (usedChars > 0 && usedChars + block.length + 2 > maxChars) {
      break;
    }
    chunks.push(block.slice(0, maxChars - usedChars));
    usedChars += block.length + 2;
    if (usedChars >= maxChars) break;
  }

  return chunks.join("\n\n");
}

/**
 * Prompt de correção cirúrgica enviado ao OpenCode quando o gate físico/comercial reprova.
 * Orienta reparo mínimo em-place no arquivo existente — sem redesenhar o site.
 */
export function buildQualityCorrectionPrompt(
  violations: QualityViolation[],
  attempt: number,
  maxLoops: number,
  htmlSource?: string,
  advisoryDetectorNotes?: string[]
): string {
  const targetedSnippets = htmlSource
    ? extractTargetedHtmlSnippets(htmlSource, violations)
    : "";
  const extraDetectorNotes = Array.isArray(advisoryDetectorNotes)
    ? advisoryDetectorNotes.map((s) => s.trim()).filter(Boolean).slice(0, 6)
    : [];

  return [
    `# CORREÇÃO CIRÚRGICA EM-PLACE (tentativa ${attempt}/${maxLoops})`,
    "",
    "O `index.html` gerado foi REPROVADO na checagem física/comercial ou revisão Impeccable.",
    "Aplique APENAS o reparo mínimo em-place no `index.html` EXISTENTE para corrigir os defeitos listados abaixo.",
    "Preserve integralmente o design, a tipografia, a paleta, o conteúdo real do negócio, as seções e as fotos de `./fotos/`.",
    "NÃO recomece do zero, NÃO troque a arquitetura nem remova seções existentes.",
    "",
    "## Defeitos físicos/comerciais a corrigir",
    ...violations.map((v, i) => `${i + 1}. [${v.code}] ${v.message}`),
    ...(extraDetectorNotes.length > 0
      ? [
          "",
          "## Avisos adicionais do detector Impeccable (aproveite para limpar sem quebrar o layout)",
          ...extraDetectorNotes.map((note) => `- ${note}`),
        ]
      : []),
    ...(targetedSnippets
      ? [
          "",
          "## Trechos exatos do index.html atual (com número de linha)",
          targetedSnippets,
        ]
      : []),
    "",
    "## Diretrizes de reparo mínimo em-place",
    "- **Zero conteúdo preso invisível (`opacity: 0`):** todo elemento `[data-reveal]`, `section`, `img` ou `iframe` visível DEVE terminar em `opacity: 1` após scroll (com fallback seguro caso JS/observer não dispare).",
    "- **Coreografia de scroll real (`insufficient-scroll-motion`):** quando esse defeito aparecer, adicione movimento ligado ao scroll em pelo menos 3 faixas distintas (ex.: `@supports (animation-timeline: view())` **com** fallback JS leve via `requestAnimationFrame` + `scroll` atualizando `transform`/`clip-path`/barra de progresso — mantendo conteúdo sempre visível em `opacity: 1` e respeitando `@media (prefers-reduced-motion: reduce)`).",
    "- **Hero, Header & Mobile íntegros:** mantenha `<h1>` e CTA/WhatsApp visíveis, desobstruídos (nunca cobertos por `<img>` ou elemento irmão), sem colisão entre logo/título e botão CTA/menu no `<header>`, sem largura desktop colapsada (< 760px), sem grid de 2+ colunas com 1 único filho deixando coluna vazia, sem texto vazando da borda de cards (horizontal ou vertical), sem distorção extrema de aspect-ratio em fotos e com menu mobile realmente clicável em 390px abrindo drawer com `width >= 180px`, `height >= 100px`, fundo sólido legível e `>= 2` links clicáveis (com `<script>` funcional e zero erros JS/assets 404). Qualquer drawer/menu mobile fechado DEVE permanecer oculto por padrão (`display: none` ou `visibility: hidden; pointer-events: none; transform: translateX(100%)` fora de `<header>` com `backdrop-filter` — NUNCA `inset: 0 100% 0 0` que vaza links sobre a página).",
    "- **Contraste, fontes, FAQ e marcação válidos:** contraste WCAG AA (>= 4.5:1 corpo, >= 3:1 texto grande e estrelas/ícones >= 2.5:1, incluindo rodapé), texto legível (>= 12px), `@font-face` completo para qualquer fonte preloaded, `<details><summary>...</summary>...</details>` devidamente fechados e JSON-LD apenas em `<script type=\"application/ld+json\">` (nunca `<json-ld>`).",
    "- **Layout sem overflow:** `*, *::before, *::after { box-sizing: border-box; }` (com `padding: 0` em reset universal se usado), `html, body { overflow-x: clip; width: 100%; }`, `img { max-width: 100%; height: auto; }`, zero overflow horizontal (inclusive sem elementos vazando sob `overflow-x: clip`) em 390px.",
    "- **Regras de prévia e higiene de texto (quando aplicável):** `<meta name=\"robots\" content=\"noindex, nofollow\">`, formulários travados ou CTA direto WhatsApp, zero preço comercial de criação/plano de site, zero texto interno de prompt/estágio preview (`sem preço de criação`, `página de apresentação comercial`, `sem vínculo com plataformas`, `Lorem ipsum`), zero bullet cru (`· Av.`/`· R.`) e zero telefone cru (`55...`) no texto visível.",
    "",
    "Aplique somente edições mínimas e cirúrgicas no CSS/HTML/JS existente.",
  ].join("\n");
}
