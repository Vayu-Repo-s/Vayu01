import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, fail, ok, type FakeClient, type FakeResult, type Responder } from "@/test/fake-supabase";
import { POST as createWorkspace } from "../workspaces/route";
import { GET as getBilling } from "../workspaces/[workspaceId]/billing/route";
import { POST as checkout } from "../workspaces/[workspaceId]/billing/checkout/route";
import { POST as portal } from "../workspaces/[workspaceId]/billing/portal/route";
import { POST as webhook } from "./webhooks/dodo/route";

const clients = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => clients.user?.client }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => clients.admin?.client }));

/** What after() was given: work for once the answer is sent. */
const later = vi.hoisted((): { tasks: (() => Promise<void>)[] } => ({ tasks: [] }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => later.tasks.push(task),
}));

const report = vi.hoisted(() => vi.fn());
vi.mock("@/lib/monitoring/posthog-server", () => ({ reportServerError: report }));

// Only the two calls that reach Dodo are replaced. Webhook verification is the real SDK.
const dodo = vi.hoisted(() => ({ options: vi.fn(), checkout: vi.fn(), portal: vi.fn() }));
vi.mock("dodopayments", async (importOriginal) => {
  const { default: Real } = await importOriginal<typeof import("dodopayments")>();
  return {
    default: class {
      webhooks: InstanceType<typeof Real>["webhooks"];
      checkoutSessions = { create: dodo.checkout };
      customers = { customerPortal: { create: dodo.portal } };
      constructor(options: ConstructorParameters<typeof Real>[0]) {
        dodo.options(options);
        this.webhooks = new Real(options).webhooks;
      }
    },
  };
});

const NONCE = "n".repeat(43);
/** The row as the server reads it; the user's own client never may. */
let billingRow: FakeResult = ok(null);
const KEY = Buffer.from("test-secret-test-secret");
const SECRET = `whsec_${KEY.toString("base64")}`;

beforeEach(() => {
  vi.clearAllMocks();
  later.tasks = [];
  vi.stubEnv("BILLING_ENABLED", "true");
  vi.stubEnv("DODO_PAYMENTS_API_KEY", "key");
  vi.stubEnv("DODO_PAYMENTS_PRODUCT_ID", "pdt_flat");
  vi.stubEnv("DODO_PAYMENTS_WEBHOOK_SECRET", SECRET);
  vi.stubEnv("DODO_PAYMENTS_ENVIRONMENT", "");
  vi.stubEnv("APP_URL", "https://app.example.com");
  dodo.checkout.mockResolvedValue({ session_id: "s", checkout_url: "https://checkout.example.com/s" });
  billingRow = ok(null);
  useAdmin(ok(NONCE));
  dodo.portal.mockResolvedValue({ link: "https://portal.example.com/p" });
});
afterEach(() => vi.unstubAllEnvs());

