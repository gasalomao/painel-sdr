# Documentação Oficial — Painel SDR

Bem-vindo à documentação técnica do **Painel SDR**. Todos os guias abaixo refletem diretamente a implementação atual do repositório.

## Guias Principais

| Documento | Conteúdo |
| --- | --- |
| [01 — Setup Local do Zero](01-setup-local.md) | Requisitos (Node 22), `.env.local`, criação do Admin inicial, Redis opcional, dev server e suíte de testes |
| [02 — Banco de Dados, Migrations e RLS](02-banco-e-migrations.md) | `SETUP_COMPLETO.sql`, ordem das `APPENDED_MIGRATIONS` (até `039`), `sql:build`, RLS server-only e PGlite |
| [03 — Arquitetura SaaS, Multi-Tenancy, SSE e Workers](03-arquitetura-saas.md) | `saas-policy.ts`, Admin vs Cliente, `/conta` vs `/configuracoes`, SSE + Redis Pub/Sub e workers |
| [04 — Canais WhatsApp e Instagram](04-canais-whatsapp-instagram.md) | Evolution v2, Evolution GO (`evo_go_token`), WhatsApp Cloud API, Instagram Graph API (HMAC e Comment-to-DM) e webhooks |
| [05 — Agentes de IA, Roteamento, Quotas e Custos](05-agentes-ia-e-custos.md) | Provedores de IA, `resolveModelForClient`, quotas por tenant, `/api/tokens`, `lead-intelligence` e proteção de prompts |
| [06 — Deploy Docker, EasyPanel e Backup](06-deploy-docker-easypanel.md) | `Dockerfile` standalone, `docker-compose.yml`, variáveis de produção, `/api/health`, backup PG 17 → Google Drive e checklist go-live |

## Documentos na Raiz

- [README](../README.md) — Visão geral do produto, stack real e comandos rápidos
- [SECURITY](../SECURITY.md) — Modelo de segurança, criptografia, RLS, webhooks e rotação de segredos
- [CONTRIBUTING](../CONTRIBUTING.md) — Padrões de código multi-tenant, portões de CI e checklist anti-vazamento
- [.env.example](../.env.example) — Inventário completo de variáveis de ambiente agrupadas e documentadas
