import { z } from "zod";
import type { WorkspaceRole } from "@/lib/api/http";
import { beginRequest, type ActiveRequest } from "@/lib/request-lifecycle";
import {
  fetchWorkspacesList,
  workspaceSwitchDestination,
  type WorkspacesListResult,
} from "./workspace-switcher.model";

const RELOAD_GUARD_KEY = "vayu.workspace-reload-guard";
const RELOAD_WINDOW_MS = 10_000;
const MAX_RELOADS_IN_WINDOW = 2;
export const SELECTION_VERIFY_TIMEOUT_MS = 8_000;
export const PENDING_NAV_DEADLINE_MS = 10_000;
export const WORKSPACE_SYNC_CHANNEL = "vayu.workspace-sync";
export const WORKSPACE_SYNC_STORAGE_KEY = "vayu.workspace-sync-event";

const workspaceSyncEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("workspace_switched"),
    workspaceId: z.number().int().positive(),
    role: z.enum(["owner", "admin", "editor"]),
    destination: z.string().min(1),
    nonce: z.string().min(1),
  }),
  z.object({
    kind: z.literal("workspace_removed"),
    workspaceId: z.number().int().positive(),
    nonce: z.string().min(1),
  }),
  z.object({
    kind: z.literal("signed_out"),
    nonce: z.string().min(1),
  }),
]);

export type WorkspaceSyncEvent = z.infer<typeof workspaceSyncEventSchema>;

type WorkspaceSyncInput =
  | {
      kind: "workspace_switched";
      workspaceId: number;
      role: WorkspaceRole;
      destination: string;
    }
  | { kind: "workspace_removed"; workspaceId: number }
  | { kind: "signed_out" };

function nextSyncNonce(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Broadcasts a workspace switch, last-workspace removal or sign-out to other tabs in the same browser
 * via BroadcastChannel with a localStorage storage-event fallback.
 */
export function broadcastWorkspaceChange(input: WorkspaceSyncInput): void {
  const event: WorkspaceSyncEvent = { ...input, nonce: nextSyncNonce() };
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(WORKSPACE_SYNC_CHANNEL);
      channel.postMessage(event);
      channel.close();
    }
  } catch {
    // Fall through to localStorage fallback.
  }
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(WORKSPACE_SYNC_STORAGE_KEY, JSON.stringify(event));
    }
  } catch {
    // Ignore restricted storage contexts.
  }
}

/**
 * Subscribes to cross-tab workspace switches, removals and sign-out events via both
 * BroadcastChannel and localStorage `storage` events, deduplicating by nonce.
 */
export function subscribeWorkspaceChange(
  onEvent: (event: WorkspaceSyncEvent) => void,
): () => void {
  const seen = new Set<string>();
  const deliver = (raw: unknown) => {
    const parsed = workspaceSyncEventSchema.safeParse(raw);
    if (!parsed.success) return;
    if (seen.has(parsed.data.nonce)) return;
    seen.add(parsed.data.nonce);
    if (seen.size > 50) {
      const first = seen.values().next().value;
      if (first !== undefined) seen.delete(first);
    }
    onEvent(parsed.data);
  };

  let channel: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel(WORKSPACE_SYNC_CHANNEL);
      channel.onmessage = (message) => deliver(message.data);
    }
  } catch {
    channel = null;
  }

  const handleStorage = (event: StorageEvent) => {
    if (event.key !== WORKSPACE_SYNC_STORAGE_KEY || !event.newValue) return;
    try {
      deliver(JSON.parse(event.newValue));
    } catch {
      // Ignore malformed storage payloads.
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", handleStorage);
  }

  return () => {
    if (channel) {
      channel.onmessage = null;
      channel.close();
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", handleStorage);
    }
  };
}

export type VerificationGateState = "verified" | "pending" | "blocked";

/**
 * Gates workspace mutations while non-blocking navigation verification is in
 * flight so writes never execute against a mismatched or unverified workspace.
 */
