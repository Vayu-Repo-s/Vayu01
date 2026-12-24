import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGraphClient, MetaApiError } from "./graph";
import {
  ACTIVE_AD_FIELDS,
  ACTIVE_ADS_PAGE_LIMIT,
  AD_DETAIL_FIELDS,
  creativeInfo,
  fetchAdDetails,
  fetchSizedThumbnail,
  fetchVideoLength,
  type GraphAd,
  listActiveAds,
} from "./tree";

function graphFor(respond: (url: URL) => Response) {
  const urls: URL[] = [];
  const graph = createGraphClient({
    accessToken: "token",
    version: "v27.0",
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      urls.push(url);
      return respond(url);
    },
  });
  return { graph, urls };
}

const metaError = (code: number, status = 400) =>
  Response.json({ error: { message: `error ${code}`, code } }, { status });

describe("fetchVideoLength", () => {
  it("reads one video by id with fields=length (never the root ?ids= batch)", async () => {
    const { graph, urls } = graphFor(() => Response.json({ id: "555", length: 12.345 }));
    await expect(fetchVideoLength({ graph, videoId: "555" })).resolves.toBe(12.35);
    expect(urls).toHaveLength(1);
    expect(urls[0]?.pathname).toBe("/v27.0/555");
    expect(urls[0]?.searchParams.get("fields")).toBe("length");
    expect(urls[0]?.searchParams.has("ids")).toBe(false);
  });

  it("returns null for an unreadable video, a missing length or a malformed answer", async () => {
    for (const response of [metaError(100), metaError(10, 403), Response.json({ id: "555" }), Response.json({ length: "x" })]) {
      const { graph } = graphFor(() => response);
      await expect(fetchVideoLength({ graph, videoId: "555" })).resolves.toBeNull();
    }
  });

  it("throws throttle and auth errors so the caller stops", async () => {
    for (const code of [17, 80004, 190]) {
      const { graph } = graphFor(() => metaError(code));
      await expect(fetchVideoLength({ graph, videoId: "555" })).rejects.toBeInstanceOf(MetaApiError);
    }
  });
});

describe("fetchAdDetails", () => {
  it("reads one ad by id with its creative, and finds the video in object_story_spec", async () => {
    const { graph, urls } = graphFor(() =>
      Response.json({
        id: "9",
        name: "Ad 9",
        status: "ACTIVE",
        effective_status: "ACTIVE",
        created_time: "2026-12-01T10:00:00+0000",
        creative: { id: "77", thumbnail_url: "https://cdn.example/t.jpg", object_story_spec: { video_data: { video_id: "555" } } },
      }),
    );
    const result = await fetchAdDetails({ graph, adId: "9" });
    expect(urls[0]?.pathname).toBe("/v27.0/9");
    expect(urls[0]?.searchParams.get("fields")).toBe(AD_DETAIL_FIELDS);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.ad.created_time).toBe("2026-12-01T10:00:00.000Z");
    expect(creativeInfo(result.ad)).toEqual({
      creativeId: "77",
      videoId: "555",
      thumbnailUrl: null,
      fallbackThumbnailUrl: "https://cdn.example/t.jpg",
    });
  });

  it("asks for the full-size image fields with the creative", () => {
    for (const field of ["image_url", "thumbnail_url", "video_data{video_id,image_url}", "link_data{picture}"]) {
      expect(AD_DETAIL_FIELDS).toContain(field);
    }
  });

  it("drops a non-https thumbnail", () => {
    expect(creativeInfo({ id: "9", name: "x", status: null, effective_status: null, created_time: null, creative: { thumbnail_url: "http://x" } })).toMatchObject({
      thumbnailUrl: null,
      fallbackThumbnailUrl: null,
    });
  });
});

describe("creativeInfo image priority", () => {
  const adWith = (creative: GraphAd["creative"]): GraphAd => ({
    id: "9",
    name: "x",
    status: null,
    effective_status: null,
    created_time: null,
    creative,
  });
  const video = "https://cdn.example/video-poster.jpg";
  const image = "https://cdn.example/image.jpg";
  const picture = "https://cdn.example/link-picture.jpg";
  const small = "https://cdn.example/64.jpg";

  it("prefers the video poster, then the image ad's image, then the link picture; the 64px thumbnail is only the fallback", () => {
    const all = {
      id: "77",
      image_url: image,
      thumbnail_url: small,
      object_story_spec: { video_data: { image_url: video }, link_data: { picture } },
    };
    expect(creativeInfo(adWith(all))).toMatchObject({ thumbnailUrl: video, fallbackThumbnailUrl: small });
    expect(creativeInfo(adWith({ ...all, object_story_spec: { link_data: { picture } } })).thumbnailUrl).toBe(image);
    expect(creativeInfo(adWith({ id: "77", thumbnail_url: small, object_story_spec: { link_data: { picture } } })).thumbnailUrl).toBe(picture);
    expect(creativeInfo(adWith({ id: "77", thumbnail_url: small }))).toMatchObject({ thumbnailUrl: null, fallbackThumbnailUrl: small });
  });

  it("skips a non-https candidate and takes the next one", () => {
    const info = creativeInfo(
      adWith({ id: "77", image_url: image, object_story_spec: { video_data: { image_url: "http://cdn.example/v.jpg" } } }),
    );
    expect(info.thumbnailUrl).toBe(image);
    expect(creativeInfo(adWith(undefined))).toEqual({ creativeId: null, videoId: null, thumbnailUrl: null, fallbackThumbnailUrl: null });
  });
});

