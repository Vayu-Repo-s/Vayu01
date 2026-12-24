const key = "vayu.pending-invite";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function hasInviteFragment(hash: string) {
  if (!hash.startsWith("#")) return false;
  return new URLSearchParams(hash.slice(1)).has("token");
}

// Same 32-byte base64url format as the server's isInviteToken.
// Fragment-only: query-string tokens are never accepted.
export function parseInvite(input: string) {
  let value = input.trim();
  if (!TOKEN_PATTERN.test(value)) {
    try {
      const url = new URL(value, "https://local.invalid");
      if (url.pathname !== "/invite" || url.searchParams.has("token") || !url.hash.startsWith("#")) {
        return null;
      }
      const tokens = new URLSearchParams(url.hash.slice(1)).getAll("token");
      if (tokens.length !== 1) return null;
      value = tokens[0];
    } catch {
      return null;
    }
  }
  return TOKEN_PATTERN.test(value) ? value : null;
}

export function rememberInvite(token: string | null) {
  try {
    if (token) window.sessionStorage.setItem(key, token);
    else window.sessionStorage.removeItem(key);
  } catch {
    // With storage disabled, the user can paste the link after sign-in.
  }
}

export function resumeInvite() {
  const url = new URL(window.location.href);
  if (hasInviteFragment(url.hash)) {
    return parseInvite(url.href);
  }
  try {
    return parseInvite(window.sessionStorage.getItem(key) ?? "");
  } catch {
    return null;
  }
}

export function workspaceCookie(id: number, protocol: string) {
  return (
    "vayu-workspace=" +
    id +
    "; Path=/; SameSite=Lax" +
    (protocol === "https:" ? "; Secure" : "")
  );
}
