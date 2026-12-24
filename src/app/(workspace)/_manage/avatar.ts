import { isPeepPath } from "../../../lib/avatars/peeps";
import { avatarPathWorkspaceId } from "../../../lib/validation/avatar";
import { isHttpsUrl } from "../../../lib/validation/https-url";

export const acceptedAvatars = ".png,.jpg,.jpeg,.svg,image/png,image/jpeg,image/svg+xml";

export function privateAvatar(url: string, base?: string) {
  const workspace = avatarPathWorkspaceId(url);
  return workspace !== null && (!base || base === "/api/workspaces/" + workspace);
}
export function avatarSource(url: string | null) {
  return url && (isPeepPath(url) || isHttpsUrl(url) || privateAvatar(url)) ? url : null;
}
/** avatarSource, also refusing another workspace's upload. */
export function workspaceAvatar(url: string | null | undefined, workspaceId: number) {
  if (!url) return null;
  return isPeepPath(url) || isHttpsUrl(url) || privateAvatar(url, "/api/workspaces/" + workspaceId) ? url : null;
}
/** An uploaded or linked picture, as opposed to none or a generated one. */
export function isPhoto(url: string | null): boolean {
  return url !== null && !isPeepPath(url);
}

export async function imageType(file: File) {
  if (!file.size || file.size > 5 * 1024 * 1024) throw new Error("Choose a non-empty image up to 5 MB.");
  const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (file.type === "image/svg+xml" || /\.svg$/i.test(file.name)) {
    const source = await file.text();
    if (!/<!DOCTYPE[^>]*\[/i.test(source) && /<svg[\s>]/i.test(source)) return "image/svg+xml";
  }
  throw new Error("Choose a PNG, SVG or JPEG image.");
}

// SVG stays in an isolated image context. Only canvas pixels leave the browser.
export async function prepareAvatar(file: File) {
  const type = await imageType(file);
  const url = URL.createObjectURL(file.slice(0, file.size, type));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const width = image.naturalWidth,
      height = image.naturalHeight;
    if (!width || !height) throw new Error();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 384;
    const context = canvas.getContext("2d");
    if (!context) throw new Error();
    const side = Math.min(width, height);
    context.imageSmoothingQuality = "high";
    context.drawImage(image, (width - side) / 2, (height - side) / 2, side, side, 0, 0, 384, 384);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!png || png.size > 2 * 1024 * 1024) throw new Error();
    return new File([png], "avatar.png", { type: "image/png" });
  } catch {
    throw new Error("Could not read this image. Try another PNG, SVG or JPEG.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function uploadAvatar(
  base: string,
  file: File,
  send: (url: string, body: FormData) => Promise<{ avatar_url: string }>,
) {
  const data = new FormData();
  data.set("file", file);
  const { avatar_url } = await send(base + "/avatars", data);
  if (!privateAvatar(avatar_url, base)) throw new Error("Invalid avatar response");
  return avatar_url;
}
