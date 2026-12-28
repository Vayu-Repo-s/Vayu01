"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { AccessCard, SignOut } from "@/components/access";
import { validSyncDays } from "@/app/(workspace)/_manage/sync-days";
import { SyncWindow } from "@/app/(workspace)/_manage/sync-window";
import { NativeSelect } from "@/app/(workspace)/_manage/native-select";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { beginRequest, type ActiveRequest } from "@/lib/request-lifecycle";
import { FORMULA_FEEDBACK_MAX } from "@/lib/workspaces/settings";
import { clearClaimedPromo, formatPromoDuration, promoUnavailableCopy } from "@/app/claim/[code]/model";
import { fetchBilling } from "../(workspace)/_billing/model";
import { createWorkspace, workspaceLimit } from "./self-serve";
import {
  buildTargetsPatch,
  buildTeamSpendPatch,
  completeOnboarding,
  EDITOR_SPEND_CURRENCIES,
  EMPTY_ONBOARDING_DRAFT,
  fetchOnboardingZernioEnabled,
  patchOnboardingSettings,
  startOnboardingZernioConnect,
  type OnboardingDraft,
  type OnboardingStep,
} from "./wizard.model";
import type { OnboardingPromoOffer } from "./onboarding.types";

export type OnboardingWizardProps = {
  initialStep: OnboardingStep;
  initialWorkspaceId?: number | null;
  initialDraft?: OnboardingDraft;
  initialPromoOffer?: OnboardingPromoOffer;
  isOwner?: boolean;
  billingEnabled: boolean;
  email?: string;
};

function MetaMark() {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 24 24"
      fill="currentColor"
      className="size-[18px] shrink-0"
    >
      <path d="M6.915 4.03c-1.968 0-3.683 1.28-4.871 3.113C.704 9.208 0 11.883 0 14.449c0 .706.07 1.369.21 1.973a6.624 6.624 0 0 0 .265.86 5.297 5.297 0 0 0 .371.761c.696 1.159 1.818 1.927 3.593 1.927 1.497 0 2.633-.671 3.965-2.444.76-1.012 1.144-1.626 2.663-4.32l.756-1.339.186-.325c.061.1.121.196.183.3l2.152 3.595c.724 1.21 1.665 2.556 2.47 3.314 1.046.987 1.992 1.22 3.06 1.22 1.075 0 1.876-.355 2.455-.843a3.743 3.743 0 0 0 .81-.973c.542-.939.861-2.127.861-3.745 0-2.72-.681-5.357-2.084-7.45-1.282-1.912-2.957-2.93-4.716-2.93-1.047 0-2.088.467-3.053 1.308-.652.57-1.257 1.29-1.82 2.05-.69-.875-1.335-1.547-1.958-2.056-1.182-.966-2.315-1.303-3.454-1.303zm10.16 2.053c1.147 0 2.188.758 2.992 1.999 1.132 1.748 1.647 4.195 1.647 6.4 0 1.548-.368 2.9-1.839 2.9-.58 0-1.027-.23-1.664-1.004-.496-.601-1.343-1.878-2.832-4.358l-.617-1.028a44.908 44.908 0 0 0-1.255-1.98c.07-.109.141-.224.211-.327 1.12-1.667 2.118-2.602 3.358-2.602zm-10.201.553c1.265 0 2.058.791 2.675 1.446.307.327.737.871 1.234 1.579l-1.02 1.566c-.757 1.163-1.882 3.017-2.837 4.338-1.191 1.649-1.81 1.817-2.486 1.817-.524 0-1.038-.237-1.383-.794-.263-.426-.464-1.13-.464-2.046 0-2.221.63-4.535 1.66-6.088.454-.687.964-1.226 1.533-1.533a2.264 2.264 0 0 1 1.088-.285z" />
    </svg>
  );
}

