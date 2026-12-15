import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChipAutopilotRow } from "../chip-autopilot-row";
import type { ChipGovernorMode, InstanceItem } from "../types";
import styles from "@/app/aquecer-chips/aquecer-chips.module.css";

function makeItem(overrides?: {
  governorMode?: ChipGovernorMode;
  fsmState?: InstanceItem["metaState"] extends infer M
    ? M extends { fsmState: infer S }
      ? S
      : never
    : never;
  permanentlyBanned?: boolean;
}): InstanceItem {
  const fsmState = overrides?.fsmState ?? "S1_QR_QUARANTINE";
  const permanentlyBanned = overrides?.permanentlyBanned ?? fsmState === "D4_RETIRED_BANNED";
  return {
    instance_name: "00000_numero2",
    connection_status: permanentlyBanned ? "close" : "open",
    phone_number: "557391810230",
    orphan: false,
    config: {
      client_id: "tenant-1",
      instance_name: "00000_numero2",
      enabled: false,
      stage: 1,
      stage_auto_progress: true,
      days_active: 1,
      consecutive_successful_days: 0,
      health_score: 100,
      is_quarantined: false,
      daily_target: 5,
      sent_today: 0,
      received_today: 0,
      error_count_today: 0,
      min_interval_seconds: 90,
      max_interval_seconds: 300,
      min_typing_seconds: 3,
      max_typing_seconds: 8,
      allowed_start_hour: 8,
      allowed_end_hour: 21,
      ai_model: "auto:free",
      ai_theme: "dia_a_dia",
      enable_typing: true,
      enable_blue_ticks: true,
      enable_reactions: true,
      enable_audio: true,
      enable_vcard: false,
      enable_status_posts: false,
      continuous_warmup: true,
      cohort: "virgin",
      meta_fsm_state: fsmState,
      permanently_banned: permanentlyBanned,
    },
    metaState: {
      cohort: "virgin",
      governorMode: overrides?.governorMode ?? "auto",
      fsmState,
      mti: {
        total: 68,
        infraStability: 80,
        graphDiversity: 60,
        reciprocityHealth: 70,
        behavioralEntropy: 72,
        validAge: 20,
        gateBlockers: ["Quarentena pós-QR (virgin): faltam ~47h das 48h obrigatórias."],
        nextState: "S2_SEEDING",
        daysToPhoneCheckin: 14,
      },
      coldCap: {
        safeDailyColdCap: 0,
        currentStep: 0,
        nextStep: null,
        canAdvanceStep: false,
        stepBlockers: [],
        maxAccelCap: 5,
        coldReplyRate: 0,
        unansweredColdRate: 0,
        optOutRate: 0,
      },
      phoneCheckin: {
        lastCheckinAt: new Date().toISOString(),
        daysSinceCheckin: 0,
        daysRemaining: 14,
        level: "ok",
        message: "OK",
      },
      preflight: {
        cleanDevice: true,
        twoFactorEnabled: true,
        profileComplete: true,
        anchorsSavedInPhone: true,
        physicalWarmup48h: true,
        proxyApproved: true,
        completedAt: new Date().toISOString(),
      },
      shadowban: {
        sent2h: 0,
        delivered2h: 0,
        singleTickRatio: 0,
        avgAckMs: null,
        canaryLastRunAt: null,
        canaryLastOk: null,
        suspectedShadowban: false,
      },
      budget: {
        coldUsed: 0,
        coldCap: 0,
        followupUsed: 0,
        followupCap: 0,
        maintenanceUsed: 0,
        maintenanceDue: 0,
        unansweredColdStreak: 0,
        hourlyUsed: 0,
        hourlyCap: 2,
        safeDailyColdCapacity: 0,
      },
      permanentlyBanned,
    },
  };
}

function renderRow(
  item: InstanceItem,
  onChangeGovernorMode = vi.fn().mockResolvedValue(undefined)
) {
  return {
    onChangeGovernorMode,
    ...render(
      <ChipAutopilotRow
        item={item}
        isDirty={false}
        isSaving={false}
        isReauditing={false}
        styles={styles}
        onToggleEnabled={vi.fn()}
        onChangeField={vi.fn()}
        onSaveConfig={vi.fn()}
        onChangeMmzapMode={vi.fn().mockResolvedValue(undefined)}
        onChangeGovernorMode={onChangeGovernorMode}
        onReauditDay0={vi.fn()}
        onOpenPairModal={vi.fn()}
        onOpenTestModal={vi.fn()}
      />
    ),
  };
}

afterEach(() => {
  cleanup();
});

describe("ChipAutopilotRow — controle do Modo do Governador", () => {
  it("renderiza 3 modos com aria-pressed correto e exige confirmação inline ao escolher Livre", async () => {
    const onChangeGovernorMode = vi.fn().mockResolvedValue(undefined);
    renderRow(makeItem({ governorMode: "auto", fsmState: "S1_QR_QUARANTINE" }), onChangeGovernorMode);

    const autoBtn = screen.getByRole("button", { name: "Automático" });
    const matureBtn = screen.getByRole("button", { name: "Maduro (S6)" });
    const freeBtn = screen.getByRole("button", { name: "Livre" });

    expect(autoBtn).toHaveAttribute("aria-pressed", "true");
    expect(matureBtn).toHaveAttribute("aria-pressed", "false");
    expect(freeBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText(/Quarentena Pós-QR \(S1\):/)).toBeInTheDocument();

    fireEvent.click(freeBtn);
    expect(onChangeGovernorMode).not.toHaveBeenCalled();

    const confirmBtn = screen.getByRole("button", { name: "Confirmar modo livre" });
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(onChangeGovernorMode).toHaveBeenCalledWith("00000_numero2", "free");
    });
  });

  it("aciona mature_s6 diretamente ao clicar em Maduro (S6)", async () => {
    const onChangeGovernorMode = vi.fn().mockResolvedValue(undefined);
    renderRow(makeItem({ governorMode: "auto" }), onChangeGovernorMode);

    fireEvent.click(screen.getByRole("button", { name: "Maduro (S6)" }));
    await waitFor(() => {
      expect(onChangeGovernorMode).toHaveBeenCalledWith("00000_numero2", "mature_s6");
    });
  });

  it("quando governorMode === free, exibe badge 'Trava desativada · Livre' e oculta alerta bloqueador S1", () => {
    renderRow(makeItem({ governorMode: "free", fsmState: "S1_QR_QUARANTINE" }));

    expect(screen.getByText("Trava desativada · Livre")).toBeInTheDocument();
    expect(screen.getByText("Disparo livre · Sem trava do aquecedor")).toBeInTheDocument();
    expect(screen.queryByText(/Quarentena Pós-QR \(S1\):/)).not.toBeInTheDocument();
  });

  it("mantém Maduro (S6) e Livre desabilitados quando chip está em D4_RETIRED_BANNED", () => {
    renderRow(makeItem({ governorMode: "auto", fsmState: "D4_RETIRED_BANNED", permanentlyBanned: true }));

    expect(screen.getByRole("button", { name: "Maduro (S6)" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Livre" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Automático" })).not.toBeDisabled();
  });
});
