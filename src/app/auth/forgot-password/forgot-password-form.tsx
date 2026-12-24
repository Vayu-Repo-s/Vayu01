"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { AccessCard } from "@/components/access";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { signOutDestination } from "@/lib/destinations";
import { requestPasswordReset, type EmailRequestState } from "../actions";

export function ForgotPasswordForm({ next }: { next: string }) {
  const [attempt, setAttempt] = useState(0);
  const loginHref = signOutDestination(next);

  return (
    <AccessCard
      title="Reset your password"
      description="Enter your email address and we’ll send a one-time reset link."
    >
      <RequestForm
        key={attempt}
        next={next}
        loginHref={loginHref}
        onTryAnother={() => setAttempt((n) => n + 1)}
      />
    </AccessCard>
  );
}

function RequestForm({
  next,
  loginHref,
  onTryAnother,
}: {
  next: string;
  loginHref: string;
  onTryAnother: () => void;
}) {
  const [state, action, pending] = useActionState<EmailRequestState, FormData>(
    requestPasswordReset,
    { kind: "idle" },
  );

  if (state.kind === "sent") {
    return (
      <div className="flex flex-col gap-4">
        <p role="status" className="break-words text-sm">
          If an account exists for {state.email}, we’ve sent a password reset link. Check your inbox and
          spam folder.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Link
            href={loginHref}
            className="inline-flex h-8 items-center justify-center rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/85"
          >
            Back to sign in
          </Link>
          <Button type="button" variant="outline" size="sm" onClick={onTryAnother}>
            Use a different email
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form action={action}>
      <input type="hidden" name="next" value={next} />
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="forgot-email">Email</FieldLabel>
          <Input
            id="forgot-email"
            name="email"
            type="email"
            required
            autoComplete="email"
            placeholder="you@company.com"
          />
        </Field>
        {state.kind === "error" && (
          <p role="alert" className="text-sm text-destructive">
            {state.message}
          </p>
        )}
        <Button type="submit" disabled={pending}>
          {pending ? "Sending…" : "Send reset link"}
        </Button>
        <p className="text-center text-sm text-muted-foreground">
          Remember your password?{" "}
          <Link href={loginHref} className="font-medium text-foreground underline underline-offset-4">
            Back to sign in
          </Link>
        </p>
      </FieldGroup>
    </form>
  );
}
