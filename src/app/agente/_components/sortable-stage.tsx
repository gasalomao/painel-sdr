"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { AlertCircle, GripVertical, Plus, Trash2, X } from "lucide-react";
import { Toggle } from "./toggle";

const VARIABLE_NAME_REGEX = /^[a-zA-Z0-9_]+$/;

export type CapturedVariableItem = {
  name: string;
  description: string;
  type: string;
};

export type Stage = {
  id: string;
  title: string;
  goal_prompt: string;
  condition_variable?: string | null;
  condition_operator?: string | null;
  condition_value?: string | null;
  captured_variables?: CapturedVariableItem[];
};

export function validateStageForSave(stage: Stage): string | null {
  if (!stage.title.trim()) {
    return "Informe o título da etapa antes de salvar.";
  }
  const condVar = (stage.condition_variable ?? "").trim();
  if (condVar && !VARIABLE_NAME_REGEX.test(condVar)) {
    return `Variável de condição "${condVar}" inválida. Use apenas letras sem acento, números e underline (_).`;
  }
  const vars = Array.isArray(stage.captured_variables) ? stage.captured_variables : [];
  for (const v of vars) {
    const cleanName = (v.name || "").trim();
    if (!cleanName && !(v.description || "").trim()) continue;
    if (!cleanName) {
      return "Preencha o nome de todas as variáveis para capturar (ou remova a linha vazia).";
    }
    if (!VARIABLE_NAME_REGEX.test(cleanName)) {
      return `Nome de variável "${cleanName}" inválido. Use apenas letras sem acento, números e underline (_).`;
    }
  }
  return null;
}

