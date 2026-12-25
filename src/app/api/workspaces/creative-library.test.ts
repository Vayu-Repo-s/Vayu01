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

const library = await import("./[workspaceId]/creative-library/route");
const columns = await import("./[workspaceId]/creative-library/columns/route");
const column = await import("./[workspaceId]/creative-library/columns/[columnId]/route");
const cells = await import("./[workspaceId]/creative-library/cells/route");
const tagGroups = await import("./[workspaceId]/creative-library/tag-groups/route");
const tagGroup = await import("./[workspaceId]/creative-library/tag-groups/[groupId]/route");
const tagOptions = await import("./[workspaceId]/creative-library/tag-groups/[groupId]/options/route");
const tagOption = await import("./[workspaceId]/creative-library/tag-options/[optionId]/route");
const adTags = await import("./[workspaceId]/creative-library/ads/[adId]/tags/route");

const WS = 10;
const ROLES = ["owner", "admin", "editor"] as const;
type Role = (typeof ROLES)[number] | null;
type Handler = (call: FakeCall) => FakeResult | undefined;

const eqValue = (call: FakeCall | undefined, name: string): unknown =>
  call?.filters.find((f) => f.method === "eq" && f.args[0] === name)?.args[1];
const pgError = (code: string, hint?: string): FakeResult => ({ data: null, error: { code, message: "db secret detail", hint } });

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

const answer = (table: string, op: FakeCall["op"], result: FakeResult): Handler => (call) =>
  call.table === table && call.op === op ? result : undefined;
/** Everything after the membership check. */
const work = (client: FakeClient) => client.calls.filter((c) => c.table !== "workspace_members");

const request = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest("http://localhost/api/x", {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const ctx = <T extends Record<string, string>>(extra: T, workspaceId: string | number = WS) => ({
  params: Promise.resolve({ workspaceId: String(workspaceId), ...extra }),
});
const load = (query = "", workspaceId: string | number = WS) =>
  library.GET(new NextRequest(`http://localhost/api/x?${query}`), ctx({}, workspaceId));

// ---------------------------------------------------------------------------
// Payloads, shaped like the migration's jsonb
// ---------------------------------------------------------------------------

const editorItem = {
  ad_id: 5,
  name: "Hook test",
  status: "ACTIVE",
  thumbnail_url: "https://cdn.example.com/a.jpg",
  video_id: "vid_a",
  creative_unit_key: "v:vid_a",
  editors: [{ editor_id: 1, display_name: "Ava", avatar_url: null, roles: ["full"] }],
  impressions: 1000,
  thumbstop_rate: 25,
  hold_rate: 40,
  ctr: null,
  tag_option_ids: [31],
  cells: { "7": "note", "8": 3, "9": ["a"] },
};
const financial = { spend: 120.5, revenue: 300, roas: 2.49, cpa: 12.05, currency: "INR" };
const managerItem = { ...editorItem, campaign_name: "Launch", ad_set_name: "Set", product_name: null, ...financial };
const page = (role: string, items: unknown[]) => ({ role, date_from: "2026-11-01", date_to: "2026-11-30", total: items.length, items });

const columnRow = { id: 7, name: "Notes", column_type: "text", options: [], position: 1, is_visible: true, updated_at: "2026-12-23T10:00:00.123456+00:00" };
const editorList = [
  { editor_id: 1, display_name: "Ava", avatar_url: null },
  { editor_id: 2, display_name: "Ben", avatar_url: "https://cdn.example.com/ben.png" },
];
const optionRow = { id: 31, group_id: 3, name: "Offer", color: null, position: 1 };
const groupRow = { id: 3, name: "Style", position: 1, options: [optionRow] };

function libraryClient({ role, items, rpcRole = role ?? "editor" }: { role: Role; items: unknown[]; rpcRole?: string }) {
  return signIn({
    role,
    handle: (call) => {
      if (call.table === "get_creative_library_items") return ok(page(rpcRole, items));
      if (call.table === "get_creative_library_editors") return ok(editorList);
      if (call.table === "creative_library_columns") return ok([columnRow]);
      if (call.table === "creative_tag_groups") return ok([groupRow]);
      return undefined;
    },
  });
}

function allKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(allKeys);
  if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([key, entry]) => [key, ...allKeys(entry)]);
  return [];
}
const HIDDEN_FROM_EDITORS = /spend|purchase|revenue|roas|cpa|cpc|cpm|currency|tier|quadrant|notes|campaign|ad_set|product/;

beforeEach(() => {
  state.admin = createFakeSupabase({ respond: () => ok([]) });
});

