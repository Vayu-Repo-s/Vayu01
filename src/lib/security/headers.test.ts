import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { contentSecurityPolicy, securityHeaderRules, type HeaderEnv } from "./headers";

const TOKEN = `phc_${"a".repeat(43)}`;
const PRODUCTION: HeaderEnv = {
  production: true,
  supabaseUrl: "https://ref.supabase.co",
  posthogToken: undefined,
  posthogHost: undefined,
};

async function headersFor(path: string, env: HeaderEnv = PRODUCTION) {
  const response = await unstable_getResponseFromNextConfig({
    url: `https://app.example.com${path}`,
    nextConfig: { headers: async () => securityHeaderRules(env) },
  });
  return response.headers;
}

const directive = (policy: string, name: string) =>
  policy
    .split("; ")
    .find((part) => part.startsWith(`${name} `))
    ?.split(" ")
    .slice(1);

describe("security headers", () => {
  it.each(["/", "/login", "/team/7", "/api/workspaces/1/editors", "/api/workspaces/1/avatars"])("are on %s", async (path) => {
    const headers = await headersFor(path);
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("strict-transport-security")).toBe("max-age=63072000; includeSubDomains");
    expect(headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it.each(["/invite", "/join", "/onboarding", "/login", "/auth/confirm", "/auth/reset-password"])(
    "send no referrer from %s to another site",
    async (path) => expect((await headersFor(path)).get("referrer-policy")).toBe("same-origin"),
  );

  it("use the usual referrer policy elsewhere", async () => {
    expect((await headersFor("/scoreboard")).get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  });

  it.each(["/api/workspaces/1/avatars/0b6f0a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.png", "/peeps/v1/42.svg"])(
    "leave the stricter policy of the image file %s alone",
    async (path) => {
      const headers = await headersFor(path);
      expect(headers.get("content-security-policy")).toBeNull();
      expect(headers.get("x-content-type-options")).toBe("nosniff");
    },
  );

  it("don't send HSTS in development", async () => {
    expect((await headersFor("/", { ...PRODUCTION, production: false })).get("strict-transport-security")).toBeNull();
  });
});

describe("contentSecurityPolicy", () => {
  it("limits scripts, connections, framing and forms in production", () => {
    const policy = contentSecurityPolicy(PRODUCTION);
    expect(directive(policy, "script-src")).toEqual(["'self'", "'unsafe-inline'"]);
    expect(directive(policy, "connect-src")).toEqual(["'self'", "https://ref.supabase.co", "wss://ref.supabase.co"]);
    expect(directive(policy, "object-src")).toEqual(["'none'"]);
    expect(directive(policy, "form-action")).toEqual(["'self'", "https://ref.supabase.co", "https://accounts.google.com"]);
    expect(policy).toContain("upgrade-insecure-requests");
  });

  it("allows the PostHog host only when both values are valid", () => {
    const connect = (posthogToken: string | undefined, posthogHost: string | undefined) =>
      directive(contentSecurityPolicy({ ...PRODUCTION, posthogToken, posthogHost }), "connect-src");
    expect(connect(TOKEN, "https://eu.i.posthog.com")).toContain("https://eu.i.posthog.com");
    for (const [token, host] of [
      [TOKEN, "https://evil.example"],
      [TOKEN, "https://eu.i.posthog.com; script-src *"],
      ["phx_personal", "https://eu.i.posthog.com"],
      [undefined, "https://eu.i.posthog.com"],
    ]) {
      expect(connect(token, host)).toHaveLength(3);
    }
  });

  it("works with a local http Supabase and with none", () => {
    const local = contentSecurityPolicy({ ...PRODUCTION, supabaseUrl: "http://127.0.0.1:54321" });
    expect(directive(local, "connect-src")).toEqual(["'self'", "http://127.0.0.1:54321", "ws://127.0.0.1:54321"]);
    expect(local).not.toContain("upgrade-insecure-requests");
    for (const supabaseUrl of [undefined, "", "javascript:alert(1)"]) {
      expect(directive(contentSecurityPolicy({ ...PRODUCTION, supabaseUrl }), "connect-src")).toEqual(["'self'"]);
    }
  });

  it("allows eval in development only", () => {
    expect(contentSecurityPolicy({ ...PRODUCTION, production: false })).toContain("'unsafe-eval'");
    expect(contentSecurityPolicy(PRODUCTION)).not.toContain("'unsafe-eval'");
  });
});
