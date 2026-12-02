# Contribuindo para o Painel SDR

Obrigado por contribuir com o **Painel SDR**! Este guia reúne os requisitos de ambiente, regras obrigatórias de arquitetura multi-tenant e portões de qualidade antes de qualquer Pull Request.

---

## 1. Pré-requisitos

- **Node.js 22 LTS** recomendado (alinhado ao [`Dockerfile`](Dockerfile); o CI em [`.github/workflows/ci.yml`](.github/workflows/ci.yml) e `.node-version` utilizam Node 20+)
- **npm 10+**
- Projeto **Supabase** (ou PostgreSQL 15+ local) para execução em modo desenvolvimento (os testes automatizados com Vitest + PGlite rodam 100% offline)

Consulte o guia completo em [`docs/01-setup-local.md`](docs/01-setup-local.md) para subir o projeto do zero.

---

## 2. Regras Obrigatórias de Código (Multi-Tenant & Segurança)

Antes de alterar rotas, workers ou componentes, siga estritamente estes padrões:

1. **Autenticação e escopo por tenant em toda rota API privada:**
   - Utilize `requireClientId(req)` de [`src/lib/tenant.ts`](src/lib/tenant.ts) no início do handler.
   - Toda consulta ou mutação no Supabase (`supabaseAdmin`) deve filtrar por `.eq("client_id", ctx.clientId)` e, quando aplicável, validar ownership de recursos filhos (`agent_id`, `project_id`, `instance_name`).
2. **Feature gating e limites de plano:**
   - Rotas exclusivas de admin devem validar `ctx.isAdmin` (ou `isAdminRequest(req)`), lembrando que `isAdmin` é `false` durante impersonation.
   - Rotas de módulos restritos devem aplicar `requireFeatureAccess(ctx, "<feature>")` de [`src/lib/saas-limits.ts`](src/lib/saas-limits.ts), seguindo [`src/lib/saas-policy.ts`](src/lib/saas-policy.ts).
   - Criação de agentes/instâncias e chamadas de IA devem respeitar os limites e quotas mensais do tenant (`assertTenantCanCreateAgent`, `assertTenantCanCreateInstance`, `checkTenantAiQuota`).
3. **Nunca confie em `client_id` ou `model` vindos do cliente:**
   - Em webhooks, resolva `client_id` exclusivamente a partir de `channel_connections`.
   - Para resolução de modelo de IA, utilize `resolveModelForClient(clientId)` de [`src/lib/ai-default-model.ts`](src/lib/ai-default-model.ts); clientes comuns nunca escolhem modelo arbitrário.
4. **URLs externas e Webhooks:**
   - Qualquer fetch de URL fornecida externamente deve passar por [`src/lib/safe-url.ts`](src/lib/safe-url.ts) (`assertPublicHttpUrlResolved` / `fetchPublicHttpUrl`) para prevenir SSRF.
   - Novos endpoints públicos de webhook devem limitar o tamanho do payload (`readBoundedRawBody`) e validar assinatura/segredo em tempo constante (`safeSecretEqual` / `timingSafeEqual`).
5. **Alterações de Schema (Migrations):**
   - Toda nova tabela precisa de `client_id`, `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY` e policy exclusiva para `service_role` (revogando `PUBLIC`, `anon` e `authenticated`).
   - Se adicionar ou alterar uma migration incluída no setup consolidado, atualize `APPENDED_MIGRATIONS` (se aplicável) e regenere `src/lib/setup-sql.ts` com `npm run sql:build`.

---

## 3. Padrão de Commits

Utilizamos [Conventional Commits](https://www.conventionalcommits.org/):

```text
<tipo>(<escopo>): <descrição curta no imperativo>
```

Tipos aceitos: `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `chore`, `ci`.

Exemplos:
```text
feat(inbox): adiciona filtro por canal no sse stream
fix(tenant): valida ownership de instance_name no envio manual
docs(setup): atualiza passos de criação do admin inicial
```

---

## 4. Portões Obrigatórios Antes de Abrir PR

Execute **todos** os comandos abaixo após sua última edição:

```bash
npm run sql:build
npx tsc --noEmit
npm run lint
TZ=UTC npm test
npm run build
```

*(No PowerShell do Windows, defina `$env:TZ="UTC"; npm test` para o passo de testes.)*

---

## 5. Checklist Zero-Secrets Antes do `git push`

Como o repositório permanece **público no GitHub**, verifique sempre antes de commitar e enviar:

- [ ] Nenhum arquivo `.env`, `.env.local` ou dump `.sql` local foi adicionado ao staging (`git status`).
- [ ] Nenhuma chave de API real (Gemini, OpenRouter, NVIDIA, JWTs, tokens OAuth ou `service_role`) aparece no diff (`git diff --cached`).
- [ ] Nenhuma URL privada de produção, IP interno ou caminho local pessoal da máquina do desenvolvedor foi inserido em código, testes ou documentação.
- [ ] Todos os portões (`sql:build`, `tsc --noEmit`, `lint`, `TZ=UTC npm test`, `build`) passaram sem erros.
