import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkspace } from "./self-serve";
import { OnboardingWizard } from "./wizard";
import {
  buildTargetsPatch,
  buildTeamSpendPatch,
  completeOnboarding,
  fetchOnboardingZernioEnabled,
  patchOnboardingSettings,
  startOnboardingZernioConnect,
} from "./wizard.model";

const signal = new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

describe("onboarding wizard model", () => {
  it("extracts workspace_id from POST /api/workspaces 201", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ workspace_id: 42, role: "owner" }, { status: 201 })),
    );
    await expect(createWorkspace("Acme", signal)).resolves.toEqual({ kind: "ok", workspaceId: 42 });
  });

  it("maps promo 409/429 responses on POST /api/workspaces without auto-retrying", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ error: { reason: "promo_unavailable", promo_reason: "expired" } }, { status: 409 }),
      )
      .mockResolvedValueOnce(
        Response.json({ error: { reason: "promo_already_claimed" } }, { status: 409 }),
      )
      .mockResolvedValueOnce(
        Response.json({ error: { reason: "promo_throttled" } }, { status: 429 }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const unavailable = await createWorkspace("Acme", signal);
    expect(unavailable).toEqual({
      kind: "error",
      message: expect.stringContaining("This invite link has expired."),
      promoCleared: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const alreadyClaimed = await createWorkspace("Acme", signal);
    expect(alreadyClaimed).toEqual({
      kind: "error",
      message: expect.stringContaining("already used a free trial or invite offer"),
      promoCleared: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const throttled = await createWorkspace("Acme", signal);
    expect(throttled).toEqual({
      kind: "error",
      message: expect.stringContaining("Too many invite attempts"),
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("validates Step 2 team and editor spend fields and pairs currency with spend", () => {
    expect(buildTeamSpendPatch({ editorCount: "", monthlySpend: "", currency: "USD" })).toEqual({ kind: "empty" });
    expect(buildTeamSpendPatch({ editorCount: "5", monthlySpend: "4500.50", currency: "inr" })).toEqual({
      kind: "ok",
      patch: {
        editor_count_estimate: 5,
        monthly_editor_spend: 4500.5,
        editor_spend_currency: "INR",
      },
    });
    expect(buildTeamSpendPatch({ editorCount: "2.5", monthlySpend: "", currency: "USD" }).kind).toBe("error");
    expect(buildTeamSpendPatch({ editorCount: "", monthlySpend: "100.123", currency: "USD" }).kind).toBe("error");
    expect(buildTeamSpendPatch({ editorCount: "", monthlySpend: "100", currency: "" }).kind).toBe("error");

    const saved = { editor_count_estimate: 5, monthly_editor_spend: 4500.5, editor_spend_currency: "INR" };
    expect(
      buildTeamSpendPatch({ editorCount: "5", monthlySpend: "4500.5", currency: "INR", saved }),
    ).toEqual({ kind: "empty" });
    expect(
      buildTeamSpendPatch({ editorCount: "", monthlySpend: "", currency: "INR", saved }),
    ).toEqual({
      kind: "ok",
      patch: {
        editor_count_estimate: null,
        monthly_editor_spend: null,
        editor_spend_currency: null,
      },
    });
  });

  it("builds Step 3 targets patch and lowers breakeven_roas proportionally when target_roas < breakeven_roas", () => {
    const standard = buildTargetsPatch({
      targetRoas: "2.5",
      targetHookRate: "30",
      targetHoldRate: "25",
      currentBreakevenRoas: 1.5,
      usesDifferentFormula: false,
      formulaFeedback: "ignored when false",
    });
    expect(standard).toEqual({
      kind: "ok",
      patch: {
        target_roas: 2.5,
        target_hook_rate_pct: 30,
        target_hold_rate_pct: 25,
        formula_feedback: null,
      },
    });

    const lowTarget = buildTargetsPatch({
      targetRoas: "1.2",
      targetHookRate: "28",
      targetHoldRate: "20",
      currentBreakevenRoas: 1.5,
      usesDifferentFormula: true,
      formulaFeedback: "We divide ThruPlays by Impressions.",
    });
    expect(lowTarget).toEqual({
      kind: "ok",
      patch: {
        target_roas: 1.2,
        breakeven_roas: 0.72,
        target_hook_rate_pct: 28,
        target_hold_rate_pct: 20,
        formula_feedback: "We divide ThruPlays by Impressions.",
      },
    });

    const tooLong = buildTargetsPatch({
      targetRoas: "2.5",
      targetHookRate: "30",
      targetHoldRate: "25",
      currentBreakevenRoas: 1.5,
      usesDifferentFormula: true,
      formulaFeedback: "a".repeat(501),
    });
    expect(tooLong.kind).toBe("error");
  });

  it("saves onboarding settings, marks completion, and validates Zernio redirect URLs", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ settings: {} }, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ settings: {} }, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ connections: [], zernio_enabled: true }, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ url: "https://zernio.example/auth" }, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ url: "javascript:alert(1)" }, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(patchOnboardingSettings(7, { target_roas: 3 }, signal)).resolves.toEqual({ kind: "ok" });
    await expect(completeOnboarding(7, 30, signal)).resolves.toEqual({ kind: "ok" });
    await expect(fetchOnboardingZernioEnabled(7, signal)).resolves.toBe(true);
    await expect(startOnboardingZernioConnect(7, signal)).resolves.toEqual({
      kind: "ok",
      url: "https://zernio.example/auth",
    });
    const unsafe = await startOnboardingZernioConnect(7, signal);
    expect(unsafe.kind).toBe("error");
  });
});

