import crypto from 'crypto';
import type { AuditProvider } from './aiAudit.ts';

function readPositiveIntEnv(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.floor(parsed);
}

export const AI_MAX_CALLS_PER_JOB = readPositiveIntEnv('MAX_AI_CALLS_PER_JOB', 90, 1);
export const AI_REQUEST_TIMEOUT_MS = readPositiveIntEnv('AI_REQUEST_TIMEOUT_MS', 45_000, 5_000);
export const GROQ_TPM_LIMIT = readPositiveIntEnv('GROQ_TPM_LIMIT', 6000, 1000);
export const CIRCUIT_BREAKER_THRESHOLD = readPositiveIntEnv('CIRCUIT_BREAKER_THRESHOLD', 5, 2);
export const CIRCUIT_BREAKER_OPEN_MS = readPositiveIntEnv('CIRCUIT_BREAKER_OPEN_MS', 60_000, 5_000);
export const MAX_ATTEMPTS_PER_KEY = 2;

export type ErrorDisposition =
  | 'rate_limit'
  | 'transient'
  | 'bad_request'
  | 'auth_disabled'
  | 'payload_too_large'
  | 'not_found';

// Permanently disabled keys (401 / 403 / 402 credits exhausted) for process lifetime
const disabledKeyFingerprints = new Set<string>();
// Per-(provider, keyFingerprint, optionalModel) rate-limit cooldown until epoch ms
const keyCooldownUntil = new Map<string, number>();

// Per-provider circuit breaker state
const circuitState = new Map<AuditProvider, { consecutiveFailures: number; openUntil: number }>();

// Per-provider sliding-window TPM log (entries within last 60s)
const tpmWindowLog = new Map<AuditProvider, Array<{ at: number; tokens: number }>>();

export function getKeyFingerprint(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 14);
}

export function isProviderKeyDisabled(provider: AuditProvider, apiKey: string): boolean {
  return disabledKeyFingerprints.has(`${provider}:${getKeyFingerprint(apiKey)}`);
}

export function disableProviderKey(provider: AuditProvider, apiKey: string, reason = 'auth'): void {
  const fp = getKeyFingerprint(apiKey);
  const tag = `${provider}:${fp}`;
  if (!disabledKeyFingerprints.has(tag)) {
    disabledKeyFingerprints.add(tag);
    console.warn(`[AI-Key] Disabled ${provider} key (${fp}) permanently for session (${reason}).`);
  }
}

export function setKeyRateLimitCooldown(
  provider: AuditProvider,
  apiKey: string,
  cooldownMs: number,
  model?: string
): void {
  const fp = getKeyFingerprint(apiKey);
  const until = Date.now() + Math.max(1000, cooldownMs);
  keyCooldownUntil.set(`${provider}:${fp}`, until);
  if (model) {
    keyCooldownUntil.set(`${provider}:${fp}:${model}`, until);
  }
}

export function getKeyCooldownRemainingMs(
  provider: AuditProvider,
  apiKey: string,
  model?: string
): number {
  const fp = getKeyFingerprint(apiKey);
  const now = Date.now();
  const keyUntil = keyCooldownUntil.get(`${provider}:${fp}`) || 0;
  const modelUntil = model ? keyCooldownUntil.get(`${provider}:${fp}:${model}`) || 0 : 0;
  return Math.max(0, Math.max(keyUntil, modelUntil) - now);
}

export function clearKeyCooldown(provider: AuditProvider, apiKey: string, model?: string): void {
  const fp = getKeyFingerprint(apiKey);
  keyCooldownUntil.delete(`${provider}:${fp}`);
  if (model) {
    keyCooldownUntil.delete(`${provider}:${fp}:${model}`);
  }
}

export function isProviderCircuitOpen(provider: AuditProvider): boolean {
  const st = circuitState.get(provider);
  if (!st) return false;
  if (st.openUntil > Date.now()) {
    return true;
  }
  return false;
}

export function getProviderCircuitRemainingMs(provider: AuditProvider): number {
  const st = circuitState.get(provider);
  if (!st) return 0;
  return Math.max(0, st.openUntil - Date.now());
}

// Per-provider last success timestamp for preflight health tracking
const lastProviderSuccessAt = new Map<AuditProvider, number>();

