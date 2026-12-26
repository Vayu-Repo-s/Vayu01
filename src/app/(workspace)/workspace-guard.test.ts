import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  broadcastWorkspaceChange,
  claimAutoReloadSlot,
  clearAutoReloadGuard,
  createSelectionVerifier,
  createVerificationGate,
  evaluateSelectionCheck,
  nextNavVerificationStatus,
  subscribeWorkspaceChange,
  WORKSPACE_SYNC_STORAGE_KEY,
  type WorkspaceSyncEvent,
} from "./workspace-guard.model";
import {
  fetchWorkspacesList,
  parseWorkspacesListResponse,
  type WorkspacesListResult,
} from "./workspace-switcher.model";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("evaluateSelectionCheck", () => {
  it("returns ok when rendered workspace and role still match server selection", () => {
    expect(
      evaluateSelectionCheck({
        renderedWorkspaceId: 6,
        renderedRole: "owner",
        result: {
          kind: "ok",
          workspaces: [{ id: 6, name: "Brand A", role: "owner" }],
          selectedWorkspaceId: 6,
        },
      }),
    ).toEqual({ kind: "ok" });
  });

  it("navigates to /login on 401 and /onboarding when membership is revoked", () => {
    expect(
      evaluateSelectionCheck({
        renderedWorkspaceId: 6,
        renderedRole: "owner",
        result: { kind: "unauthorized" },
      }),
    ).toEqual({ kind: "navigate", destination: "/login", reason: "signed_out" });

    expect(
      evaluateSelectionCheck({
        renderedWorkspaceId: 6,
        renderedRole: "owner",
        result: { kind: "ok", workspaces: [], selectedWorkspaceId: null },
      }),
    ).toEqual({ kind: "navigate", destination: "/onboarding", reason: "no_workspace" });
  });

  it("navigates to the chooser when several workspaces are left and none is selected", () => {
    expect(
      evaluateSelectionCheck({
        renderedWorkspaceId: 6,
        renderedRole: "owner",
        result: {
          kind: "ok",
          workspaces: [
            { id: 6, name: "Brand A", role: "owner" },
            { id: 28, name: "Brand B", role: "editor" },
          ],
          selectedWorkspaceId: null,
        },
      }),
    ).toEqual({ kind: "navigate", destination: "/select-workspace", reason: "choose_workspace" });
  });

  it("navigates to the new workspace destination on cross-tab switch or role change", () => {
    expect(
      evaluateSelectionCheck({
        renderedWorkspaceId: 6,
        renderedRole: "owner",
        result: {
          kind: "ok",
          workspaces: [
            { id: 6, name: "Brand A", role: "owner" },
            { id: 28, name: "Brand B", role: "editor" },
          ],
          selectedWorkspaceId: 28,
        },
      }),
    ).toEqual({
      kind: "navigate",
      destination: "/my-performance",
      reason: "workspace_changed",
    });

    expect(
      evaluateSelectionCheck({
        renderedWorkspaceId: 6,
        renderedRole: "admin",
        result: {
          kind: "ok",
          workspaces: [{ id: 6, name: "Brand A", role: "editor" }],
          selectedWorkspaceId: 6,
        },
      }),
    ).toEqual({
      kind: "navigate",
      destination: "/my-performance",
      reason: "role_changed",
    });
  });

  it("fails closed with explicit unverified on 5xx, malformed, or error results", () => {
    expect(
      evaluateSelectionCheck({
        renderedWorkspaceId: 6,
        renderedRole: "owner",
        result: { kind: "error" },
      }),
    ).toEqual({ kind: "unverified" });

    expect(
      evaluateSelectionCheck({
        renderedWorkspaceId: 6,
        renderedRole: "owner",
        result: parseWorkspacesListResponse(500, { error: "internal" }),
      }),
    ).toEqual({ kind: "unverified" });

    expect(
      evaluateSelectionCheck({
        renderedWorkspaceId: 6,
        renderedRole: "owner",
        result: parseWorkspacesListResponse(200, { workspaces: "malformed" }),
      }),
    ).toEqual({ kind: "unverified" });
  });
});

