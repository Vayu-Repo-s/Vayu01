/**
 * Meta rate-limit headers and backoff.
 *
 * Headers (all JSON):
 *  - X-Business-Use-Case-Usage: { "<id>": [{ type, call_count, total_cputime,
 *    total_time, estimated_time_to_regain_access (minutes) }] }
 *  - X-FB-Ads-Insights-Throttle: { app_id_util_pct, acc_id_util_pct, ads_api_access_tier }
 *  - X-Ad-Account-Usage: { acc_id_util_pct, reset_time_duration (seconds), ads_api_access_tier }
 *
 * Meta budgets are separate buckets: `ads_insights` (Insights reads) and
 * `ads_management` (ad, creative and video metadata reads) decay on their own
 * rolling windows. Every header is turned into named buckets with a scope, so
 * a hot `ads_management` bucket left over from an earlier run never stops
 * Insights calls while `ads_insights` is healthy, and the reverse.
 */
import { z } from "zod";

/** Stop calling Meta once any utilisation reaches this percentage. */
export const UTILIZATION_STOP_PCT = 90;
const BASE_BACKOFF_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

const pct = z.coerce.number().finite().nonnegative();

const bucEntrySchema = z.looseObject({
  type: z.string().optional(),
  call_count: pct.optional(),
  total_cputime: pct.optional(),
  total_time: pct.optional(),
  estimated_time_to_regain_access: pct.optional(),
});
const bucHeaderSchema = z.record(z.string(), z.array(bucEntrySchema));

const insightsThrottleSchema = z.looseObject({
  app_id_util_pct: pct.optional(),
  acc_id_util_pct: pct.optional(),
  ads_api_access_tier: z.string().optional(),
});

const adAccountUsageSchema = z.looseObject({
  acc_id_util_pct: pct.optional(),
  reset_time_duration: pct.optional(),
  ads_api_access_tier: z.string().optional(),
});

/** Which Meta budget a call spends. */
export type UsageScope = "insights" | "management";

/** One rate-limit bucket. `both` means Meta did not say (an untyped BUC entry): it counts for every scope. */
export type UsageBucket = { name: string; scope: UsageScope | "both"; utilPct: number; regainMinutes: number };

export type MetaUsage = {
  businessUseCase: z.infer<typeof bucHeaderSchema> | null;
  insightsThrottle: z.infer<typeof insightsThrottleSchema> | null;
  adAccountUsage: z.infer<typeof adAccountUsageSchema> | null;
  /** Every bucket these headers reported, highest value per bucket name. */
  buckets: UsageBucket[];
  /** Highest utilisation percentage across all headers. */
  maxUtilPct: number;
  /** Longest wait Meta asked for, in minutes (0 when none). */
  regainAccessMinutes: number;
};

