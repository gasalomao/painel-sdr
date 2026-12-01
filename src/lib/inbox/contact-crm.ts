import type { SupabaseClient } from "@supabase/supabase-js";
import {
  extractInstagramPendingHandle,
  extractInstagramScopedId,
  isInstagramJid,
  makeInstagramJid,
  makeInstagramPendingJid,
  normalizeJid,
} from "@/lib/jid-utils";

function isInstagramJidSafe(value?: string | null): boolean {
  if (!value) return false;
  if (typeof isInstagramJid === "function") return isInstagramJid(value);
  return /^(?:ig:\d{5,30}|ig-pending:[a-z0-9._]{1,30})$/i.test(value.trim());
}

function extractIgHandleFromValue(raw?: string | null): string | null {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (isInstagramJidSafe(value)) {
    const h =
      typeof extractInstagramPendingHandle === "function"
        ? extractInstagramPendingHandle(value)
        : value.toLowerCase().startsWith("ig-pending:")
          ? value.slice("ig-pending:".length).toLowerCase()
          : null;
    return h || null;
  }
  const urlMatch = value.match(/(?:https?:\/\/)?(?:www\.)?(?:instagram\.com|instagr\.am)\/(?:_u\/)?([a-z0-9._]{1,30})(?:[/?#]|$)/i);
  if (urlMatch?.[1]) {
    const candidate = urlMatch[1].toLowerCase();
    if (!["p", "reel", "reels", "stories", "explore", "direct", "accounts", "tv"].includes(candidate)) {
      return candidate;
    }
    return null;
  }
  const cleaned = value.replace(/^@+/, "").trim().toLowerCase();
  if (/^[a-z0-9._]{1,30}$/.test(cleaned) && /[a-z]/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

function makeIgScopedIdentity(igsid?: string | null): string | null {
  const digits = String(igsid || "").replace(/\D/g, "");
  if (digits.length < 5 || digits.length > 30) return null;
  return typeof makeInstagramJid === "function" ? makeInstagramJid(digits) : `ig:${digits}`;
}

function makeIgHandleIdentity(handle?: string | null): string | null {
  const extracted = extractIgHandleFromValue(handle);
  if (!extracted) return null;
  return typeof makeInstagramPendingJid === "function"
    ? makeInstagramPendingJid(extracted)
    : `ig-pending:${extracted}`;
}

export interface CrmIdentity {
  lead_id?: number | string | null;
  remoteJid?: string | null;
  remote_jid?: string | null;
  phone?: string | null;
  phone_number?: string | null;
  phone_normalized?: string | null;
  name?: string | null;
  instagram?: string | null;
  instagram_username?: string | null;
  ig_scoped_id?: string | null;
}

export interface ContactCrmLead {
  id: number;
  client_id: string;
  remoteJid: string | null;
  telefone: string | null;
  nome_negocio: string | null;
  status: string | null;
  created_at: string | null;
  instagram?: string | null;
  ig_scoped_id?: string | null;
}

export interface ContactCrmColumn {
  status_key: string;
  label: string;
  is_terminal?: boolean;
}

export type ContactCrmResolution = { state: "found" | "missing" | "ambiguous" | "unresolved"; lead: ContactCrmLead | null };
export type ContactCrmData = ContactCrmResolution & { columns: ContactCrmColumn[]; created?: boolean };
export const CONTACT_CRM_LEAD_FIELDS = "id, client_id, remoteJid, telefone, nome_negocio, status, created_at, instagram";
const CONTACT_CRM_LEAD_FIELDS_WITH_IG = `${CONTACT_CRM_LEAD_FIELDS}, ig_scoped_id`;

function isMissingColumnErr(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  const code = String(e?.code || "");
  const msg = String(e?.message || "").toLowerCase();
  return code === "42703" || code === "PGRST204" || (msg.includes("ig_scoped_id") && msg.includes("does not exist"));
}

function normalizeCrmPhoneJid(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (isInstagramJidSafe(trimmed)) return trimmed.toLowerCase();
  let input = trimmed.replace(/^phone:/i, "");
  if (!input.includes("@") && /^[+\d\s().-]+$/.test(input)) {
    const digits = input.replace(/\D/g, "");
    if (digits.startsWith("00")) input = `+${digits.slice(2)}`;
    else if (!input.startsWith("+") && /^0[1-9]\d{9,10}$/.test(digits)) input = digits.slice(1);
  }
  const jid = normalizeJid(input);
  return jid?.endsWith("@s.whatsapp.net") && jid.split("@")[0].length >= 10 ? jid : null;
}

/** Chave SOMENTE de comparação; nunca persistir como endereço de transporte. */
export function canonicalCrmIdentity(value?: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (isInstagramJidSafe(trimmed)) return trimmed.toLowerCase();
  const input = trimmed.replace(/^phone:/i, "");
  if (input && (/^\d+(?:-\d+)?@g\.us$/.test(input) || /^\d+@lid$/.test(input))) return input;
  const jid = normalizeCrmPhoneJid(value);
  if (!jid) return null;
  if (isInstagramJidSafe(jid)) return jid.toLowerCase();
  let digits = jid.split("@")[0];
  // Somente celulares BR: 9 seguido de 6–9. Não confundir fixo 3456 com 93456.
  if (/^55[1-9]\d9[6-9]\d{7}$/.test(digits)) digits = digits.slice(0, 4) + digits.slice(5);
  return `${digits}@s.whatsapp.net`;
}

function identityValues(identity: CrmIdentity): (string | null | undefined)[] {
  const jids = [identity.remote_jid, identity.remoteJid].filter((value): value is string => !!value);
  // phone_number costuma ser cópia do usuário do JID: preservar país/tipo desse JID (inclui ig:<digits>).
  const jidDigits = new Set<string>();
  for (const jid of jids) {
    if (jid.includes("@")) {
      jidDigits.add(jid.split("@")[0].split(":")[0].replace(/\D/g, ""));
    } else if (isInstagramJidSafe(jid)) {
      const igsid =
        typeof extractInstagramScopedId === "function"
          ? extractInstagramScopedId(jid)
          : jid.toLowerCase().startsWith("ig:")
            ? jid.slice(3)
            : null;
      if (igsid) jidDigits.add(igsid);
    }
  }
  const phones = [identity.phone_number, identity.phone, identity.phone_normalized]
    .filter((phone) => phone && !jidDigits.has(phone.replace(/\D/g, "")));
  const igTokens = [
    makeIgScopedIdentity(identity.ig_scoped_id),
    makeIgHandleIdentity(identity.instagram),
    makeIgHandleIdentity(identity.instagram_username),
  ].filter((v): v is string => !!v);
  return [...jids, ...igTokens, ...phones];
}

/** Prioriza JID real; preserva o nono dígito e nunca converte LID ou IG copiado em telefone. */
export function contactCrmTransportJid(identity: CrmIdentity): string | null {
  return identityValues(identity).map(normalizeCrmPhoneJid).find((jid) => jid !== null) ?? null;
}

function identities(identity: CrmIdentity): Set<string> {
  return new Set(identityValues(identity).map(canonicalCrmIdentity).filter((value): value is string => !!value));
}

export async function resolveContactLead(db: SupabaseClient, clientId: string, contact: CrmIdentity): Promise<ContactCrmResolution> {
  const leadId = Number(contact.lead_id);
  if (Number.isSafeInteger(leadId) && leadId > 0) {
    const { data, error } = await db.from("leads_extraidos").select(CONTACT_CRM_LEAD_FIELDS)
      .eq("client_id", clientId).eq("id", leadId).maybeSingle();
    if (error) throw error;
    if (data) return { state: "found", lead: data as ContactCrmLead };
  }

  const targets = identities(contact);
  if (!targets.size) return { state: "unresolved", lead: null };
  const hasInstagramTarget = [...targets].some((t) => isInstagramJidSafe(t));
  let selectFields = hasInstagramTarget ? CONTACT_CRM_LEAD_FIELDS_WITH_IG : CONTACT_CRM_LEAD_FIELDS;

  let match: ContactCrmLead | null = null;
  // ponytail: sem coluna canônica/indexada, pagina identidades do tenant; migrar para índice quando necessário.
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    let { data, error } = await db.from("leads_extraidos").select(selectFields)
      .eq("client_id", clientId).order("id", { ascending: true }).range(offset, offset + pageSize - 1);
    if (error && selectFields === CONTACT_CRM_LEAD_FIELDS_WITH_IG && isMissingColumnErr(error)) {
      selectFields = CONTACT_CRM_LEAD_FIELDS;
      const retry = await db.from("leads_extraidos").select(selectFields)
        .eq("client_id", clientId).order("id", { ascending: true }).range(offset, offset + pageSize - 1);
      data = retry.data;
      error = retry.error;
    }
    if (error) throw error;
    if (!data) throw new Error("Consulta de leads indisponível");
    for (const lead of data as unknown as ContactCrmLead[]) {
      const candidates = identities({
        remoteJid: lead.remoteJid,
        phone: lead.telefone,
        instagram: lead.instagram,
        ig_scoped_id: lead.ig_scoped_id,
      });
      if (![...candidates].some((identity) => targets.has(identity))) continue;
      if (match && match.id !== lead.id) return { state: "ambiguous", lead: null };
      match = lead;
    }
    if (data.length < pageSize) break;
  }
  return { state: match ? "found" : "missing", lead: match };
}
