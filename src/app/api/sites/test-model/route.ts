import { NextRequest, NextResponse } from "next/server";
import {
  formatAutonomousProviderLabel,
  isModelCompatibleWithOpenCode,
} from "@/lib/sites/autonomous-models";
import { executeOpenCodeBridgeChat } from "@/lib/sites/opencode-bridge";
import {
  isValidModelRefSyntax,
  jsonNoStore,
  nonEmptyString,
  readJsonObject,
  requireSitesAdmin,
} from "@/lib/sites/sites-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type TestModelRole = "general" | "build" | "repair" | "qa" | "eval";

const VALID_ROLES = new Set<TestModelRole>(["general", "build", "repair", "qa", "eval"]);
const TEST_TIMEOUT_MS = 15_000;
const MICRO_PNG_1X1_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const HEALTH_PING_TOOL = {
  type: "function",
  function: {
    name: "health_ping",
    description: "Verifica suporte a chamadas de ferramenta.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
};

interface HumanizedModelError {
  error: string;
  hint: string;
}

function classifyModelTestFailure(
  status: number,
  rawError: string,
  role: TestModelRole,
  timedOut: boolean,
): HumanizedModelError {
  const lower = rawError.toLowerCase();

  if (timedOut || lower.includes("timeout") || lower.includes("abort")) {
    return {
      error: "O modelo não respondeu dentro do limite de 15 segundos.",
      hint: "Verifique a estabilidade do provedor ou escolha um modelo com menor latência.",
    };
  }

  if (
    lower.includes("nenhuma credencial configurada") ||
    lower.includes("no credentials")
  ) {
    return {
      error: "Nenhuma chave de API está configurada para este provedor.",
      hint: "Cadastre a chave do provedor em Configurações (/configuracoes).",
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    /invalid.?api.?key|unauthorized|incorrect api key|authentication|permission/i.test(lower)
  ) {
    return {
      error: "Chave de API inválida ou sem permissão no provedor.",
      hint: "Revise e atualize a chave em Configurações (/configuracoes).",
    };
  }

  if (status === 402 || /insufficient|credits|billing|balance|payment/i.test(lower)) {
    return {
      error: "Saldo ou créditos insuficientes no provedor de IA.",
      hint: "Recarregue os créditos da conta ou selecione outro provedor em Configurações.",
    };
  }

  if (/unavailable for free|paid version is available/i.test(lower)) {
    return {
      error: "Este modelo saiu do plano gratuito no provedor.",
      hint: "Selecione outro modelo gratuito ativo ou escolha \"Auto: Melhor Gratuito (Router)\".",
    };
  }

  if (
    status === 404 ||
    /model.?not.?found|does not exist|deprecated|decommissioned|no endpoints found/i.test(lower)
  ) {
    return {
      error: "Modelo não encontrado ou descontinuado pelo provedor.",
      hint: "Selecione outro modelo ativo na lista de modelos disponíveis.",
    };
  }

  if (status === 503 || /overloaded|service unavailable|capacity|temporarily unavailable/i.test(lower)) {
    return {
      error: "Provedor temporariamente sobrecarregado ou indisponível (HTTP 503).",
      hint: "Tente novamente em alguns segundos ou selecione outro modelo compatível.",
    };
  }

  if (status === 429 || /rate.?limit|quota|too many requests/i.test(lower)) {
    return {
      error: "Limite de requisições (rate limit) atingido temporariamente.",
      hint: "Aguarde alguns instantes ou cadastre uma chave adicional em Configurações.",
    };
  }

  if (
    (role === "qa" || role === "general") &&
    /image|vision|multimodal|media|content.*array|unsupported.*input|does not support image/i.test(
      lower,
    )
  ) {
    return {
      error: "Este modelo não suporta entrada de imagens (visão).",
      hint:
        role === "general"
          ? "O Modelo Geral também é usado na Auditoria Visual QA e detecção de logo. Escolha um modelo multimodal com tools (ex.: Claude Sonnet, Gemini 2.5 Flash/Pro ou GPT-4o)."
          : "Para Auditoria Visual QA e detecção de logo, escolha um modelo multimodal (ex.: Gemini 2.5 Flash/Pro, Claude Sonnet ou GPT-4o).",
    };
  }

  if (/support tool|tool.?use|tool.?call|function.?call/i.test(lower)) {
    return {
      error: "Este modelo não suporta chamadas de ferramenta (tool calling).",
      hint: "O OpenCode exige tool calling. Escolha Claude Sonnet, Gemini 2.5 Pro/Flash ou GPT-4.1.",
    };
  }

  const safeDetail = rawError.trim().slice(0, 220);
  return {
    error: safeDetail || `Falha na comunicação com o provedor (HTTP ${status || 502}).`,
    hint: "Confira a chave e a disponibilidade do provedor em Configurações (/configuracoes).",
  };
}

function buildProbePayload(role: TestModelRole): Record<string, unknown> {
  if (role === "qa" || role === "general") {
    const payload: Record<string, unknown> = {
      stream: false,
      max_tokens: 32,
      temperature: 0,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Confirme se você recebeu a imagem respondendo apenas: OK",
            },
            {
              type: "image_url",
              image_url: {
                url: MICRO_PNG_1X1_DATA_URL,
              },
            },
          ],
        },
      ],
    };

    if (role === "general") {
      payload.tools = [HEALTH_PING_TOOL];
    }

    return payload;
  }

  const basePayload: Record<string, unknown> = {
    stream: false,
    max_tokens: 32,
    temperature: 0,
    messages: [
      {
        role: "user",
        content: "Responda apenas: OK",
      },
    ],
  };

  if (role === "build" || role === "repair") {
    basePayload.tools = [HEALTH_PING_TOOL];
  }

  return basePayload;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireSitesAdmin(req, { mutation: true });
  if (!auth.ok) return auth.response;

  const parsedBody = await readJsonObject(req, 16 * 1024);
  if (!parsedBody.ok) return parsedBody.response;

  const modelRef = nonEmptyString(parsedBody.body.modelRef);
  if (!modelRef || !isValidModelRefSyntax(modelRef)) {
    return jsonNoStore(
      {
        ok: false,
        latencyMs: 0,
        provider: "",
        supportsVision: false,
        supportsTools: false,
        error: "Informe um identificador de modelo válido em modelRef.",
        hint: "Selecione um modelo na lista antes de testar.",
      },
      400,
    );
  }

  const rawRole = parsedBody.body.role;
  const role: TestModelRole =
    rawRole === undefined || rawRole === null || rawRole === ""
      ? "build"
      : typeof rawRole === "string" && VALID_ROLES.has(rawRole.trim() as TestModelRole)
        ? (rawRole.trim() as TestModelRole)
        : ("invalid" as TestModelRole);

  if (!VALID_ROLES.has(role)) {
    return jsonNoStore(
      {
        ok: false,
        latencyMs: 0,
        provider: formatAutonomousProviderLabel(modelRef),
        supportsVision: false,
        supportsTools: false,
        error: "Papel do modelo inválido. Use general, build, repair, qa ou eval.",
      },
      400,
    );
  }

  const provider = formatAutonomousProviderLabel(modelRef);
  const compat = isModelCompatibleWithOpenCode(modelRef);
  if (!compat.ok) {
    return jsonNoStore(
      {
        ok: false,
        latencyMs: 0,
        provider,
        supportsVision: false,
        supportsTools: false,
        error: compat.reason || `Modelo "${modelRef}" não é compatível com o OpenCode.`,
        hint: "Escolha outro modelo compatível com OpenCode (ex.: Claude Sonnet, Gemini 2.5 Pro/Flash ou GPT-4.1).",
      },
      400,
    );
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Timeout após ${TEST_TIMEOUT_MS}ms`));
  }, TEST_TIMEOUT_MS);
  timer.unref?.();

  const startedAt = Date.now();
  try {
    const reqPayload = buildProbePayload(role);
    const result = await executeOpenCodeBridgeChat(reqPayload, {
      resolvedModelRef: modelRef,
      signal: controller.signal,
      allowFreeEmergencyFallback: false,
    });
    const latencyMs = Math.max(1, Date.now() - startedAt);

    if (result.ok) {
      return jsonNoStore({
        ok: true,
        latencyMs,
        provider: result.providerLabel || provider,
        modelUsed: result.modelUsed || modelRef,
        supportsVision: role === "qa" || role === "general",
        supportsTools: role === "build" || role === "repair" || role === "general",
      });
    }

    const humanized = classifyModelTestFailure(
      result.status,
      result.error || "",
      role,
      timedOut,
    );

    return jsonNoStore({
      ok: false,
      latencyMs,
      provider: result.providerLabel || provider,
      supportsVision: false,
      supportsTools: false,
      error: humanized.error,
      hint: humanized.hint,
    });
  } catch (err: unknown) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const rawMsg = err instanceof Error ? err.message : String(err ?? "");
    const humanized = classifyModelTestFailure(timedOut ? 408 : 502, rawMsg, role, timedOut);

    return jsonNoStore({
      ok: false,
      latencyMs,
      provider,
      supportsVision: false,
      supportsTools: false,
      error: humanized.error,
      hint: humanized.hint,
    });
  } finally {
    clearTimeout(timer);
  }
}
