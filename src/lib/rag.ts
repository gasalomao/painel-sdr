/**
 * RAG (Retrieval-Augmented Generation) — busca vetorial na base de conhecimento.
 *
 * Fluxo:
 *   1. INDEXAÇÃO: chamada quando um doc é criado/editado em /agente.
 *      → chunk(doc) → embed(chunks) → upsert na agent_knowledge_chunks
 *   2. QUERY: chamada pelo agent/process quando IA aciona search_knowledge_base.
 *      → embed(query) → match_knowledge_chunks RPC → top-5 chunks relevantes
 *
 * Custos (gemini-embedding-001, $0.15 / 1M tokens):
 *   - Doc 50KB ≈ 12K tokens ≈ $0.0018 pra indexar 1x. Re-indexação só se
 *     content mudou (content_hash protege).
 *   - Query (~10 tokens) ≈ $0.0000015 por busca. Praticamente grátis.
 *
 * Por que NÃO usar OpenAI/Cohere/Voyage: a key Gemini já está configurada,
 * o app já é "Gemini-first". Adicionar outro provider seria 1 ponto de
 * falha + 1 secret a gerenciar pra benefício marginal de qualidade.
 */

import { supabaseAdmin } from "@/lib/supabase_admin";
import crypto from "crypto";

// ============================================================================
// CONFIG
// ============================================================================

const EMBEDDING_MODEL = "gemini-embedding-001"; // fallback se app_settings não tiver
const EMBEDDING_DIMS = 768; // FIXO — coluna vector(768) + índice HNSW + RPC dependem disso
const CHUNK_TARGET_TOKENS = 500; // sweet spot pra texto BR — ~2KB de chars
const CHUNK_OVERLAP_TOKENS = 50; // overlap pra não perder contexto na borda
const APPROX_CHARS_PER_TOKEN = 4; // estimativa conservadora pra PT-BR

const CHUNK_TARGET_CHARS = CHUNK_TARGET_TOKENS * APPROX_CHARS_PER_TOKEN; // 2000
const CHUNK_OVERLAP_CHARS = CHUNK_OVERLAP_TOKENS * APPROX_CHARS_PER_TOKEN; // 200

// ============================================================================
// CHUNKING — sentence-aware splitter
// ============================================================================

/**
 * Divide um texto em chunks de ~500 tokens preservando fronteiras de
 * sentenças/parágrafos quando possível. Faz overlap de ~50 tokens entre
 * chunks pra não cortar contexto em transições.
 *
 * Estratégia:
 *   1. **Chunks semânticos especiais pra catálogos**: detecta blocos iniciados
 *      por "### PRODUTO:" ou "---" (separador do construtor de catálogos) e
 *      PRESERVA cada produto como uma unidade atômica (não corta no meio).
 *      Sem isso, um produto "iPhone 15 128GB" podia ter o preço num chunk e o
 *      estoque noutro → IA achava preço mas não estoque (alucinação).
 *   2. Divide por parágrafos (\n\n)
 *   3. Agrupa parágrafos até chegar perto do target
 *   4. Se um parágrafo sozinho passa do target, divide por sentenças (. ! ?)
 *   5. Se ainda passa (linha de 5K chars), corta por chars com overlap
 */
