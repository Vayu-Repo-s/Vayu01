import { z } from "zod";
import { isHttpsUrl } from "@/lib/validation/https-url";
import {
  failure,
  filterError,
  money,
  quadrants,
  ranking,
  roles,
  tiers,
  value,
  winRateLabel,
} from "../_analytics/model";
import { workspaceAvatar } from "../_manage/avatar";

export { failure, money, quadrants, roles, tiers, value, winRateLabel };

export const RANGE_PRESETS = ["today", "week", "month", "custom"] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];

export const CREATIVE_TABS = ["top", "recent", "underperforming"] as const;
export type CreativeTab = (typeof CREATIVE_TABS)[number];

const DAY_MS = 86_400_000;

const roleSchema = z.enum(["full", "hook", "body", "cta"]);
export type EditorRole = z.infer<typeof roleSchema>;

const operationsSchema = z.object({
  completed_briefs: z.number().int().nonnegative(),
  avg_revisions: z.number().nullable(),
  first_pass_approval_rate_pct: z.number().nullable(),
  avg_response_hours: z.number().nullable(),
  avg_creation_hours: z.number().nullable(),
  avg_revision_hours: z.number().nullable(),
  on_time_delivery_rate_pct: z.number().nullable(),
});

export const overviewEditorRollupSchema = z.object({
  editor_id: z.number().int().positive(),
  display_name: z.string(),
  level: z.enum(["editor", "intern"]),
  avatar_url: z.string().nullable(),
  is_active: z.boolean(),
  ads_count: z.number().int().nonnegative(),
  spend: z.number(),
  impressions: z.number(),
  purchases: z.number(),
  purchase_value: z.number(),
  editor_roas: z.number().nullable(),
  target_achievement_pct: z.number().nullable(),
  cpa: z.number().nullable(),
  hook_rate_pct: z.number().nullable(),
  hold_rate_pct: z.number().nullable(),
  outbound_ctr_pct: z.number().nullable(),
  lp_atc_rate_pct: z.number().nullable(),
  outbound_cpc: z.number().nullable(),
  cpm: z.number().nullable(),
  total_units: z.number().int().nonnegative(),
  qualified_units: z.number().int().nonnegative(),
  winning_units: z.number().int().nonnegative(),
  win_rate_pct: z.number().nullable(),
  winning_spend: z.number(),
  is_low_data: z.boolean(),
  low_data: z.object({
    spend: z.boolean(),
    hook: z.boolean(),
    hold: z.boolean(),
    tier: z.boolean(),
  }),
  operations: operationsSchema,
  creative_score: z.number().nullable(),
  operations_score: z.number().nullable(),
  overall_score: z.number().nullable(),
  matrix_quadrant: z.enum(["a_player", "slow_winner", "fast_grinder", "at_risk"]).nullable(),
  tier: z.enum(["excellent", "strong", "needs_coaching", "insufficient_data"]),
  rank: z.number().int().positive().nullable(),
});

export type OverviewEditorRollup = z.infer<typeof overviewEditorRollupSchema>;

export const clientScoreboardSchema = z.object({
  workspace_id: z.number().int().positive(),
  date_from: z.string(),
  date_to: z.string(),
  product_id: z.number().int().positive().nullable(),
  role: roleSchema.nullable(),
  currency: z.string().nullable(),
  settling_since: z.string().nullable(),
  attribution_settling: z.boolean().nullable(),
  team_totals: z.object({
    ads_count: z.number().int().nonnegative(),
    editors_count: z.number().int().nonnegative(),
    spend: z.number(),
    impressions: z.number(),
    purchases: z.number(),
    purchase_value: z.number(),
    roas: z.number().nullable(),
    cpa: z.number().nullable(),
  }),
  editors: z.array(overviewEditorRollupSchema),
});

export type ClientScoreboard = z.infer<typeof clientScoreboardSchema>;

export type WorkspaceSettingsRow = {
  attribution_settling_days: number;
  min_spend_qualified: number;
  min_purchases_for_win: number | null;
  target_roas: number;
  target_cpa: number | null;
  win_rule: string;
  win_unit_mode: string;
};

export type ConnectionRow = {
  id: number;
  currency: string | null;
};

export type ProductRow = {
  id: number;
  name: string;
  is_active: boolean;
  target_roas: number | null;
  target_cpa: number | null;
};

