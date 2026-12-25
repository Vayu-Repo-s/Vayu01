import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, fail, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";

const state = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => state.user?.client,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => state.admin?.client,
}));

const { POST: postConnection, GET: getConnections } = await import("./connections/route");
const { POST: postSync } = await import("./sync/route");
const { POST: postImport } = await import("./import-csv/route");

function userClient(respond: (call: FakeCall) => FakeResult, userId: string | null = "user-1") {
  state.user = createFakeSupabase({ respond, userId });
  return state.user;
}

function json(url: string, body: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

const CONNECTION_BODY = { workspace_id: 10, ad_account_id: "act_123", access_token: "x".repeat(40) };

beforeEach(() => {
  state.admin = createFakeSupabase({ respond: () => ok([]) });
});

describe("route auth and role checks", () => {
  it("401s without a session", async () => {
    userClient(() => ok(null), null);
    expect((await postConnection(json("/api/meta/connections", CONNECTION_BODY))).status).toBe(401);
    expect((await postSync(json("/api/meta/sync", { connection_id: 1 }))).status).toBe(401);
  });

  it("403s an editor managing connections, and writes nothing", async () => {
    const user = userClient((call) => (call.table === "workspace_members" ? ok({ role: "editor" }) : ok(null)));
    const response = await postConnection(json("/api/meta/connections", CONNECTION_BODY));
    expect(response.status).toBe(403);
    expect(user.calls.filter((c) => c.op !== "select")).toEqual([]);
    expect(
      (await getConnections(new NextRequest("http://localhost/api/meta/connections?workspace_id=10"))).status,
    ).toBe(403);
  });

  it("404s a user from another workspace (no membership row)", async () => {
    const user = userClient(() => ok(null));
    const response = await postConnection(json("/api/meta/connections", CONNECTION_BODY));
    expect(response.status).toBe(404);
    expect(user.calls.some((c) => c.op === "rpc")).toBe(false); // token never saved
  });

  it("404s Sync now on a connection the user can't manage, before any admin write", async () => {
    userClient(() => ok(null)); // RLS hides the connection (editor or other workspace)
    const response = await postSync(json("/api/meta/sync", { connection_id: 1 }));
    expect(response.status).toBe(404);
    expect(state.admin?.calls).toEqual([]);
  });

  it("404s a CSV import on a connection the user can't manage, before any admin write", async () => {
    userClient(() => ok(null));
    const form = new FormData();
    form.set("connection_id", "1");
    form.set("file", new File(["Day,Ad ID\n"], "export.csv", { type: "text/csv" }));
    const response = await postImport(new NextRequest("http://localhost/api/meta/import-csv", { method: "POST", body: form }));
    expect(response.status).toBe(404);
    expect(state.admin?.calls).toEqual([]);
  });

  it("accepts a multipart CSV of exactly 9 MB and refuses one byte more", async () => {
    userClient(() => ok(null));
    const send = (bytes: number) => {
      const form = new FormData();
      form.set("connection_id", "1");
      form.set("file", new File([new Uint8Array(bytes)], "export.csv", { type: "text/csv" }));
      return postImport(new NextRequest("http://localhost/api/meta/import-csv", { method: "POST", body: form }));
    };
    const limit = 9 * 1024 * 1024;
    expect((await send(limit)).status).toBe(404); // past the size check: the connection isn't visible
    const refused = await send(limit + 1);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { message: "The file is larger than 9 MB. Export a shorter date range." } });
    expect(state.admin?.calls).toEqual([]);
  });

  it("answers a request over Next's 10 MB cap with the size error, though its cut-off body can't be parsed", async () => {
    userClient(() => ok(null));
    const send = (contentLength: number) =>
      postImport(
        new NextRequest("http://localhost/api/meta/import-csv", {
          method: "POST",
          body: '--x\r\nContent-Disposition: form-data; name="file"; filename="export.csv"\r\n\r\nDay,Ad',
          headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(contentLength) },
        }),
      );
    const refused = await send(11 * 1024 * 1024);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { message: "The file is larger than 9 MB. Export a shorter date range." } });
    // A full-size file plus its envelope isn't refused on the declared size.
    const parsed = await send(9 * 1024 * 1024 + 64 * 1024);
    expect(await parsed.json()).toMatchObject({ error: { message: expect.stringContaining("Send multipart/form-data") } });
    expect(state.admin?.calls).toEqual([]);
  });

  it("500s Sync now when stale-run reconciliation fails, without claiming", async () => {
    userClient(() => ok({ id: 1, workspace_id: 10, ad_account_id: "act_123", currency: "INR", status: "ok" }));
    state.admin = createFakeSupabase({ respond: () => fail("db down") });
    const response = await postSync(json("/api/meta/sync", { connection_id: 1 }));
    expect(response.status).toBe(500);
    expect(state.admin.calls).toHaveLength(1);
    expect(state.admin.calls[0]?.table).toBe("sync_runs");
  });
});

