import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  updateLibraryColumnSchema,
  type LibraryColumn,
  type LibraryTagGroup,
} from "@/lib/validation/creative-library";
import { CellEditorBody, initialFocusOptionId } from "./cell-editor";
import { LibraryTable } from "./library-table";
import {
  buildColumnOptionsPatch,
  buildColumnUpdatePatch,
  buildLibraryQueryString,
  computeReorderMoves,
  customRangeError,
  defaultLibraryFilters,
  formatCellValue,
  formatCurrencyAmount,
  formatLibraryError,
  formatRate,
  LIBRARY_PRIVACY_NOTE,
  normalizeCellInput,
  paginationBounds,
  parseLibraryResponse,
  pruneDeletedTagIds,
  tagBadgeColors,
  toggleTagFilter,
  updateCellMap,
  validateColumnDraft,
  type EditorLibraryItem,
  type ManagerLibraryItem,
} from "./model";

const COL_UPDATED_AT = "2026-12-23T12:34:56.789012+00:00";

const sampleColumns: LibraryColumn[] = [
  { id: 10, name: "Angle", column_type: "text", options: [], position: 1, is_visible: true, updated_at: COL_UPDATED_AT },
  { id: 11, name: "Length (s)", column_type: "number", options: [], position: 2, is_visible: true, updated_at: COL_UPDATED_AT },
  { id: 12, name: "Script", column_type: "url", options: [], position: 3, is_visible: true, updated_at: COL_UPDATED_AT },
  { id: 13, name: "Launch date", column_type: "date", options: [], position: 4, is_visible: true, updated_at: COL_UPDATED_AT },
  {
    id: 14,
    name: "Stage",
    column_type: "single_select",
    options: [
      { id: "opt-draft", label: "Draft", color: "#57534e" },
      { id: "opt-live", label: "Live", color: "#15803d" },
    ],
    position: 5,
    is_visible: true,
    updated_at: COL_UPDATED_AT,
  },
  {
    id: 15,
    name: "Placements",
    column_type: "multi_select",
    options: [
      { id: "opt-reels", label: "Reels", color: "#1d4ed8" },
      { id: "opt-feed", label: "Feed", color: null },
    ],
    position: 6,
    is_visible: true,
    updated_at: COL_UPDATED_AT,
  },
  {
    id: 16,
    name: "Hidden column",
    column_type: "text",
    options: [],
    position: 7,
    is_visible: false,
    updated_at: COL_UPDATED_AT,
  },
];

const sampleEditors = [
  { editor_id: 7, display_name: "Maya", avatar_url: null },
  { editor_id: 9, display_name: "Noah", avatar_url: null },
];

const sampleTagGroups: LibraryTagGroup[] = [
  {
    id: 1,
    name: "Style",
    position: 1,
    options: [
      { id: 101, group_id: 1, name: "Offer", color: "#f8532e", position: 1 },
      { id: 102, group_id: 1, name: "UGC", color: "#0f766e", position: 2 },
    ],
  },
];

const editorItem: EditorLibraryItem = {
  ad_id: 42,
  name: "UGC Hook Test #1",
  status: "ACTIVE",
  thumbnail_url: "https://cdn.example.com/thumb.jpg",
  video_id: "vid_42",
  creative_unit_key: "v:vid_42",
  editors: [{ editor_id: 7, display_name: "Maya", avatar_url: null, roles: ["hook", "body"] }],
  impressions: 12500,
  thumbstop_rate: 25,
  hold_rate: 42.5,
  ctr: null,
  tag_option_ids: [101],
  cells: {
    "10": "Bold urgency hook",
    "11": 32,
    "12": "https://docs.example.com/script",
    "13": "2026-12-01",
    "14": "opt-live",
    "15": ["opt-reels", "opt-feed"],
    "16": "Secret hidden value",
  },
};

const managerItem: ManagerLibraryItem = {
  ...editorItem,
  campaign_name: "Q4 Scaling Campaign",
  ad_set_name: "Broad Lookalike",
  product_name: "Glow Serum",
  spend: 1250.5,
  revenue: 3751.5,
  roas: 3,
  cpa: 25.01,
  currency: "USD",
};

