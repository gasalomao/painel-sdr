import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { checkTenantRateLimit, getTenantSaasLimits } from "@/lib/saas-limits";
import { indexKnowledgeDocument } from "@/lib/rag";
import { getAiKeys } from "@/lib/ai-keys";
import { invalidateAgentConfigCache } from "@/lib/agent-config-cache";
import { assertPublicHttpUrl } from "@/lib/safe-url";

export const dynamic = "force-dynamic";

function extractKnowledgeMediaUrls(content: string): string[] {
  const urls: string[] = [];
  const tagRegex = /\[(?:IMAGEM|IMAGE|MEDIA|FOTO)\s*:\s*([^\]]+)\]/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRegex.exec(content)) !== null) {
    const raw = (m[1] || "").trim();
    if (raw) urls.push(raw);
  }
  const mdImgRegex = /!\[[^\]]*\]\(([^)\s]+)\)/g;
  while ((m = mdImgRegex.exec(content)) !== null) {
    const raw = (m[1] || "").trim();
    if (raw) urls.push(raw);
  }
  return urls;
}

async function validateKnowledgeMediaUrls(content: string): Promise<string | null> {
  const urls = extractKnowledgeMediaUrls(content);
  for (const url of urls) {
    try {
      await assertPublicHttpUrl(url);
    } catch (e) {
      return e instanceof Error ? e.message : "URL de mídia na base de conhecimento não permitida.";
    }
  }
  return null;
}

