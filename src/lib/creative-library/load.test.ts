import { describe, expect, it } from "vitest";
import { asDb, createFakeSupabase, ok, type FakeResult } from "@/test/fake-supabase";
import { buildLibraryQueryString, defaultLibraryFilters, parseLibraryResponse } from "@/app/(workspace)/_creative-library/model";
import { defaultLibraryQuery, parseLibraryQuery } from "@/lib/analytics/query";
import type { WorkspaceRole } from "@/lib/api/http";
import { loadCreativeLibrary } from "./load";

const NOW = new Date("2026-12-25T23:30:00Z");
const TODAY = "2026-12-25";
const WS = 10;

const editorItem = {
  ad_id: 5,
  name: "Hook test",
  status: "ACTIVE",
  thumbnail_url: null,
  video_id: null,
  creative_unit_key: "a:5",
  editors: [],
  impressions: 1000,
  thumbstop_rate: 25,
  hold_rate: 40,
  ctr: null,
  tag_option_ids: [31],
  cells: {},
};
const managerItem = {
  ...editorItem,
  campaign_name: "Launch",
  ad_set_name: "Set",
  product_name: null,
  spend: 98765,
  revenue: 300,
  roas: 2.49,
  cpa: 12.05,
  currency: "INR",
};
const page = (role: string, items: unknown[]) => ({ role, date_from: "2026-11-26", date_to: TODAY, total: items.length, items });
const column = { id: 7, name: "Notes", column_type: "text", options: [], position: 1, is_visible: true, updated_at: "2026-12-23T10:00:00.123456+00:00" };
const group = { id: 3, name: "Style", position: 1, options: [{ id: 31, group_id: 3, name: "Offer", color: null, position: 1 }] };
const editor = { editor_id: 1, display_name: "Ava", avatar_url: null };
const failed: FakeResult = { data: null, error: { code: "XX000", message: "db secret detail" } };

function setup(overrides: Record<string, FakeResult>) {
  const answers: Record<string, FakeResult> = {
    get_creative_library_editors: ok([editor]),
    creative_library_columns: ok([column]),
    creative_tag_groups: ok([group]),
    ...overrides,
  };
  const fake = createFakeSupabase({ respond: (call) => answers[call.table] ?? failed });
  const load = (role: WorkspaceRole) => loadCreativeLibrary({ supabase: asDb(fake), workspaceId: WS, role, query: defaultLibraryQuery(NOW) });
  return { fake, load };
}

describe("loadCreativeLibrary", () => {
  it.each([
    ["owner", managerItem],
    ["admin", managerItem],
    ["editor", editorItem],
  ] as const)("returns an %s's library in the shape the page keeps", async (role, item) => {
    const { fake, load } = setup({ get_creative_library_items: ok(page(role, [item])) });
    const library = { ...page(role, [item]), columns: [column], tagGroups: [group], editors: [editor], canManage: true };
    expect(await load(role)).toEqual({ kind: "ok", library });
    expect(parseLibraryResponse(library, role)).toEqual(library);
    expect(fake.calls).toHaveLength(4);
    expect(fake.calls.find((call) => call.table === "get_creative_library_items")?.payload).toEqual({
      p_workspace_id: WS,
      p_date_from: "2026-11-26",
      p_date_to: TODAY,
      p_limit: 50,
      p_offset: 0,
    });
  });

  it.each([
    ["financial items", page("editor", [managerItem])],
    ["a manager's page", page("owner", [managerItem])],
  ])("never gives an editor %s", async (_name, data) => {
    const { load } = setup({ get_creative_library_items: ok(data) });
    const result = await load("editor");
    if (result.kind === "ok") throw new Error("expected an error");
    expect(result.response.status).toBe(500);
    expect(await result.response.text()).not.toMatch(/spend|98765|INR/);
  });

  it.each(["get_creative_library_items", "creative_library_columns", "creative_tag_groups", "get_creative_library_editors"])(
    "fails as a whole when %s fails",
    async (table) => {
      const { load } = setup({ get_creative_library_items: ok(page("owner", [managerItem])), [table]: failed });
      const result = await load("owner");
      if (result.kind === "ok") throw new Error("expected an error");
      expect(result.response.status).toBe(500);
      expect(await result.response.text()).not.toContain("secret");
    },
  );
});

it("the default query is the page's first request", () => {
  const first = buildLibraryQueryString(defaultLibraryFilters(TODAY));
  expect(first).toBe("preset=30d&limit=50");
  expect(parseLibraryQuery(new URLSearchParams(first), NOW)).toEqual({ kind: "ok", query: defaultLibraryQuery(NOW) });
});
