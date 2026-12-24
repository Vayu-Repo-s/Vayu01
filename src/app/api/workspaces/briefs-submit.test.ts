import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";

const state = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => state.user?.client,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => {
    throw new Error("the admin client must never be used by the submission routes");
  },
}));

const submit = await import("./[workspaceId]/briefs/submit/route");
const options = await import("./[workspaceId]/briefs/options/route");
const products = await import("./[workspaceId]/products/route");

const WS = 10;
const DRIVE = "https://drive.google.com/file/d/abc123/view";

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

const ws = (workspaceId: string | number = WS) => ({ params: Promise.resolve({ workspaceId: String(workspaceId) }) });
const rpcCalls = (client: FakeClient) => client.calls.filter((c) => c.op === "rpc");

const SUBMITTED = {
  id: 7,
  workspace_id: WS,
  editor_id: 1,
  product_id: 2,
  role: "hook",
  title: "My hook cut",
  brief_url: null,
  notes: null,
  due_at: null,
  status: "waiting_for_review",
  source: "editor_submitted",
  assigned_at: "2026-12-21T10:00:00+00:00",
  accepted_at: null,
  first_submitted_at: "2026-12-21T10:00:00+00:00",
  last_submitted_at: "2026-12-21T10:00:00+00:00",
  last_submitted_by: "user-1",
  approved_at: null,
  cancelled_at: null,
  drive_url: DRIVE,
  revision_count: 0,
  created_by: "user-1",
  created_at: "2026-12-21T10:00:00+00:00",
  updated_at: "2026-12-21T10:00:00+00:00",
};

const BODY = { product_id: 2, role: "hook", title: "My hook cut", drive_url: DRIVE };

const submitWith = (result: FakeResult, role: Role = "editor") =>
  signIn({ role, handle: (c) => (c.op === "rpc" && c.table === "submit_editor_brief" ? result : undefined) });

const callSubmit = (body: unknown, workspaceId: string | number = WS) =>
  submit.POST(request("POST", "/x/briefs/submit", body), ws(workspaceId));

beforeEach(() => {
  state.user = null;
  state.admin = null;
});

describe("POST /briefs/submit", () => {
  it("201 with the brief, calling submit_editor_brief with p_notes left out when blank", async () => {
    const user = submitWith(ok(SUBMITTED));
    const response = await callSubmit({ ...BODY, notes: "   " });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ brief: SUBMITTED });
    const [call] = rpcCalls(user);
    expect(call?.table).toBe("submit_editor_brief");
    expect(call?.payload).toEqual({ p_workspace_id: WS, p_product_id: 2, p_role: "hook", p_title: "My hook cut", p_drive_url: DRIVE });
  });

  it("passes notes through as written when not blank", async () => {
    const user = submitWith(ok({ ...SUBMITTED, notes: "Two variants" }));
    expect((await callSubmit({ ...BODY, notes: "  Two variants " })).status).toBe(201);
    expect(rpcCalls(user)[0]?.payload).toMatchObject({ p_notes: "  Two variants " });
  });

  it.each([
    ["a blank title", { ...BODY, title: "   " }],
    ["a 201-char title", { ...BODY, title: "x".repeat(201) }],
    ["an http link", { ...BODY, drive_url: "http://drive.google.com/x" }],
    ["a NUL in the title", { ...BODY, title: "a\u0000b" }],
    ["a NUL in the notes", { ...BODY, notes: "a\u0000b" }],
    ["an unknown field", { ...BODY, source: "admin_assigned" }],
    ["an editor_id", { ...BODY, editor_id: 3 }],
    ["a missing role", { product_id: 2, title: "T", drive_url: DRIVE }],
    ["an unknown role", { ...BODY, role: "director" }],
    ["a missing link", { product_id: 2, role: "hook", title: "T" }],
    ["malformed JSON", "{"],
  ])("400 for %s, before any RPC", async (_label, body) => {
    const user = submitWith(ok(SUBMITTED));
    expect((await callSubmit(body)).status).toBe(400);
    expect(rpcCalls(user)).toEqual([]);
  });

  it("accepts a 200-char title", async () => {
    submitWith(ok(SUBMITTED));
    expect((await callSubmit({ ...BODY, title: "x".repeat(200) })).status).toBe(201);
  });

  it.each([
    ["42501", "brief_editor_only", 403, "brief_editor_only"],
    ["P0002", "workspace_not_found", 404, undefined],
    ["P0002", "product_not_found", 404, undefined],
    ["23514", "product_archived", 422, "product_archived"],
    ["23514", "invalid_drive_url", 422, "invalid_drive_url"],
    ["22023", "invalid_title", 422, "invalid_title"],
    ["XX000", undefined, 500, undefined],
  ])("maps a %s %s RPC error to %i", async (code, hint, status, reason) => {
    submitWith(pgError(code, hint));
    const response = await callSubmit(BODY);
    expect(response.status).toBe(status);
    const json: { error: { reason?: string; message: string } } = await response.json();
    expect(json.error.reason).toBe(reason);
  });

  it("names the product in a product_not_found 404", async () => {
    submitWith(pgError("P0002", "product_not_found"));
    const json: { error: { message: string } } = await (await callSubmit(BODY)).json();
    expect(json.error.message).toBe("Product not found.");
  });

  it("is open to an admin who also edits (the database decides by the linked editor row)", async () => {
    submitWith(ok(SUBMITTED), "admin");
    expect((await callSubmit(BODY)).status).toBe(201);
  });

  it("401 when signed out, before any query", async () => {
    state.user = createFakeSupabase({ respond: () => ok(null), userId: null });
    expect((await callSubmit(BODY)).status).toBe(401);
    expect(state.user.calls).toEqual([]);
  });

  it("404 for a workspace the user isn't in, with no RPC", async () => {
    const user = submitWith(ok(SUBMITTED), null);
    expect((await callSubmit(BODY)).status).toBe(404);
    expect(rpcCalls(user)).toEqual([]);
  });

  it("404 for a malformed workspace id, before any query", async () => {
    const user = submitWith(ok(SUBMITTED));
    expect((await callSubmit(BODY, "abc")).status).toBe(404);
    expect(user.calls).toEqual([]);
  });
});

