import "server-only";
import type { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, writeErrorResponse } from "@/lib/api/http";
import { editorRoleSchema } from "@/lib/connect/links";
import { Constants, type Database } from "@/lib/supabase/database.types";
import { httpsUrlSchema } from "@/lib/validation/https-url";

/**
 * Briefs (Section 7, migration 20261219052038_operations_briefs).
 *
 * Owner/Admin create a brief and edit its metadata (title, brief_url, notes,
 * due_at) with plain table writes under RLS. Every status change goes through
 * the transition_brief RPC, which checks who may take each step; a database
 * trigger enforces the state machine for every writer.
 *
 * Migration 20261220191523 adds briefs.source: an editor can also hand in a
 * finished video nobody assigned (submit_editor_brief, source
 * "editor_submitted"), which starts waiting_for_review and is reviewed like
 * any other brief.
 */

export type BriefStatus = Database["public"]["Enums"]["brief_status"];
export type BriefAction = Database["public"]["Enums"]["brief_action"];
export type BriefSource = Database["public"]["Enums"]["brief_source"];

export const BRIEF_COLUMNS =
  "id, workspace_id, editor_id, product_id, role, title, brief_url, notes, due_at, status, assigned_at, accepted_at, first_submitted_at, last_submitted_at, last_submitted_by, approved_at, cancelled_at, drive_url, revision_count, source, created_by, created_at, updated_at";

export const REVISION_COLUMNS = "id, brief_id, round_number, feedback, requested_at, requested_by, submitted_at, submitted_by, drive_url";

export const briefStatusSchema = z.enum(Constants.public.Enums.brief_status);
export const briefSourceSchema = z.enum(Constants.public.Enums.brief_source);

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const MAX_TEXT = 5000;

/** Shared with the editor avatar link; mirrors private.is_https_url. */
export { httpsUrlSchema };

const title = z.string().trim().min(1, "must not be empty").max(200, "must be at most 200 characters");
const notes = z.string().max(MAX_TEXT, `must be at most ${MAX_TEXT} characters`);
const dueAt = z.iso.datetime({ offset: true });

export const createBriefSchema = z.strictObject({
  editor_id: id,
  product_id: id,
  role: editorRoleSchema,
  title,
  brief_url: httpsUrlSchema.nullable().optional(),
  notes: notes.nullable().optional(),
  due_at: dueAt.nullable().optional(),
});

/** Metadata only. editor_id, product_id, role and status can't change here. */
export const patchBriefSchema = z
  .strictObject({
    title,
    brief_url: httpsUrlSchema.nullable(),
    notes: notes.nullable(),
    due_at: dueAt.nullable(),
  })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, "Send at least one field to change.");

const noNul = (value: string) => !value.includes("\u0000");
const NO_NUL = "must not contain NUL characters";

/**
 * POST /briefs/submit: an editor hands in a finished video that no admin
 * assigned (submit_editor_brief). Same title and notes caps as an assigned
 * brief; NUL can't be stored in Postgres text, so it is refused up front.
 * An empty or blank notes value is stored as NULL.
 */
export const submitEditorBriefSchema = z.strictObject({
  product_id: id,
  role: editorRoleSchema,
  title: title.refine(noNul, NO_NUL),
  drive_url: httpsUrlSchema,
  notes: notes
    .refine(noNul, NO_NUL)
    .nullable()
    .optional()
    .transform((value) => (value === undefined || value === null || value.trim() === "" ? null : value)),
});
export type SubmitEditorBrief = z.infer<typeof submitEditorBriefSchema>;

/** The submit_editor_brief arguments for a validated body. */
export function submitEditorBriefArgs({
  workspaceId,
  body,
}: {
  workspaceId: number;
  body: SubmitEditorBrief;
}): Database["public"]["Functions"]["submit_editor_brief"]["Args"] {
  const base = {
    p_workspace_id: workspaceId,
    p_product_id: body.product_id,
    p_role: body.role,
    p_title: body.title,
    p_drive_url: body.drive_url,
  };
  return body.notes === null ? base : { ...base, p_notes: body.notes };
}

/**
 * GET /briefs/options: the product picker. Exactly id, name and is_active;
 * a strict object, so a financial column (or any other key) the RPC ever
 * returned would fail the parse instead of reaching an editor.
 */
export const productOptionSchema = z.strictObject({
  id,
  name: z.string(),
  is_active: z.boolean(),
});
export const productOptionsSchema = z.array(productOptionSchema);
export type ProductOption = z.infer<typeof productOptionSchema>;

const empty = z.strictObject({});
const submitBody = z.strictObject({ drive_url: httpsUrlSchema });
const revisionBody = z.strictObject({
  feedback: z
    .string()
    .trim()
    .max(MAX_TEXT, `must be at most ${MAX_TEXT} characters`)
    .nullable()
    .optional()
    .transform((value) => (value === undefined || value === null || value === "" ? null : value)),
});

