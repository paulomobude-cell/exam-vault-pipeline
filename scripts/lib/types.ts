export type ExamBody =
  | "JAMB"
  | "WAEC"
  | "NECO"
  | "POST_UTME"
  | "BECE"
  | "JUPEB"
  | "IJMB"
  | "NABTEB"
  | "NCEE"
  | "NEET"
  | "JEE"
  | "MMLU"
  | "GMAT_GRE"
  | "RACE"
  | "USMLE"
  | "SCIENCEQA"
  | "SCIQ"
  | "ARC"
  | "SAT"
  | "LSAT"
  | "OLYMPIAD"
  | "AP"
  | "A_LEVEL";

export type HarvesterSource =
  | "public-classroom"
  | "github-datasets"
  | "huggingface-datasets"
  | "global-exams"
  | "smartest-ng"
  | "acadmate-ng"
  | "ng-qbanks"
  | "kuulchat-wassce"
  | "ghlearner-wassce"
  | "schoolngr"
  | "wp-portals"
  | "myschoolgist"
  | "passnownow"
  | "assure"
  | "inbox";

export interface RawHarvestedQuestion {
  sourceId: string;
  sourceUrl?: string;
  examBody: ExamBody;
  examVariant?: string;
  institutionCode?: string;
  facultyCode?: string;
  examYear: number;
  questionNumber: number;
  subjectCode: string;
  paperType: "OBJ" | "THEORY" | "PRACTICAL";
  passageText?: string | null;
  sectionInstruction?: string | null;
  stemMd: string;
  options: Array<{ key: string; textMd: string }>;
  answerKey: string | null;
  explanationMd: string | null;
  topicSlug?: string | null;
  imageUrls?: string[];
  imageBuffers?: Array<{ bytes: Uint8Array; sourceUrl: string }>;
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
  cursorKey: string;
  source: HarvesterSource;
  subjectCode: string;
  examBody: string;
  nextPage: number;
  totalHarvested: number;
  status: "active" | "completed" | "blocked" | "asn_quarantined";
  consecutiveBlocks?: number;
  nextRetryAfter?: string | null;
  gapStrikes?: number;
  zeroYieldPages?: number;
  lastError?: string;
  updatedAt: string;
}

export interface RunHistoryEntry {
  runId: string;
  source: string;
  itemsFetched: number;
  newCanonical: number;
  clonesLinked: number;
  keyConflicts: number;
  status: "completed" | "continuing" | "standby_cooldown" | "failed";
  errorMessage?: string;
  timestamp: string;
}

export interface PublicTelemetry {
  updatedAt: string;
  lastRunStatus: "healthy" | "continuing" | "standby_cooldown" | "degraded" | "idle";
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
