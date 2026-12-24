"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { resendConfirmation, type EmailRequestState } from "./actions";

/**
 * Standalone form (never nested inside another form) for requesting a new
 * email confirmation link. Preserves `next` and never leaks account existence.
 */
export function ResendConfirmationForm({
  next,
  defaultEmail = "",
  lockedEmail,
  compact = false,
  idPrefix = "resend",
}: {
  next: string;
  defaultEmail?: string;
  /** When set, resends directly to this address with a single button click. */
  lockedEmail?: string;
  compact?: boolean;
  idPrefix?: string;
}) {
  const [state, action, pending] = useActionState<EmailRequestState, FormData>(
    resendConfirmation,
    { kind: "idle" },
  );

  return (
    <form action={action} className={compact ? "mt-3" : "mt-4"}>
      <input type="hidden" name="next" value={next} />
      {lockedEmail ? (
        <div className="flex flex-col gap-2">
          <input type="hidden" name="email" value={lockedEmail} />
          <Button type="submit" variant="outline" size="sm" disabled={pending}>
            {pending ? "Sending…" : "Resend confirmation email"}
          </Button>
          {state.kind === "sent" && (
            <p role="status" className="break-words text-sm text-muted-foreground">
              If an account exists for {state.email}, we’ve sent a new confirmation link.
            </p>
          )}
          {state.kind === "error" && (
            <p role="alert" className="text-sm text-destructive">
              {state.message}
            </p>
          )}
        </div>
      ) : (
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={`${idPrefix}-email`}>Email</FieldLabel>
            <Input
              id={`${idPrefix}-email`}
              name="email"
              type="email"
              required
              autoComplete="email"
              placeholder="you@company.com"
              defaultValue={defaultEmail}
            />
          </Field>
          {state.kind === "sent" && (
            <p role="status" className="break-words text-sm text-muted-foreground">
              If an account exists for {state.email}, we’ve sent a new confirmation link.
            </p>
          )}
          {state.kind === "error" && (
            <p role="alert" className="text-sm text-destructive">
              {state.message}
            </p>
          )}
          <Button type="submit" variant="outline" disabled={pending}>
            {pending ? "Sending…" : "Resend confirmation email"}
          </Button>
        </FieldGroup>
      )}
    </form>
  );
}
