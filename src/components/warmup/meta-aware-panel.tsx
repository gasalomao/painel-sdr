"use client";

import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Wifi,
} from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  COHORT_UI,
  META_FSM_UI,
  hasChipDatacenterWarning,
  hasChipForeignProxyWarning,
  type ChipCohort,
  type InstanceItem,
  type PreflightChecklist,
} from "./types";

type PreflightBooleanKey = Exclude<keyof PreflightChecklist, "completedAt">;

interface PreflightItemSpec {
  key: PreflightBooleanKey;
  title: string;
  description: string;
  virginOnly?: boolean;
}

const PREFLIGHT_ITEMS: ReadonlyArray<PreflightItemSpec> = [
  {
    key: "cleanDevice",
    title: "Aparelho físico limpo (sem emulador, root ou clonador)",
    description:
      "Celular real com Play Integrity íntegro e sem histórico recente de banimento no IMEI.",
  },
  {
    key: "twoFactorEnabled",
    title: "Confirmação em duas etapas (2FA) ativa",
    description:
      "PIN de 6 dígitos configurado no WhatsApp para reforçar integridade da conta.",
  },
  {
    key: "profileComplete",
    title: "Perfil completo (nome, foto nítida e recado)",
    description:
      "Nome humano ou comercial realista, foto aplicada e recado preenchido antes do pareamento.",
  },
  {
    key: "proxyApproved",
    title: "Proxy 4G/Mobile Sticky ou Residencial BR aprovado",
    description:
      "IP brasileiro dedicado por instância, evitando datacenter compartilhado ou IP estrangeiro.",
  },
  {
    key: "anchorsSavedInPhone",
    title: "Pelo menos 10 âncoras salvas na agenda física do celular",
    description:
      "Contatos antigos da equipe gravados na agenda do aparelho (IPLS) para evitar filtro de desconhecidos.",
    virginOnly: true,
  },
  {
    key: "physicalWarmup48h",
    title: "48h a 72h de aquecimento manual no celular antes do QR",
    description:
      "Uso prévio no 4G com mensagens orgânicas recebidas e 1 a 2 ligações reais antes da Evolution.",
    virginOnly: true,
  },
];

export interface MetaAwarePanelProps {
  chips: InstanceItem[];
  selectedInstance?: string | null;
  taintedProxiesCount: number;
  styles: Record<string, string>;
  onSelectInstance?: (instanceName: string) => void;
  onUpdatePreflight: (
    instanceName: string,
    patch: Partial<PreflightChecklist>
  ) => Promise<void>;
  onChangeCohort: (instanceName: string, cohort: ChipCohort) => Promise<void>;
  onConfirmPhoneCheckin: (instanceName: string) => Promise<void>;
}