export type EditorProfileRow = {
  id: number;
  display_name: string;
  level: "editor" | "intern";
  avatar_url: string | null;
  is_active: boolean;
};

export type CampaignCurrencyRow = {
  id: number;
  connection_id: number;
};

export type OverviewAdRow = {
  id: number;
  campaign_id: number;
  meta_ad_id: string;
  name: string;
  thumbnail_url: string | null;
  video_id: string | null;
  video_length_sec: number | null;
  creative_unit_key: string | null;
  meta_created_at: string | null;
  effective_status: string | null;
  /** Optional HTTPS playable stream URL when supported by future sync pipelines. */
  video_url?: string | null;
};

export type ResolvedAssignmentRow = {
  ad_id: number | null;
  role: EditorRole | null;
  editor_id: number | null;
  product_id: number | null;
};

export type OpenBriefRow = {
  id: number;
  title: string;
  status: "assigned" | "in_progress" | "waiting_for_review" | "revising" | "approved" | "cancelled";
  due_at: string | null;
  assigned_at: string;
  last_submitted_at: string | null;
  editor_id: number;
  product_id: number;
  role: EditorRole;
};

export type DailyMetricRow = {
  ad_id: number;
  date: string;
  spend: number;
  impressions: number;
  purchases: number;
  purchase_value: number;
};

export type OverviewCatalog = {
  settings: WorkspaceSettingsRow;
  connections: readonly ConnectionRow[];
  products: readonly ProductRow[];
  editors: readonly EditorProfileRow[];
  campaigns: readonly CampaignCurrencyRow[];
  ads: readonly OverviewAdRow[];
  assignments: readonly ResolvedAssignmentRow[];
  openBriefs: readonly OpenBriefRow[];
};

export type OverviewSelection = {
  preset: RangePreset;
  from: string;
  to: string;
  prevFrom: string;
  prevTo: string;
  productId: number | null;
  error: string | null;
};

export function addUtcDays(isoDate: string, deltaDays: number): string {
  const date = new Date(isoDate + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return date.toISOString().slice(0, 10);
}

export function diffUtcDays(from: string, to: string): number {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / DAY_MS);
}

export function presetDates(preset: Exclude<RangePreset, "custom">, today: string): { from: string; to: string } {
  switch (preset) {
    case "today":
      return { from: today, to: today };
    case "week":
      return { from: addUtcDays(today, -6), to: today };
    case "month":
      return { from: addUtcDays(today, -29), to: today };
    default: {
      const unhandled: never = preset;
      return unhandled;
    }
  }
}

function inferPreset(from: string, to: string, today: string): RangePreset {
  if (from === today && to === today) return "today";
  if (to === today && from === addUtcDays(today, -6)) return "week";
  if (to === today && from === addUtcDays(today, -29)) return "month";
  return "custom";
}

export function resolveOverviewSelection(
  params: Pick<URLSearchParams, "get">,
  today: string,
): OverviewSelection {
  const rawRange = params.get("range");
  const rawFrom = params.get("from");
  const rawTo = params.get("to");
  const rawProduct = params.get("product_id");

  const explicitPreset: RangePreset | null =
    rawRange === "today" || rawRange === "week" || rawRange === "month" || rawRange === "custom"
      ? rawRange
      : null;

  let preset: RangePreset;
  let from: string;
  let to: string;

  if (explicitPreset && explicitPreset !== "custom") {
    preset = explicitPreset;
    ({ from, to } = presetDates(explicitPreset, today));
  } else if (rawFrom || rawTo) {
    from = rawFrom || addUtcDays(today, -29);
    to = rawTo || today;
    preset = explicitPreset ?? inferPreset(from, to, today);
  } else if (explicitPreset === "custom") {
    preset = "custom";
    ({ from, to } = presetDates("month", today));
  } else {
    preset = "month";
    ({ from, to } = presetDates("month", today));
  }

  const checkParams = new URLSearchParams({ from, to });
  if (rawProduct) checkParams.set("product_id", rawProduct);
  const error = filterError(checkParams);

  const productId = !error && rawProduct ? Number(rawProduct) : null;
  const spanDays = error ? 30 : Math.max(1, diffUtcDays(from, to) + 1);
  const prevTo = error ? addUtcDays(today, -30) : addUtcDays(from, -1);
  const prevFrom = error ? addUtcDays(today, -59) : addUtcDays(from, -spanDays);

  return { preset, from, to, prevFrom, prevTo, productId, error };
}

