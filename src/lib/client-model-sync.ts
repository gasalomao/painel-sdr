/**
 * Sincronia Global Inteligente de Modelos de IA por Cliente (`syncClientAiModels`).
 *
 * Opera 100% em camada lógica (sem exigir migration SQL) filtrada estritamente
 * por `client_id`, sincronizando todos os módulos de IA de texto do cliente
 * para herdarem `clients.default_ai_model` (ou o padrão global quando limpo).
 *
 * Proteções críticas:
 * 1. Compatibilidade de tool-calling: se o novo modelo NÃO suportar ferramentas
 *    e `!forceIncompatibleTools`, preserva o `target_model` de agentes com
 *    ferramentas ativas (Google Calendar, custom_tools, site_preview_auto_detect,
 *    agent_stages ou agent_knowledge) e reporta-os em `skippedToolAgents`.
 * 2. Preservação de `options.fallback_model`: nunca sobrescreve com `newModel`;
 *    limpa apenas para `""` se for igual ao `newModel` (evita duplicação no
 *    `buildLadder`).
 * 3. Blindagem absoluta — NUNCA toca em:
 *    - `app_settings.rag_embedding_model` / `app_settings.lead_intelligence_model`
 *    - `agent_knowledge_chunks`
 *    - `agent_settings.transcription_method` / `agent_settings.options.transcription_models`
 *    - `whatsapp_warmup_configs`
 *    - `website_settings` / `website_projects`
 *    - `ai_organizer_config`
 */

import { supabaseAdmin } from "@/lib/supabase_admin";
import { parseModelRef } from "@/lib/ai-provider";
import { isAutoFreeModelRef } from "@/lib/ai-smart-free-router";
import { getCachedOpenRouterModels } from "@/lib/openrouter-model-discovery";
import { getCachedNvidiaModels } from "@/lib/nvidia-model-discovery";
import { getCachedGatewayModels } from "@/lib/gateway-model-discovery";
import { invalidateAgentConfigCache } from "@/lib/agent-config-cache";
import {
  invalidateClientStatusCache,
  invalidateTenantLimitsCache,
} from "@/lib/saas-limits";
import { invalidateAdminActorCache } from "@/lib/admin-actor";

export interface SyncClientAiModelsParams {
  clientId: string;
  newModel: string | null | undefined;
  forceIncompatibleTools?: boolean;
  modelSupportsTools?: boolean;
}

export interface SkippedToolAgent {
  id: number;
  name: string;
  currentModel: string | null;
  reasons: string[];
}

export interface SyncClientAiModelsResult {
  ok: boolean;
  clientId: string;
  newModel: string | null;
  modelSupportsTools: boolean;
  forcedIncompatibleTools: boolean;
  updatedAgents: number;
  skippedToolAgents: SkippedToolAgent[];
  updatedCampaigns: number;
  updatedFollowupCampaigns: number;
  updatedAutomations: number;
  clearedGoalTaskTriggerModel: boolean;
  warnings: string[];
}

const KNOWN_NO_TOOLS_MODEL_REGEX =
  /(?:^|[/:])(deepseek-r1(?:-distill|[-:]|$)|deepseek-reasoner|qwq(?:[-:]|$|\d)|qvq(?:[-:]|$|\d)|o1-mini|o1-preview|gemma-[123](?:[-:]|$|\b)|gemma[123](?:[-:]|$|\b))|perplexity\/sonar/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/**
 * Determina se um modelo suporta tool-calling consultando:
 *  1. Flag explícita vinda do caller/UI (`modelSupportsTools`)
 *  2. Catálogos em cache em memória (OpenRouter / NVIDIA / Gateway)
 *  3. Heurística conservadora para famílias conhecidas sem tool-calling
 */
