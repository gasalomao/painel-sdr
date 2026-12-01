// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { AiThreadBanner } from "./ai-thread-banner";

describe("AiThreadBanner — paused_manual & human_takeover countdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T15:00:00.000Z"));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("exibe banner âmbar de Handoff Humano / X1 e botão Reativar IA quando botStatus é paused_manual", () => {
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
