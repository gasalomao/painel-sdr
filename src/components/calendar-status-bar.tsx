"use client";

/**
 * Barra de status do /calendario: mostra de relance qual modelo IA está em uso,
 * qual agente está vinculado ao Google e a instância que dispara follow-ups.
 *
 * Regras:
 *   • Modelo IA: cliente comum só VÊ; admin pode TROCAR (mexe em
 *     ai_organizer_config global via PATCH /api/organizer/model).
 *   • Agente vinculado: o primeiro scheduler com Google conectado da conta.
 *   • Instância de follow-up: a instance_name vinculada ao agente acima
 *     (channel_connections.agent_id = X).
 *
 * Compacta em uma linha horizontal (3 cards) com a paleta padrão do painel.
 */

import { useEffect, useState, useCallback } from "react";
import { Loader2, Bot, Smartphone, Cpu, CheckCircle2 } from "lucide-react";
import styles from "@/app/calendario/calendar.module.css";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { formatModelLabel, RadixModelOptions } from "@/components/ai-module-shared";
import type { GroupableModel } from "@/lib/model-grouping";
import { cn } from "@/lib/utils";

type Agent = {
  id: number;
  name: string;
  is_scheduler?: boolean;
  google_connected?: boolean;
};

type Instance = { instance_name: string; agent_id?: number | null; status?: string };
type ModelOpt = GroupableModel;

export function CalendarStatusBar({
  agents,
  isAdmin,
  onModelChange,
}: {
  agents: Agent[];
  isAdmin: boolean;
  onModelChange?: (newModel: string) => void;
}) {
  const [currentModel, setCurrentModel] = useState<string>("");
  const [savingModel, setSavingModel] = useState(false);
  const [modelOptions, setModelOptions] = useState<ModelOpt[]>([]);
  const [instances, setInstances] = useState<Instance[]>([]);

  // Carrega modelo atual do organizer config + opções disponíveis apenas para admin
  useEffect(() => {
    if (!isAdmin) return;
    fetch("/api/organizer", { cache: "no-store" })
      .then(r => r.json())
      .then(d => {
        if (d?.ok && d.model) setCurrentModel(d.model);
      })
      .catch(() => {});
    fetch("/api/ai-models", { cache: "no-store" })
      .then(r => r.json())
      .then(d => {
        if (d?.success && Array.isArray(d.models)) setModelOptions(d.models);
      })
      .catch(() => {});
  }, [isAdmin]);

  useEffect(() => {
    fetch("/api/instances", { cache: "no-store" })
      .then(r => r.json())
      .then(d => { if (d?.ok) setInstances(d.instances || []); })
      .catch(() => setInstances([]));
  }, []);

  // Agente "ativo" pro calendário = primeiro scheduler conectado, ou primeiro
  // is_scheduler, ou só o primeiro disponível.
  const primaryAgent =
    agents.find(a => a.is_scheduler && a.google_connected) ||
    agents.find(a => a.is_scheduler) ||
    agents[0] || null;

  // Instância vinculada a esse agente
  const primaryInstance =
    instances.find(i => primaryAgent && i.agent_id === primaryAgent.id) ||
    instances[0] || null;

  const saveModel = useCallback(async (newModel: string) => {
    if (!isAdmin || newModel === currentModel) return;
    setSavingModel(true);
    try {
      const r = await fetch("/api/organizer/model", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: newModel }),
      });
      const d = await r.json();
      if (r.ok && d.success !== false) {
        setCurrentModel(newModel);
        onModelChange?.(newModel);
      }
    } finally {
      setSavingModel(false);
    }
  }, [isAdmin, currentModel, onModelChange]);

  const selectedModelOption = modelOptions.find((m) => m.id === currentModel);
  const currentModelLabel = savingModel
    ? "Salvando…"
    : selectedModelOption
      ? formatModelLabel(selectedModelOption)
      : currentModel
        ? `${currentModel} (salvo)`
        : undefined;

  return (
    <div className={styles.statusBar} aria-label="Contexto da agenda">
      {/* Card 1: Modelo IA (visível apenas para administradores) */}
      {isAdmin && (
        <div className={styles.statusItem}>
          <div className={styles.statusIcon}>
            <Cpu className="w-4 h-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className={styles.statusLabel}>
              Modelo IA
            </div>
            <Select value={currentModel} onValueChange={(v) => saveModel(v || "")} disabled={savingModel}>
              <SelectTrigger className={styles.modelSelect} aria-label="Modelo IA da agenda">
                <SelectValue placeholder={savingModel ? "salvando…" : "—"}>
                  {currentModelLabel}
                </SelectValue>
                {savingModel && <Loader2 className="w-3 h-3 animate-spin ml-1" />}
              </SelectTrigger>
              <SelectContent className={cn(styles.popover, "max-h-[50vh]")}>
                {modelOptions.length === 0 ? (
                  <div className="text-[10px] text-muted-foreground px-2 py-1">Configure a API Key em Configurações</div>
                ) : (
                  <>
                    {currentModel && !modelOptions.some((m) => m.id === currentModel) && (
                      <SelectItem value={currentModel} className="text-xs font-mono">
                        {currentModel} (salvo)
                      </SelectItem>
                    )}
                    <RadixModelOptions models={modelOptions} />
                  </>
                )}
              </SelectContent>
            </Select>
          </div>
        </div>
      )}

      {/* Card 2: Agente vinculado */}
      <div className={styles.statusItem}>
        <div className={styles.statusIcon}>
          <Bot className="w-4 h-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className={styles.statusLabel}>
            Agente vinculado
            {primaryAgent?.google_connected && (
              <CheckCircle2 className="w-2.5 h-2.5 text-emerald-400" />
            )}
          </div>
          <div className={styles.statusValue} title={primaryAgent?.name || ""}>
            {primaryAgent?.name || <span className="text-muted-foreground/70 font-normal">Nenhum agente scheduler</span>}
          </div>
        </div>
      </div>

      {/* Card 3: Instância de envio */}
      <div className={styles.statusItem}>
        <div className={styles.statusIcon}>
          <Smartphone className="w-4 h-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className={styles.statusLabel}>
            Disparo follow-up
            {primaryInstance?.status === "open" && (
              <span className={cn("w-1 h-1 rounded-full bg-emerald-400 animate-pulse")} />
            )}
          </div>
          <div className={styles.statusValue} title={primaryInstance?.instance_name || ""}>
            {primaryInstance?.instance_name || <span className="text-muted-foreground/70 font-normal">Sem instância vinculada</span>}
          </div>
        </div>
      </div>
    </div>
  );
}
