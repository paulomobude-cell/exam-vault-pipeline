import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import pLimit from "p-limit";
import { request as playwrightRequest } from "playwright";

export type ProxyTier = "secret_priority" | "waf_piercer" | "verified_https";

export interface HuntedProxyEntry {
  proxyId: string;
  server: string;
  maskedEndpoint: string;
  protocol: "socks5" | "socks4" | "http" | "https";
  provider: string;
  tier: ProxyTier;
  country: string;
  asnOrg: string;
  isLikelyResidentialOrIsp: boolean;
  probeLatencyMs: number;
  verifiedAt: string;
}

export interface HuntedPoolCache {
  huntedAt: string;
  candidatesFetched: number;
  shortlistedProbed: number;
  verifiedCount: number;
  wafPiercerCount: number;
  byProvider: Record<string, number>;
  proxies: HuntedProxyEntry[];
}

export const HUNTED_POOL_TMP_PATH = "/tmp/exam-vault-hunted-proxies.json";

const DATACENTER_ASN_REGEX =
  /\b(?:AMAZON|AWS|MICROSOFT|AZURE|GOOGLE|GCP|DIGITALOCEAN|HETZNER|OVH|CONTABO|ORACLE|LINODE|AKAMAI|VULTR|CHOOPA|CONSTANT|ALIBABA|ALICLOUD|TENCENT|CLOUDFLARE|M247|LEASEWEB|SCALEWAY|ONLINE\s*S\.?A\.?S|DATACAMP|CDN77|HOSTINGER|IONOS|KAMATERA|UPCLOUD|TERASWITCH|SHARKTECH|QUASI|FRANTECH|BUYVM|COLOCROSSING|MULTACOM|PSINet|ZENLAYER|HUAWEI\s*CLOUD|SERVERIUS|WORLDSTREAM|MYLOC|COGENTO)\b/i;

/**
 * Detects WAF / Turnstile / captive interstitials regardless of HTML payload size.
 * Previously `bodyText.length < 18_000` let 25+ KB Cloudflare `window._cf_chl_opt` challenge pages
 * masquerade as valid HTTP 200 content.
 */
export function isTrueWafInterstitial(status: number, bodyText: string): boolean {
  if (status === 401 || status === 403 || status === 429 || status === 503) return true;
  if (status < 200 || status >= 400) return true;

  const trimmed = bodyText.trim();
  if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
    return false;
  }

  // Hard interstitial signatures that never appear on normal rendered articles/questions
  if (
    /window\._cf_chl_opt|<form[^>]+id=["']challenge-form["']|cdn-cgi\/challenge-platform\/h\/|cf-browser-verification|sucuri_cloudproxy_js|__ddg_mark_/i.test(
      bodyText
    )
  ) {
    return true;
  }

  const titleMatch = bodyText.match(/<title[^>]*>([\s\S]{0,180}?)<\/title>/i);
  const title = (titleMatch?.[1] ?? "").trim();
  if (
    /Just a moment|Attention Required|Security Check|Access denied|Checking your browser|Verify you are human|One more step|Please Wait\.\.\.|DDOS-GUARD|Sucuri WebSite Firewall/i.test(
      title
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Positive Target-DOM Proof:
 * Rejects captive/poison HTTP-200 proxy responses (blank shells, router pages, custom bot challenges)
 * that lack the target website's authentic application markup.
 */
export function hasExpectedTargetDom(url: string, status: number, bodyText: string): boolean {
  if (status === 404 || status === 400) return true;
  if (status < 200 || status >= 300) return false;
  if (isTrueWafInterstitial(status, bodyText)) return false;

  const trimmed = bodyText.trim();
  if (/\/wp-json\//i.test(url)) {
    return trimmed.startsWith("[") || trimmed.startsWith("{");
  }

  // Myschool classroom JSON API: accept a genuine JSON envelope instead of expecting HTML cards.
  if (/myschool\.ng\/api\/web\/v1\/classroom\//i.test(url)) {
    if (!trimmed.startsWith("{")) return false;
    try {
      const parsed = JSON.parse(trimmed) as { status?: number | string; data?: unknown };
      return Boolean(parsed && (parsed.status === 1 || parsed.status === "1" || parsed.data));
    } catch {
      return false;
    }
  }

  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return trimmed.length > 200;
  }

  if (host.includes("myschool.ng")) {
    // Must contain authentic Myschool classroom question cards OR the real Myschool classroom filter UI + navbar
    const hasQuestionCards =
      /class=["'][^"']*question-item|class=["'][^"']*question-desc|View\s+Explanation|Correct\s+(?:Option|Answer)/i.test(
        bodyText
      );
    const hasAuthenticClassroomChrome =
      /myschool\.ng\/classroom/i.test(bodyText) &&
      /<nav\b/i.test(bodyText) &&
      /exam_type|Filter\s+Questions|Select\s+Subject/i.test(bodyText);
    return hasQuestionCards || hasAuthenticClassroomChrome;
  }

  if (host.includes("assure.ng")) {
    return (
      /assure\.ng/i.test(bodyText) &&
      /(?:<article\b|entry-title|entry-content|qmn_quiz_container|mlw_qmn_question|wp-content\/themes\/)/i.test(
        bodyText
      )
    );
  }

  if (host.includes("passnownow.com")) {
    return /passnownow\.com/i.test(bodyText) && /(?:<article\b|entry-content|post-content|wp-content)/i.test(bodyText);
  }

  if (host.includes("myschoolgist.com")) {
    return /myschoolgist\.com/i.test(bodyText) && /(?:<article\b|entry-content|wp-content)/i.test(bodyText);
  }

  return trimmed.length > 200;
}

interface RawCandidate {
  protocol: "socks5" | "socks4" | "http" | "https";
  host: string;
  port: number;
  provider: string;
  country: string;
  asnOrg: string;
  reportedLatencyMs: number;
  anonymity: string;
}

function maskIpEndpoint(protocol: string, host: string, port: number): string {
  const ipv4 = host.split(".");
  if (ipv4.length === 4 && ipv4.every((o) => /^\d+$/.test(o))) {
    return `${protocol}://${ipv4[0]}.${ipv4[1]}.*.*:${port}`;
  }
  return `${protocol}://${host.slice(0, 6)}***:${port}`;
}

function isValidPublicIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (nums[0] === 10 || nums[0] === 127 || nums[0] === 0) return false;
  if (nums[0] === 192 && nums[1] === 168) return false;
  if (nums[0] === 172 && nums[1] >= 16 && nums[1] <= 31) return false;
  if (nums[0] === 169 && nums[1] === 254) return false;
  if (nums[0] >= 224) return false;
  return true;
}