export function chunkText(text: string): string[] {
  if (!text || !text.trim()) return [];
  const cleanText = text.trim();

  // Detecta catálogo de produtos (formato do ProductCatalogBuilder da UI):
  //   ### PRODUTO: iPhone 15
  //   - **Preço**: R$ 5000
  //   - **Estoque Disponível**: 5
  //   - **Especificações**: ...
  //   - **Foto Oficial**: [IMAGEM: ...]
  // Separados por "\n\n---\n\n" entre produtos.
  //
  // Cada produto vira seu próprio chunk (ou agrupados se muito curtos) — nunca
  // corta UM produto no meio (perderia a foto ou o preço). Isso garante que a
  // busca vetorial sempre retorne o produto COMPLETO.
  // DEVE vir antes do check de tamanho — catálogo pequeno ainda precisa respeitar
  // o limite de 4 produtos/chunk.
  if (/(?:^|\n)#{2,3}\s+PRODUTO:|^-{3,}$/m.test(cleanText)) {
    return chunkProductCatalog(cleanText);
  }

  // Caso simples: doc inteiro cabe em 1 chunk
  if (cleanText.length <= CHUNK_TARGET_CHARS) {
    return [cleanText];
  }

  const chunks: string[] = [];
  const rawParagraphs = cleanText.split(/\n\n+/).filter(Boolean);

  // Coesão semântica universal (FAQs, scripts de vendas, serviços, políticas, contratos):
  // Se um parágrafo for apenas um título/cabeçalho curto ("## Objeção X", "Pergunta: ..."),
  // cola-o ao parágrafo seguinte para nunca deixar o título órfão no fim do chunk anterior.
  const paragraphs: string[] = [];
  for (let i = 0; i < rawParagraphs.length; i++) {
    const p = rawParagraphs[i].trim();
    const isShortHeader =
      p.length <= 140 &&
      !p.includes("\n") &&
      (/^(?:#{1,4}\s+.+|(?:P|Pergunta|Q|D[úu]vida|Obje[çc][ãa]o|Etapa|Passo|T[óo]pico|Cl[áa]usula)\s*\d*[:.-].+)$/i.test(p) ||
        p.endsWith("?"));
    if (isShortHeader && i + 1 < rawParagraphs.length) {
      paragraphs.push(`${p}\n\n${rawParagraphs[i + 1].trim()}`);
      i++;
    } else {
      paragraphs.push(p);
    }
  }

  let current = "";
  for (const para of paragraphs) {
    // Parágrafo grande sozinho — explode por sentenças
    if (para.length > CHUNK_TARGET_CHARS) {
      if (current) {
        chunks.push(current.trim());
        current = "";
      }
      const sentenceChunks = splitBySentences(para);
      chunks.push(...sentenceChunks);
      continue;
    }

    // Cabe junto?
    if ((current + "\n\n" + para).length <= CHUNK_TARGET_CHARS) {
      current = current ? current + "\n\n" + para : para;
    } else {
      if (current) chunks.push(current.trim());
      current = para;
    }
  }
  if (current) chunks.push(current.trim());

  // Adiciona overlap entre chunks adjacentes (ajuda buscas que caem na borda)
  return addOverlap(chunks);
}

/**
 * Chunker ESPECIALIZADO em catálogos de produtos (formato da UI).
 * Cada "### PRODUTO: X" vira uma unidade que não pode ser cortada.
 * Agrupa produtos pequenos (≤ 600 chars) até 4 por chunk. Produtos grandes
 * (> 2000 chars) ficam sozinhos (mesmo que passem do target — preferimos
 * exceder o chunk a perder dados do produto).
 */
function chunkProductCatalog(text: string): string[] {
  // Split por separadores de produto: "### PRODUTO:" ou "\n---\n"
  // Mantém o separador no início de cada bloco.
  const blocks: string[] = [];
  const roughBlocks = text.split(/\n(?=#{2,3}\s+PRODUTO:)|\n-{3,}\n/);
  for (const rb of roughBlocks) {
    const trimmed = rb.trim();
    if (trimmed) blocks.push(trimmed);
  }
  if (blocks.length === 0) return [text];

  const chunks: string[] = [];
  let current = "";
  let itemsInCurrent = 0;

  for (const block of blocks) {
    const blockTooBig = block.length > CHUNK_TARGET_CHARS;
    const wouldOverflow = current && (current.length + block.length + 4) > CHUNK_TARGET_CHARS;
    const tooManyItems = itemsInCurrent >= 4;

    if (blockTooBig) {
      // Produto sozinho é maior que o chunk target — vai inteiro (não corta).
      if (current) {
        chunks.push(current.trim());
        current = "";
        itemsInCurrent = 0;
      }
      chunks.push(block);
      continue;
    }

    if (wouldOverflow || tooManyItems) {
      if (current) chunks.push(current.trim());
      current = block;
      itemsInCurrent = 1;
    } else {
      current = current ? `${current}\n\n---\n\n${block}` : block;
      itemsInCurrent++;
    }
  }
  if (current) chunks.push(current.trim());

  // SEM overlap em catálogo — overlap criaria duplicação de produto com
  // preços/estoque errados na fronteira.
  return chunks;
}

function splitBySentences(text: string): string[] {
  // Split por . ! ? mantendo o delimitador. Lista de preços tipo
  // "R$ 99\nR$ 199\n..." cai aqui também (split por \n se não tem pontuação).
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim());

  const chunks: string[] = [];
  let current = "";
  for (const sent of sentences) {
    // Sentença monstruosa — chars hard cut
    if (sent.length > CHUNK_TARGET_CHARS) {
      if (current) {
        chunks.push(current.trim());
        current = "";
      }
      chunks.push(...hardSplitByChars(sent));
      continue;
    }
    if ((current + " " + sent).length <= CHUNK_TARGET_CHARS) {
      current = current ? current + " " + sent : sent;
    } else {
      if (current) chunks.push(current.trim());
      current = sent;
    }
  }
  if (current) chunks.push(current.trim());
  return chunks;
}

function hardSplitByChars(text: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + CHUNK_TARGET_CHARS, text.length);
    chunks.push(text.slice(start, end));
    if (end >= text.length) break;
    start = end - CHUNK_OVERLAP_CHARS;
    if (start <= 0) start = end;
  }
  return chunks;
}

