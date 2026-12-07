"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import { Header } from "@/components/layout/header";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Dialog, DialogContent, DialogTitle,
} from "@/components/ui/dialog";
import {
    Search, Download, ChevronLeft, ChevronRight, Phone,
    ExternalLink, Star, LayoutGrid, List,
    Trash2, Filter, Bot, X, CheckSquare, Loader2, UserPlus,
    MapPin, Send, CheckCircle2, RotateCw,
    UserCheck, AlertTriangle, Megaphone, ShieldCheck, Globe, Building2, BookOpen, RefreshCw, Tag, Gift,
} from "lucide-react";
import { toast } from "sonner";
import { LeadDrawer } from "@/components/leads/lead-drawer";
import { AddLeadDialog } from "@/components/add-lead-dialog";
import { LeadAvatar } from "@/components/leads/lead-avatar";
import { extractFullLeadCrmDossier, type LeadCrmSummary } from "@/lib/crm-lead-profile";
import {
  CRM_SERVICE_TAG_OPTIONS,
  getServiceTagLabel,
  normalizeLeadReferral,
  normalizeServiceInterestTags,
  type CrmServiceTagKey,
  type LeadReferralInfo,
} from "@/lib/proposals-shared";
import { syncLeadPhotosSequentially, type SyncProgressState } from "@/lib/lead-photo-sync";
import { downloadLeadMapsKit } from "@/lib/lead-maps-kit-client";
import { getPhotoJid, safePhotoUrl } from "@/lib/whatsapp-photo-utils";
import dynamic from "next/dynamic";

const KanbanBoard = dynamic(
  () => import("./_components/KanbanBoard"),
  { ssr: false, loading: () => <KanbanSkeleton /> }
);

