import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CanonicalQuestionRecord, PassageRecord } from "./lib/types.js";
import { buildFingerprint, QuestionFingerprint } from "./lib/dedupe.js";

async function readJsonl<T>(filePath: string): Promise<T[]> {
  if (!fsSync.existsSync(filePath)) return [];
  const raw = await fs.readFile(filePath, "utf8");
  const out: T[] = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (t) out.push(JSON.parse(t) as T);
  }
  return out;
}

async function writeJsonl<T>(filePath: string, rows: T[]): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const content = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
  await fs.writeFile(filePath, content, "utf8");
}

function longestCommonPrefix(strings: string[]): string {
  if (strings.length === 0) return "";
  let prefix = strings[0];
  for (let i = 1; i < strings.length; i++) {
    let j = 0;
    const max = Math.min(prefix.length, strings[i].length);
    while (j < max && prefix[j] === strings[i][j]) j++;
    prefix = prefix.slice(0, j);
    if (!prefix) break;
  }
  return prefix;
}

function snapToSentenceBoundary(text: string): string {
  // Snap back to last sentence terminator (. ? ! \n :) so we never slice mid-sentence
  const trimmed = text.trimEnd();
  if (/[.?!:\n]$/.test(trimmed)) return trimmed;
  let lastBreak = -1;
  for (const sep of [". ", "? ", "! ", "\n", ": "]) {
    const idx = trimmed.lastIndexOf(sep);
    if (idx > lastBreak) lastBreak = idx + (sep === "\n" ? 0 : 1);
  }
  return lastBreak >= 180 ? trimmed.slice(0, lastBreak).trim() : "";
}

const RUBRIC_PREFIX_RE =
  /^(?:UNSEEN\s+PROSE\s+AND\s+POETRY\s+|Read\s+the\s+(?:following\s+)?(?:passage|poem|extract)\s+(?:below\s+)?carefully\s+and\s+answer\s+the\s+questions?\s+that\s+follow[s]?[:.]?\s*)/i;

/**
 * Extracts shared inline passages from ENG/LIT questions using exact Longest Common Prefix
 * across questions sharing the same opening text, guaranteeing zero false splits.
 */
async function extractSharedInlinePassages(
  subj: "ENG" | "LIT",
  questions: CanonicalQuestionRecord[],
  rehashIds: Set<string>
): Promise<{ passagesCreated: number; questionsLinked: number }> {
  const pasPath = path.resolve("vault/passages", `${subj}-001.jsonl`);
  const passages = await readJsonl<PassageRecord>(pasPath);
  const byHash = new Map<string, PassageRecord>(passages.map((p) => [p.contentHash, p]));

  const buckets = new Map<string, CanonicalQuestionRecord[]>();
  for (const q of questions) {
    if (q.passageId) continue;
    const stem = (q.stemMd ?? "").trim();
    if (stem.length < 360) continue;
    const key = stem.slice(0, 120).toLowerCase().replace(/\s+/g, " ");
    const list = buckets.get(key) ?? [];
    list.push(q);
    buckets.set(key, list);
  }

  let passagesCreated = 0;
  let questionsLinked = 0;

  for (const group of buckets.values()) {
    if (group.length < 2) continue;
    const rawLcp = longestCommonPrefix(group.map((q) => q.stemMd));
    if (rawLcp.length < 220) continue;

    const boundaryPrefix = snapToSentenceBoundary(rawLcp);
    if (boundaryPrefix.length < 180) continue;

    // Ensure every question retains a meaningful question stem after extraction
    const suffixes = group.map((q) => q.stemMd.slice(boundaryPrefix.length).trim());
    if (suffixes.some((s) => s.length < 15)) continue;

    const bodyMd = boundaryPrefix.replace(RUBRIC_PREFIX_RE, "").trim();
    if (bodyMd.length < 180) continue;

    const contentHash = crypto.createHash("sha256").update(bodyMd).digest("hex");
    let pas = byHash.get(contentHash);
    if (!pas) {
      const isPoem = /\bpoem\b|\bstanza\b|\bverse\b/i.test(boundaryPrefix) || subj === "LIT";
      pas = {
        id: `pas_${contentHash.slice(0, 24)}`,
        subjectCode: subj,
        passageType: isPoem ? "poem" : "comprehension",
        title: null,
        bodyMd,
        contentHash,
        createdAt: new Date().toISOString(),
      };
      passages.push(pas);
      byHash.set(contentHash, pas);
      passagesCreated++;
    }

    for (let i = 0; i < group.length; i++) {
      group[i].passageId = pas.id;
      group[i].stemMd = suffixes[i];
      rehashIds.add(group[i].id);
      questionsLinked++;
    }
  }

  if (passagesCreated > 0) {
    await writeJsonl(pasPath, passages);
  }

  return { passagesCreated, questionsLinked };
}

