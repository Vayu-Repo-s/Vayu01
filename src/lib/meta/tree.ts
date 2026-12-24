/**
 * Ad metadata from the Graph API, fetched one object at a time: one ad's
 * creative (`GET /{ad_id}`), one video's length (`GET /{video_id}`), and an
 * optional light list of the account's ACTIVE ads (no nested creative).
 *
 * There is deliberately no bulk campaigns/ad sets/ads walk and no root
 * `ids` batch request (Meta blocked it on 2026-11-04): a large account's bulk
 * tree burns the `ads_management` budget before Insights can run. Parsing
 * here is pure so it can be tested; fetching takes a GraphClient.
 */
import { z } from "zod";
import { MetaApiError, type GraphClient } from "./graph";

/**
 * Fields of one targeted ad read: the creative, but not the parents (Insights
 * gave those). The image fields are full-size; `thumbnail_url` is Meta's 64px
 * fallback.
 */
export const AD_DETAIL_FIELDS =
  "id,name,status,effective_status,created_time," +
  "creative{id,video_id,image_url,thumbnail_url,object_story_spec{video_data{video_id,image_url},link_data{picture}}}";
/** Side of the sized creative thumbnail asked for when no full-size image came with the ad. */
export const SIZED_THUMBNAIL_PX = 480;
/** Fields of the light ACTIVE-ads list: no nested creative, so pages stay cheap. */
export const ACTIVE_AD_FIELDS = "id,name,status,effective_status,created_time,campaign_id,adset_id";

const metaId = z.string().regex(/^\d+$/);
const optionalText = z.string().nullish().transform((v) => v ?? null);
const createdTime = z
  .string()
  .nullish()
  .transform((v) => {
    if (!v) return null;
    const date = new Date(v);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  });

/** A listed ad (ACTIVE_AD_FIELDS). */
export const graphListedAdSchema = z.looseObject({
  id: metaId,
  name: z.string(),
  status: optionalText,
  effective_status: optionalText,
  created_time: createdTime,
  adset_id: metaId,
  campaign_id: metaId,
});

/** One ad read by id (AD_DETAIL_FIELDS). */
export const graphAdSchema = z.looseObject({
  id: metaId,
  name: z.string(),
  status: optionalText,
  effective_status: optionalText,
  created_time: createdTime,
  creative: z
    .looseObject({
      id: metaId.optional(),
      video_id: metaId.optional(),
      image_url: z.string().optional(),
      thumbnail_url: z.string().optional(),
      object_story_spec: z
        .looseObject({
          video_data: z.looseObject({ video_id: metaId.optional(), image_url: z.string().optional() }).optional(),
          link_data: z.looseObject({ picture: z.string().optional() }).optional(),
        })
        .optional(),
    })
    .optional(),
});

export type GraphAd = z.infer<typeof graphAdSchema>;
export type GraphListedAd = z.infer<typeof graphListedAdSchema>;

export type AdCreativeInfo = {
  creativeId: string | null;
  videoId: string | null;
  /** A full-size image that came with the ad, or null (then ask for a sized creative thumbnail). */
  thumbnailUrl: string | null;
  /** Meta's 64px `creative.thumbnail_url`, used only when nothing better is found. */
  fallbackThumbnailUrl: string | null;
};

function httpsUrl(value: string | undefined): string | null {
  return value !== undefined && /^https:\/\/\S+$/.test(value) ? value : null;
}

/**
 * The creative's video (from video_id or, for page-post creatives,
 * object_story_spec) and its best image: the video poster, then the image ad's
 * image, then the link ad's picture. Only https URLs are kept.
 */
export function creativeInfo(ad: GraphAd): AdCreativeInfo {
  const c = ad.creative;
  const spec = c?.object_story_spec;
  return {
    creativeId: c?.id ?? null,
    videoId: c?.video_id ?? spec?.video_data?.video_id ?? null,
    thumbnailUrl: httpsUrl(spec?.video_data?.image_url) ?? httpsUrl(c?.image_url) ?? httpsUrl(spec?.link_data?.picture),
    fallbackThumbnailUrl: httpsUrl(c?.thumbnail_url),
  };
}

export type ParsedList<T> = { items: T[]; invalid: number };

export function parseList<T>(schema: z.ZodType<T>, raw: readonly unknown[]): ParsedList<T> {
  const items: T[] = [];
  let invalid = 0;
  for (const entry of raw) {
    const parsed = schema.safeParse(entry);
    if (parsed.success) items.push(parsed.data);
    else invalid += 1;
  }
  return { items, invalid };
}

