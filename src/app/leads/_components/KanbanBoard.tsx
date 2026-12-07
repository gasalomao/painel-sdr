"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import {
  DndContext, KeyboardSensor, MouseSensor, TouchSensor,
  useSensor, useSensors, DragOverlay, useDroppable,
  pointerWithin, rectIntersection,
  type DragStartEvent, type DragEndEvent, type CollisionDetection,
} from "@dnd-kit/core";
import {
  SortableContext, sortableKeyboardCoordinates,
  verticalListSortingStrategy, useSortable, horizontalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Phone, Clock, Star, Plus, MoreVertical, Pencil, Trash2, MapPin, Download, Loader2, UserCheck, AlertTriangle, Megaphone, ShieldCheck, Globe } from "lucide-react";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { confirmAction, promptAction } from "@/components/ui/confirm-dialog";
import { useClientSession } from "@/lib/use-session";
import { LeadAvatar } from "@/components/leads/lead-avatar";
import type { LeadCrmSummary } from "@/lib/crm-lead-profile";
import { downloadLeadMapsKit } from "@/lib/lead-maps-kit-client";

export interface KanbanColumnDef {
  id: string;          // status_key (estável p/ drag)
  uuid: string;        // id real DB (p/ editar/apagar)
  label: string;
  color: string;       // hex "#3b82f6" OU classe tailwind legada
  isTerminal?: boolean;
}

interface Lead {
  id: number;
  remoteJid: string;
  nome_negocio: string;
  telefone: string;
  ramo_negocio: string;
  endereco: string;
  rating: string;
  reviews: string;
  website: string;
  instagram: string;
  facebook: string;
  maps_url: string;
  status: string;
  next_follow_up: string | null;
  justificativa_ia: string | null;
  resumo_ia: string | null;
  ia_last_analyzed_at: string | null;
  created_at: string;
  primeiro_contato_source: string | null;
  primeiro_contato_at: string | null;
  profilePicUrl?: string | null;
  profile_pic_url?: string | null;
  crm_summary?: LeadCrmSummary | null;
}

function mapsUrlFor(lead: Pick<Lead, "maps_url" | "nome_negocio" | "endereco">): string {
  if (lead.maps_url) return lead.maps_url;
  const q = encodeURIComponent(`${lead.nome_negocio || ""} ${lead.endereco || ""}`.trim());
  return `https://www.google.com/maps/search/?api=1&query=${q}`;
}

interface KanbanBoardProps {
  leads: Lead[];
  columns: KanbanColumnDef[];
  onLeadClick: (lead: Lead) => void;
  formatPhone: (jid: string) => string;
  onLeadsUpdated?: (leads: Lead[]) => void;
  onColumnsChange?: (cols: KanbanColumnDef[]) => void;
}

const COLOR_PRESETS = [
  "#3b82f6", "#06b6d4", "#a855f7", "#8b5cf6", "#ec4899",
  "#f59e0b", "#f97316", "#22c55e", "#10b981", "#14b8a6",
  "#ef4444", "#737373", "#6366f1", "#0ea5e9",
];

