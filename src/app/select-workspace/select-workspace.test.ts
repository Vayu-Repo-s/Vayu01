import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveRequest } from "@/lib/request-lifecycle";

const getClaims = vi.hoisted(() => vi.fn());
const listMyWorkspaces = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error("REDIRECT:" + url);
  },
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getClaims } }),
}));
vi.mock("@/lib/workspaces/selection", () => ({ listMyWorkspaces }));

import {
  SELECT_WORKSPACE_NETWORK_ERROR,
  SELECT_WORKSPACE_NOT_FOUND_ERROR,
  WorkspaceChooser,
  chooseWorkspace,
  startWorkspaceChoice,
} from "./chooser";
import { SelectWorkspaceGate } from "./gate";

describe("/select-workspace gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getClaims.mockResolvedValue({
      data: { claims: { sub: "user-1", email: "member@example.com" } },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("redirects unauthenticated users to /login?next=/select-workspace", async () => {
    getClaims.mockResolvedValue({ data: null });
    await expect(SelectWorkspaceGate()).rejects.toThrow(
      "REDIRECT:/login?next=/select-workspace",
    );
  });

  it("renders a clean error card with Try again and Sign out when listing fails", async () => {
    listMyWorkspaces.mockResolvedValue({ kind: "error" });
    const html = renderToStaticMarkup(await SelectWorkspaceGate());
    expect(html).toContain("Choose a workspace");
    expect(html).toContain('role="alert"');
    expect(html).toContain("Could not load your workspaces. Please try again.");
    expect(html).toContain('href="/select-workspace"');
    expect(html).toContain("Try again");
    expect(html).toContain("member@example.com");
    expect(html).toContain("Sign out");
    expect(html).not.toContain('name="next"');
  });

  it("redirects users with 0 workspaces to /onboarding", async () => {
    listMyWorkspaces.mockResolvedValue({ kind: "ok", workspaces: [] });
    await expect(SelectWorkspaceGate()).rejects.toThrow("REDIRECT:/onboarding");
  });

  it("redirects users with 1 workspace to /", async () => {
    listMyWorkspaces.mockResolvedValue({
      kind: "ok",
      workspaces: [{ id: 1, name: "Solo Studio", role: "owner" }],
    });
    await expect(SelectWorkspaceGate()).rejects.toThrow("REDIRECT:/");
  });

  it("renders the chooser with role labels, wrapping, email, and Sign out for 2+ workspaces", async () => {
    const longName = "VeryLongUnbrokenWorkspaceNameForMobileOverflowTestingStudio";
    listMyWorkspaces.mockResolvedValue({
      kind: "ok",
      workspaces: [
        { id: 1, name: longName, role: "owner" },
        { id: 2, name: "Ops Team", role: "admin" },
        { id: 3, name: "Edit Bench", role: "editor" },
      ],
    });
    const html = renderToStaticMarkup(await SelectWorkspaceGate());
    expect(html).toContain("Choose a workspace");
    expect(html).toContain("Select the workspace you want to open.");
    expect(html).toContain(longName);
    expect(html).toContain("wrap-anywhere");
    expect(html).toContain("Primary Admin");
    expect(html).toContain("Admin");
    expect(html).toContain("Editor");
    expect(html).toContain("member@example.com");
    expect(html).toContain("Sign out");
    expect(html).not.toContain('name="next"');
  });

  it("renders workspace buttons cleanly via WorkspaceChooser", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceChooser, {
        initialWorkspaces: [
          { id: 1, name: "Alpha", role: "owner" },
          { id: 2, name: "Beta", role: "editor" },
        ],
      }),
    );
    expect(html).toContain('aria-label="Your workspaces"');
    expect(html).toContain("Alpha");
    expect(html).toContain("Primary Admin");
    expect(html).toContain("Beta");
    expect(html).toContain("Editor");
  });
});