afterEach(() => {
  expect(state.admin?.calls).toEqual([]); // RLS is never bypassed
  vi.useRealTimers();
});

describe("GET creative-library", () => {
  it.each(["owner", "admin"] as const)("gives an %s the financial fields", async (role) => {
    libraryClient({ role, items: [managerItem] });
    const response = await load();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ...page(role, [managerItem]), columns: [columnRow], tagGroups: [groupRow], editors: editorList, canManage: true });
  });

  it("gives an editor creative metrics and no financial key at all", async () => {
    libraryClient({ role: "editor", items: [editorItem] });
    const response = await load();
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toEqual({ ...page("editor", [editorItem]), columns: [columnRow], tagGroups: [groupRow], editors: editorList, canManage: true });
    expect(allKeys(body).filter((key) => HIDDEN_FROM_EDITORS.test(key))).toEqual([]);
  });

  it.each([...Object.keys(financial), "campaign_name", "ad_set_name", "product_name", "tier", "quadrant", "notes", "auto_tags"])(
    "500 instead of leaking %s to an editor, even as null",
    async (key) => {
      libraryClient({ role: "editor", items: [{ ...editorItem, [key]: null }] });
      const response = await load();
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain(key);
    },
  );

  it("500 when the database answers for another role", async () => {
    libraryClient({ role: "editor", items: [], rpcRole: "owner" });
    expect((await load()).status).toBe(500);
    libraryClient({ role: "owner", items: [], rpcRole: "editor" });
    expect((await load()).status).toBe(500);
  });

  it.each(["notes", "user_id", "level", "is_active", "spend"])("500 instead of leaking an editor's %s in the filter list", async (key) => {
    signIn({
      handle: (call) => {
        if (call.table === "get_creative_library_items") return ok(page("editor", []));
        return ok(call.table === "get_creative_library_editors" ? [{ ...editorList[0], [key]: null }] : []);
      },
    });
    const response = await load();
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(key);
  });

  it("401 signed out and 404 for a malformed id, before any read", async () => {
    state.user = createFakeSupabase({ respond: () => ok(null), userId: null });
    expect((await load()).status).toBe(401);
    expect(state.user.calls).toEqual([]);
    const user = signIn({ role: "owner" });
    expect((await load("", "abc")).status).toBe(404);
    expect(user.calls).toEqual([]);
  });

  // The check runs beside the reads, so it has to win even when they all succeed.
  it.each([[null, WS], ["editor", 20], ["owner", 20]] as const)("404 for role %s on workspace %s, whatever the reads answer", async (role, id) => {
    const user = libraryClient({ role, items: [managerItem], rpcRole: "owner" });
    const response = await load("", id);
    expect(response.status).toBe(404);
    expect(allKeys(await response.json()).filter((key) => HIDDEN_FROM_EDITORS.test(key))).toEqual([]);
    expect(work(user)).toHaveLength(4);

    signIn({ role, handle: () => pgError("XX000") });
    expect((await load("", id)).status).toBe(404);
  });

  it("404 for an outsider with an invalid query, before any read", async () => {
    const user = signIn({ role: null });
    expect((await load("from=2026-11-01")).status).toBe(404);
    expect(work(user)).toEqual([]);
  });

  it("500 when the membership can't be checked, even if the reads succeed", async () => {
    state.user = createFakeSupabase({
      respond: (c) => {
        if (c.table === "workspace_members") return pgError("XX000");
        return ok(c.table === "get_creative_library_items" ? page("owner", [managerItem]) : []);
      },
    });
    const response = await load();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { message: "Could not check your workspace role." } });
  });

  it("passes the filters on and scopes the lists to the workspace", async () => {
    const user = libraryClient({ role: "editor", items: [] });
    await load("from=2026-11-01&to=2026-11-30&search=hook&tags=31,32&editor_id=1&limit=50&offset=100");
    expect(user.calls.find((c) => c.op === "rpc")?.payload).toEqual({
      p_workspace_id: WS,
      p_date_from: "2026-11-01",
      p_date_to: "2026-11-30",
      p_search: "hook",
      p_tag_option_ids: [31, 32],
      p_editor_id: 1,
      p_limit: 50,
      p_offset: 100,
    });
    for (const table of ["creative_library_columns", "creative_tag_groups"]) {
      expect(eqValue(user.calls.find((c) => c.table === table), "workspace_id")).toBe(WS);
    }
  });

  it.each([
    ["", "2026-11-22"],
    ["preset=7d", "2026-12-15"],
    ["preset=90d", "2026-09-23"],
  ])("%j ends today (UTC) and starts %s", async (query, from) => {
    vi.useFakeTimers({ now: new Date("2026-12-21T23:30:00Z"), toFake: ["Date"] });
    const user = libraryClient({ role: "editor", items: [] });
    await load(query);
    expect(user.calls.find((c) => c.op === "rpc")?.payload).toEqual({
      p_workspace_id: WS,
      p_date_from: from,
      p_date_to: "2026-12-21",
      p_limit: 500,
      p_offset: 0,
    });
  });

  it.each([
    "from=2026-11-01",
    "to=2026-11-01",
    "from=2026-11-02&to=2026-11-01",
    "from=2024-01-01&to=2026-01-01",
    "preset=7d&from=2026-11-01&to=2026-11-02",
    "preset=1y",
    "tags=1,,2",
    "tags=x",
    "editor_id=0",
    "limit=1001",
    "limit=0",
    "offset=-1",
    `search=${"x".repeat(201)}`,
    "search=%00",
  ])("400 for ?%s", async (query) => {
    const user = signIn();
    expect((await load(query)).status).toBe(400);
    expect(work(user)).toEqual([]);
  });

  it("500 without database text when a read fails", async () => {
    for (const table of ["get_creative_library_items", "get_creative_library_editors", "creative_library_columns", "creative_tag_groups"]) {
      signIn({
        handle: (call) => {
          if (call.table === table) return pgError("XX000");
          return ok(call.table === "get_creative_library_items" ? page("editor", []) : []);
        },
      });
      const response = await load();
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("secret");
    }
  });
});

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

