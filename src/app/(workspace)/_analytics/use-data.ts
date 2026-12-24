import { useEffect, useState } from "react";
import { scheduleCancellable, startCancellable } from "@/lib/request-lifecycle";
import type { Scoreboard, EditorDetail } from "@/lib/analytics/payloads";
import { metricsUpdatedEvent } from "../shell";
import { failure, statuses, type Product, type Profile, type Invite } from "./model";

class RequestError extends Error {}
const cancelled = Symbol("cancelled");

// Catch cancellation on each branch, including aborts after headers arrive
// while the response body is still streaming.
async function get<T>(url: string, signal: AbortSignal): Promise<T | typeof cancelled> {
  try {
    const response = await fetch(url, { signal, cache: "no-store" });
    if (signal.aborted) return cancelled;
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new RequestError(failure(response.status, body?.error?.reason));
    }
    return await response.json();
  } catch (error) {
    if (signal.aborted) return cancelled;
    throw error;
  }
}
async function catalog(base: string, signal: AbortSignal) {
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

  function load(key: string, immediate: boolean) {
    stopCurrent?.();
    const run = (signal: AbortSignal) => get<Result>(key, signal);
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

  load(url, false);
  function refresh(event: Event) {
    if ((event as CustomEvent).detail?.workspaceId === workspace) load(url, true);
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
  const [meta, setMeta] = useState<State<Awaited<ReturnType<typeof catalog>>>>();
  const [result, setResult] = useState<State<Result>>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    return scheduleCancellable((signal) => catalog(base, signal), {
      onSuccess: (data) => {
        if (data) setMeta({ key: base, data });
      },
      onError: () =>
        setMeta({ key: base, error: "Product filters and account status are unavailable." }),
    });
  }, [base, attempt]);
  const url = path ? base + path : null;
  useEffect(() => {
    if (!url) return;
    return watchReport(workspace, url, setResult);
  }, [workspace, url, attempt]);
  return {
    meta: meta?.key === base ? meta : undefined,
    result: result?.key === url ? result : undefined,
    retry: () => {
      setResult(undefined);
      setMeta(undefined);
      setAttempt((n) => n + 1);
    },
  };
}
