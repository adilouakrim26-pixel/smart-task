import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  CahierData,
  CahierSection,
  QcmDifficulty,
  QcmFormat,
  QcmQuestion,
  SourceStats,
} from '../src/types/cahier.ts';
import { runWithJobAudit } from './aiAudit.ts';
import { runWithCacheAuth } from './cahierCache.ts';
import type { ChunkContextCard } from './chunkContext.ts';
import { firestoreUpsertWithServerTimestamps } from './firestoreRest.ts';
import {
  formatGeminiError,
  generateQcmFromLesson,
  isWaitingQuotaError,
  processLessonToCahier,
  retrySingleCahierChunk,
  type CahierChunkCheckpointEntry,
  type CahierDetailLevel,
} from './geminiService.ts';

export type BackgroundJobType = 'cahier' | 'qcm';
export type BackgroundJobStatus =
  | 'queued'
  | 'processing'
  | 'waiting_quota'
  | 'done'
  | 'partial'
  | 'failed';

export interface CahierJobMeta {
  roomId: string;
  moduleId: string;
  lessonTitle: string;
  subjectHint: string;
  fileName: string;
  fileType: 'pdf' | 'pptx';
  detailLevel: 'court' | 'equilibre' | 'complet';
}

export interface QcmJobMeta {
  roomId: string;
  anchorLessonId: string;
  anchorLessonTitle: string;
  lessonTitle: string;
  title: string;
  count: number;
  format: QcmFormat;
  difficulty: QcmDifficulty;
  scope: 'lesson' | 'module';
  moduleName?: string;
}

export interface CahierJobResult {
  cahierData: CahierData;
  sourceStats: SourceStats;
  partial?: boolean;
  failedChunkIndices?: number[];
}

export interface QcmJobResult {
  title: string;
  questions: QcmQuestion[];
}

export interface JobProgressEntry {
  step: string;
  detail: string;
  at: number;
}

export interface CahierExecutionParams {
  customRules: string;
  subjectHint: string;
  fileName: string;
  fileType: 'pdf' | 'pptx';
  detailLevel: CahierDetailLevel;
}

export interface QcmExecutionParams {
  cahierData: CahierData;
  count: number;
  format: QcmFormat;
  difficulty: QcmDifficulty;
  scope: 'lesson' | 'module';
  moduleName?: string;
  existingPrompts?: string[];
}

