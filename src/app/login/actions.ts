"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { warnAuth } from "@/lib/auth/errors";
import { isGoogleSignInEnabled, oauthRedirect } from "@/lib/auth/google";
import { newPasswordSchema } from "@/lib/auth/new-password";
import { OAUTH_FAILURE_MESSAGES } from "@/lib/auth/oauth-failure";
import { emailRedirect } from "@/lib/auth/redirects";
import { safeNextPath } from "@/lib/destinations";
import { createClient } from "@/lib/supabase/server";
import { clearWorkspaceCookie } from "@/lib/workspaces/selection";

const credentialsSchema = z.object({
  email: z.email(),
  password: z.string().min(8, "Password must be at least 8 characters"),
});

const signUpSchema = credentialsSchema.extend({ password: newPasswordSchema });

export type AuthFormState =
  | { kind: "idle" }
  /** `email_not_confirmed` follows a correct password: offer to resend the link. */
  | { kind: "error"; message: string; code?: "email_not_confirmed" }
  | { kind: "check-email"; email: string };

function readCredentials(formData: FormData) {
  return { email: formData.get("email"), password: formData.get("password") };
}

function signUpErrorMessage(code: string | undefined): string {
  if (code === "weak_password") return "Choose a stronger password.";
  if (code === "over_request_rate_limit") return "Too many attempts. Wait a few minutes and try again.";
  return "Could not create the account. Please try again.";
}

export async function signIn(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const parsed = credentialsSchema.safeParse(readCredentials(formData));
  if (!parsed.success) return { kind: "error", message: parsed.error.issues[0]?.message ?? "Invalid input" };

  const supabase = await createClient();
  const { error } = await supabase.auth.signInWithPassword(parsed.data);
  if (error?.code === "email_not_confirmed") {
    return { kind: "error", code: "email_not_confirmed", message: "Confirm your email before signing in." };
  }
  if (error) return { kind: "error", message: error.message };

  clearWorkspaceCookie(await cookies());
  redirect(safeNextPath(formData.get("next")));
}

export async function signUp(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const parsed = signUpSchema.safeParse(readCredentials(formData));
  if (!parsed.success) return { kind: "error", message: parsed.error.issues[0]?.message ?? "Invalid input" };

  const next = safeNextPath(formData.get("next"));
  const supabase = await createClient();
  const { data, error } = await supabase.auth.signUp({
    ...parsed.data,
    options: { emailRedirectTo: emailRedirect({ type: "signup", next }) },
  });
  switch (error?.code) {
    case undefined:
      break;
    // Auth answers these only for some addresses, so they look like a sent email.
    case "over_email_send_rate_limit":
    case "user_already_exists":
    case "email_exists":
      return { kind: "check-email", email: parsed.data.email };
  }
  if (error) return { kind: "error", message: signUpErrorMessage(error.code) };

  // With email confirmation on, there is no session until the link is clicked.
  if (!data.session) return { kind: "check-email", email: parsed.data.email };
  redirect(next);
}

/**
 * Starts "Continue with Google", for new and existing accounts alike. Reads only
 * `next`. The client stores the PKCE verifier in a cookie; `/auth/callback` ends the flow.
 */
export async function signInWithGoogle(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const failed: AuthFormState = { kind: "error", message: OAUTH_FAILURE_MESSAGES.google_failed };
  const redirectTo = oauthRedirect(safeNextPath(formData.get("next")));
  if (!isGoogleSignInEnabled() || redirectTo === undefined) return failed;

  const supabase = await createClient({ oauthStart: true });
  const { data, error } = await supabase.auth.signInWithOAuth({ provider: "google", options: { redirectTo } });
  if (error) {
    warnAuth("google sign-in could not start", error);
    return failed;
  }
  redirect(data.url);
}
