import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildJoinUrl,
  formatJoinCodeTimestamp,
  nextConfirmAction,
  parseJoinCodeStatusResponse,
  parseRotatedJoinCodeResponse,
} from "./join-code-model";

describe("/team admin code panel model", () => {
  it("builds a clean /join link without codes or query params", () => {
    expect(buildJoinUrl("https://app.vayu.test")).toBe("https://app.vayu.test/join");
    expect(buildJoinUrl("https://app.vayu.test/team?tab=1")).toBe("https://app.vayu.test/join");
    expect(buildJoinUrl("")).toBe("/join");
  });

  it("validates status and rotated code payloads", () => {
    expect(
      parseJoinCodeStatusResponse({
        enabled: true,
        rotated_at: "2026-12-20T10:00:00Z",
        disabled_at: null,
      }),
    ).toEqual({
      enabled: true,
      rotated_at: "2026-12-20T10:00:00Z",
      disabled_at: null,
    });
    expect(parseJoinCodeStatusResponse({ enabled: "yes" })).toBeNull();

    expect(
      parseRotatedJoinCodeResponse({
        code: "2345-6789-ABCD",
        enabled: true,
        rotated_at: "2026-12-20T10:00:00Z",
      }),
    ).toEqual({
      code: "2345-6789-ABCD",
      enabled: true,
      rotated_at: "2026-12-20T10:00:00Z",
    });
    expect(
      parseRotatedJoinCodeResponse({
        code: "INVALID",
        enabled: true,
        rotated_at: "2026-12-20T10:00:00Z",
      }),
    ).toBeNull();
  });

  it("formats timestamps safely", () => {
    expect(formatJoinCodeTimestamp(null)).toBeNull();
    expect(formatJoinCodeTimestamp("not-a-date")).toBeNull();
    expect(formatJoinCodeTimestamp("2026-12-20T10:00:00Z")).toBeTruthy();
  });

  it("requires inline confirmation before rotating or disabling an active code", () => {
    expect(nextConfirmAction({ enabled: false, requested: "generate" })).toEqual({
      mode: "execute",
    });
    expect(nextConfirmAction({ enabled: true, requested: "generate" })).toEqual({
      mode: "confirm",
      action: "rotate",
    });
    expect(nextConfirmAction({ enabled: true, requested: "disable" })).toEqual({
      mode: "confirm",
      action: "disable",
    });
  });

  it("never persists codes or uses browser confirm dialogs", () => {
    const source = readFileSync(new URL("./join-code.tsx", import.meta.url), "utf8");
    expect(source).not.toMatch(/localStorage|sessionStorage|console\.(log|info|warn|error)|\bconfirm\(/);
    expect(source).not.toMatch(/\bOwner\b/);
  });
});
