import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { ExamBody, RawHarvestedQuestion } from "../lib/types.js";
import { normalizeSubjectCode } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

const OPTION_LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];

interface ParquetFileEntry {
  dataset: string;
  config: string;
  split: string;
  url: string;
  filename: string;
  size: number;
}

interface GlobalExamDatasetSpec {
  slug: string;
  dataset: string;
  configs: string[];
  splits?: string[];
  examBody: ExamBody;
  examVariant: string;
  binaryImageColumn?: string;
  mapper: (row: Record<string, any>, rowIndex: number, split: string) => RawHarvestedQuestion | null;
}

function cleanText(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function inferScienceSubject(text: string): string {
  const s = text.toLowerCase();
  if (
    /\b(?:velocity|acceleration|momentum|newton|voltage|resistor|circuit|magnetic|wavelength|frequency|photon|refraction|lens|pendulum|kinetic energy|potential energy|gravity|ohm|watt|joule|force|torque|friction|thermodynamics)\b/.test(
      s
    )
  ) {
    return "PHY";
  }
  if (
    /\b(?:molecule|atom|electron|proton|isotope|covalent|ionic|molar|ph\b|acid|alkali|catalyst|oxidation|reduction|periodic table|hydrocarbon|alkane|alkene|polymer|titration|enthalpy|solution|compound|element|valence|chemical reaction)\b/.test(
      s
    )
  ) {
    return "CHM";
  }
  if (
    /\b(?:cell|mitosis|meiosis|dna|rna|enzyme|photosynthesis|respiration|organism|species|ecosystem|chromosome|gene|allele|bacteria|virus|fungus|mammal|plant|neuron|hormone|organ|blood|heart|kidney|liver|tissue|anatomy|physiology)\b/.test(
      s
    )
  ) {
    return "BIO";
  }
  return "ISC";
}

function mapMmluSubject(rawSubject: string): string {
  const s = rawSubject.toLowerCase().trim();
  if (/math|algebra|calculus|geometry|statistics|trigonometry|econometrics/.test(s)) {
    return /college|abstract/.test(s) ? "FUR_MTH" : "MTH";
  }
  if (/physics|astronomy|electrical_engineering/.test(s)) return "PHY";
  if (/chemistry/.test(s)) return "CHM";
  if (/biology|anatomy|genetics|medicine|clinical|virology|nutrition/.test(s)) return "BIO";
  if (/economics|macroeconomics|microeconomics/.test(s)) return "ECO";
  if (/government|politics|law|jurisprudence|public_relations|security_studies/.test(s)) return "GOV";
  if (/history|prehistory/.test(s)) return "HIS";
  if (/geography/.test(s)) return "GEO";
  if (/computer|machine_learning|security/.test(s)) return "CSC";
  if (/accounting/.test(s)) return "ACC";
  if (/marketing|management|business/.test(s)) return "COM";
  if (/religions/.test(s)) return "CRS";
  if (/philosophy|logic|moral|ethics|sociology|psychology|human_aging|sexuality/.test(s)) return "SOC";
  if (/english|literature|reading/.test(s)) return "ENG";
  return normalizeSubjectCode(s) || "ISC";
}

function mapMedMcqaSubject(rawSubject: string): string {
  const s = rawSubject.toLowerCase().trim();
  if (/biochem|pharmacol/.test(s)) return "CHM";
  if (/social|preventive|forensic|psychiat/.test(s)) return "PHE";
  return "BIO";
}

function mapScienceQaSubject(rawSubject: string, rawCategory: string, stem: string): string {
  const sub = `${rawSubject} ${rawCategory}`.toLowerCase();
  if (/language|writing|grammar|reading|vocabulary|figurative/.test(sub)) return "ENG";
  if (/geography|map|earth|weather|climate|economics/.test(sub)) {
    if (/economics|trade|supply|demand/.test(sub)) return "ECO";
    return "GEO";
  }
  if (/history|civics|government/.test(sub)) return /civics|government/.test(sub) ? "GOV" : "HIS";
  if (/physics|force|energy|motion|electricity|magnet|light|sound/.test(sub)) return "PHY";
  if (/chemistry|matter|atom|molecule|mixtures/.test(sub)) return "CHM";
  if (/biology|animal|plant|cell|genetics|ecosystem|anatomy/.test(sub)) return "BIO";
  return inferScienceSubject(stem);
}

function buildOptionsFromArray(arr: unknown[], maxCount = 10): Array<{ key: string; textMd: string }> {
  const out: Array<{ key: string; textMd: string }> = [];
  for (let i = 0; i < Math.min(arr.length, maxCount, OPTION_LETTERS.length); i++) {
    const t = cleanText(arr[i]).replace(/^\(?[A-J]\)[.\s]*/i, "").trim();
    if (t) out.push({ key: OPTION_LETTERS[i], textMd: t });
  }
  return out;
}

function parseAnswerIndex(raw: unknown, maxLen: number): string | null {
  if (typeof raw === "number" || typeof raw === "bigint") {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0 && n < maxLen && n < OPTION_LETTERS.length) {
      return OPTION_LETTERS[n];
    }
    return null;
  }
  const s = String(raw ?? "").trim().toUpperCase();
  if (/^[A-J]$/.test(s)) return s;
  if (/^\d+$/.test(s)) {
    const n = Number.parseInt(s, 10);
    if (n >= 0 && n < maxLen && n < OPTION_LETTERS.length) return OPTION_LETTERS[n];
    if (n >= 1 && n <= maxLen && n - 1 < OPTION_LETTERS.length) return OPTION_LETTERS[n - 1];
  }
  return null;
}

