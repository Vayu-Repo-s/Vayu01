import { NextResponse, type NextRequest } from "next/server";
import { parseLibraryQuery } from "@/lib/analytics/query";
import { apiError, parseId, requireMember, requireUser } from "@/lib/api/http";
import { parseCreativeLibrary, readCreativeLibrary } from "@/lib/creative-library/load";

/**
 * GET /api/workspaces/:workspaceId/creative-library (any member)
 *     [?preset=7d|14d|30d|90d | ?from=YYYY-MM-DD&to=YYYY-MM-DD]  default 30d
 *     [&search=] [&tags=1,2] [&editor_id=] [&limit=1..1000 (500)] [&offset=]
 *     200 { role, date_from, date_to, total, items, columns, tagGroups,
 *     editors, canManage: true }. editors is every active editor (id, name and
 *     avatar only), whatever the page or filters. Items come by impressions, highest first. Tags of
 *     one group match any, different groups match all.
 *     Owner/Admin items also carry campaign, ad set and product names, spend,
 *     revenue, roas, cpa and currency; an editor's items don't have those
 *     keys. The schema is picked by the caller's role and is strict, so an
 *     unexpected key answers 500. Outsider 404.
 *
 * The membership check runs at the same time as the reads to save a round
 * trip. It always answers first, and every read is limited to members by RLS
 * or by its RPC.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const { supabase, userId } = auth;
  const workspaceId = parseId((await params).workspaceId);
  if (workspaceId === null) return apiError("not_found", "Workspace not found.");

  const parsed = parseLibraryQuery(request.nextUrl.searchParams, new Date());
  if (parsed.kind === "error") {
    const member = await requireMember({ supabase, userId, workspaceId });
    return member.kind === "error" ? member.response : parsed.response;
  }

  const [member, reads] = await Promise.all([
    requireMember({ supabase, userId, workspaceId }),
    readCreativeLibrary({ supabase, workspaceId, query: parsed.query }),
  ]);
  if (member.kind === "error") return member.response;
  const loaded = parseCreativeLibrary({ role: member.role, reads });
  if (loaded.kind === "error") return loaded.response;
  return NextResponse.json(loaded.library);
}
