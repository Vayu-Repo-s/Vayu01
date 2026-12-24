"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { beginRequest, type ActiveRequest } from "@/lib/request-lifecycle";
import { SignOut } from "@/components/access";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { joinLogin } from "@/lib/destinations";
import { cn } from "@/lib/utils";
import { workspaceCookie } from "../invite/invite-session";
import {
  formatJoinCodeOnBlur,
  formatRetryAfter,
  parseJoinApiResponse,
  validateJoinInput,
  type JoinLevel,
  type JoinOutcomeState,
} from "./model";

export function JoinForm({ email }: { email: string }) {
  const [code, setCode] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [level, setLevel] = useState<JoinLevel>("editor");
  const [fieldError, setFieldError] = useState<{
    field: "code" | "display_name" | "level";
    message: string;
  } | null>(null);
  const [outcome, setOutcome] = useState<JoinOutcomeState>({ kind: "idle" });
  const [retryRemaining, setRetryRemaining] = useState(0);
  const requestRef = useRef<ActiveRequest | null>(null);

  useEffect(() => {
    // Never leave an accidentally pasted admin code in the URL bar.
    if (window.location.search || window.location.hash) {
      window.history.replaceState(null, "", "/join");
    }
    return () => {
      requestRef.current?.abort();
      requestRef.current = null;
      setCode("");
    };
  }, []);

  useEffect(() => {
    if (retryRemaining <= 0) return;
    const timer = window.setInterval(() => {
      setRetryRemaining((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryRemaining]);

  const busy = outcome.kind === "submitting";
  const throttled = retryRemaining > 0;

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || throttled) return;

    const validated = validateJoinInput({ code, displayName, level });
    if (!validated.ok) {
      setFieldError({ field: validated.field, message: validated.message });
      setOutcome({ kind: "idle" });
      return;
    }

    setFieldError(null);
    setOutcome({ kind: "submitting" });

    requestRef.current?.abort();
    const request = beginRequest();
    requestRef.current = request;

    try {
      const response = await fetch("/api/join", {
        method: "POST",
        cache: "no-store",
        signal: request.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validated.value),
      });
      if (request.signal.aborted) return;

      const body: unknown = await response.json().catch(() => null);
      request.finish();
      const result = parseJoinApiResponse(
        response.status,
        body,
        response.headers.get("Retry-After"),
      );

      if (result.kind === "unauthorized") {
        setCode("");
        window.location.replace(joinLogin);
        return;
      }

      if (result.kind === "joined") {
        setCode("");
        document.cookie = workspaceCookie(result.workspaceId, window.location.protocol);
        window.location.replace("/my-performance");
        return;
      }

      if (result.kind === "throttled") {
        setRetryRemaining(result.retryAfterSeconds);
      }

      setOutcome(result);
    } catch {
      if (request.signal.aborted) return;
      setOutcome({
        kind: "error",
        message: "Could not reach the server. Check your connection and try again.",
      });
    } finally {
      request.finish();
      if (requestRef.current === request) requestRef.current = null;
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
        <span className="truncate" title={email}>
          {email}
        </span>
        <SignOut next="/join" />
      </div>

      <form method="post" onSubmit={handleSubmit} noValidate>
        <FieldGroup>
          <Field data-invalid={fieldError?.field === "code" || outcome.kind === "invalid_code"}>
            <FieldLabel htmlFor="code">Admin code</FieldLabel>
            <Input
              id="code"
              name="code"
              type="text"
              required
              maxLength={64}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="XXXX-XXXX-XXXX"
              value={code}
              disabled={busy}
              aria-invalid={fieldError?.field === "code" || outcome.kind === "invalid_code"}
              className="font-mono tracking-wider uppercase"
              onChange={(event) => {
                setCode(event.target.value);
                if (fieldError?.field === "code") setFieldError(null);
              }}
              onBlur={() => {
                setCode((prev) => formatJoinCodeOnBlur(prev));
              }}
            />
            <FieldDescription>
              Spaces, hyphens, and letter case don’t matter.
            </FieldDescription>
            {fieldError?.field === "code" && (
              <p role="alert" className="text-sm text-destructive">
                {fieldError.message}
              </p>
            )}
          </Field>

          <Field data-invalid={fieldError?.field === "display_name"}>
            <FieldLabel htmlFor="display_name">Display name</FieldLabel>
            <Input
              id="display_name"
              name="display_name"
              type="text"
              required
              maxLength={120}
              autoComplete="name"
              placeholder="e.g. Aarav Shah"
              value={displayName}
              disabled={busy}
              aria-invalid={fieldError?.field === "display_name"}
              onChange={(event) => {
                setDisplayName(event.target.value);
                if (fieldError?.field === "display_name") setFieldError(null);
              }}
            />
            {fieldError?.field === "display_name" && (
              <p role="alert" className="text-sm text-destructive">
                {fieldError.message}
              </p>
            )}
          </Field>

          <fieldset disabled={busy} className="min-w-0">
            <legend className="mb-2.5 block text-sm font-medium leading-none">Role</legend>
            <div className="grid grid-cols-2 gap-2.5">
              {(
                [
                  { value: "editor", title: "Editor", detail: "Video editor" },
                  { value: "intern", title: "Intern", detail: "Editing intern" },
                ] as const
              ).map((option) => {
                const selected = level === option.value;
                return (
                  <label
                    key={option.value}
                    className={cn(
                      "flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 text-sm transition-colors",
                      selected
                        ? "border-primary bg-primary/5 text-foreground"
                        : "border-input hover:bg-accent/50",
                    )}
                  >
                    <input
                      type="radio"
                      name="level"
                      value={option.value}
                      checked={selected}
                      onChange={() => {
                        setLevel(option.value);
                        if (fieldError?.field === "level") setFieldError(null);
                      }}
                      className="mt-0.5 accent-primary"
                    />
                    <span className="flex flex-col">
                      <span className="font-medium leading-tight">{option.title}</span>
                      <span className="text-xs text-muted-foreground">{option.detail}</span>
                    </span>
                  </label>
                );
              })}
            </div>
            {fieldError?.field === "level" && (
              <p role="alert" className="mt-2 text-sm text-destructive">
                {fieldError.message}
              </p>
            )}
          </fieldset>

          {outcome.kind === "invalid_code" && (
            <p role="alert" className="text-sm text-destructive">
              {outcome.message}
            </p>
          )}

          {outcome.kind === "already_member" && (
            <div
              role="alert"
              className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-3 text-sm"
            >
              <p>{outcome.message}</p>
              <Button asChild variant="outline" size="sm" className="w-fit">
                <Link href="/">Open workspace</Link>
              </Button>
            </div>
          )}

          {outcome.kind === "editor_profile_exists" && (
            <p role="alert" className="text-sm text-destructive">
              {outcome.message}
            </p>
          )}

          {outcome.kind === "throttled" && (
            <p role="alert" className="text-sm text-destructive">
              {throttled
                ? `Too many wrong codes. Wait ${formatRetryAfter(retryRemaining)} and try again.`
                : "You can try entering an admin code again."}
            </p>
          )}

          {outcome.kind === "error" && (
            <p role="alert" className="text-sm text-destructive">
              {outcome.message}
            </p>
          )}

          <Button type="submit" disabled={busy || throttled} className="w-full">
            {busy
              ? "Joining…"
              : throttled
                ? `Try again in ${formatRetryAfter(retryRemaining)}`
                : "Join workspace"}
          </Button>
        </FieldGroup>
      </form>

      <p className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-center text-xs text-muted-foreground">
        <span>Have a personal invitation link instead?</span>
        <Link
          href="/invite"
          className="whitespace-nowrap font-medium text-foreground underline underline-offset-4"
        >
          Open invitation
        </Link>
      </p>
    </div>
  );
}
