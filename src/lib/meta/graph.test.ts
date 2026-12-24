import { describe, expect, it } from "vitest";
import {
  createGraphClient,
  isReduceDataError,
  isTransientMetaError,
  MetaApiError,
  MIN_PAGE_LIMIT,
  TRANSIENT_RETRY_DELAYS_MS,
  withSmallerLimit,
} from "./graph";
import { insightsRange } from "./dates";

const TOKEN = "EAAB-test-token-not-real-0123456789";

function fakeFetch(responses: Array<{ status?: number; body: unknown; headers?: Record<string, string> }>) {
  const calls: URL[] = [];
  const impl: typeof fetch = async (input) => {
    calls.push(new URL(String(input)));
    const next = responses.shift();
    if (!next) throw new Error("unexpected call");
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: next.headers });
  };
  return { impl, calls };
}

describe("createGraphClient", () => {
  it("follows paging.next on graph.facebook.com and reports usage", async () => {
    const { impl, calls } = fakeFetch([
      {
        body: { data: [1, 2], paging: { next: "https://graph.facebook.com/v27.0/act_1/ads?after=x&access_token=old" } },
        headers: { "X-Ad-Account-Usage": '{"acc_id_util_pct":42}' },
      },
      { body: { data: [3] } },
    ]);
    const seen: number[] = [];
    const graph = createGraphClient({ accessToken: TOKEN, version: "v27.0", appSecret: "secret", fetchImpl: impl, onUsage: (u) => seen.push(u.maxUtilPct) });
    const pages: unknown[][] = [];
    for await (const page of graph.paginate("act_1/ads", { fields: "id" })) pages.push(page);
    expect(pages).toEqual([[1, 2], [3]]);
    expect(seen).toEqual([42]);
    expect(calls[1]?.searchParams.get("access_token")).toBe(TOKEN);
    expect(calls[0]?.searchParams.get("appsecret_proof")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("classifies Meta errors without leaking the token", async () => {
    const { impl } = fakeFetch([
      { status: 400, body: { error: { message: "User request limit reached", code: 17 } } },
      { status: 400, body: { error: { message: "Error validating access token", code: 190 } } },
    ]);
    const graph = createGraphClient({ accessToken: TOKEN, version: "v27.0", fetchImpl: impl });
    const throttled = await graph.get("act_1").catch((e: unknown) => e);
    expect(throttled).toBeInstanceOf(MetaApiError);
    expect(throttled instanceof MetaApiError && throttled.kind).toBe("throttle");
    const auth = await graph.get("act_1").catch((e: unknown) => e);
    expect(auth instanceof MetaApiError && auth.kind).toBe("auth");
    expect(String(auth instanceof Error ? auth.message : "")).not.toContain(TOKEN);
  });

  it("refuses paging links to other hosts", async () => {
    const { impl } = fakeFetch([{ body: { data: [], paging: { next: "https://evil.example/steal" } } }]);
    const graph = createGraphClient({ accessToken: TOKEN, version: "v27.0", fetchImpl: impl });
    await expect(async () => {
      for await (const page of graph.paginate("act_1/ads")) void page;
    }).rejects.toThrow(/non-Graph URL/);
  });
});

const REDUCE = { status: 500, body: { error: { message: "Please reduce the amount of data you're asking for, then retry your request", code: 1, type: "OAuthException" } } };

async function collectPages(graph: ReturnType<typeof createGraphClient>, params: Record<string, string | number>) {
  const pages: unknown[][] = [];
  for await (const page of graph.paginate("act_1/ads", params)) pages.push(page);
  return pages;
}

describe("paginate: Meta 'reduce the amount of data' (code 1)", () => {
  it("halves the limit and retries the same cursor, keeping earlier pages", async () => {
    const next = "https://graph.facebook.com/v27.0/act_1/ads?fields=id&limit=100&after=CURSOR_2";
    const { impl, calls } = fakeFetch([
      { body: { data: [1, 2], paging: { next } } },
      REDUCE, // page 2 at 100
      REDUCE, // page 2 at 50
      { body: { data: [3] } }, // page 2 at 25
    ]);
    const graph = createGraphClient({ accessToken: TOKEN, version: "v27.0", fetchImpl: impl });
    expect(await collectPages(graph, { fields: "id", limit: 100 })).toEqual([[1, 2], [3]]);
    expect(calls.map((u) => u.searchParams.get("limit"))).toEqual(["100", "100", "50", "25"]);
    expect(calls.slice(1).map((u) => u.searchParams.get("after"))).toEqual(["CURSOR_2", "CURSOR_2", "CURSOR_2"]);
    expect(calls.slice(1).every((u) => u.searchParams.get("fields") === "id" && u.searchParams.get("access_token") === TOKEN)).toBe(true);
  });

  it("retries the first page too, and succeeds at 50", async () => {
    const { impl, calls } = fakeFetch([REDUCE, { body: { data: [1] } }]);
    const graph = createGraphClient({ accessToken: TOKEN, version: "v27.0", fetchImpl: impl });
    expect(await collectPages(graph, { fields: "id", limit: 100 })).toEqual([[1]]);
    expect(calls.map((u) => u.searchParams.get("limit"))).toEqual(["100", "50"]);
  });

  it("throws the Meta error unchanged once the floor of 25 still fails, with no further calls", async () => {
    const { impl, calls } = fakeFetch([REDUCE, REDUCE, REDUCE]);
    const graph = createGraphClient({ accessToken: TOKEN, version: "v27.0", fetchImpl: impl });
    const error = await collectPages(graph, { fields: "id", limit: 100 }).catch((e: unknown) => e);
    expect(isReduceDataError(error)).toBe(true);
    expect(error instanceof MetaApiError && error.kind).toBe("other");
    expect(String(error instanceof Error ? error.message : "")).not.toContain(TOKEN);
    expect(calls.map((u) => u.searchParams.get("limit"))).toEqual(["100", "50", "25"]);
  });

  it("does not retry when no limit was sent (Graph's default is already the floor)", async () => {
    const { impl, calls } = fakeFetch([REDUCE]);
    const graph = createGraphClient({ accessToken: TOKEN, version: "v27.0", fetchImpl: impl });
    await expect(collectPages(graph, { fields: "id" })).rejects.toBeInstanceOf(MetaApiError);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["auth 190", { message: "Error validating access token", code: 190 }, "auth"],
    ["throttle 17", { message: "User request limit reached", code: 17 }, "throttle"],
    ["throttle 4", { message: "Application request limit reached", code: 4 }, "throttle"],
    ["throttle 80004", { message: "There have been too many calls to this ad-account", code: 80004 }, "throttle"],
    ["code 100", { message: "Invalid parameter", code: 100 }, "other"],
  ])("does not shrink and retry on %s", async (_label, error, kind) => {
    const { impl, calls } = fakeFetch([{ status: 400, body: { error } }]);
    const graph = createGraphClient({ accessToken: TOKEN, version: "v27.0", fetchImpl: impl, sleep: async () => undefined });
    const thrown = await collectPages(graph, { fields: "id", limit: 100 }).catch((e: unknown) => e);
    expect(thrown instanceof MetaApiError && thrown.kind).toBe(kind);
    expect(calls).toHaveLength(1);
  });

  it("get() never retries (only paginated edges shrink)", async () => {
    const { impl, calls } = fakeFetch([REDUCE]);
    const graph = createGraphClient({ accessToken: TOKEN, version: "v27.0", fetchImpl: impl });
    await expect(graph.get("act_1", { limit: 100 })).rejects.toBeInstanceOf(MetaApiError);
    expect(calls).toHaveLength(1);
  });

  it("matches the message case-insensitively", () => {
    const err = (message: string, code: number | null) =>
      new MetaApiError({ message, kind: "other", code, subcode: null, httpStatus: 500, usage: null });
    expect(isReduceDataError(err("PLEASE REDUCE THE AMOUNT OF DATA you're asking for", 1))).toBe(true);
    expect(isReduceDataError(err("Please reduce the amount of data", null))).toBe(false);
    expect(isReduceDataError(new Error("reduce the amount of data"))).toBe(false);
  });
});

describe("withSmallerLimit", () => {
  const url = (limit?: string) => new URL(`https://graph.facebook.com/v27.0/act_1/ads?after=A${limit === undefined ? "" : `&limit=${limit}`}`);

  it.each([
    ["500", "250"],
    ["100", "50"],
    ["50", "25"],
    ["40", "25"],
  ])("halves %s to %s and keeps the cursor", (from, to) => {
    const smaller = withSmallerLimit(url(from));
    expect(smaller?.searchParams.get("limit")).toBe(to);
    expect(smaller?.searchParams.get("after")).toBe("A");
  });

  it.each([[String(MIN_PAGE_LIMIT)], ["10"], ["abc"], [undefined]])("returns null at or below the floor (%s)", (limit) => {
    expect(withSmallerLimit(url(limit))).toBeNull();
  });
});

describe("insightsRange", () => {
  const now = new Date("2026-12-18T20:00:00Z");
  it("uses the ad account's time zone for today", () => {
    expect(insightsRange({ mode: "hot", now, timeZone: "Asia/Kolkata", settlingDays: 7 })).toEqual({ since: "2026-12-19", until: "2026-12-19" });
    expect(insightsRange({ mode: "hot", now, timeZone: "America/Los_Angeles", settlingDays: 7 })).toEqual({ since: "2026-12-18", until: "2026-12-18" });
  });
  it("backfills the attribution window", () => {
    expect(insightsRange({ mode: "backfill", now, timeZone: null, settlingDays: 7 })).toEqual({ since: "2026-12-11", until: "2026-12-18" });
  });
});

describe("transient Meta failures", () => {
  const UNKNOWN = { status: 500, body: { error: { message: "An unknown error occurred", code: 1, type: "OAuthException", is_transient: true } } };
  const client = (impl: typeof fetch, waits: number[]) =>
    createGraphClient({
      accessToken: TOKEN,
      version: "v27.0",
      fetchImpl: impl,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });

  it("retries 'An unknown error occurred' twice after 1s and 3s, and keeps the same URL", async () => {
    const { impl, calls } = fakeFetch([UNKNOWN, UNKNOWN, { body: { data: [1] } }]);
    const waits: number[] = [];
    expect(await collectPages(client(impl, waits), { fields: "id", limit: 100 })).toEqual([[1]]);
    expect(waits).toEqual([1_000, 3_000]);
    expect(TRANSIENT_RETRY_DELAYS_MS).toEqual([1_000, 3_000]);
    expect(calls.map((u) => u.searchParams.get("limit"))).toEqual(["100", "100", "100"]);
  });

  it("gives up after 2 retries and throws Meta's error without the token", async () => {
    const { impl, calls } = fakeFetch([UNKNOWN, UNKNOWN, UNKNOWN]);
    const waits: number[] = [];
    const error = await collectPages(client(impl, waits), { fields: "id" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MetaApiError);
    expect(error instanceof MetaApiError && error.transient).toBe(true);
    expect(String(error instanceof Error ? error.message : "")).not.toContain(TOKEN);
    expect(calls).toHaveLength(3);
    expect(waits).toEqual([1_000, 3_000]);
  });

  it("get() retries too", async () => {
    const { impl, calls } = fakeFetch([{ status: 503, body: {} }, { body: { id: "1" } }]);
    await expect(client(impl, []).get("act_1")).resolves.toEqual({ id: "1" });
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["code 1 unknown error (HTTP 400)", { status: 400, body: { error: { message: "An unknown error occurred", code: 1 } } }],
    ["code 2", { status: 400, body: { error: { message: "Service temporarily unavailable", code: 2 } } }],
    ["is_transient on another code", { status: 400, body: { error: { message: "Try again", code: 99, is_transient: true } } }],
    ["HTTP 502 without a Graph error", { status: 502, body: {} }],
  ])("retries %s", async (_label, failure) => {
    const { impl, calls } = fakeFetch([failure, { body: { data: [] } }]);
    expect(await collectPages(client(impl, []), {})).toEqual([[]]);
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["auth 190", { status: 500, body: { error: { message: "Error validating access token", code: 190, is_transient: true } } }],
    ["throttle 17", { status: 500, body: { error: { message: "User request limit reached", code: 17 } } }],
    ["throttle 4", { status: 400, body: { error: { message: "Application request limit reached", code: 4 } } }],
    ["throttle 80004", { status: 400, body: { error: { message: "Too many calls to this ad-account", code: 80004 } } }],
    ["permission 10", { status: 500, body: { error: { message: "Permission denied", code: 10 } } }],
    ["code 100", { status: 400, body: { error: { message: "Invalid parameter", code: 100 } } }],
  ])("never retries %s", async (_label, failure) => {
    const { impl, calls } = fakeFetch([failure]);
    const waits: number[] = [];
    await expect(collectPages(client(impl, waits), {})).rejects.toBeInstanceOf(MetaApiError);
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it("shrinks (not waits) on 'reduce the amount of data', even at HTTP 500", async () => {
    const { impl, calls } = fakeFetch([REDUCE, { body: { data: [1] } }]);
    const waits: number[] = [];
    expect(await collectPages(client(impl, waits), { limit: 100 })).toEqual([[1]]);
    expect(waits).toEqual([]);
    expect(calls.map((u) => u.searchParams.get("limit"))).toEqual(["100", "50"]);
    expect(isTransientMetaError(new MetaApiError({ message: "Please reduce the amount of data", kind: "other", code: 1, subcode: null, httpStatus: 500, usage: null }))).toBe(false);
  });

  it("does not retry our own timeout or network errors", async () => {
    let calls = 0;
    const impl: typeof fetch = async () => {
      calls += 1;
      throw new TypeError("fetch failed");
    };
    await expect(client(impl, []).get("act_1")).rejects.toBeInstanceOf(MetaApiError);
    expect(calls).toBe(1);
  });
});
