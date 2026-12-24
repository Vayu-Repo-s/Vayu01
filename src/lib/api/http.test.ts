import { describe, expect, it } from "vitest";
import { z } from "zod";
import { databaseRuleError, parseId, queryFlag, readOptionalJson, SELECT_ALL_MAX_ROWS, selectAll, writeErrorResponse } from "./http";

describe("selectAll", () => {
  it("reads pages of 1000 until a short page", async () => {
    const ranges: [number, number][] = [];
    const total = 2500;
    const result = await selectAll(async (from, to) => {
      ranges.push([from, to]);
      const rows = Array.from({ length: Math.max(0, Math.min(to, total - 1) - from + 1) }, (_, i) => from + i);
      return { data: rows, error: null };
    });
    expect(ranges).toEqual([
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ]);
    expect(result.kind === "ok" && result.rows.length).toBe(total);
  });

  it("stops on an error and on an exact multiple of the page size", async () => {
    expect(await selectAll(async () => ({ data: null, error: { message: "boom" } }))).toEqual({ kind: "error", message: "boom" });
    let pages = 0;
    const exact = await selectAll(async (from) => {
      pages += 1;
      return { data: from === 0 ? Array.from({ length: 1000 }, (_, i) => i) : [], error: null };
    });
    expect(pages).toBe(2);
    expect(exact.kind === "ok" && exact.rows.length).toBe(1000);
  });
});

describe("selectAll cap", () => {
  const table = (total: number) => {
    const ranges: [number, number][] = [];
    const page = async (from: number, to: number) => {
      ranges.push([from, to]);
      const length = Math.max(0, Math.min(to, total - 1) - from + 1);
      return { data: Array.from({ length }, (_, i) => from + i), error: null };
    };
    return { ranges, page };
  };

  it("returns exactly SELECT_ALL_MAX_ROWS rows", async () => {
    expect(SELECT_ALL_MAX_ROWS).toBe(100_000);
    const { ranges, page } = table(100_000);
    const result = await selectAll(page);
    expect(result.kind === "ok" && result.rows.length).toBe(100_000);
    expect(ranges).toHaveLength(101);
    expect(ranges.at(-1)).toEqual([100_000, 100_000]);
  });

  it("rejects one row past the cap instead of truncating", async () => {
    const { page } = table(100_001);
    expect(await selectAll(page)).toEqual({ kind: "error", message: "More than 100000 rows; narrow the request." });
  });

  it("surfaces an error from the probe page", async () => {
    const result = await selectAll(async (from) =>
      from >= 100_000
        ? { data: null, error: { message: "probe failed" } }
        : { data: Array.from({ length: 1000 }, (_, i) => from + i), error: null },
    );
    expect(result).toEqual({ kind: "error", message: "probe failed" });
  });
});

describe("parseId / queryFlag", () => {
  it("accepts positive safe integers only", () => {
    expect(parseId("42")).toBe(42);
    for (const bad of ["0", "-1", "1.5", "abc", "", "9007199254740993", null]) expect(parseId(bad)).toBeNull();
  });

  it("reads true/1 as on", () => {
    expect(queryFlag("true")).toBe(true);
    expect(queryFlag("1")).toBe(true);
    expect(queryFlag("false")).toBe(false);
    expect(queryFlag(null)).toBe(false);
  });
});

describe("database guard errors", () => {
  const write = (error: { code?: string; message: string; hint?: string; details?: string }) =>
    writeErrorResponse({ error, conflictMessage: "taken", fallbackMessage: "failed" });

  it("maps each known guard HINT to its own 422", async () => {
    for (const hint of ["editor_archived", "product_archived", "product_effective_roas_order", "workspace_settings_inverts_product_roas"]) {
      const response = write({ code: "23514", message: "raw", hint, details: "product_id=7" });
      expect(response.status).toBe(422);
      const json: { error: { reason: string; detail: string; message: string } } = await response.json();
      expect(json.error).toMatchObject({ reason: hint, detail: "product_id=7" });
      expect(json.error.message).not.toBe("raw");
    }
  });

  it("falls back to the generic 422 for plain CHECKs and unknown or inherited hints", async () => {
    for (const hint of [undefined, "", "unknown_rule", "constructor", "__proto__"]) {
      const response = write({ code: "23514", message: "violates products_roas_order", hint });
      expect(response.status).toBe(422);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ error: { reason: "check_violation" } });
      expect(text).not.toContain("products_roas_order");
      expect(databaseRuleError(hint)).toBeNull();
    }
  });
});

describe("readOptionalJson", () => {
  const schema = z.strictObject({ note: z.string().optional() });
  const post = (body?: string) => new Request("http://localhost/x", {
      method: "POST",
      ...(body === undefined ? {} : { body, headers: { "content-type": "application/json" } }),
    });

  it.each([
    ["no body", undefined],
    ["an empty body", ""],
    ["a blank body", "  \n "],
  ])("treats %s as {}", async (_label, body) => {
    expect(await readOptionalJson(post(body), schema)).toEqual({ kind: "ok", data: {} });
  });

  it("parses and validates a JSON body", async () => {
    expect(await readOptionalJson(post('{"note":"hi"}'), schema)).toEqual({ kind: "ok", data: { note: "hi" } });
  });

  it.each([
    ["invalid JSON", "{nope"],
    ["an unknown key", '{"extra":1}'],
    ["a wrong type", '{"note":1}'],
  ])("400 for %s", async (_label, body) => {
    const result = await readOptionalJson(post(body), schema);
    expect(result.kind).toBe("error");
    if (result.kind === "error") expect(result.response.status).toBe(400);
  });
});
