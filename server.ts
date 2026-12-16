import crypto from 'node:crypto';
import fs from 'node:fs';
import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import {
  processLessonToCahier,
  upgradeCahierData,
  extractFiguresForExistingLesson,
  suggestSmartWebFiguresForSections,
  generateQcmFromLesson,
  generateMindMapFromLesson,
  generatePodcastScriptFromLesson,
  reviewPodcastScript,
  generatePodcastAudioChunk,
  formatGeminiError,
  type CahierDetailLevel,
  type SectionSummaryForFigures,
} from './server/geminiService.ts';
import { requireFirebaseAuth, type AuthenticatedRequest } from './server/firebaseAuth.ts';
import {
  canStartUserJob,
  claimBackgroundJobForUser,
  createOrReuseBackgroundJob,
  enqueueBackgroundJob,
  findExistingJobForIdempotency,
  getBackgroundJobForUser,
  listPendingJobsForUser,
  recoverJobs,
  retryFailedJobChunk,
  setUserBearerToken,
  subscribeToBackgroundJob,
  toPublicJobView,
  type CahierJobMeta,
  type QcmJobMeta,
} from './server/backgroundJobs.ts';
import type { CahierData, PodcastData, PodcastTurn, QcmDifficulty, QcmFormat } from './src/types/cahier.ts';
import { runWithJobAudit } from './server/aiAudit.ts';
import { runWithCacheAuth } from './server/cahierCache.ts';
import { AI_CONFIG } from './server/aiConfig.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SERVER_BOOT_BUILD_ID = `d_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
const SERVER_BOOT_ISO = new Date().toISOString();
if (process.env.NODE_ENV !== 'production' && !process.env.APP_BUILD_ID) {
  process.env.APP_BUILD_ID = SERVER_BOOT_BUILD_ID;
}

function resolveServerAppVersion(): { buildId: string; builtAt: string } {
  if (process.env.NODE_ENV === 'production') {
    try {
      const versionFile = path.resolve(__dirname, 'dist', 'version.json');
      if (fs.existsSync(versionFile)) {
        const parsed = JSON.parse(fs.readFileSync(versionFile, 'utf8')) as {
          buildId?: string;
          builtAt?: string;
        };
        if (typeof parsed.buildId === 'string' && parsed.buildId.trim()) {
          return {
            buildId: parsed.buildId.trim(),
            builtAt: typeof parsed.builtAt === 'string' ? parsed.builtAt : SERVER_BOOT_ISO,
          };
        }
      }
    } catch {
      // Fallback to boot stamp if version.json is missing
    }
    return { buildId: SERVER_BOOT_BUILD_ID, builtAt: SERVER_BOOT_ISO };
  }
  return {
    buildId: process.env.APP_BUILD_ID || SERVER_BOOT_BUILD_ID,
    builtAt: SERVER_BOOT_ISO,
  };
}

const SERVER_APP_VERSION = resolveServerAppVersion();

const app = express();
app.disable('x-powered-by');
const PORT =
  process.env.NODE_ENV === 'production' && !process.env.NGINX_PORT && process.env.PORT
    ? Number(process.env.PORT) || 3000
    : 3000;

app.use(express.json({ limit: '15mb' }));

// Baseline iframe-compatible HTTP security headers
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

const VALID_QCM_FORMATS = new Set<QcmFormat>([
  'single_choice',
  'multiple_choice',
  'true_false',
  'clinical_case',
  'mixed',
]);
const VALID_QCM_DIFFICULTIES = new Set<QcmDifficulty>(['facile', 'moyen', 'difficile']);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 40 * 1024 * 1024, // 40MB max
  },
});

app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.json({
    ok: true,
    version: 'v2',
    buildId: SERVER_APP_VERSION.buildId,
    ts: Date.now(),
    devMock: AI_CONFIG.devMock,
    devMaxPages: AI_CONFIG.devMaxPages,
    isDev: AI_CONFIG.isDev,
    primaryModel: AI_CONFIG.geminiPrimaryModel,
  });
});

app.get('/api/app-version', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.json({
    buildId: SERVER_APP_VERSION.buildId,
    builtAt: SERVER_APP_VERSION.builtAt,
  });
});

