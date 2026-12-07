"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  LayoutDashboard, Users, MessageSquare, MapPin, Smartphone, History,
  Bot, Zap, Cpu, LogOut, ArrowLeftRight, Loader2, Shield, ChevronDown,
  CalendarDays, Globe, Coins, Flame, UserCircle, Settings2, Repeat, LayoutTemplate, HardDrive,
} from "lucide-react";
import { toast } from "sonner";
import { NgrokQuickConnect } from "@/components/ngrok-quick-connect";
import { cn } from "@/lib/utils";
import { BRAND } from "@/lib/brand";
import { useClientSession } from "@/lib/use-session";

const pageTitles: Record<string, { title: string; description: string; icon: React.ElementType }> = {
  "/": { title: "Dashboard", description: "Visão geral da operação", icon: LayoutDashboard },
  "/leads": { title: "Gestão de Leads", description: "CRM completo", icon: Users },
  "/admin/clientes": { title: "Administração", description: "Contas e permissões", icon: Shield },
  "/admin/backup": { title: "Backup & Restauração", description: "Cópias de segurança e diagnóstico", icon: HardDrive },
  "/chat": { title: "Atendimento", description: "Chat em tempo real", icon: MessageSquare },
  "/agente": { title: "Agente IA", description: "Configuração de comportamento e conhecimento", icon: Bot },
  "/captador": { title: "Captador Maps", description: "Extração Google Maps", icon: MapPin },
  "/whatsapp": { title: "WhatsApp", description: "Conexão e gerenciamento", icon: Smartphone },
  "/aquecer-chips": { title: "Aquecer Chips", description: "Maturação automática de WhatsApp", icon: Flame },
  "/historico-ia": { title: "Histórico IA", description: "Logs e decisões da Inteligência Artificial", icon: History },
  "/disparo": { title: "Disparo em Massa", description: "Primeira mensagem automática com intervalo aleatório", icon: Zap },
  "/automacao": { title: "Automação", description: "Captação → disparo → follow-up no piloto automático", icon: Cpu },
  "/calendario": { title: "Calendário", description: "Agendamentos dos leads — sincronizado com Google Calendar", icon: CalendarDays },
  "/prospeccao-sites": { title: "Prospecção Sites", description: "Empresas sem site — disparo personalizado", icon: Globe },
  "/sites": { title: "Sites IA", description: "Criação e publicação de sites com IA", icon: LayoutTemplate },
  "/sites/settings": { title: "Configurações · Sites IA", description: "Domínios, provedores e variáveis do Site Studio", icon: Settings2 },
  "/sites/skills": { title: "Diretrizes de IA · Sites", description: "Regras e instruções para geração de sites", icon: Bot },
  "/follow-up": { title: "Follow-up", description: "Campanhas e sequências de retorno", icon: Repeat },
  "/follow-up-control": { title: "Follow-up do Agente", description: "Sequência automática vinculada ao agente IA", icon: Bot },
  "/tokens": { title: "Tokens IA", description: "Consumo e custos de inteligência artificial", icon: Coins },
  "/organizador": { title: "Organizador IA", description: "Organização automática dos leads", icon: Bot },
  "/conta": { title: "Minha Conta", description: "Dados da conta, plano e segurança", icon: UserCircle },
  "/configuracoes": { title: "Configurações", description: "Integrações e preferências do sistema", icon: Settings2 },
};

const siteSubroutePage = {
  title: "Editor de Site IA",
  description: "Prévia, edição e publicação do projeto",
  icon: LayoutTemplate,
};

function resolvePageTitle(pathname: string | null | undefined) {
  if (!pathname) return pageTitles["/"];
  if (pageTitles[pathname]) return pageTitles[pathname];
  if (pathname.startsWith("/sites/")) return siteSubroutePage;
  const prefixMatch = Object.keys(pageTitles)
    .filter((key) => key !== "/")
    .sort((a, b) => b.length - a.length)
    .find((key) => pathname.startsWith(key + "/"));
  return prefixMatch ? pageTitles[prefixMatch] : pageTitles["/"];
}