export function recordProviderSuccess(provider: AuditProvider): void {
  circuitState.set(provider, { consecutiveFailures: 0, openUntil: 0 });
  lastProviderSuccessAt.set(provider, Date.now());
}

export function getLastProviderSuccessAt(provider?: AuditProvider): number {
  if (provider) {
    return lastProviderSuccessAt.get(provider) || 0;
  }
  let maxAt = 0;
  for (const at of lastProviderSuccessAt.values()) {
    if (at > maxAt) maxAt = at;
  }
  return maxAt;
}

export function hasRecentProviderSuccess(withinMs = 120_000, provider?: AuditProvider): boolean {
  const lastAt = getLastProviderSuccessAt(provider);
  if (!lastAt) return false;
  return Date.now() - lastAt < withinMs;
}

export function recordProviderFailure(provider: AuditProvider): void {
  const prev = circuitState.get(provider) || { consecutiveFailures: 0, openUntil: 0 };
  const nextFailures = prev.consecutiveFailures + 1;
  if (nextFailures >= CIRCUIT_BREAKER_THRESHOLD) {
    const openUntil = Date.now() + CIRCUIT_BREAKER_OPEN_MS;
    circuitState.set(provider, { consecutiveFailures: nextFailures, openUntil });
    console.warn(
      `[CircuitBreaker] Provider "${provider}" OPEN for ${Math.round(CIRCUIT_BREAKER_OPEN_MS / 1000)}s after ${nextFailures} consecutive failures.`
    );
  } else {
    circuitState.set(provider, { consecutiveFailures: nextFailures, openUntil: 0 });
  }
}

/**
 * Parses Retry-After header (integer seconds or HTTP-date) or message hints.
 */
export function parseRetryAfterMs(
  retryAfterHeader: string | null | undefined,
  bodyOrMsg?: string
): number | undefined {
  if (retryAfterHeader && retryAfterHeader.trim()) {
    const trimmed = retryAfterHeader.trim();
    const asSeconds = Number(trimmed);
    if (Number.isFinite(asSeconds) && asSeconds >= 0) {
      return Math.min(120_000, Math.max(1000, Math.ceil(asSeconds * 1000)));
    }
    const asDate = Date.parse(trimmed);
    if (Number.isFinite(asDate)) {
      const diff = asDate - Date.now();
      if (diff > 0) {
        return Math.min(120_000, Math.max(1000, diff));
      }
    }
  }
  if (bodyOrMsg) {
    const m = bodyOrMsg.match(/retry\s*(?:in|after)\s*(\d+(?:\.\d+)?)\s*(ms|s|m)\b/i)
      || bodyOrMsg.match(/try\s+again\s+in\s+(\d+(?:\.\d+)?)\s*(ms|s|m)\b/i);
    if (m) {
      const val = Number(m[1]);
      const unit = m[2].toLowerCase();
      if (Number.isFinite(val) && val > 0) {
        if (unit === 'ms') return Math.min(120_000, Math.max(1000, Math.ceil(val)));
        if (unit === 'm') return Math.min(120_000, Math.ceil(val * 60_000));
        return Math.min(120_000, Math.max(1000, Math.ceil(val * 1000)));
      }
    }
  }
  return undefined;
}

/**
 * Exponential backoff with full jitter: base 1s, cap 30s.
 * Full jitter returns random value in [0, min(cap, base * 2^attempt)].
 */
export function computeFullJitterBackoffMs(
  attemptIndexZeroBased: number,
  baseMs = 1000,
  capMs = 30_000
): number {
  const exp = Math.min(capMs, baseMs * Math.pow(2, Math.max(0, attemptIndexZeroBased)));
  return Math.max(250, Math.floor(Math.random() * (exp + 1)));
}

export function classifyErrorStatus(
  status: number | string | undefined,
  errMsg = ''
): ErrorDisposition {
  const num = typeof status === 'number' ? status : Number(status);
  if (num === 401 || num === 403 || num === 402) {
    return 'auth_disabled';
  }
  if (num === 400) {
    return 'bad_request';
  }
  if (num === 404) {
    return 'not_found';
  }
  if (num === 413) {
    return 'payload_too_large';
  }
  if (num === 429) {
    return 'rate_limit';
  }
  if (num >= 500 && num < 600) {
    return 'transient';
  }

  // Fallback string inspection when HTTP status wasn't numeric (e.g. SDK errors or AbortError)
  if (/401|403|permission_denied|api_key_invalid|api key not valid|api key expired|billing|consumer_suspended/i.test(errMsg)) {
    return 'auth_disabled';
  }
  if (/\b400\b|invalid_argument/i.test(errMsg)) {
    return 'bad_request';
  }
  if (/\b404\b|not_found/i.test(errMsg)) {
    return 'not_found';
  }
  if (/429|resource_exhausted|rate.?limit|quota/i.test(errMsg)) {
    return 'rate_limit';
  }
  return 'transient';
}

