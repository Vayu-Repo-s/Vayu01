import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, fail, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";

const clients = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => clients.user?.client }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => clients.admin?.client }));

const password = vi.hoisted(() => ({ signInWithPassword: vi.fn(), signOut: vi.fn() }));
vi.mock("@/lib/supabase/ephemeral", () => ({ createEphemeralClient: () => ({ auth: password }) }));

const report = vi.hoisted(() => vi.fn());
vi.mock("@/lib/monitoring/posthog-server", () => ({ reportServerError: report }));

/** What after() was given; `flush` runs it, as Next does once the answer is sent. */
const later = vi.hoisted((): { tasks: (() => Promise<void>)[] } => ({ tasks: [] }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => later.tasks.push(task),
}));
const flush = async () => {
  for (const task of later.tasks.splice(0)) await task();
};

const dodo = vi.hoisted(() => ({ retrieve: vi.fn(), update: vi.fn() }));
vi.mock("dodopayments", () => ({
  default: class {
    subscriptions = dodo;
  },
}));

const account = await import("./route");
const status = await import("./deletion-status/route");
const workspace = await import("../workspaces/[workspaceId]/route");
const leave = await import("../workspaces/[workspaceId]/leave/route");
const promote = await import("../workspaces/[workspaceId]/members/[userId]/promote/route");

const USER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const SESSION = "00000000-0000-4000-8000-0000000000aa";
const WS = 10;
const NONE = { sole_owner_workspaces: [], active_billing_workspaces: [] };
const STATUS = { email: "Ivy@example.com", providers: ["email"], has_password: true, signed_in_recently: false, blockers: NONE };

type Role = "owner" | "admin" | "editor" | null;
type Handler = (call: FakeCall) => FakeResult | undefined;
const pgError = (code: string, hint: string): FakeResult => ({ data: null, error: { code, hint, message: "secret internal db detail" } });

const MINE = [
  { workspace_id: WS, role: "owner", workspace: { name: "Ten" } },
  { workspace_id: 11, role: "editor", workspace: { name: "Eleven" } },
  { workspace_id: 12, role: "admin", workspace: { name: "Twelve" } },
];

function signIn({ role = "owner", userId = USER, handle = () => undefined }: { role?: Role; userId?: string | null; handle?: Handler } = {}) {
  const fake = createFakeSupabase({
    userId,
    sessionId: SESSION,
    respond: (call) => {
      const handled = handle(call);
      if (handled !== undefined) return handled;
      if (call.table === "workspace_members") return ok(call.columns === "role" ? (role === null ? null : { role }) : MINE);
      return ok(call.single ? null : []);
    },
  });
  clients.user = fake;
  return fake;
}

function server(handle: Handler = () => undefined) {
  const fake = createFakeSupabase({
    respond: (call) => {
      const handled = handle(call);
      if (handled !== undefined) return handled;
      switch (call.table) {
        case "get_account_deletion_status":
          return ok(STATUS);
        case "delete_account":
          return ok({ deleted: true, cleanup_ids: [] });
        case "delete_workspace":
          return ok({ cleanup_ids: [], cancel_cleanup_id: null, plan_transferred: false, transferred_to_workspace_id: null });
        default:
          return ok([]);
      }
    },
  });
  clients.admin = fake;
  return fake;
}
const answer = (table: string, result: FakeResult): Handler => (call) => (call.table === table ? result : undefined);
const recent = answer("get_account_deletion_status", ok({ ...STATUS, signed_in_recently: true }));

const called = (fake: FakeClient, table: string) => fake.calls.filter((c) => c.table === table).map((c) => c.payload);

