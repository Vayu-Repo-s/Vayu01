import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LeaderboardEditor, WorkspaceLeaderboard } from "@/lib/analytics/payloads";
import { ScoreboardRedirect } from "../scoreboard/page";
import { Board, submittedHelp } from "./board";
import { LeaderboardGate } from "./gate";
import { LeaderboardPeriod } from "./period";
import {
  creativeTitle,
  DEFAULT_DISPLAY,
  displayLevel,
  displayLevels,
  editorHref,
  filterQuery,
  isFinancialTab,
  leaderboardIssue,
  leaderboardQuery,
  pageQuery,
  periodLabel,
  shownBoard,
  tabHref,
  watchLeaderboard,
  winRate,
  withBoard,
  type LeaderboardCreative,
  type DisplayLevel,
  type LeaderboardBoard,
} from "./model";
import { FilterForm, Leaderboard } from "./view";

const membership = vi.hoisted(() => vi.fn());
const search = vi.hoisted(() => ({ value: "" }));
vi.mock("../membership", () => ({ currentWorkspace: membership }));
vi.mock("next/cache", () => ({ io: async () => {} }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search.value),
  usePathname: () => "/leaderboard",
  redirect: (to: string) => {
    throw new Error("redirect:" + to);
  },
}));
vi.mock("../shell", () => ({ metricsUpdatedEvent: "vayu:metrics-updated" }));