async function runSseOrJsonEndpoint<T>(
  req: express.Request,
  res: express.Response,
  task: (emitProgress: (detail: string) => void) => Promise<T>
): Promise<void> {
  req.setTimeout(0);
  res.setTimeout(0);

  const wantsSse = (req.headers.accept || '').toLowerCase().includes('text/event-stream');
  if (!wantsSse) {
    try {
      const payload = await task(() => {});
      res.json(payload);
    } catch (error) {
      const message = formatGeminiError(error);
      res.status(500).json({ error: message });
    }
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let responseClosed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      responseClosed = true;
    }
  });

  if (!responseClosed && !res.writableEnded) {
    res.write(': connected\n\n');
  }

  const keepAliveTimer = setInterval(() => {
    if (!responseClosed && !res.writableEnded) {
      res.write(': keepalive\n\n');
    }
  }, 6000);

  const sendEvent = (event: string, data: unknown) => {
    if (!responseClosed && !res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  try {
    const result = await task((detail) => {
      sendEvent('progress', { detail });
    });
    sendEvent('complete', result);
  } catch (error) {
    const message = formatGeminiError(error);
    sendEvent('error', { message });
  } finally {
    clearInterval(keepAliveTimer);
    if (!res.writableEnded) {
      res.end();
    }
  }
}

function decodeUploadFilename(raw: string): string {
  if (!raw) return 'cours';
  try {
    // Multer parses multipart header filenames as latin1; recover UTF-8 accents (e.g., séance)
    const decoded = Buffer.from(raw, 'latin1').toString('utf8');
    if (!decoded.includes('\uFFFD') && decoded !== raw && /[\u00C0-\u024F\u0600-\u06FF]/.test(decoded)) {
      return decoded;
    }
  } catch {
    // ignore
  }
  return raw;
}

app.post('/api/cahier/process', requireFirebaseAuth, (req: AuthenticatedRequest, res) => {
  req.setTimeout(0);
  res.setTimeout(0);

  upload.single('file')(req, res, async (uploadErr: unknown) => {
    // Set SSE headers only after multer drains the multipart body (avoids HTTP/2 proxy stalls)
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let responseClosed = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        responseClosed = true;
      }
    });

    const keepAliveTimer = setInterval(() => {
      if (!responseClosed && !res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 8000);

    const sendEvent = (event: string, data: unknown) => {
      if (!responseClosed && !res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    try {
      if (uploadErr) {
        const code = (uploadErr as { code?: string })?.code;
        if (code === 'LIMIT_FILE_SIZE') {
          sendEvent('error', {
            message: 'حجم الملف فات الحد الأقصى (40 MB). صغّرو أو قسمو وعاود رفعو.',
          });
          return;
        }
        sendEvent('error', {
          message: 'وقع مشكل فـ استلام الملف. عاود اختار الملف وجرب من جديد.',
        });
        return;
      }

      const file = req.file;
      if (!file) {
        sendEvent('error', { message: 'Aucun fichier PDF ou PPTX reçu.' });
        return;
      }

      const originalName = decodeUploadFilename(file.originalname || 'cours');
      const lower = originalName.toLowerCase();
      const isPdf = lower.endsWith('.pdf') || file.mimetype === 'application/pdf';
      const isPptx =
        lower.endsWith('.pptx') ||
        file.mimetype === 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

      if (!isPdf && !isPptx) {
        if (lower.endsWith('.ppt') || file.mimetype === 'application/vnd.ms-powerpoint') {
          sendEvent('error', {
            message:
              'هاد الملف بصيغة PowerPoint قديمة (.ppt). افتحو فـ PowerPoint أو Google Slides وحفظو كـ .pptx أو .pdf وعاود رفعو. (Ancien format .ppt non supporté — enregistrez en .pptx ou .pdf.)',
          });
          return;
        }
        sendEvent('error', { message: 'Format non supporté. Veuillez envoyer un fichier PDF ou PPTX.' });
        return;
      }

      const customRules =
        typeof req.body.customRules === 'string' ? req.body.customRules.slice(0, 15000) : '';
      const subjectHint =
        typeof req.body.subjectHint === 'string' ? req.body.subjectHint.slice(0, 160) : '';
      const rawDetail = typeof req.body.detailLevel === 'string' ? req.body.detailLevel : 'equilibre';
      const detailLevel: CahierDetailLevel =
        rawDetail === 'court' || rawDetail === 'equilibre' || rawDetail === 'complet'
          ? rawDetail
          : 'equilibre';

      const sizeLabel =
        file.size >= 1_000_000
          ? `${(file.size / 1_000_000).toFixed(2)} MB`
          : `${Math.max(1, Math.round(file.size / 1_000))} KB`;

      sendEvent('progress', {
        step: 'upload',
        detail: `استلام الملف كاملاً "${originalName}" (${sizeLabel})...`,
      });

      const cacheUid = req.firebaseUser?.uid || '';
      const cacheToken = req.firebaseIdToken || '';

      const result = await runWithCacheAuth(
        { uid: cacheUid, idToken: cacheToken },
        () =>
          runWithJobAudit(
            { label: `cahier-sse:${originalName.slice(0, 48)}` },
            () =>
              processLessonToCahier({
                buffer: file.buffer,
                fileName: originalName,
                fileType: isPdf ? 'pdf' : 'pptx',
                customRules,
                subjectHint,
                detailLevel,
                onProgress: (step, detail) => {
                  sendEvent('progress', { step, detail });
                },
              })
          )
      );

      sendEvent('complete', result);
    } catch (error) {
      const message = formatGeminiError(error);
      sendEvent('error', { message });
    } finally {
      clearInterval(keepAliveTimer);
      if (!res.writableEnded) {
        res.end();
      }
    }
  });
});

app.post('/api/cahier/extract-figures', requireFirebaseAuth, (req, res) => {
  req.setTimeout(0);
  res.setTimeout(0);

  upload.single('file')(req, res, async (uploadErr: unknown) => {
    try {
      if (uploadErr) {
        const code = (uploadErr as { code?: string })?.code;
        res.status(400).json({
          error:
            code === 'LIMIT_FILE_SIZE'
              ? 'حجم الملف فات الحد الأقصى (40 MB).'
              : 'وقع مشكل فاستلام الملف. عاود جرب.',
        });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'ختار ملف PDF أو PPTX ديال هاد الدرس.' });
        return;
      }

      const originalName = decodeUploadFilename(file.originalname || 'cours');
      const lower = originalName.toLowerCase();
      const isPdf = lower.endsWith('.pdf') || file.mimetype === 'application/pdf';
      const isPptx =
        lower.endsWith('.pptx') ||
        file.mimetype === 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

      if (!isPdf && !isPptx) {
        res.status(400).json({ error: 'ختار ملف بصيغة PDF أو PPTX فقط.' });
        return;
      }

      const rawSectionsStr =
        typeof req.body.sectionsJson === 'string' ? req.body.sectionsJson.slice(0, 60_000) : '[]';
      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(rawSectionsStr);
      } catch {
        res.status(400).json({ error: 'بيانات فقرات الدرس غير صالحة.' });
        return;
      }

      if (!Array.isArray(parsedRaw) || parsedRaw.length === 0) {
        res.status(400).json({ error: 'ما كاينينش فقرات فهاد الدرس.' });
        return;
      }

      const sections: SectionSummaryForFigures[] = parsedRaw.slice(0, 80).map((item, i) => {
        const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        return {
          index: i,
          title: String(rec.title || `Section ${i + 1}`).trim().slice(0, 100),
          preview: String(rec.preview || '').trim().slice(0, 180),
        };
      });

      const result = await runWithJobAudit(
        { label: `extract-figures:${originalName.slice(0, 40)}` },
        () =>
          extractFiguresForExistingLesson({
            buffer: file.buffer,
            fileName: originalName,
            fileType: isPdf ? 'pdf' : 'pptx',
            sections,
          })
      );

      res.json(result);
    } catch (error) {
      const message = formatGeminiError(error);
      res.status(500).json({ error: message });
    }
  });
});

