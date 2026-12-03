import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import {
  collectRecentInstagramPostsForKit,
  getInstagramRecentPostsCircuitStatus,
  INSTAGRAM_CIRCUIT_BREAKER_MS,
  resetInstagramRecentPostsStateForTests,
} from "@/lib/instagram-recent-posts";
import {
  buildLeadMapsKitArchive,
  enrichLeadMapsKitWithRecentInstagram,
  fetchAndMergeLeadMedia,
  mergeMapsKitData,
} from "@/lib/lead-maps-kit";

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_NOW = Date.parse("2026-12-03T12:00:00.000Z");

function buildPngBuffer(width: number, height: number, fillByte: number): Buffer {
  const buf = Buffer.alloc(1500, fillByte);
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

describe("Wave 5 — Coleta Segura de Últimos 10 Posts IG (<= 6 meses) em 3 Camadas", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetInstagramRecentPostsStateForTests();
    delete process.env.INSTAGRAM_BUSINESS_DISCOVERY_TOKEN;
    delete process.env.INSTAGRAM_GRAPH_ACCESS_TOKEN;
    delete process.env.META_IG_GRAPH_ACCESS_TOKEN;
    delete process.env.INSTAGRAM_BUSINESS_ACCOUNT_ID;
    delete process.env.IG_BUSINESS_ACCOUNT_ID;
    delete process.env.IG_BROWSER_WORKER_URL;
    delete process.env.IG_BROWSER_WORKER_TOKEN;
    delete process.env.IG_WORKER_SECRET;
    delete process.env.IG_READ_POOL_ACCOUNT_ID;
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  it("aplica filtro estrito <= 180 dias, descarta antigos e limita no máximo a 10 posts recentes", async () => {
    const mediaItems = [
      // 12 posts recentes (incluindo limite exato de 180 dias)
      ...Array.from({ length: 11 }, (_, idx) => ({
        id: `recent-${idx + 1}`,
        caption: `Post recente #${idx + 1} #odontologia`,
        media_type: idx === 2 ? "VIDEO" : "IMAGE",
        media_url: idx === 2 ? "https://scontent.cdninstagram.com/video.mp4" : `https://scontent.cdninstagram.com/recent-${idx + 1}.jpg`,
        thumbnail_url: idx === 2 ? "https://scontent.cdninstagram.com/video-thumb-3.jpg" : undefined,
        timestamp: new Date(FIXED_NOW - (idx + 1) * 10 * DAY_MS).toISOString(),
        permalink: `https://www.instagram.com/p/recent${idx + 1}/`,
      })),
      {
        id: "boundary-180d",
        caption: "Limite exato 180 dias",
        media_type: "IMAGE",
        media_url: "https://scontent.cdninstagram.com/boundary-180.jpg",
        timestamp: new Date(FIXED_NOW - 180 * DAY_MS).toISOString(),
        permalink: "https://www.instagram.com/p/boundary180/",
      },
      // 3 posts antigos (> 180 dias) que DEVEM ser descartados
      {
        id: "stale-181d",
        caption: "Antigo 181d",
        media_type: "IMAGE",
        media_url: "https://scontent.cdninstagram.com/stale-181.jpg",
        timestamp: new Date(FIXED_NOW - (180 * DAY_MS + 1000)).toISOString(),
        permalink: "https://www.instagram.com/p/stale181/",
      },
      {
        id: "stale-240d",
        caption: "Antigo 240d",
        media_type: "IMAGE",
        media_url: "https://scontent.cdninstagram.com/stale-240.jpg",
        timestamp: new Date(FIXED_NOW - 240 * DAY_MS).toISOString(),
        permalink: "https://www.instagram.com/p/stale240/",
      },
      {
        id: "stale-365d",
        caption: "Antigo 365d",
        media_type: "IMAGE",
        media_url: "https://scontent.cdninstagram.com/stale-365.jpg",
        timestamp: new Date(FIXED_NOW - 365 * DAY_MS).toISOString(),
        permalink: "https://www.instagram.com/p/stale365/",
      },
    ];

    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          business_discovery: {
            profile_picture_url: "https://scontent.cdninstagram.com/avatar.jpg",
            media: { data: mediaItems },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof fetch;

    const publicFetchMock = vi.fn();

    const res = await collectRecentInstagramPostsForKit({
      handleOrUrl: "@clinicasorriso",
      nowMs: FIXED_NOW,
      graphConfig: {
        igBusinessAccountId: "17841400000000001",
        accessToken: "EAAG_valid_business_token_123456",
      },
      fetchImpl: fetchMock,
      publicFetchImpl: publicFetchMock as unknown as typeof fetchMock,
      skipCache: true,
    });

    expect(res.sourceLayer).toBe("graph_business_discovery");
    expect(res.avatarUrl).toBe("https://scontent.cdninstagram.com/avatar.jpg");
    expect(res.staleFilteredCount).toBe(3);
    expect(res.posts).toHaveLength(10);
    expect(res.posts[0].id).toBe("recent-1");
    expect(res.posts[2].imageUrl).toBe("https://scontent.cdninstagram.com/video-thumb-3.jpg");
    expect(res.posts.some((p) => p.id.startsWith("stale-"))).toBe(false);

    // Garante que a query da Camada 1 seguiu o contrato exato business_discovery e não chamou Camada 2
    const calledUrl = decodeURIComponent(String(fetchMock.mock.calls[0]?.[0] || ""));
    expect(calledUrl).toContain("business_discovery.username(clinicasorriso)");
    expect(calledUrl).toContain("media.limit(15)");
    expect(publicFetchMock).not.toHaveBeenCalled();
  });

  it("respeita prioridade Camada 1 -> Camada 2 (public_safe_fetch) -> Camada 3 (ig_browser_read_pool) sem forçar chamada sem token", async () => {
    const fetchMock = vi.fn();

    // Sem token válido de Camada 1, NUNCA força chamada Graph API e cai na Camada 2
    const recentTsSec = Math.floor((FIXED_NOW - 15 * DAY_MS) / 1000);
    const oldTsSec = Math.floor((FIXED_NOW - 210 * DAY_MS) / 1000);
    const publicHtml = `
      <html>
        <head>
          <meta property="og:image" content="https://scontent.cdninstagram.com/avatar-pub.jpg" />
          <script type="application/ld+json">
            [
              {
                "id": "pub-recent-1",
                "display_url": "https://scontent.cdninstagram.com/pub-recent-1.jpg",
                "taken_at_timestamp": ${recentTsSec},
                "shortcode": "ABC123",
                "caption": "Limpeza e clareamento dental #sorriso"
              },
              {
                "id": "pub-old-1",
                "display_url": "https://scontent.cdninstagram.com/pub-old-1.jpg",
                "taken_at_timestamp": ${oldTsSec},
                "shortcode": "OLD999",
                "caption": "Post velho de 7 meses atrás"
              }
            ]
          </script>
        </head>
        <body></body>
      </html>
    `;

    const publicFetchMock = vi.fn(async (_url: string, opts?: { headers?: HeadersInit }) => {
      // Verifica que Camada 2 nunca envia credenciais operacionais
      const headers = new Headers(opts?.headers);
      expect(headers.get("authorization")).toBeNull();
      expect(headers.get("cookie")).toBeNull();
      return new Response(publicHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const layer2Res = await collectRecentInstagramPostsForKit({
      handleOrUrl: "https://www.instagram.com/esteticalumina/",
      nowMs: FIXED_NOW,
      graphConfig: {
        igBusinessAccountId: "",
        accessToken: "", // sem token válido
      },
      browserWorkerUrl: "http://ig-browser-worker:3102",
      fetchImpl: fetchMock as unknown as typeof fetch,
      publicFetchImpl: publicFetchMock,
      skipCache: true,
    });

    expect(layer2Res.sourceLayer).toBe("public_safe_fetch");
    expect(layer2Res.avatarUrl).toBe("https://scontent.cdninstagram.com/avatar-pub.jpg");
    expect(layer2Res.posts).toHaveLength(1);
    expect(layer2Res.posts[0].id).toBe("pub-recent-1");
    expect(layer2Res.posts[0].permalink).toBe("https://www.instagram.com/p/ABC123/");
    expect(layer2Res.staleFilteredCount).toBe(1);
    // Camada 1 sem token e Camada 3 desnecessária: fetchMock não foi chamado!
    expect(fetchMock).not.toHaveBeenCalled();

    // Agora Camada 2 encontra login wall / vazio -> cai para Camada 3 (ig_browser_read_pool)
    const publicBlockedMock = vi.fn(async () =>
      new Response("<html><head><meta property='og:image' content='https://scontent.cdninstagram.com/og-av.jpg'/></head><body>accounts/login</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    );

    const workerFetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://ig-browser-worker:3102/read-recent-posts");
      const parsedBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      expect(parsedBody.poolRole).toBe("read_only_pool");
      expect(parsedBody.excludeDmAccounts).toBe(true);
      // Nunca aceita reusar uma conta de DM como conta de leitura
      expect(parsedBody.readAccountId).toBeUndefined();

      return new Response(
        JSON.stringify({
          ok: true,
          avatarUrl: "https://scontent.cdninstagram.com/worker-avatar.jpg",
          posts: [
            {
              id: "w-1",
              imageUrl: "https://scontent.cdninstagram.com/w-post-1.jpg",
              caption: "Harmonização facial natural #estetica",
              timestamp: new Date(FIXED_NOW - 5 * DAY_MS).toISOString(),
              permalink: "https://www.instagram.com/p/W1/",
            },
            {
              id: "w-old",
              imageUrl: "https://scontent.cdninstagram.com/w-post-old.jpg",
              caption: "Post antigo 200d",
              timestamp: new Date(FIXED_NOW - 200 * DAY_MS).toISOString(),
              permalink: "https://www.instagram.com/p/WOLD/",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const layer3Res = await collectRecentInstagramPostsForKit({
      handleOrUrl: "@clinicaatlas",
      nowMs: FIXED_NOW,
      browserWorkerUrl: "http://ig-browser-worker:3102",
      browserWorkerToken: "secret-pool-tok",
      readPoolAccountId: "ig-dm-conta-principal",
      dmAccountIds: ["ig-dm-conta-principal"],
      fetchImpl: workerFetchMock,
      publicFetchImpl: publicBlockedMock,
      skipCache: true,
    });

    expect(layer3Res.sourceLayer).toBe("ig_browser_read_pool");
    expect(layer3Res.posts).toHaveLength(1);
    expect(layer3Res.posts[0].id).toBe("w-1");
    expect(layer3Res.staleFilteredCount).toBe(1);
    expect(workerFetchMock).toHaveBeenCalledTimes(1);
  });

  it("abre circuit breaker por 15 minutos em 429 ou challenge/login-wall e bloqueia chamadas subsequentes para evitar ban", async () => {
    const publicEmptyMock = vi.fn(async () =>
      new Response("<html><body></body></html>", { status: 200 }),
    );

    const worker429Mock = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: false, code: "challenge_required", error: "429 challenge_required" }),
        { status: 429, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof fetch;

    const first = await collectRecentInstagramPostsForKit({
      handleOrUrl: "@alvoteste1",
      nowMs: FIXED_NOW,
      browserWorkerUrl: "http://ig-browser-worker:3102",
      fetchImpl: worker429Mock,
      publicFetchImpl: publicEmptyMock,
      skipCache: true,
    });

    expect(first.sourceLayer).toBe("none");
    expect(first.circuitBreakerTriggered).toBe(true);
    expect(worker429Mock).toHaveBeenCalledTimes(1);

    const statusDuringCooldown = getInstagramRecentPostsCircuitStatus(
      "ig_browser_read_pool",
      FIXED_NOW + 5 * 60 * 1000,
    );
    expect(statusDuringCooldown.open).toBe(true);
    expect(statusDuringCooldown.remainingMs).toBe(10 * 60 * 1000);

    // 5 minutos depois -> circuit breaker aberto, ZERO chamadas enviadas ao worker
    const second = await collectRecentInstagramPostsForKit({
      handleOrUrl: "@alvoteste2",
      nowMs: FIXED_NOW + 5 * 60 * 1000,
      browserWorkerUrl: "http://ig-browser-worker:3102",
      fetchImpl: worker429Mock,
      publicFetchImpl: publicEmptyMock,
      skipCache: true,
    });

    expect(second.sourceLayer).toBe("none");
    expect(second.circuitBreakerTriggered).toBe(true);
    expect(worker429Mock).toHaveBeenCalledTimes(1);

    // Após 15 minutos + 1s -> circuit breaker fecha e permite nova tentativa segura
    const workerRecoveredMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          posts: [
            {
              id: "rec-after-15m",
              imageUrl: "https://scontent.cdninstagram.com/recovered.jpg",
              caption: "Recuperado após 15min",
              timestamp: new Date(FIXED_NOW).toISOString(),
              permalink: "https://www.instagram.com/p/REC1/",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof fetch;

    const afterCooldown = await collectRecentInstagramPostsForKit({
      handleOrUrl: "@alvoteste3",
      nowMs: FIXED_NOW + INSTAGRAM_CIRCUIT_BREAKER_MS + 1000,
      browserWorkerUrl: "http://ig-browser-worker:3102",
      fetchImpl: workerRecoveredMock,
      publicFetchImpl: publicEmptyMock,
      skipCache: true,
    });

    expect(afterCooldown.sourceLayer).toBe("ig_browser_read_pool");
    expect(afterCooldown.posts).toHaveLength(1);
    expect(workerRecoveredMock).toHaveBeenCalledTimes(1);
  });

  it("bloqueia URLs SSRF/inválidas sem disparar nenhuma requisição externa", async () => {
    const fetchMock = vi.fn();
    const publicFetchMock = vi.fn();

    const res = await collectRecentInstagramPostsForKit({
      handleOrUrl: "http://127.0.0.1:8080/clinica",
      fetchImpl: fetchMock as unknown as typeof fetch,
      publicFetchImpl: publicFetchMock,
    });

    expect(res.sourceLayer).toBe("none");
    expect(res.posts).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(publicFetchMock).not.toHaveBeenCalled();
  });

  it("integra coleta IG ao Kit Site em lead-maps-kit.ts com deduplicação SHA-256, legendas e estilo visual no catálogo", async () => {
    // 1) Não refaz coleta se lead já possui >= 3 posts recentes hidratados
    const alreadyHydratedLead: Record<string, unknown> = {
      id: 10,
      nome_negocio: "Clínica Já Hidratada",
      instagram: "@clinicahidratada",
      business_details: {
        instagram_enrichment: {
          recentPosts: [1, 2, 3].map((n) => ({
            id: `h-${n}`,
            imageUrl: `https://scontent.cdninstagram.com/h-${n}.jpg`,
            caption: `Caption ${n}`,
            timestamp: new Date(FIXED_NOW - n * DAY_MS).toISOString(),
            permalink: `https://www.instagram.com/p/H${n}/`,
          })),
        },
      },
    };
    const skipCheck = await enrichLeadMapsKitWithRecentInstagram({
      lead: alreadyHydratedLead,
      nowMs: FIXED_NOW,
    });
    expect(skipCheck.fetched).toBe(false);
    expect(skipCheck.skippedReason).toBe("already_hydrated");

    // 2) Hidrata lead com @instagram e 0 posts recentes, propaga para catálogo + TXT + ZIP com SHA-256 dedup
    const pngMaps = buildPngBuffer(1200, 900, 0x11);
    const pngIgDupOfMaps = buildPngBuffer(1200, 900, 0x11); // Mesmo SHA-256 de pngMaps!
    const pngIgUnique = buildPngBuffer(1080, 1080, 0x22);
    const pngIgAvatar = buildPngBuffer(400, 400, 0x33);

    const unifiedFetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("graph.facebook.com")) {
        return new Response(
          JSON.stringify({
            business_discovery: {
              profile_picture_url: "https://scontent.cdninstagram.com/ig-avatar-kit.png",
              media: {
                data: [
                  {
                    id: "ig-dup-maps",
                    caption: "Fachada renovada! #estetica #resultado",
                    media_type: "IMAGE",
                    media_url: "https://scontent.cdninstagram.com/ig-dup-maps.png",
                    timestamp: new Date(FIXED_NOW - 7 * DAY_MS).toISOString(),
                    permalink: "https://www.instagram.com/p/DUP1/",
                  },
                  {
                    id: "ig-unique-1",
                    caption: "Antes e depois do protocolo facial — agendamento pelo WhatsApp #estetica",
                    media_type: "IMAGE",
                    media_url: "https://scontent.cdninstagram.com/ig-unique-1.png",
                    timestamp: new Date(FIXED_NOW - 20 * DAY_MS).toISOString(),
                    permalink: "https://www.instagram.com/p/UNIQ1/",
                  },
                  {
                    id: "ig-too-old",
                    caption: "Post de 1 ano atrás (deve ser filtrado)",
                    media_type: "IMAGE",
                    media_url: "https://scontent.cdninstagram.com/ig-too-old.png",
                    timestamp: new Date(FIXED_NOW - 300 * DAY_MS).toISOString(),
                    permalink: "https://www.instagram.com/p/OLD1/",
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      let bodyBuf = pngIgUnique;
      if (url.includes("AF1QipMapsMain")) bodyBuf = pngMaps;
      else if (url.includes("ig-dup-maps")) bodyBuf = pngIgDupOfMaps;
      else if (url.includes("ig-unique-1")) bodyBuf = pngIgUnique;
      else if (url.includes("ig-avatar-kit")) bodyBuf = pngIgAvatar;

      return new Response(new Uint8Array(bodyBuf), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as unknown as typeof fetch;

    const leadInput: Record<string, unknown> = {
      id: 77,
      nome_negocio: "Studio Bella Pele",
      ramo_negocio: "Clínica de Estética",
      instagram: "https://www.instagram.com/studiobellapele/",
      photos: ["https://lh3.googleusercontent.com/p/AF1QipMapsMain=w400-h300"],
      business_details: {
        instagram_enrichment: {
          suggestedPalette: { primary: "#0f766e", secondary: "#0f172a", accent: "#10b981" },
        },
      },
    };

    // Verifica fetchAndMergeLeadMedia diretamente
    const mediaResult = await fetchAndMergeLeadMedia({
      lead: leadInput,
      fetchImpl: unifiedFetchMock,
      nowMs: FIXED_NOW,
      optimize: false,
      instagramCollectOptions: {
        graphConfig: {
          igBusinessAccountId: "17841400000000099",
          accessToken: "EAAG_kit_integration_token_123",
        },
        skipCache: true,
      },
    });

    // 4 URLs no total (1 Maps + 2 IG posts recentes + 1 IG avatar), sendo ig-dup-maps deduplicada por SHA-256!
    expect(mediaResult.enrichedData.fotosUrls).toHaveLength(4);
    expect(mediaResult.enrichedData.instagramRecentPosts).toHaveLength(2);
    expect(mediaResult.downloadedPhotos).toHaveLength(3);
    expect(mediaResult.catalog.totalPhotos).toBe(3);
    expect(mediaResult.catalog.sourcesSummary.google_maps).toBe(1);
    expect(mediaResult.catalog.sourcesSummary.instagram_post).toBe(1);
    expect(mediaResult.catalog.sourcesSummary.instagram_avatar).toBe(1);

    const igCatalogPhoto = mediaResult.catalog.photos.find((p) => p.origin === "instagram_post");
    expect(igCatalogPhoto?.caption).toContain("Antes e depois do protocolo facial");
    expect(igCatalogPhoto?.permalink).toBe("https://www.instagram.com/p/UNIQ1/");
    expect(mediaResult.catalog.instagramContext?.visualStyleHints).toContain("Paleta sugerida: #0f766e");
    expect(mediaResult.catalog.instagramContext?.visualStyleHints).toContain("Temas recorrentes: #estetica, #resultado");

    // Verifica também o ZIP completo gerado por buildLeadMapsKitArchive
    const archive = await buildLeadMapsKitArchive({
      lead: leadInput,
      skipLiveScrape: true,
      includeRecentInstagram: true,
      fetchImpl: unifiedFetchMock,
      nowMs: FIXED_NOW,
      instagramCollectOptions: {
        graphConfig: {
          igBusinessAccountId: "17841400000000099",
          accessToken: "EAAG_kit_integration_token_123",
        },
        skipCache: true,
      },
    });

    expect(archive.photoCount).toBe(3);
    expect(archive.txtContent).toContain("Posts Recentes do Instagram (<= 6 meses");
    expect(archive.txtContent).toContain("Estilo Visual & Temas do Instagram");

    const zip = await JSZip.loadAsync(archive.buffer);
    const catalogJsonRaw = await zip.file("FOTOS-CATALOGO.json")?.async("string");
    expect(catalogJsonRaw).toBeTruthy();
    const parsedCatalog = JSON.parse(catalogJsonRaw!) as {
      totalPhotos: number;
      instagramContext?: { recentPostsCount: number; captions: Array<{ caption: string }> };
    };
    expect(parsedCatalog.totalPhotos).toBe(3);
    expect(parsedCatalog.instagramContext?.recentPostsCount).toBe(2);
    expect(parsedCatalog.instagramContext?.captions[0]?.caption).toContain("Antes e depois");

    // Verifica que mergeMapsKitData puro continua preservando comportamento legado sem side-effects
    const legacyMerged = mergeMapsKitData({
      id: 99,
      nome_negocio: "Padaria Legada",
      photos: ["https://lh3.googleusercontent.com/p/AF1QipLegacy=w400-h300"],
    });
    expect(legacyMerged.fotosUrls).toHaveLength(1);
    expect(legacyMerged.instagramRecentPosts).toBeUndefined();
  });
});
