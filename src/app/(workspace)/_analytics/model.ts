import type { Scoreboard, EditorDetail } from "@/lib/analytics/payloads";
export type Editor = Scoreboard["editors"][number];
export type Video = EditorDetail["units"][number];
export type Product = { id: number; name: string; is_active: boolean };
export type Profile = { id: number; user_id: string | null };
export type Invite = {
  editor_id: number | null;
  accepted_at: string | null;
  revoked_at: string | null;
  expires_at: string;
};
export const roles = { full: "Full video", hook: "Hook", body: "Body", cta: "CTA" };
export const tiers = {
  excellent: "Excellent",
  strong: "Strong",
  needs_coaching: "Needs coaching",
  insufficient_data: "Insufficient data",
};
export const diagnostics = {
  fix_hook: "Fix Hook",
  fix_body: "Fix Body",
  fix_cta_or_lp: "Fix CTA or landing page",
  winner_iterate: "Winner",
  testing_low_spend: "Testing / Low Spend",
  low_data: "Low Data",
} satisfies Record<Video["diagnostic_tag"], string>;
export const quadrants = {
  fast_grinder: "Fast Grinder",
  a_player: "A-Player",
  at_risk: "At Risk",
  slow_winner: "Slow Winner",
} satisfies Record<NonNullable<Editor["matrix_quadrant"]>, string>;
export function quadrant(e: Pick<Editor, "creative_score" | "operations_score" | "matrix_quadrant">) {
  return e.creative_score === null || e.operations_score === null ? null : e.matrix_quadrant;
}

export function filters(params: Pick<URLSearchParams, "get">, today: string) {
  const start = new Date(today + "T00:00:00Z");
  start.setUTCDate(start.getUTCDate() - 29);
  const result = new URLSearchParams({
    from: params.get("from") || start.toISOString().slice(0, 10),
    to: params.get("to") || today,
  });
  for (const key of ["product_id", "role"]) {
    const value = params.get(key);
    if (value) result.set(key, value);
  }
  return result;
}
export function filterError(q: URLSearchParams) {
  const from = q.get("from")!,
    to = q.get("to")!;
  for (const date of [from, to]) {
    if (
      !/^\d{4}-\d\d-\d\d$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date
    )
      return "Choose valid calendar dates.";
  }
  if (from > to) return "Start date must be on or before the end date.";
  if (Date.parse(to) - Date.parse(from) > 365 * 86400000) return "Choose a range of 366 days or fewer.";
  if (q.has("role") && !Object.hasOwn(roles, q.get("role")!)) return "Choose a listed role.";
  const product = q.get("product_id");
  if (product && (!/^[1-9]\d*$/.test(product) || !Number.isSafeInteger(Number(product))))
    return "Choose a listed product.";
  return null;
}
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
export function value(n: number | null, suffix = "") {
  return n === null || !Number.isFinite(n) ? "—" : decimal.format(n) + suffix;
}
export function money(n: number | null, currency: string | null) {
  if (n === null || !Number.isFinite(n)) return "—";
  if (!currency) return n === 0 ? "0" : "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "code" }).format(n);
}
export function ranking<T extends Pick<Editor, "rank" | "is_low_data" | "tier">>(editors: T[]) {
  const ranked: T[] = [],
    unranked: T[] = [];
  for (const e of editors)
    (e.rank !== null && !e.is_low_data && e.tier !== "insufficient_data" ? ranked : unranked).push(e);
  return { ranked: ranked.sort((a, b) => a.rank! - b.rank!), unranked };
}
export function statuses(profiles: Profile[], invites: Invite[], now: number) {
  const result = new Map<number, string>();
  for (const i of invites)
    if (i.editor_id && !i.accepted_at && !i.revoked_at && Date.parse(i.expires_at) > now)
      result.set(i.editor_id, "Invite pending");
  for (const p of profiles) if (p.user_id) result.set(p.id, "Linked");
  return result;
}
export function failure(status: number, reason?: string) {
  if (status === 422) {
    if (reason === "unknown_currency")
      return "An ad account has no currency. Check the account settings before comparing results.";
    if (reason === "mixed_currencies" || reason === "mixed_currency")
      return "This selection includes multiple currencies. Narrow the date range or select one product.";
  }
  if (status === 404) return "This editor or workspace is unavailable.";
  if (status === 401 || status === 403) return "Access has changed. Sign in again to continue.";
  return "Could not load results. Check your connection and try again.";
}

export function operationsLabel(editor: Pick<Editor, "operations_score">) {
  return editor.operations_score == null ? "N/A" : value(editor.operations_score);
}

export function winRateLabel(editor: Pick<Editor, "win_rate_pct" | "winning_units" | "qualified_units">) {
  const rate = editor.qualified_units === 0 ? "—" : value(editor.win_rate_pct, "%");
  return rate + " (" + editor.winning_units + " / " + editor.qualified_units + " qualified)";
}
