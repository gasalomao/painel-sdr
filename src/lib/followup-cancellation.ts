import type { SupabaseClient } from "@supabase/supabase-js";
import { getBrazilPhoneVariants, isInstagramJid } from "@/lib/jid-utils";

export interface CancelPendingFollowupsOptions {
  alternateJid?: string | null;
  reason?: string;
  targetStatus?: "responded" | "skipped";
  includeFailedTargets?: boolean;
  updatedAtIso?: string;
}

interface UpdateChainLike {
  eq?: (col: string, val: unknown) => UpdateChainLike;
  in?: (col: string, vals: unknown[]) => UpdateChainLike;
}

export type FollowupCancellationClient =
  | Pick<SupabaseClient, "from">
  | {
      from: (table: string) => {
        update?: (values: Record<string, unknown>) => unknown;
      };
    };

/**
 * Constrói a lista de variantes de JID/telefone para casar registros de follow-up
 * mesmo quando o WhatsApp alterna entre 8º e 9º dígito ou @lid/@s.whatsapp.net.
 */
export function buildInboundJidVariants(
  remoteJid: string,
  alternateJid?: string | null,
): string[] {
  const variants = new Set<string>();
  const addVariants = (raw: string | null | undefined) => {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return;
    variants.add(trimmed);
    if (!isInstagramJid(trimmed) && !trimmed.includes("@g.us") && !trimmed.includes("@lid")) {
      for (const digits of getBrazilPhoneVariants(trimmed)) {
        if (digits.length >= 10) {
          variants.add(digits);
          variants.add(`${digits}@s.whatsapp.net`);
        }
      }
    }
  };
  addVariants(remoteJid);
  addVariants(alternateJid);
  return Array.from(variants);
}

/**
 * Cancela imediatamente follow-ups pendentes em `followup_targets` e `agent_followups`
 * quando o lead envia uma mensagem inbound (ou solicita opt-out) em qualquer canal.
 * Best-effort: nunca lança exceção para não derrubar o webhook de entrada.
 */
export async function cancelPendingFollowupsOnInbound(
  supabase: FollowupCancellationClient | null | undefined,
  clientId: string | null | undefined,
  remoteJid: string | null | undefined,
  options?: CancelPendingFollowupsOptions,
): Promise<void> {
  const cleanClientId = String(clientId || "").trim();
  const cleanRemoteJid = String(remoteJid || "").trim();
  if (!supabase || !cleanClientId || !cleanRemoteJid) return;

  const variantList = buildInboundJidVariants(cleanRemoteJid, options?.alternateJid);
  if (variantList.length === 0) return;

  const nowIso = options?.updatedAtIso || new Date().toISOString();
  const targetStatus = options?.targetStatus ?? "responded";
  const targetStatuses = options?.includeFailedTargets
    ? ["pending", "waiting", "failed"]
    : ["pending", "waiting"];
  const cancelReason = options?.reason ?? "Lead respondeu no atendimento.";

  const targetPayload: Record<string, unknown> =
    targetStatus === "skipped"
      ? { status: "skipped", error_message: cancelReason, updated_at: nowIso }
      : { status: "responded", updated_at: nowIso };

  const runSafeUpdate = async (
    table: "followup_targets" | "agent_followups",
    payload: Record<string, unknown>,
    statuses: string[],
  ): Promise<void> => {
    try {
      const tbl = (supabase as { from: (t: string) => { update?: (v: Record<string, unknown>) => unknown } }).from(table);
      if (!tbl || typeof tbl.update !== "function") return;
      let chain = tbl.update(payload) as UpdateChainLike | undefined;
      if (!chain || typeof chain.eq !== "function" || typeof chain.in !== "function") return;
      chain = chain.eq("client_id", cleanClientId);
      if (!chain || typeof chain.in !== "function") return;
      chain = chain.in("remote_jid", variantList);
      if (!chain || typeof chain.in !== "function") return;
      chain = chain.in("status", statuses);
      await Promise.resolve(chain);
    } catch {
      // Best-effort: falha transitória ou mock parcial não derruba inbound
    }
  };

  await Promise.all([
    runSafeUpdate("followup_targets", targetPayload, targetStatuses),
    runSafeUpdate(
      "agent_followups",
      { status: "cancelled", error_message: cancelReason, updated_at: nowIso },
      ["pending", "processing"],
    ),
  ]);
}
