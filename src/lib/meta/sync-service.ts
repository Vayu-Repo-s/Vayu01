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
import { insightsRange, splitRange, type DateRange, type InsightsSyncMode } from "./dates";
import { getMetaEnv } from "./env";
import { SyncUserError } from "./errors";
import { describeSyncFailure } from "./failure";
import { createGraphClient, MetaApiError, type GraphClient } from "./graph";
import { INSIGHTS_FIELDS, parseInsightsRow } from "./insights";
import { planImport } from "./plan";
import { logSync, warnSync } from "./log";
import { hydrateAds, hydrationPausedUntil, type HydrationCounts, type HydrationResult } from "./hydrate";
import { computeBackoffUntil, createUsageGuard, scopedRegainMinutes, UtilizationStop, type MetaUsage } from "./rate-limit";
import { writeImportPlan } from "./store";
import { PURCHASE_ACTION_TYPES, type DailyAdRow, type PurchaseActionType } from "./types";

/**
 * One Meta sync for one connection, Insights first:
 *
 *  1. Daily ad-level Insights for the hot (today) or backfill (attribution
 *     window) range, on the `ads_insights` budget. Campaigns, ad sets, ads
 *     and metrics are saved, the run is recorded, `last_synced_at` is set and
 *     `metrics_updated` is broadcast before any metadata call.
 *  2. Optional (`includeTree`) targeted metadata hydration (see hydrate.ts)
 *     on the `ads_management` budget. It is non-fatal: a throttle or error
 *     there is recorded on its own `tree` run and never fails or rolls back
 *     step 1; the connection still ends `ok`.
 *
 * Runs with the admin client (it is started by an authorised route or a
 * trusted job). It always leaves meta_connections.status out of `syncing`.
 * The token is read from Vault here and never leaves this function.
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
  | { kind: "complete"; counts: HydrationCounts }
  | { kind: "paused"; counts: HydrationCounts; reason: string }
  | { kind: "failed"; counts: HydrationCounts; reason: string };

export type SyncOutcome =
  | { kind: "ok"; rowsUpserted: number; skippedRows: number; hydration: HydrationOutcome }
  | { kind: "throttled"; retryAt: string }
  | { kind: "failed"; error: string };

/**
 * Days per Insights request. One `/insights` call over the whole 8-day
 * backfill made Meta time out ("An unknown error occurred") after 2-3
 * minutes on large accounts; one day per call answers in seconds, and each
 * day is saved before the next is asked for.
 */
export const INSIGHTS_CHUNK_DAYS = 1;

function isPurchaseActionType(value: string): value is PurchaseActionType {
  return PURCHASE_ACTION_TYPES.some((t) => t === value);
}

