import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";
import { createFakeZernio, type ZernioAnswer, type ZernioCall } from "@/test/fake-zernio";

const state = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => state.user?.client }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => state.admin?.client }));

const { POST: start } = await import("./start/route");
const { GET: callback } = await import("./callback/route");
const { GET: accounts } = await import("./accounts/route");
const { POST: connect } = await import("./connect/route");
const { POST: removeAccess } = await import("./remove-access/route");
const { GET: listConnections, POST: saveConnection } = await import("../connections/route");
const { POST: disconnect } = await import("../connections/[connectionId]/disconnect/route");

const KEY = "zernio-test-key";
const APP = "https://app.example.com";
const COOKIE = "vayu-zernio-state";
const STATE = "s".repeat(43);
const FACEBOOK = "https://www.facebook.com/v25.0/dialog/oauth?client_id=1";

type Binding = { external_id: string; zernio_profile_id: string | null; zernio_account_id: string | null; removing_account_id: string | null };
type ConnectionRow = { id: number; workspace_id: number; ad_account_id: string; provider: string };

/** Workspace 10 (profileA, loginA) belongs to the caller; workspace 20 (profileB, loginB) is another customer's. */
let bindings: Map<number, Binding>;
let connections: ConnectionRow[];
let role: string | null;
let userId: string | null;
let billing: "full" | "paused";
let rpc: (call: FakeCall) => FakeResult | undefined;
let token: (call: FakeCall) => FakeResult;

const eq = (call: FakeCall, column: string): unknown => call.filters.find((f) => f.method === "eq" && f.args[0] === column)?.args[1];
const field = (value: unknown, key: string): unknown => (value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined);
const connectionFor = (call: FakeCall): FakeResult => {
  // Copies, like a real answer: a later write must not change what was read.
  const rows = connections.filter((row) => call.filters.every((f) => f.method !== "eq" || Reflect.get(row, String(f.args[0])) === f.args[1])).map((row) => ({ ...row }));
  return ok(call.single ? (rows[0] ?? null) : rows);
};

function databases() {
  state.user = createFakeSupabase({
    userId,
    respond: (call) => {
      if (call.table === "set_meta_token") return token(call);
      if (call.table === "ads") return { data: null, error: null, count: 0 };
      if (call.table === "workspace_settings") return ok({ meta_sync_days: 30, purchase_action_type: "omni_purchase" });
      if (call.table === "meta_synced_days") return { data: null, error: null, count: 7 };
      if (call.table === "sync_runs") return ok([]);
      if (call.table === "workspace_members") return ok(eq(call, "workspace_id") === 10 && role !== null ? { role } : null);
      if (call.table === "get_workspace_billing") {
        return ok([
          {
            access: billing, can_manage: true, billed: true, status: billing === "full" ? "active" : "expired", trial_ends_at: null,
            current_period_end: null, cancel_at_period_end: false, has_portal: false, billed_in_other_workspace: false,
          },
        ]);
      }
      // RLS: only the caller's own workspace is visible, and only to a manager.
      if (call.table === "meta_connections") {
        const answer = connectionFor(call);
        const visible = (row: unknown) => field(row, "workspace_id") === 10 && (role === "owner" || role === "admin");
        return Array.isArray(answer.data) ? ok(answer.data.filter(visible)) : ok(visible(answer.data) ? answer.data : null);
      }
      return ok(null);
    },
  });
  state.admin = createFakeSupabase({
    respond: (call) => {
      if (call.op === "rpc") return rpc(call) ?? ok([]);
      if (call.table !== "workspace_zernio") return ok(null);
      const workspaceId = Number(call.op === "upsert" ? field(call.payload, "workspace_id") : eq(call, "workspace_id"));
      const stored = bindings.get(workspaceId);
      if (call.op === "upsert") {
        if (stored === undefined) {
          bindings.set(workspaceId, { external_id: `ext-${workspaceId}`, zernio_profile_id: null, zernio_account_id: null, removing_account_id: null });
        }
        return ok(null);
      }
      if (call.op === "update") {
        if (stored === undefined) return ok([]);
        const matches = call.filters.every((f) => {
          if (f.args[0] === "workspace_id") return true;
          return Reflect.get(stored, String(f.args[0])) === f.args[1];
        });
        if (!matches) return ok([]);
        Object.assign(stored, call.payload);
        return ok([{ workspace_id: workspaceId }]);
      }
      return ok(stored ?? null);
    },
  });
}

