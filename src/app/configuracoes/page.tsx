"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { confirmAction } from "@/components/ui/confirm-dialog";
import { Header } from "@/components/layout/header";
import { SystemHealthPanel } from "@/components/system-health-panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Settings2, Key, Save, CheckCircle2, XCircle, Loader2, Info, Database, Copy, ExternalLink, Check, Server, Plug, RefreshCw, Bot, Trash2, Plus, ChevronDown, ChevronRight, Zap, MoveUp, MoveDown, Play, Cpu, HardDrive } from "lucide-react";
import { cn } from "@/lib/utils";
import { ModelOptions } from "@/components/ai-module-shared";
import { AiCombosManager } from "@/components/ai-combos-manager";
import { AdminProxyPoolCard } from "@/components/admin-proxy-pool-card";
import styles from "./configuracoes.module.css";

const settingsSections = [
  { id: "ai_keys", label: "Chaves e banco", description: "Provedores de IA e Supabase", icon: Key, title: "Chaves de API e banco de dados", help: "Gerencie os provedores de IA e a conexão com o Supabase. Cada seção tem seu próprio botão de salvar." },
  { id: "whatsapp", label: "WhatsApp", description: "Servidores e instâncias Evolution", icon: Server, title: "Conexão com o WhatsApp", help: "Configure o servidor, teste a conexão e gerencie a instância do WhatsApp." },
  { id: "gateway", label: "Contas e conexões", description: "Gateway, assinaturas e DeepSeek", icon: Plug, title: "Contas e conexões de IA", help: "Conecte suas contas pelo Gateway ou gerencie proxies e sessões do DeepSeek." },
  { id: "models", label: "Modelos de IA", description: "Análise de leads e embeddings", icon: Bot, title: "Modelos de IA", help: "Escolha os modelos de análise de leads e da base de conhecimento. A seleção é salva automaticamente." },
  { id: "backup", label: "Backup", description: "Cópias de segurança no Google Drive", icon: HardDrive, title: "Backup e recuperação", help: "Consulte os requisitos e acesse o painel de cópias de segurança." },
] as const;

