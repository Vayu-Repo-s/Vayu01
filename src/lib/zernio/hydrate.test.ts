import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { MAX_CONSECUTIVE_FAILURES } from "@/lib/meta/hydrate";
import { asDb, createFakeSupabase, fail, ok, type FakeCall, type FakeResult } from "@/test/fake-supabase";
import { ZernioError, type ZernioAd, type ZernioAdMedia, type ZernioReason } from "./client";
import { hydrateZernioAds, MAX_ADS_PER_RUN, MAX_MEDIA_PER_RUN } from "./hydrate";

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

type Row = {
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

/** A row as the Insights step leaves it. */
const bare = (id: number): Row => ({
  id,
  meta_ad_id: String(1_000 + id),
  campaign_id: 1,
  ad_set_id: 2,
  name: `Ad ${id}`,
  status: null,
  effective_status: null,
  creative_id: null,
  video_id: null,
  thumbnail_url: null,
  meta_created_at: null,
  video_length_sec: null,
});
/** A row an earlier sync completed. */
const complete = (id: number, over: Partial<Row> = {}): Row => ({
  ...bare(id),
  status: "ACTIVE",
  effective_status: "ACTIVE",
  creative_id: "c1",
  video_id: "v1",
  thumbnail_url: "https://cdn.example/old.jpg",
  meta_created_at: "2026-12-01T00:00:00.000Z",
  video_length_sec: 20,
  ...over,
});

const answer = (row: Row, creative: Partial<NonNullable<ZernioAd["creative"]>> | null = {}, over: Partial<ZernioAd> = {}): ZernioAd => ({
  platformAdId: row.meta_ad_id,
  platformAdAccountId: "act_123",
  name: `Fresh ${row.id}`,
  configuredStatus: "ACTIVE",
  platformStatus: "PAUSED",
  platformCreatedAt: "2026-12-02T00:00:00+0000",
  creative: creative === null ? null : { creativeId: "c1", videoId: "v1", thumbnailUrl: "https://cdn.example/t.jpg", imageUrl: null, ...creative },
  ...over,
});
const video = (over: Partial<ZernioAdMedia> = {}): ZernioAdMedia => ({
  type: "video",
  url: "https://cdn.example/v.mp4",
  thumbnailUrl: "https://cdn.example/media.jpg",
  videoId: "v1",
  length: 31.5,
  ...over,
});

type Setup = {
  rows: Row[];
  ads?: ZernioAd[];
  media?: (metaAdId: string) => ZernioAdMedia[];
  known?: Record<string, number>;
  spend?: { ad_id: number; spend: number }[];
  db?: (call: FakeCall) => FakeResult | undefined;
  listAds?: () => Promise<ZernioAd[]>;
  now?: () => number;
  random?: () => number;
};

async function run({ rows, ads = [], media = () => [], known = {}, spend = [], db, listAds, now, random }: Setup) {
  const inValues = (call: FakeCall) => {
    const values = call.filters.find((f) => f.method === "in")?.args[1];
    return Array.isArray(values) ? values : [];
  };
  const fake = createFakeSupabase({
    respond: (call) => {
      const custom = db?.(call);
      if (custom) return custom;
      if (call.table === "ads" && call.op === "select") {
        const wanted = inValues(call);
        if (call.columns === "video_id, video_length_sec") {
          return ok(Object.entries(known).flatMap(([id, length]) => (wanted.includes(id) ? [{ video_id: id, video_length_sec: length }] : [])));
        }
        return ok(rows.filter((r) => wanted.includes(r.meta_ad_id)));
      }
      if (call.table === "ad_daily_metrics") return ok(spend);
      return ok([]);
    },
  });
  const client = {
    listAds: vi.fn(async ({ metaAdIds }: { accountId: string; adAccountId: string; metaAdIds: readonly string[] }) =>
      listAds ? await listAds() : ads.filter((ad) => metaAdIds.includes(ad.platformAdId)),
    ),
    adMedia: vi.fn(async ({ metaAdId }: { accountId: string; metaAdId: string }) => media(metaAdId)),
  };
  const sleep = vi.fn(async () => undefined);
  const result = await hydrateZernioAds({
    db: asDb(fake),
    client,
    workspaceId: 10,
    accountId: "login10",
    adAccountId: "act_123",
    deliveredAdIds: rows.map((r) => r.meta_ad_id),
    managementUtilPct: () => 0,
    sleep,
    now,
    random,
  });
  const writes = fake.calls.filter((c) => c.table === "ads" && (c.op === "upsert" || c.op === "update"));
  const saved = writes.filter((c) => c.op === "upsert").flatMap((c) => (Array.isArray(c.payload) ? c.payload : []));
  const lengths = writes.filter((c) => c.op === "update");
  return { result, client, sleep, fake, writes, saved, lengths };
}
const refuse = (reason: ZernioReason) => (): never => {
  throw new ZernioError({ reason, httpStatus: null });
};

describe("hydrateZernioAds", () => {
  it("saves the metadata of new ads and the length of their video", async () => {
    const { result, client, saved, lengths, fake } = await run({ rows: [bare(1)], ads: [answer(bare(1))], media: () => [video()] });
    expect(result).toEqual({ kind: "complete", counts: { candidates: 1, pending: 1, hydrated: 1, skipped: 0, remaining: 0, videoLengths: 1 } });
    expect(client.listAds).toHaveBeenCalledWith({ accountId: "login10", adAccountId: "act_123", metaAdIds: ["1001"] });
    expect(saved[0]).toMatchObject({
      workspace_id: 10,
      meta_ad_id: "1001",
      name: "Fresh 1",
      status: "ACTIVE",
      effective_status: "PAUSED",
      creative_id: "c1",
      video_id: "v1",
      thumbnail_url: "https://cdn.example/t.jpg",
      meta_created_at: "2026-12-02T00:00:00.000Z",
    });
    expect(saved[0]).not.toHaveProperty("video_length_sec");
    expect(lengths.map((c) => c.payload)).toEqual([{ video_length_sec: 31.5 }]);
    // Every read and write stays in the workspace.
    for (const call of fake.calls.filter((c) => c.op === "select" || c.op === "update")) {
      expect(call.filters).toContainEqual({ method: "eq", args: ["workspace_id", 10] });
    }
  });

  it("keeps an ad Zernio hasn't stored yet for the next sync, and still gets its picture and length", async () => {
    const { result, saved, lengths } = await run({ rows: [bare(1)], media: () => [video()] });
    expect(result.counts).toMatchObject({ pending: 1, hydrated: 0, remaining: 1, videoLengths: 1 });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ video_id: "v1", thumbnail_url: "https://cdn.example/media.jpg", creative_id: null });
    expect(lengths).toHaveLength(1);
  });

  it("uses the image of a picture ad and asks for no length", async () => {
    const { saved, lengths } = await run({
      rows: [bare(1)],
      ads: [answer(bare(1), { videoId: null, thumbnailUrl: null })],
      media: () => [{ type: "image", url: "https://cdn.example/full.jpg", thumbnailUrl: null, videoId: null, length: null }],
    });
    expect(saved.at(-1)).toMatchObject({ video_id: null, thumbnail_url: "https://cdn.example/full.jpg" });
    expect(lengths).toEqual([]);
  });

  it("refreshes the picture link of a complete ad without a media call", async () => {
    const { result, client, saved, lengths } = await run({ rows: [complete(1)], ads: [answer(complete(1), { imageUrl: "https://cdn.example/hd.jpg" })] });
    expect(result.counts).toMatchObject({ pending: 0, hydrated: 1, remaining: 0 });
    expect(saved[0]).toMatchObject({ thumbnail_url: "https://cdn.example/hd.jpg", video_id: "v1" });
    expect(client.adMedia).not.toHaveBeenCalled();
    expect(lengths).toEqual([]);
  });

  it("keeps stored values Zernio leaves out", async () => {
    const { saved } = await run({
      rows: [complete(1)],
      ads: [answer(complete(1), null, { name: null, configuredStatus: null, platformStatus: null, platformCreatedAt: "not a date" })],
    });
    expect(saved[0]).toMatchObject({
      name: "Ad 1",
      status: "ACTIVE",
      effective_status: "ACTIVE",
      creative_id: "c1",
      video_id: "v1",
      thumbnail_url: "https://cdn.example/old.jpg",
      meta_created_at: "2026-12-01T00:00:00.000Z",
    });
  });

  it("clears the old video's length before saving a replaced creative", async () => {
    const { writes, saved } = await run({
      rows: [complete(1)],
      ads: [answer(complete(1), { creativeId: "c2", videoId: "v2", thumbnailUrl: null })],
      media: () => [video({ videoId: "v2", length: 8 })],
    });
    expect(writes[0]).toMatchObject({ op: "update", payload: { video_length_sec: null } });
    expect(writes[0]?.filters).toContainEqual({ method: "in", args: ["id", [1]] });
    expect(saved[0]).toMatchObject({ creative_id: "c2", video_id: "v2", thumbnail_url: null });
    expect(saved[1]).toMatchObject({ thumbnail_url: "https://cdn.example/media.jpg" });
    expect(writes.at(-1)?.payload).toEqual({ video_length_sec: 8 });
  });

  it("never stores another video's length", async () => {
    const { lengths } = await run({ rows: [bare(1)], ads: [answer(bare(1))], media: () => [video({ videoId: "other" })] });
    expect(lengths).toEqual([]);
  });

  it("copies a length the workspace already has, and reads a shared video once", async () => {
    const copied = await run({ rows: [bare(1)], ads: [answer(bare(1))], known: { v1: 12 } });
    expect(copied.client.adMedia).not.toHaveBeenCalled();
    expect(copied.lengths.map((c) => c.payload)).toEqual([{ video_length_sec: 12 }]);

    const rows = [bare(1), bare(2)];
    const shared = await run({ rows, ads: rows.map((r) => answer(r)), media: () => [video()] });
    expect(shared.client.adMedia).toHaveBeenCalledTimes(1);
  });

  it("reads ads without metadata first, by spend, in batches of 100", async () => {
    const rows = [complete(500), ...Array.from({ length: 100 }, (_, i) => bare(i + 1))];
    const { client } = await run({ rows, spend: [{ ad_id: 40, spend: 900 }], media: refuse("not_found") });
    const batches = client.listAds.mock.calls.map(([args]) => args.metaAdIds);
    expect(batches.map((b) => b.length)).toEqual([100, 1]);
    expect(batches[0]?.[0]).toBe("1040");
    expect(batches[1]).toEqual(["1500"]);
  });

  it("stops at the ad limit and reports the rest as remaining", async () => {
    const rows = Array.from({ length: MAX_ADS_PER_RUN + 5 }, (_, i) => bare(i + 1));
    const { result, client } = await run({ rows, ads: rows.map((r) => answer(r, { videoId: null })) });
    expect(client.listAds).toHaveBeenCalledTimes(MAX_ADS_PER_RUN / 100);
    expect(result.counts).toMatchObject({ hydrated: MAX_ADS_PER_RUN, remaining: 5 });
  });

  it("paces media reads and stops at their limit", async () => {
    const rows = Array.from({ length: MAX_MEDIA_PER_RUN + 5 }, (_, i) => bare(i + 1));
    const { client, sleep, result } = await run({ rows, media: () => [] });
    expect(result.kind).toBe("complete");
    expect(client.adMedia).toHaveBeenCalledTimes(MAX_MEDIA_PER_RUN);
    expect(sleep).toHaveBeenCalledTimes(MAX_MEDIA_PER_RUN - 1);
  });

  it("reaches every ad over a few runs, even when the first ones never get a picture", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => bare(i + 1));
    const read = async (random: number) => {
      const { client } = await run({ rows, media: () => [], random: () => random });
      return client.adMedia.mock.calls.map(([{ metaAdId }]) => metaAdId);
    };
    const first = await read(0);
    // Half by priority, half from the rest, in turn, so running out of time cuts both.
    expect(first.slice(0, 4)).toEqual(["1001", "1041", "1002", "1042"]);
    expect(new Set(first).size).toBe(MAX_MEDIA_PER_RUN);
    const seen = new Set([...first, ...(await read(0.25)), ...(await read(0.5)), ...(await read(0.75)), ...(await read(0.999))]);
    expect(seen.size).toBe(rows.length);
  });

  it("stops media reads when their time is up", async () => {
    let clock = 0;
    const rows = Array.from({ length: 10 }, (_, i) => bare(i + 1));
    const { client, result } = await run({ rows, now: () => (clock += 50_000) });
    expect(result.kind).toBe("complete");
    expect(client.adMedia.mock.calls.length).toBeLessThan(4);
  });

  it("skips ads Meta no longer shows without ending the run", async () => {
    const rows = Array.from({ length: MAX_CONSECUTIVE_FAILURES + 2 }, (_, i) => bare(i + 1));
    const { result, client } = await run({ rows, media: refuse("not_found") });
    expect(result).toMatchObject({ kind: "complete", counts: { skipped: rows.length } });
    expect(client.adMedia).toHaveBeenCalledTimes(rows.length);
  });

  it("ends as failed after several failures in a row", async () => {
    const rows = Array.from({ length: MAX_CONSECUTIVE_FAILURES + 5 }, (_, i) => bare(i + 1));
    const { result, client } = await run({ rows, media: refuse("other") });
    expect(result.kind).toBe("failed");
    expect(client.adMedia).toHaveBeenCalledTimes(MAX_CONSECUTIVE_FAILURES);
  });

  it("pauses on a throttle and keeps what it saved", async () => {
    const { result, saved } = await run({ rows: [bare(1)], ads: [answer(bare(1))], media: refuse("throttled") });
    expect(result).toMatchObject({ kind: "paused", counts: { hydrated: 1, remaining: 0 } });
    expect(saved).toHaveLength(1);
  });

  it("reports a lost login or a failed write without throwing or quoting the database", async () => {
    await expect(run({ rows: [bare(1)], listAds: refuse("reconnect") })).resolves.toMatchObject({ result: { kind: "failed", counts: { remaining: 1 } } });
    const { result } = await run({
      rows: [bare(1)],
      ads: [answer(bare(1))],
      db: (call) => (call.op === "upsert" ? fail("secret column detail") : undefined),
    });
    expect(result).toMatchObject({ kind: "failed", counts: { hydrated: 0, remaining: 1 } });
    expect(JSON.stringify(result)).not.toContain("secret column detail");
  });
});
