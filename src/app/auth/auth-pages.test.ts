import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginForm } from "../login/login-form";
import { ForgotPasswordForm } from "./forgot-password/forgot-password-form";
import { ConfirmEmailForm } from "./confirm/confirm-email-form";
import { ResetPasswordForm, validateNewPasswordFields } from "./reset-password/reset-password-form";
import * as useEmailLinkModule from "./use-email-link";
import type { ConfirmEmailState, EmailRequestState, ResetPasswordState } from "./actions";

const mocks = vi.hoisted(() => ({
  actionState: { kind: "idle" } as unknown,
  pending: false,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useActionState: (
      _action: unknown,
      initialState: unknown,
    ): [unknown, (payload: FormData) => void, boolean] => {
      const state =
        mocks.actionState && typeof mocks.actionState === "object"
          ? mocks.actionState
          : initialState;
      return [state, () => {}, mocks.pending];
    },
  };
});

afterEach(() => {
  mocks.actionState = { kind: "idle" };
  mocks.pending = false;
  vi.restoreAllMocks();
});

const TOKEN = "t".repeat(32);

describe("LoginForm recovery and resend flows", () => {
  it("links to forgot-password preserving safe next paths", () => {
    const html = renderToStaticMarkup(createElement(LoginForm, { next: "/invite" }));
    expect(html).toContain("Forgot password?");
    expect(html).toContain('href="/auth/forgot-password?next=%2Finvite"');
  });

  it("offers resend confirmation on email_not_confirmed error and check-email", () => {
    mocks.actionState = {
      kind: "error",
      code: "email_not_confirmed",
      message: "Confirm your email before signing in.",
    };
    const unconfirmed = renderToStaticMarkup(createElement(LoginForm, { next: "/join" }));
    expect(unconfirmed).toContain("Confirm your email before signing in.");
    expect(unconfirmed).toContain("Resend confirmation email");
    expect(unconfirmed).toContain('name="next" value="/join"');

    mocks.actionState = { kind: "check-email", email: "editor@vayu.test" };
    const checkEmail = renderToStaticMarkup(createElement(LoginForm, { next: "/join" }));
    expect(checkEmail).toContain("Check editor@vayu.test for a confirmation link");
    expect(checkEmail).toContain("Resend confirmation email");
    expect(checkEmail).toContain('name="next" value="/join"');
  });
});

describe("ForgotPasswordForm", () => {
  it("renders request form and sent/error states preserving next", () => {
    const idle = renderToStaticMarkup(createElement(ForgotPasswordForm, { next: "/invite" }));
    expect(idle).toContain("Reset your password");
    expect(idle).toContain('name="next" value="/invite"');
    expect(idle).toContain('href="/login?next=/invite"');
    expect(idle).toContain("Send reset link");

    mocks.actionState = { kind: "sent", email: "user@example.com" } satisfies EmailRequestState;
    const sent = renderToStaticMarkup(createElement(ForgotPasswordForm, { next: "/join" }));
    expect(sent).toContain("If an account exists for user@example.com");
    expect(sent).toContain('href="/login?next=/join"');

    mocks.actionState = { kind: "error", message: "Enter a valid email address." } satisfies EmailRequestState;
    const err = renderToStaticMarkup(createElement(ForgotPasswordForm, { next: "/" }));
    expect(err).toContain("Enter a valid email address.");
  });
});

