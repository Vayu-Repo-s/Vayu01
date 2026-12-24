import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";

const state = vi.hoisted((): { user: FakeClient | null } => ({ user: null }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => state.user?.client,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => {
    throw new Error("the admin client must never be used by the tag routes");
  },
}));

const tags = await import("./[workspaceId]/editors/[editorId]/tags/route");
const tag = await import("./[workspaceId]/editors/[editorId]/tags/[tagId]/route");
const mine = await import("./[workspaceId]/my-performance/tags/route");

const WS = 10;
const EDITOR = 5;
const USER = "user-1";

type Role = "owner" | "admin" | "editor" | null;
type Handler = (call: FakeCall) => FakeResult | undefined;

const eqValue = (call: FakeCall | undefined, column: string): unknown =>
  call?.filters.find((f) => f.method === "eq" && f.args[0] === column)?.args[1];
const pgError = (code: string, hint?: string): FakeResult => ({ data: null, error: { code, message: "db error", hint } });

function signIn({ role = "owner", handle = () => undefined, userId = USER }: { role?: Role; handle?: Handler; userId?: string | null } = {}) {
  state.user = createFakeSupabase({
    userId,
    respond: (call) => {
      if (call.table === "workspace_members" && call.columns === "role") {
        return ok(role !== null && eqValue(call, "workspace_id") === WS ? { role } : null);
      }
      return handle(call) ?? ok(call.single ? null : []);
    },
  });
  return state.user;
}

/** The editor row exists in WS (only when looked up by WS). */
const editorExists: Handler = (call) =>
  call.table === "editors" && call.op === "select" && eqValue(call, "id") === EDITOR && eqValue(call, "workspace_id") === WS
    ? ok({ id: EDITOR })
    : undefined;

const both =
  (...handlers: Handler[]): Handler =>
  (call) => {
    for (const handler of handlers) {
      const result = handler(call);
      if (result !== undefined) return result;
    }
    return undefined;
  };

function request(method: string, body?: unknown) {
  return new NextRequest("http://localhost/api/workspaces/x", {
    method,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
}

const editorCtx = (workspaceId: string | number = WS, editorId: string | number = EDITOR) => ({
  params: Promise.resolve({ workspaceId: String(workspaceId), editorId: String(editorId) }),
});
const tagCtx = (tagId: string | number, editorId: string | number = EDITOR, workspaceId: string | number = WS) => ({
  params: Promise.resolve({ workspaceId: String(workspaceId), editorId: String(editorId), tagId: String(tagId) }),
});
const wsCtx = (workspaceId: string | number = WS) => ({ params: Promise.resolve({ workspaceId: String(workspaceId) }) });

const tagCalls = (client: FakeClient) => client.calls.filter((c) => c.table === "editor_tags");
const hiddenCalls = (client: FakeClient) => client.calls.filter((c) => c.table === "editor_hidden_auto_tags");

beforeEach(() => {
  state.user = null;
});

describe("GET /editors/:editorId/tags", () => {
  const ROWS = [
    { id: 1, unit_key: null, label: "Strong pacing" },
    { id: 2, unit_key: "v:123", label: "Great hook" },
  ];

  it.each(["owner", "admin"] as const)("returns every tag of the editor to an %s, oldest first", async (role) => {
    const client = signIn({
      role,
      handle: both(editorExists, (c) => (c.table === "editor_tags" ? ok(ROWS) : undefined)),
    });
    const response = await tags.GET(request("GET"), editorCtx());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ tags: ROWS, hidden: [] });
    const [read] = tagCalls(client);
    expect(eqValue(read, "workspace_id")).toBe(WS);
    expect(eqValue(read, "editor_id")).toBe(EDITOR);
    expect(read?.columns).toBe("id, unit_key, label");
    expect(read?.filters.filter((f) => f.method === "order").map((f) => f.args[0])).toEqual(["created_at", "id"]);
  });

  it("403s an editor and never reads tags", async () => {
    const client = signIn({ role: "editor", handle: editorExists });
    const response = await tags.GET(request("GET"), editorCtx());
    expect(response.status).toBe(403);
    expect(tagCalls(client)).toHaveLength(0);
  });

  it("404s an outsider and 401s a signed-out caller", async () => {
    signIn({ role: null });
    expect((await tags.GET(request("GET"), editorCtx())).status).toBe(404);
    signIn({ userId: null });
    expect((await tags.GET(request("GET"), editorCtx())).status).toBe(401);
  });

  it("404s an editor that is not in the workspace (and a bad id)", async () => {
    const client = signIn({ handle: editorExists });
    expect((await tags.GET(request("GET"), editorCtx(WS, 999))).status).toBe(404);
    expect((await tags.GET(request("GET"), editorCtx(WS, "abc"))).status).toBe(404);
    expect(tagCalls(client)).toHaveLength(0);
  });

  it("500s when a row has an unexpected key", async () => {
    signIn({ handle: both(editorExists, (c) => (c.table === "editor_tags" ? ok([{ ...ROWS[0], spend: 1 }]) : undefined)) });
    expect((await tags.GET(request("GET"), editorCtx())).status).toBe(500);
  });

  it("returns the hidden automatic tags (profile and unit, spend-derived included) next to the manual tags", async () => {
    const HIDDEN = [
      { unit_key: null, code: "a_player" },
      { unit_key: "v:123", code: "winner_iterate" },
      { unit_key: "a:9", code: "fix_hook" },
    ];
    const client = signIn({
      handle: both(editorExists, (c) => (c.table === "editor_tags" ? ok(ROWS) : c.table === "editor_hidden_auto_tags" ? ok(HIDDEN) : undefined)),
    });
    const response = await tags.GET(request("GET"), editorCtx());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ tags: ROWS, hidden: HIDDEN });
    const [read] = hiddenCalls(client);
    expect(eqValue(read, "workspace_id")).toBe(WS);
    expect(eqValue(read, "editor_id")).toBe(EDITOR);
    expect(read?.columns).toBe("unit_key, code");
  });

  it.each([
    ["an extra key", [{ unit_key: null, code: "strong", editor_id: 1 }]],
    ["a unit code on the profile", [{ unit_key: null, code: "fix_hook" }]],
    ["a profile code on a unit", [{ unit_key: "v:1", code: "excellent" }]],
    ["an unknown code", [{ unit_key: null, code: "made_up" }]],
  ])("500s when a hidden row has %s", async (_name, rows) => {
    signIn({ handle: both(editorExists, (c) => (c.table === "editor_hidden_auto_tags" ? ok(rows) : undefined)) });
    expect((await tags.GET(request("GET"), editorCtx())).status).toBe(500);
  });
});

