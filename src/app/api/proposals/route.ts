import { NextRequest, NextResponse } from "next/server";
import { requireClientId } from "@/lib/tenant";
import { requireFeatureAccess } from "@/lib/saas-limits";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { isPrivateOrLocalUrl } from "@/lib/url-guard";
import {
  buildProposalDocument,
  generateProposalToken,
  getProposalDocumentByToken,
  getProposalIndexForClient,
  getProposalTemplateForClient,
  isValidProposalToken,
  normalizeProposalClientInfo,
  normalizeProposalTemplate,
  saveProposalDocument,
  saveProposalTemplateForClient,
  type ProposalPaymentMode,
  type ProposalPlanChoice,
  type ProposalStatus,
} from "@/lib/proposals";

export const dynamic = "force-dynamic";

function resolveBaseOrigin(req: NextRequest): string {
  const candidates = [
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.APP_URL,
    process.env.SITE_URL,
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL.replace(/^https?:\/\//i, "")}` : null,
  ];
  for (const raw of candidates) {
    const clean = String(raw || "").trim().replace(/\/+$/, "");
    if (!clean) continue;
    try {
      const parsed = new URL(clean);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (process.env.NODE_ENV === "production" && isPrivateOrLocalUrl(parsed.toString())) continue;
      return parsed.origin;
    } catch {
      continue;
    }
  }
  return req.nextUrl.origin;
}

function normalizeDigits(raw: string | null | undefined): string {
  return String(raw || "").replace(/\D/g, "");
}

async function syncLeadProposalValueSafe(
  clientId: string,
  leadId: string | null,
  value: number,
): Promise<void> {
  if (!supabaseAdmin || !leadId || !Number.isFinite(value) || value < 0) return;
  try {
    const { data: current } = await supabaseAdmin
      .from("leads_extraidos")
      .select("business_details")
      .eq("id", leadId)
      .eq("client_id", clientId)
      .maybeSingle();

    if (!current) return;
    const bd =
      current.business_details &&
      typeof current.business_details === "object" &&
      !Array.isArray(current.business_details)
        ? (current.business_details as Record<string, unknown>)
        : {};

    const nextBd = { ...bd, valor_proposta: value };
    const { error } = await supabaseAdmin
      .from("leads_extraidos")
      .update({
        valor_proposta: value,
        business_details: nextBd,
        updated_at: new Date().toISOString(),
      })
      .eq("id", leadId)
      .eq("client_id", clientId);

    if (error && (error.code === "PGRST204" || /column .* does not exist/i.test(error.message))) {
      await supabaseAdmin
        .from("leads_extraidos")
        .update({
          business_details: nextBd,
          updated_at: new Date().toISOString(),
        })
        .eq("id", leadId)
        .eq("client_id", clientId);
    }
  } catch {
    // Sincronização auxiliar não bloqueia a criação da proposta
  }
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;
    const denied = requireFeatureAccess(auth, "proposals");
    if (denied) return denied;

    const { searchParams } = new URL(req.url);
    const token = (searchParams.get("token") || "").trim();

    if (token) {
      if (!isValidProposalToken(token)) {
        return NextResponse.json({ ok: false, error: "Token de proposta inválido" }, { status: 400 });
      }
      const doc = await getProposalDocumentByToken(token);
      if (!doc || doc.clientId !== auth.clientId) {
        return NextResponse.json({ ok: false, error: "Proposta não encontrada" }, { status: 404 });
      }
      return NextResponse.json({
        ok: true,
        proposal: doc,
        publicUrl: `/proposta/${doc.token}`,
      });
    }

    const leadIdFilter = (searchParams.get("leadId") || "").trim();
    const remoteJidFilter = (searchParams.get("remoteJid") || "").trim();
    const remoteDigits = normalizeDigits(remoteJidFilter);
    const includeLatest = searchParams.get("includeLatest") === "1";

    const index = await getProposalIndexForClient(auth.clientId);
    const filtered = index.filter((entry) => {
      if (leadIdFilter && entry.leadId === leadIdFilter) return true;
      if (remoteJidFilter) {
        if (entry.remoteJid === remoteJidFilter) return true;
        if (remoteDigits.length >= 8 && normalizeDigits(entry.remoteJid).includes(remoteDigits.slice(-8))) {
          return true;
        }
      }
      return !leadIdFilter && !remoteJidFilter;
    });

    let latestProposal = null;
    if (includeLatest && filtered.length > 0) {
      const candidate = await getProposalDocumentByToken(filtered[0].token);
      if (candidate && candidate.clientId === auth.clientId) {
        latestProposal = candidate;
      }
    }

    return NextResponse.json({
      ok: true,
      proposals: filtered,
      latestProposal,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao consultar propostas" },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;
    const denied = requireFeatureAccess(auth, "proposals");
    if (denied) return denied;
    const isGenericTenant = !auth.isAdmin || Boolean(auth.impersonating);

    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ ok: false, error: "Corpo JSON inválido" }, { status: 400 });
    }
    const input = body as Record<string, unknown>;

    const baseTemplate = await getProposalTemplateForClient(auth.clientId, {
      isGenericTenant,
    });
    const template = input.template
      ? normalizeProposalTemplate(input.template, { isGenericTenant })
      : baseTemplate;
    const clientInfo = normalizeProposalClientInfo(input.clientInfo);

    const token = generateProposalToken();
    const origin = resolveBaseOrigin(req);
    const fullProposalUrl = `${origin}/proposta/${token}`;

    const selectedPlan: ProposalPlanChoice =
      input.selectedPlan === "option_b" ? "option_b" : "option_a";
    const paymentMode: ProposalPaymentMode =
      input.paymentMode === "pix" || input.paymentMode === "installments"
        ? input.paymentMode
        : "split_50_50";
    const status: ProposalStatus =
      input.status === "sent" || input.status === "approved" ? input.status : "draft";

    const doc = buildProposalDocument({
      token,
      clientId: auth.clientId,
      leadId:
        typeof input.leadId === "string" || typeof input.leadId === "number"
          ? input.leadId
          : clientInfo.leadId,
      remoteJid: typeof input.remoteJid === "string" ? input.remoteJid : clientInfo.remoteJid,
      status,
      selectedPlan,
      paymentMode,
      applyReferralDiscount: Boolean(input.applyReferralDiscount),
      referredByName: typeof input.referredByName === "string" ? input.referredByName : null,
      clientInfo,
      template,
      customContractText:
        typeof input.customContractText === "string" ? input.customContractText : null,
      customWhatsappCopy:
        typeof input.customWhatsappCopy === "string" ? input.customWhatsappCopy : null,
      proposalUrl: fullProposalUrl,
      isGenericTenant,
    });

    await saveProposalDocument(doc);

    if (input.saveAsDefaultTemplate === true) {
      await saveProposalTemplateForClient(auth.clientId, template, { isGenericTenant });
    }

    if (input.syncLeadProposalValue !== false && doc.leadId) {
      await syncLeadProposalValueSafe(auth.clientId, doc.leadId, doc.pricing.oneTimeTotal);
    }

    return NextResponse.json({
      ok: true,
      proposal: doc,
      publicUrl: `/proposta/${doc.token}`,
      fullUrl: fullProposalUrl,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao gerar proposta" },
      { status: 500 },
    );
  }
}

