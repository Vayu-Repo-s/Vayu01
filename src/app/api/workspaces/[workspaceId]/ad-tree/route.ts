import { NextResponse, type NextRequest } from "next/server";
import { apiError, parseId, requireWorkspaceManager } from "@/lib/api/http";
import { buildAdTree } from "@/lib/connect/ad-tree";
import {
  loadActiveLinks,
  loadAdSets,
  loadAds,
  loadAssignments,
  loadCampaigns,
  loadEditors,
  loadProducts,
} from "@/lib/connect/load";

/**
 * GET /api/workspaces/:workspaceId/ad-tree[?campaign_id=] (Owner/Admin)
 *
 * Campaigns → ad sets → ads for the Assign screen. Each level carries
 * its direct active links; each ad carries its resolved assignments per
 * role (`source_scope` says whether it is the ad's own link or inherited
 * from its ad set / campaign) and `unmapped` when it has none. `editors`
 * and `products` (archived ones included, flagged) name the ids.
 * No spend or other metrics.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const campaignParam = request.nextUrl.searchParams.get("campaign_id");
  const campaignId = campaignParam === null ? null : parseId(campaignParam);
  if (campaignParam !== null && campaignId === null) {
    return apiError("invalid_request", "campaign_id must be a positive integer.");
  }

  const scope = { supabase, workspaceId, campaignId };
  const [campaigns, adSets, ads, links, assignments, editors, products] = await Promise.all([
    loadCampaigns(scope),
    loadAdSets(scope),
    loadAds(scope),
    loadActiveLinks(scope),
    loadAssignments(scope),
    loadEditors(scope),
    loadProducts(scope),
  ]);
  if (
    campaigns.kind === "error" ||
    adSets.kind === "error" ||
    ads.kind === "error" ||
    links.kind === "error" ||
    assignments.kind === "error" ||
    editors.kind === "error" ||
    products.kind === "error"
  ) {
    return apiError("server_error", "Could not load the ad tree.");
  }

  return NextResponse.json({
    campaigns: buildAdTree({
      campaigns: campaigns.rows,
      adSets: adSets.rows,
      ads: ads.rows,
      links: links.rows,
      assignments: assignments.rows,
    }),
    editors: editors.rows,
    products: products.rows,
  });
}
