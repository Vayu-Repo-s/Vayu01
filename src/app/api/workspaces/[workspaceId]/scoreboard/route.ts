import { NextResponse, type NextRequest } from "next/server";
import { loadOwnerScoreboard } from "@/lib/analytics/load";
import { parseOwnerQuery } from "@/lib/analytics/query";
import { apiError, parseId, requireManager, requireUser } from "@/lib/api/http";

/**
 * GET /api/workspaces/:workspaceId/scoreboard (Owner/Admin)
 *     ?from=YYYY-MM-DD&to=YYYY-MM-DD[&product_id=<id>][&role=full|hook|body|cta]
 *     Team totals plus one weighted rollup per editor (scores, tier, rank,
 *     win rate, low-data flags), from the get_owner_scoreboard RPC. The RPC
 *     re-checks the role (42501 → 403).
 *
 * The role check and the RPC run at the same time to save a round trip. The
 * check always answers first (outsider 404, editor 403), and the RPC refuses
 * both itself.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const { supabase, userId } = auth;
  const workspaceId = parseId((await params).workspaceId);
  if (workspaceId === null) return apiError("not_found", "Workspace not found.");

  const query = parseOwnerQuery(request.nextUrl.searchParams);
  if (query.kind === "error") {
    const manager = await requireManager({ supabase, userId, workspaceId });
    return manager.kind === "error" ? manager.response : query.response;
  }

  const [manager, loaded] = await Promise.all([
    requireManager({ supabase, userId, workspaceId }),
    loadOwnerScoreboard({ supabase, workspaceId, query: query.query }),
  ]);
  if (manager.kind === "error") return manager.response;
  if (loaded.kind === "error") return loaded.response;
  return NextResponse.json({ scoreboard: loaded.scoreboard });
}