export default function KanbanBoard({ leads, columns, onLeadClick, formatPhone, onLeadsUpdated, onColumnsChange }: KanbanBoardProps) {
  const { clientId } = useClientSession();
  const [activeId, setActiveId] = useState<number | null>(null);
  const [localLeads, setLocalLeads] = useState<Lead[]>(leads);
  const [localCols, setLocalCols] = useState<KanbanColumnDef[]>(columns);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const pendingLeadsRef = useRef<Set<number>>(new Set());
  const leadsRef = useRef<Lead[]>(leads);
  leadsRef.current = localLeads;

  useEffect(() => {
    setLocalLeads((prev) => {
      if (pendingLeadsRef.current.size === 0) return leads;
      return leads.map((incoming) => {
        const pendingLead = prev.find((p) => p.id === incoming.id);
        return pendingLeadsRef.current.has(incoming.id) && pendingLead
          ? { ...incoming, status: pendingLead.status }
          : incoming;
      });
    });
  }, [leads]);
  useEffect(() => setLocalCols(columns), [columns]);

  // O ponteiro define a coluna; teclado usa a interseção do cartão. Fora do quadro não há destino.
  const collisionDetectionStrategy: CollisionDetection = useCallback((args) => (
    args.pointerCoordinates ? pointerWithin(args) : rectIntersection(args)
  ), []);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  // --- CRUD colunas (otimista + rollback) ---
  const persistColumn = useCallback(async (uuid: string, patch: Partial<KanbanColumnDef>) => {
    if (!uuid) {
      toast.error("Coluna ainda carregando do servidor. Recarregue a página e tente novamente.");
      return;
    }
    let prev: KanbanColumnDef[] = [];
    setLocalCols((cur) => {
      prev = cur;
      return cur.map((c) => (c.uuid === uuid ? { ...c, ...patch } : c));
    });
    onColumnsChange?.(prev.map((c) => (c.uuid === uuid ? { ...c, ...patch } : c)));
    try {
      const body: Record<string, any> = {};
      if (patch.label !== undefined) body.label = patch.label;
      if (patch.color !== undefined) body.color = patch.color;
      const res = await fetch(`/api/kanban-columns/${uuid}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`PATCH ${res.status}: ${errText.slice(0, 200)}`);
      }
    } catch (err) {
      console.error("coluna patch rollback", err);
      setLocalCols(prev);
      onColumnsChange?.(prev.map((c) => ({ id: c.id, uuid: c.uuid, label: c.label, color: c.color, isTerminal: !!c.isTerminal })));
    }
  }, [onColumnsChange]);

  const addColumn = useCallback(async () => {
    const label = await promptAction({
      title: "Nova coluna",
      label: "Nome da nova coluna",
      placeholder: "Ex.: Em negociação",
      confirmLabel: "Criar coluna",
      required: true,
    });
    if (!label?.trim()) return;
    const color = COLOR_PRESETS[localCols.length % COLOR_PRESETS.length];
    const status_key = label
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9_-]/g, "_")
      .slice(0, 20);
    try {
      const res = await fetch("/api/kanban-columns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status_key, label: label.trim(), color }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok) throw new Error(j.error || "POST fail");
      const newCol: KanbanColumnDef = {
        id: j.column.status_key, uuid: j.column.id,
        label: j.column.label, color: j.column.color, isTerminal: !!j.column.is_terminal,
      };
      setLocalCols([...localCols, newCol]);
      onColumnsChange?.([...localCols, newCol]);
    } catch (err) {
      console.error("coluna add fail", err);
      toast.error("Erro ao criar coluna: " + (err instanceof Error ? err.message : "Erro desconhecido"));
    }
  }, [localCols, onColumnsChange]);

  const deleteColumn = useCallback(async (uuid: string) => {
    const confirmed = await confirmAction({
      title: "Apagar coluna",
      description: "Apagar essa coluna? Leads dentro dela não serão removidos, mas ficarão sem coluna visual.",
      confirmLabel: "Apagar",
      variant: "destructive",
    });
    if (!confirmed) return;
    try {
      const res = await fetch(`/api/kanban-columns/${uuid}`, { method: "DELETE" });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok) throw new Error(j.error || "DELETE fail");
      setLocalCols(localCols.filter((c) => c.uuid !== uuid));
      onColumnsChange?.(localCols.filter((c) => c.uuid !== uuid));
    } catch (err) {
      toast.error("Erro ao apagar coluna: " + (err instanceof Error ? err.message : "Erro desconhecido"));
    }
  }, [localCols, onColumnsChange]);

  // --- Drag leads entre colunas ---
  const handleDragEnd = useCallback(async (event: DragEndEvent) => {
    const { active, over } = event;
    setActiveId(null);
    if (!over || !clientId) return;

    const leadId = Number(active.id);
    if (!leadId || pendingLeadsRef.current.has(leadId)) return;

    const overId = String(over.id);

    let newStatus: string | null = null;
    const colById = localCols.find((c) => c.id === overId);
    if (colById) {
      newStatus = colById.id;
    } else {
      const overLead = leadsRef.current.find((l) => String(l.id) === overId);
      if (overLead) newStatus = overLead.status || "novo";
    }
    if (!newStatus) return;

    const currentLead = leadsRef.current.find((l) => l.id === leadId);
    const current = currentLead?.status || "novo";
    if (newStatus === current) return;

    pendingLeadsRef.current.add(leadId);

    const updated = leadsRef.current.map((l) =>
      l.id === leadId ? { ...l, status: newStatus! } : l
    );
    leadsRef.current = updated;
    setLocalLeads(updated);
    onLeadsUpdated?.(updated);
    setErrorMessage(null);

    try {
      const res = await fetch(`/api/leads/${encodeURIComponent(leadId)}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: newStatus }),
      });

      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody?.error || "Registro não encontrado");
      }
    } catch {
      const reverted = leadsRef.current.map((l) =>
        l.id === leadId ? { ...l, status: current } : l
      );
      leadsRef.current = reverted;
      setLocalLeads(reverted);
      onLeadsUpdated?.(reverted);
      setErrorMessage("Não foi possível salvar o status do lead. Tente novamente.");
    } finally {
      pendingLeadsRef.current.delete(leadId);
    }
  }, [clientId, localCols, onLeadsUpdated]);

  const resolveVisualColId = useCallback((rawStatus?: string | null): string => {
    const status = String(rawStatus || "").trim() || "novo";
    if (localCols.some((c) => c.id === status)) return status;
    if (status === "invalid_number" || status === "sem_contato") {
      const discardCol = localCols.find((c) => /descartad|sem_interesse|perdid/i.test(`${c.id} ${c.label}`));
      if (discardCol) return discardCol.id;
    }
    return localCols[0]?.id || "novo";
  }, [localCols]);

  return (
    <div className="flex-1 w-full overflow-x-auto custom-scrollbar pb-8 cursor-default kanban-scroll-container mobile-safe-bottom">
      {errorMessage && (
        <div
          role="alert"
          className="fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2.5 text-xs font-semibold text-white shadow-lg shadow-red-900/40"
        >
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="ml-2 rounded p-0.5 hover:bg-white/20"
            aria-label="Fechar"
          >
            ×
          </button>
        </div>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetectionStrategy}
        onDragStart={(e: DragStartEvent) => setActiveId(e.active.id as number)}
        onDragEnd={handleDragEnd}
        onDragCancel={() => setActiveId(null)}
      >
        <div className="flex gap-3 sm:gap-4 min-w-max p-2 h-full min-h-[calc(100vh-250px)] items-stretch">
          {localCols.map((col) => {
            const colLeads = localLeads.filter((l) => resolveVisualColId(l.status) === col.id);
            return (
            <SortableContext
              key={col.uuid || col.id || col.label}
              items={colLeads.map((l) => l.id)}
              strategy={verticalListSortingStrategy}
            >
              <KanbanColumn
                column={col}
                leads={colLeads}
                onLeadClick={onLeadClick}
                formatPhone={formatPhone}
                onRename={(label: string) => persistColumn(col.uuid, { label })}
                onDelete={() => deleteColumn(col.uuid)}
                onColorChange={(color: string) => persistColumn(col.uuid, { color })}
              />
            </SortableContext>
            );
          })}

          {/* Add coluna */}
          <button
            onClick={addColumn}
            className="w-[280px] sm:w-[300px] shrink-0 rounded-2xl border-2 border-dashed border-white/10 text-white/40 hover:text-white/80 hover:border-white/30 transition-all duration-200 py-4 flex items-center justify-center gap-2 text-xs font-bold uppercase tracking-widest backdrop-blur-sm self-start"
            title="Adicionar coluna"
          >
            <Plus className="w-4 h-4" /> Nova Coluna
          </button>
        </div>
        <DragOverlay dropAnimation={{ duration: 150, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }}>
          {activeId ? (
            <KanbanCard lead={localLeads.find((l) => l.id === activeId)} isOverlay formatPhone={formatPhone} />
          ) : null}
        </DragOverlay>
      </DndContext>
    </div>
  );
}

