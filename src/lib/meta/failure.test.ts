import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asDb, createFakeSupabase, type FakeCall } from "@/test/fake-supabase";
import { BookkeepingError, updateConnection } from "./bookkeeping";
import { SyncUserError, UNEXPECTED_SYNC_ERROR } from "./errors";
import { describeSyncFailure } from "./failure";
import { readHydrationStatus } from "./hydration-status";
import { ParentConflictError, StoreError, upsertCampaigns } from "./store";
import { runMetaSync } from "./sync-service";

const capture = vi.hoisted(() => vi.fn<(error: unknown, context: unknown) => Promise<void>>(async () => undefined));
vi.mock("@/lib/monitoring/posthog-server", () => ({ captureServerException: capture, reportServerError: capture }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => {
    throw new Error("tests must inject a db");
  },
}));

/** What Postgres says; none of it may reach `last_sync_error`, `sync_runs.error` or a client. */
const RAW = 'duplicate key value violates unique constraint "campaigns_connection_meta_key"';
const DETAILS = "Failing row contains (12, 987654.32)";
const rawError = { data: null, error: { message: RAW, code: "23505", details: DETAILS } };

beforeEach(() => {
  capture.mockClear();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const failure = async (work: Promise<unknown>) => {
  const error: unknown = await work.then(
    () => new Error("did not throw"),
    (caught: unknown) => caught,
  );
  if (!(error instanceof Error)) throw new Error("not an Error");
  return error;
};
const logged = () => JSON.stringify(vi.mocked(console.warn).mock.calls);

describe("database errors", () => {
  const db = () => asDb(createFakeSupabase({ respond: () => rawError }));
  const row = { workspace_id: 1, connection_id: 1, meta_campaign_id: "1", name: "C" };

  it.each([
    ["store", () => upsertCampaigns(db(), [row]), StoreError],
    ["hydration status", () => readHydrationStatus({ db: db(), workspaceId: 1, connectionId: 1 }), StoreError],
    ["bookkeeping", () => updateConnection({ db: db(), connectionId: 1, fields: { status: "ok" } }), BookkeepingError],
  ] as const)("%s: a fixed message for people, the raw one in the server log", async (_label, run, kind) => {
    const error = await failure(run());
    expect(error).toBeInstanceOf(kind);
    expect(error.message).not.toContain("constraint");
    expect(logged()).toContain("campaigns_connection_meta_key");
    // `details` quotes the row's values.
    expect(logged()).not.toContain("987654.32");
  });
});

describe("describeSyncFailure", () => {
  it.each([
    [new SyncUserError("No token."), "No token.", false],
    [new ParentConflictError(), new ParentConflictError().message, false],
    [new StoreError("Saved data could not be read."), "Saved data could not be read.", true],
    [new TypeError(RAW), UNEXPECTED_SYNC_ERROR, true],
    [RAW, UNEXPECTED_SYNC_ERROR, true],
  ])("%s", (error, message, unexpected) => {
    expect(describeSyncFailure(error)).toEqual({ message, unexpected });
  });
});

describe("runMetaSync", () => {
  it("stores the fixed message on the run and the connection, and reports the fault once", async () => {
    const respond = (call: FakeCall) => {
      if (call.op === "rpc") return { data: "meta-token", error: null };
      if (call.table === "meta_connections" && call.op === "select") {
        return {
          data: { id: 1, workspace_id: 10, ad_account_id: "act_123", currency: "INR", timezone_name: "Asia/Kolkata", provider: "meta_token" },
          error: null,
        };
      }
      if (call.table === "workspace_settings") return { data: { purchase_action_type: "omni_purchase", attribution_settling_days: 7, meta_sync_days: 7 }, error: null };
      if (call.table === "sync_runs" && call.op === "insert") return { data: { id: 77 }, error: null };
      if (call.table === "campaigns") return rawError;
      return { data: call.op === "update" ? [{ id: 1 }] : [], error: null };
    };
    const fake = createFakeSupabase({ respond });
    const insights = {
      campaign_id: "111", campaign_name: "C", adset_id: "222", adset_name: "S", ad_id: "333", ad_name: "A",
      date_start: "2026-12-20", date_stop: "2026-12-20", spend: "10", impressions: "1000",
    };
    const fetchImpl: typeof fetch = async (input) =>
      new Response(
        JSON.stringify(new URL(String(input)).pathname.endsWith("/insights") ? { data: [insights] } : { currency: "INR", timezone_name: "Asia/Kolkata" }),
        { status: 200 },
      );
    const outcome = await runMetaSync({ connectionId: 1, includeTree: false, insights: "hot" }, { db: asDb(fake), fetchImpl });

    expect(outcome.kind).toBe("failed");
    const written = JSON.stringify([outcome, fake.calls.filter((c) => c.op === "update").map((c) => c.payload)]);
    expect(written).toContain("Saved data could not be read or written (campaigns upsert). Try again.");
    expect(written).not.toContain("constraint");
    expect(written).not.toContain("987654.32");
    expect(logged()).toContain("campaigns_connection_meta_key");
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(expect.any(StoreError), expect.objectContaining({ code: "sync_failed" }));
  });
});
