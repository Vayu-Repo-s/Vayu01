import "server-only";
import { AVATAR_BUCKET, avatarObjectKey } from "@/lib/avatars/avatars";
import type { createAdminClient } from "@/lib/supabase/admin";
import { avatarPathWorkspaceId } from "@/lib/validation/avatar";

/**
 * Delete an uploaded avatar file that no editor of the workspace uses any more.
 * Best effort: a file left behind is only wasted space, so a failure is logged
 * and never changes the caller's answer. External links, generated portraits
 * and other workspaces' paths are left alone.
 *
 * Call only after the caller's access to this workspace was checked: it uses
 * the service role, because the bucket has no client policies.
 */
export async function removeUnusedAvatar({
  admin,
  workspaceId,
  url,
}: {
  admin: ReturnType<typeof createAdminClient>;
  workspaceId: number;
  url: string | null;
}): Promise<void> {
  if (url === null || avatarPathWorkspaceId(url) !== workspaceId) return;
  const fileName = url.slice(url.lastIndexOf("/") + 1);
  try {
    // An owner may have given the same picture to someone else.
    const { data, error } = await admin.from("editors").select("id").eq("workspace_id", workspaceId).eq("avatar_url", url).limit(1);
    if (error) throw new Error("reference check failed");
    if (data.length > 0) return;
    const removed = await admin.storage.from(AVATAR_BUCKET).remove([avatarObjectKey({ workspaceId, fileName })]);
    if (removed.error) throw new Error("storage delete failed");
  } catch (error) {
    console.warn("[avatars] old file not removed", { workspaceId, step: error instanceof Error ? error.message : "unknown" });
  }
}
