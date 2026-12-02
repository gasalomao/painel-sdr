/**
 * Persistência, cache em memória (30s) e resolução hierárquica do modelo de IA
 * usado pelo Copiloto X1 — zero migration via `app_settings`.
 *
 * Chaves em `app_settings`:
 *   - Global padrão:       `"x1_copilot_model"`
 *   - Override por tenant: `"x1_copilot_model:<clientId>"`
 *
 * Ordem estrita de resolução (`resolveX1CopilotModel`):
 *   1. `clientOverrideModel` (`x1_copilot_model:<clientId>`)
 *   2. `globalModel` (`x1_copilot_model`)
 *   3. `agentTargetModel` (do agente vinculado à conversa)
 *   4. `resolveModelForClient(clientId)` (`clients.default_ai_model` → `ai_organizer_config.model`)
 *   5. `AUTO_FREE_FAST_MODEL_REF` (`"auto:free-fast"`)
 */

import { supabaseAdmin } from "@/lib/supabase_admin";
import { AUTO_FREE_FAST_MODEL_REF } from "@/lib/ai-smart-free-router";

export const X1_COPILOT_GLOBAL_MODEL_KEY = "x1_copilot_model";
export const X1_COPILOT_CLIENT_MODEL_PREFIX = "x1_copilot_model:";
export const X1_COPILOT_MODEL_CACHE_TTL_MS = 30_000;
export const X1_COPILOT_MODEL_MAX_LENGTH = 180;

const CACHE_MAX_ENTRIES = 500;

export type X1CopilotModelScope = "global" | "client";

export type X1CopilotModelSource =
  | "client_override"
  | "global_setting"
  | "agent"
  | "client_default"
  | "auto_free_fast";

export interface X1CopilotModelSettings {
  globalModel: string | null;
  clientOverrideModel: string | null;
}

export interface ResolvedX1CopilotModel {
  modelRef: string;
  source: X1CopilotModelSource;
  globalModel: string | null;
  clientOverrideModel: string | null;
}

export type X1CopilotModelValidation =
  | { ok: true; model: string | null }
  | { ok: false; error: string };

interface CacheEntry {
  value: string | null;
  expiresAt: number;
}

const modelSettingsCache = new Map<string, CacheEntry>();

export function getX1CopilotClientModelKey(clientId: string): string {
  return `${X1_COPILOT_CLIENT_MODEL_PREFIX}${clientId.trim()}`;
}

function normalizeStoredModel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > X1_COPILOT_MODEL_MAX_LENGTH || /[\r\n]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function setBoundedCache(key: string, value: string | null, now = Date.now()): void {
  for (const [k, entry] of modelSettingsCache.entries()) {
    if (entry.expiresAt <= now) {
      modelSettingsCache.delete(k);
    }
  }
  if (modelSettingsCache.has(key)) {
    modelSettingsCache.delete(key);
  }
  while (modelSettingsCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = modelSettingsCache.keys().next().value;
    if (!oldest) break;
    modelSettingsCache.delete(oldest);
  }
  modelSettingsCache.set(key, {
    value,
    expiresAt: now + X1_COPILOT_MODEL_CACHE_TTL_MS,
  });
}

function readCache(key: string, now = Date.now()): { hit: true; value: string | null } | { hit: false } {
  const entry = modelSettingsCache.get(key);
  if (!entry) return { hit: false };
  if (entry.expiresAt <= now) {
    modelSettingsCache.delete(key);
    return { hit: false };
  }
  return { hit: true, value: entry.value };
}

/**
 * Invalida o cache em memória do modelo do X1.
 * - Com `clientId`: invalida apenas o override daquele cliente.
 * - Sem argumento: limpa todo o cache (global + todos os clientes).
 */
export function invalidateX1CopilotModelCache(clientId?: string | null): void {
  const cleanId = typeof clientId === "string" ? clientId.trim() : "";
  if (!cleanId) {
    modelSettingsCache.clear();
    return;
  }
  modelSettingsCache.delete(getX1CopilotClientModelKey(cleanId));
}

