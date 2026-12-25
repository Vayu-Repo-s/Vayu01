import "server-only";
import { z } from "zod";
import type { TablesInsert } from "@/lib/supabase/database.types";
import { MetaApiError, type GraphClient } from "./graph";
import { chunk } from "./plan";
import { AD_ACCOUNT_REGAIN_MIN_PCT, scopedRegainMinutes, UtilizationStop, type UsageGuard } from "./rate-limit";
import { failStep, upsertAds, type Db } from "./store";
import { SyncUserError } from "./errors";
import { describeSyncFailure } from "./failure";
import { captureServerException } from "@/lib/monitoring/posthog-server";
import { logSync, warnSync } from "./log";
import {
  creativeInfo,
  fetchAdDetails,
  fetchSizedThumbnail,
  fetchVideoLength,
  listActiveAds,
  type GraphListedAd,
} from "./tree";

/**
 * Phase 2 of a Meta sync: fill in ad metadata (creative, video, thumbnail,
 * created time, video length) after Insights were already saved.
 *
 * It is incremental and cached in the database:
 *  - candidates are the ads Insights just delivered (plus, optionally, the
 *    account's ACTIVE ads whose ad set is already known);
 *  - an ad counts as hydrated once `creative_id` or `meta_created_at` is set,
 *    and is never fetched again;
 *  - a video's length is fetched only while every ad row with it has a NULL
 *    `video_length_sec`.
 * Pending ads are fetched most useful first: ads an editor is linked to (by
 * ad, ad set or campaign), then by total stored spend, then by id.
 * The thumbnail is the creative's full-size image when the ad read has one;
 * otherwise a 480px `GET /{creative_id}` thumbnail (once per creative per
 * run), and only then Meta's 64px `thumbnail_url`.
 * Every Graph call is a targeted `GET /{id}` on the `ads_management` budget,
 * checked before each call. Rows are flushed every FLUSH_EVERY ads and before
 * stopping, so a throttle keeps the work done so far and the next sync picks
 * up only what is left. It never throws for Meta or write errors: the caller
 * records the outcome without touching the Insights that were saved.
 */

/** Upsert hydrated ads after this many. */
export const FLUSH_EVERY = 20;
/** Most ads (and, separately, videos) fetched in one sync, to bound the run time. */
export const MAX_HYDRATIONS_PER_RUN = 300;
/** Only list ACTIVE ads while `ads_management` is below this percentage. */
export const ACTIVE_LIST_MAX_PCT = 70;
/** Stop after this many ads in a row fail for a non-throttle reason. */
export const MAX_CONSECUTIVE_FAILURES = 5;
/** Ids per `in (...)` filter. */
export const ID_QUERY_CHUNK = 200;
/** Ads per spend read (each ad has one row per day, so keep the filter small). */
const SPEND_QUERY_CHUNK = 100;
/** Rows per page of a read that can exceed PostgREST's max-rows. */
const PAGE_ROWS = 1000;

export type HydrationCounts = {
  /** Distinct ads considered (delivered plus listed). */
  candidates: number;
  /** Candidates still missing metadata before this run. */
  pending: number;
  /** Ads written with fresh metadata. */
  hydrated: number;
  /** Ads Meta would not return (deleted, no permission, malformed); retried next sync. */
  skipped: number;
  /** Pending ads this run did not reach; the next sync continues with them. */
  remaining: number;
  /** Videos whose length was saved. */
  videoLengths: number;
};

export type HydrationResult =
  | { kind: "complete"; counts: HydrationCounts }
  /** Stopped early by the usage guard or a Meta throttle. */
  | { kind: "paused"; counts: HydrationCounts; reason: string }
  /** Stopped by a dead token, repeated failures or a database error. */
  | { kind: "failed"; counts: HydrationCounts; reason: string };

type StoredAd = { id: number; meta_ad_id: string; campaign_id: number; ad_set_id: number; name: string };

