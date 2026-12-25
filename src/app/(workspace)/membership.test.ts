import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as Selection from "@/lib/workspaces/selection";

type WorkspaceList = Awaited<ReturnType<typeof Selection.listMyWorkspaces>>;

const mocks = vi.hoisted(() => ({
  getClaims: vi.fn(),
  listMyWorkspaces: vi.fn<() => Promise<WorkspaceList>>(),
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
vi.mock("@/lib/workspaces/selection", async (importOriginal) => ({
  ...(await importOriginal<typeof Selection>()),
  listMyWorkspaces: mocks.listMyWorkspaces,
}));

import { currentWorkspace } from "./membership";

const A: Selection.WorkspaceSummary = { id: 6, name: "Brand A", role: "admin" };
const B: Selection.WorkspaceSummary = { id: 28, name: "Brand B", role: "editor" };

function given({ workspaces, cookie }: { workspaces: Selection.WorkspaceSummary[]; cookie?: string }) {
  mocks.listMyWorkspaces.mockResolvedValue({ kind: "ok", workspaces });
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
    expect(mocks.listMyWorkspaces).not.toHaveBeenCalled();
  });

  it.each([undefined, "6"])("sends a user without a workspace to onboarding (cookie %s)", async (cookie) => {
    given({ workspaces: [], cookie });
    await expect(currentWorkspace()).rejects.toThrow("redirect:/onboarding");
  });

  it.each([undefined, "28", "99"])("opens an only workspace whatever the cookie says (%s)", async (cookie) => {
    given({ workspaces: [B], cookie });
    expect(await currentWorkspace()).toMatchObject({ id: 28, role: "editor", userId: "user-1" });
  });

  it.each([
    ["6", { id: 6, role: "admin" }],
    ["28", { id: 28, role: "editor" }],
  ])("opens the workspace the cookie names, with the role there (%s)", async (cookie, expected) => {
    given({ workspaces: [A, B], cookie });
    expect(await currentWorkspace()).toMatchObject(expected);
  });

  it.each([undefined, "", "99", "028", "0x1c", "28 "])(
    "asks a user with several workspaces to choose, never picking the first (cookie %j)",
    async (cookie) => {
      given({ workspaces: [A, B], cookie });
      await expect(currentWorkspace()).rejects.toThrow("redirect:/select-workspace");
    },
  );

  it("returns the open workspace's name, every workspace and the claims, from one read", async () => {
    given({ workspaces: [A, B], cookie: "28" });
    expect(await currentWorkspace()).toMatchObject({ id: 28, name: "Brand B", role: "editor", workspaces: [A, B], claims: { sub: "user-1" } });
    expect(mocks.getClaims).toHaveBeenCalledTimes(1);
    expect(mocks.listMyWorkspaces).toHaveBeenCalledTimes(1);
  });

  it("fails instead of sending the user to onboarding when the workspaces can't be read", async () => {
    mocks.listMyWorkspaces.mockResolvedValue({ kind: "error" });
    await expect(currentWorkspace()).rejects.toThrow("Could not load your workspaces.");
  });
});
