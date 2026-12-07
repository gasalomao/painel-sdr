import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase_admin";
import { renderTemplate } from "@/lib/template-vars";
import { requireClientId } from "@/lib/tenant";
import { checkTenantRateLimit, requireFeatureAccess } from "@/lib/saas-limits";
import { guardTenantAiQuota } from "@/lib/ai-quota-guard";
import {
  getConversationHistory,
  personalizeFollowupWithAI,
} from "@/lib/followup-worker";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Preview: mostra EXATAMENTE o que a IA vai receber e o que ela geraria,
 * sem enviar nada. Útil pra garantir que o contexto está chegando.
 *
 * Body:
 *   - target_id?: string           (preview de um target já cadastrado)
 *   - remote_jid?: string          (ou preview direto por remoteJid)
 *   - step_index?: number          (override do passo; default = current_step)
 *   - force_ai?: boolean           (força rodar IA mesmo que ai_enabled=false)
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;
    const denied = requireFeatureAccess(auth, "followup");
    if (denied) return denied;
    if (!auth.isAdmin) {
      const rl = checkTenantRateLimit(`followup_preview:${auth.clientId}`, 15, 60_000);
      if (!rl.allowed) {
        return NextResponse.json(
          { success: false, error: `Muitas prévias em sequência. Aguarde ${rl.retryAfterSec ?? 1}s.` },
          { status: 429 },
        );
      }
      const quota = await guardTenantAiQuota(auth.clientId, false);
      if (!quota.allowed) {
        return NextResponse.json(
          { success: false, error: quota.reason || "Limite mensal de IA do plano atingido." },
          { status: 429 },
        );
      }
    }
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    const { target_id, remote_jid, step_index, force_ai } = body || {};

    const { data: camp } = await supabase
      .from("followup_campaigns")
      .select("*")
      .eq("id", id)
      .eq("client_id", auth.clientId)
      .maybeSingle();
    if (!camp) {
      return NextResponse.json({ success: false, error: "Campanha não encontrada" }, { status: 404 });
    }

    let target: any = null;
    if (target_id) {
      const { data } = await supabase
        .from("followup_targets")
        .select("*")
        .eq("id", target_id)
        .eq("followup_campaign_id", id)
        .eq("client_id", auth.clientId)
        .maybeSingle();
      target = data;
    } else if (remote_jid) {
      const { data: lead } = await supabase
        .from("leads_extraidos")
        .select("id, remoteJid, nome_negocio, ramo_negocio")
        .eq("remoteJid", remote_jid)
        .eq("client_id", auth.clientId)
        .maybeSingle();
      target = {
        remote_jid,
        nome_negocio: lead?.nome_negocio || null,
        ramo_negocio: lead?.ramo_negocio || null,
        current_step: 0,
      };
    }
    if (!target) {
      return NextResponse.json(
        { success: false, error: "Informe target_id ou remote_jid" },
        { status: 400 }
      );
    }

    const stepIdx = Number.isFinite(step_index) ? step_index : target.current_step || 0;
    const step = (camp.steps || [])[stepIdx];
    if (!step) {
      return NextResponse.json({
        success: true,
        preview: {
          target,
          step_index: stepIdx,
          step: null,
          rendered: null,
          history: await getConversationHistory(target.remote_jid, auth.clientId, 20),
          ai_used: false,
          ai_message: null,
          note: "Este target já esgotou todos os passos — nada seria enviado.",
        },
      });
    }

    const rendered = renderTemplate(step.template, {
      remoteJid: target.remote_jid,
      nome_negocio: target.nome_negocio,
      ramo_negocio: target.ramo_negocio,
    });

    const history = await getConversationHistory(target.remote_jid, auth.clientId, 20);

    let ai_message: string | null = null;
    let ai_error: string | null = null;
    const should_ai = force_ai === true || Boolean(camp.ai_enabled);

    if (should_ai) {
      const { getAiKeys } = await import("@/lib/ai-keys");
      const { resolveModel } = await import("@/lib/ai-default-model");
      const { providerOf } = await import("@/lib/ai-provider");
      const keys = await getAiKeys();
      const resolvedModel = (await resolveModel(camp.ai_model, auth.clientId)) || "gemini-2.5-flash";
      const provider = providerOf(resolvedModel);
      const hasProviderKey = Boolean(
        (provider === "gemini" && keys.gemini) ||
        (provider === "openrouter" && (keys.openrouter || keys.openrouterKeys?.length)) ||
        (provider === "nvidia" && (keys.nvidia || keys.nvidiaAccounts?.length)) ||
        (provider === "gateway" && (keys.gatewayBaseUrl || keys.gatewayEndpoints?.length)) ||
        keys.gemini ||
        keys.openrouter ||
        keys.nvidia ||
        keys.gatewayBaseUrl,
      );
      if (!hasProviderKey) {
        ai_error = "Nenhuma API key de IA configurada para este provedor.";
      } else {
        try {
          ai_message = await personalizeFollowupWithAI({
            baseMessage: rendered,
            customPrompt: camp.ai_prompt || "",
            model: resolvedModel,
            nome_empresa: target.nome_negocio || "",
            ramo: target.ramo_negocio || "",
            history,
            apiKey: keys.gemini || null,
            stepNumber: stepIdx + 1,
            campaignId: id,
            campaignName: camp.name,
            clientId: auth.clientId,
            remoteJid: target.remote_jid,
          });
        } catch (e: any) {
          ai_error = e?.message || String(e);
        }
      }
    }

    return NextResponse.json({
      success: true,
      preview: {
        target: {
          remote_jid: target.remote_jid,
          nome_negocio: target.nome_negocio,
          ramo_negocio: target.ramo_negocio,
          current_step: target.current_step,
        },
        step_index: stepIdx,
        step,
        rendered,
        history,
        history_msg_count: history.split("\n").filter(Boolean).length,
        ai_used: should_ai && !!ai_message,
        ai_error,
        ai_message,
        final_message: ai_message || rendered,
      },
    });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
