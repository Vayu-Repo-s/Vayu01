import "server-only";
import type { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import type { UserClient, WorkspaceRole } from "@/lib/api/http";

/**
 * Which workspace the signed-in user is looking at.
 *
 * The cookie is only a display preference. It is never trusted: it counts
 * only when it names a workspace the user is a member of now, and no write
 * uses it. Every action names its workspace explicitly (path or body) and is
 * authorised against that one.
 */
export const WORKSPACE_COOKIE = "vayu-workspace";

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

export type WorkspaceSummary = { id: number; name: string; role: WorkspaceRole };

const membershipRows = z.array(
  z.object({
    workspace_id: z.number().int().positive(),
    role: z.enum(["owner", "admin", "editor"]),
    workspace: z.object({ name: z.string() }),
  }),
);

/** The user's workspaces with their own role in each, oldest workspace first. */
export async function listMyWorkspaces({
  supabase,
  userId,
}: {
  supabase: UserClient;
  userId: string;
}): Promise<{ kind: "ok"; workspaces: WorkspaceSummary[] } | { kind: "error" }> {
  // An Owner/Admin can read the whole roster, so filter on the user as well.
  const { data, error } = await supabase
    .from("workspace_members")
    .select("workspace_id, role, workspace:workspaces!inner(name)")
    .eq("user_id", userId)
    .order("workspace_id");
  if (error) return { kind: "error" };
  const rows = membershipRows.safeParse(data);
  if (!rows.success) return { kind: "error" };
  return {
    kind: "ok",
    workspaces: rows.data.map((row) => ({ id: row.workspace_id, name: row.workspace.name, role: row.role })),
  };
}

/** Where a user with several workspaces and no usable cookie picks one. */
export const SELECT_WORKSPACE_PATH = "/select-workspace";

export type WorkspaceSelection<T> =
  /** The cookie names one of the user's workspaces. */
  | { kind: "preferred"; workspace: T }
  /** No usable cookie, but there is only one workspace to open. */
  | { kind: "default"; workspace: T }
  /** Several workspaces and no usable cookie: the user has to pick. */
  | { kind: "choose" }
  | { kind: "none" };

/** The one rule for which workspace is open, for pages (currentWorkspace) and GET /api/workspaces alike. */
export function selectWorkspace<T extends { id: number }>({
  workspaces,
  preferred,
}: {
  workspaces: readonly T[];
  preferred: string | undefined;
}): WorkspaceSelection<T> {
  const match = workspaces.find((w) => String(w.id) === preferred);
  if (match !== undefined) return { kind: "preferred", workspace: match };
  const [first, ...others] = workspaces;
  if (first === undefined) return { kind: "none" };
  return others.length === 0 ? { kind: "default", workspace: first } : { kind: "choose" };
}

/**
 * Remember a workspace whose membership was just checked. Readable by scripts
 * on purpose: the invite page writes the same cookie from the browser, which
 * it couldn't do over an HttpOnly one.
 */
export function setWorkspaceCookie({
  request,
  response,
  workspaceId,
}: {
  request: NextRequest;
  response: NextResponse;
  workspaceId: number;
}): void {
  response.cookies.set(WORKSPACE_COOKIE, String(workspaceId), {
    path: "/",
    sameSite: "lax",
    secure: request.nextUrl.protocol === "https:",
    maxAge: ONE_YEAR_SECONDS,
  });
}

/**
 * Forget the workspace at sign-out and at a fresh sign-in, so the choice of an
 * earlier session never skips the chooser. Takes a response's cookies or, in a
 * server action, `await cookies()`.
 */
export function clearWorkspaceCookie(cookies: Pick<NextResponse["cookies"], "set">): void {
  cookies.set(WORKSPACE_COOKIE, "", { path: "/", sameSite: "lax", maxAge: 0 });
}