function subnet16(ip: string): string {
  const p = ip.split(".");
  return p.length === 4 ? `${p[0]}.${p[1]}` : ip;
}

async function fetchTextFast(url: string, timeoutMs = 10_000): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "ExamVaultProxyHunter/3.8 (+https://github.com/paulomobude-cell/exam-vault-pipeline)",
        Accept: "application/json,text/plain,*/*",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

async function fetchMonosansCandidates(): Promise<RawCandidate[]> {
  const out: RawCandidate[] = [];
  const raw = await fetchTextFast("https://raw.githubusercontent.com/monosans/proxy-list/main/proxies.json", 12_000);
  if (!raw) return out;

  try {
    const arr = JSON.parse(raw) as any[];
    if (!Array.isArray(arr)) return out;

    for (const item of arr) {
      const proto = String(item?.protocol ?? "").toLowerCase();
      if (!["socks5", "http", "socks4"].includes(proto)) continue;
      if (item?.username || item?.password) continue;

      const host = String(item?.host ?? "").trim();
      const port = Number(item?.port ?? 0);
      if (!isValidPublicIpv4(host) || port <= 0 || port > 65535) continue;

      const asnNum = item?.asn?.autonomous_system_number ? `AS${item.asn.autonomous_system_number}` : "";
      const asnName = String(item?.asn?.autonomous_system_organization ?? "").trim();
      const asnOrg = [asnNum, asnName].filter(Boolean).join(" ").trim();
      const country = String(item?.geolocation?.country?.iso_code ?? "UN").toUpperCase();
      const timeoutSec = typeof item?.timeout === "number" ? item.timeout : 3;

      out.push({
        protocol: proto as RawCandidate["protocol"],
        host,
        port,
        provider: "monosans",
        country,
        asnOrg,
        reportedLatencyMs: Math.round(timeoutSec * 1000),
        anonymity: "elite",
      });
    }
  } catch {
    // Ignore malformed upstream JSON
  }
  return out;
}

