import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { User } from 'firebase/auth';
import { doc, serverTimestamp, setDoc } from 'firebase/firestore';
import { commitOfflineSafe, db, handleFirestoreError, OperationType } from './firebase';
import type {
  CahierData,
  CahierSection,
  LessonDocument,
  QcmDifficulty,
  QcmDocument,
  QcmFormat,
  QcmQuestion,
} from '../types/cahier';
import type { StoredZipLesson, ZipQuestion } from '../types/zipLesson';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export const MAX_AI_QCM_COUNT = 50;

export function stripLessonForQcm(lesson: LessonDocument): CahierData {
  const src = lesson.cahierData;
  return {
    lessonTitle: src.lessonTitle || lesson.title || 'Cours',
    subject: src.subject || lesson.subject || 'Cours',
    sections: (src.sections || []).map((s, idx) => ({
      id: s.id || `sec_${idx + 1}`,
      kind: s.kind || 'section',
      frenchTitle: s.frenchTitle || `Section ${idx + 1}`,
      frenchBlocks: s.frenchBlocks || [],
      darijaTitle: '',
      darijaParagraphs: [],
    })),
    reviewAudit: src.reviewAudit || {
      pass1Completeness: '',
      pass2FrenchAndColors: '',
      pass3DarijaAndNumerals: '',
      addedMissingItemsCount: 0,
    },
  };
}