const context = { params: Promise.resolve({ workspaceId: "7" }) };
const post = (body?: unknown) =>
  new NextRequest("https://app.example.com/api/x", {
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
const reasonOf = async (response: Response) => {
  const body = await response.json();
  return [response.status, body.error?.reason ?? body.error?.code];
};

const MANAGER = {
  access: "full",
  has_cloud: true,
  can_manage: true,
  billed: true,
  status: "trialing",
  trial_ends_at: "2026-12-27T00:00:00+00:00",
  current_period_end: null,
  cancel_at_period_end: false,
  has_portal: false,
  billed_in_other_workspace: false,
  trial_source: "promo",
};
const EDITOR = Object.fromEntries(Object.keys(MANAGER).map((key) => [key, key === "access" ? "full" : null]));

function signIn({
  role = "owner",
  billing = MANAGER,
  customerId = null,
  payerId = null,
  email = "payer@example.com",
}: { role?: string | null; billing?: unknown; customerId?: string | null; payerId?: string | null; email?: string | null } = {}) {
  billingRow = ok({ dodo_customer_id: customerId, dodo_payer_user_id: payerId });
  const respond: Responder = (call) => {
    if (call.table === "workspace_members") return ok(role === null ? null : { role });
    if (call.table === "get_workspace_billing_v2") return ok([billing]);
    throw new Error(`unexpected ${call.table}`);
  };
  const user = createFakeSupabase({ respond });
  Object.assign(user.client, {
    auth: {
      getClaims: async () => ({ data: { claims: { sub: "user-1" } }, error: null }),
      getUser: async () => ({ data: { user: { id: "user-1", email: email ?? undefined } }, error: null }),
    },
  });
  clients.user = user;
  return user;
}

function useAdmin(result: FakeResult) {
  const admin = createFakeSupabase({ respond: (call) => (call.table === "workspace_billing" ? billingRow : result) });
  clients.admin = admin;
  return admin;
}

describe("GET billing", () => {
  const get = () => getBilling(new Request("https://app.example.com/api/x"), context);

  it("says full access while billing is off, without asking for a plan", async () => {
    vi.stubEnv("BILLING_ENABLED", "");
    const user = signIn();
    expect(await (await get()).json()).toEqual({ enabled: false, access: "full" });
    expect(user.calls.map((call) => call.table)).not.toContain("get_workspace_billing_v2");
  });

  it("gives a manager the plan", async () => {
    signIn();
    const response = await get();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      enabled: true,
      access: "full",
      has_cloud: true,
      status: "trialing",
      trial_ends_at: MANAGER.trial_ends_at,
      current_period_end: null,
      cancel_at_period_end: false,
      can_manage: true,
      can_subscribe: true,
      has_portal: false,
      billed_in_other_workspace: false,
      trial_source: "promo",
    });
  });

  it("works with a database that doesn't have trial_source yet", async () => {
    const without = (row: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => key !== "trial_source"));
    signIn({ billing: without(MANAGER) });
    expect(await (await get()).json()).toMatchObject({ status: "trialing", trial_source: null });
    signIn({ role: "editor", billing: without(EDITOR) });
    expect(await (await get()).json()).toEqual({ enabled: true, access: "full" });
  });

  it.each([
    ["owner", true],
    ["admin", false],
  ])("tells an %s with a paid plan has_portal and can_subscribe: %s", async (role, expected) => {
    signIn({ role, billing: { ...MANAGER, status: "active", has_portal: true } });
    expect(await (await get()).json()).toMatchObject({ status: "active", can_manage: true, can_subscribe: expected, has_portal: expected });
  });

  it("gives an editor the access and nothing else", async () => {
    signIn({ role: "editor", billing: EDITOR });
    expect(await (await get()).json()).toEqual({ enabled: true, access: "full" });
  });

  it.each([{ has_cloud: false }, { trial_ends_at: MANAGER.trial_ends_at }, { trial_source: "promo" }])(
    "answers 500, not a leak, when an editor's row carries %j",
    async (leak) => {
      signIn({ role: "editor", billing: { ...EDITOR, ...leak } });
      const response = await get();
      expect(response.status).toBe(500);
      expect(await response.text()).not.toMatch(/2026|promo/);
    },
  );

  it("is 404 for an outsider", async () => {
    signIn({ role: null });
    expect((await get()).status).toBe(404);
  });
});

