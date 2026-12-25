"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog } from "radix-ui";
import type { WorkspaceRole } from "@/lib/api/http";
import { SelfServeForm } from "../../onboarding/self-serve";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { beginRequest, scheduleCancellable, type ActiveRequest } from "@/lib/request-lifecycle";
import { cn } from "@/lib/utils";
import {
  confirmSubscription,
  fetchBilling,
  formatBillingDate,
  isPromoTrial,
  openPaymentPage,
  planAction,
  readCheckoutReturn,
  shouldShowTrialBanner,
  trialTimeLeft,
  type BillingState,
  type CheckoutReturn,
  type PlanAction,
  type VisiblePlan,
} from "./model";

import { watchBillingRefresh, WORKSPACE_PAUSED } from "./refresh";

const BillingContext = createContext<{
  state: BillingState | null;
  workspaceId: number;
  role: WorkspaceRole;
  failed: boolean;
  retry: () => void;
  refresh: (signal: AbortSignal) => Promise<BillingState>;
} | null>(null);

export function WorkspaceBilling({
  workspaceId,
  role,
  className,
  children,
}: {
  workspaceId: number;
  role: WorkspaceRole;
  className?: string;
  children: ReactNode;
}) {
  const [state, setState] = useState<BillingState | null>(null);
  const [failed, setFailed] = useState(false);
  const retryRef = useRef<() => void>(() => {});
  const latest = useRef(0);
  const canManage = role !== "editor";
  const refresh = useCallback(async (signal: AbortSignal) => {
    const revision = ++latest.current;
    try {
      const next = await fetchBilling(workspaceId, canManage, signal);
      if (!signal.aborted && revision === latest.current) {
        setState(next);
        setFailed(false);
      }
      return next;
    } catch (error) {
      if (!signal.aborted && revision === latest.current) setFailed(true);
      throw error;
    }
  }, [workspaceId, canManage]);

  useEffect(() => {
    const watch = watchBillingRefresh(window, workspaceId, role === "owner", refresh);
    retryRef.current = watch.retry;
    return watch.dispose;
  }, [refresh, role, workspaceId]);

  return (
    <BillingContext.Provider value={{ state, workspaceId, role, failed, refresh, retry: () => retryRef.current() }}>
      <main className={className}>{children}</main>
    </BillingContext.Provider>
  );
}

const features = [
  ["Unlimited workspaces & editors", "add your whole team with zero per-seat fees."],
  ["Meta Ads API sync + CSV import", "automated ad metrics, attribution, and creative thumbnails."],
  ["AI auto-classification", "automatically match ad sets to editors and products with AI."],
  ["Managed hosting & updates", "zero Docker or DB maintenance on app.vayuagents.com."],
];

