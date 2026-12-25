"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ChevronsUpDown, KeyRound, MailOpen, Plus } from "lucide-react";
import {
  DashboardMenu,
  DashboardMenuContent,
  DashboardMenuItem,
  DashboardMenuLabel,
  DashboardMenuRadioGroup,
  DashboardMenuRadioItem,
  DashboardMenuSeparator,
  DashboardMenuTrigger,
} from "@/components/block/dashboard-shell";
import type { WorkspaceRole } from "@/lib/api/http";
import { beginRequest, type ActiveRequest } from "@/lib/request-lifecycle";
import { workspaceRoleLabel } from "@/lib/workspaces/navigation";
import { workspaceCache } from "./_cache/swr-cache";
import { broadcastWorkspaceChange } from "./workspace-guard.model";
import {
  fetchWorkspacesList,
  shouldSwitchWorkspace,
  submitWorkspaceSelection,
  type WorkspaceSwitcherItem,
} from "./workspace-switcher.model";

export function WorkspaceSwitcher({
  workspaceId,
  workspaceName,
  role,
  initialWorkspaces,
  onNavigate,
}: {
  workspaceId: number;
  workspaceName: string;
  role: WorkspaceRole;
  initialWorkspaces: readonly WorkspaceSwitcherItem[];
  onNavigate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [refreshedWorkspaces, setRefreshedWorkspaces] = useState<
    readonly WorkspaceSwitcherItem[] | null
  >(null);
  const [serverSelectedId, setServerSelectedId] = useState<number | null>(null);
  const [switchingId, setSwitchingId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const listRequestRef = useRef<ActiveRequest | null>(null);
  const switchRequestRef = useRef<ActiveRequest | null>(null);

  const workspaces =
    refreshedWorkspaces ??
    (initialWorkspaces.length > 0
      ? initialWorkspaces
      : [{ id: workspaceId, name: workspaceName, role }]);

  useEffect(() => {
    return () => {
      listRequestRef.current?.abort();
      listRequestRef.current = null;
      switchRequestRef.current?.abort();
      switchRequestRef.current = null;
    };
  }, []);

  async function refreshWorkspaces() {
    listRequestRef.current?.abort();
    const request = beginRequest();
    listRequestRef.current = request;
    try {
      const result = await fetchWorkspacesList(request.signal);
      if (request.signal.aborted) return;
      request.finish();
      if (result.kind === "unauthorized") {
        window.location.replace("/login");
        return;
      }
      if (result.kind === "ok") {
        setServerSelectedId(result.selectedWorkspaceId);
        if (result.workspaces.length > 0) {
          setRefreshedWorkspaces(result.workspaces);
        }
      }
    } catch {
      // Keep showing the current list on transient refresh failures.
    } finally {
      request.finish();
      if (listRequestRef.current === request) listRequestRef.current = null;
    }
  }

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && switchingId !== null) return;
    setOpen(nextOpen);
    if (nextOpen) {
      setError(null);
      setServerSelectedId(null);
      void refreshWorkspaces();
    } else {
      listRequestRef.current?.abort();
      listRequestRef.current = null;
    }
  }

  async function handleSwitch(target: WorkspaceSwitcherItem) {
    if (switchingId !== null) return;
    if (
      !shouldSwitchWorkspace({
        targetId: target.id,
        targetRole: target.role,
        renderedWorkspaceId: workspaceId,
        renderedRole: role,
        serverSelectedId,
      })
    ) {
      return;
    }

    setSwitchingId(target.id);
    setError(null);

    switchRequestRef.current?.abort();
    const request = beginRequest();
    switchRequestRef.current = request;

    try {
      const result = await submitWorkspaceSelection(target.id, request.signal);
      if (request.signal.aborted) return;
      request.finish();

      if (result.kind === "unauthorized") {
        workspaceCache.clearAll();
        broadcastWorkspaceChange({ kind: "signed_out" });
        window.location.replace("/login");
        return;
      }

      if (result.kind === "ok") {
        workspaceCache.clearAll();
        broadcastWorkspaceChange({
          kind: "workspace_switched",
          workspaceId: result.workspaceId,
          role: result.role,
          destination: result.destination,
        });
        // Full navigation clears all client state and Realtime channels of the previous workspace.
        window.location.assign(result.destination);
        return;
      }

      if (result.kind === "not_found") {
        setSwitchingId(null);
        setError("You no longer have access to that workspace.");
        void refreshWorkspaces();
        return;
      }

      setSwitchingId(null);
      setError(result.message);
    } catch {
      if (request.signal.aborted) return;
      setSwitchingId(null);
      setError("Could not reach the server. Check your connection and try again.");
    } finally {
      request.finish();
      if (switchRequestRef.current === request) switchRequestRef.current = null;
    }
  }

  const currentRoleLabel = workspaceRoleLabel(role, { distinguishPrimary: true });

  return (
    <DashboardMenu open={open} onOpenChange={handleOpenChange}>
      <DashboardMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Switch workspace, current workspace ${workspaceName} (${currentRoleLabel})`}
          className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left outline-none transition-colors duration-150 hover:bg-(--obsidian-dashboard-shell-hover) focus-visible:ring-2 focus-visible:ring-(--obsidian-dashboard-shell-ring) data-[state=open]:bg-(--obsidian-dashboard-shell-hover)"
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              className="block truncate text-sm font-semibold leading-snug tracking-[-0.01em] text-(--obsidian-dashboard-shell-foreground)"
              title={workspaceName}
            >
              {workspaceName}
            </span>
            <span className="block truncate text-[11px] leading-tight text-(--obsidian-dashboard-shell-text-subtle)">
              {currentRoleLabel}
            </span>
          </span>
          <ChevronsUpDown
            aria-hidden
            className="size-3.5 shrink-0 text-(--obsidian-dashboard-shell-text-subtle)"
          />
        </button>
      </DashboardMenuTrigger>
      <DashboardMenuContent side="bottom" align="start" className="w-64">
        <DashboardMenuLabel>Workspaces</DashboardMenuLabel>
        <DashboardMenuRadioGroup value={String(workspaceId)}>
          {workspaces.map((item) => {
            const isSwitching = switchingId === item.id;
            const roleText = workspaceRoleLabel(item.role, { distinguishPrimary: true });
            return (
              <DashboardMenuRadioItem
                key={item.id}
                value={String(item.id)}
                disabled={switchingId !== null}
                onSelect={(event) => {
                  if (
                    !shouldSwitchWorkspace({
                      targetId: item.id,
                      targetRole: item.role,
                      renderedWorkspaceId: workspaceId,
                      renderedRole: role,
                      serverSelectedId,
                    })
                  ) {
                    return;
                  }
                  event.preventDefault();
                  void handleSwitch(item);
                }}
                className="h-auto py-1.5"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-xs font-medium leading-tight" title={item.name}>
                    {item.name}
                  </span>
                  <span className="truncate text-[11px] font-normal leading-tight text-(--obsidian-dashboard-shell-text-subtle)">
                    {isSwitching ? "Switching…" : roleText}
                  </span>
                </span>
              </DashboardMenuRadioItem>
            );
          })}
        </DashboardMenuRadioGroup>

        {error && (
          <p
            role="alert"
            className="mx-1.5 my-1 rounded-md bg-destructive/10 px-2 py-1.5 text-[11px] leading-snug text-(--obsidian-dashboard-shell-danger)"
          >
            {error}
          </p>
        )}

        <DashboardMenuSeparator />
        {role === "owner" && (
          <DashboardMenuItem asChild>
            <Link href="/settings" onClick={onNavigate}>
              <Plus aria-hidden />
              New workspace
            </Link>
          </DashboardMenuItem>
        )}
        <DashboardMenuItem asChild>
          <Link href="/join" onClick={onNavigate}>
            <KeyRound aria-hidden />
            Join with admin code
          </Link>
        </DashboardMenuItem>
        <DashboardMenuItem asChild>
          <Link href="/invite" onClick={onNavigate}>
            <MailOpen aria-hidden />
            Open invitation link
          </Link>
        </DashboardMenuItem>

      </DashboardMenuContent>
    </DashboardMenu>
  );
}
