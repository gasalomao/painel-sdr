import { NextRequest, NextResponse } from "next/server";
import { parseISO } from "date-fns/parseISO";
import {
  extractFullLeadCrmDossier,
  extractLeadCrmSummary,
  validateAndNormalizeCrmProfilePatch,
} from "@/lib/crm-lead-profile";
import {
  normalizeLeadReferral,
  normalizeServiceInterestTags,
  type CrmServiceTagKey,
  type LeadReferralInfo,
} from "@/lib/proposals";
import { requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { getPhotoJid } from "@/lib/whatsapp-photo-utils";
import { readPhotoCache } from "@/lib/whatsapp-photos";

export const dynamic = "force-dynamic";

function isMissingColumnError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return (
    err.code === "PGRST204" ||
    /column .* does not exist/i.test(String(err.message || "")) ||
    /Could not find the .* column/i.test(String(err.message || ""))
  );
}

function parseProposalValue(raw: unknown): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined || raw === "") {
    return { ok: true, value: null };
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0 || raw > 100_000_000) {
      return { ok: false, error: "Valor da proposta inválido." };
    }
    return { ok: true, value: Number(raw.toFixed(2)) };
  }
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/[R$\s]/g, "");
    if (!cleaned) return { ok: true, value: null };
    const normalized =
      cleaned.includes(",") && cleaned.includes(".")
        ? cleaned.replace(/\./g, "").replace(",", ".")
        : cleaned.includes(",")
          ? cleaned.replace(",", ".")
          : cleaned;
    const num = Number(normalized);
    if (!Number.isFinite(num) || num < 0 || num > 100_000_000) {
      return { ok: false, error: "Valor da proposta inválido." };
    }
    return { ok: true, value: Number(num.toFixed(2)) };
  }
  return { ok: false, error: "Valor da proposta deve ser numérico." };
}

function resolveLeadProposalValue(lead: Record<string, unknown>): number | null {
  const direct = parseProposalValue(lead.valor_proposta);
  if (direct.ok && direct.value !== null) return direct.value;
  const bd =
    lead.business_details && typeof lead.business_details === "object" && !Array.isArray(lead.business_details)
      ? (lead.business_details as Record<string, unknown>)
      : null;
  const fromBd = parseProposalValue(bd?.valor_proposta);
  return fromBd.ok ? fromBd.value : null;
}

/**
 * GET /api/leads/[id]/crm
 * Retorna dados detalhados do lead + dossiê enriquecido para a Ficha / CRM
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;
    const denied = requireFeatureAccess(auth, ["leads", "chat", "dashboard"]);
    if (denied) return denied;
    const canUseB2bDossier = requireFeatureAccess(auth, ["prospeccao_sites", "b2b_enrichment"]) === null;

    const { id } = await context.params;
    if (!id) {
      return NextResponse.json({ error: "ID do lead é obrigatório" }, { status: 400 });
    }

    const { data: lead, error } = await supabaseAdmin
      .from("leads_extraidos")
      .select("*")
      .eq("id", id)
      .eq("client_id", auth.clientId)
      .maybeSingle();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    if (!lead) {
      return NextResponse.json({ error: "Lead não encontrado" }, { status: 404 });
    }

    // Abrir a ficha só lê cache; chamadas ao WhatsApp exigem ação explícita.
    let profilePicUrl: string | null = null;
    const jid = getPhotoJid(lead.remoteJid) ?? getPhotoJid(lead.telefone);
    if (jid) profilePicUrl = (await readPhotoCache(auth.clientId, [jid])).get(jid)?.url ?? null;

    const lembreteTexto = lead.next_follow_up
      ? (lead.business_details?.lembrete_texto ?? lead.observacoes ?? "")
      : "";

    const crm_summary = extractLeadCrmSummary(lead as Record<string, unknown>);
    const crm_dossier = extractFullLeadCrmDossier(lead as Record<string, unknown>);
    const valorProposta = resolveLeadProposalValue(lead as Record<string, unknown>);
    const leadBd =
      lead.business_details && typeof lead.business_details === "object" && !Array.isArray(lead.business_details)
        ? (lead.business_details as Record<string, unknown>)
        : null;
    const servicosInteresse = normalizeServiceInterestTags(leadBd?.servicos_interesse);
    const indicacao = normalizeLeadReferral(leadBd?.indicacao ?? leadBd?.indicado_por);
    const isRealAdmin = Boolean(auth.isAdmin) && !auth.impersonating;
    const capabilities = {
      isAdmin: isRealAdmin,
      canUseSites: requireFeatureAccess(auth, "prospeccao_sites") === null,
      canUseB2bEnrichment: requireFeatureAccess(auth, ["prospeccao_sites", "b2b_enrichment"]) === null,
      canUseProposals: requireFeatureAccess(auth, "proposals") === null,
    };

    return NextResponse.json({
      lead: {
        ...lead,
        valor_proposta: valorProposta,
        lembrete_texto: lembreteTexto,
        servicos_interesse: servicosInteresse,
        indicacao,
        crm_summary,
      },
      profilePicUrl,
      lembrete_texto: lembreteTexto,
      valor_proposta: valorProposta,
      servicos_interesse: servicosInteresse,
      indicacao,
      crm_summary,
      crm_dossier,
      capabilities,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erro interno" },
      { status: 500 },
    );
  }
}

/**
 * PATCH /api/leads/[id]/crm
 * Atualiza observações, lembrete de retorno ou dados enriquecidos do perfil (`crm_profile`) de forma segura.
 */
