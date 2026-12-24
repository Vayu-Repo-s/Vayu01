/**
 * Minimal Meta Graph API client.
 *
 * - The access token is sent as a query parameter (Graph's documented form)
 *   and never appears in thrown errors or logs; URLs are never logged.
 * - Usage headers are reported on every response via onUsage, so callers can
 *   persist them (sync_runs.usage_headers) and stop before Meta blocks them.
 * - Only graph.facebook.com is ever contacted, including paging.next links.
 * - A page Meta refuses as too large (code 1, "reduce the amount of data") is
 *   retried at the same cursor with a halved `limit`, down to a floor.
 * - A transient Meta failure (HTTP 5xx, `is_transient: true`, code 2, or
 *   code 1 "An unknown error occurred") is retried up to twice, after a short
 *   wait (TRANSIENT_RETRY_DELAYS_MS). Auth, permission, throttle and
 *   "reduce the amount of data" errors are never retried this way.
 */
import { createHmac } from "node:crypto";
import { z } from "zod";
import { SyncUserError } from "./errors";
import { isThrottleErrorCode, parseUsageHeaders, type MetaUsage } from "./rate-limit";

const GRAPH_HOST = "graph.facebook.com";
const DEFAULT_TIMEOUT_MS = 60_000;
/** Graph's own default page size, and the smallest page we shrink to. */
export const MIN_PAGE_LIMIT = 25;
/** Pages fetched per paginate() call. Retries at a smaller limit don't count. */
const DEFAULT_MAX_PAGES = 1_000;
/** Waits before each retry of a transient Meta failure (so at most 2 retries). */
export const TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type MetaErrorKind = "throttle" | "auth" | "permission" | "not_found" | "other";

export class MetaApiError extends Error {
  readonly kind: MetaErrorKind;
  readonly code: number | null;
  readonly subcode: number | null;
  readonly httpStatus: number | null;
  readonly usage: MetaUsage | null;
  /** Meta's own `is_transient` flag on the error. */
  readonly transient: boolean;

  constructor({
    message,
    kind,
    code,
    subcode,
    httpStatus,
    usage,
    transient = false,
  }: {
    message: string;
    kind: MetaErrorKind;
    code: number | null;
    subcode: number | null;
    httpStatus: number | null;
    usage: MetaUsage | null;
    transient?: boolean;
  }) {
    super(message);
    this.name = "MetaApiError";
    this.kind = kind;
    this.code = code;
    this.subcode = subcode;
    this.httpStatus = httpStatus;
    this.usage = usage;
    this.transient = transient;
  }
}

const graphErrorSchema = z.looseObject({
  error: z.looseObject({
    message: z.string().optional(),
    type: z.string().optional(),
    code: z.coerce.number().optional(),
    error_subcode: z.coerce.number().optional(),
    error_user_msg: z.string().optional(),
    is_transient: z.boolean().optional(),
  }),
});

const pageSchema = z.looseObject({
  data: z.array(z.unknown()),
  paging: z.looseObject({ next: z.string().optional() }).optional(),
});

export function classifyMetaError({ code, httpStatus }: { code: number | null; httpStatus: number | null }): MetaErrorKind {
  if (code !== null && isThrottleErrorCode(code)) return "throttle";
  if (code === 190 || code === 102 || code === 2500) return "auth";
  if (code === 10 || (code !== null && code >= 200 && code <= 299)) return "permission";
  if (code === 100 && httpStatus === 404) return "not_found";
  if (httpStatus === 429) return "throttle";
  if (httpStatus === 401) return "auth";
  if (httpStatus === 403) return "permission";
  return "other";
}

/**
 * Meta's "Please reduce the amount of data you're asking for, then retry your
 * request" (code 1, no subcode): the page was too heavy, not the account
 * throttled. Only this exact signal is retried with a smaller page.
 */
export function isReduceDataError(error: unknown): error is MetaApiError {
  return error instanceof MetaApiError && error.code === 1 && /reduce the amount of data/i.test(error.message);
}

/**
 * A Meta failure worth retrying as is: HTTP 5xx, `is_transient: true`, code 2
 * ("Service temporarily unavailable") or code 1 "An unknown error occurred"
 * (Meta's server-side timeout). Never auth, permission, not-found, throttle,
 * the "reduce the amount of data" signal, or our own network/timeout errors.
 */
export function isTransientMetaError(error: unknown): error is MetaApiError {
  if (!(error instanceof MetaApiError) || error.kind !== "other") return false;
  if (error.code === 1 && /reduce the amount of data/i.test(error.message)) return false;
  return (
    error.transient ||
    error.code === 2 ||
    (error.code === 1 && /unknown error/i.test(error.message)) ||
    (error.httpStatus !== null && error.httpStatus >= 500)
  );
}

/**
 * The same URL with `limit` halved (never below MIN_PAGE_LIMIT), keeping every
 * other parameter, including the `after` cursor. Null when it can't shrink:
 * no usable limit, or already at the floor.
 */
