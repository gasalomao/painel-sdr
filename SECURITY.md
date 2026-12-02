# Política e Arquitetura de Segurança — Painel SDR

Este documento descreve os controles reais implementados no código-fonte para autenticação, isolamento multi-tenant, proteção de banco de dados, verificação de webhooks e higiene de segredos em repositório público.

---

## 1. Autenticação e Gestão de Sessão

- **Armazenamento de usuários:** tabela `public.clients` (sem uso de Supabase Auth).
- **Hash de senha:** PBKDF2-SHA256 assíncrono (`crypto.pbkdf2` via `promisify` em [`src/lib/auth.ts`](src/lib/auth.ts)), com `100.000` iterações, salt aleatório de `16` bytes e saída de `64` bytes no formato `pbkdf2$100000$<saltHex>$<hashHex>`. A validação usa `timingSafeEqual`.
- **Token de sessão:** JWT `HS256` assinado com `jose` ([`src/lib/auth-edge.ts`](src/lib/auth-edge.ts)) usando `AUTH_SECRET` (ou chave derivada por domínio de `SUPABASE_SERVICE_ROLE_KEY` quando `AUTH_SECRET` não estiver definida).
- **Cookie:** `sdr_session` configurado com `HttpOnly`, `SameSite=Lax`, `Path=/`, TTL de 30 dias (`SESSION_TTL`) e flag `Secure` ativa quando `NODE_ENV === "production"`.
- **Rate limit de login:** [`src/app/api/auth/login/route.ts`](src/app/api/auth/login/route.ts) limita a `10` tentativas em janela de `15` minutos por par `IP|email` normalizado, retornando HTTP `429` quando excedido.
- **Revogação estrita (`auth_sessions`):**
  - Toda sessão emitida grava apenas o **hash SHA-256** do JWT em `public.auth_sessions` (o token bruto nunca é persistido).
  - [`requireClientId`](src/lib/tenant.ts) e [`isAdminRequest`](src/lib/auth.ts) usam [`isSessionLiveStrict`](src/lib/auth.ts), que opera **fail-closed**: exige registro existente em `auth_sessions`, `revoked_at IS NULL` e `expires_at` no futuro.
  - A troca de senha em `/api/auth/change-password` invoca `revokeAllClientSessions`, invalidando sessões ativas em todos os dispositivos.

### Impersonation Administrativo

- Apenas administradores reais (`is_admin = true` e `impersonating = false`) podem acessar `/admin/*`, `/api/admin/*` e impersonar clientes.
- Durante a impersonação, `actorId` preserva o UUID do admin original, enquanto `clientId` assume o tenant alvo, `isAdmin` passa a ser `false` e `impersonating` passa a ser `true`.
- A rota `/api/admin/stop-impersonate` restaura a sessão administrativa original. Ações administrativas são registradas via `logAdminAudit`.

### Chamadas Internas Server-to-Server

- O proxy ([`src/proxy.ts`](src/proxy.ts)) permite bypass de cookie em `/api/*` (exceto `/api/admin/*`, que **nunca** aceitam bypass por header interno) somente quando o header `X-Internal-Secret` corresponde em tempo constante (`timingSafeEqualEdge`) ao segredo configurado (`INTERNAL_SECRET` → fallback `AUTH_SECRET` → derivação SHA-256 com domínio próprio de `SUPABASE_SERVICE_ROLE_KEY`).

---

## 2. Banco de Dados e RLS Server-Only

O acesso ao PostgreSQL a partir da aplicação Next.js ocorre via cliente administrativo (`supabaseAdmin` em [`src/lib/supabase_admin.ts`](src/lib/supabase_admin.ts)), que em `NODE_ENV === "production"` falha fechado (**fail-closed**) caso `SUPABASE_SERVICE_ROLE_KEY` esteja ausente ou `NEXT_PUBLIC_SUPABASE_URL` seja inválida.

