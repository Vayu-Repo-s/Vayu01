import { describe, expect, it } from "vitest";
import { JOIN_CODE, JOIN_CODE_LENGTH, formatJoinCode, isJoinCode, normalizeJoinCode } from "./join-code";

describe("normalizeJoinCode", () => {
  it("drops spaces, tabs, newlines and hyphens", () => {
    expect(normalizeJoinCode(" ab-cd\to il\nx\v ")).toBe("ABCD011X");
    expect(normalizeJoinCode("ABCD-EFGH-JKMN")).toBe("ABCDEFGHJKMN");
    expect(normalizeJoinCode("abcd efgh jkmn")).toBe("ABCDEFGHJKMN");
  });

  it("upper-cases ASCII and reads O as 0 and I / L as 1, in either case", () => {
    expect(normalizeJoinCode("oOiIlL")).toBe("001111");
  });

  it("matches the database normaliser on the shared fixture", () => {
    // Same input as the Docker check of private.normalize_join_code.
    expect(normalizeJoinCode(" ab-cd\to il\nx\v ")).toBe("ABCD011X");
  });

  it("leaves non-ASCII letters alone, so they can never pass for a code", () => {
    expect(normalizeJoinCode("ß")).toBe("ß");
    expect(normalizeJoinCode("ı")).toBe("ı"); // dotless i is not upper-cased to I
    expect(isJoinCode("ABCDEFGHJKMı")).toBe(false);
    // A non-breaking space is not stripped either.
    expect(isJoinCode("ABCD\u00a0EFGH-JKMN")).toBe(false);
  });
});

describe("isJoinCode", () => {
  it("accepts 12 Crockford base32 characters, however they are typed", () => {
    expect(isJoinCode("ABCD-EFGH-JKMN")).toBe(true);
    expect(isJoinCode("abcd efgh jkmn")).toBe(true);
    expect(isJoinCode("0123-4567-89VZ")).toBe(true);
    expect(isJoinCode("oooo-iiii-llll")).toBe(true);
  });

  it("refuses U, the wrong length and other symbols", () => {
    expect(isJoinCode("ABCD-EFGH-JKMU")).toBe(false);
    expect(isJoinCode("ABCD-EFGH-JKM")).toBe(false);
    expect(isJoinCode("ABCD-EFGH-JKMNP")).toBe(false);
    expect(isJoinCode("ABCD_EFGH_JKMN")).toBe(false);
    expect(isJoinCode("")).toBe(false);
  });

  it("exports the length and pattern the forms use", () => {
    expect(JOIN_CODE_LENGTH).toBe(12);
    expect(JOIN_CODE.test("ABCDEFGHJKMN")).toBe(true);
    expect(JOIN_CODE.test("ABCDEFGHJKMI")).toBe(false);
  });
});

describe("formatJoinCode", () => {
  it("groups a normalised code as XXXX-XXXX-XXXX", () => {
    expect(formatJoinCode("ABCDEFGHJKMN")).toBe("ABCD-EFGH-JKMN");
  });

  it("returns anything else unchanged", () => {
    expect(formatJoinCode("abc")).toBe("abc");
    expect(formatJoinCode("ABCD-EFGH-JKMN")).toBe("ABCD-EFGH-JKMN");
  });
});