function request({ method, body, cookies }: { method: string; body?: unknown; cookies?: string }) {
  return new NextRequest("http://localhost/api/x", {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookies === undefined ? {} : { cookie: cookies }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const ws = { params: Promise.resolve({ workspaceId: String(WS) }) };
const memberOf = (userId: string) => ({ params: Promise.resolve({ workspaceId: String(WS), userId }) });

const outcome = async (response: Response) => {
  const { error } = await response.json();
  return [response.status, error?.reason ?? error?.code];
};

beforeEach(() => {
  vi.resetAllMocks();
  later.tasks = [];
  vi.stubEnv("BILLING_ENABLED", "true");
  vi.stubEnv("DODO_PAYMENTS_API_KEY", "key");
  vi.stubEnv("DODO_PAYMENTS_PRODUCT_ID", "pdt_flat");
  vi.stubEnv("DODO_PAYMENTS_WEBHOOK_SECRET", "whsec_dGVzdA==");
  vi.stubEnv("APP_URL", "https://app.example.com");
  vi.stubEnv("ZERNIO_API_KEY", "");
  password.signInWithPassword.mockResolvedValue({ data: { user: { id: USER } }, error: null });
  password.signOut.mockResolvedValue({ error: null });
  signIn();
  server();
});
afterEach(() => vi.unstubAllEnvs());

describe("GET account/deletion-status", () => {
  it("answers for the caller's own account and session, uncached", async () => {
    const admin = server();
    const response = await status.GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      email: "Ivy@example.com",
      providers: ["email"],
      has_password: true,
      can_delete: true,
      blockers: NONE,
      recent_auth_ok: false,
    });
    expect(called(admin, "get_account_deletion_status")).toEqual([{ p_user_id: USER, p_session_id: SESSION, p_billing_enabled: true }]);
  });

  it.each(["sole_owner_workspaces", "active_billing_workspaces"])("can't delete with %s", async (key) => {
    server(answer("get_account_deletion_status", ok({ ...STATUS, blockers: { ...NONE, [key]: [{ id: 1, name: "One" }] } })));
    expect(await (await status.GET()).json()).toMatchObject({ can_delete: false, blockers: { [key]: [{ id: 1, name: "One" }] } });
  });

  it("answers 401 signed out or deleted, and 500 on a failure or an unknown field", async () => {
    signIn({ userId: null });
    expect((await status.GET()).status).toBe(401);
    signIn();
    server(answer("get_account_deletion_status", ok(null)));
    expect((await status.GET()).status).toBe(401);
    for (const result of [fail("down"), ok({ ...STATUS, secret: 1 })]) {
      server(answer("get_account_deletion_status", result));
      expect((await status.GET()).status).toBe(500);
    }
    expect(report).toHaveBeenCalledTimes(2);
  });
});

describe("DELETE account", () => {
  const remove = (body: unknown = { confirm_email: " ivy@EXAMPLE.com ", password: "pw" }, cookies?: string) =>
    account.DELETE(request({ method: "DELETE", body, cookies }));

  it("deletes with the right password, clears the browser and cleans up after the answer", async () => {
    const admin = server((call) => {
      if (call.table === "delete_account") return ok({ deleted: true, cleanup_ids: [5] });
      if (call.table === "claim_pending_cleanup" && call.payload !== null && JSON.stringify(call.payload).includes("p_ids")) {
        return ok([{ id: 5, kind: "storage_objects", payload: { bucket: "editor-avatars", paths: ["10/a.png"] }, attempts: 1 }]);
      }
      return undefined;
    });
    const response = await remove(undefined, "sb-ref-auth-token.0=a; sb-ref-auth-token.1=b; vayu-workspace=10; other=c");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true });
    expect(password.signInWithPassword).toHaveBeenCalledExactlyOnceWith({ email: "Ivy@example.com", password: "pw" });
    expect(password.signOut).toHaveBeenCalledExactlyOnceWith({ scope: "local" });
    expect(called(admin, "delete_account")).toEqual([{ p_user_id: USER, p_billing_enabled: true }]);
    const cleared = response.headers.getSetCookie();
    expect(cleared.map((c) => c.split("=")[0]).sort()).toEqual(["sb-ref-auth-token.0", "sb-ref-auth-token.1", "vayu-workspace"]);
    for (const cookie of cleared) expect(cookie).toMatch(/=;.*(Max-Age=0|Expires=Thu, 01 Jan 1970)/);
    expect(admin.calls.some((c) => c.op === "remove")).toBe(false);
    await flush();
    expect(admin.calls.find((c) => c.op === "remove")?.payload).toEqual(["10/a.png"]);
    expect(called(admin, "claim_pending_cleanup")).toEqual([{ p_ids: [5], p_limit: 1 }, {}]);
  });

  it("needs no password in a fresh session, or for a Google account that just signed in", async () => {
    server(recent);
    expect((await remove({ confirm_email: "ivy@example.com" })).status).toBe(200);
    server(answer("get_account_deletion_status", ok({ ...STATUS, has_password: false, signed_in_recently: true })));
    expect((await remove()).status).toBe(200);
    expect(password.signInWithPassword).not.toHaveBeenCalled();
  });

  it("deletes nothing without proof", async () => {
    const authError = (httpStatus: number) => ({ data: { user: null }, error: { status: httpStatus, message: "secret" } });
    const cases: [string, Handler, () => void, unknown, [number, string]][] = [
      ["no password, old session", () => undefined, () => {}, { confirm_email: "ivy@example.com" }, [403, "reauth_required"]],
      ["Google account, old session", answer("get_account_deletion_status", ok({ ...STATUS, has_password: false })), () => {}, undefined, [403, "reauth_required"]],
      ["wrong password in a fresh session", recent, () => password.signInWithPassword.mockResolvedValue(authError(400)), undefined, [403, "password_incorrect"]],
      ["another account's password", () => undefined, () => password.signInWithPassword.mockResolvedValue({ data: { user: { id: OTHER } }, error: null }), undefined, [403, "password_incorrect"]],
      ["too many attempts", () => undefined, () => password.signInWithPassword.mockResolvedValue(authError(429)), undefined, [429, "password_throttled"]],
      ["Auth down", () => undefined, () => password.signInWithPassword.mockResolvedValue(authError(503)), undefined, [503, "unavailable"]],
      ["another email", () => undefined, () => {}, { confirm_email: "eve@example.com", password: "pw" }, [422, "confirm_email_mismatch"]],
    ];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const [name, handle, arrange, body, expected] of cases) {
      const admin = server(handle);
      arrange();
      const response = await remove(body);
      expect(await outcome(response.clone()), name).toEqual(expected);
      expect(await response.text(), name).not.toContain("secret");
      expect(called(admin, "delete_account"), name).toEqual([]);
    }
  });

  it("checks the email before the password", async () => {
    await remove({ confirm_email: "eve@example.com", password: "pw" });
    expect(password.signInWithPassword).not.toHaveBeenCalled();
  });

  it("names what stands in the way, ownership first, and keeps the session", async () => {
    const one = [{ id: 1, name: "One" }];
    for (const [blockers, reason] of [
      [{ sole_owner_workspaces: one, active_billing_workspaces: one }, "last_owner_required"],
      [{ sole_owner_workspaces: [], active_billing_workspaces: one }, "active_billing_payer"],
    ] as const) {
      server(answer("delete_account", ok({ deleted: false, blockers })));
      const response = await remove(undefined, "sb-ref-auth-token=a");
      expect(response.status).toBe(422);
      expect((await response.json()).error).toMatchObject({ reason, blockers });
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(later.tasks).toEqual([]);
  });

  it("answers 401 signed out, 400 without the email and 500 on a failure", async () => {
    signIn({ userId: null });
    expect((await remove()).status).toBe(401);
    signIn();
    expect((await remove({ password: "pw" })).status).toBe(400);
    server(answer("delete_account", fail("down")));
    expect((await remove()).status).toBe(500);
  });
});