const STEP_COPY: Record<OnboardingStep, { title: string; description: string }> = {
  1: {
    title: "Create your workspace",
    description: "Name it after your brand or team. You can invite Admins, Editors, and Interns next.",
  },
  2: {
    title: "Your editing team",
    description: "Optional — helps Vayu calculate your monthly Cost per Winning Ad on Overview.",
  },
  3: {
    title: "Targets & formulas",
    description: "Not sure? Enter your current baseline — you can update targets anytime in Settings.",
  },
  4: {
    title: "Connect ad data",
    description: "Bring in Meta Ads performance now, or jump straight into your workspace.",
  },
};

export function OnboardingWizard({
  initialStep,
  initialWorkspaceId = null,
  initialDraft = EMPTY_ONBOARDING_DRAFT,
  initialPromoOffer = { kind: "none" },
  isOwner = true,
  billingEnabled,
  email,
}: OnboardingWizardProps) {
  const [step, setStep] = useState<OnboardingStep>(initialStep);
  const [workspaceId, setWorkspaceId] = useState<number | null>(initialWorkspaceId);
  const [promoOffer, setPromoOffer] = useState<OnboardingPromoOffer>(initialPromoOffer);
  const [clearingPromo, setClearingPromo] = useState(false);
  const [pending, setPending] = useState(false);
  const [pendingAction, setPendingAction] = useState<"meta" | "csv" | "skip" | "upgrade" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Step 2 state
  const [savedTeamSpend, setSavedTeamSpend] = useState({
    editor_count_estimate: initialDraft.editor_count_estimate,
    monthly_editor_spend: initialDraft.monthly_editor_spend,
    editor_spend_currency: initialDraft.monthly_editor_spend !== null ? initialDraft.editor_spend_currency : null,
  });
  const [editorCount, setEditorCount] = useState(
    initialDraft.editor_count_estimate !== null ? String(initialDraft.editor_count_estimate) : "",
  );
  const [monthlySpend, setMonthlySpend] = useState(
    initialDraft.monthly_editor_spend !== null ? String(initialDraft.monthly_editor_spend) : "",
  );
  const [syncDays, setSyncDays] = useState(initialDraft.meta_sync_days);
  const [currency, setCurrency] = useState(initialDraft.editor_spend_currency ?? "USD");

  // Step 3 state
  const [targetRoas, setTargetRoas] = useState(String(initialDraft.target_roas));
  const [breakevenRoas, setBreakevenRoas] = useState(initialDraft.breakeven_roas);
  const [targetHookRate, setTargetHookRate] = useState(String(initialDraft.target_hook_rate_pct));
  const [targetHoldRate, setTargetHoldRate] = useState(String(initialDraft.target_hold_rate_pct));
  const [usesDifferentFormula, setUsesDifferentFormula] = useState(Boolean(initialDraft.formula_feedback));
  const [formulaFeedback, setFormulaFeedback] = useState(initialDraft.formula_feedback ?? "");

  // Step 4 state
  const [free, setFree] = useState(false);
  const [zernioEnabled, setZernioEnabled] = useState<boolean | null>(null);

  const request = useRef<ActiveRequest | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (step !== 4 || workspaceId === null) return;
    const active = beginRequest();
    void Promise.all([
      fetchOnboardingZernioEnabled(workspaceId, active.signal),
      fetchBilling(workspaceId, true, active.signal).catch(() => null),
    ]).then(([enabled, billing]) => {
      active.finish();
      if (active.signal.aborted) return;
      setFree(billing?.kind === "manager" && !billing.plan.has_cloud);
      setZernioEnabled(enabled && (billing?.kind === "hidden" || (billing?.kind === "manager" && billing.plan.has_cloud)));
      if (!billing) setError("Could not check Meta access. You can still upload CSV or connect later in Settings.");
    });
    return () => active.abort();
  }, [step, workspaceId]);

  const currencyOptions = EDITOR_SPEND_CURRENCIES.includes(
    currency as (typeof EDITOR_SPEND_CURRENCIES)[number],
  )
    ? [...EDITOR_SPEND_CURRENCIES]
    : [currency, ...EDITOR_SPEND_CURRENCIES];

  const headerCopy =
    step === 1 && billingEnabled
      ? {
          title: STEP_COPY[1].title,
          description:
            promoOffer.kind === "available"
              ? `${formatPromoDuration(promoOffer.freeDays)} — no credit card required.`
              : "Free forever with CSV · No credit card needed",
        }
      : STEP_COPY[step];

  async function handleClearPromo() {
    if (request.current || clearingPromo) return;
    const active = beginRequest();
    request.current = active;
    setError(null);
    setClearingPromo(true);
    const result = await clearClaimedPromo(active.signal);
    active.finish();
    if (active.signal.aborted) return;
    request.current = null;
    setClearingPromo(false);
    if (result.kind === "error") {
      setError(result.message);
      return;
    }
    setPromoOffer({ kind: "none" });
  }

  async function handleStep1Submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
    const active = beginRequest();
    request.current = active;
    setError(null);
    setPending(true);
    const result = await createWorkspace(name, active.signal);
    active.finish();
    if (active.signal.aborted) return;
    request.current = null;
    setPending(false);
    if (result.kind === "error") {
      if (result.promoCleared) setPromoOffer({ kind: "none" });
      setError(result.message);
      return;
    }
    setWorkspaceId(result.workspaceId);
    setStep(2);
  }

  async function handleStep2Submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current || workspaceId === null) return;
    const built = buildTeamSpendPatch({
      editorCount,
      monthlySpend,
      currency,
      saved: savedTeamSpend,
    });
    if (built.kind === "error") {
      setError(built.message);
      return;
    }
    if (built.kind === "empty") {
      setError(null);
      setStep(3);
      return;
    }
    const active = beginRequest();
    request.current = active;
    setError(null);
    setPending(true);
    const saved = await patchOnboardingSettings(workspaceId, built.patch, active.signal);
    active.finish();
    if (active.signal.aborted) return;
    request.current = null;
    setPending(false);
    if (saved.kind === "error") {
      setError(saved.message);
      return;
    }
    setSavedTeamSpend((prev) => ({
      editor_count_estimate:
        built.patch.editor_count_estimate !== undefined
          ? built.patch.editor_count_estimate
          : prev.editor_count_estimate,
      monthly_editor_spend:
        built.patch.monthly_editor_spend !== undefined
          ? built.patch.monthly_editor_spend
          : prev.monthly_editor_spend,
      editor_spend_currency:
        built.patch.editor_spend_currency !== undefined
          ? built.patch.editor_spend_currency
          : prev.editor_spend_currency,
    }));
    setStep(3);
  }

  async function handleStep3Submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current || workspaceId === null) return;
    const built = buildTargetsPatch({
      targetRoas,
      targetHookRate,
      targetHoldRate,
      currentBreakevenRoas: breakevenRoas,
      usesDifferentFormula,
      formulaFeedback,
    });
    if (built.kind === "error") {
      setError(built.message);
      return;
    }
    if (built.kind === "empty") {
      setError(null);
      setStep(4);
      return;
    }
    const active = beginRequest();
    request.current = active;
    setError(null);
    setPending(true);
    const saved = await patchOnboardingSettings(workspaceId, built.patch, active.signal);
    active.finish();
    if (active.signal.aborted) return;
    request.current = null;
    setPending(false);
    if (saved.kind === "error") {
      setError(saved.message);
      return;
    }
    if (typeof built.patch.breakeven_roas === "number") {
      setBreakevenRoas(built.patch.breakeven_roas);
    }
    setStep(4);
  }

  async function handleFinish(destination: "meta" | "csv" | "skip" | "upgrade") {
    if (request.current || workspaceId === null) return;
    const active = beginRequest();
    request.current = active;
    setError(null);
    setPending(true);
    setPendingAction(destination);

    const completed = await completeOnboarding(workspaceId, syncDays, active.signal);
    if (active.signal.aborted) return;
    if (completed.kind === "error") {
      active.finish();
      request.current = null;
      setPending(false);
      setPendingAction(null);
      setError(completed.message);
      return;
    }

    if (destination === "meta") {
      const started = await startOnboardingZernioConnect(workspaceId, active.signal);
      active.finish();
      if (active.signal.aborted) return;
      if (started.kind === "error") {
        request.current = null;
        setPending(false);
        setPendingAction(null);
        setError(started.message);
        return;
      }
      window.location.assign(started.url);
      return;
    }

    active.finish();
    window.location.assign(destination === "upgrade" ? "/settings#billing" : destination === "csv" ? "/settings?tab=csv" : "/");
  }

  const feedbackLength = [...formulaFeedback.trim()].length;

  return (
    <AccessCard title={headerCopy.title} description={headerCopy.description}>
      <div className="mb-6 flex flex-col gap-2" aria-label={`Step ${step} of 4`}>
        <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
          <span>Step {step} of 4</span>
          {step > 1 && (
            <span>
              {step === 2 ? "Team & spend" : step === 3 ? "Targets & formulas" : "Connect data"}
            </span>
          )}
        </div>
        <div className="grid grid-cols-4 gap-1.5" aria-hidden="true">
          {([1, 2, 3, 4] as const).map((index) => (
            <span
              key={index}
              className={
                "h-1 rounded-full transition-colors " +
                (index <= step ? "bg-chart-1" : "bg-input/70")
              }
            />
          ))}
        </div>
      </div>

      {step === 1 && (
        <>
          {promoOffer.kind === "available" && (
            <div
              role="status"
              className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-input bg-card px-3.5 py-2.5 text-xs text-foreground"
            >
              <span className="min-w-0 wrap-anywhere">
                <strong className="font-semibold">{formatPromoDuration(promoOffer.freeDays)} applied</strong>
                {" — no credit card needed."}
              </span>
              <button
                type="button"
                disabled={pending || clearingPromo}
                onClick={() => void handleClearPromo()}
                className="shrink-0 font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50"
              >
                {clearingPromo ? "Removing…" : "Remove"}
              </button>
            </div>
          )}
          {promoOffer.kind === "unavailable" && (
            <div
              role="status"
              className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-input bg-card px-3.5 py-2.5 text-xs text-foreground"
            >
              <span className="min-w-0 wrap-anywhere">
                {promoUnavailableCopy(promoOffer.reason)} Dismiss to continue with Free with CSV.
              </span>
              <button
                type="button"
                disabled={pending || clearingPromo}
                onClick={() => void handleClearPromo()}
                className="shrink-0 font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50"
              >
                {clearingPromo ? "Dismissing…" : "Dismiss"}
              </button>
            </div>
          )}
          {(promoOffer.kind === "throttled" || promoOffer.kind === "error") && (
            <div
              role="status"
              className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-input bg-card px-3.5 py-2.5 text-xs text-foreground"
            >
              <span className="min-w-0 wrap-anywhere">
                {promoOffer.kind === "throttled"
                  ? "Too many invite attempts right now. Wait a few minutes or dismiss to use Free with CSV."
                  : "Could not verify your invite right now. Try refreshing or dismiss to use Free with CSV."}
              </span>
              <button
                type="button"
                disabled={pending || clearingPromo}
                onClick={() => void handleClearPromo()}
                className="shrink-0 font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-50"
              >
                {clearingPromo ? "Dismissing…" : "Dismiss"}
              </button>
            </div>
          )}
          <form onSubmit={handleStep1Submit} className="mb-6">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="workspace-name">Workspace name</FieldLabel>
                <Input
                  id="workspace-name"
                  name="name"
                  required
                  maxLength={120}
                  autoComplete="organization"
                  placeholder="Acme Studio"
                />
              </Field>
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              <Button disabled={pending} type="submit">
                {pending ? "Creating…" : "Create workspace"}
              </Button>
            </FieldGroup>
          </form>
          <div className="flex flex-col gap-3">
            <Button asChild variant="outline" className="w-full">
              <Link href="/join">Have an admin code? Join workspace</Link>
            </Button>
            <Button asChild variant="outline" className="w-full">
              <Link href="/invite">Open an invitation</Link>
            </Button>
          </div>
        </>
      )}

      {step === 2 && (
        <form onSubmit={handleStep2Submit} className="flex flex-col gap-4">
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="onboarding-editor-count">How many editors do you have?</FieldLabel>
              <Input
                id="onboarding-editor-count"
                name="editor_count_estimate"
                type="number"
                inputMode="numeric"
                min={0}
                max={10000}
                step={1}
                placeholder="e.g. 4"
                value={editorCount}
                onChange={(event) => setEditorCount(event.target.value)}
                disabled={pending}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="onboarding-monthly-spend">Total monthly spend on editors?</FieldLabel>
              <div className="grid grid-cols-[minmax(0,1fr)_6.5rem] gap-2">
                <Input
                  id="onboarding-monthly-spend"
                  name="monthly_editor_spend"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step="0.01"
                  placeholder="e.g. 6000"
                  value={monthlySpend}
                  onChange={(event) => setMonthlySpend(event.target.value)}
                  disabled={pending}
                />
                <NativeSelect
                  aria-label="Editor spend currency"
                  name="editor_spend_currency"
                  value={currency}
                  onChange={(event) => setCurrency(event.target.value)}
                  disabled={pending}
                  wrapperClassName="w-full"
                  className="h-[3.25rem] w-full rounded-md border border-input bg-card pl-3 text-sm font-medium text-foreground focus-visible:border-ring focus-visible:outline-none"
                >
                  {currencyOptions.map((code) => (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                Private to Owners and Admins. Editors never see spend numbers.
              </p>
            </Field>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <Button disabled={pending} type="submit">
              {pending ? "Saving…" : "Continue"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={pending}
              onClick={() => {
                setError(null);
                setStep(3);
              }}
            >
              Skip for now
            </Button>
          </FieldGroup>
        </form>
      )}

      {step === 3 && (
        <form onSubmit={handleStep3Submit} className="flex flex-col gap-4">
          <FieldGroup>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="onboarding-target-roas">Target ROAS</FieldLabel>
                <Input
                  id="onboarding-target-roas"
                  name="target_roas"
                  type="number"
                  inputMode="decimal"
                  min="0.01"
                  step="any"
                  required
                  value={targetRoas}
                  onChange={(event) => setTargetRoas(event.target.value)}
                  disabled={pending}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="onboarding-target-hook">Hook Rate %</FieldLabel>
                <Input
                  id="onboarding-target-hook"
                  name="target_hook_rate_pct"
                  type="number"
                  inputMode="decimal"
                  min="0.01"
                  step="any"
                  required
                  value={targetHookRate}
                  onChange={(event) => setTargetHookRate(event.target.value)}
                  disabled={pending}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="onboarding-target-hold">Hold Rate %</FieldLabel>
                <Input
                  id="onboarding-target-hold"
                  name="target_hold_rate_pct"
                  type="number"
                  inputMode="decimal"
                  min="0.01"
                  step="any"
                  required
                  value={targetHoldRate}
                  onChange={(event) => setTargetHoldRate(event.target.value)}
                  disabled={pending}
                />
              </Field>
            </div>

            <div className="rounded-lg border border-input bg-card p-3.5 text-xs text-foreground">
              <p className="font-semibold">How Vayu calculates rates</p>
              <ul className="mt-1.5 space-y-1 text-muted-foreground">
                <li>
                  <strong className="font-medium text-foreground">Hook Rate</strong> = 3s views &divide; Impressions
                </li>
                <li>
                  <strong className="font-medium text-foreground">Hold Rate</strong> = ThruPlays (15s) &divide; 3s views
                </li>
              </ul>
            </div>

            <fieldset className="flex flex-col gap-2" disabled={pending}>
              <legend className="text-sm font-medium text-foreground">
                Are these the formulas your team uses?
              </legend>
              <label className="flex cursor-pointer items-center gap-2.5 rounded-md border border-input bg-card px-3 py-2.5 text-sm">
                <input
                  type="radio"
                  name="formula_match"
                  checked={!usesDifferentFormula}
                  onChange={() => setUsesDifferentFormula(false)}
                  className="accent-primary"
                />
                <span>Yes, that&apos;s what we use</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2.5 rounded-md border border-input bg-card px-3 py-2.5 text-sm">
                <input
                  type="radio"
                  name="formula_match"
                  checked={usesDifferentFormula}
                  onChange={() => setUsesDifferentFormula(true)}
                  className="accent-primary"
                />
                <span>We use a different formula</span>
              </label>
            </fieldset>

            {usesDifferentFormula && (
              <Field>
                <FieldLabel htmlFor="onboarding-formula-feedback">
                  Share your team&apos;s formula (optional)
                </FieldLabel>
                <textarea
                  id="onboarding-formula-feedback"
                  name="formula_feedback"
                  rows={3}
                  maxLength={FORMULA_FEEDBACK_MAX}
                  value={formulaFeedback}
                  onChange={(event) => setFormulaFeedback(event.target.value)}
                  disabled={pending}
                  placeholder="e.g. We measure Hold Rate as ThruPlays / Impressions"
                  className="w-full rounded-md border border-input bg-card px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none"
                />
                <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>Saved as product feedback — does not change Vayu&apos;s calculations yet.</span>
                  <span className="shrink-0 tabular-nums">
                    {feedbackLength}/{FORMULA_FEEDBACK_MAX}
                  </span>
                </div>
              </Field>
            )}

            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}

            <Button disabled={pending} type="submit">
              {pending ? "Saving…" : "Continue"}
            </Button>
            <div className="flex items-center justify-between gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() => {
                  setError(null);
                  setStep(2);
                }}
              >
                Back
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() => {
                  setError(null);
                  setStep(4);
                }}
              >
                Skip for now
              </Button>
            </div>
          </FieldGroup>
        </form>
      )}

      {error === workspaceLimit && <Link className="underline" href="/settings#billing">Upgrade to Vayu Cloud</Link>}
      {step === 4 && (
        <div className="flex flex-col gap-3">
          {(!billingEnabled || zernioEnabled) && <SyncWindow initialDays={syncDays} disabled={pending} onChange={setSyncDays} />}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {zernioEnabled && (
            <Button
              type="button"
              disabled={pending || !validSyncDays(syncDays)}
              className="gap-2"
              onClick={() => void handleFinish("meta")}
            >
              <MetaMark />
              <span>{pendingAction === "meta" ? "Opening Meta…" : "Connect Meta"}</span>
            </Button>
          )}
          <Button
            type="button"
            variant={zernioEnabled ? "outline" : "default"}
            disabled={pending || !validSyncDays(syncDays)}
            onClick={() => void handleFinish("csv")}
          >
            {pendingAction === "csv" ? "Opening Settings…" : "Upload CSV"}
          </Button>
          {free && (isOwner ? (
            <Button variant="outline" className="h-auto whitespace-normal" type="button" disabled={pending} onClick={() => void handleFinish("upgrade")}>
              <MetaMark /> Connect Meta · Vayu Cloud ($29/mo)
            </Button>
          ) : (
            <p className="text-sm text-muted-foreground">Connect Meta requires Vayu Cloud. Only the workspace owner can upgrade. Ask them to open Settings → Billing.</p>
          ))}
          <Button
            type="button"
            variant="ghost"
            disabled={pending || !validSyncDays(syncDays)}
            onClick={() => void handleFinish("skip")}
          >
            {pendingAction === "skip" ? "Opening workspace…" : "Skip for now"}
          </Button>
          <div className="pt-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() => {
                setError(null);
                setStep(3);
              }}
            >
              Back
            </Button>
          </div>
        </div>
      )}

      <div className="mt-6 flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate">{email}</span>
        <Link className="ml-auto hover:underline" href="/account">Account</Link>
        <SignOut />
      </div>
    </AccessCard>
  );
}
