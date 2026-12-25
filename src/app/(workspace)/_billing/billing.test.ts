import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatLibraryError } from "../_creative-library/model";
import { api } from "../_manage/shared";
import { saveLibraryCell } from "../_creative-library/api";
import { problem } from "../_manage/model";
import { fetchBilling, confirmSubscription, openPaymentPage, parseBilling, readCheckoutReturn, type CheckoutReturn, type VisiblePlan } from "./model";
import { BillingNotice, BillingSection, NewWorkspaceDialog, PlanCard } from "./view";

import { notifyPausedWrite, watchBillingRefresh } from "./refresh";

const plan: VisiblePlan = {
  enabled: true,
  access: "full",
  status: "trialing",
  trial_ends_at: "2026-12-27T12:00:00Z",
  current_period_end: null,
  cancel_at_period_end: false,
  can_manage: true,
  can_subscribe: true,
  has_portal: false,
  billed_in_other_workspace: false,
};

function notice(value: unknown, canManage = true, flags: { onSettings?: boolean; checkoutReturn?: CheckoutReturn } = {}) {
  return renderToStaticMarkup(createElement(BillingNotice, {
    state: parseBilling(value, canManage),
    workspaceId: 5,
    ...flags,
    now: Date.parse("2026-12-24T12:00:00Z"),
  }));
}

