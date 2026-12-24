import { describe, expect, it } from "vitest";
import {
  JOIN_CODE_STATUS_COLUMNS,
  NO_JOIN_CODE,
  joinCodeErrorResponse,
  joinRequestSchema,
  parseDisabledJoinCode,
  parseJoinCodeStatus,
  parseJoinOutcome,
  parseRotatedJoinCode,
} from "./join-codes";

const AT = "2026-12-20T10:00:00+00:00";

describe("JOIN_CODE_STATUS_COLUMNS", () => {
  it("never lists the hash", () => {
    expect(JOIN_CODE_STATUS_COLUMNS).not.toMatch(/code/);
  });
});

describe("joinRequestSchema", () => {
  const valid = { code: "abcd-efgh-jkmn", display_name: "  Jo  ", level: "intern" };

  it("accepts a code, a display name (trimmed) and a level", () => {
    expect(joinRequestSchema.parse(valid)).toEqual({ code: "abcd-efgh-jkmn", display_name: "Jo", level: "intern" });
    expect(joinRequestSchema.parse({ ...valid, level: "editor" }).level).toBe("editor");
  });

  it("leaves a malformed code to the database, so it gets the uniform 404", () => {
    expect(joinRequestSchema.safeParse({ ...valid, code: "nope" }).success).toBe(true);
    expect(joinRequestSchema.safeParse({ ...valid, code: "" }).success).toBe(true);
  });

  it("refuses a missing or oversized code, a bad name, a bad level and extra keys", () => {
    const bad = [
      { display_name: "Jo", level: "editor" },
      { ...valid, code: 123 },
      { ...valid, code: "A".repeat(65) },
      { ...valid, display_name: "   " },
      { ...valid, display_name: "J\u0000o" },
      { ...valid, display_name: "a".repeat(121) },
      { ...valid, level: "admin" },
      { ...valid, level: "owner" },
      { ...valid, role: "admin" },
      { ...valid, workspace_id: 1 },
    ];
    for (const body of bad) expect(joinRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe("parsers", () => {
  it("reads a missing row as no code", () => {
    expect(parseJoinCodeStatus(null)).toEqual(NO_JOIN_CODE);
    expect(NO_JOIN_CODE).toEqual({ enabled: false, rotated_at: null, disabled_at: null });
  });

  it("reads a status row and refuses a bad one", () => {
    expect(parseJoinCodeStatus({ enabled: true, rotated_at: AT, disabled_at: null })).toEqual({
      enabled: true,
      rotated_at: AT,
      disabled_at: null,
    });
    expect(parseJoinCodeStatus({ enabled: "yes", rotated_at: AT, disabled_at: null })).toBeNull();
  });

  it("reads exactly one rotated row with a well-formed code", () => {
    expect(parseRotatedJoinCode([{ code: "ABCD-EFGH-JKMN", enabled: true, rotated_at: AT }])).toEqual({
      code: "ABCD-EFGH-JKMN",
      enabled: true,
      rotated_at: AT,
    });
    expect(parseRotatedJoinCode([])).toBeNull();
    expect(parseRotatedJoinCode([{ code: "ABCDEFGHJKMN", enabled: true, rotated_at: AT }])).toBeNull();
    expect(parseRotatedJoinCode([{ code: "ABCD-EFGH-JKMN", enabled: false, rotated_at: AT }])).toBeNull();
  });

  it("reads one disabled row", () => {
    expect(parseDisabledJoinCode([{ enabled: false, rotated_at: null, disabled_at: null }])).toEqual(NO_JOIN_CODE);
    expect(parseDisabledJoinCode([{ enabled: false, rotated_at: AT, disabled_at: AT }])?.disabled_at).toBe(AT);
    expect(parseDisabledJoinCode(null)).toBeNull();
  });

  it("reads each join outcome", () => {
    const row = { workspace_id: null, role: null, editor_id: null, level: null, retry_after_seconds: null };
    expect(parseJoinOutcome([{ ...row, outcome: "joined", workspace_id: 1, role: "editor", editor_id: 2, level: "intern" }])).toEqual({
      outcome: "joined",
      workspace_id: 1,
      role: "editor",
      editor_id: 2,
      level: "intern",
    });
    expect(parseJoinOutcome([{ ...row, outcome: "invalid" }])).toEqual({ outcome: "invalid" });
    expect(parseJoinOutcome([{ ...row, outcome: "throttled", retry_after_seconds: 30 }])).toEqual({
      outcome: "throttled",
      retry_after_seconds: 30,
    });
    expect(parseJoinOutcome([{ ...row, outcome: "already_member" }])).toEqual({ outcome: "already_member" });
    expect(parseJoinOutcome([{ ...row, outcome: "editor_profile_exists" }])).toEqual({ outcome: "editor_profile_exists" });
  });

  it("refuses a join that claims a role other than editor, or an unknown outcome", () => {
    const row = { workspace_id: 1, editor_id: 2, level: "editor", retry_after_seconds: null };
    expect(parseJoinOutcome([{ ...row, outcome: "joined", role: "admin" }])).toBeNull();
    expect(parseJoinOutcome([{ ...row, outcome: "weird", role: null }])).toBeNull();
    expect(parseJoinOutcome([{ ...row, outcome: "throttled", role: null, retry_after_seconds: 0 }])).toBeNull();
  });
});

describe("joinCodeErrorResponse", () => {
  const map = async (code: string | undefined, hint?: string) => {
    const response = joinCodeErrorResponse({ error: { code, message: "secret db detail", hint }, fallbackMessage: "Nope." });
    return { status: response.status, body: await response.json() };
  };

  it("maps each database error and never leaks its message", async () => {
    expect((await map("P0002")).status).toBe(404);
    expect(await map("22023", "invalid_display_name")).toMatchObject({ status: 400, body: { error: { reason: "invalid_display_name" } } });
    expect((await map("22023", "invalid_level")).status).toBe(400);
    expect(await map("23505")).toMatchObject({ status: 409, body: { error: { reason: "already_member" } } });
    expect((await map("42501")).status).toBe(403);
    const other = await map("XX000");
    expect(other).toMatchObject({ status: 500, body: { error: { message: "Nope." } } });
    expect(JSON.stringify(other.body)).not.toContain("secret");
  });
});
