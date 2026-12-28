import "server-only";
import { z } from "zod";
import { isBillingEnabled } from "@/lib/billing/config";
import type { PromoUnavailableReason } from "@/lib/promo/code";
import { checkPromoCode } from "@/lib/promo/promo";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Hosted accounts can create one Free workspace. Cloud allows more.
 * A promo can only be redeemed on first creation. Self-hosting is unlimited.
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
    access: z.literal("full"),
  }),
]);

export type CreateWorkspaceResult =
  | { kind: "created"; workspaceId: number; access: "full"; trialEndsAt: string | null }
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
