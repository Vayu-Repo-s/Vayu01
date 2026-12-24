import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, fail, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";

const state = vi.hoisted((): { user: FakeClient | null } => ({ user: null }));

vi.mock("@/lib/supabase/server", () => ({ createClient: async () => state.user?.client }));
// None of these routes may ever use the secret-key client.
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => {
    throw new Error("the admin client must not be used here");
  },
}));

const workspaces = await import("./route");
const selection = await import("./selection/route");
const connectionTest = await import("../meta/connections/test/route");
const sync = await import("../meta/sync/route");
const importCsv = await import("../meta/import-csv/route");

const ROWS = [
  { workspace_id: 6, role: "owner", workspace: { name: "Brand A" } },
  { workspace_id: 28, role: "editor", workspace: { name: "Brand B" } },
];

const eqValue = (call: FakeCall | undefined, column: string): unknown =>
  call?.filters.find((f) => f.method === "eq" && f.args[0] === column)?.args[1];

function signIn(respond: (call: FakeCall) => FakeResult, userId: string | null = "user-1") {
  state.user = createFakeSupabase({ respond, userId });
  return state.user;
}

function request(method: string, path: string, { body, cookie, origin = "http://localhost" }: { body?: unknown; cookie?: string; origin?: string } = {}) {
  return new NextRequest(`${origin}/api${path}`, {
    method,
    headers: { "content-type": "application/json", ...(cookie === undefined ? {} : { cookie }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeEach(() => {
  state.user = null;
});

describe("signed-out callers", () => {
  it("get 401 and touch no data", async () => {
    const user = signIn(() => ok([]), null);
    const responses = await Promise.all([
      workspaces.GET(request("GET", "/workspaces")),
      selection.PUT(request("PUT", "/workspaces/selection", { body: { workspace_id: 6 } })),
      workspaces.POST(request("POST", "/workspaces", { body: { name: "Brand" } })),
    ]);
    expect(responses.map((r) => r.status)).toEqual([401, 401, 401]);
    expect(user.calls).toEqual([]);
  });
});

describe("GET /workspaces", () => {
  const get = async (cookie?: string, rows: unknown = ROWS) => {
    const user = signIn(() => ok(rows));
    const response = await workspaces.GET(request("GET", "/workspaces", { cookie }));
    return { user, response, body: await response.json() };
  };

  it("lists the caller's own workspaces with an independent role in each", async () => {
    const { user, response, body } = await get("vayu-workspace=28");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toEqual({
      workspaces: [
        { id: 6, name: "Brand A", role: "owner" },
        { id: 28, name: "Brand B", role: "editor" },
      ],
      selected_workspace_id: 28,
      selection: "preferred",
    });
    expect(eqValue(user.calls[0], "user_id")).toBe("user-1");
  });

  it.each([undefined, "vayu-workspace=99", "vayu-workspace=028", "vayu-workspace=0x1c", "vayu-workspace=__proto__"])(
    "ignores a cookie that names no workspace of the caller (%s)",
    async (cookie) => {
      const { body } = await get(cookie);
      expect(body).toMatchObject({ selected_workspace_id: null, selection: "choose" });
      expect(body.workspaces).toHaveLength(2);
    },
  );

  it.each([undefined, "vayu-workspace=99"])("opens an only workspace without a usable cookie (%s)", async (cookie) => {
    const { body } = await get(cookie, ROWS.slice(1));
    expect(body).toMatchObject({ selected_workspace_id: 28, selection: "default" });
  });

  it("answers none for a user without a workspace", async () => {
    const { body } = await get("vayu-workspace=6", []);
    expect(body).toEqual({ workspaces: [], selected_workspace_id: null, selection: "none" });
  });

  it("500 without leaking the database error", async () => {
    signIn(() => fail("secret internal db detail"));
    const response = await workspaces.GET(request("GET", "/workspaces"));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toMatch(/secret/);
  });
});

describe("PUT /workspaces/selection", () => {
  const member = (call: FakeCall) => ok(eqValue(call, "workspace_id") === 28 && eqValue(call, "user_id") === "user-1" ? { role: "editor" } : null);

  it("remembers a workspace the caller belongs to", async () => {
    signIn(member);
    const response = await selection.PUT(request("PUT", "/workspaces/selection", { body: { workspace_id: 28 } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ workspace_id: 28, role: "editor" });
    expect(response.cookies.get("vayu-workspace")).toMatchObject({ value: "28", path: "/", sameSite: "lax", secure: false });
    // The invite page must be able to replace it from the browser.
    expect(response.headers.get("set-cookie")).not.toMatch(/httponly/i);
  });

  it("marks the cookie Secure over https", async () => {
    signIn(member);
    const response = await selection.PUT(request("PUT", "/workspaces/selection", { body: { workspace_id: 28 }, origin: "https://app.example" }));
    expect(response.headers.get("set-cookie")).toMatch(/secure/i);
  });

  it("404 and no cookie for a workspace the caller isn't in", async () => {
    signIn(member);
    const response = await selection.PUT(request("PUT", "/workspaces/selection", { body: { workspace_id: 6 } }));
    expect(response.status).toBe(404);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it.each([{}, { workspace_id: "28" }, { workspace_id: 0 }, { workspace_id: 1.5 }, { workspace_id: 28, role: "owner" }])(
    "400 for %j",
    async (body) => {
      const user = signIn(member);
      expect((await selection.PUT(request("PUT", "/workspaces/selection", { body }))).status).toBe(400);
      expect(user.calls).toEqual([]);
    },
  );
});

describe("explicit workspace on connection actions", () => {
  // The caller manages both workspaces, so RLS alone would find connection 5 (workspace 6).
  const connection = (call: FakeCall) => {
    const workspaceId = eqValue(call, "workspace_id");
    return ok(call.table === "meta_connections" && (workspaceId === undefined || workspaceId === 6) ? { id: 5, workspace_id: 6 } : null);
  };

  it("404 when the connection belongs to another workspace of the caller", async () => {
    const user = signIn(connection);
    const form = new FormData();
    form.set("connection_id", "5");
    form.set("workspace_id", "28");
    form.set("file", new File(["x"], "ads.csv"));
    const responses = await Promise.all([
      connectionTest.POST(request("POST", "/meta/connections/test", { body: { connection_id: 5, workspace_id: 28 } })),
      sync.POST(request("POST", "/meta/sync", { body: { connection_id: 5, workspace_id: 28 } })),
      importCsv.POST(new NextRequest("http://localhost/api/meta/import-csv", { method: "POST", body: form })),
    ]);
    expect(responses.map((r) => r.status)).toEqual([404, 404, 404]);
    expect(user.calls.every((c) => c.op === "select" && eqValue(c, "workspace_id") === 28)).toBe(true);
  });
});
