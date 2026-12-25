import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaimView } from "./claim-view";
import {
  claimNextPath,
  claimPromoCode,
  clearClaimedPromo,
  formatPromoDuration,
  promoUnavailableCopy,
} from "./model";

const signal = new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

describe("/claim/[code] model", () => {
  it("formats promo durations with Vayu Cloud branding (never Vayu Pro)", () => {
    expect(formatPromoDuration(365)).toBe("12 months free Vayu Cloud");
    expect(formatPromoDuration(1)).toBe("1 day free Vayu Cloud");
    expect(formatPromoDuration(30)).toBe("30 days free Vayu Cloud");
    expect(formatPromoDuration(365)).not.toMatch(/Vayu Pro/i);
  });

  it("builds signed-in and signed-out claim redirect paths", () => {
    expect(claimNextPath("partner-12mo", true)).toBe("/onboarding");
    expect(claimNextPath("partner-12mo", false)).toBe("/login?next=/claim/partner-12mo");
    expect(claimNextPath("code with space", false)).toBe("/login?next=/claim/code%20with%20space");
  });

  it("handles POST /api/promo/claim success and error statuses", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ free_days: 365 }, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ error: { reason: "invalid" } }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ error: { reason: "expired" } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ error: { reason: "exhausted" } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ error: { reason: "revoked" } }, { status: 409 }))
      .mockResolvedValueOnce(
        Response.json(
          { error: { reason: "promo_throttled", retry_after_seconds: 900 } },
          { status: 429, headers: { "Retry-After": "900" } },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(claimPromoCode("partner-12mo", signal)).resolves.toEqual({ kind: "ok", freeDays: 365 });
    expect(fetchMock).toHaveBeenCalledWith("/api/promo/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "partner-12mo" }),
      signal,
    });

    await expect(claimPromoCode("bad-code", signal)).resolves.toEqual({
      kind: "unavailable",
      reason: "invalid",
      message: promoUnavailableCopy("invalid"),
    });
    await expect(claimPromoCode("old-code", signal)).resolves.toEqual({
      kind: "unavailable",
      reason: "expired",
      message: promoUnavailableCopy("expired"),
    });
    await expect(claimPromoCode("used-code", signal)).resolves.toEqual({
      kind: "unavailable",
      reason: "exhausted",
      message: promoUnavailableCopy("exhausted"),
    });
    await expect(claimPromoCode("revoked-code", signal)).resolves.toEqual({
      kind: "unavailable",
      reason: "revoked",
      message: promoUnavailableCopy("revoked"),
    });
    await expect(claimPromoCode("throttled-code", signal)).resolves.toEqual({
      kind: "throttled",
      message: "Too many invite attempts. Please try again in 15 minutes.",
    });
    await expect(claimPromoCode("err-code", signal)).resolves.toMatchObject({ kind: "error" });
    await expect(claimPromoCode("net-code", signal)).resolves.toMatchObject({
      kind: "error",
      message: expect.stringContaining("Check your connection"),
    });
  });

  it("handles DELETE /api/promo/claim", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ cleared: true }, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(clearClaimedPromo(signal)).resolves.toEqual({ kind: "ok" });
    expect(fetchMock).toHaveBeenCalledWith("/api/promo/claim", { method: "DELETE", signal });
    await expect(clearClaimedPromo(signal)).resolves.toMatchObject({ kind: "error" });
  });
});

describe("ClaimView markup", () => {
  it("renders available 365-day offer for signed-out and signed-in visitors", () => {
    const signedOut = renderToStaticMarkup(
      createElement(ClaimView, {
        code: "partner-12mo",
        offer: { kind: "available", freeDays: 365 },
        email: null,
      }),
    );
    expect(signedOut).toContain("12 months free Vayu Cloud");
    expect(signedOut).toContain("no credit card required");
    expect(signedOut).toContain("Claim offer &amp; sign up");
    expect(signedOut).not.toContain("Sign out");
    expect(signedOut).not.toMatch(/Vayu Pro/i);

    const signedIn = renderToStaticMarkup(
      createElement(ClaimView, {
        code: "partner-12mo",
        offer: { kind: "available", freeDays: 365 },
        email: "founder@example.com",
      }),
    );
    expect(signedIn).toContain("Claim &amp; continue to setup");
    expect(signedIn).toContain("founder@example.com");
    expect(signedIn).toContain("Sign out");
  });

  it.each(["invalid", "expired", "exhausted", "revoked"] as const)(
    "renders friendly unavailable state for %s with /login link",
    (reason) => {
      const html = renderToStaticMarkup(
        createElement(ClaimView, {
          code: "secret-code-123",
          offer: { kind: "unavailable", reason },
          email: null,
        }),
      );
      expect(html).toContain("Invite unavailable");
      expect(html).toContain('href="/login"');
      expect(html).not.toContain("secret-code-123");
    },
  );

  it("renders throttled and error states with /login link", () => {
    const throttled = renderToStaticMarkup(
      createElement(ClaimView, { code: "code-1234", offer: { kind: "throttled" }, email: null }),
    );
    expect(throttled).toContain("Too many attempts");
    expect(throttled).toContain('href="/login"');

    const errored = renderToStaticMarkup(
      createElement(ClaimView, { code: "code-1234", offer: { kind: "error" }, email: null }),
    );
    expect(errored).toContain("Could not check invite");
    expect(errored).toContain("Try again");
    expect(errored).toContain('href="/login"');
  });
});
