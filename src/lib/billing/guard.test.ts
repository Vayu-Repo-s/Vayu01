import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asDb, createFakeSupabase, fail, ok, type FakeCall, type FakeClient } from "@/test/fake-supabase";
import { requireActiveBilling } from "./guard";

const clients = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => clients.user?.client }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => clients.admin?.client }));

afterEach(() => vi.unstubAllEnvs());

const managerRow = (hasCloud: boolean) => ({
  access: "full",
  has_cloud: hasCloud,
  can_manage: true,
  billed: true,
  status: hasCloud ? "active" : "expired",
  trial_ends_at: null,
  current_period_end: null,
  cancel_at_period_end: false,
  has_portal: false,
  billed_in_other_workspace: false,
  trial_source: null,
});
const editorRow = () => ({
  access: "full",
  has_cloud: null,
  can_manage: null,
  billed: null,
  status: null,
  trial_ends_at: null,
  current_period_end: null,
  cancel_at_period_end: null,
  has_portal: null,
  billed_in_other_workspace: null,
  trial_source: null,
});

describe("requireActiveBilling", () => {
  const run = async (result: ReturnType<typeof ok>) => {
    const fake = createFakeSupabase({ respond: () => result });
    return { fake, response: await requireActiveBilling({ supabase: asDb(fake), workspaceId: 7 }) };
  };

  it.each([undefined, "", "false", "TRUE", "1"])("asks nothing while BILLING_ENABLED is %j", async (value) => {
    vi.stubEnv("BILLING_ENABLED", value);
    const { fake, response } = await run(ok([managerRow(false)]));
    expect(response).toBeNull();
    expect(fake.calls).toEqual([]);
  });

  it("lets a live workspace through", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    expect((await run(ok([managerRow(true)]))).response).toBeNull();
  });

  it("requires Cloud and refuses editor access without disclosing the plan", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    expect((await run(ok([managerRow(false)]))).response?.status).toBe(402);
    expect((await run(ok([editorRow()]))).response?.status).toBe(403);
  });

  it("fails closed when the state can't be read", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    expect((await run(fail("boom"))).response?.status).toBe(500);
    expect((await run(ok([]))).response?.status).toBe(500);
    // An editor row that carries plan details is a leak, not a state.
    expect((await run(ok([{ ...editorRow(), status: "active" }]))).response?.status).toBe(500);
    const missing = { data: null, error: { message: "x", code: "P0002" } };
    expect((await run(missing)).response?.status).toBe(404);
  });
});

const cloud = new Set([
  "POST api/meta/zernio/start",
  "GET api/meta/zernio/accounts",
  "POST api/meta/zernio/connect",
  "POST api/meta/connections/test",
  "POST api/meta/sync",
  "POST api/workspaces/[workspaceId]/classify-ad-sets",
]);

/** The smallest body each Meta route accepts: they learn the workspace from it. */
function requestBody(file: string): BodyInit {
  if (file === "api/meta/zernio/start/route.ts") return JSON.stringify({ workspace_id: 1 });
  if (file === "api/meta/zernio/connect/route.ts") return JSON.stringify({ workspace_id: 1, ad_account_id: "act_1" });
  return JSON.stringify({ connection_id: 1 });
}

/** Guard coverage includes account discovery, even though it only reads. */
describe("Free and Cloud route split", async () => {
  const root = path.join(process.cwd(), "src/app");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => path.basename(file) === "route.ts");
  const handlers = (
    await Promise.all(
      files.map(async (file) => {
        const routeModule: Record<string, unknown> = await import(path.join(root, file));
        return ["GET", "POST", "PUT", "PATCH", "DELETE"].flatMap((method) => {
          const handler = routeModule[method];
          return typeof handler === "function" ? [{ key: `${method} ${path.dirname(file)}`, method, file, handler }] : [];
        });
      }),
    )
  ).flat();

  it("covers every Cloud endpoint", () => {
    const keys = new Set(handlers.map(({ key }) => key));
    expect([...cloud].filter((key) => !keys.has(key))).toEqual([]);
  });

  // The OAuth callback rechecks Cloud before accepting a provider redirect.
  // Workspace creation enforces the ownership limit inside its database RPC.
  it.each(files.filter((file) => !file.includes("zernio/callback") &&
    !handlers.some((h) => h.file === file && cloud.has(h.key))))("%s has no Cloud gate", (file) => {
    expect(readFileSync(path.join(root, file), "utf8")).not.toMatch(/billing\/guard|requireActiveBilling|requireWritable/);
  });

  it("allows CSV creation on Free without reading a plan", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    const user = createFakeSupabase({
      respond: (call) => {
        if (call.table === "workspace_members") return ok({ role: "owner" });
        if (call.table === "meta_connections") {
          if (call.columns === "id, provider") return ok(null);
          return ok({ id: 1, provider: "csv_only" });
        }
        return fail("Unexpected lookup");
      },
    });
    clients.user = user;
    const { POST } = await import("@/app/api/meta/connections/route");
    const response = await POST(new NextRequest("https://app.example.com/api/meta/connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspace_id: 1, mode: "csv_only", ad_account_id: "act_123" }),
    }));
    expect(response.status).toBe(201);
    expect(user.calls.map((call) => call.table)).not.toContain("get_workspace_billing_v2");
  });

  it.each(handlers.filter(({ key }) => cloud.has(key)))("$key requires Cloud on Free", async ({ method, file, handler }) => {
    vi.stubEnv("BILLING_ENABLED", "true");
    const respond = (call: FakeCall) => {
      if (call.table === "get_workspace_billing_v2") return ok([managerRow(false)]);
      if (call.table === "workspace_members") return ok({ role: "owner" });
      if (call.table === "meta_connections") return ok({ id: 1, workspace_id: 1, provider: "meta_token" });
      return ok(null);
    };
    const user = createFakeSupabase({ respond });
    const admin = createFakeSupabase({ respond });
    clients.user = user;
    clients.admin = admin;
    const params = Object.fromEntries(
      [...file.matchAll(/\[(\w+)\]/g)].map(([, name = ""]) => [name, name === "action" ? "accept" : "1"]),
    );
    const body = method === "GET" ? undefined : requestBody(file);
    const headers = typeof body === "string" ? { "content-type": "application/json" } : undefined;
    const response: unknown = await handler(new NextRequest("https://app.example.com/api/x?workspace_id=1", { method, body, headers }), {
      params: Promise.resolve(params),
    });
    if (!(response instanceof Response)) throw new Error("the handler returned no response");
    expect(await response.json()).toMatchObject({ error: { code: "billing_required", reason: "cloud_required" } });
    expect(response.status).toBe(402);
    const writes = [...user.calls, ...admin.calls].filter((call) => call.op !== "select" && call.table !== "get_workspace_billing_v2");
    expect(writes).toEqual([]);
  });
});
