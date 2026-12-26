import "server-only";
import { failStep, type Db } from "./store";

/** Rows per page: the API returns at most 1,000. */
const PAGE_ROWS = 1000;

/**
 * The Meta ids of a connection's ads with stored daily metrics since `since`,
 * one row per ad. A sync skips days it already has, so an ad whose metadata an
 * earlier run didn't reach may never be delivered again: these ads keep it a
 * candidate for hydration.
 */
export async function loadDeliveredAdIds({
  db,
  workspaceId,
  connectionId,
  since,
}: {
  db: Db;
  workspaceId: number;
  connectionId: number;
  since: string;
}): Promise<string[]> {
  const metaAdIds: string[] = [];
  for (let from = 0; ; from += PAGE_ROWS) {
    const { data, error } = await db
      .from("ads")
      .select("meta_ad_id, campaigns!inner(), ad_daily_metrics!inner()")
      .eq("workspace_id", workspaceId)
      .eq("campaigns.connection_id", connectionId)
      .gte("ad_daily_metrics.date", since)
      .order("id")
      .range(from, from + PAGE_ROWS - 1);
    if (error) failStep("delivered ads read", error);
    for (const row of data) metaAdIds.push(row.meta_ad_id);
    if (data.length < PAGE_ROWS) return metaAdIds;
  }
}
