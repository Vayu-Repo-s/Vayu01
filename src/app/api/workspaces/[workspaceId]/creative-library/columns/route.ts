import { NextResponse, type NextRequest } from "next/server";
import { apiError, readJson, writeErrorResponse } from "@/lib/api/http";
import { requireWritableMember } from "@/lib/billing/guard";
import { COLUMN_FIELDS, storedOptions } from "@/lib/creative-library/library";
import { createLibraryColumnSchema, libraryColumnSchema } from "@/lib/validation/creative-library";

/**
 * POST /api/workspaces/:workspaceId/creative-library/columns (any member)
 *      Body { name, column_type, options?: [{ label, color? }], position?,
 *      is_visible? }. Without a position it goes last. 201 { column }.
 *      409 when the name is taken, in any case.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function POST(request: NextRequest, { params }: Context) {
  const access = await requireWritableMember((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const body = await readJson(request, createLibraryColumnSchema);
  if (body.kind === "error") return body.response;

  const { data, error } = await supabase
    .from("creative_library_columns")
    .insert({ ...body.data, workspace_id: workspaceId, options: storedOptions(body.data.options ?? []) })
    .select(COLUMN_FIELDS)
    .single();
  if (error) {
    return writeErrorResponse({ error, conflictMessage: "A column with that name already exists.", fallbackMessage: "Could not add the column." });
  }
  const column = libraryColumnSchema.safeParse(data);
  if (!column.success) return apiError("server_error", "Could not read the new column.");
  return NextResponse.json({ column: column.data }, { status: 201 });
}
