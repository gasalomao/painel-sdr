"use client";

import { Suspense } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { LayoutTemplate, ShieldAlert } from "lucide-react";
import { useClientSession } from "@/lib/use-session";
import styles from "./sites.module.css";

function SitesNavLinks(): React.JSX.Element {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const isGenerateTab = pathname === "/sites" && searchParams.get("tab") === "gerar";
  const isPreviewsTab = pathname === "/sites" && !isGenerateTab;
  const isSettingsTab = pathname?.startsWith("/sites/settings") ?? false;

  return (
    <nav aria-label="Navegação Sites IA" className={styles.nav}>
      <Link
        href="/sites"
        className={styles.navLink}
        aria-current={isPreviewsTab ? "page" : undefined}
      >
        Prévias
      </Link>
      <Link
        href="/sites?tab=gerar"
        className={styles.navLink}
        aria-current={isGenerateTab ? "page" : undefined}
      >
        Gerar / Testar
      </Link>
      <Link
        href="/sites/settings"
        className={styles.navLink}
        aria-current={isSettingsTab ? "page" : undefined}
      >
        Configurações
      </Link>
    </nav>
  );
}

function SitesNavFallback(): React.JSX.Element {
  return (
    <nav aria-label="Navegação Sites IA" className={styles.nav}>
      <Link href="/sites" className={styles.navLink}>
        Prévias
      </Link>
      <Link href="/sites?tab=gerar" className={styles.navLink}>
        Gerar / Testar
      </Link>
      <Link href="/sites/settings" className={styles.navLink}>
        Configurações
      </Link>
    </nav>
  );
}

export default function SitesLayout({ children }: { children: React.ReactNode }): React.JSX.Element {
  const { session, loading } = useClientSession();
  const allowed = Boolean(session?.authenticated && session.isAdmin && !session.impersonating);

  return (
    <div className={`${styles.surface} flex h-full min-h-0 flex-col`}>
      <header className={styles.shellHeader}>
        <Link href="/sites" className={styles.brand}>
          <LayoutTemplate aria-hidden="true" />
          <span>Sites IA</span>
        </Link>
        {allowed && (
          <Suspense fallback={<SitesNavFallback />}>
            <SitesNavLinks />
          </Suspense>
        )}
      </header>
      <div className={styles.shellScroll}>
        {loading ? (
          <div role="status" aria-label="Confirmando acesso administrativo" className={styles.page}>
            <div className={styles.skeletonBar} style={{ width: "220px", height: "20px" }} />
            <div className={styles.skeletonBar} style={{ width: "100%", height: "54px" }} />
          </div>
        ) : !allowed ? (
          <div role="alert" className={styles.gateBox}>
            <ShieldAlert className="mx-auto size-8 text-[#fcd34d]" aria-hidden="true" />
            <h1>Acesso restrito a administradores</h1>
            <p>
              {session?.impersonating
                ? "Saia do modo de apresentação para abrir a Central de Sites IA."
                : "A Central de Sites IA está disponível apenas para contas administrativas."}
            </p>
          </div>
        ) : (
          children
        )}
      </div>
    </div>
  );
}
