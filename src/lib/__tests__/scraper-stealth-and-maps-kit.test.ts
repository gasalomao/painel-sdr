import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendGoogleMapsLangParam,
  buildMapsBatchExecuteRpcUrl,
  downloadSingleGooglePhoto,
  expandGoogleMapsShortlinkSafe,
  extractGooglePhotoUrlsFromRawText,
  extractPlaceIdentifiersFromSources,
  getGooglePhotoBaseKey,
  isGoogleMapsShortlinkUrl,
  isSafeOfficialGoogleMapsUrl,
  mergeMapsKitData,
  normalizeMapsSearchQuery,
  parseHspqXBatchExecuteResponse,
  toHighResGooglePhotoUrls,
} from "../lead-maps-kit";

const requireFromTest = createRequire(import.meta.url);

function resolveRealNodeModulesRoot(): string {
  const stealthPkgPath = requireFromTest.resolve("puppeteer-extra-plugin-stealth/package.json");
  const realPkgPath = fs.realpathSync(stealthPkgPath);
  // <root>/node_modules/puppeteer-extra-plugin-stealth/package.json -> <root>
  return path.resolve(path.dirname(realPkgPath), "..", "..");
}

function buildValidPngBuffer(width: number, height: number, fillByte: number): Buffer {
  const buf = Buffer.alloc(1200, fillByte);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe("Bug 1 — Runtime puppeteer-extra-plugin-stealth standalone + verify-scraper-runtime", () => {
  const createdTempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of createdTempDirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("valida todas as evasions do stealth, resolvePluginDependencies() e beforeLaunch() via verify-scraper-runtime.mjs", async () => {
    const verifyModule = (await import("../../../scripts/verify-scraper-runtime.mjs")) as {
      verifyScraperRuntime: (rootDir?: string) => Promise<{
        root: string;
        evasionsChecked: number;
        pluginsLoaded: number;
      }>;
    };

    const runtimeRoot = resolveRealNodeModulesRoot();
    const res = await verifyModule.verifyScraperRuntime(runtimeRoot);

    expect(res.evasionsChecked).toBeGreaterThanOrEqual(16);
    expect(res.pluginsLoaded).toBeGreaterThanOrEqual(19);
  });

  it("falha no verify-scraper-runtime quando evasions ou closure lazy-cache estiverem ausentes no root standalone", async () => {
    const verifyModule = (await import("../../../scripts/verify-scraper-runtime.mjs")) as {
      verifyScraperRuntime: (rootDir?: string) => Promise<unknown>;
    };

    const realRoot = resolveRealNodeModulesRoot();
    const fakeStandalone = await fsp.mkdtemp(path.join(os.tmpdir(), "fake-standalone-broken-"));
    createdTempDirs.push(fakeStandalone);

    // Simula exatamente o bug antigo: puppeteer-extra-plugin-stealth sem pasta evasions/
    const fakeNm = path.join(fakeStandalone, "node_modules");
    const copyPkg = async (pkgName: string) => {
      await fsp.cp(path.join(realRoot, "node_modules", pkgName), path.join(fakeNm, pkgName), {
        recursive: true,
      });
    };

    for (const pkg of [
      "merge-deep",
      "is-plain-object",
      "isobject",
      "is-extendable",
      "mixin-object",
      "arr-union",
      "for-own",
      "for-in",
      "kind-of",
      "is-buffer",
      "lazy-cache",
      "puppeteer-extra",
      "puppeteer-extra-plugin",
      "puppeteer-extra-plugin-user-preferences",
      "puppeteer-extra-plugin-user-data-dir",
      "graceful-fs",
      "jsonfile",
      "universalify",
      "rimraf",
      "glob",
      "fs.realpath",
      "inflight",
      "inherits",
      "minimatch",
      "brace-expansion",
      "balanced-match",
      "concat-map",
      "once",
      "wrappy",
      "path-is-absolute",
      "deepmerge",
      "debug",
      "ms",
    ]) {
      await copyPkg(pkg);
    }

    // Copia apenas index.js + package.json de puppeteer-extra-plugin-stealth (sem evasions/)
    const stealthDest = path.join(fakeNm, "puppeteer-extra-plugin-stealth");
    await fsp.mkdir(stealthDest, { recursive: true });
    await fsp.copyFile(
      path.join(realRoot, "node_modules", "puppeteer-extra-plugin-stealth", "index.js"),
      path.join(stealthDest, "index.js"),
    );
    await fsp.copyFile(
      path.join(realRoot, "node_modules", "puppeteer-extra-plugin-stealth", "package.json"),
      path.join(stealthDest, "package.json"),
    );

    // Stub mínimo de puppeteer-core para passar loadInRoot("puppeteer-core") e falhar especificamente nas evasions
    const coreDest = path.join(fakeNm, "puppeteer-core");
    await fsp.mkdir(coreDest, { recursive: true });
    await fsp.writeFile(
      path.join(coreDest, "package.json"),
      JSON.stringify({ name: "puppeteer-core", main: "index.js" }),
      "utf-8",
    );
    await fsp.writeFile(path.join(coreDest, "index.js"), "module.exports = { launch() {} };\n", "utf-8");

    await expect(verifyModule.verifyScraperRuntime(fakeStandalone)).rejects.toThrow(
      /puppeteer-extra-plugin-stealth\/evasions\//,
    );
  });

  it("mantém next.config.ts e Dockerfile alinhados com todo o closure runtime do stealth", async () => {
    const repoRoot = path.resolve(process.cwd());
    const nextConfigText = await fsp.readFile(path.join(repoRoot, "next.config.ts"), "utf-8");
    const dockerfileText = await fsp.readFile(path.join(repoRoot, "Dockerfile"), "utf-8");

    const requiredPackages = [
      "puppeteer-extra",
      "puppeteer-extra-plugin",
      "puppeteer-extra-plugin-stealth",
      "puppeteer-extra-plugin-user-preferences",
      "puppeteer-extra-plugin-user-data-dir",
      "is-extendable",
      "mixin-object",
      "rimraf",
      "glob",
      "graceful-fs",
      "jsonfile",
      "universalify",
      "deepmerge",
    ];

    for (const pkg of requiredPackages) {
      expect(nextConfigText).toContain(`./node_modules/${pkg}/**`);
      expect(dockerfileText).toContain(`/app/node_modules/${pkg} ./node_modules/${pkg}`);
    }

    expect(nextConfigText).toContain('"puppeteer-extra-plugin"');
    expect(nextConfigText).toContain('"puppeteer-extra-plugin-user-preferences"');
    expect(nextConfigText).toContain('"puppeteer-extra-plugin-user-data-dir"');
    expect(dockerfileText).toContain("ARG VERIFY_SCRAPER_SKIP_LAUNCH=0");
    expect(dockerfileText).toContain(
      "RUN VERIFY_SCRAPER_SKIP_LAUNCH=${VERIFY_SCRAPER_SKIP_LAUNCH} node scripts/verify-scraper-runtime.mjs /app",
    );
  });
});

describe("Bug 2 — Expansão anti-SSRF de shortlinks Google Maps + normalização de query", () => {
  it("expande shortlink maps.app.goo.gl em múltiplos saltos seguros usando redirect: manual", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://maps.google.com/?cid=1234567890" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {
            location:
              "https://www.google.com.br/maps/place/Consult%C3%B3rio+Dra.+Catarina+Soares/@-23.96,-46.38,17z/data=!3m1!4b1!4m6!3m5!1s0x94ce1d0001:0xabcd1234",
          },
        }),
      ) as unknown as typeof fetch;

    expect(isGoogleMapsShortlinkUrl("https://maps.app.goo.gl/abc123XYZ")).toBe(true);
    expect(isGoogleMapsShortlinkUrl("https://goo.gl/maps/abc123XYZ")).toBe(true);
    expect(isGoogleMapsShortlinkUrl("https://goo.gl/other/path")).toBe(false);

    const res = await expandGoogleMapsShortlinkSafe("https://maps.app.goo.gl/abc123XYZ", {
      fetchImpl: fetchMock,
    });

    expect(res.blocked).toBe(false);
    expect(res.expanded).toBe(true);
    expect(res.hops).toBe(2);
    expect(res.url).toContain("https://www.google.com.br/maps/place/");
    expect(res.url).toContain("!1s0x94ce1d0001:0xabcd1234");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      redirect: "manual",
    });

    // appendGoogleMapsLangParam anexa hl=pt-BR sem corromper nem duplicar
    const withLang = appendGoogleMapsLangParam(res.url, "pt-BR");
    expect(new URL(withLang).searchParams.get("hl")).toBe("pt-BR");
    const twice = appendGoogleMapsLangParam(withLang, "pt-BR");
    expect(twice).toBe(withLang);
  });

  it("extrai destino seguro quando shortlink passa por consent.google.com?continue=...", async () => {
    const canonicalPlace =
      "https://www.google.com.br/maps/place/Clinica+Teste/data=!4m6!3m5!1s0x94ce1d1111:0x2222";
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: {
          location: `https://consent.google.com/m?continue=${encodeURIComponent(canonicalPlace)}`,
        },
      }),
    ) as unknown as typeof fetch;

    const res = await expandGoogleMapsShortlinkSafe("https://goo.gl/maps/testeConsent", {
      fetchImpl: fetchMock,
    });

    expect(res.blocked).toBe(false);
    expect(res.expanded).toBe(true);
    expect(res.url).toBe(canonicalPlace);
  });

  it("bloqueia redirecionamentos SSRF (IP privado, metadata, localhost, domínio externo ou continue malicioso)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const ssrfTargets = [
      "http://169.254.169.254/latest/meta-data/",
      "https://127.0.0.1/maps/place/x",
      "https://localhost:3000/maps/place/x",
      "https://evil.example.com/maps/place/x",
      "https://www.google.com/search?q=nao-e-maps",
      "https://consent.google.com/m?continue=http://169.254.169.254/latest/meta-data/",
    ];

    for (const evilTarget of ssrfTargets) {
      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: evilTarget },
        }),
      ) as unknown as typeof fetch;

      const res = await expandGoogleMapsShortlinkSafe("https://maps.app.goo.gl/ssrfHop", {
        fetchImpl: fetchMock,
      });
      expect(res.blocked).toBe(true);
      expect(res.expanded).toBe(false);
      // Nunca faz um 2º fetch para o destino SSRF!
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }

    expect(isSafeOfficialGoogleMapsUrl("https://169.254.169.254/maps/place/a")).toBe(false);
    expect(isSafeOfficialGoogleMapsUrl("https://user:pass@www.google.com/maps/place/a")).toBe(false);
    expect(isSafeOfficialGoogleMapsUrl("https://www.google.com:8443/maps/place/a")).toBe(false);
    expect(isSafeOfficialGoogleMapsUrl("https://goo.gl/not-maps")).toBe(false);
    expect(isSafeOfficialGoogleMapsUrl("https://www.google.com.br/maps/place/Ok")).toBe(true);

    warnSpy.mockRestore();
  });

  it("respeita limite máximo de 5 saltos e normaliza pipes na busca fallback por nome", async () => {
    let hop = 0;
    const fetchMock = vi.fn(async () => {
      hop += 1;
      return new Response(null, {
        status: 302,
        headers: { location: `https://maps.app.goo.gl/hop-${hop}` },
      });
    }) as unknown as typeof fetch;

    const res = await expandGoogleMapsShortlinkSafe("https://maps.app.goo.gl/start", {
      fetchImpl: fetchMock,
      maxHops: 5,
    });
    expect(res.hops).toBe(5);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(res.blocked).toBe(false);

    expect(
      normalizeMapsSearchQuery("Consultório Dra. Catarina Soares | Dentista em São Vicente", "Centro"),
    ).toBe("Consultório Dra. Catarina Soares Dentista em São Vicente Centro");
  });
});

