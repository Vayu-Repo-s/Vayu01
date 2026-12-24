import { NextResponse, type NextRequest } from "next/server";
import {
  apiError,
  readJson,
  requireWorkspaceManager,
  validationError,
  writeErrorResponse,
} from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import { SETTINGS_COLUMNS, settingsPatchSchema, storedSettingsSchema, validateSettings } from "@/lib/workspaces/settings";

/**
 * GET   /api/workspaces/:workspaceId/settings (Owner/Admin)
 * PATCH /api/workspaces/:workspaceId/settings (Owner/Admin)
 *       Body: any subset of the editable targets/weights. The merged row is
 *       checked (weights sum to 1, tier and ROAS order, win-rule inputs)
 *       before writing; Postgres re-checks the same rules. updated_by and
 *       updated_at are set by a trigger.
 */

type Context = { params: Promise<{ workspaceId: string }> };

const notFound = () => apiError("not_found", "Workspace settings not found.");

export async function GET(_request: NextRequest, { params }: Context) {
  const access = await requireWorkspaceManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const { data, error } = await supabase
    .from("workspace_settings")
    .select(SETTINGS_COLUMNS)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error) return apiError("server_error", "Could not load the settings.");
  if (data === null) return notFound();
  return NextResponse.json({ settings: data });
}

export async function PATCH(request: NextRequest, { params }: Context) {
  const access = await requireWritableManager((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;

  const body = await readJson(request, settingsPatchSchema);
  if (body.kind === "error") return body.response;

  const current = await supabase
    .from("workspace_settings")
    .select(SETTINGS_COLUMNS)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (current.error) return apiError("server_error", "Could not load the settings.");
  if (current.data === null) return notFound();
  const stored = storedSettingsSchema.safeParse(current.data);
  if (!stored.success) return apiError("server_error", "The stored settings could not be read.");

  const issues = validateSettings({ ...stored.data, ...body.data });
  if (issues.length > 0) return validationError(issues);

  // Only the sent columns are written; a concurrent edit that breaks a
  // cross-column rule is still stopped by the table checks (→ 422).
  const { data, error } = await supabase
    .from("workspace_settings")
    .update(body.data)
    .eq("workspace_id", workspaceId)
    .select(SETTINGS_COLUMNS)
    .maybeSingle();
  if (error) {
    return writeErrorResponse({ error, conflictMessage: "The settings changed meanwhile.", fallbackMessage: "Could not save the settings." });
  }
  if (data === null) return notFound();
  return NextResponse.json({ settings: data });
}
