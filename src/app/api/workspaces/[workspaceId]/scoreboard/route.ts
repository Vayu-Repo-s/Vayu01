import { NextResponse, type NextRequest } from "next/server";
import { parseOwnerQuery } from "@/lib/analytics/query";
import { analyticsRpcError, scoreboardSchema } from "@/lib/analytics/payloads";
import { apiError, requireWorkspaceManager } from "@/lib/api/http";

/**
 * GET /api/workspaces/:workspaceId/scoreboard (Owner/Admin)
 *     ?from=YYYY-MM-DD&to=YYYY-MM-DD[&product_id=<id>][&role=full|hook|body|cta]
 *     Team totals plus one weighted rollup per editor (scores, tier, rank,
 *     win rate, low-data flags), from the get_owner_scoreboard RPC. The RPC
 *     re-checks the role (42501 → 403).
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const query = parseOwnerQuery(request.nextUrl.searchParams);
  if (query.kind === "error") return query.response;
  const { from, to, productId, role } = query.query;

  const { data, error } = await supabase.rpc("get_owner_scoreboard", {
    p_workspace_id: workspaceId,
    p_date_from: from,
    p_date_to: to,
    ...(productId === null ? {} : { p_product_id: productId }),
    ...(role === null ? {} : { p_role: role }),
  });
  if (error) return analyticsRpcError({ error, notFoundMessage: "Workspace not found.", audience: "owner" });

  const scoreboard = scoreboardSchema.safeParse(data);
  if (!scoreboard.success) return apiError("server_error", "The scoreboard could not be read.");
  return NextResponse.json({ scoreboard: scoreboard.data });
}
