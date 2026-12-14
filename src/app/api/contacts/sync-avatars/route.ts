import { NextRequest, NextResponse } from "next/server";
import { bulkSyncProfilePics } from "@/lib/channel";
import { requireClientId } from "@/lib/tenant";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { getPhotoJid } from "@/lib/whatsapp-photo-utils";
import { PhotoError, refreshPhotos, resolvePhotoConnection } from "@/lib/whatsapp-photos";
import { getInstanceInboundMode, normalizeInboundMode } from "@/lib/personal-mode";

export const dynamic = "force-dynamic";
const BATCH_SIZE = 40;

type SyncInput = { instance?: string; scope?: "leads" | "contacts"; cursor?: number; upperId?: number };

function parseInput(body: unknown): SyncInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new PhotoError("Corpo JSON inválido.", 400);
  const input = body as Record<string, unknown>;
  if (input.instance !== undefined && (typeof input.instance !== "string" || !input.instance.trim() || input.instance.length > 200)) throw new PhotoError("Instância inválida.", 400);
  if (input.scope !== undefined && input.scope !== "leads" && input.scope !== "contacts") throw new PhotoError("Escopo inválido.", 400);
  for (const key of ["cursor", "upperId"]) {
    if (input[key] !== undefined && (!Number.isSafeInteger(input[key]) || (input[key] as number) < 0 || (input[key] as number) > 2147483647)) throw new PhotoError("Cursor inválido.", 400);
  }
  if (typeof input.cursor === "number" && typeof input.upperId === "number" && input.cursor > input.upperId) throw new PhotoError("Cursor inválido.", 400);
  return input as SyncInput;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;
    const input = parseInput(await req.json().catch(() => null));
    const connection = await resolvePhotoConnection(auth.clientId, input.instance);
    const targetMode = await getInstanceInboundMode(connection.instance_name, auth.clientId);
    let restrictedToLeads = targetMode === "personal_leads_only";

    if (!restrictedToLeads && !input.instance) {
      try {
        const res = await supabaseAdmin
          .from("channel_connections")
          .select("instance_name, provider, status, inbound_mode")
          .eq("client_id", auth.clientId);
        const rows = !res?.error && Array.isArray(res?.data) ? res.data : [];
        restrictedToLeads = rows.some((row) => {
          const rec = row as { provider?: unknown; status?: unknown; inbound_mode?: unknown };
          const provider = typeof rec.provider === "string" ? rec.provider.trim().toLowerCase() : "evolution";
          const status = typeof rec.status === "string" ? rec.status.trim().toLowerCase() : "open";
          const isWhatsApp = ["evolution", "evolution_v2", "evolution_go", "whatsapp_cloud"].includes(provider);
          const isActive = status === "connected" || status === "open";
          return isWhatsApp && isActive && normalizeInboundMode(rec.inbound_mode) === "personal_leads_only";
        });
      } catch {
        // Fail-safe para ambientes sem coluna inbound_mode ou mocks parciais
      }
    }

    const effectiveScope = restrictedToLeads || input.scope === "leads" ? "leads" : "contacts";
    if (effectiveScope !== "leads") {
      const updated = await bulkSyncProfilePics(connection.instance_name, auth.clientId, { strict: true });
      return NextResponse.json({ success: true, updated, instance: connection.instance_name });
    }

    let upperId = input.upperId;
    if (upperId === undefined) {
      const latest = await supabaseAdmin.from("leads_extraidos").select("id")
        .eq("client_id", auth.clientId).order("id", { ascending: false }).limit(1).maybeSingle();
      if (latest.error) throw latest.error;
      upperId = latest.data?.id ?? 0;
    }
    const totalQuery = await supabaseAdmin.from("leads_extraidos").select("id", { count: "exact", head: true })
      .eq("client_id", auth.clientId).lte("id", upperId);
    if (totalQuery.error) throw totalQuery.error;
    const page = await supabaseAdmin.from("leads_extraidos").select('id, telefone, "remoteJid"')
      .eq("client_id", auth.clientId).gt("id", input.cursor ?? 0).lte("id", upperId)
      .order("id", { ascending: true }).limit(BATCH_SIZE + 1);
    if (page.error) throw page.error;
    const leads = (page.data ?? []).slice(0, BATCH_SIZE);
    const jids = [...new Set(leads.map((lead) => getPhotoJid(lead.remoteJid) ?? getPhotoJid(lead.telefone)).filter((jid): jid is string => jid !== null))];
    const result = await refreshPhotos(auth.clientId, connection, jids, { force: true, signal: req.signal });
    // Progresso conta registros de leads; duplicados e números inválidos são ignorados.
    return NextResponse.json({
      ...result, success: result.failed === 0 && !result.cancelled, partial: result.failed > 0 || !!result.cancelled,
      processed: leads.length, skipped: result.skipped + leads.length - jids.length,
      total: totalQuery.count ?? 0, upperId,
      nextCursor: !result.cancelled && (page.data?.length ?? 0) > BATCH_SIZE ? leads[leads.length - 1].id : null,
      instance: connection.instance_name,
      ...(restrictedToLeads ? { restrictedToLeads: true } : {}),
    });
  } catch (error) {
    return NextResponse.json({ success: false, error: error instanceof PhotoError ? error.message : "Não foi possível sincronizar as fotos." }, { status: error instanceof PhotoError ? error.status : 500 });
  }
}
