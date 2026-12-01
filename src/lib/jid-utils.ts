const INSTAGRAM_JID_RE = /^(?:ig:\d{5,30}|ig-pending:[a-z0-9._]{1,30})$/i;
const INSTAGRAM_ACTIVE_JID_RE = /^ig:(\d{5,30})$/i;
const INSTAGRAM_PENDING_JID_RE = /^ig-pending:([a-z0-9._]{1,30})$/i;
const INSTAGRAM_PENDING_RAW_RE = /^ig-pending:@?([a-z0-9._]{1,30})$/i;

/**
 * Verifica se o identificador pertence ao canal Instagram (`ig:<igsid>` ou `ig-pending:<handle>`).
 */
export function isInstagramJid(jid: string | null | undefined): boolean {
  if (typeof jid !== "string") return false;
  return INSTAGRAM_JID_RE.test(jid.trim());
}

/**
 * Verifica se o identificador é uma conversa pendente do Instagram (`ig-pending:<handle>`).
 */
export function isInstagramPendingJid(jid: string | null | undefined): boolean {
  if (typeof jid !== "string") return false;
  return INSTAGRAM_PENDING_JID_RE.test(jid.trim());
}

/**
 * Extrai o Instagram Scoped ID (IGSID numérico) de um JID ativo `ig:<igsid>`.
 */
export function extractInstagramScopedId(jid: string | null | undefined): string | null {
  if (typeof jid !== "string") return null;
  const match = INSTAGRAM_ACTIVE_JID_RE.exec(jid.trim());
  return match ? match[1] : null;
}

/**
 * Extrai o @handle normalizado (lowercase, sem @) de um JID pendente `ig-pending:<handle>`.
 */
export function extractInstagramPendingHandle(jid: string | null | undefined): string | null {
  if (typeof jid !== "string") return null;
  const match = INSTAGRAM_PENDING_JID_RE.exec(jid.trim());
  return match ? match[1].toLowerCase() : null;
}

/**
 * Monta um JID ativo canônico do Instagram (`ig:<igsid>`).
 */
export function makeInstagramJid(igsid: string): string {
  const clean = String(igsid || "").trim().replace(/^ig:/i, "").trim();
  if (!/^\d{5,30}$/.test(clean)) {
    throw new Error("IGSID inválido para composição de JID do Instagram.");
  }
  return `ig:${clean}`;
}

/**
 * Monta um JID pendente canônico do Instagram (`ig-pending:<handle>`).
 */
export function makeInstagramPendingJid(handle: string): string {
  const clean = String(handle || "")
    .trim()
    .replace(/^ig-pending:/i, "")
    .replace(/^@+/, "")
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(clean)) {
    throw new Error("Handle inválido para composição de JID pendente do Instagram.");
  }
  return `ig-pending:${clean}`;
}

/**
 * Normaliza qualquer telefone ou JID para o formato padrão do canal:
 * - Instagram: `ig:<igsid>` ou `ig-pending:<handle>`
 * - WhatsApp: `@s.whatsapp.net` ou `@g.us`
 * Ex: "(11) 98765-4321" -> "5511987654321@s.whatsapp.net"
 *     "11987654321"     -> "5511987654321@s.whatsapp.net"
 *     "5511987654321@s.whatsapp.net" -> "5511987654321@s.whatsapp.net"
 *     "ig:17841400123456789" -> "ig:17841400123456789"
 *     "ig-pending:Clinica.Sorriso" -> "ig-pending:clinica.sorriso"
 */
