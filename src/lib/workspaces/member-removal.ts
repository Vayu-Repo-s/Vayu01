import "server-only";
import type { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, writeErrorResponse } from "@/lib/api/http";

/** remove_workspace_member (migration 20261224082059_access_and_privacy_hardening) returns this one row. */
const removedMemberSchema = z.strictObject({
  user_id: z.guid(),
  role: z.enum(["owner", "admin", "editor"]),
  unlinked_editor_id: z.number().int().positive().nullable(),
});

export type RemovedMember = z.infer<typeof removedMemberSchema>;

/** Null when the shape is not what the migration returns. */
export function parseRemovedMember(data: unknown): RemovedMember | null {
  const parsed = z.array(removedMemberSchema).length(1).safeParse(data);
  return parsed.success ? parsed.data[0] : null;
}

/** A member's user id from a path segment, else null. */
export function parseMemberId(value: string): string | null {
  const parsed = z.guid().safeParse(value);
  return parsed.success ? parsed.data : null;
}

const NOT_FOUND: ReadonlyMap<string, string> = new Map([
  ["workspace_not_found", "Workspace not found."],
  ["member_not_found", "Member not found."],
]);

const FORBIDDEN: ReadonlyMap<string, string> = new Map([
  ["member_manager_only", "Only owners and admins can do this."],
  ["member_owner_only", "Only a workspace owner can remove an owner or admin."],
]);

/** Map a Postgres error from remove_workspace_member to an API error. */
export function memberErrorResponse(error: { code?: string; message: string; hint?: string; details?: string }): NextResponse {
  const hint = error.hint ?? "";
  if (error.code === "P0002") return apiError("not_found", NOT_FOUND.get(hint) ?? "Member not found.");
  if (error.code === "42501") {
    const message = FORBIDDEN.get(hint);
    if (message !== undefined) return apiError("forbidden", message, { reason: hint });
  }
  return writeErrorResponse({
    error,
    conflictMessage: "This member changed meanwhile. Reload and try again.",
    fallbackMessage: "Could not remove the member.",
  });
}
