"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { SignOut } from "@/components/access";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { WorkspaceSummary } from "@/lib/workspaces/selection";
import type { DeletionBlockers } from "@/lib/account/deletion";
import { workspaceRoleLabel } from "@/lib/workspaces/navigation";
import { ModalDialog } from "../(workspace)/_manage/section-tabs";
import { api, useAction, useResource } from "../(workspace)/_manage/shared";
import { subscribeWorkspaceChange } from "../(workspace)/workspace-guard.model";
import { workspaceCache } from "../(workspace)/_cache/swr-cache";
import { DeleteForm, exitWorkspace, type ExitResult } from "./deletion";
import type { Status } from "./model";

export function Blockers({ blockers }: { blockers: DeletionBlockers }) {
  return (
    <div className="grid gap-3 text-sm">
      {blockers.sole_owner_workspaces.map((w) => (
        <div key={w.id} className="rounded-lg bg-muted/50 p-4">
          <strong className="wrap-anywhere">{w.name}</strong>
          <p className="mt-1">You’re the only Primary Admin. In this workspace, promote another Admin in Team or delete the workspace in Settings.</p>
        </div>
      ))}
      {blockers.active_billing_workspaces.map((w) => (
        <div key={w.id} className="rounded-lg bg-muted/50 p-4">
          <strong className="wrap-anywhere">{w.name}</strong>
          <p className="mt-1">Cancel your subscription in Settings → Billing to prevent another charge. Benefits stay active until the current period ends. Then return here to delete your account.</p>
        </div>
      ))}
    </div>
  );
}

export function AccountView({ workspaces }: { workspaces: WorkspaceSummary[] | null }) {
  const { data, notice } = useResource<Status>("/api/account/deletion-status");
  const [fresh, setFresh] = useState<DeletionBlockers | null>(null);
  const [leaving, setLeaving] = useState<WorkspaceSummary | null>(null);
  const leave = useAction();
  const deletion = useAction();
  const blockers = fresh ?? data?.blockers;
  const unsubscribe = useRef<() => void>(() => {});
  useEffect(() => {
    unsubscribe.current = subscribeWorkspaceChange((event) => {
      workspaceCache.clearAll();
      window.location.replace(event.kind === "signed_out" ? "/login" : "/account");
    });
    return unsubscribe.current;
  }, []);

  return (
    <main className="mx-auto flex w-full max-w-2xl flex-col gap-7 px-5 py-8 sm:py-14">
      <div className="flex items-center justify-between gap-3 text-sm">
        <Link className="hover:underline" href={workspaces?.length ? "/" : "/onboarding"}>
          {workspaces?.length ? "← Back to workspace" : "← Onboarding"}
        </Link>
        <SignOut />
      </div>
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Account</h1>
        <p className="mt-1 text-sm text-muted-foreground wrap-anywhere">{data?.email}</p>
      </header>
      {notice}
      <section className="grid min-w-0 gap-3">
        <h2 className="font-semibold">Your workspaces</h2>
        {!workspaces && <p role="alert">Couldn’t load your workspaces. <a href="/account" className="underline">Try again</a></p>}
        {workspaces?.length === 0 && <p className="text-sm text-muted-foreground">You haven’t joined a workspace yet.</p>}
        {!!workspaces?.length && (
          <ul className="divide-y rounded-xl border bg-card">
            {workspaces.map((w) => {
              const sole = blockers?.sole_owner_workspaces.some((item) => item.id === w.id);
              return (
                <li key={w.id} className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
                  <div className="min-w-0 flex-1 basis-40">
                    <p className="mb-1 font-medium wrap-anywhere">{w.name}</p>
                    <Badge variant="outline">{workspaceRoleLabel(w.role, { distinguishPrimary: true })}</Badge>
                    {sole && <p className="mt-2 text-muted-foreground">To leave, first make another Admin a Primary Admin in Team.</p>}
                  </div>
                  {!sole && <Button size="sm" variant="outline" disabled={!data || deletion.busy} onClick={() => {
                    leave.clear();
                    setLeaving(w);
                  }}>Leave</Button>}
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <section className="grid min-w-0 gap-4 rounded-xl border border-destructive/35 bg-card p-5">
        <h2 className="font-semibold text-destructive">Danger zone</h2>
        <div className="space-y-1 text-sm">
          <h3 className="font-medium">Delete my account</h3>
          <p className="text-muted-foreground">Your login and profile picture will be deleted immediately. Your past work stays in each workspace, unlinked from your account. This cannot be undone.</p>
        </div>
        {data && (data.can_delete && !fresh
          ? <DeleteForm status={data} action={deletion} target={{ kind: "account", onBlocked: setFresh, beforeExit: () => unsubscribe.current() }} />
          : <Blockers blockers={fresh ?? data.blockers} />)}
      </section>
      <ModalDialog open={!!leaving} onOpenChange={(open) => { if (!open && !leave.busy) setLeaving(null); }}
        title={`Leave ${leaving?.name}?`} preventDismiss={leave.busy} disableCloseButton={leave.busy}
        description="You’ll lose access immediately. Your work stays in the workspace. You’ll need an invitation to rejoin.">
        {leave.notice}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="outline" disabled={leave.busy} onClick={() => setLeaving(null)}>Cancel</Button>
          <Button variant="destructive" disabled={leave.busy} onClick={() => {
            if (!leaving || !workspaces) return;
            void leave.run(async () => {
              const result = await api<ExitResult>("/api/workspaces/" + leaving.id + "/leave", "POST");
              unsubscribe.current();
              exitWorkspace(result, leaving, workspaces);
            }, "Leaving…");
          }}>Leave workspace</Button>
        </div>
      </ModalDialog>
    </main>
  );
}