type Write = { name: string; run: (workspaceId?: number, headers?: Record<string, string>) => Promise<Response> };
const WRITES: Write[] = [
  { name: "POST columns", run: (w, h) => columns.POST(request("POST", { name: "Notes", column_type: "text" }, h), ctx({}, w)) },
  { name: "PATCH column", run: (w, h) => column.PATCH(request("PATCH", { name: "N" }, h), ctx({ columnId: "7" }, w)) },
  { name: "DELETE column", run: (w, h) => column.DELETE(request("DELETE", undefined, h), ctx({ columnId: "7" }, w)) },
  { name: "PUT cell", run: (w, h) => cells.PUT(request("PUT", { ad_id: 5, column_id: 7, value: "x" }, h), ctx({}, w)) },
  { name: "POST tag group", run: (w, h) => tagGroups.POST(request("POST", { name: "Style" }, h), ctx({}, w)) },
  { name: "POST starter tags", run: (w, h) => tagGroups.POST(request("POST", { preset: "starter" }, h), ctx({}, w)) },
  { name: "PATCH tag group", run: (w, h) => tagGroup.PATCH(request("PATCH", { name: "S" }, h), ctx({ groupId: "3" }, w)) },
  { name: "DELETE tag group", run: (w, h) => tagGroup.DELETE(request("DELETE", undefined, h), ctx({ groupId: "3" }, w)) },
  { name: "POST tag option", run: (w, h) => tagOptions.POST(request("POST", { name: "Offer" }, h), ctx({ groupId: "3" }, w)) },
  { name: "PATCH tag option", run: (w, h) => tagOption.PATCH(request("PATCH", { color: null }, h), ctx({ optionId: "31" }, w)) },
  { name: "DELETE tag option", run: (w, h) => tagOption.DELETE(request("DELETE", undefined, h), ctx({ optionId: "31" }, w)) },
  { name: "PUT ad tags", run: (w, h) => adTags.PUT(request("PUT", { tag_option_ids: [31] }, h), ctx({ adId: "5" }, w)) },
];

/** A database where every write works. */
const working: Handler = (call) => {
  if (call.table === "creative_library_columns") return ok(columnRow);
  if (call.table === "creative_tag_groups") return ok(call.op === "select" ? [groupRow] : groupRow);
  if (call.table === "creative_tag_options") return ok(optionRow);
  if (call.table.startsWith("set_creative_ad_tag")) return ok([31]);
  return undefined;
};

