import { workspaceVerificationGate } from "../workspace-guard.model";
import {
  WALKTHROUGH_STATUSES,
  WALKTHROUGH_STEPS,
  walkthroughPatchSchema,
  walkthroughSchema,
  type Walkthrough,
  type WalkthroughPatch,
  type WalkthroughRole,
  type WalkthroughStatus,
  type WalkthroughStep,
} from "@/lib/validation/walkthrough";

export {
  WALKTHROUGH_STATUSES,
  WALKTHROUGH_STEPS,
  walkthroughPatchSchema,
  walkthroughSchema,
  type Walkthrough,
  type WalkthroughPatch,
  type WalkthroughRole,
  type WalkthroughStatus,
  type WalkthroughStep,
};

export type WalkthroughStepMeta = {
  title: string;
  description: string;
  href: string;
  actionLabel: string;
};

const MANAGER_STEP_META: Partial<Record<WalkthroughStep, WalkthroughStepMeta>> = {
  connect_data: {
    title: "Connect ad data",
    description: "Link an ad account or upload an Ads Manager CSV export.",
    href: "/settings",
    actionLabel: "Open Data & Settings",
  },
  add_editors: {
    title: "Add editors",
    description: "Invite teammates and set up editor profiles for your team.",
    href: "/team",
    actionLabel: "Open Products & Team",
  },
  assign_ads: {
    title: "Assign ads to editors",
    description: "Match ads to the editors who created them.",
    href: "/assign",
    actionLabel: "Open Assign",
  },
  explore_library: {
    title: "Explore Creative Library",
    description: "Filter creatives, add custom columns, and organize with tags.",
    href: "/creative-library",
    actionLabel: "Open Creative Library",
  },
};

// Strictly non-financial copy and editor-safe routes only.
const EDITOR_STEP_META: Partial<Record<WalkthroughStep, WalkthroughStepMeta>> = {
  view_performance: {
    title: "Check your performance",
    description: "See your scores, videos, and feedback.",
    href: "/my-performance",
    actionLabel: "Open My Performance",
  },
  explore_library: {
    title: "Browse Creative Library",
    description: "Review your creatives, previews, and assigned roles.",
    href: "/creative-library",
    actionLabel: "Open Creative Library",
  },
  manage_tags: {
    title: "Organize with tags & columns",
    description: "Group videos by style or hook type and keep creative notes.",
    href: "/creative-library",
    actionLabel: "Manage tags & columns",
  },
};

export function walkthroughStepMeta(role: WalkthroughRole, step: WalkthroughStep): WalkthroughStepMeta {
  if (role === "editor") {
    return (
      EDITOR_STEP_META[step] ?? {
        title: "Browse Creative Library",
        description: "Review your creatives and organize them with tags.",
        href: "/creative-library",
        actionLabel: "Open Creative Library",
      }
    );
  }
  return (
    MANAGER_STEP_META[step] ?? {
      title: "Explore Creative Library",
      description: "Filter creatives, add custom columns, and organize with tags.",
      href: "/creative-library",
      actionLabel: "Open Creative Library",
    }
  );
}

export function allowedWalkthroughSteps(state: Pick<Walkthrough, "role" | "available_steps">): WalkthroughStep[] {
  const roleSteps = WALKTHROUGH_STEPS[state.role];
  const available = new Set<string>(state.available_steps);
  return roleSteps.filter((step) => available.has(step));
}

export function firstIncompleteStep(state: Walkthrough): WalkthroughStep | undefined {
  const done = new Set<string>(state.completed_steps);
  return allowedWalkthroughSteps(state).find((step) => !done.has(step));
}

/**
 * Builds the full-replacement PATCH payload when toggling one walkthrough step.
 * Automatically transitions status to "completed" when all role steps are done,
 * and back to "active" if unchecking a step from "completed".
 */
export function toggleWalkthroughStep(
  state: Walkthrough,
  step: WalkthroughStep,
): { patch: WalkthroughPatch; completedNow: boolean; newlyDone: boolean } {
  const allowed = allowedWalkthroughSteps(state);
  const done = new Set<WalkthroughStep>(state.completed_steps.filter((s) => allowed.includes(s)));
  const wasDone = done.has(step);
  if (wasDone) done.delete(step);
  else done.add(step);

  const nextCompleted = allowed.filter((s) => done.has(s));
  const completedNow = allowed.length > 0 && nextCompleted.length === allowed.length;
  const status: WalkthroughStatus | undefined = completedNow
    ? "completed"
    : state.status === "completed"
      ? "active"
      : undefined;

  const raw: WalkthroughPatch = {
    completed_steps: nextCompleted,
    ...(status ? { status } : {}),
  };
  const parsed = walkthroughPatchSchema(state.role).parse(raw);
  return { patch: parsed, completedNow, newlyDone: !wasDone };
}

function readErrorMessage(body: unknown, fallback: string): string {
  if (
    body &&
    typeof body === "object" &&
    "error" in body &&
    body.error &&
    typeof body.error === "object" &&
    "message" in body.error &&
    typeof body.error.message === "string"
  ) {
    return body.error.message;
  }
  return fallback;
}

export class WalkthroughApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "WalkthroughApiError";
    this.status = status;
  }
}

export const WALKTHROUGH_NETWORK_ERROR_MESSAGE =
  "Could not reach the server. Check your connection and try again.";

export function walkthroughErrorMessage(err: unknown): string {
  if (err instanceof WalkthroughApiError && err.message) return err.message;
  if (err instanceof TypeError || (err instanceof Error && err.name === "AbortError")) {
    return WALKTHROUGH_NETWORK_ERROR_MESSAGE;
  }
  return "Could not save the walkthrough.";
}

export async function fetchWalkthrough(workspaceId: number, signal?: AbortSignal): Promise<Walkthrough> {
  const response = await fetch(`/api/workspaces/${workspaceId}/walkthrough`, {
    method: "GET",
    signal,
    cache: "no-store",
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new WalkthroughApiError(readErrorMessage(body, "Could not load the walkthrough."), response.status);
  }
  const parsed = walkthroughSchema.safeParse(body);
  if (!parsed.success) {
    throw new WalkthroughApiError("Could not load the walkthrough.", response.status);
  }
  return parsed.data;
}

export async function patchWalkthrough({
  workspaceId,
  role,
  patch,
  signal,
}: {
  workspaceId: number;
  role: WalkthroughRole;
  patch: WalkthroughPatch;
  signal?: AbortSignal;
}): Promise<Walkthrough> {
  const validated = walkthroughPatchSchema(role).parse(patch);
  const verified = await workspaceVerificationGate.waitUntilVerified(signal);
  if (!verified) {
    throw new WalkthroughApiError("Could not verify your active workspace. Reload to continue.", 409);
  }
  const response = await fetch(`/api/workspaces/${workspaceId}/walkthrough`, {
    method: "PATCH",
    signal,
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(validated),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new WalkthroughApiError(readErrorMessage(body, "Could not save the walkthrough."), response.status);
  }
  const parsed = walkthroughSchema.safeParse(body);
  if (!parsed.success) {
    throw new WalkthroughApiError("Could not save the walkthrough.", response.status);
  }
  return parsed.data;
}
