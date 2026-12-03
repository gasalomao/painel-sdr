import crypto from "node:crypto";
import dns from "node:dns";
import net from "node:net";
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { isPrivateOrLocalHost } from "@/lib/url-guard";

export const PREVIEW_VERIFY_TXT_PREFIX = "painel-preview-verify=";
export const PREVIEW_VERIFY_SUBDOMAIN = "_painel-verify";

export type TenantPreviewDomainStatus = "pending" | "verified" | "failed" | "disabled";

export interface TenantPreviewDomainRecord {
  id: string;
  client_id: string;
  hostname: string;
  verification_token: string;
  status: TenantPreviewDomainStatus;
  verified_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface PreviewDnsInstructions {
  txtHost: string;
  altTxtHost: string;
  txtValue: string;
  cnameHost: string;
  cnameTarget: string | null;
}

export interface PreviewDomainView extends TenantPreviewDomainRecord {
  dnsInstructions: PreviewDnsInstructions;
}

export interface PreviewDnsResolver {
  resolveTxt: (hostname: string) => Promise<string[][]>;
  resolveCname?: (hostname: string) => Promise<string[]>;
}

export interface PreviewDomainOperationResult {
  ok: boolean;
  status: number;
  domain?: PreviewDomainView;
  verified?: boolean;
  error?: string;
  details?: {
    txtMatched: boolean;
    cnameMatched: boolean | null;
    cnameTargets: string[];
  };
}

const RESERVED_LOCAL_TLDS = new Set([
  "localhost",
  "local",
  "internal",
  "localdomain",
  "arpa",
  "lan",
  "home",
  "intranet",
  "corp",
]);

const DEFAULT_DNS_RESOLVER: PreviewDnsResolver = {
  resolveTxt: (hostname: string) => dns.promises.resolveTxt(hostname),
  resolveCname: (hostname: string) => dns.promises.resolveCname(hostname),
};

function getDb(db?: SupabaseClient): SupabaseClient {
  return db ?? supabaseAdmin;
}

export function getAdminAppHostnames(): Set<string> {
  const hosts = new Set<string>();
  const candidates = [
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.APP_URL,
    process.env.SITE_URL,
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL.replace(/^https?:\/\//i, "")}` : null,
  ];
  for (const raw of candidates) {
    const clean = String(raw || "").trim();
    if (!clean) continue;
    try {
      const parsed = new URL(clean);
      if (parsed.hostname) {
        hosts.add(parsed.hostname.toLowerCase());
      }
    } catch {
      /* ignora env malformada */
    }
  }
  return hosts;
}

export function isAdminAppHostname(hostname: string): boolean {
  const clean = String(hostname || "").trim().toLowerCase();
  if (!clean) return false;
  return getAdminAppHostnames().has(clean);
}

/**
 * Valida estritamente um FQDN público para domínio isolado de prévia:
 * rejeita IPv4/IPv6, localhost, .local, .internal, porta, protocolo, path e wildcards.
 */
export function validatePreviewHostname(
  raw: unknown,
): { ok: true; hostname: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "Informe um hostname válido (ex.: previas.suaagencia.com.br)." };
  }

  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return { ok: false, error: "Informe o domínio de prévia." };
  }

  if (
    trimmed.includes("://") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes(":") ||
    trimmed.includes("@") ||
    trimmed.includes("*") ||
    trimmed.includes("[") ||
    trimmed.includes("]") ||
    trimmed.includes("\0") ||
    /\s/.test(trimmed)
  ) {
    return {
      ok: false,
      error: "Informe apenas o domínio (FQDN), sem protocolo, porta, caminho ou espaços.",
    };
  }

  if (trimmed.startsWith(".") || trimmed.endsWith(".") || trimmed.includes("..")) {
    return { ok: false, error: "Hostname inválido." };
  }

  if (trimmed.length < 4 || trimmed.length > 253) {
    return { ok: false, error: "Tamanho de hostname inválido (4 a 253 caracteres)." };
  }

  if (net.isIP(trimmed) !== 0) {
    return { ok: false, error: "Endereços IP não são permitidos como domínio de prévia." };
  }

  const labels = trimmed.split(".");
  if (labels.length < 2) {
    return { ok: false, error: "Informe um domínio completo (FQDN) com pelo menos um ponto." };
  }

  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      return { ok: false, error: "Hostname contém caracteres ou rótulos inválidos." };
    }
  }

  const tld = labels[labels.length - 1];
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9]{2,59})$/.test(tld)) {
    return { ok: false, error: "TLD inválido no domínio informado." };
  }

  if (RESERVED_LOCAL_TLDS.has(tld) || isPrivateOrLocalHost(trimmed)) {
    return {
      ok: false,
      error: "Domínios locais, internos ou reservados não são permitidos.",
    };
  }

  return { ok: true, hostname: trimmed };
}

