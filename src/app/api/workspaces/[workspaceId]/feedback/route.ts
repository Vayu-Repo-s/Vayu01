import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { apiError, readJson, requireWorkspaceMember, writeErrorResponse } from "@/lib/api/http";
import { safeRoutePath } from "@/lib/monitoring/posthog-redact";
import { feedbackReceiptSchema, feedbackSchema } from "@/lib/validation/feedback";

/**
 * POST /api/workspaces/:workspaceId/feedback (any member)
 *      Body { kind: "bug" | "feature" | "general", message, route? }.
 *      201 { id, kind, created_at }. Only the static segments of `route` are
 *      stored. 429 feedback_throttled with Retry-After after 10 in 10 minutes;
 *      the database counts, and sets the author and their role.
 */

type Context = { params: Promise<{ workspaceId: string }> };

const WINDOW_SECONDS = 600;
const waitSchema = z.coerce.number().int().min(1).max(WINDOW_SECONDS).catch(WINDOW_SECONDS);

export async function POST(request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceMember((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const body = await readJson(request, feedbackSchema);
  if (body.kind === "error") return body.response;

  const { kind, message, route } = body.data;
  const { data, error } = await supabase
    .from("workspace_feedback")
    // user_id and user_role are filled in by the database.
    .insert({ workspace_id: workspaceId, kind, message, route: route ? safeRoutePath(route) : null })
    .select("id, kind, created_at")
    .single();
  if (error?.hint === "feedback_throttled") {
    return apiError(
      "throttled",
      "You've sent a lot of feedback. Try again in a few minutes.",
      { reason: "feedback_throttled" },
      { "Retry-After": String(waitSchema.parse(error.details)) },
    );
  }
  if (error) {
    return writeErrorResponse({ error, conflictMessage: "Could not send the feedback.", fallbackMessage: "Could not send the feedback. Try again." });
  }
  const receipt = feedbackReceiptSchema.safeParse(data);
  if (!receipt.success) return apiError("server_error", "Could not confirm the feedback was saved.");
  return NextResponse.json(receipt.data, { status: 201 });
}