export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;
    const denied = requireFeatureAccess(auth, ["leads", "chat", "dashboard"]);
    if (denied) return denied;
    const canUseB2bDossier = requireFeatureAccess(auth, ["prospeccao_sites", "b2b_enrichment"]) === null;

    const { id } = await context.params;
    if (!id) {
      return NextResponse.json({ error: "ID do lead é obrigatório" }, { status: 400 });
    }

    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Corpo JSON inválido" }, { status: 400 });
    }
    const input = body as Record<string, unknown>;
    if (
      ![
        "observacoes",
        "next_follow_up",
        "lembrete_texto",
        "crm_profile",
        "valor_proposta",
        "servicos_interesse",
        "indicacao",
      ].some((key) => key in input)
    ) {
      return NextResponse.json({ error: "Nenhum campo válido informado" }, { status: 400 });
    }

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };

    for (const [key, maxLength] of [
      ["observacoes", 20000],
      ["lembrete_texto", 1000],
    ] as const) {
      const value = input[key];
      if (
        value !== undefined &&
        value !== null &&
        (typeof value !== "string" || value.length > maxLength)
      ) {
        return NextResponse.json(
          { error: `Campo ${key} inválido (máximo ${maxLength} caracteres)` },
          { status: 400 },
        );
      }
    }

    if ("observacoes" in input) {
      patch.observacoes =
        typeof input.observacoes === "string" ? input.observacoes.trim() : null;
    }

    if ("next_follow_up" in input) {
      const value = input.next_follow_up;
      if (value === null) {
        patch.next_follow_up = null;
      } else if (
        typeof value !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
          value,
        ) ||
        !Number.isFinite(Date.parse(value)) ||
        !Number.isFinite(parseISO(value).getTime())
      ) {
        return NextResponse.json(
          { error: "Formato de data inválido para next_follow_up" },
          { status: 400 },
        );
      } else {
        patch.next_follow_up = new Date(value).toISOString();
      }
    }

    let validatedProfile: ReturnType<typeof validateAndNormalizeCrmProfilePatch> | null = null;
    if ("crm_profile" in input) {
      validatedProfile = validateAndNormalizeCrmProfilePatch(input.crm_profile);
      if (!validatedProfile.ok) {
        return NextResponse.json({ error: validatedProfile.error }, { status: 400 });
      }
      if (!canUseB2bDossier) {
        const requestedMode = validatedProfile.overridesPatch.aiDossierMode;
        if (requestedMode === "strategic" || requestedMode === "full") {
          return NextResponse.json(
            { error: "Modo de dossiê estratégico/completo não liberado para este plano." },
            { status: 403 },
          );
        }
      }
    }

    let parsedValorProposta: number | null | undefined = undefined;
    if ("valor_proposta" in input) {
      const checkVal = parseProposalValue(input.valor_proposta);
      if (!checkVal.ok) {
        return NextResponse.json({ error: checkVal.error }, { status: 400 });
      }
      parsedValorProposta = checkVal.value;
      patch.valor_proposta = checkVal.value;
    }

    let parsedServicosInteresse: CrmServiceTagKey[] | undefined = undefined;
    if ("servicos_interesse" in input) {
      if (input.servicos_interesse !== null && !Array.isArray(input.servicos_interesse)) {
        return NextResponse.json(
          { error: "Campo servicos_interesse deve ser uma lista de serviços." },
          { status: 400 },
        );
      }
      parsedServicosInteresse = normalizeServiceInterestTags(input.servicos_interesse);
    }

    let parsedIndicacao: LeadReferralInfo | null | undefined = undefined;
    if ("indicacao" in input) {
      parsedIndicacao =
        input.indicacao === null || input.indicacao === ""
          ? null
          : normalizeLeadReferral(input.indicacao);
    }

    const needsCurrentRead =
      "lembrete_texto" in input ||
      ("next_follow_up" in input && input.next_follow_up !== null) ||
      validatedProfile !== null ||
      parsedValorProposta !== undefined ||
      parsedServicosInteresse !== undefined ||
      parsedIndicacao !== undefined;

    if (needsCurrentRead) {
      const cleanLembrete =
        typeof input.lembrete_texto === "string" ? input.lembrete_texto.trim() : null;
      if ("lembrete_texto" in input && input.next_follow_up !== null && !cleanLembrete) {
        return NextResponse.json({ error: "Descreva o lembrete" }, { status: 400 });
      }

      const { data: currentLead, error: readError } = await supabaseAdmin
        .from("leads_extraidos")
        .select("business_details, observacoes, next_follow_up")
        .eq("id", id)
        .eq("client_id", auth.clientId)
        .maybeSingle();
      if (readError) return NextResponse.json({ error: readError.message }, { status: 500 });
      if (!currentLead) {
        return NextResponse.json({ error: "Lead não encontrado" }, { status: 404 });
      }

      const currentBd =
        currentLead.business_details &&
        typeof currentLead.business_details === "object" &&
        !Array.isArray(currentLead.business_details)
          ? (currentLead.business_details as Record<string, unknown>)
          : {};

      let nextBd: Record<string, unknown> | null = null;

      if ("lembrete_texto" in input || ("next_follow_up" in input && input.next_follow_up !== null)) {
        const effectiveDue =
          "next_follow_up" in input ? patch.next_follow_up : currentLead.next_follow_up;
        const effectiveNotes =
          "observacoes" in input ? patch.observacoes : currentLead.observacoes;
        const effectiveText =
          "lembrete_texto" in input
            ? cleanLembrete
            : ((currentBd.lembrete_texto as string | undefined) ??
              (currentLead.next_follow_up ? effectiveNotes : null));
        if (
          input.next_follow_up !== null &&
          (!effectiveDue || typeof effectiveText !== "string" || !effectiveText.trim())
        ) {
          return NextResponse.json(
            { error: "Descreva o lembrete e selecione o vencimento" },
            { status: 400 },
          );
        }
        if ("lembrete_texto" in input) {
          nextBd = {
            ...(nextBd ?? currentBd),
            lembrete_texto: cleanLembrete,
          };
        }
      }

      if (validatedProfile && validatedProfile.ok) {
        for (const [col, val] of Object.entries(validatedProfile.topLevelColumns)) {
          patch[col] = val;
        }
        const existingOverrides =
          currentBd.crm_overrides &&
          typeof currentBd.crm_overrides === "object" &&
          !Array.isArray(currentBd.crm_overrides)
            ? { ...(currentBd.crm_overrides as Record<string, unknown>) }
            : {};
        const overridesPatch = { ...validatedProfile.overridesPatch };
        if (!canUseB2bDossier) {
          if (overridesPatch.aiDossierMode === "strategic" || overridesPatch.aiDossierMode === "full") {
            delete overridesPatch.aiDossierMode;
          }
          if (existingOverrides.aiDossierMode === "strategic" || existingOverrides.aiDossierMode === "full") {
            delete existingOverrides.aiDossierMode;
          }
          delete overridesPatch.servicoPrincipal;
          delete existingOverrides.servicoPrincipal;
          delete overridesPatch.canalWhatsapp;
          delete existingOverrides.canalWhatsapp;
        }
        nextBd = {
          ...(nextBd ?? currentBd),
          crm_overrides: {
            ...existingOverrides,
            ...overridesPatch,
          },
        };
      }

      if (parsedValorProposta !== undefined) {
        nextBd = {
          ...(nextBd ?? currentBd),
          valor_proposta: parsedValorProposta,
        };
      }

      if (parsedServicosInteresse !== undefined) {
        nextBd = {
          ...(nextBd ?? currentBd),
          servicos_interesse: parsedServicosInteresse,
        };
      }

      if (parsedIndicacao !== undefined) {
        nextBd = {
          ...(nextBd ?? currentBd),
          indicacao: parsedIndicacao,
        };
      }

      if (nextBd !== null) {
        patch.business_details = nextBd;
      }
    }

    const selectCols = validatedProfile
      ? "*"
      : "id, client_id, observacoes, next_follow_up, business_details, updated_at";

    let updateRes = await supabaseAdmin
      .from("leads_extraidos")
      .update(patch)
      .eq("id", id)
      .eq("client_id", auth.clientId)
      .select(selectCols)
      .maybeSingle();

    if (updateRes.error && (validatedProfile || parsedValorProposta !== undefined) && isMissingColumnError(updateRes.error)) {
      const fallbackPatch = { ...patch };
      delete fallbackPatch.owner_name;
      delete fallbackPatch.email;
      delete fallbackPatch.valor_proposta;
      updateRes = await supabaseAdmin
        .from("leads_extraidos")
        .update(fallbackPatch)
        .eq("id", id)
        .eq("client_id", auth.clientId)
        .select(selectCols)
        .maybeSingle();
    }

    const { data: updated, error } = updateRes;
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    if (!updated) {
      return NextResponse.json(
        { error: "Lead não encontrado ou não autorizado" },
        { status: 404 },
      );
    }

    const updatedRec = updated as unknown as Record<string, unknown>;
    const updatedBd =
      updatedRec.business_details && typeof updatedRec.business_details === "object"
        ? (updatedRec.business_details as Record<string, unknown>)
        : null;
    const lembreteTexto = updatedRec.next_follow_up
      ? ((updatedBd?.lembrete_texto as string | undefined) ??
        (updatedRec.observacoes as string | null | undefined) ??
        null)
      : null;

    const resolvedValorProposta = resolveLeadProposalValue(updatedRec);
    const resolvedServicosInteresse = normalizeServiceInterestTags(updatedBd?.servicos_interesse);
    const resolvedIndicacao = normalizeLeadReferral(updatedBd?.indicacao ?? updatedBd?.indicado_por);

    if (validatedProfile) {
      const crm_summary = extractLeadCrmSummary(updatedRec);
      const crm_dossier = extractFullLeadCrmDossier(updatedRec);
      return NextResponse.json({
        success: true,
        lead: {
          ...updatedRec,
          valor_proposta: resolvedValorProposta,
          servicos_interesse: resolvedServicosInteresse,
          indicacao: resolvedIndicacao,
          lembrete_texto: lembreteTexto,
          crm_summary,
        },
        valor_proposta: resolvedValorProposta,
        servicos_interesse: resolvedServicosInteresse,
        indicacao: resolvedIndicacao,
        crm_summary,
        crm_dossier,
      });
    }

    return NextResponse.json({
      success: true,
      lead: {
        ...updatedRec,
        valor_proposta: resolvedValorProposta,
        servicos_interesse: resolvedServicosInteresse,
        indicacao: resolvedIndicacao,
        lembrete_texto: lembreteTexto,
      },
      valor_proposta: resolvedValorProposta,
      servicos_interesse: resolvedServicosInteresse,
      indicacao: resolvedIndicacao,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erro interno" },
      { status: 500 },
    );
  }
}
