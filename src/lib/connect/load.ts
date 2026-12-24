import "server-only";
import { selectAll, type UserClient } from "@/lib/api/http";
import type { AdRow, AdSetRow, AssignmentRow, CampaignRow, LinkRow } from "./ad-tree";

/**
 * Paged reads (PostgREST returns at most 1000 rows per request) for the
 * Assign screen. Every query is workspace-scoped and runs through RLS as
 * the signed-in Owner/Admin. No metrics columns are read.
 */

type Loaded<T> = { kind: "ok"; rows: T[] } | { kind: "error"; message: string };

const CAMPAIGN_COLUMNS = "id, connection_id, meta_campaign_id, name, status, effective_status";
const AD_SET_COLUMNS = "id, campaign_id, meta_adset_id, name, status, effective_status";
const AD_COLUMNS =
  "id, campaign_id, ad_set_id, meta_ad_id, name, status, effective_status, thumbnail_url, video_id, video_length_sec, creative_unit_key";
const ACTIVE_LINK_COLUMNS = "id, scope, role, editor_id, product_id, source, campaign_id, ad_set_id, ad_id, assigned_at";
const ASSIGNMENT_COLUMNS = "ad_id, role, editor_id, product_id, link_id, source_scope";

type Scope = { supabase: UserClient; workspaceId: number; campaignId?: number | null };

export function loadCampaigns({ supabase, workspaceId, campaignId = null }: Scope): Promise<Loaded<CampaignRow>> {
  return selectAll((from, to) => {
    let query = supabase.from("campaigns").select(CAMPAIGN_COLUMNS).eq("workspace_id", workspaceId);
    if (campaignId !== null) query = query.eq("id", campaignId);
    return query.order("name").order("id").range(from, to);
  });
}

export function loadAdSets({ supabase, workspaceId, campaignId = null }: Scope): Promise<Loaded<AdSetRow>> {
  return selectAll((from, to) => {
    let query = supabase.from("ad_sets").select(AD_SET_COLUMNS).eq("workspace_id", workspaceId);
    if (campaignId !== null) query = query.eq("campaign_id", campaignId);
    return query.order("name").order("id").range(from, to);
  });
}

export function loadAds({ supabase, workspaceId, campaignId = null }: Scope): Promise<Loaded<AdRow>> {
  return selectAll((from, to) => {
    let query = supabase.from("ads").select(AD_COLUMNS).eq("workspace_id", workspaceId);
    if (campaignId !== null) query = query.eq("campaign_id", campaignId);
    return query.order("name").order("id").range(from, to);
  });
}

export function loadActiveLinks({ supabase, workspaceId }: Scope): Promise<Loaded<LinkRow>> {
  return selectAll((from, to) =>
    supabase
      .from("editor_ad_links")
      .select(ACTIVE_LINK_COLUMNS)
      .eq("workspace_id", workspaceId)
      .is("unlinked_at", null)
      .order("id")
      .range(from, to),
  );
}

/** Resolved per-ad assignments (Ad > Ad Set > Campaign per role). */
export function loadAssignments({ supabase, workspaceId }: Scope): Promise<Loaded<AssignmentRow>> {
  return selectAll((from, to) =>
    supabase
      .from("ad_editor_assignments")
      .select(ASSIGNMENT_COLUMNS)
      .eq("workspace_id", workspaceId)
      .order("ad_id")
      .order("role")
      .range(from, to),
  );
}

export type NamedRow = { id: number; name: string; is_active: boolean };

export function loadEditors({ supabase, workspaceId }: Scope): Promise<Loaded<NamedRow>> {
  return selectAll(async (from, to) => {
    const { data, error } = await supabase
      .from("editors")
      .select("id, display_name, is_active")
      .eq("workspace_id", workspaceId)
      .order("id")
      .range(from, to);
    return { data: data?.map((e) => ({ id: e.id, name: e.display_name, is_active: e.is_active })) ?? null, error };
  });
}

export function loadProducts({ supabase, workspaceId }: Scope): Promise<Loaded<NamedRow>> {
  return selectAll((from, to) =>
    supabase.from("products").select("id, name, is_active").eq("workspace_id", workspaceId).order("id").range(from, to),
  );
}