describe("GET /api/meta/connections hydration fields", () => {
  const listRequest = () => new NextRequest("http://localhost/api/meta/connections?workspace_id=10");
  const connectionRow = (id: number) => ({
    id,
    workspace_id: 10,
    ad_account_id: `act_${id}`,
    display_name: null,
    currency: "INR",
    timezone_name: "Asia/Kolkata",
    status: "ok",
    last_synced_at: null,
    last_sync_error: null,
    next_sync_allowed_at: null,
    last_manual_sync_at: null,
    token_expires_at: null,
    provider: "meta_token",
  });
  const connectionOf = (call: FakeCall) => call.filters.find((f) => f.args[0] === "connection_id" || f.args[0] === "campaigns.connection_id")?.args[1];

  function manager(overrides: { sync_runs?: (connectionId: unknown) => FakeResult; ads?: FakeResult } = {}) {
    return userClient((call) => {
      if (call.table === "workspace_members") return ok({ role: "owner" });
      if (call.table === "meta_connections") return ok([connectionRow(1), connectionRow(2)]);
      if (call.table === "ads") return overrides.ads ?? { data: null, error: null, count: connectionOf(call) === 1 ? 42 : 0 };
      if (call.table === "sync_runs") {
        return (
          overrides.sync_runs?.(connectionOf(call)) ??
          ok(connectionOf(call) === 1 ? [{ status: "throttled", error: "Stopped: ads_management at 92%. 40 ads left for the next sync." }] : [{ status: "succeeded", error: null }])
        );
      }
      return ok(null);
    });
  }

  it("adds pending_hydration_count and last_hydration_note to each connection, and never the Vault secret id", async () => {
    const user = manager();
    const response = await getConnections(listRequest());
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toEqual({
      connections: [
        expect.objectContaining({
          id: 1,
          has_token: true,
          pending_hydration_count: 42,
          last_hydration_note: "Stopped: ads_management at 92%. 40 ads left for the next sync.",
        }),
        expect.objectContaining({ id: 2, has_token: true, pending_hydration_count: 0, last_hydration_note: null }),
      ],
      zernio_enabled: false,
      zernio_pending_removal: false,
    });
    // The Vault secret id isn't even read.
    expect(user.calls.map((c) => c.columns ?? "").join()).not.toContain("access_token_secret_id");

    // The count is a head-only exact count of ads still missing metadata, through the campaign's connection.
    const count = user.calls.find((c) => c.table === "ads" && connectionOf(c) === 1);
    expect(count?.columns).toBe("id, campaigns!inner(connection_id)");
    expect(count?.selectOptions).toEqual({ count: "exact", head: true });
    expect(count?.filters).toEqual(
      expect.arrayContaining([
        { method: "eq", args: ["workspace_id", 10] },
        { method: "eq", args: ["campaigns.connection_id", 1] },
        { method: "is", args: ["creative_id", null] },
        { method: "is", args: ["meta_created_at", null] },
      ]),
    );
    // The note comes from the newest finished tree run only.
    const runs = user.calls.find((c) => c.table === "sync_runs" && connectionOf(c) === 1);
    expect(runs?.filters).toEqual(
      expect.arrayContaining([
        { method: "eq", args: ["kind", "tree"] },
        { method: "neq", args: ["status", "running"] },
        { method: "order", args: ["started_at", { ascending: false }] },
        { method: "limit", args: [1] },
      ]),
    );
  });

  it("reports a failed tree run's note, and null with no tree run yet", async () => {
    manager({
      sync_runs: (id) => ok(id === 1 ? [{ status: "failed", error: "Stopped: 5 ads in a row could not be read." }] : []),
    });
    const body: unknown = await (await getConnections(listRequest())).json();
    expect(body).toEqual({
      connections: [
        expect.objectContaining({ id: 1, last_hydration_note: "Stopped: 5 ads in a row could not be read." }),
        expect.objectContaining({ id: 2, last_hydration_note: null }),
      ],
      zernio_enabled: false,
      zernio_pending_removal: false,
    });
  });

  it("500s when the backlog count can't be read", async () => {
    manager({ ads: fail("db down") });
    const response = await getConnections(listRequest());
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("db down");
  });
});
