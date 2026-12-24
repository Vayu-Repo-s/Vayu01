import { afterEach, expect, it, vi } from "vitest";
import {
  hasInviteFragment,
  parseInvite,
  rememberInvite,
  resumeInvite,
  workspaceCookie,
} from "./invite-session";

const token = "a_b-" + "z".repeat(39);
const link = "https://example.org/invite#token=" + token;
afterEach(() => vi.unstubAllGlobals());

it("accepts a pasted fragment invite or token and rejects query-string or ambiguous links", () => {
  expect(parseInvite(link)).toBe(token);
  expect(parseInvite(" " + token + " ")).toBe(token);
  expect(parseInvite("https://example.org/invite?token=" + token)).toBeNull();
  expect(parseInvite("https://example.org/invite?token=" + token + "#token=" + token)).toBeNull();
  expect(parseInvite(link + "&token=" + token)).toBeNull();
  expect(parseInvite("not a token")).toBeNull();
  expect(parseInvite(link.replace("/invite", "/login"))).toBeNull();
  expect(hasInviteFragment("#token=" + token)).toBe(true);
  expect(hasInviteFragment("#token=bad")).toBe(true);
  expect(hasInviteFragment("#other=1")).toBe(false);
  expect(hasInviteFragment("")).toBe(false);
});

it("recovers the invitation from the fragment and sessionStorage until cleared", () => {
  const storage = new Map<string, string>();
  const location = { href: link, hash: "#token=" + token };
  vi.stubGlobal("window", {
    location,
    sessionStorage: {
      getItem: storage.get.bind(storage),
      setItem: storage.set.bind(storage),
      removeItem: storage.delete.bind(storage),
    },
  });
  expect(resumeInvite()).toBe(token);
  rememberInvite(token);
  location.href = "https://example.org/invite";
  location.hash = "";
  expect(resumeInvite()).toBe(token);
  // Query-string tokens are ignored (fragment-only).
  rememberInvite(null);
  location.href = "https://example.org/invite?token=" + token;
  location.hash = "";
  expect(resumeInvite()).toBeNull();
  // Malformed fragment overrides stale storage and yields null.
  rememberInvite(token);
  location.href = "https://example.org/invite#token=bad";
  location.hash = "#token=bad";
  expect(resumeInvite()).toBeNull();
  rememberInvite(null);
  expect(resumeInvite()).toBeNull();
});

it("enables Secure only for HTTPS", () => {
  expect(workspaceCookie(42, "https:")).toBe(
    "vayu-workspace=42; Path=/; SameSite=Lax; Secure",
  );
  expect(workspaceCookie(42, "http:")).toBe(
    "vayu-workspace=42; Path=/; SameSite=Lax",
  );
});