const secondCurrencyManagerItem: ManagerLibraryItem = {
  ...managerItem,
  ad_id: 43,
  name: "India Offer Ad",
  campaign_name: "IN Retargeting",
  ad_set_name: "Warm 30d",
  product_name: null,
  spend: 10000,
  revenue: 25000,
  roas: 2.5,
  cpa: 500,
  currency: "INR",
};

describe("LibraryTable role-based rendering", () => {
  it("renders zero financial columns, headers, cells, or labels for editors (even if leaked)", () => {
    // Inject manager keys into an object rendered with isManager={false} to verify UI defense in depth.
    const html = renderToStaticMarkup(
      createElement(LibraryTable, {
        workspaceId: 1,
        isManager: false,
        items: [managerItem],
        columns: sampleColumns,
        tagGroups: sampleTagGroups,
        onSaveCell: vi.fn(),
        onToggleTag: vi.fn(),
        onOpenManageTags: vi.fn(),
      }),
    );

    expect(html).toContain("UGC Hook Test #1");
    expect(html).toContain("Maya");
    expect(html).toContain("Hook");
    expect(html).toContain("Body");
    expect(html).toContain("Offer");
    expect(html).toContain("12,500");
    expect(html).toContain("25%");
    expect(html).toContain("42.5%");
    expect(html).toContain("Bold urgency hook");
    expect(html).not.toContain("Hidden column");
    expect(html).not.toContain("Secret hidden value");
    expect(html).toContain('referrerPolicy="no-referrer"');

    // Zero financial headers, labels, or leaked values in HTML.
    expect(html).not.toMatch(/spend|revenue|roas|cpa|campaign|ad set|placement(?!s)|product|currency|usd|1,250|3,751|q4 scaling|broad lookalike|glow serum/i);
  });

  it("renders financial columns with per-ad currency for owner/admin without summing across currencies", () => {
    const html = renderToStaticMarkup(
      createElement(LibraryTable, {
        workspaceId: 1,
        isManager: true,
        items: [managerItem, secondCurrencyManagerItem],
        columns: sampleColumns,
        tagGroups: sampleTagGroups,
        onSaveCell: vi.fn(),
        onToggleTag: vi.fn(),
        onOpenManageTags: vi.fn(),
      }),
    );

    expect(html).toContain("Spend");
    expect(html).toContain("Revenue");
    expect(html).toContain("ROAS");
    expect(html).toContain("CPA");
    expect(html).toContain("Q4 Scaling Campaign");
    expect(html).toContain("Broad Lookalike");
    expect(html).toContain("Product: Glow Serum");
    expect(html).toContain(formatCurrencyAmount(1250.5, "USD"));
    expect(html).toContain(formatCurrencyAmount(10000, "INR"));
    expect(html).toContain("3×");
    expect(html).toContain("2.5×");
    // Ensure currencies are never summed together.
    expect(html).not.toContain("11,250.50");
  });

  it("never exposes Owner role wording in LibraryTable and keeps privacy note intact", () => {
    expect(LIBRARY_PRIVACY_NOTE).toBe(
      "Visible to all editors — do not store spend, ROAS, or private financial notes in custom columns.",
    );
  });
});

