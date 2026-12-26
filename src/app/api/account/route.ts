import { after, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { retryPendingCleanup, runCleanup } from "@/lib/account/cleanup";
import { confirmPasswordSchema, deleteAccount, identityError, readAccountStatus } from "@/lib/account/deletion";
import { apiError, crossOriginError, readJson, requireUser } from "@/lib/api/http";
import { createAdminClient } from "@/lib/supabase/admin";
import { clearWorkspaceCookie } from "@/lib/workspaces/selection";

/**
 * DELETE /api/account (any signed-in user)
 * Body: { confirm_email, password? }
 *       Deletes the caller's login at once and for good, and signs every device
 *       out. Editor profiles stay in their workspaces, linked to nobody and
 *       without the photo.
 *
 * `confirm_email` is the account's own address, in any case. The caller proves
 * who they are with their password, or by having signed in within the last 15
 * minutes.
 *
 * Responses: 200 { deleted: true }; 403 reason password_incorrect or
 * reauth_required; 422 reason confirm_email_mismatch, or last_owner_required or
 * active_billing_payer with `blockers`; 429 reason password_throttled.
 */

export const maxDuration = 60;

const ROUTE = "/api/account";

const bodySchema = z.object({ confirm_email: z.string().trim().min(1).max(320), password: confirmPasswordSchema });

export async function DELETE(request: NextRequest) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const body = await readJson(request, bodySchema);
  if (body.kind === "error") return body.response;

  const admin = createAdminClient();
  const { supabase, userId } = auth;
  const account = await readAccountStatus({ admin, supabase, userId, route: ROUTE });
  if (account.kind === "error") return account.response;
  if (body.data.confirm_email.toLowerCase() !== account.status.email.toLowerCase()) {
    return apiError("unprocessable", "That isn't the email of this account.", { reason: "confirm_email_mismatch" });
  }
  const unproven = await identityError({ status: account.status, userId, password: body.data.password });
  if (unproven !== null) return unproven;

  const deleted = await deleteAccount({ admin, userId, route: ROUTE });
  if (deleted.kind === "error") return deleted.response;

  after(async () => {
    await runCleanup({ db: admin, ids: deleted.cleanupIds, route: ROUTE });
    await retryPendingCleanup({ db: admin, route: ROUTE });
  });

  // The sessions are gone already, so there is nothing left to sign out of.
  const response = NextResponse.json({ deleted: true });
  for (const { name } of request.cookies.getAll()) {
    if (/^sb-.+-auth-token/.test(name)) response.cookies.set(name, "", { path: "/", sameSite: "lax", maxAge: 0 });
  }
  clearWorkspaceCookie(response.cookies);
  return response;
}
