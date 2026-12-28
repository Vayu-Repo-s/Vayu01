import "server-only";
import type { NextResponse } from "next/server";
import { apiError, type UserClient } from "@/lib/api/http";
import { isBillingEnabled } from "./config";
import { getBillingState } from "./state";

/** Cloud features require a manager. Self-hosted installations skip billing. */
export async function requireActiveBilling({
  supabase,
  workspaceId,
}: {
  supabase: UserClient;
  workspaceId: number;
}): Promise<NextResponse | null> {
  if (!isBillingEnabled()) return null;
  const state = await getBillingState({ supabase, workspaceId });
  switch (state.kind) {
    case "manager":
      return state.billing.has_cloud ? null : apiError("billing_required", "Upgrade to Vayu Cloud to use this feature.", { reason: "cloud_required" });
    case "editor":
      return apiError("forbidden", "Workspace manager access required.");
    case "not_found":
      return apiError("not_found", "Workspace not found.");
    case "error":
      return apiError("server_error", "Could not check the workspace's plan.");
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
}
