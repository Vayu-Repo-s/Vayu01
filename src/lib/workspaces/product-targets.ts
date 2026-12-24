import "server-only";
import type { NextResponse } from "next/server";
import { apiError, validationError, type UserClient } from "@/lib/api/http";
import { validateProductTargets } from "./catalog";

/**
 * Check a product's ROAS overrides, as they will be stored, against the
 * workspace defaults they fall back to. Returns the error response, or null
 * when the effective targets are in order.
 */
export async function checkProductTargets({
  supabase,
  workspaceId,
  product,
}: {
  supabase: UserClient;
  workspaceId: number;
  product: { breakeven_roas: number | null; target_roas: number | null };
}): Promise<NextResponse | null> {
  // Both set: the workspace values don't matter (and Postgres checks the pair).
  if (product.breakeven_roas !== null && product.target_roas !== null) {
    const issues = validateProductTargets({ product, workspace: { breakeven_roas: 0, target_roas: 0 } });
    return issues.length > 0 ? validationError(issues) : null;
  }
  if (product.breakeven_roas === null && product.target_roas === null) return null;

  const { data, error } = await supabase
    .from("workspace_settings")
    .select("breakeven_roas, target_roas")
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error) return apiError("server_error", "Could not load the workspace settings.");
  if (data === null) return apiError("server_error", "This workspace has no settings row.");
  const issues = validateProductTargets({ product, workspace: data });
  return issues.length > 0 ? validationError(issues) : null;
}
