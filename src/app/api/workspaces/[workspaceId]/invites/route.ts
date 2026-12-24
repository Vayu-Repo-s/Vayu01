import { NextResponse, type NextRequest } from "next/server";
import { apiError, readJson, requireWorkspaceManager, selectAll } from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import {
  INVITE_COLUMNS,
  createInviteArgs,
  createInviteSchema,
  inviteErrorResponse,
  invitePath,
  parseCreatedInvite,
} from "@/lib/invites/invites";

/**
 * GET  /api/workspaces/:workspaceId/invites (Owner/Admin)
 *      Every invite of the workspace (pending, accepted, revoked, expired),
 *      newest first. Never carries a token or its hash.
 * POST /api/workspaces/:workspaceId/invites (Owner/Admin)
 *      Body: { email, role: "editor" | "admin", editor_id? }
 *      editor_id (only with role "editor") links the invitee to that editor
 *      profile on accept. Only the owner may invite an admin. The invite
 *      expires after 7 days.
 *      201 { invite, token, invite_path }: the token is shown this once and
 *      never stored in clear. Send invite_path to the invitee.
 *
 * Responses: 400 invalid body; 403 an admin inviting an admin; 404 editor
 * not in this workspace; 409 a pending invite already exists for this email
 * or editor; 422 the editor is archived or already linked to a user.
 */

type Context = { params: Promise<{ workspaceId: string }> };

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(_request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const result = await selectAll((from, to) =>
    supabase
      .from("workspace_invites")
      .select(INVITE_COLUMNS)
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, to),
  );
  if (result.kind === "error") return apiError("server_error", "Could not load invites.");
  return NextResponse.json({ invites: result.rows });
}

export async function POST(request: NextRequest, { params }: Context) {
  const access = await requireWritableManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId, role } = access.ctx;

  const body = await readJson(request, createInviteSchema);
  if (body.kind === "error") return body.response;
  // The RPC checks this too; answering here skips a round trip.
  if (body.data.role === "admin" && role !== "owner") {
    return apiError("forbidden", "Only the workspace owner can invite or revoke admins.", { reason: "invite_owner_only" });
  }

  const { data, error } = await supabase.rpc("create_workspace_invite", createInviteArgs({ workspaceId, invite: body.data }));
  if (error) return inviteErrorResponse({ error, fallbackMessage: "Could not create the invite." });
  const created = parseCreatedInvite(data);
  if (created === null) return apiError("server_error", "Could not create the invite.");
  return NextResponse.json(
    { invite: created.invite, token: created.token, invite_path: invitePath(created.token) },
    { status: 201, headers: NO_STORE },
  );
}
