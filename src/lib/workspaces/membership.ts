import "server-only";
import type { UserClient } from "@/lib/api/http";

/** Workspaces the signed-in user belongs to (RLS: a user sees their own membership rows). */
export async function listMyMemberships(supabase: UserClient, userId: string) {
  const { data, error } = await supabase
    .from("workspace_members")
    .select("workspace_id, role")
    .eq("user_id", userId)
    .order("workspace_id");
  if (error) throw new Error("Could not load your workspaces.");
  return data;
}
