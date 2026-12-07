"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  AtSign,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Stethoscope,
  Trash2,
  Zap,
} from "lucide-react";
import { InstagramIcon as Instagram } from "./instagram-icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { useClientSession } from "@/lib/use-session";
import { toast } from "sonner";
import { confirmAction } from "@/components/ui/confirm-dialog";
import type {
  InstagramConnectionSummary,
  InstagramConnectionsResponse,
  InstagramDmQueueStatsClient,
  InstagramGovernorClient,
  InstagramOutreachMode,
} from "./types";

export interface InstagramConnectionTabProps {
  agents: Array<{ id: number; name: string }>;
  onConnectionsChanged?: () => void;
}

interface ManualFormState {
  ig_account_id: string;
  ig_username: string;
  access_token: string;
  verify_token: string;
  meta_app_secret: string;
  agent_id: number;
}

function getTokenHealth(expiresAt: string | null): {
  label: string;
  daysLeft: number | null;
  tone: "ok" | "warn" | "err" | "neutral";
} {
  if (!expiresAt) {
    return { label: "Sem validade registrada", daysLeft: null, tone: "neutral" };
  }
  const ts = Date.parse(expiresAt);
  if (!Number.isFinite(ts)) {
    return { label: "Validade não informada", daysLeft: null, tone: "neutral" };
  }
  const diffDays = Math.ceil((ts - Date.now()) / (24 * 60 * 60 * 1000));
  if (diffDays <= 0) {
    return { label: "Token expirado — reconecte", daysLeft: 0, tone: "err" };
  }
  if (diffDays <= 14) {
    return { label: `Expira em ${diffDays}d · renove agora`, daysLeft: diffDays, tone: "warn" };
  }
  return { label: `Ativo · renovação automática em ${diffDays}d`, daysLeft: diffDays, tone: "ok" };
}