export function buildOverviewSearch(args: {
  preset: RangePreset;
  from: string;
  to: string;
  productId: number | null;
}): string {
  const params = new URLSearchParams();
  if (args.preset !== "month") {
    params.set("range", args.preset);
  }
  if (args.preset === "custom") {
    params.set("from", args.from);
    params.set("to", args.to);
  }
  if (args.productId !== null) {
    params.set("product_id", String(args.productId));
  }
  return params.toString();
}

export function formatRangeCaption(from: string, to: string): string {
  const start = new Date(from + "T00:00:00Z");
  const end = new Date(to + "T00:00:00Z");
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) {
    return `${from} – ${to}`;
  }
  const sameYear = start.getUTCFullYear() === end.getUTCFullYear();
  const fullFmt = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  if (from === to) return fullFmt.format(end);
  const shortFmt = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  return sameYear
    ? `${shortFmt.format(start)} – ${fullFmt.format(end)}`
    : `${fullFmt.format(start)} – ${fullFmt.format(end)}`;
}

export function safeHttpsMediaUrl(url: string | null | undefined): string | null {
  return url && isHttpsUrl(url) ? url : null;
}

export type CurrencyResolution =
  | { kind: "ok"; currency: string | null }
  | { kind: "error"; reason: "unknown_currency" | "mixed_currencies"; message: string };

function normalizeCurrency(code: string | null | undefined): string | null {
  const trimmed = code?.trim().toUpperCase() ?? "";
  return /^[A-Z]{3}$/.test(trimmed) ? trimmed : null;
}

export function resolvePeriodCurrency(args: {
  matchedAdIds: ReadonlySet<number>;
  ads: readonly OverviewAdRow[];
  campaigns: readonly CampaignCurrencyRow[];
  connections: readonly ConnectionRow[];
  metrics: readonly DailyMetricRow[];
  from: string;
  to: string;
}): CurrencyResolution {
  const connCurrency = new Map<number, string | null>();
  for (const conn of args.connections) {
    connCurrency.set(conn.id, normalizeCurrency(conn.currency));
  }
  const campaignConn = new Map<number, number>();
  for (const camp of args.campaigns) {
    campaignConn.set(camp.id, camp.connection_id);
  }
  const adCurrency = new Map<number, string | null>();
  for (const ad of args.ads) {
    const connId = campaignConn.get(ad.campaign_id);
    adCurrency.set(ad.id, connId === undefined ? null : (connCurrency.get(connId) ?? null));
  }

  const moneyAds = new Set<number>();
  for (const row of args.metrics) {
    if (
      args.matchedAdIds.has(row.ad_id) &&
      row.date >= args.from &&
      row.date <= args.to &&
      (row.spend !== 0 || row.purchase_value !== 0)
    ) {
      moneyAds.add(row.ad_id);
    }
  }

  const currencies = new Set<string>();
  for (const adId of moneyAds) {
    const code = adCurrency.get(adId) ?? null;
    if (!code) {
      return {
        kind: "error",
        reason: "unknown_currency",
        message: failure(422, "unknown_currency"),
      };
    }
    currencies.add(code);
  }
  if (currencies.size > 1) {
    return {
      kind: "error",
      reason: "mixed_currencies",
      message: failure(422, "mixed_currencies"),
    };
  }
  if (currencies.size === 1) {
    const [only] = currencies;
    return { kind: "ok", currency: only ?? null };
  }

  // Zero money in the period: use the workspace's single configured currency when unambiguous.
  const configured = new Set<string>();
  for (const conn of args.connections) {
    const code = normalizeCurrency(conn.currency);
    if (code) configured.add(code);
  }
  if (configured.size === 1) {
    const [only] = configured;
    return { kind: "ok", currency: only ?? null };
  }
  return { kind: "ok", currency: null };
}

export type PeriodTotals = {
  adsWithDelivery: number;
  spend: number;
  revenue: number;
  purchases: number;
  impressions: number;
  roas: number | null;
  cpa: number | null;
};

