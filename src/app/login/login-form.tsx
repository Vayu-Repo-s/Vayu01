"use client";
import Link from "next/link";
import { useActionState, useState } from "react";
import { authPath } from "@/app/auth/email-link-store";
import { ResendConfirmationForm } from "@/app/auth/resend-form";
import { AccessCard } from "@/components/access";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldDescription,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { oauthFailureMessage } from "@/lib/auth/oauth-failure";
import { signIn, signInWithGoogle, signUp, type AuthFormState } from "./actions";

function description(next: string, creating: boolean) {
  if (next === "/invite") return "Use the email address your team invited.";
  if (next === "/join") return "Sign in or create an account, then enter your workspace admin code.";
  return creating
    ? "Enter your email and choose a password."
    : "Enter your email and password to access your workspace.";
}

function GoogleMark() {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 48 48"
      className="size-[18px] shrink-0"
    >
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

export function LoginForm({
  next,
  initialMode = "signin",
  googleEnabled = false,
  initialError,
  deleted = false,
}: {
  next: string;
  initialMode?: "signin" | "signup";
  googleEnabled?: boolean;
  initialError?: string;
  deleted?: boolean;
}) {
  const [creating, setCreating] = useState(initialMode === "signup");
  const [oauthError, setOauthError] = useState<string | null>(() =>
    oauthFailureMessage(initialError),
  );
  return (
    <AccessCard
      title={creating ? "Create your account" : "Sign in"}
      description={description(next, creating)}
    >
      {deleted && (
        <p role="status" className="mb-4 rounded-lg bg-muted px-4 py-3 text-sm">
          Your account has been permanently deleted.
        </p>
      )}
      <Credentials
        key={String(creating)}
        next={next}
        creating={creating}
        googleEnabled={googleEnabled}
        oauthError={oauthError}
        clearOauthError={() => setOauthError(null)}
        toggle={() => {
          setOauthError(null);
          setCreating(!creating);
        }}
      />
      {next !== "/join" && (
        <p className="mt-6 text-center text-sm text-muted-foreground">
          Have an admin code?{" "}
          <Link href="/join" className="font-medium text-foreground underline underline-offset-4">
            Join your team
          </Link>
        </p>
      )}
    </AccessCard>
  );
}

function Credentials({
  next,
  creating,
  googleEnabled,
  oauthError,
  clearOauthError,
  toggle,
}: {
  next: string;
  creating: boolean;
  googleEnabled: boolean;
  oauthError: string | null;
  clearOauthError: () => void;
  toggle: () => void;
}) {
  const [state, action, pending] = useActionState<AuthFormState, FormData>(
    creating ? signUp : signIn,
    { kind: "idle" },
  );
  const [googleState, googleAction, googlePending] = useActionState<AuthFormState, FormData>(
    signInWithGoogle,
    { kind: "idle" },
  );
  const [email, setEmail] = useState("");
  const [lastAttempt, setLastAttempt] = useState<"email" | "google" | null>(null);
  const forgotHref = authPath("/auth/forgot-password", next);
  const busy = pending || googlePending;
  const activeError = busy
    ? null
    : lastAttempt === "email"
      ? state.kind === "error"
        ? state.message
        : null
      : lastAttempt === "google"
        ? googleState.kind === "error"
          ? googleState.message
          : null
        : googleState.kind === "error"
          ? googleState.message
          : state.kind === "error"
            ? state.message
            : oauthError;
  const showResend =
    !busy &&
    lastAttempt !== "google" &&
    state.kind === "error" &&
    state.code === "email_not_confirmed";

  return (
    <div>
      {state.kind === "check-email" ? (
        <div className="flex flex-col gap-3">
          <p role="status" className="break-words text-sm">
            Check {state.email} for a confirmation link to continue.
          </p>
          <ResendConfirmationForm
            next={next}
            lockedEmail={state.email}
            compact
            idPrefix="signup-resend"
          />
          <div className="mt-2 text-center text-sm text-muted-foreground">
            Already confirmed?{" "}
            <Button
              variant="link"
              size="sm"
              type="button"
              onClick={toggle}
            >
              Sign in
            </Button>
          </div>
        </div>
      ) : (
        <>
          {googleEnabled && (
            <>
              <form
                action={googleAction}
                onSubmit={() => {
                  clearOauthError();
                  setLastAttempt("google");
                }}
              >
                <input type="hidden" name="next" value={next} />
                <button
                  type="submit"
                  disabled={busy}
                  aria-busy={googlePending || undefined}
                  className="inline-flex h-10 w-full cursor-pointer items-center justify-center gap-3 rounded-lg border border-[#747775] bg-white px-4 text-sm font-medium text-[#1f1f1f] transition-colors hover:bg-[#f8f9fa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-60"
                >
                  <GoogleMark />
                  <span>Continue with Google</span>
                  {googlePending && <span className="sr-only">Opening Google sign-in…</span>}
                </button>
              </form>
              <div className="my-4 flex items-center gap-3" role="separator" aria-label="or">
                <span className="h-px flex-1 bg-border" aria-hidden="true" />
                <span className="text-xs text-muted-foreground">or</span>
                <span className="h-px flex-1 bg-border" aria-hidden="true" />
              </div>
            </>
          )}
          <form
            action={action}
            onSubmit={() => {
              clearOauthError();
              setLastAttempt("email");
            }}
          >
            <input type="hidden" name="next" value={next} />
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="email">Email</FieldLabel>
                <Input
                  id="email"
                  name="email"
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="you@company.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </Field>
              <Field>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel htmlFor="password">Password</FieldLabel>
                  {!creating && (
                    <Link
                      href={forgotHref}
                      className="text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground"
                    >
                      Forgot password?
                    </Link>
                  )}
                </div>
                <PasswordInput
                  id="password"
                  name="password"
                  required
                  minLength={8}
                  autoComplete={creating ? "new-password" : "current-password"}
                />
                {creating && (
                  <FieldDescription>Use at least 8 characters.</FieldDescription>
                )}
              </Field>
              {activeError && (
                <p role="alert" className="text-destructive text-sm">
                  {activeError}
                </p>
              )}
              <Button type="submit" disabled={busy}>
                {pending
                  ? "Please wait…"
                  : creating
                    ? "Create account"
                    : "Sign in"}
              </Button>
            </FieldGroup>
          </form>

          {showResend && (
            <div className="mt-4 rounded-lg border border-border bg-muted/30 p-3">
              <p className="text-xs text-muted-foreground">
                Need a fresh confirmation link?
              </p>
              <ResendConfirmationForm
                next={next}
                defaultEmail={email.trim()}
                lockedEmail={email.trim() || undefined}
                compact
                idPrefix="signin-resend"
              />
            </div>
          )}

          <div className="mt-4 text-center text-sm text-muted-foreground">
            {creating ? "Already have an account?" : "Don’t have an account?"}{" "}
            <Button
              variant="link"
              size="sm"
              disabled={busy}
              type="button"
              onClick={toggle}
            >
              {creating ? "Sign in" : "Sign up"}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
