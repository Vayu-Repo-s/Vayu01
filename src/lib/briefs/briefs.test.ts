import { describe, expect, it } from "vitest";
import {
  actionFromPath,
  BRIEF_COLUMNS,
  briefErrorResponse,
  createBriefSchema,
  httpsUrlSchema,
  patchBriefSchema,
  productOptionsSchema,
  REVISION_COLUMNS,
  submitEditorBriefArgs,
  submitEditorBriefSchema,
  transitionArgs,
  transitionSchema,
} from "./briefs";

const DRIVE = "https://drive.google.com/file/d/abc123/view?usp=sharing";

describe("selected columns", () => {
  const list = (columns: string) => columns.split(",").map((column) => column.trim());

  it("include who submitted, so the UI can tell a manager they sent the cut", () => {
    expect(list(BRIEF_COLUMNS)).toContain("last_submitted_by");
    expect(list(REVISION_COLUMNS)).toContain("submitted_by");
  });

  it("include the source, so the UI can tell a self-submitted video from an assigned brief", () => {
    expect(list(BRIEF_COLUMNS)).toContain("source");
  });

  it("have no duplicates", () => {
    expect(new Set(list(BRIEF_COLUMNS)).size).toBe(list(BRIEF_COLUMNS).length);
    expect(new Set(list(REVISION_COLUMNS)).size).toBe(list(REVISION_COLUMNS).length);
  });
});

describe("httpsUrlSchema (mirrors private.is_https_url)", () => {
  it.each([
    DRIVE,
    "https://docs.google.com/document/d/1/edit#heading=h.1",
    "https://example.com",
    "https://sub.example.co.uk:8443/a/b?c=d",
    "HTTPS://Drive.Google.com/x",
  ])("accepts %s", (url) => {
    expect(httpsUrlSchema.safeParse(url).success).toBe(true);
  });

  it("trims surrounding spaces, as transition_brief does", () => {
    expect(httpsUrlSchema.parse(`  ${DRIVE}  `)).toBe(DRIVE);
  });

  it.each([
    ["http", "http://drive.google.com/file/d/abc"],
    ["javascript", "javascript:alert(1)"],
    ["data", "data:text/html,hi"],
    ["ftp", "ftp://example.com/file"],
    ["no scheme", "drive.google.com/file/d/abc"],
    ["no slashes", "https:drive.google.com/x"],
    ["one slash", "https:/drive.google.com/x"],
    ["a backslash host", "https://drive.google.com\\x"],
    ["a one-letter TLD", "https://example.c/x"],
    ["a host ending in a dot", "https://example.com./x"],
    ["a port without digits", "https://example.com:/x"],
    ["an IP host", "https://127.0.0.1/x"],
    ["localhost", "https://localhost/x"],
    ["user info", "https://user:pw@drive.google.com/x"],
    ["a user name", "https://user@drive.google.com/x"],
    ["inner spaces", "https://drive.google.com/a b"],
    ["empty", ""],
    ["too long", `https://example.com/${"a".repeat(2030)}`],
  ])("rejects %s", (_label, url) => {
    expect(httpsUrlSchema.safeParse(url).success).toBe(false);
  });

  it("accepts exactly 2048 characters", () => {
    const url = `https://example.com/${"a".repeat(2048 - "https://example.com/".length)}`;
    expect(url).toHaveLength(2048);
    expect(httpsUrlSchema.safeParse(url).success).toBe(true);
  });

  // Postgres char_length counts code points; an emoji is one code point but
  // two UTF-16 units. Same cases as the is_https_url parity block in
  // supabase/tests/database/operations_briefs.test.sql.
  const astral = (count: number) => `https://example.com/${"\u{1F600}".repeat(count)}`;

  it("counts an astral character once, as Postgres does (2048 code points)", () => {
    const url = astral(2048 - "https://example.com/".length);
    expect([...url]).toHaveLength(2048);
    expect(url.length).toBeGreaterThan(2048);
    expect(httpsUrlSchema.safeParse(url).success).toBe(true);
  });

  it("rejects 2049 code points with astral characters", () => {
    const url = astral(2049 - "https://example.com/".length);
    expect([...url]).toHaveLength(2049);
    expect(httpsUrlSchema.safeParse(url).success).toBe(false);
  });
});

