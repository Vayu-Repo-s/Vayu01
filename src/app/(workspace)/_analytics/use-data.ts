import { useEffect, useState } from "react";
import { scheduleCancellable, startCancellable } from "@/lib/request-lifecycle";
import type { Scoreboard, EditorDetail } from "@/lib/analytics/payloads";
import { isAccessLossStatus, workspaceCache } from "../_cache/swr-cache";
import { metricsUpdatedEvent } from "../shell";
import { failure, statuses, type Product, type Profile, type Invite } from "./model";

class RequestError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}
const cancelled = Symbol("cancelled");

// Catch cancellation on each branch, including aborts after headers arrive
// while the response body is still streaming.
async function get<T>(url: string, signal: AbortSignal): Promise<T | typeof cancelled> {
  try {
    const response = await fetch(url, { signal, cache: "no-store" });
    if (signal.aborted) return cancelled;
    if (!response.ok) {
      if (isAccessLossStatus(response.status)) {
        workspaceCache.clearAll();
      }
      const body = await response.json().catch(() => null);
      throw new RequestError(failure(response.status, body?.error?.reason), response.status);
    }
    return await response.json();
  } catch (error) {
    if (signal.aborted) return cancelled;
    throw error;
  }
}

type CatalogData = {
  products: Product[];
  status: ReturnType<typeof statuses>;
};

async function catalog(base: string, signal: AbortSignal): Promise<CatalogData | undefined> {
  const [products, profiles, invites] = await Promise.all([
    get<{ products: Product[] }>(base + "/products?include_inactive=true", signal),
    get<{ editors: Profile[] }>(base + "/editors?include_inactive=true", signal),
    get<{ invites: Invite[] }>(base + "/invites", signal),
  ]);
  if (products === cancelled || profiles === cancelled || invites === cancelled) return;
  return {
    products: products.products,
    status: statuses(profiles.editors, invites.invites, Date.now()),
  };
}

type Result = { scoreboard: Scoreboard } | { performance: EditorDetail };
type State<T> = { key: string; data?: T; error?: string };

export function watchReport(
  workspace: number,
  url: string,
  setResult: (state: State<Result>) => void,
) {
  let stopCurrent: (() => void) | undefined;
  let disposed = false;
  const scope = workspaceCache.resolveScope(workspace);

  // Serve cached data immediately (SWR) while revalidating in the background.
  const cached = workspaceCache.get<Result>(scope, url);
  if (cached) {
    setResult({ key: url, data: cached.data });
  }

  function load(key: string, immediate: boolean, force = false) {
    stopCurrent?.();
    const run = async (signal: AbortSignal): Promise<Result | typeof cancelled> => {
      try {
        return await workspaceCache.fetch<Result>({
          scope,
          key,
          force,
          signal,
          fetcher: async (fetchSignal) => {
            const data = await get<Result>(key, fetchSignal);
            if (data === cancelled) {
              throw new DOMException("Aborted", "AbortError");
            }
            return data;
          },
        });
      } catch (error) {
        if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
          return cancelled;
        }
        throw error;
      }
    };
    const handlers = {
      onSuccess(data: Result | typeof cancelled) {
        if (data !== cancelled && !disposed) setResult({ key, data });
      },
      onError(error: unknown) {
        if (!disposed) {
          setResult({ key, error: error instanceof RequestError ? error.message : failure(0) });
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

export function useData(workspace: number, path: string | null) {
  const base = "/api/workspaces/" + workspace;
  const catalogKey = base + ":catalog";
  const scope = workspaceCache.resolveScope(workspace);
  const [meta, setMeta] = useState<State<CatalogData> | undefined>(() => {
    const cached = workspaceCache.get<CatalogData>(scope, catalogKey);
    return cached ? { key: base, data: cached.data } : undefined;
  });
  const [result, setResult] = useState<State<Result>>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const currentScope = workspaceCache.resolveScope(workspace);
    if (attempt === 0) {
      const cached = workspaceCache.get<CatalogData>(currentScope, catalogKey);
      if (cached && !cached.stale) return;
    }
    return scheduleCancellable(
      (signal) =>
        workspaceCache.fetch<CatalogData>({
          scope: currentScope,
          key: catalogKey,
          force: attempt > 0,
          signal,
          fetcher: async (fetchSignal) => {
            const loaded = await catalog(base, fetchSignal);
            if (!loaded) throw new DOMException("Aborted", "AbortError");
            return loaded;
          },
        }),
      {
        onSuccess: (data) => {
          setMeta({ key: base, data });
        },
        onError: () =>
          setMeta({ key: base, error: "Product filters and account status are unavailable." }),
      },
    );
  }, [workspace, base, catalogKey, attempt]);

  const url = path ? base + path : null;
  useEffect(() => {
    if (!url) return;
    return watchReport(workspace, url, setResult);
  }, [workspace, url, attempt]);

  const cachedMeta =
    meta?.key === base ? null : workspaceCache.get<CatalogData>(scope, catalogKey);
  const resolvedMeta =
    meta?.key === base ? meta : cachedMeta ? { key: base, data: cachedMeta.data } : undefined;

  return {
    meta: resolvedMeta,
    result: result?.key === url ? result : undefined,
    retry: () => {
      workspaceCache.invalidateWorkspace(workspace);
      setResult(undefined);
      setMeta(undefined);
      setAttempt((n) => n + 1);
    },
  };
}
