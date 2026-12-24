import type { AdRow, AdSetRow, AssignmentRow, EditorRole, LinkRow } from "./ad-tree";
import { suggestFromName, type FieldSuggestion } from "./name-parser";

/**
 * Link suggestions for unmapped ads and ad sets, from their names.
 * Pure. Each suggestion carries the exact POST /links body to approve it
 * in one click; nothing is ever saved here.
 */

export type SuggestionScope = "ad" | "ad_set";

export type Suggestion = {
  target: { scope: SuggestionScope; id: number; name: string };
  editor: FieldSuggestion | null;
  product: FieldSuggestion | null;
  role: { value: EditorRole; source: "keyword" | "default" };
  confidence: number;
  /**
   * Ready-to-send POST /links body. Null unless the editor matched
   * unambiguously and the product did not match ambiguously: on a tie (e.g.
   * "Manish" vs Manish Kumar and Manish Sharma) the user must pick a
   * candidate first. With no product match it links the editor alone
   * (product_id null: the workspace targets apply).
   */
  approve: {
    target: { scope: SuggestionScope; id: number };
    editor_id: number;
    product_id: number | null;
    role: EditorRole;
  } | null;
};

type Named = { id: number; name: string; is_active: boolean };

export function buildSuggestions({
  scopes,
  adSets,
  ads,
  links,
  assignments,
  editors,
  products,
}: {
  scopes: readonly SuggestionScope[];
  adSets: readonly Pick<AdSetRow, "id" | "campaign_id" | "name">[];
  ads: readonly Pick<AdRow, "id" | "name">[];
  links: readonly Pick<LinkRow, "scope" | "campaign_id" | "ad_set_id">[];
  assignments: readonly Pick<AssignmentRow, "ad_id">[];
  editors: readonly Named[];
  products: readonly Named[];
}): Suggestion[] {
  // Only active editors/products are offered: archived ones can't be linked.
  const activeEditors = editors.filter((e) => e.is_active);
  const activeProducts = products.filter((p) => p.is_active);

  const suggest = (scope: SuggestionScope, id: number, name: string): Suggestion => {
    const parsed = suggestFromName({ name, editors: activeEditors, products: activeProducts });
    return {
      target: { scope, id, name },
      editor: parsed.editor,
      product: parsed.product,
      role: parsed.role,
      confidence: parsed.confidence,
      approve:
        parsed.editor && !parsed.editor.ambiguous && !parsed.product?.ambiguous
          ? {
              target: { scope, id },
              editor_id: parsed.editor.best.id,
              product_id: parsed.product?.best.id ?? null,
              role: parsed.role.value,
            }
          : null,
    };
  };

  const out: Suggestion[] = [];
  if (scopes.includes("ad_set")) {
    // Unmapped ad set: no active link on it or on its campaign (any role).
    const linkedSets = new Set(links.filter((l) => l.scope === "ad_set").map((l) => l.ad_set_id));
    const linkedCampaigns = new Set(links.filter((l) => l.scope === "campaign").map((l) => l.campaign_id));
    for (const set of adSets) {
      if (!linkedSets.has(set.id) && !linkedCampaigns.has(set.campaign_id)) out.push(suggest("ad_set", set.id, set.name));
    }
  }
  if (scopes.includes("ad")) {
    // Unmapped ad: no resolved assignment for any role.
    const mapped = new Set(assignments.map((a) => a.ad_id));
    for (const ad of ads) {
      if (!mapped.has(ad.id)) out.push(suggest("ad", ad.id, ad.name));
    }
  }
  // Best first; ad sets before ads at equal confidence (one approval covers many ads).
  return out.sort(
    (a, b) =>
      b.confidence - a.confidence ||
      (a.target.scope === b.target.scope ? 0 : a.target.scope === "ad_set" ? -1 : 1) ||
      a.target.id - b.target.id,
  );
}
