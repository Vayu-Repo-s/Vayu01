import type { DeletionBlockers } from "@/lib/account/deletion";
import { useEffect, useState, useRef, useCallback } from "react";
import { scheduleCancellable } from "@/lib/request-lifecycle";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel } from "@/components/ui/field";
import { isBillingRequired, notifyPausedWrite } from "../_billing/refresh";
import { isAccessLossStatus, workspaceCache, workspaceIdFromApiUrl } from "../_cache/swr-cache";
import { workspaceVerificationGate } from "../workspace-guard.model";
import { problem } from "./model";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly reason?: string,
    readonly blockers?: DeletionBlockers,
  ) {
    super(message);
  }
}
export async function api<T = unknown>(
  url: string,
  method = "GET",
  data?: object,
  signal?: AbortSignal,
): Promise<T> {
  if (method !== "GET") {
    const verified = await workspaceVerificationGate.waitUntilVerified(signal);
    if (!verified) {
      throw new ApiError(
        "Could not verify your active workspace. Reload to continue.",
        409,
        "workspace_unverified",
      );
    }
  }
  const multipart = data instanceof FormData;
  const response = await fetch(url, {
    method,
    signal,
    cache: "no-store",
    headers: data && !multipart ? { "Content-Type": "application/json" } : undefined,
    body: multipart ? data : data ? JSON.stringify(data) : undefined,
  });
  const body = await response.json().catch(() => null);
  const isSecretConnectionSave =
    url === "/api/meta/connections" &&
    method === "POST" &&
    !(
      typeof data === "object" &&
      data !== null &&
      "mode" in data &&
      data.mode === "csv_only" &&
      !("access_token" in data)
    );
  const payloadWorkspaceId = multipart
    ? Number(data.get("workspace_id"))
    : data && "workspace_id" in data
      ? Number(data.workspace_id)
      : NaN;
  if (!response.ok || !body) {
    if (isAccessLossStatus(response.status)) {
      workspaceCache.clearAll();
    }
    throw new ApiError(
      problem(response.status, body?.error, isSecretConnectionSave, {
        canManage: isBillingRequired(response.status, body?.error) && method !== "GET"
          && notifyPausedWrite(url, multipart ? data.get("workspace_id") : data && "workspace_id" in data ? data.workspace_id : undefined),
        retryAfter: response.headers.get("Retry-After"),
      }),
      response.status,
      typeof body?.error?.reason === "string" ? body.error.reason : undefined,
      body?.error?.blockers,
    );
  }
  if (method !== "GET") {
    const targetWorkspaceId =
      workspaceIdFromApiUrl(url) ??
      (Number.isSafeInteger(payloadWorkspaceId) && payloadWorkspaceId > 0 ? payloadWorkspaceId : null);
    if (targetWorkspaceId !== null) {
      workspaceCache.invalidateWorkspace(targetWorkspaceId);
    } else {
      workspaceCache.clearAll();
    }
  }
  return body;
}
function message(error: unknown) {
  return error instanceof ApiError
    ? error.message
    : "Could not complete the request. Check your connection and try again.";
}

function read<T>(url: string, signal: AbortSignal) {
  return api<T>(url, "GET", undefined, signal);
}
export function useResource<T>(url: string, load: (url: string, signal: AbortSignal) => Promise<T> = read) {
  const [version, setVersion] = useState(0);
  const [state, set] = useState<{ url: string; data?: T; error?: string }>();
  const reload = useCallback(() => setVersion((n) => n + 1), []);
  useEffect(() => {
    return scheduleCancellable((signal) => load(url, signal), {
      onSuccess: (data) => set({ url, data }),
      onError: (e) => set({ url, error: message(e) }),
    });
  }, [url, version, load]);
  const current = state?.url === url ? state : null;
  return {
    data: current?.data,
    error: current?.error,
    reload,
    notice: current?.error ? (
      <p role="alert" className="min-w-0 wrap-anywhere">
        {current.error}{" "}
        <Button variant="outline" onClick={reload}>
          Retry
        </Button>
      </p>
    ) : !current ? (
      <p role="status">Loading…</p>
    ) : null,
  };
}

export function useAction() {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<React.ReactNode>(null);
  async function run(work: () => Promise<string | void>, progress = "Saving…") {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice(<p role="status" className="min-w-0 text-sm wrap-anywhere">{progress}</p>);
    try {
      const result = await work();
      setNotice(
        result ? (
          <p role="status" className="min-w-0 text-sm text-primary wrap-anywhere">
            {result}
          </p>
        ) : null,
      );
    } catch (e) {
      setNotice(
        <p role="alert" className="min-w-0 text-sm text-destructive wrap-anywhere">
          {message(e)}
        </p>,
      );
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }
  return { busy, run, notice, clear: () => setNotice(null) };
}

export function Panel({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-4 rounded-xl border bg-card p-4 sm:p-6">
      <header>
        <h2 className="font-semibold">{title}</h2>
        {hint && <p className="mt-1 text-sm text-muted-foreground">{hint}</p>}
      </header>
      {children}
    </section>
  );
}
export function Control({ label, children, ...props }: React.ComponentProps<"input"> & { label: string }) {
  return (
    <Field>
      <FieldLabel className="flex w-full flex-col items-start">
        {label}
        {children ?? <Input {...props} />}
      </FieldLabel>
    </Field>
  );
}
export const selectClass = "h-9 w-full min-w-0 rounded-lg border bg-background px-2 text-sm";
export const grid = "grid gap-4 sm:grid-cols-2 lg:grid-cols-3";
export const row = "flex flex-wrap items-center justify-between gap-3 border-t py-3 text-sm";
