import { NextResponse, type NextRequest } from "next/server";
import { apiError, queryFlag, readJson, requireWorkspaceManager, selectAll, writeErrorResponse } from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import { foreignAvatarError } from "@/lib/avatars/avatars";
import { isForeignAvatarPath } from "@/lib/validation/avatar";
import { EDITOR_COLUMNS, editorCreateSchema } from "@/lib/workspaces/catalog";
import { loadEditorNotes, withNotes } from "@/lib/workspaces/editor-notes";
import { checkEditorUser } from "@/lib/workspaces/members";

/**
 * GET  /api/workspaces/:workspaceId/editors[?include_inactive=true] (Owner/Admin)
 * POST /api/workspaces/:workspaceId/editors (Owner/Admin)
 *      Body: { display_name, user_id?, level?, avatar_url?, notes?, weekly_output_target? }
 *      avatar_url: an https:// link or this workspace's uploaded avatar path.
 *      user_id must be a workspace member; level defaults to "editor".
 *
 * Each editor carries "notes" (string | null), which only Owners and Admins can
 * read: the database serves it through get_editor_notes, never a select.
 *
 * Editors read their own scores through RPCs (Section 6), not this list.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const includeInactive = queryFlag(request.nextUrl.searchParams.get("include_inactive"));
  // Paged: a plain select would silently stop at PostgREST's row cap.
  const result = await selectAll((from, to) => {
    let query = supabase.from("editors").select(EDITOR_COLUMNS).eq("workspace_id", workspaceId);
    if (!includeInactive) query = query.eq("is_active", true);
    return query.order("display_name").order("id").range(from, to);
  });
  if (result.kind === "error") return apiError("server_error", "Could not load editors.");
  const notes = await loadEditorNotes({ supabase, workspaceId });
  if (notes.kind === "error") return apiError("server_error", "Could not load editors.");
  return NextResponse.json({ editors: result.rows.map((editor) => withNotes(editor, notes.notes)) });
}

export async function POST(request: NextRequest, { params }: Context) {
  const access = await requireWritableManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const body = await readJson(request, editorCreateSchema);
  if (body.kind === "error") return body.response;
  if (isForeignAvatarPath({ value: body.data.avatar_url, workspaceId })) return foreignAvatarError();
  const userId = body.data.user_id ?? null;
  if (userId !== null) {
    const denied = await checkEditorUser({ supabase, workspaceId, userId });
    if (denied) return denied;
  }

  const notes = body.data.notes ?? null;
  const { data, error } = await supabase
    .from("editors")
    .insert({
      workspace_id: workspaceId,
      display_name: body.data.display_name,
      user_id: userId,
      level: body.data.level ?? "editor",
      avatar_url: body.data.avatar_url ?? null,
      notes,
      weekly_output_target: body.data.weekly_output_target ?? null,
    })
    .select(EDITOR_COLUMNS)
    .single();
  if (error) {
    return writeErrorResponse({
      error,
      conflictMessage: "That user already has an editor profile in this workspace.",
      fallbackMessage: "Could not create the editor.",
    });
  }
  return NextResponse.json({ editor: { ...data, notes } }, { status: 201 });
}
