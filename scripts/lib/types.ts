export type ExamBody = "JAMB" | "WAEC" | "NECO" | "POST_UTME";

export interface BookManifest {
  bookId: string;
  pdfPath: string;
  sourceRef: string; // e.g. 'inbox/JAMB__PHY__MAIN__1978-2026.pdf' or 'release:raw-scans/...' or URL
  subjectCode: string;
  defaultExamBody: ExamBody;
  defaultVariant: string;
  institutionCode?: string;
  facultyCode?: string;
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
  repoPath: string; // e.g. 'vault/assets/PHY/jamb-2014-q8-0-a1b2.webp'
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
  printedAnswer: string | null;
  explanationMd: string;
  syllabusTopicSlug: string;
  difficulty: number;
  keyStatus: "verified" | "conflict_quarantined" | "unverified";
  sourceKind: "historical" | "reconstructed_cbt" | "synthetic";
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
}

export interface BookletLedgerEntry {
  bookId: string;
  sourceRef: string;
  examBody: ExamBody;
  subjectCode: string;
  variant: string;
  institutionCode: string;
  facultyCode: string;
  pagesExtracted: number;
  pagesAudited: number;
  totalPages: number;
  status: "extracting" | "completed" | "failed";
  updatedAt: string;
}

export interface RunHistoryEntry {
  runId: string;
  bookId: string;
  pagesProcessed: number;
  newCanonical: number;
  clonesLinked: number;
  quarantined: number;
  status: "completed" | "continuing" | "failed";
  errorMessage?: string;
  timestamp: string;
}

export interface ExtractionResult {
  bookId: string;
  totalPages: number;
  processedThroughPage: number;
  completed: boolean;
  newlyExtractedPages: number;
}

export interface PublicTelemetry {
  updatedAt: string;
  lastRunStatus: "healthy" | "continuing" | "degraded" | "idle";
  lastBookId: string | null;
  totals: {
    canonicalQuestions: number;
    verifiedQuestions: number;
    quarantinedConflicts: number;
    unverifiedQuestions: number;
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
    verified: number;
    quarantined: number;
    appearances: number;
  }>;
  booklets: BookletLedgerEntry[];
  recentRuns: RunHistoryEntry[];
}
