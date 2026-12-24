import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { AccessCard, AccessStatus } from "@/components/access";
import { Button } from "@/components/ui/button";
import { joinLogin } from "@/lib/destinations";
import { createClient } from "@/lib/supabase/server";
import { JoinForm } from "./join-form";

export const metadata: Metadata = { title: "Join your team" };

export default function JoinPage() {
  return (
    <Suspense fallback={<AccessStatus>Loading…</AccessStatus>}>
      <JoinSession />
    </Suspense>
  );
}

async function JoinSession() {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const userId = data?.claims.sub;

  if (typeof userId !== "string") {
    return (
      <AccessCard
        title="Join your team"
        description="Sign in or create an account first, then enter the admin code shared by your workspace Admin."
      >
        <div className="flex flex-col gap-3">
          <Button asChild className="w-full">
            <a href={joinLogin}>Sign in or sign up</a>
          </Button>
          <p className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-center text-xs text-muted-foreground">
            <span>Have an invitation link instead?</span>
            <Link
              href="/invite"
              className="whitespace-nowrap font-medium text-foreground underline underline-offset-4"
            >
              Open invitation
            </Link>
          </p>
        </div>
      </AccessCard>
    );
  }

  return (
    <AccessCard
      title="Join your team"
      description="Enter your admin code to join as an Editor or Intern."
    >
      <JoinForm email={data?.claims.email ?? "Signed in"} />
    </AccessCard>
  );
}
