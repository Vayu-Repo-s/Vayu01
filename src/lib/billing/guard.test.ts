import { readdirSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asDb, createFakeSupabase, fail, ok, type FakeCall, type FakeClient } from "@/test/fake-supabase";
import { requireActiveBilling } from "./guard";

const clients = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => clients.user?.client }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => clients.admin?.client }));

afterEach(() => vi.unstubAllEnvs());

const managerRow = (access: "full" | "paused") => ({
  access,
  can_manage: true,
  billed: true,
  status: access === "full" ? "active" : "expired",
  trial_ends_at: null,
  current_period_end: null,
  cancel_at_period_end: false,
  has_portal: false,
  billed_in_other_workspace: false,
  trial_source: access === "full" ? null : "standard",
});
const editorRow = (access: "full" | "paused") => ({
  access,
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
    const { fake, response } = await run(ok([managerRow("paused")]));
    expect(response).toBeNull();
    expect(fake.calls).toEqual([]);
  });

  it("lets a live workspace through", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    expect((await run(ok([managerRow("full")]))).response).toBeNull();
    expect((await run(ok([editorRow("full")]))).response).toBeNull();
  });

  it("answers 402 with the same words for a manager and an editor", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    const bodies = await Promise.all(
      [managerRow("paused"), editorRow("paused")].map(async (row) => {
        const { response } = await run(ok([row]));
        expect(response?.status).toBe(402);
        return response?.json();
      }),
    );
    expect(bodies[0]).toMatchObject({ error: { code: "billing_required" } });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(JSON.stringify(bodies[1])).not.toMatch(/price|\$|invoice|trial|plan/i);
  });

  it("fails closed when the state can't be read", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    expect((await run(fail("boom"))).response?.status).toBe(500);
    expect((await run(ok([]))).response?.status).toBe(500);
    // An editor row that carries plan details is a leak, not a state.
    expect((await run(ok([{ ...editorRow("full"), status: "active" }]))).response?.status).toBe(500);
    const missing = { data: null, error: { message: "x", code: "P0002" } };
    expect((await run(missing)).response?.status).toBe(404);
  });
});

/** Changes that keep working while a workspace is paused, and why. */
const EXEMPT: ReadonlyMap<string, string> = new Map([
  ["POST auth/signout", "touches no workspace"],
  ["POST api/billing/webhooks/dodo", "how a workspace gets un-paused"],
  ["POST api/workspaces/[workspaceId]/billing/checkout", "how a workspace gets un-paused"],
  ["POST api/workspaces/[workspaceId]/billing/portal", "how a workspace gets un-paused"],
  ["POST api/workspaces/[workspaceId]/feedback", "people can always write to us"],
  ["PATCH api/workspaces/[workspaceId]/walkthrough", "the caller's own display state"],
  ["PUT api/workspaces/selection", "the caller's own display state"],
  ["POST api/workspaces", "creates a workspace"],
  ["POST api/promo/claim", "the visitor's own cookie"],
  ["DELETE api/promo/claim", "the visitor's own cookie"],
  ["POST api/join", "the workspace is unknown until the code matches"],
  ["POST api/invites/accept", "the workspace is unknown until the token matches"],
  ["POST api/meta/connections/[connectionId]/disconnect", "takes access away"],
  ["POST api/meta/zernio/remove-access", "takes access away"],
  ["DELETE api/workspaces/[workspaceId]/invites/[inviteId]", "takes access away"],
  ["DELETE api/workspaces/[workspaceId]/join-code", "takes access away"],
  ["DELETE api/workspaces/[workspaceId]/members/[userId]", "takes access away"],
  ["POST api/workspaces/[workspaceId]/leave", "people can always leave"],
  ["POST api/workspaces/[workspaceId]/members/[userId]/promote", "how an only owner becomes able to leave"],
  ["DELETE api/workspaces/[workspaceId]", "people can always delete their data"],
  ["DELETE api/account", "people can always delete their data"],
]);

/** The smallest body each Meta route accepts: they learn the workspace from it. */
function requestBody(file: string): BodyInit {
  if (file === "api/meta/connections/route.ts") {
    return JSON.stringify({ workspace_id: 1, mode: "csv_only", ad_account_id: "act_123" });
  }
  if (file === "api/meta/zernio/start/route.ts") return JSON.stringify({ workspace_id: 1 });
  if (file === "api/meta/zernio/connect/route.ts") return JSON.stringify({ workspace_id: 1, ad_account_id: "act_1" });
  if (file === "api/meta/import-csv/route.ts") {
    const form = new FormData();
    form.set("connection_id", "1");
    form.set("file", new File(["a"], "a.csv", { type: "text/csv" }));
    return form;
  }
  return JSON.stringify({ connection_id: 1 });
}

/** Runs every write handler against a paused workspace, so a new route without the check fails here. */
describe("every handler that changes something", async () => {
  const root = path.join(process.cwd(), "src/app");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => path.basename(file) === "route.ts");
  const handlers = (
    await Promise.all(
      files.map(async (file) => {
        const routeModule: Record<string, unknown> = await import(path.join(root, file));
        return ["POST", "PUT", "PATCH", "DELETE"].flatMap((method) => {
          const handler = routeModule[method];
          return typeof handler === "function" ? [{ key: `${method} ${path.dirname(file)}`, method, file, handler }] : [];
        });
      }),
    )
  ).flat();

  it("has no stale exemption", () => {
    const keys = new Set(handlers.map(({ key }) => key));
    expect([...EXEMPT.keys()].filter((key) => !keys.has(key))).toEqual([]);
  });

  it.each(handlers.filter(({ key }) => !EXEMPT.has(key)))("$key is refused while paused", async ({ method, file, handler }) => {
    vi.stubEnv("BILLING_ENABLED", "true");
    const respond = (call: FakeCall) => {
      if (call.table === "get_workspace_billing") return ok([managerRow("paused")]);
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
    const body = requestBody(file);
    const headers = typeof body === "string" ? { "content-type": "application/json" } : undefined;
    const response: unknown = await handler(new NextRequest("https://app.example.com/api/x", { method, body, headers }), {
      params: Promise.resolve(params),
    });
    if (!(response instanceof Response)) throw new Error("the handler returned no response");
    expect(await response.json()).toMatchObject({ error: { code: "billing_required" } });
    expect(response.status).toBe(402);
    const writes = [...user.calls, ...admin.calls].filter((call) => call.op !== "select" && call.table !== "get_workspace_billing");
    expect(writes).toEqual([]);
  });
});
