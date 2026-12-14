import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase_admin";
import { requireClientId } from "@/lib/tenant";
import { assertSameOriginMutation } from "@/lib/sites/sites-auth";
import {
  canonicalizeExclusionPhone,
  invalidateExclusionCache,
  parseExclusionPhonesBatch,
} from "@/lib/personal-mode";

export const dynamic = "force-dynamic";

const MAX_EXCLUSIONS_PER_TENANT = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isMissingExclusionsTableError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof rec.code === "string" ? rec.code : "";
  if (code === "42P01" || code === "PGRST205") return true;
  const text = `${String(rec.message || "")} ${String(rec.details || "")}`.toLowerCase();
  return (
    text.includes("personal_contact_exclusions") &&
    (text.includes("does not exist") || text.includes("could not find") || text.includes("schema cache"))
  );
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  if (!supabaseAdmin) {
    return NextResponse.json({ ok: false, error: "Banco de dados indisponível." }, { status: 500 });
  }

  const { data, error } = await supabaseAdmin
    .from("personal_contact_exclusions")
    .select("id, canonical_phone, label, created_at")
    .eq("client_id", auth.clientId)
    .order("created_at", { ascending: false });

  if (error) {
    if (isMissingExclusionsTableError(error)) {
      return NextResponse.json({ ok: true, items: [], migrationRequired: true });
    }
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    items: data || [],
    migrationRequired: false,
  });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const csrfErr = assertSameOriginMutation(req);
  if (csrfErr) return csrfErr;
  if (!supabaseAdmin) {
    return NextResponse.json({ ok: false, error: "Banco de dados indisponível." }, { status: 500 });
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ ok: false, error: "Payload inválido." }, { status: 400 });
  }

  const rawPhones = Array.isArray(body.phones)
    ? body.phones.map((p) => String(p ?? "")).join("\n")
    : typeof body.phones === "string"
      ? body.phones
      : typeof body.phone === "string"
        ? body.phone
        : "";

  const parsedPhones = parseExclusionPhonesBatch(rawPhones);
  if (parsedPhones.length === 0) {
    return NextResponse.json(
      { ok: false, error: "Informe ao menos um número de telefone válido." },
      { status: 400 },
    );
  }

  if (parsedPhones.length > MAX_EXCLUSIONS_PER_TENANT) {
    return NextResponse.json(
      { ok: false, error: `Máximo de ${MAX_EXCLUSIONS_PER_TENANT} números por conta.` },
      { status: 400 },
    );
  }

  const rawLabel = typeof body.label === "string" ? body.label.trim().slice(0, 80) : "";
  const label = rawLabel || null;

  const { data: existingRows, error: listErr } = await supabaseAdmin
    .from("personal_contact_exclusions")
    .select("canonical_phone")
    .eq("client_id", auth.clientId);

  if (listErr) {
    if (isMissingExclusionsTableError(listErr)) {
      return NextResponse.json(
        {
          ok: false,
          migrationRequired: true,
          error: "Tabela personal_contact_exclusions ausente. Aplique a migration 042_personal_number_mode.sql.",
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: false, error: listErr.message }, { status: 500 });
  }

  const existingSet = new Set<string>(
    ((existingRows || []) as Array<{ canonical_phone?: unknown }>)
      .map((r) => (typeof r.canonical_phone === "string" ? r.canonical_phone.trim() : ""))
      .filter(Boolean),
  );

  const combinedSet = new Set<string>(existingSet);
  for (const phone of parsedPhones) combinedSet.add(phone);
  if (combinedSet.size > MAX_EXCLUSIONS_PER_TENANT) {
    return NextResponse.json(
      { ok: false, error: `Limite de ${MAX_EXCLUSIONS_PER_TENANT} números na blacklist pessoal atingido.` },
      { status: 400 },
    );
  }

  const rowsToUpsert = parsedPhones.map((canonicalPhone) => ({
    client_id: auth.clientId,
    canonical_phone: canonicalPhone,
    label,
  }));

  const { data: upserted, error: upsertErr } = await supabaseAdmin
    .from("personal_contact_exclusions")
    .upsert(rowsToUpsert, { onConflict: "client_id,canonical_phone" })
    .select("id, canonical_phone, label, created_at");

  if (upsertErr) {
    if (isMissingExclusionsTableError(upsertErr)) {
      return NextResponse.json(
        {
          ok: false,
          migrationRequired: true,
          error: "Tabela personal_contact_exclusions ausente. Aplique a migration 042_personal_number_mode.sql.",
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: false, error: upsertErr.message }, { status: 500 });
  }

  invalidateExclusionCache(auth.clientId);

  const upsertedItems = Array.isArray(upserted) ? upserted : [];
  const { data: fullList, error: fullListErr } = await supabaseAdmin
    .from("personal_contact_exclusions")
    .select("id, canonical_phone, label, created_at")
    .eq("client_id", auth.clientId)
    .order("created_at", { ascending: false });

  const items = !fullListErr && Array.isArray(fullList) ? fullList : upsertedItems;
  return NextResponse.json({
    ok: true,
    added: upsertedItems.length || parsedPhones.length,
    items,
  });
}

export async function DELETE(req: NextRequest): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const csrfErr = assertSameOriginMutation(req);
  if (csrfErr) return csrfErr;
  if (!supabaseAdmin) {
    return NextResponse.json({ ok: false, error: "Banco de dados indisponível." }, { status: 500 });
  }

  const sp = req.nextUrl.searchParams;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const rawId = sp.get("id") ?? (typeof body?.id === "string" ? body.id : null);
  const rawPhone =
    sp.get("phone") ??
    (typeof body?.canonical_phone === "string"
      ? body.canonical_phone
      : typeof body?.phone === "string"
        ? body.phone
        : null);

  const cleanId = typeof rawId === "string" ? rawId.trim() : "";
  const cleanPhone = rawPhone ? canonicalizeExclusionPhone(rawPhone) : null;

  if (cleanId && !UUID_RE.test(cleanId)) {
    return NextResponse.json({ ok: false, error: "ID inválido." }, { status: 400 });
  }

  if (!cleanId && !cleanPhone) {
    return NextResponse.json(
      { ok: false, error: "Informe id ou phone para remover." },
      { status: 400 },
    );
  }

  let query = supabaseAdmin
    .from("personal_contact_exclusions")
    .delete()
    .eq("client_id", auth.clientId);

  if (cleanId) {
    query = query.eq("id", cleanId);
  } else if (cleanPhone) {
    query = query.eq("canonical_phone", cleanPhone);
  }

  const { error } = await query;
  if (error) {
    if (isMissingExclusionsTableError(error)) {
      return NextResponse.json(
        {
          ok: false,
          migrationRequired: true,
          error: "Tabela personal_contact_exclusions ausente. Aplique a migration 042_personal_number_mode.sql.",
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  invalidateExclusionCache(auth.clientId);
  return NextResponse.json({ ok: true });
}
