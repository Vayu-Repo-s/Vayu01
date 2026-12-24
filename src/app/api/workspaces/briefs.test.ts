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

const briefs = await import("./[workspaceId]/briefs/route");
const brief = await import("./[workspaceId]/briefs/[briefId]/route");
const transition = await import("./[workspaceId]/briefs/[briefId]/[action]/route");

const WS = 10;
const DRIVE = "https://drive.google.com/file/d/abc123/view";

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
      return handle(call) ?? ok(call.single ? null : []);
    },
  });
  return state.user;
}

function request(method: string, path: string, body?: unknown) {
  return new NextRequest(`http://localhost/api/workspaces${path}`, {
    method,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
}

const ctx = <P extends Record<string, string>>(params: P) => ({ params: Promise.resolve(params) });
const ws = (workspaceId: string | number = WS) => ctx({ workspaceId: String(workspaceId) });
const briefCtx = (briefId = "5", workspaceId: string | number = WS) => ctx({ workspaceId: String(workspaceId), briefId });
const actionCtx = (action: string, briefId = "5", workspaceId: string | number = WS) =>
  ctx({ workspaceId: String(workspaceId), briefId, action });

const writes = (client: FakeClient) => client.calls.filter((c) => c.op !== "select");
const rpcCalls = (client: FakeClient) => client.calls.filter((c) => c.op === "rpc");

const BRIEF = {
  id: 5,
  workspace_id: WS,
  editor_id: 1,
  product_id: 2,
  role: "hook",
  title: "Hook pack",
  brief_url: null,
  notes: null,
  due_at: null,
  status: "assigned",
  source: "admin_assigned",
  assigned_at: "2026-12-19T10:00:00+00:00",
  accepted_at: null,
  first_submitted_at: null,
  last_submitted_at: null,
  approved_at: null,
  cancelled_at: null,
  drive_url: null,
  revision_count: 0,
  created_by: "user-1",
  created_at: "2026-12-19T10:00:00+00:00",
  updated_at: "2026-12-19T10:00:00+00:00",
};

/** Every brief route, called with a valid-looking request. */
const ROUTES: { name: string; managerOnly: boolean; call: (workspaceId?: string | number) => Promise<Response> }[] = [
  { name: "GET briefs", managerOnly: false, call: (w) => briefs.GET(request("GET", "/x/briefs"), ws(w)) },
  {
    name: "POST briefs",
    managerOnly: true,
    call: (w) => briefs.POST(request("POST", "/x/briefs", { editor_id: 1, product_id: 2, role: "hook", title: "T" }), ws(w)),
  },
  { name: "GET brief", managerOnly: false, call: (w) => brief.GET(request("GET", "/x/briefs/5"), briefCtx("5", w)) },
  { name: "PATCH brief", managerOnly: true, call: (w) => brief.PATCH(request("PATCH", "/x/briefs/5", { title: "T" }), briefCtx("5", w)) },
  { name: "POST accept", managerOnly: false, call: (w) => transition.POST(request("POST", "/x/briefs/5/accept"), actionCtx("accept", "5", w)) },
];

beforeEach(() => {
  state.user = null;
  state.admin = null;
});

describe("brief routes: access", () => {
  it.each(ROUTES)("$name: 401 when signed out, before any query", async ({ call }) => {
    state.user = createFakeSupabase({ respond: () => ok(null), userId: null });
    expect((await call()).status).toBe(401);
    expect(state.user.calls).toEqual([]);
  });

  it.each(ROUTES)("$name: 404 for a workspace the user isn't in, with no write", async ({ call }) => {
    const user = signIn({ role: null });
    expect((await call()).status).toBe(404);
    expect(writes(user)).toEqual([]);
  });

  it.each(ROUTES)("$name: 404 for a malformed workspace id", async ({ call }) => {
    const user = signIn();
    expect((await call("abc")).status).toBe(404);
    expect(user.calls).toEqual([]);
  });

  it.each(ROUTES.filter((r) => r.managerOnly))("$name: 403 for an editor, with no write", async ({ call }) => {
    const user = signIn({ role: "editor" });
    expect((await call()).status).toBe(403);
    expect(writes(user)).toEqual([]);
  });

  it("never touches the admin client", async () => {
    signIn({ handle: (c) => (c.op === "rpc" ? ok({ ...BRIEF, status: "in_progress" }) : undefined) });
    const admin = createFakeSupabase({ respond: () => ok(null) });
    state.admin = admin;
    for (const route of ROUTES) await route.call();
    expect(admin.calls).toEqual([]);
  });
});

describe("GET /briefs", () => {
  it("lists the workspace's briefs newest first for an owner", async () => {
    const user = signIn({ handle: (c) => (c.table === "briefs" ? ok([BRIEF]) : undefined) });
    const response = await briefs.GET(request("GET", "/x/briefs"), ws());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ briefs: [BRIEF] });
    const read = user.calls.find((c) => c.table === "briefs");
    expect(eqValue(read, "workspace_id")).toBe(WS);
    expect(read?.filters.filter((f) => f.method === "order").map((f) => f.args[0])).toEqual(["assigned_at", "id"]);
  });

  it("lets an editor list (RLS keeps it to their own briefs)", async () => {
    const user = signIn({ role: "editor", handle: (c) => (c.table === "briefs" ? ok([BRIEF]) : undefined) });
    const response = await briefs.GET(request("GET", "/x/briefs"), ws());
    expect(response.status).toBe(200);
    expect(user.calls.some((c) => c.table === "briefs")).toBe(true);
  });

  it("applies the filters", async () => {
    const user = signIn();
    await briefs.GET(request("GET", "/x/briefs?status=waiting_for_review&editor_id=1&product_id=2&role=cta"), ws());
    const read = user.calls.find((c) => c.table === "briefs");
    expect(eqValue(read, "status")).toBe("waiting_for_review");
    expect(eqValue(read, "editor_id")).toBe(1);
    expect(eqValue(read, "product_id")).toBe(2);
    expect(eqValue(read, "role")).toBe("cta");
  });

  it.each(["status=done", "role=intro", "editor_id=abc", "product_id=-1"])("400 for %s", async (query) => {
    const user = signIn();
    expect((await briefs.GET(request("GET", `/x/briefs?${query}`), ws())).status).toBe(400);
    expect(user.calls.some((c) => c.table === "briefs")).toBe(false);
  });

  it("500 when the read fails", async () => {
    signIn({ handle: (c) => (c.table === "briefs" ? fail("down") : undefined) });
    expect((await briefs.GET(request("GET", "/x/briefs"), ws())).status).toBe(500);
  });
});