function KanbanSkeleton() {
  return (
    <div className="flex-1 w-full overflow-x-auto pb-8">
      <div className="flex gap-3 sm:gap-6 min-w-max p-2">
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="w-[280px] sm:w-[320px] flex flex-col gap-4">
            <div className="h-12 rounded-2xl bg-white/5 animate-pulse" />
            <div className="space-y-4">
              {[1, 2, 3].map((j) => (
                <div key={j} className="h-32 rounded-2xl bg-white/5 animate-pulse" />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
import { cn } from "@/lib/utils";
import { useClientSession } from "@/lib/use-session";
import styles from "./leads.module.css";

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
  status: string; // 'novo', 'interessado', 'follow-up', 'agendado', 'fechado', 'sem_interesse', 'descartado'
  next_follow_up: string | null;
  lembrete_texto?: string | null;
  observacoes?: string | null;
  profilePicUrl?: string | null;
  justificativa_ia: string | null;
  resumo_ia: string | null;
  ia_last_analyzed_at: string | null;
  created_at: string;
  primeiro_contato_source: string | null;
  primeiro_contato_at: string | null;
  email?: string | null;
  owner_name?: string | null;
  valor_proposta?: number | null;
  servicos_interesse?: CrmServiceTagKey[] | null;
  indicacao?: LeadReferralInfo | null;
  crm_summary?: LeadCrmSummary | null;
  business_details?: Record<string, unknown> | null;
}

function getLeadProposalValue(lead: Pick<Lead, "valor_proposta" | "business_details">): number {
  if (typeof lead.valor_proposta === "number" && Number.isFinite(lead.valor_proposta) && lead.valor_proposta > 0) {
    return lead.valor_proposta;
  }
  const bdVal =
    lead.business_details && typeof lead.business_details === "object"
      ? Number((lead.business_details as Record<string, unknown>).valor_proposta)
      : NaN;
  return Number.isFinite(bdVal) && bdVal > 0 ? bdVal : 0;
}

function formatBrlCurrency(value: number): string {
  return value.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

type SignalFilterValue = "all" | "partner_direct" | "site_opportunity" | "paid_traffic" | "high_icp";
const SIGNAL_FILTER_LABELS: Record<SignalFilterValue, string> = {
  all: "Todos os sinais",
  partner_direct: "WhatsApp do sócio",
  site_opportunity: "Sem site / site falho",
  paid_traffic: "Com tráfego pago",
  high_icp: "Score ICP 70+",
};

type ServiceFilterValue = "all" | CrmServiceTagKey;
const SERVICE_FILTER_LABELS: Record<ServiceFilterValue, string> = {
  all: "Todos os serviços",
  site: "Site",
  trafego_pago: "Tráfego Pago",
  instagram_social: "Instagram / Social",
  google_meu_negocio: "Google Meu Negócio",
  manutencao_mensal: "Manutenção Mensal",
};

function renderServiceAndReferralPills(lead: Pick<Lead, "servicos_interesse" | "indicacao" | "business_details">): React.ReactNode {
  const bd =
    lead.business_details && typeof lead.business_details === "object"
      ? (lead.business_details as Record<string, unknown>)
      : null;
  const tags = normalizeServiceInterestTags(lead.servicos_interesse ?? bd?.servicos_interesse);
  const referral = normalizeLeadReferral(lead.indicacao ?? bd?.indicacao ?? bd?.indicado_por);

  if (tags.length === 0 && !referral?.indicatedByName) return null;

  return (
    <div className={styles.signalRow}>
      {tags.slice(0, 3).map((tag) => (
        <span key={tag} className={styles.microMint} title={`Serviço de interesse: ${getServiceTagLabel(tag)}`}>
          <Tag className="w-2.5 h-2.5" aria-hidden="true" />
          {getServiceTagLabel(tag)}
        </span>
      ))}
      {referral?.indicatedByName ? (
        <span
          className={styles.microSky}
          title={`Indicado por ${referral.indicatedByName} (${referral.creditPercent}% crédito / ${referral.discountPercent}% desconto)`}
        >
          <Gift className="w-2.5 h-2.5" aria-hidden="true" />
          Indicado: {referral.indicatedByName}
        </span>
      ) : null}
    </div>
  );
}

function renderDiscreteLeadPills(summary?: LeadCrmSummary | null): React.ReactNode {
  if (!summary) return null;
  const pills: React.ReactNode[] = [];
  if (summary.canalWhatsapp === "socio_direto" || summary.canalWhatsapp === "provavel_socio") {
    pills.push(
      <span key="socio" className={styles.microMint} title={summary.socioDecisor ? `Decisor: ${summary.socioDecisor}` : "Contato direto do sócio"}>
        <UserCheck className="w-2.5 h-2.5" />
        {summary.primeiroNomeSocio ? `Sócio: ${summary.primeiroNomeSocio}` : "Sócio"}
      </span>,
    );
  } else if (summary.socioDecisor) {
    pills.push(
      <span key="decisor" className={styles.microSky} title={`Sócio identificado: ${summary.socioDecisor}`}>
        <UserCheck className="w-2.5 h-2.5" />
        {summary.primeiroNomeSocio || "Decisor"}
      </span>,
    );
  }

  if (summary.siteHealth === "broken_site") {
    pills.push(
      <span key="site" className={styles.microRose} title={summary.siteStatusLabel || "Site com falha"}>
        <AlertTriangle className="w-2.5 h-2.5" />
        Site falho
      </span>,
    );
  } else if (summary.siteHealth === "no_site") {
    pills.push(
      <span key="site" className={styles.microAmber} title="Sem site próprio vinculado">
        <Globe className="w-2.5 h-2.5" />
        Sem site
      </span>,
    );
  } else if (summary.hasPaidTraffic && pills.length < 2) {
    pills.push(
      <span key="ads" className={styles.microSky} title={summary.trafficTags.join(", ") || "Investe em tráfego pago"}>
        <Megaphone className="w-2.5 h-2.5" />
        Ads
      </span>,
    );
  }

  if (pills.length < 2 && summary.qualificationScore !== null && summary.qualificationScore >= 70) {
    pills.push(
      <span key="icp" className={styles.microMint} title="Score de qualificação comercial">
        <ShieldCheck className="w-2.5 h-2.5" />
        ICP {summary.qualificationScore}
      </span>,
    );
  }

  if (pills.length === 0) return null;
  return <div className={styles.signalRow}>{pills.slice(0, 2)}</div>;
}

// helper: constroi URL Maps canônica — usa maps_url salvo (place_id embutido);
// fallback busca por nome+endereço se lead antigo sem maps_url.
function mapsUrlFor(lead: Pick<Lead, "maps_url" | "nome_negocio" | "endereco">): string {
  if (lead.maps_url) return lead.maps_url;
  const q = encodeURIComponent(`${lead.nome_negocio || ""} ${lead.endereco || ""}`.trim());
  return `https://www.google.com/maps/search/?api=1&query=${q}`;
}

const KANBAN_COLUMNS = [
  { id: "novo", label: "Lead Extraído", color: "bg-blue-500/10 text-blue-400 border-blue-500/20" },
  { id: "primeiro_contato", label: "Primeiro Contato", color: "bg-cyan-500/10 text-cyan-400 border-cyan-500/20" },
  { id: "interessado", label: "Interessado", color: "bg-purple-500/10 text-purple-400 border-purple-500/20" },
  { id: "follow-up", label: "Follow-Up", color: "bg-amber-500/10 text-amber-400 border-amber-500/20" },
  { id: "agendado", label: "Agendado", color: "bg-orange-500/10 text-orange-400 border-orange-500/20" },
  { id: "fechado", label: "Venda Fechada \u2705", color: "bg-green-500/10 text-green-400 border-green-500/20" },
  { id: "sem_interesse", label: "Sem Interesse", color: "bg-red-500/10 text-red-400 border-red-500/20" },
  { id: "descartado", label: "Descartado", color: "bg-neutral-500/10 text-neutral-400 border-neutral-500/20" },
];

const PAGE_SIZE = 15;

// Projeção explícita: exclui dezenas de colunas JSONB pesadas do Google Maps
// (reviews_detalhes, featured_reviews, photos, opening_hours, attributes, etc.)
// que não são usadas na listagem, Kanban ou gaveta CRM, reduzindo em até 90%
// o tráfego de rede e leitura de TOAST no Postgres (especialmente no Kanban de 500 leads).
export default function LeadsPage() {
  const { clientId } = useClientSession();
  const [leads, setLeads] = useState<Lead[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [categories, setCategories] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [addLeadOpen, setAddLeadOpen] = useState(false);
  const [selectedLead, setSelectedLead] = useState<Lead | null>(null);
  const [viewMode, setViewMode] = useState<"list" | "kanban">("list");
  const [disparoFilter, setDisparoFilter] = useState<"all" | "pending" | "sent">("all");
  const [signalFilter, setSignalFilter] = useState<SignalFilterValue>("all");
  const [serviceFilter, setServiceFilter] = useState<ServiceFilterValue>("all");
  const [disparoJids, setDisparoJids] = useState<Set<string>>(new Set());
  const [downloadingKitIds, setDownloadingKitIds] = useState<Set<number>>(new Set());
  const [syncProgress, setSyncProgress] = useState<SyncProgressState | null>(null);
  const syncAbortRef = useRef<AbortController | null>(null);
  const syncCancelRef = useRef<{ current: boolean }>({ current: false });
  const syncGenerationRef = useRef(0);
  const fetchGenerationRef = useRef<number>(0);

  // Cancela sincronização e descarta fetch pendente ao desmontar ou trocar tenant
  useEffect(() => {
    setSyncProgress(null);
    return () => {
      fetchGenerationRef.current++;
      syncGenerationRef.current++;
      syncAbortRef.current?.abort();
      syncAbortRef.current = null;
      syncCancelRef.current.current = true;
    };
  }, [clientId]);

  // Escuta parâmetro de URL openLeadId (ex: vindo da Dashboard)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const openLeadId = params.get("openLeadId");
    if (openLeadId && clientId) {
      fetch(`/api/leads/${openLeadId}/crm`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data?.lead) {
            setSelectedLead({
              ...data.lead,
              profilePicUrl: data.profilePicUrl,
            });
          }
        })
        .catch(() => {});
    }
  }, [clientId]);

  const handleSyncPhotos = async () => {
    if (!clientId || syncAbortRef.current) return;
    syncCancelRef.current = { current: false };
    const controller = new AbortController();
    const generation = ++syncGenerationRef.current;
    syncAbortRef.current = controller;

    setSyncProgress({
      processed: 0,
      total: 0,
      updated: 0,
      noPhoto: 0,
      skipped: 0,
      failed: 0,
      avatars: {},
      inFlight: true,
      cancelled: false,
      error: null,
    });

    const isCurrentSync = () => !controller.signal.aborted && syncGenerationRef.current === generation;
    const applyAvatars = (newAvatars: Record<string, string | null>) => {
      if (!isCurrentSync()) return;
      setLeads((prev) =>
        !isCurrentSync() ? prev : prev.map((lead) => {
          const jid = getPhotoJid(lead.remoteJid) ?? getPhotoJid(lead.telefone);
          if (jid && jid in newAvatars) {
            const freshUrl = newAvatars[jid] ?? safePhotoUrl(lead.profilePicUrl);
            if (freshUrl !== lead.profilePicUrl) {
              return { ...lead, profilePicUrl: freshUrl };
            }
          }
          return lead;
        })
      );
      setSelectedLead((prev) => {
        if (!isCurrentSync() || !prev) return prev;
        const jid = getPhotoJid(prev.remoteJid) ?? getPhotoJid(prev.telefone);
        if (jid && jid in newAvatars) {
          const freshUrl = newAvatars[jid] ?? safePhotoUrl(prev.profilePicUrl);
          if (freshUrl !== prev.profilePicUrl) {
            return { ...prev, profilePicUrl: freshUrl };
          }
        }
        return prev;
      });
    };

    try {
      const finalState = await syncLeadPhotosSequentially(
        {
          signal: controller.signal,
          onProgress: (state) => { if (isCurrentSync()) setSyncProgress(state); },
          onBatchAvatars: (batchAvatars) => applyAvatars(batchAvatars),
        },
        syncCancelRef.current
      );

      if (!isCurrentSync()) return;
      setSyncProgress(finalState);

      if (finalState.cancelled) {
        toast.info(
          `Sincronização interrompida: ${finalState.updated} fotos atualizadas (${finalState.processed}/${finalState.total || finalState.processed} processados).`
        );
      } else if (finalState.failed > 0) {
        toast.warning(
          `Sincronização concluída com avisos: ${finalState.updated} atualizadas, ${finalState.noPhoto} sem foto, ${finalState.failed} falhas.`
        );
      } else {
        toast.success(
          `Sincronização concluída: ${finalState.updated} fotos atualizadas, ${finalState.noPhoto} sem foto disponibilizada pelo WhatsApp, ${finalState.skipped} ignoradas (${finalState.processed} leads processados).`
        );
      }
    } catch (err: unknown) {
      if (isCurrentSync()) {
        const msg = err instanceof Error ? err.message : "Erro na sincronização de fotos";
        toast.error(msg);
        setSyncProgress((prev) => (prev ? { ...prev, inFlight: false, error: msg } : null));
      }
    } finally {
      if (syncAbortRef.current === controller) syncAbortRef.current = null;
    }
  };

  const handleCancelSync = () => {
    syncCancelRef.current.current = true;
    setSyncProgress((prev) => (prev ? { ...prev, cancelled: true } : null));
  };

  // Colunas do Kanban — fonte única é a tabela kanban_columns (editável no
  // Organizador). Começa com o fallback hardcoded e troca pelo que vier da API
  // pra CRM, Organizador e auto-promote do agente sempre baterem.
  const [columns, setColumns] = useState<{ id: string; uuid: string; label: string; color: string; isTerminal: boolean }[]>(KANBAN_COLUMNS.map((c: any) => ({ id: c.id, uuid: "", label: c.label, color: c.color, isTerminal: false })));
  useEffect(() => {
    fetch("/api/kanban-columns", { cache: "no-store" })
      .then(async (r) => {
        const j = await r.json();
        console.log("[kanban-cols] GET", r.status, j);
        if (j?.ok && Array.isArray(j.columns) && j.columns.length > 0) {
          setColumns(j.columns.map((c: any) => ({ id: c.status_key, uuid: c.id, label: c.label, color: c.color, isTerminal: !!c.is_terminal })));
        }
      })
      .catch((e) => console.error("[kanban-cols] GET erro", e));
  }, []);

  // Modal Confirm Delete
  const [showConfirmDelete, setShowConfirmDelete] = useState(false);
  const [leadToDelete, setLeadToDelete] = useState<Lead | null>(null);
  const [deletingLead, setDeletingLead] = useState(false);

  // Seleção em massa
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [selectAllAcrossPages, setSelectAllAcrossPages] = useState(false);
  const [showConfirmBulkDelete, setShowConfirmBulkDelete] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  const allVisibleSelected = leads.length > 0 && leads.every((l) => selectedIds.has(l.id));
  const someVisibleSelected = leads.some((l) => selectedIds.has(l.id));
  const selectedCount = selectAllAcrossPages ? total : selectedIds.size;

  useEffect(() => {
    if (selectAllRef.current) {
      const isIndeterminate =
        !selectAllAcrossPages && someVisibleSelected && !allVisibleSelected;
      selectAllRef.current.indeterminate = isIndeterminate;
    }
  }, [someVisibleSelected, allVisibleSelected, selectAllAcrossPages]);

  const toggleSelectOne = useCallback((id: number) => {
    setSelectAllAcrossPages(false);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleSelectAllVisible = useCallback(() => {
    setSelectAllAcrossPages(false);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const everyOn = leads.length > 0 && leads.every((l) => next.has(l.id));
      if (everyOn) {
        leads.forEach((l) => next.delete(l.id));
      } else {
        leads.forEach((l) => next.add(l.id));
      }
      return next;
    });
  }, [leads]);

  const selectEveryMatching = useCallback(() => {
    setSelectAllAcrossPages(true);
  }, []);

  const clearSelection = useCallback(() => {
    setSelectAllAcrossPages(false);
    setSelectedIds(new Set());
  }, []);

  // Limpa seleção ao trocar filtros/página/modo para evitar IDs fantasmas
  useEffect(() => {
    setSelectedIds(new Set());
    setSelectAllAcrossPages(false);
  }, [page, search, categoryFilter, clientId, viewMode, disparoFilter, signalFilter, serviceFilter]);



  const fetchLeads = useCallback(async () => {
    if (!clientId) return;
    const currentFetchId = ++fetchGenerationRef.current;
    setLoading(true);
    try {
      const params = new URLSearchParams({
        view: viewMode,
        page: String(page),
        pageSize: String(PAGE_SIZE),
        category: categoryFilter,
        disparo: disparoFilter,
      });
      if (signalFilter !== "all") params.set("signal", signalFilter);
      if (serviceFilter !== "all") params.set("service", serviceFilter);
      if (search) params.set("search", search);

      const res = await fetch(`/api/leads?${params.toString()}`);
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody?.error || "Erro ao carregar leads");
      }

      const payload = await res.json();
      if (currentFetchId !== fetchGenerationRef.current) return;

      const sentJids = Array.isArray(payload.sentJids) ? (payload.sentJids as string[]) : null;
      if (sentJids) {
        setDisparoJids(new Set(sentJids));
      }

      const data = (Array.isArray(payload.leads) ? payload.leads : []) as Lead[];
      const count = typeof payload.totalCount === "number" ? payload.totalCount : 0;
      const fetchedList = [...data];

      // Garante remoteJid normalizado para todos os leads (inclusive os extraídos sem conversa prévia)
      fetchedList.forEach((l) => {
        l.remoteJid = l.remoteJid || getPhotoJid(l.telefone) || "";
      });

      // Hidratação das fotos em cache (chunks de até 200 JIDs, sem chamadas ao provedor na visualização)
      if (fetchedList.length > 0) {
        const jids = Array.from(new Set(fetchedList.map((l) => getPhotoJid(l.remoteJid) ?? getPhotoJid(l.telefone)).filter((jid): jid is string => !!jid)));
        if (jids.length > 0) {
          const CHUNK_SIZE = 200;
          const chunks: string[][] = [];
          for (let i = 0; i < jids.length; i += CHUNK_SIZE) {
            chunks.push(jids.slice(i, i + CHUNK_SIZE));
          }
          try {
            const avatarResponses = await Promise.all(
              chunks.map((chunk) =>
                fetch("/api/contacts/avatars", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ jids: chunk, cachedOnly: true }),
                })
                  .then((r) => (r.ok ? r.json() : null))
                  .catch(() => null)
              )
            );

            if (currentFetchId === fetchGenerationRef.current) {
              const cachedMap: Record<string, string | null> = {};
              for (const res of avatarResponses) {
                if (res?.avatars) {
                  Object.assign(cachedMap, res.avatars);
                }
              }

              fetchedList.forEach((l) => {
                const jid = getPhotoJid(l.remoteJid) ?? getPhotoJid(l.telefone);
                if (jid && cachedMap[jid]) l.profilePicUrl = cachedMap[jid];
              });
            }
          } catch {
            // Ignora falhas de avatar para não prejudicar listagem
          }
        }
      }

      if (currentFetchId !== fetchGenerationRef.current) return;
      setLeads(fetchedList);
      setTotal(count || 0);

      // Extract unique categories for filter
      if (data) {
          const uniqueCats = Array.from(new Set(data.map(l => l.ramo_negocio).filter(Boolean))) as string[];
          setCategories(prev => Array.from(new Set([...prev, ...uniqueCats])));
      }
    } catch (err) {
      if (currentFetchId === fetchGenerationRef.current) {
        console.error("Erro ao carregar leads:", err);
      }
    } finally {
      if (currentFetchId === fetchGenerationRef.current) {
        setLoading(false);
      }
    }
  }, [page, search, viewMode, categoryFilter, clientId, disparoFilter, signalFilter, serviceFilter]);

  useEffect(() => {
    fetchLeads();
  }, [fetchLeads]);

  function formatPhone(jid: string) {
    if (!jid) return "—";
    const num = jid.replace("@s.whatsapp.net", "");
    if (num.length >= 12) {
      return `+${num.slice(0, 2)} (${num.slice(2, 4)}) ${num.slice(4, 9)}-${num.slice(9)}`;
    }
    return num;
  }

  function sanitizeCsvCell(raw: unknown): string {
    const str = raw === null || raw === undefined ? "" : String(raw);
    const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
    return `"${safe.replace(/"/g, '""')}"`;
  }

  async function exportCSV() {
    if (!clientId) return;

    const res = await fetch("/api/leads?view=export");
    if (!res.ok) return;
    const payload = await res.json().catch(() => ({}));
    const data = Array.isArray(payload.leads) ? (payload.leads as Lead[]) : null;
    if (!data) return;

    const headers = [
      "Nome do Negócio",
      "Sócio / Decisor",
      "Canal WhatsApp",
      "Telefone Principal",
      "Telefone Reserva",
      "CNPJ",
      "Porte",
      "E-mail",
      "Categoria",
      "Especialidade",
      "Saúde do Site",
      "Website",
      "Score ICP",
      "Avaliação",
      "Etapa",
      "Endereço",
      "Data Extração",
    ];

    const rows = data.map((l: Lead) => {
      const d = extractFullLeadCrmDossier(l as unknown as Record<string, unknown>);
      return [
        l.nome_negocio || "",
        d.socioDecisor || "",
        d.canalLabel || "",
        l.telefone || formatPhone(l.remoteJid),
        d.telefoneAlternativoFormatted || "",
        d.cnpj || "",
        d.porte || "",
        d.emailValidado || l.email || "",
        l.ramo_negocio || "",
        d.servicoPrincipal || "",
        d.siteStatusLabel || (l.website ? "Com site" : "Sem site"),
        l.website || d.discoveredRealWebsite || "",
        d.qualificationScore ?? "",
        l.rating || "",
        statusLabel(l.status),
        l.endereco || "",
        new Date(l.created_at).toLocaleDateString("pt-BR"),
      ];
    });

    const csvBody = [headers, ...rows]
      .map((row) => row.map(sanitizeCsvCell).join(","))
      .join("\r\n");
    const blob = new Blob(["\uFEFF" + csvBody], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `crm_leads_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const handleDeleteLead = async (mode: "lead_only" | "all") => {
      if (!leadToDelete || deletingLead) return;
      setDeletingLead(true);
      try {
          const res = await fetch(
            `/api/leads/delete?id=${leadToDelete.id}&mode=${mode}&remoteJid=${encodeURIComponent(leadToDelete.remoteJid || "")}`,
            { method: "DELETE" },
          );
          const data = (await res.json().catch(() => null)) as { ok?: boolean; success?: boolean; error?: string } | null;
          if (!res.ok || data?.ok === false || data?.success === false) {
            throw new Error(data?.error || "Não foi possível excluir o cliente.");
          }
          setLeads(prev => prev.filter(l => l.id !== leadToDelete.id));
          setTotal(prev => Math.max(0, prev - 1));
          setSelectedIds(prev => {
            const next = new Set(prev);
            next.delete(leadToDelete.id);
            return next;
          });
          setShowConfirmDelete(false);
          setLeadToDelete(null);
          setSelectedLead(null);
          toast.success("Cliente excluído com sucesso!");
      } catch (err: unknown) {
          console.error("Erro ao deletar", err);
          toast.error(err instanceof Error ? err.message : "Erro ao excluir cliente.");
      } finally {
          setDeletingLead(false);
      }
  };

  const handleBulkDelete = async (mode: "lead_only" | "all") => {
      if ((!selectAllAcrossPages && selectedIds.size === 0) || bulkDeleting) return;
      setBulkDeleting(true);
      try {
          const params = new URLSearchParams();
          params.set("mode", mode);

          if (selectAllAcrossPages) {
              params.set("allMatching", "1");
              if (search) params.set("search", search);
              if (categoryFilter && categoryFilter !== "all") {
                  params.set("category", categoryFilter);
              }
          } else {
              const ids = Array.from(selectedIds);
              const jids = leads
                  .filter((l) => selectedIds.has(l.id) && l.remoteJid)
                  .map((l) => l.remoteJid);
              params.set("ids", ids.join(","));
              if (mode === "all" && jids.length > 0) {
                  params.set("remoteJids", jids.join(","));
              }
          }

          const res = await fetch(`/api/leads/delete?${params.toString()}`, { method: "DELETE" });
          const data = (await res.json().catch(() => null)) as { ok?: boolean; success?: boolean; error?: string } | null;
          if (!res.ok || data?.ok === false || data?.success === false) {
            throw new Error(data?.error || "Não foi possível excluir os clientes selecionados.");
          }

          setSelectedIds(new Set());
          setSelectAllAcrossPages(false);
          setShowConfirmBulkDelete(false);
          setPage(0);
          fetchLeads();
          toast.success("Clientes excluídos com sucesso!");
      } catch (err: unknown) {
          console.error("Erro ao deletar em massa", err);
          toast.error(err instanceof Error ? err.message : "Erro ao excluir clientes selecionados.");
      } finally {
          setBulkDeleting(false);
      }
  };
  const totalPages = Math.ceil(total / PAGE_SIZE);
  const hasFilters = search !== "" || categoryFilter !== "all" || disparoFilter !== "all" || signalFilter !== "all" || serviceFilter !== "all";
  const clearFilters = () => {
    setSearch("");
    setCategoryFilter("all");
    setDisparoFilter("all");
    setSignalFilter("all");
    setServiceFilter("all");
    setPage(0);
  };
  const statusLabel = (status: string | null | undefined): string => {
    const key = status || "novo";
    const label = columns.find((column) => column.id === key)?.label || KANBAN_COLUMNS.find((column) => column.id === key)?.label || key.replace(/_/g, " ");
    return label.replace(/\s*✅/g, "");
  };

  const handleKanbanLeadsUpdated = useCallback((updatedLeads: Lead[]) => {
    setLeads(updatedLeads);
  }, []);

  return (
    <div className={cn(styles.crm, "flex h-[100dvh] min-w-0 flex-col overflow-hidden")}>
      <Header />
      <div className={cn(styles.content, "flex-1 min-h-0 overflow-y-auto")}>
        <div className={styles.heading}>
          <div>
            <h2>Clientes</h2>
            <p>Seus contatos, suas oportunidades e o próximo passo.</p>
          </div>
          <Button onClick={() => setAddLeadOpen(true)} className={styles.primaryAction}>
            <UserPlus className="size-4" /> Adicionar Cliente
          </Button>
        </div>
        {/* Toolbar */}
        <section className={styles.toolbar} aria-label="Filtros e visualização dos clientes">
          <div className={styles.searchRow}>
              <div className={styles.search}>
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
                <Input
                  type="search"
                  aria-label="Buscar clientes"
                  placeholder="Buscar nome, sócio, CNPJ ou telefone"
                  value={search}
                  onChange={(e) => { setSearch(e.target.value); setPage(0); }}
                  className={styles.searchInput}
                />
              </div>
              
              <Select value={categoryFilter} onValueChange={(val) => { setCategoryFilter(val as string || "all"); setPage(0); }}>
                  <SelectTrigger className={styles.categoryFilter} aria-label="Filtrar por categoria">
                      <Filter className="size-4 text-muted-foreground" />
                      <SelectValue>{categoryFilter === "all" ? "Todas as categorias" : categoryFilter}</SelectValue>
                  </SelectTrigger>
                  <SelectContent className="border-[#3b483e] bg-[#181d19] text-[#edf2ee]">
                      <SelectItem value="all">Todas as Categorias</SelectItem>
                      {categories.map(c => (
                          <SelectItem key={c} value={c}>{c}</SelectItem>
                      ))}
                  </SelectContent>
              </Select>

              <Select value={signalFilter} onValueChange={(val) => { setSignalFilter((val as SignalFilterValue) || "all"); setPage(0); }}>
                  <SelectTrigger className={styles.signalFilter} aria-label="Filtrar por sinais comerciais">
                      <ShieldCheck className="size-4 text-muted-foreground" />
                      <SelectValue>{SIGNAL_FILTER_LABELS[signalFilter]}</SelectValue>
                  </SelectTrigger>
                  <SelectContent className="border-[#3b483e] bg-[#181d19] text-[#edf2ee]">
                      <SelectItem value="all">Todos os sinais</SelectItem>
                      <SelectItem value="partner_direct">WhatsApp do sócio</SelectItem>
                      <SelectItem value="site_opportunity">Sem site / site falho</SelectItem>
                      <SelectItem value="paid_traffic">Com tráfego pago</SelectItem>
                      <SelectItem value="high_icp">Score ICP 70+</SelectItem>
                  </SelectContent>
              </Select>

              <Select value={serviceFilter} onValueChange={(val) => { setServiceFilter((val as ServiceFilterValue) || "all"); setPage(0); }}>
                  <SelectTrigger className={styles.signalFilter} aria-label="Filtrar por serviço de interesse">
                      <Tag className="size-4 text-muted-foreground" aria-hidden="true" />
                      <SelectValue>{SERVICE_FILTER_LABELS[serviceFilter]}</SelectValue>
                  </SelectTrigger>
                  <SelectContent className="border-[#3b483e] bg-[#181d19] text-[#edf2ee]">
                      <SelectItem value="all">Todos os serviços</SelectItem>
                      {CRM_SERVICE_TAG_OPTIONS.map((opt) => (
                          <SelectItem key={opt.key} value={opt.key}>{opt.label}</SelectItem>
                      ))}
                  </SelectContent>
              </Select>
              {hasFilters && (
                <Button variant="ghost" onClick={clearFilters} className={styles.clearFilters}>
                  <X className="size-3.5" /> Limpar filtros
                </Button>
              )}
          </div>

          <div className={styles.viewRow}>
            <div className={styles.segmented} role="group" aria-label="Visualização dos clientes">
                <Button 
                    variant={viewMode === "list" ? "secondary" : "ghost"} 
                    size="sm" 
                    className={styles.viewButton}
                    aria-pressed={viewMode === "list"}
                    onClick={() => setViewMode("list")}
                >
                    <List className="w-3.5 h-3.5" /> Lista
                </Button>
                <Button 
                    variant={viewMode === "kanban" ? "secondary" : "ghost"} 
                    size="sm" 
                    className={styles.viewButton}
                    aria-pressed={viewMode === "kanban"}
                    onClick={() => setViewMode("kanban")}
                >
                    <LayoutGrid className="w-3.5 h-3.5" /> Kanban
                </Button>
            </div>
            
            {/* Disparo Status Segmented Control */}
            {viewMode === "list" && (
            <div className={styles.disparoFilters} role="group" aria-label="Filtrar por disparo">
                <Button 
                    variant="ghost" 
                    size="sm" 
                    className={styles.filterButton}
                    aria-pressed={disparoFilter === "all"}
                    onClick={() => { setDisparoFilter("all"); setPage(0); }}
                >
                    Todos
                </Button>
                <Button 
                    variant="ghost" 
                    size="sm" 
                    className={styles.filterButton}
                    aria-pressed={disparoFilter === "pending"}
                    onClick={() => { setDisparoFilter("pending"); setPage(0); }}
                >
                    <Send className="w-3 h-3" /> Pendentes
                </Button>
                <Button 
                    variant="ghost" 
                    size="sm" 
                    className={styles.filterButton}
                    aria-pressed={disparoFilter === "sent"}
                    onClick={() => { setDisparoFilter("sent"); setPage(0); }}
                >
                    <CheckCircle2 className="w-3 h-3" /> Disparados
                </Button>
            </div>
            )}
            
            <span className={styles.total}>{loading ? "Carregando..." : `${total.toLocaleString("pt-BR")} ${total === 1 ? "contato" : "contatos"}`}</span>

            <div className={styles.maintenance}>
            <Button
              variant="outline"
              size="sm"
              onClick={handleSyncPhotos}
              disabled={syncProgress?.inFlight}
              className={styles.secondaryAction}
              title="Sincronizar fotos de todos os leads cadastrados (independente de filtros)"
              aria-label="Sincronizar fotos de todos os leads"
            >
              {syncProgress?.inFlight ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
              ) : (
                <RotateCw className="w-3.5 h-3.5 text-emerald-400" />
              )}
              <span>{syncProgress?.inFlight ? "Sincronizando..." : "Sincronizar fotos"}</span>
            </Button>
            
            <Button variant="outline" size="sm" onClick={exportCSV} className={styles.secondaryAction} aria-label="Exportar clientes para CSV">
              <Download className="size-3.5" /> Exportar
            </Button>
            </div>
          </div>
        </section>

        {syncProgress && (
          <div
            role="status"
            aria-live="polite"
            className="flex flex-wrap items-center justify-between gap-3 p-3 px-4 rounded-2xl border border-emerald-500/30 bg-emerald-950/20 text-xs text-emerald-200 animate-in fade-in slide-in-from-top-1"
          >
            <div className="flex items-center gap-2">
              {syncProgress.inFlight ? (
                <Loader2 className="w-4 h-4 animate-spin text-emerald-400 shrink-0" />
              ) : syncProgress.error ? (
                <X className="w-4 h-4 text-red-400 shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              )}
              <span className="font-medium">
                {syncProgress.inFlight
                  ? syncProgress.total === 0 && syncProgress.processed === 0
                    ? "Preparando sincronização de todos os leads…"
                    : `Sincronizando todos os leads (${syncProgress.processed}/${syncProgress.total}): ${syncProgress.updated} atualizadas, ${syncProgress.noPhoto} sem foto, ${syncProgress.skipped} ignoradas${syncProgress.failed > 0 ? `, ${syncProgress.failed} falhas` : ""}`
                  : syncProgress.cancelled
                  ? `Sincronização interrompida: ${syncProgress.updated} atualizadas (${syncProgress.processed}/${syncProgress.total || syncProgress.processed} processados)`
                  : syncProgress.error
                  ? `Erro na sincronização: ${syncProgress.error} (${syncProgress.updated} fotos atualizadas antes da falha)`
                  : `Sincronização concluída${syncProgress.failed ? " com avisos" : ""}: ${syncProgress.updated} fotos atualizadas, ${syncProgress.noPhoto} sem foto disponibilizada pelo WhatsApp, ${syncProgress.skipped} ignoradas, ${syncProgress.failed} falhas (${syncProgress.processed} leads processados).`}
              </span>
            </div>

            <div className="flex items-center gap-2">
              {syncProgress.inFlight && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-3 text-xs text-zinc-300 hover:text-white hover:bg-white/10"
                  onClick={handleCancelSync}
                  disabled={syncProgress.cancelled}
                >
                  {syncProgress.cancelled ? "Interrompendo..." : "Cancelar"}
                </Button>
              )}
              {!syncProgress.inFlight && (
                <button
                  type="button"
                  onClick={() => setSyncProgress(null)}
                  className="text-zinc-400 hover:text-zinc-200 p-1"
                  aria-label="Fechar status de sincronização"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        )}

        <AddLeadDialog
          open={addLeadOpen}
          onOpenChange={setAddLeadOpen}
          onCreated={() => { if (page === 0) void fetchLeads(); else setPage(0); }}
        />

        {viewMode === "list" && selectedCount > 0 && (
          <div className="flex flex-col gap-2 glass-card p-3 px-5 rounded-2xl border-primary/30 bg-primary/10 animate-in fade-in slide-in-from-top-1">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <CheckSquare className="w-4 h-4 text-primary" />
                <span className="text-sm font-bold text-white">
                  {selectAllAcrossPages
                    ? `Todos os ${total.toLocaleString("pt-BR")} leads dos filtros atuais selecionados`
                    : `${selectedCount} ${selectedCount === 1 ? "lead selecionado" : "leads selecionados"}`}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-muted-foreground hover:text-white"
                  onClick={clearSelection}
                >
                  <X className="w-3 h-3 mr-1" /> Limpar
                </Button>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="destructive"
                  size="sm"
                  className="h-8 gap-2 bg-red-600 hover:bg-red-700"
                  onClick={() => setShowConfirmBulkDelete(true)}
                  disabled={bulkDeleting}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Excluir selecionados
                </Button>
              </div>
            </div>

            {!selectAllAcrossPages && allVisibleSelected && total > leads.length && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-300 pl-7">
                <span>
                  Apenas os {leads.length} leads desta página estão selecionados.
                </span>
                <button
                  type="button"
                  onClick={selectEveryMatching}
                  className="font-bold text-primary hover:text-primary/80 underline underline-offset-2"
                >
                  Selecionar todos os {total.toLocaleString("pt-BR")} leads dos filtros atuais
                </button>
              </div>
            )}
          </div>
        )}

        {viewMode === "list" ? (
          <Card className={styles.listPanel}>
            <CardContent className="p-0">
              <div className={styles.listHeading}>
                <div><h3>Seus contatos</h3><p>Selecione um cliente para abrir a ficha completa.</p></div>
                <span className={styles.resultCount}>{loading ? "Atualizando" : `${leads.length} nesta página`}</span>
              </div>
              {/* Desktop Table */}
              <div className={styles.desktopTable} aria-busy={loading}>
                <Table className={styles.table} aria-label="Clientes cadastrados">
                  <TableHeader>
                    <TableRow className="border-white/10 hover:bg-transparent bg-white/5">
                      <TableHead className="w-[44px] py-5 pl-6 pr-0">
                        <input
                          ref={selectAllRef}
                          type="checkbox"
                          aria-label="Selecionar todos os leads desta página"
                          className="h-4 w-4 rounded border-white/20 bg-white/5 accent-primary cursor-pointer"
                          checked={selectAllAcrossPages || allVisibleSelected}
                          onChange={toggleSelectAllVisible}
                          disabled={loading || leads.length === 0}
                        />
                      </TableHead>
                      <TableHead className="text-[10px] uppercase font-black tracking-wider text-muted-foreground py-5">Cliente / Etapa</TableHead>
                      <TableHead className="text-[10px] uppercase font-black tracking-wider text-muted-foreground py-5">Contato</TableHead>
                      <TableHead className="text-[10px] uppercase font-black tracking-wider text-muted-foreground py-5">Categoria</TableHead>
                      <TableHead className="text-[10px] uppercase font-black tracking-wider text-muted-foreground py-5">Reputação</TableHead>
                      <TableHead className={cn(styles.dateColumn, "text-muted-foreground")}>Cadastro</TableHead>
                      <TableHead className="text-[10px] uppercase font-black tracking-wider text-muted-foreground py-5 text-right pr-6">Ações</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="divide-y divide-white/5">
                    {loading ? (
                      [...Array(8)].map((_, i) => (
                        <TableRow key={i} className="border-none">
                          <TableCell className="pl-6 pr-0"><div className="skeleton w-4 h-4 rounded" /></TableCell>
                          <TableCell><div className="skeleton w-48 h-5 rounded-md" /></TableCell>
                          <TableCell><div className="skeleton w-32 h-5 rounded-md" /></TableCell>
                          <TableCell><div className="skeleton w-28 h-5 rounded-md" /></TableCell>
                          <TableCell><div className="skeleton w-20 h-5 rounded-md" /></TableCell>
                          <TableCell><div className="skeleton w-20 h-5 rounded-md" /></TableCell>
                          <TableCell className="pr-6"><div className="skeleton w-10 h-8 ml-auto rounded-md" /></TableCell>
                        </TableRow>
                      ))
                    ) : leads.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={7} className="text-center py-32 text-muted-foreground">
                          <div className={styles.empty}>
                            <Search className="size-8" />
                            <h3>{hasFilters ? "Nenhum cliente encontrado" : "Sua carteira começa aqui"}</h3>
                            <p>{hasFilters ? "Tente outro nome, telefone ou categoria." : "Adicione um cliente para acompanhar suas oportunidades."}</p>
                            <Button variant="outline" onClick={hasFilters ? clearFilters : () => setAddLeadOpen(true)}>{hasFilters ? "Remover filtros" : "Adicionar primeiro cliente"}</Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ) : (
                      leads.map((lead) => (
                        <TableRow
                          key={lead.id}
                          className={cn(
                            "border-none cursor-pointer hover:bg-white/[0.02] transition-colors group",
                            (selectAllAcrossPages || selectedIds.has(lead.id)) && "bg-primary/5 hover:bg-primary/10"
                          )}
                          onClick={() => setSelectedLead(lead)}
                        >
                          <TableCell className="pl-6 pr-0 py-4" onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                aria-label={`Selecionar ${lead.nome_negocio || "lead"}`}
                                className="h-4 w-4 rounded border-white/20 bg-white/5 accent-primary cursor-pointer"
                                checked={selectAllAcrossPages || selectedIds.has(lead.id)}
                                onChange={() => toggleSelectOne(lead.id)}
                                onClick={(e) => e.stopPropagation()}
                              />
                          </TableCell>
                          <TableCell className="py-4">
                              <div className="flex items-center gap-3">
                                <LeadAvatar
                                  url={lead.profilePicUrl}
                                  name={lead.nome_negocio}
                                  className="w-8 h-8 rounded-lg bg-zinc-800 border border-zinc-700 text-xs font-bold text-zinc-300"
                                  fallbackClassName="text-xs font-bold bg-zinc-800 text-zinc-300"
                                />
                                <div className="min-w-0">
                                  <div className={styles.identity}>
                                    <button type="button" className={styles.clientName} aria-label={`Abrir ficha de ${lead.nome_negocio || "cliente"}`} title={lead.nome_negocio} onClick={(event) => { event.stopPropagation(); setSelectedLead(lead); }}>{lead.nome_negocio || "Sem nome"}</button>
                                    {(lead.primeiro_contato_source === "disparo" || disparoJids.has(lead.remoteJid)) && (
                                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-cyan-500/15 text-cyan-300 text-[9px] font-bold border border-cyan-500/25 whitespace-nowrap" title={lead.primeiro_contato_at ? `Disparado em ${new Date(lead.primeiro_contato_at).toLocaleDateString("pt-BR")}` : "Lead já recebeu disparo"}>
                                        <Send className="w-2.5 h-2.5" /> Disparado
                                      </span>
                                    )}
                                  </div>
                                  <div className={styles.stage} data-status={lead.status || "novo"}>{statusLabel(lead.status)}</div>
                                  {renderDiscreteLeadPills(lead.crm_summary)}
                                  {renderServiceAndReferralPills(lead)}
                                </div>
                              </div>
                          </TableCell>
                          <TableCell className="py-4">
                              <div className={styles.phone}>
                                  <Phone className="w-3 h-3" />
                                  {lead.telefone || formatPhone(lead.remoteJid)}
                              </div>
                          </TableCell>
                          <TableCell className="py-4">
                            <span className={styles.category}>
                                {lead.ramo_negocio || "Sem categoria"}
                            </span>
                          </TableCell>
                          <TableCell className="py-4">
                              <div className="flex items-center gap-1.5">
                                  {lead.rating ? (
                                      <>
                                          <Star className="w-3 h-3 text-amber-400 fill-amber-400" />
                                          <span className="text-xs font-bold text-white/90">{lead.rating}</span>
                                      </>
                                  ) : <span className="text-muted-foreground text-xs">—</span>}
                              </div>
                          </TableCell>
                          <TableCell className={cn(styles.dateColumn, "text-xs text-muted-foreground tabular-nums")}>
                            {new Date(lead.created_at).toLocaleDateString("pt-BR")}
                          </TableCell>
                          <TableCell className="text-right py-4 pr-6">
                              <div className={styles.rowActions}>
                                  <Button size="icon" variant="ghost" className={styles.rowAction} aria-label={`Ver detalhes de ${lead.nome_negocio || "cliente"}`} onClick={(e) => { e.stopPropagation(); setSelectedLead(lead); }} title="Abrir ficha">
                                      <ExternalLink className="w-3.5 h-3.5 text-blue-400" />
                                  </Button>
                                  <Button size="icon" variant="ghost" className={styles.rowAction} aria-label={`Ver ${lead.nome_negocio || "cliente"} no Maps`} onClick={(e) => { e.stopPropagation(); window.open(mapsUrlFor(lead), "_blank", "noopener,noreferrer"); }} title="Ver no Maps">
                                      <MapPin className="w-3.5 h-3.5 text-rose-400" />
                                  </Button>
                                  <Button
                                    size="icon"
                                    variant="ghost"
                                    className={styles.rowAction}
                                    disabled={downloadingKitIds.has(lead.id)}
                                    aria-label={`Baixar kit site de ${lead.nome_negocio || "cliente"}`}
                                    title="Baixar fotos + TXT completo do Maps para site"
                                    onClick={async (e) => {
                                      e.stopPropagation();
                                      setDownloadingKitIds((prev) => new Set(prev).add(lead.id));
                                      try {
                                        await downloadLeadMapsKit({ id: lead.id, nome_negocio: lead.nome_negocio });
                                      } finally {
                                        setDownloadingKitIds((prev) => {
                                          const next = new Set(prev);
                                          next.delete(lead.id);
                                          return next;
                                        });
                                      }
                                    }}
                                  >
                                    {downloadingKitIds.has(lead.id) ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                                    ) : (
                                      <Download className="w-3.5 h-3.5 text-amber-400" />
                                    )}
                                  </Button>
                                  <Button size="icon" variant="ghost" className={cn(styles.rowAction, styles.deleteAction)} aria-label={`Excluir ${lead.nome_negocio || "cliente"}`} title="Excluir cliente" onClick={(e) => {
                                      e.stopPropagation();
                                      setLeadToDelete(lead);
                                      setShowConfirmDelete(true);
                                  }}>
                                      <Trash2 className="w-3.5 h-3.5 text-red-400" />
                                  </Button>
                              </div>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* Mobile Card List */}
              <div className={styles.mobileList} aria-busy={loading}>
                {loading ? (
                  [...Array(6)].map((_, i) => <div key={i} className="h-20 animate-pulse bg-white/5" />)
                ) : leads.length === 0 ? (
                  <div className={styles.empty}>
                    <Search className="size-8" />
                    <h3>{hasFilters ? "Nenhum cliente encontrado" : "Sua carteira começa aqui"}</h3>
                    <p>{hasFilters ? "Tente outro nome, telefone ou categoria." : "Adicione seu primeiro cliente para começar."}</p>
                    <Button variant="outline" onClick={hasFilters ? clearFilters : () => setAddLeadOpen(true)}>{hasFilters ? "Remover filtros" : "Adicionar primeiro cliente"}</Button>
                  </div>
                ) : (
                  leads.map((lead) => (
                    <button
                      key={lead.id}
                      type="button"
                      aria-label={`Abrir ficha de ${lead.nome_negocio || "cliente"}`}
                      onClick={() => setSelectedLead(lead)}
                      className={styles.mobileContact}
                    >
                      <LeadAvatar
                        url={lead.profilePicUrl}
                        name={lead.nome_negocio}
                        className="w-10 h-10 rounded-xl bg-zinc-800 border border-zinc-700 text-sm font-black text-primary"
                        fallbackClassName="text-sm font-black bg-zinc-800 text-primary"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <p className="font-bold text-sm truncate">{lead.nome_negocio || "—"}</p>
                          {(lead.primeiro_contato_source === "disparo" || disparoJids.has(lead.remoteJid)) && (
                            <Send className="w-3 h-3 text-cyan-400 shrink-0" />
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 mt-1">
                          <span className="text-xs text-muted-foreground">{lead.ramo_negocio || "Sem categoria"}</span>
                          {lead.rating && (
                            <span className="flex items-center gap-0.5 text-[10px] text-amber-400">
                              <Star className="w-2.5 h-2.5 fill-amber-400" />{lead.rating}
                            </span>
                          )}
                        </div>
                        <div className={styles.mobilePhone}><Phone className="size-3" />{lead.telefone || formatPhone(lead.remoteJid)}</div>
                        <div className={styles.stage} data-status={lead.status || "novo"}>{statusLabel(lead.status)}</div>
                        {renderDiscreteLeadPills(lead.crm_summary)}
                        {renderServiceAndReferralPills(lead)}
                      </div>
                      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                    </button>
                  ))
                )}
              </div>

              {totalPages > 1 && (
                <div className={styles.pagination} aria-label="Paginação dos clientes">
                  <span className="text-xs text-muted-foreground tabular-nums">
                    Página {page + 1} de {totalPages}
                  </span>
                  <div className="flex gap-2">
                    <Button variant="outline" size="sm" className="h-8 px-3 text-xs bg-white/5 border-white/10" disabled={page === 0} onClick={() => setPage(page - 1)}>
                      <ChevronLeft className="w-4 h-4 mr-1" /> Anterior
                    </Button>
                    <Button variant="outline" size="sm" className="h-8 px-3 text-xs bg-white/5 border-white/10" disabled={page >= totalPages - 1} onClick={() => setPage(page + 1)}>
                      Próximo <ChevronRight className="w-4 h-4 ml-1" />
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-3">
            {total > leads.length && (
              <div
                role="status"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-200"
              >
                <span>
                  Exibindo os <strong>{leads.length.toLocaleString("pt-BR")}</strong> cards atualizados mais recentemente de{" "}
                  <strong>{total.toLocaleString("pt-BR")}</strong> leads neste funil. Use a busca, filtros ou a aba Lista para localizar registros mais antigos.
                </span>
              </div>
            )}
            <div
              aria-label="Totalizadores em reais por coluna do Kanban"
              className="flex items-center gap-2 overflow-x-auto pb-1"
            >
              {columns.map((col) => {
                const colLeads = leads.filter((l) => (l.status || "novo") === col.id);
                const colTotal = colLeads.reduce((acc, l) => acc + getLeadProposalValue(l), 0);
                return (
                  <div
                    key={col.id}
                    className="flex shrink-0 items-center gap-2 rounded-xl border border-border/70 bg-card/80 px-3 py-2 text-xs"
                  >
                    <span
                      className="h-2 w-2 rounded-full shrink-0"
                      style={{ backgroundColor: col.color.startsWith("#") ? col.color : "#3b82f6" }}
                    />
                    <span className="font-medium text-foreground truncate max-w-[140px]">{col.label}</span>
                    <span className="font-semibold tabular-nums text-emerald-400">
                      {formatBrlCurrency(colTotal)}
                    </span>
                  </div>
                );
              })}
            </div>
            <KanbanBoard
              leads={leads}
              columns={columns}
              onLeadClick={setSelectedLead}
              formatPhone={formatPhone}
              onLeadsUpdated={handleKanbanLeadsUpdated}
              onColumnsChange={(cols) => setColumns(cols.map((c) => ({ id: c.id, uuid: c.uuid, label: c.label, color: c.color, isTerminal: !!c.isTerminal })))}
            />
          </div>
        )}
      </div>

      {/* Modal Confirm Bulk Delete */}
      <Dialog open={showConfirmBulkDelete} onOpenChange={(open) => !bulkDeleting && setShowConfirmBulkDelete(open)}>
          <DialogContent className="glass-card max-w-md w-[95vw] p-4 sm:p-6 border-red-500/30 bg-red-950/10">
              <div className="flex flex-col items-center text-center space-y-4">
                  <div className="w-16 h-16 rounded-full bg-red-500/20 flex items-center justify-center">
                      <Trash2 className="w-8 h-8 text-red-500" />
                  </div>
                  <DialogTitle className="text-xl font-black text-white">Excluir {selectedCount} {selectedCount === 1 ? "lead" : "leads"}?</DialogTitle>
                  <p className="text-sm text-neutral-300">
                      Esta ação é irreversível. Escolha o quão profunda será a exclusão dos <strong className="text-white">{selectedCount}</strong> leads selecionados.
                  </p>

                  <div className="w-full flex flex-col sm:flex-row justify-between gap-2 sm:gap-3 mt-4 pt-4 border-t border-white/10">
                      <Button variant="ghost" className="flex-1" onClick={() => setShowConfirmBulkDelete(false)} disabled={bulkDeleting}>Cancelar</Button>
                      <Button
                          variant="outline"
                          className="flex-1 border-white/20 hover:bg-red-500/20 text-red-400 hover:text-red-300"
                          onClick={() => handleBulkDelete("lead_only")}
                          disabled={bulkDeleting}
                      >
                          {bulkDeleting ? "Excluindo..." : "Apenas Leads"}
                      </Button>
                      <Button
                          variant="destructive"
                          className="flex-1 bg-red-600 hover:bg-red-700"
                          onClick={() => handleBulkDelete("all")}
                          disabled={bulkDeleting}
                      >
                          {bulkDeleting ? "Excluindo..." : "Leads + Chats"}
                      </Button>
                  </div>
              </div>
          </DialogContent>
      </Dialog>

      {/* Modal Confirm Delete */}
      <Dialog open={showConfirmDelete} onOpenChange={(open) => !deletingLead && setShowConfirmDelete(open)}>
          <DialogContent className="glass-card max-w-md w-[95vw] p-4 sm:p-6 border-red-500/30 bg-red-950/10">
              <div className="flex flex-col items-center text-center space-y-4">
                  <div className="w-16 h-16 rounded-full bg-red-500/20 flex items-center justify-center">
                      <Trash2 className="w-8 h-8 text-red-500" />
                  </div>
                  <DialogTitle className="text-xl font-semibold text-white">Excluir cliente?</DialogTitle>
                  <p className="text-sm text-neutral-300">
                      Você está prestes a excluir <strong className="text-white">&quot;{leadToDelete?.nome_negocio || "este lead"}&quot;</strong>.
                      <br/>Escolha abaixo o quão profunda será esta exclusão.
                  </p>
                  
                  <div className="w-full flex flex-col sm:flex-row justify-between gap-2 sm:gap-3 mt-4 pt-4 border-t border-white/10">
                      <Button variant="ghost" className="flex-1" onClick={() => setShowConfirmDelete(false)} disabled={deletingLead}>Cancelar</Button>
                      <Button variant="outline" className="flex-1 border-white/20 hover:bg-red-500/20 text-red-400 hover:text-red-300" onClick={() => handleDeleteLead("lead_only")} disabled={deletingLead}>
                          {deletingLead ? "Excluindo..." : "Apenas Lead"}
                      </Button>
                      <Button variant="destructive" className="flex-1 bg-red-600 hover:bg-red-700" onClick={() => handleDeleteLead("all")} disabled={deletingLead}>
                          {deletingLead ? "Excluindo..." : "Lead + Chats"}
                      </Button>
                  </div>
              </div>
          </DialogContent>
      </Dialog>

      {/* Ficha CRM do Lead (Drawer Lateral) */}
      <LeadDrawer
        lead={selectedLead as any}
        open={!!selectedLead && !showConfirmDelete}
        onOpenChange={(open) => {
          if (!open) setSelectedLead(null);
        }}
        onLeadUpdated={(updated) => {
          setLeads((prev) =>
            prev.map((l) =>
              l.id === Number(updated.id) ? ({ ...l, ...updated, id: l.id } as Lead) : l
            )
          );
          setSelectedLead((prev) =>
            prev?.id === Number(updated.id) ? ({ ...prev, ...updated, id: prev.id } as Lead) : prev
          );
        }}
        onDelete={(l) => {
          setLeadToDelete(l as any);
          setShowConfirmDelete(true);
        }}
        extraContent={
          selectedLead ? (
            <LeadIntelligenceSection
              lead={selectedLead}
              onUpdated={(updated) =>
                setSelectedLead({ ...selectedLead, ...updated })
              }
            />
          ) : null
        }
      />
    </div>
  );
}// =====================================================================
// LeadIntelligenceSection — mostra o briefing IA do lead OU botão pra gerar.
// Reutilizável: mesmo componente vai entrar depois no /disparo e /automacao
// na seleção de leads.
// =====================================================================
function LeadIntelligenceSection({ lead, onUpdated }: { lead: any; onUpdated: (u: any) => void }) {
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!lead) return null;
  const intel = lead.intelligence as any;
  const fetchedAt = lead.intelligence_at;

  const analyze = async (force = false) => {
    setAnalyzing(true);
    setError(null);
    try {
      const r = await fetch("/api/leads/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lead_id: lead.id, force }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha");
      onUpdated({
        intelligence: d.result.intelligence,
        intelligence_at: new Date().toISOString(),
        icp_score: d.result.intelligence.icp_score,
        lead_type: d.result.intelligence.lead_type,
      });
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setAnalyzing(false);
    }
  };

  // Sem briefing ainda → CTA pra gerar.
  if (!intel) {
    return (
      <div className={styles.intelPanel}>
        <h4 className="text-xs font-semibold text-[#edf2ee] mb-1.5 flex items-center gap-2">
          <Bot className="w-3.5 h-3.5 text-[#6ee7b7]" /> Análise estratégica com IA
        </h4>
        <p className="text-xs text-[#a5b1a8] leading-relaxed mb-3">
          Cruza o site, presença no Maps, concorrentes locais e dossiê societário para sugerir ângulo de abordagem e dores prováveis.
        </p>
        <Button onClick={() => analyze(false)} disabled={analyzing} className={cn(styles.intelActionBtn, "gap-2")}>
          {analyzing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Bot className="w-3.5 h-3.5" />}
          {analyzing ? "Analisando..." : "Analisar com IA"}
        </Button>
        {error && <p className="text-xs text-[#fda4af] mt-2">{error}</p>}
      </div>
    );
  }

  const tipoLabel: Record<string, string> = {
    b2b_recurring: "B2B Recorrente",
    b2c_oneshot: "B2C One-shot",
    mixed: "B2B + B2C",
    unknown: "Indefinido",
  };
  const scoreColor =
    intel.icp_score >= 70 ? styles.microMint :
    intel.icp_score >= 45 ? styles.microSky :
                            styles.microAmber;

  return (
    <div className={cn(styles.intelPanel, "space-y-3")}>
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h4 className="text-xs font-semibold text-[#edf2ee] flex items-center gap-2">
          <Bot className="w-3.5 h-3.5 text-[#6ee7b7]" /> Briefing estratégico IA
        </h4>
        <div className="flex items-center gap-1.5">
          <span className={scoreColor}>
            ICP {intel.icp_score}/100
          </span>
          <span className="px-2 py-0.5 rounded text-[10px] font-medium bg-[#111612] border border-[#303a32] text-[#c5d2c8]">
            {tipoLabel[intel.lead_type] || intel.lead_type}
          </span>
        </div>
      </div>

      {intel.dores?.length > 0 && (
        <div>
          <p className="text-[11px] font-medium text-[#a5b1a8] mb-1">Dores prováveis</p>
          <ul className="text-xs text-[#edf2ee] space-y-1 pl-3 list-disc">
            {intel.dores.slice(0, 4).map((d: string, i: number) => <li key={i}>{d}</li>)}
          </ul>
        </div>
      )}

      {intel.abordagem && (
        <div>
          <p className="text-[11px] font-medium text-[#a5b1a8] mb-1">Ângulo recomendado</p>
          <p className="text-xs text-[#d5e0d7] leading-relaxed">{intel.abordagem}</p>
        </div>
      )}

      {intel.decisor && intel.decisor !== "não identificado" && (
        <div className="text-xs text-[#c5d2c8]">
          <span className="font-semibold text-[#edf2ee]">Decisor inferido:</span> {intel.decisor}
        </div>
      )}

      {intel.alerta && (
        <div className="p-2.5 rounded-lg bg-[#292112] border border-[#52411f] text-xs text-[#fcd34d] flex items-start gap-2">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{intel.alerta}</span>
        </div>
      )}

      {intel.briefing_md && (
        <details className="text-xs">
          <summary className="cursor-pointer text-[#6ee7b7] hover:underline font-medium">Ver briefing completo</summary>
          <pre className="mt-2 p-2.5 rounded-lg bg-[#111612] border border-[#303a32] text-[#d5e0d7] whitespace-pre-wrap font-sans leading-relaxed">{intel.briefing_md}</pre>
        </details>
      )}

      {intel.sources && (
        <details className="text-xs">
          <summary className="cursor-pointer text-[#a5b1a8] hover:text-[#edf2ee] font-medium inline-flex items-center gap-1.5">
            <BookOpen className="w-3.5 h-3.5 inline" /> Fontes consultadas pela IA
          </summary>
          <div className="mt-2 space-y-2.5">
            {intel.sources.model_used && (
              <p className="text-[11px] text-[#a5b1a8] font-mono">
                Modelo usado: <strong>{intel.sources.model_used}</strong>
              </p>
            )}
            {intel.sources.site_excerpt && (
              <div className="p-2.5 rounded-lg bg-[#111612] border border-[#303a32]">
                <p className="text-[11px] font-semibold text-[#6ee7b7] mb-1 flex items-center gap-1.5">
                  <Globe className="w-3 h-3" /> Site oficial
                </p>
                {intel.sources.site_url && (
                  <a href={intel.sources.site_url} target="_blank" rel="noreferrer" className="text-[11px] text-[#6ee7b7] underline break-all">{intel.sources.site_url}</a>
                )}
                <p className="text-[11px] text-[#c5d2c8] mt-1 line-clamp-6">&quot;{intel.sources.site_excerpt}&quot;</p>
              </div>
            )}
            {Array.isArray(intel.sources.search_lead) && intel.sources.search_lead.length > 0 && (
              <div className="p-2.5 rounded-lg bg-[#111612] border border-[#303a32]">
                <p className="text-[11px] font-semibold text-[#7dd3fc] mb-1 flex items-center gap-1.5">
                  <Search className="w-3 h-3" /> Busca web ({intel.sources.search_lead.length})
                </p>
                <ul className="space-y-1.5">
                  {intel.sources.search_lead.map((r: any, i: number) => (
                    <li key={i} className="text-[11px]">
                      <a href={r.url} target="_blank" rel="noreferrer" className="text-[#7dd3fc] underline font-medium">{r.title || r.url}</a>
                      {r.snippet && <p className="text-[#a5b1a8] mt-0.5">{r.snippet}</p>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {Array.isArray(intel.sources.search_competitors) && intel.sources.search_competitors.length > 0 && (
              <div className="p-2.5 rounded-lg bg-[#111612] border border-[#303a32]">
                <p className="text-[11px] font-semibold text-[#c5d2c8] mb-1 flex items-center gap-1.5">
                  <Building2 className="w-3 h-3" /> Concorrentes locais ({intel.sources.search_competitors.length})
                </p>
                <ul className="space-y-1.5">
                  {intel.sources.search_competitors.map((r: any, i: number) => (
                    <li key={i} className="text-[11px]">
                      <a href={r.url} target="_blank" rel="noreferrer" className="text-[#6ee7b7] underline font-medium">{r.title || r.url}</a>
                      {r.snippet && <p className="text-[#a5b1a8] mt-0.5">{r.snippet}</p>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </details>
      )}

      <div className="flex items-center justify-between pt-2 border-t border-[#303a32]">
        <p className="text-[11px] text-[#a5b1a8] tabular-nums">
          {fetchedAt ? `Analisado em ${new Date(fetchedAt).toLocaleString("pt-BR")}` : ""}
        </p>
        <button
          type="button"
          onClick={() => analyze(true)}
          disabled={analyzing}
          className="text-xs font-medium text-[#6ee7b7] hover:underline disabled:opacity-50 inline-flex items-center gap-1.5"
        >
          <RefreshCw className={cn("w-3 h-3", analyzing && "animate-spin")} />
          {analyzing ? "Reanalisando..." : "Reanalisar"}
        </button>
      </div>
      {error && <p className="text-xs text-[#fda4af]">{error}</p>}
    </div>
  );
}
