import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export type AuditProvider = 'gemini' | 'groq' | 'xai' | 'openrouter';

export interface AuditCallEntry {
  provider: AuditProvider;
  model: string;
  keyIndex: number; // 1-based index (never log actual secret keys)
  estimatedInputTokens: number;
  attemptNumber: number;
  statusCode: number | string;
  elapsedMs: number;
  stage?: string;
}

interface JobAuditState {
  jobId: string;
  label: string;
  startedAt: number;
  maxCalls: number;
  totalCalls: number;
  totalEstTokens: number;
  callsPerProvider: Record<AuditProvider, number>;
  statusCounts: Record<string, number>;
  cacheHits: { notebook: number; chunk: number };
}

const jobAuditStorage = new AsyncLocalStorage<JobAuditState>();

export class JobBudgetExceededError extends Error {
  readonly jobId: string;
  readonly usedCalls: number;
  readonly maxCalls: number;

  constructor(jobId: string, usedCalls: number, maxCalls: number) {
    super(`JOB_CALL_BUDGET_EXCEEDED::Job ${jobId} reached call limit (${usedCalls}/${maxCalls}).`);
    this.name = 'JobBudgetExceededError';
    this.jobId = jobId;
    this.usedCalls = usedCalls;
    this.maxCalls = maxCalls;
  }
}

export function isJobBudgetExceededError(err: unknown): boolean {
  if (err instanceof JobBudgetExceededError) return true;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return msg.includes('JOB_CALL_BUDGET_EXCEEDED::');
}

function readMaxCallsPerJob(): number {
  const raw = process.env.MAX_AI_CALLS_PER_JOB;
  if (!raw) return 90;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return 90;
  return Math.floor(parsed);
}

/**
 * Checks whether the current job still has call budget left before making a real AI API call.
 * Throws JobBudgetExceededError if the per-job budget is exhausted.
 */
export function assertJobCallBudget(): void {
  const store = jobAuditStorage.getStore();
  if (!store) return;
  if (store.totalCalls >= store.maxCalls) {
    throw new JobBudgetExceededError(store.jobId, store.totalCalls, store.maxCalls);
  }
}

export function getJobCallBudgetStatus(): { used: number; max: number; remaining: number } | null {
  const store = jobAuditStorage.getStore();
  if (!store) return null;
  return {
    used: store.totalCalls,
    max: store.maxCalls,
    remaining: Math.max(0, store.maxCalls - store.totalCalls),
  };
}

export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / 3.2);
}

function collectGeminiContentStats(
  value: unknown,
  seen = new Set<unknown>()
): { textChars: number; mediaParts: number } {
  if (value == null) return { textChars: 0, mediaParts: 0 };
  if (typeof value === 'string') {
    return { textChars: value.length, mediaParts: 0 };
  }
  if (typeof value !== 'object') {
    return { textChars: 0, mediaParts: 0 };
  }
  if (seen.has(value)) return { textChars: 0, mediaParts: 0 };
  seen.add(value);

  let textChars = 0;
  let mediaParts = 0;

  if (Array.isArray(value)) {
    for (const item of value) {
      const sub = collectGeminiContentStats(item, seen);
      textChars += sub.textChars;
      mediaParts += sub.mediaParts;
    }
    return { textChars, mediaParts };
  }

  const obj = value as Record<string, unknown>;
  if (typeof obj.text === 'string') {
    textChars += obj.text.length;
  }
  if (obj.inlineData || obj.fileData) {
    mediaParts += 1;
  }
  if (Array.isArray(obj.parts)) {
    const sub = collectGeminiContentStats(obj.parts, seen);
    textChars += sub.textChars;
    mediaParts += sub.mediaParts;
  }
  if (Array.isArray(obj.contents)) {
    const sub = collectGeminiContentStats(obj.contents, seen);
    textChars += sub.textChars;
    mediaParts += sub.mediaParts;
  }
  return { textChars, mediaParts };
}

export function estimateGeminiInputTokens(
  systemInstruction: string | undefined,
  contents: unknown
): number {
  const sysChars = typeof systemInstruction === 'string' ? systemInstruction.length : 0;
  const { textChars, mediaParts } = collectGeminiContentStats(contents);
  const textTokens = estimateTokensFromChars(sysChars + textChars);
  // Conservative baseline for inline/file media attachments when binary parts are sent
  const mediaTokens = mediaParts * 258;
  return textTokens + mediaTokens;
}

