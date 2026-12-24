import { NextResponse, type NextRequest } from "next/server";
import {
  apiError,
  queryFlag,
  readJson,
  requireWorkspaceManager,
  selectAll,
  writeErrorResponse,
} from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import { PRODUCT_COLUMNS, productCreateSchema } from "@/lib/workspaces/catalog";
import { checkProductTargets } from "@/lib/workspaces/product-targets";

/**
 * GET  /api/workspaces/:workspaceId/products[?include_inactive=true] (Owner/Admin)
 * POST /api/workspaces/:workspaceId/products (Owner/Admin)
 *      Body: { name, breakeven_roas?, target_roas?, target_cpa?,
 *              target_hook_rate_pct?, target_hold_rate_pct?, target_outbound_ctr_pct? }
 *      Overrides are optional; null/absent = use the workspace default.
 *      422 when the effective ROAS targets (override ?? workspace) invert.
 */

type Context = { params: Promise<{ workspaceId: string }> };

const NAME_TAKEN = "A product with this name already exists in this workspace.";

export async function GET(request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const includeInactive = queryFlag(request.nextUrl.searchParams.get("include_inactive"));
  // Paged: a plain select would silently stop at PostgREST's row cap.
  const result = await selectAll((from, to) => {
    let query = supabase.from("products").select(PRODUCT_COLUMNS).eq("workspace_id", workspaceId);
    if (!includeInactive) query = query.eq("is_active", true);
    return query.order("name").order("id").range(from, to);
  });
  if (result.kind === "error") return apiError("server_error", "Could not load products.");
  return NextResponse.json({ products: result.rows });
}

export async function POST(request: NextRequest, { params }: Context) {
  const access = await requireWritableManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const body = await readJson(request, productCreateSchema);
  if (body.kind === "error") return body.response;
  const invalid = await checkProductTargets({
    supabase,
    workspaceId,
    product: { breakeven_roas: body.data.breakeven_roas ?? null, target_roas: body.data.target_roas ?? null },
  });
  if (invalid) return invalid;

  const { data, error } = await supabase
    .from("products")
    .insert({ ...body.data, workspace_id: workspaceId })
    .select(PRODUCT_COLUMNS)
    .single();
  if (error) {
    return writeErrorResponse({ error, conflictMessage: NAME_TAKEN, fallbackMessage: "Could not create the product." });
  }
  return NextResponse.json({ product: data }, { status: 201 });
}
