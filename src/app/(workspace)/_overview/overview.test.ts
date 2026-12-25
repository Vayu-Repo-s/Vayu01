import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { OverviewView } from "./dashboard";
import { describeEditorSpend, EditorSpendCard } from "./editor-spend-card";
import type { EditorSpendSummary } from "@/lib/validation/editor-spend";
import {
  buildCreativeUnits, buildDailySeries, buildOverviewSearch, computePeriodTotals,
  pctDelta, resolveOverviewSelection, resolvePeriodCurrency, sortCreatives,
  type OverviewCatalog, type ClientScoreboard,
} from "./model";
import { workspaceAvatar } from "../_manage/avatar";

vi.mock("../shell", () => ({ metricsUpdatedEvent: "vayu:metrics-updated" }));

const today = "2024-03-01";
const selection = resolveOverviewSelection(new URLSearchParams("range=week"), today);
const catalog: OverviewCatalog = {
  settings: { attribution_settling_days: 3, min_spend_qualified: 50, min_purchases_for_win: null,
    target_roas: 2, target_cpa: null, win_rule: "roas", win_unit_mode: "unique_video_id" },
  connections: [{ id: 1, currency: "INR" }],
  campaigns: [{ id: 1, connection_id: 1 }],
  products: [], openBriefs: [],
  editors: [{ id: 1, display_name: "Test Editor", is_active: true, level: "editor", avatar_url: null }],
  assignments: ["hook", "body"].map((_, i) => ({
    ad_id: 1, editor_id: 1, product_id: 2, role: i ? "body" : "hook",
  })),
  ads: [1, 2].map(id => ({
    id, campaign_id: 1, name: "Creative " + id, meta_ad_id: String(id), thumbnail_url: null,
    video_id: "123", video_length_sec: 10, creative_unit_key: "v:123",
    meta_created_at: null, effective_status: null,
  })),
};
const metrics = [
  { date: today, ad_id: 1, spend: 40, purchase_value: 160, purchases: 2, impressions: 500 },
  { date: today, ad_id: 2, spend: 20, purchase_value: 0, purchases: 0, impressions: 200 },
];
const args = { ...selection, ...catalog, workspaceId: 1, matchedAdIds: new Set([1, 2]),
  metrics, observedWindowStart: selection.prevFrom };
const scoreboard: ClientScoreboard = {
  workspace_id: 1, date_from: selection.from, date_to: today, product_id: null, role: null,
  currency: "INR", settling_since: null, attribution_settling: false, editors: [],
  team_totals: { ads_count: 1, editors_count: 1, spend: 40, impressions: 500, purchases: 2,
    purchase_value: 160, roas: 4, cpa: 20 },
};

it("compares adjacent inclusive weeks across leap day and preserves custom filters", () => {
  expect(selection).toMatchObject({ from: "2024-02-24", prevFrom: "2024-02-17", prevTo: "2024-02-23" });
  const custom = { ...selection, preset: "custom" as const, productId: 9 };
  expect(resolveOverviewSelection(new URLSearchParams(buildOverviewSearch(custom)), today)).toEqual(custom);
  expect(resolveOverviewSelection(new URLSearchParams("from=2024-02-31"), today).error).toBeTruthy();
});

it("computes weighted returns, fills missing days and handles zero baselines", () => {
  expect(computePeriodTotals(args)).toMatchObject({ spend: 60, roas: 160 / 60, cpa: 30 });
  const days = buildDailySeries(args);
  expect(days).toHaveLength(7);
  expect(days[0].roas).toBeNull();
  expect(days[6].roas).toBe(160 / 60);
  expect(pctDelta(40, 0)).toBeNull();
  expect(pctDelta(30, 40)).toBe(-25);
});

