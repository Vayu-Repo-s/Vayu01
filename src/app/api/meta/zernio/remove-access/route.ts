import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { readJson, requireManager, requireUser } from "@/lib/api/http";
import { createAdminClient } from "@/lib/supabase/admin";
import { removePendingLogin } from "@/lib/zernio/removal";

/**
 * POST /api/meta/zernio/remove-access (Owner/Admin): try again to remove a
 * Facebook login that Vayu no longer uses but Zernio still holds
 * (`zernio_pending_removal` in GET /api/meta/connections). It never touches a
 * login in use. Also works while the workspace is paused, since it only takes
 * access away.
 * Body: { workspace_id }
 *
 * 200 { zernio_access_removed }: true when nothing is left to remove, false
 * when Zernio didn't confirm; call again to retry.
 */
const bodySchema = z.strictObject({ workspace_id: z.coerce.number().int().positive() });

export async function POST(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const body = await readJson(request, bodySchema);
  if (body.kind === "error") return body.response;
  const workspaceId = body.data.workspace_id;
  const manager = await requireManager({ supabase: auth.supabase, userId: auth.userId, workspaceId });
  if (manager.kind === "error") return manager.response;

  const removed = await removePendingLogin({ db: createAdminClient(), workspaceId, route: "/api/meta/zernio/remove-access" });
  return NextResponse.json({ zernio_access_removed: removed ?? true });
}
