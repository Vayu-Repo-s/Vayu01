import "server-only";
import { z } from "zod";
import type { UserClient } from "@/lib/api/http";

/**
 * Owner/Admin notes about editors. `authenticated` has no column grant on
 * editors.notes, so a plain select can't return them: they come only from
 * get_editor_notes, which checks the caller is an Owner or Admin.
 */

/** { "<editor id>": "<note>" }; editors without a note are left out. */
const notesSchema = z.record(z.string().regex(/^[1-9][0-9]*$/), z.string());

export type EditorNotesResult = { kind: "ok"; notes: ReadonlyMap<number, string> } | { kind: "error" };

/** Notes of the given editors, or of the whole workspace when editorIds is left out. */
export async function loadEditorNotes({
  supabase,
  workspaceId,
  editorIds,
}: {
  supabase: UserClient;
  workspaceId: number;
  editorIds?: number[];
}): Promise<EditorNotesResult> {
  const { data, error } = await supabase.rpc("get_editor_notes", {
    p_workspace_id: workspaceId,
    ...(editorIds === undefined ? {} : { p_editor_ids: editorIds }),
  });
  if (error) return { kind: "error" };
  const parsed = notesSchema.safeParse(data);
  if (!parsed.success) return { kind: "error" };
  return { kind: "ok", notes: new Map(Object.entries(parsed.data).map(([id, note]) => [Number(id), note])) };
}

/** The API's editor shape: the readable columns plus `notes` (null when there is none). */
export function withNotes<T extends { id: number }>(editor: T, notes: ReadonlyMap<number, string>): T & { notes: string | null } {
  return { ...editor, notes: notes.get(editor.id) ?? null };
}
