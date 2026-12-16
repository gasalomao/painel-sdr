"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { AlertTriangle, ChevronDown, Cpu, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { ModelOptions } from "@/components/ai-module-shared";
import type { AiModel } from "@/hooks/use-ai-models";
import { cn } from "@/lib/utils";
import styles from "./inbox.module.css";

export interface X1ModelSelectorProps {
  canConfigureAiModels: boolean;
  impersonating?: boolean;
}

interface X1ModelApiState {
  scope: "global" | "client";
  activeModel: string | null;
  source: string | null;
  globalModel: string | null;
  clientOverrideModel: string | null;
  inheritedModel: string | null;
}

const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
let lazyModelsCache: { models: AiModel[]; fetchedAt: number } | null = null;

/** Utilitário interno para testes limparem o cache lazy de modelos entre cenários. */
export function __resetX1ModelSelectorCache(): void {
  lazyModelsCache = null;
}

function formatCompactModelName(modelId: string | null | undefined): string {
  const raw = String(modelId || "").trim();
  if (!raw) return "Herdar";
  if (raw.startsWith("combo:") || raw.startsWith("auto:")) return raw;
  const withoutProvider = raw.replace(/^(openrouter|gateway|nvidia|gemini):/i, "");
  const segments = withoutProvider.split("/");
  return segments[segments.length - 1] || withoutProvider;
}

function describeEffectiveSource(
  state: X1ModelApiState | null,
  selectedValue: string,
  impersonating: boolean,
): string {
  if (selectedValue) {
    return impersonating ? "override deste cliente" : "padrão global X1";
  }
  const source = state?.source || "";
  if (source === "client_override") {
    return "override deste cliente";
  }
  if (source === "global" || source === "global_setting" || (impersonating && state?.globalModel)) {
    return "padrão global X1";
  }
  if (source === "agent") return "herdado do agente";
  if (source === "client" || source === "client_default") return "herdado do cliente";
  if (source === "auto_free_fast" || source === "fallback") return "automático do sistema";
  return "herdado do agente/cliente";
}

export function X1ModelSelector({
  canConfigureAiModels,
  impersonating = false,
}: X1ModelSelectorProps) {
  if (!canConfigureAiModels) return null;
  return <X1ModelSelectorInner impersonating={impersonating} />;
}

