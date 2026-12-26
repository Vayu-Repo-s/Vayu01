import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asDb, createFakeSupabase, fail, ok, type FakeResult } from "@/test/fake-supabase";
import { ZernioError } from "@/lib/zernio/client";

const report = vi.hoisted(() => vi.fn());
vi.mock("@/lib/monitoring/posthog-server", () => ({ reportServerError: report }));

const dodo = vi.hoisted(() => ({ retrieve: vi.fn(), update: vi.fn() }));
vi.mock("dodopayments", () => ({
  default: class {
    subscriptions = dodo;
  },
}));

const zernio = vi.hoisted(() => ({ listProfileAccountIds: vi.fn(), removeLogin: vi.fn(), removeProfile: vi.fn() }));
vi.mock("@/lib/zernio/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/zernio/client")>()),
  createZernioClient: () => zernio,
}));

const { retryPendingCleanup, runCleanup } = await import("./cleanup");

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("BILLING_ENABLED", "true");
  vi.stubEnv("DODO_PAYMENTS_API_KEY", "key");
  vi.stubEnv("DODO_PAYMENTS_PRODUCT_ID", "pdt_flat");
  vi.stubEnv("DODO_PAYMENTS_WEBHOOK_SECRET", "whsec_dGVzdA==");
  vi.stubEnv("APP_URL", "https://app.example.com");
  vi.stubEnv("ZERNIO_API_KEY", "zernio-key");
});
afterEach(() => vi.unstubAllEnvs());

type Row = { id: number; kind: string; payload: unknown };
const PHOTOS: Row = { id: 1, kind: "storage_objects", payload: { bucket: "editor-avatars", paths: ["7/a.png"] } };
const PLAN: Row = { id: 2, kind: "dodo_cancel", payload: { subscription_id: "sub_1" } };
const LOGIN: Row = { id: 3, kind: "zernio_profile", payload: { profile_id: "prof1", account_ids: ["acc1"] } };

function database({ rows, storage = ok([]), claim, finish = ok(null) }: { rows: Row[]; storage?: FakeResult; claim?: FakeResult; finish?: FakeResult }) {
  const fake = createFakeSupabase({
    respond: (call) => {
      if (call.table === "claim_pending_cleanup") return claim ?? ok(rows.map((row) => ({ ...row, attempts: 1 })));
      if (call.table === "finish_pending_cleanup") return finish;
      return storage;
    },
  });
  const finished = () => fake.calls.filter((c) => c.table === "finish_pending_cleanup").map((c) => c.payload);
  return { fake, db: asDb(fake), finished };
}
const run = (db: ReturnType<typeof asDb>, ids: number[]) => runCleanup({ db, ids, route: "/api/account" });

describe("running clean-up jobs", () => {
  it("asks for nothing without jobs", async () => {
    const { fake, db } = database({ rows: [] });
    expect((await run(db, [])).size).toBe(0);
    expect(fake.calls).toEqual([]);
  });

  it("removes stored photos and drops the job", async () => {
    const { fake, db, finished } = database({ rows: [PHOTOS] });
    expect([...(await run(db, [1]))]).toEqual([1]);
    expect(fake.calls[0]?.payload).toEqual({ p_ids: [1], p_limit: 1 });
    expect(fake.calls.find((c) => c.op === "remove")).toMatchObject({ table: "storage:editor-avatars", payload: ["7/a.png"] });
    expect(finished()).toEqual([{ p_id: 1 }]);
    expect(report).not.toHaveBeenCalled();
  });

  it("keeps a failed job with a fixed word, reports it and still runs the others", async () => {
    dodo.retrieve.mockResolvedValue({ status: "cancelled" });
    const { db, finished } = database({ rows: [PHOTOS, PLAN], storage: fail("secret detail") });
    expect([...(await run(db, [1, 2]))]).toEqual([2]);
    expect(finished()).toEqual(expect.arrayContaining([{ p_id: 1, p_error: "storage_failed" }, { p_id: 2 }]));
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.anything(), { code: "pending_cleanup_failed", route: "/api/account", routeType: "route" });
  });

  it("never throws when the database fails or returns something else", async () => {
    for (const claim of [fail("down"), ok("nonsense")]) {
      expect((await run(database({ rows: [], claim }).db, [1])).size).toBe(0);
    }
    expect(report).toHaveBeenCalledTimes(2);
  });

  it("refuses a job of an unknown kind or another bucket", async () => {
    const other = { id: 1, kind: "storage_objects", payload: { bucket: "other", paths: ["x"] } };
    const { fake, db, finished } = database({ rows: [other, { id: 9, kind: "surprise", payload: {} }] });
    expect((await run(db, [1, 9])).size).toBe(0);
    expect(finished()).toEqual([{ p_id: 1, p_error: "invalid_job" }, { p_id: 9, p_error: "invalid_job" }]);
    expect(fake.calls.some((c) => c.op === "remove")).toBe(false);
  });

  it("a retry takes whatever is due", async () => {
    const { fake, db } = database({ rows: [] });
    await retryPendingCleanup({ db, route: "/api/meta/sync" });
    expect(fake.calls).toEqual([expect.objectContaining({ table: "claim_pending_cleanup", payload: {} })]);
  });
});

