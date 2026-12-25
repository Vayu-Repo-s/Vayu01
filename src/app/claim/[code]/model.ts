import type { PromoUnavailableReason } from "@/lib/promo/code";

export type ClaimedPromoState =
  | { kind: "none" }
  | { kind: "available"; freeDays: number }
  | { kind: "unavailable"; reason: PromoUnavailableReason }
  | { kind: "throttled" }
  | { kind: "error" };

export function formatPromoDuration(freeDays: number): string {
  if (freeDays === 365) return "12 months free Vayu Cloud";
  if (freeDays === 1) return "1 day free Vayu Cloud";
  return `${freeDays} days free Vayu Cloud`;
}

export function promoUnavailableCopy(reason: PromoUnavailableReason): string {
  switch (reason) {
    case "expired":
      return "This invite link has expired.";
    case "exhausted":
      return "This invite has already been used.";
    case "revoked":
      return "This invite is no longer available.";
    case "invalid":
      return "This invite link isn't valid.";
  }
}

export function claimNextPath(code: string, signedIn: boolean): string {
  if (signedIn) return "/onboarding";
  return `/login?next=/claim/${encodeURIComponent(code)}`;
}

export type ClaimPromoResult =
  | { kind: "ok"; freeDays: number }
  | { kind: "unavailable"; reason: PromoUnavailableReason; message: string }
  | { kind: "throttled"; message: string }
  | { kind: "error"; message: string };

function parseUnavailableReason(value: unknown): PromoUnavailableReason {
  if (value === "expired" || value === "exhausted" || value === "revoked" || value === "invalid") {
    return value;
  }
  return "invalid";
}

function formatRetryWait(seconds: unknown): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return "Too many invite attempts. Please wait a few minutes and try again.";
  }
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return `Too many invite attempts. Please try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
}

export async function claimPromoCode(code: string, signal: AbortSignal): Promise<ClaimPromoResult> {
  try {
    const response = await fetch("/api/promo/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
      signal,
    });
    const body = (await response.json().catch(() => null)) as {
      free_days?: unknown;
      error?: { reason?: unknown; message?: unknown; retry_after_seconds?: unknown };
    } | null;

    if (response.ok) {
      const freeDays = body?.free_days;
      if (typeof freeDays === "number" && Number.isInteger(freeDays) && freeDays > 0) {
        return { kind: "ok", freeDays };
      }
      return { kind: "error", message: "Could not apply this invite. Please try again." };
    }

    if (response.status === 404) {
      return { kind: "unavailable", reason: "invalid", message: promoUnavailableCopy("invalid") };
    }

    if (response.status === 409) {
      const reason = parseUnavailableReason(body?.error?.reason);
      return { kind: "unavailable", reason, message: promoUnavailableCopy(reason) };
    }

    if (response.status === 429) {
      const retryHeader = response.headers.get("Retry-After");
      const retrySeconds =
        typeof body?.error?.retry_after_seconds === "number"
          ? body.error.retry_after_seconds
          : retryHeader !== null && /^\d+$/.test(retryHeader)
            ? Number(retryHeader)
            : undefined;
      return { kind: "throttled", message: formatRetryWait(retrySeconds) };
    }

    return { kind: "error", message: "Could not check this invite right now. Please try again." };
  } catch {
    return { kind: "error", message: "Could not reach the server. Check your connection and try again." };
  }
}

export async function clearClaimedPromo(
  signal: AbortSignal,
): Promise<{ kind: "ok" } | { kind: "error"; message: string }> {
  try {
    const response = await fetch("/api/promo/claim", {
      method: "DELETE",
      signal,
    });
    if (response.ok) return { kind: "ok" };
    return { kind: "error", message: "Could not remove this invite right now. Please try again." };
  } catch {
    return { kind: "error", message: "Could not reach the server. Check your connection and try again." };
  }
}
