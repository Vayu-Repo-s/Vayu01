import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import * as shared from "../_manage/shared";
import { BriefsGate } from "./gate";
import { BriefForm, SubmitVideoForm, Workflow } from "./forms";
import { AssignedBriefs, BriefDetail, ManagerBriefs } from "./board";

const membership = vi.hoisted(() => vi.fn());
vi.mock("../membership", () => ({ currentWorkspace: membership }));
vi.mock("next/cache", () => ({ io: async () => {} }));
afterEach(() => {
  vi.restoreAllMocks();
});

const editorRows = [
  { id: 1, product_id: 42, status: "waiting_for_review", role: "hook", title: "Intro", source: "editor_submitted" },
  { id: 2, product_id: 43, status: "assigned", role: "cta", title: "Outro", source: "admin_assigned" },
];

function mockEditorReads(optionsError?: string) {
  const base = { error: undefined, notice: null, reload: vi.fn() };
  return vi.spyOn(shared, "useResource").mockImplementation((url: string) => {
    if (!url.endsWith("/briefs/options")) return { ...base, data: { briefs: editorRows } };
    if (optionsError)
      return { ...base, data: undefined, error: optionsError, notice: createElement("p", null, optionsError) };
    return {
      ...base,
      data: {
        products: [
          { id: 42, name: "Glow Serum", is_active: true },
          { id: 43, name: "Retired Mask", is_active: false },
        ],
      },
    };
  });
}