export function resolveModelSupportsTools(
  modelRef: string | null | undefined,
  explicitSupportsTools?: boolean,
): boolean {
  if (typeof explicitSupportsTools === "boolean") {
    return explicitSupportsTools;
  }

  const clean = typeof modelRef === "string" ? modelRef.trim() : "";
  if (!clean) {
    // Limpar override (voltar ao padrão global) é sempre compatível com herança.
    return true;
  }

  if (isAutoFreeModelRef(clean)) {
    // Roteador auto:free filtra dinamicamente por `requireTools` em runtime.
    return true;
  }

  const parsed = parseModelRef(clean);
  const rawLower = parsed.model.toLowerCase();

  if (parsed.provider === "openrouter") {
    const found = getCachedOpenRouterModels().find(
      (m) => m.id.toLowerCase() === rawLower,
    );
    if (found) return Boolean(found.supportsTools);
  } else if (parsed.provider === "nvidia") {
    const found = getCachedNvidiaModels().find(
      (m) => m.id.toLowerCase() === rawLower,
    );
    if (found) return Boolean(found.supportsTools);
  } else if (parsed.provider === "gateway") {
    const found = getCachedGatewayModels().find(
      (m) => m.id.toLowerCase() === rawLower,
    );
    if (found) return Boolean(found.supportsTools);
  } else if (parsed.provider === "combo") {
    return true;
  }

  if (KNOWN_NO_TOOLS_MODEL_REGEX.test(clean) || KNOWN_NO_TOOLS_MODEL_REGEX.test(parsed.model)) {
    return false;
  }

  return true;
}

async function runScopedUpdateCount(
  table: "campaigns" | "followup_campaigns" | "automations",
  payload: Record<string, unknown>,
  clientId: string,
): Promise<{ count: number; error: string | null }> {
  if (!supabaseAdmin) return { count: 0, error: "DB indisponível" };
  try {
    const eqQuery = supabaseAdmin
      .from(table)
      .update(payload)
      .eq("client_id", clientId);

    const res =
      typeof (eqQuery as unknown as { select?: unknown }).select === "function"
        ? await (
            eqQuery as unknown as {
              select: (cols: string) => Promise<{
                data?: unknown[] | null;
                error?: { message?: string } | null;
              }>;
            }
          ).select("id")
        : await (eqQuery as unknown as Promise<{
            data?: unknown[] | null;
            error?: { message?: string } | null;
          }>);

    if (res?.error) {
      return { count: 0, error: res.error.message || `Falha ao atualizar ${table}` };
    }
    return { count: Array.isArray(res?.data) ? res.data.length : 0, error: null };
  } catch (err: unknown) {
    return {
      count: 0,
      error: err instanceof Error ? err.message : `Erro ao atualizar ${table}`,
    };
  }
}

