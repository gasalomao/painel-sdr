"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  FileCheck2,
  FileText,
  Globe,
  Link2,
  Loader2,
  MessageSquare,
  Plus,
  Printer,
  RefreshCw,
  Save,
  Send,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import {
  calculateProposalPricing,
  createDefaultProposalTemplate,
  formatBrl,
  generateProposalWhatsAppCopy,
  renderGovBrContract,
  sanitizePhoneDigits,
  type ProposalAddonBillingCycle,
  type ProposalAddonItem,
  type ProposalClientInfo,
  type ProposalDocument,
  type ProposalPaymentMode,
  type ProposalPlanChoice,
  type ProposalStudioTemplate,
  type PublicProposalView,
} from "@/lib/proposals-shared";

export interface ProposalDrawerLeadSeed {
  leadId?: string | number | null;
  remoteJid?: string | null;
  contactName?: string | null;
  companyName?: string | null;
  document?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  niche?: string | null;
  referredByName?: string | null;
}

export interface ProposalGeneratorDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lead?: ProposalDrawerLeadSeed | null;
  onSendToWhatsApp?: (message: string) => Promise<void> | void;
  onProposalSaved?: (proposal: ProposalDocument, publicUrl: string) => void;
}

function buildInitialClientInfo(lead?: ProposalDrawerLeadSeed | null): ProposalClientInfo {
  return {
    leadId: lead?.leadId ?? null,
    remoteJid: lead?.remoteJid ?? null,
    contactName: (lead?.contactName || "").trim(),
    companyName: (lead?.companyName || "").trim(),
    document: (lead?.document || "").trim(),
    phone: (lead?.phone || "").trim(),
    email: (lead?.email || "").trim(),
    address: (lead?.address || "").trim(),
    niche: (lead?.niche || "").trim(),
  };
}