app.post('/api/cahier/smart-figures', requireFirebaseAuth, async (req, res) => {
  try {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      lessonTitle?: unknown;
      subject?: unknown;
      sections?: unknown;
      singleSection?: unknown;
      maxTotal?: unknown;
    };

    if (!Array.isArray(body.sections) || body.sections.length === 0) {
      res.status(400).json({ error: 'ما كاينينش فقرات فهاد الدرس.' });
      return;
    }

    const lessonTitle = String(body.lessonTitle || 'Cours').trim().slice(0, 180);
    const subject = String(body.subject || '').trim().slice(0, 120);
    const singleSection = Boolean(body.singleSection) && body.sections.length === 1;

    const sections: SectionSummaryForFigures[] = body.sections.slice(0, 80).map((item, i) => {
      const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const rawIdx = Math.floor(Number(rec.index));
      const safeIdx = Number.isFinite(rawIdx) && rawIdx >= 0 && rawIdx < 120 ? rawIdx : i;
      return {
        index: safeIdx,
        title: String(rec.title || `Section ${safeIdx + 1}`).trim().slice(0, 140),
        preview: String(rec.preview || '').trim().slice(0, 1000),
      };
    });

    const requestedMax = Number(body.maxTotal);
    const maxTotal = singleSection
      ? 1
      : Number.isFinite(requestedMax)
      ? Math.min(10, Math.max(1, Math.floor(requestedMax)))
      : 6;

    const result = await runWithJobAudit(
      { label: `smart-figures:${lessonTitle.slice(0, 40)}` },
      () =>
        suggestSmartWebFiguresForSections({
          lessonTitle,
          subject,
          sections,
          maxTotal,
          forceIncludeSingle: singleSection,
        })
    );

    res.json(result);
  } catch (error) {
    const message = formatGeminiError(error);
    res.status(500).json({ error: message });
  }
});