// --- Kanban Sub-components ---

function KanbanColumn({ column, leads, onLeadClick, formatPhone, onRename, onDelete, onColorChange }: any) {
  const { setNodeRef, isOver } = useDroppable({ id: column.id });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(column.label);
  const [menuOpen, setMenuOpen] = useState(false);
  const [colorOpen, setColorOpen] = useState(false);
  // Sincroniza o draft quando o label muda por fora — padrão "adjust during render"
  // (React docs) em vez de useEffect.
  const [prevLabel, setPrevLabel] = useState(column.label);
  if (prevLabel !== column.label) {
    setPrevLabel(column.label);
    setDraft(column.label);
  }
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (editing) inputRef.current?.focus(), inputRef.current?.select();
  }, [editing]);

  useEffect(() => {
    if (!menuOpen) return;
    const onClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false); setColorOpen(false);
      }
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [menuOpen]);

  const commitRename = () => {
    setEditing(false);
    const v = draft.trim();
    if (v && v !== column.label) onRename(v);
    else setDraft(column.label);
  };

  const cancelRename = () => { setEditing(false); setDraft(column.label); };

  const isHex = typeof column.color === "string" && column.color.startsWith("#");
  const hexStyle = isHex
    ? { backgroundColor: `${column.color}1f`, borderColor: `${column.color}50`, color: column.color }
    : undefined;
  const dotStyle = isHex ? { backgroundColor: column.color } : undefined;

  return (
    <div
      ref={setNodeRef}
      className={cn(
        "w-[280px] sm:w-[300px] flex flex-col gap-3 shrink-0 self-stretch min-h-[calc(100vh-270px)] rounded-2xl p-1.5 transition-all duration-150",
        menuOpen ? "relative z-30" : "relative z-0",
        isOver && "bg-white/[0.04] ring-2 ring-primary/40 shadow-lg shadow-primary/10"
      )}
    >
      {/* Header coluna */}
      <div
        className={cn(
          "relative z-20 px-3 py-2.5 rounded-xl border text-xs font-bold tracking-wide flex items-center justify-between backdrop-blur-md shadow-md transition-colors",
          menuOpen && "z-30",
          !isHex && column.color
        )}
        style={hexStyle}
      >
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <span
            className={cn("w-2.5 h-2.5 rounded-full shrink-0", !isHex && column.color)}
            style={dotStyle}
          />
          {editing ? (
            <input
              ref={inputRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); commitRename(); }
                if (e.key === "Escape") { e.preventDefault(); cancelRename(); }
              }}
              className="bg-black/40 border border-white/30 rounded px-1.5 py-0.5 text-xs font-bold text-white outline-none focus:border-white/60 flex-1 min-w-0"
              style={isHex ? { color: "#fff" } : undefined}
              maxLength={40}
            />
          ) : (
            <button
              onClick={() => setEditing(true)}
              className="text-left truncate hover:underline underline-offset-2 flex-1 min-w-0"
              title="Clique para editar o nome"
            >
              {column.label}
            </button>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <Badge variant="secondary" className="bg-black/40 text-inherit border border-current/20 text-[10px] w-6 h-6 p-0 flex items-center justify-center rounded-full font-black">
            {leads.length}
          </Badge>
          <div className={cn("relative", menuOpen && "z-50")} ref={menuRef}>
            <button
              onClick={(e) => { e.stopPropagation(); setMenuOpen(!menuOpen); }}
              className="p-1 rounded-md hover:bg-black/30 text-current/70 hover:text-current transition-colors"
              title="Opções da coluna"
            >
              <MoreVertical className="w-3.5 h-3.5" />
            </button>
            {menuOpen && (
              <div className="absolute right-0 top-7 z-50 min-w-[180px] bg-neutral-900/98 backdrop-blur-xl border border-white/15 rounded-lg shadow-2xl shadow-black/50 py-1 text-white">
                <button
                  onClick={() => { setEditing(true); setMenuOpen(false); }}
                  className="w-full text-left px-3 py-2 text-xs hover:bg-white/10 flex items-center gap-2"
                >
                  <Pencil className="w-3.5 h-3.5" /> Renomear
                </button>
                <button
                  onClick={() => setColorOpen(!colorOpen)}
                  className="w-full text-left px-3 py-2 text-xs hover:bg-white/10 flex items-center gap-2"
                >
                  <span className="w-3.5 h-3.5 rounded-full border border-white/30" style={dotStyle} /> Cor
                </button>
                {colorOpen && (
                  <div className="px-3 pb-2 pt-1 grid grid-cols-7 gap-1.5 border-t border-white/10 mt-1">
                    {COLOR_PRESETS.map((c) => (
                      <button
                        key={c}
                        onClick={() => { onColorChange(c); setColorOpen(false); }}
                        className="w-5 h-5 rounded-full border-2 hover:scale-110 transition-transform"
                        style={{ backgroundColor: c, borderColor: column.color === c ? "#fff" : "transparent" }}
                        title={c}
                      />
                    ))}
                  </div>
                )}
                <div className="border-t border-white/10 my-1" />
                <button
                  onClick={() => { setMenuOpen(false); onDelete(); }}
                  className="w-full text-left px-3 py-2 text-xs hover:bg-red-500/15 text-red-400 flex items-center gap-2"
                >
                  <Trash2 className="w-3.5 h-3.5" /> Apagar
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Lista de cards */}
      <div
        className={cn(
          "flex-1 flex flex-col space-y-2.5 p-1 min-h-[220px] overflow-y-auto custom-scrollbar pr-1 max-h-[calc(100vh-290px)] rounded-xl transition-colors",
          isOver && "bg-primary/5"
        )}
      >
        {leads.length === 0 ? (
          <div
            className={cn(
              "flex-1 min-h-[180px] rounded-xl border border-dashed flex flex-col items-center justify-center text-xs uppercase tracking-wider text-center p-4 transition-all duration-150",
              isOver
                ? "border-primary/60 bg-primary/10 text-primary-200 font-bold"
                : "border-white/10 text-white/30"
            )}
          >
            <span>Vazio — arraste aqui</span>
          </div>
        ) : (
          leads.map((lead: any) => (
            <KanbanCard key={lead.id} lead={lead} onClick={() => onLeadClick(lead)} formatPhone={formatPhone} />
          ))
        )}
      </div>
    </div>
  );
}

