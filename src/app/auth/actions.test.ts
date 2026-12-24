import { AuthError } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  after: vi.fn<(task: () => Promise<void>) => void>(),
  setCookie: vi.fn(),
  createEphemeral: vi.fn(),
  ephemeral: {
    resetPasswordForEmail: vi.fn(),
    resend: vi.fn(),
    verifyOtp: vi.fn(),
    updateUser: vi.fn(),
    signOut: vi.fn(),
    admin: { signOut: vi.fn() },
  },
  browser: {
    getClaims: vi.fn(),
    setSession: vi.fn(),
    signOut: vi.fn(),
    signUp: vi.fn(),
    signInWithPassword: vi.fn(),
  },
}));

vi.mock("next/server", () => ({ after: mocks.after }));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: mocks.setCookie }) }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("@/lib/supabase/ephemeral", () => ({ createEphemeralClient: mocks.createEphemeral }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth: mocks.browser }) }));

import { signIn, signUp } from "@/app/login/actions";
import { confirmEmail, requestPasswordReset, resendConfirmation, resetPassword } from "./actions";

const TOKEN = "f".repeat(56);
const PASSWORD = "correct horse";
const idle = { kind: "idle" } as const;
const { ephemeral, browser } = mocks;
const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}
const resetForm = (extra: Record<string, string> = {}) =>
  form({ token_hash: TOKEN, password: PASSWORD, confirm_password: PASSWORD, next: "/invite", ...extra });
const authError = (code: string | undefined, status: number | undefined) =>
  new AuthError("secret-detail person@example.com", status, code);
const signedInAs = (id: string | null) =>
  browser.getClaims.mockResolvedValue({ data: id === null ? null : { claims: { sub: id } }, error: null });

beforeEach(() => {
  vi.resetAllMocks();
  warn.mockImplementation(() => {});
  mocks.createEphemeral.mockReturnValue({ auth: ephemeral });
  ephemeral.verifyOtp.mockResolvedValue({
    data: { user: { id: "u1" }, session: { access_token: "at", refresh_token: "rt" } },
    error: null,
  });
  ephemeral.updateUser.mockResolvedValue({ data: {}, error: null });
  ephemeral.signOut.mockResolvedValue({ error: null });
  ephemeral.admin.signOut.mockResolvedValue({ data: null, error: null });
  browser.setSession.mockResolvedValue({ data: {}, error: null });
  browser.signOut.mockResolvedValue({ error: null });
  signedInAs(null);
});

describe.each([
  ["requestPasswordReset", requestPasswordReset, ephemeral.resetPasswordForEmail],
  ["resendConfirmation", resendConfirmation, ephemeral.resend],
])("%s", (_name, action, send) => {
  it("answers before contacting Auth, so the answer can't depend on the account", async () => {
    const state = await action(idle, form({ email: " a@example.com ", next: "/join" }));
    expect(state).toEqual({ kind: "sent", email: "a@example.com" });
    expect(send).not.toHaveBeenCalled();
    expect(mocks.after).toHaveBeenCalledOnce();
  });

  it("logs a failed send without the address, message or link", async () => {
    send.mockResolvedValue({ data: null, error: authError("over_email_send_rate_limit", 429) });
    await action(idle, form({ email: "person@example.com" }));
    await mocks.after.mock.calls[0]?.[0]();
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/person@|secret-detail/);
  });

  it("refuses a malformed address", async () => {
    expect((await action(idle, form({ email: "nope" }))).kind).toBe("error");
    expect(mocks.after).not.toHaveBeenCalled();
  });
});

it("email requests carry a safe next on the trusted origin", async () => {
  ephemeral.resetPasswordForEmail.mockResolvedValue({ error: null });
  ephemeral.resend.mockResolvedValue({ error: null });
  await requestPasswordReset(idle, form({ email: "a@example.com", next: "/invite?token=secret" }));
  await resendConfirmation(idle, form({ email: "a@example.com", next: "//evil.example" }));
  for (const [task] of mocks.after.mock.calls) await task();
  expect(ephemeral.resetPasswordForEmail).toHaveBeenCalledWith("a@example.com", {
    redirectTo: "http://localhost:3000/auth/reset-password?next=%2Finvite",
  });
  expect(ephemeral.resend).toHaveBeenCalledWith({
    type: "signup",
    email: "a@example.com",
    options: { emailRedirectTo: "http://localhost:3000/auth/confirm?next=%2F" },
  });
});

