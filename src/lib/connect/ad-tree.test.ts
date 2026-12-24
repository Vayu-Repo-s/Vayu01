import { describe, expect, it } from "vitest";
import { buildAdTree, type AdRow, type LinkRow } from "./ad-tree";
import { buildSuggestions } from "./suggestions";

const campaign = { id: 1, connection_id: 7, meta_campaign_id: "c1", name: "Prospecting", status: "ACTIVE", effective_status: "ACTIVE" };
const adSet = (id: number, campaign_id = 1) => ({ id, campaign_id, meta_adset_id: `s${id}`, name: `Set ${id}`, status: null, effective_status: null });
const ad = (id: number, ad_set_id: number, name = `Ad ${id}`): AdRow => ({
  id,
  campaign_id: 1,
  ad_set_id,
  meta_ad_id: `a${id}`,
  name,
  status: "ACTIVE",
  effective_status: "ACTIVE",
  thumbnail_url: `https://img.example.com/${id}.jpg`,
  video_id: `v${id}`,
  video_length_sec: 30,
  creative_unit_key: `video:v${id}`,
});
const link = (over: Partial<LinkRow> & Pick<LinkRow, "id" | "scope">): LinkRow => ({
  role: "full",
  editor_id: 5,
  product_id: 9,
  source: "manual",
  campaign_id: null,
  ad_set_id: null,
  ad_id: null,
  assigned_at: "2026-12-18T00:00:00Z",
  ...over,
});

describe("buildAdTree", () => {
  it("nests levels, attaches direct links per level and resolved assignments per ad", () => {
    const tree = buildAdTree({
      campaigns: [campaign],
      adSets: [adSet(10), adSet(11)],
      ads: [ad(100, 10), ad(101, 10), ad(102, 11)],
      links: [
        link({ id: 1, scope: "campaign", campaign_id: 1, role: "hook", editor_id: 5 }),
        link({ id: 2, scope: "ad", ad_id: 101, role: "hook", editor_id: 6 }),
      ],
      assignments: [
        { ad_id: 100, role: "hook", editor_id: 5, product_id: 9, link_id: 1, source_scope: "campaign" },
        { ad_id: 101, role: "hook", editor_id: 6, product_id: 9, link_id: 2, source_scope: "ad" },
        { ad_id: 999, role: "hook", editor_id: 6, product_id: 9, link_id: 2, source_scope: "ad" }, // outside the tree: ignored
        { ad_id: null, role: null, editor_id: null, product_id: null, link_id: null, source_scope: null },
      ],
    });

    expect(tree).toHaveLength(1);
    const [c] = tree;
    expect(c?.links.map((l) => l.id)).toEqual([1]);
    expect(c?.links[0]).not.toHaveProperty("campaign_id");
    expect(c?.ad_sets.map((s) => s.id)).toEqual([10, 11]);
    const [inherited, overridden] = c?.ad_sets[0]?.ads ?? [];
    expect(inherited).toMatchObject({ id: 100, thumbnail_url: "https://img.example.com/100.jpg", video_id: "v100", unmapped: false, links: [] });
    expect(inherited?.assignments).toEqual([
      { role: "hook", editor_id: 5, product_id: 9, link_id: 1, source_scope: "campaign", inherited: true },
    ]);
    expect(overridden?.assignments[0]).toMatchObject({ editor_id: 6, source_scope: "ad", inherited: false });
    expect(overridden?.links.map((l) => l.id)).toEqual([2]);
    expect(c?.ad_sets[1]?.ads[0]).toMatchObject({ id: 102, unmapped: true, assignments: [] });
  });

  it.each([
    ["https://img.example.com/a.jpg?x=1", "https://img.example.com/a.jpg?x=1"],
    ["  https://img.example.com/a.jpg ", "https://img.example.com/a.jpg"],
    ["http://img.example.com/a.jpg", null],
    ["javascript:alert(1)", null],
    ["data:image/png;base64,AAAA", null],
    ["//img.example.com/a.jpg", null],
    ["", null],
    [null, null],
  ])("returns thumbnail %j as %j", (stored, expected) => {
    const tree = buildAdTree({
      campaigns: [campaign],
      adSets: [adSet(10)],
      ads: [{ ...ad(100, 10), thumbnail_url: stored }],
      links: [],
      assignments: [],
    });
    expect(tree[0]?.ad_sets[0]?.ads[0]?.thumbnail_url).toBe(expected);
  });

  it("orders roles full, hook, body, cta", () => {
    const tree = buildAdTree({
      campaigns: [campaign],
      adSets: [adSet(10)],
      ads: [ad(100, 10)],
      links: [],
      assignments: (["cta", "body", "full", "hook"] as const).map((role, i) => ({
        ad_id: 100, role, editor_id: 5, product_id: 9, link_id: i + 1, source_scope: "ad_set" as const,
      })),
    });
    expect(tree[0]?.ad_sets[0]?.ads[0]?.assignments.map((a) => a.role)).toEqual(["full", "hook", "body", "cta"]);
  });

  it("keeps a NULL-product assignment (the ad is mapped) and exposes each link's source", () => {
    const tree = buildAdTree({
      campaigns: [campaign],
      adSets: [adSet(10)],
      ads: [ad(100, 10)],
      links: [link({ id: 3, scope: "ad_set", ad_set_id: 10, product_id: null, source: "auto_ai" })],
      assignments: [{ ad_id: 100, role: "full", editor_id: 5, product_id: null, link_id: 3, source_scope: "ad_set" }],
    });
    const set = tree[0]?.ad_sets[0];
    expect(set?.links).toEqual([
      { id: 3, scope: "ad_set", role: "full", editor_id: 5, product_id: null, source: "auto_ai", assigned_at: "2026-12-18T00:00:00Z" },
    ]);
    expect(set?.ads[0]).toMatchObject({
      unmapped: false,
      assignments: [{ role: "full", editor_id: 5, product_id: null, link_id: 3, source_scope: "ad_set", inherited: true }],
    });
  });
});

