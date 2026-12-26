import "server-only";
import type { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { apiError, writeErrorResponse, type UserClient } from "@/lib/api/http";
import { clearWorkspaceCookie, listMyWorkspaces, WORKSPACE_COOKIE } from "./selection";

/** Leaving a workspace, making an admin an owner, deleting a workspace (Migration 32). */

const roleSchema = z.enum(["owner", "admin", "editor"]);
const idSchema = z.number().int().positive();

const leftRows = z
  .array(z.strictObject({ workspace_id: idSchema, role: roleSchema, unlinked_editor_id: idSchema.nullable() }))
  .length(1);
const promotedRows = z.array(z.strictObject({ user_id: z.guid(), role: z.literal("owner") })).length(1);
const deletedSchema = z.strictObject({
  cleanup_ids: z.array(idSchema),
  cancel_cleanup_id: idSchema.nullable(),
  plan_transferred: z.boolean(),
  transferred_to_workspace_id: idSchema.nullable(),
});

/** Each is null when the shape is not what the migration returns. */
export function parseLeftWorkspace(data: unknown) {
  const parsed = leftRows.safeParse(data);
  return parsed.success ? parsed.data[0] : null;
}
export function parsePromotedOwner(data: unknown) {
  const parsed = promotedRows.safeParse(data);
  return parsed.success ? parsed.data[0] : null;
}
export function parseDeletedWorkspace(data: unknown) {
  const parsed = deletedSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

type DatabaseError = { code?: string; message: string; hint?: string; details?: string };

const NOT_FOUND: ReadonlyMap<string, string> = new Map([
  ["workspace_not_found", "Workspace not found."],
  ["member_not_found", "Member not found."],
]);

const FORBIDDEN: ReadonlyMap<string, string> = new Map([
  ["member_owner_only", "Only a workspace owner can make someone an owner."],
  ["workspace_owner_only", "Only a workspace owner can delete the workspace."],
]);

/** Map a Postgres error from promote_workspace_owner or delete_workspace to an API error. */
export function lifecycleErrorResponse({ error, fallbackMessage }: { error: DatabaseError; fallbackMessage: string }): NextResponse {
  const hint = error.hint ?? "";
  if (error.code === "P0002") return apiError("not_found", NOT_FOUND.get(hint) ?? "Workspace not found.");
  if (error.code === "42501") {
    const message = FORBIDDEN.get(hint);
    if (message !== undefined) return apiError("forbidden", message, { reason: hint });
  }
  const changed = "The workspace changed meanwhile. Reload and try again.";
  if (hint === "billing_changed") return apiError("conflict", changed, { reason: hint });
  return writeErrorResponse({ error, conflictMessage: changed, fallbackMessage });
}

const LEAVE_RULES: ReadonlyMap<string, string> = new Map([
  ["last_owner_required", "You're the only owner. Make someone else an owner first, or delete the workspace."],
  ["active_billing_payer", "You pay for this workspace's plan. Cancel it in Billing; you can leave once it has ended."],
]);

/** The rules of removing a member, worded for the person who is leaving. */
export function leaveErrorResponse(error: DatabaseError): NextResponse {
  const hint = error.hint ?? "";
  const message = error.code === "23514" ? LEAVE_RULES.get(hint) : undefined;
  if (message !== undefined) return apiError("unprocessable", message, { reason: hint });
  return lifecycleErrorResponse({ error, fallbackMessage: "Could not leave the workspace." });
}

/** The workspace to open after leaving or deleting `goneId`, or null for none (also when the list can't be read). */
export async function nextWorkspaceId({
  request,
  supabase,
  userId,
  goneId,
}: {
  request: NextRequest;
  supabase: UserClient;
  userId: string;
  goneId: number;
}): Promise<number | null> {
  const mine = await listMyWorkspaces({ supabase, userId });
  if (mine.kind === "error") return null;
  const left = mine.workspaces.filter((workspace) => workspace.id !== goneId);
  const preferred = request.cookies.get(WORKSPACE_COOKIE)?.value;
  return (left.find((workspace) => String(workspace.id) === preferred) ?? left[0])?.id ?? null;
}

/** Forget the open workspace, if it is the one that is gone. */
export function forgetWorkspace({ request, response, goneId }: { request: NextRequest; response: NextResponse; goneId: number }): void {
  if (request.cookies.get(WORKSPACE_COOKIE)?.value === String(goneId)) clearWorkspaceCookie(response.cookies);
}
