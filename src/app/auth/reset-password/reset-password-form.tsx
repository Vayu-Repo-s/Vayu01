"use client";

import Link from "next/link";
import { useActionState, useEffect, useState } from "react";
import { AccessCard, SignOut } from "@/components/access";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { PasswordInput } from "@/components/ui/password-input";
import type { EmailLink } from "@/lib/auth/email-link";
import { newPasswordSchema } from "@/lib/auth/new-password";
import { signOutDestination } from "@/lib/destinations";
import { resetPassword, type ResetPasswordState } from "../actions";
import { authPath, resolveEffectiveNext } from "../email-link-store";
import { useEmailLink } from "../use-email-link";

export type PasswordClientError = {
  field: "password" | "confirm_password";
  message: string;
} | null;

export function validateNewPasswordFields(
  password: string,
  confirmPassword: string,
): PasswordClientError {
  const parsed = newPasswordSchema.safeParse(password);
  if (!parsed.success) {
    return {
      field: "password",
      message: parsed.error.issues[0]?.message ?? "Enter a new password",
    };
  }
  if (confirmPassword !== parsed.data) {
    return {
      field: "confirm_password",
      message: "Passwords don’t match",
    };
  }
  return null;
}

export function ResetPasswordForm({
  pageNext,
  signedInEmail,
}: {
  pageNext: string;
  signedInEmail: string | null;
}) {
  const { ready, link, next: capturedNext, generation, clear } = useEmailLink("recovery");

  if (!ready) {
    return (
      <AccessCard
        title="Choose a new password"
        description="Set a new password for your account."
      >
        <p role="status" className="text-sm text-muted-foreground">
          Checking reset link…
        </p>
      </AccessCard>
    );
  }

  return (
    <ResetPasswordAttempt
      key={generation}
      generation={generation}
      link={link}
      capturedNext={capturedNext}
      clear={clear}
      pageNext={pageNext}
      signedInEmail={signedInEmail}
    />
  );
}

