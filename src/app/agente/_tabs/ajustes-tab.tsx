"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import {
  Clock,
  Users,
  Mic,
  ArrowUp,
  ArrowDown,
  X,
  Plus,
  ShieldCheck,
  ShieldAlert,
  Sparkles,
  Play,
  PauseCircle,
  RefreshCw,
  UserCheck,
  Loader2,
} from "lucide-react";
import { toast } from "sonner";
import { InstagramIcon as Instagram } from "@/components/instagram/instagram-icon";
import { Toggle } from "../_components/toggle";
import { SaveButton } from "../_components/save-button";
import {
  DEFAULT_AGENT_CHANNEL_SETTINGS,
  normalizeAgentChannelSettings,
  type AgentChannelSettings,
} from "@/components/instagram/types";

export type WeekendGuardSetting = "sunday_only" | "sat_sun" | "none";
export type AutonomousCloserMode = "off" | "proposal_generic" | "sites_method";
export type SitePreviewDeliveryTiming = "immediate" | "same_day_afternoon" | "next_day" | "d_plus_2";
export type SitePreviewDeliveryMode = "ping_confirm" | "direct_link";

export interface IntelligentFollowupStrategyConfig {
  enabled: boolean;
  preset: "felipe_consultive" | "custom";
  cold_delays_days: number[];
  post_preview_delays_days: number[];
  max_attempts: number;
  min_interval_hours: number;
  business_hours: {
    start: string;
    end: string;
    timezone: string;
  };
  weekend_guard: WeekendGuardSetting;
  daily_cap_per_instance: number;
  daily_cap_per_tenant: number;
  allow_after_human_handoff_post_preview: boolean;
  human_handoff_cooldown_hours: number;
  breakup_on_last_step: boolean;
  ai_contextual_enabled: boolean;
  ai_model?: string;
  tone_instructions: string;
  templates: {
    cold: string[];
    post_preview_not_opened: string[];
    post_preview_opened: string[];
    proposal_sent: string[];
    scheduled_callback: string;
  };
}

export const GENERIC_NEUTRAL_FOLLOWUP_STRATEGY: IntelligentFollowupStrategyConfig = {
  enabled: false,
  preset: "custom",
  cold_delays_days: [3, 6, 9],
  post_preview_delays_days: [1, 3, 6],
  max_attempts: 3,
  min_interval_hours: 24,
  business_hours: {
    start: "08:30",
    end: "19:30",
    timezone: "America/Sao_Paulo",
  },
  weekend_guard: "sunday_only",
  daily_cap_per_instance: 25,
  daily_cap_per_tenant: 80,
  allow_after_human_handoff_post_preview: false,
  human_handoff_cooldown_hours: 24,
  breakup_on_last_step: true,
  ai_contextual_enabled: true,
  tone_instructions:
    "Escreva em português natural do Brasil, máximo de 2 linhas curtas de WhatsApp, tom consultivo e respeitoso sem parecer vendedor insistente. Sem emojis excessivos, sem asteriscos e sem pressão. No último toque, faça um encerramento elegante deixando a porta aberta.",
  templates: {
    cold: [
      "{{saudacao}}! Passando rapidinho só pra confirmar se você chegou a ver minha última mensagem. Faz sentido conversarmos por aqui?",
      "{{saudacao}}! Sei que a rotina aí é corrida, então vou ser breve: ainda faz sentido seguirmos com o seu atendimento?",
      "{{saudacao}}! Prometo não insistir mais por aqui. Se em algum momento quiser retomar nossa conversa, é só me dar um toque. Bom trabalho!",
    ],
    post_preview_not_opened: [
      "{{saudacao}}! Só confirmando se você conseguiu ver o material que enviamos por aqui.",
      "{{saudacao}}! Queria saber se ficou alguma dúvida sobre o material compartilhado.",
      "{{saudacao}}! Caso queira retomar quando estiver com mais tempo, sigo à disposição por aqui.",
    ],
    post_preview_opened: [
      "{{saudacao}}! Vi que você conferiu o material que enviamos. Ficou alguma dúvida?",
      "{{saudacao}}! Se quiser alinhar os próximos passos ou tirar dúvidas, me avisa por aqui.",
      "{{saudacao}}! Vou deixar o convite aberto caso faça sentido avançarmos em outro momento. Sucesso!",
    ],
    proposal_sent: [
      "{{saudacao}}! Conseguiu dar uma olhada na nossa proposta? Se tiver qualquer dúvida sobre prazo ou condições, me chama aqui.",
      "{{saudacao}}! Passando só pra saber se a proposta fez sentido ou se prefere ajustar alguma condição antes de avançarmos.",
      "{{saudacao}}! Sem pressão por aqui — vou encerrar o acompanhamento pra não te incomodar, mas se quiser retomar a proposta, continuo à disposição.",
    ],
    scheduled_callback:
      "{{saudacao}}! Conforme combinamos de falar hoje ({{callback_reason}}), passando por aqui pra retomarmos nossa conversa. Tudo certo por aí?",
  },
};

export const CLIENT_CONSULTIVE_FOLLOWUP_STRATEGY: IntelligentFollowupStrategyConfig = {
  enabled: true,
  preset: "felipe_consultive",
  cold_delays_days: [3, 6, 9],
  post_preview_delays_days: [1, 3, 6],
  max_attempts: 3,
  min_interval_hours: 24,
  business_hours: {
    start: "08:30",
    end: "19:30",
    timezone: "America/Sao_Paulo",
  },
  weekend_guard: "sunday_only",
  daily_cap_per_instance: 25,
  daily_cap_per_tenant: 80,
  allow_after_human_handoff_post_preview: false,
  human_handoff_cooldown_hours: 24,
  breakup_on_last_step: true,
  ai_contextual_enabled: true,
  tone_instructions:
    "Escreva em português natural do Brasil, máximo de 2 linhas curtas de WhatsApp, tom consultivo e respeitoso sem parecer vendedor insistente. Sem emojis excessivos, sem asteriscos e sem pressão. No último toque, faça um encerramento elegante deixando a porta aberta.",
  templates: {
    cold: [
      "{{saudacao}}! Passando rapidinho só pra ver se você chegou a ver minha mensagem sobre a {{empresa_curta}}. Faz sentido conversarmos rapidinho por aqui?",
      "{{saudacao}}! Sei que a rotina aí é corrida, então vou ser breve: ainda vale te mostrar aquela ideia de presença no Google pra {{empresa_curta}}?",
      "{{saudacao}}! Prometo não te incomodar mais por aqui. Se em algum momento fizer sentido revisarmos o site da {{empresa_curta}}, é só me dar um toque. Bom trabalho!",
    ],
    post_preview_not_opened: [
      "{{saudacao}}! Só confirmando se você conseguiu abrir a prévia da {{empresa_curta}} certinho pelo celular.",
      "{{saudacao}}! Queria saber o que achou da ideia da prévia da {{empresa_curta}}. Se quiser ajustar fotos, cores ou textos, me fala que alinhamos certinho.",
      "{{saudacao}}! Prometo não insistir mais por aqui. Vou deixar a prévia da {{empresa_curta}} disponível só até amanhã caso queira dar uma olhada com calma.",
    ],
    post_preview_opened: [
      "{{saudacao}}! Vi que você chegou a dar uma olhada na prévia da {{empresa_curta}}. Ficou alguma dúvida ou tem algum detalhe que você mudaria?",
      "{{saudacao}}! Sobre a prévia da {{empresa_curta}} que você conferiu: se quiser, te explico rapidinho como funciona pra colocar no ar no domínio próprio de vocês.",
      "{{saudacao}}! Vou liberar o espaço da prévia da {{empresa_curta}} amanhã, então deixo o convite aberto: se quiser colocar no ar, me avisa por aqui. Sucesso!",
    ],
    proposal_sent: [
      "{{saudacao}}! Conseguiu dar uma olhada na proposta da {{empresa_curta}}? Se tiver qualquer dúvida sobre prazo ou forma de pagamento, me chama aqui.",
      "{{saudacao}}! Passando só pra saber se a proposta da {{empresa_curta}} fez sentido ou se prefere ajustar alguma condição antes de avançarmos.",
      "{{saudacao}}! Sem pressão por aqui — vou encerrar o acompanhamento pra não te incomodar, mas se quiser retomar a proposta da {{empresa_curta}}, continuo à disposição.",
    ],
    scheduled_callback:
      "{{saudacao}}! Conforme combinamos de falar hoje ({{callback_reason}}), passando por aqui pra retomarmos sobre a {{empresa_curta}}. Tudo certo por aí?",
  },
};

