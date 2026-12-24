"use client";

import { usePathname } from "next/navigation";
import { useState } from "react";
import { ArrowDown, ArrowUp, Check, Pencil, Plus, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { trackEvent } from "@/instrumentation-client";
import type { WorkspaceRole } from "@/lib/api/http";
import { cn } from "@/lib/utils";
import {
  LIBRARY_NAME_MAX,
  type LibraryTagGroup,
  type LibraryTagOption,
} from "@/lib/validation/creative-library";
import {
  addStarterTagGroups,
  createTagGroup,
  createTagOption,
  deleteTagGroup,
  deleteTagOption,
  updateTagGroup,
  updateTagOption,
} from "./api";
import { ColorSwatchPicker, LibraryDrawer } from "./manage-drawer";
import { computeReorderMoves, sortByPosition, tagBadgeColors } from "./model";

export function ManageTagsDialog({
  open,
  onOpenChange,
  base,
  role,
  tagGroups,
  onChanged,
  onAuthError,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  role?: WorkspaceRole;
  tagGroups: readonly LibraryTagGroup[];
  onChanged: () => Promise<unknown>;
  onAuthError: (err: unknown) => void;
}) {
  const pathname = usePathname();
  const [newGroupName, setNewGroupName] = useState("");
  const [editingGroupId, setEditingGroupId] = useState<number | null>(null);
  const [confirmGroupDeleteId, setConfirmGroupDeleteId] = useState<number | null>(null);
  const [editingOptionId, setEditingOptionId] = useState<number | null>(null);
  const [confirmOptionDeleteId, setConfirmOptionDeleteId] = useState<number | null>(null);
  const [addingOptionGroupId, setAddingOptionGroupId] = useState<number | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const orderedGroups = sortByPosition(tagGroups);

  async function run(key: string, work: () => Promise<string | void>) {
    if (busyKey !== null) return;
    setBusyKey(key);
    setError(null);
    setStatus(null);
    try {
      const msg = await work();
      await onChanged();
      if (msg) setStatus(msg);
    } catch (err) {
      onAuthError(err);
      setError(err instanceof Error && err.message ? err.message : "Could not update tags.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleStarterTags() {
    await run("starter", async () => {
      await addStarterTagGroups(base);
      trackEvent({ event: "creative_library_tag_created", role, route: pathname, source: "page" });
      return "Starter tags added (Style and Hook Type).";
    });
  }

  async function handleCreateGroup(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = newGroupName.trim();
    if (!name) {
      setError("Enter a group name.");
      return;
    }
    await run("new-group", async () => {
      await createTagGroup(base, { name });
      trackEvent({ event: "creative_library_tag_created", role, route: pathname, source: "page" });
      setNewGroupName("");
      return `Added group "${name}".`;
    });
  }

  async function handleMoveGroup(index: number, direction: "up" | "down") {
    const moves = computeReorderMoves(orderedGroups, index, direction);
    if (moves.length === 0) return;
    await run(`move-group-${orderedGroups[index]?.id ?? index}`, async () => {
      for (const move of moves) {
        await updateTagGroup(base, move.id, { position: move.position });
      }
    });
  }

  async function handleMoveOption(
    group: LibraryTagGroup,
    index: number,
    direction: "up" | "down",
  ) {
    const options = sortByPosition(group.options);
    const moves = computeReorderMoves(options, index, direction);
    if (moves.length === 0) return;
    await run(`move-opt-${options[index]?.id ?? index}`, async () => {
      for (const move of moves) {
        await updateTagOption(base, move.id, { position: move.position });
      }
    });
  }

  return (
    <LibraryDrawer
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setEditingGroupId(null);
          setConfirmGroupDeleteId(null);
          setEditingOptionId(null);
          setConfirmOptionDeleteId(null);
          setAddingOptionGroupId(null);
          setError(null);
          setStatus(null);
        }
        onOpenChange(next);
      }}
      title="Manage Tags"
      description="Organize structured tag groups for filtering creatives by style, hook type, and format."
    >
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background p-3.5">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold text-foreground">Starter tag groups</div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Adds <strong>Style</strong> (Offer, UGC) and <strong>Hook Type</strong> (Podcast,
              Testimonial) without overwriting existing tags.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busyKey !== null}
            onClick={() => void handleStarterTags()}
          >
            <Plus aria-hidden data-icon="inline-start" />
            {busyKey === "starter" ? "Adding…" : "Add starter tags"}
          </Button>
        </div>

        <form
          onSubmit={(event) => void handleCreateGroup(event)}
          className="flex items-end gap-2"
        >
          <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-medium">
            New tag group
            <Input
              value={newGroupName}
              onChange={(event) => {
                setNewGroupName(event.target.value);
                if (error) setError(null);
              }}
              maxLength={LIBRARY_NAME_MAX}
              disabled={busyKey !== null}
              placeholder="e.g. Format, Talent"
              autoComplete="off"
            />
          </label>
          <Button type="submit" size="default" disabled={busyKey !== null}>
            <Plus aria-hidden data-icon="inline-start" />
            Add group
          </Button>
        </form>

        {error && (
          <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </p>
        )}
        {status && (
          <p role="status" className="rounded-lg border border-border bg-secondary/60 px-3 py-2 text-xs text-foreground">
            {status}
          </p>
        )}

        {orderedGroups.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
            No tag groups yet. Use starter tags or create your own group above.
          </p>
        ) : (
          <ul className="flex flex-col gap-3">
            {orderedGroups.map((group, groupIndex) => {
              const options = sortByPosition(group.options);
              const disabled = busyKey !== null;
              const confirmingGroup = confirmGroupDeleteId === group.id;
              return (
                <li
                  key={group.id}
                  className="flex flex-col gap-3 rounded-xl border border-border bg-background p-3.5"
                >
                  {editingGroupId === group.id ? (
                    <RenameGroupForm
                      group={group}
                      disabled={disabled}
                      onSave={(name) =>
                        run(`ren-group-${group.id}`, async () => {
                          await updateTagGroup(base, group.id, { name });
                          setEditingGroupId(null);
                        })
                      }
                      onCancel={() => setEditingGroupId(null)}
                    />
                  ) : (
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <h3 className="wrap-anywhere text-sm font-semibold text-foreground">
                          {group.name}
                        </h3>
                        <p className="text-xs text-muted-foreground">
                          {options.length} {options.length === 1 ? "tag" : "tags"}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={disabled || groupIndex === 0}
                          aria-label={`Move group ${group.name} up`}
                          onClick={() => void handleMoveGroup(groupIndex, "up")}
                        >
                          <ArrowUp aria-hidden />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={disabled || groupIndex === orderedGroups.length - 1}
                          aria-label={`Move group ${group.name} down`}
                          onClick={() => void handleMoveGroup(groupIndex, "down")}
                        >
                          <ArrowDown aria-hidden />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={disabled}
                          aria-label={`Rename group ${group.name}`}
                          onClick={() => {
                            setConfirmGroupDeleteId(null);
                            setEditingGroupId(group.id);
                          }}
                        >
                          <Pencil aria-hidden />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={disabled}
                          aria-label={`Delete group ${group.name}`}
                          onClick={() =>
                            setConfirmGroupDeleteId(confirmingGroup ? null : group.id)
                          }
                        >
                          <Trash2 aria-hidden />
                        </Button>
                      </div>
                    </div>
                  )}

                  {confirmingGroup && (
                    <div
                      role="alertdialog"
                      aria-label={`Confirm deleting group ${group.name}`}
                      className="flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-2.5 text-xs"
                    >
                      <p className="wrap-anywhere text-foreground">
                        Delete group <strong>{group.name}</strong>? All tags inside it will be
                        removed from every ad.
                      </p>
                      <div className="flex items-center justify-end gap-2">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={disabled}
                          onClick={() => setConfirmGroupDeleteId(null)}
                        >
                          Cancel
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          size="xs"
                          disabled={disabled}
                          onClick={() =>
                            void run(`del-group-${group.id}`, async () => {
                              await deleteTagGroup(base, group.id);
                              setConfirmGroupDeleteId(null);
                            })
                          }
                        >
                          {busyKey === `del-group-${group.id}` ? "Deleting…" : "Confirm delete"}
                        </Button>
                      </div>
                    </div>
                  )}

                  <ul className="flex flex-col gap-1.5 border-t border-border pt-2.5">
                    {options.map((option, optIndex) => {
                      const confirmingOpt = confirmOptionDeleteId === option.id;
                      const badgeColors = tagBadgeColors(option.color);
                      return (
                        <li
                          key={option.id}
                          className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card px-2.5 py-2"
                        >
                          {editingOptionId === option.id ? (
                            <TagOptionForm
                              key={`opt-${option.id}`}
                              submitLabel="Save"
                              initialName={option.name}
                              initialColor={option.color}
                              disabled={disabled}
                              onCancel={() => setEditingOptionId(null)}
                              onSubmit={(name, color) =>
                                run(`edit-opt-${option.id}`, async () => {
                                  await updateTagOption(base, option.id, { name, color });
                                  setEditingOptionId(null);
                                })
                              }
                            />
                          ) : (
                            <div className="flex min-w-0 items-center justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <span
                                  style={badgeColors ?? undefined}
                                  className={cn(
                                    "inline-flex min-w-0 max-w-full items-center rounded-md border px-2 py-0.5 text-xs font-medium",
                                    !badgeColors &&
                                      "border-border bg-secondary text-secondary-foreground",
                                  )}
                                >
                                  <span className="wrap-anywhere">{option.name}</span>
                                </span>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  disabled={disabled || optIndex === 0}
                                  aria-label={`Move tag ${option.name} up`}
                                  onClick={() => void handleMoveOption(group, optIndex, "up")}
                                >
                                  <ArrowUp aria-hidden />
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  disabled={disabled || optIndex === options.length - 1}
                                  aria-label={`Move tag ${option.name} down`}
                                  onClick={() => void handleMoveOption(group, optIndex, "down")}
                                >
                                  <ArrowDown aria-hidden />
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  disabled={disabled}
                                  aria-label={`Edit tag ${option.name}`}
                                  onClick={() => {
                                    setConfirmOptionDeleteId(null);
                                    setEditingOptionId(option.id);
                                  }}
                                >
                                  <Pencil aria-hidden />
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  disabled={disabled}
                                  aria-label={`Delete tag ${option.name}`}
                                  onClick={() =>
                                    setConfirmOptionDeleteId(confirmingOpt ? null : option.id)
                                  }
                                >
                                  <Trash2 aria-hidden />
                                </Button>
                              </div>
                            </div>
                          )}

                          {confirmingOpt && (
                            <div
                              role="alertdialog"
                              aria-label={`Confirm deleting tag ${option.name}`}
                              className="flex flex-col gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs"
                            >
                              <p className="wrap-anywhere text-foreground">
                                Delete tag <strong>{option.name}</strong>? It will be removed from
                                every ad.
                              </p>
                              <div className="flex items-center justify-end gap-2">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  disabled={disabled}
                                  onClick={() => setConfirmOptionDeleteId(null)}
                                >
                                  Cancel
                                </Button>
                                <Button
                                  type="button"
                                  variant="destructive"
                                  size="xs"
                                  disabled={disabled}
                                  onClick={() =>
                                    void run(`del-opt-${option.id}`, async () => {
                                      await deleteTagOption(base, option.id);
                                      setConfirmOptionDeleteId(null);
                                    })
                                  }
                                >
                                  {busyKey === `del-opt-${option.id}`
                                    ? "Deleting…"
                                    : "Confirm delete"}
                                </Button>
                              </div>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>

                  {addingOptionGroupId === group.id ? (
                    <div className="rounded-lg border border-dashed border-border bg-card p-2.5">
                      <TagOptionForm
                        key={`add-opt-${group.id}`}
                        submitLabel="Add tag"
                        initialName=""
                        initialColor={null}
                        disabled={disabled}
                        onCancel={() => setAddingOptionGroupId(null)}
                        onSubmit={(name, color) =>
                          run(`add-opt-${group.id}`, async () => {
                            await createTagOption(base, group.id, { name, color });
                            trackEvent({
                              event: "creative_library_tag_created",
                              role,
                              route: pathname,
                              source: "page",
                            });
                            setAddingOptionGroupId(null);
                          })
                        }
                      />
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      className="min-w-0 max-w-full self-start"
                      disabled={disabled}
                      onClick={() => setAddingOptionGroupId(group.id)}
                    >
                      <Plus aria-hidden data-icon="inline-start" />
                      <span className="truncate">Add tag to {group.name}</span>
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </LibraryDrawer>
  );
}

function RenameGroupForm({
  group,
  disabled,
  onSave,
  onCancel,
}: {
  group: LibraryTagGroup;
  disabled: boolean;
  onSave: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(group.name);
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = name.trim();
        if (!trimmed) return;
        void onSave(trimmed);
      }}
    >
      <Input
        value={name}
        onChange={(event) => setName(event.target.value)}
        maxLength={LIBRARY_NAME_MAX}
        disabled={disabled}
        aria-label={`Rename ${group.name}`}
        className="h-8 flex-1 text-sm"
      />
      <Button type="submit" size="icon-xs" disabled={disabled} aria-label="Save group name">
        <Check aria-hidden />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        disabled={disabled}
        aria-label="Cancel rename"
        onClick={onCancel}
      >
        <X aria-hidden />
      </Button>
    </form>
  );
}

function TagOptionForm({
  submitLabel,
  initialName,
  initialColor,
  disabled,
  onSubmit,
  onCancel,
}: {
  submitLabel: string;
  initialName: string;
  initialColor: LibraryTagOption["color"];
  disabled: boolean;
  onSubmit: (name: string, color: string | null) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [color, setColor] = useState<string | null>(initialColor);
  const [localError, setLocalError] = useState<string | null>(null);

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = name.trim();
        if (!trimmed) {
          setLocalError("Enter a tag name.");
          return;
        }
        setLocalError(null);
        void onSubmit(trimmed, color);
      }}
    >
      <Input
        value={name}
        onChange={(event) => {
          setName(event.target.value);
          if (localError) setLocalError(null);
        }}
        maxLength={LIBRARY_NAME_MAX}
        disabled={disabled}
        aria-label="Tag name"
        placeholder="Tag name"
        className="h-8 text-xs"
        autoComplete="off"
      />
      <ColorSwatchPicker
        label="Tag color"
        value={color}
        disabled={disabled}
        onChange={setColor}
      />
      {localError && (
        <p role="alert" className="text-xs text-destructive">
          {localError}
        </p>
      )}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="xs" disabled={disabled} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="xs" disabled={disabled}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