describe("ConfirmEmailForm", () => {
  it("shows checking state before hydration and never auto-submits", () => {
    vi.spyOn(useEmailLinkModule, "useEmailLink").mockReturnValue({
      ready: false,
      link: null,
      next: null,
      source: "none",
      generation: 0,
      clear: vi.fn(),
    });
    const html = renderToStaticMarkup(
      createElement(ConfirmEmailForm, { pageNext: "/invite", signedInEmail: null }),
    );
    expect(html).toContain("Checking confirmation link…");
    expect(html).not.toContain("Confirm email");
  });

  it("renders explicit confirm button with hidden token and signed-in notice", () => {
    vi.spyOn(useEmailLinkModule, "useEmailLink").mockReturnValue({
      ready: true,
      link: { tokenHash: TOKEN, next: "/invite" },
      next: "/invite",
      source: "valid-hash",
      generation: 1,
      clear: vi.fn(),
    });
    const html = renderToStaticMarkup(
      createElement(ConfirmEmailForm, { pageNext: "/", signedInEmail: "other@vayu.test" }),
    );
    expect(html).toContain("Confirm email");
    expect(html).toContain(`name="token_hash" value="${TOKEN}"`);
    expect(html).toContain('name="next" value="/invite"');
    expect(html).toContain("other@vayu.test");
  });

  it("shows neutral already-signed-in UI using authoritative browser ?next= even when server pageNext is stale", () => {
    // Browser Back to /auth/confirm?next=%2Fjoin with stale server pageNext="/"
    vi.spyOn(useEmailLinkModule, "useEmailLink").mockReturnValue({
      ready: true,
      link: null,
      next: "/join",
      source: "none",
      generation: 3,
      clear: vi.fn(),
    });
    const html = renderToStaticMarkup(
      createElement(ConfirmEmailForm, { pageNext: "/", signedInEmail: "editor@vayu.test" }),
    );
    expect(html).toContain("Already signed in");
    expect(html).toContain("editor@vayu.test");
    expect(html).toContain('href="/join"');
    expect(html).toContain('action="/auth/signout"');
    expect(html).toContain('name="next" value="/join"');
    expect(html).not.toContain("Confirmation link expired");

    // Malformed fragment (source: "invalid-hash") still shows expired/invalid even when signed in
    vi.spyOn(useEmailLinkModule, "useEmailLink").mockReturnValue({
      ready: true,
      link: null,
      next: "/invite",
      source: "invalid-hash",
      generation: 1,
      clear: vi.fn(),
    });
    const malformed = renderToStaticMarkup(
      createElement(ConfirmEmailForm, { pageNext: "/invite", signedInEmail: "editor@vayu.test" }),
    );
    expect(malformed).toContain("This confirmation link is invalid or has expired.");
  });

  it("retains safe next after clear() on confirmed, invalid-link, rate-limited, and try-again", () => {
    // Simulate post-clear state: link is null, next is still "/join"
    vi.spyOn(useEmailLinkModule, "useEmailLink").mockReturnValue({
      ready: true,
      link: null,
      next: "/join",
      source: "valid-hash",
      generation: 1,
      clear: vi.fn(),
    });

    mocks.actionState = {
      kind: "confirmed",
      loginPath: "/login?next=/join",
      otherAccountSignedIn: true,
    } satisfies ConfirmEmailState;
    const confirmedOther = renderToStaticMarkup(
      createElement(ConfirmEmailForm, { pageNext: "/", signedInEmail: "other@vayu.test" }),
    );
    expect(confirmedOther).toContain("Email confirmed");
    expect(confirmedOther).toContain('action="/auth/signout"');
    expect(confirmedOther).toContain('name="next" value="/join"');
    expect(confirmedOther).toContain('href="/login?next=/join"');

    mocks.actionState = { kind: "invalid-link" } satisfies ConfirmEmailState;
    const invalid = renderToStaticMarkup(
      createElement(ConfirmEmailForm, { pageNext: "/", signedInEmail: null }),
    );
    expect(invalid).toContain("This confirmation link is invalid or has expired.");
    expect(invalid).toContain("Resend confirmation email");
    expect(invalid).toContain('name="next" value="/join"');
    expect(invalid).toContain('href="/login?next=/join"');

    vi.spyOn(useEmailLinkModule, "useEmailLink").mockReturnValue({
      ready: true,
      link: { tokenHash: TOKEN, next: "/join" },
      next: "/join",
      source: "valid-hash",
      generation: 1,
      clear: vi.fn(),
    });

    mocks.actionState = { kind: "rate-limited" } satisfies ConfirmEmailState;
    const rateLimited = renderToStaticMarkup(
      createElement(ConfirmEmailForm, { pageNext: "/", signedInEmail: null }),
    );
    expect(rateLimited).toContain("Too many attempts");
    expect(rateLimited).toContain("Confirm email");

    mocks.actionState = { kind: "try-again" } satisfies ConfirmEmailState;
    const tryAgain = renderToStaticMarkup(
      createElement(ConfirmEmailForm, { pageNext: "/", signedInEmail: null }),
    );
    expect(tryAgain).toContain("couldn’t verify your confirmation link right now");
    expect(tryAgain).toContain("Confirm email");
  });
});

