import "server-only";
import { failStep, type Db } from "./store";

/**
 * Metadata (hydration) backlog of one connection, for the connections list:
 *  - `pending_hydration_count`: its ads still missing metadata (no
 *    `creative_id` and no `meta_created_at`), reached through
 *    `campaigns.connection_id`;
 *  - `last_hydration_note`: the note of the newest finished metadata (tree)
 *    run when it was throttled or failed, else null.
 * Reads work under RLS for Owner/Admin (the caller checks the role first).
 */
export type HydrationStatus = { pending_hydration_count: number; last_hydration_note: string | null };

export async function readHydrationStatus({
  db,
  workspaceId,
  connectionId,
}: {
  db: Db;
  workspaceId: number;
  connectionId: number;
}): Promise<HydrationStatus> {
  const [pending, lastRun] = await Promise.all([
    db
      .from("ads")
      .select("id, campaigns!inner(connection_id)", { count: "exact", head: true })
      .eq("workspace_id", workspaceId)
      .eq("campaigns.connection_id", connectionId)
      .is("creative_id", null)
      .is("meta_created_at", null),
    db
      .from("sync_runs")
      .select("status, error")
      .eq("workspace_id", workspaceId)
      .eq("connection_id", connectionId)
      .eq("kind", "tree")
      .neq("status", "running")
      .order("started_at", { ascending: false })
      .limit(1),
  ]);
  if (pending.error) failStep("ads count", pending.error);
  if (lastRun.error) failStep("sync_runs read", lastRun.error);
  const last = lastRun.data[0];
  const stopped = last !== undefined && (last.status === "throttled" || last.status === "failed");
  return {
    pending_hydration_count: pending.count ?? 0,
    last_hydration_note: stopped ? last.error : null,
  };
}
