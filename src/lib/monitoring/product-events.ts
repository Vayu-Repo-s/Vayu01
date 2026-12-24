/**
 * The product events that may be sent to PostHog, and the only properties each
 * may carry. Every value is a fixed word or a flag: nothing a person typed, no
 * id, no name and no number. Add an event or a value here before using it.
 *
 * Pure and dependency-free: it is part of the browser's first script.
 */
import type { LibraryColumnType } from "@/lib/validation/creative-library";
import type { FeedbackKind } from "@/lib/validation/feedback";
import { ALL_WALKTHROUGH_STEPS } from "@/lib/walkthrough/steps";

export const PRODUCT_EVENT_ROLES = ["owner", "admin", "editor"] as const;
export type ProductEventRole = (typeof PRODUCT_EVENT_ROLES)[number];

/** The words each property may hold. */
export const PRODUCT_EVENT_ENUMS = {
  kind: ["bug", "feature", "general"] satisfies FeedbackKind[],
  column_type: ["text", "number", "url", "date", "single_select", "multi_select"] satisfies LibraryColumnType[],
  step: ALL_WALKTHROUGH_STEPS,
  /** Where in the app the action started. */
  source: ["page", "navigation", "walkthrough", "empty_state"],
} as const;

type EnumName = keyof typeof PRODUCT_EVENT_ENUMS;
type FlagName = "has_filters" | "has_search";
type PropertyName = EnumName | FlagName;

/** Properties allowed per event, besides `role` and `route`, which every event may carry. */
export const PRODUCT_EVENTS = {
  workspace_viewed: ["source"],
  creative_library_viewed: ["source"],
  creative_library_column_created: ["column_type"],
  creative_library_tag_created: ["source"],
  creative_library_filtered: ["has_filters", "has_search"],
  ad_assigned: ["source"],
  csv_imported: ["source"],
  meta_sync_started: ["source"],
  feedback_submitted: ["kind"],
  walkthrough_step_completed: ["step"],
  walkthrough_completed: [],
  walkthrough_dismissed: ["step"],
} as const satisfies Record<string, readonly PropertyName[]>;
export type ProductEventName = keyof typeof PRODUCT_EVENTS;

type PropertyValue<P extends PropertyName> = P extends EnumName ? (typeof PRODUCT_EVENT_ENUMS)[P][number] : boolean;

/** One event with its own properties, e.g. `{ event: "feedback_submitted", role, route, kind: "bug" }`. */
export type ProductEvent = {
  [E in ProductEventName]: {
    event: E;
    role?: ProductEventRole;
    /** The current pathname. Only its static segments are sent. */
    route?: string;
  } & { [P in (typeof PRODUCT_EVENTS)[E][number]]?: PropertyValue<P> };
}[ProductEventName];

export function isProductEventName(value: unknown): value is ProductEventName {
  return typeof value === "string" && Object.hasOwn(PRODUCT_EVENTS, value);
}
