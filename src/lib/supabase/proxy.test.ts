import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getClaims = vi.hoisted(() => vi.fn());
vi.mock("@supabase/ssr", () => ({ createServerClient: () => ({ auth: { getClaims } }) }));

import { updateSession } from "./proxy";

const visit = async (path: string) => {
  const response = await updateSession(new NextRequest(`https://app.example.com${path}`));
  return response.headers.get("location");
};

beforeEach(() => {
  getClaims.mockResolvedValue({ data: null });
});

describe("updateSession", () => {
  it("sends a signed-out visitor from the workspace chooser to sign-in and back", async () => {
    expect(await visit("/select-workspace")).toBe("https://app.example.com/login?next=%2Fselect-workspace");
  });

  it.each(["/login?next=%2Fselect-workspace", "/invite", "/join", "/claim/summer-launch", "/api/workspaces"])(
    "never redirects a signed-out visitor away from %s",
    async (path) => expect(await visit(path)).toBeNull(),
  );

  it.each(["/claim", "/claims/x"])("keeps %s private", async (path) => {
    expect(await visit(path)).toContain("/login?next=");
  });

  it("lets a signed-in user open the chooser", async () => {
    getClaims.mockResolvedValue({ data: { claims: { sub: "user-1" } } });
    expect(await visit("/select-workspace")).toBeNull();
  });
});
