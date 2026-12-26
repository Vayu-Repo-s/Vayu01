import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";

const state = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => state.user?.client,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => state.admin?.client,
}));

const editors = await import("./[workspaceId]/editors/route");
const editor = await import("./[workspaceId]/editors/[editorId]/route");
const products = await import("./[workspaceId]/products/route");
const product = await import("./[workspaceId]/products/[productId]/route");
const settings = await import("./[workspaceId]/settings/route");
const links = await import("./[workspaceId]/links/route");
const link = await import("./[workspaceId]/links/[linkId]/route");
const adTree = await import("./[workspaceId]/ad-tree/route");
const suggestions = await import("./[workspaceId]/link-suggestions/route");

const WS = 10;
const MEMBER_UUID = "3f1c2a4e-8b7d-4c1a-9e2f-0a1b2c3d4e5f";

type Role = "owner" | "admin" | "editor" | null;
type Handler = (call: FakeCall) => FakeResult | undefined;

const eqValue = (call: FakeCall | undefined, column: string): unknown =>
  call?.filters.find((f) => f.method === "eq" && f.args[0] === column)?.args[1];

const pgError = (code: string, message = "db error"): FakeResult => ({ data: null, error: { code, message } });

/**
 * The signed-in user's client. `role` is their role in workspace 10 (null =
 * not a member); they are never a member of any other workspace.
 */
function signIn({ role = "owner", handle = () => undefined, members = [] }: { role?: Role; handle?: Handler; members?: string[] } = {}) {
  state.user = createFakeSupabase({
    respond: (call) => {
      if (call.table === "workspace_members" && call.columns === "role") {
        return ok(role !== null && eqValue(call, "workspace_id") === WS ? { role } : null);
      }
      if (call.table === "workspace_members" && call.columns === "user_id") {
        const userId = eqValue(call, "user_id");
        return ok(typeof userId === "string" && members.includes(userId) ? { user_id: userId } : null);
      }
      return handle(call) ?? (call.table === "get_editor_notes" ? ok({}) : ok(call.single ? null : []));
    },
  });
  return state.user;
}