function getProviderTpmLimit(provider: AuditProvider): number | null {
  if (provider === 'groq') return GROQ_TPM_LIMIT;
  const envKey = `${provider.toUpperCase()}_TPM_LIMIT`;
  const raw = process.env[envKey];
  if (!raw) return null;
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : null;
}

/**
 * Client-side sliding-window TPM limiter per provider.
 * For Groq (~6000 TPM), waits for window headroom rather than firing doomed 429s.
 * Returns false if a single request alone exceeds the provider's entire per-minute budget.
 */
export async function acquireProviderTpmSlot(
  provider: AuditProvider,
  estimatedTokens: number
): Promise<boolean> {
  const limit = getProviderTpmLimit(provider);
  if (!limit) return true;

  const safeTokens = Math.max(1, Math.round(estimatedTokens));
  if (safeTokens > limit) {
    return false;
  }

  const windowMs = 60_000;
  for (let pass = 0; pass < 3; pass++) {
    const now = Date.now();
    const entries = (tpmWindowLog.get(provider) || []).filter((e) => now - e.at < windowMs);
    tpmWindowLog.set(provider, entries);

    const used = entries.reduce((sum, e) => sum + e.tokens, 0);
    if (used + safeTokens <= limit) {
      entries.push({ at: now, tokens: safeTokens });
      tpmWindowLog.set(provider, entries);
      return true;
    }

    // Calculate earliest expiry of enough entries to fit `safeTokens`
    let freed = 0;
    let waitUntil = now + 2000;
    for (const entry of entries) {
      freed += entry.tokens;
      waitUntil = entry.at + windowMs + 200;
      if (used - freed + safeTokens <= limit) {
        break;
      }
    }

    const waitMs = Math.min(62_000, Math.max(300, waitUntil - now));
    console.log(
      `[TPM-Limiter:${provider}] Window at ${used}/${limit} tokens (need +${safeTokens}); waiting ${Math.round(waitMs / 1000)}s to avoid 429...`
    );
    await new Promise((r) => setTimeout(r, waitMs));
  }

  // After bounded waits, re-check once more
  const now = Date.now();
  const entries = (tpmWindowLog.get(provider) || []).filter((e) => now - e.at < windowMs);
  const used = entries.reduce((sum, e) => sum + e.tokens, 0);
  if (used + safeTokens <= limit) {
    entries.push({ at: now, tokens: safeTokens });
    tpmWindowLog.set(provider, entries);
    return true;
  }
  return false;
}

/**
 * Estimates when at least one cooldown or circuit breaker is expected to clear (ms).
 * Bounded to [20s, 15min] with a 65s default for typical RPM/TPM resets.
 */
export function getEarliestRecoveryDelayMs(): number {
  const now = Date.now();
  let earliestRemaining: number | null = null;

  for (const until of keyCooldownUntil.values()) {
    const rem = until - now;
    if (rem > 1000 && (earliestRemaining === null || rem < earliestRemaining)) {
      earliestRemaining = rem;
    }
  }
  for (const st of circuitState.values()) {
    const rem = st.openUntil - now;
    if (rem > 1000 && (earliestRemaining === null || rem < earliestRemaining)) {
      earliestRemaining = rem;
    }
  }

  if (earliestRemaining === null) {
    return 65_000;
  }
  return Math.max(20_000, Math.min(15 * 60_000, earliestRemaining + 2000));
}

export function isQuotaOrCooldownExhaustedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /ALL_GEMINI_KEYS_BUSY|CIRCUIT_OPEN_|COMBINED_FALLBACK_FAILED|429|resource_exhausted|quota|rate.?limit|daily limit|JOB_CALL_BUDGET_EXCEEDED|فترة راحة مؤقتة|استراحة قصيرة|استنفاد حصة|تجاوز حد الطلبات|الحد اليومي المجاني/i.test(
    msg
  );
}