function parseJsonHeader<T>(headers: Headers, name: string, schema: z.ZodType<T>): T | null {
  const raw = headers.get(name);
  if (raw === null) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Returns null when Meta sent none of the usage headers. */
export function parseUsageHeaders(headers: Headers): MetaUsage | null {
  const businessUseCase = parseJsonHeader(headers, "x-business-use-case-usage", bucHeaderSchema);
  const insightsThrottle = parseJsonHeader(headers, "x-fb-ads-insights-throttle", insightsThrottleSchema);
  const adAccountUsage = parseJsonHeader(headers, "x-ad-account-usage", adAccountUsageSchema);
  if (businessUseCase === null && insightsThrottle === null && adAccountUsage === null) return null;

  const found: UsageBucket[] = [];
  for (const entry of Object.values(businessUseCase ?? {}).flat()) {
    const type = entry.type ?? null;
    found.push({
      name: `buc:${type ?? "unknown"}`,
      scope: type === null ? "both" : type === "ads_insights" ? "insights" : "management",
      utilPct: Math.max(entry.call_count ?? 0, entry.total_cputime ?? 0, entry.total_time ?? 0),
      regainMinutes: entry.estimated_time_to_regain_access ?? 0,
    });
  }
  if (insightsThrottle !== null) {
    found.push({
      name: "insights_throttle",
      scope: "insights",
      utilPct: Math.max(insightsThrottle.app_id_util_pct ?? 0, insightsThrottle.acc_id_util_pct ?? 0),
      regainMinutes: 0,
    });
  }
  if (adAccountUsage !== null) {
    found.push({
      name: "ad_account",
      scope: "management",
      utilPct: adAccountUsage.acc_id_util_pct ?? 0,
      // reset_time_duration is always sent; it is only a wait when the account is near its limit.
      regainMinutes: adAccountRegainMinutes(adAccountUsage),
    });
  }
  const buckets = mergeBuckets([], found);
  return { businessUseCase, insightsThrottle, adAccountUsage, ...summarise(buckets) };
}

/** X-Ad-Account-Usage counts as a wait only at or above this utilisation. */
export const AD_ACCOUNT_REGAIN_MIN_PCT = 80;

/**
 * Minutes to wait from X-Ad-Account-Usage: `reset_time_duration` when
 * `acc_id_util_pct` is at least AD_ACCOUNT_REGAIN_MIN_PCT, else 0 (Meta
 * sends a reset time even for an idle account).
 */
export function adAccountRegainMinutes({
  acc_id_util_pct,
  reset_time_duration,
}: {
  acc_id_util_pct?: number | undefined;
  reset_time_duration?: number | undefined;
}): number {
  return (acc_id_util_pct ?? 0) >= AD_ACCOUNT_REGAIN_MIN_PCT ? (reset_time_duration ?? 0) / 60 : 0;
}

/**
 * `next` replaces `current` bucket by bucket (the newest reading of a bucket
 * wins); within `next`, the highest reading of a bucket name wins.
 */
function mergeBuckets(current: readonly UsageBucket[], next: readonly UsageBucket[]): UsageBucket[] {
  const fresh = new Map<string, UsageBucket>();
  for (const bucket of next) {
    const seen = fresh.get(bucket.name);
    fresh.set(
      bucket.name,
      seen === undefined
        ? bucket
        : { ...bucket, utilPct: Math.max(seen.utilPct, bucket.utilPct), regainMinutes: Math.max(seen.regainMinutes, bucket.regainMinutes) },
    );
  }
  const merged = new Map(current.map((b) => [b.name, b]));
  for (const [name, bucket] of fresh) merged.set(name, bucket);
  return [...merged.values()];
}

function inScope(bucket: UsageBucket, scope: UsageScope | undefined): boolean {
  return scope === undefined || bucket.scope === "both" || bucket.scope === scope;
}

/** Highest utilisation of the buckets that count for `scope` (every bucket when omitted). */
export function scopedUtilPct(buckets: readonly UsageBucket[], scope?: UsageScope): number {
  return Math.max(0, ...buckets.filter((b) => inScope(b, scope)).map((b) => b.utilPct));
}

/** Longest wait Meta asked for, in minutes, on the buckets that count for `scope`. */
export function scopedRegainMinutes(buckets: readonly UsageBucket[], scope?: UsageScope): number {
  return Math.max(0, ...buckets.filter((b) => inScope(b, scope)).map((b) => b.regainMinutes));
}

function summarise(buckets: UsageBucket[]): Pick<MetaUsage, "buckets" | "maxUtilPct" | "regainAccessMinutes"> {
  return { buckets, maxUtilPct: scopedUtilPct(buckets), regainAccessMinutes: scopedRegainMinutes(buckets) };
}

/** Graph API error codes that mean "slow down", not "broken". */
export function isThrottleErrorCode(code: number): boolean {
  return code === 4 || code === 17 || code === 32 || code === 613 || (code >= 80000 && code <= 80014);
}

/**
 * When the next sync may run after a throttle: exponential (5, 10, 20, 40, 60
 * min cap) with up to 20% jitter, and never sooner than Meta asked for.
 */
export function computeBackoffUntil({
  now,
  consecutiveThrottles,
  regainAccessMinutes,
  random = Math.random,
}: {
  now: Date;
  /** Including the throttle being handled now (>= 1). */
  consecutiveThrottles: number;
  regainAccessMinutes: number;
  random?: () => number;
}): Date {
  const exponent = Math.max(0, Math.min(consecutiveThrottles, 10) - 1);
  const exponential = Math.min(BASE_BACKOFF_MS * 2 ** exponent, MAX_BACKOFF_MS);
  const jittered = exponential * (1 + 0.2 * random());
  const metaAsked = regainAccessMinutes * 60 * 1000;
  return new Date(now.getTime() + Math.max(jittered, metaAsked));
}

/** Raised by our own guard when utilisation is high, before Meta blocks us. */
export class UtilizationStop extends Error {
  readonly usage: MetaUsage;
  /** The budget that is hot; undefined when the check covered every bucket. */
  readonly scope: UsageScope | undefined;
  readonly utilPct: number;
  constructor({ usage, scope }: { usage: MetaUsage; scope: UsageScope | undefined }) {
    const utilPct = scopedUtilPct(usage.buckets, scope);
    super(`Meta ${scope === undefined ? "" : `${scope === "insights" ? "ads_insights" : "ads_management"} `}usage at ${Math.round(utilPct)}%; pausing to avoid a block.`);
    this.name = "UtilizationStop";
    this.usage = usage;
    this.scope = scope;
    this.utilPct = utilPct;
  }
}

export type UsageGuard = {
  /** Pass as the Graph client's onUsage. */
  record: (usage: MetaUsage) => void;
  /**
   * Everything Meta reported so far in this run: the newest reading of every
   * bucket (a response only carries the buckets its call touched), and the
   * newest copy of each raw header. Null before any usage header.
   */
  latest: () => MetaUsage | null;
  /**
   * Throws UtilizationStop once a bucket that counts for `scope` reaches the
   * stop threshold (any bucket when `scope` is omitted). Call between requests.
   */
  check: (scope?: UsageScope) => void;
  /** Highest known utilisation for `scope` (0 when nothing was reported). */
  utilPct: (scope?: UsageScope) => number;
  /** Longest wait Meta asked for on `scope`, in minutes (0 when none). */
  regainMinutes: (scope?: UsageScope) => number;
};

export function createUsageGuard(stopPct: number = UTILIZATION_STOP_PCT): UsageGuard {
  let latest: MetaUsage | null = null;
  const buckets = (): UsageBucket[] => latest?.buckets ?? [];
  return {
    record: (usage) => {
      const merged = mergeBuckets(buckets(), usage.buckets);
      latest = {
        businessUseCase: usage.businessUseCase ?? latest?.businessUseCase ?? null,
        insightsThrottle: usage.insightsThrottle ?? latest?.insightsThrottle ?? null,
        adAccountUsage: usage.adAccountUsage ?? latest?.adAccountUsage ?? null,
        ...summarise(merged),
      };
    },
    latest: () => latest,
    check: (scope) => {
      if (latest !== null && scopedUtilPct(latest.buckets, scope) >= stopPct) throw new UtilizationStop({ usage: latest, scope });
    },
    utilPct: (scope) => scopedUtilPct(buckets(), scope),
    regainMinutes: (scope) => scopedRegainMinutes(buckets(), scope),
  };
}
