import "server-only";
import { z } from "zod";
import { isBillingEnabled } from "@/lib/billing/config";
import type { PromoUnavailableReason } from "@/lib/promo/code";
import { checkPromoCode } from "@/lib/promo/promo";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Creating a workspace: any signed-in user with a confirmed email, as often as
 * they like.
 *   - billing off (self-hosted): free, with no limit;
 *   - billing on: the first one starts the user's only 3-day trial, later ones
 *     are covered while that trial or a plan of theirs is live. A promo code
 *     gives a new account a longer free period instead; one that can't be used
 *     is refused, never swapped for the 3-day trial.
 */

export const createWorkspaceSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1, "Enter a workspace name")
    .max(120, "Keep the name under 120 characters")
    .refine((value) => !value.includes("\u0000"), "must not contain NUL characters"),
});

const workspaceIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const selfServeSchema = z.tuple([
  z.object({
    workspace_id: workspaceIdSchema,
    trial_ends_at: z.iso.datetime({ offset: true }).nullable(),
    access: z.enum(["full", "paused"]),
  }),
]);

export type CreateWorkspaceResult =
  | { kind: "created"; workspaceId: number; access: "full" | "paused"; trialEndsAt: string | null }
  | { kind: "email_unconfirmed" }
  | { kind: "billing_required" }
  | { kind: "invalid_name" }
  | { kind: "promo_unavailable"; reason: PromoUnavailableReason }
  | { kind: "promo_already_claimed" }
  | { kind: "promo_throttled" }
  | { kind: "error" };

function refusal(hint: string | undefined): CreateWorkspaceResult {
  switch (hint) {
    case "email_unconfirmed":
      return { kind: "email_unconfirmed" };
    case "billing_required":
      return { kind: "billing_required" };
    case "invalid_workspace_name":
      return { kind: "invalid_name" };
    case "promo_already_claimed":
      return { kind: "promo_already_claimed" };
    case "promo_invalid":
      return { kind: "promo_unavailable", reason: "invalid" };
    case "promo_expired":
      return { kind: "promo_unavailable", reason: "expired" };
    case "promo_exhausted":
      return { kind: "promo_unavailable", reason: "exhausted" };
    case "promo_revoked":
      return { kind: "promo_unavailable", reason: "revoked" };
    default:
      return { kind: "error" };
  }
}

/**
 * `userId` must be the verified caller: both RPCs run as the service role.
 * `promoCode` is the visitor's own cookie, checked here; it only counts with
 * billing on. `requestHeaders` say which visitor to count a wrong code against.
 */
export async function createWorkspace({
  userId,
  name,
  promoCode,
  requestHeaders,
}: {
  userId: string;
  name: string;
  promoCode: string | undefined;
  requestHeaders: Headers;
}): Promise<CreateWorkspaceResult> {
  let admin: ReturnType<typeof createAdminClient>;
  try {
    admin = createAdminClient();
  } catch {
    return { kind: "error" };
  }

  if (!isBillingEnabled()) {
    const { data, error } = await admin.rpc("create_free_workspace", { p_user_id: userId, p_name: name });
    if (error) return refusal(error.hint);
    const id = workspaceIdSchema.safeParse(data);
    return id.success ? { kind: "created", workspaceId: id.data, access: "full", trialEndsAt: null } : { kind: "error" };
  }

  if (promoCode !== undefined) {
    // An error inside the creation RPC undoes everything it wrote, so a wrong
    // code is counted here. The RPC decides about every code that exists.
    const promo = await checkPromoCode({ code: promoCode, requestHeaders });
    if (promo.kind === "throttled") return { kind: "promo_throttled" };
    if (promo.kind === "error") return { kind: "error" };
    if (promo.kind === "unavailable" && promo.reason === "invalid") {
      return { kind: "promo_unavailable", reason: "invalid" };
    }
  }

  const { data, error } = await admin.rpc("create_self_serve_workspace", {
    p_user_id: userId,
    p_name: name,
    // Left out without a code, so this also works before Migration 30.
    ...(promoCode === undefined ? {} : { p_promo_code: promoCode }),
  });
  if (error) return refusal(error.hint);
  const parsed = selfServeSchema.safeParse(data);
  if (!parsed.success) return { kind: "error" };
  const [row] = parsed.data;
  return { kind: "created", workspaceId: row.workspace_id, access: row.access, trialEndsAt: row.trial_ends_at };
}
