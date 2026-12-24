import { NextRequest, NextResponse } from "next/server";
import { ProviderHttpError } from "@/lib/ai-provider";
import { isModelCompatibleWithOpenCode } from "@/lib/sites/autonomous-models";
import {
  executeOpenCodeBridgeChat,
  getBridgeSessionTriedModels,
  isFreeModelRef,
  modelRefSupportsVision,
} from "@/lib/sites/opencode-bridge";
import { authenticateOpenCodeBridgeHeader } from "@/lib/sites/opencode-bridge-auth";

export const runtime = "nodejs";
export const maxDuration = 1800;

type TargetModelResolution =
  | {
      ok: true;
      modelRef: string;
      sessionKey?: string;
      allowFreeEmergencyFallback?: boolean;
      taskProfile?: "agent" | "general" | "fast" | "site_builder";
      requireVision?: boolean;
      reasoningEffort?: "low" | "medium" | "high";
      excludeModelRefs?: string[];
    }
  | { ok: false; status: number; message: string };

function resolveTargetModelRef(
  requestedModel: string,
  auth: Extract<ReturnType<typeof authenticateOpenCodeBridgeHeader>, { ok: true }>,
): TargetModelResolution {
  const clean = requestedModel.trim();
  const lower = clean.toLowerCase();

  if (lower.includes("ds_internal") || lower.includes("deepseek-chat") || lower.includes("deepseek-reasoner")) {
    // Mantém permissão apenas para openrouter:deepseek/* ou nvidia:deepseek-ai/* quando autenticados via INTERNAL_SECRET,
    // mas bloqueia gateway:deepseek-chat, gateway:deepseek-reasoner, ds_internal e aliases crus deepseek-chat.
    if (!isModelCompatibleWithOpenCode(clean).ok) {
      return {
        ok: false,
        status: 400,
        message: `Modelo "${clean}" bloqueado no OpenCode bridge.`,
      };
    }
  }

  if (auth.kind === "bridge_token") {
    let mapped = "";
    let roleKey: "build" | "repair" | "small" | "review";
    let sessionKeyOverride: string | undefined;
    let requireVision = false;
    let reasoningEffort: "low" | "medium" | "high" | undefined;
    let excludeModelRefs: string[] | undefined;

    const buildMatch = clean.match(/^(?:painel-sdr\/)?build(?:-(\d+))?$/i);
    const repairMatch = clean.match(/^(?:painel-sdr\/)?repair(?:-(\d+))?$/i);
    const reviewMatch = clean.match(/^(?:painel-sdr\/)?review(?:-(\d+))?$/i);
    if (buildMatch) {
      mapped = auth.payload.models.build;
      roleKey = "build";
      // Em modelos gratuitos de raciocínio (ex.: GLM-5.3, Nemotron 3 Ultra), evita default `max`
      // que gasta 10–15 min e estoura o teto de saída pensando antes de gravar o index.html.
      if (isFreeModelRef(mapped)) {
        reasoningEffort = "low";
      }
      const buildAttemptNum = buildMatch[1] ? Number.parseInt(buildMatch[1], 10) : 1;
      if (Number.isFinite(buildAttemptNum) && buildAttemptNum >= 2) {
        sessionKeyOverride = `${auth.payload.jobId}:build-${buildAttemptNum}`;
        const tried = getBridgeSessionTriedModels(`${auth.payload.jobId}:build`);
        if (tried.length > 0) {
          excludeModelRefs = tried;
        }
      }
    } else if (repairMatch) {
      mapped = auth.payload.models.repair;
      roleKey = "repair";
      reasoningEffort = "low";
      const attemptNum = repairMatch[1] ? Number.parseInt(repairMatch[1], 10) : 1;
      if (Number.isFinite(attemptNum) && attemptNum >= 2) {
        sessionKeyOverride = `${auth.payload.jobId}:repair-${attemptNum}`;
        const tried = getBridgeSessionTriedModels(`${auth.payload.jobId}:repair`);
        if (tried.length > 0) {
          excludeModelRefs = tried;
        }
      }
    } else if (reviewMatch) {
      mapped = auth.payload.models.review || auth.payload.models.build;
      roleKey = "review";
      requireVision = isFreeModelRef(mapped) || modelRefSupportsVision(mapped);
      reasoningEffort = "low";
      const reviewAttemptNum = reviewMatch[1] ? Number.parseInt(reviewMatch[1], 10) : 1;
      if (Number.isFinite(reviewAttemptNum) && reviewAttemptNum >= 2) {
        sessionKeyOverride = `${auth.payload.jobId}:review-${reviewAttemptNum}`;
        const tried = getBridgeSessionTriedModels(`${auth.payload.jobId}:review`);
        if (tried.length > 0) {
          excludeModelRefs = tried;
        }
      }
    } else if (clean === "painel-sdr/small" || clean === "small") {
      mapped = auth.payload.models.small;
      roleKey = "small";
    } else {
      return {
        ok: false,
        status: 400,
        message: `Modelo "${clean || "(vazio)"}" não autorizado para este token.`,
      };
    }

    const compat = isModelCompatibleWithOpenCode(mapped);
    if (!compat.ok) {
      return {
        ok: false,
        status: 400,
        message: compat.reason || `Modelo "${mapped}" incompatível com o OpenCode bridge.`,
      };
    }
    return {
      ok: true,
      modelRef: mapped,
      sessionKey: sessionKeyOverride ?? `${auth.payload.jobId}:${roleKey}`,
      allowFreeEmergencyFallback: true,
      taskProfile: roleKey === "small" ? "fast" : "site_builder",
      ...(requireVision ? { requireVision: true } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(excludeModelRefs ? { excludeModelRefs } : {}),
    };
  }

  if (!clean) {
    return {
      ok: false,
      status: 400,
      message: "Campo `model` obrigatório.",
    };
  }

  const compat = isModelCompatibleWithOpenCode(clean);
  if (!compat.ok) {
    return {
      ok: false,
      status: 400,
      message: compat.reason || `Modelo "${clean}" incompatível com o OpenCode bridge.`,
    };
  }

  return { ok: true, modelRef: clean };
}

export async function POST(req: NextRequest): Promise<Response> {
  const auth = authenticateOpenCodeBridgeHeader(req.headers.get("authorization"));
  if (!auth.ok) {
    return NextResponse.json(
      { error: { message: "Não autorizado.", type: "authentication_error" } },
      { status: 401 },
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json(
      { error: { message: "Body JSON inválido.", type: "invalid_request_error" } },
      { status: 400 },
    );
  }

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return NextResponse.json(
      { error: { message: "Body deve ser um objeto JSON.", type: "invalid_request_error" } },
      { status: 400 },
    );
  }

  const reqBody = rawBody as Record<string, unknown>;
  const requestedModel = typeof reqBody.model === "string" ? reqBody.model : "";
  const target = resolveTargetModelRef(requestedModel, auth);
  if (!target.ok) {
    return NextResponse.json(
      { error: { message: target.message, type: "invalid_request_error" } },
      { status: target.status },
    );
  }

  try {
    const result = await executeOpenCodeBridgeChat(reqBody, {
      resolvedModelRef: target.modelRef,
      signal: req.signal,
      ...(target.sessionKey
        ? {
            sessionKey: target.sessionKey,
            allowFreeEmergencyFallback: target.allowFreeEmergencyFallback,
            taskProfile: target.taskProfile,
          }
        : {}),
      ...(target.requireVision ? { requireVision: true } : {}),
      ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
      ...(target.excludeModelRefs ? { excludeModelRefs: target.excludeModelRefs } : {}),
    });

    if (!result.ok) {
      return NextResponse.json(
        { error: { message: result.error, type: "upstream_error" } },
        { status: result.status },
      );
    }

    if (result.stream) {
      return result.response;
    }

    return NextResponse.json(result.json, {
      status: result.status,
      headers: result.headers,
    });
  } catch (err) {
    if (err instanceof ProviderHttpError) {
      const status = err.status >= 400 && err.status < 600 ? err.status : 502;
      return NextResponse.json(
        { error: { message: err.message, type: "upstream_error" } },
        { status },
      );
    }
    const message = err instanceof Error ? err.message : "Erro interno no OpenCode bridge.";
    return NextResponse.json(
      { error: { message, type: "bridge_error" } },
      { status: 502 },
    );
  }
}
