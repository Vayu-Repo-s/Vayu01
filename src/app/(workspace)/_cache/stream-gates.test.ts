import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

const ioMock = vi.hoisted(() => vi.fn(async () => undefined));
const currentWorkspaceMock = vi.hoisted(() => vi.fn());
const loadLeaderboardMock = vi.hoisted(() => vi.fn());
const loadOwnerScoreboardMock = vi.hoisted(() => vi.fn());
const loadCreativeLibraryMock = vi.hoisted(() => vi.fn());
const redirectMock = vi.hoisted(() =>
  vi.fn((url: string) => {
    throw new Error("REDIRECT:" + url);
  }),
);

vi.mock("next/cache", () => ({ io: ioMock }));
vi.mock("next/navigation", () => ({ redirect: redirectMock }));
vi.mock("../membership", () => ({ currentWorkspace: currentWorkspaceMock }));
vi.mock("@/lib/analytics/load", () => ({
  loadLeaderboard: loadLeaderboardMock,
  loadOwnerScoreboard: loadOwnerScoreboardMock,
}));
vi.mock("@/lib/creative-library/load", () => ({
  loadCreativeLibrary: loadCreativeLibraryMock,
}));

import { CreativeLibraryGate } from "../_creative-library/gate";
import { LeaderboardGate } from "../_leaderboard/gate";
import { OverviewGate } from "../_overview/gate";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Wave 2 Server Component streaming gates", () => {
  it("LeaderboardGate streams leaderboard and scoreboard for owners without blocking, and converts errors to null", async () => {
    const fakeSupabase = { tag: "rls-client" };
    currentWorkspaceMock.mockResolvedValue({
      supabase: fakeSupabase,
      id: 7,
      role: "owner",
      userId: "user-1",
    });

    let resolveBoard!: (v: unknown) => void;
    let resolveScore!: (v: unknown) => void;
    loadLeaderboardMock.mockReturnValue(new Promise((r) => { resolveBoard = r; }));
    loadOwnerScoreboardMock.mockReturnValue(new Promise((r) => { resolveScore = r; }));

    // Must return immediately without awaiting the DB promises.
    const element = (await LeaderboardGate()) as ReactElement<{
      workspace: number;
      initialLeaderboardPromise: Promise<unknown>;
      financial: ReactElement<{
        initialScoreboardPromise: Promise<unknown>;
        initialScoreboardUrl: string;
      }> | null;
    }>;

    expect(loadLeaderboardMock).toHaveBeenCalledTimes(1);
    expect(loadOwnerScoreboardMock).toHaveBeenCalledTimes(1);
    expect(element.props.workspace).toBe(7);
    expect(element.props.financial).not.toBeNull();
    expect(element.props.financial?.props.initialScoreboardUrl).toMatch(
      /^\/api\/workspaces\/7\/scoreboard\?from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}$/,
    );

    resolveBoard({ kind: "ok", leaderboard: { editors: [] } });
    resolveScore({ kind: "error", response: { status: 500 } });

    await expect(element.props.initialLeaderboardPromise).resolves.toEqual({ editors: [] });
    await expect(element.props.financial?.props.initialScoreboardPromise).resolves.toBeNull();
  });

  it("LeaderboardGate NEVER starts or passes scoreboard data for Editors", async () => {
    currentWorkspaceMock.mockResolvedValue({
      supabase: { tag: "rls-client" },
      id: 7,
      role: "editor",
      userId: "user-editor",
    });
    loadLeaderboardMock.mockResolvedValue({ kind: "ok", leaderboard: { editors: [] } });

    const element = (await LeaderboardGate()) as ReactElement<{
      financial: unknown;
      initialLeaderboardPromise: Promise<unknown>;
    }>;

    expect(loadLeaderboardMock).toHaveBeenCalledTimes(1);
    expect(loadOwnerScoreboardMock).not.toHaveBeenCalled();
    expect(element.props.financial).toBeNull();
    await expect(element.props.initialLeaderboardPromise).resolves.toEqual({ editors: [] });
  });

  it("CreativeLibraryGate starts loadCreativeLibrary with server-verified role without blocking", async () => {
    const fakeSupabase = { tag: "rls-client" };
    currentWorkspaceMock.mockResolvedValue({
      supabase: fakeSupabase,
      id: 12,
      role: "editor",
      userId: "user-editor",
    });

    let resolveLib!: (v: unknown) => void;
    loadCreativeLibraryMock.mockReturnValue(new Promise((r) => { resolveLib = r; }));

    const element = (await CreativeLibraryGate()) as ReactElement<{
      workspaceId: number;
      role: string;
      initialLibraryPromise: Promise<unknown>;
    }>;

    expect(loadCreativeLibraryMock).toHaveBeenCalledTimes(1);
    expect(loadCreativeLibraryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        supabase: fakeSupabase,
        workspaceId: 12,
        role: "editor",
      }),
    );

    resolveLib({ kind: "ok", library: { role: "editor", items: [] } });
    await expect(element.props.initialLibraryPromise).resolves.toEqual({
      role: "editor",
      items: [],
    });
  });

  it("OverviewGate streams editorSpendPromise without awaiting for managers and redirects editors", async () => {
    let resolveRpc!: (v: unknown) => void;
    const rpc = vi.fn().mockReturnValue(new Promise((r) => { resolveRpc = r; }));
    currentWorkspaceMock.mockResolvedValue({
      supabase: { rpc },
      id: 5,
      role: "owner",
      userId: "user-owner",
    });

    const element = (await OverviewGate()) as ReactElement<{
      workspace: number;
      editorSpendPromise: Promise<unknown>;
    }>;

    expect(rpc).toHaveBeenCalledWith("get_editor_spend_summary", { p_workspace_id: 5 });
    expect(element.props.workspace).toBe(5);

    resolveRpc({
      data: {
        workspace_id: 5,
        date_from: "2026-11-26",
        date_to: "2026-12-25",
        monthly_editor_spend: 6000,
        editor_spend_currency: "USD",
        ad_currency: "USD",
        winning_units: 6,
        cost_per_winning_ad: 1000,
        status: "ok",
      },
      error: null,
    });
    await expect(element.props.editorSpendPromise).resolves.toMatchObject({
      workspace_id: 5,
      status: "ok",
      cost_per_winning_ad: 1000,
    });

    // Editor must redirect before rpc is ever invoked.
    rpc.mockClear();
    currentWorkspaceMock.mockResolvedValue({
      supabase: { rpc },
      id: 5,
      role: "editor",
      userId: "user-editor",
    });
    await expect(OverviewGate()).rejects.toThrow("REDIRECT:/my-performance");
    expect(rpc).not.toHaveBeenCalled();
  });
});
