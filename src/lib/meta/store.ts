import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { toJson } from "@/lib/json";
import type { Database, TablesInsert } from "@/lib/supabase/database.types";
import { logDatabaseError, type DatabaseError } from "./errors";
import { chunk, type ImportPlan } from "./plan";
import type { DailyAdRow, MetricColumnName } from "./types";

/**
 * Idempotent writes for the ad tree and daily metrics. Every write is an
 * upsert on the table's natural key, so replaying the same Meta data (or the
 * same CSV) leaves the database unchanged apart from synced_at.
 *
 * Every object in one upsert batch has the same keys: supabase-js sends the
 * union of keys and would otherwise write NULL into columns a row left out.
 */

export type Db = SupabaseClient<Database>;
type OkPlan = Extract<ImportPlan, { kind: "ok" }>;

const BATCH_SIZE = 500;

/** Saving or reading failed. The message is fixed text; the database's own error is only logged. */
export class StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreError";
  }
}

/**
 * The database refused to move a saved campaign, ad set or ad to another
 * parent (Migration 15): another import or sync saved it first, or the source
 * disagrees with what is stored. Batches written before it stay saved.
 */
export class ParentConflictError extends StoreError {
  constructor() {
    super(
      "A campaign, ad set or ad is already saved under a different ad account, campaign or ad set, so saving stopped. Nothing was moved; data saved before that is kept.",
    );
    this.name = "ParentConflictError";
  }
}

const PARENT_CONFLICT_HINT = "ad_parent_immutable"; // raised by private.ad_tree_guard_parent

/** Logs the database error and throws a fixed message naming only the step (a literal, never data). */
export function failStep(step: string, error: DatabaseError): never {
  if (error.code === "23514" && error.hint === PARENT_CONFLICT_HINT) throw new ParentConflictError();
  logDatabaseError({ step, error });
  throw new StoreError(`Saved data could not be read or written (${step}). Try again.`);
}

/** Exported for the tree sync, which has richer campaign data. */
export async function upsertCampaigns(db: Db, rows: TablesInsert<"campaigns">[]): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  for (const batch of chunk(rows, BATCH_SIZE)) {
    const { data, error } = await db
      .from("campaigns")
      .upsert(batch, { onConflict: "workspace_id,meta_campaign_id" })
      .select("id, meta_campaign_id");
    if (error) failStep("campaigns upsert", error);
    for (const row of data) ids.set(row.meta_campaign_id, row.id);
  }
  return ids;
}

export async function upsertAdSets(db: Db, rows: TablesInsert<"ad_sets">[]): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  for (const batch of chunk(rows, BATCH_SIZE)) {
    const { data, error } = await db
      .from("ad_sets")
      .upsert(batch, { onConflict: "workspace_id,meta_adset_id" })
      .select("id, meta_adset_id");
    if (error) failStep("ad_sets upsert", error);
    for (const row of data) ids.set(row.meta_adset_id, row.id);
  }
  return ids;
}

export async function upsertAds(db: Db, rows: TablesInsert<"ads">[]): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  for (const batch of chunk(rows, BATCH_SIZE)) {
    const { data, error } = await db
      .from("ads")
      .upsert(batch, { onConflict: "workspace_id,meta_ad_id" })
      .select("id, meta_ad_id");
    if (error) failStep("ads upsert", error);
    for (const row of data) ids.set(row.meta_ad_id, row.id);
  }
  return ids;
}

function requireId(map: Map<string, number>, metaId: string, what: string): number {
  const id = map.get(metaId);
  if (id === undefined) throw new StoreError(`Missing ${what} ${metaId} after upsert.`);
  return id;
}

const LOOKUP_SIZE = 100; // ids go in the URL, so keep each request short

const MAX_REPORTED_MOVES = 20;

export type PlacementCheck =
  | { kind: "ok" }
  /** A campaign, ad set or ad in the file is stored under another ad account. */
  | { kind: "wrong_account" }
  /** Same account, but the file puts an ad set or ad under a different parent. */
  | { kind: "moved"; errors: string[] };

