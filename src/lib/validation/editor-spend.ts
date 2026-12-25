/** Monthly Editor Spend and Cost per Winning Ad (docs/evaluation-rules.md §2.5). Client-safe. */
import { z } from "zod";

export const currencyCodeSchema = z.string().regex(/^[A-Z]{3}$/, "Use a three-letter currency code, such as USD.");

const shared = {
  workspace_id: z.number().int().positive(),
  /** The last 30 inclusive UTC days, whatever period the page shows. */
  date_from: z.iso.date(),
  date_to: z.iso.date(),
};
const spend = z.number().nonnegative();
const winners = z.number().int().nonnegative();
const noCost = z.null();

/**
 * What the `get_editor_spend_summary` RPC returns (Owner/Admin only).
 * `status` says why `cost_per_winning_ad` has no value; only `ok` has one.
 */
export const editorSpendSummarySchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...shared,
    status: z.literal("ok"),
    monthly_editor_spend: spend,
    editor_spend_currency: currencyCodeSchema,
    ad_currency: z.string(),
    winning_units: z.number().int().positive(),
    /** In `editor_spend_currency`. */
    cost_per_winning_ad: spend,
  }),
  z.strictObject({
    ...shared,
    status: z.literal("spend_not_set"),
    monthly_editor_spend: z.null(),
    editor_spend_currency: currencyCodeSchema.nullable(),
    ad_currency: z.string().nullable(),
    winning_units: winners.nullable(),
    cost_per_winning_ad: noCost,
  }),
  z.strictObject({
    ...shared,
    status: z.literal("no_winners"),
    monthly_editor_spend: spend,
    editor_spend_currency: currencyCodeSchema,
    ad_currency: z.string().nullable(),
    winning_units: z.literal(0),
    cost_per_winning_ad: noCost,
  }),
  z.strictObject({
    ...shared,
    status: z.literal("currency_mismatch"),
    monthly_editor_spend: spend,
    editor_spend_currency: currencyCodeSchema,
    ad_currency: z.string(),
    winning_units: winners,
    cost_per_winning_ad: noCost,
  }),
  z.strictObject({
    ...shared,
    status: z.enum(["mixed_currencies", "unknown_currency"]),
    monthly_editor_spend: spend,
    editor_spend_currency: currencyCodeSchema,
    ad_currency: z.null(),
    winning_units: winners.nullable(),
    cost_per_winning_ad: noCost,
  }),
]);

export type EditorSpendSummary = z.infer<typeof editorSpendSummarySchema>;
export type EditorSpendStatus = EditorSpendSummary["status"];
