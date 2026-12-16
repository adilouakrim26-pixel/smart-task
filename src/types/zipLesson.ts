export type ZipQuestionDifficulty = 'facile' | 'moyen' | 'difficile';

export interface ZipQuestion {
  q: string;
  options: string[];
  correct: number;
  difficulty: ZipQuestionDifficulty;
  explication: string;
}

export interface ZipManifest {
  id: string;
  titre: string;
  matiere: string;
  module?: string;
  lessonFile: string;
  schemas: string[];
  questionsFile: string;
}

export interface ZipSchemaItem {
  path: string;
  name: string;
  svgContent: string;
}

export interface StoredZipLesson {
  id: string;
  storageKey?: string;
  roomId?: string;
  titre: string;
  matiere: string;
  module?: string;
  moduleId?: string;
  lessonFileName: string;
  pdfData: ArrayBuffer;
  pdfByteLength?: number;
  pdfChunkCount?: number;
  pdfSha256?: string;
  schemas: ZipSchemaItem[];
  questions: ZipQuestion[];
  fileSizeBytes: number;
  importedAt: number;
  updatedAt: number;
  syncedAt?: number;
  syncPending?: boolean;
  isDownloadingPdf?: boolean;
  createdBy?: string;
  creatorName?: string;
}
