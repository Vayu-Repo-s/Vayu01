import { afterEach, describe, expect, it, vi } from "vitest";
import { parseEmailLink } from "./email-link";
import { newPasswordSchema } from "./new-password";
import { emailRedirect, getAppOrigin } from "./redirects";

const token = "pkce_" + "a1".repeat(28);
const hash = (next: string, type = "recovery") => `#token_hash=${token}&type=${type}&next=${encodeURIComponent(next)}`;

afterEach(() => vi.unstubAllEnvs());

describe("parseEmailLink", () => {
  it("reads the token and only the next path of the redirect", () => {
    const redirect = "https://app.vayuagents.com/auth/reset-password?next=%2Finvite";
    expect(parseEmailLink({ hash: hash(redirect), type: "recovery" })).toEqual({ tokenHash: token, next: "/invite" });
  });

  it.each([
    ["another site", "https://evil.example/phish"],
    ["another site in next", "https://app.vayuagents.com/x?next=https%3A%2F%2Fevil.example"],
    ["protocol-relative next", "https://app.vayuagents.com/x?next=%2F%2Fevil.example"],
    ["script URL", "javascript:alert(1)"],
    ["empty", ""],
  ])("never leaves the app: %s", (_name, redirect) => {
    expect(parseEmailLink({ hash: hash(redirect), type: "recovery" })?.next).toBe("/");
  });

  it("refuses the wrong type, a missing, malformed or repeated token", () => {
    expect(parseEmailLink({ hash: hash("", "signup"), type: "recovery" })).toBeNull();
    expect(parseEmailLink({ hash: "", type: "recovery" })).toBeNull();
    expect(parseEmailLink({ hash: "#token_hash=<script>&type=recovery", type: "recovery" })).toBeNull();
    expect(parseEmailLink({ hash: `${hash("")}&token_hash=${token}`, type: "recovery" })).toBeNull();
  });
});

describe("app origin", () => {
  it("defaults to localhost in development and to nothing in production", () => {
    vi.stubEnv("APP_URL", "");
    expect(getAppOrigin()).toBe("http://localhost:3000");
    vi.stubEnv("NODE_ENV", "production");
    expect(getAppOrigin()).toBeUndefined();
    expect(emailRedirect({ type: "signup", next: "/join" })).toBeUndefined();
  });

  it("accepts https and loopback http, reduced to the origin", () => {
    vi.stubEnv("APP_URL", "https://app.vayuagents.com/some/path");
    expect(emailRedirect({ type: "recovery", next: "/invite" })).toBe(
      "https://app.vayuagents.com/auth/reset-password?next=%2Finvite",
    );
    vi.stubEnv("APP_URL", "http://127.0.0.1:3100");
    expect(getAppOrigin()).toBe("http://127.0.0.1:3100");
  });

  it.each(["http://app.vayuagents.com", "javascript:alert(1)", "nonsense"])("refuses %s", (value) => {
    vi.stubEnv("APP_URL", value);
    expect(getAppOrigin()).toBeUndefined();
  });
});

describe("newPasswordSchema", () => {
  it("allows 8 characters to 72 bytes", () => {
    expect(newPasswordSchema.safeParse("a".repeat(7)).success).toBe(false);
    expect(newPasswordSchema.safeParse("a".repeat(72)).success).toBe(true);
    expect(newPasswordSchema.safeParse("a".repeat(73)).success).toBe(false);
    expect(newPasswordSchema.safeParse("é".repeat(37)).success).toBe(false);
  });
});