export async function hydrateAds({
  db,
  graph,
  guard,
  workspaceId,
  adAccountId,
  deliveredAdIds,
  listActive,
  maxPerRun = MAX_HYDRATIONS_PER_RUN,
}: {
  db: Db;
  graph: GraphClient;
  guard: UsageGuard;
  workspaceId: number;
  adAccountId: string;
  deliveredAdIds: readonly string[];
  /** Also list the account's ACTIVE ads (only when `ads_management` usage is low). */
  listActive: boolean;
  maxPerRun?: number;
}): Promise<HydrationResult> {
  const counts: HydrationCounts = { candidates: 0, pending: 0, hydrated: 0, skipped: 0, remaining: 0, videoLengths: 0 };
  const buffer: TablesInsert<"ads">[] = [];
  const flush = async () => {
    if (buffer.length === 0) return;
    const rows = buffer.splice(0);
    await upsertAds(db, rows);
    // Counted only once saved, so a failed write never under-reports what is left.
    counts.hydrated += rows.length;
    counts.remaining -= rows.length;
    logSync("hydration progress", {
      workspaceId,
      hydrated: counts.hydrated,
      remaining: counts.remaining,
      managementUtilPct: guard.utilPct("management"),
    });
  };
  // Sized creative thumbnails, once per creative in this run.
  const sizedThumbnails = new Map<string, string | null>();
  const sizedThumbnail = async (creativeId: string): Promise<string | null> => {
    const cached = sizedThumbnails.get(creativeId);
    if (cached !== undefined) return cached;
    guard.check("management");
    const url = await fetchSizedThumbnail({ graph, creativeId });
    sizedThumbnails.set(creativeId, url);
    return url;
  };

  try {
    const candidates = new Set(deliveredAdIds);
    if (listActive && guard.utilPct("management") < ACTIVE_LIST_MAX_PCT) {
      guard.check("management");
      const listed = await listActiveAds({
        graph,
        adAccountId,
        beforePage: () => guard.utilPct("management") < ACTIVE_LIST_MAX_PCT,
      });
      for (const id of await addListedAds({ db, workspaceId, ads: listed.items })) candidates.add(id);
    }
    counts.candidates = candidates.size;

    const unhydrated = await loadUnhydrated({ db, workspaceId, metaAdIds: [...candidates] });
    const pending = orderByPriority({
      ads: unhydrated,
      linked: await loadLinkedTargets({ db, workspaceId }),
      spend: await loadSpend({ db, workspaceId, adIds: unhydrated.map((a) => a.id) }),
    });
    counts.pending = pending.length;
    counts.remaining = pending.length;
    logSync("hydration started", {
      workspaceId,
      adAccountId,
      candidates: counts.candidates,
      pending: counts.pending,
      fetchingNow: Math.min(pending.length, maxPerRun),
      managementUtilPct: guard.utilPct("management"),
    });

    const syncedAt = new Date().toISOString();
    let consecutiveFailures = 0;
    for (const stored of pending.slice(0, maxPerRun)) {
      guard.check("management");
      const result = await fetchAdDetails({ graph, adId: stored.meta_ad_id });
      if (result.kind === "skipped") {
        counts.remaining -= 1;
        counts.skipped += 1;
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          throw new SyncUserError(`${MAX_CONSECUTIVE_FAILURES} ads in a row could not be read; last: ${result.reason}`);
        }
        continue;
      }
      consecutiveFailures = 0;
      const creative = creativeInfo(result.ad);
      const thumbnailUrl =
        creative.thumbnailUrl ??
        (creative.creativeId === null ? null : await sizedThumbnail(creative.creativeId)) ??
        creative.fallbackThumbnailUrl;
      // Same keys on every row (one uniform upsert batch). video_length_sec
      // is never sent, so a stored length is kept.
      buffer.push({
        workspace_id: workspaceId,
        campaign_id: stored.campaign_id,
        ad_set_id: stored.ad_set_id,
        meta_ad_id: stored.meta_ad_id,
        name: result.ad.name,
        status: result.ad.status,
        effective_status: result.ad.effective_status,
        creative_id: creative.creativeId,
        video_id: creative.videoId,
        thumbnail_url: thumbnailUrl,
        meta_created_at: result.ad.created_time,
        synced_at: syncedAt,
      });
      if (buffer.length >= FLUSH_EVERY) await flush();
    }
    await flush();

    const videos = await loadVideosWithoutLength({ db, workspaceId, metaAdIds: [...candidates] });
    // A length already stored on any ad of the workspace is copied, not fetched again.
    const known = await loadKnownVideoLengths({ db, workspaceId, videoIds: videos });
    let fetched = 0;
    for (const videoId of videos) {
      let length = known.get(videoId) ?? null;
      if (length === null) {
        if (fetched >= maxPerRun) continue;
        fetched += 1;
        guard.check("management");
        length = await fetchVideoLength({ graph, videoId });
      }
      if (length === null) continue;
      await saveVideoLength({ db, workspaceId, videoId, length });
      counts.videoLengths += 1;
    }

    logEnd({ kind: "complete", counts, workspaceId, managementUtilPct: guard.utilPct("management") });
    return { kind: "complete", counts };
  } catch (error) {
    // Keep what was fetched before stopping.
    let flushError: string | null = null;
    try {
      await flush();
    } catch (caught) {
      const failure = describeSyncFailure(caught);
      flushError = failure.message;
      if (failure.unexpected) await captureServerException(caught, { code: "sync_hydration_failed" });
    }
    const { message, unexpected } = describeSyncFailure(error);
    if (unexpected) await captureServerException(error, { code: "sync_hydration_failed" });
    const reason = flushError === null ? message : `${message} (saving the last ads also failed: ${flushError})`;
    const isThrottle = error instanceof UtilizationStop || (error instanceof MetaApiError && error.kind === "throttle");
    const result: HydrationResult =
      isThrottle && flushError === null ? { kind: "paused", counts, reason } : { kind: "failed", counts, reason };
    logEnd({ kind: result.kind, counts, workspaceId, managementUtilPct: guard.utilPct("management"), reason });
    return result;
  }
}