export function generatePreviewVerificationToken(clientId: string, hostname: string): string {
  const nonce = crypto.randomBytes(16).toString("hex");
  const digest = crypto
    .createHash("sha256")
    .update(`${clientId}:${hostname}:${nonce}`)
    .digest("hex")
    .slice(0, 32);
  return `${PREVIEW_VERIFY_TXT_PREFIX}${digest}`;
}

export function getExpectedCnameTarget(): string | null {
  const explicit = String(process.env.PREVIEW_DOMAIN_CNAME_TARGET || "").trim().toLowerCase();
  if (explicit) return explicit.replace(/\.+$/, "");
  for (const host of getAdminAppHostnames()) {
    return host;
  }
  return null;
}

export function getPreviewDnsInstructions(
  hostname: string,
  verificationToken: string,
): PreviewDnsInstructions {
  return {
    txtHost: `${PREVIEW_VERIFY_SUBDOMAIN}.${hostname}`,
    altTxtHost: hostname,
    txtValue: verificationToken,
    cnameHost: hostname,
    cnameTarget: getExpectedCnameTarget(),
  };
}

function toDomainView(record: TenantPreviewDomainRecord): PreviewDomainView {
  return {
    ...record,
    dnsInstructions: getPreviewDnsInstructions(record.hostname, record.verification_token),
  };
}

function timingSafeTextEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function normalizeTxtEntries(records: string[][]): string[] {
  const out: string[] = [];
  for (const chunks of records) {
    if (!Array.isArray(chunks)) continue;
    const joined = chunks.map((part) => String(part ?? "")).join("").trim();
    if (joined) out.push(joined);
  }
  return out;
}

async function resolveTxtSafe(
  resolver: PreviewDnsResolver,
  hostname: string,
): Promise<string[]> {
  try {
    const rows = await resolver.resolveTxt(hostname);
    return Array.isArray(rows) ? normalizeTxtEntries(rows) : [];
  } catch {
    return [];
  }
}