export function createVerificationGate() {
  let state: VerificationGateState = "verified";
  let inflight: Promise<boolean> | null = null;
  let seq = 0;

  return {
    getState(): VerificationGateState {
      return state;
    },
    markPending(promise: Promise<boolean>): void {
      const current = ++seq;
      state = "pending";
      const tracked = promise.then(
        (ok) => {
          if (seq === current) {
            state = ok ? "verified" : "blocked";
            inflight = null;
          }
          return ok;
        },
        () => {
          if (seq === current) {
            state = "blocked";
            inflight = null;
          }
          return false;
        },
      );
      inflight = tracked;
    },
    markVerified(): void {
      seq += 1;
      state = "verified";
      inflight = null;
    },
    markBlocked(): void {
      seq += 1;
      state = "blocked";
      inflight = null;
    },
    async waitUntilVerified(signal?: AbortSignal): Promise<boolean> {
      if (signal?.aborted) return false;
      if (state === "verified") return true;
      if (state === "blocked" || !inflight) return false;
      if (!signal) return inflight;
      return new Promise<boolean>((resolve) => {
        const onAbort = () => resolve(false);
        signal.addEventListener("abort", onAbort, { once: true });
        inflight!.then(
          (ok) => {
            signal.removeEventListener("abort", onAbort);
            resolve(!signal.aborted && ok);
          },
          () => {
            signal.removeEventListener("abort", onAbort);
            resolve(false);
          },
        );
      });
    },
  };
}

export const workspaceVerificationGate = createVerificationGate();

const reloadGuardSchema = z.object({
  count: z.number().int().nonnegative(),
  windowStart: z.number().finite(),
});

export type SelectionCheckAction =
  | { kind: "ok" }
  | { kind: "unverified" }
  | {
      kind: "navigate";
      destination: string;
      reason: "signed_out" | "no_workspace" | "choose_workspace" | "workspace_changed" | "role_changed";
    };

export function evaluateSelectionCheck({
  renderedWorkspaceId,
  renderedRole,
  result,
}: {
  renderedWorkspaceId: number;
  renderedRole: WorkspaceRole;
  result: WorkspacesListResult;
}): SelectionCheckAction {
  if (result.kind === "unauthorized") {
    return { kind: "navigate", destination: "/login", reason: "signed_out" };
  }
  if (result.kind === "error") {
    return { kind: "unverified" };
  }
  // Another tab signed in again: several workspaces, and none picked yet.
  if (result.selectedWorkspaceId === null && result.workspaces.length > 1) {
    return { kind: "navigate", destination: "/select-workspace", reason: "choose_workspace" };
  }
  if (result.selectedWorkspaceId === null) {
    return { kind: "navigate", destination: "/onboarding", reason: "no_workspace" };
  }
  const selected = result.workspaces.find((w) => w.id === result.selectedWorkspaceId);
  if (!selected) {
    return { kind: "navigate", destination: "/onboarding", reason: "no_workspace" };
  }
  if (selected.id !== renderedWorkspaceId) {
    return {
      kind: "navigate",
      destination: workspaceSwitchDestination(selected.role),
      reason: "workspace_changed",
    };
  }
  if (selected.role !== renderedRole) {
    return {
      kind: "navigate",
      destination: workspaceSwitchDestination(selected.role),
      reason: "role_changed",
    };
  }
  return { kind: "ok" };
}

/**
 * Guard automatic full reloads against infinite loops (e.g. if cookies are
 * blocked or bouncing between tabs). Returns true and records the attempt if
 * an automatic reload is allowed; returns false when the caller should stop
 * auto-reloading and show a manual reload prompt instead.
 */
export function claimAutoReloadSlot(now: number = Date.now()): boolean {
  try {
    const raw = window.sessionStorage.getItem(RELOAD_GUARD_KEY);
    let count = 0;
    let windowStart = now;
    if (raw) {
      const parsed = reloadGuardSchema.safeParse(JSON.parse(raw));
      if (parsed.success && now - parsed.data.windowStart < RELOAD_WINDOW_MS) {
        count = parsed.data.count;
        windowStart = parsed.data.windowStart;
      }
    }
    if (count >= MAX_RELOADS_IN_WINDOW) return false;
    window.sessionStorage.setItem(
      RELOAD_GUARD_KEY,
      JSON.stringify({ count: count + 1, windowStart }),
    );
    return true;
  } catch {
    // If sessionStorage is unavailable, allow one reload rather than silently rendering mismatched data.
    return true;
  }
}