describe("nextNavVerificationStatus", () => {
  it("blocks pending navigation on unverified/ignored and unlocks only on ok", () => {
    expect(
      nextNavVerificationStatus("pending", { kind: "unverified", reason: "error" }),
    ).toBe("unverified");
    expect(
      nextNavVerificationStatus("pending", { kind: "unverified", reason: "timeout" }),
    ).toBe("unverified");
    expect(nextNavVerificationStatus("pending", { kind: "ignored" })).toBe("pending");
    expect(
      nextNavVerificationStatus("pending", {
        kind: "reload_blocked",
        destination: "/",
      }),
    ).toBe("pending");
    expect(nextNavVerificationStatus("pending", { kind: "ok" })).toBe("verified");
    expect(nextNavVerificationStatus("unverified", { kind: "ok" })).toBe("verified");
  });

  it("preserves existing verified state on focus/visibility failures", () => {
    expect(
      nextNavVerificationStatus("verified", { kind: "unverified", reason: "error" }),
    ).toBe("verified");
    expect(
      nextNavVerificationStatus("verified", { kind: "unverified", reason: "timeout" }),
    ).toBe("verified");
    expect(nextNavVerificationStatus("verified", { kind: "ignored" })).toBe("verified");
  });
});

describe("reload-loop guard", () => {
  it("caps automatic reloads within the window and resets after expiry or clear", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: storage.get.bind(storage),
        setItem: storage.set.bind(storage),
        removeItem: storage.delete.bind(storage),
      },
    });

    expect(claimAutoReloadSlot(1_000)).toBe(true);
    expect(claimAutoReloadSlot(2_000)).toBe(true);
    expect(claimAutoReloadSlot(3_000)).toBe(false);

    // After the 10s window elapses, auto-reload is allowed again.
    expect(claimAutoReloadSlot(12_000)).toBe(true);

    clearAutoReloadGuard();
    expect(claimAutoReloadSlot(12_100)).toBe(true);
  });

  it("recovers safely from corrupted storage entries", () => {
    const storage = new Map<string, string>([["vayu.workspace-reload-guard", "{bad json"]]);
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: storage.get.bind(storage),
        setItem: storage.set.bind(storage),
        removeItem: storage.delete.bind(storage),
      },
    });
    expect(claimAutoReloadSlot(1_000)).toBe(true);
  });
});

