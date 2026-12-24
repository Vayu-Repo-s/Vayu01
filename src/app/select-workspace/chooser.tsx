"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { beginRequest, type ActiveRequest } from "@/lib/request-lifecycle";
import { workspaceRoleLabel } from "@/lib/workspaces/navigation";
import {
  fetchWorkspacesList,
  submitWorkspaceSelection,
  type WorkspaceSelectionResult,
  type WorkspaceSwitcherItem,
} from "@/app/(workspace)/workspace-switcher.model";

export const SELECT_WORKSPACE_NETWORK_ERROR =
  "Could not reach the server. Check your connection and try again.";
export const SELECT_WORKSPACE_NOT_FOUND_ERROR =
  "You no longer have access to that workspace.";

export type ChooseWorkspaceOutcome =
  | { kind: "aborted" }
  | { kind: "navigate"; destination: "/my-performance" | "/"; replace: false }
  | { kind: "navigate"; destination: "/login"; replace: true }
  | { kind: "not_found"; message: string; refresh: true }
  | { kind: "error"; message: string };

/** Runs workspace selection and maps every response/error to a safe UI outcome. */
export async function chooseWorkspace(
  workspaceId: number,
  signal: AbortSignal,
  submit: (
    workspaceId: number,
    signal?: AbortSignal,
  ) => Promise<WorkspaceSelectionResult> = submitWorkspaceSelection,
): Promise<ChooseWorkspaceOutcome> {
  try {
    const result = await submit(workspaceId, signal);
    if (signal.aborted) return { kind: "aborted" };
    if (result.kind === "ok") {
      return { kind: "navigate", destination: result.destination, replace: false };
    }
    if (result.kind === "unauthorized") {
      return { kind: "navigate", destination: "/login", replace: true };
    }
    if (result.kind === "not_found") {
      return {
        kind: "not_found",
        message: SELECT_WORKSPACE_NOT_FOUND_ERROR,
        refresh: true,
      };
    }
    return { kind: "error", message: result.message };
  } catch {
    if (signal.aborted) return { kind: "aborted" };
    return { kind: "error", message: SELECT_WORKSPACE_NETWORK_ERROR };
  }
}

export async function startWorkspaceChoice({
  workspaceId,
  inFlightRef,
  setOpeningId,
  setError,
  onNavigate,
  onRefresh,
  submit = submitWorkspaceSelection,
}: {
  workspaceId: number;
  inFlightRef: { current: ActiveRequest | null };
  setOpeningId: (id: number | null) => void;
  setError: (message: string | null) => void;
  onNavigate: (destination: "/my-performance" | "/" | "/login", replace: boolean) => void;
  onRefresh: () => void;
  submit?: (
    workspaceId: number,
    signal?: AbortSignal,
  ) => Promise<WorkspaceSelectionResult>;
}): Promise<ChooseWorkspaceOutcome | "ignored"> {
  if (inFlightRef.current) return "ignored";

  const request = beginRequest();
  inFlightRef.current = request;
  setOpeningId(workspaceId);
  setError(null);

  const outcome = await chooseWorkspace(workspaceId, request.signal, submit);
  request.finish();

  if (outcome.kind === "aborted") {
    if (inFlightRef.current === request) inFlightRef.current = null;
    return outcome;
  }

  if (outcome.kind === "navigate") {
    // Full navigation clears any cached state from a previous workspace.
    onNavigate(outcome.destination, outcome.replace);
    return outcome;
  }

  if (inFlightRef.current === request) inFlightRef.current = null;
  setOpeningId(null);
  setError(outcome.message);
  if (outcome.kind === "not_found") {
    onRefresh();
  }
  return outcome;
}

export function WorkspaceChooser({
  initialWorkspaces,
}: {
  initialWorkspaces: readonly WorkspaceSwitcherItem[];
}) {
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceSwitcherItem[]>(initialWorkspaces);
  const [openingId, setOpeningId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selectRequestRef = useRef<ActiveRequest | null>(null);
  const refreshRequestRef = useRef<ActiveRequest | null>(null);

  useEffect(() => {
    return () => {
      selectRequestRef.current?.abort();
      selectRequestRef.current = null;
      refreshRequestRef.current?.abort();
      refreshRequestRef.current = null;
    };
  }, []);

  async function refreshList() {
    refreshRequestRef.current?.abort();
    const request = beginRequest();
    refreshRequestRef.current = request;
    try {
      const result = await fetchWorkspacesList(request.signal);
      if (request.signal.aborted) return;
      request.finish();
      if (result.kind === "unauthorized") {
        window.location.replace("/login");
        return;
      }
      if (result.kind === "ok") {
        setWorkspaces(result.workspaces);
      }
    } catch {
      // Keep the current list and error alert on transient refresh failures.
    } finally {
      request.finish();
      if (refreshRequestRef.current === request) refreshRequestRef.current = null;
    }
  }

  function handleSelect(workspace: WorkspaceSwitcherItem) {
    void startWorkspaceChoice({
      workspaceId: workspace.id,
      inFlightRef: selectRequestRef,
      setOpeningId,
      setError,
      onNavigate: (destination, replace) => {
        if (replace) {
          window.location.replace(destination);
        } else {
          window.location.assign(destination);
        }
      },
      onRefresh: () => {
        void refreshList();
      },
    });
  }

  const openingWorkspace =
    openingId === null ? null : workspaces.find((item) => item.id === openingId) ?? null;

  return (
    <div className="flex flex-col gap-3">
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {openingWorkspace && (
        <p role="status" className="sr-only">
          Opening {openingWorkspace.name}…
        </p>
      )}
      {workspaces.length === 0 ? (
        <Button asChild variant="outline" className="w-full">
          <Link href="/onboarding">Create or join a workspace</Link>
        </Button>
      ) : (
        <ul className="flex flex-col gap-2.5" aria-label="Your workspaces">
          {workspaces.map((workspace) => {
            const isOpening = openingId === workspace.id;
            const roleLabel = workspaceRoleLabel(workspace.role, {
              distinguishPrimary: true,
            });
            return (
              <li key={workspace.id}>
                <button
                  type="button"
                  disabled={openingId !== null}
                  aria-busy={isOpening || undefined}
                  onClick={() => void handleSelect(workspace)}
                  className="flex min-h-14 w-full min-w-0 cursor-pointer items-center justify-between gap-3 rounded-xl border border-[#d6c5b3] bg-[#fffaf4] px-4 py-3 text-left text-foreground outline-none transition-colors hover:border-[#b8a590] hover:bg-white focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <span className="min-w-0 flex-1 text-sm font-medium leading-snug wrap-anywhere">
                    {workspace.name}
                  </span>
                  {isOpening ? (
                    <span className="shrink-0 whitespace-nowrap text-xs font-medium text-muted-foreground">
                      Opening…
                    </span>
                  ) : (
                    <Badge
                      variant="outline"
                      className="shrink-0 border-[#d6c5b3] bg-[#f9efe3] text-[#4b4743]"
                    >
                      {roleLabel}
                    </Badge>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
