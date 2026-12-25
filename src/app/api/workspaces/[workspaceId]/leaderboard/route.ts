import { NextResponse, type NextRequest } from "next/server";
import { loadLeaderboard } from "@/lib/analytics/load";
import { parseLeaderboardQuery } from "@/lib/analytics/query";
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
 *
 * The membership check and the RPC run at the same time to save a round trip.
 * The check always answers first, and the RPC refuses outsiders itself.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const { supabase, userId } = auth;
  const workspaceId = parseId((await params).workspaceId);
  if (workspaceId === null) return apiError("not_found", "Workspace not found.");

  const query = parseLeaderboardQuery(request.nextUrl.searchParams, new Date());
  if (query.kind === "error") {
    const member = await requireMember({ supabase, userId, workspaceId });
    return member.kind === "error" ? member.response : query.response;
  }

  const [member, loaded] = await Promise.all([
    requireMember({ supabase, userId, workspaceId }),
    loadLeaderboard({ supabase, workspaceId, query: query.query }),
  ]);
  if (member.kind === "error") return member.response;
  if (loaded.kind === "error") return loaded.response;
  return NextResponse.json({ leaderboard: loaded.leaderboard });
}