export function Header() {
  const pathname = usePathname();
  const page = resolvePageTitle(pathname);
  const Icon = page.icon;
  const { session } = useClientSession();
  const [menuOpen, setMenuOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  // Fecha menu ao clicar fora
  useEffect(() => {
    if (!menuOpen) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest("[data-user-menu]")) setMenuOpen(false);
    };
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [menuOpen]);

  const handleStopImpersonate = async () => {
    setStopping(true);
    try {
      const r = await fetch("/api/admin/stop-impersonate", { method: "POST" });
      const d = await r.json();
      if (d.ok) {
        // Hard navigation pra resetar TODO estado de cliente (sidebar, dados em cache, etc)
        window.location.href = "/admin/clientes";
      } else {
        toast.error("Erro: " + (d.error || "falha ao sair"));
        setStopping(false);
      }
    } catch (e: unknown) {
      toast.error("Erro: " + (e instanceof Error ? e.message : "falha ao sair"));
      setStopping(false);
    }
  };

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {}
    window.location.href = "/login";
  };

  const isImpersonating = !!session?.impersonating;
  const isStrictAdmin = !!session?.authenticated && !!session?.isAdmin && !isImpersonating;

  return (
    <header className="sticky top-0 z-40 border-b border-border glass px-3 py-2.5 md:px-6 md:py-4">
      <div className="flex items-center justify-between gap-2 md:gap-3">
        <div className="flex items-center gap-2 md:gap-3 min-w-0">
          <div className="w-8 h-8 md:w-9 md:h-9 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
            {BRAND.logoUrl ? (
              <Image src={BRAND.logoUrl} alt={BRAND.name} width={36} height={36} unoptimized className="object-contain lg:hidden" />
            ) : (
              <Icon className="w-[18px] h-[18px] text-primary lg:hidden" />
            )}
            <Icon className="hidden lg:block w-[18px] h-[18px] text-primary" />
          </div>
          <div className="min-w-0">
            <h1 className="text-sm md:text-base font-semibold text-foreground truncate">{page.title}</h1>
            <p className="text-[10px] md:text-xs text-muted-foreground truncate hidden sm:block">{page.description}</p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isStrictAdmin && <NgrokQuickConnect />}

          {/* User menu — avatar + nome + dropdown com Conta / Logout */}
          {session?.authenticated && (
            <div className="relative" data-user-menu>
              <button
                onClick={() => setMenuOpen(!menuOpen)}
                className={cn(
                  "flex items-center gap-2 px-2.5 py-1.5 rounded-lg border transition-colors",
                  "hover:bg-white/5 active:scale-[0.98]",
                  isImpersonating
                    ? "border-amber-500/40 bg-amber-500/10"
                    : session.isAdmin
                      ? "border-purple-500/30 bg-purple-500/10"
                      : "border-white/10 bg-white/5"
                )}
              >
                <div className={cn(
                  "w-6 h-6 rounded-md flex items-center justify-center text-[10px] font-black",
                  isStrictAdmin
                    ? "bg-purple-500/30 text-purple-200"
                    : isImpersonating
                      ? "bg-amber-500/30 text-amber-100"
                      : "bg-primary/20 text-primary"
                )}>
                  {isStrictAdmin ? <Shield className="w-3 h-3" /> : (session.name?.[0] || "?")}
                </div>
                <div className="hidden md:block text-left">
                  <p className="text-[11px] font-bold text-white leading-tight truncate max-w-[140px]">{session.name}</p>
                  <p className="text-[9px] text-muted-foreground leading-tight">
                    {isImpersonating ? "modo apresentação" : session.isAdmin ? "administrador" : "cliente"}
                  </p>
                </div>
                <ChevronDown className="w-3 h-3 text-muted-foreground" />
              </button>

              {menuOpen && (
                <div className="absolute right-0 top-full mt-2 w-56 rounded-xl border border-white/10 bg-neutral-950/95 backdrop-blur-xl shadow-2xl overflow-hidden">
                  <div className="px-3 py-2.5 border-b border-white/5">
                    <p className="text-xs font-bold text-white truncate">{session.name}</p>
                    <p className="text-[10px] text-muted-foreground truncate font-mono">{session.email}</p>
                  </div>
                  <Link
                    href="/conta"
                    onClick={() => setMenuOpen(false)}
                    className="w-full px-3 py-2 text-left text-xs font-medium text-white/90 hover:bg-white/5 flex items-center gap-2 border-b border-white/5"
                  >
                    <UserCircle className="w-3.5 h-3.5 text-primary" /> Minha Conta
                  </Link>
                  {isImpersonating && (
                    <button
                      onClick={() => { setMenuOpen(false); handleStopImpersonate(); }}
                      disabled={stopping}
                      className="w-full px-3 py-2 text-left text-xs font-medium text-amber-300 hover:bg-amber-500/10 flex items-center gap-2 border-b border-white/5"
                    >
                      {stopping ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ArrowLeftRight className="w-3.5 h-3.5" />}
                      Voltar pra conta admin
                    </button>
                  )}
                  <button
                    onClick={() => { setMenuOpen(false); handleLogout(); }}
                    disabled={loggingOut}
                    className="w-full px-3 py-2 text-left text-xs font-medium text-red-400 hover:bg-red-500/10 flex items-center gap-2"
                  >
                    {loggingOut ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <LogOut className="w-3.5 h-3.5" />}
                    Sair
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
