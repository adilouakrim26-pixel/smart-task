import crypto from 'crypto';
import { AI_CONFIG } from './aiConfig.ts';
import {
  assertJobCallBudget,
  estimateOpenAiContentChars,
  estimateTokensFromChars,
  extractAuditStatusCode,
  isJobBudgetExceededError,
  recordAuditCall,
  type AuditProvider,
} from './aiAudit.ts';
import {
  AI_REQUEST_TIMEOUT_MS,
  MAX_ATTEMPTS_PER_KEY,
  acquireProviderTpmSlot,
  clearKeyCooldown,
  computeFullJitterBackoffMs,
  disableProviderKey,
  getKeyCooldownRemainingMs,
  isProviderCircuitOpen,
  isProviderKeyDisabled,
  parseRetryAfterMs,
  recordProviderFailure,
  recordProviderSuccess,
  setKeyRateLimitCooldown,
} from './aiResilience.ts';

const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELS_ENDPOINT = 'https://api.groq.com/openai/v1/models';
const XAI_ENDPOINT = 'https://api.x.ai/v1/chat/completions';
const XAI_MODELS_ENDPOINT = 'https://api.x.ai/v1/models';
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

const GROQ_PREFERRED_ORDER = AI_CONFIG.groqPreferredOrder;
const GROQ_HIGH_ACCURACY_FALLBACK = AI_CONFIG.groqHighAccuracyModels;
const GROQ_ALL_FALLBACK = AI_CONFIG.groqAllModels;
const GROQ_VISION_FALLBACK = AI_CONFIG.groqVisionModels;
const XAI_GROK_FALLBACK_MODELS = AI_CONFIG.xaiGrokModels;
const OPENROUTER_MODELS = AI_CONFIG.openRouterModels;

// Cooldown map keyed by `${provider}:${keyFingerprint}:${model}` -> epoch ms until retry
const rateLimitCooldownUntil = new Map<string, number>();
// Invalid-key map keyed by `${provider}:${keyFingerprint}` -> epoch ms until retry
const invalidKeyCooldownUntil = new Map<string, number>();
// Cached model catalog per `${provider}:${keyFingerprint}`
const discoveredModelsCache = new Map<string, { fetchedAt: number; models: string[] }>();

let groqKeyCursor = 0;

function keyFingerprint(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 12);
}

