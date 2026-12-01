/**
 * POST /api/agent/reindex-kb
 *
 * Re-indexa TODA a base de conhecimento com o modelo de embeddings ATUAL
 * (app_settings.rag_embedding_model). Necessário sempre que o modelo de
 * embeddings é trocado — vetores de modelos diferentes não são comparáveis.
 *
 * Apenas admin. Best-effort, processa em blocos. Retorna contagem.
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { indexKnowledgeDocument, getRagEmbeddingRef } from "@/lib/rag";
import { getAiKeys } from "@/lib/ai-keys";
import { invalidateAgentConfigCache } from "@/lib/agent-config-cache";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireClientId(req);
    if (!ctx.ok) return ctx.response;
    if (!ctx.isAdmin) {
      return NextResponse.json({ success: false, error: "Apenas admin pode re-indexar a base." }, { status: 403 });
    }

    const model = await getRagEmbeddingRef();
    const keys = await getAiKeys();

    const { data: docs, error } = await supabaseAdmin
      .from("agent_knowledge")
      .select("id, agent_id, client_id, title, content");
    if (error) throw error;

    const all = (docs || []) as Array<{
      id: string;
      agent_id: number;
      client_id: string | null;
      title: string | null;
      content: string | null;
    }>;
    const agentIds = Array.from(new Set(all.map((d) => Number(d.agent_id)).filter((n) => Number.isFinite(n) && n > 0)));
    const agentOptionsById = new Map<number, Record<string, unknown>>();
    if (agentIds.length > 0) {
      const { data: agentRows } = await supabaseAdmin
        .from("agent_settings")
        .select("id, options")
        .in("id", agentIds);
      for (const a of (agentRows || []) as Array<{ id: number; options?: Record<string, unknown> | null }>) {
        if (a?.options && typeof a.options === "object") {
          agentOptionsById.set(Number(a.id), a.options);
        }
      }
    }

    let ok = 0, failed = 0, totalChunks = 0;
    const errors: { id: string; error: string }[] = [];

    // Blocos de 3 docs em paralelo — equilíbrio entre velocidade e quota.
    const CHUNK = 3;
    for (let i = 0; i < all.length; i += CHUNK) {
      const batch = all.slice(i, i + CHUNK);
      const results = await Promise.allSettled(
        batch.map((d) => {
          const agentOpts = agentOptionsById.get(Number(d.agent_id)) || {};
          const geminiApiKey = (agentOpts.gemini_api_key as string | undefined) || keys.gemini || null;
          const openrouterApiKey = (agentOpts.openrouter_api_key as string | undefined) || keys.openrouter || null;
          const nvidiaApiKey = (agentOpts.nvidia_api_key as string | undefined) || keys.nvidia || null;
          return indexKnowledgeDocument({
            knowledgeId: d.id,
            agentId: d.agent_id,
            clientId: d.client_id || null,
            title: d.title || "",
            content: d.content || "",
            apiKey: geminiApiKey,
            geminiApiKey,
            openrouterApiKey,
            nvidiaApiKey,
            force: true,
          });
        })
      );
      results.forEach((r, idx) => {
        if (r.status === "fulfilled" && r.value.ok) { ok++; totalChunks += r.value.chunks; }
        else { failed++; errors.push({ id: batch[idx].id, error: r.status === "fulfilled" ? (r.value.error || "?") : String(r.reason).slice(0, 200) }); }
      });
    }

    invalidateAgentConfigCache();
    return NextResponse.json({ success: true, model, total: all.length, reindexed: ok, failed, chunks: totalChunks, errors: errors.slice(0, 10) });
  } catch (e: any) {
    return NextResponse.json({ success: false, error: e?.message || String(e) }, { status: 500 });
  }
}