/** Zernio as the key sees it: both customers' profiles, logins and ad accounts. */
let zernio: ReturnType<typeof createFakeZernio>;
function useZernio(override?: (call: ZernioCall) => ZernioAnswer | undefined) {
  zernio = createFakeZernio((call) => {
    const custom = override?.(call);
    if (custom) return custom;
    if (call.method === "POST" && call.path === "/profiles") return { status: 201, body: { profile: { _id: "profileNew" } } };
    if (call.path === "/v2/connections") return { status: 201, body: { id: "connection1", authUrl: FACEBOOK } };
    if (call.path === "/accounts") {
      // Both logins, whatever was asked for: our own filter has to hold.
      return {
        body: {
          accounts: [
            { _id: "loginA", platform: "metaads", profileId: "profileA", isActive: true },
            { _id: "loginB", platform: "metaads", profileId: { _id: "profileB" }, isActive: true },
          ],
        },
      };
    }
    if (call.path === "/ads/accounts") {
      const id = call.query.accountId === "loginA" ? "act_111" : "act_222";
      const list = [{ id, name: "Shop", currency: "usd", accountStatus: 1, timezoneName: "UTC", selectable: true }];
      return { body: { accounts: list.filter((a) => call.query.adAccountId === undefined || a.id === call.query.adAccountId) } };
    }
    if (call.method === "DELETE") return { body: { message: "ok" } };
    return undefined;
  });
  vi.stubGlobal("fetch", zernio.fetchImpl);
}

