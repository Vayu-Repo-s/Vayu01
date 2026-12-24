import { NextResponse, type NextRequest } from "next/server";
import { parsePeriodQuery } from "@/lib/analytics/query";
import { analyticsRpcError, myPerformanceSchema } from "@/lib/analytics/payloads";
import { apiError, parseId, requireMember, requireUser } from "@/lib/api/http";

/**
 * GET /api/workspaces/:workspaceId/my-performance (any member with an active editor profile)
 *     ?from=YYYY-MM-DD&to=YYYY-MM-DD
 *     The caller's own scores, hook/hold/win rates, craft low-data flags and
 *     per-video craft feedback. When their delivered ads don't share one
 *     known currency, Win Rate and the scores come back NULL (never an error
 *     that would reveal money activity). Calls only get_my_editor_performance, which picks
 *     the editor row from the JWT, so no editor id is taken from the request.
 *     No financial field is ever returned; the strict schema turns an
 *     unexpected key into a 500 instead of a leak. No editor profile → 403.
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

  const query = parsePeriodQuery(request.nextUrl.searchParams);
  if (query.kind === "error") return query.response;

  const { data, error } = await supabase.rpc("get_my_editor_performance", {
    p_workspace_id: workspaceId,
    p_date_from: query.query.from,
    p_date_to: query.query.to,
  });
  if (error) return analyticsRpcError({ error, notFoundMessage: "Workspace not found.", audience: "editor" });

  const performance = myPerformanceSchema.safeParse(data);
  if (!performance.success) return apiError("server_error", "Your performance could not be read.");
  return NextResponse.json({ performance: performance.data });
}
