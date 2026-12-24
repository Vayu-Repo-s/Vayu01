import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { apiError, requireWorkspaceManager } from "@/lib/api/http";
import {
  loadActiveLinks,
  loadAdSets,
  loadAds,
  loadAssignments,
  loadEditors,
  loadProducts,
} from "@/lib/connect/load";
import { buildSuggestions, type SuggestionScope } from "@/lib/connect/suggestions";

/**
 * GET /api/workspaces/:workspaceId/link-suggestions[?scope=ad|ad_set] (Owner/Admin)
 *
 * Name-parser suggestions ("Manish_ProductX_Hook#1") for ads with no
 * resolved assignment and ad sets with no link on them or their campaign.
 * Read-only: approve one by POSTing its `approve` body to /links.
 */

type Context = { params: Promise<{ workspaceId: string }> };

const scopeSchema = z.enum(["ad", "ad_set"]).nullable();

export async function GET(request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const scope = scopeSchema.safeParse(request.nextUrl.searchParams.get("scope"));
  if (!scope.success) return apiError("invalid_request", 'scope must be "ad" or "ad_set".');
  const scopes: SuggestionScope[] = scope.data === null ? ["ad_set", "ad"] : [scope.data];

  const ctx = { supabase, workspaceId };
  const [adSets, ads, links, assignments, editors, products] = await Promise.all([
    loadAdSets(ctx),
    loadAds(ctx),
    loadActiveLinks(ctx),
    loadAssignments(ctx),
    loadEditors(ctx),
    loadProducts(ctx),
  ]);
  if (
    adSets.kind === "error" ||
    ads.kind === "error" ||
    links.kind === "error" ||
    assignments.kind === "error" ||
    editors.kind === "error" ||
    products.kind === "error"
  ) {
    return apiError("server_error", "Could not load suggestions.");
  }

  const suggestions = buildSuggestions({
    scopes,
    adSets: adSets.rows,
    ads: ads.rows,
    links: links.rows,
    assignments: assignments.rows,
    editors: editors.rows,
    products: products.rows,
  });
  return NextResponse.json({ suggestions });
}
