import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { TablesUpdate } from "@/lib/supabase/database.types";
import { captureServerException } from "@/lib/monitoring/posthog-server";
import { broadcastMetricsUpdated } from "@/lib/realtime/broadcast";
import { classifyWorkspaceAdSets, type ClassifyResult } from "@/lib/classify/ad-sets";
import {
  BookkeepingError,
  consecutiveThrottles,
  finishRun,
  shortError,
  startRun,
  updateConnection,
  type Db,
} from "./bookkeeping";
import { SyncUserError } from "./errors";
import { describeSyncFailure } from "./failure";
import { MetaApiError } from "./graph";
import { loadDeliveredAdIds } from "./delivered-ads";
import { parseInsightsRow } from "./insights";
import { planImport } from "./plan";
import { logSync, warnSync } from "./log";
import { hydrationPausedUntil, type HydrationCounts, type HydrationResult } from "./hydrate";
import { computeBackoffUntil, createUsageGuard, scopedRegainMinutes, UtilizationStop, type MetaUsage } from "./rate-limit";
import { NO_TOKEN_MESSAGE, openMetaSource, sourceErrorMessage, type MetaSource } from "./source";
import { writeImportPlan } from "./store";
import { type InsightsSyncMode, MAX_SYNC_DAYS, planSyncDays, syncWindow } from "./sync-plan";
import { readSyncedDays, recordSyncedDay } from "./synced-days";
import { PURCHASE_ACTION_TYPES, type DailyAdRow, type PurchaseActionType } from "./types";

/**
 * One Meta sync for one connection, Insights first. Where the rows come from
 * (a pasted token or a "Connect Meta" login) is decided in source.ts:
 *
 *  1. Daily ad-level Insights on the `ads_insights` budget: today (hot), or
 *     the days of the workspace's sync window that are missing or not settled
 *     yet (backfill, see sync-plan.ts; also days that left the window before
 *     they settled), newest first. Campaigns, ad sets, ads
 *     and metrics are saved, the run is recorded, `last_synced_at` is set and
 *     `metrics_updated` is broadcast before any metadata call. A long backfill
 *     stops at INSIGHTS_BUDGET_MS; the next sync reads the days that are left.
 *  2. Optional (`includeTree`) targeted metadata hydration (see hydrate.ts)
 *     on the `ads_management` budget. It is non-fatal: a throttle or error
 *     there is recorded on its own `tree` run and never fails or rolls back
 *     step 1; the connection still ends `ok`.
 *
 * Runs with the admin client (it is started by an authorised route or a
 * trusted job). It always leaves meta_connections.status out of `syncing`.
 * Credentials never leave the source.
 */

export type SyncRequest = {
  connectionId: number;
  includeTree: boolean;
  insights: InsightsSyncMode;
};

/** What happened to metadata hydration in a sync that saved Insights. */
export type HydrationOutcome =
  | { kind: "not_requested" }
  /** A recent run was paused by Meta and its wait has not passed. */
  | { kind: "waiting"; until: string }
  /** Insights took most of this run's time; the next sync hydrates. */
  | { kind: "deferred" }
  | { kind: "complete"; counts: HydrationCounts }
  | { kind: "paused"; counts: HydrationCounts; reason: string }
  | { kind: "failed"; counts: HydrationCounts; reason: string };

export type SyncOutcome =
  /** `remainingDays`: planned days this run had no time for. */
  | { kind: "ok"; rowsUpserted: number; skippedRows: number; remainingDays: number; hydration: HydrationOutcome }
  | { kind: "throttled"; retryAt: string }
  | { kind: "failed"; error: string };

/**
 * The function that runs a sync is killed after 300 s (`maxDuration` in the
 * sync route), which would leave the connection `syncing`. No new day is
 * started after this long, so the day in progress has time to finish.
 */
export const INSIGHTS_BUDGET_MS = 220_000;
/**
 * Hydration has no deadline of its own and can take over two minutes (Zernio's
 * media reads alone may use 120 s), so it doesn't start later than this.
 */
export const HYDRATION_LATEST_START_MS = 120_000;

function isPurchaseActionType(value: string): value is PurchaseActionType {
  return PURCHASE_ACTION_TYPES.some((t) => t === value);
}

/**
 * One request per day: a single `/insights` call over 8 days made Meta time
 * out ("An unknown error occurred") after 2-3 minutes on large accounts, while
 * one day answers in seconds. Each day is saved, and recorded in the
 * synced-day ledger (also without any ad), before the next is requested.
 */
