// @vitest-environment node
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  bridgeExec: vi.fn(),
  scrapeMapsMock: vi.fn(),
}));

vi.mock("../opencode-bridge", () => ({
  executeOpenCodeBridgeChat: hoisted.bridgeExec,
}));

vi.mock("@/lib/lead-maps-kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/lead-maps-kit")>();
  return {
    ...actual,
    scrapeGoogleMapsPlaceForKit: hoisted.scrapeMapsMock,
  };
});

import {
  MAPS_KIT_HARDENED_CHROMIUM_ARGS,
  MISSING_OPENING_HOURS_WARNING,
  buildCleanFullAddress,
  buildCleanMapsQuery,
  buildMapsKitChromiumLaunchOptions,
  extractCityStateFromText,
  findChromeExecutable,
  formatBrazilianPhoneDisplay,
  formatLeadKitTxt,
  generateContactSheets,
  mergeMapsKitData,
  neutralizeJpegExifOrientation,
  optimizeOversizedPhotosWithChromium,
  parseImageDimensions,
  parseJpegExifOrientation,
  sanitizeFeaturedReviews,
  sanitizeMapsAddress,
  sanitizeOpeningHours,
  sanitizePositiveReviews,
  sanitizeYearEstablished,
  type ContactSheetInfo,
  type DownloadedPhotoInfo,
} from "@/lib/lead-maps-kit";
import {
  MAX_PIXEL_INSPECTION_PHOTOS,
  analyzeBrandIdentity,
  buildLogoContrastGuidance,
  classifyLogoCornersBackground,
  prioritizePhotosForLogoInspection,
  resolveLogoTreatment,
  type DetectedBrandLogo,
} from "../brand-analyzer";
import {
  generateAgentsMdForWorkspace,
  generateProductMdForLead,
  provisionLeadWorkspace,
} from "../workspace-provisioner";

/**
 * Monta um buffer JPEG sintético mínimo contendo APP1 EXIF Orientation (tag 0x0112)
 * e SOF0 com dimensões `rawWidth x rawHeight`, suportando endianness `"II"` (LE) e `"MM"` (BE).
 */
function buildSyntheticJpegWithExifOrientation(opts: {
  orientation: number;
  byteOrder?: "II" | "MM";
  rawWidth?: number;
  rawHeight?: number;
}): Buffer {
  const { orientation, byteOrder = "II", rawWidth = 1600, rawHeight = 1200 } = opts;
  const le = byteOrder === "II";

  // TIFF header (8 bytes) + IFD0 count (2) + 1 entry (12) + nextIFD (4) = 26 bytes
  const tiff = Buffer.alloc(26);
  tiff.write(byteOrder, 0, "ascii");
  if (le) {
    tiff.writeUInt16LE(0x002a, 2);
    tiff.writeUInt32LE(8, 4); // offset to IFD0
    tiff.writeUInt16LE(1, 8); // 1 entry
    tiff.writeUInt16LE(0x0112, 10); // Orientation tag (10..11)
    tiff.writeUInt16LE(3, 12); // SHORT (12..13)
    tiff.writeUInt32LE(1, 14); // count = 1 (14..17)
    tiff.writeUInt16LE(orientation, 18); // value (18..19)
    tiff.writeUInt32LE(0, 22); // next IFD (22..25)
  } else {
    tiff.writeUInt16BE(0x002a, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(1, 8);
    tiff.writeUInt16BE(0x0112, 10);
    tiff.writeUInt16BE(3, 12);
    tiff.writeUInt32BE(1, 14);
    tiff.writeUInt16BE(orientation, 18);
    tiff.writeUInt32BE(0, 22);
  }

  const exifHeader = Buffer.from([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // "Exif\0\0"
  const app1Payload = Buffer.concat([exifHeader, tiff]);
  const app1Len = Buffer.alloc(2);
  app1Len.writeUInt16BE(app1Payload.byteLength + 2, 0);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), app1Len, app1Payload]);

  // SOF0 segment: FF C0 <len=11> <prec=8> <H:2> <W:2> <comp=1> <id=1> <hv=11> <qt=0>
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(11, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(rawHeight, 5);
  sof0.writeUInt16BE(rawWidth, 7);
  sof0[9] = 1;
  sof0[10] = 1;
  sof0[11] = 0x11;
  sof0[12] = 0;

  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof0, Buffer.from([0xff, 0xd9])]);
}

function buildValidPngBuffer(width = 400, height = 400, padByte = 0x55): Buffer {
  const buf = Buffer.alloc(1024, padByte);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeSupabaseStub() {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            order: () => ({
              limit: () => Promise.resolve({ data: [] }),
            }),
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
          }),
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
        }),
      }),
      update: () => ({
        eq: () => ({
          eq: () => ({
            eq: () => Promise.resolve({ data: null, error: null }),
          }),
        }),
      }),
    }),
  } as unknown as typeof import("@/lib/supabase_admin").supabaseAdmin;
}

