import {
  FEEDBACK_KINDS,
  FEEDBACK_MESSAGE_MAX,
  FEEDBACK_MESSAGE_MIN,
  feedbackReceiptSchema,
  feedbackSchema,
  type FeedbackInput,
  type FeedbackKind,
  type FeedbackReceipt,
} from "@/lib/validation/feedback";
import { retryWaitSeconds, waitLabel } from "../_manage/model";

export {
  FEEDBACK_KINDS,
  FEEDBACK_MESSAGE_MAX,
  FEEDBACK_MESSAGE_MIN,
  type FeedbackInput,
  type FeedbackKind,
  type FeedbackReceipt,
};

export const FEEDBACK_KIND_LABELS: Record<FeedbackKind, string> = {
  bug: "Bug report",
  feature: "Feature request",
  general: "General feedback",
};

export const FEEDBACK_KIND_HINTS: Record<FeedbackKind, string> = {
  bug: "Something broke or looks wrong",
  feature: "An idea that would help your team",
  general: "Questions, praise, or anything else",
};

export class FeedbackApiError extends Error {
  status: number;
  reason?: string;

  constructor(message: string, status: number, reason?: string) {
    super(message);
    this.name = "FeedbackApiError";
    this.status = status;
    this.reason = reason;
  }
}

/** Matches Postgres char_length(trim(...)) code-point counting. */
export function feedbackCharCount(message: string): number {
  return [...message.trim()].length;
}

export function validateFeedbackDraft(draft: {
  kind: FeedbackKind;
  message: string;
  route?: string | null;
}): { kind: "ok"; data: FeedbackInput } | { kind: "error"; message: string } {
  const parsed = feedbackSchema.safeParse({
    kind: draft.kind,
    message: draft.message,
    route: draft.route ?? null,
  });
  if (parsed.success) return { kind: "ok", data: parsed.data };
  const first = parsed.error.issues[0];
  return {
    kind: "error",
    message: first?.message || "Please check your feedback and try again.",
  };
}

type ErrorBody = {
  error?: {
    code?: string;
    reason?: string;
    message?: string;
    retry_at?: string;
    issues?: { message?: string }[];
  };
};

export const NETWORK_ERROR_MESSAGE = "Could not reach the server. Check your connection and try again.";

export function feedbackErrorMessage(err: unknown): string {
  if (err instanceof FeedbackApiError && err.message) return err.message;
  if (err instanceof TypeError || (err instanceof Error && err.name === "AbortError")) {
    return NETWORK_ERROR_MESSAGE;
  }
  return "Could not send your feedback. Please try again.";
}

export function shouldRestoreFeedbackFocus({
  submitting,
  error,
  pending,
}: {
  submitting: boolean;
  error: string | null;
  pending: boolean;
}): boolean {
  return !submitting && error !== null && pending;
}

export function parseFeedbackError(
  status: number,
  body: unknown,
  retryAfter: string | null,
  now = Date.now(),
): string {
  const err =
    body && typeof body === "object" && "error" in body
      ? (body as ErrorBody).error
      : undefined;
  if (status === 401) return "Your session expired. Sign in again.";
  if (status === 403) return "You no longer have access to this workspace.";
  if (status === 429 && err?.reason === "feedback_throttled") {
    const wait = retryWaitSeconds({ retryAfter, retryAt: err.retry_at, now });
    return wait === null
      ? "You've sent a lot of feedback. Wait a few minutes and try again."
      : `You've sent a lot of feedback. Try again in ${waitLabel(wait)}.`;
  }
  const issueMessage = err?.issues?.[0]?.message;
  if (issueMessage) return issueMessage;
  if (err?.message) return err.message;
  return "Could not send your feedback. Please try again.";
}

export async function submitFeedback({
  workspaceId,
  input,
  signal,
}: {
  workspaceId: number;
  input: FeedbackInput;
  signal?: AbortSignal;
}): Promise<FeedbackReceipt> {
  const response = await fetch(`/api/workspaces/${workspaceId}/feedback`, {
    method: "POST",
    signal,
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const reason =
      body &&
      typeof body === "object" &&
      "error" in body &&
      body.error &&
      typeof body.error === "object" &&
      "reason" in body.error &&
      typeof body.error.reason === "string"
        ? body.error.reason
        : undefined;
    throw new FeedbackApiError(
      parseFeedbackError(response.status, body, response.headers.get("Retry-After")),
      response.status,
      reason,
    );
  }
  const receipt = feedbackReceiptSchema.safeParse(body);
  if (!receipt.success) {
    throw new FeedbackApiError("Could not confirm your feedback was saved.", response.status);
  }
  return receipt.data;
}