describe("createBriefSchema", () => {
  const valid = { editor_id: 1, product_id: 2, role: "hook", title: "  Hook pack  " };

  it("trims the title and leaves optional fields out", () => {
    expect(createBriefSchema.parse(valid)).toEqual({ editor_id: 1, product_id: 2, role: "hook", title: "Hook pack" });
  });

  it("accepts the optional fields, null included", () => {
    const parsed = createBriefSchema.parse({ ...valid, brief_url: DRIVE, notes: "3 variants", due_at: "2026-12-24T18:00:00+05:30" });
    expect(parsed).toMatchObject({ brief_url: DRIVE, notes: "3 variants", due_at: "2026-12-24T18:00:00+05:30" });
    expect(createBriefSchema.safeParse({ ...valid, brief_url: null, notes: null, due_at: null }).success).toBe(true);
  });

  it.each([
    ["a blank title", { ...valid, title: "   " }],
    ["a long title", { ...valid, title: "x".repeat(201) }],
    ["an unknown role", { ...valid, role: "intro" }],
    ["an http brief_url", { ...valid, brief_url: "http://example.com" }],
    ["long notes", { ...valid, notes: "x".repeat(5001) }],
    ["a date without time", { ...valid, due_at: "2026-12-24" }],
    ["a bad id", { ...valid, editor_id: 0 }],
    ["a status", { ...valid, status: "approved" }],
    ["a workspace id", { ...valid, workspace_id: 9 }],
    ["timestamps", { ...valid, assigned_at: "2026-12-01T00:00:00Z" }],
  ])("rejects %s", (_label, body) => {
    expect(createBriefSchema.safeParse(body).success).toBe(false);
  });
});

describe("patchBriefSchema", () => {
  it("accepts metadata and nulls", () => {
    expect(patchBriefSchema.parse({ title: " New ", brief_url: null, notes: null, due_at: null })).toEqual({
      title: "New",
      brief_url: null,
      notes: null,
      due_at: null,
    });
  });

  it.each([
    ["an empty body", {}],
    ["a status", { status: "approved" }],
    ["an editor change", { editor_id: 2 }],
    ["a product change", { product_id: 2 }],
    ["a role change", { role: "cta" }],
    ["a drive_url", { drive_url: DRIVE }],
    ["a null title", { title: null }],
  ])("rejects %s", (_label, body) => {
    expect(patchBriefSchema.safeParse(body).success).toBe(false);
  });
});

describe("actionFromPath", () => {
  it.each([
    ["accept", "accept"],
    ["submit", "submit"],
    ["request-revision", "request_revision"],
    ["approve", "approve"],
    ["cancel", "cancel"],
  ])("maps %s to %s", (segment, action) => {
    expect(actionFromPath(segment)).toBe(action);
  });

  it.each(["request_revision", "reject", "constructor", "toString", "__proto__", ""])("rejects %s", (segment) => {
    expect(actionFromPath(segment)).toBeNull();
  });
});

describe("transitionSchema and transitionArgs", () => {
  const base = { workspaceId: 10, briefId: 5 };

  it("submit needs an https Drive link", () => {
    const parsed = transitionSchema("submit").parse({ drive_url: ` ${DRIVE} ` });
    expect(parsed).toEqual({ kind: "submit", driveUrl: DRIVE });
    expect(transitionArgs({ ...base, transition: parsed })).toEqual({
      p_workspace_id: 10,
      p_brief_id: 5,
      p_action: "submit",
      p_drive_url: DRIVE,
    });
    expect(transitionSchema("submit").safeParse({}).success).toBe(false);
    expect(transitionSchema("submit").safeParse({ drive_url: "http://drive.google.com/x" }).success).toBe(false);
  });

  it("request_revision takes optional feedback; blank means none", () => {
    const withFeedback = transitionSchema("request_revision").parse({ feedback: "  Tighter hook  " });
    expect(transitionArgs({ ...base, transition: withFeedback })).toEqual({
      p_workspace_id: 10,
      p_brief_id: 5,
      p_action: "request_revision",
      p_feedback: "Tighter hook",
    });
    for (const body of [{}, { feedback: null }, { feedback: "   " }]) {
      const parsed = transitionSchema("request_revision").parse(body);
      expect(transitionArgs({ ...base, transition: parsed })).toEqual({ p_workspace_id: 10, p_brief_id: 5, p_action: "request_revision" });
    }
    expect(transitionSchema("request_revision").safeParse({ feedback: "x".repeat(5001) }).success).toBe(false);
  });

  it.each(["accept", "approve", "cancel"] as const)("%s takes no body fields", (action) => {
    const parsed = transitionSchema(action).parse({});
    expect(transitionArgs({ ...base, transition: parsed })).toEqual({ p_workspace_id: 10, p_brief_id: 5, p_action: action });
    expect(transitionSchema(action).safeParse({ drive_url: DRIVE }).success).toBe(false);
  });

  it("never lets the body pick the action", () => {
    expect(transitionSchema("accept").safeParse({ action: "approve" }).success).toBe(false);
  });
});

