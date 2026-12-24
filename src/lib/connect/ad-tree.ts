import { isHttpsUrl } from "@/lib/validation/https-url";

/**
 * Nest campaigns → ad sets → ads for the Assign screen, with the links
 * set directly on each level and each ad's resolved assignments (from the
 * ad_editor_assignments view: Ad > Ad Set > Campaign, per role).
 *
 * Pure. No metrics here: this screen is about who made what.
 */

export type EditorRole = "full" | "hook" | "body" | "cta";
export type LinkScope = "campaign" | "ad_set" | "ad";
/** manual: an Owner/Admin linked it. auto_ai: the ad-set classifier did (ad-set scope, no product). */
export type LinkSource = "manual" | "auto_ai";

export type CampaignRow = {
  id: number;
  connection_id: number;
  meta_campaign_id: string;
  name: string;
  status: string | null;
  effective_status: string | null;
};

export type AdSetRow = {
  id: number;
  campaign_id: number;
  meta_adset_id: string;
  name: string;
  status: string | null;
  effective_status: string | null;
};

export type AdRow = {
  id: number;
  campaign_id: number;
  ad_set_id: number;
  meta_ad_id: string;
  name: string;
  status: string | null;
  effective_status: string | null;
  thumbnail_url: string | null;
  video_id: string | null;
  video_length_sec: number | null;
  creative_unit_key: string | null;
};

export type LinkRow = {
  id: number;
  scope: LinkScope;
  role: EditorRole;
  editor_id: number;
  /** NULL: no product; the workspace targets apply. */
  product_id: number | null;
  source: LinkSource;
  campaign_id: number | null;
  ad_set_id: number | null;
  ad_id: number | null;
  assigned_at: string;
};

/** A row of the ad_editor_assignments view (its columns are nullable in the generated types). */
export type AssignmentRow = {
  ad_id: number | null;
  role: EditorRole | null;
  editor_id: number | null;
  product_id: number | null;
  link_id: number | null;
  source_scope: LinkScope | null;
};

export type Assignment = {
  role: EditorRole;
  editor_id: number;
  /** NULL: the link has no product (workspace targets). */
  product_id: number | null;
  link_id: number;
  /** Where it comes from: "ad" is a direct link; "ad_set"/"campaign" are inherited. */
  source_scope: LinkScope;
  inherited: boolean;
};

export type DirectLink = Omit<LinkRow, "campaign_id" | "ad_set_id" | "ad_id">;

/** `thumbnail_url` here is a trimmed https link or null, never the raw stored value. */
export type AdNode = AdRow & { links: DirectLink[]; assignments: Assignment[]; unmapped: boolean };
export type AdSetNode = AdSetRow & { links: DirectLink[]; ads: AdNode[] };
export type CampaignNode = CampaignRow & { links: DirectLink[]; ad_sets: AdSetNode[] };

const ROLE_ORDER: Record<EditorRole, number> = { full: 0, hook: 1, body: 2, cta: 3 };

function direct({ id, scope, role, editor_id, product_id, source, assigned_at }: LinkRow): DirectLink {
  return { id, scope, role, editor_id, product_id, source, assigned_at };
}

/** Rows may predate the sync's own https check. The same rule as the Creative Library. */
function httpsOrNull(url: string | null): string | null {
  const trimmed = url?.trim();
  return trimmed && isHttpsUrl(trimmed) ? trimmed : null;
}

function groupBy<T, K>(rows: readonly T[], key: (row: T) => K | null): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const row of rows) {
    const k = key(row);
    if (k === null) continue;
    const list = map.get(k);
    if (list) list.push(row);
    else map.set(k, [row]);
  }
  return map;
}

function toAssignment(row: AssignmentRow): Assignment | null {
  if (
    row.role === null ||
    row.editor_id === null ||
    row.link_id === null ||
    row.source_scope === null
  ) {
    return null;
  }
  return {
    role: row.role,
    editor_id: row.editor_id,
    product_id: row.product_id,
    link_id: row.link_id,
    source_scope: row.source_scope,
    inherited: row.source_scope !== "ad",
  };
}

const byRole = (a: { role: EditorRole }, b: { role: EditorRole }) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role];

export function buildAdTree({
  campaigns,
  adSets,
  ads,
  links,
  assignments,
}: {
  campaigns: readonly CampaignRow[];
  adSets: readonly AdSetRow[];
  ads: readonly AdRow[];
  links: readonly LinkRow[];
  assignments: readonly AssignmentRow[];
}): CampaignNode[] {
  const linksByScope = (scope: LinkScope, key: (l: LinkRow) => number | null) =>
    groupBy(
      links.filter((l) => l.scope === scope),
      key,
    );
  const campaignLinks = linksByScope("campaign", (l) => l.campaign_id);
  const adSetLinks = linksByScope("ad_set", (l) => l.ad_set_id);
  const adLinks = linksByScope("ad", (l) => l.ad_id);
  const assignmentsByAd = groupBy(assignments, (a) => a.ad_id);
  const adsBySet = groupBy(ads, (a) => a.ad_set_id);
  const setsByCampaign = groupBy(adSets, (s) => s.campaign_id);

  const adNode = (ad: AdRow): AdNode => {
    const resolved = (assignmentsByAd.get(ad.id) ?? [])
      .map(toAssignment)
      .filter((a): a is Assignment => a !== null)
      .sort(byRole);
    return {
      ...ad,
      thumbnail_url: httpsOrNull(ad.thumbnail_url),
      links: (adLinks.get(ad.id) ?? []).map(direct).sort(byRole),
      assignments: resolved,
      unmapped: resolved.length === 0,
    };
  };

  return campaigns.map((campaign) => ({
    ...campaign,
    links: (campaignLinks.get(campaign.id) ?? []).map(direct).sort(byRole),
    ad_sets: (setsByCampaign.get(campaign.id) ?? []).map((set) => ({
      ...set,
      links: (adSetLinks.get(set.id) ?? []).map(direct).sort(byRole),
      ads: (adsBySet.get(set.id) ?? []).map(adNode),
    })),
  }));
}