export function PlanCard({
  plan,
  workspaceId,
  hideActions = false,
  incomplete = false,
}: {
  plan: VisiblePlan;
  workspaceId: number;
  hideActions?: boolean;
  incomplete?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [usePortal, setUsePortal] = useState(false);
  const request = useRef<ActiveRequest | null>(null);
  const action = usePortal ? (plan.has_portal ? "portal" : null) : planAction(plan);
  const askOwner = action === "checkout" && !plan.can_subscribe;
  const canRetry = !hideActions && action === "checkout" && !askOwner;
  const coveredOwner = plan.billed_in_other_workspace && plan.can_subscribe;
  const paidCoveredOwner =
    coveredOwner &&
    (plan.status === "active" ||
      plan.status === "past_due" ||
      (plan.status === "cancelled" && plan.access === "full"));
  const secondOwnerNote = !plan.has_portal && (plan.status === "active" || plan.status === "past_due");
  const promoFreeAccess = isPromoTrial(plan) && plan.access === "full";
  const promoEnd = promoFreeAccess ? formatBillingDate(plan.trial_ends_at) : null;

  useEffect(() => () => request.current?.abort(), []);

  async function openPage(target: PlanAction) {
    if (request.current) return;
    const active = beginRequest();
    request.current = active;
    setPending(true);
    setError(null);
    try {
      const result = await openPaymentPage(workspaceId, target, active.signal);
      if (active.signal.aborted) return;
      if (result.kind === "redirect") {
        window.location.assign(result.url);
      } else if (result.kind === "already_subscribed") {
        setUsePortal(true);
        setError(plan.has_portal
          ? "A subscription already exists. Open Manage subscription to update it."
          : "A subscription already exists. Open Billing in the workspace where it was purchased, or refresh this page to check again.");
      } else {
        setError(result.message);
      }
    } finally {
      active.finish();
      request.current = null;
      if (!active.signal.aborted) setPending(false);
    }
  }

  return (
    <div className="min-w-0 space-y-4 rounded-xl border bg-card p-4 text-card-foreground sm:p-5">
      <div className="space-y-1">
        <h3 className="text-base font-semibold">
          {promoFreeAccess ? "Vayu Cloud — Free access" : "Vayu Cloud — $29 / month"}
        </h3>
        <p className="text-sm text-muted-foreground">
          {promoFreeAccess
            ? promoEnd
              ? `Free until ${promoEnd} — no credit card needed.`
              : "Free access — no credit card needed."
            : "Flat monthly plan. Unlimited access. Cancel anytime."}
        </p>
      </div>
      {plan.status === "trialing" && plan.access === "full" && !promoFreeAccess && (
        <Badge variant="secondary" className="h-auto max-w-full whitespace-normal text-left">
          3-day free trial · Unlimited access · No credit card required
        </Badge>
      )}
      <ul className="list-disc space-y-2 ps-5 text-sm wrap-anywhere">
        {features.map(([title, detail]) => (
          <li key={title}><strong>{title}</strong> — {detail}</li>
        ))}
      </ul>
      {plan.billed_in_other_workspace && (
        <p className="text-sm text-muted-foreground">
          This workspace is covered by the plan for another workspace under the same account.
          {paidCoveredOwner && (
            <>
              {" Open Settings → Billing in the workspace that holds the plan to manage or renew your subscription."}
              {secondOwnerNote && " If another owner pays for the plan, ask them to update it there."}
            </>
          )}
        </p>
      )}
      {plan.status === "past_due" && !plan.has_portal && !paidCoveredOwner && (
        <p className="text-sm text-muted-foreground">Ask the person who pays for the plan to update their payment method.</p>
      )}
      {incomplete && (
        <p role="status" className="text-sm">
          {canRetry ? "Payment wasn't completed. You can try again below." : "Payment wasn't completed."}
        </p>
      )}
      {!hideActions && error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!hideActions && askOwner && (
        <p className="text-sm text-muted-foreground">Only the workspace owner can upgrade. Ask them to open Settings → Billing.</p>
      )}
      {!hideActions && action && !askOwner && (
        <div className="space-y-2">
          {promoFreeAccess && action === "checkout" && (
            <p className="text-xs text-muted-foreground">
              Subscribing now starts $29/mo billing immediately and does not add onto your remaining free days.
            </p>
          )}
          <Button type="button" disabled={pending} onClick={() => void openPage(action)} className="w-full sm:w-auto">
            {pending
              ? "Opening…"
              : action === "portal"
                ? "Manage subscription"
                : promoFreeAccess
                  ? "Subscribe now ($29/mo)"
                  : "Upgrade for $29/mo"}
          </Button>
        </div>
      )}
    </div>
  );
}

export function BillingNotice({
  state,
  workspaceId,
  className,
  now,
  onSettings = false,
  checkoutReturn = "none",
}: {
  state: BillingState | null;
  workspaceId: number;
  className?: string;
  now: number;
  onSettings?: boolean;
  checkoutReturn?: CheckoutReturn;
}) {
  if (!state || state.kind === "hidden") return null;
  if (state.kind === "editor") {
    return state.access === "paused" ? (
      <div className={cn("rounded-xl border bg-card px-4 py-3 text-sm", className)}>{WORKSPACE_PAUSED}</div>
    ) : null;
  }

  const { plan } = state;
  const hideActions = isConfirmingSubscription(checkoutReturn, plan);
  if (plan.access === "paused") {
    return (
      <section className={cn("min-w-0 space-y-4 rounded-xl border bg-muted/50 p-4 sm:p-5", className)}>
        <div className="space-y-1">
          <h2 className="font-semibold">This workspace is paused</h2>
          <p className="text-sm text-muted-foreground">Your data is safe. You can view it while the workspace is read-only.</p>
        </div>
        {!onSettings && <PlanCard plan={plan} workspaceId={workspaceId} hideActions={hideActions} />}
      </section>
    );
  }

  if (!shouldShowTrialBanner(plan, now)) return null;
  const remaining = trialTimeLeft(plan.trial_ends_at, now);
  const promo = isPromoTrial(plan);
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border bg-card px-4 py-3 text-sm", className)}>
      <p><strong>{promo ? "Vayu Cloud free access" : "Free trial"}</strong>{remaining && ` · ${remaining}`}</p>
      {!hideActions && plan.can_subscribe && (
        <Button asChild size="sm" variant="outline">
          <Link href="/settings#billing">{promo ? "View plan" : "Upgrade ($29/mo)"}</Link>
        </Button>
      )}
    </div>
  );
}

