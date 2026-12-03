/**
 * Armazenamento isolado por tenant + agente para o Sandbox de Testes (/agente).
 *
 * Nunca lê nem escreve em chaves legadas sem `clientId` (`sdr_test_messages_${agentId}`)
 * para impedir qualquer vazamento de conversa entre contas ou perfis no mesmo navegador.
 */

export type SandboxStoredMessage = {
  role: "user" | "agent" | "tool";
  content: string;
  isError?: boolean;
};

export const SANDBOX_STORAGE_PREFIX = "sdr_test_messages_v2_";
export const MAX_SANDBOX_MESSAGES = 100;

const LEGACY_UNSCOPED_KEY_RE = /^sdr_test_messages_\d+$/;

function normalizeClientId(clientId: string | null | undefined): string {
  return typeof clientId === "string" ? clientId.trim() : "";
}

function isValidAgentId(agentId: number | null | undefined): agentId is number {
  return typeof agentId === "number" && Number.isSafeInteger(agentId) && agentId > 0;
}

export function buildSandboxScopeKey(
  clientId: string | null | undefined,
  agentId: number | null | undefined,
): string | null {
  const cleanClientId = normalizeClientId(clientId);
  if (!cleanClientId || !isValidAgentId(agentId)) return null;
  return `${cleanClientId}:${agentId}`;
}

export function buildSandboxStorageKey(
  clientId: string | null | undefined,
  agentId: number | null | undefined,
): string | null {
  const cleanClientId = normalizeClientId(clientId);
  if (!cleanClientId || !isValidAgentId(agentId)) return null;
  return `${SANDBOX_STORAGE_PREFIX}${cleanClientId}_${agentId}`;
}

export function readSandboxMessages(
  storage: Pick<Storage, "getItem"> | null | undefined,
  clientId: string | null | undefined,
  agentId: number | null | undefined,
): SandboxStoredMessage[] {
  const key = buildSandboxStorageKey(clientId, agentId);
  if (!storage || !key) return [];
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const sanitized: SandboxStoredMessage[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (rec.role !== "user" && rec.role !== "agent" && rec.role !== "tool") continue;
      if (typeof rec.content !== "string") continue;
      sanitized.push(
        typeof rec.isError === "boolean"
          ? { role: rec.role, content: rec.content, isError: rec.isError }
          : { role: rec.role, content: rec.content },
      );
    }
    return sanitized.slice(-MAX_SANDBOX_MESSAGES);
  } catch {
    return [];
  }
}

export function writeSandboxMessages(
  storage: Pick<Storage, "setItem"> | null | undefined,
  clientId: string | null | undefined,
  agentId: number | null | undefined,
  messages: SandboxStoredMessage[],
): void {
  const key = buildSandboxStorageKey(clientId, agentId);
  if (!storage || !key) return;
  try {
    const clipped = messages.slice(-MAX_SANDBOX_MESSAGES);
    storage.setItem(key, JSON.stringify(clipped));
  } catch {
    // Ignora falha de quota do navegador
  }
}

export function clearSandboxMessages(
  storage: Pick<Storage, "removeItem"> | null | undefined,
  clientId: string | null | undefined,
  agentId: number | null | undefined,
): void {
  if (!storage) return;
  const key = buildSandboxStorageKey(clientId, agentId);
  try {
    if (key) storage.removeItem(key);
    if (isValidAgentId(agentId)) {
      storage.removeItem(`sdr_test_messages_${agentId}`);
    }
  } catch {
    // Ignora falha de storage
  }
}

export function purgeLegacyUnscopedSandboxKeys(
  storage: Pick<Storage, "length" | "key" | "removeItem"> | null | undefined,
): number {
  if (!storage) return 0;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && LEGACY_UNSCOPED_KEY_RE.test(key)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      storage.removeItem(key);
    }
    return keysToRemove.length;
  } catch {
    return 0;
  }
}

export function buildSandboxRemoteJid(
  channel: "whatsapp" | "instagram",
  clientId: string,
  agentId: number,
): string {
  const safeClient = normalizeClientId(clientId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || "tenant";
  const safeAgentId = isValidAgentId(agentId) ? agentId : 0;
  return channel === "instagram"
    ? `ig:sandbox_${safeClient}_${safeAgentId}`
    : `sandbox_${safeClient}_${safeAgentId}`;
}
