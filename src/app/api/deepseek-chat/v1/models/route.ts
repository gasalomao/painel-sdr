/**
 * Lista os modelos do "DeepSeek Chat" no formato OpenAI — isso é o que o
 * discovery do Gateway de Assinatura espera quando bate em `{baseUrl}/models`.
 * Como nosso proxy responde aqui, os modelos aparecem nos seletores
 * automaticamente sem mexer em mais nada.
 *
 * NÃO protegido por admin: o discovery server-side bate aqui via fetch, e a
 * lista de modelos NÃO contém segredo. O que é segredo (token) fica em disco.
 */

import { NextRequest, NextResponse } from "next/server";
import { DEEPSEEK_CHAT_MODELS } from "@/lib/deepseek-chat-client";
import { countActiveTokens } from "@/lib/deepseek-chat-manager";
import { isAdminRequest, verifySession } from "@/lib/auth";
import { hasInternalSecret } from "@/lib/internal-auth";
import { checkTenantRateLimit } from "@/lib/saas-limits";

export async function GET(req: NextRequest) {
  const internalOk = hasInternalSecret(req);
  const adminOk = internalOk ? false : await isAdminRequest(req);
  if (!internalOk && !adminOk) {
    const claims = await verifySession(req).catch(() => null);
    return NextResponse.json(
      { error: { message: claims ? "Acesso restrito ao administrador." : "Não autorizado." } },
      { status: claims ? 403 : 401 }
    );
  }

  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip")?.trim() ||
    "unknown";
  const rl = await checkTenantRateLimit(
    internalOk ? `ds_v1_models:internal:${ip}` : `ds_v1_models:${ip}`,
    120,
    60_000
  );
  if (!rl.allowed) {
    return NextResponse.json(
      { error: { message: "Limite de requisições excedido." } },
      { status: 429 }
    );
  }

  // Se não há token ativo, devolve lista vazia: assim o seletor não mostra um
  // grupo "DeepSeek Chat" sem nenhuma conta logada (UI mais limpa).
  if (countActiveTokens() === 0) {
    return NextResponse.json({ object: "list", data: [] });
  }
  return NextResponse.json({
    object: "list",
    data: DEEPSEEK_CHAT_MODELS.map((m) => ({
      id: m.id,
      object: "model",
      owned_by: "deepseek",
      description: m.description,
    })),
  });
}
