import { NextResponse, type NextRequest } from "next/server";
import { apiError, parseId, requireMember, requireUser } from "@/lib/api/http";
import { listMyFeedback } from "@/lib/tags/feedback-tags";

/**
 * GET /api/workspaces/:workspaceId/my-performance/tags (a member with an active editor profile)
 *     200 { tags: [{ id, unit_key, label }], hidden: [{ unit_key, code }] }:
 *     the caller's own creative unit tags and the craft codes hidden on their
 *     own units, oldest first. Never a profile tag or profile code (unit_key
 *     null), never a spend-derived code (winner_iterate, testing_low_spend),
 *     never another editor's row, never a financial field. The editor row comes
 *     from the session, not the request. No editor profile → 403; outsider 404.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function GET(_request: NextRequest, { params }: Context) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;
  const { supabase, userId } = auth;
  const workspaceId = parseId((await params).workspaceId);
  if (workspaceId === null) return apiError("not_found", "Workspace not found.");

  const member = await requireMember({ supabase, userId, workspaceId });
  if (member.kind === "error") return member.response;

  const feedback = await listMyFeedback({ supabase, userId, workspaceId });
  if (feedback.kind === "error") return feedback.response;
  return NextResponse.json({ tags: feedback.tags, hidden: feedback.hidden });
}