async function syncInsights({
  db,
  source,
  workspaceId,
  connectionId,
  days,
  purchaseActionType,
  guard,
  now,
  outOfTime,
  onSaved,
}: {
  db: Db;
  source: MetaSource;
  workspaceId: number;
  connectionId: number;
  /** Newest first. */
  days: readonly string[];
  purchaseActionType: PurchaseActionType;
  guard: () => void;
  now: () => Date;
  /** Checked before every day but the first, so each run makes progress. */
  outOfTime: () => boolean;
  /** Called after each saved chunk with its row count, so a later failure still reports them. */
  onSaved: (rowsUpserted: number) => void;
}): Promise<{
  rowsUpserted: number;
  skippedRows: number;
  firstSkipReason: string | null;
  deliveredAdIds: string[];
  /** The first `daysRead` of `days` were read. */
  daysRead: number;
}> {
  let rowsUpserted = 0;
  let skippedRows = 0;
  let firstSkipReason: string | null = null;
  const delivered = new Set<string>();

  let daysRead = 0;
  for (const day of days) {
    if (daysRead > 0 && outOfTime()) break;
    const startedAt = Date.now();
    const syncedAt = now().toISOString();
    const rows: DailyAdRow[] = [];
    let chunkSkipped = 0;
    for await (const page of source.insightsPages({ since: day, until: day })) {
      for (const raw of page) {
        const parsed = parseInsightsRow({ raw, purchaseActionType });
        if (parsed.kind === "ok") {
          rows.push(parsed.row);
        } else {
          chunkSkipped += 1;
          firstSkipReason ??= parsed.message;
        }
      }
      guard();
    }
    skippedRows += chunkSkipped;

    let chunkRows = 0;
    if (rows.length > 0) {
      const plan = planImport(rows);
      if (plan.kind === "conflict") throw new SyncUserError(`Insights data conflict: ${plan.errors.join(" ")}`);
      chunkRows = await writeImportPlan({ db, workspaceId, connectionId, plan, syncedAt });
      for (const ad of plan.ads) delivered.add(ad.metaAdId);
      rowsUpserted += chunkRows;
      onSaved(chunkRows);
    }
    await recordSyncedDay({ db, workspaceId, connectionId, purchaseActionType, date: day, syncedAt });
    daysRead += 1;
    logSync("insights chunk", {
      connectionId,
      day,
      rowsUpserted: chunkRows,
      skippedRows: chunkSkipped,
      elapsedMs: Date.now() - startedAt,
    });
  }

  return { rowsUpserted, skippedRows, firstSkipReason, deliveredAdIds: [...delivered], daysRead };
}

/**
 * The ads to hydrate: delivered in this run or on any stored day of the sync
 * window. If the stored days can't be read, this run's ads are still hydrated;
 * the Insights are saved, so the sync must not fail here.
 */
async function hydrationCandidates({
  db,
  workspaceId,
  connectionId,
  since,
  deliveredNow,
}: {
  db: Db;
  workspaceId: number;
  connectionId: number;
  since: string;
  deliveredNow: readonly string[];
}): Promise<string[]> {
  try {
    const stored = await loadDeliveredAdIds({ db, workspaceId, connectionId, since });
    return [...new Set([...deliveredNow, ...stored])];
  } catch (error) {
    warnSync("stored delivered ads unreadable", { connectionId, workspaceId });
    await captureServerException(error, { code: "sync_hydration_failed" });
    return [...deliveredNow];
  }
}

/** Seams for tests; production passes nothing. */
export type SyncDeps = {
  db?: Db;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  classifyAdSets?: (args: { workspaceId: number; db: Db }) => Promise<ClassifyResult>;
};

/**
 * Best-effort TypeSafe ad-set classification after a successful sync. It
 * never changes the sync outcome: a skip, failure or throw is only logged.
 */
async function classifyAfterSync({
  db,
  workspaceId,
  connectionId,
  classify,
}: {
  db: Db;
  workspaceId: number;
  connectionId: number;
  classify: NonNullable<SyncDeps["classifyAdSets"]>;
}): Promise<void> {
  try {
    const result = await classify({ workspaceId, db });
    switch (result.kind) {
      case "ok":
        logSync("classification finished", { connectionId, workspaceId, autoLinked: result.counts.auto_linked, review: result.counts.review, remaining: result.counts.remaining });
        return;
      case "skipped":
        return;
      case "failed":
        warnSync("classification failed", { connectionId, workspaceId, error: result.message });
        return;
      default: {
        const unreachable: never = result;
        return unreachable;
      }
    }
  } catch (error) {
    warnSync("classification failed", { connectionId, workspaceId, error: error instanceof Error ? error.message : "unknown error" });
    await captureServerException(error, { code: "sync_classification_failed" });
  }
}

