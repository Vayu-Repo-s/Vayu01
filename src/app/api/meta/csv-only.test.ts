import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSupabase, fail, ok, type FakeCall, type FakeClient, type FakeResult } from "@/test/fake-supabase";

const state = vi.hoisted((): { user: FakeClient | null; admin: FakeClient | null } => ({ user: null, admin: null }));

vi.mock("@/lib/supabase/server", () => ({ createClient: async () => state.user?.client }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => state.admin?.client }));

const { POST: postConnection, GET: getConnections } = await import("./connections/route");
const { POST: postTest } = await import("./connections/test/route");
const { POST: postSync } = await import("./sync/route");
const { POST: postImport } = await import("./import-csv/route");

const TOKEN = "x".repeat(40);
const SECRET_ID = "vault-secret-uuid";
const CSV_BODY = { workspace_id: 10, ad_account_id: "123", mode: "csv_only" };
const CSV_ONLY_CAPABILITIES = { test: false, sync: false, csv_import: true };
const API_CAPABILITIES = { test: true, sync: true, csv_import: true };

const row = (secretId: string | null) => ({
  id: 1,
  workspace_id: 10,
  ad_account_id: "act_123",
  display_name: null,
  currency: "INR",
  status: "never_synced",
  provider: secretId === null ? "csv_only" : "meta_token",
});

/** What PostgREST returns when private.ad_tree_guard_parent refuses an upsert. */
const PARENT_REFUSED: FakeResult = {
  data: null,
  error: { message: "The parent of a row in ads cannot change.", code: "23514", hint: "ad_parent_immutable" },
};

const fetchSpy = vi.fn<typeof fetch>();

