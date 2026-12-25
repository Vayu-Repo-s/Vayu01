import type { LeaderboardCreative, LeaderboardEditor, WorkspaceLeaderboard } from "@/lib/analytics/payloads";
import { scheduleCancellable, startCancellable } from "@/lib/request-lifecycle";
import { isHttpsUrl } from "@/lib/validation/https-url";
import { filterError, roles, value } from "../_analytics/model";
import { isAccessLossStatus, workspaceCache } from "../_cache/swr-cache";
import { metricsUpdatedEvent } from "../shell";

export type { LeaderboardCreative, LeaderboardEditor, WorkspaceLeaderboard };
export { roles, value };

type Params = Pick<URLSearchParams, "get">;
export type Preset = "7d" | "30d" | "custom";

export function shiftDay(day: string, days: number) {
  const date = new Date(day + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/**
 * Creatives only: which name titles each creative row. A display choice, not a
 * filter: it stays in the page URL (`display`) and never reaches the API.
 */
export type DisplayLevel = "campaign" | "ad_set" | "ad";
export const displayLevels: readonly [DisplayLevel, string][] = [
  ["campaign", "Campaign"],
  ["ad_set", "Ad set"],
  ["ad", "Ad"],
];
export const DEFAULT_DISPLAY: DisplayLevel = "ad";
export const DISPLAY_PARAM = "display";

/** The chosen display name; anything unknown, or absent, is the default (Ad). */
export function displayLevel(params: Params): DisplayLevel {
  const found = params.get(DISPLAY_PARAM);
  return displayLevels.find(([key]) => key === found)?.[0] ?? DEFAULT_DISPLAY;
}

/** The row title for a display level, falling back to the ad name (`title`) when that name is missing. */
export function creativeTitle(creative: LeaderboardCreative, level: DisplayLevel): string {
  const chosen = level === "campaign" ? creative.campaign_name : level === "ad_set" ? creative.ad_set_name : creative.title;
  return chosen?.trim() || creative.title?.trim() || "Untitled creative";
}

/** from/to and role; the leaderboard has no product filter. `show` and `display` are page state and never reach the API. */
export function leaderboardQuery(params: Params) {
  const query = new URLSearchParams();
  for (const key of ["from", "to", "role"]) {
    const found = params.get(key);
    if (found) query.set(key, found);
  }
  return query;
}

/**
 * The page's own query: the API query plus the Creatives display choice. The
 * default (Ad) stays out of the URL, and Editors never keeps one.
 */
export function pageQuery(params: Params) {
  const query = leaderboardQuery(params);
  const level = displayLevel(params);
  if (shownBoard(params) === "creatives" && level !== DEFAULT_DISPLAY) query.set(DISPLAY_PARAM, level);
  return query;
}

export function leaderboardIssue(query: URLSearchParams) {
  if (query.has("from") !== query.has("to")) return "Choose both a start and an end date.";
  const check = new URLSearchParams(query);
  // No dates means the server's default period; any valid day lets the role check run.
  if (!check.has("from")) {
    check.set("from", "2000-01-01");
    check.set("to", "2000-01-01");
  }
  return filterError(check);
}

export function preset(query: URLSearchParams, today: string): Preset {
  const from = query.get("from");
  const to = query.get("to");
  if (!from && !to) return "7d";
  if (to !== today) return "custom";
  if (from === shiftDay(today, -6)) return "7d";
  return from === shiftDay(today, -29) ? "30d" : "custom";
}

const dayLabel = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
function formatDay(day: string) {
  const time = Date.parse(day + "T00:00:00Z");
  return Number.isFinite(time) ? dayLabel.format(time) : day;
}

export function periodLabel(query: URLSearchParams, today: string) {
  switch (preset(query, today)) {
    case "7d":
      return "Last 7 days";
    case "30d":
      return "Last 30 days";
    case "custom":
      return formatDay(query.get("from") ?? "") + " – " + formatDay(query.get("to") ?? "");
  }
}

/** The query a Filters submission produces. "7d" sends no dates (the server default). */
export function filterQuery(
  input: { preset: Preset; from: string; to: string; role: string; display?: DisplayLevel },
  today: string,
) {
  const query = new URLSearchParams();
  if (input.preset === "30d") {
    query.set("from", shiftDay(today, -29));
    query.set("to", today);
  } else if (input.preset === "custom") {
    query.set("from", input.from);
    query.set("to", input.to);
  }
  if (input.role) query.set("role", input.role);
  if (input.display && input.display !== DEFAULT_DISPLAY) query.set(DISPLAY_PARAM, input.display);
  return query;
}

/** Old /scoreboard bookmarks carry `view` or `product_id`, which only the financial view reads. */
export function isFinancialTab(params: Params) {
  const tab = params.get("tab");
  return tab ? tab === "financial" : Boolean(params.get("view") || params.get("product_id"));
}

export function tabHref(params: Params, financial: boolean) {
  const query = withBoard(pageQuery(params), shownBoard(params));
  if (financial) {
    // The financial view has no display choice.
    query.delete(DISPLAY_PARAM);
    query.set("tab", "financial");
  }
  return "/leaderboard" + (query.size ? "?" + query : "");
}

/** Which table is on screen. `show` stays in the URL only; the API never gets it. */
export type LeaderboardBoard = "editors" | "creatives";

export function shownBoard(params: Params): LeaderboardBoard {
  return params.get("show") === "creatives" ? "creatives" : "editors";
}

export function withBoard(query: URLSearchParams, board: LeaderboardBoard) {
  const next = new URLSearchParams(query);
  if (board === "creatives") next.set("show", board);
  else {
    next.delete("show");
    next.delete(DISPLAY_PARAM);
  }
  return next;
}

/** Manager drill-down: the dates shown on screen, so the detail page matches the row. */
export function editorHref(editorId: number, period: { date_from: string; date_to: string; role: string | null }) {
  const query = new URLSearchParams({ from: period.date_from, to: period.date_to });
  if (period.role) query.set("role", period.role);
  query.set("back", "leaderboard");
  return "/editors/" + editorId + "?" + query;
}

export function safeThumbnail(url: string | null) {
  return url && isHttpsUrl(url) ? url : null;
}

export function winRate(
  editor: Pick<LeaderboardEditor, "win_rate_pct" | "winning_creatives" | "qualified_creatives">,
) {
  const { winning_creatives: wins, qualified_creatives: qualified, win_rate_pct: rate } = editor;
  if (wins === null || qualified === null) return value(rate, "%");
  return value(qualified === 0 ? null : rate, "%") + " (" + wins + " / " + qualified + ")";
}

export function isLowData(editor: Pick<LeaderboardEditor, "low_data">) {
  return editor.low_data.hook || editor.low_data.hold || editor.low_data.qualified;
}

export type LeaderboardState = { key: string; data?: WorkspaceLeaderboard; error?: string };

export function leaderboardFailure(status: number) {
  if (status === 401 || status === 403 || status === 404) return "Access has changed. Sign in again to continue.";
  if (status === 400) return "Choose valid calendar dates (366 days or fewer).";
  return "Could not load the leaderboard. Check your connection and try again.";
}

class RequestError extends Error {}

async function fetchLeaderboard(url: string, signal: AbortSignal): Promise<WorkspaceLeaderboard> {
  const response = await fetch(url, { signal, cache: "no-store" });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.leaderboard) {
    if (isAccessLossStatus(response.status)) {
      workspaceCache.clearAll();
    }
    throw new RequestError(leaderboardFailure(response.status));
  }
  return body.leaderboard;
}

export function watchLeaderboard(workspace: number, url: string, setState: (state: LeaderboardState) => void) {
  let stopCurrent: (() => void) | undefined;
  let disposed = false;
  const scope = workspaceCache.resolveScope(workspace);

  const cached = workspaceCache.get<WorkspaceLeaderboard>(scope, url);
  if (cached) {
    setState({ key: url, data: cached.data });
  }

  function load(immediate: boolean, force = false) {
    stopCurrent?.();
    const run = (signal: AbortSignal) =>
      workspaceCache.fetch<WorkspaceLeaderboard>({
        scope,
        key: url,
        force,
        signal,
        fetcher: (fetchSignal) => fetchLeaderboard(url, fetchSignal),
      });
    const handlers = {
      onSuccess(data: WorkspaceLeaderboard) {
        if (!disposed) setState({ key: url, data });
      },
      onError(error: unknown) {
        if (!disposed) {
          setState({ key: url, error: error instanceof RequestError ? error.message : leaderboardFailure(0) });
        }
      },
    };
    stopCurrent = immediate ? startCancellable(run, handlers) : scheduleCancellable(run, handlers);
  }

  if (!cached || cached.stale) {
    load(false, false);
  }
  function refresh(event: Event) {
    if ((event as CustomEvent).detail?.workspaceId === workspace) {
      workspaceCache.invalidateWorkspace(workspace);
      load(true, true);
    }
  }
  window.addEventListener(metricsUpdatedEvent, refresh);
  return () => {
    disposed = true;
    stopCurrent?.();
    window.removeEventListener(metricsUpdatedEvent, refresh);
  };
}
