import { NextResponse, type NextRequest } from "next/server";
import { apiError } from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import { storeAvatar } from "@/lib/avatars/store";
import { isWorkspaceIdSegment } from "@/lib/validation/avatar";

/**
 * POST /api/workspaces/:workspaceId/avatars (Owner/Admin), multipart/form-data:
 *   file  a PNG, JPEG or WebP image, at most 2 MB
 *
 * The body is read with a hard cap of 2 MB + 64 KB counted on the bytes that
 * arrive (Content-Length is only a fast pre-check), so neither a chunked upload
 * nor extra form fields can make the server buffer more: past the cap it is a
 * 413. The file must then be a complete, well-formed PNG, JPEG or WebP
 * (lib/avatars/image-check); SVG, HTML, truncated or signature-only files are
 * a 400, so no script-bearing file is ever stored. The server picks the name
 * (<uuid>.<ext>) and stores it in the private editor-avatars bucket at
 * <workspaceId>/<name>.
 *
 * Each user may upload 20 images per 10 minutes, here and on my-avatar
 * together; past that it is a 429 `avatar_upload_throttled` with Retry-After.
 *
 * workspaceId must be a plain decimal id ("0x0a", "1e1" or "010" are a 404).
 *
 * 201 { avatar_url: "/api/workspaces/:workspaceId/avatars/<uuid>.<ext>" },
 * ready for the editors POST / PATCH body. The file is not tied to an editor
 * until one is saved with that avatar_url.
 */

export async function POST(request: NextRequest, { params }: { params: Promise<{ workspaceId: string }> }) {
  // Only a plain decimal id, as avatar paths spell it (see isWorkspaceIdSegment).
  const rawWorkspaceId = (await params).workspaceId;
  if (!isWorkspaceIdSegment(rawWorkspaceId)) return apiError("not_found", "Workspace not found.");
  const access = await requireWritableManager(rawWorkspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const result = await storeAvatar({ request, supabase, workspaceId });
  if (typeof result !== "string") return result;
  return NextResponse.json({ avatar_url: result }, { status: 201 });
}
