"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { confirmAction } from "@/components/ui/confirm-dialog";
import { formatRelative } from "@/lib/sites/ui-helpers";
import { siteDraftScope, useDraftUnloadWarning, useSiteDraft, useSiteIdentity } from "@/lib/sites/ui";
import type { WebsiteModel, WebsiteSettings } from "@/lib/sites/types";
import type { WebsitePromptVersion } from "@/lib/sites/prompts";
import { useAiModels } from "@/hooks/use-ai-models";
import { ModelOptions } from "@/components/ai-module-shared";
import { ApiError, apiJson, errorMessage, jsonBody, selectClass } from "./api";

type SettingsResponse = {
  settings: WebsiteSettings; isAdmin: boolean; promptVersions: WebsitePromptVersion[];
  integrations: Record<string, { configured: boolean; settingsUrl: string }>;
};
const LIMITS = [
  ["max_sites", "Sites", 1000], ["max_runs_per_day", "Execuções por dia", 1000],
  ["max_builds_per_day", "Validações por dia", 500], ["max_deploys_per_day", "Publicações por dia", 200],
  ["max_storage_mb", "Armazenamento (MB)", 102400], ["max_images_per_day", "Imagens por dia", 100],
  ["max_tokens_per_month", "Tokens por mês", 100000000],
] as const;
const INTEGRATION_LABELS = {
  openrouter: "OpenRouter",
  gemini: "Google Gemini",
  nvidia: "NVIDIA NIM",
  gateway: "Gateway (Assinatura)",
  worker: "Worker",
  e2b: "Sandbox E2B",
  cloudflare: "Cloudflare",
} as Record<string, string>;

type PreviewDomainStatus = "pending" | "verified" | "failed" | "disabled";
type PreviewDomainItem = {
  id: string;
  hostname: string;
  verification_token: string;
  status: PreviewDomainStatus;
  verified_at: string | null;
  dnsInstructions: {
    txtHost: string;
    altTxtHost: string;
    txtValue: string;
    cnameHost: string;
    cnameTarget: string | null;
  };
};

const PREVIEW_DOMAIN_STATUS_LABEL: Record<PreviewDomainStatus, string> = {
  pending: "Aguardando verificação",
  verified: "Verificado e ativo",
  failed: "Falha na verificação DNS",
  disabled: "Desativado",
};

const PREVIEW_DOMAIN_STATUS_CLASS: Record<PreviewDomainStatus, string> = {
  pending: "border-amber-500/30 bg-amber-500/10 text-amber-300",
  verified: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
  failed: "border-rose-500/30 bg-rose-500/10 text-rose-300",
  disabled: "border-slate-500/30 bg-slate-500/10 text-slate-300",
};

async function previewDomainsRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const payload = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !payload || typeof payload !== "object") {
    const serverMessage = payload && typeof payload.error === "string" ? payload.error : "";
    throw new ApiError(serverMessage || "Não foi possível processar a solicitação de domínio.", response.status);
  }
  return payload;
}