describe("chooseWorkspace and startWorkspaceChoice", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("handles ok (manager and editor), unauthorized, not_found, error, and network failure via submitWorkspaceSelection", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const signal = new AbortController().signal;

    fetchMock.mockResolvedValueOnce(
      Response.json({ workspace_id: 1, role: "owner" }, { status: 200 }),
    );
    await expect(chooseWorkspace(1, signal)).resolves.toEqual({
      kind: "navigate",
      destination: "/",
      replace: false,
    });

    fetchMock.mockResolvedValueOnce(
      Response.json({ workspace_id: 2, role: "editor" }, { status: 200 }),
    );
    await expect(chooseWorkspace(2, signal)).resolves.toEqual({
      kind: "navigate",
      destination: "/my-performance",
      replace: false,
    });

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(chooseWorkspace(2, signal)).resolves.toEqual({
      kind: "navigate",
      destination: "/login",
      replace: true,
    });

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(chooseWorkspace(2, signal)).resolves.toEqual({
      kind: "not_found",
      message: SELECT_WORKSPACE_NOT_FOUND_ERROR,
      refresh: true,
    });

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(chooseWorkspace(2, signal)).resolves.toEqual({
      kind: "error",
      message: "Could not switch workspaces. Please try again.",
    });

    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const networkOutcome = await chooseWorkspace(2, signal);
    expect(networkOutcome).toEqual({
      kind: "error",
      message: SELECT_WORKSPACE_NETWORK_ERROR,
    });
    expect(JSON.stringify(networkOutcome)).not.toContain("Failed to fetch");
  });

  it("returns aborted when the request signal is aborted before resolving or rejecting", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      chooseWorkspace(1, controller.signal, async () => {
        throw new DOMException("Aborted", "AbortError");
      }),
    ).resolves.toEqual({ kind: "aborted" });

    await expect(
      chooseWorkspace(1, controller.signal, async () => ({
        kind: "ok",
        workspaceId: 1,
        role: "owner",
        destination: "/",
      })),
    ).resolves.toEqual({ kind: "aborted" });
  });

  it("blocks double-clicks while switching, keeps pending state on ok, and refreshes on not_found", async () => {
    const inFlightRef: { current: ActiveRequest | null } = { current: null };
    const setOpeningId = vi.fn();
    const setError = vi.fn();
    const onNavigate = vi.fn();
    const onRefresh = vi.fn();

    let resolveFirst!: (value: {
      kind: "ok";
      workspaceId: number;
      role: "editor";
      destination: "/my-performance";
    }) => void;
    const submit = vi.fn(
      () =>
        new Promise<{
          kind: "ok";
          workspaceId: number;
          role: "editor";
          destination: "/my-performance";
        }>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const first = startWorkspaceChoice({
      workspaceId: 9,
      inFlightRef,
      setOpeningId,
      setError,
      onNavigate,
      onRefresh,
      submit,
    });
    const second = startWorkspaceChoice({
      workspaceId: 10,
      inFlightRef,
      setOpeningId,
      setError,
      onNavigate,
      onRefresh,
      submit,
    });

    await expect(second).resolves.toBe("ignored");
    expect(submit).toHaveBeenCalledTimes(1);
    expect(setOpeningId).toHaveBeenCalledWith(9);

    resolveFirst({
      kind: "ok",
      workspaceId: 9,
      role: "editor",
      destination: "/my-performance",
    });
    await expect(first).resolves.toEqual({
      kind: "navigate",
      destination: "/my-performance",
      replace: false,
    });
    expect(onNavigate).toHaveBeenCalledWith("/my-performance", false);
    // Keeps disabled/pending state during full navigation.
    expect(setOpeningId).not.toHaveBeenCalledWith(null);

    inFlightRef.current = null;
    const notFound = await startWorkspaceChoice({
      workspaceId: 10,
      inFlightRef,
      setOpeningId,
      setError,
      onNavigate,
      onRefresh,
      submit: async () => ({ kind: "not_found" }),
    });
    expect(notFound).toEqual({
      kind: "not_found",
      message: SELECT_WORKSPACE_NOT_FOUND_ERROR,
      refresh: true,
    });
    expect(setOpeningId).toHaveBeenLastCalledWith(null);
    expect(setError).toHaveBeenLastCalledWith(SELECT_WORKSPACE_NOT_FOUND_ERROR);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(inFlightRef.current).toBeNull();
  });
});
