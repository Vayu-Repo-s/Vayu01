import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";

const state = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => state.user?.client,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => state.admin?.client,
}));

const leaderboard = await import("./[workspaceId]/leaderboard/route");
const scoreboard = await import("./[workspaceId]/scoreboard/route");

const WS = 10;
const PERIOD = "from=2026-11-01&to=2026-11-07";

type Role = "owner" | "admin" | "editor" | null;
type Handler = (call: FakeCall) => FakeResult | undefined;

const eqValue = (call: FakeCall | undefined, column: string): unknown =>
  call?.filters.find((f) => f.method === "eq" && f.args[0] === column)?.args[1];

const pgError = (code: string, hint?: string): FakeResult => ({ data: null, error: { code, message: "db error", hint } });

function signIn({ role = "editor", handle = () => undefined }: { role?: Role; handle?: Handler } = {}) {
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

const respondRpc = (name: string, result: FakeResult): Handler => (call) => (call.op === "rpc" && call.table === name ? result : undefined);
const rpcCalls = (client: FakeClient) => client.calls.filter((c) => c.op === "rpc");

const get = (path: string) => new NextRequest(`http://localhost/api/workspaces${path}`);
const ws = (workspaceId: string | number = WS) => ({ params: Promise.resolve({ workspaceId: String(workspaceId) }) });
const call = (query = PERIOD, workspaceId: string | number = WS) => leaderboard.GET(get(`/x/leaderboard?${query}`), ws(workspaceId));

// ---------------------------------------------------------------------------
// RPC payload, shaped like the migration's jsonb
// ---------------------------------------------------------------------------

const editorRow = (overrides: Record<string, unknown> = {}) => ({
  rank: 1,
  editor_id: 1,
  display_name: "Ava",
  level: "editor",
  avatar_url: "https://cdn.example.com/ava.png",
  is_viewer: true,
  overall_score: 72.5,
  creative_score: 80,
  operations_score: 70,
  volume_score: 50,
  submitted_videos: 6,
  approved_videos: 3,
  winning_creatives: 1,
  qualified_creatives: 2,
  win_rate_pct: 50,
  low_data: { hook: false, hold: false, qualified: false },
  ...overrides,
});

const creativeRow = (overrides: Record<string, unknown> = {}) => ({
  rank: 1,
  unit_key: "v:vid_a",
  title: "A1",
  ad_set_name: "Set",
  campaign_name: "Launch",
  thumbnail_url: "https://cdn.example.com/a1.jpg",
  editor_id: 1,
  editor_name: "Ava",
  editor_avatar_url: "https://cdn.example.com/ava.png",
  role: "full",
  creative_score: 84.17,
  hook_rate_pct: 20,
  hold_rate_pct: 50,
  outbound_ctr_pct: 0.5,
  is_short_video: false,
  low_data: false,
  is_winner: true,
  ...overrides,
});

const payload = {
  date_from: "2026-11-01",
  date_to: "2026-11-07",
  role: null,
  attribution_settling: false,
  editors: [
    editorRow(),
    editorRow({
      rank: null,
      editor_id: 3,
      display_name: "Cal",
      avatar_url: null,
      is_viewer: false,
      overall_score: null,
      creative_score: null,
      operations_score: null,
      volume_score: null,
      submitted_videos: 0,
      approved_videos: 0,
      winning_creatives: null,
      qualified_creatives: null,
      win_rate_pct: null,
      low_data: { hook: true, hold: true, qualified: true },
    }),
  ],
  top_creatives: [creativeRow()],
};

/** Every object key anywhere in a JSON value. */
function allKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(allKeys);
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, entry]) => [key, ...allKeys(entry)]);
  }
  return [];
}

const FINANCIAL_KEY = /spend|purchase|roas|cpa|cpc|cpm|target_achievement|actions|action_values|revenue|value|currency/;