describe("POST /editors/:editorId/tags", () => {
  const insertWith = (result: FakeResult, role: Role = "owner") =>
    signIn({ role, handle: both(editorExists, (c) => (c.table === "editor_tags" && c.op === "insert" ? result : undefined)) });

  it("adds a profile tag with a trimmed label (201)", async () => {
    const client = insertWith(ok({ id: 7, unit_key: null, label: "Strong pacing" }));
    const response = await tags.POST(request("POST", { unit_key: null, label: "  Strong pacing  " }), editorCtx());
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ tag: { id: 7, unit_key: null, label: "Strong pacing" } });
    const [insert] = tagCalls(client);
    expect(insert?.payload).toEqual({ workspace_id: WS, editor_id: EDITOR, unit_key: null, label: "Strong pacing" });
  });

  it("an admin adds a unit tag", async () => {
    const client = insertWith(ok({ id: 8, unit_key: "v:123", label: "Great hook" }), "admin");
    const response = await tags.POST(request("POST", { unit_key: "v:123", label: "Great hook" }), editorCtx());
    expect(response.status).toBe(201);
    expect(tagCalls(client)[0]?.payload).toMatchObject({ unit_key: "v:123" });
  });

  it("sends an ad_id-mode key (a:<meta_ad_id> of a video-backed ad) unchanged for the database to check", async () => {
    const client = insertWith(ok({ id: 9, unit_key: "a:120210000000001", label: "Ad-mode tag" }));
    const response = await tags.POST(request("POST", { unit_key: "a:120210000000001", label: "Ad-mode tag" }), editorCtx());
    expect(response.status).toBe(201);
    expect(tagCalls(client)[0]?.payload).toMatchObject({ unit_key: "a:120210000000001" });
  });

  it("422s a unit the database says is not attributed to the editor", async () => {
    insertWith(pgError("23514", "unit_not_attributed"));
    const response = await tags.POST(request("POST", { unit_key: "v:999", label: "x" }), editorCtx());
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "unprocessable", reason: "unit_not_attributed" } });
  });

  it("409s a duplicate (the unique index is case-insensitive)", async () => {
    insertWith(pgError("23505"));
    const response = await tags.POST(request("POST", { unit_key: null, label: "STRONG pacing" }), editorCtx());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "conflict" } });
  });

  it.each([
    ["an empty label", { unit_key: null, label: "" }],
    ["a whitespace-only label", { unit_key: null, label: "   \t " }],
    ["an 81-character label", { unit_key: null, label: "x".repeat(81) }],
    ["a label with a control character", { unit_key: null, label: "a\u0007b" }],
    ["a missing unit_key", { label: "ok" }],
    ["a missing label", { unit_key: null }],
    ["an extra key", { unit_key: null, label: "ok", editor_id: 1 }],
    ["a unit_key without a v:/a: prefix", { unit_key: "x:1", label: "ok" }],
    ["an empty unit id", { unit_key: "v:", label: "ok" }],
    ["a unit_key with a space", { unit_key: "v:1 2", label: "ok" }],
    ["a non-string label", { unit_key: null, label: 5 }],
  ])("400s %s and writes nothing", async (_name, body) => {
    const client = insertWith(ok({ id: 1, unit_key: null, label: "ok" }));
    const response = await tags.POST(request("POST", body), editorCtx());
    expect(response.status).toBe(400);
    expect(tagCalls(client)).toHaveLength(0);
  });

  it("400s a body that is not JSON", async () => {
    insertWith(ok(null));
    expect((await tags.POST(request("POST", "{nope"), editorCtx())).status).toBe(400);
  });

  it("accepts an 80-character label (counted in characters, not UTF-16 units)", async () => {
    const label = "é".repeat(40) + "😀".repeat(40);
    const client = insertWith(ok({ id: 1, unit_key: null, label }));
    expect((await tags.POST(request("POST", { unit_key: null, label }), editorCtx())).status).toBe(201);
    expect(tagCalls(client)[0]?.payload).toMatchObject({ label });
  });

  it("404s an editor outside the workspace and writes nothing", async () => {
    const client = insertWith(ok(null));
    const response = await tags.POST(request("POST", { unit_key: null, label: "x" }), editorCtx(WS, 999));
    expect(response.status).toBe(404);
    expect(tagCalls(client)).toHaveLength(0);
  });

  it("403s an editor, 404s an outsider, 401s a signed-out caller; nothing is written", async () => {
    for (const [role, status] of [
      ["editor", 403],
      [null, 404],
    ] as const) {
      const client = insertWith(ok(null), role);
      expect((await tags.POST(request("POST", { unit_key: null, label: "x" }), editorCtx())).status).toBe(status);
      expect(tagCalls(client)).toHaveLength(0);
    }
    signIn({ userId: null });
    expect((await tags.POST(request("POST", { unit_key: null, label: "x" }), editorCtx())).status).toBe(401);
  });

  it("403s when RLS refuses the write", async () => {
    insertWith(pgError("42501"));
    expect((await tags.POST(request("POST", { unit_key: null, label: "x" }), editorCtx())).status).toBe(403);
  });
});

