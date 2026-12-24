"use client";

import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { captureBrowserException } from "@/instrumentation-client";

export default function WorkspaceSegmentError({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  useEffect(() => {
    const route = typeof window !== "undefined" ? window.location.pathname : undefined;
    captureBrowserException(error, { code: "browser_segment_error", route });
  }, [error]);

  return (
    <div className="flex min-h-[50vh] items-center justify-center p-6">
      <div
        role="alert"
        className="w-full max-w-md rounded-2xl border border-border bg-card p-7 shadow-xs"
      >
        <h1 className="text-xl font-semibold leading-snug text-foreground">
          Unable to load this view
        </h1>
        <p className="mt-2.5 text-sm leading-relaxed text-muted-foreground">
          An unexpected error occurred while displaying this workspace page. Try again to reload it.
        </p>
        <Button type="button" className="mt-5" onClick={() => retry()}>
          Try again
        </Button>
      </div>
    </div>
  );
}