function addOverlap(chunks: string[]): string[] {
  if (chunks.length <= 1) return chunks;
  const result: string[] = [chunks[0]];
  for (let i = 1; i < chunks.length; i++) {
    const prev = chunks[i - 1];
    const overlapStart = Math.max(0, prev.length - CHUNK_OVERLAP_CHARS);
    const overlap = prev.slice(overlapStart);
    result.push(overlap + "\n\n" + chunks[i]);
  }
  return result;
}

// ============================================================================
// EMBEDDING — multi-provedor (Gemini OU OpenRouter), sempre 768 dims
// ============================================================================
//
// O modelo de embeddings é configurável em /configuracoes (app_settings
// `rag_embedding_model`). Pode ser Gemini (bare, ex "gemini-embedding-001") ou
// OpenRouter (ex "openrouter:openai/text-embedding-3-small"). A dimensão é
// SEMPRE forçada em 768 (coluna do banco): Gemini via outputDimensionality,
// OpenRouter via o parâmetro `dimensions`.
//
// ⚠ Embeddings de modelos diferentes NÃO são comparáveis — trocar o modelo
// exige RE-INDEXAR a base (botão em /configuracoes / endpoint reindex-kb).

let RAG_MODEL_CACHE: { ref: string; at: number } | null = null;

/** Lê o modelo de embeddings configurado (app_settings), com cache de 30s. */
export async function getRagEmbeddingRef(): Promise<string> {
  if (RAG_MODEL_CACHE && Date.now() - RAG_MODEL_CACHE.at < 30_000) return RAG_MODEL_CACHE.ref;
  let ref = EMBEDDING_MODEL;
  try {
    if (supabaseAdmin) {
      const { data } = await supabaseAdmin
        .from("app_settings").select("value").eq("key", "rag_embedding_model").maybeSingle();
      if (data?.value && String(data.value).trim()) ref = String(data.value).trim();
    }
  } catch { /* usa fallback */ }
  RAG_MODEL_CACHE = { ref, at: Date.now() };
  return ref;
}

export function invalidateRagEmbeddingCache() { RAG_MODEL_CACHE = null; }

interface EmbedBatchResult {
  vectors: number[][];
  promptTokens?: number;
  totalTokens?: number;
}

async function logEmbeddingUsage(params: {
  provider: string;
  model: string;
  inputTokens: number;
  totalTokens?: number;
  clientId?: string | null;
  durationMs?: number;
  kind: "rag_embed_batch" | "rag_embed_query";
}): Promise<void> {
  if (process.env.VITEST === "true" && !params.clientId) return;
  try {
    const { logTokenUsage } = await import("@/lib/token-usage");
    await logTokenUsage({
      source: "other",
      sourceLabel: params.kind,
      provider: params.provider,
      model: params.model,
      promptTokens: Math.max(0, Math.round(params.inputTokens)),
      completionTokens: 0,
      totalTokens: Math.max(0, Math.round(params.totalTokens ?? params.inputTokens)),
      clientId: params.clientId ?? undefined,
      metadata: {
        kind: params.kind,
        durationMs: params.durationMs,
      },
    });
  } catch {
    /* logging best-effort */
  }
}

/** Chamada de embeddings da NVIDIA NIM (OpenAI-compatible), forçando 768 dims. */
async function nvidiaEmbed(
  model: string,
  inputs: string[],
  apiKey: string,
  inputType: "passage" | "query" = "passage"
): Promise<EmbedBatchResult> {
  const res = await fetch("https://integrate.api.nvidia.com/v1/embeddings", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, input: inputs, dimensions: EMBEDDING_DIMS, input_type: inputType }),
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json?.error?.message || json?.error || `NVIDIA embeddings HTTP ${res.status}`;
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  const data: Array<{ index?: number; embedding?: unknown }> = Array.isArray(json?.data) ? json.data : [];
  data.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const vectors = data.map((d) => {
    const v = d.embedding;
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMS) {
      throw new Error(`Embedding NVIDIA com dim errada: esperado ${EMBEDDING_DIMS}, veio ${Array.isArray(v) ? v.length : "?"}. Escolha um modelo que suporte 768 dimensões.`);
    }
    return v as number[];
  });
  return {
    vectors,
    promptTokens: typeof json?.usage?.prompt_tokens === "number" ? json.usage.prompt_tokens : undefined,
    totalTokens: typeof json?.usage?.total_tokens === "number" ? json.usage.total_tokens : undefined,
  };
}

