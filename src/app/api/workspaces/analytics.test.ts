import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, fail, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";

const state = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => state.user?.client,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => state.admin?.client,
}));

const scoreboard = await import("./[workspaceId]/scoreboard/route");
const editorPerformance = await import("./[workspaceId]/editors/[editorId]/performance/route");
const myPerformance = await import("./[workspaceId]/my-performance/route");

const WS = 10;
const PERIOD = "from=2026-11-01&to=2026-11-30";

type Role = "owner" | "admin" | "editor" | null;
type Handler = (call: FakeCall) => FakeResult | undefined;

const eqValue = (call: FakeCall | undefined, column: string): unknown =>
  call?.filters.find((f) => f.method === "eq" && f.args[0] === column)?.args[1];

const pgError = (code: string, hint?: string): FakeResult => ({ data: null, error: { code, message: "db error", hint } });

function signIn({ role = "owner", handle = () => undefined }: { role?: Role; handle?: Handler } = {}) {
  state.user = createFakeSupabase({
    respond: (call) => {
      if (call.table === "workspace_members" && call.columns === "role") {
        return ok(role !== null && eqValue(call, "workspace_id") === WS ? { role } : null);
      }
      return handle(call) ?? ok(null);
    },
  });
  return state.user;
}

const get = (path: string) => new NextRequest(`http://localhost/api/workspaces${path}`);
const ctx = <P extends Record<string, string>>(params: P) => ({ params: Promise.resolve(params) });
const ws = (workspaceId: string | number = WS) => ctx({ workspaceId: String(workspaceId) });
const rpcCalls = (client: FakeClient) => client.calls.filter((c) => c.op === "rpc");

// ---------------------------------------------------------------------------
// RPC payloads, shaped like the migration's jsonb
// ---------------------------------------------------------------------------

/** No approved brief in the period: Operations Score NULL, Overall = Creative. */
const noOperations = {
  completed_briefs: 0,
  avg_revisions: null,
  first_pass_approval_rate_pct: null,
  avg_response_hours: null,
  avg_creation_hours: null,
  avg_revision_hours: null,
  on_time_delivery_rate_pct: null,
};

const operations = {
  completed_briefs: 3,
  avg_revisions: 0.6667,
  first_pass_approval_rate_pct: 66.67,
  avg_response_hours: 4,
  avg_creation_hours: 26,
  avg_revision_hours: 9,
  on_time_delivery_rate_pct: 50,
};

const rollup = (overrides: Record<string, unknown> = {}) => ({
  editor_id: 1,
  display_name: "Ava",
  level: "editor",
  avatar_url: "https://cdn.example.com/ava.png",
  is_active: true,
  ads_count: 4,
  spend: 500,
  impressions: 27000,
  purchases: 9,
  purchase_value: 1000,
  editor_roas: 2,
  target_achievement_pct: 80,
  cpa: 55.5556,
  hook_rate_pct: 30.3704,
  hold_rate_pct: 23.1707,
  outbound_ctr_pct: 1,
  lp_atc_rate_pct: 30,
  outbound_cpc: 1.8519,
  cpm: 18.5185,
  total_units: 3,
  qualified_units: 2,
  winning_units: 1,
  win_rate_pct: 50,
  winning_spend: 250,
  is_low_data: false,
  low_data: { spend: false, hook: false, hold: false, tier: false },
  operations: noOperations,
  approved_videos: 0,
  creative_score: 91.9,
  operations_score: null,
  volume_score: null,
  overall_score: 91.9,
  matrix_quadrant: null,
  tier: "strong",
  rank: 1,
  ...overrides,
});