describe("briefErrorResponse", () => {
  const map = async (code: string, hint?: string) => {
    const response = briefErrorResponse({ error: { code, hint, message: "db error" }, fallbackMessage: "Could not." });
    const body: { error: { code: string; reason?: string } } = await response.json();
    return { status: response.status, body };
  };

  it.each([
    ["P0002", "brief_not_found", 404, "not_found", undefined],
    ["P0002", "workspace_not_found", 404, "not_found", undefined],
    ["P0002", "product_not_found", 404, "not_found", undefined],
    ["55000", "brief_closed", 409, "conflict", "brief_closed"],
    ["55000", "brief_invalid_transition", 409, "conflict", "brief_invalid_transition"],
    ["55000", undefined, 409, "conflict", undefined],
    ["42501", "brief_editor_only", 403, "forbidden", "brief_editor_only"],
    ["42501", "brief_manager_only", 403, "forbidden", "brief_manager_only"],
    ["42501", "cannot_self_approve", 403, "forbidden", "cannot_self_approve"],
    ["42501", undefined, 403, "forbidden", undefined],
    ["23514", "invalid_drive_url", 422, "unprocessable", "invalid_drive_url"],
    ["23514", "editor_archived", 422, "unprocessable", "editor_archived"],
    ["23514", "product_archived", 422, "unprocessable", "product_archived"],
    ["22023", "invalid_feedback", 422, "unprocessable", "invalid_feedback"],
    ["22023", "invalid_title", 422, "unprocessable", "invalid_title"],
    ["22023", "invalid_notes", 422, "unprocessable", "invalid_notes"],
    ["22023", "invalid_role", 422, "unprocessable", "invalid_role"],
    ["22023", undefined, 400, "invalid_request", undefined],
    ["23503", undefined, 422, "unprocessable", undefined],
    ["XX000", undefined, 500, "server_error", undefined],
  ])("maps %s %s to %i", async (code, hint, status, apiCode, reason) => {
    const result = await map(code, hint);
    expect(result.status).toBe(status);
    expect(result.body.error.code).toBe(apiCode);
    expect(result.body.error.reason).toBe(reason);
  });

  it("never echoes an unknown hint", async () => {
    const result = await map("55000", "some_internal_hint");
    expect(JSON.stringify(result.body)).not.toContain("some_internal_hint");
  });
});

describe("submitEditorBriefSchema", () => {
  const BODY = { product_id: 2, role: "hook", title: " My cut ", drive_url: ` ${DRIVE} ` };

  it("trims the title and link and turns blank or missing notes into null", () => {
    expect(submitEditorBriefSchema.parse(BODY)).toEqual({ product_id: 2, role: "hook", title: "My cut", drive_url: DRIVE, notes: null });
    expect(submitEditorBriefSchema.parse({ ...BODY, notes: "  " }).notes).toBeNull();
    expect(submitEditorBriefSchema.parse({ ...BODY, notes: null }).notes).toBeNull();
    expect(submitEditorBriefSchema.parse({ ...BODY, notes: "Two cuts" }).notes).toBe("Two cuts");
  });

  it.each([
    ["source", { ...BODY, source: "editor_submitted" }],
    ["editor_id", { ...BODY, editor_id: 1 }],
    ["status", { ...BODY, status: "approved" }],
    ["a missing link", { product_id: 2, role: "hook", title: "T" }],
    ["an http link", { ...BODY, drive_url: "http://example.com" }],
    ["a 201-char title", { ...BODY, title: "x".repeat(201) }],
    ["5001-char notes", { ...BODY, notes: "x".repeat(5001) }],
    ["a zero product id", { ...BODY, product_id: 0 }],
  ])("refuses %s", (_label, body) => {
    expect(submitEditorBriefSchema.safeParse(body).success).toBe(false);
  });
});

describe("submitEditorBriefArgs", () => {
  const body = submitEditorBriefSchema.parse({ product_id: 2, role: "body", title: "T", drive_url: DRIVE });

  it("omits p_notes when there are none, so the SQL default applies", () => {
    expect(submitEditorBriefArgs({ workspaceId: 10, body })).toEqual({
      p_workspace_id: 10,
      p_product_id: 2,
      p_role: "body",
      p_title: "T",
      p_drive_url: DRIVE,
    });
  });

  it("passes notes when given", () => {
    expect(submitEditorBriefArgs({ workspaceId: 10, body: { ...body, notes: "N" } })).toMatchObject({ p_notes: "N" });
  });
});

describe("productOptionsSchema", () => {
  it("accepts id, name and is_active only", () => {
    const rows = [{ id: 1, name: "Serum", is_active: true }];
    expect(productOptionsSchema.parse(rows)).toEqual(rows);
  });

  it.each([
    ["a financial key", [{ id: 1, name: "Serum", is_active: true, breakeven_roas: 2 }]],
    ["a missing is_active", [{ id: 1, name: "Serum" }]],
    ["a non-array", { id: 1, name: "Serum", is_active: true }],
  ])("refuses %s", (_label, value) => {
    expect(productOptionsSchema.safeParse(value).success).toBe(false);
  });
});
