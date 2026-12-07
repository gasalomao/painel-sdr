// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ClientSession } from "@/lib/use-session";

const sessionState = vi.hoisted(() => ({
  session: { authenticated: true, clientId: "admin-1", isAdmin: true, impersonating: false } as ClientSession | null,
  loading: false,
  clientId: "admin-1" as string | null,
}));

vi.mock("@/lib/use-session", () => ({
  useClientSession: () => sessionState,
}));

import { AiThreadBanner } from "./ai-thread-banner";

describe("AiThreadBanner — paused_manual & human_takeover countdown", () => {
  beforeEach(() => {
    sessionState.session = { authenticated: true, clientId: "admin-1", isAdmin: true, impersonating: false };
    sessionState.loading = false;
    sessionState.clientId = "admin-1";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T15:00:00.000Z"));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("exibe banner âmbar de Handoff Humano / X1 e botão Reativar IA quando botStatus é paused_manual para admin/siteSeller", () => {
    render(
      <AiThreadBanner
        conversationId="5511999998888@s.whatsapp.net"
        botStatus="paused_manual"
        resumeAt={null}
        pausedBy="human"
        instanceName="inst-1"
      />,
    );

    expect(screen.getByText("Pausado para Handoff Humano / X1")).toBeTruthy();
    expect(
      screen.getByText(/Pausado para Handoff Humano \/ X1\. Atendimento mantido pelo operador humano/i),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /Reativar IA/i })).toBeTruthy();
    expect(screen.queryByText("Atendimento IA")).toBeNull();
  });

  it("falha fechado sem vazar Handoff Humano / X1 durante loading da sessão ou para cliente SaaS comum", () => {
    sessionState.session = null;
    sessionState.loading = true;
    sessionState.clientId = null;

    render(
      <AiThreadBanner
        conversationId="5511999998888@s.whatsapp.net"
        botStatus="paused_manual"
        resumeAt={null}
        pausedBy="human"
        instanceName="inst-1"
      />,
    );

    expect(screen.getByText("Atendimento humano")).toBeTruthy();
    expect(screen.queryByText(/Handoff Humano \/ X1/i)).toBeNull();

    cleanup();
    sessionState.session = { authenticated: true, clientId: "tenant-1", isAdmin: false, impersonating: false, features: {} };
    sessionState.loading = false;
    sessionState.clientId = "tenant-1";

    render(
      <AiThreadBanner
        conversationId="5511999998888@s.whatsapp.net"
        botStatus="paused_manual"
        resumeAt={null}
        pausedBy="human"
        instanceName="inst-1"
      />,
    );

    expect(screen.getByText("Atendimento humano")).toBeTruthy();
    expect(screen.queryByText(/Handoff Humano \/ X1/i)).toBeNull();
  });

  it("exibe contagem regressiva em tempo real para botStatus human_takeover com resumeAt futuro", () => {
    const resumeAt = new Date("2026-12-01T15:05:30.000Z").toISOString();

    render(
      <AiThreadBanner
        conversationId="5511999998888@s.whatsapp.net"
        botStatus="human_takeover"
        resumeAt={resumeAt}
        pausedBy="human"
        instanceName="inst-1"
      />,
    );

    expect(screen.getByText("Atendimento humano")).toBeTruthy();
    expect(screen.getByText("5m 30s")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(5_000);
    });

    expect(screen.getByText("5m 25s")).toBeTruthy();
  });
});
