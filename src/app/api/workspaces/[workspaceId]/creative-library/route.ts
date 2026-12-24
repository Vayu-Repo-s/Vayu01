import { NextResponse, type NextRequest } from "next/server";
import { analyticsRpcError } from "@/lib/analytics/payloads";
import { parseLibraryQuery } from "@/lib/analytics/query";
import { apiError, requireWorkspaceMember } from "@/lib/api/http";
import { listColumns, listEditors, listTagGroups } from "@/lib/creative-library/library";
import { editorLibrarySchema, managerLibrarySchema } from "@/lib/creative-library/payloads";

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
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceMember((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId, role } = access.ctx;

  const parsed = parseLibraryQuery(request.nextUrl.searchParams, new Date());
  if (parsed.kind === "error") return parsed.response;
  const { from, to, search, tagOptionIds, editorId, limit, offset } = parsed.query;

  const [library, columns, tagGroups, editors] = await Promise.all([
    supabase.rpc("get_creative_library_items", {
      p_workspace_id: workspaceId,
      p_date_from: from,
      p_date_to: to,
      p_limit: limit,
      p_offset: offset,
      ...(search === null ? {} : { p_search: search }),
      ...(tagOptionIds === null ? {} : { p_tag_option_ids: tagOptionIds }),
      ...(editorId === null ? {} : { p_editor_id: editorId }),
    }),
    listColumns({ supabase, workspaceId }),
    listTagGroups({ supabase, workspaceId }),
    listEditors({ supabase, workspaceId }),
  ]);
  if (library.error) {
    return analyticsRpcError({ error: library.error, notFoundMessage: "Workspace not found.", audience: role === "editor" ? "editor" : "owner" });
  }
  if (columns.kind === "error") return columns.response;
  if (tagGroups.kind === "error") return tagGroups.response;
  if (editors.kind === "error") return editors.response;

  const payload = (role === "editor" ? editorLibrarySchema : managerLibrarySchema).safeParse(library.data);
  if (!payload.success) return apiError("server_error", "The creative library could not be read.");
  return NextResponse.json({
    ...payload.data,
    columns: columns.columns,
    tagGroups: tagGroups.tagGroups,
    editors: editors.editors,
    canManage: true,
  });
}
