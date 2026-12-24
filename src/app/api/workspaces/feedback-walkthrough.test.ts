import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { createFakeSupabase, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";

const state = vi.hoisted((): { user: FakeClient | null } => ({ user: null }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => state.user?.client,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => {
    throw new Error("RLS must not be bypassed");
  },
}));

const feedback = await import("./[workspaceId]/feedback/route");
const walkthrough = await import("./[workspaceId]/walkthrough/route");

const WS = 10;
const TIME = "2026-12-23T10:00:00.123456+00:00";
type Role = "owner" | "admin" | "editor" | null;
type Handler = (call: FakeCall) => FakeResult | undefined;

function signIn({ role = "editor", userId = "user-1", handle = () => undefined }: { role?: Role; userId?: string | null; handle?: Handler } = {}) {
  state.user = createFakeSupabase({
    userId,
    respond: (call) => {
      if (call.table === "workspace_members") return ok(role === null ? null : { role });
      return handle(call) ?? ok(null);
    },
  });
  return state.user;
}
const work = (client: FakeClient) => client.calls.filter((call) => call.table !== "workspace_members");
const pgError = (code: string, extra: Record<string, string> = {}): FakeResult => ({
  data: null,
  error: { code, message: "db secret detail", ...extra },
});
const request = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new NextRequest("http://localhost/api/x", {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
const ctx = (workspaceId: string | number = WS) => ({ params: Promise.resolve({ workspaceId: String(workspaceId) }) });

describe("POST /feedback", () => {
  const send = (body: unknown, headers?: Record<string, string>) => feedback.POST(request("POST", body, headers), ctx());
  const saved: Handler = (call) => (call.op === "insert" ? ok({ id: 5, kind: "bug", created_at: TIME }) : undefined);

  it.each(["owner", "admin", "editor"] as const)("saves a report from an %s", async (role) => {
    const client = signIn({ role, handle: saved });
    const res = await send({ kind: "bug", message: "  The page\nis blank  ", route: "/editors/42/tags?token=abc#secret" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: 5, kind: "bug", created_at: TIME });
    // No author or role: the database sets them.
    expect(work(client).map((call) => [call.table, call.op, call.payload])).toEqual([
      ["workspace_feedback", "insert", { workspace_id: WS, kind: "bug", message: "The page\nis blank", route: "/editors/[id]/tags" }],
    ]);
  });

  it.each([undefined, null, ""])("stores no route for %j", async (route) => {
    const client = signIn({ handle: saved });
    expect((await send({ kind: "general", message: "Hello", route })).status).toBe(201);
    expect(work(client)[0]?.payload).toMatchObject({ route: null });
  });

  it("only builds routes the database accepts", async () => {
    const client = signIn({ handle: saved });
    const accepted = /^\/(([a-z][a-z0-9-]{0,29}|\[id\])(\/([a-z][a-z0-9-]{0,29}|\[id\]))*)?$/; // the CHECK in Migration 23
    for (const route of ["/", "//", "no-slash", "/v1/peeps", "/A/é/%00", `/${"creative-library/".repeat(50)}`, "https://x.example/a?b"]) {
      await send({ kind: "bug", message: "Hello", route });
      const payload = work(client).at(-1)?.payload;
      const stored: unknown = typeof payload === "object" && payload !== null ? Reflect.get(payload, "route") : null;
      expect(stored).toMatch(accepted);
      expect(String(stored).length).toBeLessThanOrEqual(200);
    }
  });

  it.each([
    [{ kind: "praise", message: "Hello" }],
    [{ kind: "bug", message: " abcd " }],
    [{ kind: "bug", message: "x".repeat(2001) }],
    [{ kind: "bug", message: "Hello\u0000there" }],
    [{ kind: "bug" }],
    [{ kind: "bug", message: "Hello", user_role: "owner" }],
    [{ kind: "bug", message: "Hello", route: 4 }],
    ["not json"],
  ])("400 without a write for %j", async (body) => {
    const client = signIn();
    expect((await send(body)).status).toBe(400);
    expect(work(client)).toEqual([]);
  });

  it("counts characters like Postgres", async () => {
    signIn({ handle: saved });
    expect((await send({ kind: "bug", message: "😀".repeat(2000) })).status).toBe(201);
    expect((await send({ kind: "bug", message: "😀".repeat(4) })).status).toBe(400);
  });

  it.each([
    ["42", "42"],
    ["nonsense", "600"],
  ])("429 with Retry-After when throttled (detail %s)", async (details, header) => {
    signIn({ handle: () => pgError("PT429", { hint: "feedback_throttled", details }) });
    const res = await send({ kind: "bug", message: "Hello" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe(header);
    expect(await res.json()).toMatchObject({ error: { code: "throttled", reason: "feedback_throttled" } });
  });

  it("refuses other callers and never leaks database text", async () => {
    signIn({ userId: null });
    expect((await send({ kind: "bug", message: "Hello" })).status).toBe(401);
    signIn({ role: null });
    expect((await send({ kind: "bug", message: "Hello" })).status).toBe(404);
    const client = signIn();
    expect((await send({ kind: "bug", message: "Hello" }, { "content-type": "text/plain" })).status).toBe(415);
    expect((await send({ kind: "bug", message: "Hello" }, { origin: "https://evil.example" })).status).toBe(403);
    expect(work(client)).toEqual([]);
    for (const [code, status] of [["42501", 403], ["XX000", 500]] as const) {
      signIn({ handle: () => pgError(code) });
      const res = await send({ kind: "bug", message: "Hello" });
      expect(res.status).toBe(status);
      expect(await res.text()).not.toContain("secret");
    }
  });
});

describe("/walkthrough", () => {
  const load = () => walkthrough.GET(request("GET"), ctx());
  const patch = (body: unknown, headers?: Record<string, string>) => walkthrough.PATCH(request("PATCH", body, headers), ctx());
  const MANAGER = ["connect_data", "add_editors", "assign_ads", "explore_library"];
  const EDITOR = ["view_performance", "explore_library", "manage_tags"];
  const row = (completed_steps: string[], status = "active") => ({ status, completed_steps, updated_at: TIME });

  it.each([
    ["owner", MANAGER],
    ["admin", MANAGER],
    ["editor", EDITOR],
  ] as const)("starts an %s with their own steps and writes nothing", async (role, steps) => {
    const client = signIn({ role });
    const res = await load();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ role, status: "active", completed_steps: [], available_steps: steps, updated_at: null });
    expect(work(client).map((call) => call.op)).toEqual(["select"]);
    expect(work(client)[0]?.filters).toEqual([
      { method: "eq", args: ["workspace_id", WS] },
      { method: "eq", args: ["user_id", "user-1"] },
    ]);
  });

  it("answers in step order and hides steps of an earlier role", async () => {
    signIn({ role: "admin", handle: () => ok(row(["assign_ads", "manage_tags", "connect_data"], "dismissed")) });
    expect(await (await load()).json()).toEqual({
      role: "admin", status: "dismissed", completed_steps: ["connect_data", "assign_ads"], available_steps: MANAGER, updated_at: TIME,
    });
  });

  it("updates an existing row with only the fields sent", async () => {
    const client = signIn({ handle: (call) => (call.op === "update" ? ok(row(["manage_tags"], "completed")) : undefined) });
    const res = await patch({ status: "completed" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "completed", completed_steps: ["manage_tags"] });
    expect(work(client).map((call) => [call.op, call.payload])).toEqual([["update", { status: "completed" }]]);
  });

  it("creates the row on the first change", async () => {
    const client = signIn({ handle: (call) => (call.op === "insert" ? ok(row(["explore_library"])) : undefined) });
    expect((await patch({ completed_steps: ["explore_library"] })).status).toBe(200);
    expect(work(client).map((call) => [call.op, call.payload])).toEqual([
      ["update", { completed_steps: ["explore_library"] }],
      ["insert", { workspace_id: WS, completed_steps: ["explore_library"] }],
    ]);
  });

  it("updates again when another tab created the row first", async () => {
    let updates = 0;
    const client = signIn({
      handle: (call) => {
        if (call.op === "insert") return pgError("23505");
        updates += 1;
        return ok(updates === 1 ? null : row([], "dismissed"));
      },
    });
    const res = await patch({ status: "dismissed" });
    expect(res.status).toBe(200);
    expect(work(client).map((call) => call.op)).toEqual(["update", "insert", "update"]);
  });

  it.each([
    ["editor", { completed_steps: ["connect_data"] }],
    ["owner", { completed_steps: ["manage_tags"] }],
    ["editor", { completed_steps: ["manage_tags", "manage_tags"] }],
    ["editor", { status: "paused" }],
    ["editor", {}],
    ["editor", { status: "active", user_id: "user-2" }],
  ] as const)("400 without a write: %s sends %j", async (role, body) => {
    const client = signIn({ role });
    expect((await patch(body)).status).toBe(400);
    expect(work(client)).toEqual([]);
  });

  it("refuses other callers and never leaks database text", async () => {
    signIn({ userId: null });
    expect((await load()).status).toBe(401);
    signIn({ role: null });
    expect((await load()).status).toBe(404);
    expect((await patch({ status: "active" })).status).toBe(404);
    const client = signIn();
    expect((await patch({ status: "active" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await patch({ status: "active" }, { "content-type": "text/plain" })).status).toBe(415);
    expect(work(client)).toEqual([]);
    signIn({ handle: () => pgError("XX000") });
    for (const res of [await load(), await patch({ status: "active" })]) {
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain("secret");
    }
  });
});
