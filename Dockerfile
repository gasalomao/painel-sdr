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
    set -eu; \
    NPM_CI_FLAGS="--no-audit --no-fund --prefer-offline --maxsockets=6 --fetch-retries=5 --fetch-retry-mintimeout=5000 --fetch-retry-maxtimeout=60000 --fetch-timeout=120000"; \
    for attempt in 1 2 3; do \
      echo "[deps] npm ci tentativa ${attempt}/3..."; \
      if npm ci $NPM_CI_FLAGS; then \
        exit 0; \
      fi; \
      if [ "$attempt" -lt 3 ]; then \
        backoff=$((attempt * 10)); \
        echo "[deps] npm ci falhou por rede/registry (tentativa ${attempt}/3); aguardando ${backoff}s..." >&2; \
        sleep "$backoff"; \
      fi; \
    done; \
    exit 1

# ===== STAGE 2: Builder ==================================================
FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY --link --from=deps /app/node_modules ./node_modules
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
    RAYON_NUM_THREADS=2 \
    NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=1536

RUN npm run build && rm -rf .next/cache
RUN npm prune --omit=dev

# ===== STAGE 3: Runtime Base (Chromium + deps compartilhados) ==============
FROM node:22-bookworm-slim AS runtime-base
WORKDIR /app

# Instala Chromium + dependências de fonte/render + ffmpeg + curl + tar + PostgreSQL 17 client (PGDG)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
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

ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_DANGEROUS_NO_SANDBOX=1

# ===== STAGE 4: Autonomous Site Worker (UID 1002, OpenCode + Impeccable) =
FROM runtime-base AS autonomous-site-worker
WORKDIR /app

ARG INSTALL_OPENCODE=true
ARG OPENCODE_VERSION=2.5.1
ARG OPENCODE_TARBALL_SHA512=sha512-U0NG5ofVscMnoZoDas9NUfZ+6dDc26Tm1yhBBpcR2LioteLzy4dyKjxYVFTFjS0UinqiKLn0iJfbDzG4XUONjg==
ARG OPENCODE_BASELINE_TARBALL_SHA512=sha512-JxxfupVb7E9XwWRkvL8XMy918o0NuBDyoZnEgaBbpjrNiOG6rx4+QNyyNb+iQbFRwuNIGNLCDVzrT6sVQ68Cvg==
ARG OPENCODE_STRICT_CHECKSUM=false

RUN groupadd --system --gid 1002 worker && useradd --system --uid 1002 -g worker --create-home worker \
    && mkdir -p /home/worker/.config/chromium /home/worker/.config/opencode/skills /home/worker/.config/opencode/commands /app/.opencode/skills /app/.opencode/commands /app/storage/previews \
    && chown -R worker:worker /home/worker /app/.opencode /app/storage

COPY --from=builder --chown=worker:worker /app/package.json ./package.json
COPY --from=builder --chown=worker:worker /app/package-lock.json ./package-lock.json
COPY --from=builder --chown=worker:worker /app/tsconfig.json ./tsconfig.json
COPY --from=builder --chown=worker:worker /app/node_modules ./node_modules
COPY --from=deps --chown=worker:worker /app/node_modules/tsx ./node_modules/tsx
COPY --from=deps --chown=worker:worker /app/node_modules/esbuild ./node_modules/esbuild
COPY --from=deps --chown=worker:worker /app/node_modules/@esbuild ./node_modules/@esbuild
COPY --from=builder --chown=worker:worker /app/src ./src
COPY --from=builder --chown=worker:worker /app/scripts ./scripts

RUN mkdir -p /app/node_modules/.bin \
    && ln -sf ../tsx/dist/cli.mjs /app/node_modules/.bin/tsx \
    && chmod +x /app/node_modules/.bin/tsx \
    && /app/node_modules/.bin/tsx --version

