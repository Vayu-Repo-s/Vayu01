import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { listMyWorkspaces } from "@/lib/workspaces/selection";
import { AccountView } from "./view";

export async function AccountGate() {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const userId = data?.claims.sub;
  if (!userId) redirect("/login?next=/account");
  const list = await listMyWorkspaces({ supabase, userId });
  return <AccountView workspaces={list.kind === "ok" ? list.workspaces : null} />;
}
