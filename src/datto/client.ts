/**
 * Thin client for the Datto RMM v2 REST API. Every tool goes through dattoRequest().
 *
 * Rate limits: Datto allows 600 reads and 100 writes per rolling 60 s for the whole account,
 * answers 429 above that, and blocks the source IP (403, about 5 minutes) when calls continue
 * after a 429. So a 429 is never retried, and further calls fail locally until the wait is over.
 */
import { config } from "../config.js";
import { log } from "../log.js";

export type QueryValue = string | number | boolean | undefined | null;

export interface DattoRequest {
  method?: "GET" | "POST" | "PUT";
  /** Path below /api/v2, e.g. `/device/<uid>`, or a nextPageUrl returned by the API. */
  path: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
  signal?: AbortSignal;
}

export class DattoApiError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string
  ) {
    super(httpErrorMessage(status, detail));
  }
}

/** A 429, the IP block that can follow it, or a call held back while either is in effect. */
export class DattoRateLimitError extends Error {
  constructor(
    readonly retryAfterSeconds: number,
    reason: string
  ) {
    super(`${reason} Don't retry sooner: continuing gets this server's IP blocked. Try again in ${retryAfterSeconds} s.`);
  }
}

function httpErrorMessage(status: number, detail: string): string {
  const suffix = detail ? ` Upstream said: ${detail}` : "";
  switch (status) {
    case 400:
      return `Datto RMM rejected the request as invalid (HTTP 400). Check the arguments and UIDs.${suffix}`;
    case 401:
      return `Datto RMM rejected the access token (HTTP 401). Check DATTO_API_KEY, DATTO_API_SECRET and DATTO_PLATFORM.${suffix}`;
    case 403:
      return `Permission denied (HTTP 403). The API user's security level may not allow this action, or may not include this site or device.${suffix}`;
    case 404:
      return `Not found (HTTP 404). Check the UID; the list and find tools return valid ones.${suffix}`;
    default:
      return status >= 500
        ? `Datto RMM had a server error (HTTP ${status}).${suffix}`
        : `Datto RMM returned HTTP ${status}.${suffix}`;
  }
}

/** Pulls a short human-readable message out of an error body. */
function extractDetail(text: string): string {
  if (!text) return "";
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    const candidate = data.errorMessage ?? data.message ?? data.error_description ?? data.error ?? data;
    return (typeof candidate === "string" ? candidate : JSON.stringify(candidate)).slice(0, 500);
  } catch {
    return text.replace(/\s+/g, " ").slice(0, 500);
  }
}

// ---- Rate-limit state (process-wide: Datto counts per account and blocks per IP) ----

const RATE_WINDOW_S = 60;
const IP_BLOCK_S = 300;

let heldUntil = 0;
let holdReason = "";
/** A 403 that arrives before this time is read as the IP block rather than a permissions error. */
let blockSuspectedUntil = 0;

function hold(seconds: number, reason: string): DattoRateLimitError {
  heldUntil = Math.max(heldUntil, Date.now() + seconds * 1000);
  holdReason = reason;
  return new DattoRateLimitError(seconds, reason);
}

function assertNotHeld(): void {
  const remaining = Math.ceil((heldUntil - Date.now()) / 1000);
  if (remaining > 0) throw new DattoRateLimitError(remaining, holdReason);
}

/** Whole seconds from a Retry-After header (seconds or HTTP date), or the 60 s window. */
function retryAfterSeconds(header: string | null): number {
  if (!header) return RATE_WINDOW_S;
  const seconds = /^\d+$/.test(header.trim()) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(seconds) ? Math.min(Math.max(1, Math.ceil(seconds)), 3600) : RATE_WINDOW_S;
}

function throwIfRateLimited(response: Response, text: string): void {
  if (response.status === 429) {
    const seconds = retryAfterSeconds(response.headers.get("retry-after"));
    blockSuspectedUntil = Date.now() + (seconds + IP_BLOCK_S) * 1000;
    throw hold(seconds, "Datto RMM rate-limited the request (HTTP 429).");
  }
  if (response.status === 403 && (Date.now() < blockSuspectedUntil || /rate[\s_-]?limit|too many requests/i.test(text))) {
    throw hold(IP_BLOCK_S, "Datto RMM blocked this server's IP after rate-limit violations (HTTP 403).");
  }
}

// ---- HTTP ----

async function send(url: string | URL, init: RequestInit, signal?: AbortSignal): Promise<{ response: Response; text: string }> {
  assertNotHeld();
  const signals = [AbortSignal.timeout(config.dattoRequestTimeoutMs)];
  if (signal) signals.push(signal);
  try {
    // Never follow redirects: they would carry the request away from the configured API host
    const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.any(signals) });
    const text = await response.text();
    throwIfRateLimited(response, text);
    return { response, text };
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      const sent = init.method === "GET" ? "" : " The change may still have gone through, so check before trying again.";
      throw new Error(`Datto RMM did not respond within ${Math.round(config.dattoRequestTimeoutMs / 1000)}s.${sent}`);
    }
    throw error;
  }
}

// ---- Access token ----

