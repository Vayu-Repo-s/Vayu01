"use client";

import { useState, type ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Popover } from "radix-ui";
import { Button } from "@/components/ui/button";

/**
 * The compact "Filter" button for a screen's filter controls. The controls mount only
 * while the panel is open, so they must read their values from the screen's own state.
 */
export function FilterPopover({
  label,
  active,
  children,
}: {
  /** Names the panel, such as "Filter submissions". */
  label: string;
  /** How many filters differ from their default. */
  active: number;
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button type="button" variant="outline" size="sm">
          <SlidersHorizontal aria-hidden data-icon="inline-start" />
          Filter
          {active > 0 && (
            <span className="rounded-full bg-primary px-1.5 text-[11px] leading-4 font-semibold tabular-nums text-primary-foreground">
              {active}
              <span className="sr-only"> active</span>
            </span>
          )}
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={6}
          collisionPadding={12}
          aria-label={label}
          className="z-50 max-h-(--radix-popover-content-available-height) w-72 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-lg"
        >
          {typeof children === "function" ? children(() => setOpen(false)) : children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