describe("fetchSizedThumbnail", () => {
  it("asks the creative for a 480x480 thumbnail_url", async () => {
    const { graph, urls } = graphFor(() => Response.json({ id: "77", thumbnail_url: "https://cdn.example/480.jpg" }));
    await expect(fetchSizedThumbnail({ graph, creativeId: "77" })).resolves.toBe("https://cdn.example/480.jpg");
    expect(urls).toHaveLength(1);
    expect(urls[0]?.pathname).toBe("/v27.0/77");
    expect(urls[0]?.searchParams.get("fields")).toBe("thumbnail_url");
    expect(urls[0]?.searchParams.get("thumbnail_width")).toBe("480");
    expect(urls[0]?.searchParams.get("thumbnail_height")).toBe("480");
  });

  it("returns null for a missing, non-https or refused thumbnail", async () => {
    for (const response of [Response.json({ id: "77" }), Response.json({ thumbnail_url: "http://x" }), metaError(100), metaError(10, 403)]) {
      const { graph } = graphFor(() => response);
      await expect(fetchSizedThumbnail({ graph, creativeId: "77" })).resolves.toBeNull();
    }
  });

  it("throws throttle and auth errors", async () => {
    for (const code of [17, 190]) {
      const { graph } = graphFor(() => metaError(code));
      await expect(fetchSizedThumbnail({ graph, creativeId: "77" })).rejects.toBeInstanceOf(MetaApiError);
    }
  });

});

describe("fetchAdDetails errors", () => {
  it("skips a deleted, forbidden, malformed or mismatched ad", async () => {
    for (const response of [metaError(100), metaError(10, 403), Response.json({ name: "no id" }), Response.json({ id: "8", name: "other" })]) {
      const { graph } = graphFor(() => response);
      await expect(fetchAdDetails({ graph, adId: "9" })).resolves.toMatchObject({ kind: "skipped" });
    }
  });

  it("throws throttle and auth errors", async () => {
    for (const code of [4, 613, 190]) {
      const { graph } = graphFor(() => metaError(code));
      await expect(fetchAdDetails({ graph, adId: "9" })).rejects.toBeInstanceOf(MetaApiError);
    }
  });
});

describe("listActiveAds", () => {
  const page = (ids: string[], next: boolean) =>
    Response.json({
      data: ids.map((id) => ({ id, name: `Ad ${id}`, adset_id: "2", campaign_id: "1", effective_status: "ACTIVE" })),
      paging: next ? { next: "https://graph.facebook.com/v27.0/act_1/ads?after=x" } : {},
    });

  it("asks for ACTIVE ads with light fields (no nested creative), 100 a page", async () => {
    const { graph, urls } = graphFor(() => page(["9", "10"], false));
    const listed = await listActiveAds({ graph, adAccountId: "act_1", beforePage: () => true });
    expect(listed.items.map((a) => a.id)).toEqual(["9", "10"]);
    expect(urls[0]?.pathname).toBe("/v27.0/act_1/ads");
    expect(urls[0]?.searchParams.get("fields")).toBe(ACTIVE_AD_FIELDS);
    expect(ACTIVE_AD_FIELDS).not.toContain("creative");
    expect(urls[0]?.searchParams.get("effective_status")).toBe('["ACTIVE"]');
    expect(urls[0]?.searchParams.get("limit")).toBe(String(ACTIVE_ADS_PAGE_LIMIT));
  });

  it("stops when beforePage says so or at maxPages, keeping what was read", async () => {
    const stopped = graphFor(() => page(["9"], true));
    const one = await listActiveAds({ graph: stopped.graph, adAccountId: "act_1", beforePage: () => false });
    expect(one.items).toHaveLength(1);
    expect(stopped.urls).toHaveLength(1);

    const capped = graphFor(() => page(["9"], true));
    const two = await listActiveAds({ graph: capped.graph, adAccountId: "act_1", beforePage: () => true, maxPages: 2 });
    expect(two.items).toHaveLength(2);
    expect(capped.urls).toHaveLength(2);
  });
});

describe("no root ?ids= batch requests", () => {
  it("no source file in src/lib/meta builds an `ids` query parameter", () => {
    const dir = join(process.cwd(), "src/lib/meta");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
      const source = readFileSync(join(dir, file), "utf8");
      expect(source, file).not.toMatch(/\bids\s*:/);
      expect(source, file).not.toMatch(/[?&]ids=/);
      expect(source, file).not.toMatch(/graph\.(get|paginate)\(\s*""/);
    }
  });
});
