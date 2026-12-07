"use client";

import { useEffect, useState, useCallback } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Header } from "@/components/layout/header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { confirmAction } from "@/components/ui/confirm-dialog";
import { cn } from "@/lib/utils";
import {
  Bot, Sparkles, Save, Loader2, AlertCircle, Check, Plus, Trash2,
  ChevronUp, ChevronDown, Wand2, Power, RefreshCw, ClipboardCheck,
  History, ArrowRight, Globe, Pencil, Search, FileText, Eye, EyeOff,
} from "lucide-react";
import { ModelOptions } from "@/components/ai-module-shared";
import type { GroupableModel } from "@/lib/model-grouping";
import styles from "./organizador.module.css";

const SECTIONS = [
  ["config", "Configuração"],
  ["kanban", "Kanban"],
  ["suggest", "Sugestões IA"],
  ["history", "Histórico"],
  ["effective", "Prompt completo"],
] as const;
type Section = typeof SECTIONS[number][0];

/* ============================================================
   TYPES
============================================================ */
type AgentRef = { id: number; name: string; role: string | null };

type SyncWarning = { code: string; severity: "warn" | "info"; message: string };
type SyncDiagnostics = { inSync: boolean; warnings: SyncWarning[]; missingKeysInPrompt: string[] };

type AuditReport = {
  totalLeads: number;
  healthy: boolean;
  issuesCount: number;
  metrics: {
    nullStatusCount: number;
    orphanStatusCount: number;
    invalidNumberOutOfDiscardCount: number;
    nullNomeCount: number;
    genericRazaoCount: number;
    missingResumoWithChatCount: number;
    ownChipsAsLeadsCount: number;
    appointmentMisalignedCount: number;
    previewMisalignedCount: number;
  };
  syncDiagnostics: SyncDiagnostics;
};

type OrganizerState = {
  enabled: boolean;
  prompt: string;
  defaultPrompt: string;
  effectivePrompt: string;
  globalEnabled: boolean;
  lastRun: string | null;
  executionHour: number;
  model: string;
  provider: string;
  isAdmin: boolean;
  agents: AgentRef[];
  syncDiagnostics?: SyncDiagnostics | null;
};

type KanbanColumn = {
  id: string;
  status_key: string;
  label: string;
  color: string;
  order_index: number;
  is_system: boolean;
  is_terminal: boolean;
};

type Suggestion = {
  business_type: string;
  columns: Array<{ status_key: string; label: string; color: string; is_terminal?: boolean; rationale?: string }>;
  organizer_prompt: string;
};

type AiModel = GroupableModel;

type HistoryItem = {
  id: number;
  remote_jid: string;
  nome_negocio: string | null;
  status_antigo: string;
  status_novo: string;
  razao: string | null;
  resumo: string | null;
  batch_id: string | null;
  created_at: string;
};

type RunItem = {
  id: number;
  batch_id: string | null;
  triggered_by: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  model: string | null;
  chats_analyzed: number;
  leads_moved: number;
  status: string;
  summary: string | null;
};

const DEFAULT_COLOR = "#6b7280";
const PRESET_COLORS = [
  "#3b82f6", "#06b6d4", "#10b981", "#22c55e", "#eab308",
  "#f97316", "#ef4444", "#a855f7", "#ec4899", "#6b7280",
];

