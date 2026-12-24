import "server-only";
import { apiError, crossOriginError, readBodyWithLimit, type UserClient } from "@/lib/api/http";
import { avatarPath } from "@/lib/validation/avatar";
import { AVATAR_BUCKET, MAX_AVATAR_BYTES, MAX_AVATAR_REQUEST_BYTES, avatarObjectKey } from "@/lib/avatars/avatars";
import { checkAvatarImage } from "@/lib/avatars/image-check";
import { createAdminClient } from "@/lib/supabase/admin";

const tooLarge = () => apiError("payload_too_large", "The image is larger than 2 MB.", { max_bytes: MAX_AVATAR_BYTES });

/** 429 once the caller has used up their uploads (20 per 10 minutes, counted in Postgres), else null. */
async function uploadLimitError(supabase: UserClient) {
  const { data: waitSeconds, error } = await supabase.rpc("claim_avatar_upload");
  // Fail closed: without a count there is no limit.
  if (error || !Number.isInteger(waitSeconds) || waitSeconds < 0) return apiError("server_error", "Could not start the upload. Try again.");
  if (waitSeconds === 0) return null;
  return apiError(
    "throttled",
    "Too many photo uploads. Try again in a few minutes.",
    { reason: "avatar_upload_throttled" },
    { "Retry-After": String(waitSeconds) },
  );
}

/**
 * Check, store and name an uploaded avatar. Returns its app path, or the error response.
 * Call only after checking manager or active linked editor access.
 */
export async function storeAvatar({ request, supabase, workspaceId }: { request: Request; supabase: UserClient; workspaceId: number }) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const badForm = () => apiError("invalid_request", "Send multipart/form-data with an image in `file`.");
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) return badForm();

  // Fast path when the client declares a size; the real cap is below.
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_AVATAR_REQUEST_BYTES) return tooLarge();

  const limited = await uploadLimitError(supabase);
  if (limited !== null) return limited;

  const body = await readBodyWithLimit(request, MAX_AVATAR_REQUEST_BYTES);
  if (body.kind === "too_large") return tooLarge();
  if (body.kind === "unreadable") return badForm();

  let form: FormData;
  try {
    form = await new Request(request.url, {
      method: "POST",
      headers: { "content-type": contentType },
      body: body.bytes,
    }).formData();
  } catch {
    return badForm();
  }
  const file = form.get("file");
  if (!(file instanceof File)) return apiError("invalid_request", "file is required.");
  if (file.size === 0) return apiError("invalid_request", "The file is empty.");
  if (file.size > MAX_AVATAR_BYTES) return tooLarge();

  const bytes = new Uint8Array(await file.arrayBuffer());
  const image = checkAvatarImage(bytes);
  if (image === null) {
    return apiError("invalid_request", "The file must be a PNG, JPEG or WebP image.", {
      allowed: ["image/png", "image/jpeg", "image/webp"],
    });
  }

  const fileName = `${crypto.randomUUID()}.${image.kind}`;
  // Service role: the bucket has no client policies. The caller checked access.
  const { error } = await createAdminClient()
    .storage.from(AVATAR_BUCKET)
    .upload(avatarObjectKey({ workspaceId, fileName }), bytes, {
      contentType: image.contentType,
      cacheControl: "3600",
      upsert: false,
    });
  if (error) return apiError("upstream_error", "Could not store the image. Try again.");

  return avatarPath({ workspaceId, fileName });
}
