"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { Dialog } from "radix-ui";
import type { WorkspaceRole } from "@/lib/api/http";
import { SelfServeForm } from "../../onboarding/self-serve";
import { DashboardButton } from "@/components/block/dashboard-shell";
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
import { watchBillingRefresh, ASK_OWNER } from "./refresh";
import { UpgradePeep } from "./upgrade-peep";

const BillingContext = createContext<{
  state: BillingState | null;
  workspaceId: number;
  role: WorkspaceRole;
  failed: boolean;
  retry: () => void;
  refresh: (signal: AbortSignal) => Promise<BillingState>;
} | null>(null);

export function WorkspaceBillingProvider({
  workspaceId,
  role,
  children,
}: {
  workspaceId: number;
  role: WorkspaceRole;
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
    if (!canManage) return;
    const watch = watchBillingRefresh(window, workspaceId, role === "owner", refresh);
    retryRef.current = watch.retry;
    return watch.dispose;
  }, [refresh, role, workspaceId, canManage]);

  return (
    <BillingContext.Provider value={{ state, workspaceId, role, failed, refresh, retry: () => retryRef.current() }}>
      {children}
    </BillingContext.Provider>
  );
}

export function useCloudAccess() {
  const billing = useContext(BillingContext);
  const state = billing?.state;
  if (!billing) return true;
  if (billing.role === "editor" || !state || state.kind === "editor") return null;
  return state.kind === "hidden" || state.plan.has_cloud;
}

export function CloudPrompt({ feature }: { feature: string }) {
  const billing = useContext(BillingContext);
  if (useCloudAccess() !== false) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
      <span className="font-medium">{feature}</span>
      <Badge variant="secondary">Vayu Cloud</Badge>
      {billing?.role === "owner" ? (
        <Button asChild variant="outline" size="sm">
          <Link href="/settings#billing">Upgrade for $29/mo</Link>
        </Button>
      ) : <span className="text-muted-foreground">{ASK_OWNER}</span>}
    </div>
  );
}

const cloudFeatures: readonly [string, string][] = [
  ["Unlimited workspaces", "keep each brand’s data separate"],
  ["Connect Meta & Smart Sync", "1–365 days of ad history"],
  ["AI Auto-Classify", "match ad sets to editors"],
  ["Managed hosting & updates", "maintained for you"],
];

const freeFeatures: readonly [string, string][] = [
  ["1 workspace", "with unlimited video editors"],
  ["CSV imports forever", "upload Meta exports anytime"],
  ["Leaderboard & Creative Library", "full scoring and tagging"],
  ["Manual ad linking", "plus name-match suggestions"],
];

const UPGRADE_FRAME_STYLE = {
  background:
    "radial-gradient(110% 90% at 92% 8%, rgba(250, 78, 29, 0.34) 0%, rgba(255, 198, 165, 0.38) 38%, rgba(255, 244, 232, 0.92) 76%, #FFF8F2 100%), linear-gradient(135deg, #FFF5EC 0%, #FFE2CF 52%, #FFF7E8 100%)",
} as const;

function BoltIcon({ className }: { className?: string }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="#FA4E1D"
      aria-hidden="true"
      className={cn("inline-block shrink-0", className)}
    >
      <path d="M13 2L4.5 13.5h6.2L9.5 22l9.5-12h-6.2L13 2z" />
    </svg>
  );
}

export function upgradePlan(role: WorkspaceRole, state: BillingState | null) {
  if (role === "editor" || state?.kind !== "manager" || state.plan.has_cloud) return null;
  return { ...state.plan, can_subscribe: role === "owner" && state.plan.can_subscribe };
}

export function WorkspaceUpgrade() {
  const billing = useContext(BillingContext);
  const plan = billing && upgradePlan(billing.role, billing.state);
  if (!billing || !plan) return null;
  return <UpgradeModal workspaceId={billing.workspaceId} plan={plan} />;
}