export async function runMetaSync(request: SyncRequest, deps: SyncDeps = {}): Promise<SyncOutcome> {
  const db = deps.db ?? createAdminClient();
  const now = deps.now ?? (() => new Date());
  const startedAt = now().getTime();
  const elapsedMs = () => now().getTime() - startedAt;
  const { connectionId } = request;

  const { data: connection, error: connectionError } = await db
    .from("meta_connections")
    .select("id, workspace_id, ad_account_id, currency, timezone_name, provider")
    .eq("id", connectionId)
    .single();
  if (connectionError) return { kind: "failed", error: "Connection not found." };
  const workspaceId = connection.workspace_id;
  const logBase = { connectionId, workspaceId, adAccountId: connection.ad_account_id };

  const setConnection = (fields: TablesUpdate<"meta_connections">) => updateConnection({ db, connectionId, fields });

  const usageGuard = createUsageGuard();
  // Insights only stop for a hot `ads_insights` bucket (or an untyped one).
  const insightsGuard = () => usageGuard.check("insights");
  let currentRun: number | null = null;
  // Rows the current run has saved so far (Insights chunks are saved one by one).
  let currentRunRows = 0;
  let totalRows = 0;
  let totalSkipped = 0;

  try {
    const { data: settings, error: settingsError } = await db
      .from("workspace_settings")
      .select("purchase_action_type, attribution_settling_days, meta_sync_days")
      .eq("workspace_id", workspaceId)
      .single();
    if (settingsError) throw new SyncUserError("Workspace settings not found.");
    if (!isPurchaseActionType(settings.purchase_action_type)) {
      throw new SyncUserError(`Unsupported purchase_action_type ${settings.purchase_action_type}.`);
    }
    const purchaseActionType = settings.purchase_action_type;

    const opened = await openMetaSource({ db, connection, guard: usageGuard, fetchImpl: deps.fetchImpl, sleep: deps.sleep });
    if (opened.kind === "unavailable") throw new SyncUserError(opened.message);
    const { source } = opened;

    // Account currency / time zone: fill in if unknown, refuse a mismatch.
    const account = await source.readAccount();
    if (connection.provider === "zernio" && connection.currency !== null && account.currency === null) {
      throw new SyncUserError(`Meta didn't say which currency this ad account uses, and its history is in ${connection.currency}. Try again later.`);
    }
    if (connection.currency !== null && account.currency !== null && connection.currency !== account.currency) {
      throw new SyncUserError(`Ad account currency is ${account.currency} but this connection uses ${connection.currency}.`);
    }
    const timeZone = connection.timezone_name ?? account.timezoneName;
    if (
      (connection.currency === null && account.currency !== null) ||
      (connection.timezone_name === null && account.timezoneName !== null)
    ) {
      await setConnection({
        currency: connection.currency ?? account.currency,
        timezone_name: timeZone,
      });
    }
    insightsGuard();

    const planTime = now();
    const syncDays = settings.meta_sync_days;
    const window = syncWindow({ now: planTime, timeZone, syncDays });
    const days = planSyncDays({
      mode: request.insights,
      now: planTime,
      timeZone,
      syncDays,
      settlingDays: settings.attribution_settling_days,
      // Further back than the window: days that left it may still have to settle.
      synced: await readSyncedDays({
        db,
        connectionId,
        purchaseActionType,
        window: syncWindow({ now: planTime, timeZone, syncDays: MAX_SYNC_DAYS }),
      }),
    });
    // The span of the planned days. Days in between that are already settled
    // are not read; the ledger says exactly which ones were.
    const range = { since: days[days.length - 1], until: days[0] };
    logSync("sync started", { ...logBase, mode: request.insights, since: range.since, until: range.until, days: days.length });
    const insightsStartedAt = Date.now();
    currentRun = await startRun({
      db,
      workspaceId,
      connectionId,
      kind: request.insights === "hot" ? "insights_hot" : "insights_backfill",
      range,
    });
    const insights = await syncInsights({
      db,
      source,
      workspaceId,
      connectionId,
      days,
      purchaseActionType,
      guard: insightsGuard,
      now,
      outOfTime: () => elapsedMs() >= INSIGHTS_BUDGET_MS,
      onSaved: (rows) => {
        currentRunRows += rows;
      },
    });
    totalRows = insights.rowsUpserted;
    totalSkipped = insights.skippedRows;
    const remainingDays = days.length - insights.daysRead;
    logSync("insights finished", {
      ...logBase,
      rowsUpserted: insights.rowsUpserted,
      skippedRows: insights.skippedRows,
      deliveredAds: insights.deliveredAdIds.length,
      daysRead: insights.daysRead,
      remainingDays,
      insightsUtilPct: usageGuard.utilPct("insights"),
      elapsedMs: Date.now() - insightsStartedAt,
    });
    await finishRun({
      db,
      runId: currentRun,
      status: "succeeded",
      rowsUpserted: insights.rowsUpserted,
      error: insightsNote({ skippedRows: insights.skippedRows, firstSkipReason: insights.firstSkipReason, remainingDays }),
      usage: usageGuard.latest(),
      dateFrom: days[insights.daysRead - 1],
    });
    currentRun = null;
    currentRunRows = 0;

    // Insights are saved: show them now, before any metadata work. The
    // connection stays `syncing` (the claim) until hydration ends.
    const syncedAt = now().toISOString();
    await setConnection({ last_synced_at: syncedAt });
    await broadcastMetricsUpdated({ db, workspaceId, payload: { connection_id: connectionId, synced_at: syncedAt, source: "sync" } });

    let hydration: HydrationOutcome = { kind: "not_requested" };
    if (request.includeTree) {
      const until = await hydrationPausedUntil({ db, connectionId }).catch(() => null);
      if (until !== null) {
        hydration = { kind: "waiting", until: until.toISOString() };
        logSync("hydration waiting", { ...logBase, until: hydration.until });
      } else if (elapsedMs() >= HYDRATION_LATEST_START_MS) {
        hydration = { kind: "deferred" };
        logSync("hydration deferred", logBase);
      } else {
        const deliveredAdIds = await hydrationCandidates({
          db,
          workspaceId,
          connectionId,
          since: window.since,
          deliveredNow: insights.deliveredAdIds,
        });
        currentRun = await startRun({ db, workspaceId, connectionId, kind: "tree", range: null });
        const result = await source.hydrate({ deliveredAdIds });
        await finishRun({
          db,
          runId: currentRun,
          status: hydrationRunStatus(result),
          rowsUpserted: result.counts.hydrated + result.counts.videoLengths,
          error: hydrationNote(result),
          usage: usageGuard.latest(),
        });
        currentRun = null;
        hydration = result;
      }
    }

    await setConnection({
      status: "ok",
      last_sync_error: null,
      next_sync_allowed_at: null,
    });
    await classifyAfterSync({
      db,
      workspaceId,
      connectionId,
      classify: deps.classifyAdSets ?? ((args) => classifyWorkspaceAdSets(args)),
    });
    logSync("sync completed", {
      ...logBase,
      status: "ok",
      rowsUpserted: totalRows,
      hydration: hydration.kind,
      totalElapsedMs: elapsedMs(),
    });
    return { kind: "ok", rowsUpserted: totalRows, skippedRows: totalSkipped, remainingDays, hydration };
  } catch (error) {
    if (error instanceof BookkeepingError) {
      // Our own state could not be written. Try once to leave nothing `running`
      // or `syncing`, then surface the original failure to the caller.
      await markFailedBestEffort({ db, connectionId, runId: currentRun, rowsUpserted: currentRunRows, message: error.message });
      warnSync("sync failed", { ...logBase, status: "bookkeeping_error", error: error.message, totalElapsedMs: elapsedMs() });
      throw error;
    }

    // Failure bookkeeping is checked too: if it cannot be written, it throws.
    const isThrottle = error instanceof UtilizationStop || (error instanceof MetaApiError && error.kind === "throttle");
    const { message, unexpected } = describeSyncFailure(error);
    if (unexpected) await captureServerException(error, { code: "sync_failed" });
    const usage = error instanceof MetaApiError && error.usage ? error.usage : usageGuard.latest();

    if (currentRun !== null) {
      await finishRun({
        db,
        runId: currentRun,
        status: isThrottle ? "throttled" : "failed",
        rowsUpserted: currentRunRows,
        error: message,
        usage,
      });
    }
    // The days saved before the stop are complete: show them.
    if (currentRunRows > 0) {
      await broadcastMetricsUpdated({ db, workspaceId, payload: { connection_id: connectionId, synced_at: now().toISOString(), source: "sync" } });
    }

    if (isThrottle) {
      // Only Insights (and the account read before them) can throttle a run
      // now: hydration throttles are handled above. Wait as long as Meta
      // asked for on the `ads_insights` budget.
      const retryAt = computeBackoffUntil({
        now: new Date(),
        consecutiveThrottles: await consecutiveThrottles(db, connectionId, ["insights_hot", "insights_backfill"]),
        regainAccessMinutes: usage === null ? 0 : scopedRegainMinutes(usage.buckets, "insights"),
      }).toISOString();
      await setConnection({ status: "delayed", next_sync_allowed_at: retryAt, last_sync_error: shortError(message) });
      warnSync("sync throttled", { ...logBase, status: "throttled", retryAt, error: message, totalElapsedMs: elapsedMs() });
      return { kind: "throttled", retryAt };
    }

    const userMessage = sourceErrorMessage({ provider: connection.provider, error }) ?? message;
    await setConnection({ status: "error", last_sync_error: shortError(userMessage) });
    warnSync("sync failed", { ...logBase, status: "failed", error: userMessage, totalElapsedMs: elapsedMs() });
    return { kind: "failed", error: userMessage };
  }
}

