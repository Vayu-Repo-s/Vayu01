import type { Metadata } from "next";
import { Suspense } from "react";
import { AccessStatus } from "@/components/access";
import { safeNextPath } from "@/lib/destinations";
import { createClient } from "@/lib/supabase/server";
import { ConfirmEmailForm } from "./confirm-email-form";

export const metadata: Metadata = { title: "Confirm email" };

type Props = { searchParams: Promise<{ next?: string | string[] }> };

export default function ConfirmEmailPage(props: Props) {
  return (
    <Suspense fallback={<AccessStatus>Checking confirmation link…</AccessStatus>}>
      <ConfirmEmailView {...props} />
    </Suspense>
  );
}

async function ConfirmEmailView({ searchParams }: Props) {
  const [{ next }, claimsResult] = await Promise.all([
    searchParams,
    createClient().then((supabase) => supabase.auth.getClaims()),
  ]);
  const claims = claimsResult.data?.claims;
  const signedInEmail = typeof claims?.email === "string" ? claims.email : null;

  return <ConfirmEmailForm pageNext={safeNextPath(next)} signedInEmail={signedInEmail} />;
}
