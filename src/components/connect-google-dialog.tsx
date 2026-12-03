"use client";

/**
 * Modal de conexão Google Calendar em 1 clique no /calendario.
 * Conecta no Google, ativa MCP + sincronização + scheduler automaticamente
 * e permite aplicar em todos os agentes da conta ou reaproveitar conta já logada.
 */

import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Bot,
  CalendarDays,
  Check,
  CheckCircle2,
  Copy,
  KeyRound,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { openGoogleCalendarOAuth } from "@/lib/google-oauth-popup";

type Agent = {
  id: number;
  name: string;
  google_connected?: boolean;
  google_email?: string | null;
};

type OAuthAdminStatus = {
  configured: boolean;
  source: "env" | "app_settings" | "none";
  client_id_preview: string | null;
  redirect_uri: string;
};

export function ConnectGoogleDialog({
  open,
  onOpenChange,
  agents,
  isAdmin = false,
  platformConfigured,
  onConnected,
  onDisconnected,
  onAccountSynced,
  onPlatformConfigured,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  agents: Agent[];
  isAdmin?: boolean;
  platformConfigured?: boolean;
  onConnected?: (agentId: number, mode?: "popup" | "redirect") => void;
  onDisconnected?: () => void;
  onAccountSynced?: (email: string | null) => void;
  onPlatformConfigured?: () => void;
}) {
  const [agentId, setAgentId] = useState<string>("");
  const [applyAllAgents, setApplyAllAgents] = useState<boolean>(true);
  const [json, setJson] = useState("");
  const [saving, setSaving] = useState(false);
  const [syncingAccount, setSyncingAccount] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<"input" | "authorizing">("input");

  // Estado opcional de setup centralizado (exclusivo para Admin)
  const [adminStatus, setAdminStatus] = useState<OAuthAdminStatus | null>(null);
  const [adminClientId, setAdminClientId] = useState("");
  const [adminClientSecret, setAdminClientSecret] = useState("");
  const [savingAdminOAuth, setSavingAdminOAuth] = useState(false);
  const [copiedUri, setCopiedUri] = useState(false);

  const anyConnectedAgent = agents.find((a) => a.google_connected) || null;
  const selectedAgent = agents.find((a) => String(a.id) === agentId) || null;
  const hasPlatformCreds = adminStatus ? adminStatus.configured : platformConfigured !== false;

  useEffect(() => {
    if (!open) return;
    const defaultAgent = agents.find((a) => !a.google_connected) || agents[0];
    setAgentId(defaultAgent?.id ? String(defaultAgent.id) : "");
    setApplyAllAgents(agents.length <= 1 || !agents.some((a) => a.google_connected));
    setJson("");
    setError(null);
    setStep("input");
    setAdminClientId("");
    setAdminClientSecret("");
  }, [open, agents]);

  useEffect(() => {
    if (!open || !isAdmin) return;
    let cancelled = false;
    fetch("/api/config/google-oauth", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d?.ok) {
          setAdminStatus({
            configured: Boolean(d.configured),
            source: d.source || "none",
            client_id_preview: d.client_id_preview || null,
            redirect_uri: d.redirect_uri || "",
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, isAdmin]);

  async function disconnect() {
    if (!agentId) return;
    setError(null);
    setDisconnecting(true);
    try {
      const r = await fetch("/api/calendario/connect-google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: Number(agentId),
          action: "disconnect",
        }),
      });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || "Erro ao desconectar");
      onDisconnected?.();
      onConnected?.(Number(agentId));
      onOpenChange(false);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Erro ao desconectar");
    } finally {
      setDisconnecting(false);
    }
  }

  async function syncFromConnectedAgent() {
    if (!anyConnectedAgent || !agentId) return;
    setError(null);
    setSyncingAccount(true);
    try {
      const r = await fetch("/api/calendario/connect-google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sync_account",
          agent_id: Number(agentId),
          source_agent_id: anyConnectedAgent.id,
          apply_all_agents: agents.length > 1 ? applyAllAgents : false,
        }),
      });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || "Erro ao reaproveitar conta conectada");
      onAccountSynced?.(d.email || anyConnectedAgent.google_email || null);
      onOpenChange(false);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Erro ao aplicar conta Google");
    } finally {
      setSyncingAccount(false);
    }
  }

  async function connect() {
    setError(null);
    setSaving(true);
    const out = await openGoogleCalendarOAuth({
      agentId: agentId ? Number(agentId) : null,
      autoCreateAgent: agents.length === 0,
      applyAllAgents: agents.length > 1 ? applyAllAgents : true,
      returnTo: "/calendario",
      googleCredentialsJson: json.trim() ? json.trim() : undefined,
    });
    setSaving(false);

    if (!out.ok) {
      setError(out.error || "Não foi possível iniciar a conexão com o Google");
      setStep("input");
      return;
    }

    if (out.mode === "popup") {
      setStep("authorizing");
    }
    if (out.agentId) {
      onConnected?.(out.agentId, out.mode);
    }
  }

  async function savePlatformCredentials() {
    if (!adminClientId.trim() || !adminClientSecret.trim()) {
      setError("Preencha o Client ID e o Client Secret do Google Cloud.");
      return;
    }
    setError(null);
    setSavingAdminOAuth(true);
    try {
      const r = await fetch("/api/config/google-oauth", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: adminClientId.trim(),
          client_secret: adminClientSecret.trim(),
        }),
      });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || "Falha ao salvar credenciais");
      setAdminStatus({
        configured: Boolean(d.configured),
        source: d.source || "app_settings",
        client_id_preview: d.client_id_preview || null,
        redirect_uri: d.redirect_uri || "",
      });
      setAdminClientId("");
      setAdminClientSecret("");
      onPlatformConfigured?.();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Erro ao salvar credenciais");
    } finally {
      setSavingAdminOAuth(false);
    }
  }

  function copyRedirectUri() {
    const uri =
      adminStatus?.redirect_uri ||
      (typeof window !== "undefined" ? `${window.location.origin}/api/auth/callback/google` : "");
    if (!uri) return;
    navigator.clipboard?.writeText(uri).catch(() => {});
    setCopiedUri(true);
    setTimeout(() => setCopiedUri(false), 1800);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[90vh] flex flex-col p-0 gap-0 bg-[#181d19] border-[#303a32] text-[#edf2ee]">
        <DialogTitle className="flex items-center gap-2.5 px-6 pt-5 pb-4 shrink-0 border-b border-[#303a32] text-base font-semibold text-[#edf2ee]">
          <span className="w-8 h-8 rounded-lg bg-[#222a24] border border-[#3b483e] flex items-center justify-center shrink-0">
            <CalendarDays className="w-4 h-4 text-[#6ee7b7]" />
          </span>
          Conectar Google Calendar
        </DialogTitle>

        {step === "authorizing" ? (
          <div className="space-y-4 p-6">
            <div className="flex items-start gap-3 p-4 bg-[#222a24] border border-[#3b483e] rounded-xl">
              <Loader2 className="w-5 h-5 text-[#6ee7b7] animate-spin shrink-0 mt-0.5" />
              <div className="text-sm leading-relaxed">
                <p className="font-semibold text-[#edf2ee]">Aguardando autorização no Google</p>
                <p className="text-xs text-[#a5b1a8] mt-1">
                  Conclua a aprovação na janela aberta do Google. Assim que confirmar, o sistema
                  ativa o agendamento pela IA (MCP) e sincroniza sua agenda automaticamente.
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setStep("input")}
                className="border-[#3b483e] bg-[#1d251f] text-[#edf2ee] hover:bg-[#2b3930]"
              >
                Voltar
              </Button>
              <Button
                type="button"
                onClick={() => onOpenChange(false)}
                className="bg-[#6ee7b7] text-[#10251b] font-semibold hover:bg-[#91efcb]"
              >
                Fechar
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4 min-h-0">
              {agents.length === 0 ? (
                <div className="p-3.5 rounded-xl bg-[#222a24] border border-[#3b483e] text-xs text-[#d5dfd8] leading-relaxed">
                  Você ainda não criou um agente nesta conta. Ao clicar em{" "}
                  <strong className="text-[#edf2ee]">Criar agente e conectar</strong>, criamos o{" "}
                  <strong className="text-[#edf2ee]">Agente Principal</strong> e conectamos sua agenda em 1 clique.
                </div>
              ) : (
                <div className="space-y-2">
                  <label className="text-xs font-medium text-[#c5d2c8] block">
                    Selecione o agente
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {agents.map((a) => {
                      const selected = agentId === String(a.id);
                      return (
                        <button
                          key={a.id}
                          type="button"
                          onClick={() => setAgentId(String(a.id))}
                          className={cn(
                            "flex items-center gap-2.5 px-3 py-2.5 rounded-lg border text-left transition-colors min-h-[52px]",
                            selected
                              ? "bg-[#223228] border-[#6ee7b7] text-[#edf2ee]"
                              : "bg-[#1d251f] border-[#303a32] text-[#a5b1a8] hover:border-[#425447] hover:text-[#edf2ee]",
                          )}
                        >
                          <div
                            className={cn(
                              "w-8 h-8 rounded-md flex items-center justify-center shrink-0",
                              selected ? "bg-[#6ee7b7]/15 text-[#6ee7b7]" : "bg-[#262e28] text-[#a5b1a8]",
                            )}
                          >
                            <Bot className="w-4 h-4" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-semibold truncate text-[#edf2ee]">{a.name}</div>
                            <div className="text-[11px] flex items-center gap-1 mt-0.5">
                              {a.google_connected ? (
                                <span className="text-[#6ee7b7] flex items-center gap-1 truncate">
                                  <CheckCircle2 className="w-3 h-3 shrink-0" />
                                  <span className="truncate">{a.google_email || "Conectado"}</span>
                                </span>
                              ) : (
                                <span className="text-[#a5b1a8]">Não conectado</span>
                              )}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {agents.length > 1 && (
                <label className="flex items-start gap-2.5 p-3 rounded-lg bg-[#1d251f] border border-[#303a32] cursor-pointer text-xs text-[#d5dfd8]">
                  <input
                    type="checkbox"
                    checked={applyAllAgents}
                    onChange={(e) => setApplyAllAgents(e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-[#6ee7b7]"
                  />
                  <span>
                    <strong className="block text-[#edf2ee]">
                      Aplicar esta agenda em todos os {agents.length} agentes da conta
                    </strong>
                    <span className="text-[11px] text-[#a5b1a8]">
                      Ativa automaticamente agendamentos por IA (MCP) e sincronização em toda a conta.
                    </span>
                  </span>
                </label>
              )}

              {selectedAgent && !selectedAgent.google_connected && anyConnectedAgent && (
                <div className="p-3 bg-[#1d251f] border border-[#3b483e] rounded-lg flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-[#edf2ee]">
                      Conta já conectada em {anyConnectedAgent.name}
                    </p>
                    <p className="text-[11px] text-[#a5b1a8] truncate">
                      {anyConnectedAgent.google_email || "Aplique com 1 clique sem abrir o Google novamente."}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    onClick={syncFromConnectedAgent}
                    disabled={syncingAccount || saving}
                    className="bg-[#2b3930] border border-[#3b483e] text-[#6ee7b7] hover:bg-[#35483c] shrink-0"
                  >
                    {syncingAccount ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5 mr-1" />
                    )}
                    Usar mesma conta
                  </Button>
                </div>
              )}

              {selectedAgent?.google_connected && (
                <div className="p-3 bg-[#1d2b23] border border-[#355442] rounded-lg flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-[#6ee7b7] flex items-center gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5" /> Google conectado e MCP ativo
                    </p>
                    <p className="text-[11px] text-[#c5d2c8] truncate mt-0.5">
                      {selectedAgent.google_email ? `Conta: ${selectedAgent.google_email}` : "Pronto para agendamento automático"}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={disconnect}
                    disabled={disconnecting}
                    className="text-xs text-[#edb0b9] hover:text-[#ffd2d7] hover:bg-[#3a2024] min-h-[34px] px-2.5 shrink-0"
                  >
                    {disconnecting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Desconectar"}
                  </Button>
                </div>
              )}

              {!hasPlatformCreds && !isAdmin && (
                <div className="p-3 rounded-lg bg-[#2a1b1d] border border-[#7f3f47] text-xs text-[#f0b7be] leading-relaxed">
                  A integração global com o Google ainda não foi ativada pelo administrador. Solicite a liberação ou informe suas credenciais em Configuração avançada abaixo.
                </div>
              )}

              {isAdmin && (
                <details
                  open={adminStatus !== null && !adminStatus.configured}
                  className="pt-2 border-t border-[#303a32] text-xs"
                >
                  <summary className="text-xs text-[#a5b1a8] hover:text-[#edf2ee] cursor-pointer select-none py-1 flex items-center gap-1.5">
                    <KeyRound className="w-3.5 h-3.5 text-[#6ee7b7]" />
                    Credenciais OAuth da plataforma (Admin)
                    {adminStatus?.configured && (
                      <span className="ml-auto text-[11px] text-[#6ee7b7]">
                        Ativo ({adminStatus.source === "env" ? "env" : "banco"})
                      </span>
                    )}
                  </summary>
                  <div className="mt-2.5 space-y-2.5 p-3 rounded-lg bg-[#141916] border border-[#303a32]">
                    <div className="flex items-center justify-between gap-2 text-[11px] text-[#a5b1a8]">
                      <span className="truncate">
                        URI de redirecionamento:{" "}
                        <code className="text-[#d5dfd8] font-mono">
                          {adminStatus?.redirect_uri || "/api/auth/callback/google"}
                        </code>
                      </span>
                      <button
                        type="button"
                        onClick={copyRedirectUri}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded border border-[#3b483e] bg-[#1d251f] text-[#edf2ee] hover:bg-[#2b3930] shrink-0"
                      >
                        {copiedUri ? <Check className="w-3 h-3 text-[#6ee7b7]" /> : <Copy className="w-3 h-3" />}
                        {copiedUri ? "Copiado" : "Copiar URI"}
                      </button>
                    </div>
                    {adminStatus?.client_id_preview && (
                      <p className="text-[11px] text-[#a5b1a8]">
                        Client ID atual: <code className="text-[#d5dfd8] font-mono">{adminStatus.client_id_preview}</code>
                      </p>
                    )}
                    <div className="grid grid-cols-1 gap-2">
                      <Input
                        value={adminClientId}
                        onChange={(e) => setAdminClientId(e.target.value)}
                        placeholder="Google OAuth Client ID (xxx.apps.googleusercontent.com)"
                        className="h-9 text-xs bg-[#101411] border-[#3b483e] text-[#edf2ee]"
                      />
                      <Input
                        type="password"
                        value={adminClientSecret}
                        onChange={(e) => setAdminClientSecret(e.target.value)}
                        placeholder="Google OAuth Client Secret"
                        className="h-9 text-xs bg-[#101411] border-[#3b483e] text-[#edf2ee]"
                      />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      onClick={savePlatformCredentials}
                      disabled={savingAdminOAuth}
                      className="w-full bg-[#2b3930] border border-[#3b483e] text-[#edf2ee] hover:bg-[#35483c]"
                    >
                      {savingAdminOAuth && <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />}
                      Salvar credenciais globais (libera 1-clique para todos clientes)
                    </Button>
                  </div>
                </details>
              )}

              <details className="pt-2 border-t border-[#303a32] text-xs">
                <summary className="text-[11px] text-[#a5b1a8] hover:text-[#edf2ee] cursor-pointer select-none py-1 transition-colors">
                  Configuração avançada (usar JSON próprio do Google Cloud)
                </summary>
                <div className="mt-2 space-y-1.5">
                  <label className="text-[11px] font-medium text-[#c5d2c8] block">
                    OAuth Web Client JSON
                  </label>
                  <Textarea
                    value={json}
                    onChange={(e) => setJson(e.target.value)}
                    placeholder='{"web": {"client_id": "...", "client_secret": "...", "redirect_uris": ["..."]}}'
                    className="h-20 font-mono text-xs resize-none bg-[#101411] border-[#3b483e] text-[#edf2ee]"
                  />
                  <p className="text-[11px] text-[#a5b1a8] leading-relaxed">
                    Opcional: deixe em branco para conectar em 1 clique usando a conta da plataforma.
                  </p>
                </div>
              </details>

              {error && (
                <div className="text-xs text-[#ffd2d7] bg-[#2a1b1d] border border-[#7f3f47] rounded-lg px-3 py-2">
                  {error}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 px-6 py-3.5 border-t border-[#303a32] shrink-0 bg-[#181d19]">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
                disabled={saving || disconnecting || syncingAccount}
                className="border-[#3b483e] bg-[#1d251f] text-[#edf2ee] hover:bg-[#2b3930] min-h-[38px]"
              >
                Cancelar
              </Button>
              <Button
                type="button"
                onClick={connect}
                disabled={saving || disconnecting || syncingAccount}
                className="bg-[#6ee7b7] text-[#10251b] font-semibold hover:bg-[#91efcb] min-h-[38px]"
              >
                {saving && <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />}
                {agents.length === 0
                  ? "Criar agente e conectar"
                  : json.trim()
                    ? "Salvar JSON e conectar"
                    : selectedAgent?.google_connected
                      ? "Reconectar conta Google"
                      : "Conectar com Google"}
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