describe.each(WRITES)("$name", ({ run }) => {
  it.each(ROLES)("works for an %s", async (role) => {
    signIn({ role, handle: working });
    expect((await run()).ok).toBe(true);
  });

  it("404 for an outsider and for another workspace, without writing", async () => {
    for (const [role, id] of [[null, WS], ["editor", 20], ["owner", 20]] as const) {
      const user = signIn({ role, handle: working });
      expect((await run(id)).status).toBe(404);
      expect(work(user)).toEqual([]);
    }
  });

  it("403 from another origin, without writing", async () => {
    const user = signIn({ handle: working });
    expect((await run(WS, { origin: "https://evil.example" })).status).toBe(403);
    expect(work(user)).toEqual([]);
  });

  it("names the workspace in every query", async () => {
    const user = signIn({ handle: working });
    await run();
    expect(work(user).length).toBeGreaterThan(0);
    for (const call of work(user)) {
      const scope = call.op === "insert" || call.op === "rpc" ? call.payload : { workspace_id: eqValue(call, "workspace_id") };
      expect(scope).toMatchObject(call.op === "rpc" ? { p_workspace_id: WS } : { workspace_id: WS });
    }
  });

  it("500 without database text on an unexpected error", async () => {
    signIn({ handle: () => pgError("XX000") });
    const response = await run();
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("secret");
  });
});

describe("columns", () => {
  it("gives new options an id and keeps existing ones", async () => {
    const user = signIn({ handle: working });
    const created = await columns.POST(
      request("POST", { name: "Angle", column_type: "single_select", options: [{ label: "A" }] }),
      ctx({}),
    );
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ column: columnRow });
    expect(work(user)[0]?.payload).toEqual({
      workspace_id: WS,
      name: "Angle",
      column_type: "single_select",
      options: [{ id: expect.stringMatching(/^[a-z0-9-]{36}$/), label: "A", color: null }],
    });

    await column.PATCH(request("PATCH", { options: [{ id: "keep", label: "B", color: "#112233" }], expected_updated_at: columnRow.updated_at }), ctx({ columnId: "7" }));
    expect(work(user)[1]?.payload).toEqual({ options: [{ id: "keep", label: "B", color: "#112233" }] });
  });

  it("leaves the options alone when they aren't sent", async () => {
    const user = signIn({ handle: working });
    await column.PATCH(request("PATCH", { is_visible: false, position: 1.5 }), ctx({ columnId: "7" }));
    expect(work(user)[0]?.payload).toEqual({ is_visible: false, position: 1.5 });
    expect(eqValue(work(user)[0], "updated_at")).toBeUndefined();
  });

  const STALE = "2026-12-23T09:00:00.000001+00:00";
  const replaceOptions = (body: Record<string, unknown>) =>
    column.PATCH(request("PATCH", { options: [{ id: "keep", label: "B" }], ...body }), ctx({ columnId: "7" }));

  it("400 when options come without expected_updated_at, before any write", async () => {
    const user = signIn({ handle: working });
    expect((await replaceOptions({})).status).toBe(400);
    expect((await replaceOptions({ expected_updated_at: "yesterday" })).status).toBe(400);
    expect(work(user)).toEqual([]);
  });

  it("checks the version inside the update, to the microsecond", async () => {
    const user = signIn({ handle: working });
    const response = await replaceOptions({ expected_updated_at: columnRow.updated_at });
    expect(await response.json()).toEqual({ column: columnRow });
    expect(work(user)).toHaveLength(1);
    expect(eqValue(work(user)[0], "updated_at")).toBe(columnRow.updated_at);
  });

  it("409 column_conflict when the column changed, 404 when it is gone; one update, never retried", async () => {
    for (const [row, status] of [[{ id: 7 }, 409], [null, 404]] as const) {
      const user = signIn({ handle: (call) => ok(call.op === "select" ? row : null) });
      const response = await replaceOptions({ expected_updated_at: STALE });
      expect(response.status).toBe(status);
      expect((await response.text()).includes("column_conflict")).toBe(status === 409);
      expect(work(user).map((c) => c.op)).toEqual(["update", "select"]);
      expect(work(user).every((c) => eqValue(c, "workspace_id") === WS && eqValue(c, "id") === 7)).toBe(true);
      expect(eqValue(work(user)[0], "updated_at")).toBe(STALE);
    }
  });
});

describe("rows of another workspace, or gone", () => {
  it.each(WRITES.filter(({ name }) => /^(PATCH|DELETE)/.test(name)))("404 for $name", async ({ run }) => {
    signIn({ handle: () => ok(null) });
    expect((await run()).status).toBe(404);
  });

  it("404 for malformed ids", async () => {
    signIn({ handle: working });
    expect((await column.DELETE(request("DELETE"), ctx({ columnId: "x" }))).status).toBe(404);
    expect((await tagGroup.DELETE(request("DELETE"), ctx({ groupId: "0" }))).status).toBe(404);
    expect((await tagOption.DELETE(request("DELETE"), ctx({ optionId: "1.5" }))).status).toBe(404);
    expect((await adTags.PUT(request("PUT", { tag_option_ids: [] }), ctx({ adId: "-1" }))).status).toBe(404);
  });

  it("404 when a tag's group is in another workspace", async () => {
    signIn({ handle: answer("creative_tag_options", "insert", pgError("23503")) });
    expect((await tagOptions.POST(request("POST", { name: "Offer" }), ctx({ groupId: "99" }))).status).toBe(404);
  });
});

