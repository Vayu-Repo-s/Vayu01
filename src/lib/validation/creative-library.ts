/**
 * Creative Library (Migration 20), client-safe schemas: custom columns, cell
 * values and structured tags. The database CHECKs and triggers are the
 * authority; these mirror them. Any member (Owner, Admin, Editor) may edit all
 * of it, so everything here is visible to editors.
 */
import { z } from "zod";

export const LIBRARY_COLUMN_TYPES = ["text", "number", "url", "date", "single_select", "multi_select"] as const;
export type LibraryColumnType = (typeof LIBRARY_COLUMN_TYPES)[number];

export const LIBRARY_NAME_MAX = 80;
export const LIBRARY_OPTIONS_MAX = 100;
const MAX_POSITION = 1_000_000_000;
const MAX_NUMBER = 1_000_000_000_000_000;

const id = z.number().int().positive();

// Any control character or line/paragraph separator; the database refuses [[:cntrl:]].
const CONTROL_CHARACTER = /[\p{Cc}\u2028\u2029]/u;

const nameSchema = z
  .string()
  .trim()
  .min(1, "Enter a name.")
  .refine((value) => [...value].length <= LIBRARY_NAME_MAX, `A name is at most ${LIBRARY_NAME_MAX} characters.`)
  .refine((value) => !CONTROL_CHARACTER.test(value), "A name cannot contain control characters.");

const colorSchema = z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Use a #RRGGBB colour.");

/** Rows sort by position, then id. To move one, send the midpoint of its new neighbours. */
const positionSchema = z.number().min(-MAX_POSITION).max(MAX_POSITION);

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

/** An option without an id is new; keep the id when renaming, or its cells are cleared. */
const optionInputSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/, "Not an option id.").optional(),
  label: nameSchema,
  color: colorSchema.nullable().optional(),
});
export type LibraryOptionInput = z.infer<typeof optionInputSchema>;

const optionsInputSchema = z
  .array(optionInputSchema)
  .max(LIBRARY_OPTIONS_MAX, `A column has at most ${LIBRARY_OPTIONS_MAX} options.`)
  .superRefine((options, ctx) => {
    const ids = new Set<string>();
    const labels = new Set<string>();
    options.forEach((option, index) => {
      const label = option.label.toLowerCase();
      if (labels.has(label)) ctx.addIssue({ code: "custom", path: [index, "label"], message: "This option is listed twice." });
      if (option.id !== undefined && ids.has(option.id)) {
        ctx.addIssue({ code: "custom", path: [index, "id"], message: "This option id is listed twice." });
      }
      labels.add(label);
      if (option.id !== undefined) ids.add(option.id);
    });
  });

export function isSelectType(type: LibraryColumnType): boolean {
  return type === "single_select" || type === "multi_select";
}

export const createLibraryColumnSchema = z
  .strictObject({
    name: nameSchema,
    column_type: z.enum(LIBRARY_COLUMN_TYPES),
    options: optionsInputSchema.optional(),
    position: positionSchema.optional(),
    is_visible: z.boolean().optional(),
  })
  .refine((body) => isSelectType(body.column_type) || (body.options ?? []).length === 0, {
    path: ["options"],
    message: "Only select columns have options.",
  });

const notEmpty = (body: object) => Object.values(body).some((value) => value !== undefined);
const NOTHING_TO_CHANGE = "Send at least one field to change.";

/** A column's updated_at, echoed exactly as received: it has microseconds, which a JS Date would drop. */
const versionSchema = z.iso.datetime({ offset: true });

/**
 * column_type never changes. options replaces the whole list, and an option
 * left out is cleared from every cell, so it needs the updated_at the caller
 * last saw: otherwise a stale list would delete a teammate's new options.
 */
export const updateLibraryColumnSchema = z
  .strictObject({
    name: nameSchema.optional(),
    options: optionsInputSchema.optional(),
    position: positionSchema.optional(),
    is_visible: z.boolean().optional(),
    expected_updated_at: versionSchema.optional(),
  })
  .refine((body) => notEmpty({ ...body, expected_updated_at: undefined }), NOTHING_TO_CHANGE)
  .refine((body) => body.options === undefined || body.expected_updated_at !== undefined, {
    path: ["expected_updated_at"],
    message: "Send the column's updated_at when changing its options.",
  });

export const libraryColumnSchema = z.strictObject({
  id,
  name: z.string(),
  column_type: z.enum(LIBRARY_COLUMN_TYPES),
  options: z.array(z.strictObject({ id: z.string(), label: z.string(), color: z.string().nullable() })),
  position: z.number(),
  is_visible: z.boolean(),
  updated_at: versionSchema,
});
export type LibraryColumn = z.infer<typeof libraryColumnSchema>;

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

/** A stored value: text, url, date and single_select are strings, multi_select an array of option ids. */
export const libraryCellValueSchema = z.union([z.string(), z.number(), z.array(z.string())]);
export type LibraryCellValue = z.infer<typeof libraryCellValueSchema>;

/**
 * Strings are trimmed; "", [] and null all clear the cell (null after
 * parsing). Whether the value fits the column's type is checked by the
 * database (422 invalid_cell_value).
 */
export const setLibraryCellSchema = z.strictObject({
  ad_id: id,
  column_id: id,
  value: z
    .union([
      z
        .string()
        .trim()
        .max(5000)
        .refine((value) => !value.includes("\u0000"), "must not contain NUL characters"),
      z.number().min(-MAX_NUMBER).max(MAX_NUMBER),
      z.array(z.string().regex(/^[a-z0-9-]{1,40}$/, "Not an option id.")).max(LIBRARY_OPTIONS_MAX),
      z.null(),
    ])
    .transform((value) => (value === "" || (Array.isArray(value) && value.length === 0) ? null : value)),
});

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

/** { name } adds a group; { preset: "starter" } adds Style and Hook Type with their options. */
export const createTagGroupSchema = z.union([
  z.strictObject({ name: nameSchema, position: positionSchema.optional() }),
  z.strictObject({ preset: z.literal("starter") }),
]);

export const updateTagGroupSchema = z
  .strictObject({ name: nameSchema.optional(), position: positionSchema.optional() })
  .refine(notEmpty, NOTHING_TO_CHANGE);

export const createTagOptionSchema = z.strictObject({
  name: nameSchema,
  color: colorSchema.nullable().optional(),
  position: positionSchema.optional(),
});

export const updateTagOptionSchema = z
  .strictObject({ name: nameSchema.optional(), color: colorSchema.nullable().optional(), position: positionSchema.optional() })
  .refine(notEmpty, NOTHING_TO_CHANGE);

/** Replace all of an ad's tags, or add / remove one. */
export const setAdTagsSchema = z.union([
  z.strictObject({ tag_option_ids: z.array(id).max(200) }),
  z.strictObject({ tag_option_id: id, applied: z.boolean() }),
]);

export const tagOptionSchema = z.strictObject({
  id,
  group_id: id,
  name: z.string(),
  color: z.string().nullable(),
  position: z.number(),
});
export type LibraryTagOption = z.infer<typeof tagOptionSchema>;

export const tagGroupSchema = z.strictObject({
  id,
  name: z.string(),
  position: z.number(),
  options: z.array(tagOptionSchema),
});
export type LibraryTagGroup = z.infer<typeof tagGroupSchema>;