export function MetaAwarePanel({
  chips,
  selectedInstance = null,
  taintedProxiesCount,
  styles,
  onSelectInstance,
  onUpdatePreflight,
  onChangeCohort,
  onConfirmPhoneCheckin,
}: MetaAwarePanelProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [internalSelected, setInternalSelected] = useState<string>("");

  const managedChips = chips.filter((c) => !c.orphan);
  const priorityChip =
    managedChips.find((c) => c.metaState?.fsmState === "S0_PREFLIGHT") ||
    managedChips.find((c) => c.metaState?.fsmState === "S1_QR_QUARANTINE") ||
    managedChips.find((c) => c.config?.is_quarantined) ||
    managedChips[0] ||
    null;

  const activeName =
    (selectedInstance && managedChips.some((c) => c.instance_name === selectedInstance)
      ? selectedInstance
      : internalSelected && managedChips.some((c) => c.instance_name === internalSelected)
        ? internalSelected
        : priorityChip?.instance_name) || "";

  const activeChip =
    managedChips.find((c) => c.instance_name === activeName) || null;
  const meta = activeChip?.metaState || null;
  const cohort: ChipCohort = meta?.cohort || activeChip?.config?.cohort || "virgin";
  const preflight = meta?.preflight || {
    cleanDevice: false,
    twoFactorEnabled: false,
    profileComplete: false,
    anchorsSavedInPhone: false,
    physicalWarmup48h: false,
    proxyApproved: false,
    completedAt: null,
  };

  const requiredItems = PREFLIGHT_ITEMS.filter(
    (item) => !item.virginOnly || cohort === "virgin"
  );
  const completedRequiredCount = requiredItems.filter((item) =>
    Boolean(preflight[item.key])
  ).length;
  const allRequiredDone =
    requiredItems.length > 0 && completedRequiredCount === requiredItems.length;

  const datacenterChips = managedChips.filter((c) => hasChipDatacenterWarning(c));
  const foreignProxyChips = managedChips.filter((c) => hasChipForeignProxyWarning(c));

  const handleToggleItem = async (key: PreflightBooleanKey, nextValue: boolean) => {
    if (!activeChip || busyKey) return;
    setBusyKey(key);
    try {
      await onUpdatePreflight(activeChip.instance_name, { [key]: nextValue });
    } finally {
      setBusyKey(null);
    }
  };

  const handleCohortChange = async (nextCohort: ChipCohort) => {
    if (!activeChip || busyKey || nextCohort === cohort) return;
    setBusyKey("cohort");
    try {
      await onChangeCohort(activeChip.instance_name, nextCohort);
    } finally {
      setBusyKey(null);
    }
  };

  const handleCheckin = async () => {
    if (!activeChip || busyKey) return;
    setBusyKey("checkin");
    try {
      await onConfirmPhoneCheckin(activeChip.instance_name);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className={styles.panel}>
      <div className="divide-y divide-[#303a32]">
        {/* Seção 1: Checklist Interativo de Pré-Voo */}
        <section className="p-5 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-[#edf2ee] flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                Checklist Pré-Voo Meta-Aware
              </h2>
              <p className="text-xs text-[#a5b1a8] max-w-[68ch] leading-relaxed">
                Valide hardware, 2FA, perfil, agenda física e proxy antes de acelerar chips novos ou recém-liberados. Ao completar os itens obrigatórios, o chip avança automaticamente de Pré-Voo para Quarentena QR.
              </p>
            </div>

            {managedChips.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 lg:min-w-[380px]">
                <div className={styles.fieldGroup}>
                  <label htmlFor="preflight-chip-select" className={styles.fieldLabel}>
                    Chip selecionado
                  </label>
                  <select
                    id="preflight-chip-select"
                    value={activeName}
                    onChange={(e) => {
                      setInternalSelected(e.target.value);
                      onSelectInstance?.(e.target.value);
                    }}
                    className={styles.fieldSelect}
                  >
                    {managedChips.map((chip) => {
                      const fsm = chip.metaState?.fsmState;
                      const fsmText = fsm ? META_FSM_UI[fsm]?.shortLabel : "Ativo";
                      return (
                        <option key={chip.instance_name} value={chip.instance_name}>
                          {chip.instance_name} ({fsmText})
                        </option>
                      );
                    })}
                  </select>
                </div>

                <div className={styles.fieldGroup}>
                  <label htmlFor="preflight-cohort-select" className={styles.fieldLabel}>
                    Perfil do número
                  </label>
                  <select
                    id="preflight-cohort-select"
                    value={cohort}
                    disabled={busyKey === "cohort"}
                    onChange={(e) => void handleCohortChange(e.target.value as ChipCohort)}
                    className={styles.fieldSelect}
                  >
                    {(Object.keys(COHORT_UI) as ChipCohort[]).map((key) => (
                      <option key={key} value={key}>
                        {COHORT_UI[key].label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </div>

          {!activeChip ? (
            <p className="text-xs text-[#a5b1a8]">
              Conecte um chip ADM no WhatsApp para iniciar o checklist pré-voo.
            </p>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-medium tabular-nums",
                      allRequiredDone
                        ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                        : "border-amber-500/35 bg-amber-500/10 text-amber-200"
                    )}
                  >
                    {allRequiredDone ? (
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    )}
                    {completedRequiredCount}/{requiredItems.length} itens obrigatórios ({COHORT_UI[cohort].shortLabel})
                  </span>

                  {meta?.fsmState && (
                    <span className="inline-flex items-center rounded-md border border-[#303a32] bg-[#131914] px-2.5 py-1 text-[#d3ded6]">
                      Estado atual: {META_FSM_UI[meta.fsmState]?.shortLabel || meta.fsmState}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  disabled={busyKey === "checkin"}
                  onClick={() => void handleCheckin()}
                  className={styles.secondaryAction}
                >
                  <Smartphone className="w-3.5 h-3.5 text-emerald-400" />
                  {busyKey === "checkin" ? "Registrando..." : "Fiz check-in no celular"}
                </button>
              </div>

              {meta?.phoneCheckin && (
                <div
                  className={cn(
                    "rounded-lg border px-3.5 py-2 text-xs flex items-start gap-2",
                    meta.phoneCheckin.level === "critical"
                      ? "border-red-500/40 bg-red-500/10 text-red-100"
                      : meta.phoneCheckin.level === "warning" || meta.phoneCheckin.level === "unknown"
                        ? "border-amber-500/35 bg-amber-500/10 text-amber-100"
                        : "border-[#2a352c] bg-[#141b16] text-[#c2cfc6]"
                  )}
                >
                  <Smartphone className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{meta.phoneCheckin.message}</span>
                </div>
              )}

              <div className="divide-y divide-[#27332a] rounded-lg border border-[#2a352c] bg-[#141b16]">
                {PREFLIGHT_ITEMS.map((item) => {
                  const checked = Boolean(preflight[item.key]);
                  const isOptionalForCohort = Boolean(item.virginOnly && cohort !== "virgin");
                  const isBusy = busyKey === item.key;

                  return (
                    <label
                      key={item.key}
                      className="flex items-start justify-between gap-4 px-4 py-3 cursor-pointer hover:bg-[#18201a] transition-colors"
                    >
                      <div className="space-y-0.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-[#edf2ee]">
                            {item.title}
                          </span>
                          {item.virginOnly && (
                            <span className="rounded border border-[#303a32] bg-[#111712] px-1.5 py-0.5 text-[11px] text-[#a5b1a8]">
                              {isOptionalForCohort ? "Recomendado" : "Obrigatório (Virgem)"}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-[#a5b1a8] leading-relaxed max-w-[68ch]">
                          {item.description}
                        </p>
                      </div>

                      <div className="pt-0.5 shrink-0">
                        <Switch
                          checked={checked}
                          disabled={isBusy}
                          onCheckedChange={(next) => void handleToggleItem(item.key, next)}
                          aria-label={item.title}
                        />
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {/* Seção 2: Transparência Código vs Infraestrutura */}
        <section className="p-5 space-y-4">
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-[#edf2ee] flex items-center gap-2">
              <Cpu className="w-4 h-4 text-emerald-400 shrink-0" />
              Limites Reais: Blindagem de Software vs. Infraestrutura Física
            </h3>
            <p className="text-xs text-[#a5b1a8] max-w-[70ch] leading-relaxed">
              Nenhum aquecedor cria imunidade artificial contra bloqueios da Meta. O painel controla cadência, grafo e proteções de protocolo, enquanto IP móvel, aparelho limpo e qualidade da lista dependem da operação.
            </p>
          </div>

          {(datacenterChips.length > 0 || foreignProxyChips.length > 0 || taintedProxiesCount > 0) && (
            <div className="space-y-2">
              {datacenterChips.length > 0 && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-100"
                >
                  <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                  <p className="leading-relaxed">
                    <strong>Alerta Webshare / Datacenter detectado em {datacenterChips.map((c) => c.instance_name).join(", ")}:</strong>{" "}
                    proxies de datacenter têm risco elevado de flapping e bloqueio 401/403. Recomendação: migre para{" "}
                    <strong>Proxy 4G/5G Mobile Sticky BR</strong> (ou Residencial BR dedicado 1:1) antes de escalar prospecção fria.
                  </p>
                </div>
              )}

              {foreignProxyChips.length > 0 && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-lg border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-100"
                >
                  <ShieldAlert className="w-4 h-4 text-red-300 shrink-0 mt-0.5" />
                  <p className="leading-relaxed">
                    <strong>Proxy fora do Brasil detectado em {foreignProxyChips.map((c) => c.instance_name).join(", ")}:</strong>{" "}
                    operar chip +55 com IP estrangeiro dispara alerta imediato. Troque para proxy brasileiro dedicado.
                  </p>
                </div>
              )}

              {taintedProxiesCount > 0 && (
                <div className="flex items-center gap-2 rounded-lg border border-[#303a32] bg-[#131914] px-3.5 py-2 text-xs text-[#cedbd1]">
                  <Wifi className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                  <span>
                    {taintedProxiesCount} proxy(s) em quarentena automática de 14 dias após ocorrência de banimento (não serão reutilizados em chips novos).
                  </span>
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-lg border border-[#2a352c] bg-[#141b16] p-4 space-y-2.5">
              <h4 className="text-xs font-semibold text-emerald-300">
                O que o código blinda automaticamente
              </h4>
              <ul className="space-y-1.5 text-xs text-[#cedbd1] leading-relaxed list-disc pl-4">
                <li>Quarentena passiva pós-QR (48h virgem, 24h usado/veterano) sem disparos frios nem entrada em grupos no Dia 0.</li>
                <li>Rampa gradual anti-degrau (5, 10, 18, 28, 40, 60 envios/dia) e diluição 4:1 com conversas de manutenção.</li>
                <li>Mutex único por instância para impedir sobreposição entre campanhas, follow-up, aquecedor e MMZap.</li>
                <li>Detector de shadowban (1 tique sem entrega) e isolamento anti-cascata em caso de 403.</li>
                <li>Cache de 30 dias de validação para evitar varreduras repetidas em lote e bloqueio de Status sem destinatários.</li>
              </ul>
            </div>

            <div className="rounded-lg border border-[#2a352c] bg-[#141b16] p-4 space-y-2.5">
              <h4 className="text-xs font-semibold text-amber-200">
                O que depende da infraestrutura e operação
              </h4>
              <ul className="space-y-1.5 text-xs text-[#cedbd1] leading-relaxed list-disc pl-4">
                <li>
                  <strong>Proxy 4G/Mobile Sticky BR:</strong> maior confiança na rede Meta; evite pools Webshare/Datacenter em escala.
                </li>
                <li>
                  <strong>Número institucional na Cloud API Oficial:</strong> mantenha seu número principal de marca e atendimento na API Oficial da Meta, usando Evolution/Baileys apenas para prospecção rotativa e contingência.
                </li>
                <li>
                  <strong>Regra dos 14 dias no aparelho físico:</strong> mantenha o celular principal conectado à internet e faça check-in periódico para evitar derrubada dos dispositivos vinculados.
                </li>
                <li>
                  <strong>Qualidade da lista e abordagem:</strong> se mais de 2% dos leads denunciarem ou bloquearem na 1ª mensagem, o chip sofre sanção humana direta.
                </li>
              </ul>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
