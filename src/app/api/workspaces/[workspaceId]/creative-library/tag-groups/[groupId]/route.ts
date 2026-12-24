import { NextResponse, type NextRequest } from "next/server";
import { apiError, crossOriginError, parseId, readJson, writeErrorResponse } from "@/lib/api/http";
import { requireWritableMember } from "@/lib/billing/guard";
import { TAG_GROUP_FIELDS } from "@/lib/creative-library/library";
import { tagGroupSchema, updateTagGroupSchema } from "@/lib/validation/creative-library";

/**
 * /api/workspaces/:workspaceId/creative-library/tag-groups/:groupId (any member)
 * PATCH  Body, at least one of { name, position } → 200 { tagGroup }; 409 name taken.
 * DELETE 200 { deleted: true, id }; its options go, and with them the ads' tags.
 * 404 when the group isn't in this workspace.
 */

type Context = { params: Promise<{ workspaceId: string; groupId: string }> };

const notFound = () => apiError("not_found", "Tag group not found.");

export async function PATCH(request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWritableMember(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const groupId = parseId(raw.groupId);
  if (groupId === null) return notFound();
  const body = await readJson(request, updateTagGroupSchema);
  if (body.kind === "error") return body.response;

  const { data, error } = await supabase
    .from("creative_tag_groups")
    .update(body.data)
    .eq("id", groupId)
    .eq("workspace_id", workspaceId)
    .select(TAG_GROUP_FIELDS)
    .order("position", { referencedTable: "options" })
    .order("id", { referencedTable: "options" })
    .maybeSingle();
  if (error) {
    return writeErrorResponse({ error, conflictMessage: "A tag group with that name already exists.", fallbackMessage: "Could not save the tag group." });
  }
  if (data === null) return notFound();
  const tagGroup = tagGroupSchema.safeParse(data);
  if (!tagGroup.success) return apiError("server_error", "Could not read the tag group.");
  return NextResponse.json({ tagGroup: tagGroup.data });
}

export async function DELETE(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const raw = await params;
  const access = await requireWritableMember(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const groupId = parseId(raw.groupId);
  if (groupId === null) return notFound();

  const { data, error } = await supabase
    .from("creative_tag_groups")
    .delete()
    .eq("id", groupId)
    .eq("workspace_id", workspaceId)
    .select("id")
    .maybeSingle();
  if (error) return apiError("server_error", "Could not delete the tag group.");
  if (data === null) return notFound();
  return NextResponse.json({ deleted: true, id: data.id });
}
