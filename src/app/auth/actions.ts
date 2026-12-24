"use server";

import { redirect } from "next/navigation";
import { after } from "next/server";
import { z } from "zod";
import { tokenHashSchema } from "@/lib/auth/email-link";
import { proofFailure, warnAuth, type ProofFailure } from "@/lib/auth/errors";
import { newPasswordSchema } from "@/lib/auth/new-password";
import { emailRedirect } from "@/lib/auth/redirects";
import { safeNextPath, signOutDestination } from "@/lib/destinations";
import { createEphemeralClient } from "@/lib/supabase/ephemeral";
import { createClient } from "@/lib/supabase/server";

/** `sent` says nothing about whether the account exists or an email went out. */
export type EmailRequestState =
  | { kind: "idle" }
  | { kind: "error"; message: string }
  | { kind: "sent"; email: string };

export type ResetPasswordState =
  | { kind: "idle" }
  /** The link is still unused: correct the field and submit again. */
  | { kind: "invalid-password"; field: "password" | "confirm_password"; message: string }
  | { kind: ProofFailure }
  /** The link was used up but the change wasn't confirmed: a new link is needed. */
  | { kind: "link-used"; reason: "weak-password" | "unconfirmed" }
  /**
   * `sessionsRevoked`: Auth accepted the request to end this account's sessions, so none can be
   * renewed. Access tokens already issued still work until they expire (`jwt_expiry`). False means
   * the password is set but the sign-out wasn't confirmed: never say other devices are signed out.
   */
  | { kind: "updated"; loginPath: string; otherAccountSignedIn: boolean; sessionsRevoked: boolean };

export type ConfirmEmailState =
  | { kind: "idle" }
  | { kind: ProofFailure }
  /** Confirmed, but this browser's session was left alone. A plain success redirects instead. */
  | { kind: "confirmed"; loginPath: string; otherAccountSignedIn: boolean };

const emailSchema = z.string().trim().pipe(z.email());

/**
 * Both email requests answer before contacting Auth. Auth only sends (and only
 * reports send limits and SMTP failures) for real accounts, so waiting for it
 * would reveal which addresses exist through the answer or its timing.
 */
function parseEmail(formData: FormData): EmailRequestState & { kind: "error" | "sent" } {
  const email = emailSchema.safeParse(formData.get("email"));
  return email.success
    ? { kind: "sent", email: email.data }
    : { kind: "error", message: "Enter a valid email address." };
}

export async function requestPasswordReset(
  _prev: EmailRequestState,
  formData: FormData,
): Promise<EmailRequestState> {
  const result = parseEmail(formData);
  if (result.kind === "error") return result;
  const redirectTo = emailRedirect({ type: "recovery", next: safeNextPath(formData.get("next")) });
  after(async () => {
    const { error } = await createEphemeralClient().auth.resetPasswordForEmail(result.email, { redirectTo });
    if (error) warnAuth("password reset email failed", error);
  });
  return result;
}

export async function resendConfirmation(
  _prev: EmailRequestState,
  formData: FormData,
): Promise<EmailRequestState> {
  const result = parseEmail(formData);
  if (result.kind === "error") return result;
  const emailRedirectTo = emailRedirect({ type: "signup", next: safeNextPath(formData.get("next")) });
  after(async () => {
    const { error } = await createEphemeralClient().auth.resend({
      type: "signup",
      email: result.email,
      options: { emailRedirectTo },
    });
    if (error) warnAuth("confirmation email failed", error);
  });
  return result;
}

type BrowserSession = { kind: "none" } | { kind: "user"; id: string } | { kind: "unknown" };

/** `unknown` (a refused or unreachable check) is treated as someone else's session. */
async function readBrowserSession(supabase: Awaited<ReturnType<typeof createClient>>): Promise<BrowserSession> {
  const { data, error } = await supabase.auth.getClaims();
  if (error) return { kind: "unknown" };
  return data ? { kind: "user", id: data.claims.sub } : { kind: "none" };
}

