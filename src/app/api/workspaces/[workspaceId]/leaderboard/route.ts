import { NextResponse, type NextRequest } from "next/server";
import { parseLeaderboardQuery } from "@/lib/analytics/query";
import { analyticsRpcError, workspaceLeaderboardSchema } from "@/lib/analytics/payloads";
import { apiError, parseId, requireMember, requireUser } from "@/lib/api/http";

/**
 * GET /api/workspaces/:workspaceId/leaderboard (any member: owner, admin or editor)
 *     [?from=YYYY-MM-DD&to=YYYY-MM-DD] [&role=full|hook|body|cta]
 *     from and to come together or not at all (default: the last 7
 *     inclusive UTC days ending today). No product filter.
 *     The editor-first board of every active editor (Overall, Creative,
 *     Operations and Volume scores, approvals, winning / qualified counts)
 *     and the top 10 creative units. Calls only get_workspace_leaderboard,
 *     which returns no financial field; the strict schema turns an
 *     unexpected key into a 500 instead of a leak. Outsider → 404.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const { supabase, userId } = auth;
  const workspaceId = parseId((await params).workspaceId);
  if (workspaceId === null) return apiError("not_found", "Workspace not found.");

  const member = await requireMember({ supabase, userId, workspaceId });
  if (member.kind === "error") return member.response;

  const query = parseLeaderboardQuery(request.nextUrl.searchParams, new Date());
  if (query.kind === "error") return query.response;

  const { data, error } = await supabase.rpc("get_workspace_leaderboard", {
    p_workspace_id: workspaceId,
    p_date_from: query.query.from,
    p_date_to: query.query.to,
    ...(query.query.role === null ? {} : { p_role: query.query.role }),
  });
  if (error) return analyticsRpcError({ error, notFoundMessage: "Workspace not found.", audience: "editor" });

  const leaderboard = workspaceLeaderboardSchema.safeParse(data);
  if (!leaderboard.success) return apiError("server_error", "The leaderboard could not be read.");
  return NextResponse.json({ leaderboard: leaderboard.data });
}
