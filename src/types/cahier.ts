import type { ModuleColorKey } from '../constants/defaultModules';

export type InkColor = 'red' | 'green' | 'black' | 'purple' | 'blue';

export interface FrenchRun {
  text: string;
  color: InkColor;
}

export interface FrenchBlock {
  runs: FrenchRun[];
}

export interface DarijaLine {
  text: string;
  color: InkColor;
  runs?: FrenchRun[];
}

export interface SectionFigure {
  id: string;
  /** Compact JPEG data URL (data:image/jpeg;base64,...) sized safely for Firestore */
  dataUrl: string;
  /** Short pedagogical caption (French / Darija) */
  caption: string;
  /** Origin of the diagram */
  source: 'pptx' | 'pdf' | 'upload' | 'web';
  /** 1-based source slide or page number when extracted automatically */
  sourcePage?: number;
}

export interface SmartDiagramSpec {
  title: string;
  subtitle?: string;
  layout: 'steps' | 'cycle' | 'hierarchy' | 'compare';
  nodes: Array<{
    label: string;
    detail?: string;
  }>;
}

export interface SectionRetryMeta {
  failed: boolean;
  jobId: string;
  chunkIndex: number;
  startUnit?: number;
  endUnit?: number;
  errorReason?: string;
}

export interface CahierSection {
  id: string;
  kind: 'introduction' | 'section' | 'conclusion';
  emoji?: string;
  frenchTitle: string;
  frenchBlocks: FrenchBlock[];
  darijaTitle: string;
  darijaLines?: DarijaLine[];
  darijaParagraphs: string[];
  figures?: SectionFigure[];
  retryMeta?: SectionRetryMeta;
}

export interface ReviewAudit {
  pass1Completeness: string;
  pass2FrenchAndColors: string;
  pass3DarijaAndNumerals: string;
  addedMissingItemsCount: number;
}

export type MindMapColor =
  | 'red'
  | 'green'
  | 'blue'
  | 'purple'
  | 'amber'
  | 'teal'
  | 'emerald'
  | 'rose';

export interface MindMapChildNode {
  id: string;
  label: string;
  darija?: string;
  detail?: string;
  isKeyPoint?: boolean;
}

export interface MindMapBranch {
  id: string;
  title: string;
  darija: string;
  emoji: string;
  color: MindMapColor;
  summary?: string;
  children: MindMapChildNode[];
}

export interface MindMapData {
  centerLabel: string;
  centerDarija: string;
  branches: MindMapBranch[];
  generatedAt: string;
}

export type PodcastSpeaker = 'Adil' | 'Khadija' | 'Karim' | 'Salma';

export interface PodcastTurn {
  id: string;
  speaker: PodcastSpeaker;
  sectionTitle?: string;
  /** Readable bilingual transcript shown in the UI */
  displayText: string;
  /** Pronunciation-optimized bilingual script sent to TTS */
  spokenText: string;
}

export interface PodcastAudit {
  completenessNote: string;
  pronunciationNote: string;
  coveredSections: number;
  totalSections: number;
  missingItemsAdded: number;
}

export interface PodcastData {
  id: string;
  title: string;
  titleDarija: string;
  summary: string;
  turns: PodcastTurn[];
  audit?: PodcastAudit;
  generatedAt: string;
}

export interface CahierData {
  lessonTitle: string;
  subject: string;
  footerMotto?: string;
  sections: CahierSection[];
  reviewAudit: ReviewAudit;
  mindMap?: MindMapData;
  podcast?: PodcastData;
}

export interface SourceStats {
  pagesOrSlides: number;
  extractedImages: number;
  reviewPasses: number;
}

export interface ModuleItem {
  id: string;
  name: string;
  color: ModuleColorKey;
  order: number;
  createdBy: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface LessonDocument {
  id: string;
  roomId: string;
  moduleId?: string;
  createdBy: string;
  creatorName: string;
  title: string;
  subject: string;
  fileName: string;
  fileType: 'pdf' | 'pptx';
  sourceStats: SourceStats;
  cahierData: CahierData;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type QcmFormat =
  | 'single_choice'
  | 'multiple_choice'
  | 'true_false'
  | 'clinical_case'
  | 'mixed';

export type QcmDifficulty = 'facile' | 'moyen' | 'difficile';

export interface QcmQuestion {
  id: string;
  type: 'single_choice' | 'multiple_choice' | 'true_false' | 'clinical_case';
  prompt: string;
  options: string[];
  correctIndices: number[];
  explanationFrench: string;
  explanationDarija: string;
  sectionRef: string;
}

export interface QcmDocument {
  id: string;
  roomId: string;
  lessonId: string;
  lessonTitle: string;
  createdBy: string;
  creatorName: string;
  title: string;
  count: number;
  format: QcmFormat;
  difficulty: QcmDifficulty;
  questions: QcmQuestion[];
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface QcmAttemptDocument {
  id: string;
  roomId: string;
  qcmId: string;
  userId: string;
  displayName: string;
  answers: Record<string, number[]>;
  currentIndex: number;
  score: number;
  totalQuestions: number;
  submitted: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StudyRoom {
  id: string;
  code: string;
  name: string;
  ownerId: string;
  memberUids: string[];
  customRules: string;
  activeLessonId: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface RoomMember {
  id: string;
  uid: string;
  displayName: string;
  role: 'owner' | 'partner';
  joinedAt?: unknown;
  updatedAt?: unknown;
}

export interface UserProfileDoc {
  id: string;
  uid: string;
  displayName: string;
  email: string;
  activeRoomId: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface AppSettings {
  announcement: string;
  maintenanceMode: boolean;
  maintenanceMessage: string;
  allowNewRooms: boolean;
  allowUploads: boolean;
  updatedBy: string;
  updatedAt?: unknown;
}