function linesToArray(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function escapeHtmlForPrint(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function ProposalGeneratorDrawer({
  open,
  onOpenChange,
  lead,
  onSendToWhatsApp,
  onProposalSaved,
}: ProposalGeneratorDrawerProps) {
  const [activeTab, setActiveTab] = useState<"offer" | "contract" | "whatsapp">("offer");
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingTemplate, setSavingTemplate] = useState<boolean>(false);
  const [savingProposal, setSavingProposal] = useState<boolean>(false);
  const [sendingWhatsapp, setSendingWhatsapp] = useState<boolean>(false);

  const [template, setTemplate] = useState<ProposalStudioTemplate>(() =>
    createDefaultProposalTemplate(),
  );
  const [clientInfo, setClientInfo] = useState<ProposalClientInfo>(() =>
    buildInitialClientInfo(lead),
  );
  const [selectedPlan, setSelectedPlan] = useState<ProposalPlanChoice>("option_a");
  const [paymentMode, setPaymentMode] = useState<ProposalPaymentMode>("split_50_50");
  const [applyReferralDiscount, setApplyReferralDiscount] = useState<boolean>(false);
  const [referredByName, setReferredByName] = useState<string>("");

  const [existingToken, setExistingToken] = useState<string | null>(null);
  const [publicUrl, setPublicUrl] = useState<string | null>(null);

  const [contractOverride, setContractOverride] = useState<string | null>(null);
  const [whatsappOverride, setWhatsappOverride] = useState<string | null>(null);
  const [editingBaseContract, setEditingBaseContract] = useState<boolean>(false);

  const leadKey = `${lead?.leadId ?? ""}|${lead?.remoteJid ?? ""}|${lead?.companyName ?? ""}`;

  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    const loadInitialState = async () => {
      setLoading(true);
      setLoadError(null);
      setContractOverride(null);
      setWhatsappOverride(null);
      setExistingToken(null);
      setPublicUrl(null);
      setClientInfo(buildInitialClientInfo(lead));
      setReferredByName((lead?.referredByName || "").trim());
      setApplyReferralDiscount(Boolean(lead?.referredByName?.trim()));

      try {
        const params = new URLSearchParams({ includeLatest: "1" });
        if (lead?.leadId !== undefined && lead?.leadId !== null && String(lead.leadId).trim()) {
          params.set("leadId", String(lead.leadId));
        }
        if (lead?.remoteJid) {
          params.set("remoteJid", lead.remoteJid);
        }

        const [tplRes, propRes] = await Promise.all([
          fetch("/api/proposals/template", { cache: "no-store" }),
          lead?.leadId || lead?.remoteJid
            ? fetch(`/api/proposals?${params.toString()}`, { cache: "no-store" })
            : Promise.resolve(null),
        ]);

        if (cancelled) return;

        if (tplRes.ok) {
          const tplJson = (await tplRes.json().catch(() => null)) as {
            ok?: boolean;
            template?: ProposalStudioTemplate;
          } | null;
          if (tplJson?.ok && tplJson.template) {
            setTemplate(tplJson.template);
          }
        }

        if (propRes && propRes.ok) {
          const propJson = (await propRes.json().catch(() => null)) as {
            ok?: boolean;
            latestProposal?: ProposalDocument | null;
          } | null;
          const latest = propJson?.latestProposal;
          if (latest && latest.token) {
            setExistingToken(latest.token);
            setPublicUrl(`/proposta/${latest.token}`);
            setTemplate(latest.template);
            setSelectedPlan(latest.selectedPlan);
            setPaymentMode(latest.paymentMode);
            setApplyReferralDiscount(Boolean(latest.applyReferralDiscount));
            setReferredByName(latest.referredByName || lead?.referredByName || "");
            setClientInfo({
              ...buildInitialClientInfo(lead),
              ...latest.clientInfo,
              leadId: lead?.leadId ?? latest.leadId ?? null,
              remoteJid: lead?.remoteJid ?? latest.remoteJid ?? null,
            });
          }
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setLoadError(
            err instanceof Error ? err.message : "Não foi possível carregar o modelo de proposta.",
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void loadInitialState();
    return () => {
      cancelled = true;
    };
  }, [open, leadKey, lead]);

  const pricing = useMemo(
    () =>
      calculateProposalPricing({
        template,
        selectedPlan,
        applyReferralDiscount,
      }),
    [template, selectedPlan, applyReferralDiscount],
  );

  const fullProposalUrl = useMemo(() => {
    if (!publicUrl) return "";
    if (typeof window === "undefined") return publicUrl;
    if (publicUrl.startsWith("http")) return publicUrl;
    return `${window.location.origin}${publicUrl}`;
  }, [publicUrl]);

  const generatedContractText = useMemo(
    () =>
      renderGovBrContract({
        template,
        clientInfo,
        pricing,
        selectedPlan,
        paymentMode,
      }),
    [template, clientInfo, pricing, selectedPlan, paymentMode],
  );

  const effectiveContractText = contractOverride ?? generatedContractText;

  const generatedWhatsappCopy = useMemo(
    () =>
      generateProposalWhatsAppCopy({
        template,
        clientInfo,
        pricing,
        selectedPlan,
        proposalUrl: fullProposalUrl || null,
      }),
    [template, clientInfo, pricing, selectedPlan, fullProposalUrl],
  );

  const effectiveWhatsappCopy = whatsappOverride ?? generatedWhatsappCopy;

  const updateTemplateField = useCallback(
    <K extends keyof ProposalStudioTemplate>(key: K, value: ProposalStudioTemplate[K]) => {
      setTemplate((prev) => ({ ...prev, [key]: value }));
    },
    [],
  );

  const updateAddon = useCallback(
    (id: string, patch: Partial<ProposalAddonItem>) => {
      setTemplate((prev) => ({
        ...prev,
        addons: prev.addons.map((addon) => (addon.id === id ? { ...addon, ...patch } : addon)),
      }));
    },
    [],
  );

  const handleAddCustomAddon = useCallback(() => {
    const nextAddon: ProposalAddonItem = {
      id: `custom_${Date.now()}`,
      title: "Novo serviço complementar",
      description: "Descreva o entregável complementar desta proposta.",
      price: 300,
      billingCycle: "one_time",
      selected: true,
    };
    setTemplate((prev) => ({ ...prev, addons: [...prev.addons, nextAddon] }));
  }, []);

  const handleRemoveAddon = useCallback((id: string) => {
    setTemplate((prev) => ({
      ...prev,
      addons: prev.addons.filter((addon) => addon.id !== id),
    }));
  }, []);

  const handleSaveTemplate = async () => {
    setSavingTemplate(true);
    try {
      const res = await fetch("/api/proposals/template", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ template }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        template?: ProposalStudioTemplate;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Não foi possível salvar o padrão da conta.");
      }
      if (data.template) setTemplate(data.template);
      toast.success("Padrão de proposta e contrato salvo para sua conta.");
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Erro ao salvar padrão.");
    } finally {
      setSavingTemplate(false);
    }
  };

  const persistProposal = async (options?: {
    forceNew?: boolean;
    status?: "draft" | "sent" | "approved";
    silent?: boolean;
  }): Promise<{ proposal: ProposalDocument; publicUrl: string; fullUrl: string } | null> => {
    setSavingProposal(true);
    try {
      const isUpdate = Boolean(existingToken) && !options?.forceNew;
      const res = await fetch("/api/proposals", {
        method: isUpdate ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(isUpdate ? { token: existingToken } : {}),
          leadId: clientInfo.leadId,
          remoteJid: clientInfo.remoteJid,
          clientInfo,
          template,
          selectedPlan,
          paymentMode,
          applyReferralDiscount,
          referredByName: referredByName.trim() || null,
          status: options?.status ?? (isUpdate ? undefined : "draft"),
          customContractText: contractOverride,
          customWhatsappCopy: whatsappOverride,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        proposal?: ProposalDocument;
        publicUrl?: string;
        fullUrl?: string;
        error?: string;
      };
      if (!res.ok || !data.ok || !data.proposal || !data.publicUrl) {
        throw new Error(data.error || "Não foi possível gerar o link da proposta.");
      }

      setExistingToken(data.proposal.token);
      setPublicUrl(data.publicUrl);
      const resolvedFull =
        data.fullUrl ||
        (typeof window !== "undefined"
          ? `${window.location.origin}${data.publicUrl}`
          : data.publicUrl);

      if (!options?.silent) {
        toast.success(isUpdate ? "Proposta atualizada com sucesso." : "Link público da proposta gerado.");
      }
      onProposalSaved?.(data.proposal, data.publicUrl);
      return { proposal: data.proposal, publicUrl: data.publicUrl, fullUrl: resolvedFull };
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Erro ao salvar proposta.");
      return null;
    } finally {
      setSavingProposal(false);
    }
  };

  const handleCopyText = async (content: string, label: string) => {
    try {
      await navigator.clipboard.writeText(content);
      toast.success(`${label} copiado para a área de transferência.`);
    } catch {
      toast.error("Não foi possível copiar automaticamente.");
    }
  };

  const handleSendViaWhatsApp = async () => {
    if (!onSendToWhatsApp) {
      await handleCopyText(effectiveWhatsappCopy, "Texto da proposta");
      return;
    }
    setSendingWhatsapp(true);
    try {
      let messageToSend = effectiveWhatsappCopy;
      if (!existingToken) {
        const saved = await persistProposal({ status: "sent", silent: true });
        if (saved && !whatsappOverride) {
          messageToSend = generateProposalWhatsAppCopy({
            template,
            clientInfo,
            pricing,
            selectedPlan,
            proposalUrl: saved.fullUrl,
          });
        }
      }
      await onSendToWhatsApp(messageToSend);
      toast.success("Proposta enviada no WhatsApp.");
      onOpenChange(false);
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Falha ao enviar proposta no WhatsApp.");
    } finally {
      setSendingWhatsapp(false);
    }
  };

  const handlePrintPdf = async (mode: "proposta" | "contrato") => {
    let targetUrl = publicUrl;
    if (!targetUrl) {
      const saved = await persistProposal({ silent: true });
      targetUrl = saved?.publicUrl || null;
    }
    if (targetUrl) {
      window.open(`${targetUrl}?tab=${mode}&print=1`, "_blank", "noopener,noreferrer");
      return;
    }

    const printWin = window.open("", "_blank", "width=900,height=700");
    if (!printWin) {
      toast.error("Permita pop-ups para gerar o PDF.");
      return;
    }
    const safeTitle = escapeHtmlForPrint(
      mode === "contrato"
        ? `Contrato Gov.br — ${clientInfo.companyName || "Cliente"}`
        : `Proposta Comercial — ${clientInfo.companyName || "Cliente"}`,
    );
    const safeBody = escapeHtmlForPrint(effectiveContractText).replaceAll("\n", "<br/>");
    printWin.document.write(
      `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"/><title>${safeTitle}</title><style>body{font-family:Georgia,serif;color:#111814;margin:28px;line-height:1.65;font-size:13px;}h1{font-size:18px;margin-bottom:16px;}@media print{@page{size:A4;margin:16mm;}}</style></head><body><h1>${safeTitle}</h1><div>${safeBody}</div></body></html>`,
    );
    printWin.document.close();
    printWin.focus();
    printWin.print();
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full sm:max-w-2xl md:max-w-3xl p-0 flex flex-col h-full bg-[#101411] text-[#edf2ee] border-l border-[#303a32]"
      >
        <div className="px-6 py-4 bg-[#181d19] border-b border-[#303a32] shrink-0">
          <SheetHeader className="space-y-1 text-left">
            <SheetTitle className="text-lg font-semibold tracking-tight text-[#edf2ee] flex items-center gap-2">
              <FileText className="w-4 h-4 text-[#6ee7b7] shrink-0" aria-hidden="true" />
              <span>
                Estúdio de Proposta & Contrato Gov.br
                {clientInfo.companyName ? ` — ${clientInfo.companyName}` : ""}
              </span>
            </SheetTitle>
            <p className="text-xs text-[#a5b1a8]">
              Edite valores, condições, add-ons e cláusulas na hora. O link público e a mensagem de WhatsApp atualizam junto.
            </p>
          </SheetHeader>

          {publicUrl ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#274d3c] bg-[#142920] px-3 py-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <Link2 className="w-3.5 h-3.5 text-[#6ee7b7] shrink-0" aria-hidden="true" />
                <span className="truncate text-[#edf2ee] font-medium">{fullProposalUrl}</span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => handleCopyText(fullProposalUrl, "Link da proposta")}
                  className="h-7 px-2 text-xs text-[#6ee7b7] hover:bg-[#1e3c2e] hover:text-[#edf2ee]"
                >
                  <Copy className="w-3 h-3 mr-1" aria-hidden="true" />
                  Copiar link
                </Button>
                <a
                  href={publicUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 h-7 px-2 rounded-md text-xs font-medium text-[#edf2ee] hover:bg-[#1e3c2e]"
                >
                  <ExternalLink className="w-3 h-3" aria-hidden="true" />
                  Abrir
                </a>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => void persistProposal({ forceNew: true })}
                  disabled={savingProposal}
                  className="h-7 px-2 text-xs text-[#a5b1a8] hover:text-[#edf2ee] hover:bg-[#1e3c2e]"
                  title="Gerar um novo link preservando o anterior"
                >
                  Novo link
                </Button>
              </div>
            </div>
          ) : null}
        </div>

        {loading ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 text-sm text-[#a5b1a8]">
            <Loader2 className="w-5 h-5 animate-spin text-[#6ee7b7]" aria-hidden="true" />
            <span>Carregando modelo da conta e dados do lead...</span>
          </div>
        ) : loadError ? (
          <div className="p-6">
            <div className="rounded-lg border border-[#572b33] bg-[#2b171b] p-4 text-xs text-[#fda4af] flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <p className="font-semibold">Erro ao carregar dados iniciais</p>
                <p className="mt-1">{loadError}</p>
              </div>
            </div>
          </div>
        ) : (
          <Tabs
            value={activeTab}
            onValueChange={(v) => setActiveTab(v as "offer" | "contract" | "whatsapp")}
            className="flex-1 flex flex-col min-h-0"
          >
            <TabsList className="mx-6 mt-3 grid grid-cols-3 bg-[#181d19] border border-[#303a32] rounded-lg p-1 shrink-0">
              <TabsTrigger
                value="offer"
                className="text-xs data-[state=active]:bg-[#2b3930] data-[state=active]:text-[#6ee7b7] text-[#a5b1a8]"
              >
                Oferta & Valores
              </TabsTrigger>
              <TabsTrigger
                value="contract"
                className="text-xs data-[state=active]:bg-[#2b3930] data-[state=active]:text-[#6ee7b7] text-[#a5b1a8]"
              >
                Contrato Gov.br
              </TabsTrigger>
              <TabsTrigger
                value="whatsapp"
                className="text-xs data-[state=active]:bg-[#2b3930] data-[state=active]:text-[#6ee7b7] text-[#a5b1a8]"
              >
                WhatsApp & Estúdio
              </TabsTrigger>
            </TabsList>

            <TabsContent value="offer" className="flex-1 overflow-y-auto px-6 py-4 space-y-6">
              {/* Resumo financeiro ao vivo */}
              <section
                aria-label="Resumo financeiro calculado"
                className="grid grid-cols-2 sm:grid-cols-4 gap-3 border-b border-[#303a32] pb-5"
              >
                <div className="rounded-lg bg-[#181d19] border border-[#303a32] p-3">
                  <span className="text-[11px] text-[#a5b1a8] block">Projeto (Base)</span>
                  <span className="text-base font-semibold text-[#edf2ee] tabular-nums">
                    {formatBrl(pricing.oneTimeTotal)}
                  </span>
                </div>
                <div className="rounded-lg bg-[#142920] border border-[#274d3c] p-3">
                  <span className="text-[11px] text-[#a5b1a8] block">
                    Pix à vista (-{pricing.pixDiscountPercent}%)
                  </span>
                  <span className="text-base font-semibold text-[#6ee7b7] tabular-nums">
                    {formatBrl(pricing.pixCashTotal)}
                  </span>
                </div>
                <div className="rounded-lg bg-[#181d19] border border-[#303a32] p-3">
                  <span className="text-[11px] text-[#a5b1a8] block">
                    {pricing.splitEntryPercent}% + {100 - pricing.splitEntryPercent}% /{" "}
                    {pricing.interestFreeInstallments}x s/ juros
                  </span>
                  <span className="text-xs font-semibold text-[#edf2ee] tabular-nums block mt-0.5">
                    {formatBrl(pricing.splitEntryAmount)} + {formatBrl(pricing.splitDeliveryAmount)}
                  </span>
                  <span className="text-[11px] text-[#a5b1a8] tabular-nums">
                    {pricing.interestFreeInstallments}x {formatBrl(pricing.interestFreeInstallmentValue)}
                  </span>
                </div>
                <div className="rounded-lg bg-[#181d19] border border-[#303a32] p-3">
                  <span className="text-[11px] text-[#a5b1a8] block">Recorrente mensal</span>
                  <span className="text-base font-semibold text-[#edf2ee] tabular-nums">
                    {pricing.totalMonthlyRecurring > 0
                      ? `${formatBrl(pricing.totalMonthlyRecurring)}/mês`
                      : "Sem mensalidade"}
                  </span>
                </div>
              </section>

              {/* Dados do cliente */}
              <section className="space-y-3 border-b border-[#303a32] pb-5">
                <h3 className="text-sm font-semibold text-[#edf2ee]">Dados do cliente na proposta</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="prop-company" className="text-xs text-[#a5b1a8] block mb-1">
                      Empresa / Negócio
                    </label>
                    <Input
                      id="prop-company"
                      value={clientInfo.companyName}
                      onChange={(e) =>
                        setClientInfo((prev) => ({ ...prev, companyName: e.target.value }))
                      }
                      placeholder="Ex: Clínica Sorriso Prime"
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee]"
                    />
                  </div>
                  <div>
                    <label htmlFor="prop-contact" className="text-xs text-[#a5b1a8] block mb-1">
                      Nome do decisor / responsável
                    </label>
                    <Input
                      id="prop-contact"
                      value={clientInfo.contactName}
                      onChange={(e) =>
                        setClientInfo((prev) => ({ ...prev, contactName: e.target.value }))
                      }
                      placeholder="Ex: Dr. Marcos Oliveira"
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee]"
                    />
                  </div>
                  <div>
                    <label htmlFor="prop-doc" className="text-xs text-[#a5b1a8] block mb-1">
                      CPF ou CNPJ do contratante
                    </label>
                    <Input
                      id="prop-doc"
                      value={clientInfo.document}
                      onChange={(e) =>
                        setClientInfo((prev) => ({ ...prev, document: e.target.value }))
                      }
                      placeholder="00.000.000/0001-00"
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee] tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="prop-phone" className="text-xs text-[#a5b1a8] block mb-1">
                      WhatsApp / Telefone
                    </label>
                    <Input
                      id="prop-phone"
                      value={clientInfo.phone}
                      onChange={(e) =>
                        setClientInfo((prev) => ({ ...prev, phone: e.target.value }))
                      }
                      placeholder="(11) 99999-9999"
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee] tabular-nums"
                    />
                  </div>
                </div>
              </section>

              {/* Plano pré-selecionado & Condição */}
              <section className="space-y-3 border-b border-[#303a32] pb-5">
                <h3 className="text-sm font-semibold text-[#edf2ee]">
                  Opção A (Pagamento Único) vs Opção B (+ Manutenção Opcional)
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <button
                    type="button"
                    aria-pressed={selectedPlan === "option_a"}
                    onClick={() => setSelectedPlan("option_a")}
                    className={`text-left rounded-lg border p-3.5 transition-colors cursor-pointer ${
                      selectedPlan === "option_a"
                        ? "border-[#6ee7b7] bg-[#142920]"
                        : "border-[#303a32] bg-[#181d19] hover:border-[#4b5d50]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[#edf2ee]">
                        Opção A — Pagamento Único
                      </span>
                      <span className="text-xs font-semibold text-[#6ee7b7] tabular-nums">
                        {formatBrl(template.siteBasePrice)}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#a5b1a8] mt-1">
                      Sem mensalidade obrigatória. Domínio no CPF/CNPJ do cliente.
                    </p>
                  </button>

                  <button
                    type="button"
                    aria-pressed={selectedPlan === "option_b"}
                    onClick={() => setSelectedPlan("option_b")}
                    className={`text-left rounded-lg border p-3.5 transition-colors cursor-pointer ${
                      selectedPlan === "option_b"
                        ? "border-[#6ee7b7] bg-[#142920]"
                        : "border-[#303a32] bg-[#181d19] hover:border-[#4b5d50]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[#edf2ee]">
                        Opção B — + Manutenção Mensal
                      </span>
                      <span className="text-xs font-semibold text-[#6ee7b7] tabular-nums">
                        + {formatBrl(template.maintenanceMonthlyPrice)}/mês
                      </span>
                    </div>
                    <p className="text-[11px] text-[#a5b1a8] mt-1">
                      Até {template.maintenanceMonthlyRevisionsLimit} alterações/mês, suporte e backups sem fidelidade.
                    </p>
                  </button>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 pt-1">
                  <div>
                    <label htmlFor="prop-price" className="text-xs text-[#a5b1a8] block mb-1">
                      Preço Site (R$)
                    </label>
                    <Input
                      id="prop-price"
                      type="number"
                      min={0}
                      step={10}
                      value={template.siteBasePrice}
                      onChange={(e) =>
                        updateTemplateField("siteBasePrice", Math.max(0, Number(e.target.value) || 0))
                      }
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee] tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="prop-pix" className="text-xs text-[#a5b1a8] block mb-1">
                      Desconto Pix (%)
                    </label>
                    <Input
                      id="prop-pix"
                      type="number"
                      min={0}
                      max={80}
                      value={template.pixDiscountPercent}
                      onChange={(e) =>
                        updateTemplateField(
                          "pixDiscountPercent",
                          Math.min(80, Math.max(0, Number(e.target.value) || 0)),
                        )
                      }
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee] tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="prop-maint" className="text-xs text-[#a5b1a8] block mb-1">
                      Manutenção (R$/mês)
                    </label>
                    <Input
                      id="prop-maint"
                      type="number"
                      min={0}
                      step={5}
                      value={template.maintenanceMonthlyPrice}
                      onChange={(e) =>
                        updateTemplateField(
                          "maintenanceMonthlyPrice",
                          Math.max(0, Number(e.target.value) || 0),
                        )
                      }
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee] tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="prop-inst-free" className="text-xs text-[#a5b1a8] block mb-1">
                      Parcelas s/ juros
                    </label>
                    <Input
                      id="prop-inst-free"
                      type="number"
                      min={1}
                      max={12}
                      value={template.interestFreeInstallments}
                      onChange={(e) =>
                        updateTemplateField(
                          "interestFreeInstallments",
                          Math.max(1, Math.round(Number(e.target.value) || 1)),
                        )
                      }
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee] tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="prop-split" className="text-xs text-[#a5b1a8] block mb-1">
                      Entrada na assinatura (%)
                    </label>
                    <Input
                      id="prop-split"
                      type="number"
                      min={10}
                      max={90}
                      value={template.splitEntryPercent}
                      onChange={(e) =>
                        updateTemplateField(
                          "splitEntryPercent",
                          Math.min(90, Math.max(10, Math.round(Number(e.target.value) || 50))),
                        )
                      }
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee] tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="prop-days" className="text-xs text-[#a5b1a8] block mb-1">
                      Prazo contrato (dias úteis)
                    </label>
                    <Input
                      id="prop-days"
                      type="number"
                      min={1}
                      max={60}
                      value={template.contractDeliveryBusinessDays}
                      onChange={(e) =>
                        updateTemplateField(
                          "contractDeliveryBusinessDays",
                          Math.max(1, Math.round(Number(e.target.value) || 7)),
                        )
                      }
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee] tabular-nums"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="prop-pay-mode" className="text-xs text-[#a5b1a8] block mb-1">
                      Condição destacada no contrato
                    </label>
                    <select
                      id="prop-pay-mode"
                      value={paymentMode}
                      onChange={(e) => setPaymentMode(e.target.value as ProposalPaymentMode)}
                      className="w-full h-9 rounded-md border border-[#3b483e] bg-[#111612] px-3 text-sm text-[#edf2ee]"
                    >
                      <option value="split_50_50">
                        {pricing.splitEntryPercent}% no ato + {100 - pricing.splitEntryPercent}% na entrega
                      </option>
                      <option value="pix">
                        Pix integral à vista (-{pricing.pixDiscountPercent}%)
                      </option>
                      <option value="installments">
                        Cartão {pricing.interestFreeInstallments}x sem juros
                      </option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="prop-revisions" className="text-xs text-[#a5b1a8] block mb-1">
                      Limite mensal de alterações (Opção B)
                    </label>
                    <Input
                      id="prop-revisions"
                      type="number"
                      min={1}
                      max={50}
                      value={template.maintenanceMonthlyRevisionsLimit}
                      onChange={(e) =>
                        updateTemplateField(
                          "maintenanceMonthlyRevisionsLimit",
                          Math.max(1, Math.round(Number(e.target.value) || 4)),
                        )
                      }
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee] tabular-nums"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <label className="inline-flex items-center gap-2 text-xs text-[#d5e0d7] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={applyReferralDiscount}
                      onChange={(e) => setApplyReferralDiscount(e.target.checked)}
                      className="h-4 w-4 accent-[#6ee7b7]"
                    />
                    Aplicar desconto de indicação ({template.referralReferredDiscountPercent}% OFF)
                  </label>
                  {applyReferralDiscount ? (
                    <Input
                      value={referredByName}
                      onChange={(e) => setReferredByName(e.target.value)}
                      placeholder="Indicado por (nome do cliente)"
                      aria-label="Indicado por"
                      className="h-8 max-w-xs bg-[#111612] border-[#3b483e] text-xs text-[#edf2ee]"
                    />
                  ) : null}
                </div>
              </section>

              {/* Esteira de Add-ons Editáveis */}
              <section className="space-y-3 border-b border-[#303a32] pb-5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-[#edf2ee]">
                    Esteira de add-ons e benefícios opcionais
                  </h3>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={handleAddCustomAddon}
                    className="h-8 px-2.5 text-xs border-[#3b483e] bg-[#181d19] text-[#edf2ee] hover:bg-[#242e27]"
                  >
                    <Plus className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
                    Adicionar item
                  </Button>
                </div>

                <div className="divide-y divide-[#29332c] border border-[#303a32] rounded-lg bg-[#181d19]">
                  {template.addons.map((addon) => (
                    <div key={addon.id} className="p-3 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="checkbox"
                          aria-label={`Incluir ${addon.title}`}
                          checked={addon.selected}
                          onChange={(e) => updateAddon(addon.id, { selected: e.target.checked })}
                          className="h-4 w-4 accent-[#6ee7b7] cursor-pointer"
                        />
                        <Input
                          value={addon.title}
                          aria-label="Título do add-on"
                          onChange={(e) => updateAddon(addon.id, { title: e.target.value })}
                          className="h-8 flex-1 min-w-[160px] bg-[#111612] border-[#3b483e] text-xs font-medium text-[#edf2ee]"
                        />
                        <select
                          aria-label="Ciclo de cobrança"
                          value={addon.billingCycle}
                          onChange={(e) =>
                            updateAddon(addon.id, {
                              billingCycle: e.target.value as ProposalAddonBillingCycle,
                            })
                          }
                          className="h-8 rounded-md border border-[#3b483e] bg-[#111612] px-2 text-xs text-[#edf2ee]"
                        >
                          <option value="monthly">Mensal</option>
                          <option value="one_time">Único</option>
                          <option value="credit">Benefício</option>
                        </select>
                        {addon.billingCycle !== "credit" ? (
                          <Input
                            type="number"
                            min={0}
                            step={10}
                            aria-label="Preço do add-on"
                            value={addon.price}
                            onChange={(e) =>
                              updateAddon(addon.id, {
                                price: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                            className="h-8 w-28 bg-[#111612] border-[#3b483e] text-xs text-[#edf2ee] tabular-nums"
                          />
                        ) : null}
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          aria-label={`Remover ${addon.title}`}
                          onClick={() => handleRemoveAddon(addon.id)}
                          className="h-8 w-8 text-[#a5b1a8] hover:text-[#fda4af] hover:bg-[#2b171b]"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                      <Input
                        value={addon.description}
                        aria-label="Descrição do add-on"
                        onChange={(e) => updateAddon(addon.id, { description: e.target.value })}
                        placeholder="Descrição curta exibida na proposta e contrato"
                        className="h-8 bg-[#111612] border-[#3b483e] text-xs text-[#d5e0d7]"
                      />
                    </div>
                  ))}
                </div>
              </section>

              {/* Domínio & Entregáveis */}
              <section className="space-y-3">
                <h3 className="text-sm font-semibold text-[#edf2ee]">
                  Domínio no CPF/CNPJ e entregáveis incluídos
                </h3>
                <div>
                  <label htmlFor="prop-domain-note" className="text-xs text-[#a5b1a8] block mb-1">
                    Transparência de domínio próprio
                  </label>
                  <Textarea
                    id="prop-domain-note"
                    rows={2}
                    value={template.domainOwnershipNote}
                    onChange={(e) => updateTemplateField("domainOwnershipNote", e.target.value)}
                    className="bg-[#111612] border-[#3b483e] text-xs text-[#edf2ee]"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="prop-inc-a" className="text-xs text-[#a5b1a8] block mb-1">
                      Itens da Opção A (1 por linha)
                    </label>
                    <Textarea
                      id="prop-inc-a"
                      rows={5}
                      value={template.optionAIncludes.join("\n")}
                      onChange={(e) =>
                        updateTemplateField("optionAIncludes", linesToArray(e.target.value))
                      }
                      className="bg-[#111612] border-[#3b483e] text-xs text-[#edf2ee]"
                    />
                  </div>
                  <div>
                    <label htmlFor="prop-inc-b" className="text-xs text-[#a5b1a8] block mb-1">
                      Itens da Manutenção Mensal (1 por linha)
                    </label>
                    <Textarea
                      id="prop-inc-b"
                      rows={5}
                      value={template.maintenanceScopeItems.join("\n")}
                      onChange={(e) =>
                        updateTemplateField("maintenanceScopeItems", linesToArray(e.target.value))
                      }
                      className="bg-[#111612] border-[#3b483e] text-xs text-[#edf2ee]"
                    />
                  </div>
                </div>
              </section>
            </TabsContent>

            <TabsContent value="contract" className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[#edf2ee]">
                    Contrato Digital pronto para assinatura Gov.br
                  </h3>
                  <p className="text-xs text-[#a5b1a8] mt-0.5">
                    Cláusulas 100% editáveis com instruções para assinatura gratuita em assinador.iti.br.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setEditingBaseContract((prev) => !prev)}
                    className="h-8 text-xs border-[#3b483e] bg-[#181d19] text-[#edf2ee]"
                  >
                    {editingBaseContract ? "Ver contrato preenchido" : "Editar modelo com variáveis"}
                  </Button>
                  {contractOverride !== null && !editingBaseContract ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setContractOverride(null)}
                      className="h-8 text-xs text-[#6ee7b7] hover:bg-[#1e3c2e]"
                    >
                      <RefreshCw className="w-3 h-3 mr-1" aria-hidden="true" />
                      Sincronizar valores
                    </Button>
                  ) : null}
                </div>
              </div>

              {editingBaseContract ? (
                <div className="space-y-2">
                  <p className="text-xs text-[#a5b1a8]">
                    Variáveis disponíveis: {"{{contratante_empresa}}"}, {"{{contratante_nome}}"},{" "}
                    {"{{valor_base}}"}, {"{{valor_pix}}"}, {"{{valor_entrada_50}}"},{" "}
                    {"{{parcelas_sem_juros}}"}, {"{{prazo_dias_uteis}}"}, {"{{dominio_clausula}}"}.
                  </p>
                  <Textarea
                    rows={18}
                    aria-label="Modelo base do contrato Gov.br"
                    value={template.contractTemplate}
                    onChange={(e) => updateTemplateField("contractTemplate", e.target.value)}
                    className="bg-[#111612] border-[#3b483e] text-xs leading-relaxed text-[#edf2ee] font-mono"
                  />
                </div>
              ) : (
                <Textarea
                  rows={18}
                  aria-label="Texto final do contrato Gov.br"
                  value={effectiveContractText}
                  onChange={(e) => setContractOverride(e.target.value)}
                  className="bg-[#111612] border-[#3b483e] text-xs leading-relaxed text-[#edf2ee]"
                />
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => handleCopyText(effectiveContractText, "Texto do contrato")}
                  className="h-8 text-xs border-[#3b483e] bg-[#181d19] text-[#edf2ee]"
                >
                  <Copy className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
                  Copiar contrato
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handlePrintPdf("contrato")}
                  className="h-8 text-xs bg-[#6ee7b7] hover:bg-[#8ef0c8] text-[#10251b] font-semibold"
                >
                  <Printer className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
                  Baixar PDF para Gov.br
                </Button>
              </div>
            </TabsContent>

            <TabsContent value="whatsapp" className="flex-1 overflow-y-auto px-6 py-4 space-y-6">
              <section className="space-y-3 border-b border-[#303a32] pb-5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-[#edf2ee]">
                      Mensagem pronta para WhatsApp
                    </h3>
                    <p className="text-xs text-[#a5b1a8]">
                      Acompanha automaticamente os preços, parcelas e link público desta proposta.
                    </p>
                  </div>
                  {whatsappOverride !== null ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setWhatsappOverride(null)}
                      className="h-8 text-xs text-[#6ee7b7] hover:bg-[#1e3c2e]"
                    >
                      <RefreshCw className="w-3 h-3 mr-1" aria-hidden="true" />
                      Regenerar texto
                    </Button>
                  ) : null}
                </div>
                <Textarea
                  rows={11}
                  aria-label="Texto da proposta para WhatsApp"
                  value={effectiveWhatsappCopy}
                  onChange={(e) => setWhatsappOverride(e.target.value)}
                  className="bg-[#111612] border-[#3b483e] text-xs leading-relaxed text-[#edf2ee]"
                />
              </section>

              <section className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-[#edf2ee]">
                    Identidade do Estúdio e Pagamento (Padrão da conta)
                  </h3>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={handleSaveTemplate}
                    disabled={savingTemplate}
                    className="h-8 text-xs border-[#274d3c] bg-[#142920] text-[#6ee7b7] hover:bg-[#1c382b]"
                  >
                    {savingTemplate ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" aria-hidden="true" />
                    ) : (
                      <Save className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
                    )}
                    Salvar como padrão da conta
                  </Button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="studio-name" className="text-xs text-[#a5b1a8] block mb-1">
                      Nome da empresa / marca
                    </label>
                    <Input
                      id="studio-name"
                      value={template.studioName}
                      onChange={(e) => updateTemplateField("studioName", e.target.value)}
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee]"
                    />
                  </div>
                  <div>
                    <label htmlFor="studio-specialist" className="text-xs text-[#a5b1a8] block mb-1">
                      Especialista responsável
                    </label>
                    <Input
                      id="studio-specialist"
                      value={template.specialistName}
                      onChange={(e) => updateTemplateField("specialistName", e.target.value)}
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee]"
                    />
                  </div>
                  <div>
                    <label htmlFor="studio-wpp" className="text-xs text-[#a5b1a8] block mb-1">
                      WhatsApp para aprovação (com DDD)
                    </label>
                    <Input
                      id="studio-wpp"
                      value={template.studioWhatsapp}
                      onChange={(e) => updateTemplateField("studioWhatsapp", e.target.value)}
                      placeholder="5511999999999"
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee] tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="studio-doc" className="text-xs text-[#a5b1a8] block mb-1">
                      CPF ou CNPJ do emissor (opcional)
                    </label>
                    <Input
                      id="studio-doc"
                      value={template.studioDocument}
                      onChange={(e) => updateTemplateField("studioDocument", e.target.value)}
                      placeholder="00.000.000/0001-00"
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee] tabular-nums"
                    />
                  </div>
                  <div>
                    <label htmlFor="studio-pix" className="text-xs text-[#a5b1a8] block mb-1">
                      Chave Pix
                    </label>
                    <Input
                      id="studio-pix"
                      value={template.pixKey}
                      onChange={(e) => updateTemplateField("pixKey", e.target.value)}
                      placeholder="financeiro@seudominio.com.br ou CNPJ"
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee]"
                    />
                  </div>
                  <div>
                    <label htmlFor="studio-paylink" className="text-xs text-[#a5b1a8] block mb-1">
                      Link de pagamento (Infinity Pay / Mercado Pago)
                    </label>
                    <Input
                      id="studio-paylink"
                      type="url"
                      value={template.paymentLinkUrl}
                      onChange={(e) => updateTemplateField("paymentLinkUrl", e.target.value)}
                      placeholder="https://checkout.infinitepay.io/..."
                      className="h-9 bg-[#111612] border-[#3b483e] text-sm text-[#edf2ee]"
                    />
                  </div>
                </div>
              </section>
            </TabsContent>
          </Tabs>
        )}

        {/* Rodapé fixo de ações */}
        <div className="px-6 py-3.5 bg-[#181d19] border-t border-[#303a32] flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleSaveTemplate}
              disabled={savingTemplate || loading}
              className="h-9 text-xs border-[#3b483e] bg-[#111612] text-[#d5e0d7] hover:bg-[#232d26]"
            >
              {savingTemplate ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" aria-hidden="true" />
              ) : (
                <Save className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
              )}
              Salvar padrão
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void persistProposal()}
              disabled={savingProposal || loading}
              className="h-9 text-xs border-[#3b483e] bg-[#111612] text-[#edf2ee] hover:bg-[#232d26]"
            >
              {savingProposal ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" aria-hidden="true" />
              ) : (
                <Link2 className="w-3.5 h-3.5 mr-1.5 text-[#6ee7b7]" aria-hidden="true" />
              )}
              {existingToken ? "Atualizar link" : "Gerar link público"}
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void handlePrintPdf(activeTab === "contract" ? "contrato" : "proposta")}
              disabled={savingProposal || loading}
              className="h-9 text-xs border-[#3b483e] bg-[#111612] text-[#d5e0d7] hover:bg-[#232d26]"
            >
              <Printer className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
              PDF
            </Button>
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => handleCopyText(effectiveWhatsappCopy, "Mensagem de WhatsApp")}
              disabled={loading}
              className="h-9 text-xs text-[#d5e0d7] hover:bg-[#232d26]"
            >
              <Copy className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
              Copiar texto
            </Button>

            {onSendToWhatsApp ? (
              <Button
                type="button"
                size="sm"
                onClick={handleSendViaWhatsApp}
                disabled={sendingWhatsapp || savingProposal || loading}
                className="h-9 px-4 text-xs font-semibold bg-[#6ee7b7] hover:bg-[#8ef0c8] text-[#10251b]"
              >
                {sendingWhatsapp ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" aria-hidden="true" />
                ) : (
                  <Send className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
                )}
                Enviar no WhatsApp
              </Button>
            ) : null}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

