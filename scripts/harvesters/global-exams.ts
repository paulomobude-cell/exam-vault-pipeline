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

export const GLOBAL_EXAM_DATASETS: GlobalExamDatasetSpec[] = [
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
];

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
      .sort((a, b) => `${a.config}/${a.split}/${a.filename}`.localeCompare(`${b.config}/${b.split}/${b.filename}`));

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