describe("DELETE workspace", () => {
  const remove = (body: unknown = { confirm_name: "Ten", password: "pw" }, cookies?: string) =>
    workspace.DELETE(request({ method: "DELETE", body, cookies }), ws);
  const deletion = (changes: Record<string, unknown>) =>
    answer("delete_workspace", ok({ cleanup_ids: [], cancel_cleanup_id: null, plan_transferred: false, transferred_to_workspace_id: null, ...changes }));

  it("deletes it, forgets it and names the next one", async () => {
    const admin = server();
    const response = await remove(undefined, "vayu-workspace=10");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      deleted: true,
      workspace_id: WS,
      next_workspace_id: 11,
      billing_outcome: "none",
      billing_transferred_to_workspace_id: null,
      subscription_cancel_scheduled: false,
    });
    expect(called(admin, "delete_workspace")).toEqual([
      { p_workspace_id: WS, p_user_id: USER, p_confirm_name: "Ten", p_billing_enabled: true, p_zernio_enabled: false },
    ]);
    expect(response.headers.getSetCookie().join()).toMatch(/^vayu-workspace=;/);
  });

  it("keeps another open workspace open", async () => {
    const response = await remove(undefined, "vayu-workspace=12");
    expect(await response.json()).toMatchObject({ next_workspace_id: 12 });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("cancels the plan before the answer and leaves the rest for after it", async () => {
    dodo.retrieve.mockResolvedValue({ status: "active", cancel_at_next_billing_date: false });
    dodo.update.mockResolvedValue({ status: "active", cancel_at_next_billing_date: true });
    const admin = server((call) => {
      if (call.table === "claim_pending_cleanup" && JSON.stringify(call.payload).includes("[8]")) {
        return ok([{ id: 8, kind: "dodo_cancel", payload: { subscription_id: "sub_1" }, attempts: 1 }]);
      }
      return deletion({ cleanup_ids: [7, 8], cancel_cleanup_id: 8 })(call);
    });
    expect(await (await remove()).json()).toMatchObject({ billing_outcome: "cancel_scheduled", subscription_cancel_scheduled: true });
    expect(called(admin, "claim_pending_cleanup")).toEqual([{ p_ids: [8], p_limit: 1 }]);
    await flush();
    expect(called(admin, "claim_pending_cleanup").slice(1)).toEqual([{ p_ids: [7], p_limit: 1 }, {}]);
  });

  it("says so when Dodo hasn't confirmed yet", async () => {
    dodo.retrieve.mockRejectedValue(new Error("down"));
    server((call) =>
      call.table === "claim_pending_cleanup"
        ? ok([{ id: 8, kind: "dodo_cancel", payload: { subscription_id: "sub_1" }, attempts: 1 }])
        : deletion({ cleanup_ids: [8], cancel_cleanup_id: 8 })(call),
    );
    const response = await remove();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ billing_outcome: "cancel_pending", subscription_cancel_scheduled: false });
    expect(report).toHaveBeenCalledOnce();
  });

  it("names the workspace that took over the plan", async () => {
    server(deletion({ plan_transferred: true, transferred_to_workspace_id: 12 }));
    expect(await (await remove()).json()).toMatchObject({
      billing_outcome: "transferred",
      billing_transferred_to_workspace_id: 12,
      subscription_cancel_scheduled: false,
    });
  });

  it("is for owners who prove who they are", async () => {
    const admin = server();
    for (const role of ["admin", "editor"] as const) {
      signIn({ role });
      expect(await outcome(await remove())).toEqual([403, "workspace_owner_only"]);
    }
    signIn({ role: null });
    expect((await remove()).status).toBe(404);
    signIn({ userId: null });
    expect((await remove()).status).toBe(401);
    signIn();
    expect(await outcome(await remove({ confirm_name: "Ten" }))).toEqual([403, "reauth_required"]);
    expect((await remove({ password: "pw" })).status).toBe(400);
    expect(called(admin, "delete_workspace")).toEqual([]);
  });

  it.each([
    ["23514", "confirm_name_mismatch", 422],
    ["42501", "workspace_owner_only", 403],
    ["P0002", "workspace_not_found", 404],
    ["PT409", "billing_changed", 409],
    ["XX000", "", 500],
  ])("answers %s %s with %d and cleans nothing up", async (code, hint, expected) => {
    server(answer("delete_workspace", pgError(code, hint)));
    const response = await remove(undefined, "vayu-workspace=10");
    expect(response.status).toBe(expected);
    expect(await response.text()).not.toContain("secret");
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(later.tasks).toEqual([]);
  });
});