describe("ResetPasswordForm", () => {
  it("validates min length, 72-byte UTF-8 max, and password match", () => {
    expect(validateNewPasswordFields("short", "short")).toEqual({
      field: "password",
      message: "Password must be at least 8 characters",
    });
    expect(validateNewPasswordFields("🔥".repeat(19), "🔥".repeat(19))).toEqual({
      field: "password",
      message: "Password is too long",
    });
    expect(validateNewPasswordFields("valid-pass-1", "valid-pass-2")).toEqual({
      field: "confirm_password",
      message: "Passwords don’t match",
    });
    expect(validateNewPasswordFields("valid-pass-1", "valid-pass-1")).toBeNull();
  });

  it("renders password form, field errors, link-used, and updated states retaining safe next after clear()", () => {
    vi.spyOn(useEmailLinkModule, "useEmailLink").mockReturnValue({
      ready: true,
      link: { tokenHash: TOKEN, next: "/invite" },
      next: "/invite",
      source: "valid-hash",
      generation: 1,
      clear: vi.fn(),
    });

    mocks.actionState = {
      kind: "invalid-password",
      field: "confirm_password",
      message: "Passwords don’t match",
    } satisfies ResetPasswordState;
    const mismatch = renderToStaticMarkup(
      createElement(ResetPasswordForm, { pageNext: "/", signedInEmail: "sam@vayu.test" }),
    );
    expect(mismatch).toContain("Passwords don’t match");
    expect(mismatch).toContain("Update password");
    expect(mismatch).toContain("sam@vayu.test");
    expect(mismatch).toContain('aria-label="Show new password"');
    expect(mismatch).toContain('aria-controls="reset-password"');
    expect(mismatch).toContain('aria-label="Show confirm password"');
    expect(mismatch).toContain('aria-controls="reset-confirm-password"');

    // Simulate post-clear state: link is null, next "/join" retained for this attempt
    vi.spyOn(useEmailLinkModule, "useEmailLink").mockReturnValue({
      ready: true,
      link: null,
      next: "/join",
      source: "valid-hash",
      generation: 1,
      clear: vi.fn(),
    });

    mocks.actionState = { kind: "link-used", reason: "weak-password" } satisfies ResetPasswordState;
    const weakUsed = renderToStaticMarkup(
      createElement(ResetPasswordForm, { pageNext: "/", signedInEmail: null }),
    );
    expect(weakUsed).toContain("too weak");
    expect(weakUsed).toContain('href="/auth/forgot-password?next=%2Fjoin"');
    expect(weakUsed).toContain('href="/login?next=/join"');

    mocks.actionState = { kind: "link-used", reason: "unconfirmed" } satisfies ResetPasswordState;
    const unconfirmedUsed = renderToStaticMarkup(
      createElement(ResetPasswordForm, { pageNext: "/", signedInEmail: null }),
    );
    expect(unconfirmedUsed).toContain("couldn’t confirm the password change");

    mocks.actionState = {
      kind: "updated",
      loginPath: "/login?next=/join",
      otherAccountSignedIn: true,
      sessionsRevoked: true,
    } satisfies ResetPasswordState;
    const updatedRevoked = renderToStaticMarkup(
      createElement(ResetPasswordForm, { pageNext: "/", signedInEmail: "other@vayu.test" }),
    );
    expect(updatedRevoked).toContain("Password updated");
    expect(updatedRevoked).toContain("active access tokens may remain valid briefly until they expire");
    expect(updatedRevoked).not.toContain("couldn’t revoke existing sessions");
    expect(updatedRevoked).toContain('action="/auth/signout"');
    expect(updatedRevoked).toContain('name="next" value="/join"');
    expect(updatedRevoked).toContain('href="/login?next=/join"');

    mocks.actionState = {
      kind: "updated",
      loginPath: "/login?next=/join",
      otherAccountSignedIn: false,
      sessionsRevoked: false,
    } satisfies ResetPasswordState;
    const updatedNotRevoked = renderToStaticMarkup(
      createElement(ResetPasswordForm, { pageNext: "/", signedInEmail: null }),
    );
    expect(updatedNotRevoked).toContain("Password updated");
    expect(updatedNotRevoked).toContain("couldn’t revoke existing sessions on other devices");
    expect(updatedNotRevoked).toContain("active access tokens remain valid until they expire");
    expect(updatedNotRevoked).not.toContain('action="/auth/signout"');
  });
});
