"use client";

import { useEffect, useState, type FormEvent, type JSX } from "react";
import { Header } from "@/components/layout/header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { AlertCircle, CheckCircle2, Eye, EyeOff, KeyRound, Loader2, Shield, User } from "lucide-react";
import type { TenantUsageSummary } from "@/lib/saas-limits";

interface AccountSessionResponse {
  authenticated: boolean;
  clientId?: string;
  actorId?: string;
  name?: string;
  email?: string;
  isAdmin?: boolean;
  impersonating?: boolean;
  features?: Record<string, boolean>;
  defaultAiModel?: string | null;
  usageSummary?: TenantUsageSummary;
}

const PLAN_LABELS: Record<string, string> = {
  starter: "Starter",
  pro: "Pro",
  enterprise: "Enterprise",
  custom: "Personalizado",
  unlimited: "Ilimitado",
};

export default function ContaPage(): JSX.Element {
  const [session, setSession] = useState<AccountSessionResponse | null>(null);
  const [loadingSession, setLoadingSession] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPasswords, setShowPasswords] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/auth/session?summary=1", { cache: "no-store" })
      .then(async (res) => {
        const data = (await res.json()) as AccountSessionResponse;
        if (!active) return;
        if (!res.ok || !data?.authenticated) {
          setLoadError("Não foi possível carregar os dados da sua conta.");
          return;
        }
        setSession(data);
      })
      .catch(() => {
        if (active) setLoadError("Falha de conexão ao carregar os dados da conta.");
      })
      .finally(() => {
        if (active) setLoadingSession(false);
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleChangePassword(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);

    if (!currentPassword || !newPassword || !confirmPassword) {
      setFormError("Preencha todos os campos de senha.");
      return;
    }
    if (newPassword.length < 8) {
      setFormError("A nova senha precisa ter no mínimo 8 caracteres.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setFormError("A confirmação da nova senha não confere.");
      return;
    }

    setSaving(true);
    try {
      const res = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        setFormError(data.error || "Não foi possível alterar a senha.");
        return;
      }
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setFormSuccess("Senha atualizada com sucesso. Outras sessões anteriores foram encerradas.");
    } catch {
      setFormError("Erro de rede ao tentar atualizar a senha.");
    } finally {
      setSaving(false);
    }
  }

  const summary = session?.usageSummary;
  const planName = summary ? PLAN_LABELS[summary.plan] || summary.plan : "—";
  const isRealAdmin = Boolean(session?.isAdmin && !session?.impersonating);

  return (
    <div className="flex flex-col h-full overflow-hidden bg-background">
      <Header />
      <div className="flex-1 overflow-y-auto p-4 md:p-6">
        <div className="max-w-4xl mx-auto space-y-6">
          <div className="flex flex-col gap-1">
            <h1 className="text-2xl font-bold tracking-tight text-foreground">Minha Conta</h1>
            <p className="text-sm text-muted-foreground">
              Consulte os detalhes do seu workspace, limites do plano e gerencie a segurança da sua senha.
            </p>
          </div>

          {loadError && (
            <div role="alert" className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{loadError}</span>
            </div>
          )}

          {loadingSession ? (
            <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground py-8">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Carregando informações da conta…</span>
            </div>
          ) : session ? (
            <div className="grid gap-6 md:grid-cols-2">
              <Card className="border-white/10 bg-card/80">
                <CardHeader>
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle className="flex items-center gap-2 text-base">
                      <User className="h-4 w-4 text-emerald-400" />
                      Workspace e Acesso
                    </CardTitle>
                    <Badge variant={isRealAdmin ? "default" : "secondary"}>
                      {session.impersonating
                        ? "Modo Apresentação"
                        : isRealAdmin
                          ? "Administrador"
                          : "Cliente"}
                    </Badge>
                  </div>
                  <CardDescription>Identificação da conta autenticada.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4 text-sm">
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground">Nome</p>
                    <p className="font-medium text-foreground">{session.name || "—"}</p>
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground">E-mail / Usuário</p>
                    <p className="font-mono text-xs text-foreground">{session.email || "—"}</p>
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground">ID do Workspace</p>
                    <p className="font-mono text-xs text-muted-foreground break-all">{session.clientId || "—"}</p>
                  </div>
                  <Separator className="bg-white/10" />
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs text-muted-foreground">Plano atual</span>
                      <span className="font-semibold text-emerald-300">{isRealAdmin ? "Ilimitado (Admin)" : planName}</span>
                    </div>
                    {summary && (
                      <>
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-muted-foreground">Tokens no mês</span>
                          <span className="font-mono">
                            {summary.usage.tokens.toLocaleString("pt-BR")}
                            {summary.limits.monthly_token_limit
                              ? ` / ${summary.limits.monthly_token_limit.toLocaleString("pt-BR")}`
                              : " (ilimitado)"}
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-muted-foreground">Agentes de IA</span>
                          <span className="font-mono">
                            {summary.resources.agents}
                            {summary.limits.max_agents ? ` / ${summary.limits.max_agents}` : " (ilimitado)"}
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-muted-foreground">Conexões WhatsApp</span>
                          <span className="font-mono">
                            {summary.resources.instances}
                            {summary.limits.max_instances ? ` / ${summary.limits.max_instances}` : " (ilimitado)"}
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-muted-foreground">Documentos na Base</span>
                          <span className="font-mono">
                            {summary.resources.kbDocs}
                            {summary.limits.max_kb_docs ? ` / ${summary.limits.max_kb_docs}` : " (ilimitado)"}
                          </span>
                        </div>
                      </>
                    )}
                  </div>
                </CardContent>
              </Card>

              <Card className="border-white/10 bg-card/80">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <KeyRound className="h-4 w-4 text-emerald-400" />
                    Trocar Senha
                  </CardTitle>
                  <CardDescription>
                    Atualize sua senha de acesso. Sua sessão atual permanece conectada e outros dispositivos são desconectados.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {session.impersonating ? (
                    <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                      <Shield className="h-4 w-4 shrink-0 mt-0.5" />
                      <span>Saia do modo apresentação antes de alterar a senha da sua conta de administrador.</span>
                    </div>
                  ) : (
                    <form onSubmit={handleChangePassword} className="space-y-4">
                      <div className="space-y-1.5">
                        <Label htmlFor="current-password">Senha atual</Label>
                        <Input
                          id="current-password"
                          type={showPasswords ? "text" : "password"}
                          autoComplete="current-password"
                          value={currentPassword}
                          onChange={(e) => setCurrentPassword(e.target.value)}
                          placeholder="Digite sua senha atual"
                          disabled={saving}
                          required
                        />
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor="new-password">Nova senha</Label>
                        <Input
                          id="new-password"
                          type={showPasswords ? "text" : "password"}
                          autoComplete="new-password"
                          value={newPassword}
                          onChange={(e) => setNewPassword(e.target.value)}
                          placeholder="Mínimo de 8 caracteres"
                          minLength={8}
                          disabled={saving}
                          required
                        />
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor="confirm-password">Confirmar nova senha</Label>
                        <Input
                          id="confirm-password"
                          type={showPasswords ? "text" : "password"}
                          autoComplete="new-password"
                          value={confirmPassword}
                          onChange={(e) => setConfirmPassword(e.target.value)}
                          placeholder="Repita a nova senha"
                          minLength={8}
                          disabled={saving}
                          required
                        />
                      </div>

                      <div className="flex items-center justify-between">
                        <button
                          type="button"
                          onClick={() => setShowPasswords((v) => !v)}
                          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                        >
                          {showPasswords ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          {showPasswords ? "Ocultar senhas" : "Mostrar senhas"}
                        </button>
                      </div>

                      {formError && (
                        <div role="alert" className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                          <AlertCircle className="h-4 w-4 shrink-0" />
                          <span>{formError}</span>
                        </div>
                      )}

                      {formSuccess && (
                        <div role="status" className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                          <CheckCircle2 className="h-4 w-4 shrink-0" />
                          <span>{formSuccess}</span>
                        </div>
                      )}

                      <Button type="submit" disabled={saving} className="w-full">
                        {saving ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin mr-2" />
                            Salvando nova senha…
                          </>
                        ) : (
                          "Alterar senha"
                        )}
                      </Button>
                    </form>
                  )}
                </CardContent>
              </Card>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
