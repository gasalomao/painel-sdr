# 03 — Arquitetura SaaS, Multi-Tenancy, SSE e Workers

Este guia explica como o **Painel SDR** separa tenants, aplica feature-gating entre Admin e Cliente, entrega eventos em tempo real sem Supabase Realtime e executa workers em background.

---

## 1. Multi-Tenancy e Contexto de Sessão

Cada empresa no SaaS corresponde a uma linha em `public.clients`:

- **Sessão JWT (`sdr_session`):** emitida no login (`/api/auth/login`) com `clientId`, `actorId`, `isAdmin`, `impersonating`, `features` e `sessionId`.
- **Resolução nas rotas API:** [`requireClientId(req)`](../src/lib/tenant.ts) verifica a assinatura do JWT e valida em `auth_sessions` via [`isSessionLiveStrict`](../src/lib/auth.ts) (fail-closed).
- **Admin vs Impersonation:**
  - Quando o Admin acessa normalmente, `ctx.isAdmin` é `true` e `ctx.clientId` é o próprio ID do admin.
  - Ao impersonar um cliente (`/api/admin/clients/[id]/impersonate`), `ctx.clientId` passa a ser o ID do cliente alvo, `ctx.isAdmin` vira `false` e `ctx.impersonating` vira `true`. Assim o Admin enxerga exatamente os limites e permissões do cliente.
- **Auto-resolução em Webhooks:** webhooks não possuem cookie; usam `clientIdFromInstance(instanceName)` ou lookup específico por `phone_number_id` / `ig_account_id` em `channel_connections`.

---

## 2. Política SaaS (`src/lib/saas-policy.ts`)

[`src/lib/saas-policy.ts`](../src/lib/saas-policy.ts) é a fonte única de verdade (Edge-safe) para permissões e planos, aplicada tanto na borda ([`src/proxy.ts`](../src/proxy.ts)) quanto nos handlers de API (`requireFeatureAccess` em [`src/lib/saas-limits.ts`](../src/lib/saas-limits.ts)).

### Separação de Módulos

| Categoria | Rotas / Feature Keys | Regra de Acesso |
| --- | --- | --- |
| **Core SaaS** | `/` (`dashboard`), `/leads` (`leads`), `/chat` (`chat`), `/calendario` (`calendario`), `/agente` (`agente`), `/whatsapp` (`whatsapp`), `/follow-up` e `/follow-up-control` (`followup`) | Liberados por padrão para clientes ativos (`features[key] !== false`) |
| **Restritos (Opt-in)** | `/captador` (`captador`), `/automacao` (`automacao`), `/disparo` (`disparo`), `/organizador` (`organizador`), `/tokens` (`tokens`), `/historico-ia` (`historico`) | Bloqueados por padrão (`DEFAULT_SAAS_CLIENT_FEATURES`); exigem `features[key] === true` explícito |
| **Admin-Only (Fail-Closed)** | `/sites` (`sites`), `/prospeccao-sites` (`prospeccao_sites`), `/aquecer-chips` (`aquecer_chips`), `/configuracoes` (`configuracoes`), `/admin/*` | Bloqueados para qualquer não-admin (e durante impersonation) |

### `/conta` vs `/configuracoes`

- **`/conta` (Todos os usuários autenticados):** exibe perfil da sessão, plano contratado (`Starter`, `Pro`, `Enterprise`, `Personalizado` ou `Ilimitado`), barras de consumo mensal de tokens/USD, contagem de agentes/instâncias/documentos KB e formulário de troca de senha (`/api/auth/change-password`, que revoga todas as outras sessões).
- **`/configuracoes` (Admin-Only):** concentra chaves globais de IA (Gemini, OpenRouter, NVIDIA NIM), combos e failover, Gateway de Assinatura (CLIProxyAPI), sessões DeepSeek Web, URLs/chaves de servidores Evolution v2 e GO, pool de proxies, modelos padrão de análise/embeddings e diagnóstico de saúde (`/api/system/health`).

---

## 3. Tempo Real via SSE + Redis Pub/Sub Opcional

O sistema **não utiliza Supabase Realtime** no navegador (tabelas operacionais são bloqueadas para `anon`/`authenticated`). Em vez disso:

1. O frontend abre uma conexão Server-Sent Events em `GET /api/realtime/stream?topics=...`, autenticada via `requireClientId(req)`.
2. Os tópicos permitidos são filtrados por allowlist em [`src/lib/realtime-hub.ts`](../src/lib/realtime-hub.ts):
   - `webhook_logs`, `chats_dashboard`, `sessions`, `leads_extraidos`, `automation_logs`, `automations`, `campaign_logs`, `followup_logs`.