export default function OrganizadorPage() {
  const [section, setSection] = useState<Section>("config");
  const [org, setOrg] = useState<OrganizerState | null>(null);
  const [columns, setColumns] = useState<KanbanColumn[]>([]);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [runs, setRuns] = useState<RunItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  // Prompt + enabled + hour draft (local)
  const [promptDraft, setPromptDraft] = useState("");
  const [enabledDraft, setEnabledDraft] = useState(true);
  const [hourDraft, setHourDraft] = useState<number>(20);
  const [savingOrg, setSavingOrg] = useState(false);

  // Global toggle (só admin)
  const [savingGlobal, setSavingGlobal] = useState(false);
  // Modelo (só admin)
  const [models, setModels] = useState<AiModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [savingModel, setSavingModel] = useState(false);
  const [defaultAiModel, setDefaultAiModel] = useState<string | null>(null);
  const [suggestModel, setSuggestModel] = useState<string>("");

  // Kanban
  const [newColLabel, setNewColLabel] = useState("");
  const [newColColor, setNewColColor] = useState(DEFAULT_COLOR);
  const [newColTerminal, setNewColTerminal] = useState(false);
  const [addingColumn, setAddingColumn] = useState(false);
  const [movingColumn, setMovingColumn] = useState(false);
  const [colLabelDrafts, setColLabelDrafts] = useState<Record<string, string>>({});

  // IA Suggest
  const [suggestAgentId, setSuggestAgentId] = useState<number | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  // Edição manual da sugestão antes de aplicar
  const [editingSuggestion, setEditingSuggestion] = useState(false);

  // Histórico: busca + linha expandida
  const [historyQuery, setHistoryQuery] = useState("");
  const [expandedHistoryId, setExpandedHistoryId] = useState<number | null>(null);
  const [clearingHistory, setClearingHistory] = useState(false);
  const [deletingHistoryId, setDeletingHistoryId] = useState<number | null>(null);

  // Prompt EFETIVO completo (o que de fato vai pra IA)
  const [effective, setEffective] = useState<{
    fullPrompt: string;
    customPrompt: string | null;
    defaultBasePrompt: string;
    kanbanAppendix: string;
    dateContext: string;
  } | null>(null);
  const [effectiveVisible, setEffectiveVisible] = useState(false);
  const [editingDefault, setEditingDefault] = useState(false);
  const [defaultDraft, setDefaultDraft] = useState("");
  // Sugestão de prompt pelo /api/organizer/suggest-prompt — preview antes de aplicar
  const [promptSuggesting, setPromptSuggesting] = useState(false);
  const [promptSuggestion, setPromptSuggestion] = useState<{ business_type: string; organizer_prompt: string } | null>(null);

  // Disparo manual ("Rodar agora") — só pra essa conta
  const [runningNow, setRunningNow] = useState(false);

  // Auditoria automática de integridade CRM (0 tokens)
  const [auditReport, setAuditReport] = useState<AuditReport | null>(null);
  const [auditing, setAuditing] = useState(false);

  // ============= LOAD =============
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const [orgRes, kbRes, histRes, effRes] = await Promise.all([
        fetch("/api/organizer", { cache: "no-store" }).then((r) => r.json()),
        fetch("/api/kanban-columns", { cache: "no-store" }).then((r) => r.json()),
        fetch("/api/organizer/history?limit=100", { cache: "no-store" }).then((r) => r.json()),
        fetch("/api/organizer/effective-prompt", { cache: "no-store" }).then((r) => r.json()),
      ]);
      if (effRes?.ok) {
        setEffective({
          fullPrompt: effRes.fullPrompt,
          customPrompt: effRes.customPrompt,
          defaultBasePrompt: effRes.defaultBasePrompt,
          kanbanAppendix: effRes.kanbanAppendix,
          dateContext: effRes.dateContext,
        });
        setDefaultDraft(effRes.defaultBasePrompt);
      }
      if (orgRes.ok) {
        const o: OrganizerState = {
          enabled: orgRes.enabled,
          prompt: orgRes.prompt,
          defaultPrompt: orgRes.defaultPrompt,
          effectivePrompt: orgRes.effectivePrompt || orgRes.defaultPrompt || "",
          globalEnabled: orgRes.globalEnabled,
          lastRun: orgRes.lastRun,
          executionHour: orgRes.executionHour,
          model: orgRes.model || "(admin precisa configurar)",
          provider: orgRes.provider || "Gemini",
          isAdmin: !!orgRes.isAdmin,
          agents: orgRes.agents || [],
          syncDiagnostics: orgRes.syncDiagnostics || null,
        };
        setOrg(o);
        setPromptDraft(orgRes.prompt || "");
        setEnabledDraft(orgRes.enabled);
        setHourDraft(typeof orgRes.executionHour === "number" ? orgRes.executionHour : 20);
        // Default: 1º agente do cliente pra sugestão
        if (o.agents.length > 0 && suggestAgentId === null) setSuggestAgentId(o.agents[0].id);
      }
      if (kbRes.ok) {
        setColumns(kbRes.columns);
        setColLabelDrafts({});
      }
      if (histRes.ok) {
        setHistory(histRes.history || []);
        setRuns(histRes.runs || []);
      }
      // Buscar sessão pra defaultAiModel
      try {
        const sessRes = await fetch("/api/auth/session");
        const session = await sessRes.json();
        setDefaultAiModel(session?.defaultAiModel || null);
      } catch {}
      // Carregar modelos pra todos (admin e não-admin)
      setModelsLoading(true);
      try {
        const m = await fetch("/api/ai-models", { cache: "no-store" }).then((r) => r.json());
        if (m.success && Array.isArray(m.models)) setModels(m.models);
      } catch { /* ignore */ }
      finally { setModelsLoading(false); }
    } catch (err: any) {
      setError(err?.message || "Falha ao carregar");
    } finally {
      setLoading(false);
    }
  }, [suggestAgentId]);

  useEffect(() => { reload();   }, []);

  // ============= ACTIONS =============
  const saveGlobalToggle = async (enabled: boolean) => {
    if (!org) return;
    setSavingGlobal(true);
    setError(null);
    try {
      const r = await fetch("/api/organizer/global-toggle", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        const msg = d.error || "Falha ao atualizar controle global";
        setError(msg);
        toast.error(msg);
      } else {
        setInfo(enabled ? "Organizador ativado GLOBALMENTE" : "Organizador desativado globalmente");
        setTimeout(() => setInfo(null), 3000);
        reload();
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Falha de rede ao atualizar controle global";
      setError(msg);
      toast.error(msg);
    } finally { setSavingGlobal(false); }
  };

  const saveModel = async (newModel: string) => {
    if (!org || newModel === org.model) return;
    setSavingModel(true);
    try {
      const r = await fetch("/api/organizer/model", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: newModel }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        const msg = d.error || "Falha ao atualizar modelo";
        setError(msg);
        toast.error(msg);
      } else {
        setInfo("Modelo atualizado: " + newModel);
        setTimeout(() => setInfo(null), 3000);
        reload();
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Falha de rede ao atualizar modelo";
      setError(msg);
      toast.error(msg);
    } finally { setSavingModel(false); }
  };

  const saveOrg = async () => {
    setSavingOrg(true);
    setError(null);
    try {
      const r = await fetch("/api/organizer", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: enabledDraft, prompt: promptDraft, executionHour: hourDraft }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        const msg = d.error || "Falha ao salvar configuração";
        setError(msg);
        toast.error(msg);
      } else {
        setInfo("Configuração do cliente salva");
        setTimeout(() => setInfo(null), 2500);
        reload();
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Falha de rede ao salvar configuração";
      setError(msg);
      toast.error(msg);
    } finally { setSavingOrg(false); }
  };

  // ============= HISTÓRICO: delete =============
  const deleteHistoryItem = async (id: number) => {
    if (deletingHistoryId !== null) return;
    const confirmed = await confirmAction({
      title: "Apagar movimentação",
      description: "Apagar essa movimentação do histórico? O lead em si NÃO é afetado.",
      confirmLabel: "Apagar",
      variant: "destructive",
    });
    if (!confirmed) return;
    setDeletingHistoryId(id);
    try {
      const r = await fetch(`/api/organizer/history?id=${id}`, { method: "DELETE" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        toast.error("Erro: " + (d.error || "Falha ao apagar movimentação"));
        return;
      }
      setHistory((prev) => prev.filter((h) => h.id !== id));
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Falha de rede ao apagar movimentação");
    } finally {
      setDeletingHistoryId(null);
    }
  };
  const clearAllHistory = async () => {
    const confirmed = await confirmAction({
      title: "Limpar histórico",
      description: "Limpar TODO o histórico do organizador? Os leads NÃO são afetados — só o log de movimentações.",
      confirmLabel: "Limpar tudo",
      variant: "destructive",
    });
    if (!confirmed) return;
    setClearingHistory(true);
    try {
      const r = await fetch("/api/organizer/history", { method: "DELETE" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        toast.error("Erro: " + (d.error || "Falha ao limpar histórico"));
        return;
      }
      setHistory([]);
      setInfo("Histórico apagado"); setTimeout(() => setInfo(null), 2500);
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Falha de rede ao limpar histórico");
    } finally { setClearingHistory(false); }
  };

  const filteredHistory = history.filter((h) => {
    if (!historyQuery.trim()) return true;
    const q = historyQuery.toLowerCase();
    return (h.nome_negocio || "").toLowerCase().includes(q)
      || (h.remote_jid || "").toLowerCase().includes(q)
      || (h.status_antigo || "").toLowerCase().includes(q)
      || (h.status_novo || "").toLowerCase().includes(q)
      || (h.razao || "").toLowerCase().includes(q)
      || (h.resumo || "").toLowerCase().includes(q);
  });

  // ============= SUGESTÃO DE PROMPT (kanban atual + agente) =============
  const generatePromptSuggestion = async () => {
    setPromptSuggesting(true);
    setError(null);
    try {
      const r = await fetch("/api/organizer/suggest-prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: suggestAgentId || undefined, model: suggestModel || undefined }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        const msg = d.error || "Falha ao gerar sugestão de prompt";
        setError(msg);
        toast.error(msg);
        return;
      }
      setPromptSuggestion(d.suggestion || d);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Falha de rede ao gerar sugestão de prompt";
      setError(msg);
      toast.error(msg);
    } finally { setPromptSuggesting(false); }
  };
  const runNow = async () => {
    const confirmed = await confirmAction({
      title: "Executar Organizador agora",
      description: "Rodar o Organizador AGORA pra esta conta? Vai analisar as conversas de hoje e mover leads no kanban se preciso.",
      confirmLabel: "Rodar agora",
    });
    if (!confirmed) return;
    setRunningNow(true);
    setError(null);
    try {
      const r = await fetch("/api/organizer/run-now", { method: "POST", credentials: "include" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        const msg = d.error || "Falha ao executar organizador";
        setError(msg);
        toast.error(msg);
        return;
      }
      setInfo(`✓ Execução concluída — ${d.updatedCount || 0} lead(s) movido(s). Atualizando histórico…`);
      setTimeout(() => setInfo(null), 5000);
      reload();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "Falha de rede";
      setError(msg);
      toast.error(msg);
    } finally { setRunningNow(false); }
  };

  const applyPromptSuggestion = async () => {
    if (!promptSuggestion) return;
    setSavingOrg(true);
    try {
      const r = await fetch("/api/organizer", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: enabledDraft, prompt: promptSuggestion.organizer_prompt, executionHour: hourDraft }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        const msg = d.error || "Falha ao aplicar prompt sugerido";
        setError(msg);
        toast.error(msg);
        return;
      }
      setPromptDraft(promptSuggestion.organizer_prompt);
      setPromptSuggestion(null);
      setInfo("Prompt sugerido aplicado e salvo");
      setTimeout(() => setInfo(null), 3000);
      reload();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Falha de rede ao aplicar prompt sugerido";
      setError(msg);
      toast.error(msg);
    } finally { setSavingOrg(false); }
  };

  // ============= KANBAN CRUD =============
  const addColumn = async () => {
    const label = newColLabel.trim();
    if (!label || addingColumn) return;
    const status_key = label.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
    setAddingColumn(true);
    try {
      const r = await fetch("/api/kanban-columns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status_key, label, color: newColColor, is_terminal: newColTerminal }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        toast.error("Erro: " + (d.error || "Falha ao adicionar coluna"));
        return;
      }
      setNewColLabel(""); setNewColColor(DEFAULT_COLOR); setNewColTerminal(false);
      reload();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Falha de rede ao adicionar coluna");
    } finally {
      setAddingColumn(false);
    }
  };

  const updateColumn = async (id: string, patch: Partial<KanbanColumn>) => {
    const previous = columns;
    setColumns((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
    try {
      const r = await fetch(`/api/kanban-columns/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const d = await r.json().catch(() => ({ ok: r.ok }));
      if (!r.ok || !d?.ok) {
        setColumns(previous);
        const msg = d?.error || "Falha ao atualizar coluna";
        setError(msg);
        toast.error(msg);
      }
    } catch {
      setColumns(previous);
      const msg = "Falha de rede ao atualizar coluna";
      setError(msg);
      toast.error(msg);
    }
  };

  const deleteColumn = async (col: KanbanColumn) => {
    if (col.is_system) {
      toast.error("Coluna de sistema não pode ser apagada");
      return;
    }
    const confirmed = await confirmAction({
      title: "Apagar coluna",
      description: `Apagar "${col.label}"? Leads com esse status não são apagados, mas ficam órfãos.`,
      confirmLabel: "Apagar",
      variant: "destructive",
    });
    if (!confirmed) return;
    try {
      const r = await fetch(`/api/kanban-columns/${col.id}`, { method: "DELETE" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        toast.error("Erro: " + (d.error || "Falha ao apagar coluna"));
        return;
      }
      reload();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Falha de rede ao apagar coluna");
    }
  };

  const moveColumn = async (idx: number, direction: -1 | 1) => {
    if (movingColumn) return;
    const newIdx = idx + direction;
    if (newIdx < 0 || newIdx >= columns.length) return;
    const previous = columns;
    const swap = [...columns];
    [swap[idx], swap[newIdx]] = [swap[newIdx], swap[idx]];
    const updates = swap.map((c, i) => ({ id: c.id, order_index: i }));
    setColumns(swap.map((c, i) => ({ ...c, order_index: i })));
    setMovingColumn(true);
    try {
      const r = await fetch("/api/kanban-columns", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ columns: updates }),
      });
      const d = await r.json().catch(() => ({ ok: r.ok }));
      if (!r.ok || d?.ok === false) {
        throw new Error(d?.error || "Falha ao reordenar colunas");
      }
    } catch (err: unknown) {
      setColumns(previous);
      toast.error(err instanceof Error ? err.message : "Falha ao reordenar colunas");
    } finally {
      setMovingColumn(false);
    }
  };

  // ============= IA SUGGEST =============
  const generateSuggestion = async () => {
    if (!suggestAgentId) {
      toast.error("Escolha um agente IA primeiro");
      return;
    }
    setSuggesting(true);
    setError(null);
    setSuggestion(null);
    try {
      const r = await fetch("/api/organizer/suggest-kanban", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: suggestAgentId || undefined, model: suggestModel || defaultAiModel }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        const msg = d.error || "Falha ao gerar sugestão";
        setError(msg);
        toast.error(msg);
      } else {
        setSuggestion(d.suggestion || d);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Falha de rede ao gerar sugestão";
      setError(msg);
      toast.error(msg);
    } finally { setSuggesting(false); }
  };

  const applySuggestion = async () => {
    if (!suggestion) return;
    const confirmed = await confirmAction({
      title: "Aplicar sugestão",
      description:
        `Aplicar sugestão?\n\n` +
        `• Apaga colunas atuais do Kanban (não-sistema)\n` +
        `• Cria ${suggestion.columns.length} novas\n` +
        `• Substitui o prompt do Organizador\n\n` +
        `Continuar?`,
      confirmLabel: "Aplicar",
    });
    if (!confirmed) return;

    setSuggesting(true);
    try {
      const toDelete = columns.filter((c) => !c.is_system);
      const delResults = await Promise.all(toDelete.map((c) =>
        fetch(`/api/kanban-columns/${c.id}`, { method: "DELETE" })
      ));
      const failedDel = delResults.find((res) => !res.ok);
      if (failedDel) throw new Error("Falha ao remover colunas antigas");
      const systemCount = columns.filter((c) => c.is_system).length;
      for (let i = 0; i < suggestion.columns.length; i++) {
        const col = suggestion.columns[i];
        if (columns.some((c) => c.is_system && c.status_key === col.status_key)) continue;
        const postRes = await fetch("/api/kanban-columns", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            status_key: col.status_key, label: col.label, color: col.color,
            order_index: systemCount + i,
            is_terminal: !!col.is_terminal,
          }),
        });
        if (!postRes.ok) throw new Error(`Falha ao criar coluna ${col.label}`);
      }
      const orgPatch = await fetch("/api/organizer", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: enabledDraft, prompt: suggestion.organizer_prompt }),
      });
      if (!orgPatch.ok) throw new Error("Falha ao atualizar prompt do Organizador");
      setSuggestion(null);
      setEditingSuggestion(false);
      setInfo("Sugestão aplicada — Kanban e prompt atualizados");
      setTimeout(() => setInfo(null), 4000);
      reload();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Falha ao aplicar sugestão";
      setError(msg);
      toast.error(msg);
    } finally { setSuggesting(false); }
  };

  // Helpers pra editor de sugestão (in-place)
  const editSuggColumn = (idx: number, patch: Partial<Suggestion["columns"][number]>) => {
    if (!suggestion) return;
    const next = { ...suggestion, columns: suggestion.columns.map((c, i) => i === idx ? { ...c, ...patch } : c) };
    setSuggestion(next);
  };
  const removeSuggColumn = (idx: number) => {
    if (!suggestion) return;
    setSuggestion({ ...suggestion, columns: suggestion.columns.filter((_, i) => i !== idx) });
  };
  const addSuggColumn = () => {
    if (!suggestion) return;
    setSuggestion({
      ...suggestion,
      columns: [...suggestion.columns, { status_key: "novo_status", label: "Nova coluna", color: DEFAULT_COLOR }],
    });
  };

  const promptDirty = (org?.prompt || "") !== promptDraft
    || (org?.enabled ?? true) !== enabledDraft
    || (org?.executionHour ?? 20) !== hourDraft;

  return (
    <div className={styles.page}>
      <Header />

      <div className={styles.scrollArea}>
        <div className={styles.content}>
          {/* Header */}
          <div className={styles.heading}>
            <div>
              <h1>Organizador IA</h1>
              <p>Configure a análise das conversas e a organização automática dos seus leads no Kanban.</p>
            </div>
            <Button
              onClick={runNow}
              disabled={runningNow || loading || !org?.globalEnabled || !enabledDraft}
              title={!org?.globalEnabled ? "Organizador desligado globalmente" : !enabledDraft ? "Ativo desligado pra essa conta" : "Roda agora analisando as conversas de hoje desta conta"}
              className={styles.primaryAction}
            >
              {runningNow ? <><Loader2 className="w-4 h-4 animate-spin" /> Executando…</> : <><Power className="w-4 h-4" /> Rodar agora</>}
            </Button>
          </div>

          {/* Feedback */}
          {error && (
            <div role="alert" className={cn(styles.notice, styles.errorNotice)}>
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" /> <span>{error}</span>
            </div>
          )}
          {info && (
            <div role="status" className={styles.notice}>
              <ClipboardCheck className="w-4 h-4 shrink-0 mt-0.5" /> <span>{info}</span>
            </div>
          )}

          {loading ? (
            <div role="status" className={styles.loading}>
              <Loader2 className="w-4 h-4 animate-spin" /> Carregando organizador…
            </div>
          ) : (
            <>
              <dl className={styles.overview} aria-label="Resumo da organização">
                <div>
                  <dt>Estado da conta</dt>
                  <dd className={cn(styles.status, org?.globalEnabled && org?.enabled ? styles.active : styles.paused)}>
                    {!org?.globalEnabled ? "Sistema desligado" : org?.enabled ? "Organização ativa" : "Conta pausada"}
                  </dd>
                </div>
                <div>
                  <dt>Horário salvo</dt>
                  <dd className={styles.schedule}>Todo dia às {String(org?.executionHour ?? 20).padStart(2, "0")}:00</dd>
                </div>
                <div>
                  <dt>Última execução</dt>
                  <dd>{org?.lastRun ? new Date(org.lastRun).toLocaleString("pt-BR") : "Ainda não executado"}</dd>
                </div>
              </dl>

              <nav className={styles.sectionNav} aria-label="Seções do organizador">
                {SECTIONS.map(([id, label]) => (
                  <button key={id} type="button" aria-label={label} aria-pressed={section === id} aria-controls={`organizer-${id}`} onClick={() => setSection(id)}>
                    {label}{id === "config" && promptDirty && <span className={styles.unsavedDot} aria-label="Alterações não salvas" />}
                  </button>
                ))}
              </nav>

              {/* ============= CARD ADMIN (global toggle + modelo) ============= */}
              {org?.isAdmin && (
                <section hidden={section !== "config"} className={cn(styles.panel, styles.adminPanel)} aria-label="Controles globais (admin)">
                  <div className="flex items-center gap-2">
                    <Globe className="w-4 h-4 text-emerald-300" />
                    <h2 className="text-sm font-bold text-emerald-200">Controles globais (admin)</h2>
                  </div>

                  {/* Toggle global */}
                  <div className={styles.globalToggle}>
                    <div>
                      <p className="text-xs font-bold">Organizador IA ativo (todo o sistema)</p>
                      <p className="text-[10px] text-muted-foreground mt-0.5">
                        {org.globalEnabled
                          ? "Kill-switch global. Cada cliente escolhe a própria hora (configurada no card abaixo). Aqui só liga/desliga o sistema todo."
                          : "Desligado globalmente — nenhum cliente recebe organização automática até religar."}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => saveGlobalToggle(!org.globalEnabled)}
                      disabled={savingGlobal}
                      role="switch"
                      aria-label="Organizador ativo em todo o sistema"
                      aria-checked={org.globalEnabled}
                      className={styles.switch}
                    >
                      <span />
                    </button>
                  </div>

                  {/* Modelo IA */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <label className="text-[10px] font-black uppercase tracking-widest text-emerald-300">
                        Modelo de IA (compartilhado entre clientes)
                      </label>
                      {modelsLoading && <span className="text-[9px] text-muted-foreground flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" /> modelos…</span>}
                      {!modelsLoading && models.length > 0 && <span className="text-[9px] text-emerald-400">{models.length} modelos (ao vivo)</span>}
                    </div>
                    <select
                      aria-label="Modelo de IA compartilhado entre clientes"
                      value={org.model}
                      onChange={(e) => saveModel(e.target.value)}
                      disabled={savingModel}
                      className="w-full bg-black/40 border border-emerald-500/20 h-11 rounded-xl text-sm px-3 font-mono disabled:opacity-50"
                    >
                      {org.model && !models.some((m) => m.id === org.model) && (
                        <option value={org.model}>{org.model} (salvo)</option>
                      )}
                      <ModelOptions models={models} />
                      {models.length === 0 && !modelsLoading && <option value={org.model}>{org.model}</option>}
                    </select>
                    <p className="text-[9px] text-muted-foreground italic">
                      Lista ao vivo de todas as fontes (Gemini, OpenRouter, Gateway) — modelos novos aparecem automaticamente sem deploy.
                    </p>
                  </div>
                </section>
              )}

              {/* ============= CARD CLIENTE (status + prompt + modelo readonly) ============= */}
              <section id="organizer-config" hidden={section !== "config"} className={cn(styles.panel, styles.configuration)} aria-label="Sua configuração">
                {/* ----- INTRO DIDÁTICO ----- */}
                <div className={styles.configHeading}>
                  <div>
                    <h2 className="text-base font-bold flex items-center gap-2 text-emerald-200">
                      <Sparkles className="w-5 h-5" /> Sua configuração
                    </h2>
                    <p className="text-[11px] text-muted-foreground mt-1 leading-relaxed max-w-2xl">
                      Aqui você decide <strong className="text-white">quando</strong> a IA analisa suas conversas e <strong className="text-white">como</strong> ela decide pra qual coluna do Kanban cada lead vai. É pessoal — só afeta esta conta.
                    </p>
                  </div>
                  <span className={cn(
                    "px-3 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-widest",
                    enabledDraft && org?.globalEnabled ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30" : "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                  )}>
                    {!org?.globalEnabled ? "Sistema desligado" : !enabledDraft ? "Sua conta: pausada" : "✓ Funcionando"}
                  </span>
                </div>

                <div className={styles.configurationGrid}>
                <div className={styles.settingsColumn}>
                {/* ----- ATIVAÇÃO ----- */}
                <div className={styles.settingBlock}>
                  <div className="flex items-center gap-2">
                    <Power className="w-4 h-4" />
                    <p className="text-xs font-bold text-white">Ligar o Organizador</p>
                  </div>
                  <div className={styles.activationRow}>
                    <p className="text-[11px] text-muted-foreground">
                      Quando ligado, a IA analisa as conversas <strong className="text-white">automaticamente todo dia</strong>. Desligue se quiser parar de mexer nos leads dessa conta.
                    </p>
                    <button
                      type="button"
                      onClick={() => setEnabledDraft(!enabledDraft)}
                      role="switch"
                      aria-label="Ligar o Organizador nesta conta"
                      aria-checked={enabledDraft}
                      className={styles.switch}
                    >
                      <span />
                    </button>
                  </div>
                </div>

                {/* ----- 2. HORÁRIO ----- */}
                <div className={styles.settingBlock}>
                  <div className="flex items-center gap-2">
                    <History className="w-4 h-4" />
                    <p className="text-xs font-bold text-white">Que horas rodar</p>
                  </div>
                  <div className="pl-8 space-y-2">
                    <p className="text-[11px] text-muted-foreground">
                      A IA roda <strong className="text-white">uma vez por dia</strong> no horário que você escolher. A dica é deixar pra um horário em que você já parou de atender (ex.: noite), pra ela analisar tudo de uma vez.
                    </p>
                    <div className="flex items-center gap-3 flex-wrap">
                      <select
                        aria-label="Horário da execução"
                        value={hourDraft}
                        onChange={(e) => setHourDraft(Number(e.target.value))}
                        className="bg-black/40 border border-emerald-500/20 text-white h-11 rounded-xl text-base font-bold px-4 focus:outline-none focus:border-emerald-400"
                      >
                        {Array.from({ length: 24 }, (_, h) => (
                          <option key={h} value={h} className="bg-neutral-900">
                            {String(h).padStart(2, "0")}:00
                          </option>
                        ))}
                      </select>
                      <span className="text-[11px] text-emerald-200">
                        Todo dia às <strong className="text-white text-sm">{String(hourDraft).padStart(2, "0")}h</strong>
                      </span>
                    </div>
                    {org?.lastRun && (
                      <p className="text-[10px] text-muted-foreground italic">
                        Última execução: {new Date(org.lastRun).toLocaleString("pt-BR")}
                      </p>
                    )}
                  </div>
                </div>

                {/* ----- MODELO (info-only) ----- */}
                <div className={styles.settingBlock}>
                  <div className="flex items-center gap-2">
                    <Bot className="w-4 h-4" />
                    <p className="text-xs font-bold text-white">Qual IA está pensando por você</p>
                  </div>
                  <div className="pl-8 space-y-1.5">
                    <div className="px-3 py-2 rounded-lg bg-black/40 border border-white/10 text-sm font-mono text-white/90 flex items-center justify-between gap-2">
                      <span>{org?.model}</span>
                      <span className="text-[9px] text-muted-foreground uppercase tracking-widest">
                        {org?.isAdmin ? "altere nos controles globais" : "definido pelo admin"}
                      </span>
                    </div>
                    <p className="text-[10px] text-muted-foreground">
                      O modelo (cérebro da IA) é escolhido pelo admin pra todo o sistema. Modelos mais inteligentes acertam mais — mas custam mais.
                    </p>
                  </div>
                </div>

                </div>
                {/* ----- PROMPT ----- */}
                <div className={styles.promptColumn}>
                  <div className="flex items-center gap-2">
                    <FileText className="w-4 h-4" />
                    <p className="text-xs font-bold text-white">Como a IA deve pensar (Prompt)</p>
                  </div>

                  <div className="pl-8 space-y-3">
                    {/* Explicação do que é prompt — para iniciantes */}
                    <div className="rounded-lg bg-emerald-500/[0.08] border border-emerald-500/20 p-3 space-y-1.5">
                      <p className="text-[11px] text-emerald-100 leading-relaxed">
                        <strong>O que é o prompt?</strong> É o manual que você dá pra IA. Igual a treinar um funcionário novo: você explica o seu negócio, quais critérios usar pra mover um cliente de uma coluna pra outra, e o que NÃO fazer.
                      </p>
                      <p className="text-[10px] text-emerald-200/80 leading-relaxed">
                        <strong>Você não precisa escrever nada</strong> — se deixar vazio, a IA usa o manual padrão (já bom pra qualquer nicho). Mas se quiser personalizar pro SEU negócio (ex.: &quot;se cliente disser que está grávida, não sugerir esmalte tóxico&quot;), escreva aqui.
                      </p>
                    </div>

                    {/* Status atual: padrão ou customizado */}
                    <div className={cn(
                      "rounded-lg p-3 border text-[11px]",
                      promptDraft
                        ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-200"
                        : "bg-white/[0.03] border-white/10 text-muted-foreground"
                    )}>
                      {promptDraft ? (
                        <>✓ <strong>Você tem um prompt customizado.</strong> A IA segue as suas instruções (+ as regras técnicas R1-R17 e seu kanban automaticamente).</>
                      ) : (
                        <>○ <strong>Usando o manual padrão.</strong> Funciona pra qualquer nicho. Personalize só se quiser regras específicas do seu negócio.</>
                      )}
                    </div>

                    {/* Ações rápidas pra escrever */}
                    <div className="flex items-center gap-2 flex-wrap">
                      {!promptDraft && org?.defaultPrompt && (
                        <button
                          type="button"
                          onClick={() => setPromptDraft(org.defaultPrompt)}
                          className="text-[10px] px-2.5 py-1.5 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-200 hover:bg-emerald-500/25 flex items-center gap-1.5"
                        >
                          <FileText className="w-3 h-3" /> Começar com o manual padrão
                        </button>
                      )}
                      {promptDraft && (
                        <button
                          type="button"
                          onClick={async () => {
                            const confirmed = await confirmAction({
                              title: "Restaurar manual padrão",
                              description: "Voltar pro manual padrão? Seu texto custom será apagado.",
                              confirmLabel: "Restaurar",
                              variant: "destructive",
                            });
                            if (confirmed) setPromptDraft("");
                          }}
                          className="text-[10px] px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-muted-foreground hover:text-red-300 hover:border-red-500/30 flex items-center gap-1.5"
                        >
                          <RefreshCw className="w-3 h-3" /> Voltar pro manual padrão
                        </button>
                      )}
                      <button type="button" onClick={() => setSection("suggest")} className={styles.textAction}>Personalizar com sugestões IA</button>
                    </div>

                    {/* Textarea */}
                    <label htmlFor="organizer-prompt" className={styles.fieldLabel}>Instruções personalizadas</label>
                    <Textarea
                      id="organizer-prompt"
                      value={promptDraft}
                      onChange={(e) => setPromptDraft(e.target.value)}
                      placeholder={`Exemplo:

Sou dona de um salão de manicure.
Mova o lead pra "agendado" quando ele confirmar data+horário.
Se a cliente pedir pra remarcar, mantenha "agendado".
Se mandar foto da unha pronta + agradecimento, mova pra "atendido".
NUNCA mova de "agendado" pra "interessado" só porque ela perguntou algo.

(Deixe vazio pra usar o manual padrão — funciona pra qualquer nicho.)`}
                      className="bg-black/40 border-white/10 min-h-[180px] text-xs leading-relaxed"
                    />
                    <p className="text-[10px] text-muted-foreground">
                      <strong>Dica:</strong> escreva em português, como se estivesse explicando para uma pessoa. Consulte o texto final na seção <button type="button" onClick={() => setSection("effective")} className={styles.textAction}>Consultar prompt completo</button>.
                    </p>
                  </div>
                </div>

                </div>
                {/* ----- BOTÃO SALVAR ----- */}
                <div className={styles.saveBar}>
                  {promptDirty && (
                    <span className="text-[11px] text-amber-300 flex items-center gap-1">
                      <AlertCircle className="w-3.5 h-3.5" /> Você tem alterações sem salvar
                    </span>
                  )}
                  <Button
                    onClick={saveOrg}
                    disabled={savingOrg || !promptDirty}
                    className={styles.primaryAction}
                  >
                    {savingOrg ? <><Loader2 className="w-4 h-4 animate-spin" /> Salvando…</> : <><Save className="w-4 h-4" /> Salvar configuração</>}
                  </Button>
                </div>

                {/* ----- SINCRONIA KANBAN × AGENTE & AUDITORIA CRM ----- */}
                <div className="mt-4 rounded-xl border border-white/10 bg-black/30 p-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ClipboardCheck className="w-4 h-4 text-emerald-400" />
                      <div>
                        <p className="text-xs font-bold text-white">Integridade do CRM & Sincronia Kanban × Agente</p>
                        <p className="text-[10px] text-muted-foreground">Verifica status órfãos, chips próprios, agendamentos e alinhamento com o agente ativo (0 tokens).</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={auditing}
                        onClick={async () => {
                          setAuditing(true);
                          setError(null);
                          try {
                            const r = await fetch("/api/organizer/audit", { cache: "no-store" });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.ok) {
                              const msg = d.error || "Falha na auditoria";
                              setError(msg);
                              toast.error(msg);
                            } else {
                              setAuditReport(d.report);
                            }
                          } catch (err: unknown) {
                            const msg = err instanceof Error ? err.message : "Falha de rede na auditoria";
                            setError(msg);
                            toast.error(msg);
                          } finally { setAuditing(false); }
                        }}
                        className="text-[11px] h-8 gap-1.5"
                      >
                        {auditing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ClipboardCheck className="w-3.5 h-3.5" />}
                        Auditar CRM
                      </Button>
                      {auditReport && auditReport.issuesCount > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          disabled={auditing}
                          onClick={async () => {
                            setAuditing(true);
                            setError(null);
                            try {
                              const r = await fetch("/api/organizer/audit", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ autoFix: true }),
                              });
                              const d = await r.json().catch(() => ({}));
                              if (!r.ok || !d.ok) {
                                const msg = d.error || "Falha no reparo";
                                setError(msg);
                                toast.error(msg);
                              } else {
                                setAuditReport(d.report);
                                setInfo(`Reparo concluído: ${d.fixedCount || 0} registro(s) ajustado(s).`);
                                setTimeout(() => setInfo(null), 4000);
                              }
                            } catch (err: unknown) {
                              const msg = err instanceof Error ? err.message : "Falha de rede no reparo";
                              setError(msg);
                              toast.error(msg);
                            } finally { setAuditing(false); }
                          }}
                          className="text-[11px] h-8 bg-emerald-600 hover:bg-emerald-500 gap-1.5"
                        >
                          <Wand2 className="w-3.5 h-3.5" /> Auto-corrigir ({auditReport.issuesCount})
                        </Button>
                      )}
                    </div>
                  </div>

                  {org?.syncDiagnostics?.warnings && org.syncDiagnostics.warnings.length > 0 && (
                    <div className="space-y-1">
                      {org.syncDiagnostics.warnings.map((w) => (
                        <div key={w.code} className={cn(
                          "rounded-lg px-3 py-2 text-[11px] border flex items-center justify-between gap-2",
                          w.severity === "warn"
                            ? "bg-amber-500/10 border-amber-500/30 text-amber-200"
                            : "bg-cyan-500/10 border-cyan-500/20 text-cyan-200"
                        )}>
                          <span>{w.message}</span>
                          <button type="button" onClick={() => setSection("suggest")} className="underline shrink-0 text-[10px]">
                            Ajustar com IA
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {auditReport && (
                    <div className={cn(
                      "rounded-lg px-3 py-2 text-[11px] border",
                      auditReport.issuesCount === 0
                        ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-200"
                        : "bg-amber-500/10 border-amber-500/30 text-amber-200"
                    )}>
                      {auditReport.issuesCount === 0
                        ? `✓ ${auditReport.totalLeads} leads verificados — nenhuma inconsistência encontrada.`
                        : `Encontradas ${auditReport.issuesCount} inconsistência(s) em ${auditReport.totalLeads} leads (órfãos: ${auditReport.metrics.orphanStatusCount}, sem status: ${auditReport.metrics.nullStatusCount}, inválidos fora do descarte: ${auditReport.metrics.invalidNumberOutOfDiscardCount}, chips próprios: ${auditReport.metrics.ownChipsAsLeadsCount}, agenda/prévia: ${auditReport.metrics.appointmentMisalignedCount + auditReport.metrics.previewMisalignedCount}).`}
                    </div>
                  )}
                </div>
              </section>

              {/* ============= KANBAN EDITOR ============= */}
              <section id="organizer-kanban" hidden={section !== "kanban"} className={styles.panel} aria-label="Colunas do Kanban">
                <div>
                  <h2 className="text-sm font-bold">Colunas do Kanban</h2>
                  <p className="text-[10px] text-muted-foreground mt-0.5">
                    Edite nomes, cores e ordem. Coluna &quot;sistema&quot; não pode ser apagada.
                  </p>
                </div>

                <div className="space-y-1.5">
                  {columns.map((col, idx) => (
                    <div key={col.id} className={styles.columnRow}>
                      <div className={styles.reorder}>
                        <button type="button" aria-label={`Mover coluna ${col.label} para cima`} onClick={() => moveColumn(idx, -1)} disabled={movingColumn || idx === 0} className="h-4 w-5 text-muted-foreground hover:text-white disabled:opacity-20 flex items-center justify-center"><ChevronUp className="w-3 h-3" /></button>
                        <button type="button" aria-label={`Mover coluna ${col.label} para baixo`} onClick={() => moveColumn(idx, 1)} disabled={movingColumn || idx === columns.length - 1} className="h-4 w-5 text-muted-foreground hover:text-white disabled:opacity-20 flex items-center justify-center"><ChevronDown className="w-3 h-3" /></button>
                      </div>
                      <input
                        type="color"
                        aria-label={`Cor da coluna ${col.label}`}
                        value={col.color || DEFAULT_COLOR}
                        onChange={(e) => {
                          const next = columns.map((c) => c.id === col.id ? { ...c, color: e.target.value } : c);
                          setColumns(next);
                        }}
                        onBlur={(e) => updateColumn(col.id, { color: e.target.value })}
                        className="w-8 h-8 rounded cursor-pointer bg-transparent border border-white/10"
                      />
                      <Input
                        aria-label={`Nome da coluna ${col.label}`}
                        value={colLabelDrafts[col.id] ?? col.label}
                        onChange={(e) => setColLabelDrafts((prev) => ({ ...prev, [col.id]: e.target.value }))}
                        onBlur={(e) => {
                          const trimmed = e.target.value.trim();
                          if (trimmed && trimmed !== col.label) {
                            void updateColumn(col.id, { label: trimmed });
                          }
                          setColLabelDrafts((prev) => {
                            const next = { ...prev };
                            delete next[col.id];
                            return next;
                          });
                        }}
                        className="flex-1 bg-white/5 border-white/10 h-9 text-sm"
                      />
                      <code className="text-[10px] text-muted-foreground font-mono shrink-0 px-2 py-1 bg-black/40 rounded">{col.status_key}</code>
                      <label className="flex items-center gap-1.5 text-[10px] text-muted-foreground hover:text-white cursor-pointer px-2" title="Leads não saem desta coluna automaticamente">
                        <input type="checkbox" checked={col.is_terminal} onChange={(e) => updateColumn(col.id, { is_terminal: e.target.checked })} className="accent-emerald-500 w-3 h-3" />
                        Coluna final
                      </label>
                      {col.is_system && <span className="text-[9px] uppercase font-black tracking-widest text-amber-300 bg-amber-500/10 border border-amber-500/20 px-2 py-1 rounded">sistema</span>}
                      <Button aria-label={`Apagar coluna ${col.label}`} onClick={() => deleteColumn(col)} disabled={col.is_system} size="icon" variant="ghost" className="h-8 w-8 text-red-400 hover:bg-red-500/10 disabled:opacity-30"><Trash2 className="w-3.5 h-3.5" /></Button>
                    </div>
                  ))}
                </div>

                <div className={styles.newColumn}>
                  <input type="color" aria-label="Cor da nova coluna" value={newColColor} onChange={(e) => setNewColColor(e.target.value)} className="w-8 h-8 rounded cursor-pointer bg-transparent border border-white/10" />
                  <Input aria-label="Nome da nova coluna" value={newColLabel} onChange={(e) => setNewColLabel(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void addColumn(); }} placeholder="Nova coluna (ex: Em negociação)" className="flex-1 bg-white/5 border-white/10 h-9 text-sm" />
                  <label className="flex items-center gap-1.5 text-[10px] text-muted-foreground cursor-pointer px-2">
                    <input type="checkbox" checked={newColTerminal} onChange={(e) => setNewColTerminal(e.target.checked)} className="accent-emerald-500 w-3 h-3" />
                    Coluna final
                  </label>
                  <div className={styles.swatches}>
                    {PRESET_COLORS.map((c) => (
                      <button key={c} type="button" aria-label={`Usar cor ${c}`} aria-pressed={newColColor === c} onClick={() => setNewColColor(c)} className={cn("w-5 h-5 rounded border-2", newColColor === c ? "border-white" : "border-transparent")} style={{ background: c }} />
                    ))}
                  </div>
                  <Button onClick={addColumn} disabled={addingColumn || !newColLabel.trim()} className="text-xs gap-1">
                    {addingColumn ? <Loader2 className="w-3 h-3 animate-spin" /> : <Plus className="w-3 h-3" />} Adicionar
                  </Button>
                </div>
              </section>

              {/* ============= IA SUGGEST ============= */}
              <section id="organizer-suggest" hidden={section !== "suggest"} className={styles.panel} aria-label="Sugestão automática (IA)">
                <div>
                  <h2 className="text-sm font-bold flex items-center gap-2">
                    <Wand2 className="w-4 h-4 text-emerald-400" /> Sugestão automática (IA)
                  </h2>
                  <p className="text-[10px] text-muted-foreground mt-0.5">
                    A IA lê o agente escolhido (prompt, função, base de conhecimento), identifica o nicho e gera DOIS pacotes prontos: (1) colunas de Kanban com vocabulário do nicho, (2) prompt completo do Organizador — REESCRITA do template padrão R1-R17 adaptada ao nicho + status_keys reais. Você revisa, edita e aplica.
                  </p>
                </div>

                {/* Seletor de agente */}
                {!suggestion && (
                  <div className="space-y-2">
                    <label className="text-[10px] font-black uppercase tracking-widest text-emerald-300">
                      Agente IA pra analisar
                    </label>
                    {org?.agents.length === 0 ? (
                      <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-200 text-[11px]">
                        Nenhum agente IA cadastrado pra essa conta. Crie um em{" "}
                        <Link href="/agente" className="underline font-medium hover:text-amber-100">
                          /agente
                        </Link>{" "}
                        antes de pedir sugestão.
                      </div>
                    ) : (
                      <select
                        aria-label="Agente IA para analisar"
                        value={suggestAgentId || ""}
                        onChange={(e) => setSuggestAgentId(Number(e.target.value) || null)}
                        className="w-full bg-black/40 border border-emerald-500/20 h-11 rounded-xl text-sm px-3"
                      >
                        {org?.agents.map((a) => (
                          <option key={a.id} value={a.id} className="bg-neutral-900">
                            #{a.id} · {a.name}{a.role ? ` — ${a.role.slice(0, 50)}` : ""}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}

                {/* Seletor de modelo IA */}
                {!suggestion && (
                  <div className="space-y-2">
                    <label className="text-[10px] font-black uppercase tracking-widest text-emerald-300">
                      Modelo de IA
                    </label>
                    <select
                      aria-label="Modelo para a sugestão de Kanban"
                      value={org?.isAdmin ? (suggestModel || defaultAiModel || org?.model || "") : (defaultAiModel || org?.model || "")}
                      onChange={(e) => setSuggestModel(e.target.value)}
                      disabled={!org?.isAdmin}
                      className={`w-full bg-black/40 border border-emerald-500/20 h-11 rounded-xl text-sm px-3 font-mono ${!org?.isAdmin ? "opacity-70 cursor-not-allowed" : ""}`}
                    >
                      {!org?.isAdmin && defaultAiModel && !models.some(m => m.id === defaultAiModel) && (
                        <option value={defaultAiModel} className="bg-neutral-900">{defaultAiModel}</option>
                      )}
                      {org?.isAdmin && suggestModel && !models.some(m => m.id === suggestModel) && (
                        <option value={suggestModel} className="bg-neutral-900">{suggestModel} (salvo)</option>
                      )}
                      {models.length === 0 && (
                        <option value="" className="bg-neutral-900">{modelsLoading ? "Carregando modelos…" : "Nenhum modelo disponível"}</option>
                      )}
                      <ModelOptions models={models} />
                    </select>
                    {!org?.isAdmin && (
                      <p className="text-[10px] text-emerald-300/80 flex items-center gap-1">
                        <span>Modelo definido pelo administrador:</span>
                        <span className="font-mono font-bold bg-emerald-500/10 px-1.5 py-0.5 rounded border border-emerald-500/20">{defaultAiModel || "Não configurado"}</span>
                      </p>
                    )}
                  </div>
                )}

                {!suggestion && (
                  <Button onClick={generateSuggestion} disabled={suggesting || !suggestAgentId} className="bg-emerald-600 hover:bg-emerald-500 text-white text-xs gap-2">
                    {suggesting ? <><Loader2 className="w-4 h-4 animate-spin" /> Analisando agente…</> : <><Sparkles className="w-4 h-4" /> Gerar sugestão</>}
                  </Button>
                )}

                {suggestion && (
                  <div className="space-y-4">
                    {/* Negócio identificado */}
                    <div className="p-3 rounded-xl bg-black/30 border border-emerald-500/20">
                      <p className="text-[10px] uppercase font-black tracking-widest text-emerald-300">Negócio identificado</p>
                      <p className="text-sm text-white mt-1">{suggestion.business_type}</p>
                    </div>

                    {/* Colunas com edição inline */}
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <p className="text-[10px] uppercase font-black tracking-widest text-emerald-300">
                          Colunas sugeridas ({suggestion.columns.length})
                        </p>
                        <button onClick={() => setEditingSuggestion(!editingSuggestion)} className="text-[10px] text-emerald-300 hover:underline flex items-center gap-1">
                          <Pencil className="w-3 h-3" /> {editingSuggestion ? "Concluir edição" : "Editar antes de aplicar"}
                        </button>
                      </div>
                      <div className="space-y-1.5">
                        {suggestion.columns.map((c, i) => (
                          <div key={i} className={styles.suggestionRow}>
                            {editingSuggestion ? (
                              <>
                                <input type="color" aria-label={`Cor sugerida ${i + 1}`} value={c.color} onChange={(e) => editSuggColumn(i, { color: e.target.value })} className="w-7 h-7 rounded bg-transparent border border-white/10 cursor-pointer" />
                                <Input aria-label={`Nome sugerido ${i + 1}`} value={c.label} onChange={(e) => editSuggColumn(i, { label: e.target.value })} className="flex-1 bg-white/5 border-white/10 h-8 text-xs" />
                                <Input aria-label={`Chave sugerida ${i + 1}`} value={c.status_key} onChange={(e) => editSuggColumn(i, { status_key: e.target.value })} className="w-32 bg-black/40 border-white/10 h-8 text-[10px] font-mono" />
                                <Button aria-label={`Remover coluna sugerida ${i + 1}`} onClick={() => removeSuggColumn(i)} size="icon" variant="ghost" className="h-7 w-7 text-red-400 hover:bg-red-500/10"><Trash2 className="w-3 h-3" /></Button>
                              </>
                            ) : (
                              <>
                                <div className="w-4 h-4 rounded shrink-0" style={{ background: c.color }} />
                                <span className="text-sm font-bold">{c.label}</span>
                                <code className="text-[9px] text-muted-foreground font-mono">{c.status_key}</code>
                                {c.rationale && <span className="text-[10px] text-muted-foreground ml-auto truncate max-w-[40%]" title={c.rationale}>{c.rationale}</span>}
                              </>
                            )}
                          </div>
                        ))}
                        {editingSuggestion && (
                          <button onClick={addSuggColumn} className="w-full p-2 rounded bg-white/5 border border-dashed border-white/20 text-xs text-muted-foreground hover:text-white hover:bg-white/10 flex items-center justify-center gap-1">
                            <Plus className="w-3 h-3" /> Adicionar coluna
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Prompt sugerido (editável) */}
                    <div>
                      <p className="text-[10px] uppercase font-black tracking-widest text-emerald-300 mb-2">Prompt sugerido (editável)</p>
                      <Textarea
                        aria-label="Prompt sugerido"
                        value={suggestion.organizer_prompt}
                        onChange={(e) => setSuggestion({ ...suggestion, organizer_prompt: e.target.value })}
                        className="bg-black/40 border-white/10 h-44 text-xs font-mono"
                      />
                    </div>

                    <div className="flex justify-end gap-2 pt-2 border-t border-emerald-500/10">
                      <Button onClick={() => { setSuggestion(null); setEditingSuggestion(false); }} variant="outline" className="text-xs">
                        Descartar
                      </Button>
                      <Button onClick={generateSuggestion} disabled={suggesting} variant="outline" className="text-xs gap-1">
                        <RefreshCw className="w-3 h-3" /> Gerar outra
                      </Button>
                      <Button onClick={applySuggestion} disabled={suggesting} className="bg-emerald-600 hover:bg-emerald-500 text-xs gap-1">
                        {suggesting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />} Aceitar e aplicar
                      </Button>
                    </div>
                  </div>
                )}
              </section>

              {/* ============= HISTÓRICO ============= */}
              <section id="organizer-history" hidden={section !== "history"} className={styles.panel} aria-label="Histórico">
                <div>
                  <h2 className="text-sm font-bold flex items-center gap-2">
                    <History className="w-4 h-4" /> Histórico
                  </h2>
                  <p className="text-[10px] text-muted-foreground mt-0.5">
                    Últimas execuções do Organizador + movimentações de leads que ele fez.
                  </p>
                </div>

                {/* Runs */}
                <div className="space-y-1.5">
                  <p className="text-[10px] uppercase font-black tracking-widest text-muted-foreground">Últimas execuções</p>
                  {runs.length === 0 ? (
                    <p className="text-[11px] text-muted-foreground italic">Nenhuma execução registrada ainda.</p>
                  ) : (
                    <div className="space-y-1">
                      {runs.slice(0, 8).map((r) => (
                        <div key={r.id} className={styles.runRow}>
                          <span className={cn("w-2 h-2 rounded-full shrink-0",
                            r.status === "ok" ? "bg-emerald-500" :
                            r.status === "error" ? "bg-red-500" :
                            r.status === "noop" ? "bg-white/30" : "bg-amber-500"
                          )} />
                          <span className="sr-only">{r.status === "ok" ? "Concluída" : r.status === "error" ? "Erro" : r.status === "noop" ? "Sem alterações" : r.status}</span>
                          <span className="text-white/80 shrink-0 w-32 truncate">{new Date(r.started_at).toLocaleString("pt-BR")}</span>
                          <span className="text-muted-foreground shrink-0">{r.triggered_by}</span>
                          <span className="text-emerald-300 shrink-0">{r.chats_analyzed} chats</span>
                          <span className="text-emerald-300 shrink-0">{r.leads_moved} movidos</span>
                          <span className="text-muted-foreground truncate flex-1 min-w-0">{r.summary || ""}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Movimentações — busca, expand, delete por item, clear-all */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <p className="text-[10px] uppercase font-black tracking-widest text-muted-foreground">
                      Movimentações ({filteredHistory.length}{historyQuery && ` de ${history.length}`})
                    </p>
                    <div className={styles.historyFilters}>
                      <div className={styles.search}>
                        <Search className="w-3 h-3 absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          aria-label="Buscar movimentações"
                          value={historyQuery}
                          onChange={(e) => setHistoryQuery(e.target.value)}
                          placeholder="filtrar (nome, status, razão…)"
                          className="bg-black/30 border-white/10 h-7 text-[10px] pl-7 w-56"
                        />
                      </div>
                      {history.length > 0 && (
                        <Button
                          onClick={clearAllHistory}
                          disabled={clearingHistory}
                          variant="outline"
                          className="text-[10px] h-7 px-2 gap-1 text-red-300 border-red-500/30 hover:bg-red-500/10"
                        >
                          {clearingHistory ? <Loader2 className="w-3 h-3 animate-spin" /> : <Trash2 className="w-3 h-3" />}
                          Limpar tudo
                        </Button>
                      )}
                    </div>
                  </div>

                  {filteredHistory.length === 0 ? (
                    <p className="text-[11px] text-muted-foreground italic">
                      {history.length === 0 ? "Nenhuma movimentação ainda." : "Nada bate com o filtro."}
                    </p>
                  ) : (
                    <div className="space-y-1">
                      {filteredHistory.map((h) => {
                        const moved = h.status_antigo !== h.status_novo;
                        const expanded = expandedHistoryId === h.id;
                        return (
                          <div key={h.id} className="rounded border border-white/5 bg-black/20 overflow-hidden">
                            <button
                              type="button"
                              onClick={() => setExpandedHistoryId(expanded ? null : h.id)}
                              aria-expanded={expanded}
                              aria-controls={`organizer-history-${h.id}`}
                              className={styles.historyRow}
                            >
                              <span className={cn("shrink-0 px-1.5 py-0.5 rounded text-[9px] font-black uppercase tracking-widest",
                                moved ? "bg-emerald-500/20 text-emerald-200" : "bg-white/5 text-muted-foreground"
                              )}>
                                {moved ? "MOVIDO" : "Mantido"}
                              </span>
                              <span className="text-white/80 shrink-0 max-w-[140px] truncate">{h.nome_negocio || h.remote_jid}</span>
                              <div className="flex items-center gap-1 shrink-0 text-[10px] font-mono">
                                <code className="px-1 bg-black/40 rounded text-muted-foreground">{h.status_antigo}</code>
                                <ArrowRight className="w-2.5 h-2.5 text-muted-foreground" />
                                <code className={cn("px-1 rounded", moved ? "bg-emerald-500/20 text-emerald-200" : "bg-black/40 text-muted-foreground")}>{h.status_novo}</code>
                              </div>
                              <span className="text-muted-foreground italic truncate flex-1 min-w-0">{h.razao}</span>
                              <span className="text-muted-foreground/60 shrink-0 text-[9px]">{new Date(h.created_at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}</span>
                              {expanded ? <ChevronUp className="w-3 h-3 text-muted-foreground shrink-0" /> : <ChevronDown className="w-3 h-3 text-muted-foreground shrink-0" />}
                            </button>
                            {expanded && (
                              <div id={`organizer-history-${h.id}`} className={styles.historyDetails}>
                                <div className="grid grid-cols-2 gap-2 text-[10px]">
                                  <div><span className="text-muted-foreground">JID:</span> <code className="text-white/80">{h.remote_jid}</code></div>
                                  <div><span className="text-muted-foreground">Data:</span> <span className="text-white/80">{new Date(h.created_at).toLocaleString("pt-BR")}</span></div>
                                  {h.batch_id && <div className="col-span-2 truncate"><span className="text-muted-foreground">Batch:</span> <code className="text-white/60">{h.batch_id}</code></div>}
                                </div>
                                <div>
                                  <p className="text-[9px] uppercase tracking-widest text-muted-foreground font-black mb-0.5">Razão completa</p>
                                  <p className="text-white/90 whitespace-pre-wrap">{h.razao || <span className="italic text-muted-foreground">—</span>}</p>
                                </div>
                                <div>
                                  <p className="text-[9px] uppercase tracking-widest text-muted-foreground font-black mb-0.5">Resumo da IA</p>
                                  <p className="text-white/90 whitespace-pre-wrap">{h.resumo || <span className="italic text-muted-foreground">— sem resumo —</span>}</p>
                                </div>
                                <div className="flex justify-end pt-1 border-t border-white/5">
                                  <Button
                                    onClick={(e) => { e.stopPropagation(); void deleteHistoryItem(h.id); }}
                                    disabled={deletingHistoryId === h.id}
                                    variant="outline"
                                    className="text-[10px] h-7 px-2 gap-1 text-red-300 border-red-500/30 hover:bg-red-500/10"
                                  >
                                    {deletingHistoryId === h.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Trash2 className="w-3 h-3" />} Apagar
                                  </Button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </section>

              {/* ============= PROMPT EFETIVO COMPLETO ============= */}
              <section id="organizer-effective" hidden={section !== "effective"} className={styles.panel} aria-label="Prompt completo que está rodando">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div>
                    <h2 className="text-sm font-bold flex items-center gap-2 text-amber-200">
                      <FileText className="w-4 h-4" /> Prompt completo que está rodando
                    </h2>
                    <p className="text-[10px] text-muted-foreground mt-0.5">
                      O texto EXATO enviado pra IA agora: {effective?.customPrompt ? "seu prompt customizado" : "prompt padrão SDR (R1-R17)"} + colunas do seu kanban + data de hoje.
                    </p>
                  </div>
                  <Button
                    onClick={() => setEffectiveVisible((v) => !v)}
                    aria-expanded={effectiveVisible}
                    aria-controls="organizer-effective-content"
                    variant="outline"
                    className="text-[10px] h-7 px-2 gap-1"
                  >
                    {effectiveVisible ? <><EyeOff className="w-3 h-3" /> Ocultar</> : <><Eye className="w-3 h-3" /> Ver / editar</>}
                  </Button>
                </div>

                {effectiveVisible && effective && (
                  <div id="organizer-effective-content" className="space-y-3">
                    {/* ----- AÇÃO: GERAR PROMPT SUGERIDO COM IA ----- */}
                    <div className="rounded-xl bg-emerald-500/[0.06] border border-emerald-500/20 p-3 space-y-2">
                      <div className="flex items-start justify-between gap-2 flex-wrap">
                        <div>
                          <p className="text-[11px] font-bold text-emerald-200 flex items-center gap-1.5">
                            <Wand2 className="w-3.5 h-3.5" /> Gerar prompt sugerido pra esse kanban
                          </p>
                          <p className="text-[10px] text-muted-foreground mt-0.5 max-w-xl">
                            A IA lê o agente IA da conta + as colunas do seu kanban atual e reescreve o template R1-R17 adaptado ao seu nicho usando os status_keys reais. Você revisa antes de aplicar.
                          </p>
                        </div>
                        <Button
                          onClick={generatePromptSuggestion}
                          disabled={promptSuggesting || columns.length === 0 || (org?.agents?.length || 0) === 0}
                          className="bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] h-8 gap-1.5"
                        >
                          {promptSuggesting ? <><Loader2 className="w-3.5 h-3.5 animate-spin" /> Gerando…</> : <><Sparkles className="w-3.5 h-3.5" /> Gerar sugestão</>}
                        </Button>
                      </div>
                      {(columns.length === 0 || (org?.agents?.length || 0) === 0) && (
                        <p className="text-[10px] text-amber-300">
                          {(org?.agents?.length || 0) === 0 ? (
                            <>
                              Crie um agente IA em{" "}
                              <Link href="/agente" className="underline font-medium hover:text-amber-200">
                                /agente
                              </Link>{" "}
                              primeiro.
                            </>
                          ) : (
                            "Configure colunas no Kanban antes."
                          )}
                        </p>
                      )}
                      {/* Seletor de modelo IA para prompt sugerido */}
                      <div className="space-y-1.5 pt-1">
                        <label className="text-[9px] font-black uppercase tracking-widest text-emerald-300/70">
                          Modelo de IA
                        </label>
                        <select
                          aria-label="Modelo para a sugestão de prompt"
                          value={org?.isAdmin ? (suggestModel || defaultAiModel || org?.model || "") : (defaultAiModel || org?.model || "")}
                          onChange={(e) => setSuggestModel(e.target.value)}
                          disabled={!org?.isAdmin}
                          className={`w-full bg-black/40 border border-emerald-500/20 h-9 rounded-lg text-[11px] px-2.5 font-mono ${!org?.isAdmin ? "opacity-70 cursor-not-allowed" : ""}`}
                        >
                          {!org?.isAdmin && defaultAiModel && !models.some(m => m.id === defaultAiModel) && (
                            <option value={defaultAiModel} className="bg-neutral-900">{defaultAiModel}</option>
                          )}
                          {org?.isAdmin && suggestModel && !models.some(m => m.id === suggestModel) && (
                            <option value={suggestModel} className="bg-neutral-900">{suggestModel} (salvo)</option>
                          )}
                          {models.length === 0 && (
                            <option value="" className="bg-neutral-900">{modelsLoading ? "Carregando modelos…" : "Nenhum modelo disponível"}</option>
                          )}
                          <ModelOptions models={models} />
                        </select>
                        {!org?.isAdmin && (
                          <p className="text-[9px] text-emerald-300/70 flex items-center gap-1">
                            <span>Modelo definido pelo administrador:</span>
                            <span className="font-mono font-bold bg-emerald-500/10 px-1 py-0.5 rounded border border-emerald-500/20">{defaultAiModel || "Não configurado"}</span>
                          </p>
                        )}
                      </div>
                    </div>

                    {/* Preview da sugestão com aprovação */}
                    {promptSuggestion && (
                      <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/[0.05] p-3 space-y-2">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <p className="text-[11px] font-bold text-emerald-200">
                            Sugestão pronta · nicho identificado: <span className="text-white">{promptSuggestion.business_type}</span>
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            <Button onClick={() => setPromptSuggestion(null)} variant="outline" className="text-[10px] h-7 px-2">
                              Descartar
                            </Button>
                            <Button onClick={generatePromptSuggestion} disabled={promptSuggesting} variant="outline" className="text-[10px] h-7 px-2 gap-1">
                              <RefreshCw className="w-3 h-3" /> Gerar outra
                            </Button>
                            <Button onClick={applyPromptSuggestion} disabled={savingOrg} className="bg-emerald-600 hover:bg-emerald-500 text-white text-[10px] h-7 px-2 gap-1">
                              {savingOrg ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />} Aplicar como meu prompt
                            </Button>
                          </div>
                        </div>
                        <Textarea
                          aria-label="Revisar sugestão de prompt para o Kanban atual"
                          value={promptSuggestion.organizer_prompt}
                          onChange={(e) => setPromptSuggestion({ ...promptSuggestion, organizer_prompt: e.target.value })}
                          className="bg-black/40 border-white/10 min-h-[280px] text-[10px] font-mono"
                        />
                        <p className="text-[9px] text-muted-foreground italic">
                          Você pode editar livremente antes de aplicar. Quando aplicar, vira o seu prompt customizado dessa conta (substitui o padrão).
                        </p>
                      </div>
                    )}

                    {/* Bloco 1: prompt base (custom OU padrão) */}
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <p className="text-[10px] uppercase font-black tracking-widest text-amber-300">
                          1. Prompt base — {effective.customPrompt ? "personalizado (editável em Configuração)" : "padrão R1-R17 (editável aqui)"}
                        </p>
                        {!effective.customPrompt && (
                          <button onClick={() => setEditingDefault((e) => !e)} className="text-[10px] text-amber-300 hover:underline flex items-center gap-1">
                            <Pencil className="w-3 h-3" /> {editingDefault ? "Cancelar edição" : "Editar padrão pra essa conta"}
                          </button>
                        )}
                      </div>
                      {effective.customPrompt ? (
                        <pre className="bg-black/40 border border-white/5 rounded-xl p-3 text-[10px] text-white/80 font-mono whitespace-pre-wrap max-h-64 overflow-y-auto">{effective.customPrompt}</pre>
                      ) : editingDefault ? (
                        <div className="space-y-2">
                          <Textarea
                            aria-label="Editar prompt padrão para esta conta"
                            value={defaultDraft}
                            onChange={(e) => setDefaultDraft(e.target.value)}
                            className="bg-black/40 border-white/10 h-80 text-[10px] font-mono"
                          />
                          <div className="flex justify-end gap-2">
                            <Button onClick={() => { setDefaultDraft(effective.defaultBasePrompt); setEditingDefault(false); }} variant="outline" className="text-[10px] h-7 px-2">
                              Cancelar
                            </Button>
                            <Button
                              disabled={savingOrg}
                              onClick={async () => {
                                setSavingOrg(true);
                                try {
                                  // Salvar como prompt customizado do cliente
                                  const r = await fetch("/api/organizer", {
                                    method: "PATCH",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({ enabled: enabledDraft, prompt: defaultDraft, executionHour: hourDraft }),
                                  });
                                  const d = await r.json().catch(() => ({}));
                                  if (!r.ok || !d.ok) {
                                    toast.error("Erro: " + (d.error || "Falha ao salvar prompt"));
                                    return;
                                  }
                                  setPromptDraft(defaultDraft);
                                  setInfo("Prompt salvo como customizado pra essa conta");
                                  setTimeout(() => setInfo(null), 2500);
                                  setEditingDefault(false);
                                  reload();
                                } catch (err: unknown) {
                                  toast.error(err instanceof Error ? err.message : "Falha de rede ao salvar prompt");
                                } finally {
                                  setSavingOrg(false);
                                }
                              }}
                              className="bg-amber-600 hover:bg-amber-500 text-white text-[10px] h-7 px-2 gap-1"
                            >
                              <Save className="w-3 h-3" /> Salvar como meu
                            </Button>
                          </div>
                          <p className="text-[9px] text-muted-foreground italic">
                            Salvar vira o prompt customizado DESTA conta (não afeta outras contas).
                          </p>
                        </div>
                      ) : (
                        <pre className="bg-black/40 border border-white/5 rounded-xl p-3 text-[10px] text-white/80 font-mono whitespace-pre-wrap max-h-64 overflow-y-auto">{effective.defaultBasePrompt}</pre>
                      )}
                    </div>

                    {/* Bloco 2: apêndice do kanban */}
                    <div>
                      <p className="text-[10px] uppercase font-black tracking-widest text-amber-300 mb-1">
                        2. Apêndice automático do seu kanban
                      </p>
                      <pre className="bg-black/40 border border-white/5 rounded-xl p-3 text-[10px] text-white/80 font-mono whitespace-pre-wrap max-h-48 overflow-y-auto">
                        {effective.kanbanAppendix.trim() || "(nenhuma coluna no kanban — apêndice vazio)"}
                      </pre>
                    </div>

                    {/* Bloco 3: contexto de data */}
                    <div>
                      <p className="text-[10px] uppercase font-black tracking-widest text-amber-300 mb-1">
                        3. Contexto temporal (atualizado a cada execução)
                      </p>
                      <pre className="bg-black/40 border border-white/5 rounded-xl p-3 text-[10px] text-white/80 font-mono whitespace-pre-wrap">
                        {effective.dateContext.trim()}
                      </pre>
                    </div>

                    {/* Copy do prompt completo */}
                    <div className="flex justify-end pt-2 border-t border-amber-500/10">
                      <Button
                        onClick={async () => {
                          try {
                            if (!navigator.clipboard?.writeText) {
                              throw new Error("Clipboard indisponível");
                            }
                            await navigator.clipboard.writeText(effective.fullPrompt);
                            setInfo("Prompt completo copiado");
                            setTimeout(() => setInfo(null), 2000);
                          } catch {
                            toast.error("Não foi possível copiar o prompt completo.");
                          }
                        }}
                        variant="outline"
                        className="text-[10px] h-7 px-2 gap-1"
                      >
                        <ClipboardCheck className="w-3 h-3" /> Copiar prompt completo
                      </Button>
                    </div>
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