/**
 * Compare a planned import with what the workspace already stores, before any
 * write. Meta never moves an ad set or ad to another parent, so a difference
 * means a wrong or edited file, and upserting it would silently move stored
 * history. Every level is checked: an ad set or ad can clash even when its
 * campaign id is new. A concurrent import or sync can still save a clash after
 * this check; the database then refuses the write (`ParentConflictError`).
 */
export async function checkImportPlacement({
  db,
  workspaceId,
  connectionId,
  plan,
}: {
  db: Db;
  workspaceId: number;
  connectionId: number;
  plan: OkPlan;
}): Promise<PlacementCheck> {
  for (const ids of chunk(plan.campaigns.map((c) => c.metaCampaignId), LOOKUP_SIZE)) {
    const { data, error } = await db
      .from("campaigns")
      .select("connection_id")
      .eq("workspace_id", workspaceId)
      .in("meta_campaign_id", ids);
    if (error) failStep("campaigns lookup", error);
    if (data.some((c) => c.connection_id !== connectionId)) return { kind: "wrong_account" };
  }

  const moves: string[] = [];

  const plannedAdSets = new Map(plan.adSets.map((s) => [s.metaAdSetId, s]));
  for (const ids of chunk([...plannedAdSets.keys()], LOOKUP_SIZE)) {
    const { data, error } = await db
      .from("ad_sets")
      .select("meta_adset_id, campaigns!inner(meta_campaign_id, connection_id)")
      .eq("workspace_id", workspaceId)
      .in("meta_adset_id", ids);
    if (error) failStep("ad_sets lookup", error);
    for (const { meta_adset_id: id, campaigns: campaign } of data) {
      if (campaign.connection_id !== connectionId) return { kind: "wrong_account" };
      const planned = plannedAdSets.get(id);
      if (planned !== undefined && planned.metaCampaignId !== campaign.meta_campaign_id) {
        moves.push(`Ad set ${id} is under campaign ${planned.metaCampaignId} in the file but ${campaign.meta_campaign_id} in Vayu.`);
      }
    }
  }

  const plannedAds = new Map(plan.ads.map((a) => [a.metaAdId, a]));
  for (const ids of chunk([...plannedAds.keys()], LOOKUP_SIZE)) {
    const { data, error } = await db
      .from("ads")
      .select("meta_ad_id, ad_sets!inner(meta_adset_id), campaigns!inner(connection_id)")
      .eq("workspace_id", workspaceId)
      .in("meta_ad_id", ids);
    if (error) failStep("ads lookup", error);
    for (const { meta_ad_id: id, ad_sets: adSet, campaigns: campaign } of data) {
      if (campaign.connection_id !== connectionId) return { kind: "wrong_account" };
      const planned = plannedAds.get(id);
      if (planned !== undefined && planned.metaAdSetId !== adSet.meta_adset_id) {
        moves.push(`Ad ${id} is under ad set ${planned.metaAdSetId} in the file but ${adSet.meta_adset_id} in Vayu.`);
      }
    }
  }

  return moves.length > 0 ? { kind: "moved", errors: moves.slice(0, MAX_REPORTED_MOVES) } : { kind: "ok" };
}

/**
 * The ad_daily_metrics row for one ad-day, with only the columns the source
 * reported. Omitted columns are absent from the upsert, so ON CONFLICT keeps
 * their stored values (a partial CSV can never zero out synced metrics).
 */
