/**
 * Sync bookkeeping: sync_runs rows and meta_connections sync state.
 *
 * Every write checks Supabase's `error` and that exactly the expected row
 * changed, and throws BookkeepingError otherwise, so a sync can never report
 * success while its run is still `running` or its connection still `syncing`.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { toJson } from "@/lib/json";
import type { Database, TablesInsert, TablesUpdate } from "@/lib/supabase/database.types";
import type { DateRange } from "./dates";
import { logDatabaseError, type DatabaseError } from "./errors";
import type { MetaUsage } from "./rate-limit";
import { STALE_SYNC_MS } from "./sync-guards";

export type Db = SupabaseClient<Database>;
type RunKind = TablesInsert<"sync_runs">["kind"];

export class BookkeepingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BookkeepingError";
  }
}

/** Logs the database error and throws the fixed message. */
export function failWrite(message: string, error: DatabaseError): never {
  logDatabaseError({ step: message, error });
  throw new BookkeepingError(`${message}.`);
}

const MAX_ERROR_LENGTH = 500;

export function shortError(message: string): string {
  return message.length > MAX_ERROR_LENGTH ? `${message.slice(0, MAX_ERROR_LENGTH)}…` : message;
}

export const ABANDONED_RUN_ERROR = "Timed out: the sync stopped without finishing (server restart or time limit).";

export async function startRun({
  db,
  workspaceId,
  connectionId,
  kind,
  range,
}: {
  db: Db;
  workspaceId: number;
  connectionId: number;
  kind: RunKind;
  range: DateRange | null;
}): Promise<number> {
  const { data, error } = await db
    .from("sync_runs")
    .insert({
      workspace_id: workspaceId,
      connection_id: connectionId,
      kind,
      status: "running",
      date_from: range?.since ?? null,
      date_to: range?.until ?? null,
    })
    .select("id")
    .single();
  if (error) failWrite("Could not start sync run", error);
  return data.id;
}

export async function finishRun({
  db,
  runId,
  status,
  rowsUpserted,
  error,
  usage,
  dateFrom,
  now = new Date(),
}: {
  db: Db;
  runId: number;
  status: "succeeded" | "failed" | "throttled";
  rowsUpserted: number;
  error: string | null;
  usage: MetaUsage | null;
  /** The oldest day read, when the run stopped before the range it started with. */
  dateFrom?: string;
  now?: Date;
}): Promise<void> {
  const { data, error: dbError } = await db
    .from("sync_runs")
    .update({
      status,
      rows_upserted: rowsUpserted,
      error: error === null ? null : shortError(error),
      usage_headers: toJson(usage),
      finished_at: now.toISOString(),
      ...(dateFrom === undefined ? {} : { date_from: dateFrom }),
    })
    .eq("id", runId)
    .select("id");
  if (dbError) failWrite(`Could not finish sync run ${runId}`, dbError);
  if (data.length !== 1) throw new BookkeepingError(`Sync run ${runId} was not found to finish.`);
}

export async function updateConnection({
  db,
  connectionId,
  fields,
}: {
  db: Db;
  connectionId: number;
  fields: TablesUpdate<"meta_connections">;
}): Promise<void> {
  const { data, error } = await db.from("meta_connections").update(fields).eq("id", connectionId).select("id");
  if (error) failWrite(`Could not update connection ${connectionId}`, error);
  if (data.length !== 1) throw new BookkeepingError(`Connection ${connectionId} was not found to update.`);
}

/**
 * Throttled runs in a row (newest first), including the current one. Only
 * runs of `kinds` count when given: a paused metadata (tree) run spends the
 * `ads_management` budget and must not lengthen an Insights backoff.
 */
export async function consecutiveThrottles(db: Db, connectionId: number, kinds?: readonly RunKind[]): Promise<number> {
  let query = db.from("sync_runs").select("status").eq("connection_id", connectionId).neq("status", "running");
  if (kinds !== undefined) query = query.in("kind", [...kinds]);
  const { data, error } = await query.order("started_at", { ascending: false }).limit(10);
  if (error) failWrite("Could not read recent sync runs", error);
  let count = 0;
  for (const run of data) {
    if (run.status !== "throttled") break;
    count += 1;
  }
  return Math.max(count, 1);
}

/**
 * Resolve syncs that were abandoned (after() timed out, the server restarted):
 * runs still `running` past the lease window become `failed`, and a
 * connection still `syncing` past it becomes `error`. Bounded by the lease,
 * so a sync that is genuinely in progress is never touched.
 */
export async function reconcileStaleSyncs({
  db,
  connectionId,
  now = new Date(),
}: {
  db: Db;
  connectionId: number;
  now?: Date;
}): Promise<{ runsFailed: number; connectionReset: boolean }> {
  const cutoff = new Date(now.getTime() - STALE_SYNC_MS).toISOString();

  const { data: runs, error: runsError } = await db
    .from("sync_runs")
    .update({ status: "failed", error: ABANDONED_RUN_ERROR, finished_at: now.toISOString() })
    .eq("connection_id", connectionId)
    .eq("status", "running")
    .lt("started_at", cutoff)
    .select("id");
  if (runsError) failWrite("Could not reconcile stale sync runs", runsError);

  const { data: connections, error: connectionError } = await db
    .from("meta_connections")
    .update({ status: "error", last_sync_error: ABANDONED_RUN_ERROR })
    .eq("id", connectionId)
    .eq("status", "syncing")
    .lt("updated_at", cutoff)
    .select("id");
  if (connectionError) failWrite("Could not reconcile a stale connection", connectionError);

  return { runsFailed: runs.length, connectionReset: connections.length > 0 };
}
