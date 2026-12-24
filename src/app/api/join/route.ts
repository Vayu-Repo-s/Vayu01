import { NextResponse, type NextRequest } from "next/server";
import { apiError, readJson, requireUser } from "@/lib/api/http";
import {
  invalidJoinCodeResponse,
  joinCodeErrorResponse,
  joinRequestSchema,
  parseJoinOutcome,
} from "@/lib/join-codes/join-codes";

/**
 * POST /api/join (any signed-in user)
 *      Body: { code, display_name, level: "editor" | "intern" }
 *      Joins the workspace whose enabled join code this is, as an editor,
 *      and creates the caller's editor profile (display_name, level) in the
 *      same transaction. The code may be typed with or without hyphens or
 *      spaces, in any case.
 *
 * Responses: 201 { workspace_id, role: "editor", editor_id, level };
 * 400 invalid body; 401 signed out; 404 join_code_invalid, one answer for an
 * unknown, malformed or disabled code; 409 already_member, or
 * editor_profile_exists (the caller already has an editor profile there);
 * 429 throttled after 5 failed codes in 15 minutes, with Retry-After.
 */

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: NextRequest) {
  const auth = await requireUser();
  if (auth.kind === "error") return auth.response;

  const body = await readJson(request, joinRequestSchema);
  if (body.kind === "error") return body.response;

  const { data, error } = await auth.supabase.rpc("join_workspace_with_code", {
    p_code: body.data.code,
    p_display_name: body.data.display_name,
    p_level: body.data.level,
  });
  if (error) return joinCodeErrorResponse({ error, fallbackMessage: "Could not join the workspace." });
  const result = parseJoinOutcome(data);
  if (result === null) return apiError("server_error", "Could not join the workspace.");

  switch (result.outcome) {
    case "joined":
      return NextResponse.json(
        { workspace_id: result.workspace_id, role: result.role, editor_id: result.editor_id, level: result.level },
        { status: 201, headers: NO_STORE },
      );
    case "invalid":
      return invalidJoinCodeResponse();
    case "throttled":
      return apiError(
        "throttled",
        "Too many wrong codes. Wait a few minutes and try again.",
        { reason: "join_code_throttled", retry_after_seconds: result.retry_after_seconds },
        { "Retry-After": String(result.retry_after_seconds) },
      );
    case "already_member":
      return apiError("conflict", "You're already a member of this workspace.", { reason: "already_member" });
    case "editor_profile_exists":
      return apiError(
        "conflict",
        "You already have an editor profile in this workspace. Ask an owner or admin to sort it out.",
        { reason: "editor_profile_exists" },
      );
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}
