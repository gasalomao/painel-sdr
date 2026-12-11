import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import {
  isKnownBrokenOrTextOnlyAutonomousModel,
  isModelCompatibleWithOpenCode,
} from "@/lib/sites/autonomous-models";
import { patchLeadBusinessDetails } from "@/lib/sites/worker-telemetry";
import {
  asRecord,
  hasRealWhatsApp,
  isValidModelRefSyntax,
  jsonNoStore,
  nonEmptyString,
  normalizeBrazilianWhatsAppJid,
  parsePositiveLeadId,
  readJsonObject,
  requireSitesAdmin,
  validateGoogleMapsUrl,
} from "@/lib/sites/sites-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type GenerateMode = "existing_lead" | "maps_url";
type ThemePreference = "auto" | "light" | "dark";

const VALID_THEME_PREFERENCES = new Set<ThemePreference>(["auto", "light", "dark"]);

function stripControlChars(raw: string): string {
  return raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim();
}

function inferBusinessNameFromMapsUrl(mapsUrl: string): string {
  try {
    const parsed = new URL(mapsUrl);
    const match = /\/maps\/place\/([^/?#]+)/i.exec(parsed.pathname);
    if (match?.[1]) {
      const decoded = decodeURIComponent(match[1].replace(/\+/g, " ")).trim();
      const cleaned = stripControlChars(decoded).slice(0, 140);
      if (cleaned) return cleaned;
    }
  } catch {
    // fallback abaixo
  }
  return "Prévia Google Maps";
}

function buildPreviewJobPayload(params: {
  runId: string;
  testMode: boolean;
  createdForPreview: boolean;
  overrideModel: string;
  extraNote: string;
  themePreference: ThemePreference;
  nowIso: string;
}): Record<string, unknown> {
  return {
    runId: params.runId,
    cancelRequested: false,
    cancelledAt: null,
    priority: "immediate",
    origin: "manual",
    createdForPreview: params.createdForPreview,
    manualOverride: true,
    testMode: params.testMode,
    ...(params.overrideModel ? { overrideModel: params.overrideModel } : {}),
    ...(params.extraNote ? { extraNote: params.extraNote } : {}),
    themePreference: params.themePreference,
    requestedAt: params.nowIso,
    current_stage: null,
    stages: {},
  };
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireSitesAdmin(req, { mutation: true });
  if (!auth.ok) return auth.response;

  const parsedBody = await readJsonObject(req, 32 * 1024);
  if (!parsedBody.ok) return parsedBody.response;

  const body = parsedBody.body;
  const rawMode = nonEmptyString(body.mode);
  if (rawMode !== "existing_lead" && rawMode !== "maps_url") {
    return jsonNoStore(
      { ok: false, error: "Modo inválido. Use 'existing_lead' ou 'maps_url'." },
      400,
    );
  }
  const mode: GenerateMode = rawMode;

  // testMode é true por padrão (fail-safe contra disparo acidental no WhatsApp)
  const requestedTestMode =
    body.testMode === undefined || body.testMode === null
      ? true
      : typeof body.testMode === "boolean"
        ? body.testMode
        : null;

  if (requestedTestMode === null) {
    return jsonNoStore({ ok: false, error: "testMode deve ser booleano." }, 400);
  }

  let overrideModel = "";
  if (body.overrideModel !== undefined && body.overrideModel !== null) {
    if (typeof body.overrideModel !== "string") {
      return jsonNoStore({ ok: false, error: "overrideModel deve ser uma string." }, 400);
    }
    overrideModel = body.overrideModel.trim();
    if (overrideModel) {
      if (!isValidModelRefSyntax(overrideModel)) {
        return jsonNoStore({ ok: false, error: "Referência de overrideModel inválida." }, 400);
      }
      if (
        isKnownBrokenOrTextOnlyAutonomousModel(overrideModel) ||
        /baidu\/ernie-5\.5-flash-preview|ernie-5\.5/i.test(overrideModel)
      ) {
        return jsonNoStore(
          {
            ok: false,
            error: `Modelo "${overrideModel}" não é compatível com o OpenCode (sem suporte confiável a visão/ferramentas).`,
          },
          400,
        );
      }
      const compat = isModelCompatibleWithOpenCode(overrideModel);
      if (!compat.ok) {
        return jsonNoStore(
          {
            ok: false,
            error: compat.reason || `Modelo "${overrideModel}" não é compatível com o OpenCode.`,
          },
          400,
        );
      }
    }
  }

  let extraNote = "";
  if (body.extraNote !== undefined && body.extraNote !== null) {
    if (typeof body.extraNote !== "string") {
      return jsonNoStore({ ok: false, error: "extraNote deve ser uma string." }, 400);
    }
    extraNote = stripControlChars(body.extraNote).slice(0, 1000);
  }

  let themePreference: ThemePreference = "auto";
  if (body.themePreference !== undefined && body.themePreference !== null && body.themePreference !== "") {
    if (
      typeof body.themePreference !== "string" ||
      !VALID_THEME_PREFERENCES.has(body.themePreference.trim() as ThemePreference)
    ) {
      return jsonNoStore(
        { ok: false, error: "themePreference inválido. Use 'auto', 'light' ou 'dark'." },
        400,
      );
    }
    themePreference = body.themePreference.trim() as ThemePreference;
  }

  const { clientId } = auth.ctx;
  const nowIso = new Date().toISOString();

  if (mode === "existing_lead") {
    const leadId = parsePositiveLeadId(body.leadId);
    if (!leadId) {
      return jsonNoStore({ ok: false, error: "Informe um leadId inteiro positivo." }, 400);
    }

    const { data: leadRow, error: leadErr } = await supabaseAdmin
      .from("leads_extraidos")
      .select("id, nome_negocio, ramo_negocio, telefone, remoteJid, previa_status")
      .eq("id", leadId)
      .eq("client_id", clientId)
      .maybeSingle();

    if (leadErr) {
      return jsonNoStore({ ok: false, error: "Erro ao localizar lead." }, 503);
    }
    if (!leadRow) {
      return jsonNoStore({ ok: false, error: "Lead não encontrado neste tenant." }, 404);
    }

    const rec = asRecord(leadRow);
    const leadHasWhatsApp = hasRealWhatsApp({
      telefone: rec.telefone,
      remoteJid: rec.remoteJid,
    });
    const effectiveTestMode = leadHasWhatsApp ? requestedTestMode : true;

    const runId = crypto.randomUUID();
    const previewJob = buildPreviewJobPayload({
      runId,
      testMode: effectiveTestMode,
      createdForPreview: false,
      overrideModel,
      extraNote,
      themePreference,
      nowIso,
    });

    // Persiste preview_job ANTES de mudar previa_status para PREVIA_SOLICITADA (evita race com o worker)
    await patchLeadBusinessDetails(leadId, clientId, (current) => ({
      ...current,
      preview_retry_after: null,
      preview_job: previewJob,
    }));

    const { error: updateErr } = await supabaseAdmin
      .from("leads_extraidos")
      .update({
        previa_status: "PREVIA_SOLICITADA",
        previa_solicitada_em: nowIso,
        previa_error: null,
        previa_tentativas: 0,
        updated_at: nowIso,
      })
      .eq("id", leadId)
      .eq("client_id", clientId);

    if (updateErr) {
      return jsonNoStore({ ok: false, error: "Não foi possível enfileirar a prévia do lead." }, 500);
    }

    return jsonNoStore({
      ok: true,
      leadId,
      runId,
      mode,
      testMode: effectiveTestMode,
      hasWhatsApp: leadHasWhatsApp,
      previaStatus: "PREVIA_SOLICITADA",
      requestedAt: nowIso,
    });
  }

  // mode === "maps_url"
  const validatedMaps = validateGoogleMapsUrl(body.mapsUrl);
  if (!validatedMaps.ok) {
    return jsonNoStore({ ok: false, error: validatedMaps.error }, 400);
  }

  if (body.businessName !== undefined && body.businessName !== null && typeof body.businessName !== "string") {
    return jsonNoStore({ ok: false, error: "businessName deve ser uma string." }, 400);
  }
  if (body.niche !== undefined && body.niche !== null && typeof body.niche !== "string") {
    return jsonNoStore({ ok: false, error: "niche deve ser uma string." }, 400);
  }
  if (body.phone !== undefined && body.phone !== null && typeof body.phone !== "string") {
    return jsonNoStore({ ok: false, error: "phone deve ser uma string." }, 400);
  }

  const businessName =
    stripControlChars(typeof body.businessName === "string" ? body.businessName : "").slice(0, 140) ||
    inferBusinessNameFromMapsUrl(validatedMaps.url);
  const niche =
    stripControlChars(typeof body.niche === "string" ? body.niche : "").slice(0, 100) ||
    "Serviços Locais";
  const rawPhone = stripControlChars(typeof body.phone === "string" ? body.phone : "").slice(0, 30);

  const normalizedJid = rawPhone ? normalizeBrazilianWhatsAppJid(rawPhone) : null;
  if (rawPhone && !normalizedJid) {
    return jsonNoStore(
      { ok: false, error: "Telefone inválido. Informe DDD + número (ex.: 11999998888)." },
      400,
    );
  }

  const remoteJid = normalizedJid ?? `test-preview-${Date.now()}@local`;
  const leadHasWhatsApp = Boolean(normalizedJid);
  const effectiveTestMode = leadHasWhatsApp ? requestedTestMode : true;

  const runId = crypto.randomUUID();
  const previewJob = buildPreviewJobPayload({
    runId,
    testMode: effectiveTestMode,
    createdForPreview: true,
    overrideModel,
    extraNote,
    themePreference,
    nowIso,
  });

  // Cria lead avulso sem vincular a nenhuma campanha prospeccao_sites
  const { data: insertedLead, error: insertErr } = await supabaseAdmin
    .from("leads_extraidos")
    .insert({
      client_id: clientId,
      remoteJid,
      nome_negocio: businessName,
      ramo_negocio: niche,
      telefone: rawPhone || null,
      maps_url: validatedMaps.url,
      status: "novo",
      previa_status: "PREVIA_SOLICITADA",
      previa_solicitada_em: nowIso,
      previa_error: null,
      previa_tentativas: 0,
      business_details: {
        preview_retry_after: null,
        preview_job: previewJob,
      },
      updated_at: nowIso,
    })
    .select("id")
    .single();

  if (insertErr || !insertedLead) {
    return jsonNoStore(
      { ok: false, error: "Não foi possível criar o lead avulso para geração da prévia." },
      500,
    );
  }

  const createdLeadId = parsePositiveLeadId(asRecord(insertedLead).id);
  if (!createdLeadId) {
    return jsonNoStore({ ok: false, error: "ID do lead criado inválido." }, 500);
  }

  return jsonNoStore(
    {
      ok: true,
      leadId: createdLeadId,
      runId,
      mode,
      testMode: effectiveTestMode,
      hasWhatsApp: leadHasWhatsApp,
      previaStatus: "PREVIA_SOLICITADA",
      requestedAt: nowIso,
    },
    201,
  );
}
