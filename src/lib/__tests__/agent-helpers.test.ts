import { describe, test, expect } from "vitest";
import { resolveFunnelStage, checkSchedulesSync, resolveAgentOutput, sanitizeAgentAnswer, sandboxSuppressionMessage, splitMessage, normalizeSplitIntensity, minifyPromptMaster, type FunnelStage } from "../agent-format";
import { calculateChunkTypingMs, calculateTypingDelayMs } from "../agent-delay";
import { getBrazilPhoneVariants } from "../jid-utils";

/* ============================================================
   FUNIL — resolveFunnelStage
   ============================================================ */
describe("resolveFunnelStage", () => {
  const stages: FunnelStage[] = [
    { id: "s0", title: "Boas-vindas" },
    { id: "s1", title: "Qualificação", condition_variable: "interesse", condition_operator: "equals", condition_value: "sim" },
    { id: "s2", title: "Agendamento" },
  ];

  test("sem etapas → activeStage null", () => {
    const r = resolveFunnelStage([], {}, 0, []);
    expect(r.activeStage).toBeNull();
    expect(r.currentStageIndex).toBe(0);
  });

  test("primeira etapa sem condição é a ativa", () => {
    const r = resolveFunnelStage(stages, {}, 0, []);
    expect(r.activeStage?.id).toBe("s0");
    expect(r.skippedStages).toEqual([]);
  });

  test("equals satisfeito → mantém a etapa", () => {
    const r = resolveFunnelStage(stages, { interesse: "SIM" }, 1, []);
    expect(r.activeStage?.id).toBe("s1");
  });

  test("equals NÃO satisfeito → pula pra próxima e registra skip", () => {
    const r = resolveFunnelStage(stages, { interesse: "não" }, 1, []);
    expect(r.activeStage?.id).toBe("s2");
    expect(r.skippedStages).toContain(1);
    expect(r.currentStageIndex).toBe(2);
  });

  test("contains case-insensitive", () => {
    const s = [{ id: "x", condition_variable: "msg", condition_operator: "contains", condition_value: "preço" }];
    expect(resolveFunnelStage(s as any, { msg: "qual o PREÇO?" }, 0, []).activeStage?.id).toBe("x");
    expect(resolveFunnelStage(s as any, { msg: "bom dia" }, 0, []).activeStage).toBeNull();
  });

  test("not_equals", () => {
    const s = [{ id: "y", condition_variable: "status", condition_operator: "not_equals", condition_value: "fechado" }];
    expect(resolveFunnelStage(s as any, { status: "aberto" }, 0, []).activeStage?.id).toBe("y");
    expect(resolveFunnelStage(s as any, { status: "fechado" }, 0, []).activeStage).toBeNull();
  });

  test("não muta o skippedStages de entrada", () => {
    const original: number[] = [];
    resolveFunnelStage(stages, { interesse: "não" }, 1, original);
    expect(original).toEqual([]); // cópia, não mutação
  });
});

/* ============================================================
   HORÁRIO COMERCIAL — checkSchedulesSync (true = FECHADO)
   ============================================================ */
describe("checkSchedulesSync", () => {
  const schedules = [
    { day: "Quarta-feira", active: true, start: "08:00", end: "18:00" },
    { day: "Domingo", active: false, start: "08:00", end: "18:00" },
  ];

  test("sem escala válida → aberto (false)", () => {
    expect(checkSchedulesSync(null)).toBe(false);
    expect(checkSchedulesSync("nope" as any)).toBe(false);
  });

  test("dentro da janela (Qua 10h BRT) → ABERTO", () => {
    // 10:00 BRT = 13:00 UTC, 2026-05-27 é quarta-feira
    const now = new Date("2026-05-27T13:00:00Z");
    expect(checkSchedulesSync(schedules, now)).toBe(false);
  });

  test("fora da janela (Qua 20h BRT) → FECHADO", () => {
    const now = new Date("2026-05-27T23:00:00Z"); // 20:00 BRT
    expect(checkSchedulesSync(schedules, now)).toBe(true);
  });

  test("dia inativo (Domingo) → FECHADO", () => {
    // 2026-05-31 é domingo, 13:00 UTC = 10:00 BRT
    const now = new Date("2026-05-31T13:00:00Z");
    expect(checkSchedulesSync(schedules, now)).toBe(true);
  });

  test("dia sem escala configurada → FECHADO", () => {
    // 2026-05-28 é quinta — não está na lista
    const now = new Date("2026-05-28T13:00:00Z");
    expect(checkSchedulesSync(schedules, now)).toBe(true);
  });
});

