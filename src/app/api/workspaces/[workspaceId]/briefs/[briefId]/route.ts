import { NextResponse, type NextRequest } from "next/server";
import { apiError, parseId, readJson, requireWorkspaceMember } from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import { BRIEF_COLUMNS, REVISION_COLUMNS, briefErrorResponse, patchBriefSchema } from "@/lib/briefs/briefs";

/**
 * GET   /api/workspaces/:workspaceId/briefs/:briefId (any member)
 *       The brief and its revision rounds (oldest first). An editor only
 *       sees their own briefs (RLS); anything else is 404.
 * PATCH /api/workspaces/:workspaceId/briefs/:briefId (Owner/Admin)
 *       Body: any of { title, brief_url, notes, due_at } (null clears the
 *       last three). Status moves only through the action endpoints
 *       (./accept, ./submit, ./request-revision, ./approve, ./cancel).
 *       409 once the brief is approved or cancelled.
 */

type Context = { params: Promise<{ workspaceId: string; briefId: string }> };

const notFound = () => apiError("not_found", "Brief not found.");

export async function GET(_request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWorkspaceMember(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const briefId = parseId(raw.briefId);
  if (briefId === null) return notFound();

  const [brief, revisions] = await Promise.all([
    supabase.from("briefs").select(BRIEF_COLUMNS).eq("id", briefId).eq("workspace_id", workspaceId).maybeSingle(),
    supabase
      .from("brief_revisions")
      .select(REVISION_COLUMNS)
      .eq("brief_id", briefId)
      .eq("workspace_id", workspaceId)
      .order("round_number"),
  ]);
  if (brief.error || revisions.error) return apiError("server_error", "Could not load the brief.");
  if (brief.data === null) return notFound();
  return NextResponse.json({ brief: brief.data, revisions: revisions.data });
}

export async function PATCH(request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWritableManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const briefId = parseId(raw.briefId);
  if (briefId === null) return notFound();

  const body = await readJson(request, patchBriefSchema);
  if (body.kind === "error") return body.response;

  const { data, error } = await supabase
    .from("briefs")
    .update(body.data)
    .eq("id", briefId)
    .eq("workspace_id", workspaceId)
    .select(BRIEF_COLUMNS)
    .maybeSingle();
  // An approved or cancelled brief: the guard trigger raises 55000 brief_closed → 409.
  if (error) return briefErrorResponse({ error, fallbackMessage: "Could not update the brief." });
  if (data === null) return notFound();
  return NextResponse.json({ brief: data });
}
