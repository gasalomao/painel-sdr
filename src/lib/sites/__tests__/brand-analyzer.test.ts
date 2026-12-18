import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock("../opencode-bridge", () => ({ executeOpenCodeBridgeChat: bridge.exec }));

import {
  analyzeBrandIdentity,
  contrastRatioHex,
  deriveBrandPaletteTokens,
  getCalibratedPresetPalette,
  hexToOklch,
  oklchToHex,
  validateDetectedLogo,
  type BrandPaletteTokens,
  type PhotoPixelInspection,
} from "../brand-analyzer";
import type { DownloadedPhotoInfo } from "@/lib/lead-maps-kit";

const SEEDS: Record<string, string> = {
  yellow: "#ffe600",
  orange: "#ff6a00",
  neon: "#39ff14",
  navy: "#0a1f5c",
  cream: "#f5ecd0",
  white: "#ffffff",
  black: "#000000",
};

function expectAa(p: BrandPaletteTokens) {
  const canvas = p["--surface-canvas"];
  expect(contrastRatioHex(p["--ink-primary"], canvas)).toBeGreaterThanOrEqual(7.0);
  expect(contrastRatioHex(p["--ink-secondary"], canvas)).toBeGreaterThanOrEqual(5.0);
  expect(contrastRatioHex(p["--ink-muted"], canvas)).toBeGreaterThanOrEqual(4.6);
  expect(contrastRatioHex(p["--ink-on-accent"], p["--accent-primary"])).toBeGreaterThanOrEqual(4.6);
  expect(contrastRatioHex(p["--ink-on-accent"], p["--accent-hover"])).toBeGreaterThanOrEqual(4.6);
  expect(p.wcagAudit.passes).toBe(true);
}

describe("color math", () => {
  it("contrast black/white is 21", () => {
    expect(contrastRatioHex("#000000", "#ffffff")).toBeCloseTo(21, 1);
  });
  it("oklch roundtrip is near identity", () => {
    const { l, c, h } = hexToOklch("#3b82f6");
    expect(oklchToHex(l, c, h)).toBe("#3b82f6");
  });
});

