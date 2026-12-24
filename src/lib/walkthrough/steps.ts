/**
 * The first-time walkthrough's steps per role, in the order they are shown.
 * Pure and dependency-free: the browser's analytics allowlist uses it too.
 * The CHECK on workspace_walkthrough_state.completed_steps lists the same keys.
 */
const MANAGER_STEPS = ["connect_data", "add_editors", "assign_ads", "explore_library"] as const;
const EDITOR_STEPS = ["view_performance", "explore_library", "manage_tags"] as const;

export type WalkthroughStep = (typeof MANAGER_STEPS)[number] | (typeof EDITOR_STEPS)[number];
export type WalkthroughRole = "owner" | "admin" | "editor";

export const WALKTHROUGH_STEPS: Record<WalkthroughRole, readonly WalkthroughStep[]> = {
  owner: MANAGER_STEPS,
  admin: MANAGER_STEPS,
  editor: EDITOR_STEPS,
};

export const ALL_WALKTHROUGH_STEPS: readonly WalkthroughStep[] = [...new Set([...MANAGER_STEPS, ...EDITOR_STEPS])];

export const WALKTHROUGH_STATUSES = ["active", "completed", "dismissed"] as const;
export type WalkthroughStatus = (typeof WALKTHROUGH_STATUSES)[number];
