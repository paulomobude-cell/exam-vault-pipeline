import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import pLimit from "p-limit";
import { request as playwrightRequest } from "playwright";

export type ProxyTier = "secret_priority" | "waf_piercer" | "verified_https";

export interface HuntedProxyEntry {
  proxyId: string;
  server: string;              // e.g. "socks5://1.2.3.4:1080" or "http://1.2.3.4:8080"
  maskedEndpoint: string;      // e.g. "socks5://1.2.*.*:1080" (safe for public Git ledger)
  protocol: "socks5" | "socks4" | "http" | "https";
  provider: string;            // "monosans" | "proxyscrape-v4" | "geonode" | "iplocate" | "proxifly" | "proxmint"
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

/**
 * Cloud / VPS / hosting ASNs routinely challenged by Cloudflare datacenter rules.
 * Candidates whose ASN/org does NOT match this regex (telecoms, regional ISPs, cable/fiber, universities)
 * receive top priority during hunting and rotation.
 */
const DATACENTER_ASN_REGEX =
  /\b(?:AMAZON|AWS|MICROSOFT|AZURE|GOOGLE|GCP|DIGITALOCEAN|HETZNER|OVH|CONTABO|ORACLE|LINODE|AKAMAI|VULTR|CHOOPA|CONSTANT|ALIBABA|ALICLOUD|TENCENT|CLOUDFLARE|M247|LEASEWEB|SCALEWAY|ONLINE\s*S\.?A\.?S|DATACAMP|CDN77|HOSTINGER|IONOS|KAMATERA|UPCLOUD|TERASWITCH|SHARKTECH|QUASI|FRANTECH|BUYVM|COLOCROSSING|MULTACOM|PSINet|ZENLAYER|HUAWEI\s*CLOUD|SERVERIUS|WORLDSTREAM|HETZNER|MYLOC)\b/i;

const WAF_MARKER_REGEX =
  /Just a moment\.\.\.|cf-browser-verification|cf-turnstile|_cf_chl_opt|challenge-platform|Attention Required!|Verify you are human|Access denied|sucuri_cloudproxy_js|Checking your browser/i;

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
        "User-Agent": "ExamVaultProxyHunter/3.6 (+https://github.com/paulomobude-cell/exam-vault-pipeline)",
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

/**
 * 1. Monosans (`monosans/proxy-list` - hourly verified with GeoLite ASN & exit IP metadata)
 */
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

/**
 * 2. ProxyScrape v4 Public JSON API (continuously checked every minute with SSL, anonymity & ISP metadata)
 */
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

/**
 * 3. GeoNode Public JSON API (includes ASN, org, latency & uptime percentage)
 */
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
      const chosenProto: RawCandidate["protocol"] = protos.includes("socks5")
        ? "socks5"
        : protos.includes("http") || protos.includes("https")
          ? "http"
          : protos.includes("socks4")
            ? "socks4"
            : "http";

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

/**
 * 4. Plain-text 5-to-30-min validated lists (IPLocate, Proxifly, Proxmint)
 */
async function fetchPlainListCandidates(
  url: string,
  defaultProto: "socks5" | "http",
  provider: string,
  maxLines = 220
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
    // Standard HTTP CONNECT proxies are frequently listed under https.txt; use http:// proxy scheme unless port is 443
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

  // Strongly prefer non-datacenter ISP / telecom / residential ASNs when ASN data is known
  if (c.asnOrg) {
    if (DATACENTER_ASN_REGEX.test(c.asnOrg)) {
      score -= 40;
    } else {
      score += 45;
    }
  }

  // SOCKS5 tunnels raw TCP + TLS cleanly without HTTP proxy headers
  if (c.protocol === "socks5") score += 22;
  else if (c.protocol === "http") score += 12;
  else if (c.protocol === "socks4") score += 4;

  if (c.anonymity === "elite") score += 12;
  if (c.country === "NG" || c.country === "GH" || c.country === "ZA" || c.country === "KE") score += 15;
  if (c.provider === "iplocate" || c.provider === "monosans") score += 10;

  // Faster reported latency bonus (0..20 pts)
  score += Math.max(0, 20 - Math.min(20, Math.floor(c.reportedLatencyMs / 300)));
  return score;
}

/**
 * Live Two-Stage HTTPS Tunnel Verification:
 *  - Stage 1: Must complete a real verified-TLS (`ignoreHTTPSErrors: false`) HTTPS GET to a live WP-JSON
 *    endpoint within 4.5s and return authentic JSON (blocks dead relays, honeypots, and TLS MITM proxies).
 *  - Stage 2: Probes `https://myschool.ng/classroom/english-language` (4.5s) to tag `waf_piercer` exit IPs!
 */
async function verifyCandidateLive(c: RawCandidate): Promise<HuntedProxyEntry | null> {
  const server = `${c.protocol}://${c.host}:${c.port}`;
  const t0 = Date.now();

  const ctx = await playwrightRequest
    .newContext({
      proxy: { server },
      ignoreHTTPSErrors: false, // STRICT TLS cert verification so public proxies cannot MITM HTTPS
      extraHTTPHeaders: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/json,text/html;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-NG,en-US;q=0.9,en;q=0.8",
      },
      timeout: 4_800,
    })
    .catch(() => null);

