import { NextResponse, type NextRequest } from "next/server";
import { warnAuth } from "@/lib/auth/errors";
import { oauthFailurePath, type OAuthFailure } from "@/lib/auth/oauth-failure";
import { safeNextPath } from "@/lib/destinations";
import { createClient } from "@/lib/supabase/server";
import { clearWorkspaceCookie } from "@/lib/workspaces/selection";

/** A relative Location keeps the browser on the origin that holds its cookies and tab storage. */
function redirectTo(location: string): NextResponse {
  return new NextResponse(null, {
    status: 303,
    headers: { Location: location, "Cache-Control": "private, no-store" },
  });
}

/**
 * The end of "Continue with Google". Unlike an emailed proof, which only a POST
 * may use, this one-time code is useless without the PKCE verifier cookie that
 * `signInWithGoogle` set in this same browser, so a GET may exchange it.
 */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const next = safeNextPath(params.get("next"));
  const fail = (failure: OAuthFailure) => redirectTo(oauthFailurePath({ failure, next }));

  const code = params.get("code");
  if (!code) {
    // Auth also answers access_denied for its own refusals (a banned user, closed
    // sign-ups), but then adds an error_code. Only a bare one is the person cancelling.
    const cancelled = params.get("error") === "access_denied" && !params.get("error_code");
    return fail(cancelled ? "google_cancelled" : "google_failed");
  }

  const supabase = await createClient();
  const flowId = params.get("sb_flow_id");
  const { error } = await supabase.auth.exchangeCodeForSession(code, flowId === null ? undefined : { flowId });
  if (error) {
    warnAuth("oauth code exchange failed", error);
    return fail("google_failed");
  }
  const response = redirectTo(next);
  clearWorkspaceCookie(response.cookies);
  return response;
}
