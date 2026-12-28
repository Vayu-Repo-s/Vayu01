import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, ok, type FakeClient } from "@/test/fake-supabase";

const state = vi.hoisted(
  (): { user: FakeClient | null; admin: FakeClient | null; adminCreated: number } => ({ user: null, admin: null, adminCreated: 0 }),
);

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => state.user?.client,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => {
    state.adminCreated += 1;
    return state.admin?.client;
  },
}));

const route = await import("./[workspaceId]/classify-ad-sets/route");

const WS = 10;

function signIn(role: "owner" | "admin" | "editor" | null, userId: string | null = "user-1") {
  state.user = createFakeSupabase({
    userId,
    respond: (call) =>
      call.table === "workspace_members"
        ? ok(role !== null && call.filters.some((f) => f.method === "eq" && f.args[0] === "workspace_id" && f.args[1] === WS) ? { role } : null)
        : ok(null),
  });
}

const post = (workspaceId: string | number = WS) =>
  route.POST(new NextRequest(`http://localhost/api/workspaces/${workspaceId}/classify-ad-sets`, { method: "POST" }), {
    params: Promise.resolve({ workspaceId: String(workspaceId) }),
  });

beforeEach(() => {
  vi.stubEnv("BILLING_ENABLED", "false");
  state.adminCreated = 0;
  state.admin = createFakeSupabase({
    respond: (call) => {
      if (call.table === "editors") return ok([{ id: 500, display_name: "Karan Mehta" }]);
      if (call.table === "ad_sets") return ok([{ id: 1, campaign_id: 100, name: "Generic" }]);
      return ok(call.op === "upsert" ? null : []);
    },
  });
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.stubEnv("TYPESAFE_API_KEY", "ts_key");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ answers: { editor_present: { noul: 0.1 }, editor: { choice: null } } }))),
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("POST /api/workspaces/[workspaceId]/classify-ad-sets", () => {
  it("401 without a session, 403 for an editor, 404 for an outsider or a bad id; never the admin client", async () => {
    signIn(null, null);
    expect((await post()).status).toBe(401);
    signIn("editor");
    expect((await post()).status).toBe(403);
    signIn(null);
    expect((await post()).status).toBe(404);
    signIn("owner");
    expect((await post(20)).status).toBe(404);
    expect((await post("abc")).status).toBe(404);
    expect(state.adminCreated).toBe(0);
  });

  it("503 with a clean message when TYPESAFE_API_KEY is not set", async () => {
    vi.stubEnv("TYPESAFE_API_KEY", "");
    signIn("admin");
    const response = await post();
    expect(response.status).toBe(503);
    const body: { error: { code: string; message: string } } = await response.json();
    expect(body.error).toEqual({ code: "unavailable", message: expect.stringMatching(/TYPESAFE_API_KEY is missing/) });
    expect(state.adminCreated).toBe(0);
  });

  it("200 with the counts for an Owner/Admin, without exposing the key", async () => {
    const roles: ("owner" | "admin")[] = ["owner", "admin"];
    for (const role of roles) {
      signIn(role);
      const response = await post();
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ classified: 1, auto_linked: 0, review: 0, unmatched: 1, errors: 0, skipped: 0, remaining: 0 });
      expect(text).not.toContain("ts_key");
    }
  });

  it("500 when the ad sets cannot be loaded", async () => {
    state.admin = createFakeSupabase({ respond: () => ({ data: null, error: { message: "boom" } }) });
    signIn("owner");
    const response = await post();
    expect(response.status).toBe(500);
  });
});
