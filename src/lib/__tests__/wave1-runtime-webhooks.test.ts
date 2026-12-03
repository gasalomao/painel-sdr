import { beforeEach, describe, expect, it, vi } from "vitest";
import { shouldAutoPauseAfterClosing } from "@/lib/agent-guards";
import { cancelPendingFollowupsOnInbound } from "@/lib/followup-cancellation";

describe("Wave 1 — Guards, Follow-up Cancellation & Runtime", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("não trata 'já temos site' isolado como recusa de encerramento (Objeção #4)", () => {
    const res = shouldAutoPauseAfterClosing({
      customerText: "Já temos um site no momento.",
      assistantText: "Entendido! Agradeço a atenção e desejo muito sucesso.",
    });
    expect(res).toEqual({ shouldPause: false, reason: null });
  });

  it("não pausa quando callbackScheduledInTurn === true mesmo com 'agora não' e despedida educada (Objeção #5)", () => {
    const res = shouldAutoPauseAfterClosing(
      {
        customerText: "Agora não consigo, fala comigo mês que vem.",
        assistantText: "Combinado! Agradeço a atenção e desejo um ótimo dia.",
      },
      { callbackScheduledInTurn: true },
    );
    expect(res).toEqual({ shouldPause: false, reason: null });
  });

  it("cancelPendingFollowupsOnInbound cancela followup_targets e agent_followups com variantes BR e IG", async () => {
    const updates: Array<{
      table: string;
      payload: Record<string, unknown>;
      filters: Array<[string, string, unknown]>;
    }> = [];

    const mockSupabase = {
      from: (table: string) => ({
        update: (payload: Record<string, unknown>) => {
          const filters: Array<[string, string, unknown]> = [];
          const chain = {
            eq: (col: string, val: unknown) => {
              filters.push(["eq", col, val]);
              return chain;
            },
            in: (col: string, vals: unknown[]) => {
              filters.push(["in", col, vals]);
              return chain;
            },
            then: (resolve: (v: unknown) => void) => {
              updates.push({ table, payload, filters });
              return Promise.resolve({ error: null }).then(resolve);
            },
          };
          return chain;
        },
      }),
    };

    await cancelPendingFollowupsOnInbound(
      mockSupabase,
      "client-1",
      "5511999998888@s.whatsapp.net",
    );

    expect(updates).toHaveLength(2);
    expect(updates[0].table).toBe("followup_targets");
    expect(updates[0].payload.status).toBe("responded");
    expect(updates[1].table).toBe("agent_followups");
    expect(updates[1].payload.status).toBe("cancelled");

    updates.length = 0;
    await cancelPendingFollowupsOnInbound(mockSupabase, "client-1", "ig:17841400999", {
      targetStatus: "skipped",
      includeFailedTargets: true,
      reason: "Lead solicitou opt-out ou recusa.",
    });

    expect(updates).toHaveLength(2);
    expect(updates[0].payload.status).toBe("skipped");
    expect(updates[0].filters).toContainEqual(["in", "remote_jid", ["ig:17841400999"]]);
    expect(updates[0].filters).toContainEqual(["in", "status", ["pending", "waiting", "failed"]]);
  });
});