type TopicRule = [string, RegExp];

const TOPIC_RULES: Record<string, TopicRule[]> = {
  ENG: [
    ["eng/antonyms", /\b(?:opposite\s+in\s+meaning|antonym)\b/i],
    ["eng/synonyms", /\b(?:nearest\s+in\s+meaning|closest\s+in\s+meaning|synonym)\b/i],
    ["eng/oral-english-stress", /\b(?:emphatic\s+stress|correct\s+stress|same\s+stress|syllable|stressed)\b/i],
    ["eng/oral-english-phonetics", /\b(?:vowel\s+sound|consonant\s+sound|rhyme|rhymes\s+with|phonetic|diphthong)\b/i],
    ["eng/interpretation-of-sentences", /\b(?:best\s+explains\s+the\s+information|idiom|idiomatic|means\s+that|most\s+appropriate\s+interpretation)\b/i],
    ["eng/comprehension", /\b(?:in\s+the\s+passage|according\s+to\s+the\s+passage|writer'?s\s+tone|author'?s\s+attitude|numbered\s+gap)\b/i],
    ["eng/lexis-structure", /\b(?:best\s+completes|fills\s+the\s+gap|correct\s+option|grammar|tense|preposition|concord|clause|phrase|adverb|adjective|pronoun|noun)\b/i],
  ],
  BIO: [
    ["bio/genetics-heredity", /\b(?:gene|allele|genotype|phenotype|chromosome|dna|rna|mendel|heredity|mutation|homozygous|heterozygous|dominant|recessive|blood\s+group)\b/i],
    ["bio/ecology", /\b(?:ecosystem|habitat|biome|food\s+chain|food\s+web|trophic|symbiosis|parasitism|commensalism|mutualism|population|conservation|pollution|erosion|decomposer)\b/i],
    ["bio/cell-biology", /\b(?:cell\s+wall|mitochondri|chloroplast|ribosome|nucleus|cytoplasm|osmosis|diffusion|plasmolysis|mitosis|meiosis|organelle|vacuole)\b/i],
    ["bio/nutrition-digestion", /\b(?:photosynthesis|enzyme|digestion|starch|protein|vitamin|alimentary|stomach|intestine|amylase|pepsin|bile|chlorophyll|mineral\s+salt)\b/i],
    ["bio/transport-system", /\b(?:heart|artery|vein|capillary|blood|haemoglobin|xylem|phloem|transpiration|lymph|plasma|platelet|leucocyte|erythrocyte)\b/i],
    ["bio/respiration-excretion", /\b(?:respiration|alveoli|gill|trachea|kidney|nephron|urea|urine|excretion|homeostasis|sweat|liver|aerobic|anaerobic)\b/i],
    ["bio/reproduction", /\b(?:pollination|fertilization|gamete|sperm|ovum|embryo|placenta|seed|fruit|germination|flower|stamen|carpel|asexual|sexual\s+reproduction)\b/i],
    ["bio/coordination-nervous", /\b(?:brain|neuron|reflex|hormone|endocrine|auxin|tropism|eye|ear|retina|cochlea|cerebrum|cerebellum|spinal\s+cord|pituitary|insulin)\b/i],
    ["bio/classification-evolution", /\b(?:kingdom|phylum|mammal|reptile|amphibian|arthropod|mollusc|bryophyte|pteridophyte|angiosperm|virus|bacteria|fungi|evolution|darwin|lamarck|adaptation)\b/i],
    ["bio/support-movement", /\b(?:skeleton|bone|joint|muscle|tendon|ligament|vertebra|cartilage|turgidity|collenchyma|sclerenchyma)\b/i],
  ],
  ECO: [
    ["eco/demand-and-supply", /\b(?:demand|supply|elasticity|equilibrium\s+price|indifference\s+curve|utility|marginal\s+utility|consumer\s+surplus)\b/i],
    ["eco/theory-of-production", /\b(?:production|factors\s+of\s+production|division\s+of\s+labour|economies\s+of\s+scale|diminishing\s+returns|marginal\s+cost|fixed\s+cost|variable\s+cost|total\s+cost|total\s+revenue)\b/i],
    ["eco/market-structures", /\b(?:monopoly|oligopoly|perfect\s+competition|monopolistic|duopoly|cartel|price\s+discrimination)\b/i],
    ["eco/money-and-banking", /\b(?:money|inflation|deflation|central\s+bank|commercial\s+bank|cheque|credit\s+creation|monetary\s+policy|interest\s+rate|liquidity)\b/i],
    ["eco/national-income", /\b(?:national\s+income|gdp|gnp|nnp|per\s+capita|multiplier|consumption\s+function|savings|investment)\b/i],
    ["eco/public-finance", /\b(?:tax|taxation|budget|fiscal\s+policy|public\s+debt|government\s+expenditure|subsidy|tariff|excise|vat)\b/i],
    ["eco/international-trade", /\b(?:balance\s+of\s+payments|balance\s+of\s+trade|exchange\s+rate|devaluation|comparative\s+advantage|ecowas|imf|world\s+bank|import|export|terms\s+of\s+trade)\b/i],
    ["eco/population-labour", /\b(?:population|census|birth\s+rate|death\s+rate|migration|unemployment|trade\s+union|wage|labour\s+force|malthus)\b/i],
    ["eco/business-organizations", /\b(?:sole\s+proprietorship|partnership|limited\s+liability|public\s+corporation|cooperative|shareholder|debenture|dividend|stock\s+exchange)\b/i],
    ["eco/basic-economic-concepts", /\b(?:scarcity|choice|opportunity\s+cost|scale\s+of\s+preference|capitalism|socialism|mixed\s+economy|robbins|microeconomics|macroeconomics)\b/i],
  ],
  GOV: [
    ["gov/basic-political-concepts", /\b(?:sovereignty|democracy|power|authority|legitimacy|rule\s+of\s+law|separation\s+of\s+powers|checks\s+and\s+balances|franchise|suffrage|citizenship|human\s+rights)\b/i],
    ["gov/systems-of-government", /\b(?:federalism|unitary|confederal|presidential|parliamentary|monarchy|fascism|socialism|communism|capitalism|feudalism|oligarchy|aristocracy)\b/i],
    ["gov/organs-of-government", /\b(?:legislature|executive|judiciary|bicameral|unicameral|impeachment|veto|judicial\s+review|bill\s+into\s+law|parliament|senate|cabinet)\b/i],
    ["gov/constitutional-development", /\b(?:constitution|clifford|richards|macpherson|lyttleton|independence\s+constitution|republican\s+constitution|1979|1999|colonial|indirect\s+rule|assimilation|association)\b/i],
    ["gov/political-parties-elections", /\b(?:political\s+party|election|electoral|inec|fede?co|ballot|constituency|gerrymandering|manifesto|pressure\s+group|public\s+opinion|mass\s+media|two-party|multi-party)\b/i],
    ["gov/pre-colonial-administration", /\b(?:hausa|fulani|yoruba|igbo|oba|emir|oyomesi|ogboni|aro|age\s+grade|pre-colonial|sokoto\s+caliphate)\b/i],
    ["gov/international-relations", /\b(?:united\s+nations|uno|oau|african\s+union|ecowas|commonwealth|opec|foreign\s+policy|non-alignment|diplomacy|security\s+council)\b/i],
    ["gov/public-administration", /\b(?:civil\s+service|local\s+government|public\s+corporation|ombudsman|bureaucracy|military\s+rule|coup|nationalism)\b/i],
  ],
  GEO: [
    ["geo/map-reading-and-scale", /\b(?:map|scale|contour|bearing|grid\s+reference|gradient|cross-section|relief|representative\s+fraction|topographical)\b/i],
    ["geo/earth-and-solar-system", /\b(?:latitude|longitude|equinox|solstice|rotation|revolution|meridian|greenwich|time\s+zone|eclipse|planet|solar\s+system)\b/i],
    ["geo/rocks-and-landforms", /\b(?:igneous|sedimentary|metamorphic|volcano|earthquake|fault|fold\s+mountain|plateau|plain|weathering|erosion|river|delta|glacier|karst|limestone|desert|dune|wave|coast)\b/i],
    ["geo/weather-and-climate", /\b(?:climate|weather|rainfall|temperature|humidity|barometer|anemometer|wind|monsoon|harmattan|koppen|isobar|isotherm|atmosphere|cyclone|pressure\s+belt)\b/i],
    ["geo/vegetation-and-soils", /\b(?:soil|vegetation|savanna|rainforest|mangrove|tundra|steppe|desert\s+vegetation|humus|leaching|laterite|afforestation)\b/i],
    ["geo/population-settlement", /\b(?:population|settlement|urbanization|rural|migration|conurbation|megalopolis|census|density)\b/i],
    ["geo/economic-geography", /\b(?:agriculture|mining|petroleum|tin|coal|iron\s+ore|industry|manufacturing|transport|railway|port|trade|lumbering|fishing|pastoral|irrigation|dam|hydro-?electric)\b/i],
    ["geo/regional-geography-nigeria", /\b(?:nigeria|lagos|kano|abuja|niger\s+delta|jos\s+plateau|chad\s+basin|benue|sokoto|ecowas|africa|sahara|nile)\b/i],
  ],
  CRS: [
    ["crs/creation-and-patriarchs", /\b(?:creation|adam|eve|noah|abraham|isaac|jacob|joseph|genesis|covenant|sodom)\b/i],
    ["crs/exodus-and-leadership", /\b(?:moses|exodus|pharaoh|sinai|ten\s+commandments|joshua|deborah|gideon|samson|eli|samuel|passover|manna)\b/i],
    ["crs/monarchy-and-prophets", /\b(?:saul|david|solomon|rehoboam|jeroboam|ahab|jezebel|elijah|elisha|amos|hosea|isaiah|jeremiah|ezekiel|daniel|nehemiah|ezra|josiah|jonah)\b/i],
    ["crs/gospels-and-jesus", /\b(?:jesus|baptism|temptation|parable|miracle|sermon\s+on\s+the\s+mount|beatitudes|disciples|transfiguration|crucifixion|resurrection|lazarus|peter|judas|pilate|herod|john\s+the\s+baptist|mary|bethlehem|galilee)\b/i],
    ["crs/early-church-and-epistles", /\b(?:pentecost|stephen|philip|paul|saul\s+of\s+tarsus|barnabas|cornelius|jerusalem\s+council|acts|epistle|james|romans|corinthians|galatians|thessalonians|philemon|holy\s+spirit|anania|sapphira)\b/i],
  ],
  MTH: [
    ["mth/number-bases-indices", /\b(?:base\s+\d|binary|indices|logarithm|log_|surd|standard\s+form|significant\s+figure|decimal\s+place|percentage|ratio|proportion|interest)\b/i],
    ["mth/algebra", /\b(?:factorize|simplify|equation|inequality|quadratic|polynomial|simultaneous|variation|sequence|series|progression|arithmetic\s+progression|geometric\s+progression|matrix|determinant|set|venn)\b/i],
    ["mth/geometry-mensuration", /\b(?:triangle|circle|chord|tangent|polygon|angle|parallel|bearing|locus|cylinder|cone|sphere|prism|pyramid|volume|area|perimeter|circumference|radius|diameter)\b/i],
    ["mth/trigonometry", /\b(?:sin|cos|tan|trigonometr|elevation|depression|pythagoras|hypotenuse)\b/i],
    ["mth/calculus", /\b(?:differentiate|derivative|integrate|integral|gradient\s+of\s+the\s+curve|dy\/dx|turning\s+point|maximum|minimum|rate\s+of\s+change)\b/i],
    ["mth/statistics-probability", /\b(?:mean|median|mode|standard\s+deviation|variance|histogram|pie\s+chart|bar\s+chart|frequency|probability|dice|die|coin|card|permutation|combination)\b/i],
  ],
  CHM: [
    ["chm/atomic-structure-bonding", /\b(?:atom|electron|proton|neutron|isotope|orbital|periodic\s+table|ionic|covalent|metallic\s+bond|hydrogen\s+bond|valency|electronegativity)\b/i],
    ["chm/stoichiometry-gas-laws", /\b(?:mole|molar|avogadro|boyle|charles|graham|dalton|ideal\s+gas|s\.t\.p|empirical\s+formula|molecular\s+formula|titration|concentration|dm\^?3)\b/i],
    ["chm/acids-bases-salts", /\b(?:acid|base|alkali|salt|ph\b|indicator|neutralization|buffer|hydrolysis|oxochlorate|trioxonitrate|tetraoxosulphate)\b/i],
    ["chm/electrochemistry-redox", /\b(?:electrolysis|electrode|anode|cathode|faraday|oxidation|reduction|redox|electrochemical|galvanic|cell\s+potential)\b/i],
    ["chm/energetics-kinetics-equilibrium", /\b(?:enthalpy|exothermic|endothermic|activation\s+energy|catalyst|rate\s+of\s+reaction|equilibrium|le\s+chatelier|entropy|gibbs)\b/i],
    ["chm/organic-chemistry", /\b(?:alkane|alkene|alkyne|alkanol|alkanoic|ester|benzene|hydrocarbon|isomer|polymer|soap|saponification|cracking|iupac|functional\s+group|ethanol|ethene|methane)\b/i],
    ["chm/metals-and-non-metals", /\b(?:iron|aluminium|copper|sodium|calcium|chlorine|nitrogen|sulphur|carbon|oxygen|hydrogen|ammonia|haber|contact\s+process|alloy|ore|blast\s+furnace)\b/i],
  ],
  PHY: [
    ["phy/mechanics", /\b(?:velocity|acceleration|force|newton|momentum|impulse|projectile|friction|work|energy|power|machine|pulley|lever|moment|torque|equilibrium|density|pressure|archimedes|upthrust|hooke|elasticity)\b/i],
    ["phy/thermal-physics", /\b(?:heat|temperature|thermometer|expansion|specific\s+heat|latent\s+heat|conduction|convection|radiation|boyle|charles|evaporation|boiling|humidity|dew\s+point)\b/i],
    ["phy/waves-and-optics", /\b(?:wave|frequency|wavelength|amplitude|sound|echo|resonance|mirror|lens|refraction|reflection|diffraction|interference|polarization|prism|spectrum|telescope|microscope|diopter|focal\s+length)\b/i],
    ["phy/electricity-magnetism", /\b(?:current|voltage|resistance|ohm|resistor|capacitor|capacitance|inductor|transformer|magnet|electromagnet|faraday|lenz|a\.c\.|d\.c\.|circuit|ammeter|voltmeter|charge|coulomb|electric\s+field)\b/i],
    ["phy/modern-physics", /\b(?:radioactiv|half-life|alpha|beta|gamma|fission|fusion|photoelectric|photon|x-ray|cathode\s+ray|semiconductor|diode|transistor|bohr|isotope)\b/i],
  ],
  COM: [
    ["com/trade-and-distribution", /\b(?:retail|wholesale|chain\s+store|supermarket|hypermarket|hawking|middlemen|channel\s+of\s+distribution|warehouse|branding)\b/i],
    ["com/foreign-trade", /\b(?:import|export|bill\s+of\s+lading|customs|tariff|entrepot|balance\s+of\s+trade|letter\s+of\s+credit|cif|fob|consular\s+invoice|indent)\b/i],
    ["com/banking-and-finance", /\b(?:bank|cheque|overdraft|loan|stock\s+exchange|share|debenture|dividend|capital|credit|hire\s+purchase|leasing|factoring)\b/i],
    ["com/insurance", /\b(?:insurance|indemnity|subrogation|utmost\s+good\s+faith|insurable\s+interest|premium|policy|underwriter|marine\s+insurance|life\s+assurance)\b/i],
    ["com/business-units", /\b(?:sole\s+proprietor|partnership|limited\s+company|memorandum\s+of\s+association|articles\s+of\s+association|prospectus|cooperative|public\s+enterprise|merger|privatization)\b/i],
    ["com/transport-communication", /\b(?:transport|containerization|pipeline|charter\s+party|communication|courier|telecommunication|advertising|marketing|consumer\s+protection|contract)\b/i],
  ],
  ACC: [
    ["acc/double-entry-and-ledgers", /\b(?:debit|credit|ledger|journal|cash\s+book|petty\s+cash|imprest|trial\s+balance|source\s+document|invoice|voucher|contra\s+entry|bank\s+reconciliation)\b/i],
    ["acc/final-accounts", /\b(?:trading\s+account|profit\s+and\s+loss|balance\s+sheet|gross\s+profit|net\s+profit|cost\s+of\s+goods\s+sold|working\s+capital|current\s+asset|fixed\s+asset|liability)\b/i],
    ["acc/depreciation-and-provisions", /\b(?:depreciation|straight-line|reducing\s+balance|bad\s+debt|provision|accrual|prepayment|reserve|suspense\s+account|error\s+of)\b/i],
    ["acc/partnership-and-company", /\b(?:partnership|goodwill|appropriation|share\s+capital|debenture|dividend|bonus\s+issue|rights\s+issue|amalgamation|liquidation|manufacturing\s+account|prime\s+cost)\b/i],
    ["acc/public-sector-and-clubs", /\b(?:receipts\s+and\s+payments|income\s+and\s+expenditure|subscription|accumulated\s+fund|public\s+sector|consolidated\s+revenue|warrant|virement|departmental|branch\s+account|incomplete\s+records)\b/i],
  ],
  AGR: [
    ["agr/soil-science", /\b(?:soil|loam|clay|sandy|humus|erosion|leaching|fertilizer|manure|compost|mulching|tillage|drainage|irrigation|ph\b|rock\s+weathering)\b/i],
    ["agr/crop-production", /\b(?:crop|maize|cassava|yam|cocoa|oil\s+palm|rice|weeding|pruning|grafting|budding|nursery|pest|weed|disease|fungicide|herbicide|insecticide|crop\s+rotation|shifting\s+cultivation)\b/i],
    ["agr/animal-husbandry", /\b(?:cattle|goat|sheep|pig|poultry|broiler|layer|rumen|ruminant|gestation|parturition|lactation|weaning|castration|dehorning|vaccination|pasture|forage|silage|hay|fish\s+pond|apiculture)\b/i],
    ["agr/agricultural-economics-engineering", /\b(?:tractor|plough|harrow|harvester|planter|sprayer|farm\s+record|depreciation|demand|supply|credit|subsidy|extension|cooperative|land\s+tenure)\b/i],
  ],
  LIT: [
    ["lit/literary-devices-and-terms", /\b(?:metaphor|simile|personification|irony|hyperbole|alliteration|assonance|onomatopoeia|oxymoron|paradox|symbolism|imagery|satire|allegory|allusion|euphemism|synecdoche|metonymy|rhyme|rhythm|meter|stanza|sonnet|elegy|ode|ballad|epic)\b/i],
    ["lit/drama", /\b(?:drama|play|tragedy|comedy|tragicomedy|protagonist|antagonist|soliloquy|aside|catharsis|hamartia|act|scene|stage|dialogue|playwright|farce|melodrama)\b/i],
    ["lit/prose-and-poetry", /\b(?:novel|prose|narrator|plot|setting|theme|characterization|flashback|foreshadowing|climax|denouement|poem|poet|persona|tone|mood|extract)\b/i],
  ],
};

