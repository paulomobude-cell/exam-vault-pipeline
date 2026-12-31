import { CrawlCursorEntry, RawHarvestedQuestion } from "../lib/types.js";
import { cleanHtmlFragmentToMd, normalizeExamBody, normalizeSubjectCode } from "../lib/normalize.js";
import { loadCursors, recordCursorBlock, upsertCursor, VaultIngestor } from "../lib/git-vault.js";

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
  defaultExam?: string;
  defaultSubject?: string;
  requireMcq?: boolean;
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
  { cursorKey: "gh:ThinkRight:jamb-insider", rawUrl: "https://raw.githubusercontent.com/Fuhad912/ThinkRight/main/data/jamb_insider.json", defaultExam: "JAMB" },
  { cursorKey: "gh:Base10:waec-questions", rawUrl: "https://raw.githubusercontent.com/HexAI-inc/Base10/main/waec-tutor/data/waec_questions.json", defaultExam: "WAEC" },
  { cursorKey: "gh:veetech:examPaperJamb", rawUrl: "https://raw.githubusercontent.com/Charletontech/veetech-server/main/services/examPaperJamb.json", defaultExam: "JAMB" },
  { cursorKey: "gh:veetech:examPaper", rawUrl: "https://raw.githubusercontent.com/Charletontech/veetech-server/main/services/examPaper.json", defaultExam: "JAMB" },
  { cursorKey: "gh:static-db:chemistry", rawUrl: "https://raw.githubusercontent.com/ProdevappOFFICIAL/static-db/main/chemistry.json", defaultSubject: "CHM", defaultExam: "JAMB" },
  { cursorKey: "gh:aceutme:scraped-questions", rawUrl: "https://raw.githubusercontent.com/RUTH-BOT-TECH/aceutme/main/src/data/scraped-questions.json", defaultExam: "JAMB" },
];

const SAM_OYE_ALL_QUES_PY_CURSOR = "gh:sam-oye:all-ques-py:v3.9";
const SAM_OYE_ALL_QUES_PY_URL =
  "https://raw.githubusercontent.com/sam-oye/questions/master/subject/all%20question%20in%20python/ques.py";

const TREE_REPO_TARGETS: GithubTreeRepoTarget[] = [
  {
    cursorKeyPrefix: "gh-tree:ExamGenius",
    owner: "Olalekan2040-slack",
    repo: "ExamGenius",
    branch: "master",
    pathPrefix: "JAMB copy/",
    allowedFilenameRegex: /^questions\.json$/i,
  },
  {
    cursorKeyPrefix: "gh-tree:wisdom209-jamb",
    owner: "wisdom209",
    repo: "jamb_questions",
    branch: "main",
    pathPrefix: "",
    allowedFilenameRegex: /^jambquestions\.json$/i,
    excludedPathRegex: /plab/i,
  },
  {
    cursorKeyPrefix: "gh-tree:aloc-official-sql-v2",
    owner: "Seunope",
    repo: "aloc-endpoints",
    branch: "master",
    pathPrefix: "storage/backups/",
    allowedFilenameRegex: /^2020-08-20\.sql$/i,
  },
  {
    cursorKeyPrefix: "gh-tree:ogunmuyiwa-alocpack-v2",
    owner: "ogunmuyiwajonathan",
    repo: "jamb-utme-prep-offline",
    branch: "main",
    pathPrefix: "app/src/main/assets/alocpack/",
    allowedFilenameRegex: /\.json$/i,
  },
  {
    cursorKeyPrefix: "gh-tree:calix02-UTME-HOST",
    owner: "calix02-stack",
    repo: "UTME-HOST",
    branch: "main",
    pathPrefix: "",
    allowedFilenameRegex: /^questions-[a-z0-9_-]+\.json$/i,
  },
  {
    cursorKeyPrefix: "gh-tree:SheriffMudasir-exam-ai",
    owner: "SheriffMudasir",
    repo: "exam-ai-mobile",
    branch: "main",
    pathPrefix: "assets/data/",
    allowedFilenameRegex: /^mock_[a-z0-9_-]+\.json$/i,
  },
  {
    cursorKeyPrefix: "gh-tree:lahan-jamb-js",
    owner: "lahan-xyz",
    repo: "jamb-past-questions",
    branch: "master",
    pathPrefix: "src/scraper/past-questions/",
    allowedFilenameRegex: /^[a-z0-9_-]+\.min\.js$/i,
  },
  {
    cursorKeyPrefix: "gh-tree:GbotemiB-waec-neco",
    owner: "GbotemiB",
    repo: "waec-neco-questions-and-answers",
    branch: "main",
    pathPrefix: "data/",
    allowedFilenameRegex: /\.(?:csv|json)$/i,
  },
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
  // Wave 6 Lane 1 — Nigerian JUPEB / IJMB question bank (objective + essay/model answers).
  {
    cursorKeyPrefix: "gh-tree:jupeb-bank-v1",
    owner: "EvulineMichael",
    repo: "JUPEB-Question-Bank",
    branch: "main",
    pathPrefix: "data/",
    allowedFilenameRegex: /^[a-z0-9][a-z0-9._-]*\.json$/i,
    excludedPathRegex: /(?:^|\/)\.DS_Store$|node_modules/i,
    defaultExam: "JUPEB",
  },
  // Wave 6 Lane 1 — structured JAMB past-question text dumps (By_Subject only to avoid duplicate All file).
  {
    cursorKeyPrefix: "gh-tree:jupebstudyguide-jamb-txt-v1",
    owner: "abdulrazaqafolarin-droid",
    repo: "jupebstudyguide",
    branch: "main",
    pathPrefix: "JAMB/By_Subject/",
    allowedFilenameRegex: /^\d{2}_.+\.txt$/i,
    defaultExam: "JAMB",
  },
];

const GITHUB_REPO_DISCOVERY_QUERIES: Array<{ slug: string; q: string; sort?: "updated" | "stars" | "forks" | "" }> = [
  { slug: "jamb-past-questions-big", q: "jamb past questions size:>150" },
  { slug: "waec-past-questions-big", q: "waec past questions size:>150" },
  { slug: "jamb-cbt-big", q: "jamb cbt size:>150" },
  { slug: "waec-cbt-big", q: "waec cbt size:>150" },
  { slug: "neco-past-questions-big", q: "neco past questions size:>100" },
  { slug: "utme-past-questions-big", q: "utme past questions size:>150" },
  { slug: "aloc-questions-big", q: "aloc past questions size:>100" },
  { slug: "wassce-questions-big", q: "wassce questions size:>100" },
  { slug: "post-utme-big", q: "post-utme size:>100" },
  { slug: "nigeria-past-questions-big", q: "nigeria past questions size:>150" },
  { slug: "cbt-nigeria-big", q: "cbt nigeria size:>150" },
  { slug: "utme-cbt-big", q: "utme cbt size:>150" },
  { slug: "waec-neco-jamb-big", q: "waec neco jamb size:>100" },
  { slug: "jamb-mock-big", q: "jamb mock size:>100" },
  { slug: "nigeria-exam-prep-big", q: "nigeria exam prep size:>150" },
  { slug: "past-questions-api-ng", q: "past questions nigeria size:>100" },
  { slug: "jamb-questions-json", q: "jamb questions json" },
  { slug: "waec-questions-json", q: "waec questions json" },
  { slug: "ssce-past-questions", q: "ssce past questions" },
  { slug: "nabteb-questions", q: "nabteb past questions" },
  // Multi-sort (stars & best-match) queries to surface classic high-yield repos missed by sort=updated
  { slug: "jamb-questions-stars", q: "jamb questions size:>100", sort: "stars" },
  { slug: "waec-questions-stars", q: "waec questions size:>100", sort: "stars" },
  { slug: "utme-questions-stars", q: "utme questions size:>100", sort: "stars" },
  { slug: "neco-questions-stars", q: "neco questions size:>80", sort: "stars" },
  { slug: "post-utme-stars", q: "post utme size:>80", sort: "stars" },
  { slug: "nigeria-cbt-stars", q: "nigeria cbt size:>100", sort: "stars" },
  { slug: "jamb-questions-best", q: "jamb past questions", sort: "" },
  { slug: "waec-questions-best", q: "waec past questions", sort: "" },
  { slug: "neco-questions-best", q: "neco past questions", sort: "" },
  { slug: "wassce-questions-best", q: "wassce past questions", sort: "" },
  { slug: "post-utme-questions-best", q: "post utme past questions", sort: "" },
  { slug: "aloc-jamb-best", q: "aloc jamb", sort: "" },
  // Wave 3: subject-specific, university Post-UTME, WASSCE, JUPEB, IJMB, GCE queries
  { slug: "jamb-physics", q: "jamb physics", sort: "" },
  { slug: "jamb-chemistry", q: "jamb chemistry", sort: "" },
  { slug: "jamb-biology", q: "jamb biology", sort: "" },
  { slug: "jamb-mathematics", q: "jamb mathematics", sort: "" },
  { slug: "jamb-english", q: "jamb english", sort: "" },
  { slug: "jamb-economics", q: "jamb economics", sort: "" },
  { slug: "jamb-government", q: "jamb government", sort: "" },
  { slug: "jamb-commerce", q: "jamb commerce", sort: "" },
  { slug: "jamb-accounting", q: "jamb accounting", sort: "" },
  { slug: "jamb-geography", q: "jamb geography", sort: "" },
  { slug: "jamb-literature", q: "jamb literature", sort: "" },
  { slug: "jamb-crs", q: "jamb crs OR crk", sort: "" },
  { slug: "waec-physics", q: "waec physics", sort: "" },
  { slug: "waec-chemistry", q: "waec chemistry", sort: "" },
  { slug: "waec-biology", q: "waec biology", sort: "" },
  { slug: "waec-mathematics", q: "waec mathematics", sort: "" },
  { slug: "waec-english", q: "waec english", sort: "" },
  { slug: "waec-economics", q: "waec economics", sort: "" },
  { slug: "waec-government", q: "waec government", sort: "" },
  { slug: "wassce-past-questions-all", q: "wassce past questions", sort: "updated" },
  { slug: "wassce-pasco", q: "wassce pasco", sort: "" },
  { slug: "ghana-wassce", q: "ghana wassce questions", sort: "" },
  { slug: "oau-post-utme", q: "oau post utme", sort: "" },
  { slug: "unilag-post-utme", q: "unilag post utme", sort: "" },
  { slug: "unilorin-post-utme", q: "unilorin post utme", sort: "" },
  { slug: "uniben-post-utme", q: "uniben post utme", sort: "" },
  { slug: "ui-post-utme", q: "university of ibadan post utme", sort: "" },
  { slug: "unn-post-utme", q: "unn post utme", sort: "" },
  { slug: "abu-post-utme", q: "abu zaria post utme", sort: "" },
  { slug: "futa-post-utme", q: "futa post utme", sort: "" },
  { slug: "lasu-post-utme", q: "lasu post utme", sort: "" },
  { slug: "jupeb-past-questions", q: "jupeb past questions", sort: "" },
  { slug: "ijmb-past-questions", q: "ijmb past questions", sort: "" },
  // Wave 6: JUPEB/IJMB/NABTEB/NCEE/WAEC-theory discovery queries
  { slug: "jupeb-questions-big", q: "jupeb questions size:>40", sort: "" },
  { slug: "ijmb-questions-best", q: "ijmb questions", sort: "" },
  { slug: "nabteb-past-questions-best", q: "nabteb past questions", sort: "" },
  { slug: "ncee-past-questions", q: "common entrance past questions nigeria", sort: "" },
  { slug: "waec-theory-questions-best", q: "waec theory questions", sort: "" },
  { slug: "post-utme-past-questions-best", q: "post utme past questions nigeria", sort: "" },
  { slug: "myschool-scraper-pq", q: "myschool past questions", sort: "" },
  { slug: "neco-ssce-questions", q: "neco ssce questions", sort: "" },
  { slug: "nigeria-cbt-questions", q: "nigeria cbt questions", sort: "" },
];