it("names editors' products from the options route without reading manager catalogs", async () => {
  membership.mockResolvedValue({ id: 7, role: "editor" });
  const read = mockEditorReads();
  const view = await BriefsGate();
  expect(view.type).toBe(AssignedBriefs);
  expect(view.props).toEqual({ base: "/api/workspaces/7" });
  const html = renderToStaticMarkup(view);
  expect(read.mock.calls.map(([url]) => url)).toEqual([
    "/api/workspaces/7/briefs/options",
    "/api/workspaces/7/briefs",
  ]);
  expect(html).toMatch(/<h1[^>]*>My Submissions<\/h1>/);
  expect(html).toContain("Submit video");
  expect(html).toContain("Glow Serum · Hook · Turnaround clock paused");
  expect(html).toContain("Retired Mask · CTA");
  expect(html.match(/Self-submitted/g)).toHaveLength(1);
  expect(html).not.toMatch(/Product #|Assign submission|value="approve"|ROAS|Spend|Revenue/i);
});

it("keeps editors' submissions readable when product names fail to load", () => {
  mockEditorReads("Could not load products.");
  const html = renderToStaticMarkup(createElement(AssignedBriefs, { base: "/api/workspaces/7" }));
  expect(html).toContain("Could not load products.");
  expect(html).toContain("Intro");
  expect(html).not.toContain("Product #");
});

it.each(["editor_submitted", "admin_assigned"])("labels a %s detail", (source) => {
  vi.spyOn(shared, "useResource").mockReturnValue({
    error: undefined,
    notice: null,
    reload: vi.fn(),
    data: {
      brief: { source, status: "waiting_for_review", assigned_at: "2026-12-01T12:00:00Z" },
      revisions: [],
    },
  });
  const html = renderToStaticMarkup(
    createElement(BriefDetail, { url: "/api/workspaces/7/briefs/2", manager: true, onSave: vi.fn() }),
  );
  const self = source === "editor_submitted";
  expect(html.includes("Self-submitted")).toBe(self);
  expect(html).toContain(self ? "Submitted " : "Assigned ");
});

it("offers only active products in the Submit video form", () => {
  const props = { url: "/briefs/submit", onSave: vi.fn(), onClose: vi.fn() };
  const products = [
    { id: 1, name: "Active", is_active: true },
    { id: 2, name: "Old", is_active: false },
  ];
  const html = renderToStaticMarkup(createElement(SubmitVideoForm, { ...props, products }));
  expect(html).toContain('method="post"');
  for (const name of ["product_id", "role", "title", "drive_url", "notes"])
    expect(html).toContain(`name="${name}"`);
  for (const label of ["Full video", "Hook", "Body", "CTA", "Active"]) expect(html).toContain(`>${label}</option>`);
  expect(html).not.toContain("Old");
  expect(html).not.toMatch(/name="(source|editor_id)"/);

  const empty = renderToStaticMarkup(createElement(SubmitVideoForm, { ...props, products: products.slice(1) }));
  expect(empty).toContain("no active products yet");
  expect(empty).not.toContain("<form");
});

it.each([true, false])("shows revision history and safe links, manager=%s", (manager) => {
  const time = "2026-12-01T12:00:00Z";
  const url = "/api/workspaces/7/briefs/2";
  const read = vi.spyOn(shared, "useResource").mockReturnValue({
    error: undefined,
    notice: null,
    reload: vi.fn(),
    data: {
      brief: {
        status: "waiting_for_review",
        assigned_at: time,
        notes: "Use captions",
        brief_url: "javascript:alert(1)",
        drive_url: "https://drive.google.com/file/d/123",
      },
      revisions: [{ id: 1, round_number: 1, feedback: "Trim intro", requested_at: time, submitted_at: time }],
    },
  });
  const html = renderToStaticMarkup(createElement(BriefDetail, { url, manager, onSave: vi.fn() }));
  expect(read.mock.calls).toEqual([[url]]);
  expect(html).toContain("Trim intro");
  expect(html).toContain("Use captions");
  expect(html).not.toContain("javascript:");
  expect(html).toContain('target="_blank" rel="noopener noreferrer"');
  for (const control of ["Approve", "Request revision", "Cancel submission", "Edit details"]) {
    expect(html.includes(control)).toBe(manager);
  }
});

it.each(["Loading…", "Could not load editors."])("keeps the Submissions heading visible during %s", (message) => {
  vi.spyOn(shared, "useResource").mockReturnValue({
    data: undefined,
    error: message.startsWith("Could not") ? message : undefined,
    notice: createElement("p", null, message),
    reload: vi.fn(),
  });
  const html = renderToStaticMarkup(createElement(ManagerBriefs, { base: "/api/workspaces/7" }));
  expect(html).toMatch(/<h1[^>]*>Submissions<\/h1>/);
  expect(html).toContain(message);
  if (message === "Loading…") {
    expect(html.match(/Loading…/g)).toHaveLength(1);
  }
});

it("shows product errors even while editors are still loading", () => {
  vi.spyOn(shared, "useResource")
    .mockReturnValueOnce({
      data: undefined,
      error: undefined,
      notice: createElement("p", null, "Loading…"),
      reload: vi.fn(),
    })
    .mockReturnValueOnce({
      data: undefined,
      error: "Could not load products.",
      notice: createElement("p", null, "Could not load products."),
      reload: vi.fn(),
    });
  const html = renderToStaticMarkup(createElement(ManagerBriefs, { base: "/api/workspaces/7" }));
  expect(html).toContain("Could not load products.");
  expect(html).not.toContain("Loading…");
});

it.each(["admin", "owner"])("loads manager resources for %s", async (role) => {
  membership.mockResolvedValue({ id: 7, role });
  const read = vi.spyOn(shared, "useResource").mockReturnValue({
    data: { products: [], editors: [], briefs: [] },
    error: undefined,
    notice: null,
    reload: vi.fn(),
  });
  const view = await BriefsGate();
  expect(view.type).toBe(ManagerBriefs);
  expect(renderToStaticMarkup(view)).toContain("Assign submission");
  expect(read.mock.calls.map(([url]) => url)).toEqual([
    "/api/workspaces/7/editors?include_inactive=true",
    "/api/workspaces/7/products?include_inactive=true",
    "/api/workspaces/7/briefs",
  ]);
});

it("renders POST forms and excludes archived assignments", () => {
  const props = { url: "/briefs", onSave: vi.fn() };
  const html = renderToStaticMarkup(
    createElement(BriefForm, {
      ...props,
      onClose: vi.fn(),
      catalog: {
        editors: [
          { id: 1, display_name: "Nia", level: "intern", is_active: true, avatar_url: null },
          { id: 2, display_name: "Former", level: "editor", is_active: false, avatar_url: null },
        ],
        products: [
          { id: 1, name: "Active", is_active: true },
          { id: 2, name: "Old", is_active: false },
        ],
      },
    }),
  );
  expect(html).toContain('method="post"');
  expect(html).toContain("Nia · Intern");
  expect(html).not.toMatch(/Former|Old/);
  const submit = renderToStaticMarkup(
    createElement(Workflow, { ...props, available: ["submit"], onEdit: vi.fn() }),
  );
  expect(submit).toContain('method="post"');
  expect(submit).toContain('name="drive_url"');
  expect(submit).not.toMatch(/Approve|Cancel submission|Edit details/);
});
