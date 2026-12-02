# Painel SDR

[![CI](https://github.com/gasalomao/painel-sdr/actions/workflows/ci.yml/badge.svg)](https://github.com/gasalomao/painel-sdr/actions/workflows/ci.yml)
![Next.js](https://img.shields.io/badge/Next.js-16.4-black)
![React](https://img.shields.io/badge/React-19.2-149eca)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6)
![License](https://img.shields.io/badge/License-MIT-emerald)

Plataforma **SaaS multi-tenant** para captação de leads, atendimento autônomo com agentes de IA, inbox omnichannel (**WhatsApp** e **Instagram**), CRM Kanban e agendamento integrado ao Google Calendar.

---

## Visão Geral da Arquitetura

O Painel SDR isola cada empresa cliente (`clients.id`) na camada de aplicação e no PostgreSQL, separando claramente os módulos operacionais do cliente dos módulos administrativos da plataforma (definidos em [`src/lib/saas-policy.ts`](src/lib/saas-policy.ts)):

### Core SaaS (Multi-Tenant — liberado para clientes)

| Módulo | Rota | Descrição |
| --- | --- | --- |
| **Dashboard** | `/` | Métricas de atendimento, leads, reuniões e status operacional |
| **CRM & Leads** | `/leads` | Pipeline Kanban customizável por tenant, enriquecimento e perfil do lead |
| **Inbox Omnichannel** | `/chat` | Atendimento em tempo real (SSE) unificando WhatsApp e Instagram DM |
| **Calendário** | `/calendario` | Agendamentos, lembretes automáticos e sincronização com Google Calendar |
| **Agentes IA** | `/agente` | Configuração de prompts, estágios, base de conhecimento vetorial (RAG) e TTS |
| **Canais WhatsApp / IG** | `/whatsapp` | Conexão por QR Code ou API oficial (Evolution v2, Evolution GO, Cloud API, Instagram) |
| **Follow-up** | `/follow-up` | Cadências automáticas de reengajamento com controle em `/follow-up-control` |
| **Minha Conta** | `/conta` | Plano ativo, consumo mensal de tokens/USD, limites e troca de senha |

### Módulos Configuráveis por Plano (Restritos por padrão)

Liberados individualmente por tenant via `clients.features` no painel administrativo:

- `/captador` (`captador`) — Captação e importação de leads
- `/automacao` (`automacao`) — Orquestração automatizada (captura → disparo → follow-up)
- `/disparo` (`disparo`) — Campanhas de disparo em massa com controle de ritmo e A/B
- `/organizador` (`organizador`) — Organizador IA agendado do funil Kanban
- `/tokens` (`tokens`) — Ledger detalhado de consumo e custo por modelo/origem

### Módulos Admin-Only (Bloqueados para clientes comuns — fail-closed)

| Módulo | Rota | Descrição |
| --- | --- | --- |
| **Site Studio IA** | `/sites` | Geração, preview, build E2B e publicação em Cloudflare Workers Static Assets |
| **Prospecção de Sites** | `/prospeccao-sites` | Pipeline autônomo de criação de prévias e outreach comercial |
| **Aquecimento de Chips** | `/aquecer-chips` | Maturação anti-ban com FSM Meta-aware, grupos e workers dedicados |
| **Configurações Globais** | `/configuracoes` | Chaves de IA globais, combos/failover, servidores Evolution e pool de proxies |
| **Gestão SaaS & Backup** | `/admin/clientes`, `/admin/backup` | Gestão de tenants, planos/quotas, impersonation e backup PostgreSQL → Drive |

---

## Stack Tecnológica Real

- **Framework Web:** Next.js 16.4 (`App Router`), React 19.2, TypeScript 5, Tailwind CSS 4
- **Banco de Dados:** PostgreSQL / Supabase acessado exclusivamente via `service_role` no backend (BFFs), com **RLS estrito (`ENABLE` + `FORCE ROW LEVEL SECURITY`)** bloqueando `anon` e `authenticated`
- **Autenticação:** Custom auth em `clients` + `auth_sessions`, JWT HS256 (`jose`) em cookie `HttpOnly`, senhas em PBKDF2-SHA256 assíncrono (`100.000` iterações) e revogação estrita por sessão
- **Tempo Real:** Server-Sent Events (`/api/realtime/stream`) com hub multi-tenant in-memory e bridge **Redis Pub/Sub opcional** (degrada graciosamente com delta polling quando sem Redis)
- **Fila & Workers:** Fila persistente no Postgres (`agent_job_queue` com `FOR UPDATE SKIP LOCKED` + wakeup Redis opcional) e tickers em processo via `src/instrumentation.ts` (sem BullMQ)
- **Mensageria:** Evolution API v2 (Node.js/Baileys), Evolution GO (Go/whatsmeow), WhatsApp Cloud API (Meta) e Instagram API with Instagram Login (Graph API)
- **Áudio & Busca:** Transcrição local via `whisper.cpp` (fallback nuvem via Gemini/OpenRouter/Groq) e RAG vetorial com `pgvector` + HNSW

---

## Rodar do Zero (Local)

### 1. Pré-requisitos

- **Node.js 22 LTS** (recomendado — mesmo runtime do [`Dockerfile`](Dockerfile); `.node-version` e CI usam Node 20+)
- **npm 10+**
- Projeto **Supabase** (ou PostgreSQL 15+ com `pgvector` e `pg_trgm`)
- *(Opcional)* **Redis** para Pub/Sub entre réplicas e wakeup imediato de fila

### 2. Clonar e configurar variáveis de ambiente

```bash
git clone https://github.com/gasalomao/painel-sdr.git
cd painel-sdr
npm ci
cp .env.example .env.local
```

Preencha em `.env.local` ao menos as variáveis obrigatórias:
- `AUTH_SECRET` (gere com `openssl rand -hex 32`)
- `NEXT_PUBLIC_APP_URL` (ex: `http://localhost:3000`)
- `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` e `SUPABASE_SERVICE_ROLE_KEY`

### 3. Aplicar o schema e migrations no banco

1. Gere o bundle SQL consolidado (`src/lib/setup-sql.ts`):
   ```bash
   npm run sql:build
   ```
2. No **SQL Editor** do Supabase (ou via `psql`), execute:
   - [`migrations/SETUP_COMPLETO.sql`](migrations/SETUP_COMPLETO.sql)
   - Todas as migrations listadas em `APPENDED_MIGRATIONS` de [`scripts/build-setup-sql.mjs`](scripts/build-setup-sql.mjs), em ordem até a [`migrations/039_saas_security_and_bugfixes.sql`](migrations/039_saas_security_and_bugfixes.sql).

### 4. Criar o primeiro usuário Administrador

O sistema não usa variável estática `ADMIN_PASSWORD`. Gere um hash PBKDF2-SHA256 compatível com [`src/lib/auth.ts`](src/lib/auth.ts) e insira o admin inicial em `public.clients`:

```bash
node -e 'const c=require("crypto");const s=c.randomBytes(16);const h=c.pbkdf2Sync("TroqueEssaSenhaForte!",s,100000,64,"sha256");console.log(`pbkdf2$100000$${s.toString("hex")}$${h.toString("hex")}`);'
```

Execute no SQL Editor do Supabase (substituindo o e-mail e o hash gerado):

```sql
INSERT INTO public.clients (name, email, password_hash, is_admin, is_active)
VALUES (
  'Administrador',
  'admin@suaempresa.example.com',
  'pbkdf2$100000$<salt-hex>$<hash-hex>',
  true,
  true
);
```

### 5. Subir o servidor de desenvolvimento e validar

```bash
npm run dev
```

Acesse `http://localhost:3000/login` e autentique-se com o e-mail e senha criados.

Para validar os portões de qualidade localmente:

```bash
npx tsc --noEmit
npm run lint
npm test
npm run build
```

> Em ambientes Windows ou locais fora de UTC, execute `TZ=UTC npm test` (ou `$env:TZ="UTC"; npm test` no PowerShell) caso algum teste envolva formatação de datas.

---

## Scripts NPM Disponíveis

Todos os scripts definidos em [`package.json`](package.json):

| Script | Comando | Finalidade |
| --- | --- | --- |
| `dev` | `npm run dev` | Inicia o servidor Next.js em modo desenvolvimento (`--max-old-space-size=4096`) |
| `sql:build` | `npm run sql:build` | Gera `src/lib/setup-sql.ts` unindo `SETUP_COMPLETO.sql` + `APPENDED_MIGRATIONS` |
| `build` | `npm run build` | Executa `sql:build` seguido de `next build` |
| `start` | `npm start` | Inicia o build de produção com `next start` |
| `lint` | `npm run lint` | Executa ESLint em todo o projeto |
| `test` | `npm test` | Executa a suíte Vitest offline (incluindo testes SQL com PGlite) |
| `test:watch` | `npm run test:watch` | Executa Vitest em modo watch |
| `sites:worker` | `npm run sites:worker` | Roda o worker dedicado do Site Studio (`scripts/site-studio-worker.ts`) |
| `sites:autonomous-worker` | `npm run sites:autonomous-worker` | Roda o worker autônomo de prospecção de sites |
| `sites:test-preview` | `npm run sites:test-preview` | Testes Playwright do preview de sites |
| `sites:test-editor` | `npm run sites:test-editor` | Testes Playwright do editor do Site Studio |
| `sites:provision-template` | `npm run sites:provision-template` | Provisiona o template E2B para builds do Site Studio |
| `9router:export` | `npm run 9router:export` | Exporta pacote de deploy do 9Router para VPS |

---

## Documentação

Consulte o índice completo em [`docs/INDEX.md`](docs/INDEX.md) ou navegue diretamente pelos guias oficiais:

- [01 — Setup Local do Zero](docs/01-setup-local.md)
- [02 — Banco de Dados, Migrations e RLS](docs/02-banco-e-migrations.md)
- [03 — Arquitetura SaaS, Multi-Tenancy, SSE e Workers](docs/03-arquitetura-saas.md)
- [04 — Canais WhatsApp e Instagram (Webhooks e Tokens)](docs/04-canais-whatsapp-instagram.md)
- [05 — Agentes de IA, Roteamento, Quotas e Custos](docs/05-agentes-ia-e-custos.md)
- [06 — Deploy Docker, EasyPanel e Backup PostgreSQL](docs/06-deploy-docker-easypanel.md)
- [Política e Arquitetura de Segurança](SECURITY.md)
- [Guia de Contribuição](CONTRIBUTING.md)

---

## Licença

Distribuído sob a licença **MIT**. Consulte o arquivo [`LICENSE`](LICENSE) para detalhes.
