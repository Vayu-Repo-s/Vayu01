import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getClaims = vi.hoisted(() => vi.fn());
const listMyMemberships = vi.hoisted(() => vi.fn());
const ioMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("next/cache", () => ({ io: ioMock }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error("REDIRECT:" + url);
  },
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getClaims } }),
}));
vi.mock("@/lib/workspaces/membership", () => ({ listMyMemberships }));

import { OnboardingGate } from "./gate";

describe("/onboarding gate", () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    vi.clearAllMocks();
    getClaims.mockResolvedValue({ data: { claims: { sub: "user-1", email: "a@example.com" } } });
    listMyMemberships.mockResolvedValue([]);
  });

  it("redirects unauthenticated users to /login?next=/onboarding", async () => {
    getClaims.mockResolvedValue({ data: null });
    await expect(OnboardingGate()).rejects.toThrow("REDIRECT:/login?next=/onboarding");
  });

  it("redirects existing workspace members home", async () => {
    listMyMemberships.mockResolvedValue([{ workspace_id: 1, role: "admin" }]);
    await expect(OnboardingGate()).rejects.toThrow("REDIRECT:/");
  });

  it.each([
    ["", false],
    ["true", true],
  ])("lets anyone create a workspace without a key (BILLING_ENABLED=%j)", async (billing, trial) => {
    vi.stubEnv("BILLING_ENABLED", billing);
    const html = renderToStaticMarkup(await OnboardingGate());
    expect(ioMock).toHaveBeenCalledTimes(1);
    expect(html).toContain("Create your workspace");
    expect(html).toContain('name="name"');
    expect(html).not.toMatch(/\bkey\b/i);
    expect(html.includes("3-day free trial")).toBe(trial);
    expect(html).toContain('href="/join"');
    expect(html).toContain('href="/invite"');
    expect(html).toContain("Sign out");
  });
});
