import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FeedbackProvider,
  FeedbackTags,
  feedbackUrl,
  feedbackState,
  groupTags,
  saveFeedback,
  TagList,
  TagEditor,
  watchTags,
} from "./tags";

const profile = { id: 1, unit_key: null, label: "Mentor candidate" };
const video = { id: 2, unit_key: "v:42", label: "Shorten intro" };
const payload = { tags: [profile, video, { ...video, id: 3, unit_key: "v:43" }] };
const url = feedbackUrl(7, 12);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("manual feedback", () => {
  it("only renders add controls under a manager detail provider", () => {
    const render = (editorId?: number) =>
      renderToStaticMarkup(
        createElement(
          FeedbackProvider,
          {
            workspace: 7,
            editorId,
          },
          createElement(FeedbackTags, { key: "profile", unitKey: null }),
          createElement(FeedbackTags, { key: "video", unitKey: "v:42" }),
        ),
      );
    expect(render()).not.toContain("<button");
    expect(render(12)).toContain("Add private editor tag");
    expect(render(12)).toContain("Add video feedback tag");
  });

  it("uses separate manager and self endpoints", () => {
    expect(url).toBe("/api/workspaces/7/editors/12/tags");
    expect(feedbackUrl(7)).toBe("/api/workspaces/7/my-performance/tags");
  });

  it("separates profile feedback from each video's tags", () => {
    const manager = groupTags(payload, true);
    expect(manager.get(null)).toEqual([profile]);
    expect(manager.get("v:42")).toEqual([video]);
    expect(manager.get("v:43")?.[0].id).toBe(3);
    expect(groupTags(payload, false).has(null)).toBe(false);
  });

  it("renders feedback read-only without any add or remove buttons for editors", () => {
    const html = renderToStaticMarkup(createElement(TagList, { unitKey: video.unit_key, tags: [video] }));
    expect(html).toContain("Shorten intro");
    expect(html).not.toContain("<button");
  });

  it.each([profile, video])("offers controls to managers for $label", (tag) => {
    const html = renderToStaticMarkup(
      createElement(TagList, { unitKey: tag.unit_key, tags: [tag], save: vi.fn() }),
    );
    expect(html).not.toContain("Remove tag");
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain("<input");
    expect(html).toContain(tag.unit_key ? "Add video feedback tag" : "Add private editor tag");
    expect(html).toContain(tag.unit_key ? "Visible to this editor" : "Only owners and admins");
  });

  it.each([profile, video])("submits only the trimmed label and target for $label", async (tag) => {
    const request = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", request);
    await saveFeedback(url, { action: "add", label: "  " + tag.label, unit_key: tag.unit_key });
    expect(request).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ label: tag.label, unit_key: tag.unit_key }),
      }),
    );
  });

  it("deletes by tag id within the selected editor", async () => {
    const request = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", request);
    await saveFeedback(url, { action: "remove", id: 2 });
    expect(request).toHaveBeenCalledWith(url + "/2", { method: "DELETE" });
  });

  it("reports duplicate feedback", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 409 })));
    await expect(
      saveFeedback(url, { action: "add", label: video.label, unit_key: video.unit_key }),
    ).rejects.toThrow("already exists");
  });
});

