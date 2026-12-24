// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  classifyPhotoCanvasMetrics,
  filterOrDemoteLowQualityPhotos,
  type DownloadedPhotoInfo,
} from "@/lib/lead-maps-kit";
import {
  buildLocalConceptRollFallback,
  buildWorkspaceBrandIdentityPayload,
  generateProductMdForLead,
} from "../workspace-provisioner";
import { analyzeBrandIdentity } from "../brand-analyzer";
import {
  buildAutonomousSitePrompt,
  buildFinishReviewPrompt,
} from "../opencode-runner";
import {
  auditHtmlMotionSignals,
  buildQualityCorrectionPrompt,
} from "../site-quality-gate";
import { buildScrollMotionProbeScript } from "../qa-inspector";
import { mergeMapsKitData } from "@/lib/lead-maps-kit";

function makeDummyPhoto(index: number, over: Partial<DownloadedPhotoInfo> = {}): DownloadedPhotoInfo {
  return {
    fileName: `foto-${String(index).padStart(2, "0")}.jpg`,
    originalUrl: `https://example.com/${index}.jpg`,
    resolvedUrl: `https://example.com/${index}.jpg`,
    mimeType: "image/jpeg",
    sizeBytes: 12000,
    data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, index]),
    origin: "google_maps",
    width: 1200,
    height: 900,
    ...over,
  };
}

