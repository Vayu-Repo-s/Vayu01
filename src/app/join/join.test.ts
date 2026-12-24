import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  formatJoinCodeOnBlur,
  formatRetryAfter,
  parseJoinApiResponse,
  validateJoinInput,
} from "./model";

describe("/join validation and formatting", () => {
  it("normalizes valid codes before submitting and trims display name", () => {
    expect(
      validateJoinInput({
        code: " abcd-efgh-ilmo ",
        displayName: "  Aarav Shah  ",
        level: "editor",
      }),
    ).toEqual({
      ok: true,
      value: {
        code: "ABCDEFGH11M0",
        display_name: "Aarav Shah",
        level: "editor",
      },
    });
    expect(
      validateJoinInput({
        code: "2345 6789 abcd",
        displayName: "Meera",
        level: "intern",
      }),
    ).toEqual({
      ok: true,
      value: {
        code: "23456789ABCD",
        display_name: "Meera",
        level: "intern",
      },
    });
  });

  it("rejects malformed codes, blank names, and invalid levels", () => {
    expect(
      validateJoinInput({ code: "short", displayName: "Aarav", level: "editor" }),
    ).toMatchObject({ ok: false, field: "code" });
    expect(
      validateJoinInput({ code: "2345-6789-ABCD", displayName: "   ", level: "editor" }),
    ).toMatchObject({ ok: false, field: "display_name" });
    expect(
      validateJoinInput({ code: "2345-6789-ABCD", displayName: "A".repeat(121), level: "editor" }),
    ).toMatchObject({ ok: false, field: "display_name" });
    expect(
      validateJoinInput({ code: "2345-6789-ABCD", displayName: "Aarav", level: "admin" }),
    ).toMatchObject({ ok: false, field: "level" });
  });

  it("formats valid codes as XXXX-XXXX-XXXX on blur and preserves invalid input", () => {
    expect(formatJoinCodeOnBlur("2345 6789 abcd")).toBe("2345-6789-ABCD");
    expect(formatJoinCodeOnBlur("not-a-code")).toBe("not-a-code");
  });

  it("formats retry-after durations cleanly", () => {
    expect(formatRetryAfter(0)).toBe("1 second");
    expect(formatRetryAfter(45)).toBe("45 seconds");
    expect(formatRetryAfter(60)).toBe("1 minute");
    expect(formatRetryAfter(90)).toBe("1 minute 30 seconds");
    expect(formatRetryAfter(120)).toBe("2 minutes");
  });
});

describe("/join API response handling", () => {
  it("accepts a valid 201 joined payload and rejects malformed 201 payloads", () => {
    expect(
      parseJoinApiResponse(201, {
        workspace_id: 7,
        role: "editor",
        editor_id: 19,
        level: "intern",
      }),
    ).toEqual({
      kind: "joined",
      workspaceId: 7,
      editorId: 19,
      level: "intern",
    });

    expect(
      parseJoinApiResponse(201, { workspace_id: "7", role: "admin" }),
    ).toMatchObject({ kind: "error" });
  });

  it("maps 401, 404, 409, and 429 error reasons accurately", () => {
    expect(parseJoinApiResponse(401, null)).toEqual({ kind: "unauthorized" });

    expect(
      parseJoinApiResponse(404, {
        error: {
          code: "not_found",
          reason: "join_code_invalid",
          message: "This join code is invalid or has been turned off.",
        },
      }),
    ).toMatchObject({ kind: "invalid_code" });

    expect(
      parseJoinApiResponse(409, {
        error: { code: "conflict", reason: "already_member", message: "Already a member." },
      }),
    ).toEqual({ kind: "already_member", message: "Already a member." });

    expect(
      parseJoinApiResponse(409, {
        error: {
          code: "conflict",
          reason: "editor_profile_exists",
          message: "Profile already exists.",
        },
      }),
    ).toEqual({ kind: "editor_profile_exists", message: "Profile already exists." });

    expect(
      parseJoinApiResponse(429, {
        error: {
          code: "throttled",
          reason: "join_code_throttled",
          retry_after_seconds: 125,
        },
      }),
    ).toEqual({
      kind: "throttled",
      retryAfterSeconds: 125,
      message: "Too many wrong codes. Wait 2 minutes 5 seconds and try again.",
    });

    expect(parseJoinApiResponse(429, null, "30")).toEqual({
      kind: "throttled",
      retryAfterSeconds: 30,
      message: "Too many attempts. Wait 30 seconds and try again.",
    });
  });

  it("uses POST and never persists admin codes in storage or logs", () => {
    const source = readFileSync(new URL("./join-form.tsx", import.meta.url), "utf8");
    expect(source).toContain('method="post"');
    expect(source).not.toMatch(/localStorage|sessionStorage|console\.(log|info|warn|error)/);
  });
});