describe("cells", () => {
  const put = (value: unknown) => cells.PUT(request("PUT", { ad_id: 5, column_id: 7, value }), ctx({}));

  it("saves the value and clears an empty one", async () => {
    const user = signIn();
    expect(await (await put(" hi ")).json()).toEqual({ cell: { ad_id: 5, column_id: 7, value: "hi" } });
    expect(await (await put("")).json()).toEqual({ cell: { ad_id: 5, column_id: 7, value: null } });
    expect(work(user).map((c) => c.payload)).toEqual([
      { p_workspace_id: WS, p_ad_id: 5, p_column_id: 7, p_value: "hi" },
      { p_workspace_id: WS, p_ad_id: 5, p_column_id: 7, p_value: null },
    ]);
  });

  it.each([
    ["P0002", "ad_not_found", 404],
    ["P0002", "column_not_found", 404],
    ["23514", "invalid_cell_value", 422],
  ])("%s %s → %i", async (code, hint, status) => {
    signIn({ handle: answer("set_creative_library_cell", "rpc", pgError(code, hint)) });
    const response = await put("x");
    expect(response.status).toBe(status);
    const text = await response.text();
    expect(text).toContain(hint);
    expect(text).not.toContain("secret");
  });
});

describe("tags", () => {
  it("replaces an ad's tags or toggles one", async () => {
    const user = signIn({ handle: working });
    const replaced = await adTags.PUT(request("PUT", { tag_option_ids: [31, 32] }), ctx({ adId: "5" }));
    expect(await replaced.json()).toEqual({ ad_id: 5, tag_option_ids: [31] });
    await adTags.PUT(request("PUT", { tag_option_id: 31, applied: false }), ctx({ adId: "5" }));
    expect(work(user).map((c) => [c.table, c.payload])).toEqual([
      ["set_creative_ad_tags", { p_workspace_id: WS, p_ad_id: 5, p_tag_option_ids: [31, 32] }],
      ["set_creative_ad_tag", { p_workspace_id: WS, p_ad_id: 5, p_tag_option_id: 31, p_applied: false }],
    ]);
  });

  it.each(["ad_not_found", "tag_option_not_found"])("404 %s", async (hint) => {
    signIn({ handle: answer("set_creative_ad_tags", "rpc", pgError("P0002", hint)) });
    const response = await adTags.PUT(request("PUT", { tag_option_ids: [31] }), ctx({ adId: "5" }));
    expect(response.status).toBe(404);
    expect(await response.text()).toContain(hint);
  });

  it("409 for a column name taken in another case, on create and rename, distinct from column_conflict", async () => {
    signIn({ handle: () => pgError("23505") });
    const responses = [
      await columns.POST(request("POST", { name: "qa TEXT", column_type: "text" }), ctx({})),
      await column.PATCH(request("PATCH", { name: "qa TEXT" }), ctx({ columnId: "7" })),
    ];
    for (const response of responses) {
      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body.error).toMatchObject({ code: "conflict", message: "A column with that name already exists." });
      expect(JSON.stringify(body)).not.toContain("column_conflict");
    }
  });

  it("409 for a taken group or tag name", async () => {
    signIn({ handle: () => pgError("23505") });
    expect((await tagGroups.POST(request("POST", { name: "style" }), ctx({}))).status).toBe(409);
    expect((await tagGroup.PATCH(request("PATCH", { name: "style" }), ctx({ groupId: "3" }))).status).toBe(409);
    expect((await tagOptions.POST(request("POST", { name: "offer" }), ctx({ groupId: "3" }))).status).toBe(409);
    expect((await tagOption.PATCH(request("PATCH", { name: "offer" }), ctx({ optionId: "31" }))).status).toBe(409);
  });

  it("the starter preset returns every group", async () => {
    const user = signIn({ handle: working });
    const response = await tagGroups.POST(request("POST", { preset: "starter" }), ctx({}));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ tagGroups: [groupRow] });
    expect(work(user).map((c) => c.table)).toEqual(["create_creative_tag_starter", "creative_tag_groups"]);
  });
});