export interface BackgroundJobRecord {
  jobId: string;
  uid: string;
  type: BackgroundJobType;
  roomId: string;
  status: BackgroundJobStatus;
  queuePosition: number;
  totalChunks: number;
  doneChunks: number;
  failedChunkIndices: number[];
  step: string;
  detail: string;
  progressHistory: JobProgressEntry[];
  meta: CahierJobMeta | QcmJobMeta;
  result?: CahierJobResult | QcmJobResult;
  error?: string;
  nextRetryAt?: number;
  quotaRetryAttempts?: number;
  contextCard?: ChunkContextCard;
  chunkCheckpoints?: Record<number, CahierChunkCheckpointEntry>;
  cahierParams?: CahierExecutionParams;
  qcmParams?: QcmExecutionParams;
  inputFilePath?: string;
  claimed: boolean;
  firestoreCreated?: boolean;
  pid: number;
  dedupKey?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BackgroundJobPublicView {
  jobId: string;
  type: BackgroundJobType;
  roomId: string;
  status: BackgroundJobStatus;
  queuePosition: number;
  totalChunks: number;
  doneChunks: number;
  failedChunkIndices: number[];
  step: string;
  detail: string;
  progressHistory: JobProgressEntry[];
  meta: CahierJobMeta | QcmJobMeta;
  result?: CahierJobResult | QcmJobResult;
  error?: string;
  nextRetryAt?: number;
  claimed: boolean;
  createdAt: number;
  updatedAt: number;
}

const JOB_STORAGE_DIR = '/tmp/mon-cahier-bg-jobs';
const JOB_INPUTS_DIR = '/tmp/mon-cahier-job-inputs';
const COMPLETED_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const PARTIAL_CLAIMED_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (keeps section retry sourceText available)
const FAILED_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_ACTIVE_JOBS_PER_USER = 6;
const MAX_QUOTA_RESUME_ATTEMPTS = 8;

const jobsMap = new Map<string, BackgroundJobRecord>();
const listenersMap = new Map<string, Set<(event: string, data: unknown) => void>>();
const userTokensMap = new Map<string, string>();
const firestoreWriteChainMap = new Map<string, Promise<void>>();
const quotaResumeTimers = new Map<string, ReturnType<typeof setTimeout>>();

let activeRunningJobId: string | null = null;
const pendingQueue: string[] = [];
let diskHydrated = false;
let recoveryStarted = false;

function ensureStorageDirs(): void {
  try {
    fs.mkdirSync(JOB_STORAGE_DIR, { recursive: true });
    fs.mkdirSync(JOB_INPUTS_DIR, { recursive: true });
  } catch {
    // Non-fatal fallback
  }
}

function getJobFilePath(jobId: string): string {
  const safe = jobId.replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(JOB_STORAGE_DIR, `${safe}.json`);
}

function getInputFilePath(jobId: string): string {
  const safe = jobId.replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(JOB_INPUTS_DIR, `${safe}.bin`);
}

export function setUserBearerToken(uid: string, idToken: string | undefined): void {
  if (!uid || !idToken || !idToken.trim()) return;
  userTokensMap.set(uid, idToken.trim());
}

export function getUserBearerToken(uid: string): string {
  return userTokensMap.get(uid) || '';
}

function persistJobToDisk(job: BackgroundJobRecord): void {
  ensureStorageDirs();
  const target = getJobFilePath(job.jobId);
  try {
    fs.writeFileSync(target, JSON.stringify(job), 'utf8');
  } catch {
    // Non-fatal fallback to in-memory state
  }
}

function deleteJobFromDisk(jobId: string): void {
  const target = getJobFilePath(jobId);
  void fs.promises.unlink(target).catch(() => {});
}

function deleteJobInputFile(jobId: string, explicitPath?: string): void {
  const target = explicitPath || getInputFilePath(jobId);
  void fs.promises.unlink(target).catch(() => {});
}

function isTerminalJob(status: BackgroundJobStatus): boolean {
  return status === 'done' || status === 'partial' || status === 'failed';
}

function buildCompactChunkResultsForFirestore(
  checkpoints?: Record<number, CahierChunkCheckpointEntry>
): Record<string, Record<string, unknown>> | undefined {
  if (!checkpoints) return undefined;
  const keys = Object.keys(checkpoints);
  if (keys.length === 0) return undefined;

  const out: Record<string, Record<string, unknown>> = {};
  for (const k of keys) {
    const entry = checkpoints[Number(k)];
    if (!entry) continue;
    out[String(k)] = {
      index: entry.index,
      status: entry.status,
      startUnit: entry.startUnit,
      endUnit: entry.endUnit,
      sectionCount: entry.data?.sections?.length || 0,
      ...(entry.error ? { error: entry.error.slice(0, 240) } : {}),
    };
  }
  return out;
}

function queueFirestoreSync(job: BackgroundJobRecord): void {
  const idToken = getUserBearerToken(job.uid);
  if (!idToken) return;

  const docPath = `users/${job.uid}/jobs/${job.jobId}`;
  const isCreate = !job.firestoreCreated;
  const compactChunkResults = buildCompactChunkResultsForFirestore(job.chunkCheckpoints);

  const fields: Record<string, unknown> = {
    jobId: job.jobId,
    ownerId: job.uid,
    type: job.type,
    roomId: job.roomId,
    status: job.status,
    queuePosition: Math.max(0, Math.min(500, Math.round(job.queuePosition || 0))),
    totalChunks: Math.max(0, Math.min(500, Math.round(job.totalChunks || 0))),
    doneChunks: Math.max(0, Math.min(500, Math.round(job.doneChunks || 0))),
    failedChunkIndices: Array.isArray(job.failedChunkIndices)
      ? job.failedChunkIndices.slice(0, 500)
      : [],
    step: String(job.step || 'queued').slice(0, 128),
    detail: String(job.detail || '').slice(0, 600),
    meta: job.meta,
  };

  if (job.error) {
    fields.error = job.error.slice(0, 1000);
  }
  if (typeof job.nextRetryAt === 'number' && job.nextRetryAt >= 0) {
    fields.nextRetryAt = Math.round(job.nextRetryAt);
  }
  if (job.contextCard) {
    fields.contextCard = job.contextCard;
  }
  if (compactChunkResults && Buffer.byteLength(JSON.stringify(compactChunkResults), 'utf8') < 450_000) {
    fields.chunkResults = compactChunkResults;
  }

  const prevChain = firestoreWriteChainMap.get(job.jobId) || Promise.resolve();
  const nextChain = prevChain
    .then(async () => {
      const latestToken = getUserBearerToken(job.uid) || idToken;
      const ok = await firestoreUpsertWithServerTimestamps({
        idToken: latestToken,
        docPath,
        fields,
        isCreate,
      });
      if (ok) {
        job.firestoreCreated = true;
      }
    })
    .catch(() => {
      // Non-fatal: disk & SSE state remain authoritative
    });
  firestoreWriteChainMap.set(job.jobId, nextChain);
}

function hydrateJobsFromDiskOnce(): void {
  if (diskHydrated) return;
  diskHydrated = true;
  ensureStorageDirs();
  try {
    const now = Date.now();
    const files = fs.readdirSync(JOB_STORAGE_DIR);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const fullPath = path.join(JOB_STORAGE_DIR, file);
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const parsed = JSON.parse(raw) as BackgroundJobRecord;
        if (!parsed || !parsed.jobId || !parsed.uid) {
          fs.unlinkSync(fullPath);
          continue;
        }
        // Normalize legacy fields if reading older job files
        if ((parsed.status as string) === 'completed') {
          parsed.status = 'done';
        }
        parsed.queuePosition = Number.isFinite(parsed.queuePosition) ? parsed.queuePosition : 0;
        parsed.totalChunks = Number.isFinite(parsed.totalChunks) ? parsed.totalChunks : 0;
        parsed.doneChunks = Number.isFinite(parsed.doneChunks) ? parsed.doneChunks : 0;
        parsed.failedChunkIndices = Array.isArray(parsed.failedChunkIndices)
          ? parsed.failedChunkIndices
          : [];

        const age = now - (parsed.updatedAt || parsed.createdAt || 0);
        const isClaimedWithRetries =
          parsed.claimed &&
          parsed.status === 'partial' &&
          parsed.failedChunkIndices.length > 0 &&
          age <= PARTIAL_CLAIMED_TTL_MS;

        if (
          (parsed.claimed && !isClaimedWithRetries) ||
          ((parsed.status === 'done' || parsed.status === 'partial') && age > PARTIAL_CLAIMED_TTL_MS) ||
          (parsed.status === 'failed' && age > FAILED_TTL_MS) ||
          age > PARTIAL_CLAIMED_TTL_MS
        ) {
          fs.unlinkSync(fullPath);
          deleteJobInputFile(parsed.jobId, parsed.inputFilePath);
          continue;
        }
        jobsMap.set(parsed.jobId, parsed);
      } catch {
        try {
          fs.unlinkSync(fullPath);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Ignore if dir unreadable
  }
}

function pruneExpiredJobs(): void {
  hydrateJobsFromDiskOnce();
  const now = Date.now();
  for (const [id, job] of jobsMap.entries()) {
    const age = now - job.updatedAt;
    const keepClaimedPartial =
      job.claimed &&
      job.status === 'partial' &&
      job.failedChunkIndices.length > 0 &&
      age <= PARTIAL_CLAIMED_TTL_MS;

    if (keepClaimedPartial) continue;

    if (
      job.claimed ||
      (job.status === 'done' && age > COMPLETED_TTL_MS) ||
      (job.status === 'partial' && age > PARTIAL_CLAIMED_TTL_MS) ||
      (job.status === 'failed' && age > FAILED_TTL_MS)
    ) {
      jobsMap.delete(id);
      deleteJobFromDisk(id);
      deleteJobInputFile(id, job.inputFilePath);
      const t = quotaResumeTimers.get(id);
      if (t) {
        clearTimeout(t);
        quotaResumeTimers.delete(id);
      }
    }
  }
}

export function toPublicJobView(
  job: BackgroundJobRecord,
  includeResult = true
): BackgroundJobPublicView {
  return {
    jobId: job.jobId,
    type: job.type,
    roomId: job.roomId,
    status: job.status,
    queuePosition: job.queuePosition,
    totalChunks: job.totalChunks,
    doneChunks: job.doneChunks,
    failedChunkIndices: job.failedChunkIndices,
    step: job.step,
    detail: job.detail,
    progressHistory: job.progressHistory,
    meta: job.meta,
    ...(includeResult && job.result !== undefined ? { result: job.result } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(typeof job.nextRetryAt === 'number' ? { nextRetryAt: job.nextRetryAt } : {}),
    claimed: job.claimed,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

export function generateBackgroundJobId(): string {
  return `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export function countUserActiveJobs(uid: string): number {
  pruneExpiredJobs();
  let count = 0;
  for (const job of jobsMap.values()) {
    if (
      job.uid === uid &&
      !job.claimed &&
      (job.status === 'queued' || job.status === 'processing' || job.status === 'waiting_quota')
    ) {
      count += 1;
    }
  }
  return count;
}

export function canStartUserJob(uid: string): boolean {
  return countUserActiveJobs(uid) < MAX_ACTIVE_JOBS_PER_USER;
}

function getJobTitleKey(type: BackgroundJobType, meta: CahierJobMeta | QcmJobMeta): string {
  const raw =
    type === 'cahier'
      ? (meta as CahierJobMeta).lessonTitle
      : (meta as QcmJobMeta).title || (meta as QcmJobMeta).lessonTitle;
  return `${type}:${String(raw || '').trim().toLowerCase()}`;
}

export function sanitizeRequestedJobId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(trimmed)) return undefined;
  return trimmed;
}

export function findExistingJobForIdempotency(
  uid: string,
  requestedJobId?: string,
  dedupKey?: string
): BackgroundJobRecord | null {
  pruneExpiredJobs();
  const safeId = sanitizeRequestedJobId(requestedJobId);
  if (safeId) {
    const byId = jobsMap.get(safeId);
    if (byId && byId.uid === uid && !byId.claimed && byId.status !== 'failed') {
      return byId;
    }
  }
  if (dedupKey) {
    for (const job of jobsMap.values()) {
      if (
        job.uid === uid &&
        !job.claimed &&
        (job.status === 'queued' || job.status === 'processing' || job.status === 'waiting_quota') &&
        job.dedupKey === dedupKey
      ) {
        return job;
      }
    }
  }
  return null;
}

function notifyListeners(jobId: string, event: string, data: unknown): void {
  const subs = listenersMap.get(jobId);
  if (!subs || subs.size === 0) return;
  for (const send of subs) {
    try {
      send(event, data);
    } catch {
      // Ignore broken listener
    }
  }
}

function emitStateUpdate(job: BackgroundJobRecord, includeResult = false): void {
  notifyListeners(job.jobId, 'state', toPublicJobView(job, includeResult));
}

function recomputeQueuePositions(): void {
  const validQueueIds: string[] = [];
  for (const qId of pendingQueue) {
    const j = jobsMap.get(qId);
    if (j && j.status === 'queued' && !j.claimed) {
      validQueueIds.push(qId);
    }
  }
  pendingQueue.length = 0;
  pendingQueue.push(...validQueueIds);

  validQueueIds.forEach((qId, idx) => {
    const job = jobsMap.get(qId);
    if (!job) return;
    const pos = idx + 1;
    if (job.queuePosition !== pos) {
      job.queuePosition = pos;
      job.step = 'queued';
      job.detail =
        activeRunningJobId && activeRunningJobId !== job.jobId
          ? `في قائمة الانتظار (الترتيب ${pos}) — ينطلق تلقائياً بعد انتهاء الدرس الحالي...`
          : `في قائمة الانتظار (الترتيب ${pos})...`;
      job.updatedAt = Date.now();
      persistJobToDisk(job);
      queueFirestoreSync(job);
      emitStateUpdate(job, false);
    }
  });
}

export function createBackgroundJob(params: {
  uid: string;
  type: BackgroundJobType;
  roomId: string;
  initialStep: string;
  initialDetail: string;
  meta: CahierJobMeta | QcmJobMeta;
  requestedJobId?: string;
  dedupKey?: string;
  fileBuffer?: Buffer;
  cahierParams?: CahierExecutionParams;
  qcmParams?: QcmExecutionParams;
}): BackgroundJobRecord {
  pruneExpiredJobs();
  const targetTitleKey = getJobTitleKey(params.type, params.meta);
  for (const [oldId, oldJob] of jobsMap.entries()) {
    if (
      oldJob.uid === params.uid &&
      oldJob.roomId === params.roomId &&
      oldJob.status === 'failed' &&
      getJobTitleKey(oldJob.type, oldJob.meta) === targetTitleKey
    ) {
      jobsMap.delete(oldId);
      deleteJobFromDisk(oldId);
      deleteJobInputFile(oldId, oldJob.inputFilePath);
      listenersMap.delete(oldId);
    }
  }

  const now = Date.now();
  const safeRequestedId = sanitizeRequestedJobId(params.requestedJobId);
  const jobId =
    safeRequestedId && !jobsMap.has(safeRequestedId) ? safeRequestedId : generateBackgroundJobId();

  let savedInputPath: string | undefined;
  if (params.fileBuffer) {
    ensureStorageDirs();
    savedInputPath = getInputFilePath(jobId);
    fs.writeFileSync(savedInputPath, params.fileBuffer);
  }

  const isBusy = Boolean(activeRunningJobId) || pendingQueue.length > 0;
  const initialPos = isBusy ? pendingQueue.length + 1 : 0;

  const record: BackgroundJobRecord = {
    jobId,
    uid: params.uid,
    type: params.type,
    roomId: params.roomId,
    status: 'queued',
    queuePosition: initialPos,
    totalChunks: 0,
    doneChunks: 0,
    failedChunkIndices: [],
    step: isBusy ? 'queued' : params.initialStep,
    detail: isBusy
      ? `في قائمة الانتظار (الترتيب ${initialPos}) — ينطلق تلقائياً بعد انتهاء المهمة الحالية...`
      : params.initialDetail,
    progressHistory: [
      {
        step: isBusy ? 'queued' : params.initialStep,
        detail: isBusy
          ? `في قائمة الانتظار (الترتيب ${initialPos}) — ينطلق تلقائياً بعد انتهاء المهمة الحالية...`
          : params.initialDetail,
        at: now,
      },
    ],
    meta: params.meta,
    ...(params.cahierParams ? { cahierParams: params.cahierParams } : {}),
    ...(params.qcmParams ? { qcmParams: params.qcmParams } : {}),
    ...(savedInputPath ? { inputFilePath: savedInputPath } : {}),
    chunkCheckpoints: {},
    claimed: false,
    pid: process.pid,
    ...(params.dedupKey ? { dedupKey: params.dedupKey } : {}),
    createdAt: now,
    updatedAt: now,
  };

  jobsMap.set(jobId, record);
  persistJobToDisk(record);
  queueFirestoreSync(record);
  return record;
}

export function createOrReuseBackgroundJob(params: {
  uid: string;
  type: BackgroundJobType;
  roomId: string;
  initialStep: string;
  initialDetail: string;
  meta: CahierJobMeta | QcmJobMeta;
  requestedJobId?: string;
  dedupKey?: string;
  fileBuffer?: Buffer;
  cahierParams?: CahierExecutionParams;
  qcmParams?: QcmExecutionParams;
}): { job: BackgroundJobRecord; deduplicated: boolean } {
  const existing = findExistingJobForIdempotency(
    params.uid,
    params.requestedJobId,
    params.dedupKey
  );
  if (existing) {
    return { job: existing, deduplicated: true };
  }
  return {
    job: createBackgroundJob(params),
    deduplicated: false,
  };
}

export function pushBackgroundJobProgress(jobId: string, step: string, detail: string): void {
  const job = jobsMap.get(jobId);
  if (!job || (job.status !== 'processing' && job.status !== 'queued')) return;
  const now = Date.now();
  job.step = step;
  job.detail = detail;
  job.updatedAt = now;
  job.progressHistory.push({ step, detail, at: now });
  if (job.progressHistory.length > 40) {
    job.progressHistory = job.progressHistory.slice(-40);
  }
  persistJobToDisk(job);
  queueFirestoreSync(job);
  notifyListeners(jobId, 'progress', {
    step,
    detail,
    at: now,
    totalChunks: job.totalChunks,
    doneChunks: job.doneChunks,
    queuePosition: job.queuePosition,
    status: job.status,
  });
}

export function completeBackgroundJob(
  jobId: string,
  result: CahierJobResult | QcmJobResult
): void {
  const job = jobsMap.get(jobId);
  if (!job) return;
  const now = Date.now();
  const isPartial =
    job.type === 'cahier' &&
    Boolean((result as CahierJobResult).partial) &&
    Array.isArray((result as CahierJobResult).failedChunkIndices) &&
    ((result as CahierJobResult).failedChunkIndices?.length || 0) > 0;

  job.status = isPartial ? 'partial' : 'done';
  job.queuePosition = 0;
  job.nextRetryAt = undefined;
  job.error = undefined;
  job.result = result;

  if (job.type === 'cahier') {
    const failed = (result as CahierJobResult).failedChunkIndices || [];
    job.failedChunkIndices = failed;
    if (job.totalChunks <= 0) job.totalChunks = 1;
    job.doneChunks = Math.max(0, job.totalChunks - failed.length);
  }

  job.step = isPartial ? 'partial' : 'done';
  job.detail = isPartial
    ? `تم تحضير ${job.doneChunks}/${job.totalChunks} أجزاء (${job.failedChunkIndices.length} جزء متعذر يمكن إعادته).`
    : 'اكتمل التحضير بنجاح!';
  job.updatedAt = now;

  // Input binary is no longer needed once chunkCheckpoints hold sourceText per chunk
  deleteJobInputFile(job.jobId, job.inputFilePath);
  job.inputFilePath = undefined;

  persistJobToDisk(job);
  queueFirestoreSync(job);

  const publicView = toPublicJobView(job, true);
  notifyListeners(jobId, 'state', publicView);
  if (isPartial) {
    notifyListeners(jobId, 'partial', publicView);
  }
  notifyListeners(jobId, 'complete', publicView);
}

export function pauseBackgroundJobWaitingQuota(
  jobId: string,
  retryAfterMs: number,
  customMessage?: string
): void {
  const job = jobsMap.get(jobId);
  if (!job) return;
  const existingAttempts = job.quotaRetryAttempts || 0;
  if (existingAttempts >= MAX_QUOTA_RESUME_ATTEMPTS) {
    failBackgroundJob(
      jobId,
      'وصلت جميع المزودات المجانية للحد اليومي بعد عدة محاولات استئناف. عاود المحاولة غداً أو بعد تجدد الحصة.'
    );
    return;
  }

  const safeDelayMs = Math.max(15_000, Math.min(6 * 60 * 60 * 1000, Math.round(retryAfterMs || 60_000)));
  const now = Date.now();
  const nextRetryAt = now + safeDelayMs;
  const waitSec = Math.ceil(safeDelayMs / 1000);
  const progressStr = job.totalChunks > 0 ? `${job.doneChunks}/${job.totalChunks}` : '';

  job.status = 'waiting_quota';
  job.queuePosition = 0;
  job.step = 'waiting_quota';
  job.nextRetryAt = nextRetryAt;
  job.quotaRetryAttempts = existingAttempts + 1;
  job.error = undefined;
  job.detail =
    customMessage ||
    (progressStr
      ? `تم حفظ التقدم (${progressStr}). المزودون في فترة استراحة مؤقتة — سيستأنف التحضير تلقائياً بعد ~${waitSec} ثانية.`
      : `المزودون في فترة استراحة مؤقتة — تم وضع الدرس في الانتظار وسيستأنف تلقائياً بعد ~${waitSec} ثانية.`);
  job.updatedAt = now;
  job.progressHistory.push({ step: 'waiting_quota', detail: job.detail, at: now });
  if (job.progressHistory.length > 40) {
    job.progressHistory = job.progressHistory.slice(-40);
  }

  persistJobToDisk(job);
  queueFirestoreSync(job);

  const publicView = toPublicJobView(job, false);
  notifyListeners(jobId, 'waiting_quota', publicView);
  notifyListeners(jobId, 'state', publicView);

  scheduleWaitingQuotaResume(jobId, safeDelayMs);
}

export function failBackgroundJob(jobId: string, errorMessage: string): void {
  const job = jobsMap.get(jobId);
  if (!job) return;
  const existingTimer = quotaResumeTimers.get(jobId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    quotaResumeTimers.delete(jobId);
  }

  const trimmed = typeof errorMessage === 'string' ? errorMessage.trim() : '';
  const safeError =
    !trimmed || trimmed === 'undefined' || trimmed === 'null' || trimmed === '[object Object]'
      ? 'خادم الذكاء الاصطناعي عليه ضغط مؤقت دابا. عاود المحاولة بعد 30 ثانية.'
      : trimmed;
  const now = Date.now();
  job.status = 'failed';
  job.queuePosition = 0;
  job.nextRetryAt = undefined;
  job.step = 'error';
  job.error = safeError;
  job.detail = safeError;
  job.updatedAt = now;
  persistJobToDisk(job);
  queueFirestoreSync(job);
  notifyListeners(jobId, 'state', toPublicJobView(job, false));
  notifyListeners(jobId, 'error', { message: safeError, jobId });
}

function scheduleWaitingQuotaResume(jobId: string, delayMs: number): void {
  const prev = quotaResumeTimers.get(jobId);
  if (prev) clearTimeout(prev);

  const clamped = Math.max(2_000, Math.min(6 * 60 * 60 * 1000, Math.round(delayMs)));
  const timer = setTimeout(() => {
    quotaResumeTimers.delete(jobId);
    const job = jobsMap.get(jobId);
    if (!job || job.claimed || job.status !== 'waiting_quota') return;
    job.status = 'queued';
    job.nextRetryAt = undefined;
    job.step = 'resuming';
    job.detail =
      job.totalChunks > 0
        ? `انتهت فترة الانتظار — جاري استئناف العمل من الجزء ${Math.min(job.doneChunks + 1, job.totalChunks)}/${job.totalChunks}...`
        : 'انتهت فترة الانتظار — جاري استئناف المعالجة تلقائياً...';
    job.updatedAt = Date.now();
    enqueueExistingJob(jobId);
  }, clamped);

  quotaResumeTimers.set(jobId, timer);
}

function enqueueExistingJob(jobId: string): void {
  if (activeRunningJobId === jobId) return;
  if (!pendingQueue.includes(jobId)) {
    pendingQueue.push(jobId);
  }
  recomputeQueuePositions();
  pumpJobQueue();
}

export function enqueueBackgroundJob(jobId: string): void {
  enqueueExistingJob(jobId);
}

async function runCahierJob(job: BackgroundJobRecord): Promise<void> {
  const params = job.cahierParams;
  if (!params) {
    failBackgroundJob(job.jobId, 'بيانات تحضير الدرس ناقصة.');
    return;
  }

  let fileBuffer: Buffer;
  try {
    const filePath = job.inputFilePath || getInputFilePath(job.jobId);
    fileBuffer = fs.readFileSync(filePath);
  } catch {
    failBackgroundJob(
      job.jobId,
      'تعذر قراءة الملف المؤقت بعد إعادة تشغيل الخادم. عاود رفع الملف مرة أخرى.'
    );
    return;
  }

  const idToken = getUserBearerToken(job.uid);
  await runWithCacheAuth({ uid: job.uid, idToken, getToken: () => getUserBearerToken(job.uid) }, () =>
    runWithJobAudit(
      { jobId: job.jobId, label: `cahier:${params.fileName.slice(0, 48)}` },
      async () => {
        try {
          const result = await processLessonToCahier({
            buffer: fileBuffer,
            fileName: params.fileName,
            fileType: params.fileType,
            customRules: params.customRules,
            subjectHint: params.subjectHint,
            detailLevel: params.detailLevel,
            onProgress: (step, detail) => {
              pushBackgroundJobProgress(job.jobId, step, detail);
            },
            checkpoint: {
              jobId: job.jobId,
              initialChunkResults: job.chunkCheckpoints,
              initialContextCard: job.contextCard,
              onPlanReady: ({ totalChunks, chunks }) => {
                const cur = jobsMap.get(job.jobId);
                if (!cur) return;
                cur.totalChunks = totalChunks;
                cur.chunkCheckpoints = cur.chunkCheckpoints || {};
                for (const c of chunks) {
                  if (!cur.chunkCheckpoints[c.index] && c.sourceText) {
                    cur.chunkCheckpoints[c.index] = {
                      index: c.index,
                      status: 'failed',
                      startUnit: c.startUnit,
                      endUnit: c.endUnit,
                      sourceText: c.sourceText,
                    };
                  }
                }
                cur.doneChunks = Object.values(cur.chunkCheckpoints).filter(
                  (c) => c.status === 'done'
                ).length;
                cur.updatedAt = Date.now();
                persistJobToDisk(cur);
                queueFirestoreSync(cur);
                emitStateUpdate(cur, false);
              },
              onChunkCheckpoint: ({
                chunkIndex,
                totalChunks,
                startUnit,
                endUnit,
                status,
                chunkData,
                sourceText,
                error,
                contextCard,
              }) => {
                const cur = jobsMap.get(job.jobId);
                if (!cur) return;
                cur.totalChunks = Math.max(cur.totalChunks, totalChunks);
                cur.chunkCheckpoints = cur.chunkCheckpoints || {};
                cur.chunkCheckpoints[chunkIndex] = {
                  index: chunkIndex,
                  status,
                  startUnit,
                  endUnit,
                  sourceText: sourceText ?? cur.chunkCheckpoints[chunkIndex]?.sourceText,
                  data: chunkData,
                  error,
                };
                cur.contextCard = contextCard;

                const entries = Object.values(cur.chunkCheckpoints);
                cur.doneChunks = entries.filter((e) => e.status === 'done').length;
                cur.failedChunkIndices = entries
                  .filter((e) => e.status === 'failed' && e.data === undefined && Boolean(e.error))
                  .map((e) => e.index)
                  .sort((a, b) => a - b);
                cur.updatedAt = Date.now();
                persistJobToDisk(cur);
                queueFirestoreSync(cur);
                emitStateUpdate(cur, false);
              },
            },
          });

          completeBackgroundJob(job.jobId, result);
        } catch (err) {
          if (isWaitingQuotaError(err)) {
            pauseBackgroundJobWaitingQuota(job.jobId, err.retryAfterMs, err.message);
            return;
          }
          failBackgroundJob(job.jobId, formatGeminiError(err));
        }
      }
    )
  );
}

async function runQcmJob(job: BackgroundJobRecord): Promise<void> {
  const params = job.qcmParams;
  if (!params) {
    failBackgroundJob(job.jobId, 'بيانات توليد الأسئلة ناقصة.');
    return;
  }

  await runWithJobAudit(
    { jobId: job.jobId, label: `qcm:${(job.meta as QcmJobMeta).lessonTitle.slice(0, 40)}` },
    async () => {
      try {
        const result = await generateQcmFromLesson({
          cahierData: params.cahierData,
          count: params.count,
          format: params.format,
          difficulty: params.difficulty,
          scope: params.scope,
          moduleName: params.moduleName,
          existingPrompts: params.existingPrompts,
        });
        completeBackgroundJob(job.jobId, result);
      } catch (err) {
        if (isWaitingQuotaError(err)) {
          pauseBackgroundJobWaitingQuota(job.jobId, err.retryAfterMs, err.message);
          return;
        }
        failBackgroundJob(job.jobId, formatGeminiError(err));
      }
    }
  );
}

function pumpJobQueue(): void {
  if (activeRunningJobId) return;

  while (pendingQueue.length > 0) {
    const nextId = pendingQueue.shift();
    if (!nextId) continue;
    const job = jobsMap.get(nextId);
    if (!job || job.claimed || job.status !== 'queued') {
      continue;
    }

    activeRunningJobId = job.jobId;
    job.status = 'processing';
    job.queuePosition = 0;
    job.pid = process.pid;
    job.updatedAt = Date.now();
    if (job.step === 'queued' || job.step === 'resuming') {
      job.step = job.type === 'qcm' ? 'qcm_generate' : 'processing';
      job.detail =
        job.totalChunks > 0 && job.doneChunks > 0
          ? `استئناف التحضير من الجزء ${Math.min(job.doneChunks + 1, job.totalChunks)}/${job.totalChunks}...`
          : job.type === 'qcm'
          ? 'جاري توليد الأسئلة في الخلفية...'
          : 'جاري قراءة الملف وتحضير الدفتر...';
    }
    persistJobToDisk(job);
    queueFirestoreSync(job);
    recomputeQueuePositions();
    emitStateUpdate(job, false);

    const runner = job.type === 'cahier' ? runCahierJob(job) : runQcmJob(job);
    void runner.finally(() => {
      if (activeRunningJobId === job.jobId) {
        activeRunningJobId = null;
      }
      pumpJobQueue();
    });
    return;
  }

  recomputeQueuePositions();
}

/**
 * Called once at server startup to recover queued, interrupted, or quota-paused jobs
 * from disk checkpoints and resume automatically from the last finished chunk.
 */
export function recoverJobs(): {
  resumedQueued: number;
  resumedWaitingQuota: number;
} {
  if (recoveryStarted) {
    return { resumedQueued: 0, resumedWaitingQuota: 0 };
  }
  recoveryStarted = true;
  pruneExpiredJobs();

  const toQueue: BackgroundJobRecord[] = [];
  let resumedWaitingQuota = 0;
  const now = Date.now();

  for (const job of jobsMap.values()) {
    if (job.claimed) continue;

    if (job.status === 'processing' || job.status === 'queued') {
      const canResume =
        (job.type === 'cahier' && Boolean(job.cahierParams)) ||
        (job.type === 'qcm' && Boolean(job.qcmParams));
      if (!canResume) {
        failBackgroundJob(
          job.jobId,
          'تمت إعادة تشغيل الخادم قبل حفظ بيانات الاستئناف. عاود المحاولة.'
        );
        continue;
      }
      job.status = 'queued';
      job.pid = process.pid;
      job.step = 'recovered';
      job.detail =
        job.totalChunks > 0 && job.doneChunks > 0
          ? `تم استئناف المهمة تلقائياً بعد إعادة تشغيل الخادم (${job.doneChunks}/${job.totalChunks} محفوظ)...`
          : 'تمت إعادة المهمة تلقائياً لقائمة الانتظار بعد تشغيل الخادم...';
      job.updatedAt = now;
      persistJobToDisk(job);
      toQueue.push(job);
    } else if (job.status === 'waiting_quota') {
      const remaining = Math.max(5_000, (job.nextRetryAt || now + 30_000) - now);
      resumedWaitingQuota += 1;
      scheduleWaitingQuotaResume(job.jobId, remaining);
    }
  }

  toQueue.sort((a, b) => a.createdAt - b.createdAt);
  for (const job of toQueue) {
    if (!pendingQueue.includes(job.jobId)) {
      pendingQueue.push(job.jobId);
    }
  }

  if (toQueue.length > 0 || resumedWaitingQuota > 0) {
    console.log(
      `[BackgroundJobs] Recovered ${toQueue.length} queued/active job(s) and ${resumedWaitingQuota} waiting_quota job(s) from disk checkpoints.`
    );
  }

  recomputeQueuePositions();
  pumpJobQueue();

  return { resumedQueued: toQueue.length, resumedWaitingQuota };
}

export async function retryFailedJobChunk(params: {
  jobId: string;
  uid: string;
  chunkIndex: number;
  idToken?: string;
}): Promise<{
  job: BackgroundJobPublicView;
  replacementSections: CahierSection[];
}> {
  pruneExpiredJobs();
  const { jobId, uid, chunkIndex, idToken } = params;
  if (idToken) setUserBearerToken(uid, idToken);

  const job = jobsMap.get(jobId);
  if (!job || job.uid !== uid || job.type !== 'cahier' || !job.cahierParams) {
    throw new Error('تعذر العثور على بيانات هاد الجزء لإعادة توليده. عاود رفع الدرس إذا لزم.');
  }

  const chunkEntry = job.chunkCheckpoints?.[chunkIndex];
  if (!chunkEntry || !chunkEntry.sourceText || !chunkEntry.sourceText.trim()) {
    throw new Error('النص الأصلي ديال هاد الجزء غير متوفر فـ الذاكرة المؤقتة.');
  }

  const cParams = job.cahierParams;
  const totalChunks = Math.max(job.totalChunks || 1, chunkIndex + 1);

  const repaired = await runWithCacheAuth(
    { uid, idToken: getUserBearerToken(uid), getToken: () => getUserBearerToken(uid) },
    () =>
    runWithJobAudit(
      { jobId: `${jobId}_retry_${chunkIndex}`, label: `retry-chunk-${chunkIndex + 1}` },
      () =>
        retrySingleCahierChunk({
          sourceText: chunkEntry.sourceText || '',
          fileName: cParams.fileName,
          fileType: cParams.fileType,
          customRules: cParams.customRules,
          subjectHint: cParams.subjectHint,
          detailLevel: cParams.detailLevel,
          chunkIndex,
          totalChunks,
          startUnit: chunkEntry.startUnit,
          endUnit: chunkEntry.endUnit,
          contextCard: job.contextCard,
        })
    )
  );

  const replacementSections: CahierSection[] = (repaired.sections || []).map((sec, sIdx) => ({
    ...sec,
    id: `sec_${chunkIndex}_${sIdx + 1}`,
    kind:
      sec.kind === 'introduction' && chunkIndex > 0
        ? 'section'
        : sec.kind === 'conclusion' && chunkIndex < totalChunks - 1
        ? 'section'
        : sec.kind,
  }));

  job.chunkCheckpoints = job.chunkCheckpoints || {};
  job.chunkCheckpoints[chunkIndex] = {
    ...chunkEntry,
    status: 'done',
    data: { ...repaired, sections: replacementSections },
    error: undefined,
  };

  const entries = Object.values(job.chunkCheckpoints);
  job.failedChunkIndices = entries
    .filter((e) => e.status === 'failed' && Boolean(e.error))
    .map((e) => e.index)
    .sort((a, b) => a - b);
  job.doneChunks = Math.max(0, totalChunks - job.failedChunkIndices.length);
  job.status = job.failedChunkIndices.length === 0 ? 'done' : 'partial';
  job.step = job.status === 'done' ? 'done' : 'partial';
  job.detail =
    job.failedChunkIndices.length === 0
      ? 'تم إصلاح الجزء المتعذر واكتمل الدرس بالكامل!'
      : `تم إصلاح الجزء ${chunkIndex + 1} (${job.doneChunks}/${totalChunks}).`;

  if (job.result && 'cahierData' in job.result) {
    const prevSections = job.result.cahierData.sections || [];
    const nextSections: CahierSection[] = [];
    let replaced = false;
    for (const sec of prevSections) {
      if (sec.retryMeta?.failed && sec.retryMeta.chunkIndex === chunkIndex) {
        if (!replaced) {
          nextSections.push(...replacementSections);
          replaced = true;
        }
      } else {
        nextSections.push(sec);
      }
    }
    if (!replaced) {
      nextSections.push(...replacementSections);
    }
    job.result = {
      ...job.result,
      partial: job.failedChunkIndices.length > 0,
      failedChunkIndices: job.failedChunkIndices,
      cahierData: {
        ...job.result.cahierData,
        sections: nextSections,
      },
    };
  }

  job.updatedAt = Date.now();
  persistJobToDisk(job);
  queueFirestoreSync(job);
  emitStateUpdate(job, true);

  return {
    job: toPublicJobView(job, true),
    replacementSections,
  };
}

export function getBackgroundJobForUser(
  jobId: string,
  uid: string
): BackgroundJobRecord | null {
  pruneExpiredJobs();
  const job = jobsMap.get(jobId);
  if (!job || job.uid !== uid) return null;
  return job;
}

export function listPendingJobsForUser(
  uid: string,
  roomId?: string
): BackgroundJobRecord[] {
  pruneExpiredJobs();
  const matches: BackgroundJobRecord[] = [];
  for (const job of jobsMap.values()) {
    if (job.uid !== uid || job.claimed) continue;
    if (roomId && job.roomId !== roomId) continue;
    matches.push(job);
  }
  matches.sort((a, b) => a.createdAt - b.createdAt);

  // Deduplicate repeated failed alerts for the same lesson/QCM title (keep newest only)
  const latestFailedByKey = new Map<string, string>();
  for (const job of matches) {
    if (job.status === 'failed') {
      latestFailedByKey.set(getJobTitleKey(job.type, job.meta), job.jobId);
    }
  }
  return matches.filter(
    (job) =>
      job.status !== 'failed' ||
      latestFailedByKey.get(getJobTitleKey(job.type, job.meta)) === job.jobId
  );
}

export function claimBackgroundJobForUser(jobId: string, uid: string): boolean {
  hydrateJobsFromDiskOnce();
  const job = jobsMap.get(jobId);
  if (!job || job.uid !== uid) return false;
  job.claimed = true;
  job.updatedAt = Date.now();

  if (job.status === 'partial' && job.failedChunkIndices.length > 0) {
    // Keep partial job checkpoints on disk so "Retry this section" in CahierNotebook works later
    persistJobToDisk(job);
    queueFirestoreSync(job);
    listenersMap.delete(jobId);
    return true;
  }

  jobsMap.delete(jobId);
  deleteJobFromDisk(jobId);
  deleteJobInputFile(jobId, job.inputFilePath);
  listenersMap.delete(jobId);
  return true;
}

export function subscribeToBackgroundJob(
  jobId: string,
  listener: (event: string, data: unknown) => void
): () => void {
  let set = listenersMap.get(jobId);
  if (!set) {
    set = new Set();
    listenersMap.set(jobId, set);
  }
  set.add(listener);
  return () => {
    const current = listenersMap.get(jobId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersMap.delete(jobId);
    }
  };
}

export function isTerminalBackgroundStatus(status: BackgroundJobStatus): boolean {
  return isTerminalJob(status);
}
