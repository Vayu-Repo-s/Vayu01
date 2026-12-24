import { NextResponse, type NextRequest } from "next/server";
import {
  apiError, crossOriginError,
  parseId,
  readJson,
  writeErrorResponse,
} from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import { PRODUCT_COLUMNS, productPatchSchema } from "@/lib/workspaces/catalog";
import { checkProductTargets } from "@/lib/workspaces/product-targets";

/**
 * PATCH  /api/workspaces/:workspaceId/products/:productId (Owner/Admin)
 *        Body: any of { name, is_active, <target overrides> (number | null) }
 * DELETE /api/workspaces/:workspaceId/products/:productId (Owner/Admin)
 *        Archives (is_active = false); links and history keep the row.
 */

type Context = { params: Promise<{ workspaceId: string; productId: string }> };

const notFound = () => apiError("not_found", "Product not found.");
const NAME_TAKEN = "A product with this name already exists in this workspace.";

export async function PATCH(request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWritableManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const productId = parseId(raw.productId);
  if (productId === null) return notFound();

  const body = await readJson(request, productPatchSchema);
  if (body.kind === "error") return body.response;
  const patch = body.data;

  // A ROAS override is checked, as it will be stored, against the other side
  // (override or workspace default). Postgres enforces the both-set pair.
  if (patch.breakeven_roas !== undefined || patch.target_roas !== undefined) {
    const current = await supabase
      .from("products")
      .select("breakeven_roas, target_roas")
      .eq("id", productId)
      .eq("workspace_id", workspaceId)
      .maybeSingle();
    if (current.error) return apiError("server_error", "Could not load the product.");
    if (current.data === null) return notFound();
    const invalid = await checkProductTargets({
      supabase,
      workspaceId,
      product: {
        breakeven_roas: patch.breakeven_roas === undefined ? current.data.breakeven_roas : patch.breakeven_roas,
        target_roas: patch.target_roas === undefined ? current.data.target_roas : patch.target_roas,
      },
    });
    if (invalid) return invalid;
  }

  const { data, error } = await supabase
    .from("products")
    .update(patch)
    .eq("id", productId)
    .eq("workspace_id", workspaceId)
    .select(PRODUCT_COLUMNS)
    .maybeSingle();
  if (error) {
    return writeErrorResponse({ error, conflictMessage: NAME_TAKEN, fallbackMessage: "Could not update the product." });
  }
  if (data === null) return notFound();
  return NextResponse.json({ product: data });
}

export async function DELETE(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const raw = await params;
  const access = await requireWritableManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const productId = parseId(raw.productId);
  if (productId === null) return notFound();

  const { data, error } = await supabase
    .from("products")
    .update({ is_active: false })
    .eq("id", productId)
    .eq("workspace_id", workspaceId)
    .select(PRODUCT_COLUMNS)
    .maybeSingle();
  if (error) return apiError("server_error", "Could not archive the product.");
  if (data === null) return notFound();
  return NextResponse.json({ product: data });
}
