import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asDb, createFakeSupabase, ok, type FakeCall, type FakeResult } from "@/test/fake-supabase";
import { classifyWorkspaceAdSets, decide, rosterHash } from "./ad-sets";

const WS = 10;
const KEY = "ts_key";
const EDITORS = [
  { id: 500, display_name: "Karan Mehta" },
  { id: 501, display_name: "Manish" },
];

type World = {
  adSets?: { id: number; campaign_id: number; name: string }[];
  links?: { scope: string; campaign_id: number | null; ad_set_id: number | null; unlinked_at: string | null }[];
  cache?: { ad_set_id: number; ad_set_name: string; roster_hash: string; status: string }[];
  editors?: typeof EDITORS;
  recheck?: unknown[];
  insert?: FakeResult;
};

function world(w: World = {}) {
  return createFakeSupabase({
    respond: (call: FakeCall) => {
      switch (call.table) {
        case "editors":
          return ok(w.editors ?? EDITORS);
        case "ad_sets":
          return ok(w.adSets ?? [{ id: 1, campaign_id: 100, name: "Karan_Serum" }]);
        case "editor_ad_links":
          if (call.op === "insert") return w.insert ?? ok(null);
          if (call.filters.some((f) => f.method === "or")) return ok(w.recheck ?? []);
          return ok(w.links ?? []);
        case "ad_set_classifications":
          return call.op === "upsert" ? ok(null) : ok(w.cache ?? []);
        default:
          return ok(null);
      }
    },
  });
}

const reply = (noul: number, choice: string | null, prob: number | null) =>
  new Response(
    JSON.stringify({ answers: { editor_present: { noul }, editor: { choice, probabilities: choice && prob !== null ? { [choice]: prob } : {} } } }),
  );

const fetchReturning = (response: () => Response) => vi.fn<typeof fetch>(async () => response());

const upserts = (fake: ReturnType<typeof world>) =>
  fake.calls.filter((c) => c.table === "ad_set_classifications" && c.op === "upsert").map((c) => c.payload);
const linkInserts = (fake: ReturnType<typeof world>) =>
  fake.calls.filter((c) => c.table === "editor_ad_links" && c.op === "insert").map((c) => c.payload);

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("decide", () => {
  it("auto-links only at noul ≥ 0.80 and probability ≥ 0.85", () => {
    expect(decide({ kind: "ok", noul: 0.8, choice: "editor_500", choiceProbability: 0.85 })).toEqual({ status: "matched", editorId: 500 });
    expect(decide({ kind: "ok", noul: 0.79, choice: "editor_500", choiceProbability: 0.99 })).toEqual({ status: "review", editorId: 500 });
    expect(decide({ kind: "ok", noul: 0.95, choice: "editor_500", choiceProbability: 0.84 })).toEqual({ status: "review", editorId: 500 });
    expect(decide({ kind: "ok", noul: 0.5, choice: null, choiceProbability: null })).toEqual({ status: "review", editorId: null });
    expect(decide({ kind: "ok", noul: 0.49, choice: "editor_500", choiceProbability: 0.99 })).toEqual({ status: "unmatched", editorId: null });
  });
});

describe("rosterHash", () => {
  it("is order-independent and changes with a name", () => {
    const a = rosterHash(EDITORS);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(rosterHash([...EDITORS].reverse())).toBe(a);
    expect(rosterHash([{ id: 500, display_name: "Karan M" }, { id: 501, display_name: "Manish" }])).not.toBe(a);
  });
});

