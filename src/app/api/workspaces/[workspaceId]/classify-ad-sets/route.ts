import { requireActiveBilling } from "@/lib/billing/guard";
import { NextResponse, type NextRequest } from "next/server";
import { requireWorkspaceManager, apiError, crossOriginError } from "@/lib/api/http";
import { classifyWorkspaceAdSets } from "@/lib/classify/ad-sets";
import { getTypesafeApiKey } from "@/lib/classify/env";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * POST: classify up to 200 of the workspace's unlinked ad sets to editors
 * with TypeSafe (Owner/Admin only; an editor gets 403, an outsider 404).
 *
 * 200 { classified, auto_linked, review, unmatched, errors, skipped, remaining }.
 * Call again while `remaining` > 0. 503 `unavailable` when TYPESAFE_API_KEY
 * is not set. The admin client is used only after the role check: the
 * classifier writes `auto_ai` links, which clients may not insert.
 */

export const maxDuration = 300;

type Context = { params: Promise<{ workspaceId: string }> };

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const access = await requireWorkspaceManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const denied = await requireActiveBilling(access.ctx);
  if (denied) return denied;
  const { workspaceId } = access.ctx;

  const apiKey = getTypesafeApiKey();
  if (apiKey === null) {
    return apiError("unavailable", "AI classification is not configured on this server (TYPESAFE_API_KEY is missing).");
  }

  const result = await classifyWorkspaceAdSets({ workspaceId, apiKey, db: createAdminClient() });
  switch (result.kind) {
    case "ok":
      return NextResponse.json(result.counts, { headers: NO_STORE });
    case "skipped":
      return apiError("unavailable", "AI classification is not configured on this server (TYPESAFE_API_KEY is missing).");
    case "failed":
      return apiError("server_error", result.message);
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}
