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
