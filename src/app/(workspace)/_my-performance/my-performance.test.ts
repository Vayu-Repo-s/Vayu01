import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MyPerformance } from "@/lib/analytics/payloads";
import * as feedback from "../_feedback/tags";
import { MyPerformanceDashboard, MyPerformanceView } from "./dashboard";
import { MyPerformanceGate } from "./gate";
import {
  craftTags,
  hoursLabel,
  myPerformanceFailure,
  operationsScoreLabel,
  periodError,
  periodFilters,
  watchMyPerformance,
} from "./model";

const membership = vi.hoisted(() => vi.fn());
const search = vi.hoisted(() => ({ value: "" }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search.value),
  usePathname: () => "/my-performance",
}));
vi.mock("../membership", () => ({ currentWorkspace: membership }));
vi.mock("next/cache", () => ({ io: async () => {} }));
vi.mock("../shell", () => ({ metricsUpdatedEvent: "vayu:metrics-updated" }));

afterEach(() => {
  search.value = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const sample: MyPerformance = {
  editor_id: 3,
  display_name: "Karan Patel",
  level: "intern",
  avatar_url: "/api/workspaces/7/avatars/11111111-1111-4111-8111-111111111111.png",
  date_from: "2026-11-21",
  date_to: "2026-12-20",
  settling_since: "2026-12-17",
  attribution_settling: true,
  hook_rate_pct: 32.5,
  hold_rate_pct: 21.4,
  win_rate_pct: 40,
  total_units: 5,
  approved_videos: 4,
  creative_score: 74,
  operations_score: 82,
  volume_score: 40,
  overall_score: 70.9,
  low_data: { hook: false, hold: true },
  operations: {
    completed_briefs: 0,
    avg_revisions: null,
    first_pass_approval_rate_pct: null,
    avg_response_hours: 1.5,
    avg_creation_hours: null,
    avg_revision_hours: null,
    on_time_delivery_rate_pct: null,
  },
  videos: [
    {
      creative_unit_key: "vid-1",
      thumbnail_url: "https://cdn.example.org/thumb.jpg",
      ad_name: "Hook Test A",
      roles: ["hook", "full"],
      hook_rate_pct: 38.2,
      hold_rate_pct: 64.1,
      short_video_flag: true,
      attribution_settling: true,
      diagnostic_tag: "strong_craft",
    },
    {
      creative_unit_key: "vid-2",
      thumbnail_url: "javascript:alert(1)",
      ad_name: null,
      roles: ["body"],
      hook_rate_pct: 19,
      hold_rate_pct: null,
      short_video_flag: false,
      attribution_settling: false,
      diagnostic_tag: "fix_hook",
    },
  ],
};

describe("MyPerformanceGate", () => {
  it.each(["editor", "owner", "admin"])("passes the server workspace for %s", async (role) => {
    membership.mockResolvedValue({ id: 7, role });
    const element = await MyPerformanceGate();
    expect(element.type).toBe(MyPerformanceDashboard);
    expect(element.props).toMatchObject({ workspace: 7 });
  });
});

describe("MyPerformanceDashboard filter", () => {
  const render = () =>
    renderToStaticMarkup(createElement(MyPerformanceDashboard, { workspace: 7, today: "2026-12-20" }));

  it("shows the period beside a closed Filter button, with no exposed date fields", () => {
    const html = render();
    expect(html).toContain("Nov 21 – Dec 20, 2026");
    expect(html).toContain("Filter");
    expect(html).not.toContain('type="date"');
    expect(html).not.toContain("sr-only");
  });
  it("marks dates from the URL as an active filter", () => {
    search.value = "from=2026-12-01&to=2026-12-05";
    const html = render();
    expect(html).toContain("Dec 1 – Dec 5, 2026");
    expect(html).toContain("> active</span>");
  });
});

describe("period helpers and labels", () => {
  it("strips manager filters and validates date bounds", () => {
    const query = periodFilters(
      new URLSearchParams("from=2026-12-01&to=2026-12-20&product_id=5&role=hook"),
      "2026-12-20",
    );
    expect(query.toString()).toBe("from=2026-12-01&to=2026-12-20");
    expect(periodError(query)).toBeNull();
    expect(periodError(new URLSearchParams("from=2026-12-21&to=2026-12-20"))).toBeTruthy();
    expect(periodError(new URLSearchParams("from=2025-01-01&to=2026-12-20"))).toBeTruthy();
  });

  it("checks operations_score nullability even with zero completed briefs", () => {
    expect(operationsScoreLabel({ operations_score: 82 })).toBe("82");
    expect(operationsScoreLabel({ operations_score: 0 })).toBe("0");
    expect(operationsScoreLabel({ operations_score: null })).toBe("N/A");
    expect(hoursLabel(null)).toBe("—");
    expect(hoursLabel(1.5)).toBe("1.5h");
  });

  it("maps unlinked profile errors (403 no_editor_profile and 404) cleanly", () => {
    expect(myPerformanceFailure(403, "no_editor_profile").kind).toBe("unlinked");
    expect(myPerformanceFailure(404).kind).toBe("unlinked");
    expect(myPerformanceFailure(403).kind).toBe("error");
    expect(myPerformanceFailure(401).kind).toBe("error");
    expect(myPerformanceFailure(422).kind).toBe("error");
  });
});

describe("watchMyPerformance", () => {
  it("skips Strict Mode immediate disposal without fetching", async () => {
    const events = new EventTarget();
    vi.stubGlobal("window", events);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const publish = vi.fn();
    const stop = watchMyPerformance(7, "/api/workspaces/7/my-performance", publish);
    stop();
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("refreshes only for matching workspace events, cancels in-flight requests, and leaves settled signals intact", async () => {
    const events = new EventTarget();
    vi.stubGlobal("window", events);
    const requests: { url: string; signal: AbortSignal; reply: (body: unknown, status?: number) => void }[] = [];
    vi.stubGlobal(
      "fetch",
      (url: string, { signal }: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          requests.push({
            url,
            signal,
            reply: (body, status = 200) => resolve(Response.json(body, { status })),
          });
        }),
    );

    const url = "/api/workspaces/7/my-performance?from=2026-11-21&to=2026-12-20";
    const emit = (workspaceId: number) =>
      events.dispatchEvent(new CustomEvent("vayu:metrics-updated", { detail: { workspaceId } }));
    const publish = vi.fn();
    const stop = watchMyPerformance(7, url, publish);
    try {
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      emit(9);
      expect(requests).toHaveLength(1);
      requests[0].reply({ performance: sample });
      await vi.waitFor(() => expect(publish).toHaveBeenCalledWith({ key: url, data: sample }));

      emit(7);
      emit(7);
      expect(requests).toHaveLength(3);
      expect(requests[0].signal.aborted).toBe(false);
      expect(requests[1].signal.aborted).toBe(true);
      requests[2].reply({ error: { reason: "no_editor_profile" } }, 403);
      await vi.waitFor(() =>
        expect(publish).toHaveBeenLastCalledWith({
          key: url,
          failure: {
            kind: "unlinked",
            message: "No active editor profile is linked to your account in this workspace.",
          },
        }),
      );
    } finally {
      stop();
    }
    expect(requests[2].signal.aborted).toBe(false);
  });
});

describe("MyPerformanceView", () => {
  it("renders editor craft metrics, operations, and avatars without any financial fields", () => {
    const html = renderToStaticMarkup(createElement(MyPerformanceView, { workspace: 7, data: sample }));
    expect(html).toContain("Karan Patel");
    expect(html).toContain("Intern");
    expect(html).toContain(sample.avatar_url!);
    expect(html).toContain("32.5%");
    expect(html).toContain("21.4%");
    expect(html).toContain("40%");
    expect(html).toContain("Low Data");
    expect(html).toContain("82");
    expect(html).toContain("1.5h");
    expect(html).toContain("Completion hold rate");
    expect(html).toContain("Hook, Hold, CTR, and Win Rate");
    // Wait for dismissals before displaying any automatic video tags.
    expect(html).not.toContain("&lt;15s");
    expect(html).not.toContain(craftTags.strong_craft);
    expect(html).not.toContain(craftTags.fix_hook);
    expect(html).not.toContain("javascript:");
    expect(html).not.toMatch(/spend|revenue|roas|cpa|cpc|cpm|purchases|currency|qualified|winner/i);
  });

  it("renders only the remaining craft badges after loading dismissals", () => {
    const hidden = new Set<string>();
    vi.spyOn(feedback, "FeedbackTags").mockImplementation((props) =>
      createElement(feedback.TagList, { ...props, tags: [], hidden }),
    );
    const render = () => renderToStaticMarkup(createElement(MyPerformanceView, { workspace: 7, data: sample }));
    const html = render();
    expect(html).toContain("&lt;15s");
    expect(html).toContain(craftTags.strong_craft);
    expect(html).toContain(craftTags.fix_hook);
    hidden.add("fix_hook");
    expect(render()).not.toContain(craftTags.fix_hook);
    expect(render()).toContain(craftTags.strong_craft);
  });

  it("drops avatar URLs pointing at a different workspace", () => {
    const otherAvatar = "/api/workspaces/99/avatars/11111111-1111-4111-8111-111111111111.png";
    const html = renderToStaticMarkup(
      createElement(MyPerformanceView, { workspace: 7, data: { ...sample, avatar_url: otherAvatar } }),
    );
    expect(html).not.toContain(otherAvatar);
    expect(html).toContain("KP");
  });
});