beforeEach(() => {
  bindings = new Map([
    [10, { external_id: "ext-10", zernio_profile_id: "profileA", zernio_account_id: "loginA", removing_account_id: null }],
    [20, { external_id: "ext-20", zernio_profile_id: "profileB", zernio_account_id: "loginB", removing_account_id: null }],
  ]);
  connections = [
    { id: 1, workspace_id: 10, ad_account_id: "act_111", provider: "zernio" },
    { id: 2, workspace_id: 20, ad_account_id: "act_222", provider: "zernio" },
  ];
  role = "owner";
  userId = "user-1";
  billing = "full";
  rpc = () => undefined;
  token = () => ok(null);
  vi.stubEnv("ZERNIO_API_KEY", KEY);
  vi.stubEnv("APP_URL", APP);
  vi.stubEnv("BILLING_ENABLED", "true");
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  useZernio();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const post = (path: string, body?: unknown) =>
  new NextRequest(`${APP}${path}`, {
    method: "POST",
    ...(body !== undefined && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
const runStart = (body: unknown = { workspace_id: 10 }) => (databases(), start(post("/api/meta/zernio/start", body)));
const runConnect = (body: unknown = { workspace_id: 10, ad_account_id: "act_111" }) => (databases(), connect(post("/api/meta/zernio/connect", body)));
const runAccounts = (query = "workspace_id=10") => (databases(), accounts(new NextRequest(`${APP}/api/meta/zernio/accounts?${query}`)));
const runRemoveAccess = (body: unknown = { workspace_id: 10 }) => (databases(), removeAccess(post("/api/meta/zernio/remove-access", body)));
const runList = (id = 10) => (databases(), listConnections(new NextRequest(`${APP}/api/meta/connections?workspace_id=${id}`)));
const runSaveToken = (body: Record<string, unknown> = {}) =>
  (databases(), saveConnection(post("/api/meta/connections", { workspace_id: 10, ad_account_id: "act_111", access_token: "t".repeat(40), ...body })));
const runDisconnect = (id = "1", body?: unknown) =>
  (databases(), disconnect(post(`/api/meta/connections/${id}/disconnect`, body), { params: Promise.resolve({ connectionId: id }) }));

const started = (over: Record<string, unknown> = {}) => ({ state: STATE, workspaceId: 10, userId: "user-1", zernioProfileId: "profileA", ...over });
async function runCallback({ query = {}, cookie = started() }: { query?: Record<string, string>; cookie?: unknown } = {}) {
  databases();
  const params = new URLSearchParams({ vayu_state: STATE, ...query });
  const request = new NextRequest(`${APP}/api/meta/zernio/callback?${params}`);
  if (cookie !== null) request.cookies.set(COOKIE, JSON.stringify(cookie));
  const response = await callback(request);
  expect(response.status).toBe(303);
  // The cookie works once, however the login ended.
  expect(response.cookies.get(COOKIE)).toMatchObject({ value: "", maxAge: 0 });
  return response.headers.get("location");
}
const errorPath = (word: string) => `/settings?tab=integrations&zernio_error=${word}`;
const reason = async (response: Response) => field(field(await response.json(), "error"), "reason");

/** Zernio lists these accounts, whoever asks. */
const listing = (list: readonly Record<string, unknown>[]) => (c: ZernioCall) =>
  c.path === "/accounts" ? { body: { accounts: list.map((a) => ({ profileId: "profileA", isActive: true, ...a })) } } : undefined;
const loginCall = () => zernio.calls.find((c) => c.path === "/v2/connections");
const logged = () => JSON.stringify([vi.mocked(console.warn).mock.calls, vi.mocked(console.info).mock.calls, vi.mocked(console.error).mock.calls]);

/** No request for workspace 10 may ever carry the other customer's ids. */
const expectOnlyOwnIds = () => {
  const sent = JSON.stringify(zernio.calls.map((c) => [c.path, c.query, c.body]));
  expect(sent).not.toContain("loginB");
  expect(sent).not.toContain("profileB");
  expect(bindings.get(20)).toMatchObject({ zernio_profile_id: "profileB", zernio_account_id: "loginB" });
};

describe("who may use the Connect Meta routes", () => {
  const routes = [
    ["start", () => runStart()],
    ["accounts", () => runAccounts()],
    ["connect", () => runConnect()],
  ] as const;

  it.each(routes)("%s: 401 signed out, 403 for an editor, 404 for an outsider, 503 without the key, and never a Zernio call", async (_name, run) => {
    userId = null;
    expect((await run()).status).toBe(401);
    userId = "user-1";
    role = "editor";
    expect((await run()).status).toBe(403);
    role = null;
    expect((await run()).status).toBe(404);
    role = "admin";
    vi.stubEnv("ZERNIO_API_KEY", "");
    const off = await run();
    expect(off.status).toBe(503);
    expect(await reason(off)).toBe("zernio_disabled");
    expect(zernio.calls).toEqual([]);
  });

  it("start and connect answer 402 while the workspace is paused", async () => {
    billing = "paused";
    expect((await runStart()).status).toBe(402);
    expect((await runConnect()).status).toBe(402);
    expect(zernio.calls).toEqual([]);
  });

  it("answers 404 for another customer's workspace", async () => {
    expect((await runStart({ workspace_id: 20 })).status).toBe(404);
    expect((await runAccounts("workspace_id=20")).status).toBe(404);
    expect((await runConnect({ workspace_id: 20, ad_account_id: "act_222" })).status).toBe(404);
    expect(zernio.calls).toEqual([]);
  });

  it("refuses Zernio ids in a body and ignores them in a query", async () => {
    for (const extra of [{ zernio_profile_id: "profileB" }, { profileId: "profileB" }, { zernio_account_id: "loginB" }, { accountId: "loginB" }]) {
      expect((await runStart({ workspace_id: 10, ...extra })).status).toBe(400);
      expect((await runConnect({ workspace_id: 10, ad_account_id: "act_111", ...extra })).status).toBe(400);
    }
    expect(zernio.calls).toEqual([]);
    expect((await runAccounts("workspace_id=10&accountId=loginB&zernio_account_id=loginB")).status).toBe(200);
    expectOnlyOwnIds();
  });
});

describe("POST /api/meta/zernio/start", () => {
  it("returns Facebook's read-only Business Login and ties it to the person, workspace and profile", async () => {
    useZernio(listing([]));
    const response = await runStart();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ url: FACEBOOK, already_connected: false });
    const body = loginCall()?.body;
    expect(body).toEqual({ platform: "metaads", profileId: "profileA", loginMode: "business", access: "ads_read", redirectUrl: expect.any(String) });

    const cookie = response.cookies.get(COOKIE);
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "lax", secure: true, maxAge: 600, path: "/api/meta/zernio" });
    const saved: unknown = JSON.parse(cookie?.value ?? "null");
    expect(saved).toMatchObject({ workspaceId: 10, userId: "user-1", zernioProfileId: "profileA" });
    const back = new URL(String(field(body, "redirectUrl")));
    expect(`${back.origin}${back.pathname}`).toBe(`${APP}/api/meta/zernio/callback`);
    expect(back.searchParams.get("vayu_state")).toBe(field(saved, "state"));
    expectOnlyOwnIds();
  });

  it("makes the workspace's own profile on first use, naming nobody", async () => {
    bindings.delete(10);
    expect((await runStart()).status).toBe(200);
    expect(bindings.get(10)).toMatchObject({ zernio_profile_id: "profileNew", zernio_account_id: null });
    expect(zernio.calls[0]).toMatchObject({ method: "POST", path: "/profiles", body: { name: "Vayu ext-10", externalId: "ext-10" } });
    expect(field(loginCall()?.body, "profileId")).toBe("profileNew");
  });

  it("goes straight to the picker when the workspace is signed in already, even if that login was never saved", async () => {
    Object.assign(bindings.get(10) ?? {}, { zernio_account_id: null });
    const response = await runStart();
    await expect(response.json()).resolves.toEqual({ url: "/settings?tab=integrations&zernio=pick&workspace=10", already_connected: true });
    expect(response.cookies.get(COOKIE)).toBeUndefined();
    expect(bindings.get(10)?.zernio_account_id).toBe("loginA");
    expect(loginCall()).toBeUndefined();
    expectOnlyOwnIds();
  });

  it("keeps the saved login among several, and opens a new one when none of them is saved", async () => {
    useZernio(listing([{ _id: "other", platform: "metaads" }, { _id: "loginA", platform: "metaads" }]));
    await expect((await runStart()).json()).resolves.toMatchObject({ already_connected: true });
    expect(bindings.get(10)?.zernio_account_id).toBe("loginA");

    Object.assign(bindings.get(10) ?? {}, { zernio_account_id: null });
    await expect((await runStart()).json()).resolves.toEqual({ url: FACEBOOK, already_connected: false });
    expect(bindings.get(10)?.zernio_account_id).toBeNull();
  });

  it.each([
    ["another customer's", { _id: "loginB", platform: "metaads", profileId: "profileB" }],
    ["a posting", { _id: "page", platform: "facebook" }],
    ["an expired", { _id: "loginA", platform: "metaads", needsReconnection: true }],
  ])("asks for a new login rather than use %s account", async (_name, account) => {
    useZernio(listing([account]));
    await expect((await runStart()).json()).resolves.toEqual({ url: FACEBOOK, already_connected: false });
    expect(bindings.get(10)?.zernio_account_id).toBe("loginA");
  });

  it("opens a new login on request, though one works", async () => {
    await expect((await runStart({ workspace_id: 10, reconnect: true })).json()).resolves.toEqual({ url: FACEBOOK, already_connected: false });
    // Zernio refuses `force` together with the Business Login.
    expect(loginCall()?.body).not.toHaveProperty("force");
  });

  it("won't send the browser anywhere but Facebook or Zernio", async () => {
    useZernio((c) => (c.path === "/v2/connections" ? { status: 201, body: { authUrl: "https://facebook.com.evil.example/login" } } : undefined));
    const response = await runStart({ workspace_id: 10, reconnect: true });
    expect(response.status).toBe(502);
    expect(await reason(response)).toBe("zernio_failed");
  });

  it("needs a usable APP_URL", async () => {
    vi.stubEnv("APP_URL", "http://not-local.example");
    const response = await runStart();
    expect(response.status).toBe(503);
    expect(await reason(response)).toBe("app_url_missing");
  });

  it.each([
    [402, "payment_required", 503, "zernio_unavailable"],
    [401, "invalid_credentials", 503, "zernio_unavailable"],
    [429, "rate_limited", 429, "zernio_throttled"],
  ])("answers Zernio's %i with fixed text", async (status, code, expected, word) => {
    useZernio((c) =>
      c.path === "/v2/connections" ? { status, body: { error: { code, message: `leak ${KEY}` } }, headers: { "retry-after": "90" } } : undefined,
    );
    const response = await runStart({ workspace_id: 10, reconnect: true });
    expect(response.status).toBe(expected);
    const text = await response.text();
    expect(text).toContain(word);
    expect(text).not.toContain(KEY);
    if (expected === 429) expect(response.headers.get("retry-after")).toBe("90");
  });
});

describe("GET /api/meta/zernio/callback", () => {
  /** The Business Login's answer. */
  const connected = { connected: "metaads", connectionId: "connection1", profileId: "profileA", accountId: "loginA", connect_token: "ct-secret" };
  const picker = "/settings?tab=integrations&zernio=pick&workspace=10";
  const forget = () => Object.assign(bindings.get(10) ?? {}, { zernio_account_id: null });
  beforeEach(forget);

  it("saves the profile's login and opens the picker, passing nothing of Zernio's on", async () => {
    await expect(runCallback({ query: connected })).resolves.toBe(picker);
    expect(bindings.get(10)?.zernio_account_id).toBe("loginA");
    expect(logged() + JSON.stringify(state.admin?.calls) + JSON.stringify(zernio.calls)).not.toContain("ct-secret");
    expectOnlyOwnIds();
  });

  it("takes the ads login, not the `facebook` account above it that the classic login names", async () => {
    useZernio(listing([{ _id: "page", platform: "facebook", enabled: false }, { _id: "ads", platform: "metaads", parentAccountId: "page" }]));
    await expect(runCallback({ query: { connected: "facebook", profileId: "profileA", accountId: "page", username: "Jane" } })).resolves.toBe(picker);
    expect(bindings.get(10)?.zernio_account_id).toBe("ads");
  });

  it("never saves another customer's login named in the URL", async () => {
    const foreign = { ...connected, accountId: "loginB", adsAccountId: "loginB", profileId: "profileB" };
    await expect(runCallback({ query: foreign })).resolves.toBe(picker);
    expect(bindings.get(10)?.zernio_account_id).toBe("loginA");
    expectOnlyOwnIds();

    forget();
    useZernio(listing([{ _id: "loginB", platform: "metaads", profileId: "profileB" }]));
    await expect(runCallback({ query: foreign })).resolves.toBe(errorPath("connect_failed"));
    expect(bindings.get(10)?.zernio_account_id).toBeNull();
    expect(logged()).toContain("no_working_login");
  });

  const several = [
    { _id: "ads1", platform: "metaads", parentAccountId: "page1" },
    { _id: "ads2", platform: "metaads", parentAccountId: "page2" },
    { _id: "ads3", platform: "metaads", parentAccountId: "shared" },
    { _id: "ads4", platform: "metaads", parentAccountId: "shared" },
    { _id: "loginB", platform: "metaads", profileId: "profileB" },
  ];
  it.each([
    ["the ads login's id", { accountId: "ads2" }, "ads2"],
    ["the account above it", { accountId: "page2" }, "ads2"],
    ["adsAccountId first", { accountId: "page1", adsAccountId: "ads2" }, "ads2"],
    ["accountId when adsAccountId is unknown", { accountId: "page1", adsAccountId: "gone" }, "ads1"],
    ["nothing", {}, null],
    ["an account above two of them", { accountId: "shared" }, null],
    ["another customer's login", { accountId: "loginB" }, null],
  ])("with several logins, the URL names %s", async (_name, query, saved) => {
    useZernio(listing(several));
    await expect(runCallback({ query })).resolves.toBe(saved === null ? errorPath("connect_failed") : picker);
    expect(bindings.get(10)?.zernio_account_id).toBe(saved);
    if (saved === null) expect(logged()).toContain("login_not_matched");
    for (const { _id } of several) expect(logged()).not.toContain(_id);
  });

  it.each([
    ["no cookie", null, {}],
    ["another state", started(), { vayu_state: "x".repeat(43) }],
    ["another person's login", started({ userId: "user-2" }), {}],
    ["another workspace's profile", started({ zernioProfileId: "profileB" }), {}],
    ["a broken cookie", { state: STATE }, {}],
  ])("is refused with %s", async (_name, cookie, query) => {
    await expect(runCallback({ cookie, query: { ...connected, ...query } })).resolves.toBe(errorPath("state_invalid"));
    expect(bindings.get(10)?.zernio_account_id).toBeNull();
    expect(zernio.calls).toEqual([]);
  });

  it("checks the session, role, billing and key again", async () => {
    userId = null;
    await expect(runCallback({ query: connected })).resolves.toBe(`/login?next=${encodeURIComponent("/settings?tab=integrations")}`);
    userId = "user-1";
    for (const demoted of ["editor", null]) {
      role = demoted;
      await expect(runCallback({ query: connected })).resolves.toBe(errorPath("forbidden"));
    }
    role = "owner";
    // A cookie edited to name a workspace the person isn't in.
    await expect(runCallback({ query: connected, cookie: started({ workspaceId: 20, zernioProfileId: "profileB" }) })).resolves.toBe(errorPath("forbidden"));
    billing = "paused";
    await expect(runCallback({ query: connected })).resolves.toBe(errorPath("billing_required"));
    billing = "full";
    vi.stubEnv("ZERNIO_API_KEY", "");
    await expect(runCallback({ query: connected })).resolves.toBe(errorPath("unavailable"));
    expect(zernio.calls).toEqual([]);
  });

  it.each([
    ["no_facebook_pages", {}, "no_facebook_pages"],
    ["access_denied", {}, "cancelled"],
    ["connection_failed", { error_reason: "user_denied" }, "cancelled"],
    // As documented for the classic login: Zernio's word, then Meta's own.
    ["oauth_denied", { platform_error: "access_denied", platform_error_reason: "user_denied", is_user_fixable: "true" }, "cancelled"],
    ["oauth_denied", {}, "cancelled"],
    ["connection_failed", { platform_error: "access_denied" }, "cancelled"],
    ["connection_failed", { platform_error_reason: "user_denied" }, "cancelled"],
    ["connection_failed", { platform_error: "server_error" }, "connect_failed"],
    // The Business Login's words; its cause is often only in `error_reason`.
    ["meta_ads_authorization_denied", { platform_error: "access_denied" }, "cancelled"],
    ["meta_ads_authorization_denied", {}, "cancelled"],
    ["invalid_field_value", { error_reason: "ad_accounts_not_granted" }, "no_ad_accounts"],
    ["invalid_field_value", { error_reason: "reconnect_mismatch" }, "reconnect_mismatch"],
    ["invalid_field_value", { error_reason: "something_else" }, "connect_failed"],
    ["facebook_invalid_state", {}, "state_invalid"],
    ["reconnect_required", {}, "reconnect_required"],
    ["invalid_state", {}, "state_invalid"],
    ["payment_required", {}, "unavailable"],
    ["ads_addon_required", {}, "unavailable"],
    ["<script>alert(1)</script>", {}, "connect_failed"],
  ])("turns the error %s into one safe word", async (error, extra, word) => {
    await expect(runCallback({ query: { error, error_message: "Jane's page", ...extra } })).resolves.toBe(errorPath(word));
    expect(zernio.calls).toEqual([]);
  });

  it.each([
    ["Zernio's own word", { error: "connection_failed" }, "connection_failed"],
    ["the cause before the general word", { error: "invalid_field_value", error_reason: "page_not_granted" }, "page_not_granted"],
    ["one word for anything unknown", { error: "Jane-loginA", error_reason: "ct-secret" }, "refused_other"],
  ])("logs %s when it can't say more to the person", async (_name, query, word) => {
    await expect(runCallback({ query: { error_message: "Jane's page", ...query } })).resolves.toBe(errorPath("connect_failed"));
    expect(vi.mocked(console.warn).mock.calls).toHaveLength(1);
    expect(logged()).toContain(word);
    for (const secret of ["Jane", "loginA", "ct-secret", "profileA", STATE]) expect(logged()).not.toContain(secret);
  });

  it("ends cleanly when Zernio can't be asked, and logs the step", async () => {
    useZernio((c) => (c.path === "/accounts" ? { status: 402, body: { code: "free_tier_exceeded" } } : undefined));
    await expect(runCallback({ query: connected })).resolves.toBe(errorPath("unavailable"));
    expect(logged()).not.toContain("login_list_failed");
    useZernio((c) => (c.path === "/accounts" ? { status: 400, body: {} } : undefined));
    await expect(runCallback({ query: connected })).resolves.toBe(errorPath("connect_failed"));
    expect(logged()).toContain("login_list_failed");
  });
});

describe("GET /api/meta/zernio/accounts", () => {
  it("lists what the workspace's own login reads, with this workspace's connections", async () => {
    const response = await runAccounts();
    await expect(response.json()).resolves.toEqual({
      connected: true,
      accounts: [
        {
          id: "act_111", name: "Shop", currency: "USD", account_status: 1, selectable: true,
          already_connected: true, connection: { id: 1, provider: "zernio" },
        },
      ],
    });
    expect(zernio.calls.map((c) => c.query.accountId)).toEqual(["loginA"]);
  });

  it("shows a pasted-token account as not yet using Connect Meta", async () => {
    connections = [{ id: 1, workspace_id: 10, ad_account_id: "act_111", provider: "meta_token" }];
    expect(await (await runAccounts()).json()).toMatchObject({ accounts: [{ already_connected: false, connection: { id: 1, provider: "meta_token" } }] });
  });

  it("answers connected: false before anyone signed in", async () => {
    bindings.delete(10);
    await expect((await runAccounts()).json()).resolves.toEqual({ connected: false, accounts: [] });
    expect(zernio.calls).toEqual([]);
  });

  it("asks to sign in again when the login expired, and needs a workspace", async () => {
    useZernio(() => ({ status: 401, body: { code: "account_disconnected" } }));
    const response = await runAccounts();
    expect(response.status).toBe(409);
    expect(await reason(response)).toBe("zernio_reconnect_required");
    expect((await runAccounts("")).status).toBe(400);
  });
});

describe("POST /api/meta/zernio/connect", () => {
  const connectedRow = (created: boolean) => (call: FakeCall) =>
    call.table === "connect_zernio_ad_account" ? ok([{ connection_id: 1, created }]) : undefined;

  it("connects an ad account the login reads, with ids from the database only", async () => {
    rpc = connectedRow(true);
    const response = await runConnect();
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ connection: { id: 1, provider: "zernio", mode: "api", has_token: false } });
    expect(state.admin?.calls.find((c) => c.op === "rpc")?.payload).toEqual({
      p_workspace_id: 10,
      p_zernio_account_id: "loginA",
      p_ad_account_id: "act_111",
      p_display_name: "Shop",
      p_currency: "USD",
      p_timezone_name: "UTC",
    });
    expectOnlyOwnIds();
    rpc = connectedRow(false);
    expect((await runConnect()).status).toBe(200);
  });

  it("refuses an ad account only another customer's login reads", async () => {
    const response = await runConnect({ workspace_id: 10, ad_account_id: "act_222" });
    expect(response.status).toBe(422);
    expect(await reason(response)).toBe("ad_account_unavailable");
    expect(state.admin?.calls.some((c) => c.op === "rpc")).toBe(false);
    expectOnlyOwnIds();
  });

  it("refuses an account that can't be selected, a malformed id, and a workspace without a login", async () => {
    useZernio((c) => (c.path === "/ads/accounts" ? { body: { accounts: [{ id: "act_111", selectable: false }] } } : undefined));
    expect((await runConnect()).status).toBe(422);
    expect((await runConnect({ workspace_id: 10, ad_account_id: "111" })).status).toBe(400);
    Object.assign(bindings.get(10) ?? {}, { zernio_account_id: null });
    const response = await runConnect();
    expect(response.status).toBe(409);
    expect(await reason(response)).toBe("zernio_not_connected");
  });

  it("tells the database nothing about a currency Zernio doesn't know, so it can refuse", async () => {
    rpc = () => ({ data: null, error: { message: "internal detail", code: "23514", hint: "currency_mismatch" } });
    useZernio((c) => (c.path === "/ads/accounts" ? { body: { accounts: [{ id: "act_111", currency: null, selectable: true }] } } : undefined));
    const response = await runConnect();
    expect(response.status).toBe(409);
    expect(await reason(response)).toBe("currency_mismatch");
    expect(state.admin?.calls.find((c) => c.op === "rpc")?.payload).not.toHaveProperty("p_currency");
  });

  it.each([
    ["zernio_not_connected", 409, "zernio_not_connected"],
    ["sync_running", 409, "sync_running"],
    ["currency_mismatch", 409, "currency_mismatch"],
    ["anything_else", 500, undefined],
  ])("answers the database's %s without its text", async (hint, status, word) => {
    rpc = () => ({ data: null, error: { message: "internal detail", code: "XX000", hint } });
    const response = await runConnect();
    expect(response.status).toBe(status);
    const body: unknown = await response.json();
    expect(field(field(body, "error"), "reason")).toBe(word);
    expect(JSON.stringify(body)).not.toContain("internal detail");
  });
});