/** Chamada de embeddings do OpenRouter (OpenAI-compatible), forçando 768 dims. */
async function openRouterEmbed(model: string, inputs: string[], apiKey: string): Promise<EmbedBatchResult> {
  const res = await fetch("https://openrouter.ai/api/v1/embeddings", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, input: inputs, dimensions: EMBEDDING_DIMS }),
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json?.error?.message || json?.error || `OpenRouter embeddings HTTP ${res.status}`;
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  const data: Array<{ index?: number; embedding?: unknown }> = Array.isArray(json?.data) ? json.data : [];
  // Ordena por index pra garantir a MESMA ordem dos inputs.
  data.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const vectors = data.map((d) => {
    const v = d.embedding;
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMS) {
      throw new Error(`Embedding OpenRouter com dim errada: esperado ${EMBEDDING_DIMS}, veio ${Array.isArray(v) ? v.length : "?"}. Escolha um modelo que suporte 768 dimensões.`);
    }
    return v as number[];
  });
  return {
    vectors,
    promptTokens: typeof json?.usage?.prompt_tokens === "number" ? json.usage.prompt_tokens : undefined,
    totalTokens: typeof json?.usage?.total_tokens === "number" ? json.usage.total_tokens : undefined,
  };
}

export interface EmbedApiKeyOverrides {
  geminiApiKey?: string | null;
  openrouterApiKey?: string | null;
  nvidiaApiKey?: string | null;
  clientId?: string | null;
}

/**
 * Gera embeddings em batch. Roteia Gemini, OpenRouter ou NVIDIA conforme o modelo
 * configurado. Retorna vetores 768-dim na MESMA ORDEM dos textos.
 *
 * @param apiKey chave Gemini (fallback). Chaves por agente podem ser passadas em `opts`.
 */
export async function embedTexts(
  texts: string[],
  apiKey?: string | null,
  opts?: EmbedApiKeyOverrides,
): Promise<number[][]> {
  if (texts.length === 0) return [];

  const startedAt = Date.now();
  const { parseModelRef } = await import("@/lib/ai-provider");
  const { getAiKeys } = await import("@/lib/ai-keys");
  const ref = await getRagEmbeddingRef();
  const { provider, model } = parseModelRef(ref);
  const keys = await getAiKeys();
  const estTokens = (slice: string[]) =>
    Math.max(1, Math.ceil(slice.reduce((acc, s) => acc + s.length, 0) / APPROX_CHARS_PER_TOKEN));

  if (provider === "nvidia") {
    const nvKey = opts?.nvidiaApiKey || keys.nvidia;
    if (!nvKey) throw new Error("Modelo de embeddings é da NVIDIA mas a chave NVIDIA NIM não está configurada.");
    const BATCH = 50;
    const out: number[][] = [];
    let promptToks = 0;
    for (let i = 0; i < texts.length; i += BATCH) {
      const slice = texts.slice(i, i + BATCH);
      const res = await nvidiaEmbed(model, slice, nvKey);
      out.push(...res.vectors);
      promptToks += res.promptTokens ?? estTokens(slice);
    }
    void logEmbeddingUsage({
      provider: "nvidia",
      model,
      inputTokens: promptToks,
      clientId: opts?.clientId,
      durationMs: Date.now() - startedAt,
      kind: "rag_embed_batch",
    });
    return out;
  }

  if (provider === "openrouter") {
    const orKey = opts?.openrouterApiKey || keys.openrouter;
    if (!orKey) throw new Error("Modelo de embeddings é do OpenRouter mas a chave OpenRouter não está configurada.");
    const BATCH = 100;
    const out: number[][] = [];
    let promptToks = 0;
    for (let i = 0; i < texts.length; i += BATCH) {
      const slice = texts.slice(i, i + BATCH);
      const res = await openRouterEmbed(model, slice, orKey);
      out.push(...res.vectors);
      promptToks += res.promptTokens ?? estTokens(slice);
    }
    void logEmbeddingUsage({
      provider: "openrouter",
      model,
      inputTokens: promptToks,
      clientId: opts?.clientId,
      durationMs: Date.now() - startedAt,
      kind: "rag_embed_batch",
    });
    return out;
  }

  // Gemini
  const gKey = opts?.geminiApiKey || apiKey || keys.gemini;
  if (!gKey) throw new Error("apiKey Gemini vazia — configure em /configuracoes");
  const { GoogleGenerativeAI } = await import("@google/generative-ai");
  const genAI = new GoogleGenerativeAI(gKey);
  const gModel = genAI.getGenerativeModel({ model });

  const BATCH = 100;
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const slice = texts.slice(i, i + BATCH);
    const res = await gModel.batchEmbedContents({
      requests: slice.map((t) => ({
        content: { role: "user", parts: [{ text: t }] },
        taskType: "RETRIEVAL_DOCUMENT" as never,
        // Força 768 em modelos que suportam (ex: gemini-embedding-001). Modelos
        // fixos em 768 (text-embedding-004) ignoram.
        outputDimensionality: EMBEDDING_DIMS,
      })) as never,
    });
    for (const e of res.embeddings) {
      if (!e.values || e.values.length !== EMBEDDING_DIMS) {
        throw new Error(`Embedding com dim errada: esperado ${EMBEDDING_DIMS}, veio ${e.values?.length}`);
      }
      out.push(e.values);
    }
  }
  void logEmbeddingUsage({
    provider: "gemini",
    model,
    inputTokens: estTokens(texts),
    clientId: opts?.clientId,
    durationMs: Date.now() - startedAt,
    kind: "rag_embed_batch",
  });
  return out;
}