export function metricsRow({
  workspaceId,
  adId,
  day,
  syncedAt,
}: {
  workspaceId: number;
  adId: number;
  day: DailyAdRow;
  syncedAt: string;
}): TablesInsert<"ad_daily_metrics"> {
  const row: TablesInsert<"ad_daily_metrics"> = {
    workspace_id: workspaceId,
    ad_id: adId,
    date: day.date,
    synced_at: syncedAt,
  };
  for (const [column, value] of Object.entries(day.metrics)) {
    if (value === undefined || !isMetricColumn(column)) continue;
    // Decimal strings become JSON numbers here; numeric(18,4) values are well
    // inside double precision, and PostgREST parses them as numeric.
    row[column] = Number(value);
  }
  if (day.raw !== null) {
    row.actions = toJson(day.raw.actions);
    row.action_values = toJson(day.raw.actionValues);
  }
  return row;
}

const METRIC_COLUMNS: ReadonlySet<string> = new Set<MetricColumnName>([
  "spend",
  "impressions",
  "reach",
  "video_3s_views",
  "thruplays",
  "video_plays",
  "video_p25_views",
  "video_p50_views",
  "video_p75_views",
  "video_p95_views",
  "video_p100_views",
  "watch_time_sec_total",
  "outbound_clicks",
  "inline_link_clicks",
  "landing_page_views",
  "add_to_cart",
  "purchases",
  "purchase_value",
]);

function isMetricColumn(column: string): column is MetricColumnName {
  return METRIC_COLUMNS.has(column);
}

/** Group rows by their exact column set, so every upsert batch has uniform keys. */
export function groupByColumns<T extends object>(rows: readonly T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const signature = Object.keys(row).sort().join(",");
    const group = groups.get(signature);
    if (group) group.push(row);
    else groups.set(signature, [row]);
  }
  return [...groups.values()];
}

/**
 * Write a planned import: tree first (names only, so richer data from the
 * tree sync is never overwritten with NULL), then one metrics row per ad-day.
 * Returns the number of metric rows written.
 */
export async function writeImportPlan({
  db,
  workspaceId,
  connectionId,
  plan,
  syncedAt,
}: {
  db: Db;
  workspaceId: number;
  connectionId: number;
  plan: OkPlan;
  syncedAt: string;
}): Promise<number> {
  const campaignIds = await upsertCampaigns(
    db,
    plan.campaigns.map((c) => ({
      workspace_id: workspaceId,
      connection_id: connectionId,
      meta_campaign_id: c.metaCampaignId,
      name: c.name,
      synced_at: syncedAt,
    })),
  );

  const adSetIds = await upsertAdSets(
    db,
    plan.adSets.map((s) => ({
      workspace_id: workspaceId,
      campaign_id: requireId(campaignIds, s.metaCampaignId, "campaign"),
      meta_adset_id: s.metaAdSetId,
      name: s.name,
      synced_at: syncedAt,
    })),
  );

  const adBase = (a: OkPlan["ads"][number]) => ({
    workspace_id: workspaceId,
    campaign_id: requireId(campaignIds, a.metaCampaignId, "campaign"),
    ad_set_id: requireId(adSetIds, a.metaAdSetId, "ad set"),
    meta_ad_id: a.metaAdId,
    name: a.name,
    synced_at: syncedAt,
  });
  // Two batches with uniform keys: ads with rankings (Graph) and without (CSV).
  const withRankings: TablesInsert<"ads">[] = [];
  const withoutRankings: TablesInsert<"ads">[] = [];
  for (const ad of plan.ads) {
    if (ad.rankings) withRankings.push({ ...adBase(ad), ...ad.rankings });
    else withoutRankings.push(adBase(ad));
  }
  const adIds = new Map([...(await upsertAds(db, withRankings)), ...(await upsertAds(db, withoutRankings))]);

  const allRows = plan.days.map((day) =>
    metricsRow({ workspaceId, adId: requireId(adIds, day.metaAdId, "ad"), day, syncedAt }),
  );
  let written = 0;
  for (const group of groupByColumns(allRows)) {
    for (const rows of chunk(group, BATCH_SIZE)) {
      const { error } = await db.from("ad_daily_metrics").upsert(rows, { onConflict: "ad_id,date" });
      if (error) failStep("ad_daily_metrics upsert", error);
      written += rows.length;
    }
  }
  return written;
}