describe("deriveBrandPaletteTokens WCAG", () => {
  for (const mode of ["dark", "light"] as const) {
    for (const [name, seed] of Object.entries(SEEDS)) {
      it(`${mode} / ${name} passes AA proofs`, () => {
        const p = deriveBrandPaletteTokens({ seedHex: seed, mode, niche: "teste" });
        expect(p.mode).toBe(mode);
        expectAa(p);
        expect(p["--surface-canvas"]).not.toBe(seed);
        expect(p["--accent-primary"]).toMatch(/^#[0-9a-f]{6}$/);
      });
    }
  }

  it("blocks cream-palette on all surfaces and enforces C <= 0.004", () => {
    for (const mode of ["dark", "light"] as const) {
      const p = deriveBrandPaletteTokens({ seedHex: SEEDS.cream, mode });
      for (const k of ["--surface-canvas", "--surface-elevated", "--surface-interactive", "--accent-subtle"] as const) {
        const o = hexToOklch(p[k]);
        const creamish = o.h >= 45 && o.h <= 95 && o.l >= 0.94 && o.l <= 0.99 && o.c > 0.008;
        expect(creamish).toBe(false);
      }
    }
    const warm = deriveBrandPaletteTokens({ seedHex: "#ffb300", mode: "light" });
    expect(hexToOklch(warm["--surface-canvas"]).c).toBeLessThanOrEqual(0.004);
    expect(hexToOklch(warm["--surface-elevated"]).c).toBeLessThanOrEqual(0.004);
  });

  it("sweeps all 360 hues in dark and light modes with 100% WCAG AA pass", () => {
    for (const mode of ["dark", "light"] as const) {
      for (let h = 0; h < 360; h += 10) {
        const seed = oklchToHex(0.65, 0.16, h);
        const p = deriveBrandPaletteTokens({ seedHex: seed, mode });
        expectAa(p);
      }
    }
  });

  it("tints inks with surface hue (no pure gray)", () => {
    const p = deriveBrandPaletteTokens({ seedHex: "#2255dd", mode: "dark" });
    expect(hexToOklch(p["--ink-secondary"]).c).toBeGreaterThan(0.005);
    expect(hexToOklch(p["--ink-muted"]).c).toBeGreaterThan(0.005);
    expect(hexToOklch(p["--surface-elevated"]).c).toBeGreaterThan(0.005);
  });

  it("presets are valid for several niches and modes", () => {
    for (const niche of ["barbearia", "clínica odontológica", "advocacia", "restaurante", "xyz"]) {
      for (const mode of [undefined, "dark", "light"] as const) {
        const p = getCalibratedPresetPalette(niche, mode);
        expect(p.source).toBe("preset");
        expectAa(p);
      }
    }
  });
});

function photo(fileName: string, over: Partial<DownloadedPhotoInfo> = {}): DownloadedPhotoInfo {
  return {
    fileName,
    originalUrl: "u",
    resolvedUrl: "u",
    mimeType: "image/png",
    sizeBytes: 3,
    data: Buffer.from([1, 2, 3]),
    origin: "instagram_avatar",
    width: 400,
    height: 400,
    ...over,
  };
}
const photos = [photo("foto-001.png")];
const goodRaw = {
  found: true,
  fileName: "foto-001.png",
  confidence: 0.95,
  kind: "wordmark",
  backgroundType: "transparent",
  dominantColors: ["#c0392b"],
};

describe("validateDetectedLogo (fail-closed)", () => {
  it("accepts transparent", () => {
    const l = validateDetectedLogo(goodRaw, photos);
    expect(l.found).toBe(true);
    expect(l.backgroundType).toBe("transparent");
  });
  it("accepts solid_white", () => {
    expect(validateDetectedLogo({ ...goodRaw, backgroundType: "solid_white" }, photos).found).toBe(true);
  });
  it("rejects low confidence", () => {
    expect(validateDetectedLogo({ ...goodRaw, confidence: 0.84 }, photos).found).toBe(false);
  });
  it("rejects not_a_logo", () => {
    expect(validateDetectedLogo({ ...goodRaw, kind: "not_a_logo" }, photos).found).toBe(false);
  });
  it("rejects photo_busy", () => {
    const l = validateDetectedLogo({ ...goodRaw, backgroundType: "photo_busy" }, photos);
    expect(l.found).toBe(false);
    expect(l.treatment).toBe("none");
  });
  it("rejects invented filename", () => {
    expect(validateDetectedLogo({ ...goodRaw, fileName: "inventado.png" }, photos).found).toBe(false);
  });
  it("rejects small/unknown dimension", () => {
    expect(validateDetectedLogo(goodRaw, [photo("foto-001.png", { width: 64, height: 64 })]).found).toBe(false);
    expect(validateDetectedLogo(goodRaw, [photo("foto-001.png", { width: null, height: null })]).found).toBe(false);
  });
  it("rejects when pixel layer says photo_busy", () => {
    const px: PhotoPixelInspection[] = [
      {
        fileName: "foto-001.png",
        width: 400,
        height: 400,
        hasTransparency: false,
        backgroundType: "photo_busy",
        cornerHex: "#223344",
        dominantHexes: [],
        avgLuminance: 0.4,
      },
    ];
    expect(validateDetectedLogo(goodRaw, photos, px).found).toBe(false);
  });
});

describe("analyzeBrandIdentity", () => {
  beforeEach(() => {
    bridge.exec.mockReset();
  });

  const ok = (payload: unknown) => ({
    ok: true,
    stream: false,
    status: 200,
    json: { choices: [{ message: { content: JSON.stringify(payload) } }] },
  });

  it("transparent logo -> bare, source logo", async () => {
    bridge.exec.mockResolvedValue(
      ok({
        logo: goodRaw,
        brandPalette: { source: "logo", primaryHex: "#c0392b", secondaryHex: "#222222", recommendedMode: "dark", rationale: "r" },
      })
    );
    const r = await analyzeBrandIdentity({ photos, modelRef: "m/x", useChromium: false, niche: "barbearia" });
    expect(r.visionUsed).toBe(true);
    expect(r.logo.found).toBe(true);
    expect(r.logo.treatment).toBe("bare");
    expect(r.palette.source).toBe("logo");
    expect(r.palette.mode).toBe("dark");
    expectAa(r.palette);
    const args = bridge.exec.mock.calls[0];
    expect(args[0].stream).toBe(false);
    expect(args[0].max_tokens).toBe(4096);
    expect(args[0].reasoning).toEqual({ effort: "low" });
  });

  it("solid_white logo -> light + light_multiply", async () => {
    bridge.exec.mockResolvedValue(
      ok({
        logo: { ...goodRaw, backgroundType: "solid_white" },
        brandPalette: { primaryHex: "#0a66c2", recommendedMode: "dark" },
      })
    );
    const r = await analyzeBrandIdentity({ photos, modelRef: "m/x", useChromium: false });
    expect(r.palette.mode).toBe("light");
    expect(r.logo.treatment).toBe("light_multiply");
  });

  it("solid_white logo on clearly dark environment -> badge_surface with cornerHex", async () => {
    bridge.exec.mockResolvedValue(
      ok({ logo: { ...goodRaw, backgroundType: "solid_white" }, brandPalette: { primaryHex: "#0a66c2", recommendedMode: "dark" } })
    );
    const px: PhotoPixelInspection[] = [
      {
        fileName: "foto-001.png",
        width: 400,
        height: 400,
        hasTransparency: false,
        backgroundType: "solid_white",
        cornerHex: "#fefefe",
        dominantHexes: ["#0a66c2"],
        avgLuminance: 0.1,
      },
    ];
    const r = await analyzeBrandIdentity({ photos, modelRef: "m/x", pixelInspections: px });
    expect(r.palette.mode).toBe("dark");
    expect(r.logo.treatment).toBe("badge_surface");
    expect(r.logo.cornerHex).toBe("#fefefe");
    expect(r.pixelInspectionUsed).toBe(true);
  });

  it("fail-open when Vision throws", async () => {
    bridge.exec.mockRejectedValue(new Error("boom"));
    const r = await analyzeBrandIdentity({ photos, modelRef: "m/x", useChromium: false, niche: "clínica" });
    expect(r.visionUsed).toBe(false);
    expect(r.logo.found).toBe(false);
    expect(r.logo.treatment).toBe("none");
    expect(r.palette.source).toBe("preset");
    expectAa(r.palette);
  });

  it("fail-open on bridge error result and invalid JSON", async () => {
    bridge.exec.mockResolvedValueOnce({ ok: false, stream: false, status: 500, error: "x" });
    let r = await analyzeBrandIdentity({ photos, modelRef: "m/x", useChromium: false });
    expect(r.logo.found).toBe(false);
    bridge.exec.mockResolvedValueOnce({ ok: true, stream: false, status: 200, json: { choices: [{ message: { content: "no json" } }] } });
    r = await analyzeBrandIdentity({ photos, modelRef: "m/x", useChromium: false });
    expect(r.logo.found).toBe(false);
    expectAa(r.palette);
  });

  it("skipVision never calls the bridge; uses pixel swatch", async () => {
    const px: PhotoPixelInspection[] = [
      {
        fileName: "foto-001.png",
        width: 400,
        height: 400,
        hasTransparency: true,
        backgroundType: "transparent",
        cornerHex: "#000000",
        dominantHexes: ["#e11d48"],
        avgLuminance: 0.5,
      },
    ];
    const r = await analyzeBrandIdentity({ photos, modelRef: "m/x", skipVision: true, pixelInspections: px });
    expect(bridge.exec).not.toHaveBeenCalled();
    expect(r.logo.found).toBe(false);
    expect(r.palette.source).toBe("environment");
    expect(r.swatches).toContain("#e11d48");
    expectAa(r.palette);
  });

  it("vision claims invented file -> logo rejected but palette still valid", async () => {
    bridge.exec.mockResolvedValue(
      ok({ logo: { ...goodRaw, fileName: "nope.png" }, brandPalette: { primaryHex: "#ffe600", recommendedMode: "light" } })
    );
    const r = await analyzeBrandIdentity({ photos, modelRef: "m/x", useChromium: false });
    expect(r.logo.found).toBe(false);
    expect(r.palette.source).toBe("environment");
    expectAa(r.palette);
  });
});
