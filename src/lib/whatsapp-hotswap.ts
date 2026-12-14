import { supabaseAdmin } from "@/lib/supabase_admin";
import { invalidateAgentConfigCache } from "@/lib/agent-config-cache";
import { getChannelFamily } from "@/lib/providers/types";
import {
  invalidateInstanceInboundModeCache,
  normalizeInboundMode,
  syncProviderPersonalModeSettings,
} from "@/lib/personal-mode";

function isMissingInboundModeColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof rec.code === "string" ? rec.code : "";
  if (code === "42703" || code === "PGRST204") return true;
  const text = `${String(rec.message || "")} ${String(rec.details || "")}`.toLowerCase();
  return text.includes("inbound_mode") && (text.includes("does not exist") || text.includes("could not find") || text.includes("schema cache"));
}

export interface HotswapInstanceParams {
  clientId: string;
  oldInstanceName: string;
  newInstanceName: string;
}

export interface HotswapInstanceResult {
  ok: boolean;
  status: number;
  error?: string;
  migratedAgentIds: number[];
  migratedCampaigns: number;
  migratedFollowups: number;
  migratedAutomations: number;
  migratedSessions?: number;
  migratedAgentFollowups?: number;
  migratedGlobalPause?: boolean;
}

/**
 * Realiza a troca a quente (Hotswap) de um chip banido/desconectado por um chip estepe/reserva,
 * migrando vínculo de agente IA, campanhas, follow-ups e automações sem perder leads nem histórico.
 */
