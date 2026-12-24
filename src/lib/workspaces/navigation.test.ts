import { describe, it, expect } from "vitest";
import { activeTitle, destination, editorLevelLabel, navigation, navigationGroups, syncLabel, workspaceRoleLabel } from "./navigation";
import { safeNextPath, inviteLogin, joinLogin, signOutDestination } from "../destinations";

describe("workspace navigation", () => {
  it("restricts editors even on direct manager URLs", () => {
    expect(navigation("editor")).toEqual({
      "/my-performance": "My Performance",
      "/leaderboard": "Leaderboard",
      "/creative-library": "Creative Library",
      "/submissions": "My Submissions",
    });
    for (const path of [
      "/",
      "/editors",
      "/assign",
      "/team",
      "/settings",
    ] as const)
      expect(destination("editor", path)).toBe("/my-performance");
    expect(destination("editor", "/submissions")).toBe("/submissions");
    expect(destination("editor", "/leaderboard")).toBe("/leaderboard");
    expect(destination("editor", "/creative-library")).toBe("/creative-library");
    expect(navigationGroups("editor").flatMap((g) => g.items.map((i) => i.path))).toEqual([
      "/my-performance",
      "/leaderboard",
      "/creative-library",
      "/submissions",
    ]);
  });
  it.each(["admin", "owner"] as const)(
    "offers %s Overview at / and separate Leaderboard plus all management pages",
    (role) => {
      expect(navigation(role)["/"]).toBe("Overview");
      expect(navigation(role)["/leaderboard"]).toBe("Leaderboard");
      expect(navigation(role)["/submissions"]).toBe("Submissions");
      expect(Object.keys(navigation(role))).toEqual([
        "/",
        "/leaderboard",
        "/creative-library",
        "/editors",
        "/assign",
        "/submissions",
        "/team",
        "/settings",
      ]);
      expect(destination(role, "/my-performance")).toBe("/");
      expect(activeTitle(role, "/editors/42")).toBe("Editor performance");
      expect(activeTitle(role, "/leaderboard")).toBe("Leaderboard");
      expect(activeTitle(role, "/creative-library")).toBe("Creative Library");
      expect(activeTitle(role, "/assign")).toBe("Assign");
    },
  );
  it("formats workspace roles as Admin/Editor and levels as Editor/Intern", () => {
    expect(workspaceRoleLabel("owner")).toBe("Admin");
    expect(workspaceRoleLabel("owner", { distinguishPrimary: true })).toBe("Primary Admin");
    expect(workspaceRoleLabel("admin")).toBe("Admin");
    expect(workspaceRoleLabel("editor")).toBe("Editor");
    expect(editorLevelLabel("editor")).toBe("Editor");
    expect(editorLevelLabel("intern")).toBe("Intern");
  });
  it("reports only known timestamps", () => {
    expect(syncLabel(null, 0)).toBeNull();
    expect(syncLabel("invalid", 0)).toBeNull();
    expect(syncLabel("1970-01-01T00:00:00Z", 121000)).toBe(
      "Last synced 2m ago",
    );
    expect(syncLabel("1970-01-01T00:00:01Z", 0)).toBe("Last synced just now");
  });
});
describe("auth return paths", () => {
  it.each([
    "https://example.org",
    "//example.org",
    "/\\example.org",
    "/a/..//example.org",
    "/%2e//example.org",
    "/a\nb",
    null,
    ["/invite"],
  ])("rejects unsafe paths %j", (raw) => expect(safeNextPath(raw)).toBe("/"));
  it("keeps join codes and invitations out of login and email callback URLs", () => {
    expect(inviteLogin).toBe("/login?next=/invite");
    expect(joinLogin).toBe("/login?next=/join");
    expect(safeNextPath("/invite?token=secret")).toBe("/invite");
    expect(safeNextPath("/invite#secret")).toBe("/invite");
    expect(safeNextPath("/join")).toBe("/join");
    expect(safeNextPath("/join/")).toBe("/join");
    expect(safeNextPath("/join?code=2345-6789-ABCD")).toBe("/join");
    expect(safeNextPath("/join#secret")).toBe("/join");
  });
  it("retains safe sign-out destinations only", () => {
    expect(signOutDestination("/invite")).toBe(inviteLogin);
    expect(signOutDestination("/invite?token=secret")).toBe(inviteLogin);
    expect(signOutDestination("/join")).toBe(joinLogin);
    expect(signOutDestination("/join?code=2345-6789-ABCD")).toBe(joinLogin);
    expect(signOutDestination("/\\evil.example")).toBe("/login");
    expect(signOutDestination("//evil.example")).toBe("/login");
    expect(signOutDestination(null)).toBe("/login");
    expect(signOutDestination("/select-workspace")).toBe("/login?next=%2Fselect-workspace");
  });
});
