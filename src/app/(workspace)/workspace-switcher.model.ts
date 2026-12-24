import { z } from "zod";
import type { WorkspaceRole } from "@/lib/api/http";

export type WorkspaceSwitcherItem = {
  id: number;
  name: string;
  role: WorkspaceRole;
};

const workspaceRoleSchema = z.enum(["owner", "admin", "editor"]);

const workspaceSummarySchema = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  name: z.string(),
  role: workspaceRoleSchema,
});

const workspacesListResponseSchema = z.object({
  workspaces: z.array(workspaceSummarySchema),
  selected_workspace_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
});

const workspaceSelectionResponseSchema = z.object({
  workspace_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  role: workspaceRoleSchema,
});

export function workspaceSwitchDestination(role: WorkspaceRole): "/my-performance" | "/" {
  return role === "editor" ? "/my-performance" : "/";
}

export type WorkspacesListResult =
  | { kind: "ok"; workspaces: WorkspaceSwitcherItem[]; selectedWorkspaceId: number | null }
  | { kind: "unauthorized" }
  | { kind: "error" };

export function parseWorkspacesListResponse(
  status: number,
  body: unknown,
): WorkspacesListResult {
  if (status === 401) return { kind: "unauthorized" };
  if (status !== 200) return { kind: "error" };
  const parsed = workspacesListResponseSchema.safeParse(body);
  if (!parsed.success) return { kind: "error" };
  return {
    kind: "ok",
    workspaces: parsed.data.workspaces,
    selectedWorkspaceId: parsed.data.selected_workspace_id,
  };
}

export type WorkspaceSelectionResult =
  | {
      kind: "ok";
      workspaceId: number;
      role: WorkspaceRole;
      destination: "/my-performance" | "/";
    }
  | { kind: "unauthorized" }
  | { kind: "not_found" }
  | { kind: "error"; message: string };

export function parseWorkspaceSelectionResponse(
  status: number,
  body: unknown,
): WorkspaceSelectionResult {
  if (status === 401) return { kind: "unauthorized" };
  if (status === 404) return { kind: "not_found" };
  if (status === 200) {
    const parsed = workspaceSelectionResponseSchema.safeParse(body);
    if (parsed.success) {
      return {
        kind: "ok",
        workspaceId: parsed.data.workspace_id,
        role: parsed.data.role,
        destination: workspaceSwitchDestination(parsed.data.role),
      };
    }
  }
  return { kind: "error", message: "Could not switch workspaces. Please try again." };
}

/**
 * Only skip a switch when the clicked item matches both the rendered shell
 * and the latest confirmed server selection (and role). If another tab changed
 * the shared cookie, clicking the current workspace still re-asserts it.
 */
export function shouldSwitchWorkspace({
  targetId,
  targetRole,
  renderedWorkspaceId,
  renderedRole,
  serverSelectedId,
}: {
  targetId: number;
  targetRole: WorkspaceRole;
  renderedWorkspaceId: number;
  renderedRole: WorkspaceRole;
  serverSelectedId: number | null;
}): boolean {
  if (targetId !== renderedWorkspaceId) return true;
  if (targetRole !== renderedRole) return true;
  if (serverSelectedId !== renderedWorkspaceId) return true;
  return false;
}

export async function fetchWorkspacesList(
  signal?: AbortSignal,
): Promise<WorkspacesListResult> {
  const response = await fetch("/api/workspaces", {
    cache: "no-store",
    signal,
  });
  const body: unknown = await response.json().catch(() => null);
  return parseWorkspacesListResponse(response.status, body);
}

export async function submitWorkspaceSelection(
  workspaceId: number,
  signal?: AbortSignal,
): Promise<WorkspaceSelectionResult> {
  const response = await fetch("/api/workspaces/selection", {
    method: "PUT",
    cache: "no-store",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspace_id: workspaceId }),
  });
  const body: unknown = await response.json().catch(() => null);
  return parseWorkspaceSelectionResponse(response.status, body);
}
