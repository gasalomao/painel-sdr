/**
 * GET  /api/settings/lead-intelligence  → { model, models: [...] }
 *   Retorna o modelo configurado + lista real-time de modelos Gemini disponíveis.
 *
 * PATCH /api/settings/lead-intelligence  → { model } → salva
 *   Persiste o modelo escolhido em app_settings.lead_intelligence_model.
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { listAvailableOpenRouterModels, invalidateOpenRouterModelsCache } from "@/lib/openrouter-model-discovery";
import { formatModelRef } from "@/lib/ai-provider";
import { listAvailableGatewayModels } from "@/lib/gateway-model-discovery";
import { listAvailableNvidiaModels, invalidateNvidiaModelsCache } from "@/lib/nvidia-model-discovery";
import { parseGatewayEndpoints } from "@/lib/ai-keys";
import {
  AUTO_FREE_FAST_MODEL_REF,
  AUTO_FREE_MODEL_REF,
  isModelQuarantined,
} from "@/lib/ai-smart-free-router";

export const dynamic = "force-dynamic";

const KEY = "lead_intelligence_model";
// SEM DEFAULT hardcoded — se admin não escolheu modelo ainda, retorna vazio
// e a UI mostra que precisa escolher. Antes assumia gemini-2.5-flash, mas
// isso ficava preso na versão antiga quando o admin não trocava.
const DEFAULT_MODEL = "";

type ModelOpt = {
  id: string;
  rawId: string;
  name: string;
  description?: string;
  provider: "gemini" | "openrouter" | "gateway" | "combo" | "nvidia";
  supportsTools: boolean;
  supportsVision?: boolean;
  isFreeEndpoint?: boolean;
};

// Lista unificada NVIDIA + Auto Free + Gateway + OpenRouter + Gemini (mesma fonte e prioridades do /api/ai-models).
async function listAllModels(refresh = false): Promise<ModelOpt[]> {
  const { data: cfg } = await supabaseAdmin
    .from("ai_organizer_config")
    .select("api_key, openrouter_api_key, gateway_base_url, gateway_api_key, gateway_endpoints, nvidia_api_key")
    .eq("id", 1)
    .maybeSingle();

  const { getAiKeys, invalidateAiKeysCache } = await import("@/lib/ai-keys");
  if (refresh) {
    invalidateAiKeysCache();
    invalidateNvidiaModelsCache();
    invalidateOpenRouterModelsCache();
  }
  const aiKeys = await getAiKeys();
  const geminiKey = (cfg?.api_key && String(cfg.api_key).trim()) || aiKeys.gemini;
  const nvidiaKey = ((cfg as any)?.nvidia_api_key && String((cfg as any).nvidia_api_key).trim()) || aiKeys.nvidia;
  const openrouterKey = ((cfg as any)?.openrouter_api_key && String((cfg as any).openrouter_api_key).trim()) || aiKeys.openrouter;
  const gatewayConfigured = parseGatewayEndpoints(
    (cfg as any)?.gateway_endpoints,
    (cfg as any)?.gateway_base_url || null,
    (cfg as any)?.gateway_api_key || null,
  ).length > 0;

  const geminiP: Promise<ModelOpt[]> = (async () => {
    if (!geminiKey) return [];
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${geminiKey}`, {
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) return [];
      const j = await r.json();
      return (j.models || [])
        .filter((m: any) =>
          m.name?.includes("gemini") &&
          m.supportedGenerationMethods?.includes("generateContent"))
        .map((m: any) => {
          const rawId = m.name.replace("models/", "");
          return { id: rawId, rawId, name: m.displayName || m.name, description: m.description, provider: "gemini" as const, supportsTools: true, supportsVision: true };
        });
    } catch { return []; }
  })();

  const nvP: Promise<ModelOpt[]> = nvidiaKey
    ? listAvailableNvidiaModels(refresh).then((list) =>
        list
          .filter((m) => m.available !== false && !isModelQuarantined("nvidia", m.id))
          .map((m): ModelOpt => ({
            id: formatModelRef("nvidia", m.id),
            rawId: m.id,
            name: m.name,
            description: m.description,
            provider: "nvidia",
            supportsTools: m.supportsTools,
            supportsVision: Boolean(m.supportsVision),
            isFreeEndpoint: m.isFreeEndpoint,
          })),
      )
    : Promise.resolve([]);

  const orP: Promise<ModelOpt[]> = openrouterKey
    ? listAvailableOpenRouterModels(refresh).then((list) =>
        list
          .filter((m) => !isModelQuarantined("openrouter", m.id))
          .map((m): ModelOpt => ({
            id: formatModelRef("openrouter", m.id),
            rawId: m.id,
            name: m.name,
            description: m.description,
            provider: "openrouter",
            supportsTools: m.supportsTools,
            isFreeEndpoint: m.isFree,
          })),
      )
    : Promise.resolve([]);

  const gwP: Promise<ModelOpt[]> = gatewayConfigured
    ? listAvailableGatewayModels().then(list => {
        const multi = new Set(list.map((m) => m.endpointId)).size > 1;
        return list.map((m): ModelOpt => ({
          id: formatModelRef("gateway", m.id),
          rawId: m.id,
          name: m.name,
          description: [
            m.ownedBy ? `Conta/assinatura · ${m.ownedBy}` : "Conta/assinatura",
            multi && m.endpointLabel ? m.endpointLabel : null,
          ].filter(Boolean).join(" · "),
          provider: "gateway",
          supportsTools: m.supportsTools,
        }));
      })
    : Promise.resolve([]);

  const autoModels: ModelOpt[] = [
    {
      id: AUTO_FREE_MODEL_REF,
      rawId: AUTO_FREE_MODEL_REF,
      name: "🧠 Automático Inteligente (Melhor Free em Tempo Real)",
      description: "Escolhe em tempo real o melhor modelo gratuito (OpenRouter + NVIDIA + Gateway)",
      provider: "combo",
      supportsTools: true,
      supportsVision: true,
      isFreeEndpoint: true,
    },
    {
      id: AUTO_FREE_FAST_MODEL_REF,
      rawId: AUTO_FREE_FAST_MODEL_REF,
      name: "⚡ Automático Ultra-Rápido (Avaliadores & Resumos Free)",
      description: "Escolhe em tempo real o modelo gratuito instruct mais rápido sem thinking oculto",
      provider: "combo",
      supportsTools: true,
      supportsVision: true,
      isFreeEndpoint: true,
    },
  ];

  const [g, nv, o, gw] = await Promise.all([geminiP, nvP, orP, gwP]);
  return [...nv, ...autoModels, ...gw, ...o, ...g];
}

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireClientId(req);
    if (!ctx.ok) return ctx.response;
    if (!ctx.isAdmin) {
      return NextResponse.json(
        { success: false, error: "Apenas admin pode consultar configurações de IA." },
        { status: 403 }
      );
    }

    const searchParams = req.nextUrl?.searchParams ?? new URL(req.url).searchParams;
    const refresh =
      searchParams.get("refresh") === "1" || searchParams.get("refresh") === "true";

    const [{ data: cur }, models] = await Promise.all([
      supabaseAdmin.from("app_settings").select("value").eq("key", KEY).maybeSingle(),
      listAllModels(refresh),
    ]);
    return NextResponse.json({
      success: true,
      model: cur?.value || DEFAULT_MODEL,
      models,
    });
  } catch (e: unknown) {
    console.error("[settings/lead-intelligence/GET] Erro:", e instanceof Error ? e.message : e);
    return NextResponse.json({ success: false, error: "Falha ao carregar configurações de IA" }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const ctx = await requireClientId(req);
    if (!ctx.ok) return ctx.response;
    if (!ctx.isAdmin) {
      return NextResponse.json(
        { success: false, error: "Apenas admin pode alterar o modelo de IA." },
        { status: 403 }
      );
    }
    const body = await req.json().catch(() => ({}));
    const model = String(body.model || "").trim();
    if (!model) {
      return NextResponse.json({ success: false, error: "model vazio" }, { status: 400 });
    }
    const { error } = await supabaseAdmin
      .from("app_settings")
      .upsert({ key: KEY, value: model, updated_at: new Date().toISOString() }, { onConflict: "key" });
    if (error) throw error;
    return NextResponse.json({ success: true, model });
  } catch (e: unknown) {
    console.error("[settings/lead-intelligence/PATCH] Erro:", e instanceof Error ? e.message : e);
    return NextResponse.json({ success: false, error: "Falha ao salvar modelo de IA" }, { status: 500 });
  }
}
