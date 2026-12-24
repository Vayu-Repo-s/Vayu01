import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";

/**
 * `sync` / `csv_import`: new metrics landed for a connection.
 * `auto_link`: the ad-set classifier linked ad sets to editors (ids only).
 */
export type MetricsUpdatedPayload =
  | { connection_id: number; synced_at: string; source: "sync" | "csv_import" }
  | { source: "auto_link"; linked_at: string; ad_set_ids: number[] };

/**
 * Tell open dashboards of a workspace to refetch. Sent over the private
 * channel `workspace:<id>` (realtime.messages RLS lets members receive it).
 * The payload carries no metrics: editors are members too, and they must not
 * see financial data, so clients refetch through RLS instead.
 *
 * Best-effort: a failed broadcast is reported, never thrown.
 */
export async function broadcastMetricsUpdated({
  db,
  workspaceId,
  payload,
}: {
  db: SupabaseClient<Database>;
  workspaceId: number;
  payload: MetricsUpdatedPayload;
}): Promise<{ kind: "sent" } | { kind: "failed"; reason: string }> {
  const channel = db.channel(`workspace:${workspaceId}`, { config: { private: true } });
  try {
    const result = await channel.httpSend("metrics_updated", payload);
    return result.success ? { kind: "sent" } : { kind: "failed", reason: `${result.status}: ${result.error}` };
  } catch (error) {
    return { kind: "failed", reason: error instanceof Error ? error.message : "unknown error" };
  } finally {
    await db.removeChannel(channel);
  }
}