const GITHUB_CODE_DISCOVERY_QUERIES: Array<{ slug: string; q: string }> = [
  { slug: "jamb-waec-options", q: '"jamb" "waec" "options" extension:json' },
  { slug: "waec-question-option", q: '"waec" "question" "option" extension:json' },
  { slug: "jamb-question-options", q: '"jamb" "question" "options" extension:json' },
  { slug: "utme-question-options", q: '"utme" "question" "options" extension:json' },
  { slug: "ssce-question-options", q: '"ssce" "question" "options" extension:json' },
  { slug: "neco-question-options", q: '"neco" "question" "options" extension:json' },
  { slug: "wassce-question-options", q: '"wassce" "question" "options" extension:json' },
  { slug: "post-utme-options", q: '"post-utme" "question" "options" extension:json' },
  { slug: "past-questions-options", q: '"past questions" "options" extension:json' },
  { slug: "jamb-examtype-json", q: '"examtype" "jamb" extension:json' },
  { slug: "waec-examtype-json", q: '"examtype" "waec" extension:json' },
  { slug: "jamb-question-csv", q: '"jamb" "option_a" extension:csv' },
  { slug: "waec-question-csv", q: '"waec" "option_a" extension:csv' },
  { slug: "jamb-sql-dump", q: '"INSERT INTO" "jamb" "option" extension:sql' },
  { slug: "waec-sql-dump", q: '"INSERT INTO" "waec" "option" extension:sql' },
  { slug: "jupeb-question-options", q: '"jupeb" "question" extension:json' },
  { slug: "ijmb-question-options", q: '"ijmb" "question" extension:json' },
  { slug: "nabteb-question-options", q: '"nabteb" "question" extension:json' },
];

const DISCOVERY_EXCLUDED_REPOS =
  /exam-vault-pipeline|rila-jamb-cbt|hm-rag|nyt_crosswords|examtopics-data|autosdk|yc-oss|sifter-skillup|educationusa|oshituo-web\/cbt-elite|kolaw12\/ai-quiz-generator|tonyywang\/jambalaya|ollybanty\/examprep-ng-backend/i;

const DISCOVERY_EXCLUDED_DESC_REGEX =
  /\b(?:auto[- ]?generated|ai[- ]?generated|synthetic\s+question|rag\s+system\s+for\s+generat|wikipedia\s+question\s+answering)\b/i;

const DISCOVERY_EXCLUDED_PATHS =
  /(?:^|\/)(?:node_modules|vendor|dist|dev-dist|build|\.next|\.git|\.github|\.vscode|ios|android\/gradle|__pycache__|coverage|locales?|i18n|videomme|mmlu|gsm8k|squad|hotpotqa|outputs_web|benchmarks?|cbt-question-generator|plab(?:_one)?|ielts(?:-[a-z]+)?|sat-(?:math|reading)|gre|gmat|toefl|bece)\b|(?:^|[/_-])jss[123](?:[/_-]|$)|(?:package(?:-lock)?|composer|tsconfig|eslint|prettier|firebase|vercel|manifest|schema|swagger|openapi|metadata|brochure|syllabus|audit|config|settings|lock)\.json$/i;

const NIGERIAN_EXAM_DOMAIN_REGEX =
  /\b(?:jamb|utme|waec|wassce|neco|ssce|nabteb|jupeb|ijmb|ncee|post[-_\s]?utme|putme|aloc|myschool|passnownow|exampadi|unilag|uniben|unilorin|unical|oau|futa|futo|abu\s+zaria|nigeria[n]?|naija)\b/i;

const NON_EXAM_STEM_REGEX =
  /\b(?:in (?:this|the) video|the video clip|watching the video|in the audio clip|shown in the video|during the video|from the video)\b/i;

const SYNTHETIC_AI_AUTHOR_REGEX =
  /\b(?:openai|gpt-?3|gpt-?4|gpt-?oss|chatgpt|claude|anthropic|gemini|llama|deepseek|mistral|qwen|ai[-_\s]?generated|synthetic)\b/i;

function sanitizeLatexOcrArtifacts(str: string): string {
  return str
    .replace(/\\?extbf\{([^{}]*)\}/g, "**$1**")
    .replace(/\\?extit\{([^{}]*)\}/g, "*$1*")
    .replace(/\$\\?o\s*\$/g, "→")
    .replace(/\u2028|\u2029/g, "\n")
    .replace(/\uFFFD/g, "")
    .trim();
}

