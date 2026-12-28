import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getClaims = vi.hoisted(() => vi.fn());
const listMyMemberships = vi.hoisted(() => vi.fn());
const fromMock = vi.hoisted(() => vi.fn());
const ioMock = vi.hoisted(() => vi.fn(async () => undefined));
const getClaimedPromoOffer = vi.hoisted(() => vi.fn());

vi.mock("next/cache", () => ({ io: ioMock }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error("REDIRECT:" + url);
  },
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getClaims }, from: fromMock }),
}));
vi.mock("@/lib/workspaces/membership", () => ({ listMyMemberships }));
vi.mock("@/lib/promo/promo", () => ({ getClaimedPromoOffer }));

import { OnboardingGate } from "./gate";

function mockOpenOnboardingRows(rows: unknown[]) {
  const limit = vi.fn().mockResolvedValue({ data: rows, error: null });
  const order = vi.fn(() => ({ limit }));
  const is = vi.fn(() => ({ order }));
  const inFn = vi.fn(() => ({ is }));
  const select = vi.fn(() => ({ in: inFn }));
  fromMock.mockReturnValue({ select });
  return { select, inFn, is, order, limit };
}

describe("/onboarding gate", () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    vi.clearAllMocks();
    getClaims.mockResolvedValue({ data: { claims: { sub: "user-1", email: "a@example.com" } } });
    listMyMemberships.mockResolvedValue([]);
    getClaimedPromoOffer.mockResolvedValue({ kind: "none" });
    mockOpenOnboardingRows([]);
  });

  it("redirects unauthenticated users to /login?next=/onboarding", async () => {
    getClaims.mockResolvedValue({ data: null });
    await expect(OnboardingGate()).rejects.toThrow("REDIRECT:/login?next=/onboarding");
  });

  it("redirects existing workspace members home when onboarding is complete", async () => {
    listMyMemberships.mockResolvedValue([{ workspace_id: 1, role: "admin" }]);
    mockOpenOnboardingRows([]);
    await expect(OnboardingGate()).rejects.toThrow("REDIRECT:/");
    expect(fromMock).toHaveBeenCalledWith("workspace_settings");
  });

  it("redirects editor-only members home without querying workspace_settings", async () => {
    listMyMemberships.mockResolvedValue([{ workspace_id: 1, role: "editor" }]);
    await expect(OnboardingGate()).rejects.toThrow("REDIRECT:/");
    expect(fromMock).not.toHaveBeenCalled();
  });

  it("resumes at Step 2 for an Owner/Admin workspace with onboarding_completed_at === null", async () => {
    listMyMemberships.mockResolvedValue([{ workspace_id: 7, role: "owner" }]);
    mockOpenOnboardingRows([
      {
        workspace_id: 7,
        editor_count_estimate: 4,
        monthly_editor_spend: 6000,
        editor_spend_currency: "USD",
        target_roas: 2.5,
        breakeven_roas: 1.5,
        target_hook_rate_pct: 30,
        target_hold_rate_pct: 25,
        formula_feedback: null,
      },
    ]);
    const html = renderToStaticMarkup(await OnboardingGate());
    expect(html).toContain("Step 2 of 4");
    expect(html).toContain("Your editing team");
    expect(html).toContain('value="4"');
    expect(html).toContain('value="6000"');
    expect(html).toContain("Skip for now");
  });

  it.each([
    ["", false],
    ["true", true],
  ])("lets anyone create a workspace without a key (BILLING_ENABLED=%j)", async (billing, trial) => {
    vi.stubEnv("BILLING_ENABLED", billing);
    const html = renderToStaticMarkup(await OnboardingGate());
    expect(ioMock).toHaveBeenCalledTimes(1);
    expect(html).toContain("Step 1 of 4");
    expect(html).toContain("Create your workspace");
    expect(html).toContain('name="name"');
    expect(html).not.toMatch(/\bkey\b/i);
    expect(html.includes("Free forever with CSV")).toBe(trial);
    expect(html).toContain('href="/join"');
    expect(html).toContain('href="/invite"');
    expect(html).toContain("Sign out");
  });

  it("shows the claimed promo offer on Step 1 when billing is enabled", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    getClaimedPromoOffer.mockResolvedValue({ kind: "available", freeDays: 365 });
    const html = renderToStaticMarkup(await OnboardingGate());
    expect(html).toContain("12 months free Vayu Cloud applied");
    expect(html).toContain("no credit card needed");
    expect(html).toContain("Remove");
    expect(html).not.toContain("3-day free trial");
  });
});
