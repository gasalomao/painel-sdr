/**
 * Trava de serialização por SESSÃO (in-process + lock distribuído opcional via Redis/app_settings).
 *
 * PROBLEMA: cliente manda 2 mensagens em segundos → 2 runs do agent/process
 * disparam EM PARALELO, cada um gerando e enviando sua própria resposta
 * (respostas duplicadas/conflitantes + contexto corrompido).
 *
 * SOLUÇÃO:
 * 1) Cadeia de promises in-process por sessionId (serializa dentro da réplica sem roundtrips extras).
 * 2) Lock distribuído via `acquireDistributedTickLock` / `releaseDistributedTickLock`
 *    (Redis `SET NX PX` + fallback `app_settings` CAS) quando `sessionId` não for sandbox.
 *    Degrada limpo em testes unitários e quando Redis/DB estiverem indisponíveis.
 */

import { acquireDistributedTickLock, releaseDistributedTickLock } from "@/lib/tick-lock";

const locks = new Map<string, Promise<unknown>>();
export const DEFAULT_SESSION_LOCK_TTL_MS = 240_000;

const DISTRIBUTED_RETRY_BASE_MS = 150;
const DISTRIBUTED_RETRY_MAX_MS = 1_000;
const DISTRIBUTED_WAIT_CAP_MS = 120_000;
const DISTRIBUTED_RELEASE_TIMEOUT_MS = 3_000;

export interface SessionLockOptions {
  distributed?: boolean;
}

let distributedOverrideForTests: boolean | null = null;

/** Permite habilitar/desabilitar explicitamente o lock distribuído em testes. */
export function setDistributedSessionLockForTests(enabled: boolean | null): void {
  distributedOverrideForTests = enabled;
}

export function isSandboxSessionId(sessionId: string): boolean {
  const clean = String(sessionId || "").trim();
  if (!clean) return true;
  return /(^|[:_-])sandbox([:_-]|$)/i.test(clean);
}

function isVitestOrTestEnv(): boolean {
  return process.env.VITEST === "true" || process.env.NODE_ENV === "test";
}

function isMockedFn(fn: unknown): boolean {
  return typeof fn === "function" && typeof (fn as { mock?: unknown }).mock === "object";
}

function shouldUseDistributedLock(sessionId: string, options?: SessionLockOptions): boolean {
  if (options?.distributed === false) return false;
  if (isSandboxSessionId(sessionId)) return false;
  if (options?.distributed === true) return true;
  if (distributedOverrideForTests !== null) return distributedOverrideForTests;
  if (isVitestOrTestEnv()) {
    return isMockedFn(acquireDistributedTickLock) || isMockedFn(releaseDistributedTickLock);
  }
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof (t as { unref?: () => void }).unref === "function") {
      (t as { unref: () => void }).unref();
    }
  });
}

async function acquireDistributedSessionOwner(
  distKey: string,
  ttlMs: number,
): Promise<string | null> {
  const safeTtlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_SESSION_LOCK_TTL_MS;
  const maxWaitMs = Math.min(DISTRIBUTED_WAIT_CAP_MS, safeTtlMs);
  const deadline = Date.now() + maxWaitMs;
  let attempt = 0;

  while (true) {
    try {
      const res = await acquireDistributedTickLock(distKey, safeTtlMs);
      if (res.acquired) {
        return res.ownerId;
      }
    } catch {
      return null;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      console.warn(
        `[session-lock] Timeout aguardando lock distribuído (${distKey}) após ${maxWaitMs}ms — seguindo fail-open.`,
      );
      return null;
    }

    attempt += 1;
    const backoff = Math.min(
      DISTRIBUTED_RETRY_MAX_MS,
      DISTRIBUTED_RETRY_BASE_MS + attempt * 50,
    );
    const jitter = Math.floor(Math.random() * 60);
    await sleep(Math.min(remaining, backoff + jitter));
  }
}

async function releaseDistributedOwnerSafe(distKey: string, ownerId: string): Promise<void> {
  try {
    await Promise.race([
      releaseDistributedTickLock(distKey, ownerId),
      sleep(DISTRIBUTED_RELEASE_TIMEOUT_MS),
    ]);
  } catch {
    // Lock expira automaticamente pelo TTL no Redis/app_settings
  }
}

interface InternalLockHandle {
  release: () => void;
  releaseAsync: () => Promise<void>;
}