describe("POST /briefs", () => {
  const body = { editor_id: 1, product_id: 2, role: "hook", title: "  Hook pack  ", due_at: "2026-12-24T18:00:00Z" };
  const active: Handler = (c) => {
    if (c.table === "editors" || c.table === "products") return ok({ id: eqValue(c, "id"), is_active: true });
    if (c.table === "briefs" && c.op === "insert") return ok(BRIEF);
    return undefined;
  };

  it("creates the brief in the caller's workspace (201)", async () => {
    const user = signIn({ handle: active });
    const response = await briefs.POST(request("POST", "/x/briefs", body), ws());
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ brief: BRIEF });
    const insert = writes(user).find((c) => c.table === "briefs");
    expect(insert?.payload).toEqual({
      editor_id: 1,
      product_id: 2,
      role: "hook",
      title: "Hook pack",
      due_at: "2026-12-24T18:00:00Z",
      workspace_id: WS,
    });
  });

  it("lets an admin create", async () => {
    signIn({ role: "admin", handle: active });
    expect((await briefs.POST(request("POST", "/x/briefs", body), ws())).status).toBe(201);
  });

  it.each([
    ["a status", { ...body, status: "approved" }],
    ["a workspace_id", { ...body, workspace_id: 99 }],
    ["an http brief_url", { ...body, brief_url: "http://docs.google.com/x" }],
    ["a blank title", { ...body, title: " " }],
    ["no editor", { ...body, editor_id: undefined }],
  ])("400 for %s, with no write", async (_label, payload) => {
    const user = signIn({ handle: active });
    expect((await briefs.POST(request("POST", "/x/briefs", payload), ws())).status).toBe(400);
    expect(writes(user)).toEqual([]);
  });

  it.each([
    ["editors", "Editor not found."],
    ["products", "Product not found."],
  ])("404 when the %s row isn't in this workspace", async (table, message) => {
    const user = signIn({ handle: (c) => (c.table === table ? ok(null) : active(c)) });
    const response = await briefs.POST(request("POST", "/x/briefs", body), ws());
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { message } });
    expect(writes(user)).toEqual([]);
  });

  it.each([
    ["editors", "editor_archived"],
    ["products", "product_archived"],
  ])("422 when the %s row is archived", async (table, reason) => {
    const user = signIn({ handle: (c) => (c.table === table ? ok({ id: 1, is_active: false }) : active(c)) });
    const response = await briefs.POST(request("POST", "/x/briefs", body), ws());
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { reason } });
    expect(writes(user)).toEqual([]);
  });

  it("422 when the database trigger catches an archive race", async () => {
    signIn({ handle: (c) => (c.op === "insert" ? pgError("23514", "editor_archived") : active(c)) });
    const response = await briefs.POST(request("POST", "/x/briefs", body), ws());
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { reason: "editor_archived" } });
  });

  it("403 when RLS refuses the insert", async () => {
    signIn({ handle: (c) => (c.op === "insert" ? pgError("42501") : active(c)) });
    expect((await briefs.POST(request("POST", "/x/briefs", body), ws())).status).toBe(403);
  });
});