describe("buildSuggestions", () => {
  const editors = [
    { id: 5, name: "Manish", is_active: true },
    { id: 6, name: "Ravi", is_active: false },
  ];
  const products = [{ id: 9, name: "Product X", is_active: true }];

  it("suggests only for unmapped ads and ad sets, with an approve body, and never for archived editors", () => {
    const suggestions = buildSuggestions({
      scopes: ["ad_set", "ad"],
      adSets: [
        { id: 10, campaign_id: 1, name: "Manish_ProductX_Hook" },
        { id: 11, campaign_id: 2, name: "Linked set" },
        { id: 12, campaign_id: 3, name: "Under linked campaign" },
      ],
      ads: [
        { id: 100, name: "Manish_ProductX_Body#2" },
        { id: 101, name: "Mapped ad" },
        { id: 102, name: "Ravi_ProductX_cta" },
      ],
      links: [
        { scope: "ad_set", campaign_id: null, ad_set_id: 11 },
        { scope: "campaign", campaign_id: 3, ad_set_id: null },
      ],
      assignments: [{ ad_id: 101 }],
      editors,
      products,
    });

    expect(suggestions.map((s) => `${s.target.scope}:${s.target.id}`)).toEqual(["ad_set:10", "ad:100", "ad:102"]);
    expect(suggestions[0]?.approve).toEqual({ target: { scope: "ad_set", id: 10 }, editor_id: 5, product_id: 9, role: "hook" });
    expect(suggestions[1]?.approve).toMatchObject({ target: { scope: "ad", id: 100 }, role: "body" });
    expect(suggestions[2]).toMatchObject({ editor: null, approve: null, confidence: 0 });
  });

  it("withholds approve while the editor or product match is ambiguous", () => {
    const tiedEditors = [
      { id: 7, name: "Manish Kumar", is_active: true },
      { id: 8, name: "Manish Sharma", is_active: true },
    ];
    const tiedProducts = [
      { id: 20, name: "Glow Serum", is_active: true },
      { id: 21, name: "Glow Cream", is_active: true },
    ];
    const run = (name: string, e: typeof editors, p: typeof products) =>
      buildSuggestions({ scopes: ["ad"], adSets: [], ads: [{ id: 100, name }], links: [], assignments: [], editors: e, products: p })[0];

    const editorTie = run("Manish_ProductX_hook", tiedEditors, products);
    expect(editorTie?.editor).toMatchObject({ best: { id: 7 }, ambiguous: true });
    expect(editorTie?.editor?.alternatives.map((a) => a.id)).toEqual([8]);
    expect(editorTie?.product).toMatchObject({ best: { id: 9 }, ambiguous: false });
    expect(editorTie?.approve).toBeNull();

    const productTie = run("Manish_Glow_hook", editors, tiedProducts);
    expect(productTie?.product).toMatchObject({ ambiguous: true });
    expect(productTie?.approve).toBeNull();

    // Spelling the full name out resolves the tie.
    expect(run("ManishSharma_ProductX_hook", tiedEditors, products)?.approve).toEqual({
      target: { scope: "ad", id: 100 },
      editor_id: 8,
      product_id: 9,
      role: "hook",
    });
  });

  it("approves an editor alone (product_id null) when no product matches, but not on a product tie", () => {
    const run = (name: string, p: typeof products) =>
      buildSuggestions({ scopes: ["ad"], adSets: [], ads: [{ id: 100, name }], links: [], assignments: [], editors, products: p })[0];

    const editorOnly = run("Manish_Hook", products);
    expect(editorOnly?.product).toBeNull();
    expect(editorOnly?.confidence).toBe(1);
    expect(editorOnly?.approve).toEqual({ target: { scope: "ad", id: 100 }, editor_id: 5, product_id: null, role: "hook" });

    const tied = [
      { id: 20, name: "Glow Serum", is_active: true },
      { id: 21, name: "Glow Cream", is_active: true },
    ];
    expect(run("Manish_Glow_hook", tied)?.approve).toBeNull();
    expect(run("ProductX_hook", products)?.approve).toBeNull();
  });

  it("limits to the requested scope", () => {
    const suggestions = buildSuggestions({
      scopes: ["ad"],
      adSets: [{ id: 10, campaign_id: 1, name: "Manish_ProductX" }],
      ads: [{ id: 100, name: "Manish_ProductX" }],
      links: [],
      assignments: [],
      editors,
      products,
    });
    expect(suggestions.map((s) => s.target.scope)).toEqual(["ad"]);
  });
});