async function acquireSessionLockInternal(
  sessionId: string,
  ttlMs = DEFAULT_SESSION_LOCK_TTL_MS,
  options?: SessionLockOptions,
): Promise<InternalLockHandle> {
  const previous = locks.get(sessionId) ?? Promise.resolve();
  let released = false;
  let releasePromise: Promise<void> | null = null;
  let releaseResolve!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  locks.set(sessionId, current);

  let watchdog: ReturnType<typeof setTimeout> | null = null;
  let distKey: string | null = null;
  let distOwnerId: string | null = null;

  const finalizeLocalRelease = () => {
    releaseResolve();
    if (locks.get(sessionId) === current) {
      locks.delete(sessionId);
    }
  };

  const releaseAsync = (): Promise<void> => {
    if (releasePromise) return releasePromise;
    if (released) return Promise.resolve();
    released = true;
    if (watchdog) {
      clearTimeout(watchdog);
      watchdog = null;
    }
    const owner = distOwnerId;
    const key = distKey;
    distOwnerId = null;

    if (!owner || !key) {
      finalizeLocalRelease();
      return Promise.resolve();
    }

    releasePromise = releaseDistributedOwnerSafe(key, owner).finally(() => {
      finalizeLocalRelease();
    });
    return releasePromise;
  };

  const release = () => {
    void releaseAsync();
  };

  await previous;

  if (shouldUseDistributedLock(sessionId, options)) {
    distKey = `session:${sessionId}`;
    distOwnerId = await acquireDistributedSessionOwner(distKey, ttlMs);
  }

  if (Number.isFinite(ttlMs) && ttlMs > 0) {
    watchdog = setTimeout(() => {
      if (!released) {
        console.warn(`[session-lock] Watchdog liberou trava órfã após ${ttlMs}ms (${sessionId}).`);
        release();
      }
    }, ttlMs);
    if (typeof (watchdog as { unref?: () => void }).unref === "function") {
      (watchdog as { unref: () => void }).unref();
    }
  }

  return { release, releaseAsync };
}

/**
 * Adquire lock sequencial por sessão com watchdog TTL automático.
 * Se uma execução anterior travar por erro inesperado/hang, o watchdog libera
 * a fila após `ttlMs` para impedir deadlock permanente na conversa.
 */
export async function acquireSessionLock(
  sessionId: string,
  ttlMs = DEFAULT_SESSION_LOCK_TTL_MS,
  options?: SessionLockOptions,
): Promise<() => void> {
  const handle = await acquireSessionLockInternal(sessionId, ttlMs, options);
  return handle.release;
}

export async function withSessionLock<T>(
  sessionId: string,
  fn: () => Promise<T>,
  ttlMs = DEFAULT_SESSION_LOCK_TTL_MS,
  options?: SessionLockOptions,
): Promise<T> {
  const handle = await acquireSessionLockInternal(sessionId, ttlMs, options);
  try {
    return await fn();
  } finally {
    await handle.releaseAsync();
  }
}

/** Visibilidade p/ testes e detecção de contenção. */
export function __pendingLocks(): number {
  return locks.size;
}

export function hasActiveSessionLock(sessionId: string): boolean {
  return locks.has(sessionId);
}

const HANDLED_MESSAGE_TTL_MS = 10 * 60_000;
const HANDLED_MESSAGE_MAX_ENTRIES = 5_000;
const handledSessionMessages = new Map<string, number>();

function pruneHandledMessages(now = Date.now()): void {
  for (const [key, expiresAt] of handledSessionMessages.entries()) {
    if (expiresAt <= now) {
      handledSessionMessages.delete(key);
    }
  }
  if (handledSessionMessages.size > HANDLED_MESSAGE_MAX_ENTRIES) {
    const excess = handledSessionMessages.size - HANDLED_MESSAGE_MAX_ENTRIES;
    let deleted = 0;
    for (const key of handledSessionMessages.keys()) {
      handledSessionMessages.delete(key);
      deleted++;
      if (deleted >= excess) break;
    }
  }
}

function buildHandledKey(lockKey: string, messageId: string): string {
  return `${lockKey}::${messageId}`;
}

/**
 * Registra message_ids já atendidos por um turno para evitar que um segundo
 * turno concorrente responda novamente à mesma mensagem consolidada.
 */
export function markSessionMessagesHandled(
  lockKey: string,
  messageIds: ReadonlyArray<string | null | undefined>,
  nowMs = Date.now(),
): void {
  if (!lockKey || !Array.isArray(messageIds) || messageIds.length === 0) return;
  pruneHandledMessages(nowMs);
  const expiresAt = nowMs + HANDLED_MESSAGE_TTL_MS;
  for (const rawId of messageIds) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id) continue;
    handledSessionMessages.set(buildHandledKey(lockKey, id), expiresAt);
  }
}

export function isSessionMessageHandled(
  lockKey: string,
  messageId: string | null | undefined,
  nowMs = Date.now(),
): boolean {
  const id = typeof messageId === "string" ? messageId.trim() : "";
  if (!lockKey || !id) return false;
  const key = buildHandledKey(lockKey, id);
  const expiresAt = handledSessionMessages.get(key);
  if (!expiresAt) return false;
  if (expiresAt <= nowMs) {
    handledSessionMessages.delete(key);
    return false;
  }
  return true;
}

export function clearSessionHandledMessages(lockKey: string): void {
  const cleanKey = String(lockKey || "").trim();
  if (!cleanKey) return;
  const prefix = `${cleanKey}::`;
  for (const key of handledSessionMessages.keys()) {
    if (key.startsWith(prefix)) {
      handledSessionMessages.delete(key);
    }
  }
}

export function resetHandledMessagesForTests(): void {
  handledSessionMessages.clear();
}
