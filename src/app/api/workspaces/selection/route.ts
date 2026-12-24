import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { readJson, requireMember, requireUser } from "@/lib/api/http";
import { setWorkspaceCookie } from "@/lib/workspaces/selection";

/**
 * PUT /api/workspaces/selection (any member of the workspace)
 *     Body: { workspace_id }
 *     Remembers the workspace to open, in the `vayu-workspace` cookie, after
 *     checking the membership. A display preference only: it grants nothing.
 *
 * Responses: 200 { workspace_id, role }; 400 invalid body; 401 signed out;
 * 404 not a member (the same answer as for a workspace that doesn't exist).
 */

const bodySchema = z.strictObject({ workspace_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });

export async function PUT(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const body = await readJson(request, bodySchema);
  if (body.kind === "error") return body.response;

  const workspaceId = body.data.workspace_id;
  const member = await requireMember({ supabase: auth.supabase, userId: auth.userId, workspaceId });
  if (member.kind === "error") return member.response;

  const response = NextResponse.json(
    { workspace_id: workspaceId, role: member.role },
    { headers: { "Cache-Control": "no-store" } },
  );
  setWorkspaceCookie({ request, response, workspaceId });
  return response;
}