describe("a login that still has to be removed", () => {
  const waiting = () => Object.assign(bindings.get(10) ?? {}, { zernio_account_id: null, removing_account_id: "loginA" });
  const pending = async () => field(await (await runList()).json(), "zernio_pending_removal");

  it("shows in the connections list, without its id, until a retry worked", async () => {
    expect(await pending()).toBe(false);
    waiting();
    const listed = await runList();
    const text = await listed.text();
    expect(JSON.parse(text)).toMatchObject({ zernio_pending_removal: true });
    expect(text).not.toContain("loginA");

    useZernio(() => ({ status: 500, body: {} }));
    const failed = await runRemoveAccess();
    expect(failed.status).toBe(200);
    expect(await failed.json()).toEqual({ zernio_access_removed: false });
    expect(await pending()).toBe(true);

    vi.stubEnv("ZERNIO_API_KEY", "");
    expect(await (await runRemoveAccess()).json()).toEqual({ zernio_access_removed: false });
    vi.stubEnv("ZERNIO_API_KEY", KEY);

    useZernio();
    expect(await (await runRemoveAccess()).json()).toEqual({ zernio_access_removed: true });
    expect(zernio.calls.map((c) => [c.method, c.path])).toEqual([["DELETE", "/accounts/loginA"]]);
    expect(await pending()).toBe(false);
    expectOnlyOwnIds();
  });

  it("is a no-op with nothing waiting, and never removes a login in use", async () => {
    expect(await (await runRemoveAccess()).json()).toEqual({ zernio_access_removed: true });
    // A new sign-in brought the same login back while its removal was waiting.
    Object.assign(bindings.get(10) ?? {}, { zernio_account_id: "loginA", removing_account_id: "loginA" });
    expect(await pending()).toBe(false);
    expect(await (await runRemoveAccess()).json()).toEqual({ zernio_access_removed: true });
    expect(zernio.calls).toEqual([]);
    expect(bindings.get(10)?.zernio_account_id).toBe("loginA");
  });

  it("keeps a newer removal that started while this one ran", async () => {
    waiting();
    useZernio((c) => {
      if (c.method === "DELETE") Object.assign(bindings.get(10) ?? {}, { removing_account_id: "loginNew" });
      return undefined;
    });
    await runRemoveAccess();
    expect(bindings.get(10)?.removing_account_id).toBe("loginNew");
  });

  it("can be retried by managers only, for their own workspace, also while paused", async () => {
    waiting();
    billing = "paused";
    userId = null;
    expect((await runRemoveAccess()).status).toBe(401);
    userId = "user-1";
    role = "editor";
    expect((await runRemoveAccess()).status).toBe(403);
    expect((await runList()).status).toBe(403);
    role = null;
    expect((await runRemoveAccess()).status).toBe(404);
    role = "admin";
    expect((await runRemoveAccess({ workspace_id: 20 })).status).toBe(404);
    expect((await runList(20)).status).toBe(404);
    expect((await runRemoveAccess({ workspace_id: 10, account_id: "loginB" })).status).toBe(400);
    expect(state.admin?.calls).toEqual([]);
    expect(zernio.calls).toEqual([]);
    expect(await (await runRemoveAccess()).json()).toEqual({ zernio_access_removed: true });
    expectOnlyOwnIds();
  });
});

