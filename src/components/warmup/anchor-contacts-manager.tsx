"use client";

import { useState, type FormEvent } from "react";
import { Check, Pencil, Plus, ShieldCheck, Trash2, Users, X } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import type { AnchorContact } from "./types";

export interface AnchorContactsManagerProps {
  anchors: AnchorContact[];
  styles: Record<string, string>;
  onChanged: () => Promise<void>;
}

function formatAnchorDate(iso?: string | null): string {
  if (!iso) return "Sem uso recente";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Sem uso recente";
  return d.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function AnchorContactsManager({
  anchors,
  styles,
  onChanged,
}: AnchorContactsManagerProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [notes, setNotes] = useState("");
  const [savedInPhonebook, setSavedInPhonebook] = useState(true);
  const [active, setActive] = useState(true);

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setPhone("");
    setNotes("");
    setSavedInPhonebook(true);
    setActive(true);
    setFormError(null);
  };

  const handleStartEdit = (anchor: AnchorContact) => {
    setEditingId(anchor.id);
    setName(anchor.name);
    setPhone(anchor.phone);
    setNotes(anchor.notes || "");
    setSavedInPhonebook(Boolean(anchor.savedInPhonebook));
    setActive(Boolean(anchor.active));
    setFormError(null);
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setFormError(null);

    const cleanName = name.trim();
    if (cleanName.length < 2) {
      setFormError("Informe um nome identificador com pelo menos 2 caracteres.");
      return;
    }

    const digits = phone.replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) {
      setFormError("Informe um número válido com DDD (ex: 11999998888) ou DDI internacional.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/warmup/anchors", {
        method: editingId ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(editingId ? { id: editingId } : {}),
          name: cleanName,
          phone: phone.trim(),
          savedInPhonebook,
          active,
          notes: notes.trim() || null,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        success?: boolean;
        error?: string;
      } | null;

      if (!res.ok || !json?.success) {
        const msg = json?.error || "Não foi possível salvar o contato âncora.";
        setFormError(msg);
        toast.error(msg);
        return;
      }

      toast.success(
        editingId
          ? `Âncora "${cleanName}" atualizada.`
          : `Âncora "${cleanName}" adicionada à rede.`
      );
      resetForm();
      await onChanged();
    } catch {
      const msg = "Erro de rede ao salvar contato âncora.";
      setFormError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickUpdate = async (
    anchor: AnchorContact,
    patch: Partial<Pick<AnchorContact, "savedInPhonebook" | "active">>
  ) => {
    setBusyId(anchor.id);
    try {
      const res = await fetch("/api/warmup/anchors", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: anchor.id,
          name: anchor.name,
          phone: anchor.phone,
          savedInPhonebook: patch.savedInPhonebook ?? anchor.savedInPhonebook,
          active: patch.active ?? anchor.active,
          notes: anchor.notes,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        success?: boolean;
        error?: string;
      } | null;
      if (!res.ok || !json?.success) {
        toast.error(json?.error || "Falha ao atualizar âncora.");
        return;
      }
      await onChanged();
    } catch {
      toast.error("Erro de rede ao atualizar âncora.");
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (anchor: AnchorContact) => {
    setBusyId(anchor.id);
    try {
      const res = await fetch(`/api/warmup/anchors?id=${encodeURIComponent(anchor.id)}`, {
        method: "DELETE",
      });
      const json = (await res.json().catch(() => null)) as {
        success?: boolean;
        error?: string;
      } | null;
      if (!res.ok || !json?.success) {
        toast.error(json?.error || "Falha ao remover âncora.");
        return;
      }
      toast.success(`Âncora "${anchor.name}" removida.`);
      if (editingId === anchor.id) resetForm();
      setConfirmDeleteId(null);
      await onChanged();
    } catch {
      toast.error("Erro de rede ao remover âncora.");
    } finally {
      setBusyId(null);
    }
  };

  const activeCount = anchors.filter((a) => a.active).length;
  const phonebookCount = anchors.filter((a) => a.active && a.savedInPhonebook).length;

  return (
    <div className={styles.panel}>
      <div className="divide-y divide-[#303a32]">
        <section className="p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-[#edf2ee] flex items-center gap-2">
                <Users className="w-4 h-4 text-emerald-400 shrink-0" />
                Rede de Âncoras Reais ({activeCount} ativas)
              </h2>
              <p className="text-xs text-[#a5b1a8] max-w-[68ch] leading-relaxed">
                Cadastre de 5 a 15 números pessoais ou comerciais antigos da equipe (em IPs reais 4G/residenciais) para iniciar trocas esparsas, quebrar o grafo fechado e testar entregas com a Sonda Canário.
              </p>
            </div>
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium tabular-nums shrink-0",
                phonebookCount >= 5
                  ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                  : "border-[#303a32] bg-[#131914] text-[#cedbd1]"
              )}
            >
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              {phonebookCount} na agenda física
            </span>
          </div>

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className={styles.fieldGroup}>
                <label htmlFor="anchor-name" className={styles.fieldLabel}>
                  Nome da âncora
                </label>
                <input
                  id="anchor-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ex: Comercial João (pessoal)"
                  className={styles.fieldInput}
                />
              </div>

              <div className={styles.fieldGroup}>
                <label htmlFor="anchor-phone" className={styles.fieldLabel}>
                  Número WhatsApp (DDD + número)
                </label>
                <input
                  id="anchor-phone"
                  type="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="Ex: 11999998888 ou +5511999998888"
                  className={styles.fieldInput}
                />
              </div>

              <div className={styles.fieldGroup}>
                <label htmlFor="anchor-notes" className={styles.fieldLabel}>
                  Observação (opcional)
                </label>
                <input
                  id="anchor-notes"
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Ex: Chip antigo 2 anos · Vivo 4G"
                  className={styles.fieldInput}
                />
              </div>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
              <div className="flex flex-wrap items-center gap-4">
                <label className="inline-flex items-center gap-2 text-xs text-[#edf2ee] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={savedInPhonebook}
                    onChange={(e) => setSavedInPhonebook(e.target.checked)}
                    className="h-4 w-4 rounded border-[#3b483e] bg-[#111a14] accent-[#6ee7b7]"
                  />
                  <span>Salvo na agenda física do celular</span>
                </label>

                <label className="inline-flex items-center gap-2 text-xs text-[#cedbd1] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={active}
                    onChange={(e) => setActive(e.target.checked)}
                    className="h-4 w-4 rounded border-[#3b483e] bg-[#111a14] accent-[#6ee7b7]"
                  />
                  <span>Ativa no rodízio</span>
                </label>
              </div>

              <div className="flex items-center gap-2">
                {editingId && (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={resetForm}
                    className={styles.secondaryAction}
                  >
                    <X className="w-3.5 h-3.5" />
                    Cancelar edição
                  </button>
                )}
                <button
                  type="submit"
                  disabled={submitting}
                  className={styles.primaryAction}
                >
                  {editingId ? <Check className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                  {submitting
                    ? "Salvando..."
                    : editingId
                      ? "Salvar alterações"
                      : "Adicionar âncora"}
                </button>
              </div>
            </div>

            {formError && (
              <p role="alert" className="text-xs text-red-300">
                {formError}
              </p>
            )}
          </form>
        </section>

        <section className="p-5 space-y-3">
          <h3 className="text-sm font-semibold text-[#edf2ee]">
            Contatos âncora cadastrados ({anchors.length})
          </h3>

          {anchors.length === 0 ? (
            <p className="text-xs text-[#a5b1a8] leading-relaxed max-w-[65ch]">
              Nenhuma âncora cadastrada ainda. Adicione números antigos da equipe acima e marque aqueles que já estão salvos na agenda física do aparelho do chip.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className={styles.groupsTable}>
                <thead>
                  <tr>
                    <th>Contato</th>
                    <th>Telefone</th>
                    <th>Agenda física (IPLS)</th>
                    <th>Interações 7d</th>
                    <th>Último uso</th>
                    <th>Status</th>
                    <th className="text-right">Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {anchors.map((anchor) => {
                    const isBusy = busyId === anchor.id;
                    const confirming = confirmDeleteId === anchor.id;
                    return (
                      <tr key={anchor.id}>
                        <td>
                          <div className="font-medium text-[#edf2ee]">{anchor.name}</div>
                          {anchor.notes && (
                            <div className="text-xs text-[#a5b1a8] truncate max-w-[220px]">
                              {anchor.notes}
                            </div>
                          )}
                        </td>
                        <td className="font-mono text-xs tabular-nums text-[#d3ded6]">
                          +{anchor.phone}
                        </td>
                        <td>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void handleQuickUpdate(anchor, {
                                savedInPhonebook: !anchor.savedInPhonebook,
                              })
                            }
                            className={cn(
                              "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs transition-colors",
                              anchor.savedInPhonebook
                                ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20"
                                : "border-[#303a32] bg-[#131914] text-[#a5b1a8] hover:text-[#edf2ee]"
                            )}
                          >
                            {anchor.savedInPhonebook ? "Salvo na agenda" : "Não salvo"}
                          </button>
                        </td>
                        <td className="font-mono text-xs tabular-nums text-[#edf2ee]">
                          {anchor.interactions7d}/2 em 7d
                        </td>
                        <td className="text-xs text-[#a5b1a8] tabular-nums">
                          {formatAnchorDate(anchor.lastInteractionAt)}
                        </td>
                        <td>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void handleQuickUpdate(anchor, { active: !anchor.active })
                            }
                            className={cn(
                              "inline-flex items-center rounded-md border px-2 py-0.5 text-xs transition-colors",
                              anchor.active
                                ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                                : "border-[#303a32] bg-[#131914] text-[#a5b1a8]"
                            )}
                          >
                            {anchor.active ? "Ativa" : "Pausada"}
                          </button>
                        </td>
                        <td className="text-right">
                          {confirming ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleDelete(anchor)}
                                className="rounded border border-red-400/40 bg-red-500/20 px-2 py-1 text-xs font-medium text-red-100 hover:bg-red-500/30"
                              >
                                {isBusy ? "Removendo..." : "Confirmar"}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => setConfirmDeleteId(null)}
                                className="rounded border border-[#303a32] bg-[#141a15] px-2 py-1 text-xs text-[#c2cfc6] hover:text-white"
                              >
                                Cancelar
                              </button>
                            </div>
                          ) : (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleStartEdit(anchor)}
                                className="text-[#a5b1a8] hover:text-emerald-300 p-1.5 rounded"
                                aria-label={`Editar âncora ${anchor.name}`}
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => setConfirmDeleteId(anchor.id)}
                                className="text-[#a5b1a8] hover:text-red-300 p-1.5 rounded"
                                aria-label={`Remover âncora ${anchor.name}`}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
