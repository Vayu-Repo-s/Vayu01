import { safeZernioRedirectUrl } from "@/app/(workspace)/_manage/zernio";
import { FORMULA_FEEDBACK_MAX } from "@/lib/workspaces/settings";
import { validSyncDays, syncDaysError } from "@/app/(workspace)/_manage/sync-days";
import type { OnboardingDraft } from "./onboarding.types";

export {
  DEFAULT_ONBOARDING_TARGETS,
  EDITOR_SPEND_CURRENCIES,
  EMPTY_ONBOARDING_DRAFT,
  type OnboardingDraft,
  type OnboardingStep,
} from "./onboarding.types";

type PatchBuildResult =
  | { kind: "empty" }
  | { kind: "ok"; patch: Record<string, number | string | null> }
  | { kind: "error"; message: string };

export type TeamSpendPatch = {
  editor_count_estimate?: number | null;
  monthly_editor_spend?: number | null;
  editor_spend_currency?: string | null;
};

type TeamSpendBuildResult =
  | { kind: "empty" }
  | { kind: "ok"; patch: TeamSpendPatch }
  | { kind: "error"; message: string };

const TWO_DECIMAL_PATTERN = /^\d+(\.\d{1,2})?$/;
const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;

export function buildTeamSpendPatch({
  editorCount,
  monthlySpend,
  currency,
  saved,
}: {
  editorCount: string;
  monthlySpend: string;
  currency: string;
  saved?: Pick<OnboardingDraft, "editor_count_estimate" | "monthly_editor_spend" | "editor_spend_currency">;
}): TeamSpendBuildResult {
  const countText = editorCount.trim();
  const spendText = monthlySpend.trim();
  const currencyCode = currency.trim().toUpperCase();

  const patch: TeamSpendPatch = {};

  if (countText) {
    if (!/^\d+$/.test(countText)) {
      return { kind: "error", message: "Enter a whole number of editors between 0 and 10,000." };
    }
    const parsedCount = Number(countText);
    if (!Number.isSafeInteger(parsedCount) || parsedCount < 0 || parsedCount > 10_000) {
      return { kind: "error", message: "Enter a whole number of editors between 0 and 10,000." };
    }
    if (saved === undefined || saved.editor_count_estimate !== parsedCount) {
      patch.editor_count_estimate = parsedCount;
    }
  } else if (saved && saved.editor_count_estimate !== null) {
    patch.editor_count_estimate = null;
  }

  if (spendText) {
    if (!TWO_DECIMAL_PATTERN.test(spendText)) {
      return { kind: "error", message: "Enter a non-negative monthly spend with up to 2 decimal places." };
    }
    const parsedSpend = Number(spendText);
    if (!Number.isFinite(parsedSpend) || parsedSpend < 0) {
      return { kind: "error", message: "Enter a non-negative monthly spend with up to 2 decimal places." };
    }
    if (!CURRENCY_CODE_PATTERN.test(currencyCode)) {
      return { kind: "error", message: "Choose a 3-letter currency code for your monthly editor spend." };
    }
    if (
      saved === undefined ||
      saved.monthly_editor_spend !== parsedSpend ||
      saved.editor_spend_currency !== currencyCode
    ) {
      patch.monthly_editor_spend = parsedSpend;
      patch.editor_spend_currency = currencyCode;
    }
  } else if (saved && saved.monthly_editor_spend !== null) {
    patch.monthly_editor_spend = null;
    patch.editor_spend_currency = null;
  }

  if (Object.keys(patch).length === 0) {
    return { kind: "empty" };
  }

  return { kind: "ok", patch };
}

