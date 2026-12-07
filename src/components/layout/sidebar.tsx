"use client";

import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import {
  LayoutDashboard,
  Users,
  MessageSquare,
  MapPin,
  Bot,
  ChevronLeft,
  Smartphone,
  Zap,
  Repeat,
  Settings2,
  Coins,
  MoreHorizontal,
  X,
  Cpu,
  BookOpen,
  ShieldAlert,
  UserCheck,
  UserCircle,
  LogOut,
  CalendarDays,
  Globe,
  LayoutTemplate,
  Flame,
} from "lucide-react";
import { useState, useEffect } from "react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { BRAND } from "@/lib/brand";
import { isFeatureEnabledForSession } from "@/lib/saas-policy";
import { useClientSession, type SessionInfo } from "@/lib/use-session";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import type { LucideIcon } from "lucide-react";
import styles from "./sidebar.module.css";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

// Cada item pode declarar `feature` (chave em client.features) e/ou `adminOnly`.
// Itens sem `feature` nem `adminOnly` (ex.: Minha Conta) ficam visíveis para todo usuário autenticado.
type NavItem = {
  href: string;
  label: string;
  sublabel?: string;
  icon: LucideIcon;
  feature?: string;
  adminOnly?: boolean;
};

// Itens admin-only — aparecem no topo do menu, com destaque visual.
const adminItems: NavItem[] = [
  { href: "/admin/clientes", label: "Clientes", icon: UserCheck, adminOnly: true },
];

// Itens principais do painel — filtrados por adminOnly e features da conta.
const navItems: NavItem[] = [
  { href: "/", label: "Dashboard", icon: LayoutDashboard, feature: "dashboard" },
  { href: "/leads", label: "Clientes (CRM)", icon: Users, feature: "leads" },
  { href: "/chat", label: "Chat", icon: MessageSquare, feature: "chat" },
  { href: "/calendario", label: "Calendário", icon: CalendarDays, feature: "calendario" },
  { href: "/agente", label: "Agente IA", icon: Bot, feature: "agente" },
  { href: "/automacao", label: "Automação", icon: Cpu, feature: "automacao" },
  { href: "/disparo", label: "Disparo em Massa", icon: Zap, feature: "disparo" },
  { href: "/prospeccao-sites", label: "Prospecção Sites", icon: Globe, feature: "prospeccao_sites", adminOnly: true },
  { href: "/sites", label: "Sites IA", icon: LayoutTemplate, feature: "sites", adminOnly: true },
  { href: "/follow-up", label: "Follow-up", icon: Repeat, feature: "followup" },
  { href: "/captador", label: "Captador Maps", icon: MapPin, feature: "captador" },
  { href: "/whatsapp", label: "Conexões", sublabel: "WhatsApp · Instagram", icon: Smartphone, feature: "whatsapp" },
  { href: "/aquecer-chips", label: "Aquecer Chips", icon: Flame, feature: "aquecer_chips", adminOnly: true },
  { href: "/tokens", label: "Tokens IA", icon: Coins, feature: "tokens" },
  { href: "/organizador", label: "Organizador IA", icon: BookOpen, feature: "organizador" },
  { href: "/conta", label: "Minha Conta", icon: UserCircle },
  { href: "/configuracoes", label: "Configurações", icon: Settings2, feature: "configuracoes", adminOnly: true },
];

// Primary tabs shown in bottom nav bar on mobile (filtered by session permissions)
const bottomNavItems: NavItem[] = [
  { href: "/", label: "Home", icon: LayoutDashboard, feature: "dashboard" },
  { href: "/chat", label: "Chat", icon: MessageSquare, feature: "chat" },
  { href: "/leads", label: "Clientes", icon: Users, feature: "leads" },
  { href: "/agente", label: "Agente", icon: Bot, feature: "agente" },
];

function isPublicStandalonePath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return pathname === "/login" || pathname.startsWith("/proposta/");
}

function isNavItemActive(pathname: string | null | undefined, href: string): boolean {
  if (!pathname) return false;
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(href + "/");
}

