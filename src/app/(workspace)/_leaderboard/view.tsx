"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { FilterPopover } from "@/components/filter-popover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { StreamedCacheSeeder } from "../_cache/stream-seeder";
import { workspaceCache } from "../_cache/swr-cache";
import { NativeSelect } from "../_manage/native-select";
import { Board } from "./board";
import {
  filterQuery,
  isFinancialTab,
  leaderboardIssue,
  leaderboardQuery,
  DEFAULT_DISPLAY,
  displayLevel,
  displayLevels,
  pageQuery,
  preset,
  roles,
  shiftDay,
  shownBoard,
  tabHref,
  watchLeaderboard,
  withBoard,
  type LeaderboardBoard,
  type LeaderboardState,
  type DisplayLevel,
  type WorkspaceLeaderboard,
  type Preset,
} from "./model";

const presets: readonly [Preset, string][] = [
  ["7d", "Last 7 days"],
  ["30d", "Last 30 days"],
  ["custom", "Custom date range"],
];

export function FilterForm({
  query,
  today,
  board = "editors",
  apply,
}: {
  query: URLSearchParams;
  today: string;
  /** The display-name choice exists on Creatives only. */
  board?: LeaderboardBoard;
  apply: (next: URLSearchParams) => void;
}) {
  const [range, setRange] = useState(preset(query, today));
  const [display, setDisplay] = useState<DisplayLevel>(displayLevel(query));
  return (
    <form
      className="flex flex-col gap-4 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        apply(
          filterQuery(
            {
              preset: range,
              from: String(data.get("from") ?? ""),
              to: String(data.get("to") ?? ""),
              role: String(data.get("role") ?? ""),
              ...(board === "creatives" ? { display } : {}),
            },
            today,
          ),
        );
      }}
    >
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-xs font-semibold text-muted-foreground">Period</legend>
        {presets.map(([key, label]) => (
          <label key={key} className="flex cursor-pointer items-center gap-2">
            <input
              type="radio"
              name="range"
              className="accent-primary"
              checked={range === key}
              onChange={() => setRange(key)}
            />
            {label}
          </label>
        ))}
      </fieldset>
      {range === "custom" && (
        <div className="grid grid-cols-2 gap-2">
          {(["from", "to"] as const).map((key) => (
            <label key={key} className="flex min-w-0 flex-col gap-1 text-xs font-medium">
              {key === "from" ? "From" : "To"}
              <Input
                className="min-w-0"
                type="date"
                required
                name={key}
                defaultValue={query.get(key) ?? (key === "from" ? shiftDay(today, -6) : today)}
              />
            </label>
          ))}
        </div>
      )}
      <label className="flex flex-col gap-1 text-xs font-medium">
        Role
        <NativeSelect
          name="role"
          wrapperClassName="w-full"
          className="h-9 w-full rounded-lg border bg-background px-2 text-sm"
          defaultValue={query.get("role") ?? ""}
        >
          <option value="">All roles</option>
          {Object.entries(roles).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </NativeSelect>
      </label>
      {board === "creatives" && (
        <label className="flex flex-col gap-1 text-xs font-medium">
          Display name
          <NativeSelect
            name="display"
            wrapperClassName="w-full"
            className="h-9 w-full rounded-lg border bg-background px-2 text-sm"
            value={display}
            onChange={(event) => {
              const next = displayLevels.find(([key]) => key === event.target.value);
              if (next) setDisplay(next[0]);
            }}
          >
            {displayLevels.map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </label>
      )}
      <Button type="submit">Apply filters</Button>
    </form>
  );
}

function Title() {
  return (
    <h1 className="text-center text-3xl font-bold tracking-tight sm:text-4xl">
      <span aria-hidden>🏆 </span>Leaderboard
    </h1>
  );
}

const boards: readonly [LeaderboardBoard, string][] = [
  ["editors", "Editors"],
  ["creatives", "Creatives"],
];

function Filters({ query, today, board }: { query: URLSearchParams; today: string; board: LeaderboardBoard }) {
  const path = usePathname();
  return (
    <FilterPopover
      label="Leaderboard filters"
      active={
        Number(preset(query, today) !== "7d") +
        Number(query.has("role")) +
        Number(board === "creatives" && displayLevel(query) !== DEFAULT_DISPLAY)
      }
    >
      {(close) => (
        <FilterForm
          key={query.toString()}
          query={query}
          today={today}
          board={board}
          apply={(chosen) => {
            const next = withBoard(chosen, board);
            window.history.pushState(null, "", path + (next.size ? "?" + next : ""));
            close();
          }}
        />
      )}
    </FilterPopover>
  );
}

