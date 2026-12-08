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
  // O tracer do Turbopack segue puppeteer-extra -> merge-deep -> clone-deep@0.2.4
  // mas deixa de fora o closure hoisted desse pacote legado (require lazy via
  // lazy-cache). Sem isso o scraper quebra em runtime no container com
  // "Cannot find module 'is-plain-object'". Globais abaixo são resolvidos a
  // partir da raiz do projeto e incluídos em todos os traces de servidor.
  outputFileTracingIncludes: {
    "**": [
      "./node_modules/merge-deep/**",
      "./node_modules/is-plain-object/**",
      "./node_modules/isobject/**",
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
    "puppeteer-extra-plugin-stealth",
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