describe("a pasted token over a Connect Meta account", () => {
  /** set_meta_token: with the workspace's last Connect Meta account, the login is let go. */
  const replacing = (last: boolean) => () => {
    Object.assign(connections[0] ?? {}, { provider: "meta_token" });
    if (last) Object.assign(bindings.get(10) ?? {}, { zernio_account_id: null, removing_account_id: "loginA" });
    return ok(null);
  };

  it("removes the login the last one used", async () => {
    token = replacing(true);
    const response = await runSaveToken();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ zernio_access_removed: true, connection: { provider: "meta_token" } });
    expect(zernio.calls.map((c) => [c.method, c.path])).toEqual([["DELETE", "/accounts/loginA"]]);
    expect(bindings.get(10)?.removing_account_id).toBeNull();
    expectOnlyOwnIds();
  });

  it("keeps the token and leaves the removal waiting when Zernio fails", async () => {
    token = replacing(true);
    useZernio(() => ({ status: 500, body: {} }));
    const response = await runSaveToken();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ zernio_access_removed: false, connection: { provider: "meta_token" } });
    expect(await (await runList()).json()).toMatchObject({ zernio_pending_removal: true });
  });

  it("removes nothing while another account uses the login, or when no token was sent or saved", async () => {
    expect(await (await runSaveToken({ access_token: undefined, display_name: "Shop" })).json()).toMatchObject({ zernio_access_removed: null });
    token = () => ({ data: null, error: { message: "internal detail", code: "XX000" } });
    expect((await runSaveToken()).status).toBe(500);
    token = replacing(false);
    expect(await (await runSaveToken()).json()).toMatchObject({ zernio_access_removed: null });
    expect(zernio.calls).toEqual([]);
  });
});