/** An editor with no delivery: every ratio NULL, unranked, insufficient data. */
const emptyRollup = rollup({
  editor_id: 3,
  display_name: "Cal",
  ads_count: 0,
  spend: 0,
  impressions: 0,
  purchases: 0,
  purchase_value: 0,
  editor_roas: null,
  target_achievement_pct: null,
  cpa: null,
  hook_rate_pct: null,
  hold_rate_pct: null,
  outbound_ctr_pct: null,
  lp_atc_rate_pct: null,
  outbound_cpc: null,
  cpm: null,
  total_units: 0,
  qualified_units: 0,
  winning_units: 0,
  win_rate_pct: null,
  winning_spend: 0,
  is_low_data: true,
  low_data: { spend: true, hook: true, hold: true, tier: true },
  creative_score: null,
  overall_score: null,
  tier: "insufficient_data",
  rank: null,
});

const header = {
  workspace_id: WS,
  date_from: "2026-11-01",
  date_to: "2026-11-30",
  product_id: null,
  role: null,
  currency: "USD",
  settling_since: "2026-12-12",
  attribution_settling: false,
};

const scoreboardPayload = {
  ...header,
  team_totals: {
    ads_count: 5,
    editors_count: 2,
    spend: 600,
    impressions: 31000,
    purchases: 10,
    purchase_value: 1300,
    roas: 2.1667,
    cpa: 60,
    hook_rate_pct: 31.6129,
    hold_rate_pct: 25,
    outbound_ctr_pct: 1.0323,
    lp_atc_rate_pct: 30,
    outbound_cpc: 1.875,
    cpm: 19.3548,
  },
  editors: [rollup(), emptyRollup],
};

const point = { of_impressions_pct: 12.5, of_3s_views_pct: 40 };
const unit = (overrides: Record<string, unknown> = {}) => ({
  creative_unit_key: "v:vid1",
  video_id: "vid1",
  thumbnail_url: "https://cdn.example.test/a1.jpg",
  ad_name: "A1",
  video_length_sec: 30,
  short_video_flag: false,
  roles: ["hook", "body"],
  products: [{ product_id: 1, name: "Serum" }],
  ads: [
    {
      ad_id: 101,
      meta_ad_id: "120001",
      name: "A1",
      effective_status: "ACTIVE",
      campaign_id: 1,
      campaign_name: "Campaign",
      ad_set_id: 11,
      ad_set_name: "Set 1",
    },
  ],
  spend: 250,
  impressions: 22000,
  purchases: 7,
  purchase_value: 700,
  roas: 2.8,
  target_achievement_pct: 100,
  cpa: 35.7143,
  hook_rate_pct: 28.1818,
  hold_rate_pct: 25.8065,
  outbound_ctr_pct: 0.9545,
  lp_atc_rate_pct: 30,
  outbound_cpc: 1.1905,
  cpm: 11.3636,
  retention: { p25: point, p50: point, p75: point, p95: point, p100: { of_impressions_pct: null, of_3s_views_pct: null } },
  avg_watch_time_sec: 8,
  quality_ranking: "ABOVE_AVERAGE",
  engagement_rate_ranking: null,
  conversion_rate_ranking: null,
  is_qualified: true,
  is_winner: true,
  last_date: "2026-11-03",
  attribution_settling: false,
  diagnostic_tag: "fix_hook",
  ...overrides,
});

const detailPayload = {
  ...header,
  editor: rollup(),
  units: [
    unit(),
    unit({ creative_unit_key: "v:vid4", video_id: "vid4", video_length_sec: 10, short_video_flag: true, diagnostic_tag: "fix_body" }),
    unit({
      creative_unit_key: "a:103",
      video_id: null,
      thumbnail_url: null,
      video_length_sec: null,
      products: null,
      impressions: 0,
      hook_rate_pct: null,
      cpa: null,
      is_qualified: false,
      is_winner: false,
      diagnostic_tag: "low_data",
    }),
  ],
};

