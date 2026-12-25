import "server-only";
import type { NextResponse } from "next/server";
import {
  analyticsRpcError,
  scoreboardSchema,
  workspaceLeaderboardSchema,
  type Scoreboard,
  type WorkspaceLeaderboard,
} from "@/lib/analytics/payloads";
import type { LeaderboardQuery, OwnerQuery } from "@/lib/analytics/query";
import { apiError, type UserClient } from "@/lib/api/http";

/**
 * Analytics reads shared by the API routes and the server-rendered pages.
 * Pass the signed-in user's client, never the admin client: the RPCs decide
 * who may read. A failed load carries the route's error response, which stays
 * on the server; a page treats it as "no data yet". Never cache the results
 * across requests.
 */

type Failure = { kind: "error"; response: NextResponse };
type Args<Query> = { supabase: UserClient; workspaceId: number; query: Query };

/** The leaderboard for any member. It has no financial field, and the strict schema refuses an unexpected key. */
export async function loadLeaderboard({
  supabase,
  workspaceId,
  query,
}: Args<LeaderboardQuery>): Promise<{ kind: "ok"; leaderboard: WorkspaceLeaderboard } | Failure> {
  const { data, error } = await supabase.rpc("get_workspace_leaderboard", {
    p_workspace_id: workspaceId,
    p_date_from: query.from,
    p_date_to: query.to,
    ...(query.role === null ? {} : { p_role: query.role }),
  });
  if (error) {
    return { kind: "error", response: analyticsRpcError({ error, notFoundMessage: "Workspace not found.", audience: "editor" }) };
  }
  const leaderboard = workspaceLeaderboardSchema.safeParse(data);
  if (!leaderboard.success) return { kind: "error", response: apiError("server_error", "The leaderboard could not be read.") };
  return { kind: "ok", leaderboard: leaderboard.data };
}

/** The financial scoreboard, Owner/Admin only: the RPC refuses everyone else. Never pass the result to an editor's page. */
export async function loadOwnerScoreboard({
  supabase,
  workspaceId,
  query,
}: Args<OwnerQuery>): Promise<{ kind: "ok"; scoreboard: Scoreboard } | Failure> {
  const { data, error } = await supabase.rpc("get_owner_scoreboard", {
    p_workspace_id: workspaceId,
    p_date_from: query.from,
    p_date_to: query.to,
    ...(query.productId === null ? {} : { p_product_id: query.productId }),
    ...(query.role === null ? {} : { p_role: query.role }),
  });
  if (error) {
    return { kind: "error", response: analyticsRpcError({ error, notFoundMessage: "Workspace not found.", audience: "owner" }) };
  }
  const scoreboard = scoreboardSchema.safeParse(data);
  if (!scoreboard.success) return { kind: "error", response: apiError("server_error", "The scoreboard could not be read.") };
  return { kind: "ok", scoreboard: scoreboard.data };
}
