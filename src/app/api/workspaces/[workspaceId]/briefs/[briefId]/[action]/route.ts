import { NextResponse, type NextRequest } from "next/server";
import { apiError, parseId, readOptionalJson } from "@/lib/api/http";
import { requireWritableMember } from "@/lib/billing/guard";
import { actionFromPath, briefErrorResponse, transitionArgs, transitionSchema } from "@/lib/briefs/briefs";

/**
 * POST /api/workspaces/:workspaceId/briefs/:briefId/:action
 *
 *   accept            (the brief's editor)  assigned → in_progress
 *   submit            (the brief's editor)  in_progress | revising → waiting_for_review
 *                     Body: { drive_url }   an https:// link (Google Drive)
 *   request-revision  (Owner/Admin)         waiting_for_review → revising (new round)
 *                     Body: { feedback? }   at most 5000 characters
 *   approve           (Owner/Admin)         waiting_for_review → approved
 *   cancel            (Owner/Admin)         any open status → cancelled
 *
 * Every step runs in the transition_brief RPC (one locked row, role checks,
 * timestamps); the route only validates the body. accept, approve and
 * cancel take no body (an empty one or `{}`).
 *
 * Responses: 200 { brief }; 400 invalid body (a non-https Drive link,
 * feedback over 5000 characters, or a field the step does not take);
 * 404 unknown action or brief not visible; 403 wrong role for the step;
 * 409 step not allowed from the current status or brief closed; 422 only if
 * the database itself refuses the Drive link or feedback (a backstop that the
 * body check normally makes unreachable).
 */

type Context = { params: Promise<{ workspaceId: string; briefId: string; action: string }> };

export async function POST(request: NextRequest, { params }: Context) {
  const raw = await params;
  const action = actionFromPath(raw.action);
  if (action === null) return apiError("not_found", "Unknown action.");
  const access = await requireWritableMember(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const briefId = parseId(raw.briefId);
  if (briefId === null) return apiError("not_found", "Brief not found.");

  const body = await readOptionalJson(request, transitionSchema(action));
  if (body.kind === "error") return body.response;

  const { data, error } = await supabase.rpc("transition_brief", transitionArgs({ workspaceId, briefId, transition: body.data }));
  if (error) return briefErrorResponse({ error, fallbackMessage: "Could not update the brief." });
  return NextResponse.json({ brief: data });
}
