"use client";

/**
 * Hook React pra carregar a lista de modelos Gemini EM TEMPO REAL via /api/ai-models.
 *
 * Decisão de design: NÃO ter lista hardcoded em lugar nenhum. Quando a Google
 * lança um modelo novo (ex: gemini-3-flash) ele aparece automaticamente sem
 * deploy. O default exibido é sempre o primeiro da lista vinda da API.
 *
 * Uso:
 *   const { models, loading, error } = useAiModels();
 *   <select value={...} onChange={...}>
 *     {models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
 *   </select>
 */

import { useCallback, useEffect, useState } from "react";

export type AiModel = {
  id: string;            // valor salvo (ex: "gemini-2.5-flash", "openrouter:...", "gateway:gpt-5", "nvidia:...")
  rawId?: string;        // id puro do provedor (exibição)
  name: string;
  description?: string;
  provider?: "gemini" | "openrouter" | "gateway" | "combo" | "nvidia";
  supportsTools?: boolean;
  supportsVision?: boolean;
  isFreeEndpoint?: boolean;
};

let CACHE: { models: AiModel[]; at: number } | null = null;
const TTL = 2 * 60 * 1000; // 2 min (permite refletir rotações mais rápido sem sobrecarregar)

export function resetAiModelsCacheForTests() {
  CACHE = null;
}

export function useAiModels(opts?: { enabled?: boolean }) {
  const enabled = opts?.enabled ?? true;
  const [models, setModels] = useState<AiModel[]>(CACHE?.models || []);
  const [loading, setLoading] = useState(enabled && !CACHE);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await fetch("/api/ai-models?refresh=1", { cache: "no-store" });
      const j = await r.json();
      if (j?.success && Array.isArray(j.models)) {
        CACHE = { models: j.models, at: Date.now() };
        setModels(j.models);
      } else {
        setError(j?.error || "Lista vazia");
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "Falha ao carregar modelos";
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    async function load() {
      if (CACHE && Date.now() - CACHE.at < TTL) {
        setModels(CACHE.models);
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const r = await fetch("/api/ai-models", { cache: "no-store" });
        const j = await r.json();
        if (j?.success && Array.isArray(j.models)) {
          CACHE = { models: j.models, at: Date.now() };
          if (!cancelled) setModels(j.models);
        } else {
          if (!cancelled) setError(j?.error || "Lista vazia");
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : "Falha ao carregar modelos";
        if (!cancelled) setError(msg);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, [enabled]);

  return { models, loading: enabled ? loading : false, error, refresh };
}