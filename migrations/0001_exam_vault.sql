-- migrations/0001_exam_vault.sql
-- Portable SQLite / Postgres / D1 schema matching vault/sql-batches/*.sql

CREATE TABLE IF NOT EXISTS passages (
  id TEXT PRIMARY KEY,
  subject_code TEXT NOT NULL,
  passage_type TEXT NOT NULL,          -- 'comprehension' | 'cloze' | 'poem' | 'data_table'
  title TEXT,
  body_md TEXT NOT NULL,
  content_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS canonical_questions (
  id TEXT PRIMARY KEY,
  subject_code TEXT NOT NULL,
  paper_type TEXT NOT NULL,            -- 'OBJ' | 'THEORY' | 'PRACTICAL'
  passage_id TEXT REFERENCES passages(id),
  section_instruction TEXT,
  stem_md TEXT NOT NULL,
  options_json TEXT,
  verified_answer TEXT,
  explanation_md TEXT,
  syllabus_topic_slug TEXT,
  difficulty INTEGER DEFAULT 2,
  key_status TEXT NOT NULL DEFAULT 'unverified', -- 'unverified' | 'verified' | 'conflict_quarantined'
  source_kind TEXT NOT NULL DEFAULT 'historical',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS question_assets (
  id TEXT PRIMARY KEY,
  canonical_question_id TEXT NOT NULL REFERENCES canonical_questions(id) ON DELETE CASCADE,
  placement TEXT NOT NULL DEFAULT 'stem',
  repo_path TEXT NOT NULL,             -- e.g., 'vault/assets/PHY/jamb-2014-q8-0.webp'
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  alt_text TEXT
);

CREATE TABLE IF NOT EXISTS question_appearances (
  id TEXT PRIMARY KEY,
  canonical_question_id TEXT NOT NULL REFERENCES canonical_questions(id) ON DELETE CASCADE,
  exam_body TEXT NOT NULL,             -- 'JAMB' | 'WAEC' | 'NECO' | 'POST_UTME'
  exam_variant TEXT NOT NULL DEFAULT 'MAIN',
  institution_code TEXT NOT NULL DEFAULT '',
  faculty_code TEXT NOT NULL DEFAULT '',
  exam_year INTEGER NOT NULL,
  question_number INTEGER NOT NULL,
  printed_answer TEXT,
  UNIQUE(exam_body, exam_variant, institution_code, faculty_code, exam_year, question_number)
);

CREATE INDEX IF NOT EXISTS idx_q_subject_topic ON canonical_questions(subject_code, syllabus_topic_slug);
CREATE INDEX IF NOT EXISTS idx_q_status ON canonical_questions(key_status);
CREATE INDEX IF NOT EXISTS idx_app_lookup ON question_appearances(exam_body, institution_code, exam_year);