describe("feedback refresh", () => {
  it("cancels a stale request on focus and stops polling on unmount", async () => {
    vi.useFakeTimers();
    const target = new EventTarget();
    vi.stubGlobal("window", Object.assign(target, { setInterval, clearInterval }));
    vi.stubGlobal("document", { hidden: false });
    const request = vi.fn().mockImplementation(() => new Promise(() => {}));
    vi.stubGlobal("fetch", request);
    const publish = vi.fn();
    const stop = watchTags(feedbackUrl(7), false, publish);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(1);
    target.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls[0][1].signal.aborted).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30000);
    expect(request).toHaveBeenCalledTimes(3);
    stop();
    expect(request.mock.calls[2][1].signal.aborted).toBe(true);
    target.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(30000);
    expect(request).toHaveBeenCalledTimes(3);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe("automatic tag removal", () => {
  const automatic = [{ code: "fix_hook", label: "Fix Hook" }];

  it("scopes dismissals to the selected creative and keeps manual tags independent", () => {
    const data = feedbackState({
      ...payload,
      hidden: [{ unit_key: "v:42", code: "fix_hook" }, { unit_key: null, code: "excellent" }],
    }, false);
    expect(data.hidden.has(null)).toBe(false);
    const render = (unitKey: string) => renderToStaticMarkup(createElement(TagList, {
      unitKey, tags: data.groups.get(unitKey) ?? [], automatic, hidden: data.hidden.get(unitKey),
    }));
    expect(render("v:42")).not.toContain("Fix Hook");
    expect(render("v:42")).toContain("Shorten intro");
    expect(render("v:42")).not.toContain("button");
    expect(render("v:43")).toContain("Fix Hook");
  });

  it.each([null, "v:42"])("always shows applicable Low Data without a remove control for %s", (unitKey) => {
    const payload = { tags: [], hidden: [{ unit_key: unitKey, code: "low_data" }] };
    for (const manager of [true, false]) {
      expect(feedbackState(payload, manager).hidden.size).toBe(0);
      const html = renderToStaticMarkup(createElement(TagList, {
        unitKey, tags: [], automatic: [{ code: "low_data", label: "Low Data" }],
        hidden: new Set(["low_data"]), save: manager ? vi.fn() : undefined,
      }));
      expect(html).toContain(">Low Data<");
      expect(html).not.toContain("Remove tag Low Data");
    }
  });

  it("excludes manager-only codes from the editor view", () => {
    const input = {
      tags: [],
      hidden: [
        { unit_key: null, code: "excellent" },
        { unit_key: "v:42", code: "winner_iterate" },
        { unit_key: "v:42", code: "fix_body" },
      ],
    };
    expect(feedbackState(input, true).hidden.get(null)).toEqual(new Set(["excellent"]));
    expect(feedbackState(input, false).hidden).toEqual(new Map([["v:42", new Set(["fix_body"])]]));
  });

  it("does not misreport an invalid dismissal as a length error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 400 })));
    await expect(saveFeedback(url, {
      action: "visibility", unit_key: null, code: "fix_hook", hidden: true,
    })).rejects.toThrow("Invalid tag or target");
  });

  it.each([[null, "excellent"], ["v:42", "fix_hook"]] as const)(
    "lets managers remove and restore automatic tags on %s", async (unit_key, code) => {
      const request = vi.fn().mockImplementation(async () => new Response());
      vi.stubGlobal("fetch", request);
      const html = renderToStaticMarkup(createElement(TagList, {
        unitKey: unit_key, tags: [], automatic: [{ code, label: code }], save: vi.fn(),
      }));
      expect(html).not.toContain("Remove tag");
      expect(html).toContain('aria-haspopup="dialog"');
      for (const hidden of [true, false]) {
        await saveFeedback(url, { action: "visibility", code, unit_key, hidden });
        expect(request).toHaveBeenLastCalledWith(url, expect.objectContaining({
          method: "PUT", body: JSON.stringify({ code, unit_key, hidden }),
        }));
      }
    },
  );

  it.each([401, 403, 404, 500])("handles refresh failure %i without leaking private data", async (status) => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), { clearInterval }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
    const publish = vi.fn();
    const stop = watchTags(url, true, publish);
    try {
      await vi.waitFor(() => expect(publish).toHaveBeenCalledWith(status === 500 ? "retry" : "clear"));
    } finally {
      stop();
    }
  });
});

describe("tag popover", () => {
  it("lists tags above the input and only offers permitted actions", () => {
    const html = renderToStaticMarkup(createElement(TagEditor, {
      input: { current: null },
      unitKey: video.unit_key,
      save: vi.fn(),
      visibility: "Visible to this editor",
      items: [
        { key: "low_data", label: "Low Data", chip: "Low Data", remove: null },
        { key: video.id, label: video.label, chip: video.label, remove: { action: "remove", id: video.id } },
        { key: "fix_hook", label: "Fix Hook", chip: "Fix Hook",
          remove: { action: "visibility", unit_key: video.unit_key, code: "fix_hook", hidden: true } },
      ],
      hidden: new Set(["short_video", "low_data"]),
      restoreLabels: { short_video: "<15s" },
    }));
    expect(html).toContain("Locked");
    expect(html).not.toContain("Remove tag Low Data");
    expect(html).toContain("Remove tag Shorten intro");
    expect(html).toContain("Remove tag Fix Hook");
    expect(html).toContain('aria-label="Tag text"');
    expect(html.indexOf("Remove tag Fix Hook")).toBeLessThan(html.indexOf("<input"));
    expect(html).toContain("Restore &lt;15s");
    expect(html).not.toContain("Restore low data");
  });
});
