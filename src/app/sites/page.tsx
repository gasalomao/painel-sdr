"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import styles from "./sites.module.css";
import { PreviewsHub } from "@/components/sites/previews/previews-hub";
import { PreviewGeneratorPanel } from "@/components/sites/previews/preview-generator-panel";

function parsePositiveInt(raw: string | null): number | null {
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function SitesPageContent(): React.JSX.Element {
  const searchParams = useSearchParams();
  const tab = searchParams.get("tab");
  const leadId = parsePositiveInt(searchParams.get("leadId"));
  const inspectId = parsePositiveInt(searchParams.get("inspect"));

  if (tab === "gerar") {
    return <PreviewGeneratorPanel initialLeadId={leadId} />;
  }

  return <PreviewsHub initialInspectLeadId={inspectId ?? leadId} />;
}

function SitesPageFallback(): React.JSX.Element {
  return (
    <div role="status" aria-label="Carregando Central de Prévias" className={styles.page}>
      <div className={styles.skeletonBar} style={{ width: "260px", height: "24px" }} />
      <div className={styles.skeletonBar} style={{ width: "100%", height: "54px" }} />
      <div className={styles.skeletonBar} style={{ width: "100%", height: "280px" }} />
    </div>
  );
}

export default function SitesPage(): React.JSX.Element {
  return (
    <Suspense fallback={<SitesPageFallback />}>
      <SitesPageContent />
    </Suspense>
  );
}
