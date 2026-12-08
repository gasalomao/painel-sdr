"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { AlertTriangle, Check, Loader2, Plus, Sparkles, X } from "lucide-react";
import styles from "@/app/sites/sites.module.css";
import { Button } from "@/components/ui/button";
import {
  extractErrorMessage,
  formatRelativePt,
  jsonInit,
  sitesApiRequest,
  type DesignGuidelineItem,
  type GuidelineStatus,
} from "./types";

type FilterStatus = "all" | GuidelineStatus;

const STATUS_LABELS: Record<GuidelineStatus, string> = {
  approved: "Aprovada",
  pending_approval: "Pendente",
  rejected: "Rejeitada",
};

const STATUS_CLASS: Record<GuidelineStatus, string> = {
  approved: styles.statusReady,
  pending_approval: styles.statusWait,
  rejected: styles.statusFailed,
};

export function DesignGuidelinesPanel(): React.JSX.Element {
  const [guidelines, setGuidelines] = useState<DesignGuidelineItem[] | null>(null);
  const [filter, setFilter] = useState<FilterStatus>("approved");
  const [nicheInput, setNicheInput] = useState("");
  const [ruleInput, setRuleInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const loadGuidelines = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await sitesApiRequest<{
        ok: boolean;
        guidelines: DesignGuidelineItem[];
      }>("/api/sites/guidelines", { signal });
      if (!signal?.aborted) {
        setGuidelines(Array.isArray(res.guidelines) ? res.guidelines : []);
        setError("");
      }
    } catch (err) {
      if (!signal?.aborted) {
        setError(extractErrorMessage(err, "Não foi possível carregar as diretrizes de design."));
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => loadGuidelines(controller.signal));
    return () => controller.abort();
  }, [loadGuidelines]);

  const counts = useMemo(() => {
    const list = guidelines ?? [];
    return {
      all: list.length,
      approved: list.filter((g) => g.status === "approved").length,
      pending_approval: list.filter((g) => g.status === "pending_approval").length,
      rejected: list.filter((g) => g.status === "rejected").length,
    };
  }, [guidelines]);

  const filtered = useMemo(() => {
    const list = guidelines ?? [];
    if (filter === "all") return list;
    return list.filter((g) => g.status === filter);
  }, [guidelines, filter]);

  async function handleCreate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const rule = ruleInput.trim();
    if (!rule || submitting) return;
    setSubmitting(true);
    try {
      const res = await sitesApiRequest<{
        ok: boolean;
        guideline: DesignGuidelineItem;
        message?: string;
      }>(
        "/api/sites/guidelines",
        jsonInit(
          {
            rule,
            niche: nicheInput.trim() || null,
            source: "manual",
          },
          "POST",
        ),
      );
      setGuidelines((prev) => [res.guideline, ...(prev ?? [])]);
      setRuleInput("");
      setNicheInput("");
      setFilter("pending_approval");
      toast.success("Diretriz criada como Pendente. Aprove-a para aplicar no DESIGN.md.");
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível registrar a diretriz."));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleReview(id: string, action: "approve" | "reject"): Promise<void> {
    if (busyId) return;
    setBusyId(id);
    try {
      const res = await sitesApiRequest<{
        ok: boolean;
        guideline: DesignGuidelineItem;
        message?: string;
      }>("/api/sites/guidelines", jsonInit({ id, action }, "PATCH"));
      setGuidelines((prev) =>
        (prev ?? []).map((item) => (item.id === id ? res.guideline : item)),
      );
      toast.success(
        action === "approve"
          ? "Diretriz aprovada e ativa para próximas gerações."
          : "Diretriz rejeitada e bloqueada para prompts.",
      );
    } catch (err) {
      toast.error(extractErrorMessage(err, "Falha ao atualizar status da diretriz."));
    } finally {
      setBusyId(null);
    }
  }

  const tabs: ReadonlyArray<{ id: FilterStatus; label: string; count: number }> = [
    { id: "approved", label: "Aprovadas", count: counts.approved },
    { id: "pending_approval", label: "Pendentes", count: counts.pending_approval },
    { id: "rejected", label: "Rejeitadas", count: counts.rejected },
    { id: "all", label: "Todas", count: counts.all },
  ];

  return (
    <div className="space-y-5">
      <form onSubmit={(event) => void handleCreate(event)} className="space-y-3">
        <div className={styles.fieldGrid2}>
          <div className={styles.field}>
            <label htmlFor="guideline-niche">Nicho de aplicação (vazio = Global)</label>
            <input
              id="guideline-niche"
              type="text"
              maxLength={80}
              value={nicheInput}
              onChange={(event) => setNicheInput(event.target.value)}
              placeholder="Ex.: Odontologia, Barbearia ou vazio para Global"
              disabled={submitting}
              className="px-3"
            />
          </div>
          <div className="flex items-end">
            <p className={styles.fieldHint}>
              Apenas diretrizes <strong>Aprovadas</strong> são injetadas no <code className={styles.monoCode}>DESIGN.md</code> do OpenCode.
            </p>
          </div>
        </div>

        <div className={styles.field}>
          <label htmlFor="guideline-rule">Nova diretriz de design (máx. 500 caracteres)</label>
          <textarea
            id="guideline-rule"
            rows={3}
            maxLength={500}
            value={ruleInput}
            onChange={(event) => setRuleInput(event.target.value)}
            placeholder="Ex.: Em clínicas médicas, usar tipografia limpa, mostrar CRO/CRM no rodapé e priorizar botão de agendamento no primeiro dobra."
            disabled={submitting}
            className="p-3"
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <span className="text-xs text-[#a5b1a8]">{ruleInput.length}/500 caracteres</span>
          <Button type="submit" disabled={submitting || !ruleInput.trim()}>
            {submitting ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Plus className="size-4" aria-hidden="true" />
            )}
            <span>{submitting ? "Registrando..." : "Adicionar diretriz"}</span>
          </Button>
        </div>
      </form>

      <div className={styles.pillRow} role="group" aria-label="Filtrar diretrizes por status">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={styles.pillButton}
            aria-pressed={filter === tab.id}
            onClick={() => setFilter(tab.id)}
          >
            <span>{tab.label}</span>
            <span className={styles.pillCount}>{tab.count}</span>
          </button>
        ))}
      </div>

      {error ? (
        <div role="alert" className={styles.errorBanner}>
          <div className={styles.errorBannerCopy}>
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
          <Button type="button" variant="outline" onClick={() => void loadGuidelines()}>
            Tentar novamente
          </Button>
        </div>
      ) : guidelines === null ? (
        <div role="status" aria-label="Carregando diretrizes" className="space-y-3">
          <div className={styles.skeletonBar} style={{ width: "80%", height: "16px" }} />
          <div className={styles.skeletonBar} style={{ width: "65%", height: "16px" }} />
        </div>
      ) : filtered.length === 0 ? (
        <div className={styles.emptyBox}>
          <Sparkles aria-hidden="true" />
          <h2>Nenhuma diretriz neste filtro</h2>
          <p>
            Adicione uma diretriz acima ou mude o filtro de status para revisar regras pendentes e aprovadas.
          </p>
        </div>
      ) : (
        <ul className={styles.guidelineList}>
          {filtered.map((item) => {
            const isBusy = busyId === item.id;
            return (
              <li key={item.id} className={styles.guidelineRow}>
                <div className={styles.guidelineCopy}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={styles.originTag}>{item.niche || "Geral"}</span>
                    <span className={`${styles.statusPill} ${STATUS_CLASS[item.status]}`}>
                      {STATUS_LABELS[item.status]}
                    </span>
                    <span className="text-xs text-[#a5b1a8]">
                      {formatRelativePt(item.updated_at || item.created_at)}
                    </span>
                  </div>
                  <p>{item.rule}</p>
                  {item.rejection_reason && (
                    <span className="text-xs text-[#fda4af]">Motivo: {item.rejection_reason}</span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {item.status !== "approved" && (
                    <button
                      type="button"
                      className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                      disabled={isBusy}
                      onClick={() => void handleReview(item.id, "approve")}
                    >
                      {isBusy ? (
                        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <Check className="size-3.5" aria-hidden="true" />
                      )}
                      <span>Aprovar</span>
                    </button>
                  )}
                  {item.status !== "rejected" && (
                    <button
                      type="button"
                      className={styles.actionBtn}
                      disabled={isBusy}
                      onClick={() => void handleReview(item.id, "reject")}
                    >
                      <X className="size-3.5 text-[#fda4af]" aria-hidden="true" />
                      <span>Rejeitar</span>
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
