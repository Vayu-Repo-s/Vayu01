import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WalkthroughBanner } from "./walkthrough-banner";
import {
  fetchWalkthrough,
  firstIncompleteStep,
  patchWalkthrough,
  toggleWalkthroughStep,
  WALKTHROUGH_NETWORK_ERROR_MESSAGE,
  WALKTHROUGH_STEPS,
  WalkthroughApiError,
  walkthroughErrorMessage,
  walkthroughStepMeta,
  type Walkthrough,
} from "./walkthrough.model";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const managerState = (overrides: Partial<Walkthrough> = {}): Walkthrough => ({
  role: "owner",
  status: "active",
  completed_steps: [],
  available_steps: [...WALKTHROUGH_STEPS.owner],
  updated_at: null,
  ...overrides,
});

const editorState = (overrides: Partial<Walkthrough> = {}): Walkthrough => ({
  role: "editor",
  status: "active",
  completed_steps: [],
  available_steps: [...WALKTHROUGH_STEPS.editor],
  updated_at: null,
  ...overrides,
});

describe("walkthrough model and privacy", () => {
  it("keeps manager steps pointed at manager routes and editor steps strictly non-financial", () => {
    expect(WALKTHROUGH_STEPS.owner.map((s) => walkthroughStepMeta("owner", s).href)).toEqual([
      "/settings",
      "/team",
      "/assign",
      "/creative-library",
    ]);

    const editorHtml = renderToStaticMarkup(
      createElement(WalkthroughBanner, {
        walkthrough: editorState({ completed_steps: ["view_performance"] }),
        busy: false,
        error: null,
        onToggleStep: vi.fn(),
        onDismiss: vi.fn(),
        onRestart: vi.fn(),
      }),
    );
    expect(editorHtml).toContain("/my-performance");
    expect(editorHtml).toContain("/creative-library");
    expect(editorHtml).toContain("See your scores, videos, and feedback.");
    expect(editorHtml).not.toContain("rankings");
    expect(editorHtml).toContain("1 / 3 done");
    expect(editorHtml).toContain("Restart");
    expect(editorHtml).toContain("Dismiss");
    expect(editorHtml).not.toMatch(/\/assign|\/team|\/settings|\/editors|\/connect-ad/);
    expect(editorHtml.toLowerCase()).not.toMatch(
      /\b(spend|revenue|roas|cpa|purchase|purchases|meta|csv|ads manager)\b/,
    );
  });

  it("builds full-replacement PATCH payloads and marks completed when all steps are done", () => {
    const partial = toggleWalkthroughStep(
      managerState({ completed_steps: ["connect_data"] }),
      "add_editors",
    );
    expect(partial).toEqual({
      patch: { completed_steps: ["connect_data", "add_editors"] },
      completedNow: false,
      newlyDone: true,
    });

    const finished = toggleWalkthroughStep(
      editorState({ completed_steps: ["view_performance", "explore_library"] }),
      "manage_tags",
    );
    expect(finished).toEqual({
      patch: {
        completed_steps: ["view_performance", "explore_library", "manage_tags"],
        status: "completed",
      },
      completedNow: true,
      newlyDone: true,
    });

    const reopened = toggleWalkthroughStep(
      editorState({
        status: "completed",
        completed_steps: ["view_performance", "explore_library", "manage_tags"],
      }),
      "manage_tags",
    );
    expect(reopened).toEqual({
      patch: {
        completed_steps: ["view_performance", "explore_library"],
        status: "active",
      },
      completedNow: false,
      newlyDone: false,
    });

    expect(firstIncompleteStep(editorState({ completed_steps: ["view_performance"] }))).toBe(
      "explore_library",
    );
  });

  it("hides the banner when dismissed or completed and omits Restart at 0 done", () => {
    expect(
      renderToStaticMarkup(
        createElement(WalkthroughBanner, {
          walkthrough: managerState({ status: "dismissed" }),
          busy: false,
          error: null,
          onToggleStep: vi.fn(),
          onDismiss: vi.fn(),
          onRestart: vi.fn(),
        }),
      ),
    ).toBe("");

    const zeroDone = renderToStaticMarkup(
      createElement(WalkthroughBanner, {
        walkthrough: managerState(),
        busy: false,
        error: null,
        onToggleStep: vi.fn(),
        onDismiss: vi.fn(),
        onRestart: vi.fn(),
      }),
    );
    expect(zeroDone).toContain("0 / 4 done");
    expect(zeroDone).not.toContain("Restart");
  });

  it("fetches and patches walkthrough state with schema checks", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(editorState()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(editorState({ completed_steps: ["view_performance"], updated_at: "2026-12-23T10:00:00Z" })),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const loaded = await fetchWalkthrough(7);
    expect(loaded.available_steps).toEqual([...WALKTHROUGH_STEPS.editor]);

    const saved = await patchWalkthrough({
      workspaceId: 7,
      role: "editor",
      patch: { completed_steps: ["view_performance"] },
    });
    expect(saved.completed_steps).toEqual(["view_performance"]);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/workspaces/7/walkthrough",
      expect.objectContaining({
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ completed_steps: ["view_performance"] }),
      }),
    );
  });

  it("rejects mismatched role steps in patchWalkthrough before sending", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      patchWalkthrough({
        workspaceId: 7,
        role: "editor",
        patch: { completed_steps: ["assign_ads"] },
      }),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps walkthrough network and abort errors to friendly copy without raw Failed to fetch", () => {
    expect(walkthroughErrorMessage(new TypeError("Failed to fetch"))).toBe(
      WALKTHROUGH_NETWORK_ERROR_MESSAGE,
    );
    const abort = new Error("The operation was aborted.");
    abort.name = "AbortError";
    expect(walkthroughErrorMessage(abort)).toBe(WALKTHROUGH_NETWORK_ERROR_MESSAGE);
    expect(walkthroughErrorMessage(new Error("Failed to fetch"))).toBe(
      "Could not save the walkthrough.",
    );
    expect(walkthroughErrorMessage(new WalkthroughApiError("Server busy", 503))).toBe(
      "Server busy",
    );
  });
});