function deterministicShuffle<T>(arr: T[], seed: string): T[] {
  const copy = [...arr];
  const hash = crypto.createHash("sha256").update(seed).digest();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = hash[i % hash.length] % (i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

function parseNeetJeeInlineBlock(rawText: string): {
  stem: string;
  options: Array<{ key: string; textMd: string }>;
} | null {
  const text = cleanText(rawText);
  if (text.length < 15) return null;

  // Match lines or inline segments starting with A. / B. / C. / D. (or (A) / A))
  const mA = text.match(/(?:^|\n)\s*\(?A\s*[.)]\s+/);
  if (!mA || mA.index === undefined) return null;

  const stem = text.slice(0, mA.index).trim();
  if (stem.length < 8) return null;

  const optBlock = text.slice(mA.index);
  const matches = [...optBlock.matchAll(/(?:^|\n)\s*\(?([A-E])\s*[.)]\s+/g)];
  if (matches.length < 2) return null;

  const options: Array<{ key: string; textMd: string }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < matches.length; i++) {
    const key = matches[i][1].toUpperCase();
    if (seen.has(key)) continue;
    const start = (matches[i].index ?? 0) + matches[i][0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? optBlock.length) : optBlock.length;
    const val = optBlock.slice(start, end).trim();
    if (val) {
      seen.add(key);
      options.push({ key, textMd: val });
    }
  }
  if (options.length < 2) return null;
  return { stem, options };
}

function parsePythonStringList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((v) => String(v ?? ""));
  if (typeof raw !== "string") return [];
  const s = raw.trim();
  if (!s) return [];
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) return parsed.map((v) => String(v ?? ""));
  } catch {
    // not JSON; fall through to Python literal parser
  }
  const inner = s.replace(/^\s*\[/, "").replace(/\]\s*$/, "");
  const out: string[] = [];
  const re = /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(inner)) !== null) {
    const rawVal = m[1] ?? m[2] ?? "";
    const unescaped = rawVal
      .replace(/\\u([0-9a-fA-F]{4})/g, (_all, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/\\(['"\\nrt])/g, (_all, ch: string) =>
        ch === "n" ? "\n" : ch === "t" ? "\t" : ch === "r" ? "\r" : ch
      );
    out.push(unescaped);
  }
  if (out.length > 0) return out;
  return inner
    .split(",")
    .map((x) => x.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

function parseFlexibleAnswerKey(raw: unknown, maxLen: number): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  const single = s.match(/^([A-Ja-j])[.).:]?$/);
  if (single) return single[1].toUpperCase();
  return parseAnswerIndex(raw, maxLen);
}

function configFromSplitTag(split: string): string {
  return String(split ?? "")
    .split(":")[0]
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_");
}

function mapGlobalMmluRow(
  row: Record<string, any>,
  idx: number,
  split: string
): RawHarvestedQuestion | null {
  const stem = cleanText(row.question);
  const options = [
    { key: "A", textMd: cleanText(row.option_a) },
    { key: "B", textMd: cleanText(row.option_b) },
    { key: "C", textMd: cleanText(row.option_c) },
    { key: "D", textMd: cleanText(row.option_d) },
  ].filter((o) => o.textMd.length > 0);
  if (stem.length < 8 || options.length < 2) return null;
  const config = configFromSplitTag(split) || "xx";
  return {
    sourceId: `global:gmmlu:${split}:${row.sample_id ?? idx}`,
    sourceUrl: "https://huggingface.co/datasets/CohereLabs/Global-MMLU",
    examBody: "MMLU",
    examVariant: `GLOBAL_MMLU_${config.toUpperCase()}`,
    examYear: 0,
    questionNumber: idx + 1,
    subjectCode: mapMmluSubject(String(row.subject ?? row.subject_category ?? "")),
    paperType: "OBJ",
    stemMd: stem,
    options,
    answerKey: parseFlexibleAnswerKey(row.answer, options.length),
    explanationMd: null,
  };
}

function mapMmmluRow(
  row: Record<string, any>,
  idx: number,
  split: string
): RawHarvestedQuestion | null {
  const stem = cleanText(row.Question ?? row.question);
  const options = [
    { key: "A", textMd: cleanText(row.A ?? row.a) },
    { key: "B", textMd: cleanText(row.B ?? row.b) },
    { key: "C", textMd: cleanText(row.C ?? row.c) },
    { key: "D", textMd: cleanText(row.D ?? row.d) },
  ].filter((o) => o.textMd.length > 0);
  if (stem.length < 8 || options.length < 2) return null;
  const config = configFromSplitTag(split) || "xx";
  return {
    sourceId: `global:mmmlu:${split}:${row["Unnamed: 0"] ?? row.id ?? idx}`,
    sourceUrl: "https://huggingface.co/datasets/openai/MMMLU",
    examBody: "MMLU",
    examVariant: `MMMLU_${config.toUpperCase()}`,
    examYear: 0,
    questionNumber: idx + 1,
    subjectCode: mapMmluSubject(String(row.Subject ?? row.subject ?? "")),
    paperType: "OBJ",
    stemMd: stem,
    options,
    answerKey: parseFlexibleAnswerKey(row.Answer ?? row.answer, options.length),
    explanationMd: null,
  };
}

function mapAfriMmluRow(
  row: Record<string, any>,
  idx: number,
  split: string
): RawHarvestedQuestion | null {
  const stem = cleanText(row.question);
  const choices = parsePythonStringList(row.choices ?? row.options);
  const options = buildOptionsFromArray(choices, 5);
  if (stem.length < 8 || options.length < 2) return null;
  const config = configFromSplitTag(split) || "xx";
  return {
    sourceId: `global:afrimmlu:${split}:${idx}`,
    sourceUrl: "https://huggingface.co/datasets/masakhane/afrimmlu",
    examBody: "MMLU",
    examVariant: `AFRIMMLU_${config.toUpperCase()}`,
    examYear: 0,
    questionNumber: idx + 1,
    subjectCode: mapMmluSubject(String(row.subject ?? "")),
    paperType: "OBJ",
    stemMd: stem,
    options,
    answerKey: parseFlexibleAnswerKey(row.answer, options.length),
    explanationMd: null,
  };
}

export const GLOBAL_EXAM_DATASETS: GlobalExamDatasetSpec[] = [
  // Wave 6 Lane 1 — Nigerian/African-language HuggingFace corpora first.
  {
    slug: "global-mmlu-nigeria",
    dataset: "CohereLabs/Global-MMLU",
    configs: ["ha", "ig", "yo"],
    splits: ["test"],
    examBody: "MMLU",
    examVariant: "GLOBAL_MMLU_NG",
    mapper: mapGlobalMmluRow,
  },
  {
    slug: "mmmlu-nigeria",
    dataset: "openai/MMMLU",
    configs: ["YO_NG", "SW_KE"],
    splits: ["test"],
    examBody: "MMLU",
    examVariant: "MMMLU_NG",
    mapper: mapMmmluRow,
  },
  {
    slug: "afrimmlu-nigeria",
    dataset: "masakhane/afrimmlu",
    configs: ["hau", "ibo", "yor"],
    splits: ["dev", "test", "validation"],
    examBody: "MMLU",
    examVariant: "AFRIMMLU_NG",
    mapper: mapAfriMmluRow,
  },
  // Wave 6 Lane 2 — broader African-language queue so the pipeline never idles.
  {
    slug: "global-mmlu-africa",
    dataset: "CohereLabs/Global-MMLU",
    configs: ["sw", "am", "mg", "ny", "sn", "so"],
    splits: ["test"],
    examBody: "MMLU",
    examVariant: "GLOBAL_MMLU_AFRICA",
    mapper: mapGlobalMmluRow,
  },
  {
    slug: "afrimmlu-africa",
    dataset: "masakhane/afrimmlu",
    configs: ["swa", "amh", "ewe", "kin", "lin", "lug", "orm", "sna", "sot", "twi", "wol", "xho", "zul"],
    splits: ["dev", "test", "validation"],
    examBody: "MMLU",
    examVariant: "AFRIMMLU_AFRICA",
    mapper: mapAfriMmluRow,
  },
  {
    slug: "sciq",
    dataset: "allenai/sciq",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "SCIQ",
    examVariant: "SCIQ",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const correct = cleanText(row.correct_answer);
      const dists = [cleanText(row.distractor1), cleanText(row.distractor2), cleanText(row.distractor3)].filter(Boolean);
      if (stem.length < 8 || !correct || dists.length < 2) return null;
      const items = deterministicShuffle(
        [{ text: correct, isCorrect: true }, ...dists.map((t) => ({ text: t, isCorrect: false }))],
        `sciq:${split}:${idx}:${stem}`
      );
      const options = items.map((it, i) => ({ key: OPTION_LETTERS[i], textMd: it.text }));
      const ansIdx = items.findIndex((it) => it.isCorrect);
      const support = cleanText(row.support);
      return {
        sourceId: `global:sciq:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/allenai/sciq",
        examBody: "SCIQ",
        examVariant: "SCIQ",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: inferScienceSubject(`${stem} ${support}`),
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey: ansIdx >= 0 ? OPTION_LETTERS[ansIdx] : null,
        explanationMd: support.length >= 10 ? support : null,
      };
    },
  },
  {
    slug: "ai2-arc",
    dataset: "allenai/ai2_arc",
    configs: ["ARC-Challenge", "ARC-Easy"],
    splits: ["train", "validation", "test"],
    examBody: "ARC",
    examVariant: "AI2_ARC",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const texts: unknown[] = row.choices?.text ?? [];
      if (stem.length < 8 || texts.length < 2) return null;
      const options = buildOptionsFromArray(texts, 5);
      if (options.length < 2) return null;
      const labels: string[] = (row.choices?.label ?? []).map((x: unknown) => String(x).trim().toUpperCase());
      const rawAns = String(row.answerKey ?? "").trim().toUpperCase();
      const labelPos = labels.indexOf(rawAns);
      const answerKey =
        labelPos >= 0 && labelPos < options.length
          ? options[labelPos].key
          : parseAnswerIndex(rawAns, options.length);
      return {
        sourceId: `global:arc:${split}:${row.id ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/allenai/ai2_arc",
        examBody: "ARC",
        examVariant: "AI2_ARC",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: inferScienceSubject(stem),
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey,
        explanationMd: null,
      };
    },
  },
  {
    slug: "openbookqa",
    dataset: "allenai/openbookqa",
    configs: ["main"],
    splits: ["train", "validation", "test"],
    examBody: "ARC",
    examVariant: "OPENBOOKQA",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question_stem);
      const texts: unknown[] = row.choices?.text ?? [];
      if (stem.length < 8 || texts.length < 2) return null;
      const options = buildOptionsFromArray(texts, 5);
      if (options.length < 2) return null;
      return {
        sourceId: `global:obqa:${split}:${row.id ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/allenai/openbookqa",
        examBody: "ARC",
        examVariant: "OPENBOOKQA",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: inferScienceSubject(stem),
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.answerKey, options.length),
        explanationMd: null,
      };
    },
  },
  {
    slug: "qasc",
    dataset: "allenai/qasc",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "ARC",
    examVariant: "QASC",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const texts: unknown[] = row.choices?.text ?? [];
      if (stem.length < 8 || texts.length < 2) return null;
      const options = buildOptionsFromArray(texts, 8);
      if (options.length < 2) return null;
      const exp = cleanText(row.combinedfact || row.fact1);
      return {
        sourceId: `global:qasc:${split}:${row.id ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/allenai/qasc",
        examBody: "ARC",
        examVariant: "QASC",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: inferScienceSubject(`${stem} ${exp}`),
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.answerKey, options.length),
        explanationMd: exp.length >= 10 ? exp : null,
      };
    },
  },
  {
    slug: "agieval-sat-math",
    dataset: "hails/agieval-sat-math",
    configs: ["default"],
    splits: ["test"],
    examBody: "SAT",
    examVariant: "SAT_MATH",
    mapper: (row, idx) => mapAgievalRow(row, idx, "agieval-sat-math", "SAT", "SAT_MATH", "MTH"),
  },
  {
    slug: "agieval-sat-en",
    dataset: "hails/agieval-sat-en",
    configs: ["default"],
    splits: ["test"],
    examBody: "SAT",
    examVariant: "SAT_EN",
    mapper: (row, idx) => mapAgievalRow(row, idx, "agieval-sat-en", "SAT", "SAT_EN", "ENG"),
  },
  {
    slug: "agieval-lsat-lr",
    dataset: "hails/agieval-lsat-lr",
    configs: ["default"],
    splits: ["test"],
    examBody: "SAT",
    examVariant: "LSAT_LR",
    mapper: (row, idx) => mapAgievalRow(row, idx, "agieval-lsat-lr", "SAT", "LSAT_LR", "ENG"),
  },
  {
    slug: "agieval-lsat-rc",
    dataset: "hails/agieval-lsat-rc",
    configs: ["default"],
    splits: ["test"],
    examBody: "SAT",
    examVariant: "LSAT_RC",
    mapper: (row, idx) => mapAgievalRow(row, idx, "agieval-lsat-rc", "SAT", "LSAT_RC", "ENG"),
  },
  {
    slug: "agieval-lsat-ar",
    dataset: "hails/agieval-lsat-ar",
    configs: ["default"],
    splits: ["test"],
    examBody: "SAT",
    examVariant: "LSAT_AR",
    mapper: (row, idx) => mapAgievalRow(row, idx, "agieval-lsat-ar", "SAT", "LSAT_AR", "ENG"),
  },
  {
    slug: "agieval-gaokao-en",
    dataset: "hails/agieval-gaokao-english",
    configs: ["default"],
    splits: ["test"],
    examBody: "SAT",
    examVariant: "GAOKAO_EN",
    mapper: (row, idx) => mapAgievalRow(row, idx, "agieval-gaokao-en", "SAT", "GAOKAO_EN", "ENG"),
  },
  {
    slug: "mmlu-pro",
    dataset: "TIGER-Lab/MMLU-Pro",
    configs: ["default"],
    splits: ["test", "validation"],
    examBody: "MMLU",
    examVariant: "MMLU_PRO",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const optsRaw: unknown[] = Array.isArray(row.options) ? row.options : [];
      if (stem.length < 8 || optsRaw.length < 2) return null;
      const options = buildOptionsFromArray(optsRaw, 10);
      if (options.length < 2) return null;
      const answerKey =
        parseAnswerIndex(row.answer, options.length) ?? parseAnswerIndex(row.answer_index, options.length);
      return {
        sourceId: `global:mmlupro:${split}:${row.question_id ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/TIGER-Lab/MMLU-Pro",
        examBody: "MMLU",
        examVariant: "MMLU_PRO",
        examYear: 0,
        questionNumber: Number(row.question_id ?? idx + 1) || idx + 1,
        subjectCode: mapMmluSubject(String(row.category ?? "")),
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey,
        explanationMd: null,
      };
    },
  },
  {
    slug: "medqa-usmle",
    dataset: "GBaker/MedQA-USMLE-4-options",
    configs: ["default"],
    splits: ["train", "test"],
    examBody: "USMLE",
    examVariant: "USMLE",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const rawOpts = row.options;
      if (stem.length < 10 || !rawOpts || typeof rawOpts !== "object") return null;
      const options: Array<{ key: string; textMd: string }> = [];
      for (const k of ["A", "B", "C", "D", "E"]) {
        const v = cleanText(rawOpts[k]);
        if (v) options.push({ key: k, textMd: v });
      }
      if (options.length < 2) return null;
      return {
        sourceId: `global:usmle:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/GBaker/MedQA-USMLE-4-options",
        examBody: "USMLE",
        examVariant: "USMLE",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "BIO",
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.answer_idx, options.length),
        explanationMd: null,
      };
    },
  },
  {
    slug: "commonsense-qa",
    dataset: "tau/commonsense_qa",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "SAT",
    examVariant: "COMMONSENSE_QA",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const texts: unknown[] = row.choices?.text ?? [];
      if (stem.length < 8 || texts.length < 2) return null;
      const options = buildOptionsFromArray(texts, 5);
      if (options.length < 2) return null;
      return {
        sourceId: `global:csqa:${split}:${row.id ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/tau/commonsense_qa",
        examBody: "SAT",
        examVariant: "COMMONSENSE_QA",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "ENG",
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.answerKey, options.length),
        explanationMd: null,
      };
    },
  },
  {
    slug: "mmlu",
    dataset: "cais/mmlu",
    configs: ["all"],
    splits: ["test", "validation", "dev", "auxiliary_train"],
    examBody: "MMLU",
    examVariant: "MMLU",
    mapper: (row, idx, split) => {
      const inner = row.train && typeof row.train === "object" ? row.train : row;
      const stem = cleanText(inner.question);
      const choices: unknown[] = Array.isArray(inner.choices) ? inner.choices : [];
      if (stem.length < 8 || choices.length < 2) return null;
      const options = buildOptionsFromArray(choices, 5);
      if (options.length < 2) return null;
      return {
        sourceId: `global:mmlu:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/cais/mmlu",
        examBody: "MMLU",
        examVariant: "MMLU",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: mapMmluSubject(String(inner.subject ?? "")),
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(inner.answer, options.length),
        explanationMd: null,
      };
    },
  },
  {
    slug: "aqua-rat",
    dataset: "deepmind/aqua_rat",
    configs: ["raw"],
    splits: ["train", "validation", "test"],
    examBody: "GMAT_GRE",
    examVariant: "AQUA_RAT",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const rawOpts: unknown[] = Array.isArray(row.options) ? row.options : [];
      if (stem.length < 8 || rawOpts.length < 2) return null;
      const options = buildOptionsFromArray(rawOpts, 5);
      if (options.length < 2) return null;
      const rationale = cleanText(row.rationale);
      return {
        sourceId: `global:aquarat:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/deepmind/aqua_rat",
        examBody: "GMAT_GRE",
        examVariant: "AQUA_RAT",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "MTH",
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.correct, options.length),
        explanationMd: rationale.length >= 10 ? rationale : null,
      };
    },
  },
  {
    slug: "race",
    dataset: "ehovy/race",
    configs: ["all"],
    splits: ["train", "validation", "test"],
    examBody: "RACE",
    examVariant: "RACE",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const rawOpts: unknown[] = Array.isArray(row.options) ? row.options : [];
      if (stem.length < 8 || rawOpts.length < 2) return null;
      const options = buildOptionsFromArray(rawOpts, 4);
      if (options.length < 2) return null;
      const article = cleanText(row.article);
      return {
        sourceId: `global:race:${split}:${row.example_id ?? idx}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/ehovy/race",
        examBody: "RACE",
        examVariant: "RACE",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "ENG",
        paperType: "OBJ",
        passageText: article.length >= 40 ? article : null,
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.answer, options.length),
        explanationMd: null,
      };
    },
  },
  {
    slug: "neetjee",
    dataset: "BruthaCool/neetjee",
    configs: ["default"],
    splits: ["train"],
    examBody: "NEET",
    examVariant: "NEET_JEE",
    mapper: (row, idx, split) => {
      const parsed = parseNeetJeeInlineBlock(String(row.eng ?? ""));
      if (!parsed) return null;
      const rawSub = String(row.Subject ?? "").trim().toLowerCase();
      const subjectCode =
        rawSub.includes("phys")
          ? "PHY"
          : rawSub.includes("chem")
            ? "CHM"
            : rawSub.includes("bio")
              ? "BIO"
              : rawSub.includes("math")
                ? "MTH"
                : inferScienceSubject(parsed.stem);
      const examBody: ExamBody = subjectCode === "MTH" ? "JEE" : "NEET";
      return {
        sourceId: `global:neetjee:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/BruthaCool/neetjee",
        examBody,
        examVariant: "NEET_JEE",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode,
        paperType: "OBJ",
        stemMd: parsed.stem,
        options: parsed.options,
        answerKey: null,
        explanationMd: null,
      };
    },
  },
  {
    slug: "medmcqa",
    dataset: "openlifescienceai/medmcqa",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "NEET",
    examVariant: "MEDMCQA_NEET_PG",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      if (stem.length < 8) return null;
      const options: Array<{ key: string; textMd: string }> = [];
      const fields: Array<[string, unknown]> = [
        ["A", row.opa],
        ["B", row.opb],
        ["C", row.opc],
        ["D", row.opd],
      ];
      for (const [k, v] of fields) {
        const t = cleanText(v);
        if (t) options.push({ key: k, textMd: t });
      }
      if (options.length < 2) return null;
      const exp = cleanText(row.exp);
      return {
        sourceId: `global:medmcqa:${split}:${row.id ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/openlifescienceai/medmcqa",
        examBody: "NEET",
        examVariant: "MEDMCQA_NEET_PG",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: mapMedMcqaSubject(String(row.subject_name ?? "")),
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.cop, options.length),
        explanationMd: exp.length >= 10 ? exp : null,
      };
    },
  },
  {
    slug: "scienceqa",
    dataset: "derek-thomas/ScienceQA",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "SCIENCEQA",
    examVariant: "SCIENCEQA",
    mapper: (row, idx, split) => {
      const question = cleanText(row.question);
      const hint = cleanText(row.hint);
      const stem = hint && hint.length < 260 ? `${hint}\n\n${question}` : question;
      const choices: unknown[] = Array.isArray(row.choices) ? row.choices : [];
      if (stem.length < 8 || choices.length < 2) return null;
      const options = buildOptionsFromArray(choices, 5);
      if (options.length < 2) return null;
      const solution = cleanText(row.solution);
      const imgBytes = row.image?.bytes;
      const imageBuffers =
        imgBytes && imgBytes instanceof Uint8Array && imgBytes.length > 150
          ? [{ bytes: imgBytes, sourceUrl: `hf://derek-thomas/ScienceQA/${split}/${idx}` }]
          : undefined;
      return {
        sourceId: `global:scienceqa:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/derek-thomas/ScienceQA",
        examBody: "SCIENCEQA",
        examVariant: String(row.grade ?? "SCIENCEQA").toUpperCase(),
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: mapScienceQaSubject(String(row.subject ?? ""), String(row.category ?? ""), stem),
        paperType: "OBJ",
        passageText: hint.length >= 260 ? hint : null,
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.answer, options.length),
        explanationMd: solution.length >= 10 ? solution : null,
        imageBuffers,
      };
    },
  },
  // ===================== WAVE 5: PAST 1M → 1.3M+ AUTHENTIC EXAMS + SCIENCEQA DIAGRAM BACKFILL =====================
  {
    slug: "scienceqa-img-v2",
    dataset: "derek-thomas/ScienceQA",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "SCIENCEQA",
    examVariant: "SCIENCEQA",
    binaryImageColumn: "image",
    mapper: (row, idx, split) => {
      const imgBytes = extractRawBinaryBytes(row.image?.bytes ?? row.image);
      // Only emit rows that actually have an embedded diagram (backfills onto existing canonical ScienceQA Qs!)
      if (!imgBytes || imgBytes.length < 150) return null;
      const question = cleanText(row.question);
      const hint = cleanText(row.hint);
      const stem = hint && hint.length < 260 ? `${hint}\n\n${question}` : question;
      const choices: unknown[] = Array.isArray(row.choices) ? row.choices : [];
      if (stem.length < 8 || choices.length < 2) return null;
      const options = buildOptionsFromArray(choices, 5);
      if (options.length < 2) return null;
      const solution = cleanText(row.solution);
      return {
        sourceId: `global:scienceqa:imgv2:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/derek-thomas/ScienceQA",
        examBody: "SCIENCEQA",
        examVariant: String(row.grade ?? "SCIENCEQA").toUpperCase(),
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: mapScienceQaSubject(String(row.subject ?? ""), String(row.category ?? ""), stem),
        paperType: "OBJ",
        passageText: hint.length >= 260 ? hint : null,
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.answer, options.length),
        explanationMd: solution.length >= 10 ? solution : null,
        imageBuffers: [{ bytes: imgBytes, sourceUrl: `hf://derek-thomas/ScienceQA/${split}/${idx}` }],
      };
    },
  },
  {
    slug: "math-qa",
    dataset: "regisss/math_qa",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "GMAT_GRE",
    examVariant: "MATH_QA",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.Problem);
      if (stem.length < 8) return null;
      const options = parseMathQaOptionsString(String(row.options ?? ""));
      if (options.length < 2) return null;
      const rationale = cleanText(row.Rationale).replace(/^"+|"+$/g, "").trim();
      return {
        sourceId: `global:mathqa:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/regisss/math_qa",
        examBody: "GMAT_GRE",
        examVariant: "MATH_QA",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "MTH",
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.correct, options.length),
        explanationMd: rationale.length >= 10 ? rationale : null,
      };
    },
  },
  {
    slug: "cosmos-qa",
    dataset: "Samsoup/cosmos_qa",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "RACE",
    examVariant: "COSMOS_QA",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const context = cleanText(row.context);
      if (stem.length < 8) return null;
      const options = buildOptionsFromArray([row.answer0, row.answer1, row.answer2, row.answer3], 4);
      if (options.length < 2) return null;
      return {
        sourceId: `global:cosmosqa:${split}:${row.id ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/Samsoup/cosmos_qa",
        examBody: "RACE",
        examVariant: "COSMOS_QA",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "ENG",
        paperType: "OBJ",
        passageText: context.length >= 40 ? context : null,
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.label, options.length),
        explanationMd: null,
      };
    },
  },
  {
    slug: "logiqa2",
    dataset: "jeggers/logiqa2_formatted",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "LSAT",
    examVariant: "LOGIQA2",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const context = cleanText(row.text);
      const rawOpts: unknown[] = Array.isArray(row.options) ? row.options : [];
      if (stem.length < 8 || rawOpts.length < 2) return null;
      const options = buildOptionsFromArray(rawOpts, 4);
      if (options.length < 2) return null;
      return {
        sourceId: `global:logiqa2:${split}:${row.id ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/jeggers/logiqa2_formatted",
        examBody: "LSAT",
        examVariant: "LOGIQA2",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "ENG",
        paperType: "OBJ",
        passageText: context.length >= 40 ? context : null,
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.answer_char ?? row.answer, options.length),
        explanationMd: null,
      };
    },
  },
  {
    slug: "reclor",
    dataset: "tasksource/reclor",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "LSAT",
    examVariant: "RECLOR",
    mapper: (row, idx, split) => mapContextAnswersMcq(row, idx, split, "reclor", "LSAT", "RECLOR", "ENG"),
  },
  {
    slug: "lsat-ar",
    dataset: "tasksource/lsat-ar",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "LSAT",
    examVariant: "LSAT_AR",
    mapper: (row, idx, split) => mapContextAnswersMcq(row, idx, split, "lsat-ar", "LSAT", "LSAT_AR", "ENG"),
  },
  {
    slug: "lsat-lr",
    dataset: "tasksource/lsat-lr",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "LSAT",
    examVariant: "LSAT_LR",
    mapper: (row, idx, split) => mapContextAnswersMcq(row, idx, split, "lsat-lr", "LSAT", "LSAT_LR", "ENG"),
  },
  {
    slug: "lsat-rc",
    dataset: "tasksource/lsat-rc",
    configs: ["default"],
    splits: ["train", "validation", "test"],
    examBody: "LSAT",
    examVariant: "LSAT_RC",
    mapper: (row, idx, split) => mapContextAnswersMcq(row, idx, split, "lsat-rc", "LSAT", "LSAT_RC", "ENG"),
  },
  {
    slug: "wmdp",
    dataset: "cais/wmdp",
    configs: ["wmdp-bio", "wmdp-chem", "wmdp-cyber"],
    splits: ["test"],
    examBody: "MMLU",
    examVariant: "WMDP",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const choices: unknown[] = Array.isArray(row.choices) ? row.choices : [];
      if (stem.length < 8 || choices.length < 2) return null;
      const options = buildOptionsFromArray(choices, 4);
      if (options.length < 2) return null;
      const subjectCode = split.includes("wmdp-bio")
        ? "BIO"
        : split.includes("wmdp-chem")
          ? "CHM"
          : "CSC";
      return {
        sourceId: `global:wmdp:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/cais/wmdp",
        examBody: "MMLU",
        examVariant: "WMDP",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode,
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.answer, options.length),
        explanationMd: null,
      };
    },
  },
  {
    slug: "ap-exams",
    dataset: "zipu-w/AP-exam-questions",
    configs: ["default"],
    examBody: "AP",
    examVariant: "AP_EXAM",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question_text).replace(/^item\s+/i, "").trim();
      const rawOpts: unknown[] = Array.isArray(row.options) ? row.options : [];
      if (stem.length < 8 || rawOpts.length < 2) return null;
      if (rawOpts.some((o) => /\\includegraphics/i.test(String(o)))) return null;
      const options = rawOpts
        .slice(0, 5)
        .map((o, i) => ({
          key: OPTION_LETTERS[i],
          textMd: cleanText(o).replace(/^[A-E]\s*[:.)]\s*/i, "").trim(),
        }))
        .filter((o) => o.textMd.length > 0);
      if (options.length < 2) return null;
      const sub = String(row.subject ?? split).toLowerCase();
      const subjectCode = sub.includes("calc")
        ? "FUR_MTH"
        : sub.includes("phys")
          ? "PHY"
          : sub.includes("chem")
            ? "CHM"
            : sub.includes("bio")
              ? "BIO"
              : sub.includes("econ")
                ? "ECO"
                : sub.includes("comp")
                  ? "CSC"
                  : "SOC";
      const yrMatch = String(row.paper ?? "").match(/(20\d{2})/);
      return {
        sourceId: `global:ap:${split}:${row.paper ?? ""}:${row.question_index ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/zipu-w/AP-exam-questions",
        examBody: "AP",
        examVariant: "AP_EXAM",
        examYear: yrMatch ? Number.parseInt(yrMatch[1], 10) : 0,
        questionNumber: Number(row.question_index ?? idx + 1) || idx + 1,
        subjectCode,
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.answer, options.length),
        explanationMd: null,
      };
    },
  },
  {
    slug: "alevel-exams",
    dataset: "zipu-w/alevel-exam-questions",
    configs: ["default"],
    examBody: "A_LEVEL",
    examVariant: "CAMBRIDGE_A_LEVEL",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question_text).replace(/\\\\/g, "\n").trim();
      const rawOpts: unknown[] = Array.isArray(row.options) ? row.options : [];
      if (stem.length < 8 || rawOpts.length < 2) return null;
      if (rawOpts.some((o) => /\\includegraphics/i.test(String(o)))) return null;
      const options = rawOpts
        .slice(0, 5)
        .map((o, i) => ({
          key: OPTION_LETTERS[i],
          textMd: cleanText(o).replace(/^[A-E]\s*[:.)]\s*/i, "").trim(),
        }))
        .filter((o) => o.textMd.length > 0);
      if (options.length < 2) return null;
      const sub = String(row.subject ?? split).toLowerCase();
      const subjectCode = sub.includes("acc")
        ? "ACC"
        : sub.includes("chem")
          ? "CHM"
          : sub.includes("econ")
            ? "ECO"
            : sub.includes("phys")
              ? "PHY"
              : "MTH";
      return {
        sourceId: `global:alevel:${split}:${row.paper ?? ""}:${row.question_index ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/zipu-w/alevel-exam-questions",
        examBody: "A_LEVEL",
        examVariant: "CAMBRIDGE_A_LEVEL",
        examYear: 2025,
        questionNumber: Number(row.question_index ?? idx + 1) || idx + 1,
        subjectCode,
        paperType: "OBJ",
        stemMd: stem,
        options,
        answerKey: parseAnswerIndex(row.answer, options.length),
        explanationMd: null,
      };
    },
  },
  {
    slug: "jeebench",
    dataset: "daman1209arora/jeebench",
    configs: ["default"],
    splits: ["test"],
    examBody: "JEE",
    examVariant: "JEE_ADVANCED",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      if (stem.length < 10) return null;
      const sub = String(row.subject ?? "").toLowerCase();
      const subjectCode = sub.includes("phy") ? "PHY" : sub.includes("chem") ? "CHM" : "FUR_MTH";
      const yrMatch = String(row.description ?? "").match(/(20\d{2})/);
      const gold = cleanText(row.gold);
      return {
        sourceId: `global:jeebench:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/daman1209arora/jeebench",
        examBody: "JEE",
        examVariant: "JEE_ADVANCED",
        examYear: yrMatch ? Number.parseInt(yrMatch[1], 10) : 0,
        questionNumber: Number(row.index ?? idx + 1) || idx + 1,
        subjectCode,
        paperType: "THEORY",
        stemMd: stem,
        options: [],
        answerKey: gold || null,
        explanationMd: null,
      };
    },
  },
  {
    slug: "competition-math",
    dataset: "qwedsacf/competition_math",
    configs: ["default"],
    splits: ["train"],
    examBody: "OLYMPIAD",
    examVariant: "AMC_AIME_MATH",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.problem);
      if (stem.length < 10) return null;
      const sol = cleanText(row.solution);
      return {
        sourceId: `global:compmath:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/qwedsacf/competition_math",
        examBody: "OLYMPIAD",
        examVariant: "AMC_AIME_MATH",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "FUR_MTH",
        paperType: "THEORY",
        stemMd: stem,
        options: [],
        answerKey: null,
        explanationMd: sol.length >= 10 ? sol : null,
      };
    },
  },
  {
    slug: "gsm8k",
    dataset: "openai/gsm8k",
    configs: ["main"],
    splits: ["train", "test"],
    examBody: "SAT",
    examVariant: "GSM8K",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      if (stem.length < 10) return null;
      const sol = cleanText(row.answer);
      return {
        sourceId: `global:gsm8k:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/openai/gsm8k",
        examBody: "SAT",
        examVariant: "GSM8K",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "MTH",
        paperType: "THEORY",
        stemMd: stem,
        options: [],
        answerKey: null,
        explanationMd: sol.length >= 10 ? sol : null,
      };
    },
  },
  {
    slug: "olympiad-bench",
    dataset: "Hothan/OlympiadBench",
    configs: [
      "OE_MM_maths_en_COMP",
      "OE_MM_physics_en_COMP",
      "OE_TO_maths_en_COMP",
      "OE_TO_physics_en_COMP",
      "TP_MM_maths_en_COMP",
      "TP_MM_physics_en_COMP",
      "TP_TO_maths_en_COMP",
      "TP_TO_physics_en_COMP",
    ],
    splits: ["train"],
    examBody: "OLYMPIAD",
    examVariant: "OLYMPIAD_BENCH",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      if (stem.length < 12) return null;
      const subjectCode = split.includes("physics") ? "PHY" : "FUR_MTH";
      const solArr = Array.isArray(row.solution) ? row.solution : row.solution ? [row.solution] : [];
      const sol = cleanText(solArr.join("\n\n"));
      return {
        sourceId: `global:olympiad:${split}:${row.id ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/Hothan/OlympiadBench",
        examBody: "OLYMPIAD",
        examVariant: "OLYMPIAD_BENCH",
        examYear: 0,
        questionNumber: Number(row.id ?? idx + 1) || idx + 1,
        subjectCode,
        paperType: "THEORY",
        stemMd: stem,
        options: [],
        answerKey: null,
        explanationMd: sol.length >= 10 ? sol : null,
      };
    },
  },
  {
    slug: "belebele-ng",
    dataset: "facebook/belebele",
    configs: ["eng_Latn", "hau_Latn", "ibo_Latn", "yor_Latn", "fra_Latn", "arb_Arab", "swh_Latn"],
    splits: ["test"],
    examBody: "RACE",
    examVariant: "BELEBELE",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const passage = cleanText(row.flores_passage);
      if (stem.length < 6) return null;
      const options = buildOptionsFromArray(
        [row.mc_answer1, row.mc_answer2, row.mc_answer3, row.mc_answer4],
        4
      );
      if (options.length < 2) return null;
      const subjectCode = split.startsWith("hau_Latn")
        ? "HAU"
        : split.startsWith("ibo_Latn")
          ? "IGB"
          : split.startsWith("yor_Latn")
            ? "YOR"
            : split.startsWith("fra_Latn")
              ? "FRE"
              : split.startsWith("arb_Arab")
                ? "ARB"
                : "ENG";
      const ansNum = Number.parseInt(String(row.correct_answer_num ?? ""), 10);
      const answerKey =
        Number.isInteger(ansNum) && ansNum >= 1 && ansNum <= options.length
          ? OPTION_LETTERS[ansNum - 1]
          : null;
      return {
        sourceId: `global:belebele:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/facebook/belebele",
        examBody: "RACE",
        examVariant: `BELEBELE_${subjectCode}`,
        examYear: 0,
        questionNumber: Number(row.question_number ?? idx + 1) || idx + 1,
        subjectCode,
        paperType: "OBJ",
        passageText: passage.length >= 30 ? passage : null,
        stemMd: stem,
        options,
        answerKey,
        explanationMd: null,
      };
    },
  },
  {
    slug: "boolq",
    dataset: "google/boolq",
    configs: ["default"],
    splits: ["train", "validation"],
    examBody: "RACE",
    examVariant: "BOOLQ",
    mapper: (row, idx, split) => {
      const rawQ = cleanText(row.question);
      if (rawQ.length < 8) return null;
      const stem = rawQ.endsWith("?") ? rawQ : `${rawQ}?`;
      const passage = cleanText(row.passage);
      const ans = row.answer === true ? "A" : row.answer === false ? "B" : null;
      return {
        sourceId: `global:boolq:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/google/boolq",
        examBody: "RACE",
        examVariant: "BOOLQ",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "ENG",
        paperType: "OBJ",
        passageText: passage.length >= 40 ? passage : null,
        stemMd: stem,
        options: [
          { key: "A", textMd: "True" },
          { key: "B", textMd: "False" },
        ],
        answerKey: ans,
        explanationMd: null,
      };
    },
  },
  {
    slug: "winogrande",
    dataset: "allenai/winogrande",
    configs: ["winogrande_xl"],
    splits: ["train", "validation", "test"],
    examBody: "SAT",
    examVariant: "WINOGRANDE",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.sentence);
      const o1 = cleanText(row.option1);
      const o2 = cleanText(row.option2);
      if (stem.length < 10 || !o1 || !o2) return null;
      const rawAns = String(row.answer ?? "").trim();
      const answerKey = rawAns === "1" ? "A" : rawAns === "2" ? "B" : null;
      return {
        sourceId: `global:winogrande:${split}:${idx}`,
        sourceUrl: "https://huggingface.co/datasets/allenai/winogrande",
        examBody: "SAT",
        examVariant: "WINOGRANDE",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "ENG",
        paperType: "OBJ",
        stemMd: stem,
        options: [
          { key: "A", textMd: o1 },
          { key: "B", textMd: o2 },
        ],
        answerKey,
        explanationMd: null,
      };
    },
  },
  {
    slug: "pubmedqa",
    dataset: "qiaojin/PubMedQA",
    configs: ["pqa_labeled", "pqa_unlabeled"],
    splits: ["train"],
    examBody: "USMLE",
    examVariant: "PUBMEDQA",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      if (stem.length < 10) return null;
      const ctxArr: unknown[] = Array.isArray(row.context?.contexts) ? row.context.contexts : [];
      const passage = cleanText(ctxArr.join("\n\n"));
      const dec = String(row.final_decision ?? "").trim().toLowerCase();
      const answerKey = dec === "yes" ? "A" : dec === "no" ? "B" : dec === "maybe" ? "C" : null;
      const exp = cleanText(row.long_answer);
      return {
        sourceId: `global:pubmedqa:${split}:${row.pubid ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/qiaojin/PubMedQA",
        examBody: "USMLE",
        examVariant: "PUBMEDQA",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "BIO",
        paperType: "OBJ",
        passageText: passage.length >= 40 ? passage : null,
        stemMd: stem,
        options: [
          { key: "A", textMd: "Yes" },
          { key: "B", textMd: "No" },
          { key: "C", textMd: "Maybe" },
        ],
        answerKey,
        explanationMd: exp.length >= 10 ? exp : null,
      };
    },
  },
  {
    slug: "drop",
    dataset: "ucinlp/drop",
    configs: ["default"],
    splits: ["train", "validation"],
    examBody: "RACE",
    examVariant: "DROP",
    mapper: (row, idx, split) => {
      const stem = cleanText(row.question);
      const passage = cleanText(row.passage);
      if (stem.length < 8) return null;
      const spans: unknown[] = Array.isArray(row.answers_spans?.spans) ? row.answers_spans.spans : [];
      const ansText = cleanText(spans.join("; "));
      return {
        sourceId: `global:drop:${split}:${row.query_id ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/ucinlp/drop",
        examBody: "RACE",
        examVariant: "DROP",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "ENG",
        paperType: "THEORY",
        passageText: passage.length >= 40 ? passage : null,
        stemMd: stem,
        options: [],
        answerKey: null,
        explanationMd: ansText ? `Answer: ${ansText}` : null,
      };
    },
  },
  {
    slug: "squad-v2",
    dataset: "rajpurkar/squad_v2",
    configs: ["squad_v2"],
    splits: ["train", "validation"],
    examBody: "RACE",
    examVariant: "SQUAD_V2",
    mapper: (row, idx, split) => {
      const texts: unknown[] = Array.isArray(row.answers?.text) ? row.answers.text : [];
      // Keep only answerable reading comprehension questions
      if (texts.length === 0) return null;
      const stem = cleanText(row.question);
      const passage = cleanText(row.context);
      if (stem.length < 8 || passage.length < 40) return null;
      const ansText = cleanText(texts[0]);
      return {
        sourceId: `global:squadv2:${split}:${row.id ?? idx}`,
        sourceUrl: "https://huggingface.co/datasets/rajpurkar/squad_v2",
        examBody: "RACE",
        examVariant: "SQUAD_V2",
        examYear: 0,
        questionNumber: idx + 1,
        subjectCode: "ENG",
        paperType: "THEORY",
        passageText: passage,
        stemMd: stem,
        options: [],
        answerKey: null,
        explanationMd: ansText ? `Answer: ${ansText}` : null,
      };
    },
  },
];

