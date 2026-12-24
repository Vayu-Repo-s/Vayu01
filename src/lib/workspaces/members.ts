import "server-only";
import type { NextResponse } from "next/server";
import { apiError, type UserClient } from "@/lib/api/http";

/**
 * An editor profile may only point at a login that is a member of the same
 * workspace (my_editor_ids() joins on membership, so anything else would be
 * a dead link). Owner/Admin can read the whole roster through RLS.
 */
export async function checkEditorUser({
  supabase,
  workspaceId,
  userId,
}: {
  supabase: UserClient;
  workspaceId: number;
  userId: string;
}): Promise<NextResponse | null> {
  const { data, error } = await supabase
    .from("workspace_members")
    .select("user_id")
    .eq("workspace_id", workspaceId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) return apiError("server_error", "Could not check the workspace members.");
  if (data === null) return apiError("unprocessable", "user_id must be a member of this workspace.");
  return null;
}