describe("sanitizeAgentAnswer", () => {
  test("remove cercas markdown e variáveis não resolvidas", () => {
    expect(sanitizeAgentAnswer("```text\nOlá {{nome}}\n```")).toBe("Olá");
  });

  test("retorna vazio quando não existe conteúdo enviável", () => {
    expect(sanitizeAgentAnswer("```\n{{nome}}\n```")).toBe("");
    expect(sanitizeAgentAnswer(" \r\n```text\r\n{{nome}}\r\n``` \r\n")).toBe("");
  });
});

describe("resolveAgentOutput", () => {
  test("autoriza somente texto enviável sanitizado", () => {
    expect(resolveAgentOutput("```text\nOlá {{nome}}\n```", 0)).toEqual({ send: true, text: "Olá" });
  });

  test("suprime conteúdo vazio sem fabricar fallback", () => {
    expect(resolveAgentOutput("```\n{{nome}}\n```", 0)).toEqual({ send: false, suppressed: "empty_output" });
  });

  test.each([
    "User Safety: safe\nResponse Safety: safe",
    "User Safety: unsafe\nResponse Safety: safe",
    "**User Safety:** safe\n**Response Safety:** safe",
    "__User Safety:__ safe\n__Response Safety:__ safe",
    '{"user_safety":"safe","response_safety":"safe"}',
    "Olá!\nUser Safety: safe\nResponse Safety: safe",
  ])("bloqueia classificação técnica em vez de enviar ao cliente: %s", (text) => {
    expect(resolveAgentOutput(text, 0)).toEqual({ send: false, suppressed: "safety_classification" });
  });

  test.each([
    "A segurança do seu site é importante. Posso te mostrar a proposta?",
    "O campo `User Safety: safe` significa que a entrada foi avaliada como segura.",
  ])("preserva conversa normal sobre segurança: %s", (text) => {
    expect(resolveAgentOutput(text, 0)).toEqual({ send: true, text });
  });

  test("suprime resposta enquanto houver ferramenta pendente", () => {
    expect(resolveAgentOutput("texto parcial", 1)).toEqual({ send: false, suppressed: "tool_loop_exhausted" });
  });
});

describe("sandboxSuppressionMessage", () => {
  test("transforma supressão em diagnóstico fora do histórico do agente", () => {
    expect(sandboxSuppressionMessage("empty_output")).toBe("Resposta vazia suprimida. Nenhuma mensagem foi enviada.");
    expect(sandboxSuppressionMessage("tool_loop_exhausted")).toBe("Limite de ferramentas atingido. Nenhuma mensagem foi enviada.");
    expect(sandboxSuppressionMessage("safety_classification")).toBe("O modelo retornou uma classificação de segurança, não uma resposta de conversa. Nenhuma mensagem foi enviada. Verifique o modelo configurado; se estiver usando seleção automática, teste um modelo de chat específico.");
    expect(sandboxSuppressionMessage("unknown")).toBeNull();
  });
});

/* ============================================================
   HUMANIZAÇÃO — splitMessage
   ============================================================ */