export async function extractCahierFromZipLesson(zip: StoredZipLesson): Promise<CahierData> {
  const sections: CahierSection[] = [];
  const MAX_TOTAL_CHARS = 16_500;

  if (zip.pdfData instanceof ArrayBuffer && zip.pdfData.byteLength >= 16) {
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    let pdfDoc: pdfjsLib.PDFDocumentProxy | null = null;
    try {
      loadingTask = pdfjsLib.getDocument({ data: zip.pdfData.slice(0) });
      pdfDoc = await loadingTask.promise;
      const totalPages = pdfDoc.numPages;

      // Sample evenly up to 18 pages across the full lesson if PDF is very long
      const maxPagesToRead = 18;
      const pageNumbers: number[] = [];
      if (totalPages <= maxPagesToRead) {
        for (let p = 1; p <= totalPages; p++) pageNumbers.push(p);
      } else {
        for (let i = 0; i < maxPagesToRead; i++) {
          const p = Math.min(totalPages, Math.max(1, Math.round((i * (totalPages - 1)) / (maxPagesToRead - 1)) + 1));
          if (pageNumbers[pageNumbers.length - 1] !== p) {
            pageNumbers.push(p);
          }
        }
      }

      let collectedChars = 0;
      for (const pageNum of pageNumbers) {
        if (collectedChars >= MAX_TOTAL_CHARS) break;
        const page = await pdfDoc.getPage(pageNum);
        const textContent = await page.getTextContent();
        const pageText = textContent.items
          .map((item) => ('str' in item ? item.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();

        if (pageText.length >= 20) {
          const remaining = MAX_TOTAL_CHARS - collectedChars;
          const clipped = pageText.length > remaining ? pageText.slice(0, remaining) : pageText;
          collectedChars += clipped.length;
          sections.push({
            id: `pdf_p_${pageNum}`,
            kind: 'section',
            frenchTitle: `Page ${pageNum}`,
            frenchBlocks: [{ runs: [{ text: clipped, color: 'black' }] }],
            darijaTitle: '',
            darijaParagraphs: [],
          });
        }
      }
    } finally {
      if (pdfDoc) {
        await pdfDoc.cleanup().catch(() => {});
      }
      if (loadingTask) {
        await loadingTask.destroy().catch(() => {});
      }
    }
  }

  // Fallback for image-only scanned PDF or not-yet-downloaded PDF when existing questions exist
  if (sections.length === 0) {
    const topicLines = (zip.questions || [])
      .slice(0, 45)
      .map((q) => `- ${q.q}${q.explication ? ` (${q.explication.slice(0, 120)})` : ''}`)
      .join('\n');

    if (topicLines.trim().length < 40) {
      throw new Error(
        zip.isDownloadingPdf || !(zip.pdfData instanceof ArrayBuffer) || zip.pdfData.byteLength < 16
          ? 'Le PDF de ce cours n’est pas encore téléchargé. Ouvrez d’abord le Cahier PDF puis réessayez.'
          : 'Ce PDF semble être scanné en images sans texte sélectionnable.'
      );
    }

    sections.push({
      id: 'zip_topics_fallback',
      kind: 'section',
      frenchTitle: zip.titre,
      frenchBlocks: [
        {
          runs: [
            {
              text: `Cours : ${zip.titre} (${zip.matiere})\nNotions abordées dans la banque du cours :\n${topicLines}`,
              color: 'black',
            },
          ],
        },
      ],
      darijaTitle: '',
      darijaParagraphs: [],
    });
  }

  return {
    lessonTitle: zip.titre || 'Cours',
    subject: zip.matiere || 'Cours',
    sections,
    reviewAudit: {
      pass1Completeness: '',
      pass2FrenchAndColors: '',
      pass3DarijaAndNumerals: '',
      addedMissingItemsCount: 0,
    },
  };
}

export interface GenerateAiQcmParams {
  user: User;
  cahierData: CahierData;
  count: number;
  format: QcmFormat;
  difficulty: QcmDifficulty;
  existingPrompts?: string[];
  onProgress?: (detail: string) => void;
}

export async function generateAiQcmWithGemini(
  params: GenerateAiQcmParams
): Promise<{ title: string; questions: QcmQuestion[] }> {
  const { user, cahierData, count, format, difficulty, existingPrompts = [], onProgress } = params;

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Connexion Internet requise pour générer des QCM avec Gemini.');
  }

  const safeCount = Math.max(1, Math.min(MAX_AI_QCM_COUNT, Math.round(count)));
  const cleanExistingPrompts = Array.from(
    new Set(
      existingPrompts
        .map((p) => (typeof p === 'string' ? p.replace(/\s+/g, ' ').trim().slice(0, 95) : ''))
        .filter((p) => p.length >= 8)
    )
  ).slice(0, 80);

  const idToken = await user.getIdToken();
  const response = await fetch('/api/qcm/generate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      cahierData,
      count: safeCount,
      format,
      difficulty,
      scope: 'lesson',
      existingPrompts: cleanExistingPrompts,
    }),
  });

  const contentType = (response.headers.get('content-type') || '').toLowerCase();

  if (!contentType.includes('text/event-stream')) {
    const raw = await response.json().catch(() => ({}));
    if (!response.ok) {
      const msg =
        (raw && typeof raw === 'object' && 'error' in raw && typeof raw.error === 'string'
          ? raw.error
          : '') || `Erreur serveur (${response.status}).`;
      throw new Error(msg);
    }
    const result = raw as { title?: string; questions?: QcmQuestion[] };
    if (!result || !Array.isArray(result.questions) || result.questions.length === 0) {
      throw new Error('Aucun QCM valide retourné par Gemini.');
    }
    return {
      title: result.title || `QCM — ${cahierData.lessonTitle}`,
      questions: result.questions.slice(0, MAX_AI_QCM_COUNT),
    };
  }

  if (!response.ok || !response.body) {
    throw new Error(`Erreur réseau lors de la génération (${response.status}).`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalResult: { title: string; questions: QcmQuestion[] } | null = null;
  let streamError: string | null = null;

  const processBlock = (block: string) => {
    const lines = block.split(/\r?\n/);
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n');
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      return;
    }

    if (eventName === 'progress' && typeof parsed.detail === 'string') {
      onProgress?.(parsed.detail);
    } else if (eventName === 'error') {
      streamError =
        typeof parsed.error === 'string' && parsed.error
          ? parsed.error
          : 'Erreur lors de la génération du QCM.';
    } else if (eventName === 'complete') {
      const qs = Array.isArray(parsed.questions) ? (parsed.questions as QcmQuestion[]) : [];
      const title =
        typeof parsed.title === 'string' && parsed.title.trim()
          ? parsed.title.trim()
          : `QCM — ${cahierData.lessonTitle}`;
      if (qs.length > 0) {
        finalResult = { title, questions: qs.slice(0, MAX_AI_QCM_COUNT) };
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split(/\r?\n\r?\n/);
    buffer = parts.pop() || '';
    for (const part of parts) {
      if (part.trim()) processBlock(part);
    }
  }
  if (buffer.trim()) {
    processBlock(buffer);
  }

  if (streamError) {
    throw new Error(streamError);
  }
  if (!finalResult) {
    throw new Error('La génération s’est terminée sans questions valides. Réessayez.');
  }
  return finalResult;
}

export function qcmQuestionsToZipQuestions(
  questions: QcmQuestion[],
  fallbackDifficulty: QcmDifficulty
): ZipQuestion[] {
  return questions.map((q) => {
    const options =
      q.type === 'true_false'
        ? (q.options.length >= 2 ? q.options.slice(0, 2) : ['Vrai', 'Faux'])
        : q.options.slice(0, 4);
    const rawCorrect = Array.isArray(q.correctIndices) && q.correctIndices.length > 0 ? q.correctIndices[0] : 0;
    const safeCorrect =
      Number.isInteger(rawCorrect) && rawCorrect >= 0 && rawCorrect < options.length ? rawCorrect : 0;

    const explicationParts = [
      q.explanationFrench?.trim(),
      q.explanationDarija?.trim() ? `بالدارجة : ${q.explanationDarija.trim()}` : '',
    ].filter(Boolean);

    return {
      q: q.prompt.trim(),
      options,
      correct: safeCorrect,
      difficulty: fallbackDifficulty,
      explication: explicationParts.join('\n\n'),
    };
  });
}

export async function saveGeneratedCahierQcm(params: {
  roomId: string;
  user: User;
  lesson: LessonDocument;
  title: string;
  format: QcmFormat;
  difficulty: QcmDifficulty;
  questions: QcmQuestion[];
}): Promise<QcmDocument> {
  const { roomId, user, lesson, title, format, difficulty, questions } = params;
  const trimmedQuestions = questions.slice(0, MAX_AI_QCM_COUNT);
  if (trimmedQuestions.length === 0) {
    throw new Error('Aucune question valide à enregistrer.');
  }

  const qcmId = `qcm_${Date.now()}`;
  const creatorName = (user.displayName || 'Étudiant').trim().slice(0, 120) || 'Étudiant';
  const safeTitle = (title || `QCM — ${lesson.title}`).trim().slice(0, 200);
  const safeLessonTitle = (lesson.title || 'Cours').trim().slice(0, 200);

  const docPayload = {
    roomId,
    lessonId: lesson.id,
    lessonTitle: safeLessonTitle,
    createdBy: user.uid,
    creatorName,
    title: safeTitle,
    count: trimmedQuestions.length,
    format,
    difficulty,
    questions: trimmedQuestions,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  try {
    await commitOfflineSafe(setDoc(doc(db, 'rooms', roomId, 'qcms', qcmId), docPayload));
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `rooms/${roomId}/qcms/${qcmId}`);
  }

  return {
    id: qcmId,
    roomId,
    lessonId: lesson.id,
    lessonTitle: safeLessonTitle,
    createdBy: user.uid,
    creatorName,
    title: safeTitle,
    count: trimmedQuestions.length,
    format,
    difficulty,
    questions: trimmedQuestions,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}
