import { NextResponse } from "next/server";
import { apiError, requireWorkspaceMember } from "@/lib/api/http";
import { productOptionsSchema } from "@/lib/briefs/briefs";

/**
 * GET /api/workspaces/:workspaceId/briefs/options (any member)
 *      The product picker for briefs and submissions:
 *      200 { products: [{ id, name, is_active }] }, ordered by name, archived
 *      products included (so the UI can show them disabled).
 *
 * Reads get_workspace_product_options, never the products table: editors
 * can't read products under RLS (it carries the ROAS / CPA targets), and
 * GET /products stays Owner/Admin-only. The payload is parsed strictly, so
 * an extra (e.g. financial) key answers 500 instead of reaching an editor.
 *
 * Responses: 404 bad or foreign workspace id.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(_request: Request, { params }: Context) {
  const access = await requireWorkspaceMember((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const { data, error } = await supabase.rpc("get_workspace_product_options", { p_workspace_id: workspaceId });
  if (error) {
    return error.code === "P0002"
      ? apiError("not_found", "Workspace not found.")
      : apiError("server_error", "Could not load products.");
  }
  const products = productOptionsSchema.safeParse(data);
  if (!products.success) return apiError("server_error", "Could not load products.");
  return NextResponse.json({ products: products.data });
}
