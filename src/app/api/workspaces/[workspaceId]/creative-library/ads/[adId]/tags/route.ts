import { NextResponse, type NextRequest } from "next/server";
import { apiError, parseId, readJson } from "@/lib/api/http";
import { requireWritableMember } from "@/lib/billing/guard";
import { libraryWriteError } from "@/lib/creative-library/library";
import { setAdTagsSchema } from "@/lib/validation/creative-library";

/**
 * PUT /api/workspaces/:workspaceId/creative-library/ads/:adId/tags (any member)
 *     Body { tag_option_ids: [..] } replaces the ad's tags, or
 *     { tag_option_id, applied } adds / removes one. Both can be repeated.
 *     200 { ad_id, tag_option_ids } with the tags the ad now has.
 *     404 ad_not_found / tag_option_not_found (nothing is changed).
 */

type Context = { params: Promise<{ workspaceId: string; adId: string }> };

export async function PUT(request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWritableMember(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const adId = parseId(raw.adId);
  if (adId === null) return apiError("not_found", "Ad not found.", { reason: "ad_not_found" });
  const body = await readJson(request, setAdTagsSchema);
  if (body.kind === "error") return body.response;

  const target = { p_workspace_id: workspaceId, p_ad_id: adId };
  const { data, error } =
    "applied" in body.data
      ? await supabase.rpc("set_creative_ad_tag", { ...target, p_tag_option_id: body.data.tag_option_id, p_applied: body.data.applied })
      : await supabase.rpc("set_creative_ad_tags", { ...target, p_tag_option_ids: body.data.tag_option_ids });
  if (error) return libraryWriteError({ error, fallbackMessage: "Could not save the tags." });
  return NextResponse.json({ ad_id: adId, tag_option_ids: data });
}
