import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const effects = vi.hoisted(() => [] as (() => void)[]);
const captureSpy = vi.hoisted(() => vi.fn());

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: (fn: () => void) => {
      effects.push(fn);
    },
  };
});

vi.mock("@/instrumentation-client", () => ({
  captureBrowserException: captureSpy,
}));

import GlobalError from "./global-error";
import RootSegmentError from "./error";
import WorkspaceSegmentError from "./(workspace)/error";

beforeEach(() => {
  effects.length = 0;
  captureSpy.mockReset();
  vi.stubGlobal("window", { location: { pathname: "/editors/99" } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("App error boundaries", () => {
  it("reports GlobalError with browser_global_error and renders standalone document", () => {
    const error = new Error("global boom");
    const html = renderToStaticMarkup(createElement(GlobalError, { error, retry: () => {} }));
    expect(html).toContain("<html");
    expect(html).toContain("<body");
    expect(html).toContain("Something went wrong");
    expect(html).toContain("Try again");
    expect(html).toContain('role="alert"');

    expect(effects).toHaveLength(1);
    effects[0]();
    expect(captureSpy).toHaveBeenCalledWith(error, {
      code: "browser_global_error",
      route: "/editors/99",
    });
  });

  it("reports RootSegmentError with browser_segment_error", () => {
    const error = new Error("root boom");
    const html = renderToStaticMarkup(createElement(RootSegmentError, { error, retry: () => {} }));
    expect(html).toContain("Something went wrong");
    expect(html).toContain("Try again");
    expect(html).toContain('role="alert"');

    expect(effects).toHaveLength(1);
    effects[0]();
    expect(captureSpy).toHaveBeenCalledWith(error, {
      code: "browser_segment_error",
      route: "/editors/99",
    });
  });

  it("reports WorkspaceSegmentError with browser_segment_error", () => {
    const error = new Error("workspace boom");
    const html = renderToStaticMarkup(createElement(WorkspaceSegmentError, { error, retry: () => {} }));
    expect(html).toContain("Unable to load this view");
    expect(html).toContain("Try again");
    expect(html).toContain('role="alert"');

    expect(effects).toHaveLength(1);
    effects[0]();
    expect(captureSpy).toHaveBeenCalledWith(error, {
      code: "browser_segment_error",
      route: "/editors/99",
    });
  });
});
