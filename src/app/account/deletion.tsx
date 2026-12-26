"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import type { WorkspaceSummary } from "@/lib/workspaces/selection";
import type { DeletionBlockers } from "@/lib/account/deletion";
import { api, ApiError, useAction } from "../(workspace)/_manage/shared";
import { workspaceCache } from "../(workspace)/_cache/swr-cache";
import { broadcastWorkspaceChange, workspaceVerificationGate } from "../(workspace)/workspace-guard.model";
import { confirmed, exitDestination, proofFor, type Status } from "./model";

export type ExitResult = {
  next_workspace_id: number | null;
  billing_outcome?: "none" | "transferred" | "cancel_scheduled" | "cancel_pending";
};

export function exitWorkspace(result: ExitResult, removed: WorkspaceSummary, memberships: WorkspaceSummary[]) {
  const destination = exitDestination(result.next_workspace_id);
  workspaceCache.clearAll();
  workspaceVerificationGate.markBlocked();
  if (result.next_workspace_id === null) {
    broadcastWorkspaceChange({ kind: "workspace_removed", workspaceId: removed.id });
  } else {
    const target = memberships.find((w) => w.id === result.next_workspace_id) ?? removed;
    broadcastWorkspaceChange({ kind: "workspace_switched", workspaceId: target.id, role: target.role, destination });
  }
  if (result.billing_outcome === "cancel_pending") {
    window.alert("Workspace deleted. Subscription cancellation is still pending. Contact support if you don’t receive confirmation.");
  }
  window.location.replace(destination);
}

type Target =
  | { kind: "account"; beforeExit: () => void; onBlocked: (blockers: DeletionBlockers) => void }
  | { kind: "workspace"; workspace: WorkspaceSummary; memberships: WorkspaceSummary[] };

export function DeleteForm({ status, target, action }: {
  status: Status;
  target: Target;
  action: ReturnType<typeof useAction>;
}) {
  const [value, setValue] = useState("");
  const [expired, setExpired] = useState(false);
  const proof = proofFor({ ...status, recent_auth_ok: status.recent_auth_ok && !expired });
  const expected = target.kind === "account" ? status.email : target.workspace.name;
  const matches = confirmed(target.kind, value, expected);
  const account = target.kind === "account";
  if (proof === "signin") {
    return (
      <div className="space-y-3 text-sm">
        <p>Sign in with Google again, then return here to confirm deletion.</p>
        <Button asChild><a href={account ? "/login?next=/account" : "/login?next=/settings"}>Sign in again to verify</a></Button>
      </div>
    );
  }

  return (
    <form method="post" className="flex min-w-0 flex-col gap-4 text-sm" onSubmit={(event) => {
      event.preventDefault();
      if (!matches || action.busy) return;
      const fields = new FormData(event.currentTarget);
      const credentials = proof === "password" ? { password: fields.get("password") } : {};
      void action.run(async () => {
        try {
          if (target.kind === "workspace") {
            const result = await api<ExitResult>("/api/workspaces/" + target.workspace.id, "DELETE",
              { confirm_name: value, ...credentials });
            exitWorkspace(result, target.workspace, target.memberships);
          } else {
            await api("/api/account", "DELETE", { confirm_email: value.trim(), ...credentials });
            target.beforeExit();
            workspaceCache.clearAll();
            workspaceVerificationGate.markBlocked();
            broadcastWorkspaceChange({ kind: "signed_out" });
            window.location.replace("/login?deleted=account");
          }
        } catch (error) {
          if (error instanceof ApiError) {
            if (error.reason === "reauth_required") setExpired(true);
            if (target.kind === "account" && error.status === 422 && error.blockers) {
              target.onBlocked(error.blockers);
              return;
            }
          }
          throw error;
        }
      }, "Deleting…");
    }}>
      <label className="grid min-w-0 gap-2">
        <span className="wrap-anywhere">Type <strong className="whitespace-pre-wrap">{expected}</strong> to confirm.</span>
        <Input required autoComplete="off" autoCapitalize="none" spellCheck={false}
          aria-label={account ? "Confirm email" : "Confirm workspace name"}
          value={value} disabled={action.busy} onChange={(e) => setValue(e.target.value)} />
        {value && !matches && <span className="text-destructive">The {account ? "email" : "workspace name"} doesn’t match.</span>}
      </label>
      {proof === "password" && (
        <div className="grid gap-2">
          <label htmlFor="deletion-password">Current password</label>
          <PasswordInput id="deletion-password" name="password" autoComplete="current-password" required disabled={action.busy} />
        </div>
      )}
      {action.notice}
      <Button type="submit" variant="destructive" className="self-start" disabled={!matches || action.busy}>
        {account ? "Delete my account" : "Delete workspace"}
      </Button>
    </form>
  );
}
