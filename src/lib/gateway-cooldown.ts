/**
 * Cooldown de GATEWAY de assinatura entre contas — em MEMÓRIA (não persiste).
 *
 * POR QUE EXISTE: quando uma conta conectada (endpoint) esgota o uso grátis
 * (429/quota) ou a credencial morre (401/403), o roteador de IA deve pular ela
 * e tentar OUTRA conta conectada. Este módulo diz "esta conta está descansando,
 * pule por enquanto" — exatamente o que `deepseek-chat-manager` faz pra tokens
 * DeepSeek, agora portado pro lado gateway.
 *
 * POR QUE EM MEMÓRIA (não banco): um restart do painel deve RETENTAR as contas
 * (o cooldown já pode ter passado, ou o problema era efêmero). Persistir criaria
 * o risco de uma conta ficar marcada pra sempre. Em memória, cada restart é uma
 * folha em branco — comportamento correto pra quota que reseta com o tempo.
 *
 * Server-only (estado de processo). No deploy single-instance (Easypanel) isso
 * é suficiente; multi-instância poderia divergir, mas o custo de divergir é só
 * "tentar uma conta que talvez ainda esteja em cooldown" — não-fatal.
 *
 * Semântica (igual ao DeepSeek / spec 9Router):
 *   - 429 / quota  → cooldown TEMPORÁRIO (volta sozinha depois do prazo).
 *   - 401 / 403    → marcado MORTO (pula sempre até restart — credencial inválida).
 *   - 5xx (HTTP)   → cooldown temporário (evita martelar a conta em queda;
 *                    o roteador marca e segue pra próxima conta).
 *   - Rede/timeout puro (sem status HTTP) → NÃO marca aqui — só failover
 *     imediato pra outra conta; a próxima msg retenta esta.
 */

/** Cooldown temporário: endpointId → timestamp (ms) até quando pular. */
const COOLDOWN = new Map<string, number>();
/** Endpoint "morto": credencial inválida (401/403). Pula até restart. */
const DEAD = new Set<string>();
/** Última vez que cada endpoint foi marcado (evita sondar cooldown recém-criado). */
const MARKED_AT = new Map<string, number>();

const MAX_TRACKED_ENDPOINTS = 1000;
const MARKED_AT_TTL_MS = 2 * 60 * 60 * 1000; // 2h

/** Cooldown padrão pós-429 (recuo). Sobrescrevível p/ testes/flexibilidade. */
const DEFAULT_429_COOLDOWN_MS = 5 * 60 * 1000; // 5 min

/** Idade mínima de um cooldown antes de permitir uma sonda real. */
const MIN_PROBE_AGE_MS = 3_000;

function sweepAndCapCooldownState(now = Date.now()): void {
  for (const [id, until] of COOLDOWN.entries()) {
    if (now >= until) {
      COOLDOWN.delete(id);
      MARKED_AT.delete(id);
    }
  }
  for (const [id, ts] of MARKED_AT.entries()) {
    if (!COOLDOWN.has(id) && now - ts >= MARKED_AT_TTL_MS) {
      MARKED_AT.delete(id);
    }
  }
  while (COOLDOWN.size > MAX_TRACKED_ENDPOINTS) {
    const oldest = COOLDOWN.keys().next().value;
    if (!oldest) break;
    COOLDOWN.delete(oldest);
  }
  while (MARKED_AT.size > MAX_TRACKED_ENDPOINTS) {
    const oldest = MARKED_AT.keys().next().value;
    if (!oldest) break;
    MARKED_AT.delete(oldest);
  }
  while (DEAD.size > MAX_TRACKED_ENDPOINTS) {
    const oldest = DEAD.keys().next().value;
    if (!oldest) break;
    DEAD.delete(oldest);
  }
}

/**
 * Marca um endpoint em cooldown TEMPORÁRIO (usar após 429/quota). Recuo
 * exponencial leve: se já estava em cooldown, dobra o prazo (cap em 1h).
 */
export function markEndpointCooldown(id: string, ms: number = DEFAULT_429_COOLDOWN_MS): void {
  if (!id) return;
  const now = Date.now();
  sweepAndCapCooldownState(now);
  if (MARKED_AT.has(id)) MARKED_AT.delete(id);
  MARKED_AT.set(id, now);
  const current = COOLDOWN.get(id);
  if (COOLDOWN.has(id)) COOLDOWN.delete(id);
  // Recuo: se ainda está em cooldown, estende (até 60min).
  if (current && current > now) {
    const extended = Math.min(60 * 60 * 1000, (current - now) * 2 + now + ms);
    COOLDOWN.set(id, extended);
  } else {
    COOLDOWN.set(id, now + ms);
  }
  sweepAndCapCooldownState(now);
}

/** Marca um endpoint como MORTO (401/403 — credencial inválida). Pula até restart. */
export function markEndpointDead(id: string): void {
  if (!id) return;
  if (DEAD.has(id)) DEAD.delete(id);
  DEAD.add(id);
  sweepAndCapCooldownState();
}

/**
 * Libera um endpoint imediatamente (cooldown E marca de morto).
 * Usado quando uma chamada real dá certo: prova viva de que a credencial e o
 * modelo funcionam, então o estado negativo em memória estava desatualizado.
 */
export function clearEndpointCooldown(id: string): void {
  if (!id) return;
  COOLDOWN.delete(id);
  DEAD.delete(id);
  MARKED_AT.delete(id);
}

/**
 * A sonda só vale a pena se o cooldown tem alguma idade: logo após um 429 real,
 * repetir a chamada é justamente o que o cooldown existe para evitar.
 */
export function canProbeEndpoint(id: string, minAgeMs: number = MIN_PROBE_AGE_MS): boolean {
  if (!id) return false;
  const markedAt = MARKED_AT.get(id);
  if (!markedAt) return true;
  return Date.now() - markedAt >= minAgeMs;
}

/** Verdadeiro se o endpoint NÃO deve ser tentado agora (cooldown OU morto). */
export function isEndpointUnavailable(id: string): boolean {
  if (!id) return false;
  if (DEAD.has(id)) return true;
  const until = COOLDOWN.get(id);
  if (!until) return false;
  if (Date.now() >= until) {
    COOLDOWN.delete(id);
    MARKED_AT.delete(id);
    return false;
  } // expirou → libera
  return true;
}

/** Verdadeiro só se está em cooldown temporário (não morto). */
export function isEndpointCooling(id: string): boolean {
  if (!id || DEAD.has(id)) return false;
  const until = COOLDOWN.get(id);
  if (!until) return false;
  if (Date.now() >= until) {
    COOLDOWN.delete(id);
    MARKED_AT.delete(id);
    return false;
  }
  return true;
}

/** Verdadeiro se está marcado como morto (401/403). */
export function isEndpointDead(id: string): boolean {
  return !!id && DEAD.has(id);
}

const RESET_HOOKS_SYM = Symbol.for("painel_sdr.ai_cooldown_reset_hooks");

function getGlobalResetHooks(): Set<() => void> {
  const g = globalThis as Record<symbol, unknown>;
  if (!(g[RESET_HOOKS_SYM] instanceof Set)) {
    g[RESET_HOOKS_SYM] = new Set<() => void>();
  }
  return g[RESET_HOOKS_SYM] as Set<() => void>;
}

/** Limpa todo o estado (testes / reset manual). */
export function resetGatewayCooldown(): void {
  COOLDOWN.clear();
  DEAD.clear();
  MARKED_AT.clear();
  for (const hook of getGlobalResetHooks()) {
    try {
      hook();
    } catch {
      /* no-op */
    }
  }
}