const RAG_QUERY_CACHE_TTL_MS = 5 * 60_000;
const RAG_QUERY_CACHE_MAX = 500;
const ragQueryCache = new Map<string, { vec: number[]; expiresAt: number }>();

export function clearRagQueryCache(): void {
  ragQueryCache.clear();
}

/**
 * Embedding de UMA query (mesmo modelo configurado da indexação).
 * Inclui cache em memória de 5 min em produção para perguntas repetidas.
 */
export async function embedQuery(
  text: string,
  apiKey?: string | null,
  opts?: { forceCacheInTests?: boolean } & EmbedApiKeyOverrides,
): Promise<number[]> {
  const { parseModelRef } = await import("@/lib/ai-provider");
  const { getAiKeys } = await import("@/lib/ai-keys");
  const ref = await getRagEmbeddingRef();
  const { provider, model } = parseModelRef(ref);
  const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  const cacheEnabled = !isTestEnv || opts?.forceCacheInTests === true;
  const cacheKey = `${ref}::${text.trim().toLowerCase()}`;

  if (cacheEnabled) {
    const cached = ragQueryCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.vec;
    }
  }

  const startedAt = Date.now();
  const keys = await getAiKeys();
  let vec: number[];
  let measuredTokens: number | undefined;

  if (provider === "nvidia") {
    const nvKey = opts?.nvidiaApiKey || keys.nvidia;
    if (!nvKey) throw new Error("Modelo de embeddings é da NVIDIA mas a chave NVIDIA NIM não está configurada.");
    const res = await nvidiaEmbed(model, [text], nvKey, "query");
    vec = res.vectors[0];
    measuredTokens = res.promptTokens;
  } else if (provider === "openrouter") {
    const orKey = opts?.openrouterApiKey || keys.openrouter;
    if (!orKey) throw new Error("Modelo de embeddings é do OpenRouter mas a chave OpenRouter não está configurada.");
    const res = await openRouterEmbed(model, [text], orKey);
    vec = res.vectors[0];
    measuredTokens = res.promptTokens;
  } else {
    const gKey = opts?.geminiApiKey || apiKey || keys.gemini;
    if (!gKey) throw new Error("apiKey Gemini vazia — configure em /configuracoes");
    const { GoogleGenerativeAI } = await import("@google/generative-ai");
    const genAI = new GoogleGenerativeAI(gKey);
    const gModel = genAI.getGenerativeModel({ model });
    const res = await gModel.embedContent({
      content: { role: "user", parts: [{ text }] },
      taskType: "RETRIEVAL_QUERY" as never,
      outputDimensionality: EMBEDDING_DIMS,
    } as never);
    vec = res.embedding.values;
  }

  if (!vec || vec.length !== EMBEDDING_DIMS) {
    throw new Error(`embedQuery: dimensão ${vec?.length} ≠ ${EMBEDDING_DIMS} (modelo "${model}"). Reindexe a base ou troque o modelo.`);
  }

  void logEmbeddingUsage({
    provider,
    model,
    inputTokens: measuredTokens ?? Math.max(1, Math.ceil(text.length / APPROX_CHARS_PER_TOKEN)),
    clientId: opts?.clientId,
    durationMs: Date.now() - startedAt,
    kind: "rag_embed_query",
  });

  if (cacheEnabled) {
    if (ragQueryCache.size >= RAG_QUERY_CACHE_MAX) {
      const oldestKey = ragQueryCache.keys().next().value;
      if (oldestKey) ragQueryCache.delete(oldestKey);
    }
    ragQueryCache.set(cacheKey, { vec, expiresAt: Date.now() + RAG_QUERY_CACHE_TTL_MS });
  }

  return vec;
}

