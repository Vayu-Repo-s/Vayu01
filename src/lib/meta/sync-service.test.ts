import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asDb, createFakeSupabase, fail, ok, type FakeCall, type FakeResult } from "@/test/fake-supabase";
import type { ClassifyResult } from "@/lib/classify/ad-sets";
import { BookkeepingError } from "./bookkeeping";
import { addDays } from "./dates";
import { HYDRATION_LATEST_START_MS, INSIGHTS_BUDGET_MS, runMetaSync } from "./sync-service";

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => {
    throw new Error("tests must inject a db");
  },
}));

// `[meta-sync]` progress lines: silenced here, asserted in their own test.
beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const CONNECTION = {
  id: 1,
  workspace_id: 10,
  ad_account_id: "act_123",
  currency: "INR",
  timezone_name: "Asia/Kolkata",
  provider: "meta_token",
};

/** Meta: account info, then one empty Insights page. */
const fetchImpl: typeof fetch = async (input) => {
  const url = new URL(String(input));
  const body = url.pathname.endsWith("/insights")
    ? { data: [] }
    : { currency: "INR", timezone_name: "Asia/Kolkata" };
  return new Response(JSON.stringify(body), { status: 200 });
};

/** A healthy database; `override` replaces the answer for one kind of call. */
function database(override?: (call: FakeCall) => FakeResult | undefined) {
  return createFakeSupabase({
    respond: (call) => {
      const custom = override?.(call);
      if (custom) return custom;
      if (call.op === "rpc") return ok("meta-token");
      if (call.table === "meta_connections" && call.op === "select") return ok(CONNECTION);
      if (call.table === "workspace_settings") {
        return ok({ purchase_action_type: "omni_purchase", attribution_settling_days: 7, meta_sync_days: 7 });
      }
      if (call.table === "sync_runs" && call.op === "insert") return ok({ id: 77 });
      if (call.op === "update") return ok([{ id: 1 }]);
      return ok([]);
    },
  });
}

const request = { connectionId: 1, includeTree: false, insights: "hot" } as const;

describe("runMetaSync bookkeeping", () => {
  it("succeeds and broadcasts only ids, time and source (no financial fields)", async () => {
    const fake = database();
    const outcome = await runMetaSync(request, { db: asDb(fake), fetchImpl });
    expect(outcome).toEqual({ kind: "ok", rowsUpserted: 0, skippedRows: 0, remainingDays: 0, hydration: { kind: "not_requested" } });

    expect(fake.broadcasts).toHaveLength(1);
    const [message] = fake.broadcasts;
    expect(message?.topic).toBe("workspace:10");
    expect(message?.event).toBe("metrics_updated");
    expect(Object.keys(message?.payload ?? {}).sort()).toEqual(["connection_id", "source", "synced_at"]);
    expect(message?.payload).toMatchObject({ connection_id: 1, source: "sync" });
    const serialized = JSON.stringify(message?.payload);
    for (const field of ["spend", "roas", "purchase", "revenue", "cpm", "cpc", "value"]) {
      expect(serialized).not.toContain(field);
    }
  });

  it("classifies ad sets after a successful sync, best-effort: a failure or throw never fails the sync", async () => {
    const calls: number[] = [];
    const ran = await runMetaSync(request, {
      db: asDb(database()),
      fetchImpl,
      classifyAdSets: async ({ workspaceId }) => {
        calls.push(workspaceId);
        return { kind: "ok", counts: { classified: 1, auto_linked: 1, review: 0, unmatched: 0, errors: 0, skipped: 0, remaining: 0 } };
      },
    });
    expect(ran.kind).toBe("ok");
    expect(calls).toEqual([10]);

    const failed = await runMetaSync(request, {
      db: asDb(database()),
      fetchImpl,
      classifyAdSets: async () => ({ kind: "failed", message: "Could not load ad sets for classification." }),
    });
    expect(failed.kind).toBe("ok");

    const fake = database();
    const thrown = await runMetaSync(request, {
      db: asDb(fake),
      fetchImpl,
      classifyAdSets: async () => {
        throw new Error("typesafe exploded");
      },
    });
    expect(thrown.kind).toBe("ok");
    const final = fake.calls.filter((c) => c.table === "meta_connections" && c.op === "update").at(-1);
    expect(final?.payload).toMatchObject({ status: "ok" });
    expect(console.warn).toHaveBeenCalledWith("[meta-sync] classification failed", expect.objectContaining({ error: "typesafe exploded" }));
  });

  it("does not classify when the sync fails", async () => {
    const metaDown: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: "Invalid OAuth access token.", code: 190 } }), { status: 400 });
    const classifyAdSets = vi.fn();
    await runMetaSync(request, { db: asDb(database()), fetchImpl: metaDown, classifyAdSets });
    expect(classifyAdSets).not.toHaveBeenCalled();
  });

  it("propagates a failed sync_runs finish instead of reporting success", async () => {
    const fake = database((call) =>
      call.table === "sync_runs" && call.op === "update" ? fail("permission denied") : undefined,
    );
    await expect(runMetaSync(request, { db: asDb(fake), fetchImpl })).rejects.toThrow(BookkeepingError);
    // It still tried to leave the connection out of `syncing`.
    const reset = fake.calls.find((c) => c.table === "meta_connections" && c.op === "update");
    expect(reset?.payload).toMatchObject({ status: "error" });
    expect(fake.broadcasts).toHaveLength(0);
  });

  it("propagates a final connection update that matched no row", async () => {
    const fake = database((call) => (call.table === "meta_connections" && call.op === "update" ? ok([]) : undefined));
    await expect(runMetaSync(request, { db: asDb(fake), fetchImpl })).rejects.toThrow(/not found to update/);
    expect(fake.broadcasts).toHaveLength(0);
  });

  it("propagates when failure bookkeeping itself cannot be written", async () => {
    const metaDown: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: "Invalid OAuth access token.", code: 190 } }), { status: 400 });
    const fake = database((call) => (call.table === "meta_connections" && call.op === "update" ? fail("db down") : undefined));
    await expect(runMetaSync(request, { db: asDb(fake), fetchImpl: metaDown })).rejects.toThrow(BookkeepingError);
  });

  it("records an auth failure and returns failed when bookkeeping works", async () => {
    const metaDown: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: "Invalid OAuth access token.", code: 190 } }), { status: 400 });
    const fake = database();
    const outcome = await runMetaSync(request, { db: asDb(fake), fetchImpl: metaDown });
    expect(outcome.kind).toBe("failed");
    const update = fake.calls.find((c) => c.table === "meta_connections" && c.op === "update");
    expect(update?.payload).toMatchObject({ status: "error" });
  });
});