export async function hotswapBannedInstance(
  params: HotswapInstanceParams
): Promise<HotswapInstanceResult> {
  const clientId = String(params.clientId || "").trim();
  const oldInst = String(params.oldInstanceName || "").trim();
  const newInst = String(params.newInstanceName || "").trim();

  if (!clientId || !oldInst || !newInst) {
    return {
      ok: false,
      status: 400,
      error: "old_instance_name e new_instance_name são obrigatórios.",
      migratedAgentIds: [],
      migratedCampaigns: 0,
      migratedFollowups: 0,
      migratedAutomations: 0,
    };
  }
  if (oldInst === newInst) {
    return {
      ok: false,
      status: 400,
      error: "Escolha um número diferente para substituir o chip atual.",
      migratedAgentIds: [],
      migratedCampaigns: 0,
      migratedFollowups: 0,
      migratedAutomations: 0,
    };
  }
  if (!supabaseAdmin) {
    return {
      ok: false,
      status: 500,
      error: "Banco de dados indisponível.",
      migratedAgentIds: [],
      migratedCampaigns: 0,
      migratedFollowups: 0,
      migratedAutomations: 0,
    };
  }

  // Valida que o chip destino pertence ao tenant e verifica família de canal (Trap #30)
  const loadOldConn = async () => {
    const withMode = await supabaseAdmin!
      .from("channel_connections")
      .select("instance_name, client_id, status, provider, agent_id, inbound_mode")
      .eq("client_id", clientId)
      .eq("instance_name", oldInst);
    if (withMode.error && isMissingInboundModeColumnError(withMode.error)) {
      return await supabaseAdmin!
        .from("channel_connections")
        .select("instance_name, client_id, status, provider, agent_id")
        .eq("client_id", clientId)
        .eq("instance_name", oldInst);
    }
    return withMode;
  };

  const [{ data: newConn }, { data: oldConnRows }] = await Promise.all([
    supabaseAdmin
      .from("channel_connections")
      .select("instance_name, client_id, status, provider, provider_config")
      .eq("instance_name", newInst)
      .maybeSingle(),
    loadOldConn(),
  ]);

  if (newConn && newConn.client_id && newConn.client_id !== clientId) {
    return {
      ok: false,
      status: 403,
      error: "O chip substituto pertence a outro cliente.",
      migratedAgentIds: [],
      migratedCampaigns: 0,
      migratedFollowups: 0,
      migratedAutomations: 0,
    };
  }

  const oldConn = (oldConnRows || [])[0] as
    | { instance_name?: string; provider?: string | null; agent_id?: number | null; inbound_mode?: unknown }
    | undefined;
  const oldInboundMode = normalizeInboundMode(oldConn?.inbound_mode);
  const newConnTyped = newConn as
    | {
        instance_name?: string;
        client_id?: string | null;
        status?: string | null;
        provider?: string | null;
        provider_config?: Record<string, unknown> | null;
      }
    | null;

  const resolveFamily = (provider: string | null | undefined): "whatsapp" | "instagram" => {
    if (typeof getChannelFamily === "function") return getChannelFamily(provider);
    return String(provider || "").trim().toLowerCase().startsWith("instagram")
      ? "instagram"
      : "whatsapp";
  };

  const oldFamily = resolveFamily(oldConn?.provider);
  const newFamily = resolveFamily(newConnTyped?.provider);
  if (oldFamily !== newFamily) {
    return {
      ok: false,
      status: 400,
      error: "Não é permitido fazer hotswap entre famílias de canal diferentes (WhatsApp e Instagram).",
      migratedAgentIds: [],
      migratedCampaigns: 0,
      migratedFollowups: 0,
      migratedAutomations: 0,
    };
  }

  // Protege contra hotswap para um chip WhatsApp que está em quarentena ou reabilitação pós-ban
  if (newFamily === "whatsapp") {
    try {
      const { data: newWarmup } = await supabaseAdmin
        .from("whatsapp_warmup_configs")
        .select("is_quarantined, career_mode")
        .eq("client_id", clientId)
        .eq("instance_name", newInst)
        .maybeSingle();

      const nw = newWarmup as { is_quarantined?: boolean; career_mode?: string | null } | null;
      if (nw?.is_quarantined || nw?.career_mode === "rehab") {
        return {
          ok: false,
          status: 409,
          error: "O chip substituto selecionado está em quarentena ou reabilitação pós-ban.",
          migratedAgentIds: [],
          migratedCampaigns: 0,
          migratedFollowups: 0,
          migratedAutomations: 0,
        };
      }
    } catch { /* opcional */ }
  }

  const migratedAgentIds: number[] = [];

  // 1. Transfere vínculo de agente IA
  const oldConns = oldConnRows;

  const boundAgentId = (oldConns || [])
    .map((r) => Number((r as { agent_id?: number | null }).agent_id))
    .find((id) => Number.isFinite(id) && id > 0);

  if (boundAgentId) {
    const upsertPayload: Record<string, unknown> = {
      instance_name: newInst,
      agent_id: boundAgentId,
      client_id: clientId,
      status: newConnTyped?.status || "open",
    };
    if (newConnTyped?.provider) {
      upsertPayload.provider = newConnTyped.provider;
    }
    if (oldInboundMode === "personal_leads_only") {
      upsertPayload.inbound_mode = "personal_leads_only";
    }

    const { error: upsertErr } = await supabaseAdmin
      .from("channel_connections")
      .upsert(upsertPayload, { onConflict: "instance_name" });
    if (upsertErr && isMissingInboundModeColumnError(upsertErr) && "inbound_mode" in upsertPayload) {
      const { inbound_mode: _ignored, ...fallbackPayload } = upsertPayload;
      void _ignored;
      await supabaseAdmin
        .from("channel_connections")
        .upsert(fallbackPayload, { onConflict: "instance_name" });
    }

    await supabaseAdmin
      .from("channel_connections")
      .update({ agent_id: null })
      .eq("client_id", clientId)
      .eq("instance_name", oldInst);

    migratedAgentIds.push(boundAgentId);
    invalidateAgentConfigCache(boundAgentId);
  } else if (oldInboundMode === "personal_leads_only" && newConnTyped) {
    const { error: modeUpdErr } = await supabaseAdmin
      .from("channel_connections")
      .update({ inbound_mode: "personal_leads_only" })
      .eq("client_id", clientId)
      .eq("instance_name", newInst);
    if (modeUpdErr && !isMissingInboundModeColumnError(modeUpdErr)) {
      console.warn("[whatsapp-hotswap] Falha ao preservar inbound_mode no hotswap:", modeUpdErr.message);
    }
  }

  // 2. Migra campanhas em andamento / pausadas / rascunho
  let migratedCampaigns = 0;
  try {
    const { data: movedCamps } = await supabaseAdmin
      .from("campaigns")
      .update({
        instance_name: newInst,
        updated_at: new Date().toISOString(),
      })
      .eq("client_id", clientId)
      .eq("instance_name", oldInst)
      .in("status", ["running", "paused", "draft"])
      .select("id");
    migratedCampaigns = Array.isArray(movedCamps) ? movedCamps.length : 0;
  } catch { /* ignore */ }

  // 3. Migra campanhas de follow-up
  let migratedFollowups = 0;
  try {
    const { data: movedFollowups } = await supabaseAdmin
      .from("followup_campaigns")
      .update({ instance_name: newInst })
      .eq("client_id", clientId)
      .eq("instance_name", oldInst)
      .select("id");
    migratedFollowups = Array.isArray(movedFollowups) ? movedFollowups.length : 0;
  } catch { /* ignore */ }

  // 4. Migra automações de captação/disparo
  let migratedAutomations = 0;
  try {
    const { data: movedAutos } = await supabaseAdmin
      .from("automations")
      .update({ instance_name: newInst })
      .eq("client_id", clientId)
      .eq("instance_name", oldInst)
      .select("id");
    migratedAutomations = Array.isArray(movedAutos) ? movedAutos.length : 0;
  } catch { /* ignore */ }

  // 5. Migra entregas de prévias agendadas pendentes (evita falha no chip banido)
  try {
    await supabaseAdmin
      .from("scheduled_preview_deliveries")
      .update({ instance_name: newInst, updated_at: new Date().toISOString() })
      .eq("client_id", clientId)
      .eq("instance_name", oldInst)
      .eq("status", "pending");
  } catch { /* tabela opcional sem 031 */ }

  // 6. Migra sessões ativas de atendimento da instância antiga para a nova
  let migratedSessions = 0;
  try {
    const { data: movedSessions, error: sessErr } = await supabaseAdmin
      .from("sessions")
      .update({ instance_name: newInst })
      .eq("client_id", clientId)
      .eq("instance_name", oldInst)
      .select("id");
    if (!sessErr) {
      migratedSessions = Array.isArray(movedSessions) ? movedSessions.length : 0;
    } else if (sessErr.code === "23505") {
      // Colisão de unique (contact_id, instance_name): migra individualmente as não-colidentes
      const { data: oldSessions } = await supabaseAdmin
        .from("sessions")
        .select("id")
        .eq("client_id", clientId)
        .eq("instance_name", oldInst);
      for (const s of (oldSessions || []) as Array<{ id?: string }>) {
        if (!s?.id) continue;
        const { error: singleErr } = await supabaseAdmin
          .from("sessions")
          .update({ instance_name: newInst })
          .eq("id", s.id)
          .eq("client_id", clientId);
        if (!singleErr) migratedSessions++;
      }
    }
  } catch { /* tabela opcional ou mock mínimo */ }

  // 7. Migra agent_followups pendentes para a nova instância
  let migratedAgentFollowups = 0;
  try {
    const { data: movedAgFollowups } = await supabaseAdmin
      .from("agent_followups")
      .update({ instance_name: newInst })
      .eq("client_id", clientId)
      .eq("instance_name", oldInst)
      .eq("status", "pending")
      .select("id");
    migratedAgentFollowups = Array.isArray(movedAgFollowups) ? movedAgFollowups.length : 0;
  } catch { /* tabela opcional */ }

  // 8. Migra pausa global da instância (global_ai_paused_until:<oldInst> → <newInst>)
  let migratedGlobalPause = false;
  try {
    const oldPauseKey = `global_ai_paused_until:${oldInst}`;
    const newPauseKey = `global_ai_paused_until:${newInst}`;
    const { data: pauseRow } = await supabaseAdmin
      .from("app_settings")
      .select("value")
      .eq("key", oldPauseKey)
      .maybeSingle();
    const rawVal = typeof pauseRow?.value === "string" ? pauseRow.value.trim() : "";
    const isActivePause =
      rawVal === "forever" ||
      (rawVal !== "" && !Number.isNaN(new Date(rawVal).getTime()) && new Date(rawVal) > new Date());
    if (isActivePause) {
      const nowIso = new Date().toISOString();
      await supabaseAdmin
        .from("app_settings")
        .upsert({ key: newPauseKey, value: rawVal, updated_at: nowIso }, { onConflict: "key" });
      await supabaseAdmin
        .from("app_settings")
        .upsert({ key: oldPauseKey, value: "", updated_at: nowIso }, { onConflict: "key" });
      migratedGlobalPause = true;
    }
  } catch { /* opcional */ }

  // 9. Invalida caches de canal, agente e pausa global para ambos os chips
  invalidateInstanceInboundModeCache(oldInst);
  invalidateInstanceInboundModeCache(newInst);
  if (oldInboundMode === "personal_leads_only") {
    await syncProviderPersonalModeSettings({
      instanceName: newInst,
      provider: newConnTyped?.provider ?? null,
      providerConfig: newConnTyped?.provider_config ?? null,
      inboundMode: "personal_leads_only",
    }).catch(() => null);
  }
  try {
    const chMod = await import("@/lib/channel");
    if (typeof chMod.invalidateChannelCache === "function") {
      chMod.invalidateChannelCache(oldInst);
      chMod.invalidateChannelCache(newInst);
    }
  } catch { /* opcional */ }
  try {
    const botMod = await import("@/lib/bot-status");
    if (typeof botMod.invalidateGlobalPauseCache === "function") {
      botMod.invalidateGlobalPauseCache(oldInst);
      botMod.invalidateGlobalPauseCache(newInst);
    }
  } catch { /* opcional */ }
  if (boundAgentId) {
    invalidateAgentConfigCache(boundAgentId);
  } else {
    invalidateAgentConfigCache();
  }

  return {
    ok: true,
    status: 200,
    migratedAgentIds,
    migratedCampaigns,
    migratedFollowups,
    migratedAutomations,
    migratedSessions,
    migratedAgentFollowups,
    migratedGlobalPause,
  };
}
