"use client";
import { Users } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { inviteLogin } from "@/lib/destinations";

import { AccessCard, AccessStatus, SignOut } from "@/components/access";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  hasInviteFragment,
  parseInvite,
  rememberInvite,
  resumeInvite,
  workspaceCookie,
} from "./invite-session";

function subscribeToHistory(notify: () => void) {
  window.addEventListener("hashchange", notify);
  window.addEventListener("popstate", notify);
  window.addEventListener("pageshow", notify);
  return () => {
    window.removeEventListener("hashchange", notify);
    window.removeEventListener("popstate", notify);
    window.removeEventListener("pageshow", notify);
  };
}

export function Invitation({ email }: { email: string | null }) {
  const current = useSyncExternalStore(
    subscribeToHistory,
    resumeInvite,
    () => undefined,
  );
  const [pasted, setToken] = useState<string | null>(null);
  const token = pasted ?? current;
  const [invalid, setInvalid] = useState(
    () =>
      typeof window !== "undefined" &&
      hasInviteFragment(window.location.hash) &&
      parseInvite(window.location.href) === null,
  );
  useEffect(() => {
    if (current !== undefined && hasInviteFragment(window.location.hash)) {
      rememberInvite(current);
      window.history.replaceState(null, "", "/invite");
    }
  }, [current]);
  if (token === undefined) return <AccessStatus>Checking invite…</AccessStatus>;
  if (!token)
    return (
      <AccessCard
        eyebrow={
          <span className="inline-flex size-11 items-center justify-center rounded-2xl border border-[#d6c5b3] bg-[#fffaf4] text-[#66625e]">
            <Users className="size-5" aria-hidden="true" />
          </span>
        }
        title="Open your invitation"
        description="If you switched tabs or devices, paste the original invitation here."
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            const value = parseInvite(
              String(new FormData(event.currentTarget).get("invite")),
            );
            if (!value) {
              setInvalid(true);
              return;
            }
            rememberInvite(value);
            setToken(value);
          }}
        >
          <Field data-invalid={invalid}>
            <FieldLabel htmlFor="invite">Paste invite link or token</FieldLabel>
            <Input
              id="invite"
              name="invite"
              type="password"
              autoComplete="off"
              required
              aria-invalid={invalid}
            />
          </Field>
          {invalid && (
            <p role="alert">
              Check the link or ask your admin for a new invitation.
            </p>
          )}
          <Button type="submit">Continue</Button>
        </form>
      </AccessCard>
    );
  return (
    <AccessCard
      eyebrow={
        <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/20 bg-primary/10 px-3 py-1 text-[11px] font-semibold tracking-[0.06em] text-primary uppercase">
          <Users className="size-3.5" aria-hidden="true" />
          Team invitation
        </span>
      }
      title={email === null ? "You’re invited" : "Join your team"}
      description={
        email === null
          ? "Sign in or create an account with the email address your team invited."
          : "Accept this invitation with the account below."
      }
    >
      {email === null ? (
        <Button asChild className="w-full">
          <a href={inviteLogin}>Sign in or sign up</a>
        </Button>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-3 rounded-xl border border-[#d6c5b3] bg-[#fffaf4] px-4 py-3">
            <div className="min-w-0">
              <p className="text-[11px] font-medium text-[#66625e]">Signed in as</p>
              <p className="truncate text-sm font-medium text-foreground">{email}</p>
            </div>
            <SignOut next="/invite" />
          </div>
          <AcceptInvite token={token} />
        </div>
      )}
      <Button
        className="mt-3 w-full"
        variant="ghost"
        onClick={() => {
          rememberInvite(null);
          window.location.replace("/");
        }}
      >
        Dismiss invitation
      </Button>
    </AccessCard>
  );
}

function AcceptInvite({ token }: { token: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function accept() {
    setPending(true);
    setError("");
    try {
      const res = await fetch("/api/invites/accept", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (res.status === 401) return window.location.replace(inviteLogin);
      if (res.status === 404)
        return setError(
          "This invite may have expired, been used, or belong to another email. Check your account or ask for a new link.",
        );
      if (res.status === 409)
        return setError(
          "Your editor profile could not be linked. Ask a workspace admin to check the profile and invitation.",
        );
      if (res.ok) {
        const { workspace_id, role } = await res.json();
        if (
          Number.isSafeInteger(workspace_id) &&
          ["owner", "admin", "editor"].includes(role)
        ) {
          // A preference only. The server rechecks membership before using it.
          rememberInvite(null);
          document.cookie = workspaceCookie(
            workspace_id,
            window.location.protocol,
          );
          window.location.replace(role === "editor" ? "/my-performance" : "/");
          return;
        }
      }
      setError("Could not accept the invitation. Please try again.");
    } catch {
      setError("Could not reach the server. Check your connection and try again.");
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="flex flex-col gap-3">
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <Button onClick={accept} disabled={pending}>
        {pending ? "Joining…" : "Accept workspace invite"}
      </Button>
    </div>
  );
}