function request(method: string, path: string, body?: unknown) {
  return new NextRequest(`http://localhost/api/workspaces${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
}

const ctx = <P extends Record<string, string>>(params: P) => ({ params: Promise.resolve(params) });
const ws = (workspaceId: string | number = WS) => ctx({ workspaceId: String(workspaceId) });

/** Calls that change data: get_editor_notes is an RPC that only reads. */
const writes = (client: FakeClient) => client.calls.filter((c) => c.op !== "select" && c.table !== "get_editor_notes");

/** Every route of Section 5, called with a valid-looking request. */
const ROUTES: { name: string; call: (workspaceId?: string | number) => Promise<Response> }[] = [
  { name: "GET editors", call: (w) => editors.GET(request("GET", "/x/editors"), ws(w)) },
  { name: "POST editors", call: (w) => editors.POST(request("POST", "/x/editors", { display_name: "Manish" }), ws(w)) },
  {
    name: "PATCH editor",
    call: (w) => editor.PATCH(request("PATCH", "/x/editors/1", { display_name: "M" }), ctx({ workspaceId: String(w ?? WS), editorId: "1" })),
  },
  { name: "DELETE editor", call: (w) => editor.DELETE(request("DELETE", "/x/editors/1"), ctx({ workspaceId: String(w ?? WS), editorId: "1" })) },
  { name: "GET products", call: (w) => products.GET(request("GET", "/x/products"), ws(w)) },
  { name: "POST products", call: (w) => products.POST(request("POST", "/x/products", { name: "Serum" }), ws(w)) },
  {
    name: "PATCH product",
    call: (w) => product.PATCH(request("PATCH", "/x/products/1", { name: "S" }), ctx({ workspaceId: String(w ?? WS), productId: "1" })),
  },
  { name: "DELETE product", call: (w) => product.DELETE(request("DELETE", "/x/products/1"), ctx({ workspaceId: String(w ?? WS), productId: "1" })) },
  { name: "GET settings", call: (w) => settings.GET(request("GET", "/x/settings"), ws(w)) },
  { name: "PATCH settings", call: (w) => settings.PATCH(request("PATCH", "/x/settings", { target_roas: 3 }), ws(w)) },
  { name: "GET links", call: (w) => links.GET(request("GET", "/x/links"), ws(w)) },
  {
    name: "POST links",
    call: (w) =>
      links.POST(request("POST", "/x/links", { target: { scope: "ad", id: 1 }, editor_id: 1, product_id: 1, role: "hook" }), ws(w)),
  },
  { name: "DELETE link", call: (w) => link.DELETE(request("DELETE", "/x/links/1"), ctx({ workspaceId: String(w ?? WS), linkId: "1" })) },
  { name: "GET ad-tree", call: (w) => adTree.GET(request("GET", "/x/ad-tree"), ws(w)) },
  { name: "GET link-suggestions", call: (w) => suggestions.GET(request("GET", "/x/link-suggestions"), ws(w)) },
];

beforeEach(() => {
  state.admin = createFakeSupabase({ respond: () => ok([]) });
});

describe("RBAC on every Section 5 route", () => {
  it.each(ROUTES)("$name: 401 without a session", async ({ call }) => {
    state.user = createFakeSupabase({ respond: () => ok(null), userId: null });
    expect((await call()).status).toBe(401);
  });

  it.each(ROUTES)("$name: 403 for an editor, with no reads past the role check and no writes", async ({ call }) => {
    const user = signIn({ role: "editor" });
    expect((await call()).status).toBe(403);
    expect(user.calls.map((c) => c.table)).toEqual(["workspace_members"]);
  });

  it.each(ROUTES)("$name: 404 for a non-member and for another workspace", async ({ call }) => {
    const outsider = signIn({ role: null });
    expect((await call()).status).toBe(404);
    expect(writes(outsider)).toEqual([]);

    const owner = signIn({ role: "owner" }); // owner of 10, not of 20
    expect((await call(20)).status).toBe(404);
    expect(writes(owner)).toEqual([]);
  });

  it.each(ROUTES)("$name: 404 for a malformed workspace id, before any query", async ({ call }) => {
    const user = signIn();
    expect((await call("abc")).status).toBe(404);
    expect(user.calls).toEqual([]);
  });

  it("never uses the RLS-bypassing admin client", async () => {
    signIn();
    for (const route of ROUTES) await route.call();
    expect(state.admin?.calls).toEqual([]);
  });

  it("scopes every data query to the workspace in the path", async () => {
    const user = signIn({ role: "admin" });
    for (const route of ROUTES) await route.call();
    const dataCalls = user.calls.filter((c) => c.table !== "workspace_members");
    expect(dataCalls.length).toBeGreaterThan(0);
    for (const call of dataCalls) {
      // Reads, updates: filtered by workspace. Inserts: the workspace comes from the path, never the body.
      const workspace =
        call.op === "insert" && typeof call.payload === "object" && call.payload !== null && "workspace_id" in call.payload
          ? call.payload.workspace_id
          : call.op === "rpc" && typeof call.payload === "object" && call.payload !== null && "p_workspace_id" in call.payload
            ? call.payload.p_workspace_id
            : eqValue(call, "workspace_id");
      expect(workspace, `${call.table} ${call.op}`).toBe(WS);
    }
  });
});

describe("editors", () => {
  const row = {
    id: 1,
    workspace_id: WS,
    user_id: null,
    display_name: "Manish",
    level: "editor",
    avatar_url: null,
    notes: null,
    weekly_output_target: null,
    is_active: true,
  };

  it("creates an editor (201) with the workspace from the path", async () => {
    const user = signIn({ handle: (c) => (c.table === "editors" && c.op === "insert" ? ok(row) : undefined) });
    const response = await editors.POST(request("POST", "/x/editors", { display_name: "  Manish " }), ws());
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ editor: row });
    expect(writes(user)[0]?.payload).toEqual({
      workspace_id: WS,
      display_name: "Manish",
      user_id: null,
      level: "editor",
      avatar_url: null,
      notes: null,
      weekly_output_target: null,
    });
  });

  it("saves a per-editor weekly output target on create and PATCH, and clears it with null", async () => {
    const user = signIn({ handle: (c) => (c.table === "editors" ? ok({ ...row, weekly_output_target: 4.5 }) : undefined) });
    expect((await editors.POST(request("POST", "/x/editors", { display_name: "M", weekly_output_target: 4.5 }), ws())).status).toBe(201);
    const patch = (body: unknown) => editor.PATCH(request("PATCH", "/x/editors/1", body), ctx({ workspaceId: "10", editorId: "1" }));
    expect((await patch({ weekly_output_target: 6 })).status).toBe(200);
    expect((await patch({ weekly_output_target: null })).status).toBe(200);
    expect(writes(user).map((w) => w.payload)).toEqual([
      expect.objectContaining({ weekly_output_target: 4.5 }),
      { weekly_output_target: 6 },
      { weekly_output_target: null },
    ]);
    expect(user.calls.find((c) => c.table === "editors")?.columns).toContain("weekly_output_target");
  });

  it("creates an intern with an avatar and a note, and selects the card columns", async () => {
    const created = { ...row, level: "intern", avatar_url: "https://cdn.example.com/m.png", notes: "motion graphics" };
    const user = signIn({ handle: (c) => (c.table === "editors" && c.op === "insert" ? ok({ ...created, notes: undefined }) : undefined) });
    const response = await editors.POST(
      request("POST", "/x/editors", { display_name: "Manish", level: "intern", avatar_url: "https://cdn.example.com/m.png", notes: " motion graphics " }),
      ws(),
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ editor: created });
    expect(writes(user)[0]?.payload).toMatchObject({ level: "intern", avatar_url: "https://cdn.example.com/m.png", notes: "motion graphics" });
    // Clients can't read the column back: the answer repeats the note just saved.
    const columns = user.calls.find((c) => c.table === "editors")?.columns;
    expect(columns).toContain("level, avatar_url");
    expect(columns).not.toContain("notes");
  });

  it("lists every editor with the note from the manager-only RPC, null without one", async () => {
    const stored: Partial<typeof row> = { ...row };
    delete stored.notes;
    signIn({
      handle: (c) => {
        if (c.table === "editors") return ok([stored, { ...stored, id: 2 }]);
        return c.table === "get_editor_notes" ? ok({ "2": "motion graphics" }) : undefined;
      },
    });
    const response = await editors.GET(request("GET", "/x/editors"), ws());
    expect(await response.json()).toEqual({ editors: [row, { ...row, id: 2, notes: "motion graphics" }] });
  });

  it.each([
    ["the RPC fails", pgError("42501", "raw database text")],
    ["the RPC answers an unexpected shape", ok([{ id: 1, notes: "x" }])],
  ])("500s the list when %s, instead of showing editors without their notes", async (_label, answer) => {
    signIn({ handle: (c) => (c.table === "editors" ? ok([row]) : c.table === "get_editor_notes" ? answer : undefined) });
    const response = await editors.GET(request("GET", "/x/editors"), ws());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("raw database text");
  });

  it.each([
    ["an unknown level", { level: "senior" }],
    ["an http avatar", { avatar_url: "http://cdn.example.com/m.png" }],
    ["a note over 500 characters", { notes: "n".repeat(501) }],
    ["a note with NUL", { notes: "a\u0000b" }],
    ["a zero weekly output target", { weekly_output_target: 0 }],
    ["a negative weekly output target", { weekly_output_target: -1 }],
    ["a weekly output target with 3 decimals", { weekly_output_target: 1.005 }],
    ["a weekly output target over numeric(6,2)", { weekly_output_target: 10_000 }],
    ["an svg avatar path", { avatar_url: "/api/workspaces/10/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.svg" }],
    ["another workspace's avatar path", { avatar_url: "/api/workspaces/11/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png" }],
  ])("400s %s on create and on PATCH, writing nothing", async (_label, extra) => {
    const user = signIn({ handle: (c) => (c.table === "editors" ? ok(row) : undefined) });
    expect((await editors.POST(request("POST", "/x/editors", { display_name: "M", ...extra }), ws())).status).toBe(400);
    expect((await editor.PATCH(request("PATCH", "/x/editors/1", extra), ctx({ workspaceId: "10", editorId: "1" }))).status).toBe(400);
    expect(writes(user)).toEqual([]);
  });

  it("saves this workspace's uploaded avatar path on create and PATCH", async () => {
    const path = "/api/workspaces/10/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png";
    const user = signIn({ handle: (c) => (c.table === "editors" ? ok({ ...row, avatar_url: path }) : undefined) });
    expect((await editors.POST(request("POST", "/x/editors", { display_name: "M", avatar_url: path }), ws())).status).toBe(201);
    expect((await editor.PATCH(request("PATCH", "/x/editors/1", { avatar_url: path }), ctx({ workspaceId: "10", editorId: "1" }))).status).toBe(200);
    expect(writes(user).map((w) => w.payload)).toEqual([
      expect.objectContaining({ avatar_url: path }),
      { avatar_url: path },
    ]);
  });

  it("422s when the database CHECK refuses the avatar", async () => {
    signIn({ handle: (c) => (c.table === "editors" ? pgError("23514", "editors_avatar_url_valid") : undefined) });
    const response = await editor.PATCH(
      request("PATCH", "/x/editors/1", { avatar_url: "/api/workspaces/10/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png" }),
      ctx({ workspaceId: "10", editorId: "1" }),
    );
    expect(response.status).toBe(422);
  });

  it("PATCHes level, avatar_url and notes (blank note clears it)", async () => {
    const user = signIn({ handle: (c) => (c.table === "editors" && eqValue(c, "id") === 1 ? ok({ ...row, level: "intern" }) : undefined) });
    const response = await editor.PATCH(
      request("PATCH", "/x/editors/1", { level: "intern", avatar_url: null, notes: "  " }),
      ctx({ workspaceId: "10", editorId: "1" }),
    );
    expect(response.status).toBe(200);
    expect(writes(user)).toEqual([expect.objectContaining({ op: "update", payload: { level: "intern", avatar_url: null, notes: null } })]);
  });

  it("PATCHing something else answers with the stored note, from the manager-only RPC", async () => {
    const user = signIn({
      handle: (c) => (c.table === "editors" ? ok({ ...row, notes: undefined }) : c.table === "get_editor_notes" ? ok({ "1": "motion graphics" }) : undefined),
    });
    const response = await editor.PATCH(request("PATCH", "/x/editors/1", { level: "editor" }), ctx({ workspaceId: "10", editorId: "1" }));
    expect(await response.json()).toEqual({ editor: { ...row, notes: "motion graphics" } });
    expect(user.calls.at(-1)?.payload).toEqual({ p_workspace_id: WS, p_editor_ids: [1] });
  });

  it("400s a bad body and refuses a body that names its own workspace", async () => {
    signIn();
    expect((await editors.POST(request("POST", "/x/editors", { display_name: "" }), ws())).status).toBe(400);
    expect((await editors.POST(request("POST", "/x/editors", { display_name: "M", workspace_id: 20 }), ws())).status).toBe(400);
    expect((await editors.POST(new NextRequest("http://localhost/x", { method: "POST", body: "{", headers: { "content-type": "application/json" } }), ws())).status).toBe(400);
  });

  it("422s a user_id that isn't a workspace member, 201s one that is", async () => {
    const user = signIn({ members: [MEMBER_UUID], handle: (c) => (c.op === "insert" ? ok(row) : undefined) });
    const other = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
    expect((await editors.POST(request("POST", "/x/editors", { display_name: "M", user_id: other }), ws())).status).toBe(422);
    expect(writes(user)).toEqual([]);
    expect((await editors.POST(request("POST", "/x/editors", { display_name: "M", user_id: MEMBER_UUID }), ws())).status).toBe(201);
  });

  it("409s a user who already has an editor profile", async () => {
    signIn({ members: [MEMBER_UUID], handle: (c) => (c.op === "insert" ? pgError("23505") : undefined) });
    const response = await editors.POST(request("POST", "/x/editors", { display_name: "M", user_id: MEMBER_UUID }), ws());
    expect(response.status).toBe(409);
  });

  it("lists active editors by default and all with include_inactive", async () => {
    const user = signIn({ handle: (c) => (c.table === "editors" ? ok([row]) : undefined) });
    await editors.GET(request("GET", "/x/editors"), ws());
    await editors.GET(request("GET", "/x/editors?include_inactive=true"), ws());
    const [active, all] = user.calls.filter((c) => c.table === "editors");
    expect(eqValue(active, "is_active")).toBe(true);
    expect(eqValue(all, "is_active")).toBeUndefined();
  });

  it("pages the list past PostgREST's 1000-row cap instead of truncating", async () => {
    const user = signIn({
      handle: (c) => {
        if (c.table !== "editors") return undefined;
        const range = c.filters.find((f) => f.method === "range")?.args;
        const from = typeof range?.[0] === "number" ? range[0] : 0;
        const length = from === 0 ? 1000 : from === 1000 ? 5 : 0;
        return ok(Array.from({ length }, (_, i) => ({ ...row, id: from + i + 1 })));
      },
    });
    const response = await editors.GET(request("GET", "/x/editors"), ws());
    const json: { editors: unknown[] } = await response.json();
    expect(json.editors).toHaveLength(1005);
    expect(user.calls.filter((c) => c.table === "editors").map((c) => c.filters.find((f) => f.method === "range")?.args)).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
  });

  it("archives on DELETE and 404s an unknown editor", async () => {
    const user = signIn({ handle: (c) => (c.table === "editors" && eqValue(c, "id") === 1 ? ok({ ...row, is_active: false }) : undefined) });
    const archived = await editor.DELETE(request("DELETE", "/x/editors/1"), ctx({ workspaceId: "10", editorId: "1" }));
    expect(archived.status).toBe(200);
    expect(writes(user)).toEqual([expect.objectContaining({ op: "update", payload: { is_active: false } })]);
    expect(user.calls.some((c) => c.op === "delete")).toBe(false);
    expect((await editor.DELETE(request("DELETE", "/x/editors/2"), ctx({ workspaceId: "10", editorId: "2" }))).status).toBe(404);
    expect((await editor.PATCH(request("PATCH", "/x/editors/x", { is_active: true }), ctx({ workspaceId: "10", editorId: "x" }))).status).toBe(404);
  });
});

describe("products", () => {
  const row = { id: 1, workspace_id: WS, name: "Glow Serum", is_active: true, breakeven_roas: 2, target_roas: 3 };

  it("creates with overrides and rejects target below breakeven (422)", async () => {
    const user = signIn({ handle: (c) => (c.op === "insert" ? ok(row) : undefined) });
    const created = await products.POST(request("POST", "/x/products", { name: "Glow Serum", breakeven_roas: 2, target_roas: 3 }), ws());
    expect(created.status).toBe(201);
    expect(writes(user)[0]?.payload).toEqual({ name: "Glow Serum", breakeven_roas: 2, target_roas: 3, workspace_id: WS });

    const bad = await products.POST(request("POST", "/x/products", { name: "X", breakeven_roas: 3, target_roas: 2 }), ws());
    expect(bad.status).toBe(422);
  });

  it("409s a duplicate name", async () => {
    signIn({ handle: (c) => (c.op === "insert" ? pgError("23505") : undefined) });
    expect((await products.POST(request("POST", "/x/products", { name: "glow serum" }), ws())).status).toBe(409);
  });

  /** workspace_settings: breakeven 2, target 3 unless given. */
  const productWorld = ({
    stored = { breakeven_roas: 2, target_roas: 3 },
    workspace = { breakeven_roas: 2, target_roas: 3 },
    update = ok(row),
  }: { stored?: unknown; workspace?: unknown; update?: FakeResult } = {}) =>
    signIn({
      handle: (c) => {
        if (c.table === "workspace_settings") return ok(eqValue(c, "workspace_id") === WS ? workspace : null);
        if (c.table === "products") return c.op === "select" ? ok(stored) : c.op === "update" ? update : ok(row);
        return undefined;
      },
    });
  const patchProduct = (body: unknown) =>
    product.PATCH(request("PATCH", "/x/products/1", body), ctx({ workspaceId: "10", productId: "1" }));

  it("checks a ROAS patch against the stored other side", async () => {
    const user = productWorld();
    expect((await patchProduct({ target_roas: 1.5 })).status).toBe(422);
    expect(writes(user)).toEqual([]);

    // Clearing the breakeven override falls back to the workspace's 1.2.
    productWorld({ workspace: { breakeven_roas: 1.2, target_roas: 2 } });
    expect((await patchProduct({ breakeven_roas: null, target_roas: 1.5 })).status).toBe(200);
  });

  it("422s an override that inverts the effective targets once the other side falls back to the workspace", async () => {
    // Clearing breakeven leaves target 1.5 below the workspace breakeven 2.
    const cleared = productWorld();
    const response = await patchProduct({ breakeven_roas: null, target_roas: 1.5 });
    expect(response.status).toBe(422);
    const json: { error: { issues: { path: string }[] } } = await response.json();
    expect(json.error.issues).toEqual([expect.objectContaining({ path: "target_roas" })]);
    expect(writes(cleared)).toEqual([]);

    // Only a breakeven override, above the workspace target 3.
    const onlyBreakeven = productWorld({ stored: { breakeven_roas: null, target_roas: null } });
    expect((await patchProduct({ breakeven_roas: 4 })).status).toBe(422);
    expect(writes(onlyBreakeven)).toEqual([]);

    // Same rule on create: target-only override below the workspace breakeven.
    const created = productWorld();
    expect((await products.POST(request("POST", "/x/products", { name: "X", target_roas: 1.5 }), ws())).status).toBe(422);
    expect((await products.POST(request("POST", "/x/products", { name: "X", breakeven_roas: 3.5 }), ws())).status).toBe(422);
    expect(writes(created)).toEqual([]);
    expect(created.calls.filter((c) => c.table === "workspace_settings").every((c) => eqValue(c, "workspace_id") === WS)).toBe(true);
  });

  it("maps the Postgres ROAS-order CHECK (concurrent PATCH race) to 422", async () => {
    productWorld({ update: pgError("23514", 'new row for relation "products" violates check constraint "products_roas_order"') });
    const response = await patchProduct({ target_roas: 3.5 });
    expect(response.status).toBe(422);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ error: { reason: "check_violation" } });
    expect(text).not.toContain("products_roas_order");
  });

  it("422s the database's effective-ROAS guard (concurrent product or settings change)", async () => {
    const guard: FakeResult = {
      data: null,
      error: { code: "23514", message: "product effective target_roas (2) is below ...", hint: "product_effective_roas_order" },
    };
    productWorld({ update: guard });
    const patched = await patchProduct({ target_roas: 3.5 });
    expect(patched.status).toBe(422);
    expect(await patched.json()).toMatchObject({ error: { reason: "product_effective_roas_order" } });

    signIn({
      handle: (c) => {
        if (c.table === "workspace_settings") return ok({ breakeven_roas: 2, target_roas: 3 });
        return c.table === "products" && c.op === "insert" ? guard : undefined;
      },
    });
    const created = await products.POST(request("POST", "/x/products", { name: "X", target_roas: 2.5 }), ws());
    expect(created.status).toBe(422);
    expect(await created.json()).toMatchObject({ error: { reason: "product_effective_roas_order" } });
  });

  it("pages the product list", async () => {
    const user = signIn({ handle: (c) => (c.table === "products" ? ok([row]) : undefined) });
    const response = await products.GET(request("GET", "/x/products"), ws());
    expect(await response.json()).toEqual({ products: [row] });
    expect(user.calls.find((c) => c.table === "products")?.filters).toEqual(
      expect.arrayContaining([{ method: "range", args: [0, 999] }]),
    );
  });

  it("404s an unknown product on PATCH and DELETE", async () => {
    signIn();
    const params = ctx({ workspaceId: "10", productId: "99" });
    expect((await product.PATCH(request("PATCH", "/x/products/99", { name: "Y" }), params)).status).toBe(404);
    expect((await product.PATCH(request("PATCH", "/x/products/99", { target_roas: 2 }), params)).status).toBe(404);
    expect((await product.DELETE(request("DELETE", "/x/products/99"), params)).status).toBe(404);
  });
});

describe("workspace settings", () => {
  const stored = {
    workspace_id: WS,
    purchase_action_type: "omni_purchase",
    attribution_setting: "unified_adset",
    attribution_settling_days: 7,
    meta_sync_days: 7,
    win_unit_mode: "unique_video_id",
    win_rule: "roas",
    target_cpa: null,
    min_purchases_for_win: null,
    min_spend_qualified: 100,
    min_impressions_hook: 1000,
    min_3s_views_hold: 300,
    min_qualified_videos_for_tier: 5,
    breakeven_roas: 1.5,
    target_roas: 2.5,
    target_hook_rate_pct: 30,
    target_hold_rate_pct: 25,
    target_outbound_ctr_pct: 1,
    target_win_rate_pct: 30,
    target_avg_revisions: 1.5,
    target_response_hours: 2,
    target_creation_hours: 24,
    target_revision_hours: 6,
    w_creative_roas: 0.35,
    w_creative_win_rate: 0.25,
    w_creative_hook_rate: 0.15,
    w_creative_hold_rate: 0.15,
    w_creative_outbound_ctr: 0.1,
    w_ops_creation_time: 0.35,
    w_ops_revisions: 0.3,
    w_ops_revision_time: 0.2,
    w_ops_response_time: 0.15,
    creative_weight: 0.6,
    operations_weight: 0.25,
    volume_weight: 0.15,
    target_weekly_approved_videos: 10,
    matrix_split_score: 70,
    tier_excellent_score: 80,
    tier_strong_score: 65,
    editor_count_estimate: null,
    monthly_editor_spend: null,
    editor_spend_currency: null,
    formula_feedback: null,
    onboarding_completed_at: null,
    updated_at: "2026-12-18T00:00:00Z",
    updated_by: null,
  };
  const handle: Handler = (c) => (c.table === "workspace_settings" ? ok(stored) : undefined);

  it("422s a ROAS change the database says would invert a product's effective targets", async () => {
    signIn({
      handle: (c) => {
        if (c.table !== "workspace_settings") return undefined;
        if (c.op === "update") {
          return {
            data: null,
            error: {
              code: "23514",
              message: "these ROAS targets would put product 7 below its breakeven",
              hint: "workspace_settings_inverts_product_roas",
              details: "product_id=7 name=Glow Serum",
            },
          };
        }
        return ok(stored);
      },
    });
    const response = await settings.PATCH(request("PATCH", "/x/settings", { breakeven_roas: 2.5, target_roas: 3 }), ws());
    expect(response.status).toBe(422);
    const json: { error: { reason: string; detail: string; message: string } } = await response.json();
    expect(json.error).toMatchObject({ reason: "workspace_settings_inverts_product_roas", detail: "product_id=7 name=Glow Serum" });
    expect(json.error.message).toContain("product");
  });

  it("returns the settings", async () => {
    signIn({ handle });
    const response = await settings.GET(request("GET", "/x/settings"), ws());
    expect(await response.json()).toEqual({ settings: stored });
  });

  it("422s weights that don't sum to 1, without writing", async () => {
    const user = signIn({ handle });
    const response = await settings.PATCH(request("PATCH", "/x/settings", { w_creative_roas: 0.5 }), ws());
    expect(response.status).toBe(422);
    const body: { error: { issues: { path: string }[] } } = await response.json();
    expect(body.error.issues[0]?.path).toContain("w_creative_roas");
    expect(writes(user)).toEqual([]);
  });

  it("writes only the sent columns when the merged row is valid", async () => {
    const user = signIn({ handle });
    const patch = { w_creative_roas: 0.4, w_creative_win_rate: 0.2, win_rule: "cpa", target_cpa: 450 };
    expect((await settings.PATCH(request("PATCH", "/x/settings", patch), ws())).status).toBe(200);
    expect(writes(user)).toEqual([expect.objectContaining({ op: "update", payload: patch })]);
  });

  it("saves the onboarding answers next to the targets", async () => {
    const user = signIn({ handle });
    const team = { editor_count_estimate: 4, monthly_editor_spend: 2400, editor_spend_currency: "USD" };
    expect((await settings.PATCH(request("PATCH", "/x/settings", team), ws())).status).toBe(200);
    const targets = {
      target_roas: 3,
      target_hook_rate_pct: 35,
      target_hold_rate_pct: 28,
      formula_feedback: "Hook = 2s views",
      onboarding_completed_at: "2026-12-25T10:00:00.000Z",
    };
    expect((await settings.PATCH(request("PATCH", "/x/settings", targets), ws())).status).toBe(200);
    expect(writes(user)).toEqual([
      expect.objectContaining({ op: "update", payload: team }),
      expect.objectContaining({ op: "update", payload: targets }),
    ]);
  });

  it("422s an editor spend without a currency, without writing", async () => {
    const user = signIn({ handle });
    const response = await settings.PATCH(request("PATCH", "/x/settings", { monthly_editor_spend: 2400 }), ws());
    expect(response.status).toBe(422);
    const body: { error: { issues: { path: string }[] } } = await response.json();
    expect(body.error.issues.map((issue) => issue.path)).toEqual(["editor_spend_currency"]);
    expect(writes(user)).toEqual([]);
  });

  it("never reads or writes the editor spend for an editor", async () => {
    const user = signIn({ handle, role: "editor" });
    expect((await settings.GET(request("GET", "/x/settings"), ws())).status).toBe(403);
    const patch = { monthly_editor_spend: 1, editor_spend_currency: "USD" };
    expect((await settings.PATCH(request("PATCH", "/x/settings", patch), ws())).status).toBe(403);
    expect(user.calls.filter((c) => c.table === "workspace_settings")).toEqual([]);
  });

  it("400s unknown keys and out-of-range values; 422s a DB check race", async () => {
    signIn({ handle });
    expect((await settings.PATCH(request("PATCH", "/x/settings", { updated_by: MEMBER_UUID }), ws())).status).toBe(400);
    expect((await settings.PATCH(request("PATCH", "/x/settings", { tier_strong_score: 120 }), ws())).status).toBe(400);
    signIn({ handle: (c) => (c.op === "update" ? pgError("23514") : handle(c)) });
    expect((await settings.PATCH(request("PATCH", "/x/settings", { target_roas: 3 }), ws())).status).toBe(422);
  });
});

describe("Assign: attach", () => {
  const body = { target: { scope: "ad_set", id: 7 }, editor_id: 5, product_id: 9, role: "hook" };
  const activeLink = { id: 70, workspace_id: WS, editor_id: 5, product_id: 9, role: "hook", scope: "ad_set", ad_set_id: 7 };

  /** `winner` is the active link a re-read finds after the insert (a concurrent attach). */
  function attachWorld({
    editorActive = true,
    existing = null,
    insert = ok(activeLink),
    winner = existing,
  }: { editorActive?: boolean; existing?: unknown; insert?: FakeResult; winner?: unknown } = {}) {
    let inserted = false;
    return signIn({
      handle: (c) => {
        if (c.table === "ad_sets") return ok(eqValue(c, "id") === 7 ? { id: 7 } : null);
        if (c.table === "editors") return ok(eqValue(c, "id") === 5 ? { id: 5, is_active: editorActive } : null);
        if (c.table === "products") return ok(eqValue(c, "id") === 9 ? { id: 9, is_active: true } : null);
        if (c.table === "editor_ad_links" && c.op === "insert") {
          inserted = true;
          return insert;
        }
        if (c.table === "editor_ad_links") return ok(inserted ? winner : existing);
        return undefined;
      },
    });
  }
  const post = (b: unknown) => links.POST(request("POST", "/x/links", b), ws());

  it("creates the link (201) with only the scope's target column set", async () => {
    const user = attachWorld();
    const response = await post(body);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ link: activeLink, created: true });
    expect(writes(user)).toEqual([
      expect.objectContaining({
        table: "editor_ad_links",
        op: "insert",
        payload: { workspace_id: WS, editor_id: 5, product_id: 9, role: "hook", scope: "ad_set", campaign_id: null, ad_set_id: 7, ad_id: null },
      }),
    ]);
    // The duplicate check looked at the same target + role, active rows only.
    const check = user.calls.find((c) => c.table === "editor_ad_links" && c.op === "select");
    expect(check?.filters).toEqual(
      expect.arrayContaining([
        { method: "eq", args: ["ad_set_id", 7] },
        { method: "eq", args: ["role", "hook"] },
        { method: "is", args: ["unlinked_at", null] },
      ]),
    );
  });

  it("creates a link without a product when product_id is null or omitted, never reading products", async () => {
    for (const b of [{ ...body, product_id: null }, { target: body.target, editor_id: 5, role: "hook" }]) {
      const user = attachWorld({ insert: ok({ ...activeLink, product_id: null }) });
      const response = await post(b);
      expect(response.status).toBe(201);
      expect(user.calls.some((c) => c.table === "products")).toBe(false);
      expect(writes(user)[0]?.payload).toMatchObject({ product_id: null, scope: "ad_set", ad_set_id: 7, role: "hook" });
      // The duplicate check matches the null product too.
      const check = user.calls.find((c) => c.table === "editor_ad_links" && c.op === "select");
      expect(check?.filters).toEqual(expect.arrayContaining([{ method: "eq", args: ["ad_set_id", 7] }]));
    }
    expect((await post({ ...body, product_id: 0 })).status).toBe(400);
  });

  it("404s a target, editor or product from another workspace", async () => {
    attachWorld();
    expect((await post({ ...body, target: { scope: "ad_set", id: 8 } })).status).toBe(404);
    expect((await post({ ...body, editor_id: 6 })).status).toBe(404);
    expect((await post({ ...body, product_id: 10 })).status).toBe(404);
  });

  it("422s an archived editor; 400s a bad scope or role", async () => {
    const user = attachWorld({ editorActive: false });
    expect((await post(body)).status).toBe(422);
    expect(writes(user)).toEqual([]);
    expect((await post({ ...body, role: "voiceover" })).status).toBe(400);
    expect((await post({ ...body, target: { scope: "account", id: 1 } })).status).toBe(400);
    expect((await post({ ...body, target: { scope: "ad", id: 1, ad_set_id: 2 } })).status).toBe(400);
  });

  it("is idempotent for the same assignment and 409s a different one", async () => {
    const same = attachWorld({ existing: activeLink });
    const again = await post(body);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ link: activeLink, created: false });
    expect(writes(same)).toEqual([]);

    const taken = attachWorld({ existing: { ...activeLink, editor_id: 6 } });
    const conflict = await post(body);
    expect(conflict.status).toBe(409);
    const json: { error: { existing_link: { editor_id: number } } } = await conflict.json();
    expect(json.error.existing_link.editor_id).toBe(6);
    expect(writes(taken)).toEqual([]);
  });

  it("answers a race lost to an identical concurrent attach with 200 (idempotent)", async () => {
    const user = attachWorld({ insert: pgError("23505"), winner: activeLink });
    const response = await post(body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ link: activeLink, created: false });
    // Checked, tried to insert, then re-read the winner.
    expect(user.calls.filter((c) => c.table === "editor_ad_links").map((c) => c.op)).toEqual(["select", "insert", "select"]);
  });

  it("409s with the winning link when a concurrent attach took the role for someone else", async () => {
    attachWorld({ insert: pgError("23505"), winner: { ...activeLink, id: 71, editor_id: 6 } });
    const response = await post(body);
    expect(response.status).toBe(409);
    const json: { error: { existing_link: { id: number; editor_id: number } } } = await response.json();
    expect(json.error.existing_link).toMatchObject({ id: 71, editor_id: 6 });

    // The winner was unlinked again before the re-read: still a 409, retryable.
    attachWorld({ insert: pgError("23505"), winner: null });
    expect((await post(body)).status).toBe(409);
  });

  it("422s an editor or product archived between the check and the insert (database trigger)", async () => {
    for (const hint of ["editor_archived", "product_archived"]) {
      attachWorld({ insert: { data: null, error: { code: "23514", message: "archived", hint } } });
      const response = await post(body);
      expect(response.status).toBe(422);
      const json: { error: { reason: string; message: string } } = await response.json();
      expect(json.error.reason).toBe(hint);
      expect(json.error.message).toMatch(/is archived/);
    }
  });

  it("allows an Ad-level link beside an inherited Ad Set link (override)", async () => {
    // An ad under ad set 7 has no direct link: the duplicate check is per
    // scope + target, so the ad-level insert goes through.
    const user = signIn({
      handle: (c) => {
        if (c.table === "ads") return ok({ id: 100 });
        if (c.table === "editors") return ok({ id: 6, is_active: true });
        if (c.table === "products") return ok({ id: 9, is_active: true });
        if (c.table === "editor_ad_links") return ok(c.op === "insert" ? { ...activeLink, id: 71, scope: "ad", ad_id: 100 } : null);
        return undefined;
      },
    });
    const response = await post({ target: { scope: "ad", id: 100 }, editor_id: 6, product_id: 9, role: "hook" });
    expect(response.status).toBe(201);
    expect(writes(user)[0]?.payload).toMatchObject({ scope: "ad", ad_id: 100, ad_set_id: null, campaign_id: null });
  });
});

describe("Assign: unlink", () => {
  const params = (linkId: string) => ctx({ workspaceId: "10", linkId });
  const del = (linkId = "70") => link.DELETE(request("DELETE", `/x/links/${linkId}`), params(linkId));

  it("soft-deletes an active link (no row delete, no manual audit write)", async () => {
    const user = signIn({ handle: (c) => (c.op === "update" ? ok({ id: 70, unlinked_at: "2026-12-18T10:00:00.000Z" }) : undefined) });
    const response = await del();
    expect(response.status).toBe(200);
    const [update] = writes(user);
    expect(writes(user)).toHaveLength(1);
    expect(update).toMatchObject({ table: "editor_ad_links", op: "update" });
    expect(Object.keys(update?.payload ?? {})).toEqual(["unlinked_at"]);
    expect(update?.filters).toEqual(expect.arrayContaining([{ method: "is", args: ["unlinked_at", null] }]));
    expect(user.calls.some((c) => c.table === "editor_ad_link_events")).toBe(false);
  });

  it("409s an already unlinked link and 404s an unknown one", async () => {
    signIn({ handle: (c) => (c.table === "editor_ad_links" ? ok(c.op === "update" ? null : { id: 70, unlinked_at: "2026-12-01T00:00:00Z" }) : undefined) });
    expect((await del()).status).toBe(409);
    signIn();
    expect((await del()).status).toBe(404);
    expect((await del("0")).status).toBe(404);
  });
});

describe("Assign: browse and suggest", () => {
  const world: Handler = (c) => {
    switch (c.table) {
      case "campaigns":
        return ok([{ id: 1, connection_id: 3, meta_campaign_id: "c1", name: "Prospecting", status: "ACTIVE", effective_status: "ACTIVE" }]);
      case "ad_sets":
        return ok([{ id: 7, campaign_id: 1, meta_adset_id: "s7", name: "Manish_ProductX", status: null, effective_status: null }]);
      case "ads":
        return ok([
          { id: 100, campaign_id: 1, ad_set_id: 7, meta_ad_id: "a100", name: "Manish_ProductX_Hook#1", status: "ACTIVE", effective_status: "ACTIVE", thumbnail_url: "https://t.example.com/1", video_id: "v1", video_length_sec: 20, creative_unit_key: "video:v1" },
        ]);
      case "editor_ad_links":
        return ok([]);
      case "ad_editor_assignments":
        return ok([]);
      case "editors":
        return ok([{ id: 5, display_name: "Manish", is_active: true }]);
      case "products":
        return ok([{ id: 9, name: "Product X", is_active: true }]);
      default:
        return undefined;
    }
  };

  it("returns the nested tree with thumbnails and unmapped flags, paging every read", async () => {
    const user = signIn({ handle: world });
    const response = await adTree.GET(request("GET", "/x/ad-tree"), ws());
    expect(response.status).toBe(200);
    const body: { campaigns: { ad_sets: { ads: { thumbnail_url: string; unmapped: boolean }[] }[] }[]; editors: unknown[] } =
      await response.json();
    expect(body.campaigns[0]?.ad_sets[0]?.ads[0]).toMatchObject({ thumbnail_url: "https://t.example.com/1", unmapped: true });
    expect(body.editors).toEqual([{ id: 5, name: "Manish", is_active: true }]);
    for (const call of user.calls.filter((c) => c.table !== "workspace_members")) {
      expect(call.filters.some((f) => f.method === "range"), call.table).toBe(true);
    }
    // No metrics table is read on this screen.
    expect(user.calls.some((c) => c.table === "ad_daily_metrics")).toBe(false);
  });

  it("returns null instead of a thumbnail that is not an https link", async () => {
    signIn({
      handle: (c) => {
        const ad = { campaign_id: 1, ad_set_id: 7, name: "Ad", status: null, effective_status: null, video_id: null, video_length_sec: null, creative_unit_key: null };
        if (c.table === "ads") {
          return ok([
            { ...ad, id: 100, meta_ad_id: "a100", thumbnail_url: "https://cdn.example.com/a.jpg" },
            { ...ad, id: 101, meta_ad_id: "a101", thumbnail_url: "http://cdn.example.com/a.jpg" },
            { ...ad, id: 102, meta_ad_id: "a102", thumbnail_url: "javascript:alert(1)" },
            { ...ad, id: 103, meta_ad_id: "a103", thumbnail_url: null },
          ]);
        }
        return world(c);
      },
    });
    const response = await adTree.GET(request("GET", "/x/ad-tree"), ws());
    expect(response.status).toBe(200);
    const body: { campaigns: { ad_sets: { ads: { id: number; thumbnail_url: string | null }[] }[] }[] } = await response.json();
    expect(body.campaigns[0]?.ad_sets[0]?.ads.map((a) => [a.id, a.thumbnail_url])).toEqual([
      [100, "https://cdn.example.com/a.jpg"],
      [101, null],
      [102, null],
      [103, null],
    ]);
  });

  it("exposes each active link's source (manual / auto_ai) and keeps NULL-product links", async () => {
    signIn({
      handle: (c) => {
        if (c.table === "editor_ad_links") {
          return ok([
            { id: 70, editor_id: 5, product_id: null, role: "full", scope: "ad_set", campaign_id: null, ad_set_id: 7, ad_id: null, assigned_at: "2026-12-21T00:00:00Z", source: "auto_ai" },
          ]);
        }
        return world(c);
      },
    });
    const response = await adTree.GET(request("GET", "/x/ad-tree"), ws());
    expect(response.status).toBe(200);
    const body: { campaigns: { ad_sets: { links: { source: string; product_id: number | null }[] }[] }[] } = await response.json();
    expect(body.campaigns[0]?.ad_sets[0]?.links).toEqual([expect.objectContaining({ source: "auto_ai", product_id: null })]);
  });

  it("suggests an editor-only link (no product) when the name names no product", async () => {
    signIn({
      handle: (c) => {
        if (c.table === "ad_sets") return ok([{ id: 7, campaign_id: 1, meta_adset_id: "s7", name: "Manish_Hook", status: null, effective_status: null }]);
        if (c.table === "ads") return ok([]);
        return world(c);
      },
    });
    const response = await suggestions.GET(request("GET", "/x/link-suggestions"), ws());
    const body: { suggestions: { approve: unknown }[] } = await response.json();
    expect(body.suggestions[0]?.approve).toEqual({ target: { scope: "ad_set", id: 7 }, editor_id: 5, product_id: null, role: "hook" });
  });

  it("filters by campaign and 400s a bad campaign_id", async () => {
    const user = signIn({ handle: world });
    await adTree.GET(request("GET", "/x/ad-tree?campaign_id=1"), ws());
    expect(eqValue(user.calls.find((c) => c.table === "ads"), "campaign_id")).toBe(1);
    expect((await adTree.GET(request("GET", "/x/ad-tree?campaign_id=x"), ws())).status).toBe(400);
  });

  it("suggests links for unmapped ad sets and ads without saving anything", async () => {
    const user = signIn({ handle: world });
    const response = await suggestions.GET(request("GET", "/x/link-suggestions"), ws());
    expect(response.status).toBe(200);
    const body: { suggestions: { target: { scope: string }; approve: unknown }[] } = await response.json();
    expect(body.suggestions.map((s) => s.target.scope)).toEqual(["ad_set", "ad"]);
    expect(body.suggestions[1]?.approve).toEqual({ target: { scope: "ad", id: 100 }, editor_id: 5, product_id: 9, role: "hook" });
    expect(writes(user)).toEqual([]);
    expect((await suggestions.GET(request("GET", "/x/link-suggestions?scope=campaign"), ws())).status).toBe(400);
  });
});
