import { ExamBody } from "./types.js";

export const VALID_SENIOR_SUBJECT_CODES = new Set([
  "ENG",
  "MTH",
  "FUR_MTH",
  "PHY",
  "CHM",
  "BIO",
  "ECO",
  "GOV",
  "COM",
  "ACC",
  "LIT",
  "CRS",
  "IRS",
  "AGR",
  "GEO",
  "HIS",
  "CIV",
  "CSC",
  "DPR",
  "FDN",
  "HMG",
  "TDR",
  "MKT",
  "FRE",
  "YOR",
  "IGB",
  "HAU",
  "ARB",
  "MUS",
  "ART",
  "PHE",
  "ISC",
  "SOC",
]);

const SUBJECT_ALIASES: Record<string, string> = {
  english: "ENG",
  "english-language": "ENG",
  "use-of-english": "ENG",
  "use of english": "ENG",
  "use of english language": "ENG",
  englishlanguage: "ENG",
  "general-paper": "ENG",
  "general paper": "ENG",
  "lekki-headmaster": "ENG",
  "lekki headmaster": "ENG",
  "the-lekki-headmaster": "ENG",
  "the lekki headmaster": "ENG",
  "life-changer": "ENG",
  "life changer": "ENG",
  "the-life-changer": "ENG",
  "the life changer": "ENG",
  "sweet-sixteen": "ENG",
  "sweet sixteen": "ENG",
  "in-dependence": "ENG",
  "in dependence": "ENG",
  math: "MTH",
  maths: "MTH",
  mathematics: "MTH",
  "core-mathematics": "MTH",
  "core mathematics": "MTH",
  "general-mathematics": "MTH",
  "further-mathematics": "FUR_MTH",
  "further mathematics": "FUR_MTH",
  "elective-mathematics": "FUR_MTH",
  "elective mathematics": "FUR_MTH",
  physics: "PHY",
  chemistry: "CHM",
  biology: "BIO",
  "integrated-science": "ISC",
  "integrated science": "ISC",
  science: "ISC",
  economics: "ECO",
  government: "GOV",
  goverment: "GOV",
  commerce: "COM",
  insurance: "COM",
  "office-practice": "COM",
  "office practice": "COM",
  "business-management": "COM",
  "business management": "COM",
  businessmanagement: "COM",
  sociology: "SOC",
  "clerical-office-duties": "COM",
  accounting: "ACC",
  accounts: "ACC",
  "principles-of-accounts": "ACC",
  "principle-of-accounts": "ACC",
  "principles-of-account": "ACC",
  "book-keeping": "ACC",
  "book keeping": "ACC",
  "cost-accounting": "ACC",
  "cost accounting": "ACC",
  "financial-accounting": "ACC",
  "financial accounting": "ACC",
  "financial-accounts": "ACC",
  "financial accounts": "ACC",
  "accounts-principles-of-accounts": "ACC",
  "principles of accounts": "ACC",
  literature: "LIT",
  englishlit: "LIT",
  "literature-in-english": "LIT",
  "literature in english": "LIT",
  crs: "CRS",
  crk: "CRS",
  "christian-religious-studies": "CRS",
  "christian-religious-knowledge": "CRS",
  "christian-religious-knowledge-crk": "CRS",
  "christian religious studies": "CRS",
  "christian religious knowledge": "CRS",
  irs: "IRS",
  irk: "IRS",
  islamic: "IRS",
  "islamic-studies": "IRS",
  "islamic-religious-studies": "IRS",
  "islamic-religious-knowledge": "IRS",
  "islamic-religious-knowledge-irk": "IRS",
  "islamic religious studies": "IRS",
  agric: "AGR",
  agricsci: "AGR",
  agriculture: "AGR",
  "agricultural-science": "AGR",
  "agricultural science": "AGR",
  "animal-husbandry": "AGR",
  "animal husbandry": "AGR",
  geography: "GEO",
  history: "HIS",
  "nigerian-history": "HIS",
  civic: "CIV",
  "civic-education": "CIV",
  "civic education": "CIV",
  "social-studies": "SOC",
  "social studies": "SOC",
  ict: "CSC",
  computer: "CSC",
  "computer-science": "CSC",
  "computer science": "CSC",
  "computer-studies": "CSC",
  "computer studies": "CSC",
  "digital-technologies": "CSC",
  "data-processing": "DPR",
  "data processing": "DPR",
  nutrition: "FDN",
  "food-and-nutrition": "FDN",
  "foods-and-nutrition": "FDN",
  "food and nutrition": "FDN",
  "catering-craft-practice": "FDN",
  "catering craft practice": "FDN",
  "catering-craft": "FDN",
  "catering craft": "FDN",
  "livestock-farming": "AGR",
  "building-engineering-drawing": "TDR",
  "information-and-communications-technology": "CSC",
  salesmanship: "MKT",
  "home-management": "HMG",
  "home management": "HMG",
  "home-economics": "HMG",
  "home economics": "HMG",
  "management-in-living": "HMG",
  "clothing-and-textiles": "HMG",
  "technical-drawing": "TDR",
  "technical drawing": "TDR",
  marketing: "MKT",
  french: "FRE",
  yoruba: "YOR",
  igbo: "IGB",
  hausa: "HAU",
  arabic: "ARB",
  music: "MUS",
  virtualart: "ART",
  "virtual-art": "ART",
  "visual-art": "ART",
  "visual-arts": "ART",
  "fine-art": "ART",
  "fine-arts": "ART",
  "general-knowledge-in-art": "ART",
  "graphic-design": "ART",
  healthedu: "PHE",
  "health-education": "PHE",
  "health education": "PHE",
  "physical-education": "PHE",
  "physical education": "PHE",
  "physical-and-health-education": "PHE",
};

