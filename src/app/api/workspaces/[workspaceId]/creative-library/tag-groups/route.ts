import { NextResponse, type NextRequest } from "next/server";
import { apiError, readJson, writeErrorResponse } from "@/lib/api/http";
import { requireWritableMember } from "@/lib/billing/guard";
import { TAG_GROUP_FIELDS, libraryWriteError, listTagGroups } from "@/lib/creative-library/library";
import { createTagGroupSchema, tagGroupSchema } from "@/lib/validation/creative-library";

/**
 * POST /api/workspaces/:workspaceId/creative-library/tag-groups (any member)
 *      Body { name, position? } → 201 { tagGroup } (options []); 409 when the
 *      name exists in any case. Without a position it goes last.
 *      Body { preset: "starter" } adds Style (Offer, UGC) and Hook Type
 *      (Podcast, Testimonial), only what is missing → 200 { tagGroups } (all).
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function POST(request: NextRequest, { params }: Context) {
  const access = await requireWritableMember((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const body = await readJson(request, createTagGroupSchema);
  if (body.kind === "error") return body.response;

  if ("preset" in body.data) {
    const { error } = await supabase.rpc("create_creative_tag_starter", { p_workspace_id: workspaceId });
    if (error) return libraryWriteError({ error, fallbackMessage: "Could not add the starter tags." });
    const all = await listTagGroups({ supabase, workspaceId });
    return all.kind === "error" ? all.response : NextResponse.json({ tagGroups: all.tagGroups });
  }

  const { data, error } = await supabase
    .from("creative_tag_groups")
    .insert({ ...body.data, workspace_id: workspaceId })
    .select(TAG_GROUP_FIELDS)
    .single();
  if (error) {
    return writeErrorResponse({ error, conflictMessage: "A tag group with that name already exists.", fallbackMessage: "Could not add the tag group." });
  }
  const tagGroup = tagGroupSchema.safeParse(data);
  if (!tagGroup.success) return apiError("server_error", "Could not read the new tag group.");
  return NextResponse.json({ tagGroup: tagGroup.data }, { status: 201 });
}