const myPayload = {
  editor_id: 1,
  display_name: "Ava",
  level: "intern",
  avatar_url: null,
  date_from: "2026-11-01",
  date_to: "2026-11-30",
  settling_since: "2026-12-12",
  attribution_settling: false,
  hook_rate_pct: 30.3704,
  hold_rate_pct: 23.1707,
  win_rate_pct: 50,
  total_units: 3,
  approved_videos: 0,
  creative_score: 91.9,
  operations_score: null,
  volume_score: null,
  overall_score: 91.9,
  low_data: { hook: false, hold: false },
  operations: noOperations,
  videos: [
    {
      creative_unit_key: "v:vid1",
      thumbnail_url: "https://cdn.example.test/a1.jpg",
      ad_name: "A1",
      roles: ["hook", "body"],
      hook_rate_pct: 28.1818,
      hold_rate_pct: 25.8065,
      short_video_flag: false,
      attribution_settling: false,
      diagnostic_tag: "fix_hook",
    },
    {
      creative_unit_key: "v:vid4",
      thumbnail_url: null,
      ad_name: "A4",
      roles: ["hook"],
      hook_rate_pct: 40,
      hold_rate_pct: 15,
      short_video_flag: true,
      attribution_settling: true,
      diagnostic_tag: "fix_body",
    },
    {
      creative_unit_key: "v:vid5",
      thumbnail_url: null,
      ad_name: "A5",
      roles: ["hook"],
      hook_rate_pct: 40,
      hold_rate_pct: 37.5,
      short_video_flag: false,
      attribution_settling: false,
      diagnostic_tag: "strong_craft",
    },
  ],
};

/** Every object key anywhere in a JSON value. */
function allKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(allKeys);
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, entry]) => [key, ...allKeys(entry)]);
  }
  return [];
}

const FINANCIAL_KEY = /spend|purchase|roas|cpa|cpc|cpm|target_achievement|actions|action_values|revenue|value/;

const respondRpc = (name: string, result: FakeResult): Handler => (call) => (call.op === "rpc" && call.table === name ? result : undefined);

// ---------------------------------------------------------------------------

const OWNER_ROUTES: { name: string; call: (workspaceId?: string | number, query?: string) => Promise<Response> }[] = [
  { name: "GET scoreboard", call: (w, q = PERIOD) => scoreboard.GET(get(`/x/scoreboard?${q}`), ws(w)) },
  {
    name: "GET editor performance",
    call: (w, q = PERIOD) =>
      editorPerformance.GET(get(`/x/editors/1/performance?${q}`), ctx({ workspaceId: String(w ?? WS), editorId: "1" })),
  },
];
/** These check the role before the RPC. The scoreboard runs both at once (see "GET scoreboard: access"). */
const CHECK_FIRST = (route: { name: string }) => route.name !== "GET scoreboard";
const ALL_ROUTES = [
  ...OWNER_ROUTES,
  { name: "GET my-performance", call: (w?: string | number, q = PERIOD) => myPerformance.GET(get(`/x/my-performance?${q}`), ws(w)) },
];

beforeEach(() => {
  state.admin = createFakeSupabase({ respond: () => ok([]) });
});

