import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EDITOR_SAFE_UNIT_AUTO_TAG_CODES,
  PROFILE_AUTO_TAG_CODES,
  UNIT_AUTO_TAG_CODES,
  UNIT_KEY_PATTERN,
  createFeedbackTagSchema,
  feedbackTagLabelSchema,
  hiddenAutoTagSchema,
  myHiddenAutoTagSchema,
  setHiddenAutoTagSchema,
} from "./feedback-tag";

describe("feedbackTagLabelSchema", () => {
  it("trims and keeps 1..80 characters", () => {
    expect(feedbackTagLabelSchema.parse("  Great hook ")).toBe("Great hook");
    expect(feedbackTagLabelSchema.safeParse("x".repeat(80)).success).toBe(true);
    expect(feedbackTagLabelSchema.safeParse("x".repeat(81)).success).toBe(false);
    expect(feedbackTagLabelSchema.safeParse(" \n ").success).toBe(false);
  });

  it("counts code points like Postgres char_length", () => {
    expect(feedbackTagLabelSchema.safeParse("😀".repeat(80)).success).toBe(true);
    expect(feedbackTagLabelSchema.safeParse("😀".repeat(81)).success).toBe(false);
  });

  it("refuses control characters", () => {
    expect(feedbackTagLabelSchema.safeParse("a\nb").success).toBe(false);
    expect(feedbackTagLabelSchema.safeParse("a\u0085b").success).toBe(false);
  });
});

describe("unit keys", () => {
  it.each(["v:123", "a:120210000000001", "v:abc_DEF-1"])("accepts %s", (key) => {
    expect(UNIT_KEY_PATTERN.test(key)).toBe(true);
  });
  it.each(["", "v:", "x:1", "V:1", "v:1 2", `v:${"1".repeat(101)}`, "v:é"])("refuses %j", (key) => {
    expect(UNIT_KEY_PATTERN.test(key)).toBe(false);
  });
});

describe("createFeedbackTagSchema", () => {
  it("requires unit_key (null for a profile tag) and refuses extra keys", () => {
    expect(createFeedbackTagSchema.safeParse({ unit_key: null, label: "x" }).success).toBe(true);
    expect(createFeedbackTagSchema.safeParse({ label: "x" }).success).toBe(false);
    expect(createFeedbackTagSchema.safeParse({ unit_key: null, label: "x", id: 1 }).success).toBe(false);
  });
});

describe("automatic tag code lists", () => {
  const sql = readFileSync(join(process.cwd(), "supabase/migrations/20261221152728_hidden_auto_tags.sql"), "utf8");
  /** The quoted codes of the first `code in (...)` after `marker`. */
  const listAfter = (marker: string): string[] => {
    const rest = sql.slice(sql.indexOf(marker));
    const match = /code in \(([^)]*)\)/.exec(rest);
    return [...(match?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1] ?? "");
  };

  it("match the SQL CHECK and the editor RLS policy exactly", () => {
    expect(listAfter("(unit_key is null and")).toEqual([...PROFILE_AUTO_TAG_CODES]);
    expect(listAfter("(unit_key is not null and")).toEqual([...UNIT_AUTO_TAG_CODES]);
    expect(listAfter("create policy editor_hidden_auto_tags_select")).toEqual([...EDITOR_SAFE_UNIT_AUTO_TAG_CODES]);
  });

  it("never let an editor see a spend-derived code", () => {
    expect(EDITOR_SAFE_UNIT_AUTO_TAG_CODES).not.toContain("winner_iterate");
    expect(EDITOR_SAFE_UNIT_AUTO_TAG_CODES).not.toContain("testing_low_spend");
  });
});

describe("setHiddenAutoTagSchema", () => {
  it("pairs profile codes with a null unit_key and unit codes with a unit", () => {
    expect(setHiddenAutoTagSchema.safeParse({ unit_key: null, code: "a_player", hidden: true }).success).toBe(true);
    expect(setHiddenAutoTagSchema.safeParse({ unit_key: null, code: "low_data", hidden: false }).success).toBe(true);
    expect(setHiddenAutoTagSchema.safeParse({ unit_key: "v:1", code: "fix_hook", hidden: true }).success).toBe(true);
    expect(setHiddenAutoTagSchema.safeParse({ unit_key: "a:1", code: "testing_low_spend", hidden: false }).success).toBe(true);
    expect(setHiddenAutoTagSchema.safeParse({ unit_key: null, code: "fix_hook", hidden: true }).success).toBe(false);
    expect(setHiddenAutoTagSchema.safeParse({ unit_key: "v:1", code: "excellent", hidden: true }).success).toBe(false);
  });

  it.each([null, "v:1", "a:1"])("blocks Low Data dismissal but allows clearing old rows for %s", (unit_key) => {
    const input = { unit_key, code: "low_data" };
    expect(setHiddenAutoTagSchema.safeParse({ ...input, hidden: true }).success).toBe(false);
    expect(setHiddenAutoTagSchema.safeParse({ ...input, hidden: false }).success).toBe(true);
  });

  it("is strict and needs every field", () => {
    expect(setHiddenAutoTagSchema.safeParse({ unit_key: null, code: "strong" }).success).toBe(false);
    expect(setHiddenAutoTagSchema.safeParse({ code: "strong", hidden: true }).success).toBe(false);
    expect(setHiddenAutoTagSchema.safeParse({ unit_key: null, code: "strong", hidden: true, x: 1 }).success).toBe(false);
    expect(setHiddenAutoTagSchema.safeParse({ unit_key: "v:", code: "fix_hook", hidden: true }).success).toBe(false);
  });
});

describe("hidden tag output schemas", () => {
  it("the Owner/Admin schema accepts every scoped code and nothing mis-scoped", () => {
    expect(hiddenAutoTagSchema.safeParse({ unit_key: "v:1", code: "winner_iterate" }).success).toBe(true);
    expect(hiddenAutoTagSchema.safeParse({ unit_key: null, code: "slow_winner" }).success).toBe(true);
    expect(hiddenAutoTagSchema.safeParse({ unit_key: null, code: "fix_hook" }).success).toBe(false);
  });

  it("the My Performance schema accepts only editor-safe codes on a unit", () => {
    expect(myHiddenAutoTagSchema.safeParse({ unit_key: "v:1", code: "fix_hook" }).success).toBe(true);
    expect(myHiddenAutoTagSchema.safeParse({ unit_key: "v:1", code: "winner_iterate" }).success).toBe(false);
    expect(myHiddenAutoTagSchema.safeParse({ unit_key: "v:1", code: "testing_low_spend" }).success).toBe(false);
    expect(myHiddenAutoTagSchema.safeParse({ unit_key: null, code: "low_data" }).success).toBe(false);
  });
});
