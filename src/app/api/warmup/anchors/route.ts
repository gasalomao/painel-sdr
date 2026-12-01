import { NextRequest, NextResponse } from "next/server";
import { extractDigits } from "@/lib/jid-utils";
import { requireClientId } from "@/lib/tenant";
import {
  deleteAnchorContact,
  listAnchorContacts,
  upsertAnchorContact,
} from "@/lib/warmup/chip-reputation-governor";
import { requireWarmupAdminAccess } from "@/lib/warmup/warmup-admin-guard";
import { canonicalBrazilPhoneKey } from "@/lib/warmup/warmup-phone-memory";

export const dynamic = "force-dynamic";

function normalizeAndValidateAnchorPhone(rawInput: unknown): string | null {
  if (typeof rawInput !== "string") return null;
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  const digits = extractDigits(trimmed);
  if (!digits || digits.length < 10 || digits.length > 15) return null;
  if (/^(\d)\1+$/.test(digits)) return null;

  const explicitForeignIntl = trimmed.startsWith("+") && !trimmed.startsWith("+55");
  const normalized = explicitForeignIntl
    ? digits
    : canonicalBrazilPhoneKey(digits) || digits;

  if (!/^[1-9]\d{9,14}$/.test(normalized)) return null;
  return normalized;
}

export async function GET(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const denied = requireWarmupAdminAccess(auth);
  if (denied) return denied;

  try {
    const anchors = await listAnchorContacts(auth.clientId);
    return NextResponse.json({ success: true, anchors });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}

async function handleUpsert(req: NextRequest, requireExistingIfId: boolean): Promise<NextResponse> {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const denied = requireWarmupAdminAccess(auth);
  if (denied) return denied;
  const clientId = auth.clientId;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json(
      { success: false, error: "Corpo da requisição inválido." },
      { status: 400 }
    );
  }

  const rawId = typeof body.id === "string" ? body.id.trim() : "";
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length < 2 || name.length > 80) {
    return NextResponse.json(
      {
        success: false,
        error: "Nome da âncora é obrigatório (entre 2 e 80 caracteres).",
      },
      { status: 400 }
    );
  }

  const normalizedPhone = normalizeAndValidateAnchorPhone(body.phone);
  if (!normalizedPhone) {
    return NextResponse.json(
      {
        success: false,
        error:
          "Telefone inválido. Informe DDD + número brasileiro (ex: 11999998888) ou número internacional com +DDI.",
      },
      { status: 400 }
    );
  }

  const savedInPhonebook = Boolean(body.savedInPhonebook);
  const active = body.active === undefined ? true : Boolean(body.active);
  const notes =
    typeof body.notes === "string" && body.notes.trim().length > 0
      ? body.notes.trim().slice(0, 300)
      : null;

  try {
    const existingList = await listAnchorContacts(clientId);
    const existingById = rawId ? existingList.find((a) => a.id === rawId) : undefined;
    if (requireExistingIfId && rawId && !existingById) {
      return NextResponse.json(
        { success: false, error: "Contato âncora não encontrado para esta conta." },
        { status: 404 }
      );
    }

    const phoneConflict = existingList.find(
      (a) => a.phone === normalizedPhone && (!rawId || a.id !== rawId)
    );
    if (phoneConflict && rawId) {
      return NextResponse.json(
        {
          success: false,
          error: `Já existe outra âncora cadastrada com este telefone (${phoneConflict.name}).`,
        },
        { status: 409 }
      );
    }

    const existing = existingById || existingList.find((a) => a.phone === normalizedPhone);
    if (existingById && existingById.phone !== normalizedPhone) {
      await deleteAnchorContact(clientId, existingById.id).catch(() => false);
    }

    const anchor = await upsertAnchorContact(clientId, {
      id: existingById?.id || existing?.id,
      name,
      phone: normalizedPhone,
      savedInPhonebook,
      active,
      notes,
      lastInteractionAt: existing?.lastInteractionAt ?? null,
      interactions7d: existing?.interactions7d ?? 0,
    });

    return NextResponse.json({ success: true, anchor });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  return handleUpsert(req, false);
}

export async function PUT(req: NextRequest) {
  return handleUpsert(req, true);
}

export async function DELETE(req: NextRequest) {
  const auth = await requireClientId(req);
  if (!auth.ok) return auth.response;
  const denied = requireWarmupAdminAccess(auth);
  if (denied) return denied;
  const clientId = auth.clientId;

  let id = req.nextUrl.searchParams.get("id")?.trim() || "";
  if (!id) {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body && typeof body.id === "string") {
      id = body.id.trim();
    }
  }

  if (!id) {
    return NextResponse.json(
      { success: false, error: "Parâmetro 'id' da âncora é obrigatório." },
      { status: 400 }
    );
  }

  try {
    const deleted = await deleteAnchorContact(clientId, id);
    if (!deleted) {
      return NextResponse.json(
        { success: false, error: "Âncora não encontrada." },
        { status: 404 }
      );
    }
    return NextResponse.json({ success: true, deleted: true, id });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
