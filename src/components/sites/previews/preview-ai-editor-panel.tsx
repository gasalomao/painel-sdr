"use client";

import { useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  History,
  Loader2,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import styles from "@/app/sites/sites.module.css";
import { Button } from "@/components/ui/button";
import { ModelOptions } from "@/components/ai-module-shared";
import {
  PREVIEW_EDIT_COMMAND_OPTIONS,
  extractErrorMessage,
  formatRelativePt,
  jsonInit,
  sitesApiRequest,
  type AutonomousAiModel,
  type PreviewDetail,
  type PreviewEditCommand,
  type PreviewEditScope,
} from "./types";

export interface PreviewAiEditorPanelProps {
  detail: PreviewDetail;
  isActive: boolean;
  compatibleModels: AutonomousAiModel[];
  modelsLoading?: boolean;
  onEditSubmitted?: () => void;
  onRolledBack?: () => void;
}

const SCOPE_OPTIONS: ReadonlyArray<{ id: PreviewEditScope; label: string }> = [
  { id: "both", label: "Ambos" },
  { id: "desktop", label: "Desktop" },
  { id: "mobile", label: "Mobile" },
];

const MAX_INSTRUCTION_CHARS = 1500;

export function PreviewAiEditorPanel({
  detail,
  isActive,
  compatibleModels,
  modelsLoading = false,
  onEditSubmitted,
  onRolledBack,
}: PreviewAiEditorPanelProps): React.JSX.Element {
  const [command, setCommand] = useState<PreviewEditCommand>("freeform");
  const [instruction, setInstruction] = useState("");
  const [scope, setScope] = useState<PreviewEditScope>("both");
  const [includeVisualContext, setIncludeVisualContext] = useState(true);
  const [overrideModel, setOverrideModel] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const [confirmingVersionId, setConfirmingVersionId] = useState<string | null>(null);
  const [rollingBackVersionId, setRollingBackVersionId] = useState<string | null>(null);

  const selectedCommandMeta =
    PREVIEW_EDIT_COMMAND_OPTIONS.find((opt) => opt.id === command) ??
    PREVIEW_EDIT_COMMAND_OPTIONS[0];
  const trimmedInstruction = instruction.trim();
  const isSubmitDisabled =
    isActive ||
    submitting ||
    rollingBackVersionId !== null ||
    (command === "freeform" && trimmedInstruction.length === 0);

  async function handleSubmitEdit(): Promise<void> {
    if (isSubmitDisabled) return;
    setSubmitting(true);
    try {
      const res = await sitesApiRequest<{
        ok: boolean;
        action: "edit";
        leadId: number;
        runId?: string;
        previaStatus?: string;
        message?: string;
      }>(
        `/api/sites/previews/${detail.id}`,
        jsonInit(
          {
            action: "edit",
            instruction: trimmedInstruction,
            command,
            scope,
            includeVisualContext,
            overrideModel: overrideModel.trim() ? overrideModel.trim() : null,
          },
          "POST",
        ),
      );
      toast.success(res.message || "Ajuste com IA (/impeccable) enfileirado.");
      setInstruction("");
      onEditSubmitted?.();
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível aplicar o ajuste com IA."));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRollback(versionId: string): Promise<void> {
    if (rollingBackVersionId || isActive) return;
    setRollingBackVersionId(versionId);
    try {
      const res = await sitesApiRequest<{
        ok: boolean;
        action: "rollback";
        leadId: number;
        versionId: string;
        targetUrl?: string | null;
        trackedUrl?: string | null;
        qaScore?: number | null;
        message?: string;
      }>(
        `/api/sites/previews/${detail.id}`,
        jsonInit({ action: "rollback", versionId }, "POST"),
      );
      toast.success(res.message || "Versão anterior restaurada no ar.");
      setConfirmingVersionId(null);
      onRolledBack?.();
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível restaurar esta versão."));
    } finally {
      setRollingBackVersionId(null);
    }
  }

  const versions = detail.versions ?? [];

  return (
    <section className={styles.inspectorSection} aria-label="Editar site com IA">
      <h3>
        <Sparkles aria-hidden="true" />
        <span>Editar site com IA (/impeccable)</span>
      </h3>

      {detail.lastEditError && (
        <div role="alert" className={styles.safetyWarning}>
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[#fcd34d]" aria-hidden="true" />
          <div className="min-w-0 space-y-1">
            <strong className="block text-xs font-semibold text-[#fef0c7]">
              Último ajuste não aplicado
            </strong>
            <p className="m-0 text-xs text-[#f3e4bd]">{detail.lastEditError}</p>
            <p className="m-0 text-xs text-[#a7f3d0]">
              A versão anterior do site permaneceu no ar sem interrupção.
            </p>
          </div>
        </div>
      )}

      <div className={styles.editorBlock}>
        <span className={styles.retryModeLabel}>Comando de edição</span>
        <div
          className={styles.commandChipGrid}
          role="group"
          aria-label="Selecionar comando Impeccable"
        >
          {PREVIEW_EDIT_COMMAND_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              className={styles.commandChip}
              aria-pressed={command === option.id}
              disabled={isActive || submitting}
              title={option.hint}
              onClick={() => setCommand(option.id)}
            >
              {option.tag}
            </button>
          ))}
        </div>
        <p className={styles.fieldHint}>
          <strong className="text-[#edf2ee]">{selectedCommandMeta.label}:</strong>{" "}
          {selectedCommandMeta.hint}
        </p>
      </div>

      <div className={styles.field}>
        <div className="flex items-center justify-between gap-2">
          <label htmlFor="impeccable-edit-instruction">Instrução cirúrgica</label>
          <span className={styles.charCounter}>
            {instruction.length}/{MAX_INSTRUCTION_CHARS}
          </span>
        </div>
        <textarea
          id="impeccable-edit-instruction"
          rows={3}
          maxLength={MAX_INSTRUCTION_CHARS}
          value={instruction}
          disabled={isActive || submitting}
          onChange={(event) => setInstruction(event.target.value)}
          placeholder="Ex.: Aumente o contraste do botão principal no hero, reduza o espaçamento dos cards no mobile e troque o subtítulo para..."
          className={styles.editorTextarea}
        />
      </div>

      <div className={styles.editorBlock}>
        <span className={styles.retryModeLabel}>Escopo</span>
        <div className={styles.scopeTabs} role="group" aria-label="Escopo da alteração">
          {SCOPE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={styles.viewportBtn}
              aria-pressed={scope === opt.id}
              disabled={isActive || submitting}
              onClick={() => setScope(opt.id)}
            >
              <span>{opt.label}</span>
            </button>
          ))}
        </div>
      </div>

      <label className={styles.editorCheckboxRow}>
        <input
          type="checkbox"
          checked={includeVisualContext}
          disabled={isActive || submitting}
          onChange={(event) => setIncludeVisualContext(event.target.checked)}
        />
        <span>Enviar print atual (se o modelo suportar visão)</span>
      </label>

      <div className={styles.field}>
        <label htmlFor="impeccable-edit-model">Modelo para este ajuste (opcional)</label>
        <select
          id="impeccable-edit-model"
          value={overrideModel}
          disabled={isActive || submitting}
          onChange={(event) => setOverrideModel(event.target.value)}
          className="px-3"
        >
          <option value="">Manter padrão global</option>
          <ModelOptions models={compatibleModels} markNoVision />
        </select>
        {modelsLoading && (
          <p className={styles.fieldHint}>Carregando modelos compatíveis...</p>
        )}
      </div>

      <div className="space-y-2">
        <Button
          type="button"
          className="w-full"
          disabled={isSubmitDisabled}
          onClick={() => void handleSubmitEdit()}
        >
          {submitting ? (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <Sparkles className="size-4" aria-hidden="true" />
          )}
          <span>{submitting ? "Aplicando ajuste..." : "Aplicar ajuste com IA"}</span>
        </Button>
        <p className={styles.fieldHint}>
          Atualiza o site e mantém o mesmo link rastreado, sem enviar WhatsApp automático.
        </p>
      </div>

      {versions.length > 0 && (
        <div className={styles.versionsBlock}>
          <div className={styles.versionsHeader}>
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#edf2ee]">
              <History className="size-3.5 text-[#8fd8b6]" aria-hidden="true" />
              <span>Versões anteriores ({versions.length})</span>
            </span>
          </div>
          <ul className={styles.versionsList}>
            {versions.map((ver) => {
              const isConfirming = confirmingVersionId === ver.versionId;
              const isRollingBack = rollingBackVersionId === ver.versionId;
              return (
                <li key={ver.versionId} className={styles.versionItem}>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <strong className="text-xs font-semibold text-[#edf2ee]">
                        {ver.label}
                      </strong>
                      {ver.command && ver.command !== "freeform" && (
                        <span className={styles.originTag}>/{ver.command}</span>
                      )}
                      {typeof ver.qaScore === "number" && (
                        <span className={styles.originTag}>QA {ver.qaScore}/100</span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[#a5b1a8]">
                      <span>{formatRelativePt(ver.createdAt)}</span>
                      {ver.modelUsed && (
                        <code className={styles.monoCode}>{ver.modelUsed}</code>
                      )}
                    </div>
                    {ver.instruction && (
                      <p className="m-0 truncate text-xs text-[#c4d0c7]" title={ver.instruction}>
                        {ver.instruction}
                      </p>
                    )}
                  </div>

                  {isConfirming ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        className={`${styles.actionBtn} ${styles.actionBtnWarn}`}
                        disabled={isActive || isRollingBack}
                        onClick={() => void handleRollback(ver.versionId)}
                      >
                        {isRollingBack ? (
                          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <RotateCcw className="size-3.5" aria-hidden="true" />
                        )}
                        <span>{isRollingBack ? "Restaurando..." : "Confirmar"}</span>
                      </button>
                      <button
                        type="button"
                        className={styles.actionBtn}
                        disabled={isRollingBack}
                        onClick={() => setConfirmingVersionId(null)}
                      >
                        Cancelar
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={styles.actionBtn}
                      disabled={isActive || rollingBackVersionId !== null}
                      onClick={() => setConfirmingVersionId(ver.versionId)}
                    >
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      <span>Restaurar</span>
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
