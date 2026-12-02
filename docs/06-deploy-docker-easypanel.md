# 06 — Deploy Docker, EasyPanel e Backup PostgreSQL

Este guia cobre o empacotamento em produção com o [`Dockerfile`](../Dockerfile) standalone, orquestração via [`docker-compose.yml`](../docker-compose.yml), configuração no EasyPanel, healthchecks e sistema de backup/restauração PostgreSQL → Google Drive.

---

## 1. Arquitetura do Container (`Dockerfile`)

O [`Dockerfile`](../Dockerfile) utiliza multi-stage build em **Debian Bookworm (`node:22-bookworm-slim`)**:

1. **`deps`:** instala dependências com `npm ci` (`PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true` para não baixar Chromium extra).
2. **`builder`:** recebe os `ARG`s públicos (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_APP_LOGO_URL`), executa `npm run build` em modo otimizado para VPS com pouca RAM (`NEXT_LOW_MEMORY_BUILD=true`, `NEXT_SKIP_TYPECHECK=true`, `RAYON_NUM_THREADS=1`, `NODE_OPTIONS=--max-old-space-size=1536` — o typecheck completo roda antes no CI em `.github/workflows/ci.yml`), limpa `.next/cache` e faz `npm prune --omit=dev`.
3. **`runner`:** imagem final enxuta rodando como usuário não-root `nextjs` (`UID 1001`) com:
   - `chromium` + fontes + `ffmpeg` (scraping, preview media e conversão de áudio)
   - `postgresql-client-17` via repositório oficial PGDG (`pg_dump`, `pg_dumpall`, `pg_restore`, `psql`)
   - `whisper.cpp` (`v1.8.7`) + modelo GGML pré-baixado (`ARG WHISPER_MODEL=ggml-small.bin`)
   - `INSTALL_OPENCODE=false` por padrão (passe `--build-arg INSTALL_OPENCODE=true` apenas se o container web rodar o worker autônomo com `.opencode/` montado em volume)
   - `HEALTHCHECK` nativo chamando `http://127.0.0.1:3000/api/health`

> **Atenção no Build:** variáveis `NEXT_PUBLIC_*` são embutidas no bundle client durante o `next build`. No EasyPanel ou Docker Build, configure-as também como **Build Arguments** (além de Runtime Environment Variables). Cada push em `main` valida automaticamente o build completo deste `Dockerfile` no job `docker` do CI (`.github/workflows/ci.yml`).

---

## 2. Docker Compose (`docker-compose.yml`)

O [`docker-compose.yml`](../docker-compose.yml) define dois serviços:

- **`app`** (porta `3000`): servidor Next.js standalone com `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium`.
- **`mmzap-browser-worker`** (porta interna `3099`): microserviço opcional para automação de browser do módulo admin-only `/aquecer-chips`, com volume persistente `mmzap_profiles:/data`, `shm_size: 512m` e autenticação via `MMZAP_WORKER_SECRET` / `INTERNAL_SECRET`.

Para subir via Docker Compose:

```bash
docker compose up -d --build
```

Se utilizar o `ig-browser-worker` (`services/ig-browser-worker`), implante-o como serviço separado apontando `IG_BROWSER_WORKER_URL` e `IG_BROWSER_WORKER_TOKEN`.

---

## 3. Variáveis Obrigatórias em Produção

No EasyPanel / Docker, configure no mínimo:

```dotenv
NODE_ENV=production
NEXT_PUBLIC_APP_URL=https://seu-painel.example.com
NEXT_PUBLIC_SUPABASE_URL=https://seu-projeto.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=sua-chave-anon
SUPABASE_SERVICE_ROLE_KEY=sua-chave-service-role
AUTH_SECRET=<64-hex-aleatorios>
INTERNAL_SECRET=<64-hex-aleatorios>
```

E conforme os módulos que você ativar:
- **Redis (recomendado para múltiplas réplicas):** `REDIS_URL=redis://...`
- **Follow-up automático de IA:** `AGENT_FOLLOWUP_WORKER_ENABLED=true`
- **Fila assíncrona de webhooks:** `AGENT_ASYNC_QUEUE_ENABLED=true`
- **Backup Google Drive:** `DATABASE_URL`, `BACKUP_TOKEN_KEY` (64 hex), `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` e `BACKUP_WORKER_ENABLED=true`
- **Site Studio / Workers:** `SITES_WORKER_ENABLED` / `AUTONOMOUS_SITE_WORKER_ENABLED` (ou rode como containers separados executando `npm run sites:worker` / `npm run sites:autonomous-worker` com `DISABLE_BACKGROUND_WORKERS=true` no processo web se desejar isolar carga)

---

## 4. Healthchecks

- **`GET /api/health`:** endpoint público leve de *liveness* para Docker, EasyPanel e Traefik (`200 { ok: true, status: "ok" }`), sem queries pesadas nem exposição de dados.
- **`GET /api/system/health`:** endpoint autenticado que verifica conexões WhatsApp, presença de chaves de IA, Google Calendar dos agentes, RPCs críticas de background (`018/021/029`) e status de `REDIS_URL`.

---

## 5. Backup PostgreSQL 17 → Google Drive e Restauração

Implementado em [`src/lib/backup-config.ts`](../src/lib/backup-config.ts), [`src/lib/backup-service.ts`](../src/lib/backup-service.ts) e [`src/lib/backup-postgres.ts`](../src/lib/backup-postgres.ts) (acessível apenas ao Admin em `/admin/backup`):

### Como Funciona
1. Os tokens OAuth do Google Drive são cifrados com **AES-256-GCM** usando `BACKUP_TOKEN_KEY` (64 caracteres hexadecimais / 32 bytes).
2. O worker verifica a compatibilidade de versão (`clientMajor >= serverMajor` — o container traz `postgresql-client-17`).
3. Executa `pg_dump --format=custom` (`database.dump`) e `pg_dumpall --globals-only --no-role-passwords` (`globals.sql`).
4. Gera `manifest.json` (formato `salomao-db-v1`) com hashes **SHA-256** e `RECUPERACAO.txt`, compacta em `.tar.gz`, envia ao Google Drive (pastas `ano/mês/dia`) e valida o `md5Checksum` e tamanho no Drive antes de marcar sucesso e aplicar retenção.

> **Importante:** o backup cobre o banco PostgreSQL completo (schemas, dados, funções, triggers, RLS, ACLs e roles sem senha). Ele **não** inclui arquivos do Supabase Storage, volumes da VPS ou variáveis de ambiente.

### Validação e Restauração Segura

Use [`scripts/restore-backup.mjs`](../scripts/restore-backup.mjs) para verificar a integridade de um pacote extraído antes de restaurar **em um banco novo/descartável** (nunca sobre a produção ativa):

```bash
node scripts/restore-backup.mjs ./pasta-extraida-do-backup
```

O script valida os checksums SHA-256 do `manifest.json` e exibe o comando exato de `pg_restore` com revisão prévia de `globals.sql`.

---

## 6. Checklist Go-Live

- [ ] Todas as migrations até a `039_saas_security_and_bugfixes.sql` aplicadas no Supabase/Postgres
- [ ] `AUTH_SECRET`, `INTERNAL_SECRET` e `BACKUP_TOKEN_KEY` gerados aleatoriamente e salvos fora da VPS
- [ ] Admin inicial criado em `public.clients` com hash PBKDF2-SHA256 e senha forte
- [ ] Variáveis `NEXT_PUBLIC_*` configuradas como Build Args e Runtime Env no painel de deploy
- [ ] Webhooks apontando para `https://seu-dominio/api/webhooks/...` com secrets/HMAC válidos
- [ ] `GET /api/health` retornando HTTP `200` e `/api/system/health` verde após login Admin
- [ ] Primeiro backup manual em `/admin/backup` concluído e validado com `scripts/restore-backup.mjs`