function parseApiKeys(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const clean = part.trim().replace(/^["']|["']$/g, '');
    if (
      clean &&
      clean !== 'MY_GROQ_API_KEY' &&
      clean !== 'MY_GROK_API_KEY' &&
      clean !== 'MY_XAI_API_KEY' &&
      clean !== 'MY_OPENROUTER_API_KEY' &&
      clean !== 'MY_GEMINI_API_KEY' &&
      !seen.has(clean)
    ) {
      seen.add(clean);
      keys.push(clean);
    }
  }
  return keys;
}

function collectIndexedEnvKeys(prefix: string): string[] {
  const values: string[] = [];
  if (process.env[prefix]) values.push(process.env[prefix]!);
  if (process.env[`${prefix}S`]) values.push(process.env[`${prefix}S`]!);
  for (let i = 1; i <= 30; i++) {
    const v1 = process.env[`${prefix}_${i}`];
    if (v1) values.push(v1);
    const v2 = process.env[`${prefix}${i}`];
    if (v2) values.push(v2);
  }
  for (const [envKey, envVal] of Object.entries(process.env)) {
    if (!envVal || typeof envVal !== 'string') continue;
    const upper = envKey.toUpperCase();
    if (
      upper.startsWith(prefix) &&
      !upper.includes('MODEL') &&
      !upper.includes('URL') &&
      !upper.includes('ENDPOINT')
    ) {
      values.push(envVal);
    }
  }
  return parseApiKeys(values.join(','));
}

export function resolveProviderKeys(): {
  groqKeys: string[];
  xaiKeys: string[];
  openRouterKeys: string[];
} {
  const rawGroq = [
    ...collectIndexedEnvKeys('GROQ_API_KEY'),
    ...collectIndexedEnvKeys('GROQ_KEY'),
  ];
  const rawGrok = [
    ...collectIndexedEnvKeys('GROK_API_KEY'),
    ...collectIndexedEnvKeys('XAI_API_KEY'),
    ...collectIndexedEnvKeys('GROK_KEY'),
    ...collectIndexedEnvKeys('XAI_KEY'),
  ];
  const rawOr = [
    ...collectIndexedEnvKeys('OPENROUTER_API_KEY'),
    ...collectIndexedEnvKeys('OPENROUTER_KEY'),
  ];
  const rawGemini = collectIndexedEnvKeys('GEMINI_API_KEY');

  const groqSet = new Set<string>();
  const xaiSet = new Set<string>();
  const orSet = new Set<string>();

  const routeKey = (k: string, defaultTarget: 'groq' | 'xai' | 'openrouter' | 'gemini') => {
    if (!k || k.startsWith('AIza')) return;
    if (k.startsWith('sk-or-')) orSet.add(k);
    else if (k.startsWith('gsk_')) groqSet.add(k);
    else if (k.startsWith('xai-')) xaiSet.add(k);
    else if (defaultTarget === 'groq') groqSet.add(k);
    else if (defaultTarget === 'xai') xaiSet.add(k);
    else if (defaultTarget === 'openrouter') orSet.add(k);
  };

  for (const k of rawGroq) routeKey(k, 'groq');
  for (const k of rawGrok) routeKey(k, 'xai');
  for (const k of rawOr) routeKey(k, 'openrouter');
  // Also auto-detect gsk_ / xai- / sk-or- if pasted into GEMINI_API_KEY* env vars
  for (const k of rawGemini) routeKey(k, 'gemini');

  return {
    groqKeys: Array.from(groqSet),
    xaiKeys: Array.from(xaiSet),
    openRouterKeys: Array.from(orSet),
  };
}

export function hasExternalTextAiConfigured(): boolean {
  const { groqKeys, xaiKeys, openRouterKeys } = resolveProviderKeys();
  return groqKeys.length > 0 || xaiKeys.length > 0 || openRouterKeys.length > 0;
}

async function discoverXaiModels(apiKey: string): Promise<string[]> {
  const cacheKey = `xai:${keyFingerprint(apiKey)}`;
  const cached = discoveredModelsCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < 15 * 60_000) {
    return cached.models;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const resp = await fetch(XAI_MODELS_ENDPOINT, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!resp.ok) {
      return [...XAI_GROK_FALLBACK_MODELS];
    }
    const payload = (await resp.json()) as { data?: Array<{ id?: string }> };
    const rawIds = (payload?.data || [])
      .map((m) => String(m?.id || '').trim())
      .filter((id) => id && !/(?:image|imagine|video|embed|tts|audio|realtime|voice|guard)/i.test(id));

    if (rawIds.length === 0) {
      return [...XAI_GROK_FALLBACK_MODELS];
    }

    const scoreModel = (id: string): number => {
      const idx = XAI_GROK_FALLBACK_MODELS.indexOf(id as (typeof XAI_GROK_FALLBACK_MODELS)[number]);
      if (idx !== -1) return idx;
      if (/^grok-4\.20-non-reasoning/i.test(id)) return 10;
      if (/^grok-4\.[3-9]/i.test(id)) return 12;
      if (/^grok-4-1-fast/i.test(id) || /^grok-4\.1-fast/i.test(id)) return 15;
      if (/^grok-4-fast/i.test(id)) return 18;
      if (/^grok-4\.20/i.test(id)) return 22;
      if (/^grok-4/i.test(id)) return 25;
      if (/^grok-3(?:-latest)?$/i.test(id)) return 40;
      if (/^grok-3-mini/i.test(id)) return 50;
      if (/vision/i.test(id)) return 60;
      return 80;
    };

    const sorted = Array.from(new Set(rawIds)).sort((a, b) => scoreModel(a) - scoreModel(b)).slice(0, 6);
    discoveredModelsCache.set(cacheKey, { fetchedAt: Date.now(), models: sorted });
    return sorted;
  } catch {
    return [...XAI_GROK_FALLBACK_MODELS];
  } finally {
    clearTimeout(timer);
  }
}

async function discoverGroqModels(apiKey: string, highAccuracyOnly: boolean, visionOnly = false): Promise<string[]> {
  const cacheKey = `groq:${keyFingerprint(apiKey)}`;
  let available: string[] | null = null;
  const cached = discoveredModelsCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < 15 * 60_000) {
    available = cached.models;
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const resp = await fetch(GROQ_MODELS_ENDPOINT, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
      });
      if (resp.ok) {
        const payload = (await resp.json()) as { data?: Array<{ id?: string }> };
        available = (payload?.data || [])
          .map((m) => String(m?.id || '').trim())
          .filter(
            (id) =>
              id &&
              !/(?:whisper|tts|playai|guard|safeguard|prompt-guard|orpheus|compound)/i.test(id)
          );
        if (available.length > 0) {
          discoveredModelsCache.set(cacheKey, { fetchedAt: Date.now(), models: available });
        }
      }
    } catch {
      // ignore and fall back to static list
    } finally {
      clearTimeout(timer);
    }
  }

  if (visionOnly) {
    if (!available || available.length === 0) return [...GROQ_VISION_FALLBACK];
    const visionSet = available.filter((id) => /llama-4|vision/i.test(id));
    return visionSet.length > 0 ? visionSet : [...GROQ_VISION_FALLBACK];
  }

  const baseList = highAccuracyOnly ? [...GROQ_HIGH_ACCURACY_FALLBACK] : [...GROQ_ALL_FALLBACK];
  if (!available || available.length === 0) return baseList;

  const availSet = new Set(available);
  const prioritized: string[] = [];
  for (const pref of GROQ_PREFERRED_ORDER) {
    if (!availSet.has(pref)) continue;
    if (highAccuracyOnly && (pref === 'openai/gpt-oss-20b' || pref === 'llama-3.1-8b-instant')) {
      continue;
    }
    prioritized.push(pref);
  }
  return prioritized.length > 0 ? prioritized : baseList;
}

