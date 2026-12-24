import { io } from "next/cache";
import { Dashboard } from "../_analytics/dashboard";
import { currentWorkspace } from "../membership";
import { Leaderboard } from "./view";

export async function LeaderboardGate() {
  await io();
  const { id, role } = await currentWorkspace();
  const today = new Date().toISOString().slice(0, 10);
  const canManage = role === "owner" || role === "admin";
  return (
    <Leaderboard
      key={id}
      workspace={id}
      today={today}
      financial={canManage ? <Dashboard workspace={id} today={today} /> : null}
    />
  );
}