export function SortableStage({
  stage,
  idx,
  stages,
  setStages,
  deletarStage,
  onSaveStage,
  isDirty = false,
  onMarkDirty,
}: {
  stage: Stage;
  idx: number;
  stages: Stage[];
  setStages: (s: Stage[]) => void;
  deletarStage: (id: string) => void;
  onSaveStage: (stage: Stage) => Promise<void>;
  isDirty?: boolean;
  onMarkDirty?: (id: string) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id: stage.id });
  const style = { transform: CSS.Transform.toString(transform), transition };
  const [conditionEnabled, setConditionEnabled] = useState<boolean>(
    () => Boolean((stage.condition_variable && stage.condition_variable.trim()) || stage.condition_operator),
  );
  const [saving, setSaving] = useState(false);

  const updateStage = (patch: Partial<Stage>) => {
    setStages(stages.map((s) => (s.id === stage.id ? { ...s, ...patch } : s)));
    onMarkDirty?.(stage.id);
  };

  const capturedVars = Array.isArray(stage.captured_variables) ? stage.captured_variables : [];

  const updateCapturedVar = (vIdx: number, patch: Partial<CapturedVariableItem>) => {
    const next = [...capturedVars];
    const current = next[vIdx] ?? { name: "", description: "", type: "fixa" };
    next[vIdx] = { ...current, ...patch };
    updateStage({ captured_variables: next });
  };

  const titleEmpty = stage.title.trim().length === 0;
  const conditionVarTrim = (stage.condition_variable ?? "").trim();
  const conditionVarInvalid =
    conditionEnabled && conditionVarTrim.length > 0 && !VARIABLE_NAME_REGEX.test(conditionVarTrim);
  const validationError = validateStageForSave(stage);

  const handleSave = async () => {
    if (validationError) return;
    setSaving(true);
    try {
      const cleanedVars = capturedVars
        .map((v) => ({
          name: (v.name || "").trim(),
          description: (v.description || "").trim(),
          type: v.type || "fixa",
        }))
        .filter((v) => v.name.length > 0);
      await onSaveStage({
        ...stage,
        title: stage.title.trim(),
        condition_variable: conditionEnabled && conditionVarTrim ? conditionVarTrim : null,
        condition_operator: conditionEnabled && conditionVarTrim ? stage.condition_operator || "equals" : null,
        condition_value: conditionEnabled && conditionVarTrim ? (stage.condition_value ?? "").trim() : null,
        captured_variables: cleanedVars,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={cn(
        "border bg-card/80 rounded-xl shadow-none p-5 space-y-4 transition-colors",
        isDirty ? "border-amber-400/40" : "border-white/[0.08]",
      )}
    >
      {/* Header: drag handle + title + dirty badge + delete */}
      <div className="flex items-center justify-between gap-3 border-b border-white/5 pb-3">
        <div className="flex items-center gap-2 min-w-0">
          <div
            {...attributes}
            {...listeners}
            className="cursor-grab text-muted-foreground hover:text-foreground shrink-0"
            aria-label={`Arrastar etapa ${idx + 1}`}
          >
            <GripVertical className="w-5 h-5" />
          </div>
          <h4 className="font-bold text-foreground truncate">
            {idx + 1}. {stage.title || "Etapa sem nome"}
          </h4>
          {isDirty && (
            <span className="shrink-0 rounded-md border border-amber-400/30 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-300">
              Rascunho não salvo
            </span>
          )}
        </div>
        <Button
          onClick={() => deletarStage(stage.id)}
          size="icon"
          variant="ghost"
          aria-label={`Excluir etapa ${stage.title || idx + 1}`}
          className="text-red-400 hover:bg-red-500/10 shrink-0"
        >
          <Trash2 className="w-4 h-4" />
        </Button>
      </div>

      {/* Título editável */}
      <div className="space-y-1.5">
        <label htmlFor={`stage-title-${stage.id}`} className="text-xs font-medium text-muted-foreground">
          Título da etapa
        </label>
        <Input
          id={`stage-title-${stage.id}`}
          aria-label="Título da etapa"
          value={stage.title}
          onChange={(e) => updateStage({ title: e.target.value })}
          placeholder="Ex.: Qualificação, Diagnóstico, Fechamento"
          className={cn(
            "bg-white/[0.02] border-white/[0.08] text-sm h-9",
            titleEmpty && "border-red-400/60",
          )}
        />
        {titleEmpty && (
          <p className="text-xs text-red-400 flex items-center gap-1.5">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" /> Informe um título para esta etapa.
          </p>
        )}
      </div>

      {/* Instrução */}
      <div className="space-y-1.5">
        <label htmlFor={`stage-prompt-${stage.id}`} className="text-xs font-medium text-muted-foreground">
          Instrução — o que o agente deve fazer
        </label>
        <Textarea
          id={`stage-prompt-${stage.id}`}
          value={stage.goal_prompt}
          onChange={(e) => updateStage({ goal_prompt: e.target.value })}
          className="bg-white/[0.02] border-white/[0.08] h-20 text-sm"
        />
      </div>

      {/* Condição */}
      <div className="space-y-3 p-4 bg-amber-500/5 border border-amber-500/15 rounded-lg">
        <div className="flex items-center justify-between">
          <label className="text-xs font-medium text-amber-300">Condição para executar</label>
          <div className="flex items-center gap-2">
            <Toggle
              checked={conditionEnabled}
              onCheckedChange={(on) => {
                setConditionEnabled(on);
                if (on) {
                  updateStage({
                    condition_variable: stage.condition_variable ?? "",
                    condition_operator: stage.condition_operator || "equals",
                    condition_value: stage.condition_value ?? "",
                  });
                } else {
                  updateStage({
                    condition_variable: null,
                    condition_operator: null,
                    condition_value: null,
                  });
                }
              }}
              color="yellow"
              size="sm"
              aria-label="Condição para executar"
            />
            <span className="text-xs text-muted-foreground">
              {conditionEnabled ? "Ativada" : "Desativada"}
            </span>
          </div>
        </div>

        {conditionEnabled ? (
          <div className="space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <Input
                placeholder="Variável (ex: forma_retirada)"
                value={stage.condition_variable ?? ""}
                onChange={(e) => updateStage({ condition_variable: e.target.value })}
                className={cn(
                  "bg-black/40 border-white/10 text-xs h-9",
                  conditionVarInvalid && "border-red-400/60",
                )}
              />
              <select
                aria-label="Operador da condição"
                value={stage.condition_operator || "equals"}
                onChange={(e) => updateStage({ condition_operator: e.target.value })}
                className="bg-black/40 border border-white/10 text-foreground rounded-md text-xs px-2 h-9"
              >
                <option value="equals">Igual a</option>
                <option value="not_equals">Diferente de</option>
                <option value="contains">Contém</option>
              </select>
              <Input
                placeholder="Valor esperado (ex: entrega)"
                value={stage.condition_value ?? ""}
                onChange={(e) => updateStage({ condition_value: e.target.value })}
                className="bg-black/40 border-white/10 text-xs h-9"
              />
            </div>
            {conditionVarInvalid && (
              <p className="text-xs text-red-400 flex items-center gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                Use apenas letras sem acento, números e underline (_) no nome da variável.
              </p>
            )}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            Esta etapa será executada obrigatoriamente quando for a vez dela.
          </p>
        )}
      </div>

      {/* Capturar variáveis */}
      <div className="space-y-3 p-4 bg-blue-500/5 border border-blue-500/15 rounded-lg">
        <div className="flex items-center justify-between">
          <label className="text-xs font-medium text-blue-300">Variáveis para capturar</label>
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              updateStage({
                captured_variables: [...capturedVars, { name: "", description: "", type: "fixa" }],
              })
            }
            className="h-8 text-xs gap-1 text-blue-300 hover:bg-blue-400/10"
          >
            <Plus className="w-3.5 h-3.5" /> Adicionar
          </Button>
        </div>
        {capturedVars.map((v, vIdx) => {
          const trimmed = (v.name || "").trim();
          const nameInvalid = trimmed.length > 0 && !VARIABLE_NAME_REGEX.test(trimmed);
          return (
            <div key={vIdx} className="space-y-1">
              <div className="flex gap-2 items-center">
                <Input
                  placeholder="Nome (ex: nome_empresa)"
                  value={v.name}
                  onChange={(e) => updateCapturedVar(vIdx, { name: e.target.value })}
                  className={cn(
                    "bg-white/[0.02] border-white/[0.08] text-xs h-9 flex-1",
                    nameInvalid && "border-red-400/60",
                  )}
                />
                <Input
                  placeholder="O que captar (ex: nome completo do cliente)"
                  value={v.description}
                  onChange={(e) => updateCapturedVar(vIdx, { description: e.target.value })}
                  className="bg-white/[0.02] border-white/[0.08] text-xs h-9 flex-1"
                />
                <select
                  aria-label="Tipo da variável"
                  value={v.type || "fixa"}
                  onChange={(e) => updateCapturedVar(vIdx, { type: e.target.value })}
                  className="bg-white/[0.02] border border-white/[0.08] text-foreground rounded-md text-xs px-2 h-9 w-28 focus:outline-none"
                >
                  <option value="fixa">Fixa</option>
                  <option value="volatil">Volátil</option>
                  <option value="reconfirmar">Reconfirmar</option>
                </select>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Remover variável"
                  onClick={() =>
                    updateStage({ captured_variables: capturedVars.filter((_, i) => i !== vIdx) })
                  }
                  className="h-9 w-9 text-muted-foreground hover:text-red-400 hover:bg-red-500/10 shrink-0"
                >
                  <X className="w-4 h-4" />
                </Button>
              </div>
              {nameInvalid && (
                <p className="text-xs text-red-400 flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  Nome &ldquo;{trimmed}&rdquo; inválido: use apenas letras sem acento, números e underline (_).
                </p>
              )}
            </div>
          );
        })}
      </div>

      {validationError && (
        <p className="text-xs text-red-400 flex items-center gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          {validationError}
        </p>
      )}

      <Button
        size="sm"
        disabled={saving || Boolean(validationError)}
        onClick={() => void handleSave()}
        className="w-full h-9 text-xs font-medium rounded-lg bg-primary/10 text-primary border border-primary/20 hover:bg-primary/20 gap-2"
      >
        {saving ? "Salvando etapa..." : "Salvar alterações da etapa"}
      </Button>
    </div>
  );
}