function tryRepairTruncatedJson<T>(text: string): T | null {
  const firstBrace = text.indexOf('{');
  if (firstBrace === -1) return null;
  const sub = text.slice(firstBrace);
  let lastGood = sub.lastIndexOf('},');
  if (lastGood === -1) lastGood = sub.lastIndexOf('}');
  for (let attempts = 0; attempts < 5 && lastGood > 10; attempts++) {
    const candidateBase = sub.slice(0, lastGood + 1).replace(/,\s*$/, '');
    const suffixes = [']}', ']} }', '"]}', '}]}'];
    for (const suffix of suffixes) {
      try {
        const parsed = JSON.parse(candidateBase + suffix) as T;
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        // continue
      }
    }
    lastGood = sub.lastIndexOf('}', lastGood - 1);
  }
  return null;
}

/**
 * Strips `<think>...</think>` reasoning blocks, markdown code fences,
 * and surrounding prose to safely parse a JSON object returned by LLMs.
 */
export function extractJsonObjectFromText<T>(rawText: string): T | null {
  if (!rawText || typeof rawText !== 'string') return null;

  let cleaned = rawText
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .trim();

  if (/<think\b/i.test(cleaned) && !cleaned.includes('{')) {
    return null;
  }

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  } else if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  }

  try {
    const parsed = JSON.parse(cleaned) as T;
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // Fallback to balanced brace extraction below
  }

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const candidate = cleaned.slice(firstBrace, lastBrace + 1);
    try {
      const parsed = JSON.parse(candidate) as T;
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let i = firstBrace; i < cleaned.length; i++) {
        const ch = cleaned[i];
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === '\\' && inString) {
          escaped = true;
          continue;
        }
        if (ch === '"') {
          inString = !inString;
          continue;
        }
        if (!inString) {
          if (ch === '{') depth += 1;
          else if (ch === '}') {
            depth -= 1;
            if (depth === 0) {
              try {
                const slice = cleaned.slice(firstBrace, i + 1);
                const parsed = JSON.parse(slice) as T;
                if (parsed && typeof parsed === 'object') return parsed;
              } catch {
                // Keep searching
              }
              break;
            }
          }
        }
      }
    }
  }

  return tryRepairTruncatedJson<T>(cleaned);
}

function parseRetryDelayMs(status: number, bodyText: string, headerVal: string | null): number {
  if (headerVal) {
    const sec = Number(headerVal);
    if (Number.isFinite(sec) && sec > 0) return Math.min(60_000, Math.ceil(sec * 1000));
  }
  const match = bodyText.match(/try again in\s+(\d+(?:\.\d+)?)\s*(ms|s|m)/i);
  if (match) {
    const num = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (Number.isFinite(num)) {
      if (unit === 'ms') return Math.min(60_000, Math.ceil(num));
      if (unit === 'm') return Math.min(60_000, Math.ceil(num * 60_000));
      return Math.min(60_000, Math.ceil(num * 1000));
    }
  }
  return status === 413 ? 45_000 : 25_000;
}

type UserMessageContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string } }
    >;

