import { NextResponse, type NextRequest } from "next/server";
import { apiError, requireWorkspaceManager, selectAll } from "@/lib/api/http";
import { MEMBER_COLUMNS } from "@/lib/invites/invites";

/**
 * GET /api/workspaces/:workspaceId/members (Owner/Admin)
 *     Every member of the workspace: { user_id, role, created_at }, oldest
 *     first. No emails: auth.users is not readable by clients.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(_request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const result = await selectAll((from, to) =>
    supabase
      .from("workspace_members")
      .select(MEMBER_COLUMNS)
      .eq("workspace_id", workspaceId)
      .order("created_at", { ascending: true })
      .order("user_id", { ascending: true })
      .range(from, to),
  );
  if (result.kind === "error") return apiError("server_error", "Could not load members.");
  return NextResponse.json({ members: result.rows });
}