/** Set a video's length on every ad of the workspace that uses it and has none. */
export async function saveVideoLength({
  db,
  workspaceId,
  videoId,
  length,
}: {
  db: Db;
  workspaceId: number;
  videoId: string;
  length: number;
}): Promise<void> {
  const { error } = await db
    .from("ads")
    .update({ video_length_sec: length })
    .eq("workspace_id", workspaceId)
    .eq("video_id", videoId)
    .is("video_length_sec", null);
  if (error) failStep("ads video length update", error);
}

export function logEnd({
  kind,
  counts,
  workspaceId,
  managementUtilPct,
  reason = null,
}: {
  kind: HydrationResult["kind"];
  counts: HydrationCounts;
  workspaceId: number;
  managementUtilPct: number;
  reason?: string | null;
}): void {
  const fields = {
    workspaceId,
    status: kind,
    pending: counts.pending,
    hydrated: counts.hydrated,
    skipped: counts.skipped,
    remaining: counts.remaining,
    videoLengths: counts.videoLengths,
    managementUtilPct,
    reason,
  };
  if (kind === "complete") logSync("hydration finished", fields);
  else warnSync("hydration stopped", fields);
}

/** Active editor links, by the level they point at. */
export type LinkedTargets = { adIds: ReadonlySet<number>; adSetIds: ReadonlySet<number>; campaignIds: ReadonlySet<number> };

/**
 * Pending ads in hydration order: linked to an editor first, then by total
 * stored spend (highest first), then by Meta ad id for a stable order.
 */
export function orderByPriority<T extends { id: number; meta_ad_id: string; ad_set_id: number; campaign_id: number }>({
  ads,
  linked,
  spend,
}: {
  ads: readonly T[];
  linked: LinkedTargets;
  spend: ReadonlyMap<number, number>;
}): T[] {
  const isLinked = (ad: T) =>
    linked.adIds.has(ad.id) || linked.adSetIds.has(ad.ad_set_id) || linked.campaignIds.has(ad.campaign_id);
  return ads
    .map((ad) => ({ ad, linked: isLinked(ad), spend: spend.get(ad.id) ?? 0 }))
    .sort(
      (a, b) =>
        Number(b.linked) - Number(a.linked) ||
        b.spend - a.spend ||
        a.ad.meta_ad_id.localeCompare(b.ad.meta_ad_id) ||
        a.ad.id - b.ad.id,
    )
    .map((entry) => entry.ad);
}