As migrations [`024_enterprise_security_hardening.sql`](migrations/024_enterprise_security_hardening.sql), [`038_agent_enterprise_hardening_scale.sql`](migrations/038_agent_enterprise_hardening_scale.sql) e [`039_saas_security_and_bugfixes.sql`](migrations/039_saas_security_and_bugfixes.sql) aplicam:

1. **Bloqueio de DDL e privilégios destrutivos:** `REVOKE CREATE ON SCHEMA public` e `REVOKE TRUNCATE, REFERENCES, TRIGGER` para `PUBLIC`, `anon` e `authenticated`.
2. **RLS Server-Only (`ENABLE` + `FORCE ROW LEVEL SECURITY`):**
   - Todas as tabelas operacionais, de autenticação, logs, filas (`agent_job_queue`), Site Studio (`website_*`) e Warmup (`whatsapp_warmup_*`, `whatsapp_anchor_contacts`, `phone_wa_validation_cache`) possuem `REVOKE ALL` para `PUBLIC`, `anon` e `authenticated`, com policy exclusiva para `service_role`.
   - Sequences associadas também têm privilégios revogados de `anon` e `authenticated`.
3. **Imutabilidade de Tenant:** trigger `enforce_tenant_immutability()` impede alteração de `client_id` em updates vindos de roles não privilegiadas.
4. **Proteção de RPCs e `search_path`:** funções como `match_knowledge_chunks`, `claim_agent_jobs`, `get_tenant_monthly_ai_usage_summary`, `prune_old_webhook_logs`, `increment_warmup_daily_counters` e RPCs de follow-up têm `search_path` fixado e `EXECUTE` restrito a `service_role`.

---

## 3. Isolamento Multi-Tenant e Feature Gating

- **Regra de ouro em rotas API:** toda rota autenticada chama `requireClientId(req)` e aplica `.eq("client_id", ctx.clientId)` (além de vínculos compostos quando há FKs como `agent_id` ou `project_id`).
- **Webhooks:** nunca confiam em `client_id` enviado no payload. O tenant é resolvido a partir da conexão cadastrada em `channel_connections` (`instance_name`, `phone_number_id` ou `ig_account_id`).
- **Política Fail-Closed (`src/lib/saas-policy.ts`):**
  - Módulos `SAAS_ADMIN_ONLY_FEATURES` (`sites`, `prospeccao_sites`, `aquecer_chips`, `configuracoes`) são bloqueados para qualquer usuário que não seja admin real.
  - Módulos `SAAS_RESTRICTED_FEATURES` (`captador`, `automacao`, `disparo`, `organizador`, `tokens`, `historico`, além dos admin-only) exigem `features[key] === true` explícito em `clients.features`.
  - O bloqueio ocorre tanto na borda (`src/proxy.ts` para páginas) quanto dentro dos handlers de API (`requireFeatureAccess` em [`src/lib/saas-limits.ts`](src/lib/saas-limits.ts)).

---

## 4. Verificação de Webhooks

Todos os webhooks públicos leem o corpo de forma limitada antes do parse (`readBoundedRawBody` em [`src/lib/webhook-security.ts`](src/lib/webhook-security.ts), limite padrão de `5 MB`) para evitar DoS pré-autenticação:

- **Instagram Graph API (`/api/webhooks/instagram`):** valida `X-Hub-Signature-256` em HMAC-SHA256 sobre os bytes crus usando `meta_app_secret` da conexão ou `META_APP_SECRET` (nunca `INSTAGRAM_APP_SECRET` do OAuth), com `timingSafeEqual`. Handshake `GET` valida `hub.verify_token` em tempo constante.
- **WhatsApp Cloud API (`/api/webhooks/whatsapp-cloud`):** valida `X-Hub-Signature-256` por `phone_number_id` usando `app_secret` da conexão ou `WHATSAPP_CLOUD_APP_SECRET`. Handshake `GET` valida `hub.verify_token`.
- **Evolution API v2 (`/api/webhooks/whatsapp`) e Evolution GO (`/api/webhooks/evolution-go`):** exigem `X-Webhook-Secret` (ou `X-Internal-Secret`) por instância comparando com `channel_connections.provider_config.webhook_secret` via `safeSecretEqual` (modo estrito ativo por padrão quando `webhook_strict !== false`).

