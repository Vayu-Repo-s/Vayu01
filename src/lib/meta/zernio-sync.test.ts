import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asDb, createFakeSupabase, fail, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";
import { createFakeZernio, type ZernioAnswer, type ZernioCall } from "@/test/fake-zernio";
import { ZERNIO_MESSAGES } from "@/lib/zernio/client";
import { ZERNIO_DISABLED_MESSAGE } from "@/lib/zernio/env";

const state = vi.hoisted((): { admin: FakeClient | null } => ({ admin: null }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => state.admin?.client }));
const { runMetaSync, testMetaConnection } = await import("./sync-service");

const KEY = "zernio-test-key";
beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.stubEnv("ZERNIO_API_KEY", KEY);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const CONNECTION = {
  id: 1,
  workspace_id: 10,
  ad_account_id: "act_123",
  currency: null,
  timezone_name: null,
  provider: "zernio",
};
const LOGIN = { external_id: "ext", zernio_profile_id: "profileA", zernio_account_id: "loginA" };

const insightsRow = {
  campaign_id: "111",
  campaign_name: "Spring",
  adset_id: "222",
  adset_name: "Broad",
  ad_id: "333",
  ad_name: "Ad 333",
  date_start: "2026-12-20",
  date_stop: "2026-12-20",
  spend: "10",
  impressions: "1000",
  action_values: [{ action_type: "omni_purchase", value: "45.5" }],
};

function database(override?: (call: FakeCall) => FakeResult | undefined) {
  return createFakeSupabase({
    respond: (call) => {
      const custom = override?.(call);
      if (custom) return custom;
      if (call.op === "rpc") return ok("a-pasted-token");
      if (call.table === "meta_connections" && call.op === "select") return ok(CONNECTION);
      if (call.table === "workspace_zernio") return ok(LOGIN);
      if (call.table === "workspace_settings") return ok({ purchase_action_type: "omni_purchase", attribution_settling_days: 7, meta_sync_days: 7 });
      if (call.table === "sync_runs" && call.op === "insert") return ok({ id: 77 });
      if (call.table === "campaigns" && call.op === "upsert") return ok([{ id: 1, meta_campaign_id: "111" }]);
      if (call.table === "ad_sets" && call.op === "upsert") return ok([{ id: 2, meta_adset_id: "222" }]);
      if (call.table === "ads" && call.op === "upsert") return ok([{ id: 3, meta_ad_id: "333" }]);
      if (call.op === "update") return ok([{ id: 1 }]);
      return ok([]);
    },
  });
}

/** Zernio with one delivered ad on the newest day. */
function zernio(override?: (call: ZernioCall) => ZernioAnswer | undefined) {
  let days = 0;
  return createFakeZernio((call) => {
    const custom = override?.(call);
    if (custom) return custom;
    switch (call.path) {
      case "/ads/accounts":
        return { body: { accounts: [{ id: "act_123", name: "Shop", currency: "INR", timezoneName: "Asia/Kolkata", accountStatus: 1 }] } };
      case "/ads/insights":
        days += 1;
        return { body: { data: days === 1 ? [insightsRow] : [], paging: {} } };
      default:
        return undefined;
    }
  });
}

const classifyAdSets = async () => ({ kind: "skipped", reason: "no_api_key" }) as const;
const sleep = async () => undefined;
const sync = ({ fake, api, includeTree = false }: { fake: FakeClient; api: ReturnType<typeof zernio>; includeTree?: boolean }) =>
  runMetaSync({ connectionId: 1, includeTree, insights: "backfill" }, { db: asDb(fake), fetchImpl: api.fetchImpl, sleep, classifyAdSets });
const finalUpdate = (fake: FakeClient) => fake.calls.filter((c) => c.table === "meta_connections" && c.op === "update").at(-1)?.payload;