export async function syncClientAiModels(
  params: SyncClientAiModelsParams,
): Promise<SyncClientAiModelsResult> {
  const cleanClientId = typeof params.clientId === "string" ? params.clientId.trim() : "";
  const cleanNewModel =
    typeof params.newModel === "string" && params.newModel.trim()
      ? params.newModel.trim()
      : null;
  const forceIncompatibleTools = Boolean(params.forceIncompatibleTools);
  const modelSupportsTools = resolveModelSupportsTools(
    cleanNewModel,
    params.modelSupportsTools,
  );

  const result: SyncClientAiModelsResult = {
    ok: true,
    clientId: cleanClientId,
    newModel: cleanNewModel,
    modelSupportsTools,
    forcedIncompatibleTools: forceIncompatibleTools,
    updatedAgents: 0,
    skippedToolAgents: [],
    updatedCampaigns: 0,
    updatedFollowupCampaigns: 0,
    updatedAutomations: 0,
    clearedGoalTaskTriggerModel: false,
    warnings: [],
  };

  if (!cleanClientId) {
    result.ok = false;
    result.warnings.push("clientId ausente.");
    return result;
  }

  if (!supabaseAdmin) {
    result.ok = false;
    result.warnings.push("Banco de dados indisponível.");
    return result;
  }

  // 1. Atualiza `clients.default_ai_model` e limpa `clients.features.goal_task_trigger.model` se presente.
  try {
    const { data: clientRow, error: readClientErr } = await supabaseAdmin
      .from("clients")
      .select("id, default_ai_model, features")
      .eq("id", cleanClientId)
      .maybeSingle();

    if (readClientErr) {
      result.warnings.push(`Leitura de clients falhou: ${readClientErr.message}`);
    } else {
      const clientPatch: Record<string, unknown> = {
        default_ai_model: cleanNewModel,
        updated_at: new Date().toISOString(),
      };

      const rawFeatures = isPlainObject(clientRow?.features)
        ? (clientRow.features as Record<string, unknown>)
        : null;

      if (rawFeatures && isPlainObject(rawFeatures.goal_task_trigger)) {
        const trigger = rawFeatures.goal_task_trigger as Record<string, unknown>;
        if (typeof trigger.model === "string" && trigger.model.trim().length > 0) {
          clientPatch.features = {
            ...rawFeatures,
            goal_task_trigger: {
              ...trigger,
              model: "",
            },
          };
          result.clearedGoalTaskTriggerModel = true;
        }
      }

      const { error: updClientErr } = await supabaseAdmin
        .from("clients")
        .update(clientPatch)
        .eq("id", cleanClientId);

      if (updClientErr) {
        result.warnings.push(`Atualização de clients falhou: ${updClientErr.message}`);
      }
    }
  } catch (err: unknown) {
    result.warnings.push(
      `Erro ao atualizar clients: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 2. Sincroniza `agent_settings` do cliente com proteção de tool-calling e `fallback_model`.
  try {
    const { data: agentRows, error: agentsErr } = await supabaseAdmin
      .from("agent_settings")
      .select("id, name, target_model, options, scheduler_config")
      .eq("client_id", cleanClientId);

    if (agentsErr) {
      result.warnings.push(`Leitura de agent_settings falhou: ${agentsErr.message}`);
    } else if (Array.isArray(agentRows) && agentRows.length > 0) {
      const needToolCheck = !modelSupportsTools && !forceIncompatibleTools;
      const stageAgentIds = new Set<number>();
      const kbAgentIds = new Set<number>();

      if (needToolCheck) {
        const [stagesRes, kbRes] = await Promise.all([
          supabaseAdmin
            .from("agent_stages")
            .select("agent_id")
            .eq("client_id", cleanClientId),
          supabaseAdmin
            .from("agent_knowledge")
            .select("agent_id")
            .eq("client_id", cleanClientId),
        ]);

        if (stagesRes.error) {
          result.warnings.push(`Leitura de agent_stages falhou: ${stagesRes.error.message}`);
        } else if (Array.isArray(stagesRes.data)) {
          for (const row of stagesRes.data as Array<{ agent_id?: unknown }>) {
            const aid = Number(row.agent_id);
            if (Number.isSafeInteger(aid) && aid > 0) stageAgentIds.add(aid);
          }
        }

        if (kbRes.error) {
          result.warnings.push(`Leitura de agent_knowledge falhou: ${kbRes.error.message}`);
        } else if (Array.isArray(kbRes.data)) {
          for (const row of kbRes.data as Array<{ agent_id?: unknown }>) {
            const aid = Number(row.agent_id);
            if (Number.isSafeInteger(aid) && aid > 0) kbAgentIds.add(aid);
          }
        }
      }

      for (const rawAgent of agentRows as Array<Record<string, unknown>>) {
        const agentId = Number(rawAgent.id);
        if (!Number.isSafeInteger(agentId) || agentId <= 0) continue;

        const agentName =
          typeof rawAgent.name === "string" && rawAgent.name.trim()
            ? rawAgent.name.trim()
            : `Agente #${agentId}`;
        const currentTargetModel =
          typeof rawAgent.target_model === "string" && rawAgent.target_model.trim()
            ? rawAgent.target_model.trim()
            : null;
        const existingOpts = isPlainObject(rawAgent.options)
          ? (rawAgent.options as Record<string, unknown>)
          : {};
        const existingSched = isPlainObject(rawAgent.scheduler_config)
          ? (rawAgent.scheduler_config as Record<string, unknown>)
          : null;

        if (needToolCheck) {
          const reasons: string[] = [];
          if (Boolean(existingOpts.calendar_enabled)) {
            reasons.push("Google Calendar");
          }
          if (Array.isArray(existingOpts.custom_tools) && existingOpts.custom_tools.length > 0) {
            reasons.push("Ferramentas customizadas");
          }
          if (Boolean(existingOpts.site_preview_auto_detect)) {
            reasons.push("Prévia de site automática");
          }
          if (stageAgentIds.has(agentId)) {
            reasons.push("Etapas de funil");
          }
          if (kbAgentIds.has(agentId)) {
            reasons.push("Base de conhecimento");
          }

          if (reasons.length > 0) {
            result.skippedToolAgents.push({
              id: agentId,
              name: agentName,
              currentModel: currentTargetModel,
              reasons,
            });
            continue;
          }
        }

        // Clona `options` preservando todos os demais campos (segredos, transcription_models, etc.).
        const nextOpts: Record<string, unknown> = { ...existingOpts };
        delete nextOpts.site_preview_eval_model;
        delete nextOpts.custom_goal_eval_model;

        if (isPlainObject(existingOpts.followup_strategy)) {
          const nextStrategy = { ...(existingOpts.followup_strategy as Record<string, unknown>) };
          delete nextStrategy.ai_model;
          nextOpts.followup_strategy = nextStrategy;
        }

        if (isPlainObject(existingOpts.follow_up)) {
          const nextFollowUp = { ...(existingOpts.follow_up as Record<string, unknown>) };
          delete nextFollowUp.contextual_ai_model;
          nextOpts.follow_up = nextFollowUp;
        }

        // `options.fallback_model`: NUNCA sobrescreve com `newModel`.
        // Se igual ao `newModel`, limpa para "" (evita duplicação no `buildLadder`).
        // Se distinto, preserva intacto.
        if (typeof existingOpts.fallback_model === "string") {
          const currentFallback = existingOpts.fallback_model.trim();
          if (
            cleanNewModel &&
            currentFallback &&
            currentFallback.toLowerCase() === cleanNewModel.toLowerCase()
          ) {
            nextOpts.fallback_model = "";
          }
        }

        const agentUpdate: Record<string, unknown> = {
          target_model: null,
          options: nextOpts,
        };

        if (existingSched && Object.prototype.hasOwnProperty.call(existingSched, "owner_summary_model")) {
          agentUpdate.scheduler_config = {
            ...existingSched,
            owner_summary_model: null,
          };
        }

        const { error: updAgentErr } = await supabaseAdmin
          .from("agent_settings")
          .update(agentUpdate)
          .eq("id", agentId)
          .eq("client_id", cleanClientId);

        if (updAgentErr) {
          result.warnings.push(`Falha ao sincronizar agente #${agentId}: ${updAgentErr.message}`);
        } else {
          result.updatedAgents += 1;
        }
      }
    }
  } catch (err: unknown) {
    result.warnings.push(
      `Erro ao sincronizar agent_settings: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 3. Limpa overrides de campanhas, follow-ups e automações do cliente (herdam `clients.default_ai_model`).
  const [campRes, fupRes, autoRes] = await Promise.all([
    runScopedUpdateCount("campaigns", { ai_model: null }, cleanClientId),
    runScopedUpdateCount("followup_campaigns", { ai_model: null }, cleanClientId),
    runScopedUpdateCount(
      "automations",
      { dispatch_ai_model: null, followup_ai_model: null },
      cleanClientId,
    ),
  ]);

  if (campRes.error) result.warnings.push(`campaigns: ${campRes.error}`);
  else result.updatedCampaigns = campRes.count;

  if (fupRes.error) result.warnings.push(`followup_campaigns: ${fupRes.error}`);
  else result.updatedFollowupCampaigns = fupRes.count;

  if (autoRes.error) result.warnings.push(`automations: ${autoRes.error}`);
  else result.updatedAutomations = autoRes.count;

  // 4. Invalidação imediata de caches relacionados ao cliente e agentes.
  invalidateAgentConfigCache();
  invalidateClientStatusCache(cleanClientId);
  invalidateTenantLimitsCache(cleanClientId);
  invalidateAdminActorCache(cleanClientId);

  return result;
}
