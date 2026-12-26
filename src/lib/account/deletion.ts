import "server-only";
import type { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, type UserClient } from "@/lib/api/http";
import { proofFailure, warnAuth } from "@/lib/auth/errors";
import { isBillingEnabled } from "@/lib/billing/config";
import type { Db } from "@/lib/meta/bookkeeping";
import { reportServerError } from "@/lib/monitoring/posthog-server";
import { createEphemeralClient } from "@/lib/supabase/ephemeral";

const workspaceRefs = z.array(z.strictObject({ id: z.number().int().positive(), name: z.string() }));

const blockersSchema = z.strictObject({
  sole_owner_workspaces: workspaceRefs,
  active_billing_workspaces: workspaceRefs,
});
export type DeletionBlockers = z.infer<typeof blockersSchema>;

/** get_account_deletion_status (Migration 32). */
const statusSchema = z.strictObject({
  email: z.string().min(1),
  providers: z.array(z.string()),
  has_password: z.boolean(),
  signed_in_recently: z.boolean(),
  blockers: blockersSchema,
});
export type AccountStatus = z.infer<typeof statusSchema>;

/** delete_account (Migration 32). */
const deletionSchema = z.discriminatedUnion("deleted", [
  z.strictObject({ deleted: z.literal(false), blockers: blockersSchema }),
  z.strictObject({ deleted: z.literal(true), cleanup_ids: z.array(z.number().int().positive()) }),
]);

/** A password typed to confirm a deletion. Any length: old accounts may predate today's rules. */
export const confirmPasswordSchema = z.string().min(1).max(1000).optional();

type Failure = { kind: "error"; response: NextResponse };

const failed = (): Failure => ({ kind: "error", response: apiError("server_error", "Could not check your account.") });

/** The account behind this request, and whether its session is a fresh sign-in. `userId` must come from requireUser. */
export async function readAccountStatus({
  admin,
  supabase,
  userId,
  route,
}: {
  admin: Db;
  supabase: UserClient;
  userId: string;
  route: string;
}): Promise<{ kind: "ok"; status: AccountStatus } | Failure> {
  const { data: token } = await supabase.auth.getClaims();
  const session = z.guid().safeParse(token?.claims.session_id);
  if (!session.success) return { kind: "error", response: apiError("unauthorized", "Sign in first.") };
  const { data, error } = await admin.rpc("get_account_deletion_status", {
    p_user_id: userId,
    p_session_id: session.data,
    p_billing_enabled: isBillingEnabled(),
  });
  if (error) {
    reportServerError(error, { code: "server_database_error", route, routeType: "route" });
    return failed();
  }
  // Deleted from another device; the token here is only valid until it expires.
  if (data === null) return { kind: "error", response: apiError("unauthorized", "Sign in first.") };
  const status = statusSchema.safeParse(data);
  if (!status.success) {
    reportServerError(status.error, { code: "server_database_error", route, routeType: "route" });
    return failed();
  }
  return { kind: "ok", status: status.data };
}

/**
 * Proof that the account's owner is at the keyboard, not someone who found an
 * open browser: their password, or a session that started within 15 minutes.
 * Null when proven. A wrong password is refused even in a fresh session.
 */
export async function identityError({
  status,
  userId,
  password,
}: {
  status: AccountStatus;
  userId: string;
  password: string | undefined;
}): Promise<NextResponse | null> {
  // An account made with Google has no password to check.
  if (password === undefined || !status.has_password) {
    if (status.signed_in_recently) return null;
    const message = status.has_password ? "Enter your password to confirm." : "Sign in again to confirm it's you.";
    return apiError("forbidden", message, { reason: "reauth_required" });
  }

  // In memory, so the browser's session stays as it is.
  const { auth } = createEphemeralClient();
  const { data, error } = await auth.signInWithPassword({ email: status.email, password });
  if (error) {
    const failure = proofFailure(error);
    switch (failure) {
      case "invalid-link":
        return apiError("forbidden", "That password isn't right.", { reason: "password_incorrect" });
      case "rate-limited":
        return apiError("throttled", "Too many attempts. Wait a few minutes and try again.", { reason: "password_throttled" });
      case "try-again":
        warnAuth("password check before a deletion failed", error);
        return apiError("unavailable", "Could not check your password. Try again.");
      default: {
        const unreachable: never = failure;
        return unreachable;
      }
    }
  }
  // Only the session made for this check. If it fails, the session is simply never used.
  await auth.signOut({ scope: "local" });
  return data.user.id === userId ? null : apiError("forbidden", "That password isn't right.", { reason: "password_incorrect" });
}

/** 422 naming what has to be sorted out first. Ownership comes first: it needs another person. */
function blockedResponse(blockers: DeletionBlockers): NextResponse {
  return blockers.sole_owner_workspaces.length > 0
    ? apiError("unprocessable", "You're the only owner of a workspace. Make someone else an owner, or delete the workspace first.", {
        reason: "last_owner_required",
        blockers,
      })
    : apiError("unprocessable", "You pay for a plan that will renew. Cancel it in Billing first.", {
        reason: "active_billing_payer",
        blockers,
      });
}

/** Deletes the account for good, or changes nothing. The caller has checked the person's identity. */
export async function deleteAccount({
  admin,
  userId,
  route,
}: {
  admin: Db;
  userId: string;
  route: string;
}): Promise<{ kind: "ok"; cleanupIds: number[] } | Failure> {
  const { data, error } = await admin.rpc("delete_account", { p_user_id: userId, p_billing_enabled: isBillingEnabled() });
  if (error) {
    // Two requests at once: the other one deleted it.
    if (error.code === "P0002") return { kind: "error", response: apiError("unauthorized", "Sign in first.") };
    reportServerError(error, { code: "server_database_error", route, routeType: "route" });
    return { kind: "error", response: apiError("server_error", "Could not delete your account.") };
  }
  const result = deletionSchema.safeParse(data);
  if (!result.success) {
    reportServerError(result.error, { code: "server_database_error", route, routeType: "route" });
    return { kind: "error", response: apiError("server_error", "Could not confirm the deletion. Reload the page.") };
  }
  return result.data.deleted
    ? { kind: "ok", cleanupIds: result.data.cleanup_ids }
    : { kind: "error", response: blockedResponse(result.data.blockers) };
}