export function classifyGenericTopic(q: CanonicalQuestionRecord): string {
  const cur = (q.syllabusTopicSlug ?? "").trim();
  if (cur && !cur.endsWith("/general")) return cur;
  const rules = TOPIC_RULES[q.subjectCode];
  if (!rules) return cur || `${q.subjectCode.toLowerCase().replace(/_/g, "-")}/general`;

  const text = `${q.stemMd ?? ""} ${(q.options ?? []).map((o) => o.textMd).join(" ")}`;
  for (const [slug, re] of rules) {
    if (re.test(text)) return slug;
  }
  return cur || `${q.subjectCode.toLowerCase().replace(/_/g, "-")}/general`;
}

const EASY_CUE_RE =
  /\b(?:is\s+called|is\s+known\s+as|is\s+defined\s+as|stands\s+for|opposite\s+in\s+meaning|nearest\s+in\s+meaning|synonym|antonym|capital\s+of|who\s+was|which\s+of\s+the\s+following\s+is\s+a\b|si\s+unit\s+of)\b/i;
const HARD_CUE_RE =
  /\b(?:calculate|compute|determine\s+the\s+value|find\s+the\s+value|derive|differentiate|integrate|factorize|evaluate|solve\s+for|except\b|not\s+true|incorrect|infer|deduce|implies\s+that|best\s+explains|distinguish\s+between|compare\s+and\s+contrast)\b/i;
