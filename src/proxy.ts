import { NextResponse, type NextRequest } from "next/server";
import { checkRequestOrigin, CROSS_ORIGIN_ERROR, ORIGIN_EXEMPT_PATHS } from "@/lib/api/origin";
import { updateSession } from "@/lib/supabase/proxy";

export async function proxy(request: NextRequest) {
  // Signed by its sender, and it has no session to refresh.
  if (ORIGIN_EXEMPT_PATHS.has(request.nextUrl.pathname)) return NextResponse.next();
  // Before the session is read or refreshed. Routes check again (@/lib/api/http).
  if (checkRequestOrigin(request).kind === "refused") return NextResponse.json(CROSS_ORIGIN_ERROR, { status: 403 });
  return await updateSession(request);
}

export const config = {
  matcher: [
    // Everything except static assets and images.
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