describe("classifyWorkspaceAdSets", () => {
  it("skips with no API key, before any database call", async () => {
    const fake = world();
    expect(await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: null, db: asDb(fake) })).toEqual({
      kind: "skipped",
      reason: "no_api_key",
    });
    expect(fake.calls).toEqual([]);
  });

  it("reads only ad sets of accounts with a saved token, so CSV-only names never reach TypeSafe", async () => {
    const fake = world({ adSets: [] });
    const fetchImpl = fetchReturning(() => reply(0.92, "editor_500", 0.9));
    await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: KEY, db: asDb(fake), fetchImpl });
    const reads = fake.calls.filter((c) => c.table === "ad_sets");
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) {
      expect(read.columns).toContain("campaigns!inner(meta_connections!inner(id))");
      expect(read.filters).toContainEqual({ method: "not", args: ["campaigns.meta_connections.access_token_secret_id", "is", null] });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("auto-links a confident match: ad_set scope, no product, role full, source auto_ai; caches and broadcasts", async () => {
    const fake = world();
    const fetchImpl = fetchReturning(() => reply(0.92, "editor_500", 0.9));
    const result = await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: KEY, db: asDb(fake), fetchImpl });
    expect(result).toEqual({
      kind: "ok",
      counts: { classified: 1, auto_linked: 1, review: 0, unmatched: 0, errors: 0, skipped: 0, remaining: 0 },
    });
    expect(linkInserts(fake)).toEqual([
      { workspace_id: WS, editor_id: 500, product_id: null, role: "full", scope: "ad_set", ad_set_id: 1, source: "auto_ai" },
    ]);
    expect(upserts(fake)).toEqual([
      expect.objectContaining({
        workspace_id: WS,
        ad_set_id: 1,
        ad_set_name: "Karan_Serum",
        roster_hash: rosterHash(EDITORS),
        status: "matched",
        suggested_editor_id: 500,
        noul_score: 0.92,
        choice_probability: 0.9,
        model: "jev-1.16.0",
      }),
    ]);
    expect(fake.broadcasts).toEqual([
      expect.objectContaining({ event: "metrics_updated", payload: expect.objectContaining({ source: "auto_link", ad_set_ids: [1] }) }),
    ]);
    expect(console.info).toHaveBeenCalledWith("[classify] auto-linked", { workspaceId: WS, adSetId: 1, editorId: 500 });
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain(KEY);
    // Every load is workspace-scoped.
    for (const call of fake.calls.filter((c) => c.op === "select")) {
      expect(call.filters).toContainEqual({ method: "eq", args: ["workspace_id", WS] });
    }
  });

  it("caches review (with the suggestion) and unmatched without linking or broadcasting", async () => {
    const fake = world({ adSets: [{ id: 1, campaign_id: 100, name: "K_Serum" }, { id: 2, campaign_id: 100, name: "Generic" }] });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) =>
        typeof init?.body === "string" && init.body.includes("K_Serum") ? reply(0.6, "editor_500", 0.7) : reply(0.1, null, null),
      );
    const result = await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: KEY, db: asDb(fake), fetchImpl });
    expect(result).toMatchObject({ kind: "ok", counts: { classified: 2, auto_linked: 0, review: 1, unmatched: 1 } });
    expect(linkInserts(fake)).toEqual([]);
    expect(fake.broadcasts).toEqual([]);
    const byId = new Map(upserts(fake).map((p) => [Reflect.get(Object(p), "ad_set_id"), p]));
    expect(byId.get(1)).toMatchObject({ status: "review", suggested_editor_id: 500 });
    expect(byId.get(2)).toMatchObject({ status: "unmatched", suggested_editor_id: null, choice_probability: null });
  });

  it("skips linked ad sets, linked campaigns and manually unlinked ad sets", async () => {
    const fake = world({
      adSets: [
        { id: 1, campaign_id: 100, name: "A" },
        { id: 2, campaign_id: 200, name: "B" },
        { id: 3, campaign_id: 100, name: "C" },
        { id: 4, campaign_id: 100, name: "D" },
      ],
      links: [
        { scope: "ad_set", campaign_id: null, ad_set_id: 1, unlinked_at: null },
        { scope: "campaign", campaign_id: 200, ad_set_id: null, unlinked_at: null },
        { scope: "ad_set", campaign_id: null, ad_set_id: 3, unlinked_at: "2026-12-20T00:00:00Z" },
        { scope: "campaign", campaign_id: 100, ad_set_id: null, unlinked_at: "2026-12-20T00:00:00Z" },
      ],
    });
    const fetchImpl = fetchReturning(() => reply(0.1, null, null));
    const result = await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: KEY, db: asDb(fake), fetchImpl });
    expect(result).toMatchObject({ kind: "ok", counts: { classified: 1, skipped: 3 } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(upserts(fake)).toEqual([expect.objectContaining({ ad_set_id: 4 })]);
  });

  it("uses the cache for the same name and roster, and re-asks after a rename, a roster change or an error", async () => {
    const hash = rosterHash(EDITORS);
    const adSets = [
      { id: 1, campaign_id: 100, name: "Same" },
      { id: 2, campaign_id: 100, name: "Renamed" },
      { id: 3, campaign_id: 100, name: "OldRoster" },
      { id: 4, campaign_id: 100, name: "Errored" },
    ];
    const cache = [
      { ad_set_id: 1, ad_set_name: "Same", roster_hash: hash, status: "unmatched" },
      { ad_set_id: 2, ad_set_name: "Before", roster_hash: hash, status: "review" },
      { ad_set_id: 3, ad_set_name: "OldRoster", roster_hash: "0".repeat(64), status: "unmatched" },
      { ad_set_id: 4, ad_set_name: "Errored", roster_hash: hash, status: "error" },
    ];
    const fake = world({ adSets, cache });
    const fetchImpl = fetchReturning(() => reply(0.1, null, null));
    const result = await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: KEY, db: asDb(fake), fetchImpl });
    expect(result).toMatchObject({ kind: "ok", counts: { classified: 3, skipped: 1 } });
    expect(upserts(fake).map((p) => Reflect.get(Object(p), "ad_set_id")).sort()).toEqual([2, 3, 4]);

    // A roster change (new editor) invalidates even the "Same" entry.
    const fake2 = world({ adSets: [{ id: 1, campaign_id: 100, name: "Same" }], cache, editors: [...EDITORS, { id: 502, display_name: "Riya" }] });
    const again = await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: KEY, db: asDb(fake2), fetchImpl });
    expect(again).toMatchObject({ kind: "ok", counts: { classified: 1, skipped: 0 } });
  });

  it("caches an API error as `error` and keeps going", async () => {
    const fake = world();
    const fetchImpl = fetchReturning(() => new Response("{}", { status: 401 }));
    const result = await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: KEY, db: asDb(fake), fetchImpl });
    expect(result).toMatchObject({ kind: "ok", counts: { classified: 0, errors: 1 } });
    expect(upserts(fake)).toEqual([expect.objectContaining({ status: "error", noul_score: null, suggested_editor_id: null })]);
    expect(linkInserts(fake)).toEqual([]);
  });

  it("does not link an ad set a person linked or unlinked while TypeSafe answered", async () => {
    const fake = world({ recheck: [{ id: 99 }] });
    const fetchImpl = fetchReturning(() => reply(0.95, "editor_500", 0.95));
    const result = await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: KEY, db: asDb(fake), fetchImpl });
    expect(result).toMatchObject({ kind: "ok", counts: { auto_linked: 0, skipped: 1 } });
    expect(linkInserts(fake)).toEqual([]);
    expect(fake.broadcasts).toEqual([]);
  });

  it("treats a unique-violation on insert as already linked", async () => {
    const fake = world({ insert: { data: null, error: { code: "23505", message: "dup" } } });
    const fetchImpl = fetchReturning(() => reply(0.95, "editor_500", 0.95));
    const result = await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: KEY, db: asDb(fake), fetchImpl });
    expect(result).toMatchObject({ kind: "ok", counts: { auto_linked: 0, skipped: 1 } });
    expect(upserts(fake)).toEqual([]);
  });

  it("caps a call at the limit and reports the rest as remaining, at most 5 requests in flight", async () => {
    const adSets = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, campaign_id: 100, name: `S${i + 1}` }));
    const fake = world({ adSets });
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return reply(0.1, null, null);
    });
    const result = await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: KEY, db: asDb(fake), fetchImpl, limit: 10 });
    expect(result).toMatchObject({ kind: "ok", counts: { classified: 10, remaining: 2 } });
    expect(peak).toBe(5);
  });

  it("does nothing without active editors", async () => {
    const fake = world({ editors: [] });
    const fetchImpl = fetchReturning(() => reply(0.9, null, null));
    const result = await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: KEY, db: asDb(fake), fetchImpl });
    expect(result).toMatchObject({ kind: "ok", counts: { classified: 0 } });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails cleanly when a load fails", async () => {
    const fake = createFakeSupabase({ respond: () => ({ data: null, error: { message: "boom" } }) });
    const result = await classifyWorkspaceAdSets({ workspaceId: WS, apiKey: KEY, db: asDb(fake) });
    expect(result).toEqual({ kind: "failed", message: "Could not load ad sets for classification." });
  });
});
