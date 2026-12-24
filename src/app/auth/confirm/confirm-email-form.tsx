"use client";

import Link from "next/link";
import { useActionState, useEffect } from "react";
import { AccessCard, SignOut } from "@/components/access";
import { Button } from "@/components/ui/button";
import type { EmailLink } from "@/lib/auth/email-link";
import { signOutDestination } from "@/lib/destinations";
import { confirmEmail, type ConfirmEmailState } from "../actions";
import { resolveEffectiveNext, type EmailLinkSource } from "../email-link-store";
import { ResendConfirmationForm } from "../resend-form";
import { useEmailLink } from "../use-email-link";

export function ConfirmEmailForm({
  pageNext,
  signedInEmail,
}: {
  pageNext: string;
  signedInEmail: string | null;
}) {
  const { ready, link, next: capturedNext, source, generation, clear } = useEmailLink("signup");

  if (!ready) {
    return (
      <AccessCard
        title="Confirm your email"
        description="Finish setting up your account to continue."
      >
        <p role="status" className="text-sm text-muted-foreground">
          Checking confirmation link…
        </p>
      </AccessCard>
    );
  }

  return (
    <ConfirmEmailAttempt
      key={generation}
      generation={generation}
      link={link}
      capturedNext={capturedNext}
      source={source}
      clear={clear}
      pageNext={pageNext}
      signedInEmail={signedInEmail}
    />
  );
}

function ConfirmEmailAttempt({
  generation,
  link,
  capturedNext,
  source,
  clear,
  pageNext,
  signedInEmail,
}: {
  generation: number;
  link: EmailLink | null;
  capturedNext: string | null;
  source: EmailLinkSource;
  clear: (expectedGeneration?: number) => void;
  pageNext: string;
  signedInEmail: string | null;
}) {
  const [state, action, pending] = useActionState<ConfirmEmailState, FormData>(confirmEmail, {
    kind: "idle",
  });

  useEffect(() => {
    if (state.kind === "confirmed" || state.kind === "invalid-link") {
      clear(generation);
    }
  }, [state.kind, clear, generation]);

  const effectiveNext = resolveEffectiveNext(capturedNext, pageNext);
  const loginHref = signOutDestination(effectiveNext);

  if (state.kind === "confirmed") {
    return (
      <AccessCard
        title="Email confirmed"
        description="Your email address has been verified."
      >
        <div className="flex flex-col gap-4">
          <p role="status" className="text-sm">
            {state.otherAccountSignedIn
              ? signedInEmail
                ? `Your email is confirmed. You’re currently signed in as ${signedInEmail}, so we kept that session active.`
                : "Your email is confirmed. Another account is signed in on this browser, so we kept that session active."
              : "Your email is confirmed. Sign in to continue."}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            {state.otherAccountSignedIn && <SignOut next={effectiveNext} />}
            <Link
              href={state.loginPath}
              className="inline-flex h-8 items-center justify-center rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/85"
            >
              {state.otherAccountSignedIn ? "Continue to sign in" : "Sign in"}
            </Link>
          </div>
        </div>
      </AccessCard>
    );
  }

  if (!link && state.kind === "idle" && source === "none" && signedInEmail) {
    return (
      <AccessCard
        title="Already signed in"
        description="No confirmation link was found in this address."
      >
        <div className="flex flex-col gap-4">
          <p role="status" className="text-sm">
            You’re signed in as <strong className="font-medium">{signedInEmail}</strong>. If you already
            confirmed your email, you can continue now.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Link
              href={effectiveNext}
              className="inline-flex h-8 items-center justify-center rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/85"
            >
              Continue
            </Link>
            <SignOut next={effectiveNext} />
          </div>
          <details className="rounded-lg border border-border bg-muted/20 p-3 text-sm">
            <summary className="cursor-pointer font-medium text-muted-foreground">
              Need a new confirmation email?
            </summary>
            <ResendConfirmationForm next={effectiveNext} compact idPrefix="signedin-confirm-resend" />
          </details>
        </div>
      </AccessCard>
    );
  }

  if (!link || state.kind === "invalid-link") {
    return (
      <AccessCard
        title="Confirmation link expired"
        description="Request a new confirmation link to finish setting up your account."
      >
        <div className="flex flex-col gap-4">
          <p role="alert" className="text-sm text-destructive">
            This confirmation link is invalid or has expired.
          </p>
          <ResendConfirmationForm next={effectiveNext} idPrefix="confirm-resend" />
          <p className="text-center text-sm text-muted-foreground">
            <Link href={loginHref} className="font-medium text-foreground underline underline-offset-4">
              Back to sign in
            </Link>
          </p>
        </div>
      </AccessCard>
    );
  }

  return (
    <AccessCard
      title="Confirm your email"
      description="Click below to confirm your email address and continue."
    >
      <div className="flex flex-col gap-4">
        {signedInEmail && (
          <p className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
            Currently signed in as <strong className="font-medium text-foreground">{signedInEmail}</strong>.
            Confirming a different account won’t replace your current session.
          </p>
        )}

        {state.kind === "rate-limited" && (
          <p role="alert" className="text-sm text-destructive">
            Too many attempts. Wait a few minutes, then try confirming again.
          </p>
        )}

        {state.kind === "try-again" && (
          <p role="alert" className="text-sm text-destructive">
            We couldn’t verify your confirmation link right now. Please try again.
          </p>
        )}

        <form action={action} className="flex flex-col gap-3">
          <input type="hidden" name="token_hash" value={link.tokenHash} />
          <input type="hidden" name="next" value={effectiveNext} />
          <Button type="submit" disabled={pending}>
            {pending ? "Confirming…" : "Confirm email"}
          </Button>
        </form>

        <p className="text-center text-sm text-muted-foreground">
          <Link href={loginHref} className="font-medium text-foreground underline underline-offset-4">
            Back to sign in
          </Link>
        </p>
      </div>
    </AccessCard>
  );
}