describe("GET /briefs/:briefId", () => {
  const revisions = [
    { id: 1, brief_id: 5, round_number: 1, feedback: "Tighter", requested_at: "x", requested_by: "u", submitted_at: null, drive_url: null },
  ];

  it("returns the brief and its rounds", async () => {
    const user = signIn({
      role: "editor",
      handle: (c) => (c.table === "briefs" ? ok(BRIEF) : c.table === "brief_revisions" ? ok(revisions) : undefined),
    });
    const response = await brief.GET(request("GET", "/x/briefs/5"), briefCtx());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ brief: BRIEF, revisions });
    const read = user.calls.find((c) => c.table === "brief_revisions");
    expect(eqValue(read, "brief_id")).toBe(5);
    expect(eqValue(read, "workspace_id")).toBe(WS);
  });

  it("404 when RLS hides it (another editor's brief)", async () => {
    signIn({ role: "editor" });
    expect((await brief.GET(request("GET", "/x/briefs/5"), briefCtx())).status).toBe(404);
  });

  it("404 for a malformed brief id, before any read", async () => {
    const user = signIn();
    expect((await brief.GET(request("GET", "/x/briefs/abc"), briefCtx("abc"))).status).toBe(404);
    expect(user.calls.some((c) => c.table === "briefs")).toBe(false);
  });
});

describe("PATCH /briefs/:briefId", () => {
  it("updates the metadata only", async () => {
    const user = signIn({ handle: (c) => (c.op === "update" ? ok({ ...BRIEF, title: "New" }) : undefined) });
    const patch = { title: " New ", brief_url: null, notes: "Use the blue bottle", due_at: null };
    const response = await brief.PATCH(request("PATCH", "/x/briefs/5", patch), briefCtx());
    expect(response.status).toBe(200);
    const update = writes(user)[0];
    expect(update?.payload).toEqual({ title: "New", brief_url: null, notes: "Use the blue bottle", due_at: null });
    expect(eqValue(update, "id")).toBe(5);
    expect(eqValue(update, "workspace_id")).toBe(WS);
  });

  it.each([
    ["status", { status: "approved" }],
    ["editor_id", { editor_id: 2 }],
    ["drive_url", { drive_url: DRIVE }],
    ["approved_at", { approved_at: "2026-12-19T00:00:00Z" }],
    ["nothing", {}],
  ])("400 for %s, with no write", async (_label, patch) => {
    const user = signIn();
    expect((await brief.PATCH(request("PATCH", "/x/briefs/5", patch), briefCtx())).status).toBe(400);
    expect(writes(user)).toEqual([]);
  });

  it("404 when no row matched", async () => {
    signIn({ handle: (c) => (c.op === "update" ? ok(null) : undefined) });
    expect((await brief.PATCH(request("PATCH", "/x/briefs/5", { title: "N" }), briefCtx())).status).toBe(404);
  });

  it("409 for a closed brief (guard trigger)", async () => {
    signIn({ handle: (c) => (c.op === "update" ? pgError("55000", "brief_closed") : undefined) });
    const response = await brief.PATCH(request("PATCH", "/x/briefs/5", { title: "N" }), briefCtx());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { reason: "brief_closed" } });
  });
});

