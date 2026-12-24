import { describe, it, expect, vi } from "vitest";
import { ManagerGate } from "./management";
const membership = vi.hoisted(() => vi.fn());
vi.mock("../membership", () => ({ currentWorkspace: membership }));
vi.mock("./catalog", () => ({ Catalog: () => null, Team: () => null }));
vi.mock("./connect", () => ({ Connect: () => null }));
vi.mock("./setup", () => ({ Setup: () => null }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(url);
  },
}));
describe.each(["editors", "settings", "team", "assign"] as const)("%s access", (section) => {
  it("redirects editors before rendering manager clients", async () => {
    membership.mockResolvedValue({ role: "editor", id: 45 });
    await expect(ManagerGate({ section })).rejects.toThrow("/my-performance");
  });
  it.each(["admin", "owner"])("uses the verified workspace for %s", async (role) => {
    membership.mockResolvedValue({ role, id: 45, userId: "u-self" });
    const page = await ManagerGate({ section });
    const props = page.props.children[1].props;
    expect(props.base).toBe("/api/workspaces/45");
    if (section === "team") {
      expect(props.owner).toBe(role === "owner");
      expect(props.currentUserId).toBe("u-self");
    }
  });
});
