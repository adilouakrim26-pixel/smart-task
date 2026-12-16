import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface FirestoreRestConfig {
  projectId: string;
  databaseId: string;
}

type FirestoreValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { timestampValue: string }
  | { stringValue: string }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreValue> } };

interface FirestoreRestDocument {
  name?: string;
  fields?: Record<string, FirestoreValue>;
  createTime?: string;
  updateTime?: string;
}

let cachedConfig: FirestoreRestConfig | null = null;

export function getFirestoreRestConfig(): FirestoreRestConfig {
  if (cachedConfig) return cachedConfig;

  let projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  let databaseId = (process.env.FIREBASE_DATABASE_ID || '').trim();

  try {
    const configPath = path.resolve(__dirname, '../firebase-applet-config.json');
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as {
      projectId?: string;
      firestoreDatabaseId?: string;
    };
    if (!projectId && parsed.projectId && parsed.projectId !== 'remixed-project-id') {
      projectId = parsed.projectId.trim();
    }
    if (!databaseId && parsed.firestoreDatabaseId) {
      databaseId = parsed.firestoreDatabaseId.trim();
    }
  } catch {
    // Fallback to env-provided values if config file is unavailable
  }

  cachedConfig = {
    projectId,
    databaseId: databaseId || '(default)',
  };
  return cachedConfig;
}

export function isFirestoreRestConfigured(): boolean {
  const cfg = getFirestoreRestConfig();
  return Boolean(cfg.projectId && cfg.databaseId);
}