function renderDataTableToMarkdown(raw: any): string | null {
  if (!raw || typeof raw !== "object") return null;
  const headers: string[] = Array.isArray(raw.headers)
    ? raw.headers.map((h: unknown) => String(h ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim())
    : [];
  const rows: string[][] = Array.isArray(raw.rows)
    ? raw.rows
        .filter((r: unknown) => Array.isArray(r))
        .map((r: unknown[]) =>
          r.map((cell) => String(cell ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim())
        )
    : [];
  if (headers.length === 0 || rows.length === 0) return null;
  const width = Math.max(headers.length, ...rows.map((r) => r.length));
  const pad = (arr: string[]) => {
    const copy = arr.slice(0, width);
    while (copy.length < width) copy.push("");
    return copy;
  };
  const lines = [
    `| ${pad(headers).join(" | ")} |`,
    `| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
    ...rows.slice(0, 120).map((r) => `| ${pad(r).join(" | ")} |`),
  ];
  return lines.join("\n");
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
    business: "COM",
    businessmanagement: "COM",
    businessstudies: "COM",
    sociology: "SOC",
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
    civiledu: "CIV",
    civiceducation: "CIV",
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
    arb: "ARB",
    arabic: "ARB",
    mus: "MUS",
    music: "MUS",
    art: "ART",
    fineart: "ART",
    visualart: "ART",
    phe: "PHE",
    mkt: "MKT",
    marketing: "MKT",
    tdr: "TDR",
    fdn: "FDN",
    hmg: "HMG",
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

function isSyntheticAiItem(src: any): boolean {
  const authorFields = [
    src?.written_by,
    src?.generated_by,
    src?.checked_by,
    src?.model,
    src?.generator,
    src?.source,
  ]
    .filter((v) => typeof v === "string")
    .join(" ");
  return Boolean(authorFields && SYNTHETIC_AI_AUTHOR_REGEX.test(authorFields));
}

function buildGithubRawBaseUrls(owner: string, repo: string, branch: string, relPath: string): string[] {
  const root = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/`;
  const parts = relPath.split("/").filter(Boolean);
  parts.pop(); // drop filename
  const out: string[] = [];
  if (parts.length > 0) {
    out.push(`${root}${parts.map((s) => encodeURIComponent(s)).join("/")}/`);
  }
  if (parts.length > 1) {
    out.push(`${root}${parts.slice(0, -1).map((s) => encodeURIComponent(s)).join("/")}/`);
  }
  if (!out.includes(root)) out.push(root);
  return out;
}

function resolveImageCandidates(rawCandidates: string[], rawBaseUrls: string[] = []): string[] {
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const rawVal of rawCandidates) {
    const cleaned = rawVal.trim();
    if (!cleaned || /^(?:none|null|n\/a|false|undefined|-)$/i.test(cleaned)) continue;
    if (cleaned.startsWith("data:")) continue;
    if (/^https?:\/\//i.test(cleaned)) {
      if (!seen.has(cleaned)) {
        seen.add(cleaned);
        resolved.push(cleaned);
      }
      continue;
    }
    if (cleaned.startsWith("//")) {
      const abs = `https:${cleaned}`;
      if (!seen.has(abs)) {
        seen.add(abs);
        resolved.push(abs);
      }
      continue;
    }
    // Relative asset path inside a GitHub repo (e.g. "images/jambpro_physics_abc.png")
    if (rawBaseUrls.length > 0 && /\.(?:png|jpe?g|webp|gif|svg|bmp)(?:[?#].*)?$/i.test(cleaned)) {
      const rel = cleaned.replace(/^\/+/, "");
      for (const base of rawBaseUrls) {
        try {
          const abs = new URL(rel, base).toString();
          if (!seen.has(abs)) {
            seen.add(abs);
            resolved.push(abs);
          }
        } catch {
          // ignore malformed relative path
        }
      }
    }
  }
  return resolved.slice(0, 6);
}

export function normalizeArbitraryJsonItem(
  item: any,
  sourcePrefix: string,
  idx: number,
  fallbackSubject = "ENG",
  fallbackExam = "JAMB",
  optionsConfig: { requireMcq?: boolean; rawBaseUrls?: string[] } = {}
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

  if (isSyntheticAiItem(src)) return null;

  const rawStem = sanitizeLatexOcrArtifacts(
    String(
      src.question ??
        src.Question ??
        src.stem_text ??
        src.question_text ??
        src.stem ??
        src.q ??
        src.questionText ??
        src.prompt ??
        src.body ??
        src.text ??
        ""
    ).trim()
  );
  if (!rawStem || rawStem.length < 6 || /\*{2,}\s*incomplete\b/i.test(rawStem)) return null;
  if (NON_EXAM_STEM_REGEX.test(rawStem)) return null;
  let stemMd =
    /<[a-z][\s\S]*>|\\[\(\[]/i.test(rawStem) ? cleanHtmlFragmentToMd(rawStem) : rawStem;
  if (stemMd.trim().length < 6 || /\*{2,}\s*incomplete\b/i.test(stemMd)) return null;
  const dataTableMd = renderDataTableToMarkdown(src.dataTable ?? src.data_table);
  if (dataTableMd) {
    stemMd = `${stemMd.trim()}\n\n${dataTableMd}`;
  }

  const options: Array<{ key: string; textMd: string }> = [];
  const letters = ["A", "B", "C", "D", "E"];
  // Some banks (e.g. ogunmuyiwajonathan/jamb-utme-prep-offline alocpack JSON)
  // store choices under a singular `option: {a,b,c,d}` object. Prefer whichever
  // candidate actually carries options so an empty `options: []` default never
  // shadows the populated `option` object.
  let rawOpts: any = null;
  for (const cand of [src.options, src.Options, src.choices, src.option, src.Option]) {
    if (cand === null || cand === undefined) continue;
    const isEmpty =
      (Array.isArray(cand) && cand.length === 0) ||
      (!Array.isArray(cand) && typeof cand === "object" && Object.keys(cand).length === 0);
    if (isEmpty) {
      if (rawOpts === null) rawOpts = cand;
      continue;
    }
    rawOpts = cand;
    break;
  }
  let flagCorrectKey: string | null = null;

  if (Array.isArray(rawOpts)) {
    rawOpts.forEach((opt: any, i: number) => {
      if (i >= 5) return;
      const rawKey = typeof opt === "object" ? (opt?.key ?? opt?.label) : undefined;
      const optKey =
        rawKey && /^[A-Ea-e]$/.test(String(rawKey).trim())
          ? String(rawKey).trim().toUpperCase()
          : letters[i];
      const text =
        typeof opt === "string"
          ? opt
          : String(opt?.text ?? opt?.textMd ?? opt?.value ?? opt?.option ?? opt?.content ?? opt?.label ?? "");
      const cleaned = sanitizeLatexOcrArtifacts(
        cleanHtmlFragmentToMd(text.trim().replace(/^(?:[A-Ea-e][.):]\s*|\.\s*)/, ""))
      );
      if (cleaned) {
        options.push({ key: optKey, textMd: cleaned });
        if (typeof opt === "object" && (opt?.is_correct === true || opt?.isCorrect === true || opt?.correct === true)) {
          flagCorrectKey = optKey;
        }
      }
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
    for (const k of [
      "optionA",
      "optionB",
      "optionC",
      "optionD",
      "optionE",
      "OptionA",
      "OptionB",
      "OptionC",
      "OptionD",
      "OptionE",
      "option_a",
      "option_b",
      "option_c",
      "option_d",
      "option_e",
      "a",
      "b",
      "c",
      "d",
      "e",
    ]) {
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
    // Support OpenTDB-style { correct_answer: "...", incorrect_answers: [...] }
    if (options.length === 0 && Array.isArray(src.incorrect_answers) && src.correct_answer) {
      const combined = [String(src.correct_answer), ...src.incorrect_answers.map((v: any) => String(v ?? ""))]
        .map((s) => sanitizeLatexOcrArtifacts(cleanHtmlFragmentToMd(s.trim())))
        .filter(Boolean);
      const unique = Array.from(new Set(combined)).sort((a, b) => a.localeCompare(b));
      unique.slice(0, 5).forEach((val, i) => {
        options.push({ key: letters[i], textMd: val });
      });
    }
  }

  let answerKey: string | null = flagCorrectKey;
  const numericIdx =
    typeof src.answerIndex === "number"
      ? src.answerIndex
      : typeof src.correctIndex === "number"
        ? src.correctIndex
        : typeof src.correct_answer === "number"
          ? src.correct_answer
          : typeof src.correct === "number"
            ? src.correct
            : typeof src.answer === "number"
              ? src.answer
              : null;

  if (!answerKey && numericIdx !== null && letters[numericIdx]) {
    answerKey = letters[numericIdx];
  } else if (!answerKey) {
    const rawAns =
      src.correct_option ??
      src.correctOption ??
      src.CorrectOption ??
      src.correctOptionId ??
      src.correctAnswer ??
      src.correct_answer ??
      src.key ??
      src.answers ??
      src.answer ??
      src.Answer ??
      null;

    if (rawAns !== null && rawAns !== undefined) {
      const s = String(rawAns).trim().replace(/^[(\[]?([A-Ea-e])[)\].]$/, "$1");
      if (/^[A-Ea-e]$/.test(s)) {
        answerKey = s.toUpperCase();
      } else if (/^[0-4]$/.test(s) && typeof rawAns !== "string") {
        answerKey = letters[Number(s)] ?? null;
      } else {
        const strippedAns = sanitizeLatexOcrArtifacts(cleanHtmlFragmentToMd(s.replace(/^[A-Ea-e][.):]\s*/, "")));
        const matchedOpt = options.find((o) => o.textMd.toLowerCase() === strippedAns.toLowerCase());
        if (matchedOpt) answerKey = matchedOpt.key;
      }
    }
  }

  // An explicit empty `options: []` array is normal for essay/theory records;
  // only reject items that declare options but fail to parse at least two.
  const declaredOptionFields = [
    "optionA",
    "optionB",
    "optionC",
    "optionD",
    "OptionA",
    "OptionB",
    "OptionC",
    "OptionD",
    "option_a",
    "option_b",
    "option_c",
    "option_d",
    "a",
    "b",
    "c",
    "d",
  ];
  const hadRawOptionsField =
    (rawOpts !== null && !(Array.isArray(rawOpts) && rawOpts.length === 0)) ||
    Array.isArray(src.incorrect_answers) ||
    declaredOptionFields.some((k) => k in src && src[k] !== null && src[k] !== undefined && String(src[k]).trim() !== "");
  if (hadRawOptionsField && options.length < 2) {
    return null;
  }
  if (optionsConfig.requireMcq) {
    const distinctOpts = new Set(options.map((o) => o.textMd.trim().toLowerCase()));
    if (options.length < 3 || distinctOpts.size < 3) {
      return null;
    }
  }
  if (answerKey && /^[A-E]$/.test(answerKey) && options.length >= 2 && !options.some((o) => o.key === answerKey)) {
    answerKey = null;
  }

  const explicitSubj =
    src.subject ?? src.Subject ?? src.subject_id ?? src.subjectId ?? src.subjectSlug ?? src.subjectCode ?? src.subject_name ?? src.category;
  const subjectCode =
    (explicitSubj ? inferSubjectFromIdentifier(String(explicitSubj)) || normalizeSubjectCode(String(explicitSubj)) : "") ||
    (fallbackSubject ? normalizeSubjectCode(fallbackSubject) : "");
  if (!subjectCode) return null;

  // `type` is often "Objective"/"Essay" (paper type), NOT an exam body. Only
  // treat it as an exam body when it actually names an exam board/exam.
  const explicitExamField = Array.isArray(src.exam)
    ? src.exam[0]
    : (src.exam ??
      src.Exam ??
      src.exam_body ??
      src.examBody ??
      src.exam_type ??
      src.examType ??
      src.examtype ??
      src.board ??
      src.examination);
  const typeAsExam =
    typeof src.type === "string" &&
    /\b(?:jamb|utme|waec|wassce|ssce|neco|nabteb|jupeb|ijmb|ncee|post[-_\s]?utme|putme|bece|gce|sat|act|neet|jee|mmlu)\b/i.test(
      src.type
    )
      ? src.type
      : undefined;
  const rawExamField = explicitExamField ?? typeAsExam ?? fallbackExam;
  const { examBody, institutionCode } = normalizeExamBody(String(rawExamField ?? fallbackExam));

  const examYear = Number.parseInt(String(src.year ?? src.Year ?? src.exam_year ?? src.examYear ?? src.examyear ?? "0"), 10) || 0;
  const explanationRaw =
    src.explanation ??
    src.Explanation ??
    src.explanation_text ??
    src.text_explanation ??
    src.solution ??
    src.rationale ??
    src.modelAnswer ??
    src.model_answer ??
    src.modelAnswerMd ??
    null;
  const cleanedTopic = (src.topic ?? src.Topic)
    ? String(src.topic ?? src.Topic)
        .replace(/[\[\]'"\\]+/g, "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
    : "";
  const topicSlug = cleanedTopic ? `${subjectCode.toLowerCase()}/${cleanedTopic}` : null;

  const rawImgCandidates: string[] = [];
  // 1. Extract inline <img src="..."> from raw HTML stem BEFORE cleanHtmlFragmentToMd stripped tags
  const inlineImgRegex = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
  let imgMatch: RegExpExecArray | null;
  while ((imgMatch = inlineImgRegex.exec(rawStem)) !== null) {
    if (imgMatch[1]) rawImgCandidates.push(imgMatch[1]);
  }
  // 2. Extract from all known single-value and array image/diagram fields
  for (const field of [
    src.image,
    src.imageUrl,
    src.image_url,
    src.diagram,
    src.diagramUrl,
    src.diagram_url,
    src.img,
    src.img_url,
    src.picture,
    src.figure,
    src.media,
  ]) {
    if (typeof field === "string" && field.trim()) {
      rawImgCandidates.push(field.trim());
    }
  }
  for (const arrField of [src.images, src.diagrams, src.imageUrls, src.image_urls]) {
    if (Array.isArray(arrField)) {
      for (const el of arrField) {
        if (typeof el === "string" && el.trim()) rawImgCandidates.push(el.trim());
        else if (el && typeof el === "object" && typeof (el.url ?? el.src ?? el.path) === "string") {
          rawImgCandidates.push(String(el.url ?? el.src ?? el.path).trim());
        }
      }
    }
  }
  const imageUrls = resolveImageCandidates(rawImgCandidates, optionsConfig.rawBaseUrls);

  return {
    sourceId: `${sourcePrefix}:${src.id ?? src.num ?? src.n ?? src.number ?? idx}`,
    examBody,
    institutionCode,
    examYear,
    questionNumber:
      Number(src.num ?? src.n ?? src.number ?? src.questionNumber ?? src.question_main_number ?? src.display_order ?? idx + 1) ||
      idx + 1,
    subjectCode,
    paperType: options.length >= 2 ? "OBJ" : "THEORY",
    passageText: src.passage ?? src.passage_text ?? (src.hasPassage && src.section ? src.section : null),
    sectionInstruction: src.directive ?? src.instruction ?? src.section_instruction ?? (!src.hasPassage && typeof src.section === "string" && src.section.trim() ? src.section.trim() : null),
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
  if (Array.isArray(parsed)) {
    // Support paper-grouped arrays: [{ exam_body, subject, year, questions: [...] }]
    if (
      parsed.length > 0 &&
      typeof parsed[0] === "object" &&
      parsed[0] !== null &&
      Array.isArray(parsed[0].questions)
    ) {
      const flat: any[] = [];
      for (const paper of parsed) {
        if (!paper || !Array.isArray(paper.questions)) continue;
        const pExam = paper.exam_body ?? paper.exam ?? paper.board;
        const pSubj = paper.subject ?? paper.subject_id;
        const pYear = paper.year ?? paper.exam_year;
        for (const q of paper.questions) {
          if (q && typeof q === "object") {
            flat.push({
              ...q,
              exam: q.exam ?? q.exam_body ?? pExam,
              subject: q.subject ?? q.subject_id ?? pSubj,
              year: q.year ?? q.exam_year ?? pYear,
            });
          }
        }
      }
      return { items: flat };
    }
    return { items: parsed };
  }
  if (!parsed || typeof parsed !== "object") return { items: [] };

  const meta = parsed.meta && typeof parsed.meta === "object" ? parsed.meta : null;
  const topExam =
    typeof parsed.exam === "string"
      ? parsed.exam
      : typeof parsed.exam_body === "string"
        ? parsed.exam_body
        : typeof parsed.board === "string"
          ? parsed.board
          : typeof meta?.exam === "string"
            ? meta.exam
            : undefined;
  const topSubject =
    typeof parsed.subject === "string"
      ? parsed.subject
      : typeof parsed.subject_id === "string"
        ? parsed.subject_id
        : typeof meta?.subject === "string"
          ? meta.subject
          : undefined;
  const topYear =
    typeof parsed.year === "number"
      ? parsed.year
      : typeof meta?.year === "number"
        ? meta.year
        : undefined;

  // Support compact-v1 format (e.g., calix02-stack/UTME-HOST: bases + rows + passages + topic_questions)
  if (Array.isArray(parsed.bases) && Array.isArray(parsed.rows)) {
    const passageById = new Map<string, string>();
    if (Array.isArray(parsed.passages)) {
      for (const p of parsed.passages) {
        if (p?.id && (p?.passage_text || p?.text || p?.body)) {
          passageById.set(String(p.id), String(p.passage_text ?? p.text ?? p.body));
        }
      }
    }
    const topicById = new Map<string, string>();
    if (Array.isArray(parsed.topics)) {
      for (const t of parsed.topics) {
        if (t?.id && t?.name) topicById.set(String(t.id), String(t.name));
      }
    }

    const flat: any[] = [];
    for (const row of parsed.rows) {
      const base = typeof row?.b === "number" ? parsed.bases[row.b] : null;
      if (!base || typeof base !== "object") continue;
      const passage = row.passage_id ? passageById.get(String(row.passage_id)) ?? null : null;
      flat.push({
        ...base,
        id: row.id ?? base.id,
        year: row.year ?? base.year,
        display_order: row.display_order,
        topic: row.topic ?? base.topic,
        passage: passage ?? base.passage ?? null,
        subject: base.subject_id ?? base.subject_name ?? topSubject,
      });
    }
    if (Array.isArray(parsed.topic_questions)) {
      for (const tq of parsed.topic_questions) {
        if (!tq || typeof tq !== "object") continue;
        flat.push({
          ...tq,
          topic: tq.topic ?? (tq.topic_id ? topicById.get(String(tq.topic_id)) : undefined),
          subject: tq.subject ?? topSubject,
        });
      }
    }
    return { items: flat, topExam, topSubject, topYear };
  }

  for (const key of ["questions", "topic_questions", "exam_questions", "data", "items", "bank", "records", "pool"]) {
    if (Array.isArray(parsed[key]) && parsed[key].length > 0) {
      return { items: parsed[key], topExam, topSubject, topYear };
    }
  }

  // Support nested object map under parsed.questions (e.g. wisdom209/jamb_questions: { questions: { "1978": { "1": {...}, "2": {...} } } })
  if (parsed.questions && typeof parsed.questions === "object" && !Array.isArray(parsed.questions)) {
    const flat: any[] = [];
    for (const [k1, v1] of Object.entries(parsed.questions)) {
      if (!v1 || typeof v1 !== "object") continue;
      if (Array.isArray(v1)) {
        const ym = k1.match(/(19[789]\d|20[012]\d)/);
        const y = ym ? Number(ym[1]) : undefined;
        for (const q of v1) {
          if (q && typeof q === "object") flat.push({ ...q, year: q.year ?? y });
        }
      } else if ("question" in (v1 as Record<string, unknown>) || "stem" in (v1 as Record<string, unknown>)) {
        flat.push({ ...(v1 as Record<string, unknown>), id: (v1 as any).id ?? k1 });
      } else {
        const ym = k1.match(/(19[789]\d|20[012]\d)/);
        const y = ym ? Number(ym[1]) : undefined;
        for (const [k2, v2] of Object.entries(v1 as Record<string, unknown>)) {
          if (v2 && typeof v2 === "object" && !Array.isArray(v2)) {
            const obj = v2 as Record<string, unknown>;
            if ("question" in obj || "stem" in obj || "Question" in obj) {
              flat.push({
                ...obj,
                year: obj.year ?? y,
                num: obj.num ?? (Number.parseInt(k2, 10) || undefined),
                id: obj.id ?? `${k1}_${k2}`,
              });
            }
          }
        }
      }
    }
    if (flat.length > 0) {
      return { items: flat, topExam, topSubject, topYear };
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

  // Support year/exam-keyed multi-array maps (e.g. { "UTME - 2000": [...], "UTME - 2001": [...] })
  const bucketed: any[] = [];
  for (const [key, val] of Object.entries(parsed)) {
    if (!Array.isArray(val) || val.length === 0 || typeof val[0] !== "object" || val[0] === null) continue;
    const sample = val[0] as Record<string, unknown>;
    if (
      "question" in sample ||
      "stem" in sample ||
      "stem_text" in sample ||
      "options" in sample ||
      "choices" in sample ||
      "incorrect_answers" in sample
    ) {
      const ym = key.match(/(19[789]\d|20[012]\d)/);
      const bucketYear = ym ? Number(ym[1]) : undefined;
      const bucketExam = /neco/i.test(key)
        ? "NECO"
        : /waec|wassce/i.test(key)
          ? "WAEC"
          : /post/i.test(key)
            ? "POST_UTME"
            : /jamb|utme/i.test(key)
              ? "JAMB"
              : topExam;
      for (const q of val as any[]) {
        if (q && typeof q === "object") {
          bucketed.push({
            ...q,
            year: q.year ?? bucketYear,
            exam: q.exam ?? bucketExam,
          });
        }
      }
    }
  }
  if (bucketed.length > 0) {
    return { items: bucketed, topExam, topSubject, topYear };
  }

  return { items: [] };
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur.trim());
  return fields;
}

function parseCsvQuestions(csvText: string): any[] {
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z0-9_]+/g, "_"));
  const hasQuestionCol = headers.some((h) => /^(?:question|stem|question_text|prompt|text)$/.test(h));
  if (!hasQuestionCol) return [];

  const out: any[] = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = parseCsvLine(lines[i]);
    if (vals.length < 2) continue;
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      if (headers[c] && vals[c] !== undefined) obj[headers[c]] = vals[c];
    }
    out.push(obj);
  }
  return out;
}

function parseJsonlQuestions(jsonlText: string): any[] {
  const out: any[] = [];
  for (const line of jsonlText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") out.push(obj);
    } catch {
      // skip malformed line
    }
  }
  return out;
}

/**
 * Extracts valid JSON arrays assigned to JS/TS variables (`const X = [...]`, `export default [...]`)
 * by scanning balanced brackets safely without eval().
 */
function extractJsonArraysFromJs(jsText: string): any[] {
  const out: any[] = [];
  const startRegex = /(?:=|export\s+default)\s*\[/g;
  let m: RegExpExecArray | null;
  while ((m = startRegex.exec(jsText)) !== null) {
    const bracketStart = jsText.indexOf("[", m.index);
    if (bracketStart < 0) continue;
    let depth = 0;
    let inStr = false;
    let quote = "";
    let escaped = false;
    let endIdx = -1;
    for (let i = bracketStart; i < jsText.length; i++) {
      const ch = jsText[i];
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === quote) {
          inStr = false;
        }
      } else {
        if (ch === '"' || ch === "'") {
          inStr = true;
          quote = ch;
        } else if (ch === "[") {
          depth++;
        } else if (ch === "]") {
          depth--;
          if (depth === 0) {
            endIdx = i;
            break;
          }
        }
      }
    }
    if (endIdx > bracketStart + 2) {
      const slice = jsText.slice(bracketStart, endIdx + 1);
      if (/["']?(?:question|Question|stem|stem_text)["']?\s*:/.test(slice)) {
        try {
          const parsed = JSON.parse(slice);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (item && typeof item === "object") out.push(item);
            }
          }
        } catch {
          // Non-strict JS literal (unquoted keys / single quotes); regex fallback below will handle it
        }
      }
      startRegex.lastIndex = endIdx + 1;
    }
  }
  return out;
}

/**
 * Safely extracts year-bucketed or general question objects from JS/TS bundles like
 * `const PHYSICS={year_1978:[{question:"...",options:["..."]}],...}` without eval().
 */
function parseJsYearBundle(jsText: string): any[] {
  const jsonDirect = extractJsonArraysFromJs(jsText);
  if (jsonDirect.length > 0) return jsonDirect;

  const out: any[] = [];
  const yearRegex = /year_(\d{4})\s*:\s*\[/g;
  const markers: Array<{ year: number; start: number }> = [];
  let ym: RegExpExecArray | null;
  while ((ym = yearRegex.exec(jsText)) !== null) {
    markers.push({ year: Number(ym[1]), start: ym.index });
  }

  const qObjRegex =
    /\{[^{}]*?["']?(?:question|Question|stem|text)["']?\s*:\s*(["'])((?:\\.|(?!\1)[\s\S])*?)\1[^{}]*?["']?options["']?\s*:\s*\[([\s\S]*?)\][^{}]*?\}/g;
  const strItemRegex = /(["'])((?:\\.|(?!\1)[\s\S])*?)\1/g;

  const extractFromSlice = (slice: string, defaultYear?: number) => {
    qObjRegex.lastIndex = 0;
    let qm: RegExpExecArray | null;
    while ((qm = qObjRegex.exec(slice)) !== null) {
      const fullObj = qm[0];
      const question = qm[2].replace(/\\(["'\\])/g, "$1").trim();
      const optsRaw = qm[3];
      const options: string[] = [];
      strItemRegex.lastIndex = 0;
      let sm: RegExpExecArray | null;
      while ((sm = strItemRegex.exec(optsRaw)) !== null) {
        const txt = sm[2].replace(/\\(["'\\])/g, "$1").trim();
        if (txt) options.push(txt);
      }
      const ansMatch = fullObj.match(
        /["']?(?:correctAnswer|correct_answer|correctOption|answerIndex|answer|Answer)["']?\s*:\s*(?:(["'])((?:\\.|(?!\1)[\s\S])*?)\1|(\d))/
      );
      const answer = ansMatch ? (ansMatch[3] !== undefined ? Number(ansMatch[3]) : ansMatch[2]) : null;
      const yMatch = fullObj.match(/["']?year["']?\s*:\s*["']?(19[789]\d|20[012]\d)["']?/);
      const year = yMatch ? Number(yMatch[1]) : defaultYear;
      if (question.length >= 6 && options.length >= 2) {
        out.push({ question, options, answer, year, exam: "JAMB" });
      }
    }
  };

  if (markers.length > 0) {
    for (let i = 0; i < markers.length; i++) {
      const { year, start } = markers[i];
      const end = i + 1 < markers.length ? markers[i + 1].start : jsText.length;
      extractFromSlice(jsText.slice(start, end), year);
    }
  } else {
    extractFromSlice(jsText);
  }
  return out;
}

/**
 * Safely parses MySQL/PostgreSQL `CREATE TABLE` + `INSERT INTO ... VALUES (...),(...);` dumps
 * (such as the official ALOC SQL backup) without executing SQL.
 */
function parseMysqlInsertDump(sqlText: string): any[] {
  const tableColumns = new Map<string, string[]>();
  const createRegex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([a-zA-Z0-9_]+)[`"']?\s*\(([\s\S]*?)\)\s*(?:ENGINE|;)/gi;
  let cm: RegExpExecArray | null;
  while ((cm = createRegex.exec(sqlText)) !== null) {
    const tbl = cm[1].toLowerCase();
    const cols: string[] = [];
    for (const line of cm[2].split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || /^(?:PRIMARY|UNIQUE|KEY|INDEX|CONSTRAINT|FOREIGN|FULLTEXT)\b/i.test(trimmed)) continue;
      const colMatch = trimmed.match(/^[`"']?([a-zA-Z0-9_]+)[`"']?\s+/);
      if (colMatch) cols.push(colMatch[1]);
    }
    if (cols.length > 0) tableColumns.set(tbl, cols);
  }

  const out: any[] = [];
  const insertRegex = /INSERT\s+INTO\s+[`"']?([a-zA-Z0-9_]+)[`"']?(?:\s*\(([^)]+)\))?\s*VALUES\s*/gi;
  let im: RegExpExecArray | null;
  while ((im = insertRegex.exec(sqlText)) !== null) {
    const tbl = im[1].toLowerCase();
    const explicitCols = im[2]
      ? im[2].split(",").map((c) => c.trim().replace(/^[`"']|[`"']$/g, ""))
      : null;
    const cols = explicitCols ?? tableColumns.get(tbl);
    if (!cols || cols.length < 4) continue;

    const lowerCols = cols.map((c) => c.toLowerCase());
    const hasQuestionCol = lowerCols.some((c) => /^(?:question|question_text|stem|stem_text)$/.test(c));
    if (!hasQuestionCol) continue;

    const tableSubject = inferSubjectFromIdentifier(tbl);
    const hasSubjectCol = lowerCols.some((c) => /^(?:subject|subject_id|subject_name|subject_code)$/.test(c));
    // Strict gate: ignore non-academic trivia/app tables (e.g. entertainment, sport, fashion)
    if (!tableSubject && !hasSubjectCol) continue;

    // Scan tuples until terminating semicolon outside quotes
    let pos = insertRegex.lastIndex;
    const len = sqlText.length;
    while (pos < len) {
      while (pos < len && /[\s,]/.test(sqlText[pos])) pos++;
      if (pos >= len || sqlText[pos] === ";") break;
      if (sqlText[pos] !== "(") {
        pos++;
        continue;
      }
      pos++; // skip '('
      const values: Array<string | number | null> = [];
      let fieldVal = "";
      let inStr = false;
      let isQuoted = false;
      while (pos < len) {
        const ch = sqlText[pos];
        if (inStr) {
          if (ch === "\\" && pos + 1 < len) {
            const nxt = sqlText[pos + 1];
            if (nxt === "n") fieldVal += "\n";
            else if (nxt === "r") fieldVal += "\r";
            else if (nxt === "t") fieldVal += "\t";
            else fieldVal += nxt;
            pos += 2;
          } else if (ch === "'" && sqlText[pos + 1] === "'") {
            fieldVal += "'";
            pos += 2;
          } else if (ch === "'") {
            inStr = false;
            pos++;
          } else {
            fieldVal += ch;
            pos++;
          }
        } else {
          if (ch === "'") {
            inStr = true;
            isQuoted = true;
            pos++;
          } else if (ch === "," || ch === ")") {
            if (isQuoted) {
              values.push(fieldVal);
            } else {
              const raw = fieldVal.trim();
              if (!raw || raw.toUpperCase() === "NULL") values.push(null);
              else if (/^-?\d+(?:\.\d+)?$/.test(raw)) values.push(Number(raw));
              else values.push(raw);
            }
            fieldVal = "";
            isQuoted = false;
            pos++;
            if (ch === ")") break;
          } else {
            fieldVal += ch;
            pos++;
          }
        }
      }

      if (values.length === cols.length) {
        const rowObj: Record<string, unknown> = {};
        for (let c = 0; c < cols.length; c++) {
          rowObj[cols[c]] = values[c];
        }
        if (tableSubject && !rowObj.subject) {
          rowObj.subject = tableSubject;
        }
        rowObj.id = `${tbl}_${rowObj.id ?? out.length}`;
        out.push(rowObj);
      }
    }
    insertRegex.lastIndex = pos + 1;
  }

  return out;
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

/**
 * Parses strict "Q1. [ID 123] stem ... A. ... Answer: A - ... Type: obj
 * Explanation: ..." text dumps (JAMB subject banks). Returns normalizer-ready raw items.
 */
export function parseStructuredTxtQuestionBank(text: string): any[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: any[] = [];
  let currentYear = 0;
  let cur: {
    id: string;
    year: number;
    stemLines: string[];
    options: Map<string, string>;
    lastOptionKey: string | null;
    answer: string | null;
    type: string | null;
    explanationLines: string[];
    inExplanation: boolean;
  } | null = null;

  const flush = () => {
    if (!cur) return;
    const optionKeys = Array.from(cur.options.keys()).sort();
    const options = optionKeys.map((k) => cur!.options.get(k) ?? "").filter(Boolean);
    const stem = cur.stemLines.join("\n").trim();
    if (stem.length >= 8 && options.length >= 2) {
      const item: any = {
        id: cur.id,
        question: stem,
        options,
        year: cur.year,
        type: cur.type || "obj",
      };
      if (cur.answer) item.answer = cur.answer;
      const explanation = cur.explanationLines.join("\n").trim();
      if (explanation) item.explanation = explanation;
      out.push(item);
    }
    cur = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\u00a0/g, " ");

    const yearMatch = line.match(/^\s*JAMB\s*[-–—]\s*((?:19|20)\d{2})\b/i);
    if (yearMatch) {
      flush();
      currentYear = Number.parseInt(yearMatch[1], 10);
      continue;
    }

    const qMatch = line.match(/^Q(\d+)\.\s*\[ID\s+(\d+)\]\s*(.*)$/);
    if (qMatch) {
      flush();
      cur = {
        id: qMatch[2],
        year: currentYear,
        stemLines: qMatch[3] ? [qMatch[3].trim()] : [],
        options: new Map<string, string>(),
        lastOptionKey: null,
        answer: null,
        type: null,
        explanationLines: [],
        inExplanation: false,
      };
      continue;
    }

    if (!cur) continue;

    if (/^\s*[=\-]{10,}\s*$/.test(line)) continue;

    if (cur.inExplanation) {
      const t = line.trim();
      if (t) cur.explanationLines.push(t);
      continue;
    }

    const explMatch = line.match(/^\s*Explanation:\s*(.*)$/i);
    if (explMatch) {
      cur.inExplanation = true;
      cur.lastOptionKey = null;
      if (explMatch[1].trim()) cur.explanationLines.push(explMatch[1].trim());
      continue;
    }

    const ansMatch = line.match(/^\s*Answer:\s*([A-E])\b/i);
    if (ansMatch) {
      cur.answer = ansMatch[1].toUpperCase();
      cur.lastOptionKey = null;
      continue;
    }

    const typeMatch = line.match(/^\s*Type:\s*([A-Za-z]+)/i);
    if (typeMatch) {
      cur.type = typeMatch[1].toLowerCase();
      cur.lastOptionKey = null;
      continue;
    }

    const optMatch = line.match(/^\s+([A-E])\.\s*(.*)$/);
    if (optMatch) {
      const key = optMatch[1].toUpperCase();
      const val = optMatch[2].trim();
      cur.options.set(key, val);
      cur.lastOptionKey = key;
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) continue;

    if (cur.options.size === 0) {
      cur.stemLines.push(trimmed);
    } else if (cur.lastOptionKey) {
      const prev = cur.options.get(cur.lastOptionKey) ?? "";
      cur.options.set(cur.lastOptionKey, `${prev} ${trimmed}`.trim());
    }
  }

  flush();
  return out;
}

function inferMetaFromRepoPath(
  filePath: string,
  allowDefaultSubject = true,
  defaultExam = "JAMB"
): { subject: string; exam: string; year: number } {
  const lower = filePath.toLowerCase();
  const baseFile = filePath.split("/").pop() ?? "";
  const yearMatch = baseFile.match(/(19[789]\d|20[012]\d)/) ?? lower.match(/(19[789]\d|20[012]\d)/);
  const year = yearMatch ? Number.parseInt(yearMatch[1], 10) : 0;

  let exam = defaultExam;
  if (/\bijmb\b/.test(lower)) exam = "IJMB";
  else if (/\bjupeb\b/.test(lower)) exam = "JUPEB";
  else if (/\bnabteb\b/.test(lower)) exam = "NABTEB";
  else if (/\bncee\b/.test(lower) || lower.includes("common-entrance") || lower.includes("common_entrance")) {
    exam = "NCEE";
  } else if (lower.includes("neco") || /^nques/i.test(baseFile)) exam = "NECO";
  else if (lower.includes("waec") || lower.includes("wassce") || /^(?:wques|questions[a-z]+\d{4})/i.test(baseFile)) {
    exam = "WAEC";
  } else if (lower.includes("faculty") || lower.includes("putme") || lower.includes("post")) {
    exam = "POST_UTME";
  } else if (lower.includes("jamb") || lower.includes("utme")) {
    exam = "JAMB";
  }

  const baseName = baseFile
    .replace(/\.(?:min\.js|json|jsonl|csv|py|js|ts|txt)$/i, "")
    .replace(/^(?:jamb|waec|neco|mock|questions)[-_]/i, "")
    .replace(/^\d+_/, "")
    .replace(/[-_]p(?:aper)?\d+$/i, "");

  let subject = inferSubjectFromIdentifier(baseName);

  if (!subject) {
    const segments = lower.split(/[\/\-_.]+/);
    for (const seg of segments) {
      if (
        [
          "jamb",
          "waec",
          "neco",
          "wassce",
          "utme",
          "jupeb",
          "ijmb",
          "nabteb",
          "ncee",
          "json",
          "jsonl",
          "csv",
          "txt",
          "min",
          "js",
          "public",
          "data",
          "banks",
          "subject",
          "by",
          "uploaded",
          "apps",
          "server",
          "exams",
          "py",
          "src",
          "questions",
          "mock",
          "assets",
          "scraper",
          "past",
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

  return { subject: subject || (allowDefaultSubject ? "ENG" : ""), exam, year };
}

function buildGithubApiHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ExamVaultHarvester/4.0",
  };
  if (process.env.GH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  }
  return headers;
}

async function fetchGithubRepoTreeFiles(target: GithubTreeRepoTarget): Promise<string[]> {
  const headers = buildGithubApiHeaders();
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
        if (target.pathPrefix && !node.path.startsWith(target.pathPrefix)) return false;
        if (target.excludedPathRegex && target.excludedPathRegex.test(node.path)) return false;
        const base = node.path.split("/").pop() ?? "";
        return target.allowedFilenameRegex.test(base);
      })
      .map((n) => n.path);
  }

  console.warn(`[GitHubTree] Could not list ${target.owner}/${target.repo} on main or master.`);
  return [];
}

export function parseRawTextByExtension(
  relPath: string,
  text: string,
  fileCursorKey: string,
  inferred: { subject: string; exam: string; year: number },
  options: { isPythonDictLiteral?: boolean; requireMcq?: boolean; rawBaseUrls?: string[] } = {}
): RawHarvestedQuestion[] {
  const lowerPath = relPath.toLowerCase();
  const normalized: RawHarvestedQuestion[] = [];
  const normOpts = { requireMcq: options.requireMcq, rawBaseUrls: options.rawBaseUrls };

  if (options.isPythonDictLiteral || lowerPath.endsWith(".py")) {
    const parsedPy = parseVariableScopedPythonBundle(text, fileCursorKey);
    if (parsedPy.questions.length > 0) {
      for (const q of parsedPy.questions) {
        if (!options.requireMcq || q.options.length >= 3) normalized.push(q);
      }
      return normalized;
    }
    const fallbackDicts = parsePythonQuestionDicts(text);
    fallbackDicts.forEach((item, idx) => {
      const enriched = inferred.year && !item.year ? { ...item, year: inferred.year } : item;
      const q = normalizeArbitraryJsonItem(
        enriched,
        fileCursorKey,
        idx,
        inferred.subject,
        item.type ?? inferred.exam,
        normOpts
      );
      if (q) normalized.push(q);
    });
    return normalized;
  }

  if (lowerPath.endsWith(".min.js") || lowerPath.endsWith(".js") || lowerPath.endsWith(".ts")) {
    const jsItems = parseJsYearBundle(text);
    jsItems.forEach((item, idx) => {
      const q = normalizeArbitraryJsonItem(
        item,
        fileCursorKey,
        idx,
        inferred.subject,
        item.exam ?? inferred.exam,
        normOpts
      );
      if (q) normalized.push(q);
    });
    return normalized;
  }

  if (lowerPath.endsWith(".sql")) {
    const sqlItems = parseMysqlInsertDump(text);
    sqlItems.forEach((item, idx) => {
      const q = normalizeArbitraryJsonItem(
        item,
        fileCursorKey,
        idx,
        "",
        item.examtype ?? item.exam ?? inferred.exam,
        normOpts
      );
      if (q) normalized.push(q);
    });
    return normalized;
  }

  if (lowerPath.endsWith(".csv")) {
    const csvItems = parseCsvQuestions(text);
    csvItems.forEach((item, idx) => {
      const enriched = inferred.year && !item.year ? { ...item, year: inferred.year } : item;
      const q = normalizeArbitraryJsonItem(
        enriched,
        fileCursorKey,
        idx,
        inferred.subject,
        inferred.exam,
        normOpts
      );
      if (q) normalized.push(q);
    });
    return normalized;
  }

  if (lowerPath.endsWith(".jsonl") || lowerPath.endsWith(".ndjson")) {
    const jsonlItems = parseJsonlQuestions(text);
    jsonlItems.forEach((item, idx) => {
      const enriched = inferred.year && !item.year ? { ...item, year: inferred.year } : item;
      const q = normalizeArbitraryJsonItem(
        enriched,
        fileCursorKey,
        idx,
        inferred.subject,
        inferred.exam,
        normOpts
      );
      if (q) normalized.push(q);
    });
    return normalized;
  }

  if (lowerPath.endsWith(".txt")) {
    const txtItems = parseStructuredTxtQuestionBank(text);
    txtItems.forEach((item, idx) => {
      const q = normalizeArbitraryJsonItem(
        item,
        fileCursorKey,
        idx,
        inferred.subject,
        inferred.exam,
        normOpts
      );
      if (q) normalized.push(q);
    });
    return normalized;
  }

  // Default: JSON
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
      ext.topExam ?? inferred.exam,
      normOpts
    );
    if (q) normalized.push(q);
  });

  return normalized;
}

interface DiscoveredRepoInfo {
  fullName: string;
  defaultBranch: string;
  description: string;
  sizeKb: number;
}

const SEARCH_RESCAN_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

function isSearchCursorWaitingForRetry(existing: CrawlCursorEntry | undefined, nowMs = Date.now()): boolean {
  if (!existing) return false;
  if (existing.status !== "blocked" && existing.status !== "asn_quarantined") return false;
  if (!existing.nextRetryAfter) return true;
  const retryMs = Date.parse(existing.nextRetryAfter);
  return !Number.isFinite(retryMs) || retryMs > nowMs;
}

function isCompletedSearchRescanDue(existing: CrawlCursorEntry, nowMs = Date.now()): boolean {
  if (existing.status !== "completed") return false;
  const updatedMs = Date.parse(existing.updatedAt);
  if (!Number.isFinite(updatedMs)) return true;
  return nowMs - updatedMs >= SEARCH_RESCAN_INTERVAL_MS;
}

async function blockGithubSearchCursor(
  cursorKey: string,
  existing: CrawlCursorEntry | undefined,
  page: number,
  lastError: string
): Promise<void> {
  await recordCursorBlock(
    {
      cursorKey,
      source: "github-datasets",
      subjectCode: "MULTI",
      examBody: "MULTI",
      nextPage: page,
      totalHarvested: existing?.totalHarvested ?? 0,
      lastError,
    },
    existing
  );
}

async function discoverExamReposPaginated(
  cursorMap: Map<string, CrawlCursorEntry>,
  completedKeys: Set<string>,
  deadlineEpochMs: number,
  maxNewRepos = 20
): Promise<{ repos: DiscoveredRepoInfo[]; hasMoreSearchPages: boolean }> {
  const headers = buildGithubApiHeaders();
  const curatedRepoSet = new Set(
    TREE_REPO_TARGETS.map((t) => `${t.owner}/${t.repo}`.toLowerCase())
  );
  const found: DiscoveredRepoInfo[] = [];
  const seenRepos = new Set<string>();
  let hasMoreSearchPages = false;

  for (const qDef of GITHUB_REPO_DISCOVERY_QUERIES) {
    if (Date.now() >= deadlineEpochMs || found.length >= maxNewRepos) {
      hasMoreSearchPages = true;
      break;
    }

    const searchCursorKey = `gh-repo-search:${qDef.slug}`;
    const existing = cursorMap.get(searchCursorKey);
    if (isSearchCursorWaitingForRetry(existing, Date.now())) continue;

    let page = Math.max(1, existing?.nextPage ?? 1);
    if (existing?.status === "completed") {
      if (!isCompletedSearchRescanDue(existing, Date.now())) continue;
      page = 1; // periodic continuous discovery rescan
    }
    if (page > 10) {
      await upsertCursor({
        cursorKey: searchCursorKey,
        source: "github-datasets",
        subjectCode: "MULTI",
        examBody: "MULTI",
        nextPage: 1,
        totalHarvested: existing?.totalHarvested ?? 0,
        status: "completed",
        consecutiveBlocks: 0,
        nextRetryAfter: null,
        updatedAt: new Date().toISOString(),
      });
      continue;
    }

    const sortParam = qDef.sort === undefined ? "&sort=updated" : qDef.sort ? `&sort=${qDef.sort}` : "";
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(qDef.q)}${sortParam}&per_page=25&page=${page}`;
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        console.warn(`[GitHubDiscovery] Repo search rate-limited (HTTP ${res.status}) on ${qDef.slug} — parking cursor.`);
        await blockGithubSearchCursor(searchCursorKey, existing, page, `repo_search_http_${res.status}`);
        break;
      }
      if (!res.ok) {
        console.warn(`[GitHubDiscovery] Repo search ${qDef.slug} p.${page} returned HTTP ${res.status} — parking cursor.`);
        await blockGithubSearchCursor(searchCursorKey, existing, page, `repo_search_http_${res.status}`);
        continue;
      }

      const body = (await res.json()) as {
        items?: Array<{
          full_name?: string;
          default_branch?: string;
          description?: string | null;
          size?: number;
          fork?: boolean;
        }>;
      };
      const items = body.items ?? [];
      let addedFromQuery = 0;

      // Consume the entire page so advancing nextPage never drops trailing repositories
      for (const item of items) {
        const fullName = item.full_name ?? "";
        const lowerFull = fullName.toLowerCase();
        const desc = item.description ?? "";
        const sizeKb = Number(item.size ?? 0);
        if (!fullName || sizeKb < 8) continue;
        if (curatedRepoSet.has(lowerFull)) continue;
        if (DISCOVERY_EXCLUDED_REPOS.test(fullName)) continue;
        if (DISCOVERY_EXCLUDED_DESC_REGEX.test(desc)) continue;
        if (!NIGERIAN_EXAM_DOMAIN_REGEX.test(`${fullName} ${desc}`)) continue;

        const repoCursorKey = `gh-disc-repo:${fullName}:__ALL__`;
        if (completedKeys.has(repoCursorKey) || seenRepos.has(lowerFull)) continue;
        seenRepos.add(lowerFull);
        found.push({
          fullName,
          defaultBranch: item.default_branch || "main",
          description: desc,
          sizeKb,
        });
        addedFromQuery++;
      }

      const exhausted = items.length < 25 || page >= 10;
      await upsertCursor({
        cursorKey: searchCursorKey,
        source: "github-datasets",
        subjectCode: "MULTI",
        examBody: "MULTI",
        nextPage: exhausted ? 1 : page + 1,
        totalHarvested: (existing?.totalHarvested ?? 0) + addedFromQuery,
        status: exhausted ? "completed" : "active",
        consecutiveBlocks: 0,
        nextRetryAfter: null,
        updatedAt: new Date().toISOString(),
      });
      if (!exhausted) hasMoreSearchPages = true;

      await new Promise((r) => setTimeout(r, 1200));
    } catch (err) {
      console.warn(`[GitHubDiscovery] Repo search error on ${qDef.slug}:`, err);
      await blockGithubSearchCursor(searchCursorKey, existing, page, `repo_search_error:${String(err).slice(0, 100)}`);
    }
  }

  return { repos: found, hasMoreSearchPages };
}

async function discoverPublicGithubQuestionFiles(
  cursorMap: Map<string, CrawlCursorEntry>,
  completedKeys: Set<string>,
  deadlineEpochMs: number,
  maxCandidates = 25
): Promise<{ candidates: GithubSearchCandidate[]; hasMoreCodePages: boolean }> {
  const headers = buildGithubApiHeaders();
  const discovered: GithubSearchCandidate[] = [];
  const seen = new Set<string>();
  let hasMoreCodePages = false;
  let requestsMade = 0;
  const maxRequestsThisRun = 8;

  for (const qDef of GITHUB_CODE_DISCOVERY_QUERIES) {
    if (Date.now() >= deadlineEpochMs || discovered.length >= maxCandidates || requestsMade >= maxRequestsThisRun) {
      hasMoreCodePages = true;
      break;
    }

    const searchCursorKey = `gh-code-search:${qDef.slug}`;
    const existing = cursorMap.get(searchCursorKey);
    if (isSearchCursorWaitingForRetry(existing, Date.now())) continue;

    let page = Math.max(1, existing?.nextPage ?? 1);
    if (existing?.status === "completed") {
      if (!isCompletedSearchRescanDue(existing, Date.now())) continue;
      page = 1;
    }
    if (page > 10) {
      await upsertCursor({
        cursorKey: searchCursorKey,
        source: "github-datasets",
        subjectCode: "MULTI",
        examBody: "MULTI",
        nextPage: 1,
        totalHarvested: existing?.totalHarvested ?? 0,
        status: "completed",
        consecutiveBlocks: 0,
        nextRetryAfter: null,
        updatedAt: new Date().toISOString(),
      });
      continue;
    }

    const url = `https://api.github.com/search/code?q=${encodeURIComponent(qDef.q)}&per_page=30&page=${page}`;
    try {
      requestsMade++;
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        console.warn(`[GitHubDiscovery] Code search ${qDef.slug} HTTP ${res.status} — parking cursor and stopping code search for this run.`);
        await blockGithubSearchCursor(searchCursorKey, existing, page, `code_search_http_${res.status}`);
        break;
      }
      if (!res.ok) {
        console.warn(`[GitHubDiscovery] Code search ${qDef.slug} p.${page} returned HTTP ${res.status} — parking cursor.`);
        await blockGithubSearchCursor(searchCursorKey, existing, page, `code_search_http_${res.status}`);
        continue;
      }

      const body = (await res.json()) as {
        items?: Array<{
          path?: string;
          repository?: { full_name?: string; default_branch?: string; description?: string | null };
        }>;
      };
      const items = body.items ?? [];
      let added = 0;

      for (const item of items) {
        const fullName = item.repository?.full_name ?? "";
        const relPath = item.path ?? "";
        const desc = item.repository?.description ?? "";
        if (!fullName || !relPath || !/\.(?:json|jsonl|csv|sql|js|ts|txt)$/i.test(relPath)) continue;
        if (DISCOVERY_EXCLUDED_REPOS.test(fullName) || DISCOVERY_EXCLUDED_PATHS.test(relPath)) continue;
        if (!NIGERIAN_EXAM_DOMAIN_REGEX.test(`${fullName} ${desc} ${relPath}`)) continue;

        const cursorKey = `gh-search:${fullName}:${relPath}`;
        if (completedKeys.has(cursorKey) || seen.has(cursorKey)) continue;
        seen.add(cursorKey);
        discovered.push({
          fullName,
          defaultBranch: item.repository?.default_branch || "main",
          path: relPath,
        });
        added++;
        if (discovered.length >= maxCandidates) break;
      }

      const exhausted = items.length < 30 || page >= 10;
      await upsertCursor({
        cursorKey: searchCursorKey,
        source: "github-datasets",
        subjectCode: "MULTI",
        examBody: "MULTI",
        nextPage: exhausted ? 1 : page + 1,
        totalHarvested: (existing?.totalHarvested ?? 0) + added,
        status: exhausted ? "completed" : "active",
        consecutiveBlocks: 0,
        nextRetryAfter: null,
        updatedAt: new Date().toISOString(),
      });
      if (!exhausted) hasMoreCodePages = true;

      // GitHub /search/code enforces 10 requests/minute -> 6.5s spacing avoids HTTP 429
      await new Promise((r) => setTimeout(r, 6500));
    } catch (err) {
      console.warn(`[GitHubDiscovery] Code search error on ${qDef.slug}:`, err);
      await blockGithubSearchCursor(searchCursorKey, existing, page, `code_search_error:${String(err).slice(0, 100)}`);
    }
  }
  return { candidates: discovered, hasMoreCodePages };
}

export async function harvestGithubDatasets(
  ingestor: VaultIngestor,
  deadlineEpochMs = Date.now() + 50 * 60 * 1000
) {
  const cursors = await loadCursors();
  const cursorMap = new Map(cursors.map((c) => [c.cursorKey, c]));
  const completedKeys = new Set(cursors.filter((c) => c.status === "completed").map((c) => c.cursorKey));

  let fetched = 0;
  let newCanonical = 0;
  let clonesLinked = 0;
  let keyConflicts = 0;
  let hasMoreWork = false;

  // 1. Curated Direct Seed JSONs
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
      console.log(
        `[GitHubDataset] ${src.cursorKey}: ${normalized.length} Qs (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
      );
    } catch (err) {
      console.warn(`[GitHubDataset] Failed ${src.cursorKey}:`, err);
    }
  }

  // 2. Variable-Scoped Python Master Bundle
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

  // 3. Curated High-Yield Multi-File Repository Tree Crawlers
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
        const res = await fetch(rawUrl, { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) continue;
        const text = await res.text();
        const inferred = inferMetaFromRepoPath(relPath, true, target.defaultExam ?? "JAMB");
        const normalized = parseRawTextByExtension(relPath, text, fileCursorKey, inferred, {
          isPythonDictLiteral: target.isPythonDictLiteral,
          requireMcq: target.requireMcq,
          rawBaseUrls: buildGithubRawBaseUrls(target.owner, target.repo, target.branch, relPath),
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
        if (normalized.length > 0) {
          console.log(
            `[GitHubTree] ${target.owner}/${target.repo}/${relPath}: ${normalized.length} Qs (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
          );
        }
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

  // 4A. Paginated Autonomous GitHub Repository Discovery + Full-Tree Crawl (Strict Nigerian Exam Gate)
  const { repos: discoveredRepos, hasMoreSearchPages } = await discoverExamReposPaginated(
    cursorMap,
    completedKeys,
    deadlineEpochMs,
    35
  );
  if (hasMoreSearchPages) hasMoreWork = true;
  if (discoveredRepos.length > 0) {
    console.log(
      `[GitHubDiscRepo] Crawling ${discoveredRepos.length} newly discovered Nigerian exam repo(s)...`
    );
  }

  for (const repoInfo of discoveredRepos) {
    if (Date.now() >= deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }
    const [owner, repo] = repoInfo.fullName.split("/");
    if (!owner || !repo) continue;

    const repoDoneKey = `gh-disc-repo:${repoInfo.fullName}:__ALL__`;
    const candidateFiles = await fetchGithubRepoTreeFiles({
      cursorKeyPrefix: `gh-disc:${repoInfo.fullName}`,
      owner,
      repo,
      branch: repoInfo.defaultBranch,
      pathPrefix: "",
      allowedFilenameRegex: /\.(?:json|jsonl|csv|py|js|ts|sql|txt)$/i,
      excludedPathRegex: DISCOVERY_EXCLUDED_PATHS,
    });

    const filteredFiles = candidateFiles
      .filter((p) => !DISCOVERY_EXCLUDED_PATHS.test(p))
      .filter((p) => {
        if (/\.(?:js|ts)$/i.test(p) && !/(?:data|question|past|bank|aloc|_500|_1000|jamb|waec|neco|jupeb|ijmb|nabteb)/i.test(p)) {
          return false;
        }
        return /(?:question|exam|past|jamb|waec|neco|wassce|utme|putme|aloc|bank|quiz|cbt|subject|paper|backup|english|math|physics|chem|bio|econ|gov|comm|account|agric|geog|lit|crs|crk|irs|irk|civic|hist|comp|hausa|igbo|yoruba|french|art|music|jupeb|ijmb|nabteb|ncee|19\d\d|20\d\d)/i.test(
          p
        );
      })
      .slice(0, 300);

    let repoHarvested = 0;
    for (const relPath of filteredFiles) {
      if (Date.now() >= deadlineEpochMs) {
        hasMoreWork = true;
        break;
      }
      const fileCursorKey = `gh-disc:${repoInfo.fullName}:${relPath}`;
      if (completedKeys.has(fileCursorKey)) continue;

      const encodedPath = relPath
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${repoInfo.defaultBranch}/${encodedPath}`;
      try {
        const res = await fetch(rawUrl, { signal: AbortSignal.timeout(22_000) });
        if (!res.ok) continue;
        const text = await res.text();
        if (text.length < 100 || text.length > 15 * 1024 * 1024) continue;

        const inferred = inferMetaFromRepoPath(`${repoInfo.fullName}/${relPath}`, false);
        const normalized = parseRawTextByExtension(relPath, text, fileCursorKey, inferred, {
          requireMcq: true,
          rawBaseUrls: buildGithubRawBaseUrls(owner, repo, repoInfo.defaultBranch, relPath),
        });
        if (normalized.length < 3) continue;

        const stats = await ingestor.ingestBatch(normalized);
        fetched += normalized.length;
        repoHarvested += normalized.length;
        newCanonical += stats.newCanonical;
        clonesLinked += stats.clonesLinked;
        keyConflicts += stats.keyConflicts;
        completedKeys.add(fileCursorKey);
        console.log(
          `[GitHubDiscRepo] ${repoInfo.fullName}/${relPath}: ${normalized.length} Qs (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
        );
      } catch {
        // Ignore non-question or malformed files
      }
    }

    completedKeys.add(repoDoneKey);
    await upsertCursor({
      cursorKey: repoDoneKey,
      source: "github-datasets",
      subjectCode: "MULTI",
      examBody: "MULTI",
      nextPage: 1,
      totalHarvested: repoHarvested,
      status: "completed",
      updatedAt: new Date().toISOString(),
    });
  }

  // 4B. Paginated Public GitHub Code-Search Discovery (Strict Domain + MCQ Gate)
  const { candidates: discoveredFiles, hasMoreCodePages } = await discoverPublicGithubQuestionFiles(
    cursorMap,
    completedKeys,
    deadlineEpochMs,
    20
  );
  if (hasMoreCodePages) hasMoreWork = true;

  for (const cand of discoveredFiles) {
    if (Date.now() >= deadlineEpochMs) {
      hasMoreWork = true;
      break;
    }
    const cursorKey = `gh-search:${cand.fullName}:${cand.path}`;
    const [candOwner, candRepo] = cand.fullName.split("/");
    const encodedPath = cand.path
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const rawUrl = `https://raw.githubusercontent.com/${cand.fullName}/${cand.defaultBranch}/${encodedPath}`;
    try {
      const res = await fetch(rawUrl, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) continue;
      const text = await res.text();
      if (text.length < 100 || text.length > 15 * 1024 * 1024) continue;
      if (!NIGERIAN_EXAM_DOMAIN_REGEX.test(`${cand.fullName} ${cand.path} ${text.slice(0, 4000)}`)) {
        continue;
      }

      const inferred = inferMetaFromRepoPath(cand.path, false);
      const normalized = parseRawTextByExtension(cand.path, text, cursorKey, inferred, {
        requireMcq: true,
        rawBaseUrls:
          candOwner && candRepo
            ? buildGithubRawBaseUrls(candOwner, candRepo, cand.defaultBranch, cand.path)
            : [],
      });
      if (normalized.length < 3) continue;

      const stats = await ingestor.ingestBatch(normalized);
      fetched += normalized.length;
      newCanonical += stats.newCanonical;
      clonesLinked += stats.clonesLinked;
      keyConflicts += stats.keyConflicts;
      completedKeys.add(cursorKey);
      await upsertCursor({
        cursorKey,
        source: "github-datasets",
        subjectCode: inferred.subject || "MULTI",
        examBody: inferred.exam,
        nextPage: 1,
        totalHarvested: normalized.length,
        status: "completed",
        updatedAt: new Date().toISOString(),
      });
      console.log(
        `[GitHubDiscCode] ${cand.fullName}/${cand.path}: ${normalized.length} Qs (+${stats.newCanonical} new, ${stats.clonesLinked} clones)`
      );
    } catch {
      // Skip non-question or malformed JSON matches
    }
  }

  return { fetched, newCanonical, clonesLinked, keyConflicts, hasMoreWork };
}
