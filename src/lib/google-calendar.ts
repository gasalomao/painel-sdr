/**
 * Cliente Google Calendar pra agentes IA com OAuth conectado.
 *
 * Fluxo:
 *   - Cada agent_settings tem `options.google_credentials` (JSON do OAuth Client
 *     do Google Cloud Console) e `options.google_tokens` (refresh + access).
 *   - O usuário conectou via /api/auth/google/url → callback (já existe).
 *   - Aqui criamos um oauth2Client autenticado por agentId. Quando o access_token
 *     expira (Google retorna invalid_grant ou exp passou), refreshamos com o
 *     refresh_token e persistimos os tokens novos em agent_settings.options.
 *
 * Toda função recebe `agentId` e busca os tokens do banco. Idempotente — pode
 * chamar várias vezes na mesma request sem custo de re-autenticação porque o
 * oauth2Client do Google guarda o access_token em memória.
 */

import { google } from "googleapis";
import type { calendar_v3 } from "googleapis";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase_admin";

export const GOOGLE_CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
] as const;

export type GoogleCalendarReturnTo = "/calendario" | "/agente";

export type GoogleOAuthStatePayload = {
  agentId: string;
  clientId: string;
  applyAllAgents: boolean;
  returnTo: GoogleCalendarReturnTo;
};

export type GoogleCalendarEvent = {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  colorId?: string;
  visibility?: string;
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: { email: string; displayName?: string; responseStatus?: string }[];
  htmlLink?: string;
  recurrence?: string[];
  conferenceData?: any;
  organizer?: { email?: string; displayName?: string };
};

/** Falha esperada — caller decide se cai pra fallback ou propaga. */
export class GoogleCalendarError extends Error {
  constructor(message: string, public readonly code: "no_credentials" | "no_tokens" | "refresh_failed" | "api_error", public readonly detail?: unknown) {
    super(message);
    this.name = "GoogleCalendarError";
  }
}

type AgentOptions = {
  google_credentials?: string; // JSON string
  google_tokens?: {
    access_token?: string;
    refresh_token?: string;
    scope?: string;
    token_type?: string;
    expiry_date?: number;
  };
  calendar_connected_email?: string;
  calendar_enabled?: boolean;
  calendar_default_duration?: number;
  calendar_auto_capture?: {
    telefone?: boolean;
    empresa?: boolean;
    necessidade?: boolean;
    necessidade_label?: string;
  };
  app_url?: string;
};

export type ResolvedGoogleCredentials = {
  client_id: string;
  client_secret: string;
  redirect_uri: string;
  isCustom: boolean;
};

