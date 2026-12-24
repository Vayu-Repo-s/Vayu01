export function safeNextPath(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    !raw.startsWith("/") ||
    /[\\\u0000-\u001f\u007f]/.test(raw) ||
    raw.startsWith("//")
  )
    return "/";
  const url = new URL(raw, "https://local.invalid");
  // Dot segments can turn a seemingly local path into a protocol-relative URL.
  if (url.pathname.startsWith("//")) return "/";
  if (url.pathname === "/invite" || url.pathname === "/invite/")
    return "/invite";
  if (url.pathname === "/join" || url.pathname === "/join/")
    return "/join";
  return url.pathname + url.search + url.hash;
}

export const inviteLogin = "/login?next=/invite";
export const joinLogin = "/login?next=/join";

export function signOutDestination(raw: unknown) {
  const next = safeNextPath(raw);
  if (next === "/") return "/login";
  if (next === "/invite") return inviteLogin;
  if (next === "/join") return joinLogin;
  return "/login?next=" + encodeURIComponent(next);
}
