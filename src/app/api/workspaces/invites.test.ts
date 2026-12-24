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

const invites = await import("./[workspaceId]/invites/route");
const invite = await import("./[workspaceId]/invites/[inviteId]/route");
const members = await import("./[workspaceId]/members/route");
const member = await import("./[workspaceId]/members/[userId]/route");
const accept = await import("../invites/accept/route");

const WS = 10;
const TOKEN = "Abc_-0123456789abcdefghijklmnopqrstuvwxyzAB";

type Role = "owner" | "admin" | "editor" | null;
type Handler = (call: FakeCall) => FakeResult | undefined;

const eqValue = (call: FakeCall | undefined, column: string): unknown =>
  call?.filters.find((f) => f.method === "eq" && f.args[0] === column)?.args[1];

const pgError = (code: string, hint?: string): FakeResult => ({
  data: null,
  error: { code, message: "secret internal db detail", hint },
});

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
  return new NextRequest(`http://localhost/api${path}`, {
    method,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
}

const ctx = <P extends Record<string, string>>(params: P) => ({ params: Promise.resolve(params) });
const ws = (workspaceId: string | number = WS) => ctx({ workspaceId: String(workspaceId) });
const inviteCtx = (inviteId = "7", workspaceId: string | number = WS) => ctx({ workspaceId: String(workspaceId), inviteId });

const writes = (client: FakeClient) => client.calls.filter((c) => c.op !== "select");
const rpcCalls = (client: FakeClient) => client.calls.filter((c) => c.op === "rpc");

const INVITE_META = {
  id: 7,
  workspace_id: WS,
  email: "ivy@example.com",
  role: "editor",
  editor_id: 3,
  created_at: "2026-12-19T10:00:00+00:00",
  expires_at: "2026-12-26T10:00:00+00:00",
  invited_by: "user-1",
};
const CREATED = { ...INVITE_META, token: TOKEN };
const ROW = { ...INVITE_META, accepted_at: null, accepted_by: null, revoked_at: "2026-12-19T11:00:00+00:00", revoked_by: "user-1" };
const MEMBER_ID = "00000000-0000-4000-8000-000000000002";
const memberCtx = (userId = MEMBER_ID, workspaceId: string | number = WS) => ctx({ workspaceId: String(workspaceId), userId });
const MEMBER = { user_id: "user-1", role: "owner", created_at: "2026-12-19T09:00:00+00:00" };

/** Every workspace-scoped invite route (all Owner/Admin only), called with a valid-looking request. */
const ROUTES: { name: string; call: (workspaceId?: string | number) => Promise<Response> }[] = [
  { name: "GET invites", call: (w) => invites.GET(request("GET", "/workspaces/x/invites"), ws(w)) },
  {
    name: "POST invites",
    call: (w) => invites.POST(request("POST", "/workspaces/x/invites", { email: "ivy@example.com", role: "editor" }), ws(w)),
  },
  { name: "DELETE invite", call: (w) => invite.DELETE(request("DELETE", "/workspaces/x/invites/7"), inviteCtx("7", w)) },
  { name: "DELETE member", call: (w) => member.DELETE(request("DELETE", "/workspaces/x/members/u"), memberCtx(MEMBER_ID, w)) },
  { name: "GET members", call: (w) => members.GET(request("GET", "/workspaces/x/members"), ws(w)) },
];

beforeEach(() => {
  state.user = null;
  state.admin = null;
});

describe("invite and member routes: access", () => {
  it.each(ROUTES)("$name: 401 when signed out, before any query", async ({ call }) => {
    state.user = createFakeSupabase({ respond: () => ok(null), userId: null });
    expect((await call()).status).toBe(401);
    expect(state.user.calls).toEqual([]);
  });

  it.each(ROUTES)("$name: 404 for a workspace the user isn't in, with no RPC", async ({ call }) => {
    const user = signIn({ role: null });
    expect((await call()).status).toBe(404);
    expect(writes(user)).toEqual([]);
  });

  it.each(ROUTES)("$name: 404 for a malformed workspace id", async ({ call }) => {
    const user = signIn();
    expect((await call("abc")).status).toBe(404);
    expect(user.calls).toEqual([]);
  });

  it.each(ROUTES)("$name: 403 for an editor, with no RPC or invite read", async ({ call }) => {
    const user = signIn({ role: "editor" });
    expect((await call()).status).toBe(403);
    expect(writes(user)).toEqual([]);
    expect(user.calls.filter((c) => c.table === "workspace_invites")).toEqual([]);
  });

  it("accept: 401 when signed out, before any query", async () => {
    state.user = createFakeSupabase({ respond: () => ok(null), userId: null });
    expect((await accept.POST(request("POST", "/invites/accept", { token: TOKEN }))).status).toBe(401);
    expect(state.user.calls).toEqual([]);
  });

  it("never touches the admin client", async () => {
    signIn({
      handle: (c) => {
        if (c.table === "create_workspace_invite") return ok([CREATED]);
        if (c.table === "revoke_workspace_invite") return ok([ROW]);
        if (c.table === "accept_workspace_invite") return ok([{ workspace_id: WS, role: "editor", editor_id: 3 }]);
        return undefined;
      },
    });
    const admin = createFakeSupabase({ respond: () => ok(null) });
    state.admin = admin;
    for (const route of ROUTES) await route.call();
    await accept.POST(request("POST", "/invites/accept", { token: TOKEN }));
    expect(admin.calls).toEqual([]);
  });
});

describe("GET /invites", () => {
  it("lists the workspace's invites newest first, without the token hash", async () => {
    const user = signIn({ role: "admin", handle: (c) => (c.table === "workspace_invites" ? ok([ROW]) : undefined) });
    const response = await invites.GET(request("GET", "/workspaces/x/invites"), ws());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ invites: [ROW] });
    expect(JSON.stringify(body)).not.toMatch(/token/);

    const read = user.calls.find((c) => c.table === "workspace_invites");
    expect(eqValue(read, "workspace_id")).toBe(WS);
    expect(read?.columns).not.toMatch(/token/);
    expect(read?.filters.filter((f) => f.method === "order").map((f) => f.args[0])).toEqual(["created_at", "id"]);
  });

  it("500 when the read fails, without leaking the database error", async () => {
    signIn({ handle: (c) => (c.table === "workspace_invites" ? fail("secret internal db detail") : undefined) });
    const response = await invites.GET(request("GET", "/workspaces/x/invites"), ws());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toMatch(/secret/);
  });
});

