import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FilterPopover } from "./filter-popover";

const render = (active: number) => {
  const props = {
    label: "Filter submissions",
    active,
    children: createElement("input", { type: "date", name: "from" }),
  };
  return renderToStaticMarkup(createElement(FilterPopover, props));
};

describe("FilterPopover", () => {
  it("keeps the controls closed behind a labelled dialog trigger", () => {
    const html = render(0);
    expect(html).toContain("Filter");
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('type="date"');
    expect(html).not.toContain("sr-only");
  });
  it("counts the filters in use", () => {
    expect(render(2)).toContain('2<span class="sr-only"> active</span>');
  });
});
