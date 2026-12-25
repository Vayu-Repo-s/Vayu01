"use client";

import { useCallback, useEffect, useState } from "react";
import { scheduleCancellable, startCancellable } from "@/lib/request-lifecycle";
import { createClient } from "@/lib/supabase/client";
import type { Database } from "@/lib/supabase/database.types";
import type { SupabaseClient } from "@supabase/supabase-js";
import { workspaceCache } from "../_cache/swr-cache";
import { metricsUpdatedEvent } from "../shell";
import {
  clientScoreboardSchema,
  failure,
  type ClientScoreboard,
  type DailyMetricRow,
  type OverviewCatalog,
} from "./model";

type BrowserClient = SupabaseClient<Database>;

const PAGE_SIZE = 1000;
const MAX_ROWS = 100_000;

class OverviewLoadError extends Error {}

export async function selectAllPages<T>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  signal: AbortSignal,
): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; offset <= MAX_ROWS; offset += PAGE_SIZE) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const { data, error } = await fetchPage(offset, offset + PAGE_SIZE - 1);
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    if (error) throw new OverviewLoadError(failure(500));
    const batch = data ?? [];
    if (rows.length + batch.length > MAX_ROWS) break;
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) return rows;
  }
  throw new OverviewLoadError("Too many records to show complete totals. Try a shorter date range.");
}

export async function loadOverviewCatalog(
  client: BrowserClient,
  workspaceId: number,
  signal: AbortSignal,
): Promise<OverviewCatalog> {
  const [settingsRes, connectionsRes, products, editors, campaigns, ads, assignments, openBriefs] =
    await Promise.all([
      client
        .from("workspace_settings")
        .select(
          "attribution_settling_days, min_spend_qualified, min_purchases_for_win, target_roas, target_cpa, win_rule, win_unit_mode",
        )
        .eq("workspace_id", workspaceId)
        .abortSignal(signal)
        .single(),
      client
        .from("meta_connections")
        .select("id, currency")
        .eq("workspace_id", workspaceId)
        .order("id", { ascending: true })
        .abortSignal(signal),
      selectAllPages(
        (from, to) =>
          client
            .from("products")
            .select("id, name, is_active, target_roas, target_cpa")
            .eq("workspace_id", workspaceId)
            .order("name", { ascending: true })
            .order("id", { ascending: true })
            .range(from, to)
            .abortSignal(signal),
        signal,
      ),
      selectAllPages(
        (from, to) =>
          client
            .from("editors")
            .select("id, display_name, level, avatar_url, is_active")
            .eq("workspace_id", workspaceId)
            .order("display_name", { ascending: true })
            .order("id", { ascending: true })
            .range(from, to)
            .abortSignal(signal),
        signal,
      ),
      selectAllPages(
        (from, to) =>
          client
            .from("campaigns")
            .select("id, connection_id")
            .eq("workspace_id", workspaceId)
            .order("id", { ascending: true })
            .range(from, to)
            .abortSignal(signal),
        signal,
      ),
      selectAllPages(
        (from, to) =>
          client
            .from("ads")
            .select(
              "id, campaign_id, meta_ad_id, name, thumbnail_url, video_id, video_length_sec, creative_unit_key, meta_created_at, effective_status",
            )
            .eq("workspace_id", workspaceId)
            .order("id", { ascending: true })
            .range(from, to)
            .abortSignal(signal),
        signal,
      ),
      selectAllPages(
        (from, to) =>
          client
            .from("ad_editor_assignments")
            .select("ad_id, role, editor_id, product_id")
            .eq("workspace_id", workspaceId)
            .order("ad_id", { ascending: true })
            .order("role", { ascending: true })
            .range(from, to)
            .abortSignal(signal),
        signal,
      ),
      selectAllPages(
        (from, to) =>
          client
            .from("briefs")
            .select("id, title, status, due_at, assigned_at, last_submitted_at, editor_id, product_id, role")
            .eq("workspace_id", workspaceId)
            .in("status", ["assigned", "in_progress", "waiting_for_review", "revising"])
            .order("assigned_at", { ascending: false })
            .order("id", { ascending: false })
            .range(from, to)
            .abortSignal(signal),
        signal,
      ),
    ]);

  if (settingsRes.error || !settingsRes.data || connectionsRes.error) {
    throw new OverviewLoadError(failure(500));
  }

  return {
    settings: settingsRes.data,
    connections: connectionsRes.data ?? [],
    products,
    editors,
    campaigns,
    ads,
    assignments,
    openBriefs,
  };
}

function mapRpcError(error: { code?: string; hint?: string; message?: string }): string {
  if (error.code === "42501") {
    workspaceCache.clearAll();
    return failure(403);
  }
  if (error.code === "22023") {
    if (error.hint === "mixed_currencies" || error.hint === "unknown_currency") {
      return failure(422, error.hint);
    }
    return "Choose valid calendar dates (up to 366 days).";
  }
  return failure(500);
}