describe("RBAC on the analytics routes", () => {
  it.each(ALL_ROUTES)("$name: 401 without a session", async ({ call }) => {
    state.user = createFakeSupabase({ respond: () => ok(null), userId: null });
    expect((await call()).status).toBe(401);
  });

  it.each(ALL_ROUTES.filter(CHECK_FIRST))("$name: 404 for a non-member and for another workspace, without calling the RPC", async ({ call }) => {
    const outsider = signIn({ role: null });
    expect((await call()).status).toBe(404);
    expect(rpcCalls(outsider)).toEqual([]);

    const owner = signIn({ role: "owner" });
    expect((await call(20)).status).toBe(404);
    expect(rpcCalls(owner)).toEqual([]);
  });

  it.each(ALL_ROUTES)("$name: 404 for a malformed workspace id, before any query", async ({ call }) => {
    const user = signIn();
    expect((await call("abc")).status).toBe(404);
    expect(user.calls).toEqual([]);
  });

  it.each(OWNER_ROUTES.filter(CHECK_FIRST))("$name: 403 for an editor, with no database reads past the role check", async ({ call }) => {
    const user = signIn({ role: "editor" });
    const response = await call();
    expect(response.status).toBe(403);
    expect(user.calls.map((c) => `${c.op} ${c.table}`)).toEqual(["select workspace_members"]);
    expect(JSON.stringify(await response.json())).not.toMatch(/spend|roas/);
  });

  it.each(OWNER_ROUTES)("$name: the RPC's own 42501 also maps to 403", async ({ call }) => {
    signIn({ role: "admin", handle: (c) => (c.op === "rpc" ? pgError("42501") : undefined) });
    expect((await call()).status).toBe(403);
  });

  it("never uses the RLS-bypassing admin client", async () => {
    signIn({ role: "owner" });
    for (const route of ALL_ROUTES) await route.call();
    signIn({ role: "editor" });
    for (const route of ALL_ROUTES) await route.call();
    expect(state.admin?.calls).toEqual([]);
  });

  it.each(ALL_ROUTES)("$name: 400 for an invalid query, before calling the RPC", async ({ call }) => {
    for (const query of ["", "from=2026-11-30&to=2026-11-01", "from=2026-02-30&to=2026-03-01", "from=2024-01-01&to=2026-11-30"]) {
      const user = signIn({ role: "owner" });
      const response = await call(WS, query);
      expect(response.status, query).toBe(400);
      expect(rpcCalls(user)).toEqual([]);
    }
  });
});

describe("GET scoreboard: access", () => {
  const load = (query = PERIOD, workspaceId: string | number = WS) => scoreboard.GET(get(`/x/scoreboard?${query}`), ws(workspaceId));

  // The check runs beside the RPC, so it has to win even over a successful read.
  it.each([
    ["a non-member", null, WS, 404],
    ["another workspace", "owner", 20, 404],
    ["an editor", "editor", WS, 403],
  ] as const)("refuses %s, whatever the RPC answers", async (_name, role, id, status) => {
    for (const result of [ok(scoreboardPayload), pgError("42501"), pgError("XX000")]) {
      const user = signIn({ role, handle: respondRpc("get_owner_scoreboard", result) });
      const response = await load(PERIOD, id);
      expect(response.status).toBe(status);
      expect(allKeys(await response.json()).filter((key) => FINANCIAL_KEY.test(key))).toEqual([]);
      expect(rpcCalls(user)).toHaveLength(1);
    }
  });

  it.each([
    [null, 404],
    ["editor", 403],
  ] as const)("a %s caller with an invalid query gets %i, without calling the RPC", async (role, status) => {
    const user = signIn({ role });
    expect((await load("")).status).toBe(status);
    expect(rpcCalls(user)).toEqual([]);
  });

  it("500 when the role can't be checked, even if the RPC answers", async () => {
    state.user = createFakeSupabase({
      respond: (c) => (c.table === "workspace_members" ? pgError("XX000") : ok(scoreboardPayload)),
    });
    const response = await load();
    expect(response.status).toBe(500);
    expect(allKeys(await response.json()).filter((key) => FINANCIAL_KEY.test(key))).toEqual([]);
  });
});