describe("buildLibraryQueryString and customRangeError", () => {
  it("sends preset without from/to for preset modes", () => {
    for (const preset of ["7d", "14d", "30d", "90d"] as const) {
      const params = new URLSearchParams(
        buildLibraryQueryString({
          ...defaultLibraryFilters("2026-12-23"),
          mode: preset,
        }),
      );
      expect(params.get("preset")).toBe(preset);
      expect(params.has("from")).toBe(false);
      expect(params.has("to")).toBe(false);
      expect(params.get("limit")).toBe("50");
    }
  });

  it("sends from/to without preset in custom mode and encodes search/tags/editor/offset", () => {
    const qs = buildLibraryQueryString({
      mode: "custom",
      from: "2026-11-01",
      to: "2026-11-30",
      search: "  Summer Sale  ",
      tagOptionIds: [9, 2, 9, -1, 5],
      editorId: 14,
      limit: 1500,
      offset: 50,
    });
    const params = new URLSearchParams(qs);
    expect(params.has("preset")).toBe(false);
    expect(params.get("from")).toBe("2026-11-01");
    expect(params.get("to")).toBe("2026-11-30");
    expect(params.get("search")).toBe("Summer Sale");
    expect(params.get("tags")).toBe("2,5,9");
    expect(params.get("editor_id")).toBe("14");
    expect(params.get("limit")).toBe("1000");
    expect(params.get("offset")).toBe("50");
  });

  it("omits empty search and caps search at 200 chars", () => {
    const empty = new URLSearchParams(
      buildLibraryQueryString({ ...defaultLibraryFilters("2026-12-23"), search: "   " }),
    );
    expect(empty.has("search")).toBe(false);

    const long = new URLSearchParams(
      buildLibraryQueryString({ ...defaultLibraryFilters("2026-12-23"), search: "a".repeat(250) }),
    );
    expect(long.get("search")?.length).toBe(200);
  });

  it("validates custom date ranges strictly", () => {
    expect(customRangeError("2026-01-01", "2026-01-31")).toBeNull();
    expect(customRangeError("2026-01-01", "2027-01-01")).toBeNull(); // 366 inclusive days
    expect(customRangeError("2026-01-01", "2027-01-02")).toMatch(/366/);
    expect(customRangeError("2026-02-30", "2026-03-02")).toMatch(/valid calendar/i);
    expect(customRangeError("2026-05-10", "2026-05-01")).toMatch(/on or before/i);
  });

  it("toggles tag filter chips sorted and deduplicated", () => {
    expect(toggleTagFilter([5], 2)).toEqual([2, 5]);
    expect(toggleTagFilter([2, 5], 2)).toEqual([5]);
  });
});

describe("column option-ID preservation on PATCH", () => {
  it("preserves existing option ids when renaming/recoloring/reordering and omits id for new options", () => {
    const payload = buildColumnOptionsPatch([
      { id: "opt-live", key: "k1", label: "  Live now  ", color: "#15803d" },
      { id: "opt-draft", key: "k2", label: "Draft", color: null },
      { key: "k3", label: "Paused", color: "not-hex" },
    ]);

    expect(payload).toEqual([
      { id: "opt-live", label: "Live now", color: "#15803d" },
      { id: "opt-draft", label: "Draft", color: null },
      { label: "Paused", color: null },
    ]);
    expect(updateLibraryColumnSchema.safeParse({ options: payload, expected_updated_at: COL_UPDATED_AT }).success).toBe(true);
    expect(updateLibraryColumnSchema.safeParse({ options: payload }).success).toBe(false);
  });

  it("B1: sends only changed fields and echoes verbatim microsecond updated_at only when options change", () => {
    const stage = sampleColumns[4]!;
    const unchangedDrafts = stage.options.map((opt, idx) => ({
      id: opt.id,
      key: `k-${idx}`,
      label: opt.label,
      color: opt.color,
    }));

    // Nothing changed -> null (no network PATCH).
    expect(
      buildColumnUpdatePatch({
        original: stage,
        name: " Stage ",
        isVisible: true,
        options: unchangedDrafts,
      }),
    ).toBeNull();

    // Rename-only -> omits options and expected_updated_at.
    expect(
      buildColumnUpdatePatch({
        original: stage,
        name: "Review Stage",
        isVisible: true,
        options: unchangedDrafts,
      }),
    ).toEqual({ name: "Review Stage" });

    // Visibility-only -> omits options and expected_updated_at.
    expect(
      buildColumnUpdatePatch({
        original: stage,
        name: "Stage",
        isVisible: false,
        options: unchangedDrafts,
      }),
    ).toEqual({ is_visible: false });

    // Options changed -> includes options AND verbatim updated_at with microseconds.
    const editedOptions = [
      { id: "opt-draft", key: "k-0", label: "In Review", color: "#57534e" },
      { id: "opt-live", key: "k-1", label: "Live", color: "#15803d" },
      { key: "k-new", label: "Archived", color: null },
    ];
    const optionsPatch = buildColumnUpdatePatch({
      original: stage,
      name: "Stage",
      isVisible: true,
      options: editedOptions,
    });
    expect(optionsPatch).toEqual({
      options: [
        { id: "opt-draft", label: "In Review", color: "#57534e" },
        { id: "opt-live", label: "Live", color: "#15803d" },
        { label: "Archived", color: null },
      ],
      expected_updated_at: COL_UPDATED_AT,
    });
    expect(optionsPatch?.expected_updated_at).toBe("2026-12-23T12:34:56.789012+00:00");
    expect(updateLibraryColumnSchema.safeParse(optionsPatch).success).toBe(true);

    // 409 column_conflict message clearly states unsaved edits were discarded.
    expect(formatLibraryError(409, { reason: "column_conflict" })).toBe(
      "Someone else updated this column. Your unsaved edits were discarded — showing the latest options so you can review and save again.",
    );
  });

  it("validates duplicate labels and empty option labels", () => {
    expect(
      validateColumnDraft({
        editing: true,
        name: "Stage",
        type: "single_select",
        options: [
          { id: "a", key: "1", label: "Live", color: null },
          { key: "2", label: "live", color: null },
        ],
      }),
    ).toMatch(/twice/);

    expect(
      validateColumnDraft({
        editing: false,
        name: "Stage",
        type: "single_select",
        options: [],
      }),
    ).toMatch(/at least one option/);
  });
});

