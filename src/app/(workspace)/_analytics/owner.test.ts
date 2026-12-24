import { describe, expect, it, vi } from "vitest";
import { OwnerAnalytics } from "./owner";

const membership = vi.hoisted(() => vi.fn());
vi.mock("../membership", () => ({ currentWorkspace: membership }));
vi.mock("./dashboard", () => ({ Dashboard: () => null }));
vi.mock("next/navigation", () => ({
  redirect: (location: string) => {
    throw new Error("redirect " + location);
  },
  notFound: () => {
    throw new Error("not found");
  },
}));

describe("manager page boundary", () => {
  it.each([undefined, "12", "bad-id"])(
    "redirects editors before mounting analytics or checking IDs (%s)",
    async (editorId) => {
      membership.mockResolvedValue({ role: "editor", id: 42 });
      await expect(
        OwnerAnalytics({ params: editorId ? Promise.resolve({ editorId }) : undefined }),
      ).rejects.toThrow("redirect /my-performance");
    },
  );
  it.each(["owner", "admin"])("passes the server-selected workspace for %s", async (role) => {
    membership.mockResolvedValue({ role, id: 42 });
    const page = await OwnerAnalytics({ params: Promise.resolve({ editorId: "12" }) });
    expect(page.props).toMatchObject({ workspace: 42, editorId: "12" });
  });
  it.each(["1/2", "-1", "0", "9007199254740992"])("rejects invalid editor id %s", async (editorId) => {
    membership.mockResolvedValue({ role: "admin", id: 42 });
    await expect(OwnerAnalytics({ params: Promise.resolve({ editorId }) })).rejects.toThrow("not found");
  });
});
