import { z } from "zod";
import { Constants } from "@/lib/supabase/database.types";
import { avatarUrlSchema } from "@/lib/validation/avatar";
import { pgNumeric, type FieldIssue } from "./numeric";

/**
 * Editors and products: request schemas and cross-field rules.
 * Name bounds mirror the schema checks (1..120 chars after trim).
 */

const name = z.string().trim().min(1, "must not be empty").max(120, "must be at most 120 characters");

/**
 * An editor's display name as a self-joining editor types it: the same
 * bounds as above, and no NUL character (Postgres text can't hold one).
 */
export const displayNameSchema = name.refine((value) => !value.includes("\u0000"), "must not contain NUL characters");

/**
 * Every column a signed-in user may select. `notes` is not one of them (no
 * column grant): the editor routes add it from get_editor_notes.
 */
export const EDITOR_COLUMNS =
  "id, workspace_id, user_id, display_name, level, avatar_url, weekly_output_target, is_active, created_at, updated_at";

const MAX_NOTES = 500;

export const editorLevelSchema = z.enum(Constants.public.Enums.editor_level);

/**
 * Optional avatar: an https:// link or an uploaded avatar path (see
 * @/lib/validation/avatar). The route also checks that a path names this
 * workspace (sameWorkspaceAvatar); the CHECK constraint enforces it too.
 */
const avatarUrl = avatarUrlSchema.nullable();

/**
 * Approved videos expected from this editor per 7 days (§3.4). null uses the
 * workspace's target_weekly_approved_videos. numeric(6,2), greater than 0.
 */
const weeklyOutputTarget = pgNumeric({ precision: 6, scale: 2 })
  .refine((v) => v > 0, "must be greater than 0")
  .nullable();

/**
 * Owner/Admin profile note (contact, specialty), at most 500 code points as
 * Postgres char_length counts them. Trimmed; blank means "no note" (null).
 * Editors can't read it, not even their own (see editor-notes.ts).
 */
const notes = z
  .string()
  .trim()
  .refine((value) => !value.includes("\u0000"), "must not contain NUL characters")
  .refine((value) => [...value].length <= MAX_NOTES, `must be at most ${MAX_NOTES} characters`)
  .transform((value) => (value === "" ? null : value))
  .nullable();

export const editorCreateSchema = z.strictObject({
  display_name: name,
  /** Optional link to a workspace member's login, so the editor can see their own scores. */
  user_id: z.uuid().nullable().optional(),
  level: editorLevelSchema.optional(),
  avatar_url: avatarUrl.optional(),
  notes: notes.optional(),
  weekly_output_target: weeklyOutputTarget.optional(),
});

export const editorPatchSchema = z
  .strictObject({
    display_name: name,
    user_id: z.uuid().nullable(),
    is_active: z.boolean(),
    level: editorLevelSchema,
    avatar_url: avatarUrl,
    notes,
    weekly_output_target: weeklyOutputTarget,
  })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, "Send at least one field to change.");

const override = (precision: number, scale: number) =>
  pgNumeric({ precision, scale })
    .refine((v) => v > 0, "must be greater than 0")
    .nullable();

/** Per-product target overrides; null means "use the workspace default". */
const productOverrides = {
  breakeven_roas: override(10, 4),
  target_roas: override(10, 4),
  target_cpa: override(18, 4),
  target_hook_rate_pct: override(6, 3),
  target_hold_rate_pct: override(6, 3),
  target_outbound_ctr_pct: override(6, 3),
};

export const PRODUCT_COLUMNS =
  "id, workspace_id, name, is_active, breakeven_roas, target_roas, target_cpa, target_hook_rate_pct, target_hold_rate_pct, target_outbound_ctr_pct, created_at, updated_at";

export const productCreateSchema = z.strictObject({
  name,
  ...z.object(productOverrides).partial().shape,
});

export const productPatchSchema = z
  .strictObject({ name, is_active: z.boolean(), ...productOverrides })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, "Send at least one field to change.");

export type RoasPair = { breakeven_roas: number; target_roas: number };

/**
 * A product's effective ROAS targets (override ?? workspace default) must
 * keep target >= breakeven, the rule workspace_settings enforces. Checked on
 * the row as it will be stored, so a PATCH of one side, or an override of
 * only one side, can't invert the pair once the other falls back to the
 * workspace value. (Both overrides set is also a CHECK in Postgres.)
 */
export function validateProductTargets({
  product,
  workspace,
}: {
  product: { breakeven_roas: number | null; target_roas: number | null };
  workspace: RoasPair;
}): FieldIssue[] {
  const breakeven = product.breakeven_roas ?? workspace.breakeven_roas;
  const target = product.target_roas ?? workspace.target_roas;
  if (target >= breakeven) return [];
  if (product.target_roas !== null && product.breakeven_roas !== null) {
    return [{ path: "target_roas", message: "target_roas must be at least breakeven_roas." }];
  }
  if (product.target_roas !== null) {
    return [
      {
        path: "target_roas",
        message: `target_roas must be at least the workspace breakeven_roas (${workspace.breakeven_roas}), or set breakeven_roas too.`,
      },
    ];
  }
  return [
    {
      path: "breakeven_roas",
      message: `breakeven_roas must not exceed the workspace target_roas (${workspace.target_roas}), or set target_roas too.`,
    },
  ];
}