beforeEach(() => {
  state.admin = createFakeSupabase({ respond: () => ok([]) });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GET leaderboard: access", () => {
  it("401 without a session", async () => {
    state.user = createFakeSupabase({ respond: () => ok(null), userId: null });
    expect((await call()).status).toBe(401);
  });

  it.each(["owner", "admin", "editor"] as const)("200 for an active %s", async (role) => {
    const user = signIn({ role, handle: respondRpc("get_workspace_leaderboard", ok(payload)) });
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ leaderboard: payload });
    expect(rpcCalls(user).map((c) => c.table)).toEqual(["get_workspace_leaderboard"]);
  });

  // The check runs beside the RPC, so it has to win even over a successful read.
  it.each([
    ["a non-member", null, WS],
    ["another workspace", "editor", 20],
  ] as const)("404 for %s, whatever the RPC answers", async (_name, role, id) => {
    for (const result of [ok(payload), pgError("P0002", "workspace_not_found"), pgError("XX000")]) {
      const user = signIn({ role, handle: respondRpc("get_workspace_leaderboard", result) });
      const response = await call(PERIOD, id);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("Ava");
      expect(rpcCalls(user)).toHaveLength(1);
    }
  });

  it("404 for a non-member with an invalid query, without calling the RPC", async () => {
    const outsider = signIn({ role: null });
    expect((await call("from=2026-11-01")).status).toBe(404);
    expect(rpcCalls(outsider)).toEqual([]);
  });

  it("500 when the membership can't be checked, even if the RPC answers", async () => {
    state.user = createFakeSupabase({
      respond: (c) => (c.table === "workspace_members" ? pgError("XX000") : ok(payload)),
    });
    const response = await call();
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("Ava");
  });

  it.each(["abc", "-1", "0", "1.5", ""])("404 for the malformed workspace id %s, before any query", async (id) => {
    const user = signIn();
    expect((await call(PERIOD, id)).status).toBe(404);
    expect(user.calls).toEqual([]);
  });

  it("never uses the RLS-bypassing admin client", async () => {
    signIn({ role: "editor", handle: respondRpc("get_workspace_leaderboard", ok(payload)) });
    await call();
    expect(state.admin?.calls).toEqual([]);
  });

  it("an editor can read the leaderboard but still gets 403 on the owner scoreboard", async () => {
    signIn({ role: "editor", handle: respondRpc("get_workspace_leaderboard", ok(payload)) });
    expect((await call()).status).toBe(200);
    expect((await scoreboard.GET(get(`/x/scoreboard?from=2026-11-01&to=2026-11-07`), ws())).status).toBe(403);
  });
});

describe("GET leaderboard: query", () => {
  it("passes the period and role to the RPC", async () => {
    const user = signIn({ handle: respondRpc("get_workspace_leaderboard", ok({ ...payload, role: "body" })) });
    expect((await call(`${PERIOD}&role=body`)).status).toBe(200);
    expect(rpcCalls(user)[0]?.payload).toEqual({ p_workspace_id: WS, p_date_from: "2026-11-01", p_date_to: "2026-11-07", p_role: "body" });
  });

  it("omits p_role when no role is sent (or it is empty), so the RPC default (all roles) applies", async () => {
    for (const query of [PERIOD, `${PERIOD}&role=`]) {
      const user = signIn({ handle: respondRpc("get_workspace_leaderboard", ok(payload)) });
      await call(query);
      expect(rpcCalls(user)[0]?.payload, query).toEqual({ p_workspace_id: WS, p_date_from: "2026-11-01", p_date_to: "2026-11-07" });
    }
  });

  it("defaults to the last 7 inclusive UTC days ending today", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T23:30:00-05:00")); // already 2026-12-21 in UTC
    const user = signIn({ handle: respondRpc("get_workspace_leaderboard", ok(payload)) });
    await call("");
    expect(rpcCalls(user)[0]?.payload).toEqual({ p_workspace_id: WS, p_date_from: "2026-12-15", p_date_to: "2026-12-21" });
  });

  it.each([
    "from=2026-11-01",
    "to=2026-11-07",
    "from=2026-11-07&to=2026-11-01",
    "from=2026-02-30&to=2026-03-01",
    "from=2024-01-01&to=2026-11-30",
    `${PERIOD}&role=intro`,
    `${PERIOD}&role=FULL`,
  ])("400 for %s, before calling the RPC", async (query) => {
    const user = signIn();
    const response = await call(query);
    expect(response.status).toBe(400);
    expect(rpcCalls(user)).toEqual([]);
  });
});

