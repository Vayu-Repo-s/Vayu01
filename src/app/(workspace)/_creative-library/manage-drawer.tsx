"use client";

import { useRef, type ReactNode } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { COLOR_SWATCHES, isValidHexColor } from "./model";

/** Right-side accessible drawer on desktop, full-height sheet on mobile (Radix Dialog). */
export function LibraryDrawer({
  open,
  onOpenChange,
  title,
  description,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
}) {
  const openerRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/30 backdrop-blur-[2px]" />
        <DialogPrimitive.Content
          ref={contentRef}
          onOpenAutoFocus={() => {
            const active = document.activeElement;
            if (
              active instanceof HTMLElement &&
              active !== document.body &&
              !contentRef.current?.contains(active)
            ) {
              openerRef.current = active;
            }
          }}
          onCloseAutoFocus={(event) => {
            const opener = openerRef.current;
            openerRef.current = null;
            if (opener && opener.isConnected) {
              event.preventDefault();
              opener.focus();
            }
          }}
          className="fixed inset-y-0 right-0 z-50 flex w-full max-w-lg flex-col border-l border-border bg-card text-card-foreground shadow-2xl outline-none"
        >
          <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4 sm:px-6">
            <div className="min-w-0 flex-1">
              <DialogPrimitive.Title className="text-lg font-semibold tracking-tight">
                {title}
              </DialogPrimitive.Title>
              {description ? (
                <DialogPrimitive.Description className="mt-1 text-sm text-muted-foreground">
                  {description}
                </DialogPrimitive.Description>
              ) : (
                <DialogPrimitive.Description className="sr-only">
                  {title}
                </DialogPrimitive.Description>
              )}
            </div>
            <DialogPrimitive.Close
              aria-label={`Close ${title}`}
              className="-mr-1 -mt-0.5 inline-grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X aria-hidden size={16} />
            </DialogPrimitive.Close>
          </div>
          <div className="flex-1 overflow-y-auto px-5 py-5 sm:px-6">{children}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** Accessible #RRGGBB swatch picker with neutral clear option and native color input. */
export function ColorSwatchPicker({
  value,
  onChange,
  label,
  disabled = false,
}: {
  value: string | null;
  onChange: (next: string | null) => void;
  label: string;
  disabled?: boolean;
}) {
  const customValue = isValidHexColor(value) ? value : "#f8532e";
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        disabled={disabled}
        aria-pressed={value === null || value === ""}
        aria-label="No color"
        title="No color"
        onClick={() => onChange(null)}
        className={cn(
          "inline-flex h-6 cursor-pointer items-center justify-center rounded-full border border-border bg-background px-2 text-[11px] font-medium text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
          (value === null || value === "") && "border-foreground text-foreground ring-1 ring-foreground/20",
        )}
      >
        None
      </button>
      {COLOR_SWATCHES.map((swatch) => {
        const active = value?.toLowerCase() === swatch.toLowerCase();
        return (
          <button
            key={swatch}
            type="button"
            disabled={disabled}
            aria-label={`Color ${swatch}`}
            aria-pressed={active}
            title={swatch}
            onClick={() => onChange(swatch)}
            style={{ backgroundColor: swatch }}
            className={cn(
              "size-6 cursor-pointer rounded-full border border-black/15 outline-none transition-transform hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 disabled:opacity-50",
              active && "ring-2 ring-foreground ring-offset-2 ring-offset-card",
            )}
          />
        );
      })}
      <label
        className="relative inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-border bg-background px-2 text-[11px] font-medium text-muted-foreground hover:text-foreground focus-within:ring-2 focus-within:ring-ring"
        title="Pick custom color"
      >
        <input
          type="color"
          aria-label={`Custom ${label.toLowerCase()}`}
          disabled={disabled}
          value={customValue}
          onChange={(event) => onChange(event.target.value)}
          className="size-3.5 cursor-pointer border-0 bg-transparent p-0"
        />
        <span>{isValidHexColor(value) ? value.toUpperCase() : "Hex"}</span>
      </label>
    </div>
  );
}
