import { describe, expect, it } from "vitest";
import { asDb, createFakeSupabase, ok, type FakeResult } from "@/test/fake-supabase";
import { filters } from "@/app/(workspace)/_analytics/model";
import { filterQuery, leaderboardQuery } from "@/app/(workspace)/_leaderboard/model";
import { loadLeaderboard, loadOwnerScoreboard } from "./load";
import { defaultLeaderboardQuery, defaultOwnerQuery, parseLeaderboardQuery, parseOwnerQuery } from "./query";

const NOW = new Date("2026-12-25T23:30:00Z");
const TODAY = "2026-12-25";
const WS = 10;

function setup(result: FakeResult) {
  const fake = createFakeSupabase({ respond: () => result });
  return { fake, supabase: asDb(fake) };
}
const refused = (code: string, hint?: string): FakeResult => ({ data: null, error: { code, message: "db secret detail", hint } });

const board = { date_from: "2026-12-19", date_to: TODAY, role: null, attribution_settling: false, editors: [], top_creatives: [] };
const scoreboard = {
  workspace_id: WS,
  date_from: "2026-11-26",
  date_to: TODAY,
  product_id: null,
  role: null,
  currency: "USD",
  settling_since: null,
  attribution_settling: false,
  team_totals: {
    ads_count: 0,
    editors_count: 0,
    spend: 0,
    impressions: 0,
    purchases: 0,
    purchase_value: 0,
    roas: null,
    cpa: null,
    hook_rate_pct: null,
    hold_rate_pct: null,
    outbound_ctr_pct: null,
    lp_atc_rate_pct: null,
    outbound_cpc: null,
    cpm: null,
  },
  editors: [],
};

async function failure(result: { kind: "ok" } | { kind: "error"; response: Response }) {
  if (result.kind === "ok") throw new Error("expected an error");
  return { status: result.response.status, body: await result.response.text() };
}

describe("loadLeaderboard", () => {
  it("asks the RPC for the period and returns the checked board", async () => {
    const { fake, supabase } = setup(ok(board));
    expect(await loadLeaderboard({ supabase, workspaceId: WS, query: defaultLeaderboardQuery(NOW) })).toEqual({ kind: "ok", leaderboard: board });
    expect(fake.calls.map(({ table, payload }) => ({ table, payload }))).toEqual([
      { table: "get_workspace_leaderboard", payload: { p_workspace_id: WS, p_date_from: "2026-12-19", p_date_to: TODAY } },
    ]);
  });

  it("sends the role filter only when there is one", async () => {
    const { fake, supabase } = setup(ok(board));
    await loadLeaderboard({ supabase, workspaceId: WS, query: { ...defaultLeaderboardQuery(NOW), role: "hook" } });
    expect(fake.calls[0]?.payload).toMatchObject({ p_role: "hook" });
  });

  it("refuses a payload with a financial key without repeating it", async () => {
    const { supabase } = setup(ok({ ...board, spend: 98765 }));
    const { status, body } = await failure(await loadLeaderboard({ supabase, workspaceId: WS, query: defaultLeaderboardQuery(NOW) }));
    expect(status).toBe(500);
    expect(body).not.toMatch(/spend|98765/);
  });

  it.each([
    ["P0002", undefined, 404],
    ["22023", "invalid_period", 400],
    ["22023", "mixed_currencies", 500], // never hints at money to an editor
    ["XX000", undefined, 500],
  ])("maps the database error %s (%s) to %i", async (code, hint, expected) => {
    const { supabase } = setup(refused(code, hint));
    const { status, body } = await failure(await loadLeaderboard({ supabase, workspaceId: WS, query: defaultLeaderboardQuery(NOW) }));
    expect(status).toBe(expected);
    expect(body).not.toMatch(/secret|currenc/);
  });
});

describe("loadOwnerScoreboard", () => {
  it("asks the RPC for the period and returns the checked scoreboard", async () => {
    const { fake, supabase } = setup(ok(scoreboard));
    expect(await loadOwnerScoreboard({ supabase, workspaceId: WS, query: defaultOwnerQuery(NOW) })).toEqual({ kind: "ok", scoreboard });
    expect(fake.calls.map(({ table, payload }) => ({ table, payload }))).toEqual([
      { table: "get_owner_scoreboard", payload: { p_workspace_id: WS, p_date_from: "2026-11-26", p_date_to: TODAY } },
    ]);
  });

  it("sends the product and role filters", async () => {
    const { fake, supabase } = setup(ok(scoreboard));
    await loadOwnerScoreboard({ supabase, workspaceId: WS, query: { ...defaultOwnerQuery(NOW), productId: 7, role: "cta" } });
    expect(fake.calls[0]?.payload).toMatchObject({ p_product_id: 7, p_role: "cta" });
  });

  it.each([
    ["42501", undefined, 403],
    ["22023", "mixed_currencies", 422],
    ["XX000", undefined, 500],
  ])("maps the database error %s (%s) to %i", async (code, hint, expected) => {
    const { supabase } = setup(refused(code, hint));
    const { status, body } = await failure(await loadOwnerScoreboard({ supabase, workspaceId: WS, query: defaultOwnerQuery(NOW) }));
    expect(status).toBe(expected);
    expect(body).not.toContain("secret");
  });

  it("answers 500 for an unexpected payload", async () => {
    const { supabase } = setup(ok({ ...scoreboard, surprise: 1 }));
    expect((await failure(await loadOwnerScoreboard({ supabase, workspaceId: WS, query: defaultOwnerQuery(NOW) }))).status).toBe(500);
  });
});

/** The page's first request and the server's default must be the same question, or the page would show the wrong period. */
describe("default queries match the pages' first request", () => {
  it("leaderboard: an empty query string, the last 7 days", () => {
    const first = leaderboardQuery(new URLSearchParams());
    expect(first.toString()).toBe("");
    expect(filterQuery({ preset: "7d", from: "", to: "", role: "" }, TODAY).toString()).toBe("");
    expect(parseLeaderboardQuery(first, NOW)).toEqual({ kind: "ok", query: defaultLeaderboardQuery(NOW) });
  });

  it("financial view: explicit dates, the last 30 days", () => {
    const first = filters(new URLSearchParams(), TODAY);
    expect(first.toString()).toBe("from=2026-11-26&to=2026-12-25");
    expect(parseOwnerQuery(first)).toEqual({ kind: "ok", query: defaultOwnerQuery(NOW) });
  });
});