describe("POST /invites", () => {
  const post = (body: unknown) => invites.POST(request("POST", "/workspaces/x/invites", body), ws());

  it("creates through the RPC with a normalised email and returns the token once", async () => {
    const user = signIn({ handle: (c) => (c.table === "create_workspace_invite" ? ok([CREATED]) : undefined) });
    const response = await post({ email: "  Ivy@Example.COM ", role: "editor", editor_id: 3 });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ invite: INVITE_META, token: TOKEN, invite_path: `/invite#token=${TOKEN}` });
    expect(rpcCalls(user)).toHaveLength(1);
    expect(rpcCalls(user)[0].payload).toEqual({ p_workspace_id: WS, p_email: "ivy@example.com", p_role: "editor", p_editor_id: 3 });
    // No direct table write: token_hash is only ever set inside the RPC.
    expect(user.calls.filter((c) => c.table === "workspace_invites")).toEqual([]);
  });

  it("lets the owner invite an admin", async () => {
    const user = signIn({ handle: (c) => (c.table === "create_workspace_invite" ? ok([{ ...CREATED, role: "admin", editor_id: null }]) : undefined) });
    const response = await post({ email: "adam@example.com", role: "admin" });
    expect(response.status).toBe(201);
    expect(rpcCalls(user)[0].payload).toEqual({ p_workspace_id: WS, p_email: "adam@example.com", p_role: "admin" });
  });

  it("403 for an admin inviting an admin, before the RPC", async () => {
    const user = signIn({ role: "admin" });
    const response = await post({ email: "adam@example.com", role: "admin" });
    expect(response.status).toBe(403);
    expect((await response.json()).error.reason).toBe("invite_owner_only");
    expect(rpcCalls(user)).toEqual([]);
  });

  it("lets an admin invite an editor", async () => {
    signIn({ role: "admin", handle: (c) => (c.table === "create_workspace_invite" ? ok([CREATED]) : undefined) });
    expect((await post({ email: "ivy@example.com", role: "editor" })).status).toBe(201);
  });

  it.each([
    ["an owner role", { email: "a@example.com", role: "owner" }],
    ["an admin with an editor profile", { email: "a@example.com", role: "admin", editor_id: 3 }],
    ["a bad email", { email: "not-an-email", role: "editor" }],
    ["a token_hash field", { email: "a@example.com", role: "editor", token_hash: "0".repeat(64) }],
  ])("400 for %s, with no RPC", async (_name, body) => {
    const user = signIn();
    expect((await post(body)).status).toBe(400);
    expect(rpcCalls(user)).toEqual([]);
  });

  it("400 for a body that isn't JSON", async () => {
    signIn();
    expect((await post("{nope")).status).toBe(400);
  });

  it.each([
    ["23505", undefined, 409, "invite_pending"],
    ["23503", undefined, 404, undefined],
    ["23514", "editor_archived", 422, "editor_archived"],
    ["23514", "editor_already_linked", 422, "editor_already_linked"],
    ["42501", "invite_owner_only", 403, "invite_owner_only"],
    ["P0002", "workspace_not_found", 404, undefined],
  ])("maps %s %s to %i", async (code, hint, status, reason) => {
    signIn({ handle: (c) => (c.table === "create_workspace_invite" ? pgError(code, hint) : undefined) });
    const response = await post({ email: "ivy@example.com", role: "editor", editor_id: 3 });
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body.error.reason).toBe(reason);
    expect(JSON.stringify(body)).not.toMatch(/secret/);
  });

  it("500 when the RPC returns an unexpected shape", async () => {
    signIn({ handle: (c) => (c.table === "create_workspace_invite" ? ok([]) : undefined) });
    expect((await post({ email: "ivy@example.com", role: "editor" })).status).toBe(500);
  });
});

