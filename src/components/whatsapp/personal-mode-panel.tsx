"use client";

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { AlertCircle, Check, Loader2, Plus, ShieldAlert, ShieldCheck, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

export type PersonalInboundMode = "open" | "personal_leads_only";

export interface PersonalExclusionItem {
  id: string;
  canonical_phone: string;
  label: string | null;
  created_at?: string | null;
}

export interface PersonalModePanelProps {
  instanceName?: string | null;
  inboundMode: PersonalInboundMode;
  onChangeInboundMode?: (nextMode: PersonalInboundMode) => Promise<void> | void;
  savingMode?: boolean;
  compact?: boolean;
}

const MODE_OPTIONS: ReadonlyArray<{
  value: PersonalInboundMode;
  title: string;
  description: string;
}> = [
  {
    value: "open",
    title: "Atendimento aberto",
    description: "Padrão comercial. A IA atende qualquer número novo que chamar.",
  },
  {
    value: "personal_leads_only",
    title: "Modo número pessoal (só leads do CRM)",
    description:
      "A IA e o Chat interagem apenas com leads salvos no CRM. Contatos pessoais, grupos, status e canais são ignorados em silêncio, sem rejeitar ligações nem marcar lido.",
  },
];

export function formatPersonalPhoneDisplay(raw: string): string {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return raw;

  if (digits.startsWith("55") && (digits.length === 12 || digits.length === 13)) {
    const ddd = digits.slice(2, 4);
    const subscriber = digits.slice(4);
    if (subscriber.length === 9) {
      return `+55 (${ddd}) ${subscriber.slice(0, 5)}-${subscriber.slice(5)}`;
    }
    if (subscriber.length === 8) {
      return `+55 (${ddd}) ${subscriber.slice(0, 4)}-${subscriber.slice(4)}`;
    }
  }

  return `+${digits}`;
}

export function PersonalModePanel({
  instanceName,
  inboundMode,
  onChangeInboundMode,
  savingMode = false,
  compact = false,
}: PersonalModePanelProps) {
  const headingModeId = useId();
  const headingExclusionsId = useId();
  const phonesInputId = useId();
  const labelInputId = useId();

  const cleanInstance = typeof instanceName === "string" ? instanceName.trim() : "";
  const hasInstance = cleanInstance.length > 0;

  const [internalSavingMode, setInternalSavingMode] = useState(false);
  const [modeError, setModeError] = useState<string | null>(null);
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [exclusions, setExclusions] = useState<PersonalExclusionItem[]>([]);
  const [loadingExclusions, setLoadingExclusions] = useState(true);
  const [exclusionsError, setExclusionsError] = useState<string | null>(null);
  const [migrationRequired, setMigrationRequired] = useState(false);

  const [phonesInput, setPhonesInput] = useState("");
  const [labelInput, setLabelInput] = useState("");
  const [addingExclusion, setAddingExclusion] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const isSavingMode = Boolean(savingMode || internalSavingMode);

  const loadExclusions = useCallback(async (showSpinner = true) => {
    if (showSpinner) {
      setLoadingExclusions(true);
    }
    setExclusionsError(null);
    try {
      const res = await fetch("/api/personal-exclusions", { cache: "no-store" });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        items?: PersonalExclusionItem[];
        migrationRequired?: boolean;
        error?: string;
      } | null;

      if (res.status === 409 || data?.migrationRequired) {
        setMigrationRequired(true);
        setExclusions([]);
        return;
      }

      if (!res.ok) {
        setExclusionsError(data?.error || "Não foi possível carregar os números bloqueados.");
        return;
      }

      setMigrationRequired(false);
      setExclusions(Array.isArray(data?.items) ? data.items : []);
    } catch {
      setExclusionsError("Erro de rede ao carregar os números bloqueados.");
    } finally {
      setLoadingExclusions(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/personal-exclusions", { cache: "no-store" });
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          items?: PersonalExclusionItem[];
          migrationRequired?: boolean;
          error?: string;
        } | null;
        if (cancelled) return;

        if (res.status === 409 || data?.migrationRequired) {
          setMigrationRequired(true);
          setExclusions([]);
          return;
        }
        if (!res.ok) {
          setExclusionsError(data?.error || "Não foi possível carregar os números bloqueados.");
          return;
        }
        setMigrationRequired(false);
        setExclusions(Array.isArray(data?.items) ? data.items : []);
      } catch {
        if (!cancelled) {
          setExclusionsError("Erro de rede ao carregar os números bloqueados.");
        }
      } finally {
        if (!cancelled) {
          setLoadingExclusions(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSelectMode = async (nextMode: PersonalInboundMode) => {
    if (!hasInstance || isSavingMode || nextMode === inboundMode) return;
    setModeError(null);

    if (onChangeInboundMode) {
      try {
        await onChangeInboundMode(nextMode);
      } catch (err) {
        setModeError(err instanceof Error ? err.message : "Erro ao atualizar modo da instância.");
      }
      return;
    }

    setInternalSavingMode(true);
    try {
      const res = await fetch("/api/instances", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instance_name: cleanInstance,
          inbound_mode: nextMode,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        migrationRequired?: boolean;
      } | null;

      if (res.status === 409 || data?.migrationRequired) {
        setMigrationRequired(true);
        const msg =
          data?.error ||
          "Atualização do banco pendente (migration 042_personal_number_mode.sql) para salvar o modo.";
        setModeError(msg);
        toast.error(msg);
        return;
      }

      if (!res.ok || data?.ok === false) {
        const msg = data?.error || "Não foi possível alterar o modo da instância.";
        setModeError(msg);
        toast.error(msg);
        return;
      }

      toast.success(
        nextMode === "personal_leads_only"
          ? "Modo número pessoal ativado nesta instância."
          : "Atendimento aberto ativado nesta instância.",
      );
    } catch {
      const msg = "Erro de rede ao atualizar modo da instância.";
      setModeError(msg);
      toast.error(msg);
    } finally {
      setInternalSavingMode(false);
    }
  };

  const handleRadioKeyDown = (index: number, e: KeyboardEvent<HTMLButtonElement>) => {
    if (!hasInstance || isSavingMode) return;
    if (e.key === "ArrowDown" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowLeft") {
      e.preventDefault();
      const nextIndex = index === 0 ? 1 : 0;
      const nextOption = MODE_OPTIONS[nextIndex];
      radioRefs.current[nextIndex]?.focus();
      void handleSelectMode(nextOption.value);
    }
  };

  const handleAddExclusions = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const rawPhones = phonesInput.trim();
    if (!rawPhones || addingExclusion || migrationRequired) return;

    setAddingExclusion(true);
    setExclusionsError(null);
    try {
      const res = await fetch("/api/personal-exclusions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          phones: rawPhones,
          label: labelInput.trim() || undefined,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        added?: number;
        items?: PersonalExclusionItem[];
        migrationRequired?: boolean;
        error?: string;
      } | null;

      if (res.status === 409 || data?.migrationRequired) {
        setMigrationRequired(true);
        const msg =
          data?.error ||
          "Aplique a migration 042_personal_number_mode.sql antes de salvar números bloqueados.";
        setExclusionsError(msg);
        toast.error(msg);
        return;
      }

      if (!res.ok || data?.ok === false) {
        const msg = data?.error || "Não foi possível adicionar os números informados.";
        setExclusionsError(msg);
        toast.error(msg);
        return;
      }

      setPhonesInput("");
      setLabelInput("");
      if (Array.isArray(data?.items)) {
        setExclusions(data.items);
      } else {
        await loadExclusions();
      }
      const count = typeof data?.added === "number" ? data.added : 1;
      toast.success(
        count === 1
          ? "Número adicionado à lista de bloqueados."
          : `${count} números adicionados à lista de bloqueados.`,
      );
    } catch {
      const msg = "Erro de rede ao salvar números bloqueados.";
      setExclusionsError(msg);
      toast.error(msg);
    } finally {
      setAddingExclusion(false);
    }
  };

  const handleRemoveExclusion = async (item: PersonalExclusionItem) => {
    if (removingId || migrationRequired) return;
    setRemovingId(item.id);
    setExclusionsError(null);
    try {
      const res = await fetch(`/api/personal-exclusions?id=${encodeURIComponent(item.id)}`, {
        method: "DELETE",
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        migrationRequired?: boolean;
        error?: string;
      } | null;

      if (res.status === 409 || data?.migrationRequired) {
        setMigrationRequired(true);
        setExclusionsError(
          data?.error || "Aplique a migration 042_personal_number_mode.sql para remover exceções.",
        );
        return;
      }

      if (!res.ok || data?.ok === false) {
        const msg = data?.error || "Não foi possível remover o número.";
        setExclusionsError(msg);
        toast.error(msg);
        return;
      }

      setExclusions((prev) => prev.filter((entry) => entry.id !== item.id));
      toast.success("Número removido da lista de bloqueados.");
    } catch {
      const msg = "Erro de rede ao remover número bloqueado.";
      setExclusionsError(msg);
      toast.error(msg);
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <div
      className={cn(
        "rounded-xl border border-white/[0.08] bg-[#0d120f] text-[#edf2ee]",
        compact ? "p-3.5 space-y-4" : "p-4 sm:p-5 space-y-5",
      )}
    >
      {/* Bloco 1: Modo de operação do chip */}
      <section aria-labelledby={headingModeId} className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h4 id={headingModeId} className="text-sm font-semibold text-[#edf2ee]">
              Modo de operação do chip
            </h4>
            <p className="text-xs text-[#a5b1a8] mt-0.5 leading-relaxed">
              {hasInstance
                ? "Define se este número atende desconhecidos ou apenas leads salvos no CRM."
                : "Vincule uma instância WhatsApp para aplicar este modo à conexão."}
            </p>
          </div>
          {isSavingMode && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-300">
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              Salvando…
            </span>
          )}
        </div>

        <div
          role="radiogroup"
          aria-labelledby={headingModeId}
          aria-disabled={!hasInstance || isSavingMode}
          className={cn("grid gap-2.5", compact ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2")}
        >
          {MODE_OPTIONS.map((opt, idx) => {
            const selected = inboundMode === opt.value;
            const disabled = !hasInstance || isSavingMode;
            return (
              <button
                key={opt.value}
                ref={(el) => {
                  radioRefs.current[idx] = el;
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                tabIndex={selected ? 0 : -1}
                onKeyDown={(e) => handleRadioKeyDown(idx, e)}
                onClick={() => void handleSelectMode(opt.value)}
                className={cn(
                  "flex items-start gap-3 text-left rounded-xl border p-3.5 min-h-[44px] transition-colors focus-visible:outline-2 focus-visible:outline-emerald-300 focus-visible:outline-offset-2",
                  selected
                    ? "border-emerald-500/45 bg-[#14231b] text-[#edf2ee]"
                    : "border-white/[0.08] bg-[#141a16] text-[#edf2ee] hover:border-white/20 hover:bg-[#19221c]",
                  disabled && "opacity-55 cursor-not-allowed hover:border-white/[0.08] hover:bg-[#141a16]",
                  !disabled && "cursor-pointer",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border",
                    selected
                      ? "border-emerald-400 bg-emerald-400 text-[#0d120f]"
                      : "border-[#526356] bg-transparent",
                  )}
                >
                  {selected && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                </span>
                <span className="min-w-0 space-y-1">
                  <span
                    className={cn(
                      "block text-xs font-semibold leading-snug",
                      selected ? "text-emerald-200" : "text-[#edf2ee]",
                    )}
                  >
                    {opt.title}
                  </span>
                  <span className="block text-xs text-[#a5b1a8] leading-relaxed">
                    {opt.description}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        {!hasInstance && (
          <p className="text-xs text-[#b7c5bb] rounded-lg border border-white/[0.08] bg-[#141a16] px-3 py-2.5 leading-relaxed">
            Sem instância vinculada no momento. Assim que você selecionar um número WhatsApp acima, o modo escolhido passa a valer na conexão; os números bloqueados abaixo já ficam ativos na conta.
          </p>
        )}

        {inboundMode === "personal_leads_only" && (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-xl border border-emerald-500/30 bg-[#13261b] px-3.5 py-3 text-xs text-emerald-100"
          >
            <ShieldCheck className="w-4 h-4 shrink-0 text-emerald-300 mt-0.5" aria-hidden="true" />
            <div className="min-w-0 space-y-0.5 leading-relaxed">
              <p className="font-semibold text-emerald-200">
                Proteção de número pessoal ativa neste chip.
              </p>
              <p className="text-emerald-100/90">
                Use cadência moderada nos disparos e follow-ups para preservar a saúde do seu chip pessoal.
              </p>
            </div>
          </div>
        )}

        {modeError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-red-500/35 bg-[#2a1518] px-3.5 py-2.5 text-xs text-red-100"
          >
            <AlertCircle className="w-4 h-4 shrink-0 text-red-300 mt-0.5" aria-hidden="true" />
            <span className="leading-relaxed">{modeError}</span>
          </div>
        )}
      </section>

      <div className="border-t border-white/[0.08]" />

      {/* Bloco 2: Números bloqueados (exceções pessoais) */}
      <section aria-labelledby={headingExclusionsId} className="space-y-3">
        <div>
          <h4 id={headingExclusionsId} className="text-sm font-semibold text-[#edf2ee]">
            Números bloqueados (exceções pessoais)
          </h4>
          <p className="text-xs text-[#a5b1a8] mt-0.5 leading-relaxed">
            Lista compartilhada da conta: contatos bloqueados nunca recebem respostas da IA, follow-ups ou campanhas, mesmo no atendimento aberto.
          </p>
        </div>

        {migrationRequired && (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-[#271f12] px-3.5 py-3 text-xs text-amber-100"
          >
            <ShieldAlert className="w-4 h-4 shrink-0 text-amber-300 mt-0.5" aria-hidden="true" />
            <div className="min-w-0 space-y-0.5 leading-relaxed">
              <p className="font-semibold text-amber-200">
                Atualização de banco necessária (migration 042)
              </p>
              <p className="text-amber-100/90">
                Aplique a migration <code>042_personal_number_mode.sql</code> no banco para habilitar a lista compartilhada de números bloqueados.
              </p>
            </div>
          </div>
        )}

        <form onSubmit={(e) => void handleAddExclusions(e)} className="space-y-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_180px] gap-2.5 items-start">
            <div className="space-y-1 min-w-0">
              <label htmlFor={phonesInputId} className="block text-xs font-medium text-[#c5d2c8]">
                Telefone(s) para bloquear
              </label>
              <Textarea
                id={phonesInputId}
                value={phonesInput}
                onChange={(e) => setPhonesInput(e.target.value)}
                disabled={addingExclusion || migrationRequired}
                rows={2}
                placeholder="Ex.: (11) 99999-8888, 21988887777 (um por linha ou separados por vírgula)"
                className="min-h-[44px] bg-[#141a16] border-white/[0.12] text-sm text-[#edf2ee] placeholder:text-[#a5b1a8] rounded-xl resize-y"
              />
            </div>

            <div className="space-y-1 min-w-0">
              <label htmlFor={labelInputId} className="block text-xs font-medium text-[#c5d2c8]">
                Rótulo (opcional)
              </label>
              <Input
                id={labelInputId}
                value={labelInput}
                onChange={(e) => setLabelInput(e.target.value)}
                disabled={addingExclusion || migrationRequired}
                maxLength={60}
                placeholder="Ex.: Família, Sócio"
                className="h-11 bg-[#141a16] border-white/[0.12] text-sm text-[#edf2ee] placeholder:text-[#a5b1a8] rounded-xl"
              />
            </div>
          </div>

          <div className="flex justify-end">
            <Button
              type="submit"
              disabled={addingExclusion || migrationRequired || !phonesInput.trim()}
              className="min-h-11 w-full sm:w-auto px-4 rounded-xl bg-emerald-400 text-[#0d1f16] hover:bg-emerald-300 font-semibold text-xs gap-2"
            >
              {addingExclusion ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <Plus className="w-4 h-4" aria-hidden="true" />
              )}
              {addingExclusion ? "Adicionando…" : "Adicionar"}
            </Button>
          </div>
        </form>

        {exclusionsError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-red-500/35 bg-[#2a1518] px-3.5 py-2.5 text-xs text-red-100"
          >
            <AlertCircle className="w-4 h-4 shrink-0 text-red-300 mt-0.5" aria-hidden="true" />
            <span className="leading-relaxed">{exclusionsError}</span>
          </div>
        )}

        {loadingExclusions ? (
          <div className="space-y-2" aria-label="Carregando números bloqueados">
            <div className="h-11 rounded-xl border border-white/[0.06] bg-[#141a16]" />
            <div className="h-11 rounded-xl border border-white/[0.06] bg-[#141a16]" />
          </div>
        ) : exclusions.length === 0 ? (
          <p className="text-xs text-[#a5b1a8] rounded-xl border border-dashed border-white/[0.10] bg-[#141a16] px-3.5 py-3 leading-relaxed">
            Nenhum número bloqueado cadastrado ainda. Cole acima números pessoais que nunca devem receber atendimento da IA.
          </p>
        ) : (
          <ul aria-label="Lista de números bloqueados" className="space-y-2 max-h-60 overflow-y-auto pr-0.5">
            {exclusions.map((item) => {
              const formatted = formatPersonalPhoneDisplay(item.canonical_phone);
              const isRemoving = removingId === item.id;
              return (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.08] bg-[#141a16] px-3.5 py-2"
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="text-sm font-medium text-[#edf2ee] tabular-nums break-all">
                      {formatted}
                    </span>
                    {item.label && (
                      <span className="inline-flex items-center rounded-md border border-white/[0.08] bg-[#1b241e] px-2 py-0.5 text-xs text-[#c5d2c8]">
                        {item.label}
                      </span>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={isRemoving || migrationRequired}
                    onClick={() => void handleRemoveExclusion(item)}
                    aria-label={`Remover ${formatted} dos números bloqueados`}
                    className="min-h-11 min-w-11 shrink-0 rounded-lg text-[#b7c5bb] hover:text-red-200 hover:bg-red-500/15"
                  >
                    {isRemoving ? (
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <Trash2 className="w-4 h-4" aria-hidden="true" />
                    )}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
