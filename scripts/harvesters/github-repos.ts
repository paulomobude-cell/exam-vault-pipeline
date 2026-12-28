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
  excludedPathRegex?: RegExp;
  isPythonDictLiteral?: boolean;
  isTypeScriptArrayLiteral?: boolean;
}

const SEED_GITHUB_FILES: DirectGithubJsonSource[] = [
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
  { cursorKey: "gh:NaijaAcademy:cbt", rawUrl: "https://raw.githubusercontent.com/Tolu23456/Naija_Academy/main/cbt_questions.json", defaultExam: "JAMB" },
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

const TREE_REPO_TARGETS: GithubTreeRepoTarget[] = [
  {
    cursorKeyPrefix: "gh-tree:Rila-JAMB-CBT",
    owner: "ozokoloelijah",
    repo: "Rila-JAMB-CBT-",
    branch: "main",
    pathPrefix: "src/data/questions/",
    allowedFilenameRegex: /^(?!index\.ts$)[a-z0-9_]+\.ts$/i,
    isTypeScriptArrayLiteral: true,
  },
  {
    cursorKeyPrefix: "gh-tree:mystudyos1",
    owner: "mystudyos",
    repo: "mystudyos1",
    branch: "main",
    pathPrefix: "Json/",
    allowedFilenameRegex: /\.json$/i,
    excludedPathRegex: /Json\/BECE\//i,
  },
  {
    cursorKeyPrefix: "gh-tree:exam-prep-ng",
    owner: "donne4real",
    repo: "exam-prep-ng",
    branch: "main",
    pathPrefix: "public/data/banks/",
    allowedFilenameRegex: /^(?:jamb|waec|neco)-[a-z-]+\.json$/i,
  },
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
    item.question ?? item.stem ?? item.q ?? item.questionText ?? item.prompt ?? item.body ?? item.text ?? ""
  ).trim();
  if (!rawStem || rawStem.length < 4) return null;
  const stemMd =
    /<[a-z][\s\S]*>|\\[\(\[]/i.test(rawStem) ? cleanHtmlFragmentToMd(rawStem) : rawStem;

  const options: Array<{ key: string; textMd: string }> = [];
  const letters = ["A", "B", "C", "D", "E"];
  const rawOpts = item.options ?? item.choices ?? null;

  if (Array.isArray(rawOpts)) {
    rawOpts.forEach((opt: any, i: number) => {
      if (i >= 5) return;
      const optKey =
        typeof opt === "object" && opt?.key && /^[A-Ea-e]$/.test(String(opt.key).trim())
          ? String(opt.key).trim().toUpperCase()
          : letters[i];
      const text =
        typeof opt === "string"
          ? opt
          : String(opt?.text ?? opt?.textMd ?? opt?.value ?? opt?.option ?? opt?.label ?? opt?.content ?? "");
      const cleaned = cleanHtmlFragmentToMd(text.trim().replace(/^[A-Ea-e][.):]\s*/, ""));
      if (cleaned) options.push({ key: optKey, textMd: cleaned });
    });
  } else if (rawOpts && typeof rawOpts === "object") {
    for (const k of Object.keys(rawOpts)) {
      const cleanK = k.trim().toUpperCase().replace(/^OPTION_?/i, "");
      if (letters.includes(cleanK) && rawOpts[k] !== null && rawOpts[k] !== undefined) {
        const val = cleanHtmlFragmentToMd(String(rawOpts[k]).trim());
        if (val) options.push({ key: cleanK, textMd: val });
      }
    }
    options.sort((a, b) => a.key.localeCompare(b.key));
  } else {
    for (const k of ["optionA", "optionB", "optionC", "optionD", "optionE", "a", "b", "c", "d", "e"]) {
      if (item[k]) {
        const keyLetter = k.slice(-1).toUpperCase();
        if (!options.some((o) => o.key === keyLetter)) {
          options.push({ key: keyLetter, textMd: cleanHtmlFragmentToMd(String(item[k]).trim()) });
        }
      }
    }
  }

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
      item.correct_answer ??
      item.key ??
      item.answers ??
      item.answer ??
      null;

    if (rawAns !== null && rawAns !== undefined) {
      const s = String(rawAns).trim().replace(/^[(\[]?([A-Ea-e])[)\].]$/, "$1");
      if (/^[A-Ea-e]$/.test(s)) {
        answerKey = s.toUpperCase();
      } else if (/^[0-4]$/.test(s) && typeof rawAns !== "string") {
        answerKey = letters[Number(s)] ?? null;
      } else {
        const strippedAns = cleanHtmlFragmentToMd(s.replace(/^[A-Ea-e][.):]\s*/, ""));
        const matchedOpt = options.find((o) => o.textMd.toLowerCase() === strippedAns.toLowerCase());
        if (matchedOpt) answerKey = matchedOpt.key;
      }
    }
  }

  const subjectCode =
    normalizeSubjectCode(
      String(item.subject ?? item.subjectId ?? item.subjectSlug ?? item.subjectCode ?? fallbackSubject)
    ) || normalizeSubjectCode(fallbackSubject);
  if (!subjectCode) return null;

  const rawExamField = Array.isArray(item.exam)
    ? item.exam[0]
    : (item.exam ?? item.exam_type ?? item.examType ?? item.board ?? item.type ?? fallbackExam);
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

