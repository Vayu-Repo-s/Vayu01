import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The real Supabase client over one shared cookie jar, so the PKCE hand-over between the two halves is exercised. */
const { jar, authFetch } = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  authFetch: vi.fn<typeof fetch>(),
}));

vi.mock("next/cache", () => ({ io: async () => {} }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string) => (value === "" ? jar.delete(name) : jar.set(name, value)),
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));

import { signInWithGoogle } from "@/app/login/actions";
import { oauthFailureMessage } from "@/lib/auth/oauth-failure";
import { GET } from "./route";

const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

async function start(next: string): Promise<URL> {
  const data = new FormData();
  data.set("next", next);
  const outcome = await signInWithGoogle({ kind: "idle" }, data).catch((error: unknown) => error);
  if (!(outcome instanceof Error)) throw new Error("expected a redirect");
  return new URL(outcome.message.replace(/^redirect:/, ""));
}
/** What Supabase adds the code to: the return address given at the start. */
const callbackQuery = (start: URL) => new URL(start.searchParams.get("redirect_to") ?? "").search.slice(1);
const finish = (query: string) => GET(new NextRequest(`https://app.example.com/auth/callback?${query}`));
const verifiers = () => [...jar.keys()].filter((name) => name.includes("code-verifier"));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const session = () =>
  json({
    access_token: "at",
    refresh_token: "rt",
    token_type: "bearer",
    expires_in: 3600,
    user: { id: "u1", aud: "authenticated", app_metadata: {}, user_metadata: {}, created_at: "2026-01-01" },
  });

beforeEach(() => {
  jar.clear();
  authFetch.mockReset();
  warn.mockClear();
  vi.stubGlobal("fetch", authFetch);
  vi.stubEnv("APP_URL", "https://app.example.com");
  vi.stubEnv("GOOGLE_SIGN_IN_ENABLED", "true");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("signInWithGoogle", () => {
  it("sends the browser to Google through Supabase with a PKCE challenge", async () => {
    const url = await start("/invite");
    expect(url.pathname).toBe("/auth/v1/authorize");
    expect(url.searchParams.get("provider")).toBe("google");
    expect(url.searchParams.get("redirect_to")).toMatch(
      /^https:\/\/app\.example\.com\/auth\/callback\?next=%2Finvite&sb_flow_id=[0-9a-f]{32}$/,
    );
    expect(url.searchParams.get("code_challenge_method")).toBe("s256");
    expect(verifiers()).not.toHaveLength(0);
  });

  it("drops a next that leaves the app", async () => {
    const url = await start("//evil.example");
    expect(url.searchParams.get("redirect_to")).toMatch(/\/auth\/callback\?next=%2F&sb_flow_id=/);
  });

  it.each([
    ["GOOGLE_SIGN_IN_ENABLED", ""],
    ["GOOGLE_SIGN_IN_ENABLED", "false"],
    ["APP_URL", "http://not-loopback.example"],
  ])("answers an error when %s is %j", async (name, value) => {
    vi.stubEnv(name, value);
    const state = await signInWithGoogle({ kind: "idle" }, new FormData());
    expect(state).toEqual({ kind: "error", message: oauthFailureMessage("google_failed") });
    expect(jar.size).toBe(0);
  });
});

describe("GET /auth/callback", () => {
  it("exchanges the code with this browser's verifier and lands on next", async () => {
    const started = await start("/invite");
    authFetch.mockResolvedValue(session());
    const response = await finish(`${callbackQuery(started)}&code=abc`);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/invite");
    expect(response.headers.get("cache-control")).toContain("no-store");
    // An earlier session's workspace must not skip the chooser.
    expect(response.cookies.get("vayu-workspace")).toMatchObject({ value: "", path: "/", maxAge: 0 });
    expect(authFetch).toHaveBeenCalledOnce();
    expect(String(authFetch.mock.calls[0]?.[0])).toContain("grant_type=pkce");
    expect(JSON.parse(String(authFetch.mock.calls[0]?.[1]?.body))).toEqual({
      auth_code: "abc",
      code_verifier: expect.stringMatching(/^.{43,}$/),
    });
    expect(verifiers()).toHaveLength(0);
    expect([...jar.keys()].some((name) => /auth-token(\.\d+)?$/.test(name))).toBe(true);
  });

  it("finishes the first tab's sign-in after a second tab started one", async () => {
    const first = await start("/invite");
    const second = await start("/join");
    authFetch.mockImplementation(async () => session());
    for (const [started, next] of [[first, "/invite"], [second, "/join"]] as const) {
      const response = await finish(`${callbackQuery(started)}&code=abc`);
      expect(response.headers.get("location")).toBe(next);
      const { code_verifier } = JSON.parse(String(authFetch.mock.lastCall?.[1]?.body));
      const challenge = createHash("sha256").update(code_verifier).digest("base64url");
      expect(started.searchParams.get("code_challenge")).toBe(challenge);
    }
    expect(verifiers()).toHaveLength(0);
  });

  it("refuses a code in a browser that didn't start the sign-in", async () => {
    const response = await finish("code=stolen&next=%2Fjoin");
    expect(response.headers.get("location")).toBe("/login?next=%2Fjoin&error=google_failed#");
    expect(authFetch).not.toHaveBeenCalled();
    expect(jar.size).toBe(0);
  });

  it("replaces an error fragment the browser would otherwise carry to sign-in", async () => {
    const callback = "https://app.example.com/auth/callback?error=server_error#error_description=secret-detail";
    const location = (await finish("error=server_error")).headers.get("location") ?? "";
    // The Fetch standard: a redirect inherits the old fragment only when its own is null, not empty.
    expect(location.endsWith("#")).toBe(true);
    expect(new URL(location, callback).href).not.toContain("secret-detail");
  });

  it("hides Auth's own error text", async () => {
    await start("/");
    authFetch.mockResolvedValue(json({ code: "flow_state_expired", message: "secret-detail" }, 400));
    const response = await finish("code=abc&next=%2F");
    expect(response.cookies.get("vayu-workspace")).toBeUndefined();
    expect(response.headers.get("location")).toBe("/login?next=%2F&error=google_failed#");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-detail");
  });

  it.each([
    ["error=access_denied&error_description=secret-detail&next=%2Finvite", "/login?next=%2Finvite&error=google_cancelled#"],
    ["error=access_denied&error_code=&next=%2Finvite", "/login?next=%2Finvite&error=google_cancelled#"],
    ["error=access_denied&error_code=user_banned&next=%2Finvite", "/login?next=%2Finvite&error=google_failed#"],
    ["error=access_denied&error_code=signup_disabled", "/login?next=%2F&error=google_failed#"],
    ["error=server_error&error_description=secret-detail", "/login?next=%2F&error=google_failed#"],
    ["", "/login?next=%2F&error=google_failed#"],
    ["error=access_denied&next=https%3A%2F%2Fevil.example", "/login?next=%2F&error=google_cancelled#"],
  ])("sends %j back to sign-in", async (query, location) => {
    expect((await finish(query)).headers.get("location")).toBe(location);
    expect(authFetch).not.toHaveBeenCalled();
  });
});

describe("oauthFailureMessage", () => {
  it("answers only our own codes", () => {
    expect(oauthFailureMessage("google_cancelled")).toMatch(/cancelled/);
    for (const raw of [undefined, "toString", "<b>hi</b>", ["google_failed"]]) expect(oauthFailureMessage(raw)).toBeNull();
  });
});
