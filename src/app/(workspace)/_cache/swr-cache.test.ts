import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchReport } from "../_analytics/use-data";
import { watchLeaderboard } from "../_leaderboard/model";
import { api } from "../_manage/shared";
import { metricsUpdatedEvent } from "../shell";
import { workspaceVerificationGate } from "../workspace-guard.model";
import {
  buildCacheKey,
  isAccessLossStatus,
  workspaceCache,
  WorkspaceSwrCache,
  type CacheScope,
} from "./swr-cache";

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  workspaceCache.clearAll();
  workspaceCache.setActiveScope(null);
  workspaceVerificationGate.markVerified();
});

afterEach(() => {
  vi.useRealTimers();
  workspaceCache.clearAll();
  workspaceCache.setActiveScope(null);
  workspaceVerificationGate.markVerified();
  vi.unstubAllGlobals();
});

describe("WorkspaceSwrCache", () => {
  it("isolates cached entries strictly by (userId, workspaceId, role, key)", () => {
    const cache = new WorkspaceSwrCache();
    const ownerWs1: CacheScope = { userId: "u1", workspaceId: 1, role: "owner" };
    const editorWs1: CacheScope = { userId: "u1", workspaceId: 1, role: "editor" };
    const ownerWs2: CacheScope = { userId: "u1", workspaceId: 2, role: "owner" };
    const otherUser: CacheScope = { userId: "u2", workspaceId: 1, role: "owner" };

    cache.seed(ownerWs1, "/leaderboard", { secret: "owner-ws1" });

    expect(cache.get(ownerWs1, "/leaderboard")?.data).toEqual({ secret: "owner-ws1" });
    expect(cache.get(editorWs1, "/leaderboard")).toBeNull();
    expect(cache.get(ownerWs2, "/leaderboard")).toBeNull();
    expect(cache.get(otherUser, "/leaderboard")).toBeNull();
    expect(buildCacheKey(ownerWs1, "k")).not.toBe(buildCacheKey(editorWs1, "k"));
  });

  it("tracks stale time and evicts entries past maxAgeMs", () => {
    let clock = 1_000;
    const cache = new WorkspaceSwrCache({ staleTimeMs: 10_000, maxAgeMs: 60_000, now: () => clock });
    const scope: CacheScope = { userId: "u1", workspaceId: 5, role: "owner" };

    cache.seed(scope, "overview", { total: 42 });
    expect(cache.get(scope, "overview")).toEqual({
      data: { total: 42 },
      updatedAt: 1_000,
      stale: false,
    });

    clock += 15_000;
    expect(cache.get(scope, "overview")).toEqual({
      data: { total: 42 },
      updatedAt: 1_000,
      stale: true,
    });

    clock += 50_000;
    expect(cache.get(scope, "overview")).toBeNull();
  });

  it("deduplicates concurrent in-flight requests and only aborts when all callers abort", async () => {
    const cache = new WorkspaceSwrCache();
    const scope: CacheScope = { userId: "u1", workspaceId: 5, role: "owner" };
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (value: { ok: true }) => void;

    const fetcher = vi.fn((signal: AbortSignal) => {
      capturedSignal = signal;
      return new Promise<{ ok: true }>((resolve) => {
        resolveFetch = resolve;
      });
    });

    const c1 = new AbortController();
    const c2 = new AbortController();

    const p1 = cache.fetch({ scope, key: "k", fetcher, signal: c1.signal });
    const p2 = cache.fetch({ scope, key: "k", fetcher, signal: c2.signal });

    expect(fetcher).toHaveBeenCalledTimes(1);

    // Aborting caller 1 must not abort the shared request while caller 2 is still waiting.
    c1.abort();
    await expect(p1).rejects.toThrow(/Aborted/);
    expect(capturedSignal?.aborted).toBe(false);

    resolveFetch({ ok: true });
    await expect(p2).resolves.toEqual({ ok: true });
    expect(cache.get(scope, "k")?.data).toEqual({ ok: true });
  });

  it("clears cache on scope change (workspace, role, or sign-out) and prevents late writes", async () => {
    const cache = new WorkspaceSwrCache();
    const scopeA: CacheScope = { userId: "u1", workspaceId: 1, role: "owner" };
    const scopeB: CacheScope = { userId: "u1", workspaceId: 2, role: "owner" };
    cache.setActiveScope(scopeA);

    let resolveLate!: (value: string) => void;
    const inflight = cache.fetch({
      scope: scopeA,
      key: "report",
      fetcher: () => new Promise<string>((resolve) => { resolveLate = resolve; }),
    });

    // Switch workspace while request is still in flight.
    cache.setActiveScope(scopeB);
    expect(cache.size).toBe(0);

    resolveLate("stale-from-A");
    await inflight;
    expect(cache.get(scopeA, "report")).toBeNull();
    expect(cache.size).toBe(0);
  });

  it("identifies 401/403/404 as access-loss statuses", () => {
    expect(isAccessLossStatus(401)).toBe(true);
    expect(isAccessLossStatus(403)).toBe(true);
    expect(isAccessLossStatus(404)).toBe(true);
    expect(isAccessLossStatus(402)).toBe(false);
    expect(isAccessLossStatus(500)).toBe(false);
  });

  it("is a complete no-op on the server (typeof window === 'undefined')", async () => {
    vi.unstubAllGlobals();
    expect(typeof window).toBe("undefined");

    const ssrCache = new WorkspaceSwrCache();
    const scope: CacheScope = { userId: "u1", workspaceId: 5, role: "owner" };

    ssrCache.setActiveScope(scope);
    expect(ssrCache.getActiveScope()).toBeNull();
    expect(ssrCache.seed(scope, "k", { secret: 1 })).toBe(false);
    expect(ssrCache.seedIfAbsent(scope, "k", { secret: 1 })).toBe(false);
    expect(ssrCache.get(scope, "k")).toBeNull();
    expect(ssrCache.size).toBe(0);

    const fetched = await ssrCache.fetch({
      scope,
      key: "k",
      fetcher: async () => ({ secret: 2 }),
    });
    expect(fetched).toEqual({ secret: 2 });
    expect(ssrCache.size).toBe(0);
    expect(ssrCache.get(scope, "k")).toBeNull();
  });

  it("never overwrites a newer client cache entry when seeding with ifAbsent or an older seededAt", () => {
    let clock = 10_000;
    const cache = new WorkspaceSwrCache({ now: () => clock });
    const scope: CacheScope = { userId: "u1", workspaceId: 5, role: "owner" };

    // Client already cached fresh data at t=10_000.
    expect(cache.seed(scope, "board", { version: "client-fresh" })).toBe(true);

    // Late SSR seed with ifAbsent must not clobber existing client entry.
    expect(cache.seedIfAbsent(scope, "board", { version: "ssr-old" })).toBe(false);
    expect(cache.get(scope, "board")?.data).toEqual({ version: "client-fresh" });

    // Older seededAt timestamp must not clobber newer entry.
    expect(cache.seed(scope, "board", { version: "older" }, { seededAt: 9_000 })).toBe(false);
    expect(cache.get(scope, "board")?.data).toEqual({ version: "client-fresh" });

    // Newer seededAt timestamp is allowed when ifAbsent is false.
    clock = 12_000;
    expect(cache.seed(scope, "board", { version: "newer" }, { seededAt: 12_000 })).toBe(true);
    expect(cache.get(scope, "board")?.data).toEqual({ version: "newer" });
  });
});