// ============================================================================
// INDEXAÇÃO — orchestration
// ============================================================================

export interface IndexResult {
  ok: boolean;
  chunks: number;
  skipped?: boolean; // true se content_hash não mudou (no-op)
  error?: string;
}

/**
 * Indexa (ou re-indexa) UM documento da KB. Idempotente.
 *
 * Lógica:
 *   1. Calcula hash do content. Se TODOS os chunks existentes desse doc
 *      têm esse hash, é no-op (skip — content não mudou).
 *   2. Caso contrário: chunk → embed → DELETE chunks antigos → INSERT novos.
 *
 * Usado em:
 *   - POST /api/agents/.../knowledge (criar doc)
 *   - PUT /api/agents/.../knowledge/:id (editar doc)
 *   - Backfill script (indexa massa de docs existentes)
 */
export async function indexKnowledgeDocument(opts: {
  knowledgeId: string;
  agentId: number;
  clientId: string | null;
  title: string;
  content: string;
  apiKey?: string | null;
  geminiApiKey?: string | null;
  openrouterApiKey?: string | null;
  nvidiaApiKey?: string | null;
  /** Força re-indexação mesmo se o conteúdo não mudou (ex: trocou o modelo de embeddings). */
  force?: boolean;
}): Promise<IndexResult> {
  const { knowledgeId, agentId, clientId, title, content, apiKey, geminiApiKey, openrouterApiKey, nvidiaApiKey, force } = opts;
  if (!supabaseAdmin) return { ok: false, chunks: 0, error: "DB indisponível" };
  const embeddingModel = await getRagEmbeddingRef();

  // Texto pra indexar inclui o título — ajuda matches do tipo "qual é
  // o horário de funcionamento" achar o doc "Horário de Atendimento"
  // mesmo se o content não tem essa frase.
  const fullText = `${title}\n\n${content || ""}`.trim();
  if (!fullText || fullText === title) {
    // Doc vazio. Limpa chunks que possam existir e termina.
    await supabaseAdmin.from("agent_knowledge_chunks").delete().eq("knowledge_id", knowledgeId);
    return { ok: true, chunks: 0 };
  }

  const contentHash = crypto.createHash("sha256").update(fullText).digest("hex").slice(0, 16);

  // Skip se já indexado com mesmo hash E mesmo modelo de embeddings (senão
  // precisa re-embedar — vetores de modelos diferentes não são comparáveis).
  if (!force) {
    const existing = await supabaseAdmin
      .from("agent_knowledge_chunks")
      .select("id, content_hash, embedding_model")
      .eq("knowledge_id", knowledgeId)
      .limit(1);
    if (existing.data && existing.data.length > 0
        && existing.data[0].content_hash === contentHash
        && (existing.data[0] as any).embedding_model === embeddingModel) {
      return { ok: true, chunks: existing.data.length, skipped: true };
    }
  }

  try {
    const chunks = chunkText(fullText);
    if (chunks.length === 0) return { ok: true, chunks: 0 };

    const embeddings = await embedTexts(chunks, apiKey, {
      geminiApiKey,
      openrouterApiKey,
      nvidiaApiKey,
      clientId,
    });

    // Atômico: delete + insert numa transação? Supabase JS não dá transação
    // nativa, mas a janela de inconsistência é mínima e o pior caso é a IA
    // não achar nada por <100ms — aceitável.
    await supabaseAdmin.from("agent_knowledge_chunks").delete().eq("knowledge_id", knowledgeId);

    const rows = chunks.map((c, i) => ({
      knowledge_id: knowledgeId,
      agent_id: agentId,
      client_id: clientId,
      chunk_index: i,
      content: c,
      embedding: embeddings[i],
      token_count: Math.ceil(c.length / APPROX_CHARS_PER_TOKEN),
      content_hash: contentHash,
      embedding_model: embeddingModel,
    }));

    // Insert em batches de 50 (payload pode ficar grande com embeddings)
    for (let i = 0; i < rows.length; i += 50) {
      const slice = rows.slice(i, i + 50);
      const { error } = await supabaseAdmin.from("agent_knowledge_chunks").insert(slice);
      if (error) throw error;
    }

    return { ok: true, chunks: chunks.length };
  } catch (e: any) {
    console.error("[RAG] indexKnowledgeDocument falhou:", e.message);
    return { ok: false, chunks: 0, error: e.message };
  }
}

