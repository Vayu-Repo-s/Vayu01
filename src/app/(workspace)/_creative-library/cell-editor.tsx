"use client";

import { useRef, useState } from "react";
import { Check, ExternalLink, Pencil, Trash2 } from "lucide-react";
import { Popover } from "radix-ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { LibraryCellValue, LibraryColumn } from "@/lib/validation/creative-library";
import { isHttpsUrl } from "@/lib/validation/https-url";
import {
  formatCellValue,
  isValidHexColor,
  MAX_TEXT_CELL_LENGTH,
  normalizeCellInput,
  tagBadgeColors,
} from "./model";

/**
 * Option ID that should receive initial keyboard focus in a select cell editor:
 * the currently selected option (first selected in column order for multi_select),
 * falling back to the first option when empty or missing.
 */
export function initialFocusOptionId(
  column: LibraryColumn,
  value: LibraryCellValue | undefined,
): string | null {
  if (column.options.length === 0) return null;
  if (column.column_type === "single_select") {
    if (typeof value === "string" && column.options.some((opt) => opt.id === value)) {
      return value;
    }
    return column.options[0]?.id ?? null;
  }
  if (column.column_type === "multi_select") {
    if (Array.isArray(value)) {
      const selected = new Set(value);
      const firstSelected = column.options.find((opt) => selected.has(opt.id));
      if (firstSelected) return firstSelected.id;
    }
    return column.options[0]?.id ?? null;
  }
  return null;
}