it("rejects unknown and mixed currencies and isolates private avatars", () => {
  expect(resolvePeriodCurrency({ ...args, connections: [] })).toMatchObject({ reason: "unknown_currency" });
  expect(resolvePeriodCurrency({ ...args, ads: [catalog.ads[0], { ...catalog.ads[1], campaign_id: 2 }],
    campaigns: [...catalog.campaigns, { id: 2, connection_id: 2 }],
    connections: [...catalog.connections, { id: 2, currency: "USD" }],
  })).toMatchObject({ reason: "mixed_currencies" });
  const path = "/api/workspaces/1/avatars/00000000-0000-4000-8000-000000000001.png";
  expect(workspaceAvatar(path, 1)).toBe(path);
  expect(workspaceAvatar(path, 2)).toBeNull();
});

it("deduplicates shared videos and editor roles and keeps low data out of underperformers", () => {
  const units = buildCreativeUnits(args);
  expect(units).toHaveLength(1);
  expect(units[0]).toMatchObject({ spend: 60, isWinner: true, editors: [{ roles: ["hook", "body"] }] });
  const byAd = buildCreativeUnits({ ...args, settings: { ...args.settings, win_unit_mode: "ad_id" } });
  expect(byAd).toHaveLength(2);
  expect(sortCreatives(byAd, "underperforming")).toEqual([]);
});

it("renders the owner gallery and attention queue without a fake playback link", () => {
  const html = renderToStaticMarkup(createElement(OverviewView, {
    workspaceId: 1, selection, products: catalog.products, data: { catalog, scoreboard, metrics }, nowMs: Date.parse(today),
    onSelectPreset: vi.fn(), onSelectProduct: vi.fn(), onApplyCustomDates: vi.fn(),
  }));
  expect(html).toContain("Creative 1");
  expect(html.match(/class="stat-value"/g)).toHaveLength(4);
  expect(html).not.toContain("slot-num");
  expect(html).toContain("1 unlinked ad");
  expect(html).toContain("/leaderboard?tab=financial");
  expect(html).not.toContain("<video");
});

it("keeps the header and filter while a period loads", () => {
  const html = renderToStaticMarkup(createElement(OverviewView, {
    workspaceId: 1, selection, products: [], data: null, fallback: "Loading period", nowMs: Date.parse(today),
    onSelectPreset: vi.fn(), onSelectProduct: vi.fn(), onApplyCustomDates: vi.fn(),
  }));
  expect(html).toContain("Overview</h1>");
  expect(html).toContain('aria-haspopup="dialog"');
  expect(html).toContain("Loading period");
});

it("never presents partial totals at the pagination limit", async () => {
  const { selectAllPages } = await import("./use-overview");
  const batch = Array.from({ length: 1000 }, (_, i) => i);
  const signal = new AbortController().signal;
  const load = (limit: number) => selectAllPages(async (offset) => ({
    data: offset < limit ? batch : [], error: null,
  }), signal);
  expect(await load(100_000)).toHaveLength(100_000);
  await expect(load(101_000)).rejects.toThrow("complete totals");
});

it("blocks editors before the dashboard can load manager data", async () => {
  vi.doMock("../membership", () => ({ currentWorkspace: async () => ({ id: 1, role: "editor" }) }));
  const { OverviewGate } = await import("./gate");
  await expect(OverviewGate()).rejects.toMatchObject({ digest: expect.stringContaining("/my-performance") });
});

it("credits default links and uses product targets only for a single explicit product", () => {
  const hook = { ...catalog.assignments[0], product_id: null };
  const body = catalog.assignments[1];
  const products = [{ id: 2, name: "Serum", is_active: true, target_roas: 10, target_cpa: null }];
  const defaults = buildCreativeUnits({ ...args, products, assignments: [hook] });
  expect(defaults[0]).toMatchObject({ isWinner: true, editors: [{ editorId: 1, roles: ["hook"] }] });
  const mixed = { ...args, products, assignments: [hook, body] };
  expect(buildCreativeUnits(mixed)[0]).toMatchObject({
    isWinner: true, editors: [{ editorId: 1, roles: ["hook", "body"] }],
  });
  expect(buildCreativeUnits({ ...mixed, productId: 2, matchedAdIds: new Set([1]) })[0]).toMatchObject({
    isWinner: false, editors: [{ editorId: 1, roles: ["body"] }],
  });
});