export function normalizeSubjectCode(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, " ")
    .trim();
  const hyphenated = cleaned.replace(/\s+/g, "-");
  if (SUBJECT_ALIASES[cleaned]) return SUBJECT_ALIASES[cleaned];
  if (SUBJECT_ALIASES[hyphenated]) return SUBJECT_ALIASES[hyphenated];

  // Prefer the longest matching alias so prefixed identifiers such as
  // "14_Agricultural_Science" map to AGR rather than the shorter "science".
  let bestMatch: { alias: string; code: string } | null = null;
  for (const [alias, code] of Object.entries(SUBJECT_ALIASES)) {
    if (alias.length < 5) continue;
    if (cleaned.includes(alias) || hyphenated.includes(alias)) {
      if (!bestMatch || alias.length > bestMatch.alias.length) {
        bestMatch = { alias, code };
      }
    }
  }
  if (bestMatch) return bestMatch.code;

  const upper = cleaned.toUpperCase();
  if (VALID_SENIOR_SUBJECT_CODES.has(upper)) return upper;
  return "";
}

export function normalizeExamBody(raw: string): { examBody: ExamBody; institutionCode: string } {
  const s = raw.trim().toUpperCase();
  if (s.includes("NECO")) {
    return { examBody: "NECO", institutionCode: "" };
  }
  if (s.includes("NABTEB")) {
    return { examBody: "NABTEB", institutionCode: "" };
  }
  if (s.includes("JUPEB")) {
    return { examBody: "JUPEB", institutionCode: "" };
  }
  if (s.includes("IJMB")) {
    return { examBody: "IJMB", institutionCode: "" };
  }
  if (/\bNCEE\b/.test(s) || s.includes("COMMON ENTRANCE")) {
    return { examBody: "NCEE", institutionCode: "" };
  }
  if (s.includes("WAEC") || s.includes("WASSCE") || s.includes("SSCE") || s.includes("GCE")) {
    return { examBody: "WAEC", institutionCode: "" };
  }
  if (
    s.includes("POST") ||
    s.includes("PUTME") ||
    /\b(UNILAG|UI|OAU|UNIBEN|UNN|FUTA|ABU|UNILORIN|LASU|OOU|UNIZIK|UNIPORT|BUK|NDA|DELSU|RSU|FUTO|FUNAAB|FACULTY)\b/.test(s)
  ) {
    const instMatch = s.match(
      /\b(UNILAG|UI|OAU|UNIBEN|UNN|ABU|UNILORIN|FUTA|LASU|OOU|UNIZIK|UNIPORT|BUK|NDA|DELSU|RSU|FUTO|FUNAAB)\b/
    );
    return { examBody: "POST_UTME", institutionCode: instMatch ? instMatch[1] : "" };
  }
  return { examBody: "JAMB", institutionCode: "" };
}

const REAL_HTML_TAG_REGEX =
  /<\/?(?:(?:abbr|address|article|aside|audio|base|bdi|bdo|blockquote|body|br|button|canvas|caption|center|cite|code|col|colgroup|data|datalist|dd|del|details|dfn|dialog|div|dl|dt|em|embed|fieldset|figcaption|figure|font|footer|form|h[1-6]|head|header|hgroup|hr|html|iframe|img|input|ins|kbd|label|legend|li|link|main|map|mark|math|menu|meta|meter|nav|noscript|object|ol|optgroup|option|output|param|picture|pre|progress|rp|rt|ruby|samp|script|search|section|select|small|source|span|strike|strong|style|sub|summary|sup|svg|table|tbody|td|template|textarea|tfoot|th|thead|time|title|tr|track|tt|ul|var|video|wbr|[a-z][a-z0-9]*-[a-z0-9-]+)(?:\s+[^<>]*?)?|(?:a|b|i|p|q|s|u)(?:\s+[a-zA-Z_:][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)[^<>]*?)?\s*)\/?>/gi;

export function cleanHtmlFragmentToMd(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(?:script|style)\b[^<>]*>[\s\S]*?<\/(?:script|style)>/gi, " ")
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
    .replace(REAL_HTML_TAG_REGEX, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&le;|&#8804;/gi, "≤")
    .replace(/&ge;|&#8805;/gi, "≥")
    .replace(/&times;|&#215;/gi, "×")
    .replace(/&divide;|&#247;/gi, "÷")
    .replace(/&deg;|&#176;/gi, "°")
    .replace(/&plusmn;|&#177;/gi, "±")
    .replace(/&#8358;/gi, "₦")
    .replace(/&quot;/gi, '"')
    .replace(/&#039;|&apos;/gi, "'")
    .replace(/&#8211;|&#8212;/g, "-")
    .replace(/&#8216;|&#8217;/g, "'")
    .replace(/&#8220;|&#8221;/g, '"')
    .replace(/\*\s*https?:\/\/passnownow\.com[^\s*]*\s*\*?/gi, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