function X1ModelSelectorInner({ impersonating }: { impersonating: boolean }) {
  const selectId = useId();
  const scope: "client" | "global" = impersonating ? "client" : "global";

  const [open, setOpen] = useState(false);
  const [configLoading, setConfigLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [modelState, setModelState] = useState<X1ModelApiState | null>(null);

  const [models, setModels] = useState<AiModel[]>(() =>
    lazyModelsCache && Date.now() - lazyModelsCache.fetchedAt < MODELS_CACHE_TTL_MS
      ? lazyModelsCache.models
      : [],
  );
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);

  const applyServerState = useCallback(
    (payload: Record<string, unknown> | null) => {
      if (!payload) return;
      const globalModel =
        typeof payload.globalModel === "string" && payload.globalModel.trim()
          ? payload.globalModel.trim()
          : null;
      const clientOverrideModel =
        typeof payload.clientOverrideModel === "string" && payload.clientOverrideModel.trim()
          ? payload.clientOverrideModel.trim()
          : null;
      const activeModel =
        typeof payload.activeModel === "string" && payload.activeModel.trim()
          ? payload.activeModel.trim()
          : null;
      const inheritedModel =
        typeof payload.inheritedModel === "string" && payload.inheritedModel.trim()
          ? payload.inheritedModel.trim()
          : null;
      const source = typeof payload.source === "string" ? payload.source : null;
      const serverScope =
        payload.scope === "client" || payload.scope === "global"
          ? payload.scope
          : scope;

      setModelState({
        scope: serverScope,
        activeModel,
        source,
        globalModel,
        clientOverrideModel,
        inheritedModel,
      });
    },
    [scope],
  );

  // Carrega o modelo atual do X1 ao montar (somente quando canConfigureAiModels === true).
  useEffect(() => {
    let cancelled = false;
    fetch("/api/inbox/x1-copilot/model", { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json().catch(() => null)) as Record<string, unknown> | null;
      })
      .then((data) => {
        if (cancelled || !data?.ok) return;
        applyServerState(data);
      })
      .catch(() => {
        // Degradação graciosa: mantém o botão funcional em modo "Herdar".
      })
      .finally(() => {
        if (!cancelled) setConfigLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [applyServerState]);

  const loadModels = useCallback(async (force = false) => {
    if (
      !force &&
      lazyModelsCache &&
      Date.now() - lazyModelsCache.fetchedAt < MODELS_CACHE_TTL_MS &&
      lazyModelsCache.models.length > 0
    ) {
      setModels(lazyModelsCache.models);
      setModelsError(null);
      return;
    }

    setModelsLoading(true);
    setModelsError(null);
    try {
      const url = force ? "/api/ai-models?refresh=1" : "/api/ai-models";
      const res = await fetch(url, { cache: "no-store" });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        models?: AiModel[];
        error?: string;
      } | null;

      if (res.ok && data?.success && Array.isArray(data.models)) {
        lazyModelsCache = { models: data.models, fetchedAt: Date.now() };
        setModels(data.models);
      } else {
        setModelsError(
          data?.error || "Não foi possível carregar os modelos disponíveis agora.",
        );
      }
    } catch {
      setModelsError("Falha de conexão ao listar modelos de IA.");
    } finally {
      setModelsLoading(false);
    }
  }, []);

  // Busca /api/ai-models de forma lazy apenas quando o Admin abre o seletor.
  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen);
      if (nextOpen) {
        void loadModels(false);
      }
    },
    [loadModels],
  );

  const selectedValue = useMemo(() => {
    if (!modelState) return "";
    return impersonating
      ? modelState.clientOverrideModel || ""
      : modelState.globalModel || "";
  }, [modelState, impersonating]);

  const effectiveModel = useMemo(() => {
    if (selectedValue) return selectedValue;
    return modelState?.activeModel || modelState?.inheritedModel || null;
  }, [selectedValue, modelState]);

  const compactLabel = useMemo(() => {
    if (configLoading && !modelState) return "X1";
    if (!selectedValue) return "Herdar";
    return formatCompactModelName(selectedValue);
  }, [configLoading, modelState, selectedValue]);

  const scopeBadge = impersonating ? "Cliente" : "Global";
  const headerTitle = impersonating
    ? "Modelo do Copiloto X1 · Somente este cliente"
    : "Modelo do Copiloto X1 · Padrão Global";
  const headerDescription = impersonating
    ? "Aplica um modelo exclusivo ao Copiloto X1 desta conta, sem alterar os demais clientes."
    : "Define o modelo padrão do Copiloto X1 para contas sem configuração própria.";

  const hasSavedFallback = Boolean(
    selectedValue && !models.some((m) => m.id === selectedValue),
  );

  const handleModelChange = async (nextValue: string) => {
    if (saving) return;
    const normalized = nextValue.trim();
    const previousState = modelState;

    setSaving(true);
    try {
      const res = await fetch("/api/inbox/x1-copilot/model", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: normalized || null,
          scope,
        }),
      });
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !data?.ok) {
        throw new Error(
          typeof data?.error === "string"
            ? data.error
            : "Não foi possível atualizar o modelo do Copiloto X1.",
        );
      }

      if (
        "activeModel" in data ||
        "globalModel" in data ||
        "clientOverrideModel" in data
      ) {
        applyServerState(data);
      } else {
        setModelState((prev) => ({
          scope,
          activeModel: normalized || prev?.inheritedModel || null,
          source: normalized ? scope : "inherited",
          globalModel: impersonating ? prev?.globalModel ?? null : normalized || null,
          clientOverrideModel: impersonating ? normalized || null : prev?.clientOverrideModel ?? null,
          inheritedModel: prev?.inheritedModel ?? null,
        }));
      }

      if (!normalized) {
        toast.success(
          impersonating
            ? "Copiloto X1 deste cliente voltou ao modo automático (herdar)."
            : "Copiloto X1 voltou ao modo automático (herdar modelo).",
        );
      } else {
        const shortName = formatCompactModelName(normalized);
        toast.success(
          impersonating
            ? `Modelo X1 deste cliente definido para ${shortName}.`
            : `Modelo global do Copiloto X1 definido para ${shortName}.`,
        );
      }
    } catch (err: unknown) {
      setModelState(previousState);
      toast.error(
        err instanceof Error
          ? err.message
          : "Erro ao salvar o modelo do Copiloto X1.",
      );
    } finally {
      setSaving(false);
    }
  };

  const triggerTitle = selectedValue
    ? `Modelo do Copiloto X1 (${scopeBadge}): ${selectedValue}. Clique para alterar.`
    : effectiveModel
      ? `Copiloto X1 (${scopeBadge}) em modo herança — usando ${effectiveModel}. Clique para alterar.`
      : `Configurar modelo do Copiloto X1 (${scopeBadge}).`;

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger
        type="button"
        disabled={saving}
        title={triggerTitle}
        aria-label={`Modelo do Copiloto X1 (${scopeBadge}): ${compactLabel}`}
        className={cn(
          "inline-flex min-h-[34px] max-w-full items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-[background-color,border-color,color] duration-150 cursor-pointer outline-none disabled:opacity-50",
          open || selectedValue
            ? "border-[#35634a] bg-[#16271e] text-[#edf2ee] hover:bg-[#1c3126]"
            : "border-[#303a32] bg-[#141916] text-[#c4d2c8] hover:border-[#425247] hover:bg-[#1e2620] hover:text-[#edf2ee]",
        )}
      >
        {saving ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#6ee7b7]" aria-hidden="true" />
        ) : (
          <Cpu
            className={cn(
              "h-3.5 w-3.5 shrink-0",
              selectedValue ? "text-[#6ee7b7]" : "text-[#8daa97]",
            )}
            aria-hidden="true"
          />
        )}
        <span className="truncate max-w-[132px] sm:max-w-[176px]">
          {compactLabel}
        </span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none",
            impersonating
              ? "border-[#35634a] bg-[#1e3829] text-[#9ce9bc]"
              : "border-[#303a32] bg-[#222a24] text-[#a5b1a8]",
          )}
        >
          {scopeBadge}
        </span>
        <ChevronDown
          className={cn(
            "h-3 w-3 shrink-0 text-[#a5b1a8] transition-transform duration-150",
            open && "rotate-180",
          )}
          aria-hidden="true"
        />
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="end"
          sideOffset={8}
          className="isolate z-50 outline-none"
        >
          <Popover.Popup
            aria-label={headerTitle}
            className={cn(
              styles.portal,
              "w-[min(352px,calc(100vw-24px))] rounded-xl border border-[#3b483e] bg-[#181d19] p-3.5 text-[#edf2ee] shadow-[0_16px_40px_rgba(0,0,0,0.5)] outline-none",
            )}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-xs font-semibold leading-snug text-[#edf2ee]">
                  {headerTitle}
                </h3>
                <p className="mt-1 text-[11px] leading-relaxed text-[#a5b1a8]">
                  {headerDescription}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void loadModels(true)}
                disabled={modelsLoading || saving}
                title="Atualizar lista de modelos em tempo real"
                aria-label="Atualizar lista de modelos"
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[#303a32] bg-[#101411] text-[#a5b1a8] hover:border-[#425247] hover:bg-[#222a24] hover:text-[#edf2ee] transition-colors cursor-pointer disabled:opacity-50"
              >
                <RefreshCw
                  className={cn("h-3.5 w-3.5", modelsLoading && "animate-spin")}
                  aria-hidden="true"
                />
              </button>
            </div>

            <div className="mt-3 space-y-2">
              <label
                htmlFor={selectId}
                className="block text-[11px] font-medium text-[#c4d2c8]"
              >
                Modelo selecionado
              </label>

              {modelsLoading && models.length === 0 ? (
                <div
                  role="status"
                  aria-label="Carregando modelos de IA"
                  className="h-[38px] w-full animate-pulse rounded-lg border border-[#303a32] bg-[#222a24]"
                />
              ) : (
                <select
                  id={selectId}
                  value={selectedValue}
                  disabled={saving}
                  onChange={(e) => void handleModelChange(e.target.value)}
                  className="min-h-[38px] w-full rounded-lg border border-[#3b483e] bg-[#101411] px-2.5 py-1.5 text-xs text-[#edf2ee] focus:border-[#6ee7b7] focus:outline-none disabled:opacity-60 cursor-pointer"
                >
                  <option value="" className="bg-neutral-900 text-white">
                    Automático (herdar modelo do agente/cliente)
                  </option>
                  {hasSavedFallback && (
                    <option value={selectedValue} className="bg-neutral-900 text-white">
                      {selectedValue} (salvo)
                    </option>
                  )}
                  <ModelOptions models={models} />
                </select>
              )}

              {modelsError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-[#6b5736] bg-[#30291d] px-2.5 py-2 text-[11px] leading-relaxed text-[#e4cba4]"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#efcd93]" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <p>{modelsError}</p>
                    <button
                      type="button"
                      onClick={() => void loadModels(true)}
                      className="mt-1 font-medium text-[#f4dfa8] underline underline-offset-2 hover:text-white cursor-pointer"
                    >
                      Tentar novamente
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="mt-3 flex items-center justify-between gap-2 border-t border-[#262e28] pt-2.5 text-[11px]">
              <span className="shrink-0 text-[#a5b1a8]">Em uso agora</span>
              <span
                className="min-w-0 truncate text-right font-mono text-[#9ce9bc]"
                title={effectiveModel || "Automático"}
              >
                {effectiveModel || "Automático"}
              </span>
            </div>
            <p className="mt-1 text-right text-[10px] text-[#8daa97]">
              {saving
                ? "Salvando alteração..."
                : `Origem: ${describeEffectiveSource(modelState, selectedValue, impersonating)}`}
            </p>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