async function fetchProxyScrapeV4Candidates(): Promise<RawCandidate[]> {
  const out: RawCandidate[] = [];
  const url =
    "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=all&timeout=5500&country=all&ssl=yes&anonymity=elite,anonymous&format=json&limit=400";
  const raw = await fetchTextFast(url, 11_000);
  if (!raw) return out;

  try {
    const parsed = JSON.parse(raw) as { proxies?: any[] };
    for (const item of parsed?.proxies ?? []) {
      if (item?.alive === false) continue;
      const proto = String(item?.protocol ?? "http").toLowerCase();
      if (!["socks5", "http", "https", "socks4"].includes(proto)) continue;

      const anonymity = String(item?.anonymity ?? "").toLowerCase();
      if (anonymity === "transparent") continue;

      const host = String(item?.ip ?? "").trim();
      const port = Number(item?.port ?? 0);
      if (!isValidPublicIpv4(host) || port <= 0 || port > 65535) continue;

      const ipData = item?.ip_data ?? {};
      const asnOrg = [ipData.as, ipData.org, ipData.isp].filter(Boolean).join(" ").trim();
      const country = String(ipData.countryCode ?? "UN").toUpperCase();
      const reportedLatencyMs = typeof item?.timeout === "number" ? Math.round(item.timeout) : 2500;

      out.push({
        protocol: (proto === "https" ? "http" : proto) as RawCandidate["protocol"],
        host,
        port,
        provider: "proxyscrape-v4",
        country,
        asnOrg,
        reportedLatencyMs,
        anonymity: anonymity || "anonymous",
      });
    }
  } catch {
    // Ignore parse error
  }
  return out;
}

async function fetchGeoNodeCandidates(): Promise<RawCandidate[]> {
  const out: RawCandidate[] = [];
  const url =
    "https://proxylist.geonode.com/api/proxy-list?limit=150&page=1&sort_by=lastChecked&sort_type=desc";
  const raw = await fetchTextFast(url, 11_000);
  if (!raw) return out;

  try {
    const parsed = JSON.parse(raw) as { data?: any[] };
    for (const item of parsed?.data ?? []) {
      const anonymity = String(item?.anonymityLevel ?? "").toLowerCase();
      if (anonymity === "transparent") continue;
      if (typeof item?.upTime === "number" && item.upTime < 35) continue;

      const host = String(item?.ip ?? "").trim();
      const port = Number(item?.port ?? 0);
      if (!isValidPublicIpv4(host) || port <= 0 || port > 65535) continue;

      const protos: string[] = Array.isArray(item?.protocols)
        ? item.protocols.map((p: any) => String(p).toLowerCase())
        : ["http"];
      const chosenProto: RawCandidate["protocol"] = protos.includes("http") || protos.includes("https")
        ? "http"
        : protos.includes("socks5")
          ? "socks5"
          : "socks4";

      const asnOrg = [item?.asn, item?.org, item?.isp].filter(Boolean).join(" ").trim();
      const country = String(item?.country ?? "UN").toUpperCase();
      const reportedLatencyMs = typeof item?.latency === "number" ? Math.round(item.latency) : 2000;

      out.push({
        protocol: chosenProto,
        host,
        port,
        provider: "geonode",
        country,
        asnOrg,
        reportedLatencyMs,
        anonymity: anonymity || "elite",
      });
    }
  } catch {
    // Ignore parse error
  }
  return out;
}

async function fetchPlainListCandidates(
  url: string,
  defaultProto: "socks5" | "http",
  provider: string,
  maxLines = 200
): Promise<RawCandidate[]> {
  const raw = await fetchTextFast(url, 9_000);
  if (!raw) return [];

  const out: RawCandidate[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (out.length >= maxLines) break;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const m = trimmed.match(/^(?:(socks5|socks4|https?):\/\/)?(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})$/i);
    if (!m) continue;

    const rawScheme = (m[1] ?? defaultProto).toLowerCase();
    const port = Number(m[3]);
    const host = m[2];
    if (!isValidPublicIpv4(host) || port <= 0 || port > 65535) continue;

    const protocol: RawCandidate["protocol"] =
      rawScheme === "socks5"
        ? "socks5"
        : rawScheme === "socks4"
          ? "socks4"
          : rawScheme === "https" && port === 443
            ? "https"
            : "http";

    out.push({
      protocol,
      host,
      port,
      provider,
      country: "UN",
      asnOrg: "",
      reportedLatencyMs: 2200,
      anonymity: "anonymous",
    });
  }
  return out;
}

