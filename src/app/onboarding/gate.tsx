import { AccessCard, SignOut } from "@/components/access";
import { Button } from "@/components/ui/button";
import { io } from "next/cache";
import Link from "next/link";
import { redirect } from "next/navigation";
import { isBillingEnabled } from "@/lib/billing/config";
import { createClient } from "@/lib/supabase/server";
import { listMyMemberships } from "@/lib/workspaces/membership";
import { SelfServeForm } from "./self-serve";

/** Users who already have a workspace skip onboarding; everyone else may create one or join a team. */
export async function OnboardingGate() {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const userId = data?.claims.sub;
  if (typeof userId !== "string") redirect("/login?next=/onboarding");
  const memberships = await listMyMemberships(supabase, userId);
  if (memberships.length > 0) redirect("/");

  // BILLING_ENABLED is read on each request, not at build time.
  await io();
  return (
    <AccessCard
      title="Create your workspace"
      description={
        isBillingEnabled()
          ? "New accounts start with a 3-day free trial — no credit card required."
          : "Name it after your brand or team. You can invite Admins, Editors, and Interns next."
      }
    >
      <SelfServeForm className="mb-6" />
      <div className="flex flex-col gap-3">
        <Button asChild variant="outline" className="w-full">
          <Link href="/join">Have an admin code? Join workspace</Link>
        </Button>
        <Button asChild variant="outline" className="w-full">
          <Link href="/invite">Open an invitation</Link>
        </Button>
      </div>
      <div className="mt-6 flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate">{data?.claims.email}</span>
        <SignOut />
      </div>
    </AccessCard>
  );
}
