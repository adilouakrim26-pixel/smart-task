import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { NextFunction, Request, Response } from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

interface CertCache {
  certs: Record<string, string>;
  expiresAt: number;
}

let certCache: CertCache | null = null;
let inFlightFetch: Promise<Record<string, string>> | null = null;

function loadFirebaseProjectId(): string {
  try {
    const configPath = path.resolve(__dirname, '../firebase-applet-config.json');
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as { projectId?: string };
    const id = (parsed.projectId || '').trim();
    if (id && id !== 'remixed-project-id') {
      return id;
    }
  } catch {
    // Fallback below
  }
  return (process.env.FIREBASE_PROJECT_ID || '').trim();
}

const PROJECT_ID = loadFirebaseProjectId();

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    const pad = segment.length % 4 === 0 ? '' : '='.repeat(4 - (segment.length % 4));
    const b64 = segment.replace(/-/g, '+').replace(/_/g, '/') + pad;
    const text = Buffer.from(b64, 'base64').toString('utf8');
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function decodeBase64UrlBuffer(segment: string): Buffer | null {
  try {
    const pad = segment.length % 4 === 0 ? '' : '='.repeat(4 - (segment.length % 4));
    const b64 = segment.replace(/-/g, '+').replace(/_/g, '/') + pad;
    return Buffer.from(b64, 'base64');
  } catch {
    return null;
  }
}

async function fetchGooglePublicCerts(forceRefresh = false): Promise<Record<string, string>> {
  const now = Date.now();
  if (!forceRefresh && certCache && now < certCache.expiresAt) {
    return certCache.certs;
  }
  if (inFlightFetch) {
    return inFlightFetch;
  }

  inFlightFetch = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(GOOGLE_CERTS_URL, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Cert fetch failed (HTTP ${res.status})`);
      }
      const certs = (await res.json()) as Record<string, string>;
      const cc = res.headers.get('cache-control') || '';
      const match = /max-age=(\d+)/i.exec(cc);
      const maxAgeSec = match ? Math.max(60, Math.min(86400, Number(match[1]))) : 3600;
      certCache = {
        certs,
        expiresAt: Date.now() + maxAgeSec * 1000,
      };
      return certs;
    } finally {
      clearTimeout(timer);
      inFlightFetch = null;
    }
  })();

  return inFlightFetch;
}

export interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  emailVerified: boolean;
}

interface JwtHeader {
  alg?: string;
  kid?: string;
}

interface FirebaseJwtPayload {
  iss?: string;
  aud?: string;
  sub?: string;
  exp?: number;
  iat?: number;
  auth_time?: number;
  email?: string;
  email_verified?: boolean;
}

export async function verifyFirebaseIdToken(token: string): Promise<VerifiedFirebaseUser> {
  if (!PROJECT_ID) {
    throw new Error('Firebase projectId non configuré.');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Token invalide.');
  }

  const [headerSeg, payloadSeg, sigSeg] = parts;
  const header = decodeBase64UrlJson<JwtHeader>(headerSeg);
  const payload = decodeBase64UrlJson<FirebaseJwtPayload>(payloadSeg);
  const signature = decodeBase64UrlBuffer(sigSeg);

  if (!header || !payload || !signature) {
    throw new Error('Token malformé.');
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Algorithme ou clé de signature invalide.');
  }

  let certs = await fetchGooglePublicCerts(false);
  let pem = certs[header.kid];
  if (!pem) {
    certs = await fetchGooglePublicCerts(true);
    pem = certs[header.kid];
  }
  if (!pem) {
    throw new Error('Clé de signature introuvable.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerSeg}.${payloadSeg}`);
  verifier.end();
  const validSig = verifier.verify(pem, signature);
  if (!validSig) {
    throw new Error('Signature du token invalide.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec - 120) {
    throw new Error('Session expirée.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 600) {
    throw new Error('Date du token invalide.');
  }
  if (typeof payload.auth_time === 'number' && payload.auth_time > nowSec + 600) {
    throw new Error('Heure d’authentification invalide.');
  }
  if (payload.aud !== PROJECT_ID) {
    throw new Error('Audience du token invalide.');
  }
  if (payload.iss !== `https://securetoken.google.com/${PROJECT_ID}`) {
    throw new Error('Émetteur du token invalide.');
  }
  if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 128) {
    throw new Error('Identifiant utilisateur invalide.');
  }
  if (payload.email_verified !== true) {
    throw new Error('Adresse e-mail non vérifiée.');
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : '',
    emailVerified: true,
  };
}

// Per-user sliding-window rate limiter to protect Gemini quota from accidental loops
const RATE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const MAX_REQUESTS_PER_WINDOW = 300;
const userBuckets = new Map<string, number[]>();

function isRateLimited(uid: string): boolean {
  const now = Date.now();
  const prev = userBuckets.get(uid) || [];
  const fresh = prev.filter((t) => now - t < RATE_WINDOW_MS);
  if (fresh.length >= MAX_REQUESTS_PER_WINDOW) {
    userBuckets.set(uid, fresh);
    return true;
  }
  fresh.push(now);
  userBuckets.set(uid, fresh);
  // Keep memory bounded if many unique users ever pass through
  if (userBuckets.size > 500) {
    for (const [k, times] of userBuckets) {
      if (times.length === 0 || now - times[times.length - 1] >= RATE_WINDOW_MS) {
        userBuckets.delete(k);
      }
    }
  }
  return false;
}

export interface AuthenticatedRequest extends Request {
  firebaseUser?: VerifiedFirebaseUser;
  firebaseIdToken?: string;
}

export async function requireFirebaseAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      error: 'يجب تسجيل الدخول بحساب Google أولاً. دير تحديث للصفحة وعاود جرب.',
    });
    return;
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    res.status(401).json({
      error: 'انتهت جلسة تسجيل الدخول. دير تحديث للصفحة وعاود جرب.',
    });
    return;
  }

  try {
    const verified = await verifyFirebaseIdToken(token);
    // Only rate-limit heavy mutation/creation actions (POST), never polling (GET)
    const isPollOrRead = req.method === 'GET';
    if (!isPollOrRead && isRateLimited(verified.uid)) {
      res.status(429).json({
        error: 'درتي بزاف ديال الطلبات فـ وقت قصير. تسنى شوية وعاود جرب.',
      });
      return;
    }
    req.firebaseUser = verified;
    req.firebaseIdToken = token;
    next();
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    console.warn('[firebaseAuth] 401:', msg || 'unknown');
    if (msg.includes('Cert fetch failed')) {
      res.status(503).json({
        error: 'تعذّر التحقق من الجلسة مؤقتاً. عاود المحاولة بعد ثواني.',
      });
      return;
    }
    res.status(401).json({
      error: 'انتهت جلسة تسجيل الدخول. دير تحديث للصفحة وعاود جرب.',
    });
  }
}