describe("createSelectionVerifier", () => {
  it("fails closed without clearing reload guard on 500, network failure, and malformed payload, then recovers on retry", async () => {
    const clearReloadGuard = vi.fn();
    let attempt = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ error: "server_error" }), { status: 500 });
        }
        if (attempt === 2) {
          throw new TypeError("Failed to fetch");
        }
        if (attempt === 3) {
          return new Response("not-json{{{", { status: 200 });
        }
        return new Response(
          JSON.stringify({
            workspaces: [{ id: 6, name: "Brand A", role: "owner" }],
            selected_workspace_id: 6,
          }),
          { status: 200 },
        );
      }),
    );

    const verifier = createSelectionVerifier({
      renderedWorkspaceId: 6,
      renderedRole: "owner",
      fetchList: fetchWorkspacesList,
      clearReloadGuard,
    });

    expect(await verifier.verify({ force: true })).toEqual({
      kind: "unverified",
      reason: "error",
    });
    expect(await verifier.verify({ force: true })).toEqual({
      kind: "unverified",
      reason: "error",
    });
    expect(await verifier.verify({ force: true })).toEqual({
      kind: "unverified",
      reason: "error",
    });
    expect(clearReloadGuard).not.toHaveBeenCalled();

    // Retry succeeds -> returns ok and clears reload guard.
    expect(await verifier.verify({ force: true })).toEqual({ kind: "ok" });
    expect(clearReloadGuard).toHaveBeenCalledTimes(1);
  });

  it("enforces bounded timeout, aborts the hung request, ignores late response, and never clears guard on timeout", async () => {
    vi.useFakeTimers();
    const clearReloadGuard = vi.fn();
    const capturedSignals: AbortSignal[] = [];
    const lateResolvers: Array<(value: WorkspacesListResult) => void> = [];

    const verifier = createSelectionVerifier({
      renderedWorkspaceId: 6,
      renderedRole: "owner",
      fetchList: (signal) => {
        capturedSignals.push(signal);
        return new Promise<WorkspacesListResult>((resolve) => {
          lateResolvers.push(resolve);
        });
      },
      clearReloadGuard,
      timeoutMs: 250,
    });

    const pending = verifier.verify({ force: true });
    await vi.advanceTimersByTimeAsync(250);

    expect(await pending).toEqual({ kind: "unverified", reason: "timeout" });
    expect(capturedSignals[0]?.aborted).toBe(true);
    expect(clearReloadGuard).not.toHaveBeenCalled();

    // Late resolution after timeout must not clear reload guard or affect anything.
    lateResolvers[0]?.({
      kind: "ok",
      workspaces: [{ id: 6, name: "Brand A", role: "owner" }],
      selectedWorkspaceId: 6,
    });
    await Promise.resolve();
    expect(clearReloadGuard).not.toHaveBeenCalled();
  });

  it("throttles non-forced checks but always runs forced checks (pathname/realtime/bfcache)", async () => {
    let clock = 5_000;
    const fetchList = vi.fn(
      async (): Promise<WorkspacesListResult> => ({
        kind: "ok",
        workspaces: [{ id: 6, name: "Brand A", role: "owner" }],
        selectedWorkspaceId: 6,
      }),
    );
    const verifier = createSelectionVerifier({
      renderedWorkspaceId: 6,
      renderedRole: "owner",
      fetchList,
      clearReloadGuard: () => {},
      now: () => clock,
    });

    expect(await verifier.verify()).toEqual({ kind: "ok" });
    clock += 200;
    expect(await verifier.verify()).toEqual({ kind: "ignored" });
    expect(fetchList).toHaveBeenCalledTimes(1);

    // Forced check bypasses throttle (e.g. soft navigation pathname change).
    expect(await verifier.verify({ force: true })).toEqual({ kind: "ok" });
    expect(fetchList).toHaveBeenCalledTimes(2);
  });

  it("aborts and ignores stale out-of-order responses when a newer check starts", async () => {
    const signals: AbortSignal[] = [];
    const resolvers: Array<(value: WorkspacesListResult) => void> = [];
    const fetchList = vi.fn(
      (signal: AbortSignal) =>
        new Promise<WorkspacesListResult>((resolve) => {
          signals.push(signal);
          resolvers.push(resolve);
        }),
    );
    const verifier = createSelectionVerifier({
      renderedWorkspaceId: 6,
      renderedRole: "owner",
      fetchList,
      claimReloadSlot: () => true,
      clearReloadGuard: () => {},
    });

    const first = verifier.verify({ force: true });
    const second = verifier.verify({ force: true });

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    // Older response resolves late with "ok" — must be ignored, not approve a stale navigation.
    resolvers[0]?.({
      kind: "ok",
      workspaces: [{ id: 6, name: "Brand A", role: "owner" }],
      selectedWorkspaceId: 6,
    });
    // Newer response reports a cross-tab switch to Brand B.
    resolvers[1]?.({
      kind: "ok",
      workspaces: [
        { id: 6, name: "Brand A", role: "owner" },
        { id: 28, name: "Brand B", role: "editor" },
      ],
      selectedWorkspaceId: 28,
    });

    expect(await first).toEqual({ kind: "ignored" });
    expect(await second).toEqual({
      kind: "navigate",
      destination: "/my-performance",
      mode: "assign",
    });
  });

  it("blocks automatic reload once the reload-loop guard trips and uses replace on 401", async () => {
    let slots = 1;
    const verifier = createSelectionVerifier({
      renderedWorkspaceId: 6,
      renderedRole: "owner",
      fetchList: async () => ({
        kind: "ok",
        workspaces: [
          { id: 6, name: "Brand A", role: "owner" },
          { id: 28, name: "Brand B", role: "owner" },
        ],
        selectedWorkspaceId: 28,
      }),
      claimReloadSlot: () => {
        if (slots <= 0) return false;
        slots -= 1;
        return true;
      },
      clearReloadGuard: () => {},
    });

    expect(await verifier.verify({ force: true })).toEqual({
      kind: "navigate",
      destination: "/",
      mode: "assign",
    });
    expect(await verifier.verify({ force: true })).toEqual({
      kind: "reload_blocked",
      destination: "/",
    });

    const signedOutVerifier = createSelectionVerifier({
      renderedWorkspaceId: 6,
      renderedRole: "owner",
      fetchList: async () => ({ kind: "unauthorized" }),
    });
    expect(await signedOutVerifier.verify({ force: true })).toEqual({
      kind: "navigate",
      destination: "/login",
      mode: "replace",
    });
  });
});

