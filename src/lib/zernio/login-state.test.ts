import { NextResponse } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearStateCookie, newState, readLoginState, setStateCookie, ZERNIO_STATE_COOKIE, type LoginState } from "./login-state";

const value = (): LoginState => ({ state: newState(), workspaceId: 10, userId: "user-1", zernioProfileId: "profileA" });
afterEach(() => vi.unstubAllEnvs());

describe("the login state cookie", () => {
  it.each([
    ["https://app.example.com", true],
    ["http://localhost:3000", false],
  ])("is HttpOnly, Lax, short-lived and kept to the Zernio routes (%s)", (appUrl, secure) => {
    vi.stubEnv("APP_URL", appUrl);
    const response = NextResponse.json({});
    setStateCookie({ response, value: value() });
    expect(response.cookies.get(ZERNIO_STATE_COOKIE)).toMatchObject({ httpOnly: true, sameSite: "lax", secure, path: "/api/meta/zernio", maxAge: 600 });
    clearStateCookie(response);
    expect(response.cookies.get(ZERNIO_STATE_COOKIE)).toMatchObject({ value: "", maxAge: 0, path: "/api/meta/zernio" });
  });

  it("makes a new unguessable state each time", () => {
    expect(newState()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newState()).not.toBe(newState());
  });

  it("gives the started login back only for its own state", () => {
    const started = value();
    const cookie = JSON.stringify(started);
    expect(readLoginState({ cookie, returned: started.state })).toEqual(started);
    for (const returned of [null, "", newState(), started.state.slice(0, -1), `${started.state}x`]) {
      expect(readLoginState({ cookie, returned })).toBeNull();
    }
  });

  it("refuses a missing or malformed cookie", () => {
    const started = value();
    const bad = [undefined, "", "not json", "null", JSON.stringify({ ...started, workspaceId: "10" }), JSON.stringify({ ...started, zernioProfileId: "a/b" })];
    for (const cookie of bad) expect(readLoginState({ cookie, returned: started.state })).toBeNull();
    expect(readLoginState({ cookie: JSON.stringify({ ...started, state: "" }), returned: "" })).toBeNull();
  });
});
