import { defaultTimers, timerElapsed, timerNow } from "@metaobjectsdev/runtime-ts/timers";

const SEARCH_TIMER_NAME = "websearch::WebSearchApi";

export interface SearchResult {
  title: string;
  url: string;
  content: string;
}

export interface SearchParams {
  query: string;
  /** SearXNG instance URL. In production this comes from the SEARCH_URL Worker
   *  secret (a self-hosted SearXNG behind Cloudflare Access); the default below
   *  is a placeholder for local dev — set SEARCH_URL to your own instance. */
  searchUrl?: string;
  /** abort the request after this many ms; defaults to 3000 */
  timeoutMs?: number;
  /** injectable for tests; defaults to global fetch */
  fetchImpl?: typeof fetch;
  /**
   * Optional Cloudflare Access service-token credentials. When BOTH are present,
   * sent as CF-Access-Client-Id / CF-Access-Client-Secret headers so the request
   * passes through any CF Access wall protecting the search endpoint.
   */
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  /**
   * Optional API token for a search endpoint that uses Bearer authentication.
   * Trimmed, then sent as `Authorization: Bearer <token>`; omitted when blank.
   * Independent of the CF Access headers, so both can be sent together.
   */
  searchApiToken?: string;
  /** Optional external abort signal (e.g. detached-council deadline). */
  signal?: AbortSignal;
}

// Placeholder for local dev only — production sets the SEARCH_URL secret. An
// unreachable default degrades gracefully: search() never throws, so a missing/
// wrong SEARCH_URL just yields no sources (the council proceeds without RAG).
const DEFAULT_SEARCH_URL = "https://searxng.example.com";
const DEFAULT_TIMEOUT_MS = 3000;
const MAX_RESULTS = 5;

/**
 * Posts a search query to a SearXNG instance and returns the top results.
 * Designed to NEVER throw — failures (network, non-200, timeout, malformed JSON)
 * are logged with `console.warn` and produce an empty array. Callers can treat an
 * empty array as "search unavailable" and degrade gracefully. Log lines never
 * include request headers, credentials or the query string.
 */
export async function search(params: SearchParams): Promise<SearchResult[]> {
  if (params.signal?.aborted) return [];
  const doFetch = params.fetchImpl ?? fetch;
  const base = params.searchUrl ?? DEFAULT_SEARCH_URL;
  const token = params.searchApiToken?.trim();
  const headers: Record<string, string> = {};
  if (params.cfAccessClientId && params.cfAccessClientSecret) {
    headers["CF-Access-Client-Id"] = params.cfAccessClientId;
    headers["CF-Access-Client-Secret"] = params.cfAccessClientSecret;
  }
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  params.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), params.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const start = timerNow();
  let failed = false;
  let target = "(invalid search URL)";
  let queryString = "";

  try {
    const url = new URL("/search", base);
    url.searchParams.set("q", params.query);
    url.searchParams.set("format", "json");
    url.searchParams.set("safesearch", "1");
    target = `${url.host}${url.pathname}`;
    queryString = url.search;

    const res = await doFetch(url.toString(), { signal: controller.signal, headers });
    if (!res.ok) {
      failed = true;
      console.warn(`search failed: HTTP ${res.status} from ${target}`);
      return [];
    }
    const data = (await res.json()) as { results?: Array<Partial<SearchResult>> };
    return (data.results ?? []).slice(0, MAX_RESULTS).map((r) => ({
      title: r.title ?? "",
      url: r.url ?? "",
      content: r.content ?? "",
    }));
  } catch (err) {
    failed = true;
    // A runtime's error message can quote the request (e.g. a rejected header
    // value or URL), so strip anything sensitive before logging it.
    const detail = redact(
      err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      [token, params.cfAccessClientId, params.cfAccessClientSecret, queryString],
    );
    console.warn(`search failed: ${target}: ${detail}`);
    return [];
  } finally {
    clearTimeout(timeout);
    params.signal?.removeEventListener("abort", onExternalAbort);
    defaultTimers.record(SEARCH_TIMER_NAME, "search", timerElapsed(start), failed);
  }
}

function redact(text: string, secrets: Array<string | undefined>): string {
  return secrets.reduce<string>((out, s) => (s ? out.split(s).join("[redacted]") : out), text);
}
