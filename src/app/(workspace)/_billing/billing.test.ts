import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatLibraryError } from "../_creative-library/model";
import { api } from "../_manage/shared";
import { saveLibraryCell } from "../_creative-library/api";
import { problem } from "../_manage/model";
import { fetchBilling, confirmSubscription, openPaymentPage, parseBilling, readCheckoutReturn, type CheckoutReturn, type VisiblePlan } from "./model";
import { BillingNotice, BillingSection, NewWorkspaceDialog, PlanCard, runPayment, upgradePlan } from "./view";

import { notifyPausedWrite, watchBillingRefresh } from "./refresh";

const plan: VisiblePlan = {
  enabled: true,
  has_cloud: true,
  trial_source: "promo",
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
    expect(html).toBe("");
  });

  it.each([null, "expired"] as const)("renders Free for %s without a banner", (status) => {
    const free = { ...plan, status, trial_source: null, trial_ends_at: null, has_cloud: false };
    expect(parseBilling(free, true)).toEqual({ kind: "manager", plan: free });
    expect(notice(free)).toBe("");
    const html = renderToStaticMarkup(createElement(BillingSection, {
      plan: free, workspaceId: 5, checkoutReturn: "none", refresh: vi.fn(),
    }));
    expect(html).toContain(">Free<");
    expect(html).toContain("Upgrade for $29/mo");
    expect(html.match(/<li>/g)).toHaveLength(4);
    for (const feature of ["Unlimited workspaces", "Smart Sync", "AI Auto-Classify", "Managed hosting"]) expect(html).toContain(feature);
    expect(html).not.toMatch(/trial|paused/i);
  });

  it("routes gated requests to the owner without leaking provider messages", () => {
    const error = { code: "billing_required", reason: "cloud_required" };
    expect(problem(402, error)).toContain("Only the workspace owner");
    expect(problem(402, error, false, { canManage: true })).toContain("Vayu Cloud");
    expect(problem(402, { ...error, reason: "workspace_limit_reached" })).toContain("unlimited workspaces");
    expect(notice({ ...plan, has_cloud: false })).toBe("");
  });

  it.each(["active", "cancelled"] as const)("only offers the portal for %s with a billing account", (status) => {
    expect(card({ status, has_portal: true })).toContain("Manage subscription");
    const withoutPortal = card({ status, billed_in_other_workspace: true });
    expect(withoutPortal).not.toMatch(/Manage subscription|Upgrade for/);
    expect(withoutPortal).toContain("covered by the plan for another workspace");
  });

  it.each([true, false])("offers resubscription in Settings for a paused cancelled plan (portal: %s)", (has_portal) => {
    const cancelled = { ...plan, status: "cancelled", access: "full", has_cloud: false, has_portal } satisfies VisiblePlan;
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
    const paused = card({ ...admin, status: "expired", has_cloud: false });
    expect(paused).toContain("Only the workspace owner can upgrade");
    expect(paused).not.toContain("<button");
    expect(card({ can_subscribe: false, status: "active" })).not.toContain("Only the workspace owner");
  });

  it("labels paused cancellations as ended while full access keeps the cancellation date", () => {
    const markup = (access: VisiblePlan["access"]) => renderToStaticMarkup(createElement(BillingSection, {
      plan: { ...plan, status: "cancelled", access, has_cloud: access === "full", current_period_end: "2026-12-23T12:00:00Z" },
      workspaceId: 5,
      checkoutReturn: "none",
      refresh: vi.fn(),
    }));
    expect(markup("paused")).toContain(">Free<");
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
      const html = card({ ...overrides, trial_source: null, has_cloud: false, billed_in_other_workspace: true });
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
    expect(settings).toBe("");
    expect(settings).not.toContain("Vayu Cloud");
  });

  it("allows managers to request creation regardless of the current plan", () => {
    const trigger = (role: "owner" | "admin" | "editor") =>
      renderToStaticMarkup(createElement(NewWorkspaceDialog, { role }));
    expect(trigger("owner")).toContain("New workspace");
    expect(trigger("admin")).toContain("New workspace");
    expect(trigger("editor")).toBe("");
  });

  it("formats a 402 without exposing billing details", () => {
    const error = { code: "billing_required", message: "Sensitive billing details" };
    for (const formatted of [problem(402, error), formatLibraryError(402, error)]) {
      expect(formatted).toMatch(/Contact your workspace owner/i);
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
    expect(sectionHtml.match(/Free until/g)).toHaveLength(1);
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
    expect(html).toContain("Subscribe now ($29/mo)");
    expect(html).not.toMatch(/Confirming your subscription|Your subscription is active/);
    expect(notice(plan, true, { checkoutReturn })).toContain("View plan");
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

describe("header Upgrade", () => {
  const free = { ...plan, has_cloud: false, status: null, trial_source: null, trial_ends_at: null };
  it.each(["owner", "admin"] as const)("shows only Free pricing for %s", role => {
    for (const state of [null, parseBilling({ enabled: false, access: "full" }, true), parseBilling(free, false)]) {
      expect(upgradePlan(role, state)).toBeNull();
    }
    for (const status of ["active", "past_due", "cancelled", "trialing"]) {
      expect(upgradePlan(role, parseBilling({ ...plan, status }, true))).toBeNull();
    }
    const offer = upgradePlan(role, parseBilling(free, true));
    expect(offer).toBeTruthy();
    const html = renderToStaticMarkup(createElement(PlanCard, {
      plan: offer!, workspaceId: 5, onOpenSettings: vi.fn(),
    }));
    expect(html).toContain("Upgrade your plan");
    expect(html).toContain("Vayu Cloud");
    expect(html).toContain("$29");
    expect(html).toContain("Flat monthly plan. Unlimited access. Cancel anytime.");
    expect(html.match(/<li>/g)).toHaveLength(4);
    expect(html.includes("Upgrade for $29/mo")).toBe(role === "owner");
    expect(html.includes("/settings#billing")).toBe(role === "owner");
    expect(html.includes("Only the workspace owner can upgrade")).toBe(role === "admin");
  });

  it("excludes Editors even with a stale manager result", () => {
    expect(upgradePlan("editor", parseBilling(free, true))).toBeNull();
  });

  it("locks concurrent checkout, handles existing subscriptions and allows retries on errors", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { reason: "already_subscribed" } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({}, { status: 502 }));
    vi.stubGlobal("fetch", fetcher);
    const handlers = { setPending: vi.fn(), setError: vi.fn(), alreadySubscribed: vi.fn() };
    const request = { current: null };
    const run = () => runPayment(request, 5, "checkout", handlers);
    await Promise.all([run(), run()]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith("/api/workspaces/5/billing/checkout", expect.objectContaining({ method: "POST" }));
    expect(handlers.alreadySubscribed).toHaveBeenCalledOnce();
    await run();
    expect(handlers.setError).toHaveBeenLastCalledWith(expect.stringContaining("temporarily unavailable"));
    expect(handlers.setPending).toHaveBeenLastCalledWith(false);
  });

  it("labels a renewing plan Active alongside its date and portal", () => {
    const html = renderToStaticMarkup(createElement(BillingSection, {
      workspaceId: 5, refresh: vi.fn(), checkoutReturn: "none",
      plan: { ...free, has_cloud: true, status: "active", current_period_end: "2027-02-01T00:00:00Z", has_portal: true },
    }));
    expect(html).toContain("Vayu Cloud · Active");
    expect(html).toContain("Renews Feb 1, 2027.");
    expect(html).toContain("Manage subscription");
  });
});
