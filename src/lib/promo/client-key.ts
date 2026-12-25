import "server-only";
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { getServerEnv } from "@/lib/server-env";

/**
 * The address a request came from. `x-real-ip` is set by the host (Vercel
 * overwrites it), so a visitor can't choose it. Behind another proxy, the last
 * `x-forwarded-for` entry is the one that proxy added.
 */
function clientAddress(requestHeaders: Headers): string {
  const candidates = [requestHeaders.get("x-real-ip"), requestHeaders.get("x-forwarded-for")?.split(",").at(-1)];
  for (const candidate of candidates) {
    const address = candidate?.trim() ?? "";
    if (isIP(address) !== 0) return address;
  }
  return "unknown";
}

/** An IPv6 visitor usually owns a whole /64, so that counts as one address. */
function networkOf(address: string): string {
  if (isIP(address) !== 6) return address;
  const mapped = /:(\d+\.\d+\.\d+\.\d+)$/.exec(address)?.[1];
  if (mapped !== undefined) return mapped;
  const [head = "", tail] = address.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const zeros = Array.from({ length: Math.max(0, 8 - left.length - right.length) }, () => "0");
  return [...left, ...zeros, ...right]
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":");
}

/**
 * Who to count wrong promo codes against. A keyed hash: the address itself is
 * never stored or logged. Throws when the server's secret key is missing.
 */
export function promoClientKey(requestHeaders: Headers): string {
  return createHmac("sha256", getServerEnv().SUPABASE_SECRET_KEY)
    .update(`promo-client:${networkOf(clientAddress(requestHeaders))}`)
    .digest("hex");
}
