import { NextResponse, type NextRequest } from "next/server";
import { apiError, crossOriginError, parseId } from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";

/**
 * DELETE /api/workspaces/:workspaceId/editors/:editorId/tags/:tagId (Owner/Admin)
 *        200 { deleted: true, id }; 404 when the tag is not this editor's in
 *        this workspace. Editors get 403, outsiders 404.
 */

type Context = { params: Promise<{ workspaceId: string; editorId: string; tagId: string }> };

const notFound = () => apiError("not_found", "Tag not found.");

export async function DELETE(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const raw = await params;
  const access = await requireWritableManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const editorId = parseId(raw.editorId);
  const tagId = parseId(raw.tagId);
  if (editorId === null || tagId === null) return notFound();

  const { data, error } = await supabase
    .from("editor_tags")
    .delete()
    .eq("id", tagId)
    .eq("workspace_id", workspaceId)
    .eq("editor_id", editorId)
    .select("id")
    .maybeSingle();
  if (error) return apiError("server_error", "Could not delete the tag.");
  if (data === null) return notFound();
  return NextResponse.json({ deleted: true, id: data.id });
}