describe("POST /briefs/:briefId/:action", () => {
  const answer = (result: FakeResult): Handler => (c) => (c.op === "rpc" && c.table === "transition_brief" ? result : undefined);

  it.each([
    ["accept", "editor", undefined, { p_action: "accept" }],
    ["submit", "editor", { drive_url: ` ${DRIVE} ` }, { p_action: "submit", p_drive_url: DRIVE }],
    ["request-revision", "owner", { feedback: "Tighter hook" }, { p_action: "request_revision", p_feedback: "Tighter hook" }],
    ["request-revision", "admin", {}, { p_action: "request_revision" }],
    ["approve", "owner", undefined, { p_action: "approve" }],
    ["cancel", "admin", {}, { p_action: "cancel" }],
  ] as const)("%s as %s calls transition_brief", async (action, role, body, args) => {
    const user = signIn({ role, handle: answer(ok({ ...BRIEF, status: "in_progress" })) });
    const response = await transition.POST(request("POST", `/x/briefs/5/${action}`, body), actionCtx(action));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ brief: { ...BRIEF, status: "in_progress" } });
    expect(rpcCalls(user)).toHaveLength(1);
    expect(rpcCalls(user)[0]?.table).toBe("transition_brief");
    expect(rpcCalls(user)[0]?.payload).toEqual({ p_workspace_id: WS, p_brief_id: 5, ...args });
    expect(writes(user).filter((c) => c.op !== "rpc")).toEqual([]);
  });

  it.each(["reject", "request_revision", "constructor", "status"])("404 for the unknown action %s, before any query", async (action) => {
    const user = signIn();
    expect((await transition.POST(request("POST", `/x/briefs/5/${action}`), actionCtx(action))).status).toBe(404);
    expect(user.calls).toEqual([]);
  });

  it.each([
    ["submit without a link", "submit", {}],
    ["submit with an http link", "submit", { drive_url: "http://drive.google.com/x" }],
    ["submit with a javascript link", "submit", { drive_url: "javascript:alert(1)" }],
    ["submit with user info", "submit", { drive_url: "https://u:p@drive.google.com/x" }],
    ["accept with a body field", "accept", { drive_url: DRIVE }],
    ["approve with a status", "approve", { status: "approved" }],
    ["long feedback", "request-revision", { feedback: "x".repeat(5001) }],
    ["invalid JSON", "accept", "{not json"],
  ])("400 for %s, with no RPC", async (_label, action, body) => {
    const user = signIn({ role: "editor" });
    expect((await transition.POST(request("POST", `/x/briefs/5/${action}`, body), actionCtx(action))).status).toBe(400);
    expect(rpcCalls(user)).toEqual([]);
  });

  it("404 for a malformed brief id", async () => {
    const user = signIn();
    expect((await transition.POST(request("POST", "/x/briefs/x/approve"), actionCtx("approve", "x"))).status).toBe(404);
    expect(rpcCalls(user)).toEqual([]);
  });

  it("403 cannot_self_approve when an owner approves their own editor row's brief", async () => {
    signIn({ role: "owner", handle: answer(pgError("42501", "cannot_self_approve")) });
    const response = await transition.POST(request("POST", "/x/briefs/5/approve"), actionCtx("approve"));
    expect(response.status).toBe(403);
    const json: { error: { reason?: string; message?: string } } = await response.json();
    expect(json.error.reason).toBe("cannot_self_approve");
    expect(json.error.message).toBe("You cannot approve your own brief.");
  });

  it.each([
    ["P0002", "brief_not_found", 404, undefined],
    ["42501", "brief_editor_only", 403, "brief_editor_only"],
    ["42501", "brief_manager_only", 403, "brief_manager_only"],
    ["42501", "cannot_self_approve", 403, "cannot_self_approve"],
    ["55000", "brief_invalid_transition", 409, "brief_invalid_transition"],
    ["55000", "brief_closed", 409, "brief_closed"],
    ["23514", "invalid_drive_url", 422, "invalid_drive_url"],
    ["22023", "invalid_feedback", 422, "invalid_feedback"],
    ["XX000", undefined, 500, undefined],
  ])("maps RPC error %s %s to %i", async (code, hint, status, reason) => {
    signIn({ role: "editor", handle: answer(pgError(code, hint)) });
    const response = await transition.POST(request("POST", "/x/briefs/5/accept"), actionCtx("accept"));
    expect(response.status).toBe(status);
    const json: { error: { reason?: string } } = await response.json();
    expect(json.error.reason).toBe(reason);
  });
});
