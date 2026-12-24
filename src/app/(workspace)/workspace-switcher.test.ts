import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceShell } from "./shell";
import {
  fetchWorkspacesList,
  parseWorkspacesListResponse,
  parseWorkspaceSelectionResponse,
  shouldSwitchWorkspace,
  submitWorkspaceSelection,
  workspaceSwitchDestination,
} from "./workspace-switcher.model";

const route = vi.hoisted(() => ({ path: "/" }));
vi.mock("next/navigation", () => ({
  usePathname: () => route.path,
  useRouter: () => ({ refresh: () => {} }),
}));

afterEach(() => vi.unstubAllGlobals());

describe("workspace switcher model", () => {
  it("routes editors to /my-performance and managers to /", () => {
    expect(workspaceSwitchDestination("editor")).toBe("/my-performance");
    expect(workspaceSwitchDestination("owner")).toBe("/");
    expect(workspaceSwitchDestination("admin")).toBe("/");
  });

  it("validates GET /api/workspaces responses with Zod", () => {
    expect(
      parseWorkspacesListResponse(200, {
        workspaces: [
          { id: 6, name: "Brand A", role: "owner" },
          { id: 28, name: "Brand B", role: "editor" },
        ],
        selected_workspace_id: 28,
        selection: "preferred",
      }),
    ).toEqual({
      kind: "ok",
      workspaces: [
        { id: 6, name: "Brand A", role: "owner" },
        { id: 28, name: "Brand B", role: "editor" },
      ],
      selectedWorkspaceId: 28,
    });
    expect(parseWorkspacesListResponse(401, null)).toEqual({ kind: "unauthorized" });
    expect(parseWorkspacesListResponse(500, null)).toEqual({ kind: "error" });
    expect(
      parseWorkspacesListResponse(200, {
        workspaces: [{ id: -1, name: "X", role: "owner" }],
        selected_workspace_id: null,
      }),
    ).toEqual({ kind: "error" });
  });

  it("validates PUT /api/workspaces/selection responses with Zod", () => {
    expect(parseWorkspaceSelectionResponse(200, { workspace_id: 28, role: "editor" })).toEqual({
      kind: "ok",
      workspaceId: 28,
      role: "editor",
      destination: "/my-performance",
    });
    expect(parseWorkspaceSelectionResponse(200, { workspace_id: 6, role: "owner" })).toEqual({
      kind: "ok",
      workspaceId: 6,
      role: "owner",
      destination: "/",
    });
    expect(parseWorkspaceSelectionResponse(401, null)).toEqual({ kind: "unauthorized" });
    expect(parseWorkspaceSelectionResponse(404, null)).toEqual({ kind: "not_found" });
    expect(parseWorkspaceSelectionResponse(200, { workspace_id: "bad", role: "owner" })).toEqual({
      kind: "error",
      message: "Could not switch workspaces. Please try again.",
    });
  });

  it("does not no-op on current workspace when server selection is stale or unconfirmed", () => {
    // Confirmed match: safe no-op
    expect(
      shouldSwitchWorkspace({
        targetId: 6,
        targetRole: "owner",
        renderedWorkspaceId: 6,
        renderedRole: "owner",
        serverSelectedId: 6,
      }),
    ).toBe(false);

    // Another tab switched cookie to 28: clicking 6 must re-assert 6
    expect(
      shouldSwitchWorkspace({
        targetId: 6,
        targetRole: "owner",
        renderedWorkspaceId: 6,
        renderedRole: "owner",
        serverSelectedId: 28,
      }),
    ).toBe(true);

    // Server selection not yet confirmed: do not no-op
    expect(
      shouldSwitchWorkspace({
        targetId: 6,
        targetRole: "owner",
        renderedWorkspaceId: 6,
        renderedRole: "owner",
        serverSelectedId: null,
      }),
    ).toBe(true);

    // Role changed in same workspace: do not no-op
    expect(
      shouldSwitchWorkspace({
        targetId: 6,
        targetRole: "editor",
        renderedWorkspaceId: 6,
        renderedRole: "owner",
        serverSelectedId: 6,
      }),
    ).toBe(true);
  });

  it("calls GET /api/workspaces and PUT /api/workspaces/selection with no-store and JSON body", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          workspaces: [{ id: 6, name: "Brand A", role: "owner" }],
          selected_workspace_id: 6,
          selection: "preferred",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const list = await fetchWorkspacesList();
    expect(fetchMock).toHaveBeenLastCalledWith("/api/workspaces", {
      cache: "no-store",
      signal: undefined,
    });
    expect(list).toEqual({
      kind: "ok",
      workspaces: [{ id: 6, name: "Brand A", role: "owner" }],
      selectedWorkspaceId: 6,
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ workspace_id: 28, role: "editor" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const selection = await submitWorkspaceSelection(28);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/workspaces/selection", {
      method: "PUT",
      cache: "no-store",
      signal: undefined,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace_id: 28 }),
    });
    expect(selection).toEqual({
      kind: "ok",
      workspaceId: 28,
      role: "editor",
      destination: "/my-performance",
    });
  });
});

describe("sidebar workspace switcher UI & privacy", () => {
  it("renders accessible workspace switcher with current workspace and role without leaking manager UI to editors", () => {
    route.path = "/my-performance";
    const props = {
      workspaceId: 28,
      workspaceName: "Brand B",
      role: "editor" as const,
      workspaces: [
        { id: 6, name: "Brand A", role: "owner" as const },
        { id: 28, name: "Brand B", role: "editor" as const },
      ],
      profile: { displayName: "Maya", email: "maya@example.com", avatarUrl: null },
      roster: [],
      syncedAt: null,
      leaderboardPeriod: null,
      children: null,
    };
    const html = renderToStaticMarkup(createElement(WorkspaceShell, props));
    expect(html).toContain('aria-label="Switch workspace, current workspace Brand B (Editor)"');
    expect(html).toContain("Brand B");
    expect(html).not.toContain("Video editors");
    expect(html).not.toContain("Data &amp; Settings");
    expect(html).not.toMatch(/\bOwner\b/);
  });
});