describe("GET scoreboard", () => {
  it("calls get_owner_scoreboard with the path workspace and the filters", async () => {
    const user = signIn({ role: "admin", handle: respondRpc("get_owner_scoreboard", ok(scoreboardPayload)) });
    const response = await scoreboard.GET(get(`/x/scoreboard?${PERIOD}&product_id=7&role=cta`), ws());
    expect(response.status).toBe(200);
    expect(rpcCalls(user)).toEqual([
      expect.objectContaining({
        table: "get_owner_scoreboard",
        payload: { p_workspace_id: WS, p_date_from: "2026-11-01", p_date_to: "2026-11-30", p_product_id: 7, p_role: "cta" },
      }),
    ]);
    expect(await response.json()).toEqual({ scoreboard: scoreboardPayload });
  });

  it("omits absent filters, so the RPC defaults (all products, all roles) apply", async () => {
    const user = signIn({ handle: respondRpc("get_owner_scoreboard", ok(scoreboardPayload)) });
    await scoreboard.GET(get(`/x/scoreboard?${PERIOD}`), ws());
    expect(rpcCalls(user)[0]?.payload).toEqual({ p_workspace_id: WS, p_date_from: "2026-11-01", p_date_to: "2026-11-30" });
  });

  it("keeps NULL ratios, scores and ranks as null (never 0)", async () => {
    signIn({ handle: respondRpc("get_owner_scoreboard", ok(scoreboardPayload)) });
    const body: { scoreboard: typeof scoreboardPayload } = await (await scoreboard.GET(get(`/x/scoreboard?${PERIOD}`), ws())).json();
    const cal = body.scoreboard.editors[1];
    expect(cal).toMatchObject({ editor_roas: null, hook_rate_pct: null, creative_score: null, rank: null, tier: "insufficient_data" });
    expect(body.scoreboard.editors[0]).toMatchObject({ operations_score: null, overall_score: 91.9, matrix_quadrant: null });
  });

  it("returns the Operations metrics, score, overall and quadrant", async () => {
    const ava = rollup({ operations, operations_score: 83.14, overall_score: 87.52, matrix_quadrant: "a_player" });
    signIn({ handle: respondRpc("get_owner_scoreboard", ok({ ...scoreboardPayload, editors: [ava] })) });
    const response = await scoreboard.GET(get(`/x/scoreboard?${PERIOD}`), ws());
    expect(response.status).toBe(200);
    const body: { scoreboard: typeof scoreboardPayload } = await response.json();
    expect(body.scoreboard.editors[0]).toMatchObject({ operations, operations_score: 83.14, overall_score: 87.52, matrix_quadrant: "a_player" });
  });

  it.each([
    ["a missing operations object", rollup({ operations: undefined })],
    ["an unexpected operations key", rollup({ operations: { ...operations, extra: 1 } })],
    ["a negative brief count", rollup({ operations: { ...operations, completed_briefs: -1 } })],
    ["a fractional brief count", rollup({ operations: { ...operations, completed_briefs: 1.5 } })],
    ["a string rate", rollup({ operations: { ...operations, avg_response_hours: "4" } })],
  ])("answers 500 for %s", async (_label, editor) => {
    signIn({ handle: respondRpc("get_owner_scoreboard", ok({ ...scoreboardPayload, editors: [editor] })) });
    expect((await scoreboard.GET(get(`/x/scoreboard?${PERIOD}`), ws())).status).toBe(500);
  });

  it.each([
    ["22023", 400],
    ["P0002", 404],
    ["XX000", 500],
  ])("maps RPC error %s to %i", async (code, status) => {
    signIn({ handle: respondRpc("get_owner_scoreboard", pgError(code)) });
    expect((await scoreboard.GET(get(`/x/scoreboard?${PERIOD}`), ws())).status).toBe(status);
  });

  it("maps 22023 invalid_period to 400 with its reason", async () => {
    signIn({ handle: respondRpc("get_owner_scoreboard", pgError("22023", "invalid_period")) });
    const response = await scoreboard.GET(get(`/x/scoreboard?${PERIOD}`), ws());
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request", reason: "invalid_period" } });
  });

  it.each(["mixed_currencies", "unknown_currency"])("maps 22023 %s to 422 with that reason", async (hint) => {
    signIn({ handle: respondRpc("get_owner_scoreboard", pgError("22023", hint)) });
    const response = await scoreboard.GET(get(`/x/scoreboard?${PERIOD}`), ws());
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "unprocessable", reason: hint } });
  });

  it("returns the resolved currency, and null when no ad had money", async () => {
    signIn({ handle: respondRpc("get_owner_scoreboard", ok({ ...scoreboardPayload, currency: null })) });
    const body: { scoreboard: { currency: string | null } } = await (await scoreboard.GET(get(`/x/scoreboard?${PERIOD}`), ws())).json();
    expect(body.scoreboard.currency).toBeNull();
  });

  it.each([
    ["an unknown tier", { ...scoreboardPayload, editors: [rollup({ tier: "legendary" })] }],
    ["a missing currency", { ...scoreboardPayload, currency: undefined }],
    ["a malformed currency", { ...scoreboardPayload, currency: "usd" }],
    ["a string number", { ...scoreboardPayload, editors: [rollup({ spend: "500" })] }],
    ["an unexpected key", { ...scoreboardPayload, extra: 1 }],
    ["an unknown editor level", { ...scoreboardPayload, editors: [rollup({ level: "senior" })] }],
    ["a missing editor level", { ...scoreboardPayload, editors: [rollup({ level: undefined })] }],
    ["a missing avatar_url", { ...scoreboardPayload, editors: [rollup({ avatar_url: undefined })] }],
    ["a javascript: avatar_url", { ...scoreboardPayload, editors: [rollup({ avatar_url: "javascript:alert(1)" })] }],
    ["an editor's notes", { ...scoreboardPayload, editors: [rollup({ notes: "WhatsApp +91..." })] }],
    ["no payload", null],
  ])("answers 500 for %s", async (_label, payload) => {
    signIn({ handle: respondRpc("get_owner_scoreboard", ok(payload)) });
    expect((await scoreboard.GET(get(`/x/scoreboard?${PERIOD}`), ws())).status).toBe(500);
  });
});

