import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DashboardShell, shouldDrawerHandleEscape } from "./dashboard-shell";

afterEach(() => vi.unstubAllGlobals());

describe("shouldDrawerHandleEscape", () => {
  it("ignores Escape bubbling through a React portal from a menu outside the drawer DOM", () => {
    class FakeNode {}
    vi.stubGlobal("Node", FakeNode);

    const portalMenuItem = new FakeNode();
    const drawer = {
      contains: () => false,
      querySelector: () => null,
    };

    expect(
      shouldDrawerHandleEscape({
        defaultPrevented: false,
        target: portalMenuItem as unknown as EventTarget,
        currentTarget: drawer,
      }),
    ).toBe(false);
  });

  it("ignores Escape while a nested menu or popover trigger inside the drawer is open", () => {
    class FakeNode {}
    vi.stubGlobal("Node", FakeNode);

    const triggerButton = new FakeNode();
    const drawer = {
      contains: () => true,
      querySelector: (selector: string) =>
        selector === '[aria-expanded="true"][data-state="open"]'
          ? ({} as Element)
          : null,
    };

    expect(
      shouldDrawerHandleEscape({
        defaultPrevented: false,
        target: triggerButton as unknown as EventTarget,
        currentTarget: drawer,
      }),
    ).toBe(false);
  });

  it("ignores Escape when already defaultPrevented", () => {
    const drawer = {
      contains: () => true,
      querySelector: () => null,
    };

    expect(
      shouldDrawerHandleEscape({
        defaultPrevented: true,
        target: null,
        currentTarget: drawer,
      }),
    ).toBe(false);
  });

  it("closes the drawer on Escape once nested menus are closed and focus is inside the drawer", () => {
    class FakeNode {}
    vi.stubGlobal("Node", FakeNode);

    const switcherButton = new FakeNode();
    const drawer = {
      contains: (node: Node | null) => node === (switcherButton as unknown as Node),
      querySelector: () => null,
    };

    expect(
      shouldDrawerHandleEscape({
        defaultPrevented: false,
        target: switcherButton as unknown as EventTarget,
        currentTarget: drawer,
      }),
    ).toBe(true);
  });
});

describe("DashboardShell sidebarFooter", () => {
  it("passes closeDrawer when sidebarFooter is a render function", () => {
    const spy = vi.fn(({ closeDrawer }: { closeDrawer: () => void }) =>
      createElement("button", { type: "button", onClick: closeDrawer }, "Footer action"),
    );
    const html = renderToStaticMarkup(
      createElement(DashboardShell, {
        brand: { name: "Vayu" },
        navigation: [],
        title: "Overview",
        sidebarFooter: spy,
      }),
    );
    expect(html).toContain("Footer action");
    expect(spy).toHaveBeenCalled();
    expect(typeof spy.mock.calls[0]?.[0]?.closeDrawer).toBe("function");
  });
});
