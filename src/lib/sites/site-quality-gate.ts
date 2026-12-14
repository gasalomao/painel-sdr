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
const FONT_CUSTOM_PROP_RE =
  /^--font(?:-(?:display|body|heading|sans|serif|mono|primary|secondary|main|base|text|ui|brand|title|accent))?$/i;

function extractStyleCss(html: string): string {
  return Array.from(html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi))
    .map((m) => m[1])
    .join("\n");
}

function extractInlineStyleValues(html: string): string[] {
  const values: string[] = [];
  for (const m of html.matchAll(/\bstyle\s*=\s*"([^"]*)"/gi)) values.push(m[1]);
  for (const m of html.matchAll(/\bstyle\s*=\s*'([^']*)'/gi)) values.push(m[1]);
  return values;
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

function extractFirstFontFromStack(stack: string): string | null {
  const cleaned = stack.replace(/!important\s*$/i, "").trim();
  if (!cleaned) return null;
  const firstEntry = cleaned.split(",")[0]?.trim() || "";
  if (!firstEntry) return null;
  // Referências a custom properties (ex.: var(--font-body), Arial) são avaliadas na declaração da var.
  if (/^var\s*\(/i.test(firstEntry)) return null;
  if (/^(?:inherit|initial|unset|revert|revert-layer|sans-serif|serif|monospace|cursive|fantasy|system-ui|ui-sans-serif|ui-serif|ui-monospace)$/i.test(firstEntry)) {
    return null;
  }
  const unquoted = firstEntry.replace(/^["']+|["']+$/g, "").replace(/\s+/g, " ").trim();
  return unquoted || null;
}

function extractStackFromFontShorthand(value: string): string | null {
  const cleaned = value.replace(/!important\s*$/i, "").trim();
  const match = cleaned.match(
    /(?:^|\s)(?:clamp\([^)]+\)|calc\([^)]+\)|[\d.]+(?:px|rem|em|%|pt|vw|vh|ch|ex)|(?:xx-|x-)?(?:small|large)|medium|smaller|larger)(?:\/[^\s]+)?\s+([\s\S]+)$/i
  );
  return match?.[1]?.trim() || null;
}

function checkFontDeclaration(prop: string, value: string, found: Set<string>): void {
  const propLower = prop.trim().toLowerCase();
  let stack: string | null = null;
  if (propLower === "font-family" || FONT_CUSTOM_PROP_RE.test(propLower)) {
    stack = value;
  } else if (propLower === "font") {
    stack = extractStackFromFontShorthand(value);
  }
  if (!stack) return;
  const primary = extractFirstFontFromStack(stack);
  if (primary && OVERUSED_FONT_RE.test(primary)) {
    found.add(primary);
  }
}

function findBannedFonts(css: string, inlineStyles: string[]): string[] {
  const found = new Set<string>();
  try {
    const root = postcss.parse(css);
    root.walkDecls((decl) => {
      checkFontDeclaration(decl.prop, decl.value, found);
    });
  } catch {
    const declRe = /(?:^|[;{\s])(font(?:-family)?|--font(?:-[a-z0-9-]+)?)\s*:\s*([^;}]+)/gi;
    let m: RegExpExecArray | null;
    while ((m = declRe.exec(css)) !== null) {
      checkFontDeclaration(m[1], m[2], found);
    }
  }

  for (const inlineStyle of inlineStyles) {
    for (const piece of inlineStyle.split(";")) {
      const idx = piece.indexOf(":");
      if (idx <= 0) continue;
      const prop = piece.slice(0, idx).trim();
      const value = piece.slice(idx + 1).trim();
      if (prop && value) {
        checkFontDeclaration(prop, value, found);
      }
    }
  }

  return Array.from(found);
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

function hasFlexibleMotionSystem(css: string): boolean {
  if (hasValidEaseOutBezier(css)) return true;
  if (/\banimation-timeline\s*:\s*(?:view|scroll)\s*\(/i.test(css)) return true;
  if (/\btransition(?:-timing-function)?\s*:\s*[^;}]+/i.test(css)) return true;
  if (/@keyframes\s+[\w-]+/i.test(css) && /\bease-out\b/i.test(css)) return true;
  return false;
}

function hasAnyCssMotionDeclaration(css: string): boolean {
  return (
    /@keyframes\s+[\w-]+/i.test(css) ||
    /\banimation(?:-name|-timeline)?\s*:/i.test(css) ||
    /\btransition(?:-property|-duration)?\s*:/i.test(css)
  );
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
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasPreviewPricingLeak(html: string): boolean {
  const siteSaleTerms =
    /\b(?:site|sites|cria[çc][aã]o|desenvolvimento|plano|planos|mensalidade|hospedagem|dom[ií]nio|implanta[çc][aã]o|pacote|landing)\b/i;
  const priceRe = /R\$\s*\d[\d.,]*/i;

  const footerMatches = Array.from(html.matchAll(/<footer\b[^>]*>([\s\S]*?)<\/footer>/gi)).map((m) =>
    stripTags(m[1] || "")
  );
  const ctaSectionMatches = Array.from(
    html.matchAll(
      /<section\b[^>]*(?:id|class)\s*=\s*["'][^"']*(?:cta|final|closing|fechamento|rodape)[^"']*["'][^>]*>([\s\S]*?)<\/section>/gi
    )
  ).map((m) => stripTags(m[1] || ""));

  const sections = Array.from(html.matchAll(/<section\b[^>]*>([\s\S]*?)<\/section>/gi)).map((m) =>
    stripTags(m[1] || "")
  );
  const lastSection = sections.length > 0 ? [sections[sections.length - 1]] : [];

  for (const text of [...footerMatches, ...ctaSectionMatches, ...lastSection]) {
    if (priceRe.test(text) && siteSaleTerms.test(text)) {
      return true;
    }
  }

  const fullText = stripTags(html);
  const explicitSitePricingRe =
    /(?:(?:cria[çc][aã]o|desenvolvimento)\s+de\s+site|seu\s+site\s+(?:por|a\s+partir\s+de)|plano\s+(?:do\s+)?site)[^.]{0,60}R\$\s*\d|R\$\s*\d[\d.,]*[^.]{0,60}(?:cria[çc][aã]o\s+de\s+site|desenvolvimento\s+(?:de|do)\s+site|plano\s+(?:do\s+)?site)/i;
  return explicitSitePricingRe.test(fullText);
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

/**
 * Camada 2 — scanner estático (sem browser): sintaxe CSS real, tipografia primária,
 * movimento flexível (sem string literal obrigatória), regras de estágio (sem exigir
 * 10 seções nem formulário travado), links de rota e diversidade real de `fotos/`.
 */
export function scanHtmlStatic(html: string, options: StaticScanOptions = {}): QualityViolation[] {
  const violations: QualityViolation[] = [];
  const extraCss = (options.extraSources ?? [])
    .filter((s) => /\.css$/i.test(s.filename))
    .map((s) => s.content)
    .join("\n");
  const extraJs = (options.extraSources ?? [])
    .filter((s) => /\.m?js$/i.test(s.filename))
    .map((s) => s.content);

  const css = [extractStyleCss(html), extraCss].filter(Boolean).join("\n");
  const cssValidation = validateHtmlCss(html);

  if (!cssValidation.valid) {
    violations.push({
      code: "css-invalid",
      message: `O CSS interno não parseia e o navegador descarta o stylesheet inteiro: ${cssValidation.errors.join(" | ")}`,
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

  const inlineStyles = extractInlineStyleValues(html);
  const bannedFonts = findBannedFonts(css, inlineStyles);
  if (bannedFonts.length > 0) {
    violations.push({
      code: "banned-font",
      message: `Fontes clichê como família principal (${bannedFonts.join(", ")}). Escolha tipografias editoriais autorais fora da blacklist do Impeccable (ex.: Bricolage Grotesque, Manrope, Satoshi, Archivo, Epilogue, Newsreader, Playfair Display, Sora); fallbacks como system-ui/Arial nas posições secundárias são permitidos.`,
    });
  }

  if (!hasFlexibleMotionSystem(css)) {
    violations.push({
      code: "missing-motion",
      message:
        "Nenhum sistema de movimento válido detectado no CSS. Use transições CSS suaves, `animation-timeline: view()` ou uma curva ease-out `cubic-bezier(...)` válida.",
    });
  }

  if (hasAnyCssMotionDeclaration(css) && !/@media\s*\([^)]*prefers-reduced-motion/i.test(css)) {
    violations.push({
      code: "missing-reduced-motion",
      message: "Falta `@media (prefers-reduced-motion: reduce)` reduzindo animações e transições para acessibilidade.",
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

  if (options.requireInteractiveModules) {
    const interactiveCount = countInteractiveModules(html, extraJs);
    if (interactiveCount < 2) {
      violations.push({
        code: "missing-interactive-modules",
        message: `Apenas ${interactiveCount} módulo(s) interativo(s) detectado(s). Inclua ao menos 2 módulos úteis (ex: FAQ <details>, tabs, filtros, calculadora/simulador, slider).`,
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

/**
 * Prompt de correção cirúrgica enviado ao OpenCode quando o gate reprova.
 * Pede edição cirúrgica no arquivo existente — sem reescrever o site do zero.
 */
export function buildQualityCorrectionPrompt(
  violations: QualityViolation[],
  attempt: number,
  maxLoops: number
): string {
  return [
    `# CORREÇÃO CIRÚRGICA OBRIGATÓRIA (tentativa ${attempt}/${maxLoops})`,
    "",
    "O `index.html` gerado foi REPROVADO na inspeção automática (detector, estático, geometria ou visão).",
    "Edite o `index.html` EXISTENTE corrigindo APENAS as violações listadas abaixo.",
    "Preserve o conteúdo real do negócio, as fotos de `./fotos/` e o Visual World já criado.",
    "Não recomece do zero e não troque a arquitetura da página.",
    "",
    "## Violações a corrigir",
    ...violations.map((v, i) => `${i + 1}. [${v.code}] ${v.message}`),
    "",
    "## Regras inegociáveis de correção",
    "- **Zero conteúdo preso invisível (`opacity: 0`):** todo elemento `[data-reveal]`, `section`, `img` ou `iframe` DEVE ficar visível (`opacity: 1`) após scroll. Se usar reveal por JS, proteja com `html.has-motion` e fallback seguro que garanta `opacity: 1`.",
    "- **Hero + CTA na primeira dobra:** mantenha `<h1>` legível e proporcional (<= 75% da altura da dobra) e ao menos um botão/link CTA visível e clicável na primeira dobra em Desktop (1440×900) e Mobile (390×844).",
    "- **Layout limpo:** `*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }`, `html, body { overflow-x: clip; width: 100%; }`, `img { max-width: 100%; height: auto; }`, zero overflow horizontal em 390px.",
    "- **Movimento acessível:** use curvas ease-out válidas, `animation-timeline: view()` ou CSS transitions suaves com `@media (prefers-reduced-motion: reduce)`.",
    "- **Sem fontes clichê na família principal:** não use Inter, Roboto, Open Sans, Lato, Montserrat, Arial, Helvetica, Fraunces, Geist, Space Grotesk, Plus Jakarta Sans ou Instrument Serif como fonte primária.",
    "",
    "Aplique edições mínimas e cirúrgicas no CSS/HTML/JS existente.",
  ].join("\n");
}