describe("POST checkout", () => {
  it("opens a test-mode checkout for one flat plan, tied to the workspace by a nonce", async () => {
    signIn();
    const admin = useAdmin(ok(NONCE));
    const response = await checkout(post({}), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ checkout_url: "https://checkout.example.com/s" });
    expect(dodo.options).toHaveBeenCalledWith(expect.objectContaining({ environment: "test_mode", bearerToken: "key" }));
    expect(dodo.checkout).toHaveBeenCalledWith({
      product_cart: [{ product_id: "pdt_flat", quantity: 1 }],
      customer: { email: "payer@example.com" },
      metadata: { workspace_id: "7", checkout_nonce: NONCE },
      return_url: "https://app.example.com/settings?billing=returned",
    });
    expect(admin.calls.map(({ table, op, filters, payload }) => ({ table, op, filters, payload }))).toEqual([
      { table: "workspace_billing", op: "select", filters: [{ method: "eq", args: ["workspace_id", 7] }], payload: null },
      { table: "create_billing_checkout_nonce", op: "rpc", filters: [], payload: { p_workspace_id: 7, p_user_id: "user-1" } },
    ]);
  });

  it("opens no checkout when the customer can't be read", async () => {
    signIn();
    billingRow = fail("db down");
    const response = await checkout(post(), context);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("db down");
    expect(dodo.checkout).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(expect.anything(), { code: "billing_checkout_failed" });
  });

  it.each([
    ["the caller's own customer", "user-1", { customer_id: "cus_1" }],
    ["a new customer when somebody else paid before", "user-2", { email: "payer@example.com" }],
    ["a new customer when the payer is unknown", null, { email: "payer@example.com" }],
  ])("after an ended plan uses %s", async (_label, payerId, customer) => {
    signIn({ billing: { ...MANAGER, has_cloud: false, status: "expired", trial_source: null, trial_ends_at: null }, customerId: "cus_1", payerId });
    expect((await checkout(post(), context)).status).toBe(200);
    expect(dodo.checkout).toHaveBeenCalledWith(expect.objectContaining({ customer }));
  });

  it.each([fail("db down"), ok(null), ok("short")])("opens no checkout without a nonce", async (result) => {
    signIn();
    useAdmin(result);
    const response = await checkout(post(), context);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("db down");
    expect(dodo.checkout).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(expect.anything(), { code: "billing_checkout_failed" });
  });

  it.each([
    ["never billed", { ...MANAGER, billed: false, status: null, trial_ends_at: null }, "billing_not_required"],
    ["active", { ...MANAGER, status: "active" }, "already_subscribed"],
    ["past due", { ...MANAGER, status: "past_due", has_cloud: false }, "already_subscribed"],
  ])("refuses when %s", async (_label, billing, reason) => {
    signIn({ billing });
    expect(await reasonOf(await checkout(post(), context))).toEqual([409, reason]);
    expect(dodo.checkout).not.toHaveBeenCalled();
  });

  it("refuses an admin, an editor, unknown fields, and a cross-site request", async () => {
    const admin = useAdmin(ok(NONCE));
    for (const role of ["admin", "editor"]) {
      signIn({ role });
      expect((await checkout(post(), context)).status).toBe(403);
    }
    signIn();
    expect((await checkout(post({ product_id: "pdt_cheap" }), context)).status).toBe(400);
    const cross = new NextRequest("https://app.example.com/api/x", { method: "POST", headers: { "sec-fetch-site": "cross-site" } });
    expect((await checkout(cross, context)).status).toBe(403);
    expect(dodo.checkout).not.toHaveBeenCalled();
    expect(admin.calls).toEqual([]);
  });

  it("reports a provider failure without passing on its text", async () => {
    signIn();
    dodo.checkout.mockRejectedValue(new Error("customer payer@example.com is blocked"));
    const response = await checkout(post(), context);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("payer");
    expect(report).toHaveBeenCalledWith(expect.any(Error), { code: "billing_provider_failed" });
  });

  it.each([null, "", "http://checkout.example.com/s", "javascript:alert(1)"])("never returns %j as a page", async (url) => {
    signIn();
    dodo.checkout.mockResolvedValue({ checkout_url: url });
    expect((await checkout(post(), context)).status).toBe(502);
  });
});