/**
 * Remove TODOS os chunks de um doc (chamado em DELETE da KB).
 * ON DELETE CASCADE da FK já faz isso automaticamente, mas explícito
 * é seguro caso a UI delete via path diferente.
 */
export async function deleteKnowledgeChunks(knowledgeId: string): Promise<void> {
  if (!supabaseAdmin) return;
  await supabaseAdmin.from("agent_knowledge_chunks").delete().eq("knowledge_id", knowledgeId);
}

// ============================================================================
// QUERY — busca semântica top-k
// ============================================================================

export interface RagMatch {
  knowledgeId: string;
  title: string;
  content: string;
  similarity: number;
}

const PT_STOPWORDS = new Set([
  "qual", "quais", "como", "onde", "quando", "porque", "por", "para", "pelo", "pela",
  "pelos", "pelas", "sobre", "esse", "essa", "isso", "este", "esta", "isto", "aquele",
  "aquela", "voces", "voce", "tem", "têm", "quero", "queria", "gostaria", "preciso",
  "saber", "pode", "poderia", "falar", "dizer", "funciona", "quanto", "custa", "valor",
  "mais", "menos", "muito", "muita", "todos", "todas", "tudo", "uma", "uns", "umas",
  "dos", "das", "nos", "nas", "com", "sem", "que", "nao", "não", "sim", "bom", "boa",
  "dia", "tarde", "noite", "ola", "olá", "fala", "ai", "aí", "me", "te", "se", "ele",
  "ela", "eles", "elas", "nós", "seu", "sua", "seus", "suas", "meu", "minha", "ter",
]);

/**
 * Extrai palavras-chave relevantes de uma query em PT-BR (removendo pontuação e stopwords).
 * Funciona para qualquer domínio (produtos, serviços, FAQs, políticas, scripts, contratos).
 */