function parseSafeOrigin(raw: string | null | undefined): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLocal)) {
      return parsed.origin;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function isLocalOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

/**
 * Extrai com segurança a origem pública da requisição HTTP (respeitando proxies HTTPS).
 */
export function getSafeRequestOrigin(req: {
  headers?: Headers | { get(name: string): string | null };
  nextUrl?: { origin?: string };
}): string | undefined {
  const fwdHost = req.headers?.get("x-forwarded-host")?.split(",")[0]?.trim();
  const fwdProtoRaw = req.headers?.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const host = fwdHost || req.headers?.get("host")?.split(",")[0]?.trim() || "";
  if (host) {
    const hostWithoutPort = host.split(":")[0]?.toLowerCase() || "";
    const isLocalHost = hostWithoutPort === "localhost" || hostWithoutPort === "127.0.0.1";
    const proto = fwdProtoRaw === "http" && isLocalHost ? "http" : "https";
    const candidate = parseSafeOrigin(`${proto}://${host}`);
    if (candidate) return candidate;
  }
  return parseSafeOrigin(req.nextUrl?.origin);
}

export function sanitizeGoogleReturnTo(raw: unknown): GoogleCalendarReturnTo {
  return raw === "/calendario" ? "/calendario" : "/agente";
}

function resolveOAuthStateSecret(): string {
  return process.env.AUTH_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
}

/**
 * Assina um state OAuth com HMAC-SHA256 para prevenir CSRF e IDOR (validade: 10 min).
 */
export function signGoogleOAuthState(params: {
  agentId: string | number;
  clientId: string;
  applyAllAgents?: boolean;
  returnTo?: GoogleCalendarReturnTo;
}): string {
  const secret = resolveOAuthStateSecret();
  if (!secret) throw new Error("AUTH_SECRET não configurado — OAuth Google indisponível");
  const payload = {
    a: String(params.agentId),
    c: String(params.clientId),
    t: Date.now(),
    n: randomBytes(8).toString("hex"),
    all: Boolean(params.applyAllAgents),
    r: sanitizeGoogleReturnTo(params.returnTo),
  };
  const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const mac = createHmac("sha256", secret).update(b64).digest("hex");
  return `${b64}.${mac}`;
}

/**
 * Valida HMAC do state OAuth e devolve payload tipado (ou null se inválido/expirado).
 */
export function verifyGoogleOAuthState(state: string): GoogleOAuthStatePayload | null {
  const secret = resolveOAuthStateSecret();
  if (!secret || !state) return null;
  const dot = state.lastIndexOf(".");
  if (dot < 0) return null;
  const b64 = state.slice(0, dot);
  const macHex = state.slice(dot + 1);
  if (!macHex || macHex.length % 2 !== 0) return null;
  const expected = createHmac("sha256", secret).update(b64).digest("hex");
  if (macHex.length !== expected.length || !/^[0-9a-f]+$/i.test(macHex)) return null;
  const a = Buffer.from(macHex, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(b64, "base64url").toString("utf8")) as {
      a?: unknown;
      c?: unknown;
      t?: unknown;
      all?: unknown;
      r?: unknown;
    };
    if (!payload.a || !payload.c || !payload.t) return null;
    if (Date.now() - Number(payload.t) > 10 * 60 * 1000) return null;
    return {
      agentId: String(payload.a),
      clientId: String(payload.c),
      applyAllAgents: Boolean(payload.all),
      returnTo: sanitizeGoogleReturnTo(payload.r),
    };
  } catch {
    return null;
  }
}

/**
 * Resolve a URL base da aplicação para o redirect_uri do OAuth Google.
 */
export async function resolveAppRedirectUri(requestOrigin?: string): Promise<string> {
  const explicitRedirect = process.env.GOOGLE_CALENDAR_REDIRECT_URI?.trim();
  if (explicitRedirect) {
    try {
      const parsed = new URL(explicitRedirect);
      const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
      if (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLocal)) {
        return explicitRedirect.replace(/\/+$/, "");
      }
    } catch {
      // Ignora override inválido
    }
  }

  const safeRequestOrigin = parseSafeOrigin(requestOrigin);
  const envOrigin = parseSafeOrigin(process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL);
  const hasRemoteRequestOrigin = Boolean(safeRequestOrigin && !isLocalOrigin(safeRequestOrigin));

  let appUrl: string | undefined =
    envOrigin && (!isLocalOrigin(envOrigin) || !hasRemoteRequestOrigin) ? envOrigin : undefined;

  if (!appUrl && supabaseAdmin) {
    try {
      const { data: pubSetting } = await supabaseAdmin
        .from("app_settings")
        .select("value")
        .eq("key", "public_url")
        .maybeSingle();
      if (typeof pubSetting?.value === "string") {
        appUrl = parseSafeOrigin(pubSetting.value);
      }
    } catch { }
  }
  if (!appUrl && supabaseAdmin) {
    try {
      const { data: config } = await supabaseAdmin
        .from("ai_organizer_config")
        .select("app_url")
        .eq("id", 1)
        .maybeSingle();
      if (typeof config?.app_url === "string") {
        appUrl = parseSafeOrigin(config.app_url);
      }
    } catch { }
  }
  if (!appUrl && safeRequestOrigin) {
    appUrl = safeRequestOrigin;
  }
  if (!appUrl) appUrl = envOrigin || "http://localhost:3000";
  return `${appUrl.replace(/\/+$/, "")}/api/auth/callback/google`;
}

function formatAllDayDateInTz(value: Date | string, timeZone: string): string {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return value.trim();
  }
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(value));
}