describe("POST portal", () => {
  const PAID = { ...MANAGER, status: "active", has_portal: true };
  const payer = { billing: PAID, customerId: "cus_1", payerId: "user-1" };

  it("opens the portal of this workspace's own customer for its payer", async () => {
    const user = signIn(payer);
    const admin = useAdmin(ok(null));
    const response = await portal(post(), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ portal_url: "https://portal.example.com/p" });
    expect(dodo.portal).toHaveBeenCalledWith("cus_1", { return_url: "https://app.example.com/settings" });
    expect(user.calls.find((call) => call.table === "get_workspace_billing_v2")?.payload).toEqual({ p_workspace_id: 7 });
    expect(admin.calls.map(({ table, op, filters }) => ({ table, op, filters }))).toEqual([
      { table: "workspace_billing", op: "select", filters: [{ method: "eq", args: ["workspace_id", 7] }] },
    ]);
  });

  it("opens nothing when the customer can't be read", async () => {
    signIn(payer);
    billingRow = fail("db down");
    const response = await portal(post(), context);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("db down");
    expect(dodo.portal).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(expect.anything(), { code: "server_database_error" });
  });

  it.each([
    ["an owner without a customer", { billing: PAID, payerId: "user-1" }],
    ["an owner who isn't the payer", { ...payer, payerId: "user-2" }],
    ["everyone when the payer is unknown", { ...payer, payerId: null }],
    ["a caller without has_portal", { ...payer, billing: { ...PAID, has_portal: false } }],
    ["a covered workspace with an old customer", { ...payer, billing: { ...PAID, has_portal: false, billed_in_other_workspace: true } }],
  ])("refuses %s", async (_label, options) => {
    signIn(options);
    expect(await reasonOf(await portal(post(), context))).toEqual([409, "no_billing_account"]);
    expect(dodo.portal).not.toHaveBeenCalled();
  });

  it.each(["admin", "editor"])("refuses an %s, even one who paid", async (role) => {
    signIn({ ...payer, role });
    const admin = useAdmin(ok(null));
    expect((await portal(post(), context)).status).toBe(403);
    expect(admin.calls).toEqual([]);
    expect(dodo.portal).not.toHaveBeenCalled();
  });

  it("reports a provider failure without passing on its text", async () => {
    signIn(payer);
    dodo.portal.mockRejectedValue(new Error("customer cus_1 is blocked"));
    const response = await portal(post(), context);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("cus_1");
    expect(report).toHaveBeenCalledWith(expect.any(Error), { code: "billing_provider_failed" });
  });

  it.each([null, "", "http://portal.example.com/p", "javascript:alert(1)"])("never returns %j as a page", async (link) => {
    signIn(payer);
    dodo.portal.mockResolvedValue({ link });
    const response = await portal(post(), context);
    expect(response.status).toBe(502);
    expect(await response.json()).not.toHaveProperty("portal_url");
  });
});

describe.each([
  ["checkout", checkout],
  ["portal", portal],
])("%s configuration", (_name, handler) => {
  it("is 404 while billing is off and 503 while a variable is missing or wrong", async () => {
    signIn({ customerId: "cus_1" });
    vi.stubEnv("DODO_PAYMENTS_ENVIRONMENT", "production");
    expect(await reasonOf(await handler(post(), context))).toEqual([503, "billing_misconfigured"]);
    vi.stubEnv("DODO_PAYMENTS_ENVIRONMENT", "live_mode");
    vi.stubEnv("DODO_PAYMENTS_API_KEY", " ");
    expect(await reasonOf(await handler(post(), context))).toEqual([503, "billing_misconfigured"]);
    vi.stubEnv("BILLING_ENABLED", "");
    expect(await reasonOf(await handler(post(), context))).toEqual([404, "billing_disabled"]);
    expect(dodo.options).not.toHaveBeenCalled();
  });
});

const EVENT = {
  type: "subscription.active",
  business_id: "bus_1",
  timestamp: "2026-12-24T10:00:00.123456Z",
  data: {
    payload_type: "Subscription",
    subscription_id: "sub_1",
    product_id: "pdt_flat",
    status: "active",
    customer: { customer_id: "cus_1", email: "payer@example.com", name: "P" },
    metadata: { workspace_id: "7", checkout_nonce: NONCE },
    next_billing_date: "2027-01-24T10:00:00Z",
    cancel_at_next_billing_date: false,
  },
};

/** Signed here by hand, as Standard Webhooks specifies, so the SDK's check is tested against something else. */
function signed({
  payload = EVENT,
  key = KEY,
  sentAt = Math.floor(Date.now() / 1000),
  tamper = (body: string) => body,
}: { payload?: unknown; key?: Buffer; sentAt?: number; tamper?: (body: string) => string } = {}) {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", key).update(`msg_1.${sentAt}.${body}`).digest("base64");
  return new Request("https://app.example.com/api/billing/webhooks/dodo", {
    method: "POST",
    body: tamper(body),
    headers: { "webhook-id": "msg_1", "webhook-timestamp": String(sentAt), "webhook-signature": `v1,${signature}` },
  });
}