function Editors({
  workspace,
  today,
  canDrill,
  nav,
  initialLeaderboardPromise,
}: {
  workspace: number;
  today: string;
  canDrill: boolean;
  nav: ReactNode;
  initialLeaderboardPromise?: Promise<WorkspaceLeaderboard | null> | null;
}) {
  const params = useSearchParams();
  const query = leaderboardQuery(params);
  // The page's own state (API query plus the Creatives display name) for links and the filter.
  const page = pageQuery(params);
  const board = shownBoard(params);
  const display = displayLevel(params);
  const issue = leaderboardIssue(query);
  const defaultUrl = "/api/workspaces/" + workspace + "/leaderboard";
  const url = issue ? null : defaultUrl + (query.size ? "?" + query : "");
  const [state, setState] = useState<LeaderboardState>();
  const [attempt, setAttempt] = useState(0);

  const handleStreamedLeaderboard = (leaderboard: WorkspaceLeaderboard) => {
    const scope = workspaceCache.resolveScope(workspace);
    workspaceCache.seedIfAbsent(scope, defaultUrl, leaderboard);
    if (url === defaultUrl) {
      setState((prev) =>
        prev?.key === defaultUrl && prev.data ? prev : { key: defaultUrl, data: leaderboard },
      );
    }
  };

  useEffect(() => {
    if (!url) return;
    return watchLeaderboard(workspace, url, setState);
  }, [workspace, url, attempt]);

  const current = state?.key === url ? state : undefined;

  return (
    <>
      <StreamedCacheSeeder promise={initialLeaderboardPromise} onData={handleStreamedLeaderboard} />
      <Title />
      {nav}
      <div className="grid justify-items-center gap-3 sm:grid-cols-[1fr_auto_1fr] sm:items-center">
        <nav aria-label="Ranking" className="flex rounded-lg bg-muted p-1 sm:col-start-2">
          {boards.map(([key, label]) => {
            const next = withBoard(page, key);
            return (
              <Link
                key={key}
                href={"/leaderboard" + (next.size ? "?" + next : "")}
                scroll={false}
                aria-current={board === key ? "true" : undefined}
                className={cn(
                  "rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  board === key ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {label}
              </Link>
            );
          })}
        </nav>
        <div className="justify-self-end">
          <Filters query={page} today={today} board={board} />
        </div>
      </div>
      {!canDrill && (
        <p className="text-center text-xs text-muted-foreground">
          {board === "creatives"
            ? "Scores and rankings are based on creative metrics (Hook, Hold, and CTR)."
            : "Creative scores are based on Hook, Hold, CTR, and Win Rate. Overall rankings also include delivery and approved videos."}
        </p>
      )}
      {issue ? (
        <p role="alert" className="text-sm text-destructive">
          {issue}
        </p>
      ) : current?.error ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
          <span className="text-destructive">{current.error}</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setState(undefined);
              setAttempt((n) => n + 1);
            }}
          >
            Retry
          </Button>
        </div>
      ) : !current?.data ? (
        <p role="status" className="text-center text-sm text-muted-foreground">
          Loading leaderboard…
        </p>
      ) : (
        <Board
          data={current.data}
          workspace={workspace}
          canDrill={canDrill}
          show={board}
          display={display}
        />
      )}
    </>
  );
}

/**
 * `financial` is the protected Owner/Admin dashboard, created by the server
 * gate only for managers. When it is null there is no tab, no manager request
 * and no drill-down.
 */
export function Leaderboard({
  workspace,
  today,
  financial,
  initialLeaderboardPromise,
}: {
  workspace: number;
  today: string;
  financial: ReactNode;
  initialLeaderboardPromise?: Promise<WorkspaceLeaderboard | null> | null;
}) {
  const params = useSearchParams();
  const canManage = Boolean(financial);
  const showFinancial = canManage && isFinancialTab(params);
  const nav = canManage && (
    <nav aria-label="Leaderboard view" className="flex flex-wrap justify-center gap-4 border-b border-border">
      {[
        [false, "Leaderboard"] as const,
        [true, "Financials"] as const,
      ].map(([target, label]) => (
        <Link
          key={label}
          href={tabHref(params, target)}
          scroll={false}
          aria-current={showFinancial === target ? "page" : undefined}
          className={cn(
            "-mb-px border-b-2 px-1 pb-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
            showFinancial === target
              ? "border-primary text-foreground"
              : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
  return (
    <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-5">
      {showFinancial ? (
        <>
          <Title />
          {nav}
          {financial}
        </>
      ) : (
        <Editors
          workspace={workspace}
          today={today}
          canDrill={canManage}
          nav={nav}
          initialLeaderboardPromise={initialLeaderboardPromise}
        />
      )}
    </div>
  );
}
