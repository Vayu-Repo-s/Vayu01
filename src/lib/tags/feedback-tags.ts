import "server-only";
import { z } from "zod";
import { apiError, selectAll, writeErrorResponse, type UserClient } from "@/lib/api/http";
import {
  EDITOR_SAFE_UNIT_AUTO_TAG_CODES,
  feedbackTagSchema,
  hiddenAutoTagSchema,
  myFeedbackTagSchema,
  myHiddenAutoTagSchema,
  type FeedbackTag,
  type HiddenAutoTag,
  type MyFeedbackTag,
  type MyHiddenAutoTag,
  type SetHiddenAutoTag,
} from "@/lib/validation/feedback-tag";
import type { NextResponse } from "next/server";

/**
 * Manual feedback tags (public.editor_tags, Migration 12) and hidden
 * automatic tags (public.editor_hidden_auto_tags, Migration 13). User client
 * only: RLS lets Owners/Admins read and write their workspace's rows and an
 * active linked editor read only their own unit tags and the craft codes
 * hidden on their own units.
 */

export const TAG_COLUMNS = "id, unit_key, label";
export const HIDDEN_COLUMNS = "unit_key, code";

type Failure = { kind: "error"; response: NextResponse };

/** The editor, if it is in this workspace (RLS: Owner/Admin see every editor row). */
export async function findWorkspaceEditor({
  supabase,
  workspaceId,
  editorId,
}: {
  supabase: UserClient;
  workspaceId: number;
  editorId: number;
}): Promise<{ kind: "ok" } | Failure> {
  const { data, error } = await supabase
    .from("editors")
    .select("id")
    .eq("id", editorId)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error) return { kind: "error", response: apiError("server_error", "Could not load the editor.") };
  if (data === null) return { kind: "error", response: apiError("not_found", "Editor not found.") };
  return { kind: "ok" };
}

/** Every tag of one editor (profile and unit), oldest first. Owner/Admin only. */
export async function listEditorTags({
  supabase,
  workspaceId,
  editorId,
}: {
  supabase: UserClient;
  workspaceId: number;
  editorId: number;
}): Promise<{ kind: "ok"; tags: FeedbackTag[] } | Failure> {
  const rows = await selectAll((from, to) =>
    supabase
      .from("editor_tags")
      .select(TAG_COLUMNS)
      .eq("workspace_id", workspaceId)
      .eq("editor_id", editorId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to),
  );
  if (rows.kind === "error") return { kind: "error", response: apiError("server_error", "Could not load the tags.") };
  const tags = z.array(feedbackTagSchema).safeParse(rows.rows);
  if (!tags.success) return { kind: "error", response: apiError("server_error", "Could not read the tags.") };
  return { kind: "ok", tags: tags.data };
}

/** Every hidden automatic tag of one editor (profile and unit), oldest first. Owner/Admin only. */
export async function listHiddenAutoTags({
  supabase,
  workspaceId,
  editorId,
}: {
  supabase: UserClient;
  workspaceId: number;
  editorId: number;
}): Promise<{ kind: "ok"; hidden: HiddenAutoTag[] } | Failure> {
  const rows = await selectAll((from, to) =>
    supabase
      .from("editor_hidden_auto_tags")
      .select(HIDDEN_COLUMNS)
      .eq("workspace_id", workspaceId)
      .eq("editor_id", editorId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to),
  );
  if (rows.kind === "error") return { kind: "error", response: apiError("server_error", "Could not load the hidden tags.") };
  const hidden = z.array(hiddenAutoTagSchema).safeParse(rows.rows);
  if (!hidden.success) return { kind: "error", response: apiError("server_error", "Could not read the hidden tags.") };
  return { kind: "ok", hidden: hidden.data };
}

/**
 * Hide (insert) or restore (delete) one automatic tag. Both are idempotent:
 * hiding a hidden tag or restoring a visible one succeeds and changes nothing.
 * An already-hidden code is found before the insert, so re-hiding a unit that
 * was unlinked since still succeeds; the database guard checks only new rows
 * (23514 unit_not_attributed → 422), and a concurrent duplicate (23505) counts
 * as hidden.
 */
