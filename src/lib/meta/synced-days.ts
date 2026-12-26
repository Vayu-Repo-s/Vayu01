import "server-only";
import { failWrite, type Db } from "./bookkeeping";
import type { DateRange } from "./dates";
import { chunk } from "./plan";
import { syncWindow, type SyncedDay } from "./sync-plan";

/**
 * The synced-day ledger (`meta_synced_days`): which days of a connection were
 * already read from Meta. A day read under another purchase action type counts
 * as missing, because its stored purchases are of that other type.
 * Owners and Admins may read it. Only the server (admin client) writes it: a
 * sync adds days, a CSV import removes the ones it is about to overwrite.
 */

type LedgerScope = { db: Db; connectionId: number; purchaseActionType: string; window: DateRange };

/** The days of `window` that were read. At most 365 rows, under the API's row limit. */
export async function readSyncedDays({ db, connectionId, purchaseActionType, window }: LedgerScope): Promise<SyncedDay[]> {
  const { data, error } = await db
    .from("meta_synced_days")
    .select("metric_date, synced_at")
    .eq("connection_id", connectionId)
    .eq("purchase_action_type", purchaseActionType)
    .gte("metric_date", window.since)
    .lte("metric_date", window.until);
  if (error) failWrite("Could not read the synced days", error);
  return data.map((row) => ({ date: row.metric_date, syncedAt: new Date(row.synced_at) }));
}

/** Records one day as read. `syncedAt` is when the read started. */
export async function recordSyncedDay({
  db,
  workspaceId,
  connectionId,
  purchaseActionType,
  date,
  syncedAt,
}: {
  db: Db;
  workspaceId: number;
  connectionId: number;
  purchaseActionType: string;
  date: string;
  syncedAt: string;
}): Promise<void> {
  const { error } = await db.from("meta_synced_days").upsert(
    {
      connection_id: connectionId,
      workspace_id: workspaceId,
      metric_date: date,
      synced_at: syncedAt,
      purchase_action_type: purchaseActionType,
    },
    { onConflict: "connection_id,metric_date" },
  );
  if (error) failWrite(`Could not record ${date} as synced`, error);
}

/** Dates per `in (...)` filter, to keep the request URL short. */
const DATES_PER_FILTER = 200;

/** Makes these days count as missing, so the next sync reads them from Meta again. */
export async function forgetSyncedDays({
  db,
  workspaceId,
  connectionId,
  dates,
}: {
  db: Db;
  workspaceId: number;
  connectionId: number;
  dates: readonly string[];
}): Promise<void> {
  for (const batch of chunk([...new Set(dates)].sort(), DATES_PER_FILTER)) {
    const { error } = await db
      .from("meta_synced_days")
      .delete()
      .eq("workspace_id", workspaceId)
      .eq("connection_id", connectionId)
      .in("metric_date", batch);
    if (error) failWrite("Could not clear the synced days", error);
  }
}

export type SyncWindowSettings = { syncDays: number; purchaseActionType: string };

/** The workspace settings that decide which days are missing. */
export async function readSyncWindowSettings({ db, workspaceId }: { db: Db; workspaceId: number }): Promise<SyncWindowSettings> {
  const { data, error } = await db
    .from("workspace_settings")
    .select("meta_sync_days, purchase_action_type")
    .eq("workspace_id", workspaceId)
    .single();
  if (error) failWrite("Could not read the sync window", error);
  return { syncDays: data.meta_sync_days, purchaseActionType: data.purchase_action_type };
}

export type SyncProgress = { pending_backfill_days: number; synced_days_count: number };

/** How much of the workspace's sync window a connection already has. */
export async function readSyncProgress({
  db,
  connectionId,
  timeZone,
  settings,
  now = new Date(),
}: {
  db: Db;
  connectionId: number;
  timeZone: string | null;
  settings: SyncWindowSettings;
  now?: Date;
}): Promise<SyncProgress> {
  const window = syncWindow({ now, timeZone, syncDays: settings.syncDays });
  const { count, error } = await db
    .from("meta_synced_days")
    .select("metric_date", { count: "exact", head: true })
    .eq("connection_id", connectionId)
    .eq("purchase_action_type", settings.purchaseActionType)
    .gte("metric_date", window.since)
    .lte("metric_date", window.until);
  if (error) failWrite("Could not count the synced days", error);
  const synced = count ?? 0;
  return { pending_backfill_days: Math.max(settings.syncDays - synced, 0), synced_days_count: synced };
}