describe("POST webhooks/dodo", () => {
  it("applies a signed subscription event", async () => {
    const admin = useAdmin(ok("applied"));
    const response = await webhook(signed());
    expect(response.status).toBe(200);
    expect(admin.calls.map(({ table, payload }) => ({ table, payload }))).toEqual([
      {
        table: "apply_billing_event",
        payload: {
          p_event_id: "msg_1",
          p_event_type: "subscription.active",
          p_event_at: EVENT.timestamp,
          p_expected_product_id: "pdt_flat",
          p_subscription_id: "sub_1",
          p_customer_id: "cus_1",
          p_product_id: "pdt_flat",
          p_status: "active",
          p_cancel_at_period_end: false,
          p_workspace_id: 7,
          p_checkout_nonce: NONCE,
          p_next_billing_at: "2027-01-24T10:00:00Z",
        },
      },
    ]);
    expect(report).not.toHaveBeenCalled();
  });

  it("refuses a forged, altered, old or unsigned request before any database call", async () => {
    const admin = useAdmin(ok("applied"));
    const now = Math.floor(Date.now() / 1000);
    const requests = [
      signed({ key: Buffer.from("another-secret-another") }),
      signed({ tamper: (body) => body.replace('"workspace_id":"7"', '"workspace_id":"8"') }),
      signed({ sentAt: now - 3600 }),
      signed({ sentAt: now + 3600 }),
      new Request("https://app.example.com/x", { method: "POST", body: JSON.stringify(EVENT) }),
    ];
    for (const request of requests) expect((await webhook(request)).status).toBe(401);
    expect(admin.calls).toEqual([]);
  });

  it("acknowledges other verified events without a database call", async () => {
    const admin = useAdmin(ok("applied"));
    expect((await webhook(signed({ payload: { type: "payment.succeeded", data: {} } }))).status).toBe(200);
    expect(admin.calls).toEqual([]);
  });

  it("answers 400 and reports a verified payload it can't read", async () => {
    const admin = useAdmin(ok("applied"));
    const payload = { ...EVENT, data: { ...EVENT.data, subscription_id: undefined } };
    expect((await webhook(signed({ payload }))).status).toBe(400);
    expect(report).toHaveBeenCalledWith(expect.any(Error), { code: "billing_webhook_failed" });
    expect(admin.calls).toEqual([]);
  });

  it.each(["abc", "-1", "0", "1e3", "99999999999999999999", 7, null])("treats workspace_id %j as unknown", async (id) => {
    const admin = useAdmin(ok("unknown_workspace"));
    const payload = { ...EVENT, data: { ...EVENT.data, metadata: { workspace_id: id } } };
    expect((await webhook(signed({ payload }))).status).toBe(200);
    expect(admin.calls[0]?.payload).not.toHaveProperty("p_workspace_id");
  });

  it.each([undefined, null, 7, "", "short", `${NONCE}n`, `${"n".repeat(42)} `])("passes on no nonce for %j", async (nonce) => {
    const admin = useAdmin(ok("invalid_nonce"));
    const payload = { ...EVENT, data: { ...EVENT.data, metadata: { workspace_id: "7", checkout_nonce: nonce } } };
    expect((await webhook(signed({ payload }))).status).toBe(200);
    expect(admin.calls[0]?.payload).toMatchObject({ p_workspace_id: 7 });
    expect(admin.calls[0]?.payload).not.toHaveProperty("p_checkout_nonce");
  });

  it.each(["duplicate", "stale", "ignored"])("acknowledges %s quietly", async (outcome) => {
    useAdmin(ok(outcome));
    expect((await webhook(signed())).status).toBe(200);
    expect(report).not.toHaveBeenCalled();
  });

  it.each(["unknown_workspace", "wrong_product", "invalid_nonce", "duplicate_subscription"])("acknowledges and reports %s", async (outcome) => {
    useAdmin(ok(outcome));
    expect((await webhook(signed())).status).toBe(200);
    expect(report).toHaveBeenCalledWith(expect.any(Error), { code: "billing_subscription_unmatched" });
  });

  it("reports a checkout paid after its workspace was deleted, and cancels it after the answer", async () => {
    const admin = useAdmin(ok("abandoned"));
    expect((await webhook(signed())).status).toBe(200);
    expect(report).toHaveBeenCalledWith(expect.any(Error), { code: "billing_subscription_unmatched" });
    expect(admin.calls.map((call) => call.table)).toEqual(["apply_billing_event"]);
    expect(later.tasks).toHaveLength(1);
    await later.tasks[0]?.();
    expect(admin.calls.map((call) => call.table)).toContain("claim_pending_cleanup");
  });

  it("starts no cleanup for an ordinary event", async () => {
    useAdmin(ok("applied"));
    await webhook(signed());
    expect(later.tasks).toEqual([]);
  });

  it.each([fail("db down"), ok("something new")])("answers 500 so Dodo retries when nothing was saved", async (result) => {
    useAdmin(result);
    const response = await webhook(signed());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("db down");
    expect(report).toHaveBeenCalledWith(expect.anything(), { code: "billing_webhook_failed" });
  });

  it("checks the size and the configuration", async () => {
    const admin = useAdmin(ok("applied"));
    expect((await webhook(signed({ tamper: (body) => body + " ".repeat(300 * 1024) }))).status).toBe(413);
    vi.stubEnv("DODO_PAYMENTS_WEBHOOK_SECRET", "");
    expect((await webhook(signed())).status).toBe(503);
    vi.stubEnv("BILLING_ENABLED", "");
    expect((await webhook(signed())).status).toBe(404);
    expect(admin.calls).toEqual([]);
  });
});