function getDocumentsBaseUrl(cfg: FirestoreRestConfig): string {
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    cfg.projectId
  )}/databases/${encodeURIComponent(cfg.databaseId)}/documents`;
}

function getFullDocumentResourceName(cfg: FirestoreRestConfig, docPath: string): string {
  const cleanPath = docPath.replace(/^\/+/, '');
  return `projects/${cfg.projectId}/databases/${cfg.databaseId}/documents/${cleanPath}`;
}

export function toFirestoreValue(value: unknown): FirestoreValue | undefined {
  if (value === undefined) return undefined;
  if (value === null) return { nullValue: null };

  if (typeof value === 'boolean') {
    return { booleanValue: value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { integerValue: '0' };
    if (
      Number.isInteger(value) &&
      value >= Number.MIN_SAFE_INTEGER &&
      value <= Number.MAX_SAFE_INTEGER
    ) {
      return { integerValue: String(value) };
    }
    return { doubleValue: value };
  }
  if (typeof value === 'string') {
    return { stringValue: value };
  }
  if (value instanceof Date) {
    return { timestampValue: value.toISOString() };
  }
  if (Array.isArray(value)) {
    const values: FirestoreValue[] = [];
    for (const item of value) {
      const converted = toFirestoreValue(item);
      if (converted !== undefined) {
        values.push(converted);
      }
    }
    return { arrayValue: values.length > 0 ? { values } : {} };
  }
  if (typeof value === 'object') {
    const fields = toFirestoreFields(value as Record<string, unknown>);
    return { mapValue: Object.keys(fields).length > 0 ? { fields } : {} };
  }
  return { stringValue: String(value) };
}

export function toFirestoreFields(
  obj: Record<string, unknown>
): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [key, rawVal] of Object.entries(obj)) {
    if (rawVal === undefined) continue;
    const converted = toFirestoreValue(rawVal);
    if (converted !== undefined) {
      fields[key] = converted;
    }
  }
  return fields;
}

export function fromFirestoreValue(val: FirestoreValue | undefined): unknown {
  if (!val || typeof val !== 'object') return undefined;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) {
    const n = Number(val.integerValue);
    return Number.isFinite(n) ? n : 0;
  }
  if ('doubleValue' in val) {
    return typeof val.doubleValue === 'number' ? val.doubleValue : 0;
  }
  if ('timestampValue' in val) return val.timestampValue;
  if ('stringValue' in val) return val.stringValue;
  if ('arrayValue' in val) {
    const list = val.arrayValue?.values || [];
    return list.map((item) => fromFirestoreValue(item));
  }
  if ('mapValue' in val) {
    return fromFirestoreFields(val.mapValue?.fields);
  }
  return undefined;
}

export function fromFirestoreFields(
  fields: Record<string, FirestoreValue> | undefined
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!fields) return out;
  for (const [key, val] of Object.entries(fields)) {
    const decoded = fromFirestoreValue(val);
    if (decoded !== undefined) {
      out[key] = decoded;
    }
  }
  return out;
}

export async function firestoreGetDoc<T = Record<string, unknown>>(params: {
  idToken: string;
  docPath: string;
  timeoutMs?: number;
}): Promise<T | null> {
  const { idToken, docPath, timeoutMs = 8000 } = params;
  if (!idToken || !docPath || !isFirestoreRestConfigured()) return null;

  const cfg = getFirestoreRestConfig();
  const cleanPath = docPath
    .replace(/^\/+/, '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const url = `${getDocumentsBaseUrl(cfg)}/${cleanPath}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
      signal: controller.signal,
    });
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      console.warn(
        `[FirestoreREST GET ${docPath}] HTTP ${res.status}: ${errBody.slice(0, 200)}`
      );
      return null;
    }
    const doc = (await res.json()) as FirestoreRestDocument;
    if (!doc || !doc.fields) return null;
    return fromFirestoreFields(doc.fields) as T;
  } catch (err) {
    console.warn(
      `[FirestoreREST GET ${docPath}] error:`,
      err instanceof Error ? err.message.slice(0, 160) : String(err)
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function firestoreCreateWithServerTimestamps(params: {
  idToken: string;
  docPath: string;
  fields: Record<string, unknown>;
  createdField?: string;
  updatedField?: string;
  timeoutMs?: number;
}): Promise<boolean> {
  const {
    idToken,
    docPath,
    fields,
    createdField = 'createdAt',
    updatedField = 'updatedAt',
    timeoutMs = 10_000,
  } = params;
  if (!idToken || !docPath || !isFirestoreRestConfigured()) return false;

  const cfg = getFirestoreRestConfig();
  const url = `${getDocumentsBaseUrl(cfg)}:commit`;
  const fullName = getFullDocumentResourceName(cfg, docPath);

  const sanitizedFields = { ...fields };
  delete sanitizedFields[createdField];
  delete sanitizedFields[updatedField];

  const payload = {
    writes: [
      {
        update: {
          name: fullName,
          fields: toFirestoreFields(sanitizedFields),
        },
        updateTransforms: [
          { fieldPath: createdField, setToServerValue: 'REQUEST_TIME' },
          { fieldPath: updatedField, setToServerValue: 'REQUEST_TIME' },
        ],
        currentDocument: {
          exists: false,
        },
      },
    ],
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (res.ok) {
      return true;
    }
    // 409 / ALREADY_EXISTS means deterministic cache key was already persisted (race/duplicate)
    if (res.status === 409) {
      return true;
    }
    const errText = await res.text().catch(() => '');
    if (/ALREADY_EXISTS/i.test(errText)) {
      return true;
    }
    console.warn(
      `[FirestoreREST CREATE ${docPath}] HTTP ${res.status}: ${errText.slice(0, 240)}`
    );
    return false;
  } catch (err) {
    console.warn(
      `[FirestoreREST CREATE ${docPath}] error:`,
      err instanceof Error ? err.message.slice(0, 160) : String(err)
    );
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function firestoreUpsertWithServerTimestamps(params: {
  idToken: string;
  docPath: string;
  fields: Record<string, unknown>;
  isCreate?: boolean;
  createdField?: string;
  updatedField?: string;
  timeoutMs?: number;
}): Promise<boolean> {
  const {
    idToken,
    docPath,
    fields,
    isCreate = false,
    createdField = 'createdAt',
    updatedField = 'updatedAt',
    timeoutMs = 10_000,
  } = params;
  if (!idToken || !docPath || !isFirestoreRestConfigured()) return false;

  const cfg = getFirestoreRestConfig();
  const url = `${getDocumentsBaseUrl(cfg)}:commit`;
  const fullName = getFullDocumentResourceName(cfg, docPath);

  const sanitizedFields = { ...fields };
  delete sanitizedFields[createdField];
  delete sanitizedFields[updatedField];

  const writePayload: Record<string, unknown> = {
    update: {
      name: fullName,
      fields: toFirestoreFields(sanitizedFields),
    },
    updateTransforms: isCreate
      ? [
          { fieldPath: createdField, setToServerValue: 'REQUEST_TIME' },
          { fieldPath: updatedField, setToServerValue: 'REQUEST_TIME' },
        ]
      : [{ fieldPath: updatedField, setToServerValue: 'REQUEST_TIME' }],
  };

  if (!isCreate) {
    writePayload.updateMask = {
      fieldPaths: Object.keys(sanitizedFields),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ writes: [writePayload] }),
      signal: controller.signal,
    });
    if (res.ok) return true;
    const errText = await res.text().catch(() => '');
    console.warn(
      `[FirestoreREST UPSERT ${docPath}] HTTP ${res.status}: ${errText.slice(0, 220)}`
    );
    return false;
  } catch (err) {
    console.warn(
      `[FirestoreREST UPSERT ${docPath}] error:`,
      err instanceof Error ? err.message.slice(0, 160) : String(err)
    );
    return false;
  } finally {
    clearTimeout(timer);
  }
}