describe("ending a subscription", () => {
  const cancel = async () => {
    const { db, finished } = database({ rows: [PLAN] });
    return { done: (await run(db, [2])).has(2), finished: finished() };
  };

  it("lets a paid plan run out at the end of its period", async () => {
    dodo.retrieve.mockResolvedValue({ status: "active", cancel_at_next_billing_date: false });
    dodo.update.mockResolvedValue({ status: "active", cancel_at_next_billing_date: true });
    expect((await cancel()).done).toBe(true);
    expect(dodo.update).toHaveBeenCalledExactlyOnceWith("sub_1", { cancel_at_next_billing_date: true, cancel_reason: "cancelled_by_customer" });
  });

  it.each(["past_due", "on_hold", "paused", "pending"])("cancels a %s plan at once", async (status) => {
    dodo.retrieve.mockResolvedValue({ status, cancel_at_next_billing_date: false });
    dodo.update.mockResolvedValue({ status: "cancelled" });
    expect((await cancel()).done).toBe(true);
    expect(dodo.update).toHaveBeenCalledExactlyOnceWith("sub_1", { status: "cancelled", cancel_reason: "cancelled_by_customer" });
  });

  it.each([{ status: "cancelled" }, { status: "expired" }, { status: "failed" }, { status: "active", cancel_at_next_billing_date: true }])(
    "changes nothing when it is already over: %o",
    async (subscription) => {
      dodo.retrieve.mockResolvedValue(subscription);
      expect((await cancel()).done).toBe(true);
      expect(dodo.update).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["Dodo fails", () => dodo.retrieve.mockRejectedValue(new Error("404"))],
    ["Dodo doesn't confirm the date", () => {
      dodo.retrieve.mockResolvedValue({ status: "active", cancel_at_next_billing_date: false });
      dodo.update.mockResolvedValue({ status: "active", cancel_at_next_billing_date: false });
    }],
    ["Dodo doesn't confirm the cancellation", () => {
      dodo.retrieve.mockResolvedValue({ status: "past_due" });
      dodo.update.mockResolvedValue({ status: "past_due" });
    }],
    ["the status is new", () => dodo.retrieve.mockResolvedValue({ status: "surprise" })],
  ])("keeps the job when %s", async (_name, arrange) => {
    arrange();
    expect(await cancel()).toEqual({ done: false, finished: [{ p_id: 2, p_error: "dodo_failed" }] });
  });

  it("keeps the job when billing is off", async () => {
    vi.stubEnv("BILLING_ENABLED", "");
    expect((await cancel()).finished).toEqual([{ p_id: 2, p_error: "billing_disabled" }]);
    expect(dodo.retrieve).not.toHaveBeenCalled();
  });
});

describe("removing a Zernio profile", () => {
  const remove = async (row = LOGIN) => {
    const { db, finished } = database({ rows: [row] });
    await run(db, [3]);
    return finished();
  };

  it("removes known and forgotten logins once each, then the profile", async () => {
    zernio.listProfileAccountIds.mockResolvedValue(["acc1", "acc2"]);
    expect(await remove()).toEqual([{ p_id: 3 }]);
    expect(zernio.removeLogin.mock.calls).toEqual([["acc1"], ["acc2"]]);
    expect(zernio.removeProfile).toHaveBeenCalledExactlyOnceWith("prof1");
    expect(zernio.removeProfile.mock.invocationCallOrder[0]).toBeGreaterThan(zernio.removeLogin.mock.invocationCallOrder[1] ?? Infinity);
  });

  it("works without a profile", async () => {
    expect(await remove({ ...LOGIN, payload: { profile_id: null, account_ids: ["acc1"] } })).toEqual([{ p_id: 3 }]);
    expect(zernio.listProfileAccountIds).not.toHaveBeenCalled();
    expect(zernio.removeProfile).not.toHaveBeenCalled();
  });

  it("keeps the job with Zernio's reason, and never removes the profile early", async () => {
    zernio.listProfileAccountIds.mockResolvedValue([]);
    zernio.removeLogin.mockRejectedValue(new ZernioError({ reason: "throttled", httpStatus: 429 }));
    expect(await remove()).toEqual([{ p_id: 3, p_error: "zernio_throttled" }]);
    expect(zernio.removeProfile).not.toHaveBeenCalled();
  });

  it("keeps the job without an API key", async () => {
    vi.stubEnv("ZERNIO_API_KEY", "");
    expect(await remove()).toEqual([{ p_id: 3, p_error: "zernio_disabled" }]);
  });
});