app.post('/api/cahier/upgrade', requireFirebaseAuth, async (req, res) => {
  const { cahierData, customRules, detailLevel } = req.body as {
    cahierData?: CahierData;
    customRules?: string;
    detailLevel?: CahierDetailLevel;
  };

  if (!cahierData || !Array.isArray(cahierData.sections) || cahierData.sections.length === 0) {
    res.status(400).json({ error: 'بيانات الدرس ناقصة باش يتدار التحسين.' });
    return;
  }

  const safeCustomRules =
    typeof customRules === 'string' ? customRules.slice(0, 15000) : '';
  const safeDetailLevel: CahierDetailLevel =
    detailLevel === 'court' || detailLevel === 'equilibre' || detailLevel === 'complet'
      ? detailLevel
      : 'complet';

  await runSseOrJsonEndpoint(req, res, async (emitProgress) => {
    emitProgress('جاري تحليل فقرات الدرس وتوسيع شرح الدارجة وتصحيح الألوان...');
    const upgraded = await runWithJobAudit(
      { label: `cahier-upgrade:${(cahierData.lessonTitle || 'lesson').slice(0, 40)}` },
      () =>
        upgradeCahierData({
          cahierData,
          customRules: safeCustomRules,
          detailLevel: safeDetailLevel,
          onProgress: (_step, detail) => emitProgress(detail),
        })
    );
    return { cahierData: upgraded };
  });
});

app.post('/api/qcm/generate', requireFirebaseAuth, async (req, res) => {
  const { cahierData, count, format, difficulty, scope, moduleName, existingPrompts } = req.body as {
    cahierData?: CahierData;
    count?: number;
    format?: QcmFormat;
    difficulty?: QcmDifficulty;
    scope?: 'lesson' | 'module';
    moduleName?: string;
    existingPrompts?: string[];
  };

  if (!cahierData || !Array.isArray(cahierData.sections) || cahierData.sections.length === 0) {
    res.status(400).json({ error: 'Données du cours manquantes pour générer le QCM.' });
    return;
  }

  const safeCount = Math.min(50, Math.max(1, Math.round(Number(count) || 10)));
  const safeFormat: QcmFormat =
    typeof format === 'string' && VALID_QCM_FORMATS.has(format as QcmFormat)
      ? (format as QcmFormat)
      : 'single_choice';
  const safeDifficulty: QcmDifficulty =
    typeof difficulty === 'string' && VALID_QCM_DIFFICULTIES.has(difficulty as QcmDifficulty)
      ? (difficulty as QcmDifficulty)
      : 'moyen';
  const safeScope: 'lesson' | 'module' = scope === 'module' ? 'module' : 'lesson';
  const safeModuleName =
    typeof moduleName === 'string' && moduleName.trim()
      ? moduleName.trim().slice(0, 160)
      : undefined;
  const safeExistingPrompts = Array.isArray(existingPrompts)
    ? existingPrompts
        .filter((p): p is string => typeof p === 'string' && p.trim().length >= 8)
        .map((p) => p.replace(/\s+/g, ' ').trim().slice(0, 100))
        .slice(0, 80)
    : undefined;

  await runSseOrJsonEndpoint(req, res, async (emitProgress) => {
    emitProgress(`جاري تحضير وتوليد ${safeCount} سؤال عبر Gemini...`);
    return runWithJobAudit(
      { label: `qcm-sse:${(cahierData.lessonTitle || 'lesson').slice(0, 40)}` },
      () =>
        generateQcmFromLesson({
          cahierData,
          count: safeCount,
          format: safeFormat,
          difficulty: safeDifficulty,
          scope: safeScope,
          moduleName: safeModuleName,
          existingPrompts: safeExistingPrompts,
          onProgress: (detail) => emitProgress(detail),
        })
    );
  });
});

app.post('/api/mindmap/generate', requireFirebaseAuth, async (req, res) => {
  const { cahierData } = req.body as { cahierData?: CahierData };

  if (!cahierData || !Array.isArray(cahierData.sections) || cahierData.sections.length === 0) {
    res.status(400).json({ error: 'Données du cours manquantes pour générer le schéma.' });
    return;
  }

  await runSseOrJsonEndpoint(req, res, async (emitProgress) => {
    emitProgress('جاري بناء الخطاطة الذهنية الشاملة للدرس...');
    const mindMap = await runWithJobAudit(
      { label: `mindmap:${(cahierData.lessonTitle || 'lesson').slice(0, 40)}` },
      () => generateMindMapFromLesson(cahierData)
    );
    return { mindMap };
  });
});

app.post('/api/podcast/script', requireFirebaseAuth, async (req, res) => {
  const { cahierData } = req.body as { cahierData?: CahierData };

  if (!cahierData || !Array.isArray(cahierData.sections) || cahierData.sections.length === 0) {
    res.status(400).json({ error: 'Données du cours manquantes pour créer le podcast.' });
    return;
  }

  await runSseOrJsonEndpoint(req, res, async (emitProgress) => {
    emitProgress('1/3 · كتابة الحوار المفصل بالدارجة والفرنسية...');
    const podcast = await runWithJobAudit(
      { label: `podcast-script:${(cahierData.lessonTitle || 'lesson').slice(0, 40)}` },
      () => generatePodcastScriptFromLesson(cahierData)
    );
    return { podcast };
  });
});

