"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { LayoutTemplate, ShieldAlert } from "lucide-react";
import { Toaster } from "sonner";
import { useClientSession } from "@/lib/use-session";
import styles from "./sites.module.css";

export default function SitesLayout({ children }: { children: React.ReactNode }): React.JSX.Element {
  const pathname = usePathname();
  const { session, loading } = useClientSession();
  const allowed = Boolean(session?.authenticated && session.isAdmin && !session.impersonating);

  return <div className={`${styles.surface} flex h-full min-h-0 flex-col pb-[calc(4rem+env(safe-area-inset-bottom,0px))] lg:pb-0`}>
    <header className={styles.shellHeader}>
      <Link href="/sites" className={styles.brand}><LayoutTemplate aria-hidden="true" />Sites IA</Link>
      {allowed && (
        <nav aria-label="Sites IA" className={styles.nav}>
          <Link aria-current={pathname === "/sites" ? "page" : undefined} href="/sites">Meus sites</Link>
          <Link aria-current={pathname === "/sites/skills" ? "page" : undefined} href="/sites/skills">Diretrizes de IA</Link>
          <Link aria-current={pathname === "/sites/settings" ? "page" : undefined} href="/sites/settings">Configurações</Link>
        </nav>
      )}
    </header>
    <div className="min-h-0 flex-1 overflow-auto">
      {loading ? (
        <p role="status" className="p-6 text-sm text-muted-foreground">Confirmando acesso administrativo...</p>
      ) : !allowed ? (
        <div role="alert" className="mx-auto mt-12 max-w-md rounded-xl border border-border bg-card p-6 text-center">
          <ShieldAlert className="mx-auto mb-3 size-8 text-amber-500" aria-hidden="true" />
          <h1 className="text-base font-semibold">Acesso restrito a administradores</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {session?.impersonating
              ? "Saia do modo de personificação para acessar o Site Studio."
              : "O Site Studio está disponível apenas para contas administrativas."}
          </p>
        </div>
      ) : children}
    </div>
    <Toaster richColors position="top-center" theme="dark" closeButton toastOptions={{ closeButtonAriaLabel: "Fechar aviso" }} />
  </div>;
}