/** Page size of the ACTIVE-ads list (no nested creative, so 100 is safe). */
export const ACTIVE_ADS_PAGE_LIMIT = 100;
/** Most ACTIVE-ads pages read in one sync, so a huge account can't drain the budget here. */
export const ACTIVE_ADS_MAX_PAGES = 20;

/**
 * The account's ACTIVE ads, light fields only. `beforePage` runs before every
 * page after the first; return false to stop early (e.g. usage is getting
 * high). What was read so far is returned.
 */
export async function listActiveAds({
  graph,
  adAccountId,
  beforePage,
  maxPages = ACTIVE_ADS_MAX_PAGES,
}: {
  graph: GraphClient;
  adAccountId: string;
  beforePage: () => boolean;
  maxPages?: number;
}): Promise<ParsedList<GraphListedAd>> {
  const raw: unknown[] = [];
  let pages = 0;
  for await (const page of graph.paginate(`${adAccountId}/ads`, {
    fields: ACTIVE_AD_FIELDS,
    effective_status: JSON.stringify(["ACTIVE"]),
    limit: ACTIVE_ADS_PAGE_LIMIT,
  })) {
    raw.push(...page);
    pages += 1;
    if (pages >= maxPages || !beforePage()) break;
  }
  return parseList(graphListedAdSchema, raw);
}

/** Errors that must stop all metadata work: the budget is gone or the token is dead. */
export function isStopError(error: unknown): boolean {
  return error instanceof MetaApiError && (error.kind === "throttle" || error.kind === "auth");
}

export type AdDetailResult = { kind: "ok"; ad: GraphAd } | { kind: "skipped"; reason: string };

/**
 * One ad's creative, by a targeted `GET /{ad_id}`. A deleted ad, a missing
 * permission or a malformed answer is `skipped`; throttling and a dead token
 * throw so the caller stops.
 */
export async function fetchAdDetails({ graph, adId }: { graph: GraphClient; adId: string }): Promise<AdDetailResult> {
  let raw: unknown;
  try {
    raw = await graph.get(adId, { fields: AD_DETAIL_FIELDS });
  } catch (error) {
    if (isStopError(error)) throw error;
    return { kind: "skipped", reason: error instanceof MetaApiError ? error.message : "The ad could not be read." };
  }
  const parsed = graphAdSchema.safeParse(raw);
  if (!parsed.success || parsed.data.id !== adId) return { kind: "skipped", reason: "Malformed ad response." };
  return { kind: "ok", ad: parsed.data };
}

const videoLengthSchema = z.looseObject({ id: metaId.optional(), length: z.coerce.number().nonnegative().optional() });

/**
 * One video's length in seconds (2 decimals), by a targeted
 * `GET /{video_id}?fields=length`. Null when the token can't read the video
 * or Meta has no length; throttling and a dead token throw.
 */
export async function fetchVideoLength({ graph, videoId }: { graph: GraphClient; videoId: string }): Promise<number | null> {
  let raw: unknown;
  try {
    raw = await graph.get(videoId, { fields: "length" });
  } catch (error) {
    if (isStopError(error)) throw error;
    return null;
  }
  const parsed = videoLengthSchema.safeParse(raw);
  if (!parsed.success || parsed.data.length === undefined) return null;
  return Math.round(parsed.data.length * 100) / 100;
}

const sizedThumbnailSchema = z.looseObject({ thumbnail_url: z.string().optional() });

/**
 * A creative's thumbnail at SIZED_THUMBNAIL_PX, by a targeted
 * `GET /{creative_id}?fields=thumbnail_url&thumbnail_width=480&thumbnail_height=480`.
 * Null when Meta has none, refuses, or answers with a non-https URL;
 * throttling and a dead token throw.
 */
export async function fetchSizedThumbnail({
  graph,
  creativeId,
}: {
  graph: GraphClient;
  creativeId: string;
}): Promise<string | null> {
  let raw: unknown;
  try {
    raw = await graph.get(creativeId, {
      fields: "thumbnail_url",
      thumbnail_width: SIZED_THUMBNAIL_PX,
      thumbnail_height: SIZED_THUMBNAIL_PX,
    });
  } catch (error) {
    if (isStopError(error)) throw error;
    return null;
  }
  const parsed = sizedThumbnailSchema.safeParse(raw);
  return parsed.success ? httpsUrl(parsed.data.thumbnail_url) : null;
}
