import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dashboard, filterSearch } from "./dashboard";
import { filters } from "./model";

const search = vi.hoisted(() => ({ value: "" }));
const requested = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search.value),
  usePathname: () => "/leaderboard",
}));
vi.mock("../shell", () => ({ metricsUpdatedEvent: "vayu:metrics-updated" }));
vi.mock("./use-data", () => ({
  useData: (_workspace: number, path: string | null) => {
    requested(path);
    const scoreboard = { currency: "INR", role: null, attribution_settling: false, editors: [], team_totals: null };
    return { meta: undefined, result: { data: { scoreboard } }, retry: () => {} };
  },
}));

afterEach(() => {
  search.value = "";
  requested.mockClear();
});

const form = (): [string, string][] => [
  ["from", "2026-12-01"],
  ["to", "2026-12-05"],
  ["product_id", ""],
  ["role", "hook"],
];

describe("financial view keeps the leaderboard table in the URL", () => {
  it("survives applying filters and stays out of the API query", () => {
    const current = new URLSearchParams("tab=financial&view=table&show=creatives");
    const next = filterSearch(form(), { current, path: "/leaderboard" });
    expect(next.toString()).toBe("from=2026-12-01&to=2026-12-05&role=hook&tab=financial&show=creatives");
    expect(filters(next, "2026-12-20").toString()).toBe("from=2026-12-01&to=2026-12-05&role=hook");
  });

  it("is not added when the editors table was showing", () => {
    const current = new URLSearchParams("tab=financial");
    expect(filterSearch(form(), { current, path: "/leaderboard" }).has("show")).toBe(false);
  });

  it.each(["cards", "table", "matrix"])("shows Financials without a view switcher for legacy %s links", (view) => {
    search.value = `tab=financial&from=2026-12-01&to=2026-12-05&show=creatives&view=${view}`;
    const html = renderToStaticMarkup(createElement(Dashboard, { workspace: 7, today: "2026-12-20" }));
    expect(html).toContain(">Financials</h2>");
    expect(html).not.toMatch(/Financial view|>Cards<|>Ranking<|>Matrix</);
    expect(requested).toHaveBeenCalledWith("/scoreboard?from=2026-12-01&to=2026-12-05");
  });
});