/* ---------- Insights first, then targeted hydration ---------- */

const insightsRow = (adId: string) => ({
  campaign_id: "111",
  campaign_name: "Spring",
  adset_id: "222",
  adset_name: "Broad",
  ad_id: adId,
  ad_name: `Ad ${adId}`,
  date_start: "2026-12-20",
  date_stop: "2026-12-20",
  spend: "10",
  impressions: "1000",
});

const bucHeader = (buckets: { type: string; pct: number; regain?: number }[]) => ({
  "X-Business-Use-Case-Usage": JSON.stringify({
    act_123: buckets.map((b) => ({
      type: b.type,
      call_count: 1,
      total_cputime: b.pct,
      total_time: 1,
      estimated_time_to_regain_access: b.regain ?? 0,
    })),
  }),
});

type World = {
  /** Ads Insights delivered. */
  delivered: string[];
  /** ACTIVE ads the light list returns (ad set 222 is known). */
  active: string[];
  /** Ads whose metadata is already stored. */
  hydrated: string[];
  /** Videos with a stored length. */
  videosWithLength: string[];
  /** Extra response headers per Meta path suffix. */
  headers?: (path: string, callNumber: number) => Record<string, string>;
  /** Tree runs the DB returns for the hydration wait check. */
  lastTreeRun?: unknown[];
  /** Ad reads carry no full-size image (default: they carry one). */
  noHdImage?: boolean;
  /** Creative id per ad (default `9<ad id>`). */
  creativeOf?: (adId: string) => string;
  /** Active editor_ad_links rows. */
  links?: unknown[];
  /** ad_daily_metrics `{ ad_id, spend }` rows. */
  spend?: unknown[];
  /** Video lengths already stored on some other ad of the workspace. */
  knownLengths?: Record<string, number>;
};

/** Meta and the database for one sync, with one ordered log of both. */
function world(w: World) {
  const log: string[] = [];
  const metaCalls: URL[] = [];
  const stored = new Map<string, string | null>(); // meta_ad_id -> video_id
  for (const id of w.hydrated) stored.set(id, "556");
  let runId = 76;
  let call = 0;
  let insightsCalls = 0;

  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    metaCalls.push(url);
    call += 1;
    const path = url.pathname.replace(/^\/v[\d.]+\//, "");
    log.push(`meta:${path}`);
    const headers = w.headers?.(path, call) ?? {};
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers });
    if (path === "act_123") return json({ currency: "INR", timezone_name: "Asia/Kolkata" });
    // Insights come one day per call, newest first; only the newest day delivered.
    if (path === "act_123/insights") {
      insightsCalls += 1;
      return json({ data: insightsCalls === 1 ? w.delivered.map(insightsRow) : [] });
    }
    if (path === "act_123/ads") {
      return json({
        data: w.active.map((id) => ({
          id,
          name: `Ad ${id}`,
          adset_id: "222",
          campaign_id: "111",
          effective_status: "ACTIVE",
        })),
      });
    }
    if (path === "555" || path === "556") return json({ id: path, length: 12.345 });
    if (path.startsWith("9")) return json({ id: path, thumbnail_url: `https://cdn.example/480-${path}.jpg` });
    return json({
      id: path,
      name: `Ad ${path}`,
      status: "ACTIVE",
      effective_status: "ACTIVE",
      created_time: "2026-12-01T00:00:00+0000",
      creative: {
        id: w.creativeOf?.(path) ?? `9${path}`,
        video_id: "555",
        thumbnail_url: "https://cdn.example/t.jpg",
        ...(w.noHdImage !== true && {
          object_story_spec: { video_data: { video_id: "555", image_url: "https://cdn.example/hd.jpg" } },
        }),
      },
    });
  };

  const inFilter = (c: FakeCall): string[] => {
    const f = c.filters.find((x) => x.method === "in");
    const values = f?.args[1];
    return Array.isArray(values) ? values.map(String) : [];
  };

  const respond = (c: FakeCall): FakeResult => {
    log.push(`db:${c.table}:${c.op}`);
    if (c.op === "rpc") return ok("meta-token");
    if (c.table === "meta_connections" && c.op === "select") return ok(CONNECTION);
    if (c.table === "workspace_settings")
      return ok({
        purchase_action_type: "omni_purchase",
        attribution_settling_days: 7,
        meta_sync_days: 7,
      });
    if (c.table === "sync_runs" && c.op === "insert") return ok({ id: (runId += 1) });
    if (c.table === "sync_runs" && c.op === "select")
      return ok(c.columns?.includes("usage_headers") ? (w.lastTreeRun ?? []) : []);
    if (c.table === "campaigns" && c.op === "upsert") return ok([{ id: 1, meta_campaign_id: "111" }]);
    if (c.table === "ad_sets" && c.op === "upsert") return ok([{ id: 2, meta_adset_id: "222" }]);
    if (c.table === "ad_sets" && c.op === "select") return ok([{ id: 2, campaign_id: 1, meta_adset_id: "222" }]);
    if (c.table === "ads" && c.op === "upsert") {
      const rows = Array.isArray(c.payload) ? c.payload : [];
      return ok(
        rows.map((row: unknown, i: number) => {
          const id = row !== null && typeof row === "object" ? String(Reflect.get(row, "meta_ad_id")) : "";
          const video: unknown = row !== null && typeof row === "object" ? Reflect.get(row, "video_id") : undefined;
          if (typeof video === "string") stored.set(id, video);
          return { id: 100 + i, meta_ad_id: id };
        }),
      );
    }
    if (c.table === "ads" && c.op === "select" && c.columns === "video_id, video_length_sec") {
      return ok(
        inFilter(c).flatMap((video) =>
          w.knownLengths?.[video] === undefined ? [] : [{ video_id: video, video_length_sec: w.knownLengths[video] }],
        ),
      );
    }
    if (c.table === "ads" && c.op === "select" && c.columns === "video_id") {
      const videos = inFilter(c).flatMap((id) => {
        const video = stored.get(id);
        return video && !w.videosWithLength.includes(video) ? [{ video_id: video }] : [];
      });
      return ok(videos);
    }
    if (c.table === "ads" && c.op === "select") {
      return ok(
        inFilter(c)
          .filter((id) => !w.hydrated.includes(id))
          .map((id, i) => ({
            id: 200 + i,
            meta_ad_id: id,
            campaign_id: 1,
            ad_set_id: 2,
            name: `Ad ${id}`,
          })),
      );
    }
    if (c.table === "editor_ad_links") return ok(w.links ?? []);
    if (c.table === "ad_daily_metrics" && c.op === "select") return ok(w.spend ?? []);
    if (c.op === "update") return ok([{ id: 1 }]);
    return ok([]);
  };
  const fake = createFakeSupabase({ respond });
  return { fake, respond, fetchImpl, log, metaCalls };
}