3. Antes do broadcast, `sanitizeRealtimeRecord` remove chaves sensíveis (`provider_config`, `password_hash`, `token_hash`, `api_key`, `webhook_secret`, `access_token`, etc.).
4. **Limites de proteção:** até `50` listeners por tenant e `1.000` listeners globais (com eviction LRU do mais antigo) + heartbeat a cada `20s`.
5. **Modo single-node vs multi-réplica:**
   - Sem `REDIS_URL`: eventos publicados no processo chegam imediatamente aos listeners locais e um delta polling no Postgres complementa atualizações externas.
   - Com `REDIS_URL`: `realtime-hub.ts` abre uma conexão RESP direta (`SUBSCRIBE`/`PUBLISH` no canal `painel_sdr:realtime`) para propagar eventos entre todas as réplicas Node.js.

---

## 4. Workers em Processo e Fila Persistente

O hook [`src/instrumentation.ts`](../src/instrumentation.ts) inicializa os agendadores no runtime Node.js (desligável via `DISABLE_BACKGROUND_WORKERS=true`):

| Worker / Ticker | Intervalo | Controle / Lock | Responsabilidade |
| --- | --- | --- | --- |
| **Organizer IA** | `5 min` | Lock otimista em `clients.organizer_last_run` | Executa `/api/ai-organize` na janela horária de cada tenant |
| **Automation Ticker** | `60s` | `automationTicking` | Avança máquinas de estado em `automations` (`idle → scraping → campaigning → following → done`) |
| **Campaign Recovery** | Boot + `90s` | `acquireDistributedTickLock("campaigns:running")` | Retoma campanhas em andamento após restart ou janela horária |
| **Follow-up Campaigns** | `2 min` | `acquireDistributedTickLock("followup:auto_campaigns")` | Promove leads estagnados (`auto-promoter`) e processa cadências ativas |
| **Agent Follow-up Worker** | `2 min` | `AGENT_FOLLOWUP_WORKER_ENABLED=true` | Executa `runFollowUpWorker` via claims com lease no Postgres |
| **Appointments & Google Sync** | `60s` / `3 min` / `5 min` | `appointmentTicking` | Envia lembretes (`1m`), sincroniza Google Calendar (`3m`) e auto-promove Kanban (`5m`) |
| **Backup Worker** | `60s` | `BACKUP_WORKER_ENABLED=true` | Executa snapshots PostgreSQL agendados para o Google Drive |
| **Warmup Worker** | `60s` | `warmupTicking` | Orquestra ciclos de aquecimento de chips |
| **Proxy Watchdog** | `60 min` | `proxyWatchdogTicking` | Verifica saúde e rotaciona proxies atribuídos |
| **Preview Delivery Queue** | `1 min` | `previewQueueTicking` | Entrega cadenciada de prévias do método Mentor |
| **Log Retention** | `24h` | `__logRetentionLastRun` | Expurga `webhook_logs` com mais de 30 dias (preservando `ADMIN_AUDIT`) |
| **Site Studio / Autonomous Site** | Loop contínuo | `SITES_WORKER_ENABLED=true` / `AUTONOMOUS_SITE_WORKER_ENABLED=true` | Processam runs de criação de sites (podem rodar separados via `npm run sites:worker` e `npm run sites:autonomous-worker`) |

### Fila Persistente de Mensagens (`agent_job_queue`)

Quando `AGENT_ASYNC_QUEUE_ENABLED=true`, os webhooks enfileiram eventos em `public.agent_job_queue` ([`src/lib/agent/agent-job-queue.ts`](../src/lib/agent/agent-job-queue.ts)):
- Deduplicação idempotente por `(client_id, instance_name, message_id)`.
- Consumo seguro via RPC `claim_agent_jobs` (`FOR UPDATE SKIP LOCKED`) com lease configurável e backoff exponencial (`5s` até `300s`, movendo para `dead_letter` após esgotar `max_attempts`).
- Dreno manual ou por cron externo via `GET/POST /api/agent/queue-drain` (protegido por `X-Internal-Secret`, `CRON_SECRET` ou sessão Admin).
- Caso `REDIS_URL` esteja configurada, publica sinal de wakeup no canal `sdr:agent_job_queue:wakeup`; se a tabela ainda não existir no banco, degrada automaticamente para execução inline.
