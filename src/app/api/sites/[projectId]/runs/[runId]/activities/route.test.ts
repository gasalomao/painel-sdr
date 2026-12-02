import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  auth: vi.fn(),
  rows: {} as Record<string, Array<Record<string, unknown>>>,
  inserted: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/tenant", () => ({
  requireClientId: state.auth,
}));

vi.mock("@/lib/supabase", () => ({
  get supabaseAdmin() {
    return {
      from(table: string) {
        const filters: Array<(row: Record<string, unknown>) => boolean> = [];
        let pendingInsert: Array<Record<string, unknown>> | null = null;
        let single = false;

        const query: Record<string, unknown> = {
          select: () => query,
          insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
            const list = Array.isArray(payload) ? payload : [payload];
            pendingInsert = list.map((item, idx) => ({
              id: `00000000-0000-0000-0000-00000000900${idx + 1}`,
              created_at: new Date().toISOString(),
              ...item,
            }));
            state.inserted.push(...pendingInsert);
            state.rows[table] = [...(state.rows[table] ?? []), ...pendingInsert];
            return query;
          },
          eq: (key: string, value: unknown) => {
            filters.push((row) => row[key] === value);
            return query;
          },
          is: (key: string, value: unknown) => {
            filters.push((row) => (value === null ? row[key] == null : row[key] === value));
            return query;
          },
          gt: (key: string, value: string) => {
            filters.push((row) => String(row[key] ?? "") > String(value));
            return query;
          },
          order: () => query,
          limit: () => query,
          maybeSingle: () => {
            single = true;
            return query;
          },
          then: (resolve: (value: unknown) => unknown) => {
            if (pendingInsert) {
              return Promise.resolve({ data: single ? pendingInsert[0] ?? null : pendingInsert, error: null }).then(resolve);
            }
            const rows = (state.rows[table] ?? []).filter((row) => filters.every((fn) => fn(row)));
            return Promise.resolve({ data: single ? rows[0] ?? null : rows, error: null }).then(resolve);
          },
        };
        return query;
      },
    };
  },
}));

import { GET as getProjectRunActivities, POST as postProjectRunActivities } from "./route";
import { GET as getLegacyRunActivities, POST as postLegacyRunActivities } from "@/app/api/sites/runs/[runId]/activities/route";

const ADMIN_ID = "00000000-0000-0000-0000-000000000001";
const OTHER_ID = "00000000-0000-0000-0000-000000000002";
const PROJECT_A = "00000000-0000-0000-0000-000000000010";
const PROJECT_B = "00000000-0000-0000-0000-000000000011";
const RUN_A = "00000000-0000-0000-0000-000000000020";

