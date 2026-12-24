"use client";

import { useSearchParams } from "next/navigation";
import { isFinancialTab, leaderboardIssue, leaderboardQuery, periodLabel, roles } from "./model";

/** The leaderboard's selected period and role, shown in the shell header beside the live status. */
export function LeaderboardPeriod({ today, canManage }: { today: string; canManage: boolean }) {
  const params = useSearchParams();
  // The financial view has its own period and caption.
  if (canManage && isFinancialTab(params)) return null;
  const query = leaderboardQuery(params);
  const role = query.get("role");
  return (
    <span className="max-w-28 text-right text-xs font-medium leading-tight text-(--obsidian-dashboard-shell-text-muted) sm:max-w-none">
      {leaderboardIssue(query) ? "Choose a period" : periodLabel(query, today)}
      {role && Object.hasOwn(roles, role) && " · " + roles[role as keyof typeof roles]}
    </span>
  );
}
