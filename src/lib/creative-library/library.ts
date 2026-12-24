import "server-only";
import type { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, selectAll, writeErrorResponse, type UserClient } from "@/lib/api/http";
import { libraryEditorsSchema, type LibraryEditor } from "@/lib/creative-library/payloads";
import {
  libraryColumnSchema,
  tagGroupSchema,
  type LibraryColumn,
  type LibraryOptionInput,
  type LibraryTagGroup,
} from "@/lib/validation/creative-library";

/** Creative Library reads and shared errors. User client only: RLS lets any member of the workspace in. */

export const COLUMN_FIELDS = "id, name, column_type, options, position, is_visible, updated_at";
export const TAG_OPTION_FIELDS = "id, group_id, name, color, position";
export const TAG_GROUP_FIELDS = `id, name, position, options:creative_tag_options(${TAG_OPTION_FIELDS})` as const;

type Failure = { kind: "error"; response: NextResponse };
type Scope = { supabase: UserClient; workspaceId: number };

const unreadable = (what: string): Failure => ({ kind: "error", response: apiError("server_error", `Could not load the ${what}.`) });

export async function listColumns({ supabase, workspaceId }: Scope): Promise<{ kind: "ok"; columns: LibraryColumn[] } | Failure> {
  const read = await selectAll((from, to) =>
    supabase
      .from("creative_library_columns")
      .select(COLUMN_FIELDS)
      .eq("workspace_id", workspaceId)
      .order("position")
      .order("id")
      .range(from, to),
  );
  const columns = z.array(libraryColumnSchema).safeParse(read.kind === "ok" ? read.rows : null);
  return columns.success ? { kind: "ok", columns: columns.data } : unreadable("columns");
}

export async function listTagGroups({ supabase, workspaceId }: Scope): Promise<{ kind: "ok"; tagGroups: LibraryTagGroup[] } | Failure> {
  const read = await selectAll((from, to) =>
    supabase
      .from("creative_tag_groups")
      .select(TAG_GROUP_FIELDS)
      .eq("workspace_id", workspaceId)
      .order("position")
      .order("id")
      .order("position", { referencedTable: "options" })
      .order("id", { referencedTable: "options" })
      .range(from, to),
  );
  const tagGroups = z.array(tagGroupSchema).safeParse(read.kind === "ok" ? read.rows : null);
  return tagGroups.success ? { kind: "ok", tagGroups: tagGroups.data } : unreadable("tags");
}

/** Active editors for the filter. An RPC, because RLS shows an editor only their own row. */
export async function listEditors({ supabase, workspaceId }: Scope): Promise<{ kind: "ok"; editors: LibraryEditor[] } | Failure> {
  const { data, error } = await supabase.rpc("get_creative_library_editors", { p_workspace_id: workspaceId });
  const editors = libraryEditorsSchema.safeParse(error ? null : data);
  return editors.success ? { kind: "ok", editors: editors.data } : unreadable("editors");
}

/** Options as stored: a new option gets its permanent id here. */
export function storedOptions(options: readonly LibraryOptionInput[]) {
  return options.map(({ id, label, color }) => ({ id: id ?? crypto.randomUUID(), label, color: color ?? null }));
}

const NOT_FOUND: ReadonlyMap<string, string> = new Map([
  ["ad_not_found", "Ad not found."],
  ["column_not_found", "Column not found."],
  ["tag_option_not_found", "Tag not found."],
  ["workspace_not_found", "Workspace not found."],
]);

/** Errors of the library's write RPCs: a missing or foreign parent is a 404. */
export function libraryWriteError({
  error,
  fallbackMessage,
}: {
  error: { code?: string; message: string; hint?: string };
  fallbackMessage: string;
}): NextResponse {
  if (error.code === "P0002" && error.hint !== undefined) {
    const message = NOT_FOUND.get(error.hint);
    if (message !== undefined) return apiError("not_found", message, { reason: error.hint });
  }
  return writeErrorResponse({ error, conflictMessage: "Someone else just changed this. Try again.", fallbackMessage });
}
