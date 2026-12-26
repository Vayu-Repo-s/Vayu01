import Link from "next/link";
import { Users, Trophy } from "lucide-react";
import type { EditorSpendSummary } from "@/lib/validation/editor-spend";
import { money } from "./model";

export type EditorSpendDisplay = {
  monthlySpendText: string;
  costPerWinnerText: string;
  costReason: string;
  showSettingsPrompt: boolean;
};

/**
 * Formats the server-computed `get_editor_spend_summary` payload.
 * Never computes `cost_per_winning_ad` in the browser.
 */
export function describeEditorSpend(summary: EditorSpendSummary): EditorSpendDisplay {
  switch (summary.status) {
    case "ok": {
      const noun = summary.winning_units === 1 ? "winning ad" : "winning ads";
      return {
        monthlySpendText: money(summary.monthly_editor_spend, summary.editor_spend_currency),
        costPerWinnerText: money(summary.cost_per_winning_ad, summary.editor_spend_currency),
        costReason: `${summary.winning_units} ${noun}`,
        showSettingsPrompt: false,
      };
    }
    case "spend_not_set":
      return {
        monthlySpendText: "Not set",
        costPerWinnerText: "—",
        costReason: "Set monthly editor spend in Settings to calculate.",
        showSettingsPrompt: true,
      };
    case "no_winners":
      return {
        monthlySpendText: money(summary.monthly_editor_spend, summary.editor_spend_currency),
        costPerWinnerText: "—",
        costReason: "No winning ads in the last 30 days yet.",
        showSettingsPrompt: false,
      };
    case "currency_mismatch":
      return {
        monthlySpendText: money(summary.monthly_editor_spend, summary.editor_spend_currency),
        costPerWinnerText: "—",
        costReason: `Spend is in ${summary.editor_spend_currency}, ads are in ${summary.ad_currency}.`,
        showSettingsPrompt: false,
      };
    case "mixed_currencies":
      return {
        monthlySpendText: money(summary.monthly_editor_spend, summary.editor_spend_currency),
        costPerWinnerText: "—",
        costReason: "Ad accounts use multiple currencies.",
        showSettingsPrompt: false,
      };
    case "unknown_currency":
      return {
        monthlySpendText: money(summary.monthly_editor_spend, summary.editor_spend_currency),
        costPerWinnerText: "—",
        costReason: "Set a currency on your Meta ad account in Settings.",
        showSettingsPrompt: false,
      };
  }
}

export function EditorSpendCard({ summary }: { summary: EditorSpendSummary }) {
  const display = describeEditorSpend(summary);

  return (
    <section
      className="card enter mt-2.5 p-4"
      style={{ "--i": 2.8 }}
      aria-label="Editor spend and cost per winning ad"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="card-title">Editor economics</h2>
          <span className="tag">Last 30 days</span>
        </div>
        <Link href="/settings?tab=scoring" className="link-more text-xs">
          {display.showSettingsPrompt ? "Set spend in Settings" : "Edit in Settings"}
        </Link>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col rounded-xl bg-background/60 px-4 py-3 ring-1 ring-border/60">
          <span className="stat-label">
            <Users size={15} strokeWidth={1.7} className="stat-icon" aria-hidden />
            Monthly Editor Spend
          </span>
          <div className="mt-1.5 flex flex-wrap items-baseline gap-2">
            <span className="text-[22px] leading-7 font-medium tracking-[-0.015em] tabular-nums text-foreground">
              {display.monthlySpendText}
            </span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {display.showSettingsPrompt ? (
              <Link href="/settings?tab=scoring" className="underline underline-offset-2 hover:text-foreground">
                Add your monthly editor spend in Settings
              </Link>
            ) : (
              "Whole workspace · Private to Owners & Admins"
            )}
          </p>
        </div>

        <div className="flex min-w-0 flex-col rounded-xl bg-background/60 px-4 py-3 ring-1 ring-border/60">
          <span className="stat-label">
            <Trophy size={15} strokeWidth={1.7} className="stat-icon" aria-hidden />
            Cost per Winning Ad
          </span>
          <div className="mt-1.5 flex flex-wrap items-baseline gap-2">
            <span className="text-[22px] leading-7 font-medium tracking-[-0.015em] tabular-nums text-foreground">
              {display.costPerWinnerText}
            </span>
          </div>
          <p className="mt-1 min-w-0 text-xs text-muted-foreground wrap-anywhere">
            {display.costReason}
          </p>
        </div>
      </div>
    </section>
  );
}
