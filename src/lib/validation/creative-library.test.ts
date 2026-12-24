import { describe, expect, it } from "vitest";
import {
  createLibraryColumnSchema,
  createTagGroupSchema,
  createTagOptionSchema,
  setAdTagsSchema,
  setLibraryCellSchema,
  updateLibraryColumnSchema,
  updateTagGroupSchema,
  updateTagOptionSchema,
} from "./creative-library";

describe("columns", () => {
  it("trims names and accepts options on select columns", () => {
    expect(
      createLibraryColumnSchema.parse({ name: "  Angle ", column_type: "single_select", options: [{ label: " A ", color: "#ff00AA" }] }),
    ).toEqual({ name: "Angle", column_type: "single_select", options: [{ label: "A", color: "#ff00AA" }] });
    expect(createLibraryColumnSchema.safeParse({ name: "😀".repeat(80), column_type: "text" }).success).toBe(true);
  });

  it.each([
    ["blank name", { name: "  ", column_type: "text" }],
    ["81 characters", { name: "x".repeat(81), column_type: "text" }],
    ["control character", { name: "a\nb", column_type: "text" }],
    ["unknown type", { name: "A", column_type: "formula" }],
    ["options on a text column", { name: "A", column_type: "text", options: [{ label: "x" }] }],
    ["same label in another case", { name: "A", column_type: "multi_select", options: [{ label: "x" }, { label: "X" }] }],
    ["same option id", { name: "A", column_type: "multi_select", options: [{ id: "a", label: "x" }, { id: "a", label: "y" }] }],
    ["bad option id", { name: "A", column_type: "multi_select", options: [{ id: "A b", label: "x" }] }],
    ["bad colour", { name: "A", column_type: "multi_select", options: [{ label: "x", color: "red" }] }],
    ["101 options", { name: "A", column_type: "multi_select", options: Array.from({ length: 101 }, (_, i) => ({ label: `o${i}` })) }],
    ["infinite position", { name: "A", column_type: "text", position: Number.POSITIVE_INFINITY }],
    ["workspace_id", { name: "A", column_type: "text", workspace_id: 2 }],
  ])("refuses %s", (_, body) => {
    expect(createLibraryColumnSchema.safeParse(body).success).toBe(false);
  });

  it("needs a change and never changes the type", () => {
    expect(updateLibraryColumnSchema.safeParse({}).success).toBe(false);
    expect(updateLibraryColumnSchema.safeParse({ column_type: "url" }).success).toBe(false);
    expect(updateLibraryColumnSchema.safeParse({ is_visible: false }).success).toBe(true);
    expect(updateLibraryColumnSchema.safeParse({ expected_updated_at: "2026-12-23T10:00:00.123456+00:00" }).success).toBe(false);
  });

  it("needs the version to replace options", () => {
    expect(updateLibraryColumnSchema.safeParse({ options: [] }).success).toBe(false);
    expect(updateLibraryColumnSchema.safeParse({ options: [], expected_updated_at: "2026-12-23T10:00:00.123456+00:00" }).success).toBe(true);
  });
});

describe("cells", () => {
  const parse = (value: unknown) => setLibraryCellSchema.safeParse({ ad_id: 1, column_id: 2, value });

  it.each([
    ["  hi ", "hi"],
    ["", null],
    ["   ", null],
    [[], null],
    [null, null],
    [0, 0],
    [["a", "b"], ["a", "b"]],
  ])("reads %j as %j", (value, expected) => {
    expect(parse(value).data?.value).toEqual(expected);
  });

  it.each([[true], [{}], ["a\u0000"], [Number.NaN], [1e16], [["A B"]], [undefined]])("refuses %j", (value) => {
    expect(parse(value).success).toBe(false);
  });
});

describe("tags", () => {
  it("accepts a group or the starter preset, never both", () => {
    expect(createTagGroupSchema.safeParse({ name: "Style" }).success).toBe(true);
    expect(createTagGroupSchema.safeParse({ preset: "starter" }).success).toBe(true);
    expect(createTagGroupSchema.safeParse({ preset: "starter", name: "Style" }).success).toBe(false);
    expect(createTagGroupSchema.safeParse({ preset: "other" }).success).toBe(false);
  });

  it("needs a change", () => {
    expect(updateTagGroupSchema.safeParse({}).success).toBe(false);
    expect(updateTagOptionSchema.safeParse({}).success).toBe(false);
    expect(updateTagOptionSchema.safeParse({ color: null }).success).toBe(true);
    expect(createTagOptionSchema.safeParse({ name: "UGC", group_id: 3 }).success).toBe(false);
  });

  it("replaces all tags or toggles one, never both", () => {
    expect(setAdTagsSchema.safeParse({ tag_option_ids: [] }).success).toBe(true);
    expect(setAdTagsSchema.safeParse({ tag_option_id: 1, applied: false }).success).toBe(true);
    expect(setAdTagsSchema.safeParse({ tag_option_id: 1 }).success).toBe(false);
    expect(setAdTagsSchema.safeParse({ tag_option_ids: [1], tag_option_id: 1, applied: true }).success).toBe(false);
    expect(setAdTagsSchema.safeParse({ tag_option_ids: [0] }).success).toBe(false);
  });
});
