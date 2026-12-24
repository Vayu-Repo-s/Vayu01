import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hookState = vi.hoisted(() => ({
  values: [] as unknown[],
  cursor: 0,
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: (initial: unknown) => {
      const idx = hookState.cursor++;
      if (!(idx in hookState.values)) {
        hookState.values[idx] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const setState = (next: unknown) => {
        hookState.values[idx] =
          typeof next === "function" ? (next as (prev: unknown) => unknown)(hookState.values[idx]) : next;
      };
      return [hookState.values[idx], setState] as const;
    },
  };
});

import { AdThumbnail, safeAdThumbnailUrl } from "./connect";

type El = ReactElement<Record<string, unknown>>;

function findImg(node: ReactNode): El | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findImg(child);
      if (found) return found;
    }
    return null;
  }
  const el = node as El;
  if (el.type === "img") return el;
  return findImg(el.props.children as ReactNode);
}

function render(url: string | null, name = "Launch Hook") {
  hookState.cursor = 0;
  return AdThumbnail({ url, name }) as El;
}

describe("Assign AdThumbnail", () => {
  beforeEach(() => {
    hookState.values = [];
    hookState.cursor = 0;
  });

  it("accepts only trimmed https:// URLs within the max length", () => {
    expect(safeAdThumbnailUrl("  https://cdn.example.com/a.jpg  ")).toBe("https://cdn.example.com/a.jpg");
    expect(safeAdThumbnailUrl(null)).toBeNull();
    expect(safeAdThumbnailUrl("")).toBeNull();
    expect(safeAdThumbnailUrl("http://cdn.example.com/a.jpg")).toBeNull();
    expect(safeAdThumbnailUrl("javascript:alert(1)")).toBeNull();
    expect(safeAdThumbnailUrl("https://cdn.example.com/" + "a".repeat(2050))).toBeNull();
  });

  it("renders a lazy no-referrer cover image for valid https URLs", () => {
    const img = findImg(render("https://cdn.example.com/ad-1.jpg", "Hook 1"));
    expect(img).not.toBeNull();
    expect(img?.props.src).toBe("https://cdn.example.com/ad-1.jpg");
    expect(img?.props.referrerPolicy).toBe("no-referrer");
    expect(img?.props.loading).toBe("lazy");
    expect(img?.props.decoding).toBe("async");
    expect(String(img?.props.className)).toContain("object-cover");
  });

  it("renders only the fallback placeholder when thumbnail_url is null", () => {
    const tree = render(null, "No Thumb");
    expect(findImg(tree)).toBeNull();
  });

  it("falls back to placeholder on image error and resets when thumbnail_url changes", () => {
    const urlA = "https://cdn.example.com/expired.jpg";
    const urlB = "https://cdn.example.com/fresh.jpg";

    const first = findImg(render(urlA, "Ad A"));
    expect(first?.props.src).toBe(urlA);

    // Simulate broken/expired Meta CDN image.
    (first?.props.onError as () => void)();
    expect(findImg(render(urlA, "Ad A"))).toBeNull();

    // Switching to a new URL resets error state and renders the new image.
    expect(findImg(render(urlB, "Ad A"))?.props.src).toBe(urlB);

    // Returning to urlA also renders again because the prior error was cleared on URL change.
    expect(findImg(render(urlA, "Ad A"))?.props.src).toBe(urlA);
  });
});
