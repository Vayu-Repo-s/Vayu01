import { NextResponse, type NextRequest } from "next/server";
import { apiError, parseId, readJson, writeErrorResponse } from "@/lib/api/http";
import { requireWritableMember } from "@/lib/billing/guard";
import { TAG_OPTION_FIELDS } from "@/lib/creative-library/library";
import { createTagOptionSchema, tagOptionSchema } from "@/lib/validation/creative-library";

/**
 * POST /api/workspaces/:workspaceId/creative-library/tag-groups/:groupId/options (any member)
 *      Body { name, color?: "#RRGGBB" | null, position? }. Without a position
 *      it goes last. 201 { tagOption }; 404 when the group isn't in this
 *      workspace; 409 when the group has that name in any case.
 */

type Context = { params: Promise<{ workspaceId: string; groupId: string }> };

const groupNotFound = () => apiError("not_found", "Tag group not found.");

export async function POST(request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWritableMember(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const groupId = parseId(raw.groupId);
  if (groupId === null) return groupNotFound();
  const body = await readJson(request, createTagOptionSchema);
  if (body.kind === "error") return body.response;

  const { data, error } = await supabase
    .from("creative_tag_options")
    .insert({ ...body.data, workspace_id: workspaceId, group_id: groupId })
    .select(TAG_OPTION_FIELDS)
    .single();
  // The only reference a caller can get wrong here is the group.
  if (error?.code === "23503") return groupNotFound();
  if (error) {
    return writeErrorResponse({ error, conflictMessage: "This group already has that tag.", fallbackMessage: "Could not add the tag." });
  }
  const tagOption = tagOptionSchema.safeParse(data);
  if (!tagOption.success) return apiError("server_error", "Could not read the new tag.");
  return NextResponse.json({ tagOption: tagOption.data }, { status: 201 });
}
