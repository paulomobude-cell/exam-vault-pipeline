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
}

interface GithubSearchCandidate {
  fullName: string;
  defaultBranch: string;
  path: string;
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
  { cursorKey: "gh:sam-oye:root-biology", rawUrl: "https://raw.githubusercontent.com/sam-oye/questions/master/biology.json", defaultSubject: "BIO", defaultExam: "JAMB" },
  { cursorKey: "gh:sam-oye:root-wques2010bio", rawUrl: "https://raw.githubusercontent.com/sam-oye/questions/master/wques2010bioupdate.json", defaultSubject: "BIO", defaultExam: "WAEC" },
  { cursorKey: "gh:sam-oye:root-wques2018bio", rawUrl: "https://raw.githubusercontent.com/sam-oye/questions/master/wques2018bioupdate.json", defaultSubject: "BIO", defaultExam: "WAEC" },
];

const SAM_OYE_ALL_QUES_PY_CURSOR = "gh:sam-oye:all-ques-py:v3.9";
const SAM_OYE_ALL_QUES_PY_URL =
  "https://raw.githubusercontent.com/sam-oye/questions/master/subject/all%20question%20in%20python/ques.py";

const TREE_REPO_TARGETS: GithubTreeRepoTarget[] = [
  {
    cursorKeyPrefix: "gh-tree:sam-oye-json",
    owner: "sam-oye",
    repo: "questions",
    branch: "master",
    pathPrefix: "subject/",
    allowedFilenameRegex: /^(?!test_generate)[a-z0-9_-]+\.json$/i,
    excludedPathRegex: /all question in python/i,
  },
  {
    cursorKeyPrefix: "gh-tree:sam-oye-py",
    owner: "sam-oye",
    repo: "questions",
    branch: "master",
    pathPrefix: "subject/uploaded/",
    allowedFilenameRegex: /^(?:j?ques|j?questions)[a-z0-9_-]*\.py$/i,
    isPythonDictLiteral: true,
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

const GITHUB_DISCOVERY_QUERIES = [
  "jamb waec questions json filename:*.json",
  "neco post-utme past questions json",
  "wassce cbt questions options json",
];

function sanitizeLatexOcrArtifacts(str: string): string {
  return str
    .replace(/\\?extbf\{([^{}]*)\}/g, "**$1**")
    .replace(/\\?extit\{([^{}]*)\}/g, "*$1*")
    .replace(/\$\\?o\s*\$/g, "→")
    .replace(/\uFFFD/g, "")
    .trim();
}

export function inferSubjectFromIdentifier(rawIdent: string): string {
  const direct = normalizeSubjectCode(rawIdent);
  if (direct) return direct;

  const stripped = rawIdent
    .toLowerCase()
    .replace(/\.(?:json|py|ts|txt)$/i, "")
    .replace(/\(\d+\)/g, "")
    .replace(/^(?:jquestions|wquestions|nquestions|questions|jques|wques|nques|ques)/i, "")
    .replace(/(?:pix_url|pix|url|update|duplicate)/gi, "")
    .replace(/\d+/g, "")
    .replace(/[^a-z]+/g, "");

  if (!stripped) return "";

  const TOKEN_MAP: Record<string, string> = {
    phy: "PHY",
    phys: "PHY",
    physics: "PHY",
    chem: "CHM",
    chm: "CHM",
    chemistry: "CHM",
    mth: "MTH",
    math: "MTH",
    maths: "MTH",
    mathematics: "MTH",
    furmth: "FUR_MTH",
    furthermath: "FUR_MTH",
    bio: "BIO",
    biol: "BIO",
    biology: "BIO",
    biologies: "BIO",
    geo: "GEO",
    geog: "GEO",
    geography: "GEO",
    eco: "ECO",
    econ: "ECO",
    economics: "ECO",
    gov: "GOV",
    govt: "GOV",
    government: "GOV",
    chr: "CRS",
    crk: "CRS",
    crs: "CRS",
    irk: "IRS",
    irs: "IRS",
    com: "COM",
    comm: "COM",
    commerce: "COM",
    lit: "LIT",
    literature: "LIT",
    englishlit: "LIT",
    acc: "ACC",
    acct: "ACC",
    accounts: "ACC",
    accounting: "ACC",
    agr: "AGR",
    agric: "AGR",
    agriculture: "AGR",
    eng: "ENG",
    engli: "ENG",
    english: "ENG",
    civ: "CIV",
    civic: "CIV",
    his: "HIS",
    hist: "HIS",
    history: "HIS",
    csc: "CSC",
    comp: "CSC",
    computer: "CSC",
    dpr: "DPR",
    fre: "FRE",
    french: "FRE",
    yor: "YOR",
    yoruba: "YOR",
    igb: "IGB",
    igbo: "IGB",
    hau: "HAU",
    hausa: "HAU",
  };

  if (TOKEN_MAP[stripped]) return TOKEN_MAP[stripped];
  return normalizeSubjectCode(stripped);
}

export function inferMetaFromIdentifier(varName: string): { subject: string; exam: string; year: number } {
  const lower = varName.toLowerCase();
  const yearMatch = lower.match(/(19[789]\d|20[012]\d)/);
  const year = yearMatch ? Number.parseInt(yearMatch[1], 10) : 0;

  let exam = "JAMB";
  if (/^(?:nques|nquestions)|neco/i.test(lower)) exam = "NECO";
  else if (/^(?:wques|wquestions)|waec|^questions(?:bio|phy|chem|chm|mth|math|geo|gov|eco|chr|eng)/i.test(lower)) {
    exam = "WAEC";
  } else if (/putme|post/i.test(lower)) {
    exam = "POST_UTME";
  }

  const subject = inferSubjectFromIdentifier(varName);
  return { subject, exam, year };
}

export function normalizeArbitraryJsonItem(
  item: any,
  sourcePrefix: string,
  idx: number,
  fallbackSubject = "ENG",
  fallbackExam = "JAMB"
): RawHarvestedQuestion | null {
  if (!item || typeof item !== "object") return null;

  const src =
    item.update && typeof item.update === "object"
      ? {
          ...item.update,
          ...item,
          question: item.update.question ?? item.question,
          options: item.update.options ?? item.options,
        }
      : item;

  const rawStem = sanitizeLatexOcrArtifacts(
    String(
      src.question ?? src.stem ?? src.q ?? src.questionText ?? src.prompt ?? src.body ?? src.text ?? ""
    ).trim()
  );
  if (!rawStem || rawStem.length < 6 || /\*{2,}\s*incomplete\b/i.test(rawStem)) return null;
  const stemMd =
    /<[a-z][\s\S]*>|\\[\(\[]/i.test(rawStem) ? cleanHtmlFragmentToMd(rawStem) : rawStem;
  if (stemMd.trim().length < 6 || /\*{2,}\s*incomplete\b/i.test(stemMd)) return null;

  const options: Array<{ key: string; textMd: string }> = [];
  const letters = ["A", "B", "C", "D", "E"];
  const rawOpts = src.options ?? src.choices ?? null;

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
      const cleaned = sanitizeLatexOcrArtifacts(
        cleanHtmlFragmentToMd(text.trim().replace(/^(?:[A-Ea-e][.):]\s*|\.\s*)/, ""))
      );
      if (cleaned) options.push({ key: optKey, textMd: cleaned });
    });
  } else if (rawOpts && typeof rawOpts === "object") {
    for (const k of Object.keys(rawOpts)) {
      const cleanK = k.trim().toUpperCase().replace(/^OPTION_?/i, "");
      if (letters.includes(cleanK) && rawOpts[k] !== null && rawOpts[k] !== undefined) {
        const val = sanitizeLatexOcrArtifacts(
          cleanHtmlFragmentToMd(String(rawOpts[k]).trim().replace(/^(?:[A-Ea-e][.):]\s*|\.\s*)/, ""))
        );
        if (val) options.push({ key: cleanK, textMd: val });
      }
    }
    options.sort((a, b) => a.key.localeCompare(b.key));
  } else {
    for (const k of ["optionA", "optionB", "optionC", "optionD", "optionE", "a", "b", "c", "d", "e"]) {
      if (src[k]) {
        const keyLetter = k.slice(-1).toUpperCase();
        if (!options.some((o) => o.key === keyLetter)) {
          const val = sanitizeLatexOcrArtifacts(
            cleanHtmlFragmentToMd(String(src[k]).trim().replace(/^\.\s*/, ""))
          );
          if (val) options.push({ key: keyLetter, textMd: val });
        }
      }
    }
  }

  let answerKey: string | null = null;
  const numericIdx =
    typeof src.answerIndex === "number"
      ? src.answerIndex
      : typeof src.correctIndex === "number"
        ? src.correctIndex
        : typeof src.correct === "number"
          ? src.correct
          : typeof src.answer === "number"
            ? src.answer
            : null;

  if (numericIdx !== null && letters[numericIdx]) {
    answerKey = letters[numericIdx];
  } else {
    const rawAns =
      src.correct_option ??
      src.correctOption ??
      src.correctAnswer ??
      src.correct_answer ??
      src.key ??
      src.answers ??
      src.answer ??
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

  const hadRawOptionsField =
    rawOpts !== null ||
    ["optionA", "optionB", "optionC", "optionD", "a", "b", "c", "d"].some((k) => k in src);
  if (hadRawOptionsField && options.length < 2) {
    return null;
  }
  if (answerKey && /^[A-E]$/.test(answerKey) && options.length >= 2 && !options.some((o) => o.key === answerKey)) {
    answerKey = null;
  }

  const subjectCode =
    normalizeSubjectCode(
      String(src.subject ?? src.subjectId ?? src.subjectSlug ?? src.subjectCode ?? fallbackSubject)
    ) || normalizeSubjectCode(fallbackSubject);
  if (!subjectCode) return null;

  const rawExamField = Array.isArray(src.exam)
    ? src.exam[0]
    : (src.exam ?? src.exam_type ?? src.examType ?? src.board ?? src.type ?? fallbackExam);
  const { examBody, institutionCode } = normalizeExamBody(String(rawExamField ?? fallbackExam));

  const examYear = Number.parseInt(String(src.year ?? src.exam_year ?? src.examYear ?? "0"), 10) || 0;
  const explanationRaw = src.explanation ?? src.solution ?? src.rationale ?? null;
  const cleanedTopic = src.topic
    ? String(src.topic)
        .replace(/[\[\]'"\\]+/g, "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
    : "";
  const topicSlug = cleanedTopic ? `${subjectCode.toLowerCase()}/${cleanedTopic}` : null;

  const imageUrls: string[] = [];
  const candidateImg = src.image ?? src.imageUrl ?? src.diagram ?? null;
  if (typeof candidateImg === "string" && candidateImg.startsWith("http")) {
    imageUrls.push(candidateImg);
  }

  return {
    sourceId: `${sourcePrefix}:${src.id ?? src.num ?? src.n ?? idx}`,
    examBody,
    institutionCode,
    examYear,
    questionNumber: Number(src.num ?? src.n ?? src.questionNumber ?? idx + 1) || idx + 1,
    subjectCode,
    paperType: options.length >= 2 ? "OBJ" : "THEORY",
    passageText: src.passage ?? (src.hasPassage && src.section ? src.section : null),
    sectionInstruction: src.directive ?? src.instruction ?? null,
    stemMd,
    options,
    answerKey,
    explanationMd: explanationRaw ? sanitizeLatexOcrArtifacts(cleanHtmlFragmentToMd(String(explanationRaw))) : null,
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
  const lines = pySource.split(/\r?\n/);
  const blockRegex = /\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g;

  const scanChunk = (chunk: string) => {
    let m: RegExpExecArray | null;
    blockRegex.lastIndex = 0;
    while ((m = blockRegex.exec(chunk)) !== null) {
      const block = m[0];
      if (!/['"]question['"]\s*:/.test(block)) continue;

      const qMatch = block.match(/['"]question['"]\s*:\s*(['"])((?:\\.|(?!\1)[\s\S])*?)\1/);
      if (!qMatch) continue;

      const ansMatch = block.match(/['"]answers?['"]\s*:\s*['"]([A-Ea-e])['"]/);
      const typeMatch = block.match(/['"]type['"]\s*:\s*['"]([a-zA-Z0-9_-]+)['"]/);
      const subjMatch = block.match(/['"]subject['"]\s*:\s*['"]([a-zA-Z0-9_\s-]+)['"]/);
      const topicMatch = block.match(/['"]topic['"]\s*:\s*(['"])((?:\\.|(?!\1)[\s\S])*?)\1/);
      const yearMatch = block.match(/['"]year['"]\s*:\s*['"]?(\d{4})['"]?/);
      const numMatch = block.match(/['"]num['"]\s*:\s*['"]?(\d{1,3})['"]?/);
      const optsBlockMatch = block.match(/['"]options['"]\s*:\s*\{([\s\S]*?)\}/);

      const options: Record<string, string> = {};
      if (optsBlockMatch) {
        const optRegex = /['"]([a-eA-E])['"]\s*:\s*(['"])((?:\\.|(?!\2)[\s\S])*?)\2/g;
        let om: RegExpExecArray | null;
        while ((om = optRegex.exec(optsBlockMatch[1])) !== null) {
          const val = om[3].replace(/\\(['"])/g, "$1").trim();
          if (val) options[om[1].toUpperCase()] = val;
        }
      }

      out.push({
        question: qMatch[2].replace(/\\(['"])/g, "$1").trim(),
        options,
        answer: ansMatch ? ansMatch[1].toUpperCase() : null,
        type: typeMatch ? typeMatch[1] : undefined,
        subject: subjMatch ? subjMatch[1].trim() : undefined,
        topic: topicMatch ? topicMatch[2].trim() : undefined,
        year: yearMatch ? Number(yearMatch[1]) : undefined,
        num: numMatch ? Number(numMatch[1]) : undefined,
      });
    }
  };

  const step = 250;
  for (let i = 0; i < lines.length; i += step) {
    scanChunk(lines.slice(i, i + step + 25).join("\n"));
  }
  return out;
}

export function parseVariableScopedPythonBundle(
  pySource: string,
  cursorPrefix: string
): { questions: RawHarvestedQuestion[]; variablesParsed: number; skippedUntagged: number } {
  const assignRegex = /^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*\[/gm;
  const headers: Array<{ varName: string; offset: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = assignRegex.exec(pySource)) !== null) {
    headers.push({ varName: m[1], offset: m[0] ? m.index : 0 });
  }

  const sections =
    headers.length > 0
      ? headers.map((h, i) => ({
          varName: h.varName,
          slice: pySource.slice(h.offset, i + 1 < headers.length ? headers[i + 1].offset : pySource.length),
        }))
      : [{ varName: "bundle", slice: pySource }];

  const questions: RawHarvestedQuestion[] = [];
  let variablesParsed = 0;
  let skippedUntagged = 0;

  for (const sec of sections) {
    const varMeta = inferMetaFromIdentifier(sec.varName);
    const rawItems = parsePythonQuestionDicts(sec.slice);
    if (rawItems.length === 0) continue;
    variablesParsed++;

    rawItems.forEach((item, idx) => {
      const explicitSubj = item.subject ? inferSubjectFromIdentifier(String(item.subject)) : "";
      const resolvedSubj = explicitSubj || varMeta.subject;
      if (!resolvedSubj) {
        skippedUntagged++;
        return;
      }

      const enriched = {
        ...item,
        subject: resolvedSubj,
        year: item.year || varMeta.year || 0,
        type: item.type || varMeta.exam || "JAMB",
      };
      const q = normalizeArbitraryJsonItem(
        enriched,
        `${cursorPrefix}:${sec.varName}`,
        idx,
        resolvedSubj,
        enriched.type
      );
      if (q) questions.push(q);
    });
  }

  return { questions, variablesParsed, skippedUntagged };
}

function inferMetaFromRepoPath(filePath: string): { subject: string; exam: string; year: number } {
  const lower = filePath.toLowerCase();
  const baseFile = filePath.split("/").pop() ?? "";
  const yearMatch = baseFile.match(/(19[789]\d|20[012]\d)/) ?? lower.match(/(19[789]\d|20[012]\d)/);
  const year = yearMatch ? Number.parseInt(yearMatch[1], 10) : 0;

  let exam = "JAMB";
  if (lower.includes("neco") || /^nques/i.test(baseFile)) exam = "NECO";
  else if (lower.includes("waec") || /^(?:wques|questions[a-z]+\d{4})/i.test(baseFile)) exam = "WAEC";
  else if (lower.includes("faculty") || lower.includes("putme") || lower.includes("post")) exam = "POST_UTME";

  const baseName = baseFile
    .replace(/\.(?:json|py)$/i, "")
    .replace(/^(?:jamb|waec|neco)[-_]/i, "")
    .replace(/[-_]p\d+$/i, "");

  let subject = inferSubjectFromIdentifier(baseName);

  if (!subject) {
    const segments = lower.split(/[\/\-_.]+/);
    for (const seg of segments) {
      if (
        [
          "jamb",
          "waec",
          "neco",
          "json",
          "public",
          "data",
          "banks",
          "subject",
          "uploaded",
          "apps",
          "server",
          "exams",
          "py",
          "src",
          "questions",
        ].includes(seg)
      ) {
        continue;
      }
      const mapped = inferSubjectFromIdentifier(seg);
      if (mapped) {
        subject = mapped;
        break;
      }
    }
  }

  return { subject: subject || "ENG", exam, year };
}

async function fetchGithubRepoTreeFiles(target: GithubTreeRepoTarget): Promise<string[]> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ExamVaultHarvester/3.10",
  };
  if (process.env.GH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  }

  const branchesToTry = target.branch === "master" ? ["master", "main"] : ["main", "master"];
  for (const br of branchesToTry) {
    const treeUrl = `https://api.github.com/repos/${target.owner}/${target.repo}/git/trees/${br}?recursive=1`;
    const res = await fetch(treeUrl, { headers, signal: AbortSignal.timeout(25_000) });
    if (!res.ok) continue;

    target.branch = br;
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

  console.warn(`[GitHubTree] Could not list ${target.owner}/${target.repo} on main or master.`);
  return [];
}

async function discoverPublicGithubQuestionFiles(
  completedKeys: Set<string>,
  deadlineEpochMs: number
): Promise<GithubSearchCandidate[]> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ExamVaultHarvester/3.10",
  };
  if (process.env.GH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  }

  const discovered: GithubSearchCandidate[] = [];
  const seen = new Set<string>();

  for (const q of GITHUB_DISCOVERY_QUERIES) {
    if (Date.now() >= deadlineEpochMs) break;
    const url = `https://api.github.com/search/code?q=${encodeURIComponent(q)}&per_page=30`;
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) continue;
      const body = (await res.json()) as {
        items?: Array<{
          path?: string;
          repository?: { full_name?: string; default_branch?: string };
        }>;
      };
      for (const item of body.items ?? []) {
        const fullName = item.repository?.full_name ?? "";
        const relPath = item.path ?? "";
        if (!fullName || !relPath || !relPath.toLowerCase().endsWith(".json")) continue;
        const cursorKey = `gh-search:${fullName}:${relPath}`;
        if (completedKeys.has(cursorKey) || seen.has(cursorKey)) continue;
        seen.add(cursorKey);
        discovered.push({
          fullName,
          defaultBranch: item.repository?.default_branch || "main",
          path: relPath,
        });
      }
    } catch {
      // Ignore rate-limit or transient search errors
    }
  }
  return discovered;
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

      completedKeys.add(src.cursorKey);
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
    } catch (err) {
      console.warn(`[GitHubDataset] Failed ${src.cursorKey}:`, err);
    }
  }

  if (!completedKeys.has(SAM_OYE_ALL_QUES_PY_CURSOR) && Date.now() < deadlineEpochMs) {
    try {
      const res = await fetch(SAM_OYE_ALL_QUES_PY_URL, { signal: AbortSignal.timeout(35_000) });
      if (res.ok) {
        const pyText = await res.text();
        const { questions, variablesParsed, skippedUntagged } = parseVariableScopedPythonBundle(
          pyText,
          SAM_OYE_ALL_QUES_PY_CURSOR
        );
        const stats = await ingestor.ingestBatch(questions);
        fetched += questions.length;
        newCanonical += stats.newCanonical;
        clonesLinked += stats.clonesLinked;
        keyConflicts += stats.keyConflicts;

        completedKeys.add(SAM_OYE_ALL_QUES_PY_CURSOR);
        await upsertCursor({
          cursorKey: SAM_OYE_ALL_QUES_PY_CURSOR,
          source: "github-datasets",
          subjectCode: "MULTI",
          examBody: "MULTI",
          nextPage: 1,
          totalHarvested: questions.length,
          status: "completed",
          updatedAt: new Date().toISOString(),
        });
        console.log(
          `[GitHubDataset] ${SAM_OYE_ALL_QUES_PY_CURSOR}: ${questions.length} valid Qs across ${variablesParsed} paper var(s) (+${stats.newCanonical} new, ${stats.clonesLinked} clones, ${skippedUntagged} untagged skipped)`
        );
      }
    } catch (err) {
      console.warn(`[GitHubDataset] Failed ${SAM_OYE_ALL_QUES_PY_CURSOR}:`, err);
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
        const normalized: RawHarvestedQuestion[] = [];

        if (target.isPythonDictLiteral) {
          const parsedPy = parseVariableScopedPythonBundle(text, fileCursorKey);
          if (parsedPy.questions.length > 0) {
            normalized.push(...parsedPy.questions);
          } else {
            const fallbackDicts = parsePythonQuestionDicts(text);
            fallbackDicts.forEach((item, idx) => {
              const enriched = inferred.year && !item.year ? { ...item, year: inferred.year } : item;
              const q = normalizeArbitraryJsonItem(
                enriched,
                fileCursorKey,
                idx,
                inferred.subject,
                item.type ?? inferred.exam
              );
              if (q) normalized.push(q);
            });
          }
        } else {
          const parsed = JSON.parse(text);
          const ext = extractQuestionArrayFromJson(parsed);
          ext.items.forEach((item, idx) => {
            const enriched =
              (ext.topYear || inferred.year) && !item.year
                ? { ...item, year: ext.topYear || inferred.year }
                : item;
            const q = normalizeArbitraryJsonItem(
              enriched,
              fileCursorKey,
              idx,
              ext.topSubject ?? inferred.subject,
              ext.topExam ?? inferred.exam
            );
            if (q) normalized.push(q);
          });
        }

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

  // 4. Continuous public GitHub code-search discovery for new JAMB/WAEC/NECO/POST-UTME banks
  const discovered = await discoverPublicGithubQuestionFiles(completedKeys, deadlineEpochMs);
  for (const cand of discovered) {
    if (Date.now() >= deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }
    const cursorKey = `gh-search:${cand.fullName}:${cand.path}`;
    const encodedPath = cand.path
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const rawUrl = `https://raw.githubusercontent.com/${cand.fullName}/${cand.defaultBranch}/${encodedPath}`;
    try {
      const res = await fetch(rawUrl, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) continue;
      const parsed = await res.json();
      const { items, topExam, topSubject, topYear } = extractQuestionArrayFromJson(parsed);
      if (items.length === 0) continue;
      const inferred = inferMetaFromRepoPath(cand.path);
      const normalized: RawHarvestedQuestion[] = [];
      items.forEach((item, idx) => {
        const enriched = (topYear || inferred.year) && !item.year ? { ...item, year: topYear || inferred.year } : item;
        const q = normalizeArbitraryJsonItem(
          enriched,
          cursorKey,
          idx,
          topSubject ?? inferred.subject,
          topExam ?? inferred.exam
        );
        if (q) normalized.push(q);
      });
      if (normalized.length === 0) continue;
      const stats = await ingestor.ingestBatch(normalized);
      fetched += normalized.length;
      newCanonical += stats.newCanonical;
      clonesLinked += stats.clonesLinked;
      keyConflicts += stats.keyConflicts;
      completedKeys.add(cursorKey);
      await upsertCursor({
        cursorKey,
        source: "github-datasets",
        subjectCode: inferred.subject,
        examBody: inferred.exam,
        nextPage: 1,
        totalHarvested: normalized.length,
        status: "completed",
        updatedAt: new Date().toISOString(),
      });
    } catch {
      // Skip non-question or malformed JSON matches
    }
  }

  return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