# Copia SOMENTE a skill/comando impeccable (nunca as outras ~440 skills) e template opencode.json
COPY --chown=worker:worker .opencode/skills/impeccable /app/.opencode/skills/impeccable
COPY --chown=worker:worker .opencode/commands/impeccable.md /app/.opencode/commands/impeccable.md
COPY --chown=worker:worker .opencode/opencode.json /app/.opencode/opencode.json

# Template seguro do opencode.json apenas com $schema e permission (sem 9router hardcoded)
RUN node -e '\
const fs = require("node:fs"); \
const cfgPath = "/app/.opencode/opencode.json"; \
const raw = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {}; \
const basePerm = raw.permission && typeof raw.permission === "object" && !Array.isArray(raw.permission) ? raw.permission : {}; \
const cfg = { \
  $schema: raw.$schema || "https://opencode.ai/config.json", \
  permission: { \
    ...basePerm, \
    read: { \
      ...(typeof basePerm.read === "object" && basePerm.read ? basePerm.read : {}), \
      "fotos/*": "deny", \
      "fotos/**": "deny", \
      "contact-sheets/*": "deny", \
      "contact-sheets/**": "deny", \
      "contact-sheet*": "deny", \
      "*.jpg": "deny", \
      "*.jpeg": "deny", \
      "*.webp": "deny", \
      ".impeccable/review/*": "allow", \
      ".impeccable/review/**": "allow", \
      ".impeccable/review/*.jpg": "allow", \
      ".impeccable/review/*.jpeg": "allow", \
      ".impeccable/review/*.webp": "allow", \
      ".env": "deny", \
      ".env*": "deny", \
      ".env.*": "deny", \
      "**/.env*": "deny" \
    } \
  } \
}; \
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8"); \
fs.copyFileSync(cfgPath, "/home/worker/.config/opencode/opencode.json"); \
' \
    && ln -sfn /app/.opencode/skills/impeccable /home/worker/.config/opencode/skills/impeccable \
    && ln -sfn /app/.opencode/commands/impeccable.md /home/worker/.config/opencode/commands/impeccable.md \
    && chown -R worker:worker /home/worker/.config/opencode /app/.opencode

# Verificação de integridade da engine Impeccable via sha256sum -c (engine-checksums.txt)
RUN set -eu; \
    SCRIPTS_DIR="/app/.opencode/skills/impeccable/scripts"; \
    VERSION_FILE="$SCRIPTS_DIR/VERSION"; \
    CHECKSUMS_FILE="$SCRIPTS_DIR/engine-checksums.txt"; \
    test -f "$VERSION_FILE"; \
    test -f "$CHECKSUMS_FILE"; \
    IMP_VER="$(tr -d '[:space:]' < "$VERSION_FILE")"; \
    IMP_SHA256="$(awk -v v="$IMP_VER" '$1 == v && $2 == "impeccable-linux-x64" { print $3; exit }' "$CHECKSUMS_FILE" | tr -d '\r')"; \
    test -n "$IMP_SHA256"; \
    IMP_BIN="$SCRIPTS_DIR/bin/linux-x64/impeccable"; \
    mkdir -p "$(dirname "$IMP_BIN")"; \
    if [ ! -f "$IMP_BIN" ]; then \
      curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors -o "$IMP_BIN" "https://github.com/pbakaus/impeccable/releases/download/engine-v${IMP_VER}/impeccable-linux-x64"; \
    fi; \
    printf '%s  %s\n' "$IMP_SHA256" "$IMP_BIN" | sha256sum -c -; \
    sed -i 's/\r$//' "$SCRIPTS_DIR/impeccable"; \
    chmod 755 "$SCRIPTS_DIR/impeccable" "$IMP_BIN"; \
    rm -rf "$SCRIPTS_DIR/bin/windows-x64" "$SCRIPTS_DIR/bin/darwin-arm64" "$SCRIPTS_DIR/bin/darwin-x64"; \
    PROBE_OUT="$(IMPECCABLE_LAUNCHER_PROBE=1 "$SCRIPTS_DIR/impeccable" engine-probe)"; \
    echo "$PROBE_OUT"; \
    test "$PROBE_OUT" = "impeccable-engine ${IMP_VER}"