/** The URL segment of each transition endpoint. A Map, so no path can resolve an Object.prototype key. */
const ACTION_PATHS: ReadonlyMap<string, BriefAction> = new Map([
  ["accept", "accept"],
  ["submit", "submit"],
  ["request-revision", "request_revision"],
  ["approve", "approve"],
  ["cancel", "cancel"],
]);

export function actionFromPath(segment: string): BriefAction | null {
  return ACTION_PATHS.get(segment) ?? null;
}

export type Transition =
  | { kind: "accept" }
  | { kind: "submit"; driveUrl: string }
  | { kind: "request_revision"; feedback: string | null }
  | { kind: "approve" }
  | { kind: "cancel" };

/** The body each action takes: submit needs the Drive link, request-revision takes optional feedback, the rest take nothing. */
export function transitionSchema(action: BriefAction): z.ZodType<Transition> {
  switch (action) {
    case "accept":
      return empty.transform((): Transition => ({ kind: "accept" }));
    case "submit":
      return submitBody.transform((body): Transition => ({ kind: "submit", driveUrl: body.drive_url }));
    case "request_revision":
      return revisionBody.transform((body): Transition => ({ kind: "request_revision", feedback: body.feedback }));
    case "approve":
      return empty.transform((): Transition => ({ kind: "approve" }));
    case "cancel":
      return empty.transform((): Transition => ({ kind: "cancel" }));
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

/** The transition_brief arguments for a transition. */
export function transitionArgs({
  workspaceId,
  briefId,
  transition,
}: {
  workspaceId: number;
  briefId: number;
  transition: Transition;
}): Database["public"]["Functions"]["transition_brief"]["Args"] {
  const base = { p_workspace_id: workspaceId, p_brief_id: briefId };
  switch (transition.kind) {
    case "submit":
      return { ...base, p_action: "submit", p_drive_url: transition.driveUrl };
    case "request_revision":
      return transition.feedback === null
        ? { ...base, p_action: "request_revision" }
        : { ...base, p_action: "request_revision", p_feedback: transition.feedback };
    case "accept":
    case "approve":
    case "cancel":
      return { ...base, p_action: transition.kind };
    default: {
      const unreachable: never = transition;
      return unreachable;
    }
  }
}

const CONFLICTS: ReadonlyMap<string, string> = new Map([
  ["brief_closed", "This brief is approved or cancelled and can no longer change."],
  ["brief_invalid_transition", "This step isn't allowed from the brief's current status. Reload and try again."],
]);

const FORBIDDEN: ReadonlyMap<string, string> = new Map([
  ["brief_editor_only", "Only the brief's editor can do this."],
  ["brief_manager_only", "Only owners and admins can do this."],
  ["cannot_self_approve", "You cannot approve your own brief."],
]);

const INVALID_INPUT: ReadonlyMap<string, string> = new Map([
  ["invalid_feedback", `Feedback can be at most ${MAX_TEXT} characters.`],
  ["invalid_notes", `Notes can be at most ${MAX_TEXT} characters.`],
  ["invalid_title", "The title must be 1 to 200 characters."],
  ["invalid_role", "Choose a role."],
]);

/**
 * Map a Postgres error from a brief write or transition_brief (see the
 * RAISEs in the migration) to an API error.
 */
export function briefErrorResponse({
  error,
  fallbackMessage,
}: {
  error: { code?: string; message: string; hint?: string; details?: string };
  fallbackMessage: string;
}): NextResponse {
  const hint = error.hint ?? "";
  switch (error.code) {
    case "P0002":
      // brief_not_found: no such brief, or not visible to the caller;
      // workspace_not_found / product_not_found from submit_editor_brief.
      if (hint === "workspace_not_found") return apiError("not_found", "Workspace not found.");
      if (hint === "product_not_found") return apiError("not_found", "Product not found.");
      return apiError("not_found", "Brief not found.");
    case "55000": {
      // object_not_in_prerequisite_state: brief_closed / brief_invalid_transition
      const message = CONFLICTS.get(hint);
      return message === undefined
        ? apiError("conflict", "This brief changed meanwhile. Reload and try again.")
        : apiError("conflict", message, { reason: hint });
    }
    case "42501": {
      const message = FORBIDDEN.get(hint);
      return message === undefined ? apiError("forbidden", "You can't change this.") : apiError("forbidden", message, { reason: hint });
    }
    case "22023": {
      // Backstops: the body schemas normally make these unreachable.
      const message = INVALID_INPUT.get(hint);
      return message === undefined
        ? apiError("invalid_request", "Invalid request.")
        : apiError("unprocessable", message, { reason: hint });
    }
    case "23514":
      if (hint === "invalid_drive_url") return apiError("unprocessable", "drive_url must be an https:// link.", { reason: hint });
      return writeErrorResponse({ error, conflictMessage: "This brief already exists.", fallbackMessage });
    default:
      return writeErrorResponse({ error, conflictMessage: "This brief already exists.", fallbackMessage });
  }
}
