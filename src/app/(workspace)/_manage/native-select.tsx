import type { ComponentProps } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Native `<select>` with a chevron inset from the right edge. Forced-colors mode
 * gets the system arrow back, so the control stays recognisable there.
 */
export function NativeSelect({
  className,
  wrapperClassName,
  ...props
}: ComponentProps<"select"> & { wrapperClassName?: string }) {
  return (
    <span className={cn("relative inline-flex min-w-0 max-w-full", wrapperClassName)}>
      <select
        {...props}
        className={cn(
          "peer min-w-0 grow cursor-pointer pl-2.5 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default",
          className,
          "appearance-none pr-8 forced-colors:appearance-auto forced-colors:pr-2 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid",
        )}
      />
      <ChevronDown
        aria-hidden="true"
        size={14}
        className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground peer-disabled:opacity-50 forced-colors:hidden"
      />
    </span>
  );
}
