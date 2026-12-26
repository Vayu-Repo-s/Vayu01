"use client";

import { canPromote } from "../../account/model";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Plus, Search, UserPlus } from "lucide-react";
import { beginRequest, type ActiveRequest } from "@/lib/request-lifecycle";
import { editorLevelLabel, workspaceRoleLabel } from "@/lib/workspaces/navigation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { AvatarPicker, Portrait, type AvatarHandle } from "./avatar-picker";
import { JoinCodePanel } from "./join-code";
import { useFocusReturn } from "./confirm-focus";
import { NativeSelect } from "./native-select";
import { InitialsAvatar, ModalDialog, SectionTabs, type SectionTabItem } from "./section-tabs";
import {
  catalogBody,
  inviteBody,
  inviteStatus,
  inviteUrl,
  type Editor,
  type Invite,
  type Product,
} from "./model";
import { ApiError, api, Control, selectClass, useAction, useResource } from "./shared";

type RecordItem = Editor | Product;

export function canInviteEditor(item: Pick<Editor, "is_active" | "user_id">): boolean {
  return item.is_active && !item.user_id;
}

export function buildEditorInvitePayload(email: string, editorId: number) {
  const data = new FormData();
  data.set("email", email);
  data.set("role", "editor");
  data.set("editor_id", String(editorId));
  return inviteBody(data, false);
}

export function formatEditorInviteError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409 && error.message.endsWith("Revoke it first.")) {
      return error.message.slice(0, -1) + " under Team → Members & invites.";
    }
    return error.message;
  }
  return "Could not complete the request. Check your connection and try again.";
}

type InviteDeps = {
  request?: typeof api;
  buildUrl?: typeof inviteUrl;
};

export async function createEditorInvite({
  base,
  email,
  editorId,
  origin,
  signal,
  request = api,
  buildUrl = inviteUrl,
}: InviteDeps & {
  base: string;
  email: string;
  editorId: number;
  origin: string;
  signal?: AbortSignal;
}): Promise<string> {
  const result = await request<{ invite_path: string }>(
    base + "/invites",
    "POST",
    buildEditorInvitePayload(email, editorId),
    signal,
  );
  return buildUrl(origin, result.invite_path);
}

export type CreateEditorOutcome =
  | { kind: "created"; editor: Editor }
  | { kind: "invited"; editor: Editor; inviteUrl: string }
  | { kind: "invite_failed"; editor: Editor; error: string };

export async function createEditorWithOptionalInvite({
  base,
  payload,
  email,
  origin,
  signal,
  request = api,
  buildUrl = inviteUrl,
}: InviteDeps & {
  base: string;
  payload: Record<string, unknown>;
  email: string;
  origin: string;
  signal?: AbortSignal;
}): Promise<CreateEditorOutcome> {
  const created = await request<{ editor: Editor }>(base + "/editors", "POST", payload, signal);
  const trimmedEmail = email.trim();
  if (!trimmedEmail) return { kind: "created", editor: created.editor };
  try {
    const url = await createEditorInvite({
      base,
      email: trimmedEmail,
      editorId: created.editor.id,
      origin,
      signal,
      request,
      buildUrl,
    });
    return { kind: "invited", editor: created.editor, inviteUrl: url };
  } catch (error) {
    return { kind: "invite_failed", editor: created.editor, error: formatEditorInviteError(error) };
  }
}

export function InviteLinkPanel({
  link,
  copied,
  onCopy,
  onDismiss,
  dismissLabel = "Dismiss",
  note = "Copy this link now. It is shown once and expires in 7 days. You won’t be able to retrieve it after dismissal.",
}: {
  link: string;
  copied: string;
  onCopy: () => void;
  onDismiss: () => void;
  dismissLabel?: string;
  note?: string;
}) {
  return (
    <div
      role="region"
      aria-label="One-time invitation link"
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <p className="text-sm font-medium">{note}</p>
      <Input
        aria-label="One-time invitation link"
        readOnly
        value={link}
        className="font-mono text-xs"
        onFocus={(e) => e.target.select()}
      />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={onCopy}>
          Copy invite link
        </Button>
        <Button size="sm" variant="outline" onClick={onDismiss}>
          {dismissLabel}
        </Button>
      </div>
      {copied && (
        <p role="status" className="text-xs text-muted-foreground">
          {copied}
        </p>
      )}
    </div>
  );
}

export function InviteEditorModal({
  editor,
  email,
  onEmailChange,
  link,
  copied,
  busy,
  notice,
  onSubmit,
  onCopy,
  onClose,
}: {
  editor: Editor | null;
  email: string;
  onEmailChange: (value: string) => void;
  link: string;
  copied: string;
  busy: boolean;
  notice: React.ReactNode;
  onSubmit: (email: string) => void;
  onCopy: () => void;
  onClose: () => void;
}) {
  return (
    <ModalDialog
      open={editor !== null}
      preventDismiss={Boolean(link)}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={
        link
          ? "Invite link ready"
          : editor
            ? "Invite " + editor.display_name
            : "Invite editor"
      }
      description={
        link
          ? editor
            ? `Share this private link with ${email.trim() || editor.display_name}.`
            : "Share this private link with the invited email address."
          : "Share the private link with their email address. Invitations expire after seven days."
      }
    >
      {link ? (
        <InviteLinkPanel
          link={link}
          copied={copied}
          onCopy={onCopy}
          onDismiss={onClose}
          dismissLabel="Done"
        />
      ) : (
        <form
          method="post"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit(email);
          }}
        >
          <fieldset disabled={busy} className="flex flex-col gap-4">
            <Control
              label="Email"
              name="email"
              type="email"
              required
              maxLength={320}
              autoComplete="off"
              placeholder="editor@company.com"
              value={email}
              onChange={(event) => onEmailChange(event.target.value)}
            />
            {notice}
            <div className="flex flex-col gap-2 pt-1 sm:flex-row-reverse">
              <Button type="submit" className="w-full sm:flex-1">
                Create invite
              </Button>
              <Button
                type="button"
                variant="outline"
                className="w-full sm:w-auto"
                onClick={onClose}
              >
                Cancel
              </Button>
            </div>
          </fieldset>
        </form>
      )}
    </ModalDialog>
  );
}

