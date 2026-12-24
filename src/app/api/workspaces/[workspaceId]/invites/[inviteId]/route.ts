import { NextResponse, type NextRequest } from "next/server";
import { apiError, crossOriginError, parseId, requireWorkspaceManager } from "@/lib/api/http";
import { inviteErrorResponse, parseRevokedInvite } from "@/lib/invites/invites";

/**
 * DELETE /api/workspaces/:workspaceId/invites/:inviteId (Owner/Admin)
 *        Revokes a pending (or expired) invite; the row stays for the record.
 *        An admin may revoke editor invites only.
 *
 * Responses: 200 { invite }; 403 an admin revoking an admin invite;
 * 404 no such invite in this workspace; 409 already accepted or revoked.
 */

type Context = { params: Promise<{ workspaceId: string; inviteId: string }> };

export async function DELETE(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const raw = await params;
  const access = await requireWorkspaceManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const inviteId = parseId(raw.inviteId);
  if (inviteId === null) return apiError("not_found", "Invite not found.");

  const { data, error } = await supabase.rpc("revoke_workspace_invite", { p_workspace_id: workspaceId, p_invite_id: inviteId });
  if (error) return inviteErrorResponse({ error, fallbackMessage: "Could not revoke the invite." });
  const invite = parseRevokedInvite(data);
  if (invite === null) return apiError("server_error", "Could not revoke the invite.");
  return NextResponse.json({ invite });
}