describe("resetPassword", () => {
  it("needs the emailed proof even when signed in", async () => {
    signedInAs("u1");
    expect(await resetPassword(idle, resetForm({ token_hash: "" }))).toEqual({ kind: "invalid-link" });
    expect(ephemeral.verifyOtp).not.toHaveBeenCalled();
    expect(ephemeral.updateUser).not.toHaveBeenCalled();
  });

  it("checks the password before using the link up", async () => {
    expect(await resetPassword(idle, resetForm({ password: "short" }))).toMatchObject({ field: "password" });
    expect(await resetPassword(idle, resetForm({ confirm_password: "other" }))).toMatchObject({
      field: "confirm_password",
    });
    expect(ephemeral.verifyOtp).not.toHaveBeenCalled();
  });

  it("changes the password, ends every session and keeps the way back", async () => {
    const state = await resetPassword(idle, resetForm());
    expect(ephemeral.verifyOtp).toHaveBeenCalledWith({ type: "recovery", token_hash: TOKEN });
    expect(ephemeral.updateUser).toHaveBeenCalledWith({ password: PASSWORD });
    expect(ephemeral.admin.signOut).toHaveBeenCalledWith("at", "global");
    expect(state).toEqual({
      kind: "updated",
      loginPath: "/login?next=/invite",
      otherAccountSignedIn: false,
      sessionsRevoked: true,
    });
    expect(browser.setSession).not.toHaveBeenCalled();
    expect(browser.signOut).not.toHaveBeenCalled();
  });

  it("clears this browser only when it is signed in as the recovered user", async () => {
    signedInAs("u1");
    await resetPassword(idle, resetForm());
    expect(browser.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("leaves another signed-in user alone", async () => {
    signedInAs("someone-else");
    expect(await resetPassword(idle, resetForm())).toMatchObject({ kind: "updated", otherAccountSignedIn: true });
    expect(browser.signOut).not.toHaveBeenCalled();
    expect(browser.setSession).not.toHaveBeenCalled();
  });

  describe.each([
    ["a new password", null],
    ["the same password", authError("same_password", 422)],
  ])("with %s", (_name, updateError) => {
    beforeEach(() => ephemeral.updateUser.mockResolvedValue({ data: {}, error: updateError }));

    it("reports sessions revoked once Auth confirms it", async () => {
      expect(await resetPassword(idle, resetForm())).toMatchObject({ kind: "updated", sessionsRevoked: true });
      expect(ephemeral.admin.signOut).toHaveBeenCalledWith("at", "global");
    });

    it.each([
      ["bad_jwt", 401],
      ["session_not_found", 403],
      [undefined, 404],
      ["over_request_rate_limit", 429],
      ["unexpected_failure", 500],
      [undefined, 0],
    ])("reports sessions not revoked after %s (%s)", async (code, status) => {
      signedInAs("u1");
      ephemeral.admin.signOut.mockResolvedValue({ data: null, error: authError(code, status) });
      expect(await resetPassword(idle, resetForm())).toEqual({
        kind: "updated",
        loginPath: "/login?next=/invite",
        otherAccountSignedIn: false,
        sessionsRevoked: false,
      });
      // This browser is still signed out, and the log holds no message or address.
      expect(browser.signOut).toHaveBeenCalledWith({ scope: "local" });
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/person@|secret-detail/);
    });
  });

  it.each([
    ["weak_password", 422, "weak-password"],
    [undefined, 0, "unconfirmed"],
  ])("says the link is used after %s", async (code, status, reason) => {
    ephemeral.updateUser.mockResolvedValue({ data: {}, error: authError(code, status) });
    expect(await resetPassword(idle, resetForm())).toEqual({ kind: "link-used", reason });
    expect(ephemeral.admin.signOut).not.toHaveBeenCalled();
  });

  it("never redirects to another site", async () => {
    expect(await resetPassword(idle, resetForm({ next: "//evil.example" }))).toMatchObject({ loginPath: "/login" });
  });
});

describe.each([
  ["resetPassword", (data: FormData) => resetPassword(idle, data)],
  ["confirmEmail", (data: FormData) => confirmEmail(idle, data)],
])("%s proof failures", (_name, run) => {
  it.each([
    ["otp_expired", 403, "invalid-link"],
    ["over_request_rate_limit", 429, "rate-limited"],
    ["unexpected_failure", 500, "try-again"],
    [undefined, 0, "try-again"],
  ])("%s (%s) is %s and exposes nothing", async (code, status, kind) => {
    ephemeral.verifyOtp.mockResolvedValue({ data: { user: null, session: null }, error: authError(code, status) });
    expect(await run(resetForm())).toEqual({ kind });
    expect(ephemeral.updateUser).not.toHaveBeenCalled();
    expect(browser.setSession).not.toHaveBeenCalled();
  });
});

describe("confirmEmail", () => {
  const data = () => form({ token_hash: TOKEN, next: "/join" });

  it("signs in a browser with no session and continues", async () => {
    await expect(confirmEmail(idle, data())).rejects.toThrow("redirect:/join");
    expect(ephemeral.verifyOtp).toHaveBeenCalledWith({ type: "signup", token_hash: TOKEN });
    expect(browser.setSession).toHaveBeenCalledWith({ access_token: "at", refresh_token: "rt" });
  });

  it("continues without replacing the same user's session", async () => {
    signedInAs("u1");
    await expect(confirmEmail(idle, data())).rejects.toThrow("redirect:/join");
    expect(browser.setSession).not.toHaveBeenCalled();
    expect(ephemeral.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("confirms but keeps another user's session", async () => {
    signedInAs("someone-else");
    expect(await confirmEmail(idle, data())).toEqual({
      kind: "confirmed",
      loginPath: "/login?next=/join",
      otherAccountSignedIn: true,
    });
    expect(browser.setSession).not.toHaveBeenCalled();
    expect(browser.signOut).not.toHaveBeenCalled();
  });

  it("keeps a session it couldn't check", async () => {
    browser.getClaims.mockResolvedValue({ data: null, error: authError(undefined, 0) });
    expect(await confirmEmail(idle, data())).toMatchObject({ kind: "confirmed", otherAccountSignedIn: false });
    expect(browser.setSession).not.toHaveBeenCalled();
  });
});

describe("login actions", () => {
  const credentials = form({ email: "a@example.com", password: PASSWORD, next: "/join" });

  it("signs up with the trusted origin", async () => {
    browser.signUp.mockResolvedValue({ data: { session: null }, error: null });
    expect(await signUp(idle, credentials)).toEqual({ kind: "check-email", email: "a@example.com" });
    expect(browser.signUp).toHaveBeenCalledWith({
      email: "a@example.com",
      password: PASSWORD,
      options: { emailRedirectTo: "http://localhost:3000/auth/confirm?next=%2Fjoin" },
    });
  });

  it.each(["over_email_send_rate_limit", "user_already_exists", "email_exists"])(
    "answers %s like any other sign-up",
    async (code) => {
      browser.signUp.mockResolvedValue({ data: { session: null }, error: authError(code, 422) });
      expect(await signUp(idle, credentials)).toEqual({ kind: "check-email", email: "a@example.com" });
    },
  );

  it("doesn't pass raw sign-up errors on", async () => {
    browser.signUp.mockResolvedValue({ data: { session: null }, error: authError("unexpected_failure", 500) });
    expect(JSON.stringify(await signUp(idle, credentials))).not.toContain("secret-detail");
  });

  it("marks an unconfirmed email so the page can offer a new link", async () => {
    browser.signInWithPassword.mockResolvedValue({ error: authError("email_not_confirmed", 400) });
    expect(await signIn(idle, credentials)).toMatchObject({ kind: "error", code: "email_not_confirmed" });
    expect(mocks.setCookie).not.toHaveBeenCalled();
  });

  it.each([
    ["/join", "/join"],
    ["/invite", "/invite"],
    ["/select-workspace", "/select-workspace"],
    ["", "/"],
  ])("forgets an earlier session's workspace on sign-in and goes to next (%j)", async (next, destination) => {
    browser.signInWithPassword.mockResolvedValue({ error: null });
    const data = form({ email: "a@example.com", password: PASSWORD, next });
    await expect(signIn(idle, data)).rejects.toThrow(`redirect:${destination}`);
    expect(mocks.setCookie).toHaveBeenCalledExactlyOnceWith("vayu-workspace", "", { path: "/", sameSite: "lax", maxAge: 0 });
  });

  it("keeps the workspace when the password is wrong", async () => {
    browser.signInWithPassword.mockResolvedValue({ error: authError("invalid_credentials", 400) });
    expect(await signIn(idle, credentials)).toMatchObject({ kind: "error" });
    expect(mocks.setCookie).not.toHaveBeenCalled();
  });
});
