import type { Metadata } from "next";
import { Suspense } from "react";
import { AccessStatus } from "@/components/access";
import { safeNextPath } from "@/lib/destinations";
import { createClient } from "@/lib/supabase/server";
import { ResetPasswordForm } from "./reset-password-form";

export const metadata: Metadata = { title: "Choose a new password" };

type Props = { searchParams: Promise<{ next?: string | string[] }> };

export default function ResetPasswordPage(props: Props) {
  return (
    <Suspense fallback={<AccessStatus>Checking reset link…</AccessStatus>}>
      <ResetPasswordView {...props} />
    </Suspense>
  );
}

async function ResetPasswordView({ searchParams }: Props) {
  const [{ next }, claimsResult] = await Promise.all([
    searchParams,
    createClient().then((supabase) => supabase.auth.getClaims()),
  ]);
  const claims = claimsResult.data?.claims;
  const signedInEmail = typeof claims?.email === "string" ? claims.email : null;

  return <ResetPasswordForm pageNext={safeNextPath(next)} signedInEmail={signedInEmail} />;
}