function scoreCandidateForShortlist(c: RawCandidate): number {
  let score = 0;

  if (c.asnOrg) {
    if (DATACENTER_ASN_REGEX.test(c.asnOrg)) {
      score -= 40;
    } else {
      score += 45;
    }
  }

  if (c.protocol === "http") score += 20;
  else if (c.protocol === "socks5") score += 20;
  else if (c.protocol === "socks4") score += 4;

  if (c.anonymity === "elite") score += 12;
  if (c.country === "NG" || c.country === "GH" || c.country === "ZA" || c.country === "KE") score += 18;
  if (c.provider === "proxyscrape-v4" || c.provider === "geonode" || c.provider === "monosans") score += 10;

  score += Math.max(0, 20 - Math.min(20, Math.floor(c.reportedLatencyMs / 300)));
  return score;
}

/**
 * Strict Positive-DOM Live Verification:
 *  - Probe 1 (`myschool.ng/classroom/english-language`): ONLY tags `waf_piercer` if the proxy
 *    delivers real `.question-item` / `.question-desc` AND `View Explanation` question cards!
 *  - Probe 2 (`assure.ng/category/wassce-practice-test/`): ONLY tags `verified_https` if the proxy
 *    delivers real `<article>` / `.entry-title` assessment links from `assure.ng`.
 */