function useSidebarSession(): SessionInfo | null {
  const pathname = usePathname();
  const { session, loading } = useClientSession();

  useEffect(() => {
    if (!loading && session && !session.authenticated && !isPublicStandalonePath(pathname)) {
      window.location.href = "/login";
    }
  }, [loading, session, pathname]);

  return session;
}

// Filtra items baseado em sessão. Admin (não-impersonando) vê tudo.
function filterNav(items: NavItem[], session: SessionInfo | null) {
  if (!session?.authenticated) return [];
  const isAdmin = !!session.isAdmin && !session.impersonating;
  return items.filter((item) => {
    if (item.adminOnly) return isAdmin;
    if (isAdmin) return true;
    if (!item.feature) return true;
    return isFeatureEnabledForSession(item.feature, session);
  });
}

async function stopImpersonateSession(): Promise<void> {
  try {
    const r = await fetch("/api/admin/stop-impersonate", { method: "POST" });
    const data = await r.json();
    if (data.redirectedToLogin) {
      window.location.href = "/login";
    } else {
      window.location.href = "/admin/clientes";
    }
  } catch {
    toast.error("Erro ao restaurar sessão.");
  }
}

async function logoutSession(): Promise<void> {
  try {
    await fetch("/api/auth/logout", { method: "POST" });
  } catch {}
  window.location.href = "/login";
}

function BrandMark({ size }: { size: number }) {
  if (BRAND.logoUrl) {
    return (
      <Image
        src={BRAND.logoUrl}
        alt={BRAND.name}
        width={size}
        height={size}
        className="object-contain"
        unoptimized
      />
    );
  }
  return <Bot className="w-5 h-5 text-primary" aria-hidden="true" />;
}

function SidebarContent({ collapsed, onToggle, onNavigate }: { collapsed: boolean; onToggle: () => void; onNavigate?: () => void }) {
  const pathname = usePathname();
  const session = useSidebarSession();
  const visibleNav = filterNav(navItems, session);
  const visibleAdmin = filterNav(adminItems, session);

  return (
    <div className={styles.content}>
      <div className={styles.brand}>
        <div className={styles.logo}>
          <BrandMark size={40} />
        </div>
        {!collapsed && (
          <div className={styles.brandName}>
            <span>{BRAND.name}</span>
            <p>Plataforma</p>
          </div>
        )}
        <Button
          variant="ghost"
          size="icon"
          className={styles.toggle}
          onClick={onToggle}
          aria-label={collapsed ? "Expandir menu" : "Recolher menu"}
          title={collapsed ? "Expandir menu" : "Recolher menu"}
          aria-expanded={!collapsed}
          aria-controls="desktop-navigation"
        >
          <ChevronLeft className={cn("w-4 h-4", collapsed && "rotate-180")} />
        </Button>
      </div>

      <nav id="desktop-navigation" aria-label="Navegação principal" className={styles.navigation}>
        {/* Bloco ADMIN — só aparece pra admin não-impersonando.
            Visual diferenciado (purple) pra distinguir da navegação do cliente. */}
        {visibleAdmin.length > 0 && (
          <div className={styles.adminSection}>
            {!collapsed && (
              <p className={styles.sectionLabel}>
                <ShieldAlert className="w-3 h-3" /> Administração
              </p>
            )}
            {visibleAdmin.map((item) => {
              const isActive = isNavItemActive(pathname, item.href);
              const ItemIcon = item.icon;
              const className = cn(styles.navLink, styles.adminLink, isActive && styles.active);
              const link = (
                <Link key={item.href} href={item.href} onClick={onNavigate} className={className} aria-label={item.label} aria-current={isActive ? "page" : undefined}>
                  <ItemIcon className="w-[18px] h-[18px] shrink-0" />
                  {!collapsed && <span>{item.label}</span>}
                </Link>
              );
              if (collapsed) {
                return (
                  <Tooltip key={item.href}>
                    <TooltipTrigger render={link} />
                    <TooltipContent side="right" className="font-medium">{item.label}</TooltipContent>
                  </Tooltip>
                );
              }
              return link;
            })}
          </div>
        )}

        {visibleNav.map((item) => {
          const isActive = isNavItemActive(pathname, item.href);
          const ItemIcon = item.icon;

          const linkContent = (
            <Link
              key={item.href}
              href={item.href}
              onClick={onNavigate}
              aria-label={item.label}
              aria-current={isActive ? "page" : undefined}
              className={cn(styles.navLink, isActive && styles.active)}
            >
              <ItemIcon className={cn("w-[18px] h-[18px] shrink-0", isActive && "text-primary")} />
              {!collapsed && (
                <span className="min-w-0 flex flex-col leading-tight">
                  <span className="truncate">{item.label}</span>
                  {item.sublabel && (
                    <span className="text-[10px] font-normal text-muted-foreground/80 truncate mt-0.5">
                      {item.sublabel}
                    </span>
                  )}
                </span>
              )}
            </Link>
          );

          if (collapsed) {
            return (
              <Tooltip key={item.href}>
                <TooltipTrigger render={linkContent} />
                <TooltipContent side="right" className="font-medium">
                  {item.sublabel ? `${item.label} (${item.sublabel})` : item.label}
                </TooltipContent>
              </Tooltip>
            );
          }

          return linkContent;
        })}
      </nav>

      {/* Footer */}
      <div className={styles.footer}>
        {/* Se impersonando: botão de voltar pra conta do admin */}
        {session?.impersonating && (
          <button
            onClick={stopImpersonateSession}
            aria-label="Voltar para Admin"
            title={collapsed ? "Voltar para Admin" : undefined}
            className={cn(styles.navLink, styles.adminLink)}
          >
            <LogOut className="w-5 h-5 shrink-0" />
            {!collapsed && <span>Voltar para Admin</span>}
          </button>
        )}

        {/* Deslogar real — volta pra tela de login */}
        <button
          onClick={logoutSession}
          aria-label="Deslogar"
          title={collapsed ? "Deslogar" : undefined}
          className={cn(styles.navLink, styles.logout)}
        >
          <LogOut className="w-5 h-5 shrink-0" />
          {!collapsed && <span>Deslogar</span>}
        </button>

        <div className={styles.systemStatus} title="Sistema Online">
          <div className={styles.statusDot} />
          <span className={collapsed ? "sr-only" : undefined}>Sistema Online</span>
        </div>
      </div>
    </div>
  );
}