describe("POST /api/workspaces with a promo code", () => {
  const YEAR = "2027-12-25T00:00:00+00:00";
  const offer = ok([{ valid: true, free_days: 365, reason: "ok" }]);
  const noOffer = (reason: string) => ok([{ valid: false, free_days: null, reason }]);
  const withCookie = (code = "summer-launch") => {
    const request = post({ name: "Brand" });
    request.cookies.set("vayu-promo-code", code);
    return request;
  };
  /** The admin client: one answer for the lookup, one for the creation. */
  const answers = ({ preview = offer, creation }: { preview?: FakeResult; creation?: FakeResult }) => {
    const admin = createFakeSupabase({
      respond: (call) => {
        if (call.table === "preview_promo_invite") return preview;
        if (call.table === "create_self_serve_workspace" && creation !== undefined) return creation;
        throw new Error(`unexpected ${call.table}`);
      },
    });
    clients.admin = admin;
    return admin;
  };
  const cleared = (response: Response) => {
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith("vayu-promo-code="));
    return cookie !== undefined && /^vayu-promo-code=;/.test(cookie) && /Max-Age=0/i.test(cookie) && /Expires=Thu, 01 Jan 1970/i.test(cookie);
  };

  beforeEach(() => {
    vi.stubEnv("SUPABASE_SECRET_KEY", "sb_secret_test");
    signIn();
  });

  it("gives the free year and forgets the code", async () => {
    const admin = answers({ creation: ok([{ workspace_id: 12, trial_ends_at: YEAR, access: "full" }]) });
    const response = await createWorkspace(withCookie());
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ workspace_id: 12, role: "owner", access: "full", trial_ends_at: YEAR });
    expect(admin.calls.at(-1)?.payload).toEqual({ p_user_id: "user-1", p_name: "Brand", p_promo_code: "summer-launch" });
    expect(cleared(response)).toBe(true);
    expect(response.headers.get("set-cookie")).toContain("vayu-workspace=12");
  });

  it.each(["invalid", "expired", "exhausted", "revoked"])("creates nothing for an %s code, and says so once", async (reason) => {
    const admin = answers({
      preview: noOffer(reason),
      creation: { data: null, error: { message: "x", hint: `promo_${reason}` } },
    });
    const response = await createWorkspace(withCookie());
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatchObject({ code: "conflict", reason: "promo_unavailable", promo_reason: reason });
    expect(cleared(response)).toBe(true);
    // Never a second try without the code: that would create an unwanted Free workspace.
    const creations = admin.calls.filter((call) => call.table === "create_self_serve_workspace");
    expect(creations.map((call) => call.payload)).toEqual(
      reason === "invalid" ? [] : [{ p_user_id: "user-1", p_name: "Brand", p_promo_code: "summer-launch" }],
    );
  });

  it("refuses an account that already had its free period", async () => {
    answers({ creation: { data: null, error: { message: "x", hint: "promo_already_claimed" } } });
    const response = await createWorkspace(withCookie());
    expect(cleared(response)).toBe(true);
    expect(await reasonOf(response)).toEqual([409, "promo_already_claimed"]);
  });

  it.each([
    ["a code no invite can have", "x", 409],
    ["a throttled visitor", "summer-launch", 429],
    ["a failed lookup", "summer-launch", 500],
  ])("creates nothing for %s", async (_case, code, status) => {
    const admin = answers({ preview: status === 429 ? noOffer("throttled") : fail("db down") });
    const response = await createWorkspace(withCookie(code));
    expect(response.status).toBe(status);
    // The code may still be good later, so only a bad one is forgotten.
    expect(cleared(response)).toBe(status === 409);
    expect(admin.calls.map((call) => call.table)).not.toContain("create_self_serve_workspace");
  });

  it("keeps the code while the email isn't confirmed", async () => {
    answers({ creation: { data: null, error: { message: "x", hint: "email_unconfirmed" } } });
    const response = await createWorkspace(withCookie());
    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("only forgets the code while billing is off", async () => {
    vi.stubEnv("BILLING_ENABLED", "");
    const admin = useAdmin(ok(13));
    const response = await createWorkspace(withCookie());
    expect(response.status).toBe(201);
    expect(cleared(response)).toBe(true);
    expect(admin.calls.map((call) => [call.table, call.payload])).toEqual([
      ["create_free_workspace", { p_user_id: "user-1", p_name: "Brand" }],
    ]);
  });
});