function PreviewDomainsSection(): React.JSX.Element {
  const [domains, setDomains] = useState<PreviewDomainItem[]>([]);
  const [hostnameInput, setHostnameInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const fetchDomains = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setLoading(true);
    try {
      const res = await previewDomainsRequest<{ ok: boolean; domains: PreviewDomainItem[] }>(
        "/api/sites/preview-domains",
        { signal },
      );
      if (!signal?.aborted) {
        setDomains(Array.isArray(res.domains) ? res.domains : []);
        setLoadError("");
      }
    } catch (err) {
      if (!signal?.aborted) {
        setLoadError(errorMessage(err));
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchDomains(controller.signal);
    return () => controller.abort();
  }, [fetchDomains]);

  async function handleCreate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const clean = hostnameInput.trim().toLowerCase();
    if (!clean || submitting) return;
    setSubmitting(true);
    try {
      const res = await previewDomainsRequest<{ ok: boolean; domain: PreviewDomainItem }>(
        "/api/sites/preview-domains",
        jsonBody({ hostname: clean }, "POST"),
      );
      setDomains((prev) => [res.domain, ...prev]);
      setHostnameInput("");
      toast.success("Domínio cadastrado. Publique o registro TXT e clique em Verificar DNS.");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleVerify(domain: PreviewDomainItem): Promise<void> {
    if (busyId) return;
    setBusyId(domain.id);
    try {
      const res = await previewDomainsRequest<{
        ok: boolean;
        verified?: boolean;
        domain: PreviewDomainItem;
        error?: string;
      }>("/api/sites/preview-domains", jsonBody({ id: domain.id, action: "verify" }, "PATCH"));
      setDomains((prev) => prev.map((item) => (item.id === domain.id ? res.domain : item)));
      if (res.verified) {
        toast.success(`Domínio ${domain.hostname} verificado e ativo para prévias isoladas.`);
      } else {
        toast.error(res.error || "Registro TXT ainda não propagado. Tente novamente em instantes.");
      }
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleDisable(domain: PreviewDomainItem): Promise<void> {
    if (busyId) return;
    const action = domain.status === "disabled" ? "enable" : "disable";
    setBusyId(domain.id);
    try {
      const res = await previewDomainsRequest<{ ok: boolean; domain: PreviewDomainItem }>(
        "/api/sites/preview-domains",
        jsonBody({ id: domain.id, action }, "PATCH"),
      );
      setDomains((prev) => prev.map((item) => (item.id === domain.id ? res.domain : item)));
      toast.success(action === "disable" ? "Domínio desativado." : "Domínio reabilitado (verifique o DNS novamente).");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(domain: PreviewDomainItem): Promise<void> {
    if (busyId) return;
    const confirmed = await confirmAction({
      title: "Remover domínio isolado",
      description: `Remover o domínio isolado ${domain.hostname}? Prévias passarão a usar o domínio fallback.`,
      confirmLabel: "Remover",
      variant: "destructive",
    });
    if (!confirmed) {
      return;
    }
    setBusyId(domain.id);
    try {
      await previewDomainsRequest<{ ok: boolean }>(
        `/api/sites/preview-domains?id=${encodeURIComponent(domain.id)}`,
        { method: "DELETE" },
      );
      setDomains((prev) => prev.filter((item) => item.id !== domain.id));
      toast.success("Domínio removido.");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  }

  async function copyText(value: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`${label} copiado.`);
    } catch {
      toast.error("Não foi possível copiar automaticamente.");
    }
  }

  return (
    <section className="space-y-4 rounded-xl border border-border p-4 sm:p-6">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">Domínios próprios de prévia (isolamento Same-Origin)</h2>
        <p className="text-sm text-muted-foreground">
          Cadastre um subdomínio dedicado (ex.: <code>previas.suaagencia.com.br</code>) para entregar links <code>/p/token</code> sem expor <code>*.vercel.app</code> nem a origem administrativa do painel.
        </p>
      </div>

      <form onSubmit={(event) => void handleCreate(event)} className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className="block flex-1 space-y-1 text-sm">
          <span>Hostname do domínio isolado</span>
          <Input
            maxLength={253}
            value={hostnameInput}
            onChange={(event) => setHostnameInput(event.target.value)}
            placeholder="previas.suaagencia.com.br"
            disabled={submitting}
          />
        </label>
        <Button type="submit" disabled={submitting || !hostnameInput.trim()}>
          {submitting ? "Cadastrando..." : "Cadastrar domínio"}
        </Button>
      </form>

      {loading ? (
        <p role="status" className="text-sm text-muted-foreground">Carregando domínios próprios...</p>
      ) : loadError ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-rose-300">
          <span>{loadError}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => void fetchDomains()}>
            Tentar novamente
          </Button>
        </div>
      ) : domains.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nenhum domínio próprio isolado cadastrado ainda.</p>
      ) : (
        <ul className="space-y-3">
          {domains.map((domain) => {
            const isBusy = busyId === domain.id;
            return (
              <li key={domain.id} className="space-y-3 rounded-lg border border-border p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-semibold">{domain.hostname}</span>
                    <span
                      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${PREVIEW_DOMAIN_STATUS_CLASS[domain.status]}`}
                    >
                      {PREVIEW_DOMAIN_STATUS_LABEL[domain.status]}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => void handleVerify(domain)}
                    >
                      {isBusy ? "Verificando..." : "Verificar DNS"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => void handleToggleDisable(domain)}
                    >
                      {domain.status === "disabled" ? "Reativar" : "Desativar"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => void handleDelete(domain)}
                    >
                      Remover
                    </Button>
                  </div>
                </div>

                <div className="space-y-1.5 rounded-md bg-muted/40 p-3 text-xs">
                  <p className="font-medium text-foreground">Configuração DNS obrigatória (anti-sequestro de subdomínio):</p>
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    <div>
                      <span className="text-muted-foreground">Registro TXT (Host): </span>
                      <code className="break-all font-mono">{domain.dnsInstructions.txtHost}</code>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-muted-foreground">Valor TXT esperado: </span>
                      <code className="break-all font-mono">{domain.verification_token}</code>
                      <button
                        type="button"
                        className="text-primary underline"
                        onClick={() => void copyText(domain.verification_token, "Token TXT")}
                      >
                        Copiar TXT
                      </button>
                    </div>
                  </div>
                  {domain.dnsInstructions.cnameTarget && (
                    <div>
                      <span className="text-muted-foreground">CNAME recomendado: </span>
                      <code className="font-mono">{domain.dnsInstructions.cnameHost}</code>
                      <span className="text-muted-foreground"> → </span>
                      <code className="font-mono">{domain.dnsInstructions.cnameTarget}</code>
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function Integrations({ integrations }: { integrations: Record<string, { configured: boolean; settingsUrl: string }> }): React.JSX.Element {
  return <section className="space-y-3"><h2 className="text-lg font-semibold">Integrações</h2><div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{Object.entries(integrations).map(([name, integration]) => <div key={name} className="rounded-lg border border-border p-4"><h3 className="font-medium">{INTEGRATION_LABELS[name] ?? name}</h3><p className="my-2 text-sm text-muted-foreground">{integration.configured ? "Configuração detectada" : "Configuração pendente"}</p><Link href={integration.settingsUrl} className="text-sm text-primary underline">Configurar integração</Link></div>)}</div><p className="text-xs text-muted-foreground">Presença de configuração não garante conectividade. Credenciais permanecem no servidor e não são exibidas aqui.</p></section>;
}

export function SitesSettings(): React.JSX.Element {
  const { identity, failed, retry } = useSiteIdentity();
  const scope = siteDraftScope(identity, "global-settings");
  if (failed) return <div role="alert" className="space-y-2 p-6"><p>Não foi possível confirmar o acesso. Tente novamente.</p><Button variant="outline" onClick={retry}>Tentar novamente</Button></div>;
  if (!scope) return <p role="status">Confirmando acesso às configurações...</p>;
  return <SettingsEditor key={scope} draftScope={scope} />;
}

function SettingsEditor({ draftScope }: { draftScope: string }): React.JSX.Element {
  const [data, setData] = useState<SettingsResponse | null>(null);
  const [error, setError] = useState("");
  const [settingsDraft, setSettingsDraft] = useSiteDraft(draftScope, "settings");
  const draft = settingsDraft?.values ?? null;
  const prompt = settingsDraft?.prompt ?? null;
  const allowlist = settingsDraft?.allowlist ?? null;
  function setDraft(values: WebsiteSettings | null): void { setSettingsDraft((prev) => ({ prompt: prev?.prompt ?? null, allowlist: prev?.allowlist ?? null, values })); }
  function setPrompt(value: string | null): void { setSettingsDraft((prev) => ({ values: prev?.values ?? null, allowlist: prev?.allowlist ?? null, prompt: value })); }
  function setAllowlist(value: string | null): void { setSettingsDraft((prev) => ({ values: prev?.values ?? null, prompt: prev?.prompt ?? null, allowlist: value })); }
  const [models, setModels] = useState<WebsiteModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const { models: aiModels, loading: aiModelsLoading } = useAiModels();
  const [busy, setBusy] = useState(false);
  const dirty = Boolean(draft || prompt !== null || allowlist !== null);
  useDraftUnloadWarning(dirty);

  const load = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const response = await apiJson<SettingsResponse>("/api/sites/settings", { signal });
      if (signal?.aborted) return;
      setData(response); setError("");
      if (!response.isAdmin) return;
      setModelsLoading(true);
      try {
        const catalogue = await apiJson<{ models: WebsiteModel[] }>("/api/sites/models?refresh=true&all=true", { signal });
        if (!signal?.aborted) setModels(catalogue.models);
      } finally {
        if (!signal?.aborted) setModelsLoading(false);
      }
    } catch (err) { if (!signal?.aborted) { setError(errorMessage(err)); toast.error(errorMessage(err)); } }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!data?.isAdmin || busy) return;
    const values = draft ?? data.settings;
    const ids = (allowlist ?? values.model_allowlist.join("\n")).split(/[\n,]/).map((id) => id.trim()).filter(Boolean);
    if (ids.length > 100 || ids.some((id) => !/^[a-zA-Z0-9][a-zA-Z0-9/_.:+-]{0,199}$/.test(id))) {
      toast.error("Informe até 100 IDs de modelos válidos, separados por linha."); return;
    }
    setBusy(true);
    try {
      const { creative_prompt: creativePrompt, ...settings } = values;
      const response = await apiJson<{ settings: WebsiteSettings }>("/api/sites/settings", jsonBody({ ...settings, model_allowlist: ids }, "PATCH"));
      setData((prev) => prev ? { ...prev, settings: { ...response.settings, creative_prompt: response.settings.creative_prompt ?? creativePrompt } } : prev);
      setDraft(null); setAllowlist(null); toast.success("Configurações salvas.");
      await load();
    } catch (err) { toast.error(errorMessage(err)); }
    finally { setBusy(false); }
  }

  async function promptOperation(body: Record<string, unknown>, successMessage: string): Promise<void> {
    if (!data?.isAdmin || busy) return;
    setBusy(true);
    try {
      const { promptVersion } = await apiJson<{ promptVersion: WebsitePromptVersion }>("/api/sites/settings/prompts", jsonBody(body));
      setData((prev) => prev ? { ...prev, settings: { ...prev.settings, creative_prompt: promptVersion.prompt }, promptVersions: [promptVersion, ...prev.promptVersions] } : prev);
      setPrompt(null); toast.success(successMessage);
    } catch (err) { toast.error(errorMessage(err)); }
    finally { setBusy(false); }
  }

  if (!data) return <div role={error ? "alert" : "status"} className="space-y-3">{error || "Carregando configurações..."}{error && <Button variant="outline" onClick={() => void load()}>Tentar novamente</Button>}</div>;
  if (!data.isAdmin) return <div className="space-y-8">
    <section className="space-y-3 rounded-xl border border-border p-6"><h2 className="font-semibold">Configurações globais são exclusivas do administrador</h2><p className="text-sm text-muted-foreground">Limites globais, prompt criativo e integrações são administrados pelo administrador da plataforma. As configurações de cada site (contexto, modelo, CTA e skills) ficam no painel do projeto, disponíveis para você.</p><Link href="/sites" className="text-primary underline">Ir para Meus Sites e abrir os ajustes de um projeto</Link></section>
    <Integrations integrations={data.integrations} />
    <PreviewDomainsSection />
  </div>;
  const values = draft ?? data.settings;
  const promptValue = prompt ?? data.settings.creative_prompt;
  function change(patch: Partial<WebsiteSettings>): void { setDraft({ ...(draft ?? values), ...patch }); }
  const compatibleAutonomousModels = aiModels.filter(
    (m) =>
      m.id !== "gateway:deepseek-chat" &&
      m.id !== "gateway:deepseek-reasoner" &&
      !m.id.startsWith("gateway:deepseek-") &&
      m.supportsTools !== false,
  );

  return <div className="space-y-8">
    {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm"><p>{error}</p><Button variant="outline" disabled={busy} onClick={() => void load()}>Atualizar integrações e modelos</Button></div>}
    <Integrations integrations={data.integrations} />
    <PreviewDomainsSection />
    <form onSubmit={(event) => void save(event)} className="space-y-5 rounded-xl border border-border p-4 sm:p-6">
      <h2 className="text-lg font-semibold">Limites e modelos globais</h2>
      <fieldset disabled={busy} className="space-y-5">
        <legend className="sr-only">Configuração global do Site Studio</legend>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{LIMITS.map(([key, label, max]) => <label key={key} className="block space-y-1 text-sm">{label}<Input type="number" required min={0} max={max} step={1} value={Number.isNaN(values[key]) ? "" : values[key]} onChange={(event) => change({ [key]: event.target.valueAsNumber })} /></label>)}</div>
        <div className="grid gap-4 sm:grid-cols-2">
          {(["quality_model", "economy_model"] as const).map((key) => {
            const openRouterFree = models.filter((m) => m.supportsTools && m.isFree && (!m.provider || m.provider === "openrouter"));
            const gatewayModels = models.filter((m) => m.supportsTools && (m.provider === "gateway" || m.id.startsWith("gateway:")));
            const geminiModels = models.filter((m) => m.supportsTools && (m.provider === "gemini" || m.id.startsWith("gemini:")));
            const nvidiaModels = models.filter((m) => m.supportsTools && (m.provider === "nvidia" || m.id.startsWith("nvidia:")));
            const openRouterPaid = models.filter(
              (m) =>
                m.supportsTools &&
                !m.isFree &&
                !m.id.startsWith("gateway:") &&
                !m.id.startsWith("gemini:") &&
                !m.id.startsWith("nvidia:") &&
                m.provider !== "nvidia",
            );

            return (
              <label key={key} className="space-y-1 text-sm">
                <span className="flex items-center justify-between">
                  <span>{key === "quality_model" ? "Modelo de qualidade" : "Modelo econômico"}</span>
                  {modelsLoading && <span className="text-xs text-muted-foreground animate-pulse">Sincronizando modelos...</span>}
                </span>
                <select className={selectClass} value={values[key]} onChange={(event) => change({ [key]: event.target.value })}>
                  <option value="">Seleção automática do servidor</option>
                  {values[key] && !models.some((model) => model.id === values[key]) && (
                    <option value={values[key]}>{values[key]} (fora do catálogo atual)</option>
                  )}
                  {nvidiaModels.length > 0 && (
                    <optgroup label="NVIDIA NIM">
                      {nvidiaModels.map((model) => (
                        <option key={model.id} value={model.id}>{model.name}</option>
                      ))}
                    </optgroup>
                  )}
                  {openRouterFree.length > 0 && (
                    <optgroup label="⭐ OpenRouter (Gratuitos)">
                      {openRouterFree.map((model) => (
                        <option key={model.id} value={model.id}>{model.name}</option>
                      ))}
                    </optgroup>
                  )}
                  {gatewayModels.length > 0 && (
                    <optgroup label="🔑 Gateway de Assinatura (Contas Conectadas)">
                      {gatewayModels.map((model) => (
                        <option key={model.id} value={model.id}>{model.name}</option>
                      ))}
                    </optgroup>
                  )}
                  {geminiModels.length > 0 && (
                    <optgroup label="✨ Google Gemini">
                      {geminiModels.map((model) => (
                        <option key={model.id} value={model.id}>{model.name}</option>
                      ))}
                    </optgroup>
                  )}
                  {openRouterPaid.length > 0 && (
                    <optgroup label="🌐 OpenRouter (Geral)">
                      {openRouterPaid.map((model) => (
                        <option key={model.id} value={model.id}>{model.name}</option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </label>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">Catálogo atualizado em tempo real: modelos gratuitos do OpenRouter no topo, Gateway de assinatura, NVIDIA NIM e Google Gemini.</p>
        <div className="space-y-4 border-t border-border pt-5">
          <div className="space-y-1">
            <h3 className="text-base font-semibold">Prévias Autônomas (OpenCode + Skill Impeccable)</h3>
            <p className="text-xs text-muted-foreground">
              Define os modelos do motor autônomo usando diretamente as APIs e contas conectadas em Configurações (OpenRouter, Gemini, NVIDIA, Gateway e Combos — sem 9Router). Modelos DeepSeek internos sem ferramentas/visão são ocultados automaticamente.
            </p>
          </div>
          {aiModelsLoading && (
            <p className="text-xs text-muted-foreground animate-pulse">Sincronizando modelos disponíveis da conta...</p>
          )}
          <div className="grid gap-4 sm:grid-cols-3">
            {([
              ["autonomous_build_model", "Modelo de Geração (OpenCode Build)", "Automático (modelo padrão do sistema)"],
              ["autonomous_repair_model", "Modelo de Reparo (OpenCode Repair)", "Mesmo do Modelo de Geração"],
              ["autonomous_qa_model", "Modelo de Auditoria Visual (QA)", "Mesmo do Modelo de Geração"],
            ] as const).map(([key, label, emptyLabel]) => {
              const val = values[key] ?? "";
              const isSavedMissing = Boolean(val) && !compatibleAutonomousModels.some((m) => m.id === val);
              return (
                <label key={key} className="space-y-1 text-sm">
                  <span>{label}</span>
                  <select
                    className={selectClass}
                    value={val}
                    onChange={(event) => change({ [key]: event.target.value })}
                  >
                    <option value="">{emptyLabel}</option>
                    {isSavedMissing && (
                      <option value={val}>{val} (modelo salvo)</option>
                    )}
                    <ModelOptions models={compatibleAutonomousModels} />
                  </select>
                </label>
              );
            })}
          </div>
        </div>
        <label className="block space-y-1 text-sm">Modelos permitidos (um ID por linha)<Textarea rows={4} value={allowlist ?? values.model_allowlist.join("\n")} onChange={(event) => setAllowlist(event.target.value)} /><span className="text-xs text-muted-foreground">Vazio mantém a política padrão do servidor. O catálogo atual já é filtrado por esta lista.</span></label>
        <label className="flex items-center gap-2 text-sm"><input className="size-4 accent-primary" type="checkbox" checked={values.image_generation_enabled} onChange={(event) => change({ image_generation_enabled: event.target.checked })} />Permitir geração de imagens</label>
        <label className="block space-y-1 text-sm">ID do modelo de imagens<Input maxLength={200} pattern="[a-zA-Z0-9][a-zA-Z0-9\/_.:+\-]{0,199}" value={values.image_model} onChange={(event) => change({ image_model: event.target.value })} /><span className="text-xs text-muted-foreground">O catálogo de código não informa modelos de geração de imagens. Use um ID confirmado pelo provedor.</span></label>
        <label className="block space-y-1 text-sm">Domínio base<Input maxLength={253} value={values.base_domain} onChange={(event) => change({ base_domain: event.target.value.trim() })} placeholder="sites.suaempresa.com.br" /><span className="text-xs text-muted-foreground">Somente o domínio, sem protocolo ou caminho.</span></label>
      </fieldset>
      <Button type="submit" disabled={busy || (!draft && allowlist === null)}>{busy ? "Salvando..." : "Salvar configurações"}</Button>
    </form>
    <section className="space-y-4 rounded-xl border border-border p-4 sm:p-6"><h2 className="text-lg font-semibold">Prompt criativo global</h2><p className="text-sm text-muted-foreground">A direção criativa não substitui as regras de segurança do agente. Cada salvamento cria uma versão nova.</p>
      <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void promptOperation({ prompt: promptValue }, "Nova versão do prompt salva."); }}>
        <label className="block space-y-1 text-sm">Instruções criativas<Textarea required maxLength={12000} rows={10} disabled={busy} value={promptValue} onChange={(event) => setPrompt(event.target.value)} /></label>
        <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy || !promptValue.trim() || promptValue === data.settings.creative_prompt}>Salvar nova versão</Button><Button type="button" variant="outline" disabled={busy || prompt === null} onClick={() => setPrompt(null)}>Descartar edições</Button><Button type="button" variant="outline" disabled={busy} onClick={async () => {
          const confirmed = await confirmAction({
            title: "Restaurar prompt padrão",
            description: "Criar uma nova versão com o prompt padrão do servidor? O histórico será preservado.",
            confirmLabel: "Restaurar padrão",
          });
          if (confirmed) void promptOperation({ reset: true }, "Prompt restaurado ao padrão do servidor.");
        }}>Restaurar padrão</Button></div>
      </form>
      <h3 className="font-medium">Histórico do prompt</h3>{data.promptVersions.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma versão personalizada salva.</p> : <ul className="space-y-3">{data.promptVersions.map((version) => <li key={version.id} className="rounded-lg border border-border p-3"><details><summary className="cursor-pointer text-sm">Versão {version.version} · {formatRelative(version.created_at)}</summary><p className="mt-3 whitespace-pre-wrap break-words text-sm text-muted-foreground">{version.prompt}</p></details><Button className="mt-3" size="sm" variant="outline" disabled={busy || version.prompt === data.settings.creative_prompt} onClick={async () => {
        const confirmed = await confirmAction({
          title: "Restaurar versão",
          description: "Restaurar esta versão como a versão atual? Uma nova versão será criada e o histórico será preservado.",
          confirmLabel: "Restaurar esta versão",
        });
        if (confirmed) void promptOperation({ restore_version_id: version.id }, "Versão restaurada como nova.");
      }}>Restaurar esta versão</Button></li>)}</ul>}
    </section>
  </div>;
}