async function callOpenAiCompatibleJson<T>(params: {
  endpoint: string;
  provider: AuditProvider;
  providerLabel: string;
  keyIndex: number;
  attemptNumber?: number;
  apiKey: string;
  model: string;
  systemInstruction: string;
  userContent: UserMessageContent;
  timeoutMs: number;
  extraHeaders?: Record<string, string>;
  maxTokens?: number;
  _omitJsonMode?: boolean;
}): Promise<{
  data: T | null;
  authFailed: boolean;
  badRequest?: boolean;
  isTransient?: boolean;
  creditsExhausted?: boolean;
  rateLimitedMs?: number;
  payloadTooLarge?: boolean;
  modelNotFound?: boolean;
  errorNote?: string;
}> {
  const {
    endpoint,
    provider,
    providerLabel,
    keyIndex,
    attemptNumber = 1,
    apiKey,
    model,
    systemInstruction,
    userContent,
    timeoutMs,
    extraHeaders,
    maxTokens = 4096,
    _omitJsonMode = false,
  } = params;

  const isReasoningModel = /(?:gpt-oss|qwen3)/i.test(model);
  const estimatedInputTokens = estimateTokensFromChars(
    estimateOpenAiContentChars(systemInstruction, userContent)
  );

  // Respect per-job hard call budget before firing HTTP request
  assertJobCallBudget();

  // Client-side sliding-window TPM check (especially Groq 6000 TPM budget)
  const hasTpmSlot = await acquireProviderTpmSlot(provider, estimatedInputTokens);
  if (!hasTpmSlot) {
    return {
      data: null,
      authFailed: false,
      payloadTooLarge: true,
      errorNote: `${providerLabel} ${model} (skipped: input ~${estimatedInputTokens}t exceeds TPM budget)`,
    };
  }

  const effectiveTimeoutMs = Math.min(AI_REQUEST_TIMEOUT_MS, Math.max(5_000, timeoutMs));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  const startedAt = Date.now();
  let res: { ok: boolean; status: number; text: string; retryAfterHeader: string | null };

  try {
    const body: Record<string, unknown> = {
      model,
      messages: [
        {
          role: 'system',
          content: `${systemInstruction}\n\nIMPORTANT OUTPUT FORMAT: Reply ONLY with one valid JSON object matching the requested schema. No markdown fences, no commentary, no <think> tags.`,
        },
        {
          role: 'user',
          content: userContent,
        },
      ],
      temperature: 0.25,
      max_tokens: maxTokens,
    };
    if (!_omitJsonMode) {
      body.response_format = { type: 'json_object' };
      if (isReasoningModel) {
        body.reasoning_effort = 'low';
      }
    }

    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...(extraHeaders || {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await resp.text();
    recordAuditCall({
      provider,
      model,
      keyIndex,
      estimatedInputTokens,
      attemptNumber,
      statusCode: resp.status,
      elapsedMs: Date.now() - startedAt,
    });
    res = {
      ok: resp.ok,
      status: resp.status,
      text,
      retryAfterHeader: resp.headers.get('retry-after'),
    };
  } catch (err) {
    recordAuditCall({
      provider,
      model,
      keyIndex,
      estimatedInputTokens,
      attemptNumber,
      statusCode: extractAuditStatusCode(err),
      elapsedMs: Date.now() - startedAt,
    });
    recordProviderFailure(provider);
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401 || res.status === 403 || res.status === 402) {
    const isCredits = res.status === 402 || /credit|balance|quota|billing|payment/i.test(res.text);
    disableProviderKey(provider, apiKey, `HTTP ${res.status}`);
    recordProviderFailure(provider);
    console.warn(`[external-ai:${providerLabel}] key disabled (${res.status}) on ${model}`);
    return {
      data: null,
      authFailed: true,
      creditsExhausted: isCredits,
      errorNote: `${providerLabel} (${res.status})`,
    };
  }

  if (res.status === 400) {
    if (!_omitJsonMode) {
      console.warn(`[external-ai:${providerLabel}] HTTP 400 on ${model}; retrying once without response_format/reasoning_effort: ${res.text.slice(0, 140)}`);
      return callOpenAiCompatibleJson<T>({
        ...params,
        attemptNumber: attemptNumber + 1,
        _omitJsonMode: true,
      });
    }
    console.warn(`[external-ai:${providerLabel}] HTTP 400 on ${model}: ${res.text.slice(0, 160)}`);
    return {
      data: null,
      authFailed: false,
      badRequest: true,
      errorNote: `${providerLabel} ${model} (400)`,
    };
  }

  if (res.status === 404) {
    console.warn(`[external-ai:${providerLabel}] model not found (404) on ${model}`);
    return {
      data: null,
      authFailed: false,
      modelNotFound: true,
      errorNote: `${providerLabel} ${model} (404)`,
    };
  }

  if (res.status === 413) {
    const retryMs = parseRetryAfterMs(res.retryAfterHeader, res.text) ?? 60_000;
    setKeyRateLimitCooldown(provider, apiKey, retryMs, model);
    recordProviderFailure(provider);
    console.warn(
      `[external-ai:${providerLabel}] HTTP 413 (payload/TPM too large) on ${model}: ${res.text.slice(0, 180)}`
    );
    return {
      data: null,
      authFailed: false,
      payloadTooLarge: true,
      rateLimitedMs: retryMs,
      errorNote: `${providerLabel} ${model} (413 TPM)`,
    };
  }

  if (res.status === 429) {
    const retryMs = parseRetryAfterMs(res.retryAfterHeader, res.text) ?? 60_000;
    setKeyRateLimitCooldown(provider, apiKey, retryMs, model);
    recordProviderFailure(provider);
    console.warn(
      `[external-ai:${providerLabel}] HTTP 429 on ${model} (cooldown ${Math.round(retryMs / 1000)}s, rotating): ${res.text.slice(0, 180)}`
    );
    return {
      data: null,
      authFailed: false,
      rateLimitedMs: retryMs,
      errorNote: `${providerLabel} ${model} (429)`,
    };
  }

  if (!res.ok) {
    recordProviderFailure(provider);
    console.warn(
      `[external-ai:${providerLabel}] HTTP ${res.status} on ${model}: ${res.text.slice(0, 180)}`
    );
    return {
      data: null,
      authFailed: false,
      isTransient: res.status >= 500,
      errorNote: `${providerLabel} ${model} (HTTP ${res.status})`,
    };
  }

  try {
    const envelope = JSON.parse(res.text) as {
      choices?: Array<{ message?: { content?: string | null; reasoning?: string | null } }>;
    };
    const content = envelope?.choices?.[0]?.message?.content;
    if (!content || typeof content !== 'string') {
      console.warn(`[external-ai:${providerLabel}] empty message content from ${model}`);
      return { data: null, authFailed: false, isTransient: true, errorNote: `${providerLabel} ${model} (empty)` };
    }
    const parsed = extractJsonObjectFromText<T>(content);
    if (!parsed) {
      console.warn(
        `[external-ai:${providerLabel}] unparseable JSON from ${model}: ${content.slice(0, 160)}`
      );
      return { data: null, authFailed: false, errorNote: `${providerLabel} ${model} (invalid JSON)` };
    }
    clearKeyCooldown(provider, apiKey, model);
    recordProviderSuccess(provider);
    return { data: parsed, authFailed: false };
  } catch (err) {
    console.warn(
      `[external-ai:${providerLabel}] envelope parse failed on ${model}:`,
      err instanceof Error ? err.message.slice(0, 120) : String(err)
    );
    return { data: null, authFailed: false, errorNote: `${providerLabel} ${model} (parse err)` };
  }
}

export interface ExternalJsonAttemptResult<T> {
  data: T | null;
  providerUsed?: 'groq' | 'xai' | 'openrouter';
  modelUsed?: string;
  failureReasons: string[];
}

export async function tryExternalStructuredJsonDetailed<T>(params: {
  taskLabel: string;
  systemInstruction: string;
  prompt: string;
  imageDataUrls?: string[];
  validate?: (obj: T) => boolean;
  timeoutMs?: number;
  maxTokens?: number;
  groqMaxTokens?: number;
  highAccuracyOnly?: boolean;
  preferProvider?: 'groq' | 'xai';
}): Promise<ExternalJsonAttemptResult<T>> {
  const {
    taskLabel,
    systemInstruction,
    prompt,
    imageDataUrls,
    validate,
    timeoutMs = AI_REQUEST_TIMEOUT_MS,
    maxTokens = 8500,
    groqMaxTokens = 3600,
    highAccuracyOnly = true,
    preferProvider,
  } = params;

  const { groqKeys, xaiKeys, openRouterKeys } = resolveProviderKeys();
  const failureReasons: string[] = [];

  if (groqKeys.length === 0 && xaiKeys.length === 0 && openRouterKeys.length === 0) {
    return { data: null, failureReasons: ['no_external_keys'] };
  }

  const hasImages = Array.isArray(imageDataUrls) && imageDataUrls.length > 0;
  const userContent: UserMessageContent = hasImages
    ? [
        { type: 'text', text: prompt },
        ...imageDataUrls.map((url) => ({
          type: 'image_url' as const,
          image_url: { url },
        })),
      ]
    : prompt;

  const attemptsPerKey = new Map<string, number>();
  const canUseKey = (provider: AuditProvider, apiKey: string): boolean => {
    if (isProviderKeyDisabled(provider, apiKey)) return false;
    const keyTag = `${provider}:${keyFingerprint(apiKey)}`;
    return (attemptsPerKey.get(keyTag) || 0) < MAX_ATTEMPTS_PER_KEY;
  };
  const nextKeyAttempt = (provider: AuditProvider, apiKey: string): number => {
    const keyTag = `${provider}:${keyFingerprint(apiKey)}`;
    const next = (attemptsPerKey.get(keyTag) || 0) + 1;
    attemptsPerKey.set(keyTag, next);
    return next;
  };

  const tryXaiPass = async (): Promise<ExternalJsonAttemptResult<T> | null> => {
    if (xaiKeys.length === 0) return null;
    if (isProviderCircuitOpen('xai')) {
      failureReasons.push('xai: circuit open (60s cooldown)');
      return null;
    }

    let transientFailures = 0;
    for (let kIdx = 0; kIdx < xaiKeys.length; kIdx++) {
      if (isProviderCircuitOpen('xai')) break;
      const apiKey = xaiKeys[kIdx];
      const fp = keyFingerprint(apiKey);
      if (!canUseKey('xai', apiKey) || (invalidKeyCooldownUntil.get(`xai:${fp}`) || 0) > Date.now()) {
        failureReasons.push(`xai#k${kIdx + 1}: disabled/cooldown`);
        continue;
      }

      const xaiModels = await discoverXaiModels(apiKey);
      for (const model of xaiModels) {
        if (isProviderCircuitOpen('xai') || !canUseKey('xai', apiKey)) break;
        const coolKey = `xai:${fp}:${model}`;
        if (
          (rateLimitCooldownUntil.get(coolKey) || 0) > Date.now() ||
          getKeyCooldownRemainingMs('xai', apiKey, model) > 0
        ) {
          continue;
        }

        const attemptNumber = nextKeyAttempt('xai', apiKey);
        try {
          const res = await callOpenAiCompatibleJson<T>({
            endpoint: XAI_ENDPOINT,
            provider: 'xai',
            providerLabel: `xai#k${kIdx + 1}`,
            keyIndex: kIdx + 1,
            attemptNumber,
            apiKey,
            model,
            systemInstruction,
            userContent,
            timeoutMs,
            maxTokens,
          });
          if (res.authFailed) {
            invalidKeyCooldownUntil.set(`xai:${fp}`, Date.now() + 24 * 60 * 60_000);
            if (res.errorNote) failureReasons.push(res.errorNote);
            break;
          }
          if (res.badRequest) {
            rateLimitCooldownUntil.set(coolKey, Date.now() + 30 * 60_000);
            if (res.errorNote) failureReasons.push(res.errorNote);
            continue;
          }
          if (res.rateLimitedMs) {
            rateLimitCooldownUntil.set(coolKey, Date.now() + res.rateLimitedMs);
            if (res.errorNote) failureReasons.push(res.errorNote);
            // 429: put key on cooldown and rotate immediately to next key
            break;
          }
          if (res.modelNotFound) {
            rateLimitCooldownUntil.set(coolKey, Date.now() + 30 * 60_000);
            if (res.errorNote) failureReasons.push(res.errorNote);
            continue;
          }
          if (res.data && (!validate || validate(res.data))) {
            console.log(`[external-ai] ${taskLabel} succeeded via xAI Grok (${model}, key #${kIdx + 1})`);
            return { data: res.data, providerUsed: 'xai', modelUsed: model, failureReasons };
          }
          failureReasons.push(res.errorNote || `xai#k${kIdx + 1} ${model} (validation failed)`);
          if (res.isTransient) {
            const delay = computeFullJitterBackoffMs(transientFailures++);
            await new Promise((r) => setTimeout(r, delay));
          }
        } catch (err) {
          if (isJobBudgetExceededError(err)) throw err;
          const msg = err instanceof Error ? err.message.slice(0, 120) : String(err);
          failureReasons.push(`xai#k${kIdx + 1} ${model} (${msg})`);
          console.warn(`[external-ai:xai#k${kIdx + 1}] ${model} error:`, msg);
          const delay = computeFullJitterBackoffMs(transientFailures++);
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }
    return null;
  };

  const tryGroqPass = async (): Promise<ExternalJsonAttemptResult<T> | null> => {
    if (groqKeys.length === 0) return null;
    if (isProviderCircuitOpen('groq')) {
      failureReasons.push('groq: circuit open (60s cooldown)');
      return null;
    }

    const estimatedInputTokens = estimateTokensFromChars(
      estimateOpenAiContentChars(systemInstruction, userContent)
    );
    const startKeyCursor = groqKeyCursor++ % groqKeys.length;

    let candidateModels: string[] = hasImages ? [...GROQ_VISION_FALLBACK] : [...GROQ_HIGH_ACCURACY_FALLBACK];
    for (const key of groqKeys) {
      const fp = keyFingerprint(key);
      if (!isProviderKeyDisabled('groq', key) && (invalidKeyCooldownUntil.get(`groq:${fp}`) || 0) <= Date.now()) {
        candidateModels = await discoverGroqModels(key, highAccuracyOnly, hasImages);
        break;
      }
    }

    let transientFailures = 0;
    for (let offset = 0; offset < groqKeys.length; offset++) {
      if (isProviderCircuitOpen('groq')) break;
      const kIdx = (startKeyCursor + offset) % groqKeys.length;
      const apiKey = groqKeys[kIdx];
      const fp = keyFingerprint(apiKey);
      if (!canUseKey('groq', apiKey) || (invalidKeyCooldownUntil.get(`groq:${fp}`) || 0) > Date.now()) {
        continue;
      }

      for (const model of candidateModels) {
        if (isProviderCircuitOpen('groq') || !canUseKey('groq', apiKey)) break;

        const safeGroqMaxTokens =
          /gpt-oss-120b|qwen3-32b/i.test(model)
            ? Math.min(groqMaxTokens, Math.max(1200, 6200 - estimatedInputTokens))
            : Math.min(groqMaxTokens, 4500);
        if (safeGroqMaxTokens < 1200) {
          failureReasons.push(`groq ${model} (input ~${estimatedInputTokens}t > TPM cap)`);
          continue;
        }

        const coolKey = `groq:${fp}:${model}`;
        if (
          (rateLimitCooldownUntil.get(coolKey) || 0) > Date.now() ||
          getKeyCooldownRemainingMs('groq', apiKey, model) > 0
        ) {
          continue;
        }

        const attemptNumber = nextKeyAttempt('groq', apiKey);
        try {
          const res = await callOpenAiCompatibleJson<T>({
            endpoint: GROQ_ENDPOINT,
            provider: 'groq',
            providerLabel: `groq#k${kIdx + 1}`,
            keyIndex: kIdx + 1,
            attemptNumber,
            apiKey,
            model,
            systemInstruction,
            userContent,
            timeoutMs,
            maxTokens: safeGroqMaxTokens,
          });
          if (res.authFailed) {
            invalidKeyCooldownUntil.set(`groq:${fp}`, Date.now() + 24 * 60 * 60_000);
            if (res.errorNote) failureReasons.push(res.errorNote);
            break;
          }
          if (res.badRequest) {
            rateLimitCooldownUntil.set(coolKey, Date.now() + 30 * 60_000);
            if (res.errorNote) failureReasons.push(res.errorNote);
            continue;
          }
          if (res.modelNotFound) {
            rateLimitCooldownUntil.set(coolKey, Date.now() + 30 * 60_000);
            if (res.errorNote) failureReasons.push(res.errorNote);
            continue;
          }
          if (res.rateLimitedMs) {
            rateLimitCooldownUntil.set(coolKey, Date.now() + res.rateLimitedMs);
            if (res.errorNote) failureReasons.push(res.errorNote);
            // 429: cooldown set, rotate immediately to next key
            break;
          }
          if (res.data && (!validate || validate(res.data))) {
            console.log(`[external-ai] ${taskLabel} succeeded via Groq (${model}, key #${kIdx + 1})`);
            return { data: res.data, providerUsed: 'groq', modelUsed: model, failureReasons };
          }
          failureReasons.push(res.errorNote || `groq#k${kIdx + 1} ${model} (validation failed)`);
          if (res.isTransient) {
            const delay = computeFullJitterBackoffMs(transientFailures++);
            await new Promise((r) => setTimeout(r, delay));
          }
        } catch (err) {
          if (isJobBudgetExceededError(err)) throw err;
          const msg = err instanceof Error ? err.message.slice(0, 120) : String(err);
          failureReasons.push(`groq#k${kIdx + 1} ${model} (${msg})`);
          console.warn(`[external-ai:groq#k${kIdx + 1}] ${model} error:`, msg);
          const delay = computeFullJitterBackoffMs(transientFailures++);
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }
    return null;
  };

  // For long/heavy payloads (> 10k chars) or images, xAI Grok handles large contexts cleanly without 8k TPM rejections;
  // otherwise run Groq first (or preferProvider if specified) then xAI then OpenRouter.
  const runXaiFirst = preferProvider === 'xai' || ((hasImages || prompt.length > 10_000) && xaiKeys.length > 0);
  if (runXaiFirst) {
    const xaiRes = await tryXaiPass();
    if (xaiRes) return xaiRes;
    const groqRes = await tryGroqPass();
    if (groqRes) return groqRes;
  } else {
    const groqRes = await tryGroqPass();
    if (groqRes) return groqRes;
    const xaiRes = await tryXaiPass();
    if (xaiRes) return xaiRes;
  }

  if (openRouterKeys.length > 0 && isProviderCircuitOpen('openrouter')) {
    failureReasons.push('openrouter: circuit open (60s cooldown)');
    return { data: null, failureReasons };
  }

  const referer = (process.env.APP_URL || '').trim() || 'https://mon-cahier.local';
  let orTransientFailures = 0;
  for (let kIdx = 0; kIdx < openRouterKeys.length; kIdx++) {
    if (isProviderCircuitOpen('openrouter')) break;
    const apiKey = openRouterKeys[kIdx];
    const fp = keyFingerprint(apiKey);
    if (!canUseKey('openrouter', apiKey) || (invalidKeyCooldownUntil.get(`openrouter:${fp}`) || 0) > Date.now()) {
      continue;
    }
    for (const model of OPENROUTER_MODELS) {
      if (isProviderCircuitOpen('openrouter') || !canUseKey('openrouter', apiKey)) break;
      const coolKey = `openrouter:${fp}:${model}`;
      if (
        (rateLimitCooldownUntil.get(coolKey) || 0) > Date.now() ||
        getKeyCooldownRemainingMs('openrouter', apiKey, model) > 0
      ) {
        continue;
      }
      const attemptNumber = nextKeyAttempt('openrouter', apiKey);
      try {
        const res = await callOpenAiCompatibleJson<T>({
          endpoint: OPENROUTER_ENDPOINT,
          provider: 'openrouter',
          providerLabel: `openrouter#k${kIdx + 1}`,
          keyIndex: kIdx + 1,
          attemptNumber,
          apiKey,
          model,
          systemInstruction,
          userContent,
          timeoutMs,
          maxTokens,
          extraHeaders: {
            'HTTP-Referer': referer,
            'X-Title': 'Mon Cahier',
          },
        });
        if (res.authFailed) {
          invalidKeyCooldownUntil.set(`openrouter:${fp}`, Date.now() + 24 * 60 * 60_000);
          if (res.errorNote) failureReasons.push(res.errorNote);
          break;
        }
        if (res.badRequest || res.modelNotFound) {
          rateLimitCooldownUntil.set(coolKey, Date.now() + 30 * 60_000);
          if (res.errorNote) failureReasons.push(res.errorNote);
          continue;
        }
        if (res.rateLimitedMs) {
          rateLimitCooldownUntil.set(coolKey, Date.now() + res.rateLimitedMs);
          if (res.errorNote) failureReasons.push(res.errorNote);
          break;
        }
        if (res.data && (!validate || validate(res.data))) {
          console.log(
            `[external-ai] ${taskLabel} succeeded via OpenRouter (${model}, key #${kIdx + 1})`
          );
          return {
            data: res.data,
            providerUsed: 'openrouter',
            modelUsed: model,
            failureReasons,
          };
        }
        failureReasons.push(res.errorNote || `openrouter#k${kIdx + 1} ${model} (validation failed)`);
        if (res.isTransient) {
          const delay = computeFullJitterBackoffMs(orTransientFailures++);
          await new Promise((r) => setTimeout(r, delay));
        }
      } catch (err) {
        if (isJobBudgetExceededError(err)) throw err;
        const msg = err instanceof Error ? err.message.slice(0, 120) : String(err);
        failureReasons.push(`openrouter#k${kIdx + 1} ${model} (${msg})`);
        console.warn(`[external-ai:openrouter#k${kIdx + 1}] ${model} error:`, msg);
        const delay = computeFullJitterBackoffMs(orTransientFailures++);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  return { data: null, failureReasons };
}

/**
 * Attempts structured JSON text generation using Groq, xAI Grok, and OpenRouter (`openrouter/free`).
 * Returns `null` if unconfigured or all external attempts fail so callers can handle fallback cleanly.
 */
export async function tryExternalStructuredJson<T>(params: {
  taskLabel: string;
  systemInstruction: string;
  prompt: string;
  imageDataUrls?: string[];
  validate?: (obj: T) => boolean;
  timeoutMs?: number;
  maxTokens?: number;
  groqMaxTokens?: number;
  preferredModelOffset?: number;
  highAccuracyOnly?: boolean;
  preferProvider?: 'groq' | 'xai';
}): Promise<T | null> {
  const result = await tryExternalStructuredJsonDetailed<T>(params);
  return result.data;
}

/**
 * Lightweight ping (<4s, minimal prompt) for preflight check if Gemini is unavailable.
 */
export async function pingExternalTextAi(timeoutMs = 4000): Promise<{
  ok: boolean;
  provider?: 'groq' | 'xai' | 'openrouter';
  model?: string;
  latencyMs?: number;
  error?: string;
}> {
  const { groqKeys, xaiKeys, openRouterKeys } = resolveProviderKeys();
  if (groqKeys.length === 0 && xaiKeys.length === 0 && openRouterKeys.length === 0) {
    return { ok: false, error: 'NO_EXTERNAL_KEYS' };
  }

  // 1. Try Groq with llama-3.1-8b-instant (fastest, lightest)
  if (groqKeys.length > 0 && !isProviderCircuitOpen('groq')) {
    for (let kIdx = 0; kIdx < groqKeys.length; kIdx++) {
      const key = groqKeys[kIdx];
      const fp = keyFingerprint(key);
      if (isProviderKeyDisabled('groq', key) || (invalidKeyCooldownUntil.get(`groq:${fp}`) || 0) > Date.now()) continue;
      const model = 'llama-3.1-8b-instant';
      if ((rateLimitCooldownUntil.get(`groq:${fp}:${model}`) || 0) > Date.now() || getKeyCooldownRemainingMs('groq', key, model) > 0) continue;
      const start = Date.now();
      try {
        const resp = await callOpenAiCompatibleJson<{ ok: boolean }>({
          endpoint: GROQ_ENDPOINT,
          provider: 'groq',
          providerLabel: `Groq Preflight #${kIdx + 1}`,
          keyIndex: kIdx + 1,
          attemptNumber: 1,
          apiKey: key,
          model,
          systemInstruction: 'Respond only with {"ok":true}',
          userContent: 'ping',
          timeoutMs,
          maxTokens: 16,
        });
        if (resp.data) {
          recordProviderSuccess('groq');
          return { ok: true, provider: 'groq', model, latencyMs: Date.now() - start };
        }
      } catch {
        // ignore and try next key/provider
      }
    }
  }

  // 2. Try xAI Grok
  if (xaiKeys.length > 0 && !isProviderCircuitOpen('xai')) {
    for (let kIdx = 0; kIdx < xaiKeys.length; kIdx++) {
      const key = xaiKeys[kIdx];
      const fp = keyFingerprint(key);
      if (isProviderKeyDisabled('xai', key) || (invalidKeyCooldownUntil.get(`xai:${fp}`) || 0) > Date.now()) continue;
      const model = 'grok-4-fast-non-reasoning';
      if ((rateLimitCooldownUntil.get(`xai:${fp}:${model}`) || 0) > Date.now() || getKeyCooldownRemainingMs('xai', key, model) > 0) continue;
      const start = Date.now();
      try {
        const resp = await callOpenAiCompatibleJson<{ ok: boolean }>({
          endpoint: XAI_ENDPOINT,
          provider: 'xai',
          providerLabel: `xAI Preflight #${kIdx + 1}`,
          keyIndex: kIdx + 1,
          attemptNumber: 1,
          apiKey: key,
          model,
          systemInstruction: 'Respond only with {"ok":true}',
          userContent: 'ping',
          timeoutMs,
          maxTokens: 16,
        });
        if (resp.data) {
          recordProviderSuccess('xai');
          return { ok: true, provider: 'xai', model, latencyMs: Date.now() - start };
        }
      } catch {
        // ignore and try next key/provider
      }
    }
  }

  // 3. Try OpenRouter
  if (openRouterKeys.length > 0 && !isProviderCircuitOpen('openrouter')) {
    for (let kIdx = 0; kIdx < openRouterKeys.length; kIdx++) {
      const key = openRouterKeys[kIdx];
      const fp = keyFingerprint(key);
      if (isProviderKeyDisabled('openrouter', key) || (invalidKeyCooldownUntil.get(`openrouter:${fp}`) || 0) > Date.now()) continue;
      const model = OPENROUTER_MODELS[0] || 'openrouter/free';
      if ((rateLimitCooldownUntil.get(`openrouter:${fp}:${model}`) || 0) > Date.now() || getKeyCooldownRemainingMs('openrouter', key, model) > 0) continue;
      const start = Date.now();
      try {
        const resp = await callOpenAiCompatibleJson<{ ok: boolean }>({
          endpoint: OPENROUTER_ENDPOINT,
          provider: 'openrouter',
          providerLabel: `OpenRouter Preflight #${kIdx + 1}`,
          keyIndex: kIdx + 1,
          attemptNumber: 1,
          apiKey: key,
          model,
          systemInstruction: 'Respond only with {"ok":true}',
          userContent: 'ping',
          timeoutMs,
          maxTokens: 16,
        });
        if (resp.data) {
          recordProviderSuccess('openrouter');
          return { ok: true, provider: 'openrouter', model, latencyMs: Date.now() - start };
        }
      } catch {
        // ignore and try next key/provider
      }
    }
  }

  return { ok: false, error: 'ALL_EXTERNAL_PROVIDERS_UNAVAILABLE' };
}
