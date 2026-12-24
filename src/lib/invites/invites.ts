import "server-only";
import type { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, writeErrorResponse } from "@/lib/api/http";
import type { Database } from "@/lib/supabase/database.types";

/**
 * Workspace invites (migration 20261219093021_workspace_invites).
 *
 * An Owner/Admin creates an invite through the create_workspace_invite RPC,
 * which makes a 32-byte random token, stores only its SHA-256 hash and
 * returns the token once. The invitee signs in with the invited, confirmed
 * email and calls accept_workspace_invite with the token, which adds the
 * membership and links the editor profile, if the invite names one.
 * The owner may invite admins and editors; an admin may invite editors only.
 */

/** Every column a client may read. token_hash has no select grant and is never listed. */
export const INVITE_COLUMNS =
  "id, workspace_id, email, role, editor_id, created_at, expires_at, invited_by, accepted_at, accepted_by, revoked_at, revoked_by";

export const MEMBER_COLUMNS = "user_id, role, created_at";

const MAX_EMAIL = 320;

/** Trimmed and lower-cased, as the database stores and compares it. */
export const inviteEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(MAX_EMAIL, `must be at most ${MAX_EMAIL} characters`)
  .pipe(z.email("must be an email address"));

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** editor_id (link the invitee to an existing editor profile) is only allowed with role "editor". */
export const createInviteSchema = z.discriminatedUnion("role", [
  z.strictObject({ email: inviteEmailSchema, role: z.literal("editor"), editor_id: id.optional() }),
  z.strictObject({ email: inviteEmailSchema, role: z.literal("admin") }),
]);

export type CreateInvite = z.infer<typeof createInviteSchema>;

/** The create_workspace_invite arguments for a parsed body. */
export function createInviteArgs({
  workspaceId,
  invite,
}: {
  workspaceId: number;
  invite: CreateInvite;
}): Database["public"]["Functions"]["create_workspace_invite"]["Args"] {
  const base = { p_workspace_id: workspaceId, p_email: invite.email };
  switch (invite.role) {
    case "editor":
      return invite.editor_id === undefined
        ? { ...base, p_role: "editor" }
        : { ...base, p_role: "editor", p_editor_id: invite.editor_id };
    case "admin":
      return { ...base, p_role: "admin" };
    default: {
      const unreachable: never = invite;
      return unreachable;
    }
  }
}

/** The token create_workspace_invite returns: 32 random bytes, base64url without padding. */
export const INVITE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Any string, of any length: the route checks the token's shape itself, so a
 * malformed token (too short, too long, wrong characters) gets the same 404 as
 * an unknown one. Only a missing or non-string token is a 400.
 */
export const acceptInviteSchema = z.strictObject({ token: z.string() });

export function isInviteToken(token: string): boolean {
  return INVITE_TOKEN.test(token);
}

/**
 * The app page that accepts an invite. The token is the secret: share this path
 * only with the invitee. It is in the fragment, which browsers never send, so it
 * can't reach a server log, a proxy or a Referer header.
 */
export function invitePath(token: string): string {
  return `/invite#token=${encodeURIComponent(token)}`;
}

const timestamp = z.string().min(1);
const inviteRole = z.enum(["admin", "editor"]);

const createdInviteSchema = z.object({
  id,
  workspace_id: id,
  email: z.string(),
  role: inviteRole,
  editor_id: id.nullable(),
  created_at: timestamp,
  expires_at: timestamp,
  invited_by: z.string().nullable(),
  token: z.string().regex(INVITE_TOKEN),
});

export const inviteRowSchema = z.object({
  id,
  workspace_id: id,
  email: z.string(),
  role: inviteRole,
  editor_id: id.nullable(),
  created_at: timestamp,
  expires_at: timestamp,
  invited_by: z.string().nullable(),
  accepted_at: timestamp.nullable(),
  accepted_by: z.string().nullable(),
  revoked_at: timestamp.nullable(),
  revoked_by: z.string().nullable(),
});

const acceptedInviteSchema = z.object({
  workspace_id: id,
  role: z.enum(["owner", "admin", "editor"]),
  editor_id: id.nullable(),
});

export type CreatedInvite = { invite: Omit<z.infer<typeof createdInviteSchema>, "token">; token: string };
export type InviteRow = z.infer<typeof inviteRowSchema>;
export type AcceptedInvite = z.infer<typeof acceptedInviteSchema>;

