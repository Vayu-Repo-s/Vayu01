import "server-only";
import { captureServerException } from "@/lib/monitoring/posthog-server";
import { SyncUserError } from "@/lib/meta/errors";
import { describeSyncFailure } from "@/lib/meta/failure";
import { MetaApiError } from "@/lib/meta/graph";
import {
  ID_QUERY_CHUNK,
  loadKnownVideoLengths,
  loadLinkedTargets,
  loadSpend,
  logEnd,
  MAX_CONSECUTIVE_FAILURES,
  orderByPriority,
  saveVideoLength,
  type HydrationCounts,
  type HydrationResult,
} from "@/lib/meta/hydrate";
import { logSync } from "@/lib/meta/log";
import { chunk } from "@/lib/meta/plan";
import { failStep, upsertAds, type Db } from "@/lib/meta/store";
import { ADS_PER_REQUEST, ZernioError, type ZernioAd, type ZernioAdMedia, type ZernioClient } from "./client";

/**
 * Ad metadata for a "Connect Meta" sync, after Insights were saved. Same job,
 * result and rules as `hydrateAds`, with Zernio's cheaper reads:
 *
 *  1. `/ads`, 100 ads per call, for every delivered ad: status, creative,
 *     video and picture. Ads without metadata come first. The others are read
 *     again because Meta's picture links expire.
 *  2. `/ads/{id}/media`, one ad per call, only for an ad without a picture or
 *     a video without a length. It also answers for an ad Zernio hasn't stored
 *     yet, as is usual right after connecting. Some ads never get either, so
 *     only half of the calls go by priority (see `mediaOrder`).
 *
 * What a run doesn't reach, the next sync picks up. It never throws for Zernio
 * or write errors: the Insights are saved already.
 */

export const MAX_ADS_PER_RUN = 1_000;
/** Zernio allows 60 requests a minute on a small plan, shared by every workspace. */
export const MAX_MEDIA_PER_RUN = 80;
const MEDIA_GAP_MS = 1_200;
const MEDIA_BUDGET_MS = 120_000;

type Ad = {
  id: number;
  meta_ad_id: string;
  campaign_id: number;
  ad_set_id: number;
  name: string;
  status: string | null;
  effective_status: string | null;
  creative_id: string | null;
  video_id: string | null;
  thumbnail_url: string | null;
  meta_created_at: string | null;
  video_length_sec: number | null;
};

