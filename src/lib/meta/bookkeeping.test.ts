import { describe, expect, it } from "vitest";
import { asDb, createFakeSupabase, fail, ok } from "@/test/fake-supabase";
import {
  ABANDONED_RUN_ERROR,
  BookkeepingError,
  consecutiveThrottles,
  finishRun,
  reconcileStaleSyncs,
  startRun,
  updateConnection,
} from "./bookkeeping";
import { STALE_SYNC_MS } from "./sync-guards";

const NOW = new Date("2026-12-18T12:00:00Z");

describe("bookkeeping writes are checked", () => {
  it("throws when finishing a run fails or matches no row", async () => {
    const failing = asDb(createFakeSupabase({ respond: () => fail("permission denied") }));
    await expect(
      finishRun({ db: failing, runId: 7, status: "succeeded", rowsUpserted: 1, error: null, usage: null }),
    ).rejects.toThrow(BookkeepingError);

    const missing = asDb(createFakeSupabase({ respond: () => ok([]) }));
    await expect(
      finishRun({ db: missing, runId: 7, status: "succeeded", rowsUpserted: 1, error: null, usage: null }),
    ).rejects.toThrow(/not found/);
  });

  it("throws when a connection update fails or matches no row", async () => {
    const failing = asDb(createFakeSupabase({ respond: () => fail("boom") }));
    await expect(updateConnection({ db: failing, connectionId: 1, fields: { status: "ok" } })).rejects.toThrow(
      BookkeepingError,
    );
    const missing = asDb(createFakeSupabase({ respond: () => ok([]) }));
    await expect(updateConnection({ db: missing, connectionId: 1, fields: { status: "ok" } })).rejects.toThrow(
      /not found/,
    );
  });

  it("throws when starting a run or reading throttle history fails", async () => {
    const failing = asDb(createFakeSupabase({ respond: () => fail("boom") }));
    await expect(
      startRun({ db: failing, workspaceId: 1, connectionId: 1, kind: "tree", range: null }),
    ).rejects.toThrow(BookkeepingError);
    await expect(consecutiveThrottles(failing, 1)).rejects.toThrow(BookkeepingError);
  });

  it("succeeds when exactly one row changed", async () => {
    const fake = createFakeSupabase({ respond: () => ok([{ id: 7 }]) });
    await finishRun({ db: asDb(fake), runId: 7, status: "failed", rowsUpserted: 0, error: "x", usage: null, now: NOW });
    expect(fake.calls[0]).toMatchObject({ table: "sync_runs", op: "update" });
    expect(fake.calls[0]?.payload).toMatchObject({ status: "failed", finished_at: NOW.toISOString() });
  });
});

describe("reconcileStaleSyncs", () => {
  const cutoff = new Date(NOW.getTime() - STALE_SYNC_MS).toISOString();

  it("fails runs and resets the connection only past the lease window", async () => {
    const fake = createFakeSupabase({
      respond: (call) => (call.table === "sync_runs" ? ok([{ id: 1 }, { id: 2 }]) : ok([{ id: 5 }])),
    });
    const result = await reconcileStaleSyncs({ db: asDb(fake), connectionId: 5, now: NOW });
    expect(result).toEqual({ runsFailed: 2, connectionReset: true });

    const [runs, connection] = fake.calls;
    expect(runs).toMatchObject({ table: "sync_runs", op: "update" });
    expect(runs?.payload).toEqual({ status: "failed", error: ABANDONED_RUN_ERROR, finished_at: NOW.toISOString() });
    expect(runs?.filters).toEqual([
      { method: "eq", args: ["connection_id", 5] },
      { method: "eq", args: ["status", "running"] },
      { method: "lt", args: ["started_at", cutoff] },
    ]);

    expect(connection).toMatchObject({ table: "meta_connections", op: "update" });
    expect(connection?.payload).toEqual({ status: "error", last_sync_error: ABANDONED_RUN_ERROR });
    expect(connection?.filters).toEqual([
      { method: "eq", args: ["id", 5] },
      { method: "eq", args: ["status", "syncing"] },
      { method: "lt", args: ["updated_at", cutoff] },
    ]);
  });

  it("reports nothing to do when no sync is stale", async () => {
    const fake = createFakeSupabase({ respond: () => ok([]) });
    expect(await reconcileStaleSyncs({ db: asDb(fake), connectionId: 5, now: NOW })).toEqual({
      runsFailed: 0,
      connectionReset: false,
    });
  });

  it("propagates database errors", async () => {
    const fake = createFakeSupabase({ respond: () => fail("timeout") });
    await expect(reconcileStaleSyncs({ db: asDb(fake), connectionId: 5, now: NOW })).rejects.toThrow(BookkeepingError);
  });
});