app.post('/api/podcast/review', requireFirebaseAuth, async (req, res) => {
  const { cahierData, podcast } = req.body as {
    cahierData?: CahierData;
    podcast?: PodcastData;
  };

  if (!cahierData || !Array.isArray(cahierData.sections) || !podcast || !Array.isArray(podcast.turns)) {
    res.status(400).json({ error: 'Données du podcast manquantes pour la vérification.' });
    return;
  }

  await runSseOrJsonEndpoint(req, res, async (emitProgress) => {
    emitProgress('2/3 · مراجعة الشمولية 100% وتصحيح النطق الصوتي...');
    const reviewed = await runWithJobAudit(
      { label: `podcast-review:${(cahierData.lessonTitle || 'lesson').slice(0, 40)}` },
      () => reviewPodcastScript({ cahierData, draft: podcast })
    );
    return { podcast: reviewed };
  });
});

app.post('/api/podcast/audio-chunk', requireFirebaseAuth, async (req, res) => {
  const { turns } = req.body as { turns?: PodcastTurn[] };

  if (!Array.isArray(turns) || turns.length === 0 || turns.length > 6) {
    res.status(400).json({ error: 'Segment de dialogue invalide pour la synthèse vocale.' });
    return;
  }

  const sanitizedTurns = turns
    .filter(
      (t): t is PodcastTurn =>
        Boolean(t) &&
        typeof t === 'object' &&
        (t.speaker === 'Adil' ||
          t.speaker === 'Khadija' ||
          t.speaker === 'Karim' ||
          t.speaker === 'Salma') &&
        typeof (t.spokenText || t.displayText) === 'string' &&
        (t.spokenText || t.displayText).trim().length > 0
    )
    .map((t) => ({
      ...t,
      speaker: (t.speaker === 'Khadija' || t.speaker === 'Salma' ? 'Khadija' : 'Adil') as PodcastTurn['speaker'],
      displayText: String(t.displayText || '').slice(0, 2000),
      spokenText: String(t.spokenText || t.displayText || '').slice(0, 2000),
    }));

  if (sanitizedTurns.length === 0) {
    res.status(400).json({ error: 'Texte de dialogue manquant pour la synthèse vocale.' });
    return;
  }

  await runSseOrJsonEndpoint(req, res, async () => {
    return runWithJobAudit({ label: 'podcast-tts' }, () =>
      generatePodcastAudioChunk(sanitizedTurns)
    );
  });
});