describe("POST leave", () => {
  const go = (cookies?: string) => leave.POST(request({ method: "POST", cookies }), ws);
  const left = answer("leave_workspace", ok([{ workspace_id: WS, role: "editor", unlinked_editor_id: 3 }]));

  it("lets any member leave, with their own session only", async () => {
    const user = signIn({ role: "editor", handle: left });
    const admin = server();
    const response = await go("vayu-workspace=10");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ left: true, workspace_id: WS, role: "editor", unlinked_editor_id: 3, next_workspace_id: 11 });
    expect(called(user, "leave_workspace")).toEqual([{ p_workspace_id: WS }]);
    expect(admin.calls).toEqual([]);
    expect(response.headers.getSetCookie().join()).toMatch(/^vayu-workspace=;/);
  });

  it("names no next workspace when there is none or the list can't be read", async () => {
    for (const list of [ok([]), fail("down")]) {
      signIn({ handle: (call) => (call.table === "workspace_members" && call.columns !== "role" ? list : left(call)) });
      expect(await (await go()).json()).toMatchObject({ left: true, next_workspace_id: null });
    }
  });

  it("explains why an owner has to stay, and hides the workspace from others", async () => {
    for (const hint of ["last_owner_required", "active_billing_payer"]) {
      signIn({ handle: answer("leave_workspace", pgError("23514", hint)) });
      const response = await go("vayu-workspace=10");
      expect(await outcome(response.clone())).toEqual([422, hint]);
      expect((await response.json()).error.message).toMatch(/^You/);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    signIn({ role: null });
    expect((await go()).status).toBe(404);
  });
});

describe("POST promote", () => {
  const go = (userId = OTHER) => promote.POST(request({ method: "POST" }), memberOf(userId));

  it("makes an admin an owner", async () => {
    const user = signIn({ handle: answer("promote_workspace_owner", ok([{ user_id: OTHER, role: "owner" }])) });
    const response = await go();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ promoted: true, user_id: OTHER, role: "owner" });
    expect(called(user, "promote_workspace_owner")).toEqual([{ p_workspace_id: WS, p_user_id: OTHER }]);
  });

  it.each([
    ["42501", "member_owner_only", 403],
    ["P0002", "member_not_found", 404],
    ["23514", "member_not_admin", 422],
  ])("answers %s %s with %d", async (code, hint, expected) => {
    signIn({ handle: answer("promote_workspace_owner", pgError(code, hint)) });
    expect((await go()).status).toBe(expected);
  });

  it("answers 404 for an outsider and for an id that can't exist", async () => {
    expect((await go("nonsense")).status).toBe(404);
    signIn({ role: null });
    expect((await go()).status).toBe(404);
  });
});