async function resolveCnameSafe(
  resolver: PreviewDnsResolver,
  hostname: string,
): Promise<string[]> {
  if (typeof resolver.resolveCname !== "function") return [];
  try {
    const rows = await resolver.resolveCname(hostname);
    if (!Array.isArray(rows)) return [];
    return rows
      .map((item) => String(item || "").trim().toLowerCase().replace(/\.+$/, ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export async function listPreviewDomains(
  clientId: string,
  db?: SupabaseClient,
): Promise<{ ok: boolean; domains: PreviewDomainView[]; error?: string }> {
  const cleanClient = String(clientId || "").trim();
  if (!cleanClient) {
    return { ok: false, domains: [], error: "client_id obrigatório." };
  }

  try {
    const { data, error } = await getDb(db)
      .from("tenant_preview_domains")
      .select("id, client_id, hostname, verification_token, status, verified_at, created_at, updated_at")
      .eq("client_id", cleanClient)
      .order("created_at", { ascending: false });

    if (error) {
      return { ok: false, domains: [], error: "Não foi possível carregar os domínios de prévia." };
    }

    const rows = Array.isArray(data) ? (data as TenantPreviewDomainRecord[]) : [];
    return { ok: true, domains: rows.map(toDomainView) };
  } catch {
    return { ok: false, domains: [], error: "Erro ao consultar domínios de prévia." };
  }
}

export async function createPreviewDomain(
  clientId: string,
  hostnameInput: unknown,
  db?: SupabaseClient,
): Promise<PreviewDomainOperationResult> {
  const cleanClient = String(clientId || "").trim();
  if (!cleanClient) {
    return { ok: false, status: 400, error: "client_id obrigatório." };
  }

  const validated = validatePreviewHostname(hostnameInput);
  if (!validated.ok) {
    return { ok: false, status: 400, error: validated.error };
  }

  if (isAdminAppHostname(validated.hostname)) {
    return {
      ok: false,
      status: 400,
      error: "Não é permitido usar o domínio administrativo do painel como domínio isolado de prévia.",
    };
  }

  const verificationToken = generatePreviewVerificationToken(cleanClient, validated.hostname);
  const nowIso = new Date().toISOString();

  try {
    const client = getDb(db);
    // Verifica conflito explícito (além da constraint UNIQUE(hostname) no Postgres)
    const { data: existing } = await client
      .from("tenant_preview_domains")
      .select("id")
      .eq("hostname", validated.hostname)
      .maybeSingle();

    if (existing) {
      return {
        ok: false,
        status: 409,
        error: "Este domínio já está cadastrado. Escolha outro subdomínio exclusivo.",
      };
    }

    const { data, error } = await client
      .from("tenant_preview_domains")
      .insert({
        client_id: cleanClient,
        hostname: validated.hostname,
        verification_token: verificationToken,
        status: "pending",
        verified_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select("id, client_id, hostname, verification_token, status, verified_at, created_at, updated_at")
      .maybeSingle();

    if (error) {
      const code = (error as { code?: string }).code;
      if (code === "23505" || /duplicate|unique/i.test(String(error.message || ""))) {
        return {
          ok: false,
          status: 409,
          error: "Este domínio já está cadastrado. Escolha outro subdomínio exclusivo.",
        };
      }
      return { ok: false, status: 500, error: "Não foi possível cadastrar o domínio de prévia." };
    }

    if (!data) {
      return { ok: false, status: 500, error: "Não foi possível confirmar o cadastro do domínio." };
    }

    return {
      ok: true,
      status: 201,
      domain: toDomainView(data as TenantPreviewDomainRecord),
    };
  } catch {
    return { ok: false, status: 500, error: "Erro ao cadastrar domínio de prévia." };
  }
}

export async function verifyPreviewDomain(
  clientId: string,
  domainId: string,
  options?: {
    dns?: PreviewDnsResolver;
    expectedCnameTarget?: string | null;
    now?: Date;
    db?: SupabaseClient;
  },
): Promise<PreviewDomainOperationResult> {
  const cleanClient = String(clientId || "").trim();
  const cleanId = String(domainId || "").trim();
  if (!cleanClient || !cleanId) {
    return { ok: false, status: 400, error: "Informe o identificador do domínio." };
  }

  const client = getDb(options?.db);
  const { data: row, error: fetchError } = await client
    .from("tenant_preview_domains")
    .select("id, client_id, hostname, verification_token, status, verified_at, created_at, updated_at")
    .eq("id", cleanId)
    .eq("client_id", cleanClient)
    .maybeSingle();

  if (fetchError) {
    return { ok: false, status: 500, error: "Erro ao buscar domínio de prévia." };
  }

  if (!row) {
    return { ok: false, status: 404, error: "Domínio de prévia não encontrado." };
  }

  const domainRow = row as TenantPreviewDomainRecord;
  const validated = validatePreviewHostname(domainRow.hostname);
  if (!validated.ok || isAdminAppHostname(domainRow.hostname)) {
    return { ok: false, status: 400, error: "Hostname inválido ou não permitido." };
  }

  const resolver = options?.dns ?? DEFAULT_DNS_RESOLVER;
  const subTxtHost = `${PREVIEW_VERIFY_SUBDOMAIN}.${domainRow.hostname}`;

  const [subTxtValues, rootTxtValues, cnameTargets] = await Promise.all([
    resolveTxtSafe(resolver, subTxtHost),
    resolveTxtSafe(resolver, domainRow.hostname),
    resolveCnameSafe(resolver, domainRow.hostname),
  ]);

  const allTxtValues = [...subTxtValues, ...rootTxtValues];
  const txtMatched = allTxtValues.some((entry) =>
    timingSafeTextEqual(entry, domainRow.verification_token),
  );

  const hasUnsafeCname = cnameTargets.some((target) => isPrivateOrLocalHost(target));
  const expectedCname =
    options?.expectedCnameTarget !== undefined
      ? String(options.expectedCnameTarget || "").trim().toLowerCase().replace(/\.+$/, "") || null
      : String(process.env.PREVIEW_DOMAIN_CNAME_TARGET || "").trim().toLowerCase().replace(/\.+$/, "") || null;

  let cnameMatched: boolean | null = null;
  if (hasUnsafeCname) {
    cnameMatched = false;
  } else if (expectedCname) {
    cnameMatched = cnameTargets.some((target) => target === expectedCname);
  } else if (cnameTargets.length > 0) {
    cnameMatched = true;
  }

  const verified = txtMatched && !hasUnsafeCname && (expectedCname ? cnameMatched === true : true);
  const nowIso = (options?.now ?? new Date()).toISOString();
  const nextStatus: TenantPreviewDomainStatus = verified ? "verified" : "failed";

  const { data: updated, error: updateError } = await client
    .from("tenant_preview_domains")
    .update({
      status: nextStatus,
      verified_at: verified ? nowIso : null,
      updated_at: nowIso,
    })
    .eq("id", domainRow.id)
    .eq("client_id", cleanClient)
    .select("id, client_id, hostname, verification_token, status, verified_at, created_at, updated_at")
    .maybeSingle();

  if (updateError) {
    return { ok: false, status: 500, error: "Erro ao atualizar status do domínio." };
  }

  const finalRecord = (updated as TenantPreviewDomainRecord | null) ?? {
    ...domainRow,
    status: nextStatus,
    verified_at: verified ? nowIso : null,
    updated_at: nowIso,
  };

  if (!verified) {
    const reason = !txtMatched
      ? `Registro TXT não encontrado ou divergente. Publique ${domainRow.verification_token} em ${subTxtHost} (ou ${domainRow.hostname}).`
      : hasUnsafeCname
        ? "O CNAME do domínio aponta para um destino interno/privado bloqueado."
        : `Registro CNAME não aponta para ${expectedCname}.`;

    return {
      ok: true,
      status: 200,
      verified: false,
      domain: toDomainView(finalRecord),
      error: reason,
      details: { txtMatched, cnameMatched, cnameTargets },
    };
  }

  return {
    ok: true,
    status: 200,
    verified: true,
    domain: toDomainView(finalRecord),
    details: { txtMatched, cnameMatched, cnameTargets },
  };
}

export async function setPreviewDomainDisabled(
  clientId: string,
  domainId: string,
  disabled: boolean,
  db?: SupabaseClient,
): Promise<PreviewDomainOperationResult> {
  const cleanClient = String(clientId || "").trim();
  const cleanId = String(domainId || "").trim();
  if (!cleanClient || !cleanId) {
    return { ok: false, status: 400, error: "Informe o identificador do domínio." };
  }

  const client = getDb(db);
  const { data: row, error: fetchError } = await client
    .from("tenant_preview_domains")
    .select("id, client_id, hostname, verification_token, status, verified_at, created_at, updated_at")
    .eq("id", cleanId)
    .eq("client_id", cleanClient)
    .maybeSingle();

  if (fetchError) {
    return { ok: false, status: 500, error: "Erro ao buscar domínio de prévia." };
  }
  if (!row) {
    return { ok: false, status: 404, error: "Domínio de prévia não encontrado." };
  }

  const nextStatus: TenantPreviewDomainStatus = disabled ? "disabled" : "pending";
  const nowIso = new Date().toISOString();

  const { data: updated, error: updateError } = await client
    .from("tenant_preview_domains")
    .update({
      status: nextStatus,
      verified_at: disabled ? (row as TenantPreviewDomainRecord).verified_at : null,
      updated_at: nowIso,
    })
    .eq("id", cleanId)
    .eq("client_id", cleanClient)
    .select("id, client_id, hostname, verification_token, status, verified_at, created_at, updated_at")
    .maybeSingle();

  if (updateError || !updated) {
    return { ok: false, status: 500, error: "Não foi possível atualizar o domínio." };
  }

  return {
    ok: true,
    status: 200,
    domain: toDomainView(updated as TenantPreviewDomainRecord),
  };
}

export async function deletePreviewDomain(
  clientId: string,
  domainId: string,
  db?: SupabaseClient,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const cleanClient = String(clientId || "").trim();
  const cleanId = String(domainId || "").trim();
  if (!cleanClient || !cleanId) {
    return { ok: false, status: 400, error: "Informe o identificador do domínio." };
  }

  try {
    const client = getDb(db);
    const { data: existing, error: fetchError } = await client
      .from("tenant_preview_domains")
      .select("id")
      .eq("id", cleanId)
      .eq("client_id", cleanClient)
      .maybeSingle();

    if (fetchError) {
      return { ok: false, status: 500, error: "Erro ao localizar domínio de prévia." };
    }
    if (!existing) {
      return { ok: false, status: 404, error: "Domínio de prévia não encontrado." };
    }

    const { error: deleteError } = await client
      .from("tenant_preview_domains")
      .delete()
      .eq("id", cleanId)
      .eq("client_id", cleanClient);

    if (deleteError) {
      return { ok: false, status: 500, error: "Não foi possível remover o domínio de prévia." };
    }

    return { ok: true, status: 200 };
  } catch {
    return { ok: false, status: 500, error: "Erro ao remover domínio de prévia." };
  }
}

/**
 * Busca o domínio próprio verificado (`status = 'verified'`) mais recente do tenant.
 * Fail-open: retorna `null` caso a tabela não exista ou não haja domínio verificado.
 */
export async function getVerifiedPreviewDomainOriginForClient(
  clientId: string,
  db?: SupabaseClient,
): Promise<string | null> {
  const cleanClient = String(clientId || "").trim();
  if (!cleanClient) return null;

  try {
    const { data, error } = await getDb(db)
      .from("tenant_preview_domains")
      .select("hostname")
      .eq("client_id", cleanClient)
      .eq("status", "verified")
      .order("verified_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error || !data) return null;
    const rawHost = (data as { hostname?: unknown }).hostname;
    const validated = validatePreviewHostname(rawHost);
    if (!validated.ok || isAdminAppHostname(validated.hostname)) {
      return null;
    }
    return `https://${validated.hostname}`;
  } catch {
    return null;
  }
}
