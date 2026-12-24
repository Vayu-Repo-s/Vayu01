import { z } from "zod";

const MAX_URL = 2048;

/**
 * An absolute https:// link with a DNS host name, an optional port, no user
 * info and no whitespace, at most 2048 characters. Characters are Unicode
 * code points, as Postgres char_length counts them (a JS string's length
 * counts UTF-16 units, so an emoji would count twice). The same pattern as the
 * database's private.is_https_url, so the API and the CHECK constraints
 * accept exactly the same links (z.url() would also take "https:host/x").
 * The value is trimmed, as transition_brief trims the Drive link.
 */
const HTTPS_URL = /^https:\/\/([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(:[0-9]{1,5})?([/?#]\S*)?$/i;

/** True for an already-trimmed https:// link that private.is_https_url accepts. */
export function isHttpsUrl(value: string): boolean {
  return [...value].length <= MAX_URL && HTTPS_URL.test(value);
}

/**
 * NUL can't be stored in Postgres text (22P05 would surface as a 500), and
 * \S in the pattern would otherwise accept it, so it is refused up front.
 */
export const httpsUrlSchema = z
  .string()
  .trim()
  .refine((value) => !value.includes("\u0000"), "must not contain NUL characters")
  .refine((value) => [...value].length <= MAX_URL, `must be at most ${MAX_URL} characters`)
  .regex(HTTPS_URL, "must be an https:// link");