export function CustomCell({
  adName,
  column,
  value,
  onSave,
}: {
  adName: string;
  column: LibraryColumn;
  value: LibraryCellValue | undefined;
  onSave: (next: LibraryCellValue | null) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);

  const display = formatCellValue(column, value);
  const safeHref =
    column.column_type === "url" && typeof value === "string" && isHttpsUrl(value) ? value : null;

  function renderValuePreview() {
    if (column.column_type === "single_select" && typeof value === "string") {
      const opt = column.options.find((o) => o.id === value);
      if (opt) {
        const badgeStyle = tagBadgeColors(opt.color);
        return (
          <span
            style={badgeStyle ?? undefined}
            className={cn(
              "inline-flex max-w-full items-center rounded-md border px-2 py-0.5 text-xs font-medium",
              !badgeStyle && "border-border bg-secondary text-secondary-foreground",
            )}
          >
            <span className="truncate">{opt.label}</span>
          </span>
        );
      }
    }

    if (column.column_type === "multi_select" && Array.isArray(value) && value.length > 0) {
      const selected = value
        .map((id) => column.options.find((o) => o.id === id))
        .filter((opt): opt is NonNullable<typeof opt> => opt !== undefined);
      if (selected.length > 0) {
        return (
          <span className="flex flex-wrap gap-1">
            {selected.map((opt) => {
              const badgeStyle = tagBadgeColors(opt.color);
              return (
                <span
                  key={opt.id}
                  style={badgeStyle ?? undefined}
                  className={cn(
                    "inline-flex max-w-full items-center rounded-md border px-1.5 py-0.5 text-[11px] font-medium leading-tight",
                    !badgeStyle && "border-border bg-secondary text-secondary-foreground",
                  )}
                >
                  <span className="truncate">{opt.label}</span>
                </span>
              );
            })}
          </span>
        );
      }
    }

    if (safeHref) {
      return (
        <span className="truncate text-primary underline-offset-2 group-hover/cell:underline">
          {display.replace(/^https:\/\//i, "")}
        </span>
      );
    }

    return (
      <span
        className={cn(
          "truncate",
          display === "—" ? "text-muted-foreground" : "text-foreground",
          column.column_type === "number" && "tabular-nums",
        )}
      >
        {display}
      </span>
    );
  }

  return (
    <div className="flex min-w-0 items-center gap-1">
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button
            type="button"
            aria-label={`Edit ${column.name} for ${adName}`}
            onKeyDown={(event) => {
              if (event.repeat && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
              }
            }}
            className="group/cell inline-flex min-h-7 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none data-[state=open]:bg-muted"
          >
            {renderValuePreview()}
            <Pencil
              aria-hidden
              className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/cell:opacity-100 group-focus-visible/cell:opacity-100"
            />
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            ref={contentRef}
            align="start"
            sideOffset={6}
            collisionPadding={12}
            aria-label={`${column.name} editor for ${adName}`}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              const target = contentRef.current?.querySelector<HTMLElement>(
                '[data-initial-focus="true"]',
              );
              const focusEl = target ?? contentRef.current;
              focusEl?.focus();
              if (focusEl instanceof HTMLTextAreaElement) {
                const end = focusEl.value.length;
                focusEl.setSelectionRange(end, end);
                focusEl.scrollTop = focusEl.scrollHeight;
              }
            }}
            className="z-50 max-h-(--radix-popover-content-available-height) w-72 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-xl border border-border bg-popover p-3.5 text-popover-foreground shadow-lg outline-none"
          >
            {open && (
              <CellEditorBody
                column={column}
                initialValue={value}
                onSave={onSave}
                onClose={() => setOpen(false)}
              />
            )}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      {safeHref && (
        <a
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open ${column.name} link for ${adName}`}
          className="inline-grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <ExternalLink aria-hidden className="size-3.5" />
        </a>
      )}
    </div>
  );
}

export function CellEditorBody({
  column,
  initialValue,
  onSave,
  onClose,
}: {
  column: LibraryColumn;
  initialValue: LibraryCellValue | undefined;
  onSave: (next: LibraryCellValue | null) => Promise<void>;
  onClose: () => void;
}) {
  const [textValue, setTextValue] = useState<string>(() => {
    if (column.column_type === "number") return typeof initialValue === "number" ? String(initialValue) : "";
    return typeof initialValue === "string" ? initialValue : "";
  });
  const [multiValue, setMultiValue] = useState<string[]>(() =>
    Array.isArray(initialValue) ? [...initialValue] : [],
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hasValue = initialValue !== undefined;
  const focusOptionId = initialFocusOptionId(column, initialValue);

  async function commit(raw: string | string[] | null) {
    if (saving) return;
    const normalized = normalizeCellInput(column, raw);
    if (normalized.kind === "error") {
      setError(normalized.message);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave(normalized.value);
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Could not save the value.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs font-semibold text-foreground">{column.name}</span>
        {hasValue && (
          <button
            type="button"
            disabled={saving}
            onClick={() => void commit(null)}
            className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-destructive/10 hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50"
          >
            <Trash2 aria-hidden className="size-3" />
            Clear
          </button>
        )}
      </div>

      {column.column_type === "single_select" && (
        <div className="flex flex-col gap-1">
          {column.options.length === 0 ? (
            <p className="text-xs text-muted-foreground">No options configured yet.</p>
          ) : (
            column.options.map((opt) => {
              const selected = initialValue === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-initial-focus={opt.id === focusOptionId ? "true" : undefined}
                  disabled={saving}
                  onKeyDown={(event) => {
                    if (event.repeat && (event.key === "Enter" || event.key === " ")) {
                      event.preventDefault();
                    }
                  }}
                  onClick={() => void commit(opt.id)}
                  className={cn(
                    "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50",
                    selected ? "border-primary bg-accent/60 font-medium" : "border-transparent",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden
                      style={isValidHexColor(opt.color) ? { backgroundColor: opt.color } : undefined}
                      className={cn(
                        "size-2.5 shrink-0 rounded-full",
                        !isValidHexColor(opt.color) && "bg-muted-foreground/40",
                      )}
                    />
                    <span className="truncate">{opt.label}</span>
                  </span>
                  {selected && <Check aria-hidden className="size-3.5 shrink-0 text-primary" />}
                </button>
              );
            })
          )}
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </div>
      )}

      {column.column_type === "multi_select" && (
        <form
          className="flex flex-col gap-2"
          onKeyDown={(event) => {
            if (event.repeat && (event.key === "Enter" || event.key === " ")) {
              event.preventDefault();
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            void commit(multiValue);
          }}
        >
          {column.options.length === 0 ? (
            <p className="text-xs text-muted-foreground">No options configured yet.</p>
          ) : (
            <div className="max-h-52 space-y-1 overflow-y-auto pr-0.5">
              {column.options.map((opt) => {
                const checked = multiValue.includes(opt.id);
                return (
                  <label
                    key={opt.id}
                    className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-muted"
                  >
                    <input
                      type="checkbox"
                      data-initial-focus={opt.id === focusOptionId ? "true" : undefined}
                      checked={checked}
                      disabled={saving}
                      onChange={() =>
                        setMultiValue((current) =>
                          current.includes(opt.id)
                            ? current.filter((id) => id !== opt.id)
                            : [...current, opt.id],
                        )
                      }
                      className="size-3.5 accent-primary"
                    />
                    <span
                      aria-hidden
                      style={isValidHexColor(opt.color) ? { backgroundColor: opt.color } : undefined}
                      className={cn(
                        "size-2.5 shrink-0 rounded-full",
                        !isValidHexColor(opt.color) && "bg-muted-foreground/40",
                      )}
                    />
                    <span className="truncate">{opt.label}</span>
                  </label>
                );
              })}
            </div>
          )}
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <div className="flex items-center justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" size="xs" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" size="xs" disabled={saving}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
      )}

      {(column.column_type === "text" ||
        column.column_type === "number" ||
        column.column_type === "url" ||
        column.column_type === "date") && (
        <form
          className="flex flex-col gap-2.5"
          onKeyDown={(event) => {
            if (
              !(event.target instanceof HTMLTextAreaElement) &&
              event.repeat &&
              (event.key === "Enter" || event.key === " ")
            ) {
              event.preventDefault();
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            void commit(textValue);
          }}
        >
          {column.column_type === "text" ? (
            <textarea
              data-initial-focus="true"
              value={textValue}
              onChange={(event) => {
                setTextValue(event.target.value);
                if (error) setError(null);
              }}
              maxLength={MAX_TEXT_CELL_LENGTH}
              rows={3}
              disabled={saving}
              aria-label={column.name}
              placeholder="Add text…"
              className="w-full min-w-0 resize-y rounded-lg border border-input bg-background px-2.5 py-1.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
            />
          ) : column.column_type === "number" ? (
            <Input
              data-initial-focus="true"
              type="text"
              inputMode="decimal"
              value={textValue}
              onChange={(event) => {
                setTextValue(event.target.value);
                if (error) setError(null);
              }}
              disabled={saving}
              aria-label={column.name}
              placeholder="0"
              autoComplete="off"
            />
          ) : column.column_type === "url" ? (
            <Input
              data-initial-focus="true"
              type="url"
              value={textValue}
              onChange={(event) => {
                setTextValue(event.target.value);
                if (error) setError(null);
              }}
              disabled={saving}
              aria-label={column.name}
              placeholder="https://example.com"
              autoComplete="off"
            />
          ) : (
            <Input
              data-initial-focus="true"
              type="date"
              value={textValue}
              onChange={(event) => {
                setTextValue(event.target.value);
                if (error) setError(null);
              }}
              disabled={saving}
              aria-label={column.name}
            />
          )}
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="xs" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" size="xs" disabled={saving}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