async function lookupDbGoogleOAuthCredentials(table: "app_settings" | "system_config"): Promise<{
  client_id: string;
  client_secret: string;
} | null> {
  if (!supabaseAdmin) return null;
  try {
    const query = supabaseAdmin.from(table).select("key, value") as unknown as {
      in?: (col: string, vals: string[]) => Promise<{ data?: Array<{ key?: string; value?: string }> | null }>;
    };
    if (typeof query.in !== "function") return null;
    const { data } = await query.in("key", ["google_client_id", "google_client_secret"]);
    const map: Record<string, string> = {};
    for (const row of data || []) {
      if (row?.key && typeof row?.value === "string") {
        map[row.key] = row.value.trim();
      }
    }
    if (map.google_client_id && map.google_client_secret) {
      return {
        client_id: map.google_client_id,
        client_secret: map.google_client_secret,
      };
    }
  } catch {
    // Tabela ou mock indisponível
  }
  return null;
}

/**
 * Resolve as credenciais do Google OAuth.
 * Prioridade:
 *   1. Credenciais customizadas do próprio agente (se o usuário colou JSON).
 *   2. Variáveis de ambiente globais do servidor (GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET) -> 1 clique sem JSON!
 *   3. Configuração central em `app_settings` no banco de dados (admin).
 *   4. Fallback legado em `system_config` caso exista no ambiente.
 */
export async function resolveGoogleCredentials(
  agentOptions?: AgentOptions | null,
  opts?: { requestOrigin?: string },
): Promise<ResolvedGoogleCredentials | null> {
  const requestOrigin = opts?.requestOrigin;

  // 1. JSON customizado no agente (compatibilidade total com agentes já existentes)
  if (agentOptions?.google_credentials) {
    try {
      const parsed = typeof agentOptions.google_credentials === "string"
        ? JSON.parse(agentOptions.google_credentials)
        : agentOptions.google_credentials;
      const creds = parsed?.web || parsed?.installed;
      if (creds?.client_id && creds?.client_secret) {
        const appUrl = (process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || requestOrigin || "").replace(/\/+$/, "");
        const redirect_uris: string[] = Array.isArray(creds.redirect_uris) ? creds.redirect_uris : [];
        const redirect_uri = appUrl
          ? redirect_uris.find((r) => r.startsWith(appUrl)) || redirect_uris[0] || await resolveAppRedirectUri(requestOrigin)
          : redirect_uris[0] || await resolveAppRedirectUri(requestOrigin);
        return {
          client_id: creds.client_id,
          client_secret: creds.client_secret,
          redirect_uri,
          isCustom: true,
        };
      }
    } catch { }
  }

  // 2. Variáveis de ambiente da plataforma (.env / Easypanel)
  const envClientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const envClientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (envClientId && envClientSecret) {
    const redirect_uri = await resolveAppRedirectUri(requestOrigin);
    return {
      client_id: envClientId,
      client_secret: envClientSecret,
      redirect_uri,
      isCustom: false,
    };
  }

  // 3 & 4. app_settings (oficial) e fallback legado system_config no banco
  const dbCreds =
    (await lookupDbGoogleOAuthCredentials("app_settings")) ||
    (await lookupDbGoogleOAuthCredentials("system_config"));
  if (dbCreds) {
    const redirect_uri = await resolveAppRedirectUri(requestOrigin);
    return {
      client_id: dbCreds.client_id,
      client_secret: dbCreds.client_secret,
      redirect_uri,
      isCustom: false,
    };
  }

  return null;
}

/**
 * Gera a URL de autorização OAuth do Google para o agente informado.
 */
