function parseEnvInt(
  name: string,
  fallback: number,
  min = 0,
  max = 1_000_000
): number {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function parseEnvCsv(name: string, fallback: readonly string[]): string[] {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return [...fallback];
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? Array.from(new Set(items)) : [...fallback];
}

export type ConfiguredThinkingLevel = 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';

function parseThinkingLevel(
  name: string,
  fallback: ConfiguredThinkingLevel
): ConfiguredThinkingLevel {
  const raw = (process.env[name] || '').trim().toUpperCase();
  if (raw === 'MINIMAL' || raw === 'LOW' || raw === 'MEDIUM' || raw === 'HIGH') return raw;
  return fallback;
}

const DEFAULT_GROQ_PREFERRED_ORDER = [
  'meta-llama/llama-4-maverick-17b-128e-instruct',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'openai/gpt-oss-120b',
  'llama-3.3-70b-versatile',
  'moonshotai/kimi-k2-instruct',
  'qwen/qwen3-32b',
  'openai/gpt-oss-20b',
  'llama-3.1-8b-instant',
] as const;

const DEFAULT_GROQ_HIGH_ACCURACY = [
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'openai/gpt-oss-120b',
  'llama-3.3-70b-versatile',
  'qwen/qwen3-32b',
] as const;

const DEFAULT_GROQ_ALL = [
  ...DEFAULT_GROQ_HIGH_ACCURACY,
  'openai/gpt-oss-20b',
  'llama-3.1-8b-instant',
] as const;

const DEFAULT_GROQ_VISION = [
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'meta-llama/llama-4-maverick-17b-128e-instruct',
] as const;

const DEFAULT_XAI_MODELS = [
  'grok-4.20-non-reasoning',
  'grok-4.3',
  'grok-4.7',
  'grok-4-1-fast-non-reasoning',
  'grok-4-fast-non-reasoning',
  'grok-4.1-fast',
  'grok-4-fast',
  'grok-4',
  'grok-3',
] as const;

const DEFAULT_OPENROUTER_MODELS = ['openrouter/free'] as const;

export const PROMPT_VERSION =
  process.env.PROMPT_VERSION?.trim() || 'v4.0.0';

export const FIRESTORE_CACHE_ENABLED =
  process.env.FIRESTORE_CACHE_ENABLED !== 'false';

export const IS_DEV = process.env.NODE_ENV !== 'production';

export const DEV_MOCK =
  process.env.DEV_MOCK === 'true' ||
  process.env.DEV_MOCK === '1' ||
  process.env.DEV_MOCK === 'yes';

export const DEV_MAX_PAGES = parseEnvInt('DEV_MAX_PAGES', 0, 0, 500);

export const AI_CONFIG = {
  isDev: IS_DEV,
  devMock: DEV_MOCK,
  devMaxPages: DEV_MAX_PAGES,
  promptVersion: PROMPT_VERSION,
  firestoreCacheEnabled: FIRESTORE_CACHE_ENABLED,

  // Gemini model IDs (in dev default to cheapest model Flash-Lite; in prod default to gemini-4-hydrogen)
  geminiPrimaryModel:
    process.env.GEMINI_PRIMARY_MODEL?.trim() ||
    (IS_DEV
      ? (process.env.GEMINI_BACKUP_MODEL?.trim() || 'gemini-3.5-flash-lite')
      : 'gemini-4-hydrogen'),
  geminiBackupModel:
    process.env.GEMINI_BACKUP_MODEL?.trim() || 'gemini-3.5-flash-lite',
  geminiTtsPrimaryModel:
    process.env.GEMINI_TTS_PRIMARY_MODEL?.trim() ||
    (IS_DEV
      ? (process.env.GEMINI_TTS_BACKUP_MODEL?.trim() || 'gemini-3.8-flash-lite-tts')
      : 'gemini-3.8-flash-tts'),
  geminiTtsBackupModel:
    process.env.GEMINI_TTS_BACKUP_MODEL?.trim() || 'gemini-3.8-flash-lite-tts',

  // Minimal / disabled thinking budget for summarization so output quota goes to content
  geminiSummarizationThinkingBudget: parseEnvInt(
    'GEMINI_SUMMARIZATION_THINKING_BUDGET',
    0,
    0,
    24_576
  ),
  geminiSummarizationThinkingLevel: parseThinkingLevel(
    'GEMINI_SUMMARIZATION_THINKING_LEVEL',
    'MINIMAL'
  ),

  // Gemini chunking (target 8–10 pages/slides per call)
  geminiChunkTargetPages: parseEnvInt('GEMINI_CHUNK_PAGES', 9, 4, 20),
  geminiChunkMaxPages: parseEnvInt('GEMINI_CHUNK_MAX_PAGES', 10, 4, 24),
  geminiChunkMaxChars: parseEnvInt('GEMINI_CHUNK_MAX_CHARS', 28_000, 6_000, 120_000),

  // Fallback chunking (Groq 8k TPM: keep total chunk request strictly under 2,800 input tokens)
  fallbackChunkMaxInputTokens: parseEnvInt(
    'FALLBACK_CHUNK_MAX_INPUT_TOKENS',
    2600,
    800,
    6000
  ),
  // Tiny carryover context card budget (~150 tokens)
  contextCardMaxTokens: parseEnvInt('CONTEXT_CARD_MAX_TOKENS', 150, 60, 300),

  // External fallback provider model lists
  groqPreferredOrder: parseEnvCsv(
    'GROQ_PREFERRED_MODELS',
    DEFAULT_GROQ_PREFERRED_ORDER
  ),
  groqHighAccuracyModels: parseEnvCsv(
    'GROQ_HIGH_ACCURACY_MODELS',
    DEFAULT_GROQ_HIGH_ACCURACY
  ),
  groqAllModels: parseEnvCsv('GROQ_ALL_MODELS', DEFAULT_GROQ_ALL),
  groqVisionModels: parseEnvCsv('GROQ_VISION_MODELS', DEFAULT_GROQ_VISION),
  xaiGrokModels: parseEnvCsv('GROK_MODELS', DEFAULT_XAI_MODELS),
  openRouterModels: parseEnvCsv(
    'OPENROUTER_MODELS',
    DEFAULT_OPENROUTER_MODELS
  ),
} as const;
