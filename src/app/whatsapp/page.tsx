"use client";

import { Suspense, useEffect, useState, useRef, useCallback } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Header } from "@/components/layout/header";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  Smartphone, QrCode, RefreshCw, Plus, Bot, Trash2, Link2, Loader2,
  WifiOff, User, CheckCircle2, XCircle, Copy, Sparkles, Stethoscope,
  Shield, ShieldCheck, ShieldOff, X, ChevronDown, Settings2, ArrowRightLeft,
} from "lucide-react";
import { InstagramIcon as Instagram } from "@/components/instagram/instagram-icon";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { toast as sonnerToast } from "sonner";
import { confirmAction } from "@/components/ui/confirm-dialog";
import styles from "./whatsapp.module.css";
import { cn } from "@/lib/utils";
import { useClientSession } from "@/lib/use-session";
import { InstagramConnectionTab } from "@/components/instagram/instagram-connection-tab";
import { isInstagramProviderClient } from "@/components/instagram/types";
import { PersonalModePanel, type PersonalInboundMode } from "@/components/whatsapp/personal-mode-panel";

const STATUS_CONFIG: Record<string, { label: string; color: string; bg: string }> = {
  open: { label: "Conectado", color: "text-green-400", bg: "bg-green-500/10 border-green-500/20" },
  close: { label: "Desconectado", color: "text-red-400", bg: "bg-red-500/10 border-red-500/20" },
  connecting: { label: "Conectando", color: "text-yellow-400", bg: "bg-yellow-500/10 border-yellow-500/20" },
  disconnected: { label: "Desconectado", color: "text-orange-400", bg: "bg-orange-500/10 border-orange-500/20" },
  error: { label: "Falha na consulta", color: "text-orange-400", bg: "bg-orange-500/10 border-orange-500/20" },
  unknown: { label: "Não verificado", color: "text-orange-400", bg: "bg-orange-500/10 border-orange-500/20" },
};

type ProxySummary = {
  auto_proxy: boolean;
  mode: "pool_assigned" | "manual" | "vps_fallback" | "direct";
  protected: boolean;
  waiting_rotation: boolean;
  last_fallback_reason?: string | null;
};

type InstanceData = {
  id: string;
  instance_name: string;
  agent_id: number;
  status: string;
  provider?: string;
  phone_number_id?: string | null;
  provider_config?: any;
  proxy_summary?: ProxySummary;
  inbound_mode?: PersonalInboundMode;
  is_personal_mode?: boolean;
};

// ============================================================
// Gerador local de QR Code (SVG Data URL, EC-L, Byte mode, v1..v15)
// Evita vazar tokens de pareamento WhatsApp para serviços externos.
// ============================================================
const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
})();

function qrGfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
}

function qrRsPoly(ecLen: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecLen; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = QR_GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= qrGfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function qrRsEncode(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = qrRsPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= qrGfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

// [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] para EC-L v1..v15
const QR_L_SPECS: ReadonlyArray<[number, number, number, number, number]> = [
  [7, 1, 19, 0, 0],
  [10, 1, 34, 0, 0],
  [15, 1, 55, 0, 0],
  [20, 1, 80, 0, 0],
  [26, 1, 108, 0, 0],
  [18, 2, 68, 0, 0],
  [20, 2, 78, 0, 0],
  [24, 2, 97, 0, 0],
  [30, 2, 116, 0, 0],
  [18, 2, 68, 2, 69],
  [20, 4, 81, 0, 0],
  [24, 2, 92, 2, 93],
  [26, 4, 107, 0, 0],
  [30, 3, 115, 1, 116],
  [22, 5, 87, 1, 88],
];

const QR_ALIGN_CENTERS: ReadonlyArray<ReadonlyArray<number>> = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
];

function qrFormatBits(mask: number): number {
  // EC-L = 01
  const data = (1 << 3) | mask;
  let rem = data << 10;
  const gen = 0x537;
  for (let i = 14; i >= 10; i--) {
    if (rem & (1 << i)) rem ^= gen << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function qrVersionBits(version: number): number {
  let rem = version << 12;
  const gen = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if (rem & (1 << i)) rem ^= gen << (i - 12);
  }
  return (version << 12) | rem;
}

function encodeQrSvgDataUrl(raw: string): string {
  const bytes = new TextEncoder().encode(raw);
  let version = -1;
  for (let v = 1; v <= QR_L_SPECS.length; v++) {
    const [, g1b, g1d, g2b, g2d] = QR_L_SPECS[v - 1];
    const totalDataBytes = g1b * g1d + g2b * g2d;
    const countBits = v <= 9 ? 8 : 16;
    const headerBits = 4 + countBits;
    const neededBits = headerBits + bytes.length * 8;
    if (neededBits <= totalDataBytes * 8) {
      version = v;
      break;
    }
  }
  if (version === -1) {
    // Fallback seguro sem chamadas externas caso payload exceda 520 bytes
    return "";
  }

  const [ecLen, g1b, g1d, g2b, g2d] = QR_L_SPECS[version - 1];
  const totalDataBytes = g1b * g1d + g2b * g2d;
  const bitBuf: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bitBuf.push((val >> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalDataBytes * 8;
  const termLen = Math.min(4, maxBits - bitBuf.length);
  pushBits(0, termLen);
  while (bitBuf.length % 8 !== 0) bitBuf.push(0);
  const dataBytes = new Uint8Array(totalDataBytes);
  let byteIdx = 0;
  for (let i = 0; i < bitBuf.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bitBuf[i + j];
    dataBytes[byteIdx++] = v;
  }
  const pads = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < totalDataBytes) {
    dataBytes[byteIdx++] = pads[padIdx++ & 1];
  }

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let b = 0; b < g1b; b++) {
    const blk = dataBytes.slice(offset, offset + g1d);
    offset += g1d;
    dataBlocks.push(blk);
    ecBlocks.push(qrRsEncode(blk, ecLen));
  }
  for (let b = 0; b < g2b; b++) {
    const blk = dataBytes.slice(offset, offset + g2d);
    offset += g2d;
    dataBlocks.push(blk);
    ecBlocks.push(qrRsEncode(blk, ecLen));
  }

  const interleaved: number[] = [];
  const maxDataLen = Math.max(g1d, g2d);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) interleaved.push(blk[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const ec of ecBlocks) interleaved.push(ec[i]);
  }

  const size = version * 4 + 17;
  const modules: number[][] = Array.from({ length: size }, () => Array(size).fill(-1));
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));

  const setMod = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r][c] = dark ? 1 : 0;
      isFunc[r][c] = true;
    }
  };

  const drawFinder = (tr: number, tc: number) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = tr + r;
        const cc = tc + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const inBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const inInner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        setMod(rr, cc, inOuter && (inBorder || inInner));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setMod(6, i, i % 2 === 0);
    setMod(i, 6, i % 2 === 0);
  }

  const centers = QR_ALIGN_CENTERS[version - 1];
  for (const r of centers) {
    for (const c of centers) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setMod(r + dr, c + dc, dark);
        }
      }
    }
  }

  setMod(size - 8, 8, true); // dark module

  // Reserva bits de formato
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      isFunc[8][i] = true;
      isFunc[i][8] = true;
    }
  }
  for (let i = 0; i < 8; i++) {
    isFunc[8][size - 1 - i] = true;
    if (i < 7) isFunc[size - 1 - i][8] = true;
  }

  if (version >= 7) {
    const vBits = qrVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = (i % 3) + size - 11;
      setMod(a, b, bit);
      setMod(b, a, bit);
    }
  }

  // Coloca os dados em zigue-zague
  let totalBitsIdx = 0;
  const totalDataBits = interleaved.length * 8;
  let dirUp = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = dirUp ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (isFunc[r][c]) continue;
        let bit = false;
        if (totalBitsIdx < totalDataBits) {
          bit = ((interleaved[totalBitsIdx >> 3] >> (7 - (totalBitsIdx & 7))) & 1) === 1;
          totalBitsIdx++;
        }
        modules[r][c] = bit ? 1 : 0;
      }
    }
    dirUp = !dirUp;
  }

  const maskFn = (mask: number, r: number, c: number): boolean => {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    }
  };

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid: number[][] = modules;

  for (let m = 0; m < 8; m++) {
    const g = modules.map((row, r) =>
      row.map((val, c) => (isFunc[r][c] ? val : val ^ (maskFn(m, r, c) ? 1 : 0))),
    );
    const fmt = qrFormatBits(m);
    for (let i = 0; i < 15; i++) {
      const bit = (fmt >> i) & 1;
      if (i < 6) g[8][i] = bit;
      else if (i < 8) g[8][i + 1] = bit;
      else g[8][size - 15 + i] = bit;

      if (i < 8) g[size - 1 - i][8] = bit;
      else if (i < 9) g[15 - i][8] = bit;
      else g[14 - i][8] = bit;
    }
    let score = 0;
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (g[r][c] === g[r][c - 1]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (g[r][c] === g[r - 1][c]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const s = g[r][c] + g[r][c + 1] + g[r + 1][c] + g[r + 1][c + 1];
        if (s === 0 || s === 4) score += 3;
      }
    }
    if (score < bestScore) {
      bestScore = score;
      bestMask = m;
      bestGrid = g;
    }
  }
  void bestMask;

  const quiet = 4;
  const totalSize = size + quiet * 2;
  let path = "";
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (bestGrid[r][c] === 1) {
        path += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalSize} ${totalSize}" shape-rendering="crispEdges"><rect width="${totalSize}" height="${totalSize}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function resolveQrImageSrc(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("data:image/")) return trimmed;
  return encodeQrSvgDataUrl(trimmed);
}

type CloudForm = {
  instance_name: string;
  phone_number_id: string;
  access_token: string;
  business_account_id: string;
  verify_token: string;
  app_secret: string;
  graph_version: string;
  agent_id: number;
};

type TrustedChannelCheckId =
  | "wa_business"
  | "sharp_photo"
  | "coherent_bio"
  | "privacy_signals"
  | "warmup_rhythm";

interface TrustedChannelCheckItem {
  id: TrustedChannelCheckId;
  title: string;
  description: string;
}

function getTrustedChannelChecklistItems(isRealAdmin: boolean): ReadonlyArray<TrustedChannelCheckItem> {
  return [
    {
      id: "wa_business",
      title: "WhatsApp Business ativo",
      description:
        "Use o aplicativo WhatsApp Business (em vez do pessoal comum) com nome comercial e categoria da empresa configurados.",
    },
    {
      id: "sharp_photo",
      title: "Foto profissional nítida",
      description:
        "Logo bem enquadrado ou foto real nítida do responsável/equipe transmite credibilidade imediata no primeiro contato.",
    },
    {
      id: "coherent_bio",
      title: "Bio coerente com a empresa/nicho",
      description: isRealAdmin
        ? "Informe claramente o serviço, horário e região de atendimento — vale para qualquer operação (Academia, Clínicas, Serviços Locais ou Sarah / Sites)."
        : "Informe claramente o serviço, horário e região de atendimento — vale para qualquer operação (Academia, Clínicas, Serviços Locais ou E-commerce).",
    },
    {
      id: "privacy_signals",
      title: "Visto por último e confirmação de leitura consistentes",
      description:
        "Mantenha visto por último/online e confirmações de leitura coerentes com atendimento humano real para evitar desconfiança ou sinal de automação.",
    },
    {
      id: "warmup_rhythm",
      title: "Aquecimento gradual antes de campanhas",
      description:
        "Antes de disparar em escala, mantenha conversas orgânicas diárias e respeite os limites de envio do número.",
    },
  ];
}

function WhatsAppPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialTab = searchParams.get("tab") === "instagram" ? "instagram" : "whatsapp";
  const [activeChannelTab, setActiveChannelTab] = useState<"whatsapp" | "instagram">(initialTab);
  const { clientId, session } = useClientSession();
  const canManageAutoProxy = Boolean(session?.isAdmin) && !session?.impersonating;
  const trustedChannelChecklistItems = getTrustedChannelChecklistItems(canManageAutoProxy);
  const [connections, setConnections] = useState<InstanceData[]>([]);
  const [instagramConnectionsCount, setInstagramConnectionsCount] = useState(0);
  const [agents, setAgents] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<Record<string, boolean>>({});
  const [qrCodes, setQrCodes] = useState<Record<string, string>>({});
  const [statusMap, setStatusMap] = useState<Record<string, { state: string; owner?: string; profileName?: string }>>({});
  const statusMapRef = useRef(statusMap);
  const [novaInstancia, setNovaInstancia] = useState("");
  const [createAutoProxy, setCreateAutoProxy] = useState(true);
  const [hotswapOld, setHotswapOld] = useState<string | null>(null);
  const [hotswapNew, setHotswapNew] = useState("");
  const [hotswapBusy, setHotswapBusy] = useState(false);
  const [personalDialogState, setPersonalDialogState] = useState<{
    open: boolean;
    instanceName: string | null;
  }>({ open: false, instanceName: null });
  const connectionsRef = useRef(connections);
  const [trustedChecklist, setTrustedChecklist] = useState<Record<TrustedChannelCheckId, boolean>>({
    wa_business: false,
    sharp_photo: false,
    coherent_bio: false,
    privacy_signals: false,
    warmup_rhythm: false,
  });
  useEffect(() => { statusMapRef.current = statusMap; }, [statusMap]);

  useEffect(() => {
    try {
      const storageKey = `trusted_channel_checklist:${clientId || "default"}`;
      const raw = window.localStorage.getItem(storageKey);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Partial<Record<TrustedChannelCheckId, unknown>>;
        setTrustedChecklist({
          wa_business: Boolean(record.wa_business),
          sharp_photo: Boolean(record.sharp_photo),
          coherent_bio: Boolean(record.coherent_bio),
          privacy_signals: Boolean(record.privacy_signals),
          warmup_rhythm: Boolean(record.warmup_rhythm),
        });
      }
    } catch {
      // Silencioso em ambientes sem localStorage disponível
    }
  }, [clientId]);

  const toggleTrustedCheck = (itemId: TrustedChannelCheckId) => {
    setTrustedChecklist((prev) => {
      const next: Record<TrustedChannelCheckId, boolean> = {
        ...prev,
        [itemId]: !prev[itemId],
      };
      try {
        const storageKey = `trusted_channel_checklist:${clientId || "default"}`;
        window.localStorage.setItem(storageKey, JSON.stringify(next));
      } catch {
        // Persistência local opcional — nunca bloqueia o usuário
      }
      return next;
    });
  };

  const completedChecklistCount = trustedChannelChecklistItems.filter(
    (item) => trustedChecklist[item.id],
  ).length;

  // === WHATSAPP CLOUD API (Meta oficial) ===
  const [cloudOpen, setCloudOpen] = useState<null | string>(null); // null=fechado, ""=criar, "<name>"=editar
  const [cloudSaving, setCloudSaving] = useState(false);
  const [cloudTesting, setCloudTesting] = useState(false);
  const [cloudMsg, setCloudMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [cloudForm, setCloudForm] = useState<CloudForm>({
    instance_name: "",
    phone_number_id: "",
    access_token: "",
    business_account_id: "",
    verify_token: "",
    app_secret: "",
    graph_version: "v21.0",
    agent_id: 1,
  });

  const openCloudDialog = async (instanceName?: string) => {
    setCloudMsg(null);
    if (!instanceName) {
      setCloudForm({
        instance_name: "",
        phone_number_id: "",
        access_token: "",
        business_account_id: "",
        verify_token: "",
        app_secret: "",
        graph_version: "v21.0",
        agent_id: 1,
      });
      setCloudOpen("");
      return;
    }
    try {
      const r = await fetch(`/api/whatsapp/cloud?instance=${encodeURIComponent(instanceName)}`);
      const d = await r.json();
      if (d.success) {
        const c = d.connection.config || {};
        setCloudForm({
          instance_name: d.connection.instance_name,
          phone_number_id: c.phone_number_id || "",
          access_token: c.access_token_preview || "",
          business_account_id: c.business_account_id || "",
          verify_token: c.verify_token || "",
          app_secret: c.app_secret_preview || "",
          graph_version: c.graph_version || "v21.0",
          agent_id: d.connection.agent_id || 1,
        });
        setCloudOpen(instanceName);
      } else {
        sonnerToast.error(d.error || "Erro ao carregar configuração");
      }
    } catch (e: any) {
      sonnerToast.error("Erro: " + e.message);
    }
  };

  const saveCloud = async () => {
    if (!cloudForm.instance_name.trim() || !cloudForm.phone_number_id.trim() || !cloudForm.access_token.trim()) {
      setCloudMsg({ kind: "err", text: "Nome da conexão, phone_number_id e access_token são obrigatórios." });
      return;
    }
    setCloudSaving(true);
    setCloudMsg(null);
    try {
      const r = await fetch("/api/whatsapp/cloud", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save",
          instanceName: cloudForm.instance_name.trim(),
          agent_id: Number(cloudForm.agent_id) || 1,
          config: {
            phone_number_id: cloudForm.phone_number_id.trim(),
            access_token: cloudForm.access_token.trim(),
            business_account_id: cloudForm.business_account_id.trim(),
            verify_token: cloudForm.verify_token.trim(),
            app_secret: cloudForm.app_secret.trim(),
            graph_version: cloudForm.graph_version.trim() || "v21.0",
          },
        }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao salvar");
      setCloudMsg({ kind: "ok", text: "Conexão Cloud salva. Agora clique em Testar pra validar o token." });
      await loadData();
    } catch (e: any) {
      setCloudMsg({ kind: "err", text: e.message });
    } finally {
      setCloudSaving(false);
    }
  };

  const testCloud = async () => {
    if (!cloudForm.instance_name.trim()) return;
    setCloudTesting(true);
    setCloudMsg(null);
    try {
      const r = await fetch("/api/whatsapp/cloud", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "test", instanceName: cloudForm.instance_name.trim() }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha no teste");
      setCloudMsg({
        kind: "ok",
        text: `✓ Token válido. Número: ${d.info?.display_phone_number || "?"} · Verified: ${d.info?.verified_name || "—"} · Tier: ${d.info?.messaging_limit_tier || "—"}`,
      });
    } catch (e: any) {
      setCloudMsg({ kind: "err", text: "Falha: " + e.message });
    } finally {
      setCloudTesting(false);
    }
  };

  const deleteCloud = async () => {
    if (!cloudForm.instance_name.trim()) return;
    const confirmed = await confirmAction({
      title: "Excluir conexão Cloud",
      description: `Apagar a conexão Cloud "${cloudForm.instance_name}"?`,
      confirmLabel: "Apagar",
      variant: "destructive",
    });
    if (!confirmed) return;
    setCloudSaving(true);
    try {
      const res = await fetch("/api/whatsapp/cloud", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", instanceName: cloudForm.instance_name.trim() }),
      });
      const data = (await res.json().catch(() => null)) as { success?: boolean; error?: string } | null;
      if (!res.ok || data?.success === false) {
        throw new Error(data?.error || `Erro ao apagar conexão Cloud (${res.status})`);
      }
      sonnerToast.success("Conexão Cloud apagada.");
      setCloudOpen(null);
      await loadData();
    } catch (err: unknown) {
      sonnerToast.error(err instanceof Error ? err.message : "Erro ao apagar conexão Cloud.");
    } finally {
      setCloudSaving(false);
    }
  };

  // === NGROK / URL PÚBLICA ===
  const [publicUrl, setPublicUrl] = useState("");
  const [ngrokInput, setNgrokInput] = useState("");
  const [ngrokSaving, setNgrokSaving] = useState(false);
  const [ngrokDetecting, setNgrokDetecting] = useState(false);
  const [ngrokResult, setNgrokResult] = useState<{ success: boolean; webhookUrl?: string; results?: any[] } | null>(null);
  // Ngrok/túnel é config rara — accordion fechado por default. Cliente leigo
  // não precisa pensar nisso pra escanear QR. Só abre se quiser mexer.
  const [ngrokExpanded, setNgrokExpanded] = useState(false);

  useEffect(() => { connectionsRef.current = connections; }, [connections]);

  // ============================================================
  // PROXY (anti-ban) — por instância
  // ============================================================
  type ProxyConfig = {
    enabled: boolean;
    host?: string;
    port?: string;
    protocol?: "http" | "https" | "socks4" | "socks5";
    username?: string;
    password?: string;
  };
  const [proxyMap, setProxyMap] = useState<Record<string, ProxyConfig>>({});
  const [proxyOpen, setProxyOpen] = useState<string | null>(null); // instanceName
  const [proxyForm, setProxyForm] = useState<ProxyConfig>({ enabled: true, protocol: "http" });
  const [proxySaving, setProxySaving] = useState(false);
  const [proxyMsg, setProxyMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const loadProxy = async (instanceName: string): Promise<ProxyConfig | null> => {
    try {
      const r = await fetch(`/api/whatsapp/proxy?instance=${encodeURIComponent(instanceName)}`, { cache: "no-store" });
      const d = await r.json();
      if (d.success) {
        // Evolution v2 retorna `{ enabled, host, port, protocol, username, password }`
        // OU às vezes embrulha em `proxy: {...}`. Cobre os dois.
        const cfg: ProxyConfig = d.proxy?.proxy || d.proxy || { enabled: false };
        setProxyMap(prev => ({ ...prev, [instanceName]: cfg }));
        return cfg;
      }
    } catch { }
    return null;
  };

  const openProxyDialog = async (instanceName: string) => {
    setProxyOpen(instanceName);
    setProxyMsg(null);
    const loaded = await loadProxy(instanceName);
    const cur = loaded || proxyMap[instanceName];
    setProxyForm({
      enabled: true,
      host: cur?.host || "",
      port: cur?.port ? String(cur.port) : "",
      protocol: cur?.protocol || "http",
      username: cur?.username || "",
      password: cur?.password || "",
    });
  };

  const saveProxy = async () => {
    if (!proxyOpen) return;
    if (!proxyForm.host?.trim() || !proxyForm.port?.toString().trim()) {
      setProxyMsg({ type: "err", text: "Host e porta são obrigatórios." });
      return;
    }
    setProxySaving(true);
    setProxyMsg(null);
    try {
      const r = await fetch("/api/whatsapp/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instanceName: proxyOpen,
          host: proxyForm.host.trim(),
          port: String(proxyForm.port).trim(),
          protocol: proxyForm.protocol || "http",
          username: proxyForm.username || "",
          password: proxyForm.password || "",
        }),
      });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao aplicar proxy");
      setProxyMsg({ type: "ok", text: "Proxy aplicado com sucesso! A instância vai sair pela rota configurada." });
      await loadProxy(proxyOpen);
    } catch (err: any) {
      setProxyMsg({ type: "err", text: err.message });
    } finally {
      setProxySaving(false);
    }
  };

  const removeProxy = async () => {
    if (!proxyOpen) return;
    const confirmed = await confirmAction({
      title: "Remover proxy",
      description: "Remover o proxy desta instância? Ela vai voltar a sair pelo IP do servidor.",
      confirmLabel: "Remover",
      variant: "destructive",
    });
    if (!confirmed) return;
    setProxySaving(true);
    setProxyMsg(null);
    try {
      const r = await fetch(`/api/whatsapp/proxy?instance=${encodeURIComponent(proxyOpen)}`, { method: "DELETE" });
      const d = await r.json();
      if (!d.success) throw new Error(d.error || "Falha ao remover");
      setProxyForm({ enabled: false, protocol: "http", host: "", port: "", username: "", password: "" });
      setProxyMap(prev => ({ ...prev, [proxyOpen]: { enabled: false } }));
      setProxyMsg({ type: "ok", text: "Proxy removido. A instância voltou a usar o IP padrão." });
    } catch (err: any) {
      setProxyMsg({ type: "err", text: err.message });
    } finally {
      setProxySaving(false);
    }
  };

  // Abre o dialog manual de proxy para o Admin (sem N+1 na listagem inicial).

  // Check status de uma instancia na Evolution API
  const checkStatus = useCallback(async (instanceName: string) => {
    try {
      const res = await fetch(`/api/whatsapp?instance=${instanceName}`);
      const data = await res.json();
      let state = (data.state || data.instance?.state || "unknown").toLowerCase();

      // Normalização
      if (state === "connected") state = "open";
      if (state === "disconnected") state = "close";

      const owner = data.data?.instance?.owner || data.data?.owner || null;
      const profileName = data.data?.instance?.profileName || data.data?.profileName || null;

      // Estado igual ao anterior → nem atualiza estado nem bate no banco
      // (o poll roda a cada 15s por instância; sem isso é 1 UPDATE ocioso por tick).
      if (statusMapRef.current[instanceName]?.state === state) return;
      const nextEntry = { state, owner, profileName };
      statusMapRef.current = { ...statusMapRef.current, [instanceName]: nextEntry };
      setStatusMap(prev => ({ ...prev, [instanceName]: nextEntry }));

      // Persiste status no servidor — escopado por client_id na sessão
      if (state === "open" || state === "close") {
        await fetch("/api/instances", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ instance_name: instanceName, status: state }),
        }).catch(() => { });
      }
    } catch {
      const errEntry = { state: "error" };
      statusMapRef.current = { ...statusMapRef.current, [instanceName]: errEntry };
      setStatusMap(prev => ({ ...prev, [instanceName]: errEntry }));
    }
  }, []);

  // Load URL pública salva
  const loadPublicUrl = async () => {
    try {
      const res = await fetch("/api/config/ngrok");
      const data = await res.json();
      if (data.url) {
        setPublicUrl(data.url);
        setNgrokInput(data.url);
      }
    } catch { }
  };

  // Salvar URL + Registrar webhooks
  const handleSaveNgrok = async (forcedUrl?: string) => {
    const targetUrl = forcedUrl || ngrokInput.trim();
    if (!targetUrl) {
      sonnerToast.error("Digite uma URL válida");
      return;
    }

    setNgrokSaving(true);
    setNgrokResult(null);
    try {
      const res = await fetch("/api/config/ngrok", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: targetUrl }),
      });
      const data = await res.json();
      if (data.success) {
        setPublicUrl(data.url);
        setNgrokInput(data.url);
        setNgrokResult({
          success: true,
          webhookUrl: data.webhookUrl,
          results: data.webhookResults,
        });
      } else {
        setNgrokResult({ success: false });
        sonnerToast.error("Erro: " + data.error);
      }
    } catch (err: any) {
      sonnerToast.error("Erro: " + err.message);
    } finally {
      setNgrokSaving(false);
    }
  };

  // Auto-detectar via API local
  const handleDetectNgrok = async () => {
    setNgrokDetecting(true);
    try {
      const res = await fetch("/api/config/ngrok?detect=true");
      const data = await res.json();
      if (data.success && data.detected) {
        setNgrokInput(data.url);
        // Já salva automaticamente para facilitar
        handleSaveNgrok(data.url);
      } else {
        sonnerToast.error("Não foi possível detectar um túnel Ngrok rodando localmente. Certifique-se de que o Ngrok está aberto.");
      }
    } catch (err: any) {
      sonnerToast.error("Erro na detecção: " + err.message);
    } finally {
      setNgrokDetecting(false);
    }
  };

  // Load tudo (connections + agents + status) via BFF seguro
  const loadData = useCallback(async () => {
    if (!clientId) return;
    try {
      setLoading(true);
      const res = await fetch("/api/instances?include_agents=1&scope=tenant&channel=all", { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        console.error("[WhatsApp] Falha ao carregar conexões:", data?.error || res.status);
        setConnections([]);
        setInstagramConnectionsCount(0);
        return;
      }
      const allConns: InstanceData[] = Array.isArray(data.instances) ? data.instances : [];
      const waConns = allConns.filter((c) => !isInstagramProviderClient(c.provider));
      const igConns = allConns.filter((c) => isInstagramProviderClient(c.provider));
      setConnections(waConns);
      setInstagramConnectionsCount(igConns.length);
      waConns.forEach((c: { instance_name: string }) => checkStatus(c.instance_name));
      if (Array.isArray(data.agents)) setAgents(data.agents);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  }, [clientId]);

  useEffect(() => {
    const tabParam = searchParams.get("tab");
    if (tabParam === "instagram") {
      setActiveChannelTab("instagram");
    } else if (tabParam === "whatsapp") {
      setActiveChannelTab("whatsapp");
    }
    if (searchParams.get("connected") === "1") {
      setToast({ kind: "ok", text: "Conta Instagram conectada com sucesso via Login Oficial!" });
      const timer = setTimeout(() => setToast(null), 6000);
      return () => clearTimeout(timer);
    }
  }, [searchParams]);

  const handleSelectChannelTab = (nextTab: "whatsapp" | "instagram") => {
    setActiveChannelTab(nextTab);
    router.replace(nextTab === "instagram" ? "/whatsapp?tab=instagram" : "/whatsapp", { scroll: false });
  };

  // Roda apenas uma vez no mount (e quando clientId muda)
  useEffect(() => {
    loadData();
    loadPublicUrl();
  }, [loadData]);

  // Polling de status: checa a cada 15s usando ref (pausa em abas ocultas; somente WhatsApp)
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const poll = () => {
      connectionsRef.current
        .filter((c) => !isInstagramProviderClient(c.provider))
        .forEach((c) => checkStatus(c.instance_name));
    };

    const start = () => {
      if (timer === null) {
        timer = setInterval(() => {
          if (!document.hidden) poll();
        }, 15000);
      }
    };

    const stop = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        poll();
        start();
      }
    };

    if (!document.hidden) start();
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      stop();
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [checkStatus]);

  // ============================================================
  // AUTO-SYNC do webhook: assim que a instância fica "open"
  // (depois do QR escaneado), registramos o webhook automaticamente
  // pra não precisar clicar em nada. Cada instância só auto-sincroniza
  // UMA vez por sessão (memória) — o usuário pode forçar re-sync com
  // o botão manual.
  // ============================================================
  const autoSyncedRef = useRef<Set<string>>(new Set());
  // Toast leve no rodapé pra dar feedback do auto-sync (sem interromper o fluxo)
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    Object.entries(statusMap).forEach(async ([instanceName, info]) => {
      if (info?.state !== "open") return;
      if (autoSyncedRef.current.has(instanceName)) return;
      autoSyncedRef.current.add(instanceName);
      try {
        const res = await fetch("/api/webhooks/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ instanceName, appUrl: window.location.origin }),
        });
        const data = await res.json();
        if (data.success) {
          setToast({ kind: "ok", text: `🔗 Webhook sincronizado automaticamente em "${instanceName}"` });
          setTimeout(() => setToast(null), 5000);
        } else {
          setToast({ kind: "err", text: `Auto-sync falhou em "${instanceName}": ${data.error}` });
          setTimeout(() => setToast(null), 8000);
          autoSyncedRef.current.delete(instanceName); // permite tentar de novo
        }
      } catch (err: any) {
        autoSyncedRef.current.delete(instanceName);
      }
      // Ao conectar, o servidor vincula um Agente de IA automaticamente
      // (auto-link-agent). Recarrega as conexões pra o select "Agente
      // Operando" já mostrar o agente certo sem precisar dar F5.
      setTimeout(() => { loadData(); }, 3500);
    });
  }, [statusMap, loadData]);

  const handleCreate = async () => {
    if (!novaInstancia || novaInstancia.includes(" ")) {
      sonnerToast.error("Digite um nome para a instância (sem espaços)");
      return;
    }

    const sessRes = await fetch("/api/auth/session");
    const session = await sessRes.json();
    const clientId = session?.clientId;
    if (!clientId) {
      sonnerToast.error("Sessão inválida");
      return;
    }

    const res = await fetch("/api/instances", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        raw_name: novaInstancia,
        ...(canManageAutoProxy ? { auto_proxy: createAutoProxy } : {}),
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      sonnerToast.error(data?.error || "Erro ao criar instância");
      return;
    }

    setNovaInstancia("");
    setCreateAutoProxy(true);
    loadData();
  };

  const handleToggleAutoProxy = async (instanceName: string, nextValue: boolean) => {
    setActionLoading(prev => ({ ...prev, [`${instanceName}_auto_proxy`]: true }));
    try {
      const res = await fetch("/api/instances", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instance_name: instanceName, auto_proxy: nextValue }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        sonnerToast.error(data?.error || "Erro ao atualizar proxy automático");
        return;
      }
      await loadData();
    } catch (err: any) {
      sonnerToast.error("Erro: " + (err?.message || "falha ao atualizar proxy"));
    } finally {
      setActionLoading(prev => ({ ...prev, [`${instanceName}_auto_proxy`]: false }));
    }
  };

  const handleConnect = async (instanceName: string) => {
    setActionLoading(prev => ({ ...prev, [instanceName]: true }));
    try {
      const res = await fetch("/api/whatsapp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "connect", instanceName })
      });
      const data = await res.json();

      if (data.success) {
        // Evolution v2 retorna code (QR raw string) ou pairingCode
        if (data.qrCode) {
          setQrCodes(prev => ({ ...prev, [instanceName]: data.qrCode }));
        } else if (data.fullData?.code) {
          setQrCodes(prev => ({ ...prev, [instanceName]: data.fullData.code }));
        }
        setStatusMap(prev => ({ ...prev, [instanceName]: { state: "connecting" } }));
        // Recarrega conexoes caso a instancia tenha sido criada
        loadData();
      } else {
        sonnerToast.error("Erro ao conectar: " + (data.error || "Desconhecido"));
      }
    } catch (err) {
      console.error(err);
      sonnerToast.error("Erro de conexão: " + (err as Error).message);
    } finally {
      setActionLoading(prev => ({ ...prev, [instanceName]: false }));
    }
  };

  const handleRestart = async (instanceName: string) => {
    setActionLoading(prev => ({ ...prev, [`${instanceName}_restart`]: true }));
    try {
      const res = await fetch("/api/whatsapp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "restart", instanceName })
      });
      const data = await res.json();

      if (data.success) {
        // Se reiniciou, gerar novo QR para reconectar
        if (data.qrCode) {
          setQrCodes(prev => ({ ...prev, [instanceName]: data.qrCode }));
        }
        setStatusMap(prev => ({ ...prev, [instanceName]: { state: "connecting" } }));
      } else {
        sonnerToast.error("Erro ao reiniciar: " + (data.error || "Desconhecido"));
      }
    } catch (err) {
      console.error(err);
      sonnerToast.error("Erro ao reiniciar: " + (err as Error).message);
    } finally {
      setActionLoading(prev => ({ ...prev, [`${instanceName}_restart`]: false }));
    }
  };

  const handleLogout = async (instanceName: string) => {
    setActionLoading(prev => ({ ...prev, [instanceName]: true }));
    try {
      await fetch("/api/whatsapp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "logout", instanceName }),
      });
      setStatusMap(prev => ({ ...prev, [instanceName]: { state: "close" } }));
      setQrCodes(prev => ({ ...prev, [instanceName]: "" }));
    } catch (err) {
      console.error(err);
    } finally {
      setActionLoading(prev => ({ ...prev, [instanceName]: false }));
    }
  };

  const handleDelete = async (instanceName: string) => {
    // PASSO 1: confirmação básica — modo PRESERVAR mensagens é o padrão
    // (recomendado pra quem vai reconectar o mesmo número depois).
    const confirmed = await confirmAction({
      title: `Apagar instância "${instanceName}"`,
      description:
        `MODO PADRÃO (recomendado):\n` +
        `  ✓ Remove a instância da Evolution VPS\n` +
        `  ✓ Remove a instância do sistema\n` +
        `  ✓ PRESERVA todas as mensagens — quando você reconectar o mesmo número, o histórico volta a aparecer\n\n` +
        `Confirmar?`,
      confirmLabel: "Continuar",
      variant: "destructive",
    });
    if (!confirmed) return;

    // PASSO 2: opt-in pra purge total
    const purgeAll = await confirmAction({
      title: "Zerar histórico de mensagens?",
      description:
        `Quer ZERAR TUDO?\n\n` +
        `Apagar TAMBÉM todas as mensagens dessa instância (irreversível) ou manter o histórico (recomendado)?`,
      confirmLabel: "Apagar tudo",
      cancelLabel: "Manter histórico",
      variant: "destructive",
    });

    setActionLoading(prev => ({ ...prev, [instanceName]: true }));
    try {
      const res = await fetch("/api/whatsapp/instance/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instanceName, force: true, purgeMessages: purgeAll }),
      });
      const d = await res.json();
      if (!d.ok) throw new Error(d.error || d.message || "Falha ao apagar");
      const dd = d.deleted || {};
      sonnerToast.success(
        `Instância excluída. ` +
        (purgeAll
          ? `Mensagens apagadas: ${dd.chats || 0} · Sessões: ${dd.sessions || 0} · Logs: ${dd.logs || 0}`
          : `Mensagens preservadas: ${dd.preserved_chats || 0} · Sessões: ${dd.preserved_sessions || 0}`) +
        (d.evolution ? "" : " (Evolution VPS não respondeu, mas o sistema foi atualizado)"),
      );
      setQrCodes(prev => {
        const copy = { ...prev };
        delete copy[instanceName];
        return copy;
      });
      loadData();
    } catch (err: any) {
      sonnerToast.error("Erro ao excluir: " + err.message);
    } finally {
      setActionLoading(prev => ({ ...prev, [instanceName]: false }));
    }
  };

  const updateAgentMapping = async (instanceName: string, agentId: string) => {
    const res = await fetch("/api/instances", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instance_name: instanceName, agent_id: Number(agentId) }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.ok) {
      sonnerToast.error(json?.error || "Erro ao vincular agente");
      return;
    }
    loadData();
  };

  const handleChangeInstanceInboundMode = async (
    instanceName: string,
    nextMode: PersonalInboundMode,
  ) => {
    const currentConn = connections.find((c) => c.instance_name === instanceName);
    const previousMode: PersonalInboundMode =
      currentConn?.inbound_mode === "personal_leads_only" || currentConn?.is_personal_mode
        ? "personal_leads_only"
        : "open";
    if (previousMode === nextMode) return;

    setActionLoading((prev) => ({ ...prev, [`${instanceName}_inbound_mode`]: true }));
    setConnections((prev) =>
      prev.map((c) =>
        c.instance_name === instanceName
          ? { ...c, inbound_mode: nextMode, is_personal_mode: nextMode === "personal_leads_only" }
          : c,
      ),
    );

    try {
      const res = await fetch("/api/instances", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instance_name: instanceName, inbound_mode: nextMode }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.ok === false) {
        setConnections((prev) =>
          prev.map((c) =>
            c.instance_name === instanceName
              ? { ...c, inbound_mode: previousMode, is_personal_mode: previousMode === "personal_leads_only" }
              : c,
          ),
        );
        const msg = data?.error || "Não foi possível alterar o modo do chip.";
        sonnerToast.error(msg);
        throw new Error(msg);
      }
      sonnerToast.success(
        nextMode === "personal_leads_only"
          ? `Modo pessoal ativado em "${instanceName}".`
          : `Atendimento aberto ativado em "${instanceName}".`,
      );
    } catch (err) {
      setConnections((prev) =>
        prev.map((c) =>
          c.instance_name === instanceName
            ? { ...c, inbound_mode: previousMode, is_personal_mode: previousMode === "personal_leads_only" }
            : c,
        ),
      );
      if (err instanceof Error && err.message) {
        throw err;
      }
      const msg = "Erro de rede ao alterar o modo do chip.";
      sonnerToast.error(msg);
      throw new Error(msg);
    } finally {
      setActionLoading((prev) => ({ ...prev, [`${instanceName}_inbound_mode`]: false }));
    }
  };

  const handleRegisterWebhook = async (instanceName: string) => {
    setActionLoading(prev => ({ ...prev, [`${instanceName}_webhook`]: true }));
    try {
      // Pega a URL atual do navegador como fallback, mas o backend prioriza o banco
      const currentOrigin = window.location.origin;

      const res = await fetch("/api/webhooks/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instanceName, appUrl: currentOrigin })
      });
      const data = await res.json();
      if (data.success) {
        // Marca como já sincronizada pra não disparar auto-sync de novo na mesma sessão
        autoSyncedRef.current.add(instanceName);
        setToast({ kind: "ok", text: `🔗 Webhook sincronizado em "${instanceName}" — todos os 5 eventos certos + Base64 ON.` });
        setTimeout(() => setToast(null), 6000);
      } else {
        setToast({ kind: "err", text: `Erro ao sincronizar webhook: ${data.error}` });
        setTimeout(() => setToast(null), 8000);
      }
    } catch (err: any) {
      setToast({ kind: "err", text: `Erro: ${err.message}` });
      setTimeout(() => setToast(null), 8000);
    } finally {
      setActionLoading(prev => ({ ...prev, [`${instanceName}_webhook`]: false }));
    }
  };

  const handleDiagnose = async (instanceName: string) => {
    setActionLoading(prev => ({ ...prev, [`${instanceName}_diagnose`]: true }));
    try {
      const res = await fetch(`/api/webhooks/diagnose?instance=${encodeURIComponent(instanceName)}`);
      const data = await res.json();

      const checks = (data.checks || []).map((c: any) =>
        `${c.ok ? "✓" : "✗"} [${c.step}] ${c.message}`
      ).join("\n");

      const body =
        `DIAGNÓSTICO — instância "${instanceName}"\n\n` +
        `${checks}\n\n` +
        `═══════════════════════════════════\n` +
        `VEREDITO: ${data.verdict}\n\n` +
        (data.action ? `AÇÃO: ${data.action}` : "");

      sonnerToast.info(body, { duration: 10000 });
    } catch (err: any) {
      sonnerToast.error("Erro no diagnóstico: " + err.message);
    } finally {
      setActionLoading(prev => ({ ...prev, [`${instanceName}_diagnose`]: false }));
    }
  };

  const handleSyncPhotos = async (instanceName: string) => {
    setActionLoading(prev => ({ ...prev, [`${instanceName}_sync_photos`]: true }));
    try {
      const res = await fetch("/api/contacts/sync-avatars", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instance: instanceName }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setToast({
          kind: "ok",
          text: data.updated > 0 ? `✓ ${data.updated} fotos de perfil atualizadas!` : "✓ Fotos sincronizadas com o WhatsApp!",
        });
      } else {
        setToast({ kind: "err", text: `Falha: ${data.error || "Erro ao sincronizar fotos"}` });
      }
    } catch (err: any) {
      setToast({ kind: "err", text: `Erro: ${err?.message || "Falha na rede"}` });
    } finally {
      setActionLoading(prev => ({ ...prev, [`${instanceName}_sync_photos`]: false }));
    }
  };

  const openHotswapDialog = (oldInstance: string) => {
    setHotswapOld(oldInstance);
    const candidate = qrConnections.find(
      (c) => c.instance_name !== oldInstance && statusMap[c.instance_name]?.state === "open"
    );
    setHotswapNew(candidate?.instance_name || "");
  };

  const confirmWhatsAppHotswap = async () => {
    if (!hotswapOld || !hotswapNew || hotswapOld === hotswapNew) return;
    setHotswapBusy(true);
    try {
      const res = await fetch("/api/whatsapp/hotswap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          old_instance_name: hotswapOld,
          new_instance_name: hotswapNew,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setToast({ kind: "err", text: data?.error || "Falha no hotswap." });
        return;
      }
      setToast({
        kind: "ok",
        text: `Hotswap concluído: ${data.migrated_campaigns || 0} campanha(s), ${data.migrated_followups || 0} follow-up(s) e ${data.migrated_automations || 0} automação(ões) movidas para "${hotswapNew}".`,
      });
      setHotswapOld(null);
      loadData();
    } catch (err: any) {
      setToast({ kind: "err", text: err?.message || "Erro de rede no hotswap." });
    } finally {
      setHotswapBusy(false);
    }
  };

  const qrConnections = connections.filter(c => !c.provider || c.provider === "evolution" || c.provider === "evolution_go");
  const onlineCount = qrConnections.filter(c => statusMap[c.instance_name]?.state === "open").length;

  const advancedSettings = (
    <div className={styles.integrations}>

      {/* Painel Ngrok / URL Pública — ACCORDION fechado por default.
            Configuração avançada, raramente mexida. Cliente leigo nunca
            precisa abrir. Quando aberto, mostra o editor completo. */}
      <Card className={styles.tunnelPanel}>
        <button
          type="button"
          onClick={() => setNgrokExpanded(v => !v)}
          className={styles.tunnelToggle}
          aria-expanded={ngrokExpanded}
          aria-controls="tunnel-settings"
        >
          <div className="w-9 h-9 rounded-xl bg-purple-500/10 ring-1 ring-purple-500/20 flex items-center justify-center text-purple-300 shrink-0">
            <Settings2 className="w-4 h-4" />
          </div>
          <div className="flex-1 min-w-0">
            <p className={styles.panelTitle}>URL pública e webhooks</p>
            {publicUrl ? (
              <p className="text-[11px] text-muted-foreground truncate flex items-center gap-1.5 mt-0.5">
                <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                Túnel configurado: <code className="font-mono text-white/80">{publicUrl.replace(/^https?:\/\//, "")}</code>
              </p>
            ) : (
              <p className="text-xs text-amber-200 mt-1">Confira a URL pública para receber mensagens.</p>
            )}
          </div>
          <ChevronDown className={cn("w-4 h-4 text-muted-foreground transition-transform shrink-0", ngrokExpanded && "rotate-180")} />
        </button>

        {ngrokExpanded && (
          <div id="tunnel-settings" className={styles.tunnelBody}>
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              A URL pública é onde a Evolution envia os webhooks (mensagens chegando). Em produção
              (Easypanel/VPS) já vem configurada. Em dev, use ngrok ou similar.
            </p>

            <div className="flex flex-col md:flex-row gap-3">
              <div className="flex-1 space-y-1.5">
                <label htmlFor="tunnel-url" className="text-[10px] font-black text-purple-300 uppercase tracking-widest ml-1">URL Base do Túnel</label>
                <Input id="tunnel-url"
                  value={ngrokInput}
                  onChange={e => setNgrokInput(e.target.value)}
                  placeholder="https://sua-url-aqui.easypanel.host"
                  className="bg-black/40 border-white/10 h-11 font-mono text-sm rounded-xl focus:ring-purple-500/40 transition-all"
                />
              </div>
              <div className="flex items-end gap-2">
                <Button
                  onClick={handleDetectNgrok}
                  disabled={ngrokDetecting || ngrokSaving}
                  variant="outline"
                  className="h-11 border-purple-500/30 hover:bg-purple-500/10 text-purple-300 gap-2 font-bold text-[10px] uppercase tracking-widest px-4 rounded-xl"
                >
                  {ngrokDetecting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                  Auto-Detectar
                </Button>
                <Button
                  onClick={() => handleSaveNgrok()}
                  disabled={ngrokSaving || ngrokDetecting}
                  className="h-11 bg-purple-600 hover:bg-purple-500 text-white gap-2 font-bold text-[10px] uppercase tracking-widest px-5 rounded-xl shadow-lg shadow-purple-600/20"
                >
                  {ngrokSaving ? (
                    <><Loader2 className="w-3.5 h-3.5 animate-spin" />Sincronizando…</>
                  ) : (
                    <><RefreshCw className="w-3.5 h-3.5" />Salvar e Registrar</>
                  )}
                </Button>
              </div>
            </div>

            {publicUrl && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="flex items-center justify-between p-3 bg-black/30 rounded-xl border border-white/5">
                  <div className="min-w-0">
                    <p className="text-[9px] text-purple-300 uppercase font-black tracking-[0.2em] mb-0.5">URL Pública</p>
                    <code className="text-xs text-white/90 font-mono truncate block">{publicUrl}</code>
                  </div>
                  <Button size="icon" variant="ghost" aria-label="Copiar URL pública" className="h-8 w-8 text-muted-foreground hover:text-white rounded-lg"
                    onClick={() => { void navigator.clipboard.writeText(publicUrl).then(() => sonnerToast.success("URL copiada!"), () => sonnerToast.error("Não foi possível copiar a URL.")); }}>
                    <Copy className="w-3.5 h-3.5" />
                  </Button>
                </div>
                <div className="flex items-center justify-between p-3 bg-blue-500/5 rounded-xl border border-blue-500/10">
                  <div className="min-w-0">
                    <p className="text-[9px] text-blue-300 uppercase font-black tracking-[0.2em] mb-0.5">Webhook Padrão</p>
                    <code className="text-xs text-blue-200/80 font-mono truncate block">{publicUrl}/api/webhooks/whatsapp</code>
                  </div>
                  <Button size="icon" variant="ghost" aria-label="Copiar URL do webhook" className="h-8 w-8 text-blue-400 hover:bg-blue-400/10 rounded-lg"
                    onClick={() => { void navigator.clipboard.writeText(`${publicUrl}/api/webhooks/whatsapp`).then(() => sonnerToast.success("Webhook copiado!"), () => sonnerToast.error("Não foi possível copiar o webhook.")); }}>
                    <Copy className="w-3.5 h-3.5" />
                  </Button>
                </div>
              </div>
            )}

            {ngrokResult && (
              <div className="p-3 bg-black/30 rounded-xl border border-white/5 space-y-2">
                <div className="flex items-center justify-between">
                  <h4 className="text-[10px] font-black text-white/60 uppercase tracking-widest">Resultado da Sincronização</h4>
                  <Badge className={cn("text-[9px] px-2 font-bold", ngrokResult.success ? "bg-green-500/10 text-green-400" : "bg-red-500/10 text-red-400")}>
                    {ngrokResult.success ? "SUCESSO" : "ERRO"}
                  </Badge>
                </div>
                <div className="space-y-1">
                  {ngrokResult.results?.map((r: any, i: number) => (
                    <div key={i} className="flex items-center justify-between py-1.5 border-b border-white/5 last:border-0">
                      <div className="flex items-center gap-2">
                        {r.success ? (
                          <CheckCircle2 className="w-3.5 h-3.5 text-green-400" />
                        ) : (
                          <XCircle className="w-3.5 h-3.5 text-red-400" />
                        )}
                        <span className="text-xs font-bold text-white/80">{r.instance}</span>
                      </div>
                      {r.success
                        ? <span className="text-[10px] text-green-500/60 font-medium">Vinculado ✓</span>
                        : <span className="text-[10px] text-red-400 font-medium truncate max-w-[200px]">{r.error || "Erro"}</span>}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </Card>

      {/* ========================================================== */}
      {/* WHATSAPP CLOUD API (oficial Meta)                            */}
      {/* ========================================================== */}
      <Card className={styles.cloudPanel}>
        <CardHeader className="border-b border-white/5 pb-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-emerald-500/20 flex items-center justify-center text-emerald-300">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div>
                <CardTitle className={styles.panelTitle}>WhatsApp Oficial · Meta Cloud API</CardTitle>
                <CardDescription className={styles.panelDescription}>
                  Conecte pela API da Meta, sem escanear QR Code.
                </CardDescription>
              </div>
            </div>
            <Button
              onClick={() => openCloudDialog()}
              className={styles.secondaryAction}
            >
              <Plus className="w-4 h-4" /> Nova conexão Cloud
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-6 space-y-3">
          {connections.filter(c => c.provider === "whatsapp_cloud").length === 0 ? (
            <div className="text-[12px] text-muted-foreground leading-relaxed">
              Use o WhatsApp Business Cloud quando precisar de conexão estável (sem QR), templates aprovados, ou disparo em volume.
              Você precisa de: <strong className="text-emerald-300">Phone Number ID</strong>, <strong className="text-emerald-300">Access Token</strong> (System User permanente) e um <strong className="text-emerald-300">Verify Token</strong> qualquer.
              <div className="mt-2 text-[11px] text-emerald-200/70">
                Webhook URL para colar no Meta → <code className="text-emerald-200">{publicUrl ? `${publicUrl}/api/webhooks/whatsapp-cloud` : "<defina a URL pública nas configurações>/api/webhooks/whatsapp-cloud"}</code>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {connections.filter(c => c.provider === "whatsapp_cloud").map(c => (
                <div key={c.id} className="flex items-center justify-between gap-2 p-3 rounded-xl bg-black/30 border border-emerald-500/10">
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-white truncate">{c.instance_name}</div>
                    <div className="text-[10px] text-emerald-300/80 font-mono truncate">PNID: {c.phone_number_id || c.provider_config?.phone_number_id || "—"}</div>
                  </div>
                  <div className="flex gap-1">
                    <Button size="sm" variant="ghost" onClick={() => openCloudDialog(c.instance_name)} className="h-8 text-[11px]">Editar</Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

    </div>
  );

  return (
    <div className={cn(styles.page, "flex flex-col h-[100dvh] max-h-[100dvh]")}>
      <Header />
      <div className={styles.content}>
        <div className={styles.heading}>
          <div>
            <h2>{activeChannelTab === "instagram" ? "Conexão Instagram" : "Suas conexões"}</h2>
            <p>
              {activeChannelTab === "instagram"
                ? "Conecte sua conta profissional via API Oficial gratuita (R$ 0) e escolha como fazer a 1ª DM fria."
                : "Conecte seus canais de WhatsApp e Instagram e escolha o agente responsável por cada atendimento."}
            </p>
          </div>
          <Button variant="outline" onClick={() => loadData()} disabled={loading} className={styles.secondaryAction}>
            <RefreshCw className={cn("w-4 h-4", loading && "animate-spin")} aria-hidden="true" />
            {loading ? "Atualizando…" : "Atualizar"}
          </Button>
        </div>

        <div className={styles.channelTabs} role="tablist" aria-label="Canais de conexão">
          <button
            type="button"
            role="tab"
            aria-selected={activeChannelTab === "whatsapp"}
            onClick={() => handleSelectChannelTab("whatsapp")}
            className={cn(
              styles.channelTab,
              activeChannelTab === "whatsapp" && styles.channelTabActive
            )}
          >
            <Smartphone className="w-4 h-4" aria-hidden="true" />
            <span>WhatsApp</span>
            <span className={styles.channelTabBadge}>{connections.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeChannelTab === "instagram"}
            onClick={() => handleSelectChannelTab("instagram")}
            className={cn(
              styles.channelTab,
              activeChannelTab === "instagram" && styles.channelTabIgActive
            )}
          >
            <Instagram className="w-4 h-4" aria-hidden="true" />
            <span>Instagram</span>
            <span className={styles.channelTabBadge}>{instagramConnectionsCount}</span>
          </button>
        </div>

        {activeChannelTab === "instagram" ? (
          <InstagramConnectionTab
            agents={agents.map((a) => ({ id: Number(a.id), name: String(a.name || `Agente #${a.id}`) }))}
            onConnectionsChanged={loadData}
          />
        ) : (
          <>
            <section className={styles.setup} aria-labelledby="new-connection-title">
              <div className={styles.setupIntro}>
                <h3 id="new-connection-title">Conecte um número</h3>
                <p>Dê um nome à conexão. Depois, escaneie o QR Code com o WhatsApp do celular.</p>
              </div>
              <form className={styles.createForm} onSubmit={e => { e.preventDefault(); handleCreate(); }}>
                <label htmlFor="connection-name">Nome da conexão</label>
                <div className={styles.createRow}>
                  <Input id="connection-name" value={novaInstancia} onChange={e => setNovaInstancia(e.target.value)}
                    placeholder="Ex.: comercial" aria-describedby="connection-name-help" className={styles.field} />
                  <Button type="submit" className={styles.primaryAction}><Plus className="w-4 h-4" aria-hidden="true" /> Criar conexão</Button>
                </div>
                <p id="connection-name-help">Use um nome sem espaços para identificar este número.</p>
                {canManageAutoProxy && (
                <div className="mt-3 rounded-lg border border-[#303a32] bg-[#141d17] px-3 py-2.5">
                  <label htmlFor="create-auto-proxy" className="cursor-pointer select-none">
                    <input
                      id="create-auto-proxy"
                      type="checkbox"
                      checked={createAutoProxy}
                      onChange={e => setCreateAutoProxy(e.target.checked)}
                      className="h-4 w-4 shrink-0 accent-emerald-400 cursor-pointer"
                    />
                    <span className="text-xs text-[#edf2ee]">
                      Nascer com proxy dedicado do pool{" "}
                      <strong className="font-semibold text-emerald-300">(recomendado)</strong>
                    </span>
                  </label>
                  <p className="text-[11px] leading-relaxed text-[#a5b1a8]">
                    {createAutoProxy
                      ? "O chip já nasce no seu IP dedicado antes da 1ª leitura do QR Code, evitando saltos de IP e alertas da Meta. Prefira proxies BR residenciais/ISP ou 4G antes de escalar acima de 40 envios/dia (se o pool estiver vazio, usa o IP da VPS)."
                      : "Desativado: o chip conectará direto pelo IP da VPS. Para evitar troca de IP depois, recomenda-se manter o proxy dedicado ligado desde o 1º QR."}
                  </p>
                </div>
                )}
              </form>
            </section>

            <div className={styles.listHeading}>
              <h3>Conexões por QR Code <span>{qrConnections.length}</span></h3>
              <div className="flex flex-wrap items-center gap-3">
                <p role="status">{loading ? "Consultando conexões…" : `${onlineCount} ${onlineCount === 1 ? "conectada" : "conectadas"} de ${qrConnections.length}`} · atualização automática</p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() =>
                    setPersonalDialogState({
                      open: true,
                      instanceName: qrConnections[0]?.instance_name ?? null,
                    })
                  }
                  className={styles.secondaryAction}
                >
                  <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                  Exceções pessoais
                </Button>
              </div>
            </div>

            {loading ? (
              <div className={styles.empty} role="status"><Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" /> Carregando conexões…</div>
            ) : qrConnections.length === 0 ? (
              <div className={styles.empty}>
                <QrCode className="w-8 h-8" aria-hidden="true" />
                <h3>Seu primeiro número começa aqui</h3>
                <p>Crie uma conexão acima para gerar o QR Code. No celular, abra o WhatsApp e acesse <strong>Aparelhos conectados</strong>.</p>
              </div>
            ) : (
              <div className={styles.connectionGrid}>
                {qrConnections.map(conn => {
                  let connState = (statusMap[conn.instance_name]?.state || "close").toLowerCase();
                  if (connState === "connected") connState = "open";
                  if (connState === "disconnected") connState = "close";
                  if (connState === "connecting" || connState === "pairing") connState = "connecting";

                  const statusCfg = STATUS_CONFIG[connState] || STATUS_CONFIG["close"];
                  const owner = statusMap[conn.instance_name]?.owner;
                  const profileName = statusMap[conn.instance_name]?.profileName;
                  const hasQR = !!qrCodes[conn.instance_name];
                  const isLoadingQR = actionLoading[conn.instance_name];
                  const isLoadingRestart = actionLoading[`${conn.instance_name}_restart`];

                  // So mostra QR se nao esta online
                  const isOnline = connState === "open";
                  const inboundMode: PersonalInboundMode =
                    conn.inbound_mode === "personal_leads_only" || conn.is_personal_mode
                      ? "personal_leads_only"
                      : "open";
                  const isPersonalMode = inboundMode === "personal_leads_only";
                  const isSavingMode = Boolean(actionLoading[`${conn.instance_name}_inbound_mode`]);

                  return (
                    <Card key={conn.id} className={styles.connection}>
                      <CardHeader className={styles.connectionHeader}>
                        <div className={styles.identity}>
                          <Smartphone className="w-5 h-5" aria-hidden="true" />
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              <CardTitle className={styles.connectionName}>
                                {conn.instance_name.includes("_") ? conn.instance_name.split("_").slice(1).join("_") : conn.instance_name}
                              </CardTitle>
                              {isPersonalMode && (
                                <Badge className="border-emerald-500/35 bg-emerald-500/15 text-emerald-200 text-xs font-medium px-2 py-0.5">
                                  Modo pessoal
                                </Badge>
                              )}
                            </div>
                            <p>{owner?.replace("@s.whatsapp.net", "") || (isOnline ? "Número não informado" : "Nenhum número conectado")}</p>
                            {profileName && <p>{profileName}</p>}
                          </div>
                        </div>
                        <span className={styles.status} data-state={connState}>{statusCfg.label}</span>
                      </CardHeader>
                      <CardContent className={styles.connectionBody}>
                        <div className={styles.agentField}>
                          <label htmlFor={`agent-${conn.id}`}><Bot className="w-4 h-4" aria-hidden="true" /> Agente responsável</label>
                          <select id={`agent-${conn.id}`} value={conn.agent_id || 1}
                            onChange={e => updateAgentMapping(conn.instance_name, e.target.value)} className={styles.field}>
                            {agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                          </select>
                        </div>

                        <div className="rounded-xl border border-[#303a32] bg-[#111a14] p-3 space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs font-medium text-[#cedbd1]">
                              Modo do chip
                            </span>
                            <Button
                              type="button"
                              variant="ghost"
                              onClick={() =>
                                setPersonalDialogState({
                                  open: true,
                                  instanceName: conn.instance_name,
                                })
                              }
                              className="min-h-11 px-2.5 text-xs font-medium text-[#6ee7b7] hover:bg-[#1e3829] hover:text-[#9ce9bc]"
                            >
                              Exceções pessoais
                            </Button>
                          </div>
                          <div
                            role="radiogroup"
                            aria-label={`Modo do chip ${conn.instance_name}`}
                            className="grid grid-cols-1 sm:grid-cols-2 gap-2"
                          >
                            <button
                              type="button"
                              role="radio"
                              aria-checked={inboundMode === "open"}
                              disabled={isSavingMode}
                              onClick={() =>
                                void handleChangeInstanceInboundMode(conn.instance_name, "open").catch(() => {})
                              }
                              className={cn(
                                "min-h-11 rounded-lg border px-3 py-2 text-xs font-medium text-left transition-colors cursor-pointer",
                                inboundMode === "open"
                                  ? "border-[#46584b] bg-[#222a24] text-[#edf2ee]"
                                  : "border-[#303a32] bg-[#181d19] text-[#a5b1a8] hover:text-[#edf2ee]",
                                isSavingMode && "opacity-60 cursor-not-allowed",
                              )}
                            >
                              Atendimento aberto
                            </button>
                            <button
                              type="button"
                              role="radio"
                              aria-checked={inboundMode === "personal_leads_only"}
                              disabled={isSavingMode}
                              onClick={() =>
                                void handleChangeInstanceInboundMode(conn.instance_name, "personal_leads_only").catch(() => {})
                              }
                              className={cn(
                                "min-h-11 rounded-lg border px-3 py-2 text-xs font-medium text-left transition-colors cursor-pointer",
                                inboundMode === "personal_leads_only"
                                  ? "border-emerald-500/45 bg-[#1e3829] text-emerald-200"
                                  : "border-[#303a32] bg-[#181d19] text-[#a5b1a8] hover:text-[#edf2ee]",
                                isSavingMode && "opacity-60 cursor-not-allowed",
                              )}
                            >
                              Modo pessoal
                            </button>
                          </div>
                          {isPersonalMode && (
                            <p className="text-xs text-emerald-200/90 leading-relaxed">
                              Atende apenas leads salvos no CRM; contatos pessoais e grupos são ignorados em silêncio.
                            </p>
                          )}
                        </div>
                        {isOnline ? (
                          <div className={styles.connectedState} role="status"><CheckCircle2 className="w-5 h-5" aria-hidden="true" /><div><strong>WhatsApp conectado</strong><p>Conexão estabelecida com este número.</p></div></div>
                        ) : (
                          <div className={styles.connectAction}>
                            <p>{hasQR ? "Escaneie o código abaixo para concluir." : "Conecte o celular para começar a receber mensagens."}</p>
                            <Button onClick={() => handleConnect(conn.instance_name)} disabled={isLoadingQR} className={styles.primaryAction}>
                              {isLoadingQR ? <Loader2 className="w-4 h-4 animate-spin" /> : <QrCode className="w-4 h-4" />}
                              {isLoadingQR ? "Gerando QR Code…" : hasQR ? "Gerar novo QR Code" : "Conectar com QR Code"}
                            </Button>
                          </div>
                        )}
                        {hasQR && !isOnline && (
                          <div className={styles.qrPanel}>
                            <strong>Escaneie com o WhatsApp do celular</strong>
                            <div className={styles.qrImage}>
                              {(() => {
                                const qrSrc = resolveQrImageSrc(qrCodes[conn.instance_name]);
                                return qrSrc ? (
                                  <img
                                    src={qrSrc}
                                    width={200}
                                    height={200}
                                    alt={`QR Code para conectar ${conn.instance_name}`}
                                  />
                                ) : (
                                  <p className="text-xs text-red-300">QR Code inválido para renderização local.</p>
                                );
                              })()}
                            </div>
                            <p>Abra <strong>Aparelhos conectados</strong> no WhatsApp e toque em <strong>Conectar aparelho</strong>.</p>
                          </div>
                        )}
                        <Button onClick={() => checkStatus(conn.instance_name)} variant="ghost" className={styles.statusAction}>
                          <RefreshCw className="w-4 h-4" aria-hidden="true" /> Verificar conexão
                        </Button>
                      </CardContent>
                      <details className={styles.maintenance}>
                        <summary><Settings2 className="w-4 h-4" aria-hidden="true" /> Gerenciar conexão <ChevronDown className="w-4 h-4" aria-hidden="true" /></summary>
                        <div className={styles.maintenanceActions}>
                          <Button onClick={() => handleSyncPhotos(conn.instance_name)} variant="outline" disabled={actionLoading[`${conn.instance_name}_sync_photos`]} className={styles.secondaryAction}>
                            <User className="w-4 h-4" aria-hidden="true" /> {actionLoading[`${conn.instance_name}_sync_photos`] ? "Sincronizando…" : "Sincronizar fotos"}
                          </Button>
                          {isPersonalMode && (
                            <p className="col-span-full text-xs text-emerald-200/90 rounded-lg border border-emerald-500/25 bg-[#13261b] px-3 py-2 leading-relaxed">
                              Chip em modo pessoal: a sincronização de fotos puxa apenas leads salvos no CRM.
                            </p>
                          )}
                          <Button onClick={() => handleRegisterWebhook(conn.instance_name)} disabled={actionLoading[`${conn.instance_name}_webhook`]} variant="outline" className={styles.secondaryAction}>
                            {actionLoading[`${conn.instance_name}_webhook`] ? <Loader2 className="w-4 h-4 animate-spin" /> : <Link2 className="w-4 h-4" />} Sincronizar webhook
                          </Button>
                          <Button onClick={() => handleDiagnose(conn.instance_name)} disabled={actionLoading[`${conn.instance_name}_diagnose`]} variant="outline" className={styles.secondaryAction}>
                            {actionLoading[`${conn.instance_name}_diagnose`] ? <Loader2 className="w-4 h-4 animate-spin" /> : <Stethoscope className="w-4 h-4" />} Diagnosticar webhook
                          </Button>
                          {canManageAutoProxy && (
                          <label className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-black/25 border border-white/10 text-xs text-muted-foreground cursor-pointer col-span-full">
                            <span className="flex items-center gap-2">
                              <ShieldCheck className="w-4 h-4 text-emerald-400" aria-hidden="true" />
                              <span>
                                Proxy automático do pool
                                {conn.proxy_summary?.mode === "pool_assigned" && (
                                  <strong className="ml-1.5 text-emerald-300 font-semibold">· IP dedicado ativo</strong>
                                )}
                                {conn.proxy_summary?.mode === "vps_fallback" && (
                                  <strong className="ml-1.5 text-amber-300 font-semibold">· IP padrão VPS (sem proxy livre)</strong>
                                )}
                              </span>
                            </span>
                            <input
                              type="checkbox"
                              checked={Boolean(conn.proxy_summary?.auto_proxy)}
                              disabled={Boolean(actionLoading[`${conn.instance_name}_auto_proxy`])}
                              onChange={e => handleToggleAutoProxy(conn.instance_name, e.target.checked)}
                            />
                          </label>
                          )}
                          <Button onClick={() => openProxyDialog(conn.instance_name)} variant="outline" className={styles.secondaryAction}>
                            <Shield className="w-4 h-4" aria-hidden="true" /> {(proxyMap[conn.instance_name]?.enabled && proxyMap[conn.instance_name]?.host) || conn.proxy_summary?.protected ? "Proxy ativo · Configurar" : "Configurar proxy"}
                          </Button>
                          {!isOnline && (connState === "close" || connState === "disconnected") && (
                            <Button onClick={() => handleRestart(conn.instance_name)} disabled={isLoadingRestart} variant="outline" className={styles.secondaryAction}>
                              <RefreshCw className={cn("w-4 h-4", isLoadingRestart && "animate-spin")} aria-hidden="true" /> Reiniciar instância
                            </Button>
                          )}
                          {qrConnections.length >= 2 && (
                            <Button onClick={() => openHotswapDialog(conn.instance_name)} variant="outline" className={styles.secondaryAction}>
                              <ArrowRightLeft className="w-4 h-4" aria-hidden="true" /> Substituir chip (Hotswap)
                            </Button>
                          )}
                          <Button onClick={() => handleLogout(conn.instance_name)} variant="outline" disabled={actionLoading[conn.instance_name]} className={styles.dangerAction}>
                            <WifiOff className="w-4 h-4" aria-hidden="true" /> Desconectar
                          </Button>
                          <Button onClick={() => handleDelete(conn.instance_name)} variant="ghost" disabled={actionLoading[conn.instance_name]} className={styles.dangerAction}>
                            <Trash2 className="w-4 h-4" aria-hidden="true" /> Excluir conexão
                          </Button>
                        </div>
                      </details>
                    </Card>
                  );
                })}
              </div>
            )}

            <p className={styles.syncNote}><CheckCircle2 className="w-4 h-4" aria-hidden="true" /> Ao conectar pelo QR Code, a sincronização das mensagens é configurada automaticamente.</p>

            <section className={styles.advancedSection} aria-labelledby="trusted-channel-checklist-title">
              <Card className="border-[#303a32] bg-[#141d17]">
                <CardHeader className="border-b border-white/5 pb-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-xl bg-emerald-500/15 flex items-center justify-center text-emerald-300 shrink-0">
                        <ShieldCheck className="w-5 h-5" aria-hidden="true" />
                      </div>
                      <div>
                        <CardTitle id="trusted-channel-checklist-title" className={styles.panelTitle}>
                          Checklist de Canal Confiável
                        </CardTitle>
                        <CardDescription className={styles.panelDescription}>
                          {canManageAutoProxy
                            ? "Boas práticas recomendadas antes de iniciar campanhas (opcional e não bloqueante — útil para qualquer nicho, como Academia, Clínicas ou Sarah)."
                            : "Boas práticas recomendadas antes de iniciar campanhas (opcional e não bloqueante — útil para qualquer nicho, como Academia, Clínicas ou Serviços Locais)."}
                        </CardDescription>
                      </div>
                    </div>
                    <Badge className="bg-emerald-500/10 text-emerald-300 border border-emerald-500/20 text-[11px] font-semibold">
                      {completedChecklistCount}/{trustedChannelChecklistItems.length} verificados · não bloqueante
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent className="p-5">
                  <ul className="grid grid-cols-1 md:grid-cols-2 gap-3" aria-label="Itens recomendados de canal confiável">
                    {trustedChannelChecklistItems.map((item) => {
                      const checked = trustedChecklist[item.id];
                      return (
                        <li key={item.id}>
                          <label
                            htmlFor={`trusted-check-${item.id}`}
                            className={cn(
                              "flex items-start gap-3 p-3 rounded-xl border cursor-pointer transition-colors",
                              checked
                                ? "bg-emerald-500/10 border-emerald-500/30"
                                : "bg-black/25 border-white/10 hover:border-white/20",
                            )}
                          >
                            <input
                              id={`trusted-check-${item.id}`}
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleTrustedCheck(item.id)}
                              className="mt-0.5 h-4 w-4 shrink-0 accent-emerald-400 cursor-pointer"
                            />
                            <div className="min-w-0">
                              <p className="text-xs font-semibold text-[#edf2ee]">{item.title}</p>
                              <p className="text-[11px] leading-relaxed text-[#a5b1a8] mt-0.5">
                                {item.description}
                              </p>
                            </div>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </CardContent>
              </Card>
            </section>

            <section className={styles.advancedSection} aria-labelledby="integrations-title">
              <div className={styles.sectionHeading}>
                <h3 id="integrations-title">Outras formas de conectar e configurações</h3>
                <p>API oficial da Meta e ajustes técnicos. Sua conexão por QR Code continua acima.</p>
              </div>
              {advancedSettings}
            </section>
          </>
        )}
      </div>

      {/* Toast de auto-sync de webhook */}
      {toast && (
        <div className={styles.toast} data-kind={toast.kind} role={toast.kind === "err" ? "alert" : "status"}>
          {toast.kind === "ok" ? <CheckCircle2 className="w-4 h-4" aria-hidden="true" /> : <XCircle className="w-4 h-4" aria-hidden="true" />}
          <p>{toast.text}</p>
          <button type="button" onClick={() => setToast(null)} aria-label="Fechar aviso"><X className="w-4 h-4" aria-hidden="true" /></button>
        </div>
      )}

      {/* ========================================================== */}
      {/* MODAL: WhatsApp Cloud API (Meta oficial)                     */}
      {/* ========================================================== */}
      <Dialog open={cloudOpen !== null} onOpenChange={(o) => !o && !cloudSaving && setCloudOpen(null)}>
        <DialogContent className={styles.dialog}>
          <div className={styles.dialogHeader}>
            <ShieldCheck className="w-5 h-5" aria-hidden="true" />
            <div className="flex-1 min-w-0">
              <DialogTitle>{cloudOpen ? "Editar conexão Cloud" : "Nova conexão WhatsApp Cloud"}</DialogTitle>
              <DialogDescription>Encontre as credenciais em Meta for Developers, no seu app, em WhatsApp e API Setup. Use o Access Token de System User para uma conexão permanente.</DialogDescription>
            </div>
          </div>

          <div className={styles.dialogBody}>
            <div>
              <label htmlFor="cloud-name" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Nome da conexão (instance_name)</label>
              <Input id="cloud-name"
                value={cloudForm.instance_name}
                onChange={e => setCloudForm({ ...cloudForm, instance_name: e.target.value })}
                placeholder="ex: cloud_principal (sem espaços)"
                disabled={!!cloudOpen}
                className="bg-black/40 border-white/10 mt-1 h-10 text-xs"
              />
              <p className="text-[10px] text-muted-foreground/60 mt-1">Usado internamente pra rotear mensagens. Não pode mudar depois.</p>
            </div>

            <div className={styles.formGrid}>
              <div>
                <label htmlFor="cloud-phone" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Phone Number ID *</label>
                <Input id="cloud-phone"
                  value={cloudForm.phone_number_id}
                  onChange={e => setCloudForm({ ...cloudForm, phone_number_id: e.target.value })}
                  placeholder="123456789012345"
                  className="bg-black/40 border-white/10 mt-1 h-10 font-mono text-xs"
                />
              </div>
              <div>
                <label htmlFor="cloud-business" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">WhatsApp Business Account ID</label>
                <Input id="cloud-business"
                  value={cloudForm.business_account_id}
                  onChange={e => setCloudForm({ ...cloudForm, business_account_id: e.target.value })}
                  placeholder="opcional"
                  className="bg-black/40 border-white/10 mt-1 h-10 font-mono text-xs"
                />
              </div>
            </div>

            <div>
              <label htmlFor="cloud-access" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Access Token *</label>
              <Input id="cloud-access"
                value={cloudForm.access_token}
                onChange={e => setCloudForm({ ...cloudForm, access_token: e.target.value })}
                placeholder="EAAG..."
                type="password"
                className="bg-black/40 border-white/10 mt-1 h-10 font-mono text-xs"
              />
              <p className="text-[10px] text-muted-foreground/60 mt-1">
                Use System User Token (permanente). Tokens temporários do API Setup expiram em 24h.
              </p>
            </div>

            <div className={styles.formGrid}>
              <div>
                <label htmlFor="cloud-verify" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Verify Token (webhook)</label>
                <Input id="cloud-verify"
                  value={cloudForm.verify_token}
                  onChange={e => setCloudForm({ ...cloudForm, verify_token: e.target.value })}
                  placeholder="qualquer-string-secreta"
                  className="bg-black/40 border-white/10 mt-1 h-10 font-mono text-xs"
                />
              </div>
              <div>
                <label htmlFor="cloud-secret" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">App Secret (opcional)</label>
                <Input id="cloud-secret"
                  value={cloudForm.app_secret}
                  onChange={e => setCloudForm({ ...cloudForm, app_secret: e.target.value })}
                  placeholder="pra validar X-Hub-Signature"
                  type="password"
                  className="bg-black/40 border-white/10 mt-1 h-10 font-mono text-xs"
                />
              </div>
            </div>

            <div className={styles.formGrid}>
              <div>
                <label htmlFor="cloud-version" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Graph API Version</label>
                <Input id="cloud-version"
                  value={cloudForm.graph_version}
                  onChange={e => setCloudForm({ ...cloudForm, graph_version: e.target.value })}
                  placeholder="v21.0"
                  className="bg-black/40 border-white/10 mt-1 h-10 font-mono text-xs"
                />
              </div>
              <div>
                <label htmlFor="cloud-agent" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Agente operando</label>
                <select id="cloud-agent"
                  value={cloudForm.agent_id}
                  onChange={e => setCloudForm({ ...cloudForm, agent_id: Number(e.target.value) })}
                  className="w-full mt-1 bg-black/40 border border-white/10 text-white h-10 rounded-md text-xs px-2"
                >
                  {agents.map(a => <option key={a.id} value={a.id} className="bg-neutral-900">{a.name}</option>)}
                </select>
              </div>
            </div>

            <div className="p-3 rounded-xl bg-emerald-500/5 border border-emerald-500/20 text-[11px] text-emerald-200/90 leading-relaxed space-y-1">
              <p className="font-bold text-emerald-300">URL do webhook (cole no Meta App):</p>
              <code className="block font-mono text-[10px] break-all bg-black/30 p-2 rounded">
                {publicUrl ? `${publicUrl}/api/webhooks/whatsapp-cloud` : "<sua URL pública>/api/webhooks/whatsapp-cloud"}
              </code>
              <p>
                No painel do Meta → WhatsApp → Configuration → Webhook → cole essa URL e o <strong>Verify Token</strong> que você definir aqui.
                Inscreva nos campos: <strong>messages</strong>.
              </p>
            </div>

            {cloudMsg && (
              <div role="status" className={cn(
                "p-3 rounded-xl border text-[11px] flex items-start gap-2",
                cloudMsg.kind === "ok"
                  ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-200"
                  : "bg-red-500/10 border-red-500/30 text-red-200"
              )}>
                {cloudMsg.kind === "ok" ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" /> : <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />}
                <span>{cloudMsg.text}</span>
              </div>
            )}

            <div className={styles.formActions}>
              <Button onClick={saveCloud} disabled={cloudSaving} className="flex-1 bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-500/40 gap-2">
                {cloudSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                Salvar
              </Button>
              <Button onClick={testCloud} disabled={cloudTesting || cloudSaving} variant="outline" className="bg-blue-500/10 hover:bg-blue-500/20 text-blue-200 border-blue-500/30 gap-2">
                {cloudTesting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Stethoscope className="w-4 h-4" />}
                Testar token
              </Button>
              {cloudOpen && (
                <Button onClick={deleteCloud} disabled={cloudSaving} variant="outline" className="bg-red-500/10 hover:bg-red-500/20 text-red-300 border-red-500/30 gap-2">
                  <Trash2 className="w-4 h-4" /> Excluir
                </Button>
              )}
              <Button onClick={() => setCloudOpen(null)} variant="ghost" disabled={cloudSaving} className="text-muted-foreground gap-2">
                <X className="w-4 h-4" /> Fechar
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ========================================================== */}
      {/* MODAL: Configurar Proxy (anti-ban) por instância             */}
      {/* ========================================================== */}
      <Dialog open={!!proxyOpen} onOpenChange={(o) => !o && !proxySaving && setProxyOpen(null)}>
        <DialogContent className={styles.dialog}>
          <div className={styles.dialogHeader}>
            <Shield className="w-5 h-5" aria-hidden="true" />
            <div className="flex-1 min-w-0">
              <DialogTitle>Configurar proxy · {proxyOpen}</DialogTitle>
              <DialogDescription>Configuração técnica opcional. Altera o endereço IP usado por esta conexão, sem mudar as demais.</DialogDescription>
            </div>
          </div>

          <div className={styles.dialogBody}>
            {proxyMap[proxyOpen || ""]?.enabled && proxyMap[proxyOpen || ""]?.host && (
              <div className="p-3 rounded-xl bg-emerald-500/5 border border-emerald-500/20 text-[11px] text-emerald-200 flex items-start gap-2">
                <ShieldCheck className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                <div>
                  <p className="font-bold">Proxy atualmente ATIVO</p>
                  <p className="opacity-80 font-mono mt-0.5">
                    {proxyMap[proxyOpen || ""]?.protocol}://{proxyMap[proxyOpen || ""]?.host}:{proxyMap[proxyOpen || ""]?.port}
                  </p>
                </div>
              </div>
            )}

            <div className={styles.formGrid}>
              <div>
                <label htmlFor="proxy-protocol" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Protocolo</label>
                <select id="proxy-protocol"
                  value={proxyForm.protocol || "http"}
                  onChange={e => setProxyForm({ ...proxyForm, protocol: e.target.value as any })}
                  className="w-full mt-1 bg-black/40 border border-white/10 text-white h-10 rounded-xl text-xs px-2"
                >
                  <option value="http">HTTP</option>
                  <option value="https">HTTPS</option>
                  <option value="socks4">SOCKS4</option>
                  <option value="socks5">SOCKS5</option>
                </select>
              </div>
              <div className="col-span-1">
                <label htmlFor="proxy-port" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Porta</label>
                <Input id="proxy-port"
                  value={proxyForm.port || ""}
                  onChange={e => setProxyForm({ ...proxyForm, port: e.target.value })}
                  placeholder="3128"
                  className="bg-black/40 border-white/10 mt-1 h-10 font-mono text-xs"
                />
              </div>
            </div>

            <div>
              <label htmlFor="proxy-host" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Host</label>
              <Input id="proxy-host"
                value={proxyForm.host || ""}
                onChange={e => setProxyForm({ ...proxyForm, host: e.target.value })}
                placeholder="proxy.exemplo.com  ou  189.50.10.20"
                className="bg-black/40 border-white/10 mt-1 h-10 font-mono text-xs"
              />
            </div>

            <div className={styles.formGrid}>
              <div>
                <label htmlFor="proxy-username" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                  Usuário <span className="opacity-50">(opcional)</span>
                </label>
                <Input id="proxy-username"
                  value={proxyForm.username || ""}
                  onChange={e => setProxyForm({ ...proxyForm, username: e.target.value })}
                  className="bg-black/40 border-white/10 mt-1 h-10 font-mono text-xs"
                />
              </div>
              <div>
                <label htmlFor="proxy-password" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                  Senha <span className="opacity-50">(opcional)</span>
                </label>
                <Input id="proxy-password"
                  type="password"
                  value={proxyForm.password || ""}
                  onChange={e => setProxyForm({ ...proxyForm, password: e.target.value })}
                  className="bg-black/40 border-white/10 mt-1 h-10 font-mono text-xs"
                />
              </div>
            </div>

            {proxyMsg && (
              <div role="status" className={cn(
                "p-3 rounded-xl border text-[11px] flex items-start gap-2",
                proxyMsg.type === "ok"
                  ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-200"
                  : "bg-red-500/10 border-red-500/30 text-red-200"
              )}>
                {proxyMsg.type === "ok" ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" /> : <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />}
                <span>{proxyMsg.text}</span>
              </div>
            )}

            {/* Dica visual */}
            <div className="p-3 rounded-xl bg-white/[0.02] border border-white/5 text-[10px] text-muted-foreground leading-relaxed space-y-1">
              <p className="flex items-center gap-1.5 text-amber-300/80 font-bold uppercase tracking-widest text-[9px]">
                <Sparkles className="w-3 h-3" /> Boas práticas anti-ban
              </p>
              <p>• Use proxy <strong className="text-white">residencial</strong> ou <strong className="text-white">móvel</strong> — datacenter (AWS, OVH) é facilmente detectado pelo WhatsApp.</p>
              <p>• Ideal: <strong className="text-white">1 proxy diferente por instância</strong>. Mesmo IP em várias contas = ban em massa.</p>
              <p>• Provedores: BrightData, Smartproxy, IPRoyal, Soax. Custa ~$5-15/mês por IP residencial.</p>
              <p>• Depois de aplicar, a Evolution testa o proxy automaticamente. Se a conexão cair, o proxy está bloqueado.</p>
            </div>

            <div className={styles.formActions}>
              <Button
                onClick={saveProxy}
                disabled={proxySaving}
                className="flex-1 bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-500/40 gap-2"
              >
                {proxySaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
                {proxyMap[proxyOpen || ""]?.enabled ? "Atualizar proxy" : "Aplicar proxy"}
              </Button>
              {proxyMap[proxyOpen || ""]?.enabled && (
                <Button
                  onClick={removeProxy}
                  disabled={proxySaving}
                  variant="outline"
                  className="bg-red-500/10 hover:bg-red-500/20 text-red-300 border-red-500/30 gap-2"
                >
                  <ShieldOff className="w-4 h-4" /> Remover
                </Button>
              )}
              <Button
                onClick={() => setProxyOpen(null)}
                variant="ghost"
                disabled={proxySaving}
                className="text-muted-foreground gap-2"
              >
                <X className="w-4 h-4" /> Fechar
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* MODAL: Modo Pessoal e Exceções Pessoais */}
      <Dialog
        open={personalDialogState.open}
        onOpenChange={(open) =>
          !open && setPersonalDialogState({ open: false, instanceName: null })
        }
      >
        <DialogContent className={styles.dialog}>
          <div className={styles.dialogHeader}>
            <ShieldCheck className="w-5 h-5" aria-hidden="true" />
            <div className="flex-1 min-w-0">
              <DialogTitle>
                Modo pessoal e exceções
                {personalDialogState.instanceName ? ` · ${personalDialogState.instanceName}` : ""}
              </DialogTitle>
              <DialogDescription>
                Configure a proteção para números pessoais e gerencie os telefones da conta que nunca devem receber atendimento da IA.
              </DialogDescription>
            </div>
          </div>
          <div className={styles.dialogBody}>
            {(() => {
              const targetConn = connections.find(
                (c) => c.instance_name === personalDialogState.instanceName,
              );
              const targetMode: PersonalInboundMode =
                targetConn?.inbound_mode === "personal_leads_only" || targetConn?.is_personal_mode
                  ? "personal_leads_only"
                  : "open";
              const targetSaving = personalDialogState.instanceName
                ? Boolean(actionLoading[`${personalDialogState.instanceName}_inbound_mode`])
                : false;

              return (
                <PersonalModePanel
                  instanceName={personalDialogState.instanceName}
                  inboundMode={targetMode}
                  savingMode={targetSaving}
                  onChangeInboundMode={
                    personalDialogState.instanceName
                      ? (nextMode) =>
                          handleChangeInstanceInboundMode(
                            personalDialogState.instanceName as string,
                            nextMode,
                          )
                      : undefined
                  }
                />
              );
            })()}
          </div>
        </DialogContent>
      </Dialog>

      {/* MODAL: Hotswap de chip */}
      <Dialog open={hotswapOld !== null} onOpenChange={(o) => !o && !hotswapBusy && setHotswapOld(null)}>
        <DialogContent className={styles.dialog}>
          <div className={styles.dialogHeader}>
            <ArrowRightLeft className="w-5 h-5" aria-hidden="true" />
            <div>
              <DialogTitle>Substituir chip (Hotswap)</DialogTitle>
              <DialogDescription>
                Transfere campanhas, follow-ups e histórico de <strong>{hotswapOld}</strong> para outra instância conectada.
              </DialogDescription>
            </div>
          </div>
          <div className={styles.dialogBody}>
            <div>
              <label htmlFor="wa-hotswap-new" className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                Instância de destino
              </label>
              <select
                id="wa-hotswap-new"
                value={hotswapNew}
                onChange={(e) => setHotswapNew(e.target.value)}
                className={styles.field}
              >
                <option value="">Selecione uma instância</option>
                {qrConnections
                  .filter((c) => c.instance_name !== hotswapOld)
                  .map((c) => (
                    <option key={c.instance_name} value={c.instance_name}>
                      {c.instance_name} ({statusMap[c.instance_name]?.state === "open" ? "Conectado" : "Offline"})
                    </option>
                  ))}
              </select>
            </div>
            <div className={styles.formActions}>
              <Button onClick={() => setHotswapOld(null)} variant="ghost" disabled={hotswapBusy}>
                Cancelar
              </Button>
              <Button onClick={confirmWhatsAppHotswap} disabled={hotswapBusy || !hotswapNew}>
                {hotswapBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowRightLeft className="w-4 h-4" />}
                Confirmar Hotswap
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function WhatsAppPage() {
  return (
    <Suspense
      fallback={
        <div className={cn(styles.page, "flex h-[100dvh] items-center justify-center")}>
          <div className="flex items-center gap-2 text-sm text-[#a5b1a8]">
            <Loader2 className="w-5 h-5 animate-spin text-[#6ee7b7]" aria-hidden="true" />
            Carregando conexões…
          </div>
        </div>
      }
    >
      <WhatsAppPageContent />
    </Suspense>
  );
}