function KanbanCard({ lead, onClick, isOverlay, formatPhone }: any) {
  const [downloadingKit, setDownloadingKit] = useState(false);
  const {
    attributes, listeners, setNodeRef, transform, transition, isDragging,
  } = useSortable({ id: lead?.id || 0 });

  if (!lead) return null;

  const style = {
    transform: CSS.Translate.toString(transform),
    transition,
    zIndex: isDragging || isOverlay ? 50 : undefined,
    opacity: isDragging ? 0.4 : 1,
  };

  const isOverdue = lead.next_follow_up && new Date(lead.next_follow_up) < new Date();
  const avatarUrl = lead.profilePicUrl || lead.profile_pic_url || null;

  return (
    <Card
      ref={setNodeRef}
      style={style}
      className={cn(
        "group shrink-0 border-white/5 bg-white/[0.04] backdrop-blur-xl transition-all duration-200 rounded-xl overflow-hidden cursor-grab active:cursor-grabbing select-none",
        isOverlay && "scale-[1.03] shadow-2xl shadow-primary/30 rotate-1 border-primary/50 ring-2 ring-primary/40 z-[100] cursor-grabbing",
        !isOverlay && "hover:bg-white/10 hover:border-white/20 hover:shadow-xl hover:-translate-y-0.5",
        isDragging && "opacity-40 border-dashed border-white/30"
      )}
      onClick={onClick}
      {...attributes}
      {...listeners}
    >
      {/* Drag handle mobile */}
      <div
        className="flex items-center justify-center h-4 cursor-grab active:cursor-grabbing bg-white/[0.02] border-b border-white/5 md:hidden"
      >
        <div className="w-8 h-1 rounded-full bg-white/20" />
      </div>
      <CardContent className="p-3">
        <div className="flex gap-2.5">
          <LeadAvatar
            url={avatarUrl}
            name={lead.nome_negocio}
            className="w-9 h-9 rounded-lg bg-gradient-to-br from-primary/20 to-purple-500/20 border border-white/10 group-hover:border-primary/50 transition-colors shrink-0"
            fallbackClassName="text-[11px] font-black text-white/90 bg-transparent"
          />

          <div className="flex-1 min-w-0">
            <p className="text-[12px] font-bold leading-tight group-hover:text-primary-300 transition-colors line-clamp-2 text-white pb-0.5">
              {lead.nome_negocio || "Sem Registro"}
            </p>

            <div className="flex items-center gap-1 mt-0.5 opacity-70 group-hover:opacity-100 transition-opacity">
              <Phone className="w-3 h-3 text-green-400 shrink-0" />
              <span className="text-[10px] font-mono text-green-100/90 truncate">
                {lead.telefone || formatPhone(lead.remoteJid)}
              </span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5 mt-2.5 items-center justify-between">
          <Badge variant="outline" className="text-[9px] font-bold tracking-wider py-0 px-2 border-[#303a32] bg-[#111612] text-[#c5d2c8] rounded-md max-w-[140px] truncate">
            {lead.ramo_negocio ? (lead.ramo_negocio.length > 20 ? lead.ramo_negocio.substring(0, 20) + '…' : lead.ramo_negocio) : "GERAL"}
          </Badge>

          {lead.rating && (
            <div className="flex items-center gap-0.5 bg-[#292112] px-1.5 py-0.5 rounded-md border border-[#52411f] tabular-nums">
              <Star className="w-2.5 h-2.5 text-[#fcd34d] fill-[#fcd34d]" />
              <span className="text-[9px] font-bold text-[#fcd34d]">{lead.rating}</span>
              {lead.reviews && <span className="text-[8px] text-[#fcd34d]/80">({lead.reviews})</span>}
            </div>
          )}
        </div>

        {lead.crm_summary ? (() => {
          const s = lead.crm_summary as LeadCrmSummary;
          const chips: React.ReactNode[] = [];
          if (s.canalWhatsapp === "socio_direto" || s.canalWhatsapp === "provavel_socio") {
            chips.push(
              <span key="socio" className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-medium bg-[#142920] text-[#6ee7b7] border border-[#274d3c] truncate max-w-[125px]">
                <UserCheck className="w-2.5 h-2.5 shrink-0" />
                {s.primeiroNomeSocio ? `Sócio: ${s.primeiroNomeSocio}` : "Sócio"}
              </span>,
            );
          } else if (s.socioDecisor) {
            chips.push(
              <span key="decisor" className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-medium bg-[#12232e] text-[#7dd3fc] border border-[#234659] truncate max-w-[125px]">
                <UserCheck className="w-2.5 h-2.5 shrink-0" />
                {s.primeiroNomeSocio || "Decisor"}
              </span>,
            );
          }
          if (s.siteHealth === "broken_site") {
            chips.push(
              <span key="site" className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-medium bg-[#2b171b] text-[#fda4af] border border-[#572b33]">
                <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
                Site falho
              </span>,
            );
          } else if (s.siteHealth === "no_site") {
            chips.push(
              <span key="site" className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-medium bg-[#292112] text-[#fcd34d] border border-[#52411f]">
                <Globe className="w-2.5 h-2.5 shrink-0" />
                Sem site
              </span>,
            );
          } else if (s.hasPaidTraffic && chips.length < 2) {
            chips.push(
              <span key="ads" className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-medium bg-[#12232e] text-[#7dd3fc] border border-[#234659]">
                <Megaphone className="w-2.5 h-2.5 shrink-0" />
                Ads
              </span>,
            );
          }
          if (chips.length < 2 && s.qualificationScore !== null && s.qualificationScore >= 70) {
            chips.push(
              <span key="icp" className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-medium bg-[#142920] text-[#6ee7b7] border border-[#274d3c] tabular-nums">
                <ShieldCheck className="w-2.5 h-2.5 shrink-0" />
                ICP {s.qualificationScore}
              </span>,
            );
          }
          return chips.length > 0 ? (
            <div className="flex flex-wrap gap-1 mt-2">{chips.slice(0, 2)}</div>
          ) : null;
        })() : null}

        {lead.next_follow_up && (
          <div className={cn(
            "mt-2.5 p-1.5 rounded-md flex items-center gap-1.5 text-[10px] font-bold border",
            isOverdue ? "bg-red-500/10 text-red-400 border-red-500/20" : "bg-primary/10 text-primary-300 border-primary/20"
          )}>
            <Clock className="w-3 h-3 shrink-0" />
            <span className="truncate">
              {isOverdue ? "ATRASADO " : "RETORNO "}
              {new Date(lead.next_follow_up).toLocaleString("pt-BR", { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
            </span>
          </div>
        )}

        <div className="mt-2 flex items-center justify-end gap-1">
          <a
            href={mapsUrlFor(lead)}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            className="inline-flex items-center gap-1 text-[9px] font-bold text-rose-300/80 hover:text-rose-200 hover:bg-rose-500/10 px-1.5 py-0.5 rounded-md transition-colors"
            title="Ver no Google Maps"
          >
            <MapPin className="w-3 h-3" />
            Maps
          </a>
          <button
            type="button"
            disabled={downloadingKit}
            onClick={async (e) => {
              e.stopPropagation();
              setDownloadingKit(true);
              try {
                await downloadLeadMapsKit({ id: lead.id, nome_negocio: lead.nome_negocio });
              } finally {
                setDownloadingKit(false);
              }
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            className="inline-flex items-center gap-1 text-[9px] font-bold text-amber-300/90 hover:text-amber-200 hover:bg-amber-500/15 px-1.5 py-0.5 rounded-md transition-colors disabled:opacity-50"
            title="Baixar fotos + TXT completo do Maps para site"
          >
            {downloadingKit ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
            Kit Site
          </button>
        </div>
      </CardContent>
    </Card>
  );
}