describe("cross-tab workspace sync & verification gate", () => {
  it("broadcasts workspace switches across tabs via BroadcastChannel and localStorage fallback with deduplication", () => {
    const channels = new Set<{ onmessage: ((ev: { data: unknown }) => void) | null }>();
    class FakeBroadcastChannel {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      constructor() {
        channels.add(this);
      }
      postMessage(data: unknown) {
        for (const ch of channels) {
          if (ch !== this) ch.onmessage?.({ data });
        }
      }
      close() {
        channels.delete(this);
      }
    }

    const storageTarget = new EventTarget();
    const localStorage = {
      setItem: (key: string, value: string) => {
        const event = new Event("storage") as StorageEvent;
        Object.defineProperty(event, "key", { value: key });
        Object.defineProperty(event, "newValue", { value });
        storageTarget.dispatchEvent(event);
      },
    };

    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
    vi.stubGlobal("window", Object.assign(storageTarget, { localStorage }));

    const received: WorkspaceSyncEvent[] = [];
    const unsubscribe = subscribeWorkspaceChange((event) => received.push(event));

    broadcastWorkspaceChange({
      kind: "workspace_switched",
      workspaceId: 28,
      role: "editor",
      destination: "/my-performance",
    });

    // Delivered once even though both BroadcastChannel and localStorage fired.
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      kind: "workspace_switched",
      workspaceId: 28,
      role: "editor",
      destination: "/my-performance",
    });

    // Ignores unrelated storage keys.
    localStorage.setItem("other-key", JSON.stringify({ kind: "signed_out", nonce: "x" }));
    expect(received).toHaveLength(1);

    broadcastWorkspaceChange({ kind: "workspace_removed", workspaceId: 28 });
    expect(received).toHaveLength(2);
    expect(received[1]).toMatchObject({ kind: "workspace_removed", workspaceId: 28 });
    localStorage.setItem(WORKSPACE_SYNC_STORAGE_KEY, JSON.stringify({
      kind: "workspace_removed", workspaceId: 0, nonce: "invalid",
    }));
    expect(received).toHaveLength(2);

    // Works via storage fallback even when BroadcastChannel is unavailable.
    vi.stubGlobal("BroadcastChannel", undefined);
    const fallbackReceived: WorkspaceSyncEvent[] = [];
    const unsubFallback = subscribeWorkspaceChange((event) => fallbackReceived.push(event));
    broadcastWorkspaceChange({ kind: "signed_out" });
    expect(fallbackReceived).toHaveLength(1);
    expect(fallbackReceived[0]?.kind).toBe("signed_out");
    broadcastWorkspaceChange({ kind: "workspace_removed", workspaceId: 28 });
    expect(fallbackReceived[1]).toMatchObject({ kind: "workspace_removed", workspaceId: 28 });
    expect(WORKSPACE_SYNC_STORAGE_KEY).toBe("vayu.workspace-sync-event");

    unsubscribe();
    unsubFallback();
  });

  it("gates mutations while verification is pending and fails closed on mismatch or abort", async () => {
    const gate = createVerificationGate();
    expect(await gate.waitUntilVerified()).toBe(true);

    let resolveCheck!: (ok: boolean) => void;
    gate.markPending(new Promise<boolean>((resolve) => { resolveCheck = resolve; }));
    expect(gate.getState()).toBe("pending");

    const waiting = gate.waitUntilVerified();
    const abortController = new AbortController();
    const abortedWait = gate.waitUntilVerified(abortController.signal);
    abortController.abort();
    expect(await abortedWait).toBe(false);

    resolveCheck(true);
    expect(await waiting).toBe(true);
    expect(gate.getState()).toBe("verified");

    gate.markBlocked();
    expect(await gate.waitUntilVerified()).toBe(false);
  });

  it("renders workspace pages non-blockingly on nav with zero Checking workspace… fallbacks", () => {
    const shellSource = readFileSync(new URL("./shell.tsx", import.meta.url), "utf8");
    expect(shellSource).not.toContain("Checking workspace…");
    expect(shellSource).toContain("mismatchNavigating");
    expect(shellSource).toContain("workspaceVerificationGate.markPending");
    expect(shellSource).toContain("subscribeWorkspaceChange");

    const root = path.resolve(process.cwd(), "src/app/(workspace)");
    const tsxFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".tsx")) tsxFiles.push(full);
      }
    };
    walk(root);
    expect(tsxFiles.length).toBeGreaterThan(0);
    for (const file of tsxFiles) {
      expect(readFileSync(file, "utf8"), file).not.toContain("Checking workspace…");
    }
  });
});
