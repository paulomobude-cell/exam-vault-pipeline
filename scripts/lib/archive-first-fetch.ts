import { classifyHttpResponse, HostCircuitBreaker } from "./waf-circuit.js";

export interface ArchiveFirstResult {
  html: string | null;
  route: "live" | "wayback_id" | "circuit_open_wayback" | "blocked";
  status?: number;
}

export async function fetchWaybackRawHtml(targetUrl: string): Promise<string | null> {
  const cdxUrl =
    `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(targetUrl)}` +
    `&output=json&fl=timestamp&filter=statuscode:200&limit=1&sort=timestamp:desc`;
  try {
    const cdxRes = await fetch(cdxUrl, { signal: AbortSignal.timeout(12_000) });
    if (!cdxRes.ok) return null;
    const rows = (await cdxRes.json()) as string[][];
    const ts = rows?.[1]?.[0];
    if (!ts) return null;

    const replayRes = await fetch(`https://web.archive.org/web/${ts}id_/${targetUrl}`, {
      headers: { "User-Agent": "ExamVaultArchiveFallback/3.10" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!replayRes.ok) return null;
    const html = await replayRes.text();
    return classifyHttpResponse(replayRes.status, html.slice(0, 4096)) === "ok" ? html : null;
  } catch {
    return null;
  }
}

export async function fetchWithArchiveFallback(
  targetUrl: string,
  breaker: HostCircuitBreaker
): Promise<ArchiveFirstResult> {
  if (breaker.isOpen(targetUrl)) {
    const archived = await fetchWaybackRawHtml(targetUrl);
    return { html: archived, route: archived ? "circuit_open_wayback" : "blocked" };
  }

  try {
    const res = await fetch(targetUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
      signal: AbortSignal.timeout(12_000),
    });
    const html = await res.text();
    const kind = classifyHttpResponse(res.status, html.slice(0, 4096));

    if (kind === "ok") {
      breaker.recordOutcome(targetUrl, "ok", res.status);
      return { html, route: "live", status: res.status };
    }

    breaker.recordOutcome(targetUrl, kind, res.status, `http_${res.status}`);
    if (kind === "waf_block" || kind === "rate_limited") {
      const archived = await fetchWaybackRawHtml(targetUrl);
      return { html: archived, route: archived ? "wayback_id" : "blocked", status: res.status };
    }
    return { html: null, route: "blocked", status: res.status };
  } catch (err) {
    breaker.recordOutcome(targetUrl, "transient_error", undefined, String(err));
    const archived = await fetchWaybackRawHtml(targetUrl);
    return { html: archived, route: archived ? "wayback_id" : "blocked" };
  }
}