  if (!ctx) return null;

  try {
    // Stage 1: Fast verified HTTPS JSON check
    const stage1 = await ctx.get("https://passnownow.com/wp-json/wp/v2/posts?per_page=1&_fields=id", {
      timeout: 4_800,
    });
    if (stage1.status() !== 200) return null;
    const body1 = (await stage1.text()).trim();
    if (!body1.startsWith("[") || !body1.includes('"id"')) return null;

    const latencyMs = Date.now() - t0;
    let tier: ProxyTier = "verified_https";

    // Stage 2: Bonus check to see if this exit IP pierces strict Cloudflare on myschool.ng
    try {
      const stage2 = await ctx.get("https://myschool.ng/classroom/english-language", {
        timeout: 4_800,
      });
      const status2 = stage2.status();
      if (status2 >= 200 && status2 < 300) {
        const html2 = await stage2.text();
        if (!WAF_MARKER_REGEX.test(html2) && /classroom|question/i.test(html2)) {
          tier = "waf_piercer";
        }
      }
    } catch {
      // Stage 1 already succeeded; keep as verified_https
    }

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

/**
 * Hunts fresh proxies across 5 reputable keyless feeds, filters out datacenter ASNs,
 * live-verifies TLS HTTPS reachability concurrently, and caches the fastest working relays.
 */
export async function huntAndValidateFreeProxies(options: {
  forceRefresh?: boolean;
  maxShortlist?: number;
  targetVerifiedCount?: number;
  maxWallClockMs?: number;
} = {}): Promise<HuntedPoolCache> {
  if (!options.forceRefresh) {
    const cached = loadCachedHuntedProxiesSync(15);
    if (cached && cached.verifiedCount >= 5) {
      return cached;
    }
  }

  const maxShortlist = options.maxShortlist ?? 110;
  const targetVerifiedCount = options.targetVerifiedCount ?? 20;
  const deadlineMs = Date.now() + (options.maxWallClockMs ?? 38_000);

  console.log(
    "[ProxyHunter] Hunting fresh proxies across Monosans (ASN-filtered), ProxyScrape v4, GeoNode, IPLocate, Proxifly & Proxmint..."
  );

  const feedBatches = await Promise.all([
    fetchMonosansCandidates(),
    fetchProxyScrapeV4Candidates(),
    fetchGeoNodeCandidates(),
    fetchPlainListCandidates(
      "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/socks5.txt",
      "socks5",
      "iplocate",
      180
    ),
    fetchPlainListCandidates(
      "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/https.txt",
      "http",
      "iplocate",
      180
    ),
    fetchPlainListCandidates(
      "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/socks5/data.txt",
      "socks5",
      "proxifly",
      160
    ),
    fetchPlainListCandidates(
      "https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/socks5.txt",
      "socks5",
      "proxmint",
      160
    ),
  ]);

  const allRaw = feedBatches.flat();

  // Deduplicate by host:port (keeping entry with richest ASN metadata)
  const dedupedMap = new Map<string, RawCandidate>();
  for (const c of allRaw) {
    const key = `${c.host}:${c.port}`;
    const existing = dedupedMap.get(key);
    if (!existing || (!existing.asnOrg && c.asnOrg) || (existing.protocol !== "socks5" && c.protocol === "socks5")) {
      dedupedMap.set(key, c);
    }
  }

  const ranked = Array.from(dedupedMap.values())
    .map((c) => ({ c, score: scoreCandidateForShortlist(c) }))
    .sort((a, b) => b.score - a.score);

  // Enforce /16 subnet diversity (max 2 relays per /16) so we sample genuinely distinct networks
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
  const limit = pLimit(22);

  await Promise.all(
    shortlist.map((cand) =>
      limit(async () => {
        if (Date.now() >= deadlineMs) return;
        if (
          verified.length >= targetVerifiedCount &&
          verified.filter((v) => v.tier === "waf_piercer").length >= 5
        ) {
          return;
        }
        probed++;
        const ok = await verifyCandidateLive(cand);
        if (ok) {
          verified.push(ok);
        }
      })
    )
  );

  // Order verified pool: waf_piercer first -> ISP/residential ASN -> fastest measured latency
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
    `[ProxyHunter] Verified ${result.verifiedCount} live HTTPS proxies (${result.wafPiercerCount} WAF-piercers) from ${result.shortlistedProbed}/${result.candidatesFetched} candidates: ${JSON.stringify(byProvider)}`
  );

  return result;
}