describe("POST /api/workspaces", () => {
  const created = ok([{ workspace_id: 12, trial_ends_at: null, access: "full" }]);
  const refused = (hint: string): FakeResult => ({ data: null, error: { message: "x", hint } });

  it("creates and selects a workspace for the signed-in user", async () => {
    signIn();
    const admin = useAdmin(created);
    const response = await createWorkspace(post({ name: "  Brand  " }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      workspace_id: 12,
      role: "owner",
      access: "full",
      trial_ends_at: null,
    });
    expect(response.headers.get("set-cookie")).toContain("vayu-workspace=12");
    expect(admin.calls[0]?.payload).toEqual({ p_user_id: "user-1", p_name: "Brand" });
  });

  it.each([
    ["email_unconfirmed", 403, "email_unconfirmed"],
    ["billing_required", 402, "workspace_limit_reached"],
    ["invalid_workspace_name", 400, "invalid_request"],
    ["other", 500, "server_error"],
  ])("maps %s to %i", async (hint, status, reason) => {
    signIn();
    useAdmin(refused(hint));
    expect(await reasonOf(await createWorkspace(post({ name: "Brand" })))).toEqual([status, reason]);
  });

  it("is free and unlimited while billing is off", async () => {
    vi.stubEnv("BILLING_ENABLED", "");
    signIn();
    const admin = useAdmin(ok(13));
    const response = await createWorkspace(post({ name: " Brand " }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ workspace_id: 13, role: "owner", access: "full", trial_ends_at: null });
    expect(response.headers.get("set-cookie")).toContain("vayu-workspace=13");
    expect(admin.calls.map((call) => [call.table, call.payload])).toEqual([
      ["create_free_workspace", { p_user_id: "user-1", p_name: "Brand" }],
    ]);
  });

  it.each([
    ["email_unconfirmed", 403, "email_unconfirmed"],
    ["invalid_workspace_name", 400, "invalid_request"],
    ["other", 500, "server_error"],
  ])("maps %s to %i while billing is off", async (hint, status, reason) => {
    vi.stubEnv("BILLING_ENABLED", "");
    signIn();
    useAdmin(refused(hint));
    expect(await reasonOf(await createWorkspace(post({ name: "Brand" })))).toEqual([status, reason]);
  });

  it.each([
    { name: "Brand", user_id: "user-2" },
    { name: "Brand", setup_key: "k" },
    { name: "   " },
    { name: "a".repeat(121) },
    { name: "Bra\u0000nd" },
    {},
  ])("400s for %j before any write", async (body) => {
    signIn();
    const admin = useAdmin(created);
    expect((await createWorkspace(post(body))).status).toBe(400);
    expect(admin.calls).toEqual([]);
  });

  it("500s on an unexpected answer from the database", async () => {
    signIn();
    useAdmin(ok("nope"));
    expect(await reasonOf(await createWorkspace(post({ name: "Brand" })))).toEqual([500, "server_error"]);
    vi.stubEnv("BILLING_ENABLED", "");
    expect(await reasonOf(await createWorkspace(post({ name: "Brand" })))).toEqual([500, "server_error"]);
  });
});
