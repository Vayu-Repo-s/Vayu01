import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { listMyMemberships } from "@/lib/workspaces/membership";
import { SELECT_WORKSPACE_PATH, WORKSPACE_COOKIE, selectWorkspace } from "@/lib/workspaces/selection";

export const currentWorkspace = cache(async () => {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const id = data?.claims.sub;
  if (!id) redirect("/login");
  const memberships = await listMyMemberships(supabase, id);
  const selection = selectWorkspace({
    workspaces: memberships.map((m) => ({ id: m.workspace_id, role: m.role })),
    preferred: (await cookies()).get(WORKSPACE_COOKIE)?.value,
  });
  switch (selection.kind) {
    case "none":
      return redirect("/onboarding");
    case "choose":
      return redirect(SELECT_WORKSPACE_PATH);
    case "preferred":
    case "default":
      return { supabase, id: selection.workspace.id, role: selection.workspace.role, userId: id };
    default: {
      const unreachable: never = selection;
      return unreachable;
    }
  }
});