describe("OnboardingWizard markup", () => {
  it("renders Step 3 with Vayu Hook/Hold formulas and optional feedback copy", () => {
    const html = renderToStaticMarkup(
      createElement(OnboardingWizard, {
        initialStep: 3,
        initialWorkspaceId: 9,
        billingEnabled: false,
        email: "owner@example.com",
      }),
    );
    expect(html).toContain("Step 3 of 4");
    expect(html).toContain("3s views ÷ Impressions");
    expect(html).toContain("ThruPlays (15s) ÷ 3s views");
    expect(html).toContain("Are these the formulas your team uses?");
    expect(html).toContain("Yes, that&#x27;s what we use");
    expect(html).toContain("We use a different formula");
    expect(html).toContain("Not sure? Enter your current baseline");
  });

  it("renders Step 4 with Upload CSV and Skip for now", () => {
    const html = renderToStaticMarkup(
      createElement(OnboardingWizard, {
        initialStep: 4,
        initialWorkspaceId: 9,
        billingEnabled: false,
        email: "owner@example.com",
      }),
    );
    expect(html).toContain("Step 4 of 4");
    expect(html).toContain("Meta sync history");
    expect(html).toContain('name="meta_sync_days" value="7"');
    for (const label of ["Last 7 days", "Last 30 days", "Last 90 days", "Custom"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain("Upload CSV");
    expect(html).toContain("Skip for now");
    const source = readFileSync(new URL("./wizard.tsx", import.meta.url), "utf8");
    expect(source).toContain('"/settings?tab=csv"');
  });

  it("renders Step 1 promo applied and unavailable notices", () => {
    const applied = renderToStaticMarkup(
      createElement(OnboardingWizard, {
        initialStep: 1,
        billingEnabled: true,
        initialPromoOffer: { kind: "available", freeDays: 365 },
        email: "owner@example.com",
      }),
    );
    expect(applied).toContain("12 months free Vayu Cloud applied");
    expect(applied).toContain("no credit card needed");
    expect(applied).toContain("Remove");

    const unavailable = renderToStaticMarkup(
      createElement(OnboardingWizard, {
        initialStep: 1,
        billingEnabled: true,
        initialPromoOffer: { kind: "unavailable", reason: "exhausted" },
        email: "owner@example.com",
      }),
    );
    expect(unavailable).toContain("This invite has already been used.");
    expect(unavailable).toContain("Dismiss");
    expect(unavailable).toContain("3-day free trial");
  });
});

it("saves the history window with completion and refuses invalid days before sending", async () => {
  const send = vi.fn().mockResolvedValue(Response.json({}));
  vi.stubGlobal("fetch", send);
  const signal = new AbortController().signal;
  for (const days of [0, 366, 2.5, NaN]) {
    expect(await completeOnboarding(7, days, signal)).toMatchObject({ kind: "error" });
  }
  expect(send).not.toHaveBeenCalled();
  for (const days of [1, 90, 365]) {
    send.mockResolvedValueOnce(Response.json({}));
    await completeOnboarding(7, days, signal);
    expect(JSON.parse(send.mock.lastCall?.[1].body)).toEqual({
      onboarding_completed_at: expect.any(String),
      meta_sync_days: days,
    });
  }
});
