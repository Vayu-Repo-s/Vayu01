import { NextResponse, type NextRequest } from "next/server";
import { apiError, readJson, requireUser } from "@/lib/api/http";
import {
  acceptInviteSchema,
  invalidInviteResponse,
  inviteErrorResponse,
  isInviteToken,
  parseAcceptedInvite,
} from "@/lib/invites/invites";

/**
 * POST /api/invites/accept (any signed-in user)
 *      Body: { token }
 *      Joins the workspace with the invited role. The caller's confirmed
 *      email must match the invite. If the invite names an editor profile,
 *      it is linked to the caller. An existing member keeps the stronger of
 *      their role and the invited one.
 *
 * Responses: 200 { workspace_id, role, editor_id }; 401 signed out;
 * 404 one answer for every unusable token (unknown, malformed, expired,
 * revoked, used, or for another email); 409 the invite's editor profile was
 * archived or linked meanwhile, or the caller already has an editor profile
 * in the workspace.
 */

export async function POST(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;

  const body = await readJson(request, acceptInviteSchema);
  if (body.kind === "error") return body.response;
  if (!isInviteToken(body.data.token)) return invalidInviteResponse();

  const { data, error } = await auth.supabase.rpc("accept_workspace_invite", { p_token: body.data.token });
  if (error) return inviteErrorResponse({ error, fallbackMessage: "Could not accept the invite." });
  const accepted = parseAcceptedInvite(data);
  if (accepted === null) return apiError("server_error", "Could not accept the invite.");
  return NextResponse.json(accepted, { headers: { "Cache-Control": "no-store" } });
}
