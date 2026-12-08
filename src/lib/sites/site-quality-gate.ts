import postcss from "postcss";
import { validateHtmlCss } from "./impeccable-detector";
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
  /** Estágio de build: "preview" exige noindex, form travado e zero preço R$ de criação no rodapé. */
  buildStage?: SiteBuildStage;
  /** Exige ao menos 2 módulos interativos (tabs, accordion/<details>, calculadora, filtro, slider). */
  requireInteractiveModules?: boolean;
  /** Exige links de rota (Google Maps / Waze / Uber) quando há endereço ou coordenadas no briefing. */
  requireMapLinks?: boolean;
  /** Conteúdo de arquivos auxiliares (.css, .js) no workspace para varredura de `fotos/`, fontes e interatividade. */
  extraSources?: Array<{ filename: string; content: string }>;
}

const BANNED_FONT_TOKENS = [
  "Inter",
  "Roboto",
  "Arial",
  "Open Sans",
  "Fraunces",
  "Geist",
  "Space Grotesk",
  "Plus Jakarta Sans",
  "Cormorant Garamond",
];
const PHOTO_REF = /fotos\/(?!contact[-_]?sheet)[a-z0-9_.-]+\.(?:jpe?g|png|webp)/gi;
/** Motions obrigatórios pelo pipeline (pedido do produto). */
const REQUIRED_EASING = /cubic-bezier\(\s*0?\.16\s*,\s*1\s*,\s*0?\.3\s*,\s*1\s*\)/i;
const MAP_ROUTE_LINK_RE =
  /<a\b[^>]*\bhref\s*=\s*["'][^"']*(?:google\.com\/maps|maps\.google\.com|goo\.gl\/maps|maps\.app\.goo\.gl|waze\.com\/ul|ul\.waze\.com|m\.uber\.com)[^"']*["']/i;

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

function findBannedFonts(css: string): string[] {
  const found = new Set<string>();
  const declarationRe = /\bfont(?:-family)?\s*:\s*([^;}]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = declarationRe.exec(css)) !== null) {
    const value = match[1];
    for (const font of BANNED_FONT_TOKENS) {
      const tokenRe = new RegExp(`(?<![\\w-])${font.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i");
      if (tokenRe.test(value)) found.add(font);
    }
  }
  return Array.from(found);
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
    html.matchAll(/<section\b[^>]*(?:id|class)\s*=\s*["'][^"']*(?:cta|final|closing|fechamento|rodape)[^"']*["'][^>]*>([\s\S]*?)<\/section>/gi)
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

  // Também bloqueia ofertas explícitas de preço de criação de site em qualquer lugar da prévia.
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
  if (/(?:role\s*=\s*["']tablist["']|role\s*=\s*["']tab["']|data-tab(?:-target)?\s*=|class\s*=\s*["'][^"']*\btab-btn\b)/i.test(combined)) {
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
 * Camada 2 — scanner estático (sem browser): sintaxe CSS real, movimento,
 * regras do estágio (preview vs production), módulos interativos, links de rota
 * e diversidade real de `fotos/` em `.html`, `.css` e `.js`.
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
    // Sem CSS válido não há como avaliar as demais regras de estilo com segurança.
    return violations;
  }

  // Reset universal com padding: sintoma exato do sanitizador antigo (`* { padding: 4rem }`).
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
    // já foi sinalizado por css-invalid
  }

  const inlineCss = extractInlineStyleValues(html).join(";\n");
  const bannedFonts = findBannedFonts(`${css}\n${inlineCss}`);
  if (bannedFonts.length > 0) {
    violations.push({
      code: "banned-font",
      message: `Fontes proibidas pelo Craft Floor: ${bannedFonts.join(", ")}. Escolha tipografias editoriais fora da blacklist (ex: DM Sans, Syne, Outfit, Manrope, Satoshi, Bricolage Grotesque, Instrument Serif).`,
    });
  }

  if (!/@keyframes\s+[\w-]+/i.test(css)) {
    violations.push({
      code: "missing-keyframes",
      message: "Nenhum @keyframes no CSS. Exija pelo menos duas animações nomeadas (reveal e microinteração).",
    });
  }

  if (!/IntersectionObserver/.test(`${html}\n${extraJs.join("\n")}`)) {
    violations.push({
      code: "missing-scroll-reveal",
      message: "Sem IntersectionObserver: não há revelação progressiva por scroll. Adicione o observer que aplica a classe de reveal em [data-reveal].",
    });
  }

  if (!REQUIRED_EASING.test(css)) {
    violations.push({
      code: "missing-easing",
      message: "Falta a curva de movimento obrigatória cubic-bezier(0.16, 1, 0.3, 1) nas transições/animações.",
    });
  }

  if (!/@media\s*\([^)]*prefers-reduced-motion/i.test(css)) {
    violations.push({
      code: "missing-reduced-motion",
      message: "Falta @media (prefers-reduced-motion: reduce) desativando animações e transições.",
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

    const unlockedForms = findUnlockedPreviewForms(html);
    if (unlockedForms > 0) {
      violations.push({
        code: "unlocked-preview-form",
        message: `Prévia contém ${unlockedForms} <form> destravado(s) com envio ativo antes da compra. Trave os formulários com disabled / data-preview-locked="true".`,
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
        message: `Apenas ${interactiveCount} módulo(s) interativo(s) detectado(s). Exija ao menos 2 módulos reais (ex: FAQ <details>, tabs, filtros, calculadora/simulador, slider).`,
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
 * Extrai os achados element-level do detector oficial (stdout do Impeccable).
 * O stdout traz linhas no formato "[anti-pattern] <seletor> \"motivo\"" seguidas
 * de uma linha "→ ..." com a explicação. Isso vira texto de correção acionável.
 */
export function summarizeDetectorFindings(rawOutput: string, maxItems = 40): string {
  const lines = rawOutput.split(/\r?\n/);
  const groups = new Map<string, { selectors: string[]; explanation: string }>();
  let total = 0;

  for (let i = 0; i < lines.length && total < maxItems; i++) {
    const line = lines[i].trim();
    const match = line.match(/^\[([a-z0-9-]+)\]\s*(.*)$/);
    if (!match) continue;

    const [, code, rest] = match;
    const explanation = (lines[i + 1] || "").trim();
    const selector = rest.split(/[:—]/)[0].trim() || rest.trim();
    const group = groups.get(code) ?? { selectors: [], explanation: "" };
    if (group.selectors.length < 40) group.selectors.push(selector);
    if (!group.explanation && explanation.startsWith("→")) group.explanation = explanation;
    groups.set(code, group);
    total += 1;
  }

  return Array.from(groups.entries())
    .map(([code, group]) => {
      const list = Array.from(new Set(group.selectors)).join(", ");
      return `[${code}] ${group.selectors.length} ocorrência(s): ${list}\n  ${group.explanation}`;
    })
    .join("\n");
}

/**
 * Prompt de correção cirúrgica enviado ao OpenCode quando o gate reprova.
 * Pede correção do arquivo existente — não uma nova geração do zero.
 */
export function buildQualityCorrectionPrompt(
  violations: QualityViolation[],
  attempt: number,
  maxLoops: number
): string {
  return [
    `# CORREÇÃO OBRIGATÓRIA (tentativa ${attempt}/${maxLoops})`,
    "",
    "O 'index.html' que você gerou foi REPROVADO na inspeção automática de layout e movimento.",
    "Edite o 'index.html' EXISTENTE e corrija TODAS as violações listadas abaixo.",
    "Preserve o conteúdo real do negócio, as fotos de ./fotos/ e a identidade visual já criada.",
    "Não recomece do zero e não troque a arquitetura da página.",
    "",
    "## Violações a corrigir",
    ...violations.map((v, i) => `${i + 1}. [${v.code}] ${v.message}`),
    "",
    "## Contrato de movimento inegociável",
    "- Pelo menos 2 blocos `@keyframes` nomeados e realmente usados.",
    "- Revelação por scroll com `IntersectionObserver` aplicando a classe `.is-visible` em `[data-reveal]`.",
    "- Curva padrão `cubic-bezier(0.16, 1, 0.3, 1)` nas transições de entrada.",
    "- `@media (prefers-reduced-motion: reduce)` cirúrgico: reduza/desligue movimento espacial e animações de entrada mantendo hover/cor (NÃO use `0.01ms !important` global).",
    "- Mantenha `html.has-motion` (estados iniciais ocultos/clipados só sob essa classe, nunca escondendo conteúdo se o JS falhar).",
    "- Nada de pulso infinito em bolinhas de status.",
    "",
    "## Contrato de layout",
    "- `*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }` — padding zero no reset.",
    "- Padding generoso apenas em containers/seções/cards; nunca em elementos de texto soltos.",
    "- `html, body { overflow-x: clip; width: 100%; }` (preserva `position: sticky`) e `img { max-width: 100%; height: auto; }`.",
    "- Botões com padding entre 0.75rem e 1.25rem vertical; nada de botões gigantes.",
    "- Nenhum elemento pode passar da largura da viewport em 375px.",
    "",
    "## Anti-patterns do detector oficial que reprovaram a página",
    "- `cramped-padding`: texto encostando em borda/fundo do container. Qualquer container com",
    "  borda, outline ou fundo visível que contenha texto precisa de padding interno de pelo",
    "  menos 12px (16px ideal). Vale para sections, cards, listas, linhas de horário, rodapé e",
    "  blocos com border-bottom. Se a borda é decorativa, remova a borda em vez de encostar o texto.",
    "- `undersized-ui-text`: nenhum texto útil (labels, legendas, badges, meta) abaixo de 12px.",
    "  Texto secundário mínimo 12px, labels 12–13px, corpo 16px.",
    "- `marquee`: nenhum loop horizontal infinito (ticker/marquee). Exiba a faixa de forma estática",
    "  (grid/flex com quebra) ou com animação de entrada pontual, nunca infinita.",
    "",
    "Corrija com edições cirúrgicas no CSS/HTML existente. Não reescreva a página inteira.",
  ].join("\n");
}