async function syncInsights({
  db,
  graph,
  workspaceId,
  connectionId,
  adAccountId,
  range,
  purchaseActionType,
  guard,
  onSaved,
}: {
  db: Db;
  graph: GraphClient;
  workspaceId: number;
  connectionId: number;
  adAccountId: string;
  range: DateRange;
  purchaseActionType: PurchaseActionType;
  guard: () => void;
  /** Called after each saved chunk with its row count, so a later failure still reports them. */
  onSaved: (rowsUpserted: number) => void;
}): Promise<{ rowsUpserted: number; skippedRows: number; firstSkipReason: string | null; deliveredAdIds: string[] }> {
  let rowsUpserted = 0;
  let skippedRows = 0;
  let firstSkipReason: string | null = null;
  const delivered = new Set<string>();

  // Newest day first; each day is saved before the next is requested.
  for (const chunk of splitRange({ range, days: INSIGHTS_CHUNK_DAYS })) {
    const startedAt = Date.now();
    const syncedAt = new Date().toISOString();
    const rows: DailyAdRow[] = [];
    let chunkSkipped = 0;
    for await (const page of graph.paginate(`${adAccountId}/insights`, {
      level: "ad",
      time_increment: 1,
      time_range: JSON.stringify(chunk),
      fields: INSIGHTS_FIELDS.join(","),
      use_unified_attribution_setting: true,
      limit: 500,
    })) {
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
    logSync("insights chunk", {
      connectionId,
      since: chunk.since,
      until: chunk.until,
      rowsUpserted: chunkRows,
      skippedRows: chunkSkipped,
      elapsedMs: Date.now() - startedAt,
    });
  }

  return { rowsUpserted, skippedRows, firstSkipReason, deliveredAdIds: [...delivered] };
}

const accountInfoKeys = ["currency", "timezone_name"] as const;

async function readAccountInfo(graph: GraphClient, adAccountId: string): Promise<{ currency: string | null; timezoneName: string | null }> {
  const raw = await graph.get(adAccountId, { fields: "name,currency,timezone_name,account_status" });
  const info: Record<(typeof accountInfoKeys)[number], string | null> = { currency: null, timezone_name: null };
  if (raw !== null && typeof raw === "object") {
    for (const key of accountInfoKeys) {
      const value: unknown = Reflect.get(raw, key);
      info[key] = typeof value === "string" && value !== "" ? value : null;
    }
  }
  return { currency: info.currency, timezoneName: info.timezone_name };
}

/** Seams for tests; production passes nothing. */
export type SyncDeps = {
  db?: Db;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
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
  const { connectionId } = request;

  const { data: connection, error: connectionError } = await db
    .from("meta_connections")
    .select("id, workspace_id, ad_account_id, currency, timezone_name, access_token_secret_id")
    .eq("id", connectionId)
    .single();
  if (connectionError) return { kind: "failed", error: "Connection not found." };
  const workspaceId = connection.workspace_id;
  const startedAt = Date.now();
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
      .select("purchase_action_type, attribution_settling_days")
      .eq("workspace_id", workspaceId)
      .single();
    if (settingsError) throw new SyncUserError("Workspace settings not found.");
    if (!isPurchaseActionType(settings.purchase_action_type)) {
      throw new SyncUserError(`Unsupported purchase_action_type ${settings.purchase_action_type}.`);
    }
    const purchaseActionType = settings.purchase_action_type;

    if (connection.access_token_secret_id === null) throw new SyncUserError("No Meta access token saved for this connection.");
    const { data: token, error: tokenError } = await db.rpc("get_meta_token", { p_connection_id: connectionId });
    if (tokenError || !token) throw new SyncUserError("Could not read the Meta access token.");

    const env = getMetaEnv();
    const graph = createGraphClient({
      accessToken: token,
      version: env.META_GRAPH_VERSION,
      appSecret: env.META_APP_SECRET ?? null,
      fetchImpl: deps.fetchImpl,
      sleep: deps.sleep,
      onUsage: usageGuard.record,
    });

    // Account currency / time zone: fill in if unknown, refuse a mismatch.
    const account = await readAccountInfo(graph, connection.ad_account_id);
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

    const range = insightsRange({
      mode: request.insights,
      now: new Date(),
      timeZone,
      settlingDays: settings.attribution_settling_days,
    });
    logSync("sync started", { ...logBase, mode: request.insights, since: range.since, until: range.until });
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
      graph,
      workspaceId,
      connectionId,
      adAccountId: connection.ad_account_id,
      range,
      purchaseActionType,
      guard: insightsGuard,
      onSaved: (rows) => {
        currentRunRows += rows;
      },
    });
    totalRows = insights.rowsUpserted;
    totalSkipped = insights.skippedRows;
    logSync("insights finished", {
      ...logBase,
      rowsUpserted: insights.rowsUpserted,
      skippedRows: insights.skippedRows,
      deliveredAds: insights.deliveredAdIds.length,
      insightsUtilPct: usageGuard.utilPct("insights"),
      elapsedMs: Date.now() - insightsStartedAt,
    });
    await finishRun({
      db,
      runId: currentRun,
      status: "succeeded",
      rowsUpserted: insights.rowsUpserted,
      error: insights.skippedRows > 0 ? `${insights.skippedRows} rows skipped; first: ${insights.firstSkipReason ?? "unknown"}` : null,
      usage: usageGuard.latest(),
    });
    currentRun = null;
    currentRunRows = 0;

    // Insights are saved: show them now, before any metadata work. The
    // connection stays `syncing` (the claim) until hydration ends.
    const syncedAt = new Date().toISOString();
    await setConnection({ last_synced_at: syncedAt });
    await broadcastMetricsUpdated({ db, workspaceId, payload: { connection_id: connectionId, synced_at: syncedAt, source: "sync" } });

    let hydration: HydrationOutcome = { kind: "not_requested" };
    if (request.includeTree) {
      const until = await hydrationPausedUntil({ db, connectionId }).catch(() => null);
      if (until !== null) {
        hydration = { kind: "waiting", until: until.toISOString() };
        logSync("hydration waiting", { ...logBase, until: hydration.until });
      } else {
        currentRun = await startRun({ db, workspaceId, connectionId, kind: "tree", range: null });
        const result = await hydrateAds({
          db,
          graph,
          guard: usageGuard,
          workspaceId,
          adAccountId: connection.ad_account_id,
          deliveredAdIds: insights.deliveredAdIds,
          listActive: true,
        });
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
      totalElapsedMs: Date.now() - startedAt,
    });
    return { kind: "ok", rowsUpserted: totalRows, skippedRows: totalSkipped, hydration };
  } catch (error) {
    if (error instanceof BookkeepingError) {
      // Our own state could not be written. Try once to leave nothing `running`
      // or `syncing`, then surface the original failure to the caller.
      await markFailedBestEffort({ db, connectionId, runId: currentRun, message: error.message });
      warnSync("sync failed", { ...logBase, status: "bookkeeping_error", error: error.message, totalElapsedMs: Date.now() - startedAt });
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
      warnSync("sync throttled", { ...logBase, status: "throttled", retryAt, error: message, totalElapsedMs: Date.now() - startedAt });
      return { kind: "throttled", retryAt };
    }

    const userMessage =
      error instanceof MetaApiError && error.kind === "auth"
        ? "The Meta access token is invalid or expired. Save a new token for this connection."
        : error instanceof MetaApiError && error.kind === "permission"
          ? "The Meta token lacks permission for this ad account (needs ads_read)."
          : message;
    await setConnection({ status: "error", last_sync_error: shortError(userMessage) });
    warnSync("sync failed", { ...logBase, status: "failed", error: userMessage, totalElapsedMs: Date.now() - startedAt });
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
  message,
}: {
  db: Db;
  connectionId: number;
  runId: number | null;
  message: string;
}): Promise<void> {
  if (runId !== null) {
    await finishRun({ db, runId, status: "failed", rowsUpserted: 0, error: message, usage: null }).catch(() => undefined);
  }
  await updateConnection({ db, connectionId, fields: { status: "error", last_sync_error: shortError(message) } }).catch(
    () => undefined,
  );
}

