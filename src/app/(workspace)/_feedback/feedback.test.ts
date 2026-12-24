import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FeedbackApiError,
  FEEDBACK_MESSAGE_MAX,
  feedbackCharCount,
  feedbackErrorMessage,
  NETWORK_ERROR_MESSAGE,
  parseFeedbackError,
  shouldRestoreFeedbackFocus,
  submitFeedback,
  validateFeedbackDraft,
} from "./feedback.model";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("feedback validation", () => {
  it("accepts valid bug, feature, and general feedback with trimmed text and route", () => {
    for (const kind of ["bug", "feature", "general"] as const) {
      const result = validateFeedbackDraft({
        kind,
        message: "  Clear reproducible note  ",
        route: "/creative-library",
      });
      expect(result).toEqual({
        kind: "ok",
        data: { kind, message: "Clear reproducible note", route: "/creative-library" },
      });
    }
  });

  it("enforces min 5 and max 2000 Unicode code points after trimming", () => {
    expect(validateFeedbackDraft({ kind: "bug", message: "  hi  " }).kind).toBe("error");
    expect(validateFeedbackDraft({ kind: "bug", message: "12345" }).kind).toBe("ok");
    expect(feedbackCharCount("  😀😀😀😀😀  ")).toBe(5);
    expect(validateFeedbackDraft({ kind: "feature", message: "😀".repeat(5) }).kind).toBe("ok");
    expect(
      validateFeedbackDraft({ kind: "general", message: "a".repeat(FEEDBACK_MESSAGE_MAX + 1) }).kind,
    ).toBe("error");
    expect(validateFeedbackDraft({ kind: "bug", message: "hello\u0000world" }).kind).toBe("error");
  });
});

describe("feedback API and 429 handling", () => {
  it("formats 401, 403, 429 feedback_throttled with Retry-After, and fallback errors", () => {
    expect(parseFeedbackError(401, null, null)).toBe("Your session expired. Sign in again.");
    expect(parseFeedbackError(403, null, null)).toBe("You no longer have access to this workspace.");
    expect(
      parseFeedbackError(429, { error: { reason: "feedback_throttled" } }, "90"),
    ).toBe("You've sent a lot of feedback. Try again in 1 minute 30 seconds.");
    expect(
      parseFeedbackError(429, { error: { reason: "feedback_throttled" } }, null),
    ).toBe("You've sent a lot of feedback. Wait a few minutes and try again.");
    expect(parseFeedbackError(500, {}, null)).toBe("Could not send your feedback. Please try again.");
  });

  it("POSTs JSON to /api/workspaces/:id/feedback and validates the 201 receipt", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 12, kind: "bug", created_at: "2026-12-23T10:00:00Z" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const receipt = await submitFeedback({
      workspaceId: 7,
      input: { kind: "bug", message: "Filter chip wraps oddly on mobile", route: "/creative-library" },
    });
    expect(receipt).toEqual({ id: 12, kind: "bug", created_at: "2026-12-23T10:00:00Z" });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/workspaces/7/feedback",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "bug",
          message: "Filter chip wraps oddly on mobile",
          route: "/creative-library",
        }),
      }),
    );
  });

  it("surfaces FeedbackApiError with reason and wait copy on 429", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { code: "throttled", reason: "feedback_throttled" } }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "45" },
        }),
      ),
    );

    await expect(
      submitFeedback({
        workspaceId: 7,
        input: { kind: "feature", message: "Keyboard shortcut for tags", route: "/creative-library" },
      }),
    ).rejects.toMatchObject({
      name: FeedbackApiError.name,
      status: 429,
      reason: "feedback_throttled",
      message: "You've sent a lot of feedback. Try again in 45 seconds.",
    });
  });

  it("rejects malformed 201 receipts", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 201 })),
    );
    await expect(
      submitFeedback({
        workspaceId: 7,
        input: { kind: "general", message: "Loving the new layout", route: "/" },
      }),
    ).rejects.toThrow("Could not confirm your feedback was saved.");
  });

  it("maps network and abort failures to a friendly message and never raw Failed to fetch", () => {
    expect(feedbackErrorMessage(new TypeError("Failed to fetch"))).toBe(NETWORK_ERROR_MESSAGE);
    const abort = new Error("The operation was aborted.");
    abort.name = "AbortError";
    expect(feedbackErrorMessage(abort)).toBe(NETWORK_ERROR_MESSAGE);
    expect(feedbackErrorMessage(new Error("Failed to fetch"))).toBe(
      "Could not send your feedback. Please try again.",
    );
    expect(feedbackErrorMessage(new FeedbackApiError("Rate limited", 429, "feedback_throttled"))).toBe(
      "Rate limited",
    );
    expect(feedbackErrorMessage("unexpected")).toBe("Could not send your feedback. Please try again.");
  });

  it("restores textarea focus only after submitting finishes with an error", () => {
    expect(shouldRestoreFeedbackFocus({ submitting: true, error: "Boom", pending: true })).toBe(false);
    expect(shouldRestoreFeedbackFocus({ submitting: false, error: null, pending: true })).toBe(false);
    expect(shouldRestoreFeedbackFocus({ submitting: false, error: "Boom", pending: false })).toBe(false);
    expect(shouldRestoreFeedbackFocus({ submitting: false, error: "Boom", pending: true })).toBe(true);
  });
});