export type OverviewPeriodPayload = {
  scoreboard: ClientScoreboard;
  metrics: readonly DailyMetricRow[];
};

export async function loadOverviewPeriod(args: {
  client: BrowserClient;
  workspaceId: number;
  from: string;
  to: string;
  prevFrom: string;
  productId: number | null;
  skipMetrics: boolean;
  signal: AbortSignal;
}): Promise<OverviewPeriodPayload> {
  const rpcPromise = args.client
    .rpc("get_owner_scoreboard", {
      p_workspace_id: args.workspaceId,
      p_date_from: args.from,
      p_date_to: args.to,
      ...(args.productId === null ? {} : { p_product_id: args.productId }),
    })
    .abortSignal(args.signal);

  const metricsPromise = args.skipMetrics
    ? Promise.resolve<DailyMetricRow[]>([])
    : selectAllPages(
        (offsetFrom, offsetTo) =>
          args.client
            .from("ad_daily_metrics")
            .select("ad_id, date, spend, impressions, purchases, purchase_value")
            .eq("workspace_id", args.workspaceId)
            .gte("date", args.prevFrom)
            .lte("date", args.to)
            .order("date", { ascending: true })
            .order("ad_id", { ascending: true })
            .range(offsetFrom, offsetTo)
            .abortSignal(args.signal),
        args.signal,
      );

  const [rpcRes, metrics] = await Promise.all([rpcPromise, metricsPromise]);
  if (args.signal.aborted) throw new DOMException("Aborted", "AbortError");
  if (rpcRes.error) {
    throw new OverviewLoadError(mapRpcError(rpcRes.error));
  }
  const parsed = clientScoreboardSchema.safeParse(rpcRes.data);
  if (!parsed.success) {
    throw new OverviewLoadError(failure(500));
  }
  return { scoreboard: parsed.data, metrics };
}

export type CatalogState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; workspaceId: number; catalog: OverviewCatalog };

export type PeriodState =
  | { kind: "loading"; key: string }
  | { kind: "error"; key: string; message: string }
  | { kind: "ready"; key: string; payload: OverviewPeriodPayload };

function isWorkspaceMetricsEvent(event: Event, workspaceId: number): boolean {
  if (!(event instanceof CustomEvent)) return false;
  const detail: unknown = event.detail;
  return (
    typeof detail === "object" &&
    detail !== null &&
    "workspaceId" in detail &&
    detail.workspaceId === workspaceId
  );
}

export function overviewCatalogCacheKey(workspaceId: number): string {
  return `overview:catalog:${workspaceId}`;
}

export function overviewPeriodCacheKey(
  workspaceId: number,
  from: string,
  to: string,
  productId: number | null,
): string {
  return `overview:period:${workspaceId}:${from}:${to}:${productId ?? "all"}`;
}

export function watchOverviewPeriod(args: {
  client: BrowserClient;
  workspaceId: number;
  key: string;
  cacheKey?: string;
  from: string;
  to: string;
  prevFrom: string;
  productId: number | null;
  skipMetrics: boolean;
  force?: boolean;
  onState: (state: PeriodState) => void;
  onRealtimeBump?: () => void;
}): () => void {
  let stopCurrent: (() => void) | undefined;
  let disposed = false;
  const scope = workspaceCache.resolveScope(args.workspaceId);
  const resolvedCacheKey =
    args.cacheKey ?? overviewPeriodCacheKey(args.workspaceId, args.from, args.to, args.productId);

  const cached = !args.force
    ? workspaceCache.get<OverviewPeriodPayload>(scope, resolvedCacheKey)
    : null;
  if (cached) {
    args.onState({ kind: "ready", key: args.key, payload: cached.data });
  }

  const handlers = {
    onSuccess(payload: OverviewPeriodPayload) {
      if (!disposed) {
        args.onState({ kind: "ready", key: args.key, payload });
      }
    },
    onError(err: unknown) {
      if (!disposed) {
        const message = err instanceof OverviewLoadError ? err.message : failure(0);
        args.onState({ kind: "error", key: args.key, message });
      }
    },
  };

  function run(immediate: boolean, force: boolean, showLoading: boolean) {
    stopCurrent?.();
    const load = (signal: AbortSignal) => {
      if (showLoading) {
        args.onState({ kind: "loading", key: args.key });
      }
      return workspaceCache.fetch<OverviewPeriodPayload>({
        scope,
        key: resolvedCacheKey,
        force,
        signal,
        fetcher: (fetchSignal) =>
          loadOverviewPeriod({
            client: args.client,
            workspaceId: args.workspaceId,
            from: args.from,
            to: args.to,
            prevFrom: args.prevFrom,
            productId: args.productId,
            skipMetrics: args.skipMetrics,
            signal: fetchSignal,
          }),
      });
    };
    stopCurrent = immediate
      ? startCancellable(load, handlers)
      : scheduleCancellable(load, handlers);
  }

  if (!cached || cached.stale || args.force) {
    run(false, Boolean(args.force), !cached);
  }

  function handleRealtime(event: Event) {
    if (!isWorkspaceMetricsEvent(event, args.workspaceId)) return;
    workspaceCache.invalidateWorkspace(args.workspaceId);
    if (args.onRealtimeBump) {
      args.onRealtimeBump();
    } else {
      run(true, true, false);
    }
  }

  window.addEventListener(metricsUpdatedEvent, handleRealtime);
  return () => {
    disposed = true;
    stopCurrent?.();
    window.removeEventListener(metricsUpdatedEvent, handleRealtime);
  };
}

