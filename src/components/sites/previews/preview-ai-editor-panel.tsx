"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  History,
  ImagePlus,
  Loader2,
  RotateCcw,
  Sparkles,
  X,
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
  activeEditModel?: string | null;
  onEditSubmitted?: () => void;
  onRolledBack?: () => void;
}

interface PendingReferenceImage {
  id: string;
  name: string;
  dataUrl: string;
  sizeBytes: number;
}

const SCOPE_OPTIONS: ReadonlyArray<{ id: PreviewEditScope; label: string }> = [
  { id: "both", label: "Ambos" },
  { id: "desktop", label: "Desktop" },
  { id: "mobile", label: "Mobile" },
];

const MAX_INSTRUCTION_CHARS = 1500;
const MAX_REFERENCE_IMAGES = 3;
const MAX_RAW_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_COMPRESSED_BYTES = 3.5 * 1024 * 1024;
const MAX_IMAGE_DIMENSION_PX = 1600;
const ALLOWED_IMAGE_MIME_RE = /^image\/(png|jpeg|jpg|webp)$/i;

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Não foi possível ler a imagem."));
      }
    };
    reader.onerror = () => reject(new Error("Não foi possível ler a imagem."));
    reader.readAsDataURL(file);
  });
}

function estimateDataUrlBytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0) return 0;
  const b64 = dataUrl.slice(commaIdx + 1).replace(/\s+/g, "");
  return Math.floor((b64.length * 3) / 4);
}

function formatCompactKb(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function prepareReferenceImage(
  file: File,
  fallbackIndex: number,
): Promise<PendingReferenceImage> {
  const mime = (file.type || "").trim().toLowerCase();
  if (!ALLOWED_IMAGE_MIME_RE.test(mime)) {
    throw new Error("Formato não suportado. Cole ou anexe PNG, JPG ou WebP.");
  }
  if (file.size > MAX_RAW_UPLOAD_BYTES) {
    throw new Error("A imagem selecionada excede 15 MB.");
  }

  let dataUrl = await readFileAsDataUrl(file);

  // Redimensiona/comprime no navegador para manter prints nítidos e leves para visão da IA
  if (
    typeof window !== "undefined" &&
    typeof document !== "undefined" &&
    typeof Image !== "undefined"
  ) {
    try {
      const probeCanvas = document.createElement("canvas");
      const hasCanvas2d = Boolean(probeCanvas && typeof probeCanvas.getContext === "function" && probeCanvas.getContext("2d"));
      if (hasCanvas2d) {
        const compressed = await new Promise<string | null>((resolve) => {
          const img = new Image();
          const timeout = window.setTimeout(() => resolve(null), 4000);
          img.onload = () => {
            window.clearTimeout(timeout);
            try {
              const w = img.naturalWidth || img.width;
              const h = img.naturalHeight || img.height;
              if (!w || !h) {
                resolve(null);
                return;
              }
              const needsResize = w > MAX_IMAGE_DIMENSION_PX || h > MAX_IMAGE_DIMENSION_PX;
              const currentBytes = estimateDataUrlBytes(dataUrl);
              if (!needsResize && currentBytes <= 450 * 1024) {
                resolve(null);
                return;
              }
              const scale = needsResize ? Math.min(MAX_IMAGE_DIMENSION_PX / w, MAX_IMAGE_DIMENSION_PX / h) : 1;
              const targetW = Math.max(1, Math.round(w * scale));
              const targetH = Math.max(1, Math.round(h * scale));
              const canvas = document.createElement("canvas");
              canvas.width = targetW;
              canvas.height = targetH;
              const ctx = canvas.getContext("2d");
              if (!ctx) {
                resolve(null);
                return;
              }
              ctx.drawImage(img, 0, 0, targetW, targetH);
              const webpOut = canvas.toDataURL("image/webp", 0.88);
              const candidate =
                webpOut.startsWith("data:image/webp;base64,")
                  ? webpOut
                  : canvas.toDataURL("image/jpeg", 0.88);
              resolve(
                estimateDataUrlBytes(candidate) < currentBytes || needsResize ? candidate : null,
              );
            } catch {
              resolve(null);
            }
          };
          img.onerror = () => {
            window.clearTimeout(timeout);
            resolve(null);
          };
          img.src = dataUrl;
        });
        if (compressed && compressed.startsWith("data:image/")) {
          dataUrl = compressed;
        }
      }
    } catch {
      // mantém dataUrl original se canvas não estiver disponível (ex.: ambiente headless/test)
    }
  }

  const sizeBytes = estimateDataUrlBytes(dataUrl);
  if (sizeBytes <= 0 || sizeBytes > MAX_COMPRESSED_BYTES) {
    throw new Error("A imagem ficou acima de 3,5 MB mesmo após otimização. Use uma captura menor.");
  }

  const cleanName =
    (file.name || "").trim().slice(0, 80) ||
    `print-${fallbackIndex + 1}.${mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg"}`;

  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: cleanName,
    dataUrl,
    sizeBytes,
  };
}

