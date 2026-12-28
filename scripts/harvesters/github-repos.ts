import { RawHarvestedQuestion } from "../lib/types.js";
import { cleanHtmlFragmentToMd, normalizeExamBody, normalizeSubjectCode } from "../lib/normalize.js";
import { loadCursors, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

interface DirectGithubJsonSource {
  cursorKey: string;
  rawUrl: string;
  defaultSubject?: string;
  defaultExam?: string;
}

interface GithubTreeRepoTarget {
  cursorKeyPrefix: string;
  owner: string;
  repo: string;
  branch: string;
  pathPrefix: string;
  allowedFilenameRegex: RegExp;
  isPythonDictLiteral?: boolean;
}

/**
 * Direct high-yield open JSON files across public Nigerian exam repositories:
 * - Fuhad912/ThinkRight (15 JAMB subjects)
 * - Tolu23456/Naija_Academy (multi-year JAMB CBT bank)
 * - zero7065/Exampadi (master-bank JAMB, WAEC, NECO, Post-UTME + 9 subject seed batches)
 * - VicThagOd/Campus-Guide (14 large JAMB JSON subject vaults, ~12 MB of questions + solutions + diagrams)
 */
const SEED_GITHUB_FILES: DirectGithubJsonSource[] = [
  // ThinkRight
  { cursorKey: "gh:ThinkRight:english", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/english.json", defaultSubject: "ENG", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:mathematics", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/mathematics.json", defaultSubject: "MTH", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:physics", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/physics.json", defaultSubject: "PHY", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:chemistry", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/chemistry.json", defaultSubject: "CHM", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:biology", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/biology.json", defaultSubject: "BIO", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:economics", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/economics.json", defaultSubject: "ECO", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:government", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/goverment.json", defaultSubject: "GOV", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:literature", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/Literature.json", defaultSubject: "LIT", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:commerce", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/commerce.json", defaultSubject: "COM", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:crs", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/crs.json", defaultSubject: "CRS", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:irs", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/irs.json", defaultSubject: "IRS", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:agriculture", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/agriculture.json", defaultSubject: "AGR", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:geography", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/geography.json", defaultSubject: "GEO", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:history", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/history.json", defaultSubject: "HIS", defaultExam: "JAMB" },
  { cursorKey: "gh:ThinkRight:computer", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/computer.json", defaultSubject: "CSC", defaultExam: "JAMB" },

  // Naija_Academy
  { cursorKey: "gh:NaijaAcademy:cbt", rawUrl: "https://raw.githubusercontent.com/Tolu23456/Naija_Academy/main/cbt_questions.json", defaultExam: "JAMB" },

  // Campus-Guide (Large JAMB vaults with solutions & ALOC Cloudinary diagram links)
  { cursorKey: "gh:CampusGuide:english", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/english.json", defaultSubject: "ENG", defaultExam: "JAMB" },
  { cursorKey: "gh:CampusGuide:mathematics", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/mathematics.json", defaultSubject: "MTH", defaultExam: "JAMB" },
  { cursorKey: "gh:CampusGuide:physics", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/physics.json", defaultSubject: "PHY", defaultExam: "JAMB" },
  { cursorKey: "gh:CampusGuide:chemistry", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/chemistry.json", defaultSubject: "CHM", defaultExam: "JAMB" },
  { cursorKey: "gh:CampusGuide:biology", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/biology.json", defaultSubject: "BIO", defaultExam: "JAMB" },
  { cursorKey: "gh:CampusGuide:accounting", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/accounting.json", defaultSubject: "ACC", defaultExam: "JAMB" },
  { cursorKey: "gh:CampusGuide:government", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/government.json", defaultSubject: "GOV", defaultExam: "JAMB" },
  { cursorKey: "gh:CampusGuide:economics", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/economics.json", defaultSubject: "ECO", defaultExam: "JAMB" },
  { cursorKey: "gh:CampusGuide:crk", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/crk.json", defaultSubject: "CRS", defaultExam: "JAMB" },
  { cursorKey: "gh:CampusGuide:commerce", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/commerce.json", defaultSubject: "COM", defaultExam: "JAMB" },
  { cursorKey: "gh:CampusGuide:literature", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/englishlit.json", defaultSubject: "LIT", defaultExam: "JAMB" },
  { cursorKey: "gh:CampusGuide:geography", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/geography.json", defaultSubject: "GEO", defaultExam: "JAMB" },
  { cursorKey: "gh:CampusGuide:wounds_to_wings", rawUrl: "https://raw.githubusercontent.com/VicThagOd/Campus-Guide/main/src/data/jamb/wounds_to_wings.json", defaultSubject: "ENG", defaultExam: "JAMB" },

  // Exampadi Master Banks & Multi-Exam Batches (JAMB, WAEC, NECO, Post-UTME)
  { cursorKey: "gh:Exampadi:master:jamb", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/src/data/questions/master-bank/jamb.json", defaultExam: "JAMB" },
  { cursorKey: "gh:Exampadi:master:waec", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/src/data/questions/master-bank/waec.json", defaultExam: "WAEC" },
  { cursorKey: "gh:Exampadi:master:neco", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/src/data/questions/master-bank/neco.json", defaultExam: "NECO" },
  { cursorKey: "gh:Exampadi:master:postutme", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/src/data/questions/master-bank/postutme.json", defaultExam: "POST_UTME" },
  { cursorKey: "gh:Exampadi:seed:01", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/scripts/seed-data/batch-01-english.json", defaultSubject: "ENG" },
  { cursorKey: "gh:Exampadi:seed:02", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/scripts/seed-data/batch-02-maths.json", defaultSubject: "MTH" },
  { cursorKey: "gh:Exampadi:seed:03", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/scripts/seed-data/batch-03-sciences.json" },
  { cursorKey: "gh:Exampadi:seed:04", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/scripts/seed-data/batch-04-ecogov-waec.json" },
  { cursorKey: "gh:Exampadi:seed:05", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/scripts/seed-data/batch-05-new-subjects.json" },
  { cursorKey: "gh:Exampadi:seed:06", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/scripts/seed-data/batch-06-waec-sci.json", defaultExam: "WAEC" },
  { cursorKey: "gh:Exampadi:seed:07", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/scripts/seed-data/batch-07-waec-neco.json", defaultExam: "WAEC" },
  { cursorKey: "gh:Exampadi:seed:08", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/scripts/seed-data/batch-08-neco.json", defaultExam: "NECO" },
  { cursorKey: "gh:Exampadi:seed:09", rawUrl: "https://raw.githubusercontent.com/zero7065/Exampadi/main/scripts/seed-data/batch-09-theory.json", defaultExam: "WAEC" },
];

/**
 * Multi-hundred-file GitHub repositories crawled automatically via GitHub's Git Trees REST API
 * using the built-in `GITHUB_TOKEN` (or unauthenticated public GitHub API):
 * - sam-oye/questions (~200+ year-by-year 1980–2023 JAMB & WAEC JSON and Python dict dumps)
 * - abasiono23/Knowzoneai (180+ JAMB, WAEC, and NECO paper packs across 10 subjects)
 * - VicThagOd/Campus-Guide (Post-UTME Faculty Screening batches across Engineering, Medicine, Law, Management)
 * - miwas1/Ossuary (Curated JAMB & WAEC Biology and Mathematics banks)
 */
const TREE_REPO_TARGETS: GithubTreeRepoTarget[] = [
  {
    cursorKeyPrefix: "gh-tree:Knowzoneai",
    owner: "abasiono23",
    repo: "Knowzoneai",
    branch: "main",
    pathPrefix: "apps/server/data/exams/",
    allowedFilenameRegex: /^(?:jamb|waec|neco)-[a-z-]+-p\d+\.json$/i,
  },
  {
    cursorKeyPrefix: "gh-tree:sam-oye-json",
    owner: "sam-oye",
    repo: "questions",
    branch: "main",
    pathPrefix: "subject/",
    allowedFilenameRegex: /\.(?:json)$/i,
  },
  {
    cursorKeyPrefix: "gh-tree:sam-oye-py",
    owner: "sam-oye",
    repo: "questions",
    branch: "main",
    pathPrefix: "subject/uploaded/",
    allowedFilenameRegex: /ques.*\.py$/i,
    isPythonDictLiteral: true,
  },
  {
    cursorKeyPrefix: "gh-tree:CampusGuide-putme",
    owner: "VicThagOd",
    repo: "Campus-Guide",
    branch: "main",
    pathPrefix: "src/data/",
    allowedFilenameRegex: /Group\d+-Batch\d+\.json$/i,
  },
  {
    cursorKeyPrefix: "gh-tree:Ossuary",
    owner: "miwas1",
    repo: "Ossuary",
    branch: "main",
    pathPrefix: "apps/seance/data/bank/",
    allowedFilenameRegex: /^(?:JAMB|WAEC)-[A-Z]+-\d+\.json$/i,
  },
];

export function normalizeArbitraryJsonItem(
  item: any,
  sourcePrefix: string,
  idx: number,
  fallbackSubject = "ENG",
  fallbackExam = "JAMB"
): RawHarvestedQuestion | null {
  if (!item || typeof item !== "object") return null;

  const rawStem = String(
    item.question ?? item.stem ?? item.q ?? item.questionText ?? item.prompt ?? item.text ?? ""
  ).trim();
  if (!rawStem || rawStem.length < 4) return null;
  const stemMd = /<[a-z][\s\S]*>/i.test(rawStem) ? cleanHtmlFragmentToMd(rawStem) : rawStem;

  const options: Array<{ key: string; textMd: string }> = [];
  const letters = ["A", "B", "C", "D", "E"];

  if (Array.isArray(item.options)) {
    item.options.forEach((opt: any, i: number) => {
      if (i >= 5) return;
      const text =
        typeof opt === "string"
          ? opt
          : String(opt?.text ?? opt?.textMd ?? opt?.value ?? opt?.option ?? opt?.label ?? "");
      const cleaned = text.trim().replace(/^[A-Ea-e][.)]\s*/, "");
      if (cleaned) options.push({ key: letters[i], textMd: cleaned });
    });
  } else if (item.options && typeof item.options === "object") {
    for (const k of Object.keys(item.options)) {
      const cleanK = k.trim().toUpperCase().replace(/^OPTION_?/i, "");
      if (letters.includes(cleanK) && item.options[k] !== null && item.options[k] !== undefined) {
        const val = String(item.options[k]).trim();
        if (val) options.push({ key: cleanK, textMd: val });
      }
    }
    options.sort((a, b) => a.key.localeCompare(b.key));
  } else {
    for (const k of ["optionA", "optionB", "optionC", "optionD", "optionE", "a", "b", "c", "d", "e"]) {
      if (item[k]) {
        const keyLetter = k.slice(-1).toUpperCase();
        if (!options.some((o) => o.key === keyLetter)) {
          options.push({ key: keyLetter, textMd: String(item[k]).trim() });
        }
      }
    }
  }

  // Handle numeric indices (0..4) OR letter answers ('A'..'E') OR full option-text matches
  let answerKey: string | null = null;
  const numericIdx =
    typeof item.answerIndex === "number"
      ? item.answerIndex
      : typeof item.correctIndex === "number"
        ? item.correctIndex
        : typeof item.correct === "number"
          ? item.correct
          : typeof item.answer === "number"
            ? item.answer
            : null;

  if (numericIdx !== null && letters[numericIdx]) {
    answerKey = letters[numericIdx];
  } else {
    const rawAns =
      item.correct_option ??
      item.correctOption ??
      item.correctAnswer ??
      item.key ??
      item.answers ??
      item.answer ??
      null;

    if (rawAns !== null && rawAns !== undefined) {
      const s = String(rawAns).trim();
      if (/^[A-Ea-e]$/.test(s)) {
        answerKey = s.toUpperCase();
      } else if (/^[0-4]$/.test(s) && typeof rawAns !== "string") {
        answerKey = letters[Number(s)] ?? null;
      } else {
        const matchedOpt = options.find((o) => o.textMd.toLowerCase() === s.toLowerCase());
        if (matchedOpt) answerKey = matchedOpt.key;
      }
    }
  }

  const subjectCode = normalizeSubjectCode(
    String(item.subject ?? item.subjectSlug ?? item.subjectCode ?? fallbackSubject)
  );

  const rawExamField = Array.isArray(item.exam)
    ? item.exam[0]
    : (item.exam ?? item.exam_type ?? item.examType ?? item.type ?? fallbackExam);
  const { examBody, institutionCode } = normalizeExamBody(String(rawExamField ?? fallbackExam));

  const examYear = Number.parseInt(String(item.year ?? item.exam_year ?? item.examYear ?? "0"), 10) || 0;
  const explanationRaw = item.explanation ?? item.solution ?? item.rationale ?? null;
  const topicSlug = item.topic
    ? `${subjectCode.toLowerCase()}/${String(item.topic).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`
    : null;

  const imageUrls: string[] = [];
  const candidateImg = item.image ?? item.imageUrl ?? item.diagram ?? null;
  if (typeof candidateImg === "string" && candidateImg.startsWith("http")) {
    imageUrls.push(candidateImg);
  }

  return {
    sourceId: `${sourcePrefix}:${item.id ?? item.n ?? idx}`,
    examBody,
    institutionCode,
    examYear,
    questionNumber: Number(item.n ?? item.questionNumber ?? idx + 1) || idx + 1,
    subjectCode,
    paperType: options.length >= 2 ? "OBJ" : "THEORY",
    passageText: item.passage ?? (item.hasPassage && item.section ? item.section : null),
    sectionInstruction: item.directive ?? item.instruction ?? null,
    stemMd,
    options,
    answerKey,
    explanationMd: explanationRaw ? cleanHtmlFragmentToMd(String(explanationRaw)) : null,
    topicSlug,
    imageUrls,
  };
}

/**
 * Extracts array of question objects from any JSON wrapper shape:
 * [...], { questions: [...] }, { data: [...] }, { items: [...] }, or { sections: [{ questions: [...] }] }
 */
function extractQuestionArrayFromJson(
  parsed: any
): { items: any[]; topExam?: string; topSubject?: string; topYear?: number } {
  if (Array.isArray(parsed)) return { items: parsed };
  if (!parsed || typeof parsed !== "object") return { items: [] };

  const topExam = typeof parsed.exam === "string" ? parsed.exam : undefined;
  const topSubject = typeof parsed.subject === "string" ? parsed.subject : undefined;
  const topYear = typeof parsed.year === "number" ? parsed.year : undefined;

  if (Array.isArray(parsed.questions)) return { items: parsed.questions, topExam, topSubject, topYear };
  if (Array.isArray(parsed.data)) return { items: parsed.data, topExam, topSubject, topYear };
  if (Array.isArray(parsed.items)) return { items: parsed.items, topExam, topSubject, topYear };

  if (Array.isArray(parsed.sections)) {
    const flat: any[] = [];
    for (const sec of parsed.sections) {
      const passage = sec.passage ?? sec.text ?? null;
      for (const q of sec.questions ?? []) {
        flat.push(passage && !q.passage ? { ...q, passage } : q);
      }
    }
    return { items: flat, topExam, topSubject, topYear };
  }

  return { items: [] };
}

/**
 * Safely parses Python list-of-dict past question files (e.g. sam-oye/questions/*.py)
 * without executing Python or eval(), converting single-quoted Python dicts into valid JSON objects.
 */
function parsePythonQuestionDicts(pySource: string): any[] {
  const out: any[] = [];
  const dictBlocks = pySource.match(/\{[^{}]*'question'\s*:[^{}]*(?:\{[^{}]*\}[^{}]*)?\}/g) ?? [];

  for (const block of dictBlocks) {
    const qMatch = block.match(/'question'\s*:\s*(['"])([\s\S]*?)\1\s*,/);
    if (!qMatch) continue;

    const ansMatch = block.match(/'answers?'\s*:\s*['"]([A-Ea-e])['"]/);
    const typeMatch = block.match(/'type'\s*:\s*['"]([a-zA-Z0-9_-]+)['"]/);
    const optsBlockMatch = block.match(/'options'\s*:\s*\{([\s\S]*?)\}/);

    const options: Record<string, string> = {};
    if (optsBlockMatch) {
      const optRegex = /['"]([a-eA-E])['"]\s*:\s*(['"])([\s\S]*?)\2/g;
      let m: RegExpExecArray | null;
      while ((m = optRegex.exec(optsBlockMatch[1])) !== null) {
        options[m[1].toUpperCase()] = m[3].replace(/\\'/g, "'").trim();
      }
    }

    out.push({
      question: qMatch[2].replace(/\\'/g, "'").trim(),
      options,
      answer: ansMatch ? ansMatch[1].toUpperCase() : null,
      type: typeMatch ? typeMatch[1] : undefined,
    });
  }
  return out;
}

function inferMetaFromRepoPath(filePath: string): { subject: string; exam: string; year: number } {
  const lower = filePath.toLowerCase();
  const yearMatch = lower.match(/(19[789]\d|20[012]\d)/);
  const year = yearMatch ? Number.parseInt(yearMatch[1], 10) : 0;

  let exam = "JAMB";
  if (lower.includes("neco")) exam = "NECO";
  else if (lower.includes("waec") || /\/wques/.test(lower)) exam = "WAEC";
  else if (lower.includes("faculty") || lower.includes("putme") || lower.includes("post")) exam = "POST_UTME";

  let subject = "ENG";
  const segments = lower.split(/[\/\-_.]+/);
  for (const seg of segments) {
    if (["jamb", "waec", "neco", "subject", "uploaded", "apps", "server", "data", "exams", "json", "py"].includes(seg)) {
      continue;
    }
    if (
      /^(english|math|mathematics|mth|physics|phy|chemistry|chem|biology|bio|biol|economics|government|commerce|literature|geography|accounting|crs|crk|irs|irk|agriculture|history|civic|computer)$/.test(
        seg
      )
    ) {
      subject = normalizeSubjectCode(seg);
      break;
    }
  }

  if (/chem/.test(lower)) subject = "CHM";
  else if (/phy/.test(lower)) subject = "PHY";
  else if (/mth|math/.test(lower)) subject = "MTH";
  else if (/bio/.test(lower)) subject = "BIO";
  else if (/geo/.test(lower)) subject = "GEO";
  else if (/eng/.test(lower)) subject = "ENG";

  return { subject, exam, year };
}

async function fetchGithubRepoTreeFiles(target: GithubTreeRepoTarget): Promise<string[]> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ExamVaultHarvester/3.1",
  };
  if (process.env.GH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  }

  const treeUrl = `https://api.github.com/repos/${target.owner}/${target.repo}/git/trees/${target.branch}?recursive=1`;
  const res = await fetch(treeUrl, { headers, signal: AbortSignal.timeout(25_000) });
  if (!res.ok) {
    console.warn(`[GitHubTree] Could not list ${target.owner}/${target.repo}: HTTP ${res.status}`);
    return [];
  }
  const data = (await res.json()) as { tree?: Array<{ path: string; type: string }> };
  return (data.tree ?? [])
    .filter((node) => {
      if (node.type !== "blob") return false;
      if (!node.path.startsWith(target.pathPrefix)) return false;
      const base = node.path.split("/").pop() ?? "";
      return target.allowedFilenameRegex.test(base);
    })
    .map((n) => n.path);
}

export async function harvestGithubDatasets(
  ingestor: VaultIngestor,
  deadlineEpochMs = Date.now() + 60 * 60 * 1000
) {
  const cursors = await loadCursors();
  const completedKeys = new Set(cursors.filter((c) => c.status === "completed").map((c) => c.cursorKey));

  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  // 1. Harvest direct high-yield multi-MB JSON files
  for (const src of SEED_GITHUB_FILES) {
    if (completedKeys.has(src.cursorKey)) continue;
    if (Date.now() >= deadlineEpochMs) {
      hasMoreWork = true;
      return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
    }

    try {
      const res = await fetch(src.rawUrl, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) {
        console.warn(`[GitHubDataset] Skip ${src.cursorKey}: HTTP ${res.status}`);
        continue;
      }
      const parsed = await res.json();
      const { items, topExam, topSubject, topYear } = extractQuestionArrayFromJson(parsed);

      const normalized: RawHarvestedQuestion[] = [];
      items.forEach((item, idx) => {
        const enriched = topYear && !item.year ? { ...item, year: topYear } : item;
        const q = normalizeArbitraryJsonItem(
          enriched,
          src.cursorKey,
          idx,
          topSubject ?? src.defaultSubject ?? "ENG",
          topExam ?? src.defaultExam ?? "JAMB"
        );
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
        examBody: src.defaultExam ?? "MULTI",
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

  // 2. Harvest multi-hundred-file GitHub tree repositories (Knowzoneai, sam-oye/questions, Campus-Guide Post-UTME, Ossuary)
  for (const target of TREE_REPO_TARGETS) {
    const repoDoneKey = `${target.cursorKeyPrefix}:__ALL__`;
    if (completedKeys.has(repoDoneKey)) continue;

    const paths = await fetchGithubRepoTreeFiles(target);
    if (paths.length === 0) continue;

    let allFilesCompleted = true;
    let repoHarvestedCount = 0;

    for (const relPath of paths) {
      const fileCursorKey = `${target.cursorKeyPrefix}:${relPath}`;
      if (completedKeys.has(fileCursorKey)) continue;

      if (Date.now() >= deadlineEpochMs) {
        allFilesCompleted = false;
        hasMoreWork = true;
        break;
      }

      const encodedPath = relPath
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      const rawUrl = `https://raw.githubusercontent.com/${target.owner}/${target.repo}/${target.branch}/${encodedPath}`;

      try {
        const res = await fetch(rawUrl, { signal: AbortSignal.timeout(25_000) });
        if (!res.ok) continue;
        const text = await res.text();
        const inferred = inferMetaFromRepoPath(relPath);

        let rawItems: any[] = [];
        let topExam: string | undefined;
        let topSubject: string | undefined;
        let topYear: number | undefined;

        if (target.isPythonDictLiteral) {
          rawItems = parsePythonQuestionDicts(text);
        } else {
          const parsed = JSON.parse(text);
          const ext = extractQuestionArrayFromJson(parsed);
          rawItems = ext.items;
          topExam = ext.topExam;
          topSubject = ext.topSubject;
          topYear = ext.topYear;
        }

        const normalized: RawHarvestedQuestion[] = [];
        rawItems.forEach((item, idx) => {
          const enriched =
            (topYear || inferred.year) && !item.year ? { ...item, year: topYear || inferred.year } : item;
          const q = normalizeArbitraryJsonItem(
            enriched,
            fileCursorKey,
            idx,
            topSubject ?? inferred.subject,
            topExam ?? inferred.exam
          );
          if (q) normalized.push(q);
        });

        const stats = await ingestor.ingestBatch(normalized);
        fetched += normalized.length;
        repoHarvestedCount += normalized.length;
        newCanonical += stats.newCanonical;
        clonesLinked += stats.clonesLinked;
        keyConflicts += stats.keyConflicts;

        completedKeys.add(fileCursorKey);
        await upsertCursor({
          cursorKey: fileCursorKey,
          source: "github-datasets",
          subjectCode: inferred.subject,
          examBody: inferred.exam,
          nextPage: 1,
          totalHarvested: normalized.length,
          status: "completed",
          updatedAt: new Date().toISOString(),
        });

        console.log(
          `[GitHubTree] ${target.repo}/${relPath}: ${normalized.length} parsed (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
        );
      } catch (err) {
        console.warn(`[GitHubTree] Skipping malformed file ${target.repo}/${relPath}:`, err);
      }
    }

    if (allFilesCompleted && paths.length > 0) {
      await upsertCursor({
        cursorKey: repoDoneKey,
        source: "github-datasets",
        subjectCode: "MULTI",
        examBody: "MULTI",
        nextPage: 1,
        totalHarvested: repoHarvestedCount,
        status: "completed",
        updatedAt: new Date().toISOString(),
      });
    }
  }

  return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