function extractQuestionArrayFromJson(
  parsed: any
): { items: any[]; topExam?: string; topSubject?: string; topYear?: number } {
  if (Array.isArray(parsed)) return { items: parsed };
  if (!parsed || typeof parsed !== "object") return { items: [] };

  const topExam =
    typeof parsed.exam === "string" ? parsed.exam : typeof parsed.board === "string" ? parsed.board : undefined;
  const topSubject = typeof parsed.subject === "string" ? parsed.subject : undefined;
  const topYear = typeof parsed.year === "number" ? parsed.year : undefined;

  for (const key of ["questions", "data", "items", "bank", "records", "pool"]) {
    if (Array.isArray(parsed[key])) {
      return { items: parsed[key], topExam, topSubject, topYear };
    }
  }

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

  for (const val of Object.values(parsed)) {
    if (Array.isArray(val) && val.length > 0 && typeof val[0] === "object") {
      return { items: val, topExam, topSubject, topYear };
    }
  }

  return { items: [] };
}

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

/**
 * Safely parses TypeScript exported question arrays (e.g. Rila-JAMB-CBT- src/data/questions/*.ts)
 * without executing arbitrary JS/eval.
 */
function parseTypeScriptQuestionArray(tsSource: string): any[] {
  const out: any[] = [];
  const startIdx = tsSource.indexOf("[");
  if (startIdx === -1) return out;
  const body = tsSource.slice(startIdx);

  // Match top-level question object blocks `{ id: ..., question: ..., options: [...], correctAnswer: ... }`
  const blockRegex = /\{\s*id\s*:\s*(['"`])([\s\S]*?)\1[\s\S]*?correctAnswer\s*:\s*(['"`])([A-Ea-e])\3[\s\S]*?\}/g;
  let bm: RegExpExecArray | null;

  while ((bm = blockRegex.exec(body)) !== null) {
    const blk = bm[0];
    const id = bm[2];
    const correctAnswer = bm[4].toUpperCase();

    const yearMatch = blk.match(/\byear\s*:\s*(\d{4})/);
    const topicMatch = blk.match(/\btopic\s*:\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/);
    const qMatch = blk.match(/\bquestion\s*:\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/);
    const expMatch = blk.match(/\bexplanation\s*:\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/);
    const optsMatch = blk.match(/\boptions\s*:\s*\[([\s\S]*?)\]/);

    if (!qMatch || !optsMatch) continue;

    const options: Array<{ key: string; text: string }> = [];
    const optItemRegex = /\{\s*key\s*:\s*(['"`])([A-Ea-e])\1\s*,\s*text\s*:\s*(['"`])((?:\\.|(?!\3)[\s\S])*?)\3\s*\}/g;
    let om: RegExpExecArray | null;
    while ((om = optItemRegex.exec(optsMatch[1])) !== null) {
      options.push({
        key: om[2].toUpperCase(),
        text: om[4].replace(/\\u20a6/gi, "₦").replace(/\\(['"`])/g, "$1"),
      });
    }

    if (options.length >= 2) {
      out.push({
        id,
        year: yearMatch ? Number(yearMatch[1]) : 0,
        topic: topicMatch ? topicMatch[2] : undefined,
        question: qMatch[2].replace(/\\u20a6/gi, "₦").replace(/\\(['"`])/g, "$1"),
        options,
        correctAnswer,
        explanation: expMatch ? expMatch[2].replace(/\\u20a6/gi, "₦").replace(/\\(['"`])/g, "$1") : null,
      });
    }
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

  const baseName = (filePath.split("/").pop() ?? "")
    .replace(/\.(?:json|py|ts)$/i, "")
    .replace(/^(?:jamb|waec|neco)[-_]/i, "")
    .replace(/[-_](?:p\d+|ss[123])$/i, "");

  let subject =
    baseName === "accounts"
      ? "ACC"
      : baseName === "further_math"
        ? "FUR_MTH"
        : baseName === "technical_drawing"
          ? "TDR"
          : normalizeSubjectCode(baseName);

  if (!subject) {
    const segments = lower.split(/[\/\-_.]+/);
    for (const seg of segments) {
      if (["jamb", "waec", "neco", "json", "public", "data", "banks", "subject", "uploaded", "apps", "server", "exams", "py", "ts", "src", "questions"].includes(seg)) {
        continue;
      }
      const mapped = normalizeSubjectCode(seg);
      if (mapped) {
        subject = mapped;
        break;
      }
    }
  }

  if (!subject) {
    if (/chem/.test(lower)) subject = "CHM";
    else if (/phy/.test(lower)) subject = "PHY";
    else if (/mth|math/.test(lower)) subject = "MTH";
    else if (/bio/.test(lower)) subject = "BIO";
    else if (/geo/.test(lower)) subject = "GEO";
    else subject = "ENG";
  }

  return { subject, exam, year };
}

async function fetchGithubRepoTreeFiles(target: GithubTreeRepoTarget): Promise<string[]> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ExamVaultHarvester/3.3",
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
      if (target.excludedPathRegex && target.excludedPathRegex.test(node.path)) return false;
      const base = node.path.split("/").pop() ?? "";
      return target.allowedFilenameRegex.test(base);
    })
    .map((n) => n.path);
}

export async function harvestGithubDatasets(
  ingestor: VaultIngestor,
  deadlineEpochMs = Date.now() + 50 * 60 * 1000
) {
  const cursors = await loadCursors();
  const completedKeys = new Set(cursors.filter((c) => c.status === "completed").map((c) => c.cursorKey));

  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  for (const src of SEED_GITHUB_FILES) {
    if (completedKeys.has(src.cursorKey)) continue;
    if (Date.now() >= deadlineEpochMs) {
      hasMoreWork = true;
      return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
    }

    try {
      const res = await fetch(src.rawUrl, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) continue;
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
      console.log(`[GitHubDataset] ${src.cursorKey}: ${normalized.length} parsed (+${stats.newCanonical} new)`);
    } catch (err) {
      console.warn(`[GitHubDataset] Failed ${src.cursorKey}:`, err);
    }
  }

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
        } else if (target.isTypeScriptArrayLiteral) {
          rawItems = parseTypeScriptQuestionArray(text);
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
