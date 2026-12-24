import "server-only";
import { z } from "zod";
import { apiError } from "@/lib/api/http";
import type { AvatarExtension } from "@/lib/validation/avatar";

/**
 * Editor avatar files (migration 20261220065315_editor_avatar_storage).
 * The private bucket has no storage.objects policies; only the service role
 * reaches it, from the avatar routes, after their own authorisation check.
 * Objects: <workspace id>/<uuid>.<png|jpg|webp>.
 */

export const AVATAR_BUCKET = "editor-avatars";
/** 2 MiB, the bucket's file_size_limit. */
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
/** Room for the multipart envelope around a full-size file. */
export const MAX_AVATAR_REQUEST_BYTES = MAX_AVATAR_BYTES + 64 * 1024;

export type AvatarContentType = "image/png" | "image/jpeg" | "image/webp";

/** The Content-Type a stored avatar is served with, from its (validated) extension. */
export function avatarContentType(extension: AvatarExtension): AvatarContentType {
  switch (extension) {
    case "png":
      return "image/png";
    case "jpg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    default: {
      const unreachable: never = extension;
      return unreachable;
    }
  }
}

/** Object key of an avatar in the bucket. */
export function avatarObjectKey({ workspaceId, fileName }: { workspaceId: number; fileName: string }): string {
  return `${workspaceId}/${fileName}`;
}

const storageStatus = z.object({ status: z.number() });

/** True when a Storage error means "no such object" (Storage answers 400 or 404). */
export function isMissingObjectError(error: unknown): boolean {
  const parsed = storageStatus.safeParse(error);
  return parsed.success && (parsed.data.status === 400 || parsed.data.status === 404);
}

/** 400 for an avatar path that names another workspace. */
export function foreignAvatarError() {
  return apiError("invalid_request", "Invalid request body.", {
    issues: [{ path: "avatar_url", message: "must be an avatar uploaded to this workspace" }],
  });
}
