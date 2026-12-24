import { describe, expect, it } from "vitest";
import { MAX_PERIOD_DAYS, defaultLeaderboardPeriod, parseLeaderboardQuery, parseOwnerQuery, parsePeriodQuery } from "./query";

const params = (query: string) => new URLSearchParams(query);

async function issues(
  result: ReturnType<typeof parseOwnerQuery> | ReturnType<typeof parsePeriodQuery> | ReturnType<typeof parseLeaderboardQuery>,
) {
  if (result.kind === "ok") throw new Error("expected an error");
  expect(result.response.status).toBe(400);
  const body: { error: { issues: { path: string }[] } } = await result.response.json();
  return [...new Set(body.error.issues.map((issue) => issue.path))];
}

describe("parseOwnerQuery", () => {
  it("accepts a period with optional filters", () => {
    expect(parseOwnerQuery(params("from=2026-11-01&to=2026-11-30&product_id=7&role=hook"))).toEqual({
      kind: "ok",
      query: { from: "2026-11-01", to: "2026-11-30", productId: 7, role: "hook" },
    });
  });

  it("treats empty filters as absent", () => {
    expect(parseOwnerQuery(params("from=2026-11-01&to=2026-11-01&product_id=&role="))).toEqual({
      kind: "ok",
      query: { from: "2026-11-01", to: "2026-11-01", productId: null, role: null },
    });
  });

  it("requires from and to", async () => {
    expect(await issues(parseOwnerQuery(params("")))).toEqual(["from", "to"]);
  });

  it.each(["2026-1-01", "2026-02-30", "2026-13-01", "01-11-2026", "2026-11-01T00:00:00Z", "yesterday"])(
    "rejects the date %s",
    async (from) => {
      expect(await issues(parseOwnerQuery(params(`from=${from}&to=2026-11-30`)))).toContain("from");
    },
  );

  it("accepts a leap day", () => {
    expect(parseOwnerQuery(params("from=2028-02-29&to=2028-03-01")).kind).toBe("ok");
  });

  it("rejects from after to", async () => {
    expect(await issues(parseOwnerQuery(params("from=2026-11-30&to=2026-11-01")))).toEqual(["from"]);
  });

  it(`allows ${MAX_PERIOD_DAYS} days and refuses one more`, async () => {
    expect(parseOwnerQuery(params("from=2025-11-30&to=2026-11-30")).kind).toBe("ok"); // 366 days inclusive
    expect(await issues(parseOwnerQuery(params("from=2025-11-29&to=2026-11-30")))).toEqual(["to"]);
  });

  it.each(["0", "-1", "1.5", "abc", "9007199254740992"])("rejects product_id=%s", async (id) => {
    expect(await issues(parseOwnerQuery(params(`from=2026-11-01&to=2026-11-30&product_id=${id}`)))).toEqual(["product_id"]);
  });

  it.each(["HOOK", "editor", "owner"])("rejects role=%s", async (role) => {
    expect(await issues(parseOwnerQuery(params(`from=2026-11-01&to=2026-11-30&role=${role}`)))).toEqual(["role"]);
  });
});

describe("parsePeriodQuery", () => {
  it("reads from and to and ignores the owner filters", () => {
    expect(parsePeriodQuery(params("from=2026-11-01&to=2026-11-30&product_id=7&role=hook"))).toEqual({
      kind: "ok",
      query: { from: "2026-11-01", to: "2026-11-30" },
    });
  });

  it("applies the same period rules", async () => {
    expect(await issues(parsePeriodQuery(params("from=2026-11-30&to=2026-11-01")))).toEqual(["from"]);
  });
});

describe("parseLeaderboardQuery", () => {
  const NOW = new Date("2026-12-20T12:00:00Z");

  it("defaults to the last 7 inclusive UTC days, all roles", () => {
    expect(parseLeaderboardQuery(params(""), NOW)).toEqual({ kind: "ok", query: { from: "2026-12-14", to: "2026-12-20", role: null } });
    expect(defaultLeaderboardPeriod(new Date("2026-03-01T00:00:00Z"))).toEqual({ from: "2026-02-23", to: "2026-03-01" });
  });

  it("accepts an explicit period and role, and treats an empty role as absent", () => {
    expect(parseLeaderboardQuery(params("from=2026-11-01&to=2026-11-07&role=cta"), NOW)).toEqual({
      kind: "ok",
      query: { from: "2026-11-01", to: "2026-11-07", role: "cta" },
    });
    expect(parseLeaderboardQuery(params("role="), NOW)).toEqual({ kind: "ok", query: { from: "2026-12-14", to: "2026-12-20", role: null } });
  });

  it("requires from and to together", async () => {
    expect(await issues(parseLeaderboardQuery(params("from=2026-11-01"), NOW))).toEqual(["to"]);
    expect(await issues(parseLeaderboardQuery(params("to=2026-11-01"), NOW))).toEqual(["from"]);
  });

  it("rejects an inverted or too-long period and an unknown role", async () => {
    expect(parseLeaderboardQuery(params("from=2026-11-07&to=2026-11-01"), NOW).kind).toBe("error");
    expect(parseLeaderboardQuery(params(`from=2024-01-01&to=2026-11-30`), NOW).kind).toBe("error");
    expect(await issues(parseLeaderboardQuery(params("role=intro"), NOW))).toEqual(["role"]);
  });
});
