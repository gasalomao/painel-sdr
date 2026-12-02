# 05 — Agentes de IA, Roteamento, Quotas e Custos

Este documento detalha a camada unificada de provedores de IA, as regras de seleção de modelo por tenant, o controle de quotas/custos e o pipeline de enriquecimento de leads.

---

## 1. Provedores e Formato `modelRef`

[`src/lib/ai-provider.ts`](../src/lib/ai-provider.ts) abstrai múltiplos provedores através do prefixo do `modelRef`:

| Prefixo | Provedor | Origem das Credenciais |
| --- | --- | --- |
| `gemini:<modelo>` (ou sem prefixo) | Google Gemini API | `ai_organizer_config.api_key` ou `GEMINI_API_KEY` |
| `openrouter:<org/modelo>` | OpenRouter (multi-key failover) | `ai_organizer_config.openrouter_keys` / `openrouter_api_key` ou `OPENROUTER_API_KEY` |
| `nvidia:<org/modelo>` | NVIDIA NIM (`integrate.api.nvidia.com/v1`) | `ai_organizer_config.nvidia_accounts` / `nvidia_api_key` ou `NVIDIA_API_KEY` |
| `gateway:<modelo>` | Gateway de Assinatura (OpenAI-compatible proxy, ex: CLIProxyAPI) | `ai_organizer_config.gateway_endpoints` / `gateway_base_url` |
| `combo:<id>` | Combo / Fila ordenada com fallback automático | `ai_organizer_config.ai_combos` |
| `autofree:<perfil>` | Smart Free Router (`ai-smart-free-router.ts`) | Ranqueamento automático com quarentena de modelos falhos |

Toda chamada passa por `withAiTimeout` (padrão `AI_CALL_TIMEOUT_MS=45000`), evitando que um provedor travado bloqueie webhooks ou workers. Quando uma conta retorna `429`/quota ou `401/403`, o roteador executa failover entre múltiplas contas/chaves cadastradas.

---

## 2. Hierarquia de Modelo no SaaS

Definida em [`src/lib/ai-default-model.ts`](../src/lib/ai-default-model.ts):

1. **`clients[clientId].default_ai_model`** — override definido pelo Admin em `/admin/clientes` para um tenant específico.
2. **`ai_organizer_config.model`** — padrão global configurado pelo Admin em `/configuracoes`.
3. **`null`** — se nenhum modelo estiver configurado, o sistema não inventa fallback oculto.

> **Regra SaaS:** clientes comuns **nunca** escolhem ou sobrescrevem o modelo nas requisições (`resolveModelForClient(clientId)` ignora parâmetros arbitrários de modelo vindos do client).

---

## 3. Planos, Limites e Quotas por Tenant

Os presets de planos ficam em [`src/lib/saas-policy.ts`](../src/lib/saas-policy.ts) e o enforcement server-side em [`src/lib/saas-limits.ts`](../src/lib/saas-limits.ts) (armazenados por tenant em `app_settings` sob a chave `saas_limits:<clientId>`):

| Plano | Instâncias | Agentes | Docs KB (chars) | Prompt Máx. | Output Máx. | Upload | Tokens/mês | USD/mês |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `starter` | `1` | `2` | `15` (`15.000`) | `12.000` | `1.024` | `15 MB` | `500.000` | `$5` |
| `pro` | `3` | `5` | `40` (`25.000`) | `16.000` | `1.536` | `30 MB` | `2.000.000` | `$20` |
| `enterprise` | `10` | `15` | `100` (`40.000`) | `24.000` | `2.048` | `60 MB` | `8.000.000` | `$80` |
| `unlimited` | Ilimitado | Ilimitado | Ilimitado (`100.000`) | `100.000` | `8.192` | `100 MB` | Ilimitado | Ilimitado |

Tenants legados sem registro explícito recebem `DEFAULT_LEGACY_TENANT_LIMITS` (`pro` com `30` docs KB, `1.500.000` tokens/mês e `$15`/mês).

- `checkTenantAiQuota(clientId, isAdmin)` consulta `getTenantMonthlyAiUsage(clientId)`, que usa preferencialmente a RPC `get_tenant_monthly_ai_usage_summary` (Migration `038`) agregando `ai_token_usage` direto no Postgres.
- Se a cota mensal de tokens ou USD for atingida, webhooks e automações do tenant interrompem novas chamadas pagas de IA (Administradores têm bypass).
- `assertTenantCanCreateInstance` e `assertTenantCanCreateAgent` bloqueiam criação acima do limite do plano com HTTP `403`.

---

## 4. Ledger de Tokens e Custos (`/api/tokens`)

Toda chamada de IA registra uso em `public.ai_token_usage` com `client_id`, `source` (`agent`, `disparo`, `followup`, `organizer`, `other`), `model`, `prompt_tokens`, `completion_tokens`, `total_tokens` e `cost_usd`.

- O endpoint [`GET /api/tokens`](../src/app/api/tokens/route.ts) exige a feature `tokens` (`requireFeatureAccess(ctx, "tokens")`), isola resultados por `client_id` para clientes e exibe visão global apenas para Admin real.
- Os custos em USD e BRL são recalculados na leitura usando preços online cacheados e taxa de câmbio atualizada ([`src/lib/pricing.ts`](../src/lib/pricing.ts)).
- Clientes também podem acompanhar seu resumo mensal em `/conta` via `GET /api/auth/session?summary=1` ou `GET /api/account/usage`.

---

## 5. Base de Conhecimento (RAG), Áudio e Enriquecimento

- **RAG Vetorial (`pgvector` + HNSW):** documentos salvos via `/api/agent/knowledge/save` são fatiados e indexados em `agent_knowledge_chunks`. A busca semântica usa a RPC `match_knowledge_chunks(query_embedding, p_agent_id, p_client_id, ...)` que exige `p_client_id` obrigatório e valida que tanto o chunk quanto o documento pai pertencem ao mesmo tenant.
- **Áudio Entrada (Whisper):** [`src/lib/whisper-manager.ts`](../src/lib/whisper-manager.ts) executa `whisper.cpp` localmente em CPU sem custo de API; caso desativado (`WHISPER_DISABLED=1`) ou falhe, faz fallback para transcrição em nuvem.
- **Áudio Saída (TTS Mirror):** [`src/lib/agent/tts-mirror.ts`](../src/lib/agent/tts-mirror.ts) pode responder em áudio PTT (`audio/ogg; codecs=opus`) via OpenAI TTS (`OPENAI_API_KEY`) quando habilitado nas opções do agente, com teto diário (`DEFAULT_TTS_DAILY_CAP = 30`).
- **Lead Intelligence ([`src/lib/lead-intelligence.ts`](../src/lib/lead-intelligence.ts)):** enriquece leads em camadas (fetch HTTP direto com extração JSON-LD, Jina Reader `r.jina.ai`, buscas via `TAVILY_API_KEY` / `BRAVE_SEARCH_API_KEY` e fallback opcional `FIRECRAWL_API_KEY`) com cache de 30 dias em `leads_extraidos.intelligence`.
- **Segurança em Prompts e URLs:** todo conteúdo externo passa por `sanitizePromptSignal` antes de entrar no prompt do briefing e todas as URLs são validadas contra SSRF (`isPrivateOrLocalUrl` / `safe-url.ts`).
