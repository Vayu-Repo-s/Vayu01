import { io } from "next/cache";
import { loadLeaderboard, loadOwnerScoreboard } from "@/lib/analytics/load";
import { defaultLeaderboardQuery, defaultOwnerQuery } from "@/lib/analytics/query";
import { Dashboard } from "../_analytics/dashboard";
import { currentWorkspace } from "../membership";
import { Leaderboard } from "./view";

export async function LeaderboardGate() {
  await io();
  const { supabase, id, role } = await currentWorkspace();
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const canManage = role === "owner" || role === "admin";

  // Start initial reads without awaiting so the page streams immediately.
  const leaderboardPromise = loadLeaderboard({
    supabase,
    workspaceId: id,
    query: defaultLeaderboardQuery(now),
  })
    .then((res) => (res.kind === "ok" ? res.leaderboard : null))
    .catch(() => null);

  // Owner/Admin only: never start or pass financial scoreboard data for Editors.
  const ownerQuery = canManage ? defaultOwnerQuery(now) : null;
  const scoreboardPromise = ownerQuery
    ? loadOwnerScoreboard({
        supabase,
        workspaceId: id,
        query: ownerQuery,
      })
        .then((res) => (res.kind === "ok" ? res.scoreboard : null))
        .catch(() => null)
    : null;
  const initialScoreboardUrl = ownerQuery
    ? `/api/workspaces/${id}/scoreboard?from=${ownerQuery.from}&to=${ownerQuery.to}`
    : undefined;

  return (
    <Leaderboard
      key={id}
      workspace={id}
      today={today}
      initialLeaderboardPromise={leaderboardPromise}
      financial={
        canManage ? (
          <Dashboard
            workspace={id}
            today={today}
            initialScoreboardPromise={scoreboardPromise}
            initialScoreboardUrl={initialScoreboardUrl}
          />
        ) : null
      }
    />
  );
}