export function extractRagKeywords(query: string): string[] {
  if (!query || !query.trim()) return [];
  const rawTokens = query
    .toLowerCase()
    .replace(/[%_,()[\]{}?!.;:"'`~^/\\|<>+=*]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 2);

  const filtered = rawTokens.filter((t) => {
    const norm = t.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    return !PT_STOPWORDS.has(t) && !PT_STOPWORDS.has(norm);
  });

  // Se todas as palavras eram stopwords (ex.: "como funciona?"), preserva os tokens originais > 2 chars
  return Array.from(new Set(filtered.length > 0 ? filtered : rawTokens)).slice(0, 6);
}

/**
 * Busca os top-k chunks mais relevantes pra `query` na KB do agente.
 *
 * Retorna chunks ordenados por similaridade desc. Se a busca vetorial falhar ou
 * não cobrir termos específicos da busca, faz fallback híbrido inteligente por
 * chunks (sem duplicar documentos já encontrados e sem despejar documentos
 * inteiros gigantes que inflariam os tokens).
 */
export async function searchKnowledge(opts: {
  query: string;
  agentId: number;
  clientId: string | null;
  apiKey: string;
  geminiApiKey?: string | null;
  openrouterApiKey?: string | null;
  nvidiaApiKey?: string | null;
  topK?: number;
  minSimilarity?: number;
}): Promise<RagMatch[]> {
  const { query, agentId, clientId, apiKey, geminiApiKey, openrouterApiKey, nvidiaApiKey, topK = 5, minSimilarity = 0.20 } = opts;
  if (!query || !query.trim()) return [];
  if (!supabaseAdmin) return [];

  const results: RagMatch[] = [];
  const seenChunkIds = new Set<string>();
  const seenDocIds = new Set<string>();
  const seenContentHashes = new Set<string>();

  const hashContent = (c: string) =>
    crypto.createHash("sha1").update((c || "").trim()).digest("hex").slice(0, 16);

  try {
    const qEmbed = await embedQuery(query.trim(), apiKey, {
      geminiApiKey,
      openrouterApiKey,
      nvidiaApiKey,
      clientId,
    });

    const { data, error } = await supabaseAdmin.rpc("match_knowledge_chunks", {
      query_embedding: qEmbed as any,
      p_agent_id: agentId,
      p_client_id: clientId,
      match_count: topK,
      min_similarity: minSimilarity,
    });

    if (!error && Array.isArray(data)) {
      for (const r of data) {
        const chunkId = String(r.id || "");
        const docId = String(r.knowledge_id || "");
        const contentStr = String(r.content || "");
        const cHash = hashContent(contentStr);
        if (chunkId && !seenChunkIds.has(chunkId) && !seenContentHashes.has(cHash)) {
          seenChunkIds.add(chunkId);
          if (docId) seenDocIds.add(docId);
          seenContentHashes.add(cHash);
          results.push({
            knowledgeId: docId,
            title: r.title,
            content: contentStr,
            similarity: Number(r.similarity),
          });
        }
      }
    }
  } catch (e: any) {
    console.warn("[RAG] Vector search failed, falling back to hybrid keyword search:", e.message);
  }

  // Hybrid Fallback Inteligente:
  // Só roda se:
  //   (a) a busca vetorial retornou 0 resultados (ex.: doc ainda não indexado ou provedor sem API de embeddings), OU
  //   (b) há palavras-chave específicas na query que NÃO apareceram em nenhum chunk retornado pelo vetor.
  // Isso evita a "bomba de tokens" onde o fallback injetava o documento bruto inteiro mesmo quando o vetor já tinha achado tudo.
  const keywords = extractRagKeywords(query);
  const combinedVectorText = results
    .map((r) => `${r.title || ""} ${r.content || ""}`.toLowerCase())
    .join(" ");
  const missingKeywords = keywords.filter((kw) => !combinedVectorText.includes(kw.toLowerCase()));

  const shouldRunFallback =
    keywords.length > 0 &&
    results.length < topK &&
    (results.length === 0 || missingKeywords.length > 0);

  if (shouldRunFallback) {
    try {
      const searchTerms = (missingKeywords.length > 0 ? missingKeywords : keywords).slice(0, 4);
      let q = supabaseAdmin
        .from("agent_knowledge")
        .select("id, title, content, client_id")
        .eq("agent_id", agentId);

      // SEC-H4: fallback textual respeita o tenant
      if (clientId) {
        q = q.or(`client_id.eq.${clientId},client_id.is.null`);
      }

      // Busca por qualquer um dos termos significativos no título ou conteúdo
      const orClauses = searchTerms
        .map((term) => `title.ilike.%${term}%,content.ilike.%${term}%`)
        .join(",");
      q = q.or(orClauses);

      const { data: kwMatches } = await q.limit(Math.max(3, topK - results.length));
      if (kwMatches) {
        for (const k of kwMatches) {
          if (results.length >= topK) break;
          const docId = String(k.id || "");
          const rawDocContent = String(k.content || "");
          if (!rawDocContent.trim()) continue;

          // Divide o documento em chunks semânticos (~500 tokens) em vez de despejar 50KB inteiros
          const docChunks = chunkText(rawDocContent);
          const scoredChunks = docChunks
            .map((chunk) => {
              const haystack = `${k.title || ""} ${chunk}`.toLowerCase();
              let score = 0;
              for (const kw of keywords) {
                if (haystack.includes(kw.toLowerCase())) score += 1;
              }
              return { chunk, score };
            })
            .filter((item) => item.score > 0 || (k.title && searchTerms.some((t) => k.title.toLowerCase().includes(t.toLowerCase()))))
            .sort((a, b) => b.score - a.score);

          // Se o documento já teve chunks retornados pelo vetor, só adiciona chunks NOVOS que cubram os missingKeywords
          const candidates = seenDocIds.has(docId)
            ? scoredChunks.filter((c) =>
                missingKeywords.some((mk) => c.chunk.toLowerCase().includes(mk.toLowerCase()))
              )
            : (scoredChunks.length > 0 ? scoredChunks : docChunks.slice(0, 1).map((chunk) => ({ chunk, score: 1 })));

          for (const cand of candidates) {
            if (results.length >= topK) break;
            const cHash = hashContent(cand.chunk);
            if (seenContentHashes.has(cHash)) continue;
            seenContentHashes.add(cHash);
            seenDocIds.add(docId);
            results.push({
              knowledgeId: docId,
              title: k.title,
              content: cand.chunk,
              similarity: Math.min(0.88, 0.65 + cand.score * 0.05),
            });
          }
        }
      }
    } catch (err: any) {
      console.warn("[RAG] Keyword fallback error:", err?.message);
    }
  }

  return results;
}