let token: { value: string; expiresAt: number } | undefined;
let pendingToken: Promise<string> | undefined;

async function requestToken(): Promise<string> {
  const { dattoApiKey, dattoApiSecret } = config;
  if (!dattoApiKey || !dattoApiSecret) {
    throw new Error("Datto RMM credentials are missing. Set DATTO_API_KEY and DATTO_API_SECRET on the server.");
  }
  const { response, text } = await send(`${config.dattoApiUrl}/auth/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      // Datto's published public client; the API key and secret are the actual credentials
      Authorization: `Basic ${Buffer.from("public-client:public").toString("base64")}`
    },
    body: new URLSearchParams({ grant_type: "password", username: dattoApiKey, password: dattoApiSecret })
  });
  if (!response.ok) {
    throw new Error(
      `Datto RMM refused the API key (HTTP ${response.status}). Check DATTO_API_KEY, DATTO_API_SECRET and DATTO_PLATFORM, and that API access is enabled.`
    );
  }
  const data = JSON.parse(text) as { access_token: string; expires_in?: number };
  // Renew five minutes early
  token = { value: data.access_token, expiresAt: Date.now() + ((data.expires_in ?? 3600) - 300) * 1000 };
  return data.access_token;
}

/** Cached access token; concurrent callers share one request. */
async function getAccessToken(): Promise<string> {
  if (token && Date.now() < token.expiresAt) return token.value;
  pendingToken ??= requestToken().finally(() => {
    pendingToken = undefined;
  });
  return pendingToken;
}

// ---- Requests ----

function buildUrl(path: string, query?: Record<string, QueryValue>): URL {
  const base = `${config.dattoApiUrl}/api/`;
  if (/^https?:/i.test(path)) {
    const next = new URL(path);
    // The token only ever goes to the configured API, whatever a response body says
    if (!next.href.startsWith(base)) throw new Error("Datto RMM returned a paging URL outside the configured API.");
    return next;
  }
  const url = new URL(`${base}v2${path}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  return url;
}

/**
 * Calls the Datto RMM API. Retries once with a new token on 401, and once on a 5xx for GET
 * only, so a job or change is never submitted twice. Returns null for empty bodies.
 */
export async function dattoRequest<T = unknown>(request: DattoRequest): Promise<T> {
  const url = buildUrl(request.path, request.query);
  const method = request.method ?? "GET";
  let renewed = false;
  let retried = false;

  for (;;) {
    const accessToken = await getAccessToken();
    const sentAt = Date.now();
    const { response, text } = await send(
      url,
      {
        method,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
          ...(request.body !== undefined ? { "Content-Type": "application/json" } : {})
        },
        body: request.body !== undefined ? JSON.stringify(request.body) : undefined
      },
      request.signal
    );
    log.debug("Datto RMM API call", { method, path: url.pathname, status: response.status, ms: Date.now() - sentAt });

    if (response.status === 401 && !renewed) {
      renewed = true;
      if (token?.value === accessToken) token = undefined;
      continue;
    }
    if (response.status >= 500 && method === "GET" && !retried) {
      retried = true;
      await new Promise(resolve => setTimeout(resolve, 1000));
      continue;
    }
    if (!response.ok) throw new DattoApiError(response.status, extractDetail(text));
    if (!text.trim()) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`Datto RMM returned something other than JSON (HTTP ${response.status}): ${text.slice(0, 200)}`);
    }
  }
}

/** Encodes a path segment. */
export const seg = (value: string | number) => encodeURIComponent(String(value));

// ---- Paging ----

/** Largest page the API returns. */
const PAGE_SIZE = 250;
/** Safety stop, well inside the 600-reads-a-minute limit. */
const MAX_PAGES = 100;

export interface Page<T> {
  items: T[];
  /** True when more matching items exist than were returned. */
  hasMore: boolean;
}

/**
 * Reads list pages (following nextPageUrl) until `max` items pass `filter`.
 * `key` is the property of the response that holds the items.
 */
export async function dattoList<T>(
  path: string,
  key: string,
  options: { max: number; query?: Record<string, QueryValue>; filter?: (item: T) => boolean; signal?: AbortSignal }
): Promise<Page<T>> {
  const { max, filter, signal } = options;
  const items: T[] = [];
  const pageSize = filter ? PAGE_SIZE : Math.min(max, PAGE_SIZE);
  let next: string | null | undefined = path;

  for (let page = 0; next; page++) {
    if (page >= MAX_PAGES) return { items, hasMore: true };
    const query: Record<string, QueryValue> | undefined = page === 0 ? { ...options.query, max: pageSize } : undefined;
    const data: Record<string, unknown> | null = await dattoRequest<Record<string, unknown> | null>({ path: next, query, signal });
    for (const item of (data?.[key] as T[] | undefined) ?? []) {
      if (filter && !filter(item)) continue;
      if (items.length >= max) return { items, hasMore: true };
      items.push(item);
    }
    next = (data?.pageDetails as { nextPageUrl?: string | null } | undefined)?.nextPageUrl;
    if (next && !filter && items.length >= max) return { items, hasMore: true };
  }
  return { items, hasMore: false };
}