// Background Job Endpoints (survives user switching to WhatsApp or locking phone screen)
function handleCahierBackgroundSubmit(
  req: AuthenticatedRequest,
  res: express.Response,
  allowDefaultRoomId: boolean
): void {
  req.setTimeout(0);
  res.setTimeout(0);

  const uid = req.firebaseUser?.uid;
  if (!uid) {
    res.status(401).json({ error: 'يجب تسجيل الدخول بحساب Google أولاً.' });
    return;
  }
  setUserBearerToken(uid, req.firebaseIdToken);

  upload.single('file')(req, res, async (uploadErr: unknown) => {
    try {
      if (uploadErr) {
        const code = (uploadErr as { code?: string })?.code;
        res.status(400).json({
          error:
            code === 'LIMIT_FILE_SIZE'
              ? 'حجم الملف فات الحد الأقصى (40 MB). صغّرو أو قسمو وعاود رفعو.'
              : 'وقع مشكل فـ استلام الملف. عاود اختار الملف وجرب من جديد.',
        });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'Aucun fichier PDF ou PPTX reçu.' });
        return;
      }

      const originalName = decodeUploadFilename(file.originalname || 'cours');
      const lower = originalName.toLowerCase();
      const isPdf = lower.endsWith('.pdf') || file.mimetype === 'application/pdf';
      const isPptx =
        lower.endsWith('.pptx') ||
        file.mimetype === 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

      if (!isPdf && !isPptx) {
        if (lower.endsWith('.ppt') || file.mimetype === 'application/vnd.ms-powerpoint') {
          res.status(400).json({
            error:
              'هاد الملف بصيغة PowerPoint قديمة (.ppt). افتحو فـ PowerPoint أو Google Slides وحفظو كـ .pptx أو .pdf وعاود رفعو.',
          });
          return;
        }
        res.status(400).json({ error: 'Format non supporté. Veuillez envoyer un fichier PDF ou PPTX.' });
        return;
      }

      const rawRoom = typeof req.body.roomId === 'string' ? req.body.roomId.trim() : '';
      const roomId =
        rawRoom && /^[a-zA-Z0-9_-]{1,128}$/.test(rawRoom)
          ? rawRoom
          : allowDefaultRoomId && !rawRoom
          ? 'default'
          : '';
      if (!roomId) {
        res.status(400).json({ error: 'Identifiant de salle invalide.' });
        return;
      }

      const requestedJobId = typeof req.body.jobId === 'string' ? req.body.jobId : undefined;
      const moduleId =
        typeof req.body.moduleId === 'string' ? req.body.moduleId.trim().slice(0, 128) : '';
      const lessonTitle =
        typeof req.body.lessonTitle === 'string' ? req.body.lessonTitle.trim().slice(0, 200) : '';
      const customRules =
        typeof req.body.customRules === 'string' ? req.body.customRules.slice(0, 15000) : '';
      const subjectHint =
        typeof req.body.subjectHint === 'string' ? req.body.subjectHint.slice(0, 160) : '';
      const rawDetail = typeof req.body.detailLevel === 'string' ? req.body.detailLevel : 'equilibre';
      const detailLevel: CahierDetailLevel =
        rawDetail === 'court' || rawDetail === 'equilibre' || rawDetail === 'complet'
          ? rawDetail
          : 'equilibre';

      const dedupKey = crypto
        .createHash('sha256')
        .update(file.buffer)
        .update(`|cahier|${roomId}|${detailLevel}|${lessonTitle}|${customRules}`)
        .digest('hex')
        .slice(0, 32);

      const existingJob = findExistingJobForIdempotency(uid, requestedJobId, dedupKey);
      if (existingJob) {
        const includeRes = existingJob.status === 'done' || existingJob.status === 'partial';
        res.status(202).json({
          jobId: existingJob.jobId,
          status: existingJob.status,
          queuePosition: existingJob.queuePosition,
          job: toPublicJobView(existingJob, includeRes),
          deduplicated: true,
        });
        return;
      }

      if (!canStartUserJob(uid)) {
        res.status(429).json({
          error: 'عندك بزاف ديال الدروس فـ قائمة الانتظار. تسنى يكمل واحد منهم أولاً.',
        });
        return;
      }

      const sizeLabel =
        file.size >= 1_000_000
          ? `${(file.size / 1_000_000).toFixed(2)} MB`
          : `${Math.max(1, Math.round(file.size / 1_000))} KB`;

      const meta: CahierJobMeta = {
        roomId,
        moduleId,
        lessonTitle: lessonTitle || originalName.replace(/\.(pdf|pptx)$/i, '').trim() || 'Cours',
        subjectHint,
        fileName: originalName.slice(0, 255),
        fileType: isPdf ? 'pdf' : 'pptx',
        detailLevel,
      };

      const { job, deduplicated } = createOrReuseBackgroundJob({
        uid,
        type: 'cahier',
        roomId,
        initialStep: 'upload',
        initialDetail: `استلام الملف كاملاً "${originalName}" (${sizeLabel}) — تقدر تخرج لواتساب وغادي يكمل الخادم بوحدو...`,
        meta,
        requestedJobId,
        dedupKey,
        fileBuffer: file.buffer,
        cahierParams: {
          customRules,
          subjectHint,
          fileName: originalName,
          fileType: isPdf ? 'pdf' : 'pptx',
          detailLevel,
        },
      });

      if (!deduplicated) {
        enqueueBackgroundJob(job.jobId);
      }

      const includeRes = job.status === 'done' || job.status === 'partial';
      res.status(202).json({
        jobId: job.jobId,
        status: job.status,
        queuePosition: job.queuePosition,
        job: toPublicJobView(job, includeRes),
        deduplicated,
      });
    } catch (error) {
      res.status(500).json({ error: formatGeminiError(error) });
    }
  });
}

app.post('/api/notebooks', requireFirebaseAuth, (req: AuthenticatedRequest, res) => {
  handleCahierBackgroundSubmit(req, res, true);
});

app.post('/api/jobs/cahier', requireFirebaseAuth, (req: AuthenticatedRequest, res) => {
  handleCahierBackgroundSubmit(req, res, false);
});

