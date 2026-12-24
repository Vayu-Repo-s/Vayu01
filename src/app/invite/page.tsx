import type { Metadata } from "next";
import { Suspense } from "react";
import { AccessStatus } from "@/components/access";
import { createClient } from "@/lib/supabase/server";
import { Invitation } from "./accept-invite";

export const metadata: Metadata = { title: "Invitation" };

export default function InvitePage() {
  return (
    <Suspense fallback={<AccessStatus>Checking invite…</AccessStatus>}>
      <InviteSession />
    </Suspense>
  );
}

async function InviteSession() {
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  return (
    <Invitation
      email={data?.claims ? (data.claims.email ?? "Signed in") : null}
    />
  );
}