function makeReq(url: string, method = "GET", body?: unknown): NextRequest {
  return new NextRequest(url, {
    method,
    headers: {
      origin: "https://studio.test",
      host: "studio.test",
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("Triple SSE Activities Routes (/api/sites/[projectId]/runs/[runId]/activities & /api/sites/runs/[runId]/activities)", () => {
  beforeEach(() => {
    state.inserted = [];
    state.auth.mockResolvedValue({
      ok: true,
      clientId: ADMIN_ID,
      isAdmin: true,
      impersonating: false,
      claims: { actorId: ADMIN_ID },
    });
    state.rows = {
      clients: [
        { id: ADMIN_ID, is_active: true, is_admin: true, features: { sites: true } },
        { id: OTHER_ID, is_active: true, is_admin: false, features: { sites: true } },
      ],
      website_projects: [
        { id: PROJECT_A, client_id: ADMIN_ID, deleted_at: null },
        { id: PROJECT_B, client_id: ADMIN_ID, deleted_at: null },
      ],
      website_runs: [
        { id: RUN_A, project_id: PROJECT_A, client_id: ADMIN_ID },
      ],
      website_run_activities: [
        {
          id: "00000000-0000-0000-0000-000000000101",
          run_id: RUN_A,
          type: "phase",
          message: "Gerando layout",
          status: "running",
          details: { step: 1 },
          duration_ms: 120,
          created_at: "2026-12-01T15:00:00.000Z",
        },
      ],
    };
  });

  it("rejeita não-admin e admin personificando cliente em ambas as rotas", async () => {
    state.auth.mockResolvedValueOnce({
      ok: true,
      clientId: OTHER_ID,
      isAdmin: false,
      impersonating: false,
      claims: { actorId: OTHER_ID },
    });
    const resNonAdmin = await getProjectRunActivities(
      makeReq(`https://studio.test/api/sites/${PROJECT_A}/runs/${RUN_A}/activities`),
      { params: Promise.resolve({ projectId: PROJECT_A, runId: RUN_A }) }
    );
    expect(resNonAdmin.status).toBe(403);

    state.auth.mockResolvedValueOnce({
      ok: true,
      clientId: OTHER_ID,
      isAdmin: true,
      impersonating: true,
      claims: { actorId: ADMIN_ID },
    });
    const resImpersonated = await getLegacyRunActivities(
      makeReq(`https://studio.test/api/sites/runs/${RUN_A}/activities?stream=true`),
      { params: Promise.resolve({ runId: RUN_A }) }
    );
    expect(resImpersonated.status).toBe(403);
  });

  it("rejeita projectId diferente do run (cross-project ownership) com 404", async () => {
    const resMismatch = await getProjectRunActivities(
      makeReq(`https://studio.test/api/sites/${PROJECT_B}/runs/${RUN_A}/activities`),
      { params: Promise.resolve({ projectId: PROJECT_B, runId: RUN_A }) }
    );
    expect(resMismatch.status).toBe(404);
  });

  it("retorna atividades JSON no GET e stream SSE real no GET ?stream=true", async () => {
    const jsonRes = await getProjectRunActivities(
      makeReq(`https://studio.test/api/sites/${PROJECT_A}/runs/${RUN_A}/activities`),
      { params: Promise.resolve({ projectId: PROJECT_A, runId: RUN_A }) }
    );
    expect(jsonRes.status).toBe(200);
    const jsonBody = (await jsonRes.json()) as { activities: Array<{ id: string; message: string }> };
    expect(jsonBody.activities).toHaveLength(1);
    expect(jsonBody.activities[0].message).toBe("Gerando layout");

    const controller = new AbortController();
    const sseReq = new NextRequest(
      `https://studio.test/api/sites/${PROJECT_A}/runs/${RUN_A}/activities?stream=true`,
      { signal: controller.signal }
    );
    const sseRes = await getProjectRunActivities(sseReq, {
      params: Promise.resolve({ projectId: PROJECT_A, runId: RUN_A }),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    for (let i = 0; i < 4; i++) {
      const { value, done } = await reader.read();
      if (value) collected += decoder.decode(value, { stream: true });
      if (done || collected.includes("Gerando layout")) break;
    }
    controller.abort();
    await reader.cancel().catch(() => {});
    expect(collected).toContain("Gerando layout");
  });

  it("permite POST na rota do projeto e na rota legada com validação estrita", async () => {
    const postRes = await postProjectRunActivities(
      makeReq(`https://studio.test/api/sites/${PROJECT_A}/runs/${RUN_A}/activities`, "POST", {
        events: [{ type: "tool", message: "Escrevendo page.tsx", status: "completed", duration: 42 }],
      }),
      { params: Promise.resolve({ projectId: PROJECT_A, runId: RUN_A }) }
    );
    expect(postRes.status).toBe(200);
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0].run_id).toBe(RUN_A);

    const legacyPostRes = await postLegacyRunActivities(
      makeReq(`https://studio.test/api/sites/runs/${RUN_A}/activities`, "POST", {
        events: [{ type: "phase", message: "Build concluído", status: "completed" }],
      }),
      { params: Promise.resolve({ runId: RUN_A }) }
    );
    expect(legacyPostRes.status).toBe(200);
    expect(state.inserted).toHaveLength(2);
  });
});
