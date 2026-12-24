import "server-only";
import type { NextResponse } from "next/server";
import {
  apiError,
  requireWorkspaceManager,
  requireWorkspaceMember,
  type ManagerContext,
  type MemberContext,
  type UserClient,
} from "@/lib/api/http";
import { isBillingEnabled } from "./config";
import { getBillingState } from "./state";

/**
 * The soft lock: a workspace without a live trial or plan can be read but not
 * changed. Every route that changes workspace data goes through here, except
 * the ones listed in guard.test.ts, which fails when a new route has no check.
 *
 * It is a product rule, not a security boundary: RLS stays the authorisation
 * layer.
 */

/** The same words for every role: an editor learns nothing about a plan. */
export function billingRequiredResponse(): NextResponse {
  return apiError("billing_required", "This workspace is paused. The workspace owner can turn it back on in Settings.");
}

/** 402 when the workspace is paused, 500 when that can't be told, else null. No query while billing is off. */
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
      return state.billing.access === "full" ? null : billingRequiredResponse();
    case "editor":
      return state.access === "full" ? null : billingRequiredResponse();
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

type Result<Context> = { kind: "ok"; ctx: Context } | { kind: "error"; response: NextResponse };

/** requireWorkspaceManager for a route that changes something: also 402 while the workspace is paused. */
export async function requireWritableManager(rawWorkspaceId: string): Promise<Result<ManagerContext>> {
  return whenActive(await requireWorkspaceManager(rawWorkspaceId));
}

/** requireWorkspaceMember for a route that changes something: also 402 while the workspace is paused. */
export async function requireWritableMember(rawWorkspaceId: string): Promise<Result<MemberContext>> {
  return whenActive(await requireWorkspaceMember(rawWorkspaceId));
}

async function whenActive<Context extends { supabase: UserClient; workspaceId: number }>(
  auth: Result<Context>,
): Promise<Result<Context>> {
  if (auth.kind === "error") return auth;
  const paused = await requireActiveBilling(auth.ctx);
  return paused === null ? auth : { kind: "error", response: paused };
}
