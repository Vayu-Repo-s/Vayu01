import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, fail, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";

const state = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => state.user?.client,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => {
    if (state.admin === null) throw new Error("SUPABASE_SECRET_KEY is not set");
    return state.admin.client;
  },
}));

const joinCode = await import("./[workspaceId]/join-code/route");
const join = await import("../join/route");

const WS = 10;
const USER = "00000000-0000-4000-8000-000000000001";
const AT = "2026-12-20T10:00:00+00:00";
const CODE = "ABCD-EFGH-JKMN";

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
    userId: USER,
    respond: (call) => {
      if (call.table === "workspace_members" && call.columns === "role") {
        return ok(role !== null && eqValue(call, "workspace_id") === WS ? { role } : null);
      }
      return handle(call) ?? ok(call.single ? null : []);
    },
  });
  return state.user;
}

function signOut() {
  state.user = createFakeSupabase({ respond: () => ok(null), userId: null });
  return state.user;
}

function request(method: string, path: string, body?: unknown) {
  return new NextRequest(`http://localhost/api${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
}

const ws = (workspaceId: string | number = WS) => ({ params: Promise.resolve({ workspaceId: String(workspaceId) }) });
const rpcCalls = (client: FakeClient) => client.calls.filter((c) => c.op === "rpc");
const joinCodeReads = (client: FakeClient) => client.calls.filter((c) => c.table === "workspace_join_codes");

const JOIN_CODE_ROUTES: { name: string; call: (workspaceId?: string | number) => Promise<Response> }[] = [
  { name: "GET join-code", call: (w) => joinCode.GET(request("GET", "/workspaces/x/join-code"), ws(w)) },
  { name: "POST join-code", call: (w) => joinCode.POST(request("POST", "/workspaces/x/join-code"), ws(w)) },
  { name: "DELETE join-code", call: (w) => joinCode.DELETE(request("DELETE", "/workspaces/x/join-code"), ws(w)) },
];

beforeEach(() => {
  state.user = null;
  state.admin = null;
});

describe("join-code routes: access", () => {
  it.each(JOIN_CODE_ROUTES)("$name: 401 when signed out, before any query", async ({ call }) => {
    const user = signOut();
    expect((await call()).status).toBe(401);
    expect(user.calls).toEqual([]);
  });

  it.each(JOIN_CODE_ROUTES)("$name: 404 for a workspace the user isn't in, with no RPC or code read", async ({ call }) => {
    const user = signIn({ role: null });
    expect((await call()).status).toBe(404);
    expect(rpcCalls(user)).toEqual([]);
    expect(joinCodeReads(user)).toEqual([]);
  });

  it.each(JOIN_CODE_ROUTES)("$name: 404 for a malformed workspace id, before any query", async ({ call }) => {
    for (const id of ["abc", "-1", "0", "1.5"]) {
      const user = signIn();
      expect((await call(id)).status).toBe(404);
      expect(user.calls).toEqual([]);
    }
  });

  it.each(JOIN_CODE_ROUTES)("$name: 403 for an editor, with no RPC or code read", async ({ call }) => {
    const user = signIn({ role: "editor" });
    expect((await call()).status).toBe(403);
    expect(rpcCalls(user)).toEqual([]);
    expect(joinCodeReads(user)).toEqual([]);
  });

  it("never touches the admin client", async () => {
    signIn({
      handle: (c) => {
        if (c.table === "rotate_workspace_join_code") return ok([{ code: CODE, enabled: true, rotated_at: AT }]);
        if (c.table === "disable_workspace_join_code") return ok([{ enabled: false, rotated_at: AT, disabled_at: AT }]);
        return undefined;
      },
    });
    const admin = createFakeSupabase({ respond: () => ok(null) });
    state.admin = admin;
    for (const route of JOIN_CODE_ROUTES) expect((await route.call()).status).toBeLessThan(300);
    expect(admin.calls).toEqual([]);
  });
});

describe("GET /workspaces/[id]/join-code", () => {
  it.each(["owner", "admin"] as const)("%s reads the status, never the code or its hash", async (role) => {
    const user = signIn({ role, handle: (c) => (c.table === "workspace_join_codes" ? ok({ enabled: true, rotated_at: AT, disabled_at: null }) : undefined) });
    const response = await joinCode.GET(request("GET", "/workspaces/10/join-code"), ws());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ enabled: true, rotated_at: AT, disabled_at: null });
    const [read] = joinCodeReads(user);
    expect(read?.columns).toBe("enabled, rotated_at, disabled_at");
    expect(read?.columns).not.toContain("code_hash");
    expect(eqValue(read, "workspace_id")).toBe(WS);
  });

  it("reads no code yet as disabled, never rotated", async () => {
    signIn();
    const response = await joinCode.GET(request("GET", "/workspaces/10/join-code"), ws());
    expect(await response.json()).toEqual({ enabled: false, rotated_at: null, disabled_at: null });
  });

  it("is a 500 on a read error or a bad row, without the database message", async () => {
    signIn({ handle: (c) => (c.table === "workspace_join_codes" ? pgError("XX000") : undefined) });
    const failed = await joinCode.GET(request("GET", "/workspaces/10/join-code"), ws());
    expect(failed.status).toBe(500);
    expect(JSON.stringify(await failed.json())).not.toContain("secret");
    signIn({ handle: (c) => (c.table === "workspace_join_codes" ? ok({ enabled: 1 }) : undefined) });
    expect((await joinCode.GET(request("GET", "/workspaces/10/join-code"), ws())).status).toBe(500);
  });
});

describe("POST /workspaces/[id]/join-code", () => {
  it.each(["owner", "admin"] as const)("%s rotates: 201 with the one-time code", async (role) => {
    const user = signIn({
      role,
      handle: (c) => (c.table === "rotate_workspace_join_code" ? ok([{ code: CODE, enabled: true, rotated_at: AT }]) : undefined),
    });
    const response = await joinCode.POST(request("POST", "/workspaces/10/join-code"), ws());
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ code: CODE, enabled: true, rotated_at: AT });
    expect(rpcCalls(user)).toEqual([expect.objectContaining({ table: "rotate_workspace_join_code", payload: { p_workspace_id: WS } })]);
  });

  it("maps database refusals and bad rows", async () => {
    signIn({ handle: (c) => (c.table === "rotate_workspace_join_code" ? pgError("P0002", "workspace_not_found") : undefined) });
    expect((await joinCode.POST(request("POST", "/workspaces/10/join-code"), ws())).status).toBe(404);
    signIn({ handle: (c) => (c.table === "rotate_workspace_join_code" ? pgError("XX000") : undefined) });
    expect((await joinCode.POST(request("POST", "/workspaces/10/join-code"), ws())).status).toBe(500);
    signIn({ handle: (c) => (c.table === "rotate_workspace_join_code" ? ok([{ code: "short", enabled: true, rotated_at: AT }]) : undefined) });
    expect((await joinCode.POST(request("POST", "/workspaces/10/join-code"), ws())).status).toBe(500);
  });
});

describe("DELETE /workspaces/[id]/join-code", () => {
  it.each(["owner", "admin"] as const)("%s disables the code", async (role) => {
    const user = signIn({
      role,
      handle: (c) => (c.table === "disable_workspace_join_code" ? ok([{ enabled: false, rotated_at: AT, disabled_at: AT }]) : undefined),
    });
    const response = await joinCode.DELETE(request("DELETE", "/workspaces/10/join-code"), ws());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: false, rotated_at: AT, disabled_at: AT });
    expect(rpcCalls(user)).toEqual([expect.objectContaining({ table: "disable_workspace_join_code", payload: { p_workspace_id: WS } })]);
  });

  it("is idempotent when there is no code", async () => {
    signIn({ handle: (c) => (c.table === "disable_workspace_join_code" ? ok([{ enabled: false, rotated_at: null, disabled_at: null }]) : undefined) });
    const response = await joinCode.DELETE(request("DELETE", "/workspaces/10/join-code"), ws());
    expect(await response.json()).toEqual({ enabled: false, rotated_at: null, disabled_at: null });
  });

  it("is a 500 on a database error", async () => {
    signIn({ handle: (c) => (c.table === "disable_workspace_join_code" ? fail("boom") : undefined) });
    expect((await joinCode.DELETE(request("DELETE", "/workspaces/10/join-code"), ws())).status).toBe(500);
  });
});

describe("POST /join", () => {
  const BODY = { code: "abcd efgh jkmn", display_name: "  Jo  ", level: "intern" };
  const ROW = { workspace_id: null, role: null, editor_id: null, level: null, retry_after_seconds: null };
  const joined = (level: "editor" | "intern") => ok([{ ...ROW, outcome: "joined", workspace_id: WS, role: "editor", editor_id: 4, level }]);
  const post = (body: unknown = BODY) => join.POST(request("POST", "/join", body));
  const answering = (result: FakeResult) => signIn({ role: null, handle: (c) => (c.table === "join_workspace_with_code" ? result : undefined) });

  it("401 when signed out, before any query", async () => {
    const user = signOut();
    expect((await post()).status).toBe(401);
    expect(user.calls).toEqual([]);
  });

  it.each(["editor", "intern"] as const)("201 for a new %s, passing the raw code to the database", async (level) => {
    const user = answering(joined(level));
    const response = await post({ ...BODY, level });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ workspace_id: WS, role: "editor", editor_id: 4, level });
    expect(rpcCalls(user)).toEqual([
      expect.objectContaining({
        table: "join_workspace_with_code",
        payload: { p_code: "abcd efgh jkmn", p_display_name: "Jo", p_level: level },
      }),
    ]);
  });

  it("404 join_code_invalid for an unknown, malformed or disabled code (one answer)", async () => {
    answering(ok([{ ...ROW, outcome: "invalid" }]));
    const response = await post({ ...BODY, code: "nope" });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found", reason: "join_code_invalid" } });
  });

  it("409 already_member and editor_profile_exists", async () => {
    answering(ok([{ ...ROW, outcome: "already_member" }]));
    const member = await post();
    expect(member.status).toBe(409);
    expect(await member.json()).toMatchObject({ error: { reason: "already_member" } });
    answering(ok([{ ...ROW, outcome: "editor_profile_exists" }]));
    const profile = await post();
    expect(profile.status).toBe(409);
    expect(await profile.json()).toMatchObject({ error: { reason: "editor_profile_exists" } });
  });

  it("409 already_member when a concurrent join won the unique key", async () => {
    answering(pgError("23505"));
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { reason: "already_member" } });
  });

  it("429 with Retry-After when throttled", async () => {
    answering(ok([{ ...ROW, outcome: "throttled", retry_after_seconds: 612 }]));
    const response = await post();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("612");
    expect(await response.json()).toMatchObject({
      error: { code: "throttled", reason: "join_code_throttled", retry_after_seconds: 612 },
    });
  });

  it("400 for a bad body, with no RPC", async () => {
    const bad = [
      "not json",
      { ...BODY, display_name: "   " },
      { ...BODY, display_name: "J\u0000o" },
      { ...BODY, level: "admin" },
      { ...BODY, code: "A".repeat(65) },
      { ...BODY, code: undefined },
      { ...BODY, role: "owner" },
    ];
    for (const body of bad) {
      const user = answering(joined("editor"));
      expect((await post(body)).status).toBe(400);
      expect(rpcCalls(user)).toEqual([]);
    }
  });

  it("maps database input errors and hides others", async () => {
    answering(pgError("22023", "invalid_display_name"));
    expect((await post()).status).toBe(400);
    answering(pgError("42501"));
    expect((await post()).status).toBe(403);
    answering(pgError("XX000"));
    const failed = await post();
    expect(failed.status).toBe(500);
    expect(JSON.stringify(await failed.json())).not.toContain("secret");
    answering(ok([{ ...ROW, outcome: "joined", workspace_id: WS, role: "admin", editor_id: 4, level: "editor" }]));
    expect((await post()).status).toBe(500);
  });
});