beforeEach(() => {
  state.admin = createFakeSupabase({ respond: (call) => ok(call.op === "select" ? [] : null) });
  fetchSpy.mockReset();
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const json = (url: string, body: unknown) =>
  new NextRequest(`http://localhost${url}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
const save = (body: unknown) => postConnection(json("/api/meta/connections", body));

/** A workspace whose ad account act_123 has the given saved secret id (undefined: no account yet). */
function account({
  secretId,
  role = "owner",
  tokenResult = ok(null),
}: { secretId?: string | null; role?: string | null; tokenResult?: FakeResult } = {}) {
  let saved: string | null | undefined = secretId;
  state.user = createFakeSupabase({
    respond: (call: FakeCall) => {
      if (call.table === "workspace_members") return ok(role === null ? null : { role });
      if (call.table === "set_meta_token") {
        if (tokenResult.error === null) saved = SECRET_ID;
        return tokenResult;
      }
      if (call.table !== "meta_connections") return ok(null);
      if (call.op === "insert") saved = null;
      return ok(saved === undefined ? null : row(saved));
    },
  });
  return state.user;
}
const writes = (fake: FakeClient | null) => (fake?.calls ?? []).filter((c) => c.op !== "select");

describe("POST /api/meta/connections, CSV-only", () => {
  it("creates an account without a token, a Vault call or a provider call", async () => {
    const user = account();
    const response = await save({ ...CSV_BODY, currency: "inr", display_name: "Pilot" });
    expect(response.status).toBe(201);
    const body: unknown = await response.json();
    expect(body).toEqual({
      connection: expect.objectContaining({ id: 1, has_token: false, mode: "csv_only", capabilities: CSV_ONLY_CAPABILITIES }),
      zernio_access_removed: null,
    });
    expect(JSON.stringify(body)).not.toContain("access_token_secret_id");
    expect(writes(user)).toHaveLength(1);
    expect(writes(user)[0]).toMatchObject({
      table: "meta_connections",
      op: "insert",
      payload: { workspace_id: 10, ad_account_id: "act_123", currency: "INR", display_name: "Pilot" },
    });
    expect(state.admin?.calls).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([{ access_token: TOKEN }, { token_expires_at: "2027-01-01T00:00:00Z" }])(
    "400s CSV-only mode with a token field (%o), without echoing it",
    async (extra) => {
      const user = account();
      const response = await save({ ...CSV_BODY, ...extra });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(TOKEN);
      expect(writes(user)).toEqual([]);
    },
  );

  it("400s an unknown mode, and a new account with neither a mode nor a token", async () => {
    const user = account();
    expect((await save({ ...CSV_BODY, mode: "csv" })).status).toBe(400);
    expect((await save({ workspace_id: 10, ad_account_id: "123" })).status).toBe(400);
    expect((await save({ ...CSV_BODY, mode: "api" })).status).toBe(400);
    expect(writes(user)).toEqual([]);
  });

  it("409s an account that has a token and leaves it untouched", async () => {
    const user = account({ secretId: SECRET_ID });
    const response = await save({ ...CSV_BODY, display_name: "Renamed" });
    expect(response.status).toBe(409);
    const text = await response.text();
    expect(text).toContain("api_account_exists");
    expect(text).not.toContain(SECRET_ID);
    expect(writes(user)).toEqual([]);
  });

  it("is safe to repeat on a CSV-only account", async () => {
    const user = account({ secretId: null });
    const response = await save(CSV_BODY);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ connection: { id: 1, mode: "csv_only" } });
    expect(writes(user)).toEqual([]);
  });

  it.each([
    ["editor", 403],
    [null, 404],
  ])("refuses role %s with %i and writes nothing", async (role, status) => {
    const user = account({ role });
    expect((await save(CSV_BODY)).status).toBe(status);
    expect(writes(user)).toEqual([]);
  });
});

describe("POST /api/meta/connections, token path", () => {
  it.each([{}, { mode: "api" }])("still creates a token account (%o)", async (extra) => {
    const user = account();
    const response = await save({ workspace_id: 10, ad_account_id: "123", access_token: TOKEN, ...extra });
    expect(response.status).toBe(201);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ connection: { has_token: true, mode: "api", capabilities: API_CAPABILITIES } });
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(SECRET_ID);
    expect(writes(user).map((c) => c.table)).toEqual(["meta_connections", "set_meta_token"]);
  });

  it("adds a token to a CSV-only account on the same row", async () => {
    const user = account({ secretId: null });
    const response = await save({ workspace_id: 10, ad_account_id: "123", access_token: TOKEN });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ connection: { id: 1, mode: "api" } });
    expect(writes(user).map((c) => [c.table, c.op])).toEqual([["set_meta_token", "rpc"]]);
  });

  it("keeps the CSV-only account and its history when saving that token fails", async () => {
    const user = account({ secretId: null, tokenResult: fail("vault down") });
    const response = await save({ workspace_id: 10, ad_account_id: "123", access_token: TOKEN });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(user.calls.some((c) => c.op === "delete")).toBe(false);
  });

  it("400s mode api on a CSV-only account without a token", async () => {
    const user = account({ secretId: null });
    expect((await save({ ...CSV_BODY, mode: "api", display_name: "X" })).status).toBe(400);
    expect(writes(user)).toEqual([]);
  });
});

describe("GET /api/meta/connections", () => {
  it("reports mode and capabilities, with no Meta backlog for a CSV-only account", async () => {
    state.user = createFakeSupabase({
      respond: (call) => {
        if (call.table === "workspace_members") return ok({ role: "admin" });
        if (call.table === "meta_connections") return ok([row(null), { ...row(SECRET_ID), id: 2 }]);
        if (call.table === "ads") return { data: null, error: null, count: 7 };
        if (call.table === "workspace_settings") return ok({ meta_sync_days: 30, purchase_action_type: "omni_purchase" });
        if (call.table === "meta_synced_days") return { data: null, error: null, count: 7 };
        return ok([]);
      },
    });
    const response = await getConnections(new NextRequest("http://localhost/api/meta/connections?workspace_id=10"));
    const body: unknown = await response.json();
    expect(body).toEqual({
      connections: [
        expect.objectContaining({
          id: 1,
          has_token: false,
          mode: "csv_only",
          capabilities: CSV_ONLY_CAPABILITIES,
          pending_hydration_count: 0,
          last_hydration_note: null,
          pending_backfill_days: 0,
          synced_days_count: 0,
        }),
        expect.objectContaining({ id: 2, has_token: true, mode: "api", capabilities: API_CAPABILITIES, pending_hydration_count: 7, pending_backfill_days: 23, synced_days_count: 7 }),
      ],
      meta_sync_days: 30,
      zernio_enabled: false,
      zernio_pending_removal: false,
    });
    expect(JSON.stringify(body)).not.toContain(SECRET_ID);
    expect(state.user.calls.filter((c) => c.table === "ads")).toHaveLength(1);
    expect(state.user.calls.filter((c) => c.table === "meta_synced_days")).toHaveLength(1);
  });
});

describe("API actions on a CSV-only account", () => {
  it.each([
    ["sync", () => postSync(json("/api/meta/sync", { connection_id: 1 }))],
    ["test", () => postTest(json("/api/meta/connections/test", { connection_id: 1 }))],
  ])("422s %s before any write, admin query or provider call", async (_name, send) => {
    const user = account({ secretId: null });
    const response = await send();
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "unprocessable", reason: "csv_only" } });
    expect(writes(user)).toEqual([]);
    expect(state.admin?.calls).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("POST /api/meta/import-csv", () => {
  const CSV = [
    "Day,Campaign ID,Campaign name,Ad set ID,Ad set name,Ad ID,Ad name,Amount spent (INR),Impressions",
    "2026-12-01,111,Camp,222,Set,333,Ad,10.50,100",
  ].join("\n");

  type Stored = { campaigns?: FakeResult; ad_sets?: FakeResult; ads?: FakeResult };

  function importInto({
    secretId = null,
    stored = {},
    currency = "INR",
    csv = CSV,
    refused = {},
  }: { secretId?: string | null; stored?: Stored; currency?: string | null; csv?: string; refused?: Stored } = {}) {
    state.user = createFakeSupabase({
      respond: (call) => {
        switch (call.table) {
          case "meta_connections":
            return ok(call.op === "select" ? { ...row(secretId), currency } : null);
          case "workspace_settings":
            return ok({ purchase_action_type: "omni_purchase" });
          case "campaigns":
          case "ad_sets":
          case "ads":
            return stored[call.table] ?? ok([]);
          default:
            return ok(null);
        }
      },
    });
    state.admin = createFakeSupabase({
      respond: (call) => {
        if (call.table === "campaigns" || call.table === "ad_sets" || call.table === "ads") {
          const refusal = refused[call.table];
          if (refusal !== undefined) return refusal;
        }
        if (call.table === "campaigns") return ok([{ id: 11, meta_campaign_id: "111" }]);
        if (call.table === "ad_sets") return ok([{ id: 22, meta_adset_id: "222" }]);
        if (call.table === "ads") return ok([{ id: 33, meta_ad_id: "333" }, { id: 34, meta_ad_id: "334" }]);
        return ok(null);
      },
    });
    const form = new FormData();
    form.set("connection_id", "1");
    form.set("file", new File([csv], "export.csv", { type: "text/csv" }));
    return postImport(new NextRequest("http://localhost/api/meta/import-csv", { method: "POST", body: form }));
  }
  const storedAdSet = (campaign: string, connection: number) =>
    ok([{ meta_adset_id: "222", campaigns: { meta_campaign_id: campaign, connection_id: connection } }]);
  const storedAd = (adSet: string, connection: number) =>
    ok([{ meta_ad_id: "333", ad_sets: { meta_adset_id: adSet }, campaigns: { connection_id: connection } }]);
  const expectNothingWritten = () => {
    expect(writes(state.user)).toEqual([]);
    expect(state.admin?.calls).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  };

  it.each([null, SECRET_ID])("imports with saved secret %s and calls no provider", async (secretId) => {
    const response = await importInto({ secretId });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ rows_upserted: 1, campaigns: 1 });
    expect(state.admin?.calls.some((c) => c.table === "ad_daily_metrics" && c.op === "upsert")).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    for (const [table, column, id] of [
      ["campaigns", "meta_campaign_id", "111"],
      ["ad_sets", "meta_adset_id", "222"],
      ["ads", "meta_ad_id", "333"],
    ]) {
      expect(state.user?.calls.find((c) => c.table === table)?.filters).toEqual([
        { method: "eq", args: ["workspace_id", 10] },
        { method: "in", args: [column, [id]] },
      ]);
    }
  });

  it("makes the file's days count as not read from Meta, once each, before it saves their numbers", async () => {
    const second = "2026-12-01,111,Camp,222,Set,334,Ad 2,5.00,50";
    const third = "2026-12-02,111,Camp,222,Set,333,Ad,1.00,10";
    expect((await importInto({ csv: [CSV, third, second].join("\n") })).status).toBe(200);
    const calls = state.admin?.calls ?? [];
    const ledger = calls.filter((c) => c.table === "meta_synced_days");
    expect(ledger.map((c) => [c.op, c.filters])).toEqual([
      [
        "delete",
        [
          { method: "eq", args: ["workspace_id", 10] },
          { method: "eq", args: ["connection_id", 1] },
          { method: "in", args: ["metric_date", ["2026-12-01", "2026-12-02"]] },
        ],
      ],
    ]);
    expect(calls.findIndex((c) => c.table === "meta_synced_days")).toBeLessThan(
      calls.findIndex((c) => c.table === "ad_daily_metrics"),
    );
  });

  it("re-imports ads already saved under the same parents", async () => {
    const response = await importInto({
      stored: { campaigns: ok([{ connection_id: 1 }]), ad_sets: storedAdSet("111", 1), ads: storedAd("222", 1) },
    });
    expect(response.status).toBe(200);
  });

  // For the ad set and ad cases the campaign id in the file is new to the workspace.
  it.each<[string, Stored]>([
    ["campaign", { campaigns: ok([{ connection_id: 2 }]) }],
    ["ad set", { ad_sets: storedAdSet("999", 2) }],
    ["ad set with a matching campaign id", { ad_sets: storedAdSet("111", 2) }],
    ["ad", { ads: storedAd("888", 2) }],
    ["ad with a matching ad set id", { ads: storedAd("222", 2) }],
    ["ad, even when an ad set also moved within this account", { ad_sets: storedAdSet("999", 1), ads: storedAd("222", 2) }],
  ])("409s when another ad account owns the %s, before any write", async (_name, stored) => {
    const response = await importInto({ stored, currency: null });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { reason: "wrong_ad_account" } });
    expectNothingWritten();
  });

  it.each<[string, Stored, string]>([
    ["ad set", { ad_sets: storedAdSet("999", 1) }, "Ad set 222 is under campaign 111 in the file but 999 in Vayu."],
    ["ad", { ads: storedAd("888", 1) }, "Ad 333 is under ad set 222 in the file but 888 in Vayu."],
  ])("422s when the file moves a saved %s within this account, before any write", async (_name, stored, message) => {
    const response = await importInto({ stored, currency: null });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { errors: [message] } });
    expectNothingWritten();
  });

  it.each([
    ["an ad set under two campaigns", "2026-12-02,112,Camp,222,Set,334,Ad,1,1"],
    ["an ad under two ad sets", "2026-12-02,111,Camp,223,Set,333,Ad,1,1"],
  ])("422s a file with %s, before any write", async (_name, line) => {
    const response = await importInto({ csv: `${CSV}\n${line}`, currency: null });
    expect(response.status).toBe(422);
    expectNothingWritten();
  });

  it("finds a clash past the first lookup batch", async () => {
    const lines = Array.from({ length: 150 }, (_, i) => `2026-12-01,111,Camp,222,Set,${1000 + i},Ad,1,1`);
    const csv = [CSV.split("\n")[0], ...lines].join("\n");
    let lookups = 0;
    const response = await importInto({
      csv,
      stored: {
        get ads() {
          lookups += 1;
          return lookups === 1 ? ok([]) : ok([{ meta_ad_id: "1149", ad_sets: { meta_adset_id: "222" }, campaigns: { connection_id: 2 } }]);
        },
      },
    });
    expect(response.status).toBe(409);
    expect(lookups).toBe(2);
    expectNothingWritten();
  });

  it.each(["campaigns", "ad_sets", "ads"] as const)("500s without writing when the %s check fails", async (table) => {
    const response = await importInto({ stored: { [table]: fail("db down") }, currency: null });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("db down");
    expectNothingWritten();
  });

  // The check before the write saw no clash; a concurrent writer then won.
  it.each([
    ["campaigns", ["campaigns"]],
    ["ad_sets", ["campaigns", "ad_sets"]],
    ["ads", ["campaigns", "ad_sets", "ads"]],
  ] as const)("409s when the database refuses to move %s mid-import, and claims no rollback", async (table, written) => {
    const response = await importInto({ refused: { [table]: PARENT_REFUSED } });
    expect(response.status).toBe(409);
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      error: { code: "conflict", reason: "import_conflict", message: expect.stringContaining("may have been") },
    });
    expect(JSON.stringify(body)).not.toMatch(/nothing was (imported|saved)|rolled back|cannot change|ad_parent_immutable/i);
    // Stops at the refused step: no metrics and no broadcast after it.
    expect(state.admin?.calls.map((c) => c.table)).toEqual(["meta_synced_days", ...written]);
  });

  it("keeps the generic 500 for any other failure while saving", async () => {
    const otherRule: FakeResult = { data: null, error: { message: "db rule", code: "23514", hint: "something_else" } };
    const response = await importInto({ refused: { ads: otherRule } });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("db rule");
  });
});