describe("a sync through Connect Meta", () => {
  it("saves the same daily rows with the workspace's own login, and never reads a pasted token", async () => {
    const fake = database();
    const api = zernio();
    await expect(sync({ fake, api })).resolves.toMatchObject({ kind: "ok", rowsUpserted: 1, skippedRows: 0 });

    expect(fake.calls.some((c) => c.op === "rpc")).toBe(false);
    const binding = fake.calls.find((c) => c.table === "workspace_zernio");
    expect(binding?.filters).toEqual([{ method: "eq", args: ["workspace_id", 10] }]);
    expect(api.calls.every((c) => c.method === "GET" && c.query.accountId === "loginA")).toBe(true);

    const reads = api.calls.filter((c) => c.path === "/ads/insights");
    expect(reads.length).toBeGreaterThan(1);
    expect(reads[0]?.query).toMatchObject({ objectId: "act_123", level: "ad", timeIncrement: "1", useUnifiedAttributionSetting: "true" });
    expect(reads.every((c) => c.query.fromDate === c.query.toDate)).toBe(true);

    const metrics = fake.calls.find((c) => c.table === "ad_daily_metrics" && c.op === "upsert")?.payload;
    expect(metrics).toEqual([expect.objectContaining({ workspace_id: 10, ad_id: 3, date: "2026-12-20", spend: 10, impressions: 1000, purchase_value: 45.5 })]);
    expect(fake.calls.filter((c) => c.table === "meta_connections" && c.op === "update").map((c) => c.payload)).toContainEqual({
      currency: "INR",
      timezone_name: "Asia/Kolkata",
    });
    expect(finalUpdate(fake)).toMatchObject({ status: "ok", last_sync_error: null });
  });

  it("then reads the ads' metadata through Zernio", async () => {
    const stored = {
      id: 3, meta_ad_id: "333", campaign_id: 1, ad_set_id: 2, name: "Ad 333", status: null, effective_status: null,
      creative_id: null, video_id: null, thumbnail_url: null, meta_created_at: null, video_length_sec: null,
    };
    const fake = database((c) => (c.table === "ads" && c.op === "select" && c.columns?.startsWith("id, meta_ad_id, campaign_id") ? ok([stored]) : undefined));
    const api = zernio((c) => {
      if (c.path === "/ads") return { body: { ads: [{ platformAdId: "333", platformCreatedAt: "2026-12-01T00:00:00Z", creative: { creativeId: "9", videoId: "55" } }] } };
      if (c.path === "/ads/333/media") return { body: { media: [{ type: "video", thumbnailUrl: "https://cdn.example/t.jpg", videoId: "55", length: 15 }] } };
      return undefined;
    });
    await expect(sync({ fake, api, includeTree: true })).resolves.toMatchObject({
      kind: "ok",
      hydration: { kind: "complete", counts: { hydrated: 1, videoLengths: 1, remaining: 0 } },
    });
  });

  it("also reads the metadata of an ad delivered only on days it already has", async () => {
    const stored = {
      id: 7, meta_ad_id: "777", campaign_id: 1, ad_set_id: 2, name: "Ad 777", status: null, effective_status: null,
      creative_id: null, video_id: null, thumbnail_url: null, meta_created_at: null, video_length_sec: null,
    };
    const fake = database((c) => {
      if (c.table !== "ads" || c.op !== "select") return undefined;
      if (c.columns?.includes("ad_daily_metrics!inner")) return ok([{ meta_ad_id: "777" }]);
      const asked = c.filters.find((f) => f.method === "in")?.args[1];
      return c.columns?.startsWith("id, meta_ad_id, campaign_id") && Array.isArray(asked) && asked.includes("777") ? ok([stored]) : undefined;
    });
    const api = zernio((c) => {
      if (c.path === "/ads/insights") return { body: { data: [], paging: {} } };
      if (c.path === "/ads") return { body: { ads: [{ platformAdId: "777", platformCreatedAt: "2026-12-01T00:00:00Z", creative: { creativeId: "9" } }] } };
      return undefined;
    });
    await expect(sync({ fake, api, includeTree: true })).resolves.toMatchObject({ kind: "ok", hydration: { counts: { candidates: 1, hydrated: 1 } } });
  });

  it.each([
    ["the server has no key", "", LOGIN, ZERNIO_DISABLED_MESSAGE],
    ["the workspace has no login", KEY, { ...LOGIN, zernio_account_id: null }, ZERNIO_MESSAGES.reconnect],
    ["the workspace never connected", KEY, null, ZERNIO_MESSAGES.reconnect],
  ])("fails with a clear message and no request when %s", async (_name, key, login, message) => {
    vi.stubEnv("ZERNIO_API_KEY", key);
    const fake = database((c) => (c.table === "workspace_zernio" ? ok(login) : undefined));
    const api = zernio();
    await expect(sync({ fake, api })).resolves.toEqual({ kind: "failed", error: message });
    expect(api.calls).toEqual([]);
    expect(finalUpdate(fake)).toMatchObject({ status: "error", last_sync_error: message });
  });

  it("stores fixed text for an expired login, never Zernio's own message", async () => {
    const fake = database();
    const api = zernio((c) =>
      c.path === "/ads/insights" ? { status: 401, body: { code: "account_disconnected", error: "token EAAB-leaky for Jane" } } : undefined,
    );
    await expect(sync({ fake, api })).resolves.toEqual({ kind: "failed", error: ZERNIO_MESSAGES.reconnect });
    const written = JSON.stringify([fake.calls, vi.mocked(console.warn).mock.calls, vi.mocked(console.info).mock.calls]);
    expect(written).not.toContain("EAAB-leaky");
    expect(written).not.toContain(KEY);
    expect(fake.calls.find((c) => c.table === "sync_runs" && c.op === "update")?.payload).toMatchObject({ status: "failed" });
  });

  it("fails when the login no longer reaches the ad account", async () => {
    const fake = database();
    const api = zernio((c) => (c.path === "/ads/accounts" ? { body: { accounts: [{ id: "act_999" }] } } : undefined));
    await expect(sync({ fake, api })).resolves.toEqual({ kind: "failed", error: ZERNIO_MESSAGES.forbidden });
  });

  it("refuses an account in another currency before saving anything", async () => {
    const fake = database((c) => (c.table === "meta_connections" && c.op === "select" ? ok({ ...CONNECTION, currency: "USD" }) : undefined));
    const outcome = await sync({ fake, api: zernio() });
    expect(outcome).toMatchObject({ kind: "failed", error: expect.stringContaining("INR") });
    expect(fake.calls.some((c) => c.table === "ad_daily_metrics")).toBe(false);
  });

  it("refuses an account whose currency Zernio doesn't tell, once its history has one", async () => {
    const api = () => zernio((c) => (c.path === "/ads/accounts" ? { body: { accounts: [{ id: "act_123", name: "Shop" }] } } : undefined));
    const known = database((c) => (c.table === "meta_connections" && c.op === "select" ? ok({ ...CONNECTION, currency: "USD" }) : undefined));
    expect(await sync({ fake: known, api: api() })).toMatchObject({ kind: "failed", error: expect.stringContaining("USD") });
    expect(known.calls.some((c) => c.table === "ad_daily_metrics")).toBe(false);
    // Nothing to mix with yet.
    expect((await sync({ fake: database(), api: api() })).kind).not.toBe("failed");
  });

  it("is delayed by a throttle for at least as long as Zernio asked", async () => {
    const fake = database();
    const api = zernio((c) => (c.path === "/ads/insights" ? { status: 429, headers: { "retry-after": "7200" } } : undefined));
    const before = Date.now();
    const outcome = await sync({ fake, api });
    if (outcome.kind !== "throttled") throw new Error(`expected throttled, got ${outcome.kind}`);
    expect(new Date(outcome.retryAt).getTime()).toBeGreaterThanOrEqual(before + 7_200_000);
    expect(finalUpdate(fake)).toMatchObject({ status: "delayed", next_sync_allowed_at: outcome.retryAt });
    expect(fake.calls.find((c) => c.table === "sync_runs" && c.op === "update")?.payload).toMatchObject({ status: "throttled" });
  });

  it("leaves nothing running when the login can't be read from the database", async () => {
    const fake = database((c) => (c.table === "workspace_zernio" ? fail("relation secret") : undefined));
    const outcome = await sync({ fake, api: zernio() });
    expect(outcome.kind).toBe("failed");
    expect(JSON.stringify(outcome)).not.toContain("relation secret");
    expect(finalUpdate(fake)).toMatchObject({ status: "error" });
  });
});

describe("testing a Connect Meta connection", () => {
  it("reads the account and a small sample with the workspace's login", async () => {
    state.admin = database();
    const api = zernio();
    vi.stubGlobal("fetch", api.fetchImpl);
    await expect(testMetaConnection(1)).resolves.toMatchObject({ kind: "ok", account: { currency: "INR", timezoneName: "Asia/Kolkata" }, sampleRows: 1 });
    expect(api.calls.at(-1)?.query).toMatchObject({ accountId: "loginA", limit: "5" });
  });

  it("says to sign in again when the login is gone", async () => {
    state.admin = database((c) => (c.table === "workspace_zernio" ? ok(null) : undefined));
    vi.stubGlobal("fetch", zernio().fetchImpl);
    await expect(testMetaConnection(1)).resolves.toEqual({ kind: "failed", reason: "no_token", error: ZERNIO_MESSAGES.reconnect });
  });
});