export async function buildGoogleCalendarAuthUrl(params: {
  agentId: string | number;
  clientId: string;
  agentOptions?: AgentOptions | null;
  applyAllAgents?: boolean;
  returnTo?: GoogleCalendarReturnTo;
  requestOrigin?: string;
}): Promise<{ url: string; redirectUri: string; isCustom: boolean } | null> {
  const creds = await resolveGoogleCredentials(params.agentOptions, {
    requestOrigin: params.requestOrigin,
  });
  if (!creds) return null;

  const oauth2Client = new google.auth.OAuth2(
    creds.client_id,
    creds.client_secret,
    creds.redirect_uri,
  );
  const state = signGoogleOAuthState({
    agentId: params.agentId,
    clientId: params.clientId,
    applyAllAgents: params.applyAllAgents,
    returnTo: params.returnTo,
  });

  const url = oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: true,
    scope: [...GOOGLE_CALENDAR_SCOPES],
    state,
  });

  return {
    url,
    redirectUri: creds.redirect_uri,
    isCustom: creds.isCustom,
  };
}

/**
 * Monta atualização completa do agente quando Google Calendar é conectado:
 * preserva refresh_token anterior se omitido, ativa MCP (`calendar_enabled: true`)
 * e ativa sincronização (`is_scheduler: true` + defaults em `scheduler_config`).
 */
export function buildConnectedCalendarUpdate(
  existingAgent: {
    options?: Record<string, unknown> | null;
    scheduler_config?: Record<string, unknown> | null;
  },
  tokens: Record<string, unknown>,
  email?: string | null,
): {
  options: Record<string, unknown>;
  is_scheduler: true;
  scheduler_config: Record<string, unknown>;
  refreshToken: string | null;
} {
  const existingOpts =
    existingAgent.options && typeof existingAgent.options === "object"
      ? { ...existingAgent.options }
      : {};
  const existingTokens =
    existingOpts.google_tokens && typeof existingOpts.google_tokens === "object"
      ? (existingOpts.google_tokens as Record<string, unknown>)
      : {};
  const existingSched =
    existingAgent.scheduler_config && typeof existingAgent.scheduler_config === "object"
      ? { ...existingAgent.scheduler_config }
      : {};

  const incomingRefresh =
    typeof tokens.refresh_token === "string" && tokens.refresh_token.trim()
      ? tokens.refresh_token.trim()
      : null;
  const fallbackRefresh =
    typeof existingTokens.refresh_token === "string" && existingTokens.refresh_token.trim()
      ? existingTokens.refresh_token.trim()
      : null;
  const refreshToken = incomingRefresh || fallbackRefresh;

  const mergedTokens: Record<string, unknown> = {
    ...existingTokens,
    ...tokens,
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
  };

  const defaultDuration = Number(existingOpts.calendar_default_duration) || 30;
  const existingAutoCapture =
    existingOpts.calendar_auto_capture && typeof existingOpts.calendar_auto_capture === "object"
      ? (existingOpts.calendar_auto_capture as Record<string, unknown>)
      : {};

  const existingEmail =
    typeof existingOpts.calendar_connected_email === "string" && existingOpts.calendar_connected_email.trim()
      ? existingOpts.calendar_connected_email.trim()
      : null;
  const cleanEmail =
    typeof email === "string" && email.trim() ? email.trim() : existingEmail;

  const options: Record<string, unknown> = {
    ...existingOpts,
    google_tokens: mergedTokens,
    calendar_connected_email: cleanEmail,
    calendar_enabled: true,
    calendar_default_duration: defaultDuration,
    calendar_auto_capture: {
      telefone: existingAutoCapture.telefone ?? true,
      empresa: existingAutoCapture.empresa ?? true,
      necessidade: existingAutoCapture.necessidade ?? true,
      ...(typeof existingAutoCapture.necessidade_label === "string"
        ? { necessidade_label: existingAutoCapture.necessidade_label }
        : {}),
    },
  };

  const scheduler_config: Record<string, unknown> = {
    calendar_id:
      typeof existingSched.calendar_id === "string" && existingSched.calendar_id.trim()
        ? existingSched.calendar_id.trim()
        : "primary",
    default_duration_minutes:
      Number(existingSched.default_duration_minutes) || defaultDuration,
    ...existingSched,
  };

  return {
    options,
    is_scheduler: true,
    scheduler_config,
    refreshToken,
  };
}