describe("Qualidade 10/10 — anti-convergência, filtro pré-galeria e scroll real", () => {
  it("classifica print de iPhone com barra home e letterbox, sem falsos positivos em foto normal", () => {
    const iphoneShot = classifyPhotoCanvasMetrics({
      width: 1080,
      height: 2340,
      topBarUniform: true,
      topBarDark: true,
      topBarWhite: false,
      bottomBarUniform: true,
      bottomBarDark: true,
      bottomBarWhite: false,
      leftBarUniform: false,
      rightBarUniform: false,
      leftRightExtreme: false,
      hasPhoneHomeIndicator: true,
      verticalLetterboxRatio: 0.16,
      horizontalLetterboxRatio: 0,
    });
    expect(iphoneShot.isScreenshotOrLetterboxed).toBe(true);
    expect(iphoneShot.excludeFromHero).toBe(true);

    const normalDarkPhoto = classifyPhotoCanvasMetrics({
      width: 1600,
      height: 1067,
      topBarUniform: false,
      topBarDark: false,
      topBarWhite: false,
      bottomBarUniform: false,
      bottomBarDark: false,
      bottomBarWhite: false,
      leftBarUniform: false,
      rightBarUniform: false,
      leftRightExtreme: false,
      hasPhoneHomeIndicator: false,
      verticalLetterboxRatio: 0,
      horizontalLetterboxRatio: 0,
    });
    expect(normalDarkPhoto.isScreenshotOrLetterboxed).toBe(false);
    expect(normalDarkPhoto.excludeFromHero).toBe(false);
  });

  it("filtra prints quando há fotos limpas suficientes e apenas rebaixa quando o acervo é pequeno", () => {
    const many = [
      ...Array.from({ length: 7 }, (_, i) => makeDummyPhoto(i + 1)),
      makeDummyPhoto(8, { isScreenshotOrLetterboxed: true, excludeFromHero: true, qualityWarning: "barra home" }),
      makeDummyPhoto(9, { origin: "instagram_avatar", isScreenshotOrLetterboxed: true }),
    ];
    const filtered = filterOrDemoteLowQualityPhotos(many, 6);
    expect(filtered.excludedCount).toBe(1);
    expect(filtered.demotedCount).toBe(0);
    expect(filtered.photos.some((p) => p.fileName === "foto-08.jpg")).toBe(false);
    expect(filtered.photos.some((p) => p.fileName === "foto-09.jpg")).toBe(true);

    const few = [
      makeDummyPhoto(1, { isScreenshotOrLetterboxed: true, excludeFromHero: true }),
      makeDummyPhoto(2),
      makeDummyPhoto(3),
    ];
    const demoted = filterOrDemoteLowQualityPhotos(few, 6);
    expect(demoted.excludedCount).toBe(0);
    expect(demoted.demotedCount).toBe(1);
    expect(demoted.photos[demoted.photos.length - 1]?.fileName).toBe("foto-01.jpg");
  });

  it("rotaciona polaridade longe de dark+amarelo quando os sites recentes foram dark/amarelo e preserva open_visual_world", async () => {
    const brand = await analyzeBrandIdentity({
      photos: [],
      skipVision: true,
      useChromium: false,
      niche: "Creche",
    });
    const payload = buildWorkspaceBrandIdentityPayload(brand, "auto", [
      { niche: "Vidraçaria", paletteMode: "dark", seedHex: "#e8b84b" },
      { niche: "Creche", paletteMode: "dark", seedHex: "#f7ce4b" },
    ]);
    expect(payload.paletteMode).toBe("open_visual_world");
    expect(payload.palette).toBeUndefined();
    expect(payload.observedColorHints?.recommendedPolarity).toBe("light");
    expect(payload.observedColorHints?.antiRepetitionNote).toContain("amarelo/dourado");

    const fallbackRoll = buildLocalConceptRollFallback("abcdef1234567890", "test");
    expect(fallbackRoll).toContain("NEVER import literal props/UI skins");

    const productMd = generateProductMdForLead({
      leadData: mergeMapsKitData({ id: 9001, nome_negocio: "Creche Sol", ramo_negocio: "Creche" }),
      photosCount: 12,
      brandIdentity: brand,
      recentSiteAesthetics: [{ niche: "Vidraçaria", paletteMode: "dark", seedHex: "#e8b84b" }],
    });
    expect(productMd).toContain("preferencialmente `light`");
  });

  it("injeta anti-repetição, bloqueio de metáfora alienígena, scroll ≥ 3 faixas e revisão do meio da página", () => {
    const prompt = buildAutonomousSitePrompt({
      leadName: "Padaria Pão Quente",
      niche: "Padaria",
      recentSitesSummary: "Vidraçaria (dark, #e8b84b); Creche (dark, #f7ce4b)",
    });
    expect(prompt).toContain("<recent_sites_to_differentiate>");
    expect(prompt).toContain("ZERO metáfora alienígena");
    expect(prompt).toContain("≥ 3 faixas distintas");
    expect(prompt).toContain("fallback JS leve e resiliente");
    expect(prompt).toContain("excludeFromHero: true");

    const reviewPrompt = buildFinishReviewPrompt({
      leadName: "Padaria Pão Quente",
      niche: "Padaria",
      screenshotFiles: [".impeccable/review/desktop.png", ".impeccable/review/desktop-mid-scroll.png", ".impeccable/review/mobile.png"],
      sensorSummary: "scroll_nodes=12/40, scroll_bands=4",
    });
    expect(reviewPrompt).toContain("desktop-mid-scroll.png");
    expect(reviewPrompt).toContain("scroll_bands >= 2");
  });

  it("audita fallback JS de scroll, expõe avisos do detector no repair prompt e gera sonda de scroll válida", () => {
    const htmlWithJsScroll = `<!doctype html><html><head><style>
      @supports (animation-timeline: view()) { .sec { animation: in linear both; animation-timeline: view(); } }
      @media (prefers-reduced-motion: reduce) { * { animation: none !important; } }
    </style></head><body><script>
      window.addEventListener("scroll", () => requestAnimationFrame(() => document.documentElement.style.setProperty("--p", String(window.scrollY))));
    </script></body></html>`;
    const audit = auditHtmlMotionSignals(htmlWithJsScroll);
    expect(audit.hasScrollMotion).toBe(true);
    expect(audit.hasJsScrollFallback).toBe(true);
    expect(audit.summary).toContain("js_scroll_fallback=sim");

    const repairPrompt = buildQualityCorrectionPrompt(
      [{ code: "insufficient-scroll-motion", message: "0 nós mudaram" }],
      1,
      4,
      htmlWithJsScroll,
      ["[oversized-h1] h1: 96px", "[nested-cards] .card .inner"]
    );
    expect(repairPrompt).toContain("Avisos adicionais do detector Impeccable");
    expect(repairPrompt).toContain("[oversized-h1]");
    expect(repairPrompt).toContain("insufficient-scroll-motion");

    const script = buildScrollMotionProbeScript(1440, 900);
    expect(script).toContain("distinctBandsChanged");
    expect(script).toContain("sec-photo");
  });

  it("resgata HTML válido em disco quando build encerra por safety screening / 404 / 429 e limpa loading lazy em trilhos no prompt", async () => {
    const fs = await import("node:fs/promises");
    const loopSrc = await fs.readFile("src/lib/sites/site-generation-loop.ts", "utf-8");
    expect(loopSrc).toContain("TRANSIENT_BUILD_INFRA_ERROR_RE");
    expect(loopSrc).toContain("content safety");
    expect(loopSrc).toContain("not found for account");
    expect(loopSrc).toContain("isDetectorRegressionOnTie");
    const prompt = buildAutonomousSitePrompt({ leadName: "Facilit", niche: "Loja" });
    expect(prompt).toContain('NÃO use `loading="lazy"`');
  });
});