export default function ConfiguracoesPage() {
  const [apiKey, setApiKey] = useState("");
  const [hasKey, setHasKey] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<null | { ok: boolean; message: string; count?: number }>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [sessionLoaded, setSessionLoaded] = useState(false);

  // OpenRouter API Key (provedor alternativo ao Gemini — com suporte Multi-Key / Rotação 9Router).
  const [orKey, setOrKey] = useState("");
  const [hasOrKey, setHasOrKey] = useState(false);
  const [orKeysList, setOrKeysList] = useState<Array<{ id: string; masked: string; isPrimary: boolean }>>([]);
  const [orSaving, setOrSaving] = useState(false);
  const [orTesting, setOrTesting] = useState(false);
  const [orTestResult, setOrTestResult] = useState<null | { ok: boolean; message: string; count?: number }>(null);

  // NVIDIA NIM API Key (modelos NVIDIA AI Foundation Endpoints / NIM — suporte Multi-Conta com Failover).
  const [nvKey, setNvKey] = useState("");
  const [nvLabel, setNvLabel] = useState("");
  const [hasNvKey, setHasNvKey] = useState(false);
  const [nvAccountsList, setNvAccountsList] = useState<Array<{ id: string; label: string; masked: string; isPrimary: boolean; has_api_key: boolean }>>([]);
  const [nvSaving, setNvSaving] = useState(false);
  const [nvTesting, setNvTesting] = useState(false);
  const [nvTestResult, setNvTestResult] = useState<null | { ok: boolean; message: string; count?: number }>(null);
  const [openNvidia, setOpenNvidia] = useState(false);

  // Gateway de Assinatura — usa CONTAS/assinaturas (Gemini, Claude, ChatGPT) via
  // um proxy local OpenAI-compatível, ao invés de gastar crédito de API. Agora é
  // MULTI-CONTA: dá pra conectar várias ao mesmo tempo (cada uma é uma conexão).
  // As URLs/labels NÃO são segredo; as chaves são. Tudo em ai_organizer_config.
  type GwConn = {
    id: string;          // id salvo, ou "new_*" pra linha ainda não persistida
    label: string;
    baseUrl: string;
    apiKey: string;      // chave DIGITADA (efêmera); "" = manter a já salva
    hasApiKey: boolean;  // o servidor já tem uma chave guardada pra esta conexão
    testing?: boolean;
    testResult?: { ok: boolean; message: string; count?: number } | null;
  };
  const [gwConns, setGwConns] = useState<GwConn[]>([]);
  const [gwFallback, setGwFallback] = useState("");
  const [gwSaving, setGwSaving] = useState(false);
  // Há pelo menos uma conexão com URL preenchida (status "conectado").
  const gwConfigured = gwConns.some((c) => c.baseUrl.trim().length > 0);

  // CONECTOR EMBUTIDO ("1 clique") — o painel instala/liga um CLIProxyAPI local
  // e inicia o login OAuth das contas pela Management API. O usuário só vê a
  // tela de login do provedor; o resto acontece dentro do sistema.
  // `name` = filename em auths/ (chave única). `label` = apelido editável.
  // `email` = extraído do nome do arquivo (se houver). Sempre tem `provider`
  // canônico ("gemini"|"claude"|"openai"|"antigravity"|...). `paused` = true
  // quando a conta está estacionada em auths-paused/ (fora da rotação).
  type PxAccount = { name: string; provider: string; email?: string; label?: string; createdAt?: string; status?: string; paused?: boolean };
  type PxStatus = {
    installed: boolean;
    running: boolean;
    managementReady: boolean;
    baseUrl: string;
    v1Url: string;
    accounts: PxAccount[];
  };
  const [pxStatus, setPxStatus] = useState<PxStatus | null>(null);
  const [pxBusy, setPxBusy] = useState<string | null>(null); // ação em andamento
  const [pxLogin, setPxLogin] = useState<null | { provider: string; url: string }>(null);
  const [pxError, setPxError] = useState<string | null>(null);
  const [pxCallbackUrl, setPxCallbackUrl] = useState("");
  const pxCancelRef = useRef(false);
  // Auto-start: o proxy é um processo SEPARADO do Next e morre quando a
  // máquina/dev server reinicia. Ao abrir a aba do Gateway, se ele estiver
  // instalado mas desligado, ligamos sozinho em background. O flag `pxAutoStarting`
  // também estabiliza o badge (mostra "ligando…" em vez de flutuar null→running).
  const [pxAutoStarting, setPxAutoStarting] = useState(false);
  const pxAutoStartTriedRef = useRef(false);
  // Última URL de callback já enviada — evita reenviar a mesma do clipboard.
  const pxLastClipRef = useRef("");
  // Edição inline do apelido: { [name]: rascunho } enquanto digita.
  const [pxLabelDraft, setPxLabelDraft] = useState<Record<string, string>>({});
  // Conta em ação (renomeando/removendo/pausando) — desabilita os botões dela.
  const [pxAcctBusy, setPxAcctBusy] = useState<string | null>(null);
  // DeepSeek "modo conta" — usa o userToken capturado do chat.deepseek.com,
  // SEM API key. Isolado em rotas /api/deepseek-chat. State é só pra UI; CRUD
  // dos tokens é via POST /api/deepseek-chat/manage.
  type DsTok = { id: string; label: string; tokenTail: string; paused: boolean; createdAt: string };
  const [dsTokens, setDsTokens] = useState<DsTok[]>([]);
  const [dsLabel, setDsLabel] = useState("");
  const [dsToken, setDsToken] = useState("");
  const [dsBusy, setDsBusy] = useState<string | null>(null); // "add" | id | null
  const [dsError, setDsError] = useState<string | null>(null);
  // Resultado do teste de conexão automático (depois de adicionar token). Mostra
  // "✓ funcionando" ou "✗ rejeitado" — o usuário sabe na hora se a conta presta.
  const [dsTestResult, setDsTestResult] = useState<null | { ok: boolean; detail: string }>(null);
  const [dsLabelDraft, setDsLabelDraft] = useState<Record<string, string>>({});
  const [dsHelpOpen, setDsHelpOpen] = useState(false);
  // Bookmarklet de captura em 1 clique: gera importCode (15min TTL), monta o
  // javascript: URL pra usuário arrastar pra barra de favoritos. Quando o
  // bookmarklet roda no chat.deepseek.com, ele faz POST cross-origin pro painel
  // e o novo token aparece automaticamente na lista (via polling).
  const [dsBookmarklet, setDsBookmarklet] = useState<null | { code: string; href: string; expiresAt: number }>(null);
  const [dsBookmarkletBusy, setDsBookmarkletBusy] = useState(false);
  const [dsBookmarkletCopied, setDsBookmarkletCopied] = useState(false);
  // Subscription pro userscript Tampermonkey (captura automática para sempre).
  type DsSub = { code: string; createdAt: string; lastUsedAt?: string; totalImports: number; totalSyncs: number };
  const [dsSubs, setDsSubs] = useState<DsSub[]>([]);
  const [dsSubBusy, setDsSubBusy] = useState(false);
  const [dsSubCopied, setDsSubCopied] = useState<string | null>(null);
  const [dsAutoOpen, setDsAutoOpen] = useState(false);
  // "Esperando" = fluxo 1-clique ativo. Liga o polling acelerado (3s) que caça
  // o token chegando via userscript e mostra "✓ conta conectada" na hora.
  const [dsWaitingConnect, setDsWaitingConnect] = useState(false);
  // Fluxo por COLAR TOKEN (sem extensão — funciona em qualquer navegador, é o
  // mesmo padrão do conector Antigravity que já funciona no Opera GX). Liga a
  // detecção automática de clipboard: o usuário só copia o userToken do
  // DeepSeek e o painel captura sozinho quando ele volta pra esta aba.
  const [dsWaitingClipboard, setDsWaitingClipboard] = useState(false);
  const dsLastClipRef = useRef<string>("");

  // Layout tabs and collapsible cards open states
  const [activeTab, setActiveTab] = useState<"ai_keys" | "gateway" | "whatsapp" | "models" | "backup">("ai_keys");
  const [openGemini, setOpenGemini] = useState(true);
  const [openOpenRouter, setOpenOpenRouter] = useState(false);
  const [openDatabase, setOpenDatabase] = useState(false);
  const [openGateway, setOpenGateway] = useState(true);
  const [openDeepSeek, setOpenDeepSeek] = useState(false);
  const [openEvolution, setOpenEvolution] = useState(true);

  // Evolution API (troca de VPS sem rebuild — credenciais persistidas em app_settings)
  const [evoUrl, setEvoUrl]             = useState("");
  const [evoApiKey, setEvoApiKey]       = useState("");
  const [evoInstance, setEvoInstance]   = useState("");
  const [evoEffective, setEvoEffective] = useState<{ url: string; instance: string; apiKey: string; source: string } | null>(null);
  const [evoStored, setEvoStored]       = useState<{ url: string; instance: string; apiKey: string; hasKey: boolean } | null>(null);
  const [evoSaving, setEvoSaving]       = useState(false);
  const [evoTesting, setEvoTesting]     = useState(false);
  const [evoTestResult, setEvoTestResult] = useState<null | { ok: boolean; instances?: any[]; error?: string }>(null);
  const [evoMigration, setEvoMigration] = useState<null | { from: string; to: string; tables: Record<string, { ok: boolean; error?: string }> }>(null);
  // Lista plana com nomes das instâncias do servidor remoto, pra mostrar como
  // chips clicáveis. Atualizada após Test/Save e quando URL+key são editadas.
  const [evoAvailable, setEvoAvailable] = useState<string[]>([]);
  const [evoQrCode, setEvoQrCode] = useState<string | null>(null);
  const [evoPairingCode, setEvoPairingCode] = useState<string | null>(null);
  const [evoCreated, setEvoCreated] = useState(false);

  // Evolution GO (Go/whatsmeow) — provedor novo, mais rápido que Evolution API.
  const [goUrl, setGoUrl] = useState("");
  const [goApiKey, setGoApiKey] = useState("");
  const [goInstance, setGoInstance] = useState("sdr");
  const [goStored, setGoStored] = useState<{ url: string; hasKey: boolean; apiKey: string } | null>(null);
  const [goTestResult, setGoTestResult] = useState<null | { ok: boolean; message?: string; error?: string }>(null);
  const [goTesting, setGoTesting] = useState(false);
  const [goSaving, setGoSaving] = useState(false);
  const [goConnecting, setGoConnecting] = useState(false);
  const [goQrCode, setGoQrCode] = useState<string | null>(null);
  const [goConnStatus, setGoConnStatus] = useState<string | null>(null);

  async function loadGoConfig() {
    try {
      const r = await fetch("/api/evolution-go/config", { cache: "no-store" });
      const d = await r.json();
      if (d.success) {
        setGoStored({ url: d.url || "", hasKey: !!d.hasKey, apiKey: d.apiKey || "" });
        setGoUrl(d.url || "");
      }
    } catch {}
  }

  async function saveGoConfig() {
    setGoSaving(true);
    try {
      const payload: any = { url: goUrl.trim() };
      if (goApiKey.trim()) payload.apiKey = goApiKey.trim();
      const r = await fetch("/api/evolution-go/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha");
      setGoApiKey("");
      await loadGoConfig();
      toast.success("Evolution GO salvo! Cole a URL do webhook no .env do GO: " + window.location.origin + "/api/webhooks/evolution-go");
    } catch (e: any) {
      toast.error("Erro: " + e.message);
    } finally {
      setGoSaving(false);
    }
  }

  async function testGoConfig() {
    setGoTesting(true);
    setGoTestResult(null);
    try {
      const r = await fetch("/api/evolution-go/config?test=1", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const d = await r.json();
      setGoTestResult({ ok: !!d.success, message: d.message, error: d.error });
    } catch (e: any) {
      setGoTestResult({ ok: false, error: e.message });
    } finally {
      setGoTesting(false);
    }
  }

  async function connectGoInstance() {
    setGoConnecting(true);
    setGoQrCode(null);
    setGoConnStatus(null);
    try {
      const r = await fetch("/api/evolution-go/config?connect=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instance: goInstance.trim() || "sdr" }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao conectar");
      if (d.qrCode) {
        setGoQrCode(d.qrCode);
        setGoConnStatus("✓ Instância criada, conectada e sincronizada! Escaneie o QR Code abaixo.");
      } else {
        setGoConnStatus("✓ Instância já estava conectada e sincronizada!");
      }
    } catch (e: any) {
      setGoConnStatus("Erro: " + e.message);
    } finally {
      setGoConnecting(false);
    }
  }

  async function loadEvolutionConfig() {
    try {
      const r = await fetch("/api/evolution/config", { cache: "no-store" });
      const d = await r.json();
      if (d.success) {
        setEvoStored(d.stored);
        setEvoEffective(d.effective);
        setEvoUrl(d.stored?.url || "");
        setEvoInstance(d.stored?.instance || "");
        // Não pré-preenchemos a key (vem mascarada do servidor); deixamos em branco para não substituir sem querer.
        // Se já temos URL+key salvas, lista as instâncias do servidor pra UI
        // mostrar os chips clicáveis sem o user precisar clicar em "Testar".
        if (d.stored?.url && d.stored?.hasKey) {
          fetch("/api/evolution/config?test=1", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          })
            .then(r => r.json())
            .then(t => {
              if (t.success && Array.isArray(t.instances)) {
                setEvoAvailable(t.instances.map(instanceNameOf).filter(Boolean));
              }
            })
            .catch(() => {});
        }
      }
    } catch {}
  }

  // Extrai o nome da instância de um item bruto vindo da Evolution API.
  function instanceNameOf(i: any): string {
    return i?.instance?.instanceName || i?.instance?.name || i?.instanceName || i?.name || "";
  }

  async function saveEvolution() {
    setEvoSaving(true);
    setEvoTestResult(null);
    setEvoMigration(null);
    setEvoQrCode(null);
    setEvoPairingCode(null);
    setEvoCreated(false);
    try {
      const payload: any = {
        url: evoUrl.trim(),
        instance: evoInstance.trim(),
        // Garante que se a instância informada não existir no servidor, ela
        // será criada com settings padrão + webhook automaticamente. Sem isso,
        // o user precisava ir manualmente na Evolution criar uma instância.
        ensure: true,
        // Manda a URL pública atual da página pra ser usada no webhook (caso
        // o painel esteja servido em domínio diferente do salvo no DB).
        publicUrl: typeof window !== "undefined" && !window.location.origin.includes("localhost")
          ? window.location.origin
          : undefined,
      };
      if (evoApiKey.trim()) payload.apiKey = evoApiKey.trim();
      const r = await fetch("/api/evolution/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao salvar");
      if (d.migration) setEvoMigration(d.migration);
      if (Array.isArray(d.availableInstances)) setEvoAvailable(d.availableInstances);
      if (d.created) {
        setEvoCreated(true);
        if (d.qrCode) setEvoQrCode(d.qrCode);
        if (d.pairingCode) setEvoPairingCode(d.pairingCode);
      }
      if (d.serverError) {
        setEvoTestResult({ ok: false, error: d.serverError });
      }
      setEvoApiKey("");
      await loadEvolutionConfig();
    } catch (e: any) {
      toast.error("Erro ao salvar: " + e.message);
      setEvoSaving(false);
      return;
    }
    setEvoSaving(false);
  }

  async function testEvolution(useStored = false) {
    setEvoTesting(true);
    setEvoTestResult(null);
    try {
      const body: any = {};
      if (!useStored && evoUrl.trim())    body.url = evoUrl.trim();
      if (!useStored && evoApiKey.trim()) body.apiKey = evoApiKey.trim();
      const r = await fetch("/api/evolution/config?test=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      setEvoTestResult({ ok: !!d.success, instances: d.instances, error: d.error });
      if (d.success && Array.isArray(d.instances)) {
        setEvoAvailable(d.instances.map(instanceNameOf).filter(Boolean));
      }
    } catch (e: any) {
      setEvoTestResult({ ok: false, error: e.message });
    } finally {
      setEvoTesting(false);
    }
  }

  useEffect(() => {
    if (!sessionLoaded || !isAdmin) return;
    void Promise.resolve().then(() => {
      void loadEvolutionConfig();
      void loadGoConfig();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionLoaded, isAdmin]);

  // Setup do Banco (Supabase)
  const [dbSql, setDbSql] = useState<string>("");
  const [dbSqlEditorUrl, setDbSqlEditorUrl] = useState<string | null>(null);
  const [dbCurrentUrl, setDbCurrentUrl] = useState<string | null>(null);
  const [dbCheckLoading, setDbCheckLoading] = useState(false);
  const [dbCheckResult, setDbCheckResult] = useState<null | { ok: boolean; present: string[]; missing: string[]; error?: string }>(null);
  const [dbCopied, setDbCopied] = useState(false);
  // Alvo customizado (pra checar outro Supabase sem trocar o .env)
  const [customUrl, setCustomUrl] = useState("");
  const [customAnonKey, setCustomAnonKey] = useState("");
  const [customServiceRole, setCustomServiceRole] = useState("");

  useEffect(() => {
    if (!sessionLoaded || !isAdmin) return;
    fetch("/api/setup-db", { cache: "no-store" })
      .then(r => r.json())
      .then(d => {
        if (d.success) {
          setDbSql(d.sql || "");
          setDbSqlEditorUrl(d.sqlEditorUrl || null);
          setDbCurrentUrl(d.currentUrl || null);
        }
      })
      .catch(() => {});
  }, [sessionLoaded, isAdmin]);

  async function checkDatabase(targetUrl?: string, targetRole?: string) {
    setDbCheckLoading(true);
    setDbCheckResult(null);
    try {
      const params = new URLSearchParams({ check: "1" });
      if (targetUrl) params.set("url", targetUrl);
      if (targetRole) params.set("serviceRole", targetRole);
      const r = await fetch(`/api/setup-db?${params.toString()}`, { cache: "no-store" });
      const d = await r.json();
      setDbCheckResult({
        ok: !!d.success,
        present: d.present || [],
        missing: d.missing || [],
        error: d.error,
      });
    } catch (e: any) {
      setDbCheckResult({ ok: false, present: [], missing: [], error: e.message });
    } finally {
      setDbCheckLoading(false);
    }
  }

  async function copySql() {
    try {
      await navigator.clipboard.writeText(dbSql);
      setDbCopied(true);
      setTimeout(() => setDbCopied(false), 2500);
    } catch {
      toast.error("Não consegui copiar. Selecione o texto manualmente e copie com Ctrl+C.");
    }
  }

  // Load session to determine admin status BEFORE firing admin-only API fetches
  useEffect(() => {
    fetch("/api/auth/session", { cache: "no-store" })
      .then(r => r.json())
      .then(d => {
        const adminOk = !!d.authenticated && !!d.isAdmin && !d.impersonating;
        if (d.authenticated) {
          setIsAdmin(adminOk);
        }
        if (!adminOk) {
          setLoading(false);
        }
      })
      .catch(() => {
        setLoading(false);
      })
      .finally(() => setSessionLoaded(true));
  }, []);

  // Load current config (admin only)
  useEffect(() => {
    if (!sessionLoaded || !isAdmin) return;
    fetch("/api/ai-organize/config", { cache: "no-store" })
      .then(r => r.json())
      .then(d => {
        if (d.success && d.config) {
          setHasKey(!!d.config.has_api_key);
          setHasOrKey(!!d.config.has_openrouter_key);
          setHasNvKey(!!d.config.has_nvidia_key);
          if (Array.isArray(d.config.nvidia_accounts)) {
            setNvAccountsList(d.config.nvidia_accounts);
          }
          if (Array.isArray(d.config.openrouter_keys)) {
            setOrKeysList(d.config.openrouter_keys);
          }
          // Conexões do gateway (várias contas). As chaves vêm mascaradas
          // (has_api_key) — o campo de chave fica vazio = "manter a salva".
          const eps = Array.isArray(d.config.gateway_endpoints) ? d.config.gateway_endpoints : [];
          setGwConns(eps.map((e: any) => ({
            id: String(e.id ?? ""),
            label: String(e.label ?? ""),
            baseUrl: String(e.base_url ?? ""),
            apiKey: "",
            hasApiKey: !!e.has_api_key,
            testResult: null,
          })));
          if (typeof d.config.gateway_fallback_model === "string") setGwFallback(d.config.gateway_fallback_model || "");
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [sessionLoaded, isAdmin]);

  async function handleSaveOpenRouter() {
    if (!orKey.trim()) {
      toast.error("Cole a API Key do OpenRouter antes de salvar.");
      return;
    }
    setOrSaving(true);
    try {
      const r = await fetch("/api/ai-organize/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ add_openrouter_key: orKey.trim() }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao salvar");
      setHasOrKey(true);
      setOrKey("");
      // Recarrega lista
      const cf = await fetch("/api/ai-organize/config", { cache: "no-store" }).then(res => res.json());
      if (cf?.success && Array.isArray(cf.config?.openrouter_keys)) {
        setOrKeysList(cf.config.openrouter_keys);
      }
      toast.success("API Key do OpenRouter adicionada com sucesso! O sistema usará rotação automática 9Router-style caso uma chave atinja 429/limite de quota.");
    } catch (e: any) {
      toast.error("Erro: " + e.message);
    } finally {
      setOrSaving(false);
    }
  }

  async function handleRemoveOpenRouterKey(index: number) {
    const confirmed = await confirmAction({
      title: "Remover chave OpenRouter",
      description: "Tem certeza que deseja remover esta chave do OpenRouter?",
      confirmLabel: "Remover",
      variant: "destructive",
    });
    if (!confirmed) return;
    setOrSaving(true);
    try {
      const r = await fetch("/api/ai-organize/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remove_openrouter_key_index: index }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao remover");
      const cf = await fetch("/api/ai-organize/config", { cache: "no-store" }).then(res => res.json());
      if (cf?.success) {
        setHasOrKey(!!cf.config?.has_openrouter_key);
        setOrKeysList(Array.isArray(cf.config?.openrouter_keys) ? cf.config.openrouter_keys : []);
      }
    } catch (e: any) {
      toast.error("Erro: " + e.message);
    } finally {
      setOrSaving(false);
    }
  }

  async function handleReorderOpenRouterKey(fromIndex: number, toIndex: number) {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= orKeysList.length || toIndex >= orKeysList.length) return;
    setOrSaving(true);
    try {
      const r = await fetch("/api/ai-organize/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reorder_openrouter_key_index: fromIndex,
          reorder_openrouter_key_to: toIndex,
        }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao alterar prioridade");
      const cf = await fetch("/api/ai-organize/config", { cache: "no-store" }).then(res => res.json());
      if (cf?.success) {
        setHasOrKey(!!cf.config?.has_openrouter_key);
        setOrKeysList(Array.isArray(cf.config?.openrouter_keys) ? cf.config.openrouter_keys : []);
      }
    } catch (e: any) {
      toast.error("Erro: " + e.message);
    } finally {
      setOrSaving(false);
    }
  }

  async function handleTestOpenRouter() {
    if (!orKey.trim() && !hasOrKey) {
      setOrTestResult({ ok: false, message: "Cole uma API Key para testar, ou salve primeiro." });
      return;
    }
    setOrTesting(true);
    setOrTestResult(null);
    try {
      if (orKey.trim()) {
        // Testa a chave digitada direto no OpenRouter.
        const r = await fetch("https://openrouter.ai/api/v1/models", {
          headers: { Authorization: `Bearer ${orKey.trim()}` },
        });
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error?.message || "Chave inválida");
        const count = Array.isArray(j?.data) ? j.data.length : 0;
        setOrTestResult({ ok: true, message: "Chave válida!", count });
      } else {
        // Usa a chave central via /api/ai-models (conta só os do OpenRouter).
        const r = await fetch("/api/ai-models", { cache: "no-store" });
        const d = await r.json();
        if (!d.success) throw new Error(d.error || "Falha");
        const count = (d.models || []).filter((m: any) => m.provider === "openrouter").length;
        setOrTestResult({ ok: true, message: "Chave central válida!", count });
      }
    } catch (e: any) {
      setOrTestResult({ ok: false, message: e.message });
    } finally {
      setOrTesting(false);
    }
  }

  async function handleSaveNvidia() {
    if (!nvKey.trim()) {
      toast.error("Cole a API Key da NVIDIA (nvapi-...) antes de salvar.");
      return;
    }
    setNvSaving(true);
    try {
      const label = nvLabel.trim() || `Conta ${nvAccountsList.length + 1}`;
      const r = await fetch("/api/ai-organize/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          add_nvidia_account: { label, apiKey: nvKey.trim() },
        }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao salvar");

      const cfgRes = await fetch("/api/ai-organize/config", { cache: "no-store" });
      const cfgData = await cfgRes.json();
      if (cfgData.success && cfgData.config) {
        setHasNvKey(!!cfgData.config.has_nvidia_key);
        if (Array.isArray(cfgData.config.nvidia_accounts)) {
          setNvAccountsList(cfgData.config.nvidia_accounts);
        }
      }
      setNvKey("");
      setNvLabel("");
      setNvTestResult(null);
      toast.success(`Conta NVIDIA "${label}" salva com sucesso! Os modelos NVIDIA NIM agora estão disponíveis com failover automático.`);
    } catch (e: any) {
      toast.error("Erro: " + e.message);
    } finally {
      setNvSaving(false);
    }
  }

  async function handleRemoveNvidiaAccount(id: string) {
    const confirmed = await confirmAction({
      title: "Remover conta NVIDIA",
      description: "Tem certeza que deseja remover esta conta da NVIDIA?",
      confirmLabel: "Remover",
      variant: "destructive",
    });
    if (!confirmed) return;
    setNvSaving(true);
    try {
      const r = await fetch("/api/ai-organize/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remove_nvidia_account_id: id }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao remover conta");

      const cfgRes = await fetch("/api/ai-organize/config", { cache: "no-store" });
      const cfgData = await cfgRes.json();
      if (cfgData.success && cfgData.config) {
        setHasNvKey(!!cfgData.config.has_nvidia_key);
        setNvAccountsList(Array.isArray(cfgData.config.nvidia_accounts) ? cfgData.config.nvidia_accounts : []);
      }
      setNvTestResult(null);
    } catch (e: any) {
      toast.error("Erro: " + e.message);
    } finally {
      setNvSaving(false);
    }
  }

  async function handleRemoveNvidia() {
    const confirmed = await confirmAction({
      title: "Remover contas NVIDIA",
      description: "Tem certeza que deseja remover todas as contas e chaves da NVIDIA?",
      confirmLabel: "Remover todas",
      variant: "destructive",
    });
    if (!confirmed) return;
    setNvSaving(true);
    try {
      const r = await fetch("/api/ai-organize/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nvidia_api_key: "", nvidia_accounts: [] }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao remover");
      setHasNvKey(false);
      setNvAccountsList([]);
      setNvKey("");
      setNvLabel("");
      setNvTestResult(null);
    } catch (e: any) {
      toast.error("Erro: " + e.message);
    } finally {
      setNvSaving(false);
    }
  }

  async function handleTestNvidia(keyToTest?: string) {
    const targetKey = (typeof keyToTest === "string" ? keyToTest : nvKey).trim();
    if (!targetKey && !hasNvKey) {
      setNvTestResult({ ok: false, message: "Cole uma API Key para testar, ou salve uma conta primeiro." });
      return;
    }
    setNvTesting(true);
    setNvTestResult(null);
    try {
      const r = await fetch("/api/nvidia/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: targetKey }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao validar chave");
      setNvTestResult({ ok: true, message: d.message || "Chave NVIDIA válida!", count: d.count });
    } catch (e: any) {
      setNvTestResult({ ok: false, message: e.message });
    } finally {
      setNvTesting(false);
    }
  }

  // ---- Conexões do gateway (multi-conta) ----
  function addGwConn(preset?: { label?: string; baseUrl?: string }) {
    setGwConns((cs) => [
      ...cs,
      {
        id: `new_${Date.now()}_${cs.length}`,
        label: preset?.label || "",
        baseUrl: preset?.baseUrl || "",
        apiKey: "",
        hasApiKey: false,
        testResult: null,
      },
    ]);
  }
  function updateGwConn(id: string, patch: Partial<GwConn>) {
    setGwConns((cs) => cs.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }
  function removeGwConn(id: string) {
    setGwConns((cs) => cs.filter((c) => c.id !== id));
  }

  // Re-lê as conexões do servidor (ids reais + has_api_key) após salvar.
  async function refreshGatewayConns() {
    try {
      const r = await fetch("/api/ai-organize/config", { cache: "no-store" });
      const d = await r.json();
      if (d.success && d.config) {
        const eps = Array.isArray(d.config.gateway_endpoints) ? d.config.gateway_endpoints : [];
        setGwConns(eps.map((e: any) => ({
          id: String(e.id ?? ""),
          label: String(e.label ?? ""),
          baseUrl: String(e.base_url ?? ""),
          apiKey: "",
          hasApiKey: !!e.has_api_key,
          testResult: null,
        })));
        if (typeof d.config.gateway_fallback_model === "string") setGwFallback(d.config.gateway_fallback_model || "");
      }
    } catch { /* não-fatal */ }
  }

  // Testa UMA conexão direto no proxy: GET {url}/models (OpenAI-compatível).
  async function testGwConn(id: string) {
    const c = gwConns.find((x) => x.id === id);
    if (!c || !c.baseUrl.trim()) return;
    updateGwConn(id, { testing: true, testResult: null });
    try {
      const base = c.baseUrl.trim().replace(/\/+$/, "");
      const headers: Record<string, string> = {};
      if (c.apiKey.trim()) headers.Authorization = `Bearer ${c.apiKey.trim()}`;
      const r = await fetch(`${base}/models`, { headers });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        if ((r.status === 401 || r.status === 403) && c.hasApiKey && !c.apiKey.trim()) {
          throw new Error("Exige chave. Re-digite a chave pra testar (a já salva continua válida) ou apenas Salve.");
        }
        throw new Error(j?.error?.message || `Proxy respondeu ${r.status}. Está rodando e logado nesta conta?`);
      }
      const arr = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [];
      updateGwConn(id, { testResult: { ok: true, message: "Conexão respondendo!", count: arr.length } });
    } catch (e: any) {
      updateGwConn(id, { testResult: { ok: false, message: e.message } });
    } finally {
      updateGwConn(id, { testing: false });
    }
  }

  async function handleSaveGateway() {
    const conns = gwConns.filter((c) => c.baseUrl.trim());
    setGwSaving(true);
    try {
      const payload: Record<string, any> = {
        gateway_endpoints: conns.map((c) => {
          // id "new_*" vai vazio → o servidor gera um id estável.
          const o: Record<string, string> = {
            id: c.id.startsWith("new_") ? "" : c.id,
            label: c.label.trim(),
            base_url: c.baseUrl.trim(),
          };
          // Só envia a chave se foi DIGITADA (senão preserva a salva).
          if (c.apiKey.trim()) o.api_key = c.apiKey.trim();
          return o;
        }),
        gateway_fallback_model: gwFallback.trim(),
      };
      const r = await fetch("/api/ai-organize/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao salvar");
      await refreshGatewayConns();
      if (d.warning) {
        toast.warning("⚠ " + d.warning);
      } else if (conns.length === 0) {
        toast.info("Nenhuma conexão ativa. O sistema usa as API keys (Gemini/OpenRouter).");
      } else {
        toast.success(`${conns.length} conexão(ões) salva(s)! Em qualquer seletor de modelo, o grupo "Gateway (Assinatura)" lista os modelos das suas contas — sem gastar crédito de API. Se um proxy cair, o sistema usa o modelo de fallback automaticamente.`);
      }
    } catch (e: any) {
      toast.error("Erro: " + e.message);
    } finally {
      setGwSaving(false);
    }
  }

  async function handleDisconnectGateway() {
    const confirmed = await confirmAction({
      title: "Desconectar Gateway de Assinatura",
      description: "Desconectar TODAS as contas do Gateway de Assinatura? O sistema volta a usar API key (Gemini/OpenRouter). Você pode reconectar quando quiser.",
      confirmLabel: "Desconectar tudo",
      variant: "destructive",
    });
    if (!confirmed) {
      return;
    }
    setGwSaving(true);
    try {
      const r = await fetch("/api/ai-organize/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        // Lista vazia + limpa os campos legados = desconecta tudo.
        body: JSON.stringify({ gateway_endpoints: [], gateway_base_url: "", gateway_api_key: "" }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao desconectar");
      setGwConns([]);
      toast.success("Todas as conexões desconectadas. O sistema voltou a usar as API keys configuradas.");
    } catch (e: any) {
      toast.error("Erro: " + e.message);
    } finally {
      setGwSaving(false);
    }
  }

  // ---- Conector embutido (1 clique) ----

  async function pxCall(payload: Record<string, any>) {
    const r = await fetch("/api/gateway-proxy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const d = await r.json();
    if (!d.success) throw new Error(d.error || "Falha no conector.");
    return d;
  }

  async function refreshProxyStatus() {
    try {
      const d = await pxCall({ action: "status" });
      // Só atualiza o state se o status realmente mudou — evita re-render
      // (e o pisca-pisca do badge) quando a resposta é idêntica à atual.
      setPxStatus((prev) => (JSON.stringify(prev) === JSON.stringify(d.status) ? prev : d.status));
    } catch {
      /* sem permissão/rota — a seção mostra estado desconhecido */
    }
  }

  useEffect(() => {
    if (!sessionLoaded || !isAdmin) return;
    void Promise.resolve().then(() => refreshProxyStatus());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionLoaded, isAdmin]);

  /**
   * AUTO-START do proxy: ao focar na aba "Contas Grátis (Gateway)", se o proxy
   * está instalado mas desligado, liga sozinho em background. O proxy é um
   * processo à parte e morre a cada reboot/dev-server restart — sem isso as
   * contas somem da lista e os modelos sumiriam dos seletores (parecendo que
   * "não salvou", embora o Supabase esteja ok). É idempotente: `startProxy()`
   * no servidor devolve o status atual se a porta já responde.
   */
  useEffect(() => {
    if (activeTab !== "gateway") return;
    // Só tenta uma vez por sessão; reseta se o status confirmar que desligou de
    // novo (ex.: usuário clicou em Desligar manualmente depois).
    if (pxAutoStartTriedRef.current) return;
    // Precisa saber o status primeiro — se ainda está carregando (null) ou já
    // está rodando, não faz nada aqui.
    if (!pxStatus || pxStatus.running) return;
    if (!pxStatus.installed) return; // nada a ligar — a UI oferece "Instalar".

    pxAutoStartTriedRef.current = true;
    let alive = true;

    (async () => {
      setPxAutoStarting(true);
      try {
        await pxCall({ action: "start" });
      } catch {
        /* silencioso: se não conseguir ligar, o badge mostra "desligado" */
      } finally {
        if (alive) {
          await refreshProxyStatus();
          setPxAutoStarting(false);
        }
      }
    })();

    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, pxStatus?.running, pxStatus?.installed]);

  async function handlePxAction(action: "install" | "start" | "stop") {
    setPxError(null);
    setPxBusy(action);
    try {
      const d = await pxCall({ action });
      setPxStatus(d.status);
    } catch (e: any) {
      setPxError(e.message);
    } finally {
      setPxBusy(null);
    }
  }

  /**
   * Garante que existe (e está salva) uma conexão apontando pro conector local.
   * Chamada após um login OAuth dar certo — é o que faz os modelos da conta
   * aparecerem nos seletores sem o usuário preencher nada.
   */
  async function ensureLocalConnSaved(v1Url: string) {
    const norm = (u: string) => u.trim().replace(/\/+$/, "");
    const exists = gwConns.some((c) => norm(c.baseUrl) === norm(v1Url));
    const list = exists
      ? gwConns.filter((c) => c.baseUrl.trim())
      : [
          ...gwConns.filter((c) => c.baseUrl.trim()),
          { id: "", label: "Conector local (painel)", baseUrl: v1Url, apiKey: "", hasApiKey: false } as GwConn,
        ];
    const payload: Record<string, any> = {
      gateway_endpoints: list.map((c) => {
        const o: Record<string, string> = {
          id: c.id.startsWith("new_") ? "" : c.id,
          label: c.label.trim() || "Conector local (painel)",
          base_url: c.baseUrl.trim(),
        };
        if (c.apiKey.trim()) o.api_key = c.apiKey.trim();
        return o;
      }),
    };
    const r = await fetch("/api/ai-organize/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const d = await r.json();
    if (!d.success) throw new Error(d.error || "Login ok, mas falhou ao salvar a conexão.");
    await refreshGatewayConns();
  }

  /**
   * Fluxo completo "conectar conta": instala/liga o conector se preciso, pede a
   * URL de login OAuth, abre numa aba e fica esperando a confirmação. No fim,
   * salva a conexão local sozinho. O usuário só faz o login na conta dele.
   */
  async function handleConnectAccount(provider: "gemini" | "claude" | "openai" | "antigravity") {
    setPxError(null);
    setPxBusy(`login-${provider}`);
    pxCancelRef.current = false;
    try {
      // 1) Garante conector instalado e ligado (tudo automático).
      let st = pxStatus;
      if (!st?.running) {
        const d = await pxCall({ action: st?.installed ? "start" : "install" });
        st = d.status;
        setPxStatus(d.status);
      }
      // 2) Pede a URL de login e abre pro usuário autenticar na conta.
      const start = await pxCall({ action: "login-start", provider });
      setPxLogin({ provider, url: start.url });
      window.open(start.url, "_blank", "noopener"); // pode ser bloqueado — o banner tem o link
      // 3) Espera o login concluir (até 6 min, checando a cada 2,5s). Dá tempo
      //    inclusive de colar a URL de callback quando o painel roda em VPS.
      const deadline = Date.now() + 6 * 60 * 1000;
      while (Date.now() < deadline && !pxCancelRef.current) {
        await new Promise((r) => setTimeout(r, 2500));
        const s = await pxCall({ action: "login-status", state: start.state });
        if (s.status === "ok") {
          await ensureLocalConnSaved(String(start.v1Url || s.v1Url || "http://127.0.0.1:8317/v1"));
          await refreshProxyStatus();
          toast.success("Conta conectada! Os modelos dela já aparecem no grupo \"Gateway (Assinatura)\" de todos os seletores — sem gastar API.");
          return;
        }
        if (s.status === "error") throw new Error(s.error || "O login falhou. Tente de novo.");
      }
      if (!pxCancelRef.current) throw new Error("Tempo esgotado esperando o login. Clique de novo pra tentar outra vez.");
    } catch (e: any) {
      setPxError(e.message);
    } finally {
      setPxBusy(null);
      setPxLogin(null);
      setPxCallbackUrl("");
    }
  }

  /** Reconhece uma URL de callback OAuth (localhost:porta/...?code=...). */
  function looksLikeCallbackUrl(s: string): boolean {
    const t = (s || "").trim();
    return (
      /^https?:\/\/(localhost|127\.0\.0\.1):\d+\/\S*[?&]code=/i.test(t) ||
      /(oauth2?callback|auth\/callback)\S*[?&]code=/i.test(t)
    );
  }

  /**
   * Reconhece um userToken do DeepSeek. O token vive em
   * localStorage.getItem('userToken') no chat.deepseek.com. O DeepSeek JÁ USOU
   * dois formatos — aceitamos ambos:
   *   1) JWT antigo: começa com "eyJ", 3 partes base64 separadas por ".".
   *   2) Wrapper JSON novo: {"value":"<base64>","__version":"0"} — o token real
   *      está no campo `value` (base64 puro, sem pontos). Confirmado por um
   *      usuário real (2026-06): o console devolve exatamente esse shape.
   * Limpa aspas/JSON wrapper antes de validar. Não confunde com URLs ou texto
   * comum. Usada pela detecção automática de clipboard (padrão do Antigravity).
   * Devolve o texto LIMPO (token puro ou o JSON original — o backend limpa de
   * novo de forma tolerante) ou `null` se não parecer um token.
   */
  function looksLikeDeepSeekToken(raw: string): string | null {
    const t = (raw || "").trim();
    if (!t) return null;
    // Limpa aspas/backticks que o console às vezes cola em volta.
    const outer = t.replace(/^["'`]+|["'`]+$/g, "").trim();
    // Caso 2 (atual): wrapper JSON do DeepSeek. Se parseou e tem um `value`
    // (ou userToken/token) com cara de token (>= 20 chars), devolve o JSON
    // inteiro LIMPO — o backend (cleanTokenString) extrai o valor de novo.
    if (outer.startsWith("{")) {
      try {
        const j = JSON.parse(outer);
        const c = j.userToken || j.token || j.access_token || j.value || j.user_token;
        if (typeof c === "string" && c.trim().length >= 20) {
          return outer; // devolve o JSON limpo; backend extrai `value`.
        }
      } catch { /* não é JSON válido — segue pra tentar como token cru */ }
    }
    // Caso 1 (legado): JWT clássico. 3+ partes separadas por ".", primeira eyJ.
    const jwtParts = outer.split(".");
    if (jwtParts.length >= 3 && /^eyJ[A-Za-z0-9_-]+$/.test(jwtParts[0]) && outer.length >= 40) {
      return outer;
    }
    // Caso 3: token cru (sem wrapper) que parece base64 longo — aceita se for
    // suficientemente longo e não parecer URL/texto comum.
    if (outer.length >= 40 && /^[A-Za-z0-9+/_\-=]+$/.test(outer) && !outer.includes(" ")) {
      return outer;
    }
    return null;
  }

  /**
   * Entrega a URL de callback ao servidor, que repassa ao conector (localhost
   * do servidor). Compartilhado pelo botão manual, pelo "colar do clipboard" e
   * pela detecção automática. Retorna true se deu certo.
   */
  async function submitCallbackUrl(rawUrl: string): Promise<boolean> {
    const url = (rawUrl || "").trim();
    if (!url) return false;
    setPxError(null);
    try {
      // provider ativo → o conector usa o endpoint /oauth-callback certo.
      await pxCall({ action: "login-callback", url, provider: pxLogin?.provider });
      setPxCallbackUrl("");
      return true;
    } catch (e: any) {
      setPxError(e.message);
      return false;
    }
  }

  /** Botão "Concluir login" (campo de texto manual — último recurso). */
  async function handlePxCallbackPaste() {
    await submitCallbackUrl(pxCallbackUrl);
  }

  /** Salva o apelido digitado pra uma conta logada (sidecar no servidor). */
  async function handleRenameAccount(name: string) {
    const label = (pxLabelDraft[name] ?? "").trim();
    setPxAcctBusy(name);
    setPxError(null);
    try {
      const d = await pxCall({ action: "rename-account", name, label });
      setPxStatus(d.status);
      setPxLabelDraft((m) => { const n = { ...m }; delete n[name]; return n; });
    } catch (e: any) {
      setPxError(e.message);
    } finally {
      setPxAcctBusy(null);
    }
  }

  /** Remove a conta logada (apaga o arquivo OAuth do conector). */
  async function handleDeleteAccount(acc: PxAccount) {
    const friendly = acc.label || acc.email || acc.name;
    const confirmed = await confirmAction({
      title: "Remover conta do conector",
      description: `Remover a conta "${friendly}" do conector?\n\nEla precisará logar de novo se quiser usar.`,
      confirmLabel: "Remover",
      variant: "destructive",
    });
    if (!confirmed) return;
    setPxAcctBusy(acc.name);
    setPxError(null);
    try {
      const d = await pxCall({ action: "delete-account", name: acc.name });
      setPxStatus(d.status);
    } catch (e: any) {
      setPxError(e.message);
    } finally {
      setPxAcctBusy(null);
    }
  }

  /**
   * Pausa a conta — o conector deixa de rotacionar pra ela. Anti-banimento
   * REAL: a credencial OAuth fica salva, só "estacionada". Pra retomar, basta
   * clicar em Retomar.
   */
  async function handlePauseAccount(acc: PxAccount) {
    setPxAcctBusy(acc.name);
    setPxError(null);
    try {
      const d = await pxCall({ action: "pause-account", name: acc.name });
      setPxStatus(d.status);
    } catch (e: any) {
      setPxError(e.message);
    } finally {
      setPxAcctBusy(null);
    }
  }

  /** Move a conta de volta pra rotação. */
  async function handleResumeAccount(acc: PxAccount) {
    setPxAcctBusy(acc.name);
    setPxError(null);
    try {
      const d = await pxCall({ action: "resume-account", name: acc.name });
      setPxStatus(d.status);
    } catch (e: any) {
      setPxError(e.message);
    } finally {
      setPxAcctBusy(null);
    }
  }

  // ---------------- DeepSeek "modo conta" (chat.deepseek.com) ----------------
  // ⚠ Reverse-engineering — ToS do DeepSeek proíbe. O usuário aceitou o risco.
  // Tudo aqui é ISOLADO: rotas /api/deepseek-chat/*, storage local, sem mexer
  // em Supabase nem no conector OAuth. Se quebrar, nada mais é afetado.

  /** Chama o CRUD admin de tokens DeepSeek. */
  async function dsCall(payload: any): Promise<any> {
    const r = await fetch("/api/deepseek-chat/manage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const d = await r.json();
    if (!d.success) throw new Error(d.error || "Falha no DeepSeek manage.");
    return d;
  }

  async function refreshDsTokens() {
    try { const d = await dsCall({ action: "list" }); setDsTokens(d.tokens || []); }
    catch { /* sem permissão / erro — UI mostra vazio */ }
  }

  useEffect(() => {
    if (!sessionLoaded || !isAdmin) return;
    void Promise.resolve().then(() => refreshDsTokens());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionLoaded, isAdmin]);

  // Quando há subscription ativa, faz polling leve a cada 15s: atualiza
  // tokens (pra mostrar conta nova capturada pelo userscript) E subs (pra
  // mostrar contador de syncs/imports). Para sozinho quando a subscription
  // some.
  useEffect(() => {
    if (!dsSubs.length) return;
    const iv = setInterval(() => { void refreshDsTokens(); void refreshDsSubs(); }, 15000);
    return () => clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dsSubs.length]);

  /**
   * Polling ACELERADO (3s) durante o fluxo 1-clique: caça o token chegando via
   * userscript e, quando aparece uma conta nova, desliga sozinho e mostra "✓
   * conta conectada". Timeout de ~6min pra não rodar pra sempre se o usuário
   * desistir. É o que dá a sensação de "só logou e conectou".
   */
  useEffect(() => {
    if (!dsWaitingConnect) return;
    const baseline = dsTokens.length;
    const deadline = Date.now() + 6 * 60 * 1000;
    let active = true;
    const iv = setInterval(async () => {
      if (!active) return;
      if (Date.now() > deadline) { setDsWaitingConnect(false); clearInterval(iv); return; }
      try {
        const d = await dsCall({ action: "list" });
        const list: DsTok[] = d.tokens || [];
        setDsTokens(list);
        if (list.length > baseline) {
          // Conta chegou! Desliga a espera e mostra sucesso.
          setDsWaitingConnect(false);
          clearInterval(iv);
          const newest = list[list.length - 1];
          setDsTestResult({
            ok: true,
            detail: `Conta "${newest?.label || "DeepSeek"}" conectada automaticamente! Já pode usar nos agentes.`,
          });
        }
      } catch { /* polling silencioso */ }
    }, 3000);
    return () => { active = false; clearInterval(iv); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dsWaitingConnect]);

  /**
   * Garante que existe um gateway_endpoint apontando pro proxy DeepSeek local
   * (assim os modelos aparecem nos seletores via descoberta dinâmica). Chamado
   * uma vez quando o usuário adiciona o PRIMEIRO token.
   */
  async function ensureDsGatewayRegistered() {
    const dsBase = `${window.location.origin}/api/deepseek-chat/v1`;
    const norm = (u: string) => u.trim().replace(/\/+$/, "");
    if (gwConns.some((c) => norm(c.baseUrl) === norm(dsBase))) return;
    const list = [
      ...gwConns.filter((c) => c.baseUrl.trim()),
      { id: "", label: "DeepSeek (sessão da conta)", baseUrl: dsBase, apiKey: "", hasApiKey: false } as GwConn,
    ];
    const payload = {
      gateway_endpoints: list.map((c) => {
        const o: Record<string, string> = {
          id: c.id.startsWith("new_") ? "" : c.id,
          label: c.label.trim() || "Conexão",
          base_url: c.baseUrl.trim(),
        };
        if (c.apiKey.trim()) o.api_key = c.apiKey.trim();
        return o;
      }),
    };
    const r = await fetch("/api/ai-organize/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const d = await r.json();
    if (!d.success) throw new Error(d.error || "Token salvo, mas falhou ao registrar o gateway.");
    await refreshGatewayConns();
  }

  async function handleDsAddToken() {
    const token = dsToken.trim();
    if (!token) { setDsError("Cole o userToken antes de salvar."); return; }
    setDsBusy("add");
    setDsError(null);
    setDsTestResult(null);
    try {
      const added = await dsCall({ action: "add", token, label: dsLabel.trim() || `DeepSeek ${dsTokens.length + 1}` });
      await refreshDsTokens();
      await ensureDsGatewayRegistered().catch(() => { /* não-fatal: token salvo, gateway falhou */ });
      setDsToken("");
      setDsLabel("");
      // Teste automático: confirma na hora se a conta está viva + PoW funciona.
      // Best-effort (não bloqueia) — se falhar, mostra o motivo pro usuário.
      const tid = added?.token?.id;
      if (tid) {
        setDsTestResult({ ok: false, detail: "Testando conexão com o DeepSeek…" });
        try {
          const t = await dsCall({ action: "test", id: tid });
          setDsTestResult({ ok: !!t.ok, detail: t.detail || (t.ok ? "OK" : "Falhou") });
          await refreshDsTokens(); // o teste pode ter auto-pausado o token
        } catch (e: any) {
          setDsTestResult({ ok: false, detail: e.message || "Não foi possível testar." });
        }
      }
    } catch (e: any) { setDsError(e.message); }
    finally { setDsBusy(null); }
  }

  async function handleDsTogglePause(t: DsTok) {
    setDsBusy(t.id);
    setDsError(null);
    try {
      await dsCall({ action: "update", id: t.id, paused: !t.paused });
      await refreshDsTokens();
    } catch (e: any) { setDsError(e.message); }
    finally { setDsBusy(null); }
  }

  async function handleDsRename(t: DsTok) {
    const label = (dsLabelDraft[t.id] ?? "").trim();
    if (!label) return;
    setDsBusy(t.id);
    setDsError(null);
    try {
      await dsCall({ action: "update", id: t.id, label });
      await refreshDsTokens();
      setDsLabelDraft((m) => { const n = { ...m }; delete n[t.id]; return n; });
    } catch (e: any) { setDsError(e.message); }
    finally { setDsBusy(null); }
  }

  async function handleDsTestToken(t: DsTok) {
    setDsBusy(t.id);
    setDsError(null);
    setDsTestResult({ ok: false, detail: `Testando conta "${t.label}"…` });
    try {
      const res = await dsCall({ action: "test", id: t.id });
      setDsTestResult({ ok: !!res.ok, detail: res.detail || (res.ok ? "OK" : "Falhou") });
      await refreshDsTokens();
    } catch (e: any) {
      setDsTestResult({ ok: false, detail: e.message || "Erro ao testar conta." });
    } finally {
      setDsBusy(null);
    }
  }

  async function handleDsDelete(t: DsTok) {
    const confirmed = await confirmAction({
      title: "Remover conta DeepSeek",
      description: `Remover a conta DeepSeek "${t.label}"?\n\nVocê precisará capturar o userToken de novo se quiser reconectar.`,
      confirmLabel: "Remover",
      variant: "destructive",
    });
    if (!confirmed) return;
    setDsBusy(t.id);
    setDsError(null);
    try {
      await dsCall({ action: "delete", id: t.id });
      await refreshDsTokens();
    } catch (e: any) { setDsError(e.message); }
    finally { setDsBusy(null); }
  }

  /**
   * Monta o corpo JS do bookmarklet — código que roda no chat.deepseek.com
   * quando o usuário clica. Tenta achar o userToken em vários lugares (chave
   * direta, JSON wrapping, todas as keys do localStorage), e manda pro painel
   * via fetch CORS (a rota responde com Access-Control-Allow-Origin:*).
   *
   * O paineUrl e o code são interpolados de forma JSON-segura.
   */
  function buildBookmarkletHref(painelUrl: string, code: string): string {
    const safeP = JSON.stringify(painelUrl);
    const safeC = JSON.stringify(code);
    // Tudo em 1 linha — javascript: URLs não comem newlines bem em alguns browsers.
    const body = `(function(){try{var P=${safeP};var C=${safeC};function msg(s,ok){var b=document.createElement('div');b.textContent=s;b.style.cssText='position:fixed;top:16px;right:16px;z-index:2147483647;background:#111;color:#fff;padding:12px 16px;border-radius:8px;border:1px solid '+(ok?'#10b981':'#ef4444')+';font:13px/1.4 sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.4)';document.body.appendChild(b);setTimeout(function(){b.remove();},5000);}function clean(t){if(!t||typeof t!=='string')return null;var c=t.trim().replace(/^"|"$/g,'');if(c.length>20)return c;return null;}var keys=['userToken','user_token','__token__','deepseek_token','accessToken','token','auth_token','sessionToken'];var t=null;for(var i=0;i<keys.length;i++){var raw=localStorage.getItem(keys[i])||sessionStorage.getItem(keys[i]);if(!raw)continue;if(raw.indexOf('{')===0){try{var j=JSON.parse(raw);var c=j.userToken||j.token||j.access_token||j.accessToken||j.value||j.user_token;t=clean(c);if(t)break;}catch(_){}}t=clean(raw);if(t)break;}if(!t){for(var k in localStorage){try{var raw=localStorage.getItem(k);if(!raw)continue;if(raw.indexOf('{')===0){var j=JSON.parse(raw);var c=j.userToken||j.token||j.access_token||j.accessToken||j.value||j.user_token;t=clean(c);if(t)break;}t=clean(raw);if(t)break;}catch(_){}}}if(!t&&typeof document!=='undefined'&&document.cookie){var cp=document.cookie.split(';');for(var x=0;x<cp.length;x++){var p=cp[x].trim().split('=');var n=p[0]?p[0].trim():'';var v=p[1]?decodeURIComponent(p[1].trim()):'';if(['userToken','user_token','token','auth_token','accessToken'].indexOf(n)!==-1||n.indexOf('token')!==-1){t=clean(v);if(t)break;}}}if(!t){msg('Nao achei o token de login. Voce esta logado em chat.deepseek.com?',false);return;}fetch(P+'/api/deepseek-chat/import-bookmarklet',{method:'POST',headers:{'Content-Type':'text/plain'},body:JSON.stringify({code:C,token:t})}).then(function(r){return r.json();}).then(function(d){if(d.success){msg('Conta conectada com sucesso no painel!',true);}else{msg('Erro: '+(d.error||'falhou'),false);}}).catch(function(e){msg('Erro de rede: '+e.message,false);});}catch(e){msg('Erro: '+e.message,false);}})();`;
    return `javascript:${encodeURI(body)}`;
  }

  /** Pede ao servidor um importCode novo e prepara o link arrastável. */
  async function handleGenerateBookmarklet() {
    setDsBookmarkletBusy(true);
    setDsError(null);
    setDsBookmarkletCopied(false);
    try {
      const labelHint = dsLabel.trim() || undefined;
      const d = await dsCall({ action: "generate-import-code", labelHint });
      const href = buildBookmarkletHref(window.location.origin, d.code);
      setDsBookmarklet({ code: d.code, href, expiresAt: d.expiresAt });
    } catch (e: any) { setDsError(e.message); }
    finally { setDsBookmarkletBusy(false); }
  }

  // ---------------- Captura automática (userscript Tampermonkey) ----------
  async function refreshDsSubs() {
    try { const d = await dsCall({ action: "list-subscriptions" }); setDsSubs(d.subscriptions || []); }
    catch { /* não-fatal */ }
  }

  useEffect(() => {
    if (!sessionLoaded || !isAdmin) return;
    void refreshDsSubs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionLoaded, isAdmin]);

  /** Gera uma subscription nova. */
  /**
   * FLUXO 1-CLIQUE ("só logar e capturar"): abre o chat.deepseek.com numa aba
   * nova com a subscription embutida. Se o Tampermonkey já está instalado (1x na
   * vida), o userscript instala sozinho e captura o token no seu login — você
   * não precisa copiar nada. O painel fica de olho (polling 3s) e avisa "✓ conta
   * conectada" assim que o token chega.
   *
   * Por que precisa do Tampermonkey 1x: o navegador BLOQUEIA o painel de ler o
   * login de outra aba (CORS/isolamento de origem) e o DeepSeek BLOQUEIA ser
   * embutido num iframe (CSP frame-ancestors 'none' — confirmado). A extensão é
   * o único jeito de ser 100% automático a partir do login. Mas é UMA instalação
   * só, depois é pra sempre.
   */
  async function handleOneClickConnect() {
    setDsSubBusy(true);
    setDsError(null);
    setDsTestResult(null);
    try {
      // Gera (ou reusa) a subscription e monta a URL .user.js que o Tampermonkey
      // reconhece e abre a tela de instalação sozinho.
      let code = dsSubs[0]?.code || "";
      if (!code) {
        const d = await dsCall({ action: "generate-subscription" });
        code = d.subscription?.code;
        if (!code) throw new Error("Servidor não devolveu o código.");
        await refreshDsSubs();
      }
      const scriptUrl = `${window.location.origin}/api/deepseek-chat/userscript.user.js?sub=${encodeURIComponent(code)}`;
      // Abre o script (instalação Tampermonkey) numa aba — gesto de clique do
      // usuário, então não é bloqueado como popup.
      window.open(scriptUrl, "_blank", "noopener");
      // Pequeno respiro pro Tampermonkey processar, depois abre o chat.
      setTimeout(() => window.open("https://chat.deepseek.com", "_blank", "noopener"), 400);
      // Ativa a "espera ativa" — o polling acelerado (useEffect abaixo) detecta
      // a conta chegando e mostra o ✓ automaticamente.
      setDsWaitingConnect(true);
    } catch (e: any) {
      setDsError(e.message);
    } finally {
      setDsSubBusy(false);
    }
  }

  /**
   * Fluxo COLAR TOKEN (sem extensão — funciona em qualquer navegador, inclusive
   * Opera GX onde o Tampermonkey não injeta). Mesmo padrão do conector
   * Antigravity: abre o DeepSeek, o usuário copia o userToken, volta pro painel
   * e a detecção de clipboard captura sozinho (não clica em nada).
   */
  async function handleDsClipboardConnect() {
    setDsError(null);
    setDsTestResult(null);
    dsLastClipRef.current = "";
    // Abre o DeepSeek numa aba nova — gesto de clique, não é bloqueado como popup.
    window.open("https://chat.deepseek.com", "_blank", "noopener");
    setDsWaitingClipboard(true);
  }

  /**
   * Detecção AUTOMÁTICA de clipboard durante o fluxo de colar token (espelha o
   * useEffect do conector Antigravity). Enquanto espera, sempre que a aba ganha
   * foco (você volta do DeepSeek) ou a cada 2s, lê o clipboard e, se achar um
   * userToken válido do DeepSeek, conecta sozinho. Best-effort: se o navegador
   * bloquear a leitura, tem o campo manual como fallback.
   */
  useEffect(() => {
    if (!dsWaitingClipboard) return;
    let stopped = false;
    async function check() {
      if (stopped || typeof document === "undefined" || document.visibilityState !== "visible") return;
      let text = "";
      try {
        text = await navigator.clipboard.readText();
      } catch {
        return; // sem permissão/foco — silencioso (o campo manual vale)
      }
      text = (text || "").trim();
      if (!text || text === dsLastClipRef.current) return;
      const token = looksLikeDeepSeekToken(text);
      if (!token) return; // clipboard tem outra coisa — ignora
      dsLastClipRef.current = text;
      // Token válido! Salva, registra gateway e avisa o usuário.
      try {
        setDsTestResult({ ok: false, detail: "Token detectado! Conectando…" });
        await dsCall({ action: "add", token, label: dsLabel.trim() || `DeepSeek ${(dsTokens.length || 0) + 1}` });
        await refreshDsTokens();
        await ensureDsGatewayRegistered().catch(() => { /* não-fatal */ });
        setDsLabel("");
        setDsWaitingClipboard(false);
        // Limpa o clipboard por segurança (token é sensível).
        try { await navigator.clipboard.writeText(""); } catch { /* ok */ }
        // Testa se a conta está viva (PoW + sessão) e dá feedback real.
        const list = await dsCall({ action: "list" }).catch(() => null);
        const newest = list?.tokens?.[list.tokens.length - 1];
        if (newest?.id) {
          try {
            const t = await dsCall({ action: "test", id: newest.id });
            setDsTestResult({ ok: !!t.ok, detail: t.detail || (t.ok ? "OK" : "Falhou") });
            await refreshDsTokens();
          } catch (e: any) {
            setDsTestResult({ ok: false, detail: "Conectado, mas não foi possível testar agora." });
          }
        } else {
          setDsTestResult({ ok: true, detail: "Conta conectada!" });
        }
      } catch (e: any) {
        setDsError(e.message || "Falha ao salvar o token.");
        dsLastClipRef.current = ""; // permite nova tentativa
      }
    }
    const onFocus = () => { void check(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    const iv = setInterval(() => void check(), 2000);
    void check();
    return () => {
      stopped = true;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      clearInterval(iv);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dsWaitingClipboard]);

  async function handleRevokeSub(code: string) {
    const confirmed = await confirmAction({
      title: "Revogar subscription",
      description: "Revogar esta subscription?\n\nO userscript instalado vai parar de funcionar (mas você pode gerar outra e reinstalar).",
      confirmLabel: "Revogar",
      variant: "destructive",
    });
    if (!confirmed) return;
    setDsSubBusy(true);
    setDsError(null);
    try {
      await dsCall({ action: "revoke-subscription", code });
      await refreshDsSubs();
    } catch (e: any) { setDsError(e.message); }
    finally { setDsSubBusy(false); }
  }

  async function handleCopySubUrl(code: string) {
    const url = `${window.location.origin}/api/deepseek-chat/userscript.user.js?sub=${encodeURIComponent(code)}`;
    try {
      await navigator.clipboard.writeText(url);
      setDsSubCopied(code);
      setTimeout(() => setDsSubCopied((c) => (c === code ? null : c)), 2500);
    } catch {
      setDsError("Não consegui copiar. Selecione a URL manualmente.");
    }
  }

  /** Copia o javascript: URL pro clipboard (fallback se não der pra arrastar). */
  async function handleCopyBookmarklet() {
    if (!dsBookmarklet) return;
    try {
      await navigator.clipboard.writeText(dsBookmarklet.href);
      setDsBookmarkletCopied(true);
      setTimeout(() => setDsBookmarkletCopied(false), 2500);
    } catch {
      setDsError("Não consegui copiar. Clique com o botão direito no link e 'Copiar endereço'.");
    }
  }

  /**
   * Enquanto um bookmarklet ATIVO espera resposta, faz polling da lista de
   * tokens a cada 2,5s. Quando aparecer um token novo (count subiu), limpa o
   * estado do bookmarklet — usuário vê a nova conta na lista sem refresh.
   */
  useEffect(() => {
    if (!dsBookmarklet) return;
    const initialCount = dsTokens.length;
    const stopAt = dsBookmarklet.expiresAt;
    const iv = setInterval(async () => {
      if (Date.now() > stopAt) { setDsBookmarklet(null); clearInterval(iv); return; }
      try {
        const d = await dsCall({ action: "list" });
        const list: DsTok[] = d.tokens || [];
        if (list.length > initialCount) {
          setDsTokens(list);
          setDsBookmarklet(null);
          setDsLabel("");
          clearInterval(iv);
        }
      } catch { /* polling silencioso */ }
    }, 2500);
    return () => clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dsBookmarklet]);

  /** Rótulo amigável do provedor pra UI. */
  function providerLabel(provider: string): string {
    if (provider === "antigravity") return "Antigravity";
    if (provider === "claude") return "Claude";
    if (provider === "gemini") return "Gemini";
    if (provider === "openai") return "ChatGPT";
    return provider || "Conta";
  }

  /** Classes de cor por provedor — coerente com os botões de conectar. */
  function providerBadgeClass(provider: string): string {
    if (provider === "antigravity") return "bg-emerald-500/20 text-emerald-100 border-emerald-400/40";
    if (provider === "claude") return "bg-orange-500/15 text-orange-100 border-orange-500/40";
    if (provider === "gemini") return "bg-blue-500/15 text-blue-100 border-blue-500/40";
    if (provider === "openai") return "bg-teal-500/15 text-teal-100 border-teal-500/40";
    return "bg-white/10 text-white border-white/20";
  }

  /**
   * Estado ESTÁVEL do conector, derivado de pxStatus + pxAutoStarting numa fonte
   * única. Antes, o cabeçalho e o bloco de status calculavam a condição cada um
   * por si, o que fazia o badge flutuar (null→running) e parecer que piscava.
   * "starting" ganha prioridade sobre o status cru pra suavizar a transição
   * enquanto o auto-start está em andamento.
   */
  function pxBadgeState(): "starting" | "on" | "off" | "unknown" {
    if (pxAutoStarting) return "starting";
    if (!pxStatus) return "unknown";
    if (pxStatus.running && pxStatus.managementReady) return "on";
    return "off";
  }

  /** Botão "Colar do clipboard" — 1 clique, sem digitar (gesto = permissão). */
  async function handlePxPasteFromClipboard() {
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch {
      setPxError("Não consegui ler o clipboard. Cole a URL no campo abaixo e clique em Concluir login.");
      return;
    }
    if (!looksLikeCallbackUrl(text)) {
      setPxError('O que está copiado não parece a URL do login (precisa ter "code="). Copie a URL inteira da aba que deu erro.');
      setPxCallbackUrl(text.trim());
      return;
    }
    pxLastClipRef.current = text.trim();
    await submitCallbackUrl(text);
  }

  /**
   * Detecção AUTOMÁTICA: enquanto espera o login, sempre que o painel ganhar
   * foco (você volta da aba de erro) ou a cada 1,5s, lê o clipboard e, se for a
   * URL de callback, conclui sozinho — você só precisa COPIAR a URL (Ctrl+C).
   * Best-effort: se o navegador bloquear a leitura, o botão/campo manual valem.
   */
  useEffect(() => {
    if (!pxLogin) return;
    let stopped = false;
    async function check() {
      if (stopped || typeof document === "undefined" || document.visibilityState !== "visible") return;
      let text = "";
      try {
        text = await navigator.clipboard.readText();
      } catch {
        return; // sem permissão/foco — silencioso
      }
      text = (text || "").trim();
      if (!text || text === pxLastClipRef.current || !looksLikeCallbackUrl(text)) return;
      pxLastClipRef.current = text;
      const ok = await submitCallbackUrl(text);
      if (!ok) pxLastClipRef.current = ""; // permite nova tentativa
    }
    const onFocus = () => { void check(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    const iv = setInterval(() => void check(), 1500);
    void check();
    return () => {
      stopped = true;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      clearInterval(iv);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pxLogin]);

  async function handleSave() {
    if (!apiKey.trim()) {
      toast.error("Cole a API Key antes de salvar.");
      return;
    }
    setSaving(true);
    try {
      const r = await fetch("/api/ai-organize/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: apiKey.trim() }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao salvar");
      setHasKey(true);
      setApiKey("");
      toast.success("API Key salva! Todos os serviços (Agente IA, Disparo, Follow-up, Organizador) já estão usando essa chave.");
    } catch (e: any) {
      toast.error("Erro: " + e.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    if (!apiKey.trim() && !hasKey) {
      setTestResult({ ok: false, message: "Cole uma API Key para testar, ou salve primeiro." });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      // Se o usuário digitou uma key nova, testa ela direto no Google.
      // Se não, usa a central (via /api/ai-models que lê do ai_organizer_config).
      if (apiKey.trim()) {
        const r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey.trim())}`
        );
        const j = await r.json();
        if (!r.ok) throw new Error(j.error?.message || "Chave inválida");
        const geminiModels = (j.models || []).filter((m: any) => m.name?.includes("gemini"));
        setTestResult({ ok: true, message: "Chave válida!", count: geminiModels.length });
      } else {
        const r = await fetch("/api/ai-models");
        const d = await r.json();
        if (!d.success) throw new Error(d.error || "Falha");
        setTestResult({ ok: true, message: "Chave central válida!", count: d.models?.length || 0 });
      }
    } catch (e: any) {
      setTestResult({ ok: false, message: e.message });
    } finally {
      setTesting(false);
    }
  }

  const selectedSection = settingsSections.find((section) => section.id === activeTab)!;

  return (
    <div className={cn(styles.settings, "flex flex-col h-full max-h-full overflow-hidden")}>
      <Header />
      <main className={cn(styles.main, "flex-1 overflow-y-auto w-full mobile-safe-bottom")}>
        <div className={styles.heading}>
          <div>
            <h1><Settings2 aria-hidden="true" /> Configurações</h1>
            <p>{isAdmin ? "Integrações e preferências do sistema, em um só lugar." : "Configurações da sua conta."}</p>
          </div>
          {isAdmin && <span className={styles.adminBadge}>Acesso de administrador</span>}
        </div>

        {(!sessionLoaded || (isAdmin && loading)) && (
          <p className={styles.loading} role="status"><Loader2 className="w-4 h-4 animate-spin" /> Carregando configurações…</p>
        )}

        {!isAdmin && sessionLoaded && (
          <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-5 text-sm text-amber-200 space-y-3">
            <div>
              <p className="font-bold">⚠ Configurações do sistema estão disponíveis apenas para administradores.</p>
              <p className="text-xs text-amber-200/75 mt-1">
                Contate seu administrador para alterar chaves globais de IA, servidores de WhatsApp ou banco de dados.
                Para gerenciar os dados e a senha da sua conta, acesse Minha Conta.
              </p>
            </div>
            <div>
              <Link
                href="/conta"
                className="inline-flex items-center gap-2 rounded-lg bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/30 px-3.5 py-2 text-xs font-semibold text-amber-100 transition-colors"
              >
                Ir para Minha Conta
              </Link>
            </div>
          </div>
        )}

        {isAdmin && !loading && (
          <div className={styles.workspace}>
            <aside className={styles.aside}>
              <nav className={styles.navigation} aria-label="Categorias de configurações">
                {settingsSections.map(({ id, label, description, icon: Icon }) => (
                  <button key={id} type="button" aria-pressed={activeTab === id} aria-controls="settings-content"
                    onClick={() => setActiveTab(id)} className={styles.navButton}>
                    <Icon aria-hidden="true" />
                    <span><span className={styles.navLabel}>{label}</span><span className={styles.navDescription} aria-hidden="true">{description}</span></span>
                    <ChevronRight aria-hidden="true" className={styles.navArrow} />
                  </button>
                ))}
              </nav>
              <p className={styles.scopeNote}><Info aria-hidden="true" /> As alterações são compartilhadas pelos agentes e serviços do sistema.</p>
            </aside>
            <section id="settings-content" className={styles.panel} aria-labelledby="settings-section-title">
              <div className={styles.sectionHeading}>
                <h2 id="settings-section-title">{selectedSection.title}</h2>
                <p>{selectedSection.help}</p>
              </div>

            {/* TAB: Chaves API & Banco */}
            {activeTab === "ai_keys" && (
              <div className="space-y-4 sm:space-y-6 animate-in fade-in duration-200">
                <SystemHealthPanel />
                {/* Google Gemini Card */}
                <Card className="border-white/10 bg-white/[0.02] overflow-hidden transition-all duration-300 shadow-md">
                  <button type="button" data-slot="card-header" aria-expanded={openGemini} aria-controls={openGemini ? "settings-gemini" : undefined}
                    onClick={() => setOpenGemini(!openGemini)}
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-lg bg-blue-500/10 flex items-center justify-center text-blue-400 border border-blue-500/20">
                        <Key className="w-5 h-5" />
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <CardTitle className="text-sm font-bold uppercase tracking-wider">
                          Google Gemini API Key
                        </CardTitle>
                        <p className="text-xs text-muted-foreground font-medium">
                          {hasKey ? "Chave configurada e ativa" : "Chave de API do Gemini pendente"}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      {hasKey ? (
                        <span className="text-xs bg-green-500/10 text-green-400 border border-green-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                          Ativa
                        </span>
                      ) : (
                        <span className="text-xs bg-red-500/10 text-red-400 border border-red-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                          Pendente
                        </span>
                      )}
                      {openGemini ? (
                        <ChevronDown className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      )}
                    </div>
                  </button>
                  {openGemini && (
                    <CardContent id="settings-gemini" className="space-y-5 p-5 border-t border-white/5 animate-in fade-in slide-in-from-top-2 duration-200">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-black uppercase tracking-widest text-muted-foreground">Status:</span>
                        {loading ? (
                          <span className="text-xs text-muted-foreground flex items-center gap-1">
                            <Loader2 className="w-3 h-3 animate-spin" /> Verificando…
                          </span>
                        ) : hasKey ? (
                          <span className="text-xs font-black text-green-400 flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3" /> Configurada (salva com segurança no banco)
                          </span>
                        ) : (
                          <span className="text-xs font-black text-red-400 flex items-center gap-1">
                            <XCircle className="w-3 h-3" /> Não configurada — nenhum serviço de IA vai funcionar
                          </span>
                        )}
                      </div>

                      <div className="space-y-2">
                        <label htmlFor="gemini-api-key" className="text-xs font-black uppercase tracking-widest text-primary">
                          {hasKey ? "Substituir chave" : "Cole sua API Key aqui"}
                        </label>
                        <Input
                          id="gemini-api-key"
                          type="password"
                          value={apiKey}
                          onChange={e => setApiKey(e.target.value)}
                          placeholder={hasKey ? "••••••••••• (cole nova pra substituir)" : "AIzaSy..."}
                          className="bg-black/40 border-white/10 font-mono text-sm h-11"
                          autoComplete="off"
                          spellCheck={false}
                        />
                        <p className={cn(styles.fieldHelp, "text-xs text-muted-foreground leading-relaxed")}>
                          <Info aria-hidden="true" className="w-3 h-3" />
                          Obtenha sua chave em {" "}
                          <a
                            href="https://aistudio.google.com/app/apikey"
                            target="_blank"
                            rel="noreferrer"
                            className="text-primary underline decoration-dotted hover:text-primary/80"
                          >
                            aistudio.google.com/app/apikey
                          </a>
                          . Essa chave é compartilhada por todos os agentes e serviços — você não precisa colar em cada tela.
                        </p>
                      </div>

                      <div className="flex gap-2">
                        <Button
                          onClick={handleSave}
                          disabled={saving || !apiKey.trim()}
                          className="bg-primary text-primary-foreground font-bold text-xs uppercase tracking-widest gap-2"
                        >
                          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                          Salvar
                        </Button>
                        <Button
                          onClick={handleTest}
                          disabled={testing || (!apiKey.trim() && !hasKey)}
                          variant="outline"
                          className="bg-white/5 border-white/10 text-white hover:bg-white/10 font-bold text-xs uppercase tracking-widest"
                        >
                          {testing ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                          Testar chave
                        </Button>
                      </div>

                      {testResult && (
                        <div
                          className={cn(
                            "flex items-start gap-2 p-3 rounded-xl border text-[13px]",
                            testResult.ok
                              ? "bg-green-500/10 border-green-500/30 text-green-200"
                              : "bg-red-500/10 border-red-500/30 text-red-200"
                          )}
                        >
                          {testResult.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <XCircle className="w-4 h-4 shrink-0" />}
                          <div>
                            <p className="font-bold">{testResult.message}</p>
                            {typeof testResult.count === "number" && (
                              <p className="text-xs opacity-70 mt-0.5">{testResult.count} modelos Gemini disponíveis.</p>
                            )}
                          </div>
                        </div>
                      )}
                    </CardContent>
                  )}
                </Card>

                {/* OpenRouter Card */}
                <Card className="border-purple-500/20 bg-purple-500/[0.03] overflow-hidden transition-all duration-300 shadow-md">
                  <button type="button" data-slot="card-header" aria-expanded={openOpenRouter} aria-controls={openOpenRouter ? "settings-openrouter" : undefined}
                    onClick={() => setOpenOpenRouter(!openOpenRouter)}
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-lg bg-purple-500/10 flex items-center justify-center text-purple-400 border border-purple-500/20">
                        <Key className="w-5 h-5" />
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <CardTitle className="text-sm font-bold uppercase tracking-wider">
                          OpenRouter API Key
                        </CardTitle>
                        <p className="text-xs text-muted-foreground font-medium">
                          {hasOrKey ? "Chave configurada e ativa" : "Modelos extras (Claude, GPT, Llama, etc.) desativados"}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      {hasOrKey ? (
                        <span className="text-xs bg-green-500/10 text-green-400 border border-green-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                          Ativa
                        </span>
                      ) : (
                        <span className="text-xs bg-zinc-500/10 text-zinc-400 border border-zinc-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                          Opcional
                        </span>
                      )}
                      {openOpenRouter ? (
                        <ChevronDown className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      )}
                    </div>
                  </button>
                  {openOpenRouter && (
                    <CardContent id="settings-openrouter" className="space-y-5 p-5 border-t border-white/5 animate-in fade-in slide-in-from-top-2 duration-200">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-black uppercase tracking-widest text-muted-foreground">Status:</span>
                        {loading ? (
                          <span className="text-xs text-muted-foreground flex items-center gap-1">
                            <Loader2 className="w-3 h-3 animate-spin" /> Verificando…
                          </span>
                        ) : hasOrKey ? (
                          <span className="text-xs font-black text-green-400 flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3" /> Configurada (salva com segurança no banco)
                          </span>
                        ) : (
                          <span className="text-xs font-black text-muted-foreground flex items-center gap-1">
                            <XCircle className="w-3 h-3" /> Não configurada — opcional (sem ela, só os modelos Gemini aparecem)
                          </span>
                        )}
                      </div>

                      {/* Lista de Chaves Multi-Conta Cadastradas */}
                      {orKeysList.length > 0 && (
                        <div className="space-y-2 pt-2 border-t border-white/5">
                          <label className="text-xs font-black uppercase tracking-widest text-muted-foreground flex items-center justify-between">
                            <span>Chaves Ativas para Rotação ({orKeysList.length})</span>
                            <span className="text-xs text-purple-400 font-normal">Rotação automática em 429/Quota</span>
                          </label>
                          <div className="space-y-1.5">
                            {orKeysList.map((k, idx) => (
                              <div
                                key={k.id || idx}
                                className="flex items-center justify-between p-2.5 rounded-lg bg-black/40 border border-white/5 text-xs font-mono"
                              >
                                <div className="flex items-center gap-2">
                                  <span className="text-xs bg-purple-500/10 text-purple-400 border border-purple-500/20 px-1.5 py-0.5 rounded font-bold">
                                    {idx === 0 ? "PRIORITÁRIA" : `CONTA #${idx + 1}`}
                                  </span>
                                  <span className="text-zinc-300">{k.masked}</span>
                                </div>
                                <div className="flex items-center gap-1">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={idx === 0 || orSaving}
                                    onClick={() => handleReorderOpenRouterKey(idx, idx - 1)}
                                    className="h-7 w-7 p-0 text-muted-foreground hover:text-purple-300 hover:bg-purple-500/10"
                                    title="Aumentar prioridade"
                                  >
                                    <MoveUp className="w-3.5 h-3.5" />
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={idx === orKeysList.length - 1 || orSaving}
                                    onClick={() => handleReorderOpenRouterKey(idx, idx + 1)}
                                    className="h-7 w-7 p-0 text-muted-foreground hover:text-purple-300 hover:bg-purple-500/10"
                                    title="Diminuir prioridade"
                                  >
                                    <MoveDown className="w-3.5 h-3.5" />
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => handleRemoveOpenRouterKey(idx)}
                                    disabled={orSaving}
                                    className="h-7 px-2 text-red-400 hover:text-red-300 hover:bg-red-500/10 text-xs"
                                  >
                                    Remover
                                  </Button>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="space-y-2">
                        <label htmlFor="openrouter-api-keys" className="text-xs font-black uppercase tracking-widest text-purple-400">
                          {orKeysList.length > 0 ? "Adicionar API Keys do OpenRouter (Multi-Conta / Lote)" : "Cole sua(s) API Key(s) do OpenRouter"}
                        </label>
                        <textarea
                          id="openrouter-api-keys"
                          value={orKey}
                          onChange={e => setOrKey(e.target.value)}
                          placeholder={orKeysList.length > 0 ? "sk-or-v1-...\nsk-or-v1-... (pode colar várias chaves de contas diferentes, uma por linha)" : "sk-or-v1-...\n(pode colar 1 ou várias chaves de contas diferentes, uma por linha)"}
                          rows={2}
                          className="w-full bg-black/40 border border-white/10 rounded-md p-2.5 font-mono text-xs text-white focus:outline-none focus:ring-1 focus:ring-purple-400 resize-y"
                          autoComplete="off"
                          spellCheck={false}
                        />
                        <p className={cn(styles.fieldHelp, "text-xs text-muted-foreground leading-relaxed")}>
                          <Info aria-hidden="true" className="w-3 h-3" />
                          Obtenha suas chaves em {" "}
                          <a
                            href="https://openrouter.ai/keys"
                            target="_blank"
                            rel="noreferrer"
                            className="text-purple-400 underline decoration-dotted hover:text-purple-300"
                          >
                            openrouter.ai/keys
                          </a>
                          . Pode colar várias chaves (uma por linha) de contas diferentes. O sistema rotaciona automaticamente (9Router-style) se o limite for excedido.
                        </p>
                      </div>

                      <div className="flex gap-2">
                        <Button
                          onClick={handleSaveOpenRouter}
                          disabled={orSaving || !orKey.trim()}
                          className="bg-purple-500/20 text-purple-100 border border-purple-500/40 hover:bg-purple-500/30 font-bold text-xs uppercase tracking-widest gap-2"
                        >
                          {orSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                          {orKeysList.length > 0 ? "Adicionar Chave" : "Salvar"}
                        </Button>
                        <Button
                          onClick={handleTestOpenRouter}
                          disabled={orTesting || (!orKey.trim() && !hasOrKey)}
                          variant="outline"
                          className="bg-white/5 border-white/10 text-white hover:bg-white/10 font-bold text-xs uppercase tracking-widest"
                        >
                          {orTesting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                          Testar chave
                        </Button>
                      </div>

                      {orTestResult && (
                        <div
                          className={cn(
                            "flex items-start gap-2 p-3 rounded-xl border text-[13px]",
                            orTestResult.ok
                              ? "bg-green-500/10 border-green-500/30 text-green-200"
                              : "bg-red-500/10 border-red-500/30 text-red-200"
                          )}
                        >
                          {orTestResult.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <XCircle className="w-4 h-4 shrink-0" />}
                          <div>
                            <p className="font-bold">{orTestResult.message}</p>
                            {typeof orTestResult.count === "number" && (
                              <p className="text-xs opacity-70 mt-0.5">{orTestResult.count} modelos OpenRouter disponíveis.</p>
                            )}
                          </div>
                        </div>
                      )}
                    </CardContent>
                  )}
                </Card>

                {/* NVIDIA NIM Card */}
                <Card className="border-emerald-500/20 bg-emerald-500/[0.03] overflow-hidden transition-all duration-300 shadow-md">
                  <button type="button" data-slot="card-header" aria-expanded={openNvidia} aria-controls={openNvidia ? "settings-nvidia" : undefined}
                    onClick={() => setOpenNvidia(!openNvidia)}
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-lg bg-emerald-500/10 flex items-center justify-center text-emerald-400 border border-emerald-500/20">
                        <Cpu className="w-5 h-5" />
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <CardTitle className="text-sm font-bold uppercase tracking-wider">
                          NVIDIA NIM / AI Foundation API Key
                        </CardTitle>
                        <p className="text-xs text-muted-foreground font-medium">
                          {hasNvKey ? "Chave configurada — modelos NVIDIA disponíveis no sistema inteiro" : "Modelos Nemotron, Llama 3.3/3.1 NVIDIA, DeepSeek NVIDIA e outros"}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      {hasNvKey ? (
                        <span className="text-xs bg-green-500/10 text-green-400 border border-green-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                          Ativa
                        </span>
                      ) : (
                        <span className="text-xs bg-zinc-500/10 text-zinc-400 border border-zinc-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                          Opcional
                        </span>
                      )}
                      {openNvidia ? (
                        <ChevronDown className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      )}
                    </div>
                  </button>
                  {openNvidia && (
                    <CardContent id="settings-nvidia" className="space-y-5 p-5 border-t border-white/5 animate-in fade-in slide-in-from-top-2 duration-200">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-black uppercase tracking-widest text-muted-foreground">Status:</span>
                        {loading ? (
                          <span className="text-xs text-muted-foreground flex items-center gap-1">
                            <Loader2 className="w-3 h-3 animate-spin" /> Verificando…
                          </span>
                        ) : hasNvKey ? (
                          <div className="flex items-center gap-3">
                            <span className="text-xs font-black text-green-400 flex items-center gap-1">
                              <CheckCircle2 className="w-3 h-3" /> {nvAccountsList.length > 1 ? `${nvAccountsList.length} contas configuradas com failover automático` : "Conta ativa (salva com segurança no banco)"}
                            </span>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={handleRemoveNvidia}
                              disabled={nvSaving}
                              className="h-6 px-2 text-red-400 hover:text-red-300 hover:bg-red-500/10 text-xs"
                            >
                              Remover Todas
                            </Button>
                          </div>
                        ) : (
                          <span className="text-xs font-black text-muted-foreground flex items-center gap-1">
                            <XCircle className="w-3 h-3" /> Não configurada (adicione sua conta com chave nvapi-... para liberar os modelos)
                          </span>
                        )}
                      </div>

                      {nvAccountsList.length > 0 && (
                        <div className="space-y-2">
                          <span className="text-xs font-black uppercase tracking-widest text-emerald-400">
                            Contas NVIDIA Configuradas ({nvAccountsList.length}) — Failover 9Router-style Ativo
                          </span>
                          <div className="space-y-2">
                            {nvAccountsList.map((acc, idx) => (
                              <div
                                key={acc.id}
                                className="flex items-center justify-between p-3 rounded-lg bg-black/40 border border-white/10 hover:border-emerald-500/30 transition-all text-xs"
                              >
                                <div className="flex items-center gap-3">
                                  <div className="w-6 h-6 rounded-md bg-emerald-500/10 text-emerald-400 flex items-center justify-center font-bold text-[11px] border border-emerald-500/20">
                                    {idx + 1}
                                  </div>
                                  <div className="flex flex-col gap-0.5">
                                    <div className="flex items-center gap-2">
                                      <span className="font-bold text-white text-[13px]">{acc.label}</span>
                                      {idx === 0 ? (
                                        <span className="text-[10px] bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 px-1.5 py-0.5 rounded font-black uppercase">
                                          Principal
                                        </span>
                                      ) : (
                                        <span className="text-[10px] bg-zinc-500/20 text-zinc-300 border border-zinc-500/30 px-1.5 py-0.5 rounded font-black uppercase">
                                          Failover #{idx + 1}
                                        </span>
                                      )}
                                    </div>
                                    <span className="font-mono text-muted-foreground text-[11px]">
                                      {acc.masked}
                                    </span>
                                  </div>
                                </div>
                                <div className="flex items-center gap-2">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => handleRemoveNvidiaAccount(acc.id)}
                                    disabled={nvSaving}
                                    className="h-7 px-2 text-red-400 hover:text-red-300 hover:bg-red-500/10 text-xs"
                                  >
                                    Remover
                                  </Button>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="space-y-3">
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                          <div className="space-y-1 md:col-span-1">
                            <label htmlFor="nvidia-account-label" className="text-xs font-black uppercase tracking-widest text-emerald-400">
                              Apelido da Conta
                            </label>
                            <Input
                              id="nvidia-account-label"
                              type="text"
                              value={nvLabel}
                              onChange={e => setNvLabel(e.target.value)}
                              placeholder={`Ex: Conta ${nvAccountsList.length + 1}`}
                              className="bg-black/40 border-white/10 text-xs text-white focus:border-emerald-400"
                            />
                          </div>
                          <div className="space-y-1 md:col-span-2">
                            <label htmlFor="nvidia-api-key" className="text-xs font-black uppercase tracking-widest text-emerald-400">
                              {nvAccountsList.length > 0 ? "Nova API Key da NVIDIA (nvapi-...)" : "API Key da NVIDIA (nvapi-...)"}
                            </label>
                            <Input
                              id="nvidia-api-key"
                              type="password"
                              value={nvKey}
                              onChange={e => setNvKey(e.target.value)}
                              placeholder="nvapi-..."
                              className="bg-black/40 border-white/10 font-mono text-xs text-white focus:border-emerald-400"
                              autoComplete="off"
                              spellCheck={false}
                            />
                          </div>
                        </div>
                        <p className={cn(styles.fieldHelp, "text-xs text-muted-foreground leading-relaxed")}>
                          <Info aria-hidden="true" className="w-3 h-3" />
                          Obtenha seus créditos e chave em {" "}
                          <a
                            href="https://build.nvidia.com"
                            target="_blank"
                            rel="noreferrer"
                            className="text-emerald-400 underline decoration-dotted hover:text-emerald-300 font-medium"
                          >
                            build.nvidia.com
                          </a>
                          . A NVIDIA oferece 1.000 créditos gratuitos por conta para testar modelos como Nemotron 3.5, Llama 3.3, Mistral, DeepSeek e modelos com Free Endpoint sem custo. Conecte múltiplas contas nomeadas: se uma conta esgotar a cota (429/crédito), o sistema rotaciona automaticamente para a próxima conta ativa.
                        </p>
                      </div>

                      <div className="flex gap-2">
                        <Button
                          onClick={handleSaveNvidia}
                          disabled={nvSaving || !nvKey.trim()}
                          className="bg-emerald-500/20 text-emerald-100 border border-emerald-500/40 hover:bg-emerald-500/30 font-bold text-xs uppercase tracking-widest gap-2"
                        >
                          {nvSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                          {nvAccountsList.length > 0 ? "Adicionar Conta NVIDIA" : "Salvar Conta"}
                        </Button>
                        <Button
                          onClick={() => handleTestNvidia()}
                          disabled={nvTesting || (!nvKey.trim() && !hasNvKey)}
                          variant="outline"
                          className="bg-white/5 border-white/10 text-white hover:bg-white/10 font-bold text-xs uppercase tracking-widest"
                        >
                          {nvTesting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                          Testar chave
                        </Button>
                      </div>

                      {nvTestResult && (
                        <div
                          className={cn(
                            "flex items-start gap-2 p-3 rounded-xl border text-[13px]",
                            nvTestResult.ok
                              ? "bg-green-500/10 border-green-500/30 text-green-200"
                              : "bg-red-500/10 border-red-500/30 text-red-200"
                          )}
                        >
                          {nvTestResult.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <XCircle className="w-4 h-4 shrink-0" />}
                          <div>
                            <p className="font-bold">{nvTestResult.message}</p>
                            {typeof nvTestResult.count === "number" && (
                              <p className="text-xs opacity-70 mt-0.5">{nvTestResult.count} modelos NVIDIA disponíveis no sistema.</p>
                            )}
                          </div>
                        </div>
                      )}
                    </CardContent>
                  )}
                </Card>

                {/* Setup do Banco de Dados */}
                <Card className="border-white/10 bg-white/[0.02] overflow-hidden transition-all duration-300 shadow-md">
                  <button type="button" data-slot="card-header" aria-expanded={openDatabase} aria-controls={openDatabase ? "settings-database" : undefined}
                    onClick={() => setOpenDatabase(!openDatabase)}
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-lg bg-emerald-500/10 flex items-center justify-center text-emerald-400 border border-emerald-500/20">
                        <Database className="w-5 h-5" />
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <CardTitle className="text-sm font-bold uppercase tracking-wider">
                          Setup do Banco de Dados
                        </CardTitle>
                        <p className="text-xs text-muted-foreground font-medium">
                          {dbCheckResult?.ok ? "Tabelas e realtime em conformidade" : "Verifique e configure a estrutura SQL"}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      {dbCheckResult?.ok ? (
                        <span className="text-xs bg-green-500/10 text-green-400 border border-green-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                          Banco Pronto
                        </span>
                      ) : (
                        <span className="text-xs bg-yellow-500/10 text-yellow-400 border border-yellow-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                          Verificar
                        </span>
                      )}
                      {openDatabase ? (
                        <ChevronDown className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      )}
                    </div>
                  </button>
                  {openDatabase && (
                    <CardContent id="settings-database" className="space-y-5 p-5 border-t border-white/5 animate-in fade-in slide-in-from-top-2 duration-200">
                      {dbCurrentUrl && (
                        <div className="p-3 rounded-xl bg-white/5 border border-white/10 space-y-1">
                          <p className="text-xs uppercase font-black tracking-widest text-muted-foreground">Banco conectado atualmente</p>
                          <p className="text-[13px] font-mono text-emerald-300 break-all">{dbCurrentUrl}</p>
                        </div>
                      )}

                      <div className="space-y-2">
                        <div className="flex items-center justify-between flex-wrap gap-2">
                          <div>
                            <p className="text-xs font-bold text-white">Verificar se o banco está pronto</p>
                            <p className="text-xs text-muted-foreground">Checa se todas as tabelas essenciais existem.</p>
                          </div>
                          <Button
                            onClick={() => checkDatabase()}
                            disabled={dbCheckLoading}
                            variant="outline"
                            className="bg-white/5 border-white/10 text-white hover:bg-white/10 text-[13px] font-bold uppercase tracking-widest gap-2"
                          >
                            {dbCheckLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                            Verificar agora
                          </Button>
                        </div>

                        {dbCheckResult && (
                          <div className={cn(
                            "p-3 rounded-xl border text-[13px] space-y-1.5",
                            dbCheckResult.ok
                              ? "bg-green-500/10 border-green-500/30 text-green-200"
                              : dbCheckResult.error
                              ? "bg-red-500/10 border-red-500/30 text-red-200"
                              : "bg-amber-500/10 border-amber-500/30 text-amber-200"
                          )}>
                            {dbCheckResult.ok ? (
                              <p className="font-bold flex items-center gap-1.5"><CheckCircle2 className="w-4 h-4" /> Banco pronto — todas as {dbCheckResult.present.length} tabelas existem.</p>
                            ) : dbCheckResult.error ? (
                              <p className="font-bold flex items-start gap-1.5"><XCircle className="w-4 h-4 shrink-0 mt-0.5" /> {dbCheckResult.error}</p>
                            ) : (
                              <>
                                <p className="font-bold flex items-center gap-1.5"><XCircle className="w-4 h-4" /> Faltam {dbCheckResult.missing.length} tabela(s)</p>
                                <p className="font-mono text-xs opacity-80 break-all">{dbCheckResult.missing.join(", ")}</p>
                                <p className="text-xs opacity-80">Role o SQL abaixo no SQL Editor do Supabase pra criar as que faltam.</p>
                              </>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="rounded-2xl border border-emerald-500/20 bg-emerald-500/5 p-4 space-y-3">
                        <div className="flex items-start gap-3">
                          <div className="w-7 h-7 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-black text-xs flex items-center justify-center shrink-0">1</div>
                          <div className="flex-1">
                            <p className="text-[12px] font-bold text-white">Abra o SQL Editor do Supabase</p>
                            <p className="text-xs text-muted-foreground mt-0.5">
                              Atalho abaixo abre direto no projeto conectado. Se quiser rodar em outro projeto, abra manualmente em <span className="font-mono">supabase.com/dashboard/project/SEU_PROJETO/sql/new</span>.
                            </p>
                            {dbSqlEditorUrl && (
                              <a href={dbSqlEditorUrl} target="_blank" rel="noreferrer"
                                 className="inline-flex mt-2 items-center gap-1.5 text-[13px] font-bold text-emerald-300 hover:text-emerald-200 bg-emerald-500/10 border border-emerald-500/30 px-3 py-1.5 rounded-lg">
                                <ExternalLink className="w-3 h-3" /> Abrir SQL Editor
                              </a>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="rounded-2xl border border-blue-500/20 bg-blue-500/5 p-4 space-y-3">
                        <div className="flex items-start gap-3">
                          <div className="w-7 h-7 rounded-full bg-blue-500/20 border border-blue-500/40 text-blue-300 font-black text-xs flex items-center justify-center shrink-0">2</div>
                          <div className="flex-1">
                            <p className="text-[12px] font-bold text-white">Copie o SQL abaixo e cole no editor</p>
                            <p className="text-xs text-muted-foreground mt-0.5">
                              Depois é só clicar <strong>Run</strong> no Supabase. Aparece &quot;Success. No rows returned.&quot; quando terminar.
                            </p>
                            <Button
                              onClick={copySql}
                              className={cn(
                                "mt-2 gap-1.5 text-[13px] font-bold uppercase tracking-widest h-8",
                                dbCopied ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40" : "bg-blue-500/20 text-blue-200 border border-blue-500/40 hover:bg-blue-500/30"
                              )}
                            >
                              {dbCopied ? <><Check className="w-3.5 h-3.5" /> Copiado!</> : <><Copy className="w-3.5 h-3.5" /> Copiar SQL completo</>}
                            </Button>
                          </div>
                        </div>
                        <details className="mt-2">
                          <summary className="text-xs font-bold uppercase tracking-widest text-muted-foreground cursor-pointer hover:text-white">Ver o SQL ({Math.round(dbSql.length / 1024)} KB)</summary>
                          <textarea
                            aria-label="SQL completo de configuração do banco"
                            readOnly
                            value={dbSql}
                            className="mt-2 w-full h-80 bg-black/60 border border-white/5 rounded-lg p-3 font-mono text-xs text-white/70 leading-relaxed custom-scrollbar"
                          />
                        </details>
                      </div>

                      <details className="rounded-2xl border border-white/10 bg-white/[0.02] overflow-hidden" open>
                        <summary className="cursor-pointer px-4 py-3 text-[13px] font-bold text-white/80 hover:text-white">
                          Vincular sistema a um novo Supabase (Salvar credenciais)
                        </summary>
                        <div className="p-4 pt-2 space-y-3">
                          <div className="space-y-1">
                            <label htmlFor="supabase-url" className="text-xs font-black uppercase tracking-widest text-muted-foreground">URL do novo Supabase</label>
                            <Input
                              id="supabase-url"
                              value={customUrl}
                              onChange={e => setCustomUrl(e.target.value)}
                              placeholder="https://xxxxxx.supabase.co"
                              className="bg-black/40 border-white/10 font-mono text-xs h-9"
                              autoComplete="off"
                            />
                          </div>
                          <div className="space-y-1">
                            <label htmlFor="supabase-anon-key" className="text-xs font-black uppercase tracking-widest text-muted-foreground">Anon Key</label>
                            <Input
                              id="supabase-anon-key"
                              type="password"
                              value={customAnonKey}
                              onChange={e => setCustomAnonKey(e.target.value)}
                              placeholder="eyJ... (role = anon)"
                              className="bg-black/40 border-white/10 font-mono text-xs h-9"
                              autoComplete="off"
                            />
                          </div>
                          <div className="space-y-1">
                            <label htmlFor="supabase-service-role" className="text-xs font-black uppercase tracking-widest text-muted-foreground">Service Role Key</label>
                            <Input
                              id="supabase-service-role"
                              type="password"
                              value={customServiceRole}
                              onChange={e => setCustomServiceRole(e.target.value)}
                              placeholder="eyJ... (role = service_role)"
                              className="bg-black/40 border-white/10 font-mono text-xs h-9"
                              autoComplete="off"
                            />
                            <p className="text-xs text-muted-foreground">Dashboard → Project Settings → API → <strong>service_role secret</strong>.</p>
                          </div>
                          
                          <div className="flex gap-2 pt-2">
                            <Button
                              onClick={() => checkDatabase(customUrl, customServiceRole)}
                              disabled={!customUrl || !customServiceRole || dbCheckLoading}
                              variant="outline"
                              className="bg-white/5 border-white/10 text-white hover:bg-white/10 text-[13px] font-bold uppercase tracking-widest gap-2"
                            >
                              {dbCheckLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                              Verificar apenas
                            </Button>
                            <Button
                              onClick={async () => {
                                if (!customUrl || !customAnonKey || !customServiceRole) {
                                  toast.error("Preencha todos os campos");
                                  return;
                                }
                                try {
                                  const res = await fetch("/api/setup-db", {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({ url: customUrl, anonKey: customAnonKey, serviceRole: customServiceRole })
                                  });
                                  const data = await res.json();
                                  if (data.success) {
                                    toast.success("Credenciais salvas no .env.local! Pare o terminal atual (Ctrl+C) e rode 'npm run dev' novamente.");
                                  } else {
                                    toast.error("Erro ao salvar: " + data.error);
                                  }
                                } catch (err: any) {
                                  toast.error("Erro ao salvar: " + err.message);
                                }
                              }}
                              disabled={!customUrl || !customAnonKey || !customServiceRole}
                              className="bg-emerald-600 hover:bg-emerald-500 text-white text-[13px] font-bold uppercase tracking-widest gap-2 flex-1"
                            >
                              Salvar e Sobrescrever .env.local
                            </Button>
                          </div>
                          <p className="text-xs text-muted-foreground leading-relaxed">
                            <Info className="w-3 h-3 inline mr-1 -mt-0.5" />
                            O botão salvar escreve as credenciais no arquivo <span className="font-mono">.env.local</span>. Como o Next.js carrega esse arquivo apenas no momento em que o servidor liga, você <strong>precisará reiniciar o terminal</strong> para que as alterações tenham efeito.
                          </p>
                        </div>
                      </details>
                    </CardContent>
                  )}
                </Card>

                {/* Info Card: Onde essa chave é usada */}
                <Card className="border-white/5 bg-white/[0.01]">
                  <CardHeader className="p-5">
                    <CardTitle className="text-xs font-black uppercase tracking-widest text-muted-foreground">Onde essas chaves são usadas</CardTitle>
                  </CardHeader>
                  <CardContent className="px-5 pb-5">
                    <ul className="space-y-2 text-[13px] text-muted-foreground">
                      <li className="flex items-start gap-2">
                        <span className="text-primary">•</span>
                        <span>
                          <strong className="text-white">Agente IA (sandbox + WhatsApp)</strong> — conversas em tempo real. Cada agente escolhe o modelo que quer, compartilhando as chaves centrais.
                        </span>
                      </li>
                      <li className="flex items-start gap-2">
                        <span className="text-primary">•</span>
                        <span>
                          <strong className="text-white">Disparo em Massa</strong> — personalização da mensagem com IA (opcional por campanha).
                        </span>
                      </li>
                      <li className="flex items-start gap-2">
                        <span className="text-primary">•</span>
                        <span>
                          <strong className="text-white">Follow-up automático</strong> — geração das mensagens de follow-up.
                        </span>
                      </li>
                      <li className="flex items-start gap-2">
                        <span className="text-primary">•</span>
                        <span>
                          <strong className="text-white">Organizador IA</strong> — classificação diária dos leads do Kanban.
                        </span>
                      </li>
                    </ul>
                  </CardContent>
                </Card>
              </div>
            )}

            {/* TAB: WhatsApp (Evolution) */}
            {activeTab === "whatsapp" && (
              <div className="space-y-4 sm:space-y-6 animate-in fade-in duration-200">
                <Card className="border-white/10 bg-white/[0.02] overflow-hidden transition-all duration-300 shadow-md">
                  <button type="button" data-slot="card-header" aria-expanded={openEvolution} aria-controls={openEvolution ? "settings-evolution" : undefined}
                    onClick={() => setOpenEvolution(!openEvolution)}
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-lg bg-cyan-500/10 flex items-center justify-center text-cyan-400 border border-cyan-500/20">
                        <Server className="w-5 h-5" />
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <CardTitle className="text-sm font-bold uppercase tracking-wider">
                          Evolution API (servidor WhatsApp)
                        </CardTitle>
                        <p className="text-xs text-muted-foreground font-medium">
                          {evoEffective?.url ? `Conectado a ${evoEffective.instance}` : "Gerencie a conexão com o WhatsApp"}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      {evoEffective?.url ? (
                        <span className="text-xs bg-green-500/10 text-green-400 border border-green-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                          Conectado
                        </span>
                      ) : (
                        <span className="text-xs bg-red-500/10 text-red-400 border border-red-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                          Desconectado
                        </span>
                      )}
                      {openEvolution ? (
                        <ChevronDown className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      )}
                    </div>
                  </button>
                  {openEvolution && (
                    <CardContent id="settings-evolution" className="space-y-5 p-5 border-t border-white/5 animate-in fade-in slide-in-from-top-2 duration-200">
                      {/* Status atual */}
                      {evoEffective && (
                        <div className="rounded-xl bg-black/30 border border-white/10 p-3 space-y-1">
                          <p className="text-xs uppercase font-black tracking-widest text-muted-foreground">Conectado agora</p>
                          <p className="text-[13px] font-mono text-cyan-300 break-all">
                            {evoEffective.url || <span className="text-amber-300">(nenhum servidor configurado)</span>}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            instância: <span className="font-mono text-white">{evoEffective.instance || "—"}</span> ·
                            apikey: <span className="font-mono text-white">{evoEffective.apiKey || "—"}</span> ·
                            origem: <span className="font-mono text-white">{evoEffective.source}</span>
                          </p>
                        </div>
                      )}

                      {/* Form */}
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div className="space-y-1 md:col-span-2">
                          <label htmlFor="evolution-url" className="text-xs font-black uppercase tracking-widest text-cyan-400">URL do servidor Evolution</label>
                          <Input id="evolution-url"
                            value={evoUrl}
                            onChange={e => setEvoUrl(e.target.value)}
                            placeholder="https://evolution.seudominio.com"
                            className="bg-black/40 border-white/10 font-mono text-sm h-11"
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <p className="text-xs text-muted-foreground">
                            URL pública sem barra no fim. Ex.: a que você acessa o painel da Evolution. Aceita http(s).
                          </p>
                        </div>

                        <div className="space-y-1">
                          <label htmlFor="evolution-api-key" className="text-xs font-black uppercase tracking-widest text-cyan-400">Global API Key</label>
                          <Input id="evolution-api-key"
                            type="password"
                            value={evoApiKey}
                            onChange={e => setEvoApiKey(e.target.value)}
                            placeholder={evoStored?.hasKey ? "••••••• (deixe em branco pra manter a atual)" : "AUTHENTICATION_API_KEY do servidor"}
                            className="bg-black/40 border-white/10 font-mono text-sm h-11"
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <p className="text-xs text-muted-foreground">
                            Variável <span className="font-mono">AUTHENTICATION_API_KEY</span> do <span className="font-mono">.env</span> da Evolution
                            (header <span className="font-mono">apikey:</span> em todas as chamadas).
                          </p>
                        </div>

                        <div className="space-y-1">
                          <label htmlFor="evolution-instance" className="text-xs font-black uppercase tracking-widest text-cyan-400">Nome da instância</label>
                          <Input id="evolution-instance"
                            value={evoInstance}
                            onChange={e => setEvoInstance(e.target.value)}
                            placeholder={evoAvailable.length > 0 ? "Escolha abaixo ou digite um nome novo" : "Digite um nome (ex: minhaempresa)"}
                            className="bg-black/40 border-white/10 font-mono text-sm h-11"
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <p className="text-xs text-muted-foreground">
                            {evoInstance.trim() && evoAvailable.includes(evoInstance.trim()) ? (
                              <>Vai vincular a uma instância <span className="text-green-300 font-bold">já existente</span> nesse servidor.</>
                            ) : evoInstance.trim() ? (
                              <>Esse nome ainda <span className="text-amber-300 font-bold">não existe</span> no servidor — será criada com QR Code automaticamente ao salvar.</>
                            ) : (
                              <>Cole o nome da instância. Se ela ainda não existir no servidor, será criada com configuração padrão (rejeita ligações, ignora grupos) + webhook automaticamente.</>
                            )}
                          </p>
                        </div>
                      </div>

                      {evoAvailable.length > 0 && (
                        <div className="rounded-xl border border-white/10 bg-black/30 p-3 space-y-2">
                          <p className="text-xs uppercase font-black tracking-widest text-muted-foreground">
                            Instâncias detectadas no servidor ({evoAvailable.length})
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            {evoAvailable.map(name => (
                              <button
                                key={name}
                                type="button"
                                onClick={() => setEvoInstance(name)}
                                className={cn(
                                  "px-2.5 py-1 rounded-md text-[13px] font-mono border transition",
                                  evoInstance.trim() === name
                                    ? "bg-cyan-500/20 border-cyan-500/60 text-cyan-100"
                                    : "bg-white/5 border-white/10 text-white/70 hover:bg-white/10 hover:text-white"
                                )}
                              >
                                {name}
                              </button>
                            ))}
                          </div>
                          <p className="text-xs text-muted-foreground">Clique pra usar uma existente, ou digite um nome novo no campo acima pra criar.</p>
                        </div>
                      )}

                      {evoCreated && (
                        <div className="rounded-xl border border-green-500/30 bg-green-500/10 p-3 space-y-3">
                          <div className="flex items-start gap-2 text-green-200">
                            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                            <div className="text-[13px] space-y-1">
                              <p className="font-bold">Instância criada com sucesso!</p>
                              <p className="opacity-80">
                                Settings padrão aplicados (<span className="font-mono">rejectCall</span>, <span className="font-mono">groupsIgnore</span>, <span className="font-mono">alwaysOnline</span>) e webhook registrado. Escaneie o QR Code abaixo no WhatsApp do celular pra finalizar a conexão.
                              </p>
                            </div>
                          </div>
                          {evoQrCode && (
                            <div className="flex flex-col items-center gap-2">
                              <img
                                src={evoQrCode.startsWith("data:") ? evoQrCode : `data:image/png;base64,${evoQrCode}`}
                                alt="QR Code WhatsApp"
                                className="w-56 h-56 rounded-lg bg-white p-2"
                              />
                              <p className="text-xs text-muted-foreground">
                                WhatsApp → Configurações → Aparelhos conectados → Conectar aparelho. O QR expira em ~60s — clique <span className="font-mono">Salvar e conectar</span> de novo se passar.
                              </p>
                            </div>
                          )}
                          {evoPairingCode && (
                            <p className="text-center text-[13px] font-mono text-cyan-300">
                              Ou use o código de pareamento: <span className="font-bold text-base">{evoPairingCode}</span>
                            </p>
                          )}
                        </div>
                      )}

                      <div className="flex flex-wrap gap-2">
                        <Button
                          onClick={saveEvolution}
                          disabled={evoSaving || (!evoUrl.trim() && !evoApiKey.trim() && !evoInstance.trim())}
                          className="bg-cyan-500/20 text-cyan-100 border border-cyan-500/40 hover:bg-cyan-500/30 font-bold text-xs uppercase tracking-widest gap-2"
                        >
                          {evoSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                          Salvar e conectar
                        </Button>
                        <Button
                          onClick={() => testEvolution(false)}
                          disabled={evoTesting || (!evoUrl.trim() && !evoStored?.url)}
                          variant="outline"
                          className="bg-white/5 border-white/10 text-white hover:bg-white/10 font-bold text-xs uppercase tracking-widest gap-2"
                        >
                          {evoTesting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plug className="w-4 h-4" />}
                          Testar conexão
                        </Button>
                        <Button
                          onClick={loadEvolutionConfig}
                          variant="ghost"
                          className="text-[13px] font-bold uppercase tracking-widest gap-2 text-muted-foreground hover:text-white"
                        >
                          <RefreshCw className="w-3.5 h-3.5" /> Recarregar
                        </Button>
                      </div>

                      {evoMigration && (
                        <div className="flex items-start gap-2 p-3 rounded-xl border text-[13px] bg-blue-500/10 border-blue-500/30 text-blue-100">
                          <RefreshCw className="w-4 h-4 shrink-0 mt-0.5" />
                          <div className="space-y-1">
                            <p className="font-bold">
                              Histórico migrado: instância <span className="font-mono">{evoMigration.from || "(vazia)"}</span> → <span className="font-mono">{evoMigration.to}</span>
                            </p>
                            <p className="text-xs opacity-80">
                              {Object.entries(evoMigration.tables).filter(([, v]) => v.ok).length}/{Object.keys(evoMigration.tables).length} tabelas migradas com sucesso. Mensagens, leads, sessões, campanhas e follow-ups antigos agora aparecem sob o novo nome.
                            </p>
                            {Object.entries(evoMigration.tables).filter(([, v]) => !v.ok).map(([t, v]) => (
                              <p key={t} className="text-xs text-red-300 font-mono">⚠ {t}: {v.error}</p>
                            ))}
                          </div>
                        </div>
                      )}

                      {evoTestResult && (
                        <div
                          className={cn(
                            "flex items-start gap-2 p-3 rounded-xl border text-[13px]",
                            evoTestResult.ok
                              ? "bg-green-500/10 border-green-500/30 text-green-200"
                              : "bg-red-500/10 border-red-500/30 text-red-200"
                          )}
                        >
                          {evoTestResult.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <XCircle className="w-4 h-4 shrink-0" />}
                          <div className="space-y-1">
                            {evoTestResult.ok ? (
                              <>
                                <p className="font-bold">Conectou! Servidor respondeu corretamente.</p>
                                <p className="text-xs opacity-80">
                                  {evoTestResult.instances?.length || 0} instância(s) disponível(is) nesse servidor.
                                  {evoTestResult.instances && evoTestResult.instances.length > 0 && (
                                    <span className="block mt-1 font-mono">
                                      {evoTestResult.instances.slice(0, 6).map((i: any) => i.name || i.instanceName || i.instance?.instanceName || "?").join(", ")}
                                      {evoTestResult.instances.length > 6 && ` (+${evoTestResult.instances.length - 6})`}
                                    </span>
                                  )}
                                </p>
                              </>
                            ) : (
                              <>
                                <p className="font-bold">Falha ao conectar</p>
                                <p className="text-xs opacity-80 break-all">{evoTestResult.error}</p>
                              </>
                            )}
                          </div>
                        </div>
                      )}

                      <details className="rounded-xl border border-white/5 bg-black/20 overflow-hidden text-[13px]">
                        <summary className="cursor-pointer px-3 py-2 font-bold text-white/70 hover:text-white">
                          Como funciona / o que cada campo faz
                        </summary>
                        <div className="px-3 pb-3 space-y-2 text-muted-foreground leading-relaxed">
                          <p>
                            <strong className="text-white">URL</strong>: endpoint HTTP da Evolution v2 — todas as chamadas batem em
                            <span className="font-mono"> {"{URL}"}/instance/...</span>, <span className="font-mono">/message/sendText/{"{instance}"}</span>, etc.
                          </p>
                          <p>
                            <strong className="text-white">API Key</strong>: a chave global da Evolution
                            (<span className="font-mono">AUTHENTICATION_API_KEY</span> no <span className="font-mono">docker-compose</span>).
                            Vai no header <span className="font-mono">apikey</span> de TODA requisição.
                          </p>
                          <p>
                            <strong className="text-white">Instância</strong>: o nome do WhatsApp já criado nesse servidor (a Evolution
                            permite múltiplas instâncias por servidor). O painel usa essa instância como default no envio
                            e nas chamadas que não recebem instância explícita.
                          </p>
                          <p>
                            <strong className="text-white">Como o painel troca de VPS sem rebuild:</strong> ao salvar, gravamos os 3 valores em
                            <span className="font-mono"> public.app_settings</span>. O <span className="font-mono">src/lib/evolution.ts</span> lê esses
                            valores em cache de 15 segundos (DB &gt; env). Após salvar, qualquer rota do painel já passa a usar o servidor novo.
                          </p>
                        </div>
                      </details>
                    </CardContent>
                  )}
                </Card>

                {/* ===== Evolution GO (provedor novo, Go/whatsmeow) ===== */}
                <Card className="border-cyan-500/20 bg-cyan-500/[0.03] overflow-hidden transition-all duration-300">
                  <CardHeader className="cursor-pointer hover:bg-white/[0.01] transition-all flex flex-row items-center justify-between space-y-0 p-5 select-none">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-lg bg-cyan-500/10 flex items-center justify-center text-cyan-400 border border-cyan-500/20">
                        <Server className="w-5 h-5" />
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <CardTitle className="text-sm font-bold uppercase tracking-wider">
                          Evolution GO (Go/whatsmeow)
                        </CardTitle>
                        <p className="text-xs text-muted-foreground font-medium">
                          {goStored?.hasKey ? `Configurado · ${goStored.url}` : "Não configurado ·provedor novo, mais rápido"}
                        </p>
                      </div>
                    </div>
                    {goStored?.hasKey && (
                      <span className="text-xs bg-cyan-500/10 text-cyan-400 border border-cyan-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                        Configurado
                      </span>
                    )}
                  </CardHeader>
                  <CardContent className="space-y-3 p-5 border-t border-cyan-500/10">
                    <p className="text-[13px] text-muted-foreground leading-relaxed">
                      O <strong className="text-cyan-300">Evolution GO</strong> é a versão nova da Evolution API, escrita em Go — mais leve e performática.
                      Instale no Easypanel (Docker <code className="text-cyan-300">evoapicloud/evolution-go</code>), cole a URL e API Key aqui.
                      O webhook já está pronto: <code className="text-cyan-300 break-all">{typeof window !== "undefined" ? window.location.origin : ""}/api/webhooks/evolution-go</code>
                    </p>
                    <div className="space-y-2">
                      <label htmlFor="evolution-go-url" className="text-xs font-black uppercase tracking-widest text-muted-foreground">URL do servidor Evolution GO</label>
                      <Input id="evolution-go-url"
                        value={goUrl}
                        onChange={(e) => setGoUrl(e.target.value)}
                        placeholder="https://evolution-go.seu-dominio.com:8080"
                        className="bg-white/5 border-cyan-500/20 text-sm h-10"
                      />
                    </div>
                    <div className="space-y-2">
                      <label htmlFor="evolution-go-api-key" className="text-xs font-black uppercase tracking-widest text-muted-foreground">API Key (GLOBAL_API_KEY)</label>
                      <Input id="evolution-go-api-key"
                        type="password"
                        value={goApiKey}
                        onChange={(e) => setGoApiKey(e.target.value)}
                        placeholder={goStored?.hasKey ? "••••••• (deixe em branco pra manter a atual)" : "GLOBAL_API_KEY do servidor"}
                        className="bg-white/5 border-cyan-500/20 text-sm h-10"
                      />
                    </div>
                    <div className="flex gap-2 flex-wrap">
                      <Button onClick={saveGoConfig} disabled={goSaving} size="sm" className="bg-cyan-500/20 text-cyan-100 border border-cyan-400/40 hover:bg-cyan-500/30 gap-1.5">
                        {goSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                        Salvar
                      </Button>
                      <Button onClick={testGoConfig} disabled={goTesting || !goStored?.url} size="sm" variant="outline" className="gap-1.5">
                        {goTesting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                        Testar conexão
                      </Button>
                      <Button onClick={connectGoInstance} disabled={goConnecting || !goStored?.url} size="sm" className="bg-green-500/20 text-green-100 border border-green-400/40 hover:bg-green-500/30 gap-1.5">
                        {goConnecting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plug className="w-3.5 h-3.5" />}
                        Conectar e gerar QR
                      </Button>
                    </div>
                    {goTestResult && (
                      <p className={cn("text-xs font-medium", goTestResult.ok ? "text-green-400" : "text-red-400")}>
                        {goTestResult.ok ? "✓ " : "✗ "}{goTestResult.message || goTestResult.error}
                      </p>
                    )}
                    {goConnStatus && (
                      <p className={cn("text-xs font-medium", goQrCode ? "text-cyan-300" : "text-amber-300")}>
                        {goConnStatus}
                      </p>
                    )}
                    {goQrCode && (
                      <div className="rounded-xl border border-cyan-500/30 bg-cyan-500/[0.06] p-4 space-y-3">
                        <p className="text-[13px] font-bold text-cyan-200">📱 Escaneie o QR Code no WhatsApp</p>
                        <div className="flex flex-col items-center gap-2">
                          <img src={goQrCode} alt="QR Code WhatsApp" className="w-56 h-56 rounded-lg bg-white p-2" />
                          <p className="text-xs text-muted-foreground">
                            WhatsApp → Configurações → Aparelhos conectados → Conectar aparelho. O QR expira em ~60s — clique &quot;Conectar e gerar QR&quot; de novo se precisar.
                          </p>
                        </div>
                      </div>
                    )}
                  </CardContent>
                </Card>

                <AdminProxyPoolCard />
              </div>
            )}

            {/* TAB: Contas Grátis (Gateway) */}
            {activeTab === "gateway" && (
              <div className="space-y-4 sm:space-y-6 animate-in fade-in duration-200">
                {/* Gateway Card */}
                <Card className="border-emerald-500/20 bg-emerald-500/[0.03] overflow-hidden transition-all duration-300">
                  <button type="button" data-slot="card-header" aria-expanded={openGateway} aria-controls={openGateway ? "settings-gateway" : undefined}
                    onClick={() => setOpenGateway(!openGateway)}
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-lg bg-emerald-500/10 flex items-center justify-center text-emerald-400 border border-emerald-500/20">
                        <Plug className="w-5 h-5" />
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <CardTitle className="text-sm font-bold uppercase tracking-wider">
                          Gateway de Assinatura (Conector local)
                        </CardTitle>
                        <p className="text-xs text-muted-foreground font-medium">
                          {pxStatus?.accounts.length ? `${pxStatus.accounts.length} conta(s) ativa(s) no proxy` : "Nenhuma conta logada no proxy"}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      {(() => {
                        const st = pxBadgeState();
                        if (st === "on")
                          return (
                            <span className="text-xs bg-green-500/10 text-green-400 border border-green-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                              Conector Ligado
                            </span>
                          );
                        if (st === "starting")
                          return (
                            <span className="text-xs bg-blue-500/10 text-blue-300 border border-blue-500/20 px-2 py-0.5 rounded-full font-black uppercase flex items-center gap-1">
                              <Loader2 className="w-2.5 h-2.5 animate-spin" /> Ligando…
                            </span>
                          );
                        return (
                          <span className="text-xs bg-zinc-500/10 text-zinc-400 border border-zinc-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                            Inativo
                          </span>
                        );
                      })()}
                      {openGateway ? (
                        <ChevronDown className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      )}
                    </div>
                  </button>
                  {openGateway && (
                    <CardContent id="settings-gateway" className="space-y-5 p-5 border-t border-emerald-500/10 animate-in fade-in slide-in-from-top-2 duration-200">
                      <p className="text-[13px] text-muted-foreground leading-relaxed">
                        Use suas <strong className="text-emerald-200">contas/assinaturas</strong> (Gemini, Claude, ChatGPT) no lugar
                        de crédito de API — como se você estivesse usando pelo site. Funciona por meio de um proxy local
                        OpenAI-compatível (ex.: <span className="font-mono text-emerald-300/90">CLIProxyAPI</span>) onde você faz login
                        nas contas. Depois, em <strong className="text-white">qualquer seletor de modelo</strong> do sistema, escolha um
                        modelo do grupo <strong className="text-emerald-300">“Gateway (Assinatura)”</strong> pra usar a assinatura.
                      </p>

                      {/* ===== CONECTAR EM 1 CLIQUE (conector embutido) ===== */}
                      <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] p-4 space-y-3">
                        <p className="text-[13px] font-black uppercase tracking-widest text-emerald-300 flex items-center gap-2">
                          <Plug className="w-3.5 h-3.5" /> Conectar conta em 1 clique
                        </p>
                        <p className="text-[13px] text-muted-foreground leading-relaxed">
                          Clique no botão da conta que quer usar. O painel <strong className="text-white">instala e liga o conector
                          sozinho</strong> e abre a página de login oficial — você só faz o login. Ao terminar,
                          os modelos da sua conta aparecem em todos os seletores, <strong className="text-emerald-200">sem gastar API</strong>.
                        </p>
                        <p className="text-xs text-emerald-200/90 leading-relaxed rounded-lg border border-emerald-400/20 bg-emerald-500/10 p-2">
                          💡 <strong>Quer o máximo de graça com 1 login só?</strong> Use o <strong>Antigravity</strong> (conta Google):
                          ele libera <strong>Gemini 3 Pro, Claude, GPT e Grok</strong> de uma vez.
                        </p>

                        {/* Status do conector */}
                        <div className="flex items-center gap-2 flex-wrap text-xs">
                          <span className="font-black uppercase tracking-widest text-muted-foreground">Conector:</span>
                          {pxAutoStarting ? (
                            <span className="font-black text-blue-300 flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" /> ligando o conector…</span>
                          ) : !pxStatus ? (
                            <span className="text-muted-foreground flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" /> verificando…</span>
                          ) : pxStatus.running && pxStatus.managementReady ? (
                            <span className="font-black text-green-400 flex items-center gap-1"><CheckCircle2 className="w-3 h-3" /> ligado{pxStatus.accounts.length ? " · " + pxStatus.accounts.length + " conta(s) logada(s)" : ""}</span>
                          ) : pxStatus.running ? (
                            <span className="font-black text-yellow-400 flex items-center gap-1"><Info className="w-3 h-3" /> há um proxy na porta 8317 fora do controle do painel — use o modo manual abaixo</span>
                          ) : pxStatus.installed ? (
                            <span className="font-black text-yellow-400 flex items-center gap-1"><XCircle className="w-3 h-3" /> instalado, desligado</span>
                          ) : (
                            <span className="font-black text-muted-foreground flex items-center gap-1"><XCircle className="w-3 h-3" /> não instalado (instala sozinho no 1º clique)</span>
                          )}
                        </div>

                        {/* Botões por conta */}
                        <div className="flex flex-wrap gap-2">
                          <Button
                            onClick={() => handleConnectAccount("antigravity")}
                            disabled={!!pxBusy}
                            className="bg-emerald-500/25 text-emerald-50 border border-emerald-400/60 hover:bg-emerald-500/40 font-black text-xs gap-2 shadow-[0_0_0_1px_rgba(16,185,129,0.3)]"
                          >
                            {pxBusy === "login-antigravity" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                            ★ Antigravity (Gemini 3 Pro + Claude + GPT + Grok grátis)
                          </Button>
                          <Button
                            onClick={() => handleConnectAccount("gemini")}
                            disabled={!!pxBusy}
                            className="bg-blue-500/15 text-blue-100 border border-blue-500/40 hover:bg-blue-500/25 font-bold text-xs gap-2"
                          >
                            {pxBusy === "login-gemini" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                            Conectar conta Gemini
                          </Button>
                          <Button
                            onClick={() => handleConnectAccount("claude")}
                            disabled={!!pxBusy}
                            className="bg-orange-500/15 text-orange-100 border border-orange-500/40 hover:bg-orange-500/25 font-bold text-xs gap-2"
                          >
                            {pxBusy === "login-claude" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                            Conectar conta Claude
                          </Button>
                          <Button
                            onClick={() => handleConnectAccount("openai")}
                            disabled={!!pxBusy}
                            className="bg-teal-500/15 text-teal-100 border border-teal-500/40 hover:bg-teal-500/25 font-bold text-xs gap-2"
                          >
                            {pxBusy === "login-openai" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                            Conectar conta ChatGPT
                          </Button>
                        </div>

                        {/* Login em andamento */}
                        {pxLogin && (
                          <div className="flex items-start gap-2 p-3 rounded-xl border border-blue-500/30 bg-blue-500/10 text-blue-100 text-[13px]">
                            <Loader2 className="w-4 h-4 shrink-0 animate-spin mt-0.5" />
                            <div className="space-y-2 flex-1 min-w-0">
                              <p className="font-bold">Esperando você concluir o login na outra aba…</p>
                              <div className="rounded-lg border border-blue-400/30 bg-blue-500/10 p-2.5 space-y-1.5">
                                <p className="font-bold text-blue-50">Faça assim (sem digitar nada):</p>
                                <ol className="list-decimal pl-4 space-y-0.5 opacity-90">
                                  <li>Faça o login na aba que abriu. <a href={pxLogin.url} target="_blank" rel="noopener noreferrer" className="underline font-bold text-blue-300">Não abriu? Clique aqui.</a></li>
                                  <li>Vai cair numa tela de erro <strong>“localhost recusou a conexão”</strong> — <strong>isso é normal</strong>.</li>
                                  <li>Nessa aba, clique na barra de endereço, selecione tudo e <strong>copie</strong> (Ctrl+L, depois Ctrl+C).</li>
                                  <li><strong>Volte para esta aba</strong> — o painel detecta a URL copiada e <strong>conclui sozinho</strong>. ✨</li>
                                </ol>
                                <div className="flex flex-wrap items-center gap-2 pt-1">
                                  <Button
                                    onClick={handlePxPasteFromClipboard}
                                    size="sm"
                                    className="h-8 text-xs font-black bg-blue-500/40 text-blue-50 border border-blue-400/60 hover:bg-blue-500/60 gap-1.5"
                                  >
                                    <Copy className="w-3.5 h-3.5" /> Colar do clipboard e concluir
                                  </Button>
                                </div>
                              </div>
                            </div>
                          </div>
                        )}

                        {/* Instalação/ação demorada em andamento */}
                        {(pxBusy === "install" || pxBusy === "start" || pxBusy === "stop") && (
                          <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                            <Loader2 className="w-3 h-3 animate-spin" />
                            {pxBusy === "install" ? "Baixando e instalando o conector (1ª vez demora ~1 min)…" : pxBusy === "start" ? "Ligando o conector…" : "Desligando…"}
                          </p>
                        )}

                        {/* Erro do conector */}
                        {pxError && (
                          <div className="flex items-start gap-2 p-3 rounded-xl border border-red-500/30 bg-red-500/10 text-red-200 text-[13px]">
                            <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                            <p className="whitespace-pre-wrap">{pxError}</p>
                          </div>
                        )}
                      </div>

                      {/* Contas logadas no conector */}
                      {pxStatus?.managementReady && pxStatus.accounts.length > 0 && (() => {
                        const groups = new Map();
                        for (const a of pxStatus.accounts) {
                          const arr = groups.get(a.provider) || [];
                          arr.push(a);
                          groups.set(a.provider, arr);
                        }
                        return (
                          <div className="space-y-2 pt-1">
                            <p className="text-xs font-black uppercase tracking-widest text-muted-foreground">
                              Contas conectadas ({pxStatus.accounts.length})
                            </p>
                            <p className="text-xs text-muted-foreground/80 leading-relaxed">
                              Dá um <strong className="text-white">apelido</strong> em cada uma pra saber qual é qual (ex.: “GPT pessoal”, “GPT trabalho”).
                            </p>
                            <div className="space-y-2">
                              {Array.from(groups.entries()).map(([provider, accs]) => (
                                <div key={provider} className="space-y-1.5">
                                  <p className="text-xs font-black uppercase tracking-widest text-muted-foreground/70 pl-1">
                                    {providerLabel(provider)} <span className="opacity-60">({accs.length})</span>
                                  </p>
                                  {accs.map((a: any) => {
                                    const draft = pxLabelDraft[a.name];
                                    const editing = draft !== undefined;
                                    const currentLabel = a.label || "";
                                    const dirty = editing && draft.trim() !== currentLabel;
                                    const busy = pxAcctBusy === a.name;
                                    const subtitle = a.email || a.name;
                                    const paused = !!a.paused;
                                    return (
                                      <div
                                        key={a.name}
                                        className={cn(
                                          "flex items-center gap-2 p-2.5 rounded-lg border",
                                          paused
                                            ? "border-yellow-500/20 bg-yellow-500/[0.04] opacity-80"
                                            : "border-white/10 bg-black/30",
                                        )}
                                      >
                                        <span className={cn(
                                          "shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-xs font-black uppercase tracking-widest",
                                          paused
                                            ? "bg-yellow-500/15 text-yellow-100 border-yellow-500/40"
                                            : providerBadgeClass(a.provider),
                                        )}>
                                          {paused
                                            ? <><Info className="w-2.5 h-2.5" /> {providerLabel(a.provider)} · Pausada</>
                                            : <><CheckCircle2 className="w-2.5 h-2.5" /> {providerLabel(a.provider)}</>}
                                        </span>
                                        <div className="flex-1 basis-48 min-w-0 flex flex-col gap-1">
                                          <Input
                                            aria-label={`Apelido da conta ${subtitle}`}
                                            value={editing ? draft : currentLabel}
                                            onChange={(e) => setPxLabelDraft((m) => ({ ...m, [a.name]: e.target.value }))}
                                            placeholder="Dê um apelido (ex.: GPT pessoal)"
                                            maxLength={60}
                                            disabled={busy}
                                            className="h-7 bg-black/40 border-white/10 text-[13px] text-white placeholder:text-white/30"
                                          />
                                          <p className="text-xs text-muted-foreground/70 truncate font-mono" title={a.name}>
                                            {subtitle}
                                          </p>
                                        </div>
                                        {dirty && (
                                          <Button
                                            onClick={() => handleRenameAccount(a.name)}
                                            disabled={busy}
                                            size="sm"
                                            className="h-7 text-xs font-black bg-emerald-500/25 text-emerald-50 border border-emerald-400/40 hover:bg-emerald-500/40 gap-1"
                                          >
                                            {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                                            Salvar
                                          </Button>
                                        )}
                                        {paused ? (
                                          <Button
                                            onClick={() => handleResumeAccount(a)}
                                            disabled={busy}
                                            size="sm"
                                            variant="outline"
                                            title="Voltar a usar esta conta"
                                            className="h-7 text-xs bg-emerald-500/10 border-emerald-500/30 text-emerald-200 hover:bg-emerald-500/25 gap-1"
                                          >
                                            {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                                            Retomar
                                          </Button>
                                        ) : (
                                          <Button
                                            onClick={() => handlePauseAccount(a)}
                                            disabled={busy}
                                            size="sm"
                                            variant="outline"
                                            title="Tirar da rotação sem perder o login (anti-banimento)"
                                            className="h-7 text-xs bg-yellow-500/10 border-yellow-500/30 text-yellow-200 hover:bg-yellow-500/25 gap-1"
                                          >
                                            {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Info className="w-3 h-3" />}
                                            Pausar
                                          </Button>
                                        )}
                                        <Button
                                          onClick={() => handleDeleteAccount(a)}
                                          disabled={busy}
                                          size="sm"
                                          variant="outline"
                                          title="Remover esta conta do conector"
                                          aria-label={`Remover conta ${currentLabel || subtitle}`}
                                          className="h-7 text-xs bg-red-500/10 border-red-500/30 text-red-200 hover:bg-red-500/25 gap-1"
                                        >
                                          {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Trash2 className="w-3 h-3" />}
                                        </Button>
                                      </div>
                                    );
                                  })}
                                </div>
                              ))}
                            </div>
                            <details className="text-xs text-muted-foreground/80 pt-1">
                              <summary className="cursor-pointer select-none underline">Boas práticas pra não perder as contas grátis</summary>
                              <ul className="list-disc pl-4 space-y-0.5 mt-1.5">
                                <li><strong className="text-yellow-200">Pause antes de banir:</strong> notou erro 429 ou “quota exceeded”? Clique em <strong>Pausar</strong> — a conta sai da rotação SEM perder o login.</li>
                                <li>Quanto mais contas conectadas, <strong>menos cada uma é usada</strong> (o conector rotaciona sozinho).</li>
                                <li>Use cada conta com <strong>moderação</strong> — disparo em massa com conta gratuita aumenta o risco de banimento.</li>
                                <li>Antigravity é <strong>1 conta Google que libera 4 modelos</strong> (Gemini 3 Pro + Claude + GPT + Grok). É o melhor custo-benefício.</li>
                              </ul>
                            </details>
                          </div>
                        );
                      })()}

                      {/* Modo manual (avançado) — proxy próprio/externo */}
                      <details className="rounded-xl border border-white/10 bg-white/[0.02] p-4 group">
                        <summary className="text-[13px] font-black uppercase tracking-widest text-muted-foreground cursor-pointer select-none hover:text-white">
                          Modo manual (avançado) — usar um proxy que você mesmo roda
                        </summary>
                        <ol className="text-[13px] text-muted-foreground leading-relaxed list-decimal pl-4 space-y-1 mt-3">
                          <li>No seu PC/servidor, rode um <strong className="text-white">proxy OpenAI-compatível</strong> — ex.: <span className="font-mono text-emerald-300/90">CLIProxyAPI</span>. Passo a passo em <span className="font-mono text-emerald-300/90">docs/GATEWAY_ASSINATURA.md</span>.</li>
                          <li><strong className="text-white">Faça login</strong> na conta dentro do proxy. É a sua assinatura — <strong className="text-emerald-200">sem API key</strong>.</li>
                          <li>Copie a <strong className="text-white">URL local</strong> do proxy, cole numa conexão abaixo, clique <strong className="text-emerald-200">Testar</strong> e depois <strong className="text-emerald-200">Salvar conexões</strong>.</li>
                        </ol>
                      </details>

                      {/* Status */}
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-black uppercase tracking-widest text-muted-foreground">Status:</span>
                        {loading ? (
                          <span className="text-xs text-muted-foreground flex items-center gap-1">
                            <Loader2 className="w-3 h-3 animate-spin" /> Verificando…
                          </span>
                        ) : gwConfigured ? (
                          <span className="text-xs font-black text-green-400 flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3" /> {gwConns.filter((c) => c.baseUrl.trim()).length} conexão(ões) configurada(s)
                          </span>
                        ) : (
                          <span className="text-xs font-black text-muted-foreground flex items-center gap-1">
                            <XCircle className="w-3 h-3" /> Nenhuma conexão Gateway
                          </span>
                        )}
                      </div>

                      {/* Lista de conexões (uma por conta) */}
                      <div className="space-y-3">
                        {gwConns.length === 0 && (
                          <p className="text-[13px] text-muted-foreground italic">Nenhuma conexão ainda. Adicione uma abaixo.</p>
                        )}
                        {gwConns.map((c, idx) => (
                          <div key={c.id} className="rounded-xl border border-white/10 bg-black/30 p-3 space-y-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-black uppercase tracking-widest text-emerald-400">
                                Conexão {idx + 1}{c.hasApiKey ? " · 🔑 chave salva" : ""}
                              </span>
                              <Button
                                onClick={() => removeGwConn(c.id)}
                                variant="outline"
                                size="sm"
                                className="h-7 px-2 bg-red-500/5 border-red-500/20 text-red-300 hover:bg-red-500/15"
                                title="Remover conexão"
                                aria-label={`Remover conexão ${c.label || idx + 1}`}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </Button>
                            </div>
                            <div className="grid gap-2.5 sm:grid-cols-2">
                              <div className="space-y-1">
                                <label htmlFor={`gateway-label-${c.id}`} className="text-xs font-black uppercase tracking-widest text-muted-foreground">Apelido</label>
                                <Input id={`gateway-label-${c.id}`}
                                  value={c.label}
                                  onChange={(e) => updateGwConn(c.id, { label: e.target.value })}
                                  placeholder="ex.: Claude Pro"
                                  className="bg-black/40 border-white/10 text-sm h-10"
                                  autoComplete="off"
                                />
                              </div>
                              <div className="space-y-1">
                                <label htmlFor={`gateway-url-${c.id}`} className="text-xs font-black uppercase tracking-widest text-muted-foreground">URL do proxy</label>
                                <Input id={`gateway-url-${c.id}`}
                                  value={c.baseUrl}
                                  onChange={(e) => updateGwConn(c.id, { baseUrl: e.target.value })}
                                  placeholder="http://localhost:8317/v1"
                                  className="bg-black/40 border-white/10 font-mono text-sm h-10"
                                  autoComplete="off"
                                />
                              </div>
                            </div>
                            <div className="space-y-1">
                              <label htmlFor={`gateway-key-${c.id}`} className="text-xs font-black uppercase tracking-widest text-muted-foreground">
                                {c.hasApiKey ? "Substituir chave (opcional)" : "Chave do proxy (opcional)"}
                              </label>
                              <Input
                                id={`gateway-key-${c.id}`}
                                type="password"
                                value={c.apiKey}
                                onChange={(e) => updateGwConn(c.id, { apiKey: e.target.value })}
                                placeholder={c.hasApiKey ? "••••••••• (cole nova pra trocar)" : "deixe em branco se o proxy não exige"}
                                className="bg-black/40 border-white/10 font-mono text-sm h-10"
                                autoComplete="off"
                              />
                            </div>
                            <div className="flex items-center gap-2 flex-wrap">
                              <Button
                                onClick={() => testGwConn(c.id)}
                                disabled={!c.baseUrl.trim()}
                                variant="outline"
                                size="sm"
                                className="h-8 bg-white/5 border-white/10 text-white hover:bg-white/10 text-[13px] font-bold gap-1.5"
                              >
                                Testar
                              </Button>
                              {c.testResult && (
                                <span className={cn("text-xs font-bold flex items-center gap-1", c.testResult.ok ? "text-green-300" : "text-red-300")}>
                                  {c.testResult.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <XCircle className="w-3.5 h-3.5" />}
                                  {c.testResult.message}{typeof c.testResult.count === "number" ? ` (${c.testResult.count} modelos)` : ""}
                                </span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>

                      {/* Adicionar conexão */}
                      <div className="flex flex-wrap gap-2">
                        <Button
                          onClick={() => addGwConn()}
                          variant="outline"
                          size="sm"
                          className="bg-emerald-500/10 border-emerald-500/30 text-emerald-100 hover:bg-emerald-500/20 text-[13px] font-bold gap-1.5"
                        >
                          <Plus className="w-3.5 h-3.5" /> Adicionar conexão
                        </Button>
                        <Button onClick={() => addGwConn({ label: "Gemini (conta)" })} variant="outline" size="sm" className="bg-blue-500/10 border-blue-500/30 text-blue-100 hover:bg-blue-500/20 text-[13px] font-bold">+ Gemini</Button>
                        <Button onClick={() => addGwConn({ label: "Claude (assinatura)" })} variant="outline" size="sm" className="bg-orange-500/10 border-orange-500/30 text-orange-100 hover:bg-orange-500/20 text-[13px] font-bold">+ Claude</Button>
                        <Button onClick={() => addGwConn({ label: "ChatGPT (conta)" })} variant="outline" size="sm" className="bg-teal-500/10 border-teal-500/30 text-teal-100 hover:bg-teal-500/20 text-[13px] font-bold">+ ChatGPT</Button>
                      </div>

                      {/* Fallback global */}
                      <div className="space-y-2 pt-1 border-t border-white/5">
                        <label htmlFor="gateway-fallback-model" className="text-xs font-black uppercase tracking-widest text-emerald-400">
                          Modelo de fallback (nunca quebra)
                        </label>
                        <Input id="gateway-fallback-model"
                          type="text"
                          value={gwFallback}
                          onChange={(e) => setGwFallback(e.target.value)}
                          placeholder="ex.: gemini:gemini-2.5-flash  ou  openrouter:openai/gpt-4o-mini"
                          className="bg-black/40 border-white/10 font-mono text-sm h-11"
                          autoComplete="off"
                        />
                        <p className="text-xs text-muted-foreground flex items-start gap-1 leading-relaxed">
                          <Info className="w-3 h-3 shrink-0 mt-0.5" />
                          Se uma conta/proxy do Gateway falhar, o sistema usa este modelo de API automaticamente.
                        </p>
                      </div>

                      {/* Salvar / Desconectar tudo */}
                      <div className="flex gap-2 flex-wrap">
                        <Button
                          onClick={handleSaveGateway}
                          disabled={gwSaving}
                          className="bg-emerald-500/20 text-emerald-100 border border-emerald-500/40 hover:bg-emerald-500/30 font-bold text-xs uppercase tracking-widest gap-2"
                        >
                          {gwSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                          Salvar conexões
                        </Button>
                        {gwConfigured && (
                          <Button
                            onClick={handleDisconnectGateway}
                            disabled={gwSaving}
                            variant="outline"
                            className="bg-red-500/5 border-red-500/20 text-red-300 hover:bg-red-500/15 font-bold text-xs uppercase tracking-widest"
                          >
                            Desconectar todas
                          </Button>
                        )}
                      </div>

                      {/* Controles do conector manual */}
                      <div className="flex items-center gap-2 flex-wrap pt-3 border-t border-emerald-500/10">
                        {pxStatus?.installed && !pxStatus.running && (
                          <Button onClick={() => handlePxAction("start")} disabled={!!pxBusy} variant="outline" size="sm" className="h-7 text-xs bg-white/5 border-white/10 text-white hover:bg-white/10 font-bold">
                            Ligar conector
                          </Button>
                        )}
                        {pxStatus?.running && pxStatus.managementReady && (
                          <Button onClick={() => handlePxAction("stop")} disabled={!!pxBusy} variant="outline" size="sm" className="h-7 text-xs bg-white/5 border-white/10 text-muted-foreground hover:bg-white/10 font-bold">
                            Desligar conector
                          </Button>
                        )}
                        <Button onClick={() => refreshProxyStatus()} disabled={!!pxBusy} variant="outline" size="sm" className="h-7 text-xs bg-white/5 border-white/10 text-muted-foreground hover:bg-white/10 font-bold gap-1">
                          <RefreshCw className="w-3 h-3" /> Atualizar status
                        </Button>
                      </div>

                      {/* ===== COMBOS VIRTUAIS & CASCATA 9ROUTER-STYLE ===== */}
                      <div className="pt-4 border-t border-emerald-500/20">
                        <AiCombosManager />
                      </div>
                    </CardContent>
                  )}
                </Card>

                {/* DeepSeek "modo conta" */}
                <Card className="border-red-500/20 bg-red-500/[0.02] overflow-hidden transition-all duration-300">
                  <button type="button" data-slot="card-header" aria-expanded={openDeepSeek} aria-controls={openDeepSeek ? "settings-deepseek" : undefined}
                    onClick={() => setOpenDeepSeek(!openDeepSeek)}
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-lg bg-red-500/10 flex items-center justify-center text-red-400 border border-red-500/20">
                        <Bot className="w-5 h-5" />
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <CardTitle className="text-sm font-bold uppercase tracking-wider">
                          DeepSeek — Sessão de Conta Grátis
                        </CardTitle>
                        <p className="text-xs text-muted-foreground font-medium">
                          {dsTokens.length ? `${dsTokens.filter(t => !t.paused).length} conta(s) ativa(s)` : "Sincronização de conta experimental pendente"}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      {dsTokens.length > 0 ? (
                        <span className="text-xs bg-red-500/10 text-red-400 border border-red-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                          {dsTokens.filter(t => !t.paused).length} Ativa(s)
                        </span>
                      ) : (
                        <span className="text-xs bg-zinc-500/10 text-zinc-400 border border-zinc-500/20 px-2 py-0.5 rounded-full font-black uppercase">
                          Sem Contas
                        </span>
                      )}
                      {openDeepSeek ? (
                        <ChevronDown className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-muted-foreground transition-transform duration-300" />
                      )}
                    </div>
                  </button>
                  {openDeepSeek && (
                    <CardContent id="settings-deepseek" className="space-y-5 p-5 border-t border-red-500/10 animate-in fade-in slide-in-from-top-2 duration-200">
                      <div className="flex items-start gap-2">
                        <Info className="w-4 h-4 shrink-0 text-red-300 mt-0.5" />
                        <div className="flex-1 min-w-0 space-y-1.5">
                          <p className="text-xs text-red-100/90 leading-relaxed">
                            Usa o <strong>userToken</strong> da sua conta logada em <a href="https://chat.deepseek.com" target="_blank" rel="noreferrer" className="underline">chat.deepseek.com</a>{" "}
                            — <strong>sem API key, sem gastar crédito</strong>. O painel resolve o Proof-of-Work automaticamente e atenua riscos de banimento (rate-limit de 1 msg/min por conta, rotação multi-conta, recuo em 429).
                          </p>
                          <p className="text-xs text-yellow-200/90 leading-relaxed rounded-md border border-yellow-500/30 bg-yellow-500/10 p-2">
                            ⚠ <strong>Experimental — risco de ban real.</strong> O DeepSeek não tem OAuth oficial (ao contrário do Conector Antigravity/Codex, que é estável). Use com moderação. Para uso robusto no Agente de IA, prefira o <strong>Conector</strong> acima (contas Google/OpenAI via OAuth legítimo).
                          </p>
                        </div>
                      </div>

                      {/* Tutorial de userToken */}
                      <details open={dsHelpOpen} onToggle={(e) => setDsHelpOpen((e.target as HTMLDetailsElement).open)} className="text-xs text-red-100/85 leading-relaxed">
                        <summary className="cursor-pointer select-none underline font-bold">Como pegar o <code>userToken</code> da sua conta (Manual)</summary>
                        <ol className="list-decimal pl-4 space-y-1 mt-2">
                          <li>Abra <a href="https://chat.deepseek.com" target="_blank" rel="noreferrer" className="underline">chat.deepseek.com</a> e faça login.</li>
                          <li>Aperte <strong>F12</strong> → aba <strong>Application</strong> / <strong>Storage</strong> → <strong>Local Storage</strong>.</li>
                          <li>Procure a chave <strong className="font-mono">userToken</strong> e copie o valor inteiro. Cole no formulário no fim desta seção.</li>
                        </ol>
                      </details>

                      {/* ===== CONECTAR DEEPSEEK (colar token — funciona em qualquer navegador) ===== */}
                      <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/[0.07] p-4 space-y-3">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <p className="text-sm font-black text-emerald-200 flex items-center gap-1.5">
                            ⚡ Conectar DeepSeek
                          </p>
                          <span className="text-xs text-emerald-200/70">sem extensão · funciona no Opera GX</span>
                        </div>

                        {/* Estado: esperando o token ser copiado (detecção de clipboard ativa) */}
                        {dsWaitingClipboard ? (
                          <div className="rounded-lg border border-emerald-400/50 bg-emerald-500/15 p-4 space-y-3">
                            <p className="text-xs font-black text-emerald-200 flex items-center gap-2">
                              <Loader2 className="w-4 h-4 animate-spin" />
                              Aguardando você copiar o token…
                            </p>
                            <ol className="text-[13px] text-emerald-100/90 leading-relaxed space-y-2">
                              <li><strong>1.</strong> A aba do DeepSeek abriu. Faça o login lá (se ainda não tiver feito).</li>
                              <li>
                                <strong>2.</strong> Aperte <kbd className="px-1.5 py-0.5 rounded bg-black/40 border border-emerald-500/30 text-emerald-100 font-mono text-xs">F12</kbd>
                                {" "}→ aba <strong>Console</strong> → cole isto e dê Enter:
                                <code className="block mt-1 px-2 py-1.5 rounded bg-black/50 border border-emerald-500/20 text-emerald-200 font-mono text-xs break-all select-all">
                                  {`localStorage.getItem('userToken')`}
                                </code>
                              </li>
                              <li><strong>3.</strong> Clique em cima do resultado, selecione tudo e <strong>copie</strong> (Ctrl+C).</li>
                              <li><strong>4.</strong> <strong>Volte pra esta aba</strong> — o painel detecta o token sozinho e conecta. ✓</li>
                            </ol>
                            <p className="text-xs text-emerald-200/70">
                              ⏳ Fico de olho no clipboard. Quando voltar pra cá com o token copiado, conecto na hora.
                              <br/><span className="text-emerald-300/60">(Se o Opera GX pedir permissão pra ler o clipboard na 1ª vez, clique em <strong>Permitir</strong>.)</span>
                            </p>
                            <Button
                              onClick={() => { setDsWaitingClipboard(false); setDsTestResult(null); }}
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs border-emerald-500/30 text-emerald-200 hover:bg-emerald-500/10"
                            >
                              Cancelar
                            </Button>
                          </div>
                        ) : (
                          <>
                            <p className="text-[13px] text-emerald-100/85 leading-relaxed">
                              Clique no botão → abre o DeepSeek. Depois de logar, <strong>copie o token</strong> lá (mostro como)
                              e <strong>volte aqui</strong>: o painel captura e conecta <strong>sozinho</strong>. Sem extensão, sem digitar nada aqui.
                            </p>
                            <Button
                              onClick={handleDsClipboardConnect}
                              className="w-full h-12 text-sm font-black bg-emerald-500 text-black border border-emerald-400 hover:bg-emerald-400 gap-2 shadow-lg active:scale-[0.99] transition-all"
                            >
                              <Plug className="w-5 h-5" />
                              Conectar DeepSeek
                            </Button>
                            {/* Fallback manual: campo de colar o token direto */}
                            <details className="text-xs text-emerald-100/70 leading-relaxed">
                              <summary className="cursor-pointer select-none underline">Prefiro colar o token aqui (ou a detecção não funcionou)</summary>
                              <div className="mt-2 space-y-2">
                                <label htmlFor="deepseek-quick-token">userToken do DeepSeek</label>
                                <Input
                                  id="deepseek-quick-token"
                                  value={dsToken}
                                  onChange={(e) => setDsToken(e.target.value)}
                                  placeholder="Cole o userToken do DeepSeek (eyJ...)"
                                  className="h-9 bg-black/40 border-emerald-500/20 text-[13px] font-mono"
                                />
                                <Button
                                  onClick={handleDsAddToken}
                                  disabled={dsBusy === "add" || !dsToken.trim()}
                                  size="sm"
                                  className="h-8 text-[13px] font-black bg-emerald-500/30 text-emerald-50 border border-emerald-400/60 hover:bg-emerald-500/50 gap-1.5"
                                >
                                  {dsBusy === "add" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                                  Salvar token
                                </Button>
                              </div>
                            </details>
                            {/* Alternativa: Tampermonkey (1x na vida = automático pra sempre) */}
                            <details className="text-xs text-emerald-100/60 leading-relaxed">
                              <summary className="cursor-pointer select-none underline">Alternativa: automático pra sempre com Tampermonkey (1 instalação)</summary>
                              <p className="mt-1.5">Se instalar o <a href="https://www.tampermonkey.net/" target="_blank" rel="noreferrer" className="underline text-emerald-200">Tampermonkey</a> (1x) e o script abaixo, todo login no DeepSeek é capturado sozinho — nem precisa copiar. Mas no Opera GX pode exigir permissão extra.</p>
                              <Button
                                onClick={handleOneClickConnect}
                                disabled={dsSubBusy}
                                size="sm"
                                variant="outline"
                                className="mt-2 h-8 text-xs border-emerald-500/30 text-emerald-200 hover:bg-emerald-500/10 gap-1.5"
                              >
                                {dsSubBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                                Instalar captura automática
                              </Button>
                            </details>
                          </>
                        )}
                      </div>

                        {/* Lista de scripts Tampermonkey */}
                        {dsSubs.length > 0 && (
                          <div className="space-y-2 pt-2 border-t border-emerald-500/15">
                            <p className="text-xs font-black uppercase tracking-widest text-emerald-200/80 font-mono">
                              Assinaturas Tampermonkey Ativas ({dsSubs.length})
                            </p>
                            <div className="space-y-1.5">
                              {dsSubs.map((s) => {
                                const last = s.lastUsedAt ? new Date(s.lastUsedAt) : null;
                                const lastTxt = last ? last.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "nunca";
                                return (
                                  <div key={s.code} className="flex items-center justify-between gap-3 p-2 border border-emerald-500/10 bg-black/40 rounded">
                                    <div className="flex-1 min-w-0">
                                      <p className="text-xs text-emerald-100 font-mono truncate">
                                        …{s.code.slice(-12)}
                                      </p>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5 max-w-full">
                                      <a
                                        href={`${window.location.origin}/api/deepseek-chat/userscript.user.js?sub=${encodeURIComponent(s.code)}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center justify-center rounded border border-emerald-500/30 bg-emerald-500/15 text-emerald-100 hover:bg-emerald-500/25 h-7 px-2.5 text-xs font-black gap-1"
                                      >
                                        Reinstalar Script
                                      </a>
                                      <a
                                        href="https://chat.deepseek.com"
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center justify-center rounded border border-white/10 bg-white/5 text-white hover:bg-white/10 h-7 px-2.5 text-xs font-black gap-1"
                                      >
                                        DeepSeek
                                      </a>
                                      <Button
                                        onClick={() => handleCopySubUrl(s.code)}
                                        aria-label={`Copiar URL da assinatura ${s.code.slice(-12)}`}
                                        className="h-7 w-7 p-0"
                                        variant="outline"
                                      >
                                        {dsSubCopied === s.code ? <Check className="w-3 h-3 text-green-400" /> : <Copy className="w-3 h-3" />}
                                      </Button>
                                      <Button
                                        onClick={() => handleRevokeSub(s.code)}
                                        aria-label={`Revogar assinatura ${s.code.slice(-12)}`}
                                        className="h-7 w-7 p-0 bg-red-500/10 border-red-500/30 text-red-200 hover:bg-red-500/25"
                                        variant="outline"
                                      >
                                        <Trash2 className="w-3.5 h-3.5" />
                                      </Button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}

                      {/* Bookmarklet */}
                      <details open={dsAutoOpen} onToggle={(e) => setDsAutoOpen((e.target as HTMLDetailsElement).open)} className="rounded-lg border border-emerald-500/20 bg-emerald-500/[0.03] p-3">
                        <summary className="text-[13px] font-black uppercase tracking-widest text-emerald-300/80 cursor-pointer select-none">
                          Alternativa: Bookmarklet (Captura com 1 clique nos Favoritos)
                        </summary>
                        <div className="mt-3 space-y-2">
                          {!dsBookmarklet && (
                            <div className="flex gap-2 items-center">
                              <Input
                                aria-label="Apelido da conta para o bookmarklet"
                                value={dsLabel}
                                onChange={(e) => setDsLabel(e.target.value)}
                                placeholder="Apelido da conta"
                                className="h-8 bg-black/40 border-emerald-500/20 text-[13px]"
                              />
                              <Button
                                onClick={handleGenerateBookmarklet}
                                size="sm"
                                className="h-8 bg-emerald-500/20 text-emerald-100 border border-emerald-500/40 hover:bg-emerald-500/30 text-xs font-black"
                              >
                                Gerar Bookmarklet
                              </Button>
                            </div>
                          )}

                          {dsBookmarklet && (
                            <div className="space-y-2">
                              <div className="rounded border border-dashed border-emerald-400 bg-emerald-500/10 p-3 text-center">
                                <a
                                  href={dsBookmarklet.href}
                                  onClick={(e) => { e.preventDefault(); toast.info("Arraste esse botão para a sua barra de favoritos!"); }}
                                  draggable
                                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-emerald-500/30 text-emerald-50 border border-emerald-400/60 font-black text-xs cursor-grab"
                                >
                                  ★ Capturar DeepSeek — arraste pra barra
                                </a>
                                <p className="text-xs text-muted-foreground mt-1.5">Arraste para a barra de favoritos e clique nele em chat.deepseek.com</p>
                              </div>
                              <div className="flex gap-2">
                                <Button onClick={handleCopyBookmarklet} size="sm" className="h-7 text-xs">
                                  {dsBookmarkletCopied ? "Copiado!" : "Copiar código"}
                                </Button>
                                <Button onClick={() => setDsBookmarklet(null)} size="sm" variant="outline" className="h-7 text-xs">
                                  Cancelar
                                </Button>
                              </div>
                            </div>
                          )}
                        </div>
                      </details>

                      {/* Manual token input */}
                      <div className="space-y-2 pt-2 border-t border-white/5">
                        <p className="text-xs font-bold text-white">Vincular Token Manualmente</p>
                        <div className={cn(styles.manualToken, "grid gap-2 items-end")}>
                          <div>
                            <label htmlFor="deepseek-account-label">Apelido da conta</label>
                            <Input
                              id="deepseek-account-label"
                              value={dsLabel}
                              onChange={(e) => setDsLabel(e.target.value)}
                              placeholder="Apelido (ex: pessoal)"
                              className="h-8 bg-black/40 border-white/10 text-[13px]"
                            />
                          </div>
                          <div>
                            <label htmlFor="deepseek-account-token">userToken</label>
                            <Input
                              id="deepseek-account-token"
                              type="password"
                              value={dsToken}
                              onChange={(e) => setDsToken(e.target.value)}
                              placeholder="Cole o userToken aqui"
                              className="h-8 bg-black/40 border-white/10 text-[13px] font-mono"
                            />
                          </div>
                          <Button onClick={handleDsAddToken} size="sm" className="h-8 bg-red-500/25 border border-red-500/40 text-xs font-black hover:bg-red-500/40">
                            Conectar
                          </Button>
                        </div>
                        {dsError && <p className="text-xs text-red-300 font-medium">{dsError}</p>}
                        {dsTestResult && (
                          <div className={cn(
                            "flex items-start gap-1.5 p-2 rounded-lg border text-xs leading-relaxed",
                            dsTestResult.ok
                              ? "border-green-500/30 bg-green-500/10 text-green-200"
                              : "border-yellow-500/30 bg-yellow-500/10 text-yellow-200"
                          )}>
                            {dsTestResult.ok
                              ? <CheckCircle2 className="w-3 h-3 shrink-0 mt-0.5" />
                              : <XCircle className="w-3 h-3 shrink-0 mt-0.5" />}
                            <span><strong>{dsTestResult.ok ? "Conta funcionando!" : "Atenção:"}</strong> {dsTestResult.detail}</span>
                          </div>
                        )}
                      </div>

                      {/* Lista de tokens salvos */}
                      {dsTokens.length > 0 && (
                        <div className="space-y-1.5 pt-2 border-t border-white/5">
                          <p className="text-xs font-black uppercase tracking-widest text-muted-foreground">Contas Conectadas ({dsTokens.length})</p>
                          {dsTokens.map((t) => {
                            const draft = dsLabelDraft[t.id];
                            const editing = draft !== undefined;
                            const busy = dsBusy === t.id;
                            return (
                              <div key={t.id} className={cn("flex items-center gap-2 p-2 border rounded-lg", t.paused ? "border-yellow-500/20 bg-yellow-500/5" : "border-white/10 bg-black/30")}>
                                <span className={cn("px-2 py-0.5 rounded text-[8px] font-black uppercase border", t.paused ? "bg-yellow-500/10 text-yellow-300 border-yellow-500/20" : "bg-red-500/10 text-red-300 border-red-500/20")}>
                                  {t.paused ? "Pausada" : "Ativa"}
                                </span>
                                <Input
                                  aria-label={`Apelido da conta DeepSeek ${t.label || t.tokenTail}`}
                                  value={editing ? draft : t.label}
                                  onChange={(e) => setDsLabelDraft(m => ({ ...m, [t.id]: e.target.value }))}
                                  className="h-7 bg-black/40 border-white/10 text-[13px] flex-1 basis-40"
                                />
                                {editing && (
                                  <Button onClick={() => handleDsRename(t)} disabled={busy} className="h-7 bg-emerald-500/20 hover:bg-emerald-500/30 text-xs">Salvar</Button>
                                )}
                                <Button
                                  onClick={() => handleDsTestToken(t)}
                                  disabled={busy || t.paused}
                                  variant="outline"
                                  className="h-7 text-xs bg-blue-500/10 hover:bg-blue-500/20 border-blue-500/30 text-blue-200 gap-1"
                                >
                                  {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                                  Testar
                                </Button>
                                <Button onClick={() => handleDsTogglePause(t)} variant="outline" className="h-7 text-xs">{t.paused ? "Retomar" : "Pausar"}</Button>
                                <Button onClick={() => handleDsDelete(t)} variant="outline" className="h-7 text-xs bg-red-500/10 hover:bg-red-500/20 border-red-500/30 text-red-200">Excluir</Button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </CardContent>
                  )}
                </Card>
              </div>
            )}

            {/* TAB: Modelos Ativos */}
            {activeTab === "models" && (
              <div className="space-y-4 sm:space-y-6 animate-in fade-in duration-200">
                {/* Lead Intelligence */}
                <LeadIntelligenceSettings />

                {/* Modelo de Embeddings */}
                <EmbeddingModelSettings />
              </div>
            )}

            {activeTab === "backup" && (
              <div className="space-y-4 sm:space-y-6 animate-in fade-in duration-200">
                <Card className="border-orange-500/20 bg-gradient-to-br from-orange-500/5 to-red-500/5 overflow-hidden">
                  <CardHeader>
                    <CardTitle className="text-sm font-black uppercase tracking-widest flex items-center gap-2">
                      <HardDrive className="w-4 h-4 text-orange-400" /> Sistema de Backup Automático
                    </CardTitle>
                    <p className="text-xs text-muted-foreground font-medium">
                      Backup completo do banco Supabase para Google Drive
                    </p>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="rounded-lg bg-orange-500/10 border border-orange-500/20 p-4">
                      <h3 className="text-xs font-bold text-orange-300 mb-2 flex items-center gap-2">
                        <Database className="w-3.5 h-3.5" /> O que faz?
                      </h3>
                      <ul className="text-[13px] text-muted-foreground space-y-1.5">
                        <li>Backup agendado ou manual, com worker habilitado no servidor</li>
                        <li>Pacotes do banco organizados por ano/mês/dia no Google Drive</li>
                        <li>Compressão Gzip; economia varia conforme os dados</li>
                        <li>Retenção após confirmação de uma nova cópia enviada</li>
                        <li>Históricos separados de diagnósticos e arquivos enviados</li>
                        <li>Recuperação deve ser testada em outro Supabase; não inclui arquivos do Storage</li>
                      </ul>
                    </div>

                    <div className="flex flex-col gap-3">
                      <Button
                        onClick={() => window.location.href = '/admin/backup'}
                        className="w-full bg-gradient-to-r from-orange-600 to-red-600 hover:from-orange-500 hover:to-red-500 text-white font-bold"
                      >
                        <HardDrive className="w-4 h-4 mr-2" />
                        Acessar Painel de Backup
                      </Button>

                      <div className="text-xs text-muted-foreground text-center">
                        Confira os diagnósticos, conecte Google Drive e acompanhe as cópias enviadas
                      </div>
                    </div>

                    <div className="rounded-lg bg-blue-500/10 border border-blue-500/20 p-3">
                      <h3 className="text-xs font-bold text-blue-300 mb-2">📋 Requisitos</h3>
                      <ul className="text-xs text-muted-foreground space-y-1">
                        <li>• Conta Google (para Google Drive)</li>
                        <li>• Credenciais OAuth2 configuradas</li>
                        <li>• PostgreSQL client tools (pg_dump/psql)</li>
                      </ul>
                    </div>

                    <div className="rounded-lg bg-amber-500/10 border border-amber-500/20 p-3">
                      <h3 className="text-xs font-bold text-amber-300 mb-2">⚡ Como Funciona</h3>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        Com o worker habilitado, o SDR verifica a fila a cada minuto enquanto o servidor está em execução.
                        O backup exporta o banco configurado, valida o pacote e confere tamanho e checksum após o envio.
                        A retenção pode excluir permanentemente cópias antigas do sistema depois de uma nova cópia confirmada.
                        Diagnósticos não criam backups; restauração sobre o banco atual está bloqueada.
                      </p>
                    </div>
                  </CardContent>
                </Card>
              </div>
            )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}


// =====================================================================
// LeadIntelligenceSettings — picker de modelo Gemini pra análise de leads.
// Lista carregada real-time da Google API (mesma fonte de /api/ai-models).
// =====================================================================
function LeadIntelligenceSettings() {
  const [model, setModel] = useState<string>("");  // sobrescrito pelo fetch real-time
  const [models, setModels] = useState<Array<{ id: string; rawId?: string; name: string; description?: string; provider?: "gemini" | "openrouter" | "gateway" }>>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(true);

  useEffect(() => {
    let alive = true;
    fetch("/api/settings/lead-intelligence")
      .then(r => r.json())
      .then(d => {
        if (!alive) return;
        if (d.success) {
          setModel(d.model);
          setModels(d.models || []);
        } else {
          setError(d.error || "Falha ao carregar modelos");
        }
      })
      .catch(e => alive && setError(String(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, []);

  const save = async (newModel: string) => {
    setSaving(true);
    setError(null);
    try {
      const r = await fetch("/api/settings/lead-intelligence", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: newModel }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error);
      setModel(newModel);
      setSavedAt(Date.now());
      setTimeout(() => setSavedAt(null), 3000);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="border-cyan-500/20 bg-gradient-to-br from-cyan-500/5 to-purple-500/5 overflow-hidden transition-all duration-300">
      <button type="button" data-slot="card-header" aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <div className="flex flex-col gap-1.5">
          <CardTitle className="text-sm font-black uppercase tracking-widest flex items-center gap-2">
            <Bot className="w-4 h-4 text-cyan-400" /> Lead Intelligence — Modelo de IA
          </CardTitle>
          <p className="text-xs text-muted-foreground font-medium">
            {model ? `Modelo ativo: ${model}` : "Nenhum modelo selecionado"}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {model ? (
            <span className="text-xs bg-cyan-500/10 text-cyan-400 border border-cyan-500/20 px-2 py-0.5 rounded-full font-black uppercase">
              Ativo
            </span>
          ) : (
            <span className="text-xs bg-yellow-500/10 text-yellow-400 border border-yellow-500/20 px-2 py-0.5 rounded-full font-black uppercase">
              Pendente
            </span>
          )}
          <ChevronDown className={cn("w-4 h-4 text-muted-foreground transition-transform duration-300", !open && "-rotate-90")} />
        </div>
      </button>
      {open && (
        <CardContent className="space-y-3 p-5 border-t border-cyan-500/10 animate-in fade-in duration-200">
          <p className="text-[13px] text-muted-foreground leading-relaxed">
            Modelo Gemini usado pra analisar cada lead (lê site, busca web, gera briefing estratégico). O briefing é injetado automaticamente em <strong>disparo</strong>, <strong>follow-up</strong> e <strong>agente principal</strong>.
          </p>
          {loading ? (
            <p className="text-[13px] text-muted-foreground flex items-center gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Carregando modelos disponíveis...
            </p>
          ) : models.length === 0 ? (
            <p className="text-[13px] text-amber-300">
              ⚠ Nenhum modelo retornado. Salve sua API Key Gemini no card &quot;Organizador IA&quot; acima primeiro.
            </p>
          ) : (
            <>
              <label htmlFor="lead-intelligence-model" className="text-xs uppercase font-bold tracking-widest text-muted-foreground">Modelo ativo de Lead Intelligence</label>
              <select
                id="lead-intelligence-model"
                value={model}
                onChange={e => save(e.target.value)}
                disabled={saving}
                className="w-full bg-black/40 border border-white/10 rounded-md px-3 h-10 text-sm text-white focus:outline-none focus:border-cyan-500/50"
              >
                <ModelOptions models={models as any} />
              </select>
              <div className="flex items-center justify-between text-xs">
                <p className="text-muted-foreground">
                  {models.length} modelos disponíveis (Gemini + OpenRouter + Gateway/Assinatura).
                </p>
                {savedAt && (
                  <span className="text-emerald-400 font-bold animate-in fade-in">✓ Salvo</span>
                )}
                {saving && <Loader2 className="w-3 h-3 animate-spin" />}
              </div>
            </>
          )}
          {error && <p className="text-xs text-red-300">{error}</p>}

          <div className="text-xs text-cyan-100/70 leading-relaxed space-y-1 pt-2 border-t border-white/5">
            <p className="font-bold text-cyan-300/90">Recomendações por uso:</p>
            <ul className="space-y-0.5">
              <li>• <strong>gemini-2.5-flash</strong>: padrão recomendado. Custo baixo, qualidade alta. ~R$ 0,002/cliente.</li>
              <li>• <strong>gemini-2.5-flash-lite</strong>: mais barato (~50% menos), qualidade ligeiramente menor.</li>
              <li>• <strong>gemini-2.5-pro</strong>: máxima qualidade pra análise estratégica. ~10x mais caro. Use quando o cliente vale o investimento (B2B contratual de alto ticket).</li>
            </ul>
          </div>
        </CardContent>
      )}
    </Card>
  );
}

// =====================================================================
// EmbeddingModelSettings — modelo de EMBEDDINGS do RAG (base de conhecimento).
// Gemini OU OpenRouter, em tempo real. Sempre 768 dimensões (forçado).
// Trocar o modelo exige RE-INDEXAR a base.
// =====================================================================
function EmbeddingModelSettings() {
  const [model, setModel] = useState<string>("");
  const [models, setModels] = useState<Array<{ id: string; rawId?: string; name: string; provider?: "gemini" | "openrouter" }>>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reindexing, setReindexing] = useState(false);
  const [reindexResult, setReindexResult] = useState<null | { ok: boolean; msg: string }>(null);
  const [open, setOpen] = useState(true);

  useEffect(() => {
    let alive = true;
    Promise.all([
      fetch("/api/settings/embedding-model").then(r => r.json()).catch(() => null),
      fetch("/api/ai-models/embeddings").then(r => r.json()).catch(() => null),
    ]).then(([cur, list]) => {
      if (!alive) return;
      if (cur?.success) setModel(cur.model || "");
      if (list?.success) setModels(list.models || []);
      else if (list?.error) setError(list.error);
    }).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, []);

  const save = async (newModel: string) => {
    setSaving(true); setError(null);
    try {
      const r = await fetch("/api/settings/embedding-model", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: newModel }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error);
      setModel(newModel);
      setSavedAt(Date.now());
      setTimeout(() => setSavedAt(null), 3000);
    } catch (e: any) { setError(e?.message || String(e)); }
    finally { setSaving(false); }
  };

  const reindex = async () => {
    const confirmed = await confirmAction({
      title: "Re-indexar base de conhecimento",
      description: "Re-indexar TODA a base de conhecimento com o modelo de embeddings atual? Pode levar alguns minutos.",
      confirmLabel: "Re-indexar",
    });
    if (!confirmed) return;
    setReindexing(true); setReindexResult(null);
    try {
      const r = await fetch("/api/agent/reindex-kb", { method: "POST" });
      const d = await r.json();
      if (!d.success) throw new Error(d.error);
      setReindexResult({ ok: true, msg: `${d.reindexed}/${d.total} documentos re-indexados (${d.chunks} trechos)${d.failed ? ` · ${d.failed} falharam` : ""}.` });
    } catch (e: any) {
      setReindexResult({ ok: false, msg: e?.message || String(e) });
    } finally { setReindexing(false); }
  };

  return (
    <Card className="border-purple-500/20 overflow-hidden transition-all duration-300">
      <button type="button" data-slot="card-header" aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <div className="flex flex-col gap-1.5">
          <CardTitle className="text-sm font-black uppercase tracking-widest flex items-center gap-2">
            <Database className="w-4 h-4 text-purple-400" /> Modelo de Embeddings (Base de Conhecimento)
          </CardTitle>
          <p className="text-xs text-muted-foreground font-medium">
            {model ? `Modelo ativo: ${model}` : "Nenhum modelo de embeddings selecionado"}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {model ? (
            <span className="text-xs bg-purple-500/10 text-purple-400 border border-purple-500/20 px-2 py-0.5 rounded-full font-black uppercase">
              Ativo
            </span>
          ) : (
            <span className="text-xs bg-yellow-500/10 text-yellow-400 border border-yellow-500/20 px-2 py-0.5 rounded-full font-black uppercase">
              Pendente
            </span>
          )}
          <ChevronDown className={cn("w-4 h-4 text-muted-foreground transition-transform duration-300", !open && "-rotate-90")} />
        </div>
      </button>
      {open && (
        <CardContent className="space-y-3 p-5 border-t border-purple-500/10 animate-in fade-in duration-200">
          <p className="text-[13px] text-muted-foreground leading-relaxed">
            Modelo que transforma a base de conhecimento em vetores pra busca semântica do agente (RAG).
            Pode ser Gemini OU OpenRouter — sempre em 768 dimensões. Listado em tempo real.
          </p>
          {loading ? (
            <p className="text-[13px] text-muted-foreground flex items-center gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Carregando modelos de embedding...
            </p>
          ) : models.length === 0 ? (
            <p className="text-[13px] text-amber-300">
              ⚠ Nenhum modelo de embedding retornado. Configure a API Key do Gemini e/ou OpenRouter acima.
            </p>
          ) : (
            <>
              <label htmlFor="embedding-model" className="text-xs uppercase font-bold tracking-widest text-muted-foreground">Modelo ativo de embeddings</label>
              <select
                id="embedding-model"
                value={model}
                onChange={e => save(e.target.value)}
                disabled={saving}
                className="w-full bg-black/40 border border-white/10 rounded-md px-3 h-10 text-sm text-white focus:outline-none focus:border-purple-500/50"
              >
                {model && !models.some(m => m.id === model) && (
                  <option value={model} className="bg-neutral-900">{model} (salvo)</option>
                )}
                {(["gemini", "openrouter"] as const)
                  .filter(p => models.some(m => (m.provider || "gemini") === p))
                  .map(p => (
                    <optgroup key={p} label={p === "openrouter" ? "OpenRouter" : "Google Gemini"} className="bg-neutral-900">
                      {models.filter(m => (m.provider || "gemini") === p).map(m => (
                        <option key={m.id} value={m.id} className="bg-neutral-900">{(m.rawId || m.id)} — {m.name}</option>
                      ))}
                    </optgroup>
                  ))}
              </select>
              <div className="flex items-center justify-between text-xs">
                <p className="text-muted-foreground">{models.length} modelos de embedding disponíveis.</p>
                {savedAt && <span className="text-emerald-400 font-bold">✓ Salvo</span>}
                {saving && <Loader2 className="w-3 h-3 animate-spin" />}
              </div>
            </>
          )}
          {error && <p className="text-xs text-red-300">{error}</p>}

          <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-3 space-y-2">
            <p className="text-xs text-amber-200 leading-relaxed">
              <strong>⚠ Importante:</strong> ao TROCAR o modelo de embeddings, a base já indexada fica incompatível
              (vetores de modelos diferentes não se comparam). Clique em <strong>Re-indexar</strong> pra recalcular tudo
              com o novo modelo — senão a busca na base perde qualidade.
            </p>
            <div className="flex items-center gap-2">
              <Button
                onClick={reindex}
                disabled={reindexing}
                className="bg-purple-500/20 text-purple-100 border border-purple-500/40 hover:bg-purple-500/30 font-bold text-[13px] uppercase tracking-widest gap-2 h-8"
              >
                {reindexing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                Re-indexar base agora
              </Button>
              {reindexResult && (
                <span className={cn("text-xs", reindexResult.ok ? "text-emerald-400" : "text-red-300")}>
                  {reindexResult.ok ? "✓ " : "✗ "}{reindexResult.msg}
                </span>
              )}
            </div>
          </div>
        </CardContent>
      )}
    </Card>
  );
}
