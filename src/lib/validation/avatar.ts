import { z } from "zod";
import { isHttpsUrl } from "./https-url";

/**
 * Editor avatars: either an external https:// link or the app path of an uploaded
 * avatar, /api/workspaces/<workspace id>/avatars/<uuid>.<png|jpg|webp>.
 * The same shapes as the editors CHECK (private.is_external_avatar_url or
 * private.is_editor_avatar_path, migration 20261220065315); the database
 * also requires the path's workspace to be the editor's own, which
 * avatarPathWorkspaceId lets a route check first.
 */

export const AVATAR_EXTENSIONS = ["png", "jpg", "webp"] as const;
export type AvatarExtension = (typeof AVATAR_EXTENSIONS)[number];

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const EXT = AVATAR_EXTENSIONS.join("|");

/** A stored avatar's file name: a lowercase uuid and one of the extensions. */
export const AVATAR_FILE_NAME = new RegExp(`^${UUID}\\.(${EXT})$`);
const WORKSPACE_ID = "[1-9][0-9]{0,15}";
const WORKSPACE_ID_SEGMENT = new RegExp(`^${WORKSPACE_ID}$`);
const AVATAR_PATH = new RegExp(`^/api/workspaces/(${WORKSPACE_ID})/avatars/${UUID}\\.(${EXT})$`);

/**
 * True when a route's workspace segment is a plain decimal id, as avatar paths
 * spell it. The avatar routes refuse anything else, because parseId's Number()
 * would also read "0x0c", "1e1", "010" or " 12" as an id.
 */
export function isWorkspaceIdSegment(value: string): boolean {
  return WORKSPACE_ID_SEGMENT.test(value);
}

/** The app path an uploaded avatar is served from. */
export function avatarPath({ workspaceId, fileName }: { workspaceId: number; fileName: string }): string {
  return `/api/workspaces/${workspaceId}/avatars/${fileName}`;
}

/** The workspace id an avatar path names, or null when the value is not an avatar path. */
export function avatarPathWorkspaceId(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const match = AVATAR_PATH.exec(value);
  if (match === null) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

/** The path of an https:// link: after the authority, before any ? or #. */
const URL_PATH = /^https:\/\/[^/?#]*([^?#]*)/i;
/**
 * An avatar the app serves, as a normalised path: the root avatar route with a
 * numeric workspace and a uuid file name. Case-insensitive, so it is a little
 * wider than what the route answers (lowercase only), never narrower.
 */
const APP_AVATAR_ROUTE = new RegExp(`^/api/workspaces/[0-9]+/avatars/${UUID}\\.(${EXT})$`, "i");

/**
 * A link's path as a browser would route it, as private.is_external_avatar_url
 * computes it: ASCII %XX escapes decoded once (%00 kept), backslashes turned
 * into slashes, empty and "." segments dropped, ".." removing the segment
 * before it. Always starts with "/". The query and fragment are ignored.
 */
export function normalizedUrlPath(url: string): string {
  const path = (URL_PATH.exec(url)?.[1] ?? "")
    .replace(/%([0-7][0-9a-f])/gi, (escape, hex: string) => (hex === "00" ? escape : String.fromCharCode(Number.parseInt(hex, 16))))
    .replaceAll("\\", "/");
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "..") segments.pop();
    else if (segment !== "" && segment !== ".") segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

/**
 * An https:// link that is not the app's own avatar route in disguise, as
 * private.is_external_avatar_url: an uploaded avatar must be stored as its
 * canonical relative path, so the same-workspace rule always applies to it.
 */
export function isExternalAvatarUrl(value: string): boolean {
  return isHttpsUrl(value) && !APP_AVATAR_ROUTE.test(normalizedUrlPath(value));
}

/** An avatar value: an external https:// link or an avatar path. Trimmed. */
export const avatarUrlSchema = z
  .string()
  .trim()
  .refine((value) => !value.includes("\u0000"), "must not contain NUL characters")
  .refine(
    (value) => isExternalAvatarUrl(value) || avatarPathWorkspaceId(value) !== null,
    "must be an https:// link or an uploaded avatar path (/api/workspaces/<id>/avatars/<file>)",
  );

/** True when the value is an avatar path of a different workspace (never allowed on an editor). */
export function isForeignAvatarPath({ value, workspaceId }: { value: string | null | undefined; workspaceId: number }): boolean {
  const owner = avatarPathWorkspaceId(value);
  return owner !== null && owner !== workspaceId;
}
