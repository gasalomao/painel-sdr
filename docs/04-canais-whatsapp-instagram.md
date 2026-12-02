# 04 — Canais WhatsApp e Instagram (Webhooks e Tokens)

O **Painel SDR** centraliza múltiplos provedores de mensageria através do roteador único [`src/lib/channel.ts`](../src/lib/channel.ts), salvando todas as conversas e mensagens no mesmo modelo interno (`contacts`, `sessions`, `chats_dashboard`, `messages`).

---

## 1. Visão Geral dos Provedores

| Provedor (`channel_connections.provider`) | Endpoint de Webhook | Autenticação de Entrada | Observação Chave |
| --- | --- | --- | --- |
| `evolution` (Evolution API v2 — Node/Baileys) | `POST /api/webhooks/whatsapp` | `X-Webhook-Secret` (por instância) | Sem fallback cruzado para GO |
| `evolution_go` (Evolution GO — Go/whatsmeow) | `POST /api/webhooks/evolution-go` | `X-Webhook-Secret` (por instância) | Exige `evo_go_token` exclusivo por instância |
| `whatsapp_cloud` (Meta WhatsApp Cloud API) | `GET/POST /api/webhooks/whatsapp-cloud` | `X-Hub-Signature-256` + `hub.verify_token` | Roteia por `metadata.phone_number_id` |
| `instagram_official` (Meta Instagram Login) | `GET/POST /api/webhooks/instagram` | `X-Hub-Signature-256` + `hub.verify_token` | Roteia por `ig_account_id`; suporta DM e Comment-to-DM |

> **Regra de isolamento:** nenhum webhook aceita `client_id` arbitrário no payload. O tenant é sempre resolvido a partir de `channel_connections`. Todos os handlers limitam o corpo bruto em `5 MB` via [`readBoundedRawBody`](../src/lib/webhook-security.ts) antes do `JSON.parse`.

---

## 2. Evolution API v2 (`evolution`)

- **Configuração global:** `EVOLUTION_API_URL`, `EVOLUTION_API_KEY` (ou via `/configuracoes` em `app_settings`).
- **Segurança do Webhook:** ao criar/registrar uma instância (`/api/whatsapp`, `/api/whatsapp/setup`, `/api/webhooks/register`), o painel gera e persiste `webhook_secret` em `channel_connections.provider_config` e envia o header `X-Webhook-Secret` na configuração da Evolution.
- **Modo estrito:** quando `provider_config.webhook_strict !== false` (padrão), requisições sem `X-Webhook-Secret` válido são rejeitadas com HTTP `401` e auditadas em `webhook_logs` como `WEBHOOK_SECRET_REJECTED`.
- **Áudio & Mídia:** áudios recebidos são transcritos primeiro localmente via `whisper.cpp` (custo zero) com fallback para Gemini/OpenRouter/Groq caso necessário.

---

## 3. Evolution GO (`evolution_go`)

Implementado em [`src/lib/providers/evolution-go.ts`](../src/lib/providers/evolution-go.ts):

- **Configuração do servidor:** `EVOLUTION_GO_URL` e `EVOLUTION_GO_KEY` (ou via `/configuracoes` em `app_settings`).
- **Autenticação dual obrigatória:**
  - Header `apikey`: `EVOLUTION_GO_KEY` (acesso ao servidor GO).
  - Header `token`: `provider_config.evo_go_token` **exclusivo da instância**.
- **Bloqueio de segurança:** o código recusa explicitamente usar `EVOLUTION_GO_KEY` como token da instância (`resolveInstanceToken`), evitando risco de envio cross-tenant.
- **Webhook:** `POST /api/webhooks/evolution-go` valida `X-Webhook-Secret` por instância exatamente como a Evolution v2.

---

## 4. WhatsApp Cloud API (`whatsapp_cloud`)

- **Handshake (`GET /api/webhooks/whatsapp-cloud`):** compara `hub.verify_token` em tempo constante (`timingSafeEqual`) contra `provider_config.verify_token` de qualquer conexão `whatsapp_cloud` ou fallback `WHATSAPP_CLOUD_VERIFY_TOKEN`.
- **Assinatura (`POST`):** valida `X-Hub-Signature-256` sobre o raw body usando `provider_config.app_secret` específico do `phone_number_id` do evento (ou `WHATSAPP_CLOUD_APP_SECRET` global). Assinaturas inválidas retornam HTTP `401`.
- **Múltiplas conexões:** um único App Meta pode atender vários tenants; cada `entry` é roteado pelo `metadata.phone_number_id`.

---

## 5. Instagram Graph API (`instagram_official`)

Implementado na migration [`037_instagram_channel.sql`](../migrations/037_instagram_channel.sql), [`src/lib/instagram-official.ts`](../src/lib/instagram-official.ts) e [`src/app/api/webhooks/instagram/route.ts`](../src/app/api/webhooks/instagram/route.ts).

### Separação de Segredos OAuth vs Webhook (Meta)

A Meta utiliza credenciais distintas dependendo do fluxo — **não misture as duas**:

| Variável | Uso |
| --- | --- |
| `INSTAGRAM_APP_ID` / `INSTAGRAM_APP_SECRET` | Fluxo OAuth (`GET /api/instagram/oauth` e `/api/instagram/oauth/callback`) para troca de código por token |
| `INSTAGRAM_OAUTH_REDIRECT_URI` | URL exata cadastrada no painel da Meta (`/api/instagram/oauth/callback`) |
| `META_APP_SECRET` | Validação HMAC-SHA256 (`X-Hub-Signature-256`) dos webhooks recebidos em `/api/webhooks/instagram` (ou `provider_config.meta_app_secret` por conexão) |
| `INSTAGRAM_WEBHOOK_VERIFY_TOKEN` | Fallback global de verificação no handshake `GET /api/webhooks/instagram` |

### Recursos Suportados

- **DMs, Áudios, Story Replies e Reações:** download seguro de mídias via `downloadInstagramMediaSafe` (com proteção anti-SSRF), transcrição de áudio, dedup idempotente por `mid` e proteção anti-loop (`is_echo`/`is_self` nunca disparam IA).
- **Janela de 24 horas & Follow-up:** sessões do Instagram rastreiam `ig_window_expires_at` e `last_customer_message_at`, respeitando políticas da Meta (com suporte opcional a ponte/fallback para WhatsApp quando configurado no agente).
- **Comment-to-DM (Private Replies):** comentários elegíveis (filtrados por palavras-chave configuradas em `channel_settings.instagram_comment_keywords`) disparam resposta privada automática via `sendInstagramPrivateReply` dentro da janela de 7 dias da Meta.

---

## 6. Diagnóstico e Registro de Webhooks

- **Registro automático:** `POST /api/webhooks/register` provisiona o webhook na Evolution v2/GO garantindo `webhook_secret` salvo no banco.
- **Diagnóstico:** `GET /api/webhooks/diagnose` e o painel de saúde (`GET /api/system/health`) verificam conectividade, presença de `webhook_secret` e alertas recentes (`WEBHOOK_SECRET_REJECTED`, `DISPATCH_FAIL`, `SIGNATURE_INVALID`) em `webhook_logs`.
- **Processamento assíncrono opcional:** defina `AGENT_ASYNC_QUEUE_ENABLED=true` para que os webhooks apenas persistam a mensagem, enfileirem em `agent_job_queue` e respondam rápido à Meta/Evolution.