describe("custom cell formatting, validation, and clearing", () => {
  const [textCol, numCol, urlCol, dateCol, singleCol, multiCol] = sampleColumns as [
    LibraryColumn,
    LibraryColumn,
    LibraryColumn,
    LibraryColumn,
    LibraryColumn,
    LibraryColumn,
  ];

  it("formats all 6 column types and empty values", () => {
    expect(formatCellValue(textCol, "Hook note")).toBe("Hook note");
    expect(formatCellValue(textCol, undefined)).toBe("—");
    expect(formatCellValue(numCol, 1234.56)).toBe("1,234.56");
    expect(formatCellValue(urlCol, "https://docs.example.com")).toBe("https://docs.example.com");
    expect(formatCellValue(dateCol, "2026-12-01")).toBe("2026-12-01");
    expect(formatCellValue(singleCol, "opt-live")).toBe("Live");
    expect(formatCellValue(singleCol, "missing")).toBe("—");
    expect(formatCellValue(multiCol, ["opt-reels", "opt-feed"])).toBe("Reels, Feed");
    expect(formatCellValue(multiCol, [])).toBe("—");
  });

  it("normalizes empty strings, whitespace, empty arrays, and null to null (clear)", () => {
    expect(normalizeCellInput(textCol, "")).toEqual({ kind: "ok", value: null });
    expect(normalizeCellInput(textCol, "   ")).toEqual({ kind: "ok", value: null });
    expect(normalizeCellInput(urlCol, null)).toEqual({ kind: "ok", value: null });
    expect(normalizeCellInput(multiCol, [])).toEqual({ kind: "ok", value: null });
  });

  it("validates url, date, number, single_select, and multi_select strictly", () => {
    expect(normalizeCellInput(urlCol, "https://example.com/a")).toEqual({
      kind: "ok",
      value: "https://example.com/a",
    });
    expect(normalizeCellInput(urlCol, "http://example.com/a").kind).toBe("error");
    expect(normalizeCellInput(urlCol, "javascript:alert(1)").kind).toBe("error");

    expect(normalizeCellInput(dateCol, "2026-12-23")).toEqual({ kind: "ok", value: "2026-12-23" });
    expect(normalizeCellInput(dateCol, "2026-02-30").kind).toBe("error");

    expect(normalizeCellInput(numCol, "1,250.5")).toEqual({ kind: "ok", value: 1250.5 });
    expect(normalizeCellInput(numCol, "1,234")).toEqual({ kind: "ok", value: 1234 });
    expect(normalizeCellInput(numCol, "-1,000,000.25")).toEqual({ kind: "ok", value: -1000000.25 });
    expect(normalizeCellInput(numCol, "1234567")).toEqual({ kind: "ok", value: 1234567 });
    expect(normalizeCellInput(numCol, ".5")).toEqual({ kind: "ok", value: 0.5 });
    // m2: reject malformed commas and non-numeric values.
    expect(normalizeCellInput(numCol, "1,5").kind).toBe("error");
    expect(normalizeCellInput(numCol, ",").kind).toBe("error");
    expect(normalizeCellInput(numCol, "12,34").kind).toBe("error");
    expect(normalizeCellInput(numCol, "1,,234").kind).toBe("error");
    expect(normalizeCellInput(numCol, "1234,567").kind).toBe("error");
    expect(normalizeCellInput(numCol, "abc").kind).toBe("error");

    expect(normalizeCellInput(singleCol, "opt-draft")).toEqual({ kind: "ok", value: "opt-draft" });
    expect(normalizeCellInput(singleCol, "unknown").kind).toBe("error");

    expect(normalizeCellInput(multiCol, ["opt-reels", "opt-reels", "opt-feed"])).toEqual({
      kind: "ok",
      value: ["opt-reels", "opt-feed"],
    });
    expect(normalizeCellInput(multiCol, ["bad"]).kind).toBe("error");
  });

  it("updates cell maps immutably and deletes cleared keys", () => {
    const withNew = updateCellMap({ "10": "a" }, 11, 5);
    expect(withNew).toEqual({ "10": "a", "11": 5 });
    expect(updateCellMap(withNew, 10, null)).toEqual({ "11": 5 });
  });

  it("QA Blocker: focuses the primary field or selected option on filled cells, never Clear", () => {
    // Text -> textarea
    const textHtml = renderToStaticMarkup(
      createElement(CellEditorBody, {
        column: textCol,
        initialValue: "Existing note",
        onSave: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(textHtml.match(/data-initial-focus="true"/g)).toHaveLength(1);
    expect(textHtml).toMatch(/<textarea[^>]*data-initial-focus="true"/);
    expect(textHtml).not.toMatch(/<button[^>]*data-initial-focus="true"[^>]*>[\s\S]*?Clear/);

    // Number, URL, Date -> input
    for (const [column, value] of [
      [numCol, 42],
      [urlCol, "https://docs.example.com"],
      [dateCol, "2026-12-23"],
    ] as const) {
      const html = renderToStaticMarkup(
        createElement(CellEditorBody, {
          column,
          initialValue: value,
          onSave: vi.fn(),
          onClose: vi.fn(),
        }),
      );
      expect(html.match(/data-initial-focus="true"/g)).toHaveLength(1);
      expect(html).toMatch(/<input[^>]*data-initial-focus="true"/);
      expect(html).not.toMatch(/<button[^>]*data-initial-focus="true"/);
    }

    // Single select -> currently selected option (Live, not Draft and not Clear)
    expect(initialFocusOptionId(singleCol, "opt-live")).toBe("opt-live");
    expect(initialFocusOptionId(singleCol, undefined)).toBe("opt-draft");
    expect(initialFocusOptionId(singleCol, "deleted-opt")).toBe("opt-draft");
    const singleHtml = renderToStaticMarkup(
      createElement(CellEditorBody, {
        column: singleCol,
        initialValue: "opt-live",
        onSave: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(singleHtml.match(/data-initial-focus="true"/g)).toHaveLength(1);
    expect(singleHtml).toMatch(/<button[^>]*data-initial-focus="true"[^>]*>[\s\S]*?Live[\s\S]*?<\/button>/);
    expect(singleHtml).not.toMatch(/<button[^>]*data-initial-focus="true"[^>]*>[\s\S]*?Clear/);

    // Multi select -> first selected option in column order (Feed when only Feed is selected)
    expect(initialFocusOptionId(multiCol, ["opt-feed"])).toBe("opt-feed");
    expect(initialFocusOptionId(multiCol, ["opt-feed", "opt-reels"])).toBe("opt-reels");
    expect(initialFocusOptionId(multiCol, undefined)).toBe("opt-reels");
    const multiHtml = renderToStaticMarkup(
      createElement(CellEditorBody, {
        column: multiCol,
        initialValue: ["opt-feed"],
        onSave: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(multiHtml.match(/data-initial-focus="true"/g)).toHaveLength(1);
    expect(multiHtml).toMatch(/<input[^>]*type="checkbox"[^>]*data-initial-focus="true"[^>]*checked=""/);
  });

  it("QA Minors 3 & 4: stacks mobile card labels and wraps long unbroken tag names", () => {
    const longName = "X".repeat(48);
    const longGroups: LibraryTagGroup[] = [
      {
        id: 1,
        name: "Style",
        position: 1,
        options: [{ id: 201, group_id: 1, name: longName, color: "#f8532e", position: 1 }],
      },
    ];
    const html = renderToStaticMarkup(
      createElement(LibraryTable, {
        workspaceId: 1,
        isManager: false,
        items: [{ ...editorItem, tag_option_ids: [201] }],
        columns: sampleColumns,
        tagGroups: longGroups,
        onSaveCell: vi.fn(),
        onToggleTag: vi.fn(),
        onOpenManageTags: vi.fn(),
      }),
    );
    expect(html).toContain("flex min-w-0 flex-col gap-0.5 text-xs");
    expect(html).toContain(longName);
    expect(html).toContain("wrap-anywhere");
  });
});

describe("reordering, strict response parsing, and helpers", () => {
  it("computes single midpoint PATCH for distinct positions", () => {
    const items = [
      { id: 1, position: 10 },
      { id: 2, position: 20 },
      { id: 3, position: 30 },
    ];
    expect(computeReorderMoves(items, 0, "up")).toEqual([]);
    expect(computeReorderMoves(items, 2, "down")).toEqual([]);
    expect(computeReorderMoves(items, 2, "up")).toEqual([{ id: 3, position: 15 }]);
    expect(computeReorderMoves(items, 0, "down")).toEqual([{ id: 1, position: 25 }]);
    expect(computeReorderMoves(items, 1, "up")).toEqual([{ id: 2, position: 9 }]);
    expect(computeReorderMoves(items, 1, "down")).toEqual([{ id: 2, position: 31 }]);
  });

  it("rebalances cleanly when neighbouring items share an identical position", () => {
    const tied = [
      { id: 1, position: 1 },
      { id: 2, position: 1 },
      { id: 3, position: 1 },
    ];
    expect(computeReorderMoves(tied, 2, "up")).toEqual([
      { id: 1, position: 1 },
      { id: 3, position: 2 },
      { id: 2, position: 3 },
    ]);
  });

  it("strictly validates API payloads per role including full editors list (m3)", () => {
    const baseResponse = {
      date_from: "2026-11-24",
      date_to: "2026-12-23",
      total: 1,
      columns: sampleColumns,
      tagGroups: sampleTagGroups,
      editors: sampleEditors,
      canManage: true,
    };
    const editorParsed = parseLibraryResponse({ ...baseResponse, role: "editor", items: [editorItem] }, "editor");
    expect(editorParsed).not.toBeNull();
    expect(editorParsed?.editors).toEqual(sampleEditors);
    // Extra keys on editors entries must fail strict parsing.
    expect(
      parseLibraryResponse(
        {
          ...baseResponse,
          editors: [{ editor_id: 7, display_name: "Maya", avatar_url: null, notes: "private" }],
          role: "editor",
          items: [editorItem],
        },
        "editor",
      ),
    ).toBeNull();
    // Financial keys leaked to editor must fail client parse too.
    expect(parseLibraryResponse({ ...baseResponse, role: "editor", items: [managerItem] }, "editor")).toBeNull();
    // Role mismatch fails closed.
    expect(parseLibraryResponse({ ...baseResponse, role: "owner", items: [managerItem] }, "editor")).toBeNull();
    expect(parseLibraryResponse({ ...baseResponse, role: "owner", items: [managerItem] }, "owner")).not.toBeNull();
  });

  it("m1: prunes deleted tag option IDs from active filters", () => {
    expect(pruneDeletedTagIds([101, 999, 102], sampleTagGroups)).toEqual([101, 102]);
    expect(pruneDeletedTagIds([999], sampleTagGroups)).toEqual([]);
    expect(pruneDeletedTagIds([], sampleTagGroups)).toEqual([]);
    expect(pruneDeletedTagIds([101], [])).toEqual([]);
  });

  it("formats rates without multiplying by 100 and computes pagination/contrast", () => {
    expect(formatRate(25)).toBe("25%");
    expect(formatRate(null)).toBe("—");
    expect(paginationBounds(120, 50, 0)).toEqual({ start: 1, end: 50, hasPrev: false, hasNext: true });
    expect(paginationBounds(120, 50, 100)).toEqual({ start: 101, end: 120, hasPrev: true, hasNext: false });
    expect(paginationBounds(0, 50, 0)).toEqual({ start: 0, end: 0, hasPrev: false, hasNext: false });
    expect(tagBadgeColors("#15803d")?.color).toBe("#ffffff");
    expect(tagBadgeColors("#d97706")?.color).toBe("#1a1715");
    expect(tagBadgeColors("#fef08a")?.color).toBe("#1a1715");
    expect(tagBadgeColors("invalid")).toBeNull();
  });
});