/** The one row a set-returning RPC gives back, checked; null when the shape is not what the migration returns. */
function onlyRow<T>(data: unknown, schema: z.ZodType<T>): T | null {
  const parsed = z.array(schema).length(1).safeParse(data);
  return parsed.success ? parsed.data[0] : null;
}

/** create_workspace_invite output, with the token split from the invite metadata. */
export function parseCreatedInvite(data: unknown): CreatedInvite | null {
  const row = onlyRow(data, createdInviteSchema);
  if (row === null) return null;
  const { token, ...invite } = row;
  return { invite, token };
}

export function parseRevokedInvite(data: unknown): InviteRow | null {
  return onlyRow(data, inviteRowSchema);
}

export function parseAcceptedInvite(data: unknown): AcceptedInvite | null {
  return onlyRow(data, acceptedInviteSchema);
}

/**
 * The one answer for every token that can't be used: unknown, malformed,
 * expired, revoked, already accepted, or for another (or unconfirmed) email.
 * Telling these apart would let a caller probe tokens or learn who was invited.
 */
export function invalidInviteResponse(): NextResponse {
  return apiError(
    "not_found",
    "This invite link is invalid or has expired, or you're signed in with a different email than the one invited.",
    { reason: "invite_invalid" },
  );
}

const NOT_FOUND: ReadonlyMap<string, string> = new Map([
  ["workspace_not_found", "Workspace not found."],
  ["invite_not_found", "Invite not found."],
]);

const CONFLICTS: ReadonlyMap<string, string> = new Map([
  ["invite_closed", "This invite was already accepted or revoked."],
  ["invite_editor_unavailable", "The editor profile on this invite is archived or already linked to someone else. Ask for a new invite."],
  ["editor_profile_exists", "You already have an editor profile in this workspace. Ask an owner or admin to sort it out."],
]);

const FORBIDDEN: ReadonlyMap<string, string> = new Map([["invite_owner_only", "Only the workspace owner can invite or revoke admins."]]);

const INVALID: ReadonlyMap<string, string> = new Map([
  ["invalid_email", "email must be an email address."],
  ["invalid_invite_role", "role must be admin or editor."],
  ["invite_editor_role", "editor_id can only be set on an editor invite."],
]);

const UNPROCESSABLE: ReadonlyMap<string, string> = new Map([
  ["editor_archived", "This editor is archived. Reactivate them first."],
  ["editor_already_linked", "This editor profile is already linked to a user."],
]);

/** Map a Postgres error from an invite RPC (see the RAISEs in the migration) to an API error. */
export function inviteErrorResponse({
  error,
  fallbackMessage,
}: {
  error: { code?: string; message: string; hint?: string; details?: string };
  fallbackMessage: string;
}): NextResponse {
  const hint = error.hint ?? "";
  switch (error.code) {
    case "P0002": {
      if (hint === "invite_invalid") return invalidInviteResponse();
      return apiError("not_found", NOT_FOUND.get(hint) ?? "Not found.");
    }
    case "55000": {
      const message = CONFLICTS.get(hint);
      return message === undefined
        ? apiError("conflict", "This invite changed meanwhile. Reload and try again.")
        : apiError("conflict", message, { reason: hint });
    }
    case "42501": {
      const message = FORBIDDEN.get(hint);
      return message === undefined ? apiError("forbidden", "You can't do this.") : apiError("forbidden", message, { reason: hint });
    }
    case "22023": {
      const message = INVALID.get(hint);
      return message === undefined
        ? apiError("invalid_request", "Invalid request.")
        : apiError("invalid_request", message, { reason: hint });
    }
    case "23505": // a pending invite already exists for this email or editor profile
      return apiError("conflict", "A pending invite already exists for this email or editor. Revoke it first.", {
        reason: "invite_pending",
      });
    case "23503": // editor_id is not an editor of this workspace
      return apiError("not_found", "Editor not found.");
    case "23514": {
      const message = UNPROCESSABLE.get(hint);
      if (message !== undefined) return apiError("unprocessable", message, { reason: hint });
      return writeErrorResponse({ error, conflictMessage: "This invite already exists.", fallbackMessage });
    }
    default:
      return writeErrorResponse({ error, conflictMessage: "This invite already exists.", fallbackMessage });
  }
}