export function computePeriodTotals(args: {
  matchedAdIds: ReadonlySet<number>;
  metrics: readonly DailyMetricRow[];
  from: string;
  to: string;
}): PeriodTotals {
  let spend = 0;
  let revenue = 0;
  let purchases = 0;
  let impressions = 0;
  const activeAds = new Set<number>();

  for (const row of args.metrics) {
    if (!args.matchedAdIds.has(row.ad_id) || row.date < args.from || row.date > args.to) continue;
    activeAds.add(row.ad_id);
    spend += row.spend;
    revenue += row.purchase_value;
    purchases += row.purchases;
    impressions += row.impressions;
  }

  return {
    adsWithDelivery: activeAds.size,
    spend,
    revenue,
    purchases,
    impressions,
    roas: spend > 0 ? revenue / spend : null,
    cpa: purchases > 0 ? spend / purchases : null,
  };
}

/**
 * Percentage change vs previous equivalent period.
 * Returns null when previous value is 0, negative, or missing (zero-denominator safety).
 */
export function pctDelta(current: number | null, previous: number | null): number | null {
  if (
    current === null ||
    previous === null ||
    !Number.isFinite(current) ||
    !Number.isFinite(previous) ||
    previous <= 0
  ) {
    return null;
  }
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

export type DailyPoint = {
  date: string;
  spend: number;
  revenue: number;
  purchases: number;
  roas: number | null;
};

export function buildDailySeries(args: {
  matchedAdIds: ReadonlySet<number>;
  metrics: readonly DailyMetricRow[];
  from: string;
  to: string;
}): DailyPoint[] {
  const byDate = new Map<string, { spend: number; revenue: number; purchases: number }>();
  const span = Math.max(0, diffUtcDays(args.from, args.to));
  for (let i = 0; i <= span; i++) {
    byDate.set(addUtcDays(args.from, i), { spend: 0, revenue: 0, purchases: 0 });
  }
  for (const row of args.metrics) {
    if (!args.matchedAdIds.has(row.ad_id) || row.date < args.from || row.date > args.to) continue;
    const bucket = byDate.get(row.date);
    if (!bucket) continue;
    bucket.spend += row.spend;
    bucket.revenue += row.purchase_value;
    bucket.purchases += row.purchases;
  }

  const out: DailyPoint[] = [];
  for (const [date, sums] of byDate.entries()) {
    out.push({
      date,
      spend: sums.spend,
      revenue: sums.revenue,
      purchases: sums.purchases,
      roas: sums.spend > 0 ? sums.revenue / sums.spend : null,
    });
  }
  return out;
}

export type ChartBucket = {
  key: string;
  label: string;
  rangeLabel: string;
  spend: number;
  revenue: number;
  roas: number | null;
};

function shortDayLabel(isoDate: string, weekday: boolean): string {
  const date = new Date(isoDate + "T00:00:00Z");
  if (!Number.isFinite(date.getTime())) return isoDate;
  return new Intl.DateTimeFormat(
    "en-US",
    weekday
      ? { weekday: "short", timeZone: "UTC" }
      : { month: "short", day: "numeric", timeZone: "UTC" },
  ).format(date);
}

export function bucketChartSeries(daily: readonly DailyPoint[]): ChartBucket[] {
  if (daily.length === 0) return [];
  const targetBuckets = daily.length <= 10 ? daily.length : daily.length <= 35 ? 6 : 10;
  const chunkSize = Math.ceil(daily.length / targetBuckets);
  const useWeekday = daily.length > 1 && daily.length <= 7;

  const buckets: ChartBucket[] = [];
  for (let start = 0; start < daily.length; start += chunkSize) {
    const slice = daily.slice(start, start + chunkSize);
    const first = slice[0];
    const last = slice[slice.length - 1];
    if (!first || !last) continue;
    let spend = 0;
    let revenue = 0;
    for (const point of slice) {
      spend += point.spend;
      revenue += point.revenue;
    }
    const label =
      slice.length === 1
        ? daily.length === 1
          ? shortDayLabel(first.date, false)
          : shortDayLabel(first.date, useWeekday)
        : shortDayLabel(first.date, false);
    const rangeLabel =
      first.date === last.date
        ? shortDayLabel(first.date, false)
        : `${shortDayLabel(first.date, false)} – ${shortDayLabel(last.date, false)}`;
    buckets.push({
      key: first.date,
      label,
      rangeLabel,
      spend,
      revenue,
      // Weighted ratio across the bucket — never average daily ROAS.
      roas: spend > 0 ? revenue / spend : null,
    });
  }
  return buckets;
}

export type CreativeEditorChip = {
  editorId: number;
  displayName: string;
  level: "editor" | "intern";
  avatarUrl: string | null;
  roles: readonly EditorRole[];
};

export type OverviewCreativeUnit = {
  unitKey: string;
  name: string;
  thumbnailUrl: string | null;
  videoUrl: string | null;
  videoId: string | null;
  shortVideo: boolean;
  spend: number;
  revenue: number;
  purchases: number;
  impressions: number;
  roas: number | null;
  isQualified: boolean;
  isWinner: boolean;
  launchedAt: string | null;
  firstDeliveryDate: string;
  lastDeliveryDate: string;
  observedWindowStart: string;
  editors: readonly CreativeEditorChip[];
};

const ROLE_ORDER: Record<EditorRole, number> = { full: 0, hook: 1, body: 2, cta: 3 };

export function buildCreativeUnits(args: {
  workspaceId: number;
  matchedAdIds: ReadonlySet<number>;
  productId: number | null;
  settings: WorkspaceSettingsRow;
  products: readonly ProductRow[];
  editors: readonly EditorProfileRow[];
  ads: readonly OverviewAdRow[];
  assignments: readonly ResolvedAssignmentRow[];
  metrics: readonly DailyMetricRow[];
  from: string;
  to: string;
  observedWindowStart: string;
}): OverviewCreativeUnit[] {
  const productById = new Map<number, ProductRow>();
  for (const product of args.products) productById.set(product.id, product);

  const editorById = new Map<number, EditorProfileRow>();
  for (const editor of args.editors) editorById.set(editor.id, editor);

  const adAssignments = new Map<number, { editorId: number; productId: number | null; role: EditorRole }[]>();
  for (const row of args.assignments) {
    if (
      row.ad_id === null ||
      row.editor_id === null ||
      row.role === null
    ) {
      continue;
    }
    if (args.productId !== null && row.product_id !== args.productId) continue;
    const list = adAssignments.get(row.ad_id);
    const entry = { editorId: row.editor_id, productId: row.product_id, role: row.role };
    if (list) list.push(entry);
    else adAssignments.set(row.ad_id, [entry]);
  }

  // Per-ad metric sums in [from, to], plus earliest seen date across the loaded window.
  const adSums = new Map<
    number,
    {
      spend: number;
      revenue: number;
      purchases: number;
      impressions: number;
      lastDate: string;
    }
  >();
  const earliestSeen = new Map<number, string>();

  for (const row of args.metrics) {
    if (!args.matchedAdIds.has(row.ad_id)) continue;
    const prevEarliest = earliestSeen.get(row.ad_id);
    if (!prevEarliest || row.date < prevEarliest) {
      earliestSeen.set(row.ad_id, row.date);
    }
    if (row.date < args.from || row.date > args.to) continue;
    const existing = adSums.get(row.ad_id);
    if (existing) {
      existing.spend += row.spend;
      existing.revenue += row.purchase_value;
      existing.purchases += row.purchases;
      existing.impressions += row.impressions;
      if (row.date > existing.lastDate) existing.lastDate = row.date;
    } else {
      adSums.set(row.ad_id, {
        spend: row.spend,
        revenue: row.purchase_value,
        purchases: row.purchases,
        impressions: row.impressions,
        lastDate: row.date,
      });
    }
  }

  type AdInUnit = {
    ad: OverviewAdRow;
    spend: number;
    revenue: number;
    purchases: number;
    impressions: number;
    firstDate: string;
    lastDate: string;
    expectedPurchaseValue: number;
    cpaBudget: number | null;
  };

  const unitsMap = new Map<string, AdInUnit[]>();

  for (const ad of args.ads) {
    if (!args.matchedAdIds.has(ad.id)) continue;
    const sums = adSums.get(ad.id);
    if (!sums) continue;
    if (
      sums.spend === 0 &&
      sums.revenue === 0 &&
      sums.purchases === 0 &&
      sums.impressions === 0
    ) {
      continue;
    }

    const assigned = adAssignments.get(ad.id) ?? [];
    // A default role alongside a product-specific role also uses workspace targets.
    const distinctProducts = new Set(assigned.map((a) => a.productId));
    const singleProductId =
      distinctProducts.size === 1 ? ([...distinctProducts][0] ?? null) : null;
    const productOverride = singleProductId !== null ? productById.get(singleProductId) : undefined;

    const effectiveTargetRoas = productOverride?.target_roas ?? args.settings.target_roas;
    const effectiveTargetCpa = productOverride?.target_cpa ?? args.settings.target_cpa;

    const unitKey =
      args.settings.win_unit_mode === "ad_id"
        ? "a:" + ad.meta_ad_id
        : (ad.creative_unit_key ?? (ad.video_id ? "v:" + ad.video_id : "a:" + ad.meta_ad_id));

    const entry: AdInUnit = {
      ad,
      spend: sums.spend,
      revenue: sums.revenue,
      purchases: sums.purchases,
      impressions: sums.impressions,
      firstDate: earliestSeen.get(ad.id) ?? sums.lastDate,
      lastDate: sums.lastDate,
      expectedPurchaseValue: sums.spend * effectiveTargetRoas,
      cpaBudget: effectiveTargetCpa === null ? null : sums.purchases * effectiveTargetCpa,
    };
    const group = unitsMap.get(unitKey);
    if (group) group.push(entry);
    else unitsMap.set(unitKey, [entry]);
  }

  const units: OverviewCreativeUnit[] = [];

  for (const [unitKey, members] of unitsMap.entries()) {
    // Representative ad: highest spend first, tie-broken by ad.id ascending (matches SQL).
    const ordered = [...members].sort((a, b) => b.spend - a.spend || a.ad.id - b.ad.id);
    const primary = ordered[0];
    if (!primary) continue;

    let spend = 0;
    let revenue = 0;
    let purchases = 0;
    let impressions = 0;
    let expectedPurchaseValue = 0;
    let cpaBudgetTotal = 0;
    let allHaveCpaTarget = true;
    let maxVideoLength: number | null = null;
    let launchedAt: string | null = null;
    let firstDeliveryDate = primary.firstDate;
    let lastDeliveryDate = primary.lastDate;
    let thumbnailUrl: string | null = null;
    let videoUrl: string | null = null;

    const editorStats = new Map<number, { spend: number; roles: Set<EditorRole> }>();

    for (const item of ordered) {
      spend += item.spend;
      revenue += item.revenue;
      purchases += item.purchases;
      impressions += item.impressions;
      expectedPurchaseValue += item.expectedPurchaseValue;
      if (item.cpaBudget === null) allHaveCpaTarget = false;
      else cpaBudgetTotal += item.cpaBudget;

      if (item.ad.video_length_sec !== null) {
        maxVideoLength =
          maxVideoLength === null
            ? item.ad.video_length_sec
            : Math.max(maxVideoLength, item.ad.video_length_sec);
      }
      if (!thumbnailUrl) {
        thumbnailUrl = safeHttpsMediaUrl(item.ad.thumbnail_url);
      }
      if (!videoUrl) {
        videoUrl = safeHttpsMediaUrl(item.ad.video_url);
      }
      if (
        item.ad.meta_created_at &&
        Number.isFinite(Date.parse(item.ad.meta_created_at)) &&
        (!launchedAt || Date.parse(item.ad.meta_created_at) > Date.parse(launchedAt))
      ) {
        launchedAt = item.ad.meta_created_at;
      }
      if (item.firstDate < firstDeliveryDate) firstDeliveryDate = item.firstDate;
      if (item.lastDate > lastDeliveryDate) lastDeliveryDate = item.lastDate;

      const assigned = adAssignments.get(item.ad.id) ?? [];
      const seenOnAd = new Set<number>();
      for (const a of assigned) {
        let stat = editorStats.get(a.editorId);
        if (!stat) {
          stat = { spend: 0, roles: new Set<EditorRole>() };
          editorStats.set(a.editorId, stat);
        }
        if (!seenOnAd.has(a.editorId)) {
          stat.spend += item.spend;
          seenOnAd.add(a.editorId);
        }
        stat.roles.add(a.role);
      }
    }

    const isQualified = spend >= args.settings.min_spend_qualified;
    let isWinner = false;
    if (isQualified) {
      if (args.settings.win_rule === "roas") {
        isWinner = spend > 0 && revenue >= expectedPurchaseValue;
      } else if (args.settings.win_rule === "cpa") {
        isWinner = purchases > 0 && allHaveCpaTarget && spend <= cpaBudgetTotal;
      } else if (args.settings.win_rule === "min_purchases") {
        isWinner =
          args.settings.min_purchases_for_win !== null &&
          purchases >= args.settings.min_purchases_for_win;
      }
    }

    const editors: CreativeEditorChip[] = [...editorStats.entries()]
      .sort((a, b) => b[1].spend - a[1].spend || a[0] - b[0])
      .flatMap(([editorId, stat]) => {
        const profile = editorById.get(editorId);
        if (!profile) return [];
        const sortedRoles = [...stat.roles].sort((x, y) => ROLE_ORDER[x] - ROLE_ORDER[y]);
        return [
          {
            editorId,
            displayName: profile.display_name,
            level: profile.level,
            avatarUrl: workspaceAvatar(profile.avatar_url, args.workspaceId),
            roles: sortedRoles,
          },
        ];
      });

    units.push({
      unitKey,
      name: primary.ad.name || primary.ad.video_id || unitKey,
      thumbnailUrl,
      videoUrl,
      videoId: primary.ad.video_id,
      shortVideo: maxVideoLength !== null && maxVideoLength < 15,
      spend,
      revenue,
      purchases,
      impressions,
      roas: spend > 0 ? revenue / spend : null,
      isQualified,
      isWinner,
      launchedAt,
      firstDeliveryDate,
      lastDeliveryDate,
      observedWindowStart: args.observedWindowStart,
      editors,
    });
  }

  return units;
}

export function sortCreatives(
  units: readonly OverviewCreativeUnit[],
  tab: CreativeTab,
): OverviewCreativeUnit[] {
  switch (tab) {
    case "top":
      return [...units].sort((a, b) => {
        if (a.isWinner !== b.isWinner) return a.isWinner ? -1 : 1;
        if (a.isQualified !== b.isQualified) return a.isQualified ? -1 : 1;
        if (a.roas !== b.roas) {
          if (a.roas === null) return 1;
          if (b.roas === null) return -1;
          return b.roas - a.roas;
        }
        return b.revenue - a.revenue || b.spend - a.spend || a.unitKey.localeCompare(b.unitKey);
      });
    case "recent":
      return [...units].sort((a, b) => {
        if (a.launchedAt && b.launchedAt) {
          const diff = Date.parse(b.launchedAt) - Date.parse(a.launchedAt);
          if (diff !== 0) return diff;
        } else if (a.launchedAt || b.launchedAt) {
          return a.launchedAt ? -1 : 1;
        }
        if (a.firstDeliveryDate !== b.firstDeliveryDate) {
          return b.firstDeliveryDate.localeCompare(a.firstDeliveryDate);
        }
        if (a.lastDeliveryDate !== b.lastDeliveryDate) {
          return b.lastDeliveryDate.localeCompare(a.lastDeliveryDate);
        }
        return b.spend - a.spend || a.unitKey.localeCompare(b.unitKey);
      });
    case "underperforming":
      // Only qualified non-winners enter Underperforming (fairness guardrail §2.2 / §6.1).
      return units
        .filter((unit) => unit.isQualified && !unit.isWinner)
        .sort((a, b) => {
          if (a.roas !== b.roas) {
            if (a.roas === null) return -1;
            if (b.roas === null) return 1;
            return a.roas - b.roas;
          }
          return b.spend - a.spend || a.unitKey.localeCompare(b.unitKey);
        });
    default: {
      const unhandled: never = tab;
      return unhandled;
    }
  }
}

export function selectTopEditors(
  editors: readonly OverviewEditorRollup[],
  limit = 5,
): { ranked: OverviewEditorRollup[]; lowData: OverviewEditorRollup[] } {
  const { ranked, unranked } = ranking([...editors]);
  const topRanked = ranked.slice(0, limit);
  const remaining = Math.max(0, limit - topRanked.length);
  const activeUnranked = unranked
    .filter((e) => e.ads_count > 0 || e.operations.completed_briefs > 0 || e.is_active)
    .sort(
      (a, b) =>
        (b.overall_score ?? -1) - (a.overall_score ?? -1) ||
        b.purchase_value - a.purchase_value ||
        b.spend - a.spend ||
        a.display_name.localeCompare(b.display_name),
    )
    .slice(0, remaining);
  return { ranked: topRanked, lowData: activeUnranked };
}

export type AttentionItem = {
  id: "pending_approvals" | "overdue_briefs" | "unlinked_ads";
  title: string;
  subtitle: string;
  count: number;
  tone: "review" | "bad" | "open";
  pillLabel: string;
  href: string;
  actionLabel: string;
};

export function buildNeedsAttention(args: {
  openBriefs: readonly OpenBriefRow[];
  editors: readonly EditorProfileRow[];
  ads: readonly OverviewAdRow[];
  assignments: readonly ResolvedAssignmentRow[];
  metrics: readonly DailyMetricRow[];
  from: string;
  to: string;
  productId: number | null;
  currency: string | null;
  nowMs: number;
}): AttentionItem[] {
  const editorName = new Map<number, string>();
  for (const e of args.editors) editorName.set(e.id, e.display_name);

  const relevantBriefs =
    args.productId === null
      ? args.openBriefs
      : args.openBriefs.filter((b) => b.product_id === args.productId);

  const pendingApprovals = relevantBriefs
    .filter((b) => b.status === "waiting_for_review")
    .sort((a, b) =>
      (a.last_submitted_at ?? a.assigned_at).localeCompare(b.last_submitted_at ?? b.assigned_at),
    );

  const overdueBriefs = relevantBriefs
    .filter(
      (b) =>
        b.status !== "approved" &&
        b.status !== "cancelled" &&
        b.due_at !== null &&
        Number.isFinite(Date.parse(b.due_at)) &&
        Date.parse(b.due_at) < args.nowMs,
    )
    .sort((a, b) => (a.due_at ?? "").localeCompare(b.due_at ?? ""));

  const assignedAdIds = new Set<number>();
  for (const a of args.assignments) {
    if (a.ad_id !== null) assignedAdIds.add(a.ad_id);
  }
  const unlinkedAdIds = new Set<number>();
  for (const ad of args.ads) {
    if (!assignedAdIds.has(ad.id)) unlinkedAdIds.add(ad.id);
  }

  let unlinkedSpendInPeriod = 0;
  const activeUnlinkedAds = new Set<number>();
  for (const row of args.metrics) {
    if (!unlinkedAdIds.has(row.ad_id) || row.date < args.from || row.date > args.to) continue;
    activeUnlinkedAds.add(row.ad_id);
    unlinkedSpendInPeriod += row.spend;
  }

  const items: AttentionItem[] = [];
  const productParam = args.productId !== null ? `&product_id=${args.productId}` : "";

  if (pendingApprovals.length > 0) {
    const lead = pendingApprovals[0];
    const who = lead ? (editorName.get(lead.editor_id) ?? `Editor #${lead.editor_id}`) : "";
    const extra =
      pendingApprovals.length > 1 ? ` + ${pendingApprovals.length - 1} more` : "";
    items.push({
      id: "pending_approvals",
      title: `${pendingApprovals.length} ${pendingApprovals.length === 1 ? "submission waiting" : "submissions waiting"} for approval`,
      subtitle: lead ? `${lead.title} · Submitted by ${who}${extra}` : "Ready for manager review",
      count: pendingApprovals.length,
      tone: "review",
      pillLabel: "Awaiting review",
      href: `/submissions?status=waiting_for_review${productParam}`,
      actionLabel: "Review",
    });
  }

  if (overdueBriefs.length > 0) {
    const lead = overdueBriefs[0];
    const who = lead ? (editorName.get(lead.editor_id) ?? `Editor #${lead.editor_id}`) : "";
    const extra = overdueBriefs.length > 1 ? ` + ${overdueBriefs.length - 1} more` : "";
    items.push({
      id: "overdue_briefs",
      title: `${overdueBriefs.length} overdue ${overdueBriefs.length === 1 ? "submission" : "submissions"}`,
      subtitle: lead ? `${lead.title} · Assigned to ${who}${extra}` : "Past due date",
      count: overdueBriefs.length,
      tone: "bad",
      pillLabel: "Overdue",
      href: `/submissions${args.productId !== null ? `?product_id=${args.productId}` : ""}`,
      actionLabel: "Open submissions",
    });
  }

  if (unlinkedAdIds.size > 0) {
    const spendDetail =
      args.productId === null && unlinkedSpendInPeriod > 0 && args.currency
        ? ` · ${money(unlinkedSpendInPeriod, args.currency)} spend in selected range`
        : activeUnlinkedAds.size > 0
          ? ` · ${activeUnlinkedAds.size} active in selected range`
          : " · Assign editors and products so delivery enters the leaderboard";
    items.push({
      id: "unlinked_ads",
      title: `${unlinkedAdIds.size} unlinked ${unlinkedAdIds.size === 1 ? "ad" : "ads"} in workspace`,
      subtitle: `Workspace-wide attribution gap${spendDetail}`,
      count: unlinkedAdIds.size,
      tone: "open",
      pillLabel: "Unlinked",
      href: "/assign?filter=review",
      actionLabel: "Assign ads",
    });
  }

  return items;
}
