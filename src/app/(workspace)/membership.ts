import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { SELECT_WORKSPACE_PATH, WORKSPACE_COOKIE, listMyWorkspaces, selectWorkspace } from "@/lib/workspaces/selection";

/**
 * The signed-in user and the workspace they have open, read once per request.
 * Names and the full list come with it, so the layout needs no second read.
 */
export const currentWorkspace = cache(async () => {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const claims = data?.claims;
  const userId = claims?.sub;
  if (!userId) redirect("/login");
  const list = await listMyWorkspaces({ supabase, userId });
  if (list.kind === "error") throw new Error("Could not load your workspaces.");
  const { workspaces } = list;
  const selection = selectWorkspace({
    workspaces,
    preferred: (await cookies()).get(WORKSPACE_COOKIE)?.value,
  });
  switch (selection.kind) {
    case "none":
      return redirect("/onboarding");
    case "choose":
      return redirect(SELECT_WORKSPACE_PATH);
    case "preferred":
    case "default": {
      const { id, name, role } = selection.workspace;
      return { supabase, id, name, role, userId, claims, workspaces };
    }
    default: {
      const unreachable: never = selection;
      return unreachable;
    }
  }
});
