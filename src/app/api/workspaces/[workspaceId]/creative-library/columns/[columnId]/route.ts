import { NextResponse, type NextRequest } from "next/server";
import { apiError, crossOriginError, parseId, readJson, writeErrorResponse, type UserClient } from "@/lib/api/http";
import { requireWritableMember } from "@/lib/billing/guard";
import { COLUMN_FIELDS, storedOptions } from "@/lib/creative-library/library";
import { libraryColumnSchema, updateLibraryColumnSchema } from "@/lib/validation/creative-library";

/**
 * /api/workspaces/:workspaceId/creative-library/columns/:columnId (any member)
 * PATCH  Body, at least one of { name, options, position, is_visible }.
 *        options replaces the list: keep an option's id to rename it, leave
 *        the id out for a new one; an option left out is removed from every
 *        cell. The type can't change. 200 { column }.
 *        options needs expected_updated_at, the column's updated_at exactly
 *        as last received (optional otherwise): if the column changed since,
 *        409 column_conflict and nothing is saved.
 * DELETE 200 { deleted: true, id }; its cells go with it.
 * 409 without a reason when the name is taken, in any case.
 * 404 when the column isn't in this workspace.
 */

type Context = { params: Promise<{ workspaceId: string; columnId: string }> };

const notFound = () => apiError("not_found", "Column not found.");

/** Why a versioned update matched no row. */
async function changedOrGone({ supabase, workspaceId, columnId }: { supabase: UserClient; workspaceId: number; columnId: number }) {
  const { data, error } = await supabase
    .from("creative_library_columns")
    .select("id")
    .eq("id", columnId)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error) return apiError("server_error", "Could not save the column.");
  if (data === null) return notFound();
  return apiError("conflict", "Someone else just changed this column. Reload it and try again.", { reason: "column_conflict" });
}

export async function PATCH(request: NextRequest, { params }: Context) {
  const raw = await params;
  const access = await requireWritableMember(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const columnId = parseId(raw.columnId);
  if (columnId === null) return notFound();
  const body = await readJson(request, updateLibraryColumnSchema);
  if (body.kind === "error") return body.response;

  const { options, expected_updated_at: expected, ...fields } = body.data;
  const update = supabase
    .from("creative_library_columns")
    .update(options === undefined ? fields : { ...fields, options: storedOptions(options) })
    .eq("id", columnId)
    .eq("workspace_id", workspaceId);
  // Part of the UPDATE itself, so a concurrent change can't slip in between.
  const { data, error } = await (expected === undefined ? update : update.eq("updated_at", expected)).select(COLUMN_FIELDS).maybeSingle();
  if (error) {
    return writeErrorResponse({ error, conflictMessage: "A column with that name already exists.", fallbackMessage: "Could not save the column." });
  }
  if (data === null) {
    return expected === undefined ? notFound() : changedOrGone({ supabase, workspaceId, columnId });
  }
  const column = libraryColumnSchema.safeParse(data);
  if (!column.success) return apiError("server_error", "Could not read the column.");
  return NextResponse.json({ column: column.data });
}

export async function DELETE(request: NextRequest, { params }: Context) {
  const refused = crossOriginError(request);
  if (refused !== null) return refused;
  const raw = await params;
  const access = await requireWritableMember(raw.workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const columnId = parseId(raw.columnId);
  if (columnId === null) return notFound();

  const { data, error } = await supabase
    .from("creative_library_columns")
    .delete()
    .eq("id", columnId)
    .eq("workspace_id", workspaceId)
    .select("id")
    .maybeSingle();
  if (error) return apiError("server_error", "Could not delete the column.");
  if (data === null) return notFound();
  return NextResponse.json({ deleted: true, id: data.id });
}
