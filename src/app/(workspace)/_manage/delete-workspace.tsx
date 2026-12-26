"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { WorkspaceSummary } from "@/lib/workspaces/selection";
import { DeleteForm } from "../../account/deletion";
import type { Status } from "../../account/model";
import { ModalDialog } from "./section-tabs";
import { useResource, useAction } from "./shared";

type Props = { workspace: WorkspaceSummary; memberships: WorkspaceSummary[] };

export function WorkspaceDanger(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <section className="flex min-w-0 flex-wrap items-center justify-between gap-4 rounded-xl border border-destructive/35 bg-card p-5">
      <div className="min-w-0 flex-1 basis-64">
        <h2 className="font-semibold text-destructive">Danger zone</h2>
        <p className="mt-1 text-sm text-muted-foreground">Permanently delete this workspace for everyone.</p>
      </div>
      <Button variant="destructive" onClick={() => setOpen(true)}>Delete workspace</Button>
      {open && <WorkspaceDialog {...props} close={() => setOpen(false)} />}
    </section>
  );
}

function WorkspaceDialog({ workspace, memberships, close }: Props & { close: () => void }) {
  const { data, notice } = useResource<Status>("/api/account/deletion-status");
  const action = useAction();
  return (
    <ModalDialog open onOpenChange={(open) => { if (!open && !action.busy) close(); }}
      preventDismiss={action.busy} disableCloseButton={action.busy}
      title={`Delete ${workspace.name}?`}
      description="This immediately removes all ads, history, briefs, links and uploaded images for everyone. Meta and Zernio will be disconnected. Any active subscription will be transferred or cancelled. This cannot be undone.">
      {notice}
      {data && <DeleteForm action={action} status={data} target={{ kind: "workspace", workspace, memberships }} />}
    </ModalDialog>
  );
}