describe("GET editors/:editorId/performance", () => {
  const call = (editorId = "1", query = PERIOD) =>
    editorPerformance.GET(get(`/x/editors/${editorId}/performance?${query}`), ctx({ workspaceId: String(WS), editorId }));

  it("returns the rollup and the creative units with tags and the short-video flag", async () => {
    const user = signIn({ handle: respondRpc("get_owner_editor_detail", ok(detailPayload)) });
    const response = await call("1", `${PERIOD}&role=hook`);
    expect(response.status).toBe(200);
    expect(rpcCalls(user)[0]?.payload).toEqual({
      p_workspace_id: WS,
      p_editor_id: 1,
      p_date_from: "2026-11-01",
      p_date_to: "2026-11-30",
      p_role: "hook",
    });
    const body: { performance: typeof detailPayload } = await response.json();
    expect(body.performance.units.map((u) => [u.creative_unit_key, u.diagnostic_tag, u.short_video_flag])).toEqual([
      ["v:vid1", "fix_hook", false],
      ["v:vid4", "fix_body", true],
      ["a:103", "low_data", false],
    ]);
  });

  it.each(["abc", "0", "-3"])("404 for a malformed editor id %s, after the role check and before the RPC", async (editorId) => {
    const user = signIn();
    expect((await call(editorId)).status).toBe(404);
    expect(rpcCalls(user)).toEqual([]);
  });

  it("404 when the editor is not in the workspace (P0002)", async () => {
    signIn({ handle: respondRpc("get_owner_editor_detail", pgError("P0002")) });
    const response = await call("99");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { code: "not_found", message: "Editor not found." } });
  });

  it("accepts testing_low_spend for an unqualified unit whose craft passes", async () => {
    const testing = unit({ creative_unit_key: "v:vid5", is_qualified: false, is_winner: false, diagnostic_tag: "testing_low_spend" });
    signIn({ handle: respondRpc("get_owner_editor_detail", ok({ ...detailPayload, units: [testing] })) });
    const response = await call();
    expect(response.status).toBe(200);
    const body: { performance: { currency: string; units: { diagnostic_tag: string }[] } } = await response.json();
    expect(body.performance.units[0]?.diagnostic_tag).toBe("testing_low_spend");
    expect(body.performance.currency).toBe("USD");
  });

  it.each([
    ["mixed_currencies", 422],
    ["unknown_currency", 422],
  ])("maps 22023 %s to %i", async (hint, status) => {
    signIn({ handle: respondRpc("get_owner_editor_detail", pgError("22023", hint)) });
    expect((await call()).status).toBe(status);
  });

  it("500 for an editor-only craft tag in the owner payload", async () => {
    signIn({ handle: respondRpc("get_owner_editor_detail", ok({ ...detailPayload, units: [unit({ diagnostic_tag: "strong_craft" })] })) });
    expect((await call()).status).toBe(500);
  });

  it("500 for an unknown diagnostic tag", async () => {
    signIn({ handle: respondRpc("get_owner_editor_detail", ok({ ...detailPayload, units: [unit({ diagnostic_tag: "fix_everything" })] })) });
    expect((await call()).status).toBe(500);
  });
});

