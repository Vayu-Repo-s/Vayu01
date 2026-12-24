import { NextResponse, type NextRequest } from "next/server";
import { apiError, crossOriginError, requireWorkspaceManager } from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import {
  JOIN_CODE_STATUS_COLUMNS,
  joinCodeErrorResponse,
  parseDisabledJoinCode,
  parseJoinCodeStatus,
  parseRotatedJoinCode,
} from "@/lib/join-codes/join-codes";

/**
 * The workspace's reusable join code for editor / intern self-onboarding
 * (Owner/Admin only; an editor gets 403, an outsider 404).
 *
 * GET    { enabled, rotated_at, disabled_at }. Never the code or its hash.
 *        No code yet: { enabled: false, rotated_at: null, disabled_at: null }.
 * POST   Makes a new code and enables it; the old one stops working at once.
 *        201 { code, enabled: true, rotated_at }: the code (XXXX-XXXX-XXXX)
 *        is shown this once and never stored in clear.
 * DELETE Turns the code off at once (idempotent).
 *        200 { enabled: false, rotated_at, disabled_at }.
 */

type Context = { params: Promise<{ workspaceId: string }> };

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(_request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const { data, error } = await supabase
    .from("workspace_join_codes")
    .select(JOIN_CODE_STATUS_COLUMNS)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error) return apiError("server_error", "Could not load the join code.");
  const status = parseJoinCodeStatus(data);
  if (status === null) return apiError("server_error", "Could not load the join code.");
  return NextResponse.json(status, { headers: NO_STORE });
}

export async function POST(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const access = await requireWritableManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const { data, error } = await supabase.rpc("rotate_workspace_join_code", { p_workspace_id: workspaceId });
  if (error) return joinCodeErrorResponse({ error, fallbackMessage: "Could not create a join code." });
  const rotated = parseRotatedJoinCode(data);
  if (rotated === null) return apiError("server_error", "Could not create a join code.");
  return NextResponse.json(rotated, { status: 201, headers: NO_STORE });
}

export async function DELETE(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const access = await requireWorkspaceManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const { data, error } = await supabase.rpc("disable_workspace_join_code", { p_workspace_id: workspaceId });
  if (error) return joinCodeErrorResponse({ error, fallbackMessage: "Could not turn off the join code." });
  const status = parseDisabledJoinCode(data);
  if (status === null) return apiError("server_error", "Could not turn off the join code.");
  return NextResponse.json(status, { headers: NO_STORE });
}