describe("DELETE /invites/:inviteId", () => {
  const del = (inviteId = "7") => invite.DELETE(request("DELETE", `/workspaces/x/invites/${inviteId}`), inviteCtx(inviteId));

  it("revokes through the RPC and returns the invite without its hash", async () => {
    const user = signIn({ handle: (c) => (c.table === "revoke_workspace_invite" ? ok([ROW]) : undefined) });
    const response = await del();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ invite: ROW });
    expect(JSON.stringify(body)).not.toMatch(/token/);
    expect(rpcCalls(user)[0].payload).toEqual({ p_workspace_id: WS, p_invite_id: 7 });
  });

  it("404 for a malformed invite id, with no RPC", async () => {
    const user = signIn();
    expect((await del("abc")).status).toBe(404);
    expect(rpcCalls(user)).toEqual([]);
  });

  it.each([
    ["P0002", "invite_not_found", 404, undefined],
    ["55000", "invite_closed", 409, "invite_closed"],
    ["42501", "invite_owner_only", 403, "invite_owner_only"],
  ])("maps %s %s to %i", async (code, hint, status, reason) => {
    signIn({ handle: (c) => (c.table === "revoke_workspace_invite" ? pgError(code, hint) : undefined) });
    const response = await del();
    expect(response.status).toBe(status);
    expect((await response.json()).error.reason).toBe(reason);
  });
});

describe("DELETE /members/:userId", () => {
  const del = (userId = MEMBER_ID) => member.DELETE(request("DELETE", `/workspaces/x/members/${userId}`), memberCtx(userId));
  const REMOVED = { user_id: MEMBER_ID, role: "editor", unlinked_editor_id: 3 };
  const removing = (result: FakeResult): Handler => (c) => (c.table === "remove_workspace_member" ? result : undefined);

  it.each(["owner", "admin"] as const)("removes a member through the RPC only, as an %s", async (role) => {
    const user = signIn({ role, handle: removing(ok([REMOVED])) });
    const response = await del();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ removed: true, ...REMOVED });
    expect(writes(user)).toHaveLength(1);
    expect(rpcCalls(user)[0].payload).toEqual({ p_workspace_id: WS, p_user_id: MEMBER_ID });
  });

  it("answers null when no editor profile was linked", async () => {
    signIn({ handle: removing(ok([{ ...REMOVED, role: "admin", unlinked_editor_id: null }])) });
    expect(await (await del()).json()).toEqual({ removed: true, user_id: MEMBER_ID, role: "admin", unlinked_editor_id: null });
  });

  it("404 for a malformed user id, with no RPC", async () => {
    const user = signIn();
    expect((await del("7")).status).toBe(404);
    expect(rpcCalls(user)).toEqual([]);
  });

  it("refuses a cross-site request before reading anything", async () => {
    const user = signIn();
    const cross = new NextRequest("http://localhost/api/x", { method: "DELETE", headers: { "sec-fetch-site": "cross-site" } });
    expect((await member.DELETE(cross, memberCtx())).status).toBe(403);
    expect(user.calls).toEqual([]);
  });

  it.each([
    ["P0002", "member_not_found", 404, undefined],
    ["P0002", "workspace_not_found", 404, undefined],
    ["42501", "member_owner_only", 403, "member_owner_only"],
    ["42501", "member_manager_only", 403, "member_manager_only"],
    ["42501", undefined, 403, undefined],
    ["23514", "last_owner_required", 422, "last_owner_required"],
    ["23514", "active_billing_payer", 422, "active_billing_payer"],
    ["XX000", undefined, 500, undefined],
  ])("maps %s %s to %i without the database text", async (code, hint, status, reason) => {
    signIn({ handle: removing(pgError(code, hint)) });
    const response = await del();
    expect(response.status).toBe(status);
    const text = await response.text();
    expect(text).not.toContain("secret internal");
    expect(JSON.parse(text).error.reason).toBe(reason);
  });

  it("tells the owner to cancel the plan before removing who pays for it", async () => {
    signIn({ handle: removing(pgError("23514", "active_billing_payer")) });
    expect((await (await del()).json()).error).toMatchObject({
      reason: "active_billing_payer",
      message: "Cancel the active subscription before removing the paying owner.",
    });
  });

  it.each([[[]], [[{ ...REMOVED, email: "x@example.com" }]], [null]])("500 for an unexpected answer %j", async (rows) => {
    signIn({ handle: removing(ok(rows)) });
    expect((await del()).status).toBe(500);
  });
});