/** Every active editor link in the workspace (ad, ad set or campaign scope). */
export async function loadLinkedTargets({ db, workspaceId }: { db: Db; workspaceId: number }): Promise<LinkedTargets> {
  const adIds = new Set<number>();
  const adSetIds = new Set<number>();
  const campaignIds = new Set<number>();
  for (let from = 0; ; from += PAGE_ROWS) {
    const { data, error } = await db
      .from("editor_ad_links")
      .select("id, ad_id, ad_set_id, campaign_id")
      .eq("workspace_id", workspaceId)
      .is("unlinked_at", null)
      .order("id")
      .range(from, from + PAGE_ROWS - 1);
    if (error) failStep("editor_ad_links read", error);
    for (const row of data) {
      if (row.ad_id !== null) adIds.add(row.ad_id);
      if (row.ad_set_id !== null) adSetIds.add(row.ad_set_id);
      if (row.campaign_id !== null) campaignIds.add(row.campaign_id);
    }
    if (data.length < PAGE_ROWS) break;
  }
  return { adIds, adSetIds, campaignIds };
}

/** Total stored spend per ad (all dates), summed from the daily grain. */
export async function loadSpend({
  db,
  workspaceId,
  adIds,
}: {
  db: Db;
  workspaceId: number;
  adIds: readonly number[];
}): Promise<Map<number, number>> {
  const spend = new Map<number, number>();
  for (const ids of chunk([...adIds].sort((a, b) => a - b), SPEND_QUERY_CHUNK)) {
    for (let from = 0; ; from += PAGE_ROWS) {
      const { data, error } = await db
        .from("ad_daily_metrics")
        .select("ad_id, spend")
        .eq("workspace_id", workspaceId)
        .in("ad_id", ids)
        .order("ad_id")
        .order("date")
        .range(from, from + PAGE_ROWS - 1);
      if (error) failStep("ad_daily_metrics read", error);
      for (const row of data) spend.set(row.ad_id, (spend.get(row.ad_id) ?? 0) + row.spend);
      if (data.length < PAGE_ROWS) break;
    }
  }
  return spend;
}

/** Candidate ads that still miss metadata, in a stable order. */
async function loadUnhydrated({
  db,
  workspaceId,
  metaAdIds,
}: {
  db: Db;
  workspaceId: number;
  metaAdIds: readonly string[];
}): Promise<StoredAd[]> {
  const rows: StoredAd[] = [];
  for (const ids of chunk([...metaAdIds].sort(), ID_QUERY_CHUNK)) {
    const { data, error } = await db
      .from("ads")
      .select("id, meta_ad_id, campaign_id, ad_set_id, name")
      .eq("workspace_id", workspaceId)
      .in("meta_ad_id", ids)
      .is("creative_id", null)
      .is("meta_created_at", null);
    if (error) failStep("ads read", error);
    rows.push(...data);
  }
  return rows.sort((a, b) => a.meta_ad_id.localeCompare(b.meta_ad_id));
}

/** Videos of candidate ads that have no stored length on any row. */
async function loadVideosWithoutLength({
  db,
  workspaceId,
  metaAdIds,
}: {
  db: Db;
  workspaceId: number;
  metaAdIds: readonly string[];
}): Promise<string[]> {
  const videos = new Set<string>();
  for (const ids of chunk([...metaAdIds].sort(), ID_QUERY_CHUNK)) {
    const { data, error } = await db
      .from("ads")
      .select("video_id")
      .eq("workspace_id", workspaceId)
      .in("meta_ad_id", ids)
      .not("video_id", "is", null)
      .is("video_length_sec", null);
    if (error) failStep("ads video read", error);
    for (const row of data) if (row.video_id !== null) videos.add(row.video_id);
  }
  return [...videos].sort();
}

