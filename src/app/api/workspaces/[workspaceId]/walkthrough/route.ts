import { NextResponse, type NextRequest } from "next/server";
import { apiError, readJson, requireWorkspaceMember, writeErrorResponse, type UserClient } from "@/lib/api/http";
import {
  WALKTHROUGH_STEPS,
  walkthroughPatchSchema,
  walkthroughRowSchema,
  type Walkthrough,
  type WalkthroughPatch,
  type WalkthroughRole,
  type WalkthroughRow,
} from "@/lib/validation/walkthrough";

/**
 * The caller's own first-time walkthrough in this workspace (any member).
 *
 * GET   /api/workspaces/:workspaceId/walkthrough
 * PATCH /api/workspaces/:workspaceId/walkthrough
 *       Body { status?, completed_steps? }, at least one. completed_steps
 *       replaces the list and may only hold the caller's role's steps.
 * Both: 200 { role, status, completed_steps, available_steps, updated_at }.
 * Before the first PATCH: "active", no steps, updated_at null.
 */

type Context = { params: Promise<{ workspaceId: string }> };

const COLUMNS = "status, completed_steps, updated_at";
const NOT_STARTED = { status: "active", completed_steps: [], updated_at: null } as const;

function answer({ role, row }: { role: WalkthroughRole; row: WalkthroughRow | typeof NOT_STARTED }): NextResponse {
  const steps = WALKTHROUGH_STEPS[role];
  const done = new Set<string>(row.completed_steps);
  const body: Walkthrough = {
    role,
    status: row.status,
    // Drops steps of a role the member had before.
    completed_steps: steps.filter((step) => done.has(step)),
    available_steps: [...steps],
    updated_at: row.updated_at,
  };
  return NextResponse.json(body);
}

export async function GET(_request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceMember((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, userId, workspaceId, role } = access.ctx;

  const { data, error } = await supabase
    .from("workspace_walkthrough_state")
    .select(COLUMNS)
    .eq("workspace_id", workspaceId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) return apiError("server_error", "Could not load the walkthrough.");
  if (data === null) return answer({ role, row: NOT_STARTED });
  const row = walkthroughRowSchema.safeParse(data);
  if (!row.success) return apiError("server_error", "Could not load the walkthrough.");
  return answer({ role, row: row.data });
}

type SaveArgs = { supabase: UserClient; userId: string; workspaceId: number; patch: WalkthroughPatch };

const update = ({ supabase, userId, workspaceId, patch }: SaveArgs) =>
  supabase
    .from("workspace_walkthrough_state")
    .update(patch)
    .eq("workspace_id", workspaceId)
    .eq("user_id", userId)
    .select(COLUMNS)
    .maybeSingle();

/** Update, else insert: an upsert would need update rights on the key columns. */
async function save(args: SaveArgs) {
  const updated = await update(args);
  if (updated.error || updated.data !== null) return updated;
  const inserted = await args.supabase
    .from("workspace_walkthrough_state")
    .insert({ workspace_id: args.workspaceId, ...args.patch })
    .select(COLUMNS)
    .maybeSingle();
  // Another tab created the row in between.
  return inserted.error?.code === "23505" ? update(args) : inserted;
}

export async function PATCH(request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceMember((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, userId, workspaceId, role } = access.ctx;
  const body = await readJson(request, walkthroughPatchSchema(role));
  if (body.kind === "error") return body.response;

  const { data, error } = await save({ supabase, userId, workspaceId, patch: body.data });
  const fallbackMessage = "Could not save the walkthrough.";
  if (error) return writeErrorResponse({ error, conflictMessage: fallbackMessage, fallbackMessage });
  const row = walkthroughRowSchema.safeParse(data);
  if (!row.success) return apiError("server_error", fallbackMessage);
  return answer({ role, row: row.data });
}
