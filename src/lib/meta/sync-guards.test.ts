import { describe, expect, it } from "vitest";
import { evaluateManualSync, MANUAL_SYNC_COOLDOWN_MS, STALE_SYNC_MS, type SyncGateState } from "./sync-guards";

const now = new Date("2026-12-18T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const state = (over: Partial<SyncGateState>): SyncGateState => ({
  status: "ok",
  lastManualSyncAt: null,
  nextSyncAllowedAt: null,
  updatedAt: ago(60 * 60 * 1000),
  ...over,
});

describe("evaluateManualSync", () => {
  it("allows the first manual sync", () => {
    expect(evaluateManualSync({ state: state({ status: "never_synced" }), now })).toEqual({ kind: "allowed" });
  });

  it("enforces the 5-minute cooldown", () => {
    const decision = evaluateManualSync({ state: state({ lastManualSyncAt: ago(60_000) }), now });
    expect(decision).toEqual({ kind: "cooldown", retryAt: new Date(now.getTime() - 60_000 + MANUAL_SYNC_COOLDOWN_MS) });
    expect(evaluateManualSync({ state: state({ lastManualSyncAt: ago(MANUAL_SYNC_COOLDOWN_MS) }), now }).kind).toBe("allowed");
  });

  it("skips only the cooldown while days are missing, and not after a failed sync", () => {
    const recent = { lastManualSyncAt: ago(60_000) };
    const decide = (over: Partial<SyncGateState>) => evaluateManualSync({ state: state({ ...recent, ...over }), now, daysMissing: true }).kind;
    expect(decide({})).toBe("allowed");
    expect(decide({ nextSyncAllowedAt: new Date(now.getTime() + 60_000) })).toBe("throttled");
    expect(decide({ status: "syncing", updatedAt: ago(60_000) })).toBe("in_progress");
    expect(decide({ status: "error" })).toBe("cooldown");
    expect(decide({ status: "error", lastManualSyncAt: ago(MANUAL_SYNC_COOLDOWN_MS) })).toBe("allowed");
  });

  it("respects Meta backoff", () => {
    const retryAt = new Date(now.getTime() + 10 * 60_000);
    expect(evaluateManualSync({ state: state({ status: "delayed", nextSyncAllowedAt: retryAt }), now })).toEqual({ kind: "throttled", retryAt });
    expect(evaluateManualSync({ state: state({ status: "delayed", nextSyncAllowedAt: ago(1) }), now }).kind).toBe("allowed");
  });

  it("blocks overlapping runs but recovers from a stale one", () => {
    expect(evaluateManualSync({ state: state({ status: "syncing", updatedAt: ago(60_000) }), now }).kind).toBe("in_progress");
    expect(evaluateManualSync({ state: state({ status: "syncing", updatedAt: ago(STALE_SYNC_MS) }), now }).kind).toBe("allowed");
  });
});