/**
 * Valida e normaliza a string de modelo recebida via API/admin.
 * `null`, `undefined` ou `""` representam modo herança (limpar chave).
 */
export function validateX1CopilotModelInput(raw: unknown): X1CopilotModelValidation {
  if (raw === null || raw === undefined || raw === "") {
    return { ok: true, model: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "O campo model deve ser uma string ou null." };
  }
  if (/[\r\n\u0000-\u001F\u007F]/.test(raw)) {
    return { ok: false, error: "O identificador do modelo não pode conter quebras de linha ou caracteres de controle." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, model: null };
  }
  if (trimmed.length > X1_COPILOT_MODEL_MAX_LENGTH) {
    return {
      ok: false,
      error: `O identificador do modelo excede o limite de ${X1_COPILOT_MODEL_MAX_LENGTH} caracteres.`,
    };
  }
  return { ok: true, model: trimmed };
}

/**
 * Lê as configurações persistidas em `app_settings` (`x1_copilot_model` e
 * `x1_copilot_model:<clientId>`) com cache em memória de 30s.
 */
export async function getX1CopilotModelSettings(
  clientId?: string | null,
): Promise<X1CopilotModelSettings> {
  const cleanClientId = typeof clientId === "string" ? clientId.trim() : "";
  const clientKey = cleanClientId ? getX1CopilotClientModelKey(cleanClientId) : null;
  const now = Date.now();

  const globalHit = readCache(X1_COPILOT_GLOBAL_MODEL_KEY, now);
  const clientHit = clientKey ? readCache(clientKey, now) : { hit: true as const, value: null };

  const missingKeys: string[] = [];
  if (!globalHit.hit) missingKeys.push(X1_COPILOT_GLOBAL_MODEL_KEY);
  if (clientKey && !clientHit.hit) missingKeys.push(clientKey);

  let globalModel = globalHit.hit ? globalHit.value : null;
  let clientOverrideModel = clientHit.hit ? clientHit.value : null;

  if (missingKeys.length > 0 && supabaseAdmin && typeof supabaseAdmin.from === "function") {
    try {
      const { data, error } = await supabaseAdmin
        .from("app_settings")
        .select("key, value")
        .in("key", missingKeys);

      if (!error) {
        const fetched = new Map<string, string | null>();
        const rows = Array.isArray(data)
          ? (data as Array<{ key?: unknown; value?: unknown }>)
          : data && typeof data === "object"
            ? [data as { key?: unknown; value?: unknown }]
            : [];

        for (const row of rows) {
          if (typeof row?.key === "string") {
            fetched.set(row.key, normalizeStoredModel(row.value));
          }
        }

        const fetchedAt = Date.now();
        for (const key of missingKeys) {
          const val = fetched.get(key) ?? null;
          setBoundedCache(key, val, fetchedAt);
          if (key === X1_COPILOT_GLOBAL_MODEL_KEY) {
            globalModel = val;
          } else if (clientKey && key === clientKey) {
            clientOverrideModel = val;
          }
        }
      }
    } catch {
      // Degradação graciosa: não envenena o cache em falhas transitórias do banco.
    }
  }

  return {
    globalModel,
    clientOverrideModel,
  };
}

/**
 * Salva (ou limpa quando `model` é `null`/vazio) a configuração de modelo do
 * Copiloto X1 em `app_settings` e invalida o cache em memória.
 */