/** Lengths already stored for these videos on any ad of the workspace. */
export async function loadKnownVideoLengths({
  db,
  workspaceId,
  videoIds,
}: {
  db: Db;
  workspaceId: number;
  videoIds: readonly string[];
}): Promise<Map<string, number>> {
  const known = new Map<string, number>();
  for (const ids of chunk([...videoIds], ID_QUERY_CHUNK)) {
    const { data, error } = await db
      .from("ads")
      .select("video_id, video_length_sec")
      .eq("workspace_id", workspaceId)
      .in("video_id", ids)
      .not("video_length_sec", "is", null);
    if (error) failStep("ads known video length read", error);
    for (const row of data) {
      if (row.video_id !== null && row.video_length_sec !== null) known.set(row.video_id, row.video_length_sec);
    }
  }
  return known;
}

/**
 * Save listed ACTIVE ads whose ad set is already stored, so they become
 * candidates even without delivery in the Insights range. Ads under an
 * unknown ad set are left for Insights to create once they deliver (the light
 * list has no campaign or ad set names). Returns the Meta ad ids saved.
 */
async function addListedAds({
  db,
  workspaceId,
  ads,
}: {
  db: Db;
  workspaceId: number;
  ads: readonly GraphListedAd[];
}): Promise<string[]> {
  if (ads.length === 0) return [];
  const adSets = new Map<string, { id: number; campaign_id: number }>();
  for (const ids of chunk([...new Set(ads.map((a) => a.adset_id))].sort(), ID_QUERY_CHUNK)) {
    const { data, error } = await db
      .from("ad_sets")
      .select("id, campaign_id, meta_adset_id")
      .eq("workspace_id", workspaceId)
      .in("meta_adset_id", ids);
    if (error) failStep("ad_sets read", error);
    for (const row of data) adSets.set(row.meta_adset_id, { id: row.id, campaign_id: row.campaign_id });
  }

  const syncedAt = new Date().toISOString();
  const rows: TablesInsert<"ads">[] = [];
  for (const ad of ads) {
    const adSet = adSets.get(ad.adset_id);
    if (adSet === undefined) continue;
    // meta_created_at is left to hydration: it marks an ad as hydrated.
    rows.push({
      workspace_id: workspaceId,
      campaign_id: adSet.campaign_id,
      ad_set_id: adSet.id,
      meta_ad_id: ad.id,
      name: ad.name,
      status: ad.status,
      effective_status: ad.effective_status,
      synced_at: syncedAt,
    });
  }
  await upsertAds(db, rows);
  return rows.map((r) => r.meta_ad_id);
}

const storedBucketsSchema = z.looseObject({
  buckets: z
    .array(
      z.looseObject({
        name: z.string(),
        scope: z.enum(["insights", "management", "both"]),
        utilPct: z.number(),
        regainMinutes: z.number(),
      }),
    )
    .optional(),
});

/**
 * When the newest metadata (tree) run was paused by Meta and Meta asked us to
 * wait (`estimated_time_to_regain_access` on an `ads_management` bucket), the
 * time until which hydration should not start again; otherwise null. Insights
 * are never held back by this.
 */
export async function hydrationPausedUntil({
  db,
  connectionId,
  now = new Date(),
}: {
  db: Db;
  connectionId: number;
  now?: Date;
}): Promise<Date | null> {
  const { data, error } = await db
    .from("sync_runs")
    .select("status, finished_at, usage_headers")
    .eq("connection_id", connectionId)
    .eq("kind", "tree")
    .neq("status", "running")
    .order("started_at", { ascending: false })
    .limit(1);
  if (error) failStep("sync_runs read", error);
  const last = data[0];
  if (last === undefined || last.status !== "throttled" || last.finished_at === null) return null;
  const parsed = storedBucketsSchema.safeParse(last.usage_headers);
  // Runs saved before the ad-account fix kept reset_time_duration as a wait
  // even for an idle account; ignore that bucket below its threshold.
  const buckets = (parsed.success ? (parsed.data.buckets ?? []) : []).map((b) =>
    b.name === "ad_account" && b.utilPct < AD_ACCOUNT_REGAIN_MIN_PCT ? { ...b, regainMinutes: 0 } : b,
  );
  const minutes = scopedRegainMinutes(buckets, "management");
  if (minutes <= 0) return null;
  const until = new Date(new Date(last.finished_at).getTime() + minutes * 60_000);
  return until > now ? until : null;
}