export function isInvalidGrantError(err: unknown): boolean {
  const rec = (err && typeof err === "object" ? err : null) as
    | {
      message?: unknown;
      response?: { data?: { error?: unknown; error_description?: unknown } };
    }
    | null;
  const hay = [
    err instanceof Error ? err.message : String(err || ""),
    String(rec?.message || ""),
    String(rec?.response?.data?.error || ""),
    String(rec?.response?.data?.error_description || ""),
  ].join(" ");
  return /invalid_grant/i.test(hay);
}

/**
 * Cria um OAuth2 client autenticado a partir das opções do agente.
 * Usado tanto pelas rotas do calendário quanto diretamente pelas ferramentas
 * MCP da IA (schedule_google_calendar, check_google_calendar_availability, etc).
 */
export async function getOAuthClientForAgentOptions(
  agentId: number | null | undefined,
  opts: AgentOptions,
  onTokenUpdate?: (tokens: any) => Promise<void>
) {
  if (!opts.google_tokens?.refresh_token) {
    throw new GoogleCalendarError("Agente ainda não autenticou no Google (sem refresh_token)", "no_tokens");
  }

  const creds = await resolveGoogleCredentials(opts);
  if (!creds) {
    throw new GoogleCalendarError(
      "Credenciais do Google não configuradas no servidor (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) nem no agente.",
      "no_credentials"
    );
  }

  const oauth2 = new google.auth.OAuth2(creds.client_id, creds.client_secret, creds.redirect_uri);
  oauth2.setCredentials(opts.google_tokens);

  oauth2.on("tokens", async (tokens) => {
    try {
      if (agentId && supabaseAdmin) {
        const { data: freshAgent } = await supabaseAdmin
          .from("agent_settings")
          .select("options")
          .eq("id", agentId)
          .maybeSingle();
        const freshOpts = ((freshAgent?.options as AgentOptions | undefined) || opts) as AgentOptions;
        const merged = { ...(freshOpts.google_tokens || opts.google_tokens || {}), ...tokens };
        const newOptions = { ...freshOpts, google_tokens: merged };
        await supabaseAdmin
          .from("agent_settings")
          .update({ options: newOptions })
          .eq("id", agentId);
        const { invalidateAgentConfigCache } = await import("@/lib/agent-config-cache");
        invalidateAgentConfigCache(agentId);
      }
      if (onTokenUpdate) await onTokenUpdate(tokens);
    } catch (e) {
      console.warn(`[google-calendar] falha ao persistir refresh tokens do agente ${agentId}:`, (e as Error).message);
    }
  });

  return oauth2;
}

/**
 * Cria um OAuth2 client autenticado pra esse agente. Persiste tokens novos
 * automaticamente quando o Google emitir refresh.
 */
export async function getOAuthClient(agentId: number) {
  if (!supabaseAdmin) throw new GoogleCalendarError("Supabase admin indisponível", "no_credentials");

  const { data: agent } = await supabaseAdmin
    .from("agent_settings")
    .select("id, options")
    .eq("id", agentId)
    .maybeSingle();

  if (!agent) throw new GoogleCalendarError(`Agente ${agentId} não encontrado`, "no_credentials");

  const opts = (agent.options || {}) as AgentOptions;
  return getOAuthClientForAgentOptions(agentId, opts);
}

function calendarClient(oauth2: any): calendar_v3.Calendar {
  return google.calendar({ version: "v3", auth: oauth2 });
}

// ============================================================================
// CRUD
// ============================================================================

export type CreateEventInput = {
  agentId: number;
  calendarId?: string;
  title: string;
  description?: string;
  startAt: Date | string;
  endAt: Date | string;
  timeZone?: string;
  /** Lista de emails (string[]) OU objetos { email, displayName? } */
  attendees?: Array<string | { email: string; displayName?: string }>;
  location?: string;
  allDay?: boolean;
  visibility?: "default" | "public" | "private" | "confidential";
  colorId?: string;
  /** Cria evento recorrente — array de RRULE Google ("RRULE:FREQ=WEEKLY;COUNT=10") */
  recurrence?: string[];
  /** Cria Google Meet automaticamente quando true */
  createMeet?: boolean;
};

