import { RawHarvestedQuestion } from "../lib/types.js";
import { normalizeExamBody, normalizeSubjectCode } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

interface GithubJsonSource {
  cursorKey: string;
  rawUrl: string;
  defaultSubject?: string;
}

/**
 * Known open-source Nigerian past-question JSON datasets hosted on public GitHub repos.
 * Uses zero paid keys (fetches straight from raw.githubusercontent.com + optional GITHUB_TOKEN discovery).
 */
const SEED_GITHUB_SOURCES: GithubJsonSource[] = [
  { cursorKey: "gh:ThinkRight:english", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/english.json", defaultSubject: "ENG" },
  { cursorKey: "gh:ThinkRight:mathematics", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/mathematics.json", defaultSubject: "MTH" },
  { cursorKey: "gh:ThinkRight:physics", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/physics.json", defaultSubject: "PHY" },
  { cursorKey: "gh:ThinkRight:chemistry", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/chemistry.json", defaultSubject: "CHM" },
  { cursorKey: "gh:ThinkRight:biology", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/biology.json", defaultSubject: "BIO" },
  { cursorKey: "gh:ThinkRight:economics", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/economics.json", defaultSubject: "ECO" },
  { cursorKey: "gh:ThinkRight:government", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/goverment.json", defaultSubject: "GOV" },
  { cursorKey: "gh:ThinkRight:literature", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/Literature.json", defaultSubject: "LIT" },
  { cursorKey: "gh:ThinkRight:commerce", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/commerce.json", defaultSubject: "COM" },
  { cursorKey: "gh:ThinkRight:crs", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/crs.json", defaultSubject: "CRS" },
  { cursorKey: "gh:ThinkRight:irs", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/irs.json", defaultSubject: "IRS" },
  { cursorKey: "gh:ThinkRight:agriculture", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/agriculture.json", defaultSubject: "AGR" },
  { cursorKey: "gh:ThinkRight:geography", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/geography.json", defaultSubject: "GEO" },
  { cursorKey: "gh:ThinkRight:history", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/history.json", defaultSubject: "HIS" },
  { cursorKey: "gh:ThinkRight:computer", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/computer.json", defaultSubject: "CSC" },
  { cursorKey: "gh:NaijaAcademy:cbt", rawUrl: "https://raw.githubusercontent.com/Tolu23456/Naija_Academy/main/cbt_questions.json" },
];

export function normalizeArbitraryJsonItem(
  item: any,
  sourcePrefix: string,
  idx: number,
  fallbackSubject = "ENG"
): RawHarvestedQuestion | null {
  if (!item || typeof item !== "object") return null;

  const stem = String(item.question ?? item.stem ?? item.questionText ?? item.text ?? "").trim();
  if (!stem) return null;

  const options: Array<{ key: string; textMd: string }> = [];
  const letters = ["A", "B", "C", "D", "E"];

  if (Array.isArray(item.options)) {
    item.options.forEach((opt: any, i: number) => {
      if (i >= 5) return;
      const text = typeof opt === "string" ? opt : String(opt?.text ?? opt?.value ?? opt?.option ?? "");
      if (text.trim()) options.push({ key: letters[i], textMd: text.trim().replace(/^[A-Ea-e][.)]\s*/, "") });
    });
  } else if (item.options && typeof item.options === "object") {
    for (const k of Object.keys(item.options)) {
      const cleanK = k.trim().toUpperCase().replace(/^OPTION_?/i, "");
      if (letters.includes(cleanK) && item.options[k]) {
        options.push({ key: cleanK, textMd: String(item.options[k]).trim() });
      }
    }
  } else {
    for (const k of ["optionA", "optionB", "optionC", "optionD", "optionE", "a", "b", "c", "d", "e"]) {
      if (item[k]) {
        const keyLetter = k.slice(-1).toUpperCase();
        options.push({ key: keyLetter, textMd: String(item[k]).trim() });
      }
    }
  }

  let answerKey: string | null = null;
  const rawAns = item.correct_option ?? item.correctOption ?? item.answer ?? item.correctAnswer ?? null;
  if (typeof item.answerIndex === "number" && letters[item.answerIndex]) {
    answerKey = letters[item.answerIndex];
  } else if (rawAns !== null && rawAns !== undefined) {
    const s = String(rawAns).trim();
    if (/^[A-Ea-e]$/.test(s)) {
      answerKey = s.toUpperCase();
    } else {
      const matchedOpt = options.find((o) => o.textMd.toLowerCase() === s.toLowerCase());
      if (matchedOpt) answerKey = matchedOpt.key;
    }
  }

  const subjectCode = normalizeSubjectCode(String(item.subject ?? item.subjectCode ?? fallbackSubject));
  const { examBody, institutionCode } = normalizeExamBody(
    String(item.exam ?? item.exam_type ?? item.examType ?? "JAMB")
  );
  const examYear = Number.parseInt(String(item.year ?? item.exam_year ?? "0"), 10) || 0;
  const explanationMd = item.explanation ?? item.solution ?? null;
  const topicSlug = item.topic ? `${subjectCode.toLowerCase()}/${String(item.topic).toLowerCase().replace(/[^a-z0-9]+/g, "-")}` : null;

  return {
    sourceId: `${sourcePrefix}:${item.id ?? idx}`,
    examBody,
    institutionCode,
    examYear,
    questionNumber: idx + 1,
    subjectCode,
    paperType: options.length >= 2 ? "OBJ" : "THEORY",
    passageText: item.passage ?? item.section ?? null,
    sectionInstruction: item.instruction ?? null,
    stemMd: stem,
    options,
    answerKey,
    explanationMd: explanationMd ? String(explanationMd).trim() : null,
    topicSlug,
    imageUrls: item.image ? [String(item.image)] : [],
  };
}

export async function harvestGithubDatasets(ingestor: VaultIngestor) {
  const cursors = await loadCursors();
  const completedKeys = new Set(cursors.filter((c) => c.status === "completed").map((c) => c.cursorKey));

  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;

  for (const src of SEED_GITHUB_SOURCES) {
    if (completedKeys.has(src.cursorKey)) continue;

    try {
      const res = await fetch(src.rawUrl, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) {
        console.warn(`[GitHubDataset] Skip ${src.cursorKey}: HTTP ${res.status}`);
        continue;
      }
      const data = await res.json();
      const rawArray: any[] = Array.isArray(data)
        ? data
        : Array.isArray(data?.questions)
          ? data.questions
          : Array.isArray(data?.data)
            ? data.data
            : [];

      const normalized: RawHarvestedQuestion[] = [];
      rawArray.forEach((item, idx) => {
        const q = normalizeArbitraryJsonItem(item, src.cursorKey, idx, src.defaultSubject ?? "ENG");
        if (q) normalized.push(q);
      });

      const stats = await ingestor.ingestBatch(normalized);
      fetched += normalized.length;
      newCanonical += stats.newCanonical;
      clonesLinked += stats.clonesLinked;
      keyConflicts += stats.keyConflicts;

      await upsertCursor({
        cursorKey: src.cursorKey,
        source: "github-datasets",
        subjectCode: src.defaultSubject ?? "MULTI",
        examBody: "MULTI",
        nextPage: 1,
        totalHarvested: normalized.length,
        status: "completed",
        updatedAt: new Date().toISOString(),
      });

      console.log(
        `[GitHubDataset] ${src.cursorKey}: ${normalized.length} parsed (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
      );
    } catch (err) {
      console.warn(`[GitHubDataset] Failed ${src.cursorKey}:`, err);
    }
  }

  return { fetched, newCanonical, clonesLinked, keyConflicts };
}
