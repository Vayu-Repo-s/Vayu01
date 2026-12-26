import { syncDaysError } from "./sync-days";
import { isBillingRequired, pausedWriteMessage } from "../_billing/refresh";
import { z } from "zod";
import type { EditorRole, LinkScope } from "@/lib/connect/ad-tree";
import type { Suggestion } from "@/lib/connect/suggestions";
import { CSV_ONLY_MESSAGE, type MetaConnectionMode } from "@/lib/meta/connection-mode";
import { roles } from "../_analytics/model";
export type Editor = {
  id: number;
  display_name: string;
  level: string;
  user_id: string | null;
  avatar_url: string | null;
  notes: string | null;
  weekly_output_target: number | null;
  is_active: boolean;
};
export type Product = {
  id: number;
  name: string;
  breakeven_roas: number | null;
  target_roas: number | null;
  is_active: boolean;
};
export type Invite = {
  id: number;
  email: string;
  role: string;
  editor_id: number | null;
  accepted_at: string | null;
  revoked_at: string | null;
  expires_at: string;
};
export function inviteStatus(i: Invite, now: number) {
  return i.accepted_at
    ? "Accepted"
    : i.revoked_at
      ? "Revoked"
      : Date.parse(i.expires_at) <= now
        ? "Expired"
        : "Pending";
}
export function inviteUrl(origin: string, path: string) {
  if (!/^\/invite#token=[\w-]{43}$/.test(path)) throw new Error("Invalid invitation response");
  return new URL(path, origin).href;
}

export const CSV_MAX_BYTES = 9 * 1024 * 1024;
export const CSV_TOO_LARGE_MESSAGE = "The file is larger than 9 MB. Export a shorter date range.";

export function csvFileError(file: File | null | undefined): string | null {
  if (file instanceof File && file.size > CSV_MAX_BYTES) return CSV_TOO_LARGE_MESSAGE;
  return null;
}
export function textField(data: FormData, key: string) {
  return String(data.get(key) ?? "").trim();
}
export function catalogBody(
  data: FormData,
  kind: "editors" | "products",
  original?: Editor | Product | null,
) {
  const read = (k: string) => textField(data, k);
  const target = (k: string) => (read(k) ? Number(read(k)) : null);
  const fields =
    kind === "editors"
      ? {
          display_name: read("display_name"),
          level: read("level"),
          notes: read("notes") || null,
          avatar_url: read("avatar_url") || null,
          weekly_output_target: target("weekly_output_target"),
        }
      : { name: read("name"), breakeven_roas: target("breakeven_roas"), target_roas: target("target_roas") };
  if (!original) return fields;
  return Object.fromEntries(
    Object.entries(fields).filter(([key, value]) => Reflect.get(original, key) !== value),
  );
}
export function inviteBody(data: FormData, owner: boolean) {
  const role = owner && data.get("role") === "admin" ? "admin" : "editor";
  const editor = data.get("editor_id");
  return {
    email: textField(data, "email"),
    role,
    ...(role === "editor" && editor ? { editor_id: Number(editor) } : {}),
  };
}
export function approval(s: Pick<Suggestion, "approve" | "target"> | undefined) {
  const body = s?.approve;
  return body && body.target.scope === s.target.scope && body.target.id === s.target.id ? body : null;
}
/** What a link without a product is called: the workspace targets apply. */
export const WORKSPACE_DEFAULT_PRODUCT = "Workspace default";

/** The product field of the assign form: blank (the "Workspace default" option) is no product. */
export function productIdField(raw: FormDataEntryValue | null): number | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** POST /links body from the manual assign form; `product_id` is null when no product is chosen. */
export function linkBody({ fields, target }: { fields: FormData; target: { scope: LinkScope; id: number } }) {
  return {
    target,
    editor_id: Number(fields.get("editor_id")),
    product_id: productIdField(fields.get("product_id")),
    role: fields.get("role"),
  };
}

type NamedItem = { id: number; name: string };
/** "Editor · Product · Role" for a link or suggestion; a missing product reads "Workspace default", never "#null". */
export function linkLabel({
  link,
  editors,
  products,
}: {
  link: { editor_id: number; product_id: number | null; role: EditorRole };
  editors: readonly NamedItem[] | undefined;
  products: readonly NamedItem[] | undefined;
}) {
  const editor = editors?.find((e) => e.id === link.editor_id)?.name ?? "#" + link.editor_id;
  const product =
    link.product_id === null
      ? WORKSPACE_DEFAULT_PRODUCT
      : (products?.find((p) => p.id === link.product_id)?.name ?? "Product #" + link.product_id);
  return [editor, product, roles[link.role]].join(" · ");
}

/** The workspace id in an API base such as "/api/workspaces/7". */
export function workspaceIdFromBase(base: string): number | null {
  const match = /^\/api\/workspaces\/(\d+)$/.exec(base);
  return match?.[1] ? Number(match[1]) : null;
}

/**
 * The workspace a `metrics_updated` window event is about. Its payload varies
 * (a sync has connection_id and synced_at; an auto-link has neither), so
 * only `workspaceId` is read.
 */
export function updatedWorkspaceId(event: Event): number | null {
  const detail: unknown = event instanceof CustomEvent ? event.detail : null;
  if (typeof detail !== "object" || detail === null || !("workspaceId" in detail)) return null;
  return typeof detail.workspaceId === "number" ? detail.workspaceId : null;
}

const classifyCountsSchema = z.object({
  auto_linked: z.number().int().nonnegative(),
  review: z.number().int().nonnegative(),
  unmatched: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative().default(0),
  remaining: z.number().int().nonnegative().default(0),
});

/** The one-line result of POST /classify-ad-sets; an unreadable body still reports that the run finished. */
export function classifySummary(body: unknown): string {
  const parsed = classifyCountsSchema.safeParse(body);
  if (!parsed.success) return "Classification finished.";
  const { auto_linked, review, unmatched, errors, remaining } = parsed.data;
  const noun = (n: number) => `${n} ad ${n === 1 ? "set" : "sets"}`;
  const parts = [`Auto-linked ${noun(auto_linked)}`, `${review} for review`, `${unmatched} unmatched`];
  if (errors > 0) parts.push(`${errors} failed (retried next run)`);
  const line = parts.join(" · ");
  return remaining > 0 ? `${line} · ${remaining} more to classify — run it again.` : line;
}

export function connectionBody(
  data: FormData,
  workspace: number,
  mode?: MetaConnectionMode,
) {
  const displayName = textField(data, "display_name");
  const currency = textField(data, "currency");
  const base = {
    workspace_id: workspace,
    ad_account_id: textField(data, "ad_account_id"),
    ...(displayName ? { display_name: displayName } : {}),
    ...(currency ? { currency } : {}),
  };
  if (mode === "csv_only") {
    return { ...base, mode: "csv_only" as const };
  }
  const token = textField(data, "access_token");
  return {
    ...base,
    ...(mode ? { mode } : {}),
    ...(token ? { access_token: token } : {}),
  };
}
export function settingsPatch(data: FormData, original: Record<string, unknown>) {
  const changes: Record<string, number | string | null> = {};
  data.forEach((raw, key) => {
    if (!Object.hasOwn(original, key)) return;
    let value: number | string | null;
    if (key === "win_rule" || key === "win_unit_mode") {
      value = String(raw);
    } else if (key === "editor_spend_currency") {
      const code = String(raw).trim().toUpperCase();
      value = code === "" ? null : code;
    } else {
      value = raw === "" ? null : Number(raw);
    }
    if (original[key] !== value) changes[key] = value;
  });
  return changes;
}
type Problem = { code?: string; message?: string; reason?: string; retry_at?: string; issues?: { path: string; message: string }[]; errors?: string[] };
function formatIssue(issue: { path: string; message: string }) {
  if (issue.path === "meta_sync_days") return syncDaysError;
  if (issue.path === "creative_weight+operations_weight+volume_weight") {
    return issue.message.replace(
      "creative_weight, operations_weight and volume_weight",
      "Creative, Operations and Output Volume weights",
    );
  }
  if (issue.path === "editor_spend_currency") {
    return "Choose the currency for your monthly editor spend.";
  }
  const label = issue.path.includes("+") ? "" : issue.path.replaceAll("_", " ");
  return [label, issue.message].filter(Boolean).join(" ");
}
/**
 * Whether the "Sync started" banner is stale: a reload newer than the one on
 * screen when Sync now was clicked shows the connection no longer syncing
 * (finished, delayed or failed), or no longer listed.
 */
export function syncBannerStale<T extends { id: number; status: string }>({
  started,
  data,
}: {
  started: { id: number; baseline: unknown };
  data: { connections: readonly T[] } | undefined;
}): boolean {
  if (data === undefined || data === started.baseline) return false;
  return data.connections.find((c) => c.id === started.id)?.status !== "syncing";
}

/**
 * Whole seconds to wait before retrying. The Retry-After header is relative to
 * the server's clock, so it wins over retry_at, which depends on this device's.
 */
export function retryWaitSeconds({
  retryAfter,
  retryAt,
  now,
}: {
  retryAfter?: string | null;
  retryAt?: string;
  now: number;
}): number | null {
  const header = retryAfter?.trim() ?? "";
  if (/^\d{1,9}$/.test(header) && Number(header) > 0) return Number(header);
  const at = retryAt ? Date.parse(retryAt) : NaN;
  return Number.isFinite(at) ? Math.max(1, Math.ceil((at - now) / 1000)) : null;
}

export function waitLabel(seconds: number): string {
  if (seconds < 60) return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  const label = `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  return remainder ? `${label} ${remainder} ${remainder === 1 ? "second" : "seconds"}` : label;
}

export function problem(
  status: number,
  error?: Problem,
  secret = false,
  { retryAfter, now = Date.now(), canManage = false }: { retryAfter?: string | null; now?: number; canManage?: boolean } = {},
) {
  if (status === 401) return "Your session expired. Sign in again.";
  if (isBillingRequired(status, error)) return pausedWriteMessage(canManage);
  if (error?.reason === "billing_changed") return "Billing changed. Review the workspace and try again.";
  if (error?.reason === "password_throttled") return "Too many password attempts. Wait a few minutes and try again.";
  if (error?.reason === "password_incorrect") return "That password is incorrect. Try again.";
  if (error?.reason === "reauth_required") return "Verify your identity again to continue.";
  if (error?.reason === "workspace_owner_only") return "Only a Primary Admin can delete a workspace.";
  if (error?.reason === "member_not_admin") return "Only an Admin can be promoted. Refresh the member list.";
  if (status === 403 && error?.reason === "cannot_self_approve") return "You cannot approve your own submission.";
  if (status === 403 && error?.reason === "brief_editor_only")
    return "You need an active editor profile in this workspace to do this.";
  if (status === 403 && error?.reason === "member_owner_only")
    return error.message || "Only a workspace owner can remove an owner or admin.";
  if (status === 403 && error?.reason === "member_manager_only")
    return error.message || "Only owners and admins can do this.";
  if (status === 403) return "You no longer have permission to do this.";
  if (status === 404) return error?.message || "This item could not be found. Reload and try again.";
  if (status === 409 && error?.reason === "api_account_exists") {
    return (
      error.message ||
      "This ad account already has a saved access token. You can import a CSV into it as it is."
    );
  }
  if (status === 409 && error?.reason === "wrong_ad_account") {
    return (
      error.message ||
      "This file has ads that belong to another ad account in this workspace. Choose that account, or export the right one."
    );
  }
  if (status === 409 && error?.reason === "zernio_reconnect_required") {
    return error.message || "Your Meta sign-in expired. Click Connect Meta to sign in again.";
  }
  if (status === 409 && error?.reason === "zernio_not_connected") {
    return error.message || "Sign in with Connect Meta first.";
  }
  if (status === 409 && error?.reason === "sync_running") {
    return error.message || "A sync is running for this ad account. Try again when it has finished.";
  }
  if (status === 409 && error?.reason === "currency_mismatch") {
    return error.message || "This ad account's saved history is in another currency.";
  }
  if (status === 422 && error?.reason === "ad_account_unavailable") {
    return error.message || "The connected Meta login can't read this ad account.";
  }
  if (status === 422 && error?.reason === "active_billing_payer") {
    return (
      error.message ||
      "This person pays for the plan. Cancel it first; you can remove them once the paid period ends."
    );
  }
  if (status === 422 && error?.reason === "last_owner_required") {
    return error.message || "A workspace needs at least one owner.";
  }
  if (status === 422 && error?.reason === "csv_only") {
    return error.message || CSV_ONLY_MESSAGE;
  }
  if (status === 429) {
    const wait = retryWaitSeconds({ retryAfter, retryAt: error?.retry_at, now });
    if (error?.reason === "avatar_upload_throttled") {
      return wait === null
        ? "Too many photo uploads. Wait a few minutes and retry."
        : `Too many photo uploads. Try again in ${waitLabel(wait)}.`;
    }
    if (error?.reason === "zernio_throttled") {
      return wait === null
        ? "Meta asked us to slow down. Wait a minute and retry."
        : `Meta asked us to slow down. Try again in ${waitLabel(wait)}.`;
    }
    // Meta's own rate limit pauses the sync; nothing resumes it until someone clicks Sync now again.
    const lead = error?.code === "throttled" ? "Paused by Meta's rate limit." : "Sync is temporarily limited.";
    return wait === null
      ? `${lead} Wait a few minutes and retry.`
      : `${lead} Try again in ${waitLabel(wait)}.`;
  }
  if (status === 502 && error?.reason === "zernio_failed") {
    return error.message || "Meta could not be reached. Try again.";
  }
  if (status === 503 && error?.reason === "zernio_disabled") {
    return error.message || "Connect Meta isn't set up on this server.";
  }
  if (status === 503 && error?.reason === "app_url_missing") {
    return error.message || "Set APP_URL on this server to use Connect Meta.";
  }
  if (status === 503 && error?.reason === "zernio_unavailable") {
    return error.message || "Connect Meta is temporarily unavailable. Try again shortly.";
  }
  if (secret) return "Could not save the account. Check the account ID, currency and access token.";
  if (status === 422 && error?.issues?.length === 1 && error.issues[0]?.path === "editor_spend_currency") {
    return "Choose the currency for your monthly editor spend.";
  }
  const details = error?.issues?.map(formatIssue) ?? error?.errors ?? [];
  const summary = details.slice(0, 6);
  if (details.length > 6) summary.push(`(+${details.length - 6} more)`);
  return [error?.message || "Request failed. Please try again.", ...summary].join(" ");
}

export function syncCoverage(
  days: number | undefined,
  account: { synced_days_count?: number; pending_backfill_days?: number; status: string },
) {
  const { synced_days_count: synced, pending_backfill_days: pending, status } = account;
  if (!days || synced === undefined || pending === undefined) return null;
  const progress = `Synced ${synced} of ${days} ${days === 1 ? "day" : "days"}`;
  const remaining = pending > 0 && status !== "syncing";
  return {
    text: remaining ? `${progress} · ${pending} ${pending === 1 ? "day" : "days"} ready to sync` : progress,
    continueSync: remaining && pending > 1 && synced > 0,
  };
}