describe("PUT /editors/:editorId/tags (hide/restore an automatic tag)", () => {
  type HiddenState = { existing: boolean; insert?: FakeResult; remove?: FakeResult };
  const withHidden = ({ existing, insert = ok(null), remove = ok(null) }: HiddenState, role: Role = "owner") =>
    signIn({
      role,
      handle: both(editorExists, (c) => {
        if (c.table !== "editor_hidden_auto_tags") return undefined;
        if (c.op === "select") return ok(existing ? { id: 1 } : null);
        if (c.op === "insert") return insert;
        if (c.op === "delete") return remove;
        return undefined;
      }),
    });
  const ops = (client: FakeClient) => hiddenCalls(client).map((c) => c.op);
  const isNull = (call: FakeCall | undefined) => call?.filters.some((f) => f.method === "is" && f.args[0] === "unit_key" && f.args[1] === null);

  it.each(["owner", "admin"] as const)("an %s hides a unit code (200, inserted once)", async (role) => {
    const client = withHidden({ existing: false }, role);
    const response = await tags.PUT(request("PUT", { unit_key: "v:123", code: "fix_hook", hidden: true }), editorCtx());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ unit_key: "v:123", code: "fix_hook", hidden: true });
    expect(ops(client)).toEqual(["select", "insert"]);
    const [lookup, insert] = hiddenCalls(client);
    expect(eqValue(lookup, "workspace_id")).toBe(WS);
    expect(eqValue(lookup, "editor_id")).toBe(EDITOR);
    expect(eqValue(lookup, "unit_key")).toBe("v:123");
    expect(eqValue(lookup, "code")).toBe("fix_hook");
    expect(insert?.payload).toEqual({ workspace_id: WS, editor_id: EDITOR, unit_key: "v:123", code: "fix_hook" });
  });

  it("hides a profile code, matching unit_key IS NULL", async () => {
    const client = withHidden({ existing: false });
    const response = await tags.PUT(request("PUT", { unit_key: null, code: "a_player", hidden: true }), editorCtx());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ unit_key: null, code: "a_player", hidden: true });
    const [lookup, insert] = hiddenCalls(client);
    expect(isNull(lookup)).toBe(true);
    expect(insert?.payload).toEqual({ workspace_id: WS, editor_id: EDITOR, unit_key: null, code: "a_player" });
  });

  it("hiding an already hidden code is 200 and writes nothing (even if the unit was unlinked since)", async () => {
    const client = withHidden({ existing: true, insert: pgError("23514", "unit_not_attributed") });
    const response = await tags.PUT(request("PUT", { unit_key: "v:123", code: "fix_hook", hidden: true }), editorCtx());
    expect(response.status).toBe(200);
    expect(ops(client)).toEqual(["select"]);
  });

  it("a concurrent duplicate (23505) still answers 200", async () => {
    withHidden({ existing: false, insert: pgError("23505") });
    const response = await tags.PUT(request("PUT", { unit_key: null, code: "strong", hidden: true }), editorCtx());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ unit_key: null, code: "strong", hidden: true });
  });

  it("sends an ad_id-mode key (a:<meta_ad_id>) unchanged for the database to check", async () => {
    const client = withHidden({ existing: false });
    expect((await tags.PUT(request("PUT", { unit_key: "a:120210000000001", code: "fix_body", hidden: true }), editorCtx())).status).toBe(200);
    expect(hiddenCalls(client)[1]?.payload).toMatchObject({ unit_key: "a:120210000000001" });
  });

  it("422s hiding a code on a unit not attributed to the editor", async () => {
    withHidden({ existing: false, insert: pgError("23514", "unit_not_attributed") });
    const response = await tags.PUT(request("PUT", { unit_key: "v:999", code: "fix_hook", hidden: true }), editorCtx());
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "unprocessable", reason: "unit_not_attributed" } });
  });

  it("restores a unit code by deleting the row (200), with no lookup", async () => {
    const client = withHidden({ existing: true });
    const response = await tags.PUT(request("PUT", { unit_key: "v:123", code: "winner_iterate", hidden: false }), editorCtx());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ unit_key: "v:123", code: "winner_iterate", hidden: false });
    expect(ops(client)).toEqual(["delete"]);
    const [del] = hiddenCalls(client);
    expect(eqValue(del, "workspace_id")).toBe(WS);
    expect(eqValue(del, "editor_id")).toBe(EDITOR);
    expect(eqValue(del, "unit_key")).toBe("v:123");
    expect(eqValue(del, "code")).toBe("winner_iterate");
  });

  it("restoring a profile code matches unit_key IS NULL; restoring a visible code is still 200", async () => {
    const client = withHidden({ existing: false });
    expect((await tags.PUT(request("PUT", { unit_key: null, code: "at_risk", hidden: false }), editorCtx())).status).toBe(200);
    expect(isNull(hiddenCalls(client)[0])).toBe(true);
  });

  it.each([
    ["a unit code with a null unit_key", { unit_key: null, code: "fix_hook", hidden: true }],
    ["a spend code with a null unit_key", { unit_key: null, code: "winner_iterate", hidden: true }],
    ["a profile code with a unit_key", { unit_key: "v:1", code: "a_player", hidden: true }],
    ["a profile code with a unit_key on restore", { unit_key: "v:1", code: "excellent", hidden: false }],
    ["an unknown code", { unit_key: null, code: "made_up", hidden: true }],
    ["a code in the wrong case", { unit_key: null, code: "Strong", hidden: true }],
    ["a missing unit_key", { code: "strong", hidden: true }],
    ["a missing hidden", { unit_key: null, code: "strong" }],
    ["a non-boolean hidden", { unit_key: null, code: "strong", hidden: "true" }],
    ["an extra key", { unit_key: null, code: "strong", hidden: true, editor_id: 1 }],
    ["a malformed unit_key", { unit_key: "x:1", code: "fix_hook", hidden: true }],
  ])("400s %s and touches nothing", async (_name, body) => {
    const client = withHidden({ existing: false });
    expect((await tags.PUT(request("PUT", body), editorCtx())).status).toBe(400);
    expect(hiddenCalls(client)).toHaveLength(0);
  });

  it("404s an editor outside the workspace and touches nothing", async () => {
    const client = withHidden({ existing: false });
    expect((await tags.PUT(request("PUT", { unit_key: null, code: "strong", hidden: true }), editorCtx(WS, 999))).status).toBe(404);
    expect((await tags.PUT(request("PUT", { unit_key: null, code: "strong", hidden: true }), editorCtx(WS, "x"))).status).toBe(404);
    expect(hiddenCalls(client)).toHaveLength(0);
  });

  it("403s an editor, 404s an outsider, 401s a signed-out caller; nothing is touched", async () => {
    for (const [role, status] of [
      ["editor", 403],
      [null, 404],
    ] as const) {
      const client = withHidden({ existing: false }, role);
      expect((await tags.PUT(request("PUT", { unit_key: null, code: "strong", hidden: true }), editorCtx())).status).toBe(status);
      expect(hiddenCalls(client)).toHaveLength(0);
    }
    signIn({ userId: null });
    expect((await tags.PUT(request("PUT", { unit_key: null, code: "strong", hidden: true }), editorCtx())).status).toBe(401);
  });

  it("403s when RLS refuses; 500s on other database errors", async () => {
    withHidden({ existing: false, insert: pgError("42501") });
    expect((await tags.PUT(request("PUT", { unit_key: null, code: "strong", hidden: true }), editorCtx())).status).toBe(403);
    withHidden({ existing: false, remove: { data: null, error: { message: "boom" } } });
    expect((await tags.PUT(request("PUT", { unit_key: null, code: "strong", hidden: false }), editorCtx())).status).toBe(500);
    signIn({ handle: both(editorExists, (c) => (c.table === "editor_hidden_auto_tags" ? { data: null, error: { message: "boom" } } : undefined)) });
    expect((await tags.PUT(request("PUT", { unit_key: null, code: "strong", hidden: true }), editorCtx())).status).toBe(500);
  });
});