describe("splitMessage", () => {
  test("vazio → []", () => {
    expect(splitMessage("")).toEqual([]);
  });

  test("texto curto → 1 chunk", () => {
    expect(splitMessage("Olá, tudo bem?")).toEqual(["Olá, tudo bem?"]);
  });

  test("parágrafos viram chunks separados", () => {
    const r = splitMessage("Primeiro parágrafo.\n\nSegundo parágrafo.");
    expect(r).toEqual(["Primeiro parágrafo.", "Segundo parágrafo."]);
  });

  test("parágrafo longo (>400) é quebrado por frase", () => {
    const longSentence = "Esta é uma frase de teste razoavelmente longa para forçar a quebra. ".repeat(10);
    const r = splitMessage(longSentence);
    expect(r.length).toBeGreaterThan(1);
    // nenhum chunk deve estar absurdamente grande (a quebra é por frase ~<400)
    expect(r.every((c) => c.length < 500)).toBe(true);
  });

  const sample = "Oi, tudo bem? Aqui é a Sarah.\n\nAchei vocês no Google Maps.\nO perfil está sem site.\n\nPosso preparar uma prévia gratuita para você ver como fica?";

  test("intensidade 1 (mínimo) junta parágrafos curtos em uma mensagem só", () => {
    expect(splitMessage(sample, 1)).toHaveLength(1);
  });

  test("intensidade 3 (padrão) é igual ao comportamento sem parâmetro", () => {
    expect(splitMessage(sample, 3)).toEqual(splitMessage(sample));
    expect(splitMessage(sample)).toHaveLength(3);
  });

  test("intensidade 5 (máximo) quebra por linha e por frase", () => {
    const r = splitMessage(sample, 5);
    expect(r.length).toBeGreaterThan(splitMessage(sample, 3).length);
    expect(r.every((c) => c.length <= 120)).toBe(true);
  });

  test("mais intensidade nunca gera menos mensagens", () => {
    const counts = ([1, 2, 3, 4, 5] as const).map((lvl) => splitMessage(sample, lvl).length);
    for (let i = 1; i < counts.length; i++) expect(counts[i]).toBeGreaterThanOrEqual(counts[i - 1]);
  });

  test("normalizeSplitIntensity cai no padrão para valores inválidos", () => {
    expect(normalizeSplitIntensity(undefined)).toBe(3);
    expect(normalizeSplitIntensity("9")).toBe(3);
    expect(normalizeSplitIntensity("2")).toBe(2);
  });

  test("intensidade 5 não deixa palavra solta antes de reticências nem quebra abreviações PT-BR", () => {
    const brokenSample =
      "Oi, Carlos! Tudo bem? Aqui é a Sarah, da equipe do Salomão.\n\nVi\n...que a Padaria Centro tem uma presença linda no Google.\n\nConversamos com o Dr. Roberto.\nEle gostou da prévia.";
    const r = splitMessage(brokenSample, 5);
    expect(r).not.toContain("Vi");
    expect(r.some((c) => c.startsWith("Vi... que a Padaria Centro"))).toBe(true);
    expect(r.some((c) => c.includes("Dr. Roberto."))).toBe(true);
    expect(r).not.toContain("Dr.");
  });
});

/* ============================================================
   MINIFICAÇÃO SEGURA DO PROMPT — minifyPromptMaster
   ============================================================ */
describe("minifyPromptMaster", () => {
  test("preserva parágrafos (\\n\\n), cabeçalhos Markdown e tags XML ao remover espaços extras", () => {
    const prompt = [
      "  # Persona   ",
      "  Você é   a   Sarah.  ",
      "",
      "",
      "<regras>",
      "  - Seja    direta  ",
      "  - Nunca invente dados",
      "</regras>",
    ].join("\n");

    const minified = minifyPromptMaster(prompt);

    expect(minified).toBe(
      "# Persona\nVocê é a Sarah.\n\n<regras>\n- Seja direta\n- Nunca invente dados\n</regras>",
    );
    expect(minified).toContain("\n\n<regras>");
  });
});

/* ============================================================
   DELAY DE DIGITAÇÃO (INTEIROS EM MS) — agent-delay
   ============================================================ */
describe("calculateChunkTypingMs e calculateTypingDelayMs", () => {
  test("retorna sempre milissegundos inteiros dentro do intervalo 2000..5000ms", () => {
    const samples = [1, 12, 37, 50, 120];
    for (const len of samples) {
      const ms = calculateChunkTypingMs(len);
      expect(Number.isInteger(ms)).toBe(true);
      expect(ms).toBeGreaterThanOrEqual(2000);
      expect(ms).toBeLessThanOrEqual(5000);
    }
    expect(calculateChunkTypingMs(37)).toBe(2467);
    expect(calculateChunkTypingMs(60)).toBe(4000);
  });

  test("calculateTypingDelayMs nunca retorna float fracionário", () => {
    const ms = calculateTypingDelayMs({ mode: "fixed", fixedSeconds: 1.3333 });
    expect(Number.isInteger(ms)).toBe(true);
    expect(ms).toBeGreaterThanOrEqual(1);
  });
});

/* ============================================================
   NORMALIZAÇÃO BR 8/9 DÍGITOS — getBrazilPhoneVariants
   ============================================================ */
describe("getBrazilPhoneVariants", () => {
  test("gera variantes com e sem 9º dígito para números celulares BR", () => {
    const withNine = getBrazilPhoneVariants("5511987654321@s.whatsapp.net");
    expect(withNine).toContain("5511987654321");
    expect(withNine).toContain("551187654321");

    const withoutNine = getBrazilPhoneVariants("551187654321@s.whatsapp.net");
    expect(withoutNine).toContain("551187654321");
    expect(withoutNine).toContain("5511987654321");
  });

  test("lida com entrada vazia ou nula sem quebrar", () => {
    expect(getBrazilPhoneVariants("")).toEqual([]);
    expect(getBrazilPhoneVariants(null)).toEqual([]);
  });
});
