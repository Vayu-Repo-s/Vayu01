import { scheduleCancellable, startCancellable } from "@/lib/request-lifecycle";
import type { MyPerformance } from "@/lib/analytics/payloads";
import { isAccessLossStatus, workspaceCache } from "../_cache/swr-cache";
import { metricsUpdatedEvent } from "../shell";
import { filterError, filters, roles, value } from "../_analytics/model";

export type EditorVideo = MyPerformance["videos"][number];
export type CraftTag = EditorVideo["diagnostic_tag"];

export { roles, value };

export const craftTags = {
  low_data: "Low Data",
  fix_hook: "Fix Hook",
  fix_body: "Fix Body",
  fix_cta_or_lp: "Fix CTA or landing page",
  strong_craft: "Strong craft",
} satisfies Record<CraftTag, string>;

export function periodFilters(params: Pick<URLSearchParams, "get">, today: string) {
  const query = filters(params, today);
  query.delete("product_id");
  query.delete("role");
  return query;
}

export function periodError(query: URLSearchParams) {
  const period = new URLSearchParams();
  const from = query.get("from");
  const to = query.get("to");
  if (from !== null) period.set("from", from);
  if (to !== null) period.set("to", to);
  return filterError(period);
}

export function operationsScoreLabel(data: Pick<MyPerformance, "operations_score">) {
  return data.operations_score == null ? "N/A" : value(data.operations_score);
}

export function hoursLabel(hours: number | null) {
  return hours === null || !Number.isFinite(hours) ? "—" : value(hours, "h");
}

export type FailureResult =
  | { kind: "unlinked"; message: string }
  | { kind: "error"; message: string };

export function myPerformanceFailure(status: number, reason?: string): FailureResult {
  if (status === 404 || (status === 403 && reason === "no_editor_profile")) {
    return {
      kind: "unlinked",
      message: "No active editor profile is linked to your account in this workspace.",
    };
  }
  if (status === 401 || status === 403) {
    return {
      kind: "error",
      message: "Access has changed. Sign in again to continue.",
    };
  }
  if (status === 400 || status === 422) {
    return {
      kind: "error",
      message: "Choose valid calendar dates (366 days or fewer).",
    };
  }
  return {
    kind: "error",
    message: "Could not load your performance. Check your connection and try again.",
  };
}

export type MyPerformanceState = {
  key: string;
  data?: MyPerformance;
  failure?: FailureResult;
};

class RequestError extends Error {
  constructor(readonly failure: FailureResult) {
    super(failure.message);
  }
}

async function fetchMyPerformance(url: string, signal: AbortSignal): Promise<MyPerformance> {
  const response = await fetch(url, { signal, cache: "no-store" });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.performance) {
    if (isAccessLossStatus(response.status)) {
      workspaceCache.clearAll();
    }
    throw new RequestError(myPerformanceFailure(response.status, body?.error?.reason));
  }
  return body.performance as MyPerformance;
}

export function watchMyPerformance(
  workspace: number,
  url: string,
  setState: (state: MyPerformanceState) => void,
) {
  let stopCurrent: (() => void) | undefined;
  let disposed = false;
  const scope = workspaceCache.resolveScope(workspace);

  const cached = workspaceCache.get<MyPerformance>(scope, url);
  if (cached) {
    setState({ key: url, data: cached.data });
  }

  function load(key: string, immediate: boolean, force = false) {
    stopCurrent?.();
    const run = (signal: AbortSignal) =>
      workspaceCache.fetch<MyPerformance>({
        scope,
        key,
        force,
        signal,
        fetcher: (fetchSignal) => fetchMyPerformance(key, fetchSignal),
      });
    const handlers = {
      onSuccess(data: MyPerformance) {
        if (!disposed) setState({ key, data });
      },
      onError(error: unknown) {
        if (!disposed) {
          setState({
            key,
            failure:
              error instanceof RequestError ? error.failure : myPerformanceFailure(0),
          });
        }
      },
    };
    stopCurrent = immediate
      ? startCancellable(run, handlers)
      : scheduleCancellable(run, handlers);
  }

  if (!cached || cached.stale) {
    load(url, false, false);
  }
  function refresh(event: Event) {
    if ((event as CustomEvent).detail?.workspaceId === workspace) {
      workspaceCache.invalidateWorkspace(workspace);
      load(url, true, true);
    }
  }
  window.addEventListener(metricsUpdatedEvent, refresh);
  return () => {
    disposed = true;
    stopCurrent?.();
    window.removeEventListener(metricsUpdatedEvent, refresh);
  };
}