export function normalizeClientFollowupStrategy(
  raw: unknown,
  allowSitePreset = false,
): IntelligentFollowupStrategyConfig {
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const useSiteBase = allowSitePreset && src.preset === "felipe_consultive";
  const base = useSiteBase ? CLIENT_CONSULTIVE_FOLLOWUP_STRATEGY : GENERIC_NEUTRAL_FOLLOWUP_STRATEGY;
  const bh = src.business_hours && typeof src.business_hours === "object"
    ? (src.business_hours as Record<string, unknown>)
    : {};
  const tpl = src.templates && typeof src.templates === "object"
    ? (src.templates as Record<string, unknown>)
    : {};
  const wg = String(src.weekend_guard || "").trim().toLowerCase();
  const weekendGuard: WeekendGuardSetting =
    wg === "sat_sun" || wg === "none" || wg === "sunday_only" ? wg : base.weekend_guard;
  const toDays = (val: unknown, fb: number[]) =>
    Array.isArray(val) && val.length > 0
      ? val.map((n) => Math.max(1, Math.min(30, Math.round(Number(n) || 1)))).slice(0, 6)
      : [...fb];
  const toStrings = (val: unknown, fb: string[]) =>
    Array.isArray(val) && val.some((s) => typeof s === "string" && s.trim())
      ? val.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [...fb];

  return {
    enabled: Boolean(src.enabled),
    preset: useSiteBase ? "felipe_consultive" : "custom",
    cold_delays_days: toDays(src.cold_delays_days, base.cold_delays_days),
    post_preview_delays_days: toDays(src.post_preview_delays_days, base.post_preview_delays_days),
    max_attempts: Math.max(1, Math.min(6, Math.round(Number(src.max_attempts) || base.max_attempts))),
    min_interval_hours: Math.max(4, Math.min(168, Math.round(Number(src.min_interval_hours) || base.min_interval_hours))),
    business_hours: {
      start: typeof bh.start === "string" && /^\d{2}:\d{2}$/.test(bh.start) ? bh.start : base.business_hours.start,
      end: typeof bh.end === "string" && /^\d{2}:\d{2}$/.test(bh.end) ? bh.end : base.business_hours.end,
      timezone: typeof bh.timezone === "string" && bh.timezone.trim() ? bh.timezone.trim() : base.business_hours.timezone,
    },
    weekend_guard: weekendGuard,
    daily_cap_per_instance: Math.max(1, Math.min(200, Math.round(Number(src.daily_cap_per_instance) || base.daily_cap_per_instance))),
    daily_cap_per_tenant: Math.max(1, Math.min(1000, Math.round(Number(src.daily_cap_per_tenant) || base.daily_cap_per_tenant))),
    allow_after_human_handoff_post_preview: Boolean(src.allow_after_human_handoff_post_preview),
    human_handoff_cooldown_hours: Math.max(1, Math.min(168, Math.round(Number(src.human_handoff_cooldown_hours) || base.human_handoff_cooldown_hours))),
    breakup_on_last_step: src.breakup_on_last_step !== false,
    ai_contextual_enabled: src.ai_contextual_enabled !== false,
    ai_model: typeof src.ai_model === "string" && src.ai_model.trim() ? src.ai_model.trim() : undefined,
    tone_instructions:
      typeof src.tone_instructions === "string" && src.tone_instructions.trim()
        ? src.tone_instructions.trim()
        : base.tone_instructions,
    templates: {
      cold: toStrings(tpl.cold, base.templates.cold),
      post_preview_not_opened: toStrings(tpl.post_preview_not_opened, base.templates.post_preview_not_opened),
      post_preview_opened: toStrings(tpl.post_preview_opened, base.templates.post_preview_opened),
      proposal_sent: toStrings(tpl.proposal_sent, base.templates.proposal_sent),
      scheduled_callback:
        typeof tpl.scheduled_callback === "string" && tpl.scheduled_callback.trim()
          ? tpl.scheduled_callback.trim()
          : base.templates.scheduled_callback,
    },
  };
}

export type ScheduleRow = { day: string; active: boolean; start: string; end: string };
export type TranscriptionMethod = "auto" | "whisper" | "gemini" | "openrouter" | "disabled";

const TRANSCRIPTION_OPTIONS: { value: TranscriptionMethod; label: string; desc: string }[] = [
  { value: "auto", label: "Automático", desc: "Whisper primeiro (grátis), depois seus modelos OpenRouter e Gemini se falhar" },
  { value: "whisper", label: "Whisper (VPS)", desc: "Local e grátis — não gasta tokens" },
  { value: "openrouter", label: "OpenRouter (Cloud)", desc: "Escolha os modelos e a ordem — se um falhar tenta o próximo" },
  { value: "gemini", label: "Gemini (Cloud)", desc: "Melhor qualidade — gasta tokens da API" },
  { value: "disabled", label: "Desativado", desc: "Não transcreve áudios" },
];

type AudioModel = { id: string; name: string; free: boolean };

/**
 * Seletor de modelos OpenRouter de transcrição de áudio COM ORDEM de fallback.
 * Aplica nos métodos "auto" E "openrouter". Salva sozinho (debounce 600ms) em
 * agent_settings.options.transcription_models via /api/agent/transcription-models.
 * Lista vazia = padrão grátis → pagos.
 */
