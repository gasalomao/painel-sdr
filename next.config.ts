import type { NextConfig } from "next";

const isLowMemoryBuild = process.env.NEXT_LOW_MEMORY_BUILD === "true";

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  compress: true,
  reactStrictMode: true,
  productionBrowserSourceMaps: false,
  enablePrerenderSourceMaps: false,
  // next/image precisa do hostname autorizado pra carregar imagens externas.
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "mmg.whatsapp.net" },
      { protocol: "https", hostname: "pps.whatsapp.net" },
      { protocol: "https", hostname: "**.whatsapp.net" },
      { protocol: "https", hostname: "**.googleusercontent.com" },
      { protocol: "https", hostname: "lh3.googleusercontent.com" },
    ],
  },
  // Type-check no build local/CI permanece ativo por padrão.
  // No Dockerfile (VPS modesta), passamos NEXT_SKIP_TYPECHECK=true porque o CI já
  // executa `npx tsc --noEmit` antes do build/imagem, evitando OOM em VPS com pouca RAM.
  typescript: {
    ignoreBuildErrors: process.env.NEXT_SKIP_TYPECHECK === "true",
  },
  // Evita que o tracer standalone varra diretórios auxiliares/pesados do repositório
  // que não pertencem ao servidor Next (migrations ficam embutidas em setup-sql.ts,
  // docs/scripts/services/.whisper são fora do runtime traced). sandbox/ é mantido.
  // O tracer do Turbopack (@vercel/nft) segue apenas imports estáticos e deixa de fora:
  // 1) o closure lazy-cache de merge-deep -> clone-deep / shallow-clone (is-plain-object, isobject, is-extendable, mixin-object...)
  // 2) as evasions e plugins carregados dinamicamente por puppeteer-extra em `.launch()`
  //    (puppeteer-extra-plugin-stealth/evasions/*, user-preferences, user-data-dir + nested fs-extra + rimraf/glob).
  // Globais abaixo são resolvidos a partir da raiz do projeto e incluídos nos traces standalone.
  outputFileTracingIncludes: {
    "**": [
      "./node_modules/merge-deep/**",
      "./node_modules/is-plain-object/**",
      "./node_modules/isobject/**",
      "./node_modules/is-extendable/**",
      "./node_modules/mixin-object/**",
      "./node_modules/arr-union/**",
      "./node_modules/for-own/**",
      "./node_modules/for-in/**",
      "./node_modules/kind-of/**",
      "./node_modules/is-buffer/**",
      "./node_modules/lazy-cache/**",
      "./node_modules/puppeteer-extra/**",
      "./node_modules/puppeteer-extra-plugin/**",
      "./node_modules/puppeteer-extra-plugin-stealth/**",
      "./node_modules/puppeteer-extra-plugin-user-preferences/**",
      "./node_modules/puppeteer-extra-plugin-user-data-dir/**",
      "./node_modules/graceful-fs/**",
      "./node_modules/jsonfile/**",
      "./node_modules/universalify/**",
      "./node_modules/rimraf/**",
      "./node_modules/glob/**",
      "./node_modules/fs.realpath/**",
      "./node_modules/inflight/**",
      "./node_modules/inherits/**",
      "./node_modules/minimatch/**",
      "./node_modules/brace-expansion/**",
      "./node_modules/balanced-match/**",
      "./node_modules/concat-map/**",
      "./node_modules/once/**",
      "./node_modules/wrappy/**",
      "./node_modules/path-is-absolute/**",
      "./node_modules/deepmerge/**",
      "./node_modules/debug/**",
      "./node_modules/ms/**",
    ],
  },
  outputFileTracingExcludes: {
    "**": [
      "./.git/**",
      "./.next/cache/**",
      "./coverage/**",
      "./docs/**",
      "./migrations/**",
      "./scripts/**",
      "./services/**",
      "./storage/**",
      "./scratch/**",
      "./src/**",
      "./AGENTS.md",
      "./test-results/**",
      "./maturador-de-chips-main/**",
      "./.opencode/**",
      "./.whisper/**",
      "./.deepseek-chat/**",
      "./.gateway-proxy/**",
      "./.impeccable/**",
    ],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=()" },
        ],
      },
    ];
  },
  serverExternalPackages: [
    "puppeteer-core",
    "puppeteer-extra",
    "puppeteer-extra-plugin",
    "puppeteer-extra-plugin-stealth",
    "puppeteer-extra-plugin-user-preferences",
    "puppeteer-extra-plugin-user-data-dir",
  ],
  // Otimização de bundle e redução de pico de memória no build (especialmente em VPS Docker).
  experimental: {
    optimizePackageImports: [
      "lucide-react",
      "date-fns",
      "recharts",
      "react-big-calendar",
      "@dnd-kit/core",
      "@dnd-kit/sortable",
      "@dnd-kit/utilities",
    ],
    serverSourceMaps: false,
    preloadEntriesOnStart: false,
    memoryBasedWorkersCount: true,
    webpackMemoryOptimizations: true,
    webpackBuildWorker: true,
    ...(isLowMemoryBuild
      ? {
          cpus: 1,
          staticGenerationMaxConcurrency: 2,
          staticGenerationMinPagesPerWorker: 50,
          turbopackFileSystemCacheForBuild: false,
        }
      : {}),
  },
};

export default nextConfig;
