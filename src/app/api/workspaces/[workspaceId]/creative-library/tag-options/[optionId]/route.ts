import { NextResponse, type NextRequest } from "next/server";
import { apiError, crossOriginError, parseId, readJson, writeErrorResponse } from "@/lib/api/http";
import { requireWritableMember } from "@/lib/billing/guard";
import { TAG_OPTION_FIELDS } from "@/lib/creative-library/library";
import { tagOptionSchema, updateTagOptionSchema } from "@/lib/validation/creative-library";

/**
 * /api/workspaces/:workspaceId/creative-library/tag-options/:optionId (any member)
 * PATCH  Body, at least one of { name, color, position } → 200 { tagOption };
 *        409 name taken in its group. An option stays in its group.
 * DELETE 200 { deleted: true, id }; it is taken off every ad.
 * 404 when the option isn't in this workspace.
 */

type Context = { params: Promise<{ workspaceId: string; optionId: string }> };

const notFound = () => apiError("not_found", "Tag not found.");

export async function PATCH(request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWritableMember(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const optionId = parseId(raw.optionId);
  if (optionId === null) return notFound();
  const body = await readJson(request, updateTagOptionSchema);
  if (body.kind === "error") return body.response;

  const { data, error } = await supabase
    .from("creative_tag_options")
    .update(body.data)
    .eq("id", optionId)
    .eq("workspace_id", workspaceId)
    .select(TAG_OPTION_FIELDS)
    .maybeSingle();
  if (error) {
    return writeErrorResponse({ error, conflictMessage: "This group already has that tag.", fallbackMessage: "Could not save the tag." });
  }
  if (data === null) return notFound();
  const tagOption = tagOptionSchema.safeParse(data);
  if (!tagOption.success) return apiError("server_error", "Could not read the tag.");
  return NextResponse.json({ tagOption: tagOption.data });
}

export async function DELETE(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const raw = await params;
  const access = await requireWritableMember(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const optionId = parseId(raw.optionId);
  if (optionId === null) return notFound();

  const { data, error } = await supabase
    .from("creative_tag_options")
    .delete()
    .eq("id", optionId)
    .eq("workspace_id", workspaceId)
    .select("id")
    .maybeSingle();
  if (error) return apiError("server_error", "Could not delete the tag.");
  if (data === null) return notFound();
  return NextResponse.json({ deleted: true, id: data.id });
}