export async function PATCH(req: NextRequest): Promise<NextResponse> {
  try {
    const auth = await requireClientId(req);
    if (!auth.ok) return auth.response;
    const denied = requireFeatureAccess(auth, "proposals");
    if (denied) return denied;
    const isGenericTenant = !auth.isAdmin || Boolean(auth.impersonating);

    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ ok: false, error: "Corpo JSON inválido" }, { status: 400 });
    }
    const input = body as Record<string, unknown>;
    const token = typeof input.token === "string" ? input.token.trim() : "";

    if (!isValidProposalToken(token)) {
      return NextResponse.json({ ok: false, error: "Token de proposta inválido" }, { status: 400 });
    }

    const existing = await getProposalDocumentByToken(token);
    if (!existing || existing.clientId !== auth.clientId) {
      return NextResponse.json({ ok: false, error: "Proposta não encontrada" }, { status: 404 });
    }

    const origin = resolveBaseOrigin(req);
    const fullProposalUrl = `${origin}/proposta/${existing.token}`;

    const nextTemplate = input.template
      ? normalizeProposalTemplate(input.template, { isGenericTenant })
      : normalizeProposalTemplate(existing.template, { isGenericTenant });
    const nextClientInfo = input.clientInfo
      ? normalizeProposalClientInfo({ ...existing.clientInfo, ...(input.clientInfo as Record<string, unknown>) })
      : existing.clientInfo;

    const selectedPlan: ProposalPlanChoice =
      input.selectedPlan === "option_b"
        ? "option_b"
        : input.selectedPlan === "option_a"
          ? "option_a"
          : existing.selectedPlan;

    const paymentMode: ProposalPaymentMode =
      input.paymentMode === "pix" ||
      input.paymentMode === "installments" ||
      input.paymentMode === "split_50_50"
        ? input.paymentMode
        : existing.paymentMode;

    const status: ProposalStatus =
      input.status === "sent" || input.status === "approved" || input.status === "draft"
        ? input.status
        : existing.status;

    const updated = buildProposalDocument({
      token: existing.token,
      clientId: auth.clientId,
      leadId: existing.leadId,
      remoteJid: existing.remoteJid,
      status,
      selectedPlan,
      paymentMode,
      applyReferralDiscount:
        input.applyReferralDiscount !== undefined
          ? Boolean(input.applyReferralDiscount)
          : existing.applyReferralDiscount,
      referredByName:
        input.referredByName !== undefined
          ? typeof input.referredByName === "string"
            ? input.referredByName
            : null
          : existing.referredByName,
      clientInfo: nextClientInfo,
      template: nextTemplate,
      customContractText:
        typeof input.customContractText === "string" ? input.customContractText : null,
      customWhatsappCopy:
        typeof input.customWhatsappCopy === "string" ? input.customWhatsappCopy : null,
      proposalUrl: fullProposalUrl,
      createdAt: existing.createdAt,
      isGenericTenant,
    });

    await saveProposalDocument(updated);

    if (input.saveAsDefaultTemplate === true) {
      await saveProposalTemplateForClient(auth.clientId, nextTemplate, { isGenericTenant });
    }

    if (input.syncLeadProposalValue !== false && updated.leadId) {
      await syncLeadProposalValueSafe(auth.clientId, updated.leadId, updated.pricing.oneTimeTotal);
    }

    return NextResponse.json({
      ok: true,
      proposal: updated,
      publicUrl: `/proposta/${updated.token}`,
      fullUrl: fullProposalUrl,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Erro ao atualizar proposta" },
      { status: 500 },
    );
  }
}