export async function POST(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!auth.isAdmin) {
    const rl = checkTenantRateLimit(`kb_save:${auth.clientId}`, 15, 60_000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: `Muitas atualizações na base em sequência. Aguarde ${rl.retryAfterSec ?? 1}s.` },
        { status: 429 }
      );
    }
  }
  if (!supabaseAdmin) {
    return NextResponse.json({ success: false, error: "Banco de dados indisponível" }, { status: 500 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const { action, id, agent_id, title, content } = body;

    const parsedAgentId = Number(agent_id);
    const numAgentId = Number.isSafeInteger(parsedAgentId) && parsedAgentId > 0 ? parsedAgentId : 0;
    const titleToUse = String(title || "").trim() || "Catálogo de Produtos";
    const contentToUse = String(content || "").trim();

    if ((action === "create" || action === "update") && contentToUse) {
      const ssrfErr = await validateKnowledgeMediaUrls(contentToUse);
      if (ssrfErr) {
        return NextResponse.json({ success: false, error: ssrfErr }, { status: 400 });
      }
    }

    if (!auth.isAdmin && (action === "create" || action === "update")) {
      const limits = await getTenantSaasLimits(auth.clientId, false);
      if (contentToUse.length > limits.max_kb_chars) {
        return NextResponse.json(
          {
            success: false,
            error: `Documento excede o limite do seu plano (${contentToUse.length}/${limits.max_kb_chars} caracteres).`,
          },
          { status: 400 }
        );
      }
      if (action === "create" && limits.max_kb_docs !== null) {
        const { count } = await supabaseAdmin
          .from("agent_knowledge")
          .select("id", { count: "exact", head: true })
          .eq("client_id", auth.clientId);
        if ((count ?? 0) >= limits.max_kb_docs) {
          return NextResponse.json(
            {
              success: false,
              error: `Seu plano permite no máximo ${limits.max_kb_docs} documento(s) na base de conhecimento.`,
            },
            { status: 403 }
          );
        }
      }
    }

    if (action === "create") {
      if (!numAgentId) {
        return NextResponse.json({ success: false, error: "agent_id obrigatório e válido." }, { status: 400 });
      }
      if (!contentToUse) {
        return NextResponse.json({ success: false, error: "O conteúdo da base de conhecimento não pode estar vazio." }, { status: 400 });
      }

      // SECURITY (SEC-H4): o agente precisa pertencer estritamente ao tenant (bloqueia client_id NULL).
      const { data: agentRow } = await supabaseAdmin
        .from("agent_settings")
        .select("id, client_id, options")
        .eq("id", numAgentId)
        .maybeSingle();
      if (!agentRow || agentRow.client_id !== auth.clientId) {
        return NextResponse.json({ success: false, error: "Agente inválido para este tenant." }, { status: 403 });
      }

      const { data, error } = await supabaseAdmin
        .from("agent_knowledge")
        .insert({
          agent_id: numAgentId,
          client_id: auth.clientId,
          title: titleToUse,
          content: contentToUse,
        })
        .select("*")
        .single();

      if (error) {
        console.error("[KBSave] Error creating document:", error.message);
        return NextResponse.json({ success: false, error: error.message }, { status: 500 });
      }

      // Re-indexa no RAG vetorial (pgvector + HNSW) propagando chaves do agente
      const aiKeys = await getAiKeys().catch(() => null);
      const agentOpts = ((agentRow as { options?: Record<string, unknown> | null }).options || {}) as Record<string, unknown>;
      const geminiApiKey = (agentOpts.gemini_api_key as string | undefined) || aiKeys?.gemini || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
      const openrouterApiKey = (agentOpts.openrouter_api_key as string | undefined) || aiKeys?.openrouter || null;
      const nvidiaApiKey = (agentOpts.nvidia_api_key as string | undefined) || aiKeys?.nvidia || null;

      invalidateAgentConfigCache(numAgentId);
      let indexing: { ok: boolean; chunks: number; skipped?: boolean; error?: string } = { ok: true, chunks: 0 };
      try {
        const res = await indexKnowledgeDocument({
          knowledgeId: data.id,
          agentId: numAgentId,
          clientId: auth.clientId,
          title: titleToUse,
          content: contentToUse,
          apiKey: geminiApiKey,
          geminiApiKey,
          openrouterApiKey,
          nvidiaApiKey,
        });
        if (res && typeof res === "object") {
          indexing = { ok: Boolean(res.ok), chunks: res.chunks || 0, skipped: res.skipped, error: res.error };
        }
      } catch (idxErr: unknown) {
        indexing = { ok: false, chunks: 0, error: idxErr instanceof Error ? idxErr.message : String(idxErr) };
      }

      return NextResponse.json({
        success: true,
        data,
        indexing,
        ...(indexing.ok ? {} : { warning: indexing.error || "Falha ao indexar documento no RAG." }),
      });
    }

    if (action === "update") {
      if (!id || !contentToUse) {
        return NextResponse.json({ success: false, error: "ID e conteúdo são obrigatórios para edição." }, { status: 400 });
      }

      // SECURITY: update escopado no tenant do caller — sem isso, id de
      // outro tenant era editado E reescrito p/ client_id do atacante.
      const { data, error } = await supabaseAdmin
        .from("agent_knowledge")
        .update({
          title: titleToUse,
          content: contentToUse,
        })
        .eq("id", id)
        .eq("client_id", auth.clientId)
        .select("*")
        .single();

      if (error) {
        console.error("[KBSave] Error updating document:", error.message);
        return NextResponse.json({ success: false, error: error.message }, { status: 500 });
      }

      // Re-indexa no RAG vetorial com chaves do agente + globais
      const aiKeys = await getAiKeys().catch(() => null);
      let agentOpts: Record<string, unknown> = {};
      try {
        const agentRowRes = await supabaseAdmin
          .from("agent_settings")
          .select("options")
          .eq("id", data.agent_id)
          .eq("client_id", auth.clientId)
          .maybeSingle();
        if (agentRowRes?.data && typeof (agentRowRes.data as { options?: unknown }).options === "object") {
          agentOpts = ((agentRowRes.data as { options?: Record<string, unknown> | null }).options || {});
        }
      } catch {
        /* fallback chaves globais */
      }
      const geminiApiKey = (agentOpts.gemini_api_key as string | undefined) || aiKeys?.gemini || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
      const openrouterApiKey = (agentOpts.openrouter_api_key as string | undefined) || aiKeys?.openrouter || null;
      const nvidiaApiKey = (agentOpts.nvidia_api_key as string | undefined) || aiKeys?.nvidia || null;

      invalidateAgentConfigCache(data.agent_id);
      // Reindexa com o agent_id REAL da row (o do body poderia apontar pra
      // agente de outro tenant mesmo com o update escopado por client_id).
      let indexing: { ok: boolean; chunks: number; skipped?: boolean; error?: string } = { ok: true, chunks: 0 };
      try {
        const res = await indexKnowledgeDocument({
          knowledgeId: data.id,
          agentId: data.agent_id,
          clientId: auth.clientId,
          title: titleToUse,
          content: contentToUse,
          apiKey: geminiApiKey,
          geminiApiKey,
          openrouterApiKey,
          nvidiaApiKey,
        });
        if (res && typeof res === "object") {
          indexing = { ok: Boolean(res.ok), chunks: res.chunks || 0, skipped: res.skipped, error: res.error };
        }
      } catch (idxErr: unknown) {
        indexing = { ok: false, chunks: 0, error: idxErr instanceof Error ? idxErr.message : String(idxErr) };
      }

      return NextResponse.json({
        success: true,
        data,
        indexing,
        ...(indexing.ok ? {} : { warning: indexing.error || "Falha ao re-indexar documento no RAG." }),
      });
    }

    if (action === "delete") {
      if (!id) {
        return NextResponse.json({ success: false, error: "ID é obrigatório para exclusão." }, { status: 400 });
      }

      // SECURITY: delete escopado no tenant; chunks só são limpos se a row
      // era mesmo do caller (senão índice de outro tenant era apagado).
      const { data, error } = await supabaseAdmin
        .from("agent_knowledge")
        .delete()
        .eq("id", id)
        .eq("client_id", auth.clientId)
        .select("id, agent_id")
        .maybeSingle();
      if (error) {
        return NextResponse.json({ success: false, error: error.message }, { status: 500 });
      }
      if (!data) {
        return NextResponse.json({ success: false, error: "Documento não encontrado." }, { status: 404 });
      }

      invalidateAgentConfigCache((data as { agent_id?: number | null }).agent_id ?? null);
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ success: false, error: "Ação inválida" }, { status: 400 });
  } catch (err: any) {
    console.error("[KBSave] Handler error:", err?.message);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