function extractRawBinaryBytes(val: unknown): Uint8Array | null {
  if (!val) return null;
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  return null;
}

function parseMathQaOptionsString(raw: string): Array<{ key: string; textMd: string }> {
  const str = raw.trim();
  const matches = [...str.matchAll(/(?:^|,)\s*([a-e])\s*\)\s*/gi)];
  const out: Array<{ key: string; textMd: string }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < matches.length; i++) {
    const key = matches[i][1].toUpperCase();
    if (seen.has(key)) continue;
    const start = (matches[i].index ?? 0) + matches[i][0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? str.length) : str.length;
    const val = str.slice(start, end).replace(/,\s*$/, "").trim();
    if (val) {
      seen.add(key);
      out.push({ key, textMd: val });
    }
  }
  return out;
}

function mapContextAnswersMcq(
  row: Record<string, any>,
  idx: number,
  split: string,
  slug: string,
  examBody: ExamBody,
  examVariant: string,
  subjectCode: string
): RawHarvestedQuestion | null {
  const stem = cleanText(row.question);
  const context = cleanText(row.context);
  const answers: unknown[] = Array.isArray(row.answers) ? row.answers : [];
  if (stem.length < 8 || answers.length < 2) return null;
  const options = buildOptionsFromArray(answers, 5);
  if (options.length < 2) return null;
  return {
    sourceId: `global:${slug}:${split}:${row.id_string ?? idx}`,
    sourceUrl: `https://huggingface.co/datasets/tasksource/${slug}`,
    examBody,
    examVariant,
    examYear: 0,
    questionNumber: idx + 1,
    subjectCode,
    paperType: "OBJ",
    passageText: context.length >= 40 ? context : null,
    stemMd: stem,
    options,
    answerKey: parseAnswerIndex(row.label, options.length),
    explanationMd: null,
  };
}