describe("GET leaderboard: errors and payload", () => {
  it.each([
    ["42501", 403],
    ["P0002", 404],
    ["22023", 400],
    ["XX000", 500],
  ])("maps RPC error %s to %i", async (code, status) => {
    signIn({ handle: respondRpc("get_workspace_leaderboard", pgError(code)) });
    expect((await call()).status).toBe(status);
  });

  it("keeps NULL scores and ranks as null (never 0)", async () => {
    signIn({ handle: respondRpc("get_workspace_leaderboard", ok(payload)) });
    const body: { leaderboard: typeof payload } = await (await call()).json();
    expect(body.leaderboard.editors[1]).toMatchObject({ rank: null, overall_score: null, volume_score: null, winning_creatives: null });
  });

  it("passes through the mixed-currency shape: no Creative, low data, never a winner", async () => {
    const mixed = {
      ...payload,
      editors: [
        editorRow({
          overall_score: 62.5,
          creative_score: null,
          winning_creatives: null,
          qualified_creatives: null,
          win_rate_pct: null,
          low_data: { hook: false, hold: false, qualified: true },
        }),
      ],
      top_creatives: [creativeRow({ low_data: true, is_winner: false })],
    };
    signIn({ handle: respondRpc("get_workspace_leaderboard", ok(mixed)) });
    const response = await call();
    expect(response.status).toBe(200);
    const body: { leaderboard: typeof mixed } = await response.json();
    expect(body.leaderboard.editors[0]).toMatchObject({
      creative_score: null,
      winning_creatives: null,
      qualified_creatives: null,
      win_rate_pct: null,
      low_data: { qualified: true },
    });
    expect(body.leaderboard.top_creatives[0]).toMatchObject({ low_data: true, is_winner: false });
    expect(allKeys(body).filter((key) => FINANCIAL_KEY.test(key))).toEqual([]);
  });

  it("returns no financial key anywhere", async () => {
    signIn({ handle: respondRpc("get_workspace_leaderboard", ok(payload)) });
    const body: unknown = await (await call()).json();
    expect(allKeys(body).filter((key) => FINANCIAL_KEY.test(key))).toEqual([]);
  });

  it.each([
    ["spend on an editor", { ...payload, editors: [editorRow({ spend: 500 })] }],
    ["editor_roas on an editor", { ...payload, editors: [editorRow({ editor_roas: 2.1 })] }],
    ["roas on a creative", { ...payload, top_creatives: [creativeRow({ roas: 2.1 })] }],
    ["a top-level currency", { ...payload, currency: "USD" }],
    ["an editor's tier", { ...payload, editors: [editorRow({ tier: "strong" })] }],
    ["an editor's notes", { ...payload, editors: [editorRow({ notes: "WhatsApp +91..." })] }],
    ["an extra low_data key", { ...payload, editors: [editorRow({ low_data: { hook: false, hold: false, qualified: false, spend: true } })] }],
    ["11 top creatives", { ...payload, top_creatives: Array.from({ length: 11 }, (_, i) => creativeRow({ rank: i + 1 })) }],
    ["a missing volume_score", { ...payload, editors: [editorRow({ volume_score: undefined })] }],
    ["a negative submitted_videos", { ...payload, editors: [editorRow({ submitted_videos: -1 })] }],
    ["a fractional approved_videos", { ...payload, editors: [editorRow({ approved_videos: 1.5 })] }],
    ["a rank of 0", { ...payload, editors: [editorRow({ rank: 0 })] }],
    ["an unknown creative role", { ...payload, top_creatives: [creativeRow({ role: "intro" })] }],
    ["a javascript: avatar_url", { ...payload, editors: [editorRow({ avatar_url: "javascript:alert(1)" })] }],
    ["no payload", null],
  ])("answers 500 for %s", async (_label, body) => {
    signIn({ handle: respondRpc("get_workspace_leaderboard", ok(body)) });
    const response = await call();
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toMatch(/spend|roas|USD|WhatsApp/);
  });
});