function ResetPasswordAttempt({
  generation,
  link,
  capturedNext,
  clear,
  pageNext,
  signedInEmail,
}: {
  generation: number;
  link: EmailLink | null;
  capturedNext: string | null;
  clear: (expectedGeneration?: number) => void;
  pageNext: string;
  signedInEmail: string | null;
}) {
  const [state, action, pending] = useActionState<ResetPasswordState, FormData>(resetPassword, {
    kind: "idle",
  });
  const [clientError, setClientError] = useState<PasswordClientError>(null);

  useEffect(() => {
    if (state.kind === "updated" || state.kind === "invalid-link" || state.kind === "link-used") {
      clear(generation);
    }
  }, [state.kind, clear, generation]);

  const effectiveNext = resolveEffectiveNext(capturedNext, pageNext);
  const loginHref = signOutDestination(effectiveNext);
  const forgotHref = authPath("/auth/forgot-password", effectiveNext);

  if (state.kind === "updated") {
    return (
      <AccessCard
        title="Password updated"
        description="Your new password is ready to use."
      >
        <div className="flex flex-col gap-4">
          <p role="status" className="text-sm">
            {state.sessionsRevoked
              ? "Your password has been updated. Existing sessions for that account have been revoked, though active access tokens may remain valid briefly until they expire."
              : "Your password has been updated."}
          </p>
          {!state.sessionsRevoked && (
            <p
              role="alert"
              className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200"
            >
              We couldn’t revoke existing sessions on other devices. Sign out on any other devices where
              this account is signed in, and note that active access tokens remain valid until they expire.
            </p>
          )}
          {state.otherAccountSignedIn && (
            <p className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
              {signedInEmail
                ? `You’re currently signed in as ${signedInEmail}. That session was left active.`
                : "Another account is signed in on this browser and was left active."}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            {state.otherAccountSignedIn && <SignOut next={effectiveNext} />}
            <Link
              href={state.loginPath}
              className="inline-flex h-8 items-center justify-center rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/85"
            >
              Sign in
            </Link>
          </div>
        </div>
      </AccessCard>
    );
  }

  if (state.kind === "link-used") {
    return (
      <AccessCard
        title="Request a new reset link"
        description="This one-time reset link can no longer be reused."
      >
        <div className="flex flex-col gap-4">
          <p role="alert" className="text-sm text-destructive">
            {state.reason === "weak-password"
              ? "That password was rejected as too weak, and this reset link has been used. Request a new reset link and choose a stronger password."
              : "We couldn’t confirm the password change, and this reset link has been used. Request a new reset link to try again."}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Link
              href={forgotHref}
              className="inline-flex h-8 items-center justify-center rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/85"
            >
              Request a new reset link
            </Link>
            <Link
              href={loginHref}
              className="text-sm font-medium text-foreground underline underline-offset-4"
            >
              Back to sign in
            </Link>
          </div>
        </div>
      </AccessCard>
    );
  }

  if (!link || state.kind === "invalid-link") {
    return (
      <AccessCard
        title="Reset link expired"
        description="Request a new one-time link to reset your password."
      >
        <div className="flex flex-col gap-4">
          <p role="alert" className="text-sm text-destructive">
            This password reset link is invalid or has expired.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Link
              href={forgotHref}
              className="inline-flex h-8 items-center justify-center rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/85"
            >
              Request a new reset link
            </Link>
            <Link
              href={loginHref}
              className="text-sm font-medium text-foreground underline underline-offset-4"
            >
              Back to sign in
            </Link>
          </div>
        </div>
      </AccessCard>
    );
  }

  const fieldError =
    clientError ?? (state.kind === "invalid-password" ? { field: state.field, message: state.message } : null);
  const passwordError = fieldError?.field === "password" ? fieldError.message : null;
  const confirmError = fieldError?.field === "confirm_password" ? fieldError.message : null;

  return (
    <AccessCard
      title="Choose a new password"
      description="Enter a new password to finish resetting your account."
    >
      <div className="flex flex-col gap-4">
        {signedInEmail && (
          <p className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
            Currently signed in as <strong className="font-medium text-foreground">{signedInEmail}</strong>.
            Resetting a password ends sessions for the account that requested this link and won’t sign out a
            different account.
          </p>
        )}

        <form
          action={action}
          onSubmit={(event) => {
            const formData = new FormData(event.currentTarget);
            const validation = validateNewPasswordFields(
              String(formData.get("password") ?? ""),
              String(formData.get("confirm_password") ?? ""),
            );
            if (validation) {
              event.preventDefault();
              setClientError(validation);
              return;
            }
            setClientError(null);
          }}
        >
          <input type="hidden" name="token_hash" value={link.tokenHash} />
          <input type="hidden" name="next" value={effectiveNext} />
          <FieldGroup>
            <Field data-invalid={passwordError ? "true" : undefined}>
              <FieldLabel htmlFor="reset-password">New password</FieldLabel>
              <PasswordInput
                id="reset-password"
                name="password"
                required
                minLength={8}
                autoComplete="new-password"
                showLabel="Show new password"
                hideLabel="Hide new password"
                aria-invalid={passwordError ? true : undefined}
                aria-describedby={passwordError ? "reset-password-error" : "reset-password-hint"}
                onChange={() => {
                  if (clientError) setClientError(null);
                }}
              />
              <FieldDescription id="reset-password-hint">
                Use at least 8 characters (up to 72 bytes).
              </FieldDescription>
              {passwordError && (
                <p id="reset-password-error" role="alert" className="text-sm text-destructive">
                  {passwordError}
                </p>
              )}
            </Field>

            <Field data-invalid={confirmError ? "true" : undefined}>
              <FieldLabel htmlFor="reset-confirm-password">Confirm new password</FieldLabel>
              <PasswordInput
                id="reset-confirm-password"
                name="confirm_password"
                required
                minLength={8}
                autoComplete="new-password"
                showLabel="Show confirm password"
                hideLabel="Hide confirm password"
                aria-invalid={confirmError ? true : undefined}
                aria-describedby={confirmError ? "reset-confirm-error" : undefined}
                onChange={() => {
                  if (clientError) setClientError(null);
                }}
              />
              {confirmError && (
                <p id="reset-confirm-error" role="alert" className="text-sm text-destructive">
                  {confirmError}
                </p>
              )}
            </Field>

            {state.kind === "rate-limited" && (
              <p role="alert" className="text-sm text-destructive">
                Too many attempts. Wait a few minutes, then try again.
              </p>
            )}

            {state.kind === "try-again" && (
              <p role="alert" className="text-sm text-destructive">
                We couldn’t complete the reset right now. Your link is still usable—please try again.
              </p>
            )}

            <Button type="submit" disabled={pending}>
              {pending ? "Updating…" : "Update password"}
            </Button>

            <p className="text-center text-sm text-muted-foreground">
              <Link href={loginHref} className="font-medium text-foreground underline underline-offset-4">
                Back to sign in
              </Link>
            </p>
          </FieldGroup>
        </form>
      </div>
    </AccessCard>
  );
}