function mapAgievalRow(
  row: Record<string, any>,
  idx: number,
  slug: string,
  examBody: ExamBody,
  examVariant: string,
  subjectCode: string
): RawHarvestedQuestion | null {
  const rawQuery = cleanText(row.query);
  if (rawQuery.length < 10) return null;
  const stem = rawQuery
    .replace(/^Q:\s*/i, "")
    .replace(/\s*Answer Choices:[\s\S]*$/i, "")
    .trim();
  const choices: unknown[] = Array.isArray(row.choices) ? row.choices : [];
  if (stem.length < 8 || choices.length < 2) return null;
  const options = buildOptionsFromArray(choices, 5);
  if (options.length < 2) return null;
  const goldVal = Array.isArray(row.gold) ? row.gold[0] : row.gold;
  return {
    sourceId: `global:${slug}:test:${idx}`,
    sourceUrl: `https://huggingface.co/datasets/hails/${slug}`,
    examBody,
    examVariant,
    examYear: 0,
    questionNumber: idx + 1,
    subjectCode,
    paperType: "OBJ",
    stemMd: stem,
    options,
    answerKey: parseAnswerIndex(goldVal, options.length),
    explanationMd: null,
  };
}

async function listParquetFiles(dataset: string): Promise<ParquetFileEntry[]> {
  const url = `https://datasets-server.huggingface.co/parquet?dataset=${encodeURIComponent(dataset)}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return [];
  const j = (await res.json()) as { parquet_files?: ParquetFileEntry[] };
  return j.parquet_files ?? [];
}

async function downloadParquetToTemp(url: string, cacheKey: string): Promise<string | null> {
  const dir = path.join(os.tmpdir(), "exam-vault-parquet");
  await fsp.mkdir(dir, { recursive: true });
  const dest = path.join(dir, `${cacheKey.replace(/[^a-zA-Z0-9._-]/g, "_")}.parquet`);
  try {
    const st = await fsp.stat(dest);
    if (st.size > 1000) return dest;
  } catch {
    // not cached yet
  }

  const mirrorUrl = url.replace("https://huggingface.co/", "https://hf-mirror.com/");
  const candidates = mirrorUrl !== url ? [mirrorUrl, url] : [url];

  for (const candidate of candidates) {
    try {
      const res = await fetch(candidate, {
        headers: {
          "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        },
        signal: AbortSignal.timeout(180_000),
      });
      if (!res.ok) {
        console.warn(`[GlobalExams] Parquet download HTTP ${res.status} from ${new URL(candidate).hostname}`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 256) continue;
      const tmp = `${dest}.tmp`;
      await fsp.writeFile(tmp, buf);
      await fsp.rename(tmp, dest);
      return dest;
    } catch (err) {
      console.warn(`[GlobalExams] Parquet download err from ${new URL(candidate).hostname}:`, err);
    }
  }
  return null;
}

export async function harvestGlobalExams(
  ingestor: VaultIngestor,
  options: {
    sliceSize?: number;
    maxRowsThisRun?: number;
    deadlineEpochMs: number;
  }
) {
  const sliceSize = options.sliceSize ?? 5000;
  const maxRowsThisRun = options.maxRowsThisRun ?? 45_000;
  const cursors = await loadCursors();
  const cursorMap = new Map(cursors.map((c) => [c.cursorKey, c]));

  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;
  let rowsProcessedThisRun = 0;

  for (const spec of GLOBAL_EXAM_DATASETS) {
    const dsDoneKey = `global-ds:${spec.slug}:__ALL__`;
    if (cursorMap.get(dsDoneKey)?.status === "completed") continue;
    if (rowsProcessedThisRun >= maxRowsThisRun || Date.now() >= options.deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }

    let files: ParquetFileEntry[] = [];
    try {
      files = await listParquetFiles(spec.dataset);
    } catch (err) {
      console.warn(`[GlobalExams] Failed listing parquet for ${spec.dataset}:`, err);
      continue;
    }

    const matchingFiles = files
      .filter((f) => spec.configs.includes(f.config))
      .filter((f) => !spec.splits || spec.splits.includes(f.split))
      .sort((a, b) => {
        const aCfg = spec.configs.indexOf(a.config);
        const bCfg = spec.configs.indexOf(b.config);
        if (aCfg !== bCfg) return aCfg - bCfg;
        const aSplit = spec.splits ? spec.splits.indexOf(a.split) : 0;
        const bSplit = spec.splits ? spec.splits.indexOf(b.split) : 0;
        if (aSplit !== bSplit) return aSplit - bSplit;
        return a.filename.localeCompare(b.filename);
      });

    if (matchingFiles.length === 0) continue;

    let allFilesCompleted = true;

    for (let fileIdx = 0; fileIdx < matchingFiles.length; fileIdx++) {
      const f = matchingFiles[fileIdx];
      const fileCursorKey = `global:${spec.slug}:${f.config}:${f.split}:${fileIdx}`;
      const existing = cursorMap.get(fileCursorKey);
      if (existing?.status === "completed") continue;

      if (rowsProcessedThisRun >= maxRowsThisRun || Date.now() >= options.deadlineEpochMs) {
        allFilesCompleted = false;
        hasMoreWork = true;
        break;
      }

      const localPath = await downloadParquetToTemp(f.url, fileCursorKey);
      if (!localPath) {
        allFilesCompleted = false;
        continue;
      }

      try {
        const fileBuf = await fsp.readFile(localPath);
        const arrayBuf = fileBuf.buffer.slice(fileBuf.byteOffset, fileBuf.byteOffset + fileBuf.byteLength);

        let sliceIdx = Math.max(1, existing?.nextPage ?? 1);
        let cumulative = existing?.totalHarvested ?? 0;

        while (rowsProcessedThisRun < maxRowsThisRun && Date.now() < options.deadlineEpochMs) {
          const rowStart = (sliceIdx - 1) * sliceSize;
          const rowEnd = rowStart + sliceSize;
          const rawRows = (await parquetReadObjects({
            file: arrayBuf,
            compressors,
            rowStart,
            rowEnd,
          })) as Record<string, any>[];

          if (spec.binaryImageColumn && rawRows.length > 0) {
            const binRows = (await parquetReadObjects({
              file: arrayBuf,
              compressors,
              columns: [spec.binaryImageColumn],
              utf8: false,
              rowStart,
              rowEnd,
            })) as Record<string, any>[];
            for (let i = 0; i < Math.min(rawRows.length, binRows.length); i++) {
              rawRows[i][spec.binaryImageColumn] = binRows[i]?.[spec.binaryImageColumn];
            }
          }

          if (rawRows.length === 0) {
            await upsertCursor({
              cursorKey: fileCursorKey,
              source: "global-exams",
              subjectCode: "MULTI",
              examBody: spec.examBody,
              nextPage: sliceIdx,
              totalHarvested: cumulative,
              status: "completed",
              updatedAt: new Date().toISOString(),
            });
            cursorMap.set(fileCursorKey, {
              cursorKey: fileCursorKey,
              source: "global-exams",
              subjectCode: "MULTI",
              examBody: spec.examBody,
              nextPage: sliceIdx,
              totalHarvested: cumulative,
              status: "completed",
              updatedAt: new Date().toISOString(),
            });
            // Clean up finished parquet file to keep /tmp disk usage tiny
            await fsp.unlink(localPath).catch(() => {});
            break;
          }

          const batch: RawHarvestedQuestion[] = [];
          for (let i = 0; i < rawRows.length; i++) {
            const mapped = spec.mapper(rawRows[i], rowStart + i, `${f.config}:${f.split}:${fileIdx}`);
            if (mapped) batch.push(mapped);
          }

          if (batch.length > 0) {
            const stats = await ingestor.ingestBatch(batch);
            fetched += batch.length;
            cumulative += batch.length;
            newCanonical += stats.newCanonical;
            clonesLinked += stats.clonesLinked;
            keyConflicts += stats.keyConflicts;
            console.log(
              `[GlobalExams] ${spec.slug} (${f.config}/${f.split}#${fileIdx}) rows ${rowStart}..${rowStart + rawRows.length}: ${batch.length} Qs (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
            );
          }

          rowsProcessedThisRun += rawRows.length;
          const reachedEnd = rawRows.length < sliceSize;
          await upsertCursor({
            cursorKey: fileCursorKey,
            source: "global-exams",
            subjectCode: "MULTI",
            examBody: spec.examBody,
            nextPage: sliceIdx + 1,
            totalHarvested: cumulative,
            status: reachedEnd ? "completed" : "active",
            updatedAt: new Date().toISOString(),
          });
          cursorMap.set(fileCursorKey, {
            cursorKey: fileCursorKey,
            source: "global-exams",
            subjectCode: "MULTI",
            examBody: spec.examBody,
            nextPage: sliceIdx + 1,
            totalHarvested: cumulative,
            status: reachedEnd ? "completed" : "active",
            updatedAt: new Date().toISOString(),
          });

          if (reachedEnd) {
            await fsp.unlink(localPath).catch(() => {});
            break;
          }
          sliceIdx++;
        }

        if (cursorMap.get(fileCursorKey)?.status !== "completed") {
          allFilesCompleted = false;
          hasMoreWork = true;
        }
      } catch (err) {
        console.warn(`[GlobalExams] Error reading parquet ${fileCursorKey}:`, err);
        allFilesCompleted = false;
        if (fs.existsSync(localPath)) await fsp.unlink(localPath).catch(() => {});
      }
    }

    if (allFilesCompleted) {
      await upsertCursor({
        cursorKey: dsDoneKey,
        source: "global-exams",
        subjectCode: "MULTI",
        examBody: spec.examBody,
        nextPage: 1,
        totalHarvested: matchingFiles.length,
        status: "completed",
        updatedAt: new Date().toISOString(),
      });
    }
  }

  return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
