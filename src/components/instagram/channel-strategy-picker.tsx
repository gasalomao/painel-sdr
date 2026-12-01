"use client";

import { AtSign, GitMerge, MessageSquare, Sparkles } from "lucide-react";
import { InstagramIcon as Instagram } from "./instagram-icon";
import { cn } from "@/lib/utils";
import type { OutreachChannelStrategy } from "./types";

export interface ChannelStrategyPickerProps {
  value: OutreachChannelStrategy;
  onChange: (next: OutreachChannelStrategy) => void;
  disabled?: boolean;
  /** Exibe toggle opcional de descoberta gratuita de @Instagram */
  showDiscoverToggle?: boolean;
  discoverInstagram?: boolean;
  onDiscoverInstagramChange?: (next: boolean) => void;
  /** Lista opcional de contas IG conectadas para escolher quando canal for IG ou Cascata */
  instagramConnections?: Array<{ instance_name: string; ig_username?: string | null; status?: string | null }>;
  selectedInstagramInstance?: string;
  onSelectedInstagramInstanceChange?: (instanceName: string) => void;
  compact?: boolean;
  className?: string;
}

const STRATEGY_OPTIONS: Array<{
  id: OutreachChannelStrategy;
  label: string;
  shortDesc: string;
}> = [
  {
    id: "whatsapp",
    label: "WhatsApp",
    shortDesc: "Fluxo padrão nos chips conectados (sem alteração no envio atual).",
  },
  {
    id: "instagram",
    label: "Instagram DM",
    shortDesc: "Abastece a Fila DM 1-Clique segura (texto puro, zero link, custo R$ 0).",
  },
  {
    id: "cascade",
    label: "Cascata IG → WhatsApp",
    shortDesc: "Prioriza DM no Instagram para leads com @ confiável; sem @ cai no WhatsApp.",
  },
];

export function ChannelStrategyPicker({
  value,
  onChange,
  disabled = false,
  showDiscoverToggle = false,
  discoverInstagram = false,
  onDiscoverInstagramChange,
  instagramConnections,
  selectedInstagramInstance = "",
  onSelectedInstagramInstanceChange,
  compact = false,
  className,
}: ChannelStrategyPickerProps) {
  const activeMeta = STRATEGY_OPTIONS.find((opt) => opt.id === value) ?? STRATEGY_OPTIONS[0];
  const usesInstagram = value === "instagram" || value === "cascade";

  return (
    <div
      className={cn(
        "rounded-xl border border-[#303a32] bg-[#181d19] space-y-3",
        compact ? "p-3" : "p-4",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-[#edf2ee]">Canal de abordagem</p>
          <p className="text-[11px] text-[#a5b1a8] leading-relaxed mt-0.5 [text-wrap:pretty]">
            {activeMeta.shortDesc}
          </p>
        </div>
        {usesInstagram && (
          <span className="inline-flex items-center gap-1 rounded-md border border-[#5c3048] bg-[#291722] px-2 py-0.5 text-[11px] font-medium text-[#f4a8cc] shrink-0">
            <Instagram className="w-3 h-3" aria-hidden="true" />
            R$ 0 · API Oficial / 1-Clique
          </span>
        )}
      </div>

      {/* Pills segmentadas */}
      <div
        role="radiogroup"
        aria-label="Estratégia de canal de prospecção"
        className="grid grid-cols-1 sm:grid-cols-3 gap-2"
      >
        {STRATEGY_OPTIONS.map((opt) => {
          const isSelected = value === opt.id;
          const isIg = opt.id === "instagram";
          const Icon =
            opt.id === "whatsapp"
              ? MessageSquare
              : opt.id === "instagram"
                ? Instagram
                : GitMerge;

          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              disabled={disabled}
              onClick={() => onChange(opt.id)}
              className={cn(
                "min-h-[42px] flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-xs font-semibold cursor-pointer",
                "transition-[background-color,border-color,color] duration-150 ease-out",
                "focus-visible:outline-2 focus-visible:outline-[#6ee7b7] focus-visible:outline-offset-2",
                "disabled:opacity-50 disabled:cursor-not-allowed",
                isSelected && isIg && "border-[#5c3048] bg-[#291722] text-[#f4a8cc]",
                isSelected && !isIg && "border-[#3f755a] bg-[#1b3326] text-[#6ee7b7]",
                !isSelected && "border-[#303a32] bg-[#101411] text-[#a5b1a8] hover:border-[#425246] hover:text-[#edf2ee]",
              )}
            >
              <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{opt.label}</span>
            </button>
          );
        })}
      </div>

      {/* Seletor opcional de conta Instagram vinculada */}
      {usesInstagram && instagramConnections && instagramConnections.length > 0 && onSelectedInstagramInstanceChange && (
        <div className="pt-1 space-y-1.5">
          <label
            htmlFor="channel-strategy-ig-account"
            className="flex items-center gap-1.5 text-[11px] font-medium text-[#c5d2c8]"
          >
            <AtSign className="w-3 h-3 text-[#f4a8cc]" aria-hidden="true" />
            Conta Instagram responsável (opcional)
          </label>
          <select
            id="channel-strategy-ig-account"
            value={selectedInstagramInstance}
            disabled={disabled}
            onChange={(e) => onSelectedInstagramInstanceChange(e.target.value)}
            className="w-full min-h-[40px] rounded-lg border border-[#3b483e] bg-[#101411] px-3 text-xs text-[#edf2ee] focus-visible:outline-2 focus-visible:outline-[#6ee7b7]"
          >
            <option value="">Usar conta Instagram padrão do painel</option>
            {instagramConnections.map((conn) => (
              <option key={conn.instance_name} value={conn.instance_name}>
                {conn.ig_username ? `@${conn.ig_username}` : conn.instance_name}
                {conn.status === "open" ? " · Conectada" : ""}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Toggle opcional: Descobrir @Instagram automaticamente (R$ 0) */}
      {showDiscoverToggle && onDiscoverInstagramChange && (
        <label
          className={cn(
            "flex items-start justify-between gap-3 rounded-lg border px-3 py-2.5 cursor-pointer",
            "transition-[background-color,border-color] duration-150 ease-out",
            discoverInstagram
              ? "border-[#5c3048] bg-[#291722]/60"
              : "border-[#303a32] bg-[#101411]",
            disabled && "opacity-50 cursor-not-allowed",
          )}
        >
          <div className="min-w-0 space-y-0.5">
            <span className="flex items-center gap-1.5 text-xs font-medium text-[#edf2ee]">
              <Sparkles className="w-3.5 h-3.5 text-[#f4a8cc] shrink-0" aria-hidden="true" />
              Descobrir @Instagram automaticamente (R$ 0)
            </span>
            <span className="block text-[11px] leading-relaxed text-[#a5b1a8] [text-wrap:pretty]">
              Busca o perfil real no Maps, Linktree/bio e web com pontuação anti-falso positivo — funciona mesmo em empresas sem site.
            </span>
          </div>
          <input
            type="checkbox"
            checked={discoverInstagram}
            disabled={disabled}
            onChange={(e) => onDiscoverInstagramChange(e.target.checked)}
            className="mt-1 h-4 w-4 shrink-0 accent-[#6ee7b7] cursor-pointer"
          />
        </label>
      )}
    </div>
  );
}