describe("SWR loader integration", () => {
  it("skips redundant network fetches on fresh cache hits (<30s), revalidates when stale, and clears on 403", async () => {
    vi.useFakeTimers();
    const target = new EventTarget();
    vi.stubGlobal("window", target);

    const scope: CacheScope = { userId: "u1", workspaceId: 7, role: "owner" };
    workspaceCache.setActiveScope(scope);
    const url = "/api/workspaces/7/leaderboard";
    const cachedBoard = { period: "7d", editors: [], creatives: [] };
    const freshBoard = { period: "7d", editors: [{ id: 1 }], creatives: [] };
    workspaceCache.seed(scope, url, cachedBoard);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ leaderboard: freshBoard }, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ error: { code: "forbidden" } }, { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);

    // 1. Fresh cache hit (< 30s): immediate render, ZERO network requests.
    const freshStates: unknown[] = [];
    const stopFresh = watchLeaderboard(7, url, (state) => freshStates.push(state));
    expect(freshStates[0]).toEqual({ key: url, data: cachedBoard });
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchMock).toHaveBeenCalledTimes(0);
    stopFresh();

    // 2. Stale cache hit (>= 30s): immediate render + background revalidation.
    vi.advanceTimersByTime(31_000);
    const states: unknown[] = [];
    const stop = watchLeaderboard(7, url, (state) => states.push(state));
    expect(states[0]).toEqual({ key: url, data: cachedBoard });

    await vi.advanceTimersByTimeAsync(10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).toEqual({ key: url, data: freshBoard });

    // 3. metrics_updated invalidates cache and forces a fresh fetch; 403 clears cache completely.
    target.dispatchEvent(new CustomEvent(metricsUpdatedEvent, { detail: { workspaceId: 7 } }));
    await vi.advanceTimersByTimeAsync(10);
    expect(workspaceCache.size).toBe(0);
    expect(states.at(-1)).toMatchObject({ key: url, error: expect.stringContaining("Access has changed") });
    stop();
  });

  it("serves stale cached report immediately in watchReport and clears cache on 401", async () => {
    vi.useFakeTimers();
    const target = new EventTarget();
    vi.stubGlobal("window", target);

    const scope: CacheScope = { userId: "u1", workspaceId: 4, role: "owner" };
    workspaceCache.setActiveScope(scope);
    const url = "/api/workspaces/4/scoreboard";
    workspaceCache.seed(scope, url, { scoreboard: { cached: true } }, { seededAt: Date.now() - 35_000 });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ error: { code: "unauthorized" } }, { status: 401 })),
    );

    const states: unknown[] = [];
    const stop = watchReport(4, url, (s) => states.push(s));

    expect(states[0]).toEqual({ key: url, data: { scoreboard: { cached: true } } });
    await vi.advanceTimersByTimeAsync(10);
    expect(workspaceCache.size).toBe(0);
    expect(states.at(-1)).toMatchObject({ key: url, error: expect.stringContaining("Access has changed") });
    stop();
  });

  it("gates mutations while workspace verification is pending and invalidates workspace cache on write", async () => {
    const scope: CacheScope = { userId: "u1", workspaceId: 9, role: "owner" };
    workspaceCache.setActiveScope(scope);
    workspaceCache.seed(scope, "/api/workspaces/9/leaderboard", { ok: true });

    let finishVerify!: (ok: boolean) => void;
    workspaceVerificationGate.markPending(new Promise<boolean>((resolve) => { finishVerify = resolve; }));

    const fetchMock = vi.fn().mockResolvedValue(Response.json({ saved: true }, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const pendingMutation = api("/api/workspaces/9/settings", "PATCH", { target_roas: 3 });
    await Promise.resolve();
    // Mutation must not fire while verification is still pending.
    expect(fetchMock).not.toHaveBeenCalled();

    finishVerify(true);
    await expect(pendingMutation).resolves.toEqual({ saved: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Successful mutation invalidated workspace 9 cache.
    expect(workspaceCache.get(scope, "/api/workspaces/9/leaderboard")).toBeNull();

    // Blocked verification prevents mutation from ever reaching fetch.
    workspaceVerificationGate.markBlocked();
    await expect(api("/api/workspaces/9/settings", "PATCH", { target_roas: 4 })).rejects.toThrow(
      /Could not verify your active workspace/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