# Instalação opcional/validada do OpenCode CLI com verificação SRI/SHA-512 e fallback baseline (CPUs sem AVX2)
RUN set -eu; \
    if [ "$INSTALL_OPENCODE" = "true" ]; then \
      PINNED_VERSION="2.5.1"; \
      PINNED_X64_SHA512="sha512-U0NG5ofVscMnoZoDas9NUfZ+6dDc26Tm1yhBBpcR2LioteLzy4dyKjxYVFTFjS0UinqiKLn0iJfbDzG4XUONjg=="; \
      PINNED_BASELINE_SHA512="sha512-JxxfupVb7E9XwWRkvL8XMy918o0NuBDyoZnEgaBbpjrNiOG6rx4+QNyyNb+iQbFRwuNIGNLCDVzrT6sVQ68Cvg=="; \
      EXPECTED_X64_SHA512="$OPENCODE_TARBALL_SHA512"; \
      EXPECTED_BASELINE_SHA512="$OPENCODE_BASELINE_TARBALL_SHA512"; \
      if [ "$OPENCODE_VERSION" = "$PINNED_VERSION" ]; then \
        [ -n "$EXPECTED_X64_SHA512" ] || EXPECTED_X64_SHA512="$PINNED_X64_SHA512"; \
        [ -n "$EXPECTED_BASELINE_SHA512" ] || EXPECTED_BASELINE_SHA512="$PINNED_BASELINE_SHA512"; \
      else \
        if [ "$EXPECTED_X64_SHA512" = "$PINNED_X64_SHA512" ]; then EXPECTED_X64_SHA512=""; fi; \
        if [ "$EXPECTED_BASELINE_SHA512" = "$PINNED_BASELINE_SHA512" ]; then EXPECTED_BASELINE_SHA512=""; fi; \
      fi; \
      if [ "$OPENCODE_STRICT_CHECKSUM" = "true" ] && [ -z "$EXPECTED_X64_SHA512" ]; then \
        echo "ERRO: OPENCODE_TARBALL_SHA512 é obrigatório quando OPENCODE_STRICT_CHECKSUM=true." >&2; \
        exit 1; \
      fi; \
      verify_sri() { \
        node -e '\
const fs = require("node:fs"); \
const crypto = require("node:crypto"); \
const expected = process.argv[1].trim(); \
const buf = fs.readFileSync(process.argv[2]); \
const pkg = process.argv[3]; \
const digest = crypto.createHash("sha512").update(buf); \
const sri = "sha512-" + digest.copy().digest("base64"); \
const hex = digest.digest("hex"); \
if (expected !== sri && expected !== hex) { \
  console.error("ERRO: SHA-512 inválido para " + pkg + "! Esperado:", expected, "Obtido SRI:", sri); \
  process.exit(1); \
} \
console.log("SRI/SHA-512 validado (" + pkg + "):", sri); \
' "$1" "$2" "$3"; \
      }; \
      rm -rf /tmp/oc && mkdir -p /tmp/oc; \
      TARBALL="/tmp/oc/cli-linux-x64.tgz"; \
      curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors -o "$TARBALL" "https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-${OPENCODE_VERSION}.tgz"; \
      if [ -n "$EXPECTED_X64_SHA512" ]; then \
        verify_sri "$EXPECTED_X64_SHA512" "$TARBALL" "@opencode/cli-linux-x64"; \
      fi; \
      tar -xzf "$TARBALL" -C /tmp/oc; \
      install -m 755 /tmp/oc/package/bin/opencode /usr/local/bin/opencode; \
      if ! /usr/local/bin/opencode --version; then \
        if [ "$OPENCODE_STRICT_CHECKSUM" = "true" ] && [ -z "$EXPECTED_BASELINE_SHA512" ]; then \
          echo "ERRO: binário @opencode/cli-linux-x64 falhou em --version no modo strict sem checksum baseline." >&2; \
          exit 1; \
        fi; \
        echo "AVISO: @opencode/cli-linux-x64 falhou em --version (CPU sem AVX2?); tentando fallback @opencode/cli-linux-x64-baseline..." >&2; \
        rm -rf /tmp/oc/*; \
        BASELINE_TARBALL="/tmp/oc/cli-linux-x64-baseline.tgz"; \
        curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors -o "$BASELINE_TARBALL" "https://registry.npmjs.org/@opencode/cli-linux-x64-baseline/-/cli-linux-x64-baseline-${OPENCODE_VERSION}.tgz"; \
        if [ -n "$EXPECTED_BASELINE_SHA512" ]; then \
          verify_sri "$EXPECTED_BASELINE_SHA512" "$BASELINE_TARBALL" "@opencode/cli-linux-x64-baseline"; \
        fi; \
        tar -xzf "$BASELINE_TARBALL" -C /tmp/oc; \
        install -m 755 /tmp/oc/package/bin/opencode /usr/local/bin/opencode; \
        /usr/local/bin/opencode --version; \
      fi; \
      rm -rf /tmp/oc; \
    fi \
    && chown -R worker:worker /home/worker /app/.opencode /app/storage

ENV NODE_ENV=production \
    HOME=/home/worker \
    OPENCODE_CONFIG=/app/.opencode/opencode.json \
    INTERNAL_APP_URL=http://sdrapp:3000 \
    OPENCODE_MAX_CONCURRENCY=1 \
    BROWSER_MAX_CONCURRENCY=1 \
    PUPPETEER_DANGEROUS_NO_SANDBOX=1 \
    AUTONOMOUS_SITE_WORKER_ENABLED=true \
    AUTONOMOUS_SITE_WORKER_EXTERNAL=true

USER 1002

CMD ["npm", "run", "sites:autonomous-worker"]

# ===== STAGE 5: Runner (Web App — target padrão para CI/EasyPanel) ========
FROM runtime-base AS runner
WORKDIR /app

ARG WHISPER_MODEL=ggml-small.bin
ARG INSTALL_OPENCODE=true
ARG OPENCODE_VERSION=2.5.1
ARG OPENCODE_TARBALL_SHA512=sha512-U0NG5ofVscMnoZoDas9NUfZ+6dDc26Tm1yhBBpcR2LioteLzy4dyKjxYVFTFjS0UinqiKLn0iJfbDzG4XUONjg==
ARG OPENCODE_BASELINE_TARBALL_SHA512=sha512-JxxfupVb7E9XwWRkvL8XMy918o0NuBDyoZnEgaBbpjrNiOG6rx4+QNyyNb+iQbFRwuNIGNLCDVzrT6sVQ68Cvg==
ARG OPENCODE_STRICT_CHECKSUM=false
ARG VERIFY_SCRAPER_SKIP_LAUNCH=0

RUN groupadd --system --gid 1001 nodejs && useradd --system --uid 1001 -g nodejs --create-home nextjs \
    && mkdir -p /home/nextjs/.config/chromium /home/nextjs/.config/opencode/skills /home/nextjs/.config/opencode/commands /app/.opencode/skills /app/.opencode/commands /app/storage/previews \
    && chown -R 1001:1001 /home/nextjs /app/.opencode /app/storage

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    INTERNAL_APP_URL=http://127.0.0.1:3000 \
    NODE_OPTIONS=--max-old-space-size=1536 \
    OPENCODE_CONFIG=/app/.opencode/opencode.json \
    OPENCODE_MAX_CONCURRENCY=1 \
    BROWSER_MAX_CONCURRENCY=1 \
    PUPPETEER_DANGEROUS_NO_SANDBOX=1 \
    WHISPER_MODEL=${WHISPER_MODEL}

# Whisper.cpp + dirs de runtime ficam ANTES do COPY --from=builder para preservar
# o cache (~500 MB) entre deploys quando apenas o código da aplicação muda.
RUN mkdir -p /app/.gateway-proxy /app/.deepseek-chat \
    && chown -R nextjs:nodejs /app/.gateway-proxy /app/.deepseek-chat

# Whisper.cpp (transcrição de áudio GRATUITA, sem API):
# Baixa o binário oficial do Ubuntu/Debian (glibc nativo, roda direto no Debian slim)
# Baixa o modelo direto do HuggingFace durante o build.
RUN mkdir -p /app/.whisper/bin && \
    cd /app/.whisper && \
    curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors -o whisper-bin.tar.gz \
      "https://github.com/ggml-org/whisper.cpp/releases/download/v1.8.7/whisper-bin-ubuntu-x64.tar.gz" && \
    tar -xzf whisper-bin.tar.gz -C /app/.whisper/bin && \
    rm whisper-bin.tar.gz && \
    BIN=$(find /app/.whisper/bin -name "whisper-cli" -type f | head -1) && \
    if [ -n "$BIN" ]; then chmod 755 "$BIN"; echo "$BIN" > /app/.whisper/bin-path.txt; fi && \
    curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors -o "/app/.whisper/${WHISPER_MODEL}" \
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${WHISPER_MODEL}" && \
    chown -R nextjs:nodejs /app/.whisper

# Skill/comando Impeccable + config OpenCode limpa (sem 9router hardcoded) para rodar em 1 container na VPS
COPY --chown=1001:1001 .opencode/skills/impeccable /app/.opencode/skills/impeccable
COPY --chown=1001:1001 .opencode/commands/impeccable.md /app/.opencode/commands/impeccable.md
COPY --chown=1001:1001 .opencode/opencode.json /app/.opencode/opencode.json

RUN node -e '\
const fs = require("node:fs"); \
const cfgPath = "/app/.opencode/opencode.json"; \
const raw = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {}; \
const basePerm = raw.permission && typeof raw.permission === "object" && !Array.isArray(raw.permission) ? raw.permission : {}; \
const cfg = { \
  $schema: raw.$schema || "https://opencode.ai/config.json", \
  permission: { \
    ...basePerm, \
    read: { \
      ...(typeof basePerm.read === "object" && basePerm.read ? basePerm.read : {}), \
      "fotos/*": "deny", \
      "fotos/**": "deny", \
      "contact-sheets/*": "deny", \
      "contact-sheets/**": "deny", \
      "contact-sheet*": "deny", \
      "*.jpg": "deny", \
      "*.jpeg": "deny", \
      "*.webp": "deny", \
      ".impeccable/review/*": "allow", \
      ".impeccable/review/**": "allow", \
      ".impeccable/review/*.jpg": "allow", \
      ".impeccable/review/*.jpeg": "allow", \
      ".impeccable/review/*.webp": "allow", \
      ".env": "deny", \
      ".env*": "deny", \
      ".env.*": "deny", \
      "**/.env*": "deny" \
    } \
  } \
}; \
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8"); \
fs.copyFileSync(cfgPath, "/home/nextjs/.config/opencode/opencode.json"); \
' \
    && ln -sfn /app/.opencode/skills/impeccable /home/nextjs/.config/opencode/skills/impeccable \
    && ln -sfn /app/.opencode/commands/impeccable.md /home/nextjs/.config/opencode/commands/impeccable.md \
    && chown -R 1001:1001 /home/nextjs/.config/opencode /app/.opencode