export function withSmallerLimit(url: URL): URL | null {
  const raw = url.searchParams.get("limit");
  const current = raw !== null && /^\d+$/.test(raw) ? Number(raw) : MIN_PAGE_LIMIT;
  if (current <= MIN_PAGE_LIMIT) return null;
  const smaller = new URL(url);
  smaller.searchParams.set("limit", String(Math.max(MIN_PAGE_LIMIT, Math.floor(current / 2))));
  return smaller;
}

export type GraphParams = Record<string, string | number | boolean>;

export type GraphClient = {
  get: (path: string, params?: GraphParams) => Promise<unknown>;
  /**
   * Yields one page of `data` at a time, following paging.next. A page Meta
   * refuses as too large is retried at the same cursor with a halved limit.
   */
  paginate: (path: string, params?: GraphParams) => AsyncGenerator<unknown[], void, undefined>;
};

export function createGraphClient({
  accessToken,
  version,
  appSecret,
  fetchImpl = fetch,
  onUsage,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxPages = DEFAULT_MAX_PAGES,
  retryDelaysMs = TRANSIENT_RETRY_DELAYS_MS,
  sleep = defaultSleep,
}: {
  accessToken: string;
  version: string;
  appSecret?: string | null;
  fetchImpl?: typeof fetch;
  onUsage?: (usage: MetaUsage) => void;
  timeoutMs?: number;
  maxPages?: number;
  /** Waits before each transient retry; its length is the retry count. */
  retryDelaysMs?: readonly number[];
  /** Seam for tests. */
  sleep?: (ms: number) => Promise<void>;
}): GraphClient {
  const proof = appSecret ? createHmac("sha256", appSecret).update(accessToken).digest("hex") : null;

  const authorise = (url: URL): URL => {
    url.searchParams.set("access_token", accessToken);
    if (proof) url.searchParams.set("appsecret_proof", proof);
    return url;
  };

  const buildUrl = (path: string, params: GraphParams): URL => {
    if (!/^[A-Za-z0-9_/]*$/.test(path)) throw new Error(`Invalid Graph path: ${path}`);
    const url = new URL(`https://${GRAPH_HOST}/${version}/${path.replace(/^\/+/, "")}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
    return authorise(url);
  };

  const request = async (url: URL): Promise<unknown> => {
    if (url.protocol !== "https:" || url.hostname !== GRAPH_HOST) {
      throw new Error("Refusing to call a non-Graph URL.");
    }
    let response: Response;
    try {
      response = await fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
    } catch (error) {
      const reason = error instanceof Error && error.name === "TimeoutError" ? "timed out" : "network error";
      throw new MetaApiError({ message: `Meta request ${reason}.`, kind: "other", code: null, subcode: null, httpStatus: null, usage: null });
    }

    const usage = parseUsageHeaders(response.headers);
    if (usage && onUsage) onUsage(usage);

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    const graphError = graphErrorSchema.safeParse(body);
    if (!response.ok || graphError.success) {
      const err = graphError.success ? graphError.data.error : null;
      const code = err?.code ?? null;
      throw new MetaApiError({
        message: err?.message ?? `Meta returned HTTP ${response.status}.`,
        kind: classifyMetaError({ code, httpStatus: response.status }),
        code,
        subcode: err?.error_subcode ?? null,
        httpStatus: response.status,
        usage,
        transient: err?.is_transient === true,
      });
    }
    return body;
  };

  /** One request, retried after a short wait while Meta fails transiently. */
  const requestRetrying = async (url: URL): Promise<unknown> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await request(url);
      } catch (error) {
        const delay = retryDelaysMs[attempt];
        if (delay === undefined || !isTransientMetaError(error)) throw error;
        await sleep(delay);
      }
    }
  };

  /**
   * One page, retried with a halved limit while Meta says the page is too
   * large. Each retry strictly lowers the limit, so this ends at the floor,
   * where the last error is thrown unchanged. Other errors are never retried.
   */
  const requestShrinking = async (first: URL): Promise<unknown> => {
    let url = first;
    for (;;) {
      try {
        return await requestRetrying(url);
      } catch (error) {
        const smaller = isReduceDataError(error) ? withSmallerLimit(url) : null;
        if (smaller === null) throw error;
        url = smaller;
      }
    }
  };

  return {
    get: (path, params = {}) => requestRetrying(buildUrl(path, params)),
    async *paginate(path, params = {}) {
      let url: URL | null = buildUrl(path, params);
      for (let page = 0; url !== null; page += 1) {
        if (page >= maxPages) throw new SyncUserError(`Stopped after ${maxPages} pages of ${path}.`);
        const parsed = pageSchema.safeParse(await requestShrinking(url));
        if (!parsed.success) throw new SyncUserError(`Unexpected Graph response shape for ${path}.`);
        yield parsed.data.data;
        const next = parsed.data.paging?.next;
        url = next ? authorise(new URL(next)) : null;
      }
    },
  };
}