const treeRequest = {
  connectionId: 1,
  includeTree: true,
  insights: "backfill",
} as const;

const runUpdates = (fake: ReturnType<typeof world>["fake"]) =>
  fake.calls.filter((c) => c.table === "sync_runs" && c.op === "update").map((c) => c.payload);
const adDetailPaths = (metaCalls: URL[]) =>
  metaCalls
    .map((u) => u.pathname.replace(/^\/v[\d.]+\//, ""))
    .filter((p) => /^\d+$/.test(p) && p !== "555" && p !== "556" && !p.startsWith("9"));

describe("runMetaSync: Insights first, then targeted hydration", () => {
  it("saves and broadcasts Insights before any metadata call, then hydrates only the missing ads and videos", async () => {
    const w = world({
      delivered: ["333", "334"],
      active: ["335"],
      hydrated: ["334"],
      videosWithLength: ["556"],
    });
    const outcome = await runMetaSync(treeRequest, {
      db: asDb(w.fake),
      fetchImpl: w.fetchImpl,
    });

    expect(outcome).toMatchObject({
      kind: "ok",
      rowsUpserted: 2,
      hydration: { kind: "complete" },
    });
    if (outcome.kind !== "ok" || outcome.hydration.kind !== "complete") return;
    expect(outcome.hydration.counts).toEqual({
      candidates: 3,
      pending: 2,
      hydrated: 2,
      skipped: 0,
      remaining: 0,
      videoLengths: 1,
    });

    // Order: Insights saved, run finished, last_synced_at written, before the first metadata call.
    const firstMetadata = w.log.findIndex((e) => e === "meta:act_123/ads" || /^meta:\d+$/.test(e));
    expect(w.log.indexOf("db:ad_daily_metrics:upsert")).toBeLessThan(firstMetadata);
    expect(w.log.indexOf("meta:act_123/insights")).toBeLessThan(firstMetadata);
    const lastSynced = w.fake.calls.findIndex(
      (c) =>
        c.table === "meta_connections" && c.op === "update" && JSON.stringify(c.payload).includes("last_synced_at"),
    );
    const firstTreeRun = w.fake.calls.findIndex(
      (c) => c.table === "sync_runs" && c.op === "insert" && JSON.stringify(c.payload).includes('"tree"'),
    );
    expect(lastSynced).toBeGreaterThan(-1);
    expect(lastSynced).toBeLessThan(firstTreeRun);
    expect(w.fake.broadcasts).toHaveLength(1);

    // Already-hydrated ad 334 and the video with a stored length (556) are never fetched.
    expect(adDetailPaths(w.metaCalls)).toEqual(["333", "335"]);
    const videoCalls = w.metaCalls.filter((u) => /\/55[56]$/.test(u.pathname));
    expect(videoCalls.map((u) => u.pathname.split("/").pop())).toEqual(["555"]);
    expect(videoCalls[0]?.searchParams.get("fields")).toBe("length");
    expect(w.metaCalls.some((u) => u.searchParams.has("ids"))).toBe(false);

    // Hydrated rows never carry video_length_sec (a stored one is kept); the length is set only where NULL.
    const hydratedUpsert = w.fake.calls.filter((c) => c.table === "ads" && c.op === "upsert").pop();
    expect(JSON.stringify(hydratedUpsert?.payload)).not.toContain("video_length_sec");
    expect(hydratedUpsert?.payload).toEqual([
      expect.objectContaining({
        meta_ad_id: "333",
        creative_id: "9333",
        video_id: "555",
        ad_set_id: 2,
        campaign_id: 1,
      }),
      expect.objectContaining({
        meta_ad_id: "335",
        creative_id: "9335",
        video_id: "555",
      }),
    ]);
    const lengthUpdate = w.fake.calls.find((c) => c.table === "ads" && c.op === "update");
    expect(lengthUpdate?.payload).toEqual({ video_length_sec: 12.35 });
    expect(lengthUpdate?.filters).toContainEqual({
      method: "is",
      args: ["video_length_sec", null],
    });

    // Both runs succeeded; the connection ends ok.
    expect(runUpdates(w.fake)).toEqual([
      expect.objectContaining({ status: "succeeded", rows_upserted: 2 }),
      expect.objectContaining({
        status: "succeeded",
        rows_upserted: 3,
        error: null,
      }),
    ]);
    const final = w.fake.calls.filter((c) => c.table === "meta_connections" && c.op === "update").pop();
    expect(final?.payload).toMatchObject({
      status: "ok",
      last_sync_error: null,
    });
  });

  it("flushes hydrated ads before stopping at 90% ads_management, and keeps Insights intact", async () => {
    const w = world({
      delivered: ["333", "336", "337"],
      active: [],
      hydrated: [],
      videosWithLength: [],
      // The first ad read reports ads_management at 92%.
      headers: (path) => (path === "333" ? bucHeader([{ type: "ads_management", pct: 92, regain: 25 }]) : {}),
    });
    const outcome = await runMetaSync(treeRequest, {
      db: asDb(w.fake),
      fetchImpl: w.fetchImpl,
    });

    expect(outcome).toMatchObject({
      kind: "ok",
      rowsUpserted: 3,
      hydration: { kind: "paused" },
    });
    if (outcome.kind !== "ok" || outcome.hydration.kind !== "paused") return;
    expect(outcome.hydration.counts).toMatchObject({
      pending: 3,
      hydrated: 1,
      remaining: 2,
      videoLengths: 0,
    });
    expect(outcome.hydration.reason).toContain("ads_management");

    // Only one ad was read, and it was saved before stopping.
    expect(adDetailPaths(w.metaCalls)).toEqual(["333"]);
    const hydratedUpsert = w.fake.calls.filter((c) => c.table === "ads" && c.op === "upsert").pop();
    expect(hydratedUpsert?.payload).toEqual([expect.objectContaining({ meta_ad_id: "333", creative_id: "9333" })]);

    // Insights run succeeded; tree run throttled with what is left; connection ok, broadcast sent.
    const [insightsRun, treeRun] = runUpdates(w.fake);
    expect(insightsRun).toMatchObject({
      status: "succeeded",
      rows_upserted: 3,
    });
    expect(treeRun).toMatchObject({ status: "throttled", rows_upserted: 1 });
    expect(JSON.stringify(treeRun)).toContain("2 ads left for the next sync");
    const final = w.fake.calls.filter((c) => c.table === "meta_connections" && c.op === "update").pop();
    expect(final?.payload).toMatchObject({
      status: "ok",
      last_sync_error: null,
      next_sync_allowed_at: null,
    });
    expect(w.fake.broadcasts).toHaveLength(1);
    expect(w.fake.calls.some((c) => c.table === "ad_daily_metrics" && c.op === "delete")).toBe(false);
  });

  it("a hot ads_management bucket (92%) does not block Insights (2%); hydration pauses before any ad read", async () => {
    const w = world({
      delivered: ["333"],
      active: ["335"],
      hydrated: [],
      videosWithLength: [],
      headers: (path) =>
        path === "act_123"
          ? bucHeader([
              { type: "ads_management", pct: 92 },
              { type: "ads_insights", pct: 2 },
            ])
          : path === "act_123/insights"
            ? bucHeader([{ type: "ads_insights", pct: 2 }])
            : {},
    });
    const outcome = await runMetaSync(treeRequest, {
      db: asDb(w.fake),
      fetchImpl: w.fetchImpl,
    });

    expect(outcome).toMatchObject({
      kind: "ok",
      rowsUpserted: 1,
      hydration: { kind: "paused" },
    });
    expect(new Set(w.metaCalls.map((u) => u.pathname.replace(/^\/v[\d.]+\//, "")))).toEqual(new Set(["act_123", "act_123/insights"]));
    expect(w.fake.calls.some((c) => c.table === "ad_daily_metrics" && c.op === "upsert")).toBe(true);
  });

  it("skips hydration while Meta's wait from the last paused tree run has not passed", async () => {
    const w = world({
      delivered: ["333"],
      active: ["335"],
      hydrated: [],
      videosWithLength: [],
      lastTreeRun: [
        {
          status: "throttled",
          finished_at: new Date().toISOString(),
          usage_headers: {
            buckets: [
              {
                name: "buc:ads_management",
                scope: "management",
                utilPct: 95,
                regainMinutes: 30,
              },
            ],
          },
        },
      ],
    });
    const outcome = await runMetaSync(treeRequest, {
      db: asDb(w.fake),
      fetchImpl: w.fetchImpl,
    });
    expect(outcome).toMatchObject({
      kind: "ok",
      hydration: { kind: "waiting" },
    });
    expect(adDetailPaths(w.metaCalls)).toEqual([]);
    expect(
      w.fake.calls.some(
        (c) => c.table === "sync_runs" && c.op === "insert" && JSON.stringify(c.payload).includes('"tree"'),
      ),
    ).toBe(false);
  });

  it("records a hydration database failure on the tree run without failing the sync", async () => {
    const w = world({
      delivered: ["333"],
      active: [],
      hydrated: [],
      videosWithLength: [],
    });
    // The world's responder, failing only the unhydrated-ads read.
    const failing = createFakeSupabase({
      respond: (c) =>
        c.table === "ads" && c.op === "select" && c.columns?.startsWith("id, meta_ad_id,") ? fail("ads read down") : w.respond(c),
    });
    const outcome = await runMetaSync(treeRequest, {
      db: asDb(failing),
      fetchImpl: w.fetchImpl,
    });
    expect(outcome).toMatchObject({
      kind: "ok",
      rowsUpserted: 1,
      hydration: { kind: "failed" },
    });
    const [insightsRun, treeRun] = failing.calls
      .filter((c) => c.table === "sync_runs" && c.op === "update")
      .map((c) => c.payload);
    expect(insightsRun).toMatchObject({ status: "succeeded" });
    expect(treeRun).toMatchObject({ status: "failed" });
    const final = failing.calls.filter((c) => c.table === "meta_connections" && c.op === "update").pop();
    expect(final?.payload).toMatchObject({ status: "ok" });
  });

  it("throttled Insights wait as long as Meta asked on ads_insights, ignoring the ads_management wait", async () => {
    const throttled: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/insights")) {
        return new Response(
          JSON.stringify({
            error: { message: "User request limit reached", code: 17 },
          }),
          {
            status: 400,
            headers: bucHeader([
              { type: "ads_insights", pct: 100, regain: 45 },
              { type: "ads_management", pct: 100, regain: 400 },
            ]),
          },
        );
      }
      return new Response(JSON.stringify({ currency: "INR", timezone_name: "Asia/Kolkata" }), { status: 200 });
    };
    const fake = database();
    const before = Date.now();
    const outcome = await runMetaSync(treeRequest, {
      db: asDb(fake),
      fetchImpl: throttled,
    });
    expect(outcome.kind).toBe("throttled");
    if (outcome.kind !== "throttled") return;
    const waitMinutes = (Date.parse(outcome.retryAt) - before) / 60_000;
    expect(waitMinutes).toBeGreaterThanOrEqual(45);
    expect(waitMinutes).toBeLessThan(100);
    const throttleCount = fake.calls.find(
      (c) => c.table === "sync_runs" && c.op === "select" && c.columns === "status",
    );
    expect(throttleCount?.filters).toContainEqual({
      method: "in",
      args: ["kind", ["insights_hot", "insights_backfill"]],
    });
  });
});

describe("runMetaSync: thumbnails, hydration priority and progress logs", () => {
  const upsertedThumbnails = (fake: ReturnType<typeof world>["fake"]) => {
    const rows = fake.calls.filter((c) => c.table === "ads" && c.op === "upsert").pop()?.payload;
    return Array.isArray(rows)
      ? Object.fromEntries(rows.map((r: unknown) => [String(Reflect.get(Object(r), "meta_ad_id")), Reflect.get(Object(r), "thumbnail_url")]))
      : {};
  };

  it("keeps a full-size image from the ad read without any extra creative call", async () => {
    const w = world({ delivered: ["333"], active: [], hydrated: [], videosWithLength: [] });
    await runMetaSync(treeRequest, { db: asDb(w.fake), fetchImpl: w.fetchImpl });
    expect(upsertedThumbnails(w.fake)).toEqual({ "333": "https://cdn.example/hd.jpg" });
    expect(w.metaCalls.some((u) => u.searchParams.has("thumbnail_width"))).toBe(false);
  });

  it("asks each creative once for a 480px thumbnail, and uses the 64px one only when that has none", async () => {
    const w = world({
      delivered: ["331", "332", "333"],
      active: [],
      hydrated: [],
      videosWithLength: [],
      noHdImage: true,
      // 331 and 332 share a creative; 333's creative has no sized thumbnail.
      creativeOf: (adId) => (adId === "333" ? "9999" : "9001"),
    });
    const respondNoSized: typeof fetch = async (input) =>
      new URL(String(input)).pathname.endsWith("/9999") ? Response.json({ id: "9999" }) : w.fetchImpl(input);
    const outcome = await runMetaSync(treeRequest, { db: asDb(w.fake), fetchImpl: respondNoSized });
    expect(outcome).toMatchObject({ kind: "ok", hydration: { kind: "complete" } });

    const sized = w.metaCalls.filter((u) => u.searchParams.has("thumbnail_width"));
    expect(sized.map((u) => u.pathname.split("/").pop())).toEqual(["9001"]);
    expect(sized[0]?.searchParams.get("fields")).toBe("thumbnail_url");
    expect(sized[0]?.searchParams.get("thumbnail_width")).toBe("480");
    expect(sized[0]?.searchParams.get("thumbnail_height")).toBe("480");
    expect(upsertedThumbnails(w.fake)).toEqual({
      "331": "https://cdn.example/480-9001.jpg",
      "332": "https://cdn.example/480-9001.jpg",
      "333": "https://cdn.example/t.jpg",
    });
  });

  it("stops at 90% ads_management before a sized thumbnail call and keeps the ads read so far", async () => {
    const w = world({
      delivered: ["331", "332"],
      active: [],
      hydrated: [],
      videosWithLength: [],
      noHdImage: true,
      headers: (path) => (path === "9331" ? bucHeader([{ type: "ads_management", pct: 95 }]) : {}),
    });
    const outcome = await runMetaSync(treeRequest, { db: asDb(w.fake), fetchImpl: w.fetchImpl });
    expect(outcome).toMatchObject({ kind: "ok", hydration: { kind: "paused" } });
    if (outcome.kind !== "ok" || outcome.hydration.kind !== "paused") return;
    expect(outcome.hydration.counts).toMatchObject({ hydrated: 1, remaining: 1 });
    // 331 was saved with its sized thumbnail; 332 was never read.
    expect(adDetailPaths(w.metaCalls)).toEqual(["331"]);
    expect(upsertedThumbnails(w.fake)).toEqual({ "331": "https://cdn.example/480-9331.jpg" });
  });

  it("hydrates editor-linked ads first, then by total spend (highest first), then by Meta ad id", async () => {
    // Stored ids follow sorted Meta ids: 331→200, 332→201, 333→202, 334→203, 335→204.
    const w = world({
      delivered: ["331", "332", "333", "334", "335"],
      active: [],
      hydrated: [],
      videosWithLength: [],
      links: [{ id: 1, ad_id: 204, ad_set_id: null, campaign_id: null }],
      spend: [
        { ad_id: 201, spend: 50 },
        { ad_id: 202, spend: 10 },
        { ad_id: 202, spend: 45 },
        { ad_id: 204, spend: 1 },
      ],
    });
    await runMetaSync(treeRequest, { db: asDb(w.fake), fetchImpl: w.fetchImpl });
    expect(adDetailPaths(w.metaCalls)).toEqual(["335", "333", "332", "331", "334"]);

    const linkRead = w.fake.calls.find((c) => c.table === "editor_ad_links");
    expect(linkRead?.filters).toContainEqual({ method: "eq", args: ["workspace_id", 10] });
    expect(linkRead?.filters).toContainEqual({ method: "is", args: ["unlinked_at", null] });
    const spendRead = w.fake.calls.find((c) => c.table === "ad_daily_metrics" && c.op === "select");
    expect(spendRead?.filters).toContainEqual({ method: "in", args: ["ad_id", [200, 201, 202, 203, 204]] });
  });

  it("logs concise [meta-sync] progress lines without the access token", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const w = world({ delivered: ["333"], active: [], hydrated: [], videosWithLength: [] });
    // The classifier logs its own `[classify]` lines (tested in classify/ad-sets.test.ts).
    const classifyAdSets = async (): Promise<ClassifyResult> => ({ kind: "skipped", reason: "no_api_key" });
    await runMetaSync(treeRequest, { db: asDb(w.fake), fetchImpl: w.fetchImpl, classifyAdSets });

    const lines = info.mock.calls.map((args) => String(args[0]));
    expect(lines.every((l) => l.startsWith("[meta-sync] "))).toBe(true);
    for (const event of ["sync started", "insights finished", "hydration started", "hydration progress", "hydration finished", "sync completed"]) {
      expect(lines).toContain(`[meta-sync] ${event}`);
    }
    expect(info.mock.calls.find((args) => args[0] === "[meta-sync] insights finished")?.[1]).toMatchObject({
      connectionId: 1,
      workspaceId: 10,
      rowsUpserted: 1,
      skippedRows: 0,
      deliveredAds: 1,
    });
    expect(info.mock.calls.find((args) => args[0] === "[meta-sync] sync completed")?.[1]).toMatchObject({
      status: "ok",
      totalElapsedMs: expect.any(Number),
    });
    expect(JSON.stringify(info.mock.calls)).not.toContain("meta-token");
  });

  it("logs a failed sync as a warning, with the token redacted from the message", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const leaky: typeof fetch = async () =>
      Response.json({ error: { message: "bad url ?access_token=EAAB1234567890abcdefXYZ", code: 1 } }, { status: 500 });
    const w = world({ delivered: [], active: [], hydrated: [], videosWithLength: [] });
    const outcome = await runMetaSync(treeRequest, { db: asDb(w.fake), fetchImpl: leaky, sleep: async () => undefined });
    expect(outcome.kind).toBe("failed");
    const line = warn.mock.calls.find((args) => args[0] === "[meta-sync] sync failed");
    expect(line?.[1]).toMatchObject({ status: "failed", totalElapsedMs: expect.any(Number) });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("EAAB1234567890abcdefXYZ");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("meta-token");
  });
});

describe("runMetaSync: date-chunked Insights and transient retries", () => {
  const insightsPaths = (metaCalls: URL[]) => metaCalls.filter((u) => u.pathname.endsWith("/insights"));
  const timeRange = (u: URL): unknown => JSON.parse(u.searchParams.get("time_range") ?? "null");
  const metricUpserts = (fake: ReturnType<typeof world>["fake"]) =>
    fake.calls.filter((c) => c.table === "ad_daily_metrics" && c.op === "upsert");
  const backfill = { connectionId: 1, includeTree: false, insights: "backfill" } as const;
  const rowsFor = (ids: string[], date: string) =>
    ids.map((id) => ({ ...insightsRow(id), date_start: date, date_stop: date }));

  it("asks Insights one day at a time, newest first, and saves and logs each day as it arrives", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const w = world({ delivered: [], active: [], hydrated: [], videosWithLength: [] });
    // Newest day: one ad; the day before: two ads; older days: nothing.
    const perCall = [["331"], ["331", "332"]];
    const byDay: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/insights")) return w.fetchImpl(input);
      w.metaCalls.push(url);
      const since = String(Reflect.get(Object(timeRange(url)), "since"));
      return Response.json({ data: rowsFor(perCall[insightsPaths(w.metaCalls).length - 1] ?? [], since) });
    };
    const outcome = await runMetaSync(backfill, { db: asDb(w.fake), fetchImpl: byDay });
    expect(outcome).toMatchObject({ kind: "ok", rowsUpserted: 3 });

    const ranges = insightsPaths(w.metaCalls).map(timeRange);
    expect(ranges).toHaveLength(7); // meta_sync_days, today included
    for (const r of ranges) expect(Reflect.get(Object(r), "since")).toBe(Reflect.get(Object(r), "until"));
    const sinces = ranges.map((r) => String(Reflect.get(Object(r), "since")));
    expect([...sinces].sort().reverse()).toEqual(sinces);

    // One write per day that had rows, in the order the days arrived.
    expect(metricUpserts(w.fake).map((c) => (Array.isArray(c.payload) ? c.payload.length : 0))).toEqual([1, 2]);
    const chunks = info.mock.calls.filter((args) => args[0] === "[meta-sync] insights chunk").map((args) => args[1]);
    expect(chunks).toHaveLength(ranges.length);
    expect(chunks[0]).toMatchObject({ connectionId: 1, day: sinces[0], rowsUpserted: expect.any(Number) });
    expect(chunks.map((c) => Reflect.get(Object(c), "rowsUpserted")).reduce((a: number, b) => a + Number(b), 0)).toBe(3);
  });

  it("keeps days already saved when a later day fails, and records them on the failed run", async () => {
    const w = world({ delivered: [], active: [], hydrated: [], videosWithLength: [] });
    let insightsCall = 0;
    const failSecond: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/insights")) return w.fetchImpl(input);
      insightsCall += 1;
      if (insightsCall === 1) return Response.json({ data: rowsFor(["331", "332"], "2026-12-21") });
      return Response.json({ error: { message: "Error validating access token", code: 190 } }, { status: 400 });
    };
    const outcome = await runMetaSync(backfill, { db: asDb(w.fake), fetchImpl: failSecond, sleep: async () => undefined });
    expect(outcome.kind).toBe("failed");
    expect(insightsCall).toBe(2); // auth is never retried
    expect(metricUpserts(w.fake)).toHaveLength(1);
    expect(runUpdates(w.fake)).toContainEqual(expect.objectContaining({ status: "failed", rows_upserted: 2 }));
    // The saved day shows up without a reload, but the account doesn't count as synced.
    expect(w.fake.broadcasts).toHaveLength(1);
    expect(w.fake.calls.some((c) => c.table === "meta_connections" && JSON.stringify(c.payload ?? null).includes("last_synced_at"))).toBe(false);
  });

  it("ends the run failed with a clear error when a saved ad would change parent", async () => {
    const w = world({ delivered: ["333"], active: [], hydrated: [], videosWithLength: [] });
    const refusing = createFakeSupabase({
      respond: (call) =>
        call.table === "ads" && call.op === "upsert"
          ? { data: null, error: { message: "The parent of a row in ads cannot change.", code: "23514", hint: "ad_parent_immutable" } }
          : w.respond(call),
    });
    const outcome = await runMetaSync(backfill, { db: asDb(refusing), fetchImpl: w.fetchImpl, sleep: async () => undefined });
    expect(outcome).toMatchObject({ kind: "failed", error: expect.stringContaining("already saved under a different ad account") });
    expect(metricUpserts(refusing)).toHaveLength(0);
    expect(runUpdates(refusing)).toContainEqual(expect.objectContaining({ status: "failed" }));
    const connectionUpdates = refusing.calls.filter((c) => c.table === "meta_connections" && c.op === "update");
    expect(connectionUpdates.at(-1)?.payload).toMatchObject({ status: "error" });
  });

  it("retries Meta's 'An unknown error occurred' with the injected waits and then succeeds", async () => {
    const w = world({ delivered: ["333"], active: [], hydrated: [], videosWithLength: [] });
    let failures = 0;
    const flaky: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/insights") && failures < 2) {
        failures += 1;
        return Response.json({ error: { message: "An unknown error occurred", code: 1, is_transient: true } }, { status: 500 });
      }
      return w.fetchImpl(input);
    };
    const waits: number[] = [];
    const outcome = await runMetaSync(request, {
      db: asDb(w.fake),
      fetchImpl: flaky,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome).toMatchObject({ kind: "ok", rowsUpserted: 1 });
    expect(waits).toEqual([1_000, 3_000]);
  });
});