export function buildTargetsPatch({
  targetRoas,
  targetHookRate,
  targetHoldRate,
  currentBreakevenRoas,
  usesDifferentFormula,
  formulaFeedback,
}: {
  targetRoas: string;
  targetHookRate: string;
  targetHoldRate: string;
  currentBreakevenRoas: number;
  usesDifferentFormula: boolean;
  formulaFeedback: string;
}): PatchBuildResult {
  const roas = Number(targetRoas.trim());
  const hook = Number(targetHookRate.trim());
  const hold = Number(targetHoldRate.trim());

  if (!targetRoas.trim() || !Number.isFinite(roas) || roas <= 0) {
    return { kind: "error", message: "Target ROAS must be greater than 0." };
  }
  if (!targetHookRate.trim() || !Number.isFinite(hook) || hook <= 0) {
    return { kind: "error", message: "Target Hook Rate must be greater than 0." };
  }
  if (!targetHoldRate.trim() || !Number.isFinite(hold) || hold <= 0) {
    return { kind: "error", message: "Target Hold Rate must be greater than 0." };
  }

  const trimmedFeedback = formulaFeedback.trim();
  if (usesDifferentFormula && [...trimmedFeedback].length > FORMULA_FEEDBACK_MAX) {
    return { kind: "error", message: `Formula note must be at most ${FORMULA_FEEDBACK_MAX} characters.` };
  }

  const patch: Record<string, number | string | null> = {
    target_roas: roas,
    target_hook_rate_pct: hook,
    target_hold_rate_pct: hold,
    formula_feedback: usesDifferentFormula && trimmedFeedback ? trimmedFeedback : null,
  };

  if (roas < currentBreakevenRoas) {
    const proportional = Number((roas * 0.6).toFixed(4));
    patch.breakeven_roas = roas <= 0.1 ? Math.max(0.0001, proportional) : Math.max(0.1, proportional);
  }

  return { kind: "ok", patch };
}

export async function patchOnboardingSettings(
  workspaceId: number,
  patch: Record<string, number | string | null>,
  signal: AbortSignal,
): Promise<{ kind: "ok" } | { kind: "error"; message: string }> {
  try {
    const response = await fetch(`/api/workspaces/${workspaceId}/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
      signal,
    });
    if (response.ok) return { kind: "ok" };
    const body = (await response.json().catch(() => null)) as {
      error?: { code?: string; message?: string; issues?: { message?: string }[] };
    } | null;
    if (response.status === 402 && body?.error?.code === "billing_required") {
      return { kind: "error", message: "This feature requires Vayu Cloud. Open Settings → Billing." };
    }
    const issueMessage = body?.error?.issues?.[0]?.message;
    if (response.status === 422 && issueMessage) {
      return { kind: "error", message: issueMessage };
    }
    return {
      kind: "error",
      message: body?.error?.message ?? "Could not save your settings. Please try again.",
    };
  } catch {
    return { kind: "error", message: "Could not reach the server. Check your connection and try again." };
  }
}

export async function completeOnboarding(
  workspaceId: number,
  days: number,
  signal: AbortSignal,
): Promise<{ kind: "ok" } | { kind: "error"; message: string }> {
  if (!validSyncDays(days)) return { kind: "error", message: syncDaysError };
  return patchOnboardingSettings(workspaceId, { meta_sync_days: days, onboarding_completed_at: new Date().toISOString() }, signal);
}

export async function fetchOnboardingZernioEnabled(
  workspaceId: number,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const response = await fetch(`/api/meta/connections?workspace_id=${workspaceId}`, { signal });
    if (!response.ok) return false;
    const body = (await response.json().catch(() => null)) as { zernio_enabled?: unknown } | null;
    return body?.zernio_enabled === true;
  } catch {
    return false;
  }
}

export async function startOnboardingZernioConnect(
  workspaceId: number,
  signal: AbortSignal,
): Promise<{ kind: "ok"; url: string } | { kind: "error"; message: string }> {
  try {
    const response = await fetch("/api/meta/zernio/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace_id: workspaceId }),
      signal,
    });
    const body = (await response.json().catch(() => null)) as {
      url?: unknown;
      error?: { message?: string; reason?: string };
    } | null;
    if (!response.ok) {
      return {
        kind: "error",
        message: response.status === 402 ? "Connect Meta requires Vayu Cloud. Upload a CSV or upgrade in Settings → Billing." : body?.error?.message ?? "Could not start Meta sign-in right now. You can connect from Settings anytime.",
      };
    }
    const safeUrl = safeZernioRedirectUrl(body?.url);
    if (!safeUrl) {
      return {
        kind: "error",
        message: "Received an invalid Meta sign-in link. You can connect from Settings anytime.",
      };
    }
    return { kind: "ok", url: safeUrl };
  } catch {
    return { kind: "error", message: "Could not reach the server. Check your connection and try again." };
  }
}
