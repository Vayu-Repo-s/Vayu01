import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextResponse } from "next/server";
import { z } from "zod";
import { getAppOrigin } from "@/lib/auth/redirects";
import { zernioIdSchema } from "./client";

/**
 * Ties the end of a Facebook login to the browser, person and workspace that
 * started it. The cookie isn't signed: the callback compares `state` with the
 * one in the return URL, and checks the user, their role and the profile again
 * against the session and the database.
 */

export const ZERNIO_STATE_COOKIE = "vayu-zernio-state";
const COOKIE_PATH = "/api/meta/zernio";
const MAX_AGE_SECONDS = 10 * 60;
/** Our own parameter on the return URL. Zernio adds its own next to it and keeps ours unless the names clash. */
export const STATE_PARAM = "vayu_state";

const stateSchema = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  workspaceId: z.number().int().positive(),
  userId: z.string().min(1).max(64),
  zernioProfileId: zernioIdSchema,
});
export type LoginState = z.infer<typeof stateSchema>;

/** From APP_URL, where the login returns to: behind a proxy the request itself can look like plain http. */
const isSecure = () => getAppOrigin()?.startsWith("https:") ?? true;

export function newState(): string {
  return randomBytes(32).toString("base64url");
}

export function setStateCookie({ response, value }: { response: NextResponse; value: LoginState }): void {
  response.cookies.set(ZERNIO_STATE_COOKIE, JSON.stringify(value), {
    httpOnly: true,
    // Lax, not Strict: the return from Facebook is a cross-site navigation.
    sameSite: "lax",
    secure: isSecure(),
    path: COOKIE_PATH,
    maxAge: MAX_AGE_SECONDS,
  });
}

export function clearStateCookie(response: NextResponse): void {
  response.cookies.set(ZERNIO_STATE_COOKIE, "", { httpOnly: true, sameSite: "lax", secure: isSecure(), path: COOKIE_PATH, maxAge: 0 });
}

/** The started login this return belongs to, or null when it isn't one of this browser's. */
export function readLoginState({ cookie, returned }: { cookie: string | undefined; returned: string | null }): LoginState | null {
  if (cookie === undefined || returned === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(cookie);
  } catch {
    return null;
  }
  const parsed = stateSchema.safeParse(json);
  if (!parsed.success) return null;
  // Hashed first, so both sides have the same length.
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(parsed.data.state), digest(returned)) ? parsed.data : null;
}
