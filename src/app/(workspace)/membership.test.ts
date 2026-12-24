import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getClaims: vi.fn(),
  listMyMemberships: vi.fn(),
  cookie: vi.fn<() => string | undefined>(),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = name === "vayu-workspace" ? mocks.cookie() : undefined;
      return value === undefined ? undefined : { name, value };
    },
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth: { getClaims: mocks.getClaims } }) }));
vi.mock("@/lib/workspaces/membership", () => ({ listMyMemberships: mocks.listMyMemberships }));

import { currentWorkspace } from "./membership";

const A = { workspace_id: 6, role: "admin" };
const B = { workspace_id: 28, role: "editor" };

function given({ memberships, cookie }: { memberships: (typeof A)[]; cookie?: string }) {
  mocks.listMyMemberships.mockResolvedValue(memberships);
  mocks.cookie.mockReturnValue(cookie);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getClaims.mockResolvedValue({ data: { claims: { sub: "user-1" } } });
});

describe("currentWorkspace", () => {
  it("sends a signed-out visitor to sign-in", async () => {
    mocks.getClaims.mockResolvedValue({ data: null });
    await expect(currentWorkspace()).rejects.toThrow("redirect:/login");
    expect(mocks.listMyMemberships).not.toHaveBeenCalled();
  });

  it.each([undefined, "6"])("sends a user without a workspace to onboarding (cookie %s)", async (cookie) => {
    given({ memberships: [], cookie });
    await expect(currentWorkspace()).rejects.toThrow("redirect:/onboarding");
  });

  it.each([undefined, "28", "99"])("opens an only workspace whatever the cookie says (%s)", async (cookie) => {
    given({ memberships: [B], cookie });
    expect(await currentWorkspace()).toMatchObject({ id: 28, role: "editor", userId: "user-1" });
  });

  it.each([
    ["6", { id: 6, role: "admin" }],
    ["28", { id: 28, role: "editor" }],
  ])("opens the workspace the cookie names, with the role there (%s)", async (cookie, expected) => {
    given({ memberships: [A, B], cookie });
    expect(await currentWorkspace()).toMatchObject(expected);
  });

  it.each([undefined, "", "99", "028", "0x1c", "28 "])(
    "asks a user with several workspaces to choose, never picking the first (cookie %j)",
    async (cookie) => {
      given({ memberships: [A, B], cookie });
      await expect(currentWorkspace()).rejects.toThrow("redirect:/select-workspace");
    },
  );
});