function UpgradeModal({ workspaceId, plan }: { workspaceId: number; plan: VisiblePlan }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <DashboardButton>Upgrade</DashboardButton>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-[#141414]/28 backdrop-blur-sm" />
        <Dialog.Content
          aria-label="Vayu Cloud pricing"
          style={UPGRADE_FRAME_STYLE}
          className="fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-[740px] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[22px] p-2 shadow-[0_28px_64px_-16px_rgba(20,20,20,0.32),0_6px_18px_-6px_rgba(20,20,20,0.14)] ring-1 ring-white/65 ring-inset focus:outline-none"
        >
          <Dialog.Title className="sr-only">Vayu Cloud pricing</Dialog.Title>
          <Dialog.Description className="sr-only">Compare Free and Vayu Cloud plans.</Dialog.Description>
          <Dialog.Close asChild>
            <button
              type="button"
              aria-label="Close"
              className="absolute top-3.5 right-3.5 z-30 grid size-8 cursor-pointer place-items-center rounded-full border border-[#141414]/10 bg-white/75 text-[#141414] backdrop-blur-sm transition-colors hover:bg-white focus-visible:ring-2 focus-visible:ring-[#FA4E1D] focus-visible:outline-none"
            >
              <X aria-hidden className="size-4" />
            </button>
          </Dialog.Close>
          <PlanCard plan={plan} workspaceId={workspaceId} onOpenSettings={() => setOpen(false)} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export async function runPayment(
  request: { current: ActiveRequest | null },
  workspaceId: number,
  target: PlanAction,
  handlers: {
    setPending: (value: boolean) => void;
    setError: (value: string | null) => void;
    alreadySubscribed: () => void;
  },
) {
  if (request.current) return;
  const active = beginRequest();
  request.current = active;
  handlers.setPending(true);
  handlers.setError(null);
  try {
    const result = await openPaymentPage(workspaceId, target, active.signal);
    if (active.signal.aborted) return;
    if (result.kind === "redirect") window.location.assign(result.url);
    else if (result.kind === "already_subscribed") handlers.alreadySubscribed();
    else handlers.setError(result.message);
  } finally {
    active.finish();
    request.current = null;
    if (!active.signal.aborted) handlers.setPending(false);
  }
}

export function PlanCard({
  plan,
  workspaceId,
  hideActions = false,
  incomplete = false,
  onOpenSettings,
}: {
  plan: VisiblePlan;
  workspaceId: number;
  hideActions?: boolean;
  incomplete?: boolean;
  onOpenSettings?: () => void;
}) {
  const billing = useContext(BillingContext);
  const groupName = useId();
  const [selected, setSelected] = useState<"cloud" | "free">("cloud");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [usePortal, setUsePortal] = useState(false);
  const request = useRef<ActiveRequest | null>(null);
  const action = usePortal ? (!onOpenSettings && plan.has_portal ? "portal" : null) : onOpenSettings ? "checkout" : planAction(plan);
  const askOwner = action === "checkout" && !plan.can_subscribe;
  const canRetry = !hideActions && action === "checkout" && !askOwner;
  const coveredOwner = plan.billed_in_other_workspace && plan.can_subscribe;
  const paidCoveredOwner =
    coveredOwner &&
    (plan.status === "active" ||
      plan.status === "past_due" ||
      (plan.status === "cancelled" && plan.has_cloud));
  const secondOwnerNote = !plan.has_portal && (plan.status === "active" || plan.status === "past_due");
  const promoFreeAccess = isPromoTrial(plan);
  const promoEnd = promoFreeAccess ? formatBillingDate(plan.trial_ends_at) : null;
  const isCloudSelected = selected === "cloud";
  const activeFeatures = isCloudSelected ? cloudFeatures : freeFeatures;
  const cloudPillLabel = promoFreeAccess
    ? "Free access"
    : plan.has_cloud
      ? (plan.status === "active" && !plan.cancel_at_period_end ? "Active" : "Current plan")
      : "Full access";
  const rightCardTag = isCloudSelected
    ? (promoFreeAccess ? "Free access" : plan.has_cloud ? (plan.status === "active" && !plan.cancel_at_period_end ? "Active" : "Current plan") : "All features")
    : (!plan.has_cloud ? "Current plan" : "CSV only");

  useEffect(() => () => request.current?.abort(), []);

  function openPage(target: PlanAction) {
    return runPayment(request, workspaceId, target, {
      setPending,
      setError,
      alreadySubscribed() {
        setUsePortal(true);
        billing?.retry();
        setError(plan.has_portal
          ? "A subscription already exists. Open Manage subscription to update it."
          : "A subscription already exists. Open Billing in the workspace where it was purchased, or refresh this page to check again.");
      },
    });
  }

  const content = (
    <div className="grid min-w-0 grid-cols-1 gap-2 md:grid-cols-[1.05fr_0.95fr]">
      <div className="flex min-w-0 flex-col justify-between gap-4 rounded-2xl bg-white p-5 text-[#141414] shadow-[0_2px_10px_rgba(20,20,20,0.04)] sm:p-6">
        <div className="space-y-4">
          <div className="space-y-1">
            <h3 className="text-lg font-semibold tracking-tight text-[#141414]">
              {promoFreeAccess
                ? "Vayu Cloud — Free access"
                : plan.has_cloud
                  ? "Vayu Cloud plan"
                  : "Upgrade your plan"}
            </h3>
            <p className="text-[13px] text-[#706D68]">
              {promoFreeAccess
                ? promoEnd
                  ? `Free until ${promoEnd} — no credit card needed.`
                  : "Free access — no credit card needed."
                : "Flat monthly plan. Unlimited access. Cancel anytime."}
            </p>
          </div>

          <div role="radiogroup" aria-label="Choose plan" className="space-y-2.5">
            <label
              className={cn(
                "relative block cursor-pointer overflow-hidden rounded-[14px] border-[1.5px] bg-white transition-all focus-within:ring-2 focus-within:ring-[#FA4E1D] focus-within:ring-offset-1",
                isCloudSelected
                  ? "border-[#141414] shadow-[0_0_0_1px_#141414]"
                  : "border-[#E6E4E0] hover:border-[#D5D3CF]",
              )}
            >
              <input
                type="radio"
                name={groupName}
                value="cloud"
                checked={isCloudSelected}
                onChange={() => setSelected("cloud")}
                className="sr-only top-4 left-4"
              />
              <div className="flex items-start gap-2.5 px-3.5 py-3">
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border-[1.5px]",
                    isCloudSelected ? "border-[#141414]" : "border-[#D5D3CF]",
                  )}
                >
                  <span
                    className={cn(
                      "size-2 rounded-full bg-[#141414] transition-transform",
                      isCloudSelected ? "scale-100 opacity-100" : "scale-50 opacity-0",
                    )}
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-[#141414]">Vayu Cloud</span>
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold",
                        plan.has_cloud ? "bg-[#141414] text-white" : "bg-[#FA4E1D] text-white",
                      )}
                    >
                      {!plan.has_cloud && <span aria-hidden="true">✦</span>}
                      {cloudPillLabel}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[13px] text-[#706D68]">
                    <strong className="font-semibold text-[#141414]">$29</strong> / month · unlimited editors
                  </p>
                </div>
              </div>
              {!plan.has_cloud && (
                <div className="flex items-center gap-1.5 border-t border-[#FBE3D8] bg-[#FFF6F2] px-3.5 py-1.5 text-[11.5px] font-medium text-[#8C3315]">
                  <BoltIcon />
                  <span>Recommended for teams syncing Meta ads</span>
                </div>
              )}
            </label>

            <label
              className={cn(
                "relative block cursor-pointer overflow-hidden rounded-[14px] border-[1.5px] bg-white transition-all focus-within:ring-2 focus-within:ring-[#FA4E1D] focus-within:ring-offset-1",
                !isCloudSelected
                  ? "border-[#141414] shadow-[0_0_0_1px_#141414]"
                  : "border-[#E6E4E0] hover:border-[#D5D3CF]",
              )}
            >
              <input
                type="radio"
                name={groupName}
                value="free"
                checked={!isCloudSelected}
                onChange={() => setSelected("free")}
                className="sr-only top-4 left-4"
              />
              <div className="flex items-start gap-2.5 px-3.5 py-3">
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border-[1.5px]",
                    !isCloudSelected ? "border-[#141414]" : "border-[#D5D3CF]",
                  )}
                >
                  <span
                    className={cn(
                      "size-2 rounded-full bg-[#141414] transition-transform",
                      !isCloudSelected ? "scale-100 opacity-100" : "scale-50 opacity-0",
                    )}
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-[#141414]">Free</span>
                    <span className="inline-flex items-center rounded-full bg-[#F1F0ED] px-2 py-0.5 text-[11px] font-semibold text-[#706D68]">
                      {!plan.has_cloud ? "Current plan" : "CSV only"}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[13px] text-[#706D68]">
                    <strong className="font-semibold text-[#141414]">$0</strong> / forever · 1 workspace &amp; CSV
                  </p>
                </div>
              </div>
            </label>
          </div>

          {plan.billed_in_other_workspace && (
            <p className="text-xs leading-relaxed text-[#706D68]">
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
            <p className="text-xs leading-relaxed text-[#706D68]">Ask the person who pays for the plan to update their payment method.</p>
          )}
          {incomplete && (
            <p role="status" className="text-xs font-medium text-[#141414]">
              {canRetry ? "Payment wasn't completed. You can try again below." : "Payment wasn't completed."}
            </p>
          )}
          {!hideActions && error && <p role="alert" className="text-xs font-medium text-destructive">{error}</p>}
          {!hideActions && askOwner && (
            <p className="text-xs leading-relaxed text-[#706D68]">{ASK_OWNER}</p>
          )}
        </div>

        <div className="space-y-2.5 pt-1">
          {!hideActions && isCloudSelected && action && !askOwner && (
            <>
              {promoFreeAccess && action === "checkout" && (
                <p className="text-[11.5px] leading-snug text-[#706D68]">
                  Subscribing now starts $29/mo billing immediately and does not add onto your remaining free days.
                </p>
              )}
              <button
                type="button"
                disabled={pending}
                onClick={() => void openPage(action)}
                className="flex h-[42px] w-full cursor-pointer items-center justify-center rounded-[11px] bg-[#141414] px-4 text-sm font-semibold text-white shadow-[0_4px_12px_rgba(20,20,20,0.16)] transition-opacity hover:opacity-92 focus-visible:ring-2 focus-visible:ring-[#FA4E1D] focus-visible:ring-offset-2 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60"
              >
                {pending
                  ? "Opening…"
                  : action === "portal"
                    ? "Manage subscription"
                    : promoFreeAccess
                      ? "Subscribe now ($29/mo)"
                      : "Upgrade for $29/mo"}
              </button>
            </>
          )}
          {!hideActions && !isCloudSelected && (
            <div className="flex h-[42px] w-full items-center justify-center rounded-[11px] bg-[#F1F0ED] px-4 text-sm font-semibold text-[#706D68]">
              {!plan.has_cloud ? "You’re on the Free plan" : "Free includes 1 workspace & CSV"}
            </div>
          )}
          {onOpenSettings && plan.can_subscribe && (
            <div className="flex items-center justify-center gap-2 text-xs text-[#706D68]">
              <span>Cancel anytime</span>
              <span aria-hidden="true">·</span>
              <Link
                href="/settings#billing"
                onClick={onOpenSettings}
                className="font-medium text-[#141414] underline underline-offset-4 hover:opacity-80"
              >
                Billing settings
              </Link>
            </div>
          )}
        </div>
      </div>

      <div className="relative flex min-w-0 flex-col items-center justify-end px-3 pt-12 pb-3 sm:px-4 sm:pb-4">
        <div className="pointer-events-none absolute top-2 left-1/2 z-10 size-[114px] -translate-x-1/2 drop-shadow-[0_8px_14px_rgba(20,20,20,0.12)]">
          <UpgradePeep className="size-full object-contain" />
        </div>
        <div className="relative z-20 mt-12 w-full rounded-[18px] bg-[#141414] p-1.5 pb-4 text-white shadow-[0_16px_32px_-12px_rgba(20,20,20,0.35)]">
          <div
            className="rounded-[13px] px-4 py-3.5 text-[#141414]"
            style={{
              background: isCloudSelected
                ? "linear-gradient(135deg, #FFF4EC 0%, #FFE0CE 55%, #FFF8EE 100%)"
                : "linear-gradient(135deg, #F8F7F5 0%, #ECEAE5 100%)",
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-[#141414]">
                {isCloudSelected ? "Vayu Cloud" : "Free"}
                {isCloudSelected && <BoltIcon />}
              </span>
              <span className="rounded-full bg-[#141414] px-2 py-0.5 text-[10.5px] font-semibold text-white">
                {rightCardTag}
              </span>
            </div>
            <div className="mt-2.5 flex items-baseline gap-1.5">
              <span className="text-[30px] leading-none font-bold tracking-tight text-[#141414]">
                {isCloudSelected ? "$29" : "$0"}
              </span>
              <span className="text-xs font-medium text-[#5C5954]">
                {isCloudSelected ? "/ month" : "/ forever"}
              </span>
            </div>
          </div>

          <ul className="space-y-2.5 px-3 pt-3.5 text-[12.5px] leading-snug text-white/90">
            {activeFeatures.map(([title, detail]) => (
              <li key={title}>
                <span className="flex items-start gap-2">
                  <span aria-hidden="true" className="shrink-0 font-bold text-[#FA4E1D]">✓</span>
                  <span className="wrap-anywhere">
                    <strong className="font-semibold text-white">{title}</strong> — {detail}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );

  if (onOpenSettings) return content;

  return (
    <div
      style={UPGRADE_FRAME_STYLE}
      className="min-w-0 max-w-[740px] rounded-[22px] p-2 ring-1 ring-[#E6E4E0]"
    >
      {content}
    </div>
  );
}

export function BillingNotice({
  state,
  className,
  now,
  checkoutReturn = "none",
}: {
  state: BillingState | null;
  workspaceId: number;
  className?: string;
  now: number;
  onSettings?: boolean;
  checkoutReturn?: CheckoutReturn;
}) {
  if (state?.kind !== "manager") return null;
  const { plan } = state;
  const hideActions = isConfirmingSubscription(checkoutReturn, plan);
  if (!shouldShowTrialBanner(plan, now)) return null;
  const remaining = trialTimeLeft(plan.trial_ends_at, now);
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border bg-card px-4 py-3 text-sm", className)}>
      <p><strong>Vayu Cloud free access</strong>{remaining && ` · ${remaining}`}</p>
      {!hideActions && plan.can_subscribe && (
        <Button asChild size="sm" variant="outline">
          <Link href="/settings#billing">View plan</Link>
        </Button>
      )}
    </div>
  );
}

export function WorkspaceBillingNotice({ className }: { className?: string }) {
  const billing = useContext(BillingContext);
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

  return billing && <BillingNotice {...billing} className={className} now={now} checkoutReturn={checkoutReturn} />;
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
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  if (role === "editor") return null;
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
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
          <SelfServeForm inputRef={inputRef} owner={role === "owner"} onUpgrade={() => setOpen(false)} onBillingRequired={onBillingRequired} />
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

  const periodEnd = formatBillingDate(plan.current_period_end);
  const cancelling = (plan.status === "cancelled" && plan.has_cloud)
    || (plan.status === "active" && plan.cancel_at_period_end);
  const status = cancelling ? (periodEnd ? `Cancels on ${periodEnd}` : "Cancelled")
    : plan.status === "past_due" ? "Past due"
    : !plan.has_cloud ? "Free"
    : isPromoTrial(plan) ? "Free access"
    : plan.status === "active" ? "Vayu Cloud · Active" : "Vayu Cloud";

  return (
    <section ref={section} id="billing" aria-labelledby="billing-title" className="min-w-0 scroll-mt-6 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="billing-title" className="text-lg font-semibold">Billing</h2>
        <Badge variant="secondary">{status}</Badge>
      </div>
      {!plan.has_cloud && (
        <p className="text-sm text-muted-foreground">Free includes one workspace, unlimited editors and CSV imports forever.</p>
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