describe("DELETE /editors/:editorId/tags/:tagId", () => {
  it("deletes the editor's tag (200 { deleted, id })", async () => {
    const client = signIn({ handle: (c) => (c.table === "editor_tags" && c.op === "delete" ? ok({ id: 7 }) : undefined) });
    const response = await tag.DELETE(request("DELETE"), tagCtx(7));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true, id: 7 });
    const [del] = tagCalls(client);
    expect(eqValue(del, "id")).toBe(7);
    expect(eqValue(del, "workspace_id")).toBe(WS);
    expect(eqValue(del, "editor_id")).toBe(EDITOR);
  });

  it("404s a tag of another editor or workspace (no row deleted)", async () => {
    signIn({ handle: (c) => (c.table === "editor_tags" && c.op === "delete" ? ok(null) : undefined) });
    expect((await tag.DELETE(request("DELETE"), tagCtx(7, 6))).status).toBe(404);
  });

  it("404s bad ids without a query", async () => {
    const client = signIn();
    expect((await tag.DELETE(request("DELETE"), tagCtx("x"))).status).toBe(404);
    expect((await tag.DELETE(request("DELETE"), tagCtx(7, "0"))).status).toBe(404);
    expect(tagCalls(client)).toHaveLength(0);
  });

  it("403s an editor and 404s an outsider without deleting", async () => {
    for (const [role, status] of [
      ["editor", 403],
      [null, 404],
    ] as const) {
      const client = signIn({ role });
      expect((await tag.DELETE(request("DELETE"), tagCtx(7))).status).toBe(status);
      expect(tagCalls(client)).toHaveLength(0);
    }
  });

  it("500s on a database error", async () => {
    signIn({ handle: (c) => (c.table === "editor_tags" ? { data: null, error: { message: "boom" } } : undefined) });
    expect((await tag.DELETE(request("DELETE"), tagCtx(7))).status).toBe(500);
  });
});