/**
 * Uses the emailed proof and changes the password in one POST. The recovery
 * session exists only in memory: a signed-in session is never accepted as
 * proof, and another account signed in to this browser stays signed in.
 */
export async function resetPassword(
  _prev: ResetPasswordState,
  formData: FormData,
): Promise<ResetPasswordState> {
  const tokenHash = tokenHashSchema.safeParse(formData.get("token_hash"));
  if (!tokenHash.success) return { kind: "invalid-link" };
  // Check everything we can before the proof is used up.
  const password = newPasswordSchema.safeParse(formData.get("password"));
  if (!password.success) {
    const message = password.error.issues[0]?.message ?? "Enter a new password";
    return { kind: "invalid-password", field: "password", message };
  }
  if (formData.get("confirm_password") !== password.data) {
    return { kind: "invalid-password", field: "confirm_password", message: "Passwords don’t match" };
  }

  // Read first: after the global sign-out below, this account's own session may no longer verify.
  const supabase = await createClient();
  const browser = await readBrowserSession(supabase);
  const recovery = createEphemeralClient();
  const proof = await recovery.auth.verifyOtp({ type: "recovery", token_hash: tokenHash.data });
  if (proof.error) return { kind: proofFailure(proof.error) };
  if (!proof.data.session || !proof.data.user) return { kind: "invalid-link" };

  const { error } = await recovery.auth.updateUser({ password: password.data });
  // `same_password`: the account already has the password the user just chose.
  if (error && error.code !== "same_password") {
    warnAuth("password update failed", error);
    await recovery.auth.signOut({ scope: "local" });
    return { kind: "link-used", reason: error.code === "weak_password" ? "weak-password" : "unconfirmed" };
  }

  // End every session of this account, including one an attacker may hold. `auth.signOut` reports
  // success on a 401, 403 or 404 even though nothing was revoked, so send the request directly. It is
  // authorised by the recovered user's own token, not a secret key.
  const signedOut = await recovery.auth.admin.signOut(proof.data.session.access_token, "global");
  if (signedOut.error) warnAuth("sign-out after password reset failed", signedOut.error);

  const sameAccount = browser.kind === "user" && browser.id === proof.data.user.id;
  if (sameAccount) await supabase.auth.signOut({ scope: "local" });
  return {
    kind: "updated",
    loginPath: signOutDestination(formData.get("next")),
    otherAccountSignedIn: browser.kind === "user" && !sameAccount,
    sessionsRevoked: signedOut.error === null,
  };
}

/** Uses a signup proof after a click. Signs in only a browser that has no session. */
export async function confirmEmail(_prev: ConfirmEmailState, formData: FormData): Promise<ConfirmEmailState> {
  const tokenHash = tokenHashSchema.safeParse(formData.get("token_hash"));
  if (!tokenHash.success) return { kind: "invalid-link" };
  const next = safeNextPath(formData.get("next"));

  const supabase = await createClient();
  const browser = await readBrowserSession(supabase);
  const signup = createEphemeralClient();
  const { data, error } = await signup.auth.verifyOtp({ type: "signup", token_hash: tokenHash.data });
  if (error) return { kind: proofFailure(error) };
  if (!data.session || !data.user) return { kind: "invalid-link" };

  if (browser.kind === "none") {
    const { access_token, refresh_token } = data.session;
    const installed = await supabase.auth.setSession({ access_token, refresh_token });
    if (!installed.error) redirect(next);
    warnAuth("sign-in after confirmation failed", installed.error);
  } else {
    // Drop the unused session rather than replace the one in the browser.
    await signup.auth.signOut({ scope: "local" });
    if (browser.kind === "user" && browser.id === data.user.id) redirect(next);
  }
  return {
    kind: "confirmed",
    loginPath: signOutDestination(next),
    otherAccountSignedIn: browser.kind === "user",
  };
}