describe("GET /briefs/options", () => {
  const PRODUCTS = [
    { id: 2, name: "Alpha", is_active: false },
    { id: 1, name: "Bravo", is_active: true },
  ];

  const optionsWith = (result: FakeResult, role: Role = "editor") =>
    signIn({ role, handle: (c) => (c.op === "rpc" && c.table === "get_workspace_product_options" ? result : undefined) });

  const callOptions = (workspaceId: string | number = WS) => options.GET(request("GET", "/x/briefs/options"), ws(workspaceId));

  it.each(["editor", "admin", "owner"] as const)("200 for an %s, with only id, name and is_active", async (role) => {
    const user = optionsWith(ok(PRODUCTS), role);
    const response = await callOptions();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ products: PRODUCTS });
    expect(rpcCalls(user).map((c) => [c.table, c.payload])).toEqual([["get_workspace_product_options", { p_workspace_id: WS }]]);
  });

  it("200 with an empty list", async () => {
    optionsWith(ok([]));
    expect(await (await callOptions()).json()).toEqual({ products: [] });
  });

  it("500 (and no leak) when the RPC returns an extra, e.g. financial, key", async () => {
    optionsWith(ok([{ ...PRODUCTS[0], breakeven_roas: 2.5 }]));
    const response = await callOptions();
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("breakeven_roas");
  });

  it("500 when a row is missing a field", async () => {
    optionsWith(ok([{ id: 1, name: "Bravo" }]));
    expect((await callOptions()).status).toBe(500);
  });

  it("404 when the RPC says the workspace is not found", async () => {
    optionsWith(pgError("P0002", "workspace_not_found"));
    expect((await callOptions()).status).toBe(404);
  });

  it("500 on any other RPC error", async () => {
    optionsWith(pgError("XX000"));
    expect((await callOptions()).status).toBe(500);
  });

  it("401 when signed out, before any query", async () => {
    state.user = createFakeSupabase({ respond: () => ok(null), userId: null });
    expect((await callOptions()).status).toBe(401);
    expect(state.user.calls).toEqual([]);
  });

  it("404 for a workspace the user isn't in, with no RPC", async () => {
    const user = optionsWith(ok(PRODUCTS), null);
    expect((await callOptions()).status).toBe(404);
    expect(rpcCalls(user)).toEqual([]);
  });

  it("404 for a malformed workspace id, before any query", async () => {
    const user = optionsWith(ok(PRODUCTS));
    expect((await callOptions("abc")).status).toBe(404);
    expect(user.calls).toEqual([]);
  });

  it("leaves GET /products manager-only: an editor still gets 403 and no product read", async () => {
    const user = signIn({ role: "editor" });
    expect((await products.GET(request("GET", "/x/products"), ws())).status).toBe(403);
    expect(user.calls.filter((c) => c.table === "products")).toEqual([]);
  });
});
