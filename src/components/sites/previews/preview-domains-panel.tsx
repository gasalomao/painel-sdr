"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { AlertTriangle, Copy, Globe, Loader2, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import styles from "@/app/sites/sites.module.css";
import { Button } from "@/components/ui/button";
import { confirmAction } from "@/components/ui/confirm-dialog";
import {
  extractErrorMessage,
  jsonInit,
  sitesApiRequest,
  type PreviewDomainItem,
  type PreviewDomainStatus,
} from "./types";

const DOMAIN_STATUS_LABEL: Record<PreviewDomainStatus, string> = {
  pending: "Aguardando verificação",
  verified: "Verificado e ativo",
  failed: "Falha na verificação DNS",
  disabled: "Desativado",
};

const DOMAIN_STATUS_CLASS: Record<PreviewDomainStatus, string> = {
  pending: styles.statusWait,
  verified: styles.statusReady,
  failed: styles.statusFailed,
  disabled: styles.originTag,
};

export function PreviewDomainsPanel(): React.JSX.Element {
  const [domains, setDomains] = useState<PreviewDomainItem[]>([]);
  const [hostnameInput, setHostnameInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const fetchDomains = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setLoading(true);
    try {
      const res = await sitesApiRequest<{ ok: boolean; domains: PreviewDomainItem[] }>(
        "/api/sites/preview-domains",
        { signal },
      );
      if (!signal?.aborted) {
        setDomains(Array.isArray(res.domains) ? res.domains : []);
        setLoadError("");
      }
    } catch (err) {
      if (!signal?.aborted) {
        setLoadError(extractErrorMessage(err, "Não foi possível carregar os domínios próprios."));
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => fetchDomains(controller.signal));
    return () => controller.abort();
  }, [fetchDomains]);

  async function handleCreate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const clean = hostnameInput.trim().toLowerCase();
    if (!clean || submitting) return;
    setSubmitting(true);
    try {
      const res = await sitesApiRequest<{ ok: boolean; domain: PreviewDomainItem }>(
        "/api/sites/preview-domains",
        jsonInit({ hostname: clean }, "POST"),
      );
      setDomains((prev) => [res.domain, ...prev]);
      setHostnameInput("");
      toast.success("Domínio cadastrado. Publique o registro TXT e clique em Verificar DNS.");
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível cadastrar o domínio."));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleVerify(domain: PreviewDomainItem): Promise<void> {
    if (busyId) return;
    setBusyId(domain.id);
    try {
      const res = await sitesApiRequest<{
        ok: boolean;
        verified?: boolean;
        domain: PreviewDomainItem;
        error?: string;
      }>("/api/sites/preview-domains", jsonInit({ id: domain.id, action: "verify" }, "PATCH"));
      setDomains((prev) => prev.map((item) => (item.id === domain.id ? res.domain : item)));
      if (res.verified) {
        toast.success(`Domínio ${domain.hostname} verificado e ativo para prévias isoladas.`);
      } else {
        toast.error(res.error || "Registro TXT ainda não propagado. Tente novamente em instantes.");
      }
    } catch (err) {
      toast.error(extractErrorMessage(err, "Falha ao verificar DNS."));
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleDisable(domain: PreviewDomainItem): Promise<void> {
    if (busyId) return;
    const action = domain.status === "disabled" ? "enable" : "disable";
    setBusyId(domain.id);
    try {
      const res = await sitesApiRequest<{ ok: boolean; domain: PreviewDomainItem }>(
        "/api/sites/preview-domains",
        jsonInit({ id: domain.id, action }, "PATCH"),
      );
      setDomains((prev) => prev.map((item) => (item.id === domain.id ? res.domain : item)));
      toast.success(
        action === "disable"
          ? "Domínio desativado."
          : "Domínio reativado. Verifique o DNS novamente para publicar.",
      );
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível atualizar o domínio."));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(domain: PreviewDomainItem): Promise<void> {
    if (busyId) return;
    const confirmed = await confirmAction({
      title: "Remover domínio isolado",
      description: `Remover o domínio isolado ${domain.hostname}? Novas prévias voltarão a usar o domínio padrão.`,
      confirmLabel: "Remover",
      variant: "destructive",
    });
    if (!confirmed) return;

    setBusyId(domain.id);
    try {
      await sitesApiRequest<{ ok: boolean }>(
        `/api/sites/preview-domains?id=${encodeURIComponent(domain.id)}`,
        { method: "DELETE" },
      );
      setDomains((prev) => prev.filter((item) => item.id !== domain.id));
      toast.success("Domínio removido.");
    } catch (err) {
      toast.error(extractErrorMessage(err, "Não foi possível remover o domínio."));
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
    <div className="space-y-4">
      <div className="space-y-1">
        <h3 className="m-0 flex items-center gap-2 text-sm font-semibold text-[#edf2ee]">
          <Globe className="size-4 text-[#8fd8b6]" aria-hidden="true" />
          <span>Subdomínios próprios isolados (Same-Origin)</span>
        </h3>
        <p className="m-0 max-w-[68ch] text-xs leading-relaxed text-[#a5b1a8]">
          Cadastre um subdomínio dedicado (ex.: <code className={styles.monoCode}>previas.suaagencia.com.br</code>) para entregar links <code className={styles.monoCode}>/p/token</code> sem expor <code className={styles.monoCode}>*.vercel.app</code> nem a origem do painel.
        </p>
      </div>

      <form onSubmit={(event) => void handleCreate(event)} className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className={`${styles.field} flex-1`}>
          <label htmlFor="preview-domain-hostname">Hostname do subdomínio</label>
          <input
            id="preview-domain-hostname"
            type="text"
            maxLength={253}
            value={hostnameInput}
            onChange={(event) => setHostnameInput(event.target.value)}
            placeholder="previas.suaagencia.com.br"
            disabled={submitting}
            className="px-3"
          />
        </div>
        <Button type="submit" disabled={submitting || !hostnameInput.trim()}>
          {submitting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
          <span>{submitting ? "Cadastrando..." : "Cadastrar domínio"}</span>
        </Button>
      </form>

      {loading ? (
        <div role="status" aria-label="Carregando domínios" className="space-y-2">
          <div className={styles.skeletonBar} style={{ width: "60%", height: "16px" }} />
          <div className={styles.skeletonBar} style={{ width: "100%", height: "54px" }} />
        </div>
      ) : loadError ? (
        <div role="alert" className={styles.errorBanner}>
          <div className={styles.errorBannerCopy}>
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{loadError}</span>
          </div>
          <Button type="button" variant="outline" onClick={() => void fetchDomains()}>
            Tentar novamente
          </Button>
        </div>
      ) : domains.length === 0 ? (
        <p className="m-0 text-xs text-[#a5b1a8]">
          Nenhum domínio próprio cadastrado ainda. Sem subdomínio verificado, os links usam a URL padrão do painel.
        </p>
      ) : (
        <ul className={styles.domainList}>
          {domains.map((domain) => {
            const isBusy = busyId === domain.id;
            return (
              <li key={domain.id} className={styles.domainItem}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <code className={`${styles.monoCode} font-semibold text-[#edf2ee]`}>{domain.hostname}</code>
                    <span className={`${styles.statusPill} ${DOMAIN_STATUS_CLASS[domain.status]}`}>
                      {DOMAIN_STATUS_LABEL[domain.status]}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className={styles.actionBtn}
                      disabled={isBusy}
                      onClick={() => void handleVerify(domain)}
                    >
                      {isBusy ? (
                        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <RefreshCw className="size-3.5" aria-hidden="true" />
                      )}
                      <span>{isBusy ? "Verificando..." : "Verificar DNS"}</span>
                    </button>

                    <button
                      type="button"
                      className={styles.actionBtn}
                      disabled={isBusy}
                      onClick={() => void handleToggleDisable(domain)}
                    >
                      <span>{domain.status === "disabled" ? "Reativar" : "Desativar"}</span>
                    </button>

                    <button
                      type="button"
                      className={styles.actionBtn}
                      disabled={isBusy}
                      onClick={() => void handleDelete(domain)}
                      aria-label={`Remover domínio ${domain.hostname}`}
                    >
                      <Trash2 className="size-3.5 text-[#fda4af]" aria-hidden="true" />
                      <span>Remover</span>
                    </button>
                  </div>
                </div>

                <div className={styles.dnsBox}>
                  <span className="inline-flex items-center gap-1.5 font-medium text-[#edf2ee]">
                    <ShieldCheck className="size-3.5 text-[#6ee7b7]" aria-hidden="true" />
                    <span>Registros DNS obrigatórios (anti-sequestro de subdomínio)</span>
                  </span>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div>
                      <span className="text-[#a5b1a8]">Host TXT: </span>
                      <code>{domain.dnsInstructions.txtHost}</code>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[#a5b1a8]">Valor TXT: </span>
                      <code>{domain.verification_token}</code>
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 text-xs font-medium text-[#6ee7b7] underline"
                        onClick={() => void copyText(domain.verification_token, "Valor TXT")}
                      >
                        <Copy className="size-3" aria-hidden="true" />
                        <span>Copiar TXT</span>
                      </button>
                    </div>
                  </div>
                  {domain.dnsInstructions.cnameTarget && (
                    <div>
                      <span className="text-[#a5b1a8]">CNAME: </span>
                      <code>{domain.dnsInstructions.cnameHost}</code>
                      <span className="text-[#a5b1a8]"> → </span>
                      <code>{domain.dnsInstructions.cnameTarget}</code>
                    </div>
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
