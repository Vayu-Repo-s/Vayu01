"use client";

import Link from "next/link";
import { ArrowRight, Check, Compass, RotateCcw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  allowedWalkthroughSteps,
  walkthroughStepMeta,
  type Walkthrough,
  type WalkthroughStep,
} from "./walkthrough.model";

export function WalkthroughBanner({
  walkthrough,
  busy,
  error,
  onToggleStep,
  onDismiss,
  onRestart,
}: {
  walkthrough: Walkthrough;
  busy: boolean;
  error: string | null;
  onToggleStep: (step: WalkthroughStep) => void;
  onDismiss: () => void;
  onRestart: () => void;
}) {
  if (walkthrough.status !== "active") return null;

  const steps = allowedWalkthroughSteps(walkthrough);
  const doneSet = new Set<string>(walkthrough.completed_steps);
  const doneCount = steps.filter((step) => doneSet.has(step)).length;
  const pct = steps.length > 0 ? Math.round((doneCount / steps.length) * 100) : 0;

  return (
    <section
      id="workspace-walkthrough"
      aria-label="Getting started walkthrough"
      className="rounded-2xl border border-border bg-card p-4 shadow-xs sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Compass aria-hidden className="size-4 shrink-0 text-primary" />
            <h3 className="text-sm font-semibold tracking-tight text-foreground">
              Getting started
            </h3>
            <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium tabular-nums text-secondary-foreground">
              {doneCount} / {steps.length} done
            </span>
          </div>
          <div
            aria-hidden
            className="mt-2.5 h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-secondary"
          >
            <div
              className="h-full rounded-full bg-primary transition-all duration-300"
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {doneCount > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={onRestart}
            >
              <RotateCcw aria-hidden data-icon="inline-start" />
              Restart
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={busy}
            onClick={onDismiss}
          >
            <X aria-hidden data-icon="inline-start" />
            Dismiss
          </Button>
        </div>
      </div>

      {error && (
        <p role="alert" className="mt-3 text-xs text-destructive">
          {error}
        </p>
      )}

      <ol
        className={cn(
          "mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2",
          steps.length >= 4 ? "lg:grid-cols-4" : "lg:grid-cols-3",
        )}
      >
        {steps.map((step) => {
          const meta = walkthroughStepMeta(walkthrough.role, step);
          const done = doneSet.has(step);
          return (
            <li
              key={step}
              className={cn(
                "flex min-w-0 flex-col justify-between gap-3 rounded-xl border p-3 transition-colors",
                done
                  ? "border-emerald-200 bg-emerald-50/40"
                  : "border-border bg-background",
              )}
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <button
                  type="button"
                  aria-pressed={done}
                  aria-label={done ? `Mark ${meta.title} incomplete` : `Mark ${meta.title} done`}
                  disabled={busy}
                  onClick={() => onToggleStep(step)}
                  className={cn(
                    "mt-0.5 inline-grid size-5 shrink-0 cursor-pointer place-items-center rounded-full border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                    done
                      ? "border-emerald-600 bg-emerald-600 text-white"
                      : "border-border bg-card text-transparent hover:border-primary",
                  )}
                >
                  <Check aria-hidden className="size-3" strokeWidth={2.75} />
                </button>
                <div className="min-w-0 flex-1">
                  <p
                    className={cn(
                      "text-xs font-semibold leading-snug wrap-anywhere",
                      done ? "text-emerald-950 line-through decoration-emerald-600/60" : "text-foreground",
                    )}
                  >
                    {meta.title}
                  </p>
                  <p className="mt-1 text-[11.5px] leading-snug text-muted-foreground">
                    {meta.description}
                  </p>
                </div>
              </div>
              <Link
                href={meta.href}
                className="inline-flex w-fit items-center gap-1 rounded-md text-xs font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                {meta.actionLabel}
                <ArrowRight aria-hidden className="size-3 shrink-0" />
              </Link>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