/** Quick read-only check that the saved token can pull level=ad Insights. */
export async function testMetaConnection(connectionId: number): Promise<
  | { kind: "ok"; account: { currency: string | null; timezoneName: string | null }; sampleRows: number; usage: MetaUsage | null }
  | { kind: "failed"; error: string; reason: "no_token" | "auth" | "permission" | "throttle" | "other" }
> {
  const db = createAdminClient();
  const { data: connection, error } = await db
    .from("meta_connections")
    .select("ad_account_id, access_token_secret_id")
    .eq("id", connectionId)
    .single();
  if (error || connection.access_token_secret_id === null) {
    return { kind: "failed", reason: "no_token", error: "No Meta access token saved for this connection." };
  }
  const { data: token, error: tokenError } = await db.rpc("get_meta_token", { p_connection_id: connectionId });
  if (tokenError || !token) return { kind: "failed", reason: "no_token", error: "Could not read the Meta access token." };

  let usage: MetaUsage | null = null;
  const env = getMetaEnv();
  const graph = createGraphClient({
    accessToken: token,
    version: env.META_GRAPH_VERSION,
    appSecret: env.META_APP_SECRET ?? null,
    onUsage: (u) => {
      usage = u;
    },
  });
  try {
    const account = await readAccountInfo(graph, connection.ad_account_id);
    const page = await graph.get(`${connection.ad_account_id}/insights`, {
      level: "ad",
      date_preset: "yesterday",
      time_increment: 1,
      fields: "ad_id,date_start,spend,impressions",
      limit: 5,
    });
    const data: unknown = page !== null && typeof page === "object" ? Reflect.get(page, "data") : null;
    return { kind: "ok", account, sampleRows: Array.isArray(data) ? data.length : 0, usage };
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
