export type ExamBody = "JAMB" | "WAEC" | "NECO" | "POST_UTME";

export type HarvesterSource =
  | "public-classroom"
  | "github-datasets"
  | "nigerian-scholars"
  | "passnownow"
  | "assure"
  | "inbox";

export interface RawHarvestedQuestion {
  sourceId: string;               // e.g. 'myschool:CHM:44504', 'nigerianscholars:ECO:247704', 'gh:VicThagOd/Campus-Guide:...'
  sourceUrl?: string;
  examBody: ExamBody;
  examVariant?: string;           // 'MAIN' | 'MAY_JUNE' | 'NOV_DEC_GCE' | 'INTERNAL'
  institutionCode?: string;       // e.g. 'UNILAG', 'UI', 'OAU' for POST_UTME
  facultyCode?: string;
  examYear: number;               // 0 if unspecified by source
  questionNumber: number;
  subjectCode: string;            // Normalized: 'ENG', 'MTH', 'PHY', 'CHM', 'BIO', 'ECO', 'GOV', etc.
  paperType: "OBJ" | "THEORY" | "PRACTICAL";
  passageText?: string | null;
  sectionInstruction?: string | null;
  stemMd: string;
  options: Array<{ key: string; textMd: string }>;
  answerKey: string | null;       // Published answer directly from source ('A'..'E' or theory scheme)
  explanationMd: string | null;   // Published explanation directly from source (no AI generation)
  topicSlug?: string | null;
  imageUrls?: string[];           // Direct diagram URLs attached to question/options/explanation
}

export interface PassageRecord {
  id: string;
  subjectCode: string;
  passageType: "comprehension" | "cloze" | "poem" | "data_table";
  title: string | null;
  bodyMd: string;
  contentHash: string;
  createdAt: string;
}

export interface AssetRecord {
  id: string;
  canonicalQuestionId: string;
  placement: string;
  repoPath: string;
  sourceUrl: string;
  width: number;
  height: number;
  altText: string;
}

export interface CanonicalQuestionRecord {
  id: string;
  subjectCode: string;
  paperType: "OBJ" | "THEORY" | "PRACTICAL";
  passageId: string | null;
  sectionInstruction: string | null;
  stemMd: string;
  options: Array<{ key: string; textMd: string }>;
  verifiedAnswer: string;
  explanationMd: string;
  syllabusTopicSlug: string;
  difficulty: number;
  keyStatus: "verified" | "conflict_quarantined" | "unverified";
  sourceKind: "historical";
  assets: AssetRecord[];
  createdAt: string;
}

export interface AppearanceRecord {
  id: string;
  canonicalQuestionId: string;
  subjectCode: string;
  examBody: ExamBody;
  examVariant: string;
  institutionCode: string;
  facultyCode: string;
  examYear: number;
  questionNumber: number;
  printedAnswer: string | null;
  sourceId: string;
}

export interface CrawlCursorEntry {
  cursorKey: string;              // e.g. 'nigerianscholars:PHY', 'passnownow:wp-api:posts', 'gh:VicThagOd/Campus-Guide'
  source: HarvesterSource;
  subjectCode: string;
  examBody: string;
  nextPage: number;
  totalHarvested: number;
  status: "active" | "completed" | "blocked";
  updatedAt: string;
}

export interface RunHistoryEntry {
  runId: string;
  source: string;
  itemsFetched: number;
  newCanonical: number;
  clonesLinked: number;
  keyConflicts: number;
  status: "completed" | "continuing" | "failed";
  errorMessage?: string;
  timestamp: string;
}

export interface PublicTelemetry {
  updatedAt: string;
  lastRunStatus: "healthy" | "continuing" | "degraded" | "idle";
  lastSource: string | null;
  totals: {
    canonicalQuestions: number;
    withAnswerKey: number;
    keyConflicts: number;
    missingKey: number;
    totalAppearances: number;
    deduplicatedClonesSaved: number;
    passages: number;
    diagramAssets: number;
    sqlBatchFiles: number;
  };
  byExamBody: Record<string, number>;
  bySubject: Array<{
    subjectCode: string;
    canonical: number;
    withAnswerKey: number;
    keyConflicts: number;
    appearances: number;
  }>;
  cursors: CrawlCursorEntry[];
  recentRuns: RunHistoryEntry[];
}