describe("runMetaSync: Smart Sync", () => {
  const backfill = { connectionId: 1, includeTree: false, insights: "backfill" } as const;
  /** 26 December, 15:30 in Kolkata. */
  const NOW = new Date("2026-12-26T10:00:00Z");
  const TODAY = "2026-12-26";
  type LedgerRow = { metric_date: string; synced_at: string; purchase_action_type: string };

  /** A database that keeps the ledger, so one sync can follow another. */
  function smart({ syncDays, ledger = [], refuseLedger = false }: { syncDays: number; ledger?: LedgerRow[]; refuseLedger?: boolean }) {
    const w = world({ delivered: [], active: [], hydrated: [], videosWithLength: [] });
    const settings = { purchase_action_type: "omni_purchase", attribution_settling_days: 7, meta_sync_days: syncDays };
    const rows = new Map(ledger.map((row) => [row.metric_date, row]));
    const filter = (c: FakeCall, method: string, column: string) =>
      String(c.filters.find((f) => f.method === method && f.args[0] === column)?.args[1]);
    const fake = createFakeSupabase({
      respond: (c) => {
        if (c.table === "workspace_settings") return ok(settings);
        if (c.table !== "meta_synced_days") return w.respond(c);
        if (c.op === "upsert") {
          if (refuseLedger) return fail("ledger down");
          const payload = Object(c.payload);
          const date = String(Reflect.get(payload, "metric_date"));
          rows.set(date, {
            metric_date: date,
            synced_at: String(Reflect.get(payload, "synced_at")),
            purchase_action_type: String(Reflect.get(payload, "purchase_action_type")),
          });
          return ok(null);
        }
        expect(filter(c, "eq", "connection_id")).toBe("1");
        return ok(
          [...rows.values()].filter(
            (row) =>
              row.purchase_action_type === filter(c, "eq", "purchase_action_type") &&
              row.metric_date >= filter(c, "gte", "metric_date") &&
              row.metric_date <= filter(c, "lte", "metric_date"),
          ),
        );
      },
    });
    let elapsed = 0;
    let msPerDay = 0;
    let failOn: string | null = null;
    let asked: string[] = [];
    const timed: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/insights")) return w.fetchImpl(input);
      const day = String(Reflect.get(Object(JSON.parse(url.searchParams.get("time_range") ?? "null")), "since"));
      asked.push(day);
      if (day === failOn) return Response.json({ error: { message: "Error validating access token", code: 190 } }, { status: 400 });
      elapsed += msPerDay;
      return Response.json({ data: [] });
    };
    return {
      fake,
      rows,
      settings,
      metaCalls: w.metaCalls,
      set: (next: { msPerDay?: number; failOn?: string | null }) => {
        msPerDay = next.msPerDay ?? msPerDay;
        failOn = next.failOn === undefined ? failOn : next.failOn;
      },
      /** Runs one sync and returns its outcome with the days it asked Meta for. */
      sync: async (body: Parameters<typeof runMetaSync>[0] = backfill) => {
        asked = [];
        elapsed = 0;
        const outcome = await runMetaSync(body, {
          db: asDb(fake),
          fetchImpl: timed,
          sleep: async () => undefined,
          now: () => new Date(NOW.getTime() + elapsed),
        });
        return { outcome, asked };
      },
    };
  }

  it("records every day it read, days without any ad included", async () => {
    const s = smart({ syncDays: 7 });
    const { asked } = await s.sync();
    expect(asked).toHaveLength(7);
    const writes = s.fake.calls.filter((c) => c.table === "meta_synced_days" && c.op === "upsert");
    expect(writes.map((c) => c.payload)).toEqual(
      asked.map((day) => ({
        connection_id: 1,
        workspace_id: 10,
        metric_date: day,
        synced_at: NOW.toISOString(),
        purchase_action_type: "omni_purchase",
      })),
    );
    expect(s.fake.calls.some((c) => c.table === "ad_daily_metrics" && c.op === "upsert")).toBe(false);
  });

  it("7 days, then 30: reads exactly the 23 missing days; again: only today", async () => {
    const s = smart({ syncDays: 7 });
    await s.sync();
    s.settings.meta_sync_days = 30;
    const wider = await s.sync();
    expect(wider.asked).toHaveLength(23);
    expect(wider.asked[0]).toBe("2026-12-19");
    expect(wider.asked.at(-1)).toBe("2026-11-27");
    expect((await s.sync()).asked).toEqual([TODAY]);
    expect(s.rows.size).toBe(30);
  });

  it("reads a day that left the window once more when it hadn't settled", async () => {
    const left = { metric_date: "2026-12-19", synced_at: "2026-12-25T10:00:00Z", purchase_action_type: "omni_purchase" };
    const s = smart({ syncDays: 7, ledger: [left] });
    const { asked } = await s.sync();
    expect(asked).toHaveLength(8);
    expect(asked.at(-1)).toBe("2026-12-19");
    expect((await s.sync()).asked).toEqual([TODAY]);
  });

  it("reads the days again when the purchase action type changed", async () => {
    const s = smart({ syncDays: 7 });
    await s.sync();
    s.settings.purchase_action_type = "offsite_conversion.fb_pixel_purchase";
    expect((await s.sync()).asked).toHaveLength(7);
  });

  it("stops cleanly at the time budget, and the next sync continues with the days left", async () => {
    const s = smart({ syncDays: 90 });
    s.set({ msPerDay: INSIGHTS_BUDGET_MS / 40 });
    const first = await s.sync();
    expect(first.asked).toHaveLength(40);
    expect(first.outcome).toMatchObject({ kind: "ok", remainingDays: 50 });
    const run = s.fake.calls.filter((c) => c.table === "sync_runs" && c.op === "update").at(-1);
    expect(run?.payload).toMatchObject({
      status: "succeeded",
      error: "Stopped at the time limit: 50 days left for the next sync.",
      date_from: addDays(TODAY, -39),
    });
    const connection = s.fake.calls.filter((c) => c.table === "meta_connections" && c.op === "update").map((c) => c.payload);
    expect(connection).toContainEqual({ last_synced_at: expect.any(String) });
    expect(connection.at(-1)).toMatchObject({ status: "ok" });
    expect(s.fake.broadcasts).toHaveLength(1);

    s.set({ msPerDay: 0 });
    const second = await s.sync();
    expect(second.asked).toHaveLength(50);
    expect(second.asked[0]).toBe(addDays(TODAY, -40));
    expect(second.outcome).toMatchObject({ kind: "ok", remainingDays: 0 });
    expect(s.rows.size).toBe(90);
  });

  it("always reads at least one day, however slow", async () => {
    const s = smart({ syncDays: 3 });
    s.set({ msPerDay: INSIGHTS_BUDGET_MS * 2 });
    const { asked, outcome } = await s.sync();
    expect(asked).toEqual([TODAY]);
    expect(outcome).toMatchObject({ kind: "ok", remainingDays: 2 });
  });

  it("leaves ad metadata for the next sync when little time is left, with the connection ok", async () => {
    const s = smart({ syncDays: 7 });
    s.set({ msPerDay: HYDRATION_LATEST_START_MS / 7 + 1 });
    const { outcome } = await s.sync({ ...backfill, includeTree: true });
    expect(outcome).toMatchObject({ kind: "ok", remainingDays: 0, hydration: { kind: "deferred" } });
    expect(s.metaCalls.some((u) => u.pathname.endsWith("/ads"))).toBe(false);
    const connection = s.fake.calls.filter((c) => c.table === "meta_connections" && c.op === "update").at(-1);
    expect(connection?.payload).toMatchObject({ status: "ok" });
  });

  it("hydrates an ad delivered on a day that isn't read again", async () => {
    const w = world({ delivered: [], active: [], hydrated: [], videosWithLength: [] });
    const fake = createFakeSupabase({
      respond: (c) => (c.table === "ads" && c.columns?.includes("ad_daily_metrics!inner") ? ok([{ meta_ad_id: "777" }]) : w.respond(c)),
    });
    const outcome = await runMetaSync(treeRequest, { db: asDb(fake), fetchImpl: w.fetchImpl, sleep: async () => undefined, now: () => NOW });
    expect(outcome).toMatchObject({ kind: "ok", hydration: { kind: "complete", counts: { candidates: 1, hydrated: 1 } } });
    expect(adDetailPaths(w.metaCalls)).toEqual(["777"]);
    const read = fake.calls.find((c) => c.columns?.includes("ad_daily_metrics!inner"));
    expect(read?.filters).toEqual(
      expect.arrayContaining([
        { method: "eq", args: ["workspace_id", 10] },
        { method: "eq", args: ["campaigns.connection_id", 1] },
        { method: "gte", args: ["ad_daily_metrics.date", "2026-12-20"] },
      ]),
    );
  });

  it("still hydrates this run's ads when the stored ones can't be read", async () => {
    const w = world({ delivered: ["333"], active: [], hydrated: [], videosWithLength: [] });
    const fake = createFakeSupabase({
      respond: (c) => (c.columns?.includes("ad_daily_metrics!inner") ? fail("read down") : w.respond(c)),
    });
    const outcome = await runMetaSync(treeRequest, { db: asDb(fake), fetchImpl: w.fetchImpl, sleep: async () => undefined, now: () => NOW });
    expect(outcome).toMatchObject({ kind: "ok", hydration: { kind: "complete", counts: { hydrated: 1 } } });
  });

  it("keeps the days before a failure and never records the failed one", async () => {
    const s = smart({ syncDays: 7 });
    s.set({ failOn: "2026-12-24" });
    expect((await s.sync()).outcome.kind).toBe("failed");
    expect([...s.rows.keys()]).toEqual(["2026-12-26", "2026-12-25"]);
    s.set({ failOn: null });
    expect((await s.sync()).asked).toEqual(["2026-12-24", "2026-12-23", "2026-12-22", "2026-12-21", "2026-12-20"]);
  });

  it("never reports success when a day can't be recorded", async () => {
    const s = smart({ syncDays: 7, refuseLedger: true });
    await expect(s.sync()).rejects.toThrow(BookkeepingError);
    expect(s.fake.broadcasts).toHaveLength(0);
    const connection = s.fake.calls.filter((c) => c.table === "meta_connections" && c.op === "update").at(-1);
    expect(connection?.payload).toMatchObject({ status: "error" });
  });
});