---

## 5. Proteções SSRF, XSS, Prompt Injection e Criptografia

- **Anti-SSRF:** [`src/lib/safe-url.ts`](src/lib/safe-url.ts) (`assertPublicHttpUrl`, `assertPublicHttpUrlResolved`, `fetchPublicHttpUrl`) e `src/lib/url-guard.ts` bloqueiam esquemas não-HTTP(S), `userinfo`, hostnames locais (`.localhost`, `.local`, `.internal`), IPs privados/loopback/CGNAT/link-local/metadata (`169.254.0.0/16`), codificações numéricas de IP, redirecionamentos HTTP `3xx` e DNS rebinding via pinning de IP na conexão Node.
- **Anti-Prompt Injection & PII:** `sanitizePromptSignal` limpa sinais externos antes de compor prompts de enriquecimento; logs estruturados mascaram telefones e JIDs via [`src/lib/pii.ts`](src/lib/pii.ts) (exceto se `DEBUG_PII=true` em depuração local).
- **Criptografia de Backup:** credenciais OAuth do Google Drive em `backup_config` são cifradas com **AES-256-GCM** usando `BACKUP_TOKEN_KEY` (64 hex / 32 bytes).
- **Site Studio:** código gerado por IA nunca executa no servidor Next.js; validações e builds rodam isolados em microVM E2B, e formulários publicados possuem validação de origem, schema, idempotência e rate limit por IP.

---

## 6. Higiene de Segredos e Checklist de Rotação

> **Atenção:** este repositório encontra-se **público no GitHub**. Nunca commite `.env.local`, dumps SQL com dados reais, arquivos de estado (`.gateway-proxy/`, `.deepseek-chat/`), tokens OAuth, chaves de API ou URLs/hostnames internos de produção.

### Checklist de Rotação Imediata (em caso de exposição)

1. **`SUPABASE_SERVICE_ROLE_KEY` e `NEXT_PUBLIC_SUPABASE_ANON_KEY`:** rotacione no painel do Supabase (Project Settings → API).
2. **`DATABASE_URL`:** altere a senha do usuário `postgres` no painel do banco.
3. **`AUTH_SECRET` e `INTERNAL_SECRET`:** gere novos valores com `openssl rand -hex 32` (rotacionar `AUTH_SECRET` invalida JWTs antigos e força novo login).
4. **`BACKUP_TOKEN_KEY`:** gere nova chave de 64 hex, mantenha cópia segura fora da VPS e reconecte o Google Drive em `/admin/backup`.
5. **Provedores de IA & Busca:** revogue e reemita `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `NVIDIA_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, `TAVILY_API_KEY`, `BRAVE_SEARCH_API_KEY`, `JINA_API_KEY` e `FIRECRAWL_API_KEY` (tanto no ambiente quanto na tabela `ai_organizer_config`).
6. **Canais & OAuth:** rotacione `EVOLUTION_API_KEY`, `EVOLUTION_GO_KEY`, `evo_go_token` por instância, `webhook_secret` das instâncias, `META_APP_SECRET`, `INSTAGRAM_APP_SECRET`, `WHATSAPP_CLOUD_APP_SECRET` e `GOOGLE_CLIENT_SECRET`.
7. **Infra & Admin Workers:** rotacione `E2B_API_KEY`, `CLOUDFLARE_API_TOKEN`, `VERCEL_TOKEN`, `ROUTER_API_KEY`, `MMZAP_WORKER_SECRET` e `IG_BROWSER_WORKER_TOKEN`.

---

## Reportando Vulnerabilidades

Caso encontre uma vulnerabilidade de segurança neste projeto, **não** abra uma issue pública com detalhes de exploração. Entre em contato diretamente com os mantenedores do repositório `gasalomao/painel-sdr` com descrição do impacto, passos de reprodução e arquivo/rota afetada.
