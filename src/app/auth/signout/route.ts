import { NextResponse, type NextRequest } from "next/server";
import { crossOriginError } from "@/lib/api/http";
import { createClient } from "@/lib/supabase/server";
import { signOutDestination } from "@/lib/destinations";
import { clearWorkspaceCookie } from "@/lib/workspaces/selection";

export async function POST(request: NextRequest) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const form = await request.formData().catch(() => null);
  const destination = signOutDestination(form?.get("next"));
  const supabase = await createClient();
  await supabase.auth.signOut();
  // Preserve the browser's exact origin and its tab-scoped invitation.
  const response = new NextResponse(null, {
    status: 303,
    headers: { Location: destination },
  });
  clearWorkspaceCookie(response.cookies);
  return response;
}