describe("POST /invites/accept", () => {
  const post = (body: unknown) => accept.POST(request("POST", "/invites/accept", body));

  it("accepts through the RPC and returns the membership", async () => {
    const user = signIn({
      role: null,
      handle: (c) => (c.table === "accept_workspace_invite" ? ok([{ workspace_id: WS, role: "editor", editor_id: 3 }]) : undefined),
    });
    const response = await post({ token: TOKEN });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ workspace_id: WS, role: "editor", editor_id: 3 });
    expect(rpcCalls(user)).toHaveLength(1);
    expect(rpcCalls(user)[0].payload).toEqual({ p_token: TOKEN });
  });

  it("answers a malformed token like an unknown one, without calling the RPC", async () => {
    const user = signIn({ role: null });
    const malformed = await post({ token: "short" });
    signIn({ role: null, handle: (c) => (c.table === "accept_workspace_invite" ? pgError("P0002", "invite_invalid") : undefined) });
    const unknown = await post({ token: TOKEN });
    expect(malformed.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await malformed.json()).toEqual(await unknown.json());
    expect(rpcCalls(user)).toEqual([]);
  });

  it.each([
    ["over 200 characters", "A".repeat(201)],
    ["one character too long", `${TOKEN}A`],
    ["base64 padding", `${TOKEN.slice(1)}=`],
    ["empty", ""],
  ])("answers a token %s with the uniform 404 and no RPC", async (_name, token) => {
    const user = signIn({ role: null });
    const response = await post({ token });
    expect(response.status).toBe(404);
    expect((await response.json()).error.reason).toBe("invite_invalid");
    expect(rpcCalls(user)).toEqual([]);
  });

  it("does not leak the database message for an unusable token", async () => {
    signIn({ role: null, handle: (c) => (c.table === "accept_workspace_invite" ? pgError("P0002", "invite_invalid") : undefined) });
    const body = await (await post({ token: TOKEN })).json();
    expect(body.error.reason).toBe("invite_invalid");
    expect(JSON.stringify(body)).not.toMatch(/secret/);
  });

  it.each([
    ["invite_editor_unavailable", 409],
    ["editor_profile_exists", 409],
  ])("maps 55000 %s to %i", async (hint, status) => {
    signIn({ role: null, handle: (c) => (c.table === "accept_workspace_invite" ? pgError("55000", hint) : undefined) });
    const response = await post({ token: TOKEN });
    expect(response.status).toBe(status);
    expect((await response.json()).error.reason).toBe(hint);
  });

  it.each([
    ["no token", {}],
    ["a number", { token: 1 }],
    ["an extra field", { token: TOKEN, email: "ivy@example.com" }],
  ])("400 for %s", async (_name, body) => {
    const user = signIn({ role: null });
    expect((await post(body)).status).toBe(400);
    expect(rpcCalls(user)).toEqual([]);
  });

  it("500 when the RPC returns an unexpected shape", async () => {
    signIn({ role: null, handle: (c) => (c.table === "accept_workspace_invite" ? ok([]) : undefined) });
    expect((await post({ token: TOKEN })).status).toBe(500);
  });
});

describe("GET /members", () => {
  it("lists the members oldest first for an admin", async () => {
    const user = signIn({
      role: "admin",
      handle: (c) => (c.table === "workspace_members" && c.columns === "user_id, role, created_at" ? ok([MEMBER]) : undefined),
    });
    const response = await members.GET(request("GET", "/workspaces/x/members"), ws());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ members: [MEMBER] });
    const read = user.calls.find((c) => c.table === "workspace_members" && c.columns !== "role");
    expect(eqValue(read, "workspace_id")).toBe(WS);
    expect(read?.filters.filter((f) => f.method === "order").map((f) => f.args[0])).toEqual(["created_at", "user_id"]);
  });

  it("500 when the read fails", async () => {
    signIn({ handle: (c) => (c.table === "workspace_members" && c.columns !== "role" ? fail("boom") : undefined) });
    expect((await members.GET(request("GET", "/workspaces/x/members"), ws())).status).toBe(500);
  });
});