export async function hydrateZernioAds({
  db,
  client,
  workspaceId,
  accountId,
  adAccountId,
  deliveredAdIds,
  managementUtilPct,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  random = Math.random,
}: {
  db: Db;
  client: Pick<ZernioClient, "listAds" | "adMedia">;
  workspaceId: number;
  accountId: string;
  adAccountId: string;
  deliveredAdIds: readonly string[];
  managementUtilPct: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}): Promise<HydrationResult> {
  const counts: HydrationCounts = { candidates: 0, pending: 0, hydrated: 0, skipped: 0, remaining: 0, videoLengths: 0 };
  const save = async (ads: readonly Ad[]) => {
    const syncedAt = new Date().toISOString();
    // Same keys on every row. video_length_sec is never sent, so a stored length is kept.
    await upsertAds(
      db,
      ads.map((ad) => ({
        workspace_id: workspaceId,
        campaign_id: ad.campaign_id,
        ad_set_id: ad.ad_set_id,
        meta_ad_id: ad.meta_ad_id,
        name: ad.name,
        status: ad.status,
        effective_status: ad.effective_status,
        creative_id: ad.creative_id,
        video_id: ad.video_id,
        thumbnail_url: ad.thumbnail_url,
        meta_created_at: ad.meta_created_at,
        synced_at: syncedAt,
      })),
    );
  };

  try {
    const stored = await loadAds({ db, workspaceId, metaAdIds: deliveredAdIds });
    const linked = await loadLinkedTargets({ db, workspaceId });
    const spend = await loadSpend({ db, workspaceId, adIds: stored.map((ad) => ad.id) });
    const pending = orderByPriority({ ads: stored.filter(isPending), linked, spend });
    const refresh = orderByPriority({ ads: stored.filter((ad) => !isPending(ad)), linked, spend });
    counts.candidates = new Set(deliveredAdIds).size;
    counts.pending = pending.length;
    counts.remaining = pending.length;
    logSync("hydration started", { workspaceId, adAccountId, candidates: counts.candidates, pending: counts.pending });

    const ads: Ad[] = [];
    for (const batch of chunk([...pending, ...refresh].slice(0, MAX_ADS_PER_RUN), ADS_PER_REQUEST)) {
      const answers = await client.listAds({ accountId, adAccountId, metaAdIds: batch.map((ad) => ad.meta_ad_id) });
      const fresh = new Map(answers.map((ad) => [ad.platformAdId, ad]));
      const changed: Ad[] = [];
      let completed = 0;
      for (const before of batch) {
        const answer = fresh.get(before.meta_ad_id);
        const after = answer === undefined ? before : mergeAd(before, answer);
        ads.push(after);
        if (after === before) continue;
        changed.push(after);
        if (isPending(before) && !isPending(after)) completed += 1;
      }
      if (changed.length === 0) continue;
      const before = new Map(batch.map((ad) => [ad.id, ad]));
      const swapped = changed.filter((ad) => ad.video_length_sec === null && before.get(ad.id)?.video_length_sec !== null);
      // First, so a failure in between can't leave the old length on a new video.
      if (swapped.length > 0) await clearVideoLengths({ db, workspaceId, adIds: swapped.map((ad) => ad.id) });
      await save(changed);
      // Counted once saved, so a failed write never under-reports what is left.
      counts.hydrated += changed.length;
      counts.remaining -= completed;
    }

    // A length already stored on any ad of the workspace is copied, not fetched.
    const noLength = new Set(ads.flatMap((ad) => (ad.video_id !== null && ad.video_length_sec === null ? [ad.video_id] : [])));
    const settled = new Set<string>();
    for (const [videoId, length] of await loadKnownVideoLengths({ db, workspaceId, videoIds: [...noLength] })) {
      await saveVideoLength({ db, workspaceId, videoId, length });
      settled.add(videoId);
      counts.videoLengths += 1;
    }

    const lacksLength = (ad: Ad) => ad.video_id !== null && ad.video_length_sec === null && !settled.has(ad.video_id);
    const deadline = now() + MEDIA_BUDGET_MS;
    let calls = 0;
    let failures = 0;
    const needsMedia = (ad: Ad) => ad.thumbnail_url === null || lacksLength(ad);
    for (const ad of mediaOrder({ ads: ads.filter(needsMedia), random })) {
      // An earlier ad may have brought the length of a shared video.
      if (!needsMedia(ad)) continue;
      if (calls >= MAX_MEDIA_PER_RUN || now() >= deadline) break;
      if (calls > 0) await sleep(MEDIA_GAP_MS);
      calls += 1;

      let media: ZernioAdMedia[];
      try {
        media = await client.adMedia({ accountId, metaAdId: ad.meta_ad_id });
      } catch (error) {
        // One ad Meta won't show (deleted, no longer readable) must not stop the rest.
        if (!(error instanceof ZernioError) || (error.reason !== "not_found" && error.reason !== "other")) throw error;
        counts.skipped += 1;
        if (error.reason === "not_found") continue;
        failures += 1;
        if (failures >= MAX_CONSECUTIVE_FAILURES) {
          throw new SyncUserError(`${MAX_CONSECUTIVE_FAILURES} ads in a row could not be read; last: ${error.message}`);
        }
        continue;
      }
      failures = 0;

      const main = mainMedia({ media, videoId: ad.video_id });
      if (main === null) continue;
      const picture = main.type === "video" ? main.thumbnailUrl : main.url;
      const after: Ad = {
        ...ad,
        video_id: ad.video_id ?? (main.type === "video" ? main.videoId : null),
        thumbnail_url: picture ?? ad.thumbnail_url,
      };
      if (after.video_id !== ad.video_id || after.thumbnail_url !== ad.thumbnail_url) await save([after]);
      if (after.video_id === null || main.length == null || main.videoId !== after.video_id || !lacksLength(after)) continue;
      await saveVideoLength({ db, workspaceId, videoId: after.video_id, length: main.length });
      settled.add(after.video_id);
      counts.videoLengths += 1;
    }

    logEnd({ kind: "complete", counts, workspaceId, managementUtilPct: managementUtilPct() });
    return { kind: "complete", counts };
  } catch (error) {
    const { message: reason, unexpected } = describeSyncFailure(error);
    if (unexpected) await captureServerException(error, { code: "sync_hydration_failed" });
    const kind = error instanceof MetaApiError && error.kind === "throttle" ? "paused" : "failed";
    logEnd({ kind, counts, workspaceId, managementUtilPct: managementUtilPct(), reason });
    return { kind, counts, reason };
  }
}