app.post('/api/jobs/qcm', requireFirebaseAuth, (req: AuthenticatedRequest, res) => {
  const uid = req.firebaseUser?.uid;
  if (!uid) {
    res.status(401).json({ error: 'يجب تسجيل الدخول بحساب Google أولاً.' });
    return;
  }
  setUserBearerToken(uid, req.firebaseIdToken);

  const body = (req.body || {}) as {
    jobId?: string;
    cahierData?: CahierData;
    count?: number;
    format?: QcmFormat;
    difficulty?: QcmDifficulty;
    scope?: 'lesson' | 'module';
    moduleName?: string;
    roomId?: string;
    anchorLessonId?: string;
    anchorLessonTitle?: string;
    lessonTitle?: string;
    title?: string;
    existingPrompts?: string[];
  };

  const roomId =
    typeof body.roomId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(body.roomId.trim())
      ? body.roomId.trim()
      : '';
  const anchorLessonId =
    typeof body.anchorLessonId === 'string' &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(body.anchorLessonId.trim())
      ? body.anchorLessonId.trim()
      : '';

  if (
    !roomId ||
    !anchorLessonId ||
    !body.cahierData ||
    !Array.isArray(body.cahierData.sections) ||
    body.cahierData.sections.length === 0
  ) {
    res.status(400).json({ error: 'Données du cours manquantes pour générer le QCM.' });
    return;
  }

  const safeCount = Math.min(50, Math.max(1, Math.round(Number(countOrDefault(body.count)) || 10)));
  const safeExistingPrompts = Array.isArray(body.existingPrompts)
    ? body.existingPrompts
        .filter((p): p is string => typeof p === 'string' && p.trim().length >= 8)
        .map((p) => p.replace(/\s+/g, ' ').trim().slice(0, 100))
        .slice(0, 80)
    : undefined;
  const safeFormat: QcmFormat =
    typeof body.format === 'string' && VALID_QCM_FORMATS.has(body.format as QcmFormat)
      ? (body.format as QcmFormat)
      : 'single_choice';
  const safeDifficulty: QcmDifficulty =
    typeof body.difficulty === 'string' &&
    VALID_QCM_DIFFICULTIES.has(body.difficulty as QcmDifficulty)
      ? (body.difficulty as QcmDifficulty)
      : 'moyen';
  const safeScope: 'lesson' | 'module' = body.scope === 'module' ? 'module' : 'lesson';
  const safeModuleName =
    typeof body.moduleName === 'string' && body.moduleName.trim()
      ? body.moduleName.trim().slice(0, 160)
      : undefined;

  const requestedJobId = typeof body.jobId === 'string' ? body.jobId : undefined;
  const dedupKey = crypto
    .createHash('sha256')
    .update(
      `qcm|${roomId}|${anchorLessonId}|${safeCount}|${safeFormat}|${safeDifficulty}|${safeScope}|${safeModuleName || ''}|${body.cahierData.sections.length}`
    )
    .digest('hex')
    .slice(0, 32);

  const existingJob = findExistingJobForIdempotency(uid, requestedJobId, dedupKey);
  if (existingJob) {
    const includeRes = existingJob.status === 'done' || existingJob.status === 'partial';
    res.status(202).json({
      jobId: existingJob.jobId,
      status: existingJob.status,
      queuePosition: existingJob.queuePosition,
      job: toPublicJobView(existingJob, includeRes),
      deduplicated: true,
    });
    return;
  }

  if (!canStartUserJob(uid)) {
    res.status(429).json({
      error: 'عندك بزاف ديال المهام فـ قائمة الانتظار. تسنى يكمل واحد منهم أولاً.',
    });
    return;
  }

  const meta: QcmJobMeta = {
    roomId,
    anchorLessonId,
    anchorLessonTitle: String(body.anchorLessonTitle || body.cahierData.lessonTitle || 'Cours').slice(
      0,
      200
    ),
    lessonTitle: String(body.lessonTitle || body.cahierData.lessonTitle || 'Cours').slice(0, 200),
    title: String(body.title || '').slice(0, 200),
    count: safeCount,
    format: safeFormat,
    difficulty: safeDifficulty,
    scope: safeScope,
    ...(safeModuleName ? { moduleName: safeModuleName } : {}),
  };

  const { job, deduplicated } = createOrReuseBackgroundJob({
    uid,
    type: 'qcm',
    roomId,
    initialStep: 'qcm_generate',
    initialDetail: `جاري توليد ${safeCount} سؤال في الخلفية (تقدر تخرج وترجع تلقاه واجد)...`,
    meta,
    requestedJobId,
    dedupKey,
    qcmParams: {
      cahierData: body.cahierData,
      count: safeCount,
      format: safeFormat,
      difficulty: safeDifficulty,
      scope: safeScope,
      moduleName: safeModuleName,
      ...(safeExistingPrompts ? { existingPrompts: safeExistingPrompts } : {}),
    },
  });

  if (!deduplicated) {
    enqueueBackgroundJob(job.jobId);
  }

  res.status(202).json({
    jobId: job.jobId,
    status: job.status,
    queuePosition: job.queuePosition,
    job: toPublicJobView(job, false),
    deduplicated,
  });
});

function countOrDefault(n: unknown): number {
  const num = Number(n);
  return Number.isFinite(num) ? num : 10;
}

app.get('/api/jobs/pending', requireFirebaseAuth, (req: AuthenticatedRequest, res) => {
  const uid = req.firebaseUser?.uid;
  if (!uid) {
    res.status(401).json({ error: 'Non autorisé.' });
    return;
  }
  setUserBearerToken(uid, req.firebaseIdToken);
  const roomId = typeof req.query.roomId === 'string' ? req.query.roomId.trim() : undefined;
  const jobs = listPendingJobsForUser(uid, roomId).map((j) =>
    toPublicJobView(j, j.status === 'done' || j.status === 'partial')
  );
  res.setHeader('Cache-Control', 'no-store');
  res.json({ jobs });
});

app.get('/api/jobs/:jobId', requireFirebaseAuth, (req: AuthenticatedRequest, res) => {
  const uid = req.firebaseUser?.uid;
  if (!uid) {
    res.status(401).json({ error: 'Non autorisé.' });
    return;
  }
  setUserBearerToken(uid, req.firebaseIdToken);
  const jobId = String(req.params.jobId || '');
  const job = getBackgroundJobForUser(jobId, uid);
  if (!job) {
    res.status(404).json({ error: 'Tâche introuvable ou déjà enregistrée.' });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ job: toPublicJobView(job, job.status === 'done' || job.status === 'partial') });
});