export function normalizeJid(jidOrPhone?: string | null): string | null {
  if (typeof jidOrPhone !== "string") return null;
  const s = jidOrPhone.trim();
  if (!s) return null;

  // Canal Instagram — tratar ANTES das regras de telefone/WhatsApp.
  const igActive = INSTAGRAM_ACTIVE_JID_RE.exec(s);
  if (igActive) return `ig:${igActive[1]}`;
  const igPending = INSTAGRAM_PENDING_RAW_RE.exec(s);
  if (igPending) return `ig-pending:${igPending[1].toLowerCase()}`;
  if (/^ig(?:-pending)?:/i.test(s)) return null;

  if (/^\d+(?:-\d+)?@g\.us$/.test(s)) return s;
  const jid = /^(\d+)(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/.exec(s);
  if (s.includes("@") && !jid) return null;
  if (!jid && !/^\+?[\d\s().-]+$/.test(s)) return null;
  let digits = jid ? jid[1] : s.replace(/\D/g, "");
  if (!/^[1-9]\d{7,14}$/.test(digits)) return null;
  if (!jid && !s.startsWith("+") && (digits.length === 10 || digits.length === 11)) digits = "55" + digits;
  return `${digits}@s.whatsapp.net`;
}

/**
 * Extrai apenas os dígitos do telefone a partir de um JID ou string de telefone.
 * Nunca extrai dígitos de um JID do Instagram (`ig:*` / `ig-pending:*`).
 */
export function extractDigits(jidOrPhone?: string | null): string {
  if (!jidOrPhone) return "";
  if (isInstagramJid(jidOrPhone)) return "";
  return String(jidOrPhone).replace(/@.*$/, "").replace(/\D/g, "");
}

/**
 * Retorna os dígitos do telefone e, para celulares brasileiros (DDI 55),
 * também a variação com/sem o 9º dígito após o DDD.
 * Para JIDs do Instagram, retorna `[]` (nunca gera variantes de telefone BR).
 */
export function getBrazilPhoneVariants(jidOrPhone?: string | null): string[] {
  if (isInstagramJid(jidOrPhone)) return [];
  const raw = extractDigits(jidOrPhone);
  if (raw.length < 8) return raw ? [raw] : [];

  const withCountry = (raw.length === 10 || raw.length === 11) ? `55${raw}` : raw;
  const variants = new Set<string>([raw, withCountry]);

  if (/^55[1-9]\d9[6-9]\d{7}$/.test(withCountry)) {
    variants.add(withCountry.slice(0, 4) + withCountry.slice(5));
  } else if (/^55[1-9]\d[6-9]\d{7}$/.test(withCountry)) {
    variants.add(`${withCountry.slice(0, 4)}9${withCountry.slice(4)}`);
  }

  return Array.from(variants);
}

/**
 * Extrai um JID real (`@s.whatsapp.net`) a partir de `remoteJidAlt`/`senderPn` quando
 * o webhook entrega `remoteJid` mascarado em `@lid`.
 */
export function resolveAlternateWhatsappJid(
  remoteJid?: string | null,
  remoteJidAlt?: string | null,
  senderPn?: string | null,
): string | null {
  if (!remoteJid || isInstagramJid(remoteJid) || !remoteJid.includes("@lid")) return null;
  for (const candidate of [remoteJidAlt, senderPn]) {
    if (!candidate || isInstagramJid(candidate) || candidate.includes("@lid") || candidate.includes("@g.us")) continue;
    const normalized = normalizeJid(candidate);
    if (normalized && normalized.endsWith("@s.whatsapp.net")) return normalized;
  }
  return null;
}

/**
 * Monta todos os identificadores candidatos (JID original + @s.whatsapp.net alternativo + variantes BR)
 * para localizar o lead no CRM mesmo em conversas iniciadas via `@lid` ou variação do 9º dígito.
 * Para JIDs do Instagram, faz early-return com `[jid]` sem gerar variantes WhatsApp.
 */
export function buildLeadJidCandidates(
  remoteJid: string,
  alternateJid?: string | null,
): string[] {
  if (isInstagramJid(remoteJid)) {
    const normalized = normalizeJid(remoteJid) || remoteJid.trim();
    return [normalized];
  }

  const candidates = new Set<string>();
  if (remoteJid) candidates.add(remoteJid);
  if (alternateJid && !isInstagramJid(alternateJid)) candidates.add(alternateJid);
  const phoneSource =
    (alternateJid && !isInstagramJid(alternateJid) ? alternateJid : null) ||
    (remoteJid && !remoteJid.includes("@lid") && !remoteJid.includes("@g.us") ? remoteJid : null);
  if (phoneSource) {
    for (const digits of getBrazilPhoneVariants(phoneSource)) {
      if (digits.length >= 10) {
        candidates.add(digits);
        candidates.add(`${digits}@s.whatsapp.net`);
      }
    }
  }
  return Array.from(candidates);
}
