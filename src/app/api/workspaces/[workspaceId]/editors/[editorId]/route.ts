import { NextResponse, type NextRequest } from "next/server";
import { apiError, crossOriginError, parseId, readJson, writeErrorResponse, type UserClient } from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import { foreignAvatarError } from "@/lib/avatars/avatars";
import { removeUnusedAvatar } from "@/lib/avatars/cleanup";
import { createAdminClient } from "@/lib/supabase/admin";
import { avatarPathWorkspaceId, isForeignAvatarPath } from "@/lib/validation/avatar";
import { EDITOR_COLUMNS, editorPatchSchema } from "@/lib/workspaces/catalog";
import { loadEditorNotes, withNotes } from "@/lib/workspaces/editor-notes";
import { checkEditorUser } from "@/lib/workspaces/members";

/**
 * PATCH  /api/workspaces/:workspaceId/editors/:editorId (Owner/Admin)
 *        Body: any of { display_name, user_id (uuid | null), is_active,
 *        level ("editor" | "intern"), avatar_url (https:// link | this workspace's /api/workspaces/:id/avatars/:file path | null), notes (| null),
 *        weekly_output_target (approved videos per 7 days, > 0 | null = workspace target) }
 *        A replaced or removed uploaded photo is deleted from storage, unless
 *        another editor still uses it.
 * DELETE /api/workspaces/:workspaceId/editors/:editorId (Owner/Admin)
 *        Archives (is_active = false). Rows are never deleted: links, the
 *        audit log and past scores keep pointing at them. Existing links stay;
 *        new links to an archived editor are refused.
 */

type Context = { params: Promise<{ workspaceId: string; editorId: string }> };

const notFound = () => apiError("not_found", "Editor not found.");

/** The saved editor with its note, which the write itself can't return (no column grant). */
async function savedEditorResponse<T extends { id: number }>({
  supabase,
  workspaceId,
  editor,
  notes,
}: {
  supabase: UserClient;
  workspaceId: number;
  editor: T;
  /** The note just written; undefined when this request didn't change it. */
  notes: string | null | undefined;
}): Promise<NextResponse> {
  if (notes !== undefined) return NextResponse.json({ editor: { ...editor, notes } });
  const loaded = await loadEditorNotes({ supabase, workspaceId, editorIds: [editor.id] });
  if (loaded.kind === "error") return apiError("server_error", "The editor was saved, but could not be loaded again. Refresh the page.");
  return NextResponse.json({ editor: withNotes(editor, loaded.notes) });
}

/**
 * The editor's photo before this request, when it is a file uploaded to this
 * workspace. Only for the cleanup: if the read fails, the file just stays.
 */
async function uploadedAvatar({ supabase, workspaceId, editorId }: { supabase: UserClient; workspaceId: number; editorId: number }): Promise<string | null> {
  const { data } = await supabase.from("editors").select("avatar_url").eq("id", editorId).eq("workspace_id", workspaceId).maybeSingle();
  const url = data?.avatar_url ?? null;
  return url !== null && avatarPathWorkspaceId(url) === workspaceId ? url : null;
}

export async function PATCH(request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWritableManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const editorId = parseId(raw.editorId);
  if (editorId === null) return notFound();

  const body = await readJson(request, editorPatchSchema);
  if (body.kind === "error") return body.response;
  if (isForeignAvatarPath({ value: body.data.avatar_url, workspaceId })) return foreignAvatarError();
  if (typeof body.data.user_id === "string") {
    const denied = await checkEditorUser({ supabase, workspaceId, userId: body.data.user_id });
    if (denied) return denied;
  }
  const newAvatar = body.data.avatar_url;
  const oldAvatar = newAvatar === undefined ? null : await uploadedAvatar({ supabase, workspaceId, editorId });

  const { data, error } = await supabase
    .from("editors")
    .update(body.data)
    .eq("id", editorId)
    .eq("workspace_id", workspaceId)
    .select(EDITOR_COLUMNS)
    .maybeSingle();
  if (error) {
    return writeErrorResponse({
      error,
      conflictMessage: "That user already has an editor profile in this workspace.",
      fallbackMessage: "Could not update the editor.",
    });
  }
  if (data === null) return notFound();
  if (oldAvatar !== null && oldAvatar !== newAvatar) {
    await removeUnusedAvatar({ admin: createAdminClient(), workspaceId, url: oldAvatar });
  }
  return savedEditorResponse({ supabase, workspaceId, editor: data, notes: body.data.notes });
}

export async function DELETE(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const raw = await params;
  const access = await requireWritableManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const editorId = parseId(raw.editorId);
  if (editorId === null) return notFound();

  const { data, error } = await supabase
    .from("editors")
    .update({ is_active: false })
    .eq("id", editorId)
    .eq("workspace_id", workspaceId)
    .select(EDITOR_COLUMNS)
    .maybeSingle();
  if (error) return apiError("server_error", "Could not archive the editor.");
  if (data === null) return notFound();
  return savedEditorResponse({ supabase, workspaceId, editor: data, notes: undefined });
}