function hydrationRunStatus(result: HydrationResult): "succeeded" | "throttled" | "failed" {
  switch (result.kind) {
    case "complete":
      return "succeeded";
    case "paused":
      return "throttled";
    case "failed":
      return "failed";
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}

/** The Insights run's note: rows that could not be read, and days left for the next sync. */
function insightsNote({
  skippedRows,
  firstSkipReason,
  remainingDays,
}: {
  skippedRows: number;
  firstSkipReason: string | null;
  remainingDays: number;
}): string | null {
  const parts: string[] = [];
  if (remainingDays > 0) parts.push(`Stopped at the time limit: ${remainingDays} days left for the next sync.`);
  if (skippedRows > 0) parts.push(`${skippedRows} rows skipped; first: ${firstSkipReason ?? "unknown"}`);
  return parts.length === 0 ? null : parts.join(" ");
}

/** The tree run's note: what is left for the next sync, and why it stopped. */
function hydrationNote(result: HydrationResult): string | null {
  const { remaining, skipped } = result.counts;
  const parts: string[] = [];
  if (result.kind !== "complete") parts.push(`Stopped: ${result.reason}`);
  if (remaining > 0) parts.push(`${remaining} ads left for the next sync.`);
  if (skipped > 0) parts.push(`${skipped} ads could not be read.`);
  return parts.length === 0 ? null : parts.join(" ");
}

async function markFailedBestEffort({
  db,
  connectionId,
  runId,
  rowsUpserted,
  message,
}: {
  db: Db;
  connectionId: number;
  runId: number | null;
  rowsUpserted: number;
  message: string;
}): Promise<void> {
  if (runId !== null) {
    await finishRun({ db, runId, status: "failed", rowsUpserted, error: message, usage: null }).catch(() => undefined);
  }
  await updateConnection({ db, connectionId, fields: { status: "error", last_sync_error: shortError(message) } }).catch(
    () => undefined,
  );
}

/** Quick read-only check that the connection can pull level=ad Insights. */
export async function testMetaConnection(connectionId: number): Promise<
  | { kind: "ok"; account: { currency: string | null; timezoneName: string | null }; sampleRows: number; usage: MetaUsage | null }
  | { kind: "failed"; error: string; reason: "no_token" | "auth" | "permission" | "throttle" | "other" }
> {
  const db = createAdminClient();
  const { data: connection, error } = await db
    .from("meta_connections")
    .select("id, workspace_id, ad_account_id, provider")
    .eq("id", connectionId)
    .single();
  if (error) return { kind: "failed", reason: "no_token", error: NO_TOKEN_MESSAGE };
  const guard = createUsageGuard();
  try {
    const opened = await openMetaSource({ db, connection, guard });
    if (opened.kind === "unavailable") return { kind: "failed", reason: "no_token", error: opened.message };
    const account = await opened.source.readAccount();
    const sampleRows = await opened.source.sampleInsights();
    return { kind: "ok", account, sampleRows, usage: guard.latest() };
  } catch (caught) {
    if (caught instanceof MetaApiError) {
      const reason = caught.kind === "not_found" ? "other" : caught.kind;
      return { kind: "failed", reason, error: caught.message };
    }
    const { message, unexpected } = describeSyncFailure(caught);
    if (unexpected) await captureServerException(caught, { code: "sync_failed" });
    return { kind: "failed", reason: "other", error: message };
  }
}
