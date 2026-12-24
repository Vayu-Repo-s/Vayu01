import { NextResponse, type NextRequest } from "next/server";
import { readJson } from "@/lib/api/http";
import { requireWritableMember } from "@/lib/billing/guard";
import { briefErrorResponse, submitEditorBriefArgs, submitEditorBriefSchema } from "@/lib/briefs/briefs";

/**
 * POST /api/workspaces/:workspaceId/briefs/submit (an active, linked editor)
 *      Body: { product_id, role, title, drive_url, notes? }
 *      Hands in a finished video that no admin assigned. The brief is
 *      created with source "editor_submitted", already waiting_for_review
 *      (assigned and submitted at one instant, never accepted); an
 *      Owner/Admin then approves it, requests a revision or cancels it
 *      through POST /briefs/:briefId/:action. Nobody approves their own
 *      submission, a dual-role Admin + Editor included.
 *
 * Every rule runs in the submit_editor_brief RPC (the caller's editor row,
 * the product, the input); the route validates the body first.
 *
 * Responses: 201 { brief }; 400 invalid body (blank or long title, a
 * non-https Drive link, notes over 5000 characters, a NUL character, an
 * unknown field); 403 brief_editor_only (no active editor profile linked to
 * the caller); 404 bad or foreign workspace id, or unknown product; 422
 * product_archived.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function POST(request: NextRequest, { params }: Context) {
  const access = await requireWritableMember((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const body = await readJson(request, submitEditorBriefSchema);
  if (body.kind === "error") return body.response;

  const { data, error } = await supabase.rpc("submit_editor_brief", submitEditorBriefArgs({ workspaceId, body: body.data }));
  if (error) return briefErrorResponse({ error, fallbackMessage: "Could not submit the video." });
  return NextResponse.json({ brief: data }, { status: 201 });
}
