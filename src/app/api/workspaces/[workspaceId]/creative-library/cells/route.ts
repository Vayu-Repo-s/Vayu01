import { NextResponse, type NextRequest } from "next/server";
import { readJson } from "@/lib/api/http";
import { requireWritableMember } from "@/lib/billing/guard";
import { libraryWriteError } from "@/lib/creative-library/library";
import { setLibraryCellSchema } from "@/lib/validation/creative-library";

/**
 * PUT /api/workspaces/:workspaceId/creative-library/cells (any member)
 *     Body { ad_id, column_id, value }: a string (text, https link, YYYY-MM-DD
 *     date or option id), a number, an array of option ids, or null. "", []
 *     and null clear the cell. 200 { cell: { ad_id, column_id, value } } with
 *     the value as saved. 404 ad_not_found / column_not_found; 422
 *     invalid_cell_value when it doesn't fit the column.
 */

type Context = { params: Promise<{ workspaceId: string }> };

export async function PUT(request: NextRequest, { params }: Context) {
  const access = await requireWritableMember((await params).workspaceId);
  if (access.kind === "error") return access.response;
  const { supabase, workspaceId } = access.ctx;
  const body = await readJson(request, setLibraryCellSchema);
  if (body.kind === "error") return body.response;

  const { error } = await supabase.rpc("set_creative_library_cell", {
    p_workspace_id: workspaceId,
    p_ad_id: body.data.ad_id,
    p_column_id: body.data.column_id,
    p_value: body.data.value,
  });
  if (error) return libraryWriteError({ error, fallbackMessage: "Could not save the value." });
  return NextResponse.json({ cell: body.data });
}