export async function saveX1CopilotModel(params: {
  scope: X1CopilotModelScope;
  clientId?: string | null;
  model: string | null;
}): Promise<{ key: string; model: string | null }> {
  const { scope, clientId, model } = params;
  const validated = validateX1CopilotModelInput(model);
  if (!validated.ok) {
    throw new Error(validated.error);
  }

  const cleanClientId = typeof clientId === "string" ? clientId.trim() : "";
  if (scope === "client" && !cleanClientId) {
    throw new Error("clientId é obrigatório ao salvar modelo do Copiloto X1 no escopo de cliente.");
  }

  if (!supabaseAdmin || typeof supabaseAdmin.from !== "function") {
    throw new Error("Banco de dados indisponível para salvar o modelo do Copiloto X1.");
  }

  const key = scope === "client" ? getX1CopilotClientModelKey(cleanClientId) : X1_COPILOT_GLOBAL_MODEL_KEY;

  if (validated.model === null) {
    const { error } = await supabaseAdmin.from("app_settings").delete().eq("key", key);
    if (error) {
      throw new Error(error.message || "Falha ao limpar modelo do Copiloto X1.");
    }
  } else {
    const { error } = await supabaseAdmin
      .from("app_settings")
      .upsert(
        {
          key,
          value: validated.model,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" },
      );
    if (error) {
      throw new Error(error.message || "Falha ao salvar modelo do Copiloto X1.");
    }
  }

  if (scope === "client") {
    invalidateX1CopilotModelCache(cleanClientId);
  } else {
    modelSettingsCache.delete(X1_COPILOT_GLOBAL_MODEL_KEY);
  }

  return { key, model: validated.model };
}

/**
 * Resolve o modelo efetivo do Copiloto X1 seguindo a precedência estrita:
 *   1. `x1_copilot_model:<clientId>`
 *   2. `x1_copilot_model`
 *   3. `agentTargetModel` (do agente vinculado à conversa)
 *   4. `resolveModelForClient(clientId)` (`clients.default_ai_model` → `ai_organizer_config.model`)
 *   5. `AUTO_FREE_FAST_MODEL_REF` (`"auto:free-fast"`)
 */
export async function resolveX1CopilotModel(params: {
  clientId: string;
  agentTargetModel?: string | null;
}): Promise<ResolvedX1CopilotModel> {
  const { clientId, agentTargetModel } = params;
  const { globalModel, clientOverrideModel } = await getX1CopilotModelSettings(clientId);

  if (clientOverrideModel) {
    return {
      modelRef: clientOverrideModel,
      source: "client_override",
      globalModel,
      clientOverrideModel,
    };
  }

  if (globalModel) {
    return {
      modelRef: globalModel,
      source: "global_setting",
      globalModel,
      clientOverrideModel,
    };
  }

  const cleanAgentModel = normalizeStoredModel(agentTargetModel);
  if (cleanAgentModel) {
    return {
      modelRef: cleanAgentModel,
      source: "agent",
      globalModel,
      clientOverrideModel,
    };
  }

  try {
    const { resolveModelForClient } = await import("@/lib/ai-default-model");
    const clientDefault = normalizeStoredModel(await resolveModelForClient(clientId).catch(() => null));
    if (clientDefault) {
      return {
        modelRef: clientDefault,
        source: "client_default",
        globalModel,
        clientOverrideModel,
      };
    }
  } catch {
    // Fallback final abaixo
  }

  return {
    modelRef: AUTO_FREE_FAST_MODEL_REF,
    source: "auto_free_fast",
    globalModel,
    clientOverrideModel,
  };
}

/**
 * Calcula qual modelo o Copiloto X1 herdará se o escopo atual (`"global"` ou `"client"`)
 * estiver vazio/`null` (modo Automático/Herdar).
 */
export async function resolveX1InheritedModel(params: {
  clientId: string;
  scope: X1CopilotModelScope;
  globalModel?: string | null;
  agentTargetModel?: string | null;
}): Promise<string> {
  const { clientId, scope, globalModel, agentTargetModel } = params;

  if (scope === "client") {
    const cleanGlobal = normalizeStoredModel(globalModel);
    if (cleanGlobal) return cleanGlobal;
  }

  const cleanAgent = normalizeStoredModel(agentTargetModel);
  if (cleanAgent) return cleanAgent;

  try {
    const { resolveModelForClient } = await import("@/lib/ai-default-model");
    const clientDefault = normalizeStoredModel(await resolveModelForClient(clientId).catch(() => null));
    if (clientDefault) return clientDefault;
  } catch {
    // Fallback final abaixo
  }

  return AUTO_FREE_FAST_MODEL_REF;
}