function card(overrides: Partial<VisiblePlan> = {}) {
  return renderToStaticMarkup(createElement(PlanCard, { plan: { ...plan, ...overrides }, workspaceId: 5 }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("billing visibility", () => {
  it("renders nothing when disabled or grandfathered", () => {
    expect(notice({ enabled: false, access: "full" })).toBe("");
    expect(notice({ ...plan, status: null })).toBe("");
  });

  it.each(["paused", "full"] as const)("keeps Editor privacy with %s access", (access) => {
    // Even if a stale manager payload comes back, the Editor view discards the details.
    const input = { ...plan, access };
    expect(parseBilling(input, false)).toEqual({ kind: "editor", access });
    const html = notice(input, false);
    expect(html).not.toMatch(/\$29|billing|upgrade|trial|invoice|checkout|dodo/i);
    if (access === "paused") {
      expect(html).toContain("This workspace is currently paused. Contact your workspace owner to resume access.");
    } else {
      expect(html).toBe("");
    }
  });

  it("uses access for the soft lock and shows trial time and a settings link when full", () => {
    const full = notice(plan);
    expect(full).toContain("3 days left");
    expect(full).toContain('href="/settings#billing"');
    expect(full).not.toContain("read-only");
    const paused = notice({ ...plan, status: "cancelled", access: "paused", has_portal: true });
    expect(paused).toContain("Your data is safe");
    expect(paused).toContain("read-only");
    expect(paused).toContain("Upgrade for $29/mo");
    expect(notice({ ...plan, status: "past_due" })).toBe("");
  });

  it("renders the locked plan copy and exactly four features", () => {
    const html = card();
    expect(html).toContain("Vayu Cloud — $29 / month");
    expect(html).toContain("Flat monthly plan. Unlimited access. Cancel anytime.");
    expect(html).toContain("3-day free trial · Unlimited access · No credit card required");
    expect(html.match(/<li>/g)).toHaveLength(4);
    expect(html).toContain("Unlimited workspaces &amp; editors</strong> — add your whole team with zero per-seat fees.");
    expect(html).toContain("Meta Ads API sync + CSV import</strong> — automated ad metrics, attribution, and creative thumbnails.");
    expect(html).toContain("AI auto-classification</strong> — automatically match ad sets to editors and products with AI.");
    expect(html).toContain("Managed hosting &amp; updates</strong> — zero Docker or DB maintenance on app.vayuagents.com.");
    expect(html).toContain("Upgrade for $29/mo");
  });

  it.each(["active", "cancelled"] as const)("only offers the portal for %s with a billing account", (status) => {
    expect(card({ status, has_portal: true })).toContain("Manage subscription");
    const withoutPortal = card({ status, billed_in_other_workspace: true });
    expect(withoutPortal).not.toMatch(/Manage subscription|Upgrade for/);
    expect(withoutPortal).toContain("covered by the plan for another workspace");
  });

  it.each([true, false])("offers resubscription in Settings for a paused cancelled plan (portal: %s)", (has_portal) => {
    const cancelled = { ...plan, status: "cancelled", access: "paused", has_portal } satisfies VisiblePlan;
    const html = renderToStaticMarkup(createElement(BillingSection, {
      plan: cancelled,
      workspaceId: 5,
      checkoutReturn: "none",
      refresh: vi.fn(),
    }));
    expect(html).toContain("Upgrade for $29/mo");
    expect(html).not.toContain("Manage subscription");
  });

  it("sends an Admin to the owner instead of offering an upgrade", () => {
    const admin = { ...plan, can_subscribe: false };
    const trial = notice(admin);
    expect(trial).toContain("3 days left");
    expect(trial).not.toContain("Upgrade");
    const paused = notice({ ...admin, status: "expired", access: "paused" });
    expect(paused).toContain("Only the workspace owner can upgrade");
    expect(paused).not.toContain("<button");
    expect(card({ can_subscribe: false, status: "active" })).not.toContain("Only the workspace owner");
  });

  it("labels paused cancellations as ended while full access keeps the cancellation date", () => {
    const markup = (access: VisiblePlan["access"]) => renderToStaticMarkup(createElement(BillingSection, {
      plan: { ...plan, status: "cancelled", access, current_period_end: "2026-12-23T12:00:00Z" },
      workspaceId: 5,
      checkoutReturn: "none",
      refresh: vi.fn(),
    }));
    expect(markup("paused")).toContain(">Cancelled<");
    expect(markup("paused")).not.toContain("Cancels on");
    expect(markup("full")).toContain("Cancels on Dec 23, 2026");
  });

  it("uses the portal for past-due plans with an account and gives payer guidance otherwise", () => {
    const withPortal = card({ status: "past_due", has_portal: true });
    expect(withPortal).toContain("Manage subscription");
    expect(withPortal).not.toContain("Upgrade for");
    const withoutPortal = card({ status: "past_due", billed_in_other_workspace: true, can_subscribe: false });
    expect(withoutPortal).toContain("Ask the person who pays for the plan");
    expect(withoutPortal).toContain("covered by the plan for another workspace");
    expect(withoutPortal).not.toMatch(/Upgrade for|Manage subscription/);
  });

  it("directs the owner of a covered paid workspace to the workspace holding the plan, and keeps non-paying owner guidance clear", () => {
    for (const status of ["past_due", "active"] as const) {
      const html = card({ status, access: status === "past_due" ? "paused" : "full", billed_in_other_workspace: true });
      expect(html).toContain("Open Settings → Billing in the workspace that holds the plan");
      expect(html).toContain("If another owner pays for the plan, ask them to update it there.");
      expect(html).not.toContain("Ask the person who pays");
      const payerHtml = card({
        status,
        access: status === "past_due" ? "paused" : "full",
        billed_in_other_workspace: true,
        has_portal: true,
      });
      expect(payerHtml).not.toContain("If another owner pays for the plan");
    }
    const cancelledFull = card({ status: "cancelled", access: "full", billed_in_other_workspace: true });
    expect(cancelledFull).toContain("Open Settings → Billing in the workspace that holds the plan");
    expect(cancelledFull).not.toContain("If another owner pays");
    for (const overrides of [
      { status: "trialing" as const, access: "full" as const },
      { status: "expired" as const, access: "paused" as const },
      { status: "cancelled" as const, access: "paused" as const },
    ]) {
      const html = card({ ...overrides, billed_in_other_workspace: true });
      expect(html).toContain("Upgrade for $29/mo");
      expect(html).not.toContain("Open Settings → Billing in the workspace that holds the plan");
    }
  });

  it("focuses the workspace name input on open in NewWorkspaceDialog", () => {
    const viewSource = readFileSync(new URL("./view.tsx", import.meta.url), "utf8");
    const formSource = readFileSync(new URL("../../onboarding/self-serve.tsx", import.meta.url), "utf8");
    expect(viewSource).toContain("onOpenAutoFocus");
    expect(viewSource).toContain("inputRef.current?.focus()");
    expect(viewSource).toContain("<SelfServeForm inputRef={inputRef}");
    expect(formSource).toContain("<Input ref={inputRef}");
  });

  it.each(["expired", "active", "past_due", "cancelled"] as const)("hides the trial badge when %s", (status) => {
    expect(card({ status })).not.toContain("No credit card required");
    expect(card({ access: "paused" })).not.toContain("No credit card required");
  });

  it("hides upgrade actions during a checkout return and keeps one plan card in Settings", () => {
    expect(notice(plan, true, { checkoutReturn: "confirm" })).not.toContain("Upgrade ($29/mo)");
    const paused = { ...plan, status: "expired", access: "paused" };
    expect(notice(paused, true, { checkoutReturn: "confirm" })).not.toContain("Upgrade for");
    const settings = notice(paused, true, { onSettings: true });
    expect(settings).toContain("Your data is safe");
    expect(settings).not.toContain("Vayu Cloud");
  });

  it("only shows the workspace creation trigger to an owner", () => {
    const trigger = (role: "owner" | "admin" | "editor") =>
      renderToStaticMarkup(createElement(NewWorkspaceDialog, { role }));
    expect(trigger("owner")).toContain("New workspace");
    expect(trigger("admin")).toBe("");
    expect(trigger("editor")).toBe("");
  });

  it("formats a 402 without exposing billing details", () => {
    const error = { code: "billing_required", message: "Sensitive billing details" };
    for (const formatted of [problem(402, error), formatLibraryError(402, error)]) {
      expect(formatted).toMatch(/workspace is currently paused/i);
      expect(formatted).not.toMatch(/billing|plan|upgrade|trial/i);
    }
  });

  it("handles promo free access: hides top banner until <= 14 days and updates Settings copy", () => {
    const promoFar: VisiblePlan = {
      ...plan,
      trial_source: "promo",
      trial_ends_at: "2027-12-24T12:00:00Z", // 365 days after 2026-12-24
    };
    const promo15Days: VisiblePlan = {
      ...plan,
      trial_source: "promo",
      trial_ends_at: "2027-01-08T12:00:01Z", // > 14 days
    };
    const promo14Days: VisiblePlan = {
      ...plan,
      trial_source: "promo",
      trial_ends_at: "2027-01-07T12:00:00Z", // exactly 14 days
    };

    expect(parseBilling(promoFar, false)).toEqual({ kind: "editor", access: "full" });
    expect(notice(promoFar)).toBe("");
    expect(notice(promo15Days)).toBe("");

    const nearBanner = notice(promo14Days);
    expect(nearBanner).toContain("Vayu Cloud free access");
    expect(nearBanner).toContain("14 days left");
    expect(nearBanner).toContain('href="/settings#billing"');

    const sectionHtml = renderToStaticMarkup(createElement(BillingSection, {
      plan: promoFar,
      workspaceId: 5,
      checkoutReturn: "none",
      refresh: vi.fn(),
    }));
    expect(sectionHtml).toContain("Vayu Cloud — Free access");
    expect(sectionHtml).toContain("Free until Dec 24, 2027 — no credit card needed.");
    expect(sectionHtml).toContain("starts $29/mo billing immediately and does not add onto your remaining free days");
    expect(sectionHtml).not.toContain("3-day free trial");
    expect(sectionHtml).not.toMatch(/Vayu Pro/i);
  });
});

describe("billing requests", () => {
  it.each(["checkout", "portal"] as const)("posts an empty JSON object for %s", async (action) => {
    const url = "https://payments.example/session";
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ [`${action}_url`]: url }));
    vi.stubGlobal("fetch", fetchMock);
    const signal = new AbortController().signal;
    await expect(openPaymentPage(5, action, signal)).resolves.toEqual({ kind: "redirect", url });
    expect(fetchMock).toHaveBeenCalledWith(`/api/workspaces/5/billing/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal,
    });
  });

  it.each(["http://example.com", "javascript:alert(1)", "https://", "https://user@example.com"])(
    "rejects an unsafe payment URL (%s)", async (checkout_url) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ checkout_url })));
      await expect(openPaymentPage(5, "checkout", new AbortController().signal))
        .resolves.toMatchObject({ kind: "error" });
    },
  );

  it.each(["checkout", "portal"] as const)("explains lost owner access on a 403 from %s", async (action) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 403 })));
    await expect(openPaymentPage(5, action, new AbortController().signal)).resolves.toEqual({
      kind: "error",
      message: "Only the workspace owner can manage billing.",
    });
  });

  it("distinguishes existing subscriptions from provider and network errors", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { reason: "already_subscribed" } }, { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    const open = () => openPaymentPage(5, "checkout", new AbortController().signal);
    await expect(open()).resolves.toEqual({ kind: "already_subscribed" });
    await expect(open()).resolves.toMatchObject({ message: expect.stringContaining("payment provider") });
    await expect(open()).resolves.toMatchObject({ message: expect.stringContaining("temporarily unavailable") });
    await expect(open()).resolves.toMatchObject({ message: expect.stringContaining("Check your connection") });
  });

  it("requests the supplied workspace and retains the server's access value", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ enabled: true, access: "paused" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchBilling(42, false, new AbortController().signal))
      .resolves.toEqual({ kind: "editor", access: "paused" });
    expect(fetchMock).toHaveBeenCalledWith("/api/workspaces/42/billing", expect.objectContaining({ cache: "no-store" }));
  });
});

describe("checkout return", () => {
  it("shows confirmation in progress until active", () => {
    const html = (state: VisiblePlan) => renderToStaticMarkup(createElement(BillingSection, {
      plan: state,
      workspaceId: 5,
      checkoutReturn: "confirm",
      refresh: vi.fn(),
    }));
    expect(html(plan)).toContain("Confirming your subscription");
    expect(html(plan)).not.toMatch(/Your subscription is active|Upgrade for|Manage subscription/);
    expect(html({ ...plan, status: "active" })).toContain("Your subscription is active");
  });

  it.each(["failed", "CANCELLED", "Failed", "EXPIRED"])("allows a new checkout after an incomplete payment hint (%s)", (status) => {
    const checkoutReturn = readCheckoutReturn(new URLSearchParams({ billing: "returned", status }));
    const html = renderToStaticMarkup(createElement(BillingSection, {
      plan,
      workspaceId: 5,
      checkoutReturn,
      refresh: vi.fn(),
    }));
    expect(checkoutReturn).toBe("incomplete");
    expect(html).toContain("Payment wasn&#x27;t completed. You can try again below.");
    expect(html).toContain("Upgrade for $29/mo");
    expect(html).not.toMatch(/Confirming your subscription|Your subscription is active/);
    expect(notice(plan, true, { checkoutReturn })).toContain("Upgrade ($29/mo)");
  });

  it.each([
    { ...plan, can_subscribe: false },
    { ...plan, status: "past_due" as const },
    { ...plan, status: "past_due" as const, has_portal: true },
  ])("omits retry instructions when checkout is unavailable ($status, portal: $has_portal)", (state) => {
    const html = renderToStaticMarkup(createElement(BillingSection, {
      plan: state,
      workspaceId: 5,
      checkoutReturn: "incomplete",
      refresh: vi.fn(),
    }));
    expect(html).toContain("Payment wasn&#x27;t completed.");
    expect(html).not.toMatch(/try again below|Upgrade for/);
  });

  it.each(["", "success", "succeeded", "unknown"])("requires API confirmation for return status %j", (status) => {
    const params = new URLSearchParams({ billing: "returned" });
    if (status) params.set("status", status);
    expect(readCheckoutReturn(params)).toBe("confirm");
    expect(readCheckoutReturn(new URLSearchParams({ status: "failed" }))).toBe("none");
  });

  it("polls through a transient error and stops on server-confirmed active status", async () => {
    vi.useFakeTimers();
    const read = vi.fn()
      .mockRejectedValueOnce(new Error("temporary error"))
      .mockResolvedValueOnce(parseBilling(plan, true))
      .mockResolvedValueOnce(parseBilling({ ...plan, status: "active" }, true));
    const result = confirmSubscription(read, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(result).resolves.toBe("confirmed");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("times out after ten attempts and stops on cancellation", async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValue(parseBilling(plan, true));
    const result = confirmSubscription(read, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(result).resolves.toBe("timeout");
    expect(read).toHaveBeenCalledTimes(10);
    const abort = new AbortController();
    const cancelled = confirmSubscription(read, abort.signal);
    abort.abort();
    await expect(cancelled).resolves.toBe("cancelled");
    expect(vi.getTimerCount()).toBe(0);
    expect(read).toHaveBeenCalledTimes(10);
  });
});

describe("billing refresh", () => {
  it("coalesces blocked writes during a billing read into one immediate follow-up", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
    const watcher = watchBillingRefresh(new EventTarget(), 42, true, read);
    try {
      await vi.advanceTimersByTimeAsync(0);
      notifyPausedWrite("/api/workspaces/42/links");
      notifyPausedWrite("/api/workspaces/42/links");
      expect(read).toHaveBeenCalledTimes(1);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      watcher.dispose();
    }
  });

  it("throttles focus refreshes, retries failed reads, and removes listeners on cleanup", async () => {
    vi.useFakeTimers();
    const target = new EventTarget();
    const read = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const watcher = watchBillingRefresh(target, 42, true, read);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    target.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    watcher.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_000);
    target.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(3);
    watcher.dispose();
    await vi.advanceTimersByTimeAsync(3_000);
    target.dispatchEvent(new Event("focus"));
    expect(notifyPausedWrite("/api/workspaces/42/links")).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each([true, false])("refreshes on a 402 write and uses role-appropriate copy (manager: %s)", async (canManage) => {
    const read = vi.fn().mockResolvedValue(undefined);
    const watcher = watchBillingRefresh(new EventTarget(), 42, canManage, read);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      error: { code: "billing_required" },
    }, { status: 402 })));
    try {
      await Promise.resolve();
      await Promise.resolve();
      const message = canManage ? /Open Settings → Billing/ : /Contact your workspace owner/;
      await expect(api("/api/workspaces/42/links", "POST", {})).rejects.toThrow(message);
      await expect(saveLibraryCell("/api/workspaces/42", { ad_id: 1, column_id: 2, value: null }))
        .rejects.toThrow(message);
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      watcher.dispose();
    }
  });
});
