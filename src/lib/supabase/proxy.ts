import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { publicEnv } from "@/lib/env";

/** Paths reachable without a session. Everything else redirects to /login. */
const PUBLIC_PATH_PREFIXES = ["/login", "/auth"] as const;

function isPublicPath(pathname: string): boolean {
  return (
    pathname === "/invite" ||
    pathname === "/join" ||
    pathname.startsWith("/claim/") ||
    PUBLIC_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  );
}

/**
 * Refreshes the Supabase session cookie on every request and gates private
 * routes. Return `supabaseResponse` as-is so refreshed cookies reach the browser.
 */
export async function updateSession(request: NextRequest): Promise<NextResponse> {
  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(
    publicEnv.NEXT_PUBLIC_SUPABASE_URL,
    publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet, headers) {
          for (const { name, value } of cookiesToSet) request.cookies.set(name, value);
          supabaseResponse = NextResponse.next({ request });
          for (const { name, value, options } of cookiesToSet) {
            supabaseResponse.cookies.set(name, value, options);
          }
          for (const [key, value] of Object.entries(headers)) {
            supabaseResponse.headers.set(key, value);
          }
        },
      },
    },
  );

  // Do not run code between createServerClient and getClaims():
  // getClaims() verifies the JWT (against the project's JWKS) and refreshes it.
  const { data } = await supabase.auth.getClaims();

  // API routes answer 401 JSON themselves instead of redirecting to a page.
  const isApi = request.nextUrl.pathname.startsWith("/api/");
  if (!data?.claims && !isApi && !isPublicPath(request.nextUrl.pathname)) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("next", request.nextUrl.pathname);
    return NextResponse.redirect(url);
  }

  return supabaseResponse;
}