function handleJobSseEvents(req: AuthenticatedRequest, res: express.Response): void {
  const uid = req.firebaseUser?.uid;
  if (!uid) {
    res.status(401).json({ error: 'Non autorisé.' });
    return;
  }
  setUserBearerToken(uid, req.firebaseIdToken);

  const jobId = String(req.params.jobId || '');
  const job = getBackgroundJobForUser(jobId, uid);
  if (!job) {
    res.status(404).json({ error: 'Tâche introuvable ou déjà enregistrée.' });
    return;
  }

  req.setTimeout(0);
  res.setTimeout(0);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  const sendEvent = (event: string, data: unknown) => {
    if (!closed && !res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  // Send current state immediately on connect
  const initialIncludeResult = job.status === 'done' || job.status === 'partial';
  sendEvent('state', toPublicJobView(job, initialIncludeResult));

  for (const entry of job.progressHistory) {
    sendEvent('progress', entry);
  }

  if (job.status === 'done' || job.status === 'partial') {
    if (job.status === 'partial') {
      sendEvent('partial', toPublicJobView(job, true));
    }
    sendEvent('complete', toPublicJobView(job, true));
    res.end();
    return;
  }
  if (job.status === 'failed') {
    sendEvent('error', { message: job.error || 'Erreur lors du traitement.', jobId: job.jobId });
    res.end();
    return;
  }
  if (job.status === 'waiting_quota') {
    sendEvent('waiting_quota', toPublicJobView(job, false));
  }

  // Heartbeat every 15s to prevent idle proxy drops
  const keepAliveTimer = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(': heartbeat\n\n');
    }
  }, 15_000);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(keepAliveTimer);
    unsubscribe();
  };

  const unsubscribe = subscribeToBackgroundJob(job.jobId, (event, data) => {
    sendEvent(event, data);
    if (event === 'complete' || event === 'error') {
      cleanup();
      if (!res.writableEnded) res.end();
    }
  });

  res.on('close', cleanup);
}

app.get('/api/jobs/:jobId/events', requireFirebaseAuth, handleJobSseEvents);
app.get('/api/jobs/:jobId/stream', requireFirebaseAuth, handleJobSseEvents);

app.post('/api/jobs/:jobId/retry-chunk', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
  const uid = req.firebaseUser?.uid;
  if (!uid) {
    res.status(401).json({ error: 'Non autorisé.' });
    return;
  }
  setUserBearerToken(uid, req.firebaseIdToken);

  const jobId = String(req.params.jobId || '');
  const rawIdx = (req.body as { chunkIndex?: unknown })?.chunkIndex;
  const chunkIndex = Number(rawIdx);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 500) {
    res.status(400).json({ error: 'Numéro de section invalide.' });
    return;
  }

  try {
    const out = await retryFailedJobChunk({
      jobId,
      uid,
      chunkIndex,
      idToken: req.firebaseIdToken,
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    res.status(500).json({ error: formatGeminiError(err) });
  }
});

app.post('/api/jobs/:jobId/claim', requireFirebaseAuth, (req: AuthenticatedRequest, res) => {
  const uid = req.firebaseUser?.uid;
  if (!uid) {
    res.status(401).json({ error: 'Non autorisé.' });
    return;
  }
  setUserBearerToken(uid, req.firebaseIdToken);
  const jobId = String(req.params.jobId || '');
  const claimed = claimBackgroundJobForUser(jobId, uid);
  res.json({ ok: true, claimed });
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Point d’API introuvable.' });
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    if (process.env.DISABLE_HMR === 'true') {
      app.get('/@vite/client', async (_req, res, next) => {
        try {
          const transformed = await vite.transformRequest('/@vite/client');
          if (!transformed?.code) {
            next();
            return;
          }
          const code = transformed.code.replace(
            'transport.connect(createHMRHandler(handleMessage));',
            'transport.send = async () => {}; transport.invoke = async () => undefined; hmrClient.send = () => {}; /* HMR WebSocket disabled via DISABLE_HMR=true */'
          );
          res.type('application/javascript; charset=utf-8').send(code);
        } catch {
          next();
        }
      });
    }
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(
      express.static(distPath, {
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          if (
            base === 'index.html' ||
            base === 'sw.js' ||
            base === 'registerSW.js' ||
            base.startsWith('workbox-') ||
            base.endsWith('.webmanifest')
          ) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Mon Cahier server listening on http://localhost:${PORT}`);
    recoverJobs();
  });
  // Align Node HTTP keep-alive & request timeouts with Cloud Run / reverse proxies (prevents 502/504 resets)
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  httpServer.requestTimeout = 0;
}

startServer();