describe("Bug 2 — RPC hspqX same-origin, prioridade de hexId e parser resiliente de batchexecute", () => {
  it("monta URL same-origin para .com.br / maps.google.com com bl e f.sid do WIZ_global_data", () => {
    const urlBr = buildMapsBatchExecuteRpcUrl("https://www.google.com.br", {
      wizGlobalData: {
        cfb2h: "boq_maps_20260409.01_p0",
        FdrFJe: "-812345678901234567",
      },
    });
    const parsedBr = new URL(urlBr);
    expect(parsedBr.origin).toBe("https://www.google.com.br");
    expect(parsedBr.pathname).toBe("/maps/_/MapsWizUi/data/batchexecute");
    expect(parsedBr.searchParams.get("rpcids")).toBe("hspqX");
    expect(parsedBr.searchParams.get("hl")).toBe("pt-BR");
    expect(parsedBr.searchParams.get("rt")).toBe("c");
    expect(parsedBr.searchParams.get("bl")).toBe("boq_maps_20260409.01_p0");
    expect(parsedBr.searchParams.get("f.sid")).toBe("-812345678901234567");

    const urlMapsSub = buildMapsBatchExecuteRpcUrl("https://maps.google.com");
    const parsedSub = new URL(urlMapsSub);
    expect(parsedSub.origin).toBe("https://maps.google.com");
    expect(parsedSub.searchParams.get("bl")).toBeNull();
  });

  it("prioriza hexId da URL /maps/place/...!1s0x...:0x... e depois /maps/preview/place", () => {
    const fromCurrentUrl = extractPlaceIdentifiersFromSources({
      currentUrl:
        "https://www.google.com.br/maps/place/Dra+Catarina/data=!4m6!3m5!1s0x94ce1d0011223344:0xabcdef0123456789!16s%2Fg%2F11c5abc123",
      previewPlaceHexId: "0x11111111:0x22222222",
      previewPlaceKgId: "/g/other",
      html: "0x99999999:0x88888888 /g/htmlonly",
    });
    expect(fromCurrentUrl.hexId).toBe("0x94ce1d0011223344:0xabcdef0123456789");
    expect(fromCurrentUrl.kgId).toBe("/g/11c5abc123");

    const fromPreviewResponse = extractPlaceIdentifiersFromSources({
      currentUrl: "https://www.google.com.br/maps/?cid=12345",
      previewPlaceHexId: "0x94ce1d5555666677:0x7777666655554444",
      previewPlaceKgId: "/g/11preview",
      html: "0x99999999:0x88888888",
    });
    expect(fromPreviewResponse.hexId).toBe("0x94ce1d5555666677:0x7777666655554444");
    expect(fromPreviewResponse.kgId).toBe("/g/11preview");
  });

  it("faz parsing resiliente de batchexecute com )]}', múltiplos envelopes wrb.fr e payload nulo sem crash", () => {
    const signedPhoto1 =
      "https://lh3.googleusercontent.com/gps-cs-s/AC9h4nSignedPhotoOne=w408-h306-k-no?key=k1&sig=s1";
    const photo2 = "//lh5.googleusercontent.com/p/AF1QipPhotoTwo=w600-h450-k-no";
    const innerPayload = [
      [
        [null, null, null, null, null, null, [signedPhoto1]],
        [null, null, null, null, null, null, [photo2]],
        [null, null, null, null, null, null, ["https://lh3.googleusercontent.com/a-/ALV-Avatar=s40-c"]],
      ],
      18,
      null,
      null,
      null,
      "CAES_NEXT_CURSOR_TOKEN",
    ];
    const outerLine = JSON.stringify([
      ["di", 42],
      ["wrb.fr", "hspqX", JSON.stringify(innerPayload), null, null, null, "generic"],
    ]);

    const rawResponse = `)]}'\n\n${outerLine.length}\n${outerLine}\n25\n[["e",4,null,null,123]]\n`;
    const parsed = parseHspqXBatchExecuteResponse(rawResponse);

    expect(parsed.hadError).toBe(false);
    expect(parsed.totalDeclared).toBe(18);
    expect(parsed.nextCursor).toBe("CAES_NEXT_CURSOR_TOKEN");
    expect(parsed.urls).toEqual([
      signedPhoto1,
      "https://lh5.googleusercontent.com/p/AF1QipPhotoTwo=w600-h450-k-no",
    ]);

    // Envelope com payload null (erro/rate limit do RPC) não dá throw
    const nullPayloadRaw = `)]}'\n[["wrb.fr","hspqX",null,null,null,[7],"generic"]]\n`;
    const parsedNull = parseHspqXBatchExecuteResponse(nullPayloadRaw);
    expect(parsedNull.hadError).toBe(true);
    expect(parsedNull.urls).toEqual([]);
    expect(parsedNull.errorReason).toContain("rpc_error");

    // HTML inesperado / resposta truncada não dá throw
    const parsedGarbage = parseHspqXBatchExecuteResponse("<html>blocked</html>");
    expect(parsedGarbage.hadError).toBe(true);
    expect(parsedGarbage.urls).toEqual([]);
  });
});