async function verifyCandidateLive(c: RawCandidate): Promise<HuntedProxyEntry | null> {
  const server = `${c.protocol}://${c.host}:${c.port}`;
  const t0 = Date.now();

  const ctx = await playwrightRequest
    .newContext({
      proxy: { server },
      ignoreHTTPSErrors: false,
      extraHTTPHeaders: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-NG,en-US;q=0.9,en;q=0.8",
      },
      timeout: 9_500,
    })
    .catch(() => null);

  if (!ctx) return null;

  try {
    let tier: ProxyTier | null = null;
    let latencyMs = 0;

    // Probe 1: Must return genuine Myschool English classroom question cards
    try {
      const probeUrl1 = "https://myschool.ng/classroom/english-language";
      const res1 = await ctx.get(probeUrl1, { timeout: 9_500 });
      const status1 = res1.status();
      if (status1 >= 200 && status1 < 300) {
        const html1 = await res1.text();
        const hasRealClassroomCards =
          !isTrueWafInterstitial(status1, html1) &&
          /class=["'][^"']*(?:question-item|question-desc)/i.test(html1) &&
          /View\s+Explanation/i.test(html1);
        if (hasRealClassroomCards) {
          tier = "waf_piercer";
          latencyMs = Date.now() - t0;
        }
      }
    } catch {
      // Fall through to Probe 2
    }

    // Probe 2: Secondary check against assure.ng public category HTML with positive DOM verification
    if (!tier) {
      const t1 = Date.now();
      const probeUrl2 = "https://www.assure.ng/category/wassce-practice-test/";
      const res2 = await ctx.get(probeUrl2, { timeout: 9_000 });
      const status2 = res2.status();
      if (status2 >= 200 && status2 < 300) {
        const html2 = await res2.text();
        if (
          hasExpectedTargetDom(probeUrl2, status2, html2) &&
          /(?:practice-test|assessment|questions)/i.test(html2)
        ) {
          tier = "verified_https";
          latencyMs = Date.now() - t1;
        }
      }
    }

    if (!tier) return null;

    const hash = crypto.createHash("sha256").update(server).digest("hex").slice(0, 8);
    const isLikelyResidentialOrIsp = Boolean(c.asnOrg) && !DATACENTER_ASN_REGEX.test(c.asnOrg);

    return {
      proxyId: `hunt_${hash}`,
      server,
      maskedEndpoint: maskIpEndpoint(c.protocol, c.host, c.port),
      protocol: c.protocol,
      provider: c.provider,
      tier,
      country: c.country || "UN",
      asnOrg: c.asnOrg ? c.asnOrg.slice(0, 48) : "unlabeled-asn",
      isLikelyResidentialOrIsp,
      probeLatencyMs: latencyMs,
      verifiedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  } finally {
    await ctx.dispose().catch(() => {});
  }
}

export function loadCachedHuntedProxiesSync(maxAgeMinutes = 25): HuntedPoolCache | null {
  try {
    if (!fs.existsSync(HUNTED_POOL_TMP_PATH)) return null;
    const parsed = JSON.parse(fs.readFileSync(HUNTED_POOL_TMP_PATH, "utf8")) as HuntedPoolCache;
    const ageMin = (Date.now() - Date.parse(parsed.huntedAt)) / 60_000;
    if (!Number.isFinite(ageMin) || ageMin > maxAgeMinutes) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function huntAndValidateFreeProxies(options: {
  forceRefresh?: boolean;
  maxShortlist?: number;
  targetVerifiedCount?: number;
  maxWallClockMs?: number;
} = {}): Promise<HuntedPoolCache> {
  if (!options.forceRefresh) {
    const cached = loadCachedHuntedProxiesSync(15);
    if (cached && cached.verifiedCount >= 4) {
      return cached;
    }
  }

  const maxShortlist = options.maxShortlist ?? 150;
  const targetVerifiedCount = options.targetVerifiedCount ?? 18;
  const deadlineMs = Date.now() + (options.maxWallClockMs ?? 48_000);

  console.log(
    "[ProxyHunter] Hunting positive-DOM verified proxies across Monosans, ProxyScrape v4, GeoNode, IPLocate, Proxifly & Proxmint..."
  );

  const feedBatches = await Promise.all([
    fetchMonosansCandidates(),
    fetchProxyScrapeV4Candidates(),
    fetchGeoNodeCandidates(),
    fetchPlainListCandidates(
      "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/https.txt",
      "http",
      "iplocate",
      180
    ),
    fetchPlainListCandidates(
      "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/socks5.txt",
      "socks5",
      "iplocate",
      180
    ),
    fetchPlainListCandidates(
      "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt",
      "http",
      "proxifly",
      160
    ),
    fetchPlainListCandidates(
      "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/socks5/data.txt",
      "socks5",
      "proxifly",
      160
    ),
    fetchPlainListCandidates(
      "https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/https.txt",
      "http",
      "proxmint",
      160
    ),
  ]);

  const allRaw = feedBatches.flat();

  const dedupedMap = new Map<string, RawCandidate>();
  for (const c of allRaw) {
    const key = `${c.host}:${c.port}`;
    const existing = dedupedMap.get(key);
    if (!existing || (!existing.asnOrg && c.asnOrg)) {
      dedupedMap.set(key, c);
    }
  }

  const ranked = Array.from(dedupedMap.values())
    .map((c) => ({ c, score: scoreCandidateForShortlist(c) }))
    .sort((a, b) => b.score - a.score);

  const subnetCounts = new Map<string, number>();
  const shortlist: RawCandidate[] = [];
  for (const { c } of ranked) {
    if (shortlist.length >= maxShortlist) break;
    const net = subnet16(c.host);
    const count = subnetCounts.get(net) ?? 0;
    if (count >= 2) continue;
    subnetCounts.set(net, count + 1);
    shortlist.push(c);
  }

  const verified: HuntedProxyEntry[] = [];
  let probed = 0;
  const limit = pLimit(28);

  const probeWithHardCap = (cand: RawCandidate, capMs: number): Promise<HuntedProxyEntry | null> => {
    let timer: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), capMs);
      timer.unref?.();
    });
    return Promise.race([verifyCandidateLive(cand).catch(() => null), timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };

  await Promise.all(
    shortlist.map((cand) =>
      limit(async () => {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 1_500) return;
        if (
          verified.length >= targetVerifiedCount &&
          verified.filter((v) => v.tier === "waf_piercer").length >= 6
        ) {
          return;
        }
        probed++;
        const ok = await probeWithHardCap(cand, Math.min(14_000, remainingMs));
        if (ok) {
          verified.push(ok);
        }
      })
    )
  );

  verified.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier === "waf_piercer" ? -1 : 1;
    if (a.isLikelyResidentialOrIsp !== b.isLikelyResidentialOrIsp) {
      return a.isLikelyResidentialOrIsp ? -1 : 1;
    }
    return a.probeLatencyMs - b.probeLatencyMs;
  });

  const byProvider: Record<string, number> = {};
  for (const v of verified) {
    byProvider[v.provider] = (byProvider[v.provider] ?? 0) + 1;
  }

  const result: HuntedPoolCache = {
    huntedAt: new Date().toISOString(),
    candidatesFetched: dedupedMap.size,
    shortlistedProbed: probed,
    verifiedCount: verified.length,
    wafPiercerCount: verified.filter((v) => v.tier === "waf_piercer").length,
    byProvider,
    proxies: verified,
  };

  fs.mkdirSync(path.dirname(HUNTED_POOL_TMP_PATH), { recursive: true });
  fs.writeFileSync(HUNTED_POOL_TMP_PATH, JSON.stringify(result, null, 2) + "\n", "utf8");

  console.log(
    `[ProxyHunter] Verified ${result.verifiedCount} positive-DOM proxies (${result.wafPiercerCount} true myschool.ng card-verified WAF-piercers) from ${result.shortlistedProbed}/${result.candidatesFetched} candidates: ${JSON.stringify(byProvider)}`
  );

  return result;
}
