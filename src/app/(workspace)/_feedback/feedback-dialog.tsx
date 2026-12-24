"use client";

import { useEffect, useRef, useState } from "react";
import { CheckCircle2, MessageSquare, X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Button } from "@/components/ui/button";
import { trackEvent } from "@/instrumentation-client";
import type { WorkspaceRole } from "@/lib/api/http";
import { cn } from "@/lib/utils";
import {
  FEEDBACK_KIND_HINTS,
  FEEDBACK_KIND_LABELS,
  FEEDBACK_KINDS,
  FEEDBACK_MESSAGE_MAX,
  FEEDBACK_MESSAGE_MIN,
  feedbackCharCount,
  feedbackErrorMessage,
  shouldRestoreFeedbackFocus,
  submitFeedback,
  validateFeedbackDraft,
  type FeedbackKind,
  type FeedbackReceipt,
} from "./feedback.model";

export function FeedbackDialog({
  open,
  onOpenChange,
  workspaceId,
  role,
  route,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: number;
  role: WorkspaceRole;
  route: string;
}) {
  const openerRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const messageRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingErrorFocusRef = useRef(false);

  const [kind, setKind] = useState<FeedbackKind>("bug");
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<FeedbackReceipt | null>(null);

  const charCount = feedbackCharCount(message);
  const tooShort = charCount > 0 && charCount < FEEDBACK_MESSAGE_MIN;
  const tooLong = charCount > FEEDBACK_MESSAGE_MAX;

  function resetAfterSuccess() {
    pendingErrorFocusRef.current = false;
    setReceipt(null);
    setError(null);
    setMessage("");
    setKind("bug");
  }

  function handleOpenChange(next: boolean) {
    if (!next) {
      pendingErrorFocusRef.current = false;
      setError(null);
      if (receipt) resetAfterSuccess();
    }
    onOpenChange(next);
  }

  useEffect(() => {
    if (shouldRestoreFeedbackFocus({ submitting, error, pending: pendingErrorFocusRef.current })) {
      pendingErrorFocusRef.current = false;
      messageRef.current?.focus();
    }
  }, [submitting, error]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;

    const validated = validateFeedbackDraft({ kind, message, route });
    if (validated.kind === "error") {
      setError(validated.message);
      messageRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const saved = await submitFeedback({ workspaceId, input: validated.data });
      setReceipt(saved);
      setMessage("");
      trackEvent({
        event: "feedback_submitted",
        role,
        route,
        kind: validated.data.kind,
      });
    } catch (err) {
      pendingErrorFocusRef.current = true;
      setError(feedbackErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <DialogPrimitive.Root open={open} onOpenChange={handleOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[2px]" />
        <DialogPrimitive.Content
          ref={contentRef}
          onOpenAutoFocus={(event) => {
            const active = document.activeElement;
            if (
              active instanceof HTMLElement &&
              active !== document.body &&
              !contentRef.current?.contains(active)
            ) {
              openerRef.current = active;
            }
            if (!receipt && messageRef.current) {
              event.preventDefault();
              messageRef.current.focus();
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
          className="fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-border bg-card p-5 text-card-foreground shadow-2xl outline-none sm:p-6"
        >
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <DialogPrimitive.Title className="flex items-center gap-2 text-lg font-semibold tracking-tight">
                <MessageSquare aria-hidden className="size-4 shrink-0 text-primary" />
                Send feedback
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-1 text-sm text-muted-foreground">
                Report a bug, suggest a feature, or share feedback about Vayu.
              </DialogPrimitive.Description>
            </div>
            <DialogPrimitive.Close
              aria-label="Close Send feedback"
              className="-mt-0.5 -mr-1 inline-grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X aria-hidden size={16} />
            </DialogPrimitive.Close>
          </div>

          {receipt ? (
            <div role="status" className="mt-5 flex flex-col gap-4">
              <div className="flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50/80 p-4 text-sm text-emerald-950">
                <CheckCircle2 aria-hidden className="mt-0.5 size-5 shrink-0 text-emerald-600" />
                <div className="min-w-0">
                  <p className="font-semibold">Thanks — your feedback was sent.</p>
                  <p className="mt-0.5 text-xs text-emerald-900/80">
                    Saved as {FEEDBACK_KIND_LABELS[receipt.kind].toLowerCase()}.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button type="button" variant="outline" size="sm" onClick={resetAfterSuccess}>
                  Send another
                </Button>
                <Button type="button" size="sm" onClick={() => handleOpenChange(false)}>
                  Done
                </Button>
              </div>
            </div>
          ) : (
            <form onSubmit={(event) => void handleSubmit(event)} className="mt-5 flex flex-col gap-4">
              <fieldset disabled={submitting} className="flex flex-col gap-2">
                <legend className="text-xs font-medium text-foreground">Type</legend>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {FEEDBACK_KINDS.map((option) => {
                    const active = kind === option;
                    return (
                      <label
                        key={option}
                        className={cn(
                          "flex min-w-0 cursor-pointer flex-col gap-0.5 rounded-xl border px-3 py-2 text-left transition-colors focus-within:ring-2 focus-within:ring-ring",
                          active
                            ? "border-primary bg-primary/5 text-foreground"
                            : "border-border bg-background text-muted-foreground hover:bg-muted/40 hover:text-foreground",
                        )}
                      >
                        <input
                          type="radio"
                          name="feedback_kind"
                          value={option}
                          checked={active}
                          onChange={() => {
                            setKind(option);
                            if (error) setError(null);
                          }}
                          className="sr-only"
                        />
                        <span className="text-xs font-semibold text-foreground">
                          {FEEDBACK_KIND_LABELS[option]}
                        </span>
                        <span className="text-[11px] leading-snug text-muted-foreground">
                          {FEEDBACK_KIND_HINTS[option]}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="feedback-message" className="text-xs font-medium text-foreground">
                    Message
                  </label>
                  <span
                    className={cn(
                      "text-[11px] tabular-nums",
                      tooLong
                        ? "font-medium text-destructive"
                        : tooShort
                          ? "text-amber-700"
                          : "text-muted-foreground",
                    )}
                  >
                    {charCount} / {FEEDBACK_MESSAGE_MAX}
                  </span>
                </div>
                <textarea
                  ref={messageRef}
                  id="feedback-message"
                  name="message"
                  rows={5}
                  value={message}
                  disabled={submitting}
                  aria-invalid={tooShort || tooLong || undefined}
                  aria-describedby="feedback-message-hint"
                  placeholder="Tell us what happened or what you'd like to see…"
                  onChange={(event) => {
                    setMessage(event.target.value);
                    if (error) setError(null);
                  }}
                  className="w-full min-w-0 resize-y rounded-xl border border-input bg-background px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
                />
                <p id="feedback-message-hint" className="text-[11px] text-muted-foreground">
                  {FEEDBACK_MESSAGE_MIN}–{FEEDBACK_MESSAGE_MAX} characters. Please don&apos;t include
                  passwords or access tokens.
                </p>
              </div>

              {error && (
                <p
                  role="alert"
                  className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  {error}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={submitting}
                  onClick={() => handleOpenChange(false)}
                >
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={submitting || tooLong}>
                  {submitting ? "Sending…" : "Send feedback"}
                </Button>
              </div>
            </form>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