describe("hydration review fixes", () => {
  it("leaves `remaining` unchanged when saving the hydrated ads fails", async () => {
    const w = world({ delivered: ["331", "332"], active: [], hydrated: [], videosWithLength: [] });
    let adUpserts = 0;
    const failing = createFakeSupabase({
      respond: (c) => {
        if (c.table === "ads" && c.op === "upsert" && JSON.stringify(c.payload).includes("creative_id")) {
          adUpserts += 1;
          return fail("ads write down");
        }
        return w.respond(c);
      },
    });
    const outcome = await runMetaSync(treeRequest, { db: asDb(failing), fetchImpl: w.fetchImpl });
    expect(adUpserts).toBeGreaterThan(0);
    expect(outcome).toMatchObject({ kind: "ok", hydration: { kind: "failed" } });
    if (outcome.kind !== "ok" || outcome.hydration.kind !== "failed") return;
    const { counts } = outcome.hydration;
    expect(counts.remaining).toBe(counts.pending - counts.skipped);
    expect(counts.remaining).toBe(2);
  });

  it("copies a video length already stored on another ad of the workspace instead of asking Meta", async () => {
    const w = world({ delivered: ["333"], active: [], hydrated: [], videosWithLength: [], knownLengths: { "555": 30.5 } });
    const outcome = await runMetaSync(treeRequest, { db: asDb(w.fake), fetchImpl: w.fetchImpl });
    expect(outcome).toMatchObject({ kind: "ok", hydration: { kind: "complete", counts: { videoLengths: 1 } } });
    expect(w.metaCalls.some((u) => u.pathname.endsWith("/555"))).toBe(false);
    const known = w.fake.calls.find((c) => c.table === "ads" && c.columns === "video_id, video_length_sec");
    expect(known?.filters).toContainEqual({ method: "eq", args: ["workspace_id", 10] });
    const update = w.fake.calls.find((c) => c.table === "ads" && c.op === "update");
    expect(update?.payload).toEqual({ video_length_sec: 30.5 });
    expect(update?.filters).toContainEqual({ method: "is", args: ["video_length_sec", null] });
  });

  it("ignores a stored low-utilisation ad_account reset time when deciding whether hydration must wait", async () => {
    const stored = (utilPct: number) => [
      {
        status: "throttled",
        finished_at: new Date().toISOString(),
        usage_headers: { buckets: [{ name: "ad_account", scope: "management", utilPct, regainMinutes: 30 }] },
      },
    ];
    const idle = world({ delivered: ["333"], active: [], hydrated: [], videosWithLength: [], lastTreeRun: stored(5) });
    const idleOutcome = await runMetaSync(treeRequest, { db: asDb(idle.fake), fetchImpl: idle.fetchImpl });
    expect(idleOutcome).toMatchObject({ kind: "ok", hydration: { kind: "complete" } });

    const busy = world({ delivered: ["333"], active: [], hydrated: [], videosWithLength: [], lastTreeRun: stored(85) });
    const busyOutcome = await runMetaSync(treeRequest, { db: asDb(busy.fake), fetchImpl: busy.fetchImpl });
    expect(busyOutcome).toMatchObject({ kind: "ok", hydration: { kind: "waiting" } });
  });
});