export function InstagramConnectionTab({
  agents,
  onConnectionsChanged,
}: InstagramConnectionTabProps) {
  const { session } = useClientSession();
  const canUseBrowserWorker = Boolean(session?.isAdmin) && !session?.impersonating;
  const [loading, setLoading] = useState(true);
  const [connections, setConnections] = useState<InstagramConnectionSummary[]>([]);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [oauthConfigured, setOauthConfigured] = useState(false);
  const [verifyTokenHint, setVerifyTokenHint] = useState<string | null>(null);
  const [stats, setStats] = useState<InstagramDmQueueStatsClient | null>(null);
  const [governor, setGovernor] = useState<InstagramGovernorClient | null>(null);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusFeedback, setStatusFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);

  const defaultAgentId = agents[0]?.id ?? 1;
  const [manualForm, setManualForm] = useState<ManualFormState>({
    ig_account_id: "",
    ig_username: "",
    access_token: "",
    verify_token: "",
    meta_app_secret: "",
    agent_id: defaultAgentId,
  });

  const primaryConn = useMemo(
    () =>
      connections.find((c) => c.provider === "instagram_official") ??
      connections[0] ??
      null,
    [connections],
  );

  const masterEnabled = primaryConn ? primaryConn.enabled !== false : true;
  const outreachMode: InstagramOutreachMode = primaryConn?.outreach_mode || "assisted_1click";

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [connRes, queueRes] = await Promise.all([
        fetch("/api/instagram/connections", { cache: "no-store" }),
        fetch("/api/instagram/dm-queue?status=pending&limit=1", { cache: "no-store" }).catch(() => null),
      ]);
      const connData = (await connRes.json().catch(() => null)) as InstagramConnectionsResponse | null;
      if (connRes.ok && connData?.ok) {
        const list = Array.isArray(connData.connections) ? connData.connections : [];
        setConnections(list);
        setWebhookUrl(
          connData.webhookUrl ||
            (typeof window !== "undefined" ? `${window.location.origin}/api/webhooks/instagram` : "/api/webhooks/instagram"),
        );
        setOauthConfigured(Boolean(connData.oauthConfigured));
        setVerifyTokenHint(connData.verifyTokenHint ?? null);

        const first = list.find((c) => c.provider === "instagram_official") ?? list[0];
        if (first) {
          setManualForm((prev) => ({
            ...prev,
            ig_account_id: first.ig_account_id || prev.ig_account_id,
            ig_username: first.ig_username || prev.ig_username,
            agent_id: first.agent_id ?? prev.agent_id,
          }));
        }
      } else if (typeof window !== "undefined") {
        setWebhookUrl(`${window.location.origin}/api/webhooks/instagram`);
      }

      if (queueRes && queueRes.ok) {
        const qData = (await queueRes.json().catch(() => null)) as {
          ok?: boolean;
          stats?: InstagramDmQueueStatsClient;
          governor?: InstagramGovernorClient;
        } | null;
        if (qData?.ok) {
          if (qData.stats) setStats(qData.stats);
          if (qData.governor) setGovernor(qData.governor);
        }
      }
    } catch {
      // Falha silenciosa de rede — UI mantém estado seguro
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleStartOAuth = async () => {
    setBusyAction("oauth");
    setStatusFeedback(null);
    try {
      const res = await fetch("/api/instagram/oauth?mode=json", { cache: "no-store" });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        authorizeUrl?: string;
        configured?: boolean;
        error?: string;
      } | null;

      if (res.ok && data?.ok && data.authorizeUrl) {
        window.location.href = data.authorizeUrl;
        return;
      }

      setGuideOpen(true);
      setStatusFeedback({
        kind: "err",
        text:
          data?.error ||
          "O Login Oficial 1-Clique precisa de INSTAGRAM_APP_ID e INSTAGRAM_APP_SECRET no servidor. Você já pode conectar no modo manual Dev/Tester abaixo ou usar a Fila DM 1-Clique imediatamente.",
      });
    } catch {
      setGuideOpen(true);
      setStatusFeedback({
        kind: "err",
        text: "Não foi possível iniciar o login oficial agora. Abra o guia abaixo para conexão manual.",
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleMaster = async (nextEnabled: boolean) => {
    if (!primaryConn) {
      toast.info("Conecte uma conta Instagram abaixo para ativar ou pausar o canal oficial.");
      return;
    }
    setBusyAction("toggle");
    setStatusFeedback(null);
    try {
      const res = await fetch("/api/instagram/connections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "toggle_enabled",
          instance_name: primaryConn.instance_name,
          id: primaryConn.id,
          enabled: nextEnabled,
        }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || "Falha ao atualizar status do canal Instagram.");
      }
      setConnections((prev) =>
        prev.map((c) => (c.id === primaryConn.id ? { ...c, enabled: nextEnabled } : c)),
      );
      toast.success(
        nextEnabled
          ? "Canal Instagram ativado."
          : "Canal Instagram pausado (tokens e histórico preservados).",
      );
      onConnectionsChanged?.();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Erro ao alternar canal.";
      setStatusFeedback({ kind: "err", text: msg });
      toast.error(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSetOutreachMode = async (nextMode: InstagramOutreachMode) => {
    if (!primaryConn) {
      toast.info(
        nextMode === "assisted_1click"
          ? canUseBrowserWorker
            ? "A Fila DM 1-Clique já está pronta para uso em Prospecção de Sites — não exige conexão Meta!"
            : "A Fila DM 1-Clique já está pronta para uso — não exige conexão Meta!"
          : "Conecte ou salve uma conta Instagram antes de habilitar o modo Browser Worker.",
      );
      return;
    }
    if (nextMode === "browser_worker") {
      const confirmed = await confirmAction({
        title: "Ativar modo Browser Worker",
        description:
          "Modo Browser Worker (Avançado / Opt-in):\n\n" +
          "• Use APENAS em contas secundárias com mais de 30 dias.\n" +
          "• Exige proxy residencial/4G BR dedicado (bloqueado sem proxy).\n" +
          "• Envia somente a 1ª DM fria em ritmo controlado pelo Governador.\n\n" +
          "Deseja ativar o modo Browser Worker nesta conta?",
        confirmLabel: "Ativar",
      });
      if (!confirmed) return;
    }
    setBusyAction(`mode:${nextMode}`);
    setStatusFeedback(null);
    try {
      const res = await fetch("/api/instagram/connections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_outreach_mode",
          instance_name: primaryConn.instance_name,
          id: primaryConn.id,
          outreach_mode: nextMode,
          confirm_opt_in: nextMode === "browser_worker",
        }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || "Não foi possível alterar o modo de abertura fria.");
      }
      setConnections((prev) =>
        prev.map((c) => (c.id === primaryConn.id ? { ...c, outreach_mode: nextMode } : c)),
      );
      toast.success(
        nextMode === "assisted_1click"
          ? "Modo Fila 1-Clique (Seguro) ativado."
          : "Modo Browser Worker habilitado para esta conta.",
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Erro ao salvar modo.";
      toast.error(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleTestConnection = async () => {
    if (!primaryConn) return;
    setBusyAction("test");
    setStatusFeedback(null);
    try {
      const res = await fetch("/api/instagram/connections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "test_connection",
          instance_name: primaryConn.instance_name,
          id: primaryConn.id,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        connected?: boolean;
        username?: string;
        profile?: { id?: string; username?: string } | null;
        ig_account_id?: string;
        message?: string;
        error?: string;
      } | null;
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || "Falha ao validar token na Meta Graph API.");
      }
      const verifiedUsername = data.profile?.username || data.username;
      const msg =
        data.message ||
        `Conexão oficial validada${verifiedUsername ? ` para @${verifiedUsername}` : ""}!`;
      setStatusFeedback({ kind: "ok", text: msg });
      toast.success(msg);
      await loadAll();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Falha no teste de conexão.";
      setStatusFeedback({ kind: "err", text: msg });
      toast.error(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRefreshToken = async () => {
    if (!primaryConn) return;
    setBusyAction("refresh");
    setStatusFeedback(null);
    try {
      const res = await fetch("/api/instagram/connections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "refresh_token",
          instance_name: primaryConn.instance_name,
          id: primaryConn.id,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        refreshed?: boolean;
        message?: string;
        token_expires_at?: string;
        error?: string;
      } | null;
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || "Não foi possível renovar o token (exige >= 24h de vida e não expirado).");
      }
      if (data.refreshed === false) {
        const infoMsg =
          data.message ||
          "O token ainda tem menos de 24h de emissão e não precisa ser renovado agora.";
        setStatusFeedback({ kind: "ok", text: infoMsg });
        toast.info(infoMsg);
      } else {
        setStatusFeedback({ kind: "ok", text: "Token renovado por mais 60 dias com sucesso." });
        toast.success("Token renovado por +60 dias!");
      }
      await loadAll();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Erro ao renovar token.";
      setStatusFeedback({ kind: "err", text: msg });
      toast.error(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdateAgent = async (agentIdValue: string) => {
    if (!primaryConn) return;
    const parsedAgent = Number(agentIdValue);
    if (!Number.isFinite(parsedAgent) || parsedAgent <= 0) return;
    setBusyAction("agent");
    try {
      const res = await fetch("/api/instances", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instance_name: primaryConn.instance_name,
          agent_id: parsedAgent,
        }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || "Falha ao vincular agente.");
      }
      setConnections((prev) =>
        prev.map((c) => (c.id === primaryConn.id ? { ...c, agent_id: parsedAgent } : c)),
      );
      toast.success("Agente IA padrão atualizado para o Instagram.");
      onConnectionsChanged?.();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Erro ao vincular agente.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisconnect = async () => {
    if (!primaryConn) return;
    const confirmed = await confirmAction({
      title: "Desconectar Instagram",
      description:
        `Desconectar a conta ${primaryConn.ig_username ? `@${primaryConn.ig_username}` : primaryConn.instance_name}?\n\n` +
        "O histórico de conversas será preservado no painel.",
      confirmLabel: "Desconectar",
      variant: "destructive",
    });
    if (!confirmed) return;
    setBusyAction("disconnect");
    setStatusFeedback(null);
    try {
      const res = await fetch("/api/instagram/connections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "disconnect",
          instance_name: primaryConn.instance_name,
          id: primaryConn.id,
        }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || "Não foi possível desconectar.");
      }
      toast.success("Conta Instagram desconectada.");
      await loadAll();
      onConnectionsChanged?.();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Erro ao desconectar.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveManual = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualForm.ig_account_id.trim() || !manualForm.ig_username.trim()) {
      setStatusFeedback({
        kind: "err",
        text: "Informe o Instagram Account ID e o @usuário da conta Professional.",
      });
      return;
    }
    setBusyAction("manual");
    setStatusFeedback(null);
    try {
      const cleanHandle = manualForm.ig_username.trim().replace(/^@+/, "").toLowerCase();
      const res = await fetch("/api/instagram/connections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_manual",
          ig_account_id: manualForm.ig_account_id.trim(),
          ig_username: cleanHandle,
          access_token: manualForm.access_token.trim() || undefined,
          verify_token: manualForm.verify_token.trim() || undefined,
          meta_app_secret: manualForm.meta_app_secret.trim() || undefined,
          agent_id: Number(manualForm.agent_id) || defaultAgentId,
          outreach_mode: canUseBrowserWorker ? outreachMode : "assisted_1click",
          enabled: true,
        }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || "Falha ao salvar credenciais do Instagram.");
      }
      setManualForm((prev) => ({ ...prev, access_token: "", meta_app_secret: "" }));
      setStatusFeedback({
        kind: "ok",
        text: `Conta @${cleanHandle} salva! Clique em "Testar Conexão" para validar o token na Meta.`,
      });
      toast.success(`Conta @${cleanHandle} salva com sucesso!`);
      await loadAll();
      onConnectionsChanged?.();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Erro ao salvar credenciais.";
      setStatusFeedback({ kind: "err", text: msg });
      toast.error(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyWebhook = async () => {
    if (!webhookUrl) return;
    try {
      await navigator.clipboard.writeText(webhookUrl);
      setCopiedWebhook(true);
      toast.success("URL do webhook copiada!");
      setTimeout(() => setCopiedWebhook(false), 1800);
    } catch {
      toast.error("Não foi possível copiar automaticamente.");
    }
  };

  const isConnected =
    primaryConn !== null &&
    (primaryConn.status === "open" || primaryConn.status === "connected" || primaryConn.hasAccessToken);
  const tokenHealth = getTokenHealth(primaryConn?.token_expires_at ?? null);

  const sentToday = stats?.sentToday ?? 0;
  const dailyCap = stats?.dailyCap ?? governor?.dailyCap ?? 15;
  const repliedCount = stats?.repliedCount ?? stats?.repliedToday ?? 0;
  const replyRate = sentToday > 0 ? Math.round((repliedCount / sentToday) * 100) : null;
  const governorLabel =
    governor && !governor.allowed
      ? governor.reason === "action_blocked_cooldown"
        ? "Descanso"
        : "Alerta"
      : "Saudável";

  return (
    <div className="space-y-6">
      {/* Master Switch no topo */}
      <section
        aria-label="Controle geral do canal Instagram"
        className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-xl border border-[#303a32] bg-[#181d19] p-5"
      >
        <div className="flex items-start gap-3.5 min-w-0">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#5c3048] bg-[#291722] text-[#f4a8cc]">
            <Instagram className="w-5 h-5" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-semibold text-[#edf2ee] [text-wrap:balance]">
                Canal Instagram Ativo
              </h3>
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium",
                  masterEnabled && isConnected
                    ? "border-[#35634a] bg-[#1e3829] text-[#9ce9bc]"
                    : "border-[#465148] bg-[#252d27] text-[#c0c8c2]",
                )}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
                {isConnected ? (masterEnabled ? "Ativo" : "Pausado") : "Fila 1-Clique Pronta"}
              </span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[#a5b1a8] [text-wrap:pretty]">
              Liga ou desliga respostas automáticas da IA no Instagram sem apagar tokens nem histórico. A Fila DM 1-Clique funciona mesmo sem conta Meta conectada.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0 rounded-lg border border-[#303a32] bg-[#101411] px-3.5 py-2.5 min-h-[44px]">
          <span className="text-xs font-medium text-[#cedbd1]">
            {masterEnabled ? "Ligado" : "Desligado"}
          </span>
          <Switch
            checked={masterEnabled}
            disabled={busyAction === "toggle" || loading}
            onCheckedChange={(checked) => void handleToggleMaster(checked)}
            aria-label="Ativar ou pausar canal Instagram"
          />
        </div>
      </section>

      {/* Strip compacto de 4 métricas (tabular-nums) */}
      <section aria-label="Indicadores de saúde do Instagram" className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-xl border border-[#303a32] bg-[#181d19] p-4">
          <p className="text-[11px] font-medium text-[#a5b1a8]">API Oficial</p>
          <p
            className={cn(
              "mt-1 text-base font-semibold tabular-nums",
              isConnected ? "text-[#6ee7b7]" : "text-[#edf2ee]",
            )}
          >
            {loading ? "…" : isConnected ? (tokenHealth.tone === "warn" ? "Expirando" : "Conectada") : "Não conectada"}
          </p>
          <p className="mt-0.5 text-[11px] text-[#a5b1a8] truncate">
            {primaryConn?.ig_username ? `@${primaryConn.ig_username}` : "R$ 0 por DM recebida"}
          </p>
        </div>

        <div className="rounded-xl border border-[#303a32] bg-[#181d19] p-4">
          <p className="text-[11px] font-medium text-[#a5b1a8]">DMs hoje</p>
          <p className="mt-1 text-base font-semibold text-[#edf2ee] tabular-nums">
            {sentToday} / {dailyCap}
          </p>
          <p className="mt-0.5 text-[11px] text-[#a5b1a8] tabular-nums">
            {stats?.pendingCount ?? 0} pendente(s) na fila
          </p>
        </div>

        <div className="rounded-xl border border-[#303a32] bg-[#181d19] p-4">
          <p className="text-[11px] font-medium text-[#a5b1a8]">Taxa de resposta</p>
          <p className="mt-1 text-base font-semibold text-[#edf2ee] tabular-nums">
            {replyRate !== null ? `${replyRate}%` : "—"}
          </p>
          <p className="mt-0.5 text-[11px] text-[#a5b1a8] tabular-nums">
            {repliedCount} resposta(s) registrada(s)
          </p>
        </div>

        <div className="rounded-xl border border-[#303a32] bg-[#181d19] p-4">
          <p className="text-[11px] font-medium text-[#a5b1a8]">Governador</p>
          <p
            className={cn(
              "mt-1 text-base font-semibold tabular-nums",
              governorLabel === "Saudável"
                ? "text-[#6ee7b7]"
                : governorLabel === "Descanso"
                  ? "text-amber-300"
                  : "text-[#f4a8cc]",
            )}
          >
            {governorLabel}
          </p>
          <p className="mt-0.5 text-[11px] text-[#a5b1a8]">
            {outreachMode === "assisted_1click" ? "Fila 1-Clique · Risco zero" : "Ritmo anti-ban ativo"}
          </p>
        </div>
      </section>

      {/* Bloco A — Atendimento & Inbox (API Oficial Meta · R$ 0) */}
      <section
        aria-labelledby="ig-official-heading"
        className="rounded-xl border border-[#303a32] bg-[#181d19] overflow-hidden"
      >
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-[#303a32] p-5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 id="ig-official-heading" className="text-base font-semibold text-[#edf2ee] [text-wrap:balance]">
                Atendimento & Inbox (API Oficial Meta · R$ 0)
              </h3>
              <span className="inline-flex items-center gap-1 rounded-md border border-[#35634a] bg-[#1e3829] px-2 py-0.5 text-[11px] font-medium text-[#9ce9bc]">
                <ShieldCheck className="w-3 h-3" aria-hidden="true" />
                Sem Página do Facebook
              </span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[#a5b1a8] max-w-2xl [text-wrap:pretty]">
              Receba DMs, notas de voz transcritas pelo Whisper e respostas no Chat unificado. A Meta não cobra por mensagem no Instagram Messaging API.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Button
              type="button"
              onClick={() => void handleStartOAuth()}
              disabled={busyAction !== null}
              className="min-h-[44px] px-4 rounded-lg bg-[#6ee7b7] hover:bg-[#91efcb] text-[#10251b] text-xs font-semibold gap-2 cursor-pointer transition-[background-color] duration-150"
            >
              {busyAction === "oauth" ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <Instagram className="w-4 h-4" aria-hidden="true" />
              )}
              {isConnected ? "Reconectar Instagram (Login Oficial)" : "Conectar Instagram (Login Oficial)"}
            </Button>
          </div>
        </div>

        <div className="p-5 space-y-5">
          {statusFeedback && (
            <div
              role={statusFeedback.kind === "err" ? "alert" : "status"}
              className={cn(
                "flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-xs leading-relaxed",
                statusFeedback.kind === "ok"
                  ? "border-[#35634a] bg-[#1e3829]/60 text-[#d5f4df]"
                  : "border-[#654049] bg-[#422a30]/70 text-[#ffd3da]",
              )}
            >
              {statusFeedback.kind === "ok" ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-[#6ee7b7]" aria-hidden="true" />
              ) : (
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#f0b2bd]" aria-hidden="true" />
              )}
              <p className="flex-1 min-w-0">{statusFeedback.text}</p>
            </div>
          )}

          {primaryConn ? (
            <div className="rounded-xl border border-[#303a32] bg-[#101411] p-4 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[#5c3048] bg-[#291722] text-[#f4a8cc]">
                    <AtSign className="w-4 h-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-[#edf2ee] truncate">
                      {primaryConn.ig_username ? `@${primaryConn.ig_username}` : primaryConn.instance_name}
                    </p>
                    <p className="text-xs text-[#a5b1a8] tabular-nums truncate">
                      ID: {primaryConn.ig_account_id || "não informado"} · {tokenHealth.label}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busyAction !== null}
                    onClick={() => void handleTestConnection()}
                    className="min-h-[40px] border-[#3b483e] bg-transparent text-[#cedbd1] hover:bg-[#222a24] hover:text-[#edf2ee] text-xs gap-1.5 cursor-pointer"
                  >
                    {busyAction === "test" ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Stethoscope className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    Testar Conexão
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busyAction !== null}
                    onClick={() => void handleRefreshToken()}
                    className="min-h-[40px] border-[#3b483e] bg-transparent text-[#cedbd1] hover:bg-[#222a24] hover:text-[#edf2ee] text-xs gap-1.5 cursor-pointer"
                  >
                    {busyAction === "refresh" ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    Renovar Token
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busyAction !== null}
                    onClick={() => void handleDisconnect()}
                    className="min-h-[40px] border-[#654049] bg-transparent text-[#f0b2bd] hover:bg-[#422a30] hover:text-[#ffc6cf] text-xs gap-1.5 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    Desconectar
                  </Button>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-[#303a32]">
                <div className="space-y-1.5">
                  <label
                    htmlFor="ig-default-agent"
                    className="flex items-center gap-1.5 text-xs font-medium text-[#cedbd1]"
                  >
                    <Bot className="w-3.5 h-3.5 text-[#a5b1a8]" aria-hidden="true" />
                    Agente IA padrão no Instagram
                  </label>
                  <select
                    id="ig-default-agent"
                    value={primaryConn.agent_id ?? defaultAgentId}
                    disabled={busyAction === "agent"}
                    onChange={(e) => void handleUpdateAgent(e.target.value)}
                    className="w-full min-h-[44px] rounded-lg border border-[#46584b] bg-[#181d19] px-3 text-xs text-[#edf2ee] focus-visible:outline-2 focus-visible:outline-[#6ee7b7]"
                  >
                    {agents.length === 0 ? (
                      <option value={defaultAgentId}>Agente padrão (#{defaultAgentId})</option>
                    ) : (
                      agents.map((ag) => (
                        <option key={ag.id} value={ag.id}>
                          {ag.name}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-[#cedbd1]">Webhook Oficial do Instagram</p>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 min-w-0 truncate rounded-lg border border-[#303a32] bg-[#181d19] px-3 py-2.5 font-mono text-[11px] text-[#b3c8ba]">
                      {webhookUrl || "/api/webhooks/instagram"}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void handleCopyWebhook()}
                      aria-label="Copiar URL do webhook do Instagram"
                      className="min-h-[40px] min-w-[40px] px-3 border-[#3b483e] bg-transparent text-[#cedbd1] hover:bg-[#222a24] cursor-pointer"
                    >
                      {copiedWebhook ? (
                        <Check className="w-4 h-4 text-[#6ee7b7]" aria-hidden="true" />
                      ) : (
                        <Copy className="w-4 h-4" aria-hidden="true" />
                      )}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-[#3b483e] bg-[#101411] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <p className="text-sm font-medium text-[#edf2ee]">
                  Nenhuma conta oficial conectada ainda
                </p>
                <p className="text-xs leading-relaxed text-[#a5b1a8] max-w-xl [text-wrap:pretty]">
                  {oauthConfigured
                    ? 'Clique em "Conectar Instagram (Login Oficial)" acima para autenticar sua conta Business ou Creator.'
                    : "Você pode abrir o guia de 3 passos abaixo para configurar seu Meta App gratuito (R$ 0) — ou já prospectar hoje usando a Fila DM 1-Clique."}
                </p>
              </div>
              {canUseBrowserWorker && (
                <Link
                  href="/prospeccao-sites?tab=fila-ig"
                  className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-lg border border-[#5c3048] bg-[#291722] px-3.5 py-2 text-xs font-semibold text-[#f4a8cc] hover:bg-[#351e2c] transition-[background-color] duration-150 shrink-0"
                >
                  <Zap className="w-3.5 h-3.5" aria-hidden="true" />
                  Abrir Fila DM 1-Clique
                </Link>
              )}
            </div>
          )}

          {/* Guia Interativo Passo a Passo (3 passos) + Formulário Manual Dev/Tester */}
          <details
            open={guideOpen}
            onToggle={(e) => setGuideOpen((e.currentTarget as HTMLDetailsElement).open)}
            className="rounded-xl border border-[#303a32] bg-[#141915] overflow-hidden"
          >
            <summary className="flex items-center justify-between gap-3 min-h-[48px] px-4 py-3 text-xs font-semibold text-[#cedbd1] hover:bg-[#1e2620] cursor-pointer list-none select-none transition-[background-color] duration-150">
              <span className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-[#f4a8cc] shrink-0" aria-hidden="true" />
                Guia passo a passo (3 passos · R$ 0) e conexão manual Dev/Tester
              </span>
              <ChevronDown
                className={cn(
                  "w-4 h-4 text-[#a5b1a8] shrink-0 transition-transform duration-150",
                  guideOpen && "rotate-180",
                )}
                aria-hidden="true"
              />
            </summary>

            <div className="border-t border-[#303a32] p-4 sm:p-5 space-y-5">
              {/* 3 passos claros */}
              <ol className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                <li className="rounded-lg border border-[#303a32] bg-[#101411] p-3.5 space-y-1.5">
                  <span className="inline-flex items-center justify-center rounded-md border border-[#5c3048] bg-[#291722] px-2 py-0.5 text-[10px] font-semibold text-[#f4a8cc] tabular-nums">
                    Passo 1
                  </span>
                  <p className="text-xs font-semibold text-[#edf2ee]">
                    Preparar o app no celular
                  </p>
                  <p className="text-[11px] leading-relaxed text-[#a5b1a8] [text-wrap:pretty]">
                    Confirme que a conta é <strong className="text-[#edf2ee]">Profissional (Business ou Creator)</strong> e ative em{" "}
                    <strong className="text-[#edf2ee]">Configurações → Privacidade → Mensagens → Permitir acesso às mensagens</strong>.
                  </p>
                </li>

                <li className="rounded-lg border border-[#303a32] bg-[#101411] p-3.5 space-y-1.5">
                  <span className="inline-flex items-center justify-center rounded-md border border-[#5c3048] bg-[#291722] px-2 py-0.5 text-[10px] font-semibold text-[#f4a8cc] tabular-nums">
                    Passo 2
                  </span>
                  <p className="text-xs font-semibold text-[#edf2ee]">
                    Criar App gratuito na Meta
                  </p>
                  <p className="text-[11px] leading-relaxed text-[#a5b1a8] [text-wrap:pretty]">
                    Em Meta for Developers, adicione o produto <strong className="text-[#edf2ee]">Instagram API with Instagram Login</strong>, habilite{" "}
                    <code className="text-[#cedbd1]">instagram_business_basic</code>,{" "}
                    <code className="text-[#cedbd1]">instagram_business_manage_messages</code> e{" "}
                    <code className="text-[#cedbd1]">instagram_business_manage_comments</code>, e cole o Webhook abaixo.
                  </p>
                </li>

                <li className="rounded-lg border border-[#303a32] bg-[#101411] p-3.5 space-y-1.5">
                  <span className="inline-flex items-center justify-center rounded-md border border-[#35634a] bg-[#1e3829] px-2 py-0.5 text-[10px] font-semibold text-[#9ce9bc] tabular-nums">
                    Passo 3
                  </span>
                  <p className="text-xs font-semibold text-[#edf2ee]">
                    Business Verification + App Review (R$ 0)
                  </p>
                  <p className="text-[11px] leading-relaxed text-[#a5b1a8] [text-wrap:pretty]">
                    Homologue hoje com sua conta + Testers. Para responder leads do público geral no automático, protocole o App Review gratuito (3–10 dias úteis). Enquanto isso, já venda hoje com a <strong className="text-[#edf2ee]">Fila DM 1-Clique</strong>!
                  </p>
                </li>
              </ol>

              {/* URL do Webhook copiável */}
              <div className="rounded-lg border border-[#303a32] bg-[#101411] p-3.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-[#edf2ee]">
                    URL do Webhook para colar na Meta
                  </p>
                  {verifyTokenHint && (
                    <span className="text-[11px] text-[#a5b1a8] font-mono">
                      Verify Token: {verifyTokenHint}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <code className="flex-1 min-w-0 break-all rounded-md border border-[#303a32] bg-[#181d19] px-3 py-2 font-mono text-[11px] text-[#9ce9bc]">
                    {webhookUrl || "/api/webhooks/instagram"}
                  </code>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void handleCopyWebhook()}
                    className="min-h-[40px] border-[#3b483e] bg-transparent text-[#cedbd1] hover:bg-[#222a24] text-xs gap-1.5 cursor-pointer shrink-0"
                  >
                    {copiedWebhook ? <Check className="w-3.5 h-3.5 text-[#6ee7b7]" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedWebhook ? "Copiado" : "Copiar"}
                  </Button>
                </div>
              </div>

              {/* Formulário Manual Dev/Tester */}
              <form onSubmit={handleSaveManual} className="space-y-4 pt-2 border-t border-[#303a32]">
                <div>
                  <h4 className="text-xs font-semibold text-[#edf2ee]">
                    Conexão manual (Modo Dev / Tester)
                  </h4>
                  <p className="text-[11px] text-[#a5b1a8] mt-0.5">
                    Cole as credenciais geradas no painel do Meta App para homologar imediatamente. Segredos nunca voltam expostos para o navegador.
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label htmlFor="ig-manual-account-id" className="text-xs font-medium text-[#cedbd1]">
                      Instagram Account ID *
                    </label>
                    <Input
                      id="ig-manual-account-id"
                      value={manualForm.ig_account_id}
                      onChange={(e) => setManualForm((p) => ({ ...p, ig_account_id: e.target.value }))}
                      placeholder="Ex.: 17841400123456789"
                      className="min-h-[44px] bg-[#101411] border-[#46584b] text-xs font-mono text-[#edf2ee]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="ig-manual-username" className="text-xs font-medium text-[#cedbd1]">
                      @usuário do Instagram *
                    </label>
                    <Input
                      id="ig-manual-username"
                      value={manualForm.ig_username}
                      onChange={(e) => setManualForm((p) => ({ ...p, ig_username: e.target.value }))}
                      placeholder="Ex.: suaagencia.sites"
                      className="min-h-[44px] bg-[#101411] border-[#46584b] text-xs text-[#edf2ee]"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <label htmlFor="ig-manual-token" className="text-xs font-medium text-[#cedbd1]">
                    Access Token (Long-Lived 60d){primaryConn?.hasAccessToken ? " · já salvo (deixe em branco para manter)" : " *"}
                  </label>
                  <Input
                    id="ig-manual-token"
                    type="password"
                    value={manualForm.access_token}
                    onChange={(e) => setManualForm((p) => ({ ...p, access_token: e.target.value }))}
                    placeholder="IGAA..."
                    className="min-h-[44px] bg-[#101411] border-[#46584b] text-xs font-mono text-[#edf2ee]"
                  />
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="space-y-1">
                    <label htmlFor="ig-manual-verify" className="text-xs font-medium text-[#cedbd1]">
                      Verify Token (Webhook)
                    </label>
                    <Input
                      id="ig-manual-verify"
                      value={manualForm.verify_token}
                      onChange={(e) => setManualForm((p) => ({ ...p, verify_token: e.target.value }))}
                      placeholder="token-secreto-webhook"
                      className="min-h-[44px] bg-[#101411] border-[#46584b] text-xs font-mono text-[#edf2ee]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="ig-manual-secret" className="text-xs font-medium text-[#cedbd1]">
                      Meta App Secret (HMAC){primaryConn?.hasWebhookSecret ? " · salvo" : ""}
                    </label>
                    <Input
                      id="ig-manual-secret"
                      type="password"
                      value={manualForm.meta_app_secret}
                      onChange={(e) => setManualForm((p) => ({ ...p, meta_app_secret: e.target.value }))}
                      placeholder="Para validar X-Hub-Signature-256"
                      className="min-h-[44px] bg-[#101411] border-[#46584b] text-xs font-mono text-[#edf2ee]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="ig-manual-agent" className="text-xs font-medium text-[#cedbd1]">
                      Agente IA
                    </label>
                    <select
                      id="ig-manual-agent"
                      value={manualForm.agent_id}
                      onChange={(e) => setManualForm((p) => ({ ...p, agent_id: Number(e.target.value) }))}
                      className="w-full min-h-[44px] rounded-lg border border-[#46584b] bg-[#101411] px-3 text-xs text-[#edf2ee]"
                    >
                      {agents.length === 0 ? (
                        <option value={defaultAgentId}>Agente #{defaultAgentId}</option>
                      ) : (
                        agents.map((ag) => (
                          <option key={ag.id} value={ag.id}>
                            {ag.name}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <a
                    href="https://developers.facebook.com/apps/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[40px] items-center gap-1.5 text-xs text-[#a5b1a8] hover:text-[#6ee7b7] transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                    Abrir Meta for Developers
                  </a>
                  <Button
                    type="submit"
                    disabled={busyAction !== null}
                    className="min-h-[44px] px-5 rounded-lg bg-[#6ee7b7] hover:bg-[#91efcb] text-[#10251b] text-xs font-semibold gap-2 cursor-pointer"
                  >
                    {busyAction === "manual" ? (
                      <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                    )}
                    Salvar credenciais Instagram
                  </Button>
                </div>
              </form>
            </div>
          </details>
        </div>
      </section>

      {/* Bloco B — Modo de Abertura Fria (1ª DM) */}
      <section
        aria-labelledby="ig-outreach-mode-heading"
        className="rounded-xl border border-[#303a32] bg-[#181d19] p-5 space-y-4"
      >
        <div>
          <h3 id="ig-outreach-mode-heading" className="text-base font-semibold text-[#edf2ee] [text-wrap:balance]">
            Modo de Abertura Fria (1ª DM)
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-[#a5b1a8] max-w-2xl [text-wrap:pretty]">
            A API Oficial da Meta não permite enviar a 1ª mensagem fria para desconhecidos. Escolha como sua operação faz o primeiro convite (depois que o lead responde, seu agente assume na API Oficial gratuita).
          </p>
        </div>

        <div
          role="radiogroup"
          aria-label="Modo de envio da primeira DM no Instagram"
          className={cn("grid grid-cols-1 gap-3", canUseBrowserWorker && "md:grid-cols-2")}
        >
          <button
            type="button"
            role="radio"
            aria-checked={outreachMode === "assisted_1click"}
            disabled={busyAction !== null}
            onClick={() => void handleSetOutreachMode("assisted_1click")}
            className={cn(
              "text-left rounded-xl border p-4 min-h-[120px] flex flex-col justify-between gap-3 cursor-pointer",
              "transition-[background-color,border-color] duration-150 ease-out",
              "focus-visible:outline-2 focus-visible:outline-[#6ee7b7] focus-visible:outline-offset-2",
              outreachMode === "assisted_1click"
                ? "border-[#3f755a] bg-[#1b2c22]"
                : "border-[#303a32] bg-[#101411] hover:border-[#425246]",
            )}
          >
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-[#edf2ee]">
                  Fila 1-Clique · Seguro · Risco Zero
                </span>
                <span className="inline-flex items-center gap-1 rounded-md border border-[#35634a] bg-[#1e3829] px-2 py-0.5 text-[10px] font-semibold text-[#9ce9bc]">
                  <Sparkles className="w-3 h-3" aria-hidden="true" />
                  Recomendado
                </span>
              </div>
              <p className="text-xs leading-relaxed text-[#a5b1a8] [text-wrap:pretty]">
                Já funciona hoje mesmo sem conta Meta! Copia a 1ª DM pronta (sem links), abre o perfil do lead e registra no CRM com 1 clique.
              </p>
            </div>
            <span className="text-[11px] font-medium text-[#6ee7b7]">
              15–25 leads/dia em ~5 min · Zero risco de ban
            </span>
          </button>

          {canUseBrowserWorker && (
          <button
            type="button"
            role="radio"
            aria-checked={outreachMode === "browser_worker"}
            disabled={busyAction !== null}
            onClick={() => void handleSetOutreachMode("browser_worker")}
            className={cn(
              "text-left rounded-xl border p-4 min-h-[120px] flex flex-col justify-between gap-3 cursor-pointer",
              "transition-[background-color,border-color] duration-150 ease-out",
              "focus-visible:outline-2 focus-visible:outline-[#6ee7b7] focus-visible:outline-offset-2",
              outreachMode === "browser_worker"
                ? "border-[#5c3048] bg-[#291722]"
                : "border-[#303a32] bg-[#101411] hover:border-[#425246]",
            )}
          >
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-[#edf2ee]">
                  Browser Worker · Autônomo
                </span>
                <span className="inline-flex items-center gap-1 rounded-md border border-[#5c3048] bg-[#291722] px-2 py-0.5 text-[10px] font-semibold text-[#f4a8cc]">
                  Avançado · Opt-in
                </span>
              </div>
              <p className="text-xs leading-relaxed text-[#a5b1a8] [text-wrap:pretty]">
                Para contas secundárias (+30 dias) com proxy residencial/4G BR dedicado. Dispara apenas a 1ª DM com rampa diária e Circuit Breaker automático.
              </p>
            </div>
            <span className="text-[11px] font-medium text-[#a5b1a8]">
              Bloqueado automaticamente sem proxy BR válido
            </span>
          </button>
          )}
        </div>
      </section>
    </div>
  );
}