it("refreshes assignments on a workspace event without a connection or sync timestamp", async () => {
  const { watchOverviewPeriod } = await import("./use-overview");
  const events = new EventTarget();
  vi.stubGlobal("window", events);
  const bump = vi.fn();
  const stop = watchOverviewPeriod({
    ...selection, workspaceId: 1, key: "week", skipMetrics: false,
    client: {} as Parameters<typeof watchOverviewPeriod>[0]["client"],
    onState: vi.fn(), onRealtimeBump: bump,
  });
  try {
    const emit = (workspaceId: number) =>
      events.dispatchEvent(new CustomEvent("vayu:metrics-updated", { detail: { workspaceId } }));
    emit(2);
    expect(bump).not.toHaveBeenCalled();
    emit(1);
    expect(bump).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});

it("formats all editor spend summary statuses using the server RPC cost value", () => {
  const base = { workspace_id: 1, date_from: "2024-02-01", date_to: "2024-03-01" };

  // Deliberately pass a cost_per_winning_ad that differs from 6000 / 3 to prove we never recompute in JS.
  const ok: EditorSpendSummary = {
    ...base,
    status: "ok",
    monthly_editor_spend: 6000,
    editor_spend_currency: "USD",
    ad_currency: "USD",
    winning_units: 3,
    cost_per_winning_ad: 1999.99,
  };
  const okDisplay = describeEditorSpend(ok);
  expect(okDisplay.monthlySpendText).toContain("6,000");
  expect(okDisplay.costPerWinnerText).toContain("1,999.99");
  expect(okDisplay.costReason).toBe("3 winning ads");

  expect(
    describeEditorSpend({
      ...base,
      status: "spend_not_set",
      monthly_editor_spend: null,
      editor_spend_currency: null,
      ad_currency: "USD",
      winning_units: 2,
      cost_per_winning_ad: null,
    }),
  ).toMatchObject({ monthlySpendText: "Not set", costPerWinnerText: "—", showSettingsPrompt: true });

  expect(
    describeEditorSpend({
      ...base,
      status: "no_winners",
      monthly_editor_spend: 5000,
      editor_spend_currency: "USD",
      ad_currency: "USD",
      winning_units: 0,
      cost_per_winning_ad: null,
    }),
  ).toMatchObject({ costPerWinnerText: "—", costReason: "No winning ads in the last 30 days yet." });

  expect(
    describeEditorSpend({
      ...base,
      status: "currency_mismatch",
      monthly_editor_spend: 5000,
      editor_spend_currency: "INR",
      ad_currency: "USD",
      winning_units: 2,
      cost_per_winning_ad: null,
    }),
  ).toMatchObject({ costPerWinnerText: "—", costReason: "Spend is in INR, ads are in USD." });

  expect(
    describeEditorSpend({
      ...base,
      status: "mixed_currencies",
      monthly_editor_spend: 5000,
      editor_spend_currency: "USD",
      ad_currency: null,
      winning_units: null,
      cost_per_winning_ad: null,
    }),
  ).toMatchObject({ costPerWinnerText: "—", costReason: "Ad accounts use multiple currencies." });

  expect(
    describeEditorSpend({
      ...base,
      status: "unknown_currency",
      monthly_editor_spend: 5000,
      editor_spend_currency: "USD",
      ad_currency: null,
      winning_units: null,
      cost_per_winning_ad: null,
    }),
  ).toMatchObject({ costPerWinnerText: "—", costReason: "Set a currency on your Meta ad account in Settings." });

  const cardHtml = renderToStaticMarkup(createElement(EditorSpendCard, { summary: ok }));
  expect(cardHtml).toContain("Last 30 days");
  expect(cardHtml).toContain("Monthly Editor Spend");
  expect(cardHtml).toContain("Cost per Winning Ad");
  expect(cardHtml).toContain("/settings?tab=scoring");
});