function MobileBottomNav() {
  const pathname = usePathname();
  const [moreOpen, setMoreOpen] = useState(false);
  const session = useSidebarSession();
  const visibleBottomNav = filterNav(bottomNavItems, session);
  const visibleNav = filterNav(navItems, session);
  const visibleAdmin = filterNav(adminItems, session);
  // No "Mais" do mobile, admin items vêm no topo seguidos da nav normal.
  const allMobileItems = [...visibleAdmin, ...visibleNav];

  // Close "more" sheet when navigating (a mudança vem de fora — rota nova)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMoreOpen(false);
  }, [pathname]);

  return (
    <>
      {/* Bottom Navigation Bar */}
      <nav
        aria-label="Navegação mobile"
        className={cn(
          "lg:hidden fixed bottom-0 left-0 right-0 z-50",
          styles.bottomNav,
          "flex items-stretch justify-around",
          "h-[calc(4rem+env(safe-area-inset-bottom,0px))]",
          "pb-[env(safe-area-inset-bottom,0px)]",
          "mobile-bottom-nav"
        )}
      >
        {visibleBottomNav.map((item) => {
          const isActive = isNavItemActive(pathname, item.href);
          const ItemIcon = item.icon;
          return (
            <Link
              key={item.href}
              href={item.href}
              className={cn(
                "flex flex-col items-center justify-center flex-1 gap-0.5 pt-1.5 transition-colors",
                "active:bg-white/5",
                isActive ? "text-primary" : "text-muted-foreground"
              )}
            >
              <ItemIcon className={cn("w-5 h-5", isActive && "text-primary")} />
              <span className={cn(
                "text-[10px] font-bold",
                isActive ? "text-primary" : "text-muted-foreground"
              )}>
                {item.label}
              </span>
              {isActive && (
                <div className="w-5 h-0.5 rounded-full bg-primary mt-0.5" />
              )}
            </Link>
          );
        })}

        {/* More button */}
        <button
          onClick={() => setMoreOpen(true)}
          className={cn(
            "flex flex-col items-center justify-center flex-1 gap-0.5 pt-1.5 transition-colors",
            "active:bg-white/5",
            "text-muted-foreground"
          )}
        >
          <MoreHorizontal className="w-5 h-5" />
          <span className="text-[10px] font-bold">Mais</span>
        </button>
      </nav>

      {/* "More" Sheet — shows all remaining navigation items */}
      <Sheet open={moreOpen} onOpenChange={setMoreOpen}>
        <SheetContent side="bottom" showCloseButton={false} className={cn(styles.mobileSheet, "rounded-t-2xl p-0 max-h-[70vh] gap-0")}>
          <div className="p-4 pb-2 flex items-center justify-between border-b border-white/5">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-primary/20 flex items-center justify-center shrink-0">
                <BrandMark size={32} />
              </div>
              <SheetTitle className="text-sm font-semibold text-white">Menu completo</SheetTitle>
            </div>
            <button
              onClick={() => setMoreOpen(false)}
              aria-label="Fechar menu"
              className="w-10 h-10 rounded-lg bg-white/5 flex items-center justify-center"
            >
              <X className="w-4 h-4 text-muted-foreground" />
            </button>
          </div>

          {/* Drag indicator */}
          <div className="flex justify-center py-2">
            <div className="w-10 h-1 rounded-full bg-white/20" />
          </div>

          <nav className="px-3 pb-6 space-y-1 overflow-y-auto">
            {allMobileItems.map((item) => {
              const isActive = isNavItemActive(pathname, item.href);
              const ItemIcon = item.icon;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setMoreOpen(false)}
                  className={cn(
                    "flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-medium transition-all",
                    "min-h-[48px] active:bg-white/5",
                    isActive
                      ? "bg-primary/15 text-primary"
                      : "text-muted-foreground"
                  )}
                >
                  <div className={cn(
                    "w-9 h-9 rounded-lg flex items-center justify-center shrink-0",
                    isActive ? "bg-primary/20" : "bg-white/5"
                  )}>
                    <ItemIcon className={cn("w-4 h-4", isActive ? "text-primary" : "text-muted-foreground")} />
                  </div>
                  <span className="min-w-0 flex flex-col leading-tight">
                    <span className={cn(isActive && "text-primary font-bold")}>{item.label}</span>
                    {item.sublabel && (
                      <span className="text-[11px] font-normal text-muted-foreground/80">
                        {item.sublabel}
                      </span>
                    )}
                  </span>
                  {isActive && <div className="ml-auto w-2 h-2 rounded-full bg-primary" />}
                </Link>
              );
            })}

            {session?.impersonating && (
              <button
                onClick={stopImpersonateSession}
                className="w-full flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-medium transition-all min-h-[48px] active:bg-white/5 text-amber-300 mt-3"
              >
                <div className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 bg-amber-500/15">
                  <LogOut className="w-4 h-4 text-amber-300" />
                </div>
                <span>Voltar para Admin</span>
              </button>
            )}

            <button
              onClick={logoutSession}
              className="w-full flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-medium transition-all min-h-[48px] active:bg-white/5 text-red-400/80 mt-2"
            >
              <div className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0 bg-red-500/10">
                <LogOut className="w-4 h-4 text-red-400" />
              </div>
              <span>Sair do sistema</span>
            </button>
          </nav>

          {/* Safe area padding */}
          <div style={{ height: "var(--safe-bottom)" }} />
        </SheetContent>
      </Sheet>
    </>
  );
}

export function Sidebar() {
  const [collapsed, setCollapsed] = useState(false);
  const pathname = usePathname();

  if (isPublicStandalonePath(pathname)) {
    return null;
  }

  return (
    <>
      {/* Desktop Sidebar */}
      <aside
        className={styles.sidebar}
        data-collapsed={collapsed}
      >
        <SidebarContent collapsed={collapsed} onToggle={() => setCollapsed(value => !value)} />
      </aside>

      {/* Mobile Bottom Navigation Bar */}
      <MobileBottomNav />
    </>
  );
}
