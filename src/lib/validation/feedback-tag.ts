/**
 * Manual feedback tags (Migration 12), client-safe schemas.
 *
 * A tag is free text an Owner/Admin puts on an editor:
 *   - unit_key null: a profile tag, private to Owners/Admins;
 *   - unit_key "v:<video_id>" / "a:<meta_ad_id>": a tag on one creative unit,
 *     keyed exactly like Editor Detail and My Performance (the database
 *     checks that the unit is attributed to the editor).
 * The database (public.editor_tags CHECKs) is the authority; these mirror it.
 */
import { z } from "zod";

export const FEEDBACK_TAG_LABEL_MAX = 80;

/** Same as the SQL CHECK editor_tags_unit_key_format. */
export const UNIT_KEY_PATTERN = /^[va]:[!-~]{1,100}$/;

// Any control character (C0, DEL, C1) or line/paragraph separator; the database refuses [[:cntrl:]].
const CONTROL_CHARACTER = /[\p{Cc}\u2028\u2029]/u;

/** Length in code points, as Postgres char_length counts. */
const codePoints = (value: string): number => Array.from(value).length;

/** Trimmed, 1..80 characters, no control characters. */
export const feedbackTagLabelSchema = z
  .string()
  .trim()
  .refine((value) => codePoints(value) >= 1, { message: "Enter a tag." })
  .refine((value) => codePoints(value) <= FEEDBACK_TAG_LABEL_MAX, {
    message: `A tag is at most ${FEEDBACK_TAG_LABEL_MAX} characters.`,
  })
  .refine((value) => !CONTROL_CHARACTER.test(value), { message: "A tag cannot contain control characters." });

export const unitKeySchema = z.string().regex(UNIT_KEY_PATTERN, { message: "Not a creative unit key." });

/** POST body: unit_key is required (null for a profile tag). */
export const createFeedbackTagSchema = z.strictObject({
  unit_key: unitKeySchema.nullable(),
  label: feedbackTagLabelSchema,
});
export type CreateFeedbackTag = z.infer<typeof createFeedbackTagSchema>;

const tagId = z.number().int().positive();

/** A tag as the Owner/Admin routes return it. */
export const feedbackTagSchema = z.strictObject({
  id: tagId,
  unit_key: z.string().nullable(),
  label: z.string(),
});
export type FeedbackTag = z.infer<typeof feedbackTagSchema>;

/** A tag as My Performance returns it: unit tags only. */
export const myFeedbackTagSchema = z.strictObject({
  id: tagId,
  unit_key: z.string(),
  label: z.string(),
});
export type MyFeedbackTag = z.infer<typeof myFeedbackTagSchema>;

// ---------------------------------------------------------------------------
// Hidden automatic tags (Migration 13, public.editor_hidden_auto_tags).
// Owners/Admins hide an automatic tag on an editor's profile (unit_key null)
// or on one creative unit, and restore it. Display state only. The code lists
// mirror the SQL CHECK editor_hidden_auto_tags_code_scope exactly.
// ---------------------------------------------------------------------------

/** Automatic profile codes (unit_key null). */
export const PROFILE_AUTO_TAG_CODES = [
  "excellent",
  "strong",
  "needs_coaching",
  "insufficient_data",
  "low_data",
  "a_player",
  "fast_grinder",
  "at_risk",
  "slow_winner",
] as const;
export type ProfileAutoTagCode = (typeof PROFILE_AUTO_TAG_CODES)[number];

/** Automatic creative unit codes (unit_key set). */
export const UNIT_AUTO_TAG_CODES = [
  "fix_hook",
  "fix_body",
  "fix_cta_or_lp",
  "winner_iterate",
  "testing_low_spend",
  "low_data",
  "short_video",
  "strong_craft",
] as const;
export type UnitAutoTagCode = (typeof UNIT_AUTO_TAG_CODES)[number];

/**
 * The unit codes an editor may see hidden on their own units: craft codes
 * only, never the spend-derived winner_iterate / testing_low_spend. Same list
 * as the editor branch of the editor_hidden_auto_tags_select RLS policy.
 */
export const EDITOR_SAFE_UNIT_AUTO_TAG_CODES = [
  "fix_hook",
  "fix_body",
  "fix_cta_or_lp",
  "low_data",
  "short_video",
  "strong_craft",
] as const satisfies readonly UnitAutoTagCode[];
export type EditorSafeUnitAutoTagCode = (typeof EDITOR_SAFE_UNIT_AUTO_TAG_CODES)[number];

// Keep accepting historical dismissals on reads and allow clearing them.
export function canHideAutoTag(code: string) {
  return code !== "low_data";
}

/**
 * PUT body: hide (hidden true) or restore (hidden false) one automatic tag.
 * A profile code needs unit_key null and a unit code a unit key; any other
 * pairing is refused.
 */
export const setHiddenAutoTagSchema = z.union([
  z.strictObject({ unit_key: z.null(), code: z.enum(PROFILE_AUTO_TAG_CODES), hidden: z.boolean() }),
  z.strictObject({ unit_key: unitKeySchema, code: z.enum(UNIT_AUTO_TAG_CODES), hidden: z.boolean() }),
]).refine((value) => !value.hidden || canHideAutoTag(value.code), {
  message: "Low Data cannot be hidden.",
});
export type SetHiddenAutoTag = z.infer<typeof setHiddenAutoTagSchema>;

/** A hidden automatic tag as the Owner/Admin GET returns it. */
export const hiddenAutoTagSchema = z.union([
  z.strictObject({ unit_key: z.null(), code: z.enum(PROFILE_AUTO_TAG_CODES) }),
  z.strictObject({ unit_key: z.string(), code: z.enum(UNIT_AUTO_TAG_CODES) }),
]);
export type HiddenAutoTag = z.infer<typeof hiddenAutoTagSchema>;

/** A hidden automatic tag as My Performance returns it: own units, craft codes only. */
export const myHiddenAutoTagSchema = z.strictObject({
  unit_key: z.string(),
  code: z.enum(EDITOR_SAFE_UNIT_AUTO_TAG_CODES),
});
export type MyHiddenAutoTag = z.infer<typeof myHiddenAutoTagSchema>;
