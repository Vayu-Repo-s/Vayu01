import "server-only";
import type { NextResponse } from "next/server";
import type { z } from "zod";
import { analyticsRpcError } from "@/lib/analytics/payloads";
import type { LibraryQuery } from "@/lib/analytics/query";
import { apiError, type UserClient, type WorkspaceRole } from "@/lib/api/http";
import { listColumns, listEditors, listTagGroups } from "@/lib/creative-library/library";
import { editorLibrarySchema, managerLibrarySchema, type LibraryEditor } from "@/lib/creative-library/payloads";
import type { LibraryColumn, LibraryTagGroup } from "@/lib/validation/creative-library";

/**
 * The Creative Library page, shared by its API route and the server-rendered
 * page. Pass the signed-in user's client, never the admin client: RLS and the
 * RPCs decide who may read. A failed load carries the route's error response,
 * which stays on the server. Never cache the results across requests.
 */

type Failure = { kind: "error"; response: NextResponse };
type Args = { supabase: UserClient; workspaceId: number; query: LibraryQuery };

type Items = z.infer<typeof editorLibrarySchema> | z.infer<typeof managerLibrarySchema>;
export type CreativeLibrary = Items & {
  columns: LibraryColumn[];
  tagGroups: LibraryTagGroup[];
  editors: LibraryEditor[];
  canManage: true;
};
export type CreativeLibraryResult = { kind: "ok"; library: CreativeLibrary } | Failure;

/**
 * Starts every read before the caller's role is known, so the route can check
 * the membership at the same time. The items are unchecked: only
 * parseCreativeLibrary may turn them into something to return.
 */
export async function readCreativeLibrary({ supabase, workspaceId, query }: Args) {
  const { from, to, search, tagOptionIds, editorId, limit, offset } = query;
  const [items, columns, tagGroups, editors] = await Promise.all([
    supabase.rpc("get_creative_library_items", {
      p_workspace_id: workspaceId,
      p_date_from: from,
      p_date_to: to,
      p_limit: limit,
      p_offset: offset,
      ...(search === null ? {} : { p_search: search }),
      ...(tagOptionIds === null ? {} : { p_tag_option_ids: tagOptionIds }),
      ...(editorId === null ? {} : { p_editor_id: editorId }),
    }),
    listColumns({ supabase, workspaceId }),
    listTagGroups({ supabase, workspaceId }),
    listEditors({ supabase, workspaceId }),
  ]);
  return { items, columns, tagGroups, editors };
}

/** Checks the reads with the strict schema of the caller's own role: an editor's items can't carry a financial key. */
export function parseCreativeLibrary({
  role,
  reads: { items, columns, tagGroups, editors },
}: {
  role: WorkspaceRole;
  reads: Awaited<ReturnType<typeof readCreativeLibrary>>;
}): CreativeLibraryResult {
  if (items.error) {
    const audience = role === "editor" ? "editor" : "owner";
    return { kind: "error", response: analyticsRpcError({ error: items.error, notFoundMessage: "Workspace not found.", audience }) };
  }
  if (columns.kind === "error") return columns;
  if (tagGroups.kind === "error") return tagGroups;
  if (editors.kind === "error") return editors;

  const payload = (role === "editor" ? editorLibrarySchema : managerLibrarySchema).safeParse(items.data);
  if (!payload.success) return { kind: "error", response: apiError("server_error", "The creative library could not be read.") };
  return {
    kind: "ok",
    library: {
      ...payload.data,
      columns: columns.columns,
      tagGroups: tagGroups.tagGroups,
      editors: editors.editors,
      canManage: true,
    },
  };
}

/** For a caller whose role is already known. `role` must come from the server's own membership read. */
export async function loadCreativeLibrary({ role, ...args }: Args & { role: WorkspaceRole }): Promise<CreativeLibraryResult> {
  return parseCreativeLibrary({ role, reads: await readCreativeLibrary(args) });
}
