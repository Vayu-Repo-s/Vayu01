import "server-only";
import type { NextResponse } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api/http";
import { Constants } from "@/lib/supabase/database.types";
import { displayNameSchema } from "@/lib/workspaces/catalog";

/**
 * Workspace join codes (Migration 8, 20261220113848_locked_onboarding_join_codes).
 *
 * An Owner/Admin rotates a reusable code (rotate_workspace_join_code: the
 * code is returned once, only its SHA-256 is stored) or disables it. Any
 * signed-in user can then join that workspace as an editor or intern with
 * join_workspace_with_code, which adds the membership and the editors row in
 * one transaction. Unknown, malformed and disabled codes get one answer, and
 * a user is held off after 5 failed attempts in 15 minutes.
 */

/** Every column a client may read. code_hash has no select grant and is never listed. */
export const JOIN_CODE_STATUS_COLUMNS = "enabled, rotated_at, disabled_at";

const MAX_CODE_INPUT = 64;

/**
 * The code is any string up to 64 characters: the database normalises it and
 * checks its shape, so a malformed code gets the same 404 as an unknown one
 * (and counts as a failed attempt). Only a missing, non-string or oversized
 * code is a 400.
 */
export const joinRequestSchema = z.strictObject({
  code: z.string().max(MAX_CODE_INPUT, `must be at most ${MAX_CODE_INPUT} characters`),
  display_name: displayNameSchema,
  level: z.enum(Constants.public.Enums.editor_level),
});

export type JoinRequest = z.infer<typeof joinRequestSchema>;

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.string().min(1);

export type JoinCodeStatus = { enabled: boolean; rotated_at: string | null; disabled_at: string | null };

/** No code yet reads as disabled, never rotated. */
export const NO_JOIN_CODE: JoinCodeStatus = { enabled: false, rotated_at: null, disabled_at: null };

const statusSchema = z.object({
  enabled: z.boolean(),
  rotated_at: timestamp.nullable(),
  disabled_at: timestamp.nullable(),
});

const rotatedSchema = z.object({
  code: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/),
  enabled: z.literal(true),
  rotated_at: timestamp,
});

const joinOutcomeSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("joined"),
    workspace_id: id,
    role: z.literal("editor"),
    editor_id: id,
    level: z.enum(Constants.public.Enums.editor_level),
  }),
  z.object({ outcome: z.literal("invalid") }),
  z.object({ outcome: z.literal("throttled"), retry_after_seconds: z.number().int().positive() }),
  z.object({ outcome: z.literal("already_member") }),
  z.object({ outcome: z.literal("editor_profile_exists") }),
]);

export type JoinOutcome = z.infer<typeof joinOutcomeSchema>;
export type RotatedJoinCode = z.infer<typeof rotatedSchema>;

/** The one row a set-returning RPC gives back, checked; null when the shape is not what the migration returns. */
function onlyRow<T>(data: unknown, schema: z.ZodType<T>): T | null {
  const parsed = z.array(schema).length(1).safeParse(data);
  return parsed.success ? parsed.data[0] : null;
}

/** A workspace_join_codes row (or none) as the status the API returns. */
export function parseJoinCodeStatus(data: unknown): JoinCodeStatus | null {
  if (data === null) return NO_JOIN_CODE;
  const parsed = statusSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

export function parseRotatedJoinCode(data: unknown): RotatedJoinCode | null {
  return onlyRow(data, rotatedSchema);
}

export function parseDisabledJoinCode(data: unknown): JoinCodeStatus | null {
  return onlyRow(data, statusSchema);
}

export function parseJoinOutcome(data: unknown): JoinOutcome | null {
  return onlyRow(data, joinOutcomeSchema);
}

/** The one answer for every code that can't be used: unknown, malformed or disabled. */
export function invalidJoinCodeResponse(): NextResponse {
  return apiError("not_found", "This join code is invalid or has been turned off. Ask an admin for the current code.", {
    reason: "join_code_invalid",
  });
}

/** Map a Postgres error from a join-code RPC (see the RAISEs in the migration) to an API error. */
export function joinCodeErrorResponse({
  error,
  fallbackMessage,
}: {
  error: { code?: string; message: string; hint?: string };
  fallbackMessage: string;
}): NextResponse {
  switch (error.code) {
    case "P0002":
      return apiError("not_found", "Workspace not found.");
    case "22023":
      return error.hint === "invalid_display_name"
        ? apiError("invalid_request", "display_name must be 1 to 120 characters.", { reason: error.hint })
        : apiError("invalid_request", "Invalid request.");
    case "23505": // a concurrent join or invite accept added this user first
      return apiError("conflict", "You're already a member of this workspace.", { reason: "already_member" });
    case "42501":
      return apiError("forbidden", "You can't do this.");
    default:
      return apiError("server_error", fallbackMessage);
  }
}