const LATEX_COMPLEX_RE = /\\frac|\\sqrt|\\int|\\sum|\\log|\^\{|_\{|≥|≤|≠|±|√/;

/**
 * Deterministic 1 (easy) / 2 (medium) / 3 (hard) difficulty rubric.
 */
export function scoreDifficulty(q: CanonicalQuestionRecord): number {
  if (q.paperType === "THEORY") return 3;

  const stem = (q.stemMd ?? "").trim();
  const opts = q.options ?? [];
  const avgOptLen =
    opts.length > 0 ? opts.reduce((acc, o) => acc + (o.textMd ?? "").length, 0) / opts.length : 0;

  let score = 2;

  // Hard signals
  if (HARD_CUE_RE.test(stem)) score += 1;
  if (LATEX_COMPLEX_RE.test(stem)) score += 1;
  if ((q.assets ?? []).length > 0) score += 1;
  if (q.passageId || stem.length > 260) score += 1;
  if (avgOptLen > 55) score += 1;

  // Easy signals
  if (EASY_CUE_RE.test(stem) && !LATEX_COMPLEX_RE.test(stem) && (q.assets ?? []).length === 0) {
    score -= 1;
  }
  if (stem.length < 85 && avgOptLen < 22 && !LATEX_COMPLEX_RE.test(stem) && !q.passageId && (q.assets ?? []).length === 0) {
    score -= 1;
  }

  if (score <= 1) return 1;
  if (score >= 3) return 3;
  return 2;
}

export async function runEnrichVault() {
  const qDir = path.resolve("vault/questions");
  const fpDir = path.resolve("vault/fingerprints");
  const files = (await fs.readdir(qDir)).filter((f) => f.endsWith(".jsonl")).sort();

  let totalPassagesCreated = 0;
  let totalPassagesLinked = 0;
  let totalTopicsEnriched = 0;
  const diffDist: Record<number, number> = { 1: 0, 2: 0, 3: 0 };

  for (const file of files) {
    const subj = file.replace(/-\d{3}\.jsonl$/, "");
    const qPath = path.join(qDir, file);
    const fpPath = path.join(fpDir, file);

    const questions = await readJsonl<CanonicalQuestionRecord>(qPath);
    const rehashIds = new Set<string>();
    let modified = false;

    if (subj === "ENG" || subj === "LIT") {
      const pStats = await extractSharedInlinePassages(subj, questions, rehashIds);
      totalPassagesCreated += pStats.passagesCreated;
      totalPassagesLinked += pStats.questionsLinked;
      if (pStats.questionsLinked > 0) modified = true;
    }

    for (const q of questions) {
      const newTopic = classifyGenericTopic(q);
      if (newTopic !== q.syllabusTopicSlug) {
        q.syllabusTopicSlug = newTopic;
        totalTopicsEnriched++;
        modified = true;
      }

      const newDiff = scoreDifficulty(q);
      diffDist[newDiff] = (diffDist[newDiff] ?? 0) + 1;
      if (q.difficulty !== newDiff) {
        q.difficulty = newDiff;
        modified = true;
      }
    }

    if (modified) {
      await writeJsonl(qPath, questions);
      if (rehashIds.size > 0) {
        const fps = await readJsonl<QuestionFingerprint>(fpPath);
        const qById = new Map(questions.map((q) => [q.id, q]));
        const updatedFps = fps.map((fp) => {
          if (!rehashIds.has(fp.canonicalId)) return fp;
          const q = qById.get(fp.canonicalId);
          return q ? buildFingerprint(q.id, q.stemMd, q.options, q.verifiedAnswer ?? "") : fp;
        });
        await writeJsonl(fpPath, updatedFps);
      }
    }
  }

  console.log(
    `[EnrichVault] Extracted ${totalPassagesCreated} shared passages (linked ${totalPassagesLinked} Qs), enriched ${totalTopicsEnriched.toLocaleString()} generic topic slugs, difficulty distribution: easy(1)=${diffDist[1].toLocaleString()}, medium(2)=${diffDist[2].toLocaleString()}, hard(3)=${diffDist[3].toLocaleString()}.`
  );
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve("scripts/enrich-vault.ts");
if (isMainModule) {
  runEnrichVault().catch((err) => {
    console.error("[EnrichVault] Failed:", err);
    process.exit(1);
  });
}
