import "server-only";
import { z } from "zod";
import { MetaApiError, type MetaErrorKind } from "@/lib/meta/graph";
import { warnSync } from "@/lib/meta/log";
import type { MetaUsage } from "@/lib/meta/rate-limit";
import { captureServerException } from "@/lib/monitoring/posthog-server";

/**
 * Zernio API client: the Facebook login behind "Connect Meta" (v2, the only
 * version with a read-only Business Login) and read-only ad data (v1). It
 * never creates or changes anything at Meta.
 *
 * The one API key reaches every customer's logins, so a caller must only pass
 * profile and account ids read from `workspace_zernio` for a workspace whose
 * access was already checked, never ids from a request.
 *
 * Every error carries fixed text. Zernio's own message can quote Meta's and is
 * neither shown, stored nor logged.
 */

const API_ROOTS = { v1: "https://zernio.com/api/v1", v2: "https://api.zernio.com/v2" } as const;
const DEFAULT_TIMEOUT_MS = 60_000;
/** Waits before each retry of a failed read; its length is the retry count. */
const RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];
/** A longer Retry-After ends the call as a throttle, and the sync backs off. */
const MAX_RETRY_AFTER_MS = 20_000;
const MAX_PAGE_LIMIT = 500;
const MIN_PAGE_LIMIT = 25;
const MAX_PAGES = 1_000;
/** Ads per `/ads` read. */
export const ADS_PER_REQUEST = 100;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The shape `workspace_zernio` accepts. */
export const zernioIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/**
 *  - `reconnect`: the login expired or was removed; only a person can fix it.
 *  - `forbidden`: the login doesn't reach this ad account.
 *  - `account_problem`: our own key, plan or add-on; only the operator can fix it.
 *  - `too_large`: ask for a smaller page.
 */
export type ZernioReason =
  | "reconnect"
  | "forbidden"
  | "account_problem"
  | "not_found"
  | "conflict"
  | "too_large"
  | "throttled"
  | "other";

export const ZERNIO_MESSAGES = {
  reconnect: "The Meta login for this workspace has expired or was removed. Use Connect Meta to sign in again.",
  forbidden: "The connected Meta login can't read this ad account. Use Connect Meta to sign in with a login that can.",
  account_problem: "Connect Meta isn't available right now. Try again later.",
  not_found: "Meta data for this account wasn't found. Use Connect Meta to sign in again.",
  conflict: "Meta could not answer this request. Try again.",
  too_large: "Meta refused the request as too large, even in small parts. Try again later.",
  throttled: "Meta asked us to slow down.",
  other: "Meta could not be reached. Try again.",
} as const satisfies Record<ZernioReason, string>;

const KIND_OF: Record<ZernioReason, MetaErrorKind> = {
  reconnect: "auth",
  forbidden: "permission",
  account_problem: "other",
  not_found: "not_found",
  conflict: "other",
  too_large: "other",
  throttled: "throttle",
  other: "other",
};

