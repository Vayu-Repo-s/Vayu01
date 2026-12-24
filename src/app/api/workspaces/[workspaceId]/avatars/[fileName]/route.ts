import type { NextRequest } from "next/server";
import { apiError, requireWorkspaceMember } from "@/lib/api/http";
import { AVATAR_BUCKET, avatarContentType, avatarObjectKey, isMissingObjectError } from "@/lib/avatars/avatars";
import { createAdminClient } from "@/lib/supabase/admin";
import { AVATAR_EXTENSIONS, AVATAR_FILE_NAME, isWorkspaceIdSegment } from "@/lib/validation/avatar";

/**
 * GET /api/workspaces/:workspaceId/avatars/:fileName (any member: Owner,
 * Admin or Editor). Outsiders get 404, like every workspace route.
 *
 * workspaceId must be a plain decimal id ("0x0a", "1e1" or "010" are a 404).
 * fileName must be <uuid>.<png|jpg|webp>; anything else (traversal, other
 * extensions) is a 404. The bytes are served with a Content-Type from the
 * extension, nosniff and a sandboxing CSP, so even a mislabelled file can't
 * run script in the app's origin.
 */

const notFound = () => apiError("not_found", "Avatar not found.");

export async function GET(_request: NextRequest, { params }: { params: Promise<{ workspaceId: string; fileName: string }> }) {
  const raw = await params;
  // Only a plain decimal id, as avatar paths spell it (see isWorkspaceIdSegment).
  if (!isWorkspaceIdSegment(raw.workspaceId)) return notFound();
  const access = await requireWorkspaceMember(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { workspaceId } = access.ctx;

  const fileName = raw.fileName;
  if (!AVATAR_FILE_NAME.test(fileName)) return notFound();
  const extension = AVATAR_EXTENSIONS.find((ext) => fileName.endsWith(`.${ext}`));
  if (extension === undefined) return notFound();

  // Service role: the bucket has no client policies. Membership was checked above.
  const { data, error } = await createAdminClient()
    .storage.from(AVATAR_BUCKET)
    .download(avatarObjectKey({ workspaceId, fileName }));
  if (error) return isMissingObjectError(error) ? notFound() : apiError("upstream_error", "Could not load the avatar.");

  return new Response(data, {
    status: 200,
    headers: {
      "Content-Type": avatarContentType(extension),
      "Content-Length": String(data.size),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": "inline",
      "Cache-Control": "private, max-age=3600",
    },
  });
}
