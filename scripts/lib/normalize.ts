import { ExamBody } from "./types.js";

const SUBJECT_ALIASES: Record<string, string> = {
  english: "ENG",
  "english-language": "ENG",
  "use of english": "ENG",
  englishlanguage: "ENG",
  math: "MTH",
  maths: "MTH",
  mathematics: "MTH",
  "further-mathematics": "FUR_MTH",
  "further mathematics": "FUR_MTH",
  physics: "PHY",
  chemistry: "CHM",
  biology: "BIO",
  economics: "ECO",
  government: "GOV",
  goverment: "GOV",
  commerce: "COM",
  accounting: "ACC",
  "financial accounting": "ACC",
  "accounts-principles-of-accounts": "ACC",
  "principles of accounts": "ACC",
  literature: "LIT",
  "literature-in-english": "LIT",
  "literature in english": "LIT",
  crs: "CRS",
  crk: "CRS",
  "christian-religious-knowledge-crk": "CRS",
  "christian religious studies": "CRS",
  irs: "IRS",
  irk: "IRS",
  "islamic-religious-knowledge-irk": "IRS",
  "islamic religious studies": "IRS",
  agriculture: "AGR",
  "agricultural-science": "AGR",
  "agricultural science": "AGR",
  geography: "GEO",
  history: "HIS",
  "civic-education": "CIV",
  "civic education": "CIV",
  computer: "CSC",
  "computer-studies": "CSC",
  "computer studies": "CSC",
  "data-processing": "DPR",
};

export function normalizeSubjectCode(raw: string): string {
  const cleaned = raw.trim().toLowerCase();
  if (SUBJECT_ALIASES[cleaned]) return SUBJECT_ALIASES[cleaned];
  if (cleaned.length <= 4) return cleaned.toUpperCase();
  return cleaned.slice(0, 3).toUpperCase();
}

export function normalizeExamBody(raw: string): { examBody: ExamBody; institutionCode: string } {
  const s = raw.trim().toUpperCase();
  if (s.includes("WAEC") || s.includes("WASSCE") || s.includes("GCE")) {
    return { examBody: "WAEC", institutionCode: "" };
  }
  if (s.includes("NECO")) {
    return { examBody: "NECO", institutionCode: "" };
  }
  if (s.includes("POST") || s.includes("PUTME") || s.includes("UNILAG") || s.includes("OAU") || s.includes("UNIBEN") || s.includes("UI") || s.includes("UNN") || s.includes("FUTA") || s.includes("ABU") || s.includes("UNILORIN") || s.includes("LASU")) {
    const instMatch = s.match(/\b(UNILAG|UI|OAU|UNIBEN|UNN|ABU|UNILORIN|FUTA|LASU|OOU|UNIZIK|UNIPORT|BUK|NDA|DELSU|RSU|FUTO|FUNAAB)\b/);
    return { examBody: "POST_UTME", institutionCode: instMatch ? instMatch[1] : "" };
  }
  return { examBody: "JAMB", institutionCode: "" };
}

/**
 * Converts raw HTML math fragments (<sub>, <sup>, \(...\), \[...\], &nbsp;) into clean Markdown + KaTeX
 * without calling any LLM.
 */
export function cleanHtmlFragmentToMd(html: string): string {
  return html
    .replace(/\[Math Processing Error\]/gi, "")
    .replace(/\\\(([\s\S]*?)\\\)/g, "$$$1$$")
    .replace(/\\\[([\s\S]*?)\\\]/g, "$$$$$1$$$$")
    .replace(/<sub>([\s\S]*?)<\/sub>/gi, "_{$1}")
    .replace(/<sup>([\s\S]*?)<\/sup>/gi, "^{$1}")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<u>([\s\S]*?)<\/u>/gi, "__$1__")
    .replace(/<(?:b|strong)>([\s\S]*?)<\/(?:b|strong)>/gi, "**$1**")
    .replace(/<(?:i|em)>([\s\S]*?)<\/(?:i|em)>/gi, "*$1*")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#039;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
