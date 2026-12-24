/**
 * Workspace join codes (Migration 8), client-safe helpers.
 *
 * A code is 12 Crockford base32 characters (0-9 and A-Z without I, L, O, U),
 * shown as XXXX-XXXX-XXXX. People may type it with or without hyphens or
 * spaces, in any case, and with O for 0 or I / L for 1. The database
 * (private.normalize_join_code) is the authority; these helpers only let a
 * form show and check the same shape before sending it.
 */

export const JOIN_CODE_LENGTH = 12;

/** A normalised code: 12 Crockford base32 characters. */
export const JOIN_CODE = /^[0-9A-HJKMNP-TV-Z]{12}$/;

/** Drops spaces and hyphens, upper-cases, and reads O as 0 and I / L as 1 (ASCII only, like the database). */
export function normalizeJoinCode(input: string): string {
  return input
    .replace(/[ \t\n\r\f\v-]/g, "")
    .replace(/[a-z]/g, (letter) => letter.toUpperCase())
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

/** True when the input, once normalised, has the shape of a join code. */
export function isJoinCode(input: string): boolean {
  return JOIN_CODE.test(normalizeJoinCode(input));
}

/** XXXX-XXXX-XXXX for a normalised code; anything else is returned unchanged. */
export function formatJoinCode(normalized: string): string {
  if (!JOIN_CODE.test(normalized)) return normalized;
  return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}`;
}
