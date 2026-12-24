import { NextResponse, type NextRequest } from "next/server";
import { parseOwnerQuery } from "@/lib/analytics/query";
import { analyticsRpcError, editorDetailSchema } from "@/lib/analytics/payloads";
import { apiError, parseId, requireWorkspaceManager } from "@/lib/api/http";

/**
 * GET /api/workspaces/:workspaceId/editors/:editorId/performance (Owner/Admin)
 *     ?from=YYYY-MM-DD&to=YYYY-MM-DD[&product_id=<id>][&role=full|hook|body|cta]
 *     The editor's rollup plus one row per creative unit (thumbnail, ads,
 *     weighted metrics, retention, rankings, qualified/winner, diagnostic
 *     tag), from the get_owner_editor_detail RPC. Unknown editor → 404.
 */

type Context = { params: Promise<{ workspaceId: string; editorId: string }> };

const notFound = () => apiError("not_found", "Editor not found.");

export async function GET(request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWorkspaceManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const editorId = parseId(raw.editorId);
  if (editorId === null) return notFound();

  const query = parseOwnerQuery(request.nextUrl.searchParams);
  if (query.kind === "error") return query.response;
  const { from, to, productId, role } = query.query;

  const { data, error } = await supabase.rpc("get_owner_editor_detail", {
    p_workspace_id: workspaceId,
    p_editor_id: editorId,
    p_date_from: from,
    p_date_to: to,
    ...(productId === null ? {} : { p_product_id: productId }),
    ...(role === null ? {} : { p_role: role }),
  });
  if (error) return analyticsRpcError({ error, notFoundMessage: "Editor not found.", audience: "owner" });

  const detail = editorDetailSchema.safeParse(data);
  if (!detail.success) return apiError("server_error", "The editor's performance could not be read.");
  return NextResponse.json({ performance: detail.data });
}