function TranscriptionModelPicker({ agentId }: { agentId: number | null }) {
  const [all, setAll] = useState<AudioModel[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [orderLoaded, setOrderLoaded] = useState(!agentId);
  const [search, setSearch] = useState("");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Guarda pra qual agente a ordem carregou — evita salvar lista do agente A no B durante troca. */
  const loadedForRef = useRef<number | null>(null);

  // Catálogo ao vivo do OpenRouter
  useEffect(() => {
    let alive = true;
    fetch("/api/openrouter-audio-models")
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        if (d?.success && Array.isArray(d.models)) setAll(d.models);
        else setListError(d?.error || "Falha ao listar modelos.");
      })
      .catch(() => alive && setListError("Falha ao listar modelos."));
    return () => { alive = false; };
  }, []);

  // Reset ao trocar de agente — durante o render (padrão React 19, sem
  // effect): troca de agente não herda a lista do anterior nem salva nela.
  const [prevAgentId, setPrevAgentId] = useState(agentId);
  if (agentId !== prevAgentId) {
    setPrevAgentId(agentId);
    setOrderLoaded(!agentId);
    setChosen([]);
  }

  // Ordem salva do agente (apenas fetch — resets ficam no render acima).
  useEffect(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (!agentId) { loadedForRef.current = null; return; }
    let alive = true;
    fetch(`/api/agent/transcription-models?agent_id=${agentId}`)
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        setChosen(Array.isArray(d?.models) ? d.models : []);
        loadedForRef.current = agentId;
        setOrderLoaded(true);
      })
      .catch(() => {
        if (!alive) return;
        loadedForRef.current = agentId;
        setOrderLoaded(true);
      });
    return () => { alive = false; };
  }, [agentId]);

  const persist = (next: string[]) => {
    setChosen(next);
    if (!agentId || !orderLoaded || loadedForRef.current !== agentId) return;
    setSaveState("saving");
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(async () => {
      try {
        const r = await fetch("/api/agent/transcription-models", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent_id: agentId, models: next }),
        });
        setSaveState(r.ok ? "saved" : "error");
      } catch {
        setSaveState("error");
      }
    }, 600);
  };

  const move = (idx: number, dir: -1 | 1) => {
    const j = idx + dir;
    if (j < 0 || j >= chosen.length) return;
    const next = [...chosen];
    [next[idx], next[j]] = [next[j], next[idx]];
    persist(next);
  };

  const nameOf = (id: string): string => all?.find((m) => m.id === id)?.name || id;
  const isFree = (id: string): boolean => !!all?.find((m) => m.id === id)?.free;

  if (listError) return <p className="text-xs text-red-400/80">{listError}</p>;
  if (!all) return <p className="text-xs text-muted-foreground">Carregando modelos OpenRouter...</p>;

  const freeCount = all.filter((m) => m.free).length;
  const available = all
    .filter((m) => !chosen.includes(m.id))
    .filter((m) => !search.trim() || `${m.name} ${m.id}`.toLowerCase().includes(search.toLowerCase()));

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {all.length} modelos aceitam áudio ({freeCount} grátis). A transcrição tenta na ordem abaixo; se um falhar,
        passa pro próximo. Válido nos modos <span className="text-primary">Automático</span> e{" "}
        <span className="text-primary">OpenRouter</span>.
      </p>
      {freeCount > 0 && (
        <p className="text-[11px] text-amber-300/70 leading-relaxed">
          ⚠ Regra da OpenRouter: <strong>áudio</strong> nos modelos grátis exige saldo mínimo de US$0,50 na conta
          (depósito único em openrouter.ai/credits). Sem saldo, os grátis respondem 402 e o sistema cai pro
          Whisper local / Gemini automaticamente — modelos bloqueados ficam cacheados e param de custar latência.
        </p>
      )}

      {/* Ordem escolhida */}
      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Ordem de tentativa ({chosen.length})
          </p>
          <span className={cn(
            "text-[10px]",
            saveState === "saved" && "text-emerald-400",
            saveState === "saving" && "text-muted-foreground",
            saveState === "error" && "text-red-400",
          )}>
            {saveState === "saved" && "Salvo ✓"}
            {saveState === "saving" && "Salvando..."}
            {saveState === "error" && "Erro ao salvar"}
          </span>
        </div>
        {chosen.length === 0 ? (
          <p className="text-xs text-muted-foreground italic border border-dashed border-white/[0.08] rounded-lg p-3">
            Nenhum modelo escolhido — usa o padrão automático: grátis primeiro, depois pagos (máx 8).
          </p>
        ) : (
          chosen.map((id, i) => (
            <div key={id} className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.02] px-2.5 py-1.5">
              <span className="text-[10px] font-black text-primary w-5">{i + 1}.</span>
              {isFree(id) && (
                <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 text-emerald-300 text-[9px] font-bold px-1.5 py-0.5">GRÁTIS</span>
              )}
              <span className="text-xs text-foreground truncate flex-1" title={id}>{nameOf(id)}</span>
              <button type="button" onClick={() => move(i, -1)} disabled={i === 0}
                className="p-1 rounded hover:bg-white/[0.06] disabled:opacity-25" aria-label="Subir prioridade">
                <ArrowUp className="w-3.5 h-3.5 text-muted-foreground" />
              </button>
              <button type="button" onClick={() => move(i, 1)} disabled={i === chosen.length - 1}
                className="p-1 rounded hover:bg-white/[0.06] disabled:opacity-25" aria-label="Baixar prioridade">
                <ArrowDown className="w-3.5 h-3.5 text-muted-foreground" />
              </button>
              <button type="button" onClick={() => persist(chosen.filter((c) => c !== id))}
                className="p-1 rounded hover:bg-red-500/15" aria-label="Remover">
                <X className="w-3.5 h-3.5 text-red-400/70" />
              </button>
            </div>
          ))
        )}
      </div>

      {/* Catálogo disponível */}
      <div className="space-y-2">
        <Input
          aria-label="Buscar modelo de transcrição"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Buscar modelo..."
          className="bg-white/[0.02] border-white/[0.08] h-8 text-xs rounded-lg"
        />
        <div className="max-h-56 overflow-y-auto space-y-1 pr-1">
          {available.length === 0 && (
            <p className="text-xs text-muted-foreground italic p-2">Nenhum modelo restante{search ? " para essa busca" : ""}.</p>
          )}
          {available.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => persist([...chosen, m.id])}
              disabled={chosen.length >= 10}
              title={`Adicionar "${m.name}" ao final da ordem`}
              className="w-full flex items-center gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] hover:border-primary/40 disabled:opacity-40 px-2.5 py-1.5 text-left transition-colors"
            >
              {m.free && (
                <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 text-emerald-300 text-[9px] font-bold px-1.5 py-0.5 shrink-0">GRÁTIS</span>
              )}
              <span className="text-xs text-foreground/90 truncate flex-1">{m.name}</span>
              <Plus className="w-3.5 h-3.5 text-primary/60 shrink-0" />
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function parseDaysCsv(raw: string, fallback: number[]): number[] {
  const nums = raw
    .split(/[,;\s]+/)
    .map((s) => Math.round(Number(s)))
    .filter((n) => Number.isFinite(n) && n >= 1 && n <= 30);
  return nums.length > 0 ? nums.slice(0, 6) : fallback;
}

interface DryRunPreviewResult {
  action: string;
  stage: string;
  reason: string;
  message: string | null;
  passedCount: number;
  totalChecks: number;
}

interface HumanPauseConfigState {
  enabled: boolean;
  minutes: number;
  mode: "timed" | "manual";
}

interface ControlInstanceState {
  instance_name: string;
  provider: string | null;
  status: string | null;
  agent_id: number | null;
  paused: boolean;
  until: string | null;
}

interface ControlPausedSession {
  id: string;
  instance_name: string;
  agent_id: number | null;
  bot_status: string;
  paused_by: string | null;
  paused_at: string | null;
  resume_at: string | null;
  pause_reason: string | null;
  contact_name: string | null;
  remote_jid: string | null;
  phone_number: string | null;
}

interface ControlOverviewState {
  global_pause: {
    paused: boolean;
    all_paused?: boolean;
    until: string | null;
    legacy_paused?: boolean;
    instances: ControlInstanceState[];
  };
  paused_sessions: ControlPausedSession[];
  paused_sessions_count: number;
}

