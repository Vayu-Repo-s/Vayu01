import { NextResponse, type NextRequest } from "next/server";
import { apiError, parseId, readJson, requireWorkspaceManager, writeErrorResponse } from "@/lib/api/http";
import { requireWritableManager } from "@/lib/billing/guard";
import { TAG_COLUMNS, findWorkspaceEditor, listEditorTags, listHiddenAutoTags, setHiddenAutoTag } from "@/lib/tags/feedback-tags";
import { createFeedbackTagSchema, feedbackTagSchema, setHiddenAutoTagSchema } from "@/lib/validation/feedback-tag";

/**
 * GET  /api/workspaces/:workspaceId/editors/:editorId/tags (Owner/Admin)
 *      200 { tags: [{ id, unit_key, label }], hidden: [{ unit_key, code }] },
 *      oldest first. Manual profile tags (unit_key null) and creative unit
 *      tags, and the automatic tags hidden on the profile or a unit.
 * POST /api/workspaces/:workspaceId/editors/:editorId/tags (Owner/Admin)
 *      Body { unit_key: "v:<video_id>" | "a:<meta_ad_id>" | null, label }.
 *      label is trimmed, 1..80 characters. A unit_key must name a creative
 *      unit attributed to this editor, keyed like Editor Detail (the database
 *      guard checks it). 201 { tag }; 400 bad body; 404 editor not in this
 *      workspace; 409 the same label (any case) already on that unit or
 *      profile; 422 unit_not_attributed.
 * PUT  /api/workspaces/:workspaceId/editors/:editorId/tags (Owner/Admin)
 *      Body { unit_key, code, hidden }: hide (true) or restore (false) one
 *      automatic tag. Profile codes need unit_key null, unit codes a unit key
 *      (lists in @/lib/validation/feedback-tag); a mismatch is 400. Hiding a
 *      unit code needs the unit attributed to this editor (422
 *      unit_not_attributed); restoring never does. Idempotent both ways:
 *      200 { unit_key, code, hidden }, never 409 or 404 for a repeat. 404
 *      editor not in this workspace. Display state only; no score changes.
 * Editors get 403, outsiders 404, signed-out callers 401.
 */

type Context = { params: Promise<{ workspaceId: string; editorId: string }> };

const editorNotFound = () => apiError("not_found", "Editor not found.");

export async function GET(_request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWorkspaceManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const editorId = parseId(raw.editorId);
  if (editorId === null) return editorNotFound();

  const editor = await findWorkspaceEditor({ supabase, workspaceId, editorId });
  if (editor.kind === "error") return editor.response;

  const [tags, hidden] = await Promise.all([
    listEditorTags({ supabase, workspaceId, editorId }),
    listHiddenAutoTags({ supabase, workspaceId, editorId }),
  ]);
  if (tags.kind === "error") return tags.response;
  if (hidden.kind === "error") return hidden.response;
  return NextResponse.json({ tags: tags.tags, hidden: hidden.hidden });
}

export async function POST(request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWritableManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const editorId = parseId(raw.editorId);
  if (editorId === null) return editorNotFound();

  const body = await readJson(request, createFeedbackTagSchema);
  if (body.kind === "error") return body.response;

  const editor = await findWorkspaceEditor({ supabase, workspaceId, editorId });
  if (editor.kind === "error") return editor.response;

  const { data, error } = await supabase
    .from("editor_tags")
    .insert({ workspace_id: workspaceId, editor_id: editorId, unit_key: body.data.unit_key, label: body.data.label })
    .select(TAG_COLUMNS)
    .single();
  if (error) {
    return writeErrorResponse({
      error,
      conflictMessage: "This editor already has that tag.",
      fallbackMessage: "Could not add the tag.",
    });
  }
  const tag = feedbackTagSchema.safeParse(data);
  if (!tag.success) return apiError("server_error", "Could not read the new tag.");
  return NextResponse.json({ tag: tag.data }, { status: 201 });
}

export async function PUT(request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWritableManager(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const editorId = parseId(raw.editorId);
  if (editorId === null) return editorNotFound();

  const body = await readJson(request, setHiddenAutoTagSchema);
  if (body.kind === "error") return body.response;

  const editor = await findWorkspaceEditor({ supabase, workspaceId, editorId });
  if (editor.kind === "error") return editor.response;

  const result = await setHiddenAutoTag({ supabase, workspaceId, editorId, body: body.data });
  if (result.kind === "error") return result.response;
  return NextResponse.json({ unit_key: body.data.unit_key, code: body.data.code, hidden: body.data.hidden });
}
