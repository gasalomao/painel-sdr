# syntax=docker/dockerfile:1.6
# =============================================================================
#  Painel SDR — Dockerfile multi-stage otimizado para Debian Bookworm
# =============================================================================

# ===== STAGE 1: Dependencies =============================================
FROM node:22-bookworm-slim AS deps
WORKDIR /app
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund

# ===== STAGE 2: Builder ==================================================
FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ARG NEXT_PUBLIC_SUPABASE_URL=
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY=
ARG NEXT_PUBLIC_APP_URL=
ARG NEXT_PUBLIC_APP_NAME=
ARG NEXT_PUBLIC_APP_LOGO_URL=
ARG NEXT_SKIP_TYPECHECK=true
ARG NEXT_LOW_MEMORY_BUILD=true

ENV NEXT_PUBLIC_SUPABASE_URL=$NEXT_PUBLIC_SUPABASE_URL \
    NEXT_PUBLIC_SUPABASE_ANON_KEY=$NEXT_PUBLIC_SUPABASE_ANON_KEY \
    NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL \
    NEXT_PUBLIC_APP_NAME=$NEXT_PUBLIC_APP_NAME \
    NEXT_PUBLIC_APP_LOGO_URL=$NEXT_PUBLIC_APP_LOGO_URL \
    NEXT_TELEMETRY_DISABLED=1 \
    NEXT_SKIP_TYPECHECK=$NEXT_SKIP_TYPECHECK \
    NEXT_LOW_MEMORY_BUILD=$NEXT_LOW_MEMORY_BUILD \
    RAYON_NUM_THREADS=1 \
    NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=1536

RUN npm run build && rm -rf .next/cache
RUN npm prune --omit=dev

# ===== STAGE 3: Runner ===================================================
FROM node:22-bookworm-slim AS runner
WORKDIR /app

ARG WHISPER_MODEL=ggml-small.bin
ARG INSTALL_OPENCODE=false

# Instala Chromium + dependências de fonte/render + ffmpeg + curl + tar + PostgreSQL 17 client (PGDG)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
      https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    chromium-sandbox \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    ffmpeg \
    tar \
    postgresql-client-17 \
    fonts-freefont-otf \
    fonts-noto-color-emoji \
    procps \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd --system --gid 1001 nodejs && useradd --system --uid 1001 -g nodejs --create-home nextjs \
    && mkdir -p /home/nextjs/.config/chromium && chown -R nextjs:nodejs /home/nextjs

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    ROUTER_BASE_URL=http://9router:20128/v1 \
    WHISPER_MODEL=${WHISPER_MODEL}

COPY --from=builder --chown=nextjs:nodejs /app/public           ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static     ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/sandbox          ./sandbox
# Mantém .next/standalone limpo; garante pacotes de runtime usados dinamicamente pelo Site Studio/scraper
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/typescript ./node_modules/typescript
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/puppeteer-core ./node_modules/puppeteer-core

RUN mkdir -p /app/.gateway-proxy /app/.deepseek-chat \
    && chown -R nextjs:nodejs /app/.gateway-proxy /app/.deepseek-chat

# Whisper.cpp (transcrição de áudio GRATUITA, sem API):
# Baixa o binário oficial do Ubuntu/Debian (glibc nativo, roda direto no Debian slim)
# Baixa o modelo direto do HuggingFace durante o build.
RUN mkdir -p /app/.whisper/bin && \
    cd /app/.whisper && \
    curl -fsSL -o whisper-bin.tar.gz \
      "https://github.com/ggml-org/whisper.cpp/releases/download/v1.8.7/whisper-bin-ubuntu-x64.tar.gz" && \
    tar -xzf whisper-bin.tar.gz -C /app/.whisper/bin && \
    rm whisper-bin.tar.gz && \
    BIN=$(find /app/.whisper/bin -name "whisper-cli" -type f | head -1) && \
    if [ -n "$BIN" ]; then chmod 755 "$BIN"; echo "$BIN" > /app/.whisper/bin-path.txt; fi && \
    curl -fsSL -o "/app/.whisper/${WHISPER_MODEL}" \
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${WHISPER_MODEL}" && \
    chown -R nextjs:nodejs /app/.whisper

# OpenCode CLI é opcional na imagem web (.opencode/ é ignorado no .dockerignore).
# Passe --build-arg INSTALL_OPENCODE=true se este container executar o worker autônomo com skills montadas em volume.
RUN if [ "$INSTALL_OPENCODE" = "true" ]; then \
      rm -rf /tmp/oc && mkdir -p /tmp/oc && \
      (curl -fsSL "https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-2.4.1.tgz" \
        | tar -xz -C /tmp/oc && \
        install -m 755 /tmp/oc/package/bin/opencode /usr/local/bin/opencode && \
        /usr/local/bin/opencode --version || \
       (rm -rf /tmp/oc/* && \
        curl -fsSL "https://registry.npmjs.org/@opencode/cli-linux-x64-baseline/-/cli-linux-x64-baseline-2.4.1.tgz" \
        | tar -xz -C /tmp/oc && \
        install -m 755 /tmp/oc/package/bin/opencode /usr/local/bin/opencode && \
        /usr/local/bin/opencode --version)) && \
      rm -rf /tmp/oc && \
      mkdir -p /home/nextjs/.config/opencode /app/.opencode && \
      chown -R nextjs:nodejs /home/nextjs/.config/opencode /app/.opencode; \
    fi

USER nextjs
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "server.js"]