export function AjustesTab({
  is24h,
  setIs24h,
  schedules,
  setSchedules,
  awayMessage,
  setAwayMessage,
  disableGroups,
  setDisableGroups,
  transcriptionMethod,
  setTranscriptionMethod,
  mirrorAudioPtt = false,
  setMirrorAudioPtt,
  followupStrategy,
  setFollowupStrategy,
  isAdmin = false,
  canUseSitesCloser = false,
  canUseProposals = false,
  autonomousCloserMode = "off",
  setAutonomousCloserMode,
  sitePreviewDeliveryTiming = "same_day_afternoon",
  setSitePreviewDeliveryTiming,
  sitePreviewDeliveryMode = "ping_confirm",
  setSitePreviewDeliveryMode,
  closerPartnerObjectionPttEnabled = false,
  setCloserPartnerObjectionPttEnabled,
  channelSettings: sharedChannelSettings,
  onUpdateChannelSettings,
  agentId,
  onSave,
  saving,
}: {
  is24h: boolean;
  setIs24h: (v: boolean) => void;
  schedules: ScheduleRow[];
  setSchedules: (v: ScheduleRow[]) => void;
  awayMessage: string;
  setAwayMessage: (v: string) => void;
  disableGroups: boolean;
  setDisableGroups: (v: boolean) => void;
  transcriptionMethod: TranscriptionMethod;
  setTranscriptionMethod: (v: TranscriptionMethod) => void;
  mirrorAudioPtt?: boolean;
  setMirrorAudioPtt?: (v: boolean) => void;
  followupStrategy?: IntelligentFollowupStrategyConfig;
  setFollowupStrategy?: (v: IntelligentFollowupStrategyConfig) => void;
  isAdmin?: boolean;
  canUseSitesCloser?: boolean;
  canUseProposals?: boolean;
  autonomousCloserMode?: AutonomousCloserMode;
  setAutonomousCloserMode?: (v: AutonomousCloserMode) => void;
  sitePreviewDeliveryTiming?: SitePreviewDeliveryTiming;
  setSitePreviewDeliveryTiming?: (v: SitePreviewDeliveryTiming) => void;
  sitePreviewDeliveryMode?: SitePreviewDeliveryMode;
  setSitePreviewDeliveryMode?: (v: SitePreviewDeliveryMode) => void;
  closerPartnerObjectionPttEnabled?: boolean;
  setCloserPartnerObjectionPttEnabled?: (v: boolean) => void;
  channelSettings?: AgentChannelSettings;
  onUpdateChannelSettings?: (next: AgentChannelSettings) => Promise<boolean>;
  /** Agente ativo — o seletor de modelos salva a ordem por agente. */
  agentId?: number | null;
  onSave: () => void;
  saving: boolean;
}) {
  const showCloserSection = Boolean(isAdmin || canUseSitesCloser || canUseProposals);
  const showSitesControls = Boolean(isAdmin || canUseSitesCloser);
  const strategyFallback = showSitesControls
    ? { ...CLIENT_CONSULTIVE_FOLLOWUP_STRATEGY, enabled: false }
    : { ...GENERIC_NEUTRAL_FOLLOWUP_STRATEGY, enabled: false };
  const strategy: IntelligentFollowupStrategyConfig = followupStrategy ?? strategyFallback;
  const [coldDaysDraft, setColdDaysDraft] = useState(strategy.cold_delays_days.join(", "));
  const [postPreviewDaysDraft, setPostPreviewDaysDraft] = useState(
    strategy.post_preview_delays_days.join(", "),
  );
  const [previewJid, setPreviewJid] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewResult, setPreviewResult] = useState<DryRunPreviewResult | null>(null);
  const [localChannelSettings, setLocalChannelSettings] = useState<AgentChannelSettings>(
    sharedChannelSettings ?? DEFAULT_AGENT_CHANNEL_SETTINGS,
  );
  const [savingIgRules, setSavingIgRules] = useState(false);

  // Painel de Segurança Operacional (Pausa Automática + Pausa Global + Sessões Pausadas)
  const [humanPause, setHumanPause] = useState<HumanPauseConfigState>({
    enabled: true,
    minutes: 30,
    mode: "timed",
  });
  const [loadingSafety, setLoadingSafety] = useState(false);
  const [savingHumanPause, setSavingHumanPause] = useState(false);
  const [controlBusyKey, setControlBusyKey] = useState<string | null>(null);
  const [controlOverview, setControlOverview] = useState<ControlOverviewState | null>(null);

  const channelSettings = sharedChannelSettings ?? localChannelSettings;

  useEffect(() => {
    if (sharedChannelSettings) {
      setLocalChannelSettings(sharedChannelSettings);
      return;
    }
    if (!agentId) return;
    let alive = true;
    fetch(`/api/agent/settings?agent_id=${agentId}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        if (d?.agent?.options?.channel_settings) {
          setLocalChannelSettings(normalizeAgentChannelSettings(d.agent.options.channel_settings));
        } else {
          setLocalChannelSettings(DEFAULT_AGENT_CHANNEL_SETTINGS);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [agentId, sharedChannelSettings]);

  const loadSafetyOverview = useCallback(async () => {
    setLoadingSafety(true);
    try {
      const [pauseRes, ctrlRes] = await Promise.all([
        fetch("/api/agent/pause-config", { cache: "no-store" }).catch(() => null),
        fetch("/api/agent/control", { cache: "no-store" }).catch(() => null),
      ]);
      if (pauseRes && pauseRes.ok) {
        const pd = await pauseRes.json().catch(() => null);
        if (pd && typeof pd === "object") {
          setHumanPause({
            enabled: pd.enabled !== false,
            minutes: Math.max(1, Math.min(1440, Number(pd.minutes) || 30)),
            mode: pd.mode === "manual" ? "manual" : "timed",
          });
        }
      }
      if (ctrlRes && ctrlRes.ok) {
        const cd = await ctrlRes.json().catch(() => null);
        if (cd?.global_pause && Array.isArray(cd.paused_sessions)) {
          setControlOverview({
            global_pause: cd.global_pause,
            paused_sessions: cd.paused_sessions,
            paused_sessions_count: Number(cd.paused_sessions_count ?? cd.paused_sessions.length),
          });
        }
      }
    } finally {
      setLoadingSafety(false);
    }
  }, []);

  useEffect(() => {
    void loadSafetyOverview();
  }, [loadSafetyOverview]);

  const applyHumanPauseConfig = async () => {
    setSavingHumanPause(true);
    try {
      const res = await fetch("/api/agent/pause-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: humanPause.enabled,
          minutes: Math.max(1, Math.min(1440, Number(humanPause.minutes) || 30)),
          mode: humanPause.mode,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.ok === false) {
        toast.error(data?.error || "Não foi possível atualizar a pausa automática.");
        return;
      }
      setHumanPause({
        enabled: data?.enabled !== false,
        minutes: Math.max(1, Math.min(1440, Number(data?.minutes) || humanPause.minutes)),
        mode: data?.mode === "manual" ? "manual" : "timed",
      });
      toast.success("Regra de pausa automática atualizada.");
    } catch {
      toast.error("Erro de rede ao atualizar a pausa automática.");
    } finally {
      setSavingHumanPause(false);
    }
  };

  const toggleInstanceEmergencyPause = async (inst: ControlInstanceState) => {
    setControlBusyKey(`inst:${inst.instance_name}`);
    try {
      const res = await fetch("/api/agent/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: inst.paused ? "global_resume" : "global_pause",
          instanceName: inst.instance_name,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.success === false) {
        toast.error(data?.error || "Não foi possível alterar o estado da instância.");
        return;
      }
      toast.success(
        inst.paused
          ? `IA retomada na instância ${inst.instance_name}.`
          : `IA pausada em emergência na instância ${inst.instance_name}.`,
      );
      await loadSafetyOverview();
    } catch {
      toast.error("Erro de rede ao acionar pausa da instância.");
    } finally {
      setControlBusyKey(null);
    }
  };

  const toggleAllEmergencyPause = async (pauseAll: boolean) => {
    setControlBusyKey("tenant_all");
    try {
      const res = await fetch("/api/agent/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: pauseAll ? "tenant_global_pause" : "tenant_global_resume",
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.success === false) {
        toast.error(data?.error || "Não foi possível alterar a pausa global.");
        return;
      }
      toast.success(
        pauseAll
          ? "Pausa global de emergência ativada em todas as conexões."
          : "Todas as conexões foram retomadas.",
      );
      await loadSafetyOverview();
    } catch {
      toast.error("Erro de rede ao acionar a pausa global.");
    } finally {
      setControlBusyKey(null);
    }
  };

  const resumePausedSession = async (session: ControlPausedSession) => {
    if (!session.remote_jid) {
      toast.error("Contato sem identificador JID para reativação.");
      return;
    }
    setControlBusyKey(`sess:${session.id}`);
    try {
      const res = await fetch("/api/agent/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resume",
          remoteJid: session.remote_jid,
          instanceName: session.instance_name || undefined,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.success === false) {
        toast.error(data?.error || "Não foi possível reativar a IA nesta conversa.");
        return;
      }
      toast.success("IA reativada na conversa.");
      await loadSafetyOverview();
    } catch {
      toast.error("Erro de rede ao reativar a conversa.");
    } finally {
      setControlBusyKey(null);
    }
  };

  const updateIgFollowupSetting = async (patch: Partial<AgentChannelSettings>) => {
    const previous = channelSettings;
    const next: AgentChannelSettings = { ...previous, ...patch };
    setLocalChannelSettings(next);
    if (!agentId) return;
    setSavingIgRules(true);
    try {
      if (onUpdateChannelSettings) {
        const ok = await onUpdateChannelSettings(next);
        if (!ok) {
          setLocalChannelSettings(previous);
        }
        return;
      }
      const res = await fetch("/api/agent/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: agentId,
          section: "channel_settings",
          channel_settings: next,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.success === false) {
        setLocalChannelSettings(previous);
        toast.error(data?.error || "Não foi possível atualizar as regras do Instagram.");
      }
    } catch {
      setLocalChannelSettings(previous);
      toast.error("Erro de rede ao atualizar as regras do Instagram.");
    } finally {
      setSavingIgRules(false);
    }
  };

  const [lastStrategyKey, setLastStrategyKey] = useState(
    `${agentId ?? 0}:${strategy.cold_delays_days.join(",")}:${strategy.post_preview_delays_days.join(",")}`,
  );
  const nextStrategyKey = `${agentId ?? 0}:${strategy.cold_delays_days.join(",")}:${strategy.post_preview_delays_days.join(",")}`;
  if (nextStrategyKey !== lastStrategyKey) {
    setLastStrategyKey(nextStrategyKey);
    setColdDaysDraft(strategy.cold_delays_days.join(", "));
    setPostPreviewDaysDraft(strategy.post_preview_delays_days.join(", "));
    setPreviewResult(null);
    setPreviewError(null);
  }

  const patchStrategy = (patch: Partial<IntelligentFollowupStrategyConfig>) => {
    setFollowupStrategy?.({ ...strategy, ...patch });
  };

  const applyConsultivePreset = () => {
    const preset: IntelligentFollowupStrategyConfig = showSitesControls
      ? { ...CLIENT_CONSULTIVE_FOLLOWUP_STRATEGY, enabled: true }
      : { ...GENERIC_NEUTRAL_FOLLOWUP_STRATEGY, enabled: true };
    setFollowupStrategy?.(preset);
    setColdDaysDraft(preset.cold_delays_days.join(", "));
    setPostPreviewDaysDraft(preset.post_preview_delays_days.join(", "));
  };

  const runDryRunPreview = async () => {
    if (!agentId) return;
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const res = await fetch("/api/agent/followup-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_id: agentId,
          remote_jid: previewJid.trim() || undefined,
          strategy_override: strategy,
          run_ai: false,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        success?: boolean;
        error?: string;
        evaluation?: {
          action: string;
          stage: string;
          reason: string;
          message: string | null;
          checks: Array<{ passed: boolean }>;
        };
      } | null;
      if (!res.ok || !json?.success || !json.evaluation) {
        setPreviewError(json?.error || "Não foi possível simular o follow-up.");
        setPreviewResult(null);
        return;
      }
      const ev = json.evaluation;
      setPreviewResult({
        action: ev.action,
        stage: ev.stage,
        reason: ev.reason,
        message: ev.message,
        passedCount: ev.checks.filter((c) => c.passed).length,
        totalChecks: ev.checks.length,
      });
    } catch {
      setPreviewError("Falha de rede ao executar a simulação dry-run.");
    } finally {
      setPreviewLoading(false);
    }
  };
  return (
    <section aria-label="Ajustes de atendimento" className="min-w-0 border border-white/10 bg-card rounded-2xl space-y-6 p-4 sm:p-6">
      <header className="flex items-center gap-3 border-b border-white/[0.06] pb-4">
        <div className="p-2.5 rounded-xl bg-primary/15 text-primary shrink-0">
          <Clock className="w-5 h-5" />
        </div>
        <div>
          <h3 className="text-base font-semibold text-foreground">Horário de atendimento</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Escolha se a IA atende o dia todo ou só nos horários que você definir.
          </p>
        </div>
      </header>

      {/* Atendimento 24h */}
      <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.06] bg-white/[0.02] p-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">Atender 24 horas por dia</p>
          <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
            {is24h
              ? "A IA responde a qualquer hora, todos os dias."
              : "A IA só responde nos horários abaixo. Fora deles, envia a mensagem de ausência."}
          </p>
        </div>
        <Toggle
          checked={is24h}
          onCheckedChange={setIs24h}
          color="green"
          size="md"
          aria-label="Modo 24h"
        />
      </div>

      {/* Tabela de horários */}
      {!is24h && (
        <div className="space-y-2 border border-white/[0.06] rounded-xl overflow-hidden">
          <div className="hidden sm:grid grid-cols-12 gap-4 px-4 py-3 items-center border-b border-white/[0.06] bg-white/[0.02]">
            <div className="col-span-4 text-xs font-medium uppercase tracking-wide text-muted-foreground">Dia</div>
            <div className="col-span-8 grid grid-cols-[auto_1fr_1fr] gap-3 items-center">
              <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground w-16">Ativo</span>
              <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Início</span>
              <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Fim</span>
            </div>
          </div>
          {schedules.map((row, idx) => (
            <div
              key={row.day}
              className="grid grid-cols-1 sm:grid-cols-12 gap-3 sm:gap-4 px-3 sm:px-4 py-4 items-center border-b border-white/[0.06] last:border-0"
            >
              <div className="sm:col-span-4 text-sm font-medium text-foreground/90">{row.day}</div>
              <div className="sm:col-span-8 grid grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)] gap-3 items-center">
                <Toggle
                  checked={row.active}
                  onCheckedChange={(next) => {
                    const ns = [...schedules];
                    ns[idx].active = next;
                    setSchedules(ns);
                  }}
                  color="green"
                  size="md"
                  aria-label={`Ativar ${row.day}`}
                />
                <Input
                  type="time"
                  aria-label={`Início do atendimento de ${row.day}`}
                  disabled={!row.active}
                  className="min-w-0 w-full bg-white/[0.02] border-white/[0.08] h-11 text-base sm:text-sm rounded-lg disabled:opacity-40"
                  value={row.start}
                  onChange={(e) => {
                    const ns = [...schedules];
                    ns[idx].start = e.target.value;
                    setSchedules(ns);
                  }}
                />
                <Input
                  type="time"
                  aria-label={`Fim do atendimento de ${row.day}`}
                  disabled={!row.active}
                  className="min-w-0 w-full bg-white/[0.02] border-white/[0.08] h-11 text-base sm:text-sm rounded-lg disabled:opacity-40"
                  value={row.end}
                  onChange={(e) => {
                    const ns = [...schedules];
                    ns[idx].end = e.target.value;
                    setSchedules(ns);
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Mensagem de ausência */}
      <div className="space-y-2">
        <div className="flex flex-wrap gap-2 items-baseline justify-between">
          <label htmlFor="agent-away-message" className="text-sm font-medium text-foreground">Mensagem de ausência</label>
          {is24h && (
            <span className="text-xs text-muted-foreground">Não é usada no modo 24h</span>
          )}
        </div>
        <p className="text-xs text-muted-foreground leading-relaxed">
          {is24h
            ? "Esta mensagem não será enviada enquanto o modo 24h estiver ativo."
            : "Enviada automaticamente quando alguém manda mensagem fora dos horários ativos acima."}
        </p>
        <Textarea
          id="agent-away-message"
          value={awayMessage}
          onChange={(e) => setAwayMessage(e.target.value)}
          placeholder="Ex: Olá! No momento estamos fora do horário de atendimento. Retornamos amanhã às 08:00."
          className="bg-white/[0.02] border-white/[0.08] rounded-lg h-24 text-sm"
        />
      </div>

      {/* ===== Grupos do WhatsApp ===== */}
      <div className="border-t border-white/[0.06] pt-6 space-y-4">
        <header className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-primary/15 text-primary shrink-0">
            <Users className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-base font-semibold text-foreground">Grupos do WhatsApp</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Controle se a IA atende grupos conectados a este número.
            </p>
          </div>
        </header>

        <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.06] bg-white/[0.02] p-4">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">Atender grupos</p>
            <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
              {!disableGroups
                ? "A IA responde mensagens e transcreve áudios recebidos em grupos."
                : "A IA ignora grupos: não responde nem transcreve áudios — economiza tokens. As mensagens continuam salvas no painel."}
            </p>
          </div>
          <Toggle
            checked={!disableGroups}
            onCheckedChange={(v) => setDisableGroups(!v)}
            color="green"
            size="md"
            aria-label="Atender grupos"
          />
        </div>
      </div>

      {/* ===== Transcrição de Áudio ===== */}
      <div className="border-t border-white/[0.06] pt-6 space-y-4">
        <header className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-primary/15 text-primary shrink-0">
            <Mic className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-base font-semibold text-foreground">Transcrição de áudio</h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Escolha como os áudios recebidos são transcritos.
            </p>
          </div>
        </header>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {TRANSCRIPTION_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setTranscriptionMethod(opt.value)}
              className={cn(
                "text-left rounded-xl border p-4 transition-colors",
                transcriptionMethod === opt.value
                  ? "border-primary/50 bg-primary/10"
                  : "border-white/[0.06] bg-white/[0.02] hover:border-white/[0.12]",
              )}
            >
              <p className={cn(
                "text-sm font-medium",
                transcriptionMethod === opt.value ? "text-primary" : "text-foreground",
              )}>
                {opt.label}
              </p>
              <p className="text-xs text-muted-foreground mt-1 leading-relaxed">{opt.desc}</p>
            </button>
          ))}
        </div>

        {(transcriptionMethod === "openrouter" || transcriptionMethod === "auto") && (
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-4">
            <TranscriptionModelPicker agentId={agentId ?? null} />
          </div>
        )}

        {setMirrorAudioPtt && (
          <div className="space-y-2.5 pt-2">
            <p className="text-sm font-medium text-foreground">Formato da resposta quando o cliente envia áudio</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" role="radiogroup" aria-label="Formato de resposta a áudios">
              <button
                type="button"
                role="radio"
                aria-checked={!mirrorAudioPtt}
                onClick={() => setMirrorAudioPtt(false)}
                className={cn(
                  "text-left rounded-xl border p-4 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60",
                  !mirrorAudioPtt
                    ? "border-primary/50 bg-primary/10"
                    : "border-white/[0.06] bg-white/[0.02] hover:border-white/[0.12]",
                )}
              >
                <p className={cn("text-sm font-medium", !mirrorAudioPtt ? "text-primary" : "text-foreground")}>
                  Somente transcrever áudios (Texto — Recomendado)
                </p>
                <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                  O áudio recebido é transcrito para a IA entender tudo e responder sempre em texto natural, sem gerar voz sintética.
                </p>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mirrorAudioPtt}
                onClick={() => setMirrorAudioPtt(true)}
                className={cn(
                  "text-left rounded-xl border p-4 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60",
                  mirrorAudioPtt
                    ? "border-primary/50 bg-primary/10"
                    : "border-white/[0.06] bg-white/[0.02] hover:border-white/[0.12]",
                )}
              >
                <p className={cn("text-sm font-medium", mirrorAudioPtt ? "text-primary" : "text-foreground")}>
                  Espelhar resposta em áudio PTT (Opcional)
                </p>
                <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                  Sintetiza áudio curto (TTS) quando o cliente enviar áudio. Desativado por padrão em todos os agentes.
                </p>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ===== Follow-up Inteligente (Multi-Agente · 12 Travas) ===== */}
      {setFollowupStrategy && (
        <div className="border-t border-white/[0.06] pt-6 space-y-5">
          <header className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="p-2.5 rounded-xl bg-primary/15 text-primary shrink-0">
                <ShieldCheck className="w-5 h-5" aria-hidden="true" />
              </div>
              <div>
                <h3 className="text-base font-semibold text-foreground">Follow-up Inteligente</h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Estratégia individual deste agente com 12 travas de segurança, veto contextual da IA e respeito a retornos combinados.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={applyConsultivePreset}
              className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-primary/40 bg-primary/10 px-3.5 py-2 text-xs font-semibold text-primary hover:bg-primary/20 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 shrink-0"
            >
              <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
              {showSitesControls
                ? "Aplicar Estratégia Consultiva (3 toques + Pós-Prévia)"
                : "Aplicar Estratégia Consultiva (3 toques)"}
            </button>
          </header>

          <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.06] bg-white/[0.02] p-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">Ativar Follow-up Inteligente neste agente</p>
              <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                {strategy.enabled
                  ? showSitesControls
                    ? "Ativo: avalia as 12 travas determinísticas (stop-on-reply, opt-out, bots bancários, espera nossa de prévia e veto IA) antes de enviar."
                    : "Ativo: avalia as travas determinísticas (stop-on-reply, opt-out, bots automáticos e veto contextual da IA) antes de enviar."
                  : "Desativado: este agente não dispara follow-ups automáticos pelo motor inteligente."}
              </p>
            </div>
            <Toggle
              checked={strategy.enabled}
              onCheckedChange={(checked) => patchStrategy({ enabled: checked })}
              color="green"
              size="md"
              aria-label="Ativar Follow-up Inteligente"
            />
          </div>

          {strategy.enabled && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="space-y-1.5">
                  <label htmlFor="fup-cold-days" className="text-xs font-medium text-foreground">
                    Cadência fria (dias)
                  </label>
                  <Input
                    id="fup-cold-days"
                    value={coldDaysDraft}
                    onChange={(e) => {
                      const val = e.target.value;
                      setColdDaysDraft(val);
                      patchStrategy({
                        preset: "custom",
                        cold_delays_days: parseDaysCsv(val, strategy.cold_delays_days),
                      });
                    }}
                    placeholder="3, 6, 9"
                    className="bg-white/[0.02] border-white/[0.08] h-10 text-sm tabular-nums rounded-lg"
                  />
                  <p className="text-xs text-muted-foreground">Até 6 etapas em dias (ex.: 3, 6, 9).</p>
                </div>

                {showSitesControls && (
                  <div className="space-y-1.5">
                    <label htmlFor="fup-preview-days" className="text-xs font-medium text-foreground">
                      Cadência pós-prévia (dias)
                    </label>
                    <Input
                      id="fup-preview-days"
                      value={postPreviewDaysDraft}
                      onChange={(e) => {
                        const val = e.target.value;
                        setPostPreviewDaysDraft(val);
                        const parsed = parseDaysCsv(val, strategy.post_preview_delays_days);
                        patchStrategy({
                          preset: "custom",
                          post_preview_delays_days: parsed,
                        });
                      }}
                      placeholder="1, 3, 6"
                      className="bg-white/[0.02] border-white/[0.08] h-10 text-sm tabular-nums rounded-lg"
                    />
                    <p className="text-xs text-muted-foreground">Até 6 etapas após prévia (ex.: 1, 3, 6).</p>
                  </div>
                )}

                <div className="space-y-1.5">
                  <label htmlFor="fup-max-attempts" className="text-xs font-medium text-foreground">
                    Máximo de toques (1 a 6)
                  </label>
                  <Input
                    id="fup-max-attempts"
                    type="number"
                    min={1}
                    max={6}
                    value={strategy.max_attempts}
                    onChange={(e) =>
                      patchStrategy({
                        preset: "custom",
                        max_attempts: Math.max(1, Math.min(6, Number(e.target.value) || 3)),
                      })
                    }
                    className="bg-white/[0.02] border-white/[0.08] h-10 text-sm tabular-nums rounded-lg"
                  />
                  <p className="text-xs text-muted-foreground">
                    {Math.max(strategy.cold_delays_days.length, strategy.post_preview_delays_days.length) >
                    strategy.max_attempts
                      ? `Somente os ${strategy.max_attempts} primeiros passos serão enviados.`
                      : "Alinhado ao motor de até 6 toques."}
                  </p>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="fup-min-interval" className="text-xs font-medium text-foreground">
                    Intervalo mínimo (horas)
                  </label>
                  <Input
                    id="fup-min-interval"
                    type="number"
                    min={4}
                    max={168}
                    value={strategy.min_interval_hours}
                    onChange={(e) =>
                      patchStrategy({
                        preset: "custom",
                        min_interval_hours: Math.max(4, Math.min(168, Number(e.target.value) || 24)),
                      })
                    }
                    className="bg-white/[0.02] border-white/[0.08] h-10 text-sm tabular-nums rounded-lg"
                  />
                  <p className="text-[11px] text-muted-foreground">Espaçamento real mínimo.</p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="space-y-1.5">
                  <label htmlFor="fup-start-hour" className="text-xs font-medium text-foreground">
                    Início do expediente (BRT)
                  </label>
                  <Input
                    id="fup-start-hour"
                    type="time"
                    value={strategy.business_hours.start}
                    onChange={(e) =>
                      patchStrategy({
                        business_hours: { ...strategy.business_hours, start: e.target.value || "08:30" },
                      })
                    }
                    className="bg-white/[0.02] border-white/[0.08] h-10 text-sm tabular-nums rounded-lg"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="fup-end-hour" className="text-xs font-medium text-foreground">
                    Fim do expediente (BRT)
                  </label>
                  <Input
                    id="fup-end-hour"
                    type="time"
                    value={strategy.business_hours.end}
                    onChange={(e) =>
                      patchStrategy({
                        business_hours: { ...strategy.business_hours, end: e.target.value || "19:30" },
                      })
                    }
                    className="bg-white/[0.02] border-white/[0.08] h-10 text-sm tabular-nums rounded-lg"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="fup-weekend-guard" className="text-xs font-medium text-foreground">
                    Guarda de fim de semana
                  </label>
                  <select
                    id="fup-weekend-guard"
                    value={strategy.weekend_guard}
                    onChange={(e) => patchStrategy({ weekend_guard: e.target.value as WeekendGuardSetting })}
                    className="w-full h-10 rounded-lg border border-white/[0.08] bg-neutral-900 px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
                  >
                    <option value="sunday_only">Pausar domingos (Recomendado)</option>
                    <option value="sat_sun">Pausar sábados e domingos</option>
                    <option value="none">Permitir todos os dias</option>
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="fup-daily-cap" className="text-xs font-medium text-foreground">
                    Teto diário por chip
                  </label>
                  <Input
                    id="fup-daily-cap"
                    type="number"
                    min={1}
                    max={200}
                    value={strategy.daily_cap_per_instance}
                    onChange={(e) =>
                      patchStrategy({
                        daily_cap_per_instance: Math.max(1, Math.min(200, Number(e.target.value) || 25)),
                      })
                    }
                    className="bg-white/[0.02] border-white/[0.08] h-10 text-sm tabular-nums rounded-lg"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3.5">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">Classificador + veto da IA</p>
                    <p className="text-[11px] text-muted-foreground mt-0.5">
                      Se a IA vetar, nunca dispara fallback.
                    </p>
                  </div>
                  <Toggle
                    checked={strategy.ai_contextual_enabled}
                    onCheckedChange={(v) => patchStrategy({ ai_contextual_enabled: v })}
                    color="green"
                    size="sm"
                    aria-label="Classificador contextual com veto da IA"
                  />
                </div>

                <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3.5">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">Break-up elegante</p>
                    <p className="text-[11px] text-muted-foreground mt-0.5">
                      Encerra sem pressão no último toque.
                    </p>
                  </div>
                  <Toggle
                    checked={strategy.breakup_on_last_step}
                    onCheckedChange={(v) => patchStrategy({ breakup_on_last_step: v })}
                    color="green"
                    size="sm"
                    aria-label="Break-up elegante no último toque"
                  />
                </div>

                {showSitesControls && (
                  <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3.5">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-foreground">Pós-prévia após handoff</p>
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        Permite retomar após pausa manual na prévia.
                      </p>
                    </div>
                    <Toggle
                      checked={strategy.allow_after_human_handoff_post_preview}
                      onCheckedChange={(v) => patchStrategy({ allow_after_human_handoff_post_preview: v })}
                      color="green"
                      size="sm"
                      aria-label="Permitir pós-prévia após handoff humano"
                    />
                  </div>
                )}
              </div>

              {channelSettings.instagram_enabled && (
                <div className="rounded-xl border border-[#5c3048]/70 bg-[#291722]/25 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Instagram className="w-4 h-4 text-[#f4a8cc] shrink-0" aria-hidden="true" />
                      <h4 className="text-xs font-semibold text-foreground">
                        Regra Instagram (Janela 24h Meta)
                      </h4>
                      <span className="inline-flex items-center rounded-md border border-[#5c3048] bg-[#291722] px-2 py-0.5 text-[10px] font-medium text-[#f4a8cc]">
                        Trava 9-IG
                      </span>
                    </div>
                    {savingIgRules && (
                      <span className="text-[10px] text-muted-foreground">Salvando…</span>
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground leading-relaxed">
                    A política oficial da Meta libera mensagens apenas dentro de 24h após a última resposta do cliente. Após 24h o sistema bloqueia envios no Instagram sem gerar erro.
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="flex items-center justify-between gap-3 rounded-lg border border-white/10 bg-black/25 p-3">
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-foreground">
                          1 toque suave em 18–20h
                        </p>
                        <p className="text-[11px] text-muted-foreground mt-0.5">
                          Envia no máximo 1 lembrete antes de encerrar as 24h, respeitando o expediente.
                        </p>
                      </div>
                      <Toggle
                        checked={channelSettings.instagram_followup_before_24h}
                        onCheckedChange={(v) =>
                          void updateIgFollowupSetting({ instagram_followup_before_24h: v })
                        }
                        color="green"
                        size="sm"
                        aria-label="Enviar 1 toque suave em 18 a 20 horas no Instagram"
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-lg border border-white/10 bg-black/25 p-3">
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-foreground">
                          Sugerir continuidade no WhatsApp se expirar 24h
                        </p>
                        <p className="text-[11px] text-muted-foreground mt-0.5">
                          Se a janela fechar e o lead tiver telefone no CRM, sinaliza retomada no WhatsApp.
                        </p>
                      </div>
                      <Toggle
                        checked={channelSettings.instagram_followup_wa_fallback}
                        onCheckedChange={(v) =>
                          void updateIgFollowupSetting({ instagram_followup_wa_fallback: v })
                        }
                        color="green"
                        size="sm"
                        aria-label="Sugerir continuidade no WhatsApp quando janela de 24h expirar"
                      />
                    </div>
                  </div>
                </div>
              )}

              <div className="space-y-1.5">
                <label htmlFor="fup-tone-instructions" className="text-xs font-medium text-foreground">
                  Diretriz de tom para mensagens deste agente
                </label>
                <Textarea
                  id="fup-tone-instructions"
                  value={strategy.tone_instructions}
                  onChange={(e) => patchStrategy({ tone_instructions: e.target.value })}
                  className="bg-white/[0.02] border-white/[0.08] rounded-lg h-20 text-xs"
                  placeholder="Descreva o estilo de follow-up (ex.: 2 linhas curtas, tom consultivo, sem pressão)..."
                />
              </div>

              {/* Simulador Dry-Run seguro (0 envios reais) */}
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-4 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                  <Input
                    aria-label="Telefone ou JID para simulação dry-run de follow-up"
                    value={previewJid}
                    onChange={(e) => setPreviewJid(e.target.value)}
                    placeholder="Opcional: 5511999990000@s.whatsapp.net para simular um lead real"
                    className="bg-white/[0.02] border-white/[0.08] h-9 text-xs flex-1 rounded-lg"
                  />
                  <button
                    type="button"
                    disabled={previewLoading || !agentId}
                    onClick={runDryRunPreview}
                    className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-foreground hover:bg-white/10 disabled:opacity-40 transition-colors shrink-0"
                  >
                    {previewLoading ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Play className="w-3.5 h-3.5 text-primary" aria-hidden="true" />
                    )}
                    Simular 12 travas (0 envios)
                  </button>
                </div>

                {previewError && (
                  <p className="text-xs text-red-400" role="alert">{previewError}</p>
                )}

                {previewResult && (
                  <div className="space-y-1.5 text-xs border-t border-white/[0.06] pt-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-foreground">
                        Decisão: <span className="text-primary">{previewResult.action}</span>
                      </span>
                      <span className="text-muted-foreground">Estágio: {previewResult.stage}</span>
                      <span className="text-muted-foreground tabular-nums">
                        Travas aprovadas: {previewResult.passedCount}/{previewResult.totalChecks}
                      </span>
                    </div>
                    <p className="text-muted-foreground">{previewResult.reason}</p>
                    {previewResult.message && (
                      <p className="rounded-lg bg-black/30 border border-white/[0.06] p-2.5 text-foreground leading-relaxed">
                        {previewResult.message}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ============= PAINEL DE SEGURANÇA OPERACIONAL ============= */}
      <div className="border border-white/[0.08] bg-card/80 rounded-2xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="p-2.5 rounded-xl bg-amber-500/15 text-amber-300 shrink-0">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div>
              <h4 className="text-base font-semibold text-foreground">Segurança operacional e pausas</h4>
              <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                Controle a pausa automática quando um humano assume o chat e acione pausa de emergência por conexão.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={loadingSafety}
            onClick={() => void loadSafetyOverview()}
            className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg border border-border bg-background/70 text-xs font-medium text-foreground hover:bg-white/[0.06] disabled:opacity-50 transition-colors"
          >
            <RefreshCw className={cn("w-3.5 h-3.5", loadingSafety && "animate-spin")} />
            Atualizar status
          </button>
        </div>

        {/* Sub-bloco 1: Pausa Automática ao Humano Responder */}
        <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <UserCheck className="w-4 h-4 text-primary mt-0.5 shrink-0" />
              <div>
                <p className="text-sm font-medium text-foreground">Pausa automática ao humano responder</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Silencia a IA automaticamente quando você envia uma mensagem pelo painel ou pelo celular conectado.
                </p>
              </div>
            </div>
            <Toggle
              checked={humanPause.enabled}
              onCheckedChange={(v) => setHumanPause((prev) => ({ ...prev, enabled: v }))}
              color="green"
              size="md"
              aria-label="Ativar pausa automática ao humano responder"
            />
          </div>

          {humanPause.enabled && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">Modo da pausa</label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    aria-pressed={humanPause.mode === "timed"}
                    onClick={() => setHumanPause((prev) => ({ ...prev, mode: "timed" }))}
                    className={cn(
                      "h-10 rounded-lg border text-xs font-medium transition-colors px-3",
                      humanPause.mode === "timed"
                        ? "border-primary/40 bg-primary/15 text-primary"
                        : "border-white/[0.08] bg-background/50 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Temporária (timer)
                  </button>
                  <button
                    type="button"
                    aria-pressed={humanPause.mode === "manual"}
                    onClick={() => setHumanPause((prev) => ({ ...prev, mode: "manual" }))}
                    className={cn(
                      "h-10 rounded-lg border text-xs font-medium transition-colors px-3",
                      humanPause.mode === "manual"
                        ? "border-amber-400/40 bg-amber-500/15 text-amber-200"
                        : "border-white/[0.08] bg-background/50 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Manual (até reativar)
                  </button>
                </div>
              </div>

              {humanPause.mode === "timed" && (
                <div className="space-y-1.5">
                  <label htmlFor="human-pause-minutes" className="text-xs font-medium text-foreground">
                    Duração da pausa (minutos)
                  </label>
                  <Input
                    id="human-pause-minutes"
                    type="number"
                    min={1}
                    max={1440}
                    value={humanPause.minutes}
                    onChange={(e) =>
                      setHumanPause((prev) => ({
                        ...prev,
                        minutes: Math.max(1, Math.min(1440, Number(e.target.value) || 30)),
                      }))
                    }
                    className="h-10 bg-background/60 border-white/[0.08] text-sm tabular-nums rounded-lg"
                  />
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="button"
              disabled={savingHumanPause}
              onClick={() => void applyHumanPauseConfig()}
              className="inline-flex items-center justify-center gap-2 h-9 px-4 rounded-lg border border-primary/30 bg-primary/15 text-primary hover:bg-primary/25 text-xs font-medium disabled:opacity-50 transition-colors"
            >
              {savingHumanPause && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Aplicar regra de pausa
            </button>
          </div>
        </div>

        {/* Sub-bloco 2: Pausa Global de Emergência */}
        <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <PauseCircle
                className={cn(
                  "w-4 h-4 mt-0.5 shrink-0",
                  controlOverview?.global_pause.paused ? "text-amber-300" : "text-emerald-400",
                )}
              />
              <div>
                <p className="text-sm font-medium text-foreground">Pausa global de emergência</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {controlOverview?.global_pause.paused
                    ? "Pelo menos uma conexão está com a IA silenciada no momento."
                    : "IA operando normalmente em todas as conexões ativas."}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={controlBusyKey !== null || !(controlOverview?.global_pause.instances.length)}
                onClick={() => void toggleAllEmergencyPause(true)}
                className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg border border-amber-500/30 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25 text-xs font-medium disabled:opacity-40 transition-colors"
              >
                <PauseCircle className="w-3.5 h-3.5" />
                Pausar todas
              </button>
              <button
                type="button"
                disabled={controlBusyKey !== null || !controlOverview?.global_pause.paused}
                onClick={() => void toggleAllEmergencyPause(false)}
                className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg border border-emerald-500/30 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25 text-xs font-medium disabled:opacity-40 transition-colors"
              >
                <Play className="w-3.5 h-3.5" />
                Retomar todas
              </button>
            </div>
          </div>

          {controlOverview && controlOverview.global_pause.instances.length > 0 ? (
            <div className="divide-y divide-white/[0.06] rounded-lg border border-white/[0.06] bg-background/40">
              {controlOverview.global_pause.instances.map((inst) => {
                const isBusy = controlBusyKey === `inst:${inst.instance_name}`;
                return (
                  <div
                    key={inst.instance_name}
                    className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className={cn(
                          "h-2 w-2 rounded-full shrink-0",
                          inst.paused ? "bg-amber-400" : "bg-emerald-400",
                        )}
                      />
                      <span className="font-mono text-foreground truncate">{inst.instance_name}</span>
                      <span
                        className={cn(
                          "px-2 py-0.5 rounded-md border text-xs font-medium",
                          inst.paused
                            ? "bg-amber-500/10 border-amber-500/25 text-amber-200"
                            : "bg-emerald-500/10 border-emerald-500/25 text-emerald-300",
                        )}
                      >
                        {inst.paused
                          ? inst.until
                            ? `Pausada até ${new Date(inst.until).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`
                            : "Pausada"
                          : "IA ativa"}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={isBusy || controlBusyKey === "tenant_all"}
                      onClick={() => void toggleInstanceEmergencyPause(inst)}
                      className={cn(
                        "inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border text-xs font-medium transition-colors disabled:opacity-50",
                        inst.paused
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20"
                          : "border-amber-500/30 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20",
                      )}
                    >
                      {isBusy ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : inst.paused ? (
                        <Play className="w-3.5 h-3.5" />
                      ) : (
                        <PauseCircle className="w-3.5 h-3.5" />
                      )}
                      {inst.paused ? "Retomar instância" : "Pausar instância"}
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Nenhuma conexão cadastrada neste cliente para pausa por instância.
            </p>
          )}

          {/* Sessões pausadas no momento */}
          <div className="pt-2 border-t border-white/[0.06] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">
                Conversas pausadas neste cliente ({controlOverview?.paused_sessions_count ?? 0})
              </p>
            </div>
            {controlOverview && controlOverview.paused_sessions.length > 0 ? (
              <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                {controlOverview.paused_sessions.map((sess) => {
                  const isBusy = controlBusyKey === `sess:${sess.id}`;
                  const statusLabel =
                    sess.bot_status === "paused_manual"
                      ? (showSitesControls ? "Handoff Humano / X1" : "Atendimento humano")
                      : sess.bot_status === "human_takeover"
                        ? "Pausa temporária"
                        : "Pausa manual";
                  return (
                    <div
                      key={sess.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-background/50 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-medium text-foreground truncate">
                            {sess.contact_name || sess.phone_number || sess.remote_jid || "Contato"}
                          </span>
                          <span className="px-2 py-0.5 rounded-md bg-amber-500/10 border border-amber-500/25 text-amber-200 text-xs">
                            {statusLabel}
                          </span>
                          {sess.instance_name && (
                            <span className="font-mono text-muted-foreground">{sess.instance_name}</span>
                          )}
                        </div>
                        {sess.pause_reason && (
                          <p className="text-xs text-muted-foreground truncate">{sess.pause_reason}</p>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={isBusy || !sess.remote_jid}
                        onClick={() => void resumePausedSession(sess)}
                        className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20 text-xs font-medium disabled:opacity-40 transition-colors"
                      >
                        {isBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                        Reativar IA
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">Nenhuma conversa pausada no momento.</p>
            )}
          </div>
        </div>
      </div>

      {/* ============= CLOSER AUTÔNOMO & TIMING DE PRÉVIA (somente autorizados) ============= */}
      {showCloserSection && setAutonomousCloserMode && (
        <div className="border border-white/[0.08] bg-card/80 rounded-2xl p-5 sm:p-6 space-y-5">
          <div className="flex items-start gap-3">
            <div className="p-2.5 rounded-xl bg-emerald-500/15 text-emerald-300 shrink-0">
              <Sparkles className="w-5 h-5" aria-hidden="true" />
            </div>
            <div>
              <h4 className="text-base font-semibold text-foreground">Closer Autônomo &amp; Entrega</h4>
              <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                Defina o nível de autonomia comercial deste agente e, quando aplicável, o momento e formato de entrega da prévia.
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <label htmlFor="autonomous-closer-mode" className="text-xs font-medium text-foreground">
              Modo Closer Autônomo
            </label>
            <select
              id="autonomous-closer-mode"
              value={autonomousCloserMode}
              onChange={(e) => setAutonomousCloserMode(e.target.value as AutonomousCloserMode)}
              className="w-full h-10 rounded-lg border border-white/[0.08] bg-neutral-900 px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
            >
              <option value="off">Desativado (atendimento consultivo padrão)</option>
              {(isAdmin || canUseProposals) && (
                <option value="proposal_generic">Closer de Propostas (envio automático de proposta comercial)</option>
              )}
              {showSitesControls && (
                <option value="sites_method">Sarah Closer Autônoma (Sites IA — prévia, cardápio e reunião)</option>
              )}
            </select>
          </div>

          {showSitesControls && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
              {setSitePreviewDeliveryTiming && (
                <div className="space-y-1.5">
                  <label htmlFor="site-preview-delivery-timing" className="text-xs font-medium text-foreground">
                    Quando entregar a prévia gerada
                  </label>
                  <select
                    id="site-preview-delivery-timing"
                    value={sitePreviewDeliveryTiming}
                    onChange={(e) => setSitePreviewDeliveryTiming(e.target.value as SitePreviewDeliveryTiming)}
                    className="w-full h-10 rounded-lg border border-white/[0.08] bg-neutral-900 px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
                  >
                    <option value="immediate">Imediato em horário comercial</option>
                    <option value="same_day_afternoon">Mesmo dia à tarde (Recomendado)</option>
                    <option value="next_day">Dia seguinte em horário nobre</option>
                    <option value="d_plus_2">Em 2 dias (D+2)</option>
                  </select>
                </div>
              )}

              {setSitePreviewDeliveryMode && (
                <div className="space-y-1.5">
                  <label htmlFor="site-preview-delivery-mode" className="text-xs font-medium text-foreground">
                    Modo de entrega da prévia
                  </label>
                  <select
                    id="site-preview-delivery-mode"
                    value={sitePreviewDeliveryMode}
                    onChange={(e) => setSitePreviewDeliveryMode(e.target.value as SitePreviewDeliveryMode)}
                    className="w-full h-10 rounded-lg border border-white/[0.08] bg-neutral-900 px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
                  >
                    <option value="ping_confirm">Ping confirmando antes</option>
                    <option value="direct_link">Link direto</option>
                  </select>
                </div>
              )}

              {setCloserPartnerObjectionPttEnabled && (
                <div className="sm:col-span-2 flex items-center justify-between gap-4 rounded-xl border border-white/[0.06] bg-white/[0.02] p-4">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">
                      Áudio automático único para objeção de sócio/cônjuge no WhatsApp
                    </p>
                    <p className="text-[11px] text-muted-foreground mt-0.5">
                      Envia um único áudio PTT explicativo quando o decisor mencionar que precisa alinhar com sócio ou cônjuge.
                    </p>
                  </div>
                  <Toggle
                    checked={closerPartnerObjectionPttEnabled}
                    onCheckedChange={setCloserPartnerObjectionPttEnabled}
                    color="green"
                    size="sm"
                    aria-label="Áudio automático único para objeção de sócio/cônjuge no WhatsApp"
                  />
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <SaveButton label="Salvar Configurações" onSave={onSave} disabled={saving} />
    </section>
  );
}