/** A MetaApiError, so the sync's failure and back-off handling covers it. */
export class ZernioError extends MetaApiError {
  readonly reason: ZernioReason;
  /** Seconds to wait, when Zernio said so. */
  readonly retryAfterSeconds: number | null;
  constructor({
    reason,
    httpStatus,
    retryAfterSeconds = null,
  }: {
    reason: ZernioReason;
    httpStatus: number | null;
    retryAfterSeconds?: number | null;
  }) {
    super({
      message: ZERNIO_MESSAGES[reason],
      kind: KIND_OF[reason],
      code: null,
      subcode: null,
      httpStatus,
      usage: reason === "throttled" ? throttleUsage(retryAfterSeconds ?? 0) : null,
    });
    this.name = "ZernioError";
    this.reason = reason;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Zernio's wait as a usage bucket, so the sync's back-off honours it. */
function throttleUsage(retryAfterSeconds: number): MetaUsage {
  const regainMinutes = retryAfterSeconds / 60;
  return {
    businessUseCase: null,
    insightsThrottle: null,
    adAccountUsage: null,
    buckets: [{ name: "zernio", scope: "both", utilPct: 100, regainMinutes }],
    maxUtilPct: 100,
    regainAccessMinutes: regainMinutes,
  };
}

const RECONNECT_CODES: ReadonlySet<string> = new Set(["ads_connection_required", "account_disconnected", "reconnect_required"]);

export function classifyZernioError({ status, code }: { status: number; code: string | null }): ZernioReason {
  const known = code?.toLowerCase() ?? null;
  if (known !== null && RECONNECT_CODES.has(known)) return "reconnect";
  if (known === "query_too_large") return "too_large";
  if (known === "ads_addon_required") return "account_problem";
  switch (status) {
    case 401:
    case 402:
      return "account_problem";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 429:
      return "throttled";
    default:
      return "other";
  }
}

/** v1 answers `{ code }`, v2 `{ error: { code } }`. */
const errorSchema = z.union([
  z.looseObject({ error: z.looseObject({ code: z.string() }) }).transform((body) => body.error.code),
  z.looseObject({ code: z.string() }).transform((body) => body.code),
]);

const profileSchema = z.looseObject({ _id: zernioIdSchema, externalId: z.string().nullish() });
const createdProfileSchema = z.looseObject({ profile: profileSchema });
const profilesSchema = z.looseObject({ profiles: z.array(profileSchema) });

const connectionSchema = z.looseObject({ authUrl: z.url() });

const profileAccountsSchema = z.looseObject({
  accounts: z.array(
    z.looseObject({
      _id: zernioIdSchema,
      platform: z.string(),
      profileId: z.union([z.string(), z.looseObject({ _id: z.string() })]),
      isActive: z.boolean().optional(),
      needsReconnection: z.boolean().nullish(),
      parentAccountId: z.string().nullish(),
    }),
  ),
});

const adAccountSchema = z.looseObject({
  id: z.string().regex(/^act_\d{1,30}$/),
  name: z.string().nullish(),
  currency: z.string().nullish(),
  accountStatus: z.number().nullish(),
  timezoneName: z.string().nullish(),
  selectable: z.boolean().nullish(),
});
const adAccountsSchema = z.looseObject({ accounts: z.array(z.unknown()) });

const insightsSchema = z.looseObject({
  data: z.array(z.unknown()),
  paging: z.looseObject({ after: z.string().nullish() }).nullish(),
});

const text = z
  .string()
  .nullish()
  .transform((value) => (value === undefined || value === "" ? null : value))
  .catch(null);
const adSchema = z.looseObject({
  platformAdId: z.string(),
  platformAdAccountId: text,
  name: text,
  configuredStatus: text,
  platformStatus: text,
  platformCreatedAt: text,
  creative: z.looseObject({ creativeId: text, videoId: text, thumbnailUrl: text, imageUrl: text }).nullish(),
});
const adsSchema = z.looseObject({ ads: z.array(z.unknown()) });

const mediaSchema = z.looseObject({
  media: z.array(
    z.looseObject({
      type: z.string(),
      url: text,
      thumbnailUrl: text,
      videoId: text,
      length: z.number().positive().nullish().catch(null),
    }),
  ),
});

export type ZernioAdAccount = {
  id: string;
  name: string | null;
  currency: string | null;
  /** Meta's account_status number: 1 is active. */
  accountStatus: number | null;
  timezoneName: string | null;
  selectable: boolean;
};
export type ZernioAd = z.infer<typeof adSchema>;
export type ZernioAdMedia = z.infer<typeof mediaSchema>["media"][number];
/** A Meta ads login. The classic login hangs it under a `facebook` account; the Business Login has no parent. */
export type ZernioLogin = { id: string; parentAccountId: string | null };

function toAdAccounts(rows: readonly unknown[]): ZernioAdAccount[] {
  return rows.flatMap((row) => {
    const parsed = adAccountSchema.safeParse(row);
    if (!parsed.success) return [];
    const a = parsed.data;
    const currency = a.currency?.toUpperCase() ?? null;
    return [
      {
        id: a.id,
        name: a.name?.trim() || null,
        currency: currency !== null && /^[A-Z]{3}$/.test(currency) ? currency : null,
        accountStatus: a.accountStatus ?? null,
        timezoneName: a.timezoneName || null,
        selectable: a.selectable !== false,
      },
    ];
  });
}

/** Zernio sends people to Facebook's own dialog, or to its page before it. */
function isLoginUrl(raw: string): boolean {
  const url = new URL(raw);
  const trusted = ["facebook.com", "zernio.com"].some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  return url.protocol === "https:" && trusted;
}

/** The path with its ids left out, for the log. */
function endpointOf(path: string): string {
  return path.replace(/^\/(accounts|ads|profiles)\/(?!accounts$|insights$)[^/]+/, "/$1/:id");
}

type Query = Record<string, string | number | boolean | undefined>;

export type ZernioClient = ReturnType<typeof createZernioClient>;

export function createZernioClient({
  apiKey,
  fetchImpl = fetch,
  sleep = defaultSleep,
  onUsage,
}: {
  apiKey: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Called with a throttle that ended a call. */
  onUsage?: (usage: MetaUsage) => void;
}) {
  const send = async ({
    method,
    version = "v1",
    path,
    query = {},
    body,
    headers = {},
  }: {
    method: "GET" | "POST" | "DELETE";
    version?: keyof typeof API_ROOTS;
    path: string;
    query?: Query;
    body?: unknown;
    headers?: Record<string, string>;
  }): Promise<unknown> => {
    const url = new URL(`${API_ROOTS[version]}${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
          ...(body !== undefined && { "Content-Type": "application/json" }),
          ...headers,
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        // The key must never follow a redirect to another host.
        redirect: "error",
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        cache: "no-store",
      });
    } catch {
      throw new ZernioError({ reason: "other", httpStatus: null });
    }
    const json: unknown = await response.json().catch(() => null);
    if (response.ok) return json;

    const parsed = errorSchema.safeParse(json);
    const code = parsed.success ? parsed.data : null;
    const reason = classifyZernioError({ status: response.status, code });
    // The code is a fixed word; anything else is left out of the log.
    const loggedCode = code !== null && /^[A-Za-z_]{1,60}$/.test(code) ? code : null;
    warnSync("zernio request failed", { method, endpoint: endpointOf(path), httpStatus: response.status, code: loggedCode });
    const wait = Number(response.headers.get("retry-after") ?? "");
    const error = new ZernioError({
      reason,
      httpStatus: response.status,
      retryAfterSeconds: Number.isFinite(wait) && wait > 0 ? wait : null,
    });
    // Nobody using the app can fix our key or plan, so the operator hears of it.
    if (reason === "account_problem") await captureServerException(error, { code: "zernio_account_problem" });
    throw error;
  };

  /** A read, retried while Zernio is briefly busy or failing. */
  const get = async (path: string, query: Query = {}): Promise<unknown> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await send({ method: "GET", path, query });
      } catch (error) {
        if (!(error instanceof ZernioError)) throw error;
        const wait = Math.max(RETRY_DELAYS_MS[attempt] ?? 0, (error.retryAfterSeconds ?? 0) * 1_000);
        const passing =
          error.reason === "throttled" ||
          (error.reason === "other" && error.httpStatus !== null && error.httpStatus >= 500 && error.httpStatus !== 501);
        if (!passing || attempt >= RETRY_DELAYS_MS.length || wait > MAX_RETRY_AFTER_MS) {
          if (error.usage !== null) onUsage?.(error.usage);
          throw error;
        }
        await sleep(wait);
      }
    }
  };

  /** An answer of another shape is a fault on the other side, not ours. */
  const read = <T>(schema: z.ZodType<T>, value: unknown): T => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      // Field names only: the values can be customer data.
      const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))].slice(0, 5).join(",");
      warnSync("zernio response not understood", { fields });
      throw new ZernioError({ reason: "other", httpStatus: null });
    }
    return parsed.data;
  };

  const findProfile = async (externalId: string): Promise<string | null> => {
    const { profiles } = read(profilesSchema, await get("/profiles", { externalId }));
    return profiles.find((p) => p.externalId === externalId)?._id ?? null;
  };

  return {
    /** The profile named `externalId`, created if missing. Never another one of the same name. */
    async ensureProfile(externalId: string): Promise<string> {
      try {
        const created = await send({
          method: "POST",
          path: "/profiles",
          body: { name: `Vayu ${externalId}`, externalId },
          headers: { "Idempotency-Key": externalId },
        });
        return read(createdProfileSchema, created).profile._id;
      } catch (error) {
        if (!(error instanceof ZernioError) || error.reason !== "conflict") throw error;
        const existing = await findProfile(externalId);
        if (existing === null) throw error;
        return existing;
      }
    },

    /**
     * Opens Facebook's Business Login for a profile and returns its URL. It
     * grants read access to the chosen ad accounts only (`ads_read`): no Page,
     * no posting account. The person needs a Meta business portfolio.
     */
    async startLogin({ profileId, redirectUrl }: { profileId: string; redirectUrl: string }): Promise<string> {
      const { authUrl } = read(
        connectionSchema,
        await send({
          method: "POST",
          version: "v2",
          path: "/connections",
          // No `force`: this login always opens, and Zernio refuses the two together.
          body: { platform: "metaads", profileId, loginMode: "business", access: "ads_read", redirectUrl },
        }),
      );
      if (!isLoginUrl(authUrl)) throw new ZernioError({ reason: "other", httpStatus: null });
      return authUrl;
    },

    /** The working Meta ads logins that belong to this profile. */
    async listLogins(profileId: string): Promise<ZernioLogin[]> {
      const { accounts } = read(profileAccountsSchema, await get("/accounts", { profileId, platform: "metaads" }));
      return accounts
        .filter((a) => {
          const owner = typeof a.profileId === "string" ? a.profileId : a.profileId._id;
          return owner === profileId && a.platform === "metaads" && a.isActive !== false && a.needsReconnection !== true;
        })
        .map((a) => ({ id: a._id, parentAccountId: a.parentAccountId ?? null }));
    },

    /** Every login on this profile, of any platform and in any state. A profile that is gone has none. */
    async listProfileAccountIds(profileId: string): Promise<string[]> {
      try {
        const { accounts } = read(profileAccountsSchema, await get("/accounts", { profileId }));
        return accounts
          .filter((a) => (typeof a.profileId === "string" ? a.profileId : a.profileId._id) === profileId)
          .map((a) => a._id);
      } catch (error) {
        if (error instanceof ZernioError && error.reason === "not_found") return [];
        throw error;
      }
    },

    async listAdAccounts(accountId: string): Promise<ZernioAdAccount[]> {
      return toAdAccounts(read(adAccountsSchema, await get("/ads/accounts", { accountId, limit: 1_000 })).accounts);
    },

    /** The ad account if this login reaches it, else null. */
    async findAdAccount({ accountId, adAccountId }: { accountId: string; adAccountId: string }): Promise<ZernioAdAccount | null> {
      const answer = read(adAccountsSchema, await get("/ads/accounts", { accountId, adAccountId }));
      return toAdAccounts(answer.accounts).find((a) => a.id === adAccountId) ?? null;
    },

    /**
     * Daily `level=ad` rows exactly as Meta returned them, one page at a time.
     * A page Meta refuses as too large is asked for again at half the size.
     */
    async *insightsPages({
      accountId,
      adAccountId,
      since,
      until,
      fields,
      limit = MAX_PAGE_LIMIT,
      maxPages = MAX_PAGES,
    }: {
      accountId: string;
      adAccountId: string;
      since: string;
      until: string;
      fields: readonly string[];
      limit?: number;
      maxPages?: number;
    }): AsyncGenerator<unknown[], void, undefined> {
      let after: string | null = null;
      let size = limit;
      for (let page = 0; page < maxPages; page += 1) {
        let answer: z.infer<typeof insightsSchema> | null = null;
        while (answer === null) {
          try {
            answer = read(
              insightsSchema,
              await get("/ads/insights", {
                accountId,
                objectId: adAccountId,
                level: "ad",
                timeIncrement: 1,
                fromDate: since,
                toDate: until,
                fields: fields.join(","),
                useUnifiedAttributionSetting: true,
                limit: size,
                after: after ?? undefined,
              }),
            );
          } catch (error) {
            if (!(error instanceof ZernioError) || error.reason !== "too_large" || size <= MIN_PAGE_LIMIT) throw error;
            size = Math.max(MIN_PAGE_LIMIT, Math.floor(size / 2));
          }
        }
        yield answer.data;
        const next: string | null = answer.paging?.after || null;
        // The same cursor twice would never end.
        if (next === null || next === after) return;
        after = next;
      }
      throw new ZernioError({ reason: "too_large", httpStatus: null });
    },

    /** Zernio's stored copy of these ads (at most ADS_PER_REQUEST); an ad it hasn't stored yet is left out. */
    async listAds({ accountId, adAccountId, metaAdIds }: { accountId: string; adAccountId: string; metaAdIds: readonly string[] }): Promise<ZernioAd[]> {
      const answer = read(
        adsSchema,
        await get("/ads", {
          accountId,
          adAccountId,
          platformAdId: metaAdIds.join(","),
          source: "all",
          view: "full",
          includeMetrics: false,
          limit: MAX_PAGE_LIMIT,
        }),
      );
      const wanted = new Set(metaAdIds);
      return answer.ads.flatMap((row) => {
        const ad = adSchema.safeParse(row);
        const ours = ad.success && wanted.has(ad.data.platformAdId) && (ad.data.platformAdAccountId ?? adAccountId) === adAccountId;
        return ours ? [ad.data] : [];
      });
    },

    async adMedia({ accountId, metaAdId }: { accountId: string; metaAdId: string }): Promise<ZernioAdMedia[]> {
      return read(mediaSchema, await get(`/ads/${encodeURIComponent(metaAdId)}/media`, { accountId })).media;
    },

    /** Removes the Facebook login at Zernio. One that is already gone counts as removed. */
    async removeLogin(accountId: string): Promise<void> {
      try {
        await send({ method: "DELETE", path: `/accounts/${encodeURIComponent(accountId)}` });
      } catch (error) {
        if (!(error instanceof ZernioError) || error.reason !== "not_found") throw error;
      }
    },

    /** Zernio refuses this while the profile still has a login. One that is already gone counts as removed. */
    async removeProfile(profileId: string): Promise<void> {
      try {
        await send({ method: "DELETE", path: `/profiles/${encodeURIComponent(profileId)}` });
      } catch (error) {
        if (!(error instanceof ZernioError) || error.reason !== "not_found") throw error;
      }
    },
  };
}
