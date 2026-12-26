import Link from "next/link";
import { AccessCard, SignOut } from "@/components/access";
import { Button } from "@/components/ui/button";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { listMyWorkspaces } from "@/lib/workspaces/selection";
import { WorkspaceChooser } from "./chooser";

/**
 * Lets multi-workspace users choose which workspace to open.
 * Intentionally outside `(workspace)` and never calls `currentWorkspace()`.
 */
export async function SelectWorkspaceGate() {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const userId = data?.claims.sub;
  if (typeof userId !== "string") redirect("/login?next=/select-workspace");

  const email = typeof data?.claims.email === "string" ? data.claims.email : null;
  const result = await listMyWorkspaces({ supabase, userId });

  if (result.kind === "error") {
    return (
      <AccessCard
        title="Choose a workspace"
        description="We couldn’t load your workspaces right now."
      >
        <p role="alert" className="mb-4 text-sm text-destructive">
          Could not load your workspaces. Please try again.
        </p>
        <Button asChild>
          <a href="/select-workspace">Try again</a>
        </Button>
        <div className="mt-6 flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="truncate">{email}</span>
          <Link className="ml-auto hover:underline" href="/account">Account</Link>
          <SignOut />
        </div>
      </AccessCard>
    );
  }

  if (result.workspaces.length === 0) redirect("/onboarding");
  if (result.workspaces.length === 1) redirect("/");

  return (
    <AccessCard
      title="Choose a workspace"
      description="Select the workspace you want to open."
    >
      <WorkspaceChooser initialWorkspaces={result.workspaces} />
      <div className="mt-6 flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate">{email}</span>
        <Link className="ml-auto hover:underline" href="/account">Account</Link>
        <SignOut />
      </div>
    </AccessCard>
  );
}