export function PreviewAiEditorPanel({
  detail,
  isActive,
  compatibleModels,
  modelsLoading = false,
  activeEditModel = null,
  onEditSubmitted,
  onRolledBack,
}: PreviewAiEditorPanelProps): React.JSX.Element {
  const [command, setCommand] = useState<PreviewEditCommand>("freeform");
  const [instruction, setInstruction] = useState("");
  const [scope, setScope] = useState<PreviewEditScope>("both");
  const [includeVisualContext, setIncludeVisualContext] = useState(true);
  const [overrideModel, setOverrideModel] = useState("");
  const [attachments, setAttachments] = useState<PendingReferenceImage[]>([]);
  const [processingImages, setProcessingImages] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [confirmingVersionId, setConfirmingVersionId] = useState<string | null>(null);
  const [rollingBackVersionId, setRollingBackVersionId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelSelectRef = useRef<HTMLSelectElement>(null);

  const selectedCommandMeta =
    PREVIEW_EDIT_COMMAND_OPTIONS.find((opt) => opt.id === command) ??
    PREVIEW_EDIT_COMMAND_OPTIONS[0];
  const trimmedInstruction = instruction.trim();
  const effectiveModelRef =
    overrideModel.trim() ||
    activeEditModel?.trim() ||
    detail.liveModelUsed?.trim() ||
    detail.modelUsed?.trim() ||
    "";
  const effectiveModelMeta = effectiveModelRef
    ? compatibleModels.find((m) => m.id === effectiveModelRef) ?? null
    : null;
  const isEffectiveModelTextOnly = Boolean(
    effectiveModelMeta && effectiveModelMeta.supportsVision === false,
  );
  const isSubmitDisabled =
    isActive ||
    submitting ||
    processingImages ||
    rollingBackVersionId !== null ||
    (command === "freeform" && trimmedInstruction.length === 0 && attachments.length === 0);

  async function addReferenceImageFiles(rawFiles: File[]): Promise<void> {
    if (isActive || submitting || rawFiles.length === 0) return;
    const remainingSlots = MAX_REFERENCE_IMAGES - attachments.length;
    if (remainingSlots <= 0) {
      toast.info(`Limite de ${MAX_REFERENCE_IMAGES} imagens de referência por ajuste atingido.`);
      return;
    }

    const filesToProcess = rawFiles.slice(0, remainingSlots);
    if (rawFiles.length > remainingSlots) {
      toast.info(`Apenas as ${remainingSlots} primeira(s) imagem(ns) foram adicionadas (limite de ${MAX_REFERENCE_IMAGES}).`);
    }

    setProcessingImages(true);
    try {
      const prepared: PendingReferenceImage[] = [];
      for (let i = 0; i < filesToProcess.length; i++) {
        try {
          const item = await prepareReferenceImage(filesToProcess[i], attachments.length + i);
          prepared.push(item);
        } catch (err) {
          toast.error(extractErrorMessage(err, "Não foi possível anexar esta imagem."));
        }
      }
      if (prepared.length > 0) {
        setAttachments((prev) => [...prev, ...prepared].slice(0, MAX_REFERENCE_IMAGES));
      }
    } finally {
      setProcessingImages(false);
    }
  }

  function handleTextareaPaste(event: React.ClipboardEvent<HTMLTextAreaElement>): void {
    const items = event.clipboardData?.items;
    if (!items || items.length === 0) return;

    const imageFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length === 0) return;

    event.preventDefault();
    void addReferenceImageFiles(imageFiles);
  }

  function handleFileInputChange(event: React.ChangeEvent<HTMLInputElement>): void {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    if (files.length > 0) {
      void addReferenceImageFiles(files);
    }
  }

  function handleComposerDrop(event: React.DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragActive(false);
    if (isActive || submitting) return;
    const files = Array.from(event.dataTransfer?.files ?? []).filter((f) =>
      f.type.startsWith("image/"),
    );
    if (files.length > 0) {
      void addReferenceImageFiles(files);
    }
  }

  function removeAttachment(id: string): void {
    setAttachments((prev) => prev.filter((item) => item.id !== id));
  }

  async function handleSubmitEdit(): Promise<void> {
    if (isSubmitDisabled) return;
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        action: "edit",
        instruction: trimmedInstruction,
        command,
        scope,
        includeVisualContext,
        overrideModel: overrideModel.trim() ? overrideModel.trim() : null,
      };
      if (attachments.length > 0) {
        payload.referenceImages = attachments.map((item) => ({
          name: item.name,
          dataUrl: item.dataUrl,
        }));
      }

      const res = await sitesApiRequest<{
        ok: boolean;
        action: "edit";
        leadId: number;
        runId?: string;
        previaStatus?: string;
        message?: string;
      }>(`/api/sites/previews/${detail.id}`, jsonInit(payload, "POST"));
      toast.success(res.message || "Ajuste com IA (/impeccable) enfileirado.");
      setInstruction("");
      setAttachments([]);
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
        <div
          className={styles.editorComposer}
          data-drag-active={dragActive ? "true" : "false"}
          onDragOver={(event) => {
            if (isActive || submitting) return;
            event.preventDefault();
            if (!dragActive) setDragActive(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setDragActive(false);
            }
          }}
          onDrop={handleComposerDrop}
        >
          {attachments.length > 0 && (
            <div
              className={styles.editorAttachmentStrip}
              aria-label="Imagens de referência anexadas"
            >
              {attachments.map((item) => (
                <div
                  key={item.id}
                  className={styles.editorAttachmentThumb}
                  title={`${item.name} (${formatCompactKb(item.sizeBytes)})`}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={item.dataUrl}
                    alt={`Referência visual: ${item.name}`}
                    className={styles.editorAttachmentImg}
                  />
                  <button
                    type="button"
                    className={styles.editorAttachmentRemove}
                    disabled={isActive || submitting}
                    aria-label={`Remover imagem ${item.name}`}
                    onClick={() => removeAttachment(item.id)}
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            id="impeccable-edit-instruction"
            rows={3}
            maxLength={MAX_INSTRUCTION_CHARS}
            value={instruction}
            disabled={isActive || submitting}
            onChange={(event) => setInstruction(event.target.value)}
            onPaste={handleTextareaPaste}
            placeholder="Ex.: Aumente o contraste do botão principal no hero, reduza o espaçamento dos cards no mobile ou cole um print (Ctrl+V)..."
            className={styles.editorTextarea}
          />

          <div className={styles.editorComposerBar}>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              aria-label="Selecionar imagens de referência"
              className={styles.editorHiddenFileInput}
              disabled={isActive || submitting || processingImages || attachments.length >= MAX_REFERENCE_IMAGES}
              onChange={handleFileInputChange}
            />
            <button
              type="button"
              className={styles.editorAttachBtn}
              disabled={isActive || submitting || processingImages || attachments.length >= MAX_REFERENCE_IMAGES}
              onClick={() => fileInputRef.current?.click()}
            >
              {processingImages ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <ImagePlus className="size-3.5 text-[#8fd8b6]" aria-hidden="true" />
              )}
              <span>
                {attachments.length > 0
                  ? `Anexar (${attachments.length}/${MAX_REFERENCE_IMAGES})`
                  : "Anexar imagem"}
              </span>
            </button>
            <span className={styles.editorAttachHint}>
              Ctrl+V para colar print · até {MAX_REFERENCE_IMAGES} refs
            </span>
          </div>
        </div>
        {attachments.length > 0 && (
          <p className={styles.fieldHint}>
            Somente referência visual para a IA — não entra no site publicado nem no ZIP.
          </p>
        )}
      </div>

      {attachments.length > 0 && isEffectiveModelTextOnly && (
        <div role="alert" className={styles.safetyWarning}>
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[#fcd34d]" aria-hidden="true" />
          <div className="min-w-0 space-y-1.5">
            <strong className="block text-xs font-semibold text-[#fef0c7]">
              Modelo selecionado não tem visão
            </strong>
            <p className="m-0 text-xs text-[#f3e4bd]">
              <code className={styles.monoCode}>{effectiveModelRef}</code> roda em modo texto e não conseguirá ver a(s) imagem(ns) anexada(s). Escolha um modelo com visão abaixo para a IA enxergar sua referência.
            </p>
            <button
              type="button"
              className={styles.actionBtn}
              onClick={() => modelSelectRef.current?.focus()}
            >
              Escolher modelo com visão
            </button>
          </div>
        </div>
      )}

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
          ref={modelSelectRef}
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
