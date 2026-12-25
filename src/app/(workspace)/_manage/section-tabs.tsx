"use client";

import { useRef, type ReactNode } from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { avatarSource } from "./avatar";

export type SectionTabItem<T extends string> = {
  id: T;
  label: string;
  count?: number;
};

/**
 * Underlined local section navigation (Superhuman Docs / Slite style).
 * Supports Left/Right/Home/End keyboard navigation.
 */
export function SectionTabs<T extends string>({
  label,
  items,
  value,
  onChange,
  idPrefix,
}: {
  label: string;
  items: readonly SectionTabItem<T>[];
  value: T;
  onChange: (next: T) => void;
  idPrefix: string;
}) {
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);

  function moveFocus(nextIndex: number) {
    const item = items[nextIndex];
    if (!item) return;
    onChange(item.id);
    buttonRefs.current[nextIndex]?.focus();
  }

  return (
    <div
      role="tablist"
      aria-label={label}
      className="flex flex-wrap gap-x-5 gap-y-1 border-b border-border"
    >
      {items.map((item, index) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            id={`${idPrefix}-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={`${idPrefix}-panel-${item.id}`}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(item.id)}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight") {
                event.preventDefault();
                moveFocus((index + 1) % items.length);
              } else if (event.key === "ArrowLeft") {
                event.preventDefault();
                moveFocus((index - 1 + items.length) % items.length);
              } else if (event.key === "Home") {
                event.preventDefault();
                moveFocus(0);
              } else if (event.key === "End") {
                event.preventDefault();
                moveFocus(items.length - 1);
              }
            }}
            className={cn(
              "relative -mb-px flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap border-b-2 pb-2.5 pt-1 text-sm font-medium outline-none transition-colors focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {item.label}
            {typeof item.count === "number" && (
              <span
                className={cn(
                  "rounded-full px-1.5 py-0.5 text-[11px] font-medium leading-none tabular-nums",
                  active ? "bg-sidebar-accent text-sidebar-accent-foreground" : "bg-muted text-muted-foreground",
                )}
              >
                {item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Focused accessible centered modal dialog (Contra style) using Radix Dialog. */
export function ModalDialog({
  open,
  onOpenChange,
  title,
  description,
  className,
  preventDismiss = false,
  disableCloseButton = false,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  className?: string;
  preventDismiss?: boolean;
  disableCloseButton?: boolean;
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
            // Capture opener for controlled dialogs without Dialog.Trigger so Escape/close restores focus.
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
          onPointerDownOutside={(event) => {
            if (preventDismiss) event.preventDefault();
          }}
          onEscapeKeyDown={(event) => {
            if (preventDismiss) event.preventDefault();
          }}
          className={cn(
            "fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-border bg-card p-6 text-card-foreground shadow-xl outline-none sm:p-7",
            className,
          )}
        >
          <div className="mb-5 flex items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <DialogPrimitive.Title className="text-lg font-semibold tracking-tight wrap-anywhere">
                {title}
              </DialogPrimitive.Title>
              {description ? (
                <DialogPrimitive.Description className="mt-1 text-sm text-muted-foreground wrap-anywhere">
                  {description}
                </DialogPrimitive.Description>
              ) : (
                <DialogPrimitive.Description className="sr-only">
                  {title}
                </DialogPrimitive.Description>
              )}
            </div>
            <DialogPrimitive.Close
              aria-label="Close dialog"
              disabled={disableCloseButton}
              className="-mr-1 -mt-1 inline-grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
            >
              <X aria-hidden size={16} />
            </DialogPrimitive.Close>
          </div>
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** Compact initials avatar for member and editor rows. */
export function InitialsAvatar({
  name,
  url,
  size = "md",
}: {
  name: string;
  url?: string | null;
  size?: "sm" | "md";
}) {
  const src = url ? avatarSource(url) : null;
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
  const box = size === "sm" ? "size-7 text-[11px]" : "size-9 text-xs";

  return (
    <span
      className={cn(
        "relative grid shrink-0 place-items-center overflow-hidden rounded-full bg-sidebar-accent font-semibold text-sidebar-accent-foreground",
        box,
      )}
    >
      <span aria-hidden="true">{initials || "?"}</span>
      {src && (
        // Private avatars require the browser session cookie.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={src}
          alt=""
          src={src}
          referrerPolicy="no-referrer"
          loading="lazy"
          className="absolute inset-0 size-full object-cover"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      )}
    </span>
  );
}
