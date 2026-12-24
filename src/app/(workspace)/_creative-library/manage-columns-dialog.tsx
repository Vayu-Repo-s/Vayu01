"use client";

import { usePathname } from "next/navigation";
import { useRef, useState } from "react";
import { ArrowDown, ArrowUp, Eye, EyeOff, Pencil, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { trackEvent } from "@/instrumentation-client";
import type { WorkspaceRole } from "@/lib/api/http";
import {
  isSelectType,
  LIBRARY_COLUMN_TYPES,
  LIBRARY_NAME_MAX,
  type LibraryColumn,
  type LibraryColumnType,
} from "@/lib/validation/creative-library";
import { NativeSelect } from "../_manage/native-select";
import {
  createLibraryColumn,
  deleteLibraryColumn,
  LibraryApiError,
  updateLibraryColumn,
} from "./api";
import { ColorSwatchPicker, LibraryDrawer } from "./manage-drawer";
import {
  buildColumnOptionsPatch,
  buildColumnUpdatePatch,
  COLUMN_TYPE_LABELS,
  computeReorderMoves,
  LIBRARY_PRIVACY_NOTE,
  sortByPosition,
  validateColumnDraft,
  type LibraryOptionDraft,
  type LibraryResponse,
} from "./model";

export function ManageColumnsDialog({
  open,
  onOpenChange,
  base,
  role,
  columns,
  onChanged,
  onAuthError,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base: string;
  role?: WorkspaceRole;
  columns: readonly LibraryColumn[];
  onChanged: () => Promise<LibraryResponse | null>;
  onAuthError: (err: unknown) => void;
}) {
  const [editing, setEditing] = useState<LibraryColumn | "new" | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflictNotice, setConflictNotice] = useState<string | null>(null);

  const ordered = sortByPosition(columns);

  async function toggleVisibility(column: LibraryColumn) {
    if (busyKey !== null) return;
    setBusyKey(`vis-${column.id}`);
    setError(null);
    try {
      await updateLibraryColumn(base, column.id, { is_visible: !column.is_visible });
      await onChanged();
    } catch (err) {
      onAuthError(err);
      setError(err instanceof Error && err.message ? err.message : "Could not update column.");
    } finally {
      setBusyKey(null);
    }
  }

  async function moveColumn(index: number, direction: "up" | "down") {
    if (busyKey !== null) return;
    const moves = computeReorderMoves(ordered, index, direction);
    if (moves.length === 0) return;
    setBusyKey(`move-${ordered[index]?.id ?? index}`);
    setError(null);
    try {
      for (const move of moves) {
        await updateLibraryColumn(base, move.id, { position: move.position });
      }
      await onChanged();
    } catch (err) {
      onAuthError(err);
      setError(err instanceof Error && err.message ? err.message : "Could not reorder columns.");
    } finally {
      setBusyKey(null);
    }
  }

  async function confirmDelete(column: LibraryColumn) {
    if (busyKey !== null) return;
    setBusyKey(`del-${column.id}`);
    setError(null);
    try {
      await deleteLibraryColumn(base, column.id);
      setConfirmDeleteId(null);
      if (editing && editing !== "new" && editing.id === column.id) setEditing(null);
      await onChanged();
    } catch (err) {
      onAuthError(err);
      setError(err instanceof Error && err.message ? err.message : "Could not delete column.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleColumnConflict(columnId: number, message: string) {
    setError(null);
    const latest = await onChanged();
    if (!latest) {
      setConflictNotice(message);
      return;
    }
    const fresh = latest.columns.find((col) => col.id === columnId);
    if (!fresh) {
      setConflictNotice(null);
      setEditing(null);
      setError("This column was removed by a teammate.");
      return;
    }
    setConflictNotice(message);
    setEditing(fresh);
  }

  return (
    <LibraryDrawer
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setEditing(null);
          setConfirmDeleteId(null);
          setError(null);
          setConflictNotice(null);
        }
        onOpenChange(next);
      }}
      title="Manage Columns"
      description="Create, reorder, show or hide custom columns across the Creative Library."
    >
      <div className="flex flex-col gap-5">
        <div
          role="note"
          className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-3 text-xs leading-relaxed text-amber-950"
        >
          <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-amber-700" />
          <p>{LIBRARY_PRIVACY_NOTE}</p>
        </div>

        {conflictNotice && (
          <p role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
            {conflictNotice}
          </p>
        )}

        {error && (
          <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </p>
        )}

        {editing ? (
          <ColumnForm
            key={editing === "new" ? "new" : `col-${editing.id}-${editing.updated_at}`}
            base={base}
            role={role}
            column={editing === "new" ? null : editing}
            onSaved={async () => {
              setConflictNotice(null);
              setEditing(null);
              await onChanged();
            }}
            onConflict={handleColumnConflict}
            onCancel={() => {
              setConflictNotice(null);
              setEditing(null);
            }}
            onAuthError={onAuthError}
          />
        ) : (
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">Custom columns ({ordered.length})</h3>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                setConflictNotice(null);
                setError(null);
                setEditing("new");
              }}
            >
              <Plus aria-hidden data-icon="inline-start" />
              Add column
            </Button>
          </div>
        )}

        {ordered.length === 0 && !editing ? (
          <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
            No custom columns yet. Add one for hooks, talent, script links, or launch notes.
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {ordered.map((column, index) => {
              const confirming = confirmDeleteId === column.id;
              const disabled = busyKey !== null;
              return (
                <li
                  key={column.id}
                  className="flex flex-col gap-2 rounded-xl border border-border bg-background p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {column.name}
                        </span>
                        <Badge variant="outline" className="text-[10.5px]">
                          {COLUMN_TYPE_LABELS[column.column_type]}
                        </Badge>
                        {!column.is_visible && (
                          <Badge variant="secondary" className="text-[10.5px]">
                            Hidden
                          </Badge>
                        )}
                      </div>
                      {isSelectType(column.column_type) && (
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {column.options.length} {column.options.length === 1 ? "option" : "options"}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={disabled || index === 0}
                        aria-label={`Move ${column.name} up`}
                        title="Move up"
                        onClick={() => void moveColumn(index, "up")}
                      >
                        <ArrowUp aria-hidden />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={disabled || index === ordered.length - 1}
                        aria-label={`Move ${column.name} down`}
                        title="Move down"
                        onClick={() => void moveColumn(index, "down")}
                      >
                        <ArrowDown aria-hidden />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={disabled}
                        aria-label={column.is_visible ? `Hide ${column.name}` : `Show ${column.name}`}
                        title={column.is_visible ? "Hide column" : "Show column"}
                        onClick={() => void toggleVisibility(column)}
                      >
                        {column.is_visible ? <Eye aria-hidden /> : <EyeOff aria-hidden />}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={disabled}
                        aria-label={`Edit ${column.name}`}
                        title="Edit column"
                        onClick={() => {
                          setConfirmDeleteId(null);
                          setConflictNotice(null);
                          setError(null);
                          setEditing(column);
                        }}
                      >
                        <Pencil aria-hidden />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={disabled}
                        aria-label={`Delete ${column.name}`}
                        title="Delete column"
                        onClick={() => setConfirmDeleteId(confirming ? null : column.id)}
                      >
                        <Trash2 aria-hidden />
                      </Button>
                    </div>
                  </div>
                  {confirming && (
                    <div
                      role="alertdialog"
                      aria-label={`Confirm deleting ${column.name}`}
                      className="flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-2.5 text-xs"
                    >
                      <p className="text-foreground">
                        Delete <strong>{column.name}</strong>? All cell values stored in this column
                        will be permanently removed.
                      </p>
                      <div className="flex items-center justify-end gap-2">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={disabled}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          size="xs"
                          disabled={disabled}
                          onClick={() => void confirmDelete(column)}
                        >
                          {busyKey === `del-${column.id}` ? "Deleting…" : "Confirm delete"}
                        </Button>
                      </div>
                    </div>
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

function ColumnForm({
  base,
  role,
  column,
  onSaved,
  onConflict,
  onCancel,
  onAuthError,
}: {
  base: string;
  role?: WorkspaceRole;
  column: LibraryColumn | null;
  onSaved: () => Promise<void>;
  onConflict: (columnId: number, message: string) => Promise<void>;
  onCancel: () => void;
  onAuthError: (err: unknown) => void;
}) {
  const pathname = usePathname();
  const nextKey = useRef(1);
  const [name, setName] = useState(column?.name ?? "");
  const [type, setType] = useState<LibraryColumnType>(column?.column_type ?? "text");
  const [isVisible, setIsVisible] = useState(column?.is_visible ?? true);
  const [options, setOptions] = useState<LibraryOptionDraft[]>(() =>
    column
      ? column.options.map((opt) => ({
          id: opt.id,
          key: `existing-${opt.id}`,
          label: opt.label,
          color: opt.color,
        }))
      : [],
  );
  const [removedSavedCount, setRemovedSavedCount] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectColumn = isSelectType(type);

  function addOption() {
    const key = `new-${nextKey.current++}`;
    setOptions((current) => [...current, { key, label: "", color: null }]);
  }

  function updateOption(key: string, patch: Partial<Pick<LibraryOptionDraft, "label" | "color">>) {
    setOptions((current) => current.map((opt) => (opt.key === key ? { ...opt, ...patch } : opt)));
    if (error) setError(null);
  }

  function removeOption(option: LibraryOptionDraft) {
    setOptions((current) => current.filter((opt) => opt.key !== option.key));
    if (option.id !== undefined) setRemovedSavedCount((count) => count + 1);
  }

  function shiftOption(index: number, direction: "up" | "down") {
    const target = direction === "up" ? index - 1 : index + 1;
    setOptions((current) => {
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      const [moved] = next.splice(index, 1);
      if (!moved) return current;
      next.splice(target, 0, moved);
      return next;
    });
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;

    const issue = validateColumnDraft({ editing: column !== null, name, type, options });
    if (issue) {
      setError(issue);
      return;
    }

    setSaving(true);
    setError(null);
    try {
      if (column === null) {
        const preparedOptions = selectColumn ? buildColumnOptionsPatch(options) : undefined;
        await createLibraryColumn(base, {
          name: name.trim(),
          column_type: type,
          ...(preparedOptions ? { options: preparedOptions } : {}),
          is_visible: isVisible,
        });
        trackEvent({
          event: "creative_library_column_created",
          role,
          route: pathname,
          column_type: type,
        });
      } else {
        const patch = buildColumnUpdatePatch({
          original: column,
          name,
          isVisible,
          options,
        });
        if (patch === null) {
          onCancel();
          return;
        }
        await updateLibraryColumn(base, column.id, patch);
      }
      await onSaved();
    } catch (err) {
      if (
        column !== null &&
        err instanceof LibraryApiError &&
        err.status === 409 &&
        err.reason === "column_conflict"
      ) {
        await onConflict(column.id, err.message);
        return;
      }
      onAuthError(err);
      setError(err instanceof Error && err.message ? err.message : "Could not save column.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      className="flex flex-col gap-4 rounded-xl border border-border bg-background p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">
          {column ? `Edit "${column.name}"` : "New column"}
        </h3>
        <Button type="button" variant="ghost" size="xs" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
      </div>

      <label className="flex flex-col gap-1 text-xs font-medium">
        Column name
        <Input
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            if (error) setError(null);
          }}
          maxLength={LIBRARY_NAME_MAX}
          disabled={saving}
          placeholder="e.g. Hook angle, Drive link"
          autoComplete="off"
        />
      </label>

      <div className="flex flex-col gap-1 text-xs font-medium">
        <label htmlFor="column-type-select">Column type</label>
        {column ? (
          <div className="flex h-9 items-center rounded-lg border border-border bg-muted/60 px-2.5 text-sm font-normal text-muted-foreground">
            {COLUMN_TYPE_LABELS[column.column_type]} (cannot be changed)
          </div>
        ) : (
          <NativeSelect
            id="column-type-select"
            value={type}
            disabled={saving}
            onChange={(event) => {
              const nextType = event.target.value as LibraryColumnType;
              setType(nextType);
              if (isSelectType(nextType) && options.length === 0) {
                addOption();
              }
              if (error) setError(null);
            }}
            wrapperClassName="w-full"
            className="h-9 w-full rounded-lg border border-input bg-card px-2 text-sm font-normal"
          >
            {LIBRARY_COLUMN_TYPES.map((colType) => (
              <option key={colType} value={colType}>
                {COLUMN_TYPE_LABELS[colType]}
              </option>
            ))}
          </NativeSelect>
        )}
      </div>

      <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
        <input
          type="checkbox"
          checked={isVisible}
          disabled={saving}
          onChange={(event) => setIsVisible(event.target.checked)}
          className="size-3.5 accent-primary"
        />
        Visible in library table
      </label>

      {selectColumn && (
        <div className="flex flex-col gap-2 border-t border-border pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold">Options</span>
            <Button type="button" variant="outline" size="xs" onClick={addOption} disabled={saving}>
              <Plus aria-hidden data-icon="inline-start" />
              Add option
            </Button>
          </div>
          {options.length === 0 && (
            <p className="text-xs text-muted-foreground">Add at least one option.</p>
          )}
          <ul className="flex flex-col gap-2.5">
            {options.map((option, index) => (
              <li
                key={option.key}
                className="flex flex-col gap-2 rounded-lg border border-border bg-card p-2.5"
              >
                <div className="flex items-center gap-2">
                  <Input
                    value={option.label}
                    onChange={(event) => updateOption(option.key, { label: event.target.value })}
                    maxLength={LIBRARY_NAME_MAX}
                    disabled={saving}
                    aria-label={`Option ${index + 1} label`}
                    placeholder="Option label"
                    className="h-8 flex-1 text-xs"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={saving || index === 0}
                    aria-label={`Move option ${option.label || index + 1} up`}
                    onClick={() => shiftOption(index, "up")}
                  >
                    <ArrowUp aria-hidden />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={saving || index === options.length - 1}
                    aria-label={`Move option ${option.label || index + 1} down`}
                    onClick={() => shiftOption(index, "down")}
                  >
                    <ArrowDown aria-hidden />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={saving}
                    aria-label={`Remove option ${option.label || index + 1}`}
                    onClick={() => removeOption(option)}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </div>
                <ColorSwatchPicker
                  label={`Option ${index + 1} color`}
                  value={option.color}
                  disabled={saving}
                  onChange={(next) => updateOption(option.key, { color: next })}
                />
              </li>
            ))}
          </ul>
          {removedSavedCount > 0 && (
            <p role="note" className="text-xs text-amber-800">
              Saving will remove {removedSavedCount} saved{" "}
              {removedSavedCount === 1 ? "option" : "options"} and clear{" "}
              {removedSavedCount === 1 ? "it" : "them"} from ads that use{" "}
              {removedSavedCount === 1 ? "it" : "them"}.
            </p>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={saving}>
          {saving ? "Saving…" : column ? "Save column" : "Create column"}
        </Button>
      </div>
    </form>
  );
}