afterEach(() => {
  search.value = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const editor: LeaderboardEditor = {
  rank: 1,
  editor_id: 3,
  display_name: "Karan Patel",
  level: "intern",
  avatar_url: null,
  is_viewer: true,
  overall_score: 70.9,
  creative_score: 74,
  operations_score: 82,
  volume_score: 40,
  submitted_videos: 6,
  approved_videos: 4,
  winning_creatives: 2,
  qualified_creatives: 5,
  win_rate_pct: 40,
  low_data: { hook: false, hold: true, qualified: false },
};

const data: WorkspaceLeaderboard = {
  date_from: "2026-12-14",
  date_to: "2026-12-20",
  role: null,
  attribution_settling: true,
  editors: [editor, { ...editor, editor_id: 4, rank: null, display_name: "Nia", level: "editor", is_viewer: false }],
  top_creatives: [
    {
      rank: 1,
      unit_key: "vid-1",
      title: "Hook Test A",
      thumbnail_url: "http://insecure.example.org/a.jpg",
      editor_id: 3,
      editor_name: "Karan Patel",
      editor_avatar_url: null,
      role: "hook",
      creative_score: 88,
      hook_rate_pct: 33,
      hold_rate_pct: 20,
      outbound_ctr_pct: null,
      is_short_video: true,
      low_data: true,
      is_winner: true,
    },
  ],
};

const board = (canDrill: boolean, show: LeaderboardBoard = "editors") =>
  renderToStaticMarkup(createElement(Board, { data, workspace: 7, canDrill, show }));

describe("leaderboard filters", () => {
  it("keeps only from, to and role", () => {
    const query = leaderboardQuery(new URLSearchParams("from=a&to=b&role=hook&product_id=2&view=table&tab=financial"));
    expect(query.toString()).toBe("from=a&to=b&role=hook");
  });
  it("builds and labels each period", () => {
    const today = "2026-12-20";
    const input = { from: "2026-12-01", to: "2026-12-05", role: "" };
    const last7 = filterQuery({ ...input, preset: "7d" }, today);
    const last30 = filterQuery({ ...input, preset: "30d", role: "cta" }, today);
    expect(last7.toString()).toBe("");
    expect(last30.toString()).toBe("from=2026-11-21&to=2026-12-20&role=cta");
    expect(periodLabel(last7, today)).toBe("Last 7 days");
    expect(periodLabel(last30, today)).toBe("Last 30 days");
    expect(periodLabel(filterQuery({ ...input, preset: "custom" }, today), today)).toBe("Dec 1, 2026 – Dec 5, 2026");
  });
  it("rejects half a period, bad dates and unknown roles", () => {
    const issue = (query: string) => leaderboardIssue(new URLSearchParams(query));
    expect(issue("")).toBeNull();
    expect(issue("role=hook")).toBeNull();
    expect(issue("from=2026-12-01")).toMatch(/both/);
    expect(issue("from=2026-12-02&to=2026-12-01")).toMatch(/Start date/);
    expect(issue("role=boss")).toMatch(/role/);
  });
  it("opens the financial view for tab and old scoreboard parameters", () => {
    const tab = (query: string) => isFinancialTab(new URLSearchParams(query));
    expect(tab("")).toBe(false);
    expect(tab("tab=financial")).toBe(true);
    expect(tab("view=matrix")).toBe(true);
    expect(tab("product_id=2")).toBe(true);
    expect(tabHref(new URLSearchParams("role=hook&view=table&product_id=2"), false)).toBe("/leaderboard?role=hook");
  });
});

describe("creatives display name", () => {
  const today = "2026-12-20";
  const filterForm = (query: string, board: LeaderboardBoard) =>
    renderToStaticMarkup(
      createElement(FilterForm, { query: new URLSearchParams(query), today, board, apply: vi.fn() }),
    );
  const countBadge = (html: string) => html.match(/>(\d)<span class="sr-only"> active/)?.[1];
  const named: LeaderboardCreative = { ...data.top_creatives[0], ad_set_name: "Broad US", campaign_name: "Spring Sale" };
  const creatives = (...list: LeaderboardCreative[]) => ({ ...data, top_creatives: list });
  const rows = (list: LeaderboardCreative[], display?: DisplayLevel) =>
    renderToStaticMarkup(
      createElement(Board, { data: creatives(...list), workspace: 7, canDrill: false, show: "creatives", display }),
    );

  it("reads the display level from the URL, defaulting to Ad", () => {
    const read = (query: string) => displayLevel(new URLSearchParams(query));
    expect(read("")).toBe("ad");
    expect(read("display=campaign")).toBe("campaign");
    expect(read("display=ad_set")).toBe("ad_set");
    expect(read("display=ad")).toBe("ad");
    expect(read("display=nonsense")).toBe("ad");
    expect(DEFAULT_DISPLAY).toBe("ad");
    expect(displayLevels.map(([, label]) => label)).toEqual(["Campaign", "Ad set", "Ad"]);
  });

  it("picks the row title by level and falls back to the ad name when missing", () => {
    expect(creativeTitle(named, "ad")).toBe("Hook Test A");
    expect(creativeTitle(named, "ad_set")).toBe("Broad US");
    expect(creativeTitle(named, "campaign")).toBe("Spring Sale");
    // Older payloads, nulls and blanks fall back to the ad name.
    expect(creativeTitle(data.top_creatives[0], "campaign")).toBe("Hook Test A");
    expect(creativeTitle({ ...named, ad_set_name: null }, "ad_set")).toBe("Hook Test A");
    expect(creativeTitle({ ...named, campaign_name: "   " }, "campaign")).toBe("Hook Test A");
    expect(creativeTitle({ ...named, title: null, campaign_name: null }, "campaign")).toBe("Untitled creative");
    expect(creativeTitle({ ...named, title: null }, "ad")).toBe("Untitled creative");
  });

  it("keeps the display choice out of the API query, on every board", () => {
    const params = new URLSearchParams("show=creatives&from=2026-12-01&to=2026-12-05&role=hook&display=campaign");
    expect(leaderboardQuery(params).toString()).toBe("from=2026-12-01&to=2026-12-05&role=hook");
    expect(leaderboardQuery(new URLSearchParams("display=ad_set&role=hook")).toString()).toBe("role=hook");
  });

  it("keeps the display choice in the page URL on Creatives only, never on Editors or the financial view", () => {
    expect(pageQuery(new URLSearchParams("show=creatives&role=hook&display=campaign")).toString()).toBe(
      "role=hook&display=campaign",
    );
    // The default stays out of the URL.
    expect(pageQuery(new URLSearchParams("show=creatives&role=hook&display=ad")).toString()).toBe("role=hook");
    expect(pageQuery(new URLSearchParams("role=hook&display=campaign")).toString()).toBe("role=hook");
    expect(withBoard(new URLSearchParams("role=hook&display=ad_set"), "editors").toString()).toBe("role=hook");
    expect(withBoard(new URLSearchParams("role=hook&display=ad_set"), "creatives").toString()).toBe(
      "role=hook&display=ad_set&show=creatives",
    );
    const creativesParams = new URLSearchParams("show=creatives&role=hook&display=ad_set");
    expect(tabHref(creativesParams, false)).toBe("/leaderboard?role=hook&display=ad_set&show=creatives");
    expect(tabHref(creativesParams, true)).toBe("/leaderboard?role=hook&show=creatives&tab=financial");
    expect(tabHref(new URLSearchParams("role=hook&display=ad_set"), false)).toBe("/leaderboard?role=hook");
  });

  it("builds the Filters submission with the display level, keeping dates and role", () => {
    const input = { preset: "7d" as const, from: "", to: "", role: "cta" };
    expect(filterQuery({ ...input, display: "campaign" }, today).toString()).toBe("role=cta&display=campaign");
    expect(filterQuery({ ...input, display: "ad_set" }, today).toString()).toBe("role=cta&display=ad_set");
    expect(filterQuery({ ...input, display: "ad" }, today).toString()).toBe("role=cta");
    expect(filterQuery(input, today).toString()).toBe("role=cta");
    expect(filterQuery({ ...input, preset: "30d", display: "campaign" }, today).toString()).toBe(
      "from=2026-11-21&to=2026-12-20&role=cta&display=campaign",
    );
    expect(filterQuery({ ...input, preset: "custom", from: "2026-12-01", to: "2026-12-05", display: "ad_set" }, today).toString()).toBe(
      "from=2026-12-01&to=2026-12-05&role=cta&display=ad_set",
    );
  });

  it("shows a Display name select, with no search field, in the Filters form on Creatives only", () => {
    const html = filterForm("show=creatives", "creatives");
    expect(html).toContain("Display name");
    expect(html).toMatch(/<select[^>]*name="display"/);
    expect(html).toMatch(/<option value="campaign"[^>]*>Campaign<\/option>/);
    expect(html).toMatch(/<option value="ad_set"[^>]*>Ad set<\/option>/);
    expect(html).toMatch(/<option value="ad"[^>]*>Ad<\/option>/);
    expect(html).toMatch(/<option value="ad" selected=""/);
    expect(html).not.toContain('type="search"');
    expect(html).not.toContain("Search by");
    // The URL's choice is selected.
    expect(filterForm("show=creatives&display=campaign", "creatives")).toMatch(/<option value="campaign" selected=""/);
    expect(filterForm("show=creatives&display=ad_set", "creatives")).toMatch(/<option value="ad_set" selected=""/);

    const editors = filterForm("display=campaign", "editors");
    expect(editors).not.toContain("Display name");
    expect(editors).not.toContain('name="display"');
  });

  it("counts a non-default display choice as active beside the period and role", () => {
    const count = (query: string) => {
      search.value = query;
      return countBadge(
        renderToStaticMarkup(createElement(Leaderboard, { workspace: 7, today, financial: null })),
      );
    };
    expect(count("show=creatives")).toBeUndefined();
    expect(count("show=creatives&display=ad")).toBeUndefined();
    expect(count("show=creatives&display=campaign")).toBe("1");
    expect(count("show=creatives&display=ad_set&role=hook&from=2026-12-01&to=2026-12-05")).toBe("3");
    // Ignored on Editors.
    expect(count("display=campaign&role=hook")).toBe("1");
  });

  it("titles each creative row by the chosen name, on desktop and mobile, without changing the rows", () => {
    const second: LeaderboardCreative = { ...named, rank: 2, unit_key: "vid-2", title: "Body Test B", ad_set_name: "Lookalike", campaign_name: null };
    const html = (display?: DisplayLevel) => rows([named, second], display);
    const titles = (markup: string) =>
      [...markup.matchAll(/<span class="max-w-full break-words[^"]*" title="([^"]*)">/g)].map((match) => match[1]);
    expect(titles(html())).toEqual(["Hook Test A", "Body Test B"]);
    expect(titles(html("ad"))).toEqual(["Hook Test A", "Body Test B"]);
    expect(titles(html("ad_set"))).toEqual(["Broad US", "Lookalike"]);
    // A missing campaign name falls back to that creative's ad name.
    expect(titles(html("campaign"))).toEqual(["Spring Sale", "Body Test B"]);
    // The one title is shared by both layouts: the line clamp is a desktop class, the narrow metrics line stays.
    expect(html("campaign")).toContain("@2xl:line-clamp-2");
    expect(html("campaign")).toContain("Outbound CTR");
    // Same rows, same order, same scores whatever the display.
    expect(html("campaign").match(/<tr>/g)).toHaveLength(html("ad").match(/<tr>/g)?.length ?? -1);
    expect(html("ad_set")).toContain("88");
  });

  it("shows the empty text without any search wording", () => {
    const html = renderToStaticMarkup(
      createElement(Board, { data: creatives(), workspace: 7, canDrill: false, show: "creatives", display: "campaign" }),
    );
    expect(html).toContain("No creatives in this period.");
    expect(html).not.toContain("match");
  });
});

describe("leaderboard tables", () => {
  it("shows one editors table with counts, badges and a neutral You badge", () => {
    const html = board(false);
    for (const text of [
      "<caption class=\"sr-only\">Top editors</caption>",
      "Karan Patel",
      "Intern",
      "You",
      "Low Data",
      "Approved videos",
      "Win rate",
      "6 submitted</button> · 4 approved · 2 wins · 40% (2 / 5) win rate",
      "70.9",
      "Unranked",
    ]) {
      expect(html).toContain(text);
    }
    expect(html.match(/<table/g)).toHaveLength(1);
    expect(html).not.toContain("Hook Test A");
    expect(html).not.toContain("bg-primary/5");
    expect(html).toMatch(/data-variant="secondary"[^>]*>You</);
    expect(winRate({ ...editor, qualified_creatives: 0, winning_creatives: 0, win_rate_pct: null })).toBe("— (0 / 0)");
  });
  it("puts Submitted before Approved videos, explained on desktop and mobile", () => {
    const html = board(false);
    const head = html.slice(html.indexOf("<thead"), html.indexOf("</thead>"));
    expect(head.indexOf("Submitted</button>")).toBeGreaterThan(-1);
    expect(head.indexOf("Submitted</button>")).toBeLessThan(head.indexOf("Approved videos"));
    expect(html).toMatch(/<button [^>]*type="button"[^>]*>6 submitted<\/button>/);
    expect(html).toMatch(/>6<\/td><td[^>]*>4<\/td>/);
    expect(submittedHelp).toMatch(/first submitted in the selected period.*Resubmissions are not counted/);
    expect(board(false, "creatives")).not.toMatch(/submitted/i);
  });
  it("shows the creatives table alone with craft metrics", () => {
    const html = board(false, "creatives");
    for (const text of ["Hook Test A", "Karan Patel", "Winner", "&lt;15s", "Completion hold", "Outbound CTR", "88"]) {
      expect(html).toContain(text);
    }
    expect(html.match(/<table/g)).toHaveLength(1);
    expect(html).not.toContain("Approved videos");
    expect(html).not.toContain("insecure.example.org");
  });
  it("gives medals to ranks 1 to 3, then plain numbers", () => {
    const ranked = [1, 2, 3, 4].map((rank) => ({ ...editor, editor_id: rank, rank }));
    const html = renderToStaticMarkup(
      createElement(Board, { data: { ...data, editors: ranked }, workspace: 7, canDrill: false, show: "editors" }),
    );
    for (const text of ["Rank 1, gold medal", "Rank 2, silver medal", "Rank 3, bronze medal", "🥇", "🥈", "🥉", ">4</td>"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("Rank 4,");
  });
  it.each(["editors", "creatives"] as const)("keeps %s rows neutral, with a shared medal for ties", (show) => {
    const ranks = [1, 1, 3, 2, 4];
    const ranked = {
      ...data,
      editors: ranks.map((rank, index) => ({ ...editor, editor_id: index, rank })),
      top_creatives: ranks.flatMap((rank, index) =>
        data.top_creatives.map((creative) => ({ ...creative, editor_id: index, rank })),
      ),
    };
    const html = renderToStaticMarkup(createElement(Board, { data: ranked, workspace: 7, canDrill: false, show }));
    const body = html.slice(html.indexOf("<tbody"));
    expect(body.match(/<tr[^>]*>/g)).toEqual(ranks.map(() => "<tr>"));
    expect(body.match(/🥇|🥈|🥉/g)).toEqual(["🥇", "🥇", "🥉", "🥈"]);
  });
  it("keeps the chosen table in the URL, out of the API query", () => {
    const params = new URLSearchParams("show=creatives&role=hook");
    expect(shownBoard(params)).toBe("creatives");
    expect(shownBoard(new URLSearchParams("show=other"))).toBe("editors");
    expect(leaderboardQuery(params).toString()).toBe("role=hook");
    expect(withBoard(leaderboardQuery(params), "creatives").toString()).toBe("role=hook&show=creatives");
    expect(withBoard(params, "editors").toString()).toBe("role=hook");
    expect(tabHref(params, false)).toBe("/leaderboard?role=hook&show=creatives");
  });
  it("centres the title over the toggle and filter, leaving the period to the header", () => {
    search.value = "show=creatives&role=hook";
    const html = renderToStaticMarkup(
      createElement(Leaderboard, { workspace: 7, today: "2026-12-20", financial: null }),
    );
    for (const text of ["<h1", "🏆 ", ">Editors</a>", ">Creatives</a>", "Filter", "1<span"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("Last 7 days");
    expect(html).not.toContain("Attribution settling");
    expect(html).toMatch(/aria-current="true"[^>]*href="\/leaderboard\?role=hook&amp;show=creatives"/);
  });
  it("labels the header period from the URL", () => {
    const label = (query: string, canManage = false) => {
      search.value = query;
      return renderToStaticMarkup(createElement(LeaderboardPeriod, { today: "2026-12-20", canManage }));
    };
    expect(label("")).toContain("Last 7 days<");
    expect(label("show=creatives&role=hook")).toContain("Last 7 days · Hook");
    expect(label("from=2026-11-21&to=2026-12-20")).toContain("Last 30 days");
    expect(label("from=2026-12-01&to=2026-12-05")).toContain("Dec 1, 2026 – Dec 5, 2026");
    expect(label("from=2026-12-01")).toContain("Choose a period");
    expect(label("tab=financial", true)).toBe("");
    // Editors never see the financial view, so their period stays.
    expect(label("tab=financial")).toContain("Last 7 days");
  });
  it("links to editor detail only for managers, keeping the filters", () => {
    expect(board(false)).not.toContain("/editors/");
    expect(board(true)).toContain("/editors/3?from=2026-12-14&amp;to=2026-12-20&amp;back=leaderboard");
    expect(editorHref(3, { ...data, role: "hook" })).toContain("role=hook");
  });
});

describe("leaderboard privacy", () => {
  const gate = async (role: string) => {
    membership.mockResolvedValue({ id: 7, role });
    return LeaderboardGate();
  };
  it("creates the financial view only for owners and admins", async () => {
    expect((await gate("editor")).props.financial).toBeNull();
    expect((await gate("admin")).props.financial).not.toBeNull();
    expect((await gate("owner")).props.financial).not.toBeNull();
  });
  it("gives editors no tab, even with financial parameters in the URL", () => {
    search.value = "tab=financial&view=table";
    const html = renderToStaticMarkup(
      createElement(Leaderboard, { workspace: 7, today: "2026-12-20", financial: null }),
    );
    expect(html).not.toContain("Financial");
    expect(html).toContain("Loading leaderboard");
    expect(html).toContain("Creative scores are based on Hook, Hold, CTR, and Win Rate.");
    expect(html).not.toMatch(/\broas\b/i);

    search.value = "show=creatives";
    const creativesHtml = renderToStaticMarkup(
      createElement(Leaderboard, { workspace: 7, today: "2026-12-20", financial: null }),
    );
    expect(creativesHtml).toContain("Scores and rankings are based on creative metrics (Hook, Hold, and CTR).");
    expect(creativesHtml).not.toMatch(/\broas\b/i);

    const managerHtml = renderToStaticMarkup(
      createElement(Leaderboard, { workspace: 7, today: "2026-12-20", financial: createElement("div", null, "mgr") }),
    );
    expect(managerHtml).not.toContain("Creative scores are based on Hook, Hold, CTR, and Win Rate.");
  });
  it("requests only the leaderboard endpoint and reloads on metrics events", async () => {
    vi.useFakeTimers();
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const fetcher = vi.fn(async () => Response.json({ leaderboard: data }));
    vi.stubGlobal("fetch", fetcher);
    const setState = vi.fn();
    const url = "/api/workspaces/7/leaderboard";
    const stop = watchLeaderboard(7, url, setState);
    await vi.runAllTimersAsync();
    target.dispatchEvent(new CustomEvent("vayu:metrics-updated", { detail: { workspaceId: 7 } }));
    target.dispatchEvent(new CustomEvent("vayu:metrics-updated", { detail: { workspaceId: 8 } }));
    await vi.runAllTimersAsync();
    expect(fetcher.mock.calls.map((call) => String(call.at(0)))).toEqual([url, url]);
    expect(setState).toHaveBeenLastCalledWith({ key: url, data });
    stop();
    vi.useRealTimers();
  });
});

describe("/scoreboard", () => {
  it.each([
    [{}, "/leaderboard"],
    [{ view: "table", from: "2026-12-01", role: ["hook"] }, "/leaderboard?view=table&from=2026-12-01&role=hook"],
  ])("redirects %j with its query", async (params, expected) => {
    await expect(ScoreboardRedirect({ searchParams: Promise.resolve(params) })).rejects.toThrow(
      new Error("redirect:" + expected),
    );
  });
});
