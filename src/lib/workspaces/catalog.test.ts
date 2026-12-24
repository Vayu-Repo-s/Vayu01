import { describe, expect, it } from "vitest";
import { EDITOR_COLUMNS, editorCreateSchema, editorLevelSchema, editorPatchSchema } from "./catalog";

const AVATAR = "https://cdn.example.com/avatars/karan.png";

describe("editorCreateSchema", () => {
  it("keeps the old body valid: level, avatar_url and notes are optional", () => {
    expect(editorCreateSchema.parse({ display_name: " Karan " })).toEqual({ display_name: "Karan" });
  });

  it("accepts level, an https avatar and a trimmed note", () => {
    expect(editorCreateSchema.parse({ display_name: "Karan", level: "intern", avatar_url: ` ${AVATAR} `, notes: "  WhatsApp +91 98xxx, motion  " })).toEqual({
      display_name: "Karan",
      level: "intern",
      avatar_url: AVATAR,
      notes: "WhatsApp +91 98xxx, motion",
    });
  });

  it("stores a blank note as null and accepts explicit nulls", () => {
    expect(editorCreateSchema.parse({ display_name: "K", notes: "   " }).notes).toBeNull();
    expect(editorCreateSchema.parse({ display_name: "K", avatar_url: null, notes: null })).toEqual({ display_name: "K", avatar_url: null, notes: null });
  });

  it.each([
    ["an unknown level", { level: "senior" }],
    ["a null level", { level: null }],
    ["an http avatar", { avatar_url: "http://cdn.example.com/a.png" }],
    ["a javascript: avatar", { avatar_url: "javascript:alert(1)" }],
    ["an avatar with user info", { avatar_url: "https://user:pw@cdn.example.com/a.png" }],
    ["an avatar without a dotted host", { avatar_url: "https://localhost/a.png" }],
    ["an avatar over 2048 characters", { avatar_url: `https://cdn.example.com/${"a".repeat(2030)}` }],
    ["a note over 500 characters", { notes: "n".repeat(501) }],
    ["a note of 251 emoji (502 UTF-16 units is fine, 501 code points is not)", { notes: "😀".repeat(501) }],
    ["a number note", { notes: 5 }],
    ["a note with NUL", { notes: "a\u0000b" }],
    ["an svg avatar path", { avatar_url: "/api/workspaces/10/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.svg" }],
    ["a traversal avatar path", { avatar_url: "/api/workspaces/10/avatars/../0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png" }],
  ])("rejects %s", (_label, extra) => {
    expect(editorCreateSchema.safeParse({ display_name: "K", ...extra }).success).toBe(false);
  });

  it("counts note length in code points, as Postgres char_length does", () => {
    expect(editorCreateSchema.safeParse({ display_name: "K", notes: "😀".repeat(500) }).success).toBe(true);
    expect(editorCreateSchema.safeParse({ display_name: "K", notes: "n".repeat(500) }).success).toBe(true);
  });

  it("accepts an uploaded avatar path", () => {
    const path = "/api/workspaces/10/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.webp";
    expect(editorCreateSchema.parse({ display_name: "K", avatar_url: path }).avatar_url).toBe(path);
    expect(editorPatchSchema.parse({ avatar_url: path })).toEqual({ avatar_url: path });
  });
});

describe("editorPatchSchema", () => {
  it("patches only the card fields", () => {
    expect(editorPatchSchema.parse({ level: "editor" })).toEqual({ level: "editor" });
    expect(editorPatchSchema.parse({ avatar_url: null, notes: null })).toEqual({ avatar_url: null, notes: null });
    expect(editorPatchSchema.parse({ notes: "" })).toEqual({ notes: null });
  });

  it.each([{}, { level: "lead" }, { avatar_url: "ftp://x.example.com/a" }, { notes: "x".repeat(501) }, { workspace_id: 2 }])(
    "rejects %j",
    (body) => {
      expect(editorPatchSchema.safeParse(body).success).toBe(false);
    },
  );
});

describe("editor columns and levels", () => {
  it("selects the card fields, and never notes, which signed-in clients may not read", () => {
    const columns = EDITOR_COLUMNS.split(", ");
    expect(columns).toEqual(expect.arrayContaining(["level", "avatar_url", "display_name", "is_active"]));
    expect(columns).not.toContain("notes");
  });

  it("matches the editor_level enum", () => {
    expect(editorLevelSchema.options).toEqual(["editor", "intern"]);
  });
});