# OpenCode CLI + validação SHA-256 da engine Impeccable (habilitado por padrão para VPS 1-container; desative com INSTALL_OPENCODE=false)
RUN set -eu; \
    if [ "$INSTALL_OPENCODE" = "true" ]; then \
      SCRIPTS_DIR="/app/.opencode/skills/impeccable/scripts"; \
      VERSION_FILE="$SCRIPTS_DIR/VERSION"; \
      CHECKSUMS_FILE="$SCRIPTS_DIR/engine-checksums.txt"; \
      test -f "$VERSION_FILE"; \
      test -f "$CHECKSUMS_FILE"; \
      IMP_VER="$(tr -d '[:space:]' < "$VERSION_FILE")"; \
      IMP_SHA256="$(awk -v v="$IMP_VER" '$1 == v && $2 == "impeccable-linux-x64" { print $3; exit }' "$CHECKSUMS_FILE" | tr -d '\r')"; \
      test -n "$IMP_SHA256"; \
      IMP_BIN="$SCRIPTS_DIR/bin/linux-x64/impeccable"; \
      mkdir -p "$(dirname "$IMP_BIN")"; \
      if [ ! -f "$IMP_BIN" ]; then \
        curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors -o "$IMP_BIN" "https://github.com/pbakaus/impeccable/releases/download/engine-v${IMP_VER}/impeccable-linux-x64"; \
      fi; \
      printf '%s  %s\n' "$IMP_SHA256" "$IMP_BIN" | sha256sum -c -; \
      sed -i 's/\r$//' "$SCRIPTS_DIR/impeccable"; \
      chmod 755 "$SCRIPTS_DIR/impeccable" "$IMP_BIN"; \
      rm -rf "$SCRIPTS_DIR/bin/windows-x64" "$SCRIPTS_DIR/bin/darwin-arm64" "$SCRIPTS_DIR/bin/darwin-x64"; \
      PROBE_OUT="$(IMPECCABLE_LAUNCHER_PROBE=1 "$SCRIPTS_DIR/impeccable" engine-probe)"; \
      echo "$PROBE_OUT"; \
      test "$PROBE_OUT" = "impeccable-engine ${IMP_VER}"; \
      PINNED_VERSION="2.5.1"; \
      PINNED_X64_SHA512="sha512-U0NG5ofVscMnoZoDas9NUfZ+6dDc26Tm1yhBBpcR2LioteLzy4dyKjxYVFTFjS0UinqiKLn0iJfbDzG4XUONjg=="; \
      PINNED_BASELINE_SHA512="sha512-JxxfupVb7E9XwWRkvL8XMy918o0NuBDyoZnEgaBbpjrNiOG6rx4+QNyyNb+iQbFRwuNIGNLCDVzrT6sVQ68Cvg=="; \
      EXPECTED_X64_SHA512="$OPENCODE_TARBALL_SHA512"; \
      EXPECTED_BASELINE_SHA512="$OPENCODE_BASELINE_TARBALL_SHA512"; \
      if [ "$OPENCODE_VERSION" = "$PINNED_VERSION" ]; then \
        [ -n "$EXPECTED_X64_SHA512" ] || EXPECTED_X64_SHA512="$PINNED_X64_SHA512"; \
        [ -n "$EXPECTED_BASELINE_SHA512" ] || EXPECTED_BASELINE_SHA512="$PINNED_BASELINE_SHA512"; \
      else \
        if [ "$EXPECTED_X64_SHA512" = "$PINNED_X64_SHA512" ]; then EXPECTED_X64_SHA512=""; fi; \
        if [ "$EXPECTED_BASELINE_SHA512" = "$PINNED_BASELINE_SHA512" ]; then EXPECTED_BASELINE_SHA512=""; fi; \
      fi; \
      if [ "$OPENCODE_STRICT_CHECKSUM" = "true" ] && [ -z "$EXPECTED_X64_SHA512" ]; then \
        echo "ERRO: OPENCODE_TARBALL_SHA512 é obrigatório quando OPENCODE_STRICT_CHECKSUM=true." >&2; \
        exit 1; \
      fi; \
      verify_sri() { \
        node -e '\
const fs = require("node:fs"); \
const crypto = require("node:crypto"); \
const expected = process.argv[1].trim(); \
const buf = fs.readFileSync(process.argv[2]); \
const pkg = process.argv[3]; \
const digest = crypto.createHash("sha512").update(buf); \
const sri = "sha512-" + digest.copy().digest("base64"); \
const hex = digest.digest("hex"); \
if (expected !== sri && expected !== hex) { \
  console.error("ERRO: SHA-512 inválido para " + pkg + "! Esperado:", expected, "Obtido SRI:", sri); \
  process.exit(1); \
} \
console.log("SRI/SHA-512 validado (" + pkg + "):", sri); \
' "$1" "$2" "$3"; \
      }; \
      rm -rf /tmp/oc && mkdir -p /tmp/oc; \
      TARBALL="/tmp/oc/cli-linux-x64.tgz"; \
      curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors -o "$TARBALL" "https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-${OPENCODE_VERSION}.tgz"; \
      if [ -n "$EXPECTED_X64_SHA512" ]; then \
        verify_sri "$EXPECTED_X64_SHA512" "$TARBALL" "@opencode/cli-linux-x64"; \
      fi; \
      tar -xzf "$TARBALL" -C /tmp/oc; \
      install -m 755 /tmp/oc/package/bin/opencode /usr/local/bin/opencode; \
      if ! /usr/local/bin/opencode --version; then \
        if [ "$OPENCODE_STRICT_CHECKSUM" = "true" ] && [ -z "$EXPECTED_BASELINE_SHA512" ]; then \
          echo "ERRO: binário @opencode/cli-linux-x64 falhou em --version no modo strict sem checksum baseline." >&2; \
          exit 1; \
        fi; \
        echo "AVISO: @opencode/cli-linux-x64 falhou em --version (CPU sem AVX2?); tentando fallback @opencode/cli-linux-x64-baseline..." >&2; \
        rm -rf /tmp/oc/*; \
        BASELINE_TARBALL="/tmp/oc/cli-linux-x64-baseline.tgz"; \
        curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors -o "$BASELINE_TARBALL" "https://registry.npmjs.org/@opencode/cli-linux-x64-baseline/-/cli-linux-x64-baseline-${OPENCODE_VERSION}.tgz"; \
        if [ -n "$EXPECTED_BASELINE_SHA512" ]; then \
          verify_sri "$EXPECTED_BASELINE_SHA512" "$BASELINE_TARBALL" "@opencode/cli-linux-x64-baseline"; \
        fi; \
        tar -xzf "$BASELINE_TARBALL" -C /tmp/oc; \
        install -m 755 /tmp/oc/package/bin/opencode /usr/local/bin/opencode; \
        /usr/local/bin/opencode --version; \
      fi; \
      rm -rf /tmp/oc; \
    fi \
    && chown -R 1001:1001 /home/nextjs /app/.opencode /app/storage

COPY --link --from=builder --chown=1001:1001 /app/public           ./public
COPY --link --from=builder --chown=1001:1001 /app/.next/standalone ./
COPY --link --from=builder --chown=1001:1001 /app/.next/static     ./.next/static
# Mantém .next/standalone limpo; defesa em profundidade para pacotes carregados
# dinamicamente pelo scraper/QA (evasions do stealth em `.launch()`, user-preferences,
# user-data-dir com fs-extra nested, rimraf/glob e closure lazy-cache do merge-deep),
# garantindo 100% mesmo em edge cases do instrumentation.js.nft.json no Next 16.
COPY --link --from=builder --chown=1001:1001 /app/node_modules/puppeteer-core ./node_modules/puppeteer-core
COPY --link --from=builder --chown=1001:1001 /app/node_modules/puppeteer-extra ./node_modules/puppeteer-extra
COPY --link --from=builder --chown=1001:1001 /app/node_modules/puppeteer-extra-plugin ./node_modules/puppeteer-extra-plugin
COPY --link --from=builder --chown=1001:1001 /app/node_modules/puppeteer-extra-plugin-stealth ./node_modules/puppeteer-extra-plugin-stealth
COPY --link --from=builder --chown=1001:1001 /app/node_modules/puppeteer-extra-plugin-user-preferences ./node_modules/puppeteer-extra-plugin-user-preferences
COPY --link --from=builder --chown=1001:1001 /app/node_modules/puppeteer-extra-plugin-user-data-dir ./node_modules/puppeteer-extra-plugin-user-data-dir
COPY --link --from=builder --chown=1001:1001 /app/node_modules/merge-deep ./node_modules/merge-deep
COPY --link --from=builder --chown=1001:1001 /app/node_modules/is-plain-object ./node_modules/is-plain-object
COPY --link --from=builder --chown=1001:1001 /app/node_modules/isobject ./node_modules/isobject
COPY --link --from=builder --chown=1001:1001 /app/node_modules/is-extendable ./node_modules/is-extendable
COPY --link --from=builder --chown=1001:1001 /app/node_modules/mixin-object ./node_modules/mixin-object
COPY --link --from=builder --chown=1001:1001 /app/node_modules/arr-union ./node_modules/arr-union
COPY --link --from=builder --chown=1001:1001 /app/node_modules/for-own ./node_modules/for-own
COPY --link --from=builder --chown=1001:1001 /app/node_modules/for-in ./node_modules/for-in
COPY --link --from=builder --chown=1001:1001 /app/node_modules/kind-of ./node_modules/kind-of
COPY --link --from=builder --chown=1001:1001 /app/node_modules/is-buffer ./node_modules/is-buffer
COPY --link --from=builder --chown=1001:1001 /app/node_modules/lazy-cache ./node_modules/lazy-cache
COPY --link --from=builder --chown=1001:1001 /app/node_modules/graceful-fs ./node_modules/graceful-fs
COPY --link --from=builder --chown=1001:1001 /app/node_modules/jsonfile ./node_modules/jsonfile
COPY --link --from=builder --chown=1001:1001 /app/node_modules/universalify ./node_modules/universalify
COPY --link --from=builder --chown=1001:1001 /app/node_modules/rimraf ./node_modules/rimraf
COPY --link --from=builder --chown=1001:1001 /app/node_modules/glob ./node_modules/glob
COPY --link --from=builder --chown=1001:1001 /app/node_modules/fs.realpath ./node_modules/fs.realpath
COPY --link --from=builder --chown=1001:1001 /app/node_modules/inflight ./node_modules/inflight
COPY --link --from=builder --chown=1001:1001 /app/node_modules/inherits ./node_modules/inherits
COPY --link --from=builder --chown=1001:1001 /app/node_modules/minimatch ./node_modules/minimatch
COPY --link --from=builder --chown=1001:1001 /app/node_modules/brace-expansion ./node_modules/brace-expansion
COPY --link --from=builder --chown=1001:1001 /app/node_modules/balanced-match ./node_modules/balanced-match
COPY --link --from=builder --chown=1001:1001 /app/node_modules/concat-map ./node_modules/concat-map
COPY --link --from=builder --chown=1001:1001 /app/node_modules/once ./node_modules/once
COPY --link --from=builder --chown=1001:1001 /app/node_modules/wrappy ./node_modules/wrappy
COPY --link --from=builder --chown=1001:1001 /app/node_modules/path-is-absolute ./node_modules/path-is-absolute
COPY --link --from=builder --chown=1001:1001 /app/node_modules/deepmerge ./node_modules/deepmerge
COPY --link --from=builder --chown=1001:1001 /app/node_modules/debug ./node_modules/debug
COPY --link --from=builder --chown=1001:1001 /app/node_modules/ms ./node_modules/ms

# Falha o build (em vez de quebrar em produção) se o trace standalone deixar de
# trazer o closure do scraper — ex.: "Cannot find module 'is-plain-object'".
COPY --from=builder /app/scripts/verify-scraper-runtime.mjs ./scripts/verify-scraper-runtime.mjs
RUN VERIFY_SCRAPER_SKIP_LAUNCH=${VERIFY_SCRAPER_SKIP_LAUNCH} node scripts/verify-scraper-runtime.mjs /app

USER nextjs
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "server.js"]