export function clearAutoReloadGuard(): void {
  try {
    window.sessionStorage.removeItem(RELOAD_GUARD_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export type SelectionVerificationOutcome =
  | { kind: "ok" }
  | { kind: "unverified"; reason: "error" | "timeout" }
  | { kind: "ignored" }
  | { kind: "navigate"; destination: string; mode: "replace" | "assign" }
  | { kind: "reload_blocked"; destination: string };

export type NavVerificationStatus = "verified" | "pending" | "unverified";

/**
 * Computes the next navigation verification status from a selection check outcome.
 * - Pending navigation only unlocks on explicit "ok", moves to "unverified" (with Retry)
 *   on failure/timeout, and stays blocked on ignored/navigate/reload_blocked.
 * - Already-verified pages preserve their state on transient focus/visibility failures.
 */
export function nextNavVerificationStatus(
  current: NavVerificationStatus,
  outcome: SelectionVerificationOutcome,
): NavVerificationStatus {
  if (outcome.kind === "ok") return "verified";
  if (outcome.kind === "unverified") {
    return current === "pending" ? "unverified" : current;
  }
  return current;
}

/**
 * Coordinates workspace/role verification across pathname changes, focus/visibility
 * checks, and realtime refresh callbacks. Fails closed ("unverified") on 5xx,
 * network errors, malformed responses, or timeout; never clears reload guards on
 * failure; and ignores aborted or out-of-order late responses.
 */
export function createSelectionVerifier({
  renderedWorkspaceId,
  renderedRole,
  fetchList = fetchWorkspacesList,
  claimReloadSlot = claimAutoReloadSlot,
  clearReloadGuard = clearAutoReloadGuard,
  now = () => Date.now(),
  throttleMs = 1_000,
  timeoutMs = SELECTION_VERIFY_TIMEOUT_MS,
}: {
  renderedWorkspaceId: number;
  renderedRole: WorkspaceRole;
  fetchList?: (signal: AbortSignal) => Promise<WorkspacesListResult>;
  claimReloadSlot?: () => boolean;
  clearReloadGuard?: () => void;
  now?: () => number;
  throttleMs?: number;
  timeoutMs?: number;
}) {
  let activeRequest: ActiveRequest | null = null;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;
  let seq = 0;
  let lastCheckAt = 0;

  function cancelActive() {
    if (activeTimer !== null) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    activeRequest?.abort();
    activeRequest = null;
  }

  return {
    abort() {
      seq += 1;
      cancelActive();
    },
    async verify({
      force = false,
    }: { force?: boolean } = {}): Promise<SelectionVerificationOutcome> {
      const currentNow = now();
      if (!force && lastCheckAt > 0 && currentNow - lastCheckAt < throttleMs) {
        return { kind: "ignored" };
      }
      lastCheckAt = currentNow;

      cancelActive();
      const request = beginRequest();
      activeRequest = request;
      const requestSeq = ++seq;
      let timedOut = false;
      let timeoutId: ReturnType<typeof setTimeout> | null = null;

      const timeoutPromise =
        timeoutMs > 0
          ? new Promise<never>((_, reject) => {
              timeoutId = setTimeout(() => {
                timedOut = true;
                request.abort();
                reject(new Error("workspace_selection_timeout"));
              }, timeoutMs);
              activeTimer = timeoutId;
            })
          : null;

      try {
        const result = timeoutPromise
          ? await Promise.race([fetchList(request.signal), timeoutPromise])
          : await fetchList(request.signal);
        if (request.signal.aborted || requestSeq !== seq) {
          return { kind: "ignored" };
        }
        const action = evaluateSelectionCheck({
          renderedWorkspaceId,
          renderedRole,
          result,
        });
        if (action.kind === "unverified") {
          return { kind: "unverified", reason: "error" };
        }
        if (action.kind === "navigate") {
          if (action.reason === "signed_out") {
            return {
              kind: "navigate",
              destination: action.destination,
              mode: "replace",
            };
          }
          if (claimReloadSlot()) {
            return {
              kind: "navigate",
              destination: action.destination,
              mode: "assign",
            };
          }
          return { kind: "reload_blocked", destination: action.destination };
        }
        clearReloadGuard();
        return { kind: "ok" };
      } catch {
        if (timedOut && requestSeq === seq) {
          return { kind: "unverified", reason: "timeout" };
        }
        if (request.signal.aborted || requestSeq !== seq) {
          return { kind: "ignored" };
        }
        return { kind: "unverified", reason: "error" };
      } finally {
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          if (activeTimer === timeoutId) activeTimer = null;
        }
        request.finish();
        if (activeRequest === request) activeRequest = null;
      }
    },
  };
}