/**
 * One ad from the front of the priority order, then one from the rest, which
 * starts at a random place each run. Ads that Meta never answers for stay at
 * the front for good; this way they can't keep the others from being read.
 */
function mediaOrder({ ads, random }: { ads: readonly Ad[]; random: () => number }): Ad[] {
  const half = Math.ceil(Math.min(ads.length, MAX_MEDIA_PER_RUN) / 2);
  const rest = ads.slice(half);
  const start = Math.floor(random() * rest.length);
  const rotated = [...rest.slice(start), ...rest.slice(0, start)];
  const paired = ads.slice(0, half).flatMap((ad, i) => [ad, ...rotated.slice(i, i + 1)]);
  return [...paired, ...rotated.slice(half)];
}

/** The same test as `hydrateAds`: no metadata was ever saved for it. */
function isPending(ad: Ad): boolean {
  return ad.creative_id === null && ad.meta_created_at === null;
}

/** Zernio's copy over ours. A field it leaves out keeps the stored value. */
function mergeAd(stored: Ad, fresh: ZernioAd): Ad {
  const creativeId = fresh.creative?.creativeId ?? stored.creative_id;
  // A replaced creative must not keep the old one's video or picture.
  const kept = creativeId === stored.creative_id || stored.creative_id === null;
  const videoId = fresh.creative?.videoId ?? (kept ? stored.video_id : null);
  return {
    ...stored,
    name: fresh.name ?? stored.name,
    status: fresh.configuredStatus ?? stored.status,
    effective_status: fresh.platformStatus ?? stored.effective_status,
    creative_id: creativeId,
    video_id: videoId,
    thumbnail_url: fresh.creative?.imageUrl ?? fresh.creative?.thumbnailUrl ?? (kept ? stored.thumbnail_url : null),
    meta_created_at: isoTime(fresh.platformCreatedAt) ?? stored.meta_created_at,
    video_length_sec: stored.video_id !== null && videoId !== stored.video_id ? null : stored.video_length_sec,
  };
}

function isoTime(raw: string | null): string | null {
  if (raw === null) return null;
  const time = new Date(raw);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}

/** The ad's own video if it is listed, else its first video, else its first picture. */
function mainMedia({ media, videoId }: { media: readonly ZernioAdMedia[]; videoId: string | null }): ZernioAdMedia | null {
  const videos = media.filter((item) => item.type === "video");
  return videos.find((item) => videoId !== null && item.videoId === videoId) ?? videos[0] ?? media[0] ?? null;
}

async function clearVideoLengths({ db, workspaceId, adIds }: { db: Db; workspaceId: number; adIds: number[] }): Promise<void> {
  const { error } = await db.from("ads").update({ video_length_sec: null }).eq("workspace_id", workspaceId).in("id", adIds);
  if (error) failStep("ads video length reset", error);
}

async function loadAds({ db, workspaceId, metaAdIds }: { db: Db; workspaceId: number; metaAdIds: readonly string[] }): Promise<Ad[]> {
  const rows: Ad[] = [];
  for (const ids of chunk([...new Set(metaAdIds)].sort(), ID_QUERY_CHUNK)) {
    const { data, error } = await db
      .from("ads")
      .select(
        "id, meta_ad_id, campaign_id, ad_set_id, name, status, effective_status, creative_id, video_id, thumbnail_url, meta_created_at, video_length_sec",
      )
      .eq("workspace_id", workspaceId)
      .in("meta_ad_id", ids);
    if (error) failStep("ads read", error);
    rows.push(...data);
  }
  return rows;
}
