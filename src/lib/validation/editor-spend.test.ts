import { describe, expect, it } from "vitest";
import { editorSpendSummarySchema } from "./editor-spend";

const ok = {
  workspace_id: 1,
  date_from: "2026-11-26",
  date_to: "2026-12-25",
  monthly_editor_spend: 2400,
  editor_spend_currency: "USD",
  ad_currency: "USD",
  winning_units: 8,
  cost_per_winning_ad: 300,
  status: "ok",
};
const accepts = (value: unknown) => editorSpendSummarySchema.safeParse(value).success;

describe("editorSpendSummarySchema", () => {
  it("accepts every status in the shape the database returns", () => {
    const none = { ...ok, cost_per_winning_ad: null };
    expect(accepts(ok)).toBe(true);
    expect(accepts({ ...ok, monthly_editor_spend: 0, cost_per_winning_ad: 0 })).toBe(true);
    expect(accepts({ ...none, status: "no_winners", winning_units: 0 })).toBe(true);
    expect(accepts({ ...none, status: "no_winners", winning_units: 0, ad_currency: null })).toBe(true);
    expect(accepts({ ...none, status: "currency_mismatch", ad_currency: "INR" })).toBe(true);
    expect(accepts({ ...none, status: "mixed_currencies", ad_currency: null, winning_units: null })).toBe(true);
    expect(accepts({ ...none, status: "unknown_currency", ad_currency: null })).toBe(true);
    expect(accepts({ ...none, status: "spend_not_set", monthly_editor_spend: null, editor_spend_currency: null })).toBe(true);
  });

  it("refuses a cost without winners, a cost on any other status, and extra keys", () => {
    expect(accepts({ ...ok, winning_units: 0 })).toBe(false);
    expect(accepts({ ...ok, cost_per_winning_ad: null })).toBe(false);
    expect(accepts({ ...ok, status: "no_winners", winning_units: 0 })).toBe(false);
    expect(accepts({ ...ok, status: "currency_mismatch", ad_currency: "INR" })).toBe(false);
    expect(accepts({ ...ok, status: "other" })).toBe(false);
    expect(accepts({ ...ok, formula_feedback: null })).toBe(false);
  });
});
