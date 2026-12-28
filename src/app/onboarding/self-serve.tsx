"use client";

import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { beginRequest, type ActiveRequest } from "@/lib/request-lifecycle";
import { promoUnavailableCopy } from "@/app/claim/[code]/model";

export const workspaceLimit = "Free includes one workspace. Upgrade to Vayu Cloud for unlimited workspaces.";

export type CreateWorkspaceResult =
  | { kind: "ok"; workspaceId: number }
  | { kind: "error"; message: string; promoCleared?: boolean };

export async function createWorkspace(
  name: string,
  signal: AbortSignal,
  onBillingRequired?: () => void,
): Promise<CreateWorkspaceResult> {
  if (!name || name.length > 120) {
    return { kind: "error", message: "Enter a workspace name of 1 to 120 characters." };
  }
  try {
    const response = await fetch("/api/workspaces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
      signal,
    });
    if (response.status === 201) {
      const payload = (await response.json().catch(() => null)) as { workspace_id?: unknown } | null;
      const workspaceId = payload?.workspace_id;
      if (typeof workspaceId === "number" && Number.isInteger(workspaceId) && workspaceId > 0) {
        return { kind: "ok", workspaceId };
      }
      return { kind: "error", message: "Could not read the created workspace. Please refresh and try again." };
    }
    const { error } = await response.json().catch(() => ({}));
    if (response.status === 402 && error?.code === "billing_required") {
      onBillingRequired?.();
      return {
        kind: "error",
        message: workspaceLimit,
      };
    }
    if (response.status === 403 && error?.reason === "email_unconfirmed") {
      return { kind: "error", message: "Confirm your email address, then try again." };
    }
    if (response.status === 409 && error?.reason === "promo_unavailable") {
      const promoReason =
        error?.promo_reason === "expired" ||
        error?.promo_reason === "exhausted" ||
        error?.promo_reason === "revoked" ||
        error?.promo_reason === "invalid"
          ? error.promo_reason
          : "invalid";
      return {
        kind: "error",
        message: `${promoUnavailableCopy(promoReason)} Your workspace wasn't created. Click Create workspace again to continue on Free with CSV.`,
        promoCleared: true,
      };
    }
    if (response.status === 409 && error?.reason === "promo_already_claimed") {
      return {
        kind: "error",
        message:
          "Your account has already used an invite offer, so this invite couldn't be applied. Your workspace wasn't created — click Create workspace again to continue without it.",
        promoCleared: true,
      };
    }
    if (response.status === 429 && error?.reason === "promo_throttled") {
      return {
        kind: "error",
        message: "Too many invite attempts. Please wait a few minutes and try again.",
      };
    }
    return { kind: "error", message: "Could not create your workspace. Please try again." };
  } catch {
    return { kind: "error", message: "Could not reach the server. Check your connection and try again." };
  }
}

export async function submitWorkspace(
  name: string,
  signal: AbortSignal,
  onBillingRequired?: () => void,
) {
  const result = await createWorkspace(name, signal, onBillingRequired);
  return result.kind === "ok" ? null : result.message;
}

export function SelfServeForm({ owner = true, onUpgrade, className, onBillingRequired, inputRef }: {
  owner?: boolean;
  onUpgrade?: () => void;
  className?: string;
  onBillingRequired?: () => void;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<ActiveRequest | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
    const active = beginRequest();
    request.current = active;
    setError(null);
    setPending(true);
    const error = await submitWorkspace(name, active.signal, onBillingRequired);
    active.finish();
    if (active.signal.aborted) return;
    if (error === null) {
      // Reload with the workspace selection cookie set by the creation response.
      window.location.replace("/");
      return;
    }
    request.current = null;
    setError(error);
    setPending(false);
  }

  return (
    <form onSubmit={submit} className={className}>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="workspace-name">Workspace name</FieldLabel>
          <Input ref={inputRef} id="workspace-name" name="name" required maxLength={120} autoComplete="organization" />
        </Field>
        {error && <p role="alert" className="text-sm text-destructive">
          {error === workspaceLimit && !owner ? "Open a workspace you own and go to Settings → Billing to upgrade to Vayu Cloud." : error}
        </p>}
        {error === workspaceLimit && owner && (
          <a className="text-sm font-medium underline" href="/settings#billing" onClick={onUpgrade}>
            Upgrade to Vayu Cloud
          </a>
        )}
        <Button disabled={pending} type="submit">{pending ? "Creating…" : "Create workspace"}</Button>
      </FieldGroup>
    </form>
  );
}