export async function createCalendarEvent(input: CreateEventInput): Promise<GoogleCalendarEvent> {
  const oauth2 = await getOAuthClient(input.agentId);
  const cal = calendarClient(oauth2);
  const calendarId = input.calendarId || "primary";
  const tz = input.timeZone || "America/Sao_Paulo";

  // Normaliza attendees: aceita string[] OU {email,displayName}[]
  const attendees = input.attendees?.map(a =>
    typeof a === "string" ? { email: a } : { email: a.email, displayName: a.displayName }
  );

  // Datas dia-inteiro usam `date` (sem dateTime) no fuso local (BRT por padrão).
  const start = input.allDay
    ? { date: formatAllDayDateInTz(input.startAt, tz) }
    : { dateTime: new Date(input.startAt).toISOString(), timeZone: tz };
  const end = input.allDay
    ? { date: formatAllDayDateInTz(input.endAt, tz) }
    : { dateTime: new Date(input.endAt).toISOString(), timeZone: tz };

  try {
    const res = await cal.events.insert({
      calendarId,
      sendUpdates: attendees && attendees.length > 0 ? "all" : "none",
      conferenceDataVersion: input.createMeet ? 1 : 0,
      requestBody: {
        summary: input.title,
        description: input.description,
        location: input.location,
        visibility: input.visibility,
        colorId: input.colorId,
        recurrence: input.recurrence,
        start,
        end,
        attendees,
        conferenceData: input.createMeet
          ? {
            createRequest: {
              requestId: `meet-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              conferenceSolutionKey: { type: "hangoutsMeet" },
            },
          }
          : undefined,
      },
    });
    return res.data as GoogleCalendarEvent;
  } catch (e: any) {
    const expired = e?.code === 401 || isInvalidGrantError(e);
    throw new GoogleCalendarError(
      expired
        ? "Token do Google Calendar expirado ou revogado (invalid_grant). Reconecte a conta Google deste agente."
        : `Falha ao criar evento no Google: ${e?.message || e}`,
      expired ? "refresh_failed" : "api_error",
      e?.errors
    );
  }
}

export type ListEventsInput = {
  agentId: number;
  calendarId?: string;
  timeMin?: Date | string;
  timeMax?: Date | string;
  maxResults?: number;
};

export async function listCalendarEvents(input: ListEventsInput): Promise<GoogleCalendarEvent[]> {
  const oauth2 = await getOAuthClient(input.agentId);
  const cal = calendarClient(oauth2);
  const calendarId = input.calendarId || "primary";
  try {
    const res = await cal.events.list({
      calendarId,
      timeMin: input.timeMin ? new Date(input.timeMin).toISOString() : undefined,
      timeMax: input.timeMax ? new Date(input.timeMax).toISOString() : undefined,
      maxResults: input.maxResults || 50,
      singleEvents: true,
      showDeleted: true,
      orderBy: "startTime",
    });
    return (res.data.items || []) as GoogleCalendarEvent[];
  } catch (e: any) {
    const expired = e?.code === 401 || isInvalidGrantError(e);
    throw new GoogleCalendarError(
      expired
        ? "Token do Google Calendar expirado ou revogado (invalid_grant). Reconecte a conta Google deste agente."
        : `Falha ao listar eventos: ${e?.message || e}`,
      expired ? "refresh_failed" : "api_error",
      e?.errors,
    );
  }
}

export type UpdateEventInput = {
  agentId: number;
  calendarId?: string;
  eventId: string;
  title?: string;
  description?: string;
  startAt?: Date | string;
  endAt?: Date | string;
  timeZone?: string;
  location?: string;
  allDay?: boolean;
  visibility?: "default" | "public" | "private" | "confidential";
  colorId?: string;
  attendees?: Array<string | { email: string; displayName?: string }>;
  recurrence?: string[];
  /** Cria Google Meet no evento já existente (exige conferenceDataVersion=1) */
  createMeet?: boolean;
};

export async function updateCalendarEvent(input: UpdateEventInput): Promise<GoogleCalendarEvent> {
  const oauth2 = await getOAuthClient(input.agentId);
  const cal = calendarClient(oauth2);
  const calendarId = input.calendarId || "primary";
  const tz = input.timeZone || "America/Sao_Paulo";

  const patch: any = {};
  if (input.title !== undefined) patch.summary = input.title;
  if (input.description !== undefined) patch.description = input.description;
  if (input.location !== undefined) patch.location = input.location;
  if (input.visibility !== undefined) patch.visibility = input.visibility;
  if (input.colorId !== undefined) patch.colorId = input.colorId;
  if (input.recurrence !== undefined) patch.recurrence = input.recurrence;
  if (input.startAt) {
    patch.start = input.allDay
      ? { date: formatAllDayDateInTz(input.startAt, tz) }
      : { dateTime: new Date(input.startAt).toISOString(), timeZone: tz };
  }
  if (input.endAt) {
    patch.end = input.allDay
      ? { date: formatAllDayDateInTz(input.endAt, tz) }
      : { dateTime: new Date(input.endAt).toISOString(), timeZone: tz };
  }
  if (input.attendees !== undefined) {
    patch.attendees = input.attendees.map(a =>
      typeof a === "string" ? { email: a } : { email: a.email, displayName: a.displayName }
    );
  }

  // Google Meet em evento já existente: o conferenceData só é aplicado se
  // conferenceDataVersion=1 for enviado no patch.
  if (input.createMeet) {
    patch.conferenceData = {
      createRequest: {
        requestId: `meet-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        conferenceSolutionKey: { type: "hangoutsMeet" },
      },
    };
  }

  try {
    const res = await cal.events.patch({
      calendarId,
      eventId: input.eventId,
      sendUpdates: patch.attendees?.length ? "all" : "none",
      conferenceDataVersion: input.createMeet ? 1 : undefined,
      requestBody: patch,
    });
    return res.data as GoogleCalendarEvent;
  } catch (e: any) {
    const expired = e?.code === 401 || isInvalidGrantError(e);
    throw new GoogleCalendarError(
      expired
        ? "Token do Google Calendar expirado ou revogado (invalid_grant). Reconecte a conta Google deste agente."
        : `Falha ao atualizar evento: ${e?.message || e}`,
      expired ? "refresh_failed" : "api_error",
      e?.errors,
    );
  }
}

export async function cancelCalendarEvent(agentId: number, eventId: string, calendarId = "primary"): Promise<void> {
  const oauth2 = await getOAuthClient(agentId);
  const cal = calendarClient(oauth2);
  try {
    await cal.events.delete({ calendarId, eventId });
  } catch (e: any) {
    // 410 (Gone) = já deletado. Não-fatal.
    if (e?.code === 410) return;
    const expired = e?.code === 401 || isInvalidGrantError(e);
    throw new GoogleCalendarError(
      expired
        ? "Token do Google Calendar expirado ou revogado (invalid_grant). Reconecte a conta Google deste agente."
        : `Falha ao cancelar evento: ${e?.message || e}`,
      expired ? "refresh_failed" : "api_error",
      e?.errors,
    );
  }
}

/**
 * Checa se o agente tem OAuth Google configurado (sem fazer chamada de rede).
 * Útil pra UI mostrar "Conectado / Não conectado" e pro worker decidir
 * se deve tentar sincronizar.
 */
export async function hasCalendarConnected(agentId: number): Promise<{
  connected: boolean;
  email?: string;
  reason?: "no_credentials" | "no_tokens";
}> {
  if (!supabaseAdmin) return { connected: false, reason: "no_credentials" };
  const { data: agent } = await supabaseAdmin
    .from("agent_settings")
    .select("options")
    .eq("id", agentId)
    .maybeSingle();
  const opts = (agent?.options || {}) as AgentOptions;
  if (!opts.google_tokens?.refresh_token) return { connected: false, reason: "no_tokens" };
  const creds = await resolveGoogleCredentials(opts);
  if (!creds) return { connected: false, reason: "no_credentials" };
  return { connected: true, email: opts.calendar_connected_email };
}