describe("POST /api/meta/connections/:id/disconnect", () => {
  /** The RPC lets go of the account and, with the last one, of the login. */
  const lettingGo = (removing: string | null) => (call: FakeCall) => {
    if (call.table !== "disconnect_meta_connection") return undefined;
    Object.assign(connections[0] ?? {}, { provider: "csv_only" });
    Object.assign(bindings.get(10) ?? {}, { zernio_account_id: null, removing_account_id: removing });
    return ok([{ was_provider: "zernio", removing_account_id: removing }]);
  };

  it("turns the account into CSV-only and removes the workspace's last login", async () => {
    rpc = lettingGo("loginA");
    const response = await runDisconnect();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ zernio_access_removed: true, connection: { id: 1, provider: "csv_only", mode: "csv_only" } });
    expect(state.admin?.calls.find((c) => c.op === "rpc")?.payload).toEqual({ p_workspace_id: 10, p_connection_id: 1 });
    expect(zernio.calls.map((c) => [c.method, c.path])).toEqual([["DELETE", "/accounts/loginA"]]);
    expect(bindings.get(10)?.removing_account_id).toBeNull();
    expectOnlyOwnIds();
  });

  it("removes nothing at Zernio while the login is still used, or for a pasted token", async () => {
    rpc = lettingGo(null);
    expect(await (await runDisconnect()).json()).toMatchObject({ zernio_access_removed: null });
    expect(zernio.calls).toEqual([]);
  });

  it("still disconnects when Zernio fails or the key is gone, and a second call finishes the job", async () => {
    rpc = lettingGo("loginA");
    useZernio(() => ({ status: 500, body: {} }));
    const failed = await runDisconnect();
    expect(failed.status).toBe(200);
    expect(await failed.json()).toMatchObject({ zernio_access_removed: false, connection: { provider: "csv_only" } });
    expect(bindings.get(10)?.removing_account_id).toBe("loginA");

    vi.stubEnv("ZERNIO_API_KEY", "");
    expect(await (await runDisconnect()).json()).toMatchObject({ zernio_access_removed: false });

    vi.stubEnv("ZERNIO_API_KEY", KEY);
    // Already gone counts as removed.
    useZernio((c) => (c.method === "DELETE" ? { status: 404, body: {} } : undefined));
    expect(await (await runDisconnect()).json()).toMatchObject({ zernio_access_removed: true });
    expect(bindings.get(10)?.removing_account_id).toBeNull();
  });

  it("works while the workspace is paused, since it only takes access away", async () => {
    billing = "paused";
    rpc = lettingGo(null);
    expect((await runDisconnect()).status).toBe(200);
  });

  it("is hidden from editors, outsiders and other workspaces", async () => {
    userId = null;
    expect((await runDisconnect()).status).toBe(401);
    userId = "user-1";
    expect((await runDisconnect("2")).status).toBe(404);
    expect((await runDisconnect("1", { workspace_id: 20 })).status).toBe(404);
    expect((await runDisconnect("abc")).status).toBe(404);
    role = "editor";
    expect((await runDisconnect()).status).toBe(404);
    expect(state.admin?.calls).toEqual([]);
  });

  it("waits for a running sync and hides database text", async () => {
    rpc = () => ({ data: null, error: { message: "internal detail", code: "55006", hint: "sync_running" } });
    const busy = await runDisconnect();
    expect(busy.status).toBe(409);
    expect(await reason(busy)).toBe("sync_running");
    rpc = () => ({ data: null, error: { message: "internal detail", code: "XX000" } });
    const broken = await runDisconnect();
    expect(broken.status).toBe(500);
    expect(await broken.text()).not.toContain("internal detail");
  });
});