describe("GET my-performance (Editor Privacy Gate)", () => {
  const call = (query = PERIOD) => myPerformance.GET(get(`/x/my-performance?${query}`), ws());

  it("lets an editor see their own scores, and only calls the privacy RPC", async () => {
    const user = signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok(myPayload)) });
    const response = await call();
    expect(response.status).toBe(200);
    expect(user.calls.map((c) => `${c.op} ${c.table}`)).toEqual(["select workspace_members", "rpc get_my_editor_performance"]);
    expect(rpcCalls(user)[0]?.payload).toEqual({ p_workspace_id: WS, p_date_from: "2026-11-01", p_date_to: "2026-11-30" });
    const body: unknown = await response.json();
    expect(body).toEqual({ performance: myPayload });
    expect(allKeys(body).filter((key) => FINANCIAL_KEY.test(key))).toEqual([]);
  });

  it("ignores product and role filters and never sends an editor id", async () => {
    const user = signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok(myPayload)) });
    await call(`${PERIOD}&product_id=7&role=hook&editor_id=2`);
    expect(Object.keys(Object(rpcCalls(user)[0]?.payload)).sort()).toEqual(["p_date_from", "p_date_to", "p_workspace_id"]);
  });

  it.each([
    ["spend", 500],
    ["roas", 2],
    ["purchase_value", 1000],
    ["winning_spend", 250],
    ["target_achievement_pct", 80],
  ])("answers 500 instead of leaking an unexpected %s key", async (key, value) => {
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok({ ...myPayload, [key]: value })) });
    const response = await call();
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain(key);
  });

  it("returns an uploaded avatar path as avatar_url", async () => {
    const path = "/api/workspaces/10/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.jpg";
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok({ ...myPayload, avatar_url: path })) });
    const response = await call();
    expect(response.status).toBe(200);
    const body: { performance: { avatar_url: string | null } } = await response.json();
    expect(body.performance.avatar_url).toBe(path);
  });

  it("returns the card fields level and avatar_url", async () => {
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok({ ...myPayload, avatar_url: "https://cdn.example.com/a.png" })) });
    const response = await call();
    expect(response.status).toBe(200);
    const body: { performance: { level: string; avatar_url: string | null } } = await response.json();
    expect(body.performance).toMatchObject({ level: "intern", avatar_url: "https://cdn.example.com/a.png" });
  });

  it.each([
    ["notes", "WhatsApp +91..."],
    ["level", "senior"],
    ["level", undefined],
    ["avatar_url", undefined],
    ["avatar_url", "http://cdn.example.com/a.png"],
  ])("answers 500 for an editor payload with a bad or leaked %s", async (key, value) => {
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok({ ...myPayload, [key]: value })) });
    const response = await call();
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("WhatsApp");
  });

  it.each([
    ["tier", "strong"],
    ["qualified_units", 2],
    ["winning_units", 1],
  ])("answers 500 instead of returning the spend-derived %s", async (key, value) => {
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok({ ...myPayload, [key]: value })) });
    const response = await call();
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain(key);
  });

  it("answers 500 for a tier low-data flag", async () => {
    const leaky = { ...myPayload, low_data: { hook: false, hold: false, tier: true } };
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok(leaky)) });
    expect((await call()).status).toBe(500);
  });

  it.each(["winner_iterate", "testing_low_spend"])("answers 500 for the owner-only tag %s on a video", async (tag) => {
    const leaky = { ...myPayload, videos: [{ ...myPayload.videos[0], diagnostic_tag: tag }] };
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok(leaky)) });
    expect((await call()).status).toBe(500);
  });

  it("returns the caller's Operations metrics (no financial input)", async () => {
    const withOps = { ...myPayload, operations, operations_score: 83.14, overall_score: 87.52 };
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok(withOps)) });
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ performance: withOps });
  });

  it("returns Overall = Operations when the money-based scores are NULL", async () => {
    const opsOnly = { ...myPayload, operations, win_rate_pct: null, creative_score: null, operations_score: 83.14, overall_score: 83.14 };
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok(opsOnly)) });
    expect(await (await call()).json()).toEqual({ performance: opsOnly });
  });

  it("answers 500 for an unexpected key inside operations", async () => {
    const leaky = { ...myPayload, operations: { ...operations, spend: 500 } };
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok(leaky)) });
    const response = await call();
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("spend");
  });

  it("returns the craft-only tags, strong_craft included", async () => {
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok(myPayload)) });
    const body: { performance: { videos: { diagnostic_tag: string }[] } } = await (await call()).json();
    expect(body.performance.videos.map((v) => v.diagnostic_tag)).toEqual(["fix_hook", "fix_body", "strong_craft"]);
  });

  it("returns 200 with NULL money-based scores and every craft field when currencies don't line up", async () => {
    const noCurrency = { ...myPayload, win_rate_pct: null, creative_score: null, overall_score: null };
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok(noCurrency)) });
    const response = await call();
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toEqual({ performance: noCurrency });
    expect(JSON.stringify(body)).not.toMatch(/currenc/);
  });

  it.each(["mixed_currencies", "unknown_currency"])("never shows the editor a currency reason (%s becomes a plain 500)", async (hint) => {
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", pgError("22023", hint)) });
    const response = await call();
    expect(response.status).toBe(500);
    const text = JSON.stringify(await response.json());
    expect(text).not.toContain(hint);
    expect(text).not.toMatch(/currenc/);
  });

  it("answers 500 instead of leaking a financial key inside a video", async () => {
    const leaky = { ...myPayload, videos: [{ ...myPayload.videos[0], cpa: 35 }] };
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok(leaky)) });
    const response = await call();
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("cpa");
  });

  it("403 for a member without an active editor profile (e.g. an owner)", async () => {
    signIn({ role: "owner", handle: respondRpc("get_my_editor_performance", pgError("42501", "no_editor_profile")) });
    const response = await call();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: { code: "forbidden", message: "You can't view this.", reason: "no_editor_profile" } });
  });

  it("500 when the role check fails", async () => {
    state.user = createFakeSupabase({ respond: (c) => (c.table === "workspace_members" ? fail("down") : ok(null)) });
    expect((await call()).status).toBe(500);
  });

  it("allows empty data: NULL rates and low-data flags", async () => {
    const empty = {
      ...myPayload,
      hook_rate_pct: null,
      hold_rate_pct: null,
      win_rate_pct: null,
      total_units: 0,
      creative_score: null,
      overall_score: null,
      low_data: { hook: true, hold: true },
      videos: [],
    };
    signIn({ role: "editor", handle: respondRpc("get_my_editor_performance", ok(empty)) });
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ performance: empty });
  });
});