export async function setHiddenAutoTag({
  supabase,
  workspaceId,
  editorId,
  body,
}: {
  supabase: UserClient;
  workspaceId: number;
  editorId: number;
  body: SetHiddenAutoTag;
}): Promise<{ kind: "ok" } | Failure> {
  if (!body.hidden) {
    const base = supabase
      .from("editor_hidden_auto_tags")
      .delete()
      .eq("workspace_id", workspaceId)
      .eq("editor_id", editorId)
      .eq("code", body.code);
    const { error } = await (body.unit_key === null ? base.is("unit_key", null) : base.eq("unit_key", body.unit_key));
    if (error) return { kind: "error", response: writeErrorResponse({ error, conflictMessage: "That tag is already visible.", fallbackMessage: "Could not restore the tag." }) };
    return { kind: "ok" };
  }

  const lookup = supabase
    .from("editor_hidden_auto_tags")
    .select("id")
    .eq("workspace_id", workspaceId)
    .eq("editor_id", editorId)
    .eq("code", body.code);
  const existing = await (body.unit_key === null ? lookup.is("unit_key", null) : lookup.eq("unit_key", body.unit_key)).maybeSingle();
  if (existing.error) return { kind: "error", response: apiError("server_error", "Could not load the hidden tags.") };
  if (existing.data !== null) return { kind: "ok" };

  const { error } = await supabase
    .from("editor_hidden_auto_tags")
    .insert({ workspace_id: workspaceId, editor_id: editorId, unit_key: body.unit_key, code: body.code });
  if (error && error.code !== "23505") {
    return { kind: "error", response: writeErrorResponse({ error, conflictMessage: "That tag is already hidden.", fallbackMessage: "Could not hide the tag." }) };
  }
  return { kind: "ok" };
}

/**
 * The signed-in user's own feedback in a workspace: their unit tags and the
 * editor-safe craft codes hidden on their units. Never a profile tag or
 * profile code, never a spend-derived code, never another editor's row.
 * Filters explicitly as well as through RLS, since an Owner/Admin with an
 * editor profile could otherwise read every row. No active editor profile → 403.
 */
export async function listMyFeedback({
  supabase,
  userId,
  workspaceId,
}: {
  supabase: UserClient;
  userId: string;
  workspaceId: number;
}): Promise<{ kind: "ok"; tags: MyFeedbackTag[]; hidden: MyHiddenAutoTag[] } | Failure> {
  const editor = await supabase
    .from("editors")
    .select("id")
    .eq("workspace_id", workspaceId)
    .eq("user_id", userId)
    .eq("is_active", true)
    .maybeSingle();
  if (editor.error) return { kind: "error", response: apiError("server_error", "Could not load your editor profile.") };
  if (editor.data === null) {
    return { kind: "error", response: apiError("forbidden", "You don't have an editor profile in this workspace.") };
  }
  const editorId = editor.data.id;

  const [tagRows, hiddenRows] = await Promise.all([
    selectAll((from, to) =>
      supabase
        .from("editor_tags")
        .select(TAG_COLUMNS)
        .eq("workspace_id", workspaceId)
        .eq("editor_id", editorId)
        .not("unit_key", "is", null)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to),
    ),
    selectAll((from, to) =>
      supabase
        .from("editor_hidden_auto_tags")
        .select(HIDDEN_COLUMNS)
        .eq("workspace_id", workspaceId)
        .eq("editor_id", editorId)
        .not("unit_key", "is", null)
        .in("code", [...EDITOR_SAFE_UNIT_AUTO_TAG_CODES])
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to),
    ),
  ]);
  if (tagRows.kind === "error" || hiddenRows.kind === "error") {
    return { kind: "error", response: apiError("server_error", "Could not load your tags.") };
  }
  const tags = z.array(myFeedbackTagSchema).safeParse(tagRows.rows);
  const hidden = z.array(myHiddenAutoTagSchema).safeParse(hiddenRows.rows);
  if (!tags.success || !hidden.success) return { kind: "error", response: apiError("server_error", "Could not read your tags.") };
  return { kind: "ok", tags: tags.data, hidden: hidden.data };
}
