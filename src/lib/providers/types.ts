/**
 * Interface comum de provedor de mensageria (WhatsApp & Instagram).
 *
 * Permite que o painel SDR troque de provedor (Evolution API → Evolution GO,
 * WhatsApp Cloud API, Instagram Official API / Browser) sem tocar no resto do sistema.
 *
 * O channel.ts roteia pra o provedor certo baseado em `channel_connections.provider`.
 */

/** Tipos canônicos de provedores suportados em `channel_connections.provider`. */
export type ChannelProviderType =
  | "evolution"
  | "evolution_go"
  | "whatsapp_cloud"
  | "instagram_official"
  | "instagram_browser";

export const WHATSAPP_PROVIDERS = ["evolution", "evolution_go", "whatsapp_cloud"] as const;
export const INSTAGRAM_PROVIDERS = ["instagram_official", "instagram_browser"] as const;

/**
 * Retorna `true` se o provider pertence à família Instagram (`instagram_official` / `instagram_browser`).
 */
export function isInstagramProvider(provider: string | null | undefined): boolean {
  const normalized = String(provider || "").trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === "instagram_official" ||
    normalized === "instagram_browser" ||
    normalized.startsWith("instagram_")
  );
}

/**
 * Retorna `true` se o provider pertence explicitamente à família WhatsApp.
 */
export function isWhatsAppProvider(provider: string | null | undefined): boolean {
  const normalized = String(provider || "").trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === "evolution" ||
    normalized === "evolution_v2" ||
    normalized === "evolution_go" ||
    normalized === "whatsapp_cloud"
  );
}

/**
 * Resolve a família canônica do canal a partir do provider (`"instagram"` vs `"whatsapp"`).
 */
export function getChannelFamily(provider: string | null | undefined): "whatsapp" | "instagram" {
  return isInstagramProvider(provider) ? "instagram" : "whatsapp";
}

/** Resultado de envio de mensagem (normalizado entre providers). */
export interface SendResult {
  ok: boolean;
  messageId?: string;
  status?: string;
  error?: string;
}

/** Mídia suportada por todos os provedores. */
export interface MediaData {
  type: "image" | "audio" | "video" | "document";
  base64?: string;
  url?: string;
  mediaUrl?: string;
  fileName?: string;
  mimetype?: string;
}

/** Status de conexão normalizado. */
export interface ConnectionStatus {
  state: "open" | "close" | "connecting" | "not_found" | "unknown";
  data?: any;
}

/** QR Code para pareamento. */
export interface QRCodeResult {
  qr?: string;
  base64?: string;
  pairingCode?: string;
  error?: string;
}

/** Interface que TODO provedor de WhatsApp deve implementar. */
export interface WhatsAppProvider {
  /** Nome identificador do provedor (ex: "evolution", "evolution_go"). */
  readonly name: string;

  /** Enviar mensagem de texto. */
  sendText(
    remoteJid: string,
    text: string,
    instanceName: string,
    options?: { delay?: number; linkPreview?: boolean }
  ): Promise<SendResult>;

  /** Enviar mídia (imagem/áudio/vídeo/documento). */
  sendMedia(remoteJid: string, caption: string, media: MediaData, instanceName: string, options?: { delay?: number }): Promise<SendResult>;

  /** Status de conexão da instância. */
  getStatus(instanceName: string): Promise<ConnectionStatus>;

  /** Obter QR Code para pareamento. */
  getQR(instanceName: string): Promise<QRCodeResult>;

  /** Verificar se números têm WhatsApp. */
  checkNumbers(numbers: string[], instanceName: string): Promise<Record<string, boolean>>;

  /** Verificar números com detalhe (jid resolvido). */
  checkNumbersDetailed(
    numbers: string[],
    instanceName: string
  ): Promise<Record<string, { exists: boolean; jid: string | null }>>;

  /** Buscar foto de perfil (null se não suportado pelo provider). */
  fetchProfilePicture(remoteJid: string, instanceName: string): Promise<string | null>;
}
