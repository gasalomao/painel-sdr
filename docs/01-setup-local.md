# 01 — Setup Local do Zero

Este guia cobre o passo a passo completo para rodar o **Painel SDR** localmente, configurar o banco Supabase/PostgreSQL, criar o primeiro usuário Administrador e validar os testes.

---

## 1. Pré-requisitos

- **Node.js 22 LTS** (recomendado — alinhado ao [`Dockerfile`](../Dockerfile); o CI em [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) e `.node-version` utilizam Node 20+)
- **npm 10+**
- Projeto **Supabase** (Cloud ou self-hosted) com PostgreSQL 15+ e extensões `pgvector` e `pg_trgm`
- *(Opcional)* **Redis** local ou containerizado (sem Redis, o sistema funciona normalmente usando hub SSE in-memory + delta polling)
- *(Opcional)* **PostgreSQL 17 Client** (`pg_dump`, `pg_dumpall`, `pg_restore`, `psql`) caso deseje testar backups locais

---

## 2. Instalação de Dependências e `.env.local`

```bash
git clone https://github.com/gasalomao/painel-sdr.git
cd painel-sdr
npm ci
cp .env.example .env.local
```

Edite `.env.local` e preencha no mínimo as variáveis essenciais:

```dotenv
AUTH_SECRET=<gere-com-openssl-rand-hex-32>
INTERNAL_SECRET=<gere-outro-hex-32-ou-deixe-igual-ao-auth-secret-em-dev>
NEXT_PUBLIC_APP_URL=http://localhost:3000

NEXT_PUBLIC_SUPABASE_URL=https://seu-projeto.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=sua-chave-anon
SUPABASE_SERVICE_ROLE_KEY=sua-chave-service-role
```

Gere `AUTH_SECRET` de forma segura:

```bash
openssl rand -hex 32
```

*(No Windows PowerShell sem `openssl`, use: `node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))'`)*

---

## 3. Aplicar Schema e Migrations no Supabase

1. Gere o SQL embarcado para o painel (`src/lib/setup-sql.ts`):
   ```bash
   npm run sql:build
   ```
2. No **SQL Editor** do Supabase (ou via `psql`), aplique:
   - Primeiro [`migrations/SETUP_COMPLETO.sql`](../migrations/SETUP_COMPLETO.sql)
   - Em seguida, todas as migrations incrementais listadas em `APPENDED_MIGRATIONS` dentro de [`scripts/build-setup-sql.mjs`](../scripts/build-setup-sql.mjs), em ordem até a `039_saas_security_and_bugfixes.sql`.

Veja detalhes completos de schema e RLS em [02 — Banco de Dados, Migrations e RLS](02-banco-e-migrations.md).

---

## 4. Criar o Primeiro Usuário Administrador

O sistema autentica usuários diretamente na tabela `public.clients` com hash **PBKDF2-SHA256** (`100.000` iterações, salt de 16 bytes, chave de 64 bytes). Não existe `ADMIN_PASSWORD` mágico em runtime.

### Passo A: Gerar o `password_hash` no terminal

```bash
node -e 'const c=require("crypto");const s=c.randomBytes(16);const h=c.pbkdf2Sync("SuaSenhaForteAqui!",s,100000,64,"sha256");console.log(`pbkdf2$100000$${s.toString("hex")}$${h.toString("hex")}`);'
```

### Passo B: Inserir o usuário na tabela `public.clients`

Execute no SQL Editor do Supabase:

```sql
INSERT INTO public.clients (name, email, password_hash, is_admin, is_active)
VALUES (
  'Administrador',
  'admin@suaempresa.example.com',
  'pbkdf2$100000$<salt-hex-gerado>$<hash-hex-gerado>',
  true,
  true
)
ON CONFLICT (email) DO UPDATE
SET password_hash = EXCLUDED.password_hash,
    is_admin = true,
    is_active = true;
```

> **Nota:** a migration `001_multi_tenant.sql` / `SETUP_COMPLETO.sql` cria o tenant padrão `00000000-0000-0000-0000-000000000001` (`default@local`) sem senha e com `is_admin = false` para agrupar registros legados. Mantenha-o intacto e faça login com o admin recém-criado.

---

## 5. Subir em Desenvolvimento

```bash
npm run dev
```

Acesse `http://localhost:3000/login`. Após autenticar:
- Cadastre suas chaves de IA (Gemini, OpenRouter, NVIDIA NIM ou Gateway) em `/configuracoes`.
- Crie novos tenants clientes em `/admin/clientes` (o sistema semeia automaticamente as colunas padrão do Kanban, um Agente Principal e os limites do plano selecionado).
- Consulte a saúde operacional do ambiente em `/configuracoes` (painel conectado ao `GET /api/system/health`).

### Redis Opcional em Local

Se quiser testar SSE multi-instância ou wakeup imediato da fila `agent_job_queue` localmente:

```bash
docker run -d --name painel-redis -p 6379:6379 redis:7-alpine
```

E adicione ao `.env.local`:

```dotenv
REDIS_URL=redis://127.0.0.1:6379
```

---

## 6. Testes e Verificação Local

Os testes unitários e de banco (usando **PGlite** em memória) rodam 100% offline, sem consumir chaves de IA ou acessar Supabase externo:

```bash
npx tsc --noEmit
npm run lint
TZ=UTC npm test
npm run build
```

> No PowerShell do Windows:
> ```powershell
> $env:TZ="UTC"; npm test
> ```

Testes marcados com sufixos `.live.test.ts` ou `.e2e.test.ts` se autopulam por padrão e só executam quando você define explicitamente variáveis de opt-in como `LIVE_E2E=1` ou `RUN_LIVE_TESTS=1`.
