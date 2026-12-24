import { afterEach, describe, expect, it, vi } from "vitest";
import { logSync, redactLogText } from "./log";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("redactLogText", () => {
  it("redacts Meta tokens that contain _ or -, query values and Bearer headers", () => {
    expect(redactLogText("token EAAB_x-y1234567890abcdef_Z-9 end")).toBe("token [redacted] end");
    expect(redactLogText("?access_token=abc&x=1")).toBe("?access_token=[redacted]&x=1");
    expect(redactLogText("appsecret_proof=deadbeef")).toBe("appsecret_proof=[redacted]");
    expect(redactLogText("Authorization: Bearer abc.def")).toBe("Authorization: Bearer [redacted]");
  });

  it("leaves short EAA words and ordinary text alone", () => {
    expect(redactLogText("EAAshort and plain text")).toBe("EAAshort and plain text");
  });

  it("logSync redacts string fields only", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    logSync("insights chunk", { message: "EAAB_x-y1234567890abcdef", rows: 3 });
    expect(info).toHaveBeenCalledWith("[meta-sync] insights chunk", { message: "[redacted]", rows: 3 });
  });
});