describe("Bug 2 — Preservação de assinatura em URLs /gps-cs-s/ e extração expandida", () => {
  it("preserva URL assinada /gps-cs-s/ em toHighResGooglePhotoUrls e faz fallback seguro quando high-res retorna 403", async () => {
    const signedWithQuery =
      "https://lh3.googleusercontent.com/gps-cs-s/AC9h4nSignedToken=w408-h306-k-no?authuser=0&sig=abc123XYZ";
    const candidatesWithQuery = toHighResGooglePhotoUrls(signedWithQuery);
    expect(candidatesWithQuery[0]).toBe(signedWithQuery);
    expect(candidatesWithQuery.some((u) => u.includes("=w1600-h1200-k-no?authuser=0&sig=abc123XYZ"))).toBe(true);
    expect(getGooglePhotoBaseKey(signedWithQuery)).toBe(
      "https://lh3.googleusercontent.com/gps-cs-s/AC9h4nSignedToken",
    );

    const signedThumb =
      "https://lh3.googleusercontent.com/gps-cs-s/AC9h4nSignedThumb=w408-h306-k-no";
    const candidatesThumb = toHighResGooglePhotoUrls(signedThumb);
    expect(candidatesThumb).toContain(signedThumb);
    // Deve aparecer imediatamente ao lado dos high-res (índice <= 2)
    expect(candidatesThumb.indexOf(signedThumb)).toBeLessThanOrEqual(2);

    // Simula CDN do Google rejeitando reescritas high-res com HTTP 403 e aceitando apenas a URL assinada original
    const validPng = buildValidPngBuffer(408, 306, 0x5a);
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const urlStr = String(url);
      if (urlStr === signedThumb) {
        return new Response(new Uint8Array(validPng), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response("Forbidden", { status: 403 });
    }) as unknown as typeof fetch;

    const downloaded = await downloadSingleGooglePhoto(signedThumb, 0, fetchMock, "google_maps");
    expect(downloaded).not.toBeNull();
    expect(downloaded?.resolvedUrl).toBe(signedThumb);
    expect(downloaded?.originalUrl).toBe(signedThumb);
    expect(downloaded?.width).toBe(408);
    expect(downloaded?.height).toBe(306);
  });

  it("extrai todos os padrões modernos (/p/, /gps-cs-s/, /gps-cs/, /gps-proxy/, /ci/, /geougc/, /places/) sem cortar assinatura", () => {
    const rawScript = [
      '"https:\\/\\/lh3.googleusercontent.com\\/gps-cs-s\\/BareToken1"',
      '"https:\\/\\/lh3.googleusercontent.com\\/gps-cs-s\\/BareToken1\\u003dw408-h306-k-no\\u003fsig\\u003dxyz\\u0026k\\u003d1"',
      '"https:\\/\\/lh3.googleusercontent.com\\/gps-cs\\/CsToken2\\u003ds680-w680-h510"',
      '"https:\\/\\/lh5.googleusercontent.com\\/gps-proxy\\/ProxyToken3\\u003dw500-h400-k-no"',
      '"https:\\/\\/lh3.googleusercontent.com\\/ci\\/CiToken4\\u003dw800-h600"',
      '"https:\\/\\/lh3.googleusercontent.com\\/geougc\\/p\\/GeoToken5\\u003dw1024-h768"',
      '"https:\\/\\/lh3.googleusercontent.com\\/places\\/ANXAkqPlace6\\u003dw640-h480"',
      '"https:\\/\\/lh3.googleusercontent.com\\/p\\/AF1QipClassic7\\u003dw400-h300-k-no"',
      '"https:\\/\\/lh3.googleusercontent.com\\/a-\\/AvatarIgnore\\u003ds40-c"',
    ].join(",");

    const extracted = extractGooglePhotoUrlsFromRawText(rawScript);
    expect(extracted).toHaveLength(7);
    // BareToken1 foi promovido para a versão assinada completa!
    expect(extracted[0]).toBe(
      "https://lh3.googleusercontent.com/gps-cs-s/BareToken1=w408-h306-k-no?sig=xyz&k=1",
    );
    expect(extracted).toContain("https://lh3.googleusercontent.com/gps-cs/CsToken2=s680-w680-h510");
    expect(extracted).toContain("https://lh5.googleusercontent.com/gps-proxy/ProxyToken3=w500-h400-k-no");
    expect(extracted).toContain("https://lh3.googleusercontent.com/ci/CiToken4=w800-h600");
    expect(extracted).toContain("https://lh3.googleusercontent.com/geougc/p/GeoToken5=w1024-h768");
    expect(extracted).toContain("https://lh3.googleusercontent.com/places/ANXAkqPlace6=w640-h480");
    expect(extracted).toContain("https://lh3.googleusercontent.com/p/AF1QipClassic7=w400-h300-k-no");
  });

  it("promove URL podada legada para URL assinada intacta em mergeMapsKitData e não usa .src.split('=')[0] no scraper-engine", async () => {
    const prunedLegacy = "https://lh3.googleusercontent.com/gps-cs-s/AC9h4nSamePhoto";
    const signedLive =
      "https://lh3.googleusercontent.com/gps-cs-s/AC9h4nSamePhoto=w408-h306-k-no?sig=live123";

    const merged = mergeMapsKitData(
      {
        id: 101,
        nome_negocio: "Consultório Dra. Catarina Soares",
        photos: [prunedLegacy],
      },
      {
        photos: [signedLive],
      },
    );

    expect(merged.fotosUrls).toEqual([signedLive]);

    const scraperText = await fsp.readFile(
      path.resolve(process.cwd(), "src/lib/scraper-engine.ts"),
      "utf-8",
    );
    expect(scraperText).not.toMatch(/\.src\.split\(["']=["']\)\[0\]/);
  });
});