export function WorkspaceBillingNotice({ className }: { className?: string }) {
  const billing = useContext(BillingContext);
  const onSettings = usePathname() === "/settings";
  const checkoutReturn = readCheckoutReturn(useSearchParams());
  const [now, setNow] = useState(0);
  const trialing = billing?.state?.kind === "manager" && billing.state.plan.status === "trialing";
  useEffect(() => {
    if (!trialing) return;
    const initial = setTimeout(() => setNow(Date.now()), 0);
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => {
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, [trialing]);

  return billing && <BillingNotice {...billing} className={className} now={now} onSettings={onSettings} checkoutReturn={checkoutReturn} />;
}

export function BillingSettings() {
  const billing = useContext(BillingContext);
  const checkoutReturn = readCheckoutReturn(useSearchParams());
  if (!billing || billing.role === "editor") return null;
  const { state } = billing;
  return (
    <>
      <NewWorkspaceDialog role={billing.role} onBillingRequired={billing.retry} />
      {billing.failed && !state && (
        <div id="billing" role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          <span>Could not check the workspace plan.</span>
          <Button type="button" variant="outline" size="sm" onClick={billing.retry}>Retry billing status</Button>
        </div>
      )}
      {state?.kind === "manager" && (
        <BillingSection
          workspaceId={billing.workspaceId}
          plan={state.plan}
          key={checkoutReturn}
          checkoutReturn={checkoutReturn}
          refresh={billing.refresh}
        />
      )}
    </>
  );
}

export function NewWorkspaceDialog({ role, onBillingRequired }: {
  role: WorkspaceRole;
  onBillingRequired?: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  if (role !== "owner") return null;
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <Button type="button" variant="outline" className="self-start">New workspace</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <Dialog.Content
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            inputRef.current?.focus();
          }}
          className="fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 space-y-4 overflow-y-auto rounded-xl border bg-card p-5 text-card-foreground shadow-lg"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Dialog.Title className="text-lg font-semibold">New workspace</Dialog.Title>
            <Dialog.Close asChild><Button type="button" size="sm" variant="ghost">Close</Button></Dialog.Close>
          </div>
          <Dialog.Description className="text-sm text-muted-foreground">Name your workspace to get started.</Dialog.Description>
          <SelfServeForm inputRef={inputRef} onBillingRequired={onBillingRequired} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function isConfirmingSubscription(checkoutReturn: CheckoutReturn, plan: VisiblePlan) {
  return checkoutReturn === "confirm" && plan.status !== "active";
}

export function BillingSection({
  workspaceId,
  plan,
  checkoutReturn,
  refresh,
}: {
  workspaceId: number;
  plan: VisiblePlan;
  checkoutReturn: CheckoutReturn;
  refresh: (signal: AbortSignal) => Promise<BillingState>;
}) {
  const [attempt, setAttempt] = useState(0);
  const [timedOutAttempt, setTimedOutAttempt] = useState<number | null>(null);
  const section = useRef<HTMLElement>(null);
  const confirming = isConfirmingSubscription(checkoutReturn, plan);
  const timedOut = attempt === timedOutAttempt;
  const incomplete = checkoutReturn === "incomplete" && plan.status !== "active";
  const returnMessage = plan.status === "active"
    ? "Your subscription is active."
    : timedOut ? "We haven’t confirmed your subscription yet." : "Confirming your subscription…";

  useEffect(() => {
    const target = section.current;
    if (!target || window.location.hash !== "#billing") return;

    // The Meta accounts panel above Billing can expand after its request resolves.
    let frame = 0;
    function alignSection() {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        if (window.location.hash === "#billing") target?.scrollIntoView({ block: "start" });
      });
    }
    alignSection();
    const observer = new ResizeObserver(alignSection);
    if (target.parentElement) observer.observe(target.parentElement);
    const events = ["wheel", "touchstart", "pointerdown", "keydown", "hashchange"];
    const timeout = window.setTimeout(stop, 10_000);
    function stop() {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
      for (const event of events) window.removeEventListener(event, stop);
    }
    for (const event of events) window.addEventListener(event, stop);
    return stop;
  }, []);

  useEffect(() => {
    if (!confirming || timedOut) return;
    return scheduleCancellable((signal) => confirmSubscription(refresh, signal), {
      onSuccess: (result) => {
        if (result === "timeout") setTimedOutAttempt(attempt);
      },
      onError: () => setTimedOutAttempt(attempt),
    });
  }, [attempt, confirming, refresh, timedOut]);

  const trialEnd = formatBillingDate(plan.trial_ends_at);
  const periodEnd = formatBillingDate(plan.current_period_end);
  const cancelling = (plan.status === "cancelled" && plan.access === "full")
    || (plan.status === "active" && plan.cancel_at_period_end);
  const promo = isPromoTrial(plan);
  const status = cancelling ? (periodEnd ? `Cancels on ${periodEnd}` : "Cancelled") : {
    active: "Active",
    cancelled: "Cancelled",
    expired: "Trial ended",
    past_due: "Past due",
    trialing: promo ? "Free access" : "Free trial",
  }[plan.status];

  return (
    <section ref={section} id="billing" aria-labelledby="billing-title" className="min-w-0 scroll-mt-6 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="billing-title" className="text-lg font-semibold">Billing</h2>
        <Badge variant="secondary">{status}</Badge>
      </div>
      {plan.status === "trialing" && trialEnd && (
        <p className="text-sm text-muted-foreground">
          {promo ? `Free until ${trialEnd} — no credit card needed.` : `Trial ends ${trialEnd}.`}
        </p>
      )}
      {plan.status === "active" && !cancelling && periodEnd && <p className="text-sm text-muted-foreground">Renews {periodEnd}.</p>}
      {checkoutReturn !== "none" && !incomplete && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3 text-sm">
          <p role="status">{returnMessage}</p>
          {confirming && timedOut && (
            <Button type="button" variant="outline" size="sm" onClick={() => setAttempt(attempt + 1)}>Refresh status</Button>
          )}
        </div>
      )}
      <PlanCard plan={plan} workspaceId={workspaceId} hideActions={confirming} incomplete={incomplete} />
    </section>
  );
}