describe("GET /my-performance/tags", () => {
  const myEditor: Handler = (call) =>
    call.table === "editors" && eqValue(call, "user_id") === USER && eqValue(call, "workspace_id") === WS ? ok({ id: EDITOR }) : undefined;

  it("returns only the caller's own unit tags", async () => {
    const rows = [{ id: 2, unit_key: "v:123", label: "Great hook" }];
    const client = signIn({ role: "editor", handle: both(myEditor, (c) => (c.table === "editor_tags" ? ok(rows) : undefined)) });
    const response = await mine.GET(request("GET"), wsCtx());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ tags: rows, hidden: [] });

    const editorLookup = client.calls.find((c) => c.table === "editors");
    expect(eqValue(editorLookup, "is_active")).toBe(true);
    const [read] = tagCalls(client);
    expect(eqValue(read, "workspace_id")).toBe(WS);
    expect(eqValue(read, "editor_id")).toBe(EDITOR);
    expect(read?.filters).toContainEqual({ method: "not", args: ["unit_key", "is", null] });
    expect(read?.columns).toBe("id, unit_key, label");
  });

  it("an owner with an editor profile still gets only their own unit tags", async () => {
    const client = signIn({ role: "owner", handle: both(myEditor, (c) => (c.table === "editor_tags" ? ok([]) : undefined)) });
    expect((await mine.GET(request("GET"), wsCtx())).status).toBe(200);
    const [read] = tagCalls(client);
    expect(eqValue(read, "editor_id")).toBe(EDITOR);
    expect(read?.filters).toContainEqual({ method: "not", args: ["unit_key", "is", null] });
  });

  it("500s rather than leak a profile tag or an extra field", async () => {
    signIn({ role: "editor", handle: both(myEditor, (c) => (c.table === "editor_tags" ? ok([{ id: 1, unit_key: null, label: "x" }]) : undefined)) });
    expect((await mine.GET(request("GET"), wsCtx())).status).toBe(500);
    signIn({
      role: "editor",
      handle: both(myEditor, (c) => (c.table === "editor_tags" ? ok([{ id: 1, unit_key: "v:1", label: "x", editor_id: 9 }]) : undefined)),
    });
    expect((await mine.GET(request("GET"), wsCtx())).status).toBe(500);
  });

  it("returns the craft codes hidden on the caller's own units, filtered to editor-safe codes", async () => {
    const hidden = [
      { unit_key: "v:123", code: "fix_hook" },
      { unit_key: "a:9", code: "strong_craft" },
    ];
    const client = signIn({ role: "editor", handle: both(myEditor, (c) => (c.table === "editor_hidden_auto_tags" ? ok(hidden) : undefined)) });
    const response = await mine.GET(request("GET"), wsCtx());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ tags: [], hidden });
    const [read] = hiddenCalls(client);
    expect(eqValue(read, "workspace_id")).toBe(WS);
    expect(eqValue(read, "editor_id")).toBe(EDITOR);
    expect(read?.columns).toBe("unit_key, code");
    expect(read?.filters).toContainEqual({ method: "not", args: ["unit_key", "is", null] });
    expect(read?.filters).toContainEqual({
      method: "in",
      args: ["code", ["fix_hook", "fix_body", "fix_cta_or_lp", "low_data", "short_video", "strong_craft"]],
    });
  });

  it.each([
    ["winner_iterate", { unit_key: "v:1", code: "winner_iterate" }],
    ["testing_low_spend", { unit_key: "v:1", code: "testing_low_spend" }],
    ["a profile code", { unit_key: null, code: "a_player" }],
    ["a profile-scoped low_data", { unit_key: null, code: "low_data" }],
    ["an extra key", { unit_key: "v:1", code: "fix_hook", editor_id: 9 }],
  ])("500s rather than leak a hidden row with %s", async (_name, row) => {
    signIn({ role: "editor", handle: both(myEditor, (c) => (c.table === "editor_hidden_auto_tags" ? ok([row]) : undefined)) });
    expect((await mine.GET(request("GET"), wsCtx())).status).toBe(500);
  });

  it("403s a member without an active editor profile", async () => {
    const client = signIn({ role: "editor" });
    const response = await mine.GET(request("GET"), wsCtx());
    expect(response.status).toBe(403);
    expect(tagCalls(client)).toHaveLength(0);
    expect(hiddenCalls(client)).toHaveLength(0);
  });

  it("404s an outsider and a bad workspace id; 401s a signed-out caller", async () => {
    signIn({ role: null, handle: myEditor });
    expect((await mine.GET(request("GET"), wsCtx())).status).toBe(404);
    expect((await mine.GET(request("GET"), wsCtx("abc"))).status).toBe(404);
    signIn({ userId: null });
    expect((await mine.GET(request("GET"), wsCtx())).status).toBe(401);
  });
});
