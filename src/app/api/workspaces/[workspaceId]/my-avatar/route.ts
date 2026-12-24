import { NextResponse } from "next/server";
import { apiError, crossOriginError, parseId, requireMember, requireUser, type UserClient } from "@/lib/api/http";
import { requireActiveBilling } from "@/lib/billing/guard";
import { removeUnusedAvatar } from "@/lib/avatars/cleanup";
import { storeAvatar } from "@/lib/avatars/store";
import { createAdminClient } from "@/lib/supabase/admin";
import { isWorkspaceIdSegment } from "@/lib/validation/avatar";
import { isPeepPath } from "@/lib/avatars/peeps";

type Context = { params: Promise<{ workspaceId: string }> };

async function ownProfile(request: Request, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const raw = (await params).workspaceId;
  const workspaceId = isWorkspaceIdSegment(raw) ? parseId(raw) : null;
  if (workspaceId === null) return apiError("not_found", "Workspace not found.");
  const { supabase, userId } = auth;
  const member = await requireMember({ supabase, userId, workspaceId });
  if (member.kind === "error") return member.response;
  const paused = await requireActiveBilling({ supabase, workspaceId });
  if (paused !== null) return paused;
  return { supabase, workspaceId, userId };
}

/** The caller's own active editor row, with the avatar it has now. */
function findOwnEditor({ supabase, workspaceId, userId }: { supabase: UserClient; workspaceId: number; userId: string }) {
  return supabase.from("editors").select("id, avatar_url")
    .eq("workspace_id", workspaceId).eq("user_id", userId).eq("is_active", true).maybeSingle();
}

// The database derives the editor from auth.uid(). No editor ID or image input.
export async function POST(request: Request, context: Context) {
  const access = await ownProfile(request, context);
  if (access instanceof Response) return access;
  const { supabase, workspaceId } = access;
  // Only to clean up the old photo: if this read fails, the file just stays.
  const { data: before } = await findOwnEditor(access);
  const { data, error } = await supabase.rpc("regenerate_my_avatar", { p_workspace_id: workspaceId });
  if (error?.code === "42501") return apiError("forbidden", "An active editor profile is required.");
  if (error?.code === "P0001") return apiError("conflict", "No other avatar is available.");
  if (error || !isPeepPath(data)) return apiError("server_error", "Could not change your avatar.");
  await removeUnusedAvatar({ admin: createAdminClient(), workspaceId, url: before?.avatar_url ?? null });
  return NextResponse.json({ avatar_url: data });
}

// Only the server-generated path can be saved, never a client-provided URL.
export async function PUT(request: Request, context: Context) {
  const access = await ownProfile(request, context);
  if (access instanceof Response) return access;
  const { supabase, workspaceId, userId } = access;
  const { data: editor, error: lookupError } = await findOwnEditor(access);
  if (lookupError) return apiError("server_error", "Could not check your profile.");
  if (!editor) return apiError("forbidden", "An active editor profile is required.");

  const url = await storeAvatar({ request, supabase, workspaceId });
  if (typeof url !== "string") return url;
  const admin = createAdminClient();
  // Recheck the profile binding after storage I/O, without granting general editor writes.
  const { data, error } = await admin.from("editors").update({ avatar_url: url })
    .eq("id", editor.id).eq("workspace_id", workspaceId).eq("user_id", userId).eq("is_active", true)
    .select("id").maybeSingle();
  if (error || !data) {
    // Kept if the update did go through and only its answer was lost.
    await removeUnusedAvatar({ admin, workspaceId, url });
    return apiError("server_error", "Could not update your photo.");
  }
  await removeUnusedAvatar({ admin, workspaceId, url: editor.avatar_url });
  return NextResponse.json({ avatar_url: url });
}