function makePhoto(fileName: string, over: Partial<DownloadedPhotoInfo> = {}): DownloadedPhotoInfo {
  return {
    fileName,
    originalUrl: `https://example.com/${fileName}`,
    resolvedUrl: `https://example.com/${fileName}`,
    mimeType: "image/jpeg",
    sizeBytes: 50_000,
    data: buildValidPngBuffer(400, 400),
    origin: "google_maps",
    width: 400,
    height: 400,
    aspectRatio: "1:1",
    aspectRatioNumber: 1,
    orientation: "square",
    ...over,
  };
}

describe("Forensic Hardening — Higiene Maps, EXIF, Contact Sheets e Brand Analyzer", () => {
  const tmpDirs: string[] = [];

  async function mkTmp(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    hoisted.bridgeExec.mockReset();
    hoisted.scrapeMapsMock.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tmpDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  describe("1. Higiene de endereço, mapsQuery, telefone, horários, reviews e ano de fundação", () => {
    it("remove bullets crus (·/•/—) e glifos PUA do endereço e inclui cidade/UF no enderecoCompleto e mapsQuery (#2954, #2904, #2916)", () => {
      expect(sanitizeMapsAddress("· Av. Min. Salgado Filho, 52")).toBe("Av. Min. Salgado Filho, 52");
      expect(sanitizeMapsAddress("  • R. Dois de Julho, 253")).toBe("R. Dois de Julho, 253");
      expect(sanitizeMapsAddress("\uE0C8 — Av. Dep. Manoel Novaes, N°815")).toBe("Av. Dep. Manoel Novaes, N°815");
      expect(extractCityStateFromText("987H+2W Serrinha, BA")).toEqual({
        cidade: "Serrinha",
        estado: "BA",
      });

      const mergedAraujo = mergeMapsKitData({
        id: 2904,
        nome_negocio: "VIDRAÇARIA ARAÚJO",
        ramo_negocio: "Vidraçaria",
        endereco: "· Av. Dep. Manoel Novaes, N°815",
        plus_code: "987H+2W Serrinha, BA",
        telefone: "5575999112233",
      });

      expect(mergedAraujo.endereco).toBe("Av. Dep. Manoel Novaes, N°815, Serrinha - BA");
      expect(mergedAraujo.endereco).not.toMatch(/^[·•\-–—]/);
      expect(mergedAraujo.addressComponents.cidade).toBe("Serrinha");
      expect(mergedAraujo.addressComponents.estado).toBe("BA");
      expect(mergedAraujo.mapsQuery).toContain("VIDRAÇARIA ARAÚJO");
      expect(mergedAraujo.mapsQuery).toContain("Serrinha");
      expect(mergedAraujo.mapsQuery).toContain("BA");

      const txt = formatLeadKitTxt(mergedAraujo, []);
      expect(txt).toContain("Endereço Completo: Av. Dep. Manoel Novaes, N°815, Serrinha - BA");
      expect(txt).not.toContain("· Av. Dep.");
      expect(txt).toContain(encodeURIComponent("VIDRAÇARIA ARAÚJO, Av. Dep. Manoel Novaes, N°815, Serrinha - BA"));

      const productMd = generateProductMdForLead({
        leadData: mergedAraujo,
        photosCount: 8,
        buildStage: "preview",
      });
      expect(productMd).toContain("Endereço real: Av. Dep. Manoel Novaes, N°815, Serrinha - BA");
      expect(productMd).not.toContain("· Av. Dep.");
      expect(productMd).toContain("Serrinha - BA");

      expect(
        buildCleanFullAddress("· Av. Min. Salgado Filho, 52", { cidade: "Vila Velha", estado: "ES" })
      ).toBe("Av. Min. Salgado Filho, 52, Vila Velha - ES");
      expect(
        buildCleanMapsQuery({
          nomeNegocio: "União Locação",
          endereco: "· Av. Min. Salgado Filho, 52",
          regiao: "Vila Velha - ES",
        })
      ).toBe("União Locação, Av. Min. Salgado Filho, 52, Vila Velha - ES");
    });

    it("formata telefones brasileiros (celular e fixo) para exibição mantendo número limpo em wa.me/55...", () => {
      expect(formatBrazilianPhoneDisplay("5527999459631")).toBe("(27) 99945-9631");
      expect(formatBrazilianPhoneDisplay("5577 3202-7826")).toBe("(77) 3202-7826");
      expect(formatBrazilianPhoneDisplay("11988887777")).toBe("(11) 98888-7777");
      expect(formatBrazilianPhoneDisplay("02733221100")).toBe("(27) 3322-1100");

      const merged = mergeMapsKitData({
        id: 2954,
        nome_negocio: "União Locação de Máquinas",
        ramo_negocio: "Locação de Equipamentos",
        telefone: "5527999459631",
        endereco: "· Av. Min. Salgado Filho, 52",
        cidade: "Vila Velha",
        estado: "ES",
      });
      const txt = formatLeadKitTxt(merged, []);
      expect(txt).toContain("Telefone Exibido: (27) 99945-9631");
      expect(txt).toContain("https://wa.me/5527999459631");
      expect(txt).toContain("tel:+5527999459631");

      const productMd = generateProductMdForLead({ leadData: merged, photosCount: 5 });
      expect(productMd).toContain("Telefone / WhatsApp: (27) 99945-9631");
      expect(productMd).not.toContain("5527999459631");
    });

    it("descarta opening_hours com glifos PUA corrompidos ('') e emite aviso explícito anti-invenção (#2084, #2815, #2916)", () => {
      expect(sanitizeOpeningHours({ raw: "" })).toEqual({});
      expect(sanitizeOpeningHours({ raw: "\uE8B5 \uE0C8", "segunda-feira": "\uE8B5" })).toEqual({});
      expect(sanitizeOpeningHours({ raw: "Aberto agora" })).toEqual({});
      expect(
        sanitizeOpeningHours({
          "segunda-feira": "08:00–18:00",
          domingo: "Fechado",
          raw: "",
        })
      ).toEqual({
        "segunda-feira": "08:00–18:00",
        domingo: "Fechado",
      });

      const merged = mergeMapsKitData({
        id: 2815,
        nome_negocio: "Patinha em Família",
        ramo_negocio: "Hotel Pet",
        opening_hours: { raw: "" },
      });
      expect(merged.horariosFuncionamento).toEqual({});

      const txt = formatLeadKitTxt(merged, []);
      expect(txt).toContain(MISSING_OPENING_HOURS_WARNING);
      expect(txt).not.toContain("");

      const productMd = generateProductMdForLead({ leadData: merged, photosCount: 10 });
      expect(productMd).toContain(MISSING_OPENING_HOURS_WARNING);
      expect(productMd).toContain("NÃO invente dias ou horários");
    });

    it("inclui bairro e CEP no mapsQuery quando cidade/estado estão vazios (#2954) e remove ruído de UI do Maps em reviews", () => {
      const queryWithBairroCep = buildCleanMapsQuery({
        nomeNegocio: "União Locação de Máquinas e Equipamentos",
        endereco: "· Av. Min. Salgado Filho, 52",
        addressComponents: {
          bairro: "Vila Velha",
          cep: "29106-040",
        },
      });
      expect(queryWithBairroCep).toBe(
        "União Locação de Máquinas e Equipamentos, Av. Min. Salgado Filho, 52, Vila Velha, 29106-040"
      );

      const merged2954 = mergeMapsKitData({
        id: 2954,
        nome_negocio: "União Locação de Máquinas e Equipamentos",
        ramo_negocio: "Locação de Equipamentos",
        endereco: "· Av. Min. Salgado Filho, 52",
        cep: "29106-040",
        address_components: { bairro: "Vila Velha" },
        reviews_detalhes: [
          {
            autor: "João Silva Local Guide · 14 avaliações · 3 fotos",
            nota: "5",
            texto: "1 avaliação Excelente atendimento e máquinas novas! Gostei Compartilhar Denunciar Mais",
          },
          {
            autor: "Maria Souza",
            nota: "5",
            texto: "Equipamento entregue rápido e funcionando perfeitamente. Gostei",
          },
        ],
      });

      expect(merged2954.mapsQuery).toContain("Vila Velha");
      expect(merged2954.mapsQuery).toContain("29106-040");
      expect(merged2954.avaliacoesDetalhes).toHaveLength(2);
      expect(merged2954.avaliacoesDetalhes[0].autor).toBe("João Silva");
      expect(merged2954.avaliacoesDetalhes[0].texto).toBe("Excelente atendimento e máquinas novas!");
      expect(merged2954.avaliacoesDetalhes[1].texto).toBe("Equipamento entregue rápido e funcionando perfeitamente.");
      for (const rv of merged2954.avaliacoesDetalhes) {
        expect(rv.texto).not.toMatch(/\b(?:Gostei|Compartilhar|Denunciar)\b/i);
        expect(rv.texto).not.toMatch(/Local Guide/i);
        expect(rv.texto).not.toMatch(/\b\d+\s+avalia/i);
      }
    });

    it("filtra avaliações negativas (< 4★ e textos de reclamação) e NUNCA destaca contagens de 1★/2★ (#2904)", () => {
      const reviews = [
        { autor: "Ana", nota: "5", texto: "Excelente atendimento, não tenho nada a reclamar!" },
        { autor: "Bruno", nota: "4", texto: "Serviço muito bom e entrega no prazo." },
        { autor: "Carlos", nota: "1", texto: "Péssimo atendimento, nunca mais volto." },
        { autor: "Daniela", nota: "2", texto: "Demorou muito e ninguém resolveu." },
        { autor: "Eduardo", nota: "3", texto: "Mais ou menos." },
        {
          autor: "Fábio",
          nota: "4",
          texto: "No início foi bem, mas depois disso deu trabalho para poderem responderem.",
        },
        { autor: "Gabi", nota: "", texto: "Atendimento ruim e serviço mal feito, não recomendo." },
      ];

      const clean = sanitizePositiveReviews(reviews);
      expect(clean.map((r) => r.autor)).toEqual(["Ana", "Bruno"]);

      expect(
        sanitizeFeaturedReviews([
          "Ótimo acabamento nos vidros!",
          "Atendimento ruim, deu trabalho para responderem.",
        ])
      ).toEqual(["Ótimo acabamento nos vidros!"]);

      const merged = mergeMapsKitData({
        id: 2904,
        nome_negocio: "VIDRAÇARIA ARAÚJO",
        ramo_negocio: "Vidraçaria",
        avaliacao: 4.5,
        reviews: 30,
        distribuicao_estrelas: {
          "5estrelas": 20,
          "4estrelas": 4,
          "3estrelas": 1,
          "2estrelas": 0,
          "1estrelas": 5,
        },
        featured_reviews: [
          "Equipe pontual e educada.",
          "Depois disso deu trabalho para poderem responderem.",
        ],
        reviews_detalhes: reviews,
      });

      const txt = formatLeadKitTxt(merged, []);
      expect(txt).toContain("5★: 20");
      expect(txt).toContain("4★: 4");
      expect(txt).not.toContain("1★");
      expect(txt).not.toContain("2★");
      expect(txt).not.toContain("deu trabalho para poderem responderem");
      expect(txt).not.toContain("Péssimo atendimento");
      expect(txt).toContain("Excelente atendimento, não tenho nada a reclamar!");
    });

    it("não expõe year_established sintético igual ao ano corrente sem evidência real (#2904 'Fundada em 2026')", () => {
      const year2026Ms = Date.UTC(2026, 5, 15);
      expect(sanitizeYearEstablished("2026", { nowYear: 2026 })).toBe("");
      expect(sanitizeYearEstablished("2026", { nowYear: 2026, evidenceText: "Vidraçaria na Bahia." })).toBe("");
      expect(
        sanitizeYearEstablished("2026", {
          nowYear: 2026,
          evidenceText: "Empresa inaugurada em 2026 com equipe experiente.",
        })
      ).toBe("2026");
      expect(sanitizeYearEstablished("2012", { nowYear: 2026 })).toBe("2012");

      const mergedSynthetic = mergeMapsKitData(
        {
          id: 2904,
          nome_negocio: "VIDRAÇARIA ARAÚJO",
          year_established: "2026",
        },
        null,
        { nowMs: year2026Ms }
      );
      expect(mergedSynthetic.anoFundacao).toBe("");
      const txt = formatLeadKitTxt(mergedSynthetic, []);
      expect(txt).not.toContain("Ano de Fundação: 2026");
    });
  });

  describe("2. EXIF Orientation parser, Chromium blindado e ausência de contact sheet fake", () => {
    it("faz parse exato da tag EXIF Orientation (0x0112) para valores 1..8 em little-endian (II) e big-endian (MM)", () => {
      for (const byteOrder of ["II", "MM"] as const) {
        for (let orientation = 1; orientation <= 8; orientation++) {
          const jpg = buildSyntheticJpegWithExifOrientation({ orientation, byteOrder });
          expect(parseJpegExifOrientation(jpg)).toBe(orientation);
        }
      }

      // Buffers sem EXIF / PNG / truncados retornam 1 sem lançar exceção
      expect(parseJpegExifOrientation(buildValidPngBuffer(200, 200))).toBe(1);
      expect(parseJpegExifOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x04]))).toBe(1);
      expect(parseJpegExifOrientation(Buffer.alloc(0))).toBe(1);
    });

    it("neutraliza tag EXIF Orientation para 1 em cópia e transpõe dimensões visuais em orientações 5..8", () => {
      const rotated90Cw = buildSyntheticJpegWithExifOrientation({
        orientation: 6,
        byteOrder: "II",
        rawWidth: 1600,
        rawHeight: 1200,
      });
      expect(parseImageDimensions(rotated90Cw, "image/jpeg")).toEqual({ width: 1200, height: 1600 });

      const upright180 = buildSyntheticJpegWithExifOrientation({
        orientation: 3,
        byteOrder: "MM",
        rawWidth: 1600,
        rawHeight: 1200,
      });
      expect(parseImageDimensions(upright180, "image/jpeg")).toEqual({ width: 1600, height: 1200 });

      const neutralized = neutralizeJpegExifOrientation(rotated90Cw);
      expect(parseJpegExifOrientation(neutralized)).toBe(1);
      // Buffer original permanece imutável
      expect(parseJpegExifOrientation(rotated90Cw)).toBe(6);
    });

    it("blinda opções de launch do Chromium para Docker e NUNCA entrega contact sheet fake de quadrados coloridos", async () => {
      const launchOpts = buildMapsKitChromiumLaunchOptions("/usr/bin/chromium", "/tmp/maps-kit-test");
      expect(launchOpts.args).toEqual(expect.arrayContaining([...MAPS_KIT_HARDENED_CHROMIUM_ARGS]));
      expect(launchOpts.args).toContain("--no-sandbox");
      expect(launchOpts.args).toContain("--disable-setuid-sandbox");
      expect(launchOpts.args).toContain("--disable-dev-shm-usage");
      expect(launchOpts.args).toContain("--no-zygote");
      expect(launchOpts.userDataDir).toBe("/tmp/maps-kit-test");
      expect(launchOpts.env.CHROME_CRASHPAD_PIPE_NAME).toBe("");
      expect(launchOpts.env.HOME).toBe("/tmp/maps-kit-test");
      expect(launchOpts.timeout).toBeGreaterThan(0);
      expect(launchOpts.protocolTimeout).toBeGreaterThan(0);

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const sheets = await generateContactSheets(
        [makePhoto("foto-01.png"), makePhoto("foto-02.png")],
        { useChromium: false }
      );
      expect(sheets).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("retornando []"));
    });

    it("rotaciona fisicamente foto JPEG com EXIF Orientation 6 (90° CW) via Chromium sem dupla rotação", async () => {
      const chromePath = findChromeExecutable();
      if (!chromePath) return;

      // Gera um JPEG real 320x160 via Chromium canvas e injeta APP1 EXIF Orientation=6 após SOI
      const puppeteerCore = await import("puppeteer-core");
      const tmpUserDir = await mkTmp("exif-test-chrome-");
      const browser = await puppeteerCore.default.launch(
        buildMapsKitChromiumLaunchOptions(chromePath, tmpUserDir)
      );
      let realJpegBase: Buffer;
      try {
        const page = await browser.newPage();
        const dataUrl = (await page.evaluate(
          `(function() {
            var c = document.createElement("canvas");
            c.width = 320;
            c.height = 160;
            var ctx = c.getContext("2d");
            ctx.fillStyle = "#e11d48";
            ctx.fillRect(0, 0, 320, 80);
            ctx.fillStyle = "#0284c7";
            ctx.fillRect(0, 80, 320, 80);
            return c.toDataURL("image/jpeg", 0.92);
          })()`
        )) as string;
        realJpegBase = Buffer.from(dataUrl.split(",")[1], "base64");
      } finally {
        await browser.close().catch(() => {});
      }

      // Injeta segmento APP1 com EXIF Orientation=6 logo após FF D8
      const syntheticApp1Carrier = buildSyntheticJpegWithExifOrientation({ orientation: 6, byteOrder: "II" });
      const app1SegLen = syntheticApp1Carrier.readUInt16BE(4);
      const app1Segment = syntheticApp1Carrier.subarray(2, 4 + app1SegLen);
      const jpegWithExif6 = Buffer.concat([
        realJpegBase.subarray(0, 2),
        app1Segment,
        realJpegBase.subarray(2),
      ]);
      expect(parseJpegExifOrientation(jpegWithExif6)).toBe(6);

      const inputPhoto = makePhoto("foto-06.jpg", {
        mimeType: "image/jpeg",
        data: jpegWithExif6,
        sizeBytes: jpegWithExif6.byteLength,
        width: 160,
        height: 320,
      });

      const [rotated] = await optimizeOversizedPhotosWithChromium([inputPhoto], 900 * 1024, 1600);
      expect(rotated.optimized).toBe(true);
      expect(rotated.width).toBe(160);
      expect(rotated.height).toBe(320);
      expect(rotated.orientation).toBe("portrait");
      expect(parseJpegExifOrientation(rotated.data)).toBe(1);
      expect(parseImageDimensions(rotated.data, "image/jpeg")).toEqual({ width: 160, height: 320 });
    }, 30_000);
  });

  describe("3. workspace-provisioner: fallback de URLs expiradas, opts do Instagram no catálogo e AGENTS.md alinhado", () => {
    it("dispara 1 fallback de live scrape quando alreadyHarvested=true mas todas as URLs expiraram (writtenPhotos === 0) e preserva legendas/hints do Instagram no catálogo", async () => {
      const wsDir = await mkTmp("forensic-ws-recover-");
      const validPng = buildValidPngBuffer(800, 600, 0x33);
      const validIgPng = buildValidPngBuffer(1080, 1080, 0x77);
      const recentIso = new Date().toISOString();

      const expiredUrl1 = "https://lh3.googleusercontent.com/gps-cs-s/EXPIRED_TOKEN_1=w1600-h1200-k-no";
      const expiredUrl2 = "https://lh3.googleusercontent.com/gps-cs-s/EXPIRED_TOKEN_2=w1600-h1200-k-no";
      const freshUrl1 = "https://lh3.googleusercontent.com/p/AF1QipFreshMapsPhoto1=w1600-h1200-k-no";
      const freshIgUrl = "https://cdn.example.com/ig-post-fresh.png";

      hoisted.scrapeMapsMock.mockResolvedValueOnce({
        photos: [freshUrl1],
        totalPhotoCount: 1,
        instagramRecentPosts: [
          {
            id: "ig-1",
            imageUrl: freshIgUrl,
            caption: "Instalação de box de vidro temperado sob medida #vidracaria",
            timestamp: recentIso,
            permalink: "https://instagram.com/p/abc123",
            mediaType: "IMAGE",
          },
        ],
        instagramVisualStyleHints: ["Estética arquitetônica limpa"],
      });

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("EXPIRED_TOKEN")) {
          return new Response("Forbidden", { status: 403 });
        }
        if (url.includes("AF1QipFreshMapsPhoto1")) {
          return new Response(new Uint8Array(validPng), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        if (url.includes("ig-post-fresh.png")) {
          return new Response(new Uint8Array(validIgPng), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return new Response("Not Found", { status: 404 });
      });

      const res = await provisionLeadWorkspace({
        lead: {
          id: 2904,
          client_id: "tenant-forensic",
          nome_negocio: "VIDRAÇARIA ARAÚJO",
          ramo_negocio: "Vidraçaria",
          endereco: "· Av. Dep. Manoel Novaes, N°815",
          cidade: "Serrinha",
          estado: "BA",
          telefone: "5575999112233",
          maps_url: "https://www.google.com/maps/place/Vidracaria+Araujo",
          photos: [expiredUrl1, expiredUrl2],
          total_photo_count: 2,
          opening_hours: { raw: "" },
          business_details: {
            maps_kit_harvested_at: "2026-01-01T00:00:00.000Z",
            instagram_enrichment: { handle: "@vidracariaaraujo" },
          },
        },
        customWorkspaceDir: wsDir,
        skipLiveScrape: false,
        skipBrandVision: true,
        skipConceptSeed: true,
        supabaseClient: makeSupabaseStub(),
      });

      expect(hoisted.scrapeMapsMock).toHaveBeenCalledTimes(1);
      expect(res.photosCount).toBe(2);
      expect(res.contactSheets).toEqual([]);

      const catalogJson = JSON.parse(
        await fs.readFile(path.join(wsDir, "FOTOS-CATALOGO.json"), "utf-8")
      ) as {
        totalPhotos: number;
        photos: Array<{ fileName: string; caption?: string }>;
        instagramContext?: {
          handle?: string;
          visualStyleHints: string[];
          captions: Array<{ fileName: string; caption: string }>;
        };
      };

      expect(catalogJson.totalPhotos).toBe(2);
      expect(catalogJson.instagramContext?.handle).toBe("@vidracariaaraujo");
      expect(catalogJson.instagramContext?.visualStyleHints).toContain("Estética arquitetônica limpa");
      expect(catalogJson.instagramContext?.captions[0]?.caption).toContain("box de vidro temperado");
      expect(catalogJson.photos.some((p) => p.caption?.includes("box de vidro temperado"))).toBe(true);
    });

    it("generateAgentsMdForWorkspace alinha caminhos literais ./fotos/<nome>, favicon SVG inline e proibição de mix-blend-mode: multiply em fundo escuro", () => {
      const agentsMd = generateAgentsMdForWorkspace("VIDRAÇARIA ARAÚJO", undefined, {
        photosCount: 10,
        buildStage: "preview",
      });

      expect(agentsMd).toContain("./fotos/<nome-do-arquivo>");
      expect(agentsMd).toContain("PROIBIDO");
      expect(agentsMd).toContain('rel="icon" type="image/svg+xml" href="data:image/svg+xml');
      expect(agentsMd).toContain("mix-blend-mode: multiply");
      expect(agentsMd).toContain("fundo escuro");
    });
  });

  describe("4. brand-analyzer: requireVision, anexos 1-para-1, 12 fotos + 4 cantos JPEG e tratamento dark seguro", () => {
    it("passa requireVision: true para executeOpenCodeBridgeChat e rotula explicitamente Anexo #1, #2 e #3 no prompt", async () => {
      hoisted.bridgeExec.mockResolvedValue({
        ok: true,
        stream: false,
        status: 200,
        json: {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  logo: {
                    found: true,
                    fileName: "foto-01.png",
                    confidence: 0.94,
                    kind: "monogram_emblem",
                    backgroundType: "solid_white",
                    dominantColors: ["#011747"],
                  },
                  brandPalette: {
                    source: "logo",
                    primaryHex: "#011747",
                    secondaryHex: "#2ea3f2",
                    recommendedMode: "light",
                    rationale: "Azul institucional da logo",
                  },
                }),
              },
            },
          ],
        },
      });

      const sheet: ContactSheetInfo = {
        fileName: "contact-sheet-01.jpg",
        relativePath: "contact-sheets/contact-sheet-01.jpg",
        sheetIndex: 1,
        columns: 4,
        rows: 4,
        photoCount: 2,
        photoFiles: ["fotos/foto-01.png", "fotos/foto-02.jpg"],
        width: 1200,
        height: 1200,
        mimeType: "image/jpeg",
        sizeBytes: 5000,
        data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      };

      const photos = [
        makePhoto("foto-01.png", { origin: "instagram_avatar", mimeType: "image/png" }),
        makePhoto("foto-02.jpg", { origin: "google_maps", width: 500, height: 500 }),
      ];

      const res = await analyzeBrandIdentity({
        photos,
        contactSheets: [sheet],
        modelRef: "openrouter:google/gemini-2.5-flash",
        useChromium: false,
        niche: "Vidraçaria",
      });

      expect(res.visionUsed).toBe(true);
      expect(res.logo.found).toBe(true);
      expect(res.logo.fileName).toBe("foto-01.png");

      expect(hoisted.bridgeExec).toHaveBeenCalledTimes(1);
      const [reqBody, callOpts] = hoisted.bridgeExec.mock.calls[0] as [
        {
          max_tokens?: number;
          reasoning?: { effort?: string };
          messages: Array<{ content: Array<{ type: string; text?: string }> }>;
        },
        { requireVision?: boolean; resolvedModelRef?: string },
      ];
      expect(callOpts.requireVision).toBe(true);
      expect(reqBody.max_tokens).toBe(4096);
      expect(reqBody.reasoning).toEqual({ effort: "low" });

      const promptText = reqBody.messages[0].content[0].text || "";
      expect(promptText).toContain("Anexo #1 = foto-01.png");
      expect(promptText).toContain("Anexo #2 = foto-02.jpg");
      expect(promptText).toContain("Anexo #3 = contact-sheet-01.jpg");
    });

    it("callVision faz retry sem reasoning em HTTP 400 e tenta rodada compacta se reasoning devolver content vazio (#443)", async () => {
      const sheet: ContactSheetInfo = {
        fileName: "contact-sheet-01.jpg",
        relativePath: "contact-sheets/contact-sheet-01.jpg",
        sheetIndex: 1,
        columns: 4,
        rows: 4,
        photoCount: 2,
        photoFiles: ["fotos/foto-01.png", "fotos/foto-02.jpg"],
        width: 1200,
        height: 1200,
        mimeType: "image/jpeg",
        sizeBytes: 5000,
        data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      };
      const photos = [
        makePhoto("foto-01.png", { origin: "instagram_avatar", mimeType: "image/png" }),
        makePhoto("foto-02.jpg", { origin: "google_maps", width: 500, height: 500 }),
      ];

      // 1) Provedor rejeita `reasoning` com HTTP 400 -> retry sem `reasoning`
      hoisted.bridgeExec
        .mockResolvedValueOnce({
          ok: false,
          stream: false,
          status: 400,
          error: "Unknown parameter: reasoning",
        })
        .mockResolvedValueOnce({
          ok: true,
          stream: false,
          status: 200,
          json: {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    logo: {
                      found: true,
                      fileName: "foto-01.png",
                      confidence: 0.92,
                      kind: "wordmark",
                      backgroundType: "transparent",
                      dominantColors: ["#0b69a2"],
                    },
                    brandPalette: {
                      source: "logo",
                      primaryHex: "#0b69a2",
                      recommendedMode: "light",
                      rationale: "ok",
                    },
                  }),
                },
              },
            ],
          },
        });

      const res400 = await analyzeBrandIdentity({
        photos,
        contactSheets: [sheet],
        modelRef: "openrouter:nvidia/nemotron-3.5-super-vl:free",
        useChromium: false,
      });
      expect(res400.visionUsed).toBe(true);
      expect(res400.logo.found).toBe(true);
      expect(hoisted.bridgeExec).toHaveBeenCalledTimes(2);
      expect((hoisted.bridgeExec.mock.calls[0][0] as { reasoning?: unknown }).reasoning).toEqual({
        effort: "low",
      });
      expect((hoisted.bridgeExec.mock.calls[1][0] as { reasoning?: unknown }).reasoning).toBeUndefined();

      // 2) Reasoning devolve content vazio com 3 imagens -> retry compacto com 1 imagem (contact sheet)
      hoisted.bridgeExec.mockReset();
      hoisted.bridgeExec
        .mockResolvedValueOnce({
          ok: true,
          stream: false,
          status: 200,
          json: { choices: [{ message: { content: "" } }] },
        })
        .mockResolvedValueOnce({
          ok: true,
          stream: false,
          status: 200,
          json: {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    logo: {
                      found: false,
                      fileName: "",
                      confidence: 0.2,
                      kind: "not_a_logo",
                      backgroundType: "photo_busy",
                      dominantColors: [],
                    },
                    brandPalette: {
                      source: "environment",
                      primaryHex: "#0389c6",
                      recommendedMode: "light",
                      rationale: "Azul industrial",
                    },
                  }),
                },
              },
            ],
          },
        });

      const resEmpty = await analyzeBrandIdentity({
        photos,
        contactSheets: [sheet],
        modelRef: "openrouter:nvidia/nemotron-3.5-super-vl:free",
        useChromium: false,
      });
      expect(resEmpty.visionUsed).toBe(true);
      expect(resEmpty.palette.seedHex).toBe("#0389c6");
      expect(hoisted.bridgeExec).toHaveBeenCalledTimes(2);
      const retryContent = (
        hoisted.bridgeExec.mock.calls[1][0] as {
          messages: Array<{ content: Array<{ type: string; text?: string }> }>;
        }
      ).messages[0].content;
      // 1 bloco de texto + 1 imagem (contact sheet)
      expect(retryContent).toHaveLength(2);
      expect(retryContent[0].text).toContain("Anexo #1 = contact-sheet-01.jpg");
    });

    it("expande inspeção de pixels para 12 fotos priorizando candidatas quadradas/menores e tolera compressão JPEG real na heurística de 4 cantos", () => {
      expect(MAX_PIXEL_INSPECTION_PHOTOS).toBe(12);

      const largeLandscapePhotos = Array.from({ length: 10 }, (_, idx) =>
        makePhoto(`foto-wide-${idx + 1}.jpg`, {
          origin: "google_maps",
          width: 1600,
          height: 1000,
          aspectRatio: "16:10",
          aspectRatioNumber: 1.6,
          sizeBytes: 420_000,
        })
      );
      const squareLogoLater = makePhoto("foto-va-logo.jpg", {
        origin: "google_maps",
        width: 500,
        height: 500,
        aspectRatio: "1:1",
        aspectRatioNumber: 1,
        sizeBytes: 75_000,
      });

      const ordered = prioritizePhotosForLogoInspection([...largeLandscapePhotos, squareLogoLater]);
      expect(ordered[0].fileName).toBe("foto-va-logo.jpg");

      // Logo JPEG real com leve compressão/vinheta (delta ~36 entre cantos — antes era rejeitada com maxDist > 28)
      const jpegCompressedLogo = classifyLogoCornersBackground([
        { r: 245, g: 246, b: 248, a: 255, mad: 4 },
        { r: 220, g: 222, b: 226, a: 255, mad: 6 },
        { r: 252, g: 252, b: 252, a: 255, mad: 3 },
        { r: 235, g: 237, b: 240, a: 255, mad: 5 },
      ]);
      expect(jpegCompressedLogo.backgroundType).toBe("solid_white");

      // Logo com fundo azul e leve gradiente/compressão JPEG (estilo VA #2904)
      const vaStyleBlueLogo = classifyLogoCornersBackground([
        { r: 2, g: 24, b: 74, a: 255, mad: 5 },
        { r: 10, g: 38, b: 98, a: 255, mad: 7 },
        { r: 1, g: 18, b: 64, a: 255, mad: 4 },
        { r: 16, g: 46, b: 112, a: 255, mad: 6 },
      ]);
      expect(vaStyleBlueLogo.backgroundType).toBe("solid_colored");

      // Fotografia real (céu, fachada, asfalto, folhagem) continua rejeitada como photo_busy
      const realScenePhoto = classifyLogoCornersBackground([
        { r: 135, g: 190, b: 240, a: 255, mad: 12 },
        { r: 185, g: 140, b: 105, a: 255, mad: 14 },
        { r: 42, g: 45, b: 48, a: 255, mad: 15 },
        { r: 30, g: 92, b: 34, a: 255, mad: 18 },
      ]);
      expect(realScenePhoto.backgroundType).toBe("photo_busy");
    });

    it("resolveLogoTreatment nunca retorna light_multiply em tema dark ou superfície escura e registra orientação explícita de selo/badge claro", () => {
      const whiteLogo: DetectedBrandLogo = {
        found: true,
        fileName: "foto-01.jpg",
        relativePath: "fotos/foto-01.jpg",
        confidence: 0.95,
        kind: "monogram_emblem",
        backgroundType: "solid_white",
        treatment: "bare",
        cornerHex: "#ffffff",
        dominantColors: ["#011747"],
        width: 400,
        height: 400,
      };

      // Modo dark -> sempre badge_surface (nunca light_multiply)
      expect(resolveLogoTreatment(whiteLogo, "dark")).toBe("badge_surface");
      // Superfície escura explícita mesmo com mode=light -> badge_surface
      expect(resolveLogoTreatment(whiteLogo, "light", { surfaceHex: "#0f172a" })).toBe("badge_surface");
      // Preferência dark -> badge_surface
      expect(resolveLogoTreatment(whiteLogo, "light", { themePreference: "dark" })).toBe("badge_surface");
      // Corner escuro mesmo em solid_white -> badge_surface
      expect(resolveLogoTreatment({ ...whiteLogo, cornerHex: "#1c1c1c" }, "light")).toBe("badge_surface");
      // Fundo comprovadamente claro -> light_multiply permitido com orientação de guarda para tema dark
      expect(resolveLogoTreatment(whiteLogo, "light", { surfaceHex: "#f8fafc" })).toBe("light_multiply");

      const darkGuidance = buildLogoContrastGuidance({ ...whiteLogo, treatment: "badge_surface" }, "dark");
      expect(darkGuidance).toContain("PROIBIDO usar mix-blend-mode: multiply");
      expect(darkGuidance).toContain("selo/badge");

      const lightGuidance = buildLogoContrastGuidance({ ...whiteLogo, treatment: "light_multiply" }, "light");
      expect(lightGuidance).toContain("PROIBIDO usar mix-blend-mode: multiply em fundo escuro");
      expect(lightGuidance).toContain("Visual World dark");
    });
  });
});