export function estimateOpenAiContentChars(
  systemInstruction: string | undefined,
  userContent: unknown
): number {
  let chars = typeof systemInstruction === 'string' ? systemInstruction.length : 0;
  if (typeof userContent === 'string') {
    chars += userContent.length;
  } else if (Array.isArray(userContent)) {
    for (const part of userContent) {
      if (part && typeof part === 'object') {
        const rec = part as Record<string, unknown>;
        if (typeof rec.text === 'string') {
          chars += rec.text.length;
        } else if (rec.type === 'image_url') {
          chars += 825; // ~258 tokens proxy per image without inflating base64 data URL length
        }
      }
    }
  }
  return chars;
}

export function extractAuditStatusCode(err: unknown): number | string {
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    const rawCode = rec.status ?? rec.statusCode ?? rec.code;
    if (typeof rawCode === 'number' && Number.isFinite(rawCode)) {
      return rawCode;
    }
    if (typeof rawCode === 'string' && /^\d{3}$/.test(rawCode)) {
      return Number(rawCode);
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/timeout|timed out|aborted/i.test(msg)) {
    return 'timeout';
  }
  const codeMatch =
    msg.match(/\bstatus(?:\s+code)?[\s:=]+(\d{3})\b/i) ||
    msg.match(/\bHTTP\s+(\d{3})\b/i) ||
    msg.match(/\b(400|401|402|403|404|408|413|429|500|502|503|504)\b/);
  if (codeMatch) {
    return Number(codeMatch[1]);
  }
  return 'error';
}

export function getCurrentJobAuditId(): string | undefined {
  return jobAuditStorage.getStore()?.jobId;
}

export function recordCacheHit(kind: 'notebook' | 'chunk'): void {
  const store = jobAuditStorage.getStore();
  if (store) {
    store.cacheHits[kind] += 1;
  }
}

export function recordAuditCall(entry: AuditCallEntry): void {
  const store = jobAuditStorage.getStore();
  let callIndex = 1;
  let jobTag = 'standalone';

  if (store) {
    store.totalCalls += 1;
    store.totalEstTokens += Math.max(0, Math.round(entry.estimatedInputTokens));
    store.callsPerProvider[entry.provider] = (store.callsPerProvider[entry.provider] || 0) + 1;
    const statusKey = String(entry.statusCode);
    store.statusCounts[statusKey] = (store.statusCounts[statusKey] || 0) + 1;
    callIndex = store.totalCalls;
    jobTag = `${store.jobId} (${store.label})`;
  }

  const stageBit = entry.stage ? ` stage=${entry.stage}` : '';
  console.log(
    `[AI-AUDIT] job=${jobTag} call=#${callIndex} provider=${entry.provider} model=${entry.model} key=#${entry.keyIndex} estInputTokens=${entry.estimatedInputTokens} attempt=${entry.attemptNumber} status=${entry.statusCode} elapsed=${entry.elapsedMs}ms${stageBit}`
  );
}

export async function runWithJobAudit<T>(
  meta: { jobId?: string; label: string; maxCalls?: number },
  fn: () => Promise<T>
): Promise<T> {
  const maxCalls =
    typeof meta.maxCalls === 'number' && meta.maxCalls >= 1
      ? Math.floor(meta.maxCalls)
      : readMaxCallsPerJob();
  const state: JobAuditState = {
    jobId: meta.jobId || `req_${randomUUID().slice(0, 8)}`,
    label: meta.label,
    startedAt: Date.now(),
    maxCalls,
    totalCalls: 0,
    totalEstTokens: 0,
    callsPerProvider: {
      gemini: 0,
      groq: 0,
      xai: 0,
      openrouter: 0,
    },
    statusCounts: {},
    cacheHits: {
      notebook: 0,
      chunk: 0,
    },
  };

  return jobAuditStorage.run(state, async () => {
    let outcome = 'ok';
    try {
      return await fn();
    } catch (err) {
      outcome = isJobBudgetExceededError(err) ? 'budget_exceeded' : 'error';
      throw err;
    } finally {
      const elapsedTotalMs = Date.now() - state.startedAt;
      console.log(
        `[AI-AUDIT SUMMARY] job=${state.jobId} (${state.label}) outcome=${outcome} totalCalls=${state.totalCalls}/${state.maxCalls} totalEstTokens=${state.totalEstTokens} elapsedTotal=${elapsedTotalMs}ms callsPerProvider=${JSON.stringify(state.callsPerProvider)} statuses=${JSON.stringify(state.statusCounts)} cacheHits=${JSON.stringify(state.cacheHits)}`
      );
    }
  });
}
