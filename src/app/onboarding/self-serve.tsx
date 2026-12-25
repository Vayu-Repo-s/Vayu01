"use client";

import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { beginRequest, type ActiveRequest } from "@/lib/request-lifecycle";

export type CreateWorkspaceResult =
  | { kind: "ok"; workspaceId: number }
  | { kind: "error"; message: string };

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
        message: "Your free trial or plan has ended. Subscribe from your existing workspace to add another.",
      };
    }
    if (response.status === 403 && error?.reason === "email_unconfirmed") {
      return { kind: "error", message: "Confirm your email address, then try again." };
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

export function SelfServeForm({ className, onBillingRequired, inputRef }: {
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
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <Button disabled={pending} type="submit">{pending ? "Creating…" : "Create workspace"}</Button>
      </FieldGroup>
    </form>
  );
}
