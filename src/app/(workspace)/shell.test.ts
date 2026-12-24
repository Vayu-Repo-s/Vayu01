import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { isProductEventName, PRODUCT_EVENTS } from "@/lib/monitoring/product-events";
import { shouldShowHiddenWalkthroughError, walkthroughToggleEvents, WorkspaceShell } from "./shell";

const route = vi.hoisted(() => ({ path: "/leaderboard" }));
vi.mock("next/navigation", () => ({
  usePathname: () => route.path,
  useRouter: () => ({ refresh: () => {} }),
}));

function render(path: string, role: "owner" | "admin" | "editor") {
  route.path = path;
  const props = {
    workspaceId: 7,
    workspaceName: "Studio",
    role,
    profile: { displayName: "Sam", email: null, avatarUrl: null },
    roster: [],
    syncedAt: "2026-12-20T10:00:00Z",
    leaderboardPeriod: createElement("span", null, "Selected period"),
    children: null,
  };
  const html = renderToStaticMarkup(createElement(WorkspaceShell, props));
  return { html, header: /<header class="([^"]*)">/.exec(html)?.[1] ?? "" };
}

describe("workspace header", () => {
  it.each(["owner", "editor"] as const)("shows the period, without divider or settling badge, to the %s", (role) => {
    const { html, header } = render("/leaderboard", role);
    expect(header).toBe("shrink-0");
    expect(html.indexOf("Selected period")).toBeGreaterThan(-1);
    expect(html.indexOf("Selected period")).toBeLessThan(html.indexOf('role="status"'));
    expect(html).not.toContain("Attribution settling");
  });
  it("keeps the divider without a settling badge on other routes", () => {
    const { html, header } = render("/submissions", "owner");
    expect(header).toContain("border-b");
    expect(html).not.toContain("Selected period");
    expect(html).not.toContain("Attribution settling");
  });
  it.each(["owner", "admin", "editor"] as const)("shows Creative Library navigation link to %s", (role) => {
    const { html } = render("/creative-library", role);
    expect(html).toContain('href="/creative-library"');
    expect(html).toContain("Creative Library");
  });
  it.each(["owner", "admin"] as const)("shows Assign navigation link to %s", (role) => {
    const { html } = render("/assign", role);
    expect(html).toContain('href="/assign"');
    expect(html).toContain("Assign");
  });
  it("hides Assign navigation link from editors", () => {
    const { html } = render("/my-performance", "editor");
    expect(html).not.toContain('href="/assign"');
  });
  it.each(["owner", "admin", "editor"] as const)(
    "shows Feedback and Walkthrough controls in the sidebar footer for %s",
    (role) => {
      const { html } = render(role === "editor" ? "/my-performance" : "/", role);
      expect(html).toContain("Feedback");
      expect(html).toContain("Walkthrough");
    },
  );
  it("surfaces walkthrough errors when the banner is hidden", () => {
    expect(shouldShowHiddenWalkthroughError({ walkthrough: null, error: "Network error" })).toBe(true);
    expect(
      shouldShowHiddenWalkthroughError({
        walkthrough: {
          role: "owner",
          status: "dismissed",
          completed_steps: [],
          available_steps: ["connect_data"],
          updated_at: null,
        },
        error: "Could not save the walkthrough.",
      }),
    ).toBe(true);
    expect(
      shouldShowHiddenWalkthroughError({
        walkthrough: {
          role: "owner",
          status: "active",
          completed_steps: [],
          available_steps: ["connect_data"],
          updated_at: null,
        },
        error: "Could not save the walkthrough.",
      }),
    ).toBe(false);
    expect(shouldShowHiddenWalkthroughError({ walkthrough: null, error: null })).toBe(false);
  });
  it("emits both walkthrough_step_completed and walkthrough_completed on the final step", () => {
    expect(walkthroughToggleEvents({ newlyDone: true, completedNow: false })).toEqual([
      "walkthrough_step_completed",
    ]);
    expect(walkthroughToggleEvents({ newlyDone: true, completedNow: true })).toEqual([
      "walkthrough_step_completed",
      "walkthrough_completed",
    ]);
    expect(walkthroughToggleEvents({ newlyDone: false, completedNow: false })).toEqual([]);
  });
  it("wires all allowlisted product analytics events through trackEvent", () => {
    const root = path.resolve(process.cwd(), "src/app/(workspace)");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".tsx")) files.push(full);
      }
    };
    walk(root);
    const seen = new Set<string>();
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/trackEvent\(\s*\{[\s\S]*?event:\s*"([^"]+)"/g)) {
        const name = match[1];
        expect(isProductEventName(name), `${file}: ${name}`).toBe(true);
        seen.add(name);
      }
    }
    expect([...seen].sort()).toEqual(Object.keys(PRODUCT_EVENTS).sort());
  });
});
