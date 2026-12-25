import { z } from "zod";
import { workspaceVerificationGate } from "../workspace-guard.model";

const access = z.enum(["full", "paused"]);
const managerSchema = z.object({
  enabled: z.literal(true),
  access,
  status: z.enum(["trialing", "active", "past_due", "cancelled", "expired"]).nullable(),
  trial_source: z.enum(["standard", "promo"]).nullable().optional(),
  trial_ends_at: z.string().nullable(),
  current_period_end: z.string().nullable(),
  cancel_at_period_end: z.boolean(),
  can_manage: z.literal(true),
  can_subscribe: z.boolean(),
  has_portal: z.boolean(),
  billed_in_other_workspace: z.boolean(),
});

export type ManagerBilling = z.infer<typeof managerSchema>;
export type VisiblePlan = ManagerBilling & { status: NonNullable<ManagerBilling["status"]> };
export type BillingState =
  | { kind: "hidden" }
  | { kind: "editor"; access: z.infer<typeof access> }
  | { kind: "manager"; plan: VisiblePlan };

export function parseBilling(value: unknown, canManage: boolean): BillingState {
  const summary = z.object({ enabled: z.boolean(), access }).parse(value);
  if (!summary.enabled) return { kind: "hidden" };
  if (!canManage) return { kind: "editor", access: summary.access };
  const plan = managerSchema.parse(value);
  return plan.status === null ? { kind: "hidden" } : { kind: "manager", plan: { ...plan, status: plan.status } };
}

export async function fetchBilling(workspaceId: number, canManage: boolean, signal: AbortSignal) {
  const response = await fetch(`/api/workspaces/${workspaceId}/billing`, {
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  });
  if (!response.ok) throw new Error("Could not check the workspace plan.");
  return parseBilling(await response.json(), canManage);
}

export function formatBillingDate(value: string | null) {
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp)
    ? new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(timestamp)
    : null;
}

const PROMO_BANNER_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

export function isPromoTrial(plan: Pick<VisiblePlan, "status" | "trial_source">): boolean {
  return plan.status === "trialing" && plan.trial_source === "promo";
}

/** Promo free-access users only see the top countdown banner in their final 14 days. */
export function shouldShowTrialBanner(plan: VisiblePlan, now: number): boolean {
  if (plan.status !== "trialing") return false;
  if (!isPromoTrial(plan)) return true;
  const remaining = (plan.trial_ends_at && now ? Date.parse(plan.trial_ends_at) : NaN) - now;
  return Number.isFinite(remaining) && remaining <= PROMO_BANNER_WINDOW_MS;
}

export function trialTimeLeft(value: string | null, now: number) {
  const remaining = (value && now ? Date.parse(value) : NaN) - now;
  if (!Number.isFinite(remaining)) return null;
  if (remaining <= 0) return "Trial ended";
  if (remaining < 3_600_000) return "Less than an hour left";
  const hours = Math.ceil(remaining / 3_600_000);
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} left`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"} left`;
}

export type PlanAction = "checkout" | "portal";

export function planAction(plan: VisiblePlan): PlanAction | null {
  if (plan.status === "cancelled" && plan.access === "paused") return "checkout";
  if (plan.status === "active" || plan.status === "cancelled" || plan.status === "past_due") return plan.has_portal ? "portal" : null;
  return "checkout";
}

export type CheckoutReturn = "none" | "incomplete" | "confirm";

export function readCheckoutReturn(params: Pick<URLSearchParams, "get">): CheckoutReturn {
  if (params.get("billing") !== "returned") return "none";
  // The query can hint at an incomplete payment. Only the API confirms a subscription.
  const status = params.get("status")?.toLowerCase();
  return status === "failed" || status === "cancelled" || status === "expired" ? "incomplete" : "confirm";
}

type PaymentResult =
  | { kind: "redirect"; url: string }
  | { kind: "already_subscribed" }
  | { kind: "error"; message: string };

export async function openPaymentPage(
  workspaceId: number,
  action: PlanAction,
  signal: AbortSignal,
): Promise<PaymentResult> {
  try {
    const verified = await workspaceVerificationGate.waitUntilVerified(signal);
    if (!verified) {
      return { kind: "error", message: "Could not verify your active workspace. Reload to continue." };
    }
    const response = await fetch(`/api/workspaces/${workspaceId}/billing/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal,
    });
    const body = await response.json().catch(() => null);
    if (response.ok) {
      const value = body?.[action === "checkout" ? "checkout_url" : "portal_url"];
      let url: URL | null = null;
      if (typeof value === "string" && /^https:\/\/[^/\s]/i.test(value)) {
        try {
          url = new URL(value);
        } catch {
          // A malformed provider response must never navigate the browser.
        }
      }
      if (url?.protocol === "https:" && !url.username && !url.password) {
        return { kind: "redirect", url: url.href };
      }
      return { kind: "error", message: "The payment page could not be opened. Please try again." };
    }

    if (response.status === 409 && body?.error?.reason === "already_subscribed" && action === "checkout") {
      return { kind: "already_subscribed" };
    }
    const message = {
      403: "Only the workspace owner can manage billing.",
      404: "Billing is currently unavailable for this workspace.",
      409: action === "portal" ? "There is no subscription to manage here." : "This workspace does not need a subscription.",
      502: "The payment provider is temporarily unavailable. Please try again.",
      503: "Billing is temporarily unavailable. Please try again later.",
    }[response.status] ?? "Could not open the payment page. Please try again.";
    return { kind: "error", message };
  } catch {
    return { kind: "error", message: "Could not reach the server. Check your connection and try again." };
  }
}

function waitForNextCheck(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(finish, 2_000);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function confirmSubscription(
  read: (signal: AbortSignal) => Promise<BillingState>,
  signal: AbortSignal,
) {
  for (let attempt = 0; attempt < 10; attempt++) {
    await waitForNextCheck(signal);
    if (signal.aborted) return "cancelled";
    const state = await read(signal).catch(() => null);
    if (signal.aborted) return "cancelled";
    if (state?.kind === "hidden") return "hidden";
    if (state?.kind === "manager" && state.plan.status === "active") return "confirmed";
  }
  return "timeout";
}
