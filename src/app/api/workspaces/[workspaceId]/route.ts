import { after, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { retryPendingCleanup, runCleanup } from "@/lib/account/cleanup";
import { confirmPasswordSchema, identityError, readAccountStatus } from "@/lib/account/deletion";
import { apiError, crossOriginError, readJson, requireWorkspaceMember } from "@/lib/api/http";
import { isBillingEnabled } from "@/lib/billing/config";
import { reportServerError } from "@/lib/monitoring/posthog-server";
import { createAdminClient } from "@/lib/supabase/admin";
import { forgetWorkspace, lifecycleErrorResponse, nextWorkspaceId, parseDeletedWorkspace } from "@/lib/workspaces/lifecycle";
import { isZernioEnabled } from "@/lib/zernio/env";

/**
 * DELETE /api/workspaces/:workspaceId (Owner only)
 * Body: { confirm_name, password? }
 *       Deletes the workspace and everything in it, at once and for good. Also
 *       works while it is paused.
 *
 * `confirm_name` is the workspace's exact name. The caller proves who they are
 * with their password, or by having signed in within the last 15 minutes.
 *
 * A plan or free period moves to another workspace of the same owner when there
 * is one that needs it. A plan that doesn't move is cancelled at Dodo before the
 * answer, also when only the free period moved (`transferred` with
 * `subscription_cancel_scheduled` true). Stored photos and the Facebook login go right after the answer. What
 * fails is kept and tried again (src/lib/account/cleanup.ts).
 *
 * Responses: 200 { deleted: true, workspace_id, next_workspace_id,
 * billing_outcome, billing_transferred_to_workspace_id,
 * subscription_cancel_scheduled }. `billing_outcome` is `none`, `transferred`,
 * `cancel_scheduled`, or `cancel_pending` when Dodo couldn't be reached yet.
 * 403 reason workspace_owner_only, password_incorrect or reauth_required; 404
 * not a member; 409 reason billing_changed; 422 reason confirm_name_mismatch;
 * 429 reason password_throttled.
 */

export const maxDuration = 60;

const ROUTE = "/api/workspaces/[workspaceId]";

const bodySchema = z.object({ confirm_name: z.string().max(1000), password: confirmPasswordSchema });

type Context = { params: Promise<{ workspaceId: string }> };

export async function DELETE(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const access = await requireWorkspaceMember((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, userId, workspaceId, role } = access.ctx;
  if (role !== "owner") {
    return apiError("forbidden", "Only a workspace owner can delete the workspace.", { reason: "workspace_owner_only" });
  }
  const body = await readJson(request, bodySchema);
  if (body.kind === "error") return body.response;

  const admin = createAdminClient();
  const account = await readAccountStatus({ admin, supabase, userId, route: ROUTE });
  if (account.kind === "error") return account.response;
  const unproven = await identityError({ status: account.status, userId, password: body.data.password });
  if (unproven !== null) return unproven;

  // Checks the role and the name again, under its locks.
  const { data, error } = await admin.rpc("delete_workspace", {
    p_workspace_id: workspaceId,
    p_user_id: userId,
    p_confirm_name: body.data.confirm_name,
    p_billing_enabled: isBillingEnabled(),
    p_zernio_enabled: isZernioEnabled(),
  });
  if (error) return lifecycleErrorResponse({ error, fallbackMessage: "Could not delete the workspace." });
  const deleted = parseDeletedWorkspace(data);
  if (deleted === null) {
    reportServerError(new Error("delete_workspace returned an unexpected shape."), { code: "server_database_error", route: ROUTE, routeType: "route" });
    return apiError("server_error", "Could not confirm the deletion. Reload the page.");
  }

  const cancelId = deleted.cancel_cleanup_id;
  // Only the plan's cancellation is part of the answer, so the rest doesn't hold it up.
  after(async () => {
    await runCleanup({ db: admin, ids: deleted.cleanup_ids.filter((id) => id !== cancelId), route: ROUTE });
    await retryPendingCleanup({ db: admin, route: ROUTE });
  });
  const cancelled = cancelId !== null && (await runCleanup({ db: admin, ids: [cancelId], route: ROUTE })).has(cancelId);

  const billingOutcome = deleted.plan_transferred
    ? "transferred"
    : cancelId === null
      ? "none"
      : cancelled
        ? "cancel_scheduled"
        : "cancel_pending";
  const response = NextResponse.json({
    deleted: true,
    workspace_id: workspaceId,
    next_workspace_id: await nextWorkspaceId({ request, supabase, userId, goneId: workspaceId }),
    billing_outcome: billingOutcome,
    billing_transferred_to_workspace_id: deleted.transferred_to_workspace_id,
    subscription_cancel_scheduled: cancelled,
  });
  forgetWorkspace({ request, response, goneId: workspaceId });
  return response;
}