export function Catalog({ base, kind }: { base: string; kind: "products" | "editors" }) {
  const router = useRouter();
  const picker = useRef<AvatarHandle>(null);
  const mountedRef = useRef(true);
  const inviteRequest = useRef<ActiveRequest | null>(null);
  const [revision, resetPicker] = useState(0);
  const [archived, show] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, edit] = useState<RecordItem | null>(null);
  const [confirmArchiveId, setConfirmArchiveId] = useState<number | null>(null);
  const [notesLength, setNotesLength] = useState(0);
  const [inviteEmail, setInviteEmail] = useState("");
  const [createdEditor, setCreatedEditor] = useState<Editor | null>(null);
  const [createdInvite, setCreatedInvite] = useState<{
    displayName: string;
    email: string;
    url: string;
  } | null>(null);
  const [createdCopied, setCreatedCopied] = useState("");
  const [inviteTarget, setInviteTarget] = useState<Editor | null>(null);
  const [inviteTargetEmail, setInviteTargetEmail] = useState("");
  const [inviteTargetLink, setInviteTargetLink] = useState("");
  const [inviteTargetCopied, setInviteTargetCopied] = useState("");
  const editors = kind === "editors";
  const singular = editors ? "editor" : "product";
  const url = base + "/" + kind;
  const list = useResource<{ editors: Editor[]; products: Product[] }>(
    url + (archived ? "?include_inactive=true" : ""),
  );
  const action = useAction();
  const clearActionRef = useRef(action.clear);
  useEffect(() => {
    clearActionRef.current = action.clear;
  });
  const focusReturn = useFocusReturn();
  const items = list.data?.[kind] ?? [];
  const profile = editing && "display_name" in editing ? editing : null;
  const product = editing && "name" in editing ? editing : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inviteRequest.current?.abort();
      inviteRequest.current = null;
      setDialogOpen(false);
      edit(null);
      setNotesLength(0);
      resetPicker((n) => n + 1);
      setInviteEmail("");
      setCreatedEditor(null);
      setCreatedInvite(null);
      setCreatedCopied("");
      setInviteTarget(null);
      setInviteTargetEmail("");
      setInviteTargetLink("");
      setInviteTargetCopied("");
      clearActionRef.current();
    };
  }, []);

  async function copyLink(value: string, setMessage: (msg: string) => void) {
    try {
      await navigator.clipboard.writeText(value);
      setMessage("Copied. Paste the link into WhatsApp or email.");
    } catch {
      setMessage("Select the link above and copy it manually.");
    }
  }

  function resetCreateInviteState() {
    setInviteEmail("");
    setCreatedEditor(null);
    setCreatedInvite(null);
    setCreatedCopied("");
  }

  function openCreate() {
    if (action.busy) return;
    edit(null);
    setNotesLength(0);
    resetCreateInviteState();
    resetPicker((n) => n + 1);
    action.clear();
    setDialogOpen(true);
  }

  function openEdit(item: RecordItem) {
    if (action.busy) return;
    edit(item);
    setNotesLength("notes" in item && item.notes ? item.notes.length : 0);
    resetCreateInviteState();
    resetPicker((n) => n + 1);
    action.clear();
    setDialogOpen(true);
  }

  function closeDialog() {
    setDialogOpen(false);
    edit(null);
    resetCreateInviteState();
  }

  function openInviteModal(item: Editor) {
    if (action.busy) return;
    setInviteTarget(item);
    setInviteTargetEmail("");
    setInviteTargetLink("");
    setInviteTargetCopied("");
    action.clear();
  }

  function closeInviteModal() {
    setInviteTarget(null);
    setInviteTargetEmail("");
    setInviteTargetLink("");
    setInviteTargetCopied("");
    action.clear();
  }

  function submitExistingInvite(editor: Editor, email: string) {
    void action.run(async () => {
      if (!mountedRef.current) return;
      inviteRequest.current?.abort();
      const request = beginRequest();
      inviteRequest.current = request;
      try {
        const url = await createEditorInvite({
          base,
          email,
          editorId: editor.id,
          origin: window.location.origin,
          signal: request.signal,
        });
        request.finish();
        if (!mountedRef.current || request.signal.aborted) {
          closeInviteModal();
          return;
        }
        setInviteTargetCopied("");
        setInviteTargetLink(url);
      } catch (error) {
        if (!mountedRef.current || request.signal.aborted) {
          closeInviteModal();
          return;
        }
        throw new ApiError(formatEditorInviteError(error), error instanceof ApiError ? error.status : undefined);
      } finally {
        request.finish();
        if (inviteRequest.current === request) inviteRequest.current = null;
      }
    }, "Creating invite…");
  }

  function retryCreatedInvite(editor: Editor, email: string) {
    void action.run(async () => {
      if (!mountedRef.current) return;
      inviteRequest.current?.abort();
      const request = beginRequest();
      inviteRequest.current = request;
      try {
        const url = await createEditorInvite({
          base,
          email,
          editorId: editor.id,
          origin: window.location.origin,
          signal: request.signal,
        });
        request.finish();
        if (!mountedRef.current || request.signal.aborted) {
          closeDialog();
          clearActionRef.current();
          return;
        }
        setCreatedEditor(null);
        setCreatedCopied("");
        setCreatedInvite({ displayName: editor.display_name, email: email.trim(), url });
      } catch (error) {
        if (!mountedRef.current || request.signal.aborted) {
          closeDialog();
          clearActionRef.current();
          return;
        }
        throw new ApiError(formatEditorInviteError(error), error instanceof ApiError ? error.status : undefined);
      } finally {
        request.finish();
        if (inviteRequest.current === request) inviteRequest.current = null;
      }
    }, "Creating invite…");
  }

  function toggleArchive(item: RecordItem) {
    const name = "name" in item ? item.name : item.display_name;
    void action.run(async () => {
      await api(
        url + "/" + item.id,
        item.is_active ? "DELETE" : "PATCH",
        item.is_active ? undefined : { is_active: true },
      );
      setConfirmArchiveId(null);
      list.reload();
      if (editors) router.refresh();
      if (editing?.id === item.id) closeDialog();
      return name + (item.is_active ? " archived." : " restored.");
    });
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-4">
          <p className="text-sm text-muted-foreground">
            {editors
              ? "Manage video editor profiles, photos, and levels."
              : "Set product-level break-even and target ROAS overrides."}
          </p>
          <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground">
            <input
              type="checkbox"
              className="accent-primary"
              checked={archived}
              onChange={(e) => {
                setConfirmArchiveId(null);
                show(e.target.checked);
              }}
            />
            Show archived
          </label>
        </div>
        <Button size="sm" disabled={action.busy} onClick={openCreate}>
          <Plus aria-hidden size={15} />
          Add {singular}
        </Button>
      </div>

      {!dialogOpen && !inviteTarget && action.notice}
      {list.notice}

      {list.data && items.length === 0 && (
        <div className="rounded-2xl border border-dashed border-border bg-muted/15 py-12 text-center text-sm text-muted-foreground">
          {archived ? `No ${kind} yet.` : `No active ${kind} yet. Add your first ${singular} to get started.`}
        </div>
      )}

      {items.length > 0 && editors && (
        <div className="@container overflow-hidden rounded-xl border border-border bg-card">
          <div className="hidden grid-cols-[minmax(0,1fr)_80px_90px_22rem] items-center gap-4 border-b border-border bg-muted/30 px-4 py-2.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground @3xl:grid">
            <span>Editor</span>
            <span>Level</span>
            <span>Account</span>
            <span className="text-right">Actions</span>
          </div>
          <ul className="divide-y divide-border">
            {items.map((item) => {
              if (!("display_name" in item)) return null;
              const confirming = confirmArchiveId === item.id;
              return (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center gap-4 px-4 py-3 text-sm @3xl:grid @3xl:grid-cols-[minmax(0,1fr)_80px_90px_22rem]"
                >
                  <div className="flex min-w-0 basis-full items-center gap-3">
                    <Portrait url={item.avatar_url} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong className="truncate font-medium">{item.display_name}</strong>
                        {!item.is_active && <Badge variant="outline">Archived</Badge>}
                      </div>
                      {item.notes && (
                        <p className="truncate text-xs text-muted-foreground" title={item.notes}>
                          {item.notes}
                        </p>
                      )}
                    </div>
                  </div>
                  <span className="text-xs font-medium text-muted-foreground">
                    {editorLevelLabel(item.level)}
                  </span>
                  <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span
                      aria-hidden
                      className={cn(
                        "size-2 rounded-full",
                        item.user_id ? "bg-emerald-500" : "bg-muted-foreground/40",
                      )}
                    />
                    {item.user_id ? "Linked" : "Unlinked"}
                  </span>
                  <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
                    {confirming ? (
                      <span className="flex items-center gap-1.5 rounded-lg bg-muted px-2 py-1 text-xs">
                        <span className="text-muted-foreground">Archive?</span>
                        <Button
                          size="sm"
                          variant="destructive"
                          className="h-6 px-2 text-xs"
                          disabled={action.busy}
                          onClick={() => toggleArchive(item)}
                        >
                          Confirm
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-xs"
                          autoFocus
                          disabled={action.busy}
                          onClick={() => {
                            focusReturn.cancel("archive:" + item.id);
                            setConfirmArchiveId(null);
                          }}
                        >
                          Cancel
                        </Button>
                      </span>
                    ) : (
                      <>
                        {canInviteEditor(item) && (
                          <Button
                            variant="outline"
                            size="sm"
                            aria-label={`Invite ${item.display_name}`}
                            disabled={action.busy}
                            onClick={() => openInviteModal(item)}
                          >
                            <UserPlus aria-hidden size={14} />
                            Invite
                          </Button>
                        )}
                        <Button variant="outline" size="sm" asChild>
                          <Link href={"/editors/" + item.id}>Performance</Link>
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={action.busy}
                          onClick={() => openEdit(item)}
                        >
                          Edit
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          ref={focusReturn.trigger("archive:" + item.id)}
                          className="text-muted-foreground hover:text-destructive"
                          disabled={action.busy}
                          onClick={() => {
                            if (item.is_active) setConfirmArchiveId(item.id);
                            else toggleArchive(item);
                          }}
                        >
                          {item.is_active ? "Archive" : "Restore"}
                        </Button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {items.length > 0 && !editors && (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <table className="w-full min-w-[560px] text-left text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/30 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                <th scope="col" className="px-4 py-2.5">
                  Product
                </th>
                <th scope="col" className="px-4 py-2.5 text-right">
                  Break-even ROAS
                </th>
                <th scope="col" className="px-4 py-2.5 text-right">
                  Target ROAS
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Status
                </th>
                <th scope="col" className="px-4 py-2.5 text-right">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {items.map((item) => {
                if (!("name" in item)) return null;
                const confirming = confirmArchiveId === item.id;
                return (
                  <tr key={item.id} className="hover:bg-muted/20">
                    <td className="px-4 py-3 font-medium">{item.name}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-muted-foreground">
                      {item.breakeven_roas ?? "Default"}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-muted-foreground">
                      {item.target_roas ?? "Default"}
                    </td>
                    <td className="px-4 py-3">
                      <Badge
                        variant="secondary"
                        className={cn(
                          "font-medium",
                          item.is_active
                            ? "bg-emerald-500/12 text-emerald-700"
                            : "bg-muted text-muted-foreground",
                        )}
                      >
                        {item.is_active ? "Active" : "Archived"}
                      </Badge>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1.5">
                        {confirming ? (
                          <span className="flex items-center gap-1.5 rounded-lg bg-muted px-2 py-1 text-xs">
                            <span className="text-muted-foreground">Archive?</span>
                            <Button
                              size="sm"
                              variant="destructive"
                              className="h-6 px-2 text-xs"
                              disabled={action.busy}
                              onClick={() => toggleArchive(item)}
                            >
                              Confirm
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-6 px-2 text-xs"
                              autoFocus
                              disabled={action.busy}
                              onClick={() => {
                                focusReturn.cancel("archive:" + item.id);
                                setConfirmArchiveId(null);
                              }}
                            >
                              Cancel
                            </Button>
                          </span>
                        ) : (
                          <>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={action.busy}
                              onClick={() => openEdit(item)}
                            >
                              Edit
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              ref={focusReturn.trigger("archive:" + item.id)}
                              className="text-muted-foreground hover:text-destructive"
                              disabled={action.busy}
                              onClick={() => {
                                if (item.is_active) setConfirmArchiveId(item.id);
                                else toggleArchive(item);
                              }}
                            >
                              {item.is_active ? "Archive" : "Restore"}
                            </Button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <ModalDialog
        open={dialogOpen}
        preventDismiss={Boolean(createdInvite)}
        onOpenChange={(open) => {
          if (!open && !action.busy) {
            closeDialog();
            action.clear();
          }
        }}
        title={
          createdInvite
            ? "Invite link ready"
            : createdEditor
              ? "Invite " + createdEditor.display_name
              : editing
                ? "Edit " + singular
                : "Add " + singular
        }
        description={
          createdInvite
            ? `${createdInvite.displayName} was added. Share this private link with ${createdInvite.email}.`
            : createdEditor
              ? `${createdEditor.display_name} was created. Retry sending an invite link below, or close to finish later.`
              : editors
                ? editing
                  ? "Update profile details, level, or photo."
                  : "Track performance privately now, or add an email to create an invite link."
                : "Leave ROAS targets blank to inherit workspace defaults."
        }
      >
        {createdInvite ? (
          <InviteLinkPanel
            link={createdInvite.url}
            copied={createdCopied}
            onCopy={() => void copyLink(createdInvite.url, setCreatedCopied)}
            onDismiss={() => {
              closeDialog();
              action.clear();
            }}
            dismissLabel="Done"
          />
        ) : createdEditor ? (
          <form
            method="post"
            onSubmit={(event) => {
              event.preventDefault();
              retryCreatedInvite(createdEditor, inviteEmail);
            }}
          >
            <fieldset disabled={action.busy} className="flex min-w-0 flex-col gap-4">
              <Control
                name="email"
                label="Invite email"
                type="email"
                required
                maxLength={320}
                autoComplete="off"
                placeholder="editor@company.com"
                value={inviteEmail}
                onChange={(event) => setInviteEmail(event.target.value)}
              />
              {action.notice}
              <div className="flex flex-col gap-2 pt-1 sm:flex-row-reverse">
                <Button type="submit" className="w-full sm:flex-1">
                  Retry invite
                </Button>
                <Button
                  variant="outline"
                  type="button"
                  className="w-full sm:w-auto"
                  onClick={() => {
                    closeDialog();
                    action.clear();
                  }}
                >
                  Close
                </Button>
              </div>
            </fieldset>
          </form>
        ) : (
        <form
          method="post"
          key={editing?.id ?? "new"}
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const fields = new FormData(form);
            void action.run(async () => {
              if (editors && picker.current)
                fields.set("avatar_url", (await picker.current.resolve()) ?? "");
              const payload = catalogBody(fields, kind, editing);
              if (!Object.keys(payload).length) return "No changes to save.";
              if (editing || !editors) {
                await api(url + (editing ? "/" + editing.id : ""), editing ? "PATCH" : "POST", payload);
                form.reset();
                resetPicker((n) => n + 1);
                closeDialog();
                list.reload();
                if (editors) router.refresh();
                return editing ? "Changes saved." : "Added successfully.";
              }
              if (!mountedRef.current) return;
              inviteRequest.current?.abort();
              const request = beginRequest();
              inviteRequest.current = request;
              try {
                const email = inviteEmail.trim();
                const outcome = await createEditorWithOptionalInvite({
                  base,
                  payload,
                  email,
                  origin: window.location.origin,
                  signal: request.signal,
                });
                request.finish();
                if (!mountedRef.current || request.signal.aborted) {
                  closeDialog();
                  clearActionRef.current();
                  return;
                }
                list.reload();
                router.refresh();
                form.reset();
                resetPicker((n) => n + 1);
                if (outcome.kind === "created") {
                  closeDialog();
                  return "Added successfully.";
                }
                if (outcome.kind === "invited") {
                  setCreatedCopied("");
                  setCreatedInvite({
                    displayName: outcome.editor.display_name,
                    email,
                    url: outcome.inviteUrl,
                  });
                  return;
                }
                setCreatedEditor(outcome.editor);
                throw new ApiError(
                  `${outcome.editor.display_name} was created, but the invite failed: ${outcome.error}`,
                );
              } catch (error) {
                if (!mountedRef.current || request.signal.aborted) {
                  closeDialog();
                  clearActionRef.current();
                  return;
                }
                throw error;
              } finally {
                request.finish();
                if (inviteRequest.current === request) inviteRequest.current = null;
              }
            });
          }}
        >
          <fieldset disabled={action.busy} className="flex min-w-0 flex-col gap-4">
            {editors ? (
              <>
                <AvatarPicker
                  key={revision}
                  ref={picker}
                  base={base}
                  original={profile?.avatar_url ?? null}
                  centered
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  <Control
                    name="display_name"
                    label="Display name"
                    required
                    maxLength={120}
                    defaultValue={profile?.display_name}
                  />
                  <Control label="Level">
                    <NativeSelect
                      name="level"
                      wrapperClassName="w-full"
                      className={selectClass}
                      defaultValue={profile?.level ?? "editor"}
                    >
                      <option value="editor">Editor</option>
                      <option value="intern">Intern</option>
                    </NativeSelect>
                  </Control>
                </div>
                <Control
                  name="weekly_output_target"
                  label="Weekly approved video target (optional)"
                  type="number"
                  min="0.01"
                  max="9999.99"
                  step="0.01"
                  placeholder="Workspace default"
                  defaultValue={profile?.weekly_output_target ?? ""}
                />
                <Control label="Notes (optional)">
                  <textarea
                    name="notes"
                    maxLength={500}
                    rows={3}
                    placeholder="Specialty, working hours, or contact note."
                    className="w-full rounded-lg border border-input bg-background p-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    defaultValue={profile?.notes ?? ""}
                    onChange={(event) => setNotesLength(event.target.value.length)}
                  />
                </Control>
                <p className="-mt-2 text-right text-[11px] tabular-nums text-muted-foreground">
                  {notesLength} / 500
                </p>
                {!editing && (
                  <>
                    <Control
                      name="email"
                      label="Invite email (optional)"
                      type="email"
                      maxLength={320}
                      autoComplete="off"
                      placeholder="editor@company.com"
                      value={inviteEmail}
                      onChange={(event) => setInviteEmail(event.target.value)}
                    />
                    <p className="-mt-2 text-xs text-muted-foreground">
                      Leave blank to track privately first, or enter their email to create an invite link now.
                    </p>
                  </>
                )}
              </>
            ) : (
              <>
                <Control
                  name="name"
                  label="Product name"
                  required
                  maxLength={120}
                  defaultValue={product?.name}
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  <Control
                    name="breakeven_roas"
                    label="Break-even ROAS"
                    type="number"
                    step="0.0001"
                    min="0.0001"
                    defaultValue={product?.breakeven_roas ?? ""}
                  />
                  <Control
                    name="target_roas"
                    label="Target ROAS"
                    type="number"
                    step="0.0001"
                    min="0.0001"
                    defaultValue={product?.target_roas ?? ""}
                  />
                </div>
              </>
            )}
            {action.notice}
            <div className="flex flex-col gap-2 pt-1 sm:flex-row-reverse">
              <Button type="submit" className="w-full sm:flex-1">
                {editing ? "Save changes" : "Add " + singular}
              </Button>
              <Button
                variant="outline"
                type="button"
                className="w-full sm:w-auto"
                onClick={() => {
                  closeDialog();
                  action.clear();
                }}
              >
                Cancel
              </Button>
            </div>
          </fieldset>
        </form>
        )}
      </ModalDialog>
      {editors && (
        <InviteEditorModal
          editor={inviteTarget}
          email={inviteTargetEmail}
          onEmailChange={setInviteTargetEmail}
          link={inviteTargetLink}
          copied={inviteTargetCopied}
          busy={action.busy}
          notice={action.notice}
          onSubmit={(email) => {
            if (inviteTarget) submitExistingInvite(inviteTarget, email);
          }}
          onCopy={() => void copyLink(inviteTargetLink, setInviteTargetCopied)}
          onClose={closeInviteModal}
        />
      )}
    </div>
  );
}

type TeamTab = "products" | "members" | "admin-code";
type Member = { user_id: string; role: string; created_at: string };
type RemovedMember = { removed: true; user_id: string; role: string; unlinked_editor_id: number | null };

export function canRemoveMember({
  actorIsOwner,
  targetRole,
  ownerCount,
}: {
  actorIsOwner: boolean;
  targetRole: string;
  ownerCount: number;
}): boolean {
  if (actorIsOwner) return targetRole !== "owner" || ownerCount > 1;
  return targetRole === "editor";
}

export function RemoveMemberDetails({
  memberRole,
  displayName,
  isSelf,
}: {
  memberRole: string;
  displayName: string;
  isSelf: boolean;
}) {
  const roleLabel = workspaceRoleLabel(memberRole, { distinguishPrimary: true });
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="text-foreground">
        Remove <strong className="break-all font-semibold">{displayName}</strong> ({roleLabel}) from this workspace?
      </p>
      {isSelf && (
        <p className="text-muted-foreground">
          You are removing yourself and will be redirected out of this workspace immediately.
        </p>
      )}
      {memberRole === "editor" && (
        <p className="text-muted-foreground">
          Their editor profile and history will stay in this workspace, unlinked from their account. If they are
          leaving, archive their editor profile and rotate the join code or revoke any pending invites.
        </p>
      )}
      {memberRole === "owner" && (
        <p
          role="note"
          className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200"
        >
          {isSelf
            ? "If you pay for the billing plan, cancel it first. Removing the payer leaves nobody able to open the billing portal."
            : "If this Primary Admin pays for the billing plan, cancel it first. Removing the payer leaves nobody able to open the billing portal."}
        </p>
      )}
      {memberRole === "admin" && !isSelf && (
        <p className="text-muted-foreground">They will lose access to this workspace immediately.</p>
      )}
    </div>
  );
}

export function Team({
  base,
  owner,
  currentUserId,
}: {
  base: string;
  owner: boolean;
  currentUserId?: string;
}) {
  const [tab, setTab] = useState<TeamTab>("products");
  const members = useResource<{ members: Member[] }>(base + "/members");
  const editors = useResource<{ editors: Editor[] }>(base + "/editors");
  const invites = useResource<{ invites: Invite[] }>(base + "/invites");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [promoting, setPromoting] = useState<{ id: string; name: string } | null>(null);
  const [removingMember, setRemovingMember] = useState<{ member: Member; displayName: string } | null>(null);
  const [search, setSearch] = useState("");
  const [admin, setAdmin] = useState(false);
  const [link, setLink] = useState("");
  const [copied, setCopied] = useState("");
  const [confirmRevokeId, setConfirmRevokeId] = useState<number | null>(null);
  const action = useAction();
  const focusReturn = useFocusReturn();
  const [now, setNow] = useState(() => Date.now());
  const mountedRef = useRef(true);
  const inviteRequest = useRef<ActiveRequest | null>(null);
  const removeRequest = useRef<ActiveRequest | null>(null);
  const membersHeadingRef = useRef<HTMLHeadingElement>(null);
  const pendingFocusHeadingRef = useRef(false);

  useEffect(() => {
    if (removingMember !== null || !pendingFocusHeadingRef.current) return;
    pendingFocusHeadingRef.current = false;
    // Focus after Radix closes the dialog so focus stays in Team once the removed row disappears.
    const frame = window.requestAnimationFrame(() => membersHeadingRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [removingMember]);

  useEffect(() => {
    mountedRef.current = true;
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => {
      mountedRef.current = false;
      clearInterval(timer);
      inviteRequest.current?.abort();
      inviteRequest.current = null;
      removeRequest.current?.abort();
      removeRequest.current = null;
      setLink("");
    };
  }, []);

  function dismiss() {
    setLink("");
    setCopied("");
    action.clear();
  }

  const tabs: SectionTabItem<TeamTab>[] = [
    { id: "products", label: "Products" },
    {
      id: "members",
      label: "Members & invites",
      count: members.data ? members.data.members.length : undefined,
    },
    { id: "admin-code", label: "Admin code" },
  ];

  const ownerCount = (members.data?.members ?? []).filter((m) => m.role === "owner").length;
  const query = search.trim().toLowerCase();
  const memberRows = (members.data?.members ?? []).filter((m) => {
    if (!query) return true;
    const editorName = editors.data?.editors.find((p) => p.user_id === m.user_id)?.display_name ?? "";
    const roleName = workspaceRoleLabel(m.role, { distinguishPrimary: true });
    return (editorName + " " + m.user_id + " " + roleName).toLowerCase().includes(query);
  });

  const inviteRows = (invites.data?.invites ?? []).filter((inv) => {
    if (!query) return true;
    return (inv.email + " " + workspaceRoleLabel(inv.role)).toLowerCase().includes(query);
  });

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <SectionTabs
        label="Products and team sections"
        items={tabs}
        value={tab}
        onChange={setTab}
        idPrefix="team"
      />

      <div
        id="team-panel-products"
        role="tabpanel"
        aria-labelledby="team-tab-products"
        hidden={tab !== "products"}
      >
        <Catalog base={base} kind="products" />
      </div>

      <div
        id="team-panel-members"
        role="tabpanel"
        aria-labelledby="team-tab-members"
        hidden={tab !== "members"}
        className="flex min-w-0 flex-col gap-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2
              ref={membersHeadingRef}
              tabIndex={-1}
              className="text-base font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Current members
            </h2>
            <p className="text-sm text-muted-foreground">
              {owner
                ? "Members without a linked profile appear by account ID. Primary Admins can invite other Admins."
                : "Members without a linked profile appear by account ID."}
            </p>
          </div>
          <Button
            size="sm"
            disabled={!!link || action.busy}
            onClick={() => {
              if (action.busy) return;
              setAdmin(false);
              action.clear();
              setInviteOpen(true);
            }}
          >
            <UserPlus aria-hidden size={15} />
            Invite
          </Button>
        </div>

        {link && (
          <InviteLinkPanel
            link={link}
            copied={copied}
            onCopy={async () => {
              try {
                await navigator.clipboard.writeText(link);
                setCopied("Copied. Paste the link into WhatsApp or email.");
              } catch {
                setCopied("Select the link above and copy it manually.");
              }
            }}
            onDismiss={dismiss}
          />
        )}

        <div className="flex justify-end">
          <div className="relative w-full max-w-xs">
            <Search
              aria-hidden
              size={14}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              aria-label="Search members or invites"
              placeholder="Search members or invites"
              value={search}
              className="h-8 pl-8 text-xs"
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        </div>

        {!inviteOpen && !removingMember && !promoting && action.notice}
        {members.notice}
        {editors.notice}

        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {members.data && memberRows.length === 0 && (
            <li className="px-4 py-8 text-center text-sm text-muted-foreground">
              {query ? "No members match your search." : "No members yet."}
            </li>
          )}
          {memberRows.map((m) => {
            const linked = editors.data?.editors.find((p) => p.user_id === m.user_id);
            const displayName = linked?.display_name ?? m.user_id;
            const removable = canRemoveMember({
              actorIsOwner: owner,
              targetRole: m.role,
              ownerCount,
            });
            return (
              <li key={m.user_id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
                <div className="flex min-w-0 items-center gap-3">
                  <InitialsAvatar
                    name={linked?.display_name ?? "M"}
                    url={linked?.avatar_url}
                  />
                  <span className="truncate font-medium" title={displayName}>
                    {displayName}
                  </span>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Badge variant="outline" className="shrink-0">
                    {workspaceRoleLabel(m.role, { distinguishPrimary: true })}
                  </Badge>
                  {canPromote(owner, m.role) && (
                    <Button size="sm" variant="outline" disabled={action.busy} onClick={() => {
                      action.clear();
                      setPromoting({ id: m.user_id, name: displayName });
                    }}>Make Primary Admin</Button>
                  )}
                  {removable && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={action.busy}
                      aria-label={`Remove ${displayName}`}
                      className="text-muted-foreground hover:text-destructive"
                      onClick={() => {
                        if (action.busy) return;
                        action.clear();
                        setRemovingMember({ member: m, displayName });
                      }}
                    >
                      Remove
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>

        <section aria-label="Invitations" className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold">Invitations</h3>
            {invites.data && (
              <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium leading-none tabular-nums text-muted-foreground">
                {inviteRows.length}
              </span>
            )}
          </div>
          {invites.notice}
          {invites.data && inviteRows.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
              {query ? "No invitations match your search." : "No invitations sent yet."}
            </p>
          ) : (
            inviteRows.length > 0 && (
              <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                {inviteRows.map((invite) => {
                  const state = inviteStatus(invite, now);
                  const confirming = confirmRevokeId === invite.id;
                  return (
                    <li
                      key={invite.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
                    >
                      <span className="min-w-0 break-all">
                        <span className="font-medium">{invite.email}</span>
                        <span className="text-muted-foreground">
                          {" · "}
                          {workspaceRoleLabel(invite.role)}
                        </span>
                      </span>
                      <div className="flex items-center gap-2">
                        <Badge
                          variant="secondary"
                          className={cn(
                            state === "Pending" && "bg-sidebar-accent text-sidebar-accent-foreground",
                          )}
                        >
                          {state}
                        </Badge>
                        {state === "Pending" && (owner || invite.role === "editor") && (
                          confirming ? (
                            <span className="flex items-center gap-1.5 rounded-lg bg-muted px-2 py-1 text-xs">
                              <span className="text-muted-foreground">Revoke?</span>
                              <Button
                                size="sm"
                                variant="destructive"
                                className="h-6 px-2 text-xs"
                                disabled={action.busy}
                                onClick={() =>
                                  void action.run(async () => {
                                    await api(base + "/invites/" + invite.id, "DELETE");
                                    setConfirmRevokeId(null);
                                    invites.reload();
                                    return "Invite revoked.";
                                  })
                                }
                              >
                                Confirm
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-6 px-2 text-xs"
                                autoFocus
                                disabled={action.busy}
                                onClick={() => {
                                  focusReturn.cancel("revoke:" + invite.id);
                                  setConfirmRevokeId(null);
                                }}
                              >
                                Cancel
                              </Button>
                            </span>
                          ) : (
                            <Button
                              ref={focusReturn.trigger("revoke:" + invite.id)}
                              size="sm"
                              disabled={!!link || action.busy}
                              variant="ghost"
                              className="text-muted-foreground hover:text-destructive"
                              onClick={() => setConfirmRevokeId(invite.id)}
                            >
                              Revoke
                            </Button>
                          )
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )
          )}
        </section>
      </div>

      <div
        id="team-panel-admin-code"
        role="tabpanel"
        aria-labelledby="team-tab-admin-code"
        hidden={tab !== "admin-code"}
      >
        <JoinCodePanel base={base} />
      </div>

      <ModalDialog
        open={inviteOpen}
        onOpenChange={(open) => {
          setInviteOpen(open);
          if (!open) action.clear();
        }}
        title="Invite a teammate"
        description="Share the private link with the invited email address. Invitations expire after seven days."
      >
        <form
          method="post"
          onSubmit={(e) => {
            e.preventDefault();
            const payload = inviteBody(new FormData(e.currentTarget), owner);
            void action.run(async () => {
              if (!mountedRef.current) return;
              inviteRequest.current?.abort();
              const request = beginRequest();
              inviteRequest.current = request;
              try {
                const result = await api<{ invite_path: string }>(
                  base + "/invites",
                  "POST",
                  payload,
                  request.signal,
                );
                request.finish();
                if (!mountedRef.current || request.signal.aborted) return;
                invites.reload();
                setAdmin(false);
                setCopied("");
                setInviteOpen(false);
                setLink(inviteUrl(window.location.origin, result.invite_path));
              } finally {
                request.finish();
                if (inviteRequest.current === request) inviteRequest.current = null;
              }
            }, "Creating invite…");
          }}
        >
          <fieldset className="flex flex-col gap-4" disabled={action.busy}>
            <Control label="Email" name="email" type="email" required maxLength={320} />
            <Control label="Workspace role">
              <NativeSelect
                name="role"
                wrapperClassName="w-full"
                className={selectClass}
                value={admin ? "admin" : "editor"}
                onChange={(e) => setAdmin(e.target.value === "admin")}
              >
                <option value="editor">Editor</option>
                {owner && <option value="admin">Admin</option>}
              </NativeSelect>
            </Control>
            {!admin && (
              <Control label="Editor profile (optional)">
                <NativeSelect name="editor_id" wrapperClassName="w-full" className={selectClass}>
                  <option value="">No profile</option>
                  {editors.data?.editors
                    .filter((p) => p.is_active && !p.user_id)
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.display_name}
                      </option>
                    ))}
                </NativeSelect>
              </Control>
            )}
            {action.notice}
            <div className="flex flex-col gap-2 pt-1 sm:flex-row-reverse">
              <Button type="submit" className="w-full sm:flex-1">
                Create invite
              </Button>
              <Button
                type="button"
                variant="outline"
                className="w-full sm:w-auto"
                onClick={() => {
                  setInviteOpen(false);
                  action.clear();
                }}
              >
                Cancel
              </Button>
            </div>
          </fieldset>
        </form>
      </ModalDialog>
      <ModalDialog
        open={promoting !== null}
        onOpenChange={(open) => {
          if (!open && !action.busy) {
            action.clear();
            setPromoting(null);
          }
        }}
        preventDismiss={action.busy}
        disableCloseButton={action.busy}
        title="Make Primary Admin?"
        description={`${promoting?.name} will have full control, including managing access, billing and deleting this workspace. You’ll remain a Primary Admin.`}
      >
        {action.notice}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="outline" disabled={action.busy} onClick={() => {
            action.clear();
            setPromoting(null);
          }}>Cancel</Button>
          <Button disabled={action.busy} onClick={() => {
            if (!promoting || !owner) return;
            void action.run(async () => {
              await api(base + "/members/" + encodeURIComponent(promoting.id) + "/promote", "POST");
              members.reload();
              setPromoting(null);
              return promoting.name + " is now a Primary Admin.";
            }, "Updating role…");
          }}>Make Primary Admin</Button>
        </div>
      </ModalDialog>
      <ModalDialog
        open={removingMember !== null}
        onOpenChange={(open) => {
          if (!open && !action.busy) {
            setRemovingMember(null);
            action.clear();
          }
        }}
        title={
          removingMember && currentUserId !== undefined && removingMember.member.user_id === currentUserId
            ? "Remove yourself from this workspace?"
            : "Remove member?"
        }
        description="Access is revoked right away. This works even while billing is paused."
      >
        {removingMember && (
          <div className="flex flex-col gap-4">
            <RemoveMemberDetails
              memberRole={removingMember.member.role}
              displayName={removingMember.displayName}
              isSelf={currentUserId !== undefined && removingMember.member.user_id === currentUserId}
            />
            {action.notice}
            <div className="flex flex-col gap-2 pt-1 sm:flex-row-reverse">
              <Button
                type="button"
                variant="destructive"
                disabled={action.busy}
                className="w-full sm:flex-1"
                onClick={() => {
                  const target = removingMember.member;
                  const isSelf = currentUserId !== undefined && target.user_id === currentUserId;
                  void action.run(async () => {
                    if (!mountedRef.current) return;
                    removeRequest.current?.abort();
                    const request = beginRequest();
                    removeRequest.current = request;
                    try {
                      const result = await api<RemovedMember>(
                        base + "/members/" + encodeURIComponent(target.user_id),
                        "DELETE",
                        undefined,
                        request.signal,
                      );
                      request.finish();
                      if (!mountedRef.current || request.signal.aborted) return;
                      if (isSelf || (currentUserId !== undefined && result.user_id === currentUserId)) {
                        // Full reload re-evaluates memberships without stale client state.
                        window.location.replace("/");
                        return;
                      }
                      pendingFocusHeadingRef.current = true;
                      setRemovingMember(null);
                      members.reload();
                      editors.reload();
                      return result.unlinked_editor_id !== null
                        ? "Member removed. Their editor profile was kept and unlinked — archive it and rotate the join code or revoke pending invites if needed."
                        : "Member removed.";
                    } catch (error) {
                      if (error instanceof ApiError && error.status === 404) {
                        pendingFocusHeadingRef.current = true;
                        setRemovingMember(null);
                        members.reload();
                      } else if (error instanceof ApiError && error.status === 422) {
                        members.reload();
                      }
                      throw error;
                    } finally {
                      request.finish();
                      if (removeRequest.current === request) removeRequest.current = null;
                    }
                  }, "Removing member…");
                }}
              >
                Remove member
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={action.busy}
                className="w-full sm:w-auto"
                onClick={() => {
                  setRemovingMember(null);
                  action.clear();
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}
      </ModalDialog>
    </div>
  );
}