export function useOverviewData(args: {
  workspaceId: number;
  from: string;
  to: string;
  prevFrom: string;
  productId: number | null;
  enabled: boolean;
}) {
  const [attempt, setAttempt] = useState(0);
  const catalogCacheKey = overviewCatalogCacheKey(args.workspaceId);
  const periodCacheKey = overviewPeriodCacheKey(args.workspaceId, args.from, args.to, args.productId);
  const periodKey = `${args.workspaceId}:${args.from}:${args.to}:${args.productId ?? "all"}:${attempt}`;

  const [catalogState, setCatalogState] = useState<CatalogState>(() => {
    const scope = workspaceCache.resolveScope(args.workspaceId);
    const cached = workspaceCache.get<OverviewCatalog>(scope, catalogCacheKey);
    return cached
      ? { kind: "ready", workspaceId: args.workspaceId, catalog: cached.data }
      : { kind: "loading" };
  });
  const [periodState, setPeriodState] = useState<PeriodState>(() => {
    const scope = workspaceCache.resolveScope(args.workspaceId);
    const cached = workspaceCache.get<OverviewPeriodPayload>(scope, periodCacheKey);
    return cached
      ? { kind: "ready", key: periodKey, payload: cached.data }
      : { kind: "loading", key: "" };
  });

  const bump = useCallback(() => {
    workspaceCache.invalidateWorkspace(args.workspaceId);
    // Wait for refreshed assignments before starting the new period request.
    setCatalogState({ kind: "loading" });
    setAttempt((n) => n + 1);
  }, [args.workspaceId]);

  useEffect(() => {
    const scope = workspaceCache.resolveScope(args.workspaceId);
    if (attempt === 0) {
      const cached = workspaceCache.get<OverviewCatalog>(scope, catalogCacheKey);
      if (cached && !cached.stale) return;
    }
    const client = createClient();
    return scheduleCancellable(
      (signal) =>
        workspaceCache.fetch<OverviewCatalog>({
          scope,
          key: catalogCacheKey,
          force: attempt > 0,
          signal,
          fetcher: (fetchSignal) => loadOverviewCatalog(client, args.workspaceId, fetchSignal),
        }),
      {
        onSuccess(catalog) {
          setCatalogState({ kind: "ready", workspaceId: args.workspaceId, catalog });
        },
        onError(err: unknown) {
          const message = err instanceof OverviewLoadError ? err.message : failure(0);
          setCatalogState({ kind: "error", message });
        },
      },
    );
  }, [args.workspaceId, catalogCacheKey, attempt]);

  const catalog =
    catalogState.kind === "ready" && catalogState.workspaceId === args.workspaceId
      ? catalogState.catalog
      : null;

  const skipMetrics =
    catalog !== null &&
    args.productId !== null &&
    !catalog.assignments.some((a) => a.product_id === args.productId && a.ad_id !== null);

  useEffect(() => {
    if (!args.enabled || catalogState.kind === "error") return;
    if (catalogState.kind !== "ready" || catalogState.workspaceId !== args.workspaceId) return;
    const client = createClient();
    return watchOverviewPeriod({
      client,
      workspaceId: args.workspaceId,
      key: periodKey,
      cacheKey: periodCacheKey,
      from: args.from,
      to: args.to,
      prevFrom: args.prevFrom,
      productId: args.productId,
      skipMetrics,
      force: attempt > 0,
      onState: setPeriodState,
      onRealtimeBump: bump,
    });
  }, [
    args.enabled,
    args.workspaceId,
    args.from,
    args.to,
    args.prevFrom,
    args.productId,
    skipMetrics,
    periodKey,
    periodCacheKey,
    attempt,
    catalogState,
    bump,
  ]);

  return {
    catalogState,
    periodState: periodState.key === periodKey ? periodState : { kind: "loading" as const, key: periodKey },
    retry: bump,
  };
}