export interface PublicProposalDocumentViewProps {
  proposal: PublicProposalView;
  initialTab?: "proposta" | "contrato";
  autoPrint?: boolean;
}

export function PublicProposalDocumentView({
  proposal,
  initialTab = "proposta",
  autoPrint = false,
}: PublicProposalDocumentViewProps) {
  const [viewTab, setViewTab] = useState<"proposta" | "contrato">(initialTab);
  const [chosenPlan, setChosenPlan] = useState<ProposalPlanChoice>(proposal.selectedPlan);
  const [copiedPix, setCopiedPix] = useState<boolean>(false);

  useEffect(() => {
    if (!autoPrint) return;
    const timer = setTimeout(() => {
      window.print();
    }, 350);
    return () => clearTimeout(timer);
  }, [autoPrint]);

  const { studio, offer, pricing, clientInfo } = proposal;
  const selectedAddons = offer.addons.filter((addon) => addon.selected);
  const issuedDate = new Date(proposal.createdAt).toLocaleDateString("pt-BR");
  const expiresDate = new Date(proposal.expiresAt).toLocaleDateString("pt-BR");

  const whatsappDigits = sanitizePhoneDigits(studio.studioWhatsapp);
  const approvalPlanLabel =
    chosenPlan === "option_b"
      ? `${offer.optionBTitle} (${formatBrl(pricing.oneTimeTotal)} + ${formatBrl(offer.maintenanceMonthlyPrice)}/mês)`
      : `${offer.optionATitle} (${formatBrl(pricing.oneTimeTotal)} ou ${formatBrl(pricing.pixCashTotal)} no Pix)`;

  const approvalMessage = encodeURIComponent(
    `Olá ${studio.specialistName}! Aprovei a proposta de ${clientInfo.companyName || "nosso projeto"} na opção: ${approvalPlanLabel}. Podemos seguir com a assinatura no Gov.br e o início?`,
  );
  const whatsappApproveHref = whatsappDigits
    ? `https://wa.me/${whatsappDigits.startsWith("55") ? whatsappDigits : `55${whatsappDigits}`}?text=${approvalMessage}`
    : null;

  const handleCopyPix = async () => {
    if (!studio.pixKey) return;
    try {
      await navigator.clipboard.writeText(studio.pixKey);
      setCopiedPix(true);
      setTimeout(() => setCopiedPix(false), 2400);
    } catch {
      // Fallback silencioso
    }
  };

  const handlePrint = (target: "proposta" | "contrato") => {
    if (viewTab !== target) {
      setViewTab(target);
      setTimeout(() => window.print(), 120);
    } else {
      window.print();
    }
  };

  return (
    <div className="proposal-public-root h-full overflow-y-auto bg-[#f6f6f2] text-[#111814] selection:bg-[#0f5c41]/15 selection:text-[#111814]">
      <style>{`
        @media print {
          @page {
            size: A4;
            margin: 15mm;
          }
          html, body {
            height: auto !important;
            overflow: visible !important;
            background: #ffffff !important;
            color: #111814 !important;
          }
          .proposal-public-root {
            height: auto !important;
            overflow: visible !important;
            background: #ffffff !important;
          }
          .proposal-print-hide {
            display: none !important;
          }
          .proposal-sheet {
            box-shadow: none !important;
            border: none !important;
            margin: 0 !important;
            padding: 0 !important;
            max-width: none !important;
          }
          .proposal-avoid-break {
            break-inside: avoid;
            page-break-inside: avoid;
          }
        }
      `}</style>

      {/* Barra superior fixa (oculta na impressão) */}
      <header className="proposal-print-hide sticky top-0 z-20 border-b border-[#dde3dc] bg-[#ffffff]/95">
        <div className="mx-auto max-w-5xl px-4 sm:px-8 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <span className="text-sm font-semibold tracking-tight text-[#111814] block truncate">
              {studio.studioName}
            </span>
            <span className="text-xs text-[#4a5b50] block truncate">
              {studio.specialistName} · {studio.studioCity}
            </span>
          </div>

          <div
            role="tablist"
            aria-label="Visualização do documento"
            className="inline-flex rounded-lg border border-[#d6ddd5] bg-[#f2f4f0] p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewTab === "proposta"}
              onClick={() => setViewTab("proposta")}
              className={`px-3.5 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                viewTab === "proposta"
                  ? "bg-[#ffffff] text-[#111814] shadow-xs"
                  : "text-[#4a5b50] hover:text-[#111814]"
              }`}
            >
              Proposta Comercial
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewTab === "contrato"}
              onClick={() => setViewTab("contrato")}
              className={`px-3.5 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                viewTab === "contrato"
                  ? "bg-[#ffffff] text-[#111814] shadow-xs"
                  : "text-[#4a5b50] hover:text-[#111814]"
              }`}
            >
              Contrato Gov.br
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => handlePrint(viewTab)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#cfd8ce] bg-[#ffffff] px-3 py-2 text-xs font-semibold text-[#111814] hover:bg-[#f2f4f0] transition-colors cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5 text-[#0f5c41]" aria-hidden="true" />
              <span>Assinar via Gov.br / Baixar PDF</span>
            </button>

            {whatsappApproveHref ? (
              <a
                href={whatsappApproveHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#0f5c41] px-3.5 py-2 text-xs font-semibold text-[#ffffff] hover:bg-[#0c4a34] transition-colors"
              >
                <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Aprovar pelo WhatsApp</span>
              </a>
            ) : null}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 sm:px-8 py-8 sm:py-12">
        <article className="proposal-sheet bg-[#ffffff] border border-[#dde3dc] rounded-2xl shadow-sm p-6 sm:p-12">
          {viewTab === "proposta" ? (
            <div className="space-y-10">
              {/* Cabeçalho Editorial da Proposta (sem kicker acima do H1) */}
              <header className="border-b border-[#e4e8e3] pb-8 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="space-y-2 max-w-2xl">
                    <h1 className="text-3xl sm:text-4xl font-semibold tracking-tight text-[#111814] leading-tight">
                      Proposta Comercial — {clientInfo.companyName || "Seu Novo Website"}
                    </h1>
                    <p className="text-sm sm:text-base text-[#425248] leading-relaxed">
                      Preparada especialmente para{" "}
                      <strong className="text-[#111814] font-semibold">
                        {clientInfo.contactName || clientInfo.companyName || "sua empresa"}
                      </strong>
                      {clientInfo.niche ? ` (${clientInfo.niche})` : ""} por {studio.studioName}.
                    </p>
                  </div>

                  <dl className="text-xs text-[#425248] space-y-1 sm:text-right tabular-nums">
                    <div>
                      <dt className="inline text-[#5c6d62]">Emissão: </dt>
                      <dd className="inline font-semibold text-[#111814]">{issuedDate}</dd>
                    </div>
                    <div>
                      <dt className="inline text-[#5c6d62]">Validade: </dt>
                      <dd className="inline font-semibold text-[#111814]">{expiresDate}</dd>
                    </div>
                    {proposal.referredByName ? (
                      <div className="pt-1 text-[#0f5c41] font-medium">
                        Indicação de {proposal.referredByName}
                      </div>
                    ) : null}
                  </dl>
                </div>
              </header>

              {/* Comparativo Opção A vs Opção B */}
              <section aria-label="Opções de contratação" className="space-y-5">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div>
                    <h2 className="text-xl font-semibold tracking-tight text-[#111814]">
                      Escolha o formato ideal para o seu momento
                    </h2>
                    <p className="text-sm text-[#425248] mt-1">
                      Sem letras miúdas: o site é seu e você decide se quer pagamento único ou acompanhamento mensal.
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  {/* Opção A */}
                  <div
                    className={`proposal-avoid-break rounded-xl border p-6 flex flex-col justify-between transition-colors ${
                      chosenPlan === "option_a"
                        ? "border-[#0f5c41] bg-[#f7fbf9]"
                        : "border-[#dde3dc] bg-[#ffffff]"
                    }`}
                  >
                    <div className="space-y-5">
                      <div className="flex items-start justify-between gap-3">
                        <h3 className="text-lg font-semibold text-[#111814]">
                          {offer.optionATitle}
                        </h3>
                        <button
                          type="button"
                          onClick={() => setChosenPlan("option_a")}
                          className={`proposal-print-hide shrink-0 rounded-full px-3 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                            chosenPlan === "option_a"
                              ? "bg-[#0f5c41] text-[#ffffff]"
                              : "border border-[#cfd8ce] text-[#425248] hover:text-[#111814]"
                          }`}
                        >
                          {chosenPlan === "option_a" ? "Selecionada" : "Escolher"}
                        </button>
                      </div>

                      <p className="text-sm text-[#425248] leading-relaxed">
                        {offer.optionADescription}
                      </p>

                      <div className="border-y border-[#e4e8e3] py-4 space-y-2">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-xs font-medium text-[#425248]">
                            Investimento único
                          </span>
                          <span className="text-2xl font-semibold tracking-tight text-[#111814] tabular-nums">
                            {formatBrl(pricing.oneTimeTotal)}
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between gap-2 text-sm">
                          <span className="text-[#0f5c41] font-semibold">
                            Pix à vista ({pricing.pixDiscountPercent}% de desconto)
                          </span>
                          <span className="font-semibold text-[#0f5c41] tabular-nums">
                            {formatBrl(pricing.pixCashTotal)}
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between gap-2 text-xs text-[#425248]">
                          <span>
                            Facilitado ({pricing.splitEntryPercent}% ato +{" "}
                            {100 - pricing.splitEntryPercent}% entrega)
                          </span>
                          <span className="font-medium text-[#111814] tabular-nums">
                            {formatBrl(pricing.splitEntryAmount)} +{" "}
                            {formatBrl(pricing.splitDeliveryAmount)}
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between gap-2 text-xs text-[#425248]">
                          <span>Cartão de crédito</span>
                          <span className="font-medium text-[#111814] tabular-nums">
                            {pricing.interestFreeInstallments}x de{" "}
                            {formatBrl(pricing.interestFreeInstallmentValue)} sem juros (ou até{" "}
                            {pricing.maxInstallments}x de {formatBrl(pricing.maxInstallmentValue)})
                          </span>
                        </div>
                        {pricing.referralDiscountApplied ? (
                          <div className="flex items-baseline justify-between gap-2 text-xs text-[#0f5c41]">
                            <span>Desconto de indicação ({pricing.referralDiscountPercent}%)</span>
                            <span className="font-semibold tabular-nums">
                              - {formatBrl(pricing.referralDiscountAmount)}
                            </span>
                          </div>
                        ) : null}
                      </div>

                      <ul className="space-y-2.5 text-sm text-[#243028]">
                        {offer.optionAIncludes.map((item, idx) => (
                          <li key={idx} className="flex items-start gap-2.5">
                            <CheckCircle2
                              className="w-4 h-4 text-[#0f5c41] shrink-0 mt-0.5"
                              aria-hidden="true"
                            />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <p className="mt-6 pt-4 border-t border-[#e4e8e3] text-xs font-medium text-[#425248]">
                      Sem mensalidade obrigatória. O site pertence ao seu negócio.
                    </p>
                  </div>

                  {/* Opção B */}
                  <div
                    className={`proposal-avoid-break rounded-xl border p-6 flex flex-col justify-between transition-colors ${
                      chosenPlan === "option_b"
                        ? "border-[#0f5c41] bg-[#f7fbf9]"
                        : "border-[#dde3dc] bg-[#ffffff]"
                    }`}
                  >
                    <div className="space-y-5">
                      <div className="flex items-start justify-between gap-3">
                        <h3 className="text-lg font-semibold text-[#111814]">
                          {offer.optionBTitle}
                        </h3>
                        <button
                          type="button"
                          onClick={() => setChosenPlan("option_b")}
                          className={`proposal-print-hide shrink-0 rounded-full px-3 py-1 text-xs font-semibold cursor-pointer transition-colors ${
                            chosenPlan === "option_b"
                              ? "bg-[#0f5c41] text-[#ffffff]"
                              : "border border-[#cfd8ce] text-[#425248] hover:text-[#111814]"
                          }`}
                        >
                          {chosenPlan === "option_b" ? "Selecionada" : "Escolher"}
                        </button>
                      </div>

                      <p className="text-sm text-[#425248] leading-relaxed">
                        {offer.optionBDescription}
                      </p>

                      <div className="border-y border-[#e4e8e3] py-4 space-y-2">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-xs font-medium text-[#425248]">
                            Acréscimo opcional de manutenção
                          </span>
                          <span className="text-2xl font-semibold tracking-tight text-[#111814] tabular-nums">
                            + {formatBrl(offer.maintenanceMonthlyPrice)}
                            <span className="text-sm font-normal text-[#425248]">/mês</span>
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between gap-2 text-xs text-[#425248]">
                          <span>Escopo incluído</span>
                          <span className="font-semibold text-[#111814] tabular-nums">
                            Até {offer.maintenanceMonthlyRevisionsLimit} alterações/mês
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between gap-2 text-xs text-[#425248]">
                          <span>Total do projeto + 1º mês</span>
                          <span className="font-semibold text-[#0f5c41] tabular-nums">
                            {formatBrl(pricing.optionBFirstMonthTotal)}
                          </span>
                        </div>
                      </div>

                      <ul className="space-y-2.5 text-sm text-[#243028]">
                        <li className="flex items-start gap-2.5 font-medium text-[#111814]">
                          <CheckCircle2
                            className="w-4 h-4 text-[#0f5c41] shrink-0 mt-0.5"
                            aria-hidden="true"
                          />
                          <span>Tudo o que está incluído na Opção A</span>
                        </li>
                        {offer.maintenanceScopeItems.map((item, idx) => (
                          <li key={idx} className="flex items-start gap-2.5">
                            <CheckCircle2
                              className="w-4 h-4 text-[#0f5c41] shrink-0 mt-0.5"
                              aria-hidden="true"
                            />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <p className="mt-6 pt-4 border-t border-[#e4e8e3] text-xs font-medium text-[#425248]">
                      Adesão opcional e sem fidelidade: cancele quando desejar.
                    </p>
                  </div>
                </div>
              </section>

              {/* Add-ons selecionados */}
              {selectedAddons.length > 0 ? (
                <section aria-label="Serviços complementares" className="proposal-avoid-break space-y-4">
                  <h2 className="text-xl font-semibold tracking-tight text-[#111814]">
                    Serviços complementares e benefícios incluídos
                  </h2>
                  <div className="divide-y divide-[#e4e8e3] border-y border-[#e4e8e3]">
                    {selectedAddons.map((addon) => (
                      <div
                        key={addon.id}
                        className="py-4 flex flex-wrap items-start justify-between gap-3"
                      >
                        <div className="max-w-xl">
                          <h3 className="text-sm font-semibold text-[#111814]">{addon.title}</h3>
                          <p className="text-xs text-[#425248] mt-1 leading-relaxed">
                            {addon.description}
                          </p>
                        </div>
                        <span className="text-sm font-semibold text-[#0f5c41] tabular-nums shrink-0">
                          {addon.billingCycle === "monthly"
                            ? `${formatBrl(addon.price)}/mês`
                            : addon.billingCycle === "one_time"
                              ? `${formatBrl(addon.price)} (único)`
                              : `${offer.referralReferrerCreditPercent}% crédito / ${offer.referralReferredDiscountPercent}% desconto`}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              {/* Garantias Visíveis */}
              <section
                aria-label="Garantias e transparência"
                className="proposal-avoid-break border-t border-[#e4e8e3] pt-8"
              >
                <h2 className="text-xl font-semibold tracking-tight text-[#111814] mb-5">
                  Garantias e transparência total
                </h2>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                  <div className="space-y-2">
                    <div className="inline-flex items-center gap-2 text-sm font-semibold text-[#111814]">
                      <Globe className="w-4 h-4 text-[#0f5c41]" aria-hidden="true" />
                      <span>Domínio no seu CPF/CNPJ</span>
                    </div>
                    <p className="text-xs text-[#425248] leading-relaxed">
                      {offer.domainOwnershipNote}
                    </p>
                  </div>

                  <div className="space-y-2">
                    <div className="inline-flex items-center gap-2 text-sm font-semibold text-[#111814]">
                      <FileCheck2 className="w-4 h-4 text-[#0f5c41]" aria-hidden="true" />
                      <span>Contrato Digital Gov.br</span>
                    </div>
                    <p className="text-xs text-[#425248] leading-relaxed">
                      Formalização segura e gratuita pelo Assinador Eletrônico do Governo Federal (assinador.iti.br), com validade jurídica conforme Lei nº 14.063/2020.
                    </p>
                  </div>

                  <div className="space-y-2">
                    <div className="inline-flex items-center gap-2 text-sm font-semibold text-[#111814]">
                      <Clock className="w-4 h-4 text-[#0f5c41]" aria-hidden="true" />
                      <span>Entrega garantida em contrato</span>
                    </div>
                    <p className="text-xs text-[#425248] leading-relaxed">
                      Prazo formal de até {offer.contractDeliveryBusinessDays} dias úteis em contrato, com ritmo ágil médio de {offer.typicalDeliveryRange}. {offer.adjustmentsPolicyNote}
                    </p>
                  </div>
                </div>
              </section>

              {/* Bloco de Pagamento & Próximo Passo */}
              <section
                aria-label="Aprovação e pagamento"
                className="proposal-avoid-break rounded-xl border border-[#d6ddd5] bg-[#f7fbf9] p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-5"
              >
                <div className="space-y-2">
                  <h2 className="text-lg font-semibold text-[#111814]">
                    Pronto para colocar seu novo site no ar?
                  </h2>
                  <p className="text-xs text-[#425248] max-w-xl leading-relaxed">
                    Revise o contrato Gov.br, baixe em PDF para assinatura gratuita em assinador.iti.br ou confirme diretamente no WhatsApp.
                  </p>
                  <div className="flex flex-wrap items-center gap-3 pt-1 text-xs">
                    {studio.pixKey ? (
                      <div className="inline-flex items-center gap-2 rounded-md border border-[#cfd8ce] bg-[#ffffff] px-2.5 py-1.5">
                        <span className="text-[#425248]">Pix:</span>
                        <span className="font-semibold text-[#111814] select-all">
                          {studio.pixKey}
                        </span>
                        <button
                          type="button"
                          onClick={handleCopyPix}
                          className="proposal-print-hide inline-flex items-center gap-1 text-[#0f5c41] font-semibold hover:underline cursor-pointer"
                        >
                          {copiedPix ? (
                            <>
                              <Check className="w-3 h-3" aria-hidden="true" /> Copiado
                            </>
                          ) : (
                            <>
                              <Copy className="w-3 h-3" aria-hidden="true" /> Copiar
                            </>
                          )}
                        </button>
                      </div>
                    ) : null}
                    {studio.paymentLinkUrl ? (
                      <a
                        href={studio.paymentLinkUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="proposal-print-hide inline-flex items-center gap-1.5 font-semibold text-[#0f5c41] underline underline-offset-4"
                      >
                        <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                        Pagar com cartão
                      </a>
                    ) : null}
                  </div>
                </div>

                <div className="proposal-print-hide flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setViewTab("contrato")}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#cfd8ce] bg-[#ffffff] px-4 py-2.5 text-xs font-semibold text-[#111814] hover:bg-[#f2f4f0] cursor-pointer"
                  >
                    <ShieldCheck className="w-4 h-4 text-[#0f5c41]" aria-hidden="true" />
                    Ver Contrato Gov.br
                  </button>
                  {whatsappApproveHref ? (
                    <a
                      href={whatsappApproveHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#0f5c41] px-4 py-2.5 text-xs font-semibold text-[#ffffff] hover:bg-[#0c4a34]"
                    >
                      <MessageSquare className="w-4 h-4" aria-hidden="true" />
                      Aprovar pelo WhatsApp
                    </a>
                  ) : null}
                </div>
              </section>
            </div>
          ) : (
            /* Aba Contrato Gov.br */
            <div className="space-y-8">
              <header className="border-b border-[#e4e8e3] pb-6 flex flex-wrap items-start justify-between gap-4">
                <div>
                  <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-[#111814]">
                    Contrato de Prestação de Serviços — Assinatura Gov.br
                  </h1>
                  <p className="text-xs text-[#425248] mt-1.5">
                    Documento válido para assinatura digital gratuita via{" "}
                    <a
                      href="https://assinador.iti.br"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-semibold text-[#0f5c41] underline underline-offset-2"
                    >
                      assinador.iti.br
                    </a>{" "}
                    (conta Gov.br Prata ou Ouro).
                  </p>
                </div>

                <div className="proposal-print-hide flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handlePrint("contrato")}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#0f5c41] px-4 py-2 text-xs font-semibold text-[#ffffff] hover:bg-[#0c4a34] cursor-pointer"
                  >
                    <Printer className="w-3.5 h-3.5" aria-hidden="true" />
                    Baixar PDF para assinar no Gov.br
                  </button>
                </div>
              </header>

              <div className="proposal-print-hide rounded-xl border border-[#d6ddd5] bg-[#f7fbf9] p-4 text-xs text-[#243028] space-y-1.5">
                <p className="font-semibold text-[#111814]">
                  Como assinar gratuitamente em 2 minutos pelo Gov.br:
                </p>
                <ol className="list-decimal pl-5 space-y-1">
                  <li>Clique em &ldquo;Baixar PDF para assinar no Gov.br&rdquo; e salve o arquivo em PDF.</li>
                  <li>
                    Acesse{" "}
                    <a
                      href="https://assinador.iti.br"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-semibold text-[#0f5c41] underline"
                    >
                      https://assinador.iti.br
                    </a>{" "}
                    e entre com sua conta Gov.br (nível Prata ou Ouro).
                  </li>
                  <li>Envie o PDF baixado, posicione sua assinatura digital e envie o PDF assinado no WhatsApp.</li>
                </ol>
              </div>

              <div className="whitespace-pre-wrap text-sm leading-7 text-[#1a241e] font-serif">
                {proposal.contractText}
              </div>

              <footer className="proposal-print-hide pt-6 border-t border-[#e4e8e3] flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => setViewTab("proposta")}
                  className="text-xs font-semibold text-[#425248] hover:text-[#111814] cursor-pointer"
                >
                  Voltar para o resumo da proposta
                </button>
                {whatsappApproveHref ? (
                  <a
                    href={whatsappApproveHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#0f5c41] px-4 py-2.5 text-xs font-semibold text-[#ffffff] hover:bg-[#0c4a34]"
                  >
                    <MessageSquare className="w-4 h-4" aria-hidden="true" />
                    Enviar contrato assinado no WhatsApp
                  </a>
                ) : null}
              </footer>
            </div>
          )}
        </article>
      </main>
    </div>
  );
}
