import { describe, it, expect } from "vitest";
import {
  statuses,
  ranking,
  value,
  money,
  filters,
  filterError,
  quadrant,
  quadrants,
  diagnostics,
  failure,
} from "./model";

describe("scoreboard filters", () => {
  const query = (params: string) => filters(new URLSearchParams(params), "2026-01-01");
  it("uses 30 inclusive dates and omits presentation parameters", () => {
    expect(query("view=matrix&role=hook&product_id=12").toString()).toBe(
      "from=2025-12-03&to=2026-01-01&product_id=12&role=hook",
    );
    expect(query("role=&product_id=").toString()).toBe("from=2025-12-03&to=2026-01-01");
  });
  it("allows a leap year", () =>
    expect(filterError(query("from=2024-01-01&to=2024-12-31&role=cta"))).toBeNull());
  it.each([
    "from=2024-01-01&to=2025-01-01",
    "from=2025-02-29",
    "from=2026-01-02",
    "role=manager",
    "product_id=-1",
    "product_id=1.1",
  ])("blocks %s", (input) => expect(filterError(query(input))).toBeTruthy());
});
describe("analytics presentation", () => {
  it("preserves zero and keeps null ratios unknown", () => {
    expect(value(0, "%")).toBe("0%");
    expect(value(42.215, "%")).toBe("42.22%");
    expect(value(null, "×")).toBe("—");
    expect(value(NaN)).toBe("—");
    expect(money(0, "USD")).toMatch(/USD\s0.00/);
    expect(money(null, "INR")).toBe("—");
    expect(money(1000, "JPY")).toMatch(/JPY\s1,000$/);
    expect(money(0, null)).toBe("0");
  });
  it("separates low data and missing rank without changing backend ranks", () => {
    const strong = { rank: 2, tier: "strong", is_low_data: false } as const;
    const first = { ...strong, rank: 1 };
    const low = { ...strong, is_low_data: true };
    const missing = { ...strong, rank: null };
    const insufficient = { ...strong, tier: "insufficient_data" as const };
    expect(ranking([low, strong, missing, first, insufficient])).toEqual({
      ranked: [first, strong],
      unranked: [low, missing, insufficient],
    });
  });
  it("uses the configured quadrant even below default thresholds", () => {
    const editor = { creative_score: 60, operations_score: 0, matrix_quadrant: "slow_winner" as const };
    expect(quadrants[quadrant(editor)!]).toBe("Slow Winner");
    expect(quadrant({ ...editor, operations_score: null })).toBeNull();
    expect(quadrant({ ...editor, creative_score: null })).toBeNull();
    expect(Object.keys(quadrants)).toEqual(["fast_grinder", "a_player", "at_risk", "slow_winner"]);
  });
  it("labels diagnostic hints and currency failures", () => {
    expect(diagnostics.winner_iterate).toBe("Winner");
    expect(diagnostics.fix_cta_or_lp).toContain("landing page");
    expect(diagnostics.testing_low_spend).toContain("Low Spend");
    expect(failure(422, "mixed_currencies")).toContain("multiple currencies");
    expect(failure(422, "unknown_currency")).toContain("no currency");
  });
  it("ignores closed invites and gives account links precedence", () => {
    const invite = { editor_id: 1, expires_at: "2026-01-01", accepted_at: null, revoked_at: null };
    const status = statuses(
      [{ id: 1, user_id: "u" }],
      [
        invite,
        { ...invite, editor_id: 2 },
        { ...invite, editor_id: 3, revoked_at: "2024-01-01" },
        { ...invite, editor_id: 4, expires_at: "2024-12-01" },
        { ...invite, editor_id: 5, accepted_at: "2024-12-01" },
      ],
      Date.parse("2025-01-01"),
    );
    expect([...status]).toEqual([
      [1, "Linked"],
      [2, "Invite pending"],
    ]);
  });
});

import { operationsLabel, winRateLabel } from "./model";

describe("shared card, table and detail metrics", () => {
  it("includes response-time-only scores before approval", () => {
    const editor = { operations: { completed_briefs: 0 }, operations_score: 82.5 };
    expect(operationsLabel(editor)).toBe("82.5");
    expect(operationsLabel({ ...editor, operations_score: 0 })).toBe("0");
    expect(operationsLabel({ ...editor, operations_score: null })).toBe("N/A");
  });
  it.each([
    [33.3333, 4, 12, "33.33% (4 / 12 qualified)"],
    [0, 0, 5, "0% (0 / 5 qualified)"],
    [null, 0, 0, "— (0 / 0 qualified)"],
    [null, 0, 2, "— (0 / 2 qualified)"],
  ] as const)(
    "shows exact counts with %s percent",
    (win_rate_pct, winning_units, qualified_units, expected) => {
      expect(winRateLabel({ win_rate_pct, winning_units, qualified_units })).toBe(expected);
    },
  );
